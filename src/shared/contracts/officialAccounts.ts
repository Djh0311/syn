import { z } from "zod";

export const OfficialEntryId = z.enum(["opencode", "omp"]);
export type OfficialEntryId = z.infer<typeof OfficialEntryId>;
export function isOfficialAccountEntry(id: unknown): id is OfficialEntryId {
  return id === "opencode" || id === "omp";
}

export const OfficialAccountQuery = z.object({
  entryId: OfficialEntryId,
  threadId: z.string().min(1).max(256).optional(),
}).strict();
export type OfficialAccountQuery = z.infer<typeof OfficialAccountQuery>;

export const OfficialAccountChoice = z.object({
  entryId: OfficialEntryId,
  account: z.string().min(1).max(100),
}).strict();
export type OfficialAccountChoice = z.infer<typeof OfficialAccountChoice>;

export const OfficialAccountAuthStatus = z.enum(["active_verified", "stored", "expired", "unknown"]);
export type OfficialAccountAuthStatus = z.infer<typeof OfficialAccountAuthStatus>;

// An opaque public choice is usable only after a fresh lookup on the same node.
export const OfficialAccountItem = z.object({
  id: z.string(),
  label: z.string(),
  provider: z.string(),
  detail: z.string(),
  active: z.boolean(),
  selectable: z.boolean(),
  authStatus: OfficialAccountAuthStatus.optional(),
  statusMessage: z.string().optional(),
  identityFingerprint: z.string().min(1).max(64).optional(),
});
export type OfficialAccountItem = z.infer<typeof OfficialAccountItem>;
export const OfficialAccountList = z.object({
  entryId: OfficialEntryId,
  installed: z.boolean(),
  scope: z.enum(["machine-provider", "new-chats", "thread"]),
  items: z.array(OfficialAccountItem),
  warning: z.string().optional(),
  needsReselect: z.boolean().optional(),
});
export type OfficialAccountList = z.infer<typeof OfficialAccountList>;

export const OfficialAccountRemoveInput = z.object({
  entryId: OfficialEntryId,
  account: z.string().min(1).max(100),
  targetProvider: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$/).optional(),
  expectedIdentityFingerprint: z.string().min(1).max(64).optional(),
}).strict();
export type OfficialAccountRemoveInput = z.infer<typeof OfficialAccountRemoveInput>;

export const OfficialAccountRemoveResult = z.object({
  entryId: OfficialEntryId,
  removedAccount: z.string(),
  mode: z.enum(["removed", "interactive_required"]),
  message: z.string(),
  fallbackCommand: z.string().optional(),
  nextDefault: z.string().nullable().optional(),
  affectedThreadIds: z.array(z.string()),
  accounts: OfficialAccountList,
});
export type OfficialAccountRemoveResult = z.infer<typeof OfficialAccountRemoveResult>;

export function officialScopeText(scope: OfficialAccountList["scope"]) {
  if (scope === "machine-provider") return "切换会影响这台机器上使用同一供应商的所有 OpenCode 对话。";
  if (scope === "thread") return "只切换此对话的 OMP 配置。保留历史，下轮用新会话承接上下文。";
  return "选择这台机器新建对话使用的 OMP 配置。已有对话保留原配置。";
}
