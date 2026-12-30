// Interactive command reference for the terminal client ({§cli-interactive-command-discovery}).

import { stripVTControlCharacters } from "node:util";
import {
    expandLearnCommand as expandContractsLearnCommand,
    INTERACTIVE_COMMAND_CATEGORIES,
    INTERACTIVE_COMMANDS as KIT_INTERACTIVE_COMMANDS,
    type InteractiveCommandCategory,
    type InteractiveCommandSpec,
    type LearnCommandExpansion,
} from "@plurnk/plurnk-client-kit";
import { cellWidth, colorEnabled, paint } from "./color.ts";

export const INTERACTIVE_COMMANDS: readonly (InteractiveCommandSpec & {
    readonly category: InteractiveCommandCategory;
})[] = KIT_INTERACTIVE_COMMANDS.filter((c) => c.clientOnly !== "web").map((c) =>
    c.name === "share"
        ? {
              ...c,
              usage: "/share [<dest>] [--format sqlite|digest-tar|digest|atif] [--session <name>]",
              summary: "Export WAL-safe SQLite snapshot, forensic digest, or Harbor ATIF trajectory",
          }
        : c,
);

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

const REFERENCE_USAGE_COLUMN = 34;

const formatReferenceRow = (left: string, right: string, styleLeft?: boolean): string => {
    const plainLeft = stripVTControlCharacters(left);
    const width = cellWidth(plainLeft);
    const renderedLeft = styleLeft && colorEnabled() ? paint(plainLeft, "reference") : left;
    if (width + 2 <= REFERENCE_USAGE_COLUMN) {
        return `  ${renderedLeft}${" ".repeat(REFERENCE_USAGE_COLUMN - width)}${right}`;
    }
    return `  ${renderedLeft}\n  ${" ".repeat(REFERENCE_USAGE_COLUMN)}${right}`;
};

export const renderCommandReference = (platform: NodeJS.Platform = process.platform): string => {
    const mod = platform === "darwin" ? "⌘" : "Ctrl";
    const shortcuts: ReadonlyArray<readonly [string, string]> = [
        [`Enter · ${mod}+Enter`, "Submit prompt or confirm review choice"],
        ["Shift+Enter · Ctrl+J · Alt+Enter", "Insert newline in composer"],
        ["Ctrl+G · Alt+e", "Edit composer draft in $VISUAL / $EDITOR"],
        ["Ctrl+R", "Fuzzy-search prompt history"],
        ["Ctrl+V", "Paste clipboard image, file reference, or text"],
        ["Ctrl+L", "Force full viewport redraw"],
        ...(platform === "win32" ? [] : ([["Ctrl+Z", "Suspend Term to parent shell (fg resumes)"]] as const)),
        ["Shift+Tab", "Toggle proposal auto-accept (YOLO)"],
        ["y / e / n / c", "Accept, edit, reject, or cancel focused proposal"],
        ["Alt+h / Alt+l / Alt+j / Alt+k", "Hop to parent, newest child, older, or newer sibling session"],
        ["Tab (empty composer)", "Accept or pick advertised prompt suggestion"],
        ["Esc", "Return from review/dialog, cancel active loop, or clear composer"],
        ["Ctrl+C", "Cancel active loop or exit idle session"],
    ];

    const styled = colorEnabled();
    const sections: string[] = [];
    for (const category of INTERACTIVE_COMMAND_CATEGORIES) {
        const items = INTERACTIVE_COMMANDS.filter((c) => c.category === category.id);
        if (items.length === 0) continue;
        const heading = styled ? paint(`${category.label}:`, "bold") : `${category.label}:`;
        const rows = items.map(({ usage, summary }) => formatReferenceRow(usage, summary, true));
        sections.push(`${heading}\n${rows.join("\n")}`);
    }

    const shortcutsHeading = styled ? paint("Shortcuts:", "bold") : "Shortcuts:";
    const shortcutLines = shortcuts.map(([chord, summary]) => formatReferenceRow(chord, summary, false));
    sections.push(`${shortcutsHeading}\n${shortcutLines.join("\n")}`);

    return sections.join("\n\n");
};
