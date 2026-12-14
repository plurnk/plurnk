// Editor tab-completion provider for Term mode ({§cli-interactive-command-discovery}).

import { readdir } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import type { AutocompleteItem, AutocompleteProvider } from "@earendil-works/pi-tui";
import {
    INTERACTIVE_COMMANDS as CONTRACTS_COMMANDS,
    PLURNK_OPS,
    completeInteractiveCommand,
    longestCommonPrefix as contractsLongestCommonPrefix,
} from "@plurnk/plurnk-contracts";

export const longestCommonPrefix = contractsLongestCommonPrefix;

export interface PathPartial {
    readonly kind: "local" | "reference" | "member" | "target";
    readonly partial: string;
}

const EXPRESSION_TARGET_PARTIAL = /^(?:await\s+)?plurnk\.[A-Za-z0-9_]+\s*\(\s*\{\s*(?:path|from|to|target)\s*:\s*["']([^"'\n]*)$/u;

export const pathPartial = (line: string): PathPartial | null => {
    const verb = line.match(/^\/(?:import|script)\s+(\S*)$/u);
    if (verb) return { kind: "local", partial: verb[1]! };
    const members = line.match(/^\/members\s+(?:discover|add(?:\s+\S+)*)\s+(\S*)$/u);
    if (members) return { kind: "member", partial: members[1]! };
    const envImport = line.match(/^\/env\s+(?:--scope(?:=|\s+)(?:session|workspace)\s+)?import\s+(\S*)$/u);
    if (envImport) return { kind: "local", partial: envImport[1]! };
    const personaSchemaFile = line.match(
        /^\/personas\s+(?:--scope(?:=|\s+)(?:workspace|service)\s+)?(?:add|replace)\s+[\s\S]*--output-schema(?:\s+|=)@(\S*)$/u,
    );
    if (personaSchemaFile) return { kind: "local", partial: personaSchemaFile[1]! };
    if (/^\/(?:approve|accept|reject|cancel|edit|answer)\s+/iu.test(line)) return null;
    const at = line.match(/(?:^|\s)@(\S*)$/u);
    if (at) return { kind: "reference", partial: at[1]! };
    const target = line.slice(line.lastIndexOf("\n") + 1).match(EXPRESSION_TARGET_PARTIAL);
    if (target) return { kind: "target", partial: target[1]! };
    return null;
};

export interface DslOpPartial {
    readonly prefix: string;
    readonly typed: string;
}

export const dslOpPartial = (line: string): DslOpPartial | null => {
    const match = line.match(/^((?:await\s+)?plurnk\.)([A-Za-z]*)$/u);
    return match ? { prefix: match[1]!, typed: match[2]! } : null;
};

export const completeOps = ({ prefix, typed }: DslOpPartial): [string[], string] => {
    const lower = typed.toLowerCase();
    return [
        PLURNK_OPS.map((operation) => operation.toLowerCase())
            .filter((operation) => operation.startsWith(lower))
            .map((operation) => `${prefix}${operation}`),
        `${prefix}${typed}`,
    ];
};

export const completePath = async (partial: string, cwd: string): Promise<[string[], string]> => {
    const slash = partial.lastIndexOf("/");
    const dirPart = slash >= 0 ? partial.slice(0, slash + 1) : "";
    const prefix = slash >= 0 ? partial.slice(slash + 1) : partial;
    const dirAbs = isAbsolute(dirPart || ".") ? (dirPart || "/") : resolve(cwd, dirPart || ".");
    let entries: Array<{ name: string; isDirectory(): boolean }>;
    try {
        entries = await readdir(dirAbs, { withFileTypes: true });
    } catch {
        return [[], partial];
    }
    const hits = entries
        .filter((e) => e.name.startsWith(prefix) && (prefix.startsWith(".") || !e.name.startsWith(".")))
        .map((e) => `${dirPart}${e.name}${e.isDirectory() ? "/" : ""}`)
        .sort();
    return [hits, partial];
};

export const completeAddressPath = async (
    { kind, partial }: PathPartial,
    cwd: string,
    projectRoot: string | null,
): Promise<[string[], string]> => {
    if (kind === "local") return completePath(partial, cwd);
    if (projectRoot === null || projectRoot.length === 0) return [[], partial];
    if (kind === "reference") {
        const candidate = resolve(projectRoot, partial || ".");
        const rel = relative(projectRoot, candidate);
        if (rel.startsWith("..")) return [[], partial];
        return completePath(partial, projectRoot);
    }
    if (kind === "member") return completePath(partial, projectRoot);
    const scheme = partial.startsWith("file:///") ? "file://" : "";
    const path = partial.slice(scheme.length);
    if (/^[a-z][a-z0-9+.-]*:/iu.test(path)) return [[], partial];
    const leading = path.match(/^\/+/u)?.[0] ?? "";
    const [hits] = await completePath(path.slice(leading.length), projectRoot);
    return [hits.map((hit) => `${scheme}${leading}${hit}`), partial];
};

export interface CompletionSuggestion {
    readonly value: string;
    readonly description?: string;
    readonly lcp?: string;
}

const makeSuggestion = (
    value: string,
    description: string | undefined,
    lcp?: string,
): CompletionSuggestion => ({
    value,
    ...(description !== undefined && description.length > 0 ? { description } : {}),
    ...(lcp !== undefined ? { lcp } : {}),
});

interface LcpAutocompleteItem extends AutocompleteItem {
    readonly lcp?: string;
}

export interface AutocompleteQueryOptions {
    readonly signal?: AbortSignal;
    readonly force?: boolean;
}

const namespace = (
    candidates: readonly string[],
    frag: string,
    describe: (value: string) => string | undefined,
    options?: AutocompleteQueryOptions,
): { suggestions: CompletionSuggestion[]; prefix: string } => {
    const hits = candidates.filter((c) => c.startsWith(frag));
    const lcp = longestCommonPrefix(hits);
    const hasStrictLcp = hits.length > 1 && lcp.length > frag.length;
    if (options?.force && hasStrictLcp) {
        return {
            suggestions: [makeSuggestion(lcp, describe(lcp), lcp)],
            prefix: frag,
        };
    }
    return {
        suggestions: hits.map((value, idx) =>
            makeSuggestion(
                value,
                describe(value),
                idx === 0 && hasStrictLcp && value !== lcp ? lcp : undefined,
            ),
        ),
        prefix: frag,
    };
};

export interface CompletionContext {
    readonly cwd: string;
    readonly getProjectRoot: () => string | null;
    readonly getModels?: () => readonly string[];
    readonly getProviderModels?: (provider: string) => Promise<readonly string[]>;
    readonly searchModels?: (query: string) => Promise<readonly string[]>;
    readonly getEfforts?: () => readonly string[];
    readonly getEffortsForModel?: (selector: string) => Promise<readonly string[] | null>;
    readonly getPersonas?: () => readonly string[];
    readonly getFamilyAliases?: (family: string) => readonly string[];
    readonly getSessionNames?: () => readonly string[];
    readonly getWorkspaceNames?: () => readonly string[];
    readonly getPendingGateIds?: () => readonly string[];
    readonly getSkills?: () => readonly { readonly name: string; readonly description: string }[];
    readonly getAvailableCommands?: () => readonly { readonly name: string; readonly description: string }[];
    readonly getPromptSuggestions?: () => readonly string[];
    readonly getCursors?: () => readonly string[];
}

const CONTRACTS_HAS_REWIND = CONTRACTS_COMMANDS.some((c) => c.name === "rewind");
const CONTRACTS_HAS_STORAGE = CONTRACTS_COMMANDS.some((c) => c.name === "storage");
const CONTRACTS_HAS_THEME = CONTRACTS_COMMANDS.some((c) => c.name === "theme");

const REWIND_SUMMARY =
    "Rewind this session to a cursor or log coordinate, stopping later work and reversing file mutations when rooted.";

export const completeInput = async (
    line: string,
    ctx: CompletionContext,
    options?: AutocompleteQueryOptions,
): Promise<{ suggestions: CompletionSuggestion[]; prefix: string }> => {
    if (line === "" && options?.force === true) {
        const promptSuggestions = ctx.getPromptSuggestions?.() ?? [];
        if (promptSuggestions.length > 0) {
            return {
                suggestions: promptSuggestions.map((value) => ({
                    value,
                    description: "suggested prompt",
                })),
                prefix: "",
            };
        }
    }

    const storageSubMatch = /^\/storage\s+(\S*)$/u.exec(line);
    if (!CONTRACTS_HAS_STORAGE && storageSubMatch !== null) {
        const frag = storageSubMatch[1]!.toLowerCase();
        return namespace(
            ["status", "reclaim"],
            frag,
            (v) => (v === "reclaim" ? "reclaim disposable caches and vacuum space" : "inspect storage footprint and quota"),
            options,
        );
    }

    const themeSubMatch = /^\/theme\s+(\S*)$/u.exec(line);
    if (!CONTRACTS_HAS_THEME && themeSubMatch !== null) {
        const frag = themeSubMatch[1]!.toLowerCase();
        return namespace(
            ["auto", "dark", "light"],
            frag,
            (v) =>
                v === "dark"
                    ? "dark-ground accent palette"
                    : v === "light"
                      ? "light-ground accent palette"
                      : "follow terminal light/dark ground",
            options,
        );
    }

    const rewindSubMatch = /^\/rewind\s+(\S*)$/u.exec(line);
    if (rewindSubMatch !== null) {
        const frag = rewindSubMatch[1]!;
        const cursors = ctx.getCursors?.() ?? [];
        return namespace(cursors, frag, () => "session cursor", options);
    }

    if (!CONTRACTS_HAS_REWIND && /^\/rollback(?:\s|$)/u.test(line)) {
        return { suggestions: [], prefix: "" };
    }

    const helpVerbMatch = /^\/help\s+(\w*)$/u.exec(line);
    if ((!CONTRACTS_HAS_THEME || !CONTRACTS_HAS_REWIND) && helpVerbMatch !== null) {
        const frag = helpVerbMatch[1]!;
        const visible = CONTRACTS_COMMANDS.filter(
            (c) => c.clientOnly !== "web" && (CONTRACTS_HAS_REWIND || c.name !== "rollback"),
        );
        const summaryByName = new Map<string, string>();
        for (const c of visible) {
            summaryByName.set(c.name, c.summary);
            if (!CONTRACTS_HAS_REWIND && c.name === "share") {
                summaryByName.set("rewind", REWIND_SUMMARY);
            }
        }
        if (!CONTRACTS_HAS_REWIND && !summaryByName.has("rewind")) {
            summaryByName.set("rewind", REWIND_SUMMARY);
        }
        if (!CONTRACTS_HAS_STORAGE) {
            summaryByName.set("storage", "Inspect storage usage or reclaim unused space.");
        }
        if (!CONTRACTS_HAS_THEME) {
            summaryByName.set("theme", "Inspect or select the terminal color theme.");
        }
        return namespace(
            [...summaryByName.keys()],
            frag,
            (v) => summaryByName.get(v) ?? "command",
            options,
        );
    }

    const implicitListFlagMatch = /^\/(mcp|skills|personas|members|env|schedule)\s+(?:--scope(?:=|\s+)(?:service|session|workspace)\s+)?(?!--scope\b)--(?:query|state|origin|offset|limit)\b[\s\S]*\s+(--[-\w]*)$/u.exec(line);
    const normalizedLine =
        implicitListFlagMatch !== null
            ? `/${implicitListFlagMatch[1]} list ${implicitListFlagMatch[2]}`
            : line;

    const modelMatch = /^\/(model|models|child)\s+(\S*)$/u.exec(line);
    if (modelMatch !== null && !(modelMatch[1] === "models" && modelMatch[2]!.startsWith("-"))) {
        const verb = modelMatch[1]!;
        const frag = modelMatch[2]!;
        const models = ctx.getModels?.() ?? [];
        const baseCandidates =
            verb === "child" ? ["inherit", ...models.filter((m) => m !== "inherit")] : models;
        // Omit redundant "model" descriptions so pi-tui SelectList uses full terminal width
        // instead of truncating long provider/model IDs to its 30-char two-column primary width (#328).
        const describeModel = (value: string): string | undefined =>
            value === "inherit" ? "inherit parent route" : undefined;

        if (frag.length === 0) {
            return namespace(baseCandidates, frag, describeModel, options);
        }

        const slashIdx = frag.indexOf("/");
        const fetched: string[] = [];
        if (ctx.searchModels !== undefined) {
            fetched.push(...(await ctx.searchModels(frag)));
        }
        if (slashIdx > 0 && ctx.getProviderModels !== undefined) {
            const provider = frag.slice(0, slashIdx);
            fetched.push(...(await ctx.getProviderModels(provider)));
        }
        const merged = [...new Set([...baseCandidates, ...fetched])];
        const needle = frag.toLowerCase();
        const prefixHits = merged.filter((c) => c.toLowerCase().startsWith(needle));
        const substringHits = merged.filter(
            (c) => !c.toLowerCase().startsWith(needle) && c.toLowerCase().includes(needle),
        );
        const hits = [...prefixHits, ...substringHits];
        const exactPrefixOnly = hits.length > 0 && hits.every((c) => c.startsWith(frag));
        const lcp = exactPrefixOnly ? longestCommonPrefix(hits) : "";
        const hasStrictLcp = exactPrefixOnly && hits.length > 1 && lcp.length > frag.length;
        if (options?.force && hasStrictLcp) {
            return {
                suggestions: [makeSuggestion(lcp, describeModel(lcp), lcp)],
                prefix: frag,
            };
        }
        return {
            suggestions: hits.map((value, idx) =>
                makeSuggestion(
                    value,
                    describeModel(value),
                    idx === 0 && hasStrictLcp && value !== lcp ? lcp : undefined,
                ),
            ),
            prefix: frag,
        };
    }

    const modelEffortMatch = /^\/model\s+(\S+)\s+(\S*)$/u.exec(line);
    if (modelEffortMatch !== null) {
        const selector = modelEffortMatch[1]!;
        const effortFrag = modelEffortMatch[2]!;
        const modelEfforts = await ctx.getEffortsForModel?.(selector);
        const efforts = modelEfforts ?? ctx.getEfforts?.() ?? [];
        return namespace(efforts, effortFrag, () => "reasoning effort", options);
    }

    const partial = pathPartial(line);
    if (partial !== null) {
        const [values, prefix] = await completeAddressPath(partial, ctx.cwd, ctx.getProjectRoot());
        return namespace(values, prefix, () => undefined, options);
    }

    const personaReplaceSchemaNoneMatch =
        /^\/personas\s+(?:--scope(?:=|\s+)(?:workspace|service)\s+)?replace\s+\S+(?:\s+[\s\S]*)?\s+--output-schema(?:\s+|=)([A-Za-z]*)$/u.exec(
            line,
        );
    if (personaReplaceSchemaNoneMatch !== null) {
        return namespace(
            ["none"],
            personaReplaceSchemaNoneMatch[1]!,
            () => "clear persona output schema",
            options,
        );
    }

    const personaMutateFlagMatch =
        /^\/personas\s+(?:--scope(?:=|\s+)(?:workspace|service)\s+)?(?:add|replace)\s+\S+(?:\s+[\s\S]*)?\s+(--[-\w]*)$/u.exec(
            line,
        );
    if (personaMutateFlagMatch !== null) {
        const personaFlags: ReadonlyArray<{ readonly value: string; readonly description: string }> = [
            { value: "--source", description: "persona file or directory path" },
            { value: "--description", description: "concise persona summary" },
            { value: "--body", description: "inline persona instructions" },
            { value: "--model", description: "default model selector" },
            { value: "--effort", description: "default reasoning effort" },
            { value: "--output-schema", description: "JSON Schema object or @file" },
        ];
        const descByFlag = new Map(personaFlags.map((f) => [f.value, f.description]));
        return namespace(
            personaFlags.map((f) => f.value),
            personaMutateFlagMatch[1]!,
            (v) => descByFlag.get(v),
            options,
        );
    }

    const skillMatch = /(?:^|[\s([{,])\$(\S*)$/u.exec(line);
    if (skillMatch !== null) {
        const skills = ctx.getSkills?.() ?? [];
        if (skills.length > 0) {
            const descBySkill = new Map(skills.map((s) => [s.name, s.description]));
            return namespace(
                skills.map((s) => s.name),
                skillMatch[1]!,
                (value) => descBySkill.get(value) ?? "skill",
                options,
            );
        }
        return { suggestions: [], prefix: line };
    }

    const familyAliases =
        ctx.getFamilyAliases !== undefined
            ? {
                  mcp: ctx.getFamilyAliases("mcp"),
                  skills: ctx.getFamilyAliases("skills"),
                  personas: ctx.getFamilyAliases("personas"),
                  members: ctx.getFamilyAliases("members"),
                  env: ctx.getFamilyAliases("env"),
                  schedule: ctx.getFamilyAliases("schedule"),
              }
            : undefined;
    const rawAdv = (ctx.getAvailableCommands?.() ?? []).map((adv) => ({
        name: adv.name.replace(/^\/+/u, ""),
        description: adv.description,
    }));
    const advertisedCommands = [
        ...(CONTRACTS_HAS_REWIND
            ? []
            : [{ name: "rewind", description: REWIND_SUMMARY }]),
        ...(CONTRACTS_HAS_STORAGE
            ? []
            : [{ name: "storage", description: "Inspect storage usage or reclaim unused space." }]),
        ...(CONTRACTS_HAS_THEME
            ? []
            : [{ name: "theme", description: "Inspect or select the terminal color theme." }]),
        ...rawAdv,
    ];

    const rawContractResult = completeInteractiveCommand(normalizedLine, {
        surface: "term",
        projectRoot: ctx.getProjectRoot(),
        models: ctx.getModels?.() ?? [],
        efforts: ctx.getEfforts?.() ?? [],
        personas: ctx.getPersonas?.() ?? ["none"],
        ...(familyAliases !== undefined ? { familyAliases } : {}),
        sessionNames: ctx.getSessionNames?.() ?? [],
        workspaceNames: ctx.getWorkspaceNames?.() ?? [],
        pendingGateIds: ctx.getPendingGateIds?.() ?? [],
        advertisedCommands,
    });
    const contractResult = CONTRACTS_HAS_REWIND
        ? rawContractResult
        : {
              ...rawContractResult,
              suggestions: rawContractResult.suggestions.filter(
                  (s) => s.value !== "/rollback" && s.value !== "rollback",
              ),
          };

    if (contractResult.suggestions.length === 0) {
        return { suggestions: [], prefix: contractResult.prefix };
    }

    const isRootSlash = /^\/[\w:-]*$/u.test(line);
    if (isRootSlash) {
        return {
            suggestions: contractResult.suggestions.map(({ value, description }) => ({ value, description })),
            prefix: contractResult.prefix,
        };
    }

    const values = contractResult.suggestions.map((s) => s.value);
    const effectiveFrag =
        values[0]?.startsWith("@") && !contractResult.prefix.startsWith("@")
            ? `@${contractResult.prefix}`
            : contractResult.prefix;
    const exactCaseHits = contractResult.suggestions.filter((s) => s.value.startsWith(effectiveFrag));
    if (exactCaseHits.length === 0) {
        return { suggestions: [], prefix: contractResult.prefix };
    }
    const lcp = longestCommonPrefix(exactCaseHits.map((s) => s.value));
    const hasStrictLcp = exactCaseHits.length > 1 && lcp.length > effectiveFrag.length;
    if (options?.force && hasStrictLcp) {
        return {
            suggestions: [{ value: lcp, description: exactCaseHits[0]!.description, lcp }],
            prefix: contractResult.prefix,
        };
    }
    return {
        suggestions: exactCaseHits.map(({ value, description }, idx) => ({
            value,
            description,
            ...(idx === 0 && hasStrictLcp && value !== lcp ? { lcp } : {}),
        })),
        prefix: contractResult.prefix,
    };
};

export const makeAutocompleteProvider = (ctx: CompletionContext): AutocompleteProvider => ({
    triggerCharacters: ["/", "@", "$"],
    getSuggestions: async (lines, cursorLine, cursorCol, options) => {
        const beforeCursor = lines
            .slice(0, cursorLine)
            .concat(lines[cursorLine]?.slice(0, cursorCol) ?? "")
            .join("\n");
        const { suggestions, prefix } = await completeInput(beforeCursor, ctx, options);
        if (suggestions.length === 0) return null;
        return {
            items: suggestions.map(
                ({ value, description, lcp }): LcpAutocompleteItem => ({
                    value,
                    label: value,
                    ...(description !== undefined && description.length > 0 ? { description } : {}),
                    ...(lcp !== undefined ? { lcp } : {}),
                }),
            ),
            prefix,
        };
    },
    applyCompletion: (lines, cursorLine, cursorCol, item, prefix) => {
        const current = lines[cursorLine] ?? "";
        const before = current.slice(0, cursorCol);
        const after = current.slice(cursorCol);
        const replaceFrom = Math.max(0, before.length - prefix.length);
        const lcp = (item as LcpAutocompleteItem).lcp;
        const applied = typeof lcp === "string" && lcp.length > prefix.length ? lcp : item.value;
        const completed = `${before.slice(0, replaceFrom)}${applied}`;
        if (completed.includes("\n")) {
            const parts = completed.split("\n");
            const lastIdx = parts.length - 1;
            const lastPart = parts[lastIdx] ?? "";
            parts[lastIdx] = `${lastPart}${after}`;
            const next = [...lines];
            next.splice(cursorLine, 1, ...parts);
            return { lines: next, cursorLine: cursorLine + lastIdx, cursorCol: lastPart.length };
        }
        const next = [...lines];
        next[cursorLine] = completed + after;
        return { lines: next, cursorLine, cursorCol: completed.length };
    },
});
