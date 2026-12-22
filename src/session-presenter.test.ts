import test from "node:test";
import assert from "node:assert/strict";
import { stripVTControlCharacters } from "node:util";
import { renderOperationBlock } from "./markdown.ts";
import {
    abbreviatedCount,
    addDecimal,
    compactTarget,
    extractMessageActor,
    extractRawString,
    extractScopeToken,
    extractTitleAside,
    extractTitleTarget,
    formatDuration,
    formatLiveWait,
    formatModelRoute,
    formatUsdSpend,
    lifecycleGlyphFor,
    operationGlyphFor,
    receiptCountFor,
    SessionPresenter,
    spanLength,
} from "./session-presenter.ts";
import { TailText } from "./term-surface.ts";

test("{§cli-rendering} {§cli-session-status} {§cli-model-selection}: SessionPresenter formatting helpers, disconnection state, and frame projection", () => {
    assert.equal(formatDuration(50), "50ms");
    assert.equal(formatDuration(2500), "2.5s");
    assert.equal(formatDuration(125_000), "2m05s");
    assert.equal(formatDuration(3_720_000), "1h02m");

    assert.equal(abbreviatedCount(42), "42");
    assert.equal(abbreviatedCount(1500), "1.5k");
    assert.equal(abbreviatedCount(25_000), "25k");
    assert.equal(abbreviatedCount(2_500_000), "2.5M");

    assert.equal(formatUsdSpend(null), null);
    assert.equal(formatUsdSpend("0"), null);
    assert.equal(formatUsdSpend("1.25"), "$1.2500");
    assert.equal(addDecimal("0.0125", "0.0075"), "0.02");

    assert.equal(formatModelRoute("fast", "high", "explicit"), "fast[high]");
    assert.equal(formatModelRoute("fast", "low", "default"), "fast(low)");
    assert.equal(formatModelRoute("fast", null, null), "fast");
    assert.equal(formatModelRoute("none", "medium", "default"), "none");

    assert.equal(operationGlyphFor("note"), "🗒️");
    assert.equal(operationGlyphFor("copy"), "🖨️");
    assert.equal(lifecycleGlyphFor("requires_action"), "💤");

    const presenter = new SessionPresenter({
        workspaceName: "ws",
        sessionName: "main",
        model: "fast",
        yolo: false,
    });
    assert.equal(presenter.buildStatusBar().formattedStatusLine, "idle · fast · ↓0 ↑0");

    presenter.markTurnStart(1000);
    assert.equal(presenter.lifecycle, "running");
    assert.equal(presenter.disconnected, false);

    // Problem notice marks presenter disconnected with ⚡ in status line ({§cli-session-status})
    const problemFrames = presenter.apply({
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
    });
    assert.equal(problemFrames[0]?.kind, "notice");
    if (problemFrames[0]?.kind === "notice") {
        assert.equal(problemFrames[0].formatted, "❌ The PLURNK service is shutting down.");
    }
    assert.equal(presenter.disconnected, true);
    assert.match(presenter.lastStatusLine, /^⚡ /u);

    // Stripping "problem:" prefix when _meta.plurnk.problem is absent ({§cli-problems-and-notices})
    const strippedProblemFrames = presenter.apply({
        sessionUpdate: "notice",
        severity: "error",
        title: "Service stopping",
        description: "problem:The PLURNK service is shutting down.",
    });
    assert.equal(strippedProblemFrames[0]?.kind, "notice");
    if (strippedProblemFrames[0]?.kind === "notice") {
        assert.equal(strippedProblemFrames[0].formatted, "⛔ The PLURNK service is shutting down.");
    }

    // Next turn start clears disconnected state
    presenter.markTurnStart(2000);
    assert.equal(presenter.disconnected, false);
    assert.doesNotMatch(presenter.buildStatusBar().formattedStatusLine, /⚡/u);

    // Explicit markDisconnected sets ⚡
    const discBar = presenter.markDisconnected();
    assert.equal(presenter.disconnected, true);
    assert.equal(discBar.lifecycleGlyph, "⚡");
    assert.match(discBar.formattedStatusLine, /^⚡ /u);

    // State update clears disconnected state and emits status_bar on idle
    const idleFrames = presenter.apply({
        sessionUpdate: "state_update",
        state: "idle",
        stopReason: "end_turn",
        _meta: {
            plurnk: {
                terminal: {
                    status: 200,
                    turnCount: 2,
                    usage: {
                        curationWeight: 100,
                        curationBudget: 1000,
                        contextTokens: 200,
                        contextCapacity: 2000,
                        accounting: {
                            usage: { inputTokens: 50, outputTokens: 25 },
                            costUsd: "0.005",
                        },
                    },
                },
            },
        },
    });
    assert.equal(presenter.disconnected, false);
    assert.equal(idleFrames[0]?.kind, "status_bar");
    if (idleFrames[0]?.kind === "status_bar") {
        assert.equal(idleFrames[0].turns, 2);
        assert.equal(idleFrames[0].statusCode, 200);
        assert.equal(idleFrames[0].loopInputTokens, 50);
        assert.equal(idleFrames[0].loopOutputTokens, 25);
    }

    // Cancelled loop with uncalibrated terminal usage preserves the last known curation gauge
    presenter.markTurnStart(3000);
    const cancelFrames = presenter.apply({
        sessionUpdate: "state_update",
        state: "idle",
        stopReason: "cancelled",
        _meta: {
            plurnk: {
                terminal: {
                    status: 499,
                    turnCount: 0,
                    usage: {
                        curationWeight: null,
                        curationBudget: null,
                        contextTokens: null,
                        contextCapacity: null,
                    },
                    problem: {
                        type: "https://problems.plurnk.xyz/lifecycle/cancel/scope-cancelled",
                        title: "Session scope cancelled",
                        status: 499,
                        detail: "The session scope was cancelled: Cancelled by ACP client.",
                    },
                },
            },
        },
    });
    assert.equal(cancelFrames[0]?.kind, "status_bar");
    if (cancelFrames[0]?.kind === "status_bar") {
        assert.equal(cancelFrames[0].statusCode, 499);
        assert.equal(cancelFrames[0].turns, 0);
        assert.equal(cancelFrames[0].status.curationWeight, 100);
        assert.equal(cancelFrames[0].status.curationBudget, 1000);
        assert.equal(
            cancelFrames[0].terminalDetail,
            "The session scope was cancelled: Cancelled by ACP client.",
        );
    }

    // status.inbox only counts messages held by a live loop and clears on publish or idle ({§cli-session-status})
    presenter.ingestMeta({
        plurnk: {
            status: {
                inbox: [
                    { path: "message://main/1", loopId: 1, lifecycle: "cancelled" },
                    { path: "message://main/2", loopId: 2, lifecycle: "failed" },
                    { path: "message://main/3", loopId: 3, lifecycle: "running" },
                    { path: "message://main/4", loopId: 3, lifecycle: "queued" },
                ],
            },
        },
    });
    assert.equal(presenter.inboxCount, 2);
    assert.match(presenter.buildStatusBar().formattedStatusLine, /📨 2/u);

    presenter.apply({
        sessionUpdate: "user_message_chunk",
        messageId: "m-3",
        content: { type: "text", text: "published at turn boundary" },
    });
    assert.equal(presenter.inboxCount, 1);

    presenter.apply({
        sessionUpdate: "state_update",
        state: "idle",
        stopReason: "end_turn",
    });
    assert.equal(presenter.inboxCount, 0);
    assert.doesNotMatch(presenter.buildStatusBar().formattedStatusLine, /📨/u);
});

test("{§cli-session-status} {§cli-workspaces-and-sessions} {§cli-rendering}: parked wait countdown, history_lost notice on reset loop gauge, and presenter-formatters", () => {
    assert.equal(extractTitleAside("read src/a.ts — 12 lines"), "12 lines");
    assert.equal(extractTitleTarget("read src/a.ts — 12 lines"), "src/a.ts");
    assert.equal(compactTarget("file:///repo/src/a.ts"), "…/src/a.ts");
    assert.equal(formatLiveWait(45), "45ms");
    assert.equal(formatLiveWait(1250), "1.3s");
    assert.equal(extractRawString({ raw: "echo hi" }), "echo hi");
    assert.equal(extractScopeToken({ marks: [10, 20] }), "<10,20>");
    assert.equal(spanLength([10, 20]), 11);
    assert.equal(receiptCountFor("read", { range: { returned: [1, 2] } }), 2);

    const presenter = new SessionPresenter({
        workspaceName: "ws",
        sessionName: "main",
        model: "fast",
        yolo: false,
    });
    assert.equal(presenter.buildStatusBar().formattedStatusLine, "idle · fast · ↓0 ↑0");

    // Parked wait countdown shows "updates in <remaining>" while future, then "updates due" once expired ({§cli-session-status})
    presenter.ingestMeta({
        plurnk: {
            status: {
                lifecycle: "parked",
                waitUntil: Date.now() + 20_000,
            },
        },
    });
    const futureBar = presenter.buildStatusBar();
    assert.match(futureBar.formattedStatusLine, /updates in (?:19|20)s/u);

    presenter.ingestMeta({
        plurnk: {
            status: {
                lifecycle: "parked",
                waitUntil: Date.now() - 5_000,
            },
        },
    });
    const dueBar = presenter.buildStatusBar();
    assert.match(dueBar.formattedStatusLine, /updates due/u);

    // Gauge carrying loopId/loopSeq followed by null on the same binding emits history_lost warning notice ({§cli-workspaces-and-sessions})
    presenter.ingestMeta({
        plurnk: {
            status: {
                loopId: 7,
                loopSeq: 3,
            },
        },
    });
    assert.equal(presenter.consumeHistoryLostFrame(), null);

    const lostFrames = presenter.apply({
        sessionUpdate: "usage_update",
        used: 0,
        size: 1000,
        _meta: {
            plurnk: {
                status: {
                    loopId: null,
                    loopSeq: null,
                },
            },
        },
    });
    assert.equal(lostFrames.length, 1);
    assert.equal(lostFrames[0]?.kind, "notice");
    if (lostFrames[0]?.kind === "notice") {
        assert.equal(lostFrames[0].severity, "warning");
        assert.equal(lostFrames[0].title, "client:session:history_lost");
        assert.match(lostFrames[0].formatted, /⚠️  The daemon holds no history for this session\./u);
    }

    // Starting a new loop resets turns from the previous loop's turnCount and advances per turn ({§cli-session-status})
    presenter.apply({
        sessionUpdate: "state_update",
        state: "idle",
        stopReason: "end_turn",
        _meta: {
            plurnk: {
                loopSeq: 32,
                terminal: {
                    status: 200,
                    turnCount: 14,
                },
            },
        },
    });
    assert.equal(presenter.loopSeq, 32);
    assert.equal(presenter.turns, 14);

    presenter.apply({
        sessionUpdate: "notice",
        severity: "info",
        title: "engine:lifecycle:loop_status",
        _meta: {
            plurnk: {
                notice: {
                    source: "engine:lifecycle",
                    kind: "loop_status",
                    status: 102,
                    loopSeq: 33,
                    packetCount: 0,
                },
            },
        },
    });
    assert.equal(presenter.loopSeq, 33);
    assert.equal(presenter.turns, 1);

    presenter.apply({
        sessionUpdate: "notice",
        severity: "info",
        title: "engine:turn:turn_awaiting_model",
        _meta: {
            plurnk: {
                notice: {
                    source: "engine:turn",
                    kind: "turn_awaiting_model",
                },
            },
        },
    });
    assert.equal(presenter.turns, 1);

    presenter.apply({
        sessionUpdate: "notice",
        severity: "info",
        title: "engine:turn:turn_awaiting_model",
        _meta: {
            plurnk: {
                notice: {
                    source: "engine:turn",
                    kind: "turn_awaiting_model",
                },
            },
        },
    });
    assert.equal(presenter.turns, 2);

    // wait outcome renders attrs.waiting ("30s") and 102 rawOutput.detail ({§cli-rendering})
    const wait202 = presenter.apply({
        sessionUpdate: "tool_call_update",
        toolCallId: "33/2/1",
        name: "wait",
        title: "wait",
        status: "completed",
        _meta: {
            plurnk: {
                op: "wait",
                status: 202,
                attrs: { waiting: 30 },
            },
        },
    });
    assert.equal(wait202[0]?.kind, "tool_call");
    if (wait202[0]?.kind === "tool_call") {
        assert.equal(wait202[0].glyph, "⏳");
        assert.equal(wait202[0].outcome, "30s");
    }

    const wait102 = presenter.apply({
        sessionUpdate: "tool_call_update",
        toolCallId: "33/2/2",
        name: "wait",
        title: "wait",
        status: "completed",
        rawOutput: { status: 102, detail: "Nothing is in flight. Continuing." },
        _meta: {
            plurnk: {
                op: "wait",
                status: 102,
            },
        },
    });
    assert.equal(wait102[0]?.kind, "tool_call");
    if (wait102[0]?.kind === "tool_call") {
        assert.equal(wait102[0].outcome, "Nothing is in flight. Continuing.");
    }
    assert.equal(presenter.doing, null, "wait must clear presenter.doing instead of lingering in the status bar");
    assert.doesNotMatch(presenter.lastStatusLine, /\bwait\b/u);

    // Unnamed work/fork falls back to attrs.session, and replay sh falls back to receipt content ({§cli-rendering})
    const unnamedWork = presenter.apply({
        sessionUpdate: "tool_call_update",
        toolCallId: "33/2/3",
        name: "work",
        title: "work",
        status: "completed",
        rawInput: { body: "Check tests" },
        _meta: {
            plurnk: {
                op: "work",
                status: 200,
                attrs: { session: "work-1" },
            },
        },
    });
    assert.equal(unnamedWork[0]?.kind, "tool_call");
    if (unnamedWork[0]?.kind === "tool_call") {
        assert.equal(unnamedWork[0].target, "session://work-1");
        assert.deepEqual(unnamedWork[0].contentLines, ["Check tests"]);
    }

    const replaySh = presenter.apply({
        sessionUpdate: "tool_call_update",
        toolCallId: "33/2/4",
        name: "sh",
        title: "sh",
        status: "completed",
        rawInput: { body: "echo replayed" },
        content: [{ type: "content", content: { type: "text", text: "replayed\n" } }],
        _meta: {
            plurnk: {
                op: "sh",
                status: 200,
            },
        },
    });
    assert.equal(replaySh[0]?.kind, "tool_call");
    if (replaySh[0]?.kind === "tool_call") {
        assert.deepEqual(replaySh[0].contentLines, []);
        assert.deepEqual(replaySh[0].outputLines, []);
    }

    // resetSessionHistory clears rendered coordinates so switching sessions or /loop renders 33/2/4 again ({§cli-sessions-topology})
    assert.equal(
        presenter.apply({
            sessionUpdate: "tool_call_update",
            toolCallId: "33/2/4",
            name: "sh",
            status: "completed",
        }).length,
        0,
    );
    presenter.resetSessionHistory();
    assert.equal(
        presenter.apply({
            sessionUpdate: "tool_call_update",
            toolCallId: "33/2/4",
            name: "sh",
            status: "completed",
        })[0]?.kind,
        "tool_call",
    );

    // Unfinished in_progress tool calls flush before status_bar when loop terminates early ({§cli-rendering})
    presenter.apply({
        sessionUpdate: "tool_call_update",
        toolCallId: "33/2/5",
        name: "sh",
        title: "sh",
        status: "in_progress",
        rawInput: { body: "sleep 60" },
        _meta: {
            plurnk: {
                id: 99,
                op: "sh",
                status: 202,
            },
        },
    });
    const abortedIdle = presenter.apply({
        sessionUpdate: "state_update",
        state: "idle",
        stopReason: "cancelled",
        _meta: {
            plurnk: {
                terminal: { status: 499, turnCount: 2 },
            },
        },
    });
    assert.equal(abortedIdle[0]?.kind, "tool_call");
    if (abortedIdle[0]?.kind === "tool_call") {
        assert.equal(abortedIdle[0].toolCallId, "33/2/5");
        assert.equal(abortedIdle[0].status, "failed");
        assert.equal(abortedIdle[0].statusCode, 499);
    }
    assert.equal(abortedIdle[1]?.kind, "status_bar");
});

test("{§cli-session-status} {§cli-markdown-projection}: aggregate spend preservation across 499/parked loops, unknown spend markers, and turn-boundary reasoning retirement", () => {
    // Active lifecycles outrank a prior terminal status code ({§cli-session-status})
    assert.equal(lifecycleGlyphFor("running", 499), "⌛︎");
    assert.equal(lifecycleGlyphFor("parked", 499), "💤");
    assert.equal(lifecycleGlyphFor("queued", 500), "⏳");
    assert.equal(lifecycleGlyphFor("requires_action", 499), "💤");
    assert.equal(lifecycleGlyphFor("cancelled", 499), "🛑");
    assert.equal(lifecycleGlyphFor("failed", 500), "❌");

    // Partial and wholly unknown spend markers ({§cli-session-status})
    assert.equal(formatUsdSpend("1.25", { hasUnknownCost: true }), "$1.2500 + ?");
    assert.equal(formatUsdSpend(null, { hasUnknownCost: true }), "$?");
    assert.equal(formatUsdSpend("0", { hasUnknownCost: true }), "$?");
    assert.equal(formatUsdSpend("0", { hasUnknownCost: false }), null);

    const presenter = new SessionPresenter({
        workspaceName: "plurnk-service",
        sessionName: "service",
        model: "argon",
    });

    // Attach to a session with existing spend ($5.0000, 10k in / 2k out)
    presenter.ingestMeta({
        plurnk: {
            status: {
                lifecycle: "idle",
                loopSeq: 4,
                model: { alias: "argon", effort: "adaptive", effortSource: "default" },
                spend: {
                    requests: 5,
                    usage: { inputTokens: 10_000, outputTokens: 2_000 },
                    costUsd: "5",
                    knownCostUsd: "5",
                },
            },
        },
    });
    assert.equal(presenter.inputTokens, 10_000);
    assert.equal(presenter.outputTokens, 2_000);
    assert.equal(presenter.costUsd, "5");

    // Loop 5 runs and is cancelled (499) after accruing $0.5000: session spend is preserved on the 499 bar
    presenter.apply({
        sessionUpdate: "state_update",
        state: "idle",
        stopReason: "cancelled",
        _meta: {
            plurnk: {
                loopSeq: 5,
                terminal: {
                    status: 499,
                    turnCount: 1,
                    usage: {
                        accounting: {
                            requests: 1,
                            usage: { inputTokens: 2_000, outputTokens: 500 },
                            costUsd: "0.5",
                        },
                    },
                },
            },
        },
    });
    assert.equal(presenter.lastLoopStatus, 499);
    assert.equal(presenter.inputTokens, 12_000);
    assert.equal(presenter.outputTokens, 2_500);
    assert.equal(presenter.costUsd, "5.5");
    const cancelledBar = presenter.buildStatusBar(1000);
    assert.equal(cancelledBar.lifecycleGlyph, "🛑");
    assert.match(cancelledBar.formattedStatusLine, /^🛑 {2}· argon\(adaptive\) · 1\.0s · ↓12k ↑2\.5k · \$5\.5000/u);

    // Loop 6 starts and streams reasoning on Turn 1, then parks on WAIT (status 202):
    // lastLoopStatus (499) is cleared, glyph becomes ⌛︎ then 💤, reasoning retires, and spend remains visible
    presenter.apply({
        sessionUpdate: "notice",
        severity: "info",
        title: "engine:turn:turn_awaiting_model",
        _meta: {
            plurnk: {
                notice: { source: "engine:turn", kind: "turn_awaiting_model" },
            },
        },
    });
    assert.equal(presenter.lastLoopStatus, null);
    assert.match(presenter.buildStatusBar(2000).formattedStatusLine, /^⌛︎ {2}· argon\(adaptive\) · 2\.0s · ↓12k ↑2\.5k · \$5\.5000 · awaiting model/u);

    presenter.apply({
        sessionUpdate: "agent_thought_chunk",
        messageId: "thought-1",
        content: { type: "text", text: "Thinking on turn 1" },
    });
    assert.equal(presenter.reasoningLines.length, 1);

    const genFrames = presenter.apply({
        sessionUpdate: "notice",
        severity: "info",
        title: "engine:turn:turn_generated",
        _meta: {
            plurnk: {
                notice: {
                    source: "engine:turn",
                    kind: "turn_generated",
                    accounting: {
                        requests: 1,
                        inputTokens: 3_000,
                        outputTokens: 500,
                        costUsd: "0.75",
                    },
                },
            },
        },
    });
    assert.equal(genFrames[0]?.kind, "reasoning_retired");
    assert.equal(presenter.reasoningLines.length, 0);

    const parkFrames = presenter.apply({
        sessionUpdate: "notice",
        severity: "info",
        title: "engine:lifecycle:loop_status",
        _meta: {
            plurnk: {
                notice: {
                    source: "engine:lifecycle",
                    kind: "loop_status",
                    status: 202,
                    loopSeq: 6,
                    packetCount: 1,
                    waitUntil: Date.now() + 11_000,
                },
            },
        },
    });
    assert.equal(parkFrames[0]?.kind, "status_update");
    if (parkFrames[0]?.kind === "status_update") {
        assert.equal(parkFrames[0].status.lifecycle, "parked");
        assert.equal(parkFrames[0].status.lifecycleGlyph, "💤");
        assert.match(
            parkFrames[0].status.formattedStatusLine,
            /^💤 {2}· argon\(adaptive\) · [^·]+ · ↓15k ↑3k · \$6\.2500 · updates in (?:10|11)s/u,
        );
    }

    // Partial unknown spend from an unpriced subagent turn appends "+ ?" to the known USD total
    presenter.ingestMeta({
        plurnk: {
            status: {
                spend: {
                    requests: 7,
                    usage: { inputTokens: 18_000, outputTokens: 4_000 },
                    costUsd: null,
                    knownCostUsd: "6.25",
                },
            },
        },
    });
    presenter.apply({
        sessionUpdate: "state_update",
        state: "running",
        background: [
            {
                type: "terminal",
                terminalId: "term:605",
                _meta: {
                    plurnk: {
                        entryId: 605,
                        sessionId: 1,
                        target: "exec:///sh/605",
                        loopSeq: 6,
                        turnSeq: 1,
                        sequence: 5,
                    },
                },
            },
        ],
    });
    assert.match(presenter.buildStatusBar(5000).formattedStatusLine, /↓18k ↑4k · \$6\.2500 \+ \?/u);
    assert.equal(presenter.isOpenStream("6/1/5"), true);
    assert.equal(presenter.isOpenStream("6/1/9", "exec:///sh/605"), true);
    assert.equal(presenter.isOpenStream("6/1/9", "exec:///sh/other"), false);

    // An open stream (status: "in_progress") is NOT fabricated as completed when state_update: "idle" (status 200/202) arrives;
    // it renders once when stream/concluded (status: "completed") arrives ({§cli-session-status}, {§cli-problems-and-notices}).
    presenter.apply({
        sessionUpdate: "tool_call_update",
        toolCallId: "6/1/5",
        name: "sh",
        title: "sh",
        status: "in_progress",
        rawInput: { body: "echo stream-body" },
        _meta: {
            plurnk: {
                id: 605,
                op: "sh",
                status: 200,
                attrs: { stream: "exec:///sh/605" },
            },
        },
    });
    const okIdleFrames = presenter.apply({
        sessionUpdate: "state_update",
        state: "idle",
        stopReason: "end_turn",
        _meta: {
            plurnk: {
                loopSeq: 6,
                terminal: { status: 200, turnCount: 2 },
            },
        },
    });
    assert.equal(
        okIdleFrames.some((f) => f.kind === "tool_call"),
        false,
        "state_update: idle (status 200) must never fabricate completions for unsettled in_progress calls",
    );
    const concludedFrames = presenter.apply({
        sessionUpdate: "tool_call_update",
        toolCallId: "6/1/5",
        name: "sh",
        title: "sh",
        status: "completed",
        content: [{ type: "content", content: { type: "text", text: "stream-body\n" } }],
        _meta: {
            plurnk: {
                id: 605,
                op: "sh",
                status: 200,
            },
        },
    });
    assert.equal(concludedFrames.length, 1);
    assert.equal(concludedFrames[0]?.kind, "tool_call");
    if (concludedFrames[0]?.kind === "tool_call") {
        assert.equal(concludedFrames[0].toolCallId, "6/1/5");
        assert.deepEqual(concludedFrames[0].contentLines, []);
        assert.deepEqual(concludedFrames[0].outputLines, []);
    }

    // Out-of-order terminal_update (exitStatus) arriving before tool_call_update (in_progress) settles the stream immediately
    // and prevents it from loitering in activeLiveEntries or being resurrected by a stale state_update.background snapshot ({§cli-rendering}, {§cli-session-status}, #240).
    presenter.apply({
        sessionUpdate: "terminal_update",
        terminalId: "term:701",
        status: "completed",
        exitStatus: { exitCode: 0, signal: null },
        _meta: {
            plurnk: {
                entryId: 701,
                target: "gitea://1",
            },
        },
    });
    const racedFrames = presenter.apply({
        sessionUpdate: "tool_call_update",
        toolCallId: "6/2/1",
        name: "gitea",
        title: "gitea (list_my_repos) — List my Gitea repositories",
        status: "in_progress",
        rawInput: { target: { raw: "list_my_repos" }, body: '{"page":1}', aside: "List my Gitea repositories" },
        _meta: {
            plurnk: {
                id: 702,
                op: "gitea",
                status: 202,
                turnSeq: 2,
                attrs: { stream: "gitea://1", aside: "List my Gitea repositories" },
            },
        },
    });
    assert.equal(racedFrames.length, 1);
    assert.equal(racedFrames[0]?.kind, "tool_call");
    if (racedFrames[0]?.kind === "tool_call") {
        assert.equal(racedFrames[0].toolCallId, "6/2/1");
        assert.equal(racedFrames[0].status, "completed");
        assert.equal(racedFrames[0].statusCode, 200);
        assert.equal(racedFrames[0].fields, "{page}");
        assert.deepEqual(racedFrames[0].contentLines, []);
        assert.deepEqual(racedFrames[0].outputLines, []);
    }
    presenter.apply({
        sessionUpdate: "state_update",
        state: "running",
        background: [
            {
                type: "terminal",
                terminalId: "term:701",
                _meta: {
                    plurnk: {
                        entryId: 701,
                        sessionId: 1,
                        target: "gitea://1",
                        loopSeq: 6,
                        turnSeq: 2,
                        sequence: 1,
                    },
                },
            },
        ],
    });
    assert.equal(
        presenter.activeLiveEntries.some((e) => e.target === "gitea://1"),
        false,
        "concluded stream must not loiter in activeLiveEntries or be resurrected by a stale gauge",
    );

    // Trailing state_update: running with status.lifecycle: "parked" preserves parked state and clears doing ({§cli-session-status}, #240).
    presenter.doing = { phase: "working", since: Date.now(), op: "wait", target: null };
    presenter.lifecycle = "requires_action";
    presenter.apply({
        sessionUpdate: "tool_call_update",
        toolCallId: "6/2/2",
        name: "wait",
        title: "wait",
        status: "completed",
        rawInput: { seconds: 15 },
        _meta: { plurnk: { op: "wait", status: 200, attrs: { waiting: 15 } } },
    });
    assert.equal(presenter.doing, null, "wait must clear doing even when lifecycle was requires_action");
    const parkedStateFrames = presenter.apply({
        sessionUpdate: "state_update",
        state: "running",
        _meta: {
            plurnk: {
                status: {
                    lifecycle: "parked",
                    waitUntil: Date.now() + 15_000,
                },
            },
        },
    });
    assert.equal(parkedStateFrames[0]?.kind, "status_update");
    if (parkedStateFrames[0]?.kind === "status_update") {
        assert.equal(parkedStateFrames[0].status.lifecycle, "parked");
        assert.equal(parkedStateFrames[0].status.lifecycleGlyph, "💤");
        assert.equal(presenter.doing, null);
        assert.match(parkedStateFrames[0].status.formattedStatusLine, /updates in (?:14|15)s/u);
    }

    // Model note rows render with 🗒️ and preserve asides ({§cli-rendering}).
    const noteFrames = presenter.apply({
        sessionUpdate: "tool_call_update",
        toolCallId: "6/2/note-1",
        name: "note",
        title: "note — observation",
        status: "completed",
        rawInput: { aside: "observation", body: "Body for note" },
        _meta: { plurnk: { op: "note", status: 200, attrs: { aside: "observation" } } },
    });
    assert.equal(noteFrames[0]?.kind, "tool_call");
    if (noteFrames[0]?.kind === "tool_call") {
        assert.equal(noteFrames[0].glyph, "🗒️");
        assert.equal(noteFrames[0].aside, "observation");
        assert.equal(noteFrames[0].noteBody, "Body for note");
    }

    // ACP plan_update / plan_removed notifications emit no duplicate waterfall frames ({§cli-rendering}).
    const planFrames = presenter.apply({
        sessionUpdate: "plan_update",
        plan: {
            type: "items",
            planId: "plan",
            entries: [
                { content: "Step 1", priority: "medium", status: "completed" },
                { content: "Step 2", priority: "medium", status: "in_progress" },
            ],
        },
        _meta: { plurnk: { loopSeq: 6, turnSeq: 2 } },
    });
    assert.deepEqual(planFrames, []);

    const removedFrames = presenter.apply({
        sessionUpdate: "plan_removed",
        planId: "plan",
    });
    assert.deepEqual(removedFrames, []);

    // #live reserves strictly 3 reasoning lines + 1 activity line ({§cli-rendering}, {§cli-session-status}).
    const tail = new TailText(() => 3);
    tail.setReserved(true);
    tail.setText("💭 Thinking...");
    tail.setActivity("⚙️  sh (stream://1) 2s");
    const liveLines = tail.render(80).map((l) => stripVTControlCharacters(l));
    assert.deepEqual(liveLines, [
        "💭 Thinking...",
        "",
        "",
        "⚙️  sh (stream://1) 2s",
    ]);

    // Fresh session with status.model === null falls back to active provider in _meta.plurnk.providers
    // and preserves configOptions model on config_option_update ({§cli-model-selection}, #243).
    const freshPresenter = new SessionPresenter({
        workspaceName: "sqlrite",
        sessionName: "session1",
        model: "default",
    });
    freshPresenter.ingestMeta({
        plurnk: {
            status: {
                model: null,
                childModel: null,
            },
            providers: [
                {
                    alias: "rtx5070",
                    provider: "vllm",
                    model: "qwen3-coder",
                    effort: "medium",
                    effortSource: "default",
                    active: true,
                },
            ],
        },
    });
    assert.equal(freshPresenter.model, "rtx5070");
    assert.equal(freshPresenter.effort, "medium");
    assert.equal(freshPresenter.effortSource, "default");
    assert.match(freshPresenter.buildStatusBar().formattedStatusLine, /idle · rtx5070\(medium\) · ↓0 ↑0/u);

    freshPresenter.apply({
        sessionUpdate: "config_option_update",
        configOptions: [
            {
                configId: "model",
                name: "Model",
                type: "select",
                currentValue: "rtx5070",
                options: [{ value: "rtx5070", name: "rtx5070" }],
            },
            {
                configId: "mode",
                name: "Approval Policy",
                type: "select",
                currentValue: "accept",
                options: [
                    { value: "review", name: "Review" },
                    { value: "accept", name: "Accept" },
                    { value: "reject", name: "Reject" },
                ],
            },
        ],
        _meta: {
            plurnk: {
                status: {
                    model: null,
                    childModel: null,
                },
            },
        },
    });
    assert.equal(freshPresenter.model, "rtx5070");
    assert.equal(freshPresenter.yolo, true);

    freshPresenter.apply({
        sessionUpdate: "config_option_update",
        configOptions: [
            {
                configId: "mode",
                name: "Approval Policy",
                type: "select",
                currentValue: "reject",
                options: [
                    { value: "review", name: "Review" },
                    { value: "accept", name: "Accept" },
                    { value: "reject", name: "Reject" },
                ],
            },
        ],
    });
    assert.equal(freshPresenter.yolo, false);

    // Durable server `configOptions` `mode` is authoritative over initial constructor option (no split-brain shadow state).
    const convergedModePresenter = new SessionPresenter({
        workspaceName: "alpha",
        sessionName: "session1",
        yolo: true,
        initialConfigOptions: [
            {
                configId: "mode",
                name: "Approval Policy",
                type: "select",
                currentValue: "review",
                options: [
                    { value: "review", name: "Review" },
                    { value: "accept", name: "Accept" },
                    { value: "reject", name: "Reject" },
                ],
            },
        ],
    });
    assert.equal(convergedModePresenter.yolo, false);

    freshPresenter.ingestMeta({
        plurnk: {
            status: {
                model: null,
                childModel: null,
            },
            providers: [
                {
                    alias: "rtx5070",
                    provider: "vllm",
                    model: "qwen3-coder",
                    active: false,
                },
            ],
        },
    });
    assert.equal(freshPresenter.model, "none");
    assert.equal(freshPresenter.effort, null);
    assert.equal(freshPresenter.effortSource, null);

    // kill renders as a single-line 🗑️ receipt without body preview ({§cli-rendering}).
    const killTarget = "log:///67/[1-2]/*/{read,gitea,sh,emission,reasoning}";
    const killFrames = presenter.apply({
        sessionUpdate: "tool_call_update",
        toolCallId: "67/2/6",
        name: "kill",
        title: `kill (${killTarget}) — retire loop 67 status check transcripts`,
        status: "completed",
        locations: [{ path: killTarget }],
        rawInput: {
            target: { raw: killTarget },
            aside: "retire loop 67 status check transcripts",
        },
        _meta: {
            plurnk: {
                id: 6706,
                coordinate: "67/2/6",
                op: "kill",
                origin: "model",
                status: 200,
            },
        },
    });
    assert.equal(killFrames.length, 1);
    assert.equal(killFrames[0]?.kind, "tool_call");
    if (killFrames[0]?.kind === "tool_call") {
        assert.equal(killFrames[0].glyph, "🗑️");
        assert.equal(killFrames[0].op, "kill");
        assert.equal(killFrames[0].target, killTarget);
        assert.equal(killFrames[0].aside, "retire loop 67 status check transcripts");
        assert.deepEqual(killFrames[0].contentLines, []);
        const renderedKill = stripVTControlCharacters(
            renderOperationBlock({
                glyph: killFrames[0].glyph,
                op: killFrames[0].op,
                title: killFrames[0].title,
                target: killFrames[0].target,
                scope: killFrames[0].scope,
                destination: killFrames[0].destination,
                pattern: killFrames[0].pattern,
                count: killFrames[0].count,
                aside: killFrames[0].aside,
                status: killFrames[0].status,
                statusCode: killFrames[0].statusCode,
                outcome: killFrames[0].outcome,
                contentLines: killFrames[0].contentLines,
                outputLines: killFrames[0].outputLines,
                coordinate: killFrames[0].toolCallId,
                columns: 160,
            }),
        );
        assert.equal(
            renderedKill,
            `🗑️  (${killTarget}) retire loop 67 status check transcripts`,
        );
    }
});

test("{§cli-invocation} {§cli-session-status} {§cli-rendering}: SessionPresenter operates on pure ACPv2 updates without _meta.plurnk (#252)", () => {
    const presenter = new SessionPresenter({
        workspaceName: "default",
        sessionName: "session1",
        model: "fast",
    });

    // 1. session_info_update updates workspaceName and sessionName from standard title
    const infoFrames = presenter.apply({
        sessionUpdate: "session_info_update",
        title: "acme#worker",
    });
    assert.equal(presenter.workspaceName, "acme");
    assert.equal(presenter.sessionName, "worker");
    assert.equal(infoFrames[0]?.kind, "status_update");

    // 2. usage_update without _meta.plurnk updates curationWeight, curationBudget, and costUsd across turns
    presenter.apply({
        sessionUpdate: "usage_update",
        used: 1200,
        size: 10000,
        cost: { amount: 0.0125, currency: "USD" },
    });
    assert.equal(presenter.curationWeight, 1200);
    assert.equal(presenter.curationBudget, 10000);
    assert.equal(presenter.costUsd, "0.0125");

    presenter.apply({
        sessionUpdate: "usage_update",
        used: 3400,
        size: 10000,
        cost: { amount: 0.0375, currency: "USD" },
    });
    assert.equal(presenter.curationWeight, 3400);
    assert.equal(presenter.curationBudget, 10000);
    assert.equal(presenter.costUsd, "0.0375");

    // 3. Standard messageId and toolCallId coordinates advance loopSeq and turns without _meta.plurnk
    presenter.markTurnStart();
    presenter.apply({
        sessionUpdate: "agent_thought_chunk",
        messageId: "3/1/reasoning",
        content: { type: "text", text: "Thinking turn 1" },
    });
    assert.equal(presenter.loopSeq, 3);
    assert.equal(presenter.turns, 1);

    const toolFrames = presenter.apply({
        sessionUpdate: "tool_call_update",
        toolCallId: "3/2/1",
        name: "read",
        title: "read (workspace:///README.md)",
        status: "completed",
        locations: [{ path: "workspace:///README.md" }],
    });
    assert.equal(presenter.loopSeq, 3);
    assert.equal(presenter.turns, 2);
    assert.equal(toolFrames.find((f) => f.kind === "tool_call")?.op, "read");

    const replyFrames = presenter.apply({
        sessionUpdate: "agent_message_chunk",
        messageId: "3/2/2",
        content: { type: "text", text: "All done." },
    });
    assert.equal(replyFrames.find((f) => f.kind === "reply_chunk")?.text, "All done.");

    // 4. Live token_usage and usage_update.cumulativeUsage report standard token counts without _meta.plurnk, and idle state_update preserves multi-turn count
    const tokenFrames = presenter.apply({
        sessionUpdate: "token_usage",
        model: "claude-sonnet-4-6",
        usage: {
            inputTokens: 200,
            outputTokens: 40,
            totalTokens: 240,
        },
    });
    assert.equal(tokenFrames.find((f) => f.kind === "status_update")?.status.inputTokens, 200);
    assert.equal(presenter.inputTokens, 200);
    assert.equal(presenter.outputTokens, 40);

    presenter.apply({
        sessionUpdate: "usage_update",
        used: 3800,
        size: 10000,
        cumulativeUsage: {
            inputTokens: 450,
            outputTokens: 90,
            totalTokens: 540,
        },
    });
    assert.equal(presenter.inputTokens, 450);
    assert.equal(presenter.outputTokens, 90);

    const idleFrames = presenter.apply({
        sessionUpdate: "state_update",
        state: "idle",
        stopReason: "end_turn",
    });
    const bar = idleFrames.find((f) => f.kind === "status_bar");
    assert.ok(bar && bar.kind === "status_bar");
    assert.equal(bar.turns, 2);
    assert.equal(bar.loopInputTokens, 450);
    assert.equal(bar.loopOutputTokens, 90);
    assert.equal(presenter.inputTokens, 450);
    assert.equal(presenter.outputTokens, 90);

    // 5. Custom _plurnk_telemetry SessionUpdate routes workspace state and engine turn progress (including turn_queued -> turn_awaiting_model) to the status bar
    const queuedFrames = presenter.apply({
        sessionUpdate: "_plurnk_telemetry",
        _meta: {
            plurnk: {
                workspace: {
                    id: 13,
                    name: "gookie",
                    projectRoot: "/tmp/gookie",
                    projectLabel: "~/gookie",
                },
                notice: {
                    source: "engine:turn",
                    kind: "turn_queued",
                    queuePosition: 2,
                    queueDepth: 4,
                    activeCount: 1,
                    laneLimit: 1,
                },
            },
        },
    });
    assert.equal(presenter.workspaceName, "gookie");
    assert.equal(presenter.lifecycle, "queued");
    assert.equal(queuedFrames[0]?.kind, "status_update");
    assert.match(presenter.buildStatusBar(1500).formattedStatusLine, /^⏳ {2}.*queued \(#2\/4\)/u);

    const telemetryFrames = presenter.apply({
        sessionUpdate: "_plurnk_telemetry",
        _meta: {
            plurnk: {
                notice: {
                    source: "engine:turn",
                    kind: "turn_awaiting_model",
                },
            },
        },
    });
    assert.equal(presenter.lifecycle, "running");
    assert.equal(telemetryFrames[0]?.kind, "status_update");
    if (telemetryFrames[0]?.kind === "status_update") {
        assert.equal(telemetryFrames[0].newTurn, true);
    }
    assert.match(presenter.buildStatusBar(2000).formattedStatusLine, /^⌛︎ {2}.*awaiting model/u);
});

test("{§cli-conformance} {§cli-term-mode} {§cli-sessions-topology}: SessionPresenter handles replay_complete boundary and projects prompt_suggestions_update lifecycle", () => {
    const presenter = new SessionPresenter({
        workspaceName: "alpha",
        sessionName: "session1",
        model: "fast",
    });

    presenter.setHistoryReplay(true);
    const ignoredDuringReplay = presenter.apply({
        sessionUpdate: "prompt_suggestions_update",
        suggestions: [{ prompt: [{ type: "text", text: "Stale replay suggestion" }] }],
    });
    assert.deepEqual(ignoredDuringReplay, []);
    assert.deepEqual(presenter.promptSuggestions, []);

    const replayDoneFrames = presenter.apply({
        sessionUpdate: "replay_complete",
    });
    assert.deepEqual(replayDoneFrames, []);

    const liveSuggestionFrames = presenter.apply({
        sessionUpdate: "prompt_suggestions_update",
        suggestions: [
            {
                prompt: [
                    { type: "text", text: "Run " },
                    { type: "skill", name: "triage" },
                    { type: "text", text: " now" },
                ],
            },
            {
                prompt: [{ type: "text", text: "Explain failure" }],
            },
        ],
    });
    assert.deepEqual(liveSuggestionFrames, [
        {
            kind: "prompt_suggestions",
            suggestions: ["Run $triage now", "Explain failure"],
        },
    ]);
    assert.deepEqual(presenter.promptSuggestions, ["Run $triage now", "Explain failure"]);

    presenter.apply({
        sessionUpdate: "state_update",
        state: "running",
    });
    assert.deepEqual(presenter.promptSuggestions, []);

    const budgetFrames = presenter.apply({
        sessionUpdate: "notice",
        severity: "warning",
        title: "engine:capacity:budget_exceeded",
        description: "Context exceeds budget. YOU MUST ONLY kill, move or note this turn.",
        _meta: {
            plurnk: {
                notice: {
                    source: "engine:capacity",
                    kind: "budget_exceeded",
                    level: "warn",
                    message: "Context exceeds budget. YOU MUST ONLY kill, move or note this turn.",
                },
            },
        },
    });
    assert.equal(budgetFrames.length, 1);
    assert.equal(budgetFrames[0]?.kind, "tool_call");
    if (budgetFrames[0]?.kind === "tool_call") {
        assert.equal(budgetFrames[0].glyph, "📌");
        assert.equal(budgetFrames[0].op, "info");
        assert.equal(budgetFrames[0].statusCode, 200);
        assert.equal(budgetFrames[0].outcome, "curating context");
    }
});

test("SessionPresenter preserves stream aside and openedAt across live tool_call_update and cold state_update.background hydration ({§cli-rendering}, {§cli-session-status})", () => {
    const presenter = new SessionPresenter({ workspaceName: "ws", sessionName: "main" });
    presenter.apply({
        sessionUpdate: "tool_call_update",
        toolCallId: "1/1/1",
        name: "sh",
        title: "sh (exec:///sh/7a559e1f) — launch Plurnk campaign",
        status: "in_progress",
        rawInput: { aside: "launch Plurnk campaign" },
        _meta: {
            plurnk: {
                id: 101,
                op: "sh",
                turnSeq: 1,
                attrs: { stream: "exec:///sh/7a559e1f" },
            },
        },
    });
    presenter.apply({
        sessionUpdate: "notice",
        severity: "info",
        title: "engine:turn:turn_awaiting_model",
        _meta: { plurnk: { notice: { source: "engine:turn", kind: "turn_awaiting_model" } } },
    });
    assert.equal(presenter.activeLiveEntries.length, 1);
    assert.equal(presenter.activeLiveEntries[0]?.aside, "launch Plurnk campaign");

    // Cold-attached presenter receives aside, op, openedAt, and background subagents from state_update.background
    const coldPresenter = new SessionPresenter({ workspaceName: "ws", sessionName: "main" });
    const openedAtIso = "2026-11-16T20:00:00.000Z";
    coldPresenter.apply({
        sessionUpdate: "state_update",
        state: "running",
        background: [
            {
                type: "terminal",
                terminalId: "term:202",
                _meta: {
                    plurnk: {
                        entryId: 202,
                        sessionId: 1,
                        target: "exec:///sh/78eafee4",
                        op: "sh",
                        aside: "launch Bare Pi campaign",
                        openedAt: openedAtIso,
                        loopSeq: 1,
                        turnSeq: 1,
                        sequence: 2,
                    },
                },
            },
            {
                type: "subagent",
                sessionId: "1#scout",
            },
        ],
    });
    assert.equal(coldPresenter.activeLiveEntries.length, 2);
    assert.equal(coldPresenter.activeLiveEntries[0]?.op, "sh");
    assert.equal(coldPresenter.activeLiveEntries[0]?.aside, "launch Bare Pi campaign");
    assert.equal(coldPresenter.activeLiveEntries[0]?.startedAt, Date.parse(openedAtIso));
    assert.equal(coldPresenter.activeChildren, 1);

    coldPresenter.apply({
        sessionUpdate: "state_update",
        state: "idle",
        stopReason: "end_turn",
        background: [],
    });
    assert.equal(coldPresenter.activeLiveEntries.length, 0);
    assert.equal(coldPresenter.activeChildren, 0);

    // Failed tool_call preserves problem.detail (or problem.title when detail is absent) and distinct problem.diagnostic,
    // without duplicating title, joining sentences with ": ", or inlining model problem.recovery ({§cli-rendering})
    const failedFrames = coldPresenter.apply({
        sessionUpdate: "tool_call_update",
        toolCallId: "1/2/3",
        name: "read",
        title: "read (workspace:///missing.txt)",
        status: "failed",
        rawOutput: {
            problem: {
                title: "Entry not found",
                detail: "No entry exists at workspace:///missing.txt.",
                recovery: "Use find to inspect available paths.",
            },
        },
        _meta: { plurnk: { op: "read", status: 404 } },
    });
    assert.equal(failedFrames[0]?.kind, "tool_call");
    if (failedFrames[0]?.kind === "tool_call") {
        assert.equal(failedFrames[0].outcome, "No entry exists at workspace:///missing.txt.");
    }

    const failedDiagnosticFrames = coldPresenter.apply({
        sessionUpdate: "tool_call_update",
        toolCallId: "1/2/4",
        name: "edit",
        title: "edit (workspace:///app.ts)",
        status: "failed",
        content: [
            {
                type: "content",
                content: { type: "text", text: "Target span could not be applied." },
            },
        ],
        rawOutput: {
            problem: {
                title: "Edit conflict",
                detail: "Target span could not be applied.",
                diagnostic: "L12 col4: anchor mismatch",
                recovery: "Read workspace:///app.ts before retrying edit.",
            },
        },
        _meta: { plurnk: { op: "edit", status: 409 } },
    });
    assert.equal(failedDiagnosticFrames[0]?.kind, "tool_call");
    if (failedDiagnosticFrames[0]?.kind === "tool_call") {
        assert.equal(
            failedDiagnosticFrames[0].outcome,
            "Target span could not be applied. — L12 col4: anchor mismatch",
        );
        assert.deepEqual(
            failedDiagnosticFrames[0].contentLines,
            [],
            "failed edit without authored body must not render problem.detail a second time as previewBody",
        );
    }

    const failedTitleOnlyFrames = coldPresenter.apply({
        sessionUpdate: "tool_call_update",
        toolCallId: "1/2/5",
        name: "work",
        title: "work (session:///helper)",
        status: "failed",
        content: [{ type: "content", content: { type: "text", text: "Worker budget exhausted" } }],
        rawOutput: {
            problem: {
                title: "Worker budget exhausted",
                diagnostic: "worker budget exhausted",
            },
        },
        _meta: { plurnk: { op: "work", status: 429 } },
    });
    assert.equal(failedTitleOnlyFrames[0]?.kind, "tool_call");
    if (failedTitleOnlyFrames[0]?.kind === "tool_call") {
        assert.equal(failedTitleOnlyFrames[0].outcome, "Worker budget exhausted");
        assert.deepEqual(failedTitleOnlyFrames[0].contentLines, []);
    }

    // Elapsed clock seeds from daemon claimedAt / terminatedAt on cold attach ({§cli-session-status})
    const timedPresenter = new SessionPresenter({ workspaceName: "ws", sessionName: "timed" });
    timedPresenter.ingestMeta({
        plurnk: {
            loopSeq: 1,
            status: {
                lifecycle: "completed",
                loopId: 1,
                loopSeq: 1,
                claimedAt: "2026-11-23T00:00:00.000Z",
                terminatedAt: "2026-11-23T00:00:04.200Z",
            },
        },
    });
    assert.match(timedPresenter.buildStatusBar().formattedStatusLine, /4\.2s/u);

    // extractMessageActor decodes URI components on message://, excludes _plurnk, and extracts schedule:<alias>
    assert.equal(extractMessageActor({ source: "message://ws/alice%40example.com_a1b" }), "alice@example.com");
    assert.equal(extractMessageActor({ source: "message://ws/_plurnk_a1b" }), null);
    assert.equal(extractMessageActor({ source: "schedule:///nightly-check" }), "schedule:nightly-check");
});

test("{§cli-rendering}: completed edit renders one compact line with aside and no inline preview while work retains its body preview (#326)", () => {
    const presenter = new SessionPresenter({ workspaceName: "ws", sessionName: "main" });

    const editFrames = presenter.apply({
        sessionUpdate: "tool_call_update",
        toolCallId: "1/1/1",
        name: "edit",
        title: "edit (file:///src/app.ts) — tighten parser",
        status: "completed",
        rawInput: {
            target: "file:///src/app.ts",
            lineMarker: { marks: [10, 14] },
            body: "export const answer = 42;\nexport const extra = true;\n",
        },
        content: [
            {
                type: "content",
                content: { type: "text", text: "@@ -10,2 +10,2 @@\n-old\n+export const answer = 42;" },
            },
        ],
        _meta: { plurnk: { op: "edit", status: 200, attrs: { aside: "tighten parser" } } },
    });
    assert.equal(editFrames.length, 1);
    assert.equal(editFrames[0]?.kind, "tool_call");
    if (editFrames[0]?.kind === "tool_call") {
        assert.equal(editFrames[0].glyph, "📝");
        assert.equal(editFrames[0].aside, "tighten parser");
        assert.deepEqual(editFrames[0].contentLines, [], "edit must not emit an inline preview block");
        assert.deepEqual(editFrames[0].outputLines, []);
    }

    const workFrames = presenter.apply({
        sessionUpdate: "tool_call_update",
        toolCallId: "1/1/2",
        name: "work",
        title: "work (session:///helper) — inspect tests",
        status: "completed",
        rawInput: {
            target: "session:///helper",
            body: "Run the parser suite and report failures.",
        },
        _meta: { plurnk: { op: "work", status: 200, attrs: { aside: "inspect tests" } } },
    });
    assert.equal(workFrames.length, 1);
    assert.equal(workFrames[0]?.kind, "tool_call");
    if (workFrames[0]?.kind === "tool_call") {
        assert.deepEqual(workFrames[0].contentLines, ["Run the parser suite and report failures."]);
    }
});



