import { resolveTrustedInboundSource } from "../agent/userOriginPolicy";
import { z, ZodError } from "zod";
import { defineDomain, OperationFailure } from "./domain";
import { isExpertSubagentBot } from "../../shared/contracts/botLifecycle";
import type { DomainRequest, KernelContext } from "./context";
import { httpError, now } from "../db";
import { redactSecrets } from "../../shared/redaction";
import {
  ApproveRoomConclusionRequestSchema,
  BlindRoundRequestSchema,
  CreateRoomRequestSchema,
  ExportRoomConclusionRequestSchema,
  JudgeRoundRequestSchema,
  MentionRoundRequestSchema,
  RetryRoomRequestSchema,
  RoomDraftPayloadSchema,
  StopRoomSeatRequestSchema,
  SummarizeRoomRoundRequestSchema,
  SwitchRoomMemberAccountRequestSchema,
  UpdateRoomRequestSchema,
  type RoomConclusionExportReceipt,
} from "../../shared/contracts/rooms";
import type { ThreadRecord, TranscriptItem } from "../../shared/protocol";
import type { ManagedModelResolver } from "../agent/types";
import { exportRoomConclusion } from "../rooms/roomConclusionExporter";
import { RoomRunner } from "../rooms/roomRunner";
import { createRoomService, type RoomService } from "../rooms/roomService";
import { computeRoomSummaryHash } from "../rooms/roomSteward";
import { RoomStore } from "../rooms/roomStore";

const IDLE_MEMORY_SWEEP_MS = 60_000;

interface RoomServices {
  service: RoomService;
  runner: RoomRunner;
}

const servicesByCtx = new WeakMap<KernelContext, RoomServices>();
type ActiveDispatchRef = { roomId: string; exportId: string };
const activeDispatchesByCtx = new WeakMap<KernelContext, Map<string, ActiveDispatchRef[]>>();

function isActiveDispatch(receipt: RoomConclusionExportReceipt): boolean {
  return receipt.mode === "dispatch_supervisor" &&
    (receipt.dispatchStatus === "queued" || receipt.dispatchStatus === "accepted" || receipt.dispatchStatus === "running") &&
    Boolean(receipt.dispatchedThreadId);
}

function trackDispatch(map: Map<string, ActiveDispatchRef[]>, receipt: RoomConclusionExportReceipt): void {
  if (!isActiveDispatch(receipt) || !receipt.dispatchedThreadId) return;
  const refs = map.get(receipt.dispatchedThreadId) ?? [];
  if (!refs.some((ref) => ref.roomId === receipt.roomId && ref.exportId === receipt.exportId)) {
    map.set(receipt.dispatchedThreadId, [...refs, { roomId: receipt.roomId, exportId: receipt.exportId }]);
  }
}

function cleanDispatchSnippet(value: string): string {
  return redactSecrets(value).replaceAll("\n", " ").replaceAll("\r", " ").trim().slice(0, 300);
}

function isNonCloseoutUserItem(item: TranscriptItem): item is Extract<TranscriptItem, { type: "user" }> {
  return item.type === "user" && item.createdBy !== "harness_closeout_auto";
}

function userItemMatchesDispatch(
  user: Extract<TranscriptItem, { type: "user" }>,
  receipt: RoomConclusionExportReceipt,
): boolean {
  const dispatchId = receipt.dispatchId?.trim();
  if (!dispatchId) return false;
  if (user.createdBy !== "room_dispatch" && user.creationSource !== "room") return false;
  const reqIdRaw = (user as { requestId?: unknown }).requestId;
  const reqId = typeof reqIdRaw === "string" && reqIdRaw.trim() ? reqIdRaw.trim() : undefined;
  const itemId = typeof user.itemId === "string" && user.itemId.trim() ? user.itemId.trim() : undefined;
  if (reqId || itemId) {
    return reqId === dispatchId || itemId === dispatchId;
  }
  if (user.createdBy === "room_dispatch") {
    return user.text.includes(`派发单号：${dispatchId}`);
  }
  return false;
}

function findLastUserItem(
  items: readonly TranscriptItem[],
): { index: number; item: Extract<TranscriptItem, { type: "user" }> } | undefined {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!;
    if (isNonCloseoutUserItem(item)) return { index: i, item };
  }
  return undefined;
}

function findSettledUserTurn(
  items: readonly TranscriptItem[],
  engineBusy: boolean,
): { user: Extract<TranscriptItem, { type: "user" }>; turnItems: TranscriptItem[] } | undefined {
  const userIndices: number[] = [];
  for (let i = 0; i < items.length; i++) {
    if (isNonCloseoutUserItem(items[i]!)) userIndices.push(i);
  }
  if (!userIndices.length) return undefined;
  let targetPos = userIndices.length - 1;
  if (engineBusy && userIndices.length >= 2) {
    const lastIdx = userIndices[targetPos]!;
    const afterLast = items.slice(lastIdx + 1);
    const lastHasSettledOutput = afterLast.some(
      (item) => (item.type === "assistant" && item.status !== "streaming") || item.type === "system_error",
    );
    if (!lastHasSettledOutput) {
      targetPos -= 1;
    }
  }
  const startIdx = userIndices[targetPos]!;
  const endIdx = targetPos + 1 < userIndices.length ? userIndices[targetPos + 1]! : items.length;
  const user = items[startIdx]!;
  if (user.type !== "user") return undefined;
  return { user, turnItems: items.slice(startIdx + 1, endIdx) };
}

async function updateDispatchReceipt(
  service: RoomService,
  receipt: RoomConclusionExportReceipt,
  patch: Partial<RoomConclusionExportReceipt>,
): Promise<RoomConclusionExportReceipt> {
  const updated = { ...receipt, ...patch, dispatchUpdatedAt: new Date().toISOString() };
  await service.recordConclusionExport(receipt.roomId, updated);
  return updated;
}

function getServices(ctx: KernelContext): RoomServices {
  let svc = servicesByCtx.get(ctx);
  if (!svc) {
    const store = new RoomStore(ctx.dir);
    const service = createRoomService({ dir: ctx.dir, bus: ctx.bus, store, trash: ctx.trash });
    const runner = new RoomRunner({
      service,
      dir: ctx.dir,
      machineId: ctx.config.machine.machineId,
      subchannels: ctx.bots.roomSubchannels,
      botMemory: ctx.bots.memoryStore,
      signal: ctx.shutdown.signal,
      db: ctx.db,
      findBot: (botId) => {
        try {
          return ctx.bots.get(botId);
        } catch (err) {
          if ((err as { status?: number })?.status === 404) return undefined;
          throw err;
        }
      },
      checkBotExecution: (id) => ctx.bots.assertEnabled(id),
      emitEvent: (event) => ctx.bus.emit(event),
      resolveManagedModel: (entryId, requestedModelId, sessionCurrentModel, requestedEffort) => {
        const resolver =
          (ctx as { resolveManagedModel?: ManagedModelResolver }).resolveManagedModel ??
          ctx.domains?.gateway?.resolveManagedModel;
        return resolver ? resolver(entryId, requestedModelId, sessionCurrentModel, requestedEffort) : {};
      },
      getEntry: (entryId) => {
        try {
          return ctx.entry(entryId);
        } catch (err) {
          console.warn(`[rooms] getEntry(${entryId}) failed:`, err);
          return undefined;
        }
      },
    });
    svc = { service, runner };
    servicesByCtx.set(ctx, svc);
  }
  return svc;
}

export async function handle(ctx: KernelContext, req: DomainRequest): Promise<unknown> {
  const { id, action, sub, method, url, data } = req;
  if (sub) throw httpError(404, "Not found");
  const { service, runner } = getServices(ctx);
  const canAuthorize = () => Boolean(req.auth?.caller) && resolveTrustedInboundSource({
    caller: req.auth?.caller, headers: req.headers,
    requestedSource: typeof data?.creationSource === "string" ? data.creationSource : undefined,
    requestedCreatedBy: typeof data?.createdBy === "string" ? data.createdBy : undefined,
  }).canAuthorize === true;

  try {
    if (!id && !action && method === "GET") {
      const q = url.searchParams.get("includeArchived");
      const includeArchived = q === "1" || q === "true";
      return { rooms: service.listRooms(includeArchived) };
    }
    const assertNoExpertRoomMembers = (members?: readonly { botId?: string | null }[]) => {
      if (!members?.length) return;
      for (const member of members) {
        const bid = member.botId?.trim();
        if (!bid) continue;
        try {
          const bot = ctx.bots.get(bid);
          if (isExpertSubagentBot(bot)) {
            throw httpError(400, `常驻专家「${bot.name}」不可加入讨论组，请使用所属主助手参与讨论`);
          }
        } catch (err) {
          if ((err as { status?: number })?.status === 404) continue;
          throw err;
        }
      }
    };
    if (!id && !action && method === "POST") {
      const parsed = CreateRoomRequestSchema.parse(data ?? {});
      assertNoExpertRoomMembers(parsed.members as readonly { botId?: string | null }[] | undefined);
      return service.createRoom(parsed);
    }
    if (id && !action && method === "GET") {
      await runner.reconcileUnrevealedBlindRounds(id);
      const rawRoom = service.getRoom(id);
      const room = {
        ...rawRoom,
        messages: rawRoom.messages.map((m) =>
          (m.kind === "steward_summary" || m.kind === "judge_summary") && m.status === "ok" && !m.summaryHash
            ? { ...m, summaryHash: computeRoomSummaryHash(m) }
            : m,
        ),
      };
      return { ...room, activeStreams: runner.getActiveStreams(id) };
    }
    if (id && !action && method === "PATCH") {
      const parsed = UpdateRoomRequestSchema.parse(data ?? {});
      assertNoExpertRoomMembers(parsed.members as readonly { botId?: string | null }[] | undefined);
      return await runner.withRoomLock(id, async () => service.updateRoom(id, parsed));
    }
    if (id && !action && method === "DELETE") {
      return await runner.withRoomLock(id, async () => {
        const room = service.getRoom(id);
        req.setAuditMeta?.({ summary: `删除讨论组（移入回收站）：${room.title}`, target: room.roomId });
        return service.deleteRoom(id, {
          deletedBy: req.auth.caller ?? "user",
          onTrashed: ({ trashId }) => req.setUndo({ kind: "trash-restore", trashId }),
        });
      });
    }
    if (id && action === "blind" && method === "POST") {
      const parsed = BlindRoundRequestSchema.parse(data ?? {});
      return await runner.runBlindRound(id, parsed, canAuthorize());
    }
    if (id && action === "mention" && method === "POST") {
      const parsed = MentionRoundRequestSchema.parse(data ?? {});
      return await runner.runMentionRound(id, parsed, canAuthorize());
    }
    if (id && action === "judge" && method === "POST") {
      const parsed = JudgeRoundRequestSchema.parse(data ?? {});
      return await runner.runJudgeSynthesis(id, parsed);
    }
    if (id && action === "summarize" && method === "POST") {
      const parsed = SummarizeRoomRoundRequestSchema.parse(data ?? {});
      return await runner.summarizeRound(id, parsed);
    }
    if (id && action === "stop-seat" && method === "POST") {
      const parsed = StopRoomSeatRequestSchema.parse(data ?? {});
      return await runner.stopSeat(id, parsed);
    }
    if (id && action === "retry" && method === "POST") {
      const parsed = RetryRoomRequestSchema.parse(data ?? {});
      return await runner.retryFailed(id, parsed);
    }
    if (id && action === "cancel" && method === "POST") {
      const { roundId } = z.object({ roundId: z.string().trim().min(1) }).parse(data ?? {});
      return runner.cancelRound(id, roundId);
    }
    if (id && action === "member-account" && method === "POST") {
      const parsed = SwitchRoomMemberAccountRequestSchema.parse(data ?? {});
      return await runner.switchMemberAccount(id, parsed);
    }
    if (id && action === "draft" && method === "GET") {
      return { draft: service.getDraft(id) };
    }
    if (id && action === "draft" && method === "PUT") {
      const parsed = RoomDraftPayloadSchema.parse(data ?? {});
      return { ok: true, draft: await service.saveDraft(id, parsed) };
    }
    if (id && action === "approve" && method === "POST") {
      if (!canAuthorize()) throw httpError(403, "请由本人在桌面端确认讨论组结论");
      const parsed = ApproveRoomConclusionRequestSchema.parse(data ?? {});
      return await runner.approveConclusion(id, parsed);
    }
    if (id && action === "export-conclusion" && method === "POST") {
      if (!canAuthorize()) throw httpError(403, "请由本人在桌面端确认讨论组结论");
      const parsed = ExportRoomConclusionRequestSchema.parse(data ?? {});
      const result = await exportRoomConclusion(id, parsed, {
        service,
        getProject: (projectId) => {
          try {
            const project = ctx.db.project(projectId);
            return ctx.engine?.meta?.project ? ctx.engine.meta.project(project) : project;
          } catch (err) {
            console.warn(`[rooms] getProject(${projectId}) failed:`, err);
            return undefined;
          }
        },
        listBots: () =>
          ctx.bots
            .list()
            .filter((b) => !isExpertSubagentBot(b))
            .map((b) => ({ ...b, enabled: b.enabled !== false })),
        lookupBotDispatchReceipt: (botId, dispatchId) => ctx.bots.lookupDispatchReceipt(botId, dispatchId),
        lookupProjectDispatchReceipt: (projectId, dispatchId) => {
          const owner = `room-dispatch:${projectId}`;
          const row = ctx.db.sql
            .prepare("SELECT run_id, response_json FROM idempotency_requests WHERE thread_id=? AND request_id=?")
            .get(owner, dispatchId) as { run_id?: unknown; response_json?: unknown } | undefined;
          if (!row?.run_id) return null;
          const threadId = String(row.run_id);
          let projQueued = false;
          try {
            const parsedOwner = JSON.parse(String(row.response_json ?? "{}")) as { queued?: boolean };
            projQueued = Boolean(parsedOwner.queued);
          } catch (err) {
            console.warn(`[rooms] lookupProjectDispatchReceipt owner parse failed for project=${projectId}:`, err);
          }
          const dispatched =
            typeof ctx.store?.read === "function"
              ? ctx.store.read(threadId).some((item) => item.itemId === dispatchId)
              : false;
          const hasQueueInspector = typeof ctx.engine?.queuedMessages === "function";
          let inQueue = false;
          if (hasQueueInspector) {
            try {
              inQueue = ctx.engine.queuedMessages(threadId).some((m) => m.requestId === dispatchId);
            } catch (err) {
              if ((err as { status?: number })?.status !== 404) {
                console.warn(`[rooms] lookupProjectDispatchReceipt queue check failed for thread=${threadId}:`, err);
              }
            }
          }
          const turnRow = ctx.db.sql
            .prepare("SELECT run_id, response_json FROM idempotency_requests WHERE thread_id=? AND request_id=?")
            .get(threadId, dispatchId) as { run_id?: unknown; response_json?: unknown } | undefined;
          if (!turnRow) {
            if (dispatched) return { found: true, threadId, runId: dispatchId, queued: false };
            if (projQueued) {
              const forget = ctx.db.sql.prepare("DELETE FROM idempotency_requests WHERE thread_id=? AND request_id=?");
              forget.run(owner, dispatchId);
              forget.run(threadId, dispatchId);
              return { found: false, droppedFromQueue: true };
            }
            return null;
          }
          let queued = false;
          let discardedOnFailure = false;
          try {
            const resp = JSON.parse(String(turnRow.response_json ?? "{}")) as {
              queued?: boolean;
              discardedOnFailure?: boolean;
            };
            discardedOnFailure = resp.discardedOnFailure === true;
            queued = !discardedOnFailure && Boolean(resp.queued);
          } catch (err) {
            console.warn(`[rooms] lookupProjectDispatchReceipt parse failed for thread=${threadId}:`, err);
          }
          if (discardedOnFailure) {
            const forget = ctx.db.sql.prepare("DELETE FROM idempotency_requests WHERE thread_id=? AND request_id=?");
            forget.run(owner, dispatchId);
            forget.run(threadId, dispatchId);
            return { found: false, droppedFromQueue: true };
          }
          if (queued && dispatched) {
            queued = false;
          }
          if (queued && hasQueueInspector && !inQueue) {
            const forget = ctx.db.sql.prepare("DELETE FROM idempotency_requests WHERE thread_id=? AND request_id=?");
            forget.run(owner, dispatchId);
            forget.run(threadId, dispatchId);
            return { found: false, droppedFromQueue: true };
          }
          return { found: true, threadId, runId: String(turnRow.run_id ?? dispatchId), queued };
        },
        sendBotMessage: async (botId, prompt, dispatchId) => {
          const res = (await ctx.bots.sendMessage(botId, {
            requestId: dispatchId,
            text: prompt,
            creationSource: "room",
            createdBy: "room_dispatch",
          })) as { threadId?: string; thread?: { threadId?: string }; queued?: boolean; deduplicated?: boolean } | undefined;
          const threadId = res?.threadId ?? res?.thread?.threadId ?? null;
          return {
            threadId,
            queued: Boolean(res?.queued),
            active: Boolean(threadId && ctx.engine.busy(threadId)),
            deduplicated: Boolean(res?.deduplicated),
          };
        },
        createThreadAndSend: async (input) => {
          const owner = `room-dispatch:${input.projectId}`;
          const reqId = input.dispatchId;
          let threadId: string | undefined;
          const prior = ctx.db.sql
            .prepare("SELECT run_id FROM idempotency_requests WHERE thread_id=? AND request_id=?")
            .get(owner, reqId) as { run_id?: unknown } | undefined;
          if (prior?.run_id) {
            const existingId = String(prior.run_id);
            try {
              ctx.db.thread(existingId);
              threadId = existingId;
            } catch (err) {
              if ((err as { status?: number })?.status !== 404) throw err;
            }
          }
          if (!threadId) {
            const entryList = ctx.descriptors();
            const fallbackEntry =
              input.entryId ??
              entryList.find((e) => e.installed)?.id ??
              entryList[0]?.id ??
              "claude";
            ctx.db.transaction(() => {
              const again = ctx.db.sql
                .prepare("SELECT run_id FROM idempotency_requests WHERE thread_id=? AND request_id=?")
                .get(owner, reqId) as { run_id?: unknown } | undefined;
              if (again?.run_id) {
                threadId = String(again.run_id);
                return;
              }
              const created = ctx.db.createThread(
                input.projectId,
                fallbackEntry,
                input.title,
                input.modelId ?? null,
              );
              ctx.engine?.meta?.initializeThreadOpeningDocs?.(created.threadId);
              threadId = created.threadId;
              ctx.db.sql
                .prepare("INSERT OR REPLACE INTO idempotency_requests(thread_id, request_id, run_id, response_json, created_at) VALUES (?,?,?,?,?)")
                .run(owner, reqId, created.threadId, JSON.stringify({ threadId: created.threadId }), now());
            });
          }
          const sent = (await ctx.engine.sendMessage(threadId!, {
            requestId: reqId,
            text: input.prompt,
            creationSource: "room",
            createdBy: "room_dispatch",
          })) as { thread?: { threadId?: string }; queued?: boolean; deduplicated?: boolean } | undefined;
          const resolvedThreadId = sent?.thread?.threadId ?? threadId!;
          if (sent?.queued) {
            ctx.db.sql
              .prepare("UPDATE idempotency_requests SET response_json=? WHERE thread_id=? AND request_id=?")
              .run(JSON.stringify({ threadId: resolvedThreadId, queued: true }), owner, reqId);
          }
          return {
            threadId: resolvedThreadId,
            queued: Boolean(sent?.queued),
            active: ctx.engine.busy(resolvedThreadId),
            deduplicated: Boolean(sent?.deduplicated),
          };
        },
      });
      if (parsed.mode === "dispatch_supervisor") {
        let activeMap = activeDispatchesByCtx.get(ctx);
        if (!activeMap) {
          activeMap = new Map();
          activeDispatchesByCtx.set(ctx, activeMap);
        }
        trackDispatch(activeMap, result.exportReceipt);
      }
      return result;
    }
    throw httpError(404, "Not found");
  } catch (error) {
    const status =
      (error as { statusCode?: number; status?: number })?.statusCode ??
      (error as { status?: number })?.status;
    if (error instanceof ZodError || (typeof status === "number" && status >= 400 && status < 500)) {
      throw error;
    }
    const safeStatus = typeof status === "number" && status >= 500 && status < 600 ? status : 500;
    const rawMsg = error instanceof Error && error.message ? error.message : "多模型讨论组服务暂不可用";
    return new OperationFailure(httpError(safeStatus, redactSecrets(rawMsg)));
  }
}

function init(ctx: KernelContext): void {
  const { runner, service } = getServices(ctx);
  const activeDispatchesByThreadId = new Map<string, ActiveDispatchRef[]>();
  activeDispatchesByCtx.set(ctx, activeDispatchesByThreadId);
  for (const summary of service.listRooms(true)) {
    let meta;
    try {
      meta = service.getRoomMeta(summary.roomId);
    } catch (error) {
      console.warn(`[rooms] failed to load room meta on startup for room=${summary.roomId}:`, error);
      continue;
    }
    for (const receipt of meta.exports ?? []) trackDispatch(activeDispatchesByThreadId, receipt);
  }

  const unsubscribeStarted = ctx.engine.onTurnStarted((thread) => {
    const refs = activeDispatchesByThreadId.get(thread.threadId) ?? [];
    if (!refs.length) return;
    const activeUser = findLastUserItem(ctx.engine.items(thread.threadId));
    if (!activeUser) return;
    void (async () => {
      for (const ref of refs) {
        const receipt = service.getRoomMeta(ref.roomId).exports?.find((item) => item.exportId === ref.exportId);
        if (!receipt || (receipt.dispatchStatus !== "queued" && receipt.dispatchStatus !== "accepted")) continue;
        if (!userItemMatchesDispatch(activeUser.item, receipt)) continue;
        await updateDispatchReceipt(service, receipt, { dispatchStatus: "running" });
        break;
      }
    })().catch((error) => console.warn("[rooms] failed to promote dispatch receipt:", error));
  });

  ctx.events.on("thread.settled", "rooms", (payload) => {
    const { thread, outcome, willContinueCloseout } = payload as {
      thread: ThreadRecord;
      outcome: "ok" | "error" | "cancelled";
      willContinueCloseout?: boolean;
    };
    if (outcome === "ok" && willContinueCloseout) return;
    const refs = activeDispatchesByThreadId.get(thread.threadId) ?? [];
    if (!refs.length) return;
    const transcript: TranscriptItem[] = ctx.engine.items(thread.threadId);
    const engineBusy = typeof ctx.engine.busy === "function" ? ctx.engine.busy(thread.threadId) : false;
    const settledTurn = findSettledUserTurn(transcript, engineBusy);
    void (async () => {
      const processed: ActiveDispatchRef[] = [];
      let matchedOne = false;
      for (const ref of refs) {
        const receipt = service.getRoomMeta(ref.roomId).exports?.find((item) => item.exportId === ref.exportId);
        if (!receipt || !isActiveDispatch(receipt)) {
          processed.push(ref);
          continue;
        }
        if (matchedOne || !settledTurn || !userItemMatchesDispatch(settledTurn.user, receipt)) continue;
        matchedOne = true;
        const turnItems = settledTurn.turnItems;
        const assistantText = turnItems
          .filter((item: TranscriptItem): item is Extract<TranscriptItem, { type: "assistant" }> => item.type === "assistant" && item.status !== "streaming")
          .map((item) => item.text)
          .join(" ");
        const latestError = [...turnItems].reverse().find((item: TranscriptItem): item is Extract<TranscriptItem, { type: "system_error" }> => item.type === "system_error");
        const dispatchCompletedAt = new Date().toISOString();
        await updateDispatchReceipt(service, receipt, {
          dispatchStatus: outcome === "ok" ? "completed" : "failed",
          dispatchOutcome: outcome,
          dispatchCompletedAt,
          ...(outcome === "ok"
            ? { dispatchSummary: cleanDispatchSnippet(assistantText), dispatchError: null }
            : { dispatchError: cleanDispatchSnippet(latestError?.type === "system_error" ? latestError.message : assistantText) || "主管执行" + (outcome === "cancelled" ? "已取消" : "失败") }),
        });
        processed.push(ref);
      }
      if (processed.length) {
        const remaining = (activeDispatchesByThreadId.get(thread.threadId) ?? []).filter(
          (ref) => !processed.some((done) => done.roomId === ref.roomId && done.exportId === ref.exportId),
        );
        if (remaining.length) activeDispatchesByThreadId.set(thread.threadId, remaining);
        else activeDispatchesByThreadId.delete(thread.threadId);
      }
    })().catch((error) => console.warn("[rooms] failed to settle dispatch receipt:", error));
  });
  ctx.switchGuard.roomBusy = () => runner.hasActiveWork();

  const timer = setInterval(() => {
    void runner.sweepIdleRoomMemories().catch((err) => {
      console.warn("[rooms] idle memory sweep failed:", err);
    });
  }, IDLE_MEMORY_SWEEP_MS);
  timer.unref?.();
  ctx.shutdown.signal.addEventListener(
    "abort",
    () => {
      clearInterval(timer);
      unsubscribeStarted();
    },
    { once: true },
  );
}

export default defineDomain("rooms", ["rooms"], handle, init);
