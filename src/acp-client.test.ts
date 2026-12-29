import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpServer } from "@agentclientprotocol/sdk/experimental/server";
import { createNodeHttpHandler } from "@agentclientprotocol/sdk/experimental/node";
import {
    agent as createAcpAgent,
    ContentBlock,
    methods,
    PROTOCOL_VERSION,
    SessionUpdate,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import {
    ACP_ACTION_KINDS,
    AcpClient,
    classifyPreFlightDisconnect,
} from "./acp-client.ts";
import { PureAcpTestClient, scrubAcpMeta } from "../test/fixtures/meta-scrubber.ts";
import { AcpSession, contentBlockToText, type AcpMessageItem, type AcpPlanState } from "./acp-session.ts";
import { runCliConfig } from "./cli-subcommands.ts";
import Credential from "./credential.ts";
import { buildPromptBlocks } from "./repl-commands.ts";
import { SessionPresenter } from "./session-presenter.ts";
import { completeInput } from "./term-completion.ts";

test("{§cli-conformance} {§cli-session-status}: AcpClient auto-reconnects with replayFrom start and AcpSession idempotently materializes missed turns without duplicating prior ones", async () => {
    const sseResponses = new Set<http.ServerResponse>();
    const resumedCalls: Array<{ sessionId: string; replayFrom: unknown }> = [];
    const promptsReceived: string[] = [];
    let initializeCount = 0;

    const agentApp = createAcpAgent({ name: "mock-acp-service" })
        .onRequest(methods.agent.initialize, async () => {
            initializeCount += 1;
            return {
                protocolVersion: PROTOCOL_VERSION,
                info: { name: "@plurnk/plurnk-service", version: "1.0.0" },
                capabilities: {
                    session: {
                        fork: {},
                        delete: {},
                        prompt: { image: {}, embeddedContext: {} },
                    },
                },
            };
        })
        .onRequest(methods.agent.session.new, async () => ({
            sessionId: "1#session1",
            configOptions: [],
        }))
        .onRequest(methods.agent.session.resume, async ({ params, client }) => {
            resumedCalls.push({ sessionId: params.sessionId, replayFrom: params.replayFrom });
            // Replay both the already-seen first turn and a turn missed while disconnected.
            await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                    sessionUpdate: "agent_message_chunk",
                    messageId: "msg-1",
                    content: { type: "text", text: "Reply: first turn" },
                },
            });
            await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                    sessionUpdate: "agent_message_chunk",
                    messageId: "replay-1",
                    content: { type: "text", text: "Replayed history message" },
                },
            });
            return { configOptions: [] };
        })
        .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
            const first = params.prompt[0];
            const text = first && "text" in first && typeof first.text === "string" ? first.text : "";
            promptsReceived.push(text);
            await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                    sessionUpdate: "agent_message_chunk",
                    messageId: `msg-${String(promptsReceived.length)}`,
                    content: { type: "text", text: `Reply: ${text}` },
                },
            });
            await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                    sessionUpdate: "state_update",
                    state: "idle",
                    stopReason: "end_turn",
                },
            });
            return { messageId: `msg-${String(promptsReceived.length)}` };
        });

    const acpServer = new AcpServer({ agent: agentApp });
    const handler = createNodeHttpHandler(acpServer);
    const httpServer = http.createServer((req, res) => {
        if (req.method === "GET") {
            sseResponses.add(res);
            res.once("close", () => sseResponses.delete(res));
        }
        handler(req, res);
    });
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const addr = httpServer.address();
    assert.ok(addr && typeof addr === "object");

    const receivedTexts: string[] = [];
    let disconnects = 0;
    let session: AcpSession | null = null;
    const client = new AcpClient({
        url: `http://127.0.0.1:${String(addr.port)}/acp`,
        token: "test-token",
        onDisconnect: () => {
            disconnects += 1;
            session?.endActiveStream();
        },
        onSessionUpdate: (notification) => {
            session?.applyUpdate(notification.update);
        },
    });

    try {
        await client.connect();
        assert.equal(initializeCount, 1);

        const created = await client.newSession("/tmp/ws");
        assert.equal(created.sessionId, "1#session1");
        session = new AcpSession(created.sessionId);
        session.onUpdate((update) => {
            if (SessionUpdate.isAgentMessageChunk(update) && ContentBlock.isText(update.content)) {
                receivedTexts.push(update.content.text);
            }
        });

        await client.prompt("1#session1", "first turn");
        assert.deepEqual(promptsReceived, ["first turn"]);
        assert.deepEqual(receivedTexts, ["Reply: first turn"]);

        // Simulate idle SSE connection stream closing on the server
        for (const res of [...sseResponses]) {
            res.end();
        }
        await client.closed;
        assert.equal(disconnects, 1);

        // Next prompt automatically reconnects, reattaches "1#session1" via session/resume
        // with replayFrom: { type: "start" }, idempotently deduplicating "msg-1" while
        // materializing missed "replay-1" and delivering the new turn.
        await client.prompt("1#session1", "second turn after idle drop");
        assert.equal(initializeCount, 2, "client re-initialized a new ACP connection");
        assert.deepEqual(
            resumedCalls,
            [{ sessionId: "1#session1", replayFrom: { type: "start" } }],
            "bound session was automatically resumed with replayFrom: start",
        );
        assert.deepEqual(promptsReceived, ["first turn", "second turn after idle drop"]);
        assert.deepEqual(
            receivedTexts,
            ["Reply: first turn", "Replayed history message", "Reply: second turn after idle drop"],
            "already-settled msg-1 is deduplicated while missed replay-1 and new msg-2 are materialized",
        );
        assert.deepEqual(
            session.items.map((item) => (item.kind === "agent_message" ? item.text : "")),
            ["Reply: first turn", "Replayed history message", "Reply: second turn after idle drop"],
        );
    } finally {
        client.close();
        await acpServer.close();
        httpServer.closeAllConnections();
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
});

test("{§cli-problems-and-notices}: AcpClient refreshes an expired or rotated bearer token on 401 bearer-token-invalid and retries", async () => {
    const dir = mkdtempSync(join(tmpdir(), "plurnk-cred-test-"));
    let expectedRefreshToken = "refresh-1";
    let issuedTokenCounter = 0;
    let validToken = "tok-initial";
    const promptsReceived: string[] = [];

    const agentApp = createAcpAgent({ name: "mock-acp-service" })
        .onRequest(methods.agent.initialize, async () => ({
            protocolVersion: PROTOCOL_VERSION,
            info: { name: "@plurnk/plurnk-service", version: "1.0.0" },
            capabilities: {
                session: {
                    fork: {},
                    delete: {},
                    prompt: { image: {}, embeddedContext: {} },
                },
            },
        }))
        .onRequest(methods.agent.session.new, async () => ({
            sessionId: "1#session1",
            configOptions: [],
        }))
        .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
            const first = params.prompt[0];
            const text = first && "text" in first && typeof first.text === "string" ? first.text : "";
            promptsReceived.push(text);
            await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                    sessionUpdate: "state_update",
                    state: "idle",
                    stopReason: "end_turn",
                },
            });
            return { messageId: `msg-${String(promptsReceived.length)}` };
        });

    const acpServer = new AcpServer({ agent: agentApp });
    const handler = createNodeHttpHandler(acpServer);
    const httpServer = http.createServer((req, res) => {
        if (req.url === "/oauth/token" && req.method === "POST") {
            let body = "";
            req.on("data", (chunk) => {
                body += String(chunk);
            });
            req.on("end", () => {
                const params = new URLSearchParams(body);
                if (
                    params.get("grant_type") !== "refresh_token" ||
                    params.get("refresh_token") !== expectedRefreshToken
                ) {
                    res.writeHead(400, { "content-type": "application/json" });
                    res.end(JSON.stringify({ error: "invalid_grant" }));
                    return;
                }
                issuedTokenCounter += 1;
                validToken = `tok-${String(issuedTokenCounter)}`;
                expectedRefreshToken = `refresh-${String(issuedTokenCounter + 1)}`;
                res.writeHead(200, { "content-type": "application/json" });
                res.end(
                    JSON.stringify({
                        access_token: validToken,
                        refresh_token: expectedRefreshToken,
                        expires_in: 3600,
                    }),
                );
            });
            return;
        }
        if (req.headers.authorization !== `Bearer ${validToken}`) {
            res.writeHead(401, { "content-type": "application/problem+json" });
            res.end(
                JSON.stringify({
                    code: "acp/http/bearer-token-invalid",
                    stage: "authorization",
                    recovery: "Obtain a new access token from this daemon's token endpoint.",
                    retryable: false,
                    type: "https://problems.plurnk.xyz/acp/http/bearer-token-invalid",
                    title: "Bearer token invalid",
                    status: 401,
                    detail: "The access token is unknown, expired or revoked.",
                }),
            );
            return;
        }
        handler(req, res);
    });
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const addr = httpServer.address();
    assert.ok(addr && typeof addr === "object");
    const origin = `http://127.0.0.1:${String(addr.port)}`;

    const cred = new Credential({ XDG_STATE_HOME: dir });
    const grantsFile = cred.grantsPath();
    mkdirSync(join(dir, "plurnk"), { recursive: true });
    writeFileSync(
        grantsFile,
        JSON.stringify({
            [origin]: {
                issuer: origin,
                clientId: "oidc-cli",
                accessToken: "tok-initial",
                refreshToken: "refresh-1",
                expiresAt: Date.now() + 3600_000,
                tokenEndpoint: `${origin}/oauth/token`,
            },
        }),
        "utf8",
    );

    const client = new AcpClient({
        url: `${origin}/acp`,
        credential: cred,
    });

    try {
        await client.connect();
        assert.equal(issuedTokenCounter, 0);

        const created = await client.newSession("/tmp/ws");
        assert.equal(created.sessionId, "1#session1");

        await client.prompt("1#session1", "turn before token expiry");
        assert.deepEqual(promptsReceived, ["turn before token expiry"]);

        // Simulate server-side token expiry/rotation: server rejects tok-initial with 401 bearer-token-invalid
        validToken = "expired";

        await client.prompt("1#session1", "turn after token expiry");
        assert.equal(issuedTokenCounter, 1, "client refreshed stored grant for a fresh access token on 401");
        assert.deepEqual(promptsReceived, ["turn before token expiry", "turn after token expiry"]);
    } finally {
        client.close();
        await acpServer.close();
        httpServer.closeAllConnections();
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
        rmSync(dir, { recursive: true, force: true });
    }
});

test("{§cli-inline-review}: passive AcpClient without permission or elicitation handlers rejects incoming gate requests instead of cancelling them", async () => {
    let permissionOutcome: string | undefined;
    let elicitationOutcome: string | undefined;

    const agentApp = createAcpAgent({ name: "mock-acp-service" })
        .onRequest(methods.agent.initialize, async () => ({
            protocolVersion: PROTOCOL_VERSION,
            info: { name: "@plurnk/plurnk-service", version: "1.0.0" },
            capabilities: {
                session: {
                    fork: {},
                    delete: {},
                    prompt: { image: {}, embeddedContext: {} },
                },
            },
        }))
        .onRequest(methods.agent.session.resume, async ({ params, client }) => {
            try {
                const permRes = await client.request(methods.client.session.requestPermission, {
                    sessionId: params.sessionId,
                    title: "edit a.ts",
                    description: "Review the requested action.",
                    subject: {
                        type: "command",
                        command: "ls",
                        cwd: "/tmp",
                    },
                    options: [
                        { optionId: "allow_once", name: "Allow Once", kind: "allow_once" },
                        { optionId: "reject_once", name: "Reject Once", kind: "reject_once" },
                    ],
                });
                permissionOutcome = permRes.outcome.outcome;
            } catch (err) {
                permissionOutcome = `rejected:${err instanceof Error ? err.message : String(err)}`;
            }

            try {
                const elicitRes = await client.request(methods.client.elicitation.create, {
                    scope: "session",
                    sessionId: params.sessionId,
                    mode: "form",
                    message: "Answer question",
                    requestedSchema: { type: "object", properties: {} },
                });
                elicitationOutcome = elicitRes.action;
            } catch (err) {
                elicitationOutcome = `rejected:${err instanceof Error ? err.message : String(err)}`;
            }

            return { configOptions: [] };
        });

    const acpServer = new AcpServer({ agent: agentApp });
    const handler = createNodeHttpHandler(acpServer);
    const httpServer = http.createServer(handler);
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const addr = httpServer.address();
    assert.ok(addr && typeof addr === "object");

    const client = new AcpClient({
        url: `http://127.0.0.1:${String(addr.port)}/acp`,
        token: "test-token",
    });

    try {
        await client.connect();
        await client.resumeSession("1#session1", "/tmp/ws");
        assert.ok(permissionOutcome?.startsWith("rejected:"), `expected permission request to reject, got ${String(permissionOutcome)}`);
        assert.ok(elicitationOutcome?.startsWith("rejected:"), `expected elicitation request to reject, got ${String(elicitationOutcome)}`);
    } finally {
        client.close();
        await acpServer.close();
        httpServer.closeAllConnections();
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
});

test("{§cli-problems-and-notices} {§cli-conformance}: classifyPreFlightDisconnect classifies structured HTTP/JSON-RPC status and conn.signal.aborted without substring matching on server prose", () => {
    const activeController = new AbortController();
    const abortedController = new AbortController();
    abortedController.abort();

    // 404 HttpResponseError -> stale connection (expired Acp-Connection-Id)
    assert.deepEqual(
        classifyPreFlightDisconnect(
            Object.assign(new Error("HTTP 404"), { status: 404, body: '{"status":404}' }),
            activeController.signal,
        ),
        { staleConnection: true, credentialInvalid: false },
    );

    // 401 HttpResponseError or structured ProblemDetails code -> stale connection + credentialInvalid
    assert.deepEqual(
        classifyPreFlightDisconnect(
            Object.assign(new Error("HTTP 401"), {
                status: 401,
                body: JSON.stringify({ code: "acp/http/bearer-token-invalid" }),
            }),
            activeController.signal,
        ),
        { staleConnection: true, credentialInvalid: true },
    );
    assert.deepEqual(
        classifyPreFlightDisconnect(
            Object.assign(new Error("RPC error"), {
                code: -32000,
                data: { type: "https://problems.plurnk.xyz/acp/http/bearer-token-invalid" },
            }),
            activeController.signal,
        ),
        { staleConnection: true, credentialInvalid: true },
    );

    // 409 Conflict -> domain refusal, never a stale connection even if signal is aborted
    assert.deepEqual(
        classifyPreFlightDisconnect(
            Object.assign(new Error("Conflict"), {
                code: -32603,
                data: { status: 409, body: "session conflict" },
            }),
            abortedController.signal,
        ),
        { staleConnection: false, credentialInvalid: false },
    );

    // Domain 404 ProblemDetails (e.g. alias-not-found or persona-not-found) -> domain error, never a stale connection
    assert.deepEqual(
        classifyPreFlightDisconnect(
            Object.assign(new Error("Provider alias 'granite' is not declared."), {
                code: -32602,
                data: {
                    type: "https://problems.plurnk.xyz/daemon/provider/alias-not-found",
                    title: "Provider alias not found",
                    status: 404,
                },
            }),
            activeController.signal,
        ),
        { staleConnection: false, credentialInvalid: false },
    );

    // Domain JSON-RPC error whose prose happens to mention "Unknown Acp-Connection-Id" or "bearer-token-invalid"
    // on an active connection must NOT trigger a false-positive reconnect
    assert.deepEqual(
        classifyPreFlightDisconnect(
            Object.assign(
                new Error("Invalid params: Unknown Acp-Connection-Id or bearer-token-invalid in prompt text"),
                { code: -32602 },
            ),
            activeController.signal,
        ),
        { staleConnection: false, credentialInvalid: false },
    );

    // Aborted connection signal or SDK uncoded "ACP HTTP stream is closed" Error -> stale connection
    assert.deepEqual(
        classifyPreFlightDisconnect(new Error("socket hang up"), abortedController.signal),
        { staleConnection: true, credentialInvalid: false },
    );
    assert.deepEqual(
        classifyPreFlightDisconnect(new Error("ACP HTTP stream is closed"), activeController.signal),
        { staleConnection: true, credentialInvalid: false },
    );
});

test("{§cli-conformance}: PlurnkActionMap and ACP_ACTION_KINDS match conformance/acp-client.json actions 1-to-1", () => {
    const ledger = JSON.parse(
        readFileSync(new URL("../conformance/acp-client.json", import.meta.url), "utf8"),
    ) as { actions: Record<string, unknown> };
    const ledgerKinds = Object.keys(ledger.actions).sort();
    const typedKinds = [...ACP_ACTION_KINDS].sort();
    assert.deepEqual(typedKinds, ledgerKinds);
});

test("{§cli-conformance}: AcpClient.action dispatches workspace.files.{list,read,write,move,delete} (#300)", async () => {
    const received: Array<{ kind: string; workspaceId?: number; params?: Record<string, unknown> }> = [];
    const rev1 = { hash: "h1", fingerprint: "1:10:1" };
    const rev2 = { hash: "h2", fingerprint: "1:12:2" };
    const agentApp = createAcpAgent({ name: "mock-workspace-files-service" })
        .onRequest(methods.agent.initialize, async () => ({
            protocolVersion: PROTOCOL_VERSION,
            info: { name: "@plurnk/plurnk-service", version: "10.0.1" },
            capabilities: {},
        }))
        .onRequest(
            "_plurnk/action",
            (raw) => raw as { kind: string; workspaceId?: number; params?: Record<string, unknown> },
            async ({ params }) => {
                received.push(params);
                switch (params.kind) {
                    case "workspace.files.list":
                        return { projectRootKind: "project", items: [], offset: 0, total: 0 };
                    case "workspace.files.read":
                        return { path: "README.md", mimetype: "text/markdown", sizeBytes: 10, writable: true, revision: rev1, content: "# Bylaws\n" };
                    case "workspace.files.write":
                        return { path: "README.md", created: false, sizeBytes: 12, mimetype: "text/markdown", revision: rev2 };
                    case "workspace.files.move":
                        return { from: "README.md", to: "DOCS.md", sizeBytes: 12, mimetype: "text/markdown", revision: rev2 };
                    case "workspace.files.delete":
                        return { path: "DOCS.md", reclaimedBytes: 12 };
                    case "entry.write":
                        return {
                            entryId: 1,
                            target: "session://room/chat.jsonl",
                            channel: "body",
                            mimetype: "application/jsonl",
                            created: true,
                            changed: true,
                            bytes: 16,
                        };
                    case "entry.delete":
                        return {
                            target: "session://room/chat.jsonl",
                            channel: null,
                            deleted: true,
                            reclaimedBytes: 16,
                        };
                    case "workspace.actors.list":
                        return {
                            policy: "closed",
                            actors: [
                                {
                                    schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
                                    id: "kid-1",
                                    userName: "kid1",
                                    displayName: "Kid One",
                                    active: true,
                                },
                            ],
                        };
                    case "workspace.actors.set":
                        return {
                            actor: {
                                schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
                                id: "kid-1",
                                userName: "kid1",
                                displayName: "Kid One",
                                active: true,
                            },
                        };
                    case "workspace.actors.remove":
                        return { id: "kid-1", removed: true };
                    case "session.capability.attenuate":
                        return {
                            workspaceId: 1,
                            sessionId: 2,
                            capabilityScope: ["plurnk.session.prompt"],
                        };
                    case "workspace.mcp.declaredSkills":
                        return {
                            skills: [
                                {
                                    alias: "planner-guide",
                                    server: "planner",
                                    source: "https://example.test/skill.tgz",
                                    origin: "workspace",
                                    provenance: { kind: "database", source: "workspace" },
                                },
                            ],
                        };
                    case "workspace.mcp.events.watch":
                        return {
                            watching: true,
                            target: "mcp://planner/events/quest-submitted",
                        };
                    case "workspace.personas.profiles":
                        return {
                            personas: [
                                {
                                    name: "gookie-coach",
                                    title: "Scoutmaster Gookie",
                                    description: "Encouraging family study coach.",
                                    metadata: { emoji: "🐹" },
                                },
                            ],
                        };
                    case "entry.find":
                        return {
                            total: 1,
                            truncated: false,
                            items: [{ uri: "session://room/chat.jsonl", mimetype: "application/jsonl", weight: 4, channels: [] }],
                        };
                    case "stream.append":
                        return {
                            entryId: 2,
                            target: "telegram:///chats/100/messages.jsonl",
                            channel: "body",
                            mimetype: "application/jsonl",
                            state: "passive",
                            firstLine: 1,
                            lines: 1,
                            retainedBytes: 12,
                            created: true,
                        };
                    case "stream.close":
                        return {
                            entryId: 2,
                            target: "telegram:///chats/100/messages.jsonl",
                            channel: "body",
                            mimetype: "application/jsonl",
                            state: "closed",
                            firstLine: 1,
                            lines: 1,
                            retainedBytes: 12,
                            created: false,
                        };
                    case "session.reference.bind":
                    case "session.reference.read":
                    case "session.reference.ensure":
                        return {
                            namespace: "telegram",
                            reference: "chat:100",
                            workspaceId: 1,
                            workspaceName: "ws-1",
                            sessionId: 1,
                            sessionName: "main",
                            canonicalSessionId: "1#main",
                        };
                    case "session.reference.unbind":
                        return {
                            namespace: "telegram",
                            reference: "chat:100",
                            unbound: true,
                        };
                    default:
                        throw new Error(`unexpected action: ${params.kind}`);
                }
            },
        );

    const acpServer = new AcpServer({ agent: agentApp });
    const httpServer = http.createServer(createNodeHttpHandler(acpServer));
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const addr = httpServer.address();
    assert.ok(addr && typeof addr === "object");

    const client = new AcpClient({ url: `http://127.0.0.1:${String(addr.port)}/acp` });
    try {
        await client.connect();
        const listed = await client.action("workspace.files.list", { prefix: "docs/" }, { workspaceId: 1 });
        assert.equal(listed.projectRootKind, "project");
        const read = await client.action("workspace.files.read", { path: "README.md" }, { workspaceId: 1 });
        assert.equal(read.revision.hash, "h1");
        const written = await client.action(
            "workspace.files.write",
            { path: "README.md", content: "# Bylaws v2\n", expectedRevision: rev1 },
            { workspaceId: 1 },
        );
        assert.equal(written.revision.hash, "h2");
        const moved = await client.action(
            "workspace.files.move",
            { from: "README.md", to: "DOCS.md", expectedRevision: rev2 },
            { workspaceId: 1 },
        );
        assert.equal(moved.to, "DOCS.md");
        const deleted = await client.action("workspace.files.delete", { path: "DOCS.md" }, { workspaceId: 1 });
        assert.equal(deleted.reclaimedBytes, 12);
        const entryWritten = await client.action(
            "entry.write",
            { target: "session://room/chat.jsonl", content: "{\"seq\":1}\n", mode: "append" },
            { workspaceId: 1 },
        );
        assert.equal(entryWritten.created, true);
        const entryFound = await client.action("entry.find", { path: "session://room/**" }, { workspaceId: 1 });
        assert.equal(entryFound.total, 1);
        const streamAppended = await client.action(
            "stream.append",
            { target: "telegram:///chats/100/messages.jsonl", content: "{\"seq\":1}\n" },
            { workspaceId: 1 },
        );
        assert.equal(streamAppended.state, "passive");
        assert.equal(streamAppended.lines, 1);
        const streamClosed = await client.action(
            "stream.close",
            { target: "telegram:///chats/100/messages.jsonl" },
            { workspaceId: 1 },
        );
        assert.equal(streamClosed.state, "closed");
        const refBound = await client.action(
            "session.reference.bind",
            { namespace: "telegram", reference: "chat:100" },
            { workspaceId: 1, session: "main" },
        );
        assert.equal(refBound.canonicalSessionId, "1#main");
        const refRead = await client.action("session.reference.read", { namespace: "telegram", reference: "chat:100" });
        assert.equal(refRead?.canonicalSessionId, "1#main");
        const refEnsured = await client.action("session.reference.ensure", { namespace: "telegram", reference: "chat:100" });
        assert.equal(refEnsured.canonicalSessionId, "1#main");
        const refUnbound = await client.action("session.reference.unbind", { namespace: "telegram", reference: "chat:100" });
        assert.equal(refUnbound.unbound, true);
        const entryDeleted = await client.action(
            "entry.delete",
            { target: "session://room/chat.jsonl" },
            { workspaceId: 1 },
        );
        assert.equal(entryDeleted.deleted, true);
        const actorSet = await client.action(
            "workspace.actors.set",
            { actor: { id: "kid-1", userName: "kid1", displayName: "Kid One", active: true } },
            { workspaceId: 1 },
        );
        assert.equal(actorSet.actor.id, "kid-1");
        const actorsListed = await client.action("workspace.actors.list", { includeInactive: true }, { workspaceId: 1 });
        assert.equal(actorsListed.policy, "closed");
        assert.equal(actorsListed.actors.length, 1);
        const actorRemoved = await client.action("workspace.actors.remove", { id: "kid-1" }, { workspaceId: 1 });
        assert.equal(actorRemoved.removed, true);
        const attenuated = await client.action(
            "session.capability.attenuate",
            { scopes: ["plurnk.session.prompt"] },
            { workspaceId: 1, session: "kid-room" },
        );
        assert.deepEqual(attenuated.capabilityScope, ["plurnk.session.prompt"]);
        const declaredSkills = await client.action("workspace.mcp.declaredSkills", {}, { workspaceId: 1 });
        assert.equal(declaredSkills.skills[0]?.alias, "planner-guide");
        const watching = await client.action(
            "workspace.mcp.events.watch",
            { server: "planner", event: "quest-submitted" },
            { workspaceId: 1 },
        );
        assert.equal(watching.watching, true);
        const profiles = await client.action("workspace.personas.profiles", {}, { workspaceId: 1 });
        assert.equal(profiles.personas[0]?.name, "gookie-coach");
        assert.equal(profiles.personas[0]?.title, "Scoutmaster Gookie");
        assert.deepEqual(
            received.map((r) => r.kind),
            [
                "workspace.files.list",
                "workspace.files.read",
                "workspace.files.write",
                "workspace.files.move",
                "workspace.files.delete",
                "entry.write",
                "entry.find",
                "stream.append",
                "stream.close",
                "session.reference.bind",
                "session.reference.read",
                "session.reference.ensure",
                "session.reference.unbind",
                "entry.delete",
                "workspace.actors.set",
                "workspace.actors.list",
                "workspace.actors.remove",
                "session.capability.attenuate",
                "workspace.mcp.declaredSkills",
                "workspace.mcp.events.watch",
                "workspace.personas.profiles",
            ],
        );
    } finally {
        client.close();
        await acpServer.close();
        httpServer.closeAllConnections();
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
});

test("{§cli-conformance}: AcpClient.action dispatches service.quiescence and projects daemon idle readiness (#295)", async () => {
    const agentApp = createAcpAgent({ name: "mock-quiescence-service" })
        .onRequest(methods.agent.initialize, async () => ({
            protocolVersion: PROTOCOL_VERSION,
            info: { name: "@plurnk/plurnk-service", version: "10.0.1" },
            capabilities: {},
        }))
        .onRequest(
            "_plurnk/action",
            (raw) => raw as { kind: string },
            async ({ params }) => {
                assert.equal(params.kind, "service.quiescence");
                return {
                    idle: true,
                    idleSince: "2026-11-30T00:00:00.000Z",
                    blockers: [],
                    nextWakeAt: "2026-11-30T01:00:00.000Z",
                };
            },
        );

    const acpServer = new AcpServer({ agent: agentApp });
    const httpServer = http.createServer(createNodeHttpHandler(acpServer));
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const addr = httpServer.address();
    assert.ok(addr && typeof addr === "object");

    const client = new AcpClient({
        url: `http://127.0.0.1:${String(addr.port)}/acp`,
    });
    try {
        await client.connect();
        const quiescence = await client.action("service.quiescence", {});
        assert.deepEqual(quiescence, {
            idle: true,
            idleSince: "2026-11-30T00:00:00.000Z",
            blockers: [],
            nextWakeAt: "2026-11-30T01:00:00.000Z",
        });
    } finally {
        client.close();
        await acpServer.close();
        httpServer.closeAllConnections();
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
});

test("{§cli-conformance}: AcpClient.action dispatches session.config.{list,set,unset} with session context (#296)", async () => {
    const received: Array<Record<string, unknown>> = [];
    const agentApp = createAcpAgent({ name: "mock-session-config-service" })
        .onRequest(methods.agent.initialize, async () => ({
            protocolVersion: PROTOCOL_VERSION,
            info: { name: "@plurnk/plurnk-service", version: "10.0.1" },
            capabilities: {},
        }))
        .onRequest(
            "_plurnk/action",
            (raw) => raw as Record<string, unknown>,
            async ({ params }) => {
                received.push(params);
                if (params.kind === "session.config.list") {
                    return { scope: "session", entries: [], allowlist: [] };
                }
                return { scope: "session", key: "PLURNK_SERVICE_PROPOSALS", entry: null, removed: params.kind === "session.config.unset" };
            },
        );

    const acpServer = new AcpServer({ agent: agentApp });
    const httpServer = http.createServer(createNodeHttpHandler(acpServer));
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const addr = httpServer.address();
    assert.ok(addr && typeof addr === "object");

    const client = new AcpClient({
        url: `http://127.0.0.1:${String(addr.port)}/acp`,
    });
    try {
        await client.connect();
        const ctx = { workspace: "demo", session: "alpha" };
        await client.action("session.config.list", {}, ctx);
        await client.action("session.config.set", { key: "PLURNK_SERVICE_PROPOSALS", value: "accept" }, ctx);
        await client.action("session.config.unset", { key: "PLURNK_SERVICE_PROPOSALS" }, ctx);
        assert.deepEqual(
            received.map((r) => [r.kind, r.workspace, r.session]),
            [
                ["session.config.list", "demo", "alpha"],
                ["session.config.set", "demo", "alpha"],
                ["session.config.unset", "demo", "alpha"],
            ],
        );
    } finally {
        client.close();
        await acpServer.close();
        httpServer.closeAllConnections();
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
});

test("{§cli-conformance}: AcpClient.action dispatches session.{mcp,skills}.{list,enable,disable,remove} with session context", async () => {
    const received: Array<Record<string, unknown>> = [];
    const agentApp = createAcpAgent({ name: "mock-session-functionality-service" })
        .onRequest(methods.agent.initialize, async () => ({
            protocolVersion: PROTOCOL_VERSION,
            info: { name: "@plurnk/plurnk-service", version: "14.10.0" },
            capabilities: {},
        }))
        .onRequest(
            "_plurnk/action",
            (raw) => raw as Record<string, unknown>,
            async ({ params }) => {
                received.push(params);
                if (typeof params.kind === "string" && params.kind.endsWith(".list")) {
                    return { definitions: [], total: 0, offset: 0, limit: 50 };
                }
                if (typeof params.kind === "string" && params.kind.endsWith(".remove")) {
                    return { alias: params.alias, removed: true };
                }
                return { definition: { alias: params.alias, state: "active", origin: "session" } };
            },
        );

    const acpServer = new AcpServer({ agent: agentApp });
    const httpServer = http.createServer(createNodeHttpHandler(acpServer));
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const addr = httpServer.address();
    assert.ok(addr && typeof addr === "object");

    const client = new AcpClient({
        url: `http://127.0.0.1:${String(addr.port)}/acp`,
    });
    try {
        await client.connect();
        const ctx = { workspace: "demo", session: "alpha" };
        await client.action("session.mcp.list", {}, ctx);
        await client.action("session.mcp.enable", { alias: "browser" }, ctx);
        await client.action("session.mcp.disable", { alias: "browser" }, ctx);
        await client.action("session.mcp.remove", { alias: "browser" }, ctx);
        await client.action("session.skills.list", {}, ctx);
        await client.action("session.skills.enable", { alias: "audit-kit" }, ctx);
        await client.action("session.skills.disable", { alias: "audit-kit" }, ctx);
        await client.action("session.skills.remove", { alias: "audit-kit" }, ctx);
        assert.deepEqual(
            received.map((r) => [r.kind, r.workspace, r.session]),
            [
                ["session.mcp.list", "demo", "alpha"],
                ["session.mcp.enable", "demo", "alpha"],
                ["session.mcp.disable", "demo", "alpha"],
                ["session.mcp.remove", "demo", "alpha"],
                ["session.skills.list", "demo", "alpha"],
                ["session.skills.enable", "demo", "alpha"],
                ["session.skills.disable", "demo", "alpha"],
                ["session.skills.remove", "demo", "alpha"],
            ],
        );
    } finally {
        client.close();
        await acpServer.close();
        httpServer.closeAllConnections();
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
});

test("{§cli-conformance}: AcpSession.applyUpdate upserts matching messageId items in place across interleaved chunks and full message updates (#236)", () => {
    const session = new AcpSession("1#session1");

    session.applyUpdate({
        sessionUpdate: "agent_thought_chunk",
        messageId: "thought-1",
        content: { type: "text", text: "First part. " },
    });
    // Interleaved tool_call_update clears #activeStreamMessage
    session.applyUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: "1/1/1",
        title: "read (workspace:///README.md)",
        status: "completed",
    });
    // Subsequent thought delta with the same messageId appends in place rather than pushing a duplicate item
    session.applyUpdate({
        sessionUpdate: "agent_thought_chunk",
        messageId: "thought-1",
        content: { type: "text", text: "Second part." },
    });
    const thoughts = session.items.filter((i): i is AcpMessageItem => i.kind === "agent_thought");
    assert.equal(thoughts.length, 1);
    assert.equal(thoughts[0]?.id, "thought-1");
    assert.equal(thoughts[0]?.text, "First part. Second part.");

    // Full message upsert with modified content for an existing messageId patches in place
    session.applyUpdate({
        sessionUpdate: "agent_message",
        messageId: "1/1/2",
        content: [{ type: "text", text: "Initial reply" }],
    });
    session.applyUpdate({
        sessionUpdate: "agent_message",
        messageId: "1/1/2",
        content: [{ type: "text", text: "Edited reply" }],
    });
    const replies = session.items.filter((i): i is AcpMessageItem => i.kind === "agent_message");
    assert.equal(replies.length, 1);
    assert.equal(replies[0]?.id, "1/1/2");
    assert.equal(replies[0]?.text, "Edited reply");

    // Plan updates and removals key by planId, supporting items and markdown variants
    session.applyUpdate({
        sessionUpdate: "plan_update",
        plan: { type: "markdown", planId: "mem:///plan", content: "# Memory Plan" },
    });
    session.applyUpdate({
        sessionUpdate: "plan_update",
        plan: {
            type: "items",
            planId: "plan:checklist",
            entries: [{ content: "Verify 2.7.0", priority: "high", status: "in_progress" }],
        },
    });
    const plansBeforeRemove = session.items.filter((i): i is AcpPlanState => i.kind === "plan");
    assert.equal(plansBeforeRemove.length, 2);
    session.applyUpdate({
        sessionUpdate: "plan_removed",
        planId: "mem:///plan",
    });
    const plansAfterRemove = session.items.filter((i): i is AcpPlanState => i.kind === "plan");
    assert.equal(plansAfterRemove.length, 1);
    assert.deepEqual(plansAfterRemove[0]?.plan, {
        type: "items",
        planId: "plan:checklist",
        entries: [{ content: "Verify 2.7.0", priority: "high", status: "in_progress" }],
    });

    // SubagentUpdate patches capabilities, cwd, and additionalDirectories
    session.applyUpdate({
        sessionUpdate: "subagent_update",
        sessionId: "1#worker",
        title: "worker",
        capabilities: { cancel: {} },
        state: { state: "running" },
        cwd: "/workspace/child",
        additionalDirectories: ["/workspace/shared"],
    });
    const sub = session.subagents.get("1#worker");
    assert.deepEqual(sub?.capabilities, { cancel: {} });
    assert.equal(sub?.cwd, "/workspace/child");
    assert.deepEqual(sub?.additionalDirectories, ["/workspace/shared"]);
});

test("{§cli-subcommands}: runCliConfig rejects unknown session config option ids with exitCode 64 and points daemon config queries to plurnk daemon config", async () => {
    const configOptions = [
        {
            type: "select" as const,
            configId: "model",
            name: "Model",
            currentValue: "fast",
            options: [{ value: "fast", name: "fast" }],
        },
        {
            type: "boolean" as const,
            configId: "yolo",
            name: "YOLO",
            currentValue: false,
        },
    ];
    const agentApp = createAcpAgent({ name: "mock-acp-service" })
        .onRequest(methods.agent.initialize, async () => ({
            protocolVersion: PROTOCOL_VERSION,
            info: { name: "@plurnk/plurnk-service", version: "1.0.0" },
            capabilities: {
                session: {
                    fork: {},
                    delete: {},
                    prompt: { image: {}, embeddedContext: {} },
                },
            },
        }))
        .onRequest(methods.agent.session.new, async () => ({
            sessionId: "1#session1",
            configOptions,
        }));

    const acpServer = new AcpServer({ agent: agentApp });
    const handler = createNodeHttpHandler(acpServer);
    const httpServer = http.createServer(handler);
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const addr = httpServer.address();
    assert.ok(addr && typeof addr === "object");

    const baseOpts = {
        url: `http://127.0.0.1:${String(addr.port)}/acp`,
        explicitAcpUrl: true,
        host: "127.0.0.1",
        port: addr.port,
        credential: new Credential({}),
        env: { PLURNK_CLIENT_TOKEN: "test-token" },
        cwd: "/tmp/ws",
        workspace: "ws",
        sessionId: "session1",
        termSession: "session1",
        autostart: false,
        daemonTimeoutMs: 500,
        oauthTimeoutMs: 500,
        cancelGraceMs: 500,
        yolo: false,
        auto: false,
        bell: false,
        json: false,
        previewLines: 5,
        historyEntries: 20,
        mermaidTimeoutMs: 500,
        color: "auto" as const,
    };

    try {
        await assert.rejects(
            () => runCliConfig("defaults", undefined, baseOpts),
            (err: unknown) => {
                assert.ok(err instanceof Error);
                assert.equal((err as { exitCode?: number }).exitCode, 64);
                assert.match(err.message, /Unknown session config option "defaults" \(available: model, yolo\)/);
                assert.match(err.message, /plurnk daemon config defaults/);
                return true;
            },
        );
        await assert.rejects(
            () => runCliConfig("unknown_key", undefined, baseOpts),
            (err: unknown) => {
                assert.ok(err instanceof Error);
                assert.equal((err as { exitCode?: number }).exitCode, 64);
                assert.match(err.message, /Unknown session config option "unknown_key" \(available: model, yolo\)/);
                assert.match(err.message, /plurnk daemon config/);
                return true;
            },
        );
    } finally {
        await acpServer.close();
        httpServer.closeAllConnections();
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
});

test("{§cli-invocation} {§cli-conformance}: pure-ACPv2 _meta-scrubbed transport preserves standard ACPv2 projection (#252)", async () => {
    const scrubbed = scrubAcpMeta({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
            sessionId: "1#session1",
            update: {
                sessionUpdate: "tool_call_update",
                toolCallId: "1/1/1",
                status: "completed",
                _meta: {
                    plurnk: { op: "read", secret: true },
                    "io.modelcontextprotocol/related-task": { taskId: "t-1" },
                },
            },
            _meta: {
                plurnk: { workspaceId: 1 },
            },
        },
    }) as {
        params: {
            _meta?: unknown;
            update: { _meta?: Record<string, unknown> };
        };
    };
    assert.equal(scrubbed.params._meta, undefined);
    assert.deepEqual(scrubbed.params.update._meta, {
        "io.modelcontextprotocol/related-task": { taskId: "t-1" },
    });

    let serverReceivedNewMeta: unknown = "unset";
    let serverReceivedPromptMeta: unknown = "unset";

    const agentApp = createAcpAgent({ name: "mock-acp-service" })
        .onRequest(methods.agent.initialize, async () => ({
            protocolVersion: PROTOCOL_VERSION,
            info: { name: "@plurnk/plurnk-service", version: "1.0.0" },
            capabilities: {
                session: {
                    fork: {},
                    delete: {},
                    prompt: { image: {}, embeddedContext: {} },
                },
            },
        }))
        .onRequest(methods.agent.session.new, async ({ params }) => {
            serverReceivedNewMeta = params._meta;
            return {
                sessionId: "1#session1",
                configOptions: [],
                _meta: { plurnk: { workspace: { id: 1, name: "ws" } } },
            };
        })
        .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
            serverReceivedPromptMeta = params._meta;
            await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                    sessionUpdate: "agent_message_chunk",
                    messageId: "1/1/2",
                    content: { type: "text", text: "Pure ACP reply" },
                    _meta: { plurnk: { op: "done", status: 200 } },
                },
            });
            await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                    sessionUpdate: "token_usage",
                    model: "claude-sonnet-4-6",
                    usage: {
                        inputTokens: 120,
                        outputTokens: 30,
                        totalTokens: 150,
                    },
                    _meta: { plurnk: { turnId: 1 } },
                },
            });
            await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                    sessionUpdate: "usage_update",
                    used: 150,
                    size: 10000,
                    cumulativeUsage: {
                        inputTokens: 120,
                        outputTokens: 30,
                        totalTokens: 150,
                    },
                },
            });
            await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                    sessionUpdate: "state_update",
                    state: "idle",
                    stopReason: "end_turn",
                    _meta: { plurnk: { terminal: { status: 200, turnCount: 1 } } },
                },
            });
            return { messageId: "m-1", _meta: { plurnk: { loopId: 1 } } };
        });

    const acpServer = new AcpServer({ agent: agentApp });
    const handler = createNodeHttpHandler(acpServer);
    const httpServer = http.createServer(handler);
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const addr = httpServer.address();
    assert.ok(addr && typeof addr === "object");

    let session: AcpSession | null = null;
    const client = new PureAcpTestClient({
        url: `http://127.0.0.1:${String(addr.port)}/acp`,
        token: "test-token",
        onSessionUpdate: (notification) => {
            session?.applyUpdate(notification.update);
        },
    });

    try {
        await client.connect();
        const created = await client.newSession("/tmp/ws", {
            _meta: { plurnk: { workspace: "ws", session: "session1" } },
        });
        assert.equal(serverReceivedNewMeta, undefined, "outbound session/new _meta must be scrubbed");
        assert.equal(created._meta, undefined, "inbound session/new _meta must be scrubbed");
        session = new AcpSession(created.sessionId, {
            configOptions: created.configOptions,
            meta: created._meta as Record<string, unknown> | undefined,
        });
        const idleArrived = new Promise<void>((resolve) => {
            session?.onUpdate((u) => {
                if (SessionUpdate.isStateUpdate(u) && u.state === "idle") {
                    resolve();
                }
            });
        });

        await client.prompt(session.sessionId, "hello", {
            _meta: { plurnk: { maxTurns: 3 } },
        });
        await idleArrived;
        assert.equal(serverReceivedPromptMeta, undefined, "outbound session/prompt _meta must be scrubbed");
        assert.equal(session.lastAgentMessageText(), "Pure ACP reply");
        assert.equal(session.lastStateMeta, undefined, "inbound state_update _meta must be scrubbed");
        assert.equal(session.usage?.inputTokens, 120);
        assert.equal(session.usage?.outputTokens, 30);
        assert.equal(session.usage?.totalTokens, 150);
        assert.equal(session.lastTokenUsage?.model, "claude-sonnet-4-6");
        assert.equal(session.lastTokenUsage?.meta, undefined, "inbound token_usage _meta must be scrubbed");
    } finally {
        client.close();
        await acpServer.close();
        httpServer.closeAllConnections();
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
});

test("{§cli-conformance} {§cli-rendering}: AcpClient.sessionOptions queries pre-session options and SessionPresenter handles ToolCallContent.isSession (#256)", async () => {
    const receivedRequests: Array<{ cwd: string; sessionId?: string }> = [];

    const agentApp = createAcpAgent({ name: "mock-acp-service" })
        .onRequest(methods.agent.initialize, async () => ({
            protocolVersion: PROTOCOL_VERSION,
            info: { name: "@plurnk/plurnk-service", version: "1.0.0" },
            capabilities: {
                session: {
                    options: {},
                    fork: {},
                    delete: {},
                    prompt: { image: {}, embeddedContext: {} },
                },
            },
        }))
        .onRequest(methods.agent.session.options, async ({ params }) => {
            receivedRequests.push({
                cwd: params.cwd,
                ...(params.sessionId != null ? { sessionId: params.sessionId } : {}),
            });
            return {
                configOptions: [
                    {
                        configId: "mode",
                        name: "Mode",
                        category: "mode",
                        type: "select",
                        currentValue: "default",
                        options: [
                            { value: "default", name: "Default" },
                            { value: "plan", name: "Plan" },
                        ],
                    },
                ],
                availableCommands: [{ type: "command", name: "help", description: "Help" }],
            };
        });

    const acpServer = new AcpServer({ agent: agentApp });
    const handler = createNodeHttpHandler(acpServer);
    const httpServer = http.createServer(handler);
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const addr = httpServer.address();
    assert.ok(addr && typeof addr === "object");

    const client = new AcpClient({
        url: `http://127.0.0.1:${String(addr.port)}/acp`,
        token: "test-token",
    });

    try {
        const init = await client.connect();
        assert.deepEqual(init.capabilities?.session?.options, {});

        const preOpts = await client.sessionOptions("/tmp/ws");
        assert.equal(preOpts.configOptions?.length, 1);
        assert.equal(preOpts.configOptions?.[0]?.configId, "mode");
        assert.equal(preOpts.availableCommands?.[0]?.name, "help");

        const existingOpts = await client.sessionOptions("/tmp/ws", { sessionId: "1#session1" });
        assert.equal(existingOpts.configOptions?.[0]?.configId, "mode");
        assert.deepEqual(receivedRequests, [
            { cwd: "/tmp/ws" },
            { cwd: "/tmp/ws", sessionId: "1#session1" },
        ]);

        const session = new AcpSession("1#session1");
        const presenter = new SessionPresenter({
            workspaceName: "ws",
            sessionName: "session1",
            model: "fast",
            yolo: false,
        });
        const sessionToolUpdate = {
            sessionUpdate: "tool_call_update" as const,
            toolCallId: "1/1/1",
            title: "work worker",
            status: "completed" as const,
            content: [{ type: "session" as const, sessionId: "1#worker" }],
            _meta: { plurnk: { op: "note" } },
        };
        session.applyUpdate(sessionToolUpdate);
        assert.equal(session.items[0]?.kind, "tool_call");
        if (session.items[0]?.kind === "tool_call") {
            assert.deepEqual(session.items[0].content, [{ type: "session", sessionId: "1#worker" }]);
        }

        const frames = presenter.apply(sessionToolUpdate);
        const opFrame = frames.find((f) => f.kind === "tool_call");
        assert.ok(opFrame && opFrame.kind === "tool_call");
        assert.equal(opFrame.noteBody, "[session] 1#worker");
    } finally {
        client.close();
        await acpServer.close();
        httpServer.closeAllConnections();
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
});

test("{§cli-conformance} {§cli-output-channels} {§cli-interactive-command-discovery} {§cli-sessions-topology}: AcpClient advertises ACPv2 2.7.0 skill and promptSuggestions capabilities, buildPromptBlocks emits inline skill blocks, and completeInput completes $skill and prompt suggestions", async () => {
    let observedCapabilities: unknown = null;
    let observedForkParams: unknown = null;
    const agentApp = createAcpAgent({ name: "mock-acp-270" })
        .onRequest(methods.agent.initialize, async ({ params }) => {
            observedCapabilities = params.capabilities;
            return {
                protocolVersion: PROTOCOL_VERSION,
                info: { name: "mock-acp-270", version: "2.7.0" },
                capabilities: {
                    session: {
                        fork: {},
                        prompt: {
                            skill: { inline: {} },
                        },
                    },
                },
            };
        })
        .onRequest(methods.agent.session.fork, async ({ params }) => {
            observedForkParams = params;
            return {
                sessionId: "1#forked",
                availableCommands: [
                    { type: "skill", name: "triage", description: "Triage build failures" },
                ],
            };
        });

    const acpServer = new AcpServer({ agent: agentApp });
    const handler = createNodeHttpHandler(acpServer);
    const httpServer = http.createServer(handler);
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const addr = httpServer.address();
    assert.ok(addr && typeof addr === "object");

    const client = new AcpClient({
        url: `http://127.0.0.1:${String(addr.port)}/acp`,
        token: "test-token",
    });

    try {
        await client.connect();
        assert.deepEqual(observedCapabilities, {
            session: {
                commands: { skill: {} },
                promptSuggestions: {},
                rewind: {},
            },
        });

        const forked = await client.forkSession("1#session1", "/tmp/ws", {
            cursorId: "after:1/2/3",
            systemPrompt: {
                mode: "append",
                content: [{ type: "text", text: "Extra role" }],
            },
        });
        assert.equal(forked.sessionId, "1#forked");
        assert.deepEqual(observedForkParams, {
            sessionId: "1#session1",
            cwd: "/tmp/ws",
            cursorId: "after:1/2/3",
            systemPrompt: {
                mode: "append",
                content: [{ type: "text", text: "Extra role" }],
            },
        });

        const availableCommands = [
            { type: "skill" as const, name: "triage", description: "Triage build failures" },
            { type: "skill" as const, name: "release.audit", description: "Audit release" },
            { type: "command" as const, name: "compact", description: "Non-skill command" },
        ];
        assert.deepEqual(
            buildPromptBlocks(
                "Check ($triage, $release.audit.) and keep $HOME/$100/$compact literal",
                availableCommands,
            ),
            [
                { type: "text", text: "Check (" },
                { type: "skill", name: "triage" },
                { type: "text", text: ", " },
                { type: "skill", name: "release.audit" },
                { type: "text", text: ".) and keep $HOME/$100/$compact literal" },
            ],
        );
        assert.deepEqual(buildPromptBlocks("$triage", availableCommands), [
            { type: "skill", name: "triage" },
        ]);
        assert.equal(contentBlockToText({ type: "skill", name: "triage" }), "$triage");

        const session = new AcpSession("1#session1", { availableCommands });
        assert.equal(session.availableCommands.length, 3);
        assert.equal(session.replayComplete, false);
        session.applyUpdate({ sessionUpdate: "replay_complete" });
        assert.equal(session.replayComplete, true);
        session.applyUpdate({
            sessionUpdate: "prompt_suggestions_update",
            suggestions: [{ prompt: [{ type: "text", text: "Run $triage on CI" }] }],
        });
        assert.equal(session.promptSuggestions.length, 1);
        session.applyUpdate({
            sessionUpdate: "cursor_update",
            cursorId: "after:1/1/1",
            anchor: { type: "agent_message", messageId: "1/1/1", position: "after" },
            capabilities: { fork: {} },
            _meta: { turn: 1, tag: "a" },
        });
        session.applyUpdate({
            sessionUpdate: "cursor_update",
            cursorId: "after:1/1/1",
            capabilities: null,
            _meta: { tag: null, extra: true },
        });
        assert.deepEqual(session.cursors.get("after:1/1/1"), {
            cursorId: "after:1/1/1",
            anchor: { type: "agent_message", messageId: "1/1/1", position: "after" },
            capabilities: null,
            meta: { turn: 1, extra: true },
        });
        session.applyUpdate({
            sessionUpdate: "usage_update",
            used: 400,
            size: 2000,
        });
        session.applyUpdate({
            sessionUpdate: "usage_update",
            size: null,
        });
        assert.equal(session.usage?.used, 400);
        assert.equal(session.usage?.size, 0);
        const preRewindItemsCount = session.items.length;
        session.applyUpdate({
            sessionUpdate: "agent_message",
            messageId: "rewind:anchor",
            content: [{ type: "text", text: "Checkpoint" }],
        });
        session.applyUpdate({
            sessionUpdate: "cursor_update",
            cursorId: "after:rewind:anchor",
            anchor: { type: "agent_message", messageId: "rewind:anchor", position: "after" },
            capabilities: { rewind: {} },
        });
        session.applyUpdate({
            sessionUpdate: "agent_message",
            messageId: "rewind:discarded",
            content: [{ type: "text", text: "Discarded future" }],
        });
        session.applyUpdate({
            sessionUpdate: "cursor_update",
            cursorId: "after:rewind:discarded",
            anchor: { type: "agent_message", messageId: "rewind:discarded", position: "after" },
        });
        session.applyUpdate({
            sessionUpdate: "session_rewound",
            cursorId: "after:rewind:anchor",
        });
        assert.equal(session.items.length, preRewindItemsCount + 1);
        assert.equal(session.lastAgentMessageText(), "Checkpoint");
        assert.equal(session.cursors.has("after:rewind:anchor"), false);
        assert.equal(session.cursors.has("after:rewind:discarded"), false);
        session.applyUpdate({
            sessionUpdate: "state_update",
            state: "running",
            background: [{ type: "terminal", terminalId: "term:9" }],
        });
        assert.equal(session.promptSuggestions.length, 0);
        assert.deepEqual(session.background, [{ type: "terminal", terminalId: "term:9" }]);

        const skillCompletion = await completeInput(
            "Please run $tr",
            {
                cwd: "/tmp",
                getProjectRoot: () => "/tmp",
                getSkills: () => [
                    { name: "triage", description: "Triage build failures" },
                    { name: "trace", description: "Trace spans" },
                ],
            },
        );
        assert.deepEqual(skillCompletion, {
            prefix: "tr",
            suggestions: [
                { value: "triage", description: "Triage build failures" },
                { value: "trace", description: "Trace spans" },
            ],
        });

        const promptSuggestionCompletion = await completeInput(
            "",
            {
                cwd: "/tmp",
                getProjectRoot: () => "/tmp",
                getPromptSuggestions: () => ["Run tests", "Summarize diff"],
            },
            { force: true },
        );
        assert.deepEqual(promptSuggestionCompletion, {
            prefix: "",
            suggestions: [
                { value: "Run tests", description: "suggested prompt" },
                { value: "Summarize diff", description: "suggested prompt" },
            ],
        });

        const rewindCompletion = await completeInput(
            "/rewind after:",
            {
                cwd: "/tmp",
                getProjectRoot: () => "/tmp",
                getCursors: () => ["before:1/1/1", "after:1/1/1", "after:1/2/1"],
            },
        );
        assert.deepEqual(rewindCompletion, {
            prefix: "after:",
            suggestions: [
                { value: "after:1/1/1", description: "session cursor", lcp: "after:1/" },
                { value: "after:1/2/1", description: "session cursor" },
            ],
        });
        const rootReCompletion = await completeInput("/re", {
            cwd: "/tmp",
            getProjectRoot: () => "/tmp",
        });
        assert.ok(rootReCompletion.suggestions.some((s) => s.value === "/rewind"));
        const retiredCompletion = await completeInput("/ro", {
            cwd: "/tmp",
            getProjectRoot: () => "/tmp",
        });
        assert.deepEqual(retiredCompletion.suggestions, []);
        const helpRewindCompletion = await completeInput("/help rew", {
            cwd: "/tmp",
            getProjectRoot: () => "/tmp",
        });
        assert.deepEqual(helpRewindCompletion.suggestions.map((s) => s.value), ["rewind"]);
    } finally {
        client.close();
        await acpServer.close();
        httpServer.closeAllConnections();
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
});

test("{§cli-conformance} {§cli-sessions-topology} {§cli-session-status}: AcpClient reports package.json version on initialize, passes sessionName on forkSession, and replays auto-reconnect with window/interactive _meta without duplicating multi-chunk history", async () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
        readonly version: string;
    };
    const sseResponses = new Set<http.ServerResponse>();
    const observedClientInfos: Array<{ name?: string; version?: string; rewindCap?: unknown }> = [];
    const observedResumeRequests: Array<Record<string, unknown>> = [];
    const observedForkRequests: Array<Record<string, unknown>> = [];
    let promptTurn = 0;

    const agentApp = createAcpAgent({ name: "mock-reconnect-meta" })
        .onRequest(methods.agent.initialize, async ({ params }) => {
            observedClientInfos.push({
                name: params.info?.name,
                version: params.info?.version,
                rewindCap: params.capabilities?.session?.rewind,
            });
            assert.deepEqual(params.capabilities?.session?.rewind, {});
            return {
                protocolVersion: PROTOCOL_VERSION,
                info: { name: "@plurnk/plurnk-service", version: "6.0.0" },
                capabilities: {
                    session: {
                        fork: {},
                        resume: {},
                        prompt: {},
                    },
                },
            };
        })
        .onRequest(methods.agent.session.new, async () => ({
            sessionId: "1#session1",
            configOptions: [],
        }))
        .onRequest(methods.agent.session.fork, async ({ params }) => {
            observedForkRequests.push(params as unknown as Record<string, unknown>);
            const plurnkMeta = (params._meta?.plurnk ?? undefined) as { sessionName?: string } | undefined;
            const forkName = plurnkMeta?.sessionName ?? "fork-1";
            return {
                sessionId: `1#${forkName}`,
                configOptions: [],
                _meta: { plurnk: { sessionName: forkName } },
            };
        })
        .onRequest(methods.agent.session.resume, async ({ params, client }) => {
            observedResumeRequests.push(params as unknown as Record<string, unknown>);
            // Replay multi-chunk historical message and notice from turn 1, then emit replay_complete.
            await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                    sessionUpdate: "agent_message_chunk",
                    messageId: "m-1",
                    content: { type: "text", text: "Hello " },
                },
            });
            await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                    sessionUpdate: "agent_message_chunk",
                    messageId: "m-1",
                    content: { type: "text", text: "world!" },
                },
            });
            await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                    sessionUpdate: "notice",
                    severity: "info",
                    title: "historical-notice",
                    description: "Already seen before disconnect",
                },
            });
            await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                    sessionUpdate: "replay_complete",
                },
            });
            return { configOptions: [] };
        })
        .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
            promptTurn += 1;
            if (promptTurn === 1) {
                await client.notify(methods.client.session.update, {
                    sessionId: params.sessionId,
                    update: {
                        sessionUpdate: "agent_message_chunk",
                        messageId: "m-1",
                        content: { type: "text", text: "Hello " },
                    },
                });
                await client.notify(methods.client.session.update, {
                    sessionId: params.sessionId,
                    update: {
                        sessionUpdate: "agent_message_chunk",
                        messageId: "m-1",
                        content: { type: "text", text: "world!" },
                    },
                });
                await client.notify(methods.client.session.update, {
                    sessionId: params.sessionId,
                    update: {
                        sessionUpdate: "notice",
                        severity: "info",
                        title: "historical-notice",
                        description: "Already seen before disconnect",
                    },
                });
            } else {
                await client.notify(methods.client.session.update, {
                    sessionId: params.sessionId,
                    update: {
                        sessionUpdate: "agent_message_chunk",
                        messageId: "m-2",
                        content: { type: "text", text: "Fresh reply" },
                    },
                });
            }
            await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                    sessionUpdate: "state_update",
                    state: "idle",
                    stopReason: "end_turn",
                },
            });
            return { stopReason: "end_turn", messageId: `m-${String(promptTurn)}` };
        });

    const acpServer = new AcpServer({ agent: agentApp });
    const handler = createNodeHttpHandler(acpServer);
    const httpServer = http.createServer((req, res) => {
        if (req.method === "GET") {
            sseResponses.add(res);
            res.once("close", () => sseResponses.delete(res));
        }
        handler(req, res);
    });
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const addr = httpServer.address();
    assert.ok(addr && typeof addr === "object");

    const client = new AcpClient({
        url: `http://127.0.0.1:${String(addr.port)}/acp`,
        token: "test-token",
    });

    try {
        await client.connect();
        assert.equal(observedClientInfos[0]?.name, "@plurnk/plurnk");
        assert.equal(observedClientInfos[0]?.version, pkg.version);
        assert.notEqual(pkg.version, "1.0.0");

        const forked = await client.forkSession("1#session1", "/tmp/ws", { sessionName: "named-fork" });
        assert.equal(forked.sessionId, "1#named-fork");
        assert.deepEqual(observedForkRequests[0], {
            sessionId: "1#session1",
            cwd: "/tmp/ws",
            _meta: { plurnk: { sessionName: "named-fork" } },
        });
        client.untrackSession("1#named-fork");

        const created = await client.newSession("/tmp/ws", {
            _meta: { plurnk: { interactive: true, window: true } },
        });
        const session = new AcpSession(created.sessionId, { interactive: true, window: true });
        client.trackSession(session, { cwd: "/tmp/ws", interactive: true, window: true });

        const liveChunks: string[] = [];
        const liveNotices: string[] = [];
        let sawReplayComplete = false;
        session.onUpdate((update) => {
            if (SessionUpdate.isAgentMessageChunk(update) && ContentBlock.isText(update.content)) {
                liveChunks.push(update.content.text);
            } else if (SessionUpdate.isNotice(update)) {
                liveNotices.push(update.title);
            } else if (SessionUpdate.isReplayComplete(update)) {
                sawReplayComplete = true;
            }
        });
        client.onSessionUpdate((n) => {
            if (n.sessionId === session.sessionId) {
                session.applyUpdate(n.update);
            }
        });

        await client.prompt(session.sessionId, "First");
        const waitUntil = async (pred: () => boolean) => {
            const deadline = Date.now() + 3000;
            while (!pred() && Date.now() < deadline) {
                await new Promise((r) => setTimeout(r, 15));
            }
            assert.ok(pred());
        };
        await waitUntil(() => liveChunks.join("") === "Hello world!");
        assert.deepEqual(liveNotices, ["historical-notice"]);

        // Drop SSE to force auto-reconnect on next prompt
        for (const res of [...sseResponses]) {
            res.end();
        }
        await new Promise((r) => setTimeout(r, 40));

        await client.prompt(session.sessionId, "Second");
        await waitUntil(() => liveChunks.includes("Fresh reply"));

        assert.equal(observedResumeRequests.length, 1);
        assert.deepEqual(observedResumeRequests[0], {
            sessionId: "1#session1",
            cwd: "/tmp/ws",
            replayFrom: { type: "start" },
            _meta: {
                plurnk: {
                    window: true,
                    bodies: "link",
                    interactive: true,
                },
            },
        });
        assert.equal(sawReplayComplete, true);
        assert.equal(session.replaying, false);
        assert.equal(session.replayComplete, true);
        // Multi-chunk historical "Hello " + "world!" and notice must NOT be duplicated on live listeners or items!
        assert.deepEqual(liveChunks, ["Hello ", "world!", "Fresh reply"]);
        assert.deepEqual(liveNotices, ["historical-notice"]);
        const msgItems = session.items.filter((i): i is AcpMessageItem => i.kind === "agent_message");
        assert.deepEqual(
            msgItems.map((m) => m.text),
            ["Hello world!", "Fresh reply"],
        );
    } finally {
        client.close();
        await acpServer.close();
        httpServer.closeAllConnections();
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
});

test("{§cli-conformance} {§cli-problems-and-notices}: WebSocket AcpClient normalizes failed handshake ErrorEvents into Error instances without unhandled conn.closed rejections (#358)", async () => {
    const httpServer = http.createServer((_req, res) => {
        res.writeHead(503).end();
    });
    httpServer.on("upgrade", (_req, socket) => {
        socket.end("HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/problem+json\r\n\r\n{}");
    });
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const addr = httpServer.address();
    assert.ok(addr && typeof addr === "object");

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
        unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    const client = new AcpClient({
        url: `ws://127.0.0.1:${String(addr.port)}/acp`,
        token: "test-token",
    });

    try {
        await assert.rejects(
            () => client.connect(),
            (err: unknown) => {
                assert.ok(err instanceof Error, "connect() must reject with an Error instance, not a raw ErrorEvent");
                assert.match(err.message, /WebSocket|closed/iu);
                return true;
            },
        );
        await new Promise((r) => setTimeout(r, 50));
        assert.deepEqual(unhandled, [], "failed WebSocket handshake must emit zero unhandledRejection events");
    } finally {
        process.off("unhandledRejection", onUnhandled);
        client.close();
        httpServer.closeAllConnections();
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
});

