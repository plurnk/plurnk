// Palette, colour policy, light/dark ground detection, window titles, and attention signals
// ({§cli-color-policy}, {§cli-problems-and-notices}).

import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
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

export const isColorMode = (value: string): value is "always" | "auto" | "never" =>
    value === "always" || value === "auto" || value === "never";

export type ThemeMode = "auto" | "dark" | "light";

export const isThemeMode = (value: string): value is ThemeMode =>
    value === "auto" || value === "dark" || value === "light";

// {§cli-color-policy} — read at rendering time, against the actual destination.
export const colorEnabled = (
    output: ColorOutput = outputContext.getStore() ?? process.stdout,
    env: NodeJS.ProcessEnv = process.env,
): boolean => {
    const mode = env.PLURNK_CLIENT_COLOR;
    if (mode === "always") return true;
    if (mode === "never") return false;
    if (mode !== undefined && !isColorMode(mode)) return false;
    if (env.NO_COLOR) return false;
    if (env.FORCE_COLOR || env.CLICOLOR_FORCE) return true;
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

// {§cli-markdown-projection} — OSC 8 hyperlinks when color is enabled.
export const hyperlink = (url: string, label: string): string => {
    if (!colorEnabled()) return label;
    const clean = ModelText.plain(url);
    if (!clean.startsWith("http://") && !clean.startsWith("https://")) return label;
    return `\x1b]8;;${clean}\x1b\\${label}\x1b]8;;\x1b\\`;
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

// {§cli-color-policy} — opt-in desktop notification sink (--notify / PLURNK_CLIENT_NOTIFY=1).
export const desktopNotification = (ctx: DesktopNotificationContext): AttentionSink => (reason) => {
    const platform = ctx.platform ?? process.platform;
    const invoke = ctx.spawnFn ?? defaultSpawnDetached;
    const summary = ModelText.plain(windowTitle(ctx.workspace(), ctx.session()));
    const body = attentionMessage(reason);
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
