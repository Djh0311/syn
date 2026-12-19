import { z } from "zod";

export const AGENT_UPDATES_HISTORY_MAX_ITEMS = 500;
export const AGENT_UPDATES_HISTORY_MAX_BYTES = 512 * 1024;
export const DEFAULT_CHECK_INTERVAL_MINUTES = 360;
export const LENNY_VENDOR_SAFE_NOTE = "由 Lenny vendor 托管槽位管理，仅查新不执行全局 npm 覆盖";

export const ManagedAgentId = z.enum([
  "agy",
  "codex",
  "codex-acp",
  "devin",
  "opencode",
  "omp",
  "pi",
  "pi-acp",
  "claude",
]);
export type ManagedAgentId = z.infer<typeof ManagedAgentId>;

export const ManagedAgentFamily = z.enum([
  "agy",
  "codex",
  "devin",
  "opencode",
  "omp",
  "pi",
  "claude",
]);
export type ManagedAgentFamily = z.infer<typeof ManagedAgentFamily>;

export const ManagedAgentKind = z.enum(["agent-cli", "acp-adapter"]);
export type ManagedAgentKind = z.infer<typeof ManagedAgentKind>;

export const ManagedAgentUpgradeTrigger = z.enum(["manual", "idle-auto"]);
export type ManagedAgentUpgradeTrigger = z.infer<typeof ManagedAgentUpgradeTrigger>;

export interface ManagedAgentMetadata {
  readonly id: ManagedAgentId;
  readonly family: ManagedAgentFamily;
  readonly familyLabel: string;
  readonly name: string;
  readonly kind: ManagedAgentKind;
  readonly npmPackage?: string;
  readonly wrapperSafeNote?: string;
}

export const MANAGED_AGENT_METADATA: readonly ManagedAgentMetadata[] = [
  {
    id: "agy",
    family: "agy",
    familyLabel: "AGY",
    name: "AGY 本体 (agy-bin)",
    kind: "agent-cli",
    wrapperSafeNote: "仅升级 agy-bin 本体，保留选号包装壳",
  },
  {
    id: "codex",
    family: "codex",
    familyLabel: "Codex",
    name: "Codex CLI (codex)",
    kind: "agent-cli",
    npmPackage: "@openai/codex",
  },
  {
    id: "codex-acp",
    family: "codex",
    familyLabel: "Codex",
    name: "Codex ACP 转接件 (codex-acp)",
    kind: "acp-adapter",
    npmPackage: "@agentclientprotocol/codex-acp",
  },
  {
    id: "devin",
    family: "devin",
    familyLabel: "Devin",
    name: "Devin CLI (自带 ACP)",
    kind: "agent-cli",
    wrapperSafeNote: "仅版本检测与显式 devin update（N-8 合规）",
  },
  {
    id: "opencode",
    family: "opencode",
    familyLabel: "OpenCode",
    name: "OpenCode (自带 ACP)",
    kind: "agent-cli",
  },
  {
    id: "omp",
    family: "omp",
    familyLabel: "OMP",
    name: "Oh My Pi (OMP · 自带 ACP)",
    kind: "agent-cli",
  },
  {
    id: "pi",
    family: "pi",
    familyLabel: "Pi",
    name: "Pi CLI (pi)",
    kind: "agent-cli",
    npmPackage: "@earendil-works/pi-coding-agent",
  },
  {
    id: "pi-acp",
    family: "pi",
    familyLabel: "Pi",
    name: "Pi ACP 转接件 (pi-acp)",
    kind: "acp-adapter",
    npmPackage: "pi-acp",
  },
  {
    id: "claude",
    family: "claude",
    familyLabel: "Claude Code",
    name: "Claude Code (claude)",
    kind: "agent-cli",
    npmPackage: "@anthropic-ai/claude-code",
  },
] as const;

export const AgentUpdateItem = z.object({
  id: ManagedAgentId,
  family: ManagedAgentFamily,
  name: z.string().min(1),
  kind: ManagedAgentKind,
  installed: z.boolean(),
  binaryPath: z.string().optional(),
  currentVersion: z.string().nullable(),
  latestVersion: z.string().nullable(),
  updateAvailable: z.boolean(),
  locked: z.boolean(),
  checkedAt: z.string(),
  lastUpgradeAt: z.string().optional(),
  lastUpgradeOk: z.boolean().optional(),
  lastUpgradeSummary: z.string().optional(),
  error: z.string().optional(),
  wrapperSafeNote: z.string().optional(),
});
export type AgentUpdateItem = z.infer<typeof AgentUpdateItem>;

export const AgentUpgradePolicy = z.object({
  autoUpgradeEnabled: z.boolean(),
  checkIntervalMinutes: z.number().int().min(15).max(10080).default(DEFAULT_CHECK_INTERVAL_MINUTES),
  lockedIds: z.array(z.string()),
  updatedAt: z.string(),
});
export type AgentUpgradePolicy = z.infer<typeof AgentUpgradePolicy>;

export const AgentUpgradeHistoryEntry = z.object({
  at: z.string(),
  agentId: z.string(),
  fromVersion: z.string().nullable(),
  toVersion: z.string().nullable(),
  trigger: ManagedAgentUpgradeTrigger,
  ok: z.boolean(),
  rolledBack: z.boolean(),
  smokeOk: z.boolean(),
  summary: z.string(),
});
export type AgentUpgradeHistoryEntry = z.infer<typeof AgentUpgradeHistoryEntry>;

export const AgentUpdatesSnapshot = z.object({
  checkedAt: z.string(),
  busy: z.boolean(),
  activeReason: z.string().optional(),
  policy: AgentUpgradePolicy,
  items: z.array(AgentUpdateItem),
  history: z.array(AgentUpgradeHistoryEntry),
});
export type AgentUpdatesSnapshot = z.infer<typeof AgentUpdatesSnapshot>;

export const AgentUpdatesStatusInput = z.object({});
export type AgentUpdatesStatusInput = z.infer<typeof AgentUpdatesStatusInput>;

export const AgentUpdatesCheckInput = z.object({
  agentIds: z.array(ManagedAgentId).optional(),
});
export type AgentUpdatesCheckInput = z.infer<typeof AgentUpdatesCheckInput>;

export const AgentUpdatesPolicySetInput = z.object({
  autoUpgradeEnabled: z.boolean().optional(),
  checkIntervalMinutes: z.number().int().min(15).max(10080).optional(),
  lockedIds: z.array(z.string()).optional(),
  lockAgentId: ManagedAgentId.optional(),
  locked: z.boolean().optional(),
});
export type AgentUpdatesPolicySetInput = z.infer<typeof AgentUpdatesPolicySetInput>;

export const AgentUpdatesUpgradeInput = z.object({
  agentId: ManagedAgentId.optional(),
  agentIds: z.array(ManagedAgentId).optional(),
});
export type AgentUpdatesUpgradeInput = z.infer<typeof AgentUpdatesUpgradeInput>;

export const AgentUpdatesUpgradeSkipped = z.object({
  agentId: z.string(),
  reason: z.string(),
});
export type AgentUpdatesUpgradeSkipped = z.infer<typeof AgentUpdatesUpgradeSkipped>;

export const AgentUpdatesUpgradeResult = z.object({
  snapshot: AgentUpdatesSnapshot,
  upgraded: z.array(AgentUpgradeHistoryEntry),
  skipped: z.array(AgentUpdatesUpgradeSkipped),
});
export type AgentUpdatesUpgradeResult = z.infer<typeof AgentUpdatesUpgradeResult>;

export function createDefaultAgentUpgradePolicy(updatedAt = new Date().toISOString()): AgentUpgradePolicy {
  return {
    autoUpgradeEnabled: false,
    checkIntervalMinutes: DEFAULT_CHECK_INTERVAL_MINUTES,
    lockedIds: [],
    updatedAt,
  };
}

/** Compare dotted semver-like version strings (`a > b => 1`, `a < b => -1`, `a == b => 0`). */
export function compareAgentVersions(a: string | null | undefined, b: string | null | undefined): number {
  const norm = (raw: string | null | undefined) => {
    const cleaned = (raw ?? "").trim().replace(/^v/i, "");
    const [core, pre] = cleaned.split("-", 2);
    const nums = core.split(".").map((part) => {
      const m = part.match(/^\d+/);
      return m ? Number(m[0]) : 0;
    });
    return { cleaned, nums, pre: pre ?? "" };
  };
  const pa = norm(a);
  const pb = norm(b);
  if (!pa.cleaned && !pb.cleaned) return 0;
  if (!pa.cleaned) return -1;
  if (!pb.cleaned) return 1;
  const len = Math.max(pa.nums.length, pb.nums.length);
  for (let i = 0; i < len; i++) {
    const da = pa.nums[i] ?? 0;
    const db = pb.nums[i] ?? 0;
    if (da !== db) return da > db ? 1 : -1;
  }
  if (pa.pre === pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  return pa.pre.localeCompare(pb.pre);
}
