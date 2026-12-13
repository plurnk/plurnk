// Zero-dependency client ProblemDetails types, extraction, and formatting ({§cli-problems-and-notices}).

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);

export interface ClientCliProblem {
    readonly type: string;
    readonly title: string;
    readonly status: number;
    readonly detail: string;
    readonly diagnostic?: string;
    readonly recovery?: string;
    readonly retryable?: boolean;
    readonly stage?: string;
    readonly code?: string;
    readonly requiredScopes?: readonly string[];
    readonly capabilities?: Readonly<Record<string, unknown>>;
}

export class ClientCliError extends Error {
    readonly problem: ClientCliProblem;
    readonly exitCode: number;

    constructor(
        problem: ClientCliProblem,
        exitCode = 1,
    ) {
        super(problem.detail);
        this.name = "ClientCliError";
        this.problem = problem;
        this.exitCode = exitCode;
    }
}

export interface ExtractedActionProblem {
    readonly type: string;
    readonly title: string;
    readonly status: number;
    readonly detail: string;
    readonly diagnostic?: string;
    readonly recovery?: string;
    readonly retryable?: boolean;
    readonly stage?: string;
    readonly code?: string;
    readonly requiredScopes?: readonly string[];
    readonly capabilities?: Readonly<Record<string, unknown>>;
}

const parseJsonRecord = (raw: unknown): Record<string, unknown> | undefined => {
    if (isRecord(raw)) return raw;
    if (typeof raw !== "string") return undefined;
    const trimmed = raw.trim();
    if (!trimmed.startsWith("{")) return undefined;
    try {
        const parsed: unknown = JSON.parse(trimmed);
        return isRecord(parsed) ? parsed : undefined;
    } catch {
        return undefined;
    }
};

const looksLikeProblemRecord = (rec: Record<string, unknown> | undefined): boolean =>
    rec !== undefined &&
    (typeof rec.type === "string" || typeof rec.detail === "string" || typeof rec.title === "string");

const extractProblemRecord = (err: unknown, depth = 0): Record<string, unknown> | undefined => {
    if (!isRecord(err)) return undefined;
    if (isRecord(err.problem)) {
        return err.problem;
    }
    const dataRec = isRecord(err.data) ? err.data : undefined;
    if (dataRec !== undefined) {
        if (isRecord(dataRec.problem)) {
            return dataRec.problem;
        }
        if (looksLikeProblemRecord(dataRec)) {
            return dataRec;
        }
        const parsedDataBody = parseJsonRecord(dataRec.body);
        if (parsedDataBody !== undefined && looksLikeProblemRecord(parsedDataBody)) {
            return parsedDataBody;
        }
    }
    const parsedBody = parseJsonRecord(err.body);
    if (parsedBody !== undefined && looksLikeProblemRecord(parsedBody)) {
        return parsedBody;
    }
    if (looksLikeProblemRecord(err)) {
        return err;
    }
    if (depth < 1 && err.cause !== undefined) {
        return extractProblemRecord(err.cause, depth + 1);
    }
    return undefined;
};

/**
 * {§cli-problems-and-notices} Extracts a structured RFC 9457 ProblemDetails record from
 * a `ClientCliError`, ACP JSON-RPC `RequestError`, HTTP `HttpResponseError` (including JSON `body`),
 * or raw Problem object, preserving `detail`, `diagnostic`, `recovery`, and authorization fields.
 */
export const extractActionProblem = (err: unknown): ExtractedActionProblem | null => {
    const prob = extractProblemRecord(err);
    if (prob === undefined) return null;
    const rec = isRecord(err) ? err : undefined;
    const dataRec = rec !== undefined && isRecord(rec.data) ? rec.data : undefined;
    const hasProblemIdentity =
        typeof prob.type === "string" ||
        typeof prob.status === "number" ||
        typeof prob.detail === "string" ||
        typeof prob.title === "string";
    if (!hasProblemIdentity) return null;

    const status =
        typeof prob.status === "number"
            ? prob.status
            : typeof dataRec?.status === "number"
              ? dataRec.status
              : typeof rec?.status === "number"
                ? rec.status
                : 500;
    const cleanDetail = typeof prob.detail === "string" ? prob.detail.trim() : "";
    const cleanTitle = typeof prob.title === "string" ? prob.title.trim() : "";
    const cleanMessage = typeof rec?.message === "string" ? rec.message.trim() : "";
    const detail =
        cleanDetail.length > 0
            ? cleanDetail
            : cleanTitle.length > 0
              ? cleanTitle
              : cleanMessage.length > 0
                ? cleanMessage
                : `Request failed (HTTP ${String(status)}).`;
    const diagnostic =
        typeof prob.diagnostic === "string" && prob.diagnostic.trim().length > 0
            ? prob.diagnostic.trim()
            : undefined;
    const recovery =
        typeof prob.recovery === "string" && prob.recovery.trim().length > 0
            ? prob.recovery.trim()
            : undefined;
    const requiredScopes = Array.isArray(prob.requiredScopes)
        ? prob.requiredScopes.filter((s): s is string => typeof s === "string" && s.length > 0)
        : undefined;

    return {
        type: typeof prob.type === "string" ? prob.type : "https://problems.plurnk.xyz/client/error",
        title: cleanTitle.length > 0 ? cleanTitle : "Request failed",
        status,
        detail,
        ...(diagnostic !== undefined ? { diagnostic } : {}),
        ...(recovery !== undefined ? { recovery } : {}),
        ...(typeof prob.retryable === "boolean" ? { retryable: prob.retryable } : {}),
        ...(typeof prob.stage === "string" && prob.stage.length > 0 ? { stage: prob.stage } : {}),
        ...(typeof prob.code === "string" && prob.code.length > 0 ? { code: prob.code } : {}),
        ...(requiredScopes !== undefined && requiredScopes.length > 0 ? { requiredScopes } : {}),
        ...(isRecord(prob.capabilities) ? { capabilities: prob.capabilities } : {}),
    };
};

export const formatActionErrorDetail = (err: unknown): string => {
    const rec = isRecord(err) ? err : undefined;
    const nestedProblem = extractProblemRecord(err);
    const cleanDetail =
        typeof nestedProblem?.detail === "string" ? nestedProblem.detail.trim() : "";
    const cleanMessage =
        typeof rec?.message === "string" ? rec.message.trim() : "";
    const cleanTitle =
        typeof nestedProblem?.title === "string" ? nestedProblem.title.trim() : "";
    const baseDetail =
        cleanDetail.length > 0
            ? cleanDetail
            : cleanMessage.length > 0
              ? cleanMessage
              : cleanTitle.length > 0
                ? cleanTitle
                : String(err);
    const diagnostic =
        typeof nestedProblem?.diagnostic === "string" && nestedProblem.diagnostic.trim().length > 0
            ? nestedProblem.diagnostic.trim()
            : undefined;
    const rawRecovery =
        typeof nestedProblem?.recovery === "string" && nestedProblem.recovery.trim().length > 0
            ? nestedProblem.recovery.trim()
            : undefined;
    const recovery =
        rawRecovery !== undefined &&
        rawRecovery.startsWith("(") &&
        rawRecovery.endsWith(")") &&
        rawRecovery.length > 2
            ? rawRecovery.slice(1, -1).trim()
            : rawRecovery;
    let out = baseDetail;
    if (diagnostic !== undefined && !out.toLowerCase().includes(diagnostic.toLowerCase())) {
        out = `${out} — ${diagnostic}`;
    }
    if (
        recovery !== undefined &&
        recovery.length > 0 &&
        !out.toLowerCase().includes(recovery.toLowerCase())
    ) {
        out =
            recovery.endsWith(".") || out.endsWith(")")
                ? `${out} — ${recovery}`
                : `${out} (${recovery})`;
    }
    return out;
};
