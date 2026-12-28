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
    parseOutputSchemaInput,
    parseScopesInput,
    parseSwitchValue,
    readVersion,
    runCliCompletion,
    STRING_LONG_FLAGS,
    USAGE,
    usageError,
} from "./cli-options.ts";
import { getThemeOverride, setThemeMode } from "./color.ts";

export {
    assembleCliCommonOptions,
    CLIENT_OPTIONS,
    collectSessionEnv,
    detectInitialJsonMode,
    parseOutputSchemaInput,
    parseScopesInput,
    parseSwitchValue,
    USAGE,
};

const readStdinAll = async (): Promise<string> => {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    }
    return Buffer.concat(chunks).toString("utf8");
};

export const main = async (argv: readonly string[] = process.argv): Promise<void> => {
    const rawArgs = argv.slice(2);
    let jsonOutput = detectInitialJsonMode(rawArgs, process.env.PLURNK_CLIENT_JSON);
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

        let parsed: ReturnType<typeof parseArgs>;
        try {
            parsed = parseArgs({
                args: clientArgs,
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

        if (parsed.values.help === true && familyName === undefined && !daemonPassthrough) {
            if (first === "render") {
                const { RENDER_HELP } = await import("./render-filter.ts");
                process.stdout.write(RENDER_HELP);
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
            const mermaidTimeoutOverride =
                typeof parsed.values["mermaid-timeout-ms"] === "string"
                    ? parsed.values["mermaid-timeout-ms"]
                    : undefined;
            const { runRender } = await import("./render-filter.ts");
            process.exitCode = await runRender(width, mermaidTimeoutOverride);
            return;
        }

        if (first === "completion") {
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
        jsonOutput = first === "acp" ? false : common.json;
        if (common.scopes !== undefined && common.scopes.length > 0) {
            const { assertValidClientScopes } = await import("./cli-connection.ts");
            assertValidClientScopes(common.scopes);
        }

        const isSubcommandInvocation =
            daemonPassthrough ||
            familyName !== undefined ||
            first === "acp" ||
            first === "session" ||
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
        if (common.outputSchema !== undefined && isSubcommandInvocation) {
            const subName = first === "log" ? "log read" : String(first);
            throw usageError(
                "Incompatible flags",
                first === "acp"
                    ? "--output-schema cannot be used with `plurnk acp`; stdout carries ACP JSON-RPC 2.0 frames."
                    : `--output-schema is only supported for one-shot prompts (cannot be used with \`plurnk ${subName}\`).`,
            );
        }

        setThemeMode(common.theme);
        let exitCode = 0;

        if (daemonPassthrough) {
            const { runCliDaemon } = await import("./cli-daemon-auth.ts");
            exitCode = await runCliDaemon(daemonArgs, common);
        } else if (familyName !== undefined) {
            const { runCliFamily } = await import("./cli-subcommands.ts");
            exitCode = await runCliFamily(familyName, familyArgs, common);
        } else if (first === "acp") {
            if (parsed.values.json === true) {
                throw usageError(
                    "Incompatible flags",
                    "--json cannot be used with `plurnk acp`; stdout carries ACP JSON-RPC 2.0 frames.",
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
        } else if (first === "session") {
            const sub = positionals[1] ?? "list";
            const targetId = positionals[2] ?? common.sessionId;
            switch (sub) {
                case "list": {
                    const { runCliListSessions } = await import("./cli-subcommands.ts");
                    exitCode = await runCliListSessions(common);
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
            const { isStage2ConfigInvocationCompat } = await import("./client-kit-bridge.ts");
            if (isStage2ConfigInvocationCompat(stage2Args)) {
                const { runCliStage2Config } = await import("./cli-subcommands.ts");
                exitCode = await runCliStage2Config(stage2Args, common);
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
            const limitNum = typeof parsed.values.limit === "string"
                ? Number.parseInt(parsed.values.limit, 10)
                : undefined;
            const offsetNum = typeof parsed.values.offset === "string"
                ? Number.parseInt(parsed.values.offset, 10)
                : undefined;
            const { runCliModels } = await import("./cli-subcommands.ts");
            exitCode = await runCliModels(
                positionals.slice(1),
                {
                    ...(typeof parsed.values.provider === "string" ? { provider: parsed.values.provider } : {}),
                    ...(parsed.values.all === true ? { all: true } : {}),
                    ...(offsetNum !== undefined && Number.isInteger(offsetNum) ? { offset: offsetNum } : {}),
                    ...(limitNum !== undefined && Number.isInteger(limitNum) ? { limit: limitNum } : {}),
                },
                common,
            );
        } else if (first === "workspace") {
            const deleteFilesFlag = parsed.values["delete-files"] === true;
            const keepFilesFlag = parsed.values["keep-files"] === true;
            if (deleteFilesFlag && keepFilesFlag) {
                throw usageError("Conflicting options", "--delete-files and --keep-files cannot be combined.");
            }
            const deleteFiles = deleteFilesFlag ? true : keepFilesFlag ? false : undefined;
            const { runCliWorkspace } = await import("./cli-subcommands.ts");
            exitCode = await runCliWorkspace(
                positionals[1],
                positionals[2],
                positionals[3],
                common,
                deleteFiles === undefined ? undefined : { deleteFiles },
            );
        } else if (first === "log" && positionals[1] === "read") {
            const loopNum = typeof parsed.values.loop === "string" ? Number.parseInt(parsed.values.loop, 10) : undefined;
            const turnNum = typeof parsed.values.turn === "string" ? Number.parseInt(parsed.values.turn, 10) : undefined;
            const sinceNum = typeof parsed.values.since === "string" ? Number.parseInt(parsed.values.since, 10) : undefined;
            const limitNum = typeof parsed.values.limit === "string" ? Number.parseInt(parsed.values.limit, 10) : undefined;
            const { runCliLogRead } = await import("./cli-subcommands.ts");
            exitCode = await runCliLogRead(
                {
                    ...(loopNum !== undefined && Number.isInteger(loopNum) ? { loopId: loopNum } : {}),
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
            const positionalText = positionals.join(" ");
            const stdinText = !process.stdin.isTTY ? (await readStdinAll()).trim() : "";
            const promptText = positionalText.length > 0 && stdinText.length > 0
                ? `${positionalText}\n\n${stdinText}`
                : positionalText.length > 0
                    ? positionalText
                    : stdinText;

            if (promptText.length === 0) {
                if (common.outputSchema !== undefined) {
                    throw usageError(
                        process.stdin.isTTY && !common.json ? "Incompatible flags" : "Missing prompt",
                        process.stdin.isTTY && !common.json
                            ? "--output-schema is only supported for one-shot prompts and cannot be used in Term mode."
                            : "--output-schema requires a non-empty one-shot prompt.",
                    );
                }
                if (process.stdin.isTTY && !common.json) {
                    const { runTermViewport } = await import("./term-viewport.ts");
                    exitCode = await runTermViewport(common);
                } else {
                    throw usageError(
                        "Missing prompt",
                        common.json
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
        setThemeMode(prevThemeOverride);
    }
};
