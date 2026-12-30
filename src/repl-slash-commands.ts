// Interactive `/` command dispatch for Term sessions
// ({§cli-term-mode}, {§cli-subcommands}, {§cli-interactive-command-discovery}).

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type {
    ForkSessionResponse,
    SessionUpdate,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import {
    extractCopyTarget,
    formatServiceUpdateReport,
    formatUsageStatusReport,
    formatVersionReport,
    parseCopyArgs,
    parseModelsArgs,
    parseUsageArgs,
    renderCommandUsage,
    tokenizeSlashArgs,
} from "@plurnk/plurnk-client-kit";
import {
    isRecord,
    validateWorkspaceName,
} from "@plurnk/plurnk-contracts";
import { AcpClient } from "./acp-client.ts";
import { AcpSession } from "./acp-session.ts";
import type { CliCommonOptions } from "./cli-connection.ts";
import { readVersion } from "./cli-options.ts";
import { parseShareFormatOption } from "./cli-share.ts";
import {
    downloadShareToPath,
    formatConfigOption,
    formatStorageReclaimResult,
    formatStorageStatus,
    resolveSessionShareScope,
    SHARE_UNREDACTED_NOTICE,
} from "./cli-subcommands.ts";
import { INTERACTIVE_COMMANDS, renderCommandReference } from "./commands.ts";
import { formatOsc52Copy, formatThemeStatus, isThemeMode, resolveScheme, setThemeMode } from "./color.ts";
import { editInExternalEditor, resolveExternalEditorCommand } from "./external-editor.ts";
import {
    createOAuthTimeoutSignal,
    executeActorsCommand,
    executeFamilyCommand,
    executeFindCommand,
    executeReadCommand,
    executeStage2ConfigCommand,
    extractActionProblem,
    extractChronologicalHistory,
    formatActionErrorDetail,
    formatExecResultLine,
    formatLogEntries,
    formatModelsRows,
    formatWorkspacesRows,
    writeErrorJsonl,
    writeEventJsonl,
    type ClientStreams,
} from "./repl-commands.ts";
import {
    dispatchGateSlashCommand,
    type PendingElicitationGate,
    type PendingGate,
    type PendingPermissionGate,
} from "./repl-gate-commands.ts";
import { lifecycleGlyphFor } from "./session-presenter.ts";

export {
    type PendingElicitationGate,
    type PendingGate,
    type PendingPermissionGate,
};

export const resolveRewindCursorId = (
    rawArg: string,
    cursors: ReadonlyMap<
        string,
        {
            readonly anchor?: unknown;
            readonly meta?: Record<string, unknown>;
        }
    >,
): string => {
    const trimmed = rawArg.trim();
    if (cursors.has(trimmed)) {
        return trimmed;
    }
    const prefixedMatch = /^(before|after):(.+)$/u.exec(trimmed);
    if (prefixedMatch !== null) {
        const prefix = prefixedMatch[1]!;
        const target = prefixedMatch[2]!;
        const logUriMatch = /^log:\/\/\/(\d+\/\d+\/\d+)(?:\/[^/?#]+)?$/u.exec(target);
        return `${prefix}:${logUriMatch !== null ? logUriMatch[1]! : target}`;
    }
    const coordMatch = /^(?:log:\/\/\/)?(\d+\/\d+\/\d+)(?:\/[^/?#]+)?$/u.exec(trimmed);
    if (coordMatch !== null) {
        const coord = coordMatch[1]!;
        if (cursors.has(`after:${coord}`)) {
            return `after:${coord}`;
        }
        if (cursors.has(`before:${coord}`)) {
            return `before:${coord}`;
        }
        let beforeMatch: string | undefined;
        for (const [cid, cursor] of cursors) {
            const anchor = isRecord(cursor.anchor) ? cursor.anchor : undefined;
            const metaPlurnk = isRecord(cursor.meta?.plurnk) ? cursor.meta.plurnk : undefined;
            const matchesCoord =
                anchor?.messageId === coord ||
                anchor?.toolCallId === coord ||
                metaPlurnk?.coordinate === coord;
            if (!matchesCoord) continue;
            if (anchor?.position !== "before" && !cid.startsWith("before:")) {
                return cid;
            }
            beforeMatch ??= cid;
        }
        if (beforeMatch !== undefined) {
            return beforeMatch;
        }
        return `after:${coord}`;
    }
    return trimmed;
};

export const formatRewindConfirmation = (cursorId: string, res: unknown): string => {
    const meta = isRecord(res) && isRecord(res._meta) ? res._meta : undefined;
    const plurnk = isRecord(meta?.plurnk) ? meta.plurnk : undefined;
    const report = isRecord(plurnk?.files)
        ? plurnk.files
        : isRecord(plurnk?.rewind)
          ? plurnk.rewind
          : plurnk;
    const restoredCount = Array.isArray(report?.restored)
        ? report.restored.length
        : typeof report?.restored === "number"
          ? report.restored
          : null;
    const skippedCount = Array.isArray(report?.skipped)
        ? report.skipped.length
        : typeof report?.skipped === "number"
          ? report.skipped
          : null;
    const stopped = isRecord(report?.stopped) ? report.stopped : null;
    const parts: string[] = [];
    if (
        restoredCount !== null &&
        (restoredCount > 0 || (skippedCount !== null && skippedCount > 0) || stopped !== null)
    ) {
        parts.push(`restored ${String(restoredCount)}`);
    }
    if (skippedCount !== null && skippedCount > 0) {
        parts.push(`skipped ${String(skippedCount)}`);
    }
    if (stopped !== null && typeof stopped.path === "string" && stopped.path.length > 0) {
        const reason = typeof stopped.reason === "string" && stopped.reason.length > 0 ? stopped.reason : "stopped";
        parts.push(`stopped at ${stopped.path} (${reason})`);
    }
    return parts.length > 0 ? `rewound: ${cursorId} (${parts.join(", ")})` : `rewound: ${cursorId}`;
};

export interface ReplSlashCommandContext {
    readonly client: AcpClient;
    readonly options: CliCommonOptions;
    readonly streams: ClientStreams;
    readonly openBrowser?: (url: string) => Promise<void>;
    readonly hasCustomEventsStream: boolean;
    readonly pendingGates: Map<string, PendingGate>;
    getSession(): AcpSession;
    setSession(next: AcpSession): void;
    getWorkspace(): string;
    setWorkspace(next: string): void;
    getSessionName(): string;
    getProjectRoot(): string;
    getLifecycle(): string;
    getYolo(): boolean;
    setYolo(next: boolean): void;
    clearForceReviewNextRun(): void;
    getStagedComposerText(): string;
    setStagedComposerText(next: string): void;
    beginLocalOAuth(kind: "mcp" | "login"): {
        readonly signal: AbortSignal;
        readonly finish: () => void;
    };
    bindSession(
        workspaceName: string | undefined,
        sessionName: string,
        bindOpts?: { readonly initial?: boolean; readonly isChild?: boolean },
    ): Promise<AcpSession>;
    adoptForkedSession(forked: ForkSessionResponse, requestedName?: string): Promise<AcpSession>;
    emitSessionBound(session: AcpSession): void;
    dispatchLine(rawLine: string): Promise<"continue" | "quit">;
    forwardPromptLine?(rawLine: string): Promise<"continue" | "quit">;
}

export const dispatchSlashCommand = async (
    line: string,
    ctx: ReplSlashCommandContext,
): Promise<"continue" | "quit"> => {
    const { client, options, streams } = ctx;
    const parts = line.slice(1).split(/\s+/u);
    const cmd = parts[0]?.toLowerCase() ?? "";
    const args = parts.slice(1);

    const bindingContext = () => ({
        sessionId: ctx.getSession().sessionId,
        workspace: ctx.getWorkspace(),
        session: ctx.getSessionName(),
    });

    const handleFamilyCommand = async (family: string, familyArgs: readonly string[]): Promise<void> => {
        const isLocalMcpOAuth = family === "mcp" && familyArgs[0] === "oauth" && familyArgs.length === 2;
        const oauth = isLocalMcpOAuth ? ctx.beginLocalOAuth("mcp") : null;
        try {
            await executeFamilyCommand(client, family, familyArgs, bindingContext(), options.cwd, {
                surface: "repl",
                stdout: streams.stdout,
                oauthTimeoutMs: options.oauthTimeoutMs,
                ...(oauth === null ? {} : { signal: oauth.signal }),
                ...(ctx.openBrowser === undefined ? {} : { openBrowser: ctx.openBrowser }),
                onError: (problem) => writeErrorJsonl(streams.stderr, problem),
            });
        } finally {
            oauth?.finish();
        }
    };

    const navigateTopology = async (direction: "parent" | "enter" | "older" | "newer"): Promise<void> => {
        const res = await client.action<{
            readonly sessions?: ReadonlyArray<{
                readonly id?: number;
                readonly name: string;
                readonly parentSessionId?: number | null;
                readonly origin?: string;
            }>;
        }>("workspace.sessions", {}, bindingContext());
        const sessions = (res.sessions ?? []).filter((s) => s.origin === undefined || s.origin === "model");
        const parentOf = (s: { readonly parentSessionId?: number | null } | undefined): number | null =>
            s?.parentSessionId ?? null;
        const currentSessionName = ctx.getSessionName();
        const currentWorkspace = ctx.getWorkspace();
        const current = sessions.find((s) => s.name === currentSessionName);
        if (direction === "parent") {
            const pid = parentOf(current);
            if (!current || pid === null) {
                streams.stdout.write("(at the root: no parent)\n");
                return;
            }
            const parent = sessions.find((s) => s.id === pid);
            if (!parent) {
                streams.stdout.write("(at the root: no parent)\n");
                return;
            }
            ctx.setSession(
                await ctx.bindSession(currentWorkspace, parent.name, {
                    isChild: parentOf(parent) !== null,
                }),
            );
            streams.stdout.write(`session: ${ctx.getSessionName()} (bound)\n`);
            return;
        }
        if (direction === "enter") {
            const children = current?.id !== undefined ? sessions.filter((s) => parentOf(s) === current.id) : [];
            const newest = children.at(-1);
            if (!newest) {
                streams.stdout.write("(no children)\n");
                return;
            }
            ctx.setSession(await ctx.bindSession(currentWorkspace, newest.name, { isChild: true }));
            streams.stdout.write(`session: ${ctx.getSessionName()} (bound)\n`);
            return;
        }
        const parentId = parentOf(current);
        const siblings = sessions.filter((s) => parentOf(s) === parentId);
        if (siblings.length <= 1) {
            streams.stdout.write("(no siblings)\n");
            return;
        }
        const idx = siblings.findIndex((s) => s.name === currentSessionName);
        const nextIdx =
            direction === "older"
                ? (idx - 1 + siblings.length) % siblings.length
                : (idx + 1) % siblings.length;
        const target = siblings[nextIdx]!;
        ctx.setSession(
            await ctx.bindSession(currentWorkspace, target.name, {
                isChild: parentId !== null,
            }),
        );
        streams.stdout.write(`session: ${ctx.getSessionName()} (bound)\n`);
    };

    try {
        if (cmd === "help") {
            const topic = args[0]?.replace(/^\//u, "").toLowerCase();
            if (topic) {
                const detailed = renderCommandUsage(topic, { surface: "slash" });
                if (detailed !== null) {
                    streams.stdout.write(detailed.endsWith("\n") ? detailed : `${detailed}\n`);
                    return "continue";
                }
                const exact = INTERACTIVE_COMMANDS.find((c) => c.name === topic);
                if (exact !== undefined) {
                    streams.stdout.write(`${exact.usage.padEnd(34, " ")} ${exact.summary}\n`);
                    return "continue";
                }
                const matches = INTERACTIVE_COMMANDS.filter((c) => c.name.startsWith(topic));
                if (matches.length > 0) {
                    for (const m of matches) {
                        streams.stdout.write(`${m.usage.padEnd(34, " ")} ${m.summary}\n`);
                    }
                    return "continue";
                }
                writeErrorJsonl(streams.stderr, {
                    type: "https://problems.plurnk.xyz/client/unknown-command",
                    title: "Unknown command",
                    status: 400,
                    detail: `Unknown interactive command: /${topic}`,
                });
                return "continue";
            }
            streams.stdout.write(`${renderCommandReference()}\n`);
            return "continue";
        }

        if (cmd === "version") {
            if (args.length > 0) {
                writeErrorJsonl(streams.stderr, {
                    type: "https://problems.plurnk.xyz/client/usage",
                    title: "Unexpected arguments",
                    status: 400,
                    detail: "usage: /version",
                });
                return "continue";
            }
            const info = client.initializeResponse?.info;
            streams.stdout.write(
                `${formatVersionReport({
                    clientName: "@plurnk/plurnk",
                    clientVersion: readVersion(),
                    daemonName: info?.name,
                    daemonVersion: info?.version,
                })}\n`,
            );
            return "continue";
        }

        if (cmd === "usage") {
            const rawTail = line.replace(/^\/\S+(?:\s+)?/u, "");
            let usageParams: ReturnType<typeof parseUsageArgs>;
            try {
                const tokenized = rawTail.length > 0 ? tokenizeSlashArgs(rawTail) : [];
                usageParams = parseUsageArgs(tokenized);
            } catch (err) {
                if (isRecord(err) && isRecord(err.problem)) {
                    writeErrorJsonl(streams.stderr, err.problem);
                    return "continue";
                }
                throw err;
            }
            const result = await client.action<Record<string, unknown>>("service.usage.status", {
                ...(usageParams.workspace !== undefined ? { workspace: usageParams.workspace } : {}),
                ...(usageParams.days !== undefined ? { days: usageParams.days } : {}),
                ...(usageParams.timeZone !== undefined ? { timeZone: usageParams.timeZone } : {}),
            });
            streams.stdout.write(`${formatUsageStatusReport(result)}\n`);
            return "continue";
        }

        if (cmd === "copy") {
            let copySpec: ReturnType<typeof parseCopyArgs>;
            try {
                copySpec = parseCopyArgs(args);
            } catch (err) {
                if (isRecord(err) && isRecord(err.problem)) {
                    writeErrorJsonl(streams.stderr, err.problem);
                    return "continue";
                }
                throw err;
            }
            const replies: string[] = [];
            for (const item of extractChronologicalHistory(ctx.getSession())) {
                if (item.kind === "agent_message") {
                    replies.push(item.text);
                }
            }
            const target = extractCopyTarget(replies, copySpec);
            if (target === null) {
                writeErrorJsonl(streams.stderr, {
                    type: "https://problems.plurnk.xyz/client/not-found",
                    title: copySpec.mode === "code" ? "No code block to copy" : "No reply to copy",
                    status: 404,
                    detail:
                        copySpec.mode === "code"
                            ? "No fenced code block found in the session transcript."
                            : "No delivered assistant reply found in the session transcript.",
                });
                return "continue";
            }
            writeEventJsonl(streams.events, {
                sessionUpdate: "clipboard_copy",
                kind: target.kind,
                text: target.text,
                ...(target.language !== undefined ? { language: target.language } : {}),
            });
            if (!ctx.hasCustomEventsStream && (streams.stdout as { isTTY?: boolean }).isTTY === true) {
                streams.stdout.write(formatOsc52Copy(target.text, options.env));
            }
            const label = target.kind === "code" ? "code block" : "reply";
            streams.stdout.write(`copied ${label} (${String(target.text.length)} chars)\n`);
            return "continue";
        }

        if (cmd === "update") {
            const result = await client.action<Record<string, unknown>>("service.update", {});
            streams.stdout.write(`${formatServiceUpdateReport(result)}\n`);
            return "continue";
        }

        if (cmd === "storage") {
            const sub = (args[0] ?? "status").toLowerCase();
            if (sub === "reclaim") {
                const result = await client.action<Record<string, unknown>>("service.storage.reclaim", {});
                streams.stdout.write(formatStorageReclaimResult(result));
                return "continue";
            }
            if (sub === "status") {
                const result = await client.action<Record<string, unknown>>("service.storage.status", {
                    workspace: ctx.getWorkspace(),
                    refresh: true,
                });
                streams.stdout.write(formatStorageStatus(result));
                return "continue";
            }
            writeErrorJsonl(streams.stderr, {
                type: "https://problems.plurnk.xyz/client/usage",
                title: "Invalid storage subcommand",
                status: 400,
                detail: "usage: /storage [status|reclaim]",
            });
            return "continue";
        }

        if (cmd === "theme") {
            const rawMode = args[0]?.toLowerCase();
            if (args.length > 1 || (rawMode !== undefined && !isThemeMode(rawMode))) {
                writeErrorJsonl(streams.stderr, {
                    type: "https://problems.plurnk.xyz/client/usage",
                    title: "Invalid theme mode",
                    status: 400,
                    detail: "usage: /theme [auto|dark|light]",
                });
                return "continue";
            }
            if (rawMode !== undefined) {
                options.env.PLURNK_CLIENT_THEME = rawMode;
                setThemeMode(rawMode);
                writeEventJsonl(streams.events, {
                    sessionUpdate: "theme_updated",
                    theme: rawMode,
                    effective: resolveScheme(options.env),
                });
            }
            streams.stdout.write(`${formatThemeStatus(options.env)}\n`);
            return "continue";
        }

        if (await dispatchGateSlashCommand(cmd, args, line, ctx)) {
            return "continue";
        }

        if (cmd === "sessions") {
            let archivedFilter: "exclude" | "include" | "only" = "exclude";
            for (let i = 0; i < args.length; i += 1) {
                const tok = args[i] ?? "";
                if (tok.length === 0) continue;
                if (tok === "--archived") {
                    const next = args[i + 1];
                    if (next !== undefined && !next.startsWith("--")) {
                        if (next !== "include" && next !== "only" && next !== "exclude") {
                            writeErrorJsonl(streams.stderr, {
                                type: "https://problems.plurnk.xyz/client/usage",
                                title: "Invalid --archived value",
                                status: 400,
                                detail: "usage: /sessions [--archived [include|only|exclude]]",
                            });
                            return "continue";
                        }
                        archivedFilter = next;
                        i += 1;
                    } else {
                        archivedFilter = "include";
                    }
                } else if (tok.startsWith("--archived=")) {
                    const val = tok.slice("--archived=".length);
                    if (val !== "include" && val !== "only" && val !== "exclude") {
                        writeErrorJsonl(streams.stderr, {
                            type: "https://problems.plurnk.xyz/client/usage",
                            title: "Invalid --archived value",
                            status: 400,
                            detail: "usage: /sessions [--archived [include|only|exclude]]",
                        });
                        return "continue";
                    }
                    archivedFilter = val;
                } else {
                    writeErrorJsonl(streams.stderr, {
                        type: "https://problems.plurnk.xyz/client/usage",
                        title: "Invalid /sessions arguments",
                        status: 400,
                        detail: "usage: /sessions [--archived [include|only|exclude]]",
                    });
                    return "continue";
                }
            }
            const currentSessionName = ctx.getSessionName();
            const currentLifecycle = ctx.getLifecycle();
            try {
                const res = await client.action<{
                    readonly sessions?: ReadonlyArray<{
                        readonly name: string;
                        readonly lifecycle?: string;
                        readonly archivedAt?: string | null;
                        readonly title?: string | null;
                    }>;
                }>(
                    "workspace.sessions",
                    archivedFilter === "only"
                        ? { archived: true }
                        : archivedFilter === "include"
                          ? { includeArchived: true }
                          : {},
                    bindingContext(),
                );
                const rawList = res.sessions ?? [];
                const list =
                    archivedFilter === "only"
                        ? rawList.filter((s) => typeof s.archivedAt === "string" && s.archivedAt.length > 0)
                        : archivedFilter === "exclude"
                          ? rawList.filter((s) => !s.archivedAt)
                          : rawList;
                if (list.length === 0) {
                    if (archivedFilter === "only") {
                        streams.stdout.write("(no archived sessions)\n");
                        return "continue";
                    }
                    const glyph =
                        currentLifecycle !== "idle" ? ` ${lifecycleGlyphFor(currentLifecycle)}` : "";
                    streams.stdout.write(`● ${currentSessionName}${glyph}\n`);
                    return "continue";
                }
                for (const s of list) {
                    const isBound = s.name === currentSessionName;
                    const mark = isBound ? "●" : "○";
                    const effLifecycle = isBound && currentLifecycle !== "idle" ? currentLifecycle : s.lifecycle;
                    const glyph =
                        effLifecycle && effLifecycle !== "idle" && effLifecycle !== "completed"
                            ? ` ${lifecycleGlyphFor(effLifecycle)}`
                            : "";
                    const titleNote =
                        typeof s.title === "string" && s.title.trim().length > 0 ? ` — ${s.title.trim()}` : "";
                    const archNote =
                        typeof s.archivedAt === "string" && s.archivedAt.length > 0 ? " (archived)" : "";
                    streams.stdout.write(`${mark} ${s.name}${glyph}${titleNote}${archNote}\n`);
                }
            } catch {
                const glyph = currentLifecycle !== "idle" ? ` ${lifecycleGlyphFor(currentLifecycle)}` : "";
                streams.stdout.write(`● ${currentSessionName}${glyph}\n`);
            }
            return "continue";
        }

        const resolveWorkspaceSessionId = (sessionNameArg: string): string => {
            if (sessionNameArg.includes("#")) return sessionNameArg;
            const boundId = ctx.getSession().sessionId;
            const hashIdx = boundId.indexOf("#");
            const prefix = hashIdx > 0 ? boundId.slice(0, hashIdx) : ctx.getWorkspace();
            return `${prefix}#${sessionNameArg}`;
        };

        if (cmd === "title") {
            const rawTitle = line.replace(/^\/title(?:\s+)?/iu, "").trim();
            if (rawTitle.length === 0) {
                const currentTitle = ctx.getSession().title;
                streams.stdout.write(
                    currentTitle && currentTitle.length > 0
                        ? `title: ${currentTitle}\n`
                        : "title: (untitled)\n",
                );
                return "continue";
            }
            const res = await client.setSessionTitle(ctx.getSession().sessionId, rawTitle);
            const applied = typeof res?.title === "string" && res.title.length > 0 ? res.title : rawTitle;
            ctx.getSession().title = applied;
            streams.stdout.write(`title: ${applied}\n`);
            return "continue";
        }

        if (cmd === "session") {
            const subOrTarget = args[0];
            if (!subOrTarget) {
                const titleSuffix =
                    ctx.getSession().title && ctx.getSession().title!.length > 0
                        ? ` — ${ctx.getSession().title}`
                        : "";
                streams.stdout.write(
                    `session: ${ctx.getSessionName()} [/~/${ctx.getWorkspace()}#${ctx.getSessionName()}]${titleSuffix}\n`,
                );
                return "continue";
            }
            if (subOrTarget === "archive") {
                if (args.length > 2) {
                    writeErrorJsonl(streams.stderr, {
                        type: "https://problems.plurnk.xyz/client/usage",
                        title: "Invalid /session archive arguments",
                        status: 400,
                        detail: "usage: /session archive [<name>]",
                    });
                    return "continue";
                }
                const targetName = args[1] ?? ctx.getSessionName();
                const targetId =
                    targetName === ctx.getSessionName()
                        ? ctx.getSession().sessionId
                        : resolveWorkspaceSessionId(targetName);
                await client.archiveSession(targetId);
                streams.stdout.write(`session: ${targetName} (archived)\n`);
                return "continue";
            }
            if (subOrTarget === "unarchive") {
                const targetName = args[1];
                if (!targetName || args.length > 2) {
                    writeErrorJsonl(streams.stderr, {
                        type: "https://problems.plurnk.xyz/client/usage",
                        title: "Missing session name",
                        status: 400,
                        detail: "usage: /session unarchive <name>",
                    });
                    return "continue";
                }
                await client.unarchiveSession(resolveWorkspaceSessionId(targetName));
                streams.stdout.write(`session: ${targetName} (unarchived)\n`);
                return "continue";
            }
            if (subOrTarget === "title") {
                const rawTitle = line.replace(/^\/session\s+title(?:\s+)?/iu, "").trim();
                if (rawTitle.length === 0) {
                    writeErrorJsonl(streams.stderr, {
                        type: "https://problems.plurnk.xyz/client/usage",
                        title: "Missing session title",
                        status: 400,
                        detail: "usage: /session title <title>",
                    });
                    return "continue";
                }
                const res = await client.setSessionTitle(ctx.getSession().sessionId, rawTitle);
                const applied = typeof res?.title === "string" && res.title.length > 0 ? res.title : rawTitle;
                ctx.getSession().title = applied;
                streams.stdout.write(`title: ${applied}\n`);
                return "continue";
            }
            ctx.setSession(await ctx.bindSession(ctx.getWorkspace(), subOrTarget));
            streams.stdout.write(`session: ${ctx.getSessionName()} (bound)\n`);
            return "continue";
        }

        if (cmd === "fork") {
            const session = ctx.getSession();
            const requestedName = args[0] && args[0].length > 0 ? args[0] : undefined;
            const forked = await client.forkSession(
                session.sessionId,
                ctx.getProjectRoot(),
                requestedName !== undefined ? { sessionName: requestedName } : undefined,
            );
            ctx.setSession(await ctx.adoptForkedSession(forked, requestedName));
            streams.stdout.write(`session: ${ctx.getSessionName()} (forked)\n`);
            return "continue";
        }

        if (cmd === "parent" || cmd === "enter" || cmd === "older" || cmd === "newer") {
            await navigateTopology(cmd);
            return "continue";
        }

        if (cmd === "workspaces") {
            const filteredArgs = args.filter((a) => a.length > 0);
            if (
                filteredArgs.length > 1 ||
                (filteredArgs.length === 1 && filteredArgs[0] !== "--archived")
            ) {
                writeErrorJsonl(streams.stderr, {
                    type: "https://problems.plurnk.xyz/client/usage",
                    title: "Invalid /workspaces arguments",
                    status: 400,
                    detail: "usage: /workspaces [--archived]",
                });
                return "continue";
            }
            const includeArchived = filteredArgs[0] === "--archived";
            const result = await client.action<Record<string, unknown>>(
                "workspace.list",
                includeArchived ? { includeArchived: true } : {},
            );
            streams.stdout.write(formatWorkspacesRows(result));
            return "continue";
        }

        if (cmd === "workspace") {
            const subOrWs = args[0];
            if (!subOrWs) {
                streams.stdout.write(`workspace: ${ctx.getWorkspace()}\n`);
                return "continue";
            }
            if (subOrWs === "create") {
                const rawTail = line.replace(/^\/workspace\s+create(?:\s+)?/iu, "");
                let createTokens: readonly string[];
                try {
                    createTokens = rawTail.length > 0 ? tokenizeSlashArgs(rawTail) : [];
                } catch (err) {
                    if (isRecord(err) && isRecord(err.problem)) {
                        writeErrorJsonl(streams.stderr, err.problem);
                        return "continue";
                    }
                    throw err;
                }
                let newName: string | undefined;
                let projectRootOpt: string | null | undefined;
                for (let i = 0; i < createTokens.length; i += 1) {
                    const tok = createTokens[i] ?? "";
                    if (tok === "--no-project-root") {
                        projectRootOpt = null;
                    } else if (tok === "--project-root") {
                        const val = createTokens[++i];
                        if (val === undefined) {
                            writeErrorJsonl(streams.stderr, {
                                type: "https://problems.plurnk.xyz/client/usage",
                                title: "Missing --project-root value",
                                status: 400,
                                detail: "usage: /workspace create <name> [--project-root <path>|--no-project-root]",
                            });
                            return "continue";
                        }
                        projectRootOpt = val.length === 0 ? null : resolve(options.cwd, val);
                    } else if (tok.startsWith("--project-root=")) {
                        const val = tok.slice("--project-root=".length);
                        projectRootOpt = val.length === 0 ? null : resolve(options.cwd, val);
                    } else if (tok.startsWith("--") || newName !== undefined) {
                        writeErrorJsonl(streams.stderr, {
                            type: "https://problems.plurnk.xyz/client/usage",
                            title: "Invalid /workspace create arguments",
                            status: 400,
                            detail: "usage: /workspace create <name> [--project-root <path>|--no-project-root]",
                        });
                        return "continue";
                    } else {
                        newName = tok;
                    }
                }
                if (!newName) {
                    writeErrorJsonl(streams.stderr, {
                        type: "https://problems.plurnk.xyz/client/usage",
                        title: "Missing workspace name",
                        status: 400,
                        detail: "usage: /workspace create <name> [--project-root <path>|--no-project-root]",
                    });
                    return "continue";
                }
                const nameCheck = validateWorkspaceName(newName, "name");
                if (!nameCheck.ok) {
                    writeErrorJsonl(streams.stderr, {
                        type: "https://problems.plurnk.xyz/client/usage",
                        title: "Invalid workspace name",
                        status: 400,
                        detail: nameCheck.detail,
                    });
                    return "continue";
                }
                await client.action("workspace.create", {
                    name: newName,
                    ...(projectRootOpt !== undefined ? { projectRoot: projectRootOpt } : {}),
                });
                ctx.setSession(await ctx.bindSession(newName, options.termSession || "session1"));
                streams.stdout.write(`workspace: ${ctx.getWorkspace()} (created)\n`);
                return "continue";
            }
            if (subOrWs === "archive") {
                if (args.length > 2) {
                    writeErrorJsonl(streams.stderr, {
                        type: "https://problems.plurnk.xyz/client/usage",
                        title: "Invalid /workspace archive arguments",
                        status: 400,
                        detail: "usage: /workspace archive [<name>]",
                    });
                    return "continue";
                }
                const targetName = args[1] ?? ctx.getWorkspace();
                await client.action("workspace.archive", { archived: true }, { workspace: targetName });
                streams.stdout.write(`workspace: ${targetName} (archived)\n`);
                return "continue";
            }
            if (subOrWs === "unarchive") {
                const targetName = args[1];
                if (!targetName || args.length > 2) {
                    writeErrorJsonl(streams.stderr, {
                        type: "https://problems.plurnk.xyz/client/usage",
                        title: "Missing workspace name",
                        status: 400,
                        detail: "usage: /workspace unarchive <name>",
                    });
                    return "continue";
                }
                await client.action("workspace.archive", { archived: false }, { workspace: targetName });
                streams.stdout.write(`workspace: ${targetName} (unarchived)\n`);
                return "continue";
            }
            ctx.setSession(await ctx.bindSession(subOrWs, options.termSession || "session1"));
            streams.stdout.write(`workspace: ${ctx.getWorkspace()}\n`);
            return "continue";
        }

        if (cmd === "rename") {
            const newName = args[0];
            if (!newName) {
                writeErrorJsonl(streams.stderr, {
                    type: "https://problems.plurnk.xyz/client/usage",
                    title: "Missing workspace name",
                    status: 400,
                    detail: "usage: /rename <name>",
                });
                return "continue";
            }
            const nameValidation = validateWorkspaceName(newName, "name");
            if (!nameValidation.ok) {
                writeErrorJsonl(streams.stderr, {
                    type: "https://problems.plurnk.xyz/client/usage",
                    title: "Invalid workspace name",
                    status: 400,
                    detail: nameValidation.detail,
                });
                return "continue";
            }
            await client.action(
                "workspace.rename",
                { from: ctx.getWorkspace(), name: newName },
                bindingContext(),
            );
            ctx.setWorkspace(newName);
            ctx.emitSessionBound(ctx.getSession());
            streams.stdout.write(`workspace: ${ctx.getWorkspace()}\n`);
            return "continue";
        }

        if (cmd === "models") {
            const rawTail = line.replace(/^\/\S+(?:\s+)?/u, "");
            let modelsParams: ReturnType<typeof parseModelsArgs>;
            try {
                const tokenized = rawTail.length > 0 ? tokenizeSlashArgs(rawTail) : [];
                modelsParams = parseModelsArgs(tokenized, { defaultLimit: 10 });
            } catch (err) {
                if (isRecord(err) && isRecord(err.problem)) {
                    writeErrorJsonl(streams.stderr, err.problem);
                    return "continue";
                }
                throw err;
            }
            const result = await client.action<Record<string, unknown>>("models.list", { ...modelsParams });
            streams.stdout.write(formatModelsRows(result));
            return "continue";
        }

        if (cmd === "loops") {
            const result = await client.action<{
                readonly items?: ReadonlyArray<Record<string, unknown>>;
            }>("session.loops", {}, bindingContext());
            const items = [...(result.items ?? [])].toSorted(
                (a, b) => Number(a.sequence ?? 0) - Number(b.sequence ?? 0),
            );
            if (items.length === 0) {
                streams.stdout.write("  (no loops yet)\n");
                return "continue";
            }
            for (const l of items) {
                const seq = String(l.sequence ?? "");
                const opening = typeof l.opening === "string" ? l.opening : "";
                const clipped = opening.length > 240 ? opening.slice(0, 240) : opening;
                const ellipsis = l.continued === true || opening.length > 240 ? "…" : "";
                const rawSource = typeof l.source === "string" ? l.source : "";
                const sender =
                    rawSource.length > 0 && !rawSource.startsWith("acp:")
                        ? `${rawSource.replace(/^session:\/\//u, "~")}: `
                        : "";
                const status = typeof l.status === "number" ? l.status : 200;
                const lifecycle = typeof l.lifecycle === "string" ? l.lifecycle : "";
                const mark =
                    status === 100 || lifecycle === "queued"
                        ? " ⏳"
                        : status === 102 || lifecycle === "running"
                          ? " ⌛︎"
                          : status === 202 || lifecycle === "parked"
                            ? " 💤"
                            : status === 499 || lifecycle === "cancelled"
                              ? " 🛑"
                              : status >= 400 || lifecycle === "failed"
                                ? " ❌"
                                : "";
                streams.stdout.write(`  ${seq}: ${sender}${clipped}${ellipsis}${mark}\n`);
            }
            return "continue";
        }

        if (cmd === "loop") {
            if (args.length > 1 || (args[0] !== undefined && !/^[1-9]\d*$/u.test(args[0]))) {
                streams.stdout.write("  usage: /loop [n]\n");
                return "continue";
            }
            const session = ctx.getSession();
            const listRes = await client.action<{
                readonly items?: ReadonlyArray<Record<string, unknown>>;
                readonly updates?: ReadonlyArray<SessionUpdate>;
            }>(
                "session.loops",
                args[0] !== undefined ? { loopSeq: Number.parseInt(args[0], 10) } : {},
                bindingContext(),
            );
            const items = [...(listRes.items ?? [])].toSorted(
                (a, b) => Number(a.sequence ?? 0) - Number(b.sequence ?? 0),
            );
            if (items.length === 0) {
                streams.stdout.write("  (no loops yet)\n");
                return "continue";
            }
            const targetSeq =
                args[0] !== undefined
                    ? Number.parseInt(args[0], 10)
                    : Number(items.at(-1)?.sequence ?? 1);
            const targetLoop = items.find((i) => Number(i.sequence) === targetSeq);
            if (!targetLoop) {
                streams.stdout.write(`  (no loop ${String(targetSeq)}; /loops lists them)\n`);
                return "continue";
            }
            const detailRes =
                args[0] !== undefined
                    ? listRes
                    : await client.action<{
                          readonly items?: ReadonlyArray<Record<string, unknown>>;
                          readonly updates?: ReadonlyArray<SessionUpdate>;
                      }>("session.loops", { loopSeq: targetSeq }, bindingContext());
            const tempSession = new AcpSession(session.sessionId);
            if (Array.isArray(detailRes.updates)) {
                for (const u of detailRes.updates) {
                    tempSession.applyUpdate(u);
                }
            }
            const history = [...extractChronologicalHistory(tempSession)];
            const loopOpening = typeof targetLoop.opening === "string" ? targetLoop.opening : "";
            if (loopOpening.length > 0 && !history.some((h) => h.kind === "user_message")) {
                history.unshift({
                    kind: "user_message",
                    id: `loop-${String(targetSeq)}`,
                    text: loopOpening,
                    blocks: [],
                });
            }
            let plainText = `── loop ${String(targetSeq)} ──\n`;
            if (Array.isArray(detailRes.updates) && history.length > 0) {
                const bodyItems: typeof history = [];
                const terminalReplies: typeof history = [];
                for (const item of history) {
                    const op =
                        item.kind === "agent_message"
                            ? (item.meta?.plurnk as { op?: unknown } | undefined)?.op
                            : undefined;
                    if (op === "done" || op === "fail") {
                        terminalReplies.push(item);
                    } else {
                        bodyItems.push(item);
                    }
                }
                for (const item of [...bodyItems, ...terminalReplies]) {
                    if (item.kind === "user_message") {
                        plainText += `🎤 ${item.text}\n`;
                    } else if (item.kind === "tool_call") {
                        plainText += `${item.title ?? item.name ?? item.toolCallId}\n`;
                    } else if (item.kind === "agent_message") {
                        plainText += `${item.text}\n`;
                    }
                }
            } else {
                const logResult = await client.action<{
                    readonly entries?: ReadonlyArray<Record<string, unknown>>;
                }>(
                    "log.read",
                    { loopSeq: targetSeq, limit: 100 },
                    bindingContext(),
                );
                plainText += formatLogEntries(logResult.entries ?? []);
            }
            writeEventJsonl(streams.events, {
                sessionUpdate: "loop_replay",
                loopSeq: targetSeq,
                history,
                text: plainText,
            });
            if (!ctx.hasCustomEventsStream) {
                streams.stdout.write(plainText);
            }
            return "continue";
        }

        if (cmd === "share") {
            const rawTail = line.replace(/^\/share(?:\s+)?/iu, "");
            let shareTokens: readonly string[];
            try {
                shareTokens = rawTail.length > 0 ? tokenizeSlashArgs(rawTail) : [];
            } catch (err) {
                if (isRecord(err) && isRecord(err.problem)) {
                    writeErrorJsonl(streams.stderr, err.problem);
                    return "continue";
                }
                throw err;
            }
            let dest: string | undefined;
            let rawFormat: string | undefined;
            let explicitSession: string | undefined;
            for (let i = 0; i < shareTokens.length; i += 1) {
                const tok = shareTokens[i] ?? "";
                if (tok === "--format") {
                    const next = shareTokens[++i];
                    if (next === undefined) {
                        writeErrorJsonl(streams.stderr, {
                            type: "https://problems.plurnk.xyz/client/usage",
                            title: "Missing --format value",
                            status: 400,
                            detail: "usage: /share [<dest>] [--format sqlite|digest-tar|digest|atif] [--session <name>]",
                        });
                        return "continue";
                    }
                    rawFormat = next;
                } else if (tok.startsWith("--format=")) {
                    rawFormat = tok.slice("--format=".length);
                } else if (tok === "--session") {
                    const next = shareTokens[++i];
                    if (next === undefined || next.trim().length === 0) {
                        writeErrorJsonl(streams.stderr, {
                            type: "https://problems.plurnk.xyz/client/usage",
                            title: "Missing --session value",
                            status: 400,
                            detail: "usage: /share [<dest>] [--format sqlite|digest-tar|digest|atif] [--session <name>]",
                        });
                        return "continue";
                    }
                    explicitSession = next.trim();
                } else if (tok.startsWith("--session=")) {
                    const val = tok.slice("--session=".length).trim();
                    if (val.length === 0) {
                        writeErrorJsonl(streams.stderr, {
                            type: "https://problems.plurnk.xyz/client/usage",
                            title: "Missing --session value",
                            status: 400,
                            detail: "usage: /share [<dest>] [--format sqlite|digest-tar|digest|atif] [--session <name>]",
                        });
                        return "continue";
                    }
                    explicitSession = val;
                } else if (tok.startsWith("--") || dest !== undefined) {
                    writeErrorJsonl(streams.stderr, {
                        type: "https://problems.plurnk.xyz/client/usage",
                        title: "Invalid /share arguments",
                        status: 400,
                        detail: "usage: /share [<dest>] [--format sqlite|digest-tar|digest|atif] [--session <name>]",
                    });
                    return "continue";
                } else {
                    dest = tok;
                }
            }
            let format: ReturnType<typeof parseShareFormatOption>;
            try {
                format = parseShareFormatOption(rawFormat);
            } catch (err) {
                if (isRecord(err) && isRecord(err.problem)) {
                    writeErrorJsonl(streams.stderr, err.problem);
                    return "continue";
                }
                throw err;
            }
            if (explicitSession !== undefined && format === undefined && dest === undefined) {
                format = "atif";
            }
            const active = ctx.getSession();
            const baseScope =
                format === "sqlite"
                    ? {}
                    : resolveSessionShareScope({
                          sessionId: active.sessionId,
                          sessionMeta: active.meta,
                          workspace: ctx.getWorkspace(),
                          session: ctx.getSessionName(),
                      });
            const scope =
                format === "sqlite"
                    ? {}
                    : explicitSession !== undefined
                      ? { ...baseScope, session: explicitSession }
                      : baseScope;
            const saved = await downloadShareToPath(client, options, {
                ...(dest !== undefined ? { dest } : {}),
                ...(format !== undefined ? { format } : {}),
                ...scope,
            });
            streams.stdout.write(`${saved.path}\n${SHARE_UNREDACTED_NOTICE}\n`);
            return "continue";
        }

        if (cmd === "rewind") {
            const rawCursor = args[0];
            if (!rawCursor || args.length > 1) {
                writeErrorJsonl(streams.stderr, {
                    type: "https://problems.plurnk.xyz/client/usage",
                    title: rawCursor ? "Invalid rewind arguments" : "Missing rewind cursor",
                    status: 400,
                    detail: "usage: /rewind <cursor>",
                });
                return "continue";
            }
            const active = ctx.getSession();
            const cursorId = resolveRewindCursorId(rawCursor, active.cursors);
            const res = await client.rewindSession(active.sessionId, cursorId);
            streams.stdout.write(`${formatRewindConfirmation(cursorId, res)}\n`);
            return "continue";
        }

        if (cmd === "import") {
            const filePath = args[0];
            if (!filePath) {
                writeErrorJsonl(streams.stderr, {
                    type: "https://problems.plurnk.xyz/client/usage",
                    title: "Missing import path",
                    status: 400,
                    detail: "usage: /import <path>",
                });
                return "continue";
            }
            const content = readFileSync(resolve(options.cwd, filePath), "utf8");
            const prev = ctx.getStagedComposerText();
            const nextStaged = prev.length > 0 ? `${prev}\n${content}` : content;
            ctx.setStagedComposerText(nextStaged);
            writeEventJsonl(streams.events, {
                sessionUpdate: "composer_updated",
                source: "import",
                path: filePath,
                text: nextStaged,
            });
            streams.stdout.write(content.endsWith("\n") ? content : `${content}\n`);
            return "continue";
        }

        if (cmd === "editor") {
            const editorCmd = resolveExternalEditorCommand(options.env, process.stdin.isTTY ? "vi" : "");
            if (!editorCmd) {
                writeErrorJsonl(streams.stderr, {
                    type: "https://problems.plurnk.xyz/client/editor-unavailable",
                    title: "Editor unavailable",
                    status: 400,
                    detail: "Set $VISUAL or $EDITOR to use /editor in non-TTY mode.",
                });
                return "continue";
            }
            const editedRaw = editInExternalEditor(ctx.getStagedComposerText(), options.env, {
                prefix: "plurnk-editor-",
                filename: "prompt.md",
                fallbackEditor: process.stdin.isTTY ? "vi" : "",
            });
            if (editedRaw !== null) {
                const edited = editedRaw.trim();
                ctx.setStagedComposerText("");
                writeEventJsonl(streams.events, {
                    sessionUpdate: "composer_updated",
                    source: "editor",
                    text: edited,
                });
                if (edited.length > 0) {
                    return await ctx.dispatchLine(edited);
                }
            }
            return "continue";
        }

        if (cmd === "script") {
            const filePath = args[0];
            if (!filePath) {
                writeErrorJsonl(streams.stderr, {
                    type: "https://problems.plurnk.xyz/client/usage",
                    title: "Missing script path",
                    status: 400,
                    detail: "usage: /script <path>",
                });
                return "continue";
            }
            const text = readFileSync(resolve(options.cwd, filePath), "utf8");
            const res = await client.action("op.exec", { text }, bindingContext());
            for (const r of res.results ?? []) {
                const out = formatExecResultLine(r);
                streams.stdout.write(out.endsWith("\n") ? out : `${out}\n`);
            }
            return "continue";
        }

        const configMap: Record<string, string> = {
            model: "model",
            effort: "thought_level",
            child: "child",
            mode: "mode",
            persona: "persona",
        };
        const mappedConfigId = configMap[cmd];
        if (mappedConfigId !== undefined) {
            const session = ctx.getSession();
            const arg = args[0];
            if (arg === undefined || arg.length === 0) {
                const opt = session.configOptions.find((o) => o.configId === mappedConfigId);
                if (opt !== undefined) {
                    streams.stdout.write(`${formatConfigOption(opt)}\n`);
                } else if (mappedConfigId === "model") {
                    streams.stdout.write("model (Model): none\n");
                }
                return "continue";
            }
            const value = cmd === "child" && arg === "inherit" ? "" : arg;
            const res = await client.setConfigOption(session.sessionId, mappedConfigId, value);
            session.configOptions = [...res.configOptions];
            let latestMeta = (res as { _meta?: unknown })._meta;
            if (cmd === "model" && args[1]) {
                const effortRes = await client.setConfigOption(
                    session.sessionId,
                    "thought_level",
                    args[1],
                );
                session.configOptions = [...effortRes.configOptions];
                latestMeta = (effortRes as { _meta?: unknown })._meta ?? latestMeta;
            }
            writeEventJsonl(streams.events, {
                sessionUpdate: "config_option_update",
                configOptions: session.configOptions,
                ...(latestMeta !== undefined ? { _meta: latestMeta } : {}),
            });
            const opt = session.configOptions.find((o) => o.configId === mappedConfigId);
            if (opt !== undefined) {
                streams.stdout.write(`${formatConfigOption(opt)}\n`);
            }
            return "continue";
        }

        if (cmd === "actors" || cmd === "config" || cmd === "read" || cmd === "find") {
            const rawTail = line.replace(/^\/\S+(?:\s+)?/u, "");
            let cmdArgs: readonly string[];
            try {
                cmdArgs = rawTail.length > 0 ? tokenizeSlashArgs(rawTail) : [];
            } catch (err) {
                if (isRecord(err) && isRecord(err.problem)) {
                    writeErrorJsonl(streams.stderr, err.problem);
                    return "continue";
                }
                throw err;
            }
            const io = {
                surface: "repl" as const,
                stdout: streams.stdout,
                onError: (problem: {
                    readonly type: string;
                    readonly title: string;
                    readonly status: number;
                    readonly detail: string;
                    readonly diagnostic?: string;
                    readonly recovery?: string;
                    readonly retryable?: boolean;
                }) => writeErrorJsonl(streams.stderr, problem),
            };
            if (cmd === "actors") {
                await executeActorsCommand(client, cmdArgs, bindingContext(), io);
            } else if (cmd === "config") {
                await executeStage2ConfigCommand(client, cmdArgs, bindingContext(), io);
            } else if (cmd === "read") {
                await executeReadCommand(client, cmdArgs, bindingContext(), io);
            } else {
                await executeFindCommand(client, cmdArgs, bindingContext(), io);
            }
            return "continue";
        }

        if (["mcp", "skills", "members", "env", "schedule", "personas"].includes(cmd)) {
            const rawTail = line.replace(/^\/\S+(?:\s+)?/u, "");
            let familyArgs: readonly string[];
            try {
                familyArgs = rawTail.length > 0 ? tokenizeSlashArgs(rawTail) : [];
            } catch (err) {
                if (isRecord(err) && isRecord(err.problem)) {
                    writeErrorJsonl(streams.stderr, err.problem);
                    return "continue";
                }
                throw err;
            }
            await handleFamilyCommand(cmd, familyArgs);
            return "continue";
        }

        if (cmd === "login") {
            const oauth = ctx.beginLocalOAuth("login");
            const timeout = createOAuthTimeoutSignal(
                options.oauthTimeoutMs,
                `OAuth login for ${options.url} timed out after ${String(options.oauthTimeoutMs)} ms (PLURNK_CLIENT_OAUTH_TIMEOUT_MS). Re-run /login to try again.`,
                oauth.signal,
            );
            try {
                const grant = await options.credential.login(options.url, {
                    signal: timeout.signal,
                    write: (message) => streams.stdout.write(message),
                });
                streams.stdout.write(`authorized: ${grant.issuer} (${options.credential.grantsPath()})\n`);
            } finally {
                timeout.dispose();
                oauth.finish();
            }
            return "continue";
        }

        if (cmd === "logout") {
            try {
                await client.logout();
            } catch {
                // best-effort ACP logout
            }
            const { revoked, origin } = await options.credential.logout(options.url);
            streams.stdout.write(revoked ? `logged out: ${origin}\n` : `no stored grant for ${origin}\n`);
            return "continue";
        }

        const rawCmd = parts[0] ?? "";
        const advertisedMatch = ctx.getSession().availableCommands.some(
            (c) => c.type === "command" && c.name.toLowerCase() === rawCmd.toLowerCase(),
        );
        if (advertisedMatch && ctx.forwardPromptLine !== undefined) {
            return await ctx.forwardPromptLine(line);
        }

        writeErrorJsonl(streams.stderr, {
            type: "https://problems.plurnk.xyz/client/unknown-command",
            title: "Unknown command",
            status: 400,
            detail: `Unknown interactive command: /${rawCmd || cmd}`,
        });
    } catch (err) {
        const extracted = extractActionProblem(err);
        writeErrorJsonl(streams.stderr, {
            type: "https://problems.plurnk.xyz/client/command-failed",
            title: extracted?.title ?? "Command failed",
            status: extracted?.status ?? 500,
            detail: extracted !== null ? extracted.detail : formatActionErrorDetail(err),
            ...(extracted?.diagnostic !== undefined ? { diagnostic: extracted.diagnostic } : {}),
            ...(extracted?.recovery !== undefined ? { recovery: extracted.recovery } : {}),
            ...(extracted?.retryable !== undefined ? { retryable: extracted.retryable } : {}),
        });
    }
    return "continue";
};
