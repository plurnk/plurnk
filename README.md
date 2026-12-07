# Plurnk

**The [Bitter Lesson](https://bitterlesson.ai/) applies to the harness, too.**

- **Perpetual Context.** Like a "perpetual stew" for your tokens, Plurnk
  discards compaction entirely in favor of ongoing, model-driven context
  curation.
- **Addressable Memory.** Observations, tool calls, and the model's own reasoning
  keep addresses it can read back and curate; its notes return every
  turn in its own voice.
- **Universal Patterns.** Your entire repo gets indexed on entry, letting the
  model explore and edit the project by regex, XPath, JSONPath, full text, and
  tree-sitter symbols.

![A Plurnk session across the Unix CLI, Plurnk Term, and Plurnk Web](https://raw.githubusercontent.com/plurnk/plurnk/main/docs/media/session.webp)

## Get started

Install on macOS or Linux via [Homebrew](https://github.com/plurnk/homebrew-tap) (`brew services start plurnk` optionally supervises the background daemon):

```sh
brew install plurnk/tap/plurnk
plurnk        # interactive terminal
plurnk web    # open browser UI (or `plurnk web --app` for a standalone window)
```

Or install on Linux, macOS, or Windows via WSL2 with the POSIX installer (`git`
plus `curl` or `wget`; installs both `plurnk` and `plurnk-service`, reusing
Node.js 26+ on `PATH` when available or installing an isolated SHA-256-verified
Node.js 26 runtime under `~/.local/share/plurnk/node`; registers a `Plurnk`
desktop launcher on Linux and WSLg unless `PLURNK_INSTALL_DESKTOP=0`, and stages
system packages via `PREFIX=/usr DESTDIR="$pkgdir"`):

```sh
curl -fsSL https://raw.githubusercontent.com/plurnk/plurnk/main/install.sh | sh
```

If you already have Node.js 26+ and npm installed, install directly from npm (or run without installing via `npx @plurnk/plurnk`):

```sh
npm install -g --ignore-scripts @plurnk/plurnk
```

For self-hosted servers and homelabs, run [`docker compose up -d`](https://github.com/plurnk/plurnk-service/blob/main/docker-compose.yml) from [`plurnk-service`](https://github.com/plurnk/plurnk-service); for Dev Containers and GitHub Codespaces, reference [`devcontainer/plurnk`](devcontainer/plurnk/devcontainer-feature.json).

Give it a task in ordinary language. The model drives workspace operations
through a single universal `mcp` tool; you do not need to learn its schemas to
use Plurnk. Choose a model [below](#models) if none is selected yet.
The first launch starts the included service, which keeps running for later
sessions ([Service](#service)). Each project folder maps to its own persistent
workspace (`--workspace` and `--session` override). Plurnk Term returns to session
`session1` and its history; unless `--session` is given, each one-shot prompt runs
in a new session of its own (reported in `--json` output and on `fd 3` events).

Proposals require review by default (`PLURNK_CLIENT_YOLO=0`); press `Shift+Tab`,
run `/yolo`, or pass `--yolo` to accept them automatically (`? <prompt>` forces
review for one prompt, and `! <command>` runs a shell command directly).

## How it works

Plurnk is an agentic virtual machine: each turn the model emits parallel calls
through one universal `mcp` tool, the machine executes them against one address
space and journals the results, and the model reads the journal and emits the
next. Files, tools,
delegated sessions, and the model's own past all carry addresses; one selection
algebra reaches every one of them; the edges speak ACPv2, MCP, and Agent Skills.
Read the full argument in
[MANIFESTO.md](https://github.com/plurnk/plurnk-service/blob/main/MANIFESTO.md).

This repository provides the `plurnk` CLI and **Plurnk Term** for **Plurnk Service**
([`@plurnk/plurnk-service`](https://github.com/plurnk/plurnk-service)), alongside its
built-in **Plurnk Web** browser and PWA client ([`@plurnk/plurnk-web`](https://github.com/plurnk/plurnk-web)).
Workspaces, sessions, and history live in the daemon independently of any
attached local or cloud client.

## Models

Supply a provider API key via the encrypted service store (`plurnk daemon config set DEEPSEEK_API_KEY`),
in the browser interface (`plurnk web`, `/settings/models`), or in the daemon's
environment (`export DEEPSEEK_API_KEY="your-api-key"` before the daemon starts).
Keys stored via `plurnk daemon config set` or `/settings/models` take effect
immediately without restarting the daemon; shell-exported environment variables
require starting or restarting the daemon (`plurnk daemon restart`).
In Plurnk Term, `/models` lists models with configured credentials and
`/model <provider/model>` selects one. You can also launch with
`--model=<provider/model>`; aliases are optional.

To set a default for new sessions, store `PLURNK_MODEL` via
`plurnk daemon config set PLURNK_MODEL deepseek/deepseek-v4-flash` or add it to
`~/.config/plurnk/.env` (`$XDG_CONFIG_HOME/plurnk/.env` when set):

```dotenv
PLURNK_MODEL=deepseek/deepseek-v4-flash
```

Reload `.env` changes with `plurnk daemon reload` (or `plurnk daemon restart`
for changed startup listener settings); existing sessions retain their
selection. See [model configuration](https://github.com/plurnk/plurnk-service/blob/main/plurnk-providers/README.md#configure-a-model)
for local endpoints and tuning.

## Service

`plurnk` attaches to the service at `http://127.0.0.1:1066/acp` (`PLURNK_HOST`
and `PLURNK_PORT` move it), starting the installed `plurnk-service` there when
nothing listens. The service keeps running after the client exits and serves
every later session, with one database, `~/.local/share/plurnk/plurnk.db`, and
its log in `~/.local/state/plurnk/service.log`. Manage it with `plurnk daemon <start|stop|restart|reload|status|config>`
(`plurnk daemon status` reports the live URL, where the browser interface is
served at `http://127.0.0.1:1066/`). Set `PLURNK_ACP_URL` to attach to a remote
daemon (`plurnk login` signs in via OIDC), and set `PLURNK_CLIENT_AUTOSTART=0`
to disable local autostart.

To start it at login (or on demand with scale-to-zero idle hibernation via
`plurnk.socket` and `PLURNK_SERVICE_IDLE_SHUTDOWN_MS` on Linux), install the
service package's example
[systemd user units](https://github.com/plurnk/plurnk-service/blob/main/plurnk-core/plurnk.service)
(`plurnk.service` and optional `plurnk.socket` on Linux/WSL2) or
[launchd user agent](https://github.com/plurnk/plurnk-service/blob/main/plurnk-core/plurnk.plist)
(`plurnk.plist` on macOS) from `@plurnk/plurnk-service`; their comments cover
installation, executable paths, and environment setup. Because `systemd` and
`launchd` do not source your interactive shell, store provider keys via
`plurnk daemon config set <KEY>` or in `~/.config/plurnk/.env`.

## Plurnk Term and CLI

### Interactive terminal

```sh
plurnk
```

A scrollback-native interactive terminal (`Plurnk Term`) with multiline prompts, streaming reasoning when the
provider supplies it, Markdown and Mermaid rendering, and slash commands for
managing models, sessions, and tools. Run `/help` to explore; `/model` and
`/child` select the session's model and its delegated model, and `/learn`
distills reusable workflows from the session into a `SKILL.md`.

### CLI and pipelines

```sh
plurnk "Explain how this project's request handling works"
plurnk "Summarize this repository" > overview.md
git diff | plurnk "Review this patch for correctness"
plurnk --json "Explain the test layout" | jq -r .response
```

One-shot commands write the delivered answer to stdout and errors to stderr
(with structured session events on `fd 3` and reasoning on `fd 4` when opened). `--json`
returns one structured document containing the answer, operation trace,
diagnostics, and usage. A lost connection exits with an error while preserving
received evidence; missing final usage stays unknown. No prompt is replayed.

Use `plurnk --help` for CLI options. `plurnk models` lists available model
routes, and `plurnk daemon` manages the local daemon.

## Extend and configure

Plurnk uses **ACPv2** for clients, **MCP** for external tools, and **Agent Skills**
for reusable instructions. Any ACPv2 editor or client (such as Zed, [`plurnk.nvim`](https://github.com/plurnk/plurnk.nvim), or `@agentclientprotocol/sdk` consumers) can attach directly to `http://127.0.0.1:1066/acp` (`ws://127.0.0.1:1066/acp`). Tools and skills can be discovered, added, and enabled
per workspace without restarting the daemon: `/mcp discover <query>` searches the
MCP Registry, and `/mcp add <alias> <command|url> [args...]` declares a workspace
server. Standard MCP files and Agent Skills folders contribute through the same
configuration cascade. Documentation is retrieved on demand rather than loading
every tool's schema into every prompt.

Configuration uses cascading environment variables and `.env` files, including
the XDG user configuration at `~/.config/plurnk/.env`. Model discovery uses
[models.dev](https://models.dev). Inspect the complete, documented configuration
catalog through the included daemon:

```sh
plurnk daemon config defaults
```

## Documentation

- [Manifesto: An Agentic Virtual Machine](https://github.com/plurnk/plurnk-service/blob/main/MANIFESTO.md)
- [Installation and configuration](https://github.com/plurnk/plurnk-service/blob/main/plurnk-core/INSTALL.md)
- [Browser interface](https://github.com/plurnk/plurnk-web)
- [Architecture and extension points](https://github.com/plurnk/plurnk-service/blob/main/ARCHITECTURE.md)
- [Model operations and contracts](https://github.com/plurnk/plurnk-service/blob/main/plurnk-contracts/SPEC.md)
- [Client reference](SPEC.md) and [terminal design](TERM.md)

## Contributing

Questions, bug reports, and feedback are welcome in
[GitHub issues](https://github.com/plurnk/plurnk/issues). To show us what
happened, `/share <folder>` (or `--share <folder>` on a run) writes the
workspace's record into that folder. It is unredacted: it holds what
the models saw and wrote, so review it before you attach it. See the shared
[contributing guide](https://github.com/plurnk/plurnk-service/blob/main/CONTRIBUTING.md)
for development guidance.

## License

[MIT](LICENSE).
