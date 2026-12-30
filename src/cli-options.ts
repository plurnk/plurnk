// CLI option catalog, USAGE authority, and cascading environment option assembly
// ({§cli-invocation}, {§cli-workspaces-and-sessions}, {§cli-model-selection}, {§cli-color-policy}).

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ParseArgsConfig } from "node:util";
import type { CliCommonOptions } from "./cli-connection.ts";
import { ClientCliError } from "./cli-errors.ts";
import { isThemeMode } from "./color.ts";
import Credential from "./credential.ts";
import { assembleClientEnv, type CascadeFileSpec } from "./envdefaults.ts";

export type ClientOutputFormat = "text" | "json" | "stream-json";

export const CLIENT_OPTIONS = {
    help: { type: "boolean", short: "h" },
    version: { type: "boolean", short: "v" },
    prompt: { type: "string", short: "p" },
    json: { type: "boolean" },
    "output-format": { type: "string" },
    workspace: { type: "string" },
    session: { type: "string" },
    "term-session": { type: "string" },
    model: { type: "string" },
    effort: { type: "string" },
    persona: { type: "string" },
    scopes: { type: "string" },
    "system-prompt": { type: "string" },
    "output-schema": { type: "string" },
    env: { type: "string", multiple: true },
    "env-inherit": { type: "string" },
    "env-exclude": { type: "string" },
    autostart: { type: "string" },
    "daemon-timeout-ms": { type: "string" },
    "oauth-timeout-ms": { type: "string" },
    "cancel-grace-ms": { type: "string" },
    "service-bin": { type: "string" },
    "project-root": { type: "string" },
    yolo: { type: "boolean" },
    auto: { type: "boolean" },
    bell: { type: "boolean" },
    notify: { type: "boolean" },
    "env-file": { type: "string", multiple: true },
    "env-file-if-exists": { type: "string", multiple: true },
    "max-turns": { type: "string" },
    "timeout-ms": { type: "string" },
    "files-items": { type: "string" },
    "preview-lines": { type: "string" },
    "history-entries": { type: "string" },
    "mermaid-timeout-ms": { type: "string" },
    color: { type: "string" },
    theme: { type: "string" },
    "max-commands": { type: "string" },
    share: { type: "string" },
    "no-git": { type: "boolean" },
    loop: { type: "string" },
    turn: { type: "string" },
    since: { type: "string" },
    limit: { type: "string" },
    provider: { type: "string" },
    all: { type: "boolean" },
    offset: { type: "string" },
    width: { type: "string" },
    "delete-files": { type: "boolean" },
    "keep-files": { type: "boolean" },
    app: { type: "boolean" },
    "app-id": { type: "string" },
    "print-url": { type: "boolean" },
    format: { type: "string" },
    days: { type: "string" },
    tz: { type: "string" },
    scope: { type: "string" },
    secret: { type: "boolean" },
    channel: { type: "string" },
    pattern: { type: "string" },
    sort: { type: "string" },
    "min-cost": { type: "string" },
    "max-cost": { type: "string" },
    archived: { type: "boolean" },
    "no-project-root": { type: "boolean" },
    "loop-seq": { type: "string" },
    "last-loops": { type: "string" },
} as const satisfies NonNullable<ParseArgsConfig["options"]>;

export const USAGE = `usage: plurnk [-p <text>] [--json|--output-format <text|json|stream-json>] [--workspace <name>] [--session <name>] [--model <selector>] [--effort <level>] [prompt...]
       <piped stdin> | plurnk [options] [prompt...]
       plurnk daemon [start|stop|restart|reload|status|backup|config|...]
       plurnk acp [options]
       plurnk web [--app] [--print-url] [--workspace <name>] [--session <name>] [--json]
       plurnk share [<dest>] [--format sqlite|digest-tar|digest|atif] [--workspace <name>] [--session <name>] [--json]
       plurnk version [--json]
       plurnk update [--json]
       plurnk storage [status|reclaim] [--workspace <name>] [--json]
       plurnk usage [--days <n>] [--workspace <name>] [--tz <iana>] [--json]
       plurnk models [search...] [--provider <name>] [--sort <order>] [--min-cost <usd>] [--max-cost <usd>] [--all] [--offset <n>] [--limit <n>] [--json]
       plurnk workspace [list [--archived]|create <name> [--project-root <p>|--no-project-root]|sessions [<name>] [--archived]|rename <name> <newname>|archive [<name>]|unarchive <name>|delete <name> [--delete-files|--keep-files]] [--json]
       plurnk session [list [--archived [include|only]]|new|resume <id>|fork <id>|title [<id>] <title>|rewind [<id>] <cursor>|archive [<id>]|unarchive <id>|delete <id>|loops|loop [<n>]] [--workspace <name>] [--json]
       plurnk loops [--workspace <name>] [--session <name>] [--json]
       plurnk loop [<n>] [--workspace <name>] [--session <name>] [--json]
       plurnk config [<id> [<value>]] [--workspace <name>] [--session <name>] [--json]
       plurnk config [--scope session|workspace|service] [list|get|set|unset] [--secret] [--all] [<KEY>[=<VALUE>]] [<VALUE>] [--json]
       plurnk log read --workspace <name> [--session <name>]
                       [--loop <id>] [--loop-seq <n>] [--last-loops <n>] [--turn <id>] [--since <id>] [--limit <n>] [--json]
       plurnk read <uri|path|L/T/S> [--channel <name>] [--offset <n>] [--workspace <name>] [--session <name>] [--json]
       plurnk find <uri-glob|path> [pattern] [--pattern <pat>] [--limit <n>] [--workspace <name>] [--session <name>] [--json]
       plurnk effort [level] --workspace <name> [--session <name>] [--json]
       plurnk persona [name|none] --workspace <name> [--session <name>] [--json]
       plurnk script <file> [options]
       plurnk completion <bash|zsh|fish>
       <markdown stdin> | plurnk render [--width <columns>]
       plurnk mcp [subcommand]
       plurnk skills [subcommand]
       plurnk members [subcommand]
       plurnk env [--scope session|workspace|service] [subcommand]
       plurnk schedule [subcommand]
       plurnk personas [subcommand]
       plurnk actors [list|set|remove|policy] [options]
       plurnk login [--json]
       plurnk logout [--json]

Connects to plurnk-service at its configured address; when nothing listens locally, runs an ephemeral private-socket service for this invocation and shuts it down on exit (use plurnk daemon start or OS supervision for a persistent shared daemon). Run a single prompt one-shot (positional args, piped stdin, or both — positionals come first, stdin is appended after a blank line). With no positionals and a TTY stdin, enters the scrollback-native interactive terminal. Read-only subcommands (models / workspace list / log read / read <coord>) inspect daemon state without running a loop.

env (cascade, low → high: packaged .env.defaults < $XDG_CONFIG_HOME/plurnk/.env
     < $XDG_CONFIG_HOME/plurnk/.env.local < repeated --env-file flags (last wins) < shell):
  PLURNK_CLIENT_*       every option below is one knob's spelling for one invocation:
                        --max-turns is PLURNK_CLIENT_MAX_TURNS, --no-git is
                        PLURNK_CLIENT_NO_GIT. The packaged .env.defaults declares and
                        documents them all; the option wins when both are given.
  PLURNK_HOST, PLURNK_PORT, PLURNK_SOCKET
                        the daemon's TCP or AF_UNIX socket address, under the daemon's own key names.
  PLURNK_ACP_URL       the whole URL instead, when the daemon is reached through a
                        remote ACP portal.
  PLURNK_CLIENT_AUTOSTART
                        1 (default): run an ephemeral private-socket service for
                        this command when nothing listens locally and shut it down
                        on exit; plurnk daemon start or OS supervision runs a
                        persistent shared daemon. 0: attach only. Explicit ACP URLs,
                        remote hosts, and plurnk web are always attach-only.

options:
  -h, --help              print this message and exit
  -v, --version           print executable provenance and exit
  -p, --prompt <text>     run <text> as an explicit one-shot prompt (avoids subcommand
                          name collisions; piped stdin is appended after a blank line)
      --json              emit one structured JSON result document on stdout (shorthand
                          for --output-format json; CLI only)
      --output-format <fmt>
                          one-shot CLI stdout format: text, json, or stream-json (live
                          SessionUpdate NDJSON lines + concluding schemaVersion 6 frame)
      --workspace <name>    resume the named workspace, or create it under that name
                          if none exists (attach-or-create). Defaults to the launch
                          directory, home-shortened with ~.
                          Overrides PLURNK_CLIENT_WORKSPACE.
      --session <name>       resume (or create) the named session within the workspace.
                          Overrides PLURNK_CLIENT_SESSION. Unset, Term binds
                          --term-session and a one-shot opens a new session of its own.
      --term-session <name> the session Term binds when no session is selected.
                          Overrides PLURNK_CLIENT_TERM_SESSION (session1).
      --model <selector>  persistently select the session's model before the first loop.
                          A selector is a declared alias or exact provider/model route.
                          Without this, the session's durable model or daemon default runs.
      --effort <level>    persistently select the session's effort before
                          the first loop; with --model, the two are chosen together.
                          The daemon validates it against the parent and child models.
      --persona <name|none>
                          persistently select or clear the session's persona role
                          before the first loop. Overrides PLURNK_CLIENT_PERSONA and PLURNK_PERSONA.
      --scopes <list>     monotonically attenuate the session's capability ceiling
                          before the first loop (comma-separated tokens such as
                          files:read,net:read, or "" for zero-I/O pure reasoning).
                          Overrides PLURNK_CLIENT_SCOPES.
      --system-prompt <text|@file>
                          seed session://<session>/AGENTS.md with <text> (or @<file>
                          relative to cwd) on session open. Overrides ambient
                          PLURNK_CLIENT_PERSONA / PLURNK_PERSONA; conflicts with --persona.
      --output-schema <json|@file>
                          require structured JSON output matching this JSON Schema
                          object (inline JSON or @<file> relative to cwd; one-shot
                          prompts only).
      --env <NAME>[=<value>]
                          persistently set <NAME> on the session before the first loop;
                          without =, carry <NAME> from this environment when set.
                          Repeatable. Overrides PLURNK_CLIENT_ENV_<NAME>.
      --env-inherit <list>
                          comma-separated variable names or trailing-* prefix globs
                          carried from this environment onto the session before the
                          first loop. Overrides PLURNK_CLIENT_ENV_INHERIT.
      --env-exclude <list>
                          comma-separated variable names or trailing-* prefix globs
                          removed from what --env-inherit carries. Overrides
                          PLURNK_CLIENT_ENV_EXCLUDE.
      --autostart <0|1>   run an ephemeral private-socket service when nothing
                          listens locally (1), or require attachment (0).
      --daemon-timeout-ms <n> positive connection/startup deadline in milliseconds.
      --oauth-timeout-ms <n> positive browser OAuth callback deadline in milliseconds.
      --cancel-grace-ms <n> positive grace after cancellation before hanging up on the run, in milliseconds.
      --service-bin <p>   select an installed service entrypoint instead of discovery.
      --project-root <p>  absolute path. Used on workspace creation only; ignored
                          on --workspace attach (daemon preserves stored value).
                          Default: cwd (asks when home). Without --workspace the
                          daemon names the workspace after it. Empty string =
                          headless and needs --workspace. Overrides
                          PLURNK_CLIENT_PROJECT_ROOT.
      --yolo              set proposal mode to accept (Shift-Tab toggles in Term).
                          Overrides PLURNK_CLIENT_YOLO.
      --auto              unattended run: conclude instead of parking on human input.
                          Overrides PLURNK_CLIENT_AUTO.
      --bell              ring the terminal bell when you are needed: the bound
                          session's loop replies, stops or fails, or a review or
                          question waits for you. Overrides PLURNK_CLIENT_BELL.
      --notify            send a desktop notification when a review or question
                          waits for you or the bound session's loop settles.
                          Overrides PLURNK_CLIENT_NOTIFY.
      --env-file <p>      load env from <p> (errors if missing). Repeatable.
      --env-file-if-exists <p>  same, but silently skip a missing file. Repeatable.
      --max-turns <n>     model-call budget for the prompt's session tree: its turns, its
                          descendants' turns and every bare call (else the daemon's ceiling).
      --timeout-ms <ms>   cancel each prompt loop after <ms> milliseconds;
                          CLI exits 3 with "timedOut":true.
      --files-items <n>   turn-0 tracked-file preview: -1 full / 0 off / N first-N.
                          Create-time workspace setting.
      --preview-lines <n> lines of each operation body and execution output shown
                          beneath its row; the rest is named by its address. Overrides
                          PLURNK_CLIENT_PREVIEW_LINES.
      --history-entries <n> recent entries restored when Term opens or switches a
                          workspace or session; 0 hides history. Overrides PLURNK_CLIENT_HISTORY_ENTRIES.
      --mermaid-timeout-ms <n> total positive rendering deadline per diagram in milliseconds.
                          Overrides PLURNK_CLIENT_MERMAID_TIMEOUT_MS.
      --color <when>      style terminal output: always, auto, or never. Overrides
                          PLURNK_CLIENT_COLOR; always/never override color env preferences.
      --theme <mode>      select accent palette: auto, dark, or light. Overrides
                          PLURNK_CLIENT_THEME; auto follows the terminal ground.
      --max-commands <n>  ceiling on ops per emission for the workspace (min with the
                          daemon's PLURNK_SERVICE_MAX_COMMANDS — can only tighten). Create-time.
      --share <dest>      when the prompt or session ends, write the workspace's share
                          (or Harbor ATIF-v1.7 trajectory.json with --format atif or a
                          .json path) into <dest>, unredacted. A leading ~/ expands; a
                          relative path is this directory's. Overrides PLURNK_CLIENT_SHARE.
      --no-git            deny git membership + working-tree status for the workspace (never
                          re-enables past the operator lockout). Create-time.
      --loop <id>         (log read) filter to a single loop id
      --loop-seq <n>      (log read) filter to 1..N human loop sequence number
      --last-loops <n>    (log read) filter to the most recent <n> loops
      --turn <id>         (log read) filter to a single turn id
      --since <id>        (log read) return entries with id > <id>
      --limit <n>         (models / log read / find) page limit (models default 10, log read default 100)
      --provider <name>   (models) restrict the catalog to one provider
      --sort <order>      (models) sort order: selector, cost-asc, cost-desc, or context-desc
      --min-cost <usd>    (models) minimum input price in USD per 1M tokens
      --max-cost <usd>    (models) maximum input price in USD per 1M tokens
      --all               (models / config list) include unconfigured models or default-origin keys
      --offset <n>        (models / read) catalog page or entry offset (default 0)
      --archived          (session list / workspace list / workspace sessions) include archived items
      --no-project-root   (workspace create) create a headless workspace without a host folder
      --width <n>         (render) output width in terminal columns (default: stdout
                          width when available, otherwise 80)
      --delete-files      (workspace delete) remove workspace project files on disk
      --keep-files        (workspace delete) keep workspace project files on disk
      --app               (web) open in a standalone Chromium-family app window when available
      --app-id <id>       (web) Linux Wayland/X11 window class for --app (default: plurnk;
                          overrides PLURNK_CLIENT_APP_ID)
      --print-url         (web) print the resolved web UI URL without opening a browser
      --format <fmt>      (share) export format: sqlite (whole DB), digest-tar / digest (digest folder/.tar.gz), or atif (Harbor ATIF-v1.7 trajectory.json)
      --days <n>          (usage) calendar window in days (1..366)
      --tz <iana>         (usage) IANA time zone or UTC for daily bucketing
      --scope <tier>      (config) select session, workspace, or service configuration tier
      --secret            (config set) store value encrypted in ServiceSecretStore
      --channel <name>    (read) select entry channel (e.g. body, stdout, json)
      --pattern <pat>     (find) filter matching entry bodies or file lines

subcommands:
  daemon [subcommand...]  manage the installed plurnk-service daemon (start, stop, restart, reload, status, backup, config, ...)
  acp                     bridge stdio NDJSON ACPv2 traffic 1:1 to the daemon's /acp endpoint
  web [--app|--print-url] attach to the running daemon and open the web interface (or print its URL)
  share [<dest>]          download a consistent SQLite snapshot, unredacted digest, or Harbor ATIF-v1.7 trajectory over GET /share
  version                 show the client and connected daemon versions
  update                  update the model catalog and show how to update Plurnk packages
  storage [status|reclaim] inspect daemon/workspace storage usage or reclaim free space
  usage                   summarize daemon or workspace token usage and spend across days and models
  models [search...]      list the bounded daemon model catalog
  workspace [subcommand]    list, create, inspect sessions, rename, archive, unarchive, or delete workspaces
  session [subcommand]      list, create, resume, fork, title, rewind, archive, unarchive, or delete sessions
  loops                     list 1..N loops and opening prompts in the bound session
  loop [n]                  render loop <n> (or the current loop) in full
  config [<id>|list|set|..] inspect or set ACP session options or remote Stage-2 configuration
  log read --workspace ...  read log entries from the named workspace's session
  read <uri|path|L/T/S>     read a workspace URI, project file, or log row at zero tokens
  find <uri-glob|path>      search workspace URIs or project files at zero tokens
  effort [level]          inspect or set a session's effort
  persona [name|none]     inspect, select, or clear a session's persona role
  render                  project Markdown stdin as width-bounded terminal output (plain when piped,
                          ANSI-16 on TTY or --color=always); local only: no daemon or config cascade
  completion <shell>      print the packaged Bash, Zsh, or Fish completion script;
                          local only: writes stdout, never installs files
  login                   sign in to the daemon through the browser and keep the grant
                          under $XDG_STATE_HOME/plurnk; a kept grant renews itself
  logout                  revoke the kept grant at the daemon and forget it
  mcp ...                   List or manage workspace or service MCP servers.
  skills ...                List or manage workspace or service Agent Skills.
  members ...               List or manage this workspace's file members.
  env ...                   Manage session, workspace, or service environment defaults.
  schedule ...              List or manage this workspace's schedules and macros.
  personas ...              List or manage workspace or service persona roles.
  actors ...                List or manage the workspace actor roster and admission policy.
                          For family commands, put client options before the family name;
                          everything after it belongs to the family, including server flags.
  script <file>           run an MCP statement file, render the trace, and exit by worst
                          operation status. Honors --workspace, --yolo, and --project-root.
`;

export const FAMILY_COMMANDS = new Set(["mcp", "skills", "members", "env", "schedule", "personas", "actors"]);

export const STRING_LONG_FLAGS = new Set(
    Object.entries(CLIENT_OPTIONS)
        .filter(([, spec]) => spec.type === "string")
        .flatMap(([name, spec]) =>
            "short" in spec && typeof spec.short === "string"
                ? [`--${name}`, `-${spec.short}`]
                : [`--${name}`],
        ),
);

export const usageError = (title: string, detail: string): ClientCliError =>
    new ClientCliError(
        {
            type: "https://problems.plurnk.xyz/client/usage",
            title,
            status: 400,
            detail,
        },
        64,
    );

export const parseScopesInput = (rawScopes: string): readonly string[] => {
    const trimmed = rawScopes.trim();
    if (trimmed.length === 0) {
        return [];
    }
    const parts = rawScopes.split(",");
    const tokens: string[] = [];
    const seen = new Set<string>();
    for (const part of parts) {
        const token = part.trim();
        if (token.length === 0) {
            throw usageError(
                "Invalid --scopes",
                `--scopes / PLURNK_CLIENT_SCOPES contains an empty comma-separated entry (${JSON.stringify(rawScopes)}). Use --scopes="" for a zero-I/O ceiling.`,
            );
        }
        if (!/^[\x21-\x7e]+$/u.test(token)) {
            throw usageError(
                "Invalid --scopes",
                `Invalid capability scope token ${JSON.stringify(token)} in --scopes / PLURNK_CLIENT_SCOPES.`,
            );
        }
        if (!seen.has(token)) {
            seen.add(token);
            tokens.push(token);
        }
    }
    return tokens;
};

export const parseOutputSchemaInput = (
    rawSchema: string,
    cwd: string = process.cwd(),
): Record<string, unknown> => {
    let rawJson = rawSchema;
    if (rawSchema.startsWith("@")) {
        const filePath = rawSchema.slice(1);
        if (filePath.trim().length === 0) {
            throw usageError(
                "Invalid --output-schema file",
                "--output-schema @<file> requires a non-empty file path.",
            );
        }
        try {
            rawJson = readFileSync(resolve(cwd, filePath), "utf8");
        } catch (err) {
            const detail = `Failed to read --output-schema file ${filePath}: ${err instanceof Error ? err.message : String(err)}`;
            throw usageError("Invalid --output-schema file", detail);
        }
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(rawJson);
    } catch (err) {
        const detail = `Invalid --output-schema JSON: ${err instanceof Error ? err.message : String(err)}`;
        throw usageError("Invalid --output-schema JSON", detail);
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw usageError(
            "Invalid --output-schema",
            "--output-schema root value must be a JSON object.",
        );
    }
    return parsed as Record<string, unknown>;
};

export const parseSwitchValue = (name: string, raw: string | undefined, defaultValue = false): boolean => {
    if (raw === undefined || raw === "") {
        return defaultValue;
    }
    const normalized = raw.trim();
    if (normalized === "1") {
        return true;
    }
    if (normalized === "0") {
        return false;
    }
    throw usageError(
        "Invalid switch value",
        `${name} expects 0 or 1 (got ${JSON.stringify(raw)}).`,
    );
};

export const parseOutputFormatOption = (rawFormat: string): ClientOutputFormat => {
    const trimmed = rawFormat.trim();
    if (trimmed === "text" || trimmed === "json" || trimmed === "stream-json") {
        return trimmed;
    }
    throw usageError(
        "Invalid --output-format value",
        `--output-format must be "text", "json", or "stream-json" (got ${JSON.stringify(rawFormat)}).`,
    );
};

export const parseShareFormatOption = (
    rawFormat: string | undefined,
): "sqlite" | "digest-tar" | "atif" | undefined => {
    if (rawFormat === undefined) return undefined;
    const trimmed = rawFormat.trim();
    if (trimmed === "digest") {
        return "digest-tar";
    }
    if (trimmed === "sqlite" || trimmed === "digest-tar" || trimmed === "atif") {
        return trimmed;
    }
    throw usageError(
        "Invalid --format value",
        `--format must be "sqlite", "digest-tar" ("digest"), or "atif" (got ${JSON.stringify(rawFormat)}).`,
    );
};

export const detectInitialJsonMode = (rawArgs: readonly string[], rawEnvJson: string | undefined): boolean => {
    let flagValue: boolean | undefined;
    for (let i = 0; i < rawArgs.length; i += 1) {
        const token = rawArgs[i]!;
        if (token === "--") break;
        if (token === "--json") {
            flagValue = true;
        } else if (token === "--no-json") {
            flagValue = false;
        } else if (token === "--output-format") {
            const val = rawArgs[i + 1]?.trim();
            if (val !== undefined) {
                i += 1;
                if (val === "json" || val === "stream-json") flagValue = true;
                else if (val === "text") flagValue = false;
            }
        } else if (token.startsWith("--output-format=")) {
            const val = token.slice("--output-format=".length).trim();
            if (val === "json" || val === "stream-json") flagValue = true;
            else if (val === "text") flagValue = false;
        }
    }
    if (flagValue !== undefined) {
        return flagValue;
    }
    if (rawEnvJson === undefined) {
        return false;
    }
    return rawEnvJson.trim() === "1";
};

export const readVersion = (): string => {
    try {
        const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
        const buildInfoPath = resolve(root, "dist", "build-info.json");
        try {
            const info = JSON.parse(readFileSync(buildInfoPath, "utf8")) as {
                version?: string;
                revision?: string;
            };
            if (info.version) {
                return info.revision ? `${info.version} (${info.revision.slice(0, 7)})` : info.version;
            }
        } catch {
            // fallback to package.json
        }
        const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")) as {
            version?: string;
        };
        return pkg.version ?? "0.0.0";
    } catch {
        return "0.0.0";
    }
};

export const runCliCompletion = (shell: string | undefined): number => {
    const map: Record<string, string> = {
        bash: "dist/posix/completions/plurnk.bash",
        zsh: "dist/posix/completions/_plurnk",
        fish: "dist/posix/completions/plurnk.fish",
    };
    const rel = shell !== undefined ? map[shell] : undefined;
    if (rel === undefined) {
        throw usageError(
            "Invalid completion shell",
            "usage: plurnk completion <bash|zsh|fish>",
        );
    }
    const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    const content = readFileSync(resolve(root, rel), "utf8");
    process.stdout.write(content);
    return 0;
};

export const collectSessionEnv = (
    env: Record<string, string>,
    flagEnvs: readonly string[],
    inheritSpec: string | undefined,
    excludeSpec: string | undefined,
): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const [key, val] of Object.entries(env)) {
        if (key.startsWith("PLURNK_CLIENT_ENV_") && key !== "PLURNK_CLIENT_ENV_INHERIT" && key !== "PLURNK_CLIENT_ENV_EXCLUDE") {
            const targetKey = key.slice("PLURNK_CLIENT_ENV_".length);
            if (targetKey.length > 0) out[targetKey] = val;
        }
    }
    const matchesPattern = (name: string, pattern: string): boolean => {
        if (pattern.endsWith("*")) {
            return name.startsWith(pattern.slice(0, -1));
        }
        return name === pattern;
    };
    if (inheritSpec && inheritSpec.trim().length > 0) {
        const includePatterns = inheritSpec.split(",").map((s) => s.trim()).filter(Boolean);
        const excludePatterns = (excludeSpec ?? "").split(",").map((s) => s.trim()).filter(Boolean);
        for (const [k, v] of Object.entries(env)) {
            if (includePatterns.some((p) => matchesPattern(k, p)) && !excludePatterns.some((p) => matchesPattern(k, p))) {
                out[k] = v;
            }
        }
    }
    for (const entry of flagEnvs) {
        const eq = entry.indexOf("=");
        if (eq > 0) {
            out[entry.slice(0, eq)] = entry.slice(eq + 1);
        } else if (entry.length > 0 && env[entry] !== undefined) {
            out[entry] = env[entry]!;
        }
    }
    return out;
};

export const assembleCliCommonOptions = (
    parsedValues: Record<string, unknown>,
    processEnv: NodeJS.ProcessEnv = process.env,
    cwd: string = process.cwd(),
): CliCommonOptions => {
    const cascadeFiles: CascadeFileSpec[] = [];
    const envFiles = Array.isArray(parsedValues["env-file"]) ? parsedValues["env-file"] : [];
    for (const f of envFiles) {
        if (typeof f === "string") cascadeFiles.push({ path: f, required: true });
    }
    const optionalEnvFiles = Array.isArray(parsedValues["env-file-if-exists"])
        ? parsedValues["env-file-if-exists"]
        : [];
    for (const f of optionalEnvFiles) {
        if (typeof f === "string") cascadeFiles.push({ path: f, required: false });
    }

    let env: Record<string, string>;
    try {
        env = assembleClientEnv(processEnv, cascadeFiles);
    } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        throw usageError("Invalid environment file", detail);
    }

    const explicitOutputFormat =
        typeof parsedValues["output-format"] === "string"
            ? parseOutputFormatOption(parsedValues["output-format"])
            : undefined;
    if (typeof parsedValues.json === "boolean" && explicitOutputFormat !== undefined) {
        if (parsedValues.json && explicitOutputFormat !== "json") {
            throw usageError(
                "Conflicting flags",
                `--json cannot be combined with --output-format ${explicitOutputFormat}.`,
            );
        }
        if (!parsedValues.json && explicitOutputFormat !== "text") {
            throw usageError(
                "Conflicting flags",
                `--no-json cannot be combined with --output-format ${explicitOutputFormat}.`,
            );
        }
    }
    const envJson = parseSwitchValue("PLURNK_CLIENT_JSON", env.PLURNK_CLIENT_JSON);
    const outputFormat: ClientOutputFormat =
        explicitOutputFormat !== undefined
            ? explicitOutputFormat
            : typeof parsedValues.json === "boolean"
              ? (parsedValues.json ? "json" : "text")
              : (envJson ? "json" : "text");
    const json = outputFormat === "json";

    const host = env.PLURNK_HOST;
    const port = Number.parseInt(env.PLURNK_PORT, 10);
    const configuredAcpUrl = env.PLURNK_ACP_URL;
    const explicitAcpUrl = typeof configuredAcpUrl === "string" && configuredAcpUrl.trim().length > 0;
    const url = explicitAcpUrl ? configuredAcpUrl!.trim() : `http://${host}:${String(port)}/acp`;

    const workspace = typeof parsedValues.workspace === "string"
        ? parsedValues.workspace
        : env.PLURNK_CLIENT_WORKSPACE;
    const sessionId = typeof parsedValues.session === "string"
        ? parsedValues.session
        : env.PLURNK_CLIENT_SESSION;
    const termSession = typeof parsedValues["term-session"] === "string"
        ? parsedValues["term-session"]
        : env.PLURNK_CLIENT_TERM_SESSION;
    const model = typeof parsedValues.model === "string"
        ? parsedValues.model
        : env.PLURNK_CLIENT_MODEL;
    const effort = typeof parsedValues.effort === "string"
        ? parsedValues.effort
        : env.PLURNK_CLIENT_EFFORT;
    if (typeof parsedValues.persona === "string" && typeof parsedValues["system-prompt"] === "string") {
        throw usageError("Conflicting flags", "--persona and --system-prompt cannot be used together.");
    }
    let systemPrompt: string | undefined;
    if (typeof parsedValues["system-prompt"] === "string") {
        const rawPrompt = parsedValues["system-prompt"];
        if (rawPrompt.startsWith("@") && rawPrompt.length > 1) {
            try {
                systemPrompt = readFileSync(resolve(cwd, rawPrompt.slice(1)), "utf8");
            } catch (err) {
                const detail = `Failed to read --system-prompt file ${rawPrompt.slice(1)}: ${err instanceof Error ? err.message : String(err)}`;
                throw usageError("Invalid --system-prompt file", detail);
            }
        } else {
            systemPrompt = rawPrompt;
        }
    }
    const persona =
        typeof parsedValues.persona === "string"
            ? parsedValues.persona
            : systemPrompt === undefined
              ? (env.PLURNK_CLIENT_PERSONA || env.PLURNK_PERSONA)
              : undefined;
    const scopes =
        typeof parsedValues.scopes === "string"
            ? parseScopesInput(parsedValues.scopes)
            : Object.hasOwn(env, "PLURNK_CLIENT_SCOPES")
              ? parseScopesInput(env.PLURNK_CLIENT_SCOPES!)
              : undefined;
    const outputSchema =
        typeof parsedValues["output-schema"] === "string"
            ? parseOutputSchemaInput(parsedValues["output-schema"], cwd)
            : undefined;
    const projectRoot =
        parsedValues["project-root"] === false || parsedValues["no-project-root"] === true
            ? ""
            : typeof parsedValues["project-root"] === "string"
              ? parsedValues["project-root"]
              : env.PLURNK_CLIENT_PROJECT_ROOT;
    const filesItemsRaw = typeof parsedValues["files-items"] === "string"
        ? parsedValues["files-items"]
        : env.PLURNK_CLIENT_FILES_ITEMS;
    const maxCommandsRaw = typeof parsedValues["max-commands"] === "string"
        ? parsedValues["max-commands"]
        : env.PLURNK_CLIENT_MAX_COMMANDS;
    const noGit =
        parsedValues.git === false || parsedValues["no-git"] === true
            ? true
            : typeof parsedValues["no-git"] === "boolean"
              ? parsedValues["no-git"]
              : parseSwitchValue("PLURNK_CLIENT_NO_GIT", env.PLURNK_CLIENT_NO_GIT);

    const workspaceConfig: Record<string, string> = {};
    if (filesItemsRaw !== undefined && filesItemsRaw.trim().length > 0) {
        workspaceConfig.PLURNK_SERVICE_FILES_ITEMS = String(Number.parseInt(filesItemsRaw, 10));
    }
    if (maxCommandsRaw !== undefined && maxCommandsRaw.trim().length > 0) {
        workspaceConfig.PLURNK_SERVICE_MAX_COMMANDS = String(Number.parseInt(maxCommandsRaw, 10));
    }
    if (noGit) {
        workspaceConfig.PLURNK_SERVICE_GIT_ALLOWED = "0";
    }

    const inheritSpec = typeof parsedValues["env-inherit"] === "string"
        ? parsedValues["env-inherit"]
        : env.PLURNK_CLIENT_ENV_INHERIT;
    const excludeSpec = typeof parsedValues["env-exclude"] === "string"
        ? parsedValues["env-exclude"]
        : env.PLURNK_CLIENT_ENV_EXCLUDE;
    const flagEnvs = Array.isArray(parsedValues.env)
        ? parsedValues.env.filter((x): x is string => typeof x === "string")
        : [];
    const sessionEnv = collectSessionEnv(env, flagEnvs, inheritSpec, excludeSpec);

    const autostart =
        typeof parsedValues.autostart === "string"
            ? parseSwitchValue("--autostart", parsedValues.autostart, true)
            : parseSwitchValue("PLURNK_CLIENT_AUTOSTART", env.PLURNK_CLIENT_AUTOSTART, true);

    const daemonTimeoutMs = Number.parseInt(
        typeof parsedValues["daemon-timeout-ms"] === "string"
            ? parsedValues["daemon-timeout-ms"]
            : env.PLURNK_CLIENT_DAEMON_TIMEOUT_MS,
        10,
    );
    const oauthTimeoutMs = Number.parseInt(
        typeof parsedValues["oauth-timeout-ms"] === "string"
            ? parsedValues["oauth-timeout-ms"]
            : env.PLURNK_CLIENT_OAUTH_TIMEOUT_MS,
        10,
    );
    const cancelGraceMs = Number.parseInt(
        typeof parsedValues["cancel-grace-ms"] === "string"
            ? parsedValues["cancel-grace-ms"]
            : env.PLURNK_CLIENT_CANCEL_GRACE_MS,
        10,
    );
    const serviceBin = typeof parsedValues["service-bin"] === "string"
        ? parsedValues["service-bin"]
        : env.PLURNK_CLIENT_SERVICE_BIN;

    const yolo =
        typeof parsedValues.yolo === "boolean"
            ? parsedValues.yolo
            : parseSwitchValue("PLURNK_CLIENT_YOLO", env.PLURNK_CLIENT_YOLO);
    const auto =
        typeof parsedValues.auto === "boolean"
            ? parsedValues.auto
            : parseSwitchValue("PLURNK_CLIENT_AUTO", env.PLURNK_CLIENT_AUTO);
    const bell =
        typeof parsedValues.bell === "boolean"
            ? parsedValues.bell
            : parseSwitchValue("PLURNK_CLIENT_BELL", env.PLURNK_CLIENT_BELL);
    const notify =
        typeof parsedValues.notify === "boolean"
            ? parsedValues.notify
            : parseSwitchValue("PLURNK_CLIENT_NOTIFY", env.PLURNK_CLIENT_NOTIFY);
    const shareFolder = typeof parsedValues.share === "string"
        ? parsedValues.share
        : env.PLURNK_CLIENT_SHARE;
    const shareFormat =
        typeof parsedValues.format === "string"
            ? parseShareFormatOption(parsedValues.format)
            : undefined;

    const maxTurnsRaw = typeof parsedValues["max-turns"] === "string"
        ? parsedValues["max-turns"]
        : env.PLURNK_CLIENT_MAX_TURNS;
    const maxTurns = maxTurnsRaw !== undefined && maxTurnsRaw.trim().length > 0
        ? Number.parseInt(maxTurnsRaw, 10)
        : undefined;

    const timeoutRaw = typeof parsedValues["timeout-ms"] === "string"
        ? parsedValues["timeout-ms"]
        : env.PLURNK_CLIENT_TIMEOUT_MS;
    const timeoutMs = timeoutRaw !== undefined && timeoutRaw.trim().length > 0
        ? Number.parseFloat(timeoutRaw)
        : undefined;

    const previewLines = Number.parseInt(
        typeof parsedValues["preview-lines"] === "string"
            ? parsedValues["preview-lines"]
            : env.PLURNK_CLIENT_PREVIEW_LINES,
        10,
    );
    const historyEntries = Number.parseInt(
        typeof parsedValues["history-entries"] === "string"
            ? parsedValues["history-entries"]
            : env.PLURNK_CLIENT_HISTORY_ENTRIES,
        10,
    );
    const mermaidTimeoutRaw =
        typeof parsedValues["mermaid-timeout-ms"] === "string"
            ? parsedValues["mermaid-timeout-ms"]
            : env.PLURNK_CLIENT_MERMAID_TIMEOUT_MS;
    const mermaidTimeoutMs =
        mermaidTimeoutRaw !== undefined && /^\d+$/u.test(mermaidTimeoutRaw.trim())
            ? Number.parseInt(mermaidTimeoutRaw.trim(), 10)
            : Number.NaN;
    if (!Number.isInteger(mermaidTimeoutMs) || mermaidTimeoutMs < 1) {
        throw usageError(
            "Invalid --mermaid-timeout-ms",
            `--mermaid-timeout-ms / PLURNK_CLIENT_MERMAID_TIMEOUT_MS must be a positive integer (got ${JSON.stringify(mermaidTimeoutRaw)}).`,
        );
    }
    const color = typeof parsedValues.color === "string"
        ? parsedValues.color
        : env.PLURNK_CLIENT_COLOR;
    if (color !== "always" && color !== "auto" && color !== "never") {
        throw usageError(
            "Invalid color mode",
            `--color / PLURNK_CLIENT_COLOR must be "always", "auto", or "never" (got ${JSON.stringify(color)}).`,
        );
    }
    const theme = typeof parsedValues.theme === "string"
        ? parsedValues.theme
        : env.PLURNK_CLIENT_THEME;
    if (theme === undefined || !isThemeMode(theme)) {
        throw usageError(
            "Invalid theme mode",
            `--theme / PLURNK_CLIENT_THEME must be "auto", "dark", or "light" (got ${JSON.stringify(theme)}).`,
        );
    }
    const rawAppId = typeof parsedValues["app-id"] === "string"
        ? parsedValues["app-id"]
        : env.PLURNK_CLIENT_APP_ID;
    const appId = rawAppId.trim();
    if (!/^[A-Za-z0-9._-]+$/u.test(appId)) {
        throw usageError(
            "Invalid --app-id",
            `--app-id / PLURNK_CLIENT_APP_ID must be a non-empty ASCII class identifier (got ${JSON.stringify(rawAppId)}).`,
        );
    }

    return {
        url,
        explicitAcpUrl,
        host,
        port,
        credential: new Credential(env),
        env,
        cwd,
        ...(workspace !== undefined && workspace.length > 0 ? { workspace } : {}),
        ...(sessionId !== undefined && sessionId.length > 0 ? { sessionId } : {}),
        termSession,
        ...(model !== undefined && model.length > 0 ? { model } : {}),
        ...(effort !== undefined && effort.length > 0 ? { effort } : {}),
        ...(persona !== undefined && persona.length > 0 ? { persona } : {}),
        ...(scopes !== undefined ? { scopes } : {}),
        ...(systemPrompt !== undefined && systemPrompt.length > 0 ? { systemPrompt } : {}),
        ...(outputSchema !== undefined ? { outputSchema } : {}),
        ...(projectRoot !== undefined ? { projectRoot } : {}),
        ...(Object.keys(workspaceConfig).length > 0 ? { workspaceConfig } : {}),
        ...(Object.keys(sessionEnv).length > 0 ? { sessionEnv } : {}),
        ...(maxTurns !== undefined && Number.isInteger(maxTurns) ? { maxTurns } : {}),
        ...(timeoutMs !== undefined && Number.isFinite(timeoutMs) ? { timeoutMs } : {}),
        autostart,
        daemonTimeoutMs,
        oauthTimeoutMs,
        cancelGraceMs,
        ...(serviceBin !== undefined && serviceBin.length > 0 ? { serviceBin } : {}),
        yolo,
        auto,
        bell,
        notify,
        json,
        outputFormat,
        ...(shareFolder !== undefined && shareFolder.length > 0 ? { shareFolder } : {}),
        ...(shareFormat !== undefined ? { shareFormat } : {}),
        previewLines,
        historyEntries,
        mermaidTimeoutMs,
        color,
        theme,
        appId,
    };
};
