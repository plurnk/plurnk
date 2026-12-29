// ACP v2 transport helpers: WebSocket header bridging,
// OAuth `resource_link` hydration, and session replay
// ({§cli-invocation}, {§cli-rendering}, {§cli-sessions-topology}, {§cli-problems-and-notices}).

import { readFileSync } from "node:fs";
import {
    ContentBlock,
    methods,
    SessionUpdate,
    ToolCallContent,
    type ClientConnection,
    type InitializeResponse,
    type UpdateSessionNotification,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import {
    classifyPreFlightDisconnect as baseClassifyPreFlightDisconnect,
    normalizeAcpUrl,
    toAcpWebSocketUrl,
} from "@plurnk/plurnk-acp/client";
import { isRecord } from "@plurnk/plurnk-contracts";
import type { AcpSession } from "./acp-session.ts";
import type Credential from "./credential.ts";
import { extractActionProblem } from "./presenter-formatters.ts";

export { normalizeAcpUrl, toAcpWebSocketUrl };

/**
 * {§cli-problems-and-notices} Optional principal capability ceiling reflected in `initialize`
 * `_meta.plurnk.policy.capabilities`. Read strictly as optional so absent fields preserve full authority.
 */
export interface PrincipalCapabilities {
    readonly acp?: boolean;
    readonly files?: "none" | "read" | "write";
}

/**
 * {§cli-problems-and-notices} Reads optional `_meta.plurnk.policy.capabilities` from an ACP
 * `initialize` response; returns `undefined` when absent or empty.
 */
export const extractPrincipalCapabilities = (
    initResponse: InitializeResponse | null | undefined,
): PrincipalCapabilities | undefined => {
    const meta = initResponse?._meta;
    if (!isRecord(meta)) return undefined;
    const plurnk = meta.plurnk;
    if (!isRecord(plurnk)) return undefined;
    const policy = plurnk.policy;
    if (!isRecord(policy)) return undefined;
    const raw = policy.capabilities;
    if (!isRecord(raw)) return undefined;
    const acp = typeof raw.acp === "boolean" ? raw.acp : undefined;
    const files =
        raw.files === "none" || raw.files === "read" || raw.files === "write"
            ? raw.files
            : undefined;
    if (acp === undefined && files === undefined) return undefined;
    return {
        ...(acp !== undefined ? { acp } : {}),
        ...(files !== undefined ? { files } : {}),
    };
};

/**
 * {§cli-problems-and-notices} Returns true when an HTTP or JSON-RPC error represents an
 * authorization refusal (`403`, e.g. `insufficient_scope`, `capability-scope-missing`,
 * `capability-scope-malformed`) that must terminate immediately without retry or `401` refresh.
 */
export const isForbiddenError = (err: unknown): boolean => {
    if (!isRecord(err)) return false;
    if (err.status === 403) return true;
    const dataRec = isRecord(err.data) ? err.data : undefined;
    if (dataRec?.status === 403) return true;
    const extracted = extractActionProblem(err);
    return extracted !== null && extracted.status === 403;
};

/**
 * {§cli-problems-and-notices} {§cli-conformance} Wraps `@plurnk/plurnk-acp/client`'s
 * pre-flight classifier so HTTP/JSON-RPC `403` authorization refusals never classify as
 * stale connections or trigger credential invalidation/reconnect loops even when the HTTP
 * transport aborts the connection signal on `403`.
 */
export const classifyPreFlightDisconnect = (
    err: unknown,
    connSignal?: AbortSignal,
): { readonly staleConnection: boolean; readonly credentialInvalid: boolean } => {
    if (isForbiddenError(err)) {
        return { staleConnection: false, credentialInvalid: false };
    }
    return baseClassifyPreFlightDisconnect(err, connSignal);
};

const readPackageClientVersion = (): string => {
    try {
        const pkg = JSON.parse(
            readFileSync(new URL("../package.json", import.meta.url), "utf8"),
        ) as { readonly version?: unknown };
        if (typeof pkg.version === "string" && pkg.version.length > 0) {
            return pkg.version;
        }
    } catch {
        // fallback if package.json is unreadable
    }
    return "1.0.0";
};

export const PACKAGE_CLIENT_VERSION = readPackageClientVersion();

export const normalizeWebSocketError = (err: unknown, url: string): Error => {
    if (err instanceof Error && err.message.trim().length > 0) {
        return err;
    }
    if (isRecord(err)) {
        const inner = err.error;
        if (inner instanceof Error && inner.message.trim().length > 0) {
            return inner;
        }
        const msg =
            typeof err.message === "string" && err.message.trim().length > 0
                ? err.message.trim()
                : `ACP WebSocket connection failed (${url})`;
        return new Error(msg, { cause: inner instanceof Error ? inner : err });
    }
    return new Error(`ACP WebSocket connection failed (${url})`, { cause: err });
};

export class NodeWebSocket {
    readonly #inner: WebSocket;
    readonly #url: string;
    readonly #errorListeners = new Map<(event: unknown) => void, EventListener>();

    constructor(
        url: string,
        protocols?: string | string[],
        options?: { headers?: Record<string, string> },
    ) {
        this.#url = url;
        if (options?.headers !== undefined && Object.keys(options.headers).length > 0) {
            this.#inner = new globalThis.WebSocket(url, {
                ...(protocols !== undefined
                    ? { protocols: Array.isArray(protocols) ? protocols : [protocols] }
                    : {}),
                headers: options.headers,
            } as unknown as string[]);
        } else if (protocols !== undefined) {
            this.#inner = new globalThis.WebSocket(url, protocols);
        } else {
            this.#inner = new globalThis.WebSocket(url);
        }
    }

    get readyState(): number {
        return this.#inner.readyState;
    }

    get bufferedAmount(): number {
        return this.#inner.bufferedAmount;
    }

    send(data: string): void {
        this.#inner.send(data);
    }

    close(code?: number, reason?: string): void {
        this.#inner.close(code, reason);
    }

    addEventListener(type: string, listener: (event: unknown) => void): void {
        if (type === "error") {
            const wrapped: EventListener = (event) => {
                listener(normalizeWebSocketError(event, this.#url));
            };
            this.#errorListeners.set(listener, wrapped);
            this.#inner.addEventListener(type, wrapped);
            return;
        }
        this.#inner.addEventListener(type, listener as EventListener);
    }

    removeEventListener(type: string, listener: (event: unknown) => void): void {
        if (type === "error") {
            const wrapped = this.#errorListeners.get(listener);
            if (wrapped !== undefined) {
                this.#errorListeners.delete(listener);
                this.#inner.removeEventListener(type, wrapped);
            }
            return;
        }
        this.#inner.removeEventListener(type, listener as EventListener);
    }
}

export const fetchWithCredentialRetry = async (
    credential: Credential | null,
    resolveHeaders: (options?: { readonly onUnauthorized?: boolean }) => Promise<Record<string, string>>,
    input: Parameters<typeof globalThis.fetch>[0],
    init?: Parameters<typeof globalThis.fetch>[1],
    fetchImpl: typeof globalThis.fetch = globalThis.fetch,
): Promise<Response> => {
    const currentHeaders = await resolveHeaders();
    const merged = new Headers(init?.headers);
    for (const [k, v] of Object.entries(currentHeaders)) {
        if (!merged.has(k)) merged.set(k, v);
    }
    const res = await fetchImpl(input, { ...init, headers: merged });
    if (res.status === 401 && credential !== null) {
        credential.invalidate();
        const refreshedHeaders = await resolveHeaders({ onUnauthorized: true });
        if (
            refreshedHeaders.authorization !== undefined &&
            refreshedHeaders.authorization !== currentHeaders.authorization
        ) {
            void res.body?.cancel().catch(() => undefined);
            const retryMerged = new Headers(init?.headers);
            for (const [k, v] of Object.entries(refreshedHeaders)) {
                if (!retryMerged.has(k)) retryMerged.set(k, v);
            }
            return await fetchImpl(input, { ...init, headers: retryMerged });
        }
    }
    return res;
};

export const MAX_INLINE_RESOURCE_BYTES = 256 * 1024;

export const isTextualMimeType = (rawMime: string | null | undefined): boolean => {
    if (typeof rawMime !== "string") return true;
    const essence = (rawMime.split(";", 1)[0] ?? "").trim().toLowerCase();
    if (essence.length === 0) return true;
    if (essence.startsWith("text/")) return true;
    if (essence.endsWith("+json") || essence.endsWith("+xml")) return true;
    return (
        essence === "application/json" ||
        essence === "application/xml" ||
        essence === "application/javascript" ||
        essence === "application/ecmascript" ||
        essence === "application/typescript" ||
        essence === "application/x-typescript" ||
        essence === "application/yaml" ||
        essence === "application/x-yaml" ||
        essence === "application/toml" ||
        essence === "application/x-sh" ||
        essence === "application/sql" ||
        essence === "application/graphql" ||
        essence === "application/jsonl" ||
        essence === "application/x-ndjson"
    );
};

const readBoundedTextResponse = async (res: Response, maxBytes: number): Promise<string | null> => {
    const contentLengthHeader = res.headers.get("content-length");
    if (contentLengthHeader !== null && /^\d+$/u.test(contentLengthHeader.trim())) {
        const declared = Number.parseInt(contentLengthHeader.trim(), 10);
        if (declared > maxBytes) {
            await res.body?.cancel().catch(() => undefined);
            return null;
        }
    }
    if (res.body === null) {
        return "";
    }
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value !== undefined) {
                total += value.byteLength;
                if (total > maxBytes) {
                    await reader.cancel().catch(() => undefined);
                    return null;
                }
                chunks.push(value);
            }
        }
    } finally {
        reader.releaseLock();
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return new TextDecoder("utf-8").decode(merged);
};

const fetchResourceLinkText = async (
    baseUrl: string,
    uri: string,
    fetchAuth: (input: Parameters<typeof globalThis.fetch>[0], init?: Parameters<typeof globalThis.fetch>[1]) => Promise<Response>,
    declaredMimeType?: string | null,
): Promise<string | null> => {
    if (typeof declaredMimeType === "string" && declaredMimeType.trim().length > 0 && !isTextualMimeType(declaredMimeType)) {
        return null;
    }
    let targetUrl: string;
    try {
        targetUrl = new URL(uri, baseUrl).href;
    } catch {
        return null;
    }
    if (!targetUrl.startsWith("http://") && !targetUrl.startsWith("https://")) {
        return null;
    }
    try {
        const res = await fetchAuth(targetUrl, { method: "GET" });
        if (!res.ok) {
            void res.body?.cancel().catch(() => undefined);
            return null;
        }
        const responseMime = res.headers.get("content-type");
        if (responseMime !== null && responseMime.trim().length > 0 && !isTextualMimeType(responseMime)) {
            void res.body?.cancel().catch(() => undefined);
            return null;
        }
        return await readBoundedTextResponse(res, MAX_INLINE_RESOURCE_BYTES);
    } catch {
        return null;
    }
};

export const hydrateSessionUpdate = async (
    baseUrl: string,
    params: UpdateSessionNotification,
    fetchAuth: (input: Parameters<typeof globalThis.fetch>[0], init?: Parameters<typeof globalThis.fetch>[1]) => Promise<Response>,
): Promise<UpdateSessionNotification> => {
    const update = params.update;
    if (
        SessionUpdate.isUserMessageChunk(update) ||
        SessionUpdate.isAgentMessageChunk(update) ||
        SessionUpdate.isAgentThoughtChunk(update)
    ) {
        if (ContentBlock.isResourceLink(update.content)) {
            const fetched = await fetchResourceLinkText(
                baseUrl,
                update.content.uri,
                fetchAuth,
                update.content.mimeType,
            );
            if (fetched !== null) {
                return {
                    ...params,
                    update: {
                        ...update,
                        content: { type: "text", text: fetched },
                    },
                };
            }
        }
        return params;
    }
    if (
        SessionUpdate.isUserMessage(update) ||
        SessionUpdate.isAgentMessage(update) ||
        SessionUpdate.isAgentThought(update)
    ) {
        if (Array.isArray(update.content) && update.content.some((b) => ContentBlock.isResourceLink(b))) {
            const hydratedBlocks: ContentBlock[] = [];
            for (const block of update.content) {
                if (ContentBlock.isResourceLink(block)) {
                    const fetched = await fetchResourceLinkText(baseUrl, block.uri, fetchAuth, block.mimeType);
                    if (fetched !== null) {
                        hydratedBlocks.push({ type: "text", text: fetched });
                        continue;
                    }
                }
                hydratedBlocks.push(block);
            }
            return {
                ...params,
                update: {
                    ...update,
                    content: hydratedBlocks,
                },
            };
        }
        return params;
    }
    if (SessionUpdate.isToolCallUpdate(update)) {
        const metaOp = (update._meta as { plurnk?: { op?: unknown } } | undefined)?.plurnk?.op;
        const opName = (
            typeof update.name === "string"
                ? update.name
                : typeof metaOp === "string"
                  ? metaOp
                  : ""
        ).toLowerCase();
        const rawInputRec =
            update.rawInput && typeof update.rawInput === "object" && !Array.isArray(update.rawInput)
                ? (update.rawInput as Record<string, unknown>)
                : null;
        const hasInlineInputBody =
            typeof rawInputRec?.body === "string" ||
            (rawInputRec?.body !== null &&
                typeof rawInputRec?.body === "object" &&
                !Array.isArray(rawInputRec.body));
        if (
            !hasInlineInputBody &&
            (opName === "note" ||
                opName === "edit" ||
                opName === "work" ||
                opName === "fork" ||
                opName === "send") &&
            Array.isArray(update.content) &&
            update.content.some((c) => ToolCallContent.isContent(c) && ContentBlock.isResourceLink(c.content))
        ) {
            const hydratedContent: ToolCallContent[] = [];
            for (const item of update.content) {
                if (ToolCallContent.isContent(item) && ContentBlock.isResourceLink(item.content)) {
                    const fetched = await fetchResourceLinkText(
                        baseUrl,
                        item.content.uri,
                        fetchAuth,
                        item.content.mimeType,
                    );
                    if (fetched !== null) {
                        hydratedContent.push({
                            ...item,
                            content: { type: "text", text: fetched },
                        });
                        continue;
                    }
                }
                hydratedContent.push(item);
            }
            return {
                ...params,
                update: {
                    ...update,
                    content: hydratedContent,
                },
            };
        }
        return params;
    }
    return params;
};

export interface BoundSessionEntry {
    cwd: string;
    interactive?: boolean;
    window?: boolean;
    session?: AcpSession;
}

export const reconnectBoundSessions = async (
    conn: ClientConnection,
    boundSessions: ReadonlyMap<string, BoundSessionEntry>,
    excludeSessionId?: string,
): Promise<void> => {
    for (const [sessionId, entry] of boundSessions) {
        if (sessionId === excludeSessionId) continue;
        const trackedSession = entry.session;
        const interactive = trackedSession?.interactive ?? entry.interactive;
        const window = trackedSession?.window ?? entry.window ?? true;
        trackedSession?.beginReplay();
        try {
            const latestCursorId =
                trackedSession !== undefined ? [...trackedSession.cursors.keys()].at(-1) : undefined;
            const requestResume = (
                replayFrom:
                    | { readonly type: "start" }
                    | { readonly type: "_plurnk_cursor"; readonly cursorId: string },
            ) =>
                conn.agent.request(methods.agent.session.resume, {
                    sessionId,
                    cwd: entry.cwd,
                    replayFrom: replayFrom as unknown as { readonly type: "start" },
                    _meta: {
                        plurnk: {
                            window,
                            ...(window ? { bodies: "link" } : {}),
                            ...(interactive !== undefined ? { interactive } : {}),
                        },
                    },
                });
            const resumed =
                latestCursorId !== undefined && latestCursorId.length > 0
                    ? await requestResume({ type: "_plurnk_cursor", cursorId: latestCursorId }).catch(() =>
                          requestResume({ type: "start" }),
                      )
                    : await requestResume({ type: "start" });
            if (trackedSession !== undefined) {
                if (resumed.configOptions && resumed.configOptions.length > 0) {
                    trackedSession.configOptions = [...resumed.configOptions];
                }
                if (Array.isArray(resumed.availableCommands)) {
                    trackedSession.availableCommands = [...resumed.availableCommands];
                }
                if (resumed._meta !== undefined && resumed._meta !== null) {
                    const prevPlurnk = (trackedSession.meta?.plurnk ?? {}) as Record<string, unknown>;
                    const nextPlurnk = (
                        (resumed._meta as Record<string, unknown>).plurnk ?? {}
                    ) as Record<string, unknown>;
                    trackedSession.meta = {
                        ...(trackedSession.meta ?? {}),
                        ...(resumed._meta as Record<string, unknown>),
                        plurnk: { ...prevPlurnk, ...nextPlurnk },
                    };
                }
            }
        } finally {
            await new Promise<void>((r) => setImmediate(r));
            trackedSession?.endReplay();
        }
    }
};
