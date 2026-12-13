// Typed `_plurnk/action` residual-bridge catalog, handler signatures, and conformance
// exhaustiveness map ({§cli-conformance}, {§cli-configuration-source}).

import type {
    AuthStatusUpdateNotification,
    CreateElicitationRequest,
    CreateElicitationResponse,
    QuotaStatusUpdateNotification,
    RequestPermissionRequest,
    RequestPermissionResponse,
    UpdateSessionNotification,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type {
    AcpActionTargetParams,
    McpServerActionInput,
    PersonaActionInput,
    PlurnkActionMap,
    PlurnkActionName,
    PlurnkActionParams,
    PlurnkActionResult,
    ScheduleActionInput,
    SkillActionInput,
} from "@plurnk/plurnk-acp/client";
import type {
    FunctionalityDiscoverQuery,
    FunctionalityDiscoverResult,
    FunctionalityListQuery,
    FunctionalityListResult,
    ProviderUsage,
    ScheduledStepReceipt,
    ScheduledToolCall,
    ScheduleRunResult,
} from "@plurnk/plurnk-contracts";
import type Credential from "./credential.ts";

export interface ServiceUsageRollupWire {
    readonly requests: number;
    readonly prompts: number;
    readonly sessions: number;
    readonly activeDays: number;
    readonly usage: ProviderUsage | null;
    readonly knownUsage: ProviderUsage | null;
    readonly costUsd: string | null;
    readonly knownCostUsd: string | null;
}

export interface ServiceUsageStatusWire {
    readonly workspace?: { readonly id: number; readonly name: string };
    readonly windowDays: number;
    readonly timeZone: string;
    readonly from: string;
    readonly through: string;
    readonly measuredAt: string;
    readonly lifetime: ServiceUsageRollupWire;
    readonly window: ServiceUsageRollupWire;
    readonly days: ReadonlyArray<{
        readonly date: string;
        readonly requests: number;
        readonly prompts: number;
        readonly sessions: number;
        readonly usage: ProviderUsage | null;
        readonly knownUsage: ProviderUsage | null;
        readonly costUsd: string | null;
        readonly knownCostUsd: string | null;
    }>;
    readonly models: ReadonlyArray<{
        readonly provider: string;
        readonly model: string;
        readonly requests: number;
        readonly prompts: number;
        readonly todayTokens: number | null;
        readonly usage: ProviderUsage | null;
        readonly knownUsage: ProviderUsage | null;
        readonly costUsd: string | null;
        readonly knownCostUsd: string | null;
    }>;
}

export type ClientPlurnkActionMap = Omit<
    PlurnkActionMap,
    "service.usage.status" | "session.rollback" | "workspace.files.untrack"
> & {
    readonly "service.usage.status": {
        readonly params: {
            readonly workspaceId?: number;
            readonly workspace?: string;
            readonly days?: number;
            readonly timeZone?: string;
        };
        readonly result: ServiceUsageStatusWire;
    };
};

export type {
    AcpActionTargetParams,
    McpServerActionInput,
    PersonaActionInput,
    PlurnkActionMap,
    PlurnkActionParams,
    PlurnkActionResult,
    ScheduleActionInput,
    ScheduledStepReceipt,
    ScheduledToolCall,
    ScheduleRunResult,
    SkillActionInput,
};

export type PlurnkActionKind =
    | Exclude<PlurnkActionName, "session.rollback" | "workspace.files.untrack">
    | "service.usage.status";

export type SessionUpdateHandler = (notification: UpdateSessionNotification) => void | Promise<void>;

export type AuthStatusUpdateHandler = (notification: AuthStatusUpdateNotification) => void | Promise<void>;

export type QuotaStatusUpdateHandler = (notification: QuotaStatusUpdateNotification) => void | Promise<void>;

export type PermissionRequestHandler = (
    request: RequestPermissionRequest,
    signal: AbortSignal,
) => Promise<RequestPermissionResponse>;

export type ElicitationRequestHandler = (
    request: CreateElicitationRequest,
    signal: AbortSignal,
) => Promise<CreateElicitationResponse>;

export interface AcpClientOptions {
    readonly url: string;
    readonly socketPath?: string;
    readonly token?: string;
    readonly credential?: Credential;
    readonly env?: Record<string, string | undefined>;
    readonly headers?: Readonly<Record<string, string>>;
    readonly clientName?: string;
    readonly clientVersion?: string;
    readonly debugNoMeta?: boolean;
    readonly onSessionUpdate?: SessionUpdateHandler;
    readonly onAuthStatusUpdate?: AuthStatusUpdateHandler;
    readonly onQuotaStatusUpdate?: QuotaStatusUpdateHandler;
    readonly onPermissionRequest?: PermissionRequestHandler;
    readonly onElicitationRequest?: ElicitationRequestHandler;
    readonly onDisconnect?: () => void | Promise<void>;
    readonly onElicitationComplete?: (elicitationId: string) => void | Promise<void>;
}

export interface PlurnkActionContext {
    readonly workspace?: string;
    readonly workspaceId?: number;
    readonly session?: string;
    readonly sessionId?: string;
    readonly cwd?: string;
}

export interface PlurnkActionEntry<
    P extends Record<string, unknown> = Record<string, unknown>,
    R = Record<string, unknown>,
> {
    readonly params: P;
    readonly result: R;
}

export type PlurnkFamilyListQuery = FunctionalityListQuery;
export type PlurnkFamilyListResult = FunctionalityListResult;
export type PlurnkFamilyDiscoverQuery = FunctionalityDiscoverQuery;
export type PlurnkFamilyDiscoverResult = FunctionalityDiscoverResult;

export const ACP_ACTION_KINDS = [
    "ping",
    "discover",
    "models.list",
    "models.providers",
    "service.update",
    "service.quiescence",
    "service.storage.status",
    "service.storage.reclaim",
    "service.usage.status",
    "service.config.list",
    "service.config.set",
    "service.config.unset",
    "workspace.config.list",
    "workspace.config.set",
    "workspace.config.unset",
    "session.config.list",
    "session.config.set",
    "session.config.unset",
    "workspace.list",
    "workspace.create",
    "workspace.attach",
    "workspace.sessions",
    "log.read",
    "workspace.prompts",
    "session.loops",
    "workspace.share",
    "workspace.rename",
    "workspace.archive",
    "workspace.delete",
    "workspace.files.list",
    "workspace.files.read",
    "workspace.files.write",
    "workspace.files.move",
    "workspace.files.delete",
    "entry.read",
    "entry.write",
    "entry.find",
    "stream.append",
    "stream.close",
    "session.reference.bind",
    "session.reference.read",
    "session.reference.ensure",
    "session.reference.unbind",
    "op.exec",
    "workspace.skills.list",
    "workspace.skills.discover",
    "workspace.skills.add",
    "workspace.skills.replace",
    "workspace.skills.enable",
    "workspace.skills.disable",
    "workspace.skills.remove",
    "workspace.personas.list",
    "workspace.personas.discover",
    "workspace.personas.add",
    "workspace.personas.replace",
    "workspace.personas.enable",
    "workspace.personas.disable",
    "workspace.personas.remove",
    "workspace.members.list",
    "workspace.members.discover",
    "workspace.members.add",
    "workspace.members.enable",
    "workspace.members.disable",
    "workspace.members.remove",
    "workspace.env.list",
    "workspace.env.discover",
    "workspace.env.add",
    "workspace.env.replace",
    "workspace.env.enable",
    "workspace.env.disable",
    "workspace.env.remove",
    "session.env.list",
    "session.env.discover",
    "session.env.add",
    "session.env.replace",
    "session.env.enable",
    "session.env.disable",
    "session.env.remove",
    "workspace.mcp.list",
    "workspace.mcp.discover",
    "workspace.mcp.add",
    "workspace.mcp.replace",
    "workspace.mcp.enable",
    "workspace.mcp.disable",
    "workspace.mcp.remove",
    "workspace.schedule.list",
    "workspace.schedule.discover",
    "workspace.schedule.add",
    "workspace.schedule.replace",
    "workspace.schedule.enable",
    "workspace.schedule.disable",
    "workspace.schedule.remove",
    "workspace.schedule.run",
    "workspace.schedule.status",
    "workspace.mcp.oauth.begin",
    "workspace.mcp.oauth.complete",
    "workspace.mcp.secrets.list",
    "workspace.mcp.secrets.set",
    "workspace.mcp.secrets.unset",
    "workspace.mcp.complete",
    "workspace.mcp.skills",
    "service.skills.list",
    "service.skills.discover",
    "service.skills.add",
    "service.skills.replace",
    "service.skills.enable",
    "service.skills.disable",
    "service.skills.remove",
    "service.personas.list",
    "service.personas.discover",
    "service.personas.add",
    "service.personas.replace",
    "service.personas.enable",
    "service.personas.disable",
    "service.personas.remove",
    "service.env.list",
    "service.env.discover",
    "service.env.add",
    "service.env.replace",
    "service.env.enable",
    "service.env.disable",
    "service.env.remove",
    "service.mcp.list",
    "service.mcp.discover",
    "service.mcp.add",
    "service.mcp.replace",
    "service.mcp.enable",
    "service.mcp.disable",
    "service.mcp.remove",
    "service.mcp.oauth.begin",
    "service.mcp.oauth.complete",
    "service.mcp.secrets.list",
    "service.mcp.secrets.set",
    "service.mcp.secrets.unset",
] as const satisfies readonly PlurnkActionKind[];

type _AssertExhaustivePlurnkActionKinds = Exclude<
    PlurnkActionKind,
    (typeof ACP_ACTION_KINDS)[number]
> extends never
    ? true
    : never;
const _exhaustivePlurnkActionKinds: _AssertExhaustivePlurnkActionKinds = true;
void _exhaustivePlurnkActionKinds;
