// POSIX surface generator (#29 / https://github.com/plurnk/plurnk-service/issues/343, #298):
// emits dist/posix/man/plurnk.1, dist/posix/completions/{plurnk.bash,_plurnk,plurnk.fish},
// dist/posix/applications/plurnk.desktop, and dist/posix/icons/hicolor/... from the ONE source of
// truth — the exported USAGE text and assets/icons. Deterministic; run via npm run build:posix.
import { copyFile, mkdir, writeFile, readFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import {
    ACTORS_SUBCOMMANDS,
    ACP_SESSION_CONFIG_OPTION_IDS,
    ARCHIVED_FILTER_VALUES,
    CONFIG_SCOPES,
    CONFIG_SUBCOMMANDS,
    FAMILY_SUBCOMMANDS_BY_FAMILY,
    MODELS_SORT_VALUES,
    SHARE_FORMAT_VALUES,
} from "@plurnk/plurnk-client-kit";
import { withColorOutput } from "../src/color.ts";
import { USAGE } from "../src/dispatcher.ts";
import { renderCommandReference } from "../src/commands.ts";

export const resolveManualDate = ({ cwd, env = process.env } = {}) => {
    const rawEpoch = env.SOURCE_DATE_EPOCH?.trim();
    if (rawEpoch !== undefined && rawEpoch !== "") {
        if (!/^\d+$/u.test(rawEpoch)) {
            throw new Error(`SOURCE_DATE_EPOCH must be non-negative integer seconds, got ${JSON.stringify(rawEpoch)}`);
        }
        return new Date(Number(rawEpoch) * 1000).toISOString().slice(0, 10);
    }
    try {
        const gitDate = execFileSync("git", ["log", "-1", "--format=%cs"], {
            cwd,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"],
        }).trim();
        if (/^\d{4}-\d{2}-\d{2}$/u.test(gitDate)) return gitDate;
    } catch {
        // Gitless source archive fallback: deterministic Unix epoch date.
    }
    return "1970-01-01";
};

const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
const date = resolveManualDate({ cwd: fileURLToPath(new URL("..", import.meta.url)) });

// ── Section split on USAGE's own markers ──
const envAt = USAGE.indexOf("\nenv (");
const optionsAt = USAGE.indexOf("\noptions:");
const subcommandsAt = USAGE.indexOf("\nsubcommands:");
if (envAt < 0 || optionsAt < 0 || subcommandsAt < 0) throw new Error("USAGE markers moved; update generate-posix.mjs");
const usageBlockEnd = USAGE.indexOf("\n\n");
const synopsis = USAGE.slice(0, usageBlockEnd).split("\n");
const description = USAGE.slice(usageBlockEnd, envAt).trim();
const envBlock = USAGE.slice(envAt + 1, optionsAt).trimEnd();
const optionsBlock = USAGE.slice(optionsAt + 1, subcommandsAt).trimEnd();
const subcommandsBlock = USAGE.slice(subcommandsAt + 1).trimEnd();

const flags = [...new Set([...optionsBlock.matchAll(/--[a-z][a-z0-9_-]*/g)].map((m) => m[0]))];
const subcommands = [...new Set(
    subcommandsBlock.split("\n").slice(1)
        .map((line) => /^  ([a-z][a-z0-9]*)\b/.exec(line)?.[1])
        .filter((name) => name !== undefined),
)];

// ── man/plurnk.1 ──
const roffEscape = (text) => text
    .replaceAll("\\", "\\\\")
    .split("\n")
    .map((line) => /^[.']/.test(line) ? `\\&${line}` : line)
    .join("\n");
const nf = (text) => `.nf\n${roffEscape(text)}\n.fi`;
const prose = (text) => roffEscape(text.replace(/(.{1,72})[ \t]+/gu, "$1\n"));
const man = `.TH PLURNK 1 "${date}" "plurnk ${pkg.version}" "User Commands"
.SH NAME
plurnk \\- terminal client for the plurnk\\-service agentic daemon
.SH SYNOPSIS
${nf(synopsis.join("\n").replace(/^usage: /, ""))}
.SH DESCRIPTION
${prose(description)}
.SH OPTIONS
${nf(optionsBlock.replace(/^options:\n/, ""))}
.SH SUBCOMMANDS
${nf(subcommandsBlock.replace(/^subcommands:\n/, ""))}
.SH INTERACTIVE COMMANDS
The no-argument interactive terminal accepts these slash commands:
${nf(stripVTControlCharacters(withColorOutput({ isTTY: false }, () => renderCommandReference())))}
.SH ENVIRONMENT
${nf(envBlock)}
.SH EXIT STATUS
.TP
.B 0
The loop concluded successfully (or the subcommand completed).
.TP
.B 1
Runtime, connection, or action failure.
.TP
.B 2
The loop reached its turn limit.
.TP
.B 3
The loop was cancelled or timed out (\\-\\-timeout\\-ms).
.TP
.B 4
The loop failed, or a script returned an unsuccessful operation.
.TP
.B 64
Invalid invocation or arguments.
.TP
.B 130
Interrupted by SIGINT after requesting cancellation
and emitting the partial record.
.TP
.B 143
Terminated by SIGTERM after requesting cancellation
and emitting the partial record.
.SH FILES
.TP
.I $XDG_CONFIG_HOME/plurnk/.env.local
Machine-local operator configuration overrides (layered above .env).
.TP
.I $XDG_CONFIG_HOME/plurnk/.env
Operator configuration (model aliases and client defaults).
.SH SEE ALSO
plurnk\\-service(1), and the repository SPEC.md for the client contract.
`;

// ── completions ──
const familyWords = (family) =>
    (FAMILY_SUBCOMMANDS_BY_FAMILY[family] ?? [])
        .map((s) => s.value)
        .filter((v) => !v.startsWith("--"));

const subcommandVerbs = {
    daemon: ["start", "stop", "restart", "reload", "status", "backup", "config", "host-cache", "usage", "share", "requiem", "migrate", "update"],
    session: ["list", "new", "resume", "fork", "title", "rewind", "archive", "unarchive", "delete", "loops", "loop"],
    workspace: ["list", "create", "sessions", "rename", "archive", "unarchive", "delete"],
    storage: ["status", "reclaim"],
    completion: ["bash", "zsh", "fish"],
    config: [
        ...CONFIG_SUBCOMMANDS.map((s) => s.value).filter((v) => !v.startsWith("--")),
        ...ACP_SESSION_CONFIG_OPTION_IDS,
    ],
    log: ["read"],
    actors: ACTORS_SUBCOMMANDS.map((s) => s.value),
    mcp: familyWords("mcp"),
    skills: familyWords("skills"),
    personas: familyWords("personas"),
    members: familyWords("members"),
    env: familyWords("env"),
    schedule: familyWords("schedule"),
};

const flagEnums = {
    "--scope": [...CONFIG_SCOPES],
    "--format": [...new Set([...SHARE_FORMAT_VALUES, "digest", "atif"])],
    "--output-format": ["text", "json", "stream-json"],
    "--theme": ["auto", "dark", "light"],
    "--color": ["always", "auto", "never"],
    "--sort": [...MODELS_SORT_VALUES],
    "--archived": [...ARCHIVED_FILTER_VALUES],
};

const bashFlagCaseArms = Object.entries(flagEnums)
    .map(([flag, vals]) => `            ${flag}) compgen -W "${vals.join(" ")}" -- "$cur" ;;`)
    .join("\n");

const bashSubCaseArms = Object.entries(subcommandVerbs)
    .map(([cmd, verbs]) => `                ${cmd}) compgen -W "${verbs.join(" ")}" -- "$cur" ;;`)
    .join("\n");

const bash = `# bash completion for plurnk (generated by scripts/generate-posix.mjs)
_plurnk() {
    local cur=\${COMP_WORDS[COMP_CWORD]}
    local prev=""
    if (( COMP_CWORD > 0 )); then
        prev=\${COMP_WORDS[COMP_CWORD-1]}
    fi
    local flags="${flags.join(" ")}"
    local subs="${subcommands.join(" ")}"
    local cmd="" cmd_idx=0 i word candidate
    for (( i = 1; i < COMP_CWORD; i++ )); do
        word=\${COMP_WORDS[i]}
        if [[ $word == -p || $word == --prompt || $word == --output-format || $word == --scope || $word == --workspace || $word == --session || $word == --term-session || $word == --model || $word == --effort || $word == --persona || $word == --scopes || $word == --system-prompt || $word == --output-schema || $word == --env || $word == --env-inherit || $word == --env-exclude || $word == --autostart || $word == --daemon-timeout-ms || $word == --oauth-timeout-ms || $word == --cancel-grace-ms || $word == --service-bin || $word == --project-root || $word == --env-file || $word == --env-file-if-exists || $word == --max-turns || $word == --timeout-ms || $word == --files-items || $word == --preview-lines || $word == --history-entries || $word == --mermaid-timeout-ms || $word == --color || $word == --theme || $word == --max-commands || $word == --share || $word == --loop || $word == --loop-seq || $word == --last-loops || $word == --turn || $word == --since || $word == --limit || $word == --provider || $word == --sort || $word == --min-cost || $word == --max-cost || $word == --offset || $word == --width || $word == --app-id || $word == --format || $word == --days || $word == --tz || $word == --channel || $word == --pattern ]]; then
            (( i++ ))
            continue
        fi
        if [[ $word != -* ]]; then
            cmd=$word
            cmd_idx=$i
            break
        fi
    done
    COMPREPLY=()
    while IFS= read -r candidate; do
        COMPREPLY+=("$candidate")
    done < <(
        case "$prev" in
${bashFlagCaseArms}
            *)
                if [[ $cur == -* ]]; then
                    compgen -W "$flags" -- "$cur"
                elif [[ $COMP_CWORD -eq 1 || -z $cmd ]]; then
                    compgen -W "$subs" -- "$cur"
                    compgen -f -- "$cur"
                elif (( COMP_CWORD == cmd_idx + 1 )); then
                    case "$cmd" in
${bashSubCaseArms}
                        *) compgen -f -- "$cur" ;;
                    esac
                else
                    compgen -f -- "$cur"
                fi
                ;;
        esac
    )
}
complete -o filenames -F _plurnk plurnk
`;

const zshFlagArms = Object.entries(flagEnums)
    .map(([flag, vals]) => `    ${flag}) compadd -- ${vals.join(" ")}; return ;;`)
    .join("\n");

const zshSubArms = Object.entries(subcommandVerbs)
    .map(([cmd, verbs]) => `        ${cmd}) compadd -- ${verbs.join(" ")} ;;`)
    .join("\n");

const zsh = `#compdef plurnk
# zsh completion for plurnk (generated by scripts/generate-posix.mjs)
local -a flags subs
local prev=""
if (( CURRENT > 1 )); then
    prev=\${words[CURRENT-1]}
fi
flags=(${flags.join(" ")})
subs=(${subcommands.join(" ")})
case "$prev" in
${zshFlagArms}
esac
if [[ $words[CURRENT] == -* ]]; then
    compadd -- $flags
elif (( CURRENT == 2 )); then
    compadd -- $subs
    _files
elif (( CURRENT == 3 )); then
    case "\${words[2]}" in
${zshSubArms}
        *) _files ;;
    esac
else
    _files
fi
`;

const fishSubLines = Object.entries(subcommandVerbs)
    .map(
        ([cmd, verbs]) =>
            `complete -c plurnk -n "__fish_seen_subcommand_from ${cmd}; and not __fish_seen_subcommand_from ${verbs.join(" ")}" -f -a "${verbs.join(" ")}"`,
    )
    .join("\n");

const fishFlagLines = flags
    .map((flag) => {
        const enumVals = flagEnums[flag];
        if (flag === "--prompt") {
            return "complete -c plurnk -s p -l prompt -r";
        }
        return enumVals
            ? `complete -c plurnk -l ${flag.slice(2)} -r -f -a "${enumVals.join(" ")}"`
            : `complete -c plurnk -l ${flag.slice(2)}`;
    })
    .join("\n");

const fish = `# fish completion for plurnk (generated by scripts/generate-posix.mjs)
${subcommands.map((sub) => `complete -c plurnk -n __fish_use_subcommand -a ${sub}`).join("\n")}
${fishSubLines}
${fishFlagLines}
`;

// ── Freedesktop desktop launcher + hicolor icons (#298) ──
const desktopEntry = `[Desktop Entry]
Version=1.5
Type=Application
Name=Plurnk
GenericName=Agentic Workspace
Comment=Plurnk agentic operating environment
Exec=plurnk web --app
Icon=plurnk
Terminal=false
Categories=Utility;
Keywords=agent;ai;assistant;workspace;terminal;
StartupNotify=true
StartupWMClass=plurnk
Actions=open-browser;

[Desktop Action open-browser]
Name=Open in Default Browser
Exec=plurnk web
`;

if (import.meta.main) {
    await mkdir(new URL("../dist/posix/man", import.meta.url), { recursive: true });
    await mkdir(new URL("../dist/posix/completions", import.meta.url), { recursive: true });
    await mkdir(new URL("../dist/posix/applications", import.meta.url), { recursive: true });
    await mkdir(new URL("../dist/posix/icons/hicolor/scalable/apps", import.meta.url), { recursive: true });
    await mkdir(new URL("../dist/posix/icons/hicolor/symbolic/apps", import.meta.url), { recursive: true });
    await mkdir(new URL("../dist/posix/icons/hicolor/192x192/apps", import.meta.url), { recursive: true });
    await mkdir(new URL("../dist/posix/icons/hicolor/512x512/apps", import.meta.url), { recursive: true });
    await writeFile(new URL("../dist/posix/man/plurnk.1", import.meta.url), man);
    await writeFile(new URL("../dist/posix/completions/plurnk.bash", import.meta.url), bash);
    await writeFile(new URL("../dist/posix/completions/_plurnk", import.meta.url), zsh);
    await writeFile(new URL("../dist/posix/completions/plurnk.fish", import.meta.url), fish);
    await writeFile(new URL("../dist/posix/applications/plurnk.desktop", import.meta.url), desktopEntry);
    await copyFile(new URL("../assets/icons/plurnk.svg", import.meta.url), new URL("../dist/posix/icons/hicolor/scalable/apps/plurnk.svg", import.meta.url));
    await copyFile(new URL("../assets/icons/plurnk-symbolic.svg", import.meta.url), new URL("../dist/posix/icons/hicolor/symbolic/apps/plurnk-symbolic.svg", import.meta.url));
    await copyFile(new URL("../assets/icons/plurnk-192.png", import.meta.url), new URL("../dist/posix/icons/hicolor/192x192/apps/plurnk.png", import.meta.url));
    await copyFile(new URL("../assets/icons/plurnk-512.png", import.meta.url), new URL("../dist/posix/icons/hicolor/512x512/apps/plurnk.png", import.meta.url));
    await copyFile(new URL("../assets/icons/NOTO-NOTICE.txt", import.meta.url), new URL("../dist/posix/icons/hicolor/NOTO-NOTICE.txt", import.meta.url));
    await copyFile(new URL("../assets/icons/APACHE-2.0.txt", import.meta.url), new URL("../dist/posix/icons/hicolor/APACHE-2.0.txt", import.meta.url));
    console.log(`dist/posix/man/plurnk.1 + completions + desktop assets generated (${flags.length} flags, ${subcommands.length} subcommands)`);
}
