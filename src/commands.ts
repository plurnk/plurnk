// Interactive command reference for the terminal client ({§cli-interactive-command-discovery}).

import {
    INTERACTIVE_COMMANDS as CONTRACTS_COMMANDS,
    expandLearnCommand as expandContractsLearnCommand,
    type InteractiveCommandSpec,
    type LearnCommandExpansion,
} from "@plurnk/plurnk-contracts";

const CONTRACTS_HAS_REWIND = CONTRACTS_COMMANDS.some((c) => c.name === "rewind");

const REWIND_COMMAND_SPEC: InteractiveCommandSpec = {
    name: "rewind",
    usage: "/rewind <cursor>",
    summary:
        "Rewind this session to a cursor or log coordinate, stopping later work and reversing file mutations when rooted.",
};

const STORAGE_COMMAND_SPEC: InteractiveCommandSpec = {
    name: "storage",
    usage: "/storage [status|reclaim]",
    summary: "Inspect storage usage or reclaim unused space.",
    settingsSection: "service",
};

const THEME_COMMAND_SPEC: InteractiveCommandSpec = {
    name: "theme",
    usage: "/theme [auto|dark|light]",
    summary: "Inspect or select the terminal color theme.",
    clientOnly: "term",
};

const insertAfter = (
    commands: readonly InteractiveCommandSpec[],
    spec: InteractiveCommandSpec,
    anchorName: string,
): readonly InteractiveCommandSpec[] => {
    if (commands.some((c) => c.name === spec.name)) {
        return commands;
    }
    const idx = commands.findIndex((c) => c.name === anchorName);
    if (idx >= 0) {
        return [
            ...commands.slice(0, idx + 1),
            spec,
            ...commands.slice(idx + 1),
        ];
    }
    return [...commands, spec];
};

const buildTermCommands = (): readonly InteractiveCommandSpec[] => {
    const filtered = CONTRACTS_COMMANDS.filter(
        (c) => c.clientOnly !== "web" && (CONTRACTS_HAS_REWIND || c.name !== "rollback"),
    );
    const withRewind = CONTRACTS_HAS_REWIND
        ? filtered
        : insertAfter(filtered, REWIND_COMMAND_SPEC, "share");
    const withStorage = insertAfter(withRewind, STORAGE_COMMAND_SPEC, "update");
    return insertAfter(withStorage, THEME_COMMAND_SPEC, "yolo");
};

export const INTERACTIVE_COMMANDS: readonly { readonly usage: string; readonly summary: string }[] =
    buildTermCommands();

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
