import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isUnifiedConfigInitialized, readCommittedUnifiedConfig, UnifiedConfigError } from "../../infra/config/unifiedConfigStore";
import type { SharedFactRecord, UnifiedConfigCallerRole } from "../../shared/contracts/unifiedConfig";
import type { ToolRecord } from "../../shared/protocol";
import { redactSecrets } from "../../shared/redaction";
import type { KernelContext } from "../modules/context";
import { commitOrForwardSharedUnifiedConfig } from "../modules/unifiedConfigRoutes";
import { syncSharedFactsToProjects } from "./sharedFactSync";

type BridgeContext = Pick<KernelContext, "dir" | "db" | "machine" | "nodeConfigs" | "nodeStatus" | "lastNodeStatus"> & {
  toolbox?: Pick<KernelContext["toolbox"], "list">;
};

export interface PendingSharedToolOp {
  toolId: string;
  sharedFactId: string;
  action: "unshare" | "delete";
  updatedAt: string;
  toolName?: string;
}

export interface SharedToolFactChange {
  changeKind: "upsert" | "rename" | "remove";
  removalAction?: "unshare" | "delete";
  tool: ToolRecord;
  previousName?: string;
  previousAliases?: string[];
  callerRole?: UnifiedConfigCallerRole;
  headers?: Record<string, string | string[] | undefined>;
}

export interface SharedToolFactSyncOutcome {
  synced: boolean;
  factId?: string;
  revision?: number;
  reason?: string;
  status?: "synced" | "primary_writer_offline" | "skipped";
  pendingRemoval?: boolean;
  localOnly?: boolean;
  sync?: ReturnType<typeof syncSharedFactsToProjects>;
}

export function pendingSharedToolOpsPath(dataDir: string): string {
  return path.join(dataDir, "modules", "toolbox", "pending-shared-tool-ops.json");
}

function isValidPendingOp(item: unknown): item is PendingSharedToolOp {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  const row = item as Record<string, unknown>;
  return (
    typeof row.toolId === "string" &&
    row.toolId.trim().length > 0 &&
    typeof row.sharedFactId === "string" &&
    row.sharedFactId.trim().length > 0 &&
    (row.action === "unshare" || row.action === "delete") &&
    typeof row.updatedAt === "string" &&
    row.updatedAt.trim().length > 0 &&
    (row.toolName === undefined || typeof row.toolName === "string")
  );
}

export function readPendingSharedToolOps(dataDir: string): PendingSharedToolOp[] {
  const filePath = pendingSharedToolOpsPath(dataDir);
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    const rows = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && Array.isArray((parsed as { ops?: unknown }).ops)
        ? (parsed as { ops: unknown[] }).ops
        : [];
    return rows.filter(isValidPendingOp);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return [];
    console.warn("[sharedToolFactBridge] Failed to read pending shared tool ops:", err);
    return [];
  }
}

function writePendingSharedToolOps(dataDir: string, ops: PendingSharedToolOp[]): void {
  const filePath = pendingSharedToolOpsPath(dataDir);
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomUUID().slice(0, 8)}`;
  const payload = JSON.stringify({ version: 1, ops }, null, 2) + "\n";
  fs.writeFileSync(tmpPath, payload, { mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
}

export function findPendingSharedToolRemoval(dataDir: string, toolId: string): PendingSharedToolOp | undefined {
  const target = toolId.trim();
  if (!target) return undefined;
  return readPendingSharedToolOps(dataDir).find((op) => op.toolId === target);
}

export function recordPendingSharedToolRemoval(
  dataDir: string,
  op: { toolId: string; sharedFactId: string; action: "unshare" | "delete"; toolName?: string; updatedAt?: string },
): PendingSharedToolOp {
  const record: PendingSharedToolOp = {
    toolId: op.toolId.trim(),
    sharedFactId: op.sharedFactId.trim(),
    action: op.action,
    updatedAt: op.updatedAt ?? new Date().toISOString(),
    ...(op.toolName ? { toolName: op.toolName } : {}),
  };
  const existing = readPendingSharedToolOps(dataDir);
  const next = existing.filter(
    (item) => !(item.toolId === record.toolId && item.sharedFactId === record.sharedFactId),
  );
  next.push(record);
  writePendingSharedToolOps(dataDir, next);
  return record;
}

export function clearPendingSharedToolRemoval(dataDir: string, toolId: string, sharedFactId?: string): boolean {
  const existing = readPendingSharedToolOps(dataDir);
  const targetToolId = toolId.trim();
  const targetFactId = sharedFactId?.trim();
  const next = existing.filter((item) => {
    if (item.toolId !== targetToolId) return true;
    if (targetFactId && item.sharedFactId !== targetFactId) return true;
    return false;
  });
  if (next.length === existing.length) return false;
  writePendingSharedToolOps(dataDir, next);
  return true;
}

export async function syncSharedToolFactOnApprovedChange(
  ctx: BridgeContext,
  params: SharedToolFactChange,
): Promise<SharedToolFactSyncOutcome> {
  const skip = (reason: string): SharedToolFactSyncOutcome => ({ synced: false, reason, status: "skipped" });
  const { tool, changeKind } = params;
  if (tool.projectId != null) return skip("project_tool");
  if (!isUnifiedConfigInitialized(ctx.dir)) return skip("unified_config_uninitialized");
  if (!params.callerRole) return skip("caller_role_missing");
  const committed = readCommittedUnifiedConfig(ctx.dir);
  if (!committed.domains.permissions.globalConfigWriteRoles.includes(params.callerRole)) return skip("caller_role_forbidden");

  const source = "toolbox:" + tool.toolId;
  const clean = (value: string, limit: number) => redactSecrets(value).replace(/[\r\n]+/g, " ").trim().slice(0, limit);
  const slug = tool.toolId.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").slice(0, 59) ||
    createHash("sha256").update(tool.toolId).digest("hex").slice(0, 40);

  let resolvedFactId = tool.sharedFactId?.trim() || "";
  let replacedPriorFactId = false;
  let ownershipConflict = false;
  let savedRev = 0;
  try {
    const saved = await commitOrForwardSharedUnifiedConfig(ctx, {
      callerRole: params.callerRole,
      headers: params.headers,
      buildInput: (latest) => {
        const runtime = latest.domains["runtime-and-automation"];
        const existing = runtime.sharedFacts.find((fact) => fact.source === source);
        const factId = tool.sharedFactId?.trim() || existing?.id || "tool-" + slug;
        resolvedFactId = factId;
        const current = runtime.sharedFacts.find((fact) => fact.id === factId);
        if (current && current.source !== source) {
          ownershipConflict = true;
          throw new UnifiedConfigError("INVALID_CONFIG_INPUT", "共享事实标识已归属其他来源", 409);
        }
        replacedPriorFactId =
          changeKind !== "remove" &&
          runtime.sharedFacts.some((item) => item.source === source && item.id !== factId);
        const staleTerms = [...new Set([
          ...(current?.staleTerms ?? existing?.staleTerms ?? []),
          ...(params.previousName && params.previousName !== tool.name ? [params.previousName] : []),
          ...(params.previousAliases ?? []).filter((alias) => !(tool.aliases ?? []).includes(alias)),
        ].map((term) => clean(term, 80)).filter(Boolean))].slice(-24);
        const actions = Object.keys(tool.actionSchema?.actions ?? {});
        const fact: SharedFactRecord = {
          id: factId,
          name: clean(tool.name, 120),
          currentFact: clean([
            `用途 ${tool.purpose || tool.name}`,
            `别名 ${(tool.aliases ?? []).join("、") || "无"}`,
            `归属机器 ${ctx.machine.displayName} (${ctx.machine.machineId})`,
            `动作 ${actions.join("、") || "默认无参执行"}`,
          ].join("；"), 400),
          staleTerms,
          updatedAt: new Date().toISOString(),
          source,
        };
        // On remove, delete ONLY the exact requested `factId` — never wipe a newer shared fact (e.g. B)
        // that happens to share the same `source` ("toolbox:<toolId>").
        // On upsert/rename, atomically replace any prior fact from the same tool `source`.
        const sharedFacts =
          changeKind === "remove"
            ? runtime.sharedFacts.filter((item) => item.id !== factId)
            : runtime.sharedFacts.filter((item) => item.id !== factId && item.source !== source);
        if (changeKind !== "remove") sharedFacts.push(fact);
        return {
          baseRev: latest.current?.currentRev ?? 0,
          domains: { "runtime-and-automation": { ...runtime, sharedFacts } },
          summary: clean(`共享工具 ${changeKind} ${tool.name}`, 400),
        };
      },
    });
    savedRev = saved.current.currentRev;
  } catch (err) {
    if (ownershipConflict) return skip("fact_id_owned_by_another_source");
    if (err instanceof UnifiedConfigError && err.code === "PRIMARY_WRITER_OFFLINE") {
      const factId = resolvedFactId || tool.sharedFactId?.trim() || "tool-" + slug;
      if (changeKind === "remove") {
        recordPendingSharedToolRemoval(ctx.dir, {
          toolId: tool.toolId,
          sharedFactId: factId,
          action: params.removalAction ?? "unshare",
          toolName: tool.name,
        });
        return {
          synced: false,
          factId,
          reason: "primary_writer_offline",
          status: "primary_writer_offline",
          pendingRemoval: true,
          localOnly: true,
        };
      }
      return {
        synced: false,
        ...(factId ? { factId } : {}),
        reason: "primary_writer_offline",
        status: "primary_writer_offline",
        localOnly: true,
      };
    }
    throw err;
  }

  // Only clear pending removals once the primary writer has confirmed the change:
  // - On upsert/rename, the tool's latest shared fact has atomically superseded any older fact for this toolId,
  //   so clear ALL stale pending removal intents for this toolId (preventing trailing reconcile from touching the new share).
  // - On remove, clear only the specific removed sharedFactId.
  if (changeKind === "remove") {
    clearPendingSharedToolRemoval(ctx.dir, tool.toolId, resolvedFactId || undefined);
  } else {
    clearPendingSharedToolRemoval(ctx.dir, tool.toolId);
  }

  const sync = syncSharedFactsToProjects({
    dataDir: ctx.dir,
    projects: ctx.db.projects(),
    ...(changeKind === "remove" || replacedPriorFactId ? {} : { factIds: [resolvedFactId] }),
    dryRun: false,
  });
  return {
    synced: true,
    factId: resolvedFactId,
    revision: savedRev,
    status: "synced",
    pendingRemoval: false,
    localOnly: false,
    sync,
  };
}

export interface ReconcilePendingSharedToolOpsResult {
  attempted: number;
  reconciled: number;
  remaining: number;
  results: Array<{
    toolId: string;
    sharedFactId: string;
    action: "unshare" | "delete";
    outcome: SharedToolFactSyncOutcome;
  }>;
}

export async function reconcilePendingSharedToolOps(
  ctx: BridgeContext,
  opts: {
    callerRole?: UnifiedConfigCallerRole;
    headers?: Record<string, string | string[] | undefined>;
  } = {},
): Promise<ReconcilePendingSharedToolOpsResult> {
  const pending = readPendingSharedToolOps(ctx.dir);
  if (pending.length === 0) {
    return { attempted: 0, reconciled: 0, remaining: 0, results: [] };
  }
  let reconciled = 0;
  const results: ReconcilePendingSharedToolOpsResult["results"] = [];
  for (const op of pending) {
    const currentTool = ctx.toolbox?.list().find((t) => t.toolId === op.toolId);
    const activeFactId = currentTool && currentTool.projectId == null ? currentTool.sharedFactId?.trim() || "" : "";
    if (activeFactId && activeFactId === op.sharedFactId) {
      // User re-shared the tool with the exact same sharedFactId — cancel the pending removal.
      clearPendingSharedToolRemoval(ctx.dir, op.toolId, op.sharedFactId);
      results.push({
        toolId: op.toolId,
        sharedFactId: op.sharedFactId,
        action: op.action,
        outcome: {
          synced: false,
          factId: op.sharedFactId,
          reason: "superseded_by_reshare",
          status: "skipped",
          pendingRemoval: false,
          localOnly: false,
        },
      });
      continue;
    }

    if (isUnifiedConfigInitialized(ctx.dir)) {
      const committedFacts = readCommittedUnifiedConfig(ctx.dir).domains["runtime-and-automation"].sharedFacts;
      const source = "toolbox:" + op.toolId;
      const hasOldFact = committedFacts.some((fact) => fact.id === op.sharedFactId);
      const hasNewerFactForTool = committedFacts.some((fact) => fact.source === source && fact.id !== op.sharedFactId);
      if (!hasOldFact && hasNewerFactForTool) {
        // Old shared fact A was already replaced by a newer shared fact B for the same tool — retire stale removal intent.
        clearPendingSharedToolRemoval(ctx.dir, op.toolId, op.sharedFactId);
        results.push({
          toolId: op.toolId,
          sharedFactId: op.sharedFactId,
          action: op.action,
          outcome: {
            synced: false,
            factId: op.sharedFactId,
            reason: "superseded_by_new_share",
            status: "skipped",
            pendingRemoval: false,
            localOnly: false,
          },
        });
        continue;
      }
    }

    const syntheticTool: ToolRecord = {
      toolId: op.toolId,
      name: op.toolName || op.toolId,
      purpose: "",
      kind: "oneshot",
      command: "true",
      cwd: ctx.dir,
      projectId: null,
      sharedFactId: op.sharedFactId,
      status: "stopped",
      createdAt: op.updatedAt,
      updatedAt: op.updatedAt,
    };
    const outcome = await syncSharedToolFactOnApprovedChange(ctx, {
      changeKind: "remove",
      removalAction: op.action,
      tool: syntheticTool,
      callerRole: opts.callerRole ?? "main",
      headers: opts.headers,
    });
    if (outcome.synced) reconciled += 1;
    results.push({ toolId: op.toolId, sharedFactId: op.sharedFactId, action: op.action, outcome });
  }
  return {
    attempted: pending.length,
    reconciled,
    remaining: readPendingSharedToolOps(ctx.dir).length,
    results,
  };
}
