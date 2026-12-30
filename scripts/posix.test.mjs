import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { checkPosix } from "./check-posix.mjs";
import { resolveManualDate } from "./generate-posix.mjs";
import { resolveBuildInfoRecord } from "./write-build-info.mjs";

const root = resolve(import.meta.dirname, "..");
const bash = resolve(root, "dist/posix/completions/plurnk.bash");
const checks = checkPosix();

test("[{§cli-interactive-command-discovery}] the shipped manual has a dated section-one title and zero ANSI escapes", async () => {
    const manual = await readFile(resolve(root, "dist/posix/man/plurnk.1"), "utf8");
    assert.match(manual, /^\.TH PLURNK 1 "\d{4}-\d{2}-\d{2}" "plurnk [^"]+" "User Commands"\n/u);
    assert.doesNotMatch(manual, /\x1b/u, "roff manual must never contain ANSI escape sequences");
    assert.match(manual, /--output-schema <json\|@file>/u);
    assert.match(manual, /-p, --prompt <text>/u);
    assert.match(manual, /--output-format <fmt>/u);
    assert.match(manual, /Inspect:/u);
    assert.match(manual, /Shortcuts:/u);
    const zshComp = await readFile(resolve(root, "dist/posix/completions/_plurnk"), "utf8");
    assert.match(zshComp, /--output-schema/u);
    assert.match(zshComp, /--output-format/u);
    const fishComp = await readFile(resolve(root, "dist/posix/completions/plurnk.fish"), "utf8");
    assert.match(fishComp, /complete -c plurnk -l output-schema/u);
    assert.match(fishComp, /complete -c plurnk -s p -l prompt -r/u);
    assert.match(fishComp, /complete -c plurnk -l output-format -r -f -a "text json stream-json"/u);
});

test("[{§cli-interactive-command-discovery}] generated desktop entry and hicolor icons are packaged cleanly", async () => {
    const desktop = await readFile(resolve(root, "dist/posix/applications/plurnk.desktop"), "utf8");
    assert.match(desktop, /^\[Desktop Entry\]\n/u);
    assert.match(desktop, /^Exec=plurnk web --app$/mu);
    assert.match(desktop, /^Icon=plurnk$/mu);
    assert.match(desktop, /^Terminal=false$/mu);
    assert.match(desktop, /^StartupWMClass=plurnk$/mu);
    assert.match(desktop, /^\[Desktop Action open-browser\]$/mu);
    assert.match(desktop, /^Exec=plurnk web$/mu);

    const svg = await readFile(resolve(root, "dist/posix/icons/hicolor/scalable/apps/plurnk.svg"), "utf8");
    assert.match(svg, /^<svg\b/u);
    const symbolicSvg = await readFile(resolve(root, "dist/posix/icons/hicolor/symbolic/apps/plurnk-symbolic.svg"), "utf8");
    assert.match(symbolicSvg, /^<svg\b[^>]*viewBox="0 0 16 16"/u);
    assert.match(symbolicSvg, /currentColor/u);
    assert.match(symbolicSvg, /#bebebe/u);
    const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    for (const rel of [
        "dist/posix/icons/hicolor/192x192/apps/plurnk.png",
        "dist/posix/icons/hicolor/512x512/apps/plurnk.png",
    ]) {
        const bytes = await readFile(resolve(root, rel));
        assert.deepEqual(bytes.subarray(0, pngSignature.byteLength), pngSignature, `${rel} is valid PNG`);
    }
    const notice = await readFile(resolve(root, "dist/posix/icons/hicolor/NOTO-NOTICE.txt"), "utf8");
    assert.match(notice, /Apache License/u);
    const license = await readFile(resolve(root, "dist/posix/icons/hicolor/APACHE-2.0.txt"), "utf8");
    assert.match(license, /Apache License/u);
});

for (const result of checks) {
    test(`[{§cli-interactive-command-discovery}] generated artifacts pass ${result.command}`, {
        skip: result.missing ? `${result.command} is not installed; npm run test:posix requires every checker` : false,
    }, () => {
        assert.equal(result.status, 0, result.output);
    });
}

test("[{§cli-interactive-command-discovery}] the explicit native check fails if checkers are unavailable", () => {
    const result = spawnSync(process.execPath, [resolve(root, "scripts/check-posix.mjs")], {
        env: { ...process.env, PATH: "" }, encoding: "utf8",
    });
    assert.equal(result.status, 1, result.stderr);
    for (const { command } of checks) assert.ok(result.stdout.includes(`${command}: missing executable`));
});

test("[{§cli-interactive-command-discovery}] bash completion preserves spaces and glob characters in filenames", {
    skip: checks.find(({ command }) => command === "bash").missing ? "bash is not installed" : false,
}, async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "plurnk-completion-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const files = ["alpha beta", "alpha[x]", "alpha*star", "alpha\\slash"];
    await Promise.all(files.map((file) => writeFile(join(directory, file), "")));
    const complete = (words) => {
        const program = [
            'source "$1"',
            "shift",
            'COMP_WORDS=("$@")',
            "COMP_CWORD=$(($# - 1))",
            "_plurnk",
            'if (( ${#COMPREPLY[@]} )); then printf "%s\\0" "${COMPREPLY[@]}"; fi',
        ].join("\n");
        const result = execFileSync("bash", ["--noprofile", "--norc", "-c", program, "completion-test", bash, ...words], { cwd: directory, encoding: "utf8" });
        return result.split("\0").filter(Boolean).sort();
    };
    assert.deepEqual(complete(["plurnk", "script", "alpha"]), [...files].sort());
    assert.deepEqual(complete(["plurnk", "alpha"]), [...files].sort());
    assert.deepEqual(complete(["plurnk", "script", "alpha b"]), ["alpha beta"]);
    assert.deepEqual(complete(["plurnk", "script", "absent"]), []);
    assert.deepEqual(complete(["plurnk", "--work"]), ["--workspace"]);
    assert.deepEqual(complete(["plurnk", "--output-s"]), ["--output-schema"]);
    assert.deepEqual(complete(["plurnk", "mod"]), ["models"]);
    // 2nd-level subcommands and enum flags (#373)
    const daemonSubs = complete(["plurnk", "daemon", ""]);
    for (const expected of ["start", "stop", "restart", "reload", "status", "backup", "config", "host-cache", "usage", "share", "requiem", "migrate", "update"]) {
        assert.ok(daemonSubs.includes(expected), `expected daemon completion ${expected} in ${daemonSubs.join(",")}`);
    }
    for (const phantom of ["logs", "enable", "disable"]) {
        assert.ok(!daemonSubs.includes(phantom), `unexpected phantom daemon completion ${phantom} in ${daemonSubs.join(",")}`);
    }
    const sessionSubs = complete(["plurnk", "session", ""]);
    for (const expected of ["list", "new", "resume", "fork", "archive", "unarchive", "title", "rewind", "loops", "loop", "delete"]) {
        assert.ok(sessionSubs.includes(expected), `expected session completion ${expected} in ${sessionSubs.join(",")}`);
    }
    const workspaceSubs = complete(["plurnk", "workspace", ""]);
    for (const expected of ["list", "create", "archive", "unarchive", "sessions", "delete"]) {
        assert.ok(workspaceSubs.includes(expected), `expected workspace completion ${expected} in ${workspaceSubs.join(",")}`);
    }
    const mcpSubs = complete(["plurnk", "mcp", ""]);
    for (const expected of ["list", "discover", "add", "replace", "enable", "disable", "remove", "secrets", "skills", "oauth"]) {
        assert.ok(mcpSubs.includes(expected), `expected mcp completion ${expected} in ${mcpSubs.join(",")}`);
    }
    assert.deepEqual(complete(["plurnk", "models", "--sort", ""]), ["context-desc", "cost-asc", "cost-desc", "selector"]);
    assert.deepEqual(complete(["plurnk", "--color", ""]), ["always", "auto", "never"]);
    assert.deepEqual(complete(["plurnk", "--theme", ""]), ["auto", "dark", "light"]);
    assert.deepEqual(complete(["plurnk", "--output-format", ""]), ["json", "stream-json", "text"]);
    assert.deepEqual(complete(["plurnk", "share", "--format", ""]), ["atif", "digest", "digest-tar", "sqlite"]);
    assert.deepEqual(complete(["plurnk", "-p", "daemon", "--output-f"]), ["--output-format"]);
});

test("[{§cli-interactive-command-discovery}] SOURCE_DATE_EPOCH and gitless source archives produce deterministic build metadata (#320)", async (t) => {
    const gitless = await mkdtemp(join(tmpdir(), "plurnk-gitless-"));
    t.after(() => rm(gitless, { recursive: true, force: true }));

    assert.equal(resolveManualDate({ cwd: root, env: { SOURCE_DATE_EPOCH: "1796601600" } }), "2026-12-07");
    assert.equal(resolveManualDate({ cwd: gitless, env: {} }), "1970-01-01");
    assert.throws(() => resolveManualDate({ cwd: gitless, env: { SOURCE_DATE_EPOCH: "not-an-epoch" } }), /SOURCE_DATE_EPOCH/u);

    assert.deepEqual(
        resolveBuildInfoRecord({
            root: gitless,
            pkg: { name: "@plurnk/plurnk", version: "12.0.0", gitHead: "2eba494000000000000000000000000000000000" },
            env: {},
        }),
        {
            package: "@plurnk/plurnk",
            version: "12.0.0",
            revision: "2eba494000000000000000000000000000000000",
            dirty: false,
        },
    );
    assert.deepEqual(
        resolveBuildInfoRecord({
            root: gitless,
            pkg: { name: "@plurnk/plurnk", version: "12.0.0" },
            env: { SOURCE_REVISION: "abcdef123456" },
        }),
        {
            package: "@plurnk/plurnk",
            version: "12.0.0",
            revision: "abcdef123456",
            dirty: false,
        },
    );
    assert.deepEqual(
        resolveBuildInfoRecord({
            root: gitless,
            pkg: { name: "@plurnk/plurnk", version: "12.0.0" },
            env: {},
        }),
        {
            package: "@plurnk/plurnk",
            version: "12.0.0",
        },
    );
});
