// Term viewport keyboard shortcuts, config/command autocomplete cache, composer submission,
// and external editor handoff ({§cli-term-mode}, {§cli-model-selection}, {§cli-inline-review}, {§cli-interactive-command-discovery}).

import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, isAbsolute, relative, resolve } from "node:path";
import type { PassThrough } from "node:stream";
import {
    Container,
    fuzzyFilter,
    getNativeClipboard,
    Input,
    isKeyRelease,
    isKeyRepeat,
    matchesKey,
    SelectList,
    Text,
    type Component,
    type Focusable,
    type NativeClipboard,
    type SelectItem,
} from "@earendil-works/pi-tui";
import { extractDirectMcpExpression } from "@plurnk/plurnk-client-kit";
import type { CliCommonOptions } from "./cli-connection.ts";
import { expandLearnCommand } from "./commands.ts";
import { editInExternalEditor } from "./external-editor.ts";
import { stageImageAttachment } from "./repl-commands.ts";
import type { PresentationFrame, SessionPresenter } from "./session-presenter.ts";
import { makeAutocompleteProvider } from "./term-completion.ts";
import type Review from "./term-review.ts";
import type TermSurface from "./term-surface.ts";
import {
    editorTheme,
    ModelText,
    paint,
    renderSubmittedInput,
    type AttentionReason,
} from "./term-surface.ts";

export { editInExternalEditor };

export const ALT_SHORTCUTS: Readonly<Record<string, string>> = Object.freeze({
    m: "/models",
    s: "/workspaces",
    R: "/sessions",
    L: "/loops",
    N: "/workspace",
    M: "/members",
    x: "/stop",
    "?": "/help",
    e: "/editor",
    h: "/parent",
    l: "/enter",
    j: "/older",
    k: "/newer",
});

export const altShortcut = (forward: string): string | null => {
    if (isKeyRelease(forward)) return null;
    const m = forward.match(/^\x1b([a-zA-Z?])$/u);
    if (m !== null) {
        return ALT_SHORTCUTS[m[1]!] ?? null;
    }
    for (const [key, command] of Object.entries(ALT_SHORTCUTS)) {
        if (key === "?") {
            if (matchesKey(forward, "alt+?") || matchesKey(forward, "shift+alt+/")) {
                return command;
            }
            continue;
        }
        const lower = key.toLowerCase();
        if (key !== lower) {
            if (matchesKey(forward, `shift+alt+${lower}` as never)) {
                return command;
            }
        } else if (matchesKey(forward, `alt+${lower}` as never)) {
            return command;
        }
    }
    return null;
};

export const backTabShortcut = (forward: string): string | null =>
    !isKeyRelease(forward) && (matchesKey(forward, "shift+tab") || forward === "\x1b[Z") ? "/yolo" : null;

export interface TermViewportState {
    readonly options: CliCommonOptions;
    readonly replStdin: PassThrough;
    readonly termOut: NodeJS.WritableStream;
    readonly termErr: NodeJS.WritableStream;
    readonly surface: TermSurface | null;
    readonly review: Review | null;
    readonly attend: (reason: AttentionReason) => void;
    readonly presenter: SessionPresenter;
    initialPromptPrinted: boolean;
    initialWorkspaceConsumed: boolean;
    boundProjectRoot: string | null;
    daemonVersion?: string | null;
    ttftReceived?: boolean;
    clipboardProvider?: () => NativeClipboard | undefined;
    workspaceFilesFetcher?: ((query: string) => Promise<readonly string[]>) | null;
    cachedModels: string[];
    cachedEfforts: string[];
    cachedPersonas: string[];
    cachedSessions: string[];
    cachedWorkspaces: string[];
    cachedSkills: { readonly name: string; readonly description: string }[];
    cachedAvailableCommands: { readonly name: string; readonly description: string }[];
    cachedCursors?: string[];
    lastRewoundCursorId?: string | null;
    currentPersona: string | null;
    currentMode: string | null;
    providerModelsFetcher: ((provider: string) => Promise<readonly string[]>) | null;
    modelSearchFetcher: ((query: string) => Promise<readonly string[]>) | null;
    modelEffortsFetcher: ((selector: string) => Promise<readonly string[] | null>) | null;
    readonly cachedFamilyAliases: Map<string, string[]>;
    cachedEnabledMcpServers?: string[];
    readonly cachedMcpTools?: Map<string, readonly string[]>;
    currentTurns: number;
    cancelArmed: boolean;
    activeLocalOAuth: boolean;
    readonly focusedGateIds: string[];
    readonly suppressedStdoutQueue: string[];
    readonly localSubmittedPrompts: string[];
    updateSurfaceStatus(): void;
    ensureSurfaceStarted(): void;
    retireLiveReasoning(): void;
    renderToolCallToSurface(frame: Extract<PresentationFrame, { kind: "tool_call" }>): void;
}

export const applyAvailableCommandsToCache = (
    state: TermViewportState,
    rawCommands: readonly unknown[],
): void => {
    const nextSkills: { readonly name: string; readonly description: string }[] = [];
    const nextCommands: { readonly name: string; readonly description: string }[] = [];
    const seenSkills = new Set<string>();
    const seenCommands = new Set<string>();
    for (const rawCmd of rawCommands) {
        if (!rawCmd || typeof rawCmd !== "object") continue;
        const cmd = rawCmd as { type?: unknown; name?: unknown; description?: unknown };
        if (typeof cmd.name !== "string" || cmd.name.length === 0) continue;
        if (cmd.type === "skill") {
            if (seenSkills.has(cmd.name)) continue;
            seenSkills.add(cmd.name);
            nextSkills.push({
                name: cmd.name,
                description:
                    typeof cmd.description === "string" && cmd.description.length > 0
                        ? cmd.description
                        : "skill",
            });
        } else if (cmd.type === "command") {
            if (seenCommands.has(cmd.name)) continue;
            seenCommands.add(cmd.name);
            nextCommands.push({
                name: cmd.name,
                description:
                    typeof cmd.description === "string" && cmd.description.length > 0
                        ? cmd.description
                        : "command",
            });
        }
    }
    state.cachedSkills = nextSkills;
    state.cachedAvailableCommands = nextCommands;
};

export const flattenSelectOptionValues = (optionsList: readonly unknown[] | undefined): string[] => {
    if (!Array.isArray(optionsList)) return [];
    const values: string[] = [];
    for (const entry of optionsList) {
        if (!entry || typeof entry !== "object") continue;
        if ("options" in entry && Array.isArray((entry as { options?: unknown }).options)) {
            for (const sub of (entry as { options: readonly unknown[] }).options) {
                if (sub && typeof sub === "object" && typeof (sub as { value?: unknown }).value === "string") {
                    values.push((sub as { value: string }).value);
                }
            }
        } else if (typeof (entry as { value?: unknown }).value === "string") {
            values.push((entry as { value: string }).value);
        }
    }
    return values;
};

export const applyConfigOptionsToCache = (
    state: TermViewportState,
    rawOptions: readonly unknown[],
): void => {
    const { presenter } = state;
    for (const rawOpt of rawOptions) {
        const opt = rawOpt as {
            configId?: string;
            currentValue?: string;
            options?: readonly unknown[];
        };
        if (opt.configId === "model") {
            if (typeof opt.currentValue === "string") {
                presenter.model = opt.currentValue.length > 0 ? opt.currentValue : "none";
            }
            const incoming = flattenSelectOptionValues(opt.options).filter(
                (v) => v.length > 0 && v !== "none",
            );
            if (incoming.length > 0) {
                state.cachedModels = [...new Set([...incoming, ...state.cachedModels])];
            }
        } else if (opt.configId === "thought_level") {
            if (typeof opt.currentValue === "string") {
                presenter.effort = opt.currentValue.length > 0 ? opt.currentValue : null;
                if (presenter.effort !== null && presenter.effortSource === null) {
                    presenter.effortSource = "default";
                }
            }
            const efforts = flattenSelectOptionValues(opt.options).filter(Boolean);
            if (efforts.length > 0) {
                state.cachedEfforts = efforts;
            }
        } else if (opt.configId === "persona") {
            if (typeof opt.currentValue === "string") {
                state.currentPersona =
                    opt.currentValue.length > 0 && opt.currentValue !== "none"
                        ? opt.currentValue
                        : null;
            }
            const personas = flattenSelectOptionValues(opt.options).filter(
                (v) => v.length > 0 && v !== "custom",
            );
            if (personas.length > 0) {
                state.cachedPersonas = personas;
            }
        } else if (opt.configId === "child") {
            if (typeof opt.currentValue === "string") {
                presenter.childModel =
                    opt.currentValue.length > 0 && opt.currentValue !== "inherit"
                        ? opt.currentValue
                        : null;
            }
        } else if (opt.configId === "mode") {
            if (typeof opt.currentValue === "string") {
                state.currentMode = opt.currentValue.length > 0 ? opt.currentValue : null;
            }
        } else if (typeof opt.configId === "string" && opt.configId.includes(":")) {
            const colonIdx = opt.configId.indexOf(":");
            const family = opt.configId.slice(0, colonIdx);
            const alias = opt.configId.slice(colonIdx + 1);
            if (alias.length > 0) {
                const existing = state.cachedFamilyAliases.get(family) ?? [];
                if (!existing.includes(alias)) {
                    state.cachedFamilyAliases.set(family, [...existing, alias]);
                }
                if (family === "mcp") {
                    const enabled = (opt as { currentValue?: unknown }).currentValue === true;
                    const prevServers = state.cachedEnabledMcpServers ?? [];
                    state.cachedEnabledMcpServers = enabled
                        ? (prevServers.includes(alias) ? prevServers : [...prevServers, alias])
                        : prevServers.filter((s) => s !== alias);
                    if (state.cachedMcpTools !== undefined) {
                        const rawMeta = (opt as { _meta?: { plurnk?: { tools?: unknown } } })._meta?.plurnk;
                        const tools = Array.isArray(rawMeta?.tools)
                            ? rawMeta.tools.filter((t): t is string => typeof t === "string" && t.length > 0)
                            : [];
                        if (enabled && tools.length > 0) {
                            state.cachedMcpTools.set(alias, tools);
                        } else if (!enabled) {
                            state.cachedMcpTools.delete(alias);
                        }
                    }
                }
            }
        }
    }
};

const detectImageMimeFromBytes = (bytes: Uint8Array): string => {
    if (bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
        return "image/png";
    }
    if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
        return "image/jpeg";
    }
    if (bytes.length >= 4 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
        return "image/gif";
    }
    if (
        bytes.length >= 12 &&
        bytes[0] === 0x52 &&
        bytes[1] === 0x49 &&
        bytes[2] === 0x46 &&
        bytes[3] === 0x46 &&
        bytes[8] === 0x57 &&
        bytes[9] === 0x45 &&
        bytes[10] === 0x42 &&
        bytes[11] === 0x50
    ) {
        return "image/webp";
    }
    return "image/png";
};

const IMAGE_MIME_BY_EXT: Readonly<Record<string, string>> = Object.freeze({
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
});

export class FilterSelectDialog extends Container implements Focusable {
    readonly #surface: TermSurface;
    readonly #title: string;
    readonly #allItems: readonly SelectItem[];
    readonly #input: Input;
    #list: SelectList;
    readonly #onPick: (item: SelectItem) => void;
    readonly #onClose: () => void;
    #lastFilter = "";
    #focused = false;

    constructor(opts: {
        readonly surface: TermSurface;
        readonly title: string;
        readonly items: readonly SelectItem[];
        readonly initialValue?: string;
        readonly placeholder?: string;
        readonly onPick: (item: SelectItem) => void;
        readonly onClose: () => void;
    }) {
        super();
        this.#surface = opts.surface;
        this.#title = opts.title;
        this.#allItems = opts.items;
        this.#onPick = opts.onPick;
        this.#onClose = opts.onClose;
        this.#input = new Input({
            prompt: "> ",
            placeholder: opts.placeholder ?? "Type to filter…",
            placeholderStyle: (t) => paint(t, "dim"),
        });
        this.#list = this.#buildList(this.#allItems, opts.initialValue);
        this.#rebuildChildren();
    }

    get focused(): boolean {
        return this.#focused;
    }

    set focused(value: boolean) {
        this.#focused = value;
        this.#input.focused = value;
    }

    #buildList(items: readonly SelectItem[], preferredValue?: string): SelectList {
        const list = new SelectList(
            [...items],
            Math.max(3, Math.min(8, Math.floor((this.#surface.rows || 24) / 3))),
            editorTheme.selectList,
        );
        if (preferredValue !== undefined) {
            const idx = items.findIndex((i) => i.value === preferredValue);
            if (idx >= 0) list.setSelectedIndex(idx);
        }
        list.onSelect = (item) => {
            this.#onPick(item);
        };
        list.onCancel = () => {
            this.#onClose();
        };
        return list;
    }

    #rebuildChildren(): void {
        this.clear();
        this.addChild(new Text(paint(ModelText.plain(this.#title), "bold"), 0, 0));
        this.addChild(this.#input);
        this.addChild(this.#list);
        this.addChild(
            new Text(
                paint("Type to filter · ↑/↓: choose · Enter: confirm · Esc: cancel", "dim"),
                0,
                0,
            ),
        );
    }

    handleInput(data: string): void {
        if (isKeyRelease(data)) return;
        if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c") || matchesKey(data, "ctrl+g")) {
            this.#onClose();
            return;
        }
        if (
            matchesKey(data, "up") ||
            matchesKey(data, "down") ||
            matchesKey(data, "pageUp") ||
            matchesKey(data, "pageDown") ||
            matchesKey(data, "ctrl+n") ||
            matchesKey(data, "ctrl+p")
        ) {
            this.#list.handleInput(data);
            this.#surface.requestRender();
            return;
        }
        if (matchesKey(data, "enter") || matchesKey(data, "ctrl+enter") || matchesKey(data, "super+enter")) {
            const selected = this.#list.getSelectedItem();
            if (selected !== null) {
                this.#onPick(selected);
            } else {
                this.#onClose();
            }
            return;
        }
        this.#input.handleInput(data);
        const query = this.#input.getValue().trim();
        if (query !== this.#lastFilter) {
            this.#lastFilter = query;
            const filtered =
                query.length > 0
                    ? fuzzyFilter(
                          [...this.#allItems],
                          query,
                          (item) => `${item.label} ${item.value} ${item.description ?? ""}`,
                      )
                    : this.#allItems;
            this.#list = this.#buildList(filtered);
            this.#rebuildChildren();
        }
        this.#surface.requestRender();
    }
}

export const pasteFromClipboardIntoComposer = async (state: TermViewportState): Promise<boolean> => {
    const { surface } = state;
    if (surface === null) return false;
    const clipboard = (state.clipboardProvider ?? getNativeClipboard)();
    if (clipboard === undefined) return false;

    try {
        const imageBytes = await clipboard.getImage();
        if (imageBytes !== null && imageBytes !== undefined && imageBytes.byteLength > 0) {
            const mime = detectImageMimeFromBytes(imageBytes);
            const staged = stageImageAttachment(Buffer.from(imageBytes).toString("base64"), mime);
            surface.insertInput(`${staged.marker} `);
            return true;
        }
    } catch {
        // fall through to file paths / text
    }

    if (typeof clipboard.getFilePaths === "function") {
        try {
            const paths = await clipboard.getFilePaths();
            if (Array.isArray(paths) && paths.length > 0) {
                const inserted: string[] = [];
                for (const filePath of paths) {
                    const ext = extname(filePath).toLowerCase();
                    const imgMime = IMAGE_MIME_BY_EXT[ext];
                    if (imgMime !== undefined) {
                        try {
                            if (existsSync(filePath) && statSync(filePath).isFile()) {
                                const data = readFileSync(filePath).toString("base64");
                                const staged = stageImageAttachment(data, imgMime);
                                inserted.push(staged.marker);
                                continue;
                            }
                        } catch {
                            // fall through to path token
                        }
                    }
                    if (state.boundProjectRoot) {
                        const rel = relative(resolve(state.boundProjectRoot), resolve(filePath));
                        if (rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel)) {
                            inserted.push(`@${rel}`);
                            continue;
                        }
                    }
                    inserted.push(filePath);
                }
                if (inserted.length > 0) {
                    surface.insertInput(`${inserted.join(" ")} `);
                    return true;
                }
            }
        } catch {
            // fall through to text
        }
    }

    try {
        const clipText = await clipboard.getText();
        if (typeof clipText === "string" && clipText.length > 0) {
            surface.insertInput(clipText);
            return true;
        }
    } catch {
        // clipboard read unavailable
    }
    return false;
};

const GATE_VERBS = new Set(["approve", "accept", "reject", "cancel", "edit", "answer"]);

export const routeAndSendLine = (state: TermViewportState, rawSubmission: string): void => {
    const trimmed = rawSubmission.trim();
    if (trimmed.length === 0) return;
    if (trimmed.startsWith("/")) {
        const tokens = trimmed.slice(1).split(/\s+/u);
        const verb = tokens[0]?.toLowerCase() ?? "";
        const firstArg = tokens[1];
        const focusedId = state.focusedGateIds[0];
        if (
            GATE_VERBS.has(verb) &&
            focusedId !== undefined &&
            (firstArg === undefined || !firstArg.startsWith("@"))
        ) {
            const afterVerb = trimmed.slice(1 + verb.length).trimStart();
            const routed = afterVerb.length > 0 ? `/${verb} @${focusedId} ${afterVerb}` : `/${verb} @${focusedId}`;
            state.replStdin.write(
                routed.includes("\n") ? `\x1b[200~${routed}\x1b[201~\n` : `${routed}\n`,
            );
            return;
        }
    }
    const leadingTrimmed = rawSubmission.trimStart();
    const slashVerb = trimmed.startsWith("/") ? (trimmed.slice(1).split(/\s+/u)[0] ?? "") : "";
    const isAdvertisedPromptCmd =
        slashVerb.includes(":") &&
        state.cachedAvailableCommands.some((c) => c.name.toLowerCase() === slashVerb.toLowerCase());
    const isDirectMcpExpr =
        extractDirectMcpExpression(rawSubmission, {
            mcpServers: state.cachedEnabledMcpServers ?? [],
        }) !== null;
    const isShellTurn = trimmed.startsWith("!!") && trimmed.slice(2).trim().length > 0;
    if (
        ((!trimmed.startsWith("/") && trimmed !== "?" && leadingTrimmed !== ":" && !/^:\s+$/u.test(leadingTrimmed)) ||
            expandLearnCommand(trimmed, { projectRoot: state.boundProjectRoot }) !== null ||
            isAdvertisedPromptCmd) &&
        (!trimmed.startsWith("!") || isShellTurn) &&
        !isDirectMcpExpr &&
        !isLoopOrGateActive(state)
    ) {
        state.ttftReceived = false;
        state.retireLiveReasoning();
        state.presenter.markTurnStart();
        state.presenter.buildStatusBar();
        state.updateSurfaceStatus();
        state.surface?.renderNow();
    }
    state.replStdin.write(
        rawSubmission.includes("\n")
            ? `\x1b[200~${rawSubmission}\x1b[201~\n`
            : `${rawSubmission}\n`,
    );
};

const isLoopOrGateActive = (state: TermViewportState): boolean =>
    state.presenter.lifecycle === "running" ||
    state.presenter.lifecycle === "queued" ||
    state.presenter.lifecycle === "parked" ||
    state.presenter.lifecycle === "requires_action" ||
    state.focusedGateIds.length > 0 ||
    state.activeLocalOAuth;

export const cancelViewportRun = (state: TermViewportState): void => {
    state.replStdin.write("/stop\n");
    if (!state.cancelArmed && state.surface !== null) {
        state.cancelArmed = true;
        state.surface.append(paint("  cancelling… (ctrl-c again to quit)", "dim"));
        state.surface.renderNow();
    }
};

export const attachViewportSurfaceInput = (state: TermViewportState): (() => void) | null => {
    const { surface, options, presenter, review } = state;
    if (surface === null) return null;

    surface.setAutocompleteProvider(
        makeAutocompleteProvider({
            cwd: options.cwd,
            getProjectRoot: () => state.boundProjectRoot,
            searchWorkspaceFiles: async (query) =>
                state.workspaceFilesFetcher ? await state.workspaceFilesFetcher(query) : [],
            getModels: () => state.cachedModels,
            getProviderModels: async (provider) =>
                state.providerModelsFetcher !== null ? await state.providerModelsFetcher(provider) : [],
            searchModels: async (query) =>
                state.modelSearchFetcher !== null ? await state.modelSearchFetcher(query) : [],
            getEfforts: () => state.cachedEfforts,
            getEffortsForModel: async (selector) =>
                state.modelEffortsFetcher !== null ? await state.modelEffortsFetcher(selector) : null,
            getPersonas: () => state.cachedPersonas,
            getFamilyAliases: (family) =>
                family === "personas"
                    ? state.cachedPersonas.filter((p) => p !== "none")
                    : (state.cachedFamilyAliases.get(family) ?? []),
            getMcpTools: () =>
                state.cachedMcpTools !== undefined ? Object.fromEntries(state.cachedMcpTools) : {},
            getSessionNames: () => state.cachedSessions,
            getWorkspaceNames: () => state.cachedWorkspaces,
            getPendingGateIds: () => state.focusedGateIds,
            getSkills: () => state.cachedSkills,
            getAvailableCommands: () => state.cachedAvailableCommands,
            getCursors: () => state.cachedCursors ?? [],
            getPromptSuggestions: () =>
                presenter.lifecycle === "running" ||
                presenter.lifecycle === "queued" ||
                presenter.lifecycle === "parked" ||
                presenter.lifecycle === "requires_action"
                    ? []
                    : presenter.promptSuggestions,
        }),
    );

    const openDraftInExternalEditor = (): void => {
        const draft = surface.editor.getExpandedText();
        void surface.handOff(() => editInExternalEditor(draft, options.env)).then((edited) => {
            if (edited !== null) {
                surface.setInput(edited.replace(/\r?\n$/u, ""));
            }
        });
    };

    const openInlinePickerDialog = (
        title: string,
        items: readonly SelectItem[],
        initialValue: string | undefined,
        onChosen: (item: SelectItem) => void,
    ): void => {
        if (surface.dialogOpen || items.length === 0) return;
        const close = (): void => {
            if (surface.dialogOpen) {
                surface.setDialog(null);
            }
        };
        const dialog = new FilterSelectDialog({
            surface,
            title,
            items,
            ...(initialValue !== undefined ? { initialValue } : {}),
            onPick: (item) => {
                close();
                onChosen(item);
            },
            onClose: close,
        });
        surface.setDialog(dialog);
    };

    const removeInputListener = surface.addInputListener((text) => {
        if (isKeyRelease(text)) return undefined;
        if (surface.dialogOpen) return undefined;
        if (process.platform !== "win32" && matchesKey(text, "ctrl+z")) {
            if (!isKeyRepeat(text)) {
                void surface.suspend();
            }
            return { consume: true };
        }
        if (matchesKey(text, "ctrl+l")) {
            if (!isKeyRepeat(text)) {
                surface.forceRedraw();
            }
            return { consume: true };
        }
        if (matchesKey(text, "escape")) {
            if (isKeyRepeat(text)) return { consume: true };
            if (surface.leaveReview()) return { consume: true };
            if (isLoopOrGateActive(state)) {
                cancelViewportRun(state);
                return { consume: true };
            }
            if (surface.editor.getText().length > 0) {
                surface.setInput("");
            }
            return { consume: true };
        }
        if (matchesKey(text, "ctrl+c")) {
            if (isKeyRepeat(text)) return { consume: true };
            if (state.cancelArmed) {
                state.cancelArmed = false;
                surface.clearProgramResume();
                state.replStdin.write("/quit\n");
            } else if (isLoopOrGateActive(state)) {
                cancelViewportRun(state);
            } else if (surface.editor.getText().length > 0) {
                surface.setInput("");
            } else {
                surface.clearProgramResume();
                state.replStdin.write("/quit\n");
            }
            return { consume: true };
        }
        if (matchesKey(text, "ctrl+d") && !surface.reviewing && surface.editor.getText().length === 0) {
            if (!isKeyRepeat(text)) {
                surface.clearProgramResume();
                state.replStdin.write("/quit\n");
            }
            return { consume: true };
        }
        const backTab = backTabShortcut(text);
        if (backTab !== null) {
            if (!isKeyRepeat(text)) {
                state.replStdin.write(`${backTab}\n`);
            }
            return { consume: true };
        }
        if (surface.reviewing) return undefined;
        if (matchesKey(text, "ctrl+g")) {
            if (!isKeyRepeat(text)) {
                openDraftInExternalEditor();
            }
            return { consume: true };
        }
        if (matchesKey(text, "ctrl+r")) {
            if (!isKeyRepeat(text)) {
                const historyNewestFirst = [...surface.promptHistory].toReversed();
                if (historyNewestFirst.length > 0) {
                    const seen = new Set<string>();
                    const historyItems: SelectItem[] = [];
                    for (const entry of historyNewestFirst) {
                        if (seen.has(entry)) continue;
                        seen.add(entry);
                        const oneLine = entry.replace(/\s+/gu, " ").trim();
                        historyItems.push({ value: entry, label: oneLine });
                    }
                    openInlinePickerDialog("Prompt history", historyItems, undefined, (picked) => {
                        surface.setInput(picked.value);
                    });
                }
            }
            return { consume: true };
        }
        if (matchesKey(text, "ctrl+v")) {
            if (!isKeyRepeat(text)) {
                void pasteFromClipboardIntoComposer(state);
            }
            return { consume: true };
        }
        const shortcut = altShortcut(text);
        if (shortcut !== null) {
            if (!isKeyRepeat(text)) {
                if (shortcut === "/editor") {
                    openDraftInExternalEditor();
                } else {
                    state.replStdin.write(`${shortcut}\n`);
                }
            }
            return { consume: true };
        }
        return undefined;
    });

    surface.editor.onSubmit = (rawText: string) => {
        const trimmed = rawText.trim();
        if (trimmed.length === 0) return;

        const pickerMatch = /^\/(model|theme|session|workspace)\s+\?$/iu.exec(trimmed);
        if (pickerMatch !== null) {
            const noun = pickerMatch[1]!.toLowerCase();
            if (noun === "model") {
                const items = state.cachedModels.map((m) => ({ value: m, label: m }));
                if (items.length > 0) {
                    openInlinePickerDialog("Select model", items, presenter.model, (picked) => {
                        surface.editor.onSubmit?.(`/model ${picked.value}`);
                    });
                    return;
                }
            } else if (noun === "theme") {
                const items: SelectItem[] = [
                    { value: "auto", label: "auto", description: "follow terminal ground" },
                    { value: "dark", label: "dark", description: "dark-ground accent palette" },
                    { value: "light", label: "light", description: "light-ground accent palette" },
                ];
                openInlinePickerDialog("Select theme", items, options.theme ?? "auto", (picked) => {
                    surface.editor.onSubmit?.(`/theme ${picked.value}`);
                });
                return;
            } else if (noun === "session") {
                const items = state.cachedSessions.map((s) => ({ value: s, label: s }));
                if (items.length > 0) {
                    openInlinePickerDialog("Select session", items, presenter.sessionName, (picked) => {
                        surface.editor.onSubmit?.(`/session ${picked.value}`);
                    });
                    return;
                }
            } else if (noun === "workspace") {
                const items = state.cachedWorkspaces.map((w) => ({ value: w, label: w }));
                if (items.length > 0) {
                    openInlinePickerDialog("Select workspace", items, presenter.workspaceName, (picked) => {
                        surface.editor.onSubmit?.(`/workspace ${picked.value}`);
                    });
                    return;
                }
            }
        }

        if (trimmed === "/quit") {
            surface.clearProgramResume();
        }

        surface.recordPrompt(rawText);
        const expandedLearn = expandLearnCommand(trimmed, { projectRoot: state.boundProjectRoot });
        const isDirectMcp =
            extractDirectMcpExpression(rawText, {
                mcpServers: state.cachedEnabledMcpServers ?? [],
            }) !== null;
        const isShellTurn = trimmed.startsWith("!!") && trimmed.slice(2).trim().length > 0;
        if (expandedLearn !== null) {
            state.localSubmittedPrompts.push(expandedLearn);
        } else if (!trimmed.startsWith("/") && (!trimmed.startsWith("!") || isShellTurn) && !isDirectMcp) {
            state.localSubmittedPrompts.push(rawText);
        }
        surface.append("");
        surface.append(renderSubmittedInput(rawText));
        surface.append("");

        if (trimmed === "/review" && review !== null && review.waiting > 0) {
            surface.openReview();
            return;
        }

        if (trimmed === "/editor") {
            openDraftInExternalEditor();
            return;
        }

        const importMatch = trimmed.match(/^\/import(?:\s+(.+))?$/u);
        if (importMatch) {
            const filePath = importMatch[1]?.trim() ?? "";
            if (!filePath) {
                state.replStdin.write("/import\n");
                return;
            }
            try {
                const content = readFileSync(resolve(options.cwd, filePath), "utf8");
                surface.insertInput(content);
            } catch (err) {
                surface.append(
                    paint(
                        `error: ${ModelText.plain(err instanceof Error ? err.message : String(err))}`,
                        "failure",
                    ),
                );
            }
            return;
        }

        routeAndSendLine(state, rawText);
    };

    return removeInputListener;
};
