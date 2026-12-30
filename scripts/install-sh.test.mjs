// Offline deterministic coverage for POSIX `install.sh` (#255) ({§cli-invocation}, {§cli-conformance}).

import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const INSTALL_SH = resolve(ROOT, "install.sh");
const DEVCONTAINER_DIR = resolve(ROOT, "devcontainer", "plurnk");
const DEVCONTAINER_INSTALL_SH = resolve(DEVCONTAINER_DIR, "install.sh");
const DEVCONTAINER_FEATURE_JSON = resolve(DEVCONTAINER_DIR, "devcontainer-feature.json");

const detectDistPlatform = () => {
    const os = process.platform === "linux" ? "linux" : process.platform === "darwin" ? "darwin" : null;
    const arch = process.arch === "x64" ? "x64" : process.arch === "arm64" ? "arm64" : null;
    assert.ok(os !== null && arch !== null, `unsupported test platform ${process.platform}/${process.arch}`);
    return { os, arch };
};

const buildSyntheticPackageTarball = (workDir) => {
    const pkgDir = join(workDir, "synthetic-plurnk-pkg");
    mkdirSync(join(pkgDir, "bin"), { recursive: true });
    mkdirSync(join(pkgDir, "dist", "posix", "man"), { recursive: true });
    mkdirSync(join(pkgDir, "dist", "posix", "completions"), { recursive: true });
    mkdirSync(join(pkgDir, "dist", "posix", "applications"), { recursive: true });
    mkdirSync(join(pkgDir, "dist", "posix", "icons", "hicolor", "scalable", "apps"), { recursive: true });
    mkdirSync(join(pkgDir, "dist", "posix", "icons", "hicolor", "symbolic", "apps"), { recursive: true });
    mkdirSync(join(pkgDir, "dist", "posix", "icons", "hicolor", "192x192", "apps"), { recursive: true });
    mkdirSync(join(pkgDir, "dist", "posix", "icons", "hicolor", "512x512", "apps"), { recursive: true });
    writeFileSync(join(pkgDir, "dist", "posix", "man", "plurnk.1"), '.TH PLURNK 1 "2026-12-06"\n', "utf8");
    writeFileSync(join(pkgDir, "dist", "posix", "completions", "plurnk.bash"), "# bash\n", "utf8");
    writeFileSync(join(pkgDir, "dist", "posix", "completions", "_plurnk"), "#compdef plurnk\n", "utf8");
    writeFileSync(join(pkgDir, "dist", "posix", "completions", "plurnk.fish"), "# fish\n", "utf8");
    writeFileSync(
        join(pkgDir, "dist", "posix", "applications", "plurnk.desktop"),
        `[Desktop Entry]
Version=1.5
Type=Application
Name=Plurnk
GenericName=Agentic Workspace
Comment=Plurnk agentic operating environment
Exec=plurnk web --app
Icon=plurnk
Terminal=false
Categories=Utility;
StartupNotify=true
StartupWMClass=plurnk
Actions=open-browser;

[Desktop Action open-browser]
Name=Open in Default Browser
Exec=plurnk web
`,
        "utf8",
    );
    writeFileSync(
        join(pkgDir, "dist", "posix", "icons", "hicolor", "scalable", "apps", "plurnk.svg"),
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"></svg>\n',
        "utf8",
    );
    writeFileSync(
        join(pkgDir, "dist", "posix", "icons", "hicolor", "symbolic", "apps", "plurnk-symbolic.svg"),
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="currentColor"></svg>\n',
        "utf8",
    );
    const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    writeFileSync(join(pkgDir, "dist", "posix", "icons", "hicolor", "192x192", "apps", "plurnk.png"), fakePng);
    writeFileSync(join(pkgDir, "dist", "posix", "icons", "hicolor", "512x512", "apps", "plurnk.png"), fakePng);

    // Bundle a synthetic @plurnk/plurnk-service inside node_modules so offline npm install populates it with zero network calls (#320).
    const svcDir = join(pkgDir, "node_modules", "@plurnk", "plurnk-service");
    mkdirSync(join(svcDir, "dist", "man"), { recursive: true });
    mkdirSync(join(svcDir, "dist", "completions"), { recursive: true });
    writeFileSync(
        join(svcDir, "package.json"),
        JSON.stringify(
            {
                name: "@plurnk/plurnk-service",
                version: "12.0.0-test",
                type: "module",
                bin: { "plurnk-service": "dist/service.js" },
            },
            null,
            2,
        ),
        "utf8",
    );
    writeFileSync(
        join(svcDir, "dist", "service.js"),
        `#!/usr/bin/env node
process.stdout.write(JSON.stringify({ serviceNode: process.versions.node, argv: process.argv.slice(2) }) + "\\n");
`,
        "utf8",
    );
    chmodSync(join(svcDir, "dist", "service.js"), 0o755);
    writeFileSync(join(svcDir, "dist", "man", "plurnk-service.1"), '.TH PLURNK-SERVICE 1 "2026-12-07"\n', "utf8");
    writeFileSync(join(svcDir, "dist", "completions", "plurnk-service.bash"), "# service bash\n", "utf8");
    writeFileSync(join(svcDir, "dist", "completions", "_plurnk-service"), "#compdef plurnk-service\n", "utf8");
    writeFileSync(join(svcDir, "dist", "completions", "plurnk-service.fish"), "# service fish\n", "utf8");
    writeFileSync(
        join(svcDir, "plurnk.service"),
        `[Unit]
Description=PLURNK agentic-development daemon

[Service]
Type=simple
ExecStart=/usr/bin/env plurnk-service start
ExecReload=/usr/bin/env plurnk-service reload

[Install]
WantedBy=default.target
`,
        "utf8",
    );
    writeFileSync(
        join(svcDir, "plurnk.socket"),
        `[Unit]
Description=PLURNK agentic-development daemon socket

[Socket]
ListenStream=127.0.0.1:1066
Service=plurnk.service
`,
        "utf8",
    );

    writeFileSync(
        join(pkgDir, "package.json"),
        JSON.stringify(
            {
                name: "@plurnk/plurnk",
                version: "6.0.0-test",
                type: "module",
                bin: { plurnk: "bin/plurnk.js" },
                dependencies: { "@plurnk/plurnk-service": "12.0.0-test" },
                bundleDependencies: ["@plurnk/plurnk-service"],
            },
            null,
            2,
        ),
        "utf8",
    );
    // Entrypoint prints active node version + spawns a child `#!/usr/bin/env node` script to prove PATH inheritance!
    writeFileSync(
        join(pkgDir, "bin", "plurnk.js"),
        `#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "plurnk-child-check-"));
const childScript = join(dir, "child-service.mjs");
writeFileSync(childScript, "#!/usr/bin/env node\\nprocess.stdout.write(process.versions.node);\\n", "utf8");
chmodSync(childScript, 0o755);
const child = spawnSync(childScript, [], { encoding: "utf8" });
rmSync(dir, { recursive: true, force: true });
process.stdout.write(JSON.stringify({
    execNode: process.versions.node,
    childEnvNode: child.stdout,
    argv: process.argv.slice(2),
}) + "\\n");
`,
        "utf8",
    );
    chmodSync(join(pkgDir, "bin", "plurnk.js"), 0o755);
    const tgzName = execFileSync("npm", ["pack", "--quiet"], { cwd: pkgDir, encoding: "utf8" }).trim();
    return join(pkgDir, tgzName);
};

const buildSyntheticNodeArchive = (
    workDir,
    os,
    arch,
    { version = "26.99.0", libcSuffix = "", npmStub = null } = {},
) => {
    const archiveStem = `node-v${version}-${os}-${arch}${libcSuffix}`;
    const stageRoot = join(workDir, `node-dist-stage-${version}${libcSuffix}`);
    const binDir = join(stageRoot, archiveStem, "bin");
    mkdirSync(binDir, { recursive: true });

    const realNode = process.execPath;
    const realNpm = execFileSync("sh", ["-c", "command -v npm"], { encoding: "utf8" }).trim();
    const major = version.split(".")[0];

    // Isolated node wrapper delegates to real Node >= 26 while stamping PLURNK_ISOLATED_MARKER
    writeFileSync(
        join(binDir, "node"),
        `#!/bin/sh
if [ "\${1:-}" = "-p" ]; then
    printf '%s\\n' '${major}'
    exit 0
fi
PLURNK_ISOLATED_MARKER=isolated-${version}${libcSuffix} exec "${realNode}" "$@"
`,
        "utf8",
    );
    chmodSync(join(binDir, "node"), 0o755);

    writeFileSync(
        join(binDir, "npm"),
        npmStub !== null
            ? npmStub
            : `#!/bin/sh
exec "${realNode}" "${realNpm}" "$@"
`,
        "utf8",
    );
    chmodSync(join(binDir, "npm"), 0o755);

    const archiveName = `${archiveStem}.tar.gz`;
    const archivePath = join(workDir, archiveName);
    execFileSync("tar", ["-czf", archivePath, "-C", stageRoot, archiveStem]);
    const sha256 = createHash("sha256").update(readFileSync(archivePath)).digest("hex");
    return { archiveName, archivePath, sha256 };
};

test("{§cli-invocation} {§cli-conformance}: install.sh and devcontainer feature pass POSIX sh -n and shellcheck -s sh (#255, #320)", () => {
    for (const scriptPath of [INSTALL_SH, DEVCONTAINER_INSTALL_SH]) {
        const shRes = spawnSync("sh", ["-n", scriptPath], { encoding: "utf8" });
        assert.equal(shRes.status, 0, `${scriptPath}: ${shRes.stderr}`);

        const scRes = spawnSync("shellcheck", ["-s", "sh", scriptPath], { encoding: "utf8" });
        if (scRes.error?.code !== "ENOENT") {
            assert.equal(scRes.status, 0, `${scriptPath}:\n${scRes.stdout}\n${scRes.stderr}`);
        }
    }

    const pkgJson = JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf8"));
    const featureMeta = JSON.parse(readFileSync(DEVCONTAINER_FEATURE_JSON, "utf8"));
    assert.equal(featureMeta.id, "plurnk");
    assert.equal(
        featureMeta.version,
        pkgJson.version,
        "devcontainer/plurnk/devcontainer-feature.json version must stay in lockstep with package.json",
    );
    assert.equal(featureMeta.options.version.default, "latest");
    const devcontainerInstallSource = readFileSync(DEVCONTAINER_INSTALL_SH, "utf8");
    assert.doesNotMatch(
        devcontainerInstallSource,
        /\/main\/install\.sh/u,
        "devcontainer fallback installer URL must pin an immutable release tag rather than mutable main",
    );
});

test("{§cli-invocation} {§cli-conformance}: install.sh reuses system Node >= 26 without downloading an isolated runtime and registers Freedesktop launcher unless PLURNK_INSTALL_DESKTOP=0 (#255, #298)", () => {
    const tmp = mkdtempSync(join(tmpdir(), "plurnk-install-reuse-"));
    try {
        const tarball = buildSyntheticPackageTarball(tmp);
        const installHome = join(tmp, "share", "plurnk");
        const binDir = join(tmp, "my bin");
        const xdgDataHome = join(tmp, "xdg-data");

        const res = spawnSync("sh", [INSTALL_SH], {
            encoding: "utf8",
            env: {
                ...process.env,
                HOME: tmp,
                XDG_DATA_HOME: xdgDataHome,
                PLURNK_INSTALL_HOME: installHome,
                PLURNK_BIN_DIR: binDir,
                PLURNK_NPM_PACKAGE: tarball,
                // Dead dist URL proves zero network download occurred!
                PLURNK_NODE_DIST_URL: "http://127.0.0.1:9/dist",
            },
        });
        assert.equal(res.status, 0, `stdout: ${res.stdout}\nstderr: ${res.stderr}`);
        assert.equal(existsSync(join(installHome, "node")), false, "must not install isolated node when system node >= 26");

        const wrapper = join(binDir, "plurnk");
        assert.equal(existsSync(wrapper), true);
        const runOut = execFileSync(wrapper, ["--check-arg"], { encoding: "utf8" });
        const parsed = JSON.parse(runOut.trim());
        assert.equal(parsed.execNode, process.versions.node);
        assert.deepEqual(parsed.argv, ["--check-arg"]);

        const serviceWrapper = join(binDir, "plurnk-service");
        assert.equal(existsSync(serviceWrapper), true, "emits plurnk-service wrapper alongside plurnk");
        const svcOut = JSON.parse(execFileSync(serviceWrapper, ["config", "check"], { encoding: "utf8" }).trim());
        assert.equal(svcOut.serviceNode, process.versions.node);
        assert.deepEqual(svcOut.argv, ["config", "check"]);

        assert.equal(existsSync(join(xdgDataHome, "man", "man1", "plurnk.1")), true, "rootless install stages plurnk.1 under XDG_DATA_HOME");
        assert.equal(existsSync(join(xdgDataHome, "man", "man1", "plurnk-service.1")), true, "rootless install stages plurnk-service.1 under XDG_DATA_HOME");
        assert.equal(existsSync(join(xdgDataHome, "bash-completion", "completions", "plurnk")), true, "rootless install stages bash completion");
        assert.equal(existsSync(join(xdgDataHome, "zsh", "site-functions", "_plurnk")), true, "rootless install stages zsh completion");
        assert.equal(existsSync(join(xdgDataHome, "fish", "vendor_completions.d", "plurnk.fish")), true, "rootless install stages fish completion");

        if (process.platform === "linux") {
            const desktopFile = join(xdgDataHome, "applications", "plurnk.desktop");
            assert.equal(existsSync(desktopFile), true, "Linux install writes plurnk.desktop");
            const desktopText = readFileSync(desktopFile, "utf8");
            assert.ok(desktopText.includes(`Exec="${wrapper}" web --app`), desktopText);
            assert.ok(desktopText.includes(`Exec="${wrapper}" web\n`), desktopText);
            assert.equal(existsSync(join(xdgDataHome, "icons", "hicolor", "scalable", "apps", "plurnk.svg")), true);
            assert.equal(existsSync(join(xdgDataHome, "icons", "hicolor", "192x192", "apps", "plurnk.png")), true);
            assert.equal(existsSync(join(xdgDataHome, "icons", "hicolor", "512x512", "apps", "plurnk.png")), true);

            const validateRes = spawnSync("desktop-file-validate", [desktopFile], { encoding: "utf8" });
            if (validateRes.error?.code !== "ENOENT") {
                assert.equal(validateRes.status, 0, `${validateRes.stdout}\n${validateRes.stderr}`);
            }

            // Opt-out via PLURNK_INSTALL_DESKTOP=0 skips .desktop and icon installation.
            const optOutData = join(tmp, "xdg-data-optout");
            const optOutRes = spawnSync("sh", [INSTALL_SH], {
                encoding: "utf8",
                env: {
                    ...process.env,
                    HOME: tmp,
                    XDG_DATA_HOME: optOutData,
                    PLURNK_INSTALL_HOME: join(tmp, "share-optout", "plurnk"),
                    PLURNK_BIN_DIR: join(tmp, "bin-optout"),
                    PLURNK_NPM_PACKAGE: tarball,
                    PLURNK_INSTALL_DESKTOP: "0",
                    PLURNK_NODE_DIST_URL: "http://127.0.0.1:9/dist",
                },
            });
            assert.equal(optOutRes.status, 0, optOutRes.stderr);
            assert.equal(existsSync(join(optOutData, "applications", "plurnk.desktop")), false);
            assert.equal(existsSync(join(optOutData, "icons")), false);
        }

        // --uninstall removes installed app/wrappers/manpages/completions/desktop while preserving user plurnk.db (#373)
        mkdirSync(installHome, { recursive: true });
        const userDb = join(installHome, "plurnk.db");
        writeFileSync(userDb, "SQLite format 3\0keep-me", "utf8");
        const uninstallRes = spawnSync("sh", [INSTALL_SH, "--uninstall"], {
            encoding: "utf8",
            env: {
                ...process.env,
                HOME: tmp,
                XDG_DATA_HOME: xdgDataHome,
                PLURNK_INSTALL_HOME: installHome,
                PLURNK_BIN_DIR: binDir,
            },
        });
        assert.equal(uninstallRes.status, 0, `stdout: ${uninstallRes.stdout}\nstderr: ${uninstallRes.stderr}`);
        assert.equal(existsSync(wrapper), false, "--uninstall removes plurnk wrapper");
        assert.equal(existsSync(serviceWrapper), false, "--uninstall removes plurnk-service wrapper");
        assert.equal(existsSync(join(installHome, "app")), false, "--uninstall removes app tree");
        assert.equal(existsSync(join(xdgDataHome, "man", "man1", "plurnk.1")), false, "--uninstall removes manpage");
        assert.equal(existsSync(join(xdgDataHome, "bash-completion", "completions", "plurnk")), false, "--uninstall removes bash completion");
        if (process.platform === "linux") {
            assert.equal(existsSync(join(xdgDataHome, "applications", "plurnk.desktop")), false, "--uninstall removes desktop entry");
        }
        assert.equal(existsSync(userDb), true, "--uninstall MUST NEVER delete operator plurnk.db");
    } finally {
        rmSync(tmp, { recursive: true, force: true });
    }
});

test("{§cli-invocation} {§cli-conformance}: install.sh falls back to SHA-256-verified isolated Node 26 when system node < 26, propagates Node 26 PATH to child processes, and aborts before extraction on SHA-256 mismatch (#255)", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "plurnk-install-isolated-"));
    const { os, arch } = detectDistPlatform();
    const tarball = buildSyntheticPackageTarball(tmp);
    const { archiveName, archivePath, sha256 } = buildSyntheticNodeArchive(tmp, os, arch);
    const archiveBytes = readFileSync(archivePath);

    // Fake older system `node` (v22.14.0) prepended on PATH
    const oldBinDir = join(tmp, "old-system-node");
    mkdirSync(oldBinDir, { recursive: true });
    writeFileSync(
        join(oldBinDir, "node"),
        `#!/bin/sh
if [ "\${1:-}" = "-p" ]; then
    printf '22\\n'
    exit 0
fi
printf 'OLD_NODE_22'
exit 0
`,
        "utf8",
    );
    chmodSync(join(oldBinDir, "node"), 0o755);

    let serveTamperedSha = false;
    const server = http.createServer((req, res) => {
        if (req.url === "/SHASUMS256.txt") {
            const advertisedSha = serveTamperedSha ? "0".repeat(64) : sha256;
            res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
            res.end(`${advertisedSha}  ${archiveName}\n`);
            return;
        }
        if (req.url === `/${archiveName}`) {
            res.writeHead(200, { "content-type": "application/gzip" });
            res.end(archiveBytes);
            return;
        }
        res.writeHead(404).end();
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");

    const runInstallAsync = (env) =>
        new Promise((resolveRun, rejectRun) => {
            const child = spawn("sh", [INSTALL_SH], { env, stdio: ["ignore", "pipe", "pipe"] });
            let stdout = "";
            let stderr = "";
            child.stdout.setEncoding("utf8");
            child.stderr.setEncoding("utf8");
            child.stdout.on("data", (chunk) => {
                stdout += chunk;
            });
            child.stderr.on("data", (chunk) => {
                stderr += chunk;
            });
            child.on("error", rejectRun);
            child.on("close", (status) => resolveRun({ status, stdout, stderr }));
        });

    try {
        const distUrl = `http://127.0.0.1:${String(addr.port)}`;

        // 1. Negative test: tampered SHA-256 must fail non-zero BEFORE extracting anything into $PLURNK_INSTALL_HOME/node!
        serveTamperedSha = true;
        const badHome = join(tmp, "bad-home");
        const badBin = join(tmp, "bad-bin");
        const badRes = await runInstallAsync({
            ...process.env,
            HOME: tmp,
            XDG_DATA_HOME: join(tmp, "bad-xdg"),
            PATH: `${oldBinDir}:${process.env.PATH ?? ""}`,
            PLURNK_INSTALL_HOME: badHome,
            PLURNK_BIN_DIR: badBin,
            PLURNK_NODE_DIST_URL: distUrl,
            PLURNK_NPM_PACKAGE: tarball,
        });
        assert.notEqual(badRes.status, 0, "tampered checksum must abort with non-zero exit code");
        assert.match(badRes.stderr, /SHA-256 verification failed/u);
        assert.equal(existsSync(join(badHome, "node")), false, "tampered archive must never be extracted");
        assert.equal(existsSync(join(badBin, "plurnk")), false, "launcher must not be created on checksum failure");

        // 2. Positive test: valid SHA-256 extracts isolated Node 26 and child processes inherit isolated Node 26 over old-system-node!
        serveTamperedSha = false;
        const goodHome = join(tmp, "good-home with spaces");
        const goodBin = join(tmp, "good-bin");
        const goodRes = await runInstallAsync({
            ...process.env,
            HOME: tmp,
            XDG_DATA_HOME: join(tmp, "good-xdg"),
            PATH: `${oldBinDir}:${process.env.PATH ?? ""}`,
            PLURNK_INSTALL_HOME: goodHome,
            PLURNK_BIN_DIR: goodBin,
            PLURNK_NODE_DIST_URL: distUrl,
            PLURNK_NPM_PACKAGE: tarball,
        });
        assert.equal(goodRes.status, 0, `stdout: ${goodRes.stdout}\nstderr: ${goodRes.stderr}`);
        assert.equal(existsSync(join(goodHome, "node", "bin", "node")), true);

        // Run wrapper with old-system-node FIRST on PATH: child `#!/usr/bin/env node` MUST still resolve to Node 26, NOT OLD_NODE_22!
        const wrapper = join(goodBin, "plurnk");
        const runOut = execFileSync(wrapper, ["hello"], {
            encoding: "utf8",
            env: {
                ...process.env,
                PATH: `${oldBinDir}:${process.env.PATH ?? ""}`,
            },
        });
        const parsed = JSON.parse(runOut.trim());
        assert.equal(parsed.execNode, process.versions.node);
        assert.equal(parsed.childEnvNode, process.versions.node, "child plurnk-service must inherit isolated Node 26 via PATH");
        assert.deepEqual(parsed.argv, ["hello"]);
    } finally {
        server.closeAllConnections();
        await new Promise((r) => server.close(() => r()));
        rmSync(tmp, { recursive: true, force: true });
    }
});

test("{§cli-invocation} {§cli-conformance}: install.sh rejects native Windows shells before creating directories even with Node >= 26 on PATH and emits macOS ~/.zprofile PATH hint (#302)", () => {
    const tmp = mkdtempSync(join(tmpdir(), "plurnk-install-os-"));
    try {
        const stubBin = join(tmp, "stub-uname");
        mkdirSync(stubBin, { recursive: true });
        const writeUnameStub = (unameS) => {
            writeFileSync(
                join(stubBin, "uname"),
                `#!/bin/sh
if [ "\${1:-}" = "-s" ]; then
    printf '%s\\n' '${unameS}'
    exit 0
fi
exec /usr/bin/uname "$@"
`,
                "utf8",
            );
            chmodSync(join(stubBin, "uname"), 0o755);
        };

        for (const winShell of ["MINGW64_NT-10.0-22631", "MSYS_NT-10.0-19045", "CYGWIN_NT-10.0", "Windows_NT"]) {
            writeUnameStub(winShell);
            const winHome = join(tmp, `win-home-${winShell}`);
            const winBin = join(tmp, `win-bin-${winShell}`);
            const res = spawnSync("sh", [INSTALL_SH], {
                encoding: "utf8",
                env: {
                    ...process.env,
                    PATH: `${stubBin}:${process.env.PATH ?? ""}`,
                    PLURNK_INSTALL_HOME: winHome,
                    PLURNK_BIN_DIR: winBin,
                    PLURNK_NPM_PACKAGE: join(tmp, "never-fetched.tgz"),
                },
            });
            assert.notEqual(res.status, 0, `${winShell} must fail closed`);
            assert.match(res.stderr, /WSL2/u, `${winShell} stderr must direct user to WSL2: ${res.stderr}`);
            assert.equal(existsSync(winHome), false, `${winShell} must not create PLURNK_INSTALL_HOME`);
            assert.equal(existsSync(winBin), false, `${winShell} must not create PLURNK_BIN_DIR`);
        }

        const tarball = buildSyntheticPackageTarball(tmp);
        writeUnameStub("Darwin");
        const darwinHome = join(tmp, "darwin-share", "plurnk");
        const darwinBin = join(tmp, "darwin-bin");
        const darwinXdg = join(tmp, "darwin-xdg");
        const darwinRes = spawnSync("sh", [INSTALL_SH], {
            encoding: "utf8",
            env: {
                ...process.env,
                HOME: tmp,
                XDG_DATA_HOME: darwinXdg,
                PATH: `${stubBin}:${process.env.PATH ?? ""}`,
                PLURNK_INSTALL_HOME: darwinHome,
                PLURNK_BIN_DIR: darwinBin,
                PLURNK_NPM_PACKAGE: tarball,
                PLURNK_NODE_DIST_URL: "http://127.0.0.1:9/dist",
            },
        });
        assert.equal(darwinRes.status, 0, `stdout: ${darwinRes.stdout}\nstderr: ${darwinRes.stderr}`);
        assert.match(darwinRes.stdout, /~\/\.zprofile/u);
        assert.equal(existsSync(join(darwinXdg, "applications", "plurnk.desktop")), false, "Darwin skips Freedesktop .desktop file");

        // Offline DESTDIR + PREFIX=/usr Linux distro staging (#315)
        writeUnameStub("Linux");
        const stageRoot = join(tmp, "pkgdir-stage");
        const stageRes = spawnSync("sh", [INSTALL_SH], {
            encoding: "utf8",
            env: {
                ...process.env,
                HOME: tmp,
                PATH: `${stubBin}:${process.env.PATH ?? ""}`,
                DESTDIR: stageRoot,
                PREFIX: "/usr",
                PLURNK_NPM_PACKAGE: tarball,
                PLURNK_NODE_DIST_URL: "http://127.0.0.1:9/dist",
            },
        });
        assert.equal(stageRes.status, 0, `stdout: ${stageRes.stdout}\nstderr: ${stageRes.stderr}`);
        const stagedWrapper = readFileSync(join(stageRoot, "usr", "bin", "plurnk"), "utf8");
        assert.equal(stagedWrapper.includes(stageRoot), false, "staged /usr/bin/plurnk must never embed DESTDIR");
        assert.match(stagedWrapper, /'\/usr\/lib\/plurnk\/app\/node_modules\/@plurnk\/plurnk\/bin\/plurnk\.js'/u);
        const stagedDesktop = readFileSync(join(stageRoot, "usr", "share", "applications", "plurnk.desktop"), "utf8");
        assert.equal(stagedDesktop.includes(stageRoot), false, "staged plurnk.desktop must never embed DESTDIR");
        assert.match(stagedDesktop, /^Exec=\/usr\/bin\/plurnk web --app$/mu);
        assert.match(stagedDesktop, /^StartupWMClass=plurnk$/mu);
        assert.equal(existsSync(join(stageRoot, "usr", "share", "man", "man1", "plurnk.1")), true);
        assert.equal(existsSync(join(stageRoot, "usr", "share", "bash-completion", "completions", "plurnk")), true);
        assert.equal(existsSync(join(stageRoot, "usr", "share", "zsh", "site-functions", "_plurnk")), true);
        assert.equal(existsSync(join(stageRoot, "usr", "share", "fish", "vendor_completions.d", "plurnk.fish")), true);
        assert.equal(existsSync(join(stageRoot, "usr", "share", "icons", "hicolor", "symbolic", "apps", "plurnk-symbolic.svg")), true);

        // plurnk-service binary, manpage, completions, and systemd user units (#320)
        const stagedServiceWrapper = readFileSync(join(stageRoot, "usr", "bin", "plurnk-service"), "utf8");
        assert.equal(stagedServiceWrapper.includes(stageRoot), false, "staged /usr/bin/plurnk-service must never embed DESTDIR");
        assert.match(stagedServiceWrapper, /@plurnk\/plurnk-service\/dist\/service\.js'/u);
        assert.equal(existsSync(join(stageRoot, "usr", "share", "man", "man1", "plurnk-service.1")), true);
        assert.equal(existsSync(join(stageRoot, "usr", "share", "bash-completion", "completions", "plurnk-service")), true);
        assert.equal(existsSync(join(stageRoot, "usr", "share", "zsh", "site-functions", "_plurnk-service")), true);
        assert.equal(existsSync(join(stageRoot, "usr", "share", "fish", "vendor_completions.d", "plurnk-service.fish")), true);
        const stagedUnit = readFileSync(join(stageRoot, "usr", "lib", "systemd", "user", "plurnk.service"), "utf8");
        assert.equal(stagedUnit.includes(stageRoot), false, "staged plurnk.service must never embed DESTDIR");
        assert.match(stagedUnit, /^ExecStart=\/usr\/bin\/plurnk-service start$/mu);
        assert.match(stagedUnit, /^ExecReload=\/usr\/bin\/plurnk-service reload$/mu);
        assert.equal(existsSync(join(stageRoot, "usr", "lib", "systemd", "user", "plurnk.socket")), true);

        // Devcontainer feature stages under /usr/local with desktop and systemd units disabled (#320)
        const devcontainerStage = join(tmp, "devcontainer-stage");
        const devcontainerRes = spawnSync("sh", [DEVCONTAINER_INSTALL_SH], {
            encoding: "utf8",
            env: {
                ...process.env,
                HOME: tmp,
                PATH: `${stubBin}:${process.env.PATH ?? ""}`,
                DESTDIR: devcontainerStage,
                PLURNK_NPM_PACKAGE: tarball,
                PLURNK_NODE_DIST_URL: "http://127.0.0.1:9/dist",
            },
        });
        assert.equal(devcontainerRes.status, 0, `stdout: ${devcontainerRes.stdout}\nstderr: ${devcontainerRes.stderr}`);
        assert.equal(existsSync(join(devcontainerStage, "usr", "local", "bin", "plurnk")), true);
        assert.equal(existsSync(join(devcontainerStage, "usr", "local", "bin", "plurnk-service")), true);
        assert.equal(existsSync(join(devcontainerStage, "usr", "local", "share", "applications")), false);
        assert.equal(existsSync(join(devcontainerStage, "usr", "local", "lib", "systemd")), false);

        // Standalone unpacked OCI devcontainer feature (without ../../install.sh) resolves immutable release-tag URL (#384)
        const standaloneFeatureDir = join(tmp, "standalone-feature", "nested", "dir");
        mkdirSync(standaloneFeatureDir, { recursive: true });
        writeFileSync(join(standaloneFeatureDir, "devcontainer-feature.json"), readFileSync(DEVCONTAINER_FEATURE_JSON, "utf8"), "utf8");
        writeFileSync(join(standaloneFeatureDir, "install.sh"), readFileSync(DEVCONTAINER_INSTALL_SH, "utf8"), { encoding: "utf8", mode: 0o755 });
        const curlLog = join(tmp, "devcontainer-curl.log");
        const stubCurlDir = join(tmp, "stub-curl");
        mkdirSync(stubCurlDir, { recursive: true });
        writeFileSync(
            join(stubCurlDir, "curl"),
            `#!/bin/sh
url=""
out=""
while [ "$#" -gt 0 ]; do
    case "$1" in
        -o) out="$2"; shift 2 ;;
        -*) shift ;;
        *) url="$1"; shift ;;
    esac
done
printf '%s\\n' "$url" >> "${curlLog}"
cat >"$out" <<'EOF'
#!/bin/sh
exit 0
EOF
`,
            { encoding: "utf8", mode: 0o755 },
        );
        const pkgVersion = JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf8")).version;
        for (const [verEnv, expectedTag] of [
            ["latest", `v${pkgVersion}`],
            ["14.5.0", "v14.5.0"],
            ["v14.5.0", "v14.5.0"],
        ]) {
            const fbRes = spawnSync("sh", [join(standaloneFeatureDir, "install.sh")], {
                encoding: "utf8",
                env: {
                    ...process.env,
                    VERSION: verEnv,
                    PATH: `${stubCurlDir}:${stubBin}:${process.env.PATH ?? ""}`,
                },
            });
            assert.equal(fbRes.status, 0, `VERSION=${verEnv}: ${fbRes.stderr}`);
            const fetchedUrl = readFileSync(curlLog, "utf8").trim().split("\n").at(-1);
            assert.equal(
                fetchedUrl,
                `https://raw.githubusercontent.com/plurnk/plurnk/${expectedTag}/install.sh`,
            );
        }
    } finally {
        rmSync(tmp, { recursive: true, force: true });
    }
});

test("{§cli-invocation} {§cli-conformance}: install.sh enforces --version / PLURNK_VERSION, --node-version / PLURNK_NODE_SHA256 isolated verification, and Alpine/musl Linux archive selection (#376)", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "plurnk-install-pin-musl-"));
    const { os, arch } = detectDistPlatform();
    const tarball = buildSyntheticPackageTarball(tmp);
    const realNode = process.execPath;
    const realNpm = execFileSync("sh", ["-c", "command -v npm"], { encoding: "utf8" }).trim();
    const npmArgsLog = join(tmp, "npm-install-args.log");

    // Stub npm that records the requested package spec and installs the local synthetic tarball offline
    const npmStubScript = `#!/bin/sh
last=""
for arg in "$@"; do
    last="$arg"
done
printf '%s\\n' "$last" >> "${npmArgsLog}"
prefix=""
prev=""
for arg in "$@"; do
    if [ "$prev" = "--prefix" ]; then
        prefix="$arg"
    fi
    prev="$arg"
done
exec "${realNode}" "${realNpm}" install --prefix "$prefix" --no-fund --no-audit --ignore-scripts "${tarball}"
`;
    const stubNpmDir = join(tmp, "stub-npm-bin");
    mkdirSync(stubNpmDir, { recursive: true });
    writeFileSync(join(stubNpmDir, "npm"), npmStubScript, "utf8");
    chmodSync(join(stubNpmDir, "npm"), 0o755);

    // 1. --help prints pinning options and environment variables
    const helpRes = spawnSync("sh", [INSTALL_SH, "--help"], { encoding: "utf8" });
    assert.equal(helpRes.status, 0);
    assert.match(helpRes.stdout, /--version <X\.Y\.Z>/u);
    assert.match(helpRes.stdout, /--sha256 <64-hex>/u);
    assert.match(helpRes.stdout, /--node-version <26\.Y\.Z>/u);
    assert.match(helpRes.stdout, /PLURNK_VERSION/u);
    assert.match(helpRes.stdout, /PLURNK_SHA256/u);
    assert.match(helpRes.stdout, /PLURNK_NODE_VERSION/u);
    assert.match(helpRes.stdout, /PLURNK_NODE_SHA256/u);

    // 2. Malformed flags and env vars fail closed with exit 64 before creating directories
    const badCases = [
        { args: ["--version"], env: {}, label: "missing --version arg" },
        { args: ["--version", ""], env: {}, label: "empty --version" },
        { args: ["--version=latest"], env: {}, label: "dist-tag latest" },
        { args: ["--version", "^14.5.0"], env: {}, label: "semver caret range" },
        { args: ["--version", "14.5"], env: {}, label: "2-part version" },
        { args: ["--version", "14.5.0;echo"], env: {}, label: "shell metacharacter" },
        { args: [], env: { PLURNK_VERSION: ">=14.0.0" }, label: "PLURNK_VERSION range" },
        { args: ["--sha256"], env: {}, label: "missing --sha256 arg" },
        { args: ["--sha256", ""], env: {}, label: "empty --sha256" },
        { args: ["--sha256=deadbeef"], env: {}, label: "short --sha256" },
        { args: [], env: { PLURNK_SHA256: `${"z".repeat(64)}` }, label: "non-hex PLURNK_SHA256" },
        {
            args: ["--sha256", "a".repeat(64)],
            env: { PLURNK_NPM_PACKAGE: "@plurnk/plurnk@latest" },
            label: "--sha256 with unpinned dist-tag PLURNK_NPM_PACKAGE",
        },
        { args: ["--node-version"], env: {}, label: "missing --node-version arg" },
        { args: ["--node-version="], env: {}, label: "empty --node-version=" },
        { args: ["--node-version", "25.9.9"], env: {}, label: "Node major < 26" },
        { args: ["--node-version=v22.14.0"], env: {}, label: "Node v22 < 26" },
        { args: [], env: { PLURNK_NODE_VERSION: "24.0.0" }, label: "PLURNK_NODE_VERSION < 26" },
        { args: [], env: { PLURNK_NODE_VERSION: "26.1.0-rc.1" }, label: "prerelease node version" },
        { args: [], env: { PLURNK_NODE_SHA256: "abc123" }, label: "short sha256" },
        { args: [], env: { PLURNK_NODE_SHA256: `${"g".repeat(64)}` }, label: "non-hex sha256" },
        { args: [], env: { PLURNK_INSTALL_LIBC: "uclibc" }, label: "invalid PLURNK_INSTALL_LIBC" },
        { args: ["--bogus"], env: {}, label: "unknown CLI option" },
    ];
    for (const [idx, c] of badCases.entries()) {
        const failHome = join(tmp, `fail-home-${String(idx)}`);
        const failBin = join(tmp, `fail-bin-${String(idx)}`);
        const res = spawnSync("sh", [INSTALL_SH, ...c.args], {
            encoding: "utf8",
            env: {
                ...process.env,
                PLURNK_INSTALL_HOME: failHome,
                PLURNK_BIN_DIR: failBin,
                ...c.env,
            },
        });
        assert.equal(res.status, 64, `${c.label}: expected exit 64, got ${String(res.status)} (${res.stderr})`);
        assert.equal(existsSync(failHome), false, `${c.label}: must not create install home`);
        assert.equal(existsSync(failBin), false, `${c.label}: must not create bin dir`);
    }

    // 3 & 4. Local mock server for Node.js SHASUMS256.txt + archives AND @plurnk/plurnk release SHA256SUMS + tarballs
    const tarballBytes = readFileSync(tarball);
    const tarballSha256 = createHash("sha256").update(tarballBytes).digest("hex");
    const glibc26 = buildSyntheticNodeArchive(tmp, os, arch, { version: "26.4.2", npmStub: npmStubScript });
    const glibcOther = buildSyntheticNodeArchive(tmp, os, arch, { version: "26.99.0", npmStub: npmStubScript });
    const muslLinux = buildSyntheticNodeArchive(tmp, "linux", arch, {
        version: "26.4.2",
        libcSuffix: "-musl",
        npmStub: npmStubScript,
    });

    const archivesByName = new Map([
        [glibc26.archiveName, readFileSync(glibc26.archivePath)],
        [glibcOther.archiveName, readFileSync(glibcOther.archivePath)],
        [muslLinux.archiveName, readFileSync(muslLinux.archivePath)],
    ]);
    let tamperArchiveBytes = false;
    let tamperPkgBytes = false;
    const requestedPaths = [];
    const server = http.createServer((req, res) => {
        requestedPaths.push(req.url ?? "");
        const url = req.url ?? "";
        if (url === "/v26.4.2/SHASUMS256.txt" || url === "/SHASUMS256.txt") {
            res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
            res.end(
                [
                    `${glibcOther.sha256}  ${glibcOther.archiveName}`,
                    `${glibc26.sha256}  ${glibc26.archiveName}`,
                    `${muslLinux.sha256}  ${muslLinux.archiveName}`,
                ].join("\n") + "\n",
            );
            return;
        }
        const releaseMatch = /^\/releases\/v([^/]+)\/SHA256SUMS$/u.exec(url);
        if (releaseMatch !== null) {
            const ver = releaseMatch[1];
            res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
            res.end(`${tarballSha256}  plurnk-plurnk-${ver}.tgz\n`);
            return;
        }
        const pkgMatch = /^\/registry\/@plurnk\/plurnk\/-\/plurnk-([^/]+)\.tgz$/u.exec(url);
        if (pkgMatch !== null) {
            res.writeHead(200, { "content-type": "application/gzip" });
            res.end(tamperPkgBytes ? Buffer.from("tampered-package-tarball") : tarballBytes);
            return;
        }
        const baseName = url.split("/").pop() ?? "";
        const bytes = archivesByName.get(baseName);
        if (bytes !== undefined) {
            res.writeHead(200, { "content-type": "application/gzip" });
            res.end(tamperArchiveBytes ? Buffer.from("corrupted-bytes") : bytes);
            return;
        }
        res.writeHead(404).end();
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");

    const runInstallAsync = (args, env, scriptPath = INSTALL_SH) =>
        new Promise((resolveRun, rejectRun) => {
            const child = spawn("sh", [scriptPath, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
            let stdout = "";
            let stderr = "";
            child.stdout.setEncoding("utf8");
            child.stderr.setEncoding("utf8");
            child.stdout.on("data", (chunk) => {
                stdout += chunk;
            });
            child.stderr.on("data", (chunk) => {
                stderr += chunk;
            });
            child.on("error", rejectRun);
            child.on("close", (status) => resolveRun({ status, stdout, stderr }));
        });

    try {
        const hostBase = `http://127.0.0.1:${String(addr.port)}`;
        const distBase = `${hostBase}/v26.4.2`;
        const releaseBase = `${hostBase}/releases`;
        const registryBase = `${hostBase}/registry`;

        // 3. Valid --version / PLURNK_VERSION downloads and SHA-256-verifies plurnk-plurnk-<version>.tgz (CLI flag overrides env, leading v stripped)
        const pinVerRes1 = await runInstallAsync(["--version", "v14.5.0"], {
            ...process.env,
            HOME: tmp,
            XDG_DATA_HOME: join(tmp, "xdg-pin1"),
            PATH: `${stubNpmDir}:${process.env.PATH ?? ""}`,
            PLURNK_VERSION: "14.1.0",
            PLURNK_RELEASE_BASE_URL: releaseBase,
            PLURNK_REGISTRY_URL: registryBase,
            PLURNK_INSTALL_HOME: join(tmp, "home-pin1"),
            PLURNK_BIN_DIR: join(tmp, "bin-pin1"),
            PLURNK_INSTALL_DESKTOP: "0",
            PLURNK_NODE_DIST_URL: "http://127.0.0.1:9/dist",
        });
        assert.equal(pinVerRes1.status, 0, pinVerRes1.stderr);

        const pinVerRes2 = await runInstallAsync([], {
            ...process.env,
            HOME: tmp,
            XDG_DATA_HOME: join(tmp, "xdg-pin2"),
            PATH: `${stubNpmDir}:${process.env.PATH ?? ""}`,
            PLURNK_VERSION: "v14.6.0-rc.2",
            PLURNK_RELEASE_BASE_URL: releaseBase,
            PLURNK_REGISTRY_URL: registryBase,
            PLURNK_INSTALL_HOME: join(tmp, "home-pin2"),
            PLURNK_BIN_DIR: join(tmp, "bin-pin2"),
            PLURNK_INSTALL_DESKTOP: "0",
            PLURNK_NODE_DIST_URL: "http://127.0.0.1:9/dist",
        });
        assert.equal(pinVerRes2.status, 0, pinVerRes2.stderr);
        const loggedSpecs = readFileSync(npmArgsLog, "utf8").trim().split("\n").map((p) => basename(p));
        assert.deepEqual(loggedSpecs, ["plurnk-plurnk-14.5.0.tgz", "plurnk-plurnk-14.6.0-rc.2.tgz"]);

        // 4a. Pinned PLURNK_NODE_SHA256 mismatching SHASUMS256.txt aborts with exit 1 BEFORE downloading tarball!
        requestedPaths.length = 0;
        const mismatchShaHome = join(tmp, "sha-mismatch-home");
        const mismatchRes = await runInstallAsync(["--node-version=v26.4.2"], {
            ...process.env,
            HOME: tmp,
            XDG_DATA_HOME: join(tmp, "xdg-mismatch"),
            PLURNK_INSTALL_HOME: mismatchShaHome,
            PLURNK_BIN_DIR: join(tmp, "bin-mismatch"),
            PLURNK_NODE_DIST_URL: distBase,
            PLURNK_NODE_SHA256: "f".repeat(64),
            PLURNK_INSTALL_LIBC: "glibc",
            PLURNK_INSTALL_DESKTOP: "0",
        });
        assert.equal(mismatchRes.status, 1);
        assert.match(mismatchRes.stderr, /SHA-256 verification failed/u);
        assert.deepEqual(requestedPaths, ["/v26.4.2/SHASUMS256.txt"], "must abort before fetching tarball when SHASUMS256.txt disagrees with PLURNK_NODE_SHA256");
        assert.equal(existsSync(join(mismatchShaHome, "node")), false);

        // 4b. Matching uppercase PLURNK_NODE_SHA256 + --node-version=26.4.2 forces isolated install even with Node >= 26 on PATH
        //     and aborts if downloaded tarball bytes are corrupted
        tamperArchiveBytes = true;
        const tamperedBytesHome = join(tmp, "sha-tampered-bytes");
        const tamperedRes = await runInstallAsync(["--node-version=26.4.2"], {
            ...process.env,
            HOME: tmp,
            XDG_DATA_HOME: join(tmp, "xdg-tampered"),
            PLURNK_INSTALL_HOME: tamperedBytesHome,
            PLURNK_BIN_DIR: join(tmp, "bin-tampered"),
            PLURNK_NODE_DIST_URL: distBase,
            PLURNK_NODE_SHA256: glibc26.sha256.toUpperCase(),
            PLURNK_INSTALL_LIBC: "glibc",
            PLURNK_INSTALL_DESKTOP: "0",
        });
        assert.equal(tamperedRes.status, 1);
        assert.match(tamperedRes.stderr, /SHA-256 verification failed/u);
        assert.equal(existsSync(join(tamperedBytesHome, "node")), false);

        tamperArchiveBytes = false;
        const pinnedNodeHome = join(tmp, "pinned-node-home");
        const pinnedNodeBin = join(tmp, "pinned-node-bin");
        const pinnedOkRes = await runInstallAsync(["--version=14.5.0", "--node-version", "v26.4.2"], {
            ...process.env,
            HOME: tmp,
            XDG_DATA_HOME: join(tmp, "xdg-pinned-ok"),
            PLURNK_RELEASE_BASE_URL: releaseBase,
            PLURNK_REGISTRY_URL: registryBase,
            PLURNK_INSTALL_HOME: pinnedNodeHome,
            PLURNK_BIN_DIR: pinnedNodeBin,
            PLURNK_NODE_DIST_URL: distBase,
            PLURNK_NODE_SHA256: glibc26.sha256.toUpperCase(),
            PLURNK_INSTALL_LIBC: "glibc",
            PLURNK_INSTALL_DESKTOP: "0",
        });
        assert.equal(pinnedOkRes.status, 0, `stdout: ${pinnedOkRes.stdout}\nstderr: ${pinnedOkRes.stderr}`);
        assert.equal(existsSync(join(pinnedNodeHome, "node", "bin", "node")), true, "must install isolated node even when host node >= 26");
        const pinnedWrapperText = readFileSync(join(pinnedNodeBin, "plurnk"), "utf8");
        assert.match(pinnedWrapperText, /node\/bin\/node/u);

        // 4c. Linux musl detection: both PLURNK_INSTALL_LIBC=musl and ldd --version reporting musl select -musl.tar.gz!
        const muslStubDir = join(tmp, "musl-stubs");
        mkdirSync(muslStubDir, { recursive: true });
        writeFileSync(
            join(muslStubDir, "uname"),
            `#!/bin/sh
if [ "\${1:-}" = "-s" ]; then
    printf 'Linux\\n'
    exit 0
fi
exec /usr/bin/uname "$@"
`,
            "utf8",
        );
        chmodSync(join(muslStubDir, "uname"), 0o755);
        writeFileSync(
            join(muslStubDir, "ldd"),
            `#!/bin/sh
printf 'musl libc (x86_64)\\nVersion 1.2.5\\n' >&2
exit 1
`,
            "utf8",
        );
        chmodSync(join(muslStubDir, "ldd"), 0o755);

        requestedPaths.length = 0;
        const muslAutoHome = join(tmp, "musl-auto-home");
        const muslAutoRes = await runInstallAsync(["--node-version", "26.4.2"], {
            ...process.env,
            HOME: tmp,
            XDG_DATA_HOME: join(tmp, "xdg-musl-auto"),
            PATH: `${muslStubDir}:${process.env.PATH ?? ""}`,
            PLURNK_RELEASE_BASE_URL: releaseBase,
            PLURNK_REGISTRY_URL: registryBase,
            PLURNK_INSTALL_HOME: muslAutoHome,
            PLURNK_BIN_DIR: join(tmp, "bin-musl-auto"),
            PLURNK_NODE_DIST_URL: distBase,
            PLURNK_NODE_SHA256: muslLinux.sha256,
            PLURNK_INSTALL_DESKTOP: "0",
        });
        assert.equal(muslAutoRes.status, 0, `stdout: ${muslAutoRes.stdout}\nstderr: ${muslAutoRes.stderr}`);
        assert.ok(
            requestedPaths.includes(`/v26.4.2/${muslLinux.archiveName}`),
            `expected musl archive request in ${JSON.stringify(requestedPaths)}`,
        );
        const muslNodeScript = readFileSync(join(muslAutoHome, "node", "bin", "node"), "utf8");
        assert.match(muslNodeScript, /isolated-26\.4\.2-musl/u);

        // 5. Default release-pinned execution, stamped DEFAULT_PLURNK_SHA256, explicit --sha256, and fail-closed cleanup (#380)
        const pkgJsonVersion = JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf8")).version;
        const installerSource = readFileSync(INSTALL_SH, "utf8");
        const defaultVerMatch = /^DEFAULT_PLURNK_VERSION="([^"]+)"$/mu.exec(installerSource);
        assert.ok(defaultVerMatch !== null, "install.sh must declare DEFAULT_PLURNK_VERSION");
        assert.equal(defaultVerMatch[1], pkgJsonVersion, "DEFAULT_PLURNK_VERSION must match package.json#version");

        // 5a. Zero-flag default execution installs DEFAULT_PLURNK_VERSION and verifies against SHA256SUMS
        requestedPaths.length = 0;
        const defaultHome = join(tmp, "default-pinned-home");
        const defaultBin = join(tmp, "default-pinned-bin");
        const defaultStageTmp = join(tmp, "default-stage-tmp");
        mkdirSync(defaultStageTmp, { recursive: true });
        const defaultRes = await runInstallAsync([], {
            ...process.env,
            HOME: tmp,
            TMPDIR: defaultStageTmp,
            XDG_DATA_HOME: join(tmp, "xdg-default-pinned"),
            PLURNK_RELEASE_BASE_URL: releaseBase,
            PLURNK_REGISTRY_URL: registryBase,
            PLURNK_INSTALL_HOME: defaultHome,
            PLURNK_BIN_DIR: defaultBin,
            PLURNK_INSTALL_DESKTOP: "0",
            PLURNK_NODE_DIST_URL: "http://127.0.0.1:9/dist",
        });
        assert.equal(defaultRes.status, 0, `stdout: ${defaultRes.stdout}\nstderr: ${defaultRes.stderr}`);
        assert.deepEqual(requestedPaths, [
            `/releases/v${pkgJsonVersion}/SHA256SUMS`,
            `/registry/@plurnk/plurnk/-/plurnk-${pkgJsonVersion}.tgz`,
        ]);
        assert.equal(existsSync(join(defaultBin, "plurnk")), true);
        assert.deepEqual(
            readdirSync(defaultStageTmp).filter((n) => n.startsWith("plurnk-install.")),
            [],
            "staging directory must be cleaned up on exit",
        );

        // 5b. Tampered package tarball bytes abort with exit 1 BEFORE npm install or creating install directories, leaving clean TMPDIR
        tamperPkgBytes = true;
        const badPkgHome = join(tmp, "bad-pkg-home");
        const badPkgBin = join(tmp, "bad-pkg-bin");
        const badPkgStageTmp = join(tmp, "bad-pkg-stage-tmp");
        mkdirSync(badPkgStageTmp, { recursive: true });
        const badPkgRes = await runInstallAsync([], {
            ...process.env,
            HOME: tmp,
            TMPDIR: badPkgStageTmp,
            XDG_DATA_HOME: join(tmp, "xdg-bad-pkg"),
            PLURNK_RELEASE_BASE_URL: releaseBase,
            PLURNK_REGISTRY_URL: registryBase,
            PLURNK_INSTALL_HOME: badPkgHome,
            PLURNK_BIN_DIR: badPkgBin,
            PLURNK_INSTALL_DESKTOP: "0",
            PLURNK_NODE_DIST_URL: "http://127.0.0.1:9/dist",
        });
        assert.equal(badPkgRes.status, 1, "tampered package tarball must abort with exit 1");
        assert.match(badPkgRes.stderr, /SHA-256 verification failed for plurnk-plurnk-/u);
        assert.equal(existsSync(badPkgHome), false, "tampered package tarball must not populate PLURNK_INSTALL_HOME");
        assert.equal(existsSync(badPkgBin), false, "tampered package tarball must not populate PLURNK_BIN_DIR");
        assert.deepEqual(
            readdirSync(badPkgStageTmp).filter((n) => n.startsWith("plurnk-install.")),
            [],
            "tampered package tarball must clean up staging directory",
        );
        tamperPkgBytes = false;

        // 5c. Explicit --sha256 verifies directly without contacting PLURNK_RELEASE_BASE_URL
        requestedPaths.length = 0;
        const explicitShaRes = await runInstallAsync(
            ["--version", "14.5.0", `--sha256=${tarballSha256.toUpperCase()}`],
            {
                ...process.env,
                HOME: tmp,
                XDG_DATA_HOME: join(tmp, "xdg-explicit-sha"),
                PLURNK_RELEASE_BASE_URL: "http://127.0.0.1:9/dead-releases",
                PLURNK_REGISTRY_URL: registryBase,
                PLURNK_INSTALL_HOME: join(tmp, "explicit-sha-home"),
                PLURNK_BIN_DIR: join(tmp, "explicit-sha-bin"),
                PLURNK_INSTALL_DESKTOP: "0",
                PLURNK_NODE_DIST_URL: "http://127.0.0.1:9/dist",
            },
        );
        assert.equal(explicitShaRes.status, 0, explicitShaRes.stderr);
        assert.deepEqual(requestedPaths, ["/registry/@plurnk/plurnk/-/plurnk-14.5.0.tgz"]);

        // 5d. Release-stamped install.sh asset (DEFAULT_PLURNK_VERSION + DEFAULT_PLURNK_SHA256) verifies without fetching SHA256SUMS
        const stampedInstallerPath = join(tmp, "stamped-install.sh");
        const stampedSource = installerSource
            .replace(/^DEFAULT_PLURNK_VERSION="[^"]*"$/mu, 'DEFAULT_PLURNK_VERSION="14.6.0"')
            .replace(/^DEFAULT_PLURNK_SHA256="[^"]*"$/mu, `DEFAULT_PLURNK_SHA256="${tarballSha256}"`);
        writeFileSync(stampedInstallerPath, stampedSource, { encoding: "utf8", mode: 0o755 });
        requestedPaths.length = 0;
        const stampedRes = await runInstallAsync(
            [],
            {
                ...process.env,
                HOME: tmp,
                XDG_DATA_HOME: join(tmp, "xdg-stamped"),
                PLURNK_RELEASE_BASE_URL: "http://127.0.0.1:9/dead-releases",
                PLURNK_REGISTRY_URL: registryBase,
                PLURNK_INSTALL_HOME: join(tmp, "stamped-home"),
                PLURNK_BIN_DIR: join(tmp, "stamped-bin"),
                PLURNK_INSTALL_DESKTOP: "0",
                PLURNK_NODE_DIST_URL: "http://127.0.0.1:9/dist",
            },
            stampedInstallerPath,
        );
        assert.equal(stampedRes.status, 0, stampedRes.stderr);
        assert.deepEqual(requestedPaths, ["/registry/@plurnk/plurnk/-/plurnk-14.6.0.tgz"]);
    } finally {
        server.closeAllConnections();
        await new Promise((r) => server.close(() => r()));
        rmSync(tmp, { recursive: true, force: true });
    }
});
