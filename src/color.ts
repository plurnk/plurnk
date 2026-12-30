// Palette, colour policy, light/dark ground detection, window titles, and attention signals
// ({§cli-color-policy}, {§cli-problems-and-notices}).

import { AsyncLocalStorage } from "node:async_hooks";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";
import type { RgbColor, TerminalColorScheme } from "@earendil-works/pi-tui";

// Model-authored text is data, never terminal control ({§cli-problems-and-notices}).
export class ModelText {
    static readonly #SEQUENCE =
        /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?|[PX^_][^\x1b]*(?:\x1b\\)?|[ -/]*[0-~])|\x9b[0-?]*[ -/]*[@-~]|\x9d[^\x07\x9c\x1b]*(?:\x07|\x9c)?/gu;
    static readonly #CONTROL = /[\x00-\x08\x0b-\x1f\x7f\x80-\x9f]/gu;

    static plain(text: string): string {
        return text.replace(ModelText.#SEQUENCE, "").replace(ModelText.#CONTROL, "");
    }

    static plainFields<T extends object>(value: T): T {
        return Object.fromEntries(
            Object.entries(value).map(([key, field]) => [
                key,
                typeof field === "string" ? ModelText.plain(field) : field,
            ]),
        ) as T;
    }
}

export type ColorOutput = { readonly isTTY?: boolean };
const outputContext = new AsyncLocalStorage<ColorOutput>();
export const withColorOutput = <T>(output: ColorOutput, render: () => T): T =>
    outputContext.run(output, render);

export interface LinkContext {
    readonly projectRoot?: string | null;
    readonly localDaemon?: boolean;
    readonly env?: NodeJS.ProcessEnv;
}

const linkContext = new AsyncLocalStorage<LinkContext>();
let defaultLinkContext: LinkContext = {};

export const setDefaultLinkContext = (ctx: LinkContext): void => {
    defaultLinkContext = ctx;
};

export const getLinkContext = (): LinkContext => linkContext.getStore() ?? defaultLinkContext;

export const withLinkContext = <T>(ctx: LinkContext, render: () => T): T =>
    linkContext.run(ctx, render);

export type ColorMode = "always" | "auto" | "never";

export const isColorMode = (value: string): value is ColorMode =>
    value === "always" || value === "auto" || value === "never";

export type ThemeMode = "auto" | "dark" | "light";

export const isThemeMode = (value: string): value is ThemeMode =>
    value === "auto" || value === "dark" || value === "light";

let colorOverride: ColorMode | undefined;

export const setColorMode = (mode: ColorMode | undefined): void => {
    colorOverride = mode;
};

export const getColorOverride = (): ColorMode | undefined => colorOverride;

const parseForceColorEnv = (raw: string | undefined): boolean | undefined => {
    const trimmed = raw?.trim().toLowerCase();
    if (!trimmed) return undefined;
    if (trimmed === "0" || trimmed === "false") return false;
    return true;
};

// {§cli-color-policy} — read at rendering time, against the actual destination.
export const colorEnabled = (
    output: ColorOutput = outputContext.getStore() ?? process.stdout,
    env: NodeJS.ProcessEnv = process.env,
): boolean => {
    const rawEnvMode = env.PLURNK_CLIENT_COLOR?.trim();
    const envMode = rawEnvMode && rawEnvMode.length > 0 ? rawEnvMode : undefined;
    const mode =
        env === process.env && colorOverride !== undefined
            ? colorOverride
            : (envMode ?? colorOverride);
    if (mode === "always") return true;
    if (mode === "never") return false;
    if (mode !== undefined && !isColorMode(mode)) return false;
    if (env.NO_COLOR) return false;
    const forced = parseForceColorEnv(env.FORCE_COLOR) ?? parseForceColorEnv(env.CLICOLOR_FORCE);
    if (forced !== undefined) return forced;
    return env.CLICOLOR !== "0" && env.TERM !== "dumb" && output.isTTY === true;
};

// {§cli-color-policy} — Term's answer from the terminal itself, plus explicit theme selection.
let learned: TerminalColorScheme | undefined;
let themeOverride: ThemeMode | undefined;
export const learnScheme = (scheme: TerminalColorScheme | undefined): void => {
    learned = scheme;
};

export const setThemeMode = (mode: ThemeMode | undefined): void => {
    themeOverride = mode;
};

export const getThemeOverride = (): ThemeMode | undefined => themeOverride;

export const getThemeMode = (env: NodeJS.ProcessEnv = process.env): ThemeMode => {
    if (themeOverride !== undefined) return themeOverride;
    const raw = env.PLURNK_CLIENT_THEME;
    if (raw !== undefined && isThemeMode(raw)) return raw;
    return "auto";
};

export const colorFgBgScheme = (env: NodeJS.ProcessEnv = process.env): TerminalColorScheme | undefined => {
    const background = env.COLORFGBG?.split(";").at(-1)?.trim() ?? "";
    if (!/^\d{1,2}$/u.test(background) || Number(background) > 15) return undefined;
    return Number(background) <= 6 || Number(background) === 8 ? "dark" : "light";
};

export const resolveScheme = (env: NodeJS.ProcessEnv = process.env): TerminalColorScheme => {
    const mode = getThemeMode(env);
    if (mode === "dark" || mode === "light") return mode;
    return learned ?? colorFgBgScheme(env) ?? "dark";
};

export const formatThemeStatus = (env: NodeJS.ProcessEnv = process.env): string => {
    const mode = getThemeMode(env);
    const effective = resolveScheme(env);
    const display = mode === "auto" ? `auto (${effective})` : mode;
    const choices = (["auto", "dark", "light"] as const)
        .map((choice) => (choice === mode ? `*${choice}` : choice))
        .join(", ");
    return `theme (Theme): ${display} [${choices}]`;
};

const linear = (channel: number): number => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
};

export const backgroundScheme = ({ r, g, b }: RgbColor): TerminalColorScheme => {
    const luminance = 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
    return 1.05 / (luminance + 0.05) >= (luminance + 0.05) / 0.05 ? "dark" : "light";
};

const DARK = Object.freeze({
    blue: "94",
    green: "32",
    purple: "95",
    orange: "93",
    red: "31",
    cyan: "36",
    muted: "2",
});
const LIGHT = Object.freeze({
    ...DARK,
    blue: "34",
    purple: "35",
    orange: "33",
});

const byRole = (accent: Readonly<Record<keyof typeof DARK, string>>) =>
    Object.freeze({
        note: accent.blue,
        tip: accent.green,
        important: accent.purple,
        warning: accent.orange,
        caution: accent.red,
        human: accent.blue,
        success: accent.green,
        added: accent.green,
        failure: accent.red,
        removed: accent.red,
        reference: accent.cyan,
        bold: "1",
        dim: accent.muted,
        italic: "3",
        strike: "9",
    });

const SGR = Object.freeze({ dark: byRole(DARK), light: byRole(LIGHT) });

export type Role = keyof typeof SGR.dark;

export const paint = (text: string, ...roles: Role[]): string => {
    if (!colorEnabled() || roles.length === 0) return text;
    const sgr = SGR[resolveScheme()];
    return `\x1b[${roles.map((role) => sgr[role]).join(";")}m${text}\x1b[0m`;
};

const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const ZERO_WIDTH_CODEPOINT_RE = /^[\p{Mark}\p{Default_Ignorable_Code_Point}\p{Control}]$/u;
const EMOJI_GRAPHEME_RE = /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20E3/u;

const isEastAsianWideCodePoint = (cp: number): boolean =>
    cp >= 0x1100 &&
    (cp <= 0x115f ||
        cp === 0x2329 ||
        cp === 0x232a ||
        (cp >= 0x2e80 && cp <= 0x3247 && cp !== 0x303f) ||
        (cp >= 0x3250 && cp <= 0x4dbf) ||
        (cp >= 0x4e00 && cp <= 0xa4c6) ||
        (cp >= 0xa960 && cp <= 0xa97c) ||
        (cp >= 0xac00 && cp <= 0xd7a3) ||
        (cp >= 0xf900 && cp <= 0xfaff) ||
        (cp >= 0xfe10 && cp <= 0xfe19) ||
        (cp >= 0xfe30 && cp <= 0xfe6b) ||
        (cp >= 0xff01 && cp <= 0xff60) ||
        (cp >= 0xffe0 && cp <= 0xffe6) ||
        (cp >= 0x1f000 && cp <= 0x1fbff) ||
        (cp >= 0x20000 && cp <= 0x3fffd));

const graphemeCellWidth = (cluster: string): number => {
    if (EMOJI_GRAPHEME_RE.test(cluster)) return 2;
    let width = 0;
    for (const ch of cluster) {
        if (ZERO_WIDTH_CODEPOINT_RE.test(ch)) continue;
        const cp = ch.codePointAt(0) ?? 0;
        width = Math.max(width, isEastAsianWideCodePoint(cp) ? 2 : 1);
    }
    return width;
};

export const cellWidth = (text: string): number => {
    const plain = stripVTControlCharacters(ModelText.plain(text));
    if (plain.length === 0) return 0;
    let total = 0;
    for (const { segment } of GRAPHEME_SEGMENTER.segment(plain)) {
        total += graphemeCellWidth(segment);
    }
    return total;
};

export const truncateToCells = (text: string, maxCols: number, ellipsis = "…"): string => {
    const plain = stripVTControlCharacters(ModelText.plain(text));
    if (maxCols <= 0) return "";
    if (cellWidth(plain) <= maxCols) return plain;
    const ellipsisCols = cellWidth(ellipsis);
    if (maxCols <= ellipsisCols) {
        let tiny = "";
        let used = 0;
        for (const { segment } of GRAPHEME_SEGMENTER.segment(ellipsis)) {
            const w = graphemeCellWidth(segment);
            if (used + w > maxCols) break;
            tiny += segment;
            used += w;
        }
        return tiny;
    }
    const budget = maxCols - ellipsisCols;
    let out = "";
    let used = 0;
    for (const { segment } of GRAPHEME_SEGMENTER.segment(plain)) {
        const w = graphemeCellWidth(segment);
        if (used + w > budget) break;
        out += segment;
        used += w;
    }
    return `${out}${ellipsis}`;
};

const tmuxHyperlinksCache = new Map<string, boolean>();
const probeTmuxHyperlinks = (tmuxEnv: string): boolean => {
    const cached = tmuxHyperlinksCache.get(tmuxEnv);
    if (cached !== undefined) return cached;
    let supported = false;
    try {
        const features = execFileSync("tmux", ["display-message", "-p", "#{client_termfeatures}"], {
            encoding: "utf8",
            timeout: 250,
            stdio: ["ignore", "pipe", "ignore"],
        });
        supported = features
            .split(",")
            .map((f) => f.trim())
            .includes("hyperlinks");
    } catch {
        supported = false;
    }
    tmuxHyperlinksCache.set(tmuxEnv, supported);
    return supported;
};

// {§cli-markdown-projection}, {§cli-color-policy} — Capability-gated OSC 8 hyperlinks.
export const hyperlinksEnabled = (
    output: ColorOutput = outputContext.getStore() ?? process.stdout,
    env: NodeJS.ProcessEnv = getLinkContext().env ?? process.env,
): boolean => {
    if (!colorEnabled(output, env)) return false;
    if (env.PI_HYPERLINKS === "0") return false;
    if (env.PI_HYPERLINKS === "1") return true;
    if ((env === process.env && colorOverride === "always") || env.PLURNK_CLIENT_COLOR === "always") return true;
    const term = env.TERM?.toLowerCase() ?? "";
    if (term === "dumb" || env.TERMINAL_EMULATOR?.toLowerCase() === "jetbrains-jediterm") {
        return false;
    }
    if (term.startsWith("screen")) {
        return false;
    }
    if (Boolean(env.TMUX) || term.startsWith("tmux")) {
        return probeTmuxHyperlinks(env.TMUX ?? term);
    }
    return true;
};

export const resolveHyperlinkHref = (
    rawHref: string,
    ctx: LinkContext = getLinkContext(),
): string | null => {
    const clean = ModelText.plain(rawHref).trim();
    if (clean.length === 0) return null;
    if (clean.startsWith("http://") || clean.startsWith("https://")) {
        return clean;
    }
    const env = ctx.env ?? process.env;
    if (Boolean(env.SSH_CONNECTION) || Boolean(env.SSH_TTY) || ctx.localDaemon === false) {
        return null;
    }
    const projectRoot = ctx.projectRoot;
    if (typeof projectRoot !== "string" || projectRoot.length === 0) {
        return null;
    }
    let candidatePath: string;
    if (clean.startsWith("file://")) {
        try {
            candidatePath = fileURLToPath(clean);
        } catch {
            return null;
        }
    } else if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/u.test(clean) || clean.startsWith("#")) {
        return null;
    } else {
        const pathOnly = clean.split(/[?#]/u, 1)[0] ?? "";
        if (pathOnly.length === 0) return null;
        candidatePath = isAbsolute(pathOnly) ? pathOnly : resolve(projectRoot, pathOnly);
    }
    const resolvedRoot = resolve(projectRoot);
    const rel = relative(resolvedRoot, candidatePath);
    if (rel.length === 0 || rel.startsWith("..") || isAbsolute(rel)) {
        return null;
    }
    try {
        if (existsSync(candidatePath) && statSync(candidatePath).isFile()) {
            return pathToFileURL(candidatePath).href;
        }
    } catch {
        return null;
    }
    return null;
};

export const hyperlink = (url: string, label: string): string => {
    if (!hyperlinksEnabled()) return label;
    const resolved = resolveHyperlinkHref(url);
    if (resolved === null) return label;
    return `\x1b]8;;${resolved}\x1b\\${label}\x1b]8;;\x1b\\`;
};

// {§cli-term-mode} — SSH & tmux-safe OSC 52 clipboard sequence.
export const formatOsc52Copy = (text: string, env: NodeJS.ProcessEnv = process.env): string => {
    const b64 = Buffer.from(text, "utf8").toString("base64");
    const osc = `\x1b]52;c;${b64}\x07`;
    if (env.TMUX) {
        return `\x1bPtmux;\x1b${osc}\x1b\\`;
    }
    return osc;
};

export const styled = (role: Role) => (text: string): string => paint(text, role);

export const editorTheme = {
    borderColor: styled("dim"),
    selectList: {
        selectedPrefix: styled("reference"),
        selectedText: styled("bold"),
        description: styled("dim"),
        scrollInfo: styled("dim"),
        noMatch: styled("dim"),
    },
};

// {§cli-color-policy} — signal when the person is needed.
export type AttentionReason = "reply" | "stopped" | "failed" | "review" | "question";
export type AttentionSink = (reason: AttentionReason) => void;

export const concluded = (finalStatus: number, hitMaxTurns: boolean): AttentionReason =>
    finalStatus === 200 && !hitMaxTurns ? "reply" : finalStatus === 499 ? "stopped" : "failed";

export const attention = (sinks: readonly AttentionSink[]): AttentionSink => (reason) => {
    for (const sink of sinks) sink(reason);
};

export const bell = (stream: { readonly isTTY?: boolean; write(chunk: string): unknown }): AttentionSink => () => {
    if (stream.isTTY === true) stream.write("\x07");
};

export interface DesktopNotificationContext {
    readonly workspace: () => string;
    readonly session: () => string | null | undefined;
    readonly platform?: NodeJS.Platform;
    readonly env?: NodeJS.ProcessEnv;
    readonly stream?: { readonly isTTY?: boolean; write(chunk: string): unknown };
    readonly spawnFn?: (command: string, args: readonly string[]) => void;
}

const defaultSpawnDetached = (command: string, args: readonly string[]): void => {
    try {
        const child = spawn(command, [...args], {
            stdio: "ignore",
            detached: true,
        });
        child.once("error", () => {});
        child.unref();
    } catch {
        // Degrade silently when no desktop notification helper is available.
    }
};

const attentionMessage = (reason: AttentionReason): string => {
    switch (reason) {
        case "review":
            return "Proposal awaiting review";
        case "question":
            return "Question awaiting answer";
        case "reply":
            return "Loop completed";
        case "stopped":
            return "Loop stopped";
        case "failed":
            return "Loop failed";
    }
};

export const formatOscNotification = (
    summary: string,
    body: string,
    env: NodeJS.ProcessEnv = process.env,
): string | null => {
    const cleanSummary = ModelText.plain(summary).replace(/[;\r\n]+/gu, " ").trim();
    const cleanBody = ModelText.plain(body).replace(/[;\r\n]+/gu, " ").trim();
    const term = env.TERM?.toLowerCase() ?? "";
    const termProgram = env.TERM_PROGRAM?.toLowerCase() ?? "";
    if (Boolean(env.KITTY_WINDOW_ID) || term === "xterm-kitty" || termProgram === "kitty") {
        return `\x1b]99;i=1:d=0;${cleanSummary}\x1b\\\x1b]99;i=1:p=body;${cleanBody}\x1b\\`;
    }
    if (term.startsWith("foot") || Boolean(env.VTE_VERSION) || term.includes("rxvt")) {
        return `\x1b]777;notify;${cleanSummary};${cleanBody}\x1b\\`;
    }
    if (
        termProgram === "ghostty" ||
        term.includes("ghostty") ||
        Boolean(env.GHOSTTY_RESOURCES_DIR) ||
        termProgram === "iterm.app" ||
        Boolean(env.ITERM_SESSION_ID) ||
        termProgram === "wezterm" ||
        Boolean(env.WEZTERM_PANE) ||
        Boolean(env.WT_SESSION)
    ) {
        return `\x1b]9;${cleanSummary}: ${cleanBody}\x1b\\`;
    }
    return null;
};

// {§cli-color-policy} — opt-in desktop notification sink (--notify / PLURNK_CLIENT_NOTIFY=1).
export const desktopNotification = (ctx: DesktopNotificationContext): AttentionSink => (reason) => {
    const platform = ctx.platform ?? process.platform;
    const env = ctx.env ?? (ctx.spawnFn !== undefined ? {} : process.env);
    const summary = ModelText.plain(windowTitle(ctx.workspace(), ctx.session()));
    const body = attentionMessage(reason);
    const isRemoteOrHeadless =
        Boolean(env.SSH_CONNECTION) ||
        Boolean(env.SSH_TTY) ||
        Boolean(env.CONTAINER) ||
        (platform === "linux" && !env.DISPLAY && !env.WAYLAND_DISPLAY && ctx.spawnFn === undefined);
    if (isRemoteOrHeadless) {
        if (ctx.stream?.isTTY === true) {
            const osc = formatOscNotification(summary, body, env);
            if (osc !== null) {
                ctx.stream.write(osc);
            }
        }
        return;
    }
    const invoke = ctx.spawnFn ?? defaultSpawnDetached;
    if (platform === "linux") {
        const urgency = reason === "failed" || reason === "review" || reason === "question" ? "normal" : "low";
        invoke("notify-send", ["--app-name=Plurnk", "--icon=plurnk", `--urgency=${urgency}`, "--", summary, body]);
    } else if (platform === "darwin") {
        invoke("osascript", [
            "-e",
            "on run argv\ndisplay notification (item 2 of argv) with title (item 1 of argv)\nend run",
            summary,
            body,
        ]);
    }
};

// {§cli-color-policy}
export const windowTitle = (workspace: string, session: string | null | undefined): string =>
    session ? `plurnk · ${workspace} · ${session}` : `plurnk · ${workspace}`;

export const buildHeader = (opts: {
    versionNotice?: string;
    workspaceName: string;
    sessionName?: string;
    modelSelector?: string;
    effort?: string | null;
    yolo?: boolean;
}): string => {
    const head = opts.versionNotice ?? "plurnk";
    const session = opts.sessionName !== undefined ? ` · session: ${opts.sessionName}` : "";
    const modelLabel = opts.modelSelector ?? "(daemon default)";
    const effort = opts.effort === undefined || opts.effort === null ? "" : ` · effort: ${opts.effort}`;
    const yolo = opts.yolo === true ? " · yolo: on" : " · yolo: off (Shift-Tab)";
    return `${head} · workspace: ${opts.workspaceName}${session} · model: ${modelLabel}${effort}${yolo} · /help`;
};

export const resumeCommand = (workspace: string, session: string): string => {
    const quote = (value: string): string =>
        /^[A-Za-z0-9_.:/-]+$/u.test(value) ? value : `'${value.replaceAll("'", "'\"'\"'")}'`;
    return `plurnk --workspace ${quote(workspace)} --session ${quote(session)}`;
};

export const renderSubmittedInput = (text: string, actor?: string | null): string => {
    const trimmedActor =
        typeof actor === "string" && actor.trim().length > 0 ? ModelText.plain(actor.trim()) : null;
    const lead = trimmedActor !== null ? `[${trimmedActor}] ` : "🎤 ";
    const indent = trimmedActor !== null ? " ".repeat(lead.length) : "   ";
    return text
        .split("\n")
        .map((line, i) => paint(`${i === 0 ? lead : indent}${ModelText.plain(line)}`, "human", "bold"))
        .join("\n");
};
