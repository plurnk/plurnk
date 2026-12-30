// {§cli-invocation} — the client's half of the cascading-environment law
// (plurnk/plurnk-service#771): its packaged `.env.defaults` is the only home for a client choice,
// and a flag is a knob's spelling for one invocation. This gate reads what Git tracks.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { CLIENT_OPTIONS } from "../src/dispatcher.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OWNED = /^PLURNK_CLIENT_[A-Z0-9_]+$/u;

// Keys the client names and does not own. The daemon's address is shared with it, so the package
// both depend on declares it and the client folds that panel beneath its own: a shared key has a
// shared owner, and nobody holds anybody else's default.
const SHARED = ["PLURNK_HOST", "PLURNK_PORT", "PLURNK_SOCKET", "PLURNK_ACP_URL"];
const FOREIGN = new Map([
    ...SHARED.map((key) => [key, "@plurnk/plurnk-contracts — the daemon's address, folded into the client's floor"]),
    ["PLURNK_SERVICE_FILES_ITEMS", "@plurnk/plurnk-service — workspace config key sent by --files-items"],
    ["PLURNK_SERVICE_GIT_ALLOWED", "@plurnk/plurnk-service — workspace config key sent by --no-git"],
    ["PLURNK_SERVICE_MAX_COMMANDS", "@plurnk/plurnk-service — workspace config key sent by --max-commands and named in usage"],
    ["PLURNK_SERVICE_PROPOSALS", "@plurnk/plurnk-service — proposal policy passed to ephemeral daemon under --yolo (#384)"],
    ["PLURNK_SERVICE_STATE_ROOT", "@plurnk/plurnk-service — daemon state root resolving local workload-signing-key.json (#156)"],
    ["PLURNK_PERSONA", "ambient persona selector shorthand alongside PLURNK_CLIENT_PERSONA (#228)"],
]);

// `PLURNK_*` strings that are not knobs.
const NOT_A_KNOB = new Map([
    ["PLURNK_OPS", "the language's operation alphabet, imported from contracts"],
    ["PLURNK_BUILTIN_TOOLS", "built-in plurnk.* tool alphabet, imported from client-kit (#371)"],
]);

// Options that are not standing choices, each with its reason. Every other option mirrors a knob.
const ARGUMENTS = new Map([
    ["help", "prints usage"],
    ["version", "prints provenance"],
    ["prompt", "an invocation-scoped one-shot prompt text (#384)"],
    ["output-format", "an invocation-scoped one-shot CLI output format selector (#384)"],
    ["env-file", "chooses the environment itself, so it cannot be a knob of it"],
    ["env-file-if-exists", "chooses the environment itself, so it cannot be a knob of it"],
    ["system-prompt", "an invocation-scoped role instruction or @file path (#228)"],
    ["output-schema", "an invocation-scoped one-shot JSON Schema or @file path (#340)"],
    ["loop", "an argument of `log read`"],
    ["turn", "an argument of `log read`"],
    ["since", "an argument of `log read`"],
    ["limit", "an argument of `log read` and `models`"],
    ["offset", "an argument of `models`"],
    ["provider", "an argument of `models`"],
    ["all", "an argument of `models`"],
    ["width", "an argument of `render`"],
    ["delete-files", "an argument of `workspace delete`"],
    ["keep-files", "an argument of `workspace delete`"],
    ["app", "an argument of `web`"],
    ["print-url", "an argument of `web`"],
    ["format", "an argument of `share`"],
    ["days", "an argument of `usage`"],
    ["tz", "an argument of `usage`"],
    ["scope", "an argument of `config` (#347)"],
    ["secret", "an argument of `config set` (#347)"],
    ["channel", "an argument of `read` (#347)"],
    ["pattern", "an argument of `find` (#347)"],
    ["sort", "an argument of `models` (#372)"],
    ["min-cost", "an argument of `models` (#372)"],
    ["max-cost", "an argument of `models` (#372)"],
    ["archived", "an argument of `workspace list` and `session list` (#372)"],
    ["no-project-root", "an argument of `workspace create` (#372)"],
    ["loop-seq", "an argument of `log read` (#372)"],
    ["last-loops", "an argument of `log read` (#372)"],
]);

// Numeric constants whose names confess duration, size, count, or pacing, and why each is mechanism.
const CONFESSING = /(?:^|_)(?:MS|SEC|SECONDS|MINUTES|TIMEOUT|DEADLINE|INTERVAL|TTL|GRACE|DELAY|BACKOFF|RETRY|RETRIES|ATTEMPTS|ROUNDS|LIMIT|MAX|MAXIMUM|MIN|MINIMUM|FLOOR|CEILING|CAP|BYTES|SIZE|LINES|CHARS|CODEPOINTS|POINTS|ITEMS|SAMPLE|SAMPLES|PREVIEW|WIDTH|DEPTH|PASSES|FRACTION|MARGIN|TOKENS|PATHS|CONCURRENCY|WINDOW|PAGE)(?:_|$)/u;
const NUMERIC_CONSTANT = /\b(?:const|static(?:\s+readonly)?)\s+#?([A-Z][A-Z0-9_]*)\s*(?::[^=\n]+)?=\s*-?(?:0x[0-9a-fA-F_]+|\d[\d_]*(?:\.\d+)?)n?(?:\s*\*\s*\d[\d_]*)*\s*;/gu;
const TIMER_LITERAL = /\b(?:setTimeout|setInterval|delay|sleep|AbortSignal\.timeout)\s*\([^()\n]*?\b\d[\d_]+\s*[,)]/gu;
const MECHANISM = new Map([
    ["src/runtime-floor.ts:NODE_MAJOR_FLOOR", "package.json engines.node floor"],
    ["src/cli-connection.ts:DAEMON_POLL_MS", "loopback socket readiness polling cadence under PLURNK_CLIENT_DAEMON_TIMEOUT_MS"],
    ["src/cli-subcommands.ts:COLLECTION_PAGE_SIZE", "shared 10-item collection browsing page size"],
    ["src/acp-client-transport.ts:MAX_INLINE_RESOURCE_BYTES", "256 KiB safety ceiling for inline textual resource_link hydration (#370)"],
    ["src/repl-commands.ts:MAX_STAGED_IMAGES", "ring-buffer capacity for in-memory staged clipboard image attachments (#366)"],
]);

const tracked = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "src"], { cwd: ROOT, encoding: "utf8" })
    .split("\0").filter((name) => /\.ts$/u.test(name) && !/\.test\.ts$/u.test(name));
const stripComments = (text) => text.replace(/\/\*[\s\S]*?\*\//gu, "").replace(/^\s*\/\/.*$/gmu, "").replace(/([^:"'`])\/\/.*$/gmu, "$1");
const sources = tracked.map((name) => ({ name, code: stripComments(readFileSync(join(ROOT, name), "utf8")) }));

const panel = readFileSync(join(ROOT, ".env.defaults"), "utf8");
const live = new Map([...panel.matchAll(/^([A-Z][A-Z0-9_]*)=(.*)$/gmu)].map((match) => [match[1], match[2]]));
const optional = new Set([...panel.matchAll(/^# ([A-Z][A-Z0-9_]*)(?:_<[A-Z0-9_]+>)?=/gmu)].map((match) => match[1]));
const declared = new Set([...live.keys(), ...optional]);

// A key is named wherever shipped source spells it: a read, a usage line, a hint to the operator.
// A hint that advertises a key nobody owns is as much a lie as a read of one.
const read = new Set();
for (const { code } of sources) {
    for (const match of code.matchAll(/\b(PLURNK_[A-Z0-9_]*[A-Z0-9])(?:_<[A-Z0-9_]+>|\b)/gu)) read.add(match[1]);
}

test("[{§cli-invocation}] the client's panel declares only its own prefix: one owner per key", () => {
    const strays = [...declared].filter((key) => !OWNED.test(key));
    assert.deepEqual(strays, [], `declared outside PLURNK_CLIENT_*: ${strays.join(", ")}`);
});

test("[{§cli-invocation}] every key the client names is declared or has a stated owner, and every declaration is read", () => {
    const undeclared = [...read].filter((key) => !declared.has(key) && !FOREIGN.has(key) && !NOT_A_KNOB.has(key)).toSorted();
    assert.deepEqual(undeclared, [], `named by src but declared on no panel the client knows: ${undeclared.join(", ")}`);
    const dead = [...declared].filter((key) => !read.has(key)).toSorted();
    assert.deepEqual(dead, [], `declared but never read: ${dead.join(", ")}`);
    const unread = [...FOREIGN.keys()].filter((key) => !read.has(key));
    assert.deepEqual(unread, [], `listed as a foreign key but no longer named: ${unread.join(", ")}`);
});

test("[{§cli-invocation}] a knob read never carries a value of its own", () => {
    const found = new Map();
    for (const { name, code } of sources) {
        const count = [...code.matchAll(/(?:\.PLURNK_[A-Z0-9_]+|\[\s*["'`]PLURNK_[A-Z0-9_]+["'`]\s*\])\s*(?:\?\?|\|\|)\s*(?:["'`][^"'`]|-?\d|true\b|false\b)/gu)].length;
        if (count > 0) found.set(name, count);
    }
    assert.deepEqual([...found], [], "a default beside a read is a second home for a choice");
});

test("[{§cli-invocation}] a flag is a knob's spelling: every option mirrors one, or says why it is an argument", () => {
    const options = Object.keys(CLIENT_OPTIONS);
    assert.ok(options.length > 20, `declared ${options.length} options`);
    const flagOf = (knob) => knob.replace(/^PLURNK_CLIENT_/u, "").toLowerCase().replaceAll("_", "-");
    const knobFlags = new Map([...declared].filter((key) => OWNED.test(key)).map((knob) => [flagOf(knob), knob]));
    const unexplained = options.filter((option) => !knobFlags.has(option) && !ARGUMENTS.has(option));
    assert.deepEqual(unexplained, [], `options with neither a knob nor a stated reason: ${unexplained.join(", ")}`);
    const flagless = [...knobFlags].filter(([flag]) => !options.includes(flag)).map(([, knob]) => knob);
    assert.deepEqual(flagless, [], `knobs with no flag: ${flagless.join(", ")}`);
    const stale = [...ARGUMENTS.keys()].filter((option) => !options.includes(option));
    assert.deepEqual(stale, [], `listed as an argument but no longer an option: ${stale.join(", ")}`);
    const both = [...ARGUMENTS.keys()].filter((option) => knobFlags.has(option));
    assert.deepEqual(both, [], `an option cannot be both a knob's flag and an argument: ${both.join(", ")}`);
});

test("[{§cli-invocation}] a key shared with the daemon is declared by the package both depend on, and the floor folds it", async () => {
    const { SHARED_DEFAULTS_PATH, parseDefaults } = await import("../src/envdefaults.ts");
    const shared = readFileSync(SHARED_DEFAULTS_PATH, "utf8");
    const declaredThere = new Set([...shared.matchAll(/^(?:# )?([A-Z][A-Z0-9_]*)=/gmu)].map((match) => match[1]));
    assert.deepEqual(SHARED.filter((key) => !declaredThere.has(key)), [], `not declared by @plurnk/plurnk-contracts: ${SHARED_DEFAULTS_PATH}`);
    const floor = parseDefaults(shared);
    for (const key of ["PLURNK_HOST", "PLURNK_PORT"]) assert.ok(floor[key]?.length > 0, `${key} is live on the shared panel, so a client with nothing set still knows where to dial`);
});

test("[{§cli-invocation}] no DEFAULT_* constants, bare timer literals, or unregistered confessing numeric constants in src/", () => {
    const defaultConsts = [];
    const timerLiterals = [];
    const unregistered = [];
    const seenMechanism = new Set();
    for (const { name, code } of sources) {
        for (const match of code.matchAll(/\b(?:const|let)\s+(DEFAULT_[A-Z0-9_]+)\s*(?::[^=\n]+)?=/gu)) {
            defaultConsts.push(`${name}:${match[1]}`);
        }
        for (const match of code.matchAll(TIMER_LITERAL)) {
            timerLiterals.push(`${name}:${match[0].trim()}`);
        }
        for (const match of code.matchAll(NUMERIC_CONSTANT)) {
            const constName = match[1];
            if (!CONFESSING.test(constName)) continue;
            const id = `${name}:${constName}`;
            seenMechanism.add(id);
            if (!MECHANISM.has(id)) unregistered.push(id);
        }
    }
    const staleMechanism = [...MECHANISM.keys()].filter((id) => !seenMechanism.has(id));
    assert.deepEqual(defaultConsts, [], `DEFAULT_* constants in src/: ${defaultConsts.join(", ")}`);
    assert.deepEqual(timerLiterals, [], `bare timer literals in src/: ${timerLiterals.join(", ")}`);
    assert.deepEqual(unregistered, [], `unregistered confessing numeric constants in src/: ${unregistered.join(", ")}`);
    assert.deepEqual(staleMechanism, [], `stale MECHANISM entries: ${staleMechanism.join(", ")}`);
});
