// Registry dependency drift gate ({§cli-conformance}, #232).
// Runs in `.githooks/pre-push` and `release:gate`. Fails when a watched dependency's
// `verifiedAt` exceeds `budgetDays`, when registry `latest` moves ahead of `verifiedLatest`,
// or when an unwaived direct dependency is outdated. Warns and continues if the registry
// is unreachable offline.
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { unreachable } from "./audit-gate.mjs";
import { runDepsCheck } from "./deps-check.mjs";

const DEFAULT_ROOT = fileURLToPath(new URL("..", import.meta.url));

const run = promisify(execFile);
const DAY_MS = 86_400_000;
const DEP_SECTIONS = ["dependencies", "devDependencies", "optionalDependencies"];

const hasValidWaiver = (waivers, veto, name) => {
    if (veto.has(name)) return false;
    const w = waivers?.[name];
    return Boolean(
        w &&
        typeof w === "object" &&
        typeof w.reason === "string" && w.reason.trim().length > 0 &&
        typeof w.issue === "string" && w.issue.trim().length > 0 &&
        typeof w.lane === "string" && w.lane.trim().length > 0,
    );
};

export const evaluateDriftAge = (policy, nowMs = Date.now()) => {
    const violations = [];
    for (const entry of policy?.watched ?? []) {
        const verifiedMs = Date.parse(`${String(entry.verifiedAt)}T00:00:00Z`);
        if (Number.isNaN(verifiedMs)) {
            violations.push(`${entry.name}: invalid verifiedAt '${String(entry.verifiedAt)}'`);
            continue;
        }
        const elapsedDays = Math.floor((nowMs - verifiedMs) / DAY_MS);
        if (elapsedDays > entry.budgetDays) {
            violations.push(
                `${entry.name}: verifiedAt ${entry.verifiedAt} is ${elapsedDays}d old (budget: ${entry.budgetDays}d). ` +
                `Remedy: inspect 'npm view ${entry.name} version', bump or update verifiedAt/verifiedLatest in deps-waivers.json.`,
            );
        }
    }
    return violations;
};

export const evaluateRegistryDrift = ({ policy, manifest = null, lockfile = null, latestByPackage, outdatedReport }) => {
    const violations = [];
    const excused = [];
    const excusedNames = new Set();
    const veto = new Set(policy?.ownerVeto ?? []);
    const waivers = policy?.waivers ?? {};

    for (const entry of policy?.watched ?? []) {
        const registryLatest = latestByPackage[entry.name];
        if (typeof registryLatest !== "string" || registryLatest.length === 0) {
            violations.push(`${entry.name}: registry returned no latest version`);
            continue;
        }
        if (registryLatest !== entry.verifiedLatest || registryLatest !== entry.resolved) {
            if (hasValidWaiver(waivers, veto, entry.name)) {
                excusedNames.add(entry.name);
                excused.push({ name: entry.name, current: entry.resolved, latest: registryLatest, waiver: waivers[entry.name] });
            } else {
                violations.push(
                    `${entry.name}: resolved ${entry.resolved} (verifiedLatest ${entry.verifiedLatest}) trails registry latest ${registryLatest} (maxLag: ${entry.maxLag}). ` +
                    `Remedy: bump ${entry.name} to ${registryLatest} and update deps-waivers.json.`,
                );
            }
        }
    }

    if (manifest !== null) {
        for (const section of DEP_SECTIONS) {
            for (const [name, spec] of Object.entries(manifest?.[section] ?? {})) {
                const registryLatest = latestByPackage[name];
                if (typeof registryLatest !== "string" || registryLatest.length === 0) {
                    violations.push(`${name}: registry returned no latest version`);
                    continue;
                }
                const floor = String(spec).replace(/^\^/u, "");
                const locked = lockfile?.packages?.[`node_modules/${name}`]?.version;
                if (floor === registryLatest && (lockfile === null || locked === registryLatest)) continue;
                if (hasValidWaiver(waivers, veto, name)) {
                    if (!excusedNames.has(name)) {
                        excusedNames.add(name);
                        excused.push({ name, current: locked ?? floor, latest: registryLatest, waiver: waivers[name] });
                    }
                    continue;
                }
                violations.push(
                    `${section}.${name}: spec=${String(spec)} locked=${locked ?? "missing"} → ${registryLatest}` +
                    `${veto.has(name) ? " [ownerVeto — waiver forbidden]" : " (unwaived in deps-waivers.json)"}`,
                );
            }
        }
    }

    for (const [name, info] of Object.entries(outdatedReport ?? {})) {
        const rec = Array.isArray(info) ? info[0] : info;
        if (!rec || rec.current === rec.latest) continue;
        if (excusedNames.has(name)) continue;
        if (hasValidWaiver(waivers, veto, name)) {
            excusedNames.add(name);
            excused.push({ name, current: rec.current, latest: rec.latest, waiver: waivers[name] });
        } else {
            violations.push(
                `${name}: ${rec.current} → ${rec.latest}${veto.has(name) ? " [ownerVeto — waiver forbidden]" : " (unwaived in deps-waivers.json)"}`,
            );
        }
    }

    return { violations, excused };
};

const queryLatestVersion = async (pkgName) => {
    const { stdout } = await run("npm", ["view", pkgName, "version", "--json"], {
        env: { ...process.env, npm_config_fetch_retries: "0", npm_config_fetch_timeout: "15000" },
    });
    const parsed = JSON.parse(stdout.trim());
    return Array.isArray(parsed) && parsed.length === 1 ? parsed[0] : parsed;
};

const queryOutdated = async (rootDir) => {
    try {
        const { stdout } = await run("npm", ["outdated", "--json"], {
            cwd: rootDir,
            env: { ...process.env, npm_config_fetch_retries: "0", npm_config_fetch_timeout: "15000" },
        });
        return JSON.parse(stdout || "{}");
    } catch (err) {
        if (typeof err.stdout === "string" && err.stdout.trim().startsWith("{")) {
            return JSON.parse(err.stdout);
        }
        throw err;
    }
};

export const runDepsDrift = async (rootDir = DEFAULT_ROOT, nowMs = Date.now()) => {
    const hermeticViolations = await runDepsCheck(rootDir);
    if (hermeticViolations.length > 0) {
        console.error("deps:drift FAILED hermetic check:");
        for (const v of hermeticViolations) console.error(`  - ${v}`);
        return 1;
    }

    const [policyRaw, manifestRaw, lockfileRaw] = await Promise.all([
        readFile(path.join(rootDir, "deps-waivers.json"), "utf8"),
        readFile(path.join(rootDir, "package.json"), "utf8"),
        readFile(path.join(rootDir, "package-lock.json"), "utf8"),
    ]);
    const policy = JSON.parse(policyRaw);
    const manifest = JSON.parse(manifestRaw);
    const lockfile = JSON.parse(lockfileRaw);
    const ageViolations = evaluateDriftAge(policy, nowMs);
    if (ageViolations.length > 0) {
        console.error("deps:drift FAILED verification age budget:");
        for (const v of ageViolations) console.error(`  - ${v}`);
        return 1;
    }

    try {
        const directNames = new Set([
            ...(policy.watched ?? []).map((entry) => entry.name),
            ...DEP_SECTIONS.flatMap((section) => Object.keys(manifest[section] ?? {})),
        ]);
        const latestEntries = await Promise.all(
            [...directNames].map(async (pkgName) => [pkgName, await queryLatestVersion(pkgName)]),
        );
        const latestByPackage = Object.fromEntries(latestEntries);
        const outdatedReport = await queryOutdated(rootDir);
        const { violations, excused } = evaluateRegistryDrift({
            policy,
            manifest,
            lockfile,
            latestByPackage,
            outdatedReport,
        });
        for (const e of excused) {
            console.log(`waived  ${e.name} ${e.current} → ${e.latest}  ${e.waiver.issue}`);
        }
        if (violations.length > 0) {
            console.error("deps:drift FAILED registry freshness check:");
            for (const v of violations) console.error(`  - ${v}`);
            return 1;
        }
        console.log(`deps:drift OK — ${policy.watched.length} watched at latest, ${excused.length} waived, 0 blocking`);
        return 0;
    } catch (cause) {
        const text = `${cause?.stdout ?? ""}\n${cause?.stderr ?? ""}\n${cause?.message ?? ""}`;
        if (!unreachable(text)) {
            console.error(text);
            return 1;
        }
        console.warn(
            `deps:drift: registry UNREACHABLE — continuing offline (#232).\n${text.trim().slice(0, 300)}`,
        );
        return 0;
    }
};

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
    process.exitCode = await runDepsDrift();
}
