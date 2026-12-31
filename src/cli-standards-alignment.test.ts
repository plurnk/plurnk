// Deterministic matrix coverage for CLI standards alignment (#384, #383):
// single-flag unattended `--yolo`, share/ATIF symmetry, `-p` / `--prompt`,
// `--output-format <text|json|stream-json>`, and `FORCE_COLOR=0` / `--color`
// ({§cli-invocation}, {§cli-output-channels}, {§cli-color-policy}, {§cli-inline-review}, {§cli-subcommands}).

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { createNodeHttpHandler } from "@agentclientprotocol/sdk/experimental/node";
import { AcpServer } from "@agentclientprotocol/sdk/experimental/server";
import {
    agent as createAcpAgent,
    methods,
    PROTOCOL_VERSION,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { packTarGzDirectory } from "@plurnk/plurnk-contracts/port";
import { AcpClient } from "./acp-client.ts";
import { closeClient, ensureDaemonConnected, type CliCommonOptions } from "./cli-connection.ts";
import {
    assembleCliCommonOptions,
    detectInitialJsonMode,
    parseOutputFormatOption,
    parseShareFormatOption,
} from "./cli-options.ts";
import { runCliPrompt } from "./cli-runner.ts";
import { runCliShare } from "./cli-share.ts";
import { colorEnabled, getColorOverride, paint, setColorMode, withColorOutput } from "./color.ts";
import Credential from "./credential.ts";
import { main } from "./dispatcher.ts";

const captureMain = async (
    argv: readonly string[],
    options?: { readonly stdinText?: string; readonly stdinIsTTY?: boolean },
): Promise<{ stdout: string; stderr: string; exitCode: number }> => {
    const origOut = process.stdout.write.bind(process.stdout);
    const origErr = process.stderr.write.bind(process.stderr);
    const origStdin = Object.getOwnPropertyDescriptor(process, "stdin");
    const prevExit = process.exitCode ?? 0;
    let stdout = "";
    let stderr = "";
    process.exitCode = 0;

    const fakeStdin = new PassThrough() as PassThrough & { isTTY?: boolean };
    fakeStdin.isTTY = options?.stdinIsTTY ?? true;
    if (options?.stdinText !== undefined) {
        fakeStdin.end(options.stdinText);
    } else if (!fakeStdin.isTTY) {
        fakeStdin.end();
    }
    Object.defineProperty(process, "stdin", { value: fakeStdin, configurable: true });
    process.stdout.write = ((chunk: unknown) => {
        stdout += typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8");
        return true;
    }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: unknown) => {
        stderr += typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8");
        return true;
    }) as typeof process.stderr.write;
    try {
        await main(["node", "plurnk", ...argv]);
        return { stdout, stderr, exitCode: Number(process.exitCode ?? 0) };
    } finally {
        process.stdout.write = origOut;
        process.stderr.write = origErr;
        if (origStdin !== undefined) {
            Object.defineProperty(process, "stdin", origStdin);
        }
        process.exitCode = prevExit;
    }
};

test("{§cli-color-policy}: FORCE_COLOR=0/false and CLICOLOR_FORCE=0/false disable ANSI color while NO_COLOR and --color override deterministically (#384)", () => {
    const prevOverride = getColorOverride();
    try {
        setColorMode(undefined);
        // FORCE_COLOR=0 / false and CLICOLOR_FORCE=0 / false disable color even on TTY
        assert.equal(colorEnabled({ isTTY: true }, { TERM: "xterm-256color", FORCE_COLOR: "0" }), false);
        assert.equal(colorEnabled({ isTTY: true }, { TERM: "xterm-256color", FORCE_COLOR: "false" }), false);
        assert.equal(colorEnabled({ isTTY: true }, { TERM: "xterm-256color", FORCE_COLOR: "FALSE" }), false);
        assert.equal(colorEnabled({ isTTY: true }, { TERM: "xterm-256color", CLICOLOR_FORCE: "0" }), false);
        assert.equal(colorEnabled({ isTTY: true }, { TERM: "xterm-256color", CLICOLOR_FORCE: "false" }), false);

        // Non-zero FORCE_COLOR / CLICOLOR_FORCE enables color even on non-TTY pipes
        assert.equal(colorEnabled({ isTTY: false }, { FORCE_COLOR: "1" }), true);
        assert.equal(colorEnabled({ isTTY: false }, { FORCE_COLOR: "2" }), true);
        assert.equal(colorEnabled({ isTTY: false }, { FORCE_COLOR: "3" }), true);
        assert.equal(colorEnabled({ isTTY: false }, { FORCE_COLOR: "true" }), true);
        assert.equal(colorEnabled({ isTTY: false }, { CLICOLOR_FORCE: "1" }), true);

        // Non-empty NO_COLOR disables even when FORCE_COLOR=1 (no-color.org); empty NO_COLOR="" does not
        assert.equal(colorEnabled({ isTTY: true }, { NO_COLOR: "1", FORCE_COLOR: "1" }), false);
        assert.equal(colorEnabled({ isTTY: true }, { NO_COLOR: "0", FORCE_COLOR: "1" }), false);
        assert.equal(colorEnabled({ isTTY: false }, { NO_COLOR: "", FORCE_COLOR: "1" }), true);

        // Explicit --color (setColorMode) overrides environment variables on process.env
        const prevForce = process.env.FORCE_COLOR;
        const prevNoColor = process.env.NO_COLOR;
        try {
            process.env.FORCE_COLOR = "1";
            delete process.env.NO_COLOR;
            setColorMode("never");
            assert.equal(withColorOutput({ isTTY: true }, () => paint("plain", "success")), "plain");

            process.env.FORCE_COLOR = "0";
            process.env.NO_COLOR = "1";
            setColorMode("always");
            assert.match(withColorOutput({ isTTY: false }, () => paint("colored", "success")), /\x1b\[32mcolored\x1b\[0m/u);
        } finally {
            if (prevForce === undefined) delete process.env.FORCE_COLOR;
            else process.env.FORCE_COLOR = prevForce;
            if (prevNoColor === undefined) delete process.env.NO_COLOR;
            else process.env.NO_COLOR = prevNoColor;
        }
    } finally {
        setColorMode(prevOverride);
    }
});

test("{§cli-invocation} {§cli-inline-review}: one-shot --yolo sets session mode='accept', passes PLURNK_SERVICE_PROPOSALS=accept to ephemeral daemon, honors ? review prefix, and omits dead envelope (#384)", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "plurnk-yolo-384-"));
    const setConfigCalls: Array<{ sessionId: string; configId: string; value: unknown }> = [];
    const promptMetas: Array<Record<string, unknown>> = [];

    const agentApp = createAcpAgent({ name: "yolo-384-mock" })
        .onRequest(methods.agent.initialize, async () => ({
            protocolVersion: PROTOCOL_VERSION,
            info: { name: "@plurnk/plurnk-service", version: "14.10.0" },
            capabilities: { session: { prompt: {}, resume: {} } },
        }))
        .onRequest("_plurnk/action", (raw) => raw as { kind: string }, async () => ({ sessions: [] }))
        .onRequest(methods.agent.session.new, async () => ({
            sessionId: "1#session1",
            configOptions: [
                {
                    configId: "mode",
                    name: "Mode",
                    type: "select",
                    currentValue: "review",
                    options: [
                        { value: "review", name: "Review", description: null },
                        { value: "accept", name: "Accept", description: null },
                    ],
                },
            ],
        }))
        .onRequest(methods.agent.session.setConfigOption, async ({ params }) => {
            setConfigCalls.push({
                sessionId: params.sessionId,
                configId: params.configId,
                value: params.value,
            });
            return {
                configOptions: [
                    {
                        configId: "mode",
                        name: "Mode",
                        type: "select",
                        currentValue: String(params.value),
                        options: [],
                    },
                ],
            };
        })
        .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
            const plurnk = ((params._meta as { plurnk?: Record<string, unknown> } | undefined)?.plurnk ?? {});
            promptMetas.push(plurnk);
            await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                    sessionUpdate: "agent_message_chunk",
                    messageId: "m-1",
                    content: { type: "text", text: "done" },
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
            return { messageId: "m-1" };
        });

    const acpServer = new AcpServer({ agent: agentApp });
    const httpServer = http.createServer(createNodeHttpHandler(acpServer));
    await new Promise<void>((r) => httpServer.listen(0, "127.0.0.1", r));
    const port = (httpServer.address() as AddressInfo).port;
    const acpUrl = `http://127.0.0.1:${String(port)}/acp`;

    try {
        const baseEnv = {
            HOME: tmpDir,
            XDG_CONFIG_HOME: join(tmpDir, "cfg"),
            XDG_STATE_HOME: join(tmpDir, "state"),
            PLURNK_ACP_URL: acpUrl,
        };
        const makeStreams = () => ({
            stdin: new PassThrough(),
            stdout: new PassThrough(),
            stderr: new PassThrough(),
            events: new PassThrough(),
            reasoning: new PassThrough(),
        });

        // 1. Unattended one-shot --yolo --auto sets mode="accept" on session AND sends no dead envelope property
        const yoloOpts = assembleCliCommonOptions({ yolo: true, auto: true }, baseEnv, tmpDir);
        const rc1 = await runCliPrompt("ship it", yoloOpts, makeStreams());
        assert.equal(rc1, 0);
        assert.deepEqual(setConfigCalls, [{ sessionId: "1#session1", configId: "mode", value: "accept" }]);
        assert.equal(promptMetas[0]?.proposalPolicy, "accept");
        assert.equal("envelope" in (promptMetas[0] ?? {}), false, "dead envelope: { auto: true } must be omitted");

        // 2. `? <question>` prefix overrides --yolo so mode="accept" is NOT persisted and proposalPolicy="review"
        setConfigCalls.length = 0;
        const rc2 = await runCliPrompt("? review this", yoloOpts, makeStreams());
        assert.equal(rc2, 0);
        assert.deepEqual(setConfigCalls, []);
        assert.equal(promptMetas[1]?.proposalPolicy, "review");

        // 3. Ephemeral AF_UNIX daemon autostart under --yolo receives PLURNK_SERVICE_PROPOSALS=accept
        const fakeSvc = join(tmpDir, "ephemeral-svc.mjs");
        const envRecordPath = join(tmpDir, "ephemeral-env.json");
        writeFileSync(
            fakeSvc,
            `import http from "node:http";
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(envRecordPath)}, JSON.stringify({
    proposals: process.env.PLURNK_SERVICE_PROPOSALS ?? null,
}));
const srv = http.createServer((req, res) => {
    if (req.method !== "POST") {
        res.writeHead(200, { "content-type": "text/event-stream", "acp-connection-id": "c1" });
        return;
    }
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
        const msg = JSON.parse(body);
        res.writeHead(200, { "content-type": "application/json", "acp-connection-id": "c1" });
        res.end(JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { protocolVersion: 2, info: { name: "@plurnk/plurnk-service", version: "14.10.0" }, capabilities: {} },
        }));
    });
});
process.on("SIGTERM", () => { srv.closeAllConnections(); srv.close(() => process.exit(0)); });
srv.listen(process.env.PLURNK_SOCKET);
`,
            "utf8",
        );

        const ephOpts: CliCommonOptions = {
            ...assembleCliCommonOptions(
                { yolo: true, "service-bin": fakeSvc, "daemon-timeout-ms": "3000" },
                { HOME: tmpDir, XDG_CONFIG_HOME: join(tmpDir, "cfg"), XDG_STATE_HOME: join(tmpDir, "state"), PLURNK_PORT: "0" },
                tmpDir,
            ),
            credential: new Credential({ HOME: tmpDir, XDG_STATE_HOME: join(tmpDir, "state") }),
        };
        const ephClient = new AcpClient({
            url: ephOpts.url,
            credential: ephOpts.credential,
            env: ephOpts.env,
        });
        await ensureDaemonConnected(ephClient, ephOpts);
        await closeClient(ephClient);
        const recorded = JSON.parse(readFileSync(envRecordPath, "utf8")) as { proposals: string | null };
        assert.equal(recorded.proposals, "accept");
    } finally {
        await acpServer.close();
        httpServer.closeAllConnections();
        await new Promise<void>((r) => httpServer.close(() => r()));
        rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("{§cli-invocation} {§cli-output-channels} {§cli-subcommands}: -p/--prompt, --output-format stream-json, and --share / plurnk share symmetry (#384)", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "plurnk-stream-share-384-"));

    // Option validation unit checks
    assert.equal(parseShareFormatOption("digest"), "digest-tar");
    assert.equal(parseShareFormatOption("digest-tar"), "digest-tar");
    assert.equal(parseShareFormatOption("atif"), "atif");
    assert.equal(parseShareFormatOption("sqlite"), "sqlite");
    assert.equal(parseOutputFormatOption("text"), "text");
    assert.equal(parseOutputFormatOption("json"), "json");
    assert.equal(parseOutputFormatOption("stream-json"), "stream-json");
    assert.equal(detectInitialJsonMode(["--output-format", "stream-json"], undefined), true);
    assert.equal(detectInitialJsonMode(["--output-format=json"], undefined), true);
    assert.equal(detectInitialJsonMode(["--output-format", "text"], "1"), false);

    // Conflicting --json / --output-format combinations exit 64
    for (const badArgv of [
        ["--json", "--output-format", "text", "-p", "hi"],
        ["--json", "--output-format", "stream-json", "-p", "hi"],
        ["--no-json", "--output-format", "json", "-p", "hi"],
        ["--output-format", "xml", "-p", "hi"],
        ["-p", "first", "second"],
        ["-p", ""],
        ["models", "-p", "hi"],
        ["models", "--output-format", "stream-json"],
        ["--output-format", "stream-json"],
    ]) {
        const res = await captureMain(badArgv, { stdinIsTTY: true });
        assert.equal(res.exitCode, 64, `expected exit 64 for ${JSON.stringify(badArgv)}, got ${String(res.exitCode)}`);
    }

    // Build synthetic digest tarball for GET /share
    const srcDigestDir = join(tmpDir, "digest-fixture");
    mkdirSync(srcDigestDir, { recursive: true });
    writeFileSync(join(srcDigestDir, "census.md"), "# Census\n", "utf8");
    const digestTarPath = join(tmpDir, "fixture.tar.gz");
    await packTarGzDirectory(srcDigestDir, digestTarPath);
    const digestTarBytes = readFileSync(digestTarPath);

    const observedPrompts: string[] = [];
    const observedPromptTools: Array<readonly string[]> = [];
    const observedShares: string[] = [];

    const agentApp = createAcpAgent({ name: "stream-share-384-mock" })
        .onRequest(methods.agent.initialize, async () => ({
            protocolVersion: PROTOCOL_VERSION,
            info: { name: "@plurnk/plurnk-service", version: "14.10.0" },
            capabilities: { session: { prompt: {}, resume: {} } },
        }))
        .onRequest("_plurnk/action", (raw) => raw as { kind: string }, async () => ({ sessions: [] }))
        .onRequest(methods.agent.session.new, async ({ params }) => {
            const name = ((params._meta as { plurnk?: { name?: string } } | undefined)?.plurnk?.name) ?? "session1";
            return {
                sessionId: `1#${name}`,
                configOptions: [],
            };
        })
        .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
            const text = params.prompt
                .map((b) => ("text" in b && typeof b.text === "string" ? b.text : ""))
                .join("\n");
            observedPrompts.push(text);
            observedPromptTools.push(
                ...([((params._meta as { plurnk?: { tools?: readonly string[] } } | undefined)?.plurnk?.tools ?? [])]),
            );
            await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                    sessionUpdate: "agent_thought_chunk",
                    messageId: "th-1",
                    content: { type: "text", text: "reasoning..." },
                },
            });
            await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                    sessionUpdate: "tool_call_update",
                    toolCallId: "1/1/1",
                    title: "read (README.md)",
                    status: "completed",
                },
            });
            await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                    sessionUpdate: "agent_message_chunk",
                    messageId: "msg-1",
                    content: { type: "text", text: `Echo: ${text}` },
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
            return { messageId: "msg-1" };
        });

    const acpServer = new AcpServer({ agent: agentApp });
    const acpHandler = createNodeHttpHandler(acpServer);
    const httpServer = http.createServer((req, res) => {
        if (req.url?.startsWith("/share")) {
            observedShares.push(req.url);
            const url = new URL(req.url, "http://127.0.0.1");
            const fmt = url.searchParams.get("format");
            if (fmt === "atif") {
                const body = JSON.stringify({
                    schema_version: "ATIF-v1.7",
                    session_id: url.searchParams.get("session") ?? "session1",
                });
                res.writeHead(200, {
                    "content-type": "application/json",
                    "content-disposition": 'attachment; filename="trajectory.json"',
                });
                res.end(body);
                return;
            }
            res.writeHead(200, {
                "content-type": "application/gzip",
                "content-disposition": 'attachment; filename="plurnk-ws1-digest.tar.gz"',
            });
            res.end(digestTarBytes);
            return;
        }
        acpHandler(req, res);
    });
    await new Promise<void>((r) => httpServer.listen(0, "127.0.0.1", r));
    const port = (httpServer.address() as AddressInfo).port;
    const acpUrl = `http://127.0.0.1:${String(port)}/acp`;
    const prevAcpUrl = process.env.PLURNK_ACP_URL;
    const prevHome = process.env.HOME;
    const prevXdgCfg = process.env.XDG_CONFIG_HOME;
    const prevXdgState = process.env.XDG_STATE_HOME;
    process.env.PLURNK_ACP_URL = acpUrl;
    process.env.HOME = tmpDir;
    process.env.XDG_CONFIG_HOME = join(tmpDir, "cfg");
    process.env.XDG_STATE_HOME = join(tmpDir, "state");

    try {
        // 1. `-p` avoids 1-word subcommand collisions (`models`, `daemon`, `mcp`, `version`) and appends piped stdin
        for (const collidingWord of ["models", "daemon", "mcp", "version"]) {
            const out = await captureMain(["-p", collidingWord], { stdinIsTTY: true });
            assert.equal(out.exitCode, 0, out.stderr);
            assert.equal(out.stdout, `Echo: ${collidingWord}\n`);
        }
        const pipedOut = await captureMain(["--prompt", "Review diff"], {
            stdinIsTTY: false,
            stdinText: "diff --git a/a.ts b/a.ts\n",
        });
        assert.equal(pipedOut.exitCode, 0);
        assert.equal(observedPrompts.at(-1), "Review diff\n\ndiff --git a/a.ts b/a.ts");
        assert.deepEqual(observedPromptTools.at(-1), []);
        assert.deepEqual(observedPromptTools[0], ["request_approval", "question", "mcp_input_required"]);
        const prevAcceptEdit = process.env.PLURNK_CLIENT_ACCEPT_edit;
        process.env.PLURNK_CLIENT_ACCEPT_edit = "1";
        try {
            const acceptOut = await captureMain(["-p", "Selective accept"], { stdinIsTTY: false });
            assert.equal(acceptOut.exitCode, 0);
            assert.deepEqual(observedPromptTools.at(-1), ["request_approval"]);
        } finally {
            if (prevAcceptEdit === undefined) delete process.env.PLURNK_CLIENT_ACCEPT_edit;
            else process.env.PLURNK_CLIENT_ACCEPT_edit = prevAcceptEdit;
        }

        // 2. `--output-format stream-json` streams SessionUpdate NDJSON frames + concluding schemaVersion 6 record on stdout
        const tarOutPath = join(tmpDir, "one-shot-archive.tar.gz");
        const streamOut = await captureMain(
            ["--output-format", "stream-json", "--share", tarOutPath, "-p", "Stream check"],
            { stdinIsTTY: true },
        );
        assert.equal(streamOut.exitCode, 0, streamOut.stderr);
        assert.equal(streamOut.stderr, "");
        const lines = streamOut.stdout
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as Record<string, unknown>);
        assert.equal(lines[0]?.sessionUpdate, "session_bound");
        assert.ok(lines.some((l) => l.sessionUpdate === "agent_thought_chunk"));
        assert.ok(lines.some((l) => l.sessionUpdate === "tool_call_update"));
        assert.ok(lines.some((l) => l.sessionUpdate === "agent_message_chunk"));
        assert.ok(lines.some((l) => l.sessionUpdate === "state_update" && l.state === "idle"));
        const summary = lines.at(-1)!;
        assert.equal(summary.schemaVersion, 6);
        assert.equal(summary.response, "Echo: Stream check");
        // `--share one-shot-archive.tar.gz` must write a regular archive FILE, never extract a directory!
        assert.equal(existsSync(tarOutPath), true);
        assert.equal(statSync(tarOutPath).isFile(), true, "--share *.tar.gz must write a tar.gz file, not a directory");

        // 3. One-shot `--session solver --share traj.json` forwards session=solver on GET /share?format=atif
        const trajOutPath = join(tmpDir, "one-shot-traj.json");
        const trajRun = await captureMain(
            ["--session", "solver", "--share", trajOutPath, "-p", "Solve task"],
            { stdinIsTTY: true },
        );
        assert.equal(trajRun.exitCode, 0, trajRun.stderr);
        assert.equal(existsSync(trajOutPath), true);
        assert.equal(observedShares.at(-1), "/share?format=atif&workspaceId=1&session=solver");

        // 4. `plurnk share` accepts `--format digest` alias and forwards `--session` (bare and qualified `1#solver`)
        const baseOpts: CliCommonOptions = {
            ...assembleCliCommonOptions({}, process.env, tmpDir),
            credential: new Credential(process.env as Record<string, string>),
        };
        const digestAliasDir = join(tmpDir, "digest-alias-dir");
        const rcDigest = await runCliShare(
            { dest: digestAliasDir, format: "digest", explicitWorkspace: "ws1" },
            { ...baseOpts, json: true },
        );
        assert.equal(rcDigest, 0);
        assert.equal(observedShares.at(-1), "/share?format=digest-tar&workspace=ws1");
        assert.equal(existsSync(join(digestAliasDir, "census.md")), true);

        const qualifiedTrajPath = join(tmpDir, "qualified-traj.json");
        const rcQual = await runCliShare(
            { dest: qualifiedTrajPath, explicitSession: "1#solver" },
            { ...baseOpts, json: true },
        );
        assert.equal(rcQual, 0);
        assert.equal(observedShares.at(-1), "/share?format=atif&workspaceId=1&session=solver");

        const sessionOnlyDir = join(tmpDir, "session-inferred-atif");
        mkdirSync(sessionOnlyDir, { recursive: true });
        const rcSessOnly = await runCliShare(
            { dest: sessionOnlyDir, explicitWorkspace: "ws1", explicitSession: "solver" },
            { ...baseOpts, json: true },
        );
        assert.equal(rcSessOnly, 0);
        assert.equal(observedShares.at(-1), "/share?format=atif&workspace=ws1&session=solver");
        assert.equal(existsSync(join(sessionOnlyDir, "trajectory.json")), true);
    } finally {
        if (prevAcpUrl === undefined) delete process.env.PLURNK_ACP_URL;
        else process.env.PLURNK_ACP_URL = prevAcpUrl;
        if (prevHome === undefined) delete process.env.HOME;
        else process.env.HOME = prevHome;
        if (prevXdgCfg === undefined) delete process.env.XDG_CONFIG_HOME;
        else process.env.XDG_CONFIG_HOME = prevXdgCfg;
        if (prevXdgState === undefined) delete process.env.XDG_STATE_HOME;
        else process.env.XDG_STATE_HOME = prevXdgState;
        await acpServer.close();
        httpServer.closeAllConnections();
        await new Promise<void>((r) => httpServer.close(() => r()));
        rmSync(tmpDir, { recursive: true, force: true });
    }
});
