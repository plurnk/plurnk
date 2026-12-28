# 4-surface session recording

`session.webp` is the README demonstration for `@plurnk/plurnk`: one live
`plurnk-service` daemon and one shared workspace (`~/retry-budget`) driven
consecutively across all four first-party Plurnk surfaces against a real local
model — never a mocked or scripted answer.

1. **Unix CLI:** Pipes `git diff` into `plurnk --session audit` to diagnose a retry bug.
2. **Plurnk Term:** Resumes `audit` interactively in `pi-tui`, patches `src/retry.js`, and verifies `node --test`.
3. **Plurnk Web + Term:** Opens the same `~/retry-budget#audit` session in `@plurnk/plurnk-web` (`[Chat] [Files] [Settings]`) alongside Term and streams a follow-up summary and Mermaid diagram to both clients simultaneously.
4. **PlurnkBot + Web:** Binds a real `@plurnk/plurnkbot` Telegram supergroup room (`/bind ~/retry-budget`) over a loopback Telegram Bot API HTTP server, records untagged room chatter into the workspace Passive Stream at zero inference cost, and answers an `@plurnkbot` mention by reading `src/retry.js` and the room transcript live alongside Plurnk Web (`~/retry-budget#chat`).

## Regenerating `session.webp`

Ensure the client (`npm run build`), `../plurnk-service` (`npm run build`), and
`../plurnkbot` (`npm run build`) are built, Chromium and Python `Pillow`
(`webp_anim`) are installed, and your local OpenAI-compatible / `llama-server`
inference endpoint is listening on `OPENAI_BASE_URL` (default
`http://127.0.0.1:11435/v1`), then run:

```sh
node scripts/record-demo.mjs
```

Pass `--work-dir /tmp/plurnk-demo` to retain individual PNG frames,
`manifest.json`, and raw PTY output for inspection, or `--model <alias>` /
`--effort <level>` / `--openai-base-url <url>` to override local model routing.
