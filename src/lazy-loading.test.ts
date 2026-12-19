// Subprocess module-load matrix proving lazy CLI startup and subsystem isolation
// ({§cli-rendering}, {§cli-invocation}).

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

interface ProbeResult {
    readonly status: number | null;
    readonly stdout: string;
    readonly stderr: string;
    readonly packages: readonly string[];
}

const probeLoadedPackages = (
    script: string,
    options?: {
        readonly args?: readonly string[];
        readonly input?: string;
    },
): ProbeResult => {
    const harness = `
import { registerHooks } from "node:module";
const loadedPackages = new Set();
const extractPkg = (url) => {
    const match = /\\/node_modules\\/((?:@[^/]+\\/[^/]+|[^/]+))\\//u.exec(url);
    if (match?.[1]) loadedPackages.add(match[1]);
};
registerHooks({
    load(url, context, nextLoad) {
        extractPkg(url);
        return nextLoad(url, context);
    },
});
${script}
process.stderr.write("\\n__LOADED_PKGS__:" + JSON.stringify([...loadedPackages].sort()) + "\\n");
`;
    const res = spawnSync(
        process.execPath,
        ["--input-type=module", "-e", harness, "--", ...(options?.args ?? [])],
        {
            cwd: ROOT,
            encoding: "utf8",
            input: options?.input ?? "",
        },
    );
    const marker = "__LOADED_PKGS__:";
    const lines = (res.stderr ?? "").split(/\r?\n/u);
    const markerLine = lines.findLast((line) => line.startsWith(marker));
    assert.ok(
        markerLine !== undefined,
        `probe subprocess failed before reporting packages (status=${String(res.status)}):\n${res.stderr}`,
    );
    const packages = JSON.parse(markerLine.slice(marker.length)) as string[];
    const cleanStderr = lines.filter((line) => !line.startsWith(marker)).join("\n").trim();
    return {
        status: res.status,
        stdout: res.stdout ?? "",
        stderr: cleanStderr,
        packages,
    };
};

test("{§cli-invocation} {§cli-rendering}: --version, --help, render --help, and completion load zero node_modules packages", () => {
    const cases: ReadonlyArray<{
        readonly label: string;
        readonly entrypoint: string;
        readonly argv: readonly string[];
        readonly expectStdout: RegExp;
    }> = [
        {
            label: "dist --version",
            entrypoint: "./dist/dispatcher.js",
            argv: ["--version"],
            expectStdout: /^\d+\.\d+\.\d+/u,
        },
        {
            label: "dist --help",
            entrypoint: "./dist/dispatcher.js",
            argv: ["--help"],
            expectStdout: /^usage: plurnk\b/u,
        },
        {
            label: "dist render --help",
            entrypoint: "./dist/dispatcher.js",
            argv: ["render", "--help"],
            expectStdout: /^usage: plurnk render\b/u,
        },
        {
            label: "dist completion bash",
            entrypoint: "./dist/dispatcher.js",
            argv: ["completion", "bash"],
            expectStdout: /plurnk/u,
        },
        {
            label: "src --version",
            entrypoint: "./src/dispatcher.ts",
            argv: ["--version"],
            expectStdout: /^\d+\.\d+\.\d+/u,
        },
    ];

    for (const c of cases) {
        const res = probeLoadedPackages(
            `const { main } = await import(${JSON.stringify(c.entrypoint)});
             await main(["node", "plurnk", ...process.argv.slice(1)]);`,
            { args: c.argv },
        );
        assert.equal(res.status, 0, `${c.label} exited non-zero: ${res.stderr}`);
        assert.match(res.stdout, c.expectStdout, `${c.label} unexpected stdout`);
        assert.deepEqual(
            res.packages,
            [],
            `${c.label} must load zero node_modules packages, got: ${res.packages.join(", ")}`,
        );
    }
});

test("{§cli-rendering} {§cli-markdown-projection}: plurnk render loads Markdown projection without ACP SDK, contracts, or open", () => {
    const res = probeLoadedPackages(
        `const { main } = await import("./dist/dispatcher.js");
         await main(["node", "plurnk", "render", "--width", "60"]);`,
        { input: "# Heading\n\n- **item** one\n" },
    );
    assert.equal(res.status, 0, `render exited non-zero: ${res.stderr}`);
    assert.match(res.stdout, /Heading/u);
    assert.ok(
        res.packages.includes("@earendil-works/pi-tui"),
        `expected Markdown substrate in render packages: ${res.packages.join(", ")}`,
    );
    for (const forbidden of [
        "@agentclientprotocol/sdk",
        "@plurnk/plurnk-acp",
        "@plurnk/plurnk-client-kit",
        "@plurnk/plurnk-contracts",
        "open",
    ]) {
        assert.ok(
            !res.packages.includes(forbidden),
            `plurnk render must not load ${forbidden} (loaded: ${res.packages.join(", ")})`,
        );
    }
});

test("{§cli-rendering} {§cli-invocation}: cli-runner, repl-session, and non-Term subcommands never load pi-tui, Mermaid, elkjs, string-width, or open", () => {
    const res = probeLoadedPackages(
        `await import("./dist/cli-runner.js");
         await import("./dist/repl-session.js");
         await import("./dist/cli-subcommands.js");
         await import("./dist/cli-web.js");
         await import("./dist/cli-daemon-auth.js");
         await import("./dist/cli-acp.js");
         await import("./dist/cli-share.js");
         const { main } = await import("./dist/dispatcher.js");
         await main(["node", "plurnk", "schedule", "--help"]);
         await main(["node", "plurnk", "mcp", "--help"]);`,
    );
    assert.equal(res.status, 0, `non-Term probe exited non-zero: ${res.stderr}`);
    assert.match(res.stdout, /usage: plurnk schedule\b/u);
    assert.match(res.stdout, /usage: plurnk mcp\b/u);
    for (const forbidden of [
        "@earendil-works/pi-tui",
        "beautiful-mermaid",
        "elkjs",
        "string-width",
        "open",
    ]) {
        assert.ok(
            !res.packages.includes(forbidden),
            `CLI/session/subcommand modules must not load ${forbidden} (loaded: ${res.packages.join(", ")})`,
        );
    }
});
