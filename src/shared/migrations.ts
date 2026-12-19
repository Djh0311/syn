import { z } from "zod";

export const ALL_MIGRATION_IDS = [1, 2, 3] as const;
export type MigrationId = (typeof ALL_MIGRATION_IDS)[number];

export const MIGRATION_NAMES = {
  1: "account_strategy",
  2: "agy_native_refresh",
  3: "pi_gateway_cutover",
} as const satisfies Record<MigrationId, string>;
export type MigrationName = (typeof MIGRATION_NAMES)[MigrationId];

export const MigrationIdInput = z.union([
  z.literal(1),
  z.literal(2),
  z.literal(3),
  z.enum(["1", "2", "3", "account_strategy", "agy_native_refresh", "pi_gateway_cutover"]),
]);
export type MigrationIdInput = z.infer<typeof MigrationIdInput>;

export const AlignMigrationsRequest = z.strictObject({
  ids: z.array(MigrationIdInput).min(1).optional(),
});
export type AlignMigrationsRequest = z.infer<typeof AlignMigrationsRequest>;

const MIGRATION_INPUT_TO_ID: Readonly<Record<string, MigrationId>> = {
  "1": 1,
  "2": 2,
  "3": 3,
  account_strategy: 1,
  agy_native_refresh: 2,
  pi_gateway_cutover: 3,
};

export function normalizeMigrationIds(rawIds: readonly MigrationIdInput[]): MigrationId[] {
  const seen = new Set<MigrationId>();
  for (const raw of rawIds) {
    const mapped = typeof raw === "number" ? raw : MIGRATION_INPUT_TO_ID[raw];
    if (!mapped) throw Error(`未知的迁移编号: ${String(raw)}`);
    seen.add(mapped);
  }
  return ALL_MIGRATION_IDS.filter((id) => seen.has(id));
}

export const Detection = z.strictObject({
  state: z.enum(["not-applicable", "pending", "matched", "drifted", "blocked"]),
  reason: z.string().min(1),
});

const digest = z.string().regex(/^[0-9a-f]{64}$/);
export const Receipt = z.strictObject({
  version: z.literal(0),
  migration: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  target: z.string().min(1),
  beforeVersion: z.string().min(1).nullable(),
  beforeSha256: digest.nullable(),
  beforeMode: z.int().min(0).max(0o7777).nullable(),
  backupId: z.string().min(1).nullable(),
  batchId: z.string().min(1).optional(),
  afterSha256: digest.nullable(),
  status: z.enum(["prepared", "applied", "restored"]),
});

export type DetectionResult = z.infer<typeof Detection>;
export type MigrationReceipt = z.infer<typeof Receipt>;
export type MigrationContext = Readonly<{
  home: string;
  lennyRoot: string;
  dataDir: string;
  backupRoot: string;
  platform: string;
}>;

export interface MigrationUpgradeHooks {
  beforeReplace?: () => void;
}

export interface MigrationV0 {
  id: MigrationId;
  detect(ctx: MigrationContext): Promise<DetectionResult>;
  preflight(ctx: MigrationContext): Promise<DetectionResult>;
  prepare(ctx: MigrationContext): Promise<MigrationReceipt[]>;
  upgrade(
    ctx: MigrationContext,
    receipts: readonly MigrationReceipt[],
    hooks?: MigrationUpgradeHooks,
  ): Promise<MigrationReceipt[]>;
  restore(ctx: MigrationContext, receipts: readonly MigrationReceipt[]): Promise<MigrationReceipt[]>;
}

export const MigrationReceiptJournal = z.strictObject({
  schemaVersion: z.literal(1),
  batchId: z.string().min(1),
  requestedIds: z.array(z.union([z.literal(1), z.literal(2), z.literal(3)])),
  phase: z.enum(["in_progress", "completed", "rolled_back", "failed_drift"]),
  startedAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  lennyRoot: z.string().min(1),
  backupRoot: z.string().min(1),
  receipts: z.array(Receipt),
  lastError: z.string().nullable().optional(),
});
export type MigrationReceiptJournal = z.infer<typeof MigrationReceiptJournal>;

export interface MigrationStatusEntry {
  id: MigrationId;
  name: MigrationName;
  state: DetectionResult["state"];
  reason: string;
  rawReason: string;
  isLegacyV024Patch: boolean;
}

export interface PreflightBatchResult {
  ok: boolean;
  items: MigrationStatusEntry[];
  blockedBy: MigrationStatusEntry[];
  interruptedReason: string | null;
}

export interface ApplyMigrationsOptions {
  hooks?: {
    beforePrepare?: (id: MigrationId) => void | Promise<void>;
    afterPrepare?: (id: MigrationId, receipts: readonly MigrationReceipt[]) => void | Promise<void>;
    beforeUpgrade?: (id: MigrationId, receipts: readonly MigrationReceipt[]) => void | Promise<void>;
    beforeReplace?: (id: MigrationId) => void;
    afterUpgrade?: (id: MigrationId, receipts: readonly MigrationReceipt[]) => void | Promise<void>;
  };
}

export interface ApplyMigrationsResult {
  batchId: string;
  requestedIds: MigrationId[];
  appliedIds: MigrationId[];
  skippedIds: MigrationId[];
  receipts: MigrationReceipt[];
  receiptFile: string;
  journal: MigrationReceiptJournal;
}

export interface ReconcileMigrationsResult {
  ok: boolean;
  interrupted: boolean;
  state: "clean" | "restored" | "drifted" | "blocked";
  reason: string;
  restoredIds: MigrationId[];
  driftedTargets: string[];
  receipts: MigrationReceipt[];
  journal: MigrationReceiptJournal | null;
}

export class MigrationPreflightError extends Error {
  readonly code = "MIGRATION_PREFLIGHT_FAILED";
  constructor(
    message: string,
    readonly preflight: PreflightBatchResult,
  ) {
    super(message);
    this.name = "MigrationPreflightError";
  }
}

export class MigrationDriftError extends Error {
  readonly code = "MIGRATION_DRIFT_DETECTED";
  readonly state = "drifted" as const;
  constructor(
    message: string,
    readonly driftedTargets: string[],
    readonly receipts: MigrationReceipt[],
  ) {
    super(message);
    this.name = "MigrationDriftError";
  }
}

export class MigrationBatchError extends Error {
  readonly code: "MIGRATION_BATCH_ROLLED_BACK" | "MIGRATION_ROLLBACK_FAILED";
  constructor(
    message: string,
    options: {
      cause: unknown;
      failedMigrationId: MigrationId;
      failedStage: "prepare" | "upgrade";
      restoredIds: MigrationId[];
      receipts: MigrationReceipt[];
      journal: MigrationReceiptJournal;
      rollbackErrors: string[];
    },
  ) {
    super(message, { cause: options.cause });
    this.name = "MigrationBatchError";
    this.code = options.rollbackErrors.length ? "MIGRATION_ROLLBACK_FAILED" : "MIGRATION_BATCH_ROLLED_BACK";
    this.failedMigrationId = options.failedMigrationId;
    this.failedStage = options.failedStage;
    this.restoredIds = options.restoredIds;
    this.receipts = options.receipts;
    this.journal = options.journal;
    this.rollbackErrors = options.rollbackErrors;
  }
  readonly failedMigrationId: MigrationId;
  readonly failedStage: "prepare" | "upgrade";
  readonly restoredIds: MigrationId[];
  readonly receipts: MigrationReceipt[];
  readonly journal: MigrationReceiptJournal;
  readonly rollbackErrors: string[];
}

export const UPSTREAM_REASONS = new Set(["upstream", "unpatched-upstream"]);
export const LEGACY_V024_REASONS = new Set([
  "overrides-v1",
  "strategy-v1",
  "v0.2.4-lease-patch",
  "v0.2.4-pi-cutover-v2",
]);
