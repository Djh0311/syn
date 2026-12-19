export type ChannelKind =
  | "desktop"
  | "local"
  | "remote"
  | "mcp"
  | "cli"
  | "schedule"
  | "bot"
  | "system";

export interface ChannelScope {
  readonly channel: ChannelKind;
  readonly machineId?: string;
  readonly threadId?: string;
  readonly projectId?: string;
  readonly requestId?: string;
  readonly correlationId?: string;
}

export interface CapabilityActionEnvelope<TPayload = unknown> {
  readonly actionId: string;
  readonly domain: string;
  readonly operation: string;
  readonly scope: ChannelScope;
  readonly idempotencyKey?: string;
  readonly expectedRevision?: string | number;
  readonly createdAt: string;
  readonly payload: TPayload;
}

export interface ReadModelSnapshot<TData = unknown> {
  readonly domain: string;
  readonly machineId: string;
  readonly revision: string | number;
  readonly generatedAt: string;
  readonly stale: boolean;
  readonly data: TData;
}

export type UiSlotKind =
  | "sidebar-section"
  | "workbench-tab"
  | "chat-panel"
  | "context-action";

export interface UiSlotManifestEntry {
  readonly slotId: string;
  readonly kind: UiSlotKind;
  readonly domain: string;
  readonly title: string;
  readonly order?: number;
  readonly iconName?: string;
  readonly requiresOnlineNode?: boolean;
}

export interface UiSlotManifest {
  readonly schemaVersion: 1;
  readonly slots: readonly UiSlotManifestEntry[];
}

export type GatewayFailoverRole = "primary" | "secondary" | "standalone";

export interface GatewayFailoverConfig {
  readonly primaryUrl?: string;
  readonly localFallbackUrl?: string;
  readonly role: GatewayFailoverRole;
  readonly fallbackTimeoutMs: number;
  readonly syncBackupEnabled?: boolean;
}

export type TombstoneMap = Record<string, string[]>;

export interface GatewayStoragePaths {
  readonly configHome: string;
  readonly lennyHome: string;
  readonly dataDir?: string;
  readonly stateDir?: string;
  readonly providersFile: string;
  readonly loginsFile: string;
  readonly quotasFile: string;
  readonly agyQuotasFile: string;
  readonly routerStateRel: string;
  readonly routerStateFile: string;
  readonly routerEventsRel: string;
  readonly routerEventsFile: string;
  readonly agyHomesDir: string;
  readonly codexDir: string;
  readonly codexHomesDir: string;
  readonly codexRoutesRel: string;
  readonly codexRoutesFile: string;
  readonly selectorOverridesFile?: string;
  readonly vaultFile?: string;
  readonly quotasCacheFile?: string;
}
