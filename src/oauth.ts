// Loopback OAuth callback reception for MCP authorization ({§cli-configuration-source}).

import type { ChildProcess } from "node:child_process";
import { addAbortListener, once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

/** A begin result that opens a browser; any other shape is returned as the outcome. */
interface Authorizing {
    readonly authorization: { readonly url: string };
}

export interface AuthorizationRequest<B> {
    readonly redirectUrl?: string;
    readonly begin: (redirectUrl: string) => Promise<B>;
}

export interface ReceptionOptions {
    readonly signal: AbortSignal;
    readonly write: (text: string) => void;
    readonly openBrowser?: (url: string) => Promise<ChildProcess | void>;
    /** What the browser is told once the callback was accepted. */
    readonly accepted?: string;
}

const hasAuthorizationUrl = (value: object): value is Authorizing => {
    const auth = (value as { authorization?: unknown }).authorization;
    return (
        auth !== null &&
        typeof auth === "object" &&
        typeof (auth as { url?: unknown }).url === "string"
    );
};

// {§cli-configuration-source} Only reception belongs here: whoever begins the authorization validates
// and exchanges the grant.
export const createOAuthTimeoutSignal = (
    timeoutMs: number,
    message: string,
    outerSignal?: AbortSignal,
): { readonly signal: AbortSignal; readonly dispose: () => void } => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
        controller.abort(new Error(message));
    }, timeoutMs);
    timer.unref?.();
    return {
        signal: outerSignal === undefined ? controller.signal : AbortSignal.any([outerSignal, controller.signal]),
        dispose: () => {
            clearTimeout(timer);
        },
    };
};

export const receiveAuthorization = async <B extends object, C extends object>(
    request: AuthorizationRequest<B>,
    complete: (callbackUrl: string) => Promise<C>,
    {
        signal,
        write,
        openBrowser = async (url) => (await import("open")).default(url),
        accepted = "Sign-in accepted; tools awaiting activation. You may close this window.",
    }: ReceptionOptions,
): Promise<Exclude<B, Authorizing> | C> => {
    signal.throwIfAborted();
    // RFC 8252 §7.3: bind an OS-assigned loopback port before requesting authorization.
    const redirect = new URL(request.redirectUrl ?? "http://127.0.0.1:0/callback");
    if (
        redirect.protocol !== "http:" ||
        !["127.0.0.1", "[::1]"].includes(redirect.hostname) ||
        (request.redirectUrl !== undefined && redirect.port === "0") ||
        redirect.username ||
        redirect.password ||
        redirect.hash
    ) {
        throw new Error(
            "Automatic OAuth reception requires an HTTP loopback IP redirect with a usable port. Submit the callback URL directly for other redirects.",
        );
    }
    let state: string | undefined;
    const completed = Promise.withResolvers<C>();
    let consumed = false;
    const browserObservers = new DisposableStack();
    const browserFailed = (cause: unknown): void => {
        if (browserObservers.disposed) return;
        const message = cause instanceof Error ? cause.message : String(cause);
        try {
            write(
                `  Could not open the browser: ${message}. Open the authorization URL above on this machine.\n`,
            );
        } catch (error) {
            completed.reject(error);
        }
    };
    const browserExited = (code: number | null, exitSignal: NodeJS.Signals | null): void => {
        if (code !== 0) browserFailed(new Error(`launcher exited ${exitSignal ?? code}`));
    };
    const server = createServer((req, response) => {
        response.setHeader("content-type", "text/plain; charset=utf-8");
        response.setHeader("cache-control", "no-store");
        response.setHeader("referrer-policy", "no-referrer");
        if (req.method !== "GET") {
            response.writeHead(405).end();
            return;
        }
        if (
            state === undefined ||
            req.headers.host !== redirect.host ||
            !req.url?.startsWith("/") ||
            req.url.startsWith("//")
        ) {
            response.writeHead(400).end();
            return;
        }
        const callback = URL.parse(req.url, redirect.href);
        if (callback === null || callback.origin !== redirect.origin) {
            response.writeHead(400).end();
            return;
        }
        if (callback.pathname !== redirect.pathname) {
            response.writeHead(404).end();
            return;
        }
        const parameters = callback.searchParams;
        const ambiguous = [...new Set(parameters.keys())].some(
            (key) => parameters.getAll(key).length !== 1,
        );
        const responseCount = Number(parameters.has("code")) + Number(parameters.has("error"));
        const changedQuery = [...redirect.searchParams].some(
            ([key, value]) => parameters.get(key) !== value,
        );
        if (
            ambiguous ||
            changedQuery ||
            parameters.get("state") !== state ||
            responseCount !== 1 ||
            parameters.get("code") === "" ||
            parameters.get("error") === ""
        ) {
            response.writeHead(400).end();
            return;
        }
        if (consumed) {
            response.writeHead(409).end();
            return;
        }
        consumed = true;
        void Promise.resolve()
            .then(() => complete(callback.href))
            .then(
                (result) => response.end(accepted, () => completed.resolve(result)),
                (cause: unknown) =>
                    response
                        .writeHead(400)
                        .end(
                            "Authorization could not be completed. Return to the client for details.",
                            () => completed.reject(cause),
                        ),
            );
    });
    const abort = addAbortListener(signal, () => completed.reject(signal.reason));
    const failed = (error: Error): void => completed.reject(error);
    server.on("error", failed);
    try {
        const listening = once(server, "listening", { signal });
        server.listen({
            port: redirect.port.length === 0 ? 80 : Number(redirect.port),
            host: redirect.hostname.replace(/^\[|\]$/gu, ""),
            signal,
        });
        // Observe completion failures even while binding; occupied ports must not leave a rejection behind.
        await Promise.race([listening, completed.promise]);
        if (request.redirectUrl === undefined) {
            redirect.port = String((server.address() as AddressInfo).port);
        }
        const redirectUri = request.redirectUrl ?? redirect.href;
        const begun = await Promise.race([request.begin(redirectUri), completed.promise]);
        signal.throwIfAborted();
        if (!hasAuthorizationUrl(begun)) return begun as Exclude<B, Authorizing>;
        const { url } = begun.authorization;
        const authorization = new URL(url);
        const states = authorization.searchParams.getAll("state");
        const redirects = authorization.searchParams.getAll("redirect_uri");
        if (
            states.length !== 1 ||
            states[0]!.length === 0 ||
            redirects.length !== 1 ||
            redirects[0] !== redirectUri
        ) {
            throw new Error("MCP authorization must supply one state and the bound redirect_uri.");
        }
        if (
            authorization.protocol !== "https:" &&
            !(
                authorization.protocol === "http:" &&
                ["127.0.0.1", "[::1]", "localhost"].includes(authorization.hostname)
            )
        ) {
            throw new Error("OAuth authorization must use HTTPS (or HTTP loopback).");
        }
        state = states[0]!;
        write(`  authorization required: ${authorization.href}\n`);
        const opening = Promise.resolve()
            .then(() => openBrowser(authorization.href))
            .then((child) => {
                if (child === undefined || browserObservers.disposed) return;
                if (child.exitCode !== null || child.signalCode !== null) {
                    browserExited(child.exitCode, child.signalCode);
                } else {
                    child.once("close", browserExited);
                    browserObservers.defer(() => child.off("close", browserExited));
                }
            }, browserFailed);
        const [result] = await Promise.all([completed.promise, opening]);
        return result;
    } finally {
        browserObservers.dispose();
        abort[Symbol.dispose]();
        server.off("error", failed);
        server.closeAllConnections();
        if (server.listening) {
            await new Promise<void>((resolve, reject) =>
                server.close((error) => (error ? reject(error) : resolve())),
            );
        }
    }
};
