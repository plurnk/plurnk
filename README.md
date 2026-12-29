# Plurnk

> An open-standards, self-hosted agentic operating environment: a model-agnostic virtual machine daemon exposing persistent, non-compacted workspaces to any chat room, browser, terminal, or peer agent over `/acp`, `/mcp`, and `/notifications`.

- **Perpetual Context.** Like a "perpetual stew" for your tokens, Plurnk discards compaction in favor of ongoing, model-owned context curation.
- **Universal Patterns.** Workspace files and streams are indexed automatically, letting the model explore and edit in bulk by regex, XPath, JSONPath, full text, and tree-sitter symbols.
- **Multi-Principal Workspaces.** One durable session graph across interactive terminals, collaborative web and chat rooms, and unattended schedules.

![A live Plurnk workspace shared across the Unix CLI, Plurnk Term, Plurnk Web, and PlurnkBot](https://raw.githubusercontent.com/plurnk/plurnk/main/docs/media/session.webp)

> [!TIP]
> <a href="https://plurnk.github.io/plurnk-book/"><img src="https://plurnk.github.io/plurnk-book/cover/cover-ebook.png" alt="Practicing Plurnk cover" align="right" width="120"></a>
>
> **Read the free book — [Practicing Plurnk: Building Agentic Solutions with Plurnk](https://plurnk.github.io/plurnk-book/)** ([PDF & EPUB](https://github.com/plurnk/plurnk-book/releases/latest)), or mount it directly as an Agent Skill (`skill://plurnk-book/`):
>
> ```sh
> plurnk skills add plurnk-book https://github.com/plurnk/plurnk-book.git --ref skill
> ```
> <br clear="right">

## Get started

Plurnk is a portable node app with a `plurnk-service` daemon that Plurnk's clients
connect to on port 1066. Exactly how you deploy the daemon is up to you.

### Node.js 26+ w/ npm (Global Install)

```sh
npm install -g --ignore-scripts @plurnk/plurnk
plurnk # runs immediately; use 'plurnk daemon start' for a persistent shared daemon
```

### Linux

```sh
curl -fsSL https://raw.githubusercontent.com/plurnk/plurnk/main/install.sh | sh
plurnk # runs immediately; use 'plurnk daemon start' for a persistent shared daemon

# Reproducible version + Node.js SHA-256 pinned install (glibc and Alpine/musl):
curl -fsSL https://raw.githubusercontent.com/plurnk/plurnk/main/install.sh | \
  PLURNK_NODE_SHA256=<64-hex-sha256> sh -s -- --version 14.5.0 --node-version 26.0.0
```

### Mac

[Homebrew](https://github.com/plurnk/homebrew-tap)

```sh
brew install plurnk/tap/plurnk
brew services start plurnk
plurnk
```

### Docker and Dev Containers

For self-hosted servers and homelabs, run [`docker compose up -d`](https://github.com/plurnk/plurnk-service/blob/main/docker-compose.yml) from [`plurnk-service`](https://github.com/plurnk/plurnk-service); for Dev Containers and GitHub Codespaces, add the published OCI feature to `.devcontainer/devcontainer.json`:

```json
{
    "features": {
        "ghcr.io/plurnk/devcontainer-features/plurnk:14": {}
    }
}
```

### GitHub and Forgejo Actions

```yaml
- uses: plurnk/plurnk@v14
  with:
    provider-env: |
      DEEPSEEK_API_KEY=${{ secrets.DEEPSEEK_API_KEY }}
      PLURNK_MODEL=deepseek/deepseek-chat
    scopes: files:read
    prompt: Review this change for correctness and regressions.
    share-on-failure: artifacts/plurnk-share
```

## Plurnk Clients

### Web client

Navigate to: `http://localhost:1066/`.

### Interactive terminal

```sh
plurnk --workspace="optional-workspace-name" --session="optional-session-name"
```

### CLI and pipelines

```sh
plurnk --help
plurnk models
plurnk "Explain how this project's request handling works"
plurnk "Summarize this repository" > overview.md
git diff | plurnk --scopes="files:read" "Review this patch for correctness"
journalctl -u nginx -n 200 | plurnk --scopes="" "Summarize failure causes"
plurnk --json "Explain the test layout" | jq -r .response
```

### PlurnkBot

Invite the hosted [`@plurnkbot`](https://plurnk.ai) on Telegram for zero-install collaborative and social plurnking, or self-host [`@plurnk/plurnkbot`](https://github.com/plurnk/plurnkbot) against your own daemon.

## Extend and configure

Plurnk delivers a standards-oriented interface around its unconventional engine.

- **ACPv2.** Plug in any modern client, editor, or meta-harness.
- **MCP.** Not only does Plurnk support MCP, Plurnk is also, itself, an MCP server!
- **Agent Skills.** Plurnk supports the latest open, standard agentic specifications.
- **Notifications.** Subscribe to a filtered SSE event stream.

Configuration uses cascading environment variables and `.env` files, including
the XDG user configuration at `~/.config/plurnk/.env`. Model discovery uses
[models.dev](https://models.dev). Inspect the complete, documented configuration
catalog through the included daemon:

```sh
plurnk daemon config defaults
```

```sh
plurnk daemon config set DEEPSEEK_API_KEY
```

> [!WARNING]
> The daemon, not the terminal client, needs to receive the provider keys.

## Performance

- [Internal benchmark results](https://github.com/plurnk/plurnk-bench/releases)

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
