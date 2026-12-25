// Five-stream descriptor helpers, row formatters, and workspace/session family command execution
// ({§cli-output-channels}, {§cli-configuration-source}, {§cli-term-mode}).

import type { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, fstatSync, readFileSync, statSync, writeSync } from "node:fs";
import { relative, resolve } from "node:path";
import { Writable } from "node:stream";
import { parseEnv } from "node:util";
import { AvailableCommand, type ContentBlock } from "@agentclientprotocol/sdk/experimental/v2/unstable";
import * as ClientKit from "@plurnk/plurnk-client-kit";
import { isRecord } from "@plurnk/plurnk-contracts";
import type { AcpClient } from "./acp-client.ts";
import type { AcpSession, AcpTranscriptItem } from "./acp-session.ts";
import { parseOutputSchemaInput, usageError } from "./cli-options.ts";
import {
    ACTORS_USAGE_TEXT,
    formatActorsResultCompat,
    formatEntryFindResultCompat,
    formatEntryReadResultCompat,
    formatStage2ConfigResultCompat,
    parseActorsCommandCompat,
    parseFamilyCommandCompat,
    parseFindCommandCompat,
    parseReadCommandCompat,
    parseStage2ConfigCommandCompat,
} from "./client-kit-bridge.ts";
import { createOAuthTimeoutSignal, receiveAuthorization } from "./oauth.ts";
import {
    extractActionProblem,
    formatActionErrorDetail,
    type ExtractedActionProblem,
} from "./presenter-formatters.ts";

export { createOAuthTimeoutSignal, extractActionProblem, formatActionErrorDetail, type ExtractedActionProblem };

export interface ClientStreams {
    readonly stdin: NodeJS.ReadableStream;
    readonly stdout: NodeJS.WritableStream;
    readonly stderr: NodeJS.WritableStream;
    readonly events: NodeJS.WritableStream;
    readonly reasoning: NodeJS.WritableStream;
}

const createNoopWritable = (): Writable =>
    new Writable({
        write(_chunk, _encoding, callback) {
            callback();
        },
    });

const createFdWritable = (fd: number): Writable => {
    try {
        const stat = fstatSync(fd);
        if (!stat.isFIFO() && !stat.isSocket() && !stat.isFile() && !stat.isCharacterDevice()) {
            return createNoopWritable();
        }
    } catch {
        return createNoopWritable();
    }
    return new Writable({
        write(chunk: Buffer | string, encoding, callback) {
            try {
                const buf = Buffer.isBuffer(chunk)
                    ? chunk
                    : Buffer.from(chunk, typeof encoding === "string" ? encoding : "utf8");
                writeSync(fd, buf);
                callback();
            } catch (err) {
                const code = (err as NodeJS.ErrnoException)?.code;
                if (code === "EBADF" || code === "EPIPE" || code === "EINVAL") {
                    callback();
                    return;
                }
                callback(err instanceof Error ? err : new Error(String(err)));
            }
        },
    });
};

export const openProcessStreams = (overrides?: Partial<ClientStreams>): ClientStreams => ({
    stdin: overrides?.stdin ?? process.stdin,
    stdout: overrides?.stdout ?? process.stdout,
    stderr: overrides?.stderr ?? process.stderr,
    events: overrides?.events ?? createFdWritable(3),
    reasoning: overrides?.reasoning ?? createFdWritable(4),
});

export const writeEventJsonl = (events: NodeJS.WritableStream, payload: unknown): void => {
    events.write(`${JSON.stringify(payload)}\n`);
};

export const writeErrorJsonl = (stderr: NodeJS.WritableStream, payload: unknown): void => {
    stderr.write(`${JSON.stringify(payload)}\n`);
};

export const mintGateHash = (sessionId: string, kind: string, seq: number): string =>
    createHash("sha256")
        .update(`${sessionId}:${kind}:${String(seq)}:${String(Date.now())}`)
        .digest("hex")
        .slice(0, 8);

export const buildPromptBlocks = (
    promptText: string,
    availableCommands: readonly AvailableCommand[],
): ContentBlock[] => {
    const skillNames = new Set(
        availableCommands
            .filter((cmd) => AvailableCommand.isSkill(cmd) && cmd.name.length > 0)
            .map((cmd) => cmd.name),
    );
    if (skillNames.size === 0 || !promptText.includes("$")) {
        return [{ type: "text", text: promptText }];
    }
    const blocks: ContentBlock[] = [];
    let cursor = 0;
    const tokenPattern = /(?<=^|[\s([{,])\$([^\s,;:!?)\]}]+)/gu;
    for (const match of promptText.matchAll(tokenPattern)) {
        const rawBody = match[1] ?? "";
        const dollarIndex = match.index ?? 0;
        let candidate = rawBody;
        while (candidate.length > 0 && !skillNames.has(candidate) && candidate.endsWith(".")) {
            candidate = candidate.slice(0, -1);
        }
        if (!skillNames.has(candidate)) {
            continue;
        }
        if (dollarIndex > cursor) {
            blocks.push({ type: "text", text: promptText.slice(cursor, dollarIndex) });
        }
        blocks.push({ type: "skill", name: candidate });
        cursor = dollarIndex + 1 + candidate.length;
    }
    if (blocks.length === 0) {
        return [{ type: "text", text: promptText }];
    }
    if (cursor < promptText.length) {
        blocks.push({ type: "text", text: promptText.slice(cursor) });
    }
    return blocks;
};

export const extractOpenPaths = (promptText: string, projectRoot: string | undefined): string[] => {
    if (!projectRoot || projectRoot.length === 0) return [];
    const seen = new Set<string>();
    const result: string[] = [];
    for (const match of promptText.matchAll(/(?:^|\s)@([^\s]+)/gu)) {
        const rawToken = match[1]?.replace(/[.,;:!?)]+$/u, "") ?? "";
        if (rawToken.length === 0) continue;
        const candidate = resolve(projectRoot, rawToken);
        const rel = relative(projectRoot, candidate);
        if (rel.startsWith("..") || rel.length === 0) continue;
        try {
            if (existsSync(candidate) && statSync(candidate).isFile()) {
                if (!seen.has(rel)) {
                    seen.add(rel);
                    result.push(rel);
                }
            }
        } catch {
            // ignore inaccessible paths
        }
    }
    return result;
};

export const extractChronologicalHistory = (targetSession: AcpSession): AcpTranscriptItem[] => {
    const visibleItems = targetSession.items
        .filter((item) => {
            if (item.kind === "user_message") {
                const published = (item.meta?.plurnk as { published?: unknown } | undefined)?.published;
                return published !== false && item.text.length > 0;
            }
            if (item.kind === "agent_message") {
                return item.text.length > 0;
            }
            if (item.kind === "tool_call") {
                const itemPlurnk = (item.meta?.plurnk ?? undefined) as
                    | { op?: string; origin?: string; attrs?: { kind?: string } }
                    | undefined;
                const op = itemPlurnk?.op ?? item.name ?? "";
                const target = item.locations[0]?.path ?? "";
                if (
                    itemPlurnk?.origin === "_plurnk" &&
                    op === "read" &&
                    (itemPlurnk.attrs?.kind === "emission" || target.startsWith("ops://"))
                ) {
                    return false;
                }
                if (
                    itemPlurnk?.origin === "_plurnk" &&
                    op === "edit" &&
                    itemPlurnk.attrs?.kind === "entry_materialized"
                ) {
                    return false;
                }
                return true;
            }
            return false;
        })
        .map((item) => {
            if (item.kind !== "tool_call") return item;
            const hasContentBlock = item.content.some((c) => c.type === "content");
            if (hasContentBlock) return item;
            const itemPlurnk = (item.meta?.plurnk ?? undefined) as { id?: unknown } | undefined;
            const terminalIds = item.content
                .filter(
                    (c): c is { readonly type: "terminal"; readonly terminalId: string } =>
                        c.type === "terminal" && typeof (c as { terminalId?: unknown }).terminalId === "string",
                )
                .map((c) => c.terminalId);
            if (terminalIds.length === 0 && typeof itemPlurnk?.id === "number") {
                terminalIds.push(`term:${String(itemPlurnk.id)}`);
            }
            const termOut = terminalIds
                .map((tid) => targetSession.terminals.get(tid)?.outputText ?? "")
                .join("");
            if (termOut.length === 0) return item;
            return {
                ...item,
                content: [
                    ...item.content,
                    { type: "content" as const, content: { type: "text" as const, text: termOut } },
                ],
            };
        });
    const idOf = (item: (typeof visibleItems)[number]): number | undefined => {
        const id = (item.meta?.plurnk as { id?: unknown } | undefined)?.id;
        return typeof id === "number" ? id : undefined;
    };
    const firstId = visibleItems.map(idOf).find((id): id is number => id !== undefined);
    const lastId = visibleItems
        .map(idOf)
        .findLast((id): id is number => id !== undefined);
    return firstId !== undefined && lastId !== undefined && firstId > lastId
        ? visibleItems.toReversed()
        : visibleItems;
};

export const extractPromptHistory = (targetSession: AcpSession, maxEntries?: number): string[] => {
    const prompts: string[] = [];
    for (const item of extractChronologicalHistory(targetSession)) {
        if (item.kind !== "user_message" || item.text.length === 0) continue;
        const plurnkMeta = (
            item.meta as
                | {
                      plurnk?: {
                          answering?: unknown;
                      };
                  }
                | undefined
        )?.plurnk;
        if (typeof plurnkMeta?.answering === "string") continue;
        prompts.push(item.text);
    }
    if (typeof maxEntries === "number" && maxEntries >= 0) {
        return maxEntries > 0 ? prompts.slice(-maxEntries) : [];
    }
    return prompts;
};

export const resolvePersonasFamilyCommand = (
    args: readonly string[],
    cwd: string,
    cmdLead = "plurnk personas",
): ClientKit.ParsedFamilyCommand => {
    let rawOutputSchema: string | undefined;
    const forwardedArgs: string[] = [];
    for (let i = 0; i < args.length; i += 1) {
        const tok = args[i] ?? "";
        if (tok === "--output-schema") {
            const next = args[i + 1];
            if (next === undefined) {
                throw usageError(
                    "Missing --output-schema value",
                    "--output-schema requires a <json|@file> value.",
                );
            }
            rawOutputSchema = next;
            i += 1;
        } else if (tok.startsWith("--output-schema=")) {
            rawOutputSchema = tok.slice("--output-schema=".length);
        } else {
            forwardedArgs.push(tok);
        }
    }
    const base = parseFamilyCommandCompat("personas", forwardedArgs);
    if (rawOutputSchema === undefined) {
        return base;
    }
    if (base.sub !== "add" && base.sub !== "replace") {
        throw usageError(
            "Invalid personas option",
            `--output-schema is only supported on \`${cmdLead} add\` and \`${cmdLead} replace\`.`,
        );
    }
    if (rawOutputSchema === "none") {
        if (base.sub !== "replace") {
            throw usageError(
                "Invalid --output-schema",
                `--output-schema none is only supported on \`${cmdLead} replace\`.`,
            );
        }
        const { outputSchema: _omitted, ...withoutSchema } = base.params;
        return {
            ...base,
            rest: args,
            params: withoutSchema,
        };
    }
    const parsedSchema = parseOutputSchemaInput(rawOutputSchema, cwd);
    return {
        ...base,
        rest: args,
        params: {
            ...base.params,
            outputSchema: parsedSchema,
        },
    };
};

export const formatPersonasRows = (result: Record<string, unknown>): string => {
    const definitions = Array.isArray(result.definitions) ? result.definitions : [];
    const emptyWithFooter = ClientKit.formatFamilyRows("personas", {
        ...result,
        definitions: [],
    });
    if (definitions.length === 0) {
        return emptyWithFooter;
    }
    const footerLines = emptyWithFooter
        .trimEnd()
        .split("\n")
        .slice(1)
        .filter((line) => line.length > 0);
    const lines: string[] = [];
    for (const item of definitions) {
        if (!isRecord(item)) {
            lines.push(String(item));
            continue;
        }
        const alias = typeof item.alias === "string" ? item.alias : "";
        const state = typeof item.state === "string" ? item.state : "active";
        const def = isRecord(item.definition) ? item.definition : {};
        const detail = isRecord(item.detail) ? item.detail : {};
        const type = typeof def.type === "string" ? def.type : "";
        const target =
            typeof def.command === "string"
                ? def.command
                : typeof def.url === "string"
                  ? def.url
                  : typeof def.source === "string"
                    ? def.source
                    : typeof def.value === "string"
                      ? def.value
                      : typeof def.description === "string"
                        ? def.description
                        : typeof detail.description === "string"
                          ? detail.description
                          : "";
        const modelVal =
            typeof def.model === "string" && def.model.length > 0
                ? def.model
                : typeof detail.model === "string" && detail.model.length > 0
                  ? detail.model
                  : "";
        const effortVal =
            typeof def.effort === "string" && def.effort.length > 0
                ? def.effort
                : typeof detail.effort === "string" && detail.effort.length > 0
                  ? detail.effort
                  : "";
        const visVal =
            typeof def.visibility === "string" && def.visibility.length > 0
                ? def.visibility
                : typeof detail.visibility === "string" && detail.visibility.length > 0
                  ? detail.visibility
                  : "";
        const scopesRaw = Array.isArray(def.scopes)
            ? def.scopes
            : Array.isArray(detail.scopes)
              ? detail.scopes
              : null;
        const scopesVal =
            scopesRaw !== null
                ? scopesRaw.length === 0
                    ? "scopes=[]"
                    : `scopes=${scopesRaw.filter((s): s is string => typeof s === "string").join(",")}`
                : "";
        const hasOutputSchema =
            isRecord(detail.outputSchema) || isRecord(def.outputSchema);
        const extra = [
            modelVal.length > 0 ? `model=${modelVal}` : "",
            effortVal.length > 0 ? `effort=${effortVal}` : "",
            visVal.length > 0 ? `visibility=${visVal}` : "",
            scopesVal,
            hasOutputSchema ? "outputSchema" : "",
        ]
            .filter((p) => p.length > 0)
            .join("  ");
        const rawProblem = state === "unavailable" && isRecord(item.problem) ? item.problem : null;
        const probHead =
            typeof rawProblem?.detail === "string" && rawProblem.detail.trim().length > 0
                ? rawProblem.detail.trim()
                : typeof rawProblem?.title === "string"
                  ? rawProblem.title.trim()
                  : "";
        const probDiag =
            typeof rawProblem?.diagnostic === "string"
                ? rawProblem.diagnostic.replace(/\s+/gu, " ").trim()
                : "";
        const distinctDiag =
            probDiag.length > 0 &&
            probDiag.toLowerCase() !==
                (typeof rawProblem?.title === "string" ? rawProblem.title.trim().toLowerCase() : "") &&
            !probHead.toLowerCase().includes(probDiag.toLowerCase())
                ? ` (${probDiag})`
                : "";
        const problemNote = probHead.length > 0 ? `— ${probHead}${distinctDiag}` : "";
        const prov = isRecord(item.provenance) ? item.provenance : {};
        const source = typeof prov.source === "string" && prov.source.length > 0 ? `source=${prov.source}` : "";
        const rowParts = [alias, state, type, target, extra, problemNote, source].filter((p) => p.length > 0);
        lines.push(rowParts.join("  "));
    }
    lines.push(...footerLines);
    return `${lines.join("\n")}\n`;
};

export const formatFamilyRows = (family: string, result: Record<string, unknown>): string =>
    family === "personas" ? formatPersonasRows(result) : ClientKit.formatFamilyRows(family, result);

export const formatExecResultLine = (r: {
    readonly status?: number;
    readonly content?: string;
    readonly message?: string;
    readonly problem?: unknown;
}): string => {
    if (typeof r.content === "string" && r.content.length > 0) return r.content;
    if (typeof r.message === "string" && r.message.length > 0) return r.message;
    if (r.problem !== undefined && r.problem !== null) {
        const formatted = formatActionErrorDetail(r.problem);
        if (formatted.length > 0) return formatted;
    }
    if (typeof r.content === "string") return r.content;
    return String(r.status ?? 200);
};

const renderTable = (headers: readonly string[], rows: readonly (readonly string[])[]): string => {
    const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)));
    const fmt = (cells: readonly string[]) =>
        cells.map((c, i) => c.padEnd(widths[i] ?? 0)).join("  ").trimEnd();
    return [fmt(headers), ...rows.map(fmt)].join("\n");
};

const contextLabel = (tokens: number): string =>
    tokens >= 1_000_000 && tokens % 1_000_000 === 0
        ? `${tokens / 1_000_000}m`
        : tokens >= 1_000 && tokens % 1_000 === 0
          ? `${tokens / 1_000}k`
          : String(tokens);

const readinessLabel = (entry: Record<string, unknown>): string => {
    const readiness = entry.readiness as
        | {
              readonly ready?: boolean;
              readonly causes?: ReadonlyArray<{ readonly alternatives?: ReadonlyArray<ReadonlyArray<string>> }>;
          }
        | undefined;
    if (!readiness || readiness.ready !== false) return "ready";
    return (readiness.causes ?? [])
        .map(({ alternatives }) => (alternatives ?? []).map((names) => names.join("+")).join("|"))
        .join("; ");
};

export const formatModelsRows = (result: Record<string, unknown>): string => {
    const items = Array.isArray(result.items) ? result.items : [];
    if (items.length === 0) {
        return "(no models match; use --all to include models missing local configuration)\n";
    }
    const rows = items.map((item) => {
        const r = item as Record<string, unknown>;
        const limits = (r.limits ?? {}) as { readonly contextTokens?: number };
        const caps = (r.capabilities ?? {}) as {
            readonly reasoning?: boolean;
            readonly efforts?: ReadonlyArray<string>;
        };
        const ctx = typeof limits.contextTokens === "number" ? contextLabel(limits.contextTokens) : "-";
        const efforts =
            caps.reasoning && Array.isArray(caps.efforts) && caps.efforts.length > 0
                ? caps.efforts.join(",")
                : "-";
        return [
            String(r.selector ?? ""),
            String(r.modelName ?? r.model ?? ""),
            ctx,
            efforts,
            readinessLabel(r),
        ];
    });
    let out = `${renderTable(["selector", "name", "context", "efforts", "readiness"], rows)}\n`;
    const offset = typeof result.offset === "number" ? result.offset : 0;
    const total = typeof result.total === "number" ? result.total : items.length;
    if (typeof result.nextOffset === "number") {
        out += `(showing ${String(offset + 1)}-${String(offset + items.length)} of ${String(total)}; next --offset ${String(result.nextOffset)})\n`;
    } else if (offset > 0 || items.length < total) {
        out += `(showing ${String(offset + 1)}-${String(offset + items.length)} of ${String(total)})\n`;
    }
    return out;
};

export const formatWorkspacesRows = (result: Record<string, unknown>): string => {
    const workspaces = Array.isArray(result.workspaces) ? result.workspaces : [];
    if (workspaces.length === 0) {
        return "(no workspaces; run `plurnk` to create one)\n";
    }
    const rows = workspaces.map((item) => {
        const w = item as Record<string, unknown>;
        return [
            String(w.name ?? w.id ?? ""),
            typeof w.projectRoot === "string" && w.projectRoot.length > 0 ? w.projectRoot : "(headless)",
            typeof w.createdAt === "string" ? w.createdAt : "",
        ];
    });
    return `${renderTable(["name", "project_root", "created"], rows)}\n`;
};

export const formatLogEntries = (entries: readonly unknown[]): string => {
    let out = "";
    for (const entry of entries) {
        const e = entry as Record<string, unknown>;
        out += `${String(e.loopSeq)}/${String(e.turnSeq)}/${String(e.sequence)}\t${String(e.op ?? "")}\t${String(e.statusRx ?? e.status ?? "")}\n`;
    }
    return out;
};

export const executeFamilyCommand = async (
    client: AcpClient,
    family: string,
    args: readonly string[],
    binding: {
        readonly sessionId?: string;
        readonly workspace?: string;
        readonly session?: string;
        readonly cwd?: string;
    },
    cwd: string,
    io: {
        readonly json?: boolean;
        readonly surface?: "cli" | "repl";
        readonly stdout: NodeJS.WritableStream;
        readonly stderr?: NodeJS.WritableStream;
        readonly oauthTimeoutMs?: number;
        readonly signal?: AbortSignal;
        readonly openBrowser?: (url: string) => Promise<ChildProcess | void>;
        readonly onError: (problem: {
            readonly type: string;
            readonly title: string;
            readonly status: number;
            readonly detail: string;
            readonly diagnostic?: string;
            readonly recovery?: string;
            readonly retryable?: boolean;
        }) => void;
    },
): Promise<void> => {
    const cmdLead = io.surface === "cli" ? `plurnk ${family}` : `/${family}`;
    const normalizeCliScheduleUsage = (text: string): string =>
        io.surface === "cli"
            ? text.replace(/^usage: \/?schedule\b/u, "usage: plurnk schedule")
            : text.replace(/^usage: schedule\b/u, "usage: /schedule");

    if (family === "schedule") {
        const firstTok = args.find((t) => t.length > 0);
        if (firstTok === "help" || firstTok === "--help" || firstTok === "-h") {
            io.stdout.write(normalizeCliScheduleUsage(ClientKit.SCHEDULE_USAGE));
            return;
        }
    }

    let parsed: ClientKit.ParsedFamilyCommand;
    try {
        parsed =
            family === "personas"
                ? resolvePersonasFamilyCommand(args, cwd, cmdLead)
                : parseFamilyCommandCompat(family, args);
    } catch (err) {
        const prob =
            isRecord(err) && isRecord(err.problem) ? err.problem : null;
        if (
            prob !== null &&
            typeof prob.type === "string" &&
            typeof prob.title === "string" &&
            typeof prob.status === "number" &&
            typeof prob.detail === "string"
        ) {
            io.onError({
                type: prob.type,
                title: prob.title,
                status: prob.status,
                detail: family === "schedule" ? normalizeCliScheduleUsage(prob.detail) : prob.detail,
                ...(typeof prob.diagnostic === "string" && prob.diagnostic.trim().length > 0
                    ? { diagnostic: prob.diagnostic.trim() }
                    : {}),
                ...(typeof prob.recovery === "string" ? { recovery: prob.recovery } : {}),
                ...(typeof prob.retryable === "boolean" ? { retryable: prob.retryable } : {}),
            });
            return;
        }
        const rawDetail = err instanceof Error ? err.message : String(err);
        io.onError({
            type: "https://problems.plurnk.xyz/client/usage",
            title: "Invalid command arguments",
            status: 400,
            detail: family === "schedule" ? normalizeCliScheduleUsage(rawDetail) : rawDetail,
        });
        return;
    }

    const { scopePrefix, sub, rest, actionName, params } = parsed;

    if (family === "schedule" && sub === "inspect") {
        const inspectAlias = rest[0] ?? "";
        const listed = await client.action<Record<string, unknown>>("workspace.schedule.list", {}, binding);
        const defs = Array.isArray(listed.definitions) ? listed.definitions : [];
        const found = defs.find(
            (item): item is Record<string, unknown> =>
                isRecord(item) && item.alias === inspectAlias,
        );
        if (found === undefined) {
            io.onError({
                type: "https://problems.plurnk.xyz/schedule/not-found",
                title: "Schedule not found",
                status: 404,
                detail: `Schedule '${inspectAlias}' not found.`,
            });
            return;
        }
        io.stdout.write(io.json ? `${JSON.stringify(found, null, 2)}\n` : ClientKit.formatScheduleInspect(found));
        return;
    }

    if (family === "mcp" && sub === "secrets.set") {
        const alias = typeof params.alias === "string" ? params.alias : "";
        const secrets = isRecord(params.secrets) ? params.secrets : {};
        const pairArgs = rest[0] === "set" ? rest.slice(2) : rest.slice(1);
        const invalidPair = pairArgs.some((pair) => pair.indexOf("=") <= 0);
        if (alias.length === 0 || invalidPair || Object.keys(secrets).length === 0) {
            io.onError({
                type: "https://problems.plurnk.xyz/client/usage",
                title: "Invalid mcp secrets arguments",
                status: 400,
                detail: `usage: ${cmdLead} [--scope workspace|service] secrets set <alias> <KEY=VALUE...>`,
            });
            return;
        }
    } else if (family === "mcp" && sub === "secrets.unset") {
        const alias = typeof params.alias === "string" ? params.alias : "";
        if (alias.length === 0) {
            io.onError({
                type: "https://problems.plurnk.xyz/client/usage",
                title: "Invalid mcp secrets arguments",
                status: 400,
                detail: `usage: ${cmdLead} [--scope workspace|service] secrets unset <alias> [KEY...]`,
            });
            return;
        }
    }

    if (sub === "oauth" && family === "mcp") {
        const alias = rest[0] ?? "";
        const callbackUrl = rest[1];
        if (alias.length === 0 || rest.length > 2 || callbackUrl === "" || args.some((a) => a === "")) {
            io.onError({
                type: "https://problems.plurnk.xyz/client/usage",
                title: "Invalid mcp oauth arguments",
                status: 400,
                detail: `usage: ${cmdLead} oauth <alias> [callback-url]`,
            });
            return;
        }
        const oauthScope = scopePrefix === "service" ? "service" : "workspace";
        const oauthBinding = oauthScope === "service" ? undefined : binding;
        type OAuthActionOutcome = {
            readonly status?: number;
            readonly alias?: string;
            readonly definition?: unknown;
        };
        const complete = async (cbUrl: string): Promise<OAuthActionOutcome> =>
            await client.action(`${oauthScope}.mcp.oauth.complete`, { alias, callbackUrl: cbUrl }, oauthBinding);
        let result: OAuthActionOutcome;
        if (callbackUrl !== undefined) {
            result = await complete(callbackUrl);
        } else {
            const timeoutMs = io.oauthTimeoutMs;
            if (typeof timeoutMs !== "number" || !Number.isInteger(timeoutMs) || timeoutMs <= 0) {
                throw new TypeError(
                    `Invalid PLURNK_CLIENT_OAUTH_TIMEOUT_MS '${String(timeoutMs)}': must be a positive integer.`,
                );
            }
            const listed = await client.action(`${oauthScope}.mcp.list`, {}, oauthBinding);
            const definitions = Array.isArray(listed.definitions) ? listed.definitions : [];
            const entry = definitions.find(
                (item) => item !== null && typeof item === "object" && item.alias === alias,
            );
            if (entry === undefined || entry.state === "disabled") {
                throw new Error(`MCP server '${alias}' is not enabled in this ${oauthScope}.`);
            }
            if (entry.state === "active") {
                result = { status: 200, alias, definition: entry };
            } else {
                const definition =
                    entry.definition !== null && typeof entry.definition === "object"
                        ? (entry.definition as Record<string, unknown>)
                        : undefined;
                const authDef =
                    definition?.type === "streamable-http" &&
                    definition.authorization !== null &&
                    typeof definition.authorization === "object"
                        ? (definition.authorization as Record<string, unknown>)
                        : undefined;
                const redirectUrl =
                    authDef?.type === "oauth" && typeof authDef.redirectUrl === "string"
                        ? authDef.redirectUrl
                        : undefined;
                const timeout = createOAuthTimeoutSignal(
                    timeoutMs,
                    `OAuth sign-in for MCP server '${alias}' timed out after ${String(timeoutMs)} ms (PLURNK_CLIENT_OAUTH_TIMEOUT_MS). Re-run ${cmdLead} oauth ${alias} to try again.`,
                    io.signal,
                );
                const noticeStream = io.json ? (io.stderr ?? process.stderr) : io.stdout;
                try {
                    result = await receiveAuthorization(
                        {
                            ...(redirectUrl === undefined ? {} : { redirectUrl }),
                            begin: async (boundRedirectUrl) =>
                                await client.action(
                                    `${oauthScope}.mcp.oauth.begin`,
                                    { alias, redirectUrl: boundRedirectUrl },
                                    oauthBinding,
                                ),
                        },
                        complete,
                        {
                            signal: timeout.signal,
                            write: (text) => {
                                noticeStream.write(text);
                            },
                            ...(io.openBrowser !== undefined ? { openBrowser: io.openBrowser } : {}),
                        },
                    );
                } finally {
                    timeout.dispose();
                }
            }
        }
        if (io.json) {
            io.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        } else if (result.status === 202) {
            io.stdout.write(`  ${alias}: Sign-in accepted; tools awaiting activation.\n`);
        } else {
            const defState =
                result.definition !== null &&
                typeof result.definition === "object" &&
                typeof (result.definition as { state?: unknown }).state === "string"
                    ? ` (${(result.definition as { state: string }).state})`
                    : "";
            io.stdout.write(`  authorized: ${alias}${defState}\n`);
        }
        return;
    }

    if (sub === "import" && family === "env") {
        const filePath = rest[0];
        if (!filePath) {
            io.onError({
                type: "https://problems.plurnk.xyz/client/usage",
                title: "Missing env import path",
                status: 400,
                detail: `usage: ${cmdLead} import <path>`,
            });
            return;
        }
        const parsedEnv = parseEnv(readFileSync(resolve(cwd, filePath), "utf8"));
        const entries = Object.entries(parsedEnv);
        let landed = 0;
        for (const [alias, val] of entries) {
            try {
                await client.action(
                    `${scopePrefix}.env.replace`,
                    { alias, value: String(val ?? "") },
                    scopePrefix === "service" ? undefined : binding,
                );
                landed += 1;
            } catch (err) {
                const extracted = extractActionProblem(err);
                io.onError({
                    type: extracted?.type ?? "https://problems.plurnk.xyz/client/command-failed",
                    title: extracted?.title ?? "Env import entry failed",
                    status: extracted?.status ?? 400,
                    detail: extracted?.detail ?? formatActionErrorDetail(err),
                    ...(extracted?.diagnostic !== undefined ? { diagnostic: extracted.diagnostic } : {}),
                    ...(extracted?.recovery !== undefined ? { recovery: extracted.recovery } : {}),
                    ...(extracted?.retryable !== undefined ? { retryable: extracted.retryable } : {}),
                });
            }
        }
        const scopeDesc =
            scopePrefix === "service"
                ? "service defaults"
                : scopePrefix === "workspace"
                  ? "workspace defaults"
                  : "this session only";
        io.stdout.write(`imported ${String(landed)} of ${String(entries.length)} into ${scopeDesc}\n`);
        return;
    }

    let result: Record<string, unknown>;
    try {
        result = await client.action<Record<string, unknown>>(
            actionName,
            params,
            scopePrefix === "service" ? undefined : binding,
        );
    } catch (err) {
        if (family === "schedule") {
            const alias = typeof params.alias === "string" ? params.alias : undefined;
            const extracted = ClientKit.extractScheduleProblem(err, alias);
            if (extracted !== null) {
                const errData = isRecord(err) && isRecord(err.data) ? err.data : null;
                if (!io.json && errData !== null && Array.isArray(errData.results)) {
                    const receiptLines = ClientKit.formatScheduleStepReceipts(errData.results);
                    if (receiptLines.length > 0) {
                        io.stdout.write(`${receiptLines.join("\n")}\n`);
                    }
                }
                const extractedDiag = (extracted as { readonly diagnostic?: unknown }).diagnostic;
                const diagnostic =
                    typeof extractedDiag === "string" && extractedDiag.trim().length > 0
                        ? extractedDiag.trim()
                        : errData !== null &&
                            typeof errData.diagnostic === "string" &&
                            errData.diagnostic.trim().length > 0
                          ? errData.diagnostic.trim()
                          : undefined;
                const legacyReopenMatch =
                    typeof extracted.recovery === "string"
                        ? /^\/schedule reopen (\S+)$/u.exec(extracted.recovery.trim())
                        : null;
                const recovery =
                    legacyReopenMatch !== null
                        ? `Reopen '${legacyReopenMatch[1]!}' or set its rule to "manual" to run it again.`
                        : extracted.recovery;
                io.onError({
                    type: extracted.type,
                    title: extracted.title,
                    status: extracted.status,
                    detail: extracted.detail,
                    ...(diagnostic !== undefined ? { diagnostic } : {}),
                    ...(typeof recovery === "string" ? { recovery } : {}),
                    ...(typeof extracted.retryable === "boolean" ? { retryable: extracted.retryable } : {}),
                });
                return;
            }
        }
        throw err;
    }

    if (io.json) {
        io.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        return;
    }
    if (sub === "list") {
        io.stdout.write(formatFamilyRows(family, result));
        return;
    }
    const hasStructuredFamilyPayload =
        Array.isArray(result.definitions) ||
        Array.isArray(result.candidates) ||
        Array.isArray(result.skills) ||
        isRecord(result.definition) ||
        isRecord(result.skill) ||
        isRecord(result.completion) ||
        result.removed === true ||
        actionName.includes(".mcp.secrets.") ||
        actionName === "workspace.schedule.run" ||
        actionName === "workspace.schedule.status";
    if (hasStructuredFamilyPayload) {
        if (family === "personas") {
            if (isRecord(result.definition) && typeof result.definition.alias === "string") {
                io.stdout.write(formatPersonasRows({ definitions: [result.definition] }));
                return;
            }
            if (Array.isArray(result.definitions)) {
                io.stdout.write(formatPersonasRows(result));
                return;
            }
        }
        const formatted = ClientKit.formatFamilyResult(family, actionName, params, result).trimEnd();
        io.stdout.write(`${formatted}\n`);
        return;
    }
    io.stdout.write(`${JSON.stringify(result)}\n`);
};

type CommandErrorReporter = (problem: {
    readonly type: string;
    readonly title: string;
    readonly status: number;
    readonly detail: string;
    readonly diagnostic?: string;
    readonly recovery?: string;
    readonly retryable?: boolean;
}) => void;

const reportUsageFailure = (err: unknown, onError: CommandErrorReporter): void => {
    const prob = isRecord(err) && isRecord(err.problem) ? err.problem : null;
    if (
        prob !== null &&
        typeof prob.type === "string" &&
        typeof prob.title === "string" &&
        typeof prob.status === "number" &&
        typeof prob.detail === "string"
    ) {
        onError({
            type: prob.type,
            title: prob.title,
            status: prob.status,
            detail: prob.detail,
            ...(typeof prob.diagnostic === "string" && prob.diagnostic.trim().length > 0
                ? { diagnostic: prob.diagnostic.trim() }
                : {}),
            ...(typeof prob.recovery === "string" ? { recovery: prob.recovery } : {}),
            ...(typeof prob.retryable === "boolean" ? { retryable: prob.retryable } : {}),
        });
        return;
    }
    onError({
        type: "https://problems.plurnk.xyz/client/usage",
        title: "Invalid command arguments",
        status: 400,
        detail: err instanceof Error ? err.message : String(err),
    });
};

export const executeActorsCommand = async (
    client: AcpClient,
    args: readonly string[],
    binding: {
        readonly sessionId?: string;
        readonly workspace?: string;
        readonly session?: string;
        readonly cwd?: string;
    },
    io: {
        readonly json?: boolean;
        readonly surface?: "cli" | "repl";
        readonly stdout: NodeJS.WritableStream;
        readonly onError: CommandErrorReporter;
    },
): Promise<void> => {
    const firstTok = args.find((t) => t.length > 0)?.toLowerCase();
    if (firstTok === "help" || firstTok === "--help" || firstTok === "-h") {
        const usage =
            io.surface === "cli"
                ? ACTORS_USAGE_TEXT.replace(/^usage: \/?actors\b/u, "usage: plurnk actors")
                : ACTORS_USAGE_TEXT;
        io.stdout.write(usage);
        return;
    }
    let parsed: ReturnType<typeof parseActorsCommandCompat>;
    try {
        parsed = parseActorsCommandCompat(args);
    } catch (err) {
        reportUsageFailure(err, io.onError);
        return;
    }
    const result = await client.action<Record<string, unknown>>(parsed.actionName, parsed.params, binding);
    if (io.json) {
        io.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        return;
    }
    const formatted = formatActorsResultCompat(parsed.sub, parsed.params, result);
    io.stdout.write(formatted.endsWith("\n") ? formatted : `${formatted}\n`);
};

export const executeStage2ConfigCommand = async (
    client: AcpClient,
    args: readonly string[],
    binding: {
        readonly sessionId?: string;
        readonly workspace?: string;
        readonly session?: string;
        readonly cwd?: string;
    },
    io: {
        readonly json?: boolean;
        readonly stdout: NodeJS.WritableStream;
        readonly onError: CommandErrorReporter;
    },
): Promise<void> => {
    let parsed: ReturnType<typeof parseStage2ConfigCommandCompat>;
    try {
        parsed = parseStage2ConfigCommandCompat(args, { defaultScope: "workspace" });
    } catch (err) {
        reportUsageFailure(err, io.onError);
        return;
    }
    const result = await client.action(
        parsed.actionName,
        parsed.params,
        parsed.scope === "service" ? undefined : binding,
    );
    if (io.json) {
        io.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        return;
    }
    const formatted = formatStage2ConfigResultCompat(parsed, result);
    io.stdout.write(formatted.endsWith("\n") ? formatted : `${formatted}\n`);
};

export const executeReadCommand = async (
    client: AcpClient,
    args: readonly string[],
    binding: {
        readonly sessionId?: string;
        readonly workspace?: string;
        readonly session?: string;
        readonly cwd?: string;
    },
    io: {
        readonly json?: boolean;
        readonly stdout: NodeJS.WritableStream;
        readonly onError: CommandErrorReporter;
    },
): Promise<void> => {
    let parsed: ReturnType<typeof parseReadCommandCompat>;
    try {
        parsed = parseReadCommandCompat(args);
    } catch (err) {
        reportUsageFailure(err, io.onError);
        return;
    }
    const result = await client.action(
        "entry.read",
        {
            target: parsed.target,
            ...(parsed.channel !== undefined ? { channel: parsed.channel } : {}),
            ...(parsed.offset !== undefined ? { offset: parsed.offset } : {}),
        },
        binding,
    );
    if (io.json) {
        io.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        return;
    }
    const formatted = formatEntryReadResultCompat(result, parsed.channel);
    io.stdout.write(formatted.endsWith("\n") ? formatted : `${formatted}\n`);
};

export const executeFindCommand = async (
    client: AcpClient,
    args: readonly string[],
    binding: {
        readonly sessionId?: string;
        readonly workspace?: string;
        readonly session?: string;
        readonly cwd?: string;
    },
    io: {
        readonly json?: boolean;
        readonly stdout: NodeJS.WritableStream;
        readonly onError: CommandErrorReporter;
    },
): Promise<void> => {
    let parsed: ReturnType<typeof parseFindCommandCompat>;
    try {
        parsed = parseFindCommandCompat(args);
    } catch (err) {
        reportUsageFailure(err, io.onError);
        return;
    }
    const result =
        parsed.actionName === "entry.find"
            ? await client.action(
                  "entry.find",
                  {
                      path: parsed.path,
                      ...(parsed.pattern !== undefined ? { pattern: parsed.pattern } : {}),
                      ...(parsed.limit !== undefined ? { limit: parsed.limit } : {}),
                  },
                  binding,
              )
            : await client.action("op.exec", { text: String(parsed.params.text ?? "") }, binding);
    if (io.json) {
        io.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        return;
    }
    const formatted = formatEntryFindResultCompat(result);
    io.stdout.write(formatted.endsWith("\n") ? formatted : `${formatted}\n`);
};
