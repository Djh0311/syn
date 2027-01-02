import { persistQueue } from "../agent/queueJournal";
import fs from "node:fs";
import path from "node:path";
import { FILE_ERROR_CODES } from "../../shared/fileLinkProtocol";
import type {
  BotRecord,
  ProjectRecord,
  SendBotMessageRequest,
  SendBotMessageResponse,
  ThreadRecord,
  TraceContext,
  WorktreeMeta,
} from "../../shared/protocol";
import { httpError, now, type IndexDb } from "../db";
import { inside, isManagedAttachmentPath, readProjectFile, writeVerifiedAttachmentFile } from "../filePreview";
import { effectiveThreadCwd } from "../gitWorktree";

/** 只在等待锁时计时。超时后即使锁释放，也不能再投递已退回的正文。 */
export async function waitForBotDelivery(
  schedule: (begin: () => void) => Promise<SendBotMessageResponse>,
): Promise<SendBotMessageResponse> {
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      expired = true;
      reject(httpError(504, "等待助手换窗超时，消息未发送，请稍后重试"));
    }, 25_000);
  });
  try {
    return await Promise.race([timeout, schedule(() => {
      if (expired) throw httpError(504, "换窗等待已超时，已停止投递");
      clearTimeout(timer);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

export async function deliverAfterMaintenance(opts: {
  id: string;
  req: SendBotMessageRequest;
  trace?: TraceContext;
  old: string;
  dir: string;
  deliveries: Map<string, Promise<void>>;
  latestBot: () => BotRecord;
  getThread: (threadId: string) => ThreadRecord;
  fastWaitMs?: number;
  onDelivered?: (receipt: { threadId: string; runId: string; requestId: string }) => void;
  onAsyncFailure?: (error: unknown) => void;
  serialThread: (id: string, action: () => Promise<SendBotMessageResponse>) => Promise<SendBotMessageResponse>;
  deliver: (id: string, req: SendBotMessageRequest) => Promise<SendBotMessageResponse>;
}): Promise<SendBotMessageResponse> {
  const { id, req, trace, old, dir, deliveries, latestBot, serialThread, deliver } = opts;
  const maintenance = { botId: id, requestId: req.requestId };
  const runId = trace?.runId ?? req.requestId;
  persistQueue(dir, old, [{ req, runId }], maintenance);
  const backgroundDelivery = serialThread(old, async () => {
    const latest = latestBot();
    const target = latest.activeThreadId;
    if (!target || latest.status === "error" || (target !== old && latest.previousThreadId !== old)) {
      throw httpError(503, "助手换窗失败或目标已变化，请检查会话后重试");
    }
    const send = async () => {
      const response = await deliver(target, {
        ...req, expectedThreadId: target,
        delivery: target !== old && req.delivery === "steer" ? "queue" : req.delivery,
      });
      if (response.discardedOnFailure) throw httpError(503, "助手未接收本条消息，请重试");
      opts.onDelivered?.({ threadId: response.thread.threadId, runId: response.runId, requestId: req.requestId });
      return response;
    };
    return target === old ? send() : serialThread(target, send);
  }).finally(() => {
    try {
      persistQueue(dir, old, [], maintenance);
    } catch (error) {
      console.warn("[BotManager] 维护队列日志清理失败", error);
    }
  });
  const receipt = backgroundDelivery.then(() => undefined);
  deliveries.set(req.requestId, receipt);
  let acknowledged = false;
  // 维护任务稍后才收集回执，先监听拒绝，避免未处理的 Promise。
  void receipt.catch((error) => {
    if (!acknowledged) return;
    console.warn("[BotManager] 维护期间消息投递失败", error);
    opts.onAsyncFailure?.(error);
  }).catch((error) => console.warn("[BotManager] 记录后台投递失败时出错", error));

  // 只限制 HTTP 等待时间，队列日志和串行锁一直保留到实际投递结束。
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const response = await Promise.race([
      backgroundDelivery,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), opts.fastWaitMs ?? 2_000);
      }),
    ]);
    if (response) return response;
    const bot = latestBot();
    const thread = opts.getThread(old);
    acknowledged = true;
    return { bot, thread, runId, queued: true, deduplicated: false };
  } finally {
    clearTimeout(timer);
  }
}

function isNotFoundFileErr(err: unknown): boolean {
  const e = err as { code?: string; status?: number };
  return e?.status === 404 || e?.code === "ENOENT" || e?.code === FILE_ERROR_CODES.NOT_FOUND;
}

function syncMainAttachmentsToWorktree(
  project: ProjectRecord,
  wt: WorktreeMeta,
  attachments: NonNullable<SendBotMessageRequest["attachments"]>,
): void {
  let mainCwd: string, wtCwd: string;
  try {
    mainCwd = fs.realpathSync(project.cwd);
    wtCwd = fs.realpathSync(effectiveThreadCwd(project.cwd, wt));
  } catch (err) {
    throw Object.assign(httpError(409, `助手工作副本不可用，已中止发送：${err instanceof Error ? err.message : String(err)}`), { code: FILE_ERROR_CODES.WORKTREE_UNAVAILABLE });
  }
  if (wtCwd === mainCwd) return;
  for (const att of attachments) {
    if (!att.relPath.startsWith(".syn/attachments/")) continue;
    if (!isManagedAttachmentPath(att.relPath)) {
      throw Object.assign(httpError(403, `附件路径不合法，已中止发送：${att.relPath}`), { code: FILE_ERROR_CODES.OUTSIDE_SCOPE });
    }
    const savedName = att.relPath.slice(".syn/attachments/".length);
    const synDir = path.join(wtCwd, ".syn");
    const attDir = path.join(synDir, "attachments");
    const literalTarget = path.join(attDir, savedName);
    for (const dirPath of [synDir, attDir]) {
      const dirSt = fs.lstatSync(dirPath, { throwIfNoEntry: false });
      if (dirSt && (dirSt.isSymbolicLink() || !dirSt.isDirectory())) {
        throw Object.assign(httpError(403, `工作副本附件目录不安全，已中止发送：${att.relPath}`), { code: FILE_ERROR_CODES.OUTSIDE_SCOPE });
      }
    }
    const targetSt = fs.lstatSync(literalTarget, { throwIfNoEntry: false });
    if (targetSt) {
      let resolvedTarget = "";
      try { resolvedTarget = fs.realpathSync(literalTarget); }
      catch (err) { console.warn("[BotManager] attachment realpath check failed:", err); }
      if (targetSt.isSymbolicLink() || !targetSt.isFile() || targetSt.nlink > 1 || resolvedTarget !== literalTarget || !inside(wtCwd, literalTarget)) {
        throw Object.assign(httpError(403, `工作副本附件路径不安全，已中止发送：${att.relPath}`), { code: FILE_ERROR_CODES.OUTSIDE_SCOPE });
      }
    }
    let mainBytes: Buffer | undefined;
    try { mainBytes = readProjectFile(mainCwd, project.projectId, att.relPath, true).bytes; }
    catch (err) { if (!isNotFoundFileErr(err)) throw err; }
    let wtBytes: Buffer | undefined;
    try { wtBytes = readProjectFile(wtCwd, project.projectId, att.relPath, true).bytes; }
    catch (err) { if (!isNotFoundFileErr(err)) throw err; }
    if (!mainBytes) {
      if (wtBytes) continue;
      throw Object.assign(httpError(404, `原附件缺失或无法读取，已中止发送首句：${att.name || att.relPath}`), { code: FILE_ERROR_CODES.NOT_FOUND });
    }
    if (!wtBytes) {
      try { writeVerifiedAttachmentFile(wtCwd, savedName, mainBytes); }
      catch (err) { throw Object.assign(httpError(500, `附件同步到工作副本失败，已中止发送：${att.name || att.relPath}`), { code: FILE_ERROR_CODES.WORKTREE_UNAVAILABLE, cause: err }); }
      continue;
    }
    if (wtBytes.equals(mainBytes)) continue;
    throw httpError(409, `工作副本附件已修改，已保留原文件，请改名后发送：${att.name || att.relPath}`);
  }
}

export async function deliverBotMessageTurn(opts: {
  id: string;
  bot: BotRecord;
  thread: ThreadRecord;
  req: SendBotMessageRequest;
  appliedPermission: boolean;
  db: IndexDb;
  isThreadBusy: (threadId: string) => boolean;
  hasPendingApprovals?: (threadId: string) => boolean;
  steerThreadTurn?: (threadId: string, req: Pick<SendBotMessageRequest,
    "requestId" | "text" | "attachments" | "effort" | "creationSource" | "createdBy" |
    "workflowIds" | "referencedThreadIds" | "retryOf" | "entryId" | "modelId">, trace?: TraceContext) => Promise<{ runId: string; queued?: boolean; deduplicated?: boolean; discardedOnFailure?: boolean }>;
  trace?: TraceContext;
  setThreadPermission?: (threadId: string, mode: NonNullable<SendBotMessageRequest["permissionMode"]>) => void;
  startThreadTurn: (args: {
    thread: ThreadRecord;
    text: string;
    requestId?: string;
    attachments?: SendBotMessageRequest["attachments"];
    effort?: SendBotMessageRequest["effort"];
    creationSource?: SendBotMessageRequest["creationSource"]; createdBy?: SendBotMessageRequest["createdBy"];
    workflowIds?: string[];
    referencedThreadIds?: string[];
    retryOf?: SendBotMessageRequest["retryOf"];
    entryId?: SendBotMessageRequest["entryId"];
    modelId?: SendBotMessageRequest["modelId"];
    trace?: TraceContext;
  }) => Promise<{ runId: string; queued?: boolean; deduplicated?: boolean; discardedOnFailure?: boolean }>;
  enqueueThreadTurn: (args: {
    threadId: string;
    text: string;
    requestId: string;
    attachments?: SendBotMessageRequest["attachments"];
    effort?: SendBotMessageRequest["effort"];
    creationSource?: SendBotMessageRequest["creationSource"]; createdBy?: SendBotMessageRequest["createdBy"];
    workflowIds?: string[];
    referencedThreadIds?: string[];
    retryOf?: SendBotMessageRequest["retryOf"];
    entryId?: SendBotMessageRequest["entryId"];
    modelId?: SendBotMessageRequest["modelId"];
    trace?: TraceContext;
  }) => Promise<{ runId: string; queued?: boolean; deduplicated?: boolean; discardedOnFailure?: boolean }>;
  patchBot: (id: string, values: Partial<BotRecord>) => BotRecord;
  worktree?: WorktreeMeta;
}): Promise<SendBotMessageResponse> {
  const {
    id,
    bot,
    thread,
    req,
    appliedPermission,
    db,
    isThreadBusy,
    hasPendingApprovals,
    steerThreadTurn,
    trace,
    setThreadPermission,
    startThreadTurn,
    enqueueThreadTurn,
    patchBot,
  } = opts;
  const pendingApproval = thread.status === "waiting_approval" || Boolean(hasPendingApprovals?.(thread.threadId));
  const busy = pendingApproval || thread.status === "running" || isThreadBusy(thread.threadId);
  if (req.requireFreshSession && busy) {
    throw httpError(409, pendingApproval ? "当前对话有待审批操作，请先处理待审批项后再发送" : "当前对话正在运行，不能复用为新会话");
  }
  if (pendingApproval && (req.delivery === "steer" || req.requireFreshSession)) {
    throw httpError(409, "当前对话有待审批操作，请先处理待审批项后再发送");
  }
  if (req.permissionMode && !appliedPermission) {
    if (busy) throw httpError(409, "助手正在运行，等本轮结束后再修改权限");
    setThreadPermission!(thread.threadId, req.permissionMode);
  }
  const project = (() => {
    try { return db.project(thread.projectId); } catch (err) {
      console.warn("[BotManager] project lookup failed:", err);
      return undefined;
    }
  })();
  const activeWorktree = opts.worktree ?? (thread as ThreadRecord & { worktree?: WorktreeMeta }).worktree;
  if (req.attachments?.length && project && activeWorktree?.status === "active") {
    syncMainAttachmentsToWorktree(project, activeWorktree, req.attachments);
  }
  const sourceOrigin = project
    ? { machineId: project.machineId, projectId: thread.projectId, threadId: thread.threadId }
    : { projectId: thread.projectId, threadId: thread.threadId };
  const stampedAttachments = req.attachments?.map((att) => (att.sourceOrigin ? att : { ...att, sourceOrigin }));
  const queued = busy;
  const composedText =
    req.docRef?.relPath && !req.text.includes(`【引用知识库：${req.docRef.relPath}】`)
      ? `【引用知识库：${req.docRef.relPath}】\n（可用 kb_read 工具或 syn kb read ${JSON.stringify(req.docRef.relPath)} 读取全文）\n${req.text.trim() || "请基于这篇文档给我梳理结论和下一步建议"}`
      : req.text;
  const turnExtras = {
    ...(req.effort !== undefined ? { effort: req.effort } : bot.effort !== undefined ? { effort: bot.effort } : {}),
    ...(req.createdBy ? { createdBy: req.createdBy } : {}),
    ...(req.workflowIds?.length ? { workflowIds: req.workflowIds } : {}),
    ...(req.referencedThreadIds?.length ? { referencedThreadIds: req.referencedThreadIds } : {}),
    ...(req.retryOf ? { retryOf: req.retryOf } : {}),
    ...(req.entryId !== undefined ? { entryId: req.entryId } : {}),
    ...(req.modelId !== undefined ? { modelId: req.modelId } : {}),
  };
  try {
    let outcome: { runId: string; queued?: boolean; deduplicated?: boolean; discardedOnFailure?: boolean };
    let steered = false;
    if (!queued) {
      outcome = await startThreadTurn({
        thread,
        text: composedText,
        requestId: req.requestId,
        attachments: stampedAttachments,
        creationSource: req.creationSource ?? "bot",
        trace,
        ...turnExtras,
      });
    } else if (req.delivery === "steer") {
      if (!steerThreadTurn) throw httpError(409, "当前后台不支持在运行中插话，请改为排队发送");
      outcome = await steerThreadTurn(thread.threadId, {
        requestId: req.requestId,
        text: composedText,
        attachments: stampedAttachments,
        creationSource: req.creationSource ?? "bot",
        ...turnExtras,
      }, trace);
      steered = !outcome.deduplicated && !outcome.discardedOnFailure;
    } else {
      outcome = await enqueueThreadTurn({
        threadId: thread.threadId,
        text: composedText,
        requestId: req.requestId,
        attachments: stampedAttachments,
        creationSource: req.creationSource ?? "bot",
        trace,
        ...turnExtras,
      });
    }
    const { runId } = outcome;
    if (outcome.discardedOnFailure === true || outcome.deduplicated === true) {
      const liveBot = (() => {
        try { return db.bot(id); } catch { return bot; }
      })();
      return {
        bot: liveBot,
        thread: db.thread(thread.threadId),
        runId,
        queued: outcome.discardedOnFailure ? false : Boolean(outcome.queued ?? (queued && !steered)),
        steered: false,
        deduplicated: true,
        ...(outcome.discardedOnFailure ? { discardedOnFailure: true } : {}),
        activeThreadId: liveBot.activeThreadId ?? thread.threadId,
      };
    }
    const updatedBot = patchBot(id, { status: "running", lastError: null });
    const response: SendBotMessageResponse = {
      bot: updatedBot,
      thread: db.thread(thread.threadId),
      runId,
      queued: queued && !steered,
      steered,
      deduplicated: false,
      activeThreadId: updatedBot.activeThreadId ?? thread.threadId,
    };
    db.sql
      .prepare("INSERT INTO idempotency_requests(thread_id, request_id, run_id, response_json, created_at) VALUES(?,?,?,?,?) ON CONFLICT(thread_id, request_id) DO UPDATE SET run_id=excluded.run_id,response_json=excluded.response_json,created_at=excluded.created_at WHERE json_extract(response_json,'$.discardedOnFailure')=1")
      .run("bot:" + id, req.requestId, runId, JSON.stringify(response), now());
    return response;
  } catch (error) {
    const status = (error as { status?: unknown } | null)?.status;
    const rejected = typeof status === "number" && status >= 400 && status < 500;
    if (!rejected && !isThreadBusy(thread.threadId)) {
      patchBot(id, { status: "error", lastError: String(error) });
    }
    throw error;
  }
}
