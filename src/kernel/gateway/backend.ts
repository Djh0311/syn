import type { z } from "zod";
import type { AuditRecord } from "../auditStore";
import type {
  AcpModelDescriptor,
  GatewayAccountAction,
  GatewayAccountOrderRequest,
  GatewayAccountsResponse,
  GatewayChangeResponse,
  GatewayCliDiscoveryResponse,
  GatewayLiveFeed,
  GatewayLoginCompleteRequest,
  GatewayLoginSession,
  GatewayMcpConnection,
  GatewayMcpImportRequest,
  GatewayMcpImportResponse,
  GatewayMcpOAuthCompleteRequest,
  GatewayMcpOAuthCompleteResponse,
  GatewayMcpOAuthStartRequest,
  GatewayMcpOAuthStartResponse,
  GatewayMcpOAuthStatusResponse,
  GatewayMcpProbeAllRequest,
  GatewayMcpProbeAllResponse,
  GatewayMcpUpdateRequest,
  GatewayNativeAccount,
  GatewayPluginsStatusResponse,
  GatewayPluginUsageCollectResponse,
  GatewayQuotasPayload,
  GatewayRoutingPayload,
  GatewayRoutingStrategyRequest,
  GatewayUpdateModelsRequest,
  MagpieStatus,
  ReportLennyCooldownRequest,
} from "../../shared/protocol";

export interface BackendStatus {
  running: boolean;
  port: number;
  detail?: string;
  mcpPort?: number;
  mcpRunning?: boolean;
  magpie?: MagpieStatus;
  storageId?: string;
  selectorMode?: string;
  vault?: z.infer<typeof import("../../shared/protocol").GatewayVaultStatus>;
}

export interface AccountAuditContext {
  expected?: { value?: unknown; revision?: string };
  restoreOrder?: string[] | null;
  capture?: (spec: NonNullable<AuditRecord["undoSpec"]>) => void;
}

export interface AccountAdmin {
  listAccounts(): Promise<z.infer<typeof GatewayAccountsResponse>>;
  accountAction(
    action: GatewayAccountAction,
    input: unknown,
    gavelTicketId?: string,
    audit?: AccountAuditContext,
  ): Promise<
    | z.infer<typeof GatewayLoginSession>
    | z.infer<typeof GatewayChangeResponse>
    | z.infer<typeof GatewayNativeAccount>
    | { ok: true }
    | { pluginUsage: GatewayPluginUsageCollectResponse }
  >;
  loginStatus(id: string, cancel?: boolean): z.infer<typeof GatewayLoginSession> | Promise<z.infer<typeof GatewayLoginSession>>;
  completeLogin?(id: string, input: GatewayLoginCompleteRequest): Promise<z.infer<typeof GatewayLoginSession>>;
  getLiveFeed(): z.infer<typeof GatewayLiveFeed> | Promise<z.infer<typeof GatewayLiveFeed>>;
  discoverAccounts?(): Promise<GatewayCliDiscoveryResponse>;
}

export interface GatewayControls {
  startMcpOAuth(serviceId: string, body?: GatewayMcpOAuthStartRequest): Promise<GatewayMcpOAuthStartResponse>;
  completeMcpOAuth(body: GatewayMcpOAuthCompleteRequest): Promise<GatewayMcpOAuthCompleteResponse>;
  getMcpOAuthStatus(serviceId: string): Promise<GatewayMcpOAuthStatusResponse>;
  logoutMcpService(serviceId: string): Promise<GatewayMcpOAuthStatusResponse>;
  importMcpAuth(req: GatewayMcpImportRequest): Promise<GatewayMcpImportResponse>;
  probeAllMcpServices(req: GatewayMcpProbeAllRequest): Promise<GatewayMcpProbeAllResponse>;
  probeMcpService(serviceId: string): Promise<GatewayMcpConnection>;
  reconnectMcpService(serviceId: string): Promise<GatewayMcpConnection>;
  updateMcpService(serviceId: string, patch: GatewayMcpUpdateRequest): Promise<GatewayMcpConnection>;
  alignGatewayMcpRemote?(serviceId: string): Promise<GatewayMcpConnection>;
  reloadMcpState?(): Promise<unknown>;
  getPluginStatuses(): Promise<GatewayPluginsStatusResponse>;
  collectPluginUsage(sources?: string[], accountId?: string): Promise<GatewayPluginUsageCollectResponse>;
  getMcpHubUrl(): string | null;
}

export interface GatewayBackend extends Partial<GatewayControls> {
  readonly accountAdmin?: AccountAdmin;
  readonly kind: "magpie" | "own" | "hybrid";
  probeStatus(): Promise<BackendStatus>;
  ensureRunning(): Promise<BackendStatus>;
  getEnabledLennyModels(): Promise<AcpModelDescriptor[] | null>;
  getQuotas(): Promise<GatewayQuotasPayload>;
  getLiveQuotasOnly?(): Promise<GatewayQuotasPayload | null>;
  getRouting(): Promise<GatewayRoutingPayload>;
  setRoutingStrategy(req: GatewayRoutingStrategyRequest): Promise<GatewayRoutingPayload>;
  setAccountOrder(req: GatewayAccountOrderRequest): Promise<GatewayRoutingPayload>;
  updateModels(req: GatewayUpdateModelsRequest): Promise<GatewayRoutingPayload>;
  reportLennyCooldown?(req: ReportLennyCooldownRequest): Promise<z.infer<typeof GatewayChangeResponse>>;
  listMcpConnections(): Promise<GatewayMcpConnection[]>;
  dispose(): Promise<void>;
}
