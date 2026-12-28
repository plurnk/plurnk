// Runtime-neutral delegation to @plurnk/plurnk-client-kit with pre-release 14.2.0 fallback
// ({§cli-term-mode}, {§cli-interactive-command-discovery}, {§cli-configuration-source}, {§cli-subcommands}).

import * as ClientKit from "@plurnk/plurnk-client-kit";
import {
    PLURNK_OPS,
    Problems,
    SKILL_NAME,
    formatProblemSummary,
    isRecord,
    isSessionVisibility,
    normalizeSessionCapabilityScope,
    SESSION_VISIBILITIES,
    type ProblemDetails,
    type SessionVisibility,
} from "@plurnk/plurnk-contracts";

const kit = ClientKit as unknown as Record<string, unknown>;

class BridgeUsageError extends Error {
    readonly problem: ProblemDetails;

    constructor(detail: string, recovery?: string) {
        super(detail);
        this.name = "BridgeUsageError";
        this.problem = Problems.create(
            "client",
            "usage",
            400,
            detail,
            recovery !== undefined ? { recovery, retryable: false } : { retryable: false },
        );
    }
}

export const BUILTIN_VM_TOOLS: readonly string[] = Object.freeze([
    ...PLURNK_OPS.map((op) => op.toLowerCase()),
    "mcp",
    "skills",
    "personas",
    "members",
    "env",
    "schedule",
    "storage",
    "sh",
    "js",
    "python3",
]);

export const WORKSPACE_URI_SCHEMES: readonly string[] = Object.freeze([
    "ops://",
    "mcp:///",
    "skill://",
    "persona://",
    "note://",
    "reasoning://",
    "exec:///",
    "session://",
    "workspace:///",
    "acp://",
    "log:///",
    "schedule:///",
    "file:///",
]);

export const MCP_HTTP_AUTH_MODES: readonly string[] = Object.freeze([
    "none",
    "bearer",
    "api-key",
    "oauth",
    "wag",
    "client-credentials",
]);

export const MCP_MUTATE_FLAGS: readonly { readonly value: string; readonly description: string }[] = Object.freeze([
    { value: "--url", description: "Streamable HTTP MCP endpoint URL" },
    { value: "--command", description: "Stdio server executable" },
    { value: "--arg", description: "Stdio server argument (repeatable)" },
    { value: "--env", description: "Stdio environment variable KEY=VALUE (repeatable)" },
    { value: "--cwd", description: "Stdio working directory" },
    { value: "--header", description: "HTTP header 'Name: Value' or Name=Value (repeatable)" },
    { value: "--auth", description: "HTTP auth mode (none|bearer|api-key|oauth|wag|client-credentials)" },
    { value: "--bearer", description: "Bearer token or ${ENV_VAR} reference" },
    { value: "--api-key", description: "API key or ${ENV_VAR} reference" },
    { value: "--api-key-header", description: "API key header name (default X-API-Key)" },
    { value: "--oauth", description: "Enable interactive OAuth 2.1 PKCE" },
    { value: "--wag", description: "Enable Workload Authorization Grant (WAG)" },
    { value: "--issuer", description: "Authorization server issuer URL" },
    { value: "--oauth-scope", description: "OAuth / WAG scope string" },
    { value: "--client-id", description: "Pre-registered OAuth client ID" },
    { value: "--client-secret", description: "OAuth client secret or ${ENV_VAR} reference" },
    { value: "--client-metadata-url", description: "HTTPS Client ID Metadata Document URL" },
    { value: "--redirect-url", description: "Pre-configured OAuth callback URL" },
    { value: "--audience", description: "WAG audience URI" },
    { value: "--secret", description: "Encrypted per-server secret KEY=VALUE (repeatable)" },
    { value: "--skill", description: "Admitted SEP-2640 MCP skill name[@sha256] (repeatable)" },
    { value: "--skills", description: "Comma-separated or JSON MCP skill selection" },
    { value: "--no-skills", description: "Admit no remote MCP skills (plurnkSkills: [])" },
]);

export const ACTORS_USAGE_TEXT =
    typeof kit.ACTORS_USAGE === "string"
        ? kit.ACTORS_USAGE
        : `usage: /actors [list|set|remove|policy] [options]

subcommands:
  list [--all]                             List active workspace actors and admission policy (--all includes inactive).
  set <id> [options]                       Add or update a workspace actor record (SCIM 2.0 User; merges by default).
    --handle <userName>                    Short actor handle (used in @mentions and message addresses).
    --name <displayName>                   Human-readable display name.
    --email <address>                      Primary email address.
    --photo <url>                          Avatar HTTPS or data:image/* URL.
    --role <role>                          Actor role tag (repeatable).
    --tz <iana>                            IANA timezone (e.g. America/Indiana/Indianapolis).
    --locale <tag>                         BCP 47 locale tag (e.g. en-US).
    --title <title>                        Role or title description.
    --active | --inactive                  Admit actor or deactivate actor across workspace surfaces.
    --json '<scim-user>'                   Raw SCIM 2.0 User JSON payload.
    --replace                              Replace full SCIM 2.0 record instead of merging fields.
  remove <id>                              Remove a persisted workspace actor record.
  policy [open|closed|default]             Inspect or update workspace PLURNK_ACTORS_POLICY.
`;

const VERSION_COMMAND_SPEC: ClientKit.InteractiveCommandSpec = Object.freeze({
    name: "version",
    usage: "/version",
    summary: "Show the client and connected daemon versions.",
    settingsSection: "help",
});

const EXTRA_INTERACTIVE_COMMANDS: readonly ClientKit.InteractiveCommandSpec[] = Object.freeze([
    { name: "actors", usage: "/actors [list|set|remove|policy] [options]", summary: "List or manage the workspace actor roster and admission policy.", settingsSection: "actors" },
    { name: "config", usage: "/config [--scope session|workspace|service] [list|get|set|unset] [KEY] [VALUE]", summary: "Inspect or update session, workspace, or service configuration.", settingsSection: "env" },
    { name: "read", usage: "/read <uri|path|L/T/S> [--channel <name>] [--offset <n>]", summary: "Read a workspace URI, project file, or log row at zero tokens." },
    { name: "find", usage: "/find <uri-glob|path> [pattern] [--pattern <pat>] [--limit <n>]", summary: "Search workspace URIs or project files at zero tokens." },
]);

export const INTERACTIVE_COMMANDS_COMPAT: readonly ClientKit.InteractiveCommandSpec[] = (() => {
    const base = ClientKit.INTERACTIVE_COMMANDS;
    const withActors = base.some((c) => c.name === "actors")
        ? base
        : (() => {
            const sessionsIdx = base.findIndex((c) => c.name === "sessions");
            return sessionsIdx < 0
                ? [...base, ...EXTRA_INTERACTIVE_COMMANDS]
                : [
                    ...base.slice(0, sessionsIdx + 1),
                    ...EXTRA_INTERACTIVE_COMMANDS,
                    ...base.slice(sessionsIdx + 1),
                ];
        })();
    if (withActors.some((c) => c.name === "version")) {
        return withActors;
    }
    const helpIdx = withActors.findIndex((c) => c.name === "help");
    return helpIdx < 0
        ? [VERSION_COMMAND_SPEC, ...withActors]
        : [
            ...withActors.slice(0, helpIdx + 1),
            VERSION_COMMAND_SPEC,
            ...withActors.slice(helpIdx + 1),
        ];
})();

export interface VersionReportInput {
    readonly clientName: string;
    readonly clientVersion: string;
    readonly daemonName?: string | null;
    readonly daemonVersion?: string | null;
}

export const formatVersionReportCompat = (input: VersionReportInput): string => {
    const maybeFn = (ClientKit as Record<string, unknown>).formatVersionReport;
    if (typeof maybeFn === "function") {
        return String((maybeFn as (arg: VersionReportInput) => string)(input));
    }
    const daemonName =
        typeof input.daemonName === "string" && input.daemonName.trim().length > 0
            ? input.daemonName.trim()
            : "@plurnk/plurnk-service";
    const daemonVersion =
        typeof input.daemonVersion === "string" && input.daemonVersion.trim().length > 0
            ? input.daemonVersion.trim()
            : "disconnected";
    return `${input.clientName} ${input.clientVersion} · ${daemonName} ${daemonVersion}`;
};

export const extractEnabledMcpCatalog = (
    rawConfigOptions: unknown,
): {
    readonly mcpServers: readonly string[];
    readonly mcpToolsByServer: Readonly<Record<string, readonly string[]>>;
} => {
    const mcpServers: string[] = [];
    const mcpToolsByServer: Record<string, readonly string[]> = {};
    if (!Array.isArray(rawConfigOptions)) {
        return { mcpServers, mcpToolsByServer };
    }
    for (const item of rawConfigOptions) {
        if (!isRecord(item)) continue;
        const id = typeof item.configId === "string"
            ? item.configId
            : typeof item.id === "string"
              ? item.id
              : "";
        if (!id.startsWith("mcp:") || item.currentValue !== true) continue;
        const alias = id.slice("mcp:".length);
        if (alias.length === 0) continue;
        mcpServers.push(alias);
        const metaPlurnk = isRecord(item._meta) && isRecord(item._meta.plurnk) ? item._meta.plurnk : null;
        if (Array.isArray(metaPlurnk?.tools)) {
            const tools = metaPlurnk.tools.filter((t): t is string => typeof t === "string" && t.length > 0);
            if (tools.length > 0) {
                mcpToolsByServer[alias] = tools;
            }
        }
    }
    return { mcpServers, mcpToolsByServer };
};

const FENCED_MCP_RE = /^(`{3,}|~{3,})mcp[ \t]*\r?\n([\s\S]*?)(?:\r?\n)?[ \t]*\1[ \t]*$/iu;
const DIRECT_CALL_RE = /^(?:await\s+)?([a-z][a-z0-9_-]*)\s*(?:\.\s*[A-Za-z_$][A-Za-z0-9_$-]*|\[\s*["'`][^"'`\r\n]+["'`]\s*\])\s*\(/u;

export const extractDirectMcpExpressionCompat = (
    raw: string,
    options?: { readonly mcpServers?: ReadonlySet<string> | readonly string[] },
): { readonly kind: "statement"; readonly text: string } | { readonly kind: "statement-empty" } | null => {
    if (typeof kit.extractDirectMcpExpression === "function") {
        return (
            kit.extractDirectMcpExpression as (
                r: string,
                o?: { readonly mcpServers?: ReadonlySet<string> | readonly string[] },
            ) => { readonly kind: "statement"; readonly text: string } | { readonly kind: "statement-empty" } | null
        )(raw, options);
    }
    const trimmedStart = raw.trimStart();
    if (trimmedStart === ":" || /^:[ \t\r\n]/u.test(trimmedStart)) {
        return null;
    }
    const trimmed = trimmedStart.trimEnd();
    const fenceMatch = FENCED_MCP_RE.exec(trimmed);
    if (fenceMatch !== null) {
        const fenceChar = fenceMatch[1]?.[0] ?? "`";
        const fenceLen = fenceMatch[1]?.length ?? 3;
        const inner = fenceMatch[2] ?? "";
        const prematureClose = new RegExp(`^[ \\t]*${fenceChar}{${String(fenceLen)},}[ \\t]*$`, "mu");
        if (!prematureClose.test(inner)) {
            const body = inner.trim();
            return body.length === 0 ? { kind: "statement-empty" } : { kind: "statement", text: body };
        }
    }
    const callMatch = DIRECT_CALL_RE.exec(trimmed);
    if (callMatch !== null) {
        const server = callMatch[1] ?? "";
        const serverSet = options?.mcpServers === undefined
            ? new Set<string>()
            : "has" in options.mcpServers
              ? options.mcpServers
              : new Set(options.mcpServers);
        if (server === "plurnk" || serverSet.has(server)) {
            return { kind: "statement", text: trimmed };
        }
    }
    return null;
};

export interface ParsedActorsCommandCompat {
    readonly sub: "list" | "set" | "remove" | "policy.get" | "policy.set" | "policy.unset";
    readonly actionName: string;
    readonly params: Record<string, unknown>;
}

export const parseActorsCommandCompat = (args: readonly string[]): ParsedActorsCommandCompat => {
    if (typeof kit.parseActorsCommand === "function") {
        return (kit.parseActorsCommand as (a: readonly string[]) => ParsedActorsCommandCompat)(args);
    }
    const filtered = args.filter((tok) => tok.length > 0);
    const head = filtered[0];
    const isImplicitList = head === undefined || head === "--all" || head === "--include-inactive";
    const sub = isImplicitList ? "list" : head.toLowerCase();
    const rest = isImplicitList ? filtered : filtered.slice(1);

    if (sub === "list") {
        let includeInactive = false;
        for (const tok of rest) {
            if (tok === "--all" || tok === "--include-inactive") includeInactive = true;
            else throw new BridgeUsageError(`Unknown actors list option '${tok}'. Expected --all or --include-inactive.`);
        }
        return { sub: "list", actionName: "workspace.actors.list", params: includeInactive ? { includeInactive: true } : {} };
    }
    if (sub === "policy") {
        if (rest.length === 0) return { sub: "policy.get", actionName: "workspace.actors.list", params: {} };
        if (rest.length > 1) throw new BridgeUsageError("Usage: /actors policy [open|closed|default]");
        const mode = (rest[0] ?? "").toLowerCase();
        if (mode === "open" || mode === "closed") {
            return { sub: "policy.set", actionName: "workspace.config.set", params: { key: "PLURNK_ACTORS_POLICY", value: mode } };
        }
        if (mode === "default" || mode === "auto" || mode === "unset") {
            return { sub: "policy.unset", actionName: "workspace.config.unset", params: { key: "PLURNK_ACTORS_POLICY" } };
        }
        throw new BridgeUsageError(`Invalid actor policy '${rest[0] ?? ""}'; expected 'open', 'closed', or 'default'.`);
    }
    if (sub === "remove") {
        const id = (rest[0] ?? "").trim();
        if (id.length === 0 || rest.length > 1 || id.startsWith("--")) {
            throw new BridgeUsageError("Usage: /actors remove <id>");
        }
        return { sub: "remove", actionName: "workspace.actors.remove", params: { id } };
    }
    if (sub === "set") {
        let handle: string | undefined;
        let displayName: string | undefined;
        let email: string | undefined;
        let photo: string | undefined;
        let timezone: string | undefined;
        let locale: string | undefined;
        let title: string | undefined;
        let active: boolean | undefined;
        let replace = false;
        let rawJson: string | undefined;
        const roles: string[] = [];
        const posArgs: string[] = [];
        const takeVal = (flag: string, next: string | undefined): string => {
            if (next === undefined) throw new BridgeUsageError(`${flag} requires a value.`);
            return next;
        };
        for (let i = 0; i < rest.length; i += 1) {
            const tok = rest[i] ?? "";
            if (tok === "--handle" || tok === "--username") handle = takeVal(tok, rest[++i]);
            else if (tok.startsWith("--handle=")) handle = tok.slice("--handle=".length);
            else if (tok.startsWith("--username=")) handle = tok.slice("--username=".length);
            else if (tok === "--name" || tok === "--display-name") displayName = takeVal(tok, rest[++i]);
            else if (tok.startsWith("--name=")) displayName = tok.slice("--name=".length);
            else if (tok.startsWith("--display-name=")) displayName = tok.slice("--display-name=".length);
            else if (tok === "--email") email = takeVal(tok, rest[++i]);
            else if (tok.startsWith("--email=")) email = tok.slice("--email=".length);
            else if (tok === "--photo") photo = takeVal(tok, rest[++i]);
            else if (tok.startsWith("--photo=")) photo = tok.slice("--photo=".length);
            else if (tok === "--role") roles.push(takeVal(tok, rest[++i]));
            else if (tok.startsWith("--role=")) roles.push(tok.slice("--role=".length));
            else if (tok === "--tz" || tok === "--timezone") timezone = takeVal(tok, rest[++i]);
            else if (tok.startsWith("--tz=")) timezone = tok.slice("--tz=".length);
            else if (tok.startsWith("--timezone=")) timezone = tok.slice("--timezone=".length);
            else if (tok === "--locale") locale = takeVal(tok, rest[++i]);
            else if (tok.startsWith("--locale=")) locale = tok.slice("--locale=".length);
            else if (tok === "--title") title = takeVal(tok, rest[++i]);
            else if (tok.startsWith("--title=")) title = tok.slice("--title=".length);
            else if (tok === "--json") rawJson = takeVal(tok, rest[++i]);
            else if (tok.startsWith("--json=")) rawJson = tok.slice("--json=".length);
            else if (tok === "--active") {
                if (active === false) throw new BridgeUsageError("Cannot combine --active and --inactive.");
                active = true;
            } else if (tok === "--inactive") {
                if (active === true) throw new BridgeUsageError("Cannot combine --active and --inactive.");
                active = false;
            } else if (tok === "--replace") replace = true;
            else if (tok.startsWith("--")) throw new BridgeUsageError(`Unknown actors set option '${tok}'.`);
            else posArgs.push(tok);
        }
        let baseActor: Record<string, unknown> = {};
        if (rawJson !== undefined) {
            let parsed: unknown;
            try {
                parsed = JSON.parse(rawJson);
            } catch (err) {
                throw new BridgeUsageError(`Invalid --json SCIM object: ${err instanceof Error ? err.message : String(err)}`);
            }
            if (!isRecord(parsed)) throw new BridgeUsageError("--json must be a JSON object.");
            baseActor = { ...parsed };
        }
        if (posArgs.length > 1) {
            throw new BridgeUsageError("Unexpected positional arguments for `/actors set`; pass flags such as --handle and --name.");
        }
        const id = (posArgs[0] ?? (typeof baseActor.id === "string" ? baseActor.id : "")).trim();
        if (id.length === 0) {
            throw new BridgeUsageError("Usage: /actors set <id> [--handle <h>] [--name <n>] [options]");
        }
        const actor: Record<string, unknown> = {
            ...baseActor,
            id,
            ...(handle !== undefined ? { userName: handle } : {}),
            ...(displayName !== undefined ? { displayName } : {}),
            ...(email !== undefined ? { emails: email.length > 0 ? [{ value: email, primary: true }] : [] } : {}),
            ...(photo !== undefined ? { photos: photo.length > 0 ? [{ value: photo, type: "photo", primary: true }] : [] } : {}),
            ...(roles.length > 0 ? { roles: roles.filter((r) => r.trim().length > 0).map((value) => ({ value: value.trim() })) } : {}),
            ...(timezone !== undefined ? { timezone } : {}),
            ...(locale !== undefined ? { locale } : {}),
            ...(title !== undefined ? { title } : {}),
            ...(active !== undefined ? { active } : {}),
        };
        return { sub: "set", actionName: "workspace.actors.set", params: { actor, merge: !replace } };
    }
    throw new BridgeUsageError(`Unknown /actors subcommand '${sub}'. Expected: list, set, remove, or policy.`);
};

const formatActorRowLocal = (actor: Readonly<Record<string, unknown>>): string => {
    const id = typeof actor.id === "string" ? actor.id : "";
    const userName = typeof actor.userName === "string" && actor.userName.length > 0 ? actor.userName : id;
    const displayName = typeof actor.displayName === "string" && actor.displayName.length > 0 ? actor.displayName : "";
    const state = actor.active === false ? "inactive" : "active";
    const rolesRaw = Array.isArray(actor.roles) ? actor.roles : [];
    const roleValues = rolesRaw
        .map((r) => (typeof r === "string" ? r : isRecord(r) && typeof r.value === "string" ? r.value : ""))
        .filter((r) => r.length > 0);
    const emailsRaw = Array.isArray(actor.emails) ? actor.emails : [];
    const primaryEmailEntry =
        emailsRaw.find((e) => isRecord(e) && e.primary === true && typeof e.value === "string")
        ?? emailsRaw.find((e) => isRecord(e) && typeof e.value === "string");
    const email = isRecord(primaryEmailEntry) && typeof primaryEmailEntry.value === "string" ? primaryEmailEntry.value : "";
    const tz = typeof actor.timezone === "string" && actor.timezone.length > 0 ? actor.timezone : "";
    const title = typeof actor.title === "string" && actor.title.length > 0 ? actor.title : "";
    return [
        id,
        `@${userName}`,
        state,
        ...(displayName.length > 0 && displayName !== userName ? [displayName] : []),
        ...(title.length > 0 ? [`title=${title}`] : []),
        ...(roleValues.length > 0 ? [`roles=${roleValues.join(",")}`] : []),
        ...(email.length > 0 ? [`email=${email}`] : []),
        ...(tz.length > 0 ? [`tz=${tz}`] : []),
    ].join("  ");
};

export const formatActorsResultCompat = (
    sub: ParsedActorsCommandCompat["sub"],
    params: Readonly<Record<string, unknown>>,
    result: unknown,
): string => {
    if (typeof kit.formatActorsResult === "function") {
        return (
            kit.formatActorsResult as (
                s: ParsedActorsCommandCompat["sub"],
                p: Readonly<Record<string, unknown>>,
                r: unknown,
            ) => string
        )(sub, params, result);
    }
    if (sub === "policy.set") return `policy: ${typeof params.value === "string" ? params.value : "open"}`;
    if (sub === "policy.unset") return "policy: default";
    if (sub === "policy.get") {
        const policy = isRecord(result) && typeof result.policy === "string" ? result.policy : "open";
        return `policy: ${policy}`;
    }
    if (sub === "remove") {
        const id = isRecord(result) && typeof result.id === "string"
            ? result.id
            : typeof params.id === "string"
              ? params.id
              : "";
        return `${id}  ${isRecord(result) && result.removed === false ? "not found" : "removed"}`;
    }
    if (sub === "set") {
        return isRecord(result) && isRecord(result.actor) ? formatActorRowLocal(result.actor) : "Executed /actors set";
    }
    if (!isRecord(result)) return "actors: none";
    const policy = typeof result.policy === "string" ? result.policy : "open";
    const actors = Array.isArray(result.actors) ? result.actors.filter(isRecord) : [];
    return actors.length === 0
        ? `policy: ${policy}\nactors: none`
        : `policy: ${policy}\n${actors.map((a) => formatActorRowLocal(a)).join("\n")}`;
};

export type Stage2ConfigScopeCompat = "session" | "workspace" | "service";

export interface ParsedStage2ConfigCommandCompat {
    readonly scope: Stage2ConfigScopeCompat;
    readonly sub: "list" | "set" | "unset";
    readonly actionName: string;
    readonly params: Record<string, unknown>;
    readonly query?: string;
    readonly exactKey?: string;
    readonly includeDefaults?: boolean;
}

const ACP_OPTION_IDS = new Set(["mode", "model", "thought_level", "persona", "child"]);
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/u;

export const isStage2ConfigInvocationCompat = (args: readonly string[]): boolean => {
    if (typeof kit.isStage2ConfigInvocation === "function") {
        return (kit.isStage2ConfigInvocation as (a: readonly string[]) => boolean)(args);
    }
    if (args.length === 0) return false;
    for (const tok of args) {
        if (
            tok === "--scope"
            || tok.startsWith("--scope=")
            || tok === "--secret"
            || tok === "--all"
            || tok === "list"
            || tok === "get"
            || tok === "set"
            || tok === "unset"
        ) {
            return true;
        }
    }
    const first = args[0] ?? "";
    if (ACP_OPTION_IDS.has(first)) return false;
    const eqIdx = first.indexOf("=");
    const candidateKey = eqIdx > 0 ? first.slice(0, eqIdx) : first;
    return ENV_KEY_RE.test(candidateKey) && /[A-Z_]/u.test(candidateKey);
};

export const parseStage2ConfigCommandCompat = (
    args: readonly string[],
    options?: { readonly defaultScope?: Stage2ConfigScopeCompat },
): ParsedStage2ConfigCommandCompat => {
    if (typeof kit.parseStage2ConfigCommand === "function") {
        return (
            kit.parseStage2ConfigCommand as (
                a: readonly string[],
                o?: { readonly defaultScope?: Stage2ConfigScopeCompat },
            ) => ParsedStage2ConfigCommandCompat
        )(args, options);
    }
    let scope: Stage2ConfigScopeCompat = options?.defaultScope ?? "workspace";
    let secret = false;
    let includeDefaults = false;
    const rest: string[] = [];
    const parseScope = (raw: string): Stage2ConfigScopeCompat => {
        if (raw === "session" || raw === "workspace" || raw === "service") return raw;
        throw new BridgeUsageError(`Invalid config --scope '${raw}'; expected 'session', 'workspace', or 'service'.`);
    };
    for (let i = 0; i < args.length; i += 1) {
        const tok = args[i] ?? "";
        if (tok.length === 0) continue;
        if (tok === "--scope") {
            const next = args[++i];
            if (next === undefined) throw new BridgeUsageError("--scope requires 'session', 'workspace', or 'service'.");
            scope = parseScope(next);
        } else if (tok.startsWith("--scope=")) {
            scope = parseScope(tok.slice("--scope=".length));
        } else if (tok === "--secret") {
            secret = true;
        } else if (tok === "--all") {
            includeDefaults = true;
        } else if (tok.startsWith("--")) {
            throw new BridgeUsageError(`Unknown config option '${tok}'. Expected --scope, --secret, or --all.`);
        } else {
            rest.push(tok);
        }
    }
    const head = rest[0];
    if (head === undefined || head === "list") {
        if (secret) throw new BridgeUsageError("--secret is only valid with `config set`.");
        const query = head === "list" ? rest.slice(1).join(" ").trim() : "";
        return {
            scope,
            sub: "list",
            actionName: `${scope}.config.list`,
            params: {},
            ...(query.length > 0 ? { query } : {}),
            includeDefaults,
        };
    }
    if (head === "get") {
        if (secret) throw new BridgeUsageError("--secret is only valid with `config set`.");
        const key = (rest[1] ?? "").trim();
        if (key.length === 0 || rest.length > 2) {
            throw new BridgeUsageError("Usage: /config [--scope session|workspace|service] get <KEY>");
        }
        return { scope, sub: "list", actionName: `${scope}.config.list`, params: {}, exactKey: key, includeDefaults: true };
    }
    if (head === "unset") {
        if (secret) throw new BridgeUsageError("--secret is only valid with `config set`.");
        const key = (rest[1] ?? "").trim();
        if (!ENV_KEY_RE.test(key) || rest.length > 2) {
            throw new BridgeUsageError("Usage: /config [--scope session|workspace|service] unset <KEY>");
        }
        return { scope, sub: "unset", actionName: `${scope}.config.unset`, params: { key } };
    }
    const setTokens = head === "set" ? rest.slice(1) : rest;
    const first = setTokens[0] ?? "";
    const eqIdx = first.indexOf("=");
    if (head !== "set" && eqIdx < 0 && setTokens.length === 1 && ENV_KEY_RE.test(first)) {
        if (secret) throw new BridgeUsageError("--secret requires a value to set.");
        return { scope, sub: "list", actionName: `${scope}.config.list`, params: {}, exactKey: first, includeDefaults: true };
    }
    let key = "";
    let value = "";
    if (eqIdx > 0 && setTokens.length === 1) {
        key = first.slice(0, eqIdx);
        value = first.slice(eqIdx + 1);
    } else if (eqIdx > 0) {
        key = first.slice(0, eqIdx);
        value = [first.slice(eqIdx + 1), ...setTokens.slice(1)].join(" ");
    } else {
        key = first;
        if (setTokens.length < 2) {
            throw new BridgeUsageError("Usage: /config [--scope session|workspace|service] set [--secret] <KEY> <VALUE>");
        }
        value = setTokens.slice(1).join(" ");
    }
    if (!ENV_KEY_RE.test(key)) throw new BridgeUsageError(`Invalid configuration key '${key}'.`);
    if (secret && scope === "session") {
        throw new BridgeUsageError("Session configuration does not store secrets; use `--scope workspace` or `--scope service`.");
    }
    return {
        scope,
        sub: "set",
        actionName: `${scope}.config.set`,
        params: { key, value, ...(secret ? { secret: true } : {}) },
    };
};

const formatConfigScalarLocal = (value: string, isSecret: boolean, configured: boolean): string => {
    if (isSecret) return configured || value.length > 0 ? "<secret>" : "<unset>";
    if (value.length === 0) return '""';
    return /\s/u.test(value) ? JSON.stringify(value) : value;
};

export const formatStage2ConfigResultCompat = (
    parsed: ParsedStage2ConfigCommandCompat,
    result: unknown,
): string => {
    if (typeof kit.formatStage2ConfigResult === "function") {
        return (kit.formatStage2ConfigResult as (p: ParsedStage2ConfigCommandCompat, r: unknown) => string)(parsed, result);
    }
    if (parsed.sub === "unset") {
        return `${typeof parsed.params.key === "string" ? parsed.params.key : ""}  unset (${parsed.scope})`;
    }
    if (parsed.sub === "set") {
        const key = typeof parsed.params.key === "string" ? parsed.params.key : "";
        const rawVal = typeof parsed.params.value === "string" ? parsed.params.value : "";
        const entry = isRecord(result) && isRecord(result.entry) ? result.entry : null;
        const isSecret = parsed.params.secret === true || entry?.secret === true;
        return `${key} = ${formatConfigScalarLocal(rawVal, isSecret, true)}  (${parsed.scope})`;
    }
    if (!isRecord(result) || !Array.isArray(result.entries)) return `config (${parsed.scope}): unavailable`;
    const filtered = result.entries.filter(isRecord).filter((entry) => {
        const key = typeof entry.key === "string" ? entry.key : "";
        if (key.length === 0) return false;
        if (parsed.exactKey !== undefined) return key === parsed.exactKey;
        if (parsed.query !== undefined && parsed.query.length > 0) {
            return key.toLowerCase().includes(parsed.query.toLowerCase());
        }
        if (parsed.includeDefaults === true) return true;
        return (typeof entry.origin === "string" ? entry.origin : "default") !== "default";
    });
    if (filtered.length === 0) {
        if (parsed.exactKey !== undefined) return `config (${parsed.scope}): ${parsed.exactKey} is unset`;
        if (parsed.query !== undefined && parsed.query.length > 0) return `config (${parsed.scope}): no keys matching '${parsed.query}'`;
        return `config (${parsed.scope}): no overrides (use --all to include defaults)`;
    }
    return filtered
        .map((entry) => {
            const key = typeof entry.key === "string" ? entry.key : "";
            const value = typeof entry.value === "string" ? entry.value : "";
            const isSecret = entry.secret === true;
            const configured = entry.configured === true || value.length > 0 || entry.origin !== "default";
            const origin = typeof entry.origin === "string" ? entry.origin : "default";
            const shadows = isRecord(entry.shadows) && typeof entry.shadows.origin === "string" ? ` · shadows ${entry.shadows.origin}` : "";
            const locked = entry.editable === false ? " · read-only" : "";
            return `${key} = ${formatConfigScalarLocal(value, isSecret, configured)}  [${origin}${shadows}${locked}]`;
        })
        .join("\n");
};

export interface ParsedEntryReadCommandCompat {
    readonly actionName: "entry.read";
    readonly target: string;
    readonly channel?: string;
    readonly offset?: number;
    readonly params: Record<string, unknown>;
}

const LOG_COORD_RE = /^\d+\/\d+\/\d+(?:\/[^/?#]+)?$/u;
const URI_SCHEME_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*):/u;

export const parseReadCommandCompat = (args: readonly string[]): ParsedEntryReadCommandCompat => {
    if (typeof kit.parseReadCommand === "function") {
        return (kit.parseReadCommand as (a: readonly string[]) => ParsedEntryReadCommandCompat)(args);
    }
    let explicitChannel: string | undefined;
    let offset: number | undefined;
    const posArgs: string[] = [];
    for (let i = 0; i < args.length; i += 1) {
        const tok = args[i] ?? "";
        if (tok.length === 0) continue;
        if (tok === "--channel") {
            const next = args[++i];
            if (next === undefined || next.trim().length === 0) {
                throw new BridgeUsageError("--channel requires a channel name (e.g. body, stdout, json).");
            }
            explicitChannel = next.trim();
        } else if (tok.startsWith("--channel=")) {
            explicitChannel = tok.slice("--channel=".length).trim();
        } else if (tok === "--offset") {
            const next = args[++i];
            if (next === undefined || !/^\d+$/u.test(next)) throw new BridgeUsageError("--offset requires a non-negative integer.");
            offset = Number.parseInt(next, 10);
        } else if (tok.startsWith("--offset=")) {
            const rawOff = tok.slice("--offset=".length);
            if (!/^\d+$/u.test(rawOff)) throw new BridgeUsageError("--offset requires a non-negative integer.");
            offset = Number.parseInt(rawOff, 10);
        } else if (tok.startsWith("--")) {
            throw new BridgeUsageError(`Unknown read option '${tok}'. Expected --channel or --offset.`);
        } else {
            posArgs.push(tok);
        }
    }
    if (posArgs.length !== 1) {
        throw new BridgeUsageError("Usage: /read <uri|path|L/T/S> [--channel <name>] [--offset <n>]");
    }
    const trimmed = (posArgs[0] ?? "").trim();
    if (trimmed.length === 0) {
        throw new BridgeUsageError("Usage: /read <uri|path|L/T/S> [--channel <name>] [--offset <n>]");
    }
    const hashIdx = trimmed.indexOf("#");
    const base = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
    const fragment = hashIdx >= 0 ? trimmed.slice(hashIdx + 1).trim() : "";
    const fragmentChannel = fragment.length > 0 ? fragment : undefined;
    const target = LOG_COORD_RE.test(base)
        ? `log:///${base}`
        : URI_SCHEME_RE.test(base)
          ? base
          : `file:///${base.replace(/^\/+/u, "")}`;
    const channel = explicitChannel ?? fragmentChannel ?? (offset !== undefined ? "body" : undefined);
    return {
        actionName: "entry.read",
        target,
        ...(channel !== undefined ? { channel } : {}),
        ...(offset !== undefined ? { offset } : {}),
        params: {
            target,
            ...(channel !== undefined ? { channel } : {}),
            ...(offset !== undefined ? { offset } : {}),
        },
    };
};

export const formatEntryReadResultCompat = (result: unknown, requestedChannel?: string): string => {
    if (typeof kit.formatEntryReadResult === "function") {
        return (kit.formatEntryReadResult as (r: unknown, c?: string) => string)(result, requestedChannel);
    }
    if (!isRecord(result)) return typeof result === "string" ? result : "";
    if (isRecord(result.problem)) return formatProblemSummary(result.problem);
    const entry = isRecord(result.entry) ? result.entry : null;
    const channels = isRecord(entry?.channels) ? entry.channels : null;
    if (channels !== null) {
        const pick = (name: string): string | null => {
            const ch = channels[name];
            return isRecord(ch) && typeof ch.content === "string" ? ch.content : null;
        };
        if (requestedChannel !== undefined) {
            const exact = pick(requestedChannel);
            if (exact !== null) return exact;
        }
        const preferred = pick("body") ?? pick("stdout") ?? pick("json") ?? pick("stderr");
        if (preferred !== null) return preferred;
        for (const val of Object.values(channels)) {
            if (isRecord(val) && typeof val.content === "string") return val.content;
        }
    }
    return JSON.stringify(result, null, 2);
};

export interface ParsedEntryFindCommandCompat {
    readonly actionName: "entry.find" | "op.exec";
    readonly path: string;
    readonly pattern?: string;
    readonly limit?: number;
    readonly params: Record<string, unknown>;
}

export const parseFindCommandCompat = (args: readonly string[]): ParsedEntryFindCommandCompat => {
    if (typeof kit.parseFindCommand === "function") {
        return (kit.parseFindCommand as (a: readonly string[]) => ParsedEntryFindCommandCompat)(args);
    }
    let explicitPattern: string | undefined;
    let limit: number | undefined;
    const posArgs: string[] = [];
    for (let i = 0; i < args.length; i += 1) {
        const tok = args[i] ?? "";
        if (tok.length === 0) continue;
        if (tok === "--pattern") {
            const next = args[++i];
            if (next === undefined) throw new BridgeUsageError("--pattern requires a search pattern.");
            explicitPattern = next;
        } else if (tok.startsWith("--pattern=")) {
            explicitPattern = tok.slice("--pattern=".length);
        } else if (tok === "--limit") {
            const next = args[++i];
            if (next === undefined || !/^\d+$/u.test(next)) throw new BridgeUsageError("--limit requires an integer between 1 and 1000.");
            const parsed = Number.parseInt(next, 10);
            if (parsed < 1 || parsed > 1000) throw new BridgeUsageError("--limit must be between 1 and 1000.");
            limit = parsed;
        } else if (tok.startsWith("--limit=")) {
            const rawLim = tok.slice("--limit=".length);
            if (!/^\d+$/u.test(rawLim)) throw new BridgeUsageError("--limit requires an integer between 1 and 1000.");
            const parsed = Number.parseInt(rawLim, 10);
            if (parsed < 1 || parsed > 1000) throw new BridgeUsageError("--limit must be between 1 and 1000.");
            limit = parsed;
        } else if (tok.startsWith("--")) {
            throw new BridgeUsageError(`Unknown find option '${tok}'. Expected --pattern or --limit.`);
        } else {
            posArgs.push(tok);
        }
    }
    if (posArgs.length === 0 || posArgs.length > 2) {
        throw new BridgeUsageError("Usage: /find <uri-glob|path> [pattern] [--pattern <pat>] [--limit <n>]");
    }
    if (posArgs.length === 2 && explicitPattern !== undefined) {
        throw new BridgeUsageError("Specify a search pattern either positionally or via --pattern, not both.");
    }
    const rawPath = (posArgs[0] ?? "").trim();
    if (rawPath.length === 0) {
        throw new BridgeUsageError("Usage: /find <uri-glob|path> [pattern] [--pattern <pat>] [--limit <n>]");
    }
    const pattern = explicitPattern ?? posArgs[1];
    const schemeMatch = URI_SCHEME_RE.exec(rawPath);
    const scheme = schemeMatch !== null ? (schemeMatch[1] ?? "").toLowerCase() : null;
    if (scheme !== null && scheme !== "file") {
        return {
            actionName: "entry.find",
            path: rawPath,
            ...(pattern !== undefined && pattern.length > 0 ? { pattern } : {}),
            ...(limit !== undefined ? { limit } : {}),
            params: {
                path: rawPath,
                ...(pattern !== undefined && pattern.length > 0 ? { pattern } : {}),
                ...(limit !== undefined ? { limit } : {}),
            },
        };
    }
    const findArgs: Record<string, unknown> = {
        path: rawPath,
        ...(pattern !== undefined && pattern.length > 0 ? { pattern } : {}),
        ...(limit !== undefined ? { range: `1,${String(limit)}` } : {}),
    };
    return {
        actionName: "op.exec",
        path: rawPath,
        ...(pattern !== undefined && pattern.length > 0 ? { pattern } : {}),
        ...(limit !== undefined ? { limit } : {}),
        params: { text: `plurnk.find(${JSON.stringify(findArgs)})` },
    };
};

export const formatEntryFindResultCompat = (result: unknown): string => {
    if (typeof kit.formatEntryFindResult === "function") {
        return (kit.formatEntryFindResult as (r: unknown) => string)(result);
    }
    if (!isRecord(result)) return "find: none";
    if (isRecord(result.problem)) return formatProblemSummary(result.problem);
    if (Array.isArray(result.items)) {
        if (result.items.length === 0) return "find: none";
        const lines = result.items.map((item) => {
            if (!isRecord(item)) return String(item);
            const uri = typeof item.uri === "string" ? item.uri : "";
            const matchCount = typeof item.matchCount === "number" ? `matches=${String(item.matchCount)}` : "";
            const lineCount = typeof item.lines === "number" ? `lines=${String(item.lines)}` : "";
            const channels = Array.isArray(item.channels)
                ? item.channels.filter((c): c is string => typeof c === "string" && c.length > 0)
                : [];
            const channelTag = channels.length > 0 ? `#${channels.join(",#")}` : "";
            const aside = typeof item.aside === "string" && item.aside.length > 0 ? `— ${item.aside}` : "";
            return [uri, channelTag, matchCount, lineCount, aside].filter((p) => p.length > 0).join("  ");
        });
        if (result.truncated === true && typeof result.total === "number") {
            lines.push(`(showing ${String(result.items.length)} of ${String(result.total)})`);
        }
        return lines.join("\n");
    }
    if (Array.isArray(result.results)) {
        const first = result.results[0];
        if (!isRecord(first)) return "find: none";
        if (isRecord(first.problem)) return formatProblemSummary(first.problem);
        if (first.status === 204) return "find: none";
        const rawMatches = Array.isArray(first.results) ? first.results : [];
        if (rawMatches.length === 0) {
            return typeof first.body === "string" && first.body.trim().length > 0 ? first.body.trimEnd() : "find: none";
        }
        const lines: string[] = [];
        for (const entry of rawMatches) {
            if (Array.isArray(entry)) {
                const head = entry[0];
                if (isRecord(head) && typeof head.path === "string") {
                    const mc = typeof head.matchLocationCount === "number" ? `  matches=${String(head.matchLocationCount)}` : "";
                    const lc = typeof head.lines === "number" ? `  lines=${String(head.lines)}` : "";
                    lines.push(`${head.path}${mc}${lc}`);
                }
            } else if (isRecord(entry) && typeof entry.path === "string") {
                const loc = typeof entry.line === "number" ? `:${String(entry.line)}` : "";
                const snippet = typeof entry.text === "string" ? `  ${entry.text.trim()}` : "";
                lines.push(`${entry.path}${loc}${snippet}`);
            } else if (typeof entry === "string") {
                lines.push(entry);
            }
        }
        return lines.length > 0 ? lines.join("\n") : "find: none";
    }
    return "find: none";
};

const HTTP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u;
const SHELL_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const MCP_ENV_REF_RE = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/u;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/u;

export const parsePersonaScopesCompat = (raw: string, sub: string): readonly string[] | "none" => {
    if (typeof kit.parsePersonaScopesInput === "function") {
        return (kit.parsePersonaScopesInput as (r: string, s: string) => readonly string[] | "none")(raw, sub);
    }
    const trimmed = raw.trim();
    if (trimmed === "none") {
        if (sub !== "replace") throw new BridgeUsageError("--scopes none is only valid on `personas replace`.");
        return "none";
    }
    if (trimmed.length === 0 || trimmed === "[]") return [];
    let rawTokens: string[];
    if (trimmed.startsWith("[")) {
        let parsed: unknown;
        try {
            parsed = JSON.parse(trimmed);
        } catch (err) {
            throw new BridgeUsageError(`Invalid --scopes JSON array: ${err instanceof Error ? err.message : String(err)}`);
        }
        if (!Array.isArray(parsed) || !parsed.every((item): item is string => typeof item === "string")) {
            throw new BridgeUsageError("--scopes JSON value must be an array of capability token strings.");
        }
        rawTokens = parsed.map((s) => s.trim()).filter((s) => s.length > 0);
    } else {
        rawTokens = trimmed.split(",").map((s) => s.trim()).filter((s) => s.length > 0);
    }
    if (rawTokens.length === 0) return [];
    const normalized = normalizeSessionCapabilityScope(rawTokens);
    if (!normalized.ok) {
        throw new BridgeUsageError(`Invalid --scopes capability token(s): ${normalized.malformedScopes.join(", ")}.`);
    }
    return normalized.scope === null ? ["acp"] : [...normalized.scope];
};

export const parseFamilyCommandCompat = (
    family: string,
    args: readonly string[],
): ClientKit.ParsedFamilyCommand => {
    if (kit.MCP_ADD_FLAGS !== undefined) {
        return ClientKit.parseFamilyCommand(family, args);
    }
    if (family !== "mcp" && family !== "personas") {
        return ClientKit.parseFamilyCommand(family, args);
    }
    let scopePrefix: "service" | "workspace" = "workspace";
    const filteredArgs: string[] = [];
    for (let i = 0; i < args.length; i += 1) {
        const tok = args[i] ?? "";
        if (tok === "--scope" && args[i + 1] !== undefined) {
            scopePrefix = args[i + 1] === "service" ? "service" : "workspace";
            i += 1;
            continue;
        }
        if (tok.startsWith("--scope=")) {
            scopePrefix = tok.slice("--scope=".length) === "service" ? "service" : "workspace";
            continue;
        }
        filteredArgs.push(tok);
    }
    const headArg = filteredArgs[0];
    const isListOpt = headArg !== undefined && /^--(query|state|origin|offset|limit)(?:=|$)/u.test(headArg);
    const sub = isListOpt ? "list" : (headArg !== undefined && headArg.length > 0 ? headArg : "list");
    const rest = isListOpt ? filteredArgs : filteredArgs.slice(1);

    if (family === "personas") {
        if (sub !== "add" && sub !== "replace") {
            if (rest.some((tok) => /^--(scopes|visibility|output-schema)(?:=|$)/u.test(tok))) {
                throw new BridgeUsageError(
                    "`--scopes`, `--visibility`, and `--output-schema` are only supported on `personas add` and `personas replace`.",
                );
            }
            return ClientKit.parseFamilyCommand(family, args);
        }
        let rawScopes: string | undefined;
        let rawVisibility: string | undefined;
        const baseRest: string[] = [];
        const takeOpt = (flag: string, next: string | undefined): string => {
            if (next === undefined) throw new BridgeUsageError(`${flag} requires a value.`);
            return next;
        };
        for (let i = 0; i < rest.length; i += 1) {
            const tok = rest[i] ?? "";
            if (tok === "--scopes") rawScopes = takeOpt(tok, rest[++i]);
            else if (tok.startsWith("--scopes=")) rawScopes = tok.slice("--scopes=".length);
            else if (tok === "--visibility") rawVisibility = takeOpt(tok, rest[++i]);
            else if (tok.startsWith("--visibility=")) rawVisibility = tok.slice("--visibility=".length);
            else if (tok.startsWith("--") && !/^--(source|model|effort|description|body)(?:=|$)/u.test(tok)) {
                throw new BridgeUsageError(`Unknown personas ${sub} option '${tok}'.`);
            } else {
                baseRest.push(tok);
            }
        }
        const parsedScopes = rawScopes !== undefined ? parsePersonaScopesCompat(rawScopes, sub) : undefined;
        let parsedVisibility: SessionVisibility | undefined;
        if (rawVisibility !== undefined) {
            const trimmedVis = rawVisibility.trim();
            if (trimmedVis === "none") {
                if (sub !== "replace") throw new BridgeUsageError("--visibility none is only valid on `personas replace`.");
            } else if (isSessionVisibility(trimmedVis)) {
                parsedVisibility = trimmedVis;
            } else {
                throw new BridgeUsageError(`Invalid --visibility '${rawVisibility}'; expected 'workspace' or 'actor'.`);
            }
        }
        const base = ClientKit.parseFamilyCommand("personas", [
            ...(scopePrefix === "service" ? ["--scope", "service"] : []),
            sub,
            ...baseRest,
        ]);
        return {
            ...base,
            rest,
            params: {
                ...base.params,
                ...(parsedScopes !== undefined && parsedScopes !== "none" ? { scopes: parsedScopes } : {}),
                ...(parsedVisibility !== undefined ? { visibility: parsedVisibility } : {}),
            },
        };
    }

    // family === "mcp"
    if (sub !== "add" && sub !== "replace") {
        return ClientKit.parseFamilyCommand(family, args);
    }

    let urlFlag: string | undefined;
    let commandFlag: string | undefined;
    let cwdFlag: string | undefined;
    let authModeFlag: string | undefined;
    let bearerFlag: string | undefined;
    let apiKeyFlag: string | undefined;
    let apiKeyHeaderFlag: string | undefined;
    let oauthFlag = false;
    let wagFlag = false;
    let issuerFlag: string | undefined;
    let oauthScopeFlag: string | undefined;
    let clientIdFlag: string | undefined;
    let clientSecretFlag: string | undefined;
    let clientMetadataUrlFlag: string | undefined;
    let redirectUrlFlag: string | undefined;
    let audienceFlag: string | undefined;
    let rawSkillsFlag: string | undefined;
    let noSkillsFlag = false;
    const argFlags: string[] = [];
    const envObj: Record<string, string> = {};
    const headersObj: Record<string, string> = {};
    const secretsObj: Record<string, string> = {};
    const secretNames: string[] = [];
    const skillFlags: string[] = [];
    const posArgs: string[] = [];

    const takeOpt = (flag: string, next: string | undefined): string => {
        if (next === undefined) throw new BridgeUsageError(`${flag} requires a value.`);
        return next;
    };
    const parseHeader = (raw: string): readonly [string, string] => {
        let sepIdx = -1;
        let sepChar = "";
        for (let i = 0; i < raw.length; i += 1) {
            if (raw[i] === ":" || raw[i] === "=") {
                sepIdx = i;
                sepChar = raw[i]!;
                break;
            }
        }
        if (sepIdx <= 0) throw new BridgeUsageError(`Invalid --header '${raw}'; expected 'Header-Name: value' or 'Header-Name=value'.`);
        const name = raw.slice(0, sepIdx).trim();
        const rawVal = raw.slice(sepIdx + 1);
        const value = sepChar === ":" ? rawVal.replace(/^[ \t]+/u, "") : rawVal;
        if (!HTTP_HEADER_NAME_RE.test(name)) throw new BridgeUsageError(`'${name}' is not a valid HTTP header name.`);
        return [name, value];
    };
    const parseSecret = (raw: string): readonly [string, string] => {
        const eq = raw.indexOf("=");
        if (eq <= 0) throw new BridgeUsageError(`Invalid --secret '${raw}'; expected 'KEY=VALUE'.`);
        const key = raw.slice(0, eq).trim();
        const value = raw.slice(eq + 1);
        if (!SHELL_VAR_NAME_RE.test(key)) throw new BridgeUsageError(`'${key}' is not a valid secret variable name.`);
        if (key.toUpperCase().startsWith("PLURNK_")) throw new BridgeUsageError(`Secret variable '${key}' cannot use the reserved prefix.`);
        if (value.length === 0) throw new BridgeUsageError(`Secret '${key}' requires a non-empty value.`);
        return [key, value];
    };

    for (let i = 0; i < rest.length; i += 1) {
        const tok = rest[i] ?? "";
        if (tok === "--url") urlFlag = takeOpt(tok, rest[++i]);
        else if (tok.startsWith("--url=")) urlFlag = tok.slice("--url=".length);
        else if (tok === "--command") commandFlag = takeOpt(tok, rest[++i]);
        else if (tok.startsWith("--command=")) commandFlag = tok.slice("--command=".length);
        else if (tok === "--cwd") cwdFlag = takeOpt(tok, rest[++i]);
        else if (tok.startsWith("--cwd=")) cwdFlag = tok.slice("--cwd=".length);
        else if (tok === "--arg") argFlags.push(takeOpt(tok, rest[++i]));
        else if (tok.startsWith("--arg=")) argFlags.push(tok.slice("--arg=".length));
        else if (tok === "--env") {
            const pair = takeOpt(tok, rest[++i]);
            const eq = pair.indexOf("=");
            if (eq > 0) envObj[pair.slice(0, eq)] = pair.slice(eq + 1);
        } else if (tok.startsWith("--env=")) {
            const pair = tok.slice("--env=".length);
            const eq = pair.indexOf("=");
            if (eq > 0) envObj[pair.slice(0, eq)] = pair.slice(eq + 1);
        } else if (tok === "--header" || tok === "-H") {
            const [n, v] = parseHeader(takeOpt(tok, rest[++i]));
            headersObj[n] = v;
        } else if (tok.startsWith("--header=")) {
            const [n, v] = parseHeader(tok.slice("--header=".length));
            headersObj[n] = v;
        } else if (tok === "--secret") {
            const [k, v] = parseSecret(takeOpt(tok, rest[++i]));
            secretsObj[k] = v;
            if (!secretNames.includes(k)) secretNames.push(k);
        } else if (tok.startsWith("--secret=")) {
            const [k, v] = parseSecret(tok.slice("--secret=".length));
            secretsObj[k] = v;
            if (!secretNames.includes(k)) secretNames.push(k);
        } else if (tok === "--auth") authModeFlag = takeOpt(tok, rest[++i]).toLowerCase();
        else if (tok.startsWith("--auth=")) authModeFlag = tok.slice("--auth=".length).toLowerCase();
        else if (tok === "--bearer") bearerFlag = takeOpt(tok, rest[++i]);
        else if (tok.startsWith("--bearer=")) bearerFlag = tok.slice("--bearer=".length);
        else if (tok === "--api-key") apiKeyFlag = takeOpt(tok, rest[++i]);
        else if (tok.startsWith("--api-key=")) apiKeyFlag = tok.slice("--api-key=".length);
        else if (tok === "--api-key-header") apiKeyHeaderFlag = takeOpt(tok, rest[++i]);
        else if (tok.startsWith("--api-key-header=")) apiKeyHeaderFlag = tok.slice("--api-key-header=".length);
        else if (tok === "--oauth") oauthFlag = true;
        else if (tok === "--wag") wagFlag = true;
        else if (tok === "--issuer") issuerFlag = takeOpt(tok, rest[++i]);
        else if (tok.startsWith("--issuer=")) issuerFlag = tok.slice("--issuer=".length);
        else if (tok === "--oauth-scope") oauthScopeFlag = takeOpt(tok, rest[++i]);
        else if (tok.startsWith("--oauth-scope=")) oauthScopeFlag = tok.slice("--oauth-scope=".length);
        else if (tok === "--client-id") clientIdFlag = takeOpt(tok, rest[++i]);
        else if (tok.startsWith("--client-id=")) clientIdFlag = tok.slice("--client-id=".length);
        else if (tok === "--client-secret") clientSecretFlag = takeOpt(tok, rest[++i]);
        else if (tok.startsWith("--client-secret=")) clientSecretFlag = tok.slice("--client-secret=".length);
        else if (tok === "--client-metadata-url") clientMetadataUrlFlag = takeOpt(tok, rest[++i]);
        else if (tok.startsWith("--client-metadata-url=")) clientMetadataUrlFlag = tok.slice("--client-metadata-url=".length);
        else if (tok === "--redirect-url") redirectUrlFlag = takeOpt(tok, rest[++i]);
        else if (tok.startsWith("--redirect-url=")) redirectUrlFlag = tok.slice("--redirect-url=".length);
        else if (tok === "--audience") audienceFlag = takeOpt(tok, rest[++i]);
        else if (tok.startsWith("--audience=")) audienceFlag = tok.slice("--audience=".length);
        else if (tok === "--skill") skillFlags.push(takeOpt(tok, rest[++i]));
        else if (tok.startsWith("--skill=")) skillFlags.push(tok.slice("--skill=".length));
        else if (tok === "--skills") rawSkillsFlag = takeOpt(tok, rest[++i]);
        else if (tok.startsWith("--skills=")) rawSkillsFlag = tok.slice("--skills=".length);
        else if (tok === "--no-skills") noSkillsFlag = true;
        else if (tok.startsWith("--")) throw new BridgeUsageError(`Unknown mcp ${sub} option '${tok}'.`);
        else posArgs.push(tok);
    }

    const parseSkills = (): readonly string[] | Readonly<Record<string, { readonly sha256?: string }>> | undefined => {
        if (noSkillsFlag) {
            if (skillFlags.length > 0 || rawSkillsFlag !== undefined) {
                throw new BridgeUsageError("Cannot combine --no-skills with --skill or --skills.");
            }
            return [];
        }
        const tokens = [...skillFlags];
        if (rawSkillsFlag !== undefined) {
            const trimmed = rawSkillsFlag.trim();
            if (trimmed === "" || trimmed === "[]") return [];
            if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
                const parsed: unknown = JSON.parse(trimmed);
                if (Array.isArray(parsed)) return parsed.map(String);
                if (isRecord(parsed)) return parsed as Record<string, { readonly sha256?: string }>;
            }
            tokens.push(...trimmed.split(",").map((s) => s.trim()).filter((s) => s.length > 0));
        }
        if (tokens.length === 0) return undefined;
        let hasDigest = false;
        const entries: Array<readonly [string, string | undefined]> = [];
        for (const raw of tokens) {
            const atIdx = raw.indexOf("@");
            const name = atIdx >= 0 ? raw.slice(0, atIdx) : raw;
            const digest = atIdx >= 0 ? raw.slice(atIdx + 1) : undefined;
            if (!SKILL_NAME.test(name)) throw new BridgeUsageError(`Invalid --skill name '${name}'.`);
            if (digest !== undefined) {
                if (!SHA256_HEX_RE.test(digest)) throw new BridgeUsageError(`Invalid sha256 digest '${digest}' for skill '${name}'.`);
                hasDigest = true;
            }
            entries.push([name, digest]);
        }
        if (!hasDigest) return entries.map(([n]) => n);
        return Object.fromEntries(entries.map(([n, d]) => [n, d !== undefined ? { sha256: d } : {}]));
    };

    const alias = posArgs[0] ?? "";
    const target = urlFlag ?? commandFlag ?? posArgs[1] ?? "";
    const isHttp = urlFlag !== undefined || /^https?:\/\//iu.test(target);
    const plurnkSkills = parseSkills();

    if (isHttp) {
        const effectiveAuth = authModeFlag
            ?? (bearerFlag !== undefined
                ? "bearer"
                : apiKeyFlag !== undefined
                  ? "api-key"
                  : oauthFlag
                    ? "oauth"
                    : wagFlag
                      ? "wag"
                      : clientIdFlag !== undefined && clientSecretFlag !== undefined
                        ? "client-credentials"
                        : "none");
        if (!MCP_HTTP_AUTH_MODES.includes(effectiveAuth)) {
            throw new BridgeUsageError(`Invalid --auth '${effectiveAuth}'; expected none, bearer, api-key, oauth, wag, or client-credentials.`);
        }
        const toEnvRef = (rawVal: string, fallbackVar: string): string => {
            const trimmed = rawVal.trim();
            if (MCP_ENV_REF_RE.test(trimmed)) return trimmed;
            secretsObj[fallbackVar] = trimmed;
            if (!secretNames.includes(fallbackVar)) secretNames.push(fallbackVar);
            return `\${${fallbackVar}}`;
        };
        let authorization: Record<string, unknown> | undefined;
        if (effectiveAuth === "bearer") {
            const tokenRef = bearerFlag !== undefined && bearerFlag.trim().length > 0
                ? toEnvRef(bearerFlag, "MCP_BEARER_TOKEN")
                : secretNames.length === 1
                  ? `\${${secretNames[0] ?? ""}}`
                  : "";
            if (tokenRef.length === 0) throw new BridgeUsageError("Bearer authentication requires `--bearer <token|${ENV_VAR}>`.");
            authorization = { type: "bearer", token: tokenRef };
        } else if (effectiveAuth === "api-key") {
            const headerName = (apiKeyHeaderFlag ?? "X-API-Key").trim();
            if (!HTTP_HEADER_NAME_RE.test(headerName)) throw new BridgeUsageError(`'${headerName}' is not a valid HTTP header name.`);
            if (headerName.toLowerCase() === "authorization") throw new BridgeUsageError("Use `--bearer` instead of `--api-key-header Authorization`.");
            const keyRef = apiKeyFlag !== undefined && apiKeyFlag.trim().length > 0
                ? toEnvRef(apiKeyFlag, "MCP_API_KEY")
                : secretNames.length === 1
                  ? `\${${secretNames[0] ?? ""}}`
                  : "";
            if (keyRef.length === 0) throw new BridgeUsageError("API-key authentication requires `--api-key <key|${ENV_VAR}>`.");
            headersObj[headerName] = keyRef;
        } else if (effectiveAuth === "oauth") {
            const oauthObj: Record<string, unknown> = { type: "oauth" };
            if (redirectUrlFlag?.trim()) oauthObj.redirectUrl = redirectUrlFlag.trim();
            if (clientMetadataUrlFlag?.trim()) oauthObj.clientMetadataUrl = clientMetadataUrlFlag.trim();
            if (clientIdFlag?.trim()) {
                if (!clientSecretFlag?.trim()) throw new BridgeUsageError("OAuth `--client-id` requires `--client-secret`.");
                oauthObj.clientId = clientIdFlag.trim();
                oauthObj.clientSecret = toEnvRef(clientSecretFlag, "MCP_OAUTH_CLIENT_SECRET");
            }
            if (oauthScopeFlag?.trim()) oauthObj.scope = oauthScopeFlag.trim();
            if (issuerFlag?.trim()) oauthObj.issuer = issuerFlag.trim();
            authorization = oauthObj;
        } else if (effectiveAuth === "wag") {
            authorization = {
                type: "wag",
                ...(oauthScopeFlag?.trim() ? { scope: oauthScopeFlag.trim() } : {}),
                ...(issuerFlag?.trim() ? { issuer: issuerFlag.trim() } : {}),
                ...(audienceFlag?.trim() ? { audience: audienceFlag.trim() } : {}),
            };
        } else if (effectiveAuth === "client-credentials") {
            if (!clientIdFlag?.trim() || !clientSecretFlag?.trim()) {
                throw new BridgeUsageError("`--auth client-credentials` requires both `--client-id` and `--client-secret`.");
            }
            authorization = {
                type: "client-credentials",
                clientId: clientIdFlag.trim(),
                clientSecret: toEnvRef(clientSecretFlag, "MCP_CLIENT_SECRET"),
                ...(oauthScopeFlag?.trim() ? { scope: oauthScopeFlag.trim() } : {}),
                ...(issuerFlag?.trim() ? { issuer: issuerFlag.trim() } : {}),
            };
        }
        return {
            scopePrefix,
            sub,
            rest,
            actionName: `${scopePrefix}.mcp.${sub}`,
            params: {
                alias,
                type: "streamable-http",
                url: target,
                ...(Object.keys(headersObj).length > 0 ? { headers: headersObj } : {}),
                ...(authorization !== undefined ? { authorization } : {}),
                ...(plurnkSkills !== undefined ? { plurnkSkills } : {}),
                ...(Object.keys(secretsObj).length > 0 ? { secrets: secretsObj } : {}),
            },
        };
    }

    if (
        Object.keys(headersObj).length > 0
        || authModeFlag !== undefined
        || bearerFlag !== undefined
        || apiKeyFlag !== undefined
        || oauthFlag
        || wagFlag
    ) {
        throw new BridgeUsageError(
            "HTTP headers and authentication flags require an `http(s)://` Streamable HTTP MCP server URL.",
        );
    }
    const extraArgs = argFlags.length > 0 ? argFlags : posArgs.slice(2);
    return {
        scopePrefix,
        sub,
        rest,
        actionName: `${scopePrefix}.mcp.${sub}`,
        params: {
            alias,
            type: "stdio",
            command: target,
            ...(extraArgs.length > 0 ? { args: extraArgs } : {}),
            ...(Object.keys(envObj).length > 0 ? { env: envObj } : {}),
            ...(cwdFlag?.trim() ? { cwd: cwdFlag.trim() } : {}),
            ...(plurnkSkills !== undefined ? { plurnkSkills } : {}),
            ...(Object.keys(secretsObj).length > 0 ? { secrets: secretsObj } : {}),
        },
    };
};

export interface ExtendedCompletionSnapshot extends ClientKit.InteractiveCompletionSnapshot {
    readonly mcpTools?: Readonly<Record<string, readonly string[]>>;
    readonly actorIds?: readonly string[];
}

export const completeInteractiveCommandCompat = (
    line: string,
    snapshot: ExtendedCompletionSnapshot = {},
): ClientKit.InteractiveCompletionResult => {
    if (kit.MCP_ADD_FLAGS !== undefined) {
        return ClientKit.completeInteractiveCommand(line, snapshot);
    }
    if (line.trimStart().startsWith(": ")) {
        return { suggestions: [], prefix: line };
    }
    const filterPref = (
        candidates: readonly string[],
        frag: string,
        describe: (v: string) => string,
        trailingSpace: (v: string) => boolean = () => false,
    ): ClientKit.InteractiveCompletionResult => {
        const lower = frag.toLowerCase();
        const hits = candidates.filter((c) => c.toLowerCase().startsWith(lower));
        return {
            suggestions: hits.map((value) => ({ value, description: describe(value), trailingSpace: trailingSpace(value) })),
            prefix: frag,
        };
    };

    const rootMatch = /^\/([-\w:]*)$/u.exec(line);
    if (rootMatch !== null) {
        const typed = rootMatch[1]!.toLowerCase();
        const base = ClientKit.completeInteractiveCommand(line, snapshot);
        const existing = new Set(base.suggestions.map((s) => s.value));
        const added = [VERSION_COMMAND_SPEC, ...EXTRA_INTERACTIVE_COMMANDS]
            .filter((c) => c.name.startsWith(typed) && !existing.has(`/${c.name}`))
            .map((c) => ({
                value: `/${c.name}`,
                description: c.summary,
                trailingSpace: c.usage !== `/${c.name}`,
            }));
        const merged = [...base.suggestions, ...added].toSorted(
            (a, b) => (a.value === `/${typed}` ? 0 : 1) - (b.value === `/${typed}` ? 0 : 1),
        );
        return { suggestions: merged, prefix: line };
    }

    const helpMatch = /^\/help\s+(\w*)$/u.exec(line);
    if (helpMatch !== null) {
        const summaryByName = new Map(INTERACTIVE_COMMANDS_COMPAT.map((c) => [c.name, c.summary]));
        return filterPref([...summaryByName.keys()], helpMatch[1]!, (v) => summaryByName.get(v) ?? "command");
    }

    // /actors, /config, /read, /find
    const actorsPolicyMatch = /^\/actors\s+policy\s+([-\w]*)$/u.exec(line);
    if (actorsPolicyMatch !== null) {
        return filterPref(["open", "closed", "default"], actorsPolicyMatch[1]!, () => "actor admission policy");
    }
    const actorsSetFlagMatch = /^\/actors\s+set\s+\S+(?:\s+.*)?\s+(--[-\w]*)$/u.exec(line);
    if (actorsSetFlagMatch !== null) {
        const flags = ["--handle", "--name", "--email", "--photo", "--role", "--tz", "--locale", "--title", "--active", "--inactive", "--json", "--replace"];
        return filterPref(flags, actorsSetFlagMatch[1]!, () => "actors set option", (v) => v !== "--active" && v !== "--inactive" && v !== "--replace");
    }
    const actorsSubMatch = /^\/actors\s+([-\w]*)$/u.exec(line);
    if (actorsSubMatch !== null) {
        return filterPref(["list", "set", "remove", "policy"], actorsSubMatch[1]!, () => "actors subcommand", (v) => v !== "list");
    }
    const configScopeMatch = /^\/config\s+(?:.*\s+)?--scope(?:\s+|=)(\w*)$/u.exec(line);
    if (configScopeMatch !== null) {
        return filterPref(["session", "workspace", "service"], configScopeMatch[1]!, (v) => `${v}-tier configuration`, () => true);
    }
    const configSetFlagMatch = /^\/config\s+(?:--scope(?:=|\s+)(?:session|workspace|service)\s+)?set\s+(--[-\w]*)$/u.exec(line);
    if (configSetFlagMatch !== null) {
        return filterPref(["--secret"], configSetFlagMatch[1]!, () => "encrypt value in secret store", () => true);
    }
    const configSubMatch = /^\/config\s+(?:--scope(?:=|\s+)(?:session|workspace|service)\s+)?([-\w]*)$/u.exec(line);
    if (configSubMatch !== null) {
        return filterPref(["list", "get", "set", "unset", "--scope", "--secret", "--all"], configSubMatch[1]!, () => "config option", (v) => v !== "list" && v !== "--all");
    }
    const readFlagMatch = /^\/read\s+\S+(?:\s+.*)?\s+(--[-\w]*)$/u.exec(line);
    if (readFlagMatch !== null) {
        return filterPref(["--channel", "--offset"], readFlagMatch[1]!, () => "read option", () => true);
    }
    const readTargetMatch = /^\/read\s+([a-zA-Z0-9+.:/-]*)$/u.exec(line);
    if (readTargetMatch !== null && !readTargetMatch[1]!.includes("://")) {
        return filterPref(WORKSPACE_URI_SCHEMES, readTargetMatch[1]!, () => "workspace URI scheme");
    }
    const findFlagMatch = /^\/find\s+\S+(?:\s+.*)?\s+(--[-\w]*)$/u.exec(line);
    if (findFlagMatch !== null) {
        return filterPref(["--pattern", "--limit"], findFlagMatch[1]!, () => "find option", () => true);
    }
    const findTargetMatch = /^\/find\s+([a-zA-Z0-9+.:/-]*)$/u.exec(line);
    if (findTargetMatch !== null && !findTargetMatch[1]!.includes("://")) {
        return filterPref(WORKSPACE_URI_SCHEMES, findTargetMatch[1]!, () => "workspace URI scheme");
    }

    // /mcp add|replace HTTP flags & /personas add|replace --visibility
    const mcpAuthMatch = /^\/mcp\s+(?:--scope(?:=|\s+)(?:workspace|service)\s+)?(?:add|replace)\s+\S+(?:\s+.*)?\s+--auth(?:\s+|=)([-\w]*)$/u.exec(line);
    if (mcpAuthMatch !== null) {
        return filterPref(MCP_HTTP_AUTH_MODES, mcpAuthMatch[1]!, () => "MCP HTTP auth mode", () => true);
    }
    const mcpAddFlagMatch = /^\/mcp\s+(?:--scope(?:=|\s+)(?:workspace|service)\s+)?(?:add|replace)\s+\S+(?:\s+.*)?\s+(--[-\w]*)$/u.exec(line);
    if (mcpAddFlagMatch !== null) {
        const descByFlag = new Map(MCP_MUTATE_FLAGS.map((f) => [f.value, f.description]));
        return filterPref(
            MCP_MUTATE_FLAGS.map((f) => f.value),
            mcpAddFlagMatch[1]!,
            (v) => descByFlag.get(v) ?? "mcp option",
            (v) => v !== "--oauth" && v !== "--wag" && v !== "--no-skills",
        );
    }
    const personaVisMatch = /^\/personas\s+(?:--scope(?:=|\s+)(?:workspace|service)\s+)?(?:add|replace)\s+\S+(?:\s+.*)?\s+--visibility(?:\s+|=)([-\w]*)$/u.exec(line);
    if (personaVisMatch !== null) {
        return filterPref(SESSION_VISIBILITIES, personaVisMatch[1]!, () => "persona session visibility", () => true);
    }

    // Direct [await ]<server>.<tool> completion
    const awaitServerMatch = /^(await\s+)([a-z0-9_-]*)$/u.exec(line);
    if (awaitServerMatch !== null) {
        const lead = awaitServerMatch[1]!;
        const typed = awaitServerMatch[2]!;
        const servers = [
            "plurnk",
            ...new Set([
                ...Object.keys(snapshot.mcpTools ?? {}),
                ...(snapshot.familyAliases?.mcp ?? []),
            ].filter((s) => s !== "plurnk")),
        ];
        return filterPref(servers.map((s) => `${lead}${s}.`), `${lead}${typed}`, () => "MCP server expression");
    }

    const dslMatch = /^((?:await\s+)?([a-z][a-z0-9_-]*)\.)([A-Za-z0-9_$-]*)$/u.exec(line);
    if (dslMatch !== null) {
        const opPrefix = dslMatch[1]!;
        const serverAlias = dslMatch[2]!;
        const typed = dslMatch[3]!;
        if (serverAlias === "plurnk") {
            return filterPref(
                BUILTIN_VM_TOOLS.map((tool) => `${opPrefix}${tool}`),
                `${opPrefix}${typed}`,
                () => "Plurnk VM expression",
            );
        }
        const serverTools = snapshot.mcpTools?.[serverAlias];
        if (serverTools !== undefined && serverTools.length > 0) {
            return filterPref(
                serverTools.map((tool) => `${opPrefix}${tool}`),
                `${opPrefix}${typed}`,
                () => `${serverAlias} MCP tool`,
            );
        }
    }

    return ClientKit.completeInteractiveCommand(line, snapshot);
};

export interface ShellTurnOutcomeCompat {
    readonly status?: number;
    readonly exitCode?: number;
    readonly stdout?: string;
    readonly stderr?: string;
    readonly content?: string;
}

export const formatShellTurnPromptCompat = (
    command: string,
    outcome: ShellTurnOutcomeCompat = {},
): string => {
    if (typeof kit.formatShellTurnPrompt === "function") {
        return (
            kit.formatShellTurnPrompt as (
                cmd: string,
                out?: ShellTurnOutcomeCompat,
            ) => string
        )(command, outcome);
    }
    const cleanCommand = command.trim();
    const exitCode =
        typeof outcome.exitCode === "number" && Number.isFinite(outcome.exitCode)
            ? outcome.exitCode
            : typeof outcome.status === "number" && outcome.status >= 400
              ? outcome.status
              : 0;
    const rawOutput =
        typeof outcome.content === "string" && outcome.content.length > 0
            ? outcome.content
            : [outcome.stdout ?? "", outcome.stderr ?? ""]
                  .filter((part) => part.length > 0)
                  .join("\n");
    const trimmedOutput = rawOutput.replace(/\r?\n$/u, "");
    const header = `$ ${cleanCommand} (exit ${String(exitCode)})`;
    if (trimmedOutput.length === 0) {
        return `${header}\n(no output)`;
    }
    let fenceLen = 3;
    for (const match of trimmedOutput.matchAll(/`+/gu)) {
        if (match[0].length >= fenceLen) {
            fenceLen = match[0].length + 1;
        }
    }
    const fence = "`".repeat(fenceLen);
    return `${header}\n${fence}\n${trimmedOutput}\n${fence}`;
};
