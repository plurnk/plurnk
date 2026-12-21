import assert from "node:assert/strict";
import { createHash, createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Writable } from "node:stream";
import { test } from "node:test";
import { createNodeHttpHandler } from "@agentclientprotocol/sdk/experimental/node";
import { AcpServer } from "@agentclientprotocol/sdk/experimental/server";
import {
    agent as createAcpAgent,
    methods,
    PROTOCOL_VERSION,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type { McpOAuthCompletionResult } from "@plurnk/plurnk-contracts";
import { AcpClient } from "./acp-client.ts";
import Credential, { resolveWorkloadSigningKeyPath, toHttpOrigin } from "./credential.ts";
import { receiveAuthorization as beginAndReceive } from "./oauth.ts";
import { executeFamilyCommand } from "./repl-commands.ts";

const accepted: McpOAuthCompletionResult = { status: 202, alias: "fixture" };
const receiveAuthorization = (
    url: string,
    complete: (url: string) => Promise<unknown>,
    options: Parameters<typeof beginAndReceive>[2],
) =>
    beginAndReceive(
        {
            redirectUrl: new URL(url).searchParams.get("redirect_uri") ?? undefined,
            begin: async () => ({ status: 202, alias: "fixture", authorization: { url } }),
        },
        async (cbUrl) => {
            await complete(cbUrl);
            return accepted;
        },
        options,
    );

const redirectUrl = async (host = "127.0.0.1"): Promise<string> => {
    const server = createServer();
    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, host, resolve);
    });
    const { port } = server.address() as AddressInfo;
    await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
    );
    return `http://${host.includes(":") ? `[${host}]` : host}:${port}/callback`;
};

const authorizationUrl = (redirect: string): string => {
    const url = new URL("https://identity.example/authorize");
    url.searchParams.set("redirect_uri", redirect);
    url.searchParams.set("state", "expected-state");
    return url.href;
};

const callbackUrl = (redirect: string): string => {
    const url = new URL(redirect);
    url.searchParams.set("code", "private-code");
    url.searchParams.set("state", "expected-state");
    url.searchParams.set("iss", "https://identity.example");
    return url.href;
};

const noBrowserFailure = (message: string): void => {
    if (!message.startsWith("  authorization required: ")) assert.fail(message);
};

test("{§cli-configuration-source} an ephemeral callback is bound before OAuth begins and is closed afterward", async () => {
    let redirect = "";
    const result = await beginAndReceive(
        {
            begin: async (bound) => {
                redirect = bound;
                assert.equal(new URL(bound).hostname, "127.0.0.1");
                assert.notEqual(new URL(bound).port, "0");
                assert.equal(
                    (await fetch(bound)).status,
                    400,
                    "the bound listener cannot accept a callback before the state exists",
                );
                return { status: 202, alias: "fixture", authorization: { url: authorizationUrl(bound) } };
            },
        },
        async (url) => {
            assert.equal(url, callbackUrl(redirect));
            return accepted;
        },
        {
            signal: AbortSignal.timeout(2_000),
            write: noBrowserFailure,
            openBrowser: async () => {
                assert.equal((await fetch(callbackUrl(redirect))).status, 200);
            },
        },
    );
    assert.deepEqual(result, accepted);
    await assert.rejects(fetch(redirect), /fetch failed/u);
});

test("{§cli-configuration-source} accepted and already-active begin results close reception without opening consent", async () => {
    for (const begun of [
        { status: 200, alias: "fixture" },
        { status: 202, alias: "fixture" },
    ] as const) {
        let redirect = "";
        const result = await beginAndReceive(
            {
                begin: async (bound) => {
                    redirect = bound;
                    return begun;
                },
            },
            async () => assert.fail("no grant to exchange"),
            {
                signal: AbortSignal.timeout(2_000),
                write: () => assert.fail("no consent URL"),
                openBrowser: async () => assert.fail("no browser for active or accepted sign-in"),
            },
        );
        assert.deepEqual(result, begun);
        await assert.rejects(fetch(redirect), /fetch failed/u);
    }
});

test("{§cli-configuration-source} failed or cancelled preparation closes its already-bound listener", async () => {
    for (const cancel of [false, true]) {
        let redirect = "";
        const controller = new AbortController();
        const failure = new Error("preparation stopped");
        await assert.rejects(
            beginAndReceive(
                {
                    begin: async (bound) => {
                        redirect = bound;
                        if (!cancel) throw failure;
                        controller.abort(failure);
                        return new Promise(() => {});
                    },
                },
                async () => assert.fail("no callback"),
                {
                    signal: controller.signal,
                    write: noBrowserFailure,
                    openBrowser: async () => assert.fail("no browser"),
                },
            ),
            (error) => error === failure,
        );
        await assert.rejects(fetch(redirect), /fetch failed/u);
    }
});

test("{§cli-configuration-source} a configured redirect retains its exact registration spelling", async () => {
    const redirect = new URL(await redirectUrl()).origin;
    await beginAndReceive(
        {
            redirectUrl: redirect,
            begin: async (bound) => {
                assert.equal(bound, redirect, "binding a listener does not rewrite an explicitly registered URI");
                return { status: 202, alias: "fixture", authorization: { url: authorizationUrl(redirect) } };
            },
        },
        async () => accepted,
        {
            signal: AbortSignal.timeout(2_000),
            write: noBrowserFailure,
            openBrowser: async () => {
                assert.equal((await fetch(callbackUrl(redirect))).status, 200);
            },
        },
    );
});

test("{§cli-configuration-source} listener precedes browser launch and forwards one complete callback", async () => {
    const redirect = await redirectUrl();
    const received: string[] = [];
    const completed = accepted;
    let browserResponse: Response | undefined;
    const result = await receiveAuthorization(
        authorizationUrl(redirect),
        async (url) => {
            received.push(url);
            return completed;
        },
        {
            signal: AbortSignal.timeout(2_000),
            write: noBrowserFailure,
            openBrowser: async (url) => {
                assert.equal(url, authorizationUrl(redirect));
                browserResponse = await fetch(callbackUrl(redirect));
            },
        },
    );
    assert.deepEqual(result, completed);
    assert.deepEqual(received, [callbackUrl(redirect)]);
    assert.equal(browserResponse?.status, 200);
    const message = await browserResponse!.text();
    assert.match(message, /Sign-in accepted; tools awaiting activation/u);
    assert.doesNotMatch(message, /private-code|expected-state/u);
    await assert.rejects(fetch(redirect), /fetch failed/u, "listener closed");
});

test("{§cli-configuration-source} unrelated, forged and ambiguous requests cannot consume the callback", async () => {
    const redirect = await redirectUrl();
    const received: string[] = [];
    await receiveAuthorization(
        authorizationUrl(redirect),
        async (url) => {
            received.push(url);
        },
        {
            signal: AbortSignal.timeout(2_000),
            write: noBrowserFailure,
            openBrowser: async () => {
                for (const [url, status] of [
                    [redirect.replace("/callback", "/favicon.ico"), 404],
                    [`${redirect}?state=wrong&code=x`, 400],
                    [`${callbackUrl(redirect)}&state=other`, 400],
                    [`${callbackUrl(redirect)}&code=other`, 400],
                    [`${callbackUrl(redirect)}&iss=other`, 400],
                    [`${callbackUrl(redirect)}&error=access_denied`, 400],
                ] as const) {
                    assert.equal((await fetch(url)).status, status, url);
                }
                assert.equal((await fetch(callbackUrl(redirect), { method: "POST" })).status, 405);
                const hostStatus = await new Promise<number>((resolve, reject) => {
                    const req = request(
                        callbackUrl(redirect),
                        { headers: { Host: "attacker.example" } },
                        (res) => {
                            res.resume();
                            resolve(res.statusCode!);
                        },
                    );
                    req.on("error", reject).end();
                });
                assert.equal(hostStatus, 400);
                for (const path of [
                    "/\\[invalid]/",
                    "/\\attacker.example/callback?state=expected-state&code=x",
                ]) {
                    const status = await new Promise<number>((resolve, reject) => {
                        const req = request(redirect, { path }, (res) => {
                            res.resume();
                            resolve(res.statusCode!);
                        });
                        req.on("error", reject).end();
                    });
                    assert.equal(status, 400, path);
                }
                assert.equal(received.length, 0);
                assert.equal((await fetch(callbackUrl(redirect))).status, 200);
            },
        },
    );
    assert.deepEqual(received, [callbackUrl(redirect)]);
});

test("{§cli-configuration-source} duplicate callbacks never invoke completion twice", async () => {
    const redirect = await redirectUrl();
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    let calls = 0;
    await receiveAuthorization(
        authorizationUrl(redirect),
        async () => {
            calls++;
            started.resolve();
            await finish.promise;
        },
        {
            signal: AbortSignal.timeout(2_000),
            write: noBrowserFailure,
            openBrowser: async () => {
                const first = fetch(callbackUrl(redirect));
                await started.promise;
                assert.equal((await fetch(callbackUrl(redirect))).status, 409);
                finish.resolve();
                assert.equal((await first).status, 200);
            },
        },
    );
    assert.equal(calls, 1);
});

test("{§cli-configuration-source} daemon rejection reaches the caller unchanged and never shows success", async () => {
    const redirect = await redirectUrl();
    const problem = new Error("daemon rejected issuer");
    await assert.rejects(
        receiveAuthorization(
            authorizationUrl(redirect),
            async () => {
                throw problem;
            },
            {
                signal: AbortSignal.timeout(2_000),
                write: noBrowserFailure,
                openBrowser: async () => {
                    const response = await fetch(callbackUrl(redirect));
                    assert.equal(response.status, 400);
                    assert.doesNotMatch(
                        await response.text(),
                        /authorized|private-code|daemon rejected issuer/u,
                    );
                },
            },
        ),
        (error: unknown) => error === problem,
    );
    await assert.rejects(fetch(redirect), /fetch failed/u);
});

test("{§cli-configuration-source} absent browser reports its failure and still permits manual navigation", async () => {
    const redirect = await redirectUrl();
    const notices: string[] = [];
    let navigation: Promise<Response> | undefined;
    await receiveAuthorization(authorizationUrl(redirect), async () => "ok", {
        signal: AbortSignal.timeout(2_000),
        openBrowser: async () => {
            throw new Error("no desktop session");
        },
        write: (message) => {
            notices.push(message);
            if (message.includes("no desktop session")) navigation = fetch(callbackUrl(redirect));
        },
    });
    assert.equal((await navigation)?.status, 200);
    assert.match(notices.join(""), /no desktop session/u);
    assert.doesNotMatch(notices.join(""), /private-code/u);
});

test("{§cli-configuration-source} cancellation closes the listener without authorizing", async () => {
    const redirect = await redirectUrl();
    const controller = new AbortController();
    const reason = new Error("cancelled by fixture");
    await assert.rejects(
        receiveAuthorization(authorizationUrl(redirect), async () => assert.fail("must not complete"), {
            signal: controller.signal,
            write: () => {},
            openBrowser: async () => {
                controller.abort(reason);
            },
        }),
        (error: unknown) => error === reason,
    );
    await assert.rejects(fetch(redirect), /fetch failed/u);
});

test("{§cli-configuration-source} cancellation while binding cannot leave a late listener", async () => {
    const redirect = await redirectUrl();
    const controller = new AbortController();
    const reason = new Error("cancelled while binding");
    const pending = receiveAuthorization(
        authorizationUrl(redirect),
        async () => assert.fail("must not complete"),
        {
            signal: controller.signal,
            write: noBrowserFailure,
            openBrowser: async () => assert.fail("must not open"),
        },
    );
    controller.abort(reason);
    await assert.rejects(
        pending,
        (error: unknown) => error === reason || (error instanceof Error && error.cause === reason),
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    await assert.rejects(fetch(redirect), /fetch failed/u);
});

test("{§cli-configuration-source} IPv6 loopback preserves the registered redirect query", async (t) => {
    let redirect: string;
    try {
        redirect = `${await redirectUrl("::1")}?tenant=one`;
    } catch (error) {
        if (
            (error as NodeJS.ErrnoException).code !== "EAFNOSUPPORT" &&
            (error as NodeJS.ErrnoException).code !== "EADDRNOTAVAIL"
        ) {
            throw error;
        }
        t.skip("IPv6 loopback is unavailable");
        return;
    }
    const received: string[] = [];
    await receiveAuthorization(
        authorizationUrl(redirect),
        async (url) => {
            received.push(url);
        },
        {
            signal: AbortSignal.timeout(2_000),
            write: noBrowserFailure,
            openBrowser: async () => {
                assert.equal(
                    (await fetch(callbackUrl(redirect).replace("tenant=one", "tenant=other"))).status,
                    400,
                );
                assert.equal(received.length, 0);
                assert.equal((await fetch(callbackUrl(redirect))).status, 200);
            },
        },
    );
    assert.deepEqual(received, [callbackUrl(redirect)]);
});

test("{§cli-configuration-source} invalid redirect or state never opens the browser", async () => {
    for (const redirect of [
        "https://client.example/callback",
        "http://0.0.0.0:9876/callback",
        "http://localhost:9876/callback",
        "http://127.0.0.1:0/callback",
        "http://user@127.0.0.1:9876/callback",
    ]) {
        await assert.rejects(
            receiveAuthorization(authorizationUrl(redirect), async () => assert.fail(), {
                signal: AbortSignal.timeout(2_000),
                write: () => {},
                openBrowser: async () => assert.fail("must not open"),
            }),
            /loopback|redirect/u,
            redirect,
        );
    }
    await assert.rejects(
        receiveAuthorization("https://identity.example/authorize", async () => assert.fail(), {
            signal: AbortSignal.timeout(2_000),
            write: () => {},
            openBrowser: async () => assert.fail(),
        }),
        /state|redirect/u,
    );
});

test("{§cli-configuration-source} an occupied port fails without opening a browser or closing the other listener", async (t) => {
    const occupied = createServer((_req, res) => res.end("other service"));
    await new Promise<void>((resolve) => occupied.listen(0, "127.0.0.1", resolve));
    t.after(() =>
        new Promise<void>((resolve) => {
            occupied.closeAllConnections();
            occupied.close(() => resolve());
        }),
    );
    const { port } = occupied.address() as AddressInfo;
    const redirect = `http://127.0.0.1:${port}/callback`;
    await assert.rejects(
        receiveAuthorization(authorizationUrl(redirect), async () => assert.fail(), {
            signal: AbortSignal.timeout(2_000),
            write: noBrowserFailure,
            openBrowser: async () => assert.fail("must not open"),
        }),
        { code: "EADDRINUSE" },
    );
    assert.equal(await (await fetch(redirect)).text(), "other service");
});

test("{§cli-configuration-source} a deadline closes reception even if the browser opener never settles", async () => {
    const redirect = await redirectUrl();
    await assert.rejects(
        receiveAuthorization(authorizationUrl(redirect), async () => assert.fail(), {
            signal: AbortSignal.timeout(30),
            write: noBrowserFailure,
            openBrowser: () => new Promise(() => {}),
        }),
        { name: "TimeoutError" },
    );
    await assert.rejects(fetch(redirect), /fetch failed/u);
});

test("{§cli-configuration-source} an OAuth error remains a complete callback for daemon issuer validation", async () => {
    const redirect = await redirectUrl();
    const denied = `${redirect}?state=expected-state&error=access_denied&iss=https%3A%2F%2Fidentity.example`;
    let received: string | undefined;
    const problem = new Error("authorization denied");
    await assert.rejects(
        receiveAuthorization(
            authorizationUrl(redirect),
            async (url) => {
                received = url;
                throw problem;
            },
            {
                signal: AbortSignal.timeout(2_000),
                write: noBrowserFailure,
                openBrowser: async () => {
                    assert.equal((await fetch(denied)).status, 400);
                },
            },
        ),
        (error: unknown) => error === problem,
    );
    assert.equal(received, denied);
});

test("{§cli-configuration-source} executeFamilyCommand routes mcp oauth <alias> [callback-url] to begin and complete actions", async () => {
    const calls: Array<{ readonly kind: string; readonly params: Record<string, unknown> }> = [];
    let boundRedirect = "";
    const fakeClient = {
        action: async (kind: string, params: Record<string, unknown>) => {
            calls.push({ kind, params });
            if (kind === "workspace.mcp.list") {
                return {
                    definitions: [
                        {
                            alias: "gitea",
                            state: "authorization-required",
                            definition: { type: "streamable-http", url: "https://gitea.example/mcp" },
                        },
                        {
                            alias: "ready",
                            state: "active",
                            definition: { type: "streamable-http", url: "https://ready.example/mcp" },
                        },
                    ],
                };
            }
            if (kind === "workspace.mcp.oauth.begin") {
                boundRedirect = String(params.redirectUrl);
                return {
                    status: 202,
                    alias: String(params.alias),
                    authorization: { url: authorizationUrl(boundRedirect) },
                };
            }
            if (kind === "workspace.mcp.oauth.complete") {
                return { status: 202, alias: String(params.alias) };
            }
            throw new Error(`Unexpected action ${kind}`);
        },
    } as unknown as AcpClient;

    const captureIo = (opts?: {
        json?: boolean;
        openBrowser?: (url: string) => Promise<void>;
    }) => {
        const out: string[] = [];
        const err: string[] = [];
        const problems: Array<Record<string, unknown>> = [];
        const stdout = new Writable({
            write(chunk, _enc, cb) {
                out.push(String(chunk));
                cb();
            },
        });
        const stderr = new Writable({
            write(chunk, _enc, cb) {
                err.push(String(chunk));
                cb();
            },
        });
        return {
            out,
            err,
            problems,
            io: {
                ...(opts?.json !== undefined ? { json: opts.json } : {}),
                stdout,
                stderr,
                oauthTimeoutMs: 2_000,
                ...(opts?.openBrowser !== undefined ? { openBrowser: opts.openBrowser } : {}),
                onError: (problem: Record<string, unknown>) => {
                    problems.push(problem);
                },
            },
        };
    };

    // 1. Direct callback submission (2 arguments)
    {
        const c = captureIo();
        await executeFamilyCommand(
            fakeClient,
            "mcp",
            ["oauth", "gitea", "http://127.0.0.1:9999/cb?code=abc&state=xyz"],
            { workspace: "alpha" },
            "/tmp",
            c.io,
        );
        assert.deepEqual(calls, [
            {
                kind: "workspace.mcp.oauth.complete",
                params: { alias: "gitea", callbackUrl: "http://127.0.0.1:9999/cb?code=abc&state=xyz" },
            },
        ]);
        assert.equal(c.out.join(""), "  gitea: Sign-in accepted; tools awaiting activation.\n");
        assert.equal(c.problems.length, 0);
    }

    // 2. Automatic loopback OAuth reception (1 argument)
    calls.length = 0;
    {
        const c = captureIo({
            openBrowser: async () => {
                const res = await fetch(callbackUrl(boundRedirect));
                assert.equal(res.status, 200);
            },
        });
        await executeFamilyCommand(fakeClient, "mcp", ["oauth", "gitea"], { workspace: "alpha" }, "/tmp", c.io);
        assert.equal(calls.length, 3);
        assert.equal(calls[0]?.kind, "workspace.mcp.list");
        assert.equal(calls[1]?.kind, "workspace.mcp.oauth.begin");
        assert.equal(calls[1]?.params.alias, "gitea");
        assert.equal(calls[2]?.kind, "workspace.mcp.oauth.complete");
        assert.deepEqual(calls[2]?.params, {
            alias: "gitea",
            callbackUrl: callbackUrl(boundRedirect),
        });
        assert.match(c.out.join(""), /authorization required: https:\/\/identity\.example\/authorize/u);
        assert.match(c.out.join(""), /gitea: Sign-in accepted; tools awaiting activation\./u);
    }

    // 3. Already active server needs no browser or callback submission
    calls.length = 0;
    {
        const c = captureIo({
            openBrowser: async () => assert.fail("must not open browser for active server"),
        });
        await executeFamilyCommand(fakeClient, "mcp", ["oauth", "ready"], { workspace: "alpha" }, "/tmp", c.io);
        assert.deepEqual(calls, [{ kind: "workspace.mcp.list", params: {} }]);
        assert.equal(c.out.join(""), "  authorized: ready (active)\n");
    }

    // 4. Usage errors on missing alias or extra arguments (surface-aware across repl vs cli)
    calls.length = 0;
    for (const badArgs of [["oauth"], ["oauth", "gitea", "cb", "extra"], ["oauth", "gitea", ""]]) {
        const c = captureIo();
        await executeFamilyCommand(fakeClient, "mcp", badArgs, { workspace: "alpha" }, "/tmp", c.io);
        assert.equal(calls.length, 0);
        assert.equal(c.problems.length, 1);
        assert.match(String(c.problems[0]?.detail), /usage: \/mcp oauth <alias> \[callback-url\]/u);

        const cCli = captureIo();
        await executeFamilyCommand(fakeClient, "mcp", badArgs, { workspace: "alpha" }, "/tmp", {
            ...cCli.io,
            surface: "cli",
        });
        assert.equal(cCli.problems.length, 1);
        assert.match(String(cCli.problems[0]?.detail), /usage: plurnk mcp oauth <alias> \[callback-url\]/u);
    }
});

test("{§cli-problems-and-notices} Credential.login registers RFC 7591 public client, completes PKCE S256 grant, persists 0600 grants.json, refreshes expired tokens, and revokes on logout", async (t) => {
    const tmpState = mkdtempSync(join(tmpdir(), "plurnk-grants-test-"));
    t.after(() => rmSync(tmpState, { recursive: true, force: true }));

    let registeredClientId = "";
    let issuedChallenge = "";
    let revokedToken = "";
    let refreshCalls = 0;

    const oauthServer = createServer((req, res) => {
        const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
        const issuer = `http://${req.headers.host}`;
        if (req.method === "GET" && url.pathname === "/.well-known/oauth-protected-resource") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ resource: issuer, authorization_servers: [issuer] }));
            return;
        }
        if (req.method === "GET" && url.pathname === "/.well-known/oauth-authorization-server") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
                JSON.stringify({
                    issuer,
                    authorization_endpoint: `${issuer}/oauth/authorize`,
                    token_endpoint: `${issuer}/oauth/token`,
                    revocation_endpoint: `${issuer}/oauth/revoke`,
                    registration_endpoint: `${issuer}/oauth/register`,
                }),
            );
            return;
        }
        if (req.method === "POST" && url.pathname === "/oauth/register") {
            let body = "";
            req.on("data", (c) => {
                body += String(c);
            });
            req.on("end", () => {
                const parsed = JSON.parse(body) as { redirect_uris: string[]; token_endpoint_auth_method: string };
                assert.equal(parsed.token_endpoint_auth_method, "none");
                registeredClientId = "pub-client-1";
                res.writeHead(201, { "content-type": "application/json" });
                res.end(JSON.stringify({ client_id: registeredClientId, redirect_uris: parsed.redirect_uris }));
            });
            return;
        }
        if (req.method === "POST" && url.pathname === "/oauth/token") {
            let body = "";
            req.on("data", (c) => {
                body += String(c);
            });
            req.on("end", () => {
                const form = new URLSearchParams(body);
                const grantType = form.get("grant_type");
                assert.equal(form.get("client_id"), registeredClientId);
                if (grantType === "authorization_code") {
                    assert.equal(form.get("code"), "auth-code-123");
                    const verifier = form.get("code_verifier") ?? "";
                    const expectedChallenge = createHash("sha256").update(verifier).digest("base64url");
                    assert.equal(expectedChallenge, issuedChallenge);
                    res.writeHead(200, { "content-type": "application/json" });
                    res.end(
                        JSON.stringify({
                            access_token: "initial-access-token",
                            refresh_token: "initial-refresh-token",
                            expires_in: 1,
                        }),
                    );
                    return;
                }
                if (grantType === "refresh_token") {
                    refreshCalls += 1;
                    assert.equal(form.get("refresh_token"), "initial-refresh-token");
                    res.writeHead(200, { "content-type": "application/json" });
                    res.end(
                        JSON.stringify({
                            access_token: "rotated-access-token",
                            refresh_token: "rotated-refresh-token",
                            expires_in: 3600,
                        }),
                    );
                    return;
                }
                res.writeHead(400, { "content-type": "application/json" });
                res.end(JSON.stringify({ error: "unsupported_grant_type" }));
            });
            return;
        }
        if (req.method === "POST" && url.pathname === "/oauth/revoke") {
            let body = "";
            req.on("data", (c) => {
                body += String(c);
            });
            req.on("end", () => {
                const form = new URLSearchParams(body);
                revokedToken = form.get("token") ?? "";
                res.writeHead(200).end();
            });
            return;
        }
        res.writeHead(404).end();
    });

    await new Promise<void>((resolve) => oauthServer.listen(0, "127.0.0.1", resolve));
    t.after(() =>
        new Promise<void>((resolve) => {
            oauthServer.closeAllConnections();
            oauthServer.close(() => resolve());
        }),
    );
    const { port } = oauthServer.address() as AddressInfo;
    const acpUrl = `http://127.0.0.1:${port}/acp`;

    const cred = new Credential({ XDG_STATE_HOME: tmpState });
    const grant = await cred.login(acpUrl, {
        signal: AbortSignal.timeout(5_000),
        write: () => {},
        openBrowser: async (authUrlStr) => {
            const authUrl = new URL(authUrlStr);
            issuedChallenge = authUrl.searchParams.get("code_challenge") ?? "";
            assert.equal(authUrl.searchParams.get("code_challenge_method"), "S256");
            const redirectUri = authUrl.searchParams.get("redirect_uri")!;
            const state = authUrl.searchParams.get("state")!;
            const cb = new URL(redirectUri);
            cb.searchParams.set("code", "auth-code-123");
            cb.searchParams.set("state", state);
            const res = await fetch(cb.href);
            assert.equal(res.status, 200);
        },
    });

    assert.equal(grant.accessToken, "initial-access-token");
    assert.equal(grant.refreshToken, "initial-refresh-token");
    const grantsFile = cred.grantsPath();
    assert.equal(statSync(grantsFile).mode & 0o777, 0o600);

    // Expire stored grant in grants.json to exercise automatic refresh_token rotation
    const storedMap = JSON.parse(readFileSync(grantsFile, "utf8")) as Record<string, { expiresAt: number }>;
    const originKey = `http://127.0.0.1:${port}`;
    storedMap[originKey]!.expiresAt = Date.now() - 1_000;
    const { writeFileSync } = await import("node:fs");
    writeFileSync(grantsFile, JSON.stringify(storedMap), { mode: 0o600 });
    cred.invalidate();

    const [refreshed, concurrentRefreshed] = await Promise.all([
        cred.token(acpUrl),
        cred.token(acpUrl),
    ]);
    assert.equal(refreshed, "rotated-access-token");
    assert.equal(concurrentRefreshed, "rotated-access-token");
    assert.equal(refreshCalls, 1, "concurrent in-process token() calls share one single-flight refresh");

    const logoutRes = await cred.logout(acpUrl);
    assert.equal(logoutRes.revoked, true);
    assert.equal(revokedToken, "rotated-refresh-token");
    assert.equal(await cred.token(acpUrl), null);
});

test("{§cli-problems-and-notices} Credential returns empty headers without grants, prefers openid-configuration and protected-resource client_id/scopes_supported, and stores 3-segment JWTs from id_token or access_token", async (t) => {
    const tmpState = mkdtempSync(join(tmpdir(), "plurnk-oidc-test-"));
    t.after(() => rmSync(tmpState, { recursive: true, force: true }));

    let httpHits = 0;
    let registrationHits = 0;
    let openidHits = 0;
    let oauthAsHits = 0;
    let observedAuthScopes: string[] = [];
    let observedClientIds: string[] = [];
    let resourceClientId: string | undefined = "configured-oidc-client";
    let resourceScopes: string[] | undefined = ["openid", "profile", "email", "groups"];
    let returnJwtAccessToken = false;

    const jwt1 = "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ1MSJ9.c2lnMQ";
    const jwt2 = "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ1MSIsIm5vbmNlIjoiMiJ9.c2lnMg";
    const jwtAccess = "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ1MSIsImF1ZCI6ImFjcCJ9.c2lnMw";

    const oidcServer = createServer((req, res) => {
        httpHits += 1;
        const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
        const issuer = `http://${req.headers.host}`;
        if (req.method === "GET" && url.pathname === "/.well-known/oauth-protected-resource") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
                JSON.stringify({
                    resource: `${issuer}/acp`,
                    authorization_servers: [issuer],
                    ...(resourceClientId !== undefined ? { client_id: resourceClientId } : {}),
                    ...(resourceScopes !== undefined ? { scopes_supported: resourceScopes } : {}),
                }),
            );
            return;
        }
        if (req.method === "GET" && url.pathname === "/.well-known/openid-configuration") {
            openidHits += 1;
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
                JSON.stringify({
                    issuer,
                    authorization_endpoint: `${issuer}/oidc/authorize`,
                    token_endpoint: `${issuer}/oidc/token`,
                    registration_endpoint: `${issuer}/oidc/register`,
                }),
            );
            return;
        }
        if (req.method === "GET" && url.pathname === "/.well-known/oauth-authorization-server") {
            oauthAsHits += 1;
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ issuer }));
            return;
        }
        if (req.method === "POST" && url.pathname === "/oidc/register") {
            registrationHits += 1;
            res.writeHead(201, { "content-type": "application/json" });
            res.end(JSON.stringify({ client_id: "dynamic-oidc-client" }));
            return;
        }
        if (req.method === "POST" && url.pathname === "/oidc/token") {
            let body = "";
            req.on("data", (c) => {
                body += String(c);
            });
            req.on("end", () => {
                const form = new URLSearchParams(body);
                const grantType = form.get("grant_type");
                res.writeHead(200, { "content-type": "application/json" });
                if (grantType === "authorization_code") {
                    res.end(
                        JSON.stringify(
                            returnJwtAccessToken
                                ? {
                                      access_token: jwtAccess,
                                      id_token: jwt1,
                                      refresh_token: "oidc-ref-1",
                                      expires_in: 3600,
                                  }
                                : {
                                      access_token: "ya29.opaque-access-token",
                                      id_token: jwt1,
                                      refresh_token: "oidc-ref-1",
                                      expires_in: 1,
                                  },
                        ),
                    );
                    return;
                }
                if (grantType === "refresh_token") {
                    res.end(
                        JSON.stringify({
                            access_token: "ya29.opaque-refreshed-token",
                            id_token: jwt2,
                            refresh_token: "oidc-ref-2",
                            expires_in: 3600,
                        }),
                    );
                    return;
                }
                res.writeHead(400).end();
            });
            return;
        }
        res.writeHead(404).end();
    });

    await new Promise<void>((resolve) => oidcServer.listen(0, "127.0.0.1", resolve));
    t.after(() =>
        new Promise<void>((resolve) => {
            oidcServer.closeAllConnections();
            oidcServer.close(() => resolve());
        }),
    );
    const { port } = oidcServer.address() as AddressInfo;
    const acpUrl = `http://127.0.0.1:${port}/acp`;

    const cred = new Credential({ XDG_STATE_HOME: tmpState });
    // 1. With no stored grant for origin, headers() and operatorHeaders() return {} with zero HTTP calls
    assert.deepEqual(await cred.headers(acpUrl), {});
    assert.deepEqual(await cred.operatorHeaders(acpUrl), {});
    assert.equal(httpHits, 0);

    // 2. Pre-advertised client_id + scopes_supported uses openid-configuration first, skips registration, and stores id_token JWT when access_token is opaque
    const grant1 = await cred.login(acpUrl, {
        signal: AbortSignal.timeout(5_000),
        write: () => {},
        openBrowser: async (authUrlStr) => {
            const authUrl = new URL(authUrlStr);
            observedAuthScopes.push(authUrl.searchParams.get("scope") ?? "");
            observedClientIds.push(authUrl.searchParams.get("client_id") ?? "");
            const cb = new URL(authUrl.searchParams.get("redirect_uri")!);
            cb.searchParams.set("code", "oidc-code-1");
            cb.searchParams.set("state", authUrl.searchParams.get("state")!);
            const res = await fetch(cb.href);
            assert.equal(res.status, 200);
        },
    });
    assert.equal(openidHits, 1);
    assert.equal(oauthAsHits, 0);
    assert.equal(registrationHits, 0);
    assert.deepEqual(observedClientIds, ["configured-oidc-client"]);
    assert.deepEqual(observedAuthScopes, ["openid profile email groups"]);
    assert.equal(grant1.accessToken, jwt1);
    assert.deepEqual(await cred.operatorHeaders(acpUrl), { authorization: `Bearer ${jwt1}` });

    // 3. Refresh selects rotated 3-segment id_token when refreshed access_token is opaque
    cred.invalidate();
    assert.deepEqual(await cred.headers(acpUrl), { authorization: `Bearer ${jwt2}` });

    // 4. When scopes_supported is absent on openid-configuration, scope defaults to "openid profile email", and a 3-segment JWT access_token wins over id_token
    await cred.logout(acpUrl);
    resourceScopes = undefined;
    returnJwtAccessToken = true;
    const grant2 = await cred.login(acpUrl, {
        signal: AbortSignal.timeout(5_000),
        write: () => {},
        openBrowser: async (authUrlStr) => {
            const authUrl = new URL(authUrlStr);
            observedAuthScopes.push(authUrl.searchParams.get("scope") ?? "");
            const cb = new URL(authUrl.searchParams.get("redirect_uri")!);
            cb.searchParams.set("code", "oidc-code-2");
            cb.searchParams.set("state", authUrl.searchParams.get("state")!);
            const res = await fetch(cb.href);
            assert.equal(res.status, 200);
        },
    });
    assert.equal(observedAuthScopes.at(-1), "openid profile email");
    assert.equal(grant2.accessToken, jwtAccess);
});

test("{§cli-configuration-source} executeFamilyCommand supports personas, mcp skills/complete, and env set/unset", async () => {
    const calls: Array<{ readonly kind: string; readonly params: Record<string, unknown> }> = [];
    const fakeClient = {
        action: async (kind: string, params: Record<string, unknown>) => {
            calls.push({ kind, params });
            return { status: 200, kind, params };
        },
    } as unknown as AcpClient;

    const out: string[] = [];
    const io = {
        stdout: new Writable({
            write(chunk, _enc, cb) {
                out.push(String(chunk));
                cb();
            },
        }),
        onError: (problem: Record<string, unknown>) => assert.fail(JSON.stringify(problem)),
    };

    await executeFamilyCommand(
        fakeClient,
        "personas",
        ["add", "auditor", "--model", "fast", "--effort", "high", "--description", "Security auditor", "--body", "Audit carefully."],
        { workspace: "alpha" },
        "/tmp",
        io,
    );
    await executeFamilyCommand(fakeClient, "mcp", ["skills", "gitea"], { workspace: "alpha" }, "/tmp", io);
    await executeFamilyCommand(
        fakeClient,
        "mcp",
        ["complete", "gitea", "--prompt", "review", "--name", "repo", "--value", "plurnk"],
        { workspace: "alpha" },
        "/tmp",
        io,
    );
    await executeFamilyCommand(fakeClient, "env", ["set", "FOO=bar"], { workspace: "alpha" }, "/tmp", io);
    await executeFamilyCommand(fakeClient, "env", ["--scope", "workspace", "unset", "FOO"], { workspace: "alpha" }, "/tmp", io);
    await executeFamilyCommand(fakeClient, "schedule", ["run", "daily"], { workspace: "alpha" }, "/tmp", io);
    await executeFamilyCommand(fakeClient, "schedule", ["done", "todo-1"], { workspace: "alpha" }, "/tmp", io);

    assert.deepEqual(calls, [
        {
            kind: "workspace.personas.add",
            params: {
                alias: "auditor",
                body: "Audit carefully.",
                model: "fast",
                effort: "high",
                description: "Security auditor",
            },
        },
        {
            kind: "workspace.mcp.skills",
            params: { server: "gitea" },
        },
        {
            kind: "workspace.mcp.complete",
            params: {
                server: "gitea",
                ref: { type: "ref/prompt", name: "review" },
                argument: { name: "repo", value: "plurnk" },
            },
        },
        {
            kind: "session.env.replace",
            params: { alias: "FOO", value: "bar" },
        },
        {
            kind: "workspace.env.remove",
            params: { alias: "FOO" },
        },
        {
            kind: "workspace.schedule.run",
            params: { alias: "daily" },
        },
        {
            kind: "workspace.schedule.status",
            params: { alias: "todo-1", status: "done" },
        },
    ]);
});

test("{§cli-configuration-source} {§cli-problems-and-notices} /mcp oauth timeout names alias and PLURNK_CLIENT_OAUTH_TIMEOUT_MS and formatActionErrorDetail surfaces diagnostic and recovery", async () => {
    const { formatActionErrorDetail } = await import("./repl-commands.ts");

    assert.equal(
        formatActionErrorDetail(
            Object.assign(new Error("OAuth authorization for MCP server 'cloudflare' could not be completed. (oauth-callback-invalid)"), {
                data: {
                    type: "https://problems.plurnk.xyz/mcp/management/oauth-callback-invalid",
                    title: "OAuth callback invalid",
                    status: 400,
                    detail: "OAuth authorization for MCP server 'cloudflare' could not be completed.",
                    diagnostic: "Issuer mismatch in authorization response (RFC 9207)",
                    recovery: "Re-run /mcp oauth cloudflare.",
                },
            }),
        ),
        "OAuth authorization for MCP server 'cloudflare' could not be completed. — Issuer mismatch in authorization response (RFC 9207) — Re-run /mcp oauth cloudflare.",
    );
    assert.equal(
        formatActionErrorDetail({
            type: "https://problems.plurnk.xyz/schedule/already-done",
            title: "Schedule already done",
            status: 409,
            detail: "Schedule 'smoke' is already done.",
            recovery: 'Reopen \'smoke\' or set its rule to "manual" to run it again.',
        }),
        'Schedule \'smoke\' is already done. — Reopen \'smoke\' or set its rule to "manual" to run it again.',
    );
    assert.equal(formatActionErrorDetail(new Error("plain error")), "plain error");

    let boundRedirect = "";
    const fakeClient = {
        action: async (kind: string, params: Record<string, unknown>) => {
            if (kind === "workspace.mcp.list") {
                return {
                    definitions: [
                        {
                            alias: "cloudflare",
                            state: "authorization-required",
                            definition: { type: "streamable-http", url: "https://mcp.cloudflare.com/mcp" },
                        },
                    ],
                };
            }
            if (kind === "workspace.mcp.oauth.begin") {
                boundRedirect = String(params.redirectUrl);
                return {
                    status: 202,
                    alias: "cloudflare",
                    authorization: { url: authorizationUrl(boundRedirect) },
                };
            }
            throw new Error(`Unexpected action ${kind}`);
        },
    } as unknown as AcpClient;

    const out: string[] = [];
    const stdout = new Writable({
        write(chunk, _enc, cb) {
            out.push(String(chunk));
            cb();
        },
    });
    await assert.rejects(
        () =>
            executeFamilyCommand(fakeClient, "mcp", ["oauth", "cloudflare"], { workspace: "alpha" }, "/tmp", {
                stdout,
                oauthTimeoutMs: 40,
                openBrowser: async () => {},
                onError: () => {},
            }),
        (err: unknown) => {
            assert.ok(err instanceof Error);
            assert.match(err.message, /cloudflare/u);
            assert.match(err.message, /40 ms/u);
            assert.match(err.message, /PLURNK_CLIENT_OAUTH_TIMEOUT_MS/u);
            assert.match(err.message, /\/mcp oauth cloudflare/u);
            return true;
        },
    );
    await assert.rejects(
        () =>
            executeFamilyCommand(fakeClient, "mcp", ["oauth", "cloudflare"], { workspace: "alpha" }, "/tmp", {
                surface: "cli",
                stdout,
                oauthTimeoutMs: 40,
                openBrowser: async () => {},
                onError: () => {},
            }),
        (err: unknown) => {
            assert.ok(err instanceof Error);
            assert.match(err.message, /Re-run plurnk mcp oauth cloudflare to try again\./u);
            return true;
        },
    );
});

test("{§cli-problems-and-notices} {§cli-invocation} Credential resolves HostPaths workload-signing-key.json and automatically exchanges ES256 local operator WAG assertions over loopback TCP and http+unix://", async (t) => {
    const tmpRoot = mkdtempSync(join(tmpdir(), "plurnk-local-wag-cli-"));
    t.after(() => rmSync(tmpRoot, { recursive: true, force: true }));

    // 1. Exact HostPaths + WorkspaceStorage path resolution law
    assert.equal(
        resolveWorkloadSigningKeyPath({
            HOME: "/home/alice",
            PLURNK_SERVICE_STATE_ROOT: "~/tenant-a",
            XDG_STATE_HOME: "/ignored-when-state-root-set",
        }),
        "/home/alice/tenant-a/state/plurnk/service/%40plurnk%2Fplurnk-auth/workload-signing-key.json",
    );
    assert.equal(
        resolveWorkloadSigningKeyPath({
            HOME: "/home/alice",
            PLURNK_SERVICE_STATE_ROOT: "relative/not-allowed",
        }),
        null,
    );
    assert.equal(
        resolveWorkloadSigningKeyPath({
            HOME: "/home/alice",
            XDG_STATE_HOME: "/var/lib/alice-state",
        }),
        "/var/lib/alice-state/plurnk/service/%40plurnk%2Fplurnk-auth/workload-signing-key.json",
    );
    assert.equal(
        resolveWorkloadSigningKeyPath({
            HOME: "/home/alice",
            XDG_STATE_HOME: "relative-xdg-ignored",
        }),
        "/home/alice/.local/state/plurnk/service/%40plurnk%2Fplurnk-auth/workload-signing-key.json",
    );
    assert.equal(toHttpOrigin("http+unix://%2Ftmp%2Fplurnk.sock/acp"), "http://localhost");

    const makeSigningKeyRecord = (kid: string) => {
        const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
        return {
            alg: "ES256" as const,
            kid,
            privateJwk: pair.privateKey.export({ format: "jwk" }),
            publicJwk: pair.publicKey.export({ format: "jwk" }),
            publicKey: pair.publicKey,
        };
    };

    let activeKey = makeSigningKeyRecord("kid-1");
    const stateRoot = join(tmpRoot, "daemon-root");
    const env = {
        HOME: tmpRoot,
        XDG_STATE_HOME: join(tmpRoot, "xdg-state"),
        PLURNK_SERVICE_STATE_ROOT: stateRoot,
    };
    const cred = new Credential(env);
    const keyFile = cred.workloadSigningKeyPath()!;
    const writeKeyRecord = (rec: ReturnType<typeof makeSigningKeyRecord>) => {
        mkdirSync(dirname(keyFile), { recursive: true, mode: 0o700 });
        writeFileSync(
            keyFile,
            JSON.stringify({
                alg: rec.alg,
                kid: rec.kid,
                privateJwk: rec.privateJwk,
                publicJwk: rec.publicJwk,
            }),
            { mode: 0o600 },
        );
    };
    writeKeyRecord(activeKey);

    let mintedCounter = 0;
    let activeBearer = "";
    const seenJtis = new Set<string>();

    const agentApp = createAcpAgent({ name: "mock-wag-daemon" })
        .onRequest(methods.agent.initialize, async () => ({
            protocolVersion: PROTOCOL_VERSION,
            info: { name: "mock-wag-daemon", version: "14.0.0" },
            capabilities: {},
        }))
        .onRequest(methods.agent.session.new, async () => ({
            sessionId: "1#session1",
            configOptions: [],
        }));
    const acpServer = new AcpServer({ agent: agentApp });
    const acpHandler = createNodeHttpHandler(acpServer);

    const handleDaemonRequest = (
        req: import("node:http").IncomingMessage,
        res: import("node:http").ServerResponse,
    ) => {
        const host = req.headers.host ?? "localhost";
        const origin = `http://${host}`;
        const url = new URL(req.url ?? "/", origin);

        if (req.method === "GET" && url.pathname === "/.well-known/oauth-protected-resource") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
                JSON.stringify({
                    resource: origin,
                    authorization_servers: [origin],
                    scopes_supported: ["acp"],
                }),
            );
            return;
        }
        if (req.method === "GET" && url.pathname === "/.well-known/oauth-authorization-server") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
                JSON.stringify({
                    issuer: origin,
                    token_endpoint: `${origin}/auth/token`,
                    jwks_uri: `${origin}/.well-known/jwks.json`,
                    response_types_supported: [],
                    grant_types_supported: ["urn:ietf:params:oauth:grant-type:jwt-bearer"],
                }),
            );
            return;
        }
        if (req.method === "GET" && url.pathname === "/.well-known/jwks.json") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ keys: [{ ...activeKey.publicJwk, kid: activeKey.kid }] }));
            return;
        }
        if (req.method === "POST" && url.pathname === "/auth/token") {
            let raw = "";
            req.on("data", (c) => {
                raw += String(c);
            });
            req.on("end", () => {
                const form = new URLSearchParams(raw);
                assert.equal(form.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
                assert.equal(form.get("resource"), origin);
                assert.equal(form.get("scope"), "acp");
                const assertion = form.get("assertion") ?? "";
                const parts = assertion.split(".");
                assert.equal(parts.length, 3);
                const header = JSON.parse(Buffer.from(parts[0]!, "base64url").toString("utf8")) as {
                    alg: string;
                    typ: string;
                    kid: string;
                };
                const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as {
                    iss: string;
                    sub: string;
                    aud: string;
                    iat: number;
                    exp: number;
                    jti: string;
                    scope: string;
                };
                if (header.alg !== "ES256" || header.typ !== "oauth-wag+jwt" || header.kid !== activeKey.kid) {
                    res.writeHead(400, { "content-type": "application/json" });
                    res.end(JSON.stringify({ error: "invalid_grant" }));
                    return;
                }
                const validSig = verify(
                    "sha256",
                    Buffer.from(`${parts[0]}.${parts[1]}`, "utf8"),
                    { key: createPublicKey({ key: activeKey.publicJwk, format: "jwk" }), dsaEncoding: "ieee-p1363" },
                    Buffer.from(parts[2]!, "base64url"),
                );
                if (
                    !validSig ||
                    payload.iss !== origin ||
                    payload.sub !== "operator" ||
                    payload.aud !== origin ||
                    payload.exp !== payload.iat + 60 ||
                    payload.scope !== "acp" ||
                    !payload.jti ||
                    seenJtis.has(payload.jti)
                ) {
                    res.writeHead(400, { "content-type": "application/json" });
                    res.end(JSON.stringify({ error: "invalid_grant" }));
                    return;
                }
                seenJtis.add(payload.jti);
                mintedCounter += 1;
                const exp = Math.floor(Date.now() / 1000) + 300;
                const atPayload = Buffer.from(
                    JSON.stringify({ iss: origin, sub: "operator", aud: origin, scope: "acp", exp, n: mintedCounter }),
                    "utf8",
                ).toString("base64url");
                activeBearer = `eyJhbGciOiJFUzI1NiIsInR5cCI6ImF0K2p3dCJ9.${atPayload}.c2ln`;
                res.writeHead(200, { "content-type": "application/json" });
                res.end(
                    JSON.stringify({
                        access_token: activeBearer,
                        token_type: "Bearer",
                        expires_in: 300,
                        scope: "acp",
                    }),
                );
            });
            return;
        }

        if (req.headers.authorization !== `Bearer ${activeBearer}` || activeBearer.length === 0) {
            res.writeHead(401, {
                "content-type": "application/problem+json",
                "www-authenticate": `Bearer realm="plurnk", resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
            });
            res.end(
                JSON.stringify({
                    type: "https://problems.plurnk.xyz/acp/http/bearer-token-required",
                    title: "Bearer token required",
                    status: 401,
                }),
            );
            return;
        }
        acpHandler(req, res);
    };

    const tcpServer = createServer(handleDaemonRequest);
    const sockPath = join(tmpRoot, "wag.sock");
    const unixServer = createServer(handleDaemonRequest);
    await new Promise<void>((r) => tcpServer.listen(0, "127.0.0.1", r));
    await new Promise<void>((r) => unixServer.listen(sockPath, r));
    t.after(async () => {
        await acpServer.close();
        tcpServer.closeAllConnections();
        unixServer.closeAllConnections();
        await new Promise<void>((r) => tcpServer.close(() => r()));
        await new Promise<void>((r) => unixServer.close(() => r()));
    });

    const { port } = tcpServer.address() as AddressInfo;
    const tcpAcpUrl = `http://127.0.0.1:${port}/acp`;

    // 2. Proactive local WAG exchange over TCP loopback + in-memory cache reuse
    const tcpClient = new AcpClient({ url: tcpAcpUrl, credential: cred, env });
    try {
        await tcpClient.connect();
        assert.equal(mintedCounter, 1);
        const s1 = await tcpClient.newSession(tmpRoot);
        assert.equal(s1.sessionId, "1#session1");
        assert.equal(mintedCounter, 1, "cached at+jwt reused without redundant /auth/token calls");

        // 3. Simulate daemon restart / key rotation + 401 invalidation -> automatic re-exchange
        activeKey = makeSigningKeyRecord("kid-2");
        writeKeyRecord(activeKey);
        activeBearer = "rotated-on-daemon-restart";
        const s2 = await tcpClient.newSession(tmpRoot);
        assert.equal(s2.sessionId, "1#session1");
        assert.equal(mintedCounter, 2, "401 triggered automatic local WAG re-exchange with rotated key");
    } finally {
        tcpClient.close();
    }

    // 4. Explicit `plurnk login` (`Credential.login`) against WAG-only local daemon succeeds with zero browser ceremony
    const loginGrant = await cred.login(tcpAcpUrl, {
        signal: AbortSignal.timeout(3_000),
        openBrowser: async () => assert.fail("must not open browser for local WAG-only daemon"),
    });
    assert.equal(loginGrant.clientId, "operator");
    assert.equal(loginGrant.issuer, `http://127.0.0.1:${port}`);
    assert.equal(mintedCounter, 3);

    // 5. Unix domain socket (`http+unix://`) local WAG exchange
    const unixAcpUrl = `http+unix://${encodeURIComponent(sockPath)}/acp`;
    const unixCred = new Credential(env);
    const unixClient = new AcpClient({ url: unixAcpUrl, credential: unixCred, env });
    try {
        await unixClient.connect();
        const sUnix = await unixClient.newSession(tmpRoot);
        assert.equal(sUnix.sessionId, "1#session1");
        assert.equal(mintedCounter, 4);
    } finally {
        unixClient.close();
    }

    // 6. Missing/unreadable workload-signing-key.json (e.g. another OS UID) makes zero proactive probes and fails closed on login
    const unprivilegedCred = new Credential({
        HOME: tmpRoot,
        PLURNK_SERVICE_STATE_ROOT: join(tmpRoot, "other-uid-root"),
    });
    assert.equal(await unprivilegedCred.token(tcpAcpUrl), null);
    await assert.rejects(
        () =>
            unprivilegedCred.login(tcpAcpUrl, {
                signal: AbortSignal.timeout(3_000),
                openBrowser: async () => assert.fail("must not open browser"),
            }),
        /Local WAG token exchange.*workload-signing-key\.json/u,
    );

    // 7. Non-loopback remote URLs never exchange local workload-signing-key.json
    assert.equal(await cred.token("https://remote-plurnk.example.com/acp"), null);
});
