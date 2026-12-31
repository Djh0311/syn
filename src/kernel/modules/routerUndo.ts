import { createHash } from "node:crypto";
import { z } from "zod";
import * as P from "../../shared/protocol";
import { redactSecrets } from "../../shared/redaction";
import type { UndoSpec } from "../auditStore";
import { httpError, type IndexDb } from "../db";
import { atAccountTarget } from "../gavelGate";
import { guardThreadWorktree } from "../gitWorktree";
import {
  BOT_THREAD_ARCHIVE_FORBIDDEN_MESSAGE,
  BOT_THREAD_DELETE_FORBIDDEN_MESSAGE,
  isBotOwnedThread,
  isRolloverRetiredThread,
} from "../bots/botLifecycleGuard";
import type { KernelContext } from "./context";
import { updateProject } from "./conversations";
import { invalidateGatewayReadCache } from "./gateway";

export function buildPatchRowUndoSpec(opts: {
  db: IndexDb;
  resources: KernelContext["resources"];
  section: string;
  id: string;
  data: Record<string, unknown>;
  storedTool?: unknown;
  scheduled?: unknown;
}): UndoSpec | undefined {
  const { db, resources, section, id, data, storedTool, scheduled } = opts;
  if (!Object.hasOwn(resources, section)) return undefined;
  const [table, key] = resources[section as keyof typeof resources];
  const row = db.sql.prepare("SELECT * FROM " + table + " WHERE " + key + "=?").get(id) as
    | Record<string, unknown>
    | undefined;
  if (!row) return undefined;
  const previous = storedTool ?? scheduled;
  if (previous) {
    for (const [field, value] of Object.entries(data)) {
      if (typeof value !== "string" || !value.includes("[REDACTED]")) continue;
      const original = Reflect.get(previous, field);
      if (typeof original !== "string" || original.includes("[REDACTED]") || redactSecrets(original) !== value) {
        throw httpError(400, "已遮蔽的字段无法还原，请重新填写");
      }
      data[field] = original;
    }
  }
  const preimage: Record<string, unknown> = { ...row };
  if (section === "threads") {
    const liveThread = {
      botId: typeof row.bot_id === "string" ? row.bot_id : null,
      originKind: typeof row.origin_kind === "string" ? row.origin_kind : null,
      rolloverRetired: Boolean(row.rollover_retired),
    };
    if ((isBotOwnedThread(liveThread) && liveThread.originKind !== "room") || isRolloverRetiredThread(liveThread)) {
      for (const col of ["archived", "rollover_retired", "archive_batch_id", "bot_id", "origin_kind", "origin_id"]) {
        delete preimage[col];
      }
    }
  }
  if (section === "bots") {
    for (const col of [
      "active_thread_id",
      "previous_thread_id",
      "suspended_thread_id",
      "archived",
      "archive_batch_id",
      "status",
      "last_error",
      "native_compact_count",
      "last_ratio",
      "last_used",
      "last_size",
    ]) {
      delete preimage[col];
    }
  }
  for (const [column, value] of Object.entries(preimage)) {
    if (typeof value === "string" && redactSecrets(value) !== value) {
      preimage[column] = { masked: true, sha256: createHash("sha256").update(value).digest("hex") };
    }
  }
  return { kind: "row-restore", table, key, id, row: preimage };
}

export async function handleCustomAuditUndo(
  ctx: KernelContext,
  id: string,
): Promise<{ matched: boolean; result?: unknown }> {
  const { audit, db, bus } = ctx;
  const spec = audit.get(id)?.undoSpec;
  if (!spec || spec.kind !== "custom") return { matched: false };

  if (["conversation-project", "conversation-thread"].includes(String(spec.section))) {
    const result = await audit.undo(id, {
      custom: (s) => {
        const key = z.string().parse(s.id);
        const project = s.section === "conversation-project";
        const live = project
          ? ctx.engine.meta.project(db.project(key))
          : ctx.engine.meta.thread(db.thread(key));
        const applied = z.record(z.string(), z.unknown()).parse(s.applied);
        if (
          Object.entries(applied).some(
            ([field, value]) => (Reflect.get(live, field) ?? null) !== (value ?? null),
          )
        ) {
          throw httpError(409, "设置已变化，无法撤销");
        }
        if (project) return updateProject(ctx, key, P.UpdateProjectRequest.parse(s.previous));
        if (ctx.engine.busy(key)) throw httpError(409, "Thread busy");
        const patch = P.UpdateThreadRequest.parse(s.previous);
        const thread = db.thread(key);
        if (
          patch.archived === true ||
          (patch.entryId && patch.entryId !== thread.entryId && thread.acpSessionId)
        ) {
          throw httpError(409, "请通过对话设置重新确认此项修改");
        }
        if (patch.entryId) ctx.entry(patch.entryId);
        const protectedBotOrRetired =
          (isBotOwnedThread(thread) && thread.originKind !== "room") || isRolloverRetiredThread(thread);
        if (applied.archived === true && patch.archived === false) {
          if (protectedBotOrRetired) throw httpError(409, BOT_THREAD_ARCHIVE_FORBIDDEN_MESSAGE);
          const childThreadIds = z.array(z.string()).optional().parse(s.childThreadIds) ?? [];
          const { archived: _archived, ...restPatch } = patch;
          return ctx.domains.sessions.unarchiveThreads(key, childThreadIds, restPatch);
        }
        if (protectedBotOrRetired && patch.archived !== undefined) {
          const { archived: _archived, ...safePatch } = patch;
          if (Object.keys(safePatch).length === 0) throw httpError(409, BOT_THREAD_ARCHIVE_FORBIDDEN_MESSAGE);
          return ctx.updateThread(key, safePatch);
        }
        return ctx.updateThread(key, patch);
      },
    });
    return { matched: true, result };
  }

  if (spec.section === "gateway-sync") {
    const result = await audit.undo(id, {
      custom: async (s) => {
        const own = ctx.control.requireAccountGateway();
        const target = z.string().parse(s.accountTarget);
        const undoRes = await atAccountTarget(target, () =>
          own.withAccountTarget((storageId) => own.undoSync(z.uuid().parse(s.undoId), storageId)),
        );
        invalidateGatewayReadCache(ctx);
        bus.emit({ type: "gateway-updated", at: new Date().toISOString() });
        return undoRes;
      },
    });
    return { matched: true, result };
  }

  if (spec.section === "gateway-account") {
    const result = await audit.undo(id, {
      custom: async (s) => {
        const op = z.enum(["pool", "preferred", "alias", "order", "lock"]).parse(s.op);
        const expected = z.object({ value: z.unknown(), revision: z.string().optional() }).safeParse(s.expected);
        if (!expected.success) throw httpError(409, "历史撤销缺少变更后状态，请手动核实");
        if (typeof s.accountTarget === "string" && s.accountTarget !== (await ctx.control.resolveAccountTarget())) {
          throw httpError(409, "账号管理实例已切换，无法撤销");
        }
        if (op === "order") {
          const input = P.SetAccountOrderRequest.parse(s.input);
          const cur = await ctx.control.getAccountRouting();
          if (
            JSON.stringify(cur[input.engine].accounts.map((a) => a.user)) !== JSON.stringify(expected.data.value) ||
            !input.revision
          ) {
            throw httpError(409, "账号顺序已变化，无法撤销");
          }
          await ctx.control.setAccountOrder(input);
        } else {
          await atAccountTarget(await ctx.control.resolveAccountTarget(), () =>
            ctx.control.accountAdmin.accountAction(op, s.input, undefined, {
              expected: expected.data,
              restoreOrder: z.array(z.string()).nullish().parse(s.restoreOrder),
            }),
          );
        }
        invalidateGatewayReadCache(ctx);
        bus.emit({ type: "gateway-updated", at: new Date().toISOString() });
        return { ok: true };
      },
    });
    return { matched: true, result };
  }

  if (spec.section === "conversation-child") {
    const result = await audit.undo(id, {
      custom: async (s) => {
        const childId = z.string().parse(s.id);
        const child = db.thread(childId);
        if (isBotOwnedThread(child) && child.originKind !== "room") {
          throw httpError(409, BOT_THREAD_DELETE_FORBIDDEN_MESSAGE);
        }
        if (child.archived) {
          throw httpError(409, "子对话已归档，请先取消归档恢复后再撤销交接");
        }
        if (ctx.engine.busy(childId) || child.acpSessionId || ctx.engine.items(childId).length || child.queuedCount) {
          throw httpError(409, "子对话已有消息或运行记录，不能撤销");
        }
        if (db.threads().some((t) => t.previousThreadId === childId)) {
          throw httpError(409, "已有后续对话引用，不能撤销");
        }
        await guardThreadWorktree(ctx.engine.meta, childId, { cwd: db.project(child.projectId).cwd });
        db.sql.prepare("DELETE FROM threads WHERE thread_id=?").run(childId);
        ctx.engine.meta.remove(null, [childId]);
        ctx.engine.routeBinding.delete(childId);
        bus.emit({ type: "thread-deleted", threadId: childId });
        return { ok: true };
      },
    });
    return { matched: true, result };
  }

  return { matched: false };
}
