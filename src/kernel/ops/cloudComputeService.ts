import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { evaluateProjectSensitivity } from "../../shared/projectSensitivity";
import { isSensitiveLexicalPath } from "../../shared/sensitivePaths";
import type { CloudComputeTasksQuery, CloudTaskDispatchRequest, CloudTaskFinishRequest, CloudTaskRecord, CloudProviderKind } from "../../shared/contracts/cloudCompute";
import { CloudArtifactEntry, CloudTaskDispatchRequest as DispatchSchema, CloudTaskFinishRequest as FinishSchema } from "../../shared/contracts/cloudCompute";
import { isCredentialPath, redactSecrets } from "./opsSanitizeGuard";
import * as L from "./cloudTaskLedger";
import * as A from "./cloudComputeAdapters";
import type { CloudAdapterDeps } from "./cloudComputeAdapters";
import { inspectG4InstancesPayload, parseG4JobStatusPayload, executeCloudG4Call } from "./cloudComputeAdapters";
import type { G4CallRequest } from "../../shared/protocol";

export interface CloudComputeContext extends CloudAdapterDeps {
  kbDir?: string | null;
  resolveProject(projectId: string): { cwd: string; name?: string };
  resolveThread(threadId: string): { threadId: string; projectId: string } | null;
  isThreadSensitive(threadId: string): boolean;
}
const now = () => new Date().toISOString();
const failure = (message: string, statusCode = 400) => Object.assign(new Error(message), { statusCode, status: statusCode });
const ACTIVE = new Set(["running", "uncertain"]);
const TERMINAL_JOB_RE = /^(done|complete|completed|succeeded|success|failed|error|errored|cancelled|canceled|killed|exited)$/;
const NON_CONSUMING_INSTANCE_RE = /^(terminated|stopped|deleted|exited|shutdown|off)$/;
function inside(candidate: string, base: string): boolean { const rel = path.relative(base, candidate); return rel === "" || (!rel.startsWith(".." + path.sep) && rel !== ".." && !path.isAbsolute(rel)); }
function hasSensitivePath(target: string): boolean {
  return isSensitiveLexicalPath(target, { projectScoped: false, includeCredentialDirNames: true }) || isCredentialPath(target);
}
function resolveRealPathOrAncestor(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  let cursor = resolved;
  const tail: string[] = [];
  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) return resolved;
    tail.unshift(path.basename(cursor));
    cursor = parent;
  }
  const realBase = fs.realpathSync(cursor);
  return tail.length ? path.join(realBase, ...tail) : realBase;
}
function securePath(raw: string, roots: string[], mustExist: boolean, label: string): string {
  A.assertCloudPath(raw, label); const resolved = path.resolve(raw);
  if (hasSensitivePath(resolved)) throw failure(label + " 不允许指向凭据目录或敏感文件", 403);
  const realRoots = roots.map((root) => resolveRealPathOrAncestor(root));
  if (!roots.map((root) => path.resolve(root)).some((root) => inside(resolved, root))) throw failure(label + " 必须位于项目目录或任务产物目录内", 403);
  if (mustExist) {
    let actual: string;
    try { actual = fs.realpathSync(resolved); } catch (err) { throw failure(label + " 不存在或无法解析：" + (err instanceof Error ? err.message : String(err))); }
    if (hasSensitivePath(actual)) throw failure(label + " 真实路径指向凭据目录或敏感文件", 403);
    if (!realRoots.some((root) => inside(actual, root))) throw failure(label + " 符号链接越出允许目录", 403);
    return actual;
  }
  const actualOrPlanned = resolveRealPathOrAncestor(resolved);
  if (hasSensitivePath(actualOrPlanned)) throw failure(label + " 真实路径指向凭据目录或敏感文件", 403);
  if (!realRoots.some((root) => inside(actualOrPlanned, root))) throw failure(label + " 符号链接越出允许目录", 403);
  return resolved;
}
function assertSafeOutboundTree(dir: string, allowedRoots: string[], kbDir: string | null | undefined, skipGitDir: boolean): void {
  const realKb = kbDir && fs.existsSync(kbDir) ? fs.realpathSync(kbDir) : kbDir ? path.resolve(kbDir) : null;
  const visited = new Set<string>();
  const walk = (current: string) => {
    const realCurrent = fs.realpathSync(current);
    if (visited.has(realCurrent)) return;
    visited.add(realCurrent);
    if (hasSensitivePath(realCurrent) || (realKb && inside(realCurrent, realKb))) throw failure("推送目录包含敏感或知识库路径，拒绝外发", 403);
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.name === ".git") {
        if (skipGitDir) continue;
        throw failure("InstaBox 推送目录不允许包含 .git 目录，请指定纯净子目录", 403);
      }
      const full = path.join(current, entry.name);
      if (hasSensitivePath(full)) throw failure("推送目录包含凭据或敏感文件，拒绝外发：" + entry.name, 403);
      const lst = fs.lstatSync(full);
      if (lst.isSymbolicLink()) {
        let targetReal: string;
        try { targetReal = fs.realpathSync(full); } catch (err) { throw failure("推送目录包含无法解析的符号链接，拒绝外发：" + (err instanceof Error ? err.message : String(err)), 403); }
        if (!allowedRoots.some((root) => inside(targetReal, root)) || hasSensitivePath(targetReal) || (realKb && inside(targetReal, realKb))) {
          throw failure("推送目录包含越界或敏感符号链接，拒绝外发：" + entry.name, 403);
        }
        if (fs.statSync(targetReal).isDirectory()) walk(targetReal);
      } else if (lst.isDirectory()) {
        walk(full);
      }
    }
  };
  walk(dir);
}
function assertExternalAllowed(input: Pick<CloudTaskDispatchRequest, "externalTransferApproved" | "projectId" | "threadId">, ctx: CloudComputeContext) {
  if (input.externalTransferApproved !== true) throw failure("必须明确批准向外部云服务传输数据", 403);
  const project = ctx.resolveProject(input.projectId);
  if (!project?.cwd || !fs.existsSync(project.cwd)) throw failure("项目目录不存在，禁止外发", 403);
  const thread = ctx.resolveThread(input.threadId);
  if (!thread || thread.projectId !== input.projectId) throw failure("线程不存在或不属于指定项目，禁止外发", 403);
  const realCwd = fs.realpathSync(project.cwd);
  if ([project.cwd, realCwd].some(projectCwd => evaluateProjectSensitivity({
    dataDir: ctx.dataDir, projectName: project.name, projectCwd, kbDir: ctx.kbDir,
  }).sensitive) || ctx.isThreadSensitive(input.threadId)) {
    throw failure("敏感项目或线程禁止外发", 403);
  }
  return { ...project, realCwd };
}
function parseTextBoxRows(raw: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const line of raw.replace(/\x1b\[[0-9;]*m/g, "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
    if (/^[-─━═\s+|]+$/.test(line) || /^(?:no\s+boxes|none|empty|暂无|没有)/i.test(line)) continue;
    const cols = line.split(/\s{2,}|\t+/).map((c) => c.trim()).filter(Boolean);
    const parts = cols.length >= 2 ? cols : line.split(/\s+/).filter(Boolean);
    if (parts.length < 2) continue;
    if (/^(?:name|box|id)$/i.test(parts[0]!) && /^(?:status|state)$/i.test(parts[1]!)) continue;
    out.push({ name: parts[0], status: parts[1], id: parts[2] ?? parts[0] });
  }
  return out;
}
function parseRows(raw: string, allowTextFallback = false): Record<string, unknown>[] {
  try {
    const parsed: unknown = JSON.parse(raw); const root = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
    const rows = Array.isArray(parsed) ? parsed : root.boxes ?? root.instances ?? root.jobs ?? root.items ?? root.data ?? [];
    return Array.isArray(rows) ? rows.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object" && !Array.isArray(item))) : [];
  } catch (err) { void err; return allowTextFallback ? parseTextBoxRows(raw) : []; }
}
function inspectInstaboxJobs(raw: string): { valid: boolean; hasActiveOther: boolean; jobs: Record<string, unknown>[] } {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch (err) { void err; return { valid: false, hasActiveOther: true, jobs: [] }; }
  const root = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  const rawList = Array.isArray(parsed) ? parsed : root && ["jobs", "items", "data"].some((k) => Array.isArray(root[k])) ? (root.jobs ?? root.items ?? root.data) : null;
  if (!Array.isArray(rawList)) return { valid: false, hasActiveOther: true, jobs: [] };
  if (rawList.some((item) => !item || typeof item !== "object" || Array.isArray(item))) {
    return { valid: false, hasActiveOther: true, jobs: [] };
  }
  const jobs = rawList as Record<string, unknown>[];
  const hasActiveOther = jobs.some((row) => !TERMINAL_JOB_RE.test(rowStatus(row)));
  return { valid: true, hasActiveOther, jobs };
}
function matchesRow(row: Record<string, unknown>, target: string): boolean {
  return [row.id, row.name, row.boxId, row.box_id].some((v) => typeof v === "string" && v === target);
}
function rowAliases(row: Record<string, unknown>): string[] {
  const out = new Set<string>();
  for (const cand of [row.id, row.boxId, row.box_id, row.name]) {
    if (typeof cand === "string" && cand.trim()) out.add(cand.trim());
  }
  return [...out];
}
function canonicalRowId(row: Record<string, unknown>, fallback: string): string {
  for (const cand of [row.id, row.boxId, row.box_id, row.name]) {
    if (typeof cand === "string" && A.isSafeCloudCliPath(cand.trim())) return cand.trim();
  }
  return fallback;
}
function rowStatus(row: Record<string, unknown>): string { return String(row.status ?? row.state ?? row.phase ?? "unknown").toLowerCase(); }
const targetAliasCache = new Map<string, Set<string>>();
function rememberTargetAliases(dataDir: string, provider: CloudProviderKind, canonicalId: string, aliases: readonly string[]): void {
  const key = targetKey(dataDir, provider, canonicalId);
  let set = targetAliasCache.get(key);
  if (!set) { set = new Set<string>(); targetAliasCache.set(key, set); }
  set.add(canonicalId);
  for (const alias of aliases) set.add(alias);
}
function knownTargetAliases(dataDir: string, provider: CloudProviderKind, target: string): string[] {
  const out = new Set<string>([target]);
  const direct = targetAliasCache.get(targetKey(dataDir, provider, target));
  if (direct) for (const a of direct) out.add(a);
  const prefix = `${path.resolve(dataDir)}\0${provider}\0`;
  for (const [k, aliases] of targetAliasCache) {
    if (k.startsWith(prefix) && aliases.has(target)) for (const a of aliases) out.add(a);
  }
  return [...out];
}
async function checkBox(provider: "simular_box" | "instabox", target: string, ctx: CloudComputeContext): Promise<{ online: boolean; canonicalId: string; aliases: string[] }> {
  const res = provider === "simular_box" ? await A.listSimularBoxes(ctx.dataDir, ctx) : await A.listInstaboxSandboxes(ctx.dataDir, ctx);
  if (!res.ok) return { online: false, canonicalId: target, aliases: [target] };
  const row = parseRows(res.stdout, provider === "simular_box").find((item) => matchesRow(item, target));
  if (!row || /offline|unreachable|missing|deleted|error/.test(rowStatus(row))) return { online: false, canonicalId: target, aliases: [target] };
  const canonicalId = canonicalRowId(row, target);
  const aliases = rowAliases(row);
  rememberTargetAliases(ctx.dataDir, provider, canonicalId, aliases);
  return { online: true, canonicalId, aliases };
}
function ensureNotLocal(target: string | undefined, label: string): string {
  if (!target || target === "local") throw failure(label + " 必须指定非本机云目标", 403);
  return A.assertCloudToken(target, label);
}
function safeTaskSlug(taskId: string): string {
  const clean = taskId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 40) || "task";
  const digest = createHash("sha256").update(taskId).digest("hex").slice(0, 8);
  return `${clean}-${digest}`;
}
function summaryCommand(input: CloudTaskDispatchRequest): string {
  const raw = input.command ? input.command : input.prompt ? `g4_prompt:${input.profile ?? input.pool ?? "default"}` : input.profile ?? "cloud_task";
  return redactSecrets(raw).replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 200) || "cloud_task";
}
function newArtifactDir(base: string, taskId: string): string {
  fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  const slug = safeTaskSlug(taskId); let candidate = path.join(base, `${slug}-${Date.now()}`); let n = 0;
  while (fs.existsSync(candidate)) candidate = path.join(base, `${slug}-${Date.now()}-${++n}`);
  fs.mkdirSync(candidate, { recursive: true, mode: 0o700 }); return candidate;
}
function hasAnyFile(dir: string): boolean {
  if (!fs.existsSync(dir)) return false;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isFile()) return true;
    if (entry.isDirectory() && hasAnyFile(path.join(dir, entry.name))) return true;
  }
  return false;
}
function assertNonEmptyDir(dir: string, label: string): void {
  if (!hasAnyFile(dir)) throw failure(label + "：拉取后本地产物目录不含任何文件", 502);
}
function artifact(taskId: string, dir: string, role: "latest" | "previous" | "review", summary?: string) {
  const st = fs.statSync(dir);
  return CloudArtifactEntry.parse({ id: `${safeTaskSlug(taskId)}-${randomUUID().slice(0, 8)}`, role, path: dir, sizeBytes: st.isFile() ? st.size : undefined, storage: "work_machine", summary, createdAt: now() });
}
function g4Request(input: CloudTaskDispatchRequest, taskId: string, action: G4CallRequest["action"] = "submit"): G4CallRequest {
  const pool = input.pool ?? (input.target && input.target !== "default" ? input.target : undefined);
  return {
    action,
    ...(pool ? { pool: A.assertCloudToken(pool, "pool") } : {}),
    ...(input.profile ? { profile: A.assertCloudToken(input.profile, "profile") } : {}),
    ...(input.prompt ? { prompt: input.prompt } : {}),
    clientId: taskId, projectId: input.projectId, threadId: input.threadId, externalTransferApproved: true,
  };
}
const targetOpChains = new Map<string, Promise<unknown>>();
const targetIdleMarks = new Set<string>();
function targetKey(dataDir: string, provider: CloudProviderKind, target: string): string { return `${path.resolve(dataDir)}\0${provider}\0${target}`; }
function serializeTargetOp<T>(dataDir: string, provider: CloudProviderKind, target: string, fn: () => Promise<T>): Promise<T> {
  const key = targetKey(dataDir, provider, target);
  const prev = targetOpChains.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  targetOpChains.set(key, next);
  const cleanup = () => { if (targetOpChains.get(key) === next) targetOpChains.delete(key); };
  next.then(cleanup, cleanup);
  return next;
}
async function maybeReclaimBox(task: CloudTaskRecord, ctx: CloudComputeContext): Promise<CloudTaskRecord> {
  return serializeTargetOp(ctx.dataDir, task.provider, task.target, async () => {
    const key = targetKey(ctx.dataDir, task.provider, task.target);
    const aliases = knownTargetAliases(ctx.dataDir, task.provider, task.target);
    const activeOthers = L.withCloudTargetLock(ctx.dataDir, task.provider, task.target, () => L.countActiveCloudTasksOnTarget(ctx.dataDir, task.provider, task.target, task.taskId, aliases));
    if (activeOthers > 0) return L.updateCloudTask(ctx.dataDir, task.taskId, (row) => ({ ...row, reclaimed: false, reclaimNote: "kept_alive_other_tasks", updatedAt: now() }));
    if (targetIdleMarks.has(key)) return L.updateCloudTask(ctx.dataDir, task.taskId, (row) => ({ ...row, reclaimed: true, reclaimNote: "box_already_slept", updatedAt: now() }));
    try {
      await A.sleepSimularBox(ctx.dataDir, task.target, ctx);
      targetIdleMarks.add(key);
      return L.updateCloudTask(ctx.dataDir, task.taskId, (row) => ({ ...row, reclaimed: true, reclaimNote: "box_slept", updatedAt: now() }));
    } catch (err) {
      return L.updateCloudTask(ctx.dataDir, task.taskId, (row) => ({ ...row, reclaimed: false, reclaimNote: "reclaim_failed: " + (err instanceof Error ? err.message : String(err)).slice(0, 240), updatedAt: now() }));
    }
  });
}
async function maybeReclaimInstabox(task: CloudTaskRecord, ctx: CloudComputeContext): Promise<CloudTaskRecord> {
  return serializeTargetOp(ctx.dataDir, task.provider, task.target, async () => {
    const key = targetKey(ctx.dataDir, task.provider, task.target);
    const aliases = knownTargetAliases(ctx.dataDir, task.provider, task.target);
    const activeOthers = L.withCloudTargetLock(ctx.dataDir, task.provider, task.target, () => L.countActiveCloudTasksOnTarget(ctx.dataDir, task.provider, task.target, task.taskId, aliases));
    if (activeOthers > 0) return L.updateCloudTask(ctx.dataDir, task.taskId, (row) => ({ ...row, reclaimed: false, reclaimNote: "kept_alive_other_tasks", updatedAt: now() }));
    if (targetIdleMarks.has(key)) return L.updateCloudTask(ctx.dataDir, task.taskId, (row) => ({ ...row, reclaimed: true, reclaimNote: "sandbox_already_suspended", updatedAt: now() }));
    try {
      const jobs = await A.listInstaboxJobs(ctx.dataDir, task.target, ctx);
      if (!jobs.ok) return L.updateCloudTask(ctx.dataDir, task.taskId, (row) => ({ ...row, reclaimed: false, reclaimNote: "kept_alive_remote_jobs_unconfirmed", updatedAt: now() }));
      const inspected = inspectInstaboxJobs(jobs.stdout);
      if (!inspected.valid || inspected.hasActiveOther) {
        const ownStillActive = inspected.valid && task.remoteJobId && inspected.jobs.some((j) => String(j.jobId ?? j.job_id ?? j.id ?? "") === task.remoteJobId && !TERMINAL_JOB_RE.test(rowStatus(j)));
        return L.updateCloudTask(ctx.dataDir, task.taskId, (row) => ({
          ...row,
          ...(ownStillActive && row.status === "cancelled" ? { status: "uncertain" as const } : {}),
          reclaimed: false,
          reclaimNote: ownStillActive ? "cancel_remote_job_still_active" : inspected.valid ? "kept_alive_remote_jobs" : "kept_alive_remote_jobs_unconfirmed",
          updatedAt: now(),
        }));
      }
      await A.suspendInstaboxSandbox(ctx.dataDir, task.target, ctx);
      targetIdleMarks.add(key);
      return L.updateCloudTask(ctx.dataDir, task.taskId, (row) => ({ ...row, reclaimed: true, reclaimNote: "sandbox_suspended", updatedAt: now() }));
    } catch (err) {
      return L.updateCloudTask(ctx.dataDir, task.taskId, (row) => ({ ...row, reclaimed: false, reclaimNote: "reclaim_failed: " + (err instanceof Error ? err.message : String(err)).slice(0, 240), updatedAt: now() }));
    }
  });
}
async function maybeReclaim(task: CloudTaskRecord, ctx: CloudComputeContext) { return task.provider === "simular_box" ? maybeReclaimBox(task, ctx) : task.provider === "instabox" ? maybeReclaimInstabox(task, ctx) : task; }
async function checkG4Reclaim(task: CloudTaskRecord, ctx: CloudComputeContext, activeNote: string): Promise<CloudTaskRecord> {
  const instances = await executeCloudG4Call({ action: "instances" }, ctx);
  const inspected = instances.ok ? inspectG4InstancesPayload(instances.data) : { valid: false, instances: [], unmanagedCount: 0 };
  if (!instances.ok || !inspected.valid) {
    return L.updateCloudTask(ctx.dataDir, task.taskId, (row) => ({ ...row, reclaimed: false, reclaimNote: "consumption_unconfirmed", updatedAt: now() }));
  }
  const active = inspected.unmanagedCount > 0 || inspected.instances.some((item) => !NON_CONSUMING_INSTANCE_RE.test(String(item.status).toLowerCase()) || item.managed === false);
  return L.updateCloudTask(ctx.dataDir, task.taskId, (row) => ({ ...row, reclaimed: !active, reclaimNote: active ? activeNote : "gateway_idle_reclaim", updatedAt: now() }));
}

export async function dispatchCloudTask(raw: CloudTaskDispatchRequest, ctx: CloudComputeContext) {
  const input = DispatchSchema.parse(raw); const project = assertExternalAllowed(input, ctx);
  const taskId = A.assertCloudToken(input.taskId ?? randomUUID(), "taskId");
  if (input.pool) A.assertCloudToken(input.pool, "pool");
  if (input.profile) A.assertCloudToken(input.profile, "profile");
  if (input.remoteWorkDir) A.assertCloudPath(input.remoteWorkDir, "remoteWorkDir");
  if (input.pullRemotePath) A.assertCloudPath(input.pullRemotePath, "pullRemotePath");
  let provider = input.provider;
  if (provider === "g4_colab" && input.target && input.target !== "default" && input.pool && input.target !== input.pool) {
    throw failure("G4 目标与 pool 参数冲突，请保持一致", 400);
  }
  let target = ensureNotLocal(provider === "g4_colab" ? (input.pool ?? input.target) : input.target, "target"); let switchedFrom: string | undefined;
  if (provider === "g4_colab") { if (!input.prompt) throw failure("G4 Colab 任务必须提供 prompt", 400); }
  else if (!input.command) throw failure((provider === "simular_box" ? "Simular Box" : "InstaBox") + " 任务必须提供 command", 400);
  const projectRoot = project.realCwd; const artifactRoot = path.join(ctx.dataDir, "cloud-artifacts", safeTaskSlug(taskId));
  const paths = [projectRoot, artifactRoot];
  const pushDir = input.pushDir ? securePath(input.pushDir, [projectRoot], true, "pushDir") : undefined;
  const pullBase = input.pullLocalDir ? securePath(input.pullLocalDir, paths, false, "pullLocalDir") : undefined;
  if (provider !== "g4_colab") {
    const checked = await checkBox(provider, target, ctx);
    if (checked.online) {
      target = checked.canonicalId;
    } else {
      if (input.pinTarget) throw failure("指定云盒不可达，已按固定目标策略停止", 503);
      if (!input.fallbackProvider || !input.fallbackTarget) throw failure("指定云盒不存在或不可达", 503);
      const previous = L.getCloudTask(ctx.dataDir, taskId);
      if (previous && ACTIVE.has(previous.status)) throw failure("任务仍在原目标运行，拒绝切换", 409);
      const fallback = ensureNotLocal(input.fallbackTarget, "fallbackTarget");
      const fbCheck = await checkBox(input.fallbackProvider, fallback, ctx);
      if (!fbCheck.online) throw failure("备选云盒不存在或不可达", 503);
      switchedFrom = provider + ":" + target; provider = input.fallbackProvider; target = fbCheck.canonicalId;
    }
    if (pushDir) assertSafeOutboundTree(pushDir, [projectRoot], ctx.kbDir, provider === "simular_box");
  } else {
    const probe = await executeCloudG4Call({ action: "describe" }, ctx);
    if (!probe.ok) {
      const fallbackProbe = await executeCloudG4Call({ action: "status" }, ctx);
      if (!fallbackProbe.ok) throw failure("G4 网关不可达", 503);
    }
  }
  const remoteWorkDir = provider === "g4_colab" ? null : (input.remoteWorkDir ?? `/workspace/.syn-tasks/${safeTaskSlug(taskId)}`);
  const time = now();
  const baseRecord: CloudTaskRecord = { taskId, provider, target, ...(switchedFrom ? { switchedFrom } : {}), remoteWorkDir, projectId: input.projectId, threadId: input.threadId, status: "running", clientId: taskId, commandSummary: summaryCommand(input), pinTarget: input.pinTarget ?? false, externalTransferApproved: true, reclaimed: false, artifacts: [], technicalAcceptance: "pending", userAdoption: "pending", createdAt: time, updatedAt: time };
  let task: CloudTaskRecord;
  if (provider === "g4_colab") {
    task = L.createCloudTask(ctx.dataDir, baseRecord);
  } else {
    task = await serializeTargetOp(ctx.dataDir, provider, target, async () => {
      targetIdleMarks.delete(targetKey(ctx.dataDir, provider, target));
      const created = L.createCloudTask(ctx.dataDir, baseRecord);
      try {
        if (provider === "simular_box") await A.wakeSimularBox(ctx.dataDir, target, ctx);
        else await A.wakeInstaboxSandbox(ctx.dataDir, target, ctx);
        return created;
      } catch (err) {
        const isTimeout = Boolean((err as { result?: { timedOut?: boolean } })?.result?.timedOut);
        L.updateCloudTask(ctx.dataDir, taskId, (row) => {
          if (!ACTIVE.has(row.status)) return row;
          return isTimeout
            ? { ...row, status: "uncertain", error: "云盒唤醒超时，状态未确认", updatedAt: now() }
            : { ...row, status: "failed", error: (err instanceof Error ? err.message : String(err)).slice(0, 2000), updatedAt: now(), finishedAt: now() };
        });
        throw err;
      }
    });
  }
  const latestAfterWake = L.getCloudTask(ctx.dataDir, taskId);
  if (!latestAfterWake || !ACTIVE.has(latestAfterWake.status)) {
    return { ok: false, task: latestAfterWake ?? task, summary: "任务已在执行前终止，跳过远端命令" };
  }
  const execCtx: CloudComputeContext = { ...ctx, timeoutMs: input.timeoutSec ? input.timeoutSec * 1000 : (ctx.timeoutMs ?? 600_000) };
  try {
    let stdout = ""; let stderr = ""; let exitCode: number | null = 0; let timedOut = false;
    if (provider === "simular_box") {
      if (pushDir) await A.pushSimularDir(ctx.dataDir, target, pushDir, remoteWorkDir!, ctx);
      const beforeExec = L.getCloudTask(ctx.dataDir, taskId);
      if (!beforeExec || !ACTIVE.has(beforeExec.status)) return { ok: false, task: beforeExec ?? task, summary: "任务已在执行前终止，跳过远端命令" };
      const res = await A.execSimularBox(ctx.dataDir, target, input.command!, input.args, execCtx, remoteWorkDir!); stdout = res.stdout; stderr = res.stderr; exitCode = res.code; timedOut = Boolean(res.timedOut);
    } else if (provider === "instabox") {
      if (pushDir) await A.pushInstaboxDir(ctx.dataDir, target, pushDir, remoteWorkDir!, ctx);
      const beforeExec = L.getCloudTask(ctx.dataDir, taskId);
      if (!beforeExec || !ACTIVE.has(beforeExec.status)) return { ok: false, task: beforeExec ?? task, summary: "任务已在执行前终止，跳过远端命令" };
      const res = await A.execInstabox(ctx.dataDir, target, input.command!, input.args, input.background ?? false, execCtx, remoteWorkDir!, input.timeoutSec);
      stdout = res.result.stdout; stderr = res.result.stderr; exitCode = res.result.code; timedOut = Boolean(res.result.timedOut);
      if (input.background) {
        task = L.updateCloudTask(ctx.dataDir, taskId, (row) => (ACTIVE.has(row.status) ? { ...row, remoteJobId: res.result.ok ? (res.jobId ?? null) : null, status: res.result.ok && res.jobId ? "running" : "uncertain", updatedAt: now(), error: res.result.ok && res.jobId ? undefined : "后台任务响应未确认 jobId" } : row));
        return { ok: task.status === "running", task, stdout, stderr, exitCode, summary: task.status === "running" ? "InstaBox 后台任务已提交" : "提交结果不确定，已留待对账" };
      }
    } else {
      const res = await executeCloudG4Call(g4Request(input, taskId), execCtx);
      stdout = res.raw; stderr = res.stderr ?? ""; exitCode = res.exitCode;
      let remoteJobId = res.ok ? parseG4JobStatusPayload(res.data, taskId).remoteJobId : undefined;
      let status: CloudTaskRecord["status"] = res.ok && remoteJobId ? "running" : "uncertain";
      if (!remoteJobId) {
        const queue = await executeCloudG4Call({ action: "queue", clientId: taskId }, ctx);
        const found = queue.ok ? parseG4JobStatusPayload(queue.data, taskId) : { status: "uncertain", remoteJobId: undefined };
        if (queue.ok && found.remoteJobId) {
          remoteJobId = found.remoteJobId;
          status = "running";
        }
      }
      task = L.updateCloudTask(ctx.dataDir, taskId, (row) => (ACTIVE.has(row.status) ? { ...row, remoteJobId: remoteJobId ?? null, status, error: status === "uncertain" ? "提交后未能确认远端 jobId" : undefined, updatedAt: now() } : row));
      return { ok: task.status === "running", task, stdout, stderr, exitCode, summary: task.status === "running" ? "G4 Colab 任务已提交" : "G4 提交状态不确定，已留待对账" };
    }
    if (timedOut) {
      task = L.updateCloudTask(ctx.dataDir, taskId, (row) => (ACTIVE.has(row.status) ? { ...row, status: "uncertain", error: "云端命令超时，远端状态未确认", updatedAt: now() } : row));
      return { ok: false, task, stdout, stderr, exitCode, summary: "云端命令超时，已标记 uncertain 等待核实，未盲目回收" };
    }
    const newArtifacts: CloudTaskRecord["artifacts"] = [];
    if (input.pullRemotePath) {
      const dir = newArtifactDir(pullBase ?? artifactRoot, taskId);
      if (provider === "simular_box") await A.pullSimularPath(ctx.dataDir, target, input.pullRemotePath, dir, ctx);
      else await A.pullInstaboxPath(ctx.dataDir, target, input.pullRemotePath, dir, ctx);
      assertNonEmptyDir(dir, "产物拉取失败");
      newArtifacts.push(artifact(taskId, dir, "latest"));
    }
    task = L.updateCloudTask(ctx.dataDir, taskId, (row) => {
      const mergedArtifacts = newArtifacts.length ? [...row.artifacts, ...newArtifacts] : row.artifacts;
      if (!ACTIVE.has(row.status)) return { ...row, artifacts: mergedArtifacts, updatedAt: now() };
      return { ...row, status: exitCode === 0 ? "completed" : "failed", artifacts: mergedArtifacts, updatedAt: now(), finishedAt: now(), ...(exitCode === 0 ? {} : { error: stderr || "云端命令失败" }) };
    });
    if (!ACTIVE.has(task.status)) task = await maybeReclaim(task, ctx);
    return { ok: task.status === "completed", task, stdout, stderr, exitCode, summary: task.status === "completed" ? "云任务已完成" : "云任务执行失败" };
  } catch (err) {
    const isTimeout = Boolean((err as { result?: { timedOut?: boolean } })?.result?.timedOut);
    task = L.updateCloudTask(ctx.dataDir, taskId, (row) => {
      if (!ACTIVE.has(row.status)) return row;
      return isTimeout
        ? { ...row, status: "uncertain", error: "云端通信超时，远端状态未确认", updatedAt: now() }
        : { ...row, status: "failed", error: (err instanceof Error ? err.message : String(err)).slice(0, 2000), updatedAt: now(), finishedAt: now() };
    });
    if (provider !== "g4_colab" && !ACTIVE.has(task.status)) task = await maybeReclaim(task, ctx);
    throw err;
  }
}

function terminalStatus(value: string, exitCode?: unknown): CloudTaskRecord["status"] {
  const lower = value.toLowerCase();
  if (/^(done|complete|completed|succeeded|success)$/.test(lower)) return "completed";
  if (lower === "exited") return typeof exitCode === "number" && exitCode !== 0 ? "failed" : "completed";
  if (/^(failed|error|errored)$/.test(lower)) return "failed";
  if (/^(cancelled|canceled|killed)$/.test(lower)) return "cancelled";
  return "running";
}
async function reconcileCloudTask(task: CloudTaskRecord, ctx: CloudComputeContext): Promise<CloudTaskRecord> {
  let updated = task;
  if (task.provider === "instabox") {
    const boxes = await A.listInstaboxSandboxes(ctx.dataDir, ctx);
    if (boxes.ok) {
      const bRow = parseRows(boxes.stdout).find((item) => matchesRow(item, task.target));
      if (bRow) {
        const canonical = canonicalRowId(bRow, task.target);
        rememberTargetAliases(ctx.dataDir, "instabox", canonical, rowAliases(bRow));
        if (canonical !== task.target) {
          updated = L.updateCloudTask(ctx.dataDir, task.taskId, (cur) => ({ ...cur, target: canonical, updatedAt: now() }));
        }
      }
    }
    if (ACTIVE.has(updated.status)) {
      const jobs = await A.listInstaboxJobs(ctx.dataDir, updated.target, ctx);
      if (!updated.remoteJobId) {
        const inspected = jobs.ok ? inspectInstaboxJobs(jobs.stdout) : { valid: false, hasActiveOther: true, jobs: [] };
        updated = L.updateCloudTask(ctx.dataDir, task.taskId, (cur) => {
          if (!ACTIVE.has(cur.status)) return cur;
          if (inspected.valid && !inspected.hasActiveOther) {
            return { ...cur, status: "failed", error: cur.error ?? "缺少远端 jobId 且对账确认沙盒已无活跃任务", updatedAt: now(), finishedAt: now() };
          }
          return { ...cur, status: "uncertain", error: cur.error ?? "缺少远端 jobId，需人工核对", updatedAt: now() };
        });
      } else if (jobs.ok) {
        const inspected = inspectInstaboxJobs(jobs.stdout);
        const row = inspected.valid ? inspected.jobs.find((item) => String(item.jobId ?? item.job_id ?? item.id ?? "") === updated.remoteJobId) : undefined;
        if (row) {
          const status = terminalStatus(rowStatus(row), row.exitCode ?? row.exit_code);
          updated = L.updateCloudTask(ctx.dataDir, task.taskId, (cur) => {
            if (!ACTIVE.has(cur.status)) return cur;
            return { ...cur, status, updatedAt: now(), ...(ACTIVE.has(status) ? {} : { finishedAt: now() }) };
          });
        }
      }
    }
    if (!ACTIVE.has(updated.status) && !updated.reclaimed) updated = await maybeReclaimInstabox(updated, ctx);
  } else if (task.provider === "simular_box") {
    const rows = await A.listSimularBoxes(ctx.dataDir, ctx);
    const row = rows.ok ? parseRows(rows.stdout, true).find((item) => matchesRow(item, task.target)) : undefined;
    if (row) {
      const canonical = canonicalRowId(row, task.target);
      rememberTargetAliases(ctx.dataDir, "simular_box", canonical, rowAliases(row));
      if (canonical !== task.target) {
        updated = L.updateCloudTask(ctx.dataDir, task.taskId, (cur) => ({ ...cur, target: canonical, updatedAt: now() }));
      }
    }
    const isIdle = Boolean(row && /sleep|suspend|stop|pause/.test(rowStatus(row)));
    if (ACTIVE.has(updated.status) && isIdle) {
      updated = L.updateCloudTask(ctx.dataDir, task.taskId, (cur) => {
        if (!ACTIVE.has(cur.status)) return cur;
        return { ...cur, status: "uncertain", reclaimed: true, reclaimNote: "box_already_idle", error: cur.error ?? "对账发现云盒已休眠，执行结果未确认", updatedAt: now() };
      });
    } else if (!ACTIVE.has(updated.status) && !updated.reclaimed) {
      updated = isIdle
        ? L.updateCloudTask(ctx.dataDir, task.taskId, (cur) => ({ ...cur, reclaimed: true, reclaimNote: "box_already_idle", updatedAt: now() }))
        : await maybeReclaimBox(updated, ctx);
    }
  } else {
    if (ACTIVE.has(task.status)) {
      const knownJobId = task.remoteJobId;
      const clientKey = task.clientId ?? task.taskId;
      const res = knownJobId ? await executeCloudG4Call({ action: "status", jobId: knownJobId }, ctx) : await executeCloudG4Call({ action: "queue", clientId: clientKey }, ctx);
      const parsed = res.ok ? parseG4JobStatusPayload(res.data, knownJobId ? undefined : clientKey) : { status: "uncertain", remoteJobId: undefined, detail: res.stderr ?? res.summary };
      const mismatchedJobId = Boolean(knownJobId && parsed.remoteJobId && parsed.remoteJobId !== knownJobId);
      const jobId = knownJobId ?? (res.ok ? parsed.remoteJobId ?? null : null);
      if (res.ok && jobId && !mismatchedJobId) {
        const status = terminalStatus(parsed.status);
        updated = L.updateCloudTask(ctx.dataDir, task.taskId, (cur) => {
          if (!ACTIVE.has(cur.status)) return cur;
          return { ...cur, remoteJobId: jobId, status, updatedAt: now(), ...(ACTIVE.has(status) ? {} : { finishedAt: now() }) };
        });
      } else {
        updated = L.updateCloudTask(ctx.dataDir, task.taskId, (cur) => {
          if (!ACTIVE.has(cur.status)) return cur;
          return { ...cur, status: "uncertain", error: mismatchedJobId ? "G4 status 返回的 jobId 与当前任务不匹配" : (parsed.detail ?? "远端状态未能确认"), updatedAt: now() };
        });
      }
    }
    if (!ACTIVE.has(updated.status) && !updated.reclaimed) updated = await checkG4Reclaim(updated, ctx, "consumption_active");
  }
  return updated;
}

export async function reconcileAllCloudTasks(
  filter: Partial<Pick<CloudTaskRecord, "projectId" | "threadId" | "provider">>,
  ctx: CloudComputeContext,
) {
  const candidates = L.listCloudTasks(ctx.dataDir, filter).filter((task) => ACTIVE.has(task.status) || !task.reclaimed);
  let reconciledCount = 0;
  for (const task of candidates) {
    try {
      await reconcileCloudTask(task, ctx);
      reconciledCount++;
    } catch (err) {
      const msg = (err instanceof Error ? err.message : String(err)).slice(0, 400);
      L.updateCloudTask(ctx.dataDir, task.taskId, (cur) => ({ ...cur, reclaimNote: cur.reclaimNote ?? "reconcile_error", error: cur.error ?? msg, updatedAt: now() }));
    }
  }
  return { tasks: L.listCloudTasks(ctx.dataDir, filter), reconciledCount, updatedAt: now() };
}

export async function finishCloudTask(raw: CloudTaskFinishRequest, ctx: CloudComputeContext) {
  const input = FinishSchema.parse(raw);
  if (input.action === "reconcile" && !input.taskId) {
    const batch = await reconcileAllCloudTasks({ projectId: input.projectId, threadId: input.threadId, provider: input.provider }, ctx);
    return { ok: true, tasks: batch.tasks, reconciledCount: batch.reconciledCount, summary: `已对账 ${batch.reconciledCount} 条云任务` };
  }
  if (!input.taskId) throw failure("必须提供 taskId", 400);
  const existingTask = L.getCloudTask(ctx.dataDir, input.taskId); if (!existingTask) throw failure("云任务不存在", 404);
  let task: CloudTaskRecord = existingTask;
  if (input.action === "review") {
    task = L.updateCloudTask(ctx.dataDir, task.taskId, (row) => ({ ...row, ...(input.technicalAcceptance ? { technicalAcceptance: input.technicalAcceptance } : {}), ...(input.userAdoption ? { userAdoption: input.userAdoption } : {}), updatedAt: now() }));
    return { ok: true, task, summary: "技术验收与本人采纳状态已更新" };
  }
  if (input.action === "reconcile") { task = await reconcileCloudTask(task, ctx); return { ok: true, task, summary: "云任务状态已对账" }; }
  if (input.action === "collect") {
    if (!input.pullLocalDir) throw failure("collect 必须提供 pullLocalDir");
    const project = ctx.resolveProject(task.projectId); const base = securePath(input.pullLocalDir, [fs.realpathSync(project.cwd), path.join(ctx.dataDir, "cloud-artifacts", safeTaskSlug(task.taskId))], false, "pullLocalDir");
    const dir = newArtifactDir(base, task.taskId); let details: unknown;
    const remotePath = input.pullRemotePath ?? task.remoteWorkDir ?? "/workspace";
    if (task.provider === "simular_box") details = await A.pullSimularPath(ctx.dataDir, task.target, remotePath, dir, ctx);
    else if (task.provider === "instabox") details = await A.pullInstaboxPath(ctx.dataDir, task.target, remotePath, dir, ctx);
    else {
      if (!task.remoteJobId) throw failure("G4 任务缺少 remoteJobId，先执行 reconcile", 409);
      const result = await executeCloudG4Call({ action: "results", jobId: task.remoteJobId }, ctx);
      if (!result.ok) throw failure(result.stderr ?? result.summary, 502);
      const file = path.join(dir, "g4-results.json"); fs.writeFileSync(file, JSON.stringify(result.data ?? result.raw, null, 2), { mode: 0o600 }); details = result.data;
    }
    assertNonEmptyDir(dir, "产物收集失败");
    const entry = artifact(task.taskId, dir, input.artifactRole ?? "latest", input.artifactSummary);
    task = L.updateCloudTask(ctx.dataDir, task.taskId, (row) => ({ ...row, artifacts: [...row.artifacts, entry], updatedAt: now() }));
    return { ok: true, task, summary: "成果已保存到工作机并登记到账本", details };
  }
  if (input.action === "cancel") {
    if (task.provider === "instabox") {
      if (ACTIVE.has(task.status)) {
        if (!task.remoteJobId) {
          const jobs = await A.listInstaboxJobs(ctx.dataDir, task.target, ctx);
          const inspected = jobs.ok ? inspectInstaboxJobs(jobs.stdout) : { valid: false, hasActiveOther: true, jobs: [] };
          if (!inspected.valid || inspected.hasActiveOther) {
            task = L.updateCloudTask(ctx.dataDir, task.taskId, (row) => ({ ...row, status: "uncertain", reclaimed: false, reclaimNote: "cancel_unconfirmed", error: "缺少远端 jobId 且无法确认沙盒已空闲", updatedAt: now() }));
            return { ok: false, task, summary: "InstaBox 取消未获确认，保留 uncertain" };
          }
        } else {
          try { await A.killInstaboxJob(ctx.dataDir, task.target, task.remoteJobId, ctx); } catch (err) {
            task = L.updateCloudTask(ctx.dataDir, task.taskId, (row) => ({ ...row, status: "uncertain", reclaimed: false, reclaimNote: "cancel_unconfirmed", error: (err instanceof Error ? err.message : String(err)).slice(0, 500), updatedAt: now() }));
            return { ok: false, task, summary: "InstaBox 远端取消失败，保留 uncertain" };
          }
        }
      }
      task = L.updateCloudTask(ctx.dataDir, task.taskId, (row) => ({ ...row, status: "cancelled", updatedAt: now(), finishedAt: now() }));
      task = await maybeReclaimInstabox(task, ctx);
      const confirmed = task.status === "cancelled";
      return { ok: confirmed, task, summary: confirmed ? "InstaBox 任务已取消并检查资源回收状态" : "InstaBox 远端任务仍活跃，已转回 uncertain" };
    }
    if (task.provider === "g4_colab") {
      if (ACTIVE.has(task.status)) {
        if (!task.remoteJobId) task = await reconcileCloudTask(task, ctx);
        if (!task.remoteJobId) {
          task = L.updateCloudTask(ctx.dataDir, task.taskId, (row) => ({ ...row, status: "uncertain", reclaimed: false, reclaimNote: "cancel_unconfirmed", updatedAt: now() }));
          return { ok: false, task, summary: "G4 任务缺少 remoteJobId，取消未获确认" };
        }
        const cancelled = await executeCloudG4Call({ action: "cancel", jobId: task.remoteJobId }, ctx);
        if (!cancelled.ok) {
          task = L.updateCloudTask(ctx.dataDir, task.taskId, (row) => ({ ...row, status: "uncertain", reclaimed: false, reclaimNote: "cancel_unconfirmed", error: cancelled.stderr ?? cancelled.summary, updatedAt: now() }));
          return { ok: false, task, summary: "G4 取消命令失败，保留 uncertain" };
        }
      }
      task = L.updateCloudTask(ctx.dataDir, task.taskId, (row) => ({ ...row, status: "cancelled", updatedAt: now(), finishedAt: now() }));
      task = await checkG4Reclaim(task, ctx, "consumption_active_check_instances");
      return { ok: true, task, summary: "G4 任务已取消并检查资源回收状态" };
    }
    if (ACTIVE.has(task.status)) {
      const rows = await A.listSimularBoxes(ctx.dataDir, ctx);
      const row = rows.ok ? parseRows(rows.stdout, true).find((item) => matchesRow(item, task.target)) : undefined;
      if (!row || !/sleep|suspend|stop|pause/.test(rowStatus(row))) {
        task = L.updateCloudTask(ctx.dataDir, task.taskId, (cur) => ({ ...cur, status: "uncertain", reclaimed: false, reclaimNote: "cancel_unconfirmed_running", error: "Simular Box 同步命令仍在运行，无法远端强停", updatedAt: now() }));
        return { ok: false, task, summary: "Simular Box 任务仍在运行，未盲目休眠" };
      }
      task = L.updateCloudTask(ctx.dataDir, task.taskId, (cur) => ({ ...cur, status: "cancelled", reclaimed: true, reclaimNote: "box_already_idle", updatedAt: now(), finishedAt: now() }));
      return { ok: true, task, summary: "Simular Box 已确认休眠并记为取消" };
    }
    task = await maybeReclaimBox(task, ctx);
    return { ok: true, task, summary: "Simular Box 任务已检查资源回收状态" };
  }
  if (ACTIVE.has(task.status)) task = await reconcileCloudTask(task, ctx);
  if (ACTIVE.has(task.status)) {
    return { ok: false, task, summary: "远端任务仍在运行或状态未确认，拒绝释放并保留资源" };
  }
  if (task.provider !== "g4_colab") task = await maybeReclaim(task, ctx);
  else task = await checkG4Reclaim(task, ctx, "consumption_active_check_instances");
  return { ok: true, task, summary: "云任务已释放并检查资源回收状态" };
}

export function listCloudTasksView(query: CloudComputeTasksQuery, dataDir: string) {
  const tasks = L.listCloudTasks(dataDir, { projectId: query.projectId, threadId: query.threadId, provider: query.provider, status: query.status });
  return { tasks, reconciledCount: 0, updatedAt: now() };
}
export async function listAndReconcileCloudTasks(query: CloudComputeTasksQuery & { reconcile?: boolean }, ctx: CloudComputeContext) {
  if (query.reconcile) {
    const batch = await reconcileAllCloudTasks({ projectId: query.projectId, threadId: query.threadId, provider: query.provider }, ctx);
    const tasks = query.status ? batch.tasks.filter((t) => t.status === query.status) : batch.tasks;
    return { tasks, reconciledCount: batch.reconciledCount, updatedAt: batch.updatedAt };
  }
  return listCloudTasksView(query, ctx.dataDir);
}
