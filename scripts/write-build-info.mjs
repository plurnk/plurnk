import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const resolveBuildInfoRecord = ({ root, pkg, env = process.env }) => {
    const explicitRevision = env.SOURCE_REVISION?.trim();
    if (explicitRevision) {
        return { package: pkg.name, version: pkg.version, revision: explicitRevision, dirty: false };
    }
    try {
        const git = (...args) =>
            execFileSync("git", ["-C", root, ...args], {
                encoding: "utf8",
                stdio: ["ignore", "pipe", "ignore"],
            }).trim();
        return {
            package: pkg.name,
            version: pkg.version,
            revision: git("rev-parse", "HEAD"),
            dirty: git("status", "--porcelain").length > 0,
        };
    } catch {
        const gitHead = typeof pkg.gitHead === "string" ? pkg.gitHead.trim() : "";
        return {
            package: pkg.name,
            version: pkg.version,
            ...(gitHead ? { revision: gitHead, dirty: false } : {}),
        };
    }
};

if (import.meta.main) {
    const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
    writeFileSync(resolve(root, "dist", "build-info.json"), `${JSON.stringify(resolveBuildInfoRecord({ root, pkg }))}\n`);
}
