import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";
import {
    formatFamilyResult,
    formatFamilyRows,
    formatScheduleInspect,
    parseFamilyCommand,
    tokenizeSlashArgs,
} from "@plurnk/plurnk-client-kit";
import {
    isRecord,
} from "@plurnk/plurnk-contracts";
import type { AcpClient, ScheduleActionInput, ScheduleRunResult } from "./acp-client.ts";
import { executeFamilyCommand } from "./repl-commands.ts";
import { dispatchSlashCommand, type ReplSlashCommandContext } from "./repl-slash-commands.ts";
import { completeInput } from "./term-completion.ts";

const captureStream = (): { stream: PassThrough; text: () => string } => {
    const stream = new PassThrough();
    let buf = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => {
        buf += chunk;
    });
    return { stream, text: () => buf };
};

const isClientUsageError = (err: unknown): boolean =>
    isRecord(err) && isRecord(err.problem) && err.problem.type === "https://problems.plurnk.xyz/client/usage";

test("{§cli-configuration-source} tokenizeSlashArgs and parseFamilyCommand delegate schedule grammar cleanly to @plurnk/plurnk-contracts", () => {
    assert.deepEqual(
        tokenizeSlashArgs('add daily session1 "0 9 * * 1-5" Check morning status'),
        ["add", "daily", "session1", "0 9 * * 1-5", "Check", "morning", "status"],
    );
    assert.throws(
        () => tokenizeSlashArgs("add broken --manual --step plurnk.sh '{\"text\":\"unterminated}"),
        isClientUsageError,
    );

    assert.deepEqual(parseFamilyCommand("schedule", ["show", "nightly"]).sub, "inspect");
    assert.deepEqual(
        parseFamilyCommand("schedule", [
            "add", "smoke", "--manual",
            "--step", "plurnk.edit", '{"path":"workspace:///probe.txt","text":"ok"}', "--aside", "Write probe",
            "--step", "plurnk.sh", '{"text":"echo live-ok"}',
        ]).params,
        {
            alias: "smoke",
            rule: "manual",
            run: [
                {
                    server: "plurnk",
                    tool: "edit",
                    arguments: { path: "workspace:///probe.txt", text: "ok" },
                    aside: "Write probe",
                },
                {
                    server: "plurnk",
                    tool: "sh",
                    arguments: { text: "echo live-ok" },
                },
            ],
        },
    );

    const listed = formatFamilyRows("schedule", {
        definitions: [
            {
                alias: "smoke",
                state: "active",
                origin: "workspace",
                definition: {
                    rule: "manual",
                    run: [
                        { server: "plurnk", tool: "edit", arguments: { path: "workspace:///a.txt", text: "ok" }, aside: "Seed file" },
                        { server: "plurnk", tool: "sh", arguments: { text: "echo hi" } },
                    ],
                },
                detail: {
                    kind: "run",
                    status: "open",
                    rule: "manual",
                    text: "manual trigger",
                    next: null,
                    lastFiredAt: "2026-11-23T12:00:00Z",
                    loopId: 4,
                },
            },
        ],
    });
    assert.match(listed, /smoke\s+active\s+macro\s+status=open\s+manual\s+2 steps: plurnk\.edit → plurnk\.sh/u);

    const inspectedMacro = formatScheduleInspect({
        alias: "smoke",
        state: "active",
        origin: "workspace",
        definition: {
            rule: "manual",
            run: [{ server: "plurnk", tool: "sh", arguments: { text: "echo hi" } }],
        },
        detail: { kind: "run", status: "open", rule: "manual" },
    });
    assert.match(inspectedMacro, /alias:\s+smoke[\s\S]*kind:\s+macro \(run\)/u);

    const runOut = formatFamilyResult("schedule", "workspace.schedule.run", { alias: "smoke" }, {
        alias: "smoke",
        status: "done",
        loopId: 9,
        doneAt: "2026-11-23T12:05:00Z",
        results: [
            { index: 0, server: "plurnk", tool: "sh", status: 200, uri: "exec:///sh/abc123", preview: "live-macro-ok" },
        ],
    });
    assert.match(runOut, /smoke\s+done[\s\S]*#0\s+plurnk\.sh\s+200\s+exec:\/\/\/sh\/abc123\s+— live-macro-ok/u);
});

test("{§cli-configuration-source} {§cli-interactive-command-discovery} executeFamilyCommand, dispatchSlashCommand, and completeInput handle macro runs, 409 conflicts, show/inspect, and schedule completions", async () => {
    const calls: Array<{ kind: string; params: Record<string, unknown> }> = [];
    let runMode: "ok" | "already-done" | "already-running" = "ok";

    const fakeClient = {
        action: async (kind: string, params: Record<string, unknown>) => {
            calls.push({ kind, params });
            if (kind === "workspace.schedule.list") {
                return {
                    family: "schedule",
                    definitions: [
                        {
                            alias: "smoke",
                            state: "active",
                            origin: "workspace",
                            definition: {
                                rule: "once",
                                run: [{ server: "plurnk", tool: "sh", arguments: { text: "echo hi" } }],
                            },
                            detail: { kind: "run", status: "open", rule: "once", text: "unscheduled single-shot obligation" },
                        },
                    ],
                };
            }
            if (kind === "workspace.schedule.run") {
                if (runMode === "already-done") {
                    throw Object.assign(new Error("Schedule 'smoke' is already done."), {
                        code: -32000,
                        data: {
                            type: "https://problems.plurnk.xyz/schedule/already-done",
                            title: "Schedule already done",
                            status: 409,
                            detail: "Schedule 'smoke' is already done.",
                            retryable: false,
                        },
                    });
                }
                if (runMode === "already-running") {
                    throw Object.assign(new Error("Schedule 'smoke' is already running."), {
                        code: -32000,
                        data: {
                            type: "https://problems.plurnk.xyz/schedule/already-running",
                            title: "Schedule already running",
                            status: 409,
                            detail: "Schedule 'smoke' is already running.",
                            retryable: true,
                        },
                    });
                }
                const typedRunRes: ScheduleRunResult = {
                    alias: "smoke",
                    status: "done",
                    loopId: 5,
                    doneAt: "2026-11-23T13:00:00Z",
                    results: [
                        { index: 0, server: "plurnk", tool: "sh", status: 200, uri: "exec:///sh/1", preview: "hi" },
                    ],
                };
                return typedRunRes;
            }
            return { alias: params.alias, status: params.status ?? "open" };
        },
    } as unknown as AcpClient;

    const _promptDef: ScheduleActionInput = { alias: "a", target: "session://s", prompt: "hi", persona: "rev" };
    const _scriptDef: ScheduleActionInput = { alias: "b", rule: "manual", run: [{ server: "plurnk", tool: "sh", arguments: { text: "true" } }] };
    assert.ok(_promptDef.alias && _scriptDef.alias);

    const out1 = captureStream();
    const errs1: Array<Record<string, unknown>> = [];
    await executeFamilyCommand(fakeClient, "schedule", ["show", "smoke"], { workspace: "alpha" }, "/tmp", {
        surface: "cli",
        stdout: out1.stream,
        onError: (p) => errs1.push(p),
    });
    assert.equal(errs1.length, 0);
    assert.match(out1.text(), /alias:\s+smoke[\s\S]*#0\s+plurnk\.sh/u);

    const outMissing = captureStream();
    const errsMissing: Array<Record<string, unknown>> = [];
    await executeFamilyCommand(fakeClient, "schedule", ["inspect", "missing"], { workspace: "alpha" }, "/tmp", {
        surface: "cli",
        stdout: outMissing.stream,
        onError: (p) => errsMissing.push(p),
    });
    assert.equal(errsMissing[0]?.status, 404);

    const outRun = captureStream();
    const errsRun: Array<Record<string, unknown>> = [];
    await executeFamilyCommand(fakeClient, "schedule", ["run", "smoke"], { workspace: "alpha" }, "/tmp", {
        surface: "repl",
        stdout: outRun.stream,
        onError: (p) => errsRun.push(p),
    });
    assert.equal(errsRun.length, 0);
    assert.match(outRun.text(), /smoke\s+done[\s\S]*#0\s+plurnk\.sh\s+200\s+exec:\/\/\/sh\/1\s+— hi/u);

    runMode = "already-done";
    const errsDone: Array<Record<string, unknown>> = [];
    await executeFamilyCommand(fakeClient, "schedule", ["run", "smoke"], { workspace: "alpha" }, "/tmp", {
        surface: "repl",
        stdout: captureStream().stream,
        onError: (p) => errsDone.push(p),
    });
    assert.equal(errsDone[0]?.status, 409);
    assert.equal(errsDone[0]?.retryable, false);
    assert.equal(
        errsDone[0]?.recovery,
        'Reopen \'smoke\' or set its rule to "manual" to run it again.',
    );

    const errsDoneCli: Array<Record<string, unknown>> = [];
    await executeFamilyCommand(fakeClient, "schedule", ["run", "smoke"], { workspace: "alpha" }, "/tmp", {
        surface: "cli",
        stdout: captureStream().stream,
        onError: (p) => errsDoneCli.push(p),
    });
    assert.equal(errsDoneCli[0]?.recovery, errsDone[0]?.recovery);
    assert.equal(errsDoneCli[0]?.retryable, false);

    runMode = "already-running";
    const errsRunning: Array<Record<string, unknown>> = [];
    await executeFamilyCommand(fakeClient, "schedule", ["run", "smoke"], { workspace: "alpha" }, "/tmp", {
        surface: "cli",
        stdout: captureStream().stream,
        onError: (p) => errsRunning.push(p),
    });
    assert.equal(errsRunning[0]?.status, 409);
    assert.equal(errsRunning[0]?.retryable, true);
    assert.match(String(errsRunning[0]?.detail), /already running/u);

    const errsCliUsage: Array<Record<string, unknown>> = [];
    await executeFamilyCommand(fakeClient, "schedule", ["run"], { workspace: "alpha" }, "/tmp", {
        surface: "cli",
        stdout: captureStream().stream,
        onError: (p) => errsCliUsage.push(p),
    });
    assert.equal(errsCliUsage[0]?.detail, "usage: plurnk schedule run <alias>");

    const slashOut = captureStream();
    const slashErr = captureStream();
    const slashCtx = {
        client: fakeClient,
        options: { cwd: "/tmp", oauthTimeoutMs: 5000 } as ReplSlashCommandContext["options"],
        streams: {
            stdin: new PassThrough(),
            stdout: slashOut.stream,
            stderr: slashErr.stream,
            events: new PassThrough(),
            reasoning: new PassThrough(),
        },
        hasCustomEventsStream: false,
        pendingGates: new Map(),
        getSession: () => ({ sessionId: "1#session1", configOptions: [] }) as unknown as ReturnType<ReplSlashCommandContext["getSession"]>,
        setSession: () => undefined,
        getWorkspace: () => "alpha",
        setWorkspace: () => undefined,
        getSessionName: () => "session1",
        getProjectRoot: () => "/tmp",
        getLifecycle: () => "idle",
        getYolo: () => false,
        setYolo: () => undefined,
        clearForceReviewNextRun: () => undefined,
        getStagedComposerText: () => "",
        setStagedComposerText: () => undefined,
        beginLocalOAuth: () => ({ signal: new AbortController().signal, finish: () => undefined }),
        bindSession: async () => {
            throw new Error("unused");
        },
        adoptForkedSession: async () => {
            throw new Error("unused");
        },
        emitSessionBound: () => undefined,
        dispatchLine: async () => "continue" as const,
    } satisfies ReplSlashCommandContext;

    await dispatchSlashCommand(
        `/schedule add probe --manual --step plurnk.sh '{"text":"echo ok"}' --aside "Probe run"`,
        slashCtx,
    );
    assert.equal(slashErr.text(), "");
    const addCall = calls.find((c) => c.kind === "workspace.schedule.add");
    assert.deepEqual(addCall?.params, {
        alias: "probe",
        rule: "manual",
        run: [{ server: "plurnk", tool: "sh", arguments: { text: "echo ok" }, aside: "Probe run" }],
    });

    const compCtx = {
        cwd: "/tmp",
        getProjectRoot: () => "/tmp",
        getFamilyAliases: (f: string) => (f === "schedule" ? ["smoke", "standup"] : []),
    };
    const subComp = await completeInput("/schedule sh", compCtx);
    assert.deepEqual(subComp.suggestions.map((s) => s.value), ["show"]);
    const inspectComp = await completeInput("/schedule inspect s", compCtx);
    assert.deepEqual(inspectComp.suggestions.map((s) => s.value), ["smoke", "standup"]);
    const showComp = await completeInput("/schedule show sm", compCtx);
    assert.deepEqual(showComp.suggestions.map((s) => s.value), ["smoke"]);
    const replaceAliasComp = await completeInput("/schedule replace st", compCtx);
    assert.deepEqual(replaceAliasComp.suggestions.map((s) => s.value), ["standup"]);
    const flagComp = await completeInput("/schedule add smoke --st", compCtx);
    assert.deepEqual(flagComp.suggestions.map((s) => s.value), ["--sticky", "--step"]);
});
