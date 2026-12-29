// Comprehensive deterministic coverage for the v14 terminal wave (#363–#373)
// ({§cli-invocation}, {§cli-session-status}, {§cli-output-channels}, {§cli-term-mode},
// {§cli-interactive-command-discovery}, {§cli-sessions-topology}, {§cli-rendering},
// {§cli-markdown-projection}, {§cli-color-policy}, {§cli-inline-review}, {§cli-subcommands}).

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createNodeHttpHandler } from "@agentclientprotocol/sdk/experimental/node";
import { AcpServer } from "@agentclientprotocol/sdk/experimental/server";
import {
    agent as createAcpAgent,
    methods,
    PROTOCOL_VERSION,
    RequestError,
    type UpdateSessionNotification,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type { ProgramStatus, Terminal } from "@earendil-works/pi-tui";
import { packTarGzDirectory } from "@plurnk/plurnk-contracts/port";
import { hydrateSessionUpdate, isTextualMimeType, reconnectBoundSessions } from "./acp-client-transport.ts";
import { AcpSession } from "./acp-session.ts";
import type { CliCommonOptions } from "./cli-connection.ts";
import { detectDaemonVersionSkew, readInstalledServiceVersion } from "./cli-daemon-auth.ts";
import {
    buildHeader,
    cellWidth,
    desktopNotification,
    formatOsc52Copy,
    formatOscNotification,
    hyperlinksEnabled,
    resolveHyperlinkHref,
    truncateToCells,
    withColorOutput,
    withLinkContext,
} from "./color.ts";
import { renderCommandReference } from "./commands.ts";
import Credential from "./credential.ts";
import { consumeStartupProgramResumeToken, main } from "./dispatcher.ts";
import { editInExternalEditor } from "./external-editor.ts";
import { markdownTheme, renderMarkdownDocument } from "./markdown.ts";
import {
    buildPromptBlocks,
    clearStagedImageAttachments,
    formatModelsRows,
    formatWorkspacesRows,
    renderTable,
    stageImageAttachment,
} from "./repl-commands.ts";
import { dispatchGateSlashCommand } from "./repl-gate-commands.ts";
import { runReplSession } from "./repl-session.ts";
import type { PendingGate } from "./repl-slash-commands.ts";
import { SessionPresenter } from "./session-presenter.ts";
import { completeInput } from "./term-completion.ts";
import { formatComposerHint } from "./term-components.ts";
import Review from "./term-review.ts";
import TermSurface from "./term-surface.ts";
import { attachViewportOutputListeners } from "./term-viewport-events.ts";
import {
    altShortcut,
    attachViewportSurfaceInput,
    backTabShortcut,
    FilterSelectDialog,
    pasteFromClipboardIntoComposer,
    routeAndSendLine,
    type TermViewportState,
} from "./term-viewport-input.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

class RecordingTerminal implements Terminal {
    columns = 80;
    rows = 24;
    kittyProtocolActive = false;
    onInput?: (data: string) => void;
    readonly writes: string[] = [];
    readonly progressCalls: boolean[] = [];
    readonly statusCalls: ProgramStatus[] = [];
    drainCount = 0;

    start(onInput: (data: string) => void): void {
        this.onInput = onInput;
    }
    stop(): void {}
    async drainInput(): Promise<void> {
        this.drainCount += 1;
    }
    write(data: string): void {
        this.writes.push(data);
    }
    moveBy(): void {}
    hideCursor(): void {}
    showCursor(): void {}
    clearLine(): void {}
    clearFromCursor(): void {}
    clearScreen(): void {}
    setTitle(t: string): void {
        this.writes.push(`TITLE:${t}`);
    }
    setProgress(active: boolean): void {
        this.progressCalls.push(active);
    }
    setProgramStatus(status: ProgramStatus): void {
        this.statusCalls.push(status);
    }
}

const makeViewportState = (
    surface: TermSurface,
    overrides: Partial<TermViewportState> = {},
): { state: TermViewportState; sentStdin: string[] } => {
    const replStdin = new PassThrough();
    const sentStdin: string[] = [];
    replStdin.on("data", (chunk) => sentStdin.push(String(chunk)));
    const presenter = new SessionPresenter({ workspaceName: "ws1", sessionName: "s1", model: "fast" });
    const state: TermViewportState = {
        options: {
            cwd: "/tmp",
            env: {},
            previewLines: 3,
            mermaidTimeoutMs: 1000,
            theme: "auto",
        } as unknown as CliCommonOptions,
        replStdin,
        termOut: new PassThrough(),
        termErr: new PassThrough(),
        surface,
        review: null,
        attend: () => {},
        presenter,
        initialPromptPrinted: true,
        initialWorkspaceConsumed: true,
        boundProjectRoot: "/tmp",
        cachedModels: ["fast", "pro"],
        cachedEfforts: ["low", "high"],
        cachedPersonas: ["none", "coder"],
        cachedSessions: ["s1", "s2"],
        cachedWorkspaces: ["ws1", "ws2"],
        cachedSkills: [],
        cachedAvailableCommands: [],
        currentPersona: null,
        currentMode: null,
        providerModelsFetcher: null,
        modelSearchFetcher: null,
        modelEffortsFetcher: null,
        cachedFamilyAliases: new Map(),
        currentTurns: 0,
        cancelArmed: false,
        activeLocalOAuth: false,
        focusedGateIds: [],
        suppressedStdoutQueue: [],
        localSubmittedPrompts: [],
        updateSurfaceStatus: () => {
            const isLoopActive =
                presenter.lifecycle === "running" ||
                presenter.lifecycle === "queued" ||
                presenter.lifecycle === "parked" ||
                presenter.lifecycle === "requires_action";
            surface.setLoopActive(isLoopActive);
            surface.setStatus(presenter.lastStatusLine);
        },
        ensureSurfaceStarted: () => {},
        retireLiveReasoning: () => {
            surface.setLive(null);
        },
        renderToolCallToSurface: () => {},
        ...overrides,
    };
    return { state, sentStdin };
};

test("{§cli-term-mode} {§cli-inline-review}: Kitty key-release/repeat guards, CSI-u Alt shortcuts, whitespace-$TMPDIR editor handoff with expanded paste, and bounded colored review diffs (#363)", async () => {
    // 1. Legacy ESC+<ch> and Kitty CSI-u Alt shortcuts + release (:3u) rejection
    assert.equal(altShortcut("\x1bm"), "/models");
    assert.equal(altShortcut("\x1b[109;3u"), "/models"); // Alt+m CSI-u
    assert.equal(altShortcut("\x1b[109;3:3u"), null); // Alt+m release ignored
    assert.equal(altShortcut("\x1b[109;4u"), "/members"); // Shift+Alt+m -> M
    assert.equal(altShortcut("\x1b?"), "/help");
    assert.equal(altShortcut("\x1b[63;3u"), "/help");
    assert.equal(backTabShortcut("\x1b[9;2u"), "/yolo");
    assert.equal(backTabShortcut("\x1b[9;2:3u"), null); // Shift+Tab release ignored

    // 2. Whitespace $TMPDIR editor handoff with zero DEP0190 deprecation warning
    const outerTmp = mkdtempSync(join(tmpdir(), "plurnk-ed-space-"));
    try {
        const spacedTmp = join(outerTmp, "dir with spaces");
        mkdirSync(spacedTmp, { recursive: true });
        const editorScript = join(spacedTmp, "my editor.mjs");
        writeFileSync(
            editorScript,
            `import { readFileSync, writeFileSync } from "node:fs";
             const p = process.argv[2];
             const prev = readFileSync(p, "utf8");
             writeFileSync(p, prev + "\\n--edited--", "utf8");`,
            "utf8",
        );

        const sub = spawnSync(
            process.execPath,
            [
                "--input-type=module",
                "-e",
                `import { editInExternalEditor } from "./src/external-editor.ts";
                 const out = editInExternalEditor("seed line", {
                     ...process.env,
                     TMPDIR: ${JSON.stringify(spacedTmp)},
                     VISUAL: ${JSON.stringify(`"${process.execPath}" "${editorScript}"`)},
                 });
                 process.stdout.write(JSON.stringify(out));`,
            ],
            { cwd: repoRoot, encoding: "utf8" },
        );
        assert.equal(sub.status, 0, sub.stderr);
        assert.doesNotMatch(sub.stderr, /DEP0190/u, "external editor must never emit DEP0190");
        assert.equal(JSON.parse(sub.stdout), "seed line\n--edited--");

        // 3. Large >10-line paste uses editor.getExpandedText() on Ctrl+G across drainInput-synchronized handOff()
        const term = new RecordingTerminal();
        const surface = new TermSurface(term);
        surface.start();
        const twelveLines = Array.from({ length: 12 }, (_, idx) => `pasted-line-${String(idx + 1)}`).join("\n");
        const { state, sentStdin } = makeViewportState(surface, {
            options: {
                cwd: spacedTmp,
                env: {
                    ...process.env,
                    TMPDIR: spacedTmp,
                    VISUAL: `"${process.execPath}" "${editorScript}"`,
                },
                previewLines: 3,
                mermaidTimeoutMs: 1000,
            } as unknown as CliCommonOptions,
        });
        const detach = attachViewportSurfaceInput(state);
        try {
            // Kitty key-repeat (:2u) on Alt+m and Shift+Tab must not emit commands
            term.onInput?.("\x1b[109;3:2u");
            term.onInput?.("\x1b[9;2:2u");
            assert.deepEqual(sentStdin, [], "key-repeat :2u must not double-fire shortcuts");

            // Bracketed paste of 12 lines collapses visually in pi-tui Editor, so Ctrl+G must pass getExpandedText()
            surface.editor.handleInput(`\x1b[200~${twelveLines}\x1b[201~`);
            term.onInput?.("\x07"); // Ctrl+G
            const deadline = Date.now() + 2000;
            while (!surface.editor.getExpandedText().includes("--edited--") && Date.now() < deadline) {
                await new Promise((r) => setTimeout(r, 15));
            }
            assert.ok(term.drainCount >= 1, "handOff() must drain terminal input before stopping screen");
            assert.equal(surface.editor.getExpandedText(), `${twelveLines}\n--edited--`);
        } finally {
            detach?.();
            surface.stop();
        }

        // 4. Review.addPermissionGate renders bounded diff preview and allow_always option
        const reviewTerm = new RecordingTerminal();
        const reviewSurface = new TermSurface(reviewTerm);
        const reviewCommands: string[] = [];
        const review = new Review(reviewSurface, {
            sendStdin: (cmd) => reviewCommands.push(cmd),
            editBody: async () => null,
            record: (t) => reviewSurface.append(t),
        });
        reviewSurface.start();
        review.addPermissionGate({
            id: "abcd1234",
            title: "edit src/app.ts",
            _meta: {
                plurnk: {
                    proposal: {
                        patch: [
                            "@@ -1,20 +1,20 @@",
                            ...Array.from({ length: 20 }, (_, i) => `-old-${String(i)}\n+new-${String(i)}`),
                        ].join("\n"),
                    },
                },
            },
            options: [
                { optionId: "once", name: "Allow once", kind: "allow_once" },
                { optionId: "always", name: "Always allow", kind: "allow_always" },
                { optionId: "deny", name: "Reject", kind: "reject_once" },
            ],
        });
        reviewSurface.renderNow();
        const renderedReview = reviewTerm.writes.join("");
        assert.match(renderedReview, /Always allow/u);
        assert.match(renderedReview, /more lines/u);
        // Down arrow selects "Always allow" (2nd option) and Enter confirms `/approve @abcd1234 always`
        review.handleInput("\x1b[B");
        review.handleInput("\r");
        assert.equal(reviewCommands.at(-1), "/approve @abcd1234 always\n");
        review.remove("abcd1234");
        reviewSurface.stop();
    } finally {
        rmSync(outerTmp, { recursive: true, force: true });
    }
});

test("{§cli-markdown-projection} {§cli-color-policy}: ANSI-16 Mermaid, 16-color lexical code highlighting, and capability-gated local file:// OSC 8 hyperlinks (#364)", () => {
    const tmp = mkdtempSync(join(tmpdir(), "plurnk-links-"));
    const prevColor = process.env.PLURNK_CLIENT_COLOR;
    const prevNoColor = process.env.NO_COLOR;
    delete process.env.NO_COLOR;
    try {
        const localFile = join(tmp, "src", "hello.ts");
        mkdirSync(join(tmp, "src"), { recursive: true });
        writeFileSync(localFile, "export const x = 1;\n", "utf8");

        process.env.PLURNK_CLIENT_COLOR = "always";
        const rendered = withColorOutput({ isTTY: true }, () =>
            withLinkContext({ projectRoot: tmp, localDaemon: true, env: { TERM: "xterm-ghostty" } }, () =>
                renderMarkdownDocument(
                    [
                        "See [hello](src/hello.ts), [missing](src/nope.ts), [outside](../escape.ts), and [card](mcp:///plurnk/card.md).",
                        "",
                        "```ts",
                        "// comment",
                        'const answer = "ok";',
                        "return 42;",
                        "```",
                        "",
                        "```mermaid",
                        "graph LR",
                        "  A[Start] --> B[End]",
                        "```",
                    ].join("\n"),
                    90,
                ),
            ),
        );
        // Local verified file inside projectRoot gets file:// OSC 8 link
        assert.match(rendered, /\x1b\]8;;file:\/\/\/[^\x1b]+src\/hello\.ts\x1b\\/u);
        // Missing file, parent-traversal path, and Plurnk virtual scheme never get OSC 8
        assert.doesNotMatch(rendered, /\x1b\]8;;[^\x1b]*nope\.ts/u);
        assert.doesNotMatch(rendered, /\x1b\]8;;[^\x1b]*escape\.ts/u);
        assert.doesNotMatch(rendered, /\x1b\]8;;mcp:/u);
        // 16-color SGR present on code highlight & Mermaid; zero 24-bit 38;2; or 48;2; RGB codes!
        assert.match(rendered, /\x1b\[(2|32|33|35|36|93|94|95)m/u);
        assert.doesNotMatch(rendered, /\x1b\[[34]8;2;/u, "must never emit 24-bit truecolor SGR");

        // SSH or remote daemon suppresses local file:// OSC 8 while keeping https://
        assert.equal(
            resolveHyperlinkHref("src/hello.ts", {
                projectRoot: tmp,
                localDaemon: true,
                env: { SSH_CONNECTION: "10.0.0.1 1234 10.0.0.2 22" },
            }),
            null,
        );
        assert.equal(
            resolveHyperlinkHref("src/hello.ts", {
                projectRoot: tmp,
                localDaemon: false,
                env: {},
            }),
            null,
        );
        assert.equal(
            resolveHyperlinkHref("https://plurnk.xyz", {
                projectRoot: tmp,
                localDaemon: false,
                env: { SSH_CONNECTION: "1" },
            }),
            "https://plurnk.xyz",
        );

        // Capability gating under auto color mode
        delete process.env.PLURNK_CLIENT_COLOR;
        assert.equal(hyperlinksEnabled({ isTTY: true }, { TERM: "screen-256color" }), false);
        assert.equal(
            hyperlinksEnabled({ isTTY: true }, { TERM: "xterm-256color", TERMINAL_EMULATOR: "JetBrains-JediTerm" }),
            false,
        );
        assert.equal(hyperlinksEnabled({ isTTY: true }, { TERM: "xterm-ghostty", PI_HYPERLINKS: "0" }), false);
        assert.equal(hyperlinksEnabled({ isTTY: true }, { TERM: "xterm-ghostty" }), true);

        // Lexical code highlighter returns plain lines when color is disabled
        process.env.PLURNK_CLIENT_COLOR = "never";
        assert.deepEqual(markdownTheme.highlightCode?.("const a = 1;", "ts"), ["const a = 1;"]);
    } finally {
        if (prevNoColor === undefined) delete process.env.NO_COLOR;
        else process.env.NO_COLOR = prevNoColor;
        if (prevColor === undefined) delete process.env.PLURNK_CLIENT_COLOR;
        else process.env.PLURNK_CLIENT_COLOR = prevColor;
        rmSync(tmp, { recursive: true, force: true });
    }
});

test("{§cli-term-mode} {§cli-color-policy}: Ctrl+Z suspend/SIGCONT, OSC 9;4 progress, OSC 7501 status, OSC 7577 resume token, and SSH OSC 9/99/777 notifications (#365)", async () => {
    const term = new RecordingTerminal();
    const surface = new TermSurface(term);
    surface.start();

    // 1. OSC 9;4 progress & OSC 7501 program status
    surface.setProgress(true);
    surface.setProgress(true); // deduplicated
    surface.setProgramStatus({ state: "working", message: "running" });
    surface.setProgramStatus({ state: "working", message: "running" }); // deduplicated
    assert.deepEqual(term.progressCalls, [true]);
    assert.equal(term.statusCalls.length, 1);
    assert.equal(term.statusCalls[0]?.app, "plurnk");
    assert.equal(term.statusCalls[0]?.state, "working");

    // 2. OSC 7577 startup token consumption + resume report + clear
    const fakeEnv: Record<string, string | undefined> = { OSC7577_TOKEN: "tok-resume-42", KEEP: "1" };
    const tok = consumeStartupProgramResumeToken(fakeEnv);
    assert.equal(tok, "tok-resume-42");
    assert.equal("OSC7577_TOKEN" in fakeEnv, false, "OSC7577_TOKEN must be stripped from env");
    surface.setProgramResumeToken(tok);
    surface.reportProgramResume({ argv: ["plurnk", "--workspace", "ws1", "--session", "s1"], cwd: "/tmp" });
    assert.ok(term.writes.some((w) => w.includes("7577")), "expected OSC 7577 resume sequence");
    const writesBeforeClear = term.writes.length;
    surface.clearProgramResume();
    assert.ok(term.writes.slice(writesBeforeClear).some((w) => w.includes("7577")), "expected OSC 7577 clear sequence");

    // 3. Ctrl+Z suspend + SIGCONT resume restores active progress and drains input
    let suspendSignaled = false;
    surface.setSuspendSender(() => {
        suspendSignaled = true;
        setImmediate(() => {
            process.emit("SIGCONT", "SIGCONT");
        });
    });
    await surface.suspend();
    assert.equal(suspendSignaled, true);
    assert.deepEqual(term.progressCalls, [true, false, true], "progress clears before suspend and restores on SIGCONT");

    surface.stop();
    assert.equal(term.progressCalls.at(-1), false, "stop() clears active progress");
    assert.equal(term.statusCalls.at(-1)?.state, "clear", "stop() clears program status");

    // 4. SSH / headless terminal OSC notifications (Kitty OSC 99, Foot OSC 777, Ghostty OSC 9)
    assert.match(formatOscNotification("plurnk · ws", "Loop completed", { TERM: "xterm-kitty" }) ?? "", /\x1b\]99;/u);
    assert.match(formatOscNotification("plurnk · ws", "Loop completed", { TERM: "foot" }) ?? "", /\x1b\]777;notify;/u);
    assert.match(
        formatOscNotification("plurnk · ws", "Loop completed", { TERM_PROGRAM: "ghostty" }) ?? "",
        /\x1b\]9;plurnk · ws: Loop completed\x1b\\/u,
    );

    const oscOut: string[] = [];
    let desktopSpawned = false;
    const notify = desktopNotification({
        workspace: () => "ws1",
        session: () => "s1",
        platform: "linux",
        env: { SSH_CONNECTION: "10.0.0.1 1 10.0.0.2 22", TERM_PROGRAM: "ghostty" },
        stream: { isTTY: true, write: (c) => oscOut.push(c) },
        spawnFn: () => {
            desktopSpawned = true;
        },
    });
    notify("review");
    assert.equal(desktopSpawned, false, "SSH session must not spawn local notify-send");
    assert.equal(oscOut.length, 1);
    assert.match(oscOut[0]!, /\x1b\]9;plurnk · ws1 · s1: Proposal awaiting review\x1b\\/u);
});

test("{§cli-term-mode} {§cli-output-channels} {§cli-interactive-command-discovery}: Ctrl+V clipboard paste, image ContentBlocks, OSC 52 /copy, non-modal bare commands vs /<noun> ? & Ctrl+R pickers, and fuzzy @file completion (#366)", async () => {
    clearStagedImageAttachments();
    const tmp = mkdtempSync(join(tmpdir(), "plurnk-clip-"));
    try {
        writeFileSync(join(tmp, "notes.txt"), "hello", "utf8");
        const pngHeader = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
        const term = new RecordingTerminal();
        const surface = new TermSurface(term);
        surface.start();

        // 1. Ctrl+V pastes PNG image bytes -> [image #1 image/png], expanding to ACPv2 image ContentBlock
        const { state, sentStdin } = makeViewportState(surface, {
            boundProjectRoot: tmp,
            clipboardProvider: () => ({
                getImage: async () => pngHeader,
                getFilePaths: async () => [],
                getText: async () => "",
                setText: async () => {},
            }),
        });
        const pastedImg = await pasteFromClipboardIntoComposer(state);
        assert.equal(pastedImg, true);
        const draftWithImg = `${surface.editor.getText()}describe this`;
        const blocks = buildPromptBlocks(draftWithImg, []);
        assert.equal(blocks[0]?.type, "image");
        assert.equal((blocks[0] as { mimeType?: string }).mimeType, "image/png");
        assert.equal((blocks[0] as { data?: string }).data, Buffer.from(pngHeader).toString("base64"));
        assert.equal(blocks[1]?.type, "text");

        // Workspace file path paste -> @notes.txt
        surface.setInput("");
        state.clipboardProvider = () => ({
            getImage: async () => null,
            getFilePaths: async () => [join(tmp, "notes.txt")],
            getText: async () => "",
            setText: async () => {},
        });
        assert.equal(await pasteFromClipboardIntoComposer(state), true);
        assert.equal(surface.editor.getText(), "@notes.txt ");

        // 2. OSC 52 formatting (direct + tmux DCS passthrough) and clipboard_copy event handling
        const directOsc52 = formatOsc52Copy("hello", {});
        assert.equal(directOsc52, `\x1b]52;c;${Buffer.from("hello").toString("base64")}\x07`);
        const tmuxOsc52 = formatOsc52Copy("hello", { TMUX: "/tmp/tmux-1000/default,1,0" });
        assert.match(tmuxOsc52, /^\x1bPtmux;\x1b\x1b\]52;c;/u);

        let nativeCopied = "";
        state.clipboardProvider = () => ({
            getImage: async () => null,
            getText: async () => "",
            setText: async (t: string) => {
                nativeCopied = t;
            },
        });
        const replEvents = new PassThrough();
        attachViewportOutputListeners(
            state,
            {
                replStdout: new PassThrough(),
                replStderr: new PassThrough(),
                replEvents,
                replReasoning: new PassThrough(),
            },
            { handleChunk: () => {} },
        );
        replEvents.write(`${JSON.stringify({ sessionUpdate: "clipboard_copy", kind: "code", text: "const z = 9;" })}\n`);
        // Also verify incoming image ContentBlock projection onto TermSurface
        replEvents.write(
            `${JSON.stringify({
                sessionUpdate: "agent_message_chunk",
                messageId: "img-m1",
                content: {
                    type: "image",
                    data: Buffer.from(pngHeader).toString("base64"),
                    mimeType: "image/png",
                },
            })}\n`,
        );
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(nativeCopied, "const z = 9;");
        assert.ok(term.writes.some((w) => w.includes("\x1b]52;c;")));

        // 3. Binding Ruling (#366): bare /model, /theme, /session, /workspace stay non-modal; `<noun> ?` and Ctrl+R open FilterSelectDialog
        const detach = attachViewportSurfaceInput(state);
        try {
            for (const bare of ["/model", "/theme", "/session", "/workspace"]) {
                surface.editor.onSubmit?.(bare);
                assert.equal(surface.dialogOpen, false, `bare ${bare} MUST remain non-modal`);
            }
            assert.deepEqual(sentStdin, ["/model\n", "/theme\n", "/session\n", "/workspace\n"]);
            sentStdin.length = 0;

            surface.editor.onSubmit?.("/model ?");
            assert.equal(surface.dialogOpen, true, "/model ? opens inline picker");
            // Type "pro" to filter and press Enter to pick
            term.onInput?.("p");
            term.onInput?.("r");
            term.onInput?.("o");
            term.onInput?.("\r");
            assert.equal(surface.dialogOpen, false);
            assert.equal(sentStdin.at(-1), "/model pro\n");
            sentStdin.length = 0;

            // Ctrl+R opens prompt history picker; Escape closes preserving composer focus
            surface.recordPrompt("first historical prompt");
            surface.recordPrompt("second target prompt");
            term.onInput?.("\x12"); // Ctrl+R
            assert.equal(surface.dialogOpen, true);
            term.onInput?.("\x1b"); // Esc cancels
            assert.equal(surface.dialogOpen, false);

            // FilterSelectDialog unit check
            let pickedVal = "";
            const dlg = new FilterSelectDialog({
                surface,
                title: "Pick",
                items: [
                    { value: "alpha", label: "alpha" },
                    { value: "bravo", label: "bravo" },
                ],
                onPick: (i) => {
                    pickedVal = i.value;
                },
                onClose: () => {},
            });
            dlg.handleInput("b");
            dlg.handleInput("\r");
            assert.equal(pickedVal, "bravo");
        } finally {
            detach?.();
            surface.stop();
        }

        // 4. Fuzzy @file completion via searchWorkspaceFiles (`workspace.files.list`)
        const fuzzyAt = await completeInput("inspect @rslash", {
            cwd: tmp,
            getProjectRoot: () => tmp,
            searchWorkspaceFiles: async () => [
                "src/cli-options.ts",
                "src/repl-slash-commands.ts",
                "README.md",
            ],
        });
        assert.equal(fuzzyAt.suggestions[0]?.value, "src/repl-slash-commands.ts");
    } finally {
        clearStagedImageAttachments();
        rmSync(tmp, { recursive: true, force: true });
    }
});

test("{§cli-session-status} {§cli-term-mode}: two-stage #live height reservation (0 -> 1 -> 4 -> 0), immediate 0ms active render, TTFT phase indicator cutoff, and active steer composer hint (#367, #369)", async () => {
    assert.match(formatComposerHint({ loopActive: true }), /^Enter: steer · Esc: stop · /u);
    assert.doesNotMatch(formatComposerHint({ loopActive: false }), /Enter: steer/u);

    const term = new RecordingTerminal();
    const surface = new TermSurface(term);
    surface.start();
    const { state } = makeViewportState(surface);
    const replEvents = new PassThrough();
    const replReasoning = new PassThrough();
    attachViewportOutputListeners(
        state,
        {
            replStdout: new PassThrough(),
            replStderr: new PassThrough(),
            replEvents,
            replReasoning,
        },
        {
            handleChunk: (chunk) => {
                if (chunk.trim().length > 0) {
                    surface.expandLiveForReasoning();
                    surface.setLive(`💭 ${chunk.trimEnd()}`);
                }
            },
        },
    );

    try {
        // Idle -> 0 lines
        assert.equal(surface.liveStage, "none");
        assert.deepEqual(surface.renderLiveLines(80), []);

        // Prompt submission -> immediate 1-line "activity" stage (NOT 4 lines!)
        routeAndSendLine(state, "explain architecture");
        assert.equal(state.presenter.lifecycle, "running");
        replEvents.write(`${JSON.stringify({ sessionUpdate: "state_update", state: "running" })}\n`);
        await new Promise((r) => setTimeout(r, 140));
        assert.equal(surface.liveStage, "activity", "before reasoning arrives, #live reserves only 1 row");
        assert.equal(surface.renderLiveLines(80).length, 1);

        // Non-reasoning tool call stops TTFT phase indicator while keeping 1-row reservation!
        replEvents.write(
            `${JSON.stringify({
                sessionUpdate: "tool_call_update",
                toolCallId: "1/1/1",
                name: "read",
                title: "read (SPEC.md)",
                status: "completed",
            })}\n`,
        );
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(state.ttftReceived, true);
        assert.equal(surface.liveStage, "activity", "tool-only loops never jump to 4 rows");

        // First non-empty reasoning chunk expands monotonically to "full" (4 rows)
        replReasoning.write("thinking through step 1\n");
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(surface.liveStage, "full");
        assert.equal(surface.renderLiveLines(80).length, 4);

        // Settlement collapses back to 0 rows
        replEvents.write(
            `${JSON.stringify({
                sessionUpdate: "state_update",
                state: "idle",
                stopReason: "end_turn",
                _meta: { plurnk: { terminal: { status: 200, turnCount: 1 } } },
            })}\n`,
        );
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(surface.liveStage, "none");
        assert.deepEqual(surface.renderLiveLines(80), []);
    } finally {
        surface.stop();
    }
});

test("{§cli-invocation} {§cli-rendering} {§cli-interactive-command-discovery} {§cli-sessions-topology} {§cli-subcommands}: binary resource_link safety, width-aware tables, local --help, --scope service session-free dispatch, --json Problem envelopes, full #372 parity, version skew, and _plurnk_cursor reconnect (#368, #370, #371, #372, #373)", async () => {
    // 1. Categorized command reference & narrow-TTY width-aware table rendering (#368)
    const ref = withColorOutput({ isTTY: false }, () => renderCommandReference("linux"));
    for (const heading of ["Inspect:", "Policy:", "Workspace:", "Functionality:", "Compose:", "Review:", "Session:", "Shortcuts:"]) {
        assert.ok(ref.includes(heading), `missing heading ${heading}`);
    }
    assert.ok(ref.includes("Ctrl+R"));
    assert.ok(ref.includes("Ctrl+V"));
    assert.ok(ref.includes("Ctrl+Z"));

    const narrowTable = renderTable(
        ["SELECTOR", "NAME", "EFFORTS"],
        [["deepseek/deepseek-reasoner-extremely-long-model-id", "日本語モデル名テスト文字列", "low,medium,high"]],
        { maxWidth: 48, flexColumns: [0, 1], minFlexWidth: 10 },
    );
    for (const line of narrowTable.trimEnd().split("\n")) {
        assert.ok(cellWidth(line) <= 48, `line exceeded 48 cols (${String(cellWidth(line))}): ${line}`);
    }
    assert.equal(truncateToCells("👨‍👩‍👧‍👦日本語abc", 5), "👨‍👩‍👧‍👦日…");
    assert.ok(formatModelsRows({ items: [{ selector: "p/m", name: "Model", contextWindow: 128000, ready: true }] }, { maxWidth: 50 }).length > 0);
    assert.match(
        formatWorkspacesRows({ workspaces: [{ name: "old-ws", projectRoot: null, archivedAt: "2026-12-01T00:00:00Z" }] }, { maxWidth: 60 }),
        /archived/u,
    );

    // 2. Binary & oversized resource_link MIME protection (#370 Item 1)
    assert.equal(isTextualMimeType("text/markdown; charset=utf-8"), true);
    assert.equal(isTextualMimeType("application/json"), true);
    assert.equal(isTextualMimeType("application/problem+json"), true);
    assert.equal(isTextualMimeType("image/png"), false);
    assert.equal(isTextualMimeType("application/pdf"), false);
    assert.equal(isTextualMimeType("application/octet-stream"), false);

    let fetchedUrls: string[] = [];
    const fakeFetch = async (input: Parameters<typeof globalThis.fetch>[0]): Promise<Response> => {
        const u = String(input);
        fetchedUrls.push(u);
        if (u.endsWith("/binary")) {
            return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe]), {
                status: 200,
                headers: { "content-type": "image/png" },
            });
        }
        if (u.endsWith("/huge")) {
            return new Response("x".repeat(300 * 1024), {
                status: 200,
                headers: { "content-type": "text/plain", "content-length": String(300 * 1024) },
            });
        }
        return new Response("# Hydrated note", {
            status: 200,
            headers: { "content-type": "text/markdown; charset=utf-8" },
        });
    };

    const declaredBinary: UpdateSessionNotification = {
        sessionId: "1#s1",
        update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "m-bin",
            content: { type: "resource_link", uri: "http://127.0.0.1:1066/binary", name: "chart.png", mimeType: "image/png" },
        },
    };
    const outBinary = await hydrateSessionUpdate("http://127.0.0.1:1066/acp", declaredBinary, fakeFetch);
    assert.equal(fetchedUrls.length, 0, "declared image/png resource_link must not even be fetched as UTF-8 text");
    assert.equal((outBinary.update as { content: { type: string } }).content.type, "resource_link");

    const undeclaredBinary: UpdateSessionNotification = {
        sessionId: "1#s1",
        update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "m-bin2",
            content: { type: "resource_link", uri: "http://127.0.0.1:1066/binary", name: "chart.png" },
        },
    };
    const outBinary2 = await hydrateSessionUpdate("http://127.0.0.1:1066/acp", undeclaredBinary, fakeFetch);
    assert.equal(fetchedUrls.length, 1);
    assert.equal((outBinary2.update as { content: { type: string } }).content.type, "resource_link");

    const oversizedText: UpdateSessionNotification = {
        sessionId: "1#s1",
        update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "m-huge",
            content: { type: "resource_link", uri: "http://127.0.0.1:1066/huge", name: "huge.txt", mimeType: "text/plain" },
        },
    };
    const outHuge = await hydrateSessionUpdate("http://127.0.0.1:1066/acp", oversizedText, fakeFetch);
    assert.equal(fetchedUrls.length, 2);
    assert.equal((outHuge.update as { content: { type: string } }).content.type, "resource_link");

    const okText: UpdateSessionNotification = {
        sessionId: "1#s1",
        update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "m-md",
            content: { type: "resource_link", uri: "http://127.0.0.1:1066/note", name: "note.md", mimeType: "text/markdown" },
        },
    };
    const outMd = await hydrateSessionUpdate("http://127.0.0.1:1066/acp", okText, fakeFetch);
    assert.equal(fetchedUrls.length, 3);
    assert.deepEqual((outMd.update as { content: unknown }).content, { type: "text", text: "# Hydrated note" });

    // 3. Daemon-free per-subcommand `--help` (#370 Item 2)
    for (const argv of [
        ["models", "--help"],
        ["workspace", "--help"],
        ["session", "--help"],
        ["daemon", "--help"],
        ["mcp", "--help"],
        ["usage", "--help"],
        ["loops", "--help"],
    ]) {
        const chunks: string[] = [];
        const origWrite = process.stdout.write.bind(process.stdout);
        process.stdout.write = ((c: string | Uint8Array) => {
            chunks.push(typeof c === "string" ? c : Buffer.from(c).toString("utf8"));
            return true;
        }) as typeof process.stdout.write;
        try {
            await main(["node", "plurnk", "--autostart=0", ...argv]);
        } finally {
            process.stdout.write = origWrite;
        }
        const out = chunks.join("");
        assert.match(out, new RegExp(`^usage: plurnk ${argv[0]}\\b`, "u"), `expected local usage for ${argv.join(" ")}`);
    }

    // 4. Daemon version skew detection (#372 Item 8)
    const installedVer = readInstalledServiceVersion();
    assert.ok(typeof installedVer === "string" && /^\d+\.\d+\.\d+/u.test(installedVer));
    const skew = detectDaemonVersionSkew(
        "14.0.0",
        { explicitAcpUrl: false, host: "127.0.0.1", env: {} },
        "14.8.0",
    );
    assert.ok(skew !== null);
    assert.equal(skew.canRestartLocally, true);
    assert.match(skew.headerNotice, /plurnk daemon restart/u);
    assert.match(buildHeader({ versionNotice: skew.headerNotice, workspaceName: "ws1" }), /plurnk daemon restart/u);
    assert.equal(
        detectDaemonVersionSkew("14.8.0", { explicitAcpUrl: false, host: "127.0.0.1", env: {} }, "14.8.0"),
        null,
    );
    assert.equal(
        detectDaemonVersionSkew("14.0.0", { explicitAcpUrl: true, host: "remote.example.com", env: {} }),
        null,
    );

    // 5. Incremental `_plurnk_cursor` reconnect with `{ type: "start" }` fallback (#372 Item 8)
    const observedReplayFrom: unknown[] = [];
    let rejectCursorOnce = true;
    const trackedSession = new AcpSession("1#s1");
    trackedSession.applyUpdate({
        sessionUpdate: "cursor_update",
        cursorId: "after:1/2/3",
        anchor: { type: "agent_message", messageId: "1/2/3", position: "after" },
    });
    const fakeConn = {
        agent: {
            request: async (_method: string, params: { replayFrom?: { type?: string } }) => {
                observedReplayFrom.push(params.replayFrom);
                if (params.replayFrom?.type === "_plurnk_cursor" && rejectCursorOnce) {
                    rejectCursorOnce = false;
                    throw new Error("cursor expired");
                }
                return { configOptions: [] };
            },
        },
    };
    const boundMap = new Map([["1#s1", { cwd: "/tmp", session: trackedSession, window: true, interactive: true }]]);
    await reconnectBoundSessions(fakeConn as never, boundMap);
    assert.deepEqual(observedReplayFrom, [
        { type: "_plurnk_cursor", cursorId: "after:1/2/3" },
        { type: "start" },
    ]);
    observedReplayFrom.length = 0;
    await reconnectBoundSessions(fakeConn as never, boundMap);
    assert.deepEqual(observedReplayFrom, [{ type: "_plurnk_cursor", cursorId: "after:1/2/3" }]);

    // 6. Optional @<id> single-gate selection + schema-keyed plain-text `/answer` + multi-gate ambiguity refusal (#372 Item 7)
    {
        const pendingGates = new Map<string, PendingGate>();
        let approvedOption = "";
        let answeredContent: unknown = null;
        const out = new PassThrough();
        const err = new PassThrough();
        let errText = "";
        err.on("data", (c) => (errText += String(c)));
        const gateCtx = {
            client: {} as never,
            streams: { stdin: new PassThrough(), stdout: out, stderr: err, events: new PassThrough(), reasoning: new PassThrough() },
            pendingGates,
            getSession: () => new AcpSession("1#s1"),
            getYolo: () => false,
            setYolo: () => {},
            clearForceReviewNextRun: () => {},
        };
        pendingGates.set("1111aaaa", {
            kind: "permission",
            id: "1111aaaa",
            sessionId: "1#s1",
            request: {
                sessionId: "1#s1",
                title: "edit a.ts",
                subject: { type: "command", command: "edit a.ts", cwd: "/tmp" },
                options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }],
            },
            resolveGate: (res) => {
                if (res.outcome.outcome === "selected") approvedOption = String(res.outcome.optionId);
            },
        });
        // Single pending permission gate -> bare `/approve` resolves without `@1111aaaa`!
        await dispatchGateSlashCommand("approve", [], "/approve", gateCtx);
        assert.equal(approvedOption, "allow_once");

        // Single pending elicitation gate with custom property key `environment` -> `/answer staging` coerces to `{"environment":"staging"}`!
        pendingGates.set("2222bbbb", {
            kind: "elicitation",
            id: "2222bbbb",
            sessionId: "1#s1",
            request: {
                scope: "session",
                sessionId: "1#s1",
                mode: "form",
                message: "Select target environment",
                requestedSchema: {
                    type: "object",
                    properties: { environment: { type: "string", enum: ["staging", "prod"] } },
                    required: ["environment"],
                },
            },
            resolveGate: (res) => {
                if (res.action === "accept") answeredContent = res.content;
            },
        });
        await dispatchGateSlashCommand("answer", ["staging"], "/answer staging", gateCtx);
        assert.deepEqual(answeredContent, { environment: "staging" });

        // Multiple pending permission gates -> bare `/approve` fails closed naming the ambiguity
        pendingGates.set("3333cccc", {
            kind: "permission",
            id: "3333cccc",
            sessionId: "1#s1",
            request: {
                sessionId: "1#s1",
                title: "edit b.ts",
                subject: { type: "command", command: "edit b.ts", cwd: "/tmp" },
                options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }],
            },
            resolveGate: () => {},
        });
        pendingGates.set("4444dddd", {
            kind: "permission",
            id: "4444dddd",
            sessionId: "1#s1",
            request: {
                sessionId: "1#s1",
                title: "edit c.ts",
                subject: { type: "command", command: "edit c.ts", cwd: "/tmp" },
                options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }],
            },
            resolveGate: () => {},
        });
        await dispatchGateSlashCommand("approve", [], "/approve", gateCtx);
        assert.match(errText, /Ambiguous gate target/u);
    }

    // 7. End-to-end REPL + CLI subcommand parity (#369, #370 Items 3-4, #372 Items 1-6)
    const tmpDir = mkdtempSync(join(tmpdir(), "plurnk-wave-e2e-"));
    let sessionNewCalls = 0;
    const actionCalls: Array<{ kind: string; params: Record<string, unknown> }> = [];
    const titlesSet: Array<{ sessionId: string; title: string }> = [];
    const receivedPrompts: string[] = [];

    const shareSrc = join(tmpDir, "share-src");
    const shareTar = join(tmpDir, "share.tar.gz");
    mkdirSync(shareSrc, { recursive: true });
    writeFileSync(join(shareSrc, "census.md"), "# Auto Share\n", "utf8");
    await packTarGzDirectory(shareSrc, shareTar);

    const agentApp = createAcpAgent({ name: "wave-parity-agent" })
        .onRequest(methods.agent.initialize, async () => ({
            protocolVersion: PROTOCOL_VERSION,
            info: { name: "@plurnk/plurnk-service", version: "1.0.0" },
            capabilities: { session: { prompt: {}, resume: {}, fork: {} } },
        }))
        .onRequest(methods.agent.session.new, async () => {
            sessionNewCalls += 1;
            return {
                sessionId: "1#session1",
                configOptions: [],
                _meta: { plurnk: { workspace: { id: 1, name: "ws1", projectRoot: tmpDir }, sessionName: "session1" } },
            };
        })
        .onRequest(methods.agent.session.resume, async ({ client, params }) => {
            await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: { sessionUpdate: "replay_complete" },
            });
            return {
                configOptions: [],
                _meta: { plurnk: { workspace: { id: 1, name: "ws1", projectRoot: tmpDir }, sessionName: "session1" } },
            };
        })
        .onRequest(methods.agent.session.setTitle, async ({ params }) => {
            titlesSet.push({ sessionId: params.sessionId, title: params.title });
            return { title: params.title };
        })
        .onRequest(methods.agent.session.list, async ({ params }) => {
            const archived = (params._meta as { plurnk?: { archived?: string } } | undefined)?.plurnk?.archived;
            return {
                sessions: [
                    { sessionId: "1#session1", cwd: tmpDir, title: "Active" },
                    ...(archived === "include" || archived === "only"
                        ? [{ sessionId: "1#old", cwd: tmpDir, title: "Archived", _meta: { plurnk: { archivedAt: "2026-12-01T00:00:00Z" } } }]
                        : []),
                ],
            };
        })
        .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
            const txt = params.prompt.map((b) => ("text" in b && typeof b.text === "string" ? b.text : "")).join("");
            receivedPrompts.push(txt);
            await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                    sessionUpdate: "agent_message_chunk",
                    messageId: `m-${String(receivedPrompts.length)}`,
                    content: { type: "text", text: "Here is code:\n```ts\nconst ok = true;\n```" },
                },
            });
            await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                    sessionUpdate: "state_update",
                    state: "idle",
                    stopReason: "end_turn",
                    _meta: { plurnk: { terminal: { status: 200, turnCount: 1 } } },
                },
            });
            return { messageId: `m-${String(receivedPrompts.length)}` };
        })
        .onRequest(
            "_plurnk/action",
            (raw) => raw as { kind: string; params?: Record<string, unknown> },
            async ({ params }) => {
                const p = params.params ?? {};
                actionCalls.push({ kind: params.kind, params: p });
                if (params.kind === "workspace.create" || params.kind === "workspace.attach") {
                    return {
                        workspaceId: 1,
                        workspaceName: String(p.name ?? "ws1"),
                        projectRoot: p.projectRoot === null ? null : tmpDir,
                    };
                }
                if (params.kind === "workspace.list") {
                    return {
                        workspaces: [
                            { id: 1, name: "ws1", projectRoot: tmpDir, createdAt: "2026-12-01" },
                            ...(p.archived === "include" || p.archived === "only"
                                ? [{ id: 2, name: "ws-arch", projectRoot: null, createdAt: "2026-11-01", archivedAt: "2026-12-01" }]
                                : []),
                        ],
                    };
                }
                if (params.kind === "workspace.archive") {
                    return { workspaceName: p.workspace, archived: p.archived };
                }
                if (params.kind === "workspace.sessions") {
                    return {
                        sessions: [
                            { name: "session1", lifecycle: "idle" },
                            ...(p.archived === "include" || p.archived === "only"
                                ? [{ name: "old", lifecycle: "idle", archivedAt: "2026-12-01" }]
                                : []),
                        ],
                    };
                }
                if (params.kind === "workspace.session.archive") {
                    return { session: p.session, archived: p.archived };
                }
                if (params.kind === "service.usage.status") {
                    return {
                        days: 7,
                        timeZone: "UTC",
                        window: { turns: 3, inputTokens: 1000, outputTokens: 500, costUsd: "0.0150", unknownCostTurns: 0 },
                        lifetime: { turns: 10, inputTokens: 5000, outputTokens: 2000, costUsd: "0.0500", unknownCostTurns: 0 },
                        byModel: [],
                        daily: [],
                    };
                }
                if (params.kind === "models.list") {
                    if (p.provider === "broken") {
                        throw new RequestError(-32602, "Unknown provider", {
                            type: "https://problems.plurnk.xyz/models/provider-unknown",
                            title: "Unknown provider",
                            status: 400,
                            detail: "Provider 'broken' is not registered.",
                        });
                    }
                    return {
                        items: [
                            { selector: "openai/gpt-5-mini", name: "GPT-5 Mini", contextWindow: 128000, pricing: { inputPerMillionUsd: "0.25" }, ready: true },
                            { selector: "anthropic/claude-opus", name: "Claude Opus", contextWindow: 200000, pricing: { inputPerMillionUsd: "15.00" }, ready: true },
                        ],
                        total: 2,
                    };
                }
                if (params.kind === "session.loops") {
                    return {
                        items: [
                            {
                                sequence: 1,
                                opening: "First loop question",
                                finalStatus: 200,
                                updates: [
                                    {
                                        sessionUpdate: "agent_message_chunk",
                                        messageId: "l1",
                                        content: { type: "text", text: "Loop 1 reply" },
                                    },
                                ],
                            },
                        ],
                    };
                }
                if (params.kind === "log.read") {
                    return {
                        entries: [
                            { id: 1, coordinate: "2/1/1", loopSeq: 2, origin: "model", op: "read", status: 200, target: "SPEC.md" },
                        ],
                    };
                }
                if (params.kind === "service.mcp.list") {
                    return { definitions: [] };
                }
                if (params.kind === "service.config.set") {
                    return { entry: { key: p.key, value: "", secret: true, configured: true, origin: "service" } };
                }
                return {};
            },
        );

    const acpServer = new AcpServer({ agent: agentApp });
    const handler = createNodeHttpHandler(acpServer);
    const httpServer = http.createServer((req, res) => {
        if (req.url?.startsWith("/share")) {
            res.writeHead(200, { "content-type": "application/gzip" });
            createReadStream(shareTar).pipe(res);
            return;
        }
        handler(req, res);
    });
    await new Promise<void>((r) => httpServer.listen(0, "127.0.0.1", r));
    const port = (httpServer.address() as AddressInfo).port;
    const url = `http://127.0.0.1:${String(port)}/acp`;

    try {
        const runChildCli = async (
            args: readonly string[],
            stdinInput?: string,
        ): Promise<{ readonly status: number | null; readonly stdout: string; readonly stderr: string }> =>
            await new Promise((resolveRun, rejectRun) => {
                const child = spawn(process.execPath, ["bin/plurnk.js", ...args], {
                    cwd: repoRoot,
                    env: { ...process.env, HOME: tmpDir, XDG_STATE_HOME: tmpDir, PLURNK_ACP_URL: url },
                    stdio: ["pipe", "pipe", "pipe"],
                });
                let stdout = "";
                let stderr = "";
                child.stdout.setEncoding("utf8");
                child.stderr.setEncoding("utf8");
                child.stdout.on("data", (c: string) => {
                    stdout += c;
                });
                child.stderr.on("data", (c: string) => {
                    stderr += c;
                });
                child.once("error", rejectRun);
                child.once("close", (status) => resolveRun({ status, stdout, stderr }));
                child.stdin.end(stdinInput ?? "");
            });

        // 7a. `--scope service` family command skips `session/new`!
        const subService = await runChildCli(["mcp", "--scope", "service", "list"]);
        assert.equal(subService.status, 0, subService.stderr);
        assert.equal(sessionNewCalls, 0, "--scope service family command must never create a workspace/session");

        // 7b. `--json` subcommand failure writes `{"schemaVersion":6,"problem":...}` to stdout and keeps stderr empty!
        const subErrJson = await runChildCli(["--json", "models", "--provider", "broken"]);
        assert.notEqual(subErrJson.status, 0);
        assert.equal(subErrJson.stderr, "", "--json subcommand failure must keep stderr empty");
        const parsedProblem = JSON.parse(subErrJson.stdout) as { schemaVersion: number; problem: { type: string } };
        assert.equal(parsedProblem.schemaVersion, 6);
        assert.equal(parsedProblem.problem.type, "https://problems.plurnk.xyz/models/provider-unknown");

        // 7c. Piped `stdin` value on `plurnk config --scope service set OPENAI_API_KEY` (#373 Item 3)
        const subCfgPipe = await runChildCli(["config", "--scope", "service", "set", "OPENAI_API_KEY"], "sk-piped-secret-99\n");
        assert.equal(subCfgPipe.status, 0, subCfgPipe.stderr);
        assert.deepEqual(
            actionCalls.find((c) => c.kind === "service.config.set")?.params,
            { key: "OPENAI_API_KEY", value: "sk-piped-secret-99" },
        );

        // 7d. CLI `loops`, `loop 1`, `models --sort cost-asc --max-cost 1`, `workspace create --no-project-root`, `log read --loop-seq 2`
        for (const cliArgs of [
            ["loops", "--workspace", "ws1"],
            ["loop", "1", "--workspace", "ws1"],
            ["models", "--sort", "cost-asc", "--max-cost", "1"],
            ["workspace", "create", "headless-ws", "--no-project-root"],
            ["workspace", "list", "--archived"],
            ["session", "list", "--workspace", "ws1", "--archived"],
            ["log", "read", "--workspace", "ws1", "--loop-seq", "2"],
        ]) {
            const r = await runChildCli(cliArgs);
            assert.equal(r.status, 0, `CLI ${cliArgs.join(" ")} failed: ${r.stderr}`);
        }
        assert.ok(actionCalls.some((c) => c.kind === "models.list" && c.params.sort === "cost-asc" && c.params.maxInputPer1M === 1));
        assert.ok(actionCalls.some((c) => c.kind === "workspace.create" && c.params.name === "headless-ws" && c.params.projectRoot === null));
        assert.ok(actionCalls.some((c) => c.kind === "log.read" && c.params.loopSeq === 2));

        // 7e. REPL parity: `...` preserved verbatim, `/help <verb>` & `/help unknown`, `/usage`, `/copy` & `/copy code`, zero-arg `/share`, `/title`, `/session archive|unarchive`, `/workspace archive|unarchive`, `/models --sort cost`
        const shareDir = join(tmpDir, "auto-share-cwd");
        mkdirSync(shareDir, { recursive: true });
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        const events = new PassThrough();
        let replOut = "";
        let replErr = "";
        let replEvt = "";
        stdout.on("data", (c) => (replOut += String(c)));
        stderr.on("data", (c) => (replErr += String(c)));
        events.on("data", (c) => (replEvt += String(c)));

        const replPromise = runReplSession(
            {
                url,
                explicitAcpUrl: true,
                host: "127.0.0.1",
                port,
                credential: new Credential({ HOME: tmpDir, XDG_STATE_HOME: tmpDir }),
                env: { HOME: tmpDir, XDG_STATE_HOME: tmpDir },
                cwd: shareDir,
                workspace: "ws1",
                sessionId: "session1",
                termSession: "session1",
                autostart: false,
                daemonTimeoutMs: 2000,
                oauthTimeoutMs: 2000,
                cancelGraceMs: 200,
                yolo: true,
                auto: false,
                bell: false,
                json: false,
                previewLines: 3,
                historyEntries: 5,
                mermaidTimeoutMs: 1000,
                color: "never",
            },
            { stdin, stdout, stderr, events, reasoning: new PassThrough() },
        );

        for (const line of [
            "... verbatim ellipsis prompt",
            "/help models",
            "/help definitely-not-a-command",
            "/usage",
            "/title My Sprint Session",
            "/sessions --archived",
            "/session archive old",
            "/session unarchive old",
            "/workspaces --archived",
            "/workspace archive ws-arch",
            "/workspace unarchive ws-arch",
            "/models --sort cost-asc --max-cost 1",
            "/share",
        ]) {
            stdin.write(`${line}\n`);
        }
        const waitDeadline = Date.now() + 3000;
        while (!receivedPrompts.includes("... verbatim ellipsis prompt") && Date.now() < waitDeadline) {
            await new Promise((r) => setTimeout(r, 15));
        }
        stdin.write("/copy\n");
        stdin.write("/copy code\n");
        stdin.write("/quit\n");

        assert.equal(await replPromise, 0);
        assert.ok(
            receivedPrompts.includes("... verbatim ellipsis prompt"),
            "retired `...` prefix must pass through verbatim without stripping",
        );
        assert.match(replOut, /\/models \[search\.\.\.\]/u);
        assert.match(replErr, /unknown-command/u);
        assert.match(replOut, /Window:\s+.*\$0\.0150/u);
        assert.equal(titlesSet.at(-1)?.title, "My Sprint Session");
        assert.match(replOut, /copied reply/u);
        assert.match(replOut, /copied code block/u);
        assert.match(replEvt, /"sessionUpdate":"clipboard_copy","kind":"code","text":"const ok = true;"/u);
        const autoShared = readdirSync(shareDir).filter((f) => f.startsWith("plurnk-share-"));
        assert.equal(autoShared.length, 1, "zero-arg /share creates default timestamped share bundle");
        assert.equal(existsSync(join(shareDir, autoShared[0]!, "census.md")), true);
    } finally {
        await acpServer.close();
        httpServer.closeAllConnections();
        await new Promise<void>((r) => httpServer.close(() => r()));
        rmSync(tmpDir, { recursive: true, force: true });
    }
});
