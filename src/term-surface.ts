// Terminal substrate on `@earendil-works/pi-tui` ({§cli-term-mode},
// {§cli-color-policy}, {§cli-rendering}, {§cli-markdown-projection}).

import { stripVTControlCharacters } from "node:util";
import {
    Container,
    Editor,
    formatProgramResume,
    formatProgramResumeClear,
    getKeybindings,
    Image,
    ProcessTerminal,
    Spacer,
    Text,
    TuiMainScreen,
    type AutocompleteProvider,
    type Component,
    type ProgramResumeCommand,
    type ProgramStatus,
    type Terminal,
    type TerminalColorScheme,
    type TerminalColors,
    type TuiInputListener,
} from "@earendil-works/pi-tui";
import {
    attention,
    backgroundScheme,
    bell,
    buildHeader,
    colorEnabled,
    colorFgBgScheme,
    concluded,
    desktopNotification,
    editorTheme,
    formatThemeStatus,
    getThemeMode,
    getThemeOverride,
    hyperlink,
    isColorMode,
    isThemeMode,
    learnScheme,
    ModelText,
    paint,
    renderSubmittedInput,
    resolveScheme,
    resumeCommand,
    setThemeMode,
    windowTitle,
    withColorOutput,
    type AttentionReason,
    type AttentionSink,
    type ColorOutput,
    type DesktopNotificationContext,
    type Role,
    type ThemeMode,
} from "./color.ts";
import {
    displayWidth,
    formatCompactCount,
    formatDurationSummary,
    formatLoopMetrics,
    markdownTheme,
    previewLines,
    renderActiveLiveLine,
    renderLoopSummary,
    renderMarkdownDocument,
    renderMermaid,
    renderModelReply,
    renderNoteBlock,
    renderOperationBlock,
    renderReasoning,
} from "./markdown.ts";
import {
    compareCoordinates,
    ComposerEditor,
    EMPTY_COMPOSER_HINT,
    formatComposerHint,
    parseCoordinate,
    SingleLineText,
    TailText,
    TranscriptSlot,
    type ComposerHintState,
    type CoordinateTuple,
    type TailReservationStage,
} from "./term-components.ts";

export {
    attention,
    backgroundScheme,
    bell,
    buildHeader,
    colorEnabled,
    colorFgBgScheme,
    concluded,
    desktopNotification,
    displayWidth,
    editorTheme,
    formatCompactCount,
    formatComposerHint,
    formatDurationSummary,
    formatLoopMetrics,
    formatThemeStatus,
    getThemeMode,
    getThemeOverride,
    hyperlink,
    isColorMode,
    isThemeMode,
    learnScheme,
    markdownTheme,
    ModelText,
    paint,
    previewLines,
    renderActiveLiveLine,
    renderLoopSummary,
    renderMarkdownDocument,
    renderMermaid,
    renderModelReply,
    renderNoteBlock,
    renderOperationBlock,
    renderReasoning,
    renderSubmittedInput,
    resolveScheme,
    resumeCommand,
    setThemeMode,
    TailText,
    windowTitle,
    withColorOutput,
    type AttentionReason,
    type AttentionSink,
    type ColorOutput,
    type ComposerHintState,
    type DesktopNotificationContext,
    type ProgramResumeCommand,
    type ProgramStatus,
    type Role,
    type TailReservationStage,
    type ThemeMode,
};

type TurnResponse = {
    readonly text: string;
    readonly coordinate: CoordinateTuple | null;
    readonly loopSeq: number | null;
    readonly terminal: boolean;
};

export default class TermSurface {
    readonly #terminal: Terminal;
    readonly #screen: TuiMainScreen;
    readonly #transcript = new Container();
    readonly #live = new TailText(() => 3);
    readonly #turn = new Container();
    #turnResponses: TurnResponse[] = [];
    #slotEpoch = 0;
    readonly #toolCallSlots = new Map<string, TranscriptSlot>();
    #lastLoopHamster: TranscriptSlot | null = null;
    #promptHistory: string[] = [];
    readonly #status = new SingleLineText();
    readonly #input = new Container();
    readonly #pending = new SingleLineText();
    readonly #composer: ComposerEditor;
    readonly editor: Editor;
    #review: Component | null = null;
    #reviewing = false;
    #dialog: Component | null = null;
    #started = false;
    #titled = false;
    #lastWasSpacer = false;
    #progressActive = false;
    #lastStatusKey = "";
    #resumeToken: string | undefined;
    #resumeReported = false;
    #suspending = false;
    #suspendSender: () => void = () => {
        if (process.platform !== "win32") {
            process.kill(process.pid, "SIGSTOP");
        }
    };

    constructor(terminal: Terminal = new ProcessTerminal()) {
        getKeybindings().setUserBindings({
            "tui.input.submit": ["enter", "ctrl+enter", "super+enter"],
            "tui.select.confirm": ["enter", "ctrl+enter", "super+enter"],
        });
        this.#terminal = terminal;
        this.#screen = new TuiMainScreen(terminal, true);
        this.#composer = new ComposerEditor(
            this.#screen,
            editorTheme,
            { paddingX: 0, autocompleteMaxVisible: 8 },
            EMPTY_COMPOSER_HINT,
        );
        this.editor = this.#composer;
        this.#input.addChild(this.editor);
        this.#screen.addChild(this.#transcript);
        this.#screen.addChild(this.#turn);
        this.#screen.addChild(this.#live);
        this.#screen.addChild(this.#input);
        this.#screen.addChild(this.#status);
        this.#screen.setFocus(this.editor);
        this.#screen.onTerminalColorSchemeChange((scheme) => this.#askScheme(scheme));
        this.#screen.setSuspendSignalHandler(() => {
            void this.suspend();
        });
    }

    get columns(): number {
        return this.#terminal.columns;
    }

    get rows(): number {
        return this.#terminal.rows;
    }

    get chromeChildCount(): number {
        return this.#screen.children.length;
    }

    renderLiveLines(width = this.#terminal.columns): string[] {
        return this.#live.render(width);
    }

    renderStatusLines(width = this.#terminal.columns): string[] {
        return this.#status.render(width);
    }

    createEditor(placeholder = ""): Editor {
        return new ComposerEditor(this.#screen, editorTheme, { paddingX: 0, autocompleteMaxVisible: 8 }, placeholder);
    }

    get reviewing(): boolean {
        return this.#reviewing;
    }

    get dialogOpen(): boolean {
        return this.#dialog !== null;
    }

    get promptHistory(): readonly string[] {
        return this.#promptHistory;
    }

    get liveStage(): TailReservationStage {
        return this.#live.stage;
    }

    requestRender(): void {
        this.#screen.requestRender();
    }

    forceRedraw(): void {
        this.#screen.invalidate();
        this.#screen.requestRender(true);
    }

    writeRaw(sequence: string): void {
        this.#terminal.write(sequence);
    }

    setSuspendSender(sender: () => void): void {
        this.#suspendSender = sender;
    }

    setProgramResumeToken(token: string | undefined): void {
        this.#resumeToken = token !== undefined && token.length > 0 ? token : undefined;
    }

    reportProgramResume(command: ProgramResumeCommand): void {
        if (!this.#resumeToken || !this.#started) return;
        const sender = {
            token: this.#resumeToken,
            pid: process.pid,
            time: Math.floor(Date.now() / 1000),
        };
        const encoded = formatProgramResume(command, sender) ?? formatProgramResumeClear(sender);
        this.#terminal.write(encoded);
        this.#resumeReported = true;
    }

    clearProgramResume(): void {
        if (!this.#resumeToken || !this.#resumeReported) return;
        const sender = {
            token: this.#resumeToken,
            pid: process.pid,
            time: Math.floor(Date.now() / 1000),
        };
        this.#terminal.write(formatProgramResumeClear(sender));
        this.#resumeReported = false;
    }

    setProgress(active: boolean): void {
        if (this.#progressActive === active) return;
        this.#progressActive = active;
        if (this.#started) {
            this.#terminal.setProgress?.(active);
        }
    }

    setProgramStatus(status: ProgramStatus): void {
        const key = `${status.state}:${status.kind ?? ""}:${status.message ?? ""}`;
        if (this.#lastStatusKey === key) return;
        this.#lastStatusKey = key;
        if (this.#started) {
            this.#terminal.setProgramStatus?.({ app: "plurnk", ...status });
        }
    }

    invalidateTheme(): void {
        this.#screen.invalidate();
        this.#screen.requestRender();
    }

    renderNow(): void {
        if (this.#started) {
            this.#screen.renderNow();
        }
    }

    setDialog(component: Component | null): void {
        if (component !== null && this.#dialog !== null) {
            throw new Error("An input dialog is already open.");
        }
        this.#dialog = component;
        this.#showInput();
    }

    get #focus(): Component {
        return this.#dialog ?? (this.#reviewing ? this.#review : null) ?? this.editor;
    }

    // {§cli-inline-review} — swap components, never reconstruct the composer's editing state.
    setReview(component: Component | null, count: number): void {
        if (component === null) {
            this.#reviewing = false;
        } else if (this.#review === null && this.editor.getText().length === 0) {
            this.#reviewing = true;
        }
        this.#review = component;
        this.#pending.setText(`${String(count)} pending review${count === 1 ? "" : "s"} · /review · /cancel`);
        this.#showInput();
    }

    openReview(): boolean {
        if (this.#review === null) return false;
        this.#reviewing = true;
        this.#showInput();
        return true;
    }

    leaveReview(): boolean {
        if (!this.#reviewing) return false;
        this.#reviewing = false;
        this.#showInput();
        return true;
    }

    #showInput(): void {
        this.#input.clear();
        if (this.#dialog !== null) {
            this.#input.addChild(this.#dialog);
        } else if (this.#reviewing && this.#review !== null) {
            this.#input.addChild(this.#review);
        } else {
            if (this.#review !== null) {
                this.#input.addChild(this.#pending);
            }
            this.#input.addChild(this.editor);
        }
        this.#screen.setFocus(this.#focus);
        this.#screen.requestRender();
    }

    start(): void {
        if (this.#started) return;
        this.#started = true;
        this.#screen.start();
        this.#screen.setFocus(this.#focus);
        if (colorEnabled()) {
            this.#screen.setTerminalColorSchemeNotifications(true);
            const apply = ({ background }: TerminalColors): void => {
                if (background !== undefined) {
                    learnScheme(backgroundScheme(background));
                    this.#screen.invalidate();
                    this.#screen.requestRender();
                }
            };
            void this.#screen.queryTerminalColors({ timeoutMs: 100, onLateReply: apply }).then(apply);
        }
    }

    async learnGround(): Promise<void> {
        if (!colorEnabled()) return;
        const probe = new TuiMainScreen(this.#terminal, true);
        probe.start();
        try {
            const { background } = await probe.queryTerminalColors({ timeoutMs: 100 });
            if (background !== undefined) {
                learnScheme(backgroundScheme(background));
            }
        } finally {
            probe.stop();
        }
    }

    #askScheme(reported: TerminalColorScheme): void {
        const apply = ({ background }: TerminalColors): void => {
            learnScheme(background === undefined ? reported : backgroundScheme(background));
            this.#screen.invalidate();
            this.#screen.requestRender();
        };
        void this.#screen.queryTerminalColors({ timeoutMs: 100, onLateReply: apply }).then(apply);
    }

    stop(): void {
        if (!this.#started) return;
        this.#started = false;
        try {
            this.#screen.renderNow();
        } finally {
            if (this.#progressActive) {
                this.#progressActive = false;
                this.#terminal.setProgress?.(false);
            }
            if (this.#lastStatusKey.length > 0 && !this.#lastStatusKey.startsWith("clear:")) {
                this.#lastStatusKey = "";
                this.#terminal.setProgramStatus?.({ state: "clear", app: "plurnk" });
            }
            this.#screen.stop();
            this.clearTitle();
        }
    }

    setTitle(title: string): void {
        if (!this.#titled) {
            this.#terminal.write("\x1b[22;0t");
            this.#titled = true;
        }
        this.#terminal.setTitle(title);
    }

    clearTitle(): void {
        if (!this.#titled) return;
        this.#titled = false;
        this.#terminal.write("\x1b[23;0t");
    }

    resetToolCallSlots(): void {
        this.#slotEpoch += 1;
        this.#toolCallSlots.clear();
        this.#lastLoopHamster = null;
        this.#promptHistory = [];
    }

    static #shouldArchiveBeforeSlot(
        response: TurnResponse,
        slotCoord: CoordinateTuple | null,
    ): boolean {
        if (response.terminal) {
            return slotCoord !== null && response.loopSeq !== null && slotCoord[0] > response.loopSeq;
        }
        if (slotCoord !== null && response.coordinate !== null) {
            return compareCoordinates(slotCoord, response.coordinate) >= 0;
        }
        return true;
    }

    #rebuildTurnContainer(): void {
        this.#turn.clear();
        for (const item of this.#turnResponses) {
            if (!item.terminal) {
                this.#turn.addChild(new Text(item.text, 0, 0));
            }
        }
    }

    #archiveResponses(responses: readonly TurnResponse[], summaryAside?: string | null): boolean {
        const items = [...responses];
        let attachedSummary = false;
        if (typeof summaryAside === "string" && summaryAside.length > 0 && items.length > 0) {
            const lastIdx = items.length - 1;
            const last = items[lastIdx]!;
            const decorated = TermSurface.#decorateHamsterHeader(last.text, summaryAside);
            if (decorated !== null) {
                items[lastIdx] = { ...last, text: decorated };
                attachedSummary = true;
            }
        }
        for (const item of items) {
            const slot = new TranscriptSlot(this.#slotEpoch, item.coordinate, item.text);
            this.#transcript.addChild(slot);
            this.#lastWasSpacer = false;
            const firstLine = item.text.split("\n", 1)[0] ?? "";
            if (TermSurface.#isReplyHeaderLine(firstLine)) {
                this.#lastLoopHamster = slot;
            }
        }
        return attachedSummary;
    }

    #insertSlot(slot: TranscriptSlot): void {
        if (slot.coordinate !== null) {
            const idx = this.#transcript.children.findIndex(
                (child) =>
                    child instanceof TranscriptSlot &&
                    child.epoch === this.#slotEpoch &&
                    child.coordinate !== null &&
                    compareCoordinates(slot.coordinate!, child.coordinate) < 0,
            );
            if (idx >= 0) {
                this.#transcript.children.splice(idx, 0, slot);
                return;
            }
        }
        if (this.#turnResponses.length > 0) {
            const toArchive: TurnResponse[] = [];
            const remaining: TurnResponse[] = [];
            for (const response of this.#turnResponses) {
                if (TermSurface.#shouldArchiveBeforeSlot(response, slot.coordinate)) {
                    toArchive.push(response);
                } else {
                    remaining.push(response);
                }
            }
            if (toArchive.length > 0) {
                this.#turnResponses = remaining;
                this.#rebuildTurnContainer();
                this.#archiveResponses(toArchive);
            }
        }
        this.#transcript.addChild(slot);
        if (slot.hasContent) {
            this.#lastWasSpacer = slot.trailingBlankLine;
        }
    }

    reserveToolCall(toolCallId: string): void {
        if (toolCallId.length === 0 || this.#toolCallSlots.has(toolCallId)) return;
        const slot = new TranscriptSlot(this.#slotEpoch, parseCoordinate(toolCallId));
        this.#toolCallSlots.set(toolCallId, slot);
        this.#insertSlot(slot);
    }

    upsertToolCall(toolCallId: string, text: string, trailingBlankLine = false): void {
        const existing = this.#toolCallSlots.get(toolCallId);
        if (existing !== undefined) {
            existing.setText(text, trailingBlankLine);
            if (this.#transcript.children.at(-1) === existing) {
                this.#lastWasSpacer = existing.trailingBlankLine;
            }
            this.#status.invalidate();
            this.#screen.requestRender();
            return;
        }
        if (text.replace(/\n$/u, "").length === 0) {
            return;
        }
        const slot = new TranscriptSlot(
            this.#slotEpoch,
            parseCoordinate(toolCallId),
            text,
            trailingBlankLine,
        );
        if (toolCallId.length > 0) {
            this.#toolCallSlots.set(toolCallId, slot);
        }
        this.#insertSlot(slot);
        this.#status.invalidate();
        this.#screen.requestRender();
    }

    addImage(base64Data: string, mimeType: string, filename?: string): void {
        if (base64Data.length === 0) return;
        if (this.#turnResponses.length > 0) {
            this.archiveTurn();
        }
        const img = new Image(
            base64Data,
            mimeType,
            { fallbackColor: (str: string) => paint(str, "dim") },
            {
                maxWidthCells: 60,
                maxHeightCells: 20,
                ...(filename !== undefined ? { filename } : {}),
            },
        );
        this.#transcript.addChild(img);
        this.#lastWasSpacer = false;
        this.#status.invalidate();
        this.#screen.requestRender();
    }

    append(text: string): void {
        if (this.#turnResponses.length > 0) {
            this.archiveTurn();
        }
        const normalized = text.replace(/\n$/u, "");
        if (normalized.length === 0) {
            if (this.#lastWasSpacer) return;
            this.#transcript.addChild(new Spacer(1));
            this.#lastWasSpacer = true;
        } else {
            this.#transcript.addChild(new Text(normalized, 0, 0));
            this.#lastWasSpacer = false;
        }
        this.#status.invalidate();
        this.#screen.requestRender();
    }

    // {§cli-markdown-projection} — Interim responses sit in #turn during the turn; terminal replies (`done`/`fail`) buffer off-screen until archive so trailing same-loop ops append cleanly without above-viewport redraws (#332).
    addResponse(text: string, coordinate?: string | null, op?: string | null): void {
        const normalized = text.replace(/\n$/u, "");
        if (normalized.length === 0) return;
        const terminal = op === "done" || op === "fail";
        const parsed = parseCoordinate(coordinate);
        const entry: TurnResponse = {
            text: normalized,
            coordinate: terminal ? null : parsed,
            loopSeq: parsed !== null ? parsed[0] : null,
            terminal,
        };
        if (terminal) {
            this.#turnResponses.push(entry);
            return;
        }
        if (this.#turnResponses.some((r) => r.terminal)) {
            const firstTerminalIdx = this.#turnResponses.findIndex((r) => r.terminal);
            this.#turnResponses.splice(firstTerminalIdx, 0, entry);
        } else {
            this.#turnResponses.push(entry);
        }
        this.#turn.addChild(new Text(normalized, 0, 0));
        this.#status.invalidate();
        this.#screen.requestRender();
    }

    static #isReplyHeaderLine(firstLine: string): boolean {
        const plain = stripVTControlCharacters(firstLine).trim();
        return plain === "🐹" || /^\[[^\]\s]+\]$/u.test(plain);
    }

    static #decorateHamsterHeader(raw: string, summaryAside: string): string | null {
        const nl = raw.indexOf("\n");
        const firstLine = nl >= 0 ? raw.slice(0, nl) : raw;
        if (!TermSurface.#isReplyHeaderLine(firstLine)) {
            return null;
        }
        const decoratedFirst = `${firstLine} ${paint(summaryAside, "dim")}`;
        return nl >= 0 ? `${decoratedFirst}${raw.slice(nl)}` : decoratedFirst;
    }

    archiveTurn(summaryAside?: string | null): boolean {
        const isLoopConclusion = summaryAside !== undefined;
        if (this.#turnResponses.length === 0) {
            if (isLoopConclusion && this.#lastLoopHamster !== null) {
                const target = this.#lastLoopHamster;
                this.#lastLoopHamster = null;
                if (typeof summaryAside === "string" && summaryAside.length > 0) {
                    const decorated = TermSurface.#decorateHamsterHeader(target.rawText, summaryAside);
                    if (decorated !== null) {
                        target.setText(decorated, target.trailingBlankLine);
                        this.#status.invalidate();
                        this.#screen.requestRender();
                        return true;
                    }
                }
            } else if (isLoopConclusion) {
                this.#lastLoopHamster = null;
            }
            return false;
        }
        const responses = [...this.#turnResponses];
        this.#turnResponses = [];
        this.#turn.clear();
        const attachedSummary = this.#archiveResponses(responses, summaryAside);
        if (isLoopConclusion) {
            this.#lastLoopHamster = null;
        }
        this.#status.invalidate();
        this.#screen.requestRender();
        return attachedSummary;
    }

    setLive(text: string | null): void {
        this.#live.setText(text ?? "");
        this.#screen.requestRender();
    }

    setLiveActivity(text: string | null): void {
        this.#live.setActivity(text ?? "");
        this.#screen.requestRender();
    }

    setLiveStage(stage: TailReservationStage): void {
        if (this.#live.stage === stage) return;
        this.#live.setStage(stage);
        this.#screen.requestRender();
    }

    expandLiveForReasoning(): void {
        if (this.#live.stage === "activity") {
            this.setLiveStage("full");
        }
    }

    setLoopActive(active: boolean): void {
        if (!active) {
            this.setLiveStage("none");
            return;
        }
        if (this.#live.stage === "none") {
            this.setLiveStage("activity");
        }
    }

    setStatus(text: string): void {
        this.#status.setText(text);
        this.#screen.requestRender();
    }

    setPlaceholder(placeholder: string): void {
        if (this.#composer.setPlaceholder(placeholder)) {
            this.#screen.requestRender();
        }
    }

    setInput(text: string): void {
        this.editor.setText(text);
        this.#screen.requestRender();
    }

    insertInput(text: string): void {
        this.editor.insertTextAtCursor(text);
        this.#screen.requestRender();
    }

    recordPrompt(prompt: string): void {
        const trimmed = prompt.trim();
        if (trimmed.length === 0) return;
        if (this.#promptHistory.at(-1) === trimmed) return;
        this.#promptHistory.push(trimmed);
        this.editor.addToHistory(prompt);
    }

    recordPromptHistory(promptsChronological: readonly string[]): void {
        for (const prompt of promptsChronological) {
            this.recordPrompt(prompt);
        }
    }

    addHistory(promptsNewestFirst: readonly string[]): void {
        this.recordPromptHistory(promptsNewestFirst.toReversed());
    }

    setAutocompleteProvider(provider: AutocompleteProvider): void {
        this.editor.setAutocompleteProvider({
            ...provider,
            applyCompletion: (lines, cursorLine, cursorCol, item, prefix) => {
                const lcp = (item as { readonly lcp?: string }).lcp;
                const res = provider.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
                if (typeof lcp === "string" && lcp.length > prefix.length) {
                    queueMicrotask(() => {
                        if (!this.editor.isShowingAutocomplete()) {
                            this.editor.handleInput("\t");
                        }
                    });
                }
                return res;
            },
        });
    }

    addInputListener(listener: TuiInputListener): () => void {
        return this.#screen.addInputListener(listener);
    }

    async suspend(sendStop?: () => void): Promise<void> {
        if (!this.#started || process.platform === "win32" || this.#suspending) return;
        this.#suspending = true;
        await this.#terminal.drainInput?.(200, 20);
        if (this.#progressActive) {
            this.#terminal.setProgress?.(false);
        }
        this.#screen.stop();
        await new Promise<void>((resolveResume) => {
            const onCont = (): void => {
                this.#suspending = false;
                if (this.#started) {
                    this.#screen.start();
                    if (this.#progressActive) {
                        this.#terminal.setProgress?.(true);
                    }
                    this.#screen.setFocus(this.#focus);
                    this.#screen.invalidate();
                    this.#screen.requestRender(true);
                }
                resolveResume();
            };
            process.once("SIGCONT", onCont);
            try {
                (sendStop ?? this.#suspendSender)();
            } catch (err) {
                process.removeListener("SIGCONT", onCont);
                onCont();
                throw err;
            }
        });
    }

    async handOff<T>(work: () => Promise<T> | T): Promise<T> {
        const wasStarted = this.#started;
        if (wasStarted) {
            await this.#terminal.drainInput?.(200, 20);
            this.#screen.stop();
        }
        try {
            return await work();
        } finally {
            if (wasStarted && this.#started) {
                this.#screen.start();
                this.#screen.setFocus(this.#focus);
                this.#screen.invalidate();
                this.#screen.requestRender(true);
            }
        }
    }
}
