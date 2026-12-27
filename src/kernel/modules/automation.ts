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
import { EXTERNAL_FORBIDDEN_CREATED_BY, resolveTrustedInboundSource } from "../agent/userOriginPolicy";
export async function handle(ctx: KernelContext, req: DomainRequest): Promise<any> {
  const { recipePath, bots, scheduler, deleting } = ctx;
  const { section, id, action, sub, method, data, undoSpec } = req;
  if (sub) throw httpError(404, "Not found");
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
      const { thread, outcome, willContinueCloseout } = p as {
        thread: P.ThreadRecord;
        outcome: "ok" | "error" | "cancelled";
        willContinueCloseout?: boolean;
      };
      if (outcome === "ok" && willContinueCloseout) return;
      return manager.onThreadSettled(thread, outcome);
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
