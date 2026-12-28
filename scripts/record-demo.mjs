#!/usr/bin/env node
// Repeatable 4-surface demo recorder (#261, #354):
// Boots an isolated private `plurnk-service` daemon against a local OpenAI-compatible /
// llama-server inference endpoint (`127.0.0.1:11435`), drives a real shell pipeline (`CLI`),
// an interactive `pi-tui` session (`Term`), `@plurnk/plurnk-web` (`Web`) in headless Chromium
// over CDP, and `@plurnk/plurnkbot` (`PlurnkBot`) over a loopback Telegram Bot API HTTP server
// bound to the same live `~/retry-budget` workspace, then encodes `docs/media/session.webp`.

import { execFileSync, spawn } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import {
    access,
    mkdir,
    mkdtemp,
    readFile,
    realpath,
    rm,
    writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs, parseEnv } from "node:util";
import xtermHeadless from "@xterm/headless";
import pty from "node-pty";

const Terminal = xtermHeadless.Terminal ?? xtermHeadless.default?.Terminal;
const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");
const BIN_PATH = join(REPO_ROOT, "bin", "plurnk.js");

const CANVAS_W = 1440;
const CANVAS_H = 840;
const FULL_COLS = 112;
const SPLIT_COLS = 82;
const TERM_ROWS = 30;

const XTERM_PALETTE_16 = [
    "#0d1117", "#ff7b72", "#3fb950", "#d29922",
    "#58a6ff", "#bc8cff", "#39c5cf", "#b1bac4",
    "#6e7681", "#ffa198", "#56d364", "#e3b341",
    "#79c0ff", "#d2a8ff", "#56d4dd", "#f0f6fc",
];

const build256Palette = () => {
    const pal = [...XTERM_PALETTE_16];
    const steps = [0, 95, 135, 175, 215, 255];
    for (let r = 0; r < 6; r += 1) {
        for (let g = 0; g < 6; g += 1) {
            for (let b = 0; b < 6; b += 1) {
                pal.push(
                    `#${steps[r].toString(16).padStart(2, "0")}${steps[g].toString(16).padStart(2, "0")}${steps[b].toString(16).padStart(2, "0")}`,
                );
            }
        }
    }
    for (let i = 0; i < 24; i += 1) {
        const v = (8 + i * 10).toString(16).padStart(2, "0");
        pal.push(`#${v}${v}${v}`);
    }
    return pal;
};
const PALETTE_256 = build256Palette();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const escapeHtml = (value) =>
    String(value)
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;");

export function normalizeOpenAiBaseUrl(rawUrl) {
    const trimmed = String(rawUrl).trim().replace(/\/+$/u, "");
    return trimmed.endsWith("/v1") ? trimmed : `${trimmed}/v1`;
}

export function sanitizeTelegramBubbleHtml(text, parseMode) {
    if (parseMode !== "HTML") {
        return escapeHtml(text).replaceAll("\n", "<br>");
    }
    // Preserve only Telegram's inline formatting subset emitted by TelegramFormatting.ts.
    const tokens = [];
    const tokenized = String(text).replace(
        /<(\/?)(b|strong|i|em|u|s|code|pre)(?:\s+class="[^"]*")?>/giu,
        (full) => {
            const idx = tokens.length;
            tokens.push(full);
            return `\u0000TG${idx}\u0000`;
        },
    );
    let safe = tokenized
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll("\n", "<br>");
    for (let i = 0; i < tokens.length; i += 1) {
        safe = safe.replace(`\u0000TG${i}\u0000`, tokens[i]);
    }
    return safe;
}

export function renderTelegramRoomHtml(messages, typingActive = false) {
    const byId = new Map(messages.map((m) => [m.id, m]));
    const cards = messages.map((m) => {
        const replyTarget = m.replyToId ? byId.get(m.replyToId) : null;
        const replyQuote = replyTarget
            ? `<div class="tg-reply-quote"><span class="tg-reply-author">${escapeHtml(replyTarget.author)}</span><span class="tg-reply-snippet">${escapeHtml(replyTarget.plainText.slice(0, 68))}${replyTarget.plainText.length > 68 ? "…" : ""}</span></div>`
            : "";
        const badgeHtml = m.badge
            ? `<span class="tg-badge">${escapeHtml(m.badge)}</span>`
            : "";
        const roleClass = m.role === "bot" ? "bot" : m.role === "owner" ? "owner" : "member";
        return `<div class="tg-msg ${roleClass}">
            <div class="tg-avatar ${roleClass}">${escapeHtml(m.initials)}</div>
            <div class="tg-bubble ${roleClass}">
                <div class="tg-meta">
                    <span class="tg-author ${roleClass}">${escapeHtml(m.author)}</span>
                    ${badgeHtml}
                    <span class="tg-time">${escapeHtml(m.time)}</span>
                </div>
                ${replyQuote}
                <div class="tg-text">${m.bodyHtml}</div>
            </div>
        </div>`;
    });
    if (typingActive) {
        cards.push(`<div class="tg-typing">
            <span class="tg-dots"><span></span><span></span><span></span></span>
            <span>@plurnkbot is reading workspace &amp; typing…</span>
        </div>`);
    }
    return cards.join("");
}

export async function startLoopbackTelegramServer({
    botToken = "777888:loopback-demo-token",
    botHandle = "plurnkbot",
    botId = 999111,
    roomTitle = "Retry Budget Ops",
} = {}) {
    let nextMessageId = 1000;
    let nextUpdateId = 1;
    let lastTypingAt = 0;
    const sentMessages = [];
    const roles = new Map();
    const pendingUpdates = [];
    const updateWaiters = new Set();

    const wakeWaiters = () => {
        for (const wake of updateWaiters) wake();
        updateWaiters.clear();
    };

    const readBodyBuffer = (req) =>
        new Promise((resolveBuf, rejectBuf) => {
            const chunks = [];
            req.on("data", (chunk) => chunks.push(chunk));
            req.on("end", () => resolveBuf(Buffer.concat(chunks)));
            req.on("error", rejectBuf);
        });

    const sendOk = (res, result) => {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: true, result }));
    };

    const server = createServer((req, res) => {
        void (async () => {
            const url = new URL(req.url ?? "/", "http://127.0.0.1");
            const apiPrefix = `/bot${botToken}/`;
            if (!url.pathname.startsWith(apiPrefix)) {
                res.writeHead(401, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ ok: false, error_code: 401, description: "Unauthorized" }));
                return;
            }
            const method = url.pathname.slice(apiPrefix.length);
            const rawBuf = req.method === "POST" ? await readBodyBuffer(req) : Buffer.alloc(0);
            const rawText = rawBuf.toString("utf8").trim();
            const body = rawText.length > 0 && rawText.startsWith("{") ? JSON.parse(rawText) : {};

            if (method === "getMe") {
                sendOk(res, {
                    id: botId,
                    is_bot: true,
                    first_name: "PlurnkBot",
                    username: botHandle,
                    can_join_groups: true,
                    can_read_all_group_messages: true,
                });
                return;
            }
            if (
                method === "deleteWebhook" ||
                method === "setWebhook" ||
                method === "setMyCommands" ||
                method === "setChatMenuButton" ||
                method === "deleteMessage" ||
                method === "deleteMessages" ||
                method === "setMessageReaction"
            ) {
                sendOk(res, true);
                return;
            }
            if (method === "getUpdates") {
                const offset = typeof body.offset === "number" ? body.offset : 0;
                const drain = () => {
                    const ready = pendingUpdates.filter(
                        (u) => typeof u.update_id === "number" && u.update_id >= offset,
                    );
                    if (ready.length > 0) pendingUpdates.length = 0;
                    return ready;
                };
                let batch = drain();
                if (batch.length === 0) {
                    await new Promise((resolveWait) => {
                        const timer = setTimeout(() => {
                            updateWaiters.delete(onWake);
                            resolveWait();
                        }, 120);
                        const onWake = () => {
                            clearTimeout(timer);
                            resolveWait();
                        };
                        updateWaiters.add(onWake);
                        req.once("close", onWake);
                    });
                    batch = drain();
                }
                if (!res.writableEnded) sendOk(res, batch);
                return;
            }
            if (method === "getChat") {
                const chatId = String(body.chat_id ?? "");
                const numId = Number(chatId);
                sendOk(res, {
                    id: numId,
                    type: numId < 0 ? "supergroup" : "private",
                    title: roomTitle,
                });
                return;
            }
            if (method === "getChatMemberCount") {
                sendOk(res, 12);
                return;
            }
            if (method === "getChatAdministrators") {
                const chatId = String(body.chat_id ?? "");
                const admins = [];
                for (const [key, role] of roles.entries()) {
                    if (key.startsWith(`${chatId}:`) && (role === "creator" || role === "administrator")) {
                        const uid = Number(key.slice(chatId.length + 1));
                        admins.push({
                            status: role,
                            user: { id: uid, is_bot: uid === botId, first_name: `User${uid}` },
                        });
                    }
                }
                sendOk(res, admins);
                return;
            }
            if (method === "getChatMember") {
                const chatId = String(body.chat_id ?? "");
                const userId = String(body.user_id ?? "");
                const status = roles.get(`${chatId}:${userId}`) ?? "member";
                sendOk(res, {
                    status,
                    user: {
                        id: Number(userId),
                        is_bot: Number(userId) === botId,
                        first_name: Number(userId) === botId ? "PlurnkBot" : "Member",
                    },
                });
                return;
            }
            if (method === "sendChatAction") {
                if (body.action === "typing") lastTypingAt = Date.now();
                sendOk(res, true);
                return;
            }
            if (method === "sendMessage") {
                const messageId = nextMessageId++;
                const replyParams = body.reply_parameters;
                const replyTo =
                    typeof replyParams?.message_id === "number"
                        ? replyParams.message_id
                        : typeof body.reply_to_message_id === "number"
                          ? body.reply_to_message_id
                          : null;
                const text = String(body.text ?? "");
                const parseMode = typeof body.parse_mode === "string" ? body.parse_mode : null;
                lastTypingAt = 0;
                sentMessages.push({
                    messageId,
                    chatId: String(body.chat_id ?? ""),
                    replyToMessageId: replyTo,
                    text,
                    parseMode,
                });
                sendOk(res, {
                    message_id: messageId,
                    date: Math.floor(Date.now() / 1000),
                    chat: {
                        id: Number(body.chat_id),
                        type: Number(body.chat_id) < 0 ? "supergroup" : "private",
                    },
                    text,
                });
                return;
            }
            if (method === "editMessageText") {
                const msgId = Number(body.message_id ?? 0);
                const found = sentMessages.find((m) => m.messageId === msgId);
                if (found) {
                    found.text = String(body.text ?? "");
                    found.parseMode = typeof body.parse_mode === "string" ? body.parse_mode : null;
                }
                sendOk(res, true);
                return;
            }
            sendOk(res, true);
        })();
    });

    await new Promise((resolveListen, rejectListen) => {
        server.once("error", rejectListen);
        server.listen(0, "127.0.0.1", () => resolveListen());
    });
    const addr = server.address();
    const origin = `http://127.0.0.1:${addr.port}`;

    return {
        origin,
        botToken,
        botHandle,
        botId,
        sentMessages,
        roles,
        isTypingActive: () => lastTypingAt > 0 && Date.now() - lastTypingAt < 5_000,
        pushUpdate(update) {
            pendingUpdates.push({ update_id: nextUpdateId++, ...update });
            wakeWaiters();
        },
        async close() {
            wakeWaiters();
            server.closeAllConnections?.();
            await new Promise((r) => server.close(() => r()));
        },
    };
}

async function locateServiceTarget() {
    const candidates = [
        process.env.PLURNK_SERVICE_CHECKOUT,
        resolve(REPO_ROOT, "..", "plurnk-service"),
    ].filter(Boolean);

    for (const candidate of candidates) {
        const root = resolve(candidate);
        const builtEntry = join(root, "plurnk-core", "dist", "service.js");
        const launchEntry = join(root, "plurnk-core", "dist", "launch", "Launch.js");
        try {
            await access(builtEntry, fsConstants.R_OK);
            await access(launchEntry, fsConstants.R_OK);
            return {
                command: [process.execPath, builtEntry],
                launchUrl: pathToFileURL(await realpath(launchEntry)).href,
                serviceRoot: root,
            };
        } catch {
            // try next candidate
        }
    }

    const req = createRequire(join(REPO_ROOT, "package.json"));
    const pkgPath = req.resolve("@plurnk/plurnk-service/package.json");
    const pkgDir = dirname(pkgPath);
    return {
        command: [process.execPath, join(pkgDir, "dist", "service.js")],
        launchUrl: pathToFileURL(req.resolve("@plurnk/plurnk-service/launch")).href,
        serviceRoot: pkgDir,
    };
}

async function locatePlurnkbotTarget() {
    const candidates = [
        process.env.PLURNKBOT_CHECKOUT,
        resolve(REPO_ROOT, "..", "plurnkbot"),
    ].filter(Boolean);

    for (const candidate of candidates) {
        const root = resolve(candidate);
        const builtEntry = join(root, "dist", "index.js");
        const defaultsPath = join(root, ".env.defaults");
        try {
            await access(builtEntry, fsConstants.R_OK);
            await access(defaultsPath, fsConstants.R_OK);
            const defaultsEnv = parseEnv(await readFile(defaultsPath, "utf8"));
            const mod = await import(pathToFileURL(await realpath(builtEntry)).href);
            return {
                Plurnkbot: mod.Plurnkbot ?? mod.default,
                readConfig: mod.readConfig,
                defaultsEnv,
            };
        } catch {
            // try next candidate
        }
    }
    throw new Error(
        "Built @plurnk/plurnkbot checkout not found at ../plurnkbot (set PLURNKBOT_CHECKOUT or run `npm --prefix ../plurnkbot run build`).",
    );
}

function findBrowserExecutable() {
    for (const bin of ["chromium", "chromium-browser", "google-chrome"]) {
        try {
            return execFileSync("which", [bin], { encoding: "utf8" }).trim();
        } catch {
            // continue
        }
    }
    throw new Error("No Chromium/Chrome executable found on PATH.");
}

class CdpConnection {
    #ws;
    #nextId = 1;
    #pending = new Map();

    constructor(ws) {
        this.#ws = ws;
        ws.addEventListener("message", (event) => {
            const msg = JSON.parse(typeof event.data === "string" ? event.data : event.data.toString());
            if (typeof msg.id === "number") {
                const waiter = this.#pending.get(msg.id);
                if (waiter) {
                    this.#pending.delete(msg.id);
                    if (msg.error) waiter.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
                    else waiter.resolve(msg.result);
                }
            }
        });
    }

    static async connect(wsUrl) {
        const ws = new WebSocket(wsUrl);
        await new Promise((resolveOpen, rejectOpen) => {
            ws.addEventListener("open", () => resolveOpen(), { once: true });
            ws.addEventListener("error", (err) => rejectOpen(err), { once: true });
        });
        return new CdpConnection(ws);
    }

    send(method, params = {}, sessionId = undefined, timeoutMs = 15_000) {
        const id = this.#nextId++;
        const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
        return new Promise((resolveSend, rejectSend) => {
            const timer = setTimeout(() => {
                this.#pending.delete(id);
                rejectSend(new Error(`CDP timeout (${timeoutMs}ms) on ${method}`));
            }, timeoutMs);
            this.#pending.set(id, {
                resolve: (val) => {
                    clearTimeout(timer);
                    resolveSend(val);
                },
                reject: (err) => {
                    clearTimeout(timer);
                    rejectSend(err);
                },
            });
            this.#ws.send(JSON.stringify(payload));
        });
    }

    close() {
        try {
            this.#ws.close();
        } catch {
            // ignore
        }
    }
}

async function launchHeadlessBrowser(userDataDir) {
    const exe = findBrowserExecutable();
    const proc = spawn(
        exe,
        [
            "--headless=new",
            "--no-sandbox",
            "--disable-gpu",
            "--disable-dev-shm-usage",
            "--disable-background-timer-throttling",
            "--disable-backgrounding-occluded-windows",
            "--disable-renderer-backgrounding",
            "--hide-scrollbars",
            "--force-dark-mode",
            `--user-data-dir=${userDataDir}`,
            "--remote-debugging-port=0",
            "about:blank",
        ],
        { stdio: ["ignore", "ignore", "pipe"] },
    );

    const wsUrl = await new Promise((resolveWs, rejectWs) => {
        let stderr = "";
        const timer = setTimeout(() => rejectWs(new Error(`Timed out waiting for Chromium CDP:\n${stderr}`)), 15_000);
        proc.stderr.setEncoding("utf8");
        proc.stderr.on("data", (chunk) => {
            stderr += chunk;
            const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/u);
            if (match) {
                clearTimeout(timer);
                resolveWs(match[1]);
            }
        });
        proc.once("exit", (code) => {
            clearTimeout(timer);
            rejectWs(new Error(`Chromium exited prematurely (${String(code)}):\n${stderr}`));
        });
    });

    const cdp = await CdpConnection.connect(wsUrl);
    return {
        cdp,
        async createPage(width, height) {
            const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
            const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
            await cdp.send("Page.enable", {}, sessionId);
            await cdp.send("Runtime.enable", {}, sessionId);
            await cdp.send(
                "Emulation.setDeviceMetricsOverride",
                { width, height, deviceScaleFactor: 1, mobile: false },
                sessionId,
            );
            await cdp.send(
                "Emulation.setEmulatedMedia",
                { features: [{ name: "prefers-color-scheme", value: "dark" }] },
                sessionId,
            );
            return {
                sessionId,
                async setViewport(w, h) {
                    await cdp.send(
                        "Emulation.setDeviceMetricsOverride",
                        { width: w, height: h, deviceScaleFactor: 1, mobile: false },
                        sessionId,
                    );
                },
                async navigate(url) {
                    await cdp.send("Page.bringToFront", {}, sessionId);
                    await cdp.send("Page.navigate", { url }, sessionId);
                    await sleep(150);
                    await this.eval(`new Promise((r) => {
                        if (document.readyState === "complete") r(true);
                        else window.addEventListener("load", () => r(true), { once: true });
                    })`);
                },
                async setHtml(html) {
                    await cdp.send("Page.bringToFront", {}, sessionId);
                    const { frameTree } = await cdp.send("Page.getFrameTree", {}, sessionId);
                    await cdp.send("Page.setDocumentContent", { frameId: frameTree.frame.id, html }, sessionId);
                },
                async eval(expression) {
                    const res = await cdp.send(
                        "Runtime.evaluate",
                        { expression, awaitPromise: true, returnByValue: true },
                        sessionId,
                    );
                    if (res.exceptionDetails) {
                        throw new Error(`Page eval error: ${JSON.stringify(res.exceptionDetails)}`);
                    }
                    return res.result?.value;
                },
                async screenshotPng() {
                    await cdp.send("Page.bringToFront", {}, sessionId);
                    const { data } = await cdp.send("Page.captureScreenshot", { format: "png" }, sessionId);
                    return Buffer.from(data, "base64");
                },
            };
        },
        async close() {
            cdp.close();
            proc.kill("SIGTERM");
            await new Promise((r) => {
                proc.once("exit", r);
                setTimeout(r, 3_000);
            });
        },
    };
}

export function cellColorCss(mode, color, isFg, dim) {
    let hex = isFg ? "#e6edf3" : null;
    if (mode === 0x01000000 || mode === 0x02000000) {
        hex = PALETTE_256[color & 0xff] ?? hex;
    } else if (mode === 0x03000000) {
        const r = (color >> 16) & 0xff;
        const g = (color >> 8) & 0xff;
        const b = color & 0xff;
        hex = `#${r.toString(16).padStart(2, "0")}${g.toString(16).padStart(2, "0")}${b.toString(16).padStart(2, "0")}`;
    }
    if (!hex) return null;
    if (dim && isFg) {
        const r = Number.parseInt(hex.slice(1, 3), 16);
        const g = Number.parseInt(hex.slice(3, 5), 16);
        const b = Number.parseInt(hex.slice(5, 7), 16);
        return `rgba(${r},${g},${b},0.62)`;
    }
    return hex;
}

export function renderXtermRowsHtml(term, showCursor = true) {
    const buf = term.buffer.active;
    const baseY = buf.viewportY;
    const cursorX = buf.cursorX;
    const cursorY = buf.cursorY;
    const cell = buf.getNullCell();
    const lines = [];

    for (let y = 0; y < term.rows; y += 1) {
        const line = buf.getLine(baseY + y);
        if (!line) {
            lines.push('<div class="tr">&nbsp;</div>');
            continue;
        }
        let rowHtml = "";
        for (let x = 0; x < term.cols; x += 1) {
            line.getCell(x, cell);
            const width = cell.getWidth();
            if (width === 0) continue;
            const chars = cell.getChars() || " ";
            const inverse = Boolean(cell.isInverse());
            const bold = Boolean(cell.isBold());
            const dim = Boolean(cell.isDim());
            const italic = Boolean(cell.isItalic());
            const underline = Boolean(cell.isUnderline());
            const strike = Boolean(cell.isStrikethrough());
            const isCursor = showCursor && y === cursorY && x === cursorX;

            let fg = cellColorCss(cell.getFgColorMode(), cell.getFgColor(), true, dim);
            let bg = cellColorCss(cell.getBgColorMode(), cell.getBgColor(), false, false);
            if (inverse) {
                const origFg = fg ?? "#e6edf3";
                const origBg = bg ?? "#0d1117";
                fg = origBg;
                bg = origFg;
            }
            if (isCursor) {
                fg = "#0d1117";
                bg = "#58a6ff";
            }

            const styles = [];
            if (fg && fg !== "#e6edf3") styles.push(`color:${fg}`);
            if (bg) styles.push(`background:${bg}`);
            if (bold) styles.push("font-weight:700");
            if (italic) styles.push("font-style:italic");
            if (underline || strike) {
                styles.push(`text-decoration:${[underline ? "underline" : "", strike ? "line-through" : ""].filter(Boolean).join(" ")}`);
            }
            if (width === 2) styles.push("display:inline-block;width:2ch");

            const safe = chars === " " ? "&nbsp;" : escapeHtml(chars);
            if (styles.length === 0) {
                rowHtml += safe;
            } else {
                rowHtml += `<span style="${styles.join(";")}">${safe}</span>`;
            }
        }
        lines.push(`<div class="tr">${rowHtml}</div>`);
    }
    return lines.join("");
}

function buildStageShellHtml() {
    return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: ${CANVAS_W}px;
    height: ${CANVAS_H}px;
    overflow: hidden;
    background: radial-gradient(circle at 18% 12%, #182334 0%, #0b0f16 58%, #070a0f 100%);
    font-family: "DejaVu Sans", system-ui, -apple-system, sans-serif;
    color: #e6edf3;
    -webkit-font-smoothing: antialiased;
  }
  .stage {
    width: 100%;
    height: 100%;
    padding: 20px 24px 22px;
    display: flex;
    flex-direction: column;
    gap: 14px;
  }
  .topbar {
    height: 34px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0 6px;
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 10px;
    font-size: 13.5px;
    font-weight: 600;
    letter-spacing: 0.01em;
    color: #c9d1d9;
  }
  .brand-dot {
    width: 10px;
    height: 10px;
    border-radius: 999px;
    background: #2ea043;
    box-shadow: 0 0 10px rgba(46, 160, 67, 0.75);
    flex-shrink: 0;
  }
  .pills {
    display: flex;
    gap: 8px;
  }
  .pill {
    font-size: 12px;
    font-weight: 600;
    padding: 5px 11px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid rgba(240, 246, 252, 0.1);
    color: #8b949e;
  }
  .pill.active {
    background: rgba(46, 160, 67, 0.18);
    border-color: rgba(63, 185, 80, 0.55);
    color: #7ee787;
  }
  .panes {
    flex: 1;
    display: flex;
    gap: 18px;
    min-height: 0;
  }
  .window {
    background: #0d1117;
    border: 1px solid rgba(240, 246, 252, 0.14);
    border-radius: 12px;
    box-shadow: 0 18px 44px rgba(0, 0, 0, 0.55);
    display: flex;
    flex-direction: column;
    overflow: hidden;
    min-width: 0;
  }
  .win-bar {
    height: 36px;
    background: #161b22;
    border-bottom: 1px solid rgba(240, 246, 252, 0.09);
    display: flex;
    align-items: center;
    padding: 0 14px;
    gap: 10px;
    flex-shrink: 0;
  }
  .dots {
    display: flex;
    gap: 6px;
  }
  .dots span {
    width: 10px;
    height: 10px;
    border-radius: 50%;
  }
  .dots .r { background: #ff5f56; }
  .dots .y { background: #ffbd2e; }
  .dots .g { background: #27c93f; }
  .win-title {
    flex: 1;
    text-align: center;
    font-size: 12px;
    color: #8b949e;
    font-family: "JetBrainsMono Nerd Font Mono", "DejaVu Sans Mono", monospace;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    padding-right: 42px;
  }
  .term-body {
    flex: 1;
    padding: 12px 16px;
    font-family: "JetBrainsMono Nerd Font Mono", "DejaVu Sans Mono", "Noto Color Emoji", "Noto Sans Symbols2", monospace;
    font-size: 14px;
    line-height: 22px;
    color: #e6edf3;
    white-space: pre;
    overflow: hidden;
    font-variant-ligatures: none;
  }
  .tr {
    height: 22px;
    line-height: 22px;
    overflow: hidden;
  }
  .web-body {
    flex: 1;
    background: #0d1117;
    overflow: hidden;
    display: flex;
  }
  .web-body img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    object-position: top left;
    display: block;
  }
  .tg-shell {
    flex: 1;
    display: flex;
    flex-direction: column;
    background: linear-gradient(180deg, #0e1621 0%, #0b121b 100%);
    min-height: 0;
  }
  .tg-header {
    height: 52px;
    padding: 0 16px;
    background: #17212b;
    border-bottom: 1px solid rgba(255, 255, 255, 0.07);
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-shrink: 0;
  }
  .tg-room-info {
    display: flex;
    align-items: center;
    gap: 11px;
  }
  .tg-room-icon {
    width: 34px;
    height: 34px;
    border-radius: 50%;
    background: linear-gradient(135deg, #2b82d9, #1d5fa7);
    display: flex;
    align-items: center;
    justify-content: center;
    font-weight: 700;
    font-size: 13px;
    color: #fff;
  }
  .tg-room-name {
    font-size: 13.5px;
    font-weight: 700;
    color: #f5f5f5;
  }
  .tg-room-sub {
    font-size: 11.5px;
    color: #7f91a4;
    margin-top: 1px;
  }
  .tg-bind-pill {
    font-size: 11px;
    font-family: "JetBrainsMono Nerd Font Mono", "DejaVu Sans Mono", monospace;
    padding: 4px 10px;
    border-radius: 999px;
    background: rgba(64, 167, 227, 0.14);
    border: 1px solid rgba(64, 167, 227, 0.38);
    color: #6ab3f3;
  }
  .tg-feed {
    flex: 1;
    padding: 14px 16px;
    display: flex;
    flex-direction: column;
    justify-content: flex-end;
    gap: 10px;
    overflow: hidden;
  }
  .tg-msg {
    display: flex;
    align-items: flex-end;
    gap: 9px;
  }
  .tg-avatar {
    width: 30px;
    height: 30px;
    border-radius: 50%;
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 11.5px;
    font-weight: 700;
    color: #fff;
    flex-shrink: 0;
  }
  .tg-avatar.owner { background: #3b82f6; }
  .tg-avatar.member { background: #eab308; color: #111827; }
  .tg-avatar.bot { background: #2ea043; }
  .tg-bubble {
    max-width: 580px;
    padding: 8px 12px 9px;
    border-radius: 12px 12px 12px 4px;
    background: #182533;
    border: 1px solid rgba(255, 255, 255, 0.06);
    box-shadow: 0 3px 10px rgba(0, 0, 0, 0.22);
  }
  .tg-bubble.bot {
    background: #1a2d27;
    border-color: rgba(63, 185, 80, 0.32);
  }
  .tg-meta {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-bottom: 4px;
  }
  .tg-author {
    font-size: 12px;
    font-weight: 700;
  }
  .tg-author.owner { color: #6ab3f3; }
  .tg-author.member { color: #facc15; }
  .tg-author.bot { color: #7ee787; }
  .tg-badge {
    font-size: 10.5px;
    padding: 1px 7px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.07);
    color: #9fb0c2;
  }
  .tg-time {
    margin-left: auto;
    font-size: 10.5px;
    color: #6c7f93;
  }
  .tg-reply-quote {
    margin: 3px 0 6px;
    padding: 4px 8px;
    border-left: 2.5px solid #56d364;
    background: rgba(255, 255, 255, 0.04);
    border-radius: 3px;
    display: flex;
    flex-direction: column;
    gap: 1px;
  }
  .tg-reply-author {
    font-size: 11px;
    font-weight: 700;
    color: #7ee787;
  }
  .tg-reply-snippet {
    font-size: 11.5px;
    color: #9fb0c2;
  }
  .tg-text {
    font-size: 13px;
    line-height: 1.44;
    color: #e6edf3;
    word-break: break-word;
  }
  .tg-text code, .tg-text pre {
    font-family: "JetBrainsMono Nerd Font Mono", "DejaVu Sans Mono", monospace;
    font-size: 12px;
    background: rgba(0, 0, 0, 0.32);
    padding: 1px 5px;
    border-radius: 4px;
    color: #79c0ff;
  }
  .tg-typing {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 4px 8px;
    font-size: 12px;
    color: #7ee787;
    font-weight: 500;
  }
  .tg-dots {
    display: inline-flex;
    gap: 3px;
  }
  .tg-dots span {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: #56d364;
    opacity: 0.85;
  }
  .tg-footer {
    height: 40px;
    padding: 0 14px;
    background: #17212b;
    border-top: 1px solid rgba(255, 255, 255, 0.07);
    display: flex;
    align-items: center;
    font-size: 12px;
    color: #6c7f93;
  }
</style>
</head>
<body>
  <div class="stage">
    <div class="topbar">
      <div class="brand">
        <span class="brand-dot"></span>
        <span id="caption">Plurnk — One daemon, shared live workspace across CLI, Plurnk Term, Plurnk Web, and PlurnkBot</span>
      </div>
      <div class="pills">
        <span class="pill" id="pill-cli">1 · CLI Pipeline</span>
        <span class="pill" id="pill-term">2 · Plurnk Term</span>
        <span class="pill" id="pill-web">3 · Plurnk Web</span>
        <span class="pill" id="pill-bot">4 · PlurnkBot</span>
      </div>
    </div>
    <div class="panes">
      <div class="window" id="term-win" style="flex: 1 1 100%">
        <div class="win-bar">
          <div class="dots"><span class="r"></span><span class="y"></span><span class="g"></span></div>
          <div class="win-title" id="term-title">Terminal — ~/retry-budget</div>
        </div>
        <div class="term-body" id="term-grid"></div>
      </div>
      <div class="window" id="web-win" style="display: none; flex: 0 0 654px">
        <div class="win-bar">
          <div class="dots"><span class="r"></span><span class="y"></span><span class="g"></span></div>
          <div class="win-title" id="web-title">Plurnk Web — 127.0.0.1:1066</div>
        </div>
        <div class="web-body"><img id="web-img" alt=""></div>
      </div>
      <div class="window" id="bot-win" style="display: none; flex: 0 0 690px">
        <div class="win-bar">
          <div class="dots"><span class="r"></span><span class="y"></span><span class="g"></span></div>
          <div class="win-title" id="bot-title">Telegram — Retry Budget Ops (@plurnkbot)</div>
        </div>
        <div class="tg-shell">
          <div class="tg-header">
            <div class="tg-room-info">
              <div class="tg-room-icon">RB</div>
              <div>
                <div class="tg-room-name">Retry Budget Ops</div>
                <div class="tg-room-sub">12 members · @plurnkbot active</div>
              </div>
            </div>
            <div class="tg-bind-pill" id="tg-bind-pill">workspace: ~/retry-budget#chat</div>
          </div>
          <div class="tg-feed" id="tg-feed"></div>
          <div class="tg-footer" id="tg-footer">Message Retry Budget Ops — mention @plurnkbot to wake the workspace…</div>
        </div>
      </div>
    </div>
  </div>
  <script>
    window.updateStage = async (state) => {
      document.getElementById("caption").textContent = state.caption;
      document.getElementById("pill-cli").className = "pill" + (state.act === "cli" ? " active" : "");
      document.getElementById("pill-term").className = "pill" + (state.act === "term" ? " active" : "");
      document.getElementById("pill-web").className = "pill" + (state.act === "web" ? " active" : "");
      document.getElementById("pill-bot").className = "pill" + (state.act === "bot" ? " active" : "");

      const termWin = document.getElementById("term-win");
      const webWin = document.getElementById("web-win");
      const botWin = document.getElementById("bot-win");
      const grid = document.getElementById("term-grid");

      if (state.layout === "term") {
        termWin.style.display = "flex";
        termWin.style.flex = "1 1 100%";
        webWin.style.display = "none";
        botWin.style.display = "none";
        grid.style.fontSize = "14px";
        grid.style.padding = "12px 16px";
      } else if (state.layout === "term-web") {
        termWin.style.display = "flex";
        termWin.style.flex = "1 1 auto";
        webWin.style.display = "flex";
        webWin.style.flex = "0 0 " + state.webWidth + "px";
        botWin.style.display = "none";
        grid.style.fontSize = "13px";
        grid.style.padding = "12px 14px";
      } else if (state.layout === "web-bot") {
        termWin.style.display = "none";
        webWin.style.display = "flex";
        webWin.style.flex = "1 1 auto";
        botWin.style.display = "flex";
        botWin.style.flex = "0 0 " + state.botWidth + "px";
      }

      document.getElementById("term-title").textContent = state.termTitle;
      grid.innerHTML = state.termHtml;

      if (state.layout === "term-web" || state.layout === "web-bot") {
        document.getElementById("web-title").textContent = state.webTitle;
        const img = document.getElementById("web-img");
        if (state.webDataUrl && img.getAttribute("src") !== state.webDataUrl) {
          img.setAttribute("src", state.webDataUrl);
          try { await img.decode(); } catch {}
        }
      }
      if (state.layout === "web-bot") {
        document.getElementById("tg-bind-pill").textContent = state.botBindLabel;
        document.getElementById("tg-feed").innerHTML = state.botHtml;
      }
    };
  </script>
</body>
</html>`;
}

export async function seedDemoProject(projectDir) {
    await mkdir(join(projectDir, "src"), { recursive: true });
    await mkdir(join(projectDir, "test"), { recursive: true });
    const cleanSource = [
        "export function computeRetryDelayMs(attempt, baseMs = 200) {",
        "    const exp = baseMs * 2 ** Math.max(0, attempt - 1);",
        "    const jitter = 0.5 + Math.random() * 0.5;",
        "    return Math.round(exp * jitter);",
        "}",
        "",
    ].join("\n");
    const testSource = [
        'import assert from "node:assert/strict";',
        'import test from "node:test";',
        'import { computeRetryDelayMs } from "../src/retry.js";',
        "",
        'test("computeRetryDelayMs stays within [0.5x, 1.0x] backoff window", () => {',
        "    for (let i = 0; i < 32; i += 1) {",
        "        const delay = computeRetryDelayMs(2, 200);",
        "        assert.ok(delay >= 200 && delay <= 400, `unexpected delay: ${delay}`);",
        "    }",
        "});",
        "",
    ].join("\n");
    await writeFile(join(projectDir, "src", "retry.js"), cleanSource, "utf8");
    await writeFile(join(projectDir, "test", "retry.test.js"), testSource, "utf8");

    const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: projectDir, env: gitEnv });
    execFileSync("git", ["config", "user.name", "demo"], { cwd: projectDir, env: gitEnv });
    execFileSync("git", ["config", "user.email", "demo@example.invalid"], { cwd: projectDir, env: gitEnv });
    execFileSync("git", ["add", "."], { cwd: projectDir, env: gitEnv });
    execFileSync("git", ["commit", "-q", "-m", "feat: initial retry backoff"], { cwd: projectDir, env: gitEnv });

    const buggySource = [
        "export function computeRetryDelayMs(attempt, baseMs = 200) {",
        "    const exp = baseMs * 2 ** Math.max(0, attempt - 1);",
        "    const jitter = 0;",
        "    return Math.round(exp * jitter);",
        "}",
        "",
    ].join("\n");
    await writeFile(join(projectDir, "src", "retry.js"), buggySource, "utf8");
}

function encodeAnimatedWebp(framesDir, manifestPath, outPath) {
    const py = `
import json, os
from PIL import Image

with open(${JSON.stringify(manifestPath)}, "r", encoding="utf-8") as fh:
    manifest = json.load(fh)

images = []
durations = []
for item in manifest["frames"]:
    im = Image.open(os.path.join(${JSON.stringify(framesDir)}, item["file"])).convert("RGB")
    images.append(im)
    durations.append(int(item["durationMs"]))

os.makedirs(os.path.dirname(${JSON.stringify(outPath)}), exist_ok=True)
images[0].save(
    ${JSON.stringify(outPath)},
    format="WEBP",
    save_all=True,
    append_images=images[1:],
    duration=durations,
    loop=0,
    quality=88,
    method=6,
)
print(f"Encoded {len(images)} frames -> {os.path.getsize(${JSON.stringify(outPath)})} bytes")
`;
    const out = execFileSync("python3", ["-c", py], { encoding: "utf8" });
    process.stdout.write(out);
}

const HELP_TEXT = `Usage: node scripts/record-demo.mjs [options]

Options:
  --out <path>              Output animated WebP path (default: docs/media/session.webp)
  --work-dir <dir>          Retain intermediate PNG frames, manifest.json, and pty.raw
  --model <alias>           Model alias to configure on the sandbox daemon (default: rtx5070)
  --effort <level>          Reasoning effort (default: low)
  --openai-base-url <url>   OpenAI-compatible /v1 server URL (default: http://127.0.0.1:11435/v1)
  --help, -h                Show this help text
`;

export async function main(argv = process.argv.slice(2)) {
    const { values } = parseArgs({
        args: argv,
        options: {
            help: { type: "boolean", short: "h", default: false },
            out: { type: "string", default: join(REPO_ROOT, "docs", "media", "session.webp") },
            "work-dir": { type: "string" },
            model: { type: "string", default: process.env.PLURNK_DEMO_MODEL ?? "rtx5070" },
            effort: { type: "string", default: process.env.PLURNK_DEMO_EFFORT ?? "low" },
            "openai-base-url": {
                type: "string",
                default: process.env.OPENAI_BASE_URL ?? "http://127.0.0.1:11435/v1",
            },
        },
    });
    if (values.help) {
        process.stdout.write(HELP_TEXT);
        return;
    }
    const openAiBaseUrl = normalizeOpenAiBaseUrl(values["openai-base-url"]);
    const outPath = resolve(values.out);
    const keepWorkDir = Boolean(values["work-dir"]);
    const sandbox = values["work-dir"]
        ? resolve(values["work-dir"])
        : await mkdtemp(join(tmpdir(), "plurnk-record-demo-"));
    const homeDir = join(sandbox, "home");
    const stateDir = join(sandbox, "state");
    const chromeDir = join(sandbox, "chrome");
    const framesDir = join(sandbox, "frames");
    const projectDir = join(homeDir, "retry-budget");

    await mkdir(framesDir, { recursive: true });
    await mkdir(stateDir, { recursive: true });
    await mkdir(chromeDir, { recursive: true });
    await mkdir(join(homeDir, ".config", "plurnk"), { recursive: true });
    await seedDemoProject(projectDir);

    const modelAlias = values.model;
    const configEnv = [
        `OPENAI_BASE_URL=${openAiBaseUrl}`,
        "OPENAI_API_KEY=local",
        `PLURNK_MODEL_${modelAlias}=openai/${modelAlias}`,
        `PLURNK_PROVIDERS_REASONING_EFFORTS_${modelAlias}=low,high,xhigh`,
        `PLURNK_PROVIDERS_MAX_CONCURRENCY_${modelAlias}=1`,
        `PLURNK_PROVIDERS_EFFORT_${modelAlias}=${values.effort}`,
        `PLURNK_MODEL=${modelAlias}`,
        "",
    ].join("\n");
    await writeFile(join(homeDir, ".config", "plurnk", ".env"), configEnv, "utf8");

    const target = await locateServiceTarget();
    const plurnkbotTarget = await locatePlurnkbotTarget();
    const launchMod = await import(target.launchUrl);
    const Launch = launchMod.default;

    let daemon = null;
    let browser = null;
    let shellPty = null;
    let fakeTg = null;
    let bot = null;

    try {
        process.stdout.write("Starting isolated plurnk-service daemon...\n");
        daemon = await Launch.start({
            command: target.command,
            cwd: target.serviceRoot,
            stateRoot: stateDir,
            lifetime: "ephemeral",
            port: 0,
            env: {
                ...process.env,
                HOME: homeDir,
                XDG_CONFIG_HOME: join(homeDir, ".config"),
                XDG_DATA_HOME: join(homeDir, ".local", "share"),
                XDG_STATE_HOME: join(homeDir, ".local", "state"),
                OPENAI_BASE_URL: openAiBaseUrl,
                OPENAI_API_KEY: "local",
                [`PLURNK_MODEL_${modelAlias}`]: `openai/${modelAlias}`,
                [`PLURNK_PROVIDERS_REASONING_EFFORTS_${modelAlias}`]: "low,high,xhigh",
                [`PLURNK_PROVIDERS_MAX_CONCURRENCY_${modelAlias}`]: "1",
                [`PLURNK_PROVIDERS_EFFORT_${modelAlias}`]: values.effort,
                PLURNK_MODEL: modelAlias,
            },
            readyTimeoutMs: 30_000,
            stopGraceMs: 5_000,
        });
        const daemonUrl = new URL(daemon.url);
        process.stdout.write(`Daemon listening at ${daemon.url}\n`);

        browser = await launchHeadlessBrowser(chromeDir);
        const stagePage = await browser.createPage(CANVAS_W, CANVAS_H);
        await stagePage.setHtml(buildStageShellHtml());
        let webPage = null;

        const xterm = new Terminal({ cols: FULL_COLS, rows: TERM_ROWS, allowProposedApi: true, scrollback: 200 });
        let xtermQueue = Promise.resolve();
        const feedXterm = (chunk) => {
            xtermQueue = xtermQueue.then(() => new Promise((r) => xterm.write(chunk, r)));
            return xtermQueue;
        };

        let rawPtyLog = "";
        shellPty = pty.spawn("/bin/bash", ["--norc", "--noprofile", "-i"], {
            name: "xterm-256color",
            cols: FULL_COLS,
            rows: TERM_ROWS,
            cwd: projectDir,
            env: {
                PATH: `${dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`,
                HOME: homeDir,
                USER: "dev",
                LOGNAME: "dev",
                TERM: "xterm-256color",
                COLORTERM: "truecolor",
                LANG: "C.UTF-8",
                PS1: "\\[\\033[1;32m\\]~/retry-budget\\[\\033[0m\\] \\[\\033[1;34m\\]$\\[\\033[0m\\] ",
                PROMPT_COMMAND: "",
                DISPLAY: "",
                WAYLAND_DISPLAY: "",
                XDG_CONFIG_HOME: join(homeDir, ".config"),
                XDG_DATA_HOME: join(stateDir, "data"),
                XDG_STATE_HOME: join(stateDir, "state"),
                PLURNK_HOST: daemonUrl.hostname,
                PLURNK_PORT: daemonUrl.port,
                PLURNK_ACP_URL: "",
                PLURNK_CLIENT_AUTOSTART: "0",
                PLURNK_CLIENT_COLOR: "always",
            },
        });

        let da1Answered = false;
        let ptyCursorVisible = true;
        shellPty.onData((chunk) => {
            rawPtyLog += chunk;
            if (!da1Answered && chunk.includes("\x1b[c")) {
                da1Answered = true;
                shellPty.write("\x1b]10;rgb:e6e6/edef/f3f3\x07\x1b]11;rgb:0d0d/1111/1717\x07\x1b[?62;22c");
            }
            if (chunk.includes("\x1b[6n")) {
                shellPty.write("\x1b[1;1R");
            }
            const hideIdx = chunk.lastIndexOf("\x1b[?25l");
            const showIdx = chunk.lastIndexOf("\x1b[?25h");
            if (hideIdx !== -1 || showIdx !== -1) {
                ptyCursorVisible = showIdx > hideIdx;
            }
            void feedXterm(chunk);
        });

        const getScreenText = async () => {
            await xtermQueue;
            const buf = xterm.buffer.active;
            const lines = [];
            for (let y = 0; y < xterm.rows; y += 1) {
                lines.push(buf.getLine(buf.viewportY + y)?.translateToString(true) ?? "");
            }
            return lines.join("\n");
        };

        const frames = [];
        const roomTranscript = [];
        let syncedBotMsgCount = 0;

        const syncTelegramOutbound = () => {
            if (!fakeTg) return;
            while (syncedBotMsgCount < fakeTg.sentMessages.length) {
                const m = fakeTg.sentMessages[syncedBotMsgCount];
                syncedBotMsgCount += 1;
                if (m.text.includes("@plurnkbot linked")) continue;
                const plain = m.text.replaceAll(/<[^>]+>/gu, "");
                roomTranscript.push({
                    id: m.messageId,
                    role: "bot",
                    initials: "PB",
                    author: "@plurnkbot",
                    badge: "ACP #chat",
                    time: "just now",
                    replyToId: m.replyToMessageId,
                    plainText: plain,
                    bodyHtml: sanitizeTelegramBubbleHtml(m.text, m.parseMode),
                });
            }
        };

        const stageState = {
            act: "cli",
            layout: "term",
            caption: "1/4 · Unix CLI — pipe git diff into a named daemon session",
            termTitle: "Terminal — ~/retry-budget",
            webWidth: 660,
            botWidth: 688,
            webTitle: `Plurnk Web — ${daemonUrl.host}`,
            webDataUrl: "",
            botBindLabel: "linking workspace…",
            botHtml: "",
            showCursor: true,
        };

        const scrollWebMainToBottom = async () => {
            if (!webPage) return;
            await webPage.eval(`(() => {
                const main = document.querySelector("body > main");
                if (main) main.scrollTop = main.scrollHeight;
            })()`);
        };

        const captureFrame = async (durationMs, refreshWeb = false, followWebTail = false) => {
            await xtermQueue;
            syncTelegramOutbound();
            if ((stageState.layout === "term-web" || stageState.layout === "web-bot") && refreshWeb && webPage) {
                if (followWebTail) await scrollWebMainToBottom();
                const webPng = await webPage.screenshotPng();
                stageState.webDataUrl = `data:image/png;base64,${webPng.toString("base64")}`;
            }
            if (stageState.layout === "web-bot") {
                stageState.botHtml = renderTelegramRoomHtml(
                    roomTranscript,
                    Boolean(fakeTg?.isTypingActive()),
                );
            }
            const termHtml = renderXtermRowsHtml(xterm, stageState.showCursor && ptyCursorVisible);
            await stagePage.eval(`window.updateStage(${JSON.stringify({ ...stageState, termHtml })})`);
            const png = await stagePage.screenshotPng();
            const file = `frame-${String(frames.length).padStart(4, "0")}.png`;
            await writeFile(join(framesDir, file), png);
            frames.push({ file, durationMs, act: stageState.act });
        };

        const typeText = async (text, chunkSize = 6, stepMs = 40) => {
            for (let i = 0; i < text.length; i += chunkSize) {
                shellPty.write(text.slice(i, i + chunkSize));
                await sleep(stepMs);
                await captureFrame(75, false);
            }
        };

        const waitForScreen = async (
            predicate,
            { timeoutMs = 120_000, sampleMs = 260, refreshWeb = false, followWebTail = false } = {},
        ) => {
            const deadline = Date.now() + timeoutMs;
            while (Date.now() < deadline) {
                const screen = await getScreenText();
                if (predicate(screen)) return screen;
                await captureFrame(sampleMs, refreshWeb, followWebTail);
                await sleep(sampleMs);
            }
            const finalScreen = await getScreenText();
            throw new Error(`Timed out waiting on screen state.\nCurrent screen:\n${finalScreen}\nDaemon stderr:\n${daemon.stderr()}`);
        };

        // Settle clean bash prompt
        shellPty.write(`alias plurnk='node ${BIN_PATH}'\rclear\r`);
        await sleep(500);
        await xtermQueue;

        const webOrigin = daemonUrl.origin;

        // ── ACT I: CLI Unix Pipeline ──
        process.stdout.write("Act I: Recording CLI pipeline...\n");
        await captureFrame(450);
        const cliCmd = `git diff | plurnk --session audit "Spot the retry bug in one short sentence."`;
        await typeText(cliCmd, 7, 36);
        await captureFrame(320);
        shellPty.write("\r");

        await waitForScreen(
            (s) => {
                const lines = s.trim().split("\n");
                return lines.length >= 3 && lines.at(-1)?.includes("~/retry-budget $") && !lines.at(-1)?.includes("git diff");
            },
            { timeoutMs: 90_000, sampleMs: 260 },
        );
        await captureFrame(1200);

        // ── ACT II: Plurnk Term (--yolo) Waterfall + 💭 Ticker ──
        process.stdout.write("Act II: Recording Plurnk Term (--yolo) session...\n");
        stageState.act = "term";
        stageState.caption = "2/4 · Plurnk Term — resume session, live 💭 reasoning ticker & operation waterfall";
        da1Answered = false;
        await typeText("plurnk --yolo --session audit", 6, 38);
        await captureFrame(280);
        shellPty.write("\r");

        const isTermIdle = (s, prefix = "#audit(") =>
            s.includes(prefix) && (s.includes("⏹️") || s.includes(")] idle"));

        await waitForScreen((s) => isTermIdle(s, "#audit("), {
            timeoutMs: 30_000,
            sampleMs: 220,
        });
        await captureFrame(700);

        const termPrompt =
            "Fix src/retry.js so jitter is 0.5 + Math.random() * 0.5, run node --test, and confirm in one short sentence.";
        await typeText(termPrompt, 9, 36);
        await captureFrame(320);
        shellPty.write("\r");

        await waitForScreen((s) => (s.includes("#audit(2/") && !isTermIdle(s, "#audit(2/")) || s.includes("💭"), {
            timeoutMs: 30_000,
            sampleMs: 200,
        });
        await waitForScreen(
            (s) => isTermIdle(s, "#audit(2/"),
            { timeoutMs: 120_000, sampleMs: 250 },
        );
        await captureFrame(1100);

        // ── ACT III: 50/50 Split Terminal + Plurnk Web Live Sync ──
        process.stdout.write("Act III: Opening Plurnk Web directly and streaming live across both clients...\n");
        webPage = await browser.createPage(660, 718);
        await webPage.navigate(`http://127.0.0.1:${daemonUrl.port}/`);
        await sleep(450);

        stageState.act = "web";
        stageState.layout = "term-web";
        stageState.caption = "3/4 · Plurnk Web — separated [Chat] [Files] [Settings] workbench synced live with Term";
        shellPty.resize(SPLIT_COLS, TERM_ROWS);
        xterm.resize(SPLIT_COLS, TERM_ROWS);
        await sleep(350);

        const wsPath = "/~/~/retry-budget";
        const sessionPath = "/~/~/retry-budget#audit";
        await webPage.navigate(`${webOrigin}${sessionPath}`);
        stageState.webTitle = `Plurnk Web — ${sessionPath}`;

        const webConnectDeadline = Date.now() + 30_000;
        while (Date.now() < webConnectDeadline) {
            const connected = await webPage.eval(
                `Boolean(document.querySelector('[data-connection="connected"]') && document.querySelector('#session-message'))`,
            );
            await captureFrame(260, true, true);
            if (connected) break;
            await sleep(240);
        }
        await scrollWebMainToBottom();
        await sleep(250);
        await captureFrame(850, true, true);

        stageState.caption = "3/4 · Live Multi-Client Sync — prompt in Web streams into Web and Term simultaneously";
        const webPrompt =
            "Summarize the fix in 2 short bullets and a 3-node ```mermaid flowchart LR``` using short 1-word node labels (Zero --> Jitter --> Pass).";
        await webPage.eval(`(() => {
            const yolo = document.querySelector("#session-yolo");
            if (yolo && yolo.getAttribute("aria-pressed") === "false") yolo.click();
            const field = document.querySelector("#session-message");
            if (field) {
                field.focus();
                field.value = ${JSON.stringify(webPrompt)};
                field.dispatchEvent(new Event("input", { bubbles: true }));
            }
            const main = document.querySelector("body > main");
            if (main) main.scrollTop = main.scrollHeight;
        })()`);
        await sleep(240);
        await captureFrame(900, true, true);

        await webPage.eval(`(() => {
            const form = document.querySelector("#session-compose");
            if (form) form.requestSubmit();
        })()`);

        await waitForScreen((s) => (s.includes("#audit(3/") && !isTermIdle(s, "#audit(3/")) || s.includes("💭"), {
            timeoutMs: 30_000,
            sampleMs: 220,
            refreshWeb: true,
            followWebTail: true,
        });
        await waitForScreen(
            (s) => isTermIdle(s, "#audit(3/"),
            { timeoutMs: 120_000, sampleMs: 260, refreshWeb: true, followWebTail: true },
        );

        const mermaidDeadline = Date.now() + 15_000;
        while (Date.now() < mermaidDeadline) {
            const ready = await webPage.eval(`Boolean(document.querySelector('[data-mermaid] svg'))`);
            if (ready) break;
            await sleep(250);
        }
        await scrollWebMainToBottom();
        await sleep(250);
        await captureFrame(1800, true, true);

        // ── ACT IV: PlurnkBot (@plurnkbot) Shared Workspace & Passive Stream ──
        process.stdout.write("Act IV: Booting real @plurnk/plurnkbot against the same ~/retry-budget workspace...\n");
        fakeTg = await startLoopbackTelegramServer({
            botToken: "777888:record-demo-token",
            botHandle: "plurnkbot",
            botId: 999111,
            roomTitle: "Retry Budget Ops",
        });
        const groupChatId = -100777111;
        const alice = { id: 1001, is_bot: false, first_name: "Alice", username: "alice" };
        const bob = { id: 2002, is_bot: false, first_name: "Bob", username: "bob" };
        const groupChat = { id: groupChatId, type: "supergroup", title: "Retry Budget Ops" };
        fakeTg.roles.set(`${groupChatId}:1001`, "creator");
        fakeTg.roles.set(`${groupChatId}:2002`, "member");

        const botConfig = plurnkbotTarget.readConfig({
            ...plurnkbotTarget.defaultsEnv,
            PLURNK_URL: daemonUrl.origin,
            PLURNKBOT_OWNER_TGIDS: "1001",
            PLURNKBOT_BOT_HANDLE: "",
            PLURNKBOT_TELEGRAM_API_ORIGIN: fakeTg.origin,
            PLURNKBOT_TRANSPORT: "polling",
            PLURNKBOT_POLL_TIMEOUT_SEC: "1",
            PLURNKBOT_TYPING_INITIAL_DELAY_MS: "100",
            PLURNKBOT_WAKE_DEBOUNCE_MS: "150",
            PLURNKBOT_STREAM_BATCH_MS: "100",
            PLURNKBOT_TELEGRAM_HTTP2: "0",
            PLURNKBOT_MCP_ENABLED: "0",
            PLURNKBOT_DB_PATH: ":memory:",
            PLURNKBOT_STOP_TIMEOUT_MS: "4000",
            TELEGRAM_BOT_TOKEN: fakeTg.botToken,
        });
        bot = new plurnkbotTarget.Plurnkbot({ config: botConfig });
        await bot.start();

        // Join room silently before revealing Act IV pane
        fakeTg.pushUpdate({
            my_chat_member: {
                chat: groupChat,
                from: alice,
                date: Math.floor(Date.now() / 1000),
                old_chat_member: {
                    status: "left",
                    user: { id: fakeTg.botId, is_bot: true, first_name: "PlurnkBot", username: "plurnkbot" },
                },
                new_chat_member: {
                    status: "member",
                    user: { id: fakeTg.botId, is_bot: true, first_name: "PlurnkBot", username: "plurnkbot" },
                },
            },
        });
        const joinDeadline = Date.now() + 15_000;
        while (Date.now() < joinDeadline) {
            if (fakeTg.sentMessages.some((m) => m.chatId === String(groupChatId))) break;
            await sleep(80);
        }
        syncTelegramOutbound();

        // Switch stage to Plurnk Web (left) + Telegram @plurnkbot (right)
        await webPage.setViewport(686, 718);
        await webPage.navigate(`${webOrigin}${wsPath}`);
        await sleep(450);
        stageState.act = "bot";
        stageState.layout = "web-bot";
        stageState.webTitle = `Plurnk Web — ${wsPath}`;
        stageState.caption = "4/4 · PlurnkBot — bind Telegram group room directly to the live ~/retry-budget workspace";
        await captureFrame(800, true, false);

        // 1. Alice runs `/bind ~/retry-budget`
        const bindText = "/bind ~/retry-budget";
        roomTranscript.push({
            id: 701,
            role: "owner",
            initials: "AL",
            author: "Alice",
            badge: "admin",
            time: "18:42",
            replyToId: null,
            plainText: bindText,
            bodyHtml: `<code>${escapeHtml(bindText)}</code>`,
        });
        await captureFrame(650, true, false);

        const sentBeforeBind = fakeTg.sentMessages.length;
        fakeTg.pushUpdate({
            message: {
                message_id: 701,
                from: alice,
                chat: groupChat,
                date: Math.floor(Date.now() / 1000),
                text: bindText,
                entities: [{ type: "bot_command", offset: 0, length: 5 }],
            },
        });
        const bindDeadline = Date.now() + 20_000;
        while (Date.now() < bindDeadline) {
            const bound = fakeTg.sentMessages
                .slice(sentBeforeBind)
                .some((m) => m.chatId === String(groupChatId) && m.text.includes("Bound this room"));
            await captureFrame(220, true, false);
            if (bound) break;
            await sleep(160);
        }
        stageState.botBindLabel = "bound: ~/retry-budget#chat";
        await captureFrame(950, true, false);

        // 2. Bob posts untagged room chatter -> Passive Stream (0 inference tokens)
        stageState.caption = "4/4 · Passive Stream — untagged team chatter logs to the workspace at zero inference cost";
        const bobNote = "Ship note: cap maxDelayMs at 5000 for v1.4.";
        roomTranscript.push({
            id: 702,
            role: "member",
            initials: "BO",
            author: "Bob",
            badge: "passive stream · 0 tok",
            time: "18:42",
            replyToId: null,
            plainText: bobNote,
            bodyHtml: escapeHtml(bobNote),
        });
        fakeTg.pushUpdate({
            message: {
                message_id: 702,
                from: bob,
                chat: groupChat,
                date: Math.floor(Date.now() / 1000) + 1,
                text: bobNote,
            },
        });
        await sleep(350);
        await captureFrame(1100, true, false);

        // 3. Alice mentions @plurnkbot -> wakes `#chat` on ~/retry-budget!
        stageState.caption = "4/4 · Shared Workspace Intelligence — @plurnkbot reads src/retry.js & Bob's chat note live";
        const aliceAsk =
            "@plurnkbot Check src/retry.js and Bob's ship note — does computeRetryDelayMs cap maxDelayMs at 5000 yet? Reply in one short sentence.";
        roomTranscript.push({
            id: 703,
            role: "owner",
            initials: "AL",
            author: "Alice",
            badge: "admin",
            time: "18:43",
            replyToId: null,
            plainText: aliceAsk,
            bodyHtml: escapeHtml(aliceAsk).replace("@plurnkbot", "<b>@plurnkbot</b>"),
        });
        await captureFrame(700, true, false);

        const sentBeforeAsk = fakeTg.sentMessages.length;
        fakeTg.pushUpdate({
            message: {
                message_id: 703,
                from: alice,
                chat: groupChat,
                date: Math.floor(Date.now() / 1000) + 2,
                text: aliceAsk,
                entities: [{ type: "mention", offset: 0, length: 10 }],
            },
        });

        // Navigate Plurnk Web on the left to `/~/~/retry-budget#chat` once `#chat` session exists so viewer sees Web + Telegram streaming together!
        let switchedWebToChat = false;
        const chatSessionPath = "/~/~/retry-budget#chat";
        const replyDeadline = Date.now() + 120_000;
        while (Date.now() < replyDeadline) {
            if (!switchedWebToChat) {
                const hasChatLink = await webPage.eval(
                    `Boolean(document.querySelector('a[href*="#chat"]'))`,
                );
                if (hasChatLink) {
                    switchedWebToChat = true;
                    await webPage.navigate(`${webOrigin}${chatSessionPath}`);
                    stageState.webTitle = `Plurnk Web — ${chatSessionPath}`;
                }
            }
            const answered = fakeTg.sentMessages
                .slice(sentBeforeAsk)
                .some((m) => m.chatId === String(groupChatId));
            await captureFrame(260, true, switchedWebToChat);
            if (answered) break;
            await sleep(220);
        }
        if (!fakeTg.sentMessages.slice(sentBeforeAsk).some((m) => m.chatId === String(groupChatId))) {
            throw new Error("Timed out waiting for @plurnkbot reply in Act IV.");
        }
        if (!switchedWebToChat) {
            await webPage.navigate(`${webOrigin}${chatSessionPath}`);
            stageState.webTitle = `Plurnk Web — ${chatSessionPath}`;
            await sleep(600);
        }
        // Wait briefly for Plurnk Web's #chat loop status bar to settle to `complete` before the final hold frame.
        const webSettleDeadline = Date.now() + 5_000;
        while (Date.now() < webSettleDeadline) {
            const settled = await webPage.eval(
                `document.body.innerText.includes("complete")`,
            );
            if (settled) break;
            await sleep(200);
        }
        await scrollWebMainToBottom();
        await sleep(300);

        stageState.caption =
            "Plurnk — One live workspace across CLI, Plurnk Term, Plurnk Web, and PlurnkBot";
        await captureFrame(5400, true, true);

        const manifestPath = join(sandbox, "manifest.json");
        const totalDurationMs = frames.reduce((acc, f) => acc + f.durationMs, 0);
        const manifest = {
            recordedAt: new Date().toISOString(),
            canvas: { width: CANVAS_W, height: CANVAS_H },
            model: modelAlias,
            effort: values.effort,
            frameCount: frames.length,
            totalDurationMs,
            frames,
        };
        await writeFile(manifestPath, JSON.stringify(manifest, null, 2), "utf8");
        await writeFile(join(sandbox, "pty.raw"), rawPtyLog, "utf8");

        process.stdout.write(
            `Captured ${frames.length} frames (${(totalDurationMs / 1000).toFixed(1)}s playback). Encoding WebP...\n`,
        );
        encodeAnimatedWebp(framesDir, manifestPath, outPath);
    } finally {
        try {
            shellPty?.kill();
        } catch {
            // ignore
        }
        await bot?.stop().catch(() => undefined);
        await fakeTg?.close().catch(() => undefined);
        await browser?.close();
        await daemon?.stop();
        if (!keepWorkDir) {
            await rm(sandbox, { recursive: true, force: true });
        } else {
            process.stdout.write(`Retained capture artifacts in ${sandbox}\n`);
        }
    }
}

if (import.meta.main) {
    await main();
}
