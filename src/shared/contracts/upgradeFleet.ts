import { z } from "zod";

export const FleetUpgradeStage = z.enum(["prepare", "authorize", "backend", "desktop", "verify"]);
export type FleetUpgradeStage = z.infer<typeof FleetUpgradeStage>;

export const FleetUpgradeStatus = z.enum([
  "pending",
  "queued_wait_idle",
  "running",
  "succeeded",
  "rolled_back",
  "failed",
]);
export type FleetUpgradeStatus = z.infer<typeof FleetUpgradeStatus>;

export const FleetUpgradeTargetPlatform = z.enum(["wsl", "win32", "darwin", "linux"]);
export type FleetUpgradeTargetPlatform = z.infer<typeof FleetUpgradeTargetPlatform>;

export const FleetUpgradeStrategy = z.enum([
  "wsl-systemd-detached",
  "win-delta-handoff",
  "win-full-installer",
  "mac-app-atomic",
]);
export type FleetUpgradeStrategy = z.infer<typeof FleetUpgradeStrategy>;

export const FLEET_UPGRADE_STAGE_ORDER: readonly FleetUpgradeStage[] = [
  "prepare",
  "authorize",
  "backend",
  "desktop",
  "verify",
];

export const FLEET_UPGRADE_STAGE_LABELS: Readonly<Record<FleetUpgradeStage, string>> = {
  prepare: "构建与预检",
  authorize: "428 落槌确认",
  backend: "后端平滑切换",
  desktop: "桌面端换包重连",
  verify: "双机体检回执",
};

export const FleetUpgradeStageRecord = z.object({
  stage: FleetUpgradeStage,
  label: z.string().optional(),
  status: FleetUpgradeStatus,
  startedAt: z.string().optional(),
  completedAt: z.string().optional(),
  detail: z.string().optional(),
});
export type FleetUpgradeStageRecord = z.infer<typeof FleetUpgradeStageRecord>;

export const FleetUpgradeTargetPlan = z.object({
  nodeId: z.string().min(1),
  label: z.string().min(1),
  platform: FleetUpgradeTargetPlatform,
  strategy: FleetUpgradeStrategy,
  currentVersion: z.string().nullable(),
  targetVersion: z.string().min(1),
  online: z.boolean().optional(),
  isLocal: z.boolean().optional(),
  ready: z.boolean(),
  detail: z.string().optional(),
  reason: z.string().optional(),
});
export type FleetUpgradeTargetPlan = z.infer<typeof FleetUpgradeTargetPlan>;

export const FleetUpgradeTargetStatus = z.object({
  nodeId: z.string().min(1),
  label: z.string().min(1),
  platform: FleetUpgradeTargetPlatform,
  strategy: FleetUpgradeStrategy.optional(),
  status: FleetUpgradeStatus,
  previousVersion: z.string().nullable(),
  activeVersion: z.string().nullable(),
  rolledBack: z.boolean(),
  detail: z.string().optional(),
  doctorHealthy: z.boolean().optional(),
  doctorSummary: z.string().optional(),
});
export type FleetUpgradeTargetStatus = z.infer<typeof FleetUpgradeTargetStatus>;

export const FleetUpgradePlanRequest = z.object({
  targetVersion: z.string().min(1).optional(),
  targetNodes: z.array(z.string().min(1)).optional(),
  includeMigrations: z.boolean().optional(),
  winDeltaPackageDir: z.string().min(1).optional(),
  macAppSourcePath: z.string().min(1).optional(),
  wslCandidateDir: z.string().min(1).optional(),
});
export type FleetUpgradePlanRequest = z.infer<typeof FleetUpgradePlanRequest>;

export const FleetDesktopHandoff = z.object({
  required: z.boolean(),
  receiptRequired: z.boolean().optional(),
  platform: FleetUpgradeTargetPlatform,
  strategy: FleetUpgradeStrategy,
  packageDir: z.string().optional(),
  installDir: z.string().optional(),
  relaunchAfter: z.boolean().optional(),
  targetVersion: z.string().min(1),
  nodeId: z.string().optional(),
  reason: z.string().optional(),
});
export type FleetDesktopHandoff = z.infer<typeof FleetDesktopHandoff>;

export const FleetUpgradePlan = z.object({
  checksActiveWork: z.boolean().optional(),
  planId: z.string().min(1),
  planDigest: z.string().regex(/^[a-f0-9]{64}$/),
  createdAt: z.string().min(1),
  currentVersion: z.string().min(1),
  targetVersion: z.string().min(1),
  requiresGavel: z.literal(true),
  gavelCategory: z.literal("architecture_or_service_switch"),
  gavelSummary: z.string().min(1),
  targets: z.array(FleetUpgradeTargetPlan),
  warnings: z.array(z.string()),
  desktopHandoff: FleetDesktopHandoff.optional(),
});
export type FleetUpgradePlan = z.infer<typeof FleetUpgradePlan>;

export const FleetUpgradeJob = z.object({
  desktopReceiptHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  desktopClaimReadyAt: z.string().optional(),
  jobId: z.string().min(1),
  planDigest: z.string().regex(/^[a-f0-9]{64}$/),
  targetVersion: z.string().min(1),
  previousVersion: z.string().min(1),
  status: FleetUpgradeStatus,
  currentStage: FleetUpgradeStage,
  startedAt: z.string().min(1),
  updatedAt: z.string().min(1),
  completedAt: z.string().optional(),
  stages: z.array(FleetUpgradeStageRecord),
  targets: z.array(FleetUpgradeTargetStatus),
  error: z.string().optional(),
});
export type FleetUpgradeJob = z.infer<typeof FleetUpgradeJob>;

export const FleetUpgradeStatusRequest = z.object({
  jobId: z.string().min(1).optional(),
});
export type FleetUpgradeStatusRequest = z.infer<typeof FleetUpgradeStatusRequest>;

export const FleetUpgradeStatusResponse = z.object({
  activeJob: FleetUpgradeJob.nullable(),
  history: z.array(FleetUpgradeJob),
});
export type FleetUpgradeStatusResponse = z.infer<typeof FleetUpgradeStatusResponse>;

export const FleetUpgradeDesktopReceipt = z.object({
  jobId: z.string().min(1),
  receiptId: z.uuid(),
  event: z.enum(["claim", "installed", "failed"]),
});
export type FleetUpgradeDesktopReceipt = z.infer<typeof FleetUpgradeDesktopReceipt>;

export const FleetUpgradeExecuteRequest = z.object({
  desktopReceiptId: z.uuid().optional(),
  handoffId: z.uuid().optional(),
  targetVersion: z.string().min(1),
  planDigest: z.string().regex(/^[a-f0-9]{64}$/),
  targetNodes: z.array(z.string().min(1)).optional(),
  includeMigrations: z.boolean().optional(),
  winDeltaPackageDir: z.string().min(1).optional(),
  macAppSourcePath: z.string().min(1).optional(),
  wslCandidateDir: z.string().min(1).optional(),
  waitIdleTimeoutMs: z.number().int().positive().optional(),
  dryRun: z.boolean().optional(),
});
export type FleetUpgradeExecuteRequest = z.infer<typeof FleetUpgradeExecuteRequest>;

export const FleetUpgradeExecuteResult = z.object({
  ok: z.boolean(),
  job: FleetUpgradeJob,
  desktopHandoff: FleetDesktopHandoff.optional(),
});
export type FleetUpgradeExecuteResult = z.infer<typeof FleetUpgradeExecuteResult>;

export interface FleetPlanDigestInput {
  targetVersion: string;
  targets: ReadonlyArray<{
    nodeId: string;
    platform: FleetUpgradeTargetPlatform;
    strategy: FleetUpgradeStrategy;
    targetVersion?: string;
  }>;
}

const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

function rotr(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

function sha256HexUtf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  const h = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (hh + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      hh = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    const next = [a, b, c, d, e, f, g, hh];
    for (let i = 0; i < 8; i++) h[i] = (h[i] + next[i]) >>> 0;
  }
  return h.map((v) => v.toString(16).padStart(8, "0")).join("");
}

export function computeFleetPlanDigest(input: FleetPlanDigestInput): string {
  const canonical = {
    targetVersion: input.targetVersion,
    targets: [...input.targets]
      .map((t) => ({
        nodeId: t.nodeId,
        platform: t.platform,
        strategy: t.strategy,
        targetVersion: t.targetVersion ?? input.targetVersion,
      }))
      .sort((a, b) => a.nodeId.localeCompare(b.nodeId)),
  };
  return sha256HexUtf8(JSON.stringify(canonical));
}

export function createInitialFleetStages(): FleetUpgradeStageRecord[] {
  return FLEET_UPGRADE_STAGE_ORDER.map((stage) => ({
    stage,
    label: FLEET_UPGRADE_STAGE_LABELS[stage],
    status: "pending",
  }));
}
