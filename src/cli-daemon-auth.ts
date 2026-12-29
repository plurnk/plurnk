// CLI daemon passthrough, catalog `update`, and OIDC `login`/`logout` subcommands
// ({§cli-subcommands}, {§cli-problems-and-notices}).

import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { formatServiceUpdateReport, formatVersionReport } from "@plurnk/plurnk-client-kit";
import { isLoopbackHost, isRecord } from "@plurnk/plurnk-contracts";
import { AcpClient } from "./acp-client.ts";
import {
    ClientCliError,
    ensureDaemonConnected,
    resolveServiceCommand,
    type CliCommonOptions,
} from "./cli-connection.ts";
import { readVersion } from "./cli-options.ts";
import { createOAuthTimeoutSignal } from "./oauth.ts";

const require = createRequire(import.meta.url);

const extractCleanSemver = (raw: string | null | undefined): string | null => {
    if (typeof raw !== "string") return null;
    const match = /^v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/u.exec(raw.trim());
    return match !== null ? match[1]! : null;
};

export const readInstalledServiceVersion = (serviceBin?: string): string | null => {
    if (serviceBin !== undefined && serviceBin.trim().length > 0) {
        let dir = dirname(resolve(serviceBin.trim()));
        for (let depth = 0; depth < 4; depth += 1) {
            const candidate = join(dir, "package.json");
            if (existsSync(candidate)) {
                try {
                    const pkg = JSON.parse(readFileSync(candidate, "utf8")) as {
                        name?: unknown;
                        version?: unknown;
                    };
                    if (pkg.name === "@plurnk/plurnk-service" && typeof pkg.version === "string") {
                        return extractCleanSemver(pkg.version);
                    }
                } catch {
                    // continue walking up
                }
            }
            const parent = dirname(dir);
            if (parent === dir) break;
            dir = parent;
        }
    }
    const localPkg = join(process.cwd(), "node_modules", "@plurnk", "plurnk-service", "package.json");
    if (existsSync(localPkg)) {
        try {
            const pkg = JSON.parse(readFileSync(localPkg, "utf8")) as { version?: unknown };
            if (typeof pkg.version === "string") return extractCleanSemver(pkg.version);
        } catch {
            // fallback to module resolution
        }
    }
    try {
        const pkgPath = require.resolve("@plurnk/plurnk-service/package.json");
        const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: unknown };
        return typeof pkg.version === "string" ? extractCleanSemver(pkg.version) : null;
    } catch {
        return null;
    }
};

export interface DaemonVersionSkew {
    readonly daemonVersion: string;
    readonly expectedVersion: string;
    readonly canRestartLocally: boolean;
    readonly headerNotice: string;
    readonly stderrHint: string;
}

export const detectDaemonVersionSkew = (
    daemonVersionRaw: string | null | undefined,
    options: Pick<CliCommonOptions, "explicitAcpUrl" | "host" | "env" | "serviceBin">,
    installedOverride?: string | null,
): DaemonVersionSkew | null => {
    const daemonSemver = extractCleanSemver(daemonVersionRaw);
    if (daemonSemver === null) return null;
    const hasUnixSocket = Boolean(options.env.PLURNK_SOCKET?.trim());
    const localManaged = !options.explicitAcpUrl && (hasUnixSocket || isLoopbackHost(options.host));
    const installedSemver =
        installedOverride !== undefined
            ? extractCleanSemver(installedOverride)
            : localManaged
              ? readInstalledServiceVersion(options.serviceBin)
              : null;
    if (installedSemver !== null && installedSemver !== daemonSemver) {
        return {
            daemonVersion: daemonSemver,
            expectedVersion: installedSemver,
            canRestartLocally: localManaged,
            headerNotice: localManaged
                ? `plurnk (daemon ${daemonSemver} ≠ installed ${installedSemver}; run plurnk daemon restart)`
                : `plurnk (daemon ${daemonSemver} ≠ ${installedSemver})`,
            stderrHint: localManaged
                ? `plurnk: running daemon is v${daemonSemver} while installed @plurnk/plurnk-service is v${installedSemver}; run 'plurnk daemon restart' to load the updated service.`
                : `plurnk: connected daemon is v${daemonSemver} (expected v${installedSemver}).`,
        };
    }
    return null;
};

export const runCliVersion = async (options: CliCommonOptions): Promise<number> => {
    const clientVersion = readVersion();
    const client = new AcpClient({
        url: options.url,
        credential: options.credential,
        env: options.env,
    });
    try {
        await ensureDaemonConnected(client, options);
        const init = client.initializeResponse;
        const daemonName = init?.info?.name ?? "@plurnk/plurnk-service";
        const daemonVersion = init?.info?.version ?? null;
        if (options.json) {
            process.stdout.write(
                `${JSON.stringify(
                    {
                        client: { name: "@plurnk/plurnk", version: clientVersion },
                        daemon: {
                            name: daemonName,
                            version: daemonVersion,
                            protocolVersion: init?.protocolVersion ?? 2,
                        },
                    },
                    null,
                    2,
                )}\n`,
            );
        } else {
            process.stdout.write(
                `${formatVersionReport({
                    clientName: "@plurnk/plurnk",
                    clientVersion,
                    daemonName,
                    daemonVersion,
                })}\n`,
            );
            const skew = detectDaemonVersionSkew(daemonVersion, options);
            if (skew !== null) {
                process.stderr.write(`${skew.stderrHint}\n`);
            }
        }
        return 0;
    } finally {
        client.close();
    }
};

export const runCliUpdate = async (options: CliCommonOptions): Promise<number> => {
    const client = new AcpClient({
        url: options.url,
        credential: options.credential,
        env: options.env,
    });
    try {
        await ensureDaemonConnected(client, options);
        const result = await client.action<Record<string, unknown>>("service.update", {});
        if (options.json) {
            process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        } else {
            process.stdout.write(`${formatServiceUpdateReport(result)}\n`);
            const daemonVersion = client.initializeResponse?.info?.version ?? null;
            const reportedServiceVersion =
                isRecord(result.service) && typeof result.service.version === "string"
                    ? result.service.version
                    : undefined;
            const onDiskVersion = readInstalledServiceVersion(options.serviceBin);
            const skew = detectDaemonVersionSkew(
                daemonVersion,
                options,
                onDiskVersion ?? reportedServiceVersion,
            );
            if (skew !== null) {
                process.stderr.write(`${skew.stderrHint}\n`);
            }
        }
        return 0;
    } finally {
        client.close();
    }
};

export const runCliLogin = async (options: CliCommonOptions): Promise<number> => {
    const timeout = createOAuthTimeoutSignal(
        options.oauthTimeoutMs,
        `OAuth login for ${options.url} timed out after ${String(options.oauthTimeoutMs)} ms (PLURNK_CLIENT_OAUTH_TIMEOUT_MS). Re-run plurnk login to try again.`,
    );
    let grant;
    try {
        grant = await options.credential.login(options.url, {
            signal: timeout.signal,
            write: (message) => (options.json ? process.stderr : process.stdout).write(message),
        });
    } finally {
        timeout.dispose();
    }
    if (options.json) {
        process.stdout.write(
            `${JSON.stringify(
                {
                    status: "authorized",
                    issuer: grant.issuer,
                    clientId: grant.clientId,
                    expiresAt: grant.expiresAt,
                    grantsPath: options.credential.grantsPath(),
                },
                null,
                2,
            )}\n`,
        );
    } else {
        process.stdout.write(`authorized: ${grant.issuer} (${options.credential.grantsPath()})\n`);
    }
    return 0;
};

export const runCliLogout = async (options: CliCommonOptions): Promise<number> => {
    const client = new AcpClient({
        url: options.url,
        credential: options.credential,
        env: options.env,
    });
    try {
        await client.connect();
        await client.logout();
    } catch {
        // best-effort ACP logout before local grant revocation
    } finally {
        client.close();
    }
    const { revoked, origin } = await options.credential.logout(options.url);
    if (options.json) {
        process.stdout.write(`${JSON.stringify({ status: revoked ? "revoked" : "none", origin }, null, 2)}\n`);
    } else {
        process.stdout.write(revoked ? `logged out: ${origin}\n` : `no stored grant for ${origin}\n`);
    }
    return 0;
};

const spawnServiceForeground = async (
    subcommandArgs: readonly string[],
    options: CliCommonOptions,
): Promise<number> => {
    const cmd = resolveServiceCommand(options.serviceBin, subcommandArgs);
    return await new Promise<number>((resolveCode, rejectErr) => {
        const child = spawn(cmd.file, cmd.args, {
            cwd: options.cwd,
            env: {
                ...process.env,
                ...options.env,
            },
            stdio: "inherit",
        });
        child.once("error", (err: NodeJS.ErrnoException) => {
            if (err.code === "ENOENT") {
                rejectErr(
                    new ClientCliError(
                        {
                            type: "https://problems.plurnk.xyz/client/daemon/not-installed",
                            title: "Service not installed",
                            status: 503,
                            detail: "Could not find `plurnk-service` to run `plurnk daemon`. Install `@plurnk/plurnk-service` (`npm install -g --ignore-scripts @plurnk/plurnk-service`).",
                        },
                        127,
                    ),
                );
                return;
            }
            rejectErr(err);
        });
        child.once("close", (code, signal) => {
            resolveCode(code ?? (signal ? 1 : 0));
        });
    });
};

export const runCliDaemon = async (
    daemonArgs: readonly string[],
    options: CliCommonOptions,
): Promise<number> => {
    const sub = daemonArgs[0];
    if (sub === "restart") {
        if (daemonArgs.length > 1) {
            throw new ClientCliError(
                {
                    type: "https://problems.plurnk.xyz/client/usage",
                    title: "Invalid daemon arguments",
                    status: 400,
                    detail: "usage: plurnk daemon restart",
                },
                64,
            );
        }
        const stopCode = await spawnServiceForeground(["stop"], options);
        if (stopCode !== 0) return stopCode;
        const client = new AcpClient({
            url: options.url,
            credential: options.credential,
            env: options.env,
        });
        try {
            await ensureDaemonConnected(client, { ...options, autostart: true });
        } finally {
            client.close();
        }
        if (options.json) {
            process.stdout.write(`${JSON.stringify({ status: "restarted", url: options.url }, null, 2)}\n`);
        } else {
            process.stdout.write(`daemon: restarted (${options.url})\n`);
        }
        return 0;
    }
    const baseArgs =
        daemonArgs.length === 0
            ? ["config"]
            : sub === "status"
              ? ["config", ...daemonArgs.slice(1)]
              : [...daemonArgs];
    const jsonForwardable = new Set(["backup", "config", "host-cache", "usage"]);
    if (options.json && jsonForwardable.has(baseArgs[0] ?? "") && !baseArgs.includes("--json")) {
        baseArgs.push("--json");
    }
    return await spawnServiceForeground(baseArgs, options);
};
