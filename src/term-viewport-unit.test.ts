// Unit coverage for Term viewport input caches, gate auto-routing, external editor handoff,
// history replay, and non-surface/surface event projection ({§cli-term-mode}, {§cli-model-selection},
// {§cli-inline-review}, {§cli-rendering}, {§cli-sessions-topology}).

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
    RequestError,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { SelectList, type Terminal } from "@earendil-works/pi-tui";
import type { CliCommonOptions } from "./cli-connection.ts";
import Credential from "./credential.ts";
import { SessionPresenter } from "./session-presenter.ts";
import { makeAutocompleteProvider } from "./term-completion.ts";
import TermSurface, { renderModelReply } from "./term-surface.ts";
import {
    attachViewportOutputListeners,
    extractUpdateText,
    renderHistoryItemsToSurface,
} from "./term-viewport-events.ts";
import {
    applyAvailableCommandsToCache,
    applyConfigOptionsToCache,
    attachViewportSurfaceInput,
    cancelViewportRun,
    editInExternalEditor,
    flattenSelectOptionValues,
    routeAndSendLine,
    type TermViewportState,
} from "./term-viewport-input.ts";
import { runTermViewport } from "./term-viewport.ts";

class StubTerminal implements Terminal {
    columns = 80;
    rows = 24;
    kittyProtocolActive = false;
    onInput?: (data: string) => void;
    readonly writes: string[] = [];

    start(onInput: (data: string) => void): void {
        this.onInput = onInput;
    }
    stop(): void {}
    async drainInput(): Promise<void> {}
    write(data: string): void {
        this.writes.push(data);
    }
    moveBy(): void {}
    hideCursor(): void {}
    showCursor(): void {}
    clearLine(): void {}
    clearFromCursor(): void {}
    clearScreen(): void {}
    setTitle(): void {}
    setProgress(): void {}
    setProgramStatus(): void {}
}

test("{§cli-term-mode} {§cli-model-selection} {§cli-inline-review}: term-viewport-input caches, gate routing, editor handoff, and surface keybindings", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "plurnk-vp-unit-"));
    try {
        const importPath = join(tmpDir, "snippet.md");
        writeFileSync(importPath, "imported snippet", "utf8");
        const fakeEditor = join(tmpDir, "ed.mjs");
        writeFileSync(
            fakeEditor,
            `import { writeFileSync } from "node:fs"; writeFileSync(process.argv[2], "from editor\\n");\n`,
            "utf8",
        );

        assert.equal(
            editInExternalEditor("seed", { VISUAL: `${process.execPath} ${fakeEditor}` }),
            "from editor\n",
        );
        assert.equal(editInExternalEditor("seed", { VISUAL: `${process.execPath} -e "process.exit(2)"` }), null);

        assert.deepEqual(
            flattenSelectOptionValues([
                { value: "a" },
                { options: [{ value: "b" }, { value: "c" }] },
            ]),
            ["a", "b", "c"],
        );

        const term = new StubTerminal();
        const surface = new TermSurface(term);
        surface.start();
        const replStdin = new PassThrough();
        const stdinSent: string[] = [];
        replStdin.on("data", (c) => stdinSent.push(String(c)));

        const presenter = new SessionPresenter({ workspaceName: "ws1", sessionName: "s1", model: "fast" });
        const state: TermViewportState = {
            options: {
                cwd: tmpDir,
                env: { VISUAL: `${process.execPath} ${fakeEditor}` },
                previewLines: 3,
                mermaidTimeoutMs: 1000,
            } as unknown as CliCommonOptions,
            replStdin,
            termOut: new PassThrough(),
            termErr: new PassThrough(),
            surface,
            review: null,
            attend: () => {},
            presenter,
            initialPromptPrinted: true,
            initialWorkspaceConsumed: true,
            boundProjectRoot: tmpDir,
            cachedModels: [],
            cachedEfforts: [],
            cachedPersonas: [],
            cachedSessions: [],
            cachedWorkspaces: [],
            cachedSkills: [],
            cachedAvailableCommands: [],
            currentPersona: null,
            currentMode: null,
            providerModelsFetcher: null,
            modelSearchFetcher: null,
            modelEffortsFetcher: null,
            cachedFamilyAliases: new Map(),
            currentTurns: 0,
            cancelArmed: false,
            activeLocalOAuth: false,
            focusedGateIds: ["11223344"],
            suppressedStdoutQueue: [],
            localSubmittedPrompts: [],
            updateSurfaceStatus: () => {},
            ensureSurfaceStarted: () => {},
            retireLiveReasoning: () => {},
            renderToolCallToSurface: () => {},
        };

        applyAvailableCommandsToCache(state, [
            { type: "skill", name: "audit", description: "" },
            { type: "skill", name: "audit", description: "dup" },
            { type: "command", name: "ops:deploy", description: "" },
            { type: "command", name: "ops:deploy", description: "dup" },
        ]);
        assert.equal(state.cachedSkills.length, 1);
        assert.equal(state.cachedSkills[0]?.description, "skill");
        assert.equal(state.cachedAvailableCommands.length, 1);
        assert.equal(state.cachedAvailableCommands[0]?.description, "command");

        applyConfigOptionsToCache(state, [
            { configId: "model", currentValue: "pro", options: [{ value: "pro" }, { value: "none" }] },
            { configId: "thought_level", currentValue: "high", options: [{ value: "low" }, { value: "high" }] },
            { configId: "persona", currentValue: "coder", options: [{ value: "none" }, { value: "coder" }] },
            { configId: "child", currentValue: "fast" },
            { configId: "mode", currentValue: "accept" },
            { configId: "mcp:gitea", currentValue: "true" },
        ]);
        assert.equal(presenter.model, "pro");
        assert.equal(presenter.effort, "high");
        assert.equal(state.currentPersona, "coder");
        assert.equal(presenter.childModel, "fast");
        assert.equal(state.currentMode, "accept");
        assert.deepEqual(state.cachedFamilyAliases.get("mcp"), ["gitea"]);

        // Focused gate auto-routing (single-line and multiline)
        routeAndSendLine(state, "/approve");
        routeAndSendLine(state, "/edit patched\nline2");
        routeAndSendLine(state, "/ops:deploy");
        assert.equal(stdinSent[0], "/approve @11223344\n");
        assert.equal(stdinSent[1], "\x1b[200~/edit @11223344 patched\nline2\x1b[201~\n");
        assert.equal(stdinSent[2], "/ops:deploy\n");
        stdinSent.length = 0;

        cancelViewportRun(state);
        assert.equal(state.cancelArmed, true);
        assert.equal(stdinSent[0], "/stop\n");
        stdinSent.length = 0;

        const detach = attachViewportSurfaceInput(state);
        // Ctrl+C while cancelArmed -> /quit
        term.onInput?.("\x03");
        assert.equal(stdinSent.at(-1), "/quit\n");
        stdinSent.length = 0;

        // Escape clears non-empty draft when idle and no gates
        state.focusedGateIds.length = 0;
        presenter.lifecycle = "idle";
        surface.setInput("draft text");
        term.onInput?.("\x1b");
        assert.equal(surface.editor.getText(), "");

        // Alt+m sends /models, Ctrl+D on empty composer sends /quit
        term.onInput?.("\x1bm");
        assert.equal(stdinSent.at(-1), "/models\n");
        term.onInput?.("\x04");
        assert.equal(stdinSent.at(-1), "/quit\n");
        stdinSent.length = 0;

        // Editor onSubmit: /import (missing, valid, missing file error) & /editor
        surface.editor.onSubmit?.("/import");
        assert.equal(stdinSent.at(-1), "/import\n");
        surface.editor.onSubmit?.("/import snippet.md");
        assert.equal(surface.editor.getText(), "imported snippet");
        surface.editor.onSubmit?.("/import does-not-exist.md");

        detach?.();
        surface.stop();
    } finally {
        rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("{§cli-rendering} {§cli-sessions-topology} {§cli-term-mode}: term-viewport-events projects history items, loop_replay, connection_lost, messages, notices, and non-surface viewport mode", async () => {
    assert.equal(
        extractUpdateText([{ type: "text", text: "run " }, { type: "skill", name: "lint" }]),
        "run $lint",
    );

    const term = new StubTerminal();
    const surface = new TermSurface(term);
    surface.start();
    const presenter = new SessionPresenter({ workspaceName: "ws1", sessionName: "s1", model: "none" });
    const replStdout = new PassThrough();
    const replStderr = new PassThrough();
    const replEvents = new PassThrough();
    const replReasoning = new PassThrough();
    const renderedTools: string[] = [];

    const state: TermViewportState = {
        options: {
            cwd: "/tmp",
            env: {},
            previewLines: 3,
            mermaidTimeoutMs: 1000,
        } as unknown as CliCommonOptions,
        replStdin: new PassThrough(),
        termOut: new PassThrough(),
        termErr: new PassThrough(),
        surface,
        review: null,
        attend: () => {},
        presenter,
        initialPromptPrinted: false,
        initialWorkspaceConsumed: false,
        boundProjectRoot: "/tmp",
        cachedModels: [],
        cachedEfforts: [],
        cachedPersonas: [],
        cachedSessions: [],
        cachedWorkspaces: [],
        cachedSkills: [],
        cachedAvailableCommands: [],
        currentPersona: null,
        currentMode: null,
        providerModelsFetcher: null,
        modelSearchFetcher: null,
        modelEffortsFetcher: null,
        cachedFamilyAliases: new Map(),
        currentTurns: 0,
        cancelArmed: false,
        activeLocalOAuth: false,
        focusedGateIds: [],
        suppressedStdoutQueue: [],
        localSubmittedPrompts: [],
        updateSurfaceStatus: () => {},
        ensureSurfaceStarted: () => {
            state.initialPromptPrinted = true;
        },
        retireLiveReasoning: () => {},
        renderToolCallToSurface: (f) => {
            renderedTools.push(f.toolCallId);
        },
    };

    renderHistoryItemsToSurface(
        state,
        [
            {
                kind: "user_message",
                text: "worker report",
                meta: { plurnk: { source: "session://helper" } },
            },
            {
                kind: "user_message",
                text: "operator prompt",
                meta: {},
            },
            {
                kind: "tool_call",
                toolCallId: "1/1/1",
                name: "read",
                title: "read (README.md)",
                status: "completed",
            },
            {
                kind: "agent_message",
                text: "Historical answer",
                meta: { plurnk: { op: "done", status: 200, loopSeq: 2, turnSeq: 3 } },
            },
        ],
        true,
    );
    assert.deepEqual(renderedTools, ["1/1/1"]);
    assert.equal(presenter.loopSeq, 2);
    assert.equal(presenter.turns, 3);

    attachViewportOutputListeners(
        state,
        { replStdout, replStderr, replEvents, replReasoning },
        { handleChunk: () => {} },
    );

    replStdout.write("workspace: ws1\n");
    replStdout.write("yolo: on\n");
    assert.equal(presenter.yolo, true);

    replStderr.write(
        `${JSON.stringify({
            type: "https://problems.plurnk.xyz/client/prompt-failed",
            title: "Prompt failed",
            detail: "Rate limited",
        })}\nplain stderr line\n`,
    );
    assert.equal(presenter.lifecycle, "failed");

    // Non-/client/ interactive command ProblemDetails (e.g. /schedule) render detail + recovery cleanly,
    // while stream SessionUpdate notices and mirrored loop-termination termMeta.problem records are not duplicated.
    replStderr.write(
        `${JSON.stringify({
            type: "https://problems.plurnk.xyz/schedule/not-found",
            title: "Schedule not found",
            status: 404,
            detail: "Schedule 'missing' not found.",
        })}\n${JSON.stringify({
            type: "https://problems.plurnk.xyz/schedule/already-done",
            title: "Schedule already done",
            status: 409,
            detail: "Schedule 'done-job' is already done.",
            recovery: 'Reopen \'done-job\' or set its rule to "manual" to run it again.',
        })}\n${JSON.stringify({
            sessionUpdate: "notice",
            severity: "error",
            title: "engine:turn",
            description: "Stream notice only on events",
        })}\n`,
    );

    const emitEvent = (payload: Record<string, unknown>) => {
        replEvents.write(`${JSON.stringify(payload)}\n`);
    };
    const termProb = {
        type: "https://problems.plurnk.xyz/provider/unavailable",
        title: "Provider unavailable",
        status: 502,
        detail: "Upstream provider disconnected.",
    };
    emitEvent({
        sessionUpdate: "state_update",
        state: "idle",
        stopReason: "error",
        _meta: { plurnk: { terminal: { status: 502, turnCount: 1, problem: termProb } } },
    });
    replStderr.write(`${JSON.stringify(termProb)}\n`);
    surface.renderNow();
    const surfaceTranscript = term.writes.join("");
    assert.match(surfaceTranscript, /Schedule 'missing' not found\./u);
    assert.match(
        surfaceTranscript,
        /Schedule 'done-job' is already done\. — Reopen 'done-job' or set its rule to[\s\S]*"manual" to run it again\./u,
    );
    assert.doesNotMatch(surfaceTranscript, /Stream notice only on events/u);
    assert.equal(
        surfaceTranscript.match(/Upstream provider disconnected\./gu)?.length ?? 0,
        1,
        "loop-termination termMeta.problem is rendered once via replEvents and never duplicated from replStderr",
    );
    emitEvent({ sessionUpdate: "composer_updated", text: "staged from event" });
    assert.equal(surface.editor.getText(), "staged from event");

    emitEvent({
        sessionUpdate: "cursor_update",
        cursorId: "after:1/1/1",
        anchor: { type: "agent_message", messageId: "1/1/1", position: "after" },
        capabilities: { rewind: {} },
    });
    emitEvent({
        sessionUpdate: "cursor_update",
        cursorId: "after:1/1/2",
        anchor: { type: "tool_call", toolCallId: "1/1/2", position: "after" },
        capabilities: { rewind: {} },
    });
    assert.deepEqual(state.cachedCursors, ["after:1/1/1", "after:1/1/2"]);
    const preRewindWriteCount = term.writes.length;
    emitEvent({
        sessionUpdate: "session_rewound",
        cursorId: "after:1/1/1",
    });
    assert.deepEqual(state.cachedCursors, []);
    assert.equal(presenter.lifecycle, "idle");
    const rewindWrites = term.writes.slice(preRewindWriteCount).join("");
    assert.match(rewindWrites, /── rewound to after:1\/1\/1 ──/u);
    assert.equal(rewindWrites.includes("\x1b[3J"), false, "session_rewound must never wipe scrollback (ESC[3J)");

    emitEvent({
        sessionUpdate: "loop_replay",
        loopSeq: 4,
        history: [{ kind: "agent_message", text: "Loop 4 answer" }],
    });
    assert.equal(presenter.loopSeq, 4);

    emitEvent({ sessionUpdate: "connection_lost" });
    assert.equal(presenter.disconnected, true);

    emitEvent({
        sessionUpdate: "session_message",
        messageId: "sm1",
        senderSessionId: "worker1",
        recipientSessionId: "s1",
        content: [{ type: "text", text: "ping" }],
    });
    emitEvent({
        sessionUpdate: "notice",
        severity: "warning",
        title: "warn",
        description: "watch out",
    });
    emitEvent({
        sessionUpdate: "user_message_chunk",
        messageId: "um-worker",
        content: { type: "text", text: "done work" },
        _meta: { plurnk: { source: "session://worker1", op: "send" } },
    });
    surface.stop();

    // Non-surface (plain stream) runTermViewport end-to-end
    const tmpDir = mkdtempSync(join(tmpdir(), "plurnk-vp-plain-"));
    const agentApp = createAcpAgent({ name: "mock-vp-plain" })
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
        .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
            await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                    sessionUpdate: "agent_thought_chunk",
                    messageId: "t1",
                    content: { type: "text", text: "plain thought\n" },
                },
            });
            await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                    sessionUpdate: "tool_call_update",
                    toolCallId: "1/1/1",
                    name: "edit",
                    title: "edit (a.ts)",
                    status: "completed",
                    rawInput: { body: "line1" },
                },
            });
            await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                    sessionUpdate: "agent_message_chunk",
                    messageId: "m1",
                    content: { type: "text", text: "Plain reply" },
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
            return { messageId: "m1" };
        })
        .onRequest(
            "_plurnk/action",
            (raw) => raw as { kind: string },
            async () => ({}),
        );

    const acpServer = new AcpServer({ agent: agentApp });
    const handler = createNodeHttpHandler(acpServer);
    const httpServer = http.createServer((req, res) => handler(req, res));
    await new Promise<void>((r) => httpServer.listen(0, "127.0.0.1", r));
    const port = (httpServer.address() as AddressInfo).port;
    const url = `http://127.0.0.1:${String(port)}/acp`;

    try {
        const plainIn = new PassThrough();
        const plainOut = new PassThrough();
        const plainErr = new PassThrough();
        let plainText = "";
        plainOut.on("data", (c) => (plainText += String(c)));
        const waitForPlainOut = (pattern: RegExp): Promise<void> => {
            if (pattern.test(plainText)) return Promise.resolve();
            return new Promise<void>((resolve) => {
                const onData = (): void => {
                    if (pattern.test(plainText)) {
                        plainOut.off("data", onData);
                        resolve();
                    }
                };
                plainOut.on("data", onData);
            });
        };

        const vpPromise = runTermViewport(
            {
                url,
                explicitAcpUrl: true,
                host: "127.0.0.1",
                port,
                credential: new Credential({ HOME: tmpDir, XDG_STATE_HOME: tmpDir }),
                env: { HOME: tmpDir, XDG_STATE_HOME: tmpDir },
                cwd: tmpDir,
                workspace: "ws1",
                sessionId: "session1",
                termSession: "session1",
                autostart: false,
                daemonTimeoutMs: 2000,
                oauthTimeoutMs: 2000,
                cancelGraceMs: 200,
                yolo: false,
                auto: false,
                bell: false,
                json: false,
                previewLines: 3,
                historyEntries: 5,
                mermaidTimeoutMs: 1000,
                color: "never",
            },
            { stdin: plainIn, stdout: plainOut, stderr: plainErr },
        );

        await waitForPlainOut(/\[\/~\/ws1#session1\]/u);
        plainIn.write("hello plain\n");
        await waitForPlainOut(/Plain reply/u);
        plainIn.end("/quit\n");

        assert.equal(await vpPromise, 0);
        assert.match(plainText, /\[\/~\/ws1#session1\]/u);
        assert.match(plainText, /Plain reply/u);
    } finally {
        await new Promise<void>((r) => httpServer.close(() => r()));
        rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("{§cli-session-status} {§cli-term-mode}: routeAndSendLine preserves active doing state when queuing prompts and routes Escape/Ctrl-C to /stop during local_oauth", async () => {
    const activeCases: ReadonlyArray<{
        readonly label: string;
        readonly lifecycle: SessionPresenter["lifecycle"];
        readonly focusedGateIds: string[];
        readonly activeLocalOAuth: boolean;
    }> = [
        { label: "running loop", lifecycle: "running", focusedGateIds: [], activeLocalOAuth: false },
        { label: "queued loop", lifecycle: "queued", focusedGateIds: [], activeLocalOAuth: false },
        { label: "parked loop", lifecycle: "parked", focusedGateIds: [], activeLocalOAuth: false },
        { label: "requires_action loop", lifecycle: "requires_action", focusedGateIds: [], activeLocalOAuth: false },
        { label: "focused gate", lifecycle: "idle", focusedGateIds: ["gate-1"], activeLocalOAuth: false },
        { label: "active local oauth", lifecycle: "idle", focusedGateIds: [], activeLocalOAuth: true },
    ];

    for (const tc of activeCases) {
        const presenter = new SessionPresenter({ workspaceName: "ws1", sessionName: "s1", model: "fast" });
        presenter.lifecycle = tc.lifecycle;
        const originalDoing = { phase: "working" as const, since: 12345, op: "plurnk.mcp", target: "cloudflare" };
        presenter.doing = originalDoing;
        const replStdin = new PassThrough();
        const written: string[] = [];
        replStdin.on("data", (c) => written.push(String(c)));

        const state: TermViewportState = {
            options: { cwd: "/tmp", env: {}, previewLines: 3, mermaidTimeoutMs: 1000 } as unknown as CliCommonOptions,
            replStdin,
            termOut: new PassThrough(),
            termErr: new PassThrough(),
            surface: null,
            review: null,
            attend: () => {},
            presenter,
            initialPromptPrinted: true,
            initialWorkspaceConsumed: true,
            boundProjectRoot: "/tmp",
            cachedModels: [],
            cachedEfforts: [],
            cachedPersonas: [],
            cachedSessions: [],
            cachedWorkspaces: [],
            cachedSkills: [],
            cachedAvailableCommands: [],
            currentPersona: null,
            currentMode: null,
            providerModelsFetcher: null,
            modelSearchFetcher: null,
            modelEffortsFetcher: null,
            cachedFamilyAliases: new Map(),
            currentTurns: 0,
            cancelArmed: false,
            activeLocalOAuth: tc.activeLocalOAuth,
            focusedGateIds: [...tc.focusedGateIds],
            suppressedStdoutQueue: [],
            localSubmittedPrompts: [],
            updateSurfaceStatus: () => {},
            ensureSurfaceStarted: () => {},
            retireLiveReasoning: () => {},
            renderToolCallToSurface: () => {},
        };

        routeAndSendLine(state, "queued follow-up prompt");
        assert.deepEqual(
            presenter.doing,
            originalDoing,
            `${tc.label}: queuing a prompt must not overwrite active doing phase with awaiting model`,
        );
        assert.equal(written.join(""), "queued follow-up prompt\n");
    }

    // Idle session with no active gate or local OAuth DOES enter awaiting model on prompt submit.
    {
        const presenter = new SessionPresenter({ workspaceName: "ws1", sessionName: "s1", model: "fast" });
        presenter.lifecycle = "idle";
        presenter.doing = null;
        const replStdin = new PassThrough();
        const state: TermViewportState = {
            options: { cwd: "/tmp", env: {}, previewLines: 3, mermaidTimeoutMs: 1000 } as unknown as CliCommonOptions,
            replStdin,
            termOut: new PassThrough(),
            termErr: new PassThrough(),
            surface: null,
            review: null,
            attend: () => {},
            presenter,
            initialPromptPrinted: true,
            initialWorkspaceConsumed: true,
            boundProjectRoot: "/tmp",
            cachedModels: [],
            cachedEfforts: [],
            cachedPersonas: [],
            cachedSessions: [],
            cachedWorkspaces: [],
            cachedSkills: [],
            cachedAvailableCommands: [],
            currentPersona: null,
            currentMode: null,
            providerModelsFetcher: null,
            modelSearchFetcher: null,
            modelEffortsFetcher: null,
            cachedFamilyAliases: new Map(),
            currentTurns: 0,
            cancelArmed: false,
            activeLocalOAuth: false,
            focusedGateIds: [],
            suppressedStdoutQueue: [],
            localSubmittedPrompts: [],
            updateSurfaceStatus: () => {},
            ensureSurfaceStarted: () => {},
            retireLiveReasoning: () => {},
            renderToolCallToSurface: () => {},
        };

        routeAndSendLine(state, "fresh prompt");
        assert.equal(presenter.lifecycle, "running");
        assert.equal((presenter.doing as { readonly phase?: string } | null)?.phase, "awaiting");
    }

    // local_oauth event toggles state.activeLocalOAuth so Escape / Ctrl-C route to /stop rather than /quit.
    {
        let onInput: ((data: string) => void) | null = null;
        const term: Terminal = {
            columns: 80,
            rows: 24,
            kittyProtocolActive: false,
            start(cb) {
                onInput = cb;
            },
            stop() {},
            async drainInput() {},
            write() {},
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
        const surface = new TermSurface(term);
        surface.start();
        const replStdin = new PassThrough();
        const sent: string[] = [];
        replStdin.on("data", (c) => sent.push(String(c)));
        const replEvents = new PassThrough();
        const presenter = new SessionPresenter({ workspaceName: "ws1", sessionName: "s1", model: "fast" });
        const state: TermViewportState = {
            options: { cwd: "/tmp", env: {}, previewLines: 3, mermaidTimeoutMs: 1000 } as unknown as CliCommonOptions,
            replStdin,
            termOut: new PassThrough(),
            termErr: new PassThrough(),
            surface,
            review: null,
            attend: () => {},
            presenter,
            initialPromptPrinted: true,
            initialWorkspaceConsumed: true,
            boundProjectRoot: "/tmp",
            cachedModels: [],
            cachedEfforts: [],
            cachedPersonas: [],
            cachedSessions: [],
            cachedWorkspaces: [],
            cachedSkills: [],
            cachedAvailableCommands: [],
            currentPersona: null,
            currentMode: null,
            providerModelsFetcher: null,
            modelSearchFetcher: null,
            modelEffortsFetcher: null,
            cachedFamilyAliases: new Map(),
            currentTurns: 0,
            cancelArmed: false,
            activeLocalOAuth: false,
            focusedGateIds: [],
            suppressedStdoutQueue: [],
            localSubmittedPrompts: [],
            updateSurfaceStatus: () => {},
            ensureSurfaceStarted: () => {},
            retireLiveReasoning: () => {},
            renderToolCallToSurface: () => {},
        };
        attachViewportOutputListeners(
            state,
            {
                replStdout: new PassThrough(),
                replStderr: new PassThrough(),
                replEvents,
                replReasoning: new PassThrough(),
            },
            { handleChunk: () => {} },
        );
        const detach = attachViewportSurfaceInput(state);
        try {
            replEvents.write(`${JSON.stringify({ sessionUpdate: "local_oauth", active: true })}\n`);
            await new Promise((r) => setTimeout(r, 20));
            assert.equal(state.activeLocalOAuth, true);
            onInput!("\x1b"); // Escape
            assert.equal(sent.join(""), "/stop\n");
            replEvents.write(`${JSON.stringify({ sessionUpdate: "local_oauth", active: false })}\n`);
            await new Promise((r) => setTimeout(r, 20));
            assert.equal(state.activeLocalOAuth, false);
            assert.equal(state.cancelArmed, false);
        } finally {
            detach?.();
            surface.stop();
        }
    }
});

test("{§cli-term-mode} {§cli-configuration-source} {§cli-problems-and-notices}: runTermViewport surfaces daemon-owned interactive command ProblemDetails with recovery, omits RequestError slug suffixes, and never duplicates stream notices or terminal problems (#317)", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "plurnk-vp-problems-"));
    const agentApp = createAcpAgent({ name: "mock-vp-problems" })
        .onRequest(methods.agent.initialize, async () => ({
            protocolVersion: PROTOCOL_VERSION,
            info: { name: "mock", version: "1.0.0" },
            capabilities: {},
        }))
        .onRequest(methods.agent.session.new, async () => ({
            sessionId: "ws1#session1",
            configOptions: [
                {
                    configId: "model",
                    name: "Model",
                    type: "select",
                    currentValue: "fast",
                    options: [{ value: "fast", name: "Fast", description: null }],
                },
            ],
            _meta: { plurnk: { workspace: { name: "ws1", projectRoot: tmpDir }, sessionName: "session1" } },
        }))
        .onRequest(methods.agent.session.resume, async ({ client, params }) => {
            await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: { sessionUpdate: "replay_complete" },
            });
            return {
                configOptions: [
                    {
                        configId: "model",
                        name: "Model",
                        type: "select",
                        currentValue: "fast",
                        options: [{ value: "fast", name: "Fast", description: null }],
                    },
                ],
            };
        })
        .onRequest(methods.agent.session.setConfigOption, async ({ params }) => {
            throw new RequestError(
                -32602,
                `Provider alias '${String(params.value)}' is not declared. (provider-not-declared)`,
                {
                    type: "https://problems.plurnk.xyz/models/alias-not-declared",
                    title: "Provider alias not declared",
                    status: 400,
                    detail: `Provider alias '${String(params.value)}' is not declared.`,
                },
            );
        })
        .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
            await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                    sessionUpdate: "notice",
                    severity: "error",
                    title: "Service stopping",
                    description: "problem:Service stopping — The PLURNK service is shutting down.",
                    _meta: {
                        plurnk: {
                            problem: {
                                type: "https://problems.plurnk.xyz/acp/service-stopping",
                                title: "Service stopping",
                                status: 503,
                                detail: "The PLURNK service is shutting down.",
                            },
                        },
                    },
                },
            });
            await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                    sessionUpdate: "state_update",
                    state: "idle",
                    stopReason: "error",
                    _meta: {
                        plurnk: {
                            terminal: {
                                status: 502,
                                turnCount: 1,
                                problem: {
                                    type: "https://problems.plurnk.xyz/provider/unavailable",
                                    title: "Provider unavailable",
                                    status: 502,
                                    detail: "Model endpoint rejected inference.",
                                },
                            },
                        },
                    },
                },
            });
            return { stopReason: "error", messageId: "m-err" };
        })
        .onRequest(
            "_plurnk/action",
            (raw) => raw as { kind: string; params?: Record<string, unknown> },
            async ({ params: req }) => {
                if (req.kind === "workspace.schedule.list") {
                    return { definitions: [] };
                }
                if (req.kind === "workspace.schedule.run") {
                    const alias = String(req.params?.alias ?? "");
                    throw new RequestError(-32000, `Schedule '${alias}' is already done.`, {
                        type: "https://problems.plurnk.xyz/schedule/already-done",
                        title: "Schedule already done",
                        status: 409,
                        detail: `Schedule '${alias}' is already done.`,
                    });
                }
                return {};
            },
        );

    const acpServer = new AcpServer({ agent: agentApp });
    const handler = createNodeHttpHandler(acpServer);
    const httpServer = http.createServer((req, res) => handler(req, res));
    await new Promise<void>((r) => httpServer.listen(0, "127.0.0.1", r));
    const port = (httpServer.address() as AddressInfo).port;
    const url = `http://127.0.0.1:${String(port)}/acp`;

    const term = new StubTerminal();
    term.columns = 140;
    const vpPromise = runTermViewport(
        {
            url,
            explicitAcpUrl: true,
            host: "127.0.0.1",
            port,
            credential: new Credential({ HOME: tmpDir, XDG_STATE_HOME: tmpDir }),
            env: { HOME: tmpDir, XDG_STATE_HOME: tmpDir },
            cwd: tmpDir,
            workspace: "ws1",
            sessionId: "session1",
            termSession: "session1",
            autostart: false,
            daemonTimeoutMs: 2000,
            oauthTimeoutMs: 2000,
            cancelGraceMs: 200,
            yolo: false,
            auto: false,
            bell: false,
            json: false,
            previewLines: 3,
            historyEntries: 5,
            mermaidTimeoutMs: 1000,
            color: "never",
        },
        {
            stdin: new PassThrough(),
            stdout: new PassThrough(),
            stderr: new PassThrough(),
            terminal: term,
        },
    );

    try {
        const deadline = Date.now() + 3000;
        while (!term.onInput && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 15));
        }
        assert.ok(term.onInput);

        for (const cmd of [
            "/schedule inspect missing",
            "/schedule run done-job",
            "/model granite",
            "trigger failure",
        ]) {
            term.onInput(cmd);
            term.onInput("\r");
        }

        const settleDeadline = Date.now() + 3000;
        while (!term.writes.join("").includes("Model endpoint rejected inference.") && Date.now() < settleDeadline) {
            await new Promise((r) => setTimeout(r, 20));
        }

        term.onInput("\x04");
        assert.equal(await vpPromise, 0);

        const transcript = term.writes.join("");
        assert.match(transcript, /Schedule 'missing' not found\./u);
        assert.match(
            transcript,
            /Schedule 'done-job' is already done\. — Reopen 'done-job' or set its rule to "manual" to run it again\./u,
        );
        assert.match(transcript, /Provider alias 'granite' is not declared\./u);
        assert.doesNotMatch(transcript, /\(provider-not-declared\)/u);
        assert.match(transcript, /❌ The PLURNK service is shutting down\./u);
        assert.doesNotMatch(transcript, /problem:/u);
        assert.equal(
            transcript.match(/The PLURNK service is shutting down\./gu)?.length ?? 0,
            1,
            "stream problem notice renders once",
        );
        assert.equal(
            transcript.match(/Model endpoint rejected inference\./gu)?.length ?? 0,
            1,
            "loop-termination problem renders once",
        );
    } finally {
        await acpServer.close().catch(() => {});
        httpServer.closeAllConnections();
        await new Promise<void>((r) => httpServer.close(() => r()));
        rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("{§cli-model-selection} {§cli-interactive-command-discovery}: /model, /child, and path completions omit redundant descriptions so pi-tui SelectList renders long selectors at full width (#328)", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "plurnk-completion-width-"));
    try {
        const longFile = "very-long-directory-prefix-for-completion-width-check.ts";
        writeFileSync(join(tmpDir, longFile), "export const ok = true;\n");

        const fireworksModels = [
            "fireworks-ai/accounts/fireworks/models/kimi-k3",
            "fireworks-ai/accounts/fireworks/models/deepseek-v3",
        ];
        const provider = makeAutocompleteProvider({
            cwd: tmpDir,
            getProjectRoot: () => tmpDir,
            getModels: () => fireworksModels,
        });
        const selectTheme = {
            selectedPrefix: (t: string) => t,
            selectedText: (t: string) => t,
            description: (t: string) => t,
            scrollInfo: (t: string) => t,
            noMatch: (t: string) => t,
        };

        const modelResult = await provider.getSuggestions(
            ["/model fireworks-ai/accounts/fireworks/models/"],
            0,
            "/model fireworks-ai/accounts/fireworks/models/".length,
            { signal: new AbortController().signal, force: false },
        );
        assert.ok(modelResult !== null);
        assert.equal(modelResult.items.length, 2);
        assert.equal(modelResult.items[0]?.description, undefined);
        assert.equal(modelResult.items[1]?.description, undefined);

        const modelList = new SelectList(modelResult.items, 5, selectTheme);
        const renderedModels = modelList.render(80).join("\n");
        assert.match(renderedModels, /fireworks-ai\/accounts\/fireworks\/models\/kimi-k3/u);
        assert.match(renderedModels, /fireworks-ai\/accounts\/fireworks\/models\/deepseek-v3/u);

        const childResult = await provider.getSuggestions(["/child "], 0, "/child ".length, { signal: new AbortController().signal, force: false });
        assert.ok(childResult !== null);
        assert.equal(childResult.items[0]?.value, "inherit");
        assert.equal(childResult.items[0]?.description, "inherit parent route");
        assert.equal(childResult.items[1]?.description, undefined);

        const childList = new SelectList(childResult.items, 5, selectTheme);
        const renderedChild = childList.render(80).join("\n");
        assert.match(renderedChild, /inherit\s+inherit parent route/u);
        assert.match(renderedChild, /fireworks-ai\/accounts\/fireworks\/models\/kimi-k3/u);

        const pathResult = await provider.getSuggestions(["@very-long-"], 0, "@very-long-".length, { signal: new AbortController().signal, force: false });
        assert.ok(pathResult !== null);
        assert.equal(pathResult.items[0]?.value, longFile);
        assert.equal(pathResult.items[0]?.description, undefined);
        const renderedPath = new SelectList(pathResult.items, 5, selectTheme).render(80).join("\n");
        assert.match(renderedPath, new RegExp(longFile.replace(".", "\\."), "u"));
    } finally {
        rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("{§cli-markdown-projection} {§cli-rendering}: TermSurface sorts done and fail responses below same-loop operations while keeping interim send chronological (#329)", () => {
    const term = new StubTerminal();
    const surface = new TermSurface(term);
    surface.start();
    try {
        // Turn 1: interim send followed by a later same-turn op stays chronological
        surface.addResponse(renderModelReply("INTERIM_SEND_1_1_1", 80, { op: "send", status: 200 }), "1/1/1", "send");
        surface.upsertToolCall("1/1/2", "READ_OP_1_1_2");
        surface.archiveTurn();

        // Turn 2: done emitted before note, kill, and an uncoordinated curation notice stays buffered until archive
        surface.addResponse(renderModelReply("FINAL_DONE_1_2_1", 80, { op: "done", status: 200 }), "1/2/1", "done");
        surface.upsertToolCall("1/2/2", "NOTE_OP_1_2_2", true);
        surface.upsertToolCall("1/2/3", "KILL_OP_1_2_3");
        surface.upsertToolCall("notice-budget-exceeded-1", "📌 — curating context");
        assert.equal(surface.archiveTurn("2 turns · 1.2s"), true);

        // Post-archive slots append after archived done (never splicing above scrolled replies); loop 2 follows cleanly
        surface.upsertToolCall("2/1/1", "LOOP2_READ_2_1_1");

        // Loop 2: fail emitted before trailing note also sorts to the bottom of loop 2
        surface.addResponse(renderModelReply("LOOP2_FAIL_2_1_2", 80, { op: "fail", status: 200 }), "2/1/2", "fail");
        surface.upsertToolCall("2/1/3", "LOOP2_NOTE_2_1_3", true);
        surface.archiveTurn(null);

        surface.renderNow();
        const out = term.writes.join("");
        const idx = (needle: string): number => {
            const pos = out.lastIndexOf(needle);
            assert.ok(pos >= 0, `expected rendered output to contain ${needle}`);
            return pos;
        };

        assert.ok(idx("INTERIM_SEND_1_1_1") < idx("READ_OP_1_1_2"), "interim send stays before subsequent op");
        assert.ok(idx("READ_OP_1_1_2") < idx("NOTE_OP_1_2_2"));
        assert.ok(idx("NOTE_OP_1_2_2") < idx("KILL_OP_1_2_3"));
        assert.ok(idx("KILL_OP_1_2_3") < idx("curating context"));
        assert.ok(idx("curating context") < idx("FINAL_DONE_1_2_1"), "done stays below trailing note, kill, and curation");
        assert.match(out, /🐹 2 turns · 1\.2s/u, "loop summary rides the bottom-sorted done header");
        assert.ok(idx("FINAL_DONE_1_2_1") < idx("LOOP2_READ_2_1_1"), "loop 2 starts after loop 1 done");
        assert.ok(idx("LOOP2_READ_2_1_1") < idx("LOOP2_NOTE_2_1_3"));
        assert.ok(idx("LOOP2_NOTE_2_1_3") < idx("LOOP2_FAIL_2_1_2"), "fail stays below trailing same-loop note");
    } finally {
        surface.stop();
    }
});

test("{§cli-markdown-projection} {§cli-rendering}: tall done reply buffered until archive triggers zero scrollback wipes on trailing ops (#332)", () => {
    const term = new StubTerminal();
    term.rows = 24;
    const surface = new TermSurface(term);
    surface.start();
    try {
        surface.renderNow();
        const baselineWrites = term.writes.length;

        const tallDoneBody = Array.from({ length: 40 }, (_, i) => `DONE_LINE_${String(i + 1)}`).join("\n");
        surface.addResponse(renderModelReply(tallDoneBody, 80, { op: "done", status: 200 }), "1/2/1", "done");
        surface.renderNow();
        surface.upsertToolCall("1/2/2", "NOTE_AFTER_TALL_DONE", true);
        surface.renderNow();
        surface.upsertToolCall("1/2/3", "KILL_AFTER_TALL_DONE");
        surface.renderNow();
        assert.equal(surface.archiveTurn("2 turns · 1.2s"), true);
        surface.renderNow();
        surface.upsertToolCall("1/2/4", "POST_ARCHIVE_LATE_SLOT");
        surface.renderNow();

        const delta = term.writes.slice(baselineWrites).join("");
        assert.equal(delta.includes("\x1b[3J"), false, "trailing ops and archiveTurn must never wipe scrollback (ESC[3J)");
        assert.equal(delta.includes("\x1b[2J"), false, "trailing ops and archiveTurn must never full-clear screen (ESC[2J)");

        const notePos = delta.lastIndexOf("NOTE_AFTER_TALL_DONE");
        const killPos = delta.lastIndexOf("KILL_AFTER_TALL_DONE");
        const headerPos = delta.lastIndexOf("2 turns · 1.2s");
        const donePos = delta.lastIndexOf("DONE_LINE_40");
        assert.ok(notePos >= 0 && killPos > notePos && headerPos > killPos && donePos > headerPos);
    } finally {
        surface.stop();
    }
});

test("{§cli-markdown-projection} {§cli-rendering}: live event stream and history replay both place done responses after trailing notes and kills (#329)", () => {
    // 1. History replay (session_bound / /loop)
    const replayTerm = new StubTerminal();
    const replaySurface = new TermSurface(replayTerm);
    replaySurface.start();
    try {
        const presenter = new SessionPresenter({ workspaceName: "ws1", sessionName: "s1", model: "m1" });
        const state: TermViewportState = {
            options: { cwd: "/tmp", env: {}, previewLines: 3, mermaidTimeoutMs: 1000 } as unknown as CliCommonOptions,
            replStdin: new PassThrough(),
            termOut: new PassThrough(),
            termErr: new PassThrough(),
            surface: replaySurface,
            review: null,
            attend: () => {},
            presenter,
            initialPromptPrinted: true,
            initialWorkspaceConsumed: true,
            boundProjectRoot: "/tmp",
            cachedModels: [],
            cachedEfforts: [],
            cachedPersonas: [],
            cachedSessions: [],
            cachedWorkspaces: [],
            cachedSkills: [],
            cachedAvailableCommands: [],
            currentPersona: null,
            currentMode: null,
            providerModelsFetcher: null,
            modelSearchFetcher: null,
            modelEffortsFetcher: null,
            cachedFamilyAliases: new Map(),
            currentTurns: 0,
            cancelArmed: false,
            activeLocalOAuth: false,
            focusedGateIds: [],
            suppressedStdoutQueue: [],
            localSubmittedPrompts: [],
            updateSurfaceStatus: () => {},
            ensureSurfaceStarted: () => {},
            retireLiveReasoning: () => {},
            renderToolCallToSurface: (f) => {
                replaySurface.upsertToolCall(f.toolCallId, `${f.op.toUpperCase()}_${f.toolCallId}`);
            },
        };

        renderHistoryItemsToSurface(
            state,
            [
                { kind: "user_message", text: "PROMPT_LOOP_1", meta: {} },
                { kind: "tool_call", toolCallId: "1/1/1", name: "read", title: "read", status: "completed", meta: { plurnk: { op: "read", status: 200 } } },
                { kind: "agent_message", id: "1/2/1", text: "DONE_REPLY_LOOP_1", meta: { plurnk: { op: "done", status: 200, loopSeq: 1, turnSeq: 2, coordinate: "1/2/1" } } },
                { kind: "tool_call", toolCallId: "1/2/2", name: "note", title: "note", status: "completed", meta: { plurnk: { op: "note", status: 200 } } },
                { kind: "tool_call", toolCallId: "1/2/3", name: "kill", title: "kill", status: "completed", meta: { plurnk: { op: "kill", status: 200 } } },
                { kind: "user_message", text: "PROMPT_LOOP_2", meta: {} },
                { kind: "agent_message", id: "2/1/1", text: "SEND_REPLY_LOOP_2", meta: { plurnk: { op: "send", status: 200, loopSeq: 2, turnSeq: 1, coordinate: "2/1/1" } } },
                { kind: "tool_call", toolCallId: "2/1/2", name: "read", title: "read", status: "completed", meta: { plurnk: { op: "read", status: 200 } } },
                { kind: "agent_message", id: "2/2/1", text: "DONE_REPLY_LOOP_2", meta: { plurnk: { op: "done", status: 200, loopSeq: 2, turnSeq: 2, coordinate: "2/2/1" } } },
                { kind: "tool_call", toolCallId: "2/2/2", name: "note", title: "note", status: "completed", meta: { plurnk: { op: "note", status: 200 } } },
            ],
            true,
        );
        replaySurface.renderNow();
        const out = replayTerm.writes.join("");
        const idx = (needle: string): number => {
            const pos = out.lastIndexOf(needle);
            assert.ok(pos >= 0, `expected replayed output to contain ${needle}`);
            return pos;
        };
        assert.ok(idx("PROMPT_LOOP_1") < idx("READ_1/1/1"));
        assert.ok(idx("READ_1/1/1") < idx("NOTE_1/2/2"));
        assert.ok(idx("NOTE_1/2/2") < idx("KILL_1/2/3"));
        assert.ok(idx("KILL_1/2/3") < idx("DONE_REPLY_LOOP_1"), "replayed done sorts below trailing note and kill");
        assert.ok(idx("DONE_REPLY_LOOP_1") < idx("PROMPT_LOOP_2"));
        assert.ok(idx("PROMPT_LOOP_2") < idx("SEND_REPLY_LOOP_2"));
        assert.ok(idx("SEND_REPLY_LOOP_2") < idx("READ_2/1/2"), "replayed interim send stays chronological");
        assert.ok(idx("READ_2/1/2") < idx("NOTE_2/2/2"));
        assert.ok(idx("NOTE_2/2/2") < idx("DONE_REPLY_LOOP_2"), "replayed loop 2 done sorts below trailing note");
    } finally {
        replaySurface.stop();
    }

    // 2. Live event stream via attachViewportOutputListeners
    const liveTerm = new StubTerminal();
    const liveSurface = new TermSurface(liveTerm);
    liveSurface.start();
    try {
        const presenter = new SessionPresenter({ workspaceName: "ws1", sessionName: "s1", model: "m1" });
        const replStdout = new PassThrough();
        const replStderr = new PassThrough();
        const replEvents = new PassThrough();
        const replReasoning = new PassThrough();
        const state: TermViewportState = {
            options: { cwd: "/tmp", env: {}, previewLines: 3, mermaidTimeoutMs: 1000 } as unknown as CliCommonOptions,
            replStdin: new PassThrough(),
            termOut: new PassThrough(),
            termErr: new PassThrough(),
            surface: liveSurface,
            review: null,
            attend: () => {},
            presenter,
            initialPromptPrinted: true,
            initialWorkspaceConsumed: true,
            boundProjectRoot: "/tmp",
            cachedModels: [],
            cachedEfforts: [],
            cachedPersonas: [],
            cachedSessions: [],
            cachedWorkspaces: [],
            cachedSkills: [],
            cachedAvailableCommands: [],
            currentPersona: null,
            currentMode: null,
            providerModelsFetcher: null,
            modelSearchFetcher: null,
            modelEffortsFetcher: null,
            cachedFamilyAliases: new Map(),
            currentTurns: 0,
            cancelArmed: false,
            activeLocalOAuth: false,
            focusedGateIds: [],
            suppressedStdoutQueue: [],
            localSubmittedPrompts: [],
            updateSurfaceStatus: () => {},
            ensureSurfaceStarted: () => {},
            retireLiveReasoning: () => {},
            renderToolCallToSurface: (f) => {
                liveSurface.upsertToolCall(f.toolCallId, `${f.op.toUpperCase()}_${f.toolCallId}`);
            },
        };
        attachViewportOutputListeners(
            state,
            { replStdout, replStderr, replEvents, replReasoning },
            { handleChunk: () => {} },
        );
        const emit = (ev: Record<string, unknown>): void => {
            replEvents.write(`${JSON.stringify(ev)}\n`);
        };
        emit({
            sessionUpdate: "agent_message_chunk",
            messageId: "1/1/1",
            content: { type: "text", text: "LIVE_DONE_ANSWER" },
            _meta: { plurnk: { op: "done", status: 200, loopSeq: 1, turnSeq: 1, coordinate: "1/1/1" } },
        });
        emit({
            sessionUpdate: "tool_call_update",
            toolCallId: "1/1/2",
            name: "note",
            title: "note",
            status: "completed",
            _meta: { plurnk: { op: "note", status: 200, loopSeq: 1, turnSeq: 1, coordinate: "1/1/2" } },
        });
        emit({
            sessionUpdate: "tool_call_update",
            toolCallId: "1/1/3",
            name: "kill",
            title: "kill",
            status: "completed",
            _meta: { plurnk: { op: "kill", status: 200, loopSeq: 1, turnSeq: 1, coordinate: "1/1/3" } },
        });
        emit({
            sessionUpdate: "state_update",
            state: "idle",
            stopReason: "end_turn",
            _meta: { plurnk: { terminal: { status: 200, turnCount: 1 } } },
        });
        liveSurface.renderNow();
        const out = liveTerm.writes.join("");
        const notePos = out.lastIndexOf("NOTE_1/1/2");
        const killPos = out.lastIndexOf("KILL_1/1/3");
        const donePos = out.lastIndexOf("LIVE_DONE_ANSWER");
        assert.ok(notePos >= 0 && killPos > notePos && donePos > killPos, "live done response sorts after trailing note and kill");
    } finally {
        liveSurface.stop();
    }
});
