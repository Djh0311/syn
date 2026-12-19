import { z, ZodError } from "zod";
import { defineDomain, OperationFailure } from "./domain";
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
} from "../../shared/contracts/rooms";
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

  try {
    if (!id && !action && method === "GET") {
      const q = url.searchParams.get("includeArchived");
      const includeArchived = q === "1" || q === "true";
      return { rooms: service.listRooms(includeArchived) };
    }
    if (!id && !action && method === "POST") {
      const parsed = CreateRoomRequestSchema.parse(data ?? {});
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
      return await runner.runBlindRound(id, parsed);
    }
    if (id && action === "mention" && method === "POST") {
      const parsed = MentionRoundRequestSchema.parse(data ?? {});
      return await runner.runMentionRound(id, parsed);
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
      const parsed = ApproveRoomConclusionRequestSchema.parse(data ?? {});
      return await runner.approveConclusion(id, parsed);
    }
    if (id && action === "export-conclusion" && method === "POST") {
      const parsed = ExportRoomConclusionRequestSchema.parse(data ?? {});
      return await exportRoomConclusion(id, parsed, {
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
        listBots: () => ctx.bots.list().map((b) => ({ ...b, enabled: b.enabled !== false })),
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
          return {
            threadId: res?.threadId ?? res?.thread?.threadId ?? null,
            queued: Boolean(res?.queued),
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
            deduplicated: Boolean(sent?.deduplicated),
          };
        },
      });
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
  const { runner } = getServices(ctx);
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
    },
    { once: true },
  );
}

export default defineDomain("rooms", ["rooms"], handle, init);
