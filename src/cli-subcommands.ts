// Standalone CLI subcommands (`session`, `config`, `models`, `workspace`,
// `log read`, `read`, `script`, `completion`, and family commands)
// ({§cli-subcommands}, {§cli-configuration-source}, {§cli-interactive-command-discovery}).

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
    SessionConfigOption,
    ToolCallContent,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import {
    formatBytes,
    formatStorageReclaimReport,
    formatStorageStatusReport,
    SCHEDULE_USAGE,
} from "@plurnk/plurnk-client-kit";
import {
    validateWorkspaceName,
} from "@plurnk/plurnk-contracts";
import { AcpClient } from "./acp-client.ts";
import { contentBlockToText } from "./acp-session.ts";
import {
    assertSessionAuthority,
    ClientCliError,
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
    formatActionErrorDetail,
    formatExecResultLine,
    formatLogEntries,
    formatModelsRows,
    formatWorkspacesRows,
    resolvePersonasFamilyCommand,
    writeErrorJsonl,
} from "./repl-commands.ts";
import { ACTORS_USAGE_TEXT } from "./client-kit-bridge.ts";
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

export const parseModelsArgs = (args: readonly string[]): {
    readonly search?: string;
    readonly provider?: string;
    readonly all?: boolean;
    readonly offset?: number;
    readonly limit: number;
} => {
    const requireOpt = (flag: string, val: string | undefined): string => {
        if (val === undefined) {
            throw subcommandUsageError("Missing option value", `${flag} requires a value.`);
        }
        return val;
    };
    const parseIntOpt = (flag: string, raw: string, min: number, max?: number): number => {
        if (!/^\d+$/u.test(raw)) {
            throw subcommandUsageError(
                `Invalid ${flag} value`,
                `${flag} requires an integer${max !== undefined ? ` between ${String(min)} and ${String(max)}` : ` >= ${String(min)}`}.`,
            );
        }
        const parsed = Number.parseInt(raw, 10);
        if (!Number.isSafeInteger(parsed) || parsed < min || (max !== undefined && parsed > max)) {
            throw subcommandUsageError(
                `Invalid ${flag} value`,
                `${flag} must be between ${String(min)} and ${String(max ?? "MAX_SAFE_INTEGER")}.`,
            );
        }
        return parsed;
    };

    let provider: string | undefined;
    let all = false;
    let offset: number | undefined;
    let limit: number | undefined;
    const searchTerms: string[] = [];

    for (let i = 0; i < args.length; i += 1) {
        const tok = args[i] ?? "";
        if (tok === "--provider") {
            provider = requireOpt("--provider", args[++i]);
        } else if (tok.startsWith("--provider=")) {
            provider = tok.slice("--provider=".length);
        } else if (tok === "--all") {
            all = true;
        } else if (tok === "--offset") {
            offset = parseIntOpt("--offset", requireOpt("--offset", args[++i]), 0);
        } else if (tok.startsWith("--offset=")) {
            offset = parseIntOpt("--offset", tok.slice("--offset=".length), 0);
        } else if (tok === "--limit") {
            limit = parseIntOpt("--limit", requireOpt("--limit", args[++i]), 1, 100);
        } else if (tok.startsWith("--limit=")) {
            limit = parseIntOpt("--limit", tok.slice("--limit=".length), 1, 100);
        } else if (tok.startsWith("--")) {
            throw subcommandUsageError(
                "Unknown models option",
                `Unknown models option '${tok}'. Expected --provider, --all, --offset, or --limit.`,
            );
        } else if (tok.length > 0) {
            searchTerms.push(tok);
        }
    }

    const search = searchTerms.length > 0 ? searchTerms.join(" ") : undefined;
    return {
        ...(search !== undefined ? { search } : {}),
        ...(provider !== undefined && provider.trim().length > 0 ? { provider: provider.trim() } : {}),
        ...(all ? { all: true } : {}),
        ...(offset !== undefined ? { offset } : {}),
        limit: limit ?? COLLECTION_PAGE_SIZE,
    };
};

export const runCliListSessions = async (options: CliCommonOptions): Promise<number> => {
    const client = new AcpClient({
        url: options.url,
        credential: options.credential,
        env: options.env,
    });
    try {
        await ensureDaemonConnected(client, options);
        assertSessionAuthority(client);
        const res = await client.listSessions(options.cwd);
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
            process.stdout.write(`${s.sessionId}\t${s.cwd}${title}${updated}\n`);
        }
        return 0;
    } finally {
        client.close();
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
        client.close();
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
        client.close();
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
        client.close();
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
        client.close();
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
        client.close();
    }
};

export const runCliModels = async (
    searchTerms: readonly string[],
    query: {
        readonly provider?: string;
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
        client.close();
    }
};

export const formatStorageStatus = (raw: Readonly<Record<string, unknown>>): string =>
    `${formatStorageStatusReport(raw, { indent: "  ", reclaimCommand: "plurnk storage reclaim" })}\n`;

export const formatStorageReclaimResult = (raw: Readonly<Record<string, unknown>>): string =>
    `${formatStorageReclaimReport(raw)}\n`;

const formatUsageTokens = (usage: unknown, knownUsage: unknown): string => {
    const u = usage !== null && typeof usage === "object" ? (usage as Record<string, unknown>) : null;
    const k = knownUsage !== null && typeof knownUsage === "object" ? (knownUsage as Record<string, unknown>) : null;
    if (u !== null && typeof u.totalTokens === "number") {
        const inTok = typeof u.inputTokens === "number" ? `↓${String(u.inputTokens)}` : null;
        const outTok = typeof u.outputTokens === "number" ? `↑${String(u.outputTokens)}` : null;
        const breakdown = [inTok, outTok].filter((x): x is string => x !== null).join(" ");
        return breakdown.length > 0 ? `${String(u.totalTokens)} (${breakdown})` : String(u.totalTokens);
    }
    if (k !== null && typeof k.totalTokens === "number") {
        return `${String(k.totalTokens)}+ ?`;
    }
    return "?";
};

const formatUsageCost = (costUsd: unknown, knownCostUsd: unknown): string => {
    if (typeof costUsd === "string") return `$${costUsd}`;
    if (typeof knownCostUsd === "string") return `$${knownCostUsd}+ ?`;
    return "$?";
};

export const formatUsageStatus = (raw: Readonly<Record<string, unknown>>): string => {
    const ws = raw.workspace !== null && typeof raw.workspace === "object"
        ? (raw.workspace as Record<string, unknown>)
        : null;
    const scope = ws !== null && typeof ws.name === "string" ? `workspace ${ws.name}` : "daemon";
    const from = typeof raw.from === "string" ? raw.from : "";
    const through = typeof raw.through === "string" ? raw.through : "";
    const windowDays = typeof raw.windowDays === "number" ? raw.windowDays : 0;
    const tz = typeof raw.timeZone === "string" ? raw.timeZone : "UTC";
    const w = raw.window !== null && typeof raw.window === "object" ? (raw.window as Record<string, unknown>) : {};
    const l = raw.lifetime !== null && typeof raw.lifetime === "object" ? (raw.lifetime as Record<string, unknown>) : {};

    const lines = [
        `Usage: ${scope} (${from}..${through}, ${String(windowDays)}d, ${tz})`,
        `  Window:   ${String(w.requests ?? 0)} requests · ${String(w.prompts ?? 0)} prompts · ${String(w.sessions ?? 0)} sessions · ${String(w.activeDays ?? 0)} active days · ${formatUsageTokens(w.usage, w.knownUsage)} tokens · ${formatUsageCost(w.costUsd, w.knownCostUsd)}`,
        `  Lifetime: ${String(l.requests ?? 0)} requests · ${String(l.prompts ?? 0)} prompts · ${String(l.sessions ?? 0)} sessions · ${String(l.activeDays ?? 0)} active days · ${formatUsageTokens(l.usage, l.knownUsage)} tokens · ${formatUsageCost(l.costUsd, l.knownCostUsd)}`,
    ];

    const models = Array.isArray(raw.models) ? raw.models : [];
    if (models.length === 0) {
        lines.push("  Models: none");
    } else {
        lines.push("  Models:");
        for (const item of models) {
            const m = item as Record<string, unknown>;
            const route = `${String(m.provider ?? "")}/${String(m.model ?? "")}`;
            const today = typeof m.todayTokens === "number" ? String(m.todayTokens) : "?";
            lines.push(
                `    ${route}  ${String(m.requests ?? 0)} requests · ${String(m.prompts ?? 0)} prompts · today ${today} · ${formatUsageTokens(m.usage, m.knownUsage)} tokens · ${formatUsageCost(m.costUsd, m.knownCostUsd)}`,
            );
        }
    }

    const days = Array.isArray(raw.days) ? raw.days : [];
    const activeDays = days.filter((item) => {
        const d = item as Record<string, unknown>;
        return Number(d.requests ?? 0) > 0 || Number(d.prompts ?? 0) > 0;
    });
    if (activeDays.length === 0) {
        lines.push("  Daily: none");
    } else {
        lines.push("  Daily:");
        for (const item of activeDays) {
            const d = item as Record<string, unknown>;
            lines.push(
                `    ${String(d.date ?? "")}  ${String(d.requests ?? 0)} requests · ${String(d.prompts ?? 0)} prompts · ${String(d.sessions ?? 0)} sessions · ${formatUsageTokens(d.usage, d.knownUsage)} tokens · ${formatUsageCost(d.costUsd, d.knownCostUsd)}`,
            );
        }
    }
    return `${lines.join("\n")}\n`;
};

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
        client.close();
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
        client.close();
    }
};

export const runCliWorkspace = async (
    sub: string | undefined,
    arg1: string | undefined,
    arg2: string | undefined,
    options: CliCommonOptions,
    workspaceOptions?: { readonly deleteFiles?: boolean },
): Promise<number> => {
    const client = new AcpClient({
        url: options.url,
        credential: options.credential,
        env: options.env,
    });
    try {
        await ensureDaemonConnected(client, options);
        if (sub === "list" || sub === undefined) {
            const result = await client.action<Record<string, unknown>>("workspace.list", {});
            if (options.json) {
                process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
                return 0;
            }
            process.stdout.write(formatWorkspacesRows(result));
            return 0;
        }
        if (sub === "sessions") {
            const wsName = arg1 ?? options.workspace;
            const result = await client.action("workspace.sessions", {}, { workspace: wsName });
            if (options.json) {
                process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
                return 0;
            }
            const rec = result as Record<string, unknown>;
            const sessions = Array.isArray(rec.sessions) ? rec.sessions : [];
            for (const s of sessions) {
                const r = s as Record<string, unknown>;
                process.stdout.write(`${String(r.name)}\t${String(r.lifecycle ?? "idle")}\n`);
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
            `Unknown workspace subcommand "${String(sub)}". Expected: list, sessions, rename, or delete.`,
        );
    } finally {
        client.close();
    }
};

export const runCliLogRead = async (
    filters: {
        readonly loopId?: number;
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
        client.close();
    }
};

export const runCliStage2Config = async (
    stage2Args: readonly string[],
    options: CliCommonOptions,
): Promise<number> => {
    const client = new AcpClient({
        url: options.url,
        credential: options.credential,
        env: options.env,
    });
    try {
        await ensureDaemonConnected(client, options);
        const isServiceOnly =
            stage2Args.includes("service") &&
            (stage2Args.includes("--scope") || stage2Args.some((t) => t === "--scope=service"));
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
            stage2Args,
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
                    errorExitCode = problem.type === "https://problems.plurnk.xyz/client/usage" ? 64 : 1;
                    if (options.json) {
                        writeErrorJsonl(process.stderr, problem);
                    } else {
                        process.stderr.write(`plurnk: ${formatActionErrorDetail(problem)}\n`);
                    }
                },
            },
        );
        return errorExitCode ?? 0;
    } finally {
        client.close();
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
                    errorExitCode = problem.type === "https://problems.plurnk.xyz/client/usage" ? 64 : 1;
                    if (options.json) {
                        writeErrorJsonl(process.stderr, problem);
                    } else {
                        process.stderr.write(`plurnk: ${formatActionErrorDetail(problem)}\n`);
                    }
                },
            },
        );
        return errorExitCode ?? 0;
    } finally {
        client.close();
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
                    errorExitCode = problem.type === "https://problems.plurnk.xyz/client/usage" ? 64 : 1;
                    if (options.json) {
                        writeErrorJsonl(process.stderr, problem);
                    } else {
                        process.stderr.write(`plurnk: ${formatActionErrorDetail(problem)}\n`);
                    }
                },
            },
        );
        return errorExitCode ?? 0;
    } finally {
        client.close();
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
        client.close();
    }
};

export const runCliFamily = async (
    family: string,
    familyArgs: readonly string[],
    options: CliCommonOptions,
): Promise<number> => {
    if (familyArgs.includes("--help") || familyArgs.includes("-h") || familyArgs[0] === "help") {
        if (family === "actors") {
            process.stdout.write(ACTORS_USAGE_TEXT.replace(/^usage: \/?actors\b/u, "usage: plurnk actors"));
            return 0;
        }
        if (family === "schedule") {
            process.stdout.write(SCHEDULE_USAGE.replace(/^usage: \/?schedule\b/u, "usage: plurnk schedule"));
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
                        errorExitCode = problem.type === "https://problems.plurnk.xyz/client/usage" ? 64 : 1;
                        if (effectiveJson) {
                            writeErrorJsonl(process.stderr, problem);
                        } else {
                            process.stderr.write(`plurnk: ${formatActionErrorDetail(problem)}\n`);
                        }
                    },
                },
            );
            return errorExitCode ?? 0;
        } finally {
            client.close();
        }
    }
    if (family === "personas") {
        try {
            resolvePersonasFamilyCommand(familyArgs, options.cwd, "plurnk personas");
        } catch (err) {
            if (err instanceof ClientCliError) {
                if (options.json) {
                    writeErrorJsonl(process.stderr, err.problem);
                } else {
                    process.stderr.write(`plurnk: ${formatActionErrorDetail(err.problem)}\n`);
                }
                return err.exitCode;
            }
            throw err;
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
            sessionId: options.sessionId ?? options.termSession,
        });
        let errorExitCode: number | null = null;
        await executeFamilyCommand(
            client,
            family,
            familyArgs,
            {
                sessionId: session.sessionId,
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
                    errorExitCode = problem.type === "https://problems.plurnk.xyz/client/usage" ? 64 : 1;
                    if (options.json) {
                        writeErrorJsonl(process.stderr, problem);
                    } else {
                        process.stderr.write(`plurnk: ${formatActionErrorDetail(problem)}\n`);
                    }
                },
            },
        );
        return errorExitCode ?? 0;
    } finally {
        client.close();
    }
};
