// ACP v2 stdio NDJSON passthrough (`plurnk acp`) ({§cli-subcommands}, {§cli-invocation}).

import { Readable, Writable } from "node:stream";
import {
    ndJsonStream,
    type AnyMessage,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { AcpClient } from "./acp-client.ts";
import { closeClient, ensureDaemonConnected, type CliCommonOptions } from "./cli-connection.ts";

export interface CliAcpStreams {
    readonly stdin?: NodeJS.ReadableStream;
    readonly stdout?: NodeJS.WritableStream;
    readonly stderr?: NodeJS.WritableStream;
    readonly signal?: AbortSignal;
}

const isClientRequest = (
    msg: AnyMessage,
): msg is AnyMessage & { readonly id: string | number; readonly method: string } =>
    "method" in msg && "id" in msg && (typeof msg.id === "string" || typeof msg.id === "number");

const isResponseMessage = (
    msg: AnyMessage,
): msg is AnyMessage & { readonly id: string | number } =>
    !("method" in msg) && "id" in msg && (typeof msg.id === "string" || typeof msg.id === "number");

export const runCliAcp = async (
    options: CliCommonOptions,
    customStreams?: CliAcpStreams,
): Promise<number> => {
    const input = customStreams?.stdin ?? process.stdin;
    const output = customStreams?.stdout ?? process.stdout;
    const errOut = customStreams?.stderr ?? process.stderr;

    const client = new AcpClient({
        url: options.url,
        credential: options.credential,
        env: options.env,
    });
    try {
        await ensureDaemonConnected(client, options);
        client.disconnect();

        const daemonStream = await client.openStream();
        const stdioStream = ndJsonStream(
            Writable.toWeb(output as Writable) as unknown as WritableStream<Uint8Array>,
            Readable.toWeb(input as Readable) as unknown as ReadableStream<Uint8Array>,
        );

        const stdioReader = stdioStream.readable.getReader();
        const stdioWriter = stdioStream.writable.getWriter();
        const daemonReader = daemonStream.readable.getReader();
        const daemonWriter = daemonStream.writable.getWriter();

        const pendingClientRequests = new Set<string | number>();
        let stdinEnded = false;
        let daemonClosing = false;
        let interruptedExitCode: number | null = null;
        let transportFailed = false;

        const closeDaemonWritable = async (): Promise<void> => {
            if (daemonClosing) return;
            daemonClosing = true;
            await daemonWriter.close().catch(() => undefined);
        };

        const interrupt = (code: number): void => {
            if (interruptedExitCode !== null) return;
            interruptedExitCode = code;
            daemonClosing = true;
            void daemonWriter.close().catch(() => undefined);
            void stdioReader.cancel().catch(() => undefined);
            void daemonReader.cancel().catch(() => undefined);
        };

        const onSigint = (): void => interrupt(130);
        const onSigterm = (): void => interrupt(143);
        const onAbort = (): void => interrupt(130);

        if (customStreams?.signal === undefined) {
            process.on("SIGINT", onSigint);
            process.on("SIGTERM", onSigterm);
        } else if (customStreams.signal.aborted) {
            interrupt(130);
        } else {
            customStreams.signal.addEventListener("abort", onAbort, { once: true });
        }

        const reportError = (err: unknown): void => {
            if (daemonClosing || interruptedExitCode !== null || transportFailed) return;
            transportFailed = true;
            const message = err instanceof Error ? err.message : String(err);
            errOut.write(`plurnk: ${message}\n`);
        };

        const pumpStdinToDaemon = async (): Promise<void> => {
            try {
                while (true) {
                    const { value, done } = await stdioReader.read();
                    if (done) {
                        stdinEnded = true;
                        if (pendingClientRequests.size === 0) {
                            await closeDaemonWritable();
                        }
                        return;
                    }
                    if (isClientRequest(value)) {
                        pendingClientRequests.add(value.id);
                    }
                    await daemonWriter.write(value);
                }
            } catch (err) {
                if (!daemonClosing && interruptedExitCode === null) {
                    reportError(err);
                    await closeDaemonWritable();
                    await daemonReader.cancel().catch(() => undefined);
                }
            }
        };

        const pumpDaemonToStdout = async (): Promise<void> => {
            try {
                while (true) {
                    const { value, done } = await daemonReader.read();
                    if (done) {
                        if (!stdinEnded && interruptedExitCode === null && !daemonClosing) {
                            transportFailed = true;
                        }
                        await stdioReader.cancel().catch(() => undefined);
                        return;
                    }
                    await stdioWriter.write(value);
                    if (isResponseMessage(value)) {
                        pendingClientRequests.delete(value.id);
                        if (stdinEnded && pendingClientRequests.size === 0) {
                            void closeDaemonWritable();
                        }
                    }
                }
            } catch (err) {
                if (!daemonClosing && interruptedExitCode === null) {
                    reportError(err);
                }
                await stdioReader.cancel().catch(() => undefined);
                await closeDaemonWritable();
            }
        };

        try {
            await Promise.all([pumpStdinToDaemon(), pumpDaemonToStdout()]);
            if (interruptedExitCode !== null) return interruptedExitCode;
            return transportFailed ? 1 : 0;
        } finally {
            if (customStreams?.signal === undefined) {
                process.off("SIGINT", onSigint);
                process.off("SIGTERM", onSigterm);
            } else {
                customStreams.signal.removeEventListener("abort", onAbort);
            }
            stdioReader.releaseLock();
            stdioWriter.releaseLock();
            daemonReader.releaseLock();
            daemonWriter.releaseLock();
            if (input === process.stdin) {
                process.stdin.pause();
            }
        }
    } finally {
        await closeClient(client);
    }
};
