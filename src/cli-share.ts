// Remote-safe `GET /share` snapshot and digest downloader for `plurnk share`,
// `--share <folder>`, and `/share <dest>` ({§cli-invocation}, {§cli-subcommands}).

import { createWriteStream, existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { isRecord } from "@plurnk/plurnk-contracts";
import { extractTarGzStream, type ShareExportFormat } from "@plurnk/plurnk-contracts/port";
import { AcpClient } from "./acp-client.ts";
import { ClientCliError, closeClient, ensureDaemonConnected, type CliCommonOptions } from "./cli-connection.ts";
import { parseShareFormatOption } from "./cli-options.ts";

export { parseShareFormatOption };

export const SHARE_UNREDACTED_NOTICE =
    "share: this holds what the models saw and wrote, unredacted; review it before sending.";

export type ClientShareFormat = ShareExportFormat;

const isSqliteDestination = (rawPath: string): boolean => /\.(?:db|sqlite|sqlite3)$/iu.test(rawPath);

const isTarArchiveDestination = (rawPath: string): boolean => /\.(?:tar\.gz|tgz)$/iu.test(rawPath);

export const isAtifJsonDestination = (rawPath: string): boolean => /\.json$/iu.test(rawPath);

const formatShareTimestamp = (date = new Date()): string =>
    date.toISOString().replace(/[-:]/gu, "").replace(/\.\d{3}Z$/u, "Z");

export const expandSharePath = (rawPath: string, options: Pick<CliCommonOptions, "cwd" | "env">): string => {
    if (rawPath === "~") {
        return options.env.HOME || homedir();
    }
    if (rawPath.startsWith("~/")) {
        return join(options.env.HOME || homedir(), rawPath.slice(2));
    }
    return resolve(options.cwd, rawPath);
};

const splitQualifiedSessionSelector = (
    raw: string | undefined,
): { readonly workspaceId?: number; readonly workspace?: string; readonly session?: string } => {
    if (typeof raw !== "string") return {};
    const trimmed = raw.trim();
    if (trimmed.length === 0) return {};
    const hashIdx = trimmed.indexOf("#");
    if (hashIdx < 0) {
        return { session: trimmed };
    }
    const prefix = trimmed.slice(0, hashIdx).trim();
    const suffix = trimmed.slice(hashIdx + 1).trim();
    const sessionField = suffix.length > 0 ? { session: suffix } : {};
    if (/^[1-9]\d*$/u.test(prefix)) {
        return { workspaceId: Number.parseInt(prefix, 10), ...sessionField };
    }
    if (prefix.length > 0) {
        return { workspace: prefix, ...sessionField };
    }
    return sessionField;
};

export const resolveSessionShareScope = (args: {
    readonly sessionId?: string;
    readonly sessionMeta?: Readonly<Record<string, unknown>>;
    readonly workspace?: string;
    readonly session?: string;
}): { readonly workspaceId?: number; readonly workspace?: string; readonly session?: string } => {
    const plurnkMeta = isRecord(args.sessionMeta?.plurnk) ? args.sessionMeta.plurnk : undefined;
    const wsMeta = isRecord(plurnkMeta?.workspace) ? plurnkMeta.workspace : undefined;
    const sessMeta = isRecord(plurnkMeta?.session) ? plurnkMeta.session : undefined;
    const fromSessionArg = splitQualifiedSessionSelector(args.session);
    const fromSessionId = splitQualifiedSessionSelector(args.sessionId);
    let resolvedSession: string | undefined;
    if (typeof sessMeta?.name === "string" && sessMeta.name.length > 0) {
        resolvedSession = sessMeta.name;
    } else if (typeof plurnkMeta?.sessionName === "string" && plurnkMeta.sessionName.length > 0) {
        resolvedSession = plurnkMeta.sessionName;
    } else if (fromSessionArg.session !== undefined) {
        resolvedSession = fromSessionArg.session;
    } else if (fromSessionId.session !== undefined) {
        resolvedSession = fromSessionId.session;
    }
    const sessionField = resolvedSession !== undefined ? { session: resolvedSession } : {};
    if (typeof wsMeta?.id === "number" && Number.isSafeInteger(wsMeta.id) && wsMeta.id > 0) {
        return { workspaceId: wsMeta.id, ...sessionField };
    }
    if (fromSessionId.workspaceId !== undefined) {
        return { workspaceId: fromSessionId.workspaceId, ...sessionField };
    }
    if (fromSessionArg.workspaceId !== undefined) {
        return { workspaceId: fromSessionArg.workspaceId, ...sessionField };
    }
    if (typeof wsMeta?.name === "string" && wsMeta.name.length > 0) {
        return { workspace: wsMeta.name, ...sessionField };
    }
    if (typeof args.workspace === "string" && args.workspace.length > 0) {
        return { workspace: args.workspace, ...sessionField };
    }
    if (fromSessionId.workspace !== undefined) {
        return { workspace: fromSessionId.workspace, ...sessionField };
    }
    if (fromSessionArg.workspace !== undefined) {
        return { workspace: fromSessionArg.workspace, ...sessionField };
    }
    return sessionField;
};

const parseContentDispositionFilename = (headerValue: string | null): string | null => {
    if (!headerValue) return null;
    const quoted = /filename="([^"]+)"/iu.exec(headerValue);
    const raw = quoted !== null ? quoted[1]! : (/filename=([^;\s]+)/iu.exec(headerValue)?.[1] ?? "");
    const clean = basename(raw.trim());
    return clean.length > 0 && clean !== "." && clean !== ".." ? clean : null;
};

const shareExistsError = (detail: string): ClientCliError =>
    new ClientCliError(
        {
            type: "https://problems.plurnk.xyz/workspace/share-exists",
            title: "Share destination exists",
            status: 409,
            detail,
        },
        1,
    );

const assertTargetAvailable = (targetPath: string, mode: "file" | "directory"): void => {
    if (!existsSync(targetPath)) {
        return;
    }
    if (mode === "file") {
        throw shareExistsError(`Share destination '${targetPath}' already exists.`);
    }
    const st = statSync(targetPath);
    if (!st.isDirectory()) {
        throw shareExistsError(`Share destination '${targetPath}' already exists and is not a directory.`);
    }
    if (readdirSync(targetPath).length > 0) {
        throw shareExistsError(`Target share directory '${targetPath}' is non-empty.`);
    }
};

const readShareProblem = async (res: Response): Promise<ClientCliError> => {
    let parsed: unknown = null;
    try {
        const text = await res.text();
        if (text.trim().length > 0) {
            parsed = JSON.parse(text);
        }
    } catch {
        parsed = null;
    }
    const rec = isRecord(parsed) ? parsed : undefined;
    const requiredScopes = Array.isArray(rec?.requiredScopes)
        ? rec.requiredScopes.filter((s): s is string => typeof s === "string" && s.length > 0)
        : undefined;
    return new ClientCliError(
        {
            type:
                typeof rec?.type === "string"
                    ? rec.type
                    : "https://problems.plurnk.xyz/client/share-failed",
            title:
                typeof rec?.title === "string"
                    ? rec.title
                    : "Share export failed",
            status: typeof rec?.status === "number" ? rec.status : res.status || 500,
            detail:
                typeof rec?.detail === "string"
                    ? rec.detail
                    : `Share request failed with HTTP ${String(res.status)}${res.statusText ? ` ${res.statusText}` : ""}.`,
            ...(typeof rec?.diagnostic === "string" && rec.diagnostic.trim().length > 0
                ? { diagnostic: rec.diagnostic.trim() }
                : {}),
            ...(typeof rec?.recovery === "string" && rec.recovery.trim().length > 0
                ? { recovery: rec.recovery.trim() }
                : {}),
            ...(typeof rec?.retryable === "boolean" ? { retryable: rec.retryable } : {}),
            ...(typeof rec?.stage === "string" && rec.stage.length > 0 ? { stage: rec.stage } : {}),
            ...(requiredScopes !== undefined && requiredScopes.length > 0 ? { requiredScopes } : {}),
        },
        1,
    );
};

export interface ShareDownloadResult {
    readonly path: string;
    readonly format: ClientShareFormat;
    readonly mode: "file" | "directory";
    readonly workspace?: string;
    readonly workspaceId?: number;
    readonly session?: string;
}

export const downloadShareToPath = async (
    client: AcpClient,
    options: Pick<CliCommonOptions, "cwd" | "env">,
    request: {
        readonly dest?: string;
        readonly format?: ClientShareFormat;
        readonly forceMode?: "file" | "directory";
        readonly workspaceId?: number;
        readonly workspace?: string;
        readonly session?: string;
    },
): Promise<ShareDownloadResult> => {
    const rawDest = request.dest?.trim();
    const format: ClientShareFormat =
        request.format ??
        (rawDest !== undefined && rawDest.length > 0
            ? isSqliteDestination(rawDest) && request.forceMode !== "directory"
                ? "sqlite"
                : isAtifJsonDestination(rawDest) && request.forceMode !== "directory"
                  ? "atif"
                  : "digest-tar"
            : request.workspaceId !== undefined || (request.workspace !== undefined && request.workspace.length > 0)
              ? "digest-tar"
              : "sqlite");

    const mode: "file" | "directory" =
        format === "atif" || format === "sqlite"
            ? "file"
            : (request.forceMode ??
              (rawDest !== undefined && rawDest.length > 0 && isTarArchiveDestination(rawDest)
                  ? "file"
                  : "directory"));

    let preResolvedPath: string | undefined;
    if (rawDest !== undefined && rawDest.length > 0) {
        const expanded = expandSharePath(rawDest, options);
        if (format === "atif" && !isAtifJsonDestination(rawDest)) {
            if (existsSync(expanded) && !statSync(expanded).isDirectory()) {
                throw shareExistsError(`Share destination '${expanded}' already exists and is not a directory.`);
            }
            preResolvedPath = join(expanded, "trajectory.json");
        } else {
            preResolvedPath = expanded;
        }
        assertTargetAvailable(preResolvedPath, mode);
    }

    const shareHref = client.shareUrl({
        format,
        ...(format === "sqlite"
            ? {}
            : request.workspaceId !== undefined
              ? { workspaceId: request.workspaceId }
              : request.workspace !== undefined && request.workspace.length > 0
                ? { workspace: request.workspace }
                : {}),
        ...(format === "atif" && request.session !== undefined && request.session.length > 0
            ? { session: request.session }
            : {}),
    });

    const res = await client.fetch(shareHref, { method: "GET" });
    if (!res.ok) {
        throw await readShareProblem(res);
    }
    if (res.body === null) {
        throw new ClientCliError(
            {
                type: "https://problems.plurnk.xyz/client/share-failed",
                title: "Empty share response",
                status: 502,
                detail: "The daemon returned an empty body on GET /share.",
            },
            1,
        );
    }

    let finalPath = preResolvedPath;
    if (finalPath === undefined) {
        const headerFilename = parseContentDispositionFilename(res.headers.get("content-disposition"));
        const stamp = formatShareTimestamp();
        if (mode === "file") {
            const fallbackName =
                format === "sqlite"
                    ? `plurnk-${stamp}.db`
                    : format === "atif"
                      ? "trajectory.json"
                      : `plurnk-${stamp}-digest.tar.gz`;
            finalPath = resolve(options.cwd, headerFilename ?? fallbackName);
        } else {
            const dirBase =
                headerFilename !== null
                    ? headerFilename.replace(/\.(?:tar\.gz|tgz)$/iu, "")
                    : `plurnk-share-${stamp}`;
            finalPath = resolve(options.cwd, dirBase);
        }
        try {
            assertTargetAvailable(finalPath, mode);
        } catch (err) {
            await res.body.cancel().catch(() => undefined);
            throw err;
        }
    }

    if (mode === "file") {
        mkdirSync(dirname(finalPath), { recursive: true });
        try {
            await pipeline(
                Readable.fromWeb(res.body as unknown as WebReadableStream<Uint8Array>),
                createWriteStream(finalPath, { flags: "wx", mode: 0o600 }),
            );
        } catch (err) {
            if ((err as NodeJS.ErrnoException | undefined)?.code === "EEXIST") {
                throw shareExistsError(`Share destination '${finalPath}' already exists.`);
            }
            rmSync(finalPath, { force: true });
            throw err;
        }
    } else {
        await extractTarGzStream(res.body, finalPath);
    }

    return {
        path: finalPath,
        format,
        mode,
        ...(request.workspaceId !== undefined ? { workspaceId: request.workspaceId } : {}),
        ...(request.workspace !== undefined && request.workspace.length > 0 ? { workspace: request.workspace } : {}),
        ...(format === "atif" && request.session !== undefined && request.session.length > 0
            ? { session: request.session }
            : {}),
    };
};

export const runCliShare = async (
    shareOptions: {
        readonly dest?: string;
        readonly format?: string;
        readonly explicitWorkspace?: string;
        readonly explicitSession?: string;
    },
    options: CliCommonOptions,
): Promise<number> => {
    const format = parseShareFormatOption(shareOptions.format);
    const explicitWorkspace = shareOptions.explicitWorkspace?.trim();
    const explicitSession = shareOptions.explicitSession?.trim();
    const trimmedDest = shareOptions.dest?.trim();
    const isExplicitTarDest = trimmedDest !== undefined && isTarArchiveDestination(trimmedDest);
    const inferredSqlite =
        format === "sqlite" ||
        (format === undefined && trimmedDest !== undefined && isSqliteDestination(trimmedDest));
    const inferredAtif =
        format === "atif" ||
        (format === undefined &&
            !inferredSqlite &&
            !isExplicitTarDest &&
            ((trimmedDest !== undefined && isAtifJsonDestination(trimmedDest)) ||
                (explicitSession !== undefined && explicitSession.length > 0)));

    if (inferredSqlite && explicitWorkspace !== undefined && explicitWorkspace.length > 0) {
        throw new ClientCliError(
            {
                type: "https://problems.plurnk.xyz/client/usage",
                title: "Incompatible share options",
                status: 400,
                detail:
                    "--format sqlite exports the whole database and cannot be combined with --workspace; use --format digest-tar or --format atif for workspace exports.",
            },
            64,
        );
    }

    if (!inferredAtif && explicitSession !== undefined && explicitSession.length > 0) {
        throw new ClientCliError(
            {
                type: "https://problems.plurnk.xyz/client/usage",
                title: "Incompatible share options",
                status: 400,
                detail: "--session is only supported with --format atif (or a .json trajectory destination).",
            },
            64,
        );
    }

    const rawSessionCandidate = inferredAtif
        ? (explicitSession !== undefined && explicitSession.length > 0 ? explicitSession : options.sessionId)
        : undefined;
    const splitSession = splitQualifiedSessionSelector(rawSessionCandidate);
    const effectiveSession = splitSession.session;
    const effectiveWorkspace = inferredSqlite
        ? undefined
        : explicitWorkspace !== undefined && explicitWorkspace.length > 0
          ? explicitWorkspace
          : options.workspace !== undefined && options.workspace.length > 0
            ? options.workspace
            : splitSession.workspace;
    const effectiveWorkspaceId =
        inferredSqlite || effectiveWorkspace !== undefined ? undefined : splitSession.workspaceId;
    const effectiveFormat = format ?? (inferredAtif ? "atif" : undefined);

    const client = new AcpClient({
        url: options.url,
        credential: options.credential,
        env: options.env,
    });
    try {
        await ensureDaemonConnected(client, options);
        const saved = await downloadShareToPath(client, options, {
            ...(shareOptions.dest !== undefined ? { dest: shareOptions.dest } : {}),
            ...(effectiveFormat !== undefined ? { format: effectiveFormat } : {}),
            ...(effectiveWorkspaceId !== undefined ? { workspaceId: effectiveWorkspaceId } : {}),
            ...(effectiveWorkspace !== undefined ? { workspace: effectiveWorkspace } : {}),
            ...(effectiveSession !== undefined ? { session: effectiveSession } : {}),
        });
        if (options.json) {
            process.stdout.write(
                `${JSON.stringify(
                    {
                        path: saved.path,
                        ...(saved.mode === "directory" ? { folder: saved.path } : {}),
                        format: saved.format,
                        ...(saved.workspace !== undefined ? { workspace: saved.workspace } : {}),
                        ...(saved.session !== undefined ? { session: saved.session } : {}),
                        unredacted: true,
                        notice: SHARE_UNREDACTED_NOTICE,
                    },
                    null,
                    2,
                )}\n`,
            );
        } else {
            process.stdout.write(`${saved.path}\n`);
            process.stderr.write(`${SHARE_UNREDACTED_NOTICE}\n`);
        }
        return 0;
    } finally {
        await closeClient(client);
    }
};
