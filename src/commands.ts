// Interactive command reference for the terminal client ({§cli-interactive-command-discovery}).

import { expandLearnCommand as expandContractsLearnCommand, type LearnCommandExpansion } from "@plurnk/plurnk-contracts";

export const INTERACTIVE_COMMANDS: readonly { readonly usage: string; readonly summary: string }[] = [
    { usage: "/help [verb]", summary: "Show the command index or one command's usage." },
    { usage: "/update", summary: "Update the model catalog and show how to update Plurnk packages." },
    { usage: "/storage [status|reclaim]", summary: "Inspect storage usage or reclaim free SQLite/WAL space." },
    { usage: "/models [search] [--provider <id>] [--all] [--offset <n>] [--limit <n>]", summary: "Search and page the model catalog (10 per page by default)." },
    { usage: "/workspaces", summary: "List daemon workspaces." },
    { usage: "/sessions", summary: "List this workspace's sessions as a tree, each with its state." },
    { usage: "/loops", summary: "List this session's loops: each one's number and opening line." },
    { usage: "/loop [n]", summary: "Print loop n whole, or the current loop." },
    { usage: "/model [selector] [effort]", summary: "Inspect or select this session's durable model, and its effort with it." },
    { usage: "/child [selector|inherit]", summary: "Inspect or select the inherited child model." },
    { usage: "/effort [policy]", summary: "Inspect or select reasoning effort." },
    { usage: "/persona [name|none]", summary: "Inspect, select, or clear this session's persona role." },
    { usage: "/mode [review|accept|reject]", summary: "Inspect or select this session's proposal review mode." },
    { usage: "/yolo", summary: "Toggle proposal auto-accept (Shift-Tab)." },
    { usage: "/workspace [name]", summary: "Open or create a workspace." },
    { usage: "/rename <name>", summary: "Rename this workspace's mutable handle." },
    { usage: "/share <folder>", summary: "Write this workspace's share into <folder> for a bug report." },
    { usage: "/rollback <loop>/<turn>/<item>", summary: "Reverse the bound session's file mutations after a log coordinate, latest first, as your own operations." },
    { usage: "/session [name]", summary: "Show this session, or go to the named one; a new name makes a new session." },
    { usage: "/fork [name]", summary: "Fork this session into a child that keeps its history, and go there." },
    { usage: "/parent", summary: "Hop to the bound session's parent (Alt-h)." },
    { usage: "/enter", summary: "Hop into the bound session's newest child (Alt-l)." },
    { usage: "/older", summary: "Hop to the next older sibling session, wrapping (Alt-j)." },
    { usage: "/newer", summary: "Hop to the next newer sibling session, wrapping (Alt-k)." },
    { usage: "/mcp [--scope workspace|service] [subcommand]", summary: "List or manage workspace or service MCP servers." },
    { usage: "/skills [--scope workspace|service] [subcommand]", summary: "List or manage workspace or service Agent Skills." },
    { usage: "/members [subcommand]", summary: "List or manage this workspace's file members." },
    { usage: "/env [--scope session|workspace|service] [subcommand]", summary: "Manage session, workspace, or service environment defaults." },
    { usage: "/schedule [subcommand]", summary: "List or manage this workspace's schedules and macros." },
    { usage: "/personas [--scope workspace|service] [subcommand]", summary: "List or manage workspace or service persona roles." },
    { usage: "/import <path>", summary: "Insert a local file into the composer." },
    { usage: "/script <path>", summary: "Submit a local .plk batch of MCP expressions through op.exec." },
    { usage: "/editor", summary: "Compose the current value in $EDITOR." },
    { usage: "/review", summary: "Inspect pending proposals or questions." },
    { usage: "/approve @<id> [optionId]", summary: "Approve the identified proposal or gate (@<id> optional in Term)." },
    { usage: "/accept @<id> [optionId]", summary: "Accept the identified proposal or gate (@<id> optional in Term)." },
    { usage: "/reject @<id> [optionId]", summary: "Reject the identified proposal or gate (@<id> optional in Term)." },
    { usage: "/cancel @<id>", summary: "Cancel the identified proposal or question (@<id> optional in Term)." },
    { usage: "/edit @<id> <body...>", summary: "Edit and accept the identified proposal (@<id> optional in Term)." },
    { usage: "/answer @<id> <json>", summary: "Answer the identified elicitation or question (@<id> optional in Term)." },
    { usage: "/login", summary: "Sign in to the daemon through the browser and keep the grant." },
    { usage: "/logout", summary: "Revoke the kept grant at the daemon and forget it." },
    { usage: "/learn [--scope project|plurnk] [instructions]", summary: "Distill reusable workflow from this session into a SKILL.md." },
    { usage: "/stop", summary: "Cancel the running loop." },
    { usage: "/quit", summary: "Exit the interactive client." },
];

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
