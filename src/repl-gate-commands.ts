// Interactive gate & YOLO slash-command handlers (`/yolo`, `/review`, `/approve`, `/accept`,
// `/reject`, `/cancel`, `/edit`, `/answer`) ({§cli-inline-review}, {§cli-term-mode}, {§cli-problems-and-notices}).

import type {
    CreateElicitationRequest,
    CreateElicitationResponse,
    ElicitationContentValue,
    RequestPermissionRequest,
    RequestPermissionResponse,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type {
    ElicitationGateController,
    PermissionGateController,
} from "@plurnk/plurnk-acp/client";
import {
    coerceElicitationAnswer,
    selectPendingGate,
    type SelectPendingGateOptions,
} from "@plurnk/plurnk-client-kit";
import { isRecord } from "@plurnk/plurnk-contracts";
import type { AcpClient } from "./acp-client.ts";
import type { AcpSession } from "./acp-session.ts";
import {
    writeErrorJsonl,
    writeEventJsonl,
    type ClientStreams,
} from "./repl-commands.ts";

export interface PendingPermissionGate {
    readonly kind: "permission";
    readonly id: string;
    readonly sessionId: string;
    readonly request: RequestPermissionRequest;
    readonly controller?: PermissionGateController;
    readonly resolveGate: (res: RequestPermissionResponse) => void;
}

export interface PendingElicitationGate {
    readonly kind: "elicitation";
    readonly id: string;
    readonly sessionId: string;
    readonly request: CreateElicitationRequest;
    readonly controller?: ElicitationGateController;
    readonly resolveGate: (res: CreateElicitationResponse) => void;
}

export type PendingGate = PendingPermissionGate | PendingElicitationGate;

export interface GateSlashContext {
    readonly client: AcpClient;
    readonly streams: ClientStreams;
    readonly pendingGates: Map<string, PendingGate>;
    getSession(): AcpSession;
    getYolo(): boolean;
    setYolo(next: boolean): void;
    clearForceReviewNextRun(): void;
}

const resolveTargetGate = (
    streams: ClientStreams,
    pendingGates: Map<string, PendingGate>,
    cmdName: string,
    rawTarget: string | undefined,
    options?: SelectPendingGateOptions,
): PendingGate | undefined => {
    try {
        return selectPendingGate([...pendingGates.values()], rawTarget, cmdName, options);
    } catch (err) {
        if (isRecord(err) && isRecord(err.problem)) {
            writeErrorJsonl(streams.stderr, err.problem);
            return undefined;
        }
        writeErrorJsonl(streams.stderr, {
            type: "https://problems.plurnk.xyz/client/usage",
            title: "Invalid gate target",
            status: 400,
            detail: err instanceof Error ? err.message : String(err),
        });
        return undefined;
    }
};

export const dispatchGateSlashCommand = async (
    cmd: string,
    args: readonly string[],
    rawLine: string,
    ctx: GateSlashContext,
): Promise<boolean> => {
    const { client, streams, pendingGates } = ctx;

    if (cmd === "yolo") {
        const session = ctx.getSession();
        const modeOpt = session.configOptions.find((o) => o.configId === "mode");
        const currentAccept =
            modeOpt !== undefined && "currentValue" in modeOpt
                ? modeOpt.currentValue === "accept"
                : ctx.getYolo();
        const nextYolo = !currentAccept;
        ctx.setYolo(nextYolo);
        if (modeOpt !== undefined) {
            const res = await client.setConfigOption(
                session.sessionId,
                "mode",
                nextYolo ? "accept" : "review",
            );
            session.configOptions = [...res.configOptions];
            const latestMeta = (res as { _meta?: unknown })._meta;
            writeEventJsonl(streams.events, {
                sessionUpdate: "config_option_update",
                configOptions: session.configOptions,
                ...(latestMeta !== undefined ? { _meta: latestMeta } : {}),
            });
        }
        streams.stdout.write(`yolo: ${nextYolo ? "on" : "off"}\n`);
        if (nextYolo) {
            ctx.clearForceReviewNextRun();
            for (const gate of [...pendingGates.values()]) {
                if (gate.kind !== "permission") continue;
                const allowOpt =
                    gate.request.options.find(
                        (o) => o.kind === "allow_once" || o.kind === "allow_always",
                    ) ?? gate.request.options[0];
                gate.resolveGate({
                    outcome: allowOpt
                        ? { outcome: "selected", optionId: allowOpt.optionId }
                        : { outcome: "cancelled" },
                });
            }
        }
        return true;
    }

    if (cmd === "review") {
        if (pendingGates.size === 0) {
            streams.stdout.write("review: none\n");
            return true;
        }
        for (const gate of pendingGates.values()) {
            if (gate.kind === "permission") {
                const opts = gate.request.options.map((o) => o.optionId).join(", ");
                streams.stdout.write(`@${gate.id}  permission  ${gate.request.title}  [${opts}]\n`);
            } else {
                streams.stdout.write(`@${gate.id}  elicitation  ${gate.request.message}\n`);
            }
        }
        return true;
    }

    if (cmd === "approve" || cmd === "accept") {
        const hasAtTarget = args[0] !== undefined && args[0].startsWith("@");
        const gate = resolveTargetGate(streams, pendingGates, cmd, hasAtTarget ? args[0] : undefined);
        if (!gate) return true;
        const explicitOptionId = hasAtTarget ? args[1] : args[0];
        if (gate.kind === "permission") {
            const chosen =
                (explicitOptionId
                    ? gate.request.options.find((o) => o.optionId === explicitOptionId)
                    : undefined) ??
                gate.request.options.find(
                    (o) => o.kind === "allow_once" || o.kind === "allow_always",
                ) ??
                gate.request.options[0];
            if (!chosen) {
                gate.resolveGate({ outcome: { outcome: "cancelled" } });
            } else {
                gate.resolveGate({
                    outcome: { outcome: "selected", optionId: chosen.optionId },
                });
            }
        } else {
            gate.resolveGate({ action: "accept" });
        }
        return true;
    }

    if (cmd === "reject") {
        const hasAtTarget = args[0] !== undefined && args[0].startsWith("@");
        const gate = resolveTargetGate(streams, pendingGates, cmd, hasAtTarget ? args[0] : undefined);
        if (!gate) return true;
        const explicitOptionId = hasAtTarget ? args[1] : args[0];
        if (gate.kind === "permission") {
            const chosen =
                (explicitOptionId
                    ? gate.request.options.find((o) => o.optionId === explicitOptionId)
                    : undefined) ??
                gate.request.options.find(
                    (o) => o.kind === "reject_once" || o.kind === "reject_always",
                );
            if (!chosen) {
                gate.resolveGate({ outcome: { outcome: "cancelled" } });
            } else {
                gate.resolveGate({
                    outcome: { outcome: "selected", optionId: chosen.optionId },
                });
            }
        } else {
            gate.resolveGate({ action: "decline" });
        }
        return true;
    }

    if (cmd === "cancel") {
        const hasAtTarget = args[0] !== undefined && args[0].startsWith("@");
        const gate = resolveTargetGate(streams, pendingGates, cmd, hasAtTarget ? args[0] : undefined);
        if (!gate) return true;
        if (gate.kind === "permission") {
            gate.resolveGate({ outcome: { outcome: "cancelled" } });
        } else {
            gate.resolveGate({ action: "cancel" });
        }
        return true;
    }

    if (cmd === "edit") {
        const hasAtTarget = args[0] !== undefined && args[0].startsWith("@");
        const gate = resolveTargetGate(streams, pendingGates, cmd, hasAtTarget ? args[0] : undefined, {
            expectedKind: "permission",
        });
        if (!gate || gate.kind !== "permission") return true;
        const afterTargetMatch = hasAtTarget
            ? rawLine.match(/^\/\S+\s+\S+(?:\r?\n|[ \t])([\s\S]*)$/u)
            : rawLine.match(/^\/\S+(?:\r?\n|[ \t])([\s\S]*)$/u);
        const editedBody = afterTargetMatch?.[1] ?? "";
        const allowOpt =
            gate.request.options.find(
                (o) => o.kind === "allow_once" || o.kind === "allow_always",
            ) ?? gate.request.options[0];
        gate.resolveGate({
            outcome: allowOpt
                ? { outcome: "selected", optionId: allowOpt.optionId }
                : { outcome: "cancelled" },
            ...(editedBody.length > 0 ? { _meta: { plurnk: { body: editedBody } } } : {}),
        } as RequestPermissionResponse);
        return true;
    }

    if (cmd === "answer") {
        const hasAtTarget = args[0] !== undefined && args[0].startsWith("@");
        const gate = resolveTargetGate(streams, pendingGates, cmd, hasAtTarget ? args[0] : undefined, {
            expectedKind: "elicitation",
        });
        if (!gate || gate.kind !== "elicitation") return true;
        const afterTargetMatch = hasAtTarget
            ? rawLine.match(/^\/\S+\s+\S+(?:\r?\n|[ \t])([\s\S]*)$/u)
            : rawLine.match(/^\/\S+(?:\r?\n|[ \t])([\s\S]*)$/u);
        const rawPayload = (afterTargetMatch?.[1] ?? "").trim();
        const schema =
            "requestedSchema" in gate.request ? gate.request.requestedSchema : undefined;
        const content = coerceElicitationAnswer(rawPayload, schema);
        gate.resolveGate({
            action: "accept",
            content: content as Record<string, ElicitationContentValue>,
        });
        return true;
    }

    return false;
};
