# Multi-surface session recording

`session.webp` is the README demonstration for `@plurnk/plurnk`: one live
`plurnk-service` daemon and one shared session (`~/retry-budget#audit`) driven
consecutively across the Unix CLI, interactive `pi-tui` terminal client, and
`@plurnk/plurnk-web` browser client against a local model — never a mocked or
scripted answer.

- **Unix CLI:** Pipes `git diff` into `plurnk --session audit` to diagnose a retry bug.
- **Plurnk Term:** Resumes `audit` interactively, patches the bug, and verifies `node --test`.
- **Plurnk Web + Term:** Opens the same session in `@plurnk/plurnk-web` alongside Term and streams a follow-up summary and Mermaid diagram to both clients simultaneously.

## Regenerating `session.webp`

Ensure the client (`npm run build`) and `../plurnk-service` (`npm run build`)
are built, Chromium and Python `Pillow` (`webp_anim`) are installed, and your
local OpenAI-compatible inference server is listening on `OPENAI_BASE_URL`
(default `http://127.0.0.1:11435`), then run:

```sh
node scripts/record-demo.mjs
```

Pass `--work-dir /tmp/plurnk-demo` to retain individual PNG frames,
`manifest.json`, and raw PTY output for inspection, or `--model <alias>` /
`--effort <level>` / `--openai-base-url <url>` to override local model routing.