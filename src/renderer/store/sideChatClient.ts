import { z } from "zod";
import { getNodeApiClient } from "./apiClient";

export const SideChatMessageSchema = z.object({
  itemId: z.string(),
  role: z.enum(["user", "assistant", "system"]),
  text: z.string(),
  createdAt: z.string(),
  status: z.string().optional(),
});
export type SideChatMessage = z.infer<typeof SideChatMessageSchema>;

export const MainThreadStatusSchema = z.enum([
  "idle",
  "running",
  "waiting_approval",
  "maintaining",
  "error",
  "offline",
  "unknown",
]);
export type MainThreadStatus = z.infer<typeof MainThreadStatusSchema>;

export const HandoffChangeStatusSchema = z.enum([
  "deferred_for_approval",
  "queued",
  "delivered",
  "already_executed",
  "undelivered",
]);
export type HandoffChangeStatus = z.infer<typeof HandoffChangeStatusSchema>;

export const SideChatHandoffReceiptStateSchema = z.object({
  status: HandoffChangeStatusSchema,
  reason: z.string().optional(),
  updatedAt: z.string(),
});
export type SideChatHandoffReceiptState = z.infer<typeof SideChatHandoffReceiptStateSchema>;

export const SideChatStateSchema = z.object({
  sessionId: z.string(),
  botId: z.string(),
  botName: z.string(),
  projectId: z.string().nullable().optional(),
  projectName: z.string().nullable().optional(),
  bindingEpoch: z.string().nullable().optional(),
  threadId: z.string().nullable(),
  running: z.boolean(),
  mainThreadId: z.string().nullable(),
  mainThreadBusy: z.boolean(),
  mainThreadWaitingApproval: z.boolean(),
  mainThreadStatus: MainThreadStatusSchema.optional(),
  mainThreadError: z.string().nullable().optional(),
  messages: z.array(SideChatMessageSchema),
  handoffReceipts: z.record(z.string(), SideChatHandoffReceiptStateSchema).optional(),
  error: z.string().nullable(),
  updatedAt: z.string(),
});
export type SideChatState = z.infer<typeof SideChatStateSchema>;

const SendSideChatResponseSchema = z.object({
  state: SideChatStateSchema,
  runId: z.string(),
  queued: z.boolean(),
});

export const HandoffChangeResponseSchema = z.object({
  delivered: z.boolean(),
  queued: z.boolean(),
  deferredForApproval: z.boolean(),
  threadId: z.string().nullable(),
  runId: z.string().optional(),
  status: HandoffChangeStatusSchema.optional(),
  reason: z.string().optional(),
});
export type HandoffChangeResponse = z.infer<typeof HandoffChangeResponseSchema>;

export type HandoffReceiptKind = HandoffChangeStatus;

export interface HandoffReceiptView {
  kind: HandoffReceiptKind;
  ok: boolean;
  retryable: boolean;
  label: string;
  detail: string;
}

export function classifyHandoffReceipt(res: HandoffChangeResponse): HandoffReceiptView {
  const reasonSuffix = res.reason?.trim() ? `：${res.reason.trim()}` : "";

  if (res.status === "already_executed") {
    return {
      kind: "already_executed",
      ok: false,
      retryable: false,
      label: "已执行，未能拦住",
      detail: `主窗相关动作已执行，未能拦住${reasonSuffix}`,
    };
  }
  if (
    res.status === "undelivered" ||
    (!res.status && !res.delivered && !res.queued && !res.deferredForApproval)
  ) {
    return {
      kind: "undelivered",
      ok: false,
      retryable: true,
      label: "未送到，可重试",
      detail: `改口未能送到主助手${reasonSuffix}，请重试`,
    };
  }
  if (res.status === "deferred_for_approval" || res.deferredForApproval) {
    return {
      kind: "deferred_for_approval",
      ok: true,
      retryable: false,
      label: "等待主助手接手（保留原审批）",
      detail: `等待主助手接手（原审批保留，确认原审批前请先核对）${reasonSuffix}`,
    };
  }
  if (res.status === "delivered" || res.delivered) {
    return {
      kind: "delivered",
      ok: true,
      retryable: false,
      label: "已送达主助手",
      detail: `已将原话与来源送达主助手处理${reasonSuffix}`,
    };
  }
  if (res.status === "queued" || res.queued) {
    return {
      kind: "queued",
      ok: true,
      retryable: false,
      label: "已排队等主窗接手",
      detail: `已排队登记，等待主窗在当前轮次安全点接手${reasonSuffix}`,
    };
  }
  return {
    kind: "undelivered",
    ok: false,
    retryable: true,
    label: "未送到，可重试",
    detail: `改口回执状态不明确，未能确认送达${reasonSuffix}，可重试`,
  };
}

export function classifyHandoffReceiptFromState(
  item: SideChatHandoffReceiptState,
  threadId: string | null = null,
): HandoffReceiptView {
  return classifyHandoffReceipt({
    status: item.status,
    reason: item.reason,
    delivered: item.status === "delivered",
    queued: item.status === "queued" || item.status === "deferred_for_approval",
    deferredForApproval: item.status === "deferred_for_approval",
    threadId,
  });
}

const MAX_SIDE_CHAT_DRAFTS = 60;
const sideChatDraftStore = new Map<string, string>();

export function buildSideChatDraftKey(parts: {
  nodeId?: string | null;
  projectId?: string | null;
  botId?: string | null;
  bindingEpoch?: string | null;
}): string {
  return `${parts.nodeId ?? ""}:${parts.projectId ?? "global"}:${parts.botId ?? ""}:${parts.bindingEpoch ?? ""}`;
}

export function getSideChatDraft(key: string): string {
  if (!key) return "";
  return sideChatDraftStore.get(key) ?? "";
}

export function setSideChatDraft(key: string, value: string): void {
  if (!key) return;
  sideChatDraftStore.delete(key);
  if (value.length > 0) {
    sideChatDraftStore.set(key, value);
    while (sideChatDraftStore.size > MAX_SIDE_CHAT_DRAFTS) {
      const oldest = sideChatDraftStore.keys().next().value;
      if (oldest === undefined) break;
      sideChatDraftStore.delete(oldest);
    }
  }
}

export function clearSideChatDraft(key: string): void {
  if (!key) return;
  sideChatDraftStore.delete(key);
}

export function clearAllSideChatDrafts(): void {
  sideChatDraftStore.clear();
}

export async function getBotSideChatState(
  nodeId: string,
  botId: string,
  signal?: AbortSignal,
): Promise<SideChatState> {
  return getNodeApiClient(nodeId).request(
    `/api/bots/${encodeURIComponent(botId)}/side-chat`,
    SideChatStateSchema,
    { signal },
  );
}

export async function sendBotSideChatMessage(
  nodeId: string,
  botId: string,
  input: { requestId: string; text: string; expectedBindingEpoch?: string | null },
): Promise<z.infer<typeof SendSideChatResponseSchema>> {
  return getNodeApiClient(nodeId).request(
    `/api/bots/${encodeURIComponent(botId)}/side-chat/messages`,
    SendSideChatResponseSchema,
    { method: "POST", body: JSON.stringify(input) },
  );
}

export async function stopBotSideChat(
  nodeId: string,
  botId: string,
  opts?: { expectedBindingEpoch?: string | null },
): Promise<SideChatState> {
  return getNodeApiClient(nodeId).request(
    `/api/bots/${encodeURIComponent(botId)}/side-chat/stop`,
    SideChatStateSchema,
    {
      method: "POST",
      body: JSON.stringify(
        opts?.expectedBindingEpoch !== undefined ? { expectedBindingEpoch: opts.expectedBindingEpoch } : {},
      ),
    },
  );
}

export async function resetBotSideChat(
  nodeId: string,
  botId: string,
  opts?: { expectedBindingEpoch?: string | null },
): Promise<SideChatState> {
  return getNodeApiClient(nodeId).request(
    `/api/bots/${encodeURIComponent(botId)}/side-chat/clear`,
    SideChatStateSchema,
    {
      method: "POST",
      body: JSON.stringify(
        opts?.expectedBindingEpoch !== undefined ? { expectedBindingEpoch: opts.expectedBindingEpoch } : {},
      ),
    },
  );
}

export async function handoffSideChatChangeToMain(
  nodeId: string,
  botId: string,
  input: { originalText: string; sourceMessageId?: string; reason?: string; expectedBindingEpoch?: string | null },
): Promise<z.infer<typeof HandoffChangeResponseSchema>> {
  return getNodeApiClient(nodeId).request(
    `/api/bots/${encodeURIComponent(botId)}/side-chat/handoff-change`,
    HandoffChangeResponseSchema,
    { method: "POST", body: JSON.stringify(input) },
  );
}
