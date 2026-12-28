import { z } from "zod";

/**
 * Pure L0 contract for Layer-3 hot-reloadable CLI adapter modules (v0.3.20 D5 / A1).
 *
 * Strictly 4 narrow functions per provider adapter (`.mjs` under `~/.syn-v2/modules/config/adapters/`),
 * zero PluginHost or Warp coupling, gated by 428 write lock + WSL primary-writer SHA-256 manifest
 * + 4-step live self-check before switching active pointer.
 */

export interface CliAdapterPrepareAuthCtx {
  provider: string;
  homeDir: string;
  accessToken?: string;
  organizationId?: string;
  apiKey?: string;
  authMode?: "oauth" | "api-key";
  baseEnv?: Readonly<Record<string, string | undefined>>;
}

export interface CliAdapterPrepareAuthResult {
  env: Record<string, string>;
  authFingerprintPath?: string;
  homeDir?: string;
  authMode?: "oauth" | "api-key";
}

export interface CliAdapterSpawnCtx {
  provider: string;
  command: string;
  args?: readonly string[];
  env?: Readonly<Record<string, string | undefined>>;
}

export interface CliAdapterSpawnSpec {
  args: string[];
  env?: Record<string, string>;
}

export interface CliAdapterCatalogModel {
  modelId: string;
  name?: string;
  description?: string;
  efforts?: string[];
  defaultEffort?: string;
  supportsImages?: boolean;
  group?: string;
  vendor?: string;
  familyId?: string;
  familyName?: string;
}

export interface CliAdapterParseCatalogResult {
  models: CliAdapterCatalogModel[];
  defaultModelId?: string;
}

export interface CliAdapterProbeCacheCtx {
  entryId: string;
  command: string;
  args?: readonly string[];
  cliVersion?: string;
  adapterSha?: string;
  configRev?: number;
  accountScope?: string;
}

export interface CliAdapterModule {
  readonly provider: string;
  prepareAuth(ctx: CliAdapterPrepareAuthCtx): Promise<CliAdapterPrepareAuthResult> | CliAdapterPrepareAuthResult;
  buildSpawnArgs(ctx: CliAdapterSpawnCtx): CliAdapterSpawnSpec;
  parseCatalogAndEfforts(rawSessionNew: unknown, rawModels: unknown): CliAdapterParseCatalogResult;
  probeCacheKeyParts(ctx: CliAdapterProbeCacheCtx): readonly string[];
}

export const CliAdapterVersionRefSchema = z.object({
  file: z.string().trim().min(1).max(200),
  sha256: z.string().regex(/^[0-9a-f]{64}$/i),
  updatedAt: z.string().min(1),
  updatedByMachineId: z.string().trim().min(1).max(128).optional(),
  verifiedAt: z.string().min(1).optional(),
  note: z.string().max(400).optional(),
});
export type CliAdapterVersionRef = z.infer<typeof CliAdapterVersionRefSchema>;

export const CliAdapterManifestProviderSchema = z.object({
  active: CliAdapterVersionRefSchema.optional(),
  lastGood: CliAdapterVersionRefSchema.optional(),
});
export type CliAdapterManifestProvider = z.infer<typeof CliAdapterManifestProviderSchema>;

export const CliAdapterManifestSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  primaryWriterMachineId: z.string().trim().min(1).max(128).optional(),
  updatedAt: z.string().min(1),
  providers: z.record(z.string(), CliAdapterManifestProviderSchema).default({}),
});
export type CliAdapterManifest = z.infer<typeof CliAdapterManifestSchema>;

export const CliAdapterVerifyStepSchema = z.object({
  step: z.enum(["auth_session", "model_list", "heterogeneous_efforts", "live_turn"]),
  ok: z.boolean(),
  detail: z.string(),
  durationMs: z.number().int().nonnegative().optional(),
});
export type CliAdapterVerifyStep = z.infer<typeof CliAdapterVerifyStepSchema>;

export const CliAdapterVerifyResultSchema = z.object({
  provider: z.string().min(1),
  ok: z.boolean(),
  switched: z.boolean(),
  adapterFile: z.string().optional(),
  adapterSha256: z.string().optional(),
  cliVersion: z.string().optional(),
  modelCount: z.number().int().nonnegative().default(0),
  sampledEfforts: z
    .array(
      z.object({
        modelId: z.string(),
        efforts: z.array(z.string()),
        defaultEffort: z.string().optional(),
      }),
    )
    .default([]),
  steps: z.array(CliAdapterVerifyStepSchema),
  reason: z.string().optional(),
  checkedAt: z.string().min(1),
});
export type CliAdapterVerifyResult = z.infer<typeof CliAdapterVerifyResultSchema>;
