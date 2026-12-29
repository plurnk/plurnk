// Packed client/service composition gate (#630). The client candidate and its
// optional backend are installed into an empty consumer directory,
// then exercised through the public CLI and ACP listener. A deterministic
// local OpenAI-compatible endpoint supplies grammar-valid model turns.
import { spawn, execFile } from "node:child_process";
import { createServer } from "node:http";
import { parseArgs, promisify } from "node:util";
import { mkdir, mkdtemp, readFile, rm, access } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const run = promisify(execFile);
const { values } = parseArgs({ options: { installed: { type: "string" } } });
const root = resolve(import.meta.dirname, "..");
const temp = await mkdtemp(join(tmpdir(), "plurnk-composition-"));
const install = values.installed === undefined ? join(temp, "consumer") : resolve(values.installed);
const home = join(temp, "home");
const serviceSpec = process.env.PLURNK_COMPOSITION_SERVICE;
const serviceRoot = process.env.PLURNK_COMPOSITION_SERVICE_ROOT;
const clientSpec = process.env.PLURNK_COMPOSITION_CLIENT;

const listen = (server) => new Promise((accept, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => accept(server.address().port));
});
// npm pack --json's records: npm 11 prints an array, npm 12 an object keyed by package name.
const packRecords = (stdout) => {
    const value = JSON.parse(stdout);
    const records = Array.isArray(value) ? value : value !== null && typeof value === "object" ? Object.values(value) : [];
    if (records.length === 0 || records.some((record) => typeof record?.filename !== "string" || record.filename.length === 0)) {
        throw new Error("npm pack returned no valid artifacts");
    }
    return records;
};
const runClient = (file, args, options) => new Promise((accept, reject) => {
    const child = spawn(file, args, {
        cwd: options.cwd,
        env: options.env,
        stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => child.kill("SIGTERM"), options.timeout);
    child.once("error", reject);
    child.once("exit", (code, signal) => {
        clearTimeout(timer);
        if (code === 0) accept({ stdout, stderr });
        else reject(new Error(`client exited ${code ?? signal}\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    });
});

let daemon;
// The shared service the client starts below, until `plurnk-service stop` has ended it.
let sharedPid;
let model;
let passed = false;
const modelRequests = [];
const selectedModels = [];
const scriptedResponses = [];
let failNextRequest = false;
try {
    await run("npm", ["init", "-y"], { cwd: temp });
    await mkdir(install, { recursive: true });
    await mkdir(home, { recursive: true });
    if (values.installed === undefined) {
        await run("npm", ["init", "-y"], { cwd: install });

        let installedClient = clientSpec;
        if (installedClient === undefined) {
            await run("npm", ["run", "build"], { cwd: root, maxBuffer: 64 * 1024 * 1024 });
            const [packed] = packRecords((await run("npm", [
                "pack", "--ignore-scripts", "--json", "--pack-destination", temp,
            ], { cwd: root, maxBuffer: 64 * 1024 * 1024 })).stdout);
            installedClient = join(temp, packed.filename);
        }
        let serviceSpecs = serviceSpec === undefined ? [] : [serviceSpec];
        if (serviceRoot !== undefined && serviceRoot.length > 0) {
            const absoluteServiceRoot = resolve(serviceRoot);
            await run("npm", ["run", "build"], {
                cwd: absoluteServiceRoot,
                maxBuffer: 128 * 1024 * 1024,
            });
            serviceSpecs = packRecords((await run("npm", [
                "pack", "--workspaces", "--ignore-scripts", "--json", "--pack-destination", temp,
            ], { cwd: absoluteServiceRoot, maxBuffer: 128 * 1024 * 1024 })).stdout).map(({ filename }) => join(temp, filename));
        }
        await run("npm", ["install", "--ignore-scripts", installedClient, ...serviceSpecs], {
            cwd: install,
            maxBuffer: 64 * 1024 * 1024,
        });
        if (serviceSpecs.length === 0) {
            const consumer = JSON.parse(await readFile(join(install, "package.json"), "utf8"));
            if (Object.hasOwn(consumer.dependencies, "@plurnk/plurnk-service")) {
                throw new Error("the one-package install must obtain its backend through the client's optional dependency");
            }
        }
    }

    model = createServer((req, res) => {
        modelRequests.push(`${req.method} ${req.url}`);
        if (req.method === "GET" && req.url === "/v1/models") {
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify({
                object: "list",
                data: ["composition", "composition-family/selected"].map((id) => ({
                    id,
                    object: "model",
                    owned_by: "plurnk-test",
                })),
            }));
            return;
        }
        if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
            res.statusCode = 404;
            res.end();
            return;
        }
        let body = "";
        req.setEncoding("utf8");
        req.on("data", (chunk) => { body += chunk; });
        req.once("end", () => {
            const request = JSON.parse(body);
            selectedModels.push(request.model);
            if (failNextRequest) {
                failNextRequest = false;
                res.writeHead(200, { "content-type": "text/event-stream" });
                res.end(`data: ${JSON.stringify({
                    id: "failed-composition", model: request.model,
                    choices: [{ index: 0, delta: { reasoning_content: "Interrupted reasoning.", content: "not a completed answer" }, finish_reason: null }],
                })}\n\n`);
                return;
            }
            const toolCalls = scriptedResponses.shift() ?? [
                { server: "plurnk", tool: "done", arguments: { text: `composition ok: ${request.model}` } },
            ];
            res.writeHead(200, {
                "content-type": "text/event-stream",
                "cache-control": "no-cache",
                connection: "keep-alive",
            });
            const frame = (value) => res.write(`data: ${JSON.stringify(value)}\n\n`);
            frame({
                id: "composition", object: "chat.completion.chunk", created: 1, model: request.model,
                choices: [{
                    index: 0,
                    delta: {
                        role: "assistant",
                        tool_calls: toolCalls.map((call, index) => ({
                            index,
                            id: `call_comp_${index}`,
                            type: "function",
                            function: {
                                name: "mcp",
                                arguments: JSON.stringify(call),
                            },
                        })),
                    },
                    finish_reason: null,
                }],
            });
            frame({
                id: "composition", object: "chat.completion.chunk", created: 1, model: request.model,
                choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
                usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
            });
            res.end("data: [DONE]\n\n");
        });
    });
    const modelPort = await listen(model);

    const daemonBin = join(install, "node_modules", ".bin", "plurnk-service");
    const clientBin = join(install, "node_modules", ".bin", "plurnk");
    const { default: Launch } = await import(pathToFileURL(
        createRequire(join(install, "package.json")).resolve("@plurnk/plurnk-service/launch"),
    ).href);
    const isolatedEnv = {
        ...Object.fromEntries(Object.entries(process.env)
            .filter(([key]) => !/^PLURNK_/.test(key) && !/_(API_KEY|BASE_URL)$/.test(key))),
        HOME: home,
        XDG_CONFIG_HOME: join(home, ".config"),
        XDG_DATA_HOME: join(home, ".local", "share"),
        XDG_STATE_HOME: join(home, ".local", "state"),
        XDG_CACHE_HOME: join(home, ".cache"),
    };
    const serviceEnv = {
            ...isolatedEnv,
            PLURNK_MODEL: "composition",
            PLURNK_MODEL_composition: "openai/composition",
            PLURNK_BASEURL_composition: `http://127.0.0.1:${modelPort}/v1`,
            OPENAI_BASE_URL: `http://127.0.0.1:${modelPort}/v1`,
            OPENAI_API_KEY: "composition",
            PLURNK_PROVIDERS_CONTEXT_WINDOW: "32768",
            PLURNK_PROVIDERS_EFFORT: "off",
            PLURNK_PROVIDERS_RETRY_ATTEMPTS: "0",
    };
    daemon = await Launch.start({
        command: [daemonBin, "start"],
        cwd: install,
        env: serviceEnv,
        stateRoot: join(temp, "state"),
        host: "127.0.0.1",
        port: 0,
        readyTimeoutMs: 30_000,
        stopGraceMs: 5_000,
    }).catch((cause) => {
        throw new Error(`service startup failed\nstdout:\n${cause.stdout ?? ""}\nstderr:\n${cause.stderr ?? ""}`, { cause });
    });

    const env = {
        ...isolatedEnv,
        PLURNK_HOST: daemon.host,
        PLURNK_PORT: String(daemon.port),
    };
    const runPrompt = async (prompt, selector) => {
        let completed;
        try {
            completed = await runClient(clientBin, [
                "--json", "--workspace", "packed-composition", "--session", "durable-session",
                "--project-root", "", "--max-turns", "2", "--timeout-ms", "20000",
                ...(selector === undefined ? [] : ["--model", selector]),
                prompt,
            ], { cwd: install, env, timeout: 30_000 });
        } catch (cause) {
            throw new Error(
                `packed client run failed\nmodel requests: ${modelRequests.join(", ") || "(none)"}\nservice stdout:\n${daemon.stdout()}\nservice stderr:\n${daemon.stderr()}`,
                { cause },
            );
        }
        return JSON.parse(completed.stdout);
    };

    const seeded = await runPrompt("Seed the existing session on the daemon default.");
    if (seeded.response !== "composition ok: composition") {
        throw new Error(`default packed run returned ${JSON.stringify(seeded.response)}`);
    }

    const exactSelector = "openai/composition-family/selected";
    const selected = await runPrompt("Select an exact model route for this session.", exactSelector);
    if (selected.response !== "composition ok: composition-family/selected") {
        throw new Error(`selected packed run returned ${JSON.stringify(selected.response)}`);
    }

    const requestsBeforeRefusal = selectedModels.length;
    await runClient(clientBin, [
        "--json", "--workspace", "packed-composition", "--session", "durable-session",
        "--project-root", "", "--model", "missing-provider/missing-model",
        "This prompt must never reach a model.",
    ], { cwd: install, env, timeout: 30_000 }).then(
        () => { throw new Error("an unavailable explicit model selector was accepted"); },
        () => undefined,
    );
    if (selectedModels.length !== requestsBeforeRefusal) {
        throw new Error("a rejected explicit model selector still generated a model request");
    }

    const reconnected = await runPrompt("Reconnect without selecting a model.");
    if (reconnected.response !== "composition ok: composition-family/selected") {
        throw new Error(`reconnected packed run returned ${JSON.stringify(reconnected.response)}`);
    }
    const expectedModels = ["composition", "composition-family/selected", "composition-family/selected"];
    if (JSON.stringify(selectedModels) !== JSON.stringify(expectedModels)) {
        throw new Error(`session model lifecycle selected ${JSON.stringify(selectedModels)}, expected ${JSON.stringify(expectedModels)}`);
    }

    const delegatedRoot = join(temp, "delegated-root");
    await mkdir(delegatedRoot, { recursive: true });
    scriptedResponses.push(
        [
            { server: "plurnk", tool: "work", arguments: { target: "session://guesser1", text: "Create child.txt and conclude." } },
            { server: "plurnk", tool: "wait", arguments: {}, aside: "Waiting for guesser1." },
        ],
        [
            { server: "plurnk", tool: "edit", arguments: { path: "child.txt", text: "created by packed child" } },
            { server: "plurnk", tool: "note", arguments: { text: "Confirming the write." } },
        ],
        [
            { server: "plurnk", tool: "done", arguments: { text: "Child work complete." } },
        ],
        [
            { server: "plurnk", tool: "done", arguments: { text: "packed descendant proposal complete" } },
        ],
    );
    const requestsBeforeDelegation = selectedModels.length;
    const delegated = await runClient(clientBin, [
        "--json", "--yolo", "--workspace", "packed-delegation", "--session", "delegation-parent",
        "--project-root", delegatedRoot, "--max-turns", "8", "--timeout-ms", "30000",
        "Exercise descendant proposal composition.",
    ], { cwd: install, env, timeout: 45_000 });
    const delegatedResult = JSON.parse(delegated.stdout);
    const parentLifecycle = delegatedResult.turns?.flatMap(({ ops }) => ops)
        .filter(({ op, origin }) => ["wait", "done"].includes(op) && origin === "model");
    // Settlement may beat parking; either outcome must admit wait and deliver the final reply.
    if (parentLifecycle?.length !== 2 || ![102, 202].includes(parentLifecycle[0].status)
        || parentLifecycle[0].op !== "wait" || parentLifecycle[1].op !== "done"
        || parentLifecycle[1].status !== 200 || parentLifecycle.some(({ scope }) => scope !== null)) {
        throw new Error(`descendant proposal did not admit and settle its parent's wait: ${JSON.stringify(parentLifecycle)}`);
    }
    if (delegatedResult.response !== "packed descendant proposal complete") {
        throw new Error(`descendant proposal run returned ${JSON.stringify(delegatedResult.response)}`);
    }
    if (await readFile(join(delegatedRoot, "child.txt"), "utf8") !== "created by packed child") {
        throw new Error("client yolo did not apply the descendant child's exact EDIT proposal");
    }
    if (scriptedResponses.length !== 0 || selectedModels.length - requestsBeforeDelegation !== 4) {
        throw new Error(
            `descendant proposal used ${selectedModels.length - requestsBeforeDelegation} provider requests with ${scriptedResponses.length} scripted responses left`,
        );
    }

    // One failed physical request must survive recovery and the public JSON boundary.
    failNextRequest = true;
    const recovered = await runPrompt("Recover an interrupted response.");
    const accounting = recovered.usage?.accounting;
    if (accounting?.requests.length !== 2 || accounting.requests[0].outcome !== "error"
        || accounting.requests[1].outcome !== "response" || accounting.costUsd !== null
        || accounting.usage !== null || accounting.knownUsage?.inputTokens !== 1) {
        throw new Error(`packed recovery lost incomplete accounting: ${JSON.stringify(accounting)}`);
    }

    const log = await runClient(clientBin, [
        "log", "read", "--json", "--workspace", "packed-composition", "--session", "durable-session", "--limit", "100",
    ], { cwd: install, env, timeout: 30_000 });
    const rows = JSON.parse(log.stdout);
    const entries = Array.isArray(rows) ? rows : rows.entries;
    if (!Array.isArray(entries) || !entries.some((entry) =>
        Number.isInteger(entry.sessionId) && Number.isInteger(entry.loopId) && Number.isInteger(entry.turnId))) {
        throw new Error(`packed run created no durable session/loop/turn log entry; log.read returned ${log.stdout.trim()}`);
    }

    // {§cli-invocation}: with nothing listening, a zero-daemon CLI run spawns an ephemeral
    // child-lifetime AF_UNIX service, persists turns durably to plurnk.db, and exits with zero
    // lingering background daemon holding plurnk.db.lock; a subsequent `plurnk log read` reads
    // that history via its own ephemeral lease and also leaves no daemon behind; explicit
    // `plurnk daemon start` launches the persistent shared background daemon until `stop` ends it.
    const free = createServer();
    const sharedPort = await listen(free);
    await new Promise((accept) => free.close(accept));
    const sharedEnv = { ...serviceEnv, PLURNK_HOST: "127.0.0.1", PLURNK_PORT: String(sharedPort), PLURNK_ACP_URL: "" };
    const database = join(isolatedEnv.XDG_DATA_HOME, "plurnk", "plurnk.db");

    const ephemeralRun = await runClient(clientBin, ["--json", "--workspace", "shared-composition", "--session", "primary", "--project-root", "", "Confirm ephemeral startup."], {
        cwd: install, env: sharedEnv, timeout: 30_000,
    });
    if (JSON.parse(ephemeralRun.stdout).response !== "composition ok: composition" || ephemeralRun.stderr !== "") {
        throw new Error(`ephemeral packed run failed: ${ephemeralRun.stdout}\n${ephemeralRun.stderr}`);
    }
    await access(database);
    await access(`${database}.lock`).then(
        () => { throw new Error("ephemeral one-shot CLI run left a lingering daemon holding plurnk.db.lock"); },
        (cause) => { if (cause.code !== "ENOENT") throw cause; },
    );

    const ephemeralReadback = await runClient(clientBin, ["log", "read", "--json", "--workspace", "shared-composition", "--session", "primary"], {
        cwd: install, env: sharedEnv, timeout: 30_000,
    });
    if (!ephemeralReadback.stdout.includes("composition ok: composition")) {
        throw new Error("a subsequent ephemeral client did not read the persisted history from plurnk.db");
    }
    await access(`${database}.lock`).then(
        () => { throw new Error("ephemeral plurnk log read left a lingering daemon holding plurnk.db.lock"); },
        (cause) => { if (cause.code !== "ENOENT") throw cause; },
    );

    const explicitStart = await runClient(clientBin, ["daemon", "start", "--json"], {
        cwd: install, env: sharedEnv, timeout: 30_000,
    });
    if (JSON.parse(explicitStart.stdout).status !== "started") {
        throw new Error(`plurnk daemon start did not report started:\n${explicitStart.stdout}`);
    }
    sharedPid = JSON.parse(await readFile(`${database}.lock`, "utf8")).pid;
    process.kill(sharedPid, 0);
    await access(join(isolatedEnv.XDG_STATE_HOME, "plurnk", "service.log"));
    const resumed = await runClient(clientBin, ["log", "read", "--json", "--workspace", "shared-composition", "--session", "primary"], {
        cwd: install, env: sharedEnv, timeout: 30_000,
    });
    if (!resumed.stdout.includes("composition ok: composition")) throw new Error("a client did not reach the explicitly started shared service's history");
    await runClient(daemonBin, ["stop"], { cwd: install, env: sharedEnv, timeout: 60_000 });
    await access(`${database}.lock`).then(
        () => { throw new Error("plurnk-service stop left the database owned"); },
        (cause) => { if (cause.code !== "ENOENT") throw cause; },
    );
    sharedPid = undefined;

    // Clean-box zero-config API-key-only composition (#234):
    // Boot with no PLURNK_MODEL and no PLURNK_MODEL_<alias>, only OPENAI_API_KEY and OPENAI_BASE_URL.
    await daemon.stop();
    const zeroAliasEnv = {
        ...serviceEnv,
        PLURNK_MODEL: "",
        PLURNK_MODEL_composition: "",
        PLURNK_BASEURL_composition: "",
    };
    daemon = await Launch.start({
        command: [daemonBin, "start"],
        cwd: install,
        env: zeroAliasEnv,
        stateRoot: join(temp, "state-zero"),
        host: "127.0.0.1",
        port: 0,
        readyTimeoutMs: 30_000,
        stopGraceMs: 5_000,
    });
    const zeroClientEnv = {
        ...isolatedEnv,
        PLURNK_HOST: daemon.host,
        PLURNK_PORT: String(daemon.port),
    };
    const modelsOut = await runClient(clientBin, ["models", "--provider", "openai"], {
        cwd: install, env: zeroClientEnv, timeout: 30_000,
    });
    if (!/selector\s+name\s+context\s+efforts\s+readiness/u.test(modelsOut.stdout)
        || !modelsOut.stdout.includes("openai/gpt-4.1-mini")) {
        throw new Error(`zero-config models table did not render aligned headers and ready openai models:\n${modelsOut.stdout}`);
    }
    const configOut = await runClient(clientBin, ["config", "--workspace", "zero-config"], {
        cwd: install, env: zeroClientEnv, timeout: 30_000,
    });
    if (!configOut.stdout.includes("model (Model): none")) {
        throw new Error(`zero-config plurnk config did not report model (Model): none:\n${configOut.stdout}`);
    }
    const zeroRun = await runClient(clientBin, [
        "--json", "--workspace", "zero-config", "--session", "session1", "--project-root", "",
        "--model", "openai/gpt-4.1-mini", "Zero-alias direct catalog model run.",
    ], { cwd: install, env: zeroClientEnv, timeout: 30_000 });
    if (JSON.parse(zeroRun.stdout).response !== "composition ok: gpt-4.1-mini") {
        throw new Error(`zero-config direct catalog model run failed:\n${zeroRun.stdout}`);
    }

    const clientPackage = JSON.parse(await readFile(join(install, "node_modules", "@plurnk", "plurnk", "package.json"), "utf8"));
    const servicePackage = JSON.parse(await readFile(join(install, "node_modules", "@plurnk", "plurnk-service", "package.json"), "utf8"));
    console.log(`packed composition GREEN: ${clientPackage.name}@${clientPackage.version} + ${servicePackage.name}@${servicePackage.version}`);
    passed = true;
} finally {
    await daemon?.stop();
    if (sharedPid !== undefined) {
        try { process.kill(sharedPid, "SIGKILL"); }
        catch (cause) { if (cause.code !== "ESRCH") throw cause; }
    }
    if (model !== undefined) await new Promise((accept) => model.close(accept));
    if (passed) await rm(temp, { recursive: true, force: true });
    else process.stderr.write(`packed composition evidence preserved at ${temp}\n`);
}
