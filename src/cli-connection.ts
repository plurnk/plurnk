// Daemon connection, autostart, and ACP v2 session admission primitives
// ({§cli-invocation}, {§cli-subcommands}, {§cli-workspaces-and-sessions}).

import { spawn } from "node:child_process";
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { SessionUpdate } from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { isLoopbackHost, isMalformedCapabilityScope } from "@plurnk/plurnk-contracts";
import { AcpClient, type PrincipalCapabilities } from "./acp-client.ts";
import { AcpSession } from "./acp-session.ts";
import Credential from "./credential.ts";
import { ClientCliError, extractActionProblem, type ClientCliProblem } from "./cli-errors.ts";

export { ClientCliError, type ClientCliProblem };

const require = createRequire(import.meta.url);

export interface CliCommonOptions {
    readonly url: string;
    readonly explicitAcpUrl: boolean;
    readonly host: string;
    readonly port: number;
    readonly credential: Credential;
    readonly env: Record<string, string>;
    readonly cwd: string;
    readonly workspace?: string;
    readonly sessionId?: string;
    readonly termSession: string;
    readonly model?: string;
    readonly effort?: string;
    readonly persona?: string;
    readonly scopes?: readonly string[];
    readonly systemPrompt?: string;
    readonly outputSchema?: Readonly<Record<string, unknown>>;
    readonly projectRoot?: string;
    readonly workspaceConfig?: Readonly<Record<string, string>>;
    readonly sessionEnv?: Record<string, string>;
    readonly maxTurns?: number;
    readonly timeoutMs?: number;
    readonly autostart: boolean;
    readonly daemonTimeoutMs: number;
    readonly oauthTimeoutMs: number;
    readonly cancelGraceMs: number;
    readonly serviceBin?: string;
    readonly yolo: boolean;
    readonly auto: boolean;
    readonly bell: boolean;
    readonly notify?: boolean;
    readonly json: boolean;
    readonly outputFormat?: "text" | "json" | "stream-json";
    readonly interactive?: boolean;
    readonly shareFolder?: string;
    readonly shareFormat?: "sqlite" | "digest-tar" | "atif";
    readonly previewLines: number;
    readonly historyEntries: number;
    readonly mermaidTimeoutMs: number;
    readonly color: string;
    readonly theme?: "auto" | "dark" | "light";
    readonly appId?: string;
}

const DAEMON_POLL_MS = 100;

export const resolveServiceCommand = (
    serviceBin?: string,
    subcommandArgs: readonly string[] = ["start"],
): { readonly file: string; readonly args: string[] } => {
    if (serviceBin !== undefined && serviceBin.trim().length > 0) {
        const bin = serviceBin.trim();
        if (bin.endsWith(".js") || bin.endsWith(".mjs") || bin.endsWith(".ts")) {
            return { file: process.execPath, args: [resolve(bin), ...subcommandArgs] };
        }
        return { file: bin, args: [...subcommandArgs] };
    }
    const localBin = join(process.cwd(), "node_modules", ".bin", "plurnk-service");
    if (existsSync(localBin)) {
        return { file: localBin, args: [...subcommandArgs] };
    }
    try {
        const pkgPath = require.resolve("@plurnk/plurnk-service/package.json");
        const serviceJs = join(dirname(pkgPath), "dist", "service.js");
        if (existsSync(serviceJs)) {
            return { file: process.execPath, args: [serviceJs, ...subcommandArgs] };
        }
        const serviceTs = join(dirname(pkgPath), "src", "service.ts");
        if (existsSync(serviceTs)) {
            return { file: process.execPath, args: [serviceTs, ...subcommandArgs] };
        }
    } catch {
        // fallback to PATH
    }
    return { file: "plurnk-service", args: [...subcommandArgs] };
};

/**
 * {§cli-problems-and-notices} {§cli-term-mode} Formats the terminal Problem emitted when
 * `initialize` `_meta.plurnk.policy.capabilities.acp === false`, stating the principal's
 * reflected capabilities and recovery without offering session affordances or retrying.
 */
export const createNoSessionAuthorityProblem = (
    capabilities: PrincipalCapabilities,
): ClientCliProblem => {
    const filesSummary =
        capabilities.files === "write"
            ? "files: read-write"
            : capabilities.files === "read"
              ? "files: read-only"
              : capabilities.files === "none"
                ? "files: none"
                : null;
    const capabilitySummary =
        filesSummary !== null ? `${filesSummary}, sessions: none` : "sessions: none";
    return {
        type: "https://problems.plurnk.xyz/client/insufficient-scope",
        title: "Insufficient scope",
        status: 403,
        detail: `Terminal sessions require full ACP authority (\`acp\`); this credential is limited to ${capabilitySummary}.`,
        recovery:
            "Present a full-authority `acp` bearer token (for example via `plurnk login`) to start terminal sessions.",
        stage: "authorization",
        requiredScopes: ["acp"],
        retryable: false,
        capabilities: {
            acp: false,
            ...(capabilities.files !== undefined ? { files: capabilities.files } : {}),
        },
    };
};

/**
 * {§cli-problems-and-notices} {§cli-term-mode} Refuses session-centric terminal workflows
 * before dispatching any session RPC when the connected principal's reflected policy reports
 * `capabilities.acp === false`. Absent `capabilities` or `acp !== false` is a no-op.
 */
export const assertValidClientScopes = (scopes: readonly string[] | undefined): void => {
    if (scopes === undefined) return;
    for (const token of scopes) {
        if (!/^[\x21-\x7e]+$/u.test(token) || isMalformedCapabilityScope(token)) {
            throw new ClientCliError(
                {
                    type: "https://problems.plurnk.xyz/client/usage",
                    title: "Invalid --scopes",
                    status: 400,
                    detail: `Invalid capability scope token ${JSON.stringify(token)} in --scopes / PLURNK_CLIENT_SCOPES.`,
                },
                64,
            );
        }
    }
};

export const assertSessionAuthority = (client: Pick<AcpClient, "principalCapabilities">): void => {
    const capabilities = client.principalCapabilities;
    if (capabilities?.acp === false) {
        throw new ClientCliError(createNoSessionAuthorityProblem(capabilities), 1);
    }
};

const isServiceCommandAvailable = (
    cmd: { readonly file: string; readonly args: string[] },
    env: Record<string, string>,
): boolean => {
    const isFile = (candidate: string): boolean => {
        try {
            return existsSync(candidate) && statSync(candidate).isFile();
        } catch {
            return false;
        }
    };
    if (cmd.file === process.execPath && cmd.args.length > 0) {
        return existsSync(cmd.args[0]!);
    }
    if (cmd.file.includes("/") || cmd.file.includes("\\")) {
        return isFile(cmd.file);
    }
    const pathValue = env.PATH !== undefined ? env.PATH : (process.env.PATH ?? "");
    for (const dir of pathValue.split(delimiter)) {
        if (!dir) continue;
        if (isFile(join(dir, cmd.file))) {
            return true;
        }
    }
    return false;
};

const isServiceStartingError = (err: unknown): boolean => {
    if (err === null || typeof err !== "object") return false;
    const rec = err as {
        readonly status?: unknown;
        readonly body?: unknown;
        readonly message?: unknown;
        readonly data?: { readonly status?: unknown; readonly type?: unknown } | undefined;
    };
    if (rec.status === 503 || rec.data?.status === 503) {
        return true;
    }
    if (typeof rec.data?.type === "string" && rec.data.type.includes("service-starting")) {
        return true;
    }
    if (typeof rec.body === "string" && rec.body.includes("service-starting")) {
        return true;
    }
    if (typeof rec.message === "string" && /\b503\b.*service|service-starting/iu.test(rec.message)) {
        return true;
    }
    return false;
};

const isDaemonHttpRejection = (err: unknown): boolean => {
    if (err === null || typeof err !== "object") return false;
    const rec = err as { readonly status?: unknown };
    if (typeof rec.status === "number" && rec.status >= 400 && rec.status < 600) {
        return true;
    }
    const extracted = extractActionProblem(err);
    return extracted !== null && extracted.status >= 400 && extracted.status < 600;
};

const notInstalledError = (): ClientCliError =>
    new ClientCliError(
        {
            type: "https://problems.plurnk.xyz/client/daemon/not-installed",
            title: "Service not installed",
            status: 503,
            detail: "Could not find `plurnk-service` to start the daemon automatically. Install `@plurnk/plurnk-service` (`npm install -g --ignore-scripts @plurnk/plurnk-service`).",
        },
        127,
    );

export interface EnsureDaemonConnectedOptions {
    readonly allowEphemeral?: boolean;
}

export const closeClient = async (
    client: Pick<AcpClient, "close"> & { readonly closeAsync?: () => Promise<void> },
): Promise<void> => {
    if (typeof client.closeAsync === "function") {
        await client.closeAsync();
        return;
    }
    client.close();
};

const connectWithStartingPoll = async (
    client: AcpClient,
    options: Pick<CliCommonOptions, "url" | "daemonTimeoutMs">,
): Promise<{ readonly connected: true } | { readonly connected: false; readonly error: unknown }> => {
    try {
        await client.connect();
        return { connected: true };
    } catch (initialErr) {
        let firstErr: unknown = initialErr;
        if (isServiceStartingError(firstErr)) {
            const deadline = Date.now() + options.daemonTimeoutMs;
            let lastStartingErr: unknown = firstErr;
            while (Date.now() < deadline) {
                await new Promise((r) => setTimeout(r, DAEMON_POLL_MS));
                try {
                    await client.connect();
                    return { connected: true };
                } catch (pollErr) {
                    lastStartingErr = pollErr;
                    if (!isServiceStartingError(pollErr)) {
                        break;
                    }
                }
            }
            if (isServiceStartingError(lastStartingErr)) {
                throw new ClientCliError(
                    {
                        type: "https://problems.plurnk.xyz/service/service-starting",
                        title: "Service starting",
                        status: 503,
                        detail: `Timed out after ${options.daemonTimeoutMs}ms waiting for service at ${options.url} to become ready.`,
                    },
                    1,
                );
            }
            firstErr = lastStartingErr;
        }
        return { connected: false, error: firstErr };
    }
};

export const ensureDaemonConnected = async (
    client: AcpClient,
    options: CliCommonOptions,
    connectOpts?: EnsureDaemonConnectedOptions,
): Promise<void> => {
    const hasUnixSocket = Boolean(options.env.PLURNK_SOCKET?.trim());
    const isLocalTarget = !options.explicitAcpUrl && (hasUnixSocket || isLoopbackHost(options.host));
    const skipTcpPortZero = !options.explicitAcpUrl && !hasUnixSocket && options.port === 0;

    let firstErr: unknown;
    if (!skipTcpPortZero) {
        const initial = await connectWithStartingPoll(client, options);
        if (initial.connected) {
            return;
        }
        firstErr = initial.error;
        if (isDaemonHttpRejection(firstErr)) {
            throw firstErr;
        }
    }

    const canSpawnEphemeral =
        isLocalTarget && options.autostart && connectOpts?.allowEphemeral !== false;
    if (!canSpawnEphemeral) {
        const msg = firstErr instanceof Error ? firstErr.message : String(firstErr ?? "");
        if (skipTcpPortZero || /fetch failed|ECONNREFUSED|EADDRNOTAVAIL|ENOENT|connect/iu.test(msg)) {
            throw new ClientCliError(
                {
                    type: "https://problems.plurnk.xyz/client/connection/refused",
                    title: "Connection refused",
                    status: 503,
                    detail: `Could not reach the configured service at ${options.url}. Start it with \`plurnk daemon start\` or check PLURNK_ACP_URL.`,
                },
                1,
            );
        }
        throw firstErr;
    }

    const cmd = resolveServiceCommand(options.serviceBin, ["start"]);
    if (!isServiceCommandAvailable(cmd, options.env)) {
        throw notInstalledError();
    }

    const socketDir = mkdtempSync(join(tmpdir(), "plurnk-ephemeral-"));
    chmodSync(socketDir, 0o700);
    const sockPath = join(socketDir, "daemon.sock");

    const childEnv: NodeJS.ProcessEnv = {
        ...process.env,
        ...options.env,
        ...(options.yolo ? { PLURNK_SERVICE_PROPOSALS: "accept" } : {}),
        PLURNK_HOST: "127.0.0.1",
        PLURNK_PORT: "0",
        PLURNK_SOCKET: sockPath,
        PLURNK_ACP_URL: "",
    };
    delete childEnv.LISTEN_PID;
    delete childEnv.LISTEN_FDS;
    delete childEnv.LISTEN_FDNAMES;

    let childExited = false;
    let spawnErr: NodeJS.ErrnoException | null = null;
    let stderrBuf = "";
    const child = spawn(cmd.file, cmd.args, {
        cwd: options.cwd,
        env: childEnv,
        detached: false,
        stdio: ["ignore", "ignore", "pipe"],
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
        if (stderrBuf.length < 8192) {
            stderrBuf = (stderrBuf + chunk).slice(0, 8192);
        }
    });

    const childExitPromise = new Promise<void>((resolveExit) => {
        child.once("error", (err: NodeJS.ErrnoException) => {
            spawnErr = err;
            childExited = true;
            resolveExit();
        });
        child.once("exit", () => {
            childExited = true;
            resolveExit();
        });
    });

    const onProcessExit = (): void => {
        if (!childExited) {
            try {
                child.kill("SIGKILL");
            } catch {
                // child already exited
            }
        }
        try {
            rmSync(socketDir, { recursive: true, force: true });
        } catch {
            // best-effort temp dir cleanup on abrupt process exit
        }
    };
    process.once("exit", onProcessExit);

    let teardownPromise: Promise<void> | null = null;
    const stopEphemeral = (): Promise<void> => {
        if (teardownPromise === null) {
            teardownPromise = (async () => {
                try {
                    if (!childExited) {
                        try {
                            child.kill("SIGTERM");
                        } catch {
                            // child already exited
                        }
                        const graceMs = Math.max(options.cancelGraceMs, DAEMON_POLL_MS);
                        let killTimer: ReturnType<typeof setTimeout> | undefined;
                        try {
                            await Promise.race([
                                childExitPromise,
                                new Promise<void>((r) => {
                                    killTimer = setTimeout(r, graceMs);
                                }),
                            ]);
                        } finally {
                            if (killTimer !== undefined) {
                                clearTimeout(killTimer);
                            }
                        }
                        if (!childExited) {
                            try {
                                child.kill("SIGKILL");
                            } catch {
                                // child already exited
                            }
                            await childExitPromise;
                        }
                    }
                } finally {
                    process.off("exit", onProcessExit);
                    rmSync(socketDir, { recursive: true, force: true });
                }
            })();
        }
        return teardownPromise;
    };

    const unixAcpUrl = `http+unix://${encodeURIComponent(sockPath)}/acp`;
    client.setUrl?.(unixAcpUrl, sockPath);
    client.onClose?.(stopEphemeral);

    const throwStartupFailure = async (fallbackErr?: unknown): Promise<never> => {
        const exitedBeforeTeardown = childExited;
        const capturedStderr = stderrBuf.trim();
        await stopEphemeral();
        if (spawnErr !== null) {
            const errObj = spawnErr as NodeJS.ErrnoException;
            if (errObj.code === "ENOENT") {
                throw notInstalledError();
            }
            throw errObj;
        }
        const lockMatch = /database is already owned by daemon pid\b[^\r\n]*/iu.exec(capturedStderr);
        if (lockMatch !== null) {
            throw new ClientCliError(
                {
                    type: "https://problems.plurnk.xyz/client/daemon/database-locked",
                    title: "Workspace database is locked",
                    status: 409,
                    detail: lockMatch[0].trim(),
                    recovery:
                        "Start a shared daemon with 'plurnk daemon start' to attach multiple clients concurrently.",
                },
                1,
            );
        }
        const detailSuffix =
            capturedStderr.length > 0
                ? `: ${capturedStderr.split(/\r?\n/u).at(-1) ?? capturedStderr}`
                : fallbackErr instanceof Error
                  ? ` (${fallbackErr.message})`
                  : "";
        throw new ClientCliError(
            {
                type: "https://problems.plurnk.xyz/client/connection/refused",
                title: "Connection refused",
                status: 503,
                detail: exitedBeforeTeardown
                    ? `Ephemeral plurnk-service exited before accepting connections${detailSuffix}.`
                    : `Timed out after ${options.daemonTimeoutMs}ms waiting for ephemeral plurnk-service to start${detailSuffix}.`,
            },
            1,
        );
    };

    const deadline = Date.now() + options.daemonTimeoutMs;
    let lastError: unknown;
    while (Date.now() < deadline) {
        if (spawnErr !== null || childExited) {
            await throwStartupFailure(lastError);
        }
        try {
            await client.connect();
            return;
        } catch (err) {
            if (!isServiceStartingError(err) && isDaemonHttpRejection(err)) {
                await stopEphemeral();
                throw err;
            }
            lastError = err;
        }
        if (spawnErr !== null || childExited) {
            await throwStartupFailure(lastError);
        }
        let pollTimer: ReturnType<typeof setTimeout> | undefined;
        try {
            await Promise.race([
                childExitPromise,
                new Promise<void>((r) => {
                    pollTimer = setTimeout(r, DAEMON_POLL_MS);
                }),
            ]);
        } finally {
            if (pollTimer !== undefined) {
                clearTimeout(pollTimer);
            }
        }
    }
    await throwStartupFailure(lastError);
};

export const startPersistentDaemon = async (
    options: CliCommonOptions,
    extraStartArgs: readonly string[] = [],
): Promise<"already_running" | "started"> => {
    const hasUnixSocket = Boolean(options.env.PLURNK_SOCKET?.trim());
    if (!options.explicitAcpUrl && !hasUnixSocket && options.port === 0) {
        const cmd = resolveServiceCommand(options.serviceBin, ["start", ...extraStartArgs]);
        if (!isServiceCommandAvailable(cmd, options.env)) {
            throw notInstalledError();
        }
        throw new ClientCliError(
            {
                type: "https://problems.plurnk.xyz/client/daemon/port-unshareable",
                title: "Daemon port is not shareable",
                status: 400,
                detail: "PLURNK_PORT=0 selects an ephemeral port that later clients cannot discover; configure a fixed port or run `plurnk daemon start --foreground`.",
            },
            64,
        );
    }

    const initialProbe = new AcpClient({
        url: options.url,
        credential: options.credential,
        env: options.env,
    });
    try {
        const existing = await connectWithStartingPoll(initialProbe, options);
        if (existing.connected) {
            return "already_running";
        }
        if (isDaemonHttpRejection(existing.error)) {
            return "already_running";
        }
    } finally {
        await closeClient(initialProbe);
    }

    if (!hasUnixSocket && !isLoopbackHost(options.host)) {
        throw new ClientCliError(
            {
                type: "https://problems.plurnk.xyz/client/usage",
                title: "Remote host cannot be started locally",
                status: 400,
                detail: `Cannot start a local background daemon for non-loopback host ${JSON.stringify(options.host)}.`,
            },
            64,
        );
    }

    const cmd = resolveServiceCommand(options.serviceBin, ["start", ...extraStartArgs]);
    if (!isServiceCommandAvailable(cmd, options.env)) {
        throw notInstalledError();
    }

    const stateHome = options.env.XDG_STATE_HOME || join(options.env.HOME || homedir(), ".local", "state");
    const logDir = join(stateHome, "plurnk");
    mkdirSync(logDir, { recursive: true });
    const logPath = join(logDir, "service.log");
    const logFd = openSync(logPath, "a");

    try {
        await new Promise<void>((resolveSpawn, rejectSpawn) => {
            const child = spawn(cmd.file, cmd.args, {
                cwd: options.cwd,
                env: {
                    ...process.env,
                    ...options.env,
                },
                detached: true,
                stdio: ["ignore", logFd, logFd],
            });
            child.once("error", (err: NodeJS.ErrnoException) => {
                if (err.code === "ENOENT") {
                    rejectSpawn(notInstalledError());
                    return;
                }
                rejectSpawn(err);
            });
            child.once("spawn", () => {
                child.unref();
                resolveSpawn();
            });
        });
    } finally {
        closeSync(logFd);
    }

    const readinessProbe = new AcpClient({
        url: options.url,
        credential: options.credential,
        env: options.env,
    });
    try {
        const deadline = Date.now() + options.daemonTimeoutMs;
        let lastError: unknown;
        while (Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, DAEMON_POLL_MS));
            try {
                await readinessProbe.connect();
                return "started";
            } catch (err) {
                if (!isServiceStartingError(err) && isDaemonHttpRejection(err)) {
                    throw err;
                }
                lastError = err;
            }
        }
        throw new ClientCliError(
            {
                type: "https://problems.plurnk.xyz/client/connection/refused",
                title: "Connection refused",
                status: 503,
                detail:
                    lastError instanceof Error
                        ? `Could not reach the configured service at ${options.url} (${lastError.message}). Inspect ${logPath}.`
                        : `Timed out after ${options.daemonTimeoutMs}ms waiting for plurnk-service to start.`,
            },
            1,
        );
    } finally {
        await closeClient(readinessProbe);
    }
};

const mergeSessionMeta = (
    prev: Record<string, unknown> | undefined,
    next: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined => {
    if (next === undefined) return prev;
    const prevPlurnk = (prev?.plurnk ?? {}) as Record<string, unknown>;
    const nextPlurnk = (next.plurnk ?? {}) as Record<string, unknown>;
    const prevStatus = (prevPlurnk.status ?? {}) as Record<string, unknown>;
    const nextStatus = (nextPlurnk.status ?? {}) as Record<string, unknown>;
    return {
        ...(prev ?? {}),
        ...next,
        plurnk: {
            ...prevPlurnk,
            ...nextPlurnk,
            ...(Object.keys(prevStatus).length > 0 || Object.keys(nextStatus).length > 0
                ? { status: { ...prevStatus, ...nextStatus } }
                : {}),
        },
    };
};

const applyInitialConfig = async (
    client: AcpClient,
    session: AcpSession,
    options: CliCommonOptions,
): Promise<void> => {
    if (options.persona !== undefined && options.persona.length > 0) {
        const res = await client.setConfigOption(session.sessionId, "persona", options.persona);
        session.configOptions = [...res.configOptions];
        if (res._meta !== undefined && res._meta !== null) {
            session.meta = mergeSessionMeta(session.meta, res._meta as Record<string, unknown>);
        }
    }
    if (options.model !== undefined && options.model.length > 0) {
        const res = await client.setConfigOption(session.sessionId, "model", options.model);
        session.configOptions = [...res.configOptions];
        if (res._meta !== undefined && res._meta !== null) {
            session.meta = mergeSessionMeta(session.meta, res._meta as Record<string, unknown>);
        }
    }
    if (options.effort !== undefined && options.effort.length > 0) {
        const res = await client.setConfigOption(session.sessionId, "thought_level", options.effort);
        session.configOptions = [...res.configOptions];
        if (res._meta !== undefined && res._meta !== null) {
            session.meta = mergeSessionMeta(session.meta, res._meta as Record<string, unknown>);
        }
    }
    if (options.yolo) {
        const modeOpt = session.configOptions.find((o) => o.configId === "mode");
        if (modeOpt !== undefined && (!("currentValue" in modeOpt) || modeOpt.currentValue !== "accept")) {
            const res = await client.setConfigOption(session.sessionId, "mode", "accept");
            session.configOptions = [...res.configOptions];
            if (res._meta !== undefined && res._meta !== null) {
                session.meta = mergeSessionMeta(session.meta, res._meta as Record<string, unknown>);
            }
        }
    }
    if (options.sessionEnv !== undefined && Object.keys(options.sessionEnv).length > 0) {
        await Promise.all(
            Object.entries(options.sessionEnv).map(([alias, value]) =>
                client.action(
                    "session.env.replace",
                    { alias, value },
                    { sessionId: session.sessionId, workspace: options.workspace, session: options.sessionId },
                ),
            ),
        );
    }
};

export const nextSequentialName = (prefix: "workspace" | "session", existing: Iterable<string>): string => {
    const pattern = new RegExp(`^${prefix}([1-9]\\d*)$`, "u");
    let max = 0;
    for (const name of existing) {
        const match = pattern.exec(name);
        if (match !== null) {
            const num = Number.parseInt(match[1]!, 10);
            if (Number.isSafeInteger(num) && num > max) max = num;
        }
    }
    return `${prefix}${String(max + 1)}`;
};

const isConflictError = (err: unknown): boolean => {
    if (typeof err !== "object" || err === null) return false;
    const data = (err as { data?: unknown }).data;
    if (typeof data === "object" && data !== null) {
        const status = (data as { status?: unknown }).status;
        if (status === 409) return true;
        const problem = (data as { problem?: unknown }).problem;
        if (typeof problem === "object" && problem !== null && (problem as { status?: unknown }).status === 409) {
            return true;
        }
    }
    return false;
};

const isNotFoundActionError = (err: unknown): boolean => {
    if (typeof err !== "object" || err === null) return false;
    const code = (err as { code?: unknown }).code;
    if (code === -32002) return true;
    const data = (err as { data?: unknown }).data;
    if (typeof data === "object" && data !== null && (data as { status?: unknown }).status === 404) {
        return true;
    }
    return false;
};

export const openCliSession = async (
    client: AcpClient,
    options: CliCommonOptions,
    onLiveUpdate?: (update: SessionUpdate, session: AcpSession) => void,
    replayHistory = false,
): Promise<AcpSession> => {
    assertValidClientScopes(options.scopes);
    assertSessionAuthority(client);
    let session: AcpSession | null = null;
    const bufferedNotifications: { readonly sessionId: string; readonly update: SessionUpdate }[] = [];
    const seenStartupNotices = new Set<string>();
    const isDuplicateNotice = (update: SessionUpdate): boolean => {
        if (!SessionUpdate.isNotice(update)) return false;
        if (!update.title?.startsWith("engine:configuration:")) return false;
        const key = `${update.severity}:${update.title}:${update.description ?? ""}`;
        if (seenStartupNotices.has(key)) return true;
        seenStartupNotices.add(key);
        return false;
    };

    const matchesSession = (incomingId: string, boundId: string): boolean => {
        if (incomingId === boundId) return true;
        if (/^\d+#/u.test(boundId)) return false;
        const boundSuffix = boundId.includes("#") ? boundId.slice(boundId.indexOf("#") + 1) : boundId;
        return incomingId.endsWith(`#${boundSuffix}`);
    };

    const offUpdate = client.onSessionUpdate((notification) => {
        if (session === null) {
            bufferedNotifications.push(notification);
            return;
        }
        if (matchesSession(notification.sessionId, session.sessionId)) {
            if (!session.replaying && isDuplicateNotice(notification.update)) return;
            session.applyUpdate(notification.update);
        }
    });
    const offDisconnect = client.onDisconnect(() => {
        session?.endActiveStream();
    });

    try {
        const qualifiedMatch =
            options.sessionId !== undefined ? /^([^#]+)#(.+)$/u.exec(options.sessionId) : null;
        const qualifiedPrefix = qualifiedMatch !== null ? qualifiedMatch[1]! : undefined;
        const resolvedSessionName = qualifiedMatch !== null ? qualifiedMatch[2]! : options.sessionId;
        const resolvedWorkspaceId =
            qualifiedPrefix !== undefined && /^[1-9]\d*$/u.test(qualifiedPrefix)
                ? Number.parseInt(qualifiedPrefix, 10)
                : undefined;
        const resolvedWorkspaceName =
            qualifiedPrefix !== undefined && !/^\d+$/u.test(qualifiedPrefix)
                ? qualifiedPrefix
                : undefined;
        const attended = options.interactive === true && !options.auto;
        let autoWorkspaceNames: Set<string> | null = null;
        if (
            options.workspace === undefined &&
            resolvedWorkspaceId === undefined &&
            resolvedWorkspaceName === undefined &&
            options.projectRoot === ""
        ) {
            try {
                const listed = await client.action<{ readonly workspaces?: ReadonlyArray<Record<string, unknown>> }>(
                    "workspace.list",
                    { includeArchived: true },
                );
                if (Array.isArray(listed.workspaces)) {
                    autoWorkspaceNames = new Set(
                        listed.workspaces.flatMap((w) => (typeof w?.name === "string" ? [w.name] : [])),
                    );
                }
            } catch {
                autoWorkspaceNames = null;
            }
        }
        let autoSessionNames: Set<string> | null = null;
        if (resolvedSessionName === undefined) {
            if (autoWorkspaceNames !== null) {
                autoSessionNames = new Set();
            } else {
                const effectiveCwd =
                    options.projectRoot === "" ? undefined : (options.projectRoot ?? options.cwd);
                try {
                    const listed = await client.action<{ readonly sessions?: ReadonlyArray<Record<string, unknown>> }>(
                        "workspace.sessions",
                        { includeArchived: true },
                        {
                            ...(options.workspace !== undefined
                                ? { workspace: options.workspace }
                                : resolvedWorkspaceName !== undefined
                                  ? { workspace: resolvedWorkspaceName }
                                  : {}),
                            ...(resolvedWorkspaceId !== undefined ? { workspaceId: resolvedWorkspaceId } : {}),
                            ...(effectiveCwd !== undefined ? { cwd: effectiveCwd } : {}),
                        },
                    );
                    if (Array.isArray(listed.sessions)) {
                        autoSessionNames = new Set(
                            listed.sessions.flatMap((s) => (typeof s?.name === "string" ? [s.name] : [])),
                        );
                    }
                } catch (err) {
                    if (isNotFoundActionError(err)) {
                        autoSessionNames = new Set();
                    }
                }
            }
        }
        let allocatedWorkspace =
            autoWorkspaceNames !== null ? nextSequentialName("workspace", autoWorkspaceNames) : undefined;
        let allocatedSession =
            autoSessionNames !== null ? nextSequentialName("session", autoSessionNames) : undefined;
        const buildPlurnkMeta = (): Record<string, unknown> => ({
            create: true,
            interactive: attended,
            tools: attended ? ["question", "mcp_input_required"] : [],
            descendants: true,
            control: true,
            bodies: "link",
            ...(options.workspace !== undefined
                ? { workspace: options.workspace }
                : resolvedWorkspaceId !== undefined
                  ? { workspaceId: resolvedWorkspaceId }
                  : resolvedWorkspaceName !== undefined
                    ? { workspace: resolvedWorkspaceName }
                    : allocatedWorkspace !== undefined
                      ? { workspace: allocatedWorkspace }
                      : {}),
            ...(resolvedSessionName !== undefined
                ? { session: resolvedSessionName, name: resolvedSessionName }
                : allocatedSession !== undefined
                  ? { session: allocatedSession, name: allocatedSession }
                  : {}),
            ...(options.projectRoot !== undefined ? { projectRoot: options.projectRoot } : {}),
            ...(options.workspaceConfig !== undefined ? { config: options.workspaceConfig } : {}),
            ...(options.scopes !== undefined ? { scopes: options.scopes, attenuate: true } : {}),
        });
        let plurnkMeta = buildPlurnkMeta();

        const systemPrompt =
            options.systemPrompt !== undefined && options.systemPrompt.length > 0
                ? {
                      mode: "append" as const,
                      content: [{ type: "text" as const, text: options.systemPrompt }],
                  }
                : undefined;
        let created: Awaited<ReturnType<AcpClient["newSession"]>> | null = null;
        for (let attempt = 0; attempt < 8; attempt += 1) {
            try {
                created = await client.newSession(options.cwd, {
                    ...(systemPrompt !== undefined ? { systemPrompt } : {}),
                    _meta: { plurnk: plurnkMeta },
                });
                break;
            } catch (err) {
                if (!isConflictError(err) || (allocatedWorkspace === undefined && allocatedSession === undefined)) {
                    throw err;
                }
                if (allocatedWorkspace !== undefined && autoWorkspaceNames !== null) {
                    autoWorkspaceNames.add(allocatedWorkspace);
                    allocatedWorkspace = nextSequentialName("workspace", autoWorkspaceNames);
                }
                if (allocatedSession !== undefined && autoSessionNames !== null) {
                    autoSessionNames.add(allocatedSession);
                    allocatedSession = nextSequentialName("session", autoSessionNames);
                }
                plurnkMeta = buildPlurnkMeta();
            }
        }
        if (created === null) {
            created = await client.newSession(options.cwd, {
                ...(systemPrompt !== undefined ? { systemPrompt } : {}),
                _meta: { plurnk: plurnkMeta },
            });
        }
        const nextSession = new AcpSession(created.sessionId, {
            configOptions: created.configOptions,
            availableCommands: created.availableCommands,
            meta: (created._meta ?? undefined) as Record<string, unknown> | undefined,
        });
        nextSession.onDispose(() => {
            offUpdate();
            offDisconnect();
        });
        if (replayHistory) {
            const { attenuate: _attenuate, scopes: _scopes, ...replayMeta } = plurnkMeta;
            const resumed = await client.resumeSession(nextSession.sessionId, options.cwd, {
                replayFrom: { type: "start" },
                _meta: { plurnk: { ...replayMeta, window: true, bodies: "link" } },
            });
            if (resumed.configOptions && resumed.configOptions.length > 0) {
                nextSession.configOptions = [...resumed.configOptions];
            }
            if (Array.isArray(resumed.availableCommands)) {
                nextSession.availableCommands = [...resumed.availableCommands];
            }
            if (resumed._meta !== undefined && resumed._meta !== null) {
                const prevPlurnk = (nextSession.meta?.plurnk ?? {}) as Record<string, unknown>;
                const nextPlurnk = ((resumed._meta as Record<string, unknown>).plurnk ?? {}) as Record<string, unknown>;
                nextSession.meta = {
                    ...(nextSession.meta ?? {}),
                    ...(resumed._meta as Record<string, unknown>),
                    plurnk: { ...prevPlurnk, ...nextPlurnk },
                };
            }
        }
        session = nextSession;

        for (const notification of bufferedNotifications) {
            if (matchesSession(notification.sessionId, session.sessionId)) {
                if (isDuplicateNotice(notification.update)) continue;
                session.applyUpdate(notification.update);
            }
        }
        bufferedNotifications.length = 0;

        if (onLiveUpdate !== undefined) {
            session.onUpdate(onLiveUpdate);
        }
        client.trackSession?.(session, {
            cwd: options.cwd,
            interactive: attended,
            window: true,
        });

        await applyInitialConfig(client, session, options);
        return session;
    } catch (err) {
        offUpdate();
        offDisconnect();
        throw err;
    }
};
