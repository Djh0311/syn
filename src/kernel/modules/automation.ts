import { defineDomain } from "./domain";
import type { KernelContext, DomainRequest } from "./context";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import * as P from "../../shared/protocol";
import { extractTraceHeaders } from "../../shared/contracts/trace";
import { isReadOnlyMachine } from "../config";
import { httpError } from "../db";
import { assertProjectRunnable } from "../projectLifecycle";
import {
  EXTERNAL_FORBIDDEN_CREATED_BY,
  assertOwnerPersonalAction,
  resolveTrustedInboundSource,
} from "../agent/userOriginPolicy";
import { ProposeExpertSubagentInputSchema, DelegateToExpertInputSchema } from "../bots/expertSubagent";
import { matchesBindingEpoch, type BotTurnSettledMeta } from "../bots/botBindingEpoch";
import {
  SideChatControlInputSchema,
  SideChatDispatchSubagentInputSchema,
  SideChatHandoffChangeInputSchema,
  SideChatSendInputSchema,
} from "../bots/botSideChat";
export async function handle(ctx: KernelContext, req: DomainRequest): Promise<any> {
  const { recipePath, bots, scheduler, deleting } = ctx;
  const { section, id, action, sub, method, data, undoSpec } = req;
  if (sub && !(section === "bots" && (action === "experts" || action === "side-chat"))) throw httpError(404, "Not found");
  if (
    ["terminals", "tools", "schedules"].includes(section) &&
    !action &&
    ((!id && method === "POST") || (id && method === "PATCH")) &&
    deleting.has(data?.projectId)
  )
    throw httpError(409, "Project being deleted");
  if (section === "schedules") {
    if (!id && method === "GET") return scheduler.list();
    if (!id && method === "POST") return scheduler.create(P.CreateScheduleRequest.parse(data));
    if (id && !action && method === "PATCH") return scheduler.update(id, P.UpdateScheduleRequest.parse(data));
    if (id && !action && method === "DELETE") {
      scheduler.delete(id);
      return { ok: true };
    }
    if (action === "run" && method === "POST") return scheduler.runNow(id);
  }
  if (section === "bots") {
    if (!id && method === "GET") return bots.list();
    if (!id && method === "POST") return bots.create(P.CreateBotRequest.parse(data));
    if (id && !action && method === "PATCH") return bots.update(id, P.UpdateBotRequest.parse(data));
    if (id && !action && method === "DELETE") {
      bots.delete(id);
      return { ok: true };
    }
    if (action === "recipe" && method === "GET") return bots.getRecipe(id);
    if (action === "recipe" && method === "PUT") {
      const content = z.string().parse(data.content);
      if (undoSpec?.kind !== "custom" || !undoSpec.preservedRecipe) return bots.saveRecipe(id, content);
      const recipe = recipePath(id);
      fs.mkdirSync(path.dirname(recipe), { recursive: true });
      const previous = recipe + "." + z.uuid().parse(undoSpec.preservedRecipe) + ".undo";
      const hadExisting = fs.existsSync(recipe);
      if (hadExisting) fs.renameSync(recipe, previous);
      try {
        return bots.saveRecipe(id, content);
      } catch (error) {
        if (hadExisting && fs.existsSync(previous)) fs.renameSync(previous, recipe);
        throw error;
      }
    }
    if (action === "messages" && method === "POST") {
      const parsed = P.SendBotMessageRequest.parse(data);
      if (parsed.createdBy && EXTERNAL_FORBIDDEN_CREATED_BY.has(parsed.createdBy.trim())) {
        throw httpError(400, "系统保留来源不可由外部消息入口指定");
      }
      const trusted = resolveTrustedInboundSource({
        caller: req.auth?.caller,
        requestedSource: parsed.creationSource,
        requestedCreatedBy: parsed.createdBy,
        defaultBotId: id,
        headers: req.headers,
      });
      return bots.sendMessage(id, {
        ...parsed,
        creationSource: trusted.creationSource,
        createdBy: trusted.createdBy,
      }, extractTraceHeaders(req.headers));
    }
    if (action === "reset" && method === "POST") {
      const body = z.object({ clearPrevious: z.boolean().optional() }).optional().parse(data);
      return bots.resetSession(id, { clearPrevious: body?.clearPrevious !== false });
    }
    if (action === "memory" && !sub && method === "PUT") {
      assertOwnerPersonalAction({ caller: req.auth?.caller, headers: req.headers }, "编辑或清空助手记忆本");
      bots.get(id);
      const body = z.object({
        content: z.string(),
        expectedUpdatedAt: z.string().nullable().optional(),
      }).parse(data ?? {});
      return bots.memoryStore.writeMemory(id, body.content, body.expectedUpdatedAt, { desktopUiAuthorized: true });
    }
    if (action === "experts") {
      if (!sub && method === "GET") return bots.expertService.getOverview(id);
      if (sub === "proposals" && !req.rest[0] && method === "POST") {
        const rawCaller = req.headers["x-syn-origin-thread-id"] ?? req.headers["x-syn-thread-id"];
        const callerTid = typeof rawCaller === "string" ? rawCaller.trim() || undefined : undefined;
        return bots.expertService.propose({ ...ProposeExpertSubagentInputSchema.parse(data), parentBotId: id }, callerTid);
      }
      if (sub === "proposals" && req.rest[0] && req.rest[1] === "approve" && method === "POST") {
        assertOwnerPersonalAction({ caller: req.auth?.caller, headers: req.headers }, "批准创建常驻专家");
        return bots.expertService.approveProposal(id, req.rest[0]);
      }
      if (sub === "proposals" && req.rest[0] && req.rest[1] === "reject" && method === "POST") {
        assertOwnerPersonalAction({ caller: req.auth?.caller, headers: req.headers }, "拒绝常驻专家提议");
        return bots.expertService.rejectProposal(id, req.rest[0]);
      }
      if (sub === "delegate" && !req.rest[0] && method === "POST") {
        const rawOrigin = req.headers["x-syn-origin-thread-id"] ?? req.headers["x-syn-thread-id"];
        const originTid = typeof rawOrigin === "string" ? rawOrigin.trim() || undefined : undefined;
        let parentThreadId: string | undefined;
        if (originTid) {
          const originThread = ctx.db.threads().find((t) => t.threadId === originTid);
          if (!originThread || originThread.archived || originThread.rolloverRetired) {
            throw httpError(403, "来源会话已归档或不存在，禁止向常驻专家派发委托任务");
          }
          const ownerBot = bots.get(id);
          if (originThread.originKind === "sidechat") {
            bots.sideChatService.assertActiveSideChatCaller(id, originTid);
            parentThreadId = ownerBot.activeThreadId ?? undefined;
          } else if (originThread.originKind === "bot" && originThread.botId === id) {
            if (!matchesBindingEpoch(ownerBot.bindingEpoch, originThread.bindingEpoch)) {
              throw httpError(403, "来源会话属于旧项目绑定届次，禁止向常驻专家派发委托任务");
            }
            parentThreadId = originThread.threadId;
          } else {
            throw httpError(403, "仅所属主助手当前有效会话或侧边对话可向常驻专家派发委托任务");
          }
        } else {
          const roleHeader = String(req.headers["x-syn-caller-role"] ?? "").trim().toLowerCase();
          if (roleHeader && roleHeader !== "main") {
            throw httpError(403, "仅所属主助手或本机桌面端可向常驻专家派发委托任务");
          }
        }
        const parsed = DelegateToExpertInputSchema.parse(data);
        return bots.expertService.delegateTask({ parentBotId: id, parentThreadId, ...parsed });
      }
    }
    if (action === "side-chat") {
      const rawOrigin = req.headers["x-syn-origin-thread-id"] ?? req.headers["x-syn-thread-id"];
      const callerThreadId = typeof rawOrigin === "string" ? rawOrigin.trim() || undefined : undefined;
      if (!sub && method === "GET") return bots.sideChatService.getState(id);
      if (sub === "messages" && !req.rest[0] && method === "POST") {
        return bots.sideChatService.sendMessage(id, SideChatSendInputSchema.parse(data), { callerThreadId });
      }
      if (sub === "stop" && !req.rest[0] && method === "POST") {
        const ctrl = SideChatControlInputSchema.optional().parse(data ?? {});
        return bots.sideChatService.stop(id, { expectedBindingEpoch: ctrl?.expectedBindingEpoch, callerThreadId });
      }
      if ((sub === "reset" || sub === "clear") && !req.rest[0] && method === "POST") {
        const ctrl = SideChatControlInputSchema.optional().parse(data ?? {});
        return bots.sideChatService.reset(id, { expectedBindingEpoch: ctrl?.expectedBindingEpoch, callerThreadId });
      }
      if (sub === "resolve-parent" && !req.rest[0] && method === "POST") {
        const body = z.object({ sideChatThreadId: z.string().min(1) }).parse(data);
        return bots.sideChatService.resolveMainParentForSideChat(id, body.sideChatThreadId);
      }
      if (sub === "dispatch" && !req.rest[0] && method === "POST") {
        return bots.sideChatService.dispatchSubagentForMain(id, SideChatDispatchSubagentInputSchema.parse(data), {
          callerThreadId,
        });
      }
      if (sub === "handoff-change" && !req.rest[0] && method === "POST") {
        return bots.sideChatService.handoffChangeToMain(id, SideChatHandoffChangeInputSchema.parse(data), {
          callerThreadId,
        });
      }
      if (sub === "memory-delta" && !req.rest[0] && method === "POST") {
        throw httpError(
          410,
          "侧边直写记忆接口已移除；请通过侧边转交（handoff-change, kind=memory_proposal）交由所属主助手审定后统一写入",
          { code: "SIDECHAT_MEMORY_WRITE_REMOVED" },
        );
      }
    }
  }
  throw httpError(404, "Not found");
}

export default defineDomain("automation", ["schedules", "bots"], handle, init);

function init(ctx: KernelContext) {
  const id = "automation";
  const { jobs, scheduler, bots } = ctx;
  const canRunSchedules = () => !isReadOnlyMachine(ctx.dir);
  bots.initDefaults(false);
  for (const manager of [scheduler, bots])
    ctx.events.on("thread.settled", id, (p) => {
      const {
        thread,
        outcome,
        willContinueCloseout,
        runId,
        requestId,
        summary,
        userText,
        createdBy,
        startedAt,
        finishedAt,
        touchedFiles,
      } = p as {
        thread: P.ThreadRecord;
        outcome: "ok" | "error" | "cancelled";
      } & BotTurnSettledMeta;
      if (outcome === "ok" && willContinueCloseout) return;
      if (manager === bots) {
        return bots.onThreadSettled(thread, outcome, {
          runId,
          requestId,
          summary,
          userText,
          createdBy,
          startedAt,
          finishedAt,
          touchedFiles,
          outcome,
        });
      }
      return scheduler.onThreadSettled(thread, outcome);
    });
  jobs.registerHandler("schedule.run", async (j) => {
    if (!ctx.healthy(id)) throw httpError(503, "Automation module unavailable");
    if (!canRunSchedules()) return { skipped: true, reason: "read_only_machine" };
    const input = z.object({
      id: z.string(),
      entryId: z.string().optional(),
      projectId: z.string().optional(),
      archiveEpoch: z.number().int().optional(),
      scheduleRev: z.number().int().optional(),
      slot: z.string().optional(),
      timezone: z.string().optional(),
      claimKey: z.string().optional(),
    }).parse(j.payload);
    const exists = ctx.db.sql.prepare("SELECT 1 FROM schedules WHERE schedule_id=?").get(input.id);
    if (!exists) {
      if (input.claimKey) scheduler.claims.markSkipped(input.claimKey, "schedule_deleted");
      return { skipped: true, reason: "schedule_deleted" };
    }
    const schedule = ctx.db.schedule(input.id);
    if (!schedule.enabled || (input.entryId && schedule.entryId !== input.entryId)) {
      if (input.claimKey) scheduler.claims.markSkipped(input.claimKey, !schedule.enabled ? "schedule_disabled" : "entry_changed");
      return { skipped: true };
    }
    if (input.scheduleRev !== undefined && (schedule.scheduleRev ?? 1) !== input.scheduleRev) {
      if (input.claimKey) scheduler.claims.markSkipped(input.claimKey, "schedule_rev_mismatch");
      return { skipped: true, reason: "schedule_rev_mismatch" };
    }
    try {
      assertProjectRunnable(ctx.db, schedule.projectId, input.archiveEpoch, "执行定时任务");
    } catch (error) {
      if (input.claimKey) scheduler.claims.markSkipped(input.claimKey, error instanceof Error ? error.message : String(error));
      return { skipped: true, reason: (error as { code?: string })?.code ?? "project_not_runnable" };
    }
    return scheduler.runQueued(input.id, j.id, input);
  });
  if (canRunSchedules()) {
    bots.startIdleSweep(() => !ctx.switchGuard.switching && canRunSchedules());
    jobs.registerPeriodic({
      id: "schedule.scan",
      intervalMs: 5000,
      async run() {
        if (!canRunSchedules()) return;
        if (await ctx.guard(id, () => scheduler.tick())) void jobs.tick().catch(() => {});
      },
    });
  }
}
