import { defineDomain } from "./domain";
import type { KernelContext, DomainRequest } from "./context";
import * as P from "../../shared/protocol";
import { httpError } from "../db";
import {
  clearPendingSharedToolRemoval,
  findPendingSharedToolRemoval,
  readPendingSharedToolOps,
  reconcilePendingSharedToolOps,
  syncSharedToolFactOnApprovedChange,
  type SharedToolFactChange,
} from "../harness/sharedToolFactBridge";
import { resolveUnifiedConfigCallerRole } from "./unifiedConfigRoutes";
import { redactSecrets } from "../../shared/redaction";

const pendingReconcileInFlight = new Set<string>();

function triggerBackgroundPendingReconcile(ctx: KernelContext): void {
  if (pendingReconcileInFlight.has(ctx.dir)) return;
  if (readPendingSharedToolOps(ctx.dir).length === 0) return;
  pendingReconcileInFlight.add(ctx.dir);
  const cleanup = () => {
    pendingReconcileInFlight.delete(ctx.dir);
  };
  void reconcilePendingSharedToolOps(ctx).then(
    cleanup,
    (error) => {
      cleanup();
      const reason = redactSecrets(error instanceof Error ? error.message : String(error));
      console.warn("[toolbox] pending shared tool op reconcile failed", reason);
    },
  );
}

async function syncSharedChange(
  ctx: KernelContext,
  req: DomainRequest,
  change: Omit<SharedToolFactChange, "callerRole" | "headers">,
) {
  const tool = change.tool;
  // Require explicit sharedFactId opt-in so ordinary local tools with aliases/schemas never mutate shared unified config.
  if (tool.projectId != null || !tool.sharedFactId?.trim()) return;
  try {
    const callerRole = resolveUnifiedConfigCallerRole(ctx, req);
    if (callerRole !== "main") return { synced: false as const, reason: "caller_not_main", status: "skipped" as const };
    const result = await syncSharedToolFactOnApprovedChange(ctx, { ...change, callerRole, headers: req.headers });
    console.info("[toolbox] sharedFactSync", tool.toolId, result);
    if (result.synced && readPendingSharedToolOps(ctx.dir).length > 0) {
      await reconcilePendingSharedToolOps(ctx, { callerRole, headers: req.headers }).catch((error) => {
        const reason = redactSecrets(error instanceof Error ? error.message : String(error));
        console.warn("[toolbox] trailing pending shared op reconcile failed", reason);
      });
    }
    return result;
  } catch (error) {
    const reason = redactSecrets(error instanceof Error ? error.message : String(error));
    console.warn("[toolbox] sharedFactSync failed", tool.toolId, reason);
    return { synced: false as const, reason };
  }
}

export async function handle(ctx: KernelContext, req: DomainRequest): Promise<any> {
  const { bus, memory, toolbox, deleting, synBin } = ctx;
  const { section, id, action, sub, method, data } = req;
  if (sub) throw httpError(404, "Not found");
  if (
    ["terminals", "tools", "schedules"].includes(section) &&
    !action &&
    ((!id && method === "POST") || (id && method === "PATCH")) &&
    deleting.has(data?.projectId)
  )
    throw httpError(409, "Project being deleted");
  if (section === "tools") {
    if (id === "discover" && !action && method === "GET")
      return toolbox.discover({ kbDir: memory?.kbDir ?? ctx.dir, synBin });
    if (!id && method === "GET") {
      triggerBackgroundPendingReconcile(ctx);
      return toolbox.list();
    }
    if (!id && method === "POST") {
      let tool = toolbox.create(P.CreateToolRequest.parse(data));
      const sharedFactSync = await syncSharedChange(ctx, req, { changeKind: "upsert", tool });
      if (sharedFactSync?.synced && !tool.sharedFactId) tool = toolbox.update(tool.toolId, { sharedFactId: sharedFactSync.factId });
      return sharedFactSync ? { ...tool, sharedFactSync } : tool;
    }
    if (id && !action && method === "PATCH") {
      const previous = toolbox.get(id);
      const pendingOp = findPendingSharedToolRemoval(ctx.dir, id);
      const patch = P.UpdateToolRequest.parse(data);
      let tool = toolbox.update(id, patch);
      const clearedSharedFact = Boolean(previous.sharedFactId?.trim()) && Object.hasOwn(patch, "sharedFactId") && !patch.sharedFactId?.trim();
      const scopedToProject = tool.projectId != null && previous.projectId == null && Boolean(previous.sharedFactId?.trim());
      const reShared = tool.projectId == null && Boolean(tool.sharedFactId?.trim());
      const retryPendingRemoval = !reShared && Boolean(pendingOp);
      const removed = scopedToProject || clearedSharedFact || retryPendingRemoval;
      if (reShared && pendingOp) {
        // Cancel any pending removal matching the exact re-shared factId immediately.
        // If a pending removal exists for an older distinct factId (e.g. A -> B), keep it until
        // `syncSharedToolFactOnApprovedChange` confirms the new share B on the primary writer,
        // which atomically replaces A and retires all stale removal intents for this toolId.
        clearPendingSharedToolRemoval(ctx.dir, id, tool.sharedFactId!.trim());
      }
      const effectiveTool =
        scopedToProject || clearedSharedFact
          ? previous
          : retryPendingRemoval && pendingOp
            ? { ...tool, projectId: null, sharedFactId: pendingOp.sharedFactId }
            : { ...tool, sharedFactId: tool.sharedFactId || previous.sharedFactId };
      const sharedFactSync = await syncSharedChange(ctx, req, {
        changeKind: removed ? "remove" : previous.name !== tool.name ? "rename" : "upsert",
        removalAction: removed ? (pendingOp?.action ?? "unshare") : undefined,
        tool: effectiveTool,
        previousName: previous.name,
        previousAliases: previous.aliases,
      });
      if (!removed && sharedFactSync?.synced && !tool.sharedFactId) tool = toolbox.update(tool.toolId, { sharedFactId: sharedFactSync.factId });
      return sharedFactSync ? { ...tool, sharedFactSync } : tool;
    }
    if (id && !action && method === "DELETE") {
      const tool = toolbox.get(id);
      const pendingOp = findPendingSharedToolRemoval(ctx.dir, id);
      await toolbox.delete(id);
      const effectiveTool = tool.sharedFactId?.trim()
        ? tool
        : pendingOp
          ? { ...tool, projectId: null, sharedFactId: pendingOp.sharedFactId }
          : tool;
      const sharedFactSync = await syncSharedChange(ctx, req, {
        changeKind: "remove",
        removalAction: "delete",
        tool: effectiveTool,
      });
      return { ok: true, ...(sharedFactSync ? { sharedFactSync } : {}) };
    }
    if (method === "POST" && action === "stop") return toolbox.stop(id);
    if (method === "POST" && (action === "start" || action === "run")) {
      const reqBody = data == null || data === "" || (typeof data === "object" && !Array.isArray(data) && !Object.keys(data).length)
        ? undefined
        : P.RunToolRequest.parse(data);
      return toolbox[action](id, reqBody);
    }
    if (action === "logs" && method === "GET") {
      toolbox.flush(id);
      return { ...toolbox.readLogs(id), epoch: bus.epoch, seq: bus.seq };
    }
  }
  throw httpError(404, "Not found");
}

export default defineDomain("toolbox", ["tools"], handle, (ctx) => {
  ctx.toolbox.init();
  triggerBackgroundPendingReconcile(ctx);
});
