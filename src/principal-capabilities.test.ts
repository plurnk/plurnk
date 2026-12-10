// Principal capability reflection (`initialize` `_meta.plurnk.policy.capabilities`),
// reduced-authority terminal posture, and terminal `403` Problem rendering tests
// ({§cli-repl-mode}, {§cli-problems-and-notices}, {§cli-output-channels}, {§cli-subcommands}, {§cli-conformance}).

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import type { Terminal } from "@earendil-works/pi-tui";
import { createNodeHttpHandler } from "@agentclientprotocol/sdk/experimental/node";
import { AcpServer } from "@agentclientprotocol/sdk/experimental/server";
import {
    agent as createAcpAgent,
    methods,
    PROTOCOL_VERSION,
    RequestError,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import {
    AcpClient,
    classifyPreFlightDisconnect,
    extractPrincipalCapabilities,
    isForbiddenError,
    type PrincipalCapabilities,
} from "./acp-client.ts";
import {
    ClientCliError,
    ensureDaemonConnected,
    type CliCommonOptions,
} from "./cli-connection.ts";
import Credential from "./credential.ts";
import { extractActionProblem, formatActionErrorDetail } from "./presenter-formatters.ts";
import { runReplSession } from "./repl-session.ts";
import { runTermViewport } from "./term-viewport.ts";

const BIN_PATH = new URL("../bin/plurnk.js", import.meta.url).pathname;

const makeCliOpts = (
    url: string,
    port: number,
    tmpDir: string,
    overrides: Partial<CliCommonOptions> = {},
): CliCommonOptions => ({
    url,
    explicitAcpUrl: true,
    host: "127.0.0.1",
    port,
    credential: new Credential({ HOME: tmpDir, XDG_STATE_HOME: tmpDir }),
    env: { HOME: tmpDir, XDG_STATE_HOME: tmpDir, PATH: process.env.PATH ?? "" },
    cwd: tmpDir,
    termSession: "session1",
    autostart: false,
    daemonTimeoutMs: 1500,
    oauthTimeoutMs: 1500,
    cancelGraceMs: 200,
    yolo: false,
    auto: false,
    bell: false,
    json: false,
    previewLines: 3,
    historyEntries: 5,
    mermaidTimeoutMs: 1000,
    color: "never",
    ...overrides,
});

const runBin = async (
    args: readonly string[],
    env: Record<string, string>,
): Promise<{ readonly status: number | null; readonly stdout: string; readonly stderr: string }> =>
    await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [BIN_PATH, ...args], {
            stdio: ["ignore", "pipe", "pipe"],
            env: {
                PATH: process.env.PATH ?? "",
                ...env,
            },
        });
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (chunk: string) => {
            stdout += chunk;
        });
        child.stderr.on("data", (chunk: string) => {
            stderr += chunk;
        });
        child.once("error", reject);
        child.once("close", (status) => {
            resolve({ status, stdout, stderr });
        });
    });

test("{§cli-problems-and-notices} {§cli-repl-mode} {§cli-conformance}: extractPrincipalCapabilities, extractActionProblem, formatActionErrorDetail, and classifyPreFlightDisconnect handle 403 problems without losing diagnostic or recovery (#331)", () => {
    // 1. Optional policy.capabilities extraction
    assert.equal(extractPrincipalCapabilities(null), undefined);
    assert.equal(extractPrincipalCapabilities(undefined), undefined);
    assert.equal(
        extractPrincipalCapabilities({
            protocolVersion: PROTOCOL_VERSION,
            info: { name: "mock", version: "1.0.0" },
            capabilities: {},
        }),
        undefined,
    );
    assert.equal(
        extractPrincipalCapabilities({
            protocolVersion: PROTOCOL_VERSION,
            info: { name: "mock", version: "1.0.0" },
            capabilities: {},
            _meta: { plurnk: { policy: { projectRoot: "confined" } } },
        }),
        undefined,
    );
    assert.deepEqual(
        extractPrincipalCapabilities({
            protocolVersion: PROTOCOL_VERSION,
            info: { name: "mock", version: "1.0.0" },
            capabilities: {},
            _meta: { plurnk: { policy: { capabilities: { acp: false, files: "read" } } } },
        }),
        { acp: false, files: "read" },
    );
    assert.deepEqual(
        extractPrincipalCapabilities({
            protocolVersion: PROTOCOL_VERSION,
            info: { name: "mock", version: "1.0.0" },
            capabilities: {},
            _meta: { plurnk: { policy: { capabilities: { acp: true, files: "write" } } } },
        }),
        { acp: true, files: "write" },
    );

    // 2. HTTP HttpResponseError with JSON Problem body (403 capability-scope-missing / malformed / insufficient-scope)
    const http403Body = JSON.stringify({
        type: "https://problems.plurnk.xyz/acp/http/capability-scope-malformed",
        title: "Malformed capability scope",
        status: 403,
        stage: "authorization",
        detail: "The bearer token carried malformed capability scope(s): files:read:workspace-alpha.",
        diagnostic: "Workspace capability suffix must be an immutable numeric workspace ID.",
        recovery: "Obtain an access token using valid capability scopes (`acp`, `files:read`, `files:write`).",
        requiredScopes: ["acp", "files:read", "files:write"],
        retryable: false,
    });
    const http403Err = Object.assign(
        new Error(`ACP initialize failed: 403 Forbidden: ${http403Body}`),
        { status: 403, body: http403Body },
    );
    const extractedHttp = extractActionProblem(http403Err);
    assert.ok(extractedHttp !== null);
    assert.equal(extractedHttp.status, 403);
    assert.equal(extractedHttp.type, "https://problems.plurnk.xyz/acp/http/capability-scope-malformed");
    assert.equal(
        extractedHttp.diagnostic,
        "Workspace capability suffix must be an immutable numeric workspace ID.",
    );
    assert.equal(
        extractedHttp.recovery,
        "Obtain an access token using valid capability scopes (`acp`, `files:read`, `files:write`).",
    );
    assert.equal(extractedHttp.retryable, false);
    assert.deepEqual(extractedHttp.requiredScopes, ["acp", "files:read", "files:write"]);

    const formattedHttp = formatActionErrorDetail(http403Err);
    assert.match(formattedHttp, /malformed capability scope/u);
    assert.match(formattedHttp, /immutable numeric workspace ID/u);
    assert.match(formattedHttp, /Obtain an access token using valid capability scopes/u);
    assert.doesNotMatch(formattedHttp, /ACP initialize failed: 403/u);

    // 3. JSON-RPC RequestError with Problem in data and plain Error fallback
    const rpc403Err = new RequestError(-32000, "Insufficient scope", {
        type: "https://problems.plurnk.xyz/acp/insufficient-scope",
        title: "Insufficient scope",
        status: 403,
        detail: "The bearer token lacks the required capability scope (acp).",
        diagnostic: "Session methods require full `acp` scope.",
        recovery: "Obtain an access token carrying `acp`.",
        retryable: false,
    });
    const extractedRpc = extractActionProblem(rpc403Err);
    assert.ok(extractedRpc !== null);
    assert.equal(extractedRpc.status, 403);
    assert.equal(extractedRpc.diagnostic, "Session methods require full `acp` scope.");
    assert.equal(extractedRpc.recovery, "Obtain an access token carrying `acp`.");
    const formattedRpc = formatActionErrorDetail(rpc403Err);
    assert.equal(
        formattedRpc,
        "The bearer token lacks the required capability scope (acp). — Session methods require full `acp` scope. — Obtain an access token carrying `acp`.",
    );
    assert.equal(extractActionProblem(new Error("plain boom")), null);
    assert.equal(formatActionErrorDetail(new Error("plain boom")), "plain boom");

    // 4. classifyPreFlightDisconnect never classifies 403 as stale/credentialInvalid even on aborted stream
    const aborted = new AbortController();
    aborted.abort();
    assert.equal(isForbiddenError(http403Err), true);
    assert.equal(isForbiddenError(rpc403Err), true);
    assert.deepEqual(classifyPreFlightDisconnect(http403Err, aborted.signal), {
        staleConnection: false,
        credentialInvalid: false,
    });
    assert.deepEqual(classifyPreFlightDisconnect(rpc403Err, aborted.signal), {
        staleConnection: false,
        credentialInvalid: false,
    });
    assert.deepEqual(
        classifyPreFlightDisconnect(Object.assign(new Error("HTTP 401"), { status: 401 }), aborted.signal),
        { staleConnection: true, credentialInvalid: true },
    );
});

test("{§cli-repl-mode} {§cli-problems-and-notices} {§cli-output-channels} {§cli-subcommands}: reduced-authority policy (acp: false) withholds session/composer workflows across CLI, REPL, and Term while keeping workspace list working (#331)", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "plurnk-caps-reduced-"));
    let activeCapabilities: PrincipalCapabilities = { acp: false, files: "read" };
    const rpcLog: string[] = [];

    const agentApp = createAcpAgent({ name: "mock-reduced-caps" })
        .onRequest(methods.agent.initialize, async () => {
            rpcLog.push("initialize");
            return {
                protocolVersion: PROTOCOL_VERSION,
                info: { name: "mock-service", version: "1.0.0" },
                capabilities: {},
                _meta: {
                    plurnk: {
                        policy: {
                            projectRoot: "confined",
                            capabilities: activeCapabilities,
                            families: [],
                        },
                    },
                },
            };
        })
        .onRequest(methods.agent.session.new, async () => {
            rpcLog.push("session/new");
            throw new Error("session/new must never be called when capabilities.acp === false");
        })
        .onRequest(methods.agent.session.resume, async () => {
            rpcLog.push("session/resume");
            throw new Error("session/resume must never be called when capabilities.acp === false");
        })
        .onRequest(methods.agent.session.prompt, async () => {
            rpcLog.push("session/prompt");
            throw new Error("session/prompt must never be called when capabilities.acp === false");
        })
        .onRequest(methods.agent.session.list, async () => {
            rpcLog.push("session/list");
            throw new Error("session/list must never be called when capabilities.acp === false");
        })
        .onRequest(
            "_plurnk/action",
            (raw) => raw as { kind: string; params?: Record<string, unknown> },
            async ({ params }) => {
                rpcLog.push(`action:${params.kind}`);
                if (params.kind === "workspace.list") {
                    return {
                        workspaces: [
                            {
                                id: 7,
                                name: "shared-docs",
                                projectRoot: "/srv/shared-docs",
                                createdAt: "2026-12-09T00:00:00Z",
                            },
                        ],
                    };
                }
                throw new RequestError(-32000, "Insufficient scope", {
                    type: "https://problems.plurnk.xyz/acp/insufficient-scope",
                    title: "Insufficient scope",
                    status: 403,
                    detail: `Action '${params.kind}' requires \`acp\` capability scope.`,
                    recovery: "Present a full-authority `acp` bearer token.",
                    retryable: false,
                });
            },
        );

    const acpServer = new AcpServer({ agent: agentApp });
    const handler = createNodeHttpHandler(acpServer);
    const httpServer = http.createServer((req, res) => handler(req, res));
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const port = (httpServer.address() as AddressInfo).port;
    const url = `http://127.0.0.1:${String(port)}/acp`;
    const baseEnv = {
        HOME: tmpDir,
        XDG_STATE_HOME: tmpDir,
        XDG_CONFIG_HOME: tmpDir,
        PLURNK_ACP_URL: url,
        PLURNK_CLIENT_AUTOSTART: "0",
        PLURNK_CLIENT_COLOR: "never",
    };

    try {
        const cases: ReadonlyArray<{
            readonly caps: PrincipalCapabilities;
            readonly expectedSummary: RegExp;
        }> = [
            { caps: { acp: false, files: "read" }, expectedSummary: /files: read-only, sessions: none/u },
            { caps: { acp: false, files: "write" }, expectedSummary: /files: read-write, sessions: none/u },
            { caps: { acp: false, files: "none" }, expectedSummary: /files: none, sessions: none/u },
        ];

        for (const { caps, expectedSummary } of cases) {
            activeCapabilities = caps;

            // 1. One-shot plain CLI
            rpcLog.length = 0;
            const plain = await runBin(["hello"], baseEnv);
            assert.equal(plain.status, 1);
            assert.equal(plain.stdout, "");
            assert.match(plain.stderr, expectedSummary);
            assert.match(plain.stderr, /`acp`/u);
            assert.deepEqual(rpcLog, ["initialize"]);

            // 2. One-shot --json CLI
            rpcLog.length = 0;
            const jsonRun = await runBin(["--json", "hello"], baseEnv);
            assert.equal(jsonRun.status, 1);
            assert.equal(jsonRun.stderr, "");
            const doc = JSON.parse(jsonRun.stdout) as {
                schemaVersion: number;
                problem: {
                    type: string;
                    status: number;
                    detail: string;
                    recovery: string;
                    retryable: boolean;
                    requiredScopes: string[];
                    capabilities: PrincipalCapabilities;
                };
            };
            assert.equal(doc.schemaVersion, 6);
            assert.equal(doc.problem.type, "https://problems.plurnk.xyz/client/insufficient-scope");
            assert.equal(doc.problem.status, 403);
            assert.equal(doc.problem.retryable, false);
            assert.deepEqual(doc.problem.requiredScopes, ["acp"]);
            assert.deepEqual(doc.problem.capabilities, caps);
            assert.match(doc.problem.detail, expectedSummary);
            assert.match(doc.problem.recovery, /`acp`/u);
            assert.deepEqual(rpcLog, ["initialize"]);

            // 3. REPL mode (`runReplSession`) rejects before binding or opening input loop
            rpcLog.length = 0;
            const replOut: string[] = [];
            const replEvents: string[] = [];
            const stdout = new PassThrough();
            const events = new PassThrough();
            stdout.on("data", (c) => replOut.push(String(c)));
            events.on("data", (c) => replEvents.push(String(c)));
            await assert.rejects(
                () =>
                    runReplSession(makeCliOpts(url, port, tmpDir, { repl: true }), {
                        stdin: new PassThrough(),
                        stdout,
                        stderr: new PassThrough(),
                        events,
                        reasoning: new PassThrough(),
                    }),
                (err: unknown) =>
                    err instanceof ClientCliError &&
                    err.exitCode === 1 &&
                    err.problem.status === 403 &&
                    err.problem.type === "https://problems.plurnk.xyz/client/insufficient-scope" &&
                    expectedSummary.test(err.problem.detail) &&
                    typeof err.problem.recovery === "string" &&
                    err.problem.recovery.includes("acp"),
            );
            assert.equal(replOut.join(""), "");
            assert.equal(replEvents.join(""), "");
            assert.deepEqual(rpcLog, ["initialize"]);

            // 4. Term viewport (`runTermViewport`) never starts TermSurface or draws composer
            rpcLog.length = 0;
            let termStarted = false;
            const termWrites: string[] = [];
            const spyTerminal: Terminal = {
                columns: 100,
                rows: 30,
                kittyProtocolActive: false,
                start() {
                    termStarted = true;
                },
                stop() {},
                async drainInput() {},
                write(data: string) {
                    termWrites.push(data);
                },
                moveBy() {},
                hideCursor() {},
                showCursor() {},
                clearLine() {},
                clearFromCursor() {},
                clearScreen() {},
                setTitle() {},
                setProgress() {},
                setProgramStatus() {},
            };
            await assert.rejects(
                () =>
                    runTermViewport(makeCliOpts(url, port, tmpDir), {
                        stdin: new PassThrough(),
                        stdout: new PassThrough(),
                        stderr: new PassThrough(),
                        terminal: spyTerminal,
                    }),
                (err: unknown) =>
                    err instanceof ClientCliError &&
                    err.exitCode === 1 &&
                    err.problem.status === 403 &&
                    expectedSummary.test(err.problem.detail),
            );
            assert.equal(termStarted, false, "TermSurface must never start for a principal without acp authority");
            assert.deepEqual(termWrites, [], "No composer or screen output may be written for acp: false");
            assert.deepEqual(rpcLog, ["initialize"]);
        }

        // 5. `plurnk workspace list` remains available to files-only principals and lists granted workspaces
        activeCapabilities = { acp: false, files: "read" };
        rpcLog.length = 0;
        const wsPlain = await runBin(["workspace", "list"], baseEnv);
        assert.equal(wsPlain.status, 0);
        assert.match(wsPlain.stdout, /shared-docs/u);
        assert.match(wsPlain.stdout, /\/srv\/shared-docs/u);
        assert.deepEqual(rpcLog, ["initialize", "action:workspace.list"]);

        rpcLog.length = 0;
        const wsJson = await runBin(["--json", "workspace", "list"], baseEnv);
        assert.equal(wsJson.status, 0);
        const wsDoc = JSON.parse(wsJson.stdout) as { workspaces: Array<{ name: string }> };
        assert.deepEqual(
            wsDoc.workspaces.map((w) => w.name),
            ["shared-docs"],
        );
        assert.deepEqual(rpcLog, ["initialize", "action:workspace.list"]);

        // 6. Session subcommands (`session list`) withhold session RPCs cleanly
        rpcLog.length = 0;
        const sessList = await runBin(["session", "list"], baseEnv);
        assert.equal(sessList.status, 1);
        assert.match(sessList.stderr, /files: read-only, sessions: none/u);
        assert.deepEqual(rpcLog, ["initialize"]);
    } finally {
        await acpServer.close();
        httpServer.closeAllConnections();
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
        rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("{§cli-problems-and-notices} {§cli-repl-mode} {§cli-output-channels}: forced HTTP and JSON-RPC 403 insufficient_scope render detail, diagnostic, and recovery terminally without retrying, autostarting, or triggering 401 token refresh (#331)", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "plurnk-caps-403-"));
    let refreshCount = 0;
    let http403Mode: "none" | "missing" | "malformed" | "post-after-init" = "none";
    let httpPostCount = 0;
    let rpcModelsCount = 0;
    let rpcPromptCount = 0;

    // 1. Fake OAuth token endpoint to prove 403 NEVER triggers 401 refresh
    const oauthServer = http.createServer((_req, res) => {
        refreshCount += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
            JSON.stringify({
                access_token: "refreshed-token",
                refresh_token: "rt-2",
                expires_in: 3600,
            }),
        );
    });
    await new Promise<void>((resolve) => oauthServer.listen(0, "127.0.0.1", resolve));
    const oauthPort = (oauthServer.address() as AddressInfo).port;

    // 2. Mock ACP server
    const agentApp = createAcpAgent({ name: "mock-403-daemon" })
        .onRequest(methods.agent.initialize, async () => ({
            protocolVersion: PROTOCOL_VERSION,
            info: { name: "mock", version: "1.0.0" },
            capabilities: {},
        }))
        .onRequest(methods.agent.session.new, async () => ({
            sessionId: "ws1#session1",
            configOptions: [],
            _meta: { plurnk: { workspace: { name: "ws1", projectRoot: tmpDir }, sessionName: "session1" } },
        }))
        .onRequest(methods.agent.session.resume, async ({ client, params }) => {
            await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: { sessionUpdate: "replay_complete" },
            });
            return { configOptions: [] };
        })
        .onRequest(methods.agent.session.prompt, async () => {
            rpcPromptCount += 1;
            throw new RequestError(-32000, "Insufficient scope", {
                type: "https://problems.plurnk.xyz/acp/insufficient-scope",
                title: "Insufficient scope",
                status: 403,
                stage: "authorization",
                detail: "The bearer token lacks the required capability scope (acp).",
                diagnostic: "Prompt dispatch requires full ACP authority.",
                recovery: "Obtain an access token carrying `acp`.",
                requiredScopes: ["acp"],
                retryable: false,
            });
        })
        .onRequest(
            "_plurnk/action",
            (raw) => raw as { kind: string },
            async ({ params }) => {
                if (params.kind === "models.list") {
                    rpcModelsCount += 1;
                    throw new RequestError(-32000, "Insufficient scope", {
                        type: "https://problems.plurnk.xyz/acp/insufficient-scope",
                        title: "Insufficient scope",
                        status: 403,
                        stage: "authorization",
                        detail: "The bearer token lacks the required capability scope (acp).",
                        diagnostic: "Model catalog queries are denied to files-only principals.",
                        recovery: "Obtain an access token carrying `acp`.",
                        requiredScopes: ["acp"],
                        retryable: false,
                    });
                }
                return {};
            },
        );

    const acpServer = new AcpServer({ agent: agentApp });
    const acpHandler = createNodeHttpHandler(acpServer);
    const httpServer = http.createServer((req, res) => {
        if (req.method === "POST") {
            httpPostCount += 1;
            if (http403Mode === "missing" || http403Mode === "malformed") {
                const problem =
                    http403Mode === "missing"
                        ? {
                              type: "https://problems.plurnk.xyz/acp/http/capability-scope-missing",
                              title: "Capability scope missing",
                              status: 403,
                              stage: "authorization",
                              detail: "The bearer token carried no recognized capability scope, and this server requires one because capability scopes are configured.",
                              diagnostic: "PLURNK_AUTH_SCOPES requires an explicit capability grant.",
                              recovery: "Configure the issuer to emit a recognized capability scope (`acp`, `files:read`, `files:write`).",
                              requiredScopes: ["acp", "files:read", "files:write"],
                              retryable: false,
                          }
                        : {
                              type: "https://problems.plurnk.xyz/acp/http/capability-scope-malformed",
                              title: "Malformed capability scope",
                              status: 403,
                              stage: "authorization",
                              detail: "The bearer token carried malformed capability scope(s): files:read:not-a-number.",
                              diagnostic: "Capability workspace IDs must be numeric.",
                              recovery: "Obtain an access token using valid capability scopes (`acp`, `files:read`, `files:write`).",
                              requiredScopes: ["acp", "files:read", "files:write"],
                              retryable: false,
                          };
                res.writeHead(403, {
                    "content-type": "application/problem+json",
                    "www-authenticate": 'Bearer realm="plurnk", error="insufficient_scope", scope="acp"',
                });
                res.end(JSON.stringify(problem));
                return;
            }
            if (http403Mode === "post-after-init" && req.headers["acp-connection-id"] !== undefined) {
                res.writeHead(403, {
                    "content-type": "application/problem+json",
                    "www-authenticate": 'Bearer realm="plurnk", error="insufficient_scope", scope="acp"',
                });
                res.end(
                    JSON.stringify({
                        type: "https://problems.plurnk.xyz/acp/http/insufficient-scope",
                        title: "Insufficient scope",
                        status: 403,
                        stage: "authorization",
                        detail: "The bearer token lacks the required capability scope (acp).",
                        diagnostic: "HTTP /acp POST refused by capability gate.",
                        recovery: "Obtain an access token carrying `acp`.",
                        requiredScopes: ["acp"],
                        retryable: false,
                    }),
                );
                return;
            }
        }
        acpHandler(req, res);
    });
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const port = (httpServer.address() as AddressInfo).port;
    const origin = `http://127.0.0.1:${String(port)}`;
    const url = `${origin}/acp`;

    // Seed stored OAuth grant with refreshToken so any 401 invalidation would trigger oauthServer
    const grantsDir = join(tmpDir, "plurnk");
    mkdirSync(grantsDir, { recursive: true });
    writeFileSync(
        join(grantsDir, "grants.json"),
        JSON.stringify({
            [origin]: {
                issuer: `http://127.0.0.1:${String(oauthPort)}`,
                clientId: "plurnk-cli",
                accessToken: "valid-files-only-jwt",
                refreshToken: "rt-1",
                expiresAt: Date.now() + 600_000,
                tokenEndpoint: `http://127.0.0.1:${String(oauthPort)}/token`,
            },
        }),
        "utf8",
    );

    const markerPath = join(tmpDir, "autostart-spawned.txt");
    const fakeServiceBin = join(tmpDir, "fake-service.mjs");
    writeFileSync(
        fakeServiceBin,
        `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(markerPath)}, "spawned");\n`,
        "utf8",
    );

    const baseEnv = {
        HOME: tmpDir,
        XDG_STATE_HOME: tmpDir,
        XDG_CONFIG_HOME: tmpDir,
        PLURNK_ACP_URL: url,
        PLURNK_CLIENT_AUTOSTART: "0",
        PLURNK_CLIENT_COLOR: "never",
    };

    try {
        // A. HTTP 403 capability-scope-missing on initialize: plain, --json, and ensureDaemonConnected(autostart: true)
        http403Mode = "missing";
        httpPostCount = 0;
        const missingPlain = await runBin(["hello"], baseEnv);
        assert.equal(missingPlain.status, 1);
        assert.match(missingPlain.stderr, /no recognized capability scope/u);
        assert.match(missingPlain.stderr, /PLURNK_AUTH_SCOPES requires an explicit capability grant/u);
        assert.match(missingPlain.stderr, /Configure the issuer to emit a recognized capability scope/u);
        assert.doesNotMatch(missingPlain.stderr, /ACP initialize failed: 403/u);
        assert.equal(httpPostCount, 1, "HTTP 403 on initialize must not retry");
        assert.equal(refreshCount, 0, "HTTP 403 must never trigger 401 OAuth token refresh");

        httpPostCount = 0;
        const missingJson = await runBin(["--json", "hello"], baseEnv);
        assert.equal(missingJson.status, 1);
        const missingDoc = JSON.parse(missingJson.stdout) as {
            schemaVersion: number;
            problem: { type: string; status: number; detail: string; diagnostic: string; recovery: string; retryable: boolean };
        };
        assert.equal(missingDoc.schemaVersion, 6);
        assert.equal(missingDoc.problem.status, 403);
        assert.equal(missingDoc.problem.type, "https://problems.plurnk.xyz/acp/http/capability-scope-missing");
        assert.equal(missingDoc.problem.diagnostic, "PLURNK_AUTH_SCOPES requires an explicit capability grant.");
        assert.match(missingDoc.problem.recovery, /Configure the issuer/u);
        assert.equal(missingDoc.problem.retryable, false);
        assert.equal(httpPostCount, 1);
        assert.equal(refreshCount, 0);

        // ensureDaemonConnected with autostart: true must NOT spawn daemon or poll on HTTP 403!
        httpPostCount = 0;
        const autostartClient = new AcpClient({
            url,
            credential: new Credential({ HOME: tmpDir, XDG_STATE_HOME: tmpDir }),
            env: { HOME: tmpDir, XDG_STATE_HOME: tmpDir },
        });
        await assert.rejects(
            () =>
                ensureDaemonConnected(
                    autostartClient,
                    makeCliOpts(url, port, tmpDir, {
                        explicitAcpUrl: false,
                        autostart: true,
                        serviceBin: fakeServiceBin,
                    }),
                ),
            (err: unknown) => isForbiddenError(err),
        );
        autostartClient.close();
        assert.equal(httpPostCount, 1, "ensureDaemonConnected must fail immediately on HTTP 403 without polling");
        assert.equal(existsSync(markerPath), false, "ensureDaemonConnected must not spawn daemon on HTTP 403");
        assert.equal(refreshCount, 0);

        // B. HTTP 403 capability-scope-malformed on initialize
        http403Mode = "malformed";
        httpPostCount = 0;
        const malformedPlain = await runBin(["hello"], baseEnv);
        assert.equal(malformedPlain.status, 1);
        assert.match(malformedPlain.stderr, /files:read:not-a-number/u);
        assert.match(malformedPlain.stderr, /Capability workspace IDs must be numeric/u);
        assert.match(malformedPlain.stderr, /Obtain an access token using valid capability scopes/u);
        assert.equal(httpPostCount, 1);
        assert.equal(refreshCount, 0);

        // C. HTTP 403 on post-initialize POST (which aborts conn.signal in http-stream) must NOT auto-reconnect or refresh!
        http403Mode = "post-after-init";
        httpPostCount = 0;
        const post403Client = new AcpClient({
            url,
            credential: new Credential({ HOME: tmpDir, XDG_STATE_HOME: tmpDir }),
            env: { HOME: tmpDir, XDG_STATE_HOME: tmpDir },
        });
        try {
            await post403Client.connect();
            assert.equal(httpPostCount, 1);
            await assert.rejects(
                () => post403Client.action("models.list", {}),
                (err: unknown) => {
                    const prob = extractActionProblem(err);
                    return (
                        prob !== null &&
                        prob.status === 403 &&
                        prob.diagnostic === "HTTP /acp POST refused by capability gate." &&
                        prob.recovery === "Obtain an access token carrying `acp`."
                    );
                },
            );
            assert.equal(httpPostCount, 2, "only initialize + single refused POST; no reconnect retry on 403");
            assert.equal(refreshCount, 0, "post-initialize HTTP 403 must never trigger 401 token refresh");
        } finally {
            post403Client.close();
        }

        // D. JSON-RPC 403 insufficient_scope on CLI subcommand (`plurnk models`, plain + --json)
        http403Mode = "none";
        rpcModelsCount = 0;
        const modelsPlain = await runBin(["models"], baseEnv);
        assert.equal(modelsPlain.status, 1);
        assert.match(modelsPlain.stderr, /lacks the required capability scope \(acp\)/u);
        assert.match(modelsPlain.stderr, /Model catalog queries are denied to files-only principals/u);
        assert.match(modelsPlain.stderr, /Obtain an access token carrying `acp`\./u);
        assert.equal(rpcModelsCount, 1);
        assert.equal(refreshCount, 0);

        rpcModelsCount = 0;
        const modelsJson = await runBin(["--json", "models"], baseEnv);
        assert.equal(modelsJson.status, 1);
        const modelsDoc = JSON.parse(modelsJson.stdout) as {
            schemaVersion: number;
            problem: { status: number; detail: string; diagnostic: string; recovery: string; retryable: boolean };
        };
        assert.equal(modelsDoc.schemaVersion, 6);
        assert.equal(modelsDoc.problem.status, 403);
        assert.equal(modelsDoc.problem.diagnostic, "Model catalog queries are denied to files-only principals.");
        assert.equal(modelsDoc.problem.recovery, "Obtain an access token carrying `acp`.");
        assert.equal(modelsDoc.problem.retryable, false);
        assert.equal(rpcModelsCount, 1);
        assert.equal(refreshCount, 0);

        // E. JSON-RPC 403 insufficient_scope inside REPL (`session/prompt` and `/models`) preserves diagnostic & recovery
        rpcModelsCount = 0;
        rpcPromptCount = 0;
        const stdin = new PassThrough();
        const stderr = new PassThrough();
        const events = new PassThrough();
        let errText = "";
        let evtText = "";
        stderr.on("data", (c) => (errText += String(c)));
        events.on("data", (c) => (evtText += String(c)));
        const replPromise = runReplSession(makeCliOpts(url, port, tmpDir, { repl: true }), {
            stdin,
            stdout: new PassThrough(),
            stderr,
            events,
            reasoning: new PassThrough(),
        });
        const boundDeadline = Date.now() + 3000;
        while (!evtText.includes('"sessionUpdate":"session_bound"') && Date.now() < boundDeadline) {
            await new Promise((r) => setTimeout(r, 20));
        }
        rpcModelsCount = 0;
        stdin.write("/models\n");
        stdin.write("run prompt\n");
        const deadline = Date.now() + 3000;
        while ((!errText.includes("Prompt dispatch requires full ACP authority") || !errText.includes("Model catalog queries are denied")) && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 20));
        }
        stdin.end("/quit\n");
        const replCode = await replPromise;
        assert.equal(replCode, 0);
        assert.equal(rpcModelsCount, 1);
        assert.equal(rpcPromptCount, 1);
        assert.equal(refreshCount, 0);
        const errLines = errText
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line) as Record<string, unknown>);
        const modelsErr = errLines.find((e) => e.diagnostic === "Model catalog queries are denied to files-only principals.");
        assert.ok(modelsErr !== undefined);
        assert.equal(modelsErr.status, 403);
        assert.equal(modelsErr.recovery, "Obtain an access token carrying `acp`.");
        assert.equal(modelsErr.retryable, false);
        const promptErr = errLines.find((e) => e.diagnostic === "Prompt dispatch requires full ACP authority.");
        assert.ok(promptErr !== undefined);
        assert.equal(promptErr.status, 403);
        assert.equal(promptErr.recovery, "Obtain an access token carrying `acp`.");
        assert.equal(promptErr.retryable, false);
    } finally {
        await acpServer.close();
        httpServer.closeAllConnections();
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
        oauthServer.closeAllConnections();
        await new Promise<void>((resolve) => oauthServer.close(() => resolve()));
        rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("{§cli-repl-mode} {§cli-output-channels}: full-authority principals (capabilities absent or acp: true) retain byte-identical one-shot plain and --json behavior (#331)", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "plurnk-caps-full-"));
    let policyCapabilities: PrincipalCapabilities | undefined;

    const agentApp = createAcpAgent({ name: "mock-full-caps" })
        .onRequest(methods.agent.initialize, async () => ({
            protocolVersion: PROTOCOL_VERSION,
            info: { name: "mock-service", version: "1.0.0" },
            capabilities: {},
            ...(policyCapabilities !== undefined
                ? {
                      _meta: {
                          plurnk: {
                              policy: {
                                  projectRoot: "unrestricted",
                                  capabilities: policyCapabilities,
                              },
                          },
                      },
                  }
                : {}),
        }))
        .onRequest(methods.agent.session.new, async () => ({
            sessionId: "ws1#session1",
            configOptions: [],
            _meta: { plurnk: { workspace: { name: "ws1", projectRoot: tmpDir }, sessionName: "session1" } },
        }))
        .onRequest(methods.agent.session.prompt, async ({ client, params }) => {
            await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                    sessionUpdate: "agent_message_chunk",
                    messageId: "m-1",
                    content: { type: "text", text: "all clear" },
                },
            });
            await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                    sessionUpdate: "state_update",
                    state: "idle",
                    stopReason: "end_turn",
                    _meta: { plurnk: { terminal: { status: 200, turnCount: 1, loopId: 1 } } },
                },
            });
            return { stopReason: "end_turn", messageId: "m-1" };
        })
        .onRequest("_plurnk/action", (raw) => raw as { kind: string }, async () => ({ sessions: [] }));

    const acpServer = new AcpServer({ agent: agentApp });
    const handler = createNodeHttpHandler(acpServer);
    const httpServer = http.createServer((req, res) => handler(req, res));
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const port = (httpServer.address() as AddressInfo).port;
    const url = `http://127.0.0.1:${String(port)}/acp`;
    const baseEnv = {
        HOME: tmpDir,
        XDG_STATE_HOME: tmpDir,
        XDG_CONFIG_HOME: tmpDir,
        PLURNK_ACP_URL: url,
        PLURNK_CLIENT_AUTOSTART: "0",
        PLURNK_CLIENT_COLOR: "never",
    };

    try {
        policyCapabilities = undefined;
        const absentPlain = await runBin(["ping"], baseEnv);
        const absentJson = await runBin(["--json", "ping"], baseEnv);

        policyCapabilities = { acp: true, files: "write" };
        const explicitPlain = await runBin(["ping"], baseEnv);
        const explicitJson = await runBin(["--json", "ping"], baseEnv);

        assert.equal(absentPlain.status, 0);
        assert.equal(explicitPlain.status, 0);
        assert.equal(absentPlain.stdout, "all clear\n");
        assert.equal(explicitPlain.stdout, absentPlain.stdout);
        assert.equal(absentPlain.stderr, "");
        assert.equal(explicitPlain.stderr, "");

        assert.equal(absentJson.status, 0);
        assert.equal(explicitJson.status, 0);
        const aDoc = JSON.parse(absentJson.stdout) as Record<string, unknown>;
        const eDoc = JSON.parse(explicitJson.stdout) as Record<string, unknown>;
        delete aDoc.wallMs;
        delete eDoc.wallMs;
        assert.deepEqual(eDoc, aDoc);
    } finally {
        await acpServer.close();
        httpServer.closeAllConnections();
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
        rmSync(tmpDir, { recursive: true, force: true });
    }
});
