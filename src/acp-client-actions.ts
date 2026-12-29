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

export interface WorkspaceActorWire {
    readonly schemas: readonly string[];
    readonly id: string;
    readonly userName: string;
    readonly displayName?: string;
    readonly active?: boolean;
    readonly roles?: ReadonlyArray<{
        readonly value: string;
        readonly display?: string;
        readonly primary?: boolean;
    }>;
    readonly [key: string]: unknown;
}

export interface ClientEntryDeleteResultWire {
    readonly target: string;
    readonly channel: string | null;
    readonly deleted: boolean;
    readonly reclaimedBytes: number;
}

export interface DeclaredMcpSkillWire {
    readonly alias: string;
    readonly server: string;
    readonly source: string;
    readonly sha256?: string;
    readonly origin: "host" | "service" | "workspace" | "session";
    readonly provenance: {
        readonly kind: string;
        readonly source: string;
        readonly reference?: string;
    };
}

export interface PersonaProfileWire {
    readonly name: string;
    readonly title?: string;
    readonly description: string;
    readonly metadata?: Readonly<Record<string, unknown>>;
}

type ForwardCompatibleActionNames =
    | "service.usage.status"
    | "workspace.actors.list"
    | "workspace.actors.set"
    | "workspace.actors.remove"
    | "session.capability.attenuate"
    | "entry.delete"
    | "workspace.mcp.declaredSkills"
    | "workspace.mcp.events.watch"
    | "workspace.personas.profiles"
    | "session.mcp.list"
    | "session.mcp.enable"
    | "session.mcp.disable"
    | "session.mcp.remove"
    | "session.skills.list"
    | "session.skills.enable"
    | "session.skills.disable"
    | "session.skills.remove";

export type ClientPlurnkActionMap = Omit<PlurnkActionMap, ForwardCompatibleActionNames> & {
    readonly "service.usage.status": {
        readonly params: {
            readonly workspaceId?: number;
            readonly workspace?: string;
            readonly days?: number;
            readonly timeZone?: string;
        };
        readonly result: ServiceUsageStatusWire;
    };
    readonly "workspace.actors.list": {
        readonly params: AcpActionTargetParams & {
            readonly includeInactive?: boolean;
        };
        readonly result: {
            readonly policy: "open" | "closed";
            readonly actors: readonly WorkspaceActorWire[];
        };
    };
    readonly "workspace.actors.set": {
        readonly params: AcpActionTargetParams & {
            readonly actor: Readonly<Record<string, unknown>>;
        };
        readonly result: { readonly actor: WorkspaceActorWire };
    };
    readonly "workspace.actors.remove": {
        readonly params: AcpActionTargetParams & {
            readonly id: string;
        };
        readonly result: { readonly id: string; readonly removed: boolean };
    };
    readonly "session.capability.attenuate": {
        readonly params: AcpActionTargetParams & {
            readonly scopes: readonly string[];
        };
        readonly result: {
            readonly workspaceId: number;
            readonly sessionId: number;
            readonly capabilityScope: readonly string[] | null;
        };
    };
    readonly "entry.delete": {
        readonly params: AcpActionTargetParams & {
            readonly target: string;
            readonly channel?: string;
            readonly expectedRevision?: string | null;
        };
        readonly result: ClientEntryDeleteResultWire;
    };
    readonly "workspace.mcp.declaredSkills": {
        readonly params: AcpActionTargetParams;
        readonly result: {
            readonly skills: readonly DeclaredMcpSkillWire[];
        };
    };
    readonly "workspace.mcp.events.watch": {
        readonly params: AcpActionTargetParams & {
            readonly server: string;
            readonly event: string;
            readonly query?: Readonly<Record<string, unknown>>;
            readonly unwatch?: boolean;
        };
        readonly result: {
            readonly watching: boolean;
            readonly target: string;
        };
    };
    readonly "workspace.personas.profiles": {
        readonly params: AcpActionTargetParams;
        readonly result: {
            readonly personas: readonly PersonaProfileWire[];
        };
    };
    readonly "session.mcp.list": {
        readonly params: AcpActionTargetParams & FunctionalityListQuery;
        readonly result: FunctionalityListResult;
    };
    readonly "session.mcp.enable": {
        readonly params: AcpActionTargetParams & { readonly alias: string };
        readonly result: Readonly<Record<string, unknown>>;
    };
    readonly "session.mcp.disable": {
        readonly params: AcpActionTargetParams & { readonly alias: string };
        readonly result: Readonly<Record<string, unknown>>;
    };
    readonly "session.mcp.remove": {
        readonly params: AcpActionTargetParams & { readonly alias: string };
        readonly result: Readonly<Record<string, unknown>>;
    };
    readonly "session.skills.list": {
        readonly params: AcpActionTargetParams & FunctionalityListQuery;
        readonly result: FunctionalityListResult;
    };
    readonly "session.skills.enable": {
        readonly params: AcpActionTargetParams & { readonly alias: string };
        readonly result: Readonly<Record<string, unknown>>;
    };
    readonly "session.skills.disable": {
        readonly params: AcpActionTargetParams & { readonly alias: string };
        readonly result: Readonly<Record<string, unknown>>;
    };
    readonly "session.skills.remove": {
        readonly params: AcpActionTargetParams & { readonly alias: string };
        readonly result: Readonly<Record<string, unknown>>;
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

export type PlurnkActionKind = PlurnkActionName | ForwardCompatibleActionNames;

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
    "workspace.actors.list",
    "workspace.actors.set",
    "workspace.actors.remove",
    "session.capability.attenuate",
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
    "entry.delete",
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
    "workspace.personas.profiles",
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
    "workspace.mcp.declaredSkills",
    "workspace.mcp.events.watch",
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
    "session.mcp.list",
    "session.mcp.enable",
    "session.mcp.disable",
    "session.mcp.remove",
    "session.skills.list",
    "session.skills.enable",
    "session.skills.disable",
    "session.skills.remove",
] as const satisfies readonly PlurnkActionKind[];

type _AssertExhaustivePlurnkActionKinds = Exclude<
    PlurnkActionKind,
    (typeof ACP_ACTION_KINDS)[number]
> extends never
    ? true
    : never;
const _exhaustivePlurnkActionKinds: _AssertExhaustivePlurnkActionKinds = true;
void _exhaustivePlurnkActionKinds;
