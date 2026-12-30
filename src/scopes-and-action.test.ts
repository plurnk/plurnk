// Coverage for `--scopes` / `PLURNK_CLIENT_SCOPES` session capability attenuation,
// `action.yml` portable composite CI action, `devcontainer/plurnk`, and README AOE positioning (#157)
// ({§cli-invocation}, {§cli-workspaces-and-sessions}, {§cli-problems-and-notices}).

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createNodeHttpHandler } from "@agentclientprotocol/sdk/experimental/node";
import { AcpServer } from "@agentclientprotocol/sdk/experimental/server";
import {
    agent as createAcpAgent,
    methods,
    PROTOCOL_VERSION,
    RequestError,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { assertValidClientScopes } from "./cli-connection.ts";
import { extractActionProblem } from "./cli-errors.ts";
import { assembleCliCommonOptions, parseScopesInput } from "./cli-options.ts";
import { runCliPrompt } from "./cli-runner.ts";
import Credential from "./credential.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("{§cli-invocation}: parseScopesInput and assembleCliCommonOptions distinguish unset, empty zero-I/O ceiling, valid CSV tokens, and malformed scopes (#157)", () => {
    const tmp = mkdtempSync(join(tmpdir(), "plurnk-scopes-opts-"));
    try {
        const baseEnv = {
            HOME: tmp,
            XDG_CONFIG_HOME: join(tmp, "config"),
            XDG_STATE_HOME: join(tmp, "state"),
        };

        // Unset -> scopes omitted
        const unset = assembleCliCommonOptions({}, baseEnv, tmp);
        assert.equal(unset.scopes, undefined);

        // Explicit empty string via --scopes="" or PLURNK_CLIENT_SCOPES="" -> [] zero-I/O ceiling
        assert.deepEqual(parseScopesInput(""), []);
        assert.deepEqual(parseScopesInput("   "), []);
        const emptyFlag = assembleCliCommonOptions({ scopes: "" }, baseEnv, tmp);
        assert.deepEqual(emptyFlag.scopes, []);
        const emptyEnv = assembleCliCommonOptions({}, { ...baseEnv, PLURNK_CLIENT_SCOPES: "" }, tmp);
        assert.deepEqual(emptyEnv.scopes, []);

        // Comma-separated tokens deduplicate and flag overrides PLURNK_CLIENT_SCOPES
        const csv = assembleCliCommonOptions(
            { scopes: "files:read, net:read, mcp:github:list_issues, files:read" },
            { ...baseEnv, PLURNK_CLIENT_SCOPES: "files:write" },
            tmp,
        );
        assert.deepEqual(csv.scopes, ["files:read", "net:read", "mcp:github:list_issues"]);

        // Malformed CSV framing fails in parseScopesInput; malformed capability namespaces fail in assertValidClientScopes (exit 64)
        for (const bad of [
            "files:admin",
            "files:read,",
            ",files:read",
            "files:read,,net:read",
            "files:read net:read",
            "exec:ruby",
            "mcp:plurnk",
            "net:admin",
        ]) {
            assert.throws(
                () => assertValidClientScopes(parseScopesInput(bad)),
                (err: unknown) => {
                    assert.equal((err as { exitCode?: number }).exitCode, 64);
                    assert.equal(
                        (err as { problem?: { type?: string } }).problem?.type,
                        "https://problems.plurnk.xyz/client/usage",
                    );
                    return true;
                },
                `expected scope validation(${JSON.stringify(bad)}) to fail with exit 64`,
            );
        }
    } finally {
        rmSync(tmp, { recursive: true, force: true });
    }
});

test("{§cli-invocation} {§cli-workspaces-and-sessions} {§cli-problems-and-notices}: --scopes attenuates session/new and fails closed before prompt dispatch on invalid or wider scope requests (#157)", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "plurnk-scopes-rpc-"));
    const observedNewMetas: Array<Record<string, unknown>> = [];
    const observedPrompts: string[] = [];

    const agentApp = createAcpAgent({ name: "scopes-mock" })
        .onRequest(methods.agent.initialize, async () => ({
            protocolVersion: PROTOCOL_VERSION,
            info: { name: "@plurnk/plurnk-service", version: "14.1.0" },
            capabilities: { session: { prompt: {}, resume: {} } },
        }))
        .onRequest(methods.agent.session.new, async ({ params }) => {
            const plurnk = ((params._meta as { plurnk?: Record<string, unknown> } | undefined)?.plurnk ?? {});
            observedNewMetas.push(plurnk);
            const scopes = plurnk.scopes;
            if (Array.isArray(scopes) && scopes.includes("unknown_scope")) {
                const problem = {
                    type: "https://problems.plurnk.xyz/acp/capability-scope-invalid",
                    title: "Invalid capability scope",
                    status: 400,
                    detail: "Invalid _meta.plurnk.scopes: unknown_scope.",
                    retryable: false,
                };
                throw new RequestError(-32602, problem.detail, { ...problem, problem });
            }
            if (Array.isArray(scopes) && scopes.includes("files:write") && plurnk.session === "readonly-session") {
                const problem = {
                    type: "https://problems.plurnk.xyz/acp/insufficient-scope",
                    title: "Insufficient scope",
                    status: 403,
                    detail: "Requested _meta.plurnk.scopes cannot widen session 'readonly-session' beyond its current capability scope.",
                    requiredScopes: ["acp:1"],
                    retryable: false,
                };
                throw new RequestError(-32000, problem.detail, { ...problem, problem });
            }
            return {
                sessionId: "1#session1",
                configOptions: [],
            };
        })
        .onRequest(
            "_plurnk/action",
            (raw) => raw as { kind: string },
            async () => ({ sessions: [] }),
        )
        .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
            const text = params.prompt
                .map((b) => ("text" in b && typeof b.text === "string" ? b.text : ""))
                .join("\n");
            observedPrompts.push(text);
            await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                    sessionUpdate: "agent_message_chunk",
                    messageId: "m-1",
                    content: { type: "text", text: "ok" },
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
    const server = http.createServer(createNodeHttpHandler(acpServer));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");

    try {
        const acpUrl = `http://127.0.0.1:${String(addr.port)}/acp`;
        const baseEnv = {
            HOME: tmp,
            XDG_CONFIG_HOME: join(tmp, "config"),
            XDG_STATE_HOME: join(tmp, "state"),
            PLURNK_ACP_URL: acpUrl,
        };
        const makeStreams = () => ({
            stdin: new PassThrough(),
            stdout: new PassThrough(),
            stderr: new PassThrough(),
            events: new PassThrough(),
            reasoning: new PassThrough(),
        });

        // 1. Hermetic zero-I/O ceiling (--scopes="")
        const zeroOpts = assembleCliCommonOptions({ scopes: "" }, baseEnv, tmp);
        const zeroCode = await runCliPrompt("Summarize logs", { ...zeroOpts, credential: new Credential(baseEnv) }, makeStreams());
        assert.equal(zeroCode, 0);
        assert.deepEqual(observedNewMetas[0]?.scopes, []);
        assert.equal(observedNewMetas[0]?.attenuate, true);
        assert.equal(observedPrompts.length, 1);

        // 2. Read-only inspection ceiling (--scopes="files:read")
        const readOpts = assembleCliCommonOptions({ scopes: "files:read" }, baseEnv, tmp);
        const readCode = await runCliPrompt("Inspect repo", { ...readOpts, credential: new Credential(baseEnv) }, makeStreams());
        assert.equal(readCode, 0);
        assert.deepEqual(observedNewMetas[1]?.scopes, ["files:read"]);
        assert.equal(observedNewMetas[1]?.attenuate, true);
        assert.equal(observedPrompts.length, 2);

        // 3. Unknown scope rejected by daemon fails closed BEFORE prompt dispatch
        const invalidOpts = assembleCliCommonOptions({ scopes: "unknown_scope" }, baseEnv, tmp);
        await assert.rejects(
            () => runCliPrompt("Must not dispatch", { ...invalidOpts, credential: new Credential(baseEnv) }, makeStreams()),
            (err: unknown) => {
                const prob = extractActionProblem(err);
                assert.equal(prob?.status, 400);
                assert.equal(prob?.type, "https://problems.plurnk.xyz/acp/capability-scope-invalid");
                return true;
            },
        );
        assert.equal(observedPrompts.length, 2, "prompt must not dispatch when scope validation fails");

        // 4. Widening scope rejected by daemon fails closed BEFORE prompt dispatch
        const widenOpts = assembleCliCommonOptions(
            { session: "readonly-session", scopes: "files:write" },
            baseEnv,
            tmp,
        );
        await assert.rejects(
            () => runCliPrompt("Must not widen", { ...widenOpts, credential: new Credential(baseEnv) }, makeStreams()),
            (err: unknown) => {
                const prob = extractActionProblem(err);
                assert.equal(prob?.status, 403);
                assert.equal(prob?.type, "https://problems.plurnk.xyz/acp/insufficient-scope");
                return true;
            },
        );
        assert.equal(observedPrompts.length, 2, "prompt must not dispatch when scope attenuation is refused");
    } finally {
        rmSync(tmp, { recursive: true, force: true });
        await acpServer.close();
        server.closeAllConnections();
        await new Promise<void>((r) => server.close(() => r()));
    }
});

test("{§cli-invocation}: README positioning, devcontainer-feature.json, and action.yml composite steps validate and isolate daemon secrets (#157)", () => {
    const readme = readFileSync(join(repoRoot, "README.md"), "utf8");
    assert.doesNotMatch(readme, /SQLite of/iu);
    assert.match(readme, /agentic operating environment/iu);
    assert.match(readme, /ghcr\.io\/plurnk\/devcontainer-features\/plurnk:14/u);
    assert.match(readme, /uses:\s*plurnk\/plurnk@v14/u);

    const pkgJson = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as { version: string };
    const featureJson = JSON.parse(
        readFileSync(join(repoRoot, "devcontainer", "plurnk", "devcontainer-feature.json"), "utf8"),
    ) as Record<string, unknown>;
    assert.equal(featureJson.id, "plurnk");
    assert.equal(
        featureJson.version,
        pkgJson.version,
        "devcontainer-feature.json version must match package.json version",
    );

    const actionYml = readFileSync(join(repoRoot, "action.yml"), "utf8");
    assert.match(actionYml, /using:\s*"composite"/u);
    // Extract every `run: |` indented block and assert zero direct `${{` template interpolation (script-injection hygiene) + valid POSIX `sh -n`.
    const runBlocks: string[] = [];
    const lines = actionYml.split("\n");
    for (let i = 0; i < lines.length; i += 1) {
        const match = /^(\s*)run:\s*\|\s*$/u.exec(lines[i] ?? "");
        if (match === null) continue;
        const baseIndent = match[1]!.length;
        const blockLines: string[] = [];
        for (let j = i + 1; j < lines.length; j += 1) {
            const line = lines[j] ?? "";
            if (line.trim().length === 0) {
                blockLines.push("");
                continue;
            }
            const indent = /^(\s*)/u.exec(line)?.[1]?.length ?? 0;
            if (indent <= baseIndent) break;
            blockLines.push(line.slice(baseIndent + 2));
            i = j;
        }
        runBlocks.push(blockLines.join("\n"));
    }
    assert.equal(runBlocks.length, 3, "expected install, configure, and run steps in action.yml");
    for (const script of runBlocks) {
        assert.doesNotMatch(script, /\$\{\{/u, "composite run scripts must read inputs exclusively from env");
        const syntax = spawnSync("sh", ["-n"], { input: script, encoding: "utf8" });
        assert.equal(syntax.status, 0, `sh -n failed: ${syntax.stderr}`);
    }

    // Execute the configure and run scripts against a stub `plurnk` executable to prove secret isolation, scopes mapping, and share-on-failure.
    const tmp = mkdtempSync(join(tmpdir(), "plurnk-action-exec-"));
    try {
        const binDir = join(tmp, "bin");
        const logFile = join(tmp, "calls.jsonl");
        const githubOutput = join(tmp, "github_output");
        spawnSync("mkdir", ["-p", binDir]);
        writeFileSync(githubOutput, "", "utf8");
        const stubPlurnk = join(binDir, "plurnk");
        writeFileSync(
            stubPlurnk,
            `#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
let stdin = "";
if (args[0] === "config" && args.includes("set")) {
    stdin = readFileSync(0, "utf8");
}
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ args, stdin }) + "\\n");
if (args[0] === "share") {
    if (process.env.STUB_SHARE_FAIL === "1") {
        process.stderr.write("share failed: daemon offline\\n");
        process.exit(1);
    }
    process.stdout.write(args[1] + "\\n");
    process.exit(0);
}
if (args.includes("FAIL_ME")) {
    process.stdout.write("check failed\\n");
    process.exit(4);
}
process.stdout.write("all good\\n");
process.exit(0);
`,
            "utf8",
        );
        chmodSync(stubPlurnk, 0o755);

        const configureRes = spawnSync("sh", ["-c", runBlocks[1]!], {
            encoding: "utf8",
            env: {
                ...process.env,
                PLURNK_BIN_DIR: binDir,
                PLURNK_ACTION_PROVIDER_ENV: "# comment\nDEEPSEEK_API_KEY=sk-secret-value\nPLURNK_MODEL=deepseek/deepseek-chat\n",
            },
        });
        assert.equal(configureRes.status, 0, configureRes.stderr);

        const runFailRes = spawnSync("sh", ["-c", runBlocks[2]!], {
            encoding: "utf8",
            env: {
                ...process.env,
                PLURNK_BIN_DIR: binDir,
                GITHUB_OUTPUT: githubOutput,
                PLURNK_ACTION_PROMPT: "FAIL_ME",
                PLURNK_ACTION_SCOPES: "none",
                PLURNK_ACTION_WORKDIR: tmp,
                PLURNK_ACTION_SHARE_ON_FAILURE: join(tmp, "share-artifact"),
            },
        });
        assert.equal(runFailRes.status, 4);

        const calls = readFileSync(logFile, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as { args: string[]; stdin: string });
        assert.deepEqual(calls, [
            { args: ["config", "--scope", "service", "set", "DEEPSEEK_API_KEY"], stdin: "sk-secret-value" },
            { args: ["config", "--scope", "service", "set", "PLURNK_MODEL"], stdin: "deepseek/deepseek-chat" },
            { args: ["--auto", "--scopes", "", "FAIL_ME"], stdin: "" },
            { args: ["share", join(tmp, "share-artifact"), "--format", "digest-tar"], stdin: "" },
        ]);

        // Explicit workspace input forwards --workspace to both prompt and share-on-failure (#384)
        writeFileSync(logFile, "", "utf8");
        const wsFailRes = spawnSync("sh", ["-c", runBlocks[2]!], {
            encoding: "utf8",
            env: {
                ...process.env,
                PLURNK_BIN_DIR: binDir,
                GITHUB_OUTPUT: githubOutput,
                PLURNK_ACTION_PROMPT: "FAIL_ME",
                PLURNK_ACTION_WORKSPACE: "ci-ws",
                PLURNK_ACTION_SCOPES: "files:read",
                PLURNK_ACTION_WORKDIR: tmp,
                PLURNK_ACTION_SHARE_ON_FAILURE: join(tmp, "ws-share-artifact"),
            },
        });
        assert.equal(wsFailRes.status, 4);
        const wsCalls = readFileSync(logFile, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as { args: string[]; stdin: string });
        assert.deepEqual(wsCalls, [
            { args: ["--auto", "--workspace", "ci-ws", "--scopes", "files:read", "FAIL_ME"], stdin: "" },
            {
                args: ["share", join(tmp, "ws-share-artifact"), "--format", "digest-tar", "--workspace", "ci-ws"],
                stdin: "",
            },
        ]);

        const outputText = readFileSync(githubOutput, "utf8");
        assert.match(outputText, /^exit-code=4$/mu);
        assert.match(outputText, new RegExp(`^share-path=${join(tmp, "share-artifact").replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}$`, "mu"));
        assert.match(outputText, /check failed/u);

        // Non-zero share-on-failure surfaces stderr and emits ::warning:: without masking prompt exit code
        const warnFailRes = spawnSync("sh", ["-c", runBlocks[2]!], {
            encoding: "utf8",
            env: {
                ...process.env,
                PLURNK_BIN_DIR: binDir,
                GITHUB_OUTPUT: githubOutput,
                PLURNK_ACTION_PROMPT: "FAIL_ME",
                PLURNK_ACTION_SCOPES: "none",
                PLURNK_ACTION_WORKDIR: tmp,
                PLURNK_ACTION_SHARE_ON_FAILURE: join(tmp, "share-broken"),
                STUB_SHARE_FAIL: "1",
            },
        });
        assert.equal(warnFailRes.status, 4);
        assert.match(warnFailRes.stderr, /share failed: daemon offline/u);
        assert.match(warnFailRes.stdout, /::warning::plurnk share .* exited with status 1/u);
    } finally {
        rmSync(tmp, { recursive: true, force: true });
    }
});
