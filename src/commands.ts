// Interactive command reference for the terminal client ({§cli-interactive-command-discovery}).

import {
    expandLearnCommand as expandContractsLearnCommand,
    type LearnCommandExpansion,
} from "@plurnk/plurnk-client-kit";
import { INTERACTIVE_COMMANDS_COMPAT } from "./client-kit-bridge.ts";

export const INTERACTIVE_COMMANDS: readonly { readonly usage: string; readonly summary: string }[] =
    INTERACTIVE_COMMANDS_COMPAT.filter((c) => c.clientOnly !== "web");

export type LearnResolution = LearnCommandExpansion;

export const resolveLearnCommand = (
    rawLine: string,
    options?: { readonly projectRoot?: string | null },
): LearnResolution | null => expandContractsLearnCommand(rawLine, options);

export const expandLearnCommand = (
    rawLine: string,
    options?: { readonly projectRoot?: string | null },
): string | null => {
    const resolved = expandContractsLearnCommand(rawLine, options);
    return resolved?.ok === true ? resolved.prompt : null;
};

export const renderCommandReference = (platform: NodeJS.Platform = process.platform): string => {
    const mod = platform === "darwin" ? "⌘" : "Ctrl";
    const shortcuts = [
        [`Enter · ${mod}+Enter`, "Submit prompt or confirm review choice"],
        ["Shift+Enter · Ctrl+J · Alt+Enter", "Insert newline in composer"],
        ["Shift+Tab", "Toggle proposal auto-accept (YOLO)"],
        ["y / e / n / c", "Accept, edit, reject, or cancel focused proposal"],
        ["Alt+h / Alt+l / Alt+j / Alt+k", "Hop to parent, newest child, older, or newer sibling session"],
        ["Tab (empty composer)", "Accept or pick advertised prompt suggestion"],
        ["Esc", "Return from review, cancel active loop, or clear composer"],
        ["Ctrl+C", "Cancel active loop or exit idle session"],
    ];
    const commandLines = INTERACTIVE_COMMANDS.map(({ usage, summary }) =>
        usage.length >= 30 ? `${usage} ${summary}` : `${usage.padEnd(30, " ")} ${summary}`,
    );
    const shortcutLines = shortcuts.map(([chord, summary]) =>
        chord.length >= 30 ? `${chord} ${summary}` : `${chord.padEnd(30, " ")} ${summary}`,
    );
    return `${commandLines.join("\n")}\n\nShortcuts:\n${shortcutLines.join("\n")}`;
};
