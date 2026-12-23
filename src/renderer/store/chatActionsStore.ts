import { toast } from "sonner";
import { LEGACY_ATTACHMENT_COMPAT_PRODUCER } from "../../shared/protocol";
import { saveComposerDraft } from "./composerEnhancements";
import { writeDraftEntries } from "./draftAttachments";
import type {
  AnswerQuestionRequest,
  AnswerQuestionResponse,
  CreateThreadRequest,
  KernelSnapshot,
  PermissionMode,
  ResolveApprovalRequest,
  RetryLineage,
  SendBotMessageRequest,
  SendBotMessageResponse,
  SendMessageRequest,
  TranscriptItem,
  WsEventPayload,
} from "../../shared/protocol";
import { RemoteHttpError, type RemoteKernelClient } from "../../shared/remoteClient";
import {
  client,
  connections,
  errorLabel,
  getNavigationGeneration,
  getState,
  governanceClient,
  patchNodeView,
  setState,
  WorkbenchInputError,
} from "./nodeConnectionStore";
import { selectThread } from "./transcriptHistoryStore";

let actionEventDispatcher: ((nodeId: string, event: WsEventPayload) => void) | undefined;
export function registerActionEventDispatcher(fn: (nodeId: string, event: WsEventPayload) => void) {
  actionEventDispatcher = fn;
}
let questionCardClearer: ((nodeId: string, threadId: string, expectedToolCallId: string) => void) | undefined;
export function registerQuestionCardClearer(
  fn: (nodeId: string, threadId: string, expectedToolCallId: string) => void,
) {
  questionCardClearer = fn;
}
function emitActionEvent(nodeId: string, event: WsEventPayload) {
  actionEventDispatcher?.(nodeId, event);
}

export async function createThread(id: string, req: CreateThreadRequest, opts?: { select?: boolean }) {
  const remote = client(id);
  const startGen = getNavigationGeneration();
  const thread = await remote.createThread(req);
  if (connections.get(id)?.client !== remote) return;
  if (!getState().nodes[id]?.snapshot?.threads.some((t) => t.threadId === thread.threadId)) {
    emitActionEvent(id, { type: "thread-updated", thread });
  }
  if (opts?.select !== false && getNavigationGeneration() === startGen) {
    setState({ draftChat: undefined, savedDraftChat: undefined });
    await selectThread(id, thread.threadId);
  }
  return thread;
}

function active(threadId: string) {
  const selected = getState().selected;
  if (!selected || selected.threadId !== threadId) throw new Error("请选择对话");
  return selected.nodeId;
}

const submissions = new Map<
  string,
  { signature: string; requestId: string; request?: SendMessageRequest; pending?: Promise<void> }
>();
const botSubmissions = new Map<
  string,
  {
    signature: string;
    requestId: string;
    pending?: Promise<SendBotMessageResponse>;
  }
>();

export const pendingOptimisticUserItems = new Map<
  string,
  Map<string, Extract<TranscriptItem, { type: "user" }>>
>();

function insertOptimisticUserItem(
  nodeId: string,
  threadId: string,
  item: Extract<TranscriptItem, { type: "user" }>,
) {
  const tk = `${nodeId}:${threadId}`;
  let bucket = pendingOptimisticUserItems.get(tk);
  if (!bucket) {
    bucket = new Map();
    pendingOptimisticUserItems.set(tk, bucket);
  }
  bucket.set(item.itemId, item);
  const sel = getState().selected;
  if (sel?.nodeId === nodeId && sel.threadId === threadId) {
    setState((s) =>
      s.items.some((x) => x.itemId === item.itemId) ? {} : { items: [...s.items, item] },
    );
  }
}

export function resolveOptimisticUserItem(nodeId: string, threadId: string, itemId: string) {
  const tk = `${nodeId}:${threadId}`;
  const bucket = pendingOptimisticUserItems.get(tk);
  if (!bucket) return;
  bucket.delete(itemId);
  if (!bucket.size) pendingOptimisticUserItems.delete(tk);
}

function removeOptimisticUserItem(nodeId: string, threadId: string, itemId: string) {
  resolveOptimisticUserItem(nodeId, threadId, itemId);
  const sel = getState().selected;
  if (sel?.nodeId === nodeId && sel.threadId === threadId) {
    setState((s) =>
      s.items.some((x) => x.itemId === itemId)
        ? { items: s.items.filter((x) => x.itemId !== itemId) }
        : {},
    );
  }
}

export function isPendingOptimisticUserItem(nodeId: string, threadId: string, itemId: string): boolean {
  return Boolean(pendingOptimisticUserItems.get(`${nodeId}:${threadId}`)?.has(itemId));
}

export function reconcileAndMergeOptimisticUserItems(
  nodeId: string,
  threadId: string,
  items: TranscriptItem[],
): TranscriptItem[] {
  const tk = `${nodeId}:${threadId}`;
  const bucket = pendingOptimisticUserItems.get(tk);
  if (!bucket?.size) return items;
  for (const item of items) bucket.delete(item.itemId);
  if (!bucket.size) {
    pendingOptimisticUserItems.delete(tk);
    return items;
  }
  return [...items, ...bucket.values()];
}

export function clearOptimisticUserItems(nodeId: string, threadId?: string) {
  if (threadId) {
    pendingOptimisticUserItems.delete(`${nodeId}:${threadId}`);
    return;
  }
  const prefix = `${nodeId}:`;
  for (const tk of pendingOptimisticUserItems.keys()) {
    if (tk.startsWith(prefix)) pendingOptimisticUserItems.delete(tk);
  }
}

export function clearNodeSubmissionCaches(id: string) {
  for (const key of submissions.keys()) if (JSON.parse(key)[0] === id) submissions.delete(key);
  for (const key of botSubmissions.keys()) if (JSON.parse(key)[0] === id) botSubmissions.delete(key);
  clearOptimisticUserItems(id);
}

function setThreadSending(id: string, threadId: string, sending: boolean) {
  const tk = id + ":" + threadId;
  setState((s) => {
    if (sending) return { sendingThreads: { ...s.sendingThreads, [tk]: true } };
    if (!s.sendingThreads[tk]) return {};
    const next = { ...s.sendingThreads };
    delete next[tk];
    return { sendingThreads: next };
  });
}

function isConfirmedLegacyNodeVersion(version?: string | null): boolean {
  if (!version) return false;
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  if (!match) return false;
  const [major, minor, patchVer] = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (![major, minor, patchVer].every(Number.isFinite)) return false;
  return major === 0 && (minor < 2 || (minor === 2 && patchVer < 4));
}
function isConfirmedPreBotAttachmentNodeVersion(version?: string | null): boolean {
  if (!version) return false;
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  if (!match) return false;
  const [major, minor, patchVer] = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (![major, minor, patchVer].every(Number.isFinite)) return false;
  return major === 0 && (minor < 2 || (minor === 2 && patchVer < 5));
}

function submitMessage(
  id: string,
  method: "sendMessage" | "queueMessage" | "steerMessage",
  threadId: string,
  message: Pick<
    SendMessageRequest,
    "text" | "entryId" | "modelId" | "effort" | "workflowIds" | "referencedThreadIds" | "attachments" | "retryOf"
  > & { creationSource: "user" },
) {
  const key = JSON.stringify([id, threadId]);
  const signature = JSON.stringify(message);
  let submission = submissions.get(key);
  if (submission?.pending) {
    if (submission.signature === signature) return submission.pending;
    throw new WorkbenchInputError("当前对话正在发送另一条消息");
  }
  if (submission?.signature !== signature) {
    submission = { signature, requestId: crypto.randomUUID() };
    submissions.set(key, submission);
  }
  const current = submission;
  const isOptimisticSend = method === "sendMessage" || method === "steerMessage";
  if (isOptimisticSend) {
    insertOptimisticUserItem(id, threadId, {
      itemId: current.requestId,
      threadId,
      type: "user",
      createdAt: new Date().toISOString(),
      text: message.text,
      ...(message.attachments?.length ? { attachments: message.attachments } : {}),
      creationSource: "user",
    });
  }
  setThreadSending(id, threadId, true);
  current.pending = (async () => {
    try {
      if (!current.request) {
        let effectiveText = message.text;
        let createdBy: string | undefined;
        if (!effectiveText && message.attachments?.length) {
          let version = getState().nodes[id]?.health?.version;
          if (!version) {
            const remote = connections.get(id)?.client;
            const probed = await client(id).health().catch(() => undefined);
            if (probed?.version) {
              version = probed.version;
              if (connections.get(id)?.client === remote) patchNodeView(id, { health: probed });
            }
          }
          if (isConfirmedLegacyNodeVersion(version)) {
            effectiveText = message.attachments.map((a) => "@" + a.relPath).join("\n");
            createdBy = LEGACY_ATTACHMENT_COMPAT_PRODUCER;
          }
        }
        current.request = {
          requestId: current.requestId,
          ...message,
          text: effectiveText,
          ...(createdBy ? { createdBy } : {}),
        };
      }
      await client(id)[method](threadId, current.request);
      submissions.delete(key);
    } catch (err) {
      if (isOptimisticSend) removeOptimisticUserItem(id, threadId, current.requestId);
      throw err;
    }
  })().finally(() => {
    current.pending = undefined;
    setThreadSending(id, threadId, false);
  });
  return current.pending;
}

export async function submitBotMessage(
  nodeId: string,
  botId: string,
  input: Omit<SendBotMessageRequest, "requestId" | "creationSource">,
): Promise<SendBotMessageResponse> {
  const key = JSON.stringify([nodeId, botId]);
  const signature = JSON.stringify(input);
  let submission = botSubmissions.get(key);
  if (submission?.pending) {
    if (submission.signature === signature) return submission.pending;
    throw new WorkbenchInputError("当前助手正在发送另一条指令");
  }
  if (submission?.signature !== signature) {
    submission = { signature, requestId: crypto.randomUUID() };
    botSubmissions.set(key, submission);
  }
  const current = submission;
  const snapshot = getState().nodes[nodeId]?.snapshot;
  const bot = snapshot?.bots.find((candidate) => candidate.botId === botId);
  const targetThread = bot?.mode === "persistent" && bot.activeThreadId
    ? snapshot?.threads.find((candidate) => candidate.threadId === bot.activeThreadId)
    : undefined;
  const targetBusy = Boolean(targetThread && (targetThread.status === "running" || targetThread.status === "waiting_approval"));
  const wouldQueue = input.delivery === "queue" || ((input.delivery === undefined || input.delivery === "auto") && targetBusy);
  const optimisticThreadId = targetThread && !targetThread.archived && targetThread.status !== "load_error" && !wouldQueue
    ? targetThread.threadId
    : undefined;
  if (optimisticThreadId) {
    insertOptimisticUserItem(nodeId, optimisticThreadId, {
      itemId: current.requestId,
      threadId: optimisticThreadId,
      type: "user",
      createdAt: new Date().toISOString(),
      text: input.text,
      ...(input.attachments?.length ? { attachments: input.attachments } : {}),
      ...(input.retryOf ? { retryOf: input.retryOf } : {}),
      creationSource: "user",
      ...(input.createdBy ? { createdBy: input.createdBy } : {}),
    });
    setThreadSending(nodeId, optimisticThreadId, true);
  }
  current.pending = (async () => {
    try {
      if (input.attachments?.length) {
        let version = getState().nodes[nodeId]?.health?.version;
        if (!version) {
          const remote = connections.get(nodeId)?.client;
          const probed = await client(nodeId).health().catch(() => undefined);
          if (probed?.version) {
            version = probed.version;
            if (connections.get(nodeId)?.client === remote) patchNodeView(nodeId, { health: probed });
          }
        }
        const isLocalNode = getState().nodes[nodeId]?.config.isLocal === true;
        if (!isLocalNode && isConfirmedPreBotAttachmentNodeVersion(version)) {
          throw new WorkbenchInputError("当前节点版本不支持助手附件，请升级节点，或移除附件后只发送文字");
        }
      }
      const res = await client(nodeId).sendBotMessage(botId, {
        requestId: current.requestId,
        creationSource: "user",
        ...input,
      });
      botSubmissions.delete(key);
      const activeThreadId =
        "activeThreadId" in res
          ? (res.activeThreadId ?? null)
          : (res.bot.activeThreadId ?? res.thread.threadId);
      if (optimisticThreadId && (res.queued || activeThreadId !== optimisticThreadId)) {
        removeOptimisticUserItem(nodeId, optimisticThreadId, current.requestId);
      }
      if (!res.deduplicated) {
        emitActionEvent(nodeId, { type: "bot-updated", bot: res.bot });
        emitActionEvent(nodeId, { type: "thread-updated", thread: res.thread });
      }
      return res;
    } catch (error) {
      if (optimisticThreadId) removeOptimisticUserItem(nodeId, optimisticThreadId, current.requestId);
      throw error;
    } finally {
      if (optimisticThreadId) setThreadSending(nodeId, optimisticThreadId, false);
    }
  })()
    .finally(() => {
      current.pending = undefined;
    });
  return current.pending;
}

export const sendMessageToNode = (
  nodeId: string,
  threadId: string,
  text: string,
  entryId?: string,
  modelId?: string | null,
  workflowIds?: string[],
  referencedThreadIds?: string[],
  attachments?: SendMessageRequest["attachments"],
  retryOf?: RetryLineage,
  effort?: string | null,
) =>
  submitMessage(nodeId, "sendMessage", threadId, {
    text,
    entryId,
    modelId,
    ...(effort !== undefined ? { effort } : {}),
    workflowIds,
    referencedThreadIds,
    attachments,
    retryOf,
    creationSource: "user",
  });

export function sendMessage(
  threadId: string,
  text: string,
  entryId?: string,
  modelId?: string | null,
  workflowIds?: string[],
  referencedThreadIds?: string[],
  attachments?: SendMessageRequest["attachments"],
  retryOf?: RetryLineage,
  effort?: string | null,
) {
  return sendMessageToNode(
    active(threadId),
    threadId,
    text,
    entryId,
    modelId,
    workflowIds,
    referencedThreadIds,
    attachments,
    retryOf,
    effort,
  );
}

export function queueMessageToNode(
  nodeId: string,
  threadId: string,
  text: string,
  entryId?: string,
  modelId?: string | null,
  workflowIds?: string[],
  referencedThreadIds?: string[],
  attachments?: SendMessageRequest["attachments"],
  retryOf?: RetryLineage,
  effort?: string | null,
) {
  return submitMessage(nodeId, "queueMessage", threadId, {
    text,
    entryId,
    modelId,
    ...(effort !== undefined ? { effort } : {}),
    workflowIds,
    referencedThreadIds,
    attachments,
    retryOf,
    creationSource: "user",
  });
}

export function queueMessage(
  threadId: string,
  text: string,
  entryId?: string,
  modelId?: string | null,
  workflowIds?: string[],
  referencedThreadIds?: string[],
  attachments?: SendMessageRequest["attachments"],
  retryOf?: RetryLineage,
  effort?: string | null,
) {
  return queueMessageToNode(
    active(threadId),
    threadId,
    text,
    entryId,
    modelId,
    workflowIds,
    referencedThreadIds,
    attachments,
    retryOf,
    effort,
  );
}

export function steerMessageToNode(
  nodeId: string,
  threadId: string,
  text: string,
  entryId?: string,
  modelId?: string | null,
  workflowIds?: string[],
  referencedThreadIds?: string[],
  attachments?: SendMessageRequest["attachments"],
  retryOf?: RetryLineage,
  effort?: string | null,
) {
  return submitMessage(nodeId, "steerMessage", threadId, {
    text,
    entryId,
    modelId,
    ...(effort !== undefined ? { effort } : {}),
    workflowIds,
    referencedThreadIds,
    attachments,
    retryOf,
    creationSource: "user",
  });
}

export function steerMessage(
  threadId: string,
  text: string,
  entryId?: string,
  modelId?: string | null,
  workflowIds?: string[],
  referencedThreadIds?: string[],
  attachments?: SendMessageRequest["attachments"],
  retryOf?: RetryLineage,
  effort?: string | null,
) {
  return steerMessageToNode(
    active(threadId),
    threadId,
    text,
    entryId,
    modelId,
    workflowIds,
    referencedThreadIds,
    attachments,
    retryOf,
    effort,
  );
}

export const retryLoadSession = (threadId: string, mode: "retry" | "fresh") =>
  client(active(threadId)).retryLoad(threadId, { mode });
export const resolveApproval = (threadId: string, approvalId: string, req: ResolveApprovalRequest) =>
  client(active(threadId)).resolveApproval(threadId, approvalId, req);
export const resolveApprovalOnNode = (
  nodeId: string,
  threadId: string,
  approvalId: string,
  req: ResolveApprovalRequest,
) => client(nodeId).resolveApproval(threadId, approvalId, req);

export async function answerQuestion(
  nodeId: string,
  threadId: string,
  body: AnswerQuestionRequest,
  signal?: AbortSignal,
): Promise<AnswerQuestionResponse> {
  const res = await client(nodeId).answerQuestion(threadId, body, signal);
  if (res.ok) {
    if (questionCardClearer) {
      questionCardClearer(nodeId, threadId, body.toolCallId);
    } else {
      emitActionEvent(nodeId, { type: "question-card-updated", threadId, card: null });
    }
  }
  return res;
}
export const cancelThread = (threadId: string, nodeId = active(threadId)) => client(nodeId).cancelThread(threadId);
export const archiveThread = (threadId: string) => updateThread(active(threadId), threadId, { archived: true });

export async function refreshModels(id: string, entryId: string) {
  const remote = client(id);
  const catalog = await remote.entries();
  const entry = catalog.find((e) => e.id === entryId);
  if (!entry?.installed) throw new Error("入口未安装");
  const probed = await remote.probeEntry(entryId);
  if (connections.get(id)?.client !== remote) return;
  const latest = getState().nodes[id]?.snapshot?.entries ?? catalog;
  const nextEntries = latest.some((e) => e.id === entryId)
    ? latest.map((e) => (e.id === entryId ? probed : e))
    : [...latest, probed];
  emitActionEvent(id, { type: "entries-updated", entries: nextEntries });
  return probed;
}

export function openBotThreadInMain(nodeId: string, threadId: string) {
  const thread = getState().nodes[nodeId]?.snapshot?.threads.find((t) => t.threadId === threadId);
  const target: "chat" | "bots" = thread && (thread.botId || thread.originKind === "bot") ? "bots" : "chat";
  setState((s) => ({ mainOpenSeq: s.mainOpenSeq + 1, mainOpenTarget: target }));
  return selectThread(nodeId, threadId);
}

export const setThreadContextEnabled = (nodeId: string, threadId: string, enabled: boolean) =>
  client(nodeId).setThreadContextEnabled(threadId, { enabled });

export async function updateThreadPermissionMode(
  nodeId: string,
  threadId: string,
  permissionMode: PermissionMode | null,
) {
  await updateThread(nodeId, threadId, { permissionMode });
}

export async function setThreadConfigOption(nodeId: string, threadId: string, configId: string, value: string) {
  const remote = governanceClient(nodeId);
  try {
    const res = await remote.setThreadConfigOption(threadId, { configId, value });
    if (connections.get(nodeId)?.client === remote) {
      emitActionEvent(nodeId, { type: "thread-runtime-updated", threadId, runtime: res.runtime });
      emitActionEvent(nodeId, { type: "thread-updated", thread: res.thread });
    }
    return res;
  } catch (error) {
    if (error instanceof RemoteHttpError && error.runtime && connections.get(nodeId)?.client === remote) {
      emitActionEvent(nodeId, { type: "thread-runtime-updated", threadId, runtime: error.runtime });
    }
    throw error;
  }
}

async function openDerivedThread(nodeId: string, request: ReturnType<RemoteKernelClient["forkThread"]>) {
  const gen = getNavigationGeneration();
  const thread = await request;
  emitActionEvent(nodeId, { type: "thread-updated", thread });
  if (gen === getNavigationGeneration()) await selectThread(nodeId, thread.threadId);
}
function resolveForkNode(threadId: string, untilItemId?: string) {
  const st = getState();
  const sel = st.selected;
  if (sel && (sel.threadId === threadId || (untilItemId && st.items.some((i) => i.itemId === untilItemId && i.threadId === threadId)))) {
    return sel.nodeId;
  }
  return active(threadId);
}
export function forkThread(threadId: string, idempotencyKey: string, untilItemId?: string) {
  const id = resolveForkNode(threadId, untilItemId);
  return openDerivedThread(id, client(id).forkThread(threadId, undefined, idempotencyKey, { untilItemId }));
}
export async function handoffThread(
  threadId: string,
  payload: Parameters<RemoteKernelClient["handoffThread"]>[1],
  idempotencyKey: string,
) {
  const id = active(threadId);
  const gen = getNavigationGeneration();
  const thread = await client(id).handoffThread(threadId, payload, undefined, idempotencyKey);
  emitActionEvent(id, { type: "thread-updated", thread });
  const hasFirstPayload = Boolean(
    payload?.firstMessage?.trim() || payload?.note?.trim() || payload?.attachments?.length,
  );
  const failedAutoSend =
    Boolean(thread.handoffMeta?.firstMessageError) ||
    (Boolean(payload?.autoSendFirstMessage && hasFirstPayload) &&
      thread.handoffMeta?.firstMessageAutoSent !== true);
  const fallbackText =
    payload?.firstMessage?.trim() ||
    payload?.note?.trim() ||
    thread.handoffMeta?.firstMessage?.trim() ||
    thread.handoffMeta?.note?.trim() ||
    "";
  const fallbackRefs = payload?.referencedThreadIds ?? thread.handoffMeta?.referencedThreadIds ?? [];
  const fallbackWorkflows = payload?.workflowIds ?? thread.handoffMeta?.workflowIds ?? [];
  const fallbackAttachments = payload?.attachments ?? thread.handoffMeta?.attachments ?? [];
  if (failedAutoSend && (fallbackText || fallbackAttachments.length)) {
    const newDraftKey = `${id}:${thread.threadId}`;
    setState((s) => ({
      draftsByThread: { ...s.draftsByThread, [newDraftKey]: fallbackText },
      ...(fallbackRefs.length ? { referencedIdsByKey: { ...s.referencedIdsByKey, [newDraftKey]: fallbackRefs } } : {}),
      ...(fallbackWorkflows.length
        ? { selectedWorkflowIdsByKey: { ...s.selectedWorkflowIdsByKey, [newDraftKey]: fallbackWorkflows } }
        : {}),
    }));
    if (fallbackAttachments.length) {
      writeDraftEntries(
        newDraftKey,
        fallbackAttachments.map((attachment) => ({ kind: "uploaded" as const, attachment })),
      );
    }
    if (fallbackText || fallbackRefs.length || fallbackWorkflows.length) {
      saveComposerDraft(newDraftKey, {
        text: fallbackText,
        refs: fallbackRefs,
        workflows: fallbackWorkflows,
        cursor: fallbackText.length,
        fragments: [],
      });
    }
    toast.error("接手对话已创建，首条消息未能自动发出，已填入输入框可直接补发");
  }
  if (gen === getNavigationGeneration()) await selectThread(id, thread.threadId);
}
export const compactThread = (threadId: string) => client(active(threadId)).compactThread(threadId);
export const fetchThreadDetail = (
  nodeId: string,
  threadId: string,
  page?: { tail: number; beforeItemId?: string; anchorItemId?: string },
) => client(nodeId).getThreadDetail(threadId, undefined, page);

export async function deleteThread(nodeId: string, threadId: string) {
  const result = await governanceClient(nodeId).deleteThread(threadId);
  emitActionEvent(nodeId, { type: "thread-deleted", threadId });
  return result;
}

export function setOptimisticArchived(nodeId: string, threadId: string, archived: boolean) {
  const key = `${nodeId}:${threadId}`;
  setState((s) => {
    const current = s.optimisticArchivedIds;
    if (archived ? current[key] : !current[key]) return s;
    const next = { ...current };
    if (archived) next[key] = true;
    else delete next[key];
    return { optimisticArchivedIds: next };
  });
}

export function optimisticPatchThread(
  nodeId: string,
  threadId: string,
  patchFields: Partial<KernelSnapshot["threads"][number]>,
): KernelSnapshot["threads"][number] | undefined {
  const current = getState().nodes[nodeId]?.snapshot?.threads.find((t) => t.threadId === threadId);
  if (!current) return undefined;
  emitActionEvent(nodeId, { type: "thread-updated", thread: { ...current, ...patchFields } });
  return current;
}

export async function updateThread(nodeId: string, ...args: Parameters<RemoteKernelClient["updateThread"]>) {
  const remote = governanceClient(nodeId);
  const thread = await remote.updateThread(...args);
  const current = getState().nodes[nodeId]?.snapshot?.threads.find((t) => t.threadId === thread.threadId);
  if (current && connections.get(nodeId)?.client === remote) {
    const merged = { ...thread, ...current };
    for (const key of Object.keys(args[1]) as (keyof typeof args[1])[]) {
      Object.assign(merged, { [key]: thread[key] });
    }
    if ("permissionMode" in args[1]) {
      merged.effectivePermissionMode = thread.effectivePermissionMode ?? current.effectivePermissionMode;
    }
    emitActionEvent(nodeId, { type: "thread-updated", thread: merged });
  }
  return thread;
}

