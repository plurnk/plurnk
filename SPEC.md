# @plurnk/plurnk — Client SPEC

Specifies what the `plurnk` CLI and Plurnk Term client does over the Agent Client Protocol v2 (`@agentclientprotocol/sdk`, transport/protocol substrate) and `@earendil-works/pi-tui` (terminal UI substrate); `TERM.md` records terminal design rationale.

| Term | Meaning |
| --- | --- |
| **daemon** | A running `plurnk-service` process serving ACP v2 Streamable HTTP (default transport) and WebSocket (`ws://` / `wss://` when selected via `PLURNK_ACP_URL`) at `/acp`. It owns all state. |
| **workspace** | Daemon-owned shared environment, selected by name or folder at acquisition and addressed by its immutable ID thereafter ({§cli-workspaces-and-sessions}). |
| **session** | A durable actor within a workspace with its own log, addressed on ACP v2 as `<workspaceId>#<sessionName>`. `--session` selects the session the client binds via `session/new` or `session/resume`; client operations execute in `_plurnk`. |
| **loop** | Daemon-owned execution triggered by `session/prompt` spanning one or more model turns; the concluding idle `state_update` carries the authoritative terminal record in `_meta.plurnk.terminal`. |
| **one-shot mode** | `plurnk "prompt"` — one prompt's loop, rendered, then exit. Unix-tool posture. |
| **REPL mode** | `plurnk --repl` (`PLURNK_CLIENT_REPL=1`) — line-oriented interactive session over `[stdin, stdout, stderr, events, reasoning]` (`fd 0..4`), without `pi-tui`. |
| **Term mode** | `plurnk` (no args, TTY stdin, `PLURNK_CLIENT_REPL=0`) — Plurnk Term (`pi-tui` terminal viewport composed atop REPL mode's 5-stream contract). |

---

## §cli-invocation 1. Invocation, Flags, and Environment Floor

```
plurnk [options] [prompt...]                # one-shot from positionals
<piped stdin> | plurnk [options] [prompt...] # one-shot from stdin (and/or positionals)
plurnk --repl [options]                      # REPL mode over [stdin, stdout, stderr, events, reasoning]
plurnk [options]                             # Term mode (no positionals, TTY stdin, PLURNK_CLIENT_REPL=0)
```

- **Node runtime floor**: Before loading, `plurnk` compares the running Node.js against `engines.node` in `package.json`; below it, one `stderr` line names both versions and exits `1` before reading options or contacting a daemon.
- **Mode & prompt assembly**: With `--repl` (`PLURNK_CLIENT_REPL=1`) and no positional prompt, enters interactive REPL mode regardless of TTY status. Otherwise assembles prompt from positional args + piped `stdin` (positionals first, blank line, then `stdin`); if neither and `stdin` is a TTY $\to$ Term mode; empty non-TTY input without `--repl` exits `64` before contacting the daemon (`CI` does not change this). `--json` requires one-shot or subcommand mode and a non-empty prompt (else exits `64`). `plurnk <subcommand> --help` prints command usage locally without contacting the daemon.
- **Family arguments**: CLI families (`mcp`, `skills`, `members`, `env`, `schedule`) share handlers and inventory with their Term counterparts. Client options precede the family name; everything after the family positional belongs to the family (one immediate `--` is stripped as separator; subsequent `--` stay literal). Empty family invocation with `--help`/`-h` prints local help; invalid client options exit `64` with a usage Problem.

| Flag | Type | Meaning |
| --- | --- | --- |
| `-h`, `--help` | flag | Print usage, exit `0`. |
| `--repl` | flag | Enter line-oriented REPL mode over `fd 0..4` without `pi-tui` (overrides `PLURNK_CLIENT_REPL`, shipped `0`; {§cli-repl-mode}). |
| `--json` | flag | CLI mode only (`PLURNK_CLIENT_JSON`). One complete record document on `stdout`, structured errors on `stderr`. |
| `--workspace <name>` | string | Resume/create named workspace (`PLURNK_CLIENT_WORKSPACE`). |
| `--session <name>` | string | Resume/create named session in either mode (`PLURNK_CLIENT_SESSION`, shipped unset). |
| `--term-session <name>` | string | Default session bound by Term, scripts, and subcommands when `--session` is unset (`PLURNK_CLIENT_TERM_SESSION`, shipped `session1`). |
| `--model <selector>` | string | Persist declared alias or exact `provider/model` route on the session before its first loop (`PLURNK_CLIENT_MODEL`). |
| `--effort <policy>` | string | Persist daemon-validated effort on the session before its first loop (`PLURNK_CLIENT_EFFORT`). |
| `--persona <name\|none>` | string | Select or clear the session's persona role via `session/set_config_option` (`configId: "persona"`) before its first loop (`PLURNK_CLIENT_PERSONA`, fallback `PLURNK_PERSONA`). |
| `--system-prompt <text\|@file>` | string | Seed `session://<session>/AGENTS.md` with `<text>` (or `@<file>` resolved relative to `cwd`) on session open; overrides ambient `PLURNK_CLIENT_PERSONA` / `PLURNK_PERSONA` and exits `64` if combined with `--persona`. |
| `--autostart <0\|1>` | string | Start installed service when nothing listens, or require attachment (`PLURNK_CLIENT_AUTOSTART`). |
| `--daemon-timeout-ms <n>` | string | Positive connection/startup limit (`PLURNK_CLIENT_DAEMON_TIMEOUT_MS`). |
| `--oauth-timeout-ms <n>` | string | Positive browser OAuth callback deadline (`PLURNK_CLIENT_OAUTH_TIMEOUT_MS`). |
| `--cancel-grace-ms <n>` | string | Positive grace after `session/cancel` ack before hanging up (`PLURNK_CLIENT_CANCEL_GRACE_MS`). |
| `--service-bin <path>` | string | Explicit installed service entrypoint (`PLURNK_CLIENT_SERVICE_BIN`). |
| `--project-root <path>` | string | Absolute path passed as `projectRoot` on `workspace.create` (`PLURNK_CLIENT_PROJECT_ROOT`). |
| `--yolo` | flag | Auto-accept every proposal locally without prompting (`PLURNK_CLIENT_YOLO`, shipped `0`). |
| `--auto` | flag | Nobody is attending: daemon asks no questions and loops that would wait for a person conclude instead (`PLURNK_CLIENT_AUTO`). |
| `--max-turns <n>` | string | Model-call budget for the prompt's session tree (`PLURNK_CLIENT_MAX_TURNS`). |
| `--preview-lines <n>` | string | Lines of operation body and concluded execution output shown beneath its row (`PLURNK_CLIENT_PREVIEW_LINES`). |
| `--history-entries <n>` | string | Non-negative recent entry count restored on Term/REPL attach; `0` disables history (`PLURNK_CLIENT_HISTORY_ENTRIES`). |
| `--mermaid-timeout-ms <n>` | string | Positive Mermaid rendering deadline per diagram in milliseconds (`PLURNK_CLIENT_MERMAID_TIMEOUT_MS`). |
| `--color <when>` | string | `always`, `auto`, or `never` (`PLURNK_CLIENT_COLOR`). |
| `--timeout-ms <ms>` | string | Cancel prompt loop via `session/cancel` after `<ms>` milliseconds; CLI exits `3` with `"timedOut": true` (`PLURNK_CLIENT_TIMEOUT_MS`). |
| `--share <folder>` | string | Download unredacted workspace digest over `GET /share` (`?format=digest-tar`) into `<folder>` (`~/` expanded, refuses overwrite) when prompt/session ends; `/share <dest>` mid-session (`PLURNK_CLIENT_SHARE`). |
| `--format <fmt>` | string | Export format for `plurnk share`: `sqlite` (whole-database snapshot) or `digest-tar` (digest directory or `.tar.gz` archive). |
| `--files-items <n>` | string | Create-time turn-0 tracked-file preview: `-1` full, `0` off, `N` first-N (`PLURNK_CLIENT_FILES_ITEMS`). |
| `--max-commands <n>` | string | Create-time positive integer tightening workspace operation ceiling (`PLURNK_CLIENT_MAX_COMMANDS`). |
| `--no-git` | flag | Create-time `git: false` denying git membership/status (`PLURNK_CLIENT_NO_GIT`). |
| `--bell` | flag | Ring terminal `BEL` when attention is needed (`PLURNK_CLIENT_BELL`). |
| `--debug-no-meta` | flag | Strip all non-MCP `_meta` keys on the ACP transport stream to exercise pure ACPv2 projection (`PLURNK_CLIENT_DEBUG_NO_META`, shipped `0`). |

- **Cascading env & self-serve floor**: Every standing-choice flag mirrors one `PLURNK_CLIENT_*` knob in `.env.defaults` (loaded SET-IF-UNSET beneath operator layers; switch knobs accept `0` or `1`, else exit `64`). Precedence: shell exports $\to$ repeated `--env-file` / `--env-file-if-exists` $\to$ `${XDG_CONFIG_HOME:-$HOME/.config}/plurnk/.env.local` $\to$ `${XDG_CONFIG_HOME:-$HOME/.config}/plurnk/.env` $\to$ packaged `.env.defaults` $\to$ shared `@plurnk/plurnk-contracts` floor (`PLURNK_HOST`, `PLURNK_PORT`, `PLURNK_SOCKET`, `PLURNK_ACP_URL`). When `PLURNK_SOCKET` is set (and `PLURNK_ACP_URL` is unset, or uses `http+unix://`), `AcpClient` dials the daemon's `AF_UNIX` socket over Streamable HTTP.
- **Daemon autostart**: Uses `@plurnk/plurnk-service/launch` (`shared` lifetime, `<state dir>/service.log`). Attaches if loopback listener is up; waits up to `PLURNK_CLIENT_DAEMON_TIMEOUT_MS` on `503 service-starting`; starts installed service (or `PLURNK_CLIENT_SERVICE_BIN`) when loopback connection is refused and `PLURNK_CLIENT_AUTOSTART=1` (attaching to winner on race, reporting `client:daemon:started` in text mode). Port `0` with autostart on fails with `64` (`client/daemon/port-unshareable`). Explicit `PLURNK_ACP_URL`, remote host, or autostart off attaches only.
- **POSIX installer (`install.sh`)**: Strict POSIX `sh` bootstrap script (`PLURNK_INSTALL_HOME`, `PLURNK_BIN_DIR`, `PLURNK_NODE_DIST_URL`, `PLURNK_NPM_PACKAGE`, `PLURNK_ISOLATED_NODE`, `PLURNK_INSTALL_DESKTOP`) that validates a `Linux` or `Darwin` host up front before creating install directories (refusing native Windows shells `MINGW*`/`MSYS*`/`CYGWIN*`/`Windows_NT` with explicit WSL2 guidance and refusing unsupported operating systems), reuses system `node >= 26` or downloads and SHA-256-verifies `node-v26.*-<os>-<arch>.tar.gz` against `SHASUMS256.txt` before extracting privately into `$PLURNK_INSTALL_HOME/node`, installs `@plurnk/plurnk` (`--ignore-scripts`) into `$PLURNK_INSTALL_HOME/app`, writes an executable `$PLURNK_BIN_DIR/plurnk` wrapper prepending `$PLURNK_INSTALL_HOME/node/bin` to `PATH` when isolated, on Linux (including WSL2/WSLg) installs `$XDG_DATA_HOME/applications/plurnk.desktop` (pointing `Exec=` to the installed wrapper) plus `hicolor` icons unless `PLURNK_INSTALL_DESKTOP=0`, and prints a `~/.zprofile` `PATH` hint on macOS when `$PLURNK_BIN_DIR` is not on `PATH`.

### §cli-workspaces-and-sessions 1.1 Workspaces, Sessions, Project Root, and Settings

| Surface | Contract |
| --- | --- |
| Workspace acquisition & rename | `workspace.create` / `session/new` receives literal selected label (allocating `workspace1`, `workspace2`, … across all workspaces including archived when `--project-root ""` is folderless and `--workspace` is unset, or letting the daemon derive the name from the project folder) plus `projectRoot`/`settings`, returning `{ workspaceId, workspaceName, projectRoot, projectLabel }`. Bound requests send `sessionId` as `<workspace ID>#<session name>`. Renames elsewhere detected via `snapshot.plurnk.workspace` trigger `workspace.list` readback. `workspace.attach` resolves existing workspaces without creating. |
| Session selection & history lost | `--session` / `PLURNK_CLIENT_SESSION` selects the session; unset, Term/REPL/scripts/subcommands bind `PLURNK_CLIENT_TERM_SESSION` (`session1`), and unnamed one-shot prompts / `session new` allocate `session1`, `session2`, … across all workspace sessions including archived (falling back to daemon auto-naming when `_meta` is disabled or workspace session listing is unavailable). If `snapshot.plurnk.status.loopId` becomes `null` after a gauge on the same binding carried a loop (fresh DB or deleted session), raises `history_lost` warning Notice. |
| Project root (`projectRoot`) | Existing workspace keeps stored root. Otherwise: `--project-root` / `PLURNK_CLIENT_PROJECT_ROOT` (empty string = headless `null`, allocating `workspaceX` when `--workspace` is unset) $\to$ `cwd` when `cwd != HOME` $\to$ home workspace `~` if held $\to$ interactive prompt (or exit `64` `client/project-root/required` when noninteractive/JSON). `Esc`/`Ctrl-C` during root prompt exits `130`. |
| Workspace-open settings | Sent as `settings` on `workspace.create` (`filesItems`, `maxCommands`, `git: false`); create-time only, preserved on existing workspaces. |

### §cli-model-selection 1.2 Model, Child Provider, Effort, and Persona Selection

- **Model selection**: `--model <selector>` or `PLURNK_CLIENT_MODEL` calls `session/set_config_option` (`configId: "model"`) before the invocation's first loop (rejection fails admission before sending a prompt or accepting input). When initial session has no model, Term emits one startup warning naming `/models` and `/model <selector>` (and the provider API key when no ready models are available). `/model`, `/models`, and `/child` complete from `providers/list` aliases and live server-filtered `models.list` catalog searches (matching both bare substrings like `claude` and `provider/…` selectors, ranking aliases and prefix matches ahead of substring matches, and extending pure-prefix multi-matches to their longest common prefix on `Tab`), and `/model <selector> <effort>` completes `<effort>` from `<selector>`'s supported catalog efforts (falling back to the session's `thought_level` options).
- **Child provider (`/child`)**: `PLURNK_MODEL_CHILD` seeds child override for `work`, `fork`, and `bare`. `/child` inspects; `/child <selector>` sets `configId: "child"`; `/child inherit` clears (`value: ""`).
- **Effort & identity provenance (`/effort`)**: `/effort` and `plurnk effort` inspect or set `configId: "thought_level"`; `--model <selector> <effort>` / `/model <selector> <effort>` validates the pair atomically. Route labels format chosen effort in brackets (`deepdumb[low]`), alias-seeded default in parentheses (`deepdumb(low)`), and effortless routes bare. Every durable policy mutation (`/model`, `/child`, `/effort`, `/persona`, rebind/hop, admission flags) performs one whole readback of `configOptions` (`thought_level`, `model`, `child`, `persona`) before confirming; external changes detected on the gauge trigger the same readback.
- **Persona & role seeding (`/persona`, `--persona`, `--system-prompt`)**: `--persona <name|none>`, `PLURNK_CLIENT_PERSONA`, or `PLURNK_PERSONA` calls `session/set_config_option` (`configId: "persona"`) before explicit `--model`/`--effort` overrides so persona defaults apply when `--model`/`--effort` are omitted. `--system-prompt <text|@file>` passes `systemPrompt` (`mode: "append"`) on `session/new` (suppressing ambient `PLURNK_CLIENT_PERSONA`/`PLURNK_PERSONA`, or exiting `64` when paired with `--persona`). `/persona` and `plurnk persona` inspect, select, or clear (`none`) `configId: "persona"`, with Term tab-completion from the session's `persona` config option.

### §cli-session-status 1.3 Session Status and Gauge

```
[🔥 ][<project folder> ] [<Term place> ] [⚡ ]<glyph>  · <model> · <wall> · ↓<input> ↑<output> · $<usd> · <doing> [· 🐜<children> [<child>]] [· 🚦 <gated>] [· 📨 <waiting>] [· 🧮 <percent>%]
```

| Segment | Contract |
| --- | --- |
| YOLO lead, project folder & place | In Term mode, `🔥 ` leads at the first left when local YOLO or `mode: "accept"` is active, followed by `snapshot.plurnk.workspace.projectLabel` (omitted when headless or equal to workspace name in Term), then `[<workspace>/<lineage>(<loop>/<turn>)]` with `~` on the bound session. Term footer uses muted color role ({§cli-color-policy}) and truncates with `…` to terminal width on a single line rather than wrapping. |
| Glyphs (`⚡`, `<glyph>`) | `⚡` leads when the last session observation ended in failure (cleared on next command/prompt). Lifecycle glyphs: `⏳` queued, `⌛︎` running, `💤` parked, `⏹️` complete, `🛑` cancelled, `❌` failed (two spaces after last glyph). |
| Clock, wait & preparation | Ticks once per second during unfinished loops (from prompt send, `status.claimedAt`, or attachment), freezes on settlement, and is omitted on untouched `idle` sessions with zero turns. When `_plurnk_telemetry` reports `engine:turn` `turn_queued`, shows `⏳` and `queued (#<pos>/<depth>) <elapsed>` until lane admission (`turn_awaiting_model`). Parked with `status.waitUntil` shows `updates in <remaining>` then `updates due`. `_meta.plurnk.workspace.preparation` shows family, alias, phase, and elapsed time. |
| Spend (`↓<in> ↑<out> · $<usd>`) | From `snapshot.plurnk.status.spend` across session and descendants (`582k`, `1.2M`; `$3,333.3333`). Partial unknown totals append `+ ?`, wholly unknown renders `$?`, zero cost hidden. |
| Children (`🐜`), gates (`🚦`), inbox (`📨`), streams | `🐜 <count> [<child>]` from `status.descendants` or `state_update.background` (`subagent`) alive direct children (hidden when `0`). `🚦 <n>` counts tree sessions awaiting a gate/proposal/interaction. `📨 <n>` counts unread accepted messages in `status.inbox`; messages left unread when a watched loop concludes emit `client:message:message_unread`. Open streams in `state_update.background` (`terminal` / `tool_call`) hold their historical launch row until conclusion. In Term mode, while a loop is active `#live` reserves 3 reasoning lines and 1 activity line directly above the composer (collapsing to `0` lines when idle); open runtime streams that survive past their opening turn (`<glyph> <op> <aside> <elapsed>` when a non-degenerate aside is present, else `<glyph> <op> (<target>) <elapsed>`) and active child sessions (`<glyph> <worker> <elapsed>` from `work`, `fork`, `bare`, `subagent_update`, `status.descendants`, `state_update.background`) project onto that single dim activity line (trimming long stream asides before overflowing to ` · +N more` within `columns`) at 1 Hz, never displaying synchronous verbs (`read`, `find`, `edit`, `copy`, `move`, `note`, `send`, `done`, `fail`, `wait`, `kill`). |

---

## §cli-output-channels 2. One-Shot Mode and Five-Stream Output Channels

- **Prompt prefixes**: `? <question>` requests local proposal review for that loop; `: <text>` forces literal prompt treatment; `! <command>` executes via `op.exec` (`sh`), streaming `stdout`/`stderr` verbatim and exiting `0` (200 with zero `exitCode`), `3` (499), `4` (nonzero `exitCode`, $\ge 400$ status, or parse refusal), or `64` (empty command after `!`).
- **Prompt `@<path>` & `$<skill>` references**: Tokens `@<path>` at prompt start or after whitespace (trailing `.,;:!?)` trimmed) that name an existing regular file under the bound workspace's `projectRoot` project onto `openPaths` as workspace-relative paths while keeping prompt text unchanged. Tokens `$<skill>` at prompt start or after whitespace/opening punctuation (`(`, `[`, `{`, `,`; trailing `.` trimmed when unmatched) that match an advertised `{ type: "skill" }` entry in the session's `availableCommands` serialize as inline ACPv2 `{ type: "skill", name }` `ContentBlock`s interleaved with surrounding `{ type: "text", text }` blocks (leaving unmatched `$` tokens such as shell variables untouched as plain text).
- **Five-stream POSIX descriptor contract (`fd 0..4`)**:

| Slot | Stream | Contract |
| --- | --- | --- |
| `fd 0` | `stdin` | User prompts, `/` slash commands, `!` shell commands, `?` review prompts, `: ` literal prompts, `...` loop injections, and fenced MCP expression blocks. |
| `fd 1` | `stdout` | **Product only.** Text mode: delivered assistant responses verbatim in operation order, and `/` or subcommand outputs. `--json` mode: one complete JSON document (`schemaVersion`, `sessionId`, `loopId`, `messageId`, `stopReason`, `state`, `finalStatus`, `timedOut`, `turnCount`, `wallMs`, `workspace`, `session`, `turns: [{turnId, ops: [{id, op, origin, status, scope, coordinate}]}]`, `notices`, `response`, `usage` with `accounting.costUsd` as exact decimal string or `null`, `curationWeight`/`curationBudget`, `contextTokens`/`contextCapacity`, `problem: null` when `finalStatus < 400` or RFC 9457 `ProblemDetails` when `finalStatus >= 400`, and `configOptions`), or `{"schemaVersion":6,"problem":ProblemDetails}` on pre-admission failure. Op bodies are never inlined in `--json`. |
| `fd 2` | `stderr` | **Errors only.** RFC 9457 `ProblemDetails` and `error`-level diagnostics (plus one-shot TTY trace/menus when applicable). |
| `fd 3` | `events` | **Discrete session telemetry (NDJSON)** when `fd 3` is open (`fstatSync(3)` or in-process stream): `session_bound` (carrying `configOptions`, `availableCommands`, bounded `history` slice, and untruncated `prompts` list for composer recall), `user_message_chunk`, `agent_message_chunk`, `tool_call_update`, `terminal_update`, `terminal_output_chunk`, `usage_update`, `state_update`, `config_option_update`, `available_commands_update`, `replay_complete`, `prompt_suggestions_update`, `cursor_update`, `subagent_update`, `session_message`, `notice` (`info`/`warn`), `composer_updated`, and gate events (`permission_request`, `elicitation_request`, `gate_resolved`) with 8-hex-char `id` hash. |
| `fd 4` | `reasoning` | **Model reasoning stream (UTF-8)** when `fd 4` is open: raw `agent_thought_chunk` text flushed with trailing `\n` when the turn's reasoning retires. |

- **Partial & interrupted records**:

| Condition | Contract |
| --- | --- |
| Mid-loop connection or decode cutoff | Retains all rows, `response` text, and `notices` already observed in the loop without reconnecting or replaying the prompt. If a daemon terminal arrived (`turnSettled`), its `finalStatus` and `usage` remain authoritative; otherwise an observed `reportedProblem` supplies `finalStatus` (or `502 https://problems.plurnk.xyz/client/transport/terminal-missing`), `usage` is `null` (never fabricated from intermediate `usage_update`), and CLI exits `4`. |
| Pre-admission failure | Emits `{"schemaVersion":6,"problem":ProblemDetails}` on `stdout` in `--json` mode or renders Problem title/detail/recovery on `stderr` in text mode. |
| `SIGINT` / `SIGTERM` interruption | Sends `session/cancel` for the bound session (waiting up to `PLURNK_CLIENT_CANCEL_GRACE_MS` for the terminal record; a second signal aborts the wait), flushes one complete record (`client/transport/terminal-missing` `502` with `usage: null` if no daemon terminal arrived), and exits `130` (`SIGINT`) or `143` (`SIGTERM`). |

- **Exit codes**:

| Exit Code | Meaning |
| ---: | --- |
| `0` | Loop terminated successfully (`finalStatus === 200`), or clean Term/REPL shutdown. |
| `1` | Runtime, connection, authentication, or action error before or outside loop settlement. |
| `2` | Session tree exhausted its model-call budget (`hitMaxTurns === true`). |
| `3` | Loop terminated with cancellation (`finalStatus === 499`, including `--timeout-ms` which sets `"timedOut": true`). |
| `4` | Loop failed (`4xx`/`5xx` terminal status other than `499`), mid-turn stream cutoff without settlement, or failed `plurnk script` / `! <command>`. |
| `64` | Usage or flag validation error (missing prompt, unrecognized flag, invalid switch value, missing project root). |
| `130` / `143` | `SIGINT` / `SIGTERM` interruption. |

---

## §cli-repl-mode 3. REPL Mode and Term Viewport

- **REPL mode (`--repl` / `PLURNK_CLIENT_REPL=1`)**: Binds workspace and session, restores up to `PLURNK_CLIENT_HISTORY_ENTRIES` history items, and emits `session_bound` on `fd 3`. Reads `fd 0` (`stdin`) supporting bracketed paste (`\x1b[200~...\x1b[201~`), multiline fenced MCP expression blocks (```` ```<info> ```` / ```` ~~~<info> ```` $\to$ `op.exec`), direct `plurnk.<tool>(...)` MCP expressions (and tolerated `await plurnk.<tool>(...)` $\to$ `op.exec`; `: <text>` forces prompt dispatch), trailing `\` line continuation, slash commands, `/import <path>` (stages file into composition buffer and emits `composer_updated` on `fd 3`), and `/editor` (`$VISUAL`/`$EDITOR` fallback `vi`). Gate commands in REPL require `@<id>` (`8`-hex-char hash from `fd 3`; stale hashes fail `404` on `fd 2`): `/approve @<id> [optionId]` (`/accept`), `/reject @<id> [optionId]`, `/cancel @<id>`, `/edit @<id> <body...>`, `/answer @<id> <json-or-text>`, and `/review`; resolution emits `gate_resolved` on `fd 3`. `SIGINT` during an active loop or pending gate cancels it without exiting; `SIGINT` while idle clears staged `/import` buffer or exits `0`.
- **Term mode (`pi-tui` viewport)**: Pure viewport over `[stdin, stdout, stderr, events, reasoning]` preserving native terminal scrollback. `repl-session.ts` owns the 5-stream POSIX contract (`fd 0..4`) as the public CLI/REPL telemetry boundary, while `SessionPresenter` projects raw `fd 3` NDJSON events into `PresentationFrame`s rendered by `TermSurface` (`@earendil-works/pi-tui` `TuiMainScreen`, `Container`, `Text`, `Spacer`, `Editor`, `SelectList`). `Enter`, `Ctrl+Enter`, and `Super+Enter` submit the composer (`Shift+Enter` and `Ctrl+J` insert newlines). Tracks focused gate from `fd 3` so bare `/approve`, `/accept`, `/reject`, `/cancel`, `/edit`, and `/answer` automatically target the focused `@<id>`. `Esc` in inline review returns focus to composer preserving draft; `Esc` in composer cancels in-flight dispatch (`user_escape`) or clears idle draft; `Ctrl-C` cancels in-flight dispatch (waiting up to `PLURNK_CLIENT_CANCEL_GRACE_MS` for terminal record, else `turns unknown`) and a second `Ctrl-C` (or idle `Ctrl-C`, `EOF`, `/quit`) exits `0` printing a shell-safe resume command.

### §cli-interactive-command-discovery 3.1 Interactive Command Inventory, POSIX Artifacts, and Path Completion

| Group | Verbs |
| --- | --- |
| Inspect | `/help /storage /models /workspaces /sessions /loops /loop` |
| Policy | `/model /child /effort /persona /mode /yolo` |
| Workspace | `/workspace /rename /share /rollback /session /fork /parent /enter /older /newer` |
| Functionality | `/mcp /skills /personas /members /env /schedule` |
| Compose | `/import /script /editor /learn` |
| Review | `/review /approve /accept /reject /cancel /edit /answer` |
| Session | `/login /logout /stop /quit /update` |

- **POSIX artifacts & `/help` shortcut reference**: `dist/posix/man/plurnk.1` (dated by source commit `%cs`, no wall-clock timestamp), `dist/posix/completions/{plurnk.bash,_plurnk,plurnk.fish}`, `dist/posix/applications/plurnk.desktop` (`Exec=plurnk web --app`, action `open-browser` → `Exec=plurnk web`), and `dist/posix/icons/hicolor/{scalable/apps/plurnk.svg,192x192/apps/plurnk.png,512x512/apps/plurnk.png}` derive from the single command/usage inventory and icon assets (`npm run build:posix`); bare `/help` prints the command index followed by the platform-aware keyboard-shortcut reference (`⌘` on macOS, `Ctrl` elsewhere). `plurnk completion <bash|zsh|fish>` prints the script to `stdout` without daemon contact; `npm run test:posix` validates with `mandoc`, `bash`, `zsh`, `fish`, `shellcheck`, and `desktop-file-validate`.
- **Filesystem, skill & suggestion completion**: `/import`, `/script`, `/env import` resolve against client launch directory; `@file` and `/members discover|add` resolve against bound workspace root; bare or `file:///` expression targets resolve against workspace `/`; other schemes produce no local filesystem suggestions. `$<skill>` tokens trigger completion from advertised `{ type: "skill" }` entries in `availableCommands` (`session_bound` and `available_commands_update`). When an ACPv2 agent emits `prompt_suggestions_update` while the session is idle, Term displays the lead suggestion in the empty-composer placeholder (`→ <suggestion> (Tab)`) and completes or opens the suggestion picker on `Tab` when the composer is empty, clearing suggestions when a turn starts.

### §cli-sessions-topology 3.2 Session Topology, Loops, History, and Active Loop Admission

- **Topology & hops**: One ACP stream binds one session, requesting `_meta.plurnk.descendants` delegation observation on `session/new`, `session/resume`, and `session/prompt` requests. Term's status/prompt place prefix uses the canonical web-aligned address `[/~/<workspace>#<session>]` (and `[/~/<workspace>#<session>(<loop>/<turn>)]` once turns exist). `/session <name>` binds or creates `<name>`; `/session` prints the canonical place (`session: recheck [/~/main#recheck]`); `/fork [name]` calls `session/fork` and binds the child; `/sessions` renders the parent/child forest (`●` bound, `○` others, lifecycle marks, `🚦 n` gate counts). Tree hops re-read `workspace.sessions` and rebind: `Alt-h` / `/parent`, `Alt-l` / `/enter` (newest child), `Alt-j` / `/older`, `Alt-k` / `/newer` (`Alt-?` opens `/help`). `/rollback <loop>/<turn>/<item>` calls `session.rollback { to }`.
- **Loops (`/loops`, `/loop [n]`)**: `/loops` lists the bound session's loops oldest first (`<n>: [<sender>: ]<first line>[…] [<glyph>]`). `/loop [n]` fetches `session.loops` (falling back to `log.read` when `updates` are absent) and renders loop `n` (or current loop) under `── loop n ──`.
- **Session history on attach & reconnect**: Both initial session attach and mid-session auto-reconnect synchronize via `session/resume` with `replayFrom: { type: "start" }`, bounded by the agent's terminal `replay_complete` `SessionUpdate`. `AcpSession.applyUpdate` idempotently deduplicates replayed messages, tool calls, and terminals by durable identity (`id`, `_meta.plurnk.coordinate`, `_meta.plurnk.id`), materializing any turns missed while disconnected without duplicating already-rendered items or suppressing concurrent live updates. `session_bound` renders the `PLURNK_CLIENT_HISTORY_ENTRIES` transcript tail while populating Up-arrow composer recall from the session's `PLURNK_CLIENT_HISTORY_ENTRIES` user `prompts` history (independent of tool-call volume). Replayed entries do not count as live turns or fresh spend.
- **Active command admission**: During an active loop, inspect/Functionality/policy commands, `/help`, `/import`, `/editor`, `/yolo`, `!`, fenced MCP expression blocks, `/script`, `/stop`, `/quit`, and gate responses remain reachable; plain prompts and `...` inject into the running loop (`session/prompt`, observing `enqueued_new_loop` via `session/resume` observation); `?` or `:` prefixes are refused with an explanation; navigation commands (`/workspace`, `/rename`, `/session <name>`, `/fork`, hops) are refused until the active loop settles.

### §cli-configuration-source 3.3 Workspace Functionality Controls (MCP, Skills, Personas, Members, Env, Schedule)

Subsystem listings (`mcp`, `skills`, `personas`, `schedule`, `members`, `env`) append `source=<provenance.source>` when supplied by the daemon, accept uniform collection browsing flags (`list [query] [--query <q>] [--state <state>] [--origin <origin>] [--offset <n>] [--limit <n>]`, or implicit list flags directly after the family name) and discovery cursor pagination (`discover ... [--cursor <token>] [--limit <n>]`), and render pagination footers (`Showing X–Y of Z (next: --offset N)` / `Showing N[ of T] (next: --cursor <token>)`) when sliced or paged. `mcp`, `skills`, and `personas` accept `--scope workspace|service` (defaulting to `workspace`); `env` accepts `--scope session|workspace|service` (defaulting to `session`). Every family except `members` supports `replace` with `add` arguments (`{service,workspace}.<family>.replace` / `session.env.replace`).

| Family | Commands & ACP v2 Mapping |
| --- | --- |
| `/mcp` / `plurnk mcp` | `[--scope workspace\|service]` `list [options]`, `discover [query] [--cursor <c>] [--limit <n>]` (empty query browses the MCP Registry), `add <alias> <command\|url> [args...]`, `replace`, `enable`, `disable`, `remove`, `secrets [list [alias] \| set <alias> <KEY=VALUE...> \| unset <alias> [KEY...]]` (`{service,workspace}.mcp.secrets.{list,set,unset}`), `skills [alias]`, `complete <alias> ...`, `oauth <alias> [callback-url]`. Automatic OAuth binds an IPv4 loopback listener (RFC 8252 §7.3, deadline `PLURNK_CLIENT_OAUTH_TIMEOUT_MS`, cancellable via `/stop`, `Escape`, or `Ctrl+C` in Term/REPL), calls `{service,workspace}.mcp.oauth.begin { alias, redirectUrl }`, opens the browser, validates exact `Host`/path/`state` on one `GET`, forwards to `{service,workspace}.mcp.oauth.complete { alias, callbackUrl }` (surfacing Problem `diagnostic` and `recovery` on failure and naming the alias and `PLURNK_CLIENT_OAUTH_TIMEOUT_MS` on timeout), and prints `"Sign-in accepted; tools awaiting activation."` |
| `/skills` / `plurnk skills` | `[--scope workspace\|service]` `list [options]`, `discover <source> [--query <q>] [--cursor <c>] [--limit <n>]`, `add <name> <source> [--ref <ref>]`, `replace`, `enable`, `disable`, `remove` (`{service,workspace}.skills.*`). Preserves digit-leading and Unicode skill names. |
| `/personas` / `plurnk personas` | `[--scope workspace\|service]` `list [options]`, `discover [source] [--query <q>] [--cursor <c>] [--limit <n>]`, `add <name> [--source <src>] [--body <text>] [--model <sel>] [--effort <lvl>] [--description <desc>]`, `replace`, `enable`, `disable`, `remove` (`{service,workspace}.personas.*`). |
| `/members` / `plurnk members` | `list [options]`, `discover <path\|glob> [--limit <n>]`, `add <glob...>`, `enable <glob>`, `disable <glob>`, `remove <glob>` (`workspace.members.*`). Definitions are gitignore-style globs (leading `!` excludes). |
| `/env` / `plurnk env` | Defaults to `session.env.*` (`--scope workspace\|service` selects `workspace.env.*` or `service.env.*`): `list [options]`, `discover [query] [--source <src>] [--cursor <c>] [--limit <n>]`, `add <NAME> <value>`, `replace`, `set <NAME>=<value>`, `unset <NAME>`, `enable`, `disable`, `remove`, `import <path>` (dotenv file). At invocation admission and workspace/session switch on root sessions, persists client env configured via `PLURNK_CLIENT_ENV_INHERIT` / `--env-inherit`, `PLURNK_CLIENT_ENV_EXCLUDE` / `--env-exclude`, `PLURNK_CLIENT_ENV_<NAME>`, and `--env <NAME>[=<value>]` (and passes them on `!` commands). |
| `/schedule` / `plurnk schedule` | `list [options]`, `show <alias>` / `inspect <alias>`, `discover [rule] [--cursor <c>] [--limit <n>]`, `add` / `replace` (prompt schedules `<alias> <session> <rule> <prompt...>` or `--target`/`--persona`/`--prompt`, and scripted macros `--step <server>.<tool> ['<json>'] [--aside <label>]` or `--run '<json>'`, with `--manual` / `--once` / `--rule <rule>` and `--catchup` / `--no-catchup`), `run <alias>` (renders per-step `results` receipts and `409 already-done` reopen hint / `409 already-running`), `done <alias>`, `reopen <alias>`, `enable <alias>`, `disable <alias>`, `remove <alias>` (`workspace.schedule.*`; interactive family slash commands tokenize quoted arguments). |

---

## §cli-rendering 4. Rendering, Row Sources, and Log Entry Format

- **Presentation loading**: Help/version, plain/JSON CLI, and state commands do not initialize `pi-tui`, Markdown, or Mermaid; `render` loads only the Markdown/diagram renderer without contacting a daemon.
- **Row sources**: Drawn from ACP parts carrying `_meta.plurnk` (`id`, `coordinate`, `session`, `origin`, `op`, `source`, `address`, `signal`, `status`, `attrs`). Model operations reserve their chronological `L/T/S` coordinate slot when `pending` or `in_progress` `tool_call_update` arrives and materialize in place when `completed` or `failed` arrives (terminal `state_update: "idle"` aborts in-flight calls as `failed` only when `status >= 400`, never fabricating `completed` rows); replies and body-bearing `wait` arrive as `agent_message_chunk`; arrivals as `user_message_chunk` (`published: false` replay chunks are not drawn as rows); bodies by reference (`resource_link` content blocks) are fetched with the connection's OAuth bearer credential before drawing. Missing receipts or unreadable facts fail with `result-invalid`.
- **`log/entry` line format**:

```
<label> (<target>) [<scope>] [<pattern>] [{<n>|<field,...>}] [<aside>] [— <outcome>]
```

- **Operation glyphs & verdicts**: `note` `🗒️`, `find` `🔍`, `read` `📖`, `edit` `📝`, `copy` `🖨️`, `move` `📦`, `kill` `🗑️`, `work` `🐜`, `fork` `🔱`, `bare` `☁️`, `wait` `⏳`, `send` `✉️`, `done` `🐹`, `warn` `⚠️`, `fail`/error `⛔` (delivered `fail` reply `❌`), `info` `📌`, runtimes `⚙️ <runtime>`. Bold green below 400 (and 200 stream conclusion), bold red at $\ge 400$ (preserving deduplicated `problem.title`, `problem.detail`, `problem.diagnostic`, and `problem.recovery`). Over-budget notices (`engine:capacity` / `budget_exceeded`) render green/dim as `📌 — curating context`. `{n}` shows returned items/lines on `read`/`find` and collapsed contiguous fan-out groups (`attrs.fanout`); `{field,...}` shows top-level JSON argument field names on non-script runtime tool calls. Lineage rows indent 2 columns (`🐜 <name>`); observed descendants indent 2 columns per generation. Body previews (`edit`, `work`, `fork`, and undelivered `send`/`done`/`fail`; never runtime executions) show `PLURNK_CLIENT_PREVIEW_LINES` lines indented 4 columns in dim text (`… +N lines · <address>`); runtime executions render as single-line receipts without request-body or stream-output previews. `note` blocks render whole in dim Markdown at column zero. ACP `plan_update` and `plan_removed` notifications update `AcpSession` transcript state without emitting duplicate waterfall rows, since every tool call renders its `<aside>` inline.
- **Per-loop summary line**: `<lead><tag> · <N> turns · <wall>ms · ↓<input> ↑<output> [· cur <percent>/<budget>] [· ctx <percent>/<capacity>] [· loop $<usd>]` (`🎯 ` on `done`, Riding the `🐹` lead line when a `200` loop ends with a delivered `🐹` reply; `strike-out` on `engine/rails/strike-threshold`). Full packets, raw JSON-RPC frames, `_plurnk` `emission` `read` rows, and intermediate `stream/event` updates are never rendered in the waterfall.

### §cli-markdown-projection 4.1 Markdown Projection, Render Filter, Reasoning, and Delivered Messages

- **Markdown & Mermaid projection**: Term delegates GFM, box-drawn tables, and Unicode LaTeX math to `pi-tui` at container width via an instance-local adapter (`src/markdown.ts`). `mermaid` fences render as Unicode diagrams within `PLURNK_CLIENT_MERMAID_TIMEOUT_MS` (retrying with transposed flowchart direction if too wide, or falling back to source under `💻 mermaid — diagram failed to render` / `💻 mermaid — rendered width <W> exceeds <V>`).
- **Local rendering filter (`plurnk render --width <columns>`)**: Daemon-free Unix filter reading Markdown from `stdin` and writing width-bounded plain Unicode to `stdout` (`plurnk render --help` is the capability probe).
- **Provider reasoning & response order**: Term orders operation history, a dim `💭` 3-line rolling reasoning ticker (reserving 3 reasoning lines + 1 active streams/sessions line while the loop is active so the composer does not jump, advancing reasoning in whole line chunks as lines complete, and retiring when the turn or loop settles), and delivered responses.
- **Delivered messages (`send`/`done`/`fail`/`kill`)**: `entry.tx.body` (`{ raw, json }`). CLI emits `raw` verbatim on `stdout` (`--json` puts aggregated `response` in the output record). Term renders `200` `send`/`done` under muted `🐹` (or `[<actor>]` when responding to a named exterior or worker actor rather than the local operator, and `fail` under `❌`; inbound prompts from a named exterior actor render `[<actor>]` in place of `🎤`) with loop metrics on the lead line and column-zero Markdown (or 2-space indented JSON) body.

### §cli-color-policy 4.2 Palette, Colour Policy, Light/Dark Grounds, Titles, and Attention

- **Palette & colour policy (`src/color.ts`)**: `--color` / `PLURNK_CLIENT_COLOR` (`always`, `auto`, `never`, else exit `64`). Precedence: client choice `always`/`never` $\to$ nonempty `NO_COLOR` (off) $\to$ nonempty `FORCE_COLOR`/`CLICOLOR_FORCE` (on) $\to$ `CLICOLOR=0` (off) $\to$ TTY and `TERM != dumb`. Raw one-shot answers, JSON, completions, help/version, and `plurnk render` never receive ANSI styling.
- **Light & dark grounds**: Pivots fixed 256-colour roles (`Important` 141/97, `Warning` 172/130, `Muted` 145/60) from first known source: OSC 11 background luminance $\to$ DEC mode 2031 $\to$ `COLORFGBG` (0–6,8 dark; 7,9–15 light) $\to$ dark default.
- **Terminal conveniences & attention**: `http(s)://` URLs wrap in OSC 8 hyperlinks when colour is on (Plurnk schemes never do; model text is sanitized of escapes first). Term sets window title `plurnk · <workspace>[ · <session>]` with XTWINOPS 22/23 push/pop. With `--bell` / `PLURNK_CLIENT_BELL=1`, writes `BEL` on `reply` (200), `stopped` (external 499), `failed`, or first waiting `review` / `question`.

---

## §cli-inline-review 5. Proposal Review, Ownership, Tool Acceptance, and Questions

- **Session ownership & `--auto`**: Session attachment and prompt requests (`session/new`, `session/resume`, `session/prompt`) declare `_meta.plurnk.interactive`, `_meta.plurnk.tools` (`question`, `mcp_input_required` in TTY Term; none in one-shot or `--auto`), `_meta.plurnk.descendants`, and `_meta.plurnk.control`. Concurrent session streams share one local resolver per gate (`session/request_permission` and `elicitation/create`), withdrawing with `settled elsewhere` on `$/cancel_request` or `409 interrupt-not-pending` if another peer or the daemon settles it first; passive subcommand clients without gate handlers reject incoming permission and elicitation requests rather than cancelling pending gates. Review titles name non-bound asking sessions and `expiresAt` deadlines (`proposal edit a.ts · from helper · decide by 14:32`).
- **Interactive review & inline queue**: One-shot TTY menu prints colored udiff to `stderr` (`[a]ccept · [e]dit · [r]eject · [c]ancel`). Term queues pending proposals and questions in main-buffer `pi-tui` controls (auto-focusing when composer is empty, selecting `Accept`/`Edit`/`Reject`/`Cancel` on `y` or `a` / `e` / `n` or `r` / `c` and confirming on `Enter`, `Ctrl+Enter`, or `Super+Enter`, preserving draft on `Esc`, reopening oldest via `/review`).
- **YOLO, configured acceptance & fail-closed headless**: Precedence: `?` prompt prefix (passes `_meta.plurnk.proposalPolicy: "review"` and always reviews; bare `?` prints `/help`) $\to$ durable session `mode: "accept"` or one-shot `--yolo` / `PLURNK_CLIENT_YOLO=1` (passes `_meta.plurnk.proposalPolicy: "accept"` on one-shot runs and sets `configId: "mode"` to `"accept"` on Term/REPL attach; `/yolo` / `Shift-Tab` [both legacy `\x1b[Z` and Kitty CSI-u `\x1b[9;2u`, including during active review cards] toggles durable session `configId: "mode"` between `review` and `accept`, showing `yolo: off (Shift-Tab)` or `yolo: on` in startup header and `yolo: on (Shift-Tab) · ?review` in empty-composer shadow hint) $\to$ `PLURNK_CLIENT_ACCEPT_<runtime>=1` (with optional `PLURNK_CLIENT_ACCEPT_<runtime>_TOOLS` exact JSON array) $\to$ interactive review (or reject with `client_no_review_channel` when `stdin` is not a TTY).
- **Questions (`elicitation/create`)**: Term collects independent scalar, single-select (`enum` / titled `oneOf` with option descriptions), and multi-select (`type: "array"` with `items.enum` / titled `items.anyOf` toggled via Space/Enter) fields sequentially (rendering `other` as **Free response** on native `question` enums and submitting immediately when remaining fields are optional) or whole JSON objects for complex schemas, validating against the contracts JSON Schema validator before submission. One-shot and headless clients cancel delivered question requests via `{ action: "cancel" }`.

---

## §cli-subcommands 6. Subcommands and Script Invocation

Subcommands inspect or configure daemon state without running a model loop (`--json` emits structured output on `stdout`).

| Subcommand | Contract |
| --- | --- |
| `plurnk daemon [subcommand...]` | Resolves the installed `@plurnk/plurnk-service` entrypoint (`PLURNK_CLIENT_SERVICE_BIN`, local `node_modules/.bin`, `@plurnk/plurnk-service`, or `PATH`; `127` `client/daemon/not-installed` if absent) and forwards arguments, `stdio`, and exit code (`status` maps to `config`; `restart` stops and autostarts the background daemon). |
| `plurnk web [--app] [--print-url]` | Ensures the daemon is running/reachable via `ensureDaemonConnected`, derives the web UI URL (`/` or `/~/<workspace>[#<session>]` when `--workspace` is specified), prints it when `--print-url` is passed (no browser spawned), opens a standalone Chromium-family `--app=<url>` window when `--app` is passed (falling back to the default browser via `open`), or opens the default browser otherwise. |
| `plurnk share [<dest>] [--format sqlite\|digest-tar] [--workspace <name>]` | Streams a consistent WAL-safe whole-database SQLite snapshot (`format=sqlite`) or unredacted forensic digest (`format=digest-tar`, extracted into `<dest>` directory or saved as `.tar.gz`/`.tgz`) over authenticated `GET /share` (TCP/TLS or `AF_UNIX`), refusing to overwrite existing targets (`409 workspace/share-exists`) and emitting the unredacted-data notice. |
| `/learn [--scope project\|plurnk] [instructions]` | Interactive prompt-expansion slash command that submits a prompt instructing the model to consult `mcp:///plurnk/skills.json`, distill reusable session workflow into `.agents/skills/<name>/SKILL.md` (`project`, default when the workspace has a project folder) or `$XDG_CONFIG_HOME/plurnk/skills/<name>/SKILL.md` (`plurnk`, default on folderless workspaces), and verify it via the `skills` tool. |
| `plurnk models [search...]` / `/models` | Queries one bounded page from `models.list` (`--provider`, `--all`, `--offset`, `--limit`, defaulting to `10` models per page) without attaching a workspace; renders `selector / name / context / efforts / readiness` and pagination footer. |
| `plurnk update` / `/update` | Calls `service.update` (`_plurnk/action`) to refresh the cached model catalog and report package upgrade instructions when `PLURNK_SERVICE_UPDATEABLE=1`. |
| `plurnk storage [status\|reclaim]` / `/storage` | Calls `service.storage.status` (`refresh: true`, optional `--workspace`) or `service.storage.reclaim` (`_plurnk/action`) to inspect quota/breakdown or trigger non-destructive SQLite/WAL reclamation. |
| `plurnk workspace list` | Calls `workspace.list`; renders `name / project_root / created` (`(headless)` for `null` root). |
| `plurnk workspace sessions <name>` | Lists `workspace.sessions` (`name\tlifecycle`) for workspace `<name>`. |
| `plurnk workspace delete <name> [--delete-files\|--keep-files]` | Calls `workspace.delete` (`_plurnk/action`) to permanently delete a quiescent workspace, optionally deleting or keeping project files on disk, and reports reclaimed bytes. |
| `plurnk log read` | Calls `log.read` (`--session`, `--loop`, `--turn`, `--since`, `--limit`); renders trace lines `[<status>] <origin> <op>[<sub>] <path> <scope>` or JSON `entries`. |
| `plurnk config [<id> [<value>]]` | Reads or updates session `configOptions` (`mode`, `model`, `thought_level`, `persona`, `child`); exits `64` (`client/usage`) on an unknown `<id>` (pointing daemon config subcommands to `plurnk daemon config`). |
| `plurnk effort [level]` | Reads or updates `thought_level` on `configOptions` via `session/set_config_option`. |
| `plurnk persona [name\|none]` | Reads, selects, or clears `persona` on `configOptions` via `session/set_config_option`. |
| `plurnk script <file>` | Submits `<file>` via `op.exec` on the resolved workspace/session, retaining binding across proposal resumes; exits `0` on success or `4` on failed operation. |

---

## §cli-problems-and-notices 7. Problems, Notices, OAuth Credentials, and Stream Events

- **Problems & Notices**: Client Problems use `https://problems.plurnk.xyz/client/<kind>` (JSON mode outputs `{"schemaVersion":6,"problem":ProblemDetails}`). Notices (`warn` `⚠️`, `error` `⛔`, `info` `📌`) and Problems (`❌`) render flush-left in the waterfall or on `stderr` (`ContentOffset` as `L<line> col<column>`), keeping `stdout` strictly for delivered product.

| Problem Type URI | Status | Condition |
| --- | ---: | --- |
| `https://problems.plurnk.xyz/client/usage` | 400 | Invalid flag, missing argument, or invalid interactive slash-command syntax (CLI exits `64`). |
| `https://problems.plurnk.xyz/client/unknown-command` | 400 | Unrecognized interactive `/` command. |
| `https://problems.plurnk.xyz/client/gate-not-found` | 404 | Interactive gate command (`/approve`, `/reject`, `/cancel`, `/edit`, `/answer`) named an unknown or already-settled `@<id>` hash. |
| `https://problems.plurnk.xyz/client/editor-unavailable` | 500 | External `$VISUAL` / `$EDITOR` invocation failed or returned nonzero during `/editor`. |
| `https://problems.plurnk.xyz/client/command-failed` | 400 / 500 | Interactive command or `_plurnk/action` call failed. |
| `https://problems.plurnk.xyz/client/exec-failed` | 400 / 500 | Direct `! <command>` or fenced MCP expression block (`op.exec`) failed. |
| `https://problems.plurnk.xyz/client/prompt-failed` | 500 | Prompt turn or auto-recovery reconnect failed. |
| `https://problems.plurnk.xyz/client/transport/terminal-missing` | 502 | Stream closed or was interrupted before a terminal `state_update` (`idle` / `failed` / `cancelled`) arrived. |

- **Credentials & browser sign-in (`src/credential.ts`)**: Local loopback `/acp` connections send no `Authorization` header unless a grant is stored for that origin in `$XDG_STATE_HOME/plurnk/grants.json` (`0600`). For remote OIDC / OAuth 2.1 endpoints (`plurnk login` / `/login`), the client fetches `${origin}/.well-known/oauth-protected-resource` (RFC 9728 `authorization_servers`, `client_id`, `scopes_supported`), discovers IdP endpoints from `${authServer}/.well-known/openid-configuration` with fallback to `${authServer}/.well-known/oauth-authorization-server` (RFC 8414), uses the advertised `client_id` directly or registers a public client via `registration_endpoint` (RFC 7591) when `client_id` is absent, runs PKCE (`S256`) browser sign-in via loopback callback (`PLURNK_CLIENT_OAUTH_TIMEOUT_MS`) requesting `scopes_supported` (defaulting to `"openid profile email"` for `openid-configuration` or `"acp"` otherwise), and persists the JWT bearer grant (`access_token` when a 3-segment JWT or `id_token` is absent, otherwise a 3-segment `id_token`) and optional `refresh_token` in `$XDG_STATE_HOME/plurnk/grants.json` (`0600`), refreshing expired or `401`-rejected grants automatically and revoking on `plurnk logout` / `/logout`.
- **Stream events (`stream/event`, `stream/concluded`)**: `stream/event` writes nothing; admitted executions (`200` started / `202` queued with `attrs.stream`) wait for `stream/concluded` and render once with their conclusion (`wakeAction` is never rendered as a row).

---

## §cli-conformance 8. ACP Client Conformance and Test Daemon Lifecycle

- **ACP client conformance**: `conformance/acp-client.json` exhaustively classifies every `_plurnk/action` residual-bridge action (`vm-workspace-bridge`, `bridge-until-acp-rfd` with upstream `rfd` target, or `generic`; zero unretired `retire-to-acp-method` actions) in the daemon's live schema-bearing discovery with evidence by dimension, enforced against `PlurnkActionMap` (`@plurnk/plurnk-acp/client` via `src/acp-client.ts`) and the contracts-owned ACP stream and lifecycle corpus, and its `acpV2` section exhaustively classifies `PROTOCOL_VERSION`, `AGENT_METHODS`, `CLIENT_METHODS`, and `SessionUpdate` guards from `@agentclientprotocol/sdk/experimental/v2/unstable`.
- **Watched dependency and floor freshness (`deps-waivers.json`)**: Standard SemVer direct dependencies (`dependencies`, `devDependencies`, `optionalDependencies`) use `^x.y.z` with no unwaived `||` unions or ad-hoc exact pins; `deps-waivers.json` records watched protocol/substrate requirements (`exact` for `@earendil-works/pi-tui`, `caret` for `@agentclientprotocol/sdk`), resolved lockfile version, `verifiedLatest`, `verifiedAt` (`budgetDays: 14`), `watchedFamilies`, `ownerVeto`, and attributed `{ reason, issue, lane }` waivers. `npm run deps:check` (`test:lint`) hermetically validates the manifest range grammar, lockfile, `allowScripts`, native prebuilds, and `conformance/acp-client.json` `acpV2` surface; `npm run deps:drift` (`.githooks/pre-push` and `release:gate`) enforces the verification age budget and verifies both manifest floors and lockfile resolutions against registry `latest`.
- **Test daemon lifecycle**: Deterministic tests launch the service via `@plurnk/plurnk-service/launch` with isolated `HOME`/`XDG_*` state roots and await `stop()` before removing temporary state; only the explicit live tier inherits operator configuration.
