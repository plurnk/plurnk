// Typed `_plurnk/action` residual-bridge catalog, handler signatures, and conformance
// exhaustiveness map ({§cli-conformance}, {§cli-configuration-source}).

import type {
    AuthStatusUpdateNotification,
    CreateElicitationRequest,
    CreateElicitationResponse,
    RequestPermissionRequest,
    RequestPermissionResponse,
    SessionUpdate,
    UpdateSessionNotification,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type {
    ScheduledStepReceipt,
    ScheduledToolCall,
    ScheduleRunResult,
} from "@plurnk/plurnk-contracts";
import type Credential from "./credential.ts";

export type { ScheduledStepReceipt, ScheduledToolCall, ScheduleRunResult };

export type SessionUpdateHandler = (notification: UpdateSessionNotification) => void | Promise<void>;

export type AuthStatusUpdateHandler = (notification: AuthStatusUpdateNotification) => void | Promise<void>;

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
    readonly token?: string;
    readonly credential?: Credential;
    readonly env?: Record<string, string | undefined>;
    readonly headers?: Readonly<Record<string, string>>;
    readonly clientName?: string;
    readonly clientVersion?: string;
    readonly debugNoMeta?: boolean;
    readonly onSessionUpdate?: SessionUpdateHandler;
    readonly onAuthStatusUpdate?: AuthStatusUpdateHandler;
    readonly onPermissionRequest?: PermissionRequestHandler;
    readonly onElicitationRequest?: ElicitationRequestHandler;
    readonly onDisconnect?: () => void | Promise<void>;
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

export interface PlurnkFamilyListQuery extends Record<string, unknown> {
    readonly query?: string;
    readonly state?: "active" | "dormant" | "disabled" | "unavailable" | "authorization-required";
    readonly origin?: "host" | "service" | "workspace" | "session";
    readonly offset?: number;
    readonly limit?: number;
}

export interface PlurnkFamilyListResult extends Record<string, unknown> {
    readonly definitions?: ReadonlyArray<Record<string, unknown>>;
    readonly offset?: number;
    readonly total?: number;
    readonly nextOffset?: number;
}

export interface PlurnkFamilyDiscoverResult extends Record<string, unknown> {
    readonly candidates?: ReadonlyArray<Record<string, unknown>>;
    readonly total?: number;
    readonly nextCursor?: string;
}

export type ScheduleActionInput =
    | {
          readonly alias: string;
          readonly rule?: string;
          readonly target: string;
          readonly prompt: string;
          readonly persona?: string;
          readonly catchup?: boolean;
      }
    | {
          readonly alias: string;
          readonly rule?: string;
          readonly run: readonly ScheduledToolCall[];
          readonly target?: string;
          readonly catchup?: boolean;
      };

export interface PlurnkActionMap {
    readonly ping: PlurnkActionEntry<Record<string, unknown>, { readonly ok?: boolean } & Record<string, unknown>>;
    readonly discover: PlurnkActionEntry<Record<string, unknown>, Record<string, unknown>>;
    readonly "models.list": PlurnkActionEntry<
        {
            readonly search?: string;
            readonly provider?: string;
            readonly availability?: "configured" | "all";
            readonly all?: boolean;
            readonly offset?: number;
            readonly limit?: number;
        },
        {
            readonly total: number;
            readonly offset: number;
            readonly nextOffset?: number;
            readonly items: ReadonlyArray<Record<string, unknown>>;
        } & Record<string, unknown>
    >;
    readonly "models.providers": PlurnkActionEntry<
        Record<string, never>,
        { readonly providers: ReadonlyArray<Record<string, unknown>> } & Record<string, unknown>
    >;
    readonly "service.update": PlurnkActionEntry<
        Record<string, never>,
        { readonly catalog: Record<string, unknown>; readonly service: Record<string, unknown> } & Record<string, unknown>
    >;
    readonly "service.quiescence": PlurnkActionEntry<
        Record<string, never>,
        {
            readonly idle: boolean;
            readonly idleSince: string | null;
            readonly blockers: readonly string[];
            readonly nextWakeAt: string | null;
        } & Record<string, unknown>
    >;
    readonly "service.storage.status": PlurnkActionEntry<
        {
            readonly workspaceId?: number;
            readonly workspace?: string;
            readonly refresh?: boolean;
        },
        Record<string, unknown>
    >;
    readonly "service.storage.reclaim": PlurnkActionEntry<
        Record<string, never>,
        Record<string, unknown>
    >;
    readonly "service.config.list": PlurnkActionEntry<Record<string, unknown>, Record<string, unknown>>;
    readonly "service.config.set": PlurnkActionEntry<
        { readonly key: string; readonly value: string },
        Record<string, unknown>
    >;
    readonly "service.config.unset": PlurnkActionEntry<{ readonly key: string }, Record<string, unknown>>;
    readonly "workspace.config.list": PlurnkActionEntry<Record<string, unknown>, Record<string, unknown>>;
    readonly "workspace.config.set": PlurnkActionEntry<
        { readonly key: string; readonly value: string },
        Record<string, unknown>
    >;
    readonly "workspace.config.unset": PlurnkActionEntry<{ readonly key: string }, Record<string, unknown>>;
    readonly "session.config.list": PlurnkActionEntry<Record<string, unknown>, Record<string, unknown>>;
    readonly "session.config.set": PlurnkActionEntry<
        { readonly key: string; readonly value: string },
        Record<string, unknown>
    >;
    readonly "session.config.unset": PlurnkActionEntry<{ readonly key: string }, Record<string, unknown>>;
    readonly "workspace.list": PlurnkActionEntry<
        { readonly archived?: boolean; readonly includeArchived?: boolean },
        { readonly workspaces: ReadonlyArray<Record<string, unknown>> } & Record<string, unknown>
    >;
    readonly "workspace.create": PlurnkActionEntry<
        {
            readonly name?: string;
            readonly projectRoot?: string | null;
            readonly config?: Readonly<Record<string, string>>;
            readonly client?: string;
        },
        Record<string, unknown>
    >;
    readonly "workspace.attach": PlurnkActionEntry<
        {
            readonly id?: number;
            readonly workspaceId?: number;
            readonly name?: string;
            readonly projectRoot?: string;
        },
        Record<string, unknown>
    >;
    readonly "workspace.sessions": PlurnkActionEntry<
        { readonly archived?: boolean; readonly includeArchived?: boolean } & Record<string, unknown>,
        { readonly sessions: ReadonlyArray<Record<string, unknown>> } & Record<string, unknown>
    >;
    readonly "log.read": PlurnkActionEntry<
        {
            readonly loopId?: number;
            readonly turnId?: number;
            readonly sinceId?: number;
            readonly beforeId?: number;
            readonly limit?: number;
            readonly loopSeq?: number;
            readonly turnSeq?: number;
            readonly sequence?: number;
        } & Record<string, unknown>,
        { readonly entries: ReadonlyArray<Record<string, unknown>> } & Record<string, unknown>
    >;
    readonly "workspace.prompts": PlurnkActionEntry<
        { readonly limit?: number } & Record<string, unknown>,
        { readonly prompts: readonly string[] } & Record<string, unknown>
    >;
    readonly "session.loops": PlurnkActionEntry<
        { readonly loopSeq?: number } & Record<string, unknown>,
        {
            readonly items: ReadonlyArray<Record<string, unknown>>;
            readonly updates?: ReadonlyArray<SessionUpdate>;
        } & Record<string, unknown>
    >;
    readonly "workspace.share": PlurnkActionEntry<
        { readonly folder: string } & Record<string, unknown>,
        { readonly folder: string } & Record<string, unknown>
    >;
    readonly "workspace.rename": PlurnkActionEntry<
        { readonly from?: string; readonly name?: string; readonly to?: string } & Record<string, unknown>,
        { readonly id: number; readonly name: string } & Record<string, unknown>
    >;
    readonly "workspace.archive": PlurnkActionEntry<
        { readonly archived?: boolean } & Record<string, unknown>,
        { readonly id: number; readonly archivedAt: string | null } & Record<string, unknown>
    >;
    readonly "workspace.delete": PlurnkActionEntry<
        { readonly deleteFiles?: boolean } & Record<string, unknown>,
        { readonly id: number; readonly deletedFiles: boolean; readonly reclaimedBytes: number } & Record<string, unknown>
    >;
    readonly "workspace.files.list": PlurnkActionEntry<
        {
            readonly prefix?: string;
            readonly query?: string;
            readonly offset?: number;
            readonly limit?: number;
        } & Record<string, unknown>,
        {
            readonly projectRootKind: "headless" | "project";
            readonly items: ReadonlyArray<Record<string, unknown>>;
            readonly offset: number;
            readonly total: number;
            readonly nextOffset?: number;
        } & Record<string, unknown>
    >;
    readonly "workspace.files.read": PlurnkActionEntry<
        { readonly path: string } & Record<string, unknown>,
        {
            readonly path: string;
            readonly mimetype: string;
            readonly sizeBytes: number;
            readonly writable: boolean;
            readonly revision: { readonly hash: string | null; readonly fingerprint: string };
            readonly content: string;
        } & Record<string, unknown>
    >;
    readonly "workspace.files.write": PlurnkActionEntry<
        {
            readonly path: string;
            readonly content: string;
            readonly expectedRevision?: { readonly hash: string | null; readonly fingerprint: string };
            readonly createOnly?: boolean;
        } & Record<string, unknown>,
        {
            readonly path: string;
            readonly created: boolean;
            readonly sizeBytes: number;
            readonly mimetype: string;
            readonly revision: { readonly hash: string | null; readonly fingerprint: string };
        } & Record<string, unknown>
    >;
    readonly "workspace.files.move": PlurnkActionEntry<
        {
            readonly from: string;
            readonly to: string;
            readonly expectedRevision?: { readonly hash: string | null; readonly fingerprint: string };
        } & Record<string, unknown>,
        {
            readonly from: string;
            readonly to: string;
            readonly sizeBytes: number;
            readonly mimetype: string;
            readonly revision: { readonly hash: string | null; readonly fingerprint: string };
        } & Record<string, unknown>
    >;
    readonly "workspace.files.delete": PlurnkActionEntry<
        {
            readonly path: string;
            readonly expectedRevision?: { readonly hash: string | null; readonly fingerprint: string };
        } & Record<string, unknown>,
        { readonly path: string; readonly reclaimedBytes: number } & Record<string, unknown>
    >;
    readonly "workspace.files.untrack": PlurnkActionEntry<
        { readonly path: string } & Record<string, unknown>,
        { readonly path: string; readonly mode: "removed-rule" | "excluded" } & Record<string, unknown>
    >;
    readonly "session.rollback": PlurnkActionEntry<
        { readonly to: string } & Record<string, unknown>,
        {
            readonly to: string;
            readonly restored: ReadonlyArray<unknown>;
            readonly skipped: ReadonlyArray<unknown>;
            readonly stopped: Record<string, unknown> | null;
        } & Record<string, unknown>
    >;
    readonly "entry.read": PlurnkActionEntry<
        {
            readonly target: string;
            readonly channel?: string;
            readonly offset?: number;
        } & Record<string, unknown>,
        {
            readonly status: number;
            readonly entry?: Record<string, unknown> | null;
            readonly problem?: Record<string, unknown>;
        } & Record<string, unknown>
    >;
    readonly "entry.write": PlurnkActionEntry<
        {
            readonly target: string;
            readonly content: string;
            readonly mode?: "replace" | "append";
        } & Record<string, unknown>,
        {
            readonly entryId: number | null;
            readonly target: string;
            readonly channel: string;
            readonly mimetype: string;
            readonly created: boolean;
            readonly changed: boolean;
            readonly bytes: number;
        } & Record<string, unknown>
    >;
    readonly "entry.find": PlurnkActionEntry<
        {
            readonly path: string;
            readonly pattern?: string;
            readonly limit?: number;
        } & Record<string, unknown>,
        {
            readonly total: number;
            readonly truncated: boolean;
            readonly items: ReadonlyArray<{
                readonly uri: string;
                readonly mimetype: string | null;
                readonly weight: number;
                readonly lines?: number;
                readonly aside?: string;
                readonly matchCount?: number;
                readonly channels: readonly string[];
            } & Record<string, unknown>>;
        } & Record<string, unknown>
    >;
    readonly "stream.append": PlurnkActionEntry<
        {
            readonly target: string;
            readonly content: string;
            readonly mimetype?: string;
            readonly mode?: "append" | "replace";
        } & Record<string, unknown>,
        {
            readonly entryId: number;
            readonly target: string;
            readonly channel: string;
            readonly mimetype: string;
            readonly state: "passive" | "closed";
            readonly firstLine: number;
            readonly lines: number;
            readonly retainedBytes: number;
            readonly created: boolean;
        } & Record<string, unknown>
    >;
    readonly "stream.close": PlurnkActionEntry<
        {
            readonly target: string;
        } & Record<string, unknown>,
        {
            readonly entryId: number;
            readonly target: string;
            readonly channel: string;
            readonly mimetype: string;
            readonly state: "passive" | "closed";
            readonly firstLine: number;
            readonly lines: number;
            readonly retainedBytes: number;
            readonly created: boolean;
        } & Record<string, unknown>
    >;
    readonly "session.reference.bind": PlurnkActionEntry<
        {
            readonly namespace?: string;
            readonly reference: string;
        } & Record<string, unknown>,
        {
            readonly namespace: string;
            readonly reference: string;
            readonly workspaceId: number;
            readonly workspaceName: string;
            readonly sessionId: number;
            readonly sessionName: string;
            readonly canonicalSessionId: string;
        } & Record<string, unknown>
    >;
    readonly "session.reference.read": PlurnkActionEntry<
        {
            readonly namespace?: string;
            readonly reference: string;
        } & Record<string, unknown>,
        (
            | {
                  readonly namespace: string;
                  readonly reference: string;
                  readonly workspaceId: number;
                  readonly workspaceName: string;
                  readonly sessionId: number;
                  readonly sessionName: string;
                  readonly canonicalSessionId: string;
              }
            | null
        )
    >;
    readonly "session.reference.ensure": PlurnkActionEntry<
        {
            readonly namespace?: string;
            readonly reference: string;
        } & Record<string, unknown>,
        {
            readonly namespace: string;
            readonly reference: string;
            readonly workspaceId: number;
            readonly workspaceName: string;
            readonly sessionId: number;
            readonly sessionName: string;
            readonly canonicalSessionId: string;
        } & Record<string, unknown>
    >;
    readonly "session.reference.unbind": PlurnkActionEntry<
        {
            readonly namespace?: string;
            readonly reference: string;
        } & Record<string, unknown>,
        {
            readonly namespace: string;
            readonly reference: string;
            readonly unbound: boolean;
        } & Record<string, unknown>
    >;
    readonly "op.exec": PlurnkActionEntry<
        { readonly text: string } & Record<string, unknown>,
        {
            readonly results: ReadonlyArray<{
                readonly status?: number;
                readonly content?: string;
                readonly message?: string;
                readonly problem?: { readonly detail?: string } & Record<string, unknown>;
            } & Record<string, unknown>>;
        } & Record<string, unknown>
    >;
    readonly "workspace.skills.list": PlurnkActionEntry<PlurnkFamilyListQuery, PlurnkFamilyListResult>;
    readonly "workspace.skills.discover": PlurnkActionEntry<
        { readonly source?: string; readonly query?: string; readonly cursor?: string; readonly limit?: number } & Record<string, unknown>,
        PlurnkFamilyDiscoverResult
    >;
    readonly "workspace.skills.add": PlurnkActionEntry<
        { readonly alias: string; readonly source?: string; readonly ref?: string } & Record<string, unknown>,
        Record<string, unknown>
    >;
    readonly "workspace.skills.replace": PlurnkActionEntry<
        { readonly alias: string; readonly source?: string; readonly ref?: string } & Record<string, unknown>,
        Record<string, unknown>
    >;
    readonly "workspace.skills.enable": PlurnkActionEntry<
        { readonly alias: string } & Record<string, unknown>,
        Record<string, unknown>
    >;
    readonly "workspace.skills.disable": PlurnkActionEntry<
        { readonly alias: string } & Record<string, unknown>,
        Record<string, unknown>
    >;
    readonly "workspace.skills.remove": PlurnkActionEntry<
        { readonly alias: string } & Record<string, unknown>,
        Record<string, unknown>
    >;
    readonly "workspace.personas.list": PlurnkActionEntry<PlurnkFamilyListQuery, PlurnkFamilyListResult>;
    readonly "workspace.personas.discover": PlurnkActionEntry<
        { readonly query?: string; readonly source?: string; readonly cursor?: string; readonly limit?: number } & Record<string, unknown>,
        PlurnkFamilyDiscoverResult
    >;
    readonly "workspace.personas.add": PlurnkActionEntry<
        {
            readonly alias: string;
            readonly source?: string;
            readonly description?: string;
            readonly body?: string;
            readonly model?: string;
            readonly effort?: string;
        } & Record<string, unknown>,
        Record<string, unknown>
    >;
    readonly "workspace.personas.replace": PlurnkActionEntry<
        {
            readonly alias: string;
            readonly source?: string;
            readonly description?: string;
            readonly body?: string;
            readonly model?: string;
            readonly effort?: string;
        } & Record<string, unknown>,
        Record<string, unknown>
    >;
    readonly "workspace.personas.enable": PlurnkActionEntry<
        { readonly alias: string } & Record<string, unknown>,
        Record<string, unknown>
    >;
    readonly "workspace.personas.disable": PlurnkActionEntry<
        { readonly alias: string } & Record<string, unknown>,
        Record<string, unknown>
    >;
    readonly "workspace.personas.remove": PlurnkActionEntry<
        { readonly alias: string } & Record<string, unknown>,
        Record<string, unknown>
    >;
    readonly "workspace.members.list": PlurnkActionEntry<PlurnkFamilyListQuery, PlurnkFamilyListResult>;
    readonly "workspace.members.discover": PlurnkActionEntry<
        { readonly query?: string; readonly cursor?: string; readonly limit?: number } & Record<string, unknown>,
        PlurnkFamilyDiscoverResult
    >;
    readonly "workspace.members.add": PlurnkActionEntry<
        { readonly files: readonly string[] } & Record<string, unknown>,
        Record<string, unknown>
    >;
    readonly "workspace.members.enable": PlurnkActionEntry<
        { readonly file: string } & Record<string, unknown>,
        Record<string, unknown>
    >;
    readonly "workspace.members.disable": PlurnkActionEntry<
        { readonly file: string } & Record<string, unknown>,
        Record<string, unknown>
    >;
    readonly "workspace.members.remove": PlurnkActionEntry<
        { readonly file: string } & Record<string, unknown>,
        Record<string, unknown>
    >;
    readonly "workspace.env.list": PlurnkActionEntry<PlurnkFamilyListQuery, PlurnkFamilyListResult>;
    readonly "workspace.env.discover": PlurnkActionEntry<
        { readonly query?: string; readonly source?: string; readonly cursor?: string; readonly limit?: number } & Record<string, unknown>,
        PlurnkFamilyDiscoverResult
    >;
    readonly "workspace.env.add": PlurnkActionEntry<
        { readonly alias: string; readonly value: string } & Record<string, unknown>,
        Record<string, unknown>
    >;
    readonly "workspace.env.replace": PlurnkActionEntry<
        { readonly alias: string; readonly value: string } & Record<string, unknown>,
        Record<string, unknown>
    >;
    readonly "workspace.env.enable": PlurnkActionEntry<
        { readonly alias: string } & Record<string, unknown>,
        Record<string, unknown>
    >;
    readonly "workspace.env.disable": PlurnkActionEntry<
        { readonly alias: string } & Record<string, unknown>,
        Record<string, unknown>
    >;
    readonly "workspace.env.remove": PlurnkActionEntry<
        { readonly alias: string } & Record<string, unknown>,
        Record<string, unknown>
    >;
    readonly "session.env.list": PlurnkActionEntry<PlurnkFamilyListQuery, PlurnkFamilyListResult>;
    readonly "session.env.discover": PlurnkActionEntry<
        { readonly query?: string; readonly source?: string; readonly cursor?: string; readonly limit?: number } & Record<string, unknown>,
        PlurnkFamilyDiscoverResult
    >;
    readonly "session.env.add": PlurnkActionEntry<
        { readonly alias: string; readonly value: string } & Record<string, unknown>,
        Record<string, unknown>
    >;
    readonly "session.env.replace": PlurnkActionEntry<
        { readonly alias: string; readonly value: string } & Record<string, unknown>,
        Record<string, unknown>
    >;
    readonly "session.env.enable": PlurnkActionEntry<
        { readonly alias: string } & Record<string, unknown>,
        Record<string, unknown>
    >;
    readonly "session.env.disable": PlurnkActionEntry<
        { readonly alias: string } & Record<string, unknown>,
        Record<string, unknown>
    >;
    readonly "session.env.remove": PlurnkActionEntry<
        { readonly alias: string } & Record<string, unknown>,
        Record<string, unknown>
    >;
    readonly "workspace.mcp.list": PlurnkActionEntry<PlurnkFamilyListQuery, PlurnkFamilyListResult>;
    readonly "workspace.mcp.discover": PlurnkActionEntry<
        { readonly query?: string; readonly cursor?: string; readonly limit?: number } & Record<string, unknown>,
        PlurnkFamilyDiscoverResult
    >;
    readonly "workspace.mcp.add": PlurnkActionEntry<
        (
            | { readonly alias: string; readonly type: "streamable-http"; readonly url: string }
            | {
                  readonly alias: string;
                  readonly type: "stdio";
                  readonly command: string;
                  readonly args?: readonly string[];
              }
        ) &
            Record<string, unknown>,
        Record<string, unknown>
    >;
    readonly "workspace.mcp.replace": PlurnkActionEntry<
        (
            | { readonly alias: string; readonly type: "streamable-http"; readonly url: string }
            | {
                  readonly alias: string;
                  readonly type: "stdio";
                  readonly command: string;
                  readonly args?: readonly string[];
              }
        ) &
            Record<string, unknown>,
        Record<string, unknown>
    >;
    readonly "workspace.mcp.enable": PlurnkActionEntry<
        { readonly alias: string } & Record<string, unknown>,
        Record<string, unknown>
    >;
    readonly "workspace.mcp.disable": PlurnkActionEntry<
        { readonly alias: string } & Record<string, unknown>,
        Record<string, unknown>
    >;
    readonly "workspace.mcp.remove": PlurnkActionEntry<
        { readonly alias: string } & Record<string, unknown>,
        Record<string, unknown>
    >;
    readonly "workspace.schedule.list": PlurnkActionEntry<PlurnkFamilyListQuery, PlurnkFamilyListResult>;
    readonly "workspace.schedule.discover": PlurnkActionEntry<
        { readonly rule?: string; readonly cursor?: string; readonly limit?: number } & Record<string, unknown>,
        PlurnkFamilyDiscoverResult
    >;
    readonly "workspace.schedule.add": PlurnkActionEntry<
        ScheduleActionInput & Record<string, unknown>,
        Record<string, unknown>
    >;
    readonly "workspace.schedule.replace": PlurnkActionEntry<
        ScheduleActionInput & Record<string, unknown>,
        Record<string, unknown>
    >;
    readonly "workspace.schedule.enable": PlurnkActionEntry<
        { readonly alias: string } & Record<string, unknown>,
        Record<string, unknown>
    >;
    readonly "workspace.schedule.disable": PlurnkActionEntry<
        { readonly alias: string } & Record<string, unknown>,
        Record<string, unknown>
    >;
    readonly "workspace.schedule.remove": PlurnkActionEntry<
        { readonly alias: string } & Record<string, unknown>,
        Record<string, unknown>
    >;
    readonly "workspace.schedule.run": PlurnkActionEntry<
        { readonly alias: string } & Record<string, unknown>,
        ScheduleRunResult & Record<string, unknown>
    >;
    readonly "workspace.schedule.status": PlurnkActionEntry<
        { readonly alias: string; readonly status: "open" | "done" | "fail" } & Record<string, unknown>,
        ScheduleRunResult & Record<string, unknown>
    >;
    readonly "workspace.mcp.oauth.begin": PlurnkActionEntry<
        { readonly alias: string; readonly redirectUrl?: string } & Record<string, unknown>,
        { readonly authorization?: { readonly url: string } } & Record<string, unknown>
    >;
    readonly "workspace.mcp.oauth.complete": PlurnkActionEntry<
        { readonly alias: string; readonly callbackUrl: string } & Record<string, unknown>,
        Record<string, unknown>
    >;
    readonly "workspace.mcp.secrets.list": PlurnkActionEntry<
        { readonly alias?: string } & Record<string, unknown>,
        {
            readonly keys?: readonly string[];
            readonly inheritedKeys?: readonly string[];
            readonly byServer: Readonly<Record<string, { readonly keys: readonly string[]; readonly inheritedKeys: readonly string[] }>>;
        } & Record<string, unknown>
    >;
    readonly "workspace.mcp.secrets.set": PlurnkActionEntry<
        { readonly alias: string; readonly secrets: Readonly<Record<string, string>> } & Record<string, unknown>,
        { readonly alias: string; readonly keys: readonly string[] } & Record<string, unknown>
    >;
    readonly "workspace.mcp.secrets.unset": PlurnkActionEntry<
        { readonly alias: string; readonly keys?: readonly string[] } & Record<string, unknown>,
        { readonly alias: string; readonly keys: readonly string[] } & Record<string, unknown>
    >;
    readonly "workspace.mcp.complete": PlurnkActionEntry<Record<string, unknown>, Record<string, unknown>>;
    readonly "workspace.mcp.skills": PlurnkActionEntry<Record<string, unknown>, Record<string, unknown>>;
    readonly "service.skills.list": PlurnkActionEntry<PlurnkFamilyListQuery, PlurnkFamilyListResult>;
    readonly "service.skills.discover": PlurnkActionEntry<
        { readonly source: string; readonly query?: string; readonly cursor?: string; readonly limit?: number } & Record<string, unknown>,
        PlurnkFamilyDiscoverResult
    >;
    readonly "service.skills.add": PlurnkActionEntry<Record<string, unknown>, Record<string, unknown>>;
    readonly "service.skills.replace": PlurnkActionEntry<Record<string, unknown>, Record<string, unknown>>;
    readonly "service.skills.enable": PlurnkActionEntry<{ readonly alias: string } & Record<string, unknown>, Record<string, unknown>>;
    readonly "service.skills.disable": PlurnkActionEntry<{ readonly alias: string } & Record<string, unknown>, Record<string, unknown>>;
    readonly "service.skills.remove": PlurnkActionEntry<{ readonly alias: string } & Record<string, unknown>, Record<string, unknown>>;
    readonly "service.personas.list": PlurnkActionEntry<PlurnkFamilyListQuery, PlurnkFamilyListResult>;
    readonly "service.personas.discover": PlurnkActionEntry<
        { readonly query?: string; readonly source?: string; readonly cursor?: string; readonly limit?: number } & Record<string, unknown>,
        PlurnkFamilyDiscoverResult
    >;
    readonly "service.personas.add": PlurnkActionEntry<Record<string, unknown>, Record<string, unknown>>;
    readonly "service.personas.replace": PlurnkActionEntry<Record<string, unknown>, Record<string, unknown>>;
    readonly "service.personas.enable": PlurnkActionEntry<{ readonly alias: string } & Record<string, unknown>, Record<string, unknown>>;
    readonly "service.personas.disable": PlurnkActionEntry<{ readonly alias: string } & Record<string, unknown>, Record<string, unknown>>;
    readonly "service.personas.remove": PlurnkActionEntry<{ readonly alias: string } & Record<string, unknown>, Record<string, unknown>>;
    readonly "service.env.list": PlurnkActionEntry<PlurnkFamilyListQuery, PlurnkFamilyListResult>;
    readonly "service.env.discover": PlurnkActionEntry<
        { readonly query?: string; readonly source?: string; readonly cursor?: string; readonly limit?: number } & Record<string, unknown>,
        PlurnkFamilyDiscoverResult
    >;
    readonly "service.env.add": PlurnkActionEntry<{ readonly alias: string; readonly value: string } & Record<string, unknown>, Record<string, unknown>>;
    readonly "service.env.replace": PlurnkActionEntry<{ readonly alias: string; readonly value: string } & Record<string, unknown>, Record<string, unknown>>;
    readonly "service.env.enable": PlurnkActionEntry<{ readonly alias: string } & Record<string, unknown>, Record<string, unknown>>;
    readonly "service.env.disable": PlurnkActionEntry<{ readonly alias: string } & Record<string, unknown>, Record<string, unknown>>;
    readonly "service.env.remove": PlurnkActionEntry<{ readonly alias: string } & Record<string, unknown>, Record<string, unknown>>;
    readonly "service.mcp.list": PlurnkActionEntry<PlurnkFamilyListQuery, PlurnkFamilyListResult>;
    readonly "service.mcp.discover": PlurnkActionEntry<
        { readonly query?: string; readonly cursor?: string; readonly limit?: number } & Record<string, unknown>,
        PlurnkFamilyDiscoverResult
    >;
    readonly "service.mcp.add": PlurnkActionEntry<Record<string, unknown>, Record<string, unknown>>;
    readonly "service.mcp.replace": PlurnkActionEntry<Record<string, unknown>, Record<string, unknown>>;
    readonly "service.mcp.enable": PlurnkActionEntry<{ readonly alias: string } & Record<string, unknown>, Record<string, unknown>>;
    readonly "service.mcp.disable": PlurnkActionEntry<{ readonly alias: string } & Record<string, unknown>, Record<string, unknown>>;
    readonly "service.mcp.remove": PlurnkActionEntry<{ readonly alias: string } & Record<string, unknown>, Record<string, unknown>>;
    readonly "service.mcp.oauth.begin": PlurnkActionEntry<
        { readonly alias: string; readonly redirectUrl?: string } & Record<string, unknown>,
        { readonly authorization?: { readonly url: string } } & Record<string, unknown>
    >;
    readonly "service.mcp.oauth.complete": PlurnkActionEntry<
        { readonly alias: string; readonly callbackUrl: string } & Record<string, unknown>,
        Record<string, unknown>
    >;
    readonly "service.mcp.secrets.list": PlurnkActionEntry<
        { readonly alias?: string } & Record<string, unknown>,
        {
            readonly keys?: readonly string[];
            readonly byServer: Readonly<Record<string, readonly string[]>>;
        } & Record<string, unknown>
    >;
    readonly "service.mcp.secrets.set": PlurnkActionEntry<
        { readonly alias: string; readonly secrets: Readonly<Record<string, string>> } & Record<string, unknown>,
        { readonly alias: string; readonly keys: readonly string[] } & Record<string, unknown>
    >;
    readonly "service.mcp.secrets.unset": PlurnkActionEntry<
        { readonly alias: string; readonly keys?: readonly string[] } & Record<string, unknown>,
        { readonly alias: string; readonly keys: readonly string[] } & Record<string, unknown>
    >;
}

export type PlurnkActionKind = keyof PlurnkActionMap;

export const ACP_ACTION_KINDS = [
    "ping",
    "discover",
    "models.list",
    "models.providers",
    "service.update",
    "service.quiescence",
    "service.storage.status",
    "service.storage.reclaim",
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
    "workspace.files.untrack",
    "session.rollback",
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
