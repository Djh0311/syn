import { defineDomain } from "./domain";
import type { KernelContext, DomainRequest } from "./context";
import { isReadOnlyMachine, isRenewalSyncOwner } from "../config";
import type { PassiveGatewayAccount } from "../gateway/gatewayService";
import { reconcileGatewayRenewals } from "../memory/renewalReconcile";
import { createSkillCatalog } from "../skills/skillCatalog";
import * as P from "../../shared/protocol";
import { httpError } from "../db";
export async function handle(ctx: KernelContext, req: DomainRequest): Promise<any> {
  const { publishMemory, workflows, readRenewals, renewals, syncRenewalNotifications } = ctx;
  const { section, id, action, sub, rest, method, data } = req;
  if (section === "skills") {
    if (method !== "GET") {
      throw httpError(405, "Skills 仅支持只读浏览");
    }
    if (action || sub || rest?.length) {
      throw httpError(404, "Not found");
    }
    const listActiveProjects = (): P.ProjectRecord[] => {
      let archivedProjects: Record<string, unknown> = {};
      try {
        archivedProjects = ctx.engine?.meta?.read?.().archivedProjects ?? {};
      } catch (err) {
        console.warn("[skills] 读取 conversationMeta.archivedProjects 失败，降级按 project.archived 过滤:", err);
      }
      return ctx.db.projects().filter((p) => !p.archived && !archivedProjects[p.projectId]);
    };
    const catalog = createSkillCatalog({
      machineId: ctx.machine.machineId,
      machineName: ctx.machine.displayName || ctx.machine.hostname || ctx.machine.machineId,
      listProjects: listActiveProjects,
      userHome: (ctx.control as { selectorClosureOptions?: { userHome?: string } } | undefined)?.selectorClosureOptions
        ?.userHome,
    });
    if (!id) return catalog.listSkills();
    return catalog.readSkillDetail(decodeURIComponent(id));
  }
  if (section === "workflows" && !action && !sub) {
    if (!id && method === "GET") {
      await ctx
        .ensureKbMirrorFresh?.({ waitBudgetMs: 1200 })
        .catch((err) => console.warn("workflows 读取前同步降级:", err));
      return workflows.listWorkflows();
    }
    let result: P.WorkflowsPayload;
    if (!id && method === "POST") result = workflows.createWorkflow(P.CreateWorkflowRequest.parse(data));
    else if (id && method === "PATCH")
      result = workflows.updateWorkflow(id, P.UpdateWorkflowRequest.parse(data));
    else if (id && method === "DELETE") result = workflows.deleteWorkflow(id);
    else throw httpError(404, "Not found");
    publishMemory("workflows");
    return result;
  }
  if (section === "renewals" && !sub) {
    if (!id && method === "GET") {
      void Promise.resolve(ctx.ensureKbMirrorFresh?.({ waitBudgetMs: 1200 }))
        .then((syncRes) => {
          const r = syncRes as { fresh?: boolean; error?: string } | undefined;
          if (r && r.fresh === false && r.error) {
            console.warn("renewals 后台镜像同步告警:", r.error);
          }
        })
        .catch((err) => console.warn("renewals 后台镜像同步降级:", err));
      return readRenewals();
    }
    if (id === "reconcile-gateway" && !action && method === "POST") {
      const body = P.ReconcileGatewayRenewalsRequest.parse(data ?? {});
      const gw = ctx.gateway as { listPassiveAccountsForReconcile?: () => Promise<PassiveGatewayAccount[]> } | undefined;
      const accounts =
        typeof gw?.listPassiveAccountsForReconcile === "function"
          ? await gw.listPassiveAccountsForReconcile()
          : [];
      const reconciled = reconcileGatewayRenewals({
        store: renewals,
        accounts,
        includeFree: body.includeFree,
        resyncIgnored: body.resyncIgnored,
      });
      if (reconciled.reconcile.createdCount > 0) {
        const kbSync = await ctx.memory?.flushPending?.();
        syncRenewalNotifications();
        publishMemory("renewals-reconcile", true);
        if (kbSync && kbSync.status !== "skipped") {
          reconciled.kbSync = kbSync;
        }
      }
      return P.ReconcileGatewayRenewalsResponse.parse(reconciled);
    }
    let result: P.RenewalsPayload;
    if (!id && method === "POST") result = renewals.create(P.CreateRenewalRequest.parse(data));
    else if (id === "seed" && !action && method === "POST") result = renewals.seed();
    else if (id && !action && method === "PATCH")
      result = renewals.update(id, P.UpdateRenewalRequest.parse(data));
    else if (id && !action && method === "DELETE") result = renewals.delete(id);
    else if (id && action === "mark-renewed" && method === "POST")
      result = renewals.renew(id, P.MarkRenewedRequest.parse(data));
    else throw httpError(404, "Not found");
    const kbSync = await ctx.memory?.flushPending?.();
    syncRenewalNotifications();
    publishMemory("renewals", true);
    return kbSync && kbSync.status !== "skipped" ? { ...result, kbSync } : result;
  }
  throw httpError(404, "Not found");
}

export default defineDomain("workflows", ["workflows", "renewals", "skills"], handle, init);

function init(ctx: KernelContext) {
  ctx.initializeMarkdown();
  const id = "workflows";
  const { jobs, syncRenewalNotifications } = ctx;
  jobs.registerHandler("renewals.sync", () =>
    ctx.guard(id, () => {
      syncRenewalNotifications();
    }),
  );
  const canRunDaily = () => isRenewalSyncOwner(ctx.dir, ctx.machine) && !isReadOnlyMachine(ctx.dir);
  const daily = () => {
    if (!canRunDaily()) return;
    return jobs.enqueue({ kind: "renewals.sync", dedupeKey: "renewals:" + new Date().toLocaleDateString("en-CA") });
  };
  if (canRunDaily()) {
    daily();
    jobs.registerPeriodic({ id: "renewals.daily", intervalMs: 60000, run: () => ctx.guard(id, daily) });
  }
}
