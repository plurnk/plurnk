// Standard ACP v2 CLI runner for one-shot prompts, session connection, and interactive dispatch
// ({§cli-invocation}, {§cli-output-channels}, {§cli-subcommands}).

import {
    CreateElicitationRequest,
    SessionUpdate,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { AcpClient } from "./acp-client.ts";
import { contentBlockToText, type AcpMessageItem } from "./acp-session.ts";
import {
    assertSessionAuthority,
    ClientCliError,
    closeClient,
    createNoSessionAuthorityProblem,
    ensureDaemonConnected,
    openCliSession,
    resolveServiceCommand,
    type CliCommonOptions,
    type ClientCliProblem,
} from "./cli-connection.ts";
import { formatShellTurnPrompt } from "@plurnk/plurnk-client-kit";
import { usageError } from "./cli-options.ts";
import {
    createCliElicitationHandler,
    createCliPermissionHandler,
    formatProposalDiffPreview,
    hasRuntimeAcceptanceConfigured,
    matchesRuntimeAcceptance,
    type CliPermissionHandlerOptions,
} from "./cli-permission.ts";
import {
    downloadShareToPath,
    formatConfigOption,
    formatStorageReclaimResult,
    formatStorageStatus,
    formatUsageStatus,
    resolveSessionShareScope,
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
import {
    buildPromptBlocks,
    formatFamilyRows,
    mintGateHash,
    openProcessStreams,
    writeErrorJsonl,
    writeEventJsonl,
    type ClientStreams,
} from "./repl-commands.ts";
import type { runTermViewport as RunTermViewport } from "./term-viewport.ts";

export {
    assertSessionAuthority,
    ClientCliError,
    createCliElicitationHandler,
    createCliPermissionHandler,
    createNoSessionAuthorityProblem,
    downloadShareToPath,
    ensureDaemonConnected,
    formatConfigOption,
    formatFamilyRows,
    formatProposalDiffPreview,
    formatStorageReclaimResult,
    formatStorageStatus,
    formatUsageStatus,
    matchesRuntimeAcceptance,
    openCliSession,
    openProcessStreams,
    resolveServiceCommand,
    resolveSessionShareScope,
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
    type CliCommonOptions,
    type CliPermissionHandlerOptions,
    type ClientCliProblem,
    type ClientStreams,
};

export const runCliPrompt = async (
    promptText: string,
    options: CliCommonOptions,
    customStreams?: Partial<ClientStreams>,
): Promise<number> => {
    const isStreamJson = options.outputFormat === "stream-json";
    const isJsonLike = options.json || isStreamJson;
    const leadingPrompt = promptText.trimStart();
    const isDoubleBang = leadingPrompt.startsWith("!!");
    const isSingleBang = !isDoubleBang && leadingPrompt.startsWith("!");
    if (isSingleBang) {
        if (options.outputSchema !== undefined) {
            throw usageError(
                "Incompatible flags",
                "--output-schema cannot be used with `! <command>` shell execution.",
            );
        }
        const shellCmd = leadingPrompt.slice(1).trim();
        if (shellCmd.length === 0) {
            throw usageError("Empty shell command", "usage: ! <command>");
        }
        const streams = openProcessStreams(customStreams);
        const client = new AcpClient({
            url: options.url,
            credential: options.credential,
            env: options.env,
        });
        try {
            await ensureDaemonConnected(client, options);
            assertSessionAuthority(client);
            const stmt = `plurnk.sh(${JSON.stringify({ command: shellCmd })})`;
            const res = await client.action(
                "op.exec",
                { text: stmt },
                {
                    workspace: options.workspace,
                    session: options.sessionId ?? options.termSession,
                    cwd: options.cwd,
                },
            );
            const first = (res.results ?? [])[0] as
                | {
                      readonly status?: number;
                      readonly exitCode?: number;
                      readonly stdout?: string;
                      readonly stderr?: string;
                      readonly content?: string;
                      readonly problem?: Record<string, unknown>;
                  }
                | undefined;
            if (isJsonLike) {
                streams.stdout.write(`${JSON.stringify(res)}\n`);
            } else {
                const hasChannels = typeof first?.stdout === "string" || typeof first?.stderr === "string";
                if (hasChannels) {
                    if (first?.stdout) streams.stdout.write(first.stdout);
                    if (first?.stderr) streams.stderr.write(first.stderr);
                } else if (typeof first?.content === "string" && first.content.length > 0) {
                    streams.stdout.write(first.content.endsWith("\n") ? first.content : `${first.content}\n`);
                } else if (typeof first?.status === "number" && first.status >= 400) {
                    writeErrorJsonl(streams.stderr, first.problem ?? first);
                }
            }
            const status = typeof first?.status === "number" ? first.status : 200;
            const exitCode = typeof first?.exitCode === "number" ? first.exitCode : 0;
            if (status === 499) return 3;
            if (status >= 400 || exitCode !== 0) return 4;
            return 0;
        } finally {
            if (streams.stdin === process.stdin) {
                process.stdin.pause();
            }
            await closeClient(client);
        }
    }
    const shellTurnCmd = isDoubleBang ? leadingPrompt.slice(2).trim() : null;
    if (isDoubleBang && (shellTurnCmd === null || shellTurnCmd.length === 0)) {
        throw usageError("Empty shell command", "usage: !! <command>");
    }
    const streams = openProcessStreams(customStreams);
    const emitLiveEvent = (payload: unknown): void => {
        writeEventJsonl(streams.events, payload);
        if (isStreamJson) {
            writeEventJsonl(streams.stdout, payload);
        }
    };
    const isQuestionPrompt = promptText.trimStart().startsWith("?");
    const effectiveYolo = isQuestionPrompt ? false : options.yolo;
    const effectiveOptions = isQuestionPrompt ? { ...options, yolo: false } : options;
    let gateSeq = 0;
    let activeSessionId = options.sessionId ?? "session1";
    const stdinIsTTY = Boolean((streams.stdin as { isTTY?: boolean }).isTTY);
    const canElicit = !options.auto && !isJsonLike && stdinIsTTY;
    const canReviewProposals =
        hasRuntimeAcceptanceConfigured(options.env) || (!options.auto && stdinIsTTY);
    const clientTools = [
        ...(canReviewProposals ? ["request_approval"] : []),
        ...(canElicit ? ["question", "mcp_input_required"] : []),
    ];
    const basePermHandler = createCliPermissionHandler(effectiveYolo, {
        env: options.env,
        forceReview: isQuestionPrompt,
        auto: options.auto,
        stdin: streams.stdin,
        stderr: streams.stderr,
        isTTY: stdinIsTTY,
    });
    const baseElicitHandler = canElicit
        ? createCliElicitationHandler({
              stdin: streams.stdin,
              stderr: streams.stderr,
              isTTY: stdinIsTTY,
          })
        : undefined;

    const client = new AcpClient({
        url: options.url,
        credential: options.credential,
        env: options.env,
        onPermissionRequest: async (request, signal) => {
            gateSeq += 1;
            const id = mintGateHash(activeSessionId, "permission", gateSeq);
            emitLiveEvent({
                ...request,
                sessionUpdate: "permission_request",
                id,
                sessionId: activeSessionId,
            });
            const res = await basePermHandler(request, signal);
            emitLiveEvent({
                sessionUpdate: "gate_resolved",
                id,
                outcome: res.outcome,
            });
            return res;
        },
        ...(baseElicitHandler !== undefined
            ? {
                  onElicitationRequest: async (request, signal) => {
                      gateSeq += 1;
                      const id = mintGateHash(activeSessionId, "elicitation", gateSeq);
                      emitLiveEvent({
                          sessionUpdate: "elicitation_request",
                          id,
                          sessionId: activeSessionId,
                          mode: CreateElicitationRequest.isUrl(request) ? "url" : "form",
                          message: request.message,
                          ...(CreateElicitationRequest.isForm(request) ? { requestedSchema: request.requestedSchema } : {}),
                          ...(CreateElicitationRequest.isUrl(request) ? { url: request.url } : {}),
                          ...(request._meta !== undefined ? { _meta: request._meta } : {}),
                      });
                      const res = await baseElicitHandler(request, signal);
                      emitLiveEvent({
                          sessionUpdate: "gate_resolved",
                          id,
                          outcome: res,
                      });
                      return res;
                  },
              }
            : {}),
    });

    try {
        await ensureDaemonConnected(client, effectiveOptions);
        assertSessionAuthority(client);
        let promptDispatched = false;
        let reasoningOpenOnLine = false;
        let turnSettled = false;
        let reportedProblem: Record<string, unknown> | undefined;
        let turnIdleResolve: (() => void) | null = null;
        const turnIdlePromise = new Promise<void>((resolveIdle) => {
            turnIdleResolve = resolveIdle;
        });

        const flushReasoningNewline = (): void => {
            if (reasoningOpenOnLine) {
                streams.reasoning.write("\n");
                reasoningOpenOnLine = false;
            }
        };

        const session = await openCliSession(client, effectiveOptions, (update) => {
            if (!promptDispatched) return;

            if (SessionUpdate.isAgentThoughtChunk(update)) {
                const delta = contentBlockToText(update.content);
                if (delta.length > 0) {
                    streams.reasoning.write(delta);
                    reasoningOpenOnLine = !delta.endsWith("\n");
                }
                if (isStreamJson) {
                    writeEventJsonl(streams.stdout, update);
                }
                return;
            }

            if (SessionUpdate.isAgentMessageChunk(update)) {
                flushReasoningNewline();
                emitLiveEvent(update);
                return;
            }

            if (SessionUpdate.isToolCallUpdate(update)) {
                flushReasoningNewline();
                emitLiveEvent(update);
                return;
            }

            if (SessionUpdate.isNotice(update)) {
                if (update.severity === "error") {
                    const noticeProblem = (
                        update._meta as
                            | {
                                  plurnk?: {
                                      problem?: Record<string, unknown>;
                                  };
                              }
                            | undefined
                    )?.plurnk?.problem;
                    reportedProblem =
                        noticeProblem ?? {
                            type: "https://problems.plurnk.xyz/service/notice",
                            title: update.title || "Error",
                            status: 500,
                            ...(typeof update.description === "string" && update.description.length > 0
                                ? { detail: update.description }
                                : {}),
                        };
                    if (!isJsonLike) {
                        writeErrorJsonl(streams.stderr, update);
                    }
                }
                emitLiveEvent(update);
                return;
            }

            if (SessionUpdate.isStateUpdate(update)) {
                if (update.state === "idle") {
                    turnSettled = true;
                    flushReasoningNewline();
                    const termProblem = (
                        update._meta as
                            | {
                                  plurnk?: {
                                      terminal?: {
                                          problem?: Record<string, unknown>;
                                      };
                                  };
                              }
                            | undefined
                    )?.plurnk?.terminal?.problem;
                    if (termProblem !== undefined) {
                        reportedProblem = termProblem;
                        if (!isJsonLike) {
                            writeErrorJsonl(streams.stderr, termProblem);
                        }
                    }
                    emitLiveEvent(update);
                    turnIdleResolve?.();
                    return;
                }
                emitLiveEvent(update);
                return;
            }

            emitLiveEvent(update);
        });

        activeSessionId = session.sessionId;
        const plurnkInitMeta = (session.meta?.plurnk ?? undefined) as Record<string, unknown> | undefined;
        const wsInit = (plurnkInitMeta?.workspace ?? undefined) as Record<string, unknown> | undefined;
        emitLiveEvent({
            sessionUpdate: "session_bound",
            sessionId: session.sessionId,
            workspace: typeof wsInit?.name === "string" ? wsInit.name : (options.workspace ?? "default"),
            session:
                typeof plurnkInitMeta?.sessionName === "string"
                    ? plurnkInitMeta.sessionName
                    : (options.sessionId ?? "session1"),
            cwd: typeof wsInit?.projectRoot === "string" ? wsInit.projectRoot : (options.projectRoot ?? options.cwd),
            configOptions: session.configOptions,
            availableCommands: session.availableCommands,
            ...(session.meta !== undefined ? { _meta: session.meta } : {}),
        });
        for (const item of session.items) {
            if (item.kind !== "notice") continue;
            const plurnkItem = (item.meta?.plurnk ?? undefined) as
                | { notice?: { source?: string }; problem?: unknown }
                | undefined;
            if (plurnkItem?.notice?.source === "engine:configuration" || plurnkItem?.problem !== undefined) {
                const noticeUpdate: SessionUpdate = {
                    sessionUpdate: "notice",
                    severity: item.severity,
                    title: item.title,
                    ...(item.description !== undefined ? { description: item.description } : {}),
                    ...(item.meta !== undefined ? { _meta: item.meta } : {}),
                };
                if (item.severity === "error" && !isJsonLike) {
                    writeErrorJsonl(streams.stderr, noticeUpdate);
                }
                emitLiveEvent(noticeUpdate);
            }
        }

        const replayCount = session.items.length;
        let timedOut = false;
        let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
        let cancelGraceTimer: ReturnType<typeof setTimeout> | undefined;
        let interruptedExitCode: 130 | 143 | null = null;
        let resolveCancelGrace!: () => void;
        const cancelGracePromise = new Promise<void>((r) => {
            resolveCancelGrace = r;
        });

        const armCancelGrace = () => {
            if (cancelGraceTimer === undefined && options.cancelGraceMs > 0) {
                cancelGraceTimer = setTimeout(() => {
                    resolveCancelGrace();
                }, options.cancelGraceMs);
            }
        };

        const onSignal = (code: 130 | 143) => {
            if (interruptedExitCode !== null) {
                resolveCancelGrace();
                return;
            }
            interruptedExitCode = code;
            void client.cancel(session.sessionId).catch(() => {});
            armCancelGrace();
        };
        const onSigInt = () => onSignal(130);
        const onSigTerm = () => onSignal(143);
        let shareAttempted = false;
        const exportPostRunShare = async (bestEffort: boolean): Promise<void> => {
            if (shareAttempted || options.shareFolder === undefined || options.shareFolder.length === 0) {
                return;
            }
            shareAttempted = true;
            const scope = resolveSessionShareScope({
                sessionId: session.sessionId,
                sessionMeta: session.meta,
                workspace: options.workspace,
                session: options.sessionId,
            });
            try {
                await downloadShareToPath(client, options, {
                    dest: options.shareFolder,
                    ...(options.shareFormat !== undefined ? { format: options.shareFormat } : {}),
                    ...scope,
                });
            } catch (shareErr) {
                if (!bestEffort) {
                    throw shareErr;
                }
                if (!isJsonLike) {
                    const shareProblem =
                        shareErr instanceof ClientCliError
                            ? shareErr.problem
                            : {
                                  type: "https://problems.plurnk.xyz/client/share-failed",
                                  title: "Share export failed",
                                  status: 500,
                                  detail: shareErr instanceof Error ? shareErr.message : String(shareErr),
                              };
                    writeErrorJsonl(streams.stderr, shareProblem);
                }
            }
        };

        process.on("SIGINT", onSigInt);
        process.on("SIGTERM", onSigTerm);

        try {
            let effectivePromptText = promptText;
            if (shellTurnCmd !== null) {
                const stmt = `plurnk.sh(${JSON.stringify({ command: shellTurnCmd })})`;
                const execRes = await client.action(
                    "op.exec",
                    { text: stmt },
                    {
                        sessionId: session.sessionId,
                        workspace: typeof wsInit?.name === "string" ? wsInit.name : options.workspace,
                        session:
                            typeof plurnkInitMeta?.sessionName === "string"
                                ? plurnkInitMeta.sessionName
                                : (options.sessionId ?? "session1"),
                        cwd: options.cwd,
                    },
                );
                const firstExec = (execRes.results ?? [])[0] as
                    | {
                          readonly status?: number;
                          readonly exitCode?: number;
                          readonly stdout?: string;
                          readonly stderr?: string;
                          readonly content?: string;
                          readonly problem?: Record<string, unknown>;
                      }
                    | undefined;
                if (
                    typeof firstExec?.status === "number" &&
                    firstExec.status >= 400 &&
                    typeof firstExec.exitCode !== "number"
                ) {
                    const execProblem = firstExec.problem ?? {
                        type: "https://problems.plurnk.xyz/client/exec-failed",
                        title: "Execution failed",
                        status: firstExec.status,
                        detail: `Shell execution failed with status ${String(firstExec.status)}.`,
                    };
                    if (isJsonLike) {
                        streams.stdout.write(`${JSON.stringify({ schemaVersion: 6, problem: execProblem })}\n`);
                    } else {
                        writeErrorJsonl(streams.stderr, execProblem);
                    }
                    return firstExec.status === 499 ? 3 : 4;
                }
                effectivePromptText = formatShellTurnPrompt(shellTurnCmd, firstExec);
            }

            const startedAt = Date.now();
            promptDispatched = true;
            session.state = "running";

            if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
                timeoutHandle = setTimeout(() => {
                    timedOut = true;
                    void client.cancel(session.sessionId).catch(() => {});
                    armCancelGrace();
                }, options.timeoutMs);
            }

            const promptMeta: Record<string, unknown> = {
                plurnk: {
                    interactive: false,
                    tools: clientTools,
                    descendants: true,
                    control: true,
                    ...(options.maxTurns !== undefined ? { maxTurns: options.maxTurns } : {}),
                    ...(options.outputSchema !== undefined ? { outputSchema: options.outputSchema } : {}),
                    ...(isQuestionPrompt
                        ? { proposalPolicy: "review" }
                        : options.yolo
                          ? { proposalPolicy: "accept" }
                          : {}),
                },
            };
            const promptRes = await client.prompt(
                session.sessionId,
                buildPromptBlocks(effectivePromptText, session.availableCommands),
                promptMeta,
            );
            await Promise.race([
                turnIdlePromise,
                client.closed,
                cancelGracePromise,
            ]);
            flushReasoningNewline();

            const settled = turnSettled;
            const settledState = session.state;
            const disconnectProblem: Record<string, unknown> | undefined = !settled
                ? (reportedProblem ?? {
                      type: "https://problems.plurnk.xyz/client/transport/terminal-missing",
                      title: "Incomplete stream",
                      status: 502,
                      detail: "The ACP stream closed before the turn reached an idle state.",
                  })
                : undefined;
            if (!settled && !isJsonLike && reportedProblem === undefined && disconnectProblem !== undefined) {
                writeErrorJsonl(streams.stderr, disconnectProblem);
            }

            const stopReason = settled ? (session.stopReason ?? "end_turn") : "error";
            const turnItems = session.items.slice(replayCount);
            const agentMessageItems = turnItems.filter(
                (item): item is AcpMessageItem => item.kind === "agent_message",
            );
            const agentMessages = agentMessageItems.map((item) => item.text);
            const finalAnswer = agentMessages.at(-1) ?? "";

            const plurnkSessionMeta = (session.meta?.plurnk ?? {}) as Record<string, unknown>;
            const terminalMeta = ((session.lastStateMeta?.plurnk as Record<string, unknown> | undefined)?.terminal ?? {}) as Record<string, unknown>;
            let loopId: number | null = typeof terminalMeta.loopId === "number" ? terminalMeta.loopId : null;

            const turnsById = new Map<number, Record<string, unknown>[]>();
            for (const item of turnItems) {
                const p = (item.meta?.plurnk ?? undefined) as Record<string, unknown> | undefined;
                const rawCoord =
                    typeof p?.coordinate === "string"
                        ? p.coordinate
                        : item.kind === "tool_call"
                          ? item.toolCallId
                          : item.kind === "agent_message" || item.kind === "user_message" || item.kind === "agent_thought"
                            ? item.id
                            : undefined;
                const coordMatch =
                    typeof rawCoord === "string" ? /^(\d+)\/(\d+)\/(\d+)$/u.exec(rawCoord) : null;
                if (loopId === null) {
                    if (typeof p?.loopId === "number") {
                        loopId = p.loopId;
                    } else if (coordMatch !== null) {
                        loopId = Number.parseInt(coordMatch[1]!, 10);
                    }
                }
                const opName =
                    typeof p?.op === "string"
                        ? p.op
                        : item.kind === "tool_call" && typeof item.name === "string"
                          ? item.name
                          : undefined;
                if (opName !== undefined && (p !== undefined || item.kind === "tool_call")) {
                    const turnId =
                        typeof p?.turnId === "number"
                            ? p.turnId
                            : coordMatch !== null
                              ? Number.parseInt(coordMatch[2]!, 10)
                              : 1;
                    let bucket = turnsById.get(turnId);
                    if (bucket === undefined) {
                        bucket = [];
                        turnsById.set(turnId, bucket);
                    }
                    bucket.push({
                        id: p?.id ?? (coordMatch !== null ? Number.parseInt(coordMatch[3]!, 10) : undefined),
                        op: opName,
                        origin: p?.origin ?? "model",
                        status:
                            typeof p?.status === "number"
                                ? p.status
                                : item.kind === "tool_call" && item.status === "failed"
                                  ? 500
                                  : 200,
                        scope: p?.scope ?? null,
                        coordinate: rawCoord,
                    });
                }
            }
            const turns = [...turnsById.entries()].map(([turnId, ops]) => ({ turnId, ops }));
            const notices: Record<string, unknown>[] = [];
            for (const item of turnItems) {
                if (item.kind !== "notice") continue;
                const rawNotice = (item.meta?.plurnk as { notice?: unknown } | undefined)?.notice;
                if (rawNotice !== null && typeof rawNotice === "object" && !Array.isArray(rawNotice)) {
                    const rec = rawNotice as Record<string, unknown>;
                    if (
                        rec.source === "engine:turn" ||
                        rec.kind === "loop_status" ||
                        rec.kind === "search_progress"
                    ) {
                        continue;
                    }
                    notices.push(rec);
                } else {
                    notices.push({
                        level: item.severity === "warning" ? "warn" : item.severity,
                        source: "acp:notice",
                        kind: item.title,
                        message:
                            typeof item.description === "string" && item.description.length > 0
                                ? item.description
                                : item.title,
                    });
                }
            }

            const finalStatus = !settled
                ? typeof disconnectProblem?.status === "number"
                    ? disconnectProblem.status
                    : 502
                : typeof terminalMeta.status === "number"
                  ? terminalMeta.status
                  : timedOut || stopReason === "cancelled"
                    ? 499
                    : stopReason === "max_turn_requests"
                      ? 429
                      : stopReason === "refusal" || stopReason === "error"
                        ? 500
                        : 200;

            const turnCount = !settled
                ? null
                : typeof terminalMeta.turnCount === "number"
                  ? terminalMeta.turnCount
                  : turns.length > 0
                    ? turns.length + 1
                    : 1;

            const mergedUsage = !settled
                ? null
                : terminalMeta.usage !== undefined && typeof terminalMeta.usage === "object" && terminalMeta.usage !== null
                  ? { ...(session.usage ?? {}), ...(terminalMeta.usage as Record<string, unknown>) }
                  : session.usage;

            const terminalProblem = terminalMeta.problem as Record<string, unknown> | undefined;
            const matchingReportedProblem =
                reportedProblem !== undefined &&
                !timedOut &&
                stopReason !== "cancelled" &&
                (typeof reportedProblem.status !== "number" || reportedProblem.status === finalStatus)
                    ? reportedProblem
                    : undefined;
            const problemRecord =
                disconnectProblem ??
                (finalStatus < 400
                    ? null
                    : (terminalProblem ??
                        matchingReportedProblem ?? {
                            type:
                                timedOut || stopReason === "cancelled" || finalStatus === 499
                                    ? "https://problems.plurnk.xyz/client/cancelled"
                                    : stopReason === "max_turn_requests" || finalStatus === 429
                                      ? "https://problems.plurnk.xyz/engine/rail/max-turns"
                                      : "https://problems.plurnk.xyz/client/prompt-failed",
                            title: timedOut
                                ? "Prompt timed out"
                                : stopReason === "cancelled" || finalStatus === 499
                                  ? "Prompt cancelled"
                                  : stopReason === "max_turn_requests" || finalStatus === 429
                                    ? "Turn limit reached"
                                    : "Prompt failed",
                            status: finalStatus,
                            detail: timedOut
                                ? "The prompt exceeded the configured client timeout."
                                : `The turn ended with stop reason '${stopReason}' (status ${finalStatus}).`,
                        }));

            const primaryRunClean =
                interruptedExitCode === null && !timedOut && settled && finalStatus < 400;
            await exportPostRunShare(!primaryRunClean);

            if (isJsonLike) {
                let hasStructuredOutput = false;
                let structuredOutput: unknown;
                for (let idx = agentMessageItems.length - 1; idx >= 0; idx -= 1) {
                    const msgPlurnk = (agentMessageItems[idx]?.meta?.plurnk ?? undefined) as
                        | Record<string, unknown>
                        | undefined;
                    if (
                        msgPlurnk !== undefined &&
                        Object.hasOwn(msgPlurnk, "data") &&
                        msgPlurnk.data !== undefined
                    ) {
                        structuredOutput = msgPlurnk.data;
                        hasStructuredOutput = true;
                        break;
                    }
                }
                if (!hasStructuredOutput) {
                    if (Object.hasOwn(terminalMeta, "data") && terminalMeta.data !== undefined) {
                        structuredOutput = terminalMeta.data;
                        hasStructuredOutput = true;
                    } else if (
                        typeof terminalMeta.result === "object" &&
                        terminalMeta.result !== null &&
                        !Array.isArray(terminalMeta.result) &&
                        Object.hasOwn(terminalMeta.result, "data") &&
                        (terminalMeta.result as Record<string, unknown>).data !== undefined
                    ) {
                        structuredOutput = (terminalMeta.result as Record<string, unknown>).data;
                        hasStructuredOutput = true;
                    }
                }
                if (
                    !hasStructuredOutput &&
                    options.outputSchema !== undefined &&
                    settled &&
                    finalStatus === 200
                ) {
                    const trimmedAnswer = finalAnswer.trim();
                    if (trimmedAnswer.length > 0) {
                        try {
                            structuredOutput = JSON.parse(trimmedAnswer);
                            hasStructuredOutput = true;
                        } catch {
                            // keep structuredOutput absent when response is not valid JSON
                        }
                    }
                }

                const payload = {
                    schemaVersion: 6,
                    sessionId: session.sessionId,
                    loopId,
                    messageId: promptRes.messageId,
                    stopReason,
                    state: settledState,
                    finalStatus,
                    timedOut,
                    turnCount,
                    wallMs: Date.now() - startedAt,
                    workspace: plurnkSessionMeta.workspace ?? { name: options.workspace ?? "default" },
                    session: plurnkSessionMeta.session ?? { name: options.sessionId ?? "session1" },
                    turns,
                    notices,
                    response: finalAnswer,
                    ...(finalStatus < 400 && hasStructuredOutput ? { structuredOutput } : {}),
                    usage: mergedUsage,
                    problem: problemRecord,
                    configOptions: session.configOptions,
                };
                streams.stdout.write(`${JSON.stringify(payload)}\n`);
            } else if (finalAnswer.length > 0) {
                streams.stdout.write(finalAnswer.endsWith("\n") ? finalAnswer : `${finalAnswer}\n`);
            }

            if (interruptedExitCode !== null) return interruptedExitCode;
            if (!settled) return 4;
            if (timedOut || stopReason === "cancelled" || finalStatus === 499) return 3;
            if (stopReason === "max_turn_requests" || finalStatus === 429) return 2;
            if (stopReason === "error" || stopReason === "refusal" || finalStatus >= 400) return 4;
            return 0;
        } finally {
            if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
            if (cancelGraceTimer !== undefined) clearTimeout(cancelGraceTimer);
            process.removeListener("SIGINT", onSigInt);
            process.removeListener("SIGTERM", onSigTerm);
            await exportPostRunShare(true);
        }
    } finally {
        if (streams.stdin === process.stdin) {
            process.stdin.pause();
        }
        await closeClient(client);
    }
};

export const runTermViewport: typeof RunTermViewport = async (options, outerStreams) => {
    const { runTermViewport: run } = await import("./term-viewport.ts");
    return await run(options, outerStreams);
};

export const runInteractiveSession = async (
    options: CliCommonOptions,
    customStreams?: Partial<ClientStreams>,
): Promise<number> => {
    return await runTermViewport(options, customStreams);
};
