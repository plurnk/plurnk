// Pure-ACPv2 conformance test fixture: strips non-MCP `_meta` fields across an ACP Stream
// ({§cli-conformance}).

import type { Stream } from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { AcpClient } from "../../src/acp-client.ts";

export const scrubAcpMeta = <T>(value: T): T => {
    if (Array.isArray(value)) {
        return value.map((item) => scrubAcpMeta(item)) as unknown as T;
    }
    if (value !== null && typeof value === "object") {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
            if (k === "_meta") {
                if (v !== null && typeof v === "object" && !Array.isArray(v)) {
                    const kept: Record<string, unknown> = {};
                    for (const [mk, mv] of Object.entries(v as Record<string, unknown>)) {
                        if (mk.startsWith("io.modelcontextprotocol/")) {
                            kept[mk] = scrubAcpMeta(mv);
                        }
                    }
                    if (Object.keys(kept).length > 0) {
                        out._meta = kept;
                    }
                }
                continue;
            }
            out[k] = scrubAcpMeta(v);
        }
        return out as T;
    }
    return value;
};

export const wrapStreamWithMetaScrubber = <M>(stream: {
    readonly readable: ReadableStream<M>;
    readonly writable: WritableStream<M>;
}): {
    readonly readable: ReadableStream<M>;
    readonly writable: WritableStream<M>;
} => {
    const readable = stream.readable.pipeThrough(
        new TransformStream<M, M>({
            transform(msg, controller) {
                controller.enqueue(scrubAcpMeta(msg));
            },
        }),
    );
    const writer = stream.writable.getWriter();
    const writable = new WritableStream<M>({
        async write(msg) {
            await writer.write(scrubAcpMeta(msg));
        },
        async close() {
            await writer.close();
        },
        async abort(reason) {
            await writer.abort(reason);
        },
    });
    return { readable, writable };
};

export class PureAcpTestClient extends AcpClient {
    override async openStream(): Promise<Stream> {
        return wrapStreamWithMetaScrubber(await super.openStream());
    }
}
