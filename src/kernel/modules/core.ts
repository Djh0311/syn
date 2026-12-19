import { compactThreadRuntime, isActiveThreadRuntime } from "../runtimeCatalogs";
import { ZodError } from "zod";
import {
  AlignMigrationsRequest,
  MigrationBatchError,
  MigrationDriftError,
  MigrationPreflightError,
  normalizeMigrationIds,
} from "../../shared/migrations";
import * as P from "../../shared/protocol";
import { SessionHistoryStore, assertResume, historySummary } from "../sessionHistoryStore";
import { UiMetaStore } from "../uiMetaStore";
import { OperationFailure, defineDomain } from "./domain";
import type { KernelContext, DomainRequest } from "./context";
import { runDoctorChecks } from "../doctor";
import { getAppVersion } from "../../shared/serviceUnit";
import path from "node:path";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { httpError } from "../db";
export async function handle(ctx: KernelContext, req: DomainRequest): Promise<any> {
  const { modules, machine, dir, control, baseUrl, descriptors, lastNodeStatus, nodeConfigs, tickets } = ctx;
  const { section, id, url, method, auth } = req;
  if (section === "session-history") {
    try {
      let store = histories.get(ctx);
      if (!store) { store = new SessionHistoryStore(dir); histories.set(ctx, store); }
      if (method === "GET" && !id) return store.search(url.searchParams.get("q") ?? "");
      if (method === "POST" && id === "scan") return await store.scan();
      if (method === "POST" && id && req.action === "restore") {
        const row = store.get(id), { mode, projectId, entryId } = req.data ?? {};
        if (mode !== "resume" && mode !== "summary") throw httpError(400, "恢复方式无效");
        if (mode === "resume") {
          assertResume(row.source);
          if (row.source === "syn") return ctx.updateThread(ctx.db.thread(row.sessionId).threadId, { archived: false });
          if (!row.sessionId || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(row.sessionId) || row.sessionId.includes("..") || (process.platform === "win32" && row.sessionId.includes(":"))) throw httpError(409, "原 Claude 会话标识不可用");
          const project = ctx.db.project(projectId);
          try {
            if (!row.cwd || fs.realpathSync(project.cwd) !== fs.realpathSync(row.cwd)) throw Error();
          } catch { throw httpError(409, "请选择原 Claude 会话所在项目"); }
          const existing = ctx.db.threads().find(t => t.entryId === "claude" && t.acpSessionId === row.sessionId && t.projectId === projectId);
          if (existing) return ctx.updateThread(existing.threadId, { archived: false });
        }
        const created = await req.dispatch(new URL("/api/threads", url), "POST", {
          projectId, entryId: mode === "resume" ? "claude" : entryId, title: row.title,
          ...(mode === "summary" ? { bootstrapContext: historySummary(row) } : {}),
        }, req.headers);
        if (mode === "resume") {
          const thread = ctx.db.update(created.threadId, { acpSessionId: row.sessionId });
          ctx.bus.emit({ type: "thread-updated", thread: ctx.engine.meta.thread(thread) });
          return thread;
        }
        return created;
      }
      throw httpError(404, "Not found");
    } catch (error) {
      const status = (error as { statusCode?: number; status?: number })?.statusCode ?? (error as { status?: number })?.status;
      if (error instanceof ZodError || (typeof status === "number" && status >= 400 && status < 500)) throw error;
      return new OperationFailure(httpError(500, "历史索引暂不可用，请稍后重试或重新扫描"));
    }
  }
  if (section === "ui-meta" && !id) {
    let store = uiMetaStores.get(ctx);
    if (!store) {
      store = new UiMetaStore(dir);
      uiMetaStores.set(ctx, store);
    }
    if (method === "GET") return store.read();
    if (method === "PATCH") return store.patch(req.data);
  }
  if (section === "modules" && !id && method === "GET") return modules();
  if (section === "modules" && id && req.action === "recover" && !req.sub && method === "POST")
    return req.recoverModule(id);
  if (url.pathname === "/api/doctor" && method === "GET") {
    const force = url.searchParams.get("force") === "1" || url.searchParams.get("deep") === "1";
    const fast = !force && url.searchParams.get("fast") !== "0";
    return registerPreSerializedJson(
      await runDoctorChecks({
        dataDir: dir,
        kernelUrl: baseUrl.replace("://0.0.0.0:", "://127.0.0.1:").replace("://[::]:", "://[::1]:"),
        modules: modules(),
        machine,
        entries: descriptors(),
        nodes: lastNodeStatus,
        remoteNodes: nodeConfigs()
          .filter((n) => !n.isLocal)
          .map(({ label, baseUrl, token }) => ({ label, baseUrl, ...(token ? { token } : {}) })),
        nodeTableUnobserved:
          !lastNodeStatus.length &&
          ["nodes.json", "desktop-nodes.json"].some((file) => fs.existsSync(path.join(dir, file))),
        kernelMode: control.backend.kind,
        gatewayUrl: control.ownGatewayUrl,
        mcpUrl: control.ownMcpUrl,
        userHome: control.selectorClosureOptions.userHome,
        magpieConfigDir: control.selectorClosureOptions.magpieConfigDir,
        lennyDir: control.selectorClosureOptions.lennyDir,
        accountStrategyPath: control.selectorClosureOptions.accountStrategyPath,
        magpieBin: control.selectorClosureOptions.magpieBin,
        hasInjectedCliExecutor: control.selectorClosureOptions.hasInjectedCliExecutor,
        entriesFile: ctx.entriesFile,
        entryEnvRows: ctx.liveEntryEnvRows(),
        kbDir: ctx.memory?.kbDir,
        fast,
        force,
      }),
    );
  }
  if (section === "doctor" && id === "migrations" && req.action === "align" && method === "POST") {
    const rawBody = req.data && typeof req.data === "object" && !Array.isArray(req.data) ? req.data : {};
    const queryIds = url.searchParams.get("ids");
    const parsed = AlignMigrationsRequest.parse(
      rawBody.ids !== undefined
        ? { ids: rawBody.ids }
        : queryIds !== null
          ? { ids: queryIds.split(",").map((s) => s.trim()).filter(Boolean) }
          : {},
    );
    const ids = parsed.ids ? normalizeMigrationIds(parsed.ids) : undefined;
    try {
      return await ctx.alignMigrations({
        home: control.selectorClosureOptions.userHome,
        lennyDir: control.selectorClosureOptions.lennyDir,
        ...(ids ? { ids } : {}),
      });
    } catch (error) {
      if (
        error instanceof MigrationPreflightError ||
        error instanceof MigrationDriftError ||
        error instanceof MigrationBatchError
      ) {
        throw Object.assign(httpError(409, error.message), { code: error.code });
      }
      throw error;
    }
  }
  if (section === "snapshot" && !id && method === "GET") {
    return kernelSnapshot(ctx);
  }
  if (section === "ws-ticket" && !id && method === "POST") {
    const ticket = randomUUID();
    for (const [k, v] of tickets) if (v.expiry <= Date.now()) tickets.delete(k);
    tickets.set(ticket, { tokenId: auth.tokenId, expiry: Date.now() + 30000 });
    return { ticket };
  }
  throw httpError(404, "Not found");
}

const histories = new WeakMap<KernelContext, SessionHistoryStore>();
const uiMetaStores = new WeakMap<KernelContext, UiMetaStore>();
const stops = new WeakMap<KernelContext, () => void>();
const preSerializedJson = new WeakMap<object, Buffer>();
const snapshotObjectCache = new WeakMap<
  KernelContext,
  {
    key: string;
    entriesRef: unknown;
    commandsLen: number;
    lastCmdId: string;
    value: ReturnType<typeof buildKernelSnapshot>;
  }
>();

export function getPreSerializedJson(value: unknown): Buffer | undefined {
  return value && typeof value === "object" ? preSerializedJson.get(value) : undefined;
}
export function registerPreSerializedJson<T extends object>(value: T): T {
  if (!preSerializedJson.has(value)) {
    preSerializedJson.set(value, Buffer.from(JSON.stringify(value), "utf8"));
  }
  return value;
}
const core = defineDomain("core", ["modules", "snapshot", "ws-ticket", "doctor", "ui-meta", "session-history"], handle, ctx => {
  stops.get(ctx)?.();
  let store = uiMetaStores.get(ctx);
  if (!store) {
    store = new UiMetaStore(ctx.dir);
    uiMetaStores.set(ctx, store);
  }
  const stop = store.start((threadId, key) => {
    const delivery = ctx.outbox.append({eventType: "ui-meta.snooze", title: "稍后提醒",
      body: "该回来看这条对话了", level: "info", source: "ui-meta", threadId, payload: {kind: "snooze", threadId}, dedupeKey: key});
    ctx.bus.emit({type: "notification-delivery", delivery});
  }, () => console.warn("稍后提醒检查失败，将在下一次检查重试"), 1000, () => ctx.closing);
  const cleanup = () => {
    stop();
    stops.delete(ctx);
  };
  ctx.shutdown?.signal?.addEventListener("abort", cleanup, { once: true });
  stops.set(ctx, cleanup);
});
export default core;

function buildKernelSnapshot(
  ctx: KernelContext,
  currentModules: ReturnType<KernelContext["modules"]>,
  entries: ReturnType<KernelContext["descriptors"]>,
  terminalsList: ReturnType<KernelContext["terminals"]["list"]>,
  commands: ReturnType<KernelContext["registry"]["listCommands"]>,
  pendingApprovals: ReturnType<KernelContext["engine"]["pending"]>,
) {
  const { db, machine, gavel, engine, bus, readModelIndex } = ctx;
  const cursor = { epoch: bus.epoch, seq: bus.seq };
  const computeIndexedBody = () => {
    const meta = engine.meta.read(),
      settings = engine.meta.safeSettings(),
      global = settings.defaultPermissionMode ?? "ask";
    const allThreads = db.threads();
    const roomThreadIds = new Set(allThreads.filter((t) => t.originKind === "room").map((t) => t.threadId));
    const threads = allThreads
      .filter((t) => t.originKind !== "room")
      .map((t) => engine.meta.thread(t, meta, global));
    const activeIds = new Set(threads.filter(t =>
      t.status === "running" || t.status === "waiting_approval" || t.backgroundWaiting
    ).map(t => t.threadId));
    let pendingGavels: ReturnType<typeof gavel.listTickets> = [];
    let gavelUnavailable = false;
    try {
      pendingGavels = gavel.listTickets({ status: "pending" });
    } catch (error) {
      gavelUnavailable = true;
      console.warn("快照暂时无法读取待确认操作:", error);
    }
    const touchedFilesByThread: Record<string, P.TouchedFile[]> = Object.fromEntries(
      threads.map((t) => [t.threadId, []]),
    );
    const touchedRows = db.sql
      .prepare("SELECT * FROM touched_files ORDER BY thread_id, rel_path")
      .all() as Array<Record<string, unknown>>;
    for (const rawRow of touchedRows) {
      const threadId = typeof rawRow.thread_id === "string" ? rawRow.thread_id : "";
      if (!Object.hasOwn(touchedFilesByThread, threadId)) continue;
      const file = P.TouchedFile.parse({
        ...(rawRow.run_id != null ? { runId: rawRow.run_id } : {}),
        threadId,
        relPath: rawRow.rel_path,
        action: rawRow.action,
        updatedAt: rawRow.updated_at,
      });
      touchedFilesByThread[threadId].push(file);
    }
    let workflows: P.WorkflowItem[] = [];
    try {
      if (ctx.healthy("workflows") && ctx.workflows) {
        workflows = ctx.workflows.listWorkflows().items;
      }
    } catch (error) {
      console.warn("[core] 快照暂时无法读取工作流列表:", error);
      workflows = [];
    }
    return {
      stale: gavelUnavailable,
      settings,
      threadRuntimeByThread: Object.fromEntries(
        Object.entries(meta.threads).flatMap(([id, row]) =>
          row.runtime && !roomThreadIds.has(id) ? [[id, activeIds.has(id) || isActiveThreadRuntime(row.runtime) ||
            (!row.runtime.lastOutcome && engine.hasOpenSession(id))
            ? row.runtime : compactThreadRuntime(row.runtime)]] : [],
        ),
      ),
      projects: db.projects().map((p) => engine.meta.project(p, meta, global)),
      threads,
      schedules: db.schedules(),
      tools: db.tools(),
      bots: ctx.bots ? ctx.bots.list() : db.bots(),
      workflows,
      notifications: db.notifications(),
      pendingGavels,
      touchedFilesByThread,
    };
  };
  const indexedSnapshot = readModelIndex
    ? readModelIndex.getOrCompute("snapshot", machine.machineId, computeIndexedBody)
    : undefined;
  const indexed = indexedSnapshot ? indexedSnapshot.data : computeIndexedBody();
  const visibleThreadIds = new Set(indexed.threads.map((t) => t.threadId));
  const filteredApprovals = pendingApprovals.filter((a) => {
    if (visibleThreadIds.has(a.threadId)) return true;
    try {
      return db.thread(a.threadId).originKind !== "room";
    } catch (err) {
      if ((err as { status?: number })?.status !== 404) {
        console.warn("[core] pendingApproval thread lookup failed:", a.threadId, err);
      }
      return true;
    }
  });
  return {
    machine,
    version: getAppVersion(),
    revision: readModelIndex?.getRevision("snapshot") ?? 0,
    generatedAt: new Date().toISOString(),
    ...cursor,
    modules: currentModules,
    entries,
    ...indexed,
    stale: Boolean(indexedSnapshot?.stale || indexed.stale),
    terminals: terminalsList,
    commands,
    pendingApprovals: filteredApprovals,
  };
}

export function kernelSnapshot(ctx: KernelContext) {
  const { machine, modules, descriptors, terminals, registry, engine, bus, readModelIndex } = ctx;
  const currentModules = modules();
  const entries = descriptors();
  const terminalsList = currentModules.find((m) => m.id === "terminal")?.status === "healthy" ? terminals.list() : [];
  const commands = registry.listCommands();
  const pendingApprovals = engine.pending().filter((a) => {
    try {
      return ctx.db.thread(a.threadId).originKind !== "room";
    } catch (err) {
      if ((err as { status?: number })?.status !== 404) {
        console.warn("[core] kernelSnapshot pendingApproval lookup failed:", a.threadId, err);
      }
      return true;
    }
  });
  const snapshotRev = readModelIndex?.getRevision("snapshot") ?? 0;
  const modulesSig = currentModules
    .map((m) => `${m.id}:${m.status}:${m.lastError ?? ""}:${m.degradedReason ?? ""}`)
    .join("|");
  const version = getAppVersion();
  const cacheKey = `${version}|${bus.epoch}|${bus.seq}|${snapshotRev}|${modulesSig}`;
  const lastCmdId = commands[commands.length - 1]?.commandId ?? "";
  const cached = snapshotObjectCache.get(ctx);
  if (
    cached &&
    terminalsList.length === 0 &&
    pendingApprovals.length === 0 &&
    cached.key === cacheKey &&
    cached.entriesRef === entries &&
    cached.commandsLen === commands.length &&
    cached.lastCmdId === lastCmdId &&
    cached.value.terminals.length === 0 &&
    cached.value.pendingApprovals.length === 0
  ) {
    return cached.value;
  }
  const value = buildKernelSnapshot(ctx, currentModules, entries, terminalsList, commands, pendingApprovals);
  preSerializedJson.set(value, Buffer.from(JSON.stringify(value), "utf8"));
  if (terminalsList.length === 0 && pendingApprovals.length === 0) {
    snapshotObjectCache.set(ctx, {
      key: cacheKey,
      entriesRef: entries,
      commandsLen: commands.length,
      lastCmdId,
      value,
    });
  } else {
    snapshotObjectCache.delete(ctx);
  }
  return value;
}
