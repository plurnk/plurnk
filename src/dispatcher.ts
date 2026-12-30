// {§cli-workspaces-and-sessions} {§cli-model-selection} {§cli-sessions-topology} {§cli-subcommands} {§cli-conformance}
// CLI entrypoint and subcommand dispatcher ({§cli-invocation}).

import { parseArgs } from "node:util";
import { extractActionProblem, formatActionErrorDetail } from "./cli-errors.ts";
import {
    assembleCliCommonOptions,
    CLIENT_OPTIONS,
    collectSessionEnv,
    detectInitialJsonMode,
    FAMILY_COMMANDS,
    parseOutputFormatOption,
    parseOutputSchemaInput,
    parseScopesInput,
    parseShareFormatOption,
    parseSwitchValue,
    readVersion,
    runCliCompletion,
    STRING_LONG_FLAGS,
    USAGE,
    usageError,
    type ClientOutputFormat,
} from "./cli-options.ts";
import {
    getColorOverride,
    getThemeOverride,
    isColorMode,
    isThemeMode,
    setColorMode,
    setThemeMode,
    type ColorMode,
} from "./color.ts";

const takeEnvResumeToken = (env: Record<string, string | undefined>): string | undefined => {
    const token = env.OSC7577_TOKEN;
    delete env.OSC7577_TOKEN;
    return typeof token === "string" && token.length > 0 ? token : undefined;
};

let startupProgramResumeToken = takeEnvResumeToken(process.env);

export const consumeStartupProgramResumeToken = (
    env?: Record<string, string | undefined>,
): string | undefined => {
    const fromEnv = env !== undefined ? takeEnvResumeToken(env) : undefined;
    const fromProcess = takeEnvResumeToken(process.env);
    const resolved = fromEnv ?? fromProcess ?? startupProgramResumeToken;
    startupProgramResumeToken = undefined;
    return resolved;
};

export {
    assembleCliCommonOptions,
    CLIENT_OPTIONS,
    collectSessionEnv,
    detectInitialJsonMode,
    parseOutputFormatOption,
    parseOutputSchemaInput,
    parseScopesInput,
    parseShareFormatOption,
    parseSwitchValue,
    USAGE,
    type ClientOutputFormat,
};

const readStdinAll = async (): Promise<string> => {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    }
    return Buffer.concat(chunks).toString("utf8");
};

export const main = async (argv: readonly string[] = process.argv): Promise<void> => {
    const immediateToken = takeEnvResumeToken(process.env);
    if (immediateToken !== undefined) {
        startupProgramResumeToken = immediateToken;
    }
    const rawArgs = argv.slice(2);
    let jsonOutput = detectInitialJsonMode(rawArgs, process.env.PLURNK_CLIENT_JSON);
    const prevColorOverride = getColorOverride();
    const prevThemeOverride = getThemeOverride();

    try {
        // Split before family or daemon command if present ({§cli-invocation})
        let clientArgs = [...rawArgs];
        let familyName: string | undefined;
        let familyArgs: string[] = [];
        let daemonPassthrough = false;
        let daemonArgs: string[] = [];

        for (let i = 0; i < rawArgs.length; i += 1) {
            const token = rawArgs[i]!;
            if (token === "--") break;
            if (token.startsWith("-")) {
                if (STRING_LONG_FLAGS.has(token)) {
                    i += 1;
                }
                continue;
            }
            if (token === "daemon") {
                clientArgs = rawArgs.slice(0, i);
                daemonPassthrough = true;
                daemonArgs = rawArgs.slice(i + 1);
            } else if (FAMILY_COMMANDS.has(token)) {
                clientArgs = rawArgs.slice(0, i);
                familyName = token;
                familyArgs = rawArgs.slice(i + 1);
            }
            break;
        }

        let explicitArchivedMode: "exclude" | "include" | "only" | undefined;
        const normalizedClientArgs: string[] = [];
        for (const arg of clientArgs) {
            if (arg.startsWith("--archived=")) {
                const mode = arg.slice("--archived=".length).trim();
                if (mode !== "exclude" && mode !== "include" && mode !== "only") {
                    throw usageError(
                        "Invalid --archived value",
                        `--archived expects "exclude", "include", or "only" (got ${JSON.stringify(mode)}).`,
                    );
                }
                explicitArchivedMode = mode;
                normalizedClientArgs.push("--archived");
            } else {
                normalizedClientArgs.push(arg);
            }
        }

        let parsed: ReturnType<typeof parseArgs>;
        try {
            parsed = parseArgs({
                args: normalizedClientArgs,
                allowPositionals: true,
                allowNegative: true,
                strict: true,
                options: CLIENT_OPTIONS,
            });
        } catch (err) {
            const detail = err instanceof Error ? err.message : String(err);
            throw usageError("Invalid CLI option", detail);
        }

        const positionals = parsed.positionals;
        const first = daemonPassthrough ? "daemon" : (familyName ?? positionals[0]);

        if (first === "acp") {
            jsonOutput = false;
        }

        if (
            daemonPassthrough &&
            (parsed.values.help === true ||
                (daemonArgs.length === 1 &&
                    (daemonArgs[0] === "--help" || daemonArgs[0] === "-h" || daemonArgs[0] === "help")))
        ) {
            const { renderCommandUsage } = await import("@plurnk/plurnk-client-kit");
            const usage = renderCommandUsage("daemon", { surface: "cli" });
            process.stdout.write(usage ?? USAGE);
            return;
        }

        if (
            familyName !== undefined &&
            (parsed.values.help === true ||
                familyArgs.includes("--help") ||
                familyArgs.includes("-h") ||
                familyArgs[0] === "help")
        ) {
            const { renderCommandUsage } = await import("@plurnk/plurnk-client-kit");
            const usage = renderCommandUsage(familyName, { surface: "cli" });
            process.stdout.write(usage ?? USAGE);
            return;
        }

        if (parsed.values.help === true && familyName === undefined && !daemonPassthrough) {
            if (first === "render") {
                const { RENDER_HELP } = await import("./render-filter.ts");
                process.stdout.write(RENDER_HELP);
            } else if (first !== undefined) {
                const { renderCommandUsage } = await import("@plurnk/plurnk-client-kit");
                const subUsage = renderCommandUsage(first, { surface: "cli" });
                process.stdout.write(subUsage ?? USAGE);
            } else {
                process.stdout.write(USAGE);
            }
            return;
        }

        if (parsed.values.version === true && familyName === undefined && !daemonPassthrough) {
            process.stdout.write(`${readVersion()}\n`);
            return;
        }

        // Local-only subcommands require no daemon or env cascade ({§cli-markdown-projection})
        if (first === "render") {
            if (parsed.values.prompt !== undefined) {
                throw usageError(
                    "Incompatible flags",
                    "-p / --prompt cannot be used with `plurnk render`.",
                );
            }
            if (parsed.values["output-format"] !== undefined) {
                throw usageError(
                    "Incompatible flags",
                    "--output-format cannot be used with `plurnk render`.",
                );
            }
            if (parsed.values["output-schema"] !== undefined) {
                throw usageError(
                    "Incompatible flags",
                    "--output-schema is only supported for one-shot prompts (cannot be used with `plurnk render`).",
                );
            }
            if (positionals.length > 1) {
                throw usageError(
                    "Unexpected argument",
                    `plurnk render accepts no positional arguments (got ${positionals.slice(1).join(" ")}).`,
                );
            }
            const defaultWidth = process.stdout.columns && process.stdout.columns > 0 ? process.stdout.columns : 80;
            const width = typeof parsed.values.width === "string"
                ? (/^\d+$/u.test(parsed.values.width.trim()) ? Number.parseInt(parsed.values.width.trim(), 10) : Number.NaN)
                : defaultWidth;
            if (!Number.isInteger(width) || width < 1) {
                throw usageError("Invalid --width", "plurnk render: --width must be a positive integer.");
            }
            const rawColor = parsed.values.color;
            if (rawColor !== undefined && (typeof rawColor !== "string" || !isColorMode(rawColor))) {
                throw usageError(
                    "Invalid color mode",
                    `--color / PLURNK_CLIENT_COLOR must be "always", "auto", or "never" (got ${JSON.stringify(rawColor)}).`,
                );
            }
            const rawTheme = parsed.values.theme;
            if (rawTheme !== undefined && (typeof rawTheme !== "string" || !isThemeMode(rawTheme))) {
                throw usageError(
                    "Invalid theme mode",
                    `--theme / PLURNK_CLIENT_THEME must be "auto", "dark", or "light" (got ${JSON.stringify(rawTheme)}).`,
                );
            }
            if (rawTheme !== undefined) {
                setThemeMode(rawTheme);
            }
            const mermaidTimeoutOverride =
                typeof parsed.values["mermaid-timeout-ms"] === "string"
                    ? parsed.values["mermaid-timeout-ms"]
                    : undefined;
            const prevColorEnv = process.env.PLURNK_CLIENT_COLOR;
            if (typeof rawColor === "string") {
                setColorMode(rawColor);
                process.env.PLURNK_CLIENT_COLOR = rawColor;
            }
            try {
                const { runRender } = await import("./render-filter.ts");
                process.exitCode = await runRender(width, mermaidTimeoutOverride);
                return;
            } finally {
                if (typeof rawColor === "string") {
                    if (prevColorEnv === undefined) {
                        delete process.env.PLURNK_CLIENT_COLOR;
                    } else {
                        process.env.PLURNK_CLIENT_COLOR = prevColorEnv;
                    }
                }
            }
        }

        if (first === "completion") {
            if (parsed.values.prompt !== undefined) {
                throw usageError(
                    "Incompatible flags",
                    "-p / --prompt cannot be used with `plurnk completion`.",
                );
            }
            if (parsed.values["output-format"] !== undefined) {
                throw usageError(
                    "Incompatible flags",
                    "--output-format cannot be used with `plurnk completion`.",
                );
            }
            if (parsed.values["output-schema"] !== undefined) {
                throw usageError(
                    "Incompatible flags",
                    "--output-schema is only supported for one-shot prompts (cannot be used with `plurnk completion`).",
                );
            }
            process.exitCode = runCliCompletion(positionals[1]);
            return;
        }

        const common = assembleCliCommonOptions(parsed.values as Record<string, unknown>);
        jsonOutput = first === "acp" ? false : (common.json || common.outputFormat === "stream-json");
        if (common.scopes !== undefined && common.scopes.length > 0) {
            const { assertValidClientScopes } = await import("./cli-connection.ts");
            assertValidClientScopes(common.scopes);
        }

        const isSubcommandInvocation =
            daemonPassthrough ||
            familyName !== undefined ||
            first === "acp" ||
            first === "session" ||
            first === "loops" ||
            first === "loop" ||
            first === "config" ||
            first === "update" ||
            first === "version" ||
            first === "web" ||
            first === "share" ||
            first === "storage" ||
            first === "usage" ||
            first === "models" ||
            first === "workspace" ||
            (first === "log" && positionals[1] === "read") ||
            first === "read" ||
            first === "find" ||
            first === "effort" ||
            first === "persona" ||
            first === "login" ||
            first === "logout" ||
            first === "script";
        if (parsed.values.prompt !== undefined && isSubcommandInvocation) {
            const subName = first === "log" ? "log read" : String(first);
            throw usageError(
                "Incompatible flags",
                `-p / --prompt is only supported for one-shot prompts (cannot be used with \`plurnk ${subName}\`).`,
            );
        }
        if (common.outputFormat === "stream-json" && isSubcommandInvocation) {
            const subName = first === "log" ? "log read" : String(first);
            throw usageError(
                "Incompatible flags",
                first === "acp"
                    ? "--output-format cannot be used with `plurnk acp`; stdout carries ACP JSON-RPC 2.0 frames."
                    : `--output-format stream-json is only supported for one-shot prompts (cannot be used with \`plurnk ${subName}\`).`,
            );
        }
        if (common.outputSchema !== undefined && isSubcommandInvocation) {
            const subName = first === "log" ? "log read" : String(first);
            throw usageError(
                "Incompatible flags",
                first === "acp"
                    ? "--output-schema cannot be used with `plurnk acp`; stdout carries ACP JSON-RPC 2.0 frames."
                    : `--output-schema is only supported for one-shot prompts (cannot be used with \`plurnk ${subName}\`).`,
            );
        }

        setColorMode(common.color as ColorMode);
        setThemeMode(common.theme);
        let exitCode = 0;

        if (daemonPassthrough) {
            const { runCliDaemon } = await import("./cli-daemon-auth.ts");
            exitCode = await runCliDaemon(daemonArgs, common);
        } else if (familyName !== undefined) {
            const { runCliFamily } = await import("./cli-subcommands.ts");
            exitCode = await runCliFamily(familyName, familyArgs, common);
        } else if (first === "acp") {
            if (parsed.values.json === true || parsed.values["output-format"] !== undefined) {
                throw usageError(
                    "Incompatible flags",
                    parsed.values["output-format"] !== undefined
                        ? "--output-format cannot be used with `plurnk acp`; stdout carries ACP JSON-RPC 2.0 frames."
                        : "--json cannot be used with `plurnk acp`; stdout carries ACP JSON-RPC 2.0 frames.",
                );
            }
            if (positionals.length > 1) {
                throw usageError(
                    "Unexpected argument",
                    `plurnk acp accepts no positional arguments (got ${positionals.slice(1).join(" ")}).`,
                );
            }
            const { runCliAcp } = await import("./cli-acp.ts");
            exitCode = await runCliAcp(common);
        } else if (first === "loops" || first === "loop") {
            const mode = first === "loops" ? "list" : "single";
            const rawSeq = positionals[1];
            if (mode === "list" && positionals.length > 1) {
                throw usageError("Unexpected argument", "usage: plurnk loops [--workspace <name>] [--session <name>]");
            }
            if (mode === "single" && (positionals.length > 2 || (rawSeq !== undefined && !/^[1-9]\d*$/u.test(rawSeq)))) {
                throw usageError("Invalid loop sequence", "usage: plurnk loop [<1..N>]");
            }
            const { runCliLoops } = await import("./cli-subcommands.ts");
            exitCode = await runCliLoops(
                mode,
                rawSeq !== undefined ? Number.parseInt(rawSeq, 10) : undefined,
                common,
            );
        } else if (first === "session") {
            const sub = positionals[1] ?? "list";
            const targetId = positionals[2] ?? common.sessionId;
            switch (sub) {
                case "list": {
                    let archivedMode: "exclude" | "include" | "only" | undefined = explicitArchivedMode;
                    if (archivedMode === undefined && parsed.values.archived === true) {
                        const posVal = positionals[2];
                        if (posVal !== undefined) {
                            if (posVal !== "exclude" && posVal !== "include" && posVal !== "only") {
                                throw usageError(
                                    "Invalid --archived value",
                                    `--archived expects "exclude", "include", or "only" (got ${JSON.stringify(posVal)}).`,
                                );
                            }
                            archivedMode = posVal;
                        } else {
                            archivedMode = "include";
                        }
                    } else if (parsed.values.archived === false) {
                        archivedMode = "exclude";
                    }
                    const { runCliListSessions } = await import("./cli-subcommands.ts");
                    exitCode = await runCliListSessions(
                        common,
                        archivedMode !== undefined ? { archived: archivedMode } : undefined,
                    );
                    break;
                }
                case "new": {
                    const { runCliNewSession } = await import("./cli-subcommands.ts");
                    exitCode = await runCliNewSession(common);
                    break;
                }
                case "resume": {
                    if (!targetId) {
                        throw usageError("Missing session id", "plurnk session resume requires a <sessionId>.");
                    }
                    const { runCliResumeSession } = await import("./cli-subcommands.ts");
                    exitCode = await runCliResumeSession(targetId, common);
                    break;
                }
                case "fork": {
                    if (!targetId) {
                        throw usageError("Missing session id", "plurnk session fork requires a <sessionId>.");
                    }
                    const { runCliForkSession } = await import("./cli-subcommands.ts");
                    exitCode = await runCliForkSession(targetId, common);
                    break;
                }
                case "archive": {
                    const { runCliArchiveSession } = await import("./cli-subcommands.ts");
                    exitCode = await runCliArchiveSession(positionals[2], true, common);
                    break;
                }
                case "unarchive": {
                    const unarchiveTarget = positionals[2] ?? common.sessionId;
                    if (!unarchiveTarget) {
                        throw usageError("Missing session id", "plurnk session unarchive requires a <sessionId>.");
                    }
                    const { runCliArchiveSession } = await import("./cli-subcommands.ts");
                    exitCode = await runCliArchiveSession(unarchiveTarget, false, common);
                    break;
                }
                case "title": {
                    const restArgs = positionals.slice(2);
                    if (restArgs.length === 0) {
                        throw usageError("Missing session title", "usage: plurnk session title [<sessionId>] <title>");
                    }
                    const explicitSession =
                        restArgs.length >= 2 && (restArgs[0]!.includes("#") || common.sessionId === undefined)
                            ? restArgs[0]
                            : undefined;
                    const titleText =
                        explicitSession !== undefined ? restArgs.slice(1).join(" ") : restArgs.join(" ");
                    const { runCliTitleSession } = await import("./cli-subcommands.ts");
                    exitCode = await runCliTitleSession(explicitSession, titleText, common);
                    break;
                }
                case "rewind": {
                    const restArgs = positionals.slice(2);
                    if (restArgs.length === 0 || restArgs.length > 2) {
                        throw usageError("Invalid rewind arguments", "usage: plurnk session rewind [<sessionId>] <cursor>");
                    }
                    const explicitSession = restArgs.length === 2 ? restArgs[0] : undefined;
                    const cursorArg = restArgs.length === 2 ? restArgs[1]! : restArgs[0]!;
                    const { runCliRewindSession } = await import("./cli-subcommands.ts");
                    exitCode = await runCliRewindSession(explicitSession, cursorArg, common);
                    break;
                }
                case "loops":
                case "loop": {
                    const rawLoopSeq = positionals[2];
                    if (sub === "loops" && rawLoopSeq !== undefined) {
                        throw usageError("Unexpected argument", "usage: plurnk session loops");
                    }
                    if (sub === "loop" && rawLoopSeq !== undefined && !/^[1-9]\d*$/u.test(rawLoopSeq)) {
                        throw usageError("Invalid loop sequence", "usage: plurnk session loop [<1..N>]");
                    }
                    const { runCliLoops } = await import("./cli-subcommands.ts");
                    exitCode = await runCliLoops(
                        sub === "loops" ? "list" : "single",
                        rawLoopSeq !== undefined ? Number.parseInt(rawLoopSeq, 10) : undefined,
                        common,
                    );
                    break;
                }
                case "delete": {
                    if (!targetId) {
                        throw usageError("Missing session id", "plurnk session delete requires a <sessionId>.");
                    }
                    const { runCliDeleteSession } = await import("./cli-subcommands.ts");
                    exitCode = await runCliDeleteSession(targetId, common);
                    break;
                }
                default:
                    throw usageError("Unknown subcommand", `Unknown session subcommand: ${sub}`);
            }
        } else if (first === "config") {
            const stage2Args: string[] = [
                ...(typeof parsed.values.scope === "string" ? ["--scope", parsed.values.scope] : []),
                ...(parsed.values.secret === true ? ["--secret"] : []),
                ...(parsed.values.all === true ? ["--all"] : []),
                ...positionals.slice(1),
            ];
            const { isStage2ConfigInvocation } = await import("@plurnk/plurnk-client-kit");
            if (isStage2ConfigInvocation(stage2Args)) {
                const posAfterConfig = positionals.slice(1);
                const needsPipedSetValue =
                    !process.stdin.isTTY &&
                    posAfterConfig[0] === "set" &&
                    posAfterConfig.length === 2 &&
                    !posAfterConfig[1]!.includes("=");
                const pipedValue = needsPipedSetValue
                    ? (await readStdinAll()).replace(/\r?\n$/u, "")
                    : undefined;
                const { runCliStage2Config } = await import("./cli-subcommands.ts");
                exitCode = await runCliStage2Config(stage2Args, common, pipedValue);
            } else {
                if (positionals.length > 3) {
                    throw usageError("Invalid arguments", "plurnk config accepts at most [<id> [<value>]].");
                }
                const { runCliConfig } = await import("./cli-subcommands.ts");
                exitCode = await runCliConfig(positionals[1], positionals[2], common);
            }
        } else if (first === "version") {
            if (positionals.length > 1) {
                throw usageError(
                    "Unexpected argument",
                    `plurnk version accepts no positional arguments (got ${positionals.slice(1).join(" ")}).`,
                );
            }
            const { runCliVersion } = await import("./cli-daemon-auth.ts");
            exitCode = await runCliVersion(common);
        } else if (first === "update") {
            const { runCliUpdate } = await import("./cli-daemon-auth.ts");
            exitCode = await runCliUpdate(common);
        } else if (first === "web") {
            if (positionals.length > 1) {
                throw usageError(
                    "Unexpected argument",
                    `plurnk web accepts no positional arguments (got ${positionals.slice(1).join(" ")}).`,
                );
            }
            const { runCliWeb } = await import("./cli-web.ts");
            exitCode = await runCliWeb(
                {
                    ...(parsed.values.app === true ? { app: true } : {}),
                    ...(parsed.values["print-url"] === true ? { printUrl: true } : {}),
                },
                common,
            );
        } else if (first === "share") {
            if (positionals.length > 2) {
                throw usageError(
                    "Unexpected argument",
                    `plurnk share accepts at most [<dest>] (got ${positionals.slice(1).join(" ")}).`,
                );
            }
            const { runCliShare } = await import("./cli-share.ts");
            exitCode = await runCliShare(
                {
                    ...(positionals[1] !== undefined ? { dest: positionals[1] } : {}),
                    ...(typeof parsed.values.format === "string" ? { format: parsed.values.format } : {}),
                    ...(typeof parsed.values.workspace === "string"
                        ? { explicitWorkspace: parsed.values.workspace }
                        : {}),
                    ...(typeof parsed.values.session === "string"
                        ? { explicitSession: parsed.values.session }
                        : {}),
                },
                common,
            );
        } else if (first === "storage") {
            const { runCliStorage } = await import("./cli-subcommands.ts");
            exitCode = await runCliStorage(positionals[1], common);
        } else if (first === "usage") {
            if (positionals.length > 1) {
                throw usageError(
                    "Unexpected argument",
                    `plurnk usage accepts no positional arguments (got ${positionals.slice(1).join(" ")}).`,
                );
            }
            let daysNum: number | undefined;
            if (typeof parsed.values.days === "string") {
                const trimmed = parsed.values.days.trim();
                const parsedDays = /^\d+$/u.test(trimmed) ? Number.parseInt(trimmed, 10) : Number.NaN;
                if (!Number.isSafeInteger(parsedDays) || parsedDays < 1 || parsedDays > 366) {
                    throw usageError("Invalid --days", "plurnk usage: --days must be an integer between 1 and 366.");
                }
                daysNum = parsedDays;
            }
            const tzValue = typeof parsed.values.tz === "string" ? parsed.values.tz.trim() : undefined;
            if (tzValue !== undefined && tzValue.length === 0) {
                throw usageError("Invalid --tz", "plurnk usage: --tz must be a non-empty IANA time zone or UTC.");
            }
            const explicitWorkspace = typeof parsed.values.workspace === "string" && parsed.values.workspace.trim().length > 0
                ? parsed.values.workspace.trim()
                : common.env.PLURNK_CLIENT_WORKSPACE?.trim() || undefined;
            const { runCliUsage } = await import("./cli-subcommands.ts");
            exitCode = await runCliUsage(
                {
                    ...(explicitWorkspace !== undefined ? { explicitWorkspace } : {}),
                    ...(daysNum !== undefined ? { days: daysNum } : {}),
                    ...(tzValue !== undefined ? { timeZone: tzValue } : {}),
                },
                common,
            );
        } else if (first === "models") {
            const modelFlagTokens: string[] = [
                ...positionals.slice(1),
                ...(typeof parsed.values.provider === "string" ? ["--provider", parsed.values.provider] : []),
                ...(typeof parsed.values.sort === "string" ? ["--sort", parsed.values.sort] : []),
                ...(typeof parsed.values["min-cost"] === "string" ? ["--min-cost", parsed.values["min-cost"]] : []),
                ...(typeof parsed.values["max-cost"] === "string" ? ["--max-cost", parsed.values["max-cost"]] : []),
                ...(parsed.values.all === true ? ["--all"] : []),
                ...(typeof parsed.values.offset === "string" ? ["--offset", parsed.values.offset] : []),
                ...(typeof parsed.values.limit === "string" ? ["--limit", parsed.values.limit] : []),
            ];
            const { parseModelsArgs, runCliModels } = await import("./cli-subcommands.ts");
            const parsedModels = parseModelsArgs(modelFlagTokens);
            exitCode = await runCliModels(
                parsedModels.search !== undefined ? [parsedModels.search] : [],
                parsedModels,
                common,
            );
        } else if (first === "workspace") {
            const deleteFilesFlag = parsed.values["delete-files"] === true;
            const keepFilesFlag = parsed.values["keep-files"] === true;
            if (deleteFilesFlag && keepFilesFlag) {
                throw usageError("Conflicting options", "--delete-files and --keep-files cannot be combined.");
            }
            const hasExplicitProjectRootArg = normalizedClientArgs.some(
                (a) => a === "--project-root" || a.startsWith("--project-root="),
            );
            const noProjectRootFlag =
                parsed.values["no-project-root"] === true ||
                (parsed.values["project-root"] as unknown) === false ||
                normalizedClientArgs.includes("--no-project-root");
            if (noProjectRootFlag && hasExplicitProjectRootArg) {
                throw usageError("Conflicting options", "--no-project-root and --project-root cannot be combined.");
            }
            const deleteFiles = deleteFilesFlag ? true : keepFilesFlag ? false : undefined;
            const includeArchived = parsed.values.archived === true || explicitArchivedMode === "include" || explicitArchivedMode === "only";
            const projectRootOpt = noProjectRootFlag
                ? null
                : typeof parsed.values["project-root"] === "string"
                  ? (parsed.values["project-root"].length === 0 ? null : parsed.values["project-root"])
                  : undefined;
            const { runCliWorkspace } = await import("./cli-subcommands.ts");
            exitCode = await runCliWorkspace(
                positionals[1],
                positionals[2],
                positionals[3],
                common,
                {
                    ...(deleteFiles !== undefined ? { deleteFiles } : {}),
                    ...(includeArchived ? { includeArchived: true } : {}),
                    ...(projectRootOpt !== undefined ? { projectRoot: projectRootOpt } : {}),
                },
            );
        } else if (first === "log" && positionals[1] === "read") {
            const parsePositiveIntOpt = (flag: string, raw: unknown): number | undefined => {
                if (typeof raw !== "string") return undefined;
                if (!/^\d+$/u.test(raw.trim())) {
                    throw usageError(`Invalid ${flag}`, `${flag} requires a positive integer.`);
                }
                const val = Number.parseInt(raw.trim(), 10);
                if (!Number.isSafeInteger(val) || val < 1) {
                    throw usageError(`Invalid ${flag}`, `${flag} requires a positive integer.`);
                }
                return val;
            };
            const loopNum = typeof parsed.values.loop === "string" ? Number.parseInt(parsed.values.loop, 10) : undefined;
            const loopSeqNum = parsePositiveIntOpt("--loop-seq", parsed.values["loop-seq"]);
            const lastLoopsNum = parsePositiveIntOpt("--last-loops", parsed.values["last-loops"]);
            const turnNum = typeof parsed.values.turn === "string" ? Number.parseInt(parsed.values.turn, 10) : undefined;
            const sinceNum = typeof parsed.values.since === "string" ? Number.parseInt(parsed.values.since, 10) : undefined;
            const limitNum = typeof parsed.values.limit === "string" ? Number.parseInt(parsed.values.limit, 10) : undefined;
            const { runCliLogRead } = await import("./cli-subcommands.ts");
            exitCode = await runCliLogRead(
                {
                    ...(loopNum !== undefined && Number.isInteger(loopNum) ? { loopId: loopNum } : {}),
                    ...(loopSeqNum !== undefined ? { loopSeq: loopSeqNum } : {}),
                    ...(lastLoopsNum !== undefined ? { lastLoops: lastLoopsNum } : {}),
                    ...(turnNum !== undefined && Number.isInteger(turnNum) ? { turnId: turnNum } : {}),
                    ...(sinceNum !== undefined && Number.isInteger(sinceNum) ? { sinceId: sinceNum } : {}),
                    ...(limitNum !== undefined && Number.isInteger(limitNum) ? { limit: limitNum } : {}),
                },
                common,
            );
        } else if (first === "read") {
            if (!positionals[1]) {
                throw usageError(
                    "Missing target",
                    "plurnk read requires a <uri|path|L/T/S> target.",
                );
            }
            const readArgs: string[] = [
                ...positionals.slice(1),
                ...(typeof parsed.values.channel === "string" ? ["--channel", parsed.values.channel] : []),
                ...(typeof parsed.values.offset === "string" ? ["--offset", parsed.values.offset] : []),
            ];
            const { runCliReadEntry } = await import("./cli-subcommands.ts");
            exitCode = await runCliReadEntry(readArgs, common);
        } else if (first === "find") {
            if (!positionals[1]) {
                throw usageError(
                    "Missing search path",
                    "plurnk find requires a <uri-glob|path> target.",
                );
            }
            const findArgs: string[] = [
                ...positionals.slice(1),
                ...(typeof parsed.values.pattern === "string" ? ["--pattern", parsed.values.pattern] : []),
                ...(typeof parsed.values.limit === "string" ? ["--limit", parsed.values.limit] : []),
            ];
            const { runCliFind } = await import("./cli-subcommands.ts");
            exitCode = await runCliFind(findArgs, common);
        } else if (first === "effort") {
            const { runCliConfig } = await import("./cli-subcommands.ts");
            exitCode = await runCliConfig("thought_level", positionals[1], common);
        } else if (first === "persona") {
            const { runCliConfig } = await import("./cli-subcommands.ts");
            exitCode = await runCliConfig("persona", positionals[1], common);
        } else if (first === "login") {
            const { runCliLogin } = await import("./cli-daemon-auth.ts");
            exitCode = await runCliLogin(common);
        } else if (first === "logout") {
            const { runCliLogout } = await import("./cli-daemon-auth.ts");
            exitCode = await runCliLogout(common);
        } else if (first === "script") {
            if (!positionals[1]) {
                throw usageError("Missing script path", "plurnk script requires a <file> path.");
            }
            const { runCliScript } = await import("./cli-subcommands.ts");
            exitCode = await runCliScript(positionals[1], common);
        } else {
            const explicitPrompt = parsed.values.prompt;
            if (typeof explicitPrompt === "string") {
                if (positionals.length > 0) {
                    throw usageError(
                        "Conflicting prompt arguments",
                        "-p / --prompt cannot be combined with positional prompt arguments.",
                    );
                }
                if (explicitPrompt.trim().length === 0) {
                    throw usageError(
                        "Missing prompt",
                        "-p / --prompt requires a non-empty prompt.",
                    );
                }
            }
            const argText = typeof explicitPrompt === "string" ? explicitPrompt : positionals.join(" ");
            const stdinText = !process.stdin.isTTY ? (await readStdinAll()).trim() : "";
            const promptText = argText.length > 0 && stdinText.length > 0
                ? `${argText}\n\n${stdinText}`
                : argText.length > 0
                    ? argText
                    : stdinText;

            const isStructuredOutput = common.json || common.outputFormat === "stream-json";
            if (promptText.length === 0) {
                if (common.outputSchema !== undefined) {
                    throw usageError(
                        process.stdin.isTTY && !isStructuredOutput ? "Incompatible flags" : "Missing prompt",
                        process.stdin.isTTY && !isStructuredOutput
                            ? "--output-schema is only supported for one-shot prompts and cannot be used in Term mode."
                            : "--output-schema requires a non-empty one-shot prompt.",
                    );
                }
                if (process.stdin.isTTY && !isStructuredOutput) {
                    const { runTermViewport } = await import("./term-viewport.ts");
                    exitCode = await runTermViewport(common);
                } else {
                    throw usageError(
                        "Missing prompt",
                        common.outputFormat === "stream-json"
                            ? "--output-format stream-json requires a non-empty one-shot prompt."
                            : common.json
                              ? "--json requires a non-empty prompt or subcommand."
                              : "No prompt provided on arguments or standard input. Run `plurnk --help` for usage.",
                    );
                }
            } else {
                const trimmedPrompt = promptText.trimStart();
                if (
                    common.outputSchema !== undefined &&
                    trimmedPrompt.startsWith("!") &&
                    !trimmedPrompt.startsWith("!!")
                ) {
                    throw usageError(
                        "Incompatible flags",
                        "--output-schema cannot be used with `! <command>` shell execution.",
                    );
                }
                const { runCliPrompt } = await import("./cli-runner.ts");
                exitCode = await runCliPrompt(promptText, common);
            }
        }

        if (exitCode !== 0) {
            process.exitCode = exitCode;
        }
    } catch (error) {
        const cliErr = error as {
            readonly problem?: Record<string, unknown>;
            readonly exitCode?: number;
        };
        const message = error instanceof Error ? error.message : String(error);
        const extracted = extractActionProblem(error);
        const problem = cliErr?.problem ?? extracted ?? {
            type: "https://problems.plurnk.xyz/client/error",
            title: "Client error",
            status: 500,
            detail: message,
        };
        if (jsonOutput) {
            process.stdout.write(`${JSON.stringify({ schemaVersion: 6, problem })}\n`);
        } else {
            process.stderr.write(`plurnk: ${formatActionErrorDetail(error)}\n`);
        }
        process.exitCode = typeof cliErr?.exitCode === "number" ? cliErr.exitCode : 1;
    } finally {
        setColorMode(prevColorOverride);
        setThemeMode(prevThemeOverride);
    }
};
