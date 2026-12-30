// Standalone CLI subcommands (`session`, `config`, `models`, `workspace`,
// `log read`, `read`, `script`, `completion`, and family commands)
// ({§cli-subcommands}, {§cli-configuration-source}, {§cli-interactive-command-discovery}).

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
    SessionConfigOption,
    ToolCallContent,
    type SessionUpdate,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import {
    formatBytes,
    formatStorageReclaimReport,
    formatStorageStatusReport,
    formatUsageStatusReport,
    parseModelsArgs as kitParseModelsArgs,
    renderCommandUsage,
    type ModelsSortOrder,
    type ParsedModelsArgs,
} from "@plurnk/plurnk-client-kit";
import {
    isRecord,
    validateWorkspaceName,
} from "@plurnk/plurnk-contracts";
import { AcpClient } from "./acp-client.ts";
import { AcpSession, contentBlockToText } from "./acp-session.ts";
import {
    assertSessionAuthority,
    ClientCliError,
    closeClient,
    ensureDaemonConnected,
    openCliSession,
    type CliCommonOptions,
} from "./cli-connection.ts";
import {
    runCliDaemon,
    runCliLogin,
    runCliLogout,
    runCliUpdate,
    runCliVersion,
} from "./cli-daemon-auth.ts";
import {
    downloadShareToPath,
    expandSharePath,
    resolveSessionShareScope,
    runCliShare,
    SHARE_UNREDACTED_NOTICE,
    type ShareDownloadResult,
} from "./cli-share.ts";
import {
    executeActorsCommand,
    executeFamilyCommand,
    executeFindCommand,
    executeReadCommand,
    executeStage2ConfigCommand,
    extractChronologicalHistory,
    formatActionErrorDetail,
    formatExecResultLine,
    formatLogEntries,
    formatModelsRows,
    formatWorkspacesRows,
    resolvePersonasFamilyCommand,
} from "./repl-commands.ts";
import { formatRewindConfirmation, resolveRewindCursorId } from "./repl-slash-commands.ts";
import { runCliAcp, type CliAcpStreams } from "./cli-acp.ts";
import { runCliCompletion } from "./cli-options.ts";
import { buildChromiumAppArgs, findChromiumAppBrowser, resolveWebUrl, runCliWeb, type WebLauncher } from "./cli-web.ts";

export {
    buildChromiumAppArgs,
    downloadShareToPath,
    expandSharePath,
    findChromiumAppBrowser,
    resolveSessionShareScope,
    resolveWebUrl,
    runCliAcp,
    runCliCompletion,
    runCliDaemon,
    runCliLogin,
    runCliLogout,
    runCliShare,
    runCliUpdate,
    runCliVersion,
    runCliWeb,
    SHARE_UNREDACTED_NOTICE,
    type CliAcpStreams,
    type ShareDownloadResult,
    type WebLauncher,
};

export const COLLECTION_PAGE_SIZE = 10;

const subcommandUsageError = (title: string, detail: string): ClientCliError =>
    new ClientCliError(
        {
            type: "https://problems.plurnk.xyz/client/usage",
            title,
            status: 400,
            detail,
        },
        64,
    );

const reportCliSubcommandProblem = (
    problem: {
        readonly type: string;
        readonly title: string;
        readonly status: number;
        readonly detail: string;
        readonly diagnostic?: string;
        readonly recovery?: string;
    },
    json: boolean | undefined,
): number => {
    const exitCode = problem.type === "https://problems.plurnk.xyz/client/usage" ? 64 : 1;
    if (json) {
        process.stdout.write(`${JSON.stringify({ schemaVersion: 6, problem })}\n`);
    } else {
        process.stderr.write(`plurnk: ${formatActionErrorDetail(problem)}\n`);
    }
    return exitCode;
};

export const parseModelsArgs = (args: readonly string[]): ParsedModelsArgs & { readonly limit: number } => {
    try {
        const parsed = kitParseModelsArgs(args, { defaultLimit: COLLECTION_PAGE_SIZE });
        return {
            ...parsed,
            limit: parsed.limit ?? COLLECTION_PAGE_SIZE,
        };
    } catch (err) {
        if (isRecord(err) && isRecord(err.problem)) {
            const p = err.problem;
            throw new ClientCliError(
                {
                    type: typeof p.type === "string" ? p.type : "https://problems.plurnk.xyz/client/usage",
                    title: typeof p.title === "string" ? p.title : "Invalid models arguments",
                    status: typeof p.status === "number" ? p.status : 400,
                    detail: typeof p.detail === "string" ? p.detail : String(err),
                },
                64,
            );
        }
        throw err;
    }
};

export const runCliListSessions = async (
    options: CliCommonOptions,
    listOptions?: { readonly archived?: "exclude" | "include" | "only" },
): Promise<number> => {
    const client = new AcpClient({
        url: options.url,
        credential: options.credential,
        env: options.env,
    });
    try {
        await ensureDaemonConnected(client, options);
        assertSessionAuthority(client);
        const res = await client.listSessions(
            options.cwd,
            listOptions?.archived !== undefined ? { archived: listOptions.archived } : undefined,
        );
        if (options.json) {
            process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
            return 0;
        }
        if (res.sessions.length === 0) {
            process.stdout.write("No sessions.\n");
            return 0;
        }
        for (const s of res.sessions) {
            const title = s.title ? `  ${s.title}` : "";
            const updated = s.updatedAt ? `  (${s.updatedAt})` : "";
            const archived =
                (s as { archived?: unknown; archivedAt?: unknown }).archived === true ||
                typeof (s as { archivedAt?: unknown }).archivedAt === "string"
                    ? "  [archived]"
                    : "";
            process.stdout.write(`${s.sessionId}\t${s.cwd}${title}${updated}${archived}\n`);
        }
        return 0;
    } finally {
        await closeClient(client);
    }
};

export const runCliNewSession = async (options: CliCommonOptions): Promise<number> => {
    const client = new AcpClient({
        url: options.url,
        credential: options.credential,
        env: options.env,
    });
    try {
        await ensureDaemonConnected(client, options);
        const session = await openCliSession(client, { ...options, sessionId: undefined });
        if (options.json) {
            process.stdout.write(
                `${JSON.stringify(
                    {
                        sessionId: session.sessionId,
                        configOptions: session.configOptions,
                    },
                    null,
                    2,
                )}\n`,
            );
        } else {
            process.stdout.write(`${session.sessionId}\n`);
        }
        return 0;
    } finally {
        await closeClient(client);
    }
};

export const runCliResumeSession = async (
    sessionId: string,
    options: CliCommonOptions,
): Promise<number> => {
    const client = new AcpClient({
        url: options.url,
        credential: options.credential,
        env: options.env,
    });
    try {
        await ensureDaemonConnected(client, options);
        const session = await openCliSession(client, { ...options, sessionId }, undefined, true);
        if (options.json) {
            process.stdout.write(
                `${JSON.stringify(
                    {
                        sessionId: session.sessionId,
                        state: session.state,
                        stopReason: session.stopReason,
                        configOptions: session.configOptions,
                        usage: session.usage,
                        items: session.items,
                    },
                    null,
                    2,
                )}\n`,
            );
            return 0;
        }
        for (const item of session.items) {
            switch (item.kind) {
                case "user_message":
                    process.stdout.write(`> ${item.text}\n`);
                    break;
                case "agent_thought":
                    process.stdout.write(`[thought] ${item.text}\n`);
                    break;
                case "agent_message":
                    process.stdout.write(`${item.text}\n`);
                    break;
                case "tool_call": {
                    const label = item.title ?? item.name ?? item.toolCallId;
                    process.stdout.write(`[tool:${item.status ?? "pending"}] ${label}\n`);
                    for (const c of item.content) {
                        if (ToolCallContent.isContent(c)) {
                            process.stdout.write(`  ${contentBlockToText(c.content)}\n`);
                        } else if (ToolCallContent.isDiff(c)) {
                            process.stdout.write(`  [diff]\n`);
                        } else if (ToolCallContent.isSession(c)) {
                            process.stdout.write(`  [session] ${c.sessionId}\n`);
                        }
                    }
                    break;
                }
                case "terminal":
                    process.stdout.write(`[terminal] ${item.command ?? item.terminalId}\n`);
                    if (item.outputText.length > 0) {
                        process.stdout.write(
                            item.outputText.endsWith("\n") ? item.outputText : `${item.outputText}\n`,
                        );
                    }
                    break;
                case "notice": {
                    const problemDetail = (
                        item.meta as { plurnk?: { problem?: { detail?: unknown } } } | undefined
                    )?.plurnk?.problem?.detail;
                    const rawDesc =
                        typeof problemDetail === "string" && problemDetail.trim().length > 0
                            ? problemDetail.trim()
                            : typeof item.description === "string" && item.description.trim().length > 0
                              ? item.description.trim().replace(/^problem:\s*/u, "")
                              : "";
                    process.stdout.write(`[${item.severity}] ${rawDesc || item.title}\n`);
                    break;
                }
                default:
                    break;
            }
        }
        return 0;
    } finally {
        await closeClient(client);
    }
};

export const runCliForkSession = async (
    sessionId: string,
    options: CliCommonOptions,
): Promise<number> => {
    const client = new AcpClient({
        url: options.url,
        credential: options.credential,
        env: options.env,
    });
    try {
        await ensureDaemonConnected(client, options);
        assertSessionAuthority(client);
        const res = await client.forkSession(sessionId, options.cwd);
        if (options.json) {
            process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
        } else {
            process.stdout.write(`${res.sessionId}\n`);
        }
        return 0;
    } finally {
        await closeClient(client);
    }
};

const resolveTargetCliSessionId = async (
    client: AcpClient,
    sessionArg: string | undefined,
    options: CliCommonOptions,
): Promise<string> => {
    if (sessionArg !== undefined && sessionArg.includes("#")) {
        return sessionArg;
    }
    if (sessionArg !== undefined && options.workspace !== undefined && options.workspace.length > 0) {
        return `${options.workspace}#${sessionArg}`;
    }
    if (sessionArg !== undefined) {
        return sessionArg;
    }
    const opened = await openCliSession(client, {
        ...options,
        sessionId: options.sessionId ?? options.termSession ?? "session1",
    });
    return opened.sessionId;
};

export const runCliArchiveSession = async (
    sessionId: string | undefined,
    archived: boolean,
    options: CliCommonOptions,
): Promise<number> => {
    if (!archived && !sessionId) {
        throw subcommandUsageError("Missing session id", "plurnk session unarchive requires a <sessionId>.");
    }
    const client = new AcpClient({
        url: options.url,
        credential: options.credential,
        env: options.env,
    });
    try {
        await ensureDaemonConnected(client, options);
        assertSessionAuthority(client);
        const targetId = await resolveTargetCliSessionId(client, sessionId, options);
        if (archived) {
            await client.archiveSession(targetId);
            if (options.json) {
                process.stdout.write(`${JSON.stringify({ archived: targetId }, null, 2)}\n`);
            } else {
                process.stdout.write(`Archived ${targetId}\n`);
            }
        } else {
            await client.unarchiveSession(targetId);
            if (options.json) {
                process.stdout.write(`${JSON.stringify({ unarchived: targetId }, null, 2)}\n`);
            } else {
                process.stdout.write(`Unarchived ${targetId}\n`);
            }
        }
        return 0;
    } finally {
        await closeClient(client);
    }
};

export const runCliTitleSession = async (
    sessionId: string | undefined,
    title: string,
    options: CliCommonOptions,
): Promise<number> => {
    const trimmedTitle = title.trim();
    if (trimmedTitle.length === 0) {
        throw subcommandUsageError("Missing session title", "plurnk session title requires a non-empty <title>.");
    }
    const client = new AcpClient({
        url: options.url,
        credential: options.credential,
        env: options.env,
    });
    try {
        await ensureDaemonConnected(client, options);
        assertSessionAuthority(client);
        const targetId = await resolveTargetCliSessionId(client, sessionId, options);
        const res = await client.setSessionTitle(targetId, trimmedTitle);
        const finalTitle = typeof res?.title === "string" && res.title.length > 0 ? res.title : trimmedTitle;
        if (options.json) {
            process.stdout.write(`${JSON.stringify({ sessionId: targetId, title: finalTitle }, null, 2)}\n`);
        } else {
            process.stdout.write(`${finalTitle}\n`);
        }
        return 0;
    } finally {
        await closeClient(client);
    }
};

export const runCliRewindSession = async (
    sessionId: string | undefined,
    rawCursor: string,
    options: CliCommonOptions,
): Promise<number> => {
    if (!rawCursor || rawCursor.trim().length === 0) {
        throw subcommandUsageError("Missing rewind cursor", "plurnk session rewind requires a <cursor>.");
    }
    const client = new AcpClient({
        url: options.url,
        credential: options.credential,
        env: options.env,
    });
    try {
        await ensureDaemonConnected(client, options);
        assertSessionAuthority(client);
        const opened = await openCliSession(
            client,
            {
                ...options,
                sessionId: sessionId ?? options.sessionId ?? options.termSession ?? "session1",
            },
            undefined,
            true,
        );
        const cursorId = resolveRewindCursorId(rawCursor, opened.cursors);
        const res = await client.rewindSession(opened.sessionId, cursorId);
        if (options.json) {
            process.stdout.write(
                `${JSON.stringify(
                    {
                        sessionId: opened.sessionId,
                        cursorId,
                        ...(isRecord(res) ? res : {}),
                    },
                    null,
                    2,
                )}\n`,
            );
        } else {
            process.stdout.write(`${formatRewindConfirmation(cursorId, res)}\n`);
        }
        return 0;
    } finally {
        await closeClient(client);
    }
};

export const runCliLoops = async (
    mode: "list" | "single",
    requestedSeq: number | undefined,
    options: CliCommonOptions,
): Promise<number> => {
    const client = new AcpClient({
        url: options.url,
        credential: options.credential,
        env: options.env,
    });
    try {
        await ensureDaemonConnected(client, options);
        assertSessionAuthority(client);
        const binding = {
            workspace: options.workspace,
            session: options.sessionId ?? options.termSession ?? "session1",
            cwd: options.cwd,
        };
        const res = await client.action<{
            readonly items?: ReadonlyArray<Record<string, unknown>>;
            readonly updates?: ReadonlyArray<SessionUpdate>;
        }>(
            "session.loops",
            mode === "single" && requestedSeq !== undefined ? { loopSeq: requestedSeq } : {},
            binding,
        );
        const items = [...(res.items ?? [])].toSorted(
            (a, b) => Number(a.sequence ?? 0) - Number(b.sequence ?? 0),
        );
        if (mode === "list") {
            if (options.json) {
                process.stdout.write(`${JSON.stringify({ items }, null, 2)}\n`);
                return 0;
            }
            if (items.length === 0) {
                process.stdout.write("(no loops yet)\n");
                return 0;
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
                process.stdout.write(`${seq}: ${sender}${clipped}${ellipsis}${mark}\n`);
            }
            return 0;
        }

        if (items.length === 0) {
            if (options.json) {
                process.stdout.write(`${JSON.stringify({ loopSeq: requestedSeq ?? null, items: [], updates: [] }, null, 2)}\n`);
            } else {
                process.stdout.write("(no loops yet)\n");
            }
            return 0;
        }
        const targetSeq = requestedSeq ?? Number(items.at(-1)?.sequence ?? 1);
        const targetLoop = items.find((i) => Number(i.sequence) === targetSeq);
        if (!targetLoop) {
            return reportCliSubcommandProblem(
                {
                    type: "https://problems.plurnk.xyz/client/not-found",
                    title: "Loop not found",
                    status: 404,
                    detail: `Loop ${String(targetSeq)} not found.`,
                },
                options.json,
            );
        }
        const detailRes =
            requestedSeq !== undefined
                ? res
                : await client.action<{
                      readonly items?: ReadonlyArray<Record<string, unknown>>;
                      readonly updates?: ReadonlyArray<SessionUpdate>;
                  }>("session.loops", { loopSeq: targetSeq }, binding);
        if (options.json) {
            process.stdout.write(`${JSON.stringify({ loopSeq: targetSeq, ...detailRes }, null, 2)}\n`);
            return 0;
        }
        const tempSession = new AcpSession("cli-loop");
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
            for (const item of history) {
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
            }>("log.read", { loopSeq: targetSeq, limit: 100 }, binding);
            plainText += formatLogEntries(logResult.entries ?? []);
        }
        process.stdout.write(plainText);
        return 0;
    } finally {
        await closeClient(client);
    }
};

export const runCliDeleteSession = async (
    sessionId: string,
    options: CliCommonOptions,
): Promise<number> => {
    const client = new AcpClient({
        url: options.url,
        credential: options.credential,
        env: options.env,
    });
    try {
        await ensureDaemonConnected(client, options);
        assertSessionAuthority(client);
        await client.deleteSession(sessionId);
        if (options.json) {
            process.stdout.write(`${JSON.stringify({ deleted: sessionId }, null, 2)}\n`);
        } else {
            process.stdout.write(`Deleted ${sessionId}\n`);
        }
        return 0;
    } finally {
        await closeClient(client);
    }
};

export const formatConfigOption = (opt: SessionConfigOption): string => {
    if (SessionConfigOption.isBoolean(opt)) {
        return `${opt.configId} (${opt.name}): ${String(opt.currentValue)}`;
    }
    if (SessionConfigOption.isSelect(opt)) {
        const displayValue = opt.currentValue.length > 0 ? opt.currentValue : "none";
        const choices: string[] = [];
        for (const entry of opt.options) {
            if ("options" in entry) {
                for (const sub of entry.options) {
                    choices.push(sub.value === opt.currentValue ? `*${sub.value}` : sub.value);
                }
            } else {
                choices.push(entry.value === opt.currentValue ? `*${entry.value}` : entry.value);
            }
        }
        if (choices.length > 12) {
            return `${opt.configId} (${opt.name}): ${displayValue}`;
        }
        return `${opt.configId} (${opt.name}): ${displayValue} [${choices.join(", ")}]`;
    }
    return `${opt.configId} (${opt.name})`;
};

export const runCliConfig = async (
    configId: string | undefined,
    value: string | undefined,
    options: CliCommonOptions,
): Promise<number> => {
    const client = new AcpClient({
        url: options.url,
        credential: options.credential,
        env: options.env,
    });
    try {
        await ensureDaemonConnected(client, options);
        const session = await openCliSession(client, {
            ...options,
            sessionId: options.sessionId ?? options.termSession ?? "session1",
            ...(configId === "mode" ? { yolo: false } : {}),
            ...(configId === "persona" ? { persona: undefined } : {}),
            ...(configId === "thought_level" ? { effort: undefined } : {}),
            ...(configId === "model" ? { model: undefined } : {}),
        });
        if (configId !== undefined) {
            const existing = session.configOptions.find((o) => o.configId === configId);
            if (existing === undefined) {
                const known = session.configOptions.map((o) => o.configId);
                const serviceHint =
                    configId === "show" || configId === "check" || configId === "defaults" || configId === "edit"
                        ? ` To inspect or manage daemon configuration, run: plurnk daemon config ${configId}`
                        : " To inspect daemon configuration, run: plurnk daemon config";
                const detail = `Unknown session config option "${configId}" (available: ${known.join(", ") || "none"}).${serviceHint}`;
                throw subcommandUsageError("Invalid configuration option", detail);
            }
            if (value !== undefined) {
                let parsedValue: string | boolean = value;
                if (SessionConfigOption.isBoolean(existing)) {
                    if (value === "true" || value === "1") {
                        parsedValue = true;
                    } else if (value === "false" || value === "0") {
                        parsedValue = false;
                    } else {
                        throw subcommandUsageError(
                            "Invalid boolean value",
                            `Boolean config option "${configId}" requires true, false, 1, or 0 (got "${value}").`,
                        );
                    }
                }
                const res = await client.setConfigOption(session.sessionId, configId, parsedValue);
                session.configOptions = [...res.configOptions];
            }
        }
        const selected =
            configId === undefined
                ? session.configOptions
                : session.configOptions.filter((o) => o.configId === configId);
        if (options.json) {
            process.stdout.write(
                `${JSON.stringify(
                    {
                        sessionId: session.sessionId,
                        configOptions: selected,
                    },
                    null,
                    2,
                )}\n`,
            );
            return 0;
        }
        for (const opt of selected) {
            process.stdout.write(`${formatConfigOption(opt)}\n`);
        }
        return 0;
    } finally {
        await closeClient(client);
    }
};

export const runCliModels = async (
    searchTerms: readonly string[],
    query: {
        readonly provider?: string;
        readonly sort?: ModelsSortOrder;
        readonly minInputPer1M?: number;
        readonly maxInputPer1M?: number;
        readonly all?: boolean;
        readonly offset?: number;
        readonly limit?: number;
    },
    options: CliCommonOptions,
): Promise<number> => {
    const client = new AcpClient({
        url: options.url,
        credential: options.credential,
        env: options.env,
    });
    try {
        await ensureDaemonConnected(client, options);
        const result = await client.action<Record<string, unknown>>("models.list", {
            ...(searchTerms.length > 0 ? { search: searchTerms.join(" ") } : {}),
            ...(query.provider !== undefined ? { provider: query.provider } : {}),
            ...(query.sort !== undefined ? { sort: query.sort } : {}),
            ...(query.minInputPer1M !== undefined ? { minInputPer1M: query.minInputPer1M } : {}),
            ...(query.maxInputPer1M !== undefined ? { maxInputPer1M: query.maxInputPer1M } : {}),
            ...(query.all !== undefined ? { all: query.all } : {}),
            ...(query.offset !== undefined ? { offset: query.offset } : {}),
            limit: query.limit ?? COLLECTION_PAGE_SIZE,
        });
        if (options.json) {
            process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
            return 0;
        }
        process.stdout.write(formatModelsRows(result));
        return 0;
    } finally {
        await closeClient(client);
    }
};

export const formatStorageStatus = (raw: Readonly<Record<string, unknown>>): string =>
    `${formatStorageStatusReport(raw, { indent: "  ", reclaimCommand: "plurnk storage reclaim" })}\n`;

export const formatStorageReclaimResult = (raw: Readonly<Record<string, unknown>>): string =>
    `${formatStorageReclaimReport(raw)}\n`;

export const formatUsageStatus = (raw: Readonly<Record<string, unknown>>): string =>
    `${formatUsageStatusReport(raw)}\n`;

export const runCliUsage = async (
    query: {
        readonly explicitWorkspace?: string;
        readonly days?: number;
        readonly timeZone?: string;
    },
    options: CliCommonOptions,
): Promise<number> => {
    const client = new AcpClient({
        url: options.url,
        credential: options.credential,
        env: options.env,
    });
    try {
        await ensureDaemonConnected(client, options);
        const result = await client.action<Record<string, unknown>>("service.usage.status", {
            ...(query.explicitWorkspace !== undefined ? { workspace: query.explicitWorkspace } : {}),
            ...(query.days !== undefined ? { days: query.days } : {}),
            ...(query.timeZone !== undefined ? { timeZone: query.timeZone } : {}),
        });
        if (options.json) {
            process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        } else {
            process.stdout.write(formatUsageStatus(result));
        }
        return 0;
    } finally {
        await closeClient(client);
    }
};

export const runCliStorage = async (
    sub: string | undefined,
    options: CliCommonOptions,
): Promise<number> => {
    const mode = (sub ?? "status").toLowerCase();
    if (mode !== "status" && mode !== "reclaim") {
        throw subcommandUsageError(
            "Unknown storage subcommand",
            `Unknown storage subcommand "${String(sub)}". Expected: plurnk storage [status|reclaim]`,
        );
    }
    const client = new AcpClient({
        url: options.url,
        credential: options.credential,
        env: options.env,
    });
    try {
        await ensureDaemonConnected(client, options);
        if (mode === "reclaim") {
            const result = await client.action<Record<string, unknown>>("service.storage.reclaim", {});
            if (options.json) {
                process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
            } else {
                process.stdout.write(formatStorageReclaimResult(result));
            }
            return 0;
        }
        const result = await client.action<Record<string, unknown>>("service.storage.status", {
            ...(options.workspace !== undefined ? { workspace: options.workspace } : {}),
            refresh: true,
        });
        if (options.json) {
            process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        } else {
            process.stdout.write(formatStorageStatus(result));
        }
        return 0;
    } finally {
        await closeClient(client);
    }
};

export const runCliWorkspace = async (
    sub: string | undefined,
    arg1: string | undefined,
    arg2: string | undefined,
    options: CliCommonOptions,
    workspaceOptions?: {
        readonly deleteFiles?: boolean;
        readonly includeArchived?: boolean;
        readonly projectRoot?: string | null;
    },
): Promise<number> => {
    const client = new AcpClient({
        url: options.url,
        credential: options.credential,
        env: options.env,
    });
    try {
        await ensureDaemonConnected(client, options);
        if (sub === "list" || sub === undefined) {
            const result = await client.action<Record<string, unknown>>(
                "workspace.list",
                workspaceOptions?.includeArchived ? { includeArchived: true } : {},
            );
            if (options.json) {
                process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
                return 0;
            }
            process.stdout.write(formatWorkspacesRows(result));
            return 0;
        }
        if (sub === "create") {
            if (!arg1) {
                throw subcommandUsageError(
                    "Missing workspace name",
                    "plurnk workspace create requires <name>.",
                );
            }
            const nameValidation = validateWorkspaceName(arg1, "name");
            if (!nameValidation.ok) {
                throw subcommandUsageError("Invalid workspace name", nameValidation.detail);
            }
            const resolvedRoot =
                workspaceOptions?.projectRoot === null
                    ? null
                    : workspaceOptions?.projectRoot !== undefined
                      ? resolve(options.cwd, workspaceOptions.projectRoot)
                      : options.projectRoot === ""
                        ? null
                        : options.projectRoot !== undefined
                          ? resolve(options.cwd, options.projectRoot)
                          : undefined;
            const result = await client.action("workspace.create", {
                name: arg1,
                ...(resolvedRoot !== undefined ? { projectRoot: resolvedRoot } : {}),
            });
            if (options.json) {
                process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
            } else {
                process.stdout.write(`${result.workspaceName ?? arg1}\n`);
            }
            return 0;
        }
        if (sub === "sessions") {
            const wsName = arg1 ?? options.workspace;
            const result = await client.action(
                "workspace.sessions",
                workspaceOptions?.includeArchived ? { includeArchived: true } : {},
                { workspace: wsName },
            );
            if (options.json) {
                process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
                return 0;
            }
            const rec = result as Record<string, unknown>;
            const sessions = Array.isArray(rec.sessions) ? rec.sessions : [];
            for (const s of sessions) {
                const r = s as Record<string, unknown>;
                const arch =
                    typeof r.archivedAt === "string" && r.archivedAt.length > 0 ? "\tarchived" : "";
                const title =
                    typeof r.title === "string" && r.title.trim().length > 0 ? `\t${r.title.trim()}` : "";
                process.stdout.write(`${String(r.name)}\t${String(r.lifecycle ?? "idle")}${title}${arch}\n`);
            }
            return 0;
        }
        if (sub === "archive" || sub === "unarchive") {
            const targetWs = arg1 ?? (sub === "archive" ? options.workspace : undefined);
            if (!targetWs) {
                throw subcommandUsageError(
                    "Missing workspace name",
                    `plurnk workspace ${sub} requires <name>.`,
                );
            }
            const result = await client.action(
                "workspace.archive",
                { archived: sub === "archive" },
                { workspace: targetWs },
            );
            if (options.json) {
                process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
            } else {
                process.stdout.write(
                    `${sub === "archive" ? "Archived" : "Unarchived"} workspace ${targetWs}\n`,
                );
            }
            return 0;
        }
        if (sub === "rename") {
            if (!arg1 || !arg2) {
                throw subcommandUsageError(
                    "Missing workspace arguments",
                    "plurnk workspace rename requires <name> <newname>.",
                );
            }
            const nameValidation = validateWorkspaceName(arg2, "newname");
            if (!nameValidation.ok) {
                throw subcommandUsageError("Invalid workspace name", nameValidation.detail);
            }
            const result = await client.action(
                "workspace.rename",
                { from: arg1, name: arg2 },
                { workspace: arg1 },
            );
            if (options.json) {
                process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
            } else {
                process.stdout.write(`${arg2}\n`);
            }
            return 0;
        }
        if (sub === "delete") {
            if (!arg1) {
                throw subcommandUsageError(
                    "Missing workspace name",
                    "plurnk workspace delete requires <name>.",
                );
            }
            const result = await client.action<{
                readonly id: number;
                readonly deletedFiles: boolean;
                readonly reclaimedBytes: number;
            }>(
                "workspace.delete",
                {
                    ...(workspaceOptions?.deleteFiles === undefined
                        ? {}
                        : { deleteFiles: workspaceOptions.deleteFiles }),
                },
                { workspace: arg1 },
            );
            if (options.json) {
                process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
            } else {
                const suffix = result.deletedFiles ? ", files removed" : "";
                process.stdout.write(
                    `Deleted workspace ${arg1} (reclaimed ${formatBytes(result.reclaimedBytes)}${suffix})\n`,
                );
            }
            return 0;
        }
        throw subcommandUsageError(
            "Unknown workspace subcommand",
            `Unknown workspace subcommand "${String(sub)}". Expected: list, create, sessions, rename, archive, unarchive, or delete.`,
        );
    } finally {
        await closeClient(client);
    }
};

export const runCliLogRead = async (
    filters: {
        readonly loopId?: number;
        readonly loopSeq?: number;
        readonly lastLoops?: number;
        readonly turnId?: number;
        readonly sinceId?: number;
        readonly limit?: number;
    },
    options: CliCommonOptions,
): Promise<number> => {
    const client = new AcpClient({
        url: options.url,
        credential: options.credential,
        env: options.env,
    });
    try {
        await ensureDaemonConnected(client, options);
        assertSessionAuthority(client);
        const result = await client.action<{ readonly entries?: unknown[] }>(
            "log.read",
            {
                ...(filters.loopId !== undefined ? { loopId: filters.loopId } : {}),
                ...(filters.loopSeq !== undefined ? { loopSeq: filters.loopSeq } : {}),
                ...(filters.lastLoops !== undefined ? { lastLoops: filters.lastLoops } : {}),
                ...(filters.turnId !== undefined ? { turnId: filters.turnId } : {}),
                ...(filters.sinceId !== undefined ? { sinceId: filters.sinceId } : {}),
                limit: filters.limit ?? 100,
            },
            {
                workspace: options.workspace,
                session: options.sessionId ?? options.termSession,
                cwd: options.cwd,
            },
        );
        if (options.json) {
            process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
            return 0;
        }
        process.stdout.write(formatLogEntries(Array.isArray(result.entries) ? result.entries : []));
        return 0;
    } finally {
        await closeClient(client);
    }
};

const isServiceScopeArgs = (args: readonly string[]): boolean => {
    for (let i = 0; i < args.length; i += 1) {
        const tok = args[i] ?? "";
        if (tok === "--scope" && args[i + 1] === "service") return true;
        if (tok === "--scope=service") return true;
    }
    return false;
};

export const runCliStage2Config = async (
    stage2Args: readonly string[],
    options: CliCommonOptions,
    pipedValue?: string,
): Promise<number> => {
    const effectiveArgs =
        pipedValue !== undefined ? [...stage2Args, pipedValue] : stage2Args;
    const client = new AcpClient({
        url: options.url,
        credential: options.credential,
        env: options.env,
    });
    try {
        await ensureDaemonConnected(client, options);
        const isServiceOnly = isServiceScopeArgs(effectiveArgs);
        let sessionId: string | undefined;
        if (!isServiceOnly) {
            const session = await openCliSession(client, {
                ...options,
                sessionId: options.sessionId ?? options.termSession ?? "session1",
            });
            sessionId = session.sessionId;
        }
        let errorExitCode: number | null = null;
        await executeStage2ConfigCommand(
            client,
            effectiveArgs,
            {
                ...(sessionId !== undefined ? { sessionId } : {}),
                workspace: options.workspace,
                session: options.sessionId ?? options.termSession,
                cwd: options.cwd,
            },
            {
                json: options.json,
                stdout: process.stdout,
                onError: (problem) => {
                    errorExitCode = reportCliSubcommandProblem(problem, options.json);
                },
            },
        );
        return errorExitCode ?? 0;
    } finally {
        await closeClient(client);
    }
};

export const runCliReadEntry = async (
    readArgs: readonly string[],
    options: CliCommonOptions,
): Promise<number> => {
    const client = new AcpClient({
        url: options.url,
        credential: options.credential,
        env: options.env,
    });
    try {
        await ensureDaemonConnected(client, options);
        assertSessionAuthority(client);
        let errorExitCode: number | null = null;
        await executeReadCommand(
            client,
            readArgs,
            {
                workspace: options.workspace,
                session: options.sessionId ?? options.termSession,
                cwd: options.cwd,
            },
            {
                json: options.json,
                stdout: process.stdout,
                onError: (problem) => {
                    errorExitCode = reportCliSubcommandProblem(problem, options.json);
                },
            },
        );
        return errorExitCode ?? 0;
    } finally {
        await closeClient(client);
    }
};

export const runCliReadCoord = async (coord: string, options: CliCommonOptions): Promise<number> =>
    await runCliReadEntry([coord], options);

export const runCliFind = async (
    findArgs: readonly string[],
    options: CliCommonOptions,
): Promise<number> => {
    const client = new AcpClient({
        url: options.url,
        credential: options.credential,
        env: options.env,
    });
    try {
        await ensureDaemonConnected(client, options);
        assertSessionAuthority(client);
        let errorExitCode: number | null = null;
        await executeFindCommand(
            client,
            findArgs,
            {
                workspace: options.workspace,
                session: options.sessionId ?? options.termSession,
                cwd: options.cwd,
            },
            {
                json: options.json,
                stdout: process.stdout,
                onError: (problem) => {
                    errorExitCode = reportCliSubcommandProblem(problem, options.json);
                },
            },
        );
        return errorExitCode ?? 0;
    } finally {
        await closeClient(client);
    }
};

export const runCliScript = async (filePath: string, options: CliCommonOptions): Promise<number> => {
    const text = readFileSync(resolve(options.cwd, filePath), "utf8");
    const client = new AcpClient({
        url: options.url,
        credential: options.credential,
        env: options.env,
    });
    try {
        await ensureDaemonConnected(client, options);
        assertSessionAuthority(client);
        const res = await client.action(
            "op.exec",
            { text },
            {
                workspace: options.workspace,
                session: options.sessionId ?? options.termSession,
                cwd: options.cwd,
            },
        );
        if (options.json) {
            process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
        } else {
            for (const r of res.results ?? []) {
                const line = formatExecResultLine(r);
                process.stdout.write(line.endsWith("\n") ? line : `${line}\n`);
            }
        }
        const worst = Math.max(200, ...(res.results ?? []).map((r) => r.status ?? 200));
        return worst >= 400 ? 4 : 0;
    } finally {
        await closeClient(client);
    }
};

export const runCliFamily = async (
    family: string,
    familyArgs: readonly string[],
    options: CliCommonOptions,
): Promise<number> => {
    if (familyArgs.includes("--help") || familyArgs.includes("-h") || familyArgs[0] === "help") {
        const usage = renderCommandUsage(family, { surface: "cli" });
        if (usage !== null) {
            process.stdout.write(usage);
            return 0;
        }
        const extra = family === "mcp" ? "|oauth|secrets|skills|complete" : family === "env" ? "|set|unset|import" : "";
        process.stdout.write(
            `usage: plurnk ${family} [list|discover|add|replace|enable|disable|remove${extra}] [options]\n`,
        );
        return 0;
    }
    if (family === "actors") {
        let effectiveWorkspace = options.workspace;
        let effectiveJson = options.json;
        const cleanedArgs: string[] = [];
        for (let i = 0; i < familyArgs.length; i += 1) {
            const tok = familyArgs[i] ?? "";
            if (tok === "--workspace" && familyArgs[i + 1] !== undefined) {
                effectiveWorkspace = familyArgs[++i];
            } else if (tok.startsWith("--workspace=")) {
                effectiveWorkspace = tok.slice("--workspace=".length);
            } else if (tok === "--json" && (familyArgs[i + 1] === undefined || !familyArgs[i + 1]!.trimStart().startsWith("{"))) {
                effectiveJson = true;
            } else {
                cleanedArgs.push(tok);
            }
        }
        const client = new AcpClient({
            url: options.url,
            credential: options.credential,
            env: options.env,
        });
        try {
            await ensureDaemonConnected(client, options);
            const session = await openCliSession(client, {
                ...options,
                workspace: effectiveWorkspace,
                sessionId: options.sessionId ?? options.termSession,
            });
            let errorExitCode: number | null = null;
            await executeActorsCommand(
                client,
                cleanedArgs,
                {
                    sessionId: session.sessionId,
                    workspace: effectiveWorkspace,
                    session: options.sessionId ?? options.termSession,
                    cwd: options.cwd,
                },
                {
                    json: effectiveJson,
                    surface: "cli",
                    stdout: process.stdout,
                    onError: (problem) => {
                        errorExitCode = reportCliSubcommandProblem(problem, effectiveJson);
                    },
                },
            );
            return errorExitCode ?? 0;
        } finally {
            await closeClient(client);
        }
    }
    if (family === "personas") {
        try {
            resolvePersonasFamilyCommand(familyArgs, options.cwd, "plurnk personas");
        } catch (err) {
            if (err instanceof ClientCliError) {
                return reportCliSubcommandProblem(err.problem, options.json);
            }
            throw err;
        }
    }
    const isServiceOnly = isServiceScopeArgs(familyArgs);
    const client = new AcpClient({
        url: options.url,
        credential: options.credential,
        env: options.env,
    });
    try {
        await ensureDaemonConnected(client, options);
        let sessionId: string | undefined;
        if (!isServiceOnly) {
            const session = await openCliSession(client, {
                ...options,
                sessionId: options.sessionId ?? options.termSession,
            });
            sessionId = session.sessionId;
        }
        let errorExitCode: number | null = null;
        await executeFamilyCommand(
            client,
            family,
            familyArgs,
            {
                ...(sessionId !== undefined ? { sessionId } : {}),
                workspace: options.workspace,
                session: options.sessionId ?? options.termSession,
                cwd: options.cwd,
            },
            options.cwd,
            {
                json: options.json,
                surface: "cli",
                stdout: process.stdout,
                stderr: process.stderr,
                oauthTimeoutMs: options.oauthTimeoutMs,
                onError: (problem) => {
                    errorExitCode = reportCliSubcommandProblem(problem, options.json);
                },
            },
        );
        return errorExitCode ?? 0;
    } finally {
        await closeClient(client);
    }
};
