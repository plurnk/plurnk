import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import { spawn } from "node:child_process";
import path from "node:path";
import * as readline from "node:readline";
import { PassThrough, type Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import pty from "node-pty";
import xtermPkg from "@xterm/headless";
import { AcpServer } from "@agentclientprotocol/sdk/experimental/server";
const { Terminal } = xtermPkg;
import { createNodeHttpHandler } from "@agentclientprotocol/sdk/experimental/node";
import {
    agent as createAcpAgent,
    methods,
    PROTOCOL_VERSION,
    RequestError,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { assembleCliCommonOptions } from "../../src/cli-options.ts";
import { runReplSession } from "../../src/repl-session.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const binPath = path.join(repoRoot, "bin", "plurnk.js");

const runCli = (
    args: string[],
    env: Record<string, string | undefined>,
    timeoutMs = 5000,
): Promise<{ status: number | null; stdout: string; stderr: string; events: string; reasoning: string }> =>
    new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [binPath, ...args], {
            cwd: repoRoot,
            env,
            stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"],
        });
        child.stdin!.end();
        let stdout = "";
        let stderr = "";
        let events = "";
        let reasoning = "";
        const fd3 = child.stdio[3] as Readable;
        const fd4 = child.stdio[4] as Readable;
        child.stdout!.setEncoding("utf8");
        child.stderr!.setEncoding("utf8");
        fd3.setEncoding("utf8");
        fd4.setEncoding("utf8");
        child.stdout!.on("data", (chunk: string) => {
            stdout += chunk;
        });
        child.stderr!.on("data", (chunk: string) => {
            stderr += chunk;
        });
        fd3.on("data", (chunk: string) => {
            events += chunk;
        });
        fd4.on("data", (chunk: string) => {
            reasoning += chunk;
        });
        const timer = setTimeout(() => {
            child.kill("SIGKILL");
            reject(new Error(`CLI timed out after ${timeoutMs}ms: ${args.join(" ")}\nstdout: ${stdout}\nstderr: ${stderr}`));
        }, timeoutMs);
        child.on("error", (err) => {
            clearTimeout(timer);
            reject(err);
        });
        child.on("close", (status) => {
            clearTimeout(timer);
            resolve({ status, stdout, stderr, events, reasoning });
        });
    });

const createMockAcpServer = async () => {
    const sessions = new Map<string, { cwd: string; model: string; effort: string; persona: string; systemPrompt?: string }>();
    const schedules = new Map<string, { alias: string; state: string; definition: Record<string, unknown> }>();
    const personas = new Map<string, { alias: string; state: string; definition: Record<string, unknown>; detail: Record<string, unknown> }>();
    const observedOutputSchemas: Array<Record<string, unknown> | undefined> = [];
    const agentApp = createAcpAgent({ name: "mock-plurnk-service" })
        .onRequest(methods.agent.initialize, async () => ({
            protocolVersion: PROTOCOL_VERSION,
            info: { name: "@plurnk/plurnk-service", version: "4.3.2" },
            capabilities: {
                session: {
                    fork: {},
                    delete: {},
                    prompt: { image: {}, embeddedContext: {} },
                },
            },
        }))
        .onRequest(methods.agent.providers.list, async () => ({
            providers: [
                {
                    providerId: "mocktest",
                    supported: ["mocktest"],
                    required: false,
                    _meta: {
                        plurnk: {
                            id: "mocktest",
                            name: "Mock Provider",
                            status: "ready",
                            models: [{ id: "mocktest/mock-v1", name: "Mock V1" }],
                        },
                    },
                },
            ],
        }))
        .onRequest(
            "_plurnk/action",
            (raw) => raw as { kind: string; params?: Record<string, unknown> },
            async ({ params }) => {
                if (params.kind === "models.list") {
                    return {
                        items: [
                            {
                                selector: "mocktest/mock-v1",
                                provider: "mocktest",
                                providerName: "Mock Provider",
                                model: "mock-v1",
                                modelName: "Mock V1",
                                readiness: { ready: true },
                            },
                        ],
                        offset: 0,
                        total: 1,
                    };
                }
                if (params.kind === "service.update") {
                    return {
                        catalog: {
                            status: "updated",
                            providers: 10,
                            models: 300,
                            addedModels: 2,
                            updatedAt: "2026-10-26T00:00:00.000Z",
                            path: "/tmp/models.json",
                        },
                        service: {
                            package: "@plurnk/plurnk-service",
                            version: "4.3.3",
                            artifact: "source",
                            upgradeCommand: "npm install -g --ignore-scripts @plurnk/plurnk-service@latest @plurnk/plurnk@latest",
                        },
                    };
                }
                if (params.kind === "workspace.list") {
                    return {
                        workspaces: [
                            { id: 1, name: "test-ws", projectRoot: "/tmp", projectLabel: "test-ws" },
                        ],
                    };
                }
                if (params.kind === "workspace.sessions") {
                    return {
                        sessions: [
                            { id: 1, name: "repl01", lifecycle: "idle" },
                        ],
                    };
                }
                if (params.kind === "session.loops") {
                    const items = [
                        {
                            id: 1,
                            sequence: 1,
                            status: 200,
                            lifecycle: "completed",
                            opening: "First loop question",
                            continued: true,
                            source: "acp://operator/sessions/1%23repl01/messages/m1",
                        },
                        {
                            id: 2,
                            sequence: 2,
                            status: 499,
                            lifecycle: "cancelled",
                            opening: "Cancelled loop",
                            continued: false,
                            source: "session://helper",
                        },
                    ];
                    if (typeof params.params?.loopSeq === "number") {
                        return {
                            items,
                            updates: [
                                {
                                    sessionUpdate: "user_message_chunk",
                                    messageId: "m1",
                                    content: { type: "text", text: "First loop question" },
                                },
                                {
                                    sessionUpdate: "agent_message_chunk",
                                    messageId: "1/1/1",
                                    content: { type: "text", text: "First loop answer" },
                                    _meta: { plurnk: { id: 1, op: "send", status: 200 } },
                                },
                            ],
                        };
                    }
                    return { items };
                }
                if (params.kind === "op.exec") {
                    const rawText = String(params.params?.text ?? "");
                    if (rawText.includes("BAD_SYNTAX")) {
                        return {
                            results: [
                                {
                                    status: 400,
                                    problem: { detail: "OP_EXEC_PROBLEM: invalid statement" },
                                },
                            ],
                        };
                    }
                    if (rawText.includes("EXIT_7")) {
                        return {
                            results: [
                                {
                                    status: 200,
                                    exitCode: 7,
                                    stdout: "out7\n",
                                    stderr: "err7\n",
                                    content: "out7\nerr7\n",
                                },
                            ],
                        };
                    }
                    if (rawText.includes("CANCEL_499")) {
                        return {
                            results: [
                                {
                                    status: 499,
                                    problem: { status: 499, title: "Cancelled", detail: "OP_EXEC_CANCELLED" },
                                },
                            ],
                        };
                    }
                    return {
                        results: [
                            {
                                status: 200,
                                exitCode: 0,
                                stdout: `OP_EXEC_OK: ${rawText.replace(/\r?\n/gu, "\\n")}\n`,
                                stderr: "",
                                content: `OP_EXEC_OK: ${rawText.replace(/\r?\n/gu, "\\n")}\n`,
                            },
                        ],
                    };
                }
                if (params.kind === "session.env.replace") {
                    const alias = params.params?.alias;
                    const value = params.params?.value;
                    if (typeof alias !== "string" || typeof value !== "string") {
                        throw new RequestError(-32602, "Action 'session.env.replace' rejected parameters.");
                    }
                    if (alias.startsWith("PLURNK_")) {
                        throw new RequestError(
                            -32602,
                            `Environment variable '${alias}' is reserved by the PLURNK platform.`,
                            {
                                type: "https://problems.plurnk.xyz/config/invalid",
                                title: "Invalid configuration",
                                status: 400,
                                detail: `Environment variable '${alias}' is reserved by the PLURNK platform.`,
                            },
                        );
                    }
                    return { alias, state: "active", definition: { value } };
                }
                if (params.kind === "workspace.schedule.add" || params.kind === "workspace.schedule.replace") {
                    const alias = String(params.params?.alias ?? "");
                    const definition: Record<string, unknown> = {
                        ...(params.params?.rule !== undefined ? { rule: params.params.rule } : {}),
                        ...(params.params?.target !== undefined ? { target: params.params.target } : {}),
                        ...(params.params?.persona !== undefined ? { persona: params.params.persona } : {}),
                        ...(params.params?.prompt !== undefined ? { prompt: params.params.prompt } : {}),
                        ...(params.params?.run !== undefined ? { run: params.params.run } : {}),
                        ...(params.params?.catchup !== undefined ? { catchup: params.params.catchup } : {}),
                        status: "open",
                    };
                    const entry = { alias, state: "active", definition };
                    schedules.set(alias, entry);
                    return { definition: entry };
                }
                if (params.kind === "workspace.schedule.list") {
                    return { definitions: [...schedules.values()] };
                }
                if (params.kind === "workspace.schedule.status") {
                    const alias = String(params.params?.alias ?? "");
                    const status = String(params.params?.status ?? "open");
                    const entry = schedules.get(alias);
                    if (!entry) {
                        throw new RequestError(-32602, `Schedule '${alias}' was not found.`, {
                            type: "https://problems.plurnk.xyz/schedule/not-found",
                            title: "Schedule not found",
                            status: 404,
                            detail: `Schedule '${alias}' was not found.`,
                        });
                    }
                    entry.definition = { ...entry.definition, status };
                    return { alias, status, definition: entry.definition };
                }
                if (params.kind === "workspace.schedule.run") {
                    const alias = String(params.params?.alias ?? "");
                    const entry = schedules.get(alias);
                    if (!entry) {
                        throw new RequestError(-32602, `Schedule '${alias}' was not found.`, {
                            type: "https://problems.plurnk.xyz/schedule/not-found",
                            title: "Schedule not found",
                            status: 404,
                            detail: `Schedule '${alias}' was not found.`,
                        });
                    }
                    if (entry.definition.status === "done") {
                        throw new RequestError(-32000, `Schedule '${alias}' is already done.`, {
                            type: "https://problems.plurnk.xyz/schedule/already-done",
                            title: "Schedule already done",
                            status: 409,
                            detail: `Schedule '${alias}' is already done.`,
                        });
                    }
                    const steps = Array.isArray(entry.definition.run)
                        ? (entry.definition.run as Array<{ server: string; tool: string }>)
                        : [];
                    return {
                        alias,
                        lastFiredAt: "2026-11-23T09:15:00.000Z",
                        kind: steps.length > 0 ? "run" : "prompt",
                        status: entry.definition.rule === "once" ? "done" : "open",
                        results: steps.map((step, index) => ({
                            index,
                            server: step.server,
                            tool: step.tool,
                            status: 200,
                            preview: `${step.server}.${step.tool} ok`,
                        })),
                    };
                }
                if (
                    params.kind === "workspace.personas.add" ||
                    params.kind === "workspace.personas.replace" ||
                    params.kind === "service.personas.add" ||
                    params.kind === "service.personas.replace"
                ) {
                    const alias = String(params.params?.alias ?? "");
                    const definition: Record<string, unknown> = {
                        ...(params.params?.source !== undefined ? { source: params.params.source } : {}),
                        ...(params.params?.description !== undefined ? { description: params.params.description } : {}),
                        ...(params.params?.body !== undefined ? { body: params.params.body } : {}),
                        ...(params.params?.model !== undefined ? { model: params.params.model } : {}),
                        ...(params.params?.effort !== undefined ? { effort: params.params.effort } : {}),
                        ...(params.params?.outputSchema !== undefined ? { outputSchema: params.params.outputSchema } : {}),
                    };
                    const detail: Record<string, unknown> = {
                        description: String(params.params?.description ?? params.params?.source ?? alias),
                        body: String(params.params?.body ?? "persona body"),
                        ...(params.params?.model !== undefined ? { model: params.params.model } : {}),
                        ...(params.params?.effort !== undefined ? { effort: params.params.effort } : {}),
                        ...(params.params?.outputSchema !== undefined ? { outputSchema: params.params.outputSchema } : {}),
                    };
                    const entry = { alias, state: "active", definition, detail };
                    personas.set(`${params.kind.startsWith("service.") ? "service" : "workspace"}:${alias}`, entry);
                    return { definition: entry };
                }
                if (params.kind === "workspace.personas.list" || params.kind === "service.personas.list") {
                    const prefix = params.kind.startsWith("service.") ? "service:" : "workspace:";
                    return {
                        definitions: [...personas.entries()]
                            .filter(([k]) => k.startsWith(prefix))
                            .map(([, v]) => v),
                    };
                }
                return { ok: true };
            },
        )
        .onRequest(methods.agent.session.rewind, async ({ params, client }) => {
            await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                    sessionUpdate: "session_rewound",
                    cursorId: params.cursorId,
                },
            });
            return {
                _meta: {
                    plurnk: {
                        restored: [{ coordinate: "1/1/2", path: "src/index.ts", action: "update" }],
                        skipped: [],
                        stopped: null,
                    },
                },
            };
        })
        .onRequest(methods.agent.session.new, async ({ params }) => {
            const name = (params._meta as any)?.plurnk?.name ?? "session-1";
            const sessionId = `1#${name}`;
            const spText = (params.systemPrompt as any)?.content?.[0]?.text;
            const initialPersona = typeof spText === "string" && spText.length > 0 ? "custom" : "none";
            sessions.set(sessionId, {
                cwd: params.cwd,
                model: "mocktest/mock-v1",
                effort: "medium",
                persona: initialPersona,
                ...(typeof spText === "string" ? { systemPrompt: spText } : {}),
            });
            return {
                sessionId,
                configOptions: [
                    {
                        configId: "model",
                        name: "Model",
                        category: "model",
                        type: "select",
                        currentValue: "mocktest/mock-v1",
                        options: [{ value: "mocktest/mock-v1", name: "Mock V1" }],
                    } as any,
                    {
                        configId: "thought_level",
                        name: "Effort",
                        category: "thought_level",
                        type: "select",
                        currentValue: "medium",
                        options: [
                            { value: "low", name: "Low" },
                            { value: "medium", name: "Medium" },
                            { value: "high", name: "High" },
                        ],
                    } as any,
                    {
                        configId: "persona",
                        name: "Persona",
                        category: "persona",
                        type: "select",
                        currentValue: initialPersona,
                        options: [
                            { value: "none", name: "None" },
                            { value: "reviewer", name: "reviewer", description: "Strict code reviewer" },
                            ...(initialPersona === "custom" ? [{ value: "custom", name: "Custom" }] : []),
                        ],
                    } as any,
                ],
                availableCommands: [
                    { type: "command", name: "mcp", description: "Manage MCP servers" },
                    { type: "command", name: "skills", description: "Manage Agent Skills" },
                    { type: "command", name: "members", description: "Manage file members" },
                    { type: "command", name: "env", description: "Manage environment" },
                    { type: "command", name: "schedule", description: "Manage scheduled messages" },
                    { type: "command", name: "script", description: "Execute MCP expression script" },
                ],
                _meta: {
                    plurnk: {
                        workspace: { id: 1, name: "test-ws", projectRoot: params.cwd, projectLabel: "test-ws" },
                        status: { model: { provider: "mocktest", model: "mock-v1" }, loopId: null, loopSeq: null },
                    },
                },
            };
        })
        .onRequest(methods.agent.session.resume, async ({ params, client }) => {
            if (!sessions.has(params.sessionId) && !(params._meta as any)?.plurnk?.create) {
                throw new Error(`Session '${params.sessionId}' does not exist.`);
            }
            if (!sessions.has(params.sessionId)) {
                sessions.set(params.sessionId, { cwd: params.cwd, model: "mocktest/mock-v1", effort: "medium", persona: "none" });
            }
            await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                    sessionUpdate: "state_update",
                    state: "idle",
                    stopReason: "end_turn",
                },
            });
            return {
                configOptions: [],
                availableCommands: [],
                _meta: {
                    plurnk: {
                        workspace: { id: 1, name: "test-ws", projectRoot: params.cwd, projectLabel: "test-ws" },
                    },
                },
            };
        })
        .onRequest(methods.agent.session.list, async () => ({
            sessions: [...sessions.entries()].map(([sessionId, s]) => ({
                sessionId,
                cwd: s.cwd,
                title: sessionId,
            })),
        }))
        .onRequest(methods.agent.session.fork, async ({ params }) => ({
            sessionId: `${params.sessionId}-fork`,
            configOptions: [],
        }))
        .onRequest(methods.agent.session.delete, async ({ params }) => {
            sessions.delete(params.sessionId);
            return {};
        })
        .onRequest(methods.agent.session.close, async () => ({}))
        .onRequest(methods.agent.session.setConfigOption, async ({ params }) => {
            const existing = sessions.get(params.sessionId) ?? {
                cwd: "/tmp",
                model: "mocktest/mock-v1",
                effort: "medium",
                persona: "none",
            };
            if (params.configId === "model") {
                if (params.value !== "mocktest/mock-v1" && params.value !== "mocktest") {
                    throw new RequestError(
                        -32000,
                        `Provider alias '${String(params.value)}' is not declared. (https://problems.plurnk.xyz/daemon/provider/alias-not-found)`,
                        {
                            type: "https://problems.plurnk.xyz/daemon/provider/alias-not-found",
                            title: "Provider alias not found",
                            status: 404,
                            detail: `Provider alias '${String(params.value)}' is not declared.`,
                        },
                    );
                }
                existing.model = "mocktest/mock-v1";
            } else if (params.configId === "thought_level") {
                if (!["low", "medium", "high"].includes(String(params.value))) {
                    throw new RequestError(
                        -32602,
                        `Effort '${String(params.value)}' is not supported.`,
                        {
                            type: "https://problems.plurnk.xyz/config/invalid",
                            title: "Invalid configuration",
                            status: 400,
                            detail: `Effort '${String(params.value)}' is not supported.`,
                        },
                    );
                }
                existing.effort = String(params.value);
            } else if (params.configId === "persona") {
                if (!["none", "reviewer"].includes(String(params.value))) {
                    throw new RequestError(
                        -32602,
                        `Persona '${String(params.value)}' was not found.`,
                        {
                            type: "https://problems.plurnk.xyz/acp/persona-not-found",
                            title: "Persona not found",
                            status: 404,
                            detail: `Persona '${String(params.value)}' was not found.`,
                        },
                    );
                }
                existing.persona = String(params.value);
                if (existing.persona === "reviewer") {
                    existing.effort = "high";
                }
            }
            sessions.set(params.sessionId, existing);
            return {
                configOptions: [
                    {
                        configId: "model",
                        name: "Model",
                        category: "model",
                        type: "select",
                        currentValue: existing.model,
                        options: [{ value: "mocktest/mock-v1", name: "Mock V1" }],
                    } as any,
                    {
                        configId: "thought_level",
                        name: "Effort",
                        category: "thought_level",
                        type: "select",
                        currentValue: existing.effort,
                        options: [
                            { value: "low", name: "Low" },
                            { value: "medium", name: "Medium" },
                            { value: "high", name: "High" },
                        ],
                    } as any,
                    {
                        configId: "persona",
                        name: "Persona",
                        category: "persona",
                        type: "select",
                        currentValue: existing.persona,
                        options: [
                            { value: "none", name: "None" },
                            { value: "reviewer", name: "reviewer", description: "Strict code reviewer" },
                        ],
                    } as any,
                ],
                _meta: {
                    plurnk: {
                        status: {
                            model: { provider: "mocktest", model: "mock-v1", chosenEffort: existing.effort },
                        },
                    },
                },
            };
        })
        .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
            const text = params.prompt
                .filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
                .map((b) => b.text)
                .join("\n");
            await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                    sessionUpdate: "agent_thought_chunk",
                    messageId: "t-1",
                    content: { type: "text", text: `Thinking about: ${text}` },
                },
            });
            await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                    sessionUpdate: "tool_call_update",
                    toolCallId: "tc-1",
                    title: "read file:///tmp/test.txt",
                    status: "completed",
                    _meta: {
                        plurnk: {
                            id: 1,
                            turnId: 1,
                            op: "read",
                            origin: "model",
                            status: 200,
                            coordinate: "1/1/1",
                        },
                    },
                },
            });
            if (text.includes("TERM_WATERFALL_CHECK")) {
                await client.notify(methods.client.session.update, {
                    sessionId: params.sessionId,
                    update: {
                        sessionUpdate: "tool_call_update",
                        toolCallId: "tc-find",
                        title: "find",
                        status: "completed",
                        rawInput: { target: { raw: "workspace:///*" }, aside: "entries" },
                        rawOutput: { matches: [1, 2, 3] },
                        content: [{ type: "content", content: { type: "text", text: '[{"path":"workspace:///notes/**"}]' } }],
                        _meta: { plurnk: { id: 2, turnId: 1, op: "find", origin: "model", status: 200, coordinate: "1/1/2" } },
                    },
                });
                await client.notify(methods.client.session.update, {
                    sessionId: params.sessionId,
                    update: {
                        sessionUpdate: "tool_call_update",
                        toolCallId: "tc-note",
                        title: "note",
                        status: "completed",
                        rawInput: { aside: null, body: "Check waterfall spacing." },
                        _meta: { plurnk: { id: 3, turnId: 1, op: "note", origin: "model", status: 200, coordinate: "1/1/3" } },
                    },
                });
                await client.notify(methods.client.session.update, {
                    sessionId: params.sessionId,
                    update: {
                        sessionUpdate: "tool_call_update",
                        toolCallId: "tc-exec",
                        title: "brave",
                        status: "in_progress",
                        rawInput: { target: { raw: "brave_web_search" }, body: '{"query":"yemen"}' },
                        content: [{ type: "terminal", terminalId: "term:4" }],
                        _meta: { plurnk: { id: 4, turnId: 1, op: "brave", origin: "model", coordinate: "1/1/4" } },
                    },
                });
                await client.notify(methods.client.session.update, {
                    sessionId: params.sessionId,
                    update: {
                        sessionUpdate: "terminal_output_chunk",
                        terminalId: "term:4",
                        data: Buffer.from("Sana'a result 1\nSana'a result 2\n", "utf8").toString("base64"),
                        _meta: { plurnk: { entryId: 4, target: "brave_web_search" } },
                    },
                });
                await client.notify(methods.client.session.update, {
                    sessionId: params.sessionId,
                    update: {
                        sessionUpdate: "tool_call_update",
                        toolCallId: "tc-exec",
                        title: "brave",
                        status: "completed",
                        rawInput: { target: { raw: "brave_web_search" }, body: '{"query":"yemen"}' },
                        content: [{ type: "terminal", terminalId: "term:4" }],
                        _meta: { plurnk: { id: 4, turnId: 1, op: "brave", origin: "model", status: 200, coordinate: "1/1/4" } },
                    },
                });
            }
            if (text.includes("ASK_PERMISSION")) {
                const perm = await client.request(methods.client.session.requestPermission, {
                    sessionId: params.sessionId,
                    title: "Run command",
                    subject: {
                        type: "command",
                        command: "echo permitted",
                        cwd: "/tmp",
                    },
                    options: [
                        { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
                        { optionId: "allow_always", name: "Allow always", kind: "allow_always" },
                        { optionId: "reject_once", name: "Reject once", kind: "reject_once" },
                        { optionId: "reject_always", name: "Reject always", kind: "reject_always" },
                    ],
                });
                const outcome = perm.outcome.outcome === "selected" ? perm.outcome.optionId : "cancelled";
                const editedBody = (perm as { _meta?: { plurnk?: { body?: string } } })._meta?.plurnk?.body;
                const bodySuffix = editedBody !== undefined ? ` | body=${JSON.stringify(editedBody)}` : "";
                await client.notify(methods.client.session.update, {
                    sessionId: params.sessionId,
                    update: {
                        sessionUpdate: "agent_message_chunk",
                        messageId: "m-1",
                        content: { type: "text", text: `Permission outcome: ${outcome}${bodySuffix}` },
                    },
                });
            } else {
                const reqOutputSchema = (params._meta as { plurnk?: { outputSchema?: Record<string, unknown> } } | undefined)
                    ?.plurnk?.outputSchema;
                observedOutputSchemas.push(reqOutputSchema);
                if (reqOutputSchema !== undefined) {
                    const structured = { summary: text, ok: true };
                    await client.notify(methods.client.session.update, {
                        sessionId: params.sessionId,
                        update: {
                            sessionUpdate: "agent_message_chunk",
                            messageId: "m-1",
                            content: { type: "text", text: JSON.stringify(structured) },
                            _meta: {
                                plurnk: {
                                    id: 2,
                                    op: "done",
                                    status: 200,
                                    data: structured,
                                },
                            },
                        },
                    });
                } else {
                    await client.notify(methods.client.session.update, {
                        sessionId: params.sessionId,
                        update: {
                            sessionUpdate: "agent_message_chunk",
                            messageId: "m-1",
                            content: { type: "text", text: `Answered: ${text.replace(/\r?\n/gu, "\\n")}` },
                        },
                    });
                }
            }
            await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                    sessionUpdate: "usage_update",
                    used: 42,
                    size: 128000,
                    cost: { amount: 0.001, currency: "USD" },
                },
            });
            await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                    sessionUpdate: "state_update",
                    state: "idle",
                    stopReason: "end_turn",
                    _meta: {
                        plurnk: {
                            terminal: { status: 200, turnCount: 1, reason: "end_turn" },
                        },
                    },
                },
            });
            return { messageId: "user-m-1" };
        });

    const acpServer = new AcpServer({ agent: agentApp });
    const httpHandler = createNodeHttpHandler(acpServer);

    const server = http.createServer((req, res) => {
        if (!req.url?.startsWith("/acp")) {
            res.statusCode = 404;
            res.end();
            return;
        }
        void httpHandler(req, res);
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address() as { port: number };
    return {
        url: `http://127.0.0.1:${address.port}/acp`,
        port: address.port,
        observedOutputSchemas,
        async close() {
            await acpServer.close();
            server.closeAllConnections();
            await new Promise<void>((resolve) => server.close(() => resolve()));
        },
    };
};

test("{§cli-workspaces-and-sessions} {§cli-output-channels}: one-shot prompt execution, --session attach-or-create, --json record, and exit codes", async () => {
    const server = await createMockAcpServer();
    try {
        // User's exact reproducer: --session="test01" "Describe this project." must create/resume test01 and succeed!
        const res = await runCli(
            ["--session=test01", "Describe this project."],
            {
                ...process.env,
                PLURNK_ACP_URL: server.url,
                PLURNK_CLIENT_AUTOSTART: "0",
            },
        );
        assert.equal(res.status, 0, `stderr was: ${res.stderr}`);
        assert.equal(res.stderr, "");
        assert.equal(res.stdout, "Answered: Describe this project.\n");
        assert.equal(res.reasoning, "Thinking about: Describe this project.\n");
        const eventLines = res.events
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line) as { sessionUpdate: string });
        assert.ok(eventLines.some((e) => e.sessionUpdate === "session_bound"));
        assert.ok(eventLines.some((e) => e.sessionUpdate === "tool_call_update"));
        assert.ok(eventLines.some((e) => e.sessionUpdate === "usage_update"));
        assert.ok(eventLines.some((e) => e.sessionUpdate === "state_update"));

        // --json output mode emits structured JSON record with .response ({§cli-output-channels})
        const jsonRes = await runCli(
            ["--json", "--session=test01", "JSON check"],
            {
                ...process.env,
                PLURNK_ACP_URL: server.url,
                PLURNK_CLIENT_AUTOSTART: "0",
            },
        );
        assert.equal(jsonRes.status, 0, `stderr was: ${jsonRes.stderr}`);
        const doc = JSON.parse(jsonRes.stdout);
        assert.equal(doc.schemaVersion, 6);
        assert.equal("items" in doc, false);
        assert.match(String(doc.response), /Answered: JSON check/);
    } finally {
        await server.close();
    }
});

test("{§cli-model-selection} {§cli-inline-review}: model/effort flags and permission handling under --yolo and fail-closed non-interactive review", async () => {
    const server = await createMockAcpServer();
    try {
        // With --yolo (default), ASK_PERMISSION is auto-approved
        const yoloRes = await runCli(
            ["--yolo", "--model", "mocktest/mock-v1", "--effort", "high", "--env", "CUSTOM_VAR=ok", "ASK_PERMISSION"],
            {
                ...process.env,
                PLURNK_ACP_URL: server.url,
                PLURNK_CLIENT_AUTOSTART: "0",
            },
        );
        assert.equal(yoloRes.status, 0, `stderr was: ${yoloRes.stderr}`);
        assert.match(yoloRes.stdout, /Permission outcome: allow_once/);

        // Pre-admission rejection on invalid --model, --effort, or reserved --env exits 1 cleanly without hanging ({§cli-model-selection}, {§cli-output-channels})
        const badModelCli = await runCli(
            ["--model=granite", "--session=granite", "Hello"],
            {
                ...process.env,
                PLURNK_ACP_URL: server.url,
                PLURNK_CLIENT_AUTOSTART: "0",
            },
        );
        assert.equal(badModelCli.status, 1);
        assert.match(badModelCli.stderr, /Provider alias 'granite' is not declared\./u);

        const badEffortCli = await runCli(
            ["--effort=bogus", "--session=granite", "Hello"],
            {
                ...process.env,
                PLURNK_ACP_URL: server.url,
                PLURNK_CLIENT_AUTOSTART: "0",
            },
        );
        assert.equal(badEffortCli.status, 1);
        assert.match(badEffortCli.stderr, /Effort 'bogus' is not supported\./u);

        const badEnvCli = await runCli(
            ["--env", "PLURNK_MODEL=illegal", "Hello"],
            {
                ...process.env,
                PLURNK_ACP_URL: server.url,
                PLURNK_CLIENT_AUTOSTART: "0",
            },
        );
        assert.equal(badEnvCli.status, 1);
        assert.match(badEnvCli.stderr, /reserved by the PLURNK platform/u);

        // User's exact PTY Term reproducer: `plurnk --model="granite" --session="granite"` exits 1 cleanly without hanging or writing raw-mode escape queries
        let badModelPtyOut = "";
        const badModelPty = pty.spawn(
            process.execPath,
            [binPath, "--model=granite", "--session=granite"],
            {
                name: "xterm-256color",
                cols: 100,
                rows: 30,
                cwd: repoRoot,
                env: {
                    ...process.env,
                    PLURNK_ACP_URL: server.url,
                    PLURNK_CLIENT_AUTOSTART: "0",
                    NO_COLOR: "1",
                } as Record<string, string>,
            },
        );
        badModelPty.onData((chunk) => {
            badModelPtyOut += chunk;
        });
        const badModelPtyExit = await new Promise<number>((resolveExit, rejectExit) => {
            const timer = setTimeout(() => {
                badModelPty.kill();
                rejectExit(new Error(`PTY hung on --model=granite:\n${badModelPtyOut}`));
            }, 4000);
            badModelPty.onExit(({ exitCode }) => {
                clearTimeout(timer);
                resolveExit(exitCode);
            });
        });
        assert.equal(badModelPtyExit, 1);
        assert.match(badModelPtyOut, /Provider alias 'granite' is not declared\./u);
        assert.doesNotMatch(badModelPtyOut, /\x1b\[\?2004h/u, "Must not enable raw terminal modes before admission succeeds");

        // With PLURNK_CLIENT_YOLO=0 and non-TTY stdin, permission request fails closed (denies/rejects) ({§cli-inline-review})
        const noYoloRes = await runCli(
            ["ASK_PERMISSION"],
            {
                ...process.env,
                PLURNK_ACP_URL: server.url,
                PLURNK_CLIENT_AUTOSTART: "0",
                PLURNK_CLIENT_YOLO: "0",
            },
        );
        assert.match(noYoloRes.stdout + noYoloRes.stderr, /deny|reject|cancelled/i);
    } finally {
        await server.close();
    }
});

test("{§cli-subcommands} {§cli-configuration-source}: CLI subcommands and Functionality family commands", async () => {
    const server = await createMockAcpServer();
    try {
        const updateRes = await runCli(
            ["update"],
            {
                ...process.env,
                PLURNK_ACP_URL: server.url,
                PLURNK_CLIENT_AUTOSTART: "0",
            },
        );
        assert.equal(updateRes.status, 0, `stderr was: ${updateRes.stderr}`);
        assert.match(updateRes.stdout, /catalog: updated \(300 models across 10 providers, \+2 new\)/);
        assert.match(updateRes.stdout, /version: @plurnk\/plurnk-service@4\.3\.3 \(source checkout\) — to update packages, stop the daemon and run: npm install -g --ignore-scripts @plurnk\/plurnk-service@latest @plurnk\/plurnk@latest/);

        const modelsRes = await runCli(
            ["models", "--json"],
            {
                ...process.env,
                PLURNK_ACP_URL: server.url,
                PLURNK_CLIENT_AUTOSTART: "0",
            },
        );
        assert.equal(modelsRes.status, 0, `stderr was: ${modelsRes.stderr}`);

        const wsListRes = await runCli(
            ["workspace", "list", "--json"],
            {
                ...process.env,
                PLURNK_ACP_URL: server.url,
                PLURNK_CLIENT_AUTOSTART: "0",
            },
        );
        assert.equal(wsListRes.status, 0, `stderr was: ${wsListRes.stderr}`);

        const personaRes = await runCli(
            ["persona", "reviewer"],
            {
                ...process.env,
                PLURNK_ACP_URL: server.url,
                PLURNK_CLIENT_AUTOSTART: "0",
            },
        );
        assert.equal(personaRes.status, 0, `stderr was: ${personaRes.stderr}`);
        assert.match(personaRes.stdout, /persona \(Persona\): reviewer \[\*none|persona \(Persona\): reviewer \[none, \*reviewer\]/);

        const sysPromptRes = await runCli(
            ["--system-prompt", "Act as security auditor.", "--json", "hello"],
            {
                ...process.env,
                PLURNK_ACP_URL: server.url,
                PLURNK_CLIENT_AUTOSTART: "0",
                PLURNK_PERSONA: "reviewer",
            },
        );
        assert.equal(sysPromptRes.status, 0, `stderr was: ${sysPromptRes.stderr}`);
        const sysPromptPayload = JSON.parse(sysPromptRes.stdout) as { configOptions?: Array<{ configId: string; currentValue: string }> };
        assert.equal(
            sysPromptPayload.configOptions?.find((o) => o.configId === "persona")?.currentValue,
            "custom",
            "--system-prompt must seed session role and override ambient PLURNK_PERSONA",
        );

        const schedHelpRes = await runCli(
            ["schedule", "--help"],
            {
                ...process.env,
                PLURNK_ACP_URL: server.url,
                PLURNK_CLIENT_AUTOSTART: "0",
            },
        );
        assert.equal(schedHelpRes.status, 0, `stderr was: ${schedHelpRes.stderr}`);
        assert.match(schedHelpRes.stdout, /--manual/);
        assert.match(schedHelpRes.stdout, /--step <server>\.<tool>/);

        const schedAddRes = await runCli(
            [
                "schedule",
                "add",
                "deploy-macro",
                "--manual",
                "--step",
                "plurnk.sh",
                '{"text":"echo hi"}',
                "--aside",
                "Run deploy",
                "--step",
                "github.create_release",
                '{"tag":"v1.0.0"}',
            ],
            {
                ...process.env,
                PLURNK_ACP_URL: server.url,
                PLURNK_CLIENT_AUTOSTART: "0",
            },
        );
        assert.equal(schedAddRes.status, 0, `stderr was: ${schedAddRes.stderr}`);
        assert.match(schedAddRes.stdout, /deploy-macro\s+active\s+macro\s+manual\s+2 steps: plurnk\.sh → github\.create_release/);

        const schedShowRes = await runCli(
            ["schedule", "show", "deploy-macro"],
            {
                ...process.env,
                PLURNK_ACP_URL: server.url,
                PLURNK_CLIENT_AUTOSTART: "0",
            },
        );
        assert.equal(schedShowRes.status, 0, `stderr was: ${schedShowRes.stderr}`);
        assert.match(schedShowRes.stdout, /rule:\s+manual/);
        assert.match(schedShowRes.stdout, /#0\s+plurnk\.sh/);
        assert.match(schedShowRes.stdout, /#1\s+github\.create_release/);

        const schedRunRes = await runCli(
            ["schedule", "run", "deploy-macro"],
            {
                ...process.env,
                PLURNK_ACP_URL: server.url,
                PLURNK_CLIENT_AUTOSTART: "0",
            },
        );
        assert.equal(schedRunRes.status, 0, `stderr was: ${schedRunRes.stderr}`);
        assert.match(schedRunRes.stdout, /#0\s+plurnk\.sh\s+200\s+— plurnk\.sh ok/);
        assert.match(schedRunRes.stdout, /#1\s+github\.create_release\s+200\s+— github\.create_release ok/);

        const schedDoneRes = await runCli(
            ["schedule", "done", "deploy-macro"],
            {
                ...process.env,
                PLURNK_ACP_URL: server.url,
                PLURNK_CLIENT_AUTOSTART: "0",
            },
        );
        assert.equal(schedDoneRes.status, 0, `stderr was: ${schedDoneRes.stderr}`);
        assert.match(schedDoneRes.stdout, /deploy-macro\s+done/);

        const schedBlockedRes = await runCli(
            ["schedule", "run", "deploy-macro"],
            {
                ...process.env,
                PLURNK_ACP_URL: server.url,
                PLURNK_CLIENT_AUTOSTART: "0",
            },
        );
        assert.equal(schedBlockedRes.status, 1, `expected exit 1 on 409 already-done, got ${schedBlockedRes.status}`);
        assert.match(schedBlockedRes.stderr, /already done/);
        assert.match(
            schedBlockedRes.stderr,
            /Reopen 'deploy-macro' or set its rule to "manual" to run it again\./,
        );

        const schedReopenRes = await runCli(
            ["schedule", "reopen", "deploy-macro"],
            {
                ...process.env,
                PLURNK_ACP_URL: server.url,
                PLURNK_CLIENT_AUTOSTART: "0",
            },
        );
        assert.equal(schedReopenRes.status, 0, `stderr was: ${schedReopenRes.stderr}`);
        assert.match(schedReopenRes.stdout, /deploy-macro\s+open/);
    } finally {
        await server.close();
    }
});

test("{§cli-term-mode} {§cli-interactive-command-discovery} {§cli-sessions-topology} {§cli-inline-review} {§cli-problems-and-notices} {§cli-configuration-source} {§cli-conformance}: interactive session streams, gate hash resolution, slash commands, problems, notices, and Term PTY waterfall", async () => {
    const server = await createMockAcpServer();
    try {
        const compRes = await runCli(
            ["completion", "bash"],
            {
                ...process.env,
                PLURNK_ACP_URL: server.url,
                PLURNK_CLIENT_AUTOSTART: "0",
            },
        );
        assert.equal(compRes.status, 0);
        assert.match(compRes.stdout, /plurnk/);

        // Exercise internal interactive session controller over all 5 streams (stdin, stdout, stderr, events, reasoning)
        const sessionIn = new PassThrough();
        const sessionOut = new PassThrough();
        const sessionErr = new PassThrough();
        const sessionEvents = new PassThrough();
        const reasoningStream = new PassThrough();
        const sessionOpts = assembleCliCommonOptions(
            { session: "repl01" },
            {
                ...process.env,
                PLURNK_ACP_URL: server.url,
                PLURNK_CLIENT_AUTOSTART: "0",
                PLURNK_CLIENT_YOLO: "0",
            },
            repoRoot,
        );
        const sessionPromise = runReplSession(sessionOpts, {
            stdin: sessionIn,
            stdout: sessionOut,
            stderr: sessionErr,
            events: sessionEvents,
            reasoning: reasoningStream,
        });

        const stdoutLines: string[] = [];
        const stderrObjs: Record<string, unknown>[] = [];
        const eventObjs: Record<string, unknown>[] = [];
        let reasoningText = "";

        const stdoutRl = readline.createInterface({ input: sessionOut, terminal: false });
        const stderrRl = readline.createInterface({ input: sessionErr, terminal: false });
        const eventsRl = readline.createInterface({ input: sessionEvents, terminal: false });
        reasoningStream.setEncoding("utf8");
        reasoningStream.on("data", (chunk: string) => {
            reasoningText += chunk;
        });

        const stdoutWaiters: Array<{ pred: (line: string) => boolean; resolve: (line: string) => void }> = [];
        const stderrWaiters: Array<{ pred: (obj: Record<string, unknown>) => boolean; resolve: (obj: Record<string, unknown>) => void }> = [];
        const eventWaiters: Array<{ pred: (obj: Record<string, unknown>) => boolean; resolve: (obj: Record<string, unknown>) => void }> = [];

        stdoutRl.on("line", (line) => {
            stdoutLines.push(line);
            for (let i = stdoutWaiters.length - 1; i >= 0; i -= 1) {
                if (stdoutWaiters[i]!.pred(line)) {
                    const w = stdoutWaiters.splice(i, 1)[0]!;
                    w.resolve(line);
                }
            }
        });
        stderrRl.on("line", (line) => {
            const obj = JSON.parse(line) as Record<string, unknown>;
            stderrObjs.push(obj);
            for (let i = stderrWaiters.length - 1; i >= 0; i -= 1) {
                if (stderrWaiters[i]!.pred(obj)) {
                    const w = stderrWaiters.splice(i, 1)[0]!;
                    w.resolve(obj);
                }
            }
        });
        eventsRl.on("line", (line) => {
            const obj = JSON.parse(line) as Record<string, unknown>;
            eventObjs.push(obj);
            for (let i = eventWaiters.length - 1; i >= 0; i -= 1) {
                if (eventWaiters[i]!.pred(obj)) {
                    const w = eventWaiters.splice(i, 1)[0]!;
                    w.resolve(obj);
                }
            }
        });

        const waitStdout = (pred: (line: string) => boolean): Promise<string> => {
            const existing = stdoutLines.find(pred);
            if (existing !== undefined) return Promise.resolve(existing);
            return new Promise((resolve) => stdoutWaiters.push({ pred, resolve }));
        };
        const waitStderr = (pred: (obj: Record<string, unknown>) => boolean): Promise<Record<string, unknown>> => {
            const existing = stderrObjs.find(pred);
            if (existing !== undefined) return Promise.resolve(existing);
            return new Promise((resolve) => stderrWaiters.push({ pred, resolve }));
        };
        const waitEvent = (pred: (obj: Record<string, unknown>) => boolean): Promise<Record<string, unknown>> => {
            const existing = eventObjs.find(pred);
            if (existing !== undefined) return Promise.resolve(existing);
            return new Promise((resolve) => eventWaiters.push({ pred, resolve }));
        };

        const boundEvent = await waitEvent((e) => e.sessionUpdate === "session_bound");
        assert.ok(Array.isArray(boundEvent.history), "session_bound carries history array");
        assert.ok(Array.isArray(boundEvent.sessions), "session_bound carries sessions array");
        assert.ok(Array.isArray(boundEvent.workspaces), "session_bound carries workspaces array");
        await waitStdout((l) => l === "workspace: test-ws");

        // Slash commands -> output on stdout stream
        sessionIn.write("/model\n");
        await waitStdout((l) => l.includes("model (Model): mocktest/mock-v1"));

        sessionIn.write("/persona reviewer\n");
        await waitStdout((l) => l.includes("persona (Persona): reviewer"));
        sessionIn.write("/persona none\n");
        await waitStdout((l) => l.includes("persona (Persona): none"));

        // /loops and /loop 1
        sessionIn.write("/loops\n");
        await waitStdout((l) => l === "  1: First loop question…");
        await waitStdout((l) => l === "  2: ~helper: Cancelled loop 🛑");
        sessionIn.write("/loop 1\n");
        const loopReplayEvent = await waitEvent((e) => e.sessionUpdate === "loop_replay" && e.loopSeq === 1);
        assert.ok(Array.isArray(loopReplayEvent.history) && loopReplayEvent.history.length === 2);

        // Unknown command -> structured Problem JSONL on stderr stream
        sessionIn.write("/nonexistent\n");
        const errObj = await waitStderr((e) => e.type === "https://problems.plurnk.xyz/client/unknown-command");
        assert.equal(errObj.status, 400);

        // Direct MCP expression -> routes to op.exec ({§cli-term-mode})
        sessionIn.write('plurnk.read({ path: "file:///tmp/test.txt" })\n');
        await waitStdout((l) => l === 'OP_EXEC_OK: plurnk.read({ path: "file:///tmp/test.txt" })');
        sessionIn.write('await plurnk.read({ path: "file:///tmp/test.txt" });\n');
        await waitStdout((l) => l === 'OP_EXEC_OK: await plurnk.read({ path: "file:///tmp/test.txt" });');
        sessionIn.write("!echo hi\n");
        await waitStdout((l) => l === 'OP_EXEC_OK: plurnk.sh({"command":"echo hi"})');
        sessionIn.write("plurnk.read(BAD_SYNTAX)\n");
        await waitStdout((l) => l === "OP_EXEC_PROBLEM: invalid statement");
        sessionIn.write("/rewind 1/1/1\n");
        await waitStdout((l) => l === "rewound: after:1/1/1 (restored 1)");
        await waitEvent(
            (e) => e.sessionUpdate === "session_rewound" && e.cursorId === "after:1/1/1",
        );

        // Bracketed paste multiline submission -> single prompt with preserved newlines
        sessionIn.write("\x1b[200~Bracketed line 1\nBracketed line 2\x1b[201~\n");
        await waitStdout((l) => l === "Answered: Bracketed line 1\\nBracketed line 2");

        // Backslash line continuation -> single prompt with preserved newline
        sessionIn.write("Continued line 1 \\\nContinued line 2\n");
        await waitStdout((l) => l === "Answered: Continued line 1 \\nContinued line 2");

        // /import <path> stages local file and emits composer_updated, then prepends to next prompt
        sessionIn.write("/import package.json\n");
        const composerEvent = await waitEvent(
            (e) => e.sessionUpdate === "composer_updated" && e.source === "import" && e.path === "package.json",
        );
        assert.match(String(composerEvent.text ?? ""), /"@plurnk\/plurnk"/u);
        sessionIn.write("Summarize imported package\n");
        await waitStdout((l) => l.includes("Answered:") && l.includes("@plurnk/plurnk") && l.includes("Summarize imported package"));

        // Prompt that triggers a permission gate while yolo is off
        sessionIn.write("ASK_PERMISSION\n");
        const permEvent = await waitEvent((e) => e.sessionUpdate === "permission_request");
        const gateId = String(permEvent.id ?? "");
        assert.match(gateId, /^[0-9a-f]{8}$/u);

        // /review lists the pending gate with its @<id> hash
        sessionIn.write("/review\n");
        await waitStdout((l) => l.includes(`@${gateId}`) && l.includes("permission"));

        // Unknown @<id> hash is refused with 404 gate-not-found while keeping the pending gate open
        sessionIn.write("/approve @deadbeef allow_always\n");
        const unknownIdErr = await waitStderr(
            (e) => e.type === "https://problems.plurnk.xyz/client/gate-not-found" && String(e.detail ?? "").includes("deadbeef"),
        );
        assert.equal(unknownIdErr.status, 404);

        // /edit @<id> with bracketed-paste multiline body preserves embedded newlines
        sessionIn.write(`\x1b[200~/edit @${gateId} edited line 1\nedited line 2\x1b[201~\n`);
        const resolvedEvent = await waitEvent((e) => e.sessionUpdate === "gate_resolved" && e.id === gateId);
        assert.deepEqual(resolvedEvent.outcome, { outcome: "selected", optionId: "allow_once" });

        await waitStdout((l) => l === 'Permission outcome: allow_once | body="edited line 1\\nedited line 2"');
        assert.ok(!stdoutLines.some((l) => l.startsWith("approved ")), "stdout must stay free of gate resolution acks");
        await waitEvent((e) => e.sessionUpdate === "state_update" && e.state === "idle");
        assert.match(reasoningText, /Thinking about: ASK_PERMISSION/);

        sessionIn.write("/quit\n");
        const exitCode = await sessionPromise;
        stdoutRl.close();
        stderrRl.close();
        eventsRl.close();
        assert.equal(exitCode, 0);

        // Exercise interactive Term mode in a real PTY + headless xterm and verify waterfall spacing and previews
        const xterm = new Terminal({ cols: 100, rows: 45, allowProposedApi: true });
        let rawPty = "";
        const termPty = pty.spawn(
            process.execPath,
            [binPath, "--session=term01"],
            {
                name: "xterm-256color",
                cols: 100,
                rows: 45,
                cwd: repoRoot,
                env: {
                    ...process.env,
                    PLURNK_ACP_URL: server.url,
                    PLURNK_CLIENT_AUTOSTART: "0",
                    NO_COLOR: "1",
                } as Record<string, string>,
            },
        );
        try {
            termPty.onData((chunk) => {
                rawPty += chunk;
                xterm.write(chunk);
            });
            const waitPty = (re: RegExp, timeoutMs = 5000): Promise<void> =>
                new Promise((resolveWait, rejectWait) => {
                    if (re.test(rawPty)) {
                        resolveWait();
                        return;
                    }
                    const start = Date.now();
                    const iv = setInterval(() => {
                        if (re.test(rawPty)) {
                            clearInterval(iv);
                            resolveWait();
                        } else if (Date.now() - start > timeoutMs) {
                            clearInterval(iv);
                            rejectWait(new Error(`Timed out waiting for ${String(re)} in Term PTY:\n${rawPty}`));
                        }
                    }, 25);
                });
            await waitPty(/workspace: test-ws/u);
            await new Promise((r) => setTimeout(r, 100));
            termPty.write("TERM_WATERFALL_CHECK\r");
            await waitPty(/Answered: TERM_WATERFALL_CHECK/u);
            await new Promise((r) => setTimeout(r, 150));

            const buf = xterm.buffer.active;
            const screenLines: string[] = [];
            for (let i = 0; i < buf.length; i += 1) {
                const line = (buf.getLine(i)?.translateToString(true) ?? "").trimEnd();
                screenLines.push(line);
            }
            const readIdx = screenLines.findIndex((l) => l.startsWith("📖 (file:///tmp/test.txt)"));
            const findIdx = screenLines.findIndex((l) => l.startsWith("🔍 (workspace:///*)"));
            assert.ok(readIdx >= 0 && findIdx >= 0, `Expected READ and FIND rows on screen:\n${screenLines.join("\n")}`);
            assert.equal(findIdx, readIdx + 1, "Consecutive READ and FIND rows must have zero blank lines between them");
            assert.ok(!screenLines.some((l) => l.includes('[{"path":"workspace:///notes/**"}]')), "FIND result body must not be shown");
            assert.ok(screenLines.some((l) => l === "🗒️"), `Model NOTE must render 🗒️ glyph:\n${screenLines.join("\n")}`);
            assert.ok(screenLines.some((l) => l.startsWith("⚙️  brave (brave_web_search)")), `Runtime execution row must render with two spaces after gear:\n${screenLines.join("\n")}`);
            assert.ok(!screenLines.some((l) => l.includes('{"query":"yemen"}')), "MCP request body must not be shown in Term");
            assert.ok(!screenLines.some((l) => l.includes("Sana'a result 1")), "Concluded execution output must not preview in Term");
            assert.ok(screenLines.some((l) => /^🐹 1 turn · \d+ms/u.test(l)), `Model reply must render with hamster glyph and inline loop summary:\n${screenLines.join("\n")}`);

            termPty.write("/model\r");
            await waitPty(/model \(Model\): mocktest\/mock-v1/u);
            termPty.write("/loops\r");
            await waitPty(/1: First loop question/u);

            // /quit in PTY Term must exit cleanly with code 0 on its own without kill()
            const termExitCode = await new Promise<number>((resolveExit, rejectExit) => {
                const timer = setTimeout(() => {
                    termPty.kill();
                    rejectExit(new Error("Term PTY hung after /quit"));
                }, 4000);
                termPty.onExit(({ exitCode }) => {
                    clearTimeout(timer);
                    resolveExit(exitCode);
                });
                termPty.write("/quit\r");
            });
            assert.equal(termExitCode, 0);
        } finally {
            try {
                termPty.kill();
            } catch {
                // already exited
            }
            xterm.dispose();
        }
    } finally {
        await server.close();
    }
});

test("{§cli-invocation} {§cli-output-channels} {§cli-configuration-source}: one-shot --output-schema (inline, @file, exit 64 refusals, --json structuredOutput) and CLI + interactive /personas --output-schema", async () => {
    const server = await createMockAcpServer();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "plurnk-intg-output-schema-"));
    try {
        const schemaObj = {
            type: "object",
            additionalProperties: false,
            required: ["summary", "ok"],
            properties: {
                summary: { type: "string" },
                ok: { type: "boolean" },
            },
        };
        const schemaPath = path.join(tmpDir, "out.schema.json");
        fs.writeFileSync(schemaPath, JSON.stringify(schemaObj), "utf8");
        const baseEnv = {
            ...process.env,
            PLURNK_ACP_URL: server.url,
            PLURNK_CLIENT_AUTOSTART: "0",
        };

        // 1. Plain text one-shot with inline --output-schema emits canonical JSON on stdout
        const inlineRes = await runCli(
            ["--output-schema", JSON.stringify(schemaObj), "Summarize release"],
            baseEnv,
        );
        assert.equal(inlineRes.status, 0, `stderr was: ${inlineRes.stderr}`);
        assert.equal(inlineRes.stderr, "");
        assert.deepEqual(JSON.parse(inlineRes.stdout), { summary: "Summarize release", ok: true });
        assert.deepEqual(server.observedOutputSchemas[0], schemaObj);

        // 2. --json one-shot with @file --output-schema populates structuredOutput
        const fileJsonRes = await runCli(
            ["--json", "--output-schema", `@${schemaPath}`, "Check status"],
            baseEnv,
        );
        assert.equal(fileJsonRes.status, 0, `stderr was: ${fileJsonRes.stderr}`);
        const jsonDoc = JSON.parse(fileJsonRes.stdout) as {
            schemaVersion: number;
            response: string;
            structuredOutput?: Record<string, unknown>;
        };
        assert.equal(jsonDoc.schemaVersion, 6);
        assert.deepEqual(jsonDoc.structuredOutput, { summary: "Check status", ok: true });
        assert.deepEqual(JSON.parse(jsonDoc.response), { summary: "Check status", ok: true });
        assert.deepEqual(server.observedOutputSchemas[1], schemaObj);

        // 3. Invalid JSON, non-object root, unreadable @file, acp, ! <command>, and subcommands exit 64
        const offlineEnv = {
            ...process.env,
            PLURNK_ACP_URL: "http://127.0.0.1:1/acp",
            PLURNK_CLIENT_AUTOSTART: "0",
        };
        for (const badArgs of [
            ["--output-schema", "not-json", "hello"],
            ["--output-schema", "[1,2,3]", "hello"],
            ["--output-schema", "@", "hello"],
            ["--output-schema", `@${path.join(tmpDir, "missing.json")}`, "hello"],
            ["acp", "--output-schema", '{"type":"object"}'],
            ["--output-schema", '{"type":"object"}', "! echo hi"],
            ["models", "--output-schema", '{"type":"object"}'],
        ]) {
            const badRes = await runCli(badArgs, offlineEnv);
            assert.equal(badRes.status, 64, `expected exit 64 for ${badArgs.join(" ")}, got ${String(badRes.status)}: ${badRes.stderr}`);
        }

        // 4. CLI personas add / list / replace --output-schema (inline, @file, and none)
        const addRes = await runCli(
            [
                "personas",
                "add",
                "structured-reviewer",
                "--model",
                "mocktest/mock-v1",
                "--effort",
                "high",
                "--description",
                "Structured code reviewer",
                "--body",
                "Emit structured review JSON.",
                "--output-schema",
                `@${schemaPath}`,
            ],
            baseEnv,
        );
        assert.equal(addRes.status, 0, `stderr was: ${addRes.stderr}`);
        assert.match(addRes.stdout, /structured-reviewer\s+active\s+Structured code reviewer\s+model=mocktest\/mock-v1\s+effort=high\s+outputSchema/u);

        const listWithSchema = await runCli(["personas", "list"], baseEnv);
        assert.equal(listWithSchema.status, 0);
        assert.match(listWithSchema.stdout, /structured-reviewer\s+active\s+Structured code reviewer\s+model=mocktest\/mock-v1\s+effort=high\s+outputSchema/u);

        const replaceNoneRes = await runCli(
            [
                "personas",
                "replace",
                "structured-reviewer",
                "--description",
                "Structured code reviewer",
                "--body",
                "Emit prose.",
                "--output-schema",
                "none",
            ],
            baseEnv,
        );
        assert.equal(replaceNoneRes.status, 0, `stderr was: ${replaceNoneRes.stderr}`);
        assert.doesNotMatch(replaceNoneRes.stdout, /outputSchema/u);

        const listCleared = await runCli(["personas", "list"], baseEnv);
        assert.equal(listCleared.status, 0);
        assert.match(listCleared.stdout, /structured-reviewer\s+active\s+Structured code reviewer/u);
        assert.doesNotMatch(listCleared.stdout, /outputSchema/u);

        // 5. Interactive Term /personas add|replace|list resolves @<file> relative to client launch directory
        const sessionIn = new PassThrough();
        const sessionOut = new PassThrough();
        const sessionErr = new PassThrough();
        const sessionEvents = new PassThrough();
        const reasoningStream = new PassThrough();
        const replOpts = assembleCliCommonOptions(
            { session: "persona-schema-repl" },
            {
                ...baseEnv,
                PLURNK_CLIENT_YOLO: "0",
            },
            tmpDir,
        );
        const outLines: string[] = [];
        const outRl = readline.createInterface({ input: sessionOut, terminal: false });
        const outWaiters: Array<{ pred: (l: string) => boolean; resolve: (l: string) => void }> = [];
        outRl.on("line", (line) => {
            outLines.push(line);
            for (let i = outWaiters.length - 1; i >= 0; i -= 1) {
                if (outWaiters[i]!.pred(line)) {
                    const w = outWaiters.splice(i, 1)[0]!;
                    w.resolve(line);
                }
            }
        });
        const waitLine = (pred: (l: string) => boolean): Promise<string> => {
            const found = outLines.find(pred);
            if (found !== undefined) return Promise.resolve(found);
            return new Promise((r) => outWaiters.push({ pred, resolve: r }));
        };

        const replPromise = runReplSession(replOpts, {
            stdin: sessionIn,
            stdout: sessionOut,
            stderr: sessionErr,
            events: sessionEvents,
            reasoning: reasoningStream,
        });
        await waitLine((l) => l === "workspace: test-ws");
        sessionIn.write('/personas add repl-extractor --description "Extractor" --body "Extract." --output-schema @out.schema.json\n');
        await waitLine((l) => l.includes("repl-extractor") && l.includes("outputSchema"));
        sessionIn.write('/personas replace repl-extractor --description "Extractor" --body "Extract." --output-schema none\n');
        await waitLine((l) => l.includes("repl-extractor") && !l.includes("outputSchema"));
        sessionIn.write("! echo PASSIVE_ONLY\n");
        await waitLine((l) => l.includes("OP_EXEC_OK:") && l.includes("PASSIVE_ONLY"));
        sessionIn.write("!! echo SHELL_TURN_WAKE\n");
        await waitLine((l) => l.includes("OP_EXEC_OK:") && l.includes("SHELL_TURN_WAKE"));
        await waitLine((l) => l.includes("$ echo SHELL_TURN_WAKE"));
        sessionIn.write("/quit\n");
        assert.equal(await replPromise, 0);
        outRl.close();

        // 6. One-shot `! <command>` passive shell escape vs `!! <command>` shell-turn submission (#348)
        const emptySingle = await runCli(["!   "], baseEnv);
        assert.equal(emptySingle.status, 64);

        const emptyDouble = await runCli(["!!   "], baseEnv);
        assert.equal(emptyDouble.status, 64);

        const passiveOk = await runCli(["! ! test -f missing"], baseEnv);
        assert.equal(passiveOk.status, 0, `stderr: ${passiveOk.stderr}`);
        assert.match(passiveOk.stdout, /OP_EXEC_OK:.*! test -f missing/u);
        assert.equal(passiveOk.reasoning, "", "single ! must not wake model reasoning/turns");

        const passiveFail = await runCli(["! EXIT_7"], baseEnv);
        assert.equal(passiveFail.status, 4);
        assert.equal(passiveFail.stdout, "out7\n");
        assert.equal(passiveFail.stderr, "err7\n");

        const passiveCancel = await runCli(["! CANCEL_499"], baseEnv);
        assert.equal(passiveCancel.status, 3);

        const shellTurnRes = await runCli(["!! EXIT_7"], baseEnv);
        assert.equal(shellTurnRes.status, 0, `stderr: ${shellTurnRes.stderr}`);
        assert.match(shellTurnRes.stdout, /\$ EXIT_7 \(exit 7\)/u);
        assert.match(shellTurnRes.stdout, /out7/u);
        assert.match(shellTurnRes.stdout, /err7/u);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
        await server.close();
    }
});

test("{§cli-invocation} {§cli-output-channels}: one-shot --json --share exports ATIF-v1.7 trajectory.json (extra.partial === true) in finally across prompt error, --timeout-ms, and SIGINT cancellation without masking non-zero exit status (#377)", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "plurnk-intg-share-finally-"));
    const shareRequests: string[] = [];
    let failShareEndpoint = false;
    let hangCancelForever = false;

    const agentApp = createAcpAgent({ name: "share-finally-agent" })
        .onRequest(methods.agent.initialize, async () => ({
            protocolVersion: PROTOCOL_VERSION,
            info: { name: "@plurnk/plurnk-service", version: "14.9.1" },
            capabilities: { session: { prompt: {}, resume: {} } },
        }))
        .onRequest(methods.agent.session.new, async ({ params }) => {
            const plurnk = ((params._meta as { plurnk?: { session?: string; workspace?: string } } | undefined)?.plurnk ?? {});
            const wsName = plurnk.workspace ?? "bench-ws";
            const sessName = plurnk.session ?? "solver";
            return {
                sessionId: `7#${sessName}`,
                configOptions: [],
                _meta: {
                    plurnk: {
                        workspace: { id: 7, name: wsName, projectRoot: params.cwd },
                        session: { name: sessName },
                        sessionName: sessName,
                    },
                },
            };
        })
        .onNotification(methods.agent.session.cancel, async () => {
            // Leave turn unsettled when hangCancelForever is true so cancelGraceMs resolves partial run
        })
        .onRequest(
            "_plurnk/action",
            (raw) => raw as { kind: string },
            async () => ({ sessions: [] }),
        )
        .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
            const text = params.prompt
                .filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
                .map((b) => b.text)
                .join("\n");
            if (text.includes("THROW_RPC")) {
                throw new RequestError(-32000, "Model provider rejected request", {
                    type: "https://problems.plurnk.xyz/provider/request-failed",
                    title: "Provider request failed",
                    status: 502,
                    detail: "Model provider rejected request.",
                });
            }
            await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                    sessionUpdate: "state_update",
                    state: "running",
                    _meta: { plurnk: { loopSeq: 1 } },
                },
            });
            await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                    sessionUpdate: "agent_message_chunk",
                    messageId: "m-partial",
                    content: { type: "text", text: "Partial work before interruption" },
                },
            });
            if (text.includes("SETTLE_ERROR_500")) {
                await client.notify(methods.client.session.update, {
                    sessionId: params.sessionId,
                    update: {
                        sessionUpdate: "state_update",
                        state: "idle",
                        stopReason: "error",
                        _meta: {
                            plurnk: {
                                terminal: {
                                    loopId: 1,
                                    status: 500,
                                    turnCount: 1,
                                },
                            },
                        },
                    },
                });
                return { messageId: "m-err" };
            }
            if (hangCancelForever) {
                return { messageId: "m-hang" };
            }
            return { messageId: "m-ok" };
        });

    const acpServer = new AcpServer({ agent: agentApp });
    const acpHandler = createNodeHttpHandler(acpServer);
    const httpServer = http.createServer((req, res) => {
        if (req.url?.startsWith("/share")) {
            shareRequests.push(req.url);
            if (failShareEndpoint) {
                res.writeHead(503, { "content-type": "application/problem+json" });
                res.end(
                    JSON.stringify({
                        type: "https://problems.plurnk.xyz/service/unavailable",
                        title: "Share unavailable",
                        status: 503,
                        detail: "Share endpoint unavailable during teardown.",
                    }),
                );
                return;
            }
            const parsedUrl = new URL(req.url, "http://127.0.0.1");
            const atifDoc = {
                schema_version: "ATIF-v1.7",
                session_id: `7#${parsedUrl.searchParams.get("session") ?? "solver"}`,
                agent: { name: "@plurnk/plurnk-service", version: "14.9.1" },
                steps: [
                    { step_id: 1, source: "user", message: "solve benchmark" },
                    { step_id: 2, source: "agent", message: "Partial work before interruption" },
                ],
                extra: {
                    partial: true,
                    workspaceId: Number(parsedUrl.searchParams.get("workspaceId") ?? "7"),
                },
            };
            const body = Buffer.from(JSON.stringify(atifDoc), "utf8");
            res.writeHead(200, {
                "content-type": "application/json; charset=utf-8",
                "content-length": String(body.byteLength),
                "content-disposition": 'attachment; filename="trajectory.json"',
            });
            res.end(body);
            return;
        }
        acpHandler(req, res);
    });
    await new Promise<void>((r) => httpServer.listen(0, "127.0.0.1", () => r()));
    const addr = httpServer.address();
    assert.ok(addr && typeof addr === "object");

    const baseEnv = {
        ...process.env,
        HOME: tmpDir,
        XDG_CONFIG_HOME: path.join(tmpDir, "config"),
        XDG_STATE_HOME: path.join(tmpDir, "state"),
        PLURNK_ACP_URL: `http://127.0.0.1:${String(addr.port)}/acp`,
        PLURNK_CLIENT_AUTOSTART: "0",
    };

    try {
        // 1. Thrown JSON-RPC error during session/prompt -> exits 1, stdout has single valid Problem JSON, trajectory.json written!
        const rpcTraj = path.join(tmpDir, "rpc-error", "trajectory.json");
        const rpcRes = await runCli(
            ["--json", "--workspace", "bench-ws", "--session", "solver", "--share", rpcTraj, "THROW_RPC"],
            baseEnv,
        );
        assert.equal(rpcRes.status, 1);
        assert.equal(rpcRes.stderr, "", "--json stderr must remain silent");
        const rpcDoc = JSON.parse(rpcRes.stdout) as { schemaVersion: number; problem?: { status?: number } };
        assert.equal(rpcDoc.schemaVersion, 6);
        assert.equal(rpcDoc.problem?.status, 502);
        assert.equal(fs.existsSync(rpcTraj), true, "trajectory.json must be exported when session/prompt throws");
        const rpcAtif = JSON.parse(fs.readFileSync(rpcTraj, "utf8")) as {
            schema_version: string;
            extra?: { partial?: boolean; workspaceId?: number };
        };
        assert.equal(rpcAtif.schema_version, "ATIF-v1.7");
        assert.equal(rpcAtif.extra?.partial, true);
        assert.equal(rpcAtif.extra?.workspaceId, 7);

        // 2. Settled 500 terminal loop failure -> exits 4, trajectory.json written into directory with --format atif
        const errLogsDir = path.join(tmpDir, "harbor-logs");
        fs.mkdirSync(errLogsDir, { recursive: true });
        fs.writeFileSync(path.join(errLogsDir, "agent.log"), "existing log\n", "utf8");
        const errRes = await runCli(
            [
                "--json",
                "--workspace",
                "bench-ws",
                "--session",
                "solver",
                "--share",
                errLogsDir,
                "--format",
                "atif",
                "SETTLE_ERROR_500",
            ],
            baseEnv,
        );
        assert.equal(errRes.status, 4);
        assert.equal(errRes.stderr, "");
        assert.equal(JSON.parse(errRes.stdout).finalStatus, 500);
        const dirTrajPath = path.join(errLogsDir, "trajectory.json");
        assert.equal(fs.existsSync(dirTrajPath), true);
        assert.equal(JSON.parse(fs.readFileSync(dirTrajPath, "utf8")).extra?.partial, true);

        // 3. --timeout-ms cancellation (with cancel-grace-ms expiry) -> exits 4 (unsettled stream after grace) or 3, trajectory.json written!
        hangCancelForever = true;
        const timeoutTraj = path.join(tmpDir, "timeout-trajectory.json");
        const timeoutRes = await runCli(
            [
                "--json",
                "--workspace",
                "bench-ws",
                "--session",
                "solver",
                "--timeout-ms",
                "80",
                "--cancel-grace-ms",
                "80",
                "--share",
                timeoutTraj,
                "HANG_ME",
            ],
            baseEnv,
        );
        assert.notEqual(timeoutRes.status, 0);
        assert.equal(timeoutRes.stderr, "");
        assert.equal(JSON.parse(timeoutRes.stdout).timedOut, true);
        assert.equal(fs.existsSync(timeoutTraj), true, "timed-out prompt must still export trajectory.json");
        assert.equal(JSON.parse(fs.readFileSync(timeoutTraj, "utf8")).extra?.partial, true);

        // 4. SIGINT interruption -> exits 130, trajectory.json written, stdout single JSON record, stderr silent
        const sigintTraj = path.join(tmpDir, "sigint-trajectory.json");
        const sigintRes = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolveRun, rejectRun) => {
            const child = spawn(
                process.execPath,
                [
                    binPath,
                    "--json",
                    "--workspace",
                    "bench-ws",
                    "--session",
                    "solver",
                    "--cancel-grace-ms",
                    "80",
                    "--share",
                    sigintTraj,
                    "HANG_SIGINT",
                ],
                { cwd: repoRoot, env: baseEnv, stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"] },
            );
            child.stdin!.end();
            let stdout = "";
            let stderr = "";
            let sentSigint = false;
            const fd3 = child.stdio[3] as Readable;
            child.stdout!.setEncoding("utf8");
            child.stderr!.setEncoding("utf8");
            fd3.setEncoding("utf8");
            child.stdout!.on("data", (c: string) => {
                stdout += c;
            });
            child.stderr!.on("data", (c: string) => {
                stderr += c;
            });
            fd3.on("data", (c: string) => {
                if (!sentSigint && c.includes('"state":"running"')) {
                    sentSigint = true;
                    child.kill("SIGINT");
                }
            });
            child.on("error", rejectRun);
            child.on("close", (status) => resolveRun({ status, stdout, stderr }));
        });
        assert.equal(sigintRes.status, 130);
        assert.equal(sigintRes.stderr, "");
        assert.equal(JSON.parse(sigintRes.stdout).finalStatus, 502);
        assert.equal(fs.existsSync(sigintTraj), true, "SIGINT-interrupted prompt must still export trajectory.json");

        // 5. Best-effort --share failure on an already-failed prompt never masks primary exit code or pollutes --json streams
        hangCancelForever = false;
        failShareEndpoint = true;
        const brokenShareRes = await runCli(
            [
                "--json",
                "--workspace",
                "bench-ws",
                "--session",
                "solver",
                "--share",
                path.join(tmpDir, "unwritten.json"),
                "SETTLE_ERROR_500",
            ],
            baseEnv,
        );
        assert.equal(brokenShareRes.status, 4, "failed best-effort --share must not mask primary exit status 4");
        assert.equal(brokenShareRes.stderr, "", "--json stderr must remain silent when best-effort --share fails");
        assert.equal(JSON.parse(brokenShareRes.stdout).finalStatus, 500);
        assert.ok(shareRequests.length >= 5);
    } finally {
        await acpServer.close();
        httpServer.closeAllConnections();
        await new Promise<void>((r) => httpServer.close(() => r()));
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("{§cli-invocation} {§cli-subcommands} {§cli-problems-and-notices}: ephemeral child-lifetime AF_UNIX autostart runs one-shot prompts, exports --share before child teardown, bridges plurnk acp, and skips autostart for plurnk web and plurnk version (#378)", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "plurnk-intg-ephemeral-378-"));
    const spawnLogPath = path.join(tmpDir, "ephemeral-spawns.jsonl");
    const mockServiceScript = path.join(tmpDir, "mock-ephemeral-service.mjs");

    const acpServerModUrl = import.meta.resolve("@agentclientprotocol/sdk/experimental/server");
    const acpNodeModUrl = import.meta.resolve("@agentclientprotocol/sdk/experimental/node");
    const acpV2ModUrl = import.meta.resolve("@agentclientprotocol/sdk/experimental/v2/unstable");

    fs.writeFileSync(
        mockServiceScript,
        `import { appendFileSync } from "node:fs";
import http from "node:http";
import { AcpServer } from ${JSON.stringify(acpServerModUrl)};
import { createNodeHttpHandler } from ${JSON.stringify(acpNodeModUrl)};
import { agent as createAcpAgent, methods, PROTOCOL_VERSION, RequestError } from ${JSON.stringify(acpV2ModUrl)};

if (process.argv.includes("--version")) {
    process.stdout.write("@plurnk/plurnk-service: 14.9.1 (ephemeral-test)\\n");
    process.exit(0);
}

const sockPath = process.env.PLURNK_SOCKET;
if (process.env.MOCK_LOCK_CONTENTION === "1") {
    process.stderr.write("database is already owned by daemon pid 9999: /tmp/plurnk.db\\n");
    process.exit(1);
}
appendFileSync(${JSON.stringify(spawnLogPath)}, JSON.stringify({ pid: process.pid, sockPath, port: process.env.PLURNK_PORT }) + "\\n");

const app = createAcpAgent({ name: "ephemeral-unix-agent" })
    .onRequest(methods.agent.initialize, async () => ({
        protocolVersion: PROTOCOL_VERSION,
        info: { name: "@plurnk/plurnk-service", version: "14.9.1" },
        capabilities: { session: { prompt: {} } },
    }))
    .onRequest(methods.agent.session.new, async ({ params }) => ({
        sessionId: "1#session1",
        configOptions: [],
        _meta: {
            plurnk: {
                workspace: { id: 1, name: "ephemeral-ws", projectRoot: params.cwd },
                session: { name: "session1" },
                sessionName: "session1",
            },
        },
    }))
    .onRequest("_plurnk/action", (raw) => raw, async () => ({ sessions: [] }))
    .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
        const text = params.prompt.map((b) => ("text" in b ? b.text : "")).join("\\n");
        if (text.includes("FAIL_EPHEMERAL")) {
            throw new RequestError(-32000, "Ephemeral prompt error", {
                type: "https://problems.plurnk.xyz/provider/error",
                title: "Provider error",
                status: 500,
                detail: "Ephemeral prompt error.",
            });
        }
        await client.notify(methods.client.session.update, {
            sessionId: params.sessionId,
            update: {
                sessionUpdate: "agent_message_chunk",
                messageId: "m-eph",
                content: { type: "text", text: "Ephemeral reply: " + text },
            },
        });
        await client.notify(methods.client.session.update, {
            sessionId: params.sessionId,
            update: {
                sessionUpdate: "state_update",
                state: "idle",
                stopReason: "end_turn",
            },
        });
        return { messageId: "m-eph" };
    });

const acpServer = new AcpServer({ agent: app });
const acpHandler = createNodeHttpHandler(acpServer);
const srv = http.createServer((req, res) => {
    if (req.url?.startsWith("/share")) {
        const body = JSON.stringify({
            schema_version: "ATIF-v1.7",
            session_id: "1#session1",
            steps: [],
            extra: { partial: true },
        });
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(body);
        return;
    }
    acpHandler(req, res);
});
process.on("SIGTERM", () => {
    void acpServer.close().finally(() => {
        srv.closeAllConnections();
        srv.close(() => process.exit(0));
    });
});
srv.listen(sockPath);
`,
        "utf8",
    );

    const unusedServer = http.createServer();
    await new Promise<void>((r) => unusedServer.listen(0, "127.0.0.1", () => r()));
    const unusedPort = (unusedServer.address() as { port: number }).port;
    await new Promise<void>((r) => unusedServer.close(() => r()));

    const baseEnv = {
        ...process.env,
        HOME: tmpDir,
        XDG_CONFIG_HOME: path.join(tmpDir, "config"),
        XDG_STATE_HOME: path.join(tmpDir, "state"),
        PLURNK_ACP_URL: "",
        PLURNK_SOCKET: "",
        PLURNK_HOST: "127.0.0.1",
        PLURNK_PORT: String(unusedPort),
        PLURNK_CLIENT_AUTOSTART: "1",
        PLURNK_CLIENT_SERVICE_BIN: mockServiceScript,
    };

    try {
        // 1. plurnk version & plurnk web MUST NOT spawn an ephemeral daemon when nothing listens
        const verRes = await runCli(["version", "--json"], baseEnv);
        assert.equal(verRes.status, 0, verRes.stderr);
        const verJson = JSON.parse(verRes.stdout) as { daemon: { running: boolean; version: string | null } };
        assert.equal(verJson.daemon.running, false);
        assert.equal(fs.existsSync(spawnLogPath), false, "plurnk version must not spawn ephemeral service");

        const webRes = await runCli(["web", "--print-url", "--json"], baseEnv);
        assert.equal(webRes.status, 1);
        assert.equal(
            JSON.parse(webRes.stdout).problem?.type,
            "https://problems.plurnk.xyz/client/connection/refused",
        );
        assert.equal(fs.existsSync(spawnLogPath), false, "plurnk web must not spawn ephemeral service");

        // 2. One-shot prompt spawns ephemeral AF_UNIX child, never binds unusedPort, and cleans up child + 0700 dir before exit
        const okRes = await runCli(["--json", "--workspace", "ephemeral-ws", "hello unix"], baseEnv);
        assert.equal(okRes.status, 0, okRes.stderr);
        assert.equal(okRes.stderr, "");
        assert.equal(JSON.parse(okRes.stdout).response, "Ephemeral reply: hello unix");

        const spawns1 = fs
            .readFileSync(spawnLogPath, "utf8")
            .trim()
            .split("\n")
            .map((l) => JSON.parse(l) as { pid: number; sockPath: string; port: string });
        assert.equal(spawns1.length, 1);
        assert.equal(spawns1[0]!.port, "0");
        assert.equal(fs.existsSync(path.dirname(spawns1[0]!.sockPath)), false, "ephemeral socket dir must be deleted on exit");
        assert.throws(() => process.kill(spawns1[0]!.pid, 0), /ESRCH/u, "ephemeral child must have exited before CLI returned");

        // 3. Failed one-shot prompt with --share exports trajectory.json over ephemeral AF_UNIX socket BEFORE tearing down ephemeral child
        const failTraj = path.join(tmpDir, "ephemeral-failed-trajectory.json");
        const failRes = await runCli(
            ["--json", "--workspace", "ephemeral-ws", "--share", failTraj, "FAIL_EPHEMERAL"],
            baseEnv,
        );
        assert.equal(failRes.status, 1);
        assert.equal(failRes.stderr, "");
        assert.equal(fs.existsSync(failTraj), true, "--share must complete before ephemeral child closes");
        assert.equal(JSON.parse(fs.readFileSync(failTraj, "utf8")).extra?.partial, true);
        const spawns2 = fs
            .readFileSync(spawnLogPath, "utf8")
            .trim()
            .split("\n")
            .map((l) => JSON.parse(l) as { pid: number; sockPath: string });
        assert.equal(spawns2.length, 2);
        assert.throws(() => process.kill(spawns2[1]!.pid, 0), /ESRCH/u);

        // 4. plurnk acp bridges stdio NDJSON over ephemeral AF_UNIX daemon and tears it down on stdin EOF
        const acpRes = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolveRun, rejectRun) => {
            const child = spawn(process.execPath, [binPath, "acp"], {
                cwd: repoRoot,
                env: baseEnv,
                stdio: ["pipe", "pipe", "pipe"],
            });
            let stdout = "";
            let stderr = "";
            child.stdout!.setEncoding("utf8");
            child.stderr!.setEncoding("utf8");
            child.stdout!.on("data", (c: string) => {
                stdout += c;
            });
            child.stderr!.on("data", (c: string) => {
                stderr += c;
            });
            child.stdin!.end(
                JSON.stringify({
                    jsonrpc: "2.0",
                    id: 1,
                    method: "initialize",
                    params: {
                        protocolVersion: PROTOCOL_VERSION,
                        info: { name: "stdio-bridge-test", version: "1.0.0" },
                        capabilities: {},
                    },
                }) + "\n",
            );
            child.on("error", rejectRun);
            child.on("close", (status) => resolveRun({ status, stdout, stderr }));
        });
        assert.equal(acpRes.status, 0, acpRes.stderr);
        assert.equal(JSON.parse(acpRes.stdout.trim()).result?.info?.version, "14.9.1");
        const spawns3 = fs
            .readFileSync(spawnLogPath, "utf8")
            .trim()
            .split("\n")
            .map((l) => JSON.parse(l) as { pid: number; sockPath: string });
        assert.equal(spawns3.length, 3);
        assert.throws(() => process.kill(spawns3[2]!.pid, 0), /ESRCH/u);

        // 5. Lock contention surfaces 409 client/daemon/database-locked
        const lockedRes = await runCli(["--json", "hello"], {
            ...baseEnv,
            MOCK_LOCK_CONTENTION: "1",
        });
        assert.equal(lockedRes.status, 1);
        const lockedDoc = JSON.parse(lockedRes.stdout) as { problem?: { type?: string; status?: number; recovery?: string } };
        assert.equal(lockedDoc.problem?.status, 409);
        assert.equal(lockedDoc.problem?.type, "https://problems.plurnk.xyz/client/daemon/database-locked");
        assert.match(String(lockedDoc.problem?.recovery), /plurnk daemon start/u);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});
