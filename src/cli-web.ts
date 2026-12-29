// Standalone `plurnk web` launcher ({§cli-subcommands}, {§cli-invocation}):
// ensures the daemon is running/reachable, resolves the web UI address, and
// launches a standalone Chromium-family `--app=` window or the default browser.

import { spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";
import { AcpClient } from "./acp-client.ts";
import { closeClient, ensureDaemonConnected, type CliCommonOptions } from "./cli-connection.ts";

const LINUX_APP_BROWSERS = [
    "chromium",
    "chromium-browser",
    "google-chrome",
    "google-chrome-stable",
    "brave-browser",
    "microsoft-edge",
    "microsoft-edge-stable",
    "vivaldi",
    "vivaldi-stable",
] as const;

const DARWIN_APP_BROWSERS = [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
] as const;

export interface WebLauncher {
    readonly findAppBrowser: () => string | null;
    readonly launchApp: (binary: string, url: string, args: readonly string[]) => Promise<void>;
    readonly openBrowser: (url: string) => Promise<void>;
}

const isExecutable = (candidate: string): boolean => {
    try {
        accessSync(candidate, constants.X_OK);
        return true;
    } catch {
        return false;
    }
};

export const findChromiumAppBrowser = (
    env: Readonly<Record<string, string | undefined>> = process.env,
    platform: NodeJS.Platform = process.platform,
): string | null => {
    if (platform === "darwin") {
        for (const appPath of DARWIN_APP_BROWSERS) {
            if (isExecutable(appPath)) return appPath;
        }
    }
    const rawPath = env.PATH ?? "";
    if (rawPath.length === 0) return null;
    const dirs = rawPath.split(delimiter).filter((dir) => dir.length > 0);
    for (const name of LINUX_APP_BROWSERS) {
        for (const dir of dirs) {
            const candidate = join(dir, name);
            if (isExecutable(candidate)) return candidate;
        }
    }
    return null;
};

export const buildChromiumAppArgs = (
    url: string,
    options?: { readonly appId?: string; readonly platform?: NodeJS.Platform },
): string[] => {
    const platform = options?.platform ?? process.platform;
    if (platform === "linux") {
        const appId = options?.appId !== undefined && options.appId.trim().length > 0
            ? options.appId.trim()
            : "plurnk";
        return ["--ozone-platform-hint=auto", `--class=${appId}`, `--app=${url}`];
    }
    return [`--app=${url}`];
};

export const launchChromiumAppWindow = async (
    binary: string,
    url: string,
    args: readonly string[] = buildChromiumAppArgs(url),
): Promise<void> => {
    await new Promise<void>((resolveSpawn, rejectSpawn) => {
        const child = spawn(binary, [...args], {
            detached: true,
            stdio: "ignore",
        });
        child.once("error", rejectSpawn);
        child.once("spawn", () => {
            child.unref();
            resolveSpawn();
        });
    });
};

export const resolveWebUrl = (
    options: Pick<CliCommonOptions, "url" | "workspace" | "sessionId">,
): string => {
    const parsed = new URL(options.url);
    if (parsed.protocol === "ws:") {
        parsed.protocol = "http:";
    } else if (parsed.protocol === "wss:") {
        parsed.protocol = "https:";
    }
    const target = new URL("/", parsed);
    if (options.workspace !== undefined && options.workspace.length > 0) {
        const encodedWorkspace = options.workspace
            .split("/")
            .map((segment) => encodeURIComponent(segment))
            .join("/");
        target.pathname = `/~/${encodedWorkspace}`;
        if (options.sessionId !== undefined && options.sessionId.length > 0) {
            target.hash = `#${encodeURIComponent(options.sessionId)}`;
        }
    }
    return target.href;
};

export const runCliWeb = async (
    webOptions: { readonly app?: boolean; readonly printUrl?: boolean },
    options: CliCommonOptions,
    launcher?: Partial<WebLauncher>,
): Promise<number> => {
    const client = new AcpClient({
        url: options.url,
        credential: options.credential,
        env: options.env,
    });
    try {
        await ensureDaemonConnected(client, options, { allowEphemeral: false });
    } finally {
        await closeClient(client);
    }

    const webUrl = resolveWebUrl(options);
    if (webOptions.printUrl === true) {
        if (options.json) {
            process.stdout.write(
                `${JSON.stringify({ url: webUrl, mode: "print", launched: false }, null, 2)}\n`,
            );
        } else {
            process.stdout.write(`${webUrl}\n`);
        }
        return 0;
    }

    const findAppBrowser = launcher?.findAppBrowser ?? (() => findChromiumAppBrowser(options.env));
    const launchApp = launcher?.launchApp ?? launchChromiumAppWindow;
    const openBrowser =
        launcher?.openBrowser ??
        (async (url: string) => {
            await (await import("open")).default(url);
        });

    let mode: "app" | "browser" = "browser";
    if (webOptions.app === true) {
        const binary = findAppBrowser();
        if (binary !== null) {
            const appArgs = buildChromiumAppArgs(webUrl, {
                ...(options.appId !== undefined ? { appId: options.appId } : {}),
            });
            try {
                await launchApp(binary, webUrl, appArgs);
                mode = "app";
            } catch {
                await openBrowser(webUrl);
            }
        } else {
            await openBrowser(webUrl);
        }
    } else {
        await openBrowser(webUrl);
    }

    if (options.json) {
        process.stdout.write(`${JSON.stringify({ url: webUrl, mode, launched: true }, null, 2)}\n`);
    } else {
        process.stdout.write(`${webUrl}\n`);
    }
    return 0;
};
