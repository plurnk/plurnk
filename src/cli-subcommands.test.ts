// Unit coverage for CLI subcommands, dispatcher entrypoint, option assembly, render filter,
// and runtime floor ({§cli-invocation}, {§cli-subcommands}, {§cli-configuration-source}, {§cli-markdown-projection}).

import assert from "node:assert/strict";
import { chmodSync, createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { createNodeHttpHandler } from "@agentclientprotocol/sdk/experimental/node";
import { AcpServer } from "@agentclientprotocol/sdk/experimental/server";
import { Readable, Writable } from "node:stream";
import {
    agent as createAcpAgent,
    client as createAcpClient,
    ContentBlock,
    methods,
    ndJsonStream,
    PROTOCOL_VERSION,
    SessionUpdate,
    type SessionConfigOption,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { formatServiceUpdateReport } from "@plurnk/plurnk-client-kit";
import { packTarGzDirectory } from "@plurnk/plurnk-contracts/port";
import { AcpClient } from "./acp-client.ts";
import type { CliCommonOptions } from "./cli-connection.ts";
import {
    assembleCliCommonOptions,
    collectSessionEnv,
    detectInitialJsonMode,
    main,
    parseOutputSchemaInput,
    parseSwitchValue,
} from "./dispatcher.ts";
import { runCliPrompt } from "./cli-runner.ts";
import {
    executeFamilyCommand,
    formatFamilyRows,
    resolvePersonasFamilyCommand,
} from "./repl-commands.ts";
import { completeInput } from "./term-completion.ts";
import {
    buildChromiumAppArgs,
    findChromiumAppBrowser,
    formatConfigOption,
    resolveWebUrl,
    runCliAcp,
    runCliCompletion,
    runCliConfig,
    runCliDaemon,
    runCliDeleteSession,
    runCliFamily,
    runCliForkSession,
    runCliListSessions,
    runCliLogin,
    runCliLogout,
    runCliLogRead,
    runCliModels,
    runCliNewSession,
    runCliReadCoord,
    runCliResumeSession,
    runCliScript,
    runCliShare,
    runCliStorage,
    runCliUpdate,
    runCliUsage,
    runCliWeb,
    runCliWorkspace,
    SHARE_UNREDACTED_NOTICE,
} from "./cli-subcommands.ts";
import Credential from "./credential.ts";
import * as publicIndex from "./index.ts";
import { runRender } from "./render-filter.ts";
import { NODE_MAJOR_FLOOR, refuseBelowFloor } from "./runtime-floor.ts";

const captureProcessOutput = async <T>(fn: () => Promise<T> | T): Promise<{
    result: T;
    stdout: string;
    stderr: string;
    exitCode: number | string | null | undefined;
}> => {
    const origOut = process.stdout.write.bind(process.stdout);
    const origErr = process.stderr.write.bind(process.stderr);
    const prevExit = process.exitCode ?? 0;
    let stdout = "";
    let stderr = "";
    process.exitCode = 0;
    process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => {
        if (typeof chunk === "string") {
            stdout += chunk;
            return true;
        }
        return (origOut as (...args: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => {
        if (typeof chunk === "string") {
            stderr += chunk;
            return true;
        }
        return (origErr as (...args: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof process.stderr.write;
    try {
        const result = await fn();
        return { result, stdout, stderr, exitCode: process.exitCode };
    } finally {
        process.stdout.write = origOut;
        process.stderr.write = origErr;
        process.exitCode = prevExit;
    }
};

test("{§cli-invocation}: refuseBelowFloor accepts matching Node floor and exits 1 with stderr diagnostic below floor", () => {
    assert.equal(typeof publicIndex.AcpClient, "function");
    assert.equal(typeof publicIndex.main, "function");
    refuseBelowFloor("plurnk", `${String(NODE_MAJOR_FLOOR)}.2.0`);

    let exitedWith: number | string | null | undefined = null;
    const origExit = process.exit.bind(process);
    const origErr = process.stderr.write.bind(process.stderr);
    let errText = "";
    process.stderr.write = ((chunk: unknown) => {
        errText += String(chunk);
        return true;
    }) as typeof process.stderr.write;
    process.exit = ((code?: number | string | null) => {
        exitedWith = code;
        throw new Error("EXIT_INTERCEPTED");
    }) as typeof process.exit;
    try {
        assert.throws(() => refuseBelowFloor("plurnk", "22.1.0"), /EXIT_INTERCEPTED/u);
        assert.equal(exitedWith, 1);
        assert.match(errText, /plurnk: requires Node\.js >= 26 \(found 22\.1\.0\)/u);
    } finally {
        process.exit = origExit;
        process.stderr.write = origErr;
    }
});

test("{§cli-markdown-projection}: runRender reads Markdown from stdin and writes plain Unicode projection to stdout", async () => {
    const fakeStdin = new PassThrough();
    const origStdin = Object.getOwnPropertyDescriptor(process, "stdin");
    Object.defineProperty(process, "stdin", { value: fakeStdin, configurable: true });
    try {
        fakeStdin.end("# Heading\n\n- item one\n- item two\n");
        const { result, stdout } = await captureProcessOutput(() => runRender(60));
        assert.equal(result, 0);
        assert.match(stdout, /Heading/u);
        assert.match(stdout, /item one/u);
    } finally {
        if (origStdin) Object.defineProperty(process, "stdin", origStdin);
    }
});

test("{§cli-invocation} {§cli-color-policy}: cli-options helpers validate switches, JSON detection, session env, and conflicting flags", () => {
    assert.equal(parseSwitchValue("PLURNK_CLIENT_YOLO", undefined, false), false);
    assert.equal(parseSwitchValue("PLURNK_CLIENT_YOLO", "1"), true);
    assert.equal(parseSwitchValue("PLURNK_CLIENT_YOLO", "0"), false);
    assert.throws(() => parseSwitchValue("PLURNK_CLIENT_YOLO", "maybe"), /expects 0 or 1/u);

    assert.equal(detectInitialJsonMode(["--json"], undefined), true);
    assert.equal(detectInitialJsonMode(["--json", "--no-json"], "1"), false);
    assert.equal(detectInitialJsonMode(["--", "--json"], "0"), false);
    assert.equal(detectInitialJsonMode([], "1"), true);

    const collected = collectSessionEnv(
        {
            PLURNK_CLIENT_ENV_FOO: "bar",
            PLURNK_CLIENT_ENV_INHERIT: "APP_*",
            APP_TOKEN: "t1",
            APP_SECRET: "s1",
            EXTRA_KEY: "ek",
        },
        ["EXTRA_KEY", "INLINE=val"],
        "APP_*",
        "APP_SECRET",
    );
    assert.deepEqual(collected, {
        FOO: "bar",
        APP_TOKEN: "t1",
        EXTRA_KEY: "ek",
        INLINE: "val",
    });

    const tmpDir = mkdtempSync(join(tmpdir(), "plurnk-opts-test-"));
    try {
        const promptFile = join(tmpDir, "role.md");
        writeFileSync(promptFile, "Be concise.", "utf8");
        const assembled = assembleCliCommonOptions(
            {
                "system-prompt": `@role.md`,
                "files-items": "10",
                "max-commands": "5",
                "no-git": true,
                "max-turns": "12",
                "timeout-ms": "5000",
                color: "never",
            },
            { HOME: tmpDir, XDG_CONFIG_HOME: join(tmpDir, "cfg") },
            tmpDir,
        );
        assert.equal(assembled.systemPrompt, "Be concise.");
        assert.deepEqual(assembled.workspaceConfig, {
            PLURNK_SERVICE_FILES_ITEMS: "10",
            PLURNK_SERVICE_MAX_COMMANDS: "5",
            PLURNK_SERVICE_GIT_ALLOWED: "0",
        });
        assert.equal(assembled.maxTurns, 12);
        assert.equal(assembled.timeoutMs, 5000);
        assert.equal(assembled.color, "never");

        assert.throws(
            () => assembleCliCommonOptions({ persona: "reviewer", "system-prompt": "hi" }, { HOME: tmpDir }, tmpDir),
            /cannot be used together/u,
        );
        assert.throws(
            () => assembleCliCommonOptions({ "system-prompt": "@missing.md" }, { HOME: tmpDir }, tmpDir),
            /Failed to read --system-prompt file/u,
        );
        assert.throws(
            () => assembleCliCommonOptions({ color: "rainbow" }, { HOME: tmpDir }, tmpDir),
            /must be "always", "auto", or "never"/u,
        );
        assert.throws(
            () => assembleCliCommonOptions({ "mermaid-timeout-ms": "0" }, { HOME: tmpDir }, tmpDir),
            /must be a positive integer/u,
        );
        assert.throws(
            () => assembleCliCommonOptions({ "env-file": [join(tmpDir, "nope.env")] }, { HOME: tmpDir }, tmpDir),
            /Environment file not found/u,
        );
    } finally {
        rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("{§cli-subcommands} {§cli-configuration-source} {§cli-interactive-command-discovery}: standalone CLI subcommands and main() dispatcher round-trip over ACPv2", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "plurnk-subcmd-test-"));
    const configOptionsState: SessionConfigOption[] = [
        {
            configId: "model",
            name: "Model",
            type: "select",
            currentValue: "fast",
            options: [
                { value: "fast", name: "Fast", description: null },
                { value: "pro", name: "Pro", description: null },
            ],
        },
        {
            configId: "thought_level",
            name: "Effort",
            type: "select",
            currentValue: "medium",
            options: [
                {
                    groupId: "levels",
                    name: "Levels",
                    options: [
                        { value: "low", name: "Low", description: null },
                        { value: "medium", name: "Medium", description: null },
                        { value: "high", name: "High", description: null },
                    ],
                },
            ],
        },
        {
            configId: "persona",
            name: "Persona",
            type: "select",
            currentValue: "none",
            options: [
                { value: "none", name: "None", description: null },
                { value: "architect", name: "Architect", description: null },
            ],
        },
        {
            configId: "verbose",
            name: "Verbose",
            type: "boolean",
            currentValue: false,
        },
    ];

    const deletedIds: string[] = [];
    let logoutCalled = false;

    const agentApp = createAcpAgent({ name: "mock-subcommands" })
        .onRequest(methods.agent.initialize, async () => ({
            protocolVersion: PROTOCOL_VERSION,
            info: { name: "mock", version: "1.0.0" },
            capabilities: { session: { fork: {}, delete: {} } },
        }))
        .onRequest(methods.agent.session.list, async () => ({
            sessions: [
                { sessionId: "1#session1", cwd: tmpDir, title: "Main", updatedAt: "2026-01-01T00:00:00Z" },
            ],
        }))
        .onRequest(methods.agent.session.new, async () => ({
            sessionId: "1#session1",
            configOptions: configOptionsState,
        }))
        .onRequest(methods.agent.session.resume, async ({ params, client }) => {
            await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                    sessionUpdate: "user_message_chunk",
                    messageId: "u1",
                    content: { type: "text", text: "Hello" },
                },
            });
            await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                    sessionUpdate: "agent_thought_chunk",
                    messageId: "t1",
                    content: { type: "text", text: "Thinking..." },
                },
            });
            await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                    sessionUpdate: "tool_call_update",
                    toolCallId: "1/1/1",
                    title: "read (a.ts)",
                    status: "completed",
                    content: [
                        { type: "content", content: { type: "text", text: "line 1" } },
                        {
                            type: "diff",
                            changes: [{ operation: "modify", path: "/repo/a.ts" }],
                            patch: { format: "git_patch", text: "@@ -1 +1 @@" },
                        },
                        { type: "session", sessionId: "1#worker" },
                    ],
                },
            });
            await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                    sessionUpdate: "terminal_update",
                    terminalId: "term-1",
                    command: "echo ok",
                },
            });
            await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                    sessionUpdate: "terminal_output_chunk",
                    terminalId: "term-1",
                    data: Buffer.from("ok\n", "utf8").toString("base64"),
                },
            });
            await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                    sessionUpdate: "notice",
                    severity: "info",
                    title: "engine:turn",
                    description: "resumed",
                },
            });
            await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                    sessionUpdate: "notice",
                    severity: "warning",
                    title: "Quota high",
                },
            });
            await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                    sessionUpdate: "agent_message_chunk",
                    messageId: "m1",
                    content: { type: "text", text: "Done!" },
                },
            });
            await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                    sessionUpdate: "replay_complete",
                },
            });
            return { configOptions: configOptionsState };
        })
        .onRequest(methods.agent.session.fork, async () => ({
            sessionId: "1#forked1",
            configOptions: configOptionsState,
        }))
        .onRequest(methods.agent.session.delete, async ({ params }) => {
            deletedIds.push(params.sessionId);
            return {};
        })
        .onRequest(methods.agent.session.setConfigOption, async ({ params }) => {
            const idx = configOptionsState.findIndex((o) => o.configId === params.configId);
            if (idx >= 0) {
                const prev = configOptionsState[idx]!;
                configOptionsState[idx] = {
                    ...prev,
                    currentValue: params.value,
                } as SessionConfigOption;
            }
            return { configOptions: configOptionsState };
        })
        .onRequest(methods.agent.auth.logout, async () => {
            logoutCalled = true;
            return {};
        })
        .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
            await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                    sessionUpdate: "agent_message_chunk",
                    messageId: "m-prompt",
                    content: { type: "text", text: "Answered!" },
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
            return { messageId: "m-prompt" };
        })
        .onRequest(
            "_plurnk/action",
            (raw) => raw as { kind: string; params?: Record<string, unknown> },
            async ({ params: req }) => {
            switch (req.kind) {
                case "service.update":
                    return {
                        catalog: { status: "updated", models: 42, providers: 5, addedModels: 3 },
                        service: { package: "@plurnk/plurnk-service", version: "8.0.0", artifact: "source" },
                    };
                case "service.storage.status":
                    return {
                        state: "pressure",
                        scope: "auto",
                        quotaBytes: 10 * 1024 * 1024,
                        usedBytes: 8_500_000,
                        percent: 85,
                        reclaimableBytes: 512_000,
                        breakdown: {
                            filesBytes: 3_000_000,
                            extendedBytes: 2_500_000,
                            sessionsBytes: 2_000_000,
                            otherBytes: 1_000_000,
                        },
                        workspace: { name: "ws1", totalBytes: 3_500_000, quotaBytes: null, percent: null },
                        largest: [{ kind: "file", workspace: "ws1", path: "archive.bin", bytes: 2_000_000 }],
                    };
                case "service.storage.reclaim":
                    return {
                        bytesBefore: 8_500_000,
                        bytesAfter: 7_900_000,
                        reclaimedBytes: 600_000,
                        status: { state: "normal" },
                    };
                case "service.usage.status":
                    return {
                        ...(typeof req.params?.workspace === "string"
                            ? { workspace: { id: 1, name: req.params.workspace } }
                            : {}),
                        windowDays: typeof req.params?.days === "number" ? req.params.days : 7,
                        timeZone: typeof req.params?.timeZone === "string" ? req.params.timeZone : "UTC",
                        from: "2026-12-01",
                        through: "2026-12-06",
                        measuredAt: "2026-12-06T18:00:00.000Z",
                        lifetime: {
                            requests: 4,
                            prompts: 2,
                            sessions: 1,
                            activeDays: 1,
                            usage: null,
                            knownUsage: { inputTokens: 800, outputTokens: 200, totalTokens: 1000 },
                            costUsd: null,
                            knownCostUsd: "0.025",
                        },
                        window: {
                            requests: 4,
                            prompts: 2,
                            sessions: 1,
                            activeDays: 1,
                            usage: { inputTokens: 800, outputTokens: 200, totalTokens: 1000 },
                            knownUsage: { inputTokens: 800, outputTokens: 200, totalTokens: 1000 },
                            costUsd: "0.025",
                            knownCostUsd: "0.025",
                        },
                        days: [
                            {
                                date: "2026-12-06",
                                requests: 4,
                                prompts: 2,
                                sessions: 1,
                                usage: { inputTokens: 800, outputTokens: 200, totalTokens: 1000 },
                                knownUsage: { inputTokens: 800, outputTokens: 200, totalTokens: 1000 },
                                costUsd: "0.025",
                                knownCostUsd: "0.025",
                            },
                        ],
                        models: [
                            {
                                provider: "deepseek",
                                model: "deepseek-reasoner",
                                requests: 4,
                                prompts: 2,
                                todayTokens: 1000,
                                usage: { inputTokens: 800, outputTokens: 200, totalTokens: 1000 },
                                knownUsage: { inputTokens: 800, outputTokens: 200, totalTokens: 1000 },
                                costUsd: "0.025",
                                knownCostUsd: "0.025",
                            },
                        ],
                    };
                case "models.list":
                    return {
                        total: 1,
                        offset: 0,
                        items: [
                            {
                                selector: "openai/gpt-5",
                                modelName: "GPT-5",
                                limits: { contextTokens: 200_000 },
                                capabilities: { reasoning: true, efforts: ["low", "high"] },
                                readiness: { ready: true },
                            },
                        ],
                    };
                case "workspace.list":
                    return {
                        workspaces: [{ id: 1, name: "ws1", projectRoot: tmpDir, createdAt: "2026-01-01" }],
                    };
                case "workspace.sessions":
                    return {
                        sessions: [{ id: 1, name: "session1", lifecycle: "idle" }],
                    };
                case "workspace.rename":
                    return { id: 1, name: String(req.params?.name ?? "ws2") };
                case "workspace.delete":
                    return {
                        id: 1,
                        deletedFiles: req.params?.deleteFiles === true,
                        reclaimedBytes: 65_536,
                    };
                case "log.read":
                    return {
                        entries: [{ loopSeq: 1, turnSeq: 1, sequence: 1, op: "read", status: 200 }],
                    };
                case "entry.read":
                    return {
                        status: 200,
                        entry: { channels: { body: { content: "entry body text" } } },
                    };
                case "op.exec":
                    return {
                        results: [{ status: 200, content: "script-ok" }],
                    };
                case "session.env.list":
                    return {
                        definitions: [{ alias: "API_URL", state: "active", definition: { value: "http://x" } }],
                    };
                default:
                    return {};
            }
        },
        );

    const acpServer = new AcpServer({ agent: agentApp });
    const handler = createNodeHttpHandler(acpServer);
    const httpServer = http.createServer((req, res) => handler(req, res));
    await new Promise<void>((r) => httpServer.listen(0, "127.0.0.1", r));
    const port = (httpServer.address() as AddressInfo).port;
    const url = `http://127.0.0.1:${String(port)}/acp`;

    const fakeServiceBin = join(tmpDir, "fake-service.mjs");
    writeFileSync(
        fakeServiceBin,
        `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(join(tmpDir, "daemon-args.json"))}, JSON.stringify(process.argv.slice(2)));
process.exit(0);\n`,
        "utf8",
    );
    const scriptFile = join(tmpDir, "run.js");
    writeFileSync(scriptFile, 'plurnk.sh({"command":"echo hi"})\n', "utf8");

    const baseOpts: CliCommonOptions = {
        url,
        explicitAcpUrl: true,
        host: "127.0.0.1",
        port,
        credential: new Credential({ HOME: tmpDir, XDG_STATE_HOME: tmpDir }),
        env: { HOME: tmpDir, XDG_STATE_HOME: tmpDir, PLURNK_ACP_URL: url },
        cwd: tmpDir,
        workspace: "ws1",
        sessionId: "session1",
        termSession: "session1",
        autostart: false,
        daemonTimeoutMs: 2000,
        oauthTimeoutMs: 2000,
        cancelGraceMs: 500,
        serviceBin: fakeServiceBin,
        yolo: false,
        auto: false,
        bell: false,
        json: false,
        previewLines: 4,
        historyEntries: 20,
        mermaidTimeoutMs: 1000,
        color: "never",
    };

    const prevAcpUrl = process.env.PLURNK_ACP_URL;
    process.env.PLURNK_ACP_URL = url;

    try {
        // formatConfigOption & formatServiceUpdateReport
        assert.match(formatConfigOption(configOptionsState[0]!), /model \(Model\): fast \[\*fast, pro\]/u);
        assert.match(formatConfigOption(configOptionsState[1]!), /thought_level \(Effort\): medium/u);
        assert.match(formatConfigOption(configOptionsState[3]!), /verbose \(Verbose\): false/u);
        assert.match(
            formatServiceUpdateReport({
                catalog: { status: "updated", models: 10, providers: 2, addedModels: 1 },
                service: { package: "@plurnk/plurnk-service", version: "8.0.0", artifact: "source" },
            }),
            /\+1 new[\s\S]*\(source checkout\)/u,
        );

        // Session CRUD subcommands (text + JSON)
        const listOut = await captureProcessOutput(() => runCliListSessions(baseOpts));
        assert.equal(listOut.result, 0);
        assert.match(listOut.stdout, /1#session1\t/u);
        const listJson = await captureProcessOutput(() => runCliListSessions({ ...baseOpts, json: true }));
        assert.equal(JSON.parse(listJson.stdout).sessions.length, 1);

        const newOut = await captureProcessOutput(() => runCliNewSession(baseOpts));
        assert.equal(newOut.stdout.trim(), "1#session1");
        const newJson = await captureProcessOutput(() => runCliNewSession({ ...baseOpts, json: true }));
        assert.equal(JSON.parse(newJson.stdout).sessionId, "1#session1");

        const resumeOut = await captureProcessOutput(() => runCliResumeSession("1#session1", baseOpts));
        assert.match(resumeOut.stdout, /> Hello/u);
        assert.match(resumeOut.stdout, /\[thought\] Thinking/u);
        assert.match(resumeOut.stdout, /\[tool:completed\] read \(a\.ts\)/u);
        assert.match(resumeOut.stdout, /\[diff\]/u);
        assert.match(resumeOut.stdout, /\[session\] 1#worker/u);
        assert.match(resumeOut.stdout, /\[terminal\] echo ok/u);
        assert.match(resumeOut.stdout, /\[info\] resumed/u);
        assert.doesNotMatch(resumeOut.stdout, /\[info\] engine:turn:/u);
        assert.match(resumeOut.stdout, /\[warning\] Quota high/u);
        assert.match(resumeOut.stdout, /Done!/u);
        const resumeJson = await captureProcessOutput(() =>
            runCliResumeSession("1#session1", { ...baseOpts, json: true }),
        );
        assert.equal(JSON.parse(resumeJson.stdout).sessionId, "1#session1");

        const forkOut = await captureProcessOutput(() => runCliForkSession("1#session1", baseOpts));
        assert.equal(forkOut.stdout.trim(), "1#forked1");
        const delOut = await captureProcessOutput(() => runCliDeleteSession("1#forked1", baseOpts));
        assert.match(delOut.stdout, /Deleted 1#forked1/u);
        assert.deepEqual(deletedIds, ["1#forked1"]);

        // Storage & workspace delete subcommands (text + JSON + usage errors)
        const storageStatusOut = await captureProcessOutput(() => runCliStorage("status", baseOpts));
        assert.equal(storageStatusOut.result, 0);
        assert.match(storageStatusOut.stdout, /Storage:.*\[pressure\]/u);
        assert.match(storageStatusOut.stdout, /Files .* · Extended .* · Sessions .* · Other /u);
        assert.match(storageStatusOut.stdout, /archive\.bin/u);
        const storageReclaimOut = await captureProcessOutput(() => runCliStorage("reclaim", baseOpts));
        assert.equal(storageReclaimOut.result, 0);
        assert.match(storageReclaimOut.stdout, /Reclaimed.*normal/u);
        const storageJsonOut = await captureProcessOutput(() => runCliStorage("status", { ...baseOpts, json: true }));
        assert.equal(JSON.parse(storageJsonOut.stdout).state, "pressure");
        await assert.rejects(
            () => runCliStorage("bogus", baseOpts),
            (err: { exitCode?: number }) => err.exitCode === 64,
        );

        const wsDeleteOut = await captureProcessOutput(() =>
            runCliWorkspace("delete", "ws1", undefined, baseOpts, { deleteFiles: true }),
        );
        assert.equal(wsDeleteOut.result, 0);
        assert.match(wsDeleteOut.stdout, /Deleted workspace ws1.*files removed/u);
        const wsDeleteJson = await captureProcessOutput(() =>
            runCliWorkspace("delete", "ws1", undefined, { ...baseOpts, json: true }, { deleteFiles: false }),
        );
        assert.deepEqual(JSON.parse(wsDeleteJson.stdout), { id: 1, deletedFiles: false, reclaimedBytes: 65_536 });
        await assert.rejects(
            () => runCliWorkspace("delete", undefined, undefined, baseOpts),
            (err: { exitCode?: number }) => err.exitCode === 64,
        );

        // Config subcommands (get, set select, set boolean, invalid boolean, invalid id)
        const cfgAll = await captureProcessOutput(() => runCliConfig(undefined, undefined, baseOpts));
        assert.match(cfgAll.stdout, /model \(Model\)/u);
        const cfgSet = await captureProcessOutput(() => runCliConfig("verbose", "true", baseOpts));
        assert.match(cfgSet.stdout, /verbose \(Verbose\): true/u);
        await assert.rejects(
            () => runCliConfig("verbose", "banana", baseOpts),
            (err: { exitCode?: number }) => err.exitCode === 64,
        );
        const cfgJson = await captureProcessOutput(() =>
            runCliConfig("model", "pro", { ...baseOpts, json: true }),
        );
        assert.equal(JSON.parse(cfgJson.stdout).configOptions[0].currentValue, "pro");
        await assert.rejects(
            () => runCliConfig("show", undefined, baseOpts),
            /plurnk daemon config show/u,
        );

        // Update, Models, Workspace, Log, ReadCoord, Script, Completion, Family
        const updOut = await captureProcessOutput(() => runCliUpdate(baseOpts));
        assert.match(updOut.stdout, /catalog: updated/u);

        const usageOut = await captureProcessOutput(() =>
            runCliUsage({ explicitWorkspace: "ws1", days: 6, timeZone: "UTC" }, baseOpts),
        );
        assert.equal(usageOut.result, 0);
        assert.match(usageOut.stdout, /Usage: workspace ws1 \(2026-12-01\.\.2026-12-06, 6d, UTC\)/u);
        assert.match(usageOut.stdout, /Window:\s+4 requests · 2 prompts · 1 sessions · 1 active days · 1000 \(↓800 ↑200\) tokens · \$0\.025/u);
        assert.match(usageOut.stdout, /Lifetime:\s+4 requests · 2 prompts · 1 sessions · 1 active days · 1000\+ \? tokens · \$0\.025\+ \?/u);
        assert.match(usageOut.stdout, /deepseek\/deepseek-reasoner\s+4 requests · 2 prompts · today 1000/u);

        const usageJson = await captureProcessOutput(() =>
            runCliUsage({ days: 7, timeZone: "UTC" }, { ...baseOpts, json: true }),
        );
        assert.equal(usageJson.result, 0);
        assert.equal(JSON.parse(usageJson.stdout).windowDays, 7);

        const usageInvalidDays = await captureProcessOutput(() =>
            main(["node", "plurnk", "usage", "--days", "0"]),
        );
        assert.equal(usageInvalidDays.exitCode, 64);
        const modelsOut = await captureProcessOutput(() =>
            runCliModels(["gpt"], { provider: "openai", all: true, offset: 0, limit: 10 }, baseOpts),
        );
        assert.match(modelsOut.stdout, /openai\/gpt-5/u);

        const wsList = await captureProcessOutput(() => runCliWorkspace("list", undefined, undefined, baseOpts));
        assert.match(wsList.stdout, /ws1/u);
        const wsSess = await captureProcessOutput(() => runCliWorkspace("sessions", "ws1", undefined, baseOpts));
        assert.match(wsSess.stdout, /session1\tidle/u);
        await assert.rejects(
            () => runCliWorkspace("rename", "ws1", undefined, baseOpts),
            (err: { exitCode?: number }) => err.exitCode === 64,
        );
        const wsRen = await captureProcessOutput(() => runCliWorkspace("rename", "ws1", "ws2", baseOpts));
        assert.equal(wsRen.stdout.trim(), "ws2");
        await assert.rejects(
            () => runCliWorkspace("bogus", undefined, undefined, baseOpts),
            (err: { exitCode?: number }) => err.exitCode === 64,
        );

        const logOut = await captureProcessOutput(() =>
            runCliLogRead({ loopId: 1, turnId: 1, sinceId: 0, limit: 10 }, baseOpts),
        );
        assert.match(logOut.stdout, /1\/1\/1\tread\t200/u);

        const coordOut = await captureProcessOutput(() => runCliReadCoord("1/1/1", baseOpts));
        assert.equal(coordOut.stdout.trim(), "entry body text");

        const scriptOut = await captureProcessOutput(() => runCliScript("run.js", baseOpts));
        assert.equal(scriptOut.result, 0);
        assert.equal(scriptOut.stdout.trim(), "script-ok");

        const compBash = await captureProcessOutput(() => runCliCompletion("bash"));
        assert.equal(compBash.result, 0);
        assert.ok(compBash.stdout.length > 50);
        assert.throws(
            () => runCliCompletion("tcsh"),
            (err: { exitCode?: number }) => err.exitCode === 64,
        );

        const famHelp = await captureProcessOutput(() => runCliFamily("mcp", ["--help"], baseOpts));
        assert.equal(famHelp.result, 0);
        assert.match(famHelp.stdout, /usage: plurnk mcp/u);
        const schedHelp = await captureProcessOutput(() => runCliFamily("schedule", ["-h"], baseOpts));
        assert.equal(schedHelp.result, 0);
        assert.match(schedHelp.stdout, /usage: plurnk schedule/u);
        const famList = await captureProcessOutput(() => runCliFamily("env", ["list"], baseOpts));
        assert.equal(famList.result, 0);
        assert.match(famList.stdout, /API_URL/u);

        const famErrText = await captureProcessOutput(() =>
            runCliFamily("schedule", ["inspect", "missing"], baseOpts),
        );
        assert.equal(famErrText.result, 1);
        assert.equal(famErrText.stderr, "plurnk: Schedule 'missing' not found.\n");

        const famUsageText = await captureProcessOutput(() =>
            runCliFamily("mcp", ["oauth"], baseOpts),
        );
        assert.equal(famUsageText.result, 64);
        assert.equal(famUsageText.stderr, "plurnk: usage: plurnk mcp oauth <alias> [callback-url]\n");

        const famErrJson = await captureProcessOutput(() =>
            runCliFamily("schedule", ["inspect", "missing"], { ...baseOpts, json: true }),
        );
        assert.equal(famErrJson.result, 1);
        assert.equal(famErrJson.stderr, "");
        const parsedFamErrJson = JSON.parse(famErrJson.stdout) as {
            schemaVersion: number;
            problem: { type: string };
        };
        assert.equal(parsedFamErrJson.schemaVersion, 6);
        assert.equal(
            parsedFamErrJson.problem.type,
            "https://problems.plurnk.xyz/schedule/not-found",
        );

        // Login, Logout, Daemon restart/status
        const fakeCred = {
            login: async (_u: string, io: { write?: (m: string) => void }) => {
                io.write?.("Opening browser...\n");
                return {
                    issuer: "https://idp.example",
                    clientId: "cid",
                    accessToken: "tok",
                    expiresAt: 999999,
                };
            },
            logout: async () => ({ revoked: true, origin: "http://127.0.0.1" }),
            grantsPath: () => join(tmpDir, "grants.json"),
            headers: async () => ({}),
            invalidate: () => {},
        } as unknown as Credential;
        const loginOut = await captureProcessOutput(() =>
            runCliLogin({ ...baseOpts, credential: fakeCred }),
        );
        assert.match(loginOut.stdout, /authorized: https:\/\/idp\.example/u);
        const loginJson = await captureProcessOutput(() =>
            runCliLogin({ ...baseOpts, json: true, credential: fakeCred }),
        );
        assert.equal(JSON.parse(loginJson.stdout).status, "authorized");

        const logoutOut = await captureProcessOutput(() =>
            runCliLogout({ ...baseOpts, credential: fakeCred }),
        );
        assert.equal(logoutCalled, true);
        assert.match(logoutOut.stdout, /logged out:/u);

        const daemonStatus = await captureProcessOutput(() => runCliDaemon(["status"], baseOpts));
        assert.equal(daemonStatus.result, 0);
        const daemonRestart = await captureProcessOutput(() => runCliDaemon(["restart"], baseOpts));
        assert.equal(daemonRestart.result, 0);
        assert.match(daemonRestart.stdout, /daemon: restarted/u);
        await assert.rejects(() => runCliDaemon(["restart", "extra"], baseOpts), /usage: plurnk daemon restart/u);

        // main() end-to-end branches
        const helpMain = await captureProcessOutput(() => main(["node", "plurnk", "--help"]));
        assert.match(helpMain.stdout, /usage: plurnk/u);
        const renderHelpMain = await captureProcessOutput(() => main(["node", "plurnk", "render", "--help"]));
        assert.match(renderHelpMain.stdout, /usage: plurnk render/u);
        const verMain = await captureProcessOutput(() => main(["node", "plurnk", "--version"]));
        assert.ok(verMain.stdout.trim().length > 0);
        const compMain = await captureProcessOutput(() => main(["node", "plurnk", "completion", "zsh"]));
        assert.equal(compMain.exitCode, 0);
        assert.ok(compMain.stdout.length > 50);

        const badFlagJson = await captureProcessOutput(() =>
            main(["node", "plurnk", "--json", "--unknown-flag-xyz"]),
        );
        assert.equal(badFlagJson.exitCode, 64);
        assert.equal(JSON.parse(badFlagJson.stdout).schemaVersion, 6);

        const acpJsonConflict = await captureProcessOutput(() =>
            main(["node", "plurnk", "acp", "--json"]),
        );
        assert.equal(acpJsonConflict.exitCode, 64);

        const subDispatch = await captureProcessOutput(() =>
            main(["node", "plurnk", "--workspace", "ws1", "models", "gpt", "--limit", "5"]),
        );
        assert.equal(subDispatch.exitCode, 0);
        assert.match(subDispatch.stdout, /openai\/gpt-5/u);

        const effortMain = await captureProcessOutput(() =>
            main(["node", "plurnk", "--workspace", "ws1", "effort", "high"]),
        );
        assert.equal(effortMain.exitCode, 0);
        assert.match(effortMain.stdout, /thought_level/u);

        const personaMain = await captureProcessOutput(() =>
            main(["node", "plurnk", "--workspace", "ws1", "persona", "architect"]),
        );
        assert.equal(personaMain.exitCode, 0);
        assert.match(personaMain.stdout, /persona/u);

        const sessionSubMain = await captureProcessOutput(() =>
            main(["node", "plurnk", "session", "list"]),
        );
        assert.equal(sessionSubMain.exitCode, 0);
        assert.match(sessionSubMain.stdout, /1#session1/u);

        assert.equal((await captureProcessOutput(() => main(["node", "plurnk", "session", "new"]))).exitCode, 0);
        assert.equal(
            (await captureProcessOutput(() => main(["node", "plurnk", "session", "resume", "1#session1"]))).exitCode,
            0,
        );
        assert.equal(
            (await captureProcessOutput(() => main(["node", "plurnk", "session", "fork", "1#session1"]))).exitCode,
            0,
        );
        assert.equal(
            (await captureProcessOutput(() => main(["node", "plurnk", "session", "delete", "1#session1"]))).exitCode,
            0,
        );
        assert.equal(
            (await captureProcessOutput(() => main(["node", "plurnk", "session", "bogus"]))).exitCode,
            64,
        );
        assert.equal(
            (await captureProcessOutput(() => main(["node", "plurnk", "render", "extra"]))).exitCode,
            64,
        );
        assert.equal(
            (await captureProcessOutput(() => main(["node", "plurnk", "render", "--width", "0"]))).exitCode,
            64,
        );
        assert.equal(
            (await captureProcessOutput(() => main(["node", "plurnk", "env", "list"]))).exitCode,
            0,
        );
        assert.equal(
            (await captureProcessOutput(() => main(["node", "plurnk", "config"]))).exitCode,
            0,
        );
        assert.equal(
            (await captureProcessOutput(() => main(["node", "plurnk", "update"]))).exitCode,
            0,
        );
        const verOut = await captureProcessOutput(() => main(["node", "plurnk", "version"]));
        assert.equal(verOut.exitCode, 0);
        assert.match(verOut.stdout.trim(), /^@plurnk\/plurnk .+ · mock 1\.0\.0$/u);
        const verJsonOut = await captureProcessOutput(() => main(["node", "plurnk", "version", "--json"]));
        assert.equal(verJsonOut.exitCode, 0);
        const verParsed = JSON.parse(verJsonOut.stdout) as {
            client: { name: string; version: string };
            daemon: { name: string; version: string; protocolVersion: number };
        };
        assert.equal(verParsed.client.name, "@plurnk/plurnk");
        assert.equal(verParsed.daemon.name, "mock");
        assert.equal(verParsed.daemon.version, "1.0.0");
        assert.equal(verParsed.daemon.protocolVersion, 2);
        assert.equal(
            (await captureProcessOutput(() => main(["node", "plurnk", "version", "extra"]))).exitCode,
            64,
        );
        assert.equal(
            (await captureProcessOutput(() => main(["node", "plurnk", "workspace", "list"]))).exitCode,
            0,
        );
        assert.equal(
            (await captureProcessOutput(() => main(["node", "plurnk", "log", "read", "--loop", "1"]))).exitCode,
            0,
        );
        assert.equal(
            (await captureProcessOutput(() => main(["node", "plurnk", "read", "1/1/1"]))).exitCode,
            0,
        );
        assert.equal(
            (await captureProcessOutput(() => main(["node", "plurnk", "script", scriptFile]))).exitCode,
            0,
        );
        // plurnk web URL resolution, browser detection, --print-url, --app, and browser fallback
        assert.equal(resolveWebUrl({ url: "http://127.0.0.1:1066/acp" }), "http://127.0.0.1:1066/");
        assert.equal(resolveWebUrl({ url: "wss://plurnk.example/acp" }), "https://plurnk.example/");
        assert.equal(
            resolveWebUrl({ url: "ws://127.0.0.1:1066/acp", workspace: "~/my project", sessionId: "session 1" }),
            "http://127.0.0.1:1066/~/~/my%20project#session%201",
        );

        const fakeBinDir = join(tmpDir, "fake-browsers");
        mkdirSync(fakeBinDir, { recursive: true });
        const fakeChrome = join(fakeBinDir, "google-chrome");
        writeFileSync(fakeChrome, "#!/bin/sh\nexit 0\n", "utf8");
        chmodSync(fakeChrome, 0o755);
        assert.equal(findChromiumAppBrowser({ PATH: fakeBinDir }, "linux"), fakeChrome);
        assert.equal(findChromiumAppBrowser({ PATH: "" }, "linux"), null);

        const webPrint = await captureProcessOutput(() => runCliWeb({ printUrl: true }, baseOpts));
        assert.equal(webPrint.result, 0);
        assert.equal(webPrint.stdout.trim(), `http://127.0.0.1:${String(port)}/~/ws1#session1`);

        const webPrintJson = await captureProcessOutput(() =>
            runCliWeb({ printUrl: true }, { ...baseOpts, json: true, workspace: undefined, sessionId: undefined }),
        );
        assert.deepEqual(JSON.parse(webPrintJson.stdout), {
            url: `http://127.0.0.1:${String(port)}/`,
            mode: "print",
            launched: false,
        });

        assert.deepEqual(
            buildChromiumAppArgs("http://127.0.0.1:1066/", { platform: "linux" }),
            ["--ozone-platform-hint=auto", "--class=plurnk", "--app=http://127.0.0.1:1066/"],
        );
        assert.deepEqual(
            buildChromiumAppArgs("http://127.0.0.1:1066/", { platform: "linux", appId: "org.plurnk.Plurnk" }),
            ["--ozone-platform-hint=auto", "--class=org.plurnk.Plurnk", "--app=http://127.0.0.1:1066/"],
        );
        assert.deepEqual(
            buildChromiumAppArgs("http://127.0.0.1:1066/", { platform: "darwin", appId: "org.plurnk.Plurnk" }),
            ["--app=http://127.0.0.1:1066/"],
        );

        const launchedCalls: Array<{ bin: string; url: string; args: readonly string[] }> = [];
        const webAppOut = await captureProcessOutput(() =>
            runCliWeb(
                { app: true },
                { ...baseOpts, json: true, appId: "org.plurnk.Plurnk" },
                {
                    findAppBrowser: () => fakeChrome,
                    launchApp: async (bin, targetUrl, args) => {
                        launchedCalls.push({ bin, url: targetUrl, args });
                    },
                    openBrowser: async () => {
                        throw new Error("should not fall back to openBrowser");
                    },
                },
            ),
        );
        assert.equal(webAppOut.result, 0);
        assert.equal(JSON.parse(webAppOut.stdout).mode, "app");
        assert.equal(launchedCalls.length, 1);
        assert.equal(launchedCalls[0]!.bin, fakeChrome);
        assert.ok(launchedCalls[0]!.url.startsWith(`http://127.0.0.1:${String(port)}/`));
        if (process.platform === "linux") {
            assert.deepEqual(launchedCalls[0]!.args.slice(0, 2), [
                "--ozone-platform-hint=auto",
                "--class=org.plurnk.Plurnk",
            ]);
        }

        const badAppIdOut = await captureProcessOutput(() =>
            main(["node", "plurnk", "web", "--app", "--app-id", "bad space"]),
        );
        assert.equal(badAppIdOut.exitCode, 64);

        const fallbackCalls: string[] = [];
        const webAppFallback = await captureProcessOutput(() =>
            runCliWeb(
                { app: true },
                { ...baseOpts, json: true },
                {
                    findAppBrowser: () => null,
                    launchApp: async () => {
                        throw new Error("should not be called");
                    },
                    openBrowser: async (targetUrl) => {
                        fallbackCalls.push(targetUrl);
                    },
                },
            ),
        );
        assert.equal(webAppFallback.result, 0);
        assert.equal(JSON.parse(webAppFallback.stdout).mode, "browser");
        assert.equal(fallbackCalls.length, 1);

        const webMainPrint = await captureProcessOutput(() => main(["node", "plurnk", "web", "--print-url"]));
        assert.equal(webMainPrint.exitCode, 0);
        assert.equal(webMainPrint.stdout.trim(), `http://127.0.0.1:${String(port)}/`);
        assert.equal(
            (await captureProcessOutput(() => main(["node", "plurnk", "web", "unexpected"]))).exitCode,
            64,
        );

        assert.equal(
            (await captureProcessOutput(() => main(["node", "plurnk", "logout"]))).exitCode,
            0,
        );

        const origStdin = Object.getOwnPropertyDescriptor(process, "stdin");
        try {
            const pipedIn = new PassThrough();
            Object.defineProperty(process, "stdin", { value: pipedIn, configurable: true });
            pipedIn.end("extra stdin context\n");
            const promptMain = await captureProcessOutput(() =>
                main(["node", "plurnk", "--workspace", "ws1", "Say hello"]),
            );
            assert.equal(promptMain.exitCode, 0);
            assert.equal(promptMain.stdout.trim(), "Answered!");

            const emptyIn = new PassThrough();
            Object.defineProperty(process, "stdin", { value: emptyIn, configurable: true });
            emptyIn.end("");
            const missingPromptMain = await captureProcessOutput(() =>
                main(["node", "plurnk", "--json"]),
            );
            assert.equal(missingPromptMain.exitCode, 64);
        } finally {
            if (origStdin) Object.defineProperty(process, "stdin", origStdin);
        }
    } finally {
        if (prevAcpUrl === undefined) delete process.env.PLURNK_ACP_URL;
        else process.env.PLURNK_ACP_URL = prevAcpUrl;
        await acpServer.close();
        httpServer.closeAllConnections();
        await new Promise<void>((r) => httpServer.close(() => r()));
        rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("{§cli-subcommands} {§cli-invocation}: plurnk share streams sqlite snapshots and digest-tar folders/archives over TCP and AF_UNIX PLURNK_SOCKET while refusing overwrites (#312)", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "plurnk-share-subcmd-"));
    const digestSrc = join(tmpDir, "digest-src");
    const digestTar = join(tmpDir, "fixture.tar.gz");
    mkdirSync(join(digestSrc, "sessions"), { recursive: true });
    writeFileSync(join(digestSrc, "census.md"), "# Share Census\n", "utf8");
    writeFileSync(join(digestSrc, "sessions", "s1.md"), "transcript\n", "utf8");
    await packTarGzDirectory(digestSrc, digestTar);

    const observedUrls: string[] = [];
    const agentApp = createAcpAgent({ name: "share-subcmd-agent" }).onRequest(methods.agent.initialize, async () => ({
        protocolVersion: PROTOCOL_VERSION,
        info: { name: "@plurnk/plurnk-service", version: "11.2.0" },
        capabilities: {},
    }));
    const acpServer = new AcpServer({ agent: agentApp });
    const acpHandler = createNodeHttpHandler(acpServer);

    const routeRequest: http.RequestListener = (req, res) => {
        if (req.url?.startsWith("/share")) {
            observedUrls.push(req.url);
            const parsed = new URL(req.url, "http://localhost");
            const fmt = parsed.searchParams.get("format") ?? (parsed.searchParams.has("workspace") ? "digest-tar" : "sqlite");
            if (fmt === "sqlite") {
                const payload = Buffer.from("SQLite format 3\0snapshot-bytes", "utf8");
                res.writeHead(200, {
                    "content-type": "application/vnd.sqlite3",
                    "content-length": String(payload.byteLength),
                    "content-disposition": 'attachment; filename="plurnk-20261206T030000Z.db"',
                });
                res.end(payload);
                return;
            }
            if (fmt === "atif") {
                const payload = Buffer.from(
                    JSON.stringify({
                        schema_version: "ATIF-v1.7",
                        session_id: parsed.searchParams.get("session") ?? "s1",
                        agent: { name: "plurnk", version: "14.9.0" },
                        steps: [{ step_id: 1, source: "user", message: "solve" }],
                        extra: { partial: false },
                    }),
                    "utf8",
                );
                res.writeHead(200, {
                    "content-type": "application/json; charset=utf-8",
                    "content-length": String(payload.byteLength),
                    "content-disposition": 'attachment; filename="trajectory.json"',
                });
                res.end(payload);
                return;
            }
            res.writeHead(200, {
                "content-type": "application/gzip",
                "content-disposition": 'attachment; filename="plurnk-ws1-20261206T030000Z-digest.tar.gz"',
            });
            createReadStream(digestTar).pipe(res);
            return;
        }
        acpHandler(req, res);
    };

    const tcpServer = http.createServer(routeRequest);
    await new Promise<void>((r) => tcpServer.listen(0, "127.0.0.1", r));
    const tcpPort = (tcpServer.address() as AddressInfo).port;
    const tcpUrl = `http://127.0.0.1:${String(tcpPort)}/acp`;

    const sockPath = join(tmpDir, "daemon.sock");
    const unixServer = http.createServer(routeRequest);
    await new Promise<void>((r) => unixServer.listen(sockPath, r));

    const captureOutput = async <T>(fn: () => Promise<T>) => {
        let stdout = "";
        let stderr = "";
        const origOut = process.stdout.write.bind(process.stdout);
        const origErr = process.stderr.write.bind(process.stderr);
        process.stdout.write = ((c: unknown) => {
            stdout += String(c);
            return true;
        }) as typeof process.stdout.write;
        process.stderr.write = ((c: unknown) => {
            stderr += String(c);
            return true;
        }) as typeof process.stderr.write;
        const prevExit = process.exitCode;
        process.exitCode = 0;
        try {
            const result = await fn();
            return { result, stdout, stderr, exitCode: process.exitCode ?? 0 };
        } finally {
            process.stdout.write = origOut;
            process.stderr.write = origErr;
            process.exitCode = prevExit;
        }
    };

    const baseOpts: CliCommonOptions = {
        url: tcpUrl,
        explicitAcpUrl: true,
        host: "127.0.0.1",
        port: tcpPort,
        credential: new Credential({ HOME: tmpDir, XDG_STATE_HOME: tmpDir }),
        env: { HOME: tmpDir, XDG_STATE_HOME: tmpDir, PLURNK_ACP_URL: tcpUrl },
        cwd: tmpDir,
        termSession: "session1",
        autostart: false,
        daemonTimeoutMs: 2000,
        oauthTimeoutMs: 2000,
        cancelGraceMs: 500,
        yolo: false,
        auto: false,
        bell: false,
        json: false,
        previewLines: 4,
        historyEntries: 10,
        mermaidTimeoutMs: 1000,
        color: "never",
    };

    try {
        // 1. Default whole-DB sqlite download using Content-Disposition filename
        const defaultDbOut = await captureOutput(() => runCliShare({}, baseOpts));
        assert.equal(defaultDbOut.result, 0);
        const expectedAutoDb = join(tmpDir, "plurnk-20261206T030000Z.db");
        assert.equal(defaultDbOut.stdout.trim(), expectedAutoDb);
        assert.equal(defaultDbOut.stderr.trim(), SHARE_UNREDACTED_NOTICE);
        assert.match(readFileSync(expectedAutoDb, "utf8"), /^SQLite format 3/u);
        assert.equal(observedUrls[0], "/share?format=sqlite");

        // Second attempt against same existing file refuses overwrite with 409
        await assert.rejects(
            () => runCliShare({ dest: expectedAutoDb }, baseOpts),
            (err: { problem?: { status?: number; type?: string } }) =>
                err.problem?.status === 409 &&
                err.problem?.type === "https://problems.plurnk.xyz/workspace/share-exists",
        );

        // 2. Workspace digest-tar directory extraction (--json)
        const extractedDir = join(tmpDir, "ws1-report");
        const wsJsonOut = await captureOutput(() =>
            runCliShare(
                { dest: extractedDir, explicitWorkspace: "ws1" },
                { ...baseOpts, json: true },
            ),
        );
        assert.equal(wsJsonOut.result, 0);
        assert.equal(wsJsonOut.stderr, "");
        const wsParsed = JSON.parse(wsJsonOut.stdout) as Record<string, unknown>;
        assert.equal(wsParsed.folder, extractedDir);
        assert.equal(wsParsed.format, "digest-tar");
        assert.equal(wsParsed.unredacted, true);
        assert.equal(readFileSync(join(extractedDir, "census.md"), "utf8"), "# Share Census\n");
        assert.equal(readFileSync(join(extractedDir, "sessions", "s1.md"), "utf8"), "transcript\n");

        // Non-empty directory refuses overwrite with 409
        await assert.rejects(
            () => runCliShare({ dest: extractedDir, explicitWorkspace: "ws1" }, baseOpts),
            (err: { problem?: { status?: number } }) => err.problem?.status === 409,
        );

        // 3. Raw .tar.gz archive download over AF_UNIX PLURNK_SOCKET
        const rawArchive = join(tmpDir, "bundle.tar.gz");
        const unixOpts: CliCommonOptions = {
            ...baseOpts,
            url: "http://127.0.0.1:1066/acp",
            explicitAcpUrl: false,
            env: { HOME: tmpDir, XDG_STATE_HOME: tmpDir, PLURNK_SOCKET: sockPath },
        };
        const unixOut = await captureOutput(() =>
            runCliShare({ dest: rawArchive, explicitWorkspace: "ws1" }, unixOpts),
        );
        assert.equal(unixOut.result, 0);
        assert.equal(unixOut.stdout.trim(), rawArchive);
        assert.equal(existsSync(rawArchive), true);
        assert.equal(observedUrls.at(-1), "/share?format=digest-tar&workspace=ws1");

        // 3b. Harbor ATIF-v1.7 trajectory download into non-empty benchmark logs directory + .json auto-inference
        const harborLogsDir = join(tmpDir, "harbor-logs");
        mkdirSync(harborLogsDir, { recursive: true });
        writeFileSync(join(harborLogsDir, "stdout.txt"), "benchmark log\n", "utf8");
        const atifDirOut = await captureOutput(() =>
            runCliShare(
                { dest: harborLogsDir, format: "atif", explicitWorkspace: "ws1", explicitSession: "solver" },
                baseOpts,
            ),
        );
        assert.equal(atifDirOut.result, 0);
        const expectedAtifFile = join(harborLogsDir, "trajectory.json");
        assert.equal(atifDirOut.stdout.trim(), expectedAtifFile);
        assert.equal(observedUrls.at(-1), "/share?format=atif&workspace=ws1&session=solver");
        assert.equal(
            (JSON.parse(readFileSync(expectedAtifFile, "utf8")) as { schema_version: string }).schema_version,
            "ATIF-v1.7",
        );
        await assert.rejects(
            () => runCliShare({ dest: harborLogsDir, format: "atif", explicitWorkspace: "ws1" }, baseOpts),
            (err: { problem?: { status?: number } }) => err.problem?.status === 409,
        );
        const inferredAtifPath = join(tmpDir, "custom-trace.json");
        const atifFileOut = await captureOutput(() =>
            runCliShare({ dest: inferredAtifPath, explicitWorkspace: "ws1" }, baseOpts),
        );
        assert.equal(atifFileOut.result, 0);
        assert.equal(atifFileOut.stdout.trim(), inferredAtifPath);
        assert.equal(observedUrls.at(-1), "/share?format=atif&workspace=ws1");

        // 4. Usage validation errors (64)
        await assert.rejects(
            () => runCliShare({ format: "digest-tar", explicitWorkspace: "ws1", explicitSession: "solver" }, baseOpts),
            (err: { exitCode?: number }) => err.exitCode === 64,
        );
        await assert.rejects(
            () => runCliShare({ format: "sqlite", explicitWorkspace: "ws1" }, baseOpts),
            (err: { exitCode?: number }) => err.exitCode === 64,
        );
        await assert.rejects(
            () => runCliShare({ format: "zip" }, baseOpts),
            (err: { exitCode?: number }) => err.exitCode === 64,
        );

        const prevAcpUrl = process.env.PLURNK_ACP_URL;
        process.env.PLURNK_ACP_URL = tcpUrl;
        try {
            const extraPositional = await captureOutput(() =>
                main(["node", "plurnk", "share", "a", "b"]),
            );
            assert.equal(extraPositional.exitCode, 64);
        } finally {
            if (prevAcpUrl === undefined) delete process.env.PLURNK_ACP_URL;
            else process.env.PLURNK_ACP_URL = prevAcpUrl;
        }
    } finally {
        await acpServer.close();
        tcpServer.closeAllConnections();
        unixServer.closeAllConnections();
        await new Promise<void>((r) => tcpServer.close(() => r()));
        await new Promise<void>((r) => unixServer.close(() => r()));
        rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("{§cli-subcommands} {§cli-invocation}: plurnk acp bridges stdio NDJSON 1:1 with /acp (piped EOF drain, bidirectional permission requests, AF_UNIX, and strict stderr errors)", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "plurnk-acp-stdio-"));
    const sockPath = join(tmpDir, "acp.sock");

    const agentApp = createAcpAgent({ name: "acp-stdio-test-agent" })
        .onRequest(methods.agent.initialize, async ({ params }) => ({
            protocolVersion: PROTOCOL_VERSION,
            info: { name: "@plurnk/plurnk-service", version: "12.1.0" },
            capabilities: { session: { prompt: {} } },
            _meta: {
                plurnk: { echoedClient: params.info?.name ?? "unknown" },
                "io.modelcontextprotocol/keep": true,
            },
        }))
        .onRequest(methods.agent.session.new, async () => ({
            sessionId: "1#session1",
            configOptions: [],
        }))
        .onRequest(methods.agent.quota.status, async ({ client }) => {
            await client.notify(methods.client.quota.statusUpdate, { pools: [] });
            return { pools: [] };
        })
        .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
            await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                    sessionUpdate: "agent_message_chunk",
                    messageId: "msg-1",
                    content: { type: "text", text: "bridged hello" },
                    _meta: { plurnk: { coordinate: "1/1/1" } },
                },
            });
            const perm = await client.request(methods.client.session.requestPermission, {
                sessionId: params.sessionId,
                title: "edit a.txt",
                description: "Review edit.",
                subject: {
                    type: "command",
                    command: "ls",
                    cwd: "/tmp",
                },
                options: [
                    { optionId: "allow", name: "Allow", kind: "allow_once" },
                    { optionId: "deny", name: "Deny", kind: "reject_once" },
                ],
            });
            const outcomeText =
                perm.outcome.outcome === "selected" ? perm.outcome.optionId : "cancelled";
            await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                    sessionUpdate: "agent_message_chunk",
                    messageId: "msg-1",
                    content: { type: "text", text: ` (${outcomeText})` },
                },
            });
            return { messageId: "msg-1" };
        });

    const acpServer = new AcpServer({ agent: agentApp });
    const acpHandler = createNodeHttpHandler(acpServer);

    const tcpServer = http.createServer((req, res) => {
        if ((req.url ?? "").startsWith("/acp")) {
            acpHandler(req, res);
            return;
        }
        res.statusCode = 404;
        res.end();
    });
    const unixServer = http.createServer((req, res) => {
        if ((req.url ?? "").startsWith("/acp")) {
            acpHandler(req, res);
            return;
        }
        res.statusCode = 404;
        res.end();
    });

    await new Promise<void>((r) => tcpServer.listen(0, "127.0.0.1", () => r()));
    await new Promise<void>((r) => unixServer.listen(sockPath, () => r()));
    const tcpPort = (tcpServer.address() as AddressInfo).port;
    const tcpUrl = `http://127.0.0.1:${String(tcpPort)}/acp`;

    const baseOpts: CliCommonOptions = {
        url: tcpUrl,
        explicitAcpUrl: true,
        host: "127.0.0.1",
        port: tcpPort,
        credential: new Credential({ HOME: tmpDir, XDG_STATE_HOME: tmpDir }),
        env: { HOME: tmpDir, XDG_STATE_HOME: tmpDir, PLURNK_ACP_URL: tcpUrl },
        cwd: tmpDir,
        termSession: "session1",
        autostart: false,
        daemonTimeoutMs: 2000,
        oauthTimeoutMs: 2000,
        cancelGraceMs: 500,
        yolo: false,
        auto: false,
        bell: false,
        json: false,
        previewLines: 3,
        historyEntries: 10,
        mermaidTimeoutMs: 1000,
        color: "never",
        theme: "auto",
    };

    try {
        // 1. Piped one-shot initialize (stdin hits EOF immediately after writing request):
        // response must still drain to stdout before the HTTP connection is closed.
        const oneShotIn = new PassThrough();
        const oneShotOut = new PassThrough();
        const oneShotErr = new PassThrough();
        let oneShotStdout = "";
        let oneShotStderr = "";
        oneShotOut.on("data", (c) => {
            oneShotStdout += String(c);
        });
        oneShotErr.on("data", (c) => {
            oneShotStderr += String(c);
        });
        oneShotIn.end(
            `${JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "initialize",
                params: { protocolVersion: PROTOCOL_VERSION, info: { name: "pipe-probe", version: "1.0.0" } },
            })}\n`,
        );
        const oneShotRc = await runCliAcp(
            baseOpts,
            { stdin: oneShotIn, stdout: oneShotOut, stderr: oneShotErr },
        );
        assert.equal(oneShotRc, 0);
        assert.equal(oneShotStderr, "");
        const oneShotFrame = JSON.parse(oneShotStdout.trim()) as {
            id: number;
            result: { protocolVersion: number; _meta?: Record<string, unknown> };
        };
        assert.equal(oneShotFrame.id, 1);
        assert.equal(oneShotFrame.result.protocolVersion, PROTOCOL_VERSION);
        assert.deepEqual(
            oneShotFrame.result._meta,
            {
                plurnk: { echoedClient: "pipe-probe" },
                "io.modelcontextprotocol/keep": true,
            },
            "plurnk acp forwards _meta 1:1 across stdio NDJSON",
        );

        // 2. Full bidirectional ACPv2 SDK Client <-> stdio NDJSON <-> runCliAcp <-> AF_UNIX daemon
        const toBridge = new PassThrough();
        const fromBridge = new PassThrough();
        const bridgeErr = new PassThrough();
        const unixOpts: CliCommonOptions = {
            ...baseOpts,
            url: "http://127.0.0.1:1066/acp",
            explicitAcpUrl: false,
            env: { HOME: tmpDir, XDG_STATE_HOME: tmpDir, PLURNK_SOCKET: sockPath },
        };
        const bridgePromise = runCliAcp(unixOpts, {
            stdin: toBridge,
            stdout: fromBridge,
            stderr: bridgeErr,
        });

        const observedChunks: string[] = [];
        const ideApp = createAcpClient({ name: "zed-test" });
        ideApp.onNotification(methods.client.session.update, async ({ params }) => {
            if (
                SessionUpdate.isAgentMessageChunk(params.update) &&
                ContentBlock.isText(params.update.content)
            ) {
                observedChunks.push(params.update.content.text);
            }
        });
        ideApp.onRequest(methods.client.session.requestPermission, async () => ({
            outcome: { outcome: "selected", optionId: "allow" },
        }));

        const ideStream = ndJsonStream(
            Writable.toWeb(toBridge as Writable) as unknown as WritableStream<Uint8Array>,
            Readable.toWeb(fromBridge as Readable) as unknown as ReadableStream<Uint8Array>,
        );
        const ideConn = ideApp.connect(ideStream);
        const initRes = await ideConn.agent.request(methods.agent.initialize, {
            protocolVersion: PROTOCOL_VERSION,
            info: { name: "zed-test", version: "0.1.0" },
        });
        assert.equal(
            (initRes._meta as { plurnk?: { echoedClient?: string } } | undefined)?.plurnk?.echoedClient,
            "zed-test",
        );
        const newSess = await ideConn.agent.request(methods.agent.session.new, { cwd: tmpDir });
        const promptRes = await ideConn.agent.request(methods.agent.session.prompt, {
            sessionId: newSess.sessionId,
            prompt: [{ type: "text", text: "hi via stdio" }],
        });
        assert.equal(promptRes.messageId, "msg-1");
        assert.equal(observedChunks.join(""), "bridged hello (allow)");

        // Closing the IDE's stdin cleanly terminates the bridge with exit code 0
        toBridge.end();
        assert.equal(await bridgePromise, 0);
        ideConn.close();

        // 2b. AcpClient.quotaStatus and onQuotaStatusUpdate round-trip on ACP SDK 2.13+
        let quotaUpdates = 0;
        const quotaClient = new AcpClient({
            url: tcpUrl,
            onQuotaStatusUpdate: () => {
                quotaUpdates += 1;
            },
        });
        try {
            await quotaClient.connect();
            const unsub = quotaClient.onQuotaStatusUpdate(() => {
                quotaUpdates += 1;
            });
            const quotaRes = await quotaClient.quotaStatus();
            assert.deepEqual(quotaRes, { pools: [] });
            await new Promise((r) => setTimeout(r, 20));
            assert.equal(quotaUpdates, 2);
            unsub();
        } finally {
            quotaClient.close();
        }

        // 3. Flag validation & strict stderr-only failure (even when PLURNK_CLIENT_JSON=1 is set)
        assert.equal(typeof publicIndex.runCliAcp, "function");
        const prevEnvJson = process.env.PLURNK_CLIENT_JSON;
        process.env.PLURNK_CLIENT_JSON = "1";
        let capturedOut = "";
        let capturedErr = "";
        const origOutWrite = process.stdout.write;
        const origErrWrite = process.stderr.write;
        const prevExit = process.exitCode;
        process.stdout.write = ((c: unknown) => {
            capturedOut += String(c);
            return true;
        }) as typeof process.stdout.write;
        process.stderr.write = ((c: unknown) => {
            capturedErr += String(c);
            return true;
        }) as typeof process.stderr.write;
        try {
            process.exitCode = 0;
            await main(["node", "plurnk", "acp", "--json"]);
            assert.equal(process.exitCode, 64);
            assert.equal(capturedOut, "", "stdout stays completely empty on plurnk acp errors");
            assert.match(capturedErr, /--json cannot be used with `plurnk acp`/u);

            capturedOut = "";
            capturedErr = "";
            process.exitCode = 0;
            await main(["node", "plurnk", "acp", "extra"]);
            assert.equal(process.exitCode, 64);
            assert.equal(capturedOut, "");
            assert.match(capturedErr, /accepts no positional arguments/u);
        } finally {
            process.stdout.write = origOutWrite;
            process.stderr.write = origErrWrite;
            process.exitCode = prevExit;
            if (prevEnvJson === undefined) delete process.env.PLURNK_CLIENT_JSON;
            else process.env.PLURNK_CLIENT_JSON = prevEnvJson;
        }
    } finally {
        await acpServer.close();
        tcpServer.closeAllConnections();
        unixServer.closeAllConnections();
        await new Promise<void>((r) => tcpServer.close(() => r()));
        await new Promise<void>((r) => unixServer.close(() => r()));
        rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("{§cli-invocation} {§cli-output-channels} {§cli-configuration-source} {§cli-interactive-command-discovery}: --output-schema validation/refusal matrix, wire forwarding, --json structuredOutput, and personas --output-schema", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "plurnk-output-schema-unit-"));
    try {
        const schemaFile = join(tmpDir, "answer.schema.json");
        const expectedSchema = {
            type: "object",
            additionalProperties: false,
            required: ["answer"],
            properties: { answer: { type: "number" } },
        };
        writeFileSync(schemaFile, JSON.stringify(expectedSchema), "utf8");

        // 1. parseOutputSchemaInput & assembleCliCommonOptions inline JSON + @file + exit 64 validation matrix
        assert.deepEqual(parseOutputSchemaInput(JSON.stringify(expectedSchema), tmpDir), expectedSchema);
        assert.deepEqual(parseOutputSchemaInput("@answer.schema.json", tmpDir), expectedSchema);
        assert.deepEqual(parseOutputSchemaInput(`@${schemaFile}`, "/"), expectedSchema);

        const assembledInline = assembleCliCommonOptions(
            { "output-schema": '{"type":"object"}' },
            { HOME: tmpDir, XDG_CONFIG_HOME: join(tmpDir, "cfg") },
            tmpDir,
        );
        assert.deepEqual(assembledInline.outputSchema, { type: "object" });

        const assembledFile = assembleCliCommonOptions(
            { "output-schema": "@answer.schema.json" },
            { HOME: tmpDir, XDG_CONFIG_HOME: join(tmpDir, "cfg") },
            tmpDir,
        );
        assert.deepEqual(assembledFile.outputSchema, expectedSchema);

        for (const badRaw of ["", "@", "@   ", "@missing.json", "{bad-json", "[]", "[1,2]", "null", '"text"', "42", "true"]) {
            assert.throws(
                () => parseOutputSchemaInput(badRaw, tmpDir),
                (err: { exitCode?: number; problem?: { type?: string; status?: number } }) =>
                    err.exitCode === 64 &&
                    err.problem?.type === "https://problems.plurnk.xyz/client/usage" &&
                    err.problem?.status === 400,
                `expected exit 64 usage error for --output-schema=${JSON.stringify(badRaw)}`,
            );
        }

        // 2. Pre-daemon exit 64 refusals across Term mode, acp, ! <command>, and subcommands
        const prevAcpUrl = process.env.PLURNK_ACP_URL;
        const prevAutostart = process.env.PLURNK_CLIENT_AUTOSTART;
        process.env.PLURNK_ACP_URL = "http://127.0.0.1:1/acp";
        process.env.PLURNK_CLIENT_AUTOSTART = "0";
        const origStdin = Object.getOwnPropertyDescriptor(process, "stdin");
        try {
            // TTY stdin with empty prompt (Term mode) refused with 64 before daemon contact
            const ttyIn = Object.assign(new PassThrough(), { isTTY: true });
            Object.defineProperty(process, "stdin", { value: ttyIn, configurable: true });
            const termRefusal = await captureProcessOutput(() =>
                main(["node", "plurnk", "--output-schema", '{"type":"object"}']),
            );
            assert.equal(termRefusal.exitCode, 64);
            assert.match(termRefusal.stderr, /cannot be used in Term mode/u);

            // Piped empty stdin with --output-schema refused with 64
            const emptyPiped = new PassThrough();
            Object.defineProperty(process, "stdin", { value: emptyPiped, configurable: true });
            emptyPiped.end("");
            const emptyRefusal = await captureProcessOutput(() =>
                main(["node", "plurnk", "--output-schema", '{"type":"object"}']),
            );
            assert.equal(emptyRefusal.exitCode, 64);

            // plurnk acp --output-schema refused with 64 and empty stdout even under PLURNK_CLIENT_JSON=1
            const prevJson = process.env.PLURNK_CLIENT_JSON;
            process.env.PLURNK_CLIENT_JSON = "1";
            try {
                const acpRefusal = await captureProcessOutput(() =>
                    main(["node", "plurnk", "acp", "--output-schema", '{"type":"object"}']),
                );
                assert.equal(acpRefusal.exitCode, 64);
                assert.equal(acpRefusal.stdout, "");
                assert.match(acpRefusal.stderr, /--output-schema cannot be used with `plurnk acp`/u);
            } finally {
                if (prevJson === undefined) delete process.env.PLURNK_CLIENT_JSON;
                else process.env.PLURNK_CLIENT_JSON = prevJson;
            }

            // ! <command> and subcommands refused with 64 before daemon contact
            for (const argv of [
                ["node", "plurnk", "--output-schema", '{"type":"object"}', "! echo hi"],
                ["node", "plurnk", "models", "--output-schema", '{"type":"object"}'],
                ["node", "plurnk", "render", "--output-schema", '{"type":"object"}'],
                ["node", "plurnk", "completion", "bash", "--output-schema", '{"type":"object"}'],
                ["node", "plurnk", "--output-schema", '{"type":"object"}', "daemon", "status"],
                ["node", "plurnk", "--output-schema", '{"type":"object"}', "personas", "list"],
                ["node", "plurnk", "--output-schema", "not-json", "hello"],
                ["node", "plurnk", "--output-schema", "[1,2]", "hello"],
            ]) {
                const pipe = new PassThrough();
                Object.defineProperty(process, "stdin", { value: pipe, configurable: true });
                pipe.end("");
                const out = await captureProcessOutput(() => main(argv));
                assert.equal(out.exitCode, 64, `expected exit 64 for ${argv.join(" ")}, got ${String(out.exitCode)}: ${out.stderr}`);
            }

            // --json pre-admission output-schema validation emits schemaVersion 6 problem on stdout
            const jsonPipe = new PassThrough();
            Object.defineProperty(process, "stdin", { value: jsonPipe, configurable: true });
            jsonPipe.end("");
            const badJsonMode = await captureProcessOutput(() =>
                main(["node", "plurnk", "--json", "--output-schema", "[1,2]", "hello"]),
            );
            assert.equal(badJsonMode.exitCode, 64);
            const badJsonDoc = JSON.parse(badJsonMode.stdout) as { schemaVersion: number; problem: { status: number; type: string } };
            assert.equal(badJsonDoc.schemaVersion, 6);
            assert.equal(badJsonDoc.problem.status, 400);
            assert.equal(badJsonDoc.problem.type, "https://problems.plurnk.xyz/client/usage");
        } finally {
            if (origStdin) Object.defineProperty(process, "stdin", origStdin);
            if (prevAcpUrl === undefined) delete process.env.PLURNK_ACP_URL;
            else process.env.PLURNK_ACP_URL = prevAcpUrl;
            if (prevAutostart === undefined) delete process.env.PLURNK_CLIENT_AUTOSTART;
            else process.env.PLURNK_CLIENT_AUTOSTART = prevAutostart;
        }

        // 3. Wire forwarding of _meta.plurnk.outputSchema on session/prompt & --json structuredOutput
        const observedPromptMetas: Array<Record<string, unknown> | undefined> = [];
        let responseMode: "meta-data" | "fallback-parse" | "plain" | "failed" = "meta-data";
        const schemaAgent = createAcpAgent({ name: "schema-prompt-agent" })
            .onRequest(methods.agent.initialize, async () => ({
                protocolVersion: PROTOCOL_VERSION,
                info: { name: "mock", version: "1.0.0" },
                capabilities: { session: {} },
            }))
            .onRequest(methods.agent.session.new, async () => ({
                sessionId: "1#session1",
                configOptions: [],
            }))
            .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
                observedPromptMetas.push(params._meta as Record<string, unknown> | undefined);
                if (responseMode === "meta-data") {
                    await client.notify(methods.client.session.update, {
                        sessionId: params.sessionId,
                        update: {
                            sessionUpdate: "agent_message_chunk",
                            messageId: "1/1/2",
                            content: { type: "text", text: '{"answer":42}' },
                            _meta: { plurnk: { id: 2, op: "done", status: 200, data: { answer: 42 } } },
                        },
                    });
                } else if (responseMode === "fallback-parse") {
                    await client.notify(methods.client.session.update, {
                        sessionId: params.sessionId,
                        update: {
                            sessionUpdate: "agent_message_chunk",
                            messageId: "1/1/2",
                            content: { type: "text", text: '{"answer":99}' },
                        },
                    });
                } else if (responseMode === "plain") {
                    await client.notify(methods.client.session.update, {
                        sessionId: params.sessionId,
                        update: {
                            sessionUpdate: "agent_message_chunk",
                            messageId: "1/1/2",
                            content: { type: "text", text: "plain prose" },
                        },
                    });
                }
                const failed = responseMode === "failed";
                const terminalMeta = {
                    plurnk: {
                        terminal: {
                            status: failed ? 422 : 200,
                            turnCount: 1,
                            ...(failed
                                ? {
                                      problem: {
                                          type: "https://problems.plurnk.xyz/engine/rail/output-schema-invalid",
                                          title: "Output schema validation failed",
                                          status: 422,
                                          detail: "Missing required property 'answer'.",
                                      },
                                  }
                                : {}),
                        },
                    },
                };
                await client.notify(
                    methods.client.session.update,
                    failed
                        ? {
                              sessionId: params.sessionId,
                              update: {
                                  sessionUpdate: "state_update",
                                  state: "idle",
                                  stopReason: "refusal",
                                  _meta: terminalMeta,
                              },
                          }
                        : {
                              sessionId: params.sessionId,
                              update: {
                                  sessionUpdate: "state_update",
                                  state: "idle",
                                  stopReason: "end_turn",
                                  _meta: terminalMeta,
                              },
                          },
                );
                return { messageId: "m-schema" };
            });

        const acpServer = new AcpServer({ agent: schemaAgent });
        const httpServer = http.createServer(createNodeHttpHandler(acpServer));
        await new Promise<void>((r) => httpServer.listen(0, "127.0.0.1", r));
        const port = (httpServer.address() as AddressInfo).port;
        const url = `http://127.0.0.1:${String(port)}/acp`;
        const promptBaseOpts: CliCommonOptions = {
            url,
            explicitAcpUrl: true,
            host: "127.0.0.1",
            port,
            credential: new Credential({ HOME: tmpDir, XDG_STATE_HOME: tmpDir }),
            env: { HOME: tmpDir, XDG_STATE_HOME: tmpDir, PLURNK_ACP_URL: url },
            cwd: tmpDir,
            workspace: "ws1",
            sessionId: "session1",
            termSession: "session1",
            autostart: false,
            daemonTimeoutMs: 2000,
            oauthTimeoutMs: 2000,
            cancelGraceMs: 500,
            yolo: false,
            auto: false,
            bell: false,
            json: false,
            previewLines: 3,
            historyEntries: 10,
            mermaidTimeoutMs: 1000,
            color: "never",
        };

        try {
            // Direct ! refusal in runCliPrompt without network contact
            await assert.rejects(
                () => runCliPrompt("! ls", { ...promptBaseOpts, outputSchema: expectedSchema }),
                (err: { exitCode?: number }) => err.exitCode === 64,
            );
            assert.equal(observedPromptMetas.length, 0);

            // Plain text mode forwards _meta.plurnk.outputSchema and prints canonical JSON verbatim
            const plainOut = new PassThrough();
            let plainBuf = "";
            plainOut.on("data", (c) => {
                plainBuf += String(c);
            });
            const plainCode = await runCliPrompt(
                "Compute answer",
                { ...promptBaseOpts, outputSchema: expectedSchema },
                { stdout: plainOut, stderr: new PassThrough(), events: new PassThrough(), reasoning: new PassThrough() },
            );
            assert.equal(plainCode, 0);
            assert.deepEqual(JSON.parse(plainBuf), { answer: 42 });
            assert.deepEqual(
                (observedPromptMetas[0]?.plurnk as Record<string, unknown> | undefined)?.outputSchema,
                expectedSchema,
            );

            // --json mode reads _meta.plurnk.data into structuredOutput
            const jsonOut1 = new PassThrough();
            let jsonBuf1 = "";
            jsonOut1.on("data", (c) => {
                jsonBuf1 += String(c);
            });
            const jsonCode1 = await runCliPrompt(
                "Compute answer",
                { ...promptBaseOpts, json: true, outputSchema: expectedSchema },
                { stdout: jsonOut1, stderr: new PassThrough(), events: new PassThrough(), reasoning: new PassThrough() },
            );
            assert.equal(jsonCode1, 0);
            const doc1 = JSON.parse(jsonBuf1) as Record<string, unknown>;
            assert.equal(doc1.response, '{"answer":42}');
            assert.deepEqual(doc1.structuredOutput, { answer: 42 });

            // --json mode falls back to JSON.parse(response) when --output-schema settled 200
            responseMode = "fallback-parse";
            const jsonOut2 = new PassThrough();
            let jsonBuf2 = "";
            jsonOut2.on("data", (c) => {
                jsonBuf2 += String(c);
            });
            const jsonCode2 = await runCliPrompt(
                "Compute fallback",
                { ...promptBaseOpts, json: true, outputSchema: expectedSchema },
                { stdout: jsonOut2, stderr: new PassThrough(), events: new PassThrough(), reasoning: new PassThrough() },
            );
            assert.equal(jsonCode2, 0);
            const doc2 = JSON.parse(jsonBuf2) as Record<string, unknown>;
            assert.deepEqual(doc2.structuredOutput, { answer: 99 });

            // --json mode omits structuredOutput on ordinary non-schema prompt and on failed (>=400) loop
            responseMode = "plain";
            const jsonOut3 = new PassThrough();
            let jsonBuf3 = "";
            jsonOut3.on("data", (c) => {
                jsonBuf3 += String(c);
            });
            const jsonCode3 = await runCliPrompt(
                "Plain question",
                { ...promptBaseOpts, json: true },
                { stdout: jsonOut3, stderr: new PassThrough(), events: new PassThrough(), reasoning: new PassThrough() },
            );
            assert.equal(jsonCode3, 0);
            assert.equal("structuredOutput" in (JSON.parse(jsonBuf3) as Record<string, unknown>), false);

            responseMode = "failed";
            const jsonOut4 = new PassThrough();
            let jsonBuf4 = "";
            jsonOut4.on("data", (c) => {
                jsonBuf4 += String(c);
            });
            const jsonCode4 = await runCliPrompt(
                "Failing schema prompt",
                { ...promptBaseOpts, json: true, outputSchema: expectedSchema },
                { stdout: jsonOut4, stderr: new PassThrough(), events: new PassThrough(), reasoning: new PassThrough() },
            );
            assert.equal(jsonCode4, 4);
            const doc4 = JSON.parse(jsonBuf4) as Record<string, unknown>;
            assert.equal("structuredOutput" in doc4, false);
            assert.equal((doc4.problem as { status?: number })?.status, 422);
        } finally {
            await acpServer.close();
            httpServer.closeAllConnections();
            await new Promise<void>((r) => httpServer.close(() => r()));
        }

        // 4. Personas --output-schema parsing, formatting, executeFamilyCommand, runCliFamily, and completion
        const addInline = resolvePersonasFamilyCommand(
            ["add", "extractor", "--description", "Extract JSON", "--body", "Return JSON.", "--output-schema", '{"type":"object"}'],
            tmpDir,
        );
        assert.equal(addInline.actionName, "workspace.personas.add");
        assert.deepEqual(addInline.params, {
            alias: "extractor",
            description: "Extract JSON",
            body: "Return JSON.",
            outputSchema: { type: "object" },
        });

        const addServiceFile = resolvePersonasFamilyCommand(
            ["--scope", "service", "add", "extractor", "--source", "./extractor.md", "--output-schema=@answer.schema.json"],
            tmpDir,
        );
        assert.equal(addServiceFile.actionName, "service.personas.add");
        assert.deepEqual(addServiceFile.params, {
            alias: "extractor",
            source: "./extractor.md",
            outputSchema: expectedSchema,
        });

        const replaceClear = resolvePersonasFamilyCommand(
            ["replace", "extractor", "--description", "Extract JSON", "--body", "Return prose.", "--output-schema", "none"],
            tmpDir,
        );
        assert.equal(replaceClear.actionName, "workspace.personas.replace");
        assert.deepEqual(replaceClear.params, {
            alias: "extractor",
            description: "Extract JSON",
            body: "Return prose.",
        });
        assert.equal("outputSchema" in replaceClear.params, false);

        for (const badPersonaArgs of [
            ["add", "extractor", "--description", "d", "--body", "b", "--output-schema"],
            ["add", "extractor", "--description", "d", "--body", "b", "--output-schema", "none"],
            ["add", "extractor", "--description", "d", "--body", "b", "--output-schema", "not-json"],
            ["add", "extractor", "--description", "d", "--body", "b", "--output-schema", "[1]"],
            ["add", "extractor", "--description", "d", "--body", "b", "--output-schema", "@"],
            ["add", "extractor", "--description", "d", "--body", "b", "--output-schema", "@missing.json"],
            ["list", "--output-schema", '{"type":"object"}'],
        ]) {
            assert.throws(
                () => resolvePersonasFamilyCommand(badPersonaArgs, tmpDir),
                (err: { exitCode?: number }) => err.exitCode === 64,
                `expected 64 for personas ${badPersonaArgs.join(" ")}`,
            );
        }

        // runCliFamily exits 64 before daemon contact on invalid personas --output-schema
        const offlineOpts: CliCommonOptions = {
            ...promptBaseOpts,
            url: "http://127.0.0.1:1/acp",
            port: 1,
        };
        const badCliFam = await captureProcessOutput(() =>
            runCliFamily("personas", ["add", "p1", "--description", "d", "--body", "b", "--output-schema", "none"], offlineOpts),
        );
        assert.equal(badCliFam.result, 64);
        assert.match(badCliFam.stderr, /only supported on `plurnk personas replace`/u);

        // formatPersonasRows & formatFamilyRows render outputSchema indicator alongside model=/effort=
        const formattedRows = formatFamilyRows("personas", {
            definitions: [
                {
                    alias: "extractor",
                    state: "active",
                    definition: { description: "Extract JSON", body: "Return JSON.", model: "fast", effort: "low" },
                    detail: {
                        description: "Extract JSON",
                        body: "Return JSON.",
                        model: "fast",
                        effort: "low",
                        outputSchema: expectedSchema,
                    },
                    provenance: { source: "workspace" },
                },
                {
                    alias: "plain-role",
                    state: "active",
                    definition: { description: "Plain role", body: "Plain." },
                    detail: { description: "Plain role", body: "Plain." },
                },
            ],
        });
        assert.equal(
            formattedRows,
            [
                "extractor  active  Extract JSON  model=fast  effort=low  outputSchema  source=workspace",
                "plain-role  active  Plain role",
                "",
            ].join("\n"),
        );
        assert.equal(formatFamilyRows("personas", { definitions: [] }), "personas: none\n");

        // executeFamilyCommand dispatches personas add/replace/list and surfaces usage errors cleanly
        const actionCalls: Array<{ kind: string; params: Record<string, unknown> }> = [];
        const fakeClient = {
            action: async (kind: string, params: Record<string, unknown>) => {
                actionCalls.push({ kind, params });
                return {
                    definition: {
                        alias: String(params.alias ?? "extractor"),
                        state: "active",
                        definition: params,
                        detail: {
                            description: String(params.description ?? "Extract"),
                            body: String(params.body ?? "Body"),
                            ...(params.outputSchema !== undefined ? { outputSchema: params.outputSchema } : {}),
                        },
                    },
                };
            },
        } as unknown as AcpClient;
        let execOut = "";
        const execErrors: Array<Record<string, unknown>> = [];
        const execStream = new Writable({
            write(chunk, _enc, cb) {
                execOut += String(chunk);
                cb();
            },
        });
        await executeFamilyCommand(
            fakeClient,
            "personas",
            ["add", "extractor", "--description", "Extract", "--body", "Body", "--output-schema", "@answer.schema.json"],
            { workspace: "ws1" },
            tmpDir,
            { surface: "repl", stdout: execStream, onError: (p) => execErrors.push(p) },
        );
        assert.equal(execErrors.length, 0);
        assert.deepEqual(actionCalls[0]?.params.outputSchema, expectedSchema);
        assert.match(execOut, /extractor\s+active\s+Extract\s+outputSchema/u);

        await executeFamilyCommand(
            fakeClient,
            "personas",
            ["add", "extractor", "--description", "Extract", "--body", "Body", "--output-schema", "{bad"],
            { workspace: "ws1" },
            tmpDir,
            { surface: "repl", stdout: execStream, onError: (p) => execErrors.push(p) },
        );
        assert.equal(execErrors.length, 1);
        assert.equal(execErrors[0]?.type, "https://problems.plurnk.xyz/client/usage");

        // Term tab completion for /personas add|replace --output-schema (@file against cwd, flags, and none)
        const flagComp = await completeInput("/personas add extractor --out", {
            cwd: tmpDir,
            getProjectRoot: () => null,
        });
        assert.deepEqual(flagComp.suggestions.map((s) => s.value), ["--output-schema"]);

        const fileComp = await completeInput("/personas add extractor --output-schema @ans", {
            cwd: tmpDir,
            getProjectRoot: () => null,
        });
        assert.deepEqual(fileComp.suggestions.map((s) => s.value), ["answer.schema.json"]);

        const noneComp = await completeInput("/personas replace extractor --output-schema n", {
            cwd: tmpDir,
            getProjectRoot: () => null,
        });
        assert.deepEqual(noneComp.suggestions.map((s) => s.value), ["none"]);
    } finally {
        rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("{§cli-term-mode} {§cli-interactive-command-discovery} {§cli-configuration-source} {§cli-subcommands}: direct MCP server/fence expressions, streamable-http MCP flags, persona scopes/visibility, actors directory, remote Stage-2 /config, and zero-token /read + /find (#347)", async () => {
    const actionCalls: Array<{ kind: string; params: Record<string, unknown>; binding?: unknown }> = [];
    const promptCalls: Array<{ sessionId: string; blocks: unknown }> = [];
    const fakeClient = {
        action: async (kind: string, params: Record<string, unknown>, binding?: unknown) => {
            actionCalls.push({ kind, params, binding });
            if (kind === "op.exec") {
                return { results: [{ status: 200, content: `EXEC:${String(params.text ?? "")}` }] };
            }
            if (kind === "workspace.actors.list") {
                return {
                    policy: "closed",
                    actors: [{ id: "kid-1", userName: "maya", displayName: "Maya", active: true, roles: [{ value: "student" }] }],
                };
            }
            if (kind === "workspace.actors.set") {
                return { actor: params.actor };
            }
            if (kind === "workspace.actors.remove") {
                return { id: params.id, removed: true };
            }
            if (kind.endsWith(".config.list")) {
                return {
                    entries: [
                        { key: "PLURNK_SERVICE_PROPOSALS", value: "accept", origin: "workspace", secret: false },
                        { key: "OPENAI_API_KEY", value: "", configured: true, origin: "service", secret: true },
                    ],
                };
            }
            if (kind.endsWith(".config.set")) {
                return { entry: { key: params.key, secret: params.secret === true } };
            }
            if (kind.endsWith(".config.unset")) {
                return { key: params.key, removed: true };
            }
            if (kind === "entry.read") {
                return {
                    entry: {
                        channels: {
                            body: { content: `READ:${String(params.target)}` },
                            stdout: { content: `STDOUT:${String(params.target)}` },
                        },
                    },
                };
            }
            if (kind === "entry.find") {
                return {
                    items: [{ uri: "ops://session1/1/1/1", channels: ["body"], matchCount: 2 }],
                    total: 1,
                    truncated: false,
                };
            }
            if (kind === "workspace.personas.add" || kind === "workspace.personas.replace") {
                return {
                    definition: {
                        alias: params.alias,
                        state: "active",
                        definition: {
                            description: params.description ?? "Tutor",
                            visibility: params.visibility,
                            scopes: params.scopes,
                        },
                    },
                };
            }
            return { definition: { alias: params.alias ?? "api", state: "active", definition: params } };
        },
        prompt: async (sessionId: string, blocks: unknown) => {
            promptCalls.push({ sessionId, blocks });
            return { stopReason: "end_turn" };
        },
    } as unknown as AcpClient;

    let outBuf = "";
    let errBuf = "";
    const stdout = new Writable({
        write(chunk, _enc, cb) {
            outBuf += String(chunk);
            cb();
        },
    });
    const stderr = new Writable({
        write(chunk, _enc, cb) {
            errBuf += String(chunk);
            cb();
        },
    });
    const events = new Writable({
        write(_chunk, _enc, cb) {
            cb();
        },
    });
    const reasoning = new Writable({
        write(_chunk, _enc, cb) {
            cb();
        },
    });

    const { dispatchReplSubmission } = await import("./repl-input-reader.ts");
    const fakeSession = {
        sessionId: "1#session1",
        availableCommands: [],
        cursors: new Map(),
        configOptions: [
            {
                configId: "mcp:gitea",
                name: "mcp:gitea",
                type: "boolean",
                currentValue: true,
                _meta: { plurnk: { state: "active", tools: ["list_issues", "issue_write"] } },
            },
            {
                configId: "mcp:disabled_srv",
                name: "mcp:disabled_srv",
                type: "boolean",
                currentValue: false,
                _meta: { plurnk: { state: "disabled", tools: ["nope"] } },
            },
        ],
    };
    const replCtx = {
        state: {
            options: { cwd: process.cwd(), url: "http://127.0.0.1:1066/acp", env: {}, auto: false, yolo: false, json: false } as unknown as CliCommonOptions,
            streams: { stdin: process.stdin, stdout, stderr, events, reasoning },
            pendingGates: new Map(),
            currentWorkspace: "ws1",
            currentSessionName: "session1",
            currentProjectRoot: process.cwd(),
            boundWorkspaceProjectRoot: process.cwd(),
            currentLifecycle: "idle",
            currentYolo: false,
            forceReviewNextRun: false,
            stagedComposerText: "",
            activeLocalOAuthControllers: new Set(),
            activeLocalMcpOAuth: 0,
        },
        client: fakeClient,
        hasCustomEventsStream: false,
        getSession: () => fakeSession as never,
        setSession: () => {},
        bindSession: async () => fakeSession as never,
        adoptForkedSession: async () => fakeSession as never,
        emitSessionBound: () => {},
        flushReasoningNewline: () => {},
    };

    // 1. Direct MCP server call, ```mcp fence, non-mcp code fence (prompt), and `: ` literal escape
    await dispatchReplSubmission('gitea.list_issues({ owner: "plurnk" })', replCtx as never);
    assert.equal(actionCalls.at(-1)?.kind, "op.exec");
    assert.equal(actionCalls.at(-1)?.params.text, 'gitea.list_issues({ owner: "plurnk" })');

    await dispatchReplSubmission('```mcp\nawait gitea.issue_write({ id: 1 })\n```', replCtx as never);
    assert.equal(actionCalls.at(-1)?.kind, "op.exec");
    assert.equal(actionCalls.at(-1)?.params.text, "await gitea.issue_write({ id: 1 })");

    const actionsBeforePrompt = actionCalls.length;
    await dispatchReplSubmission('```ts\nconst x = gitea.list_issues({});\n```', replCtx as never);
    assert.equal(actionCalls.length, actionsBeforePrompt, "non-mcp Markdown fences must route as prompts, not op.exec");
    assert.equal(promptCalls.length, 1);

    await dispatchReplSubmission(': gitea.list_issues({ owner: "plurnk" })', replCtx as never);
    assert.equal(actionCalls.length, actionsBeforePrompt, "leading `: ` must escape direct MCP dispatch");
    assert.equal(promptCalls.length, 2);

    await dispatchReplSubmission('disabled_srv.nope({})', replCtx as never);
    assert.equal(actionCalls.length, actionsBeforePrompt, "disabled MCP servers must not trigger op.exec");
    assert.equal(promptCalls.length, 3);

    // 2. Slash /actors, /config, /read, /find, /mcp HTTP flags, /personas --scopes & --visibility
    outBuf = "";
    await dispatchReplSubmission("/actors set kid-1 --handle maya --name Maya --role student", replCtx as never);
    assert.equal(actionCalls.at(-1)?.kind, "workspace.actors.set");
    assert.match(outBuf, /kid-1\s+@maya\s+active\s+Maya\s+roles=student/u);

    outBuf = "";
    await dispatchReplSubmission("/actors list", replCtx as never);
    assert.match(outBuf, /policy: closed\nkid-1\s+@maya/u);

    outBuf = "";
    await dispatchReplSubmission("/config --scope service set --secret OPENAI_API_KEY=sk-test", replCtx as never);
    assert.equal(actionCalls.at(-1)?.kind, "service.config.set");
    assert.deepEqual(actionCalls.at(-1)?.params, { key: "OPENAI_API_KEY", value: "sk-test", secret: true });
    assert.match(outBuf, /OPENAI_API_KEY = <secret>\s+\(service\)/u);

    outBuf = "";
    await dispatchReplSubmission("/read 1/2/3#stdout", replCtx as never);
    assert.equal(actionCalls.at(-1)?.kind, "entry.read");
    assert.deepEqual(actionCalls.at(-1)?.params, { target: "log:///1/2/3", channel: "stdout" });
    assert.match(outBuf, /STDOUT:log:\/\/\/1\/2\/3/u);

    outBuf = "";
    await dispatchReplSubmission("/find ops://* error --limit 5", replCtx as never);
    assert.equal(actionCalls.at(-1)?.kind, "entry.find");
    assert.deepEqual(actionCalls.at(-1)?.params, { path: "ops://*", pattern: "error", limit: 5 });
    assert.match(outBuf, /ops:\/\/session1\/1\/1\/1\s+#body\s+matches=2/u);

    outBuf = "";
    await dispatchReplSubmission('/mcp add remote --url https://mcp.example.com --header "X-Org: ptl" --bearer sk-1 --skill triage', replCtx as never);
    assert.equal(actionCalls.at(-1)?.kind, "workspace.mcp.add");
    assert.deepEqual(actionCalls.at(-1)?.params, {
        alias: "remote",
        type: "streamable-http",
        url: "https://mcp.example.com",
        headers: { "X-Org": "ptl" },
        authorization: { type: "bearer", token: "${MCP_BEARER_TOKEN}" },
        plurnkSkills: ["triage"],
        secrets: { MCP_BEARER_TOKEN: "sk-1" },
    });

    outBuf = "";
    await dispatchReplSubmission('/personas add tutor --description "Math tutor" --body "Guide." --visibility actor --scopes ""', replCtx as never);
    assert.equal(actionCalls.at(-1)?.kind, "workspace.personas.add");
    assert.deepEqual(actionCalls.at(-1)?.params.scopes, []);
    assert.equal(actionCalls.at(-1)?.params.visibility, "actor");
    assert.match(outBuf, /tutor\s+active\s+Math tutor\s+visibility=actor\s+scopes=\[\]/u);
    assert.equal(errBuf, "");

    // 3. Tab completion across built-in VM tools, attached MCP server tools, /actors, /config, /read, /find, /mcp, /personas
    const compCtx = {
        cwd: process.cwd(),
        getProjectRoot: () => process.cwd(),
        getMcpTools: () => ({ gitea: ["list_issues", "issue_write"] }),
        getFamilyAliases: (f: string) => (f === "mcp" ? ["gitea"] : []),
    };
    const builtinComp = await completeInput("plurnk.sc", compCtx);
    assert.ok(builtinComp.suggestions.some((s) => s.value === "plurnk.schedule"));
    const mcpToolComp = await completeInput("gitea.li", compCtx);
    assert.deepEqual(mcpToolComp.suggestions.map((s) => s.value), ["gitea.list_issues"]);
    const actorsComp = await completeInput("/actors ", compCtx);
    assert.deepEqual(actorsComp.suggestions.map((s) => s.value), ["list", "set", "remove", "policy"]);
    const cfgComp = await completeInput("/config --scope ", compCtx);
    assert.deepEqual(cfgComp.suggestions.map((s) => s.value), ["session", "workspace", "service"]);
    const readComp = await completeInput("/read op", compCtx);
    assert.ok(readComp.suggestions.some((s) => s.value === "ops://"));
    const mcpHttpFlagComp = await completeInput("/mcp add remote --be", compCtx);
    assert.deepEqual(mcpHttpFlagComp.suggestions.map((s) => s.value), ["--bearer"]);
    const personaVisComp = await completeInput("/personas add tutor --visibility ", compCtx);
    assert.deepEqual(personaVisComp.suggestions.map((s) => s.value), ["workspace", "actor"]);
});
