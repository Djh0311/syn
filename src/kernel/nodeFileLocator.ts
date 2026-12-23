import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import {
  FILE_CHUNK_BYTES, FILE_ERROR_CODES, MAX_RAW_PREVIEW_BYTES, MAX_FILE_RESOLVE_MATCHES,
  MAX_FILE_RESOLVE_SCAN_DEPTH, MAX_FILE_RESOLVE_SCAN_ENTRIES, MAX_FILE_RESOLVE_SCAN_MS,
  ResolveFilesRequest, ResolveFilesResponse, isMediaStreamPath, isSystemOpenSafePath, normalizeFilePath, parseFileReference,
  type ExtendedFilePreviewResponse, type FileAccessScope, type ResolveFilesRequest as ResolveRequest,
  type ResolveFilesResponse as ResolveResponse, type ResolvedCandidateResult, type ResolvedFileMatch,
} from "../shared/fileLinkProtocol";
import { defaultDataDir, loadRuntimeSettings } from "./config";
import { httpError } from "./db";
import { getPeerBridge, isPeerTransportFailure } from "./peerBridge";
import type { KernelContext } from "./modules/context";

type RootEntry = { root: string; scope: FileAccessScope; projectId?: string; threadId?: string };
type Owner = { projectId?: string; threadId?: string };
export type NodeFileOpenRequest = Owner & { scope: FileAccessScope; path: string };
type ScanBudget = { visited: number; deadline: number; incomplete: boolean };
const ignoredSegments = new Set([".git", ".syn-memory", ".vault-index", "node_modules", ".ds_store"]);
const sensitiveNames = new Set([".ssh", ".gnupg", ".aws", ".kube", ".syn-v2", "keybox", "key-box"]);
const nonProjectSensitiveNames = new Set(["id_rsa", "id_ed25519", "auth.json"]);
const inside = (root: string, target: string) => {
  const rel = path.relative(root, target);
  return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
};
const fileError = (status: number, message: string, code: string) => Object.assign(httpError(status, message), { code });
const sensitiveError = () => fileError(403, "出于安全考虑，不能访问凭据、内核数据目录或逃逸的符号链接", FILE_ERROR_CODES.SENSITIVE_PATH);
const missingFs = (error: unknown) => ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");
const unavailableFs = (error: unknown) => missingFs(error) || ["EACCES", "EPERM", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "");

function localPath(value: string): string | undefined {
  return normalizeFilePath(value, { platform: process.platform === "win32" ? "win32" : "linux", home: os.homedir() });
}

const dataSensitiveSegments = new Set(["secrets", "keystore", "account-gateway", "node-tokens.json"]);

/** Check both the spelling and nearest existing ancestor, including missing leaves under aliases. */
export function isSensitivePath(
  ctx: Pick<KernelContext, "dir"> | string,
  candidate?: string,
  allowedRoot?: string,
  opts?: { projectScoped?: boolean },
): boolean {
  const dataDir = typeof ctx === "string" ? defaultDataDir() : ctx.dir;
  const raw = typeof ctx === "string" ? ctx : candidate ?? "";
  const file = localPath(parseFileReference(raw)?.file ?? raw);
  if (!file || /[\x00-\x1f]/.test(file)) return true;
  const lexical = path.resolve(file), paths = [lexical];
  let ancestor = lexical;
  for (;;) {
    try { paths.push(path.join(fs.realpathSync(ancestor), path.relative(ancestor, lexical))); break; }
    catch (error) {
      if (!missingFs(error)) return true;
      const parent = path.dirname(ancestor);
      if (parent === ancestor) break;
      ancestor = parent;
    }
  }
  const dataRoots = [path.resolve(dataDir)];
  try { dataRoots.push(fs.realpathSync(dataDir)); }
  catch (error) { if (!unavailableFs(error)) throw error; }
  const allowedResolved = allowedRoot ? path.resolve(allowedRoot) : undefined;
  const projectScoped = Boolean(opts?.projectScoped);
  const checkSensitiveParts = (parts: string[], fullClean: string) =>
    parts.some((part) => sensitiveNames.has(part) || (!projectScoped && (nonProjectSensitiveNames.has(part) || /^\.env(?:\..*)?$/.test(part) || /\.(?:pem|key)$/.test(part)))) ||
    /(?:^|\/)etc\/(?:shadow|passwd)$/.test(fullClean);
  return paths.some((abs) => {
    const clean = abs.replaceAll("\\", "/").toLowerCase();
    for (const root of dataRoots) {
      if (!inside(root, abs)) continue;
      const relLower = path.relative(root, abs).replaceAll("\\", "/").toLowerCase();
      // Active/handed-off git worktrees live under <dataDir>/modules/conversations/worktrees/...
      // Inspect only segments *inside* the worktree so ~/.syn-v2 in the ancestor path does not trigger false 403.
      if (relLower === "modules/conversations/worktrees" || relLower.startsWith("modules/conversations/worktrees/")) {
        const wtRel = relLower.slice("modules/conversations/worktrees".length);
        return checkSensitiveParts(wtRel.split("/").filter(Boolean), clean);
      }
      // When a whitelisted project/KB root itself lives under dataDir (e.g., shared temp test dir),
      // only block sensitive kernel internals rather than normal project files.
      if (allowedResolved && inside(root, allowedResolved) && inside(allowedResolved, abs)) {
        const relParts = relLower.split("/").filter(Boolean);
        if (relParts.some((part) => dataSensitiveSegments.has(part) || part.startsWith("kernel.sqlite"))) return true;
        const innerRel = path.relative(allowedResolved, abs).replaceAll("\\", "/").toLowerCase();
        return checkSensitiveParts(innerRel.split("/").filter(Boolean), clean);
      }
      return true;
    }
    return checkSensitiveParts(clean.split("/").filter(Boolean), clean);
  });
}

function realDirectory(candidate: string, rejectLink = false): string | undefined {
  try {
    if (rejectLink && fs.lstatSync(candidate).isSymbolicLink()) return undefined;
    return fs.statSync(candidate).isDirectory() ? fs.realpathSync(candidate) : undefined;
  } catch (error) { if (!unavailableFs(error)) throw error; return undefined; }
}

export function resolveNodeKbRoot(ctx: KernelContext): string | undefined {
  const configured = ctx.memory?.kbDir || process.env.SYN_V2_KB_DIR || loadRuntimeSettings(ctx.dir).kbDir;
  return configured ? realDirectory(configured, true) : undefined;
}

let userRootsCache: { key: string; expiresAt: number; roots: string[] } | undefined;
let wslDriveRootsCache: { expiresAt: number; roots: string[] } | undefined;

function localUserRoots(): string[] {
  const home = os.homedir();
  const tmp = os.tmpdir();
  const key = `${home}\0${tmp}`;
  const nowMs = Date.now();
  if (userRootsCache && userRootsCache.key === key && userRootsCache.expiresAt > nowMs) {
    return userRootsCache.roots;
  }
  const roots = ["workspace", "Desktop", "Downloads", "Documents"].map((name) => path.join(home, name));
  const existing = roots.map((root) => realDirectory(root, true));
  existing.push(realDirectory(tmp));
  const list = [...new Set(existing.filter((root): root is string => Boolean(root)))].sort((a, b) => b.length - a.length);
  userRootsCache = { key, expiresAt: nowMs + 60_000, roots: list };
  return list;
}

function wslUserRoots(): string[] {
  if (!(process.platform === "linux" && (process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP || /microsoft/i.test(os.release())))) {
    return [];
  }
  const nowMs = Date.now();
  if (wslDriveRootsCache && wslDriveRootsCache.expiresAt > nowMs) {
    return wslDriveRootsCache.roots;
  }
  const roots: string[] = [];
  let drives: string[] = [];
  try { drives = fs.readdirSync("/mnt").filter((drive) => /^[a-z]$/i.test(drive)); }
  catch (error) { if (!unavailableFs(error)) throw error; }
  for (const drive of drives) {
    const users = path.join("/mnt", drive, "Users");
    try {
      for (const user of fs.readdirSync(users, { withFileTypes: true })) {
        if (!user.isDirectory()) continue;
        for (const name of ["Desktop", "Downloads", "Documents"]) roots.push(path.join(users, user.name, name));
      }
    } catch (error) { if (!unavailableFs(error)) throw error; }
  }
  const existing = roots.map((root) => realDirectory(root, true));
  const list = [...new Set(existing.filter((root): root is string => Boolean(root)))].sort((a, b) => b.length - a.length);
  wslDriveRootsCache = { expiresAt: nowMs + 60_000, roots: list };
  return list;
}

function userRoots(includeWsl = true): string[] {
  const local = localUserRoots();
  if (!includeWsl) return local;
  const wsl = wslUserRoots();
  return wsl.length ? [...new Set([...local, ...wsl])].sort((a, b) => b.length - a.length) : local;
}

function projectRoots(ctx: KernelContext): RootEntry[] {
  const roots: RootEntry[] = [];
  const projects = ctx.db.projects().filter((project) => !project.isSystem && project.machineId === ctx.machine.machineId);
  const byId = new Map(projects.map((project) => [project.projectId, project]));
  const threads = ctx.engine.meta.read().threads;
  for (const thread of ctx.db.threads()) {
    const project = byId.get(thread.projectId), worktree = threads[thread.threadId]?.worktree;
    if (!project || worktree?.status !== "active") continue;
    const lexical = path.resolve(worktree.path, worktree.subdir ?? "");
    if (!inside(path.resolve(worktree.path), lexical)) continue;
    const base = realDirectory(worktree.path), root = realDirectory(lexical);
    if (base && root && inside(base, root)) roots.push({ root, scope: "worktree", projectId: project.projectId, threadId: thread.threadId });
  }
  for (const project of projects) {
    const root = realDirectory(project.cwd);
    if (root) roots.push({ root, scope: "project", projectId: project.projectId });
  }
  return roots.sort((a, b) => b.root.length - a.root.length || (a.scope === b.scope ? 0 : a.scope === "worktree" ? -1 : 1));
}

function orderedRoots(ctx: KernelContext, cwd: string, owner?: Owner, preferNested = false): RootEntry[][] {
  const current = cwd ? realDirectory(cwd) : undefined, projects = projectRoots(ctx);
  const registered = projects.find((entry) => entry.root === current && (!owner?.threadId || entry.threadId === owner.threadId));
  const currentEntry: RootEntry | undefined = current ? {
    ...registered, root: current, scope: registered?.scope ?? "project",
    ...(owner?.projectId ? { projectId: owner.projectId } : {}), ...(owner?.threadId ? { threadId: owner.threadId } : {}),
  } : undefined;
  const moreSpecific = currentEntry ? projects.filter((entry) => entry.root !== current && inside(current!, entry.root)) : [];
  const otherProjects = projects.filter((entry) => entry.root !== current && !moreSpecific.includes(entry));
  const kb = resolveNodeKbRoot(ctx);
  return [
    ...(preferNested && moreSpecific.length ? [moreSpecific] : []),
    currentEntry ? [currentEntry] : [],
    ...(!preferNested && moreSpecific.length ? [moreSpecific] : []),
    otherProjects,
    kb ? [{ root: kb, scope: "kb" }] : [],
  ];
}

export function isIgnoredNodeFilePath(relPath: string) {
  return relPath.split(/[\\/]/).some((part) => ignoredSegments.has(part.toLowerCase()) || part.startsWith("._"));
}

/** Retain this descriptor through reads/streaming; re-opening the pathname loses the identity check. */
function safeOpen(ctx: Pick<KernelContext, "dir">, root: string, lexical: string, scope?: FileAccessScope) {
  const projectScoped = scope === "project" || scope === "worktree";
  const sensOpts = { projectScoped };
  if (isSensitivePath(ctx, lexical, root, sensOpts)) throw sensitiveError();
  if (!inside(root, lexical)) throw fileError(403, "文件不在指定只读范围内", FILE_ERROR_CODES.OUTSIDE_SCOPE);
  if (isIgnoredNodeFilePath(path.relative(root, lexical))) throw sensitiveError();
  // Reject any symlink segment strictly under root (prevents symlink escape even when target shares a user_root).
  let linkCheck = lexical;
  while (linkCheck !== root && inside(root, linkCheck)) {
    const lst = fs.lstatSync(linkCheck, { throwIfNoEntry: false });
    if (lst?.isSymbolicLink()) throw sensitiveError();
    const parent = path.dirname(linkCheck);
    if (parent === linkCheck) break;
    linkCheck = parent;
  }
  let target: string;
  try { target = fs.realpathSync(lexical); }
  catch (error) {
    if (!missingFs(error)) throw error;
    let ancestor = lexical;
    while (ancestor !== root && inside(root, ancestor)) {
      const entry = fs.lstatSync(ancestor, { throwIfNoEntry: false });
      if (entry) {
        try {
          const real = fs.realpathSync(ancestor);
          if (!inside(root, real) || isIgnoredNodeFilePath(path.relative(root, real))) throw sensitiveError();
        } catch (linkError) { if (missingFs(linkError)) throw sensitiveError(); throw linkError; }
        break;
      }
      ancestor = path.dirname(ancestor);
    }
    return undefined;
  }
  if (!inside(root, target) || isSensitivePath(ctx, target, root, sensOpts) || isIgnoredNodeFilePath(path.relative(root, target))) throw sensitiveError();
  const fd = fs.openSync(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const st = fs.fstatSync(fd), checked = fs.realpathSync(lexical);
    if (fs.realpathSync(root) !== root || !inside(root, checked) || isSensitivePath(ctx, checked, root, sensOpts) ||
        isIgnoredNodeFilePath(path.relative(root, checked))) throw sensitiveError();
    const same = fs.statSync(checked);
    if (st.dev !== same.dev || st.ino !== same.ino) throw sensitiveError();
    if (!st.isFile()) { fs.closeSync(fd); return undefined; }
    return { fd, st, absPath: checked, relPath: path.relative(root, checked).split(path.sep).join("/") };
  } catch (error) { fs.closeSync(fd); throw error; }
}

function matchInRoot(ctx: KernelContext, entry: RootEntry, file: string): ResolvedFileMatch | undefined {
  const absolute = path.isAbsolute(file) || path.win32.isAbsolute(file);
  let candidate = absolute ? path.resolve(file) : path.resolve(entry.root, file);
  if (!inside(entry.root, candidate)) {
    if (!absolute) return undefined;
    try { candidate = fs.realpathSync(candidate); }
    catch (error) { if (unavailableFs(error)) return undefined; throw error; }
    if (!inside(entry.root, candidate)) return undefined;
  }
  const opened = safeOpen(ctx, entry.root, candidate, entry.scope);
  if (!opened) return undefined;
  try {
    return { relPath: opened.relPath, absPath: opened.absPath, nodePath: opened.absPath, scope: entry.scope,
      ...(entry.projectId ? { targetProjectId: entry.projectId } : {}),
      ...(entry.threadId ? { targetThreadId: entry.threadId } : {}),
      ...(entry.scope === "kb" ? { kbRelPath: opened.relPath } : {}),
      isMedia: isMediaStreamPath(opened.absPath), openableWithSystemApp: isSystemOpenSafePath(opened.absPath) };
  } finally { fs.closeSync(opened.fd); }
}

function scanBareName(ctx: KernelContext, entry: RootEntry, basename: string, budget: ScanBudget): ResolvedFileMatch[] {
  const hits: ResolvedFileMatch[] = [], queue = [{ dir: entry.root, depth: 0 }];
  for (let i = 0; i < queue.length; i++) {
    if (budget.visited >= MAX_FILE_RESOLVE_SCAN_ENTRIES || performance.now() >= budget.deadline) { budget.incomplete = true; break; }
    const current = queue[i];
    let handle: fs.Dir | undefined;
    try {
      const sensOpts = { projectScoped: entry.scope === "project" || entry.scope === "worktree" };
      const real = fs.realpathSync(current.dir);
      if (!inside(entry.root, real) || isSensitivePath(ctx, real, entry.root, sensOpts)) continue;
      handle = fs.opendirSync(real);
      for (;;) {
        if (budget.visited >= MAX_FILE_RESOLVE_SCAN_ENTRIES || performance.now() >= budget.deadline) { budget.incomplete = true; break; }
        const item = handle.readSync();
        if (!item) break;
        budget.visited++;
        if (isIgnoredNodeFilePath(item.name)) continue;
        if (item.isDirectory() && item.name.startsWith(".") && ![".syn", ".harness", ".agents"].includes(item.name)) continue;
        const file = path.join(real, item.name);
        if (isSensitivePath(ctx, file, entry.root, sensOpts)) continue;
        if (item.isDirectory()) {
          if (current.depth + 1 < MAX_FILE_RESOLVE_SCAN_DEPTH) queue.push({ dir: file, depth: current.depth + 1 });
          else budget.incomplete = true;
        } else if (item.name === basename && (item.isFile() || item.isSymbolicLink())) {
          try {
            const hit = matchInRoot(ctx, entry, file);
            if (hit && !hits.some((other) => other.absPath === hit.absPath)) hits.push(hit);
          } catch (error) { if (!unavailableFs(error) && (error as { status?: number }).status !== 403) throw error; }
        }
        if (hits.length >= MAX_FILE_RESOLVE_MATCHES) { budget.incomplete = true; return hits; }
      }
    } catch (error) { if (!unavailableFs(error)) throw error; budget.incomplete = true; }
    finally { handle?.closeSync(); }
  }
  return hits;
}

function localResult(ctx: KernelContext, relativeRoots: RootEntry[][], absoluteRoots: RootEntry[][], candidate: string, budget: ScanBudget): ResolvedCandidateResult {
  const ref = parseFileReference(candidate), clean = ref && localPath(ref.file);
  const result: ResolvedCandidateResult = { candidate, status: "missing", matches: [], line: ref?.line, column: ref?.column };
  if (isSensitivePath(ctx, ref?.file ?? candidate, undefined, { projectScoped: true })) return { ...result, status: "outside", errorKind: "preview_forbidden",
    errorCode: FILE_ERROR_CODES.SENSITIVE_PATH, errorDetail: "出于安全考虑，不能访问密钥、凭据或内核数据目录" };
  if (!clean || !ref) return { ...result, status: "outside", errorKind: "preview_forbidden",
    errorCode: FILE_ERROR_CODES.OUTSIDE_SCOPE, errorDetail: "文件路径格式无效或超出允许范围" };
  const absolute = path.isAbsolute(clean) || path.win32.isAbsolute(clean), bare = !absolute && !clean.includes("/") && !clean.includes("\\");
  let inTree = !absolute;
  const candidateGroups = absolute
    ? [...absoluteRoots, userRoots(/^\/mnt\/[a-z]\//i.test(clean)).map((root): RootEntry => ({ root, scope: "user_root" }))]
    : relativeRoots;
  for (const group of candidateGroups) {
    const hits: ResolvedFileMatch[] = [];
    for (const entry of group) {
      if (entry.scope === "user_root" && !absolute) continue;
      inTree ||= inside(entry.root, path.resolve(clean));
      try {
        const matches = bare ? scanBareName(ctx, entry, clean, budget) : [matchInRoot(ctx, entry, clean)].filter((hit): hit is ResolvedFileMatch => Boolean(hit));
        for (const hit of matches) if (!hits.some((other) => other.absPath === hit.absPath)) hits.push(hit);
        if (absolute && hits.length) break;
      } catch (error) {
        const rec = error as { code?: string; status?: number };
        if (rec.code === FILE_ERROR_CODES.SENSITIVE_PATH || rec.code === "ELOOP") return { ...result, status: "outside", errorKind: "preview_forbidden",
          errorCode: FILE_ERROR_CODES.SENSITIVE_PATH, errorDetail: "路径包含受保护内容或符号链接逃逸" };
        if (!unavailableFs(error)) throw error;
      }
    }
    if (hits.length) {
      const ambiguous = hits.length > 1 || (bare && budget.incomplete);
      return { ...result, status: ambiguous ? "ambiguous" : "resolved", matches: hits.slice(0, MAX_FILE_RESOLVE_MATCHES),
        ...(ambiguous ? { errorKind: "ambiguous_location" } : {}), ...(bare && budget.incomplete ? { incomplete: true } : {}) };
    }
  }
  return { ...result, status: inTree ? "missing" : "outside", errorKind: inTree ? "missing_original" : "preview_forbidden",
    errorCode: inTree ? FILE_ERROR_CODES.NOT_FOUND : FILE_ERROR_CODES.OUTSIDE_SCOPE,
    errorDetail: inTree ? "允许范围内未找到原文件" : "文件不在已登记项目、知识库或用户只读目录中",
    ...(bare && budget.incomplete ? { incomplete: true, errorKind: "ambiguous_location" } : {}) };
}

export function resolveLocalNodeFileCandidates(ctx: KernelContext, cwd: string, candidates: string[], owner?: Owner, stats = { visited: 0 }): ResolveResponse {
  ResolveFilesRequest.parse({ candidates });
  const budget: ScanBudget = { visited: 0, deadline: performance.now() + MAX_FILE_RESOLVE_SCAN_MS, incomplete: false };
  const relativeRoots = orderedRoots(ctx, cwd, owner, false);
  const absoluteRoots = orderedRoots(ctx, cwd, owner, true);
  const results = candidates.map((candidate) => localResult(ctx, relativeRoots, absoluteRoots, candidate, budget));
  stats.visited = budget.visited;
  return { results };
}

function foreignPath(ctx: KernelContext, candidate: string): string | undefined {
  const file = parseFileReference(candidate)?.file ?? candidate;
  if (/^[a-z]:\//i.test(file) && !["win", "wsl"].includes(ctx.machine.osKind)) return "win";
  if (/^\/Users\//.test(file) && ctx.machine.osKind !== "mac") return "mac";
  if (/^\/mnt\/[a-z]\//i.test(file) && !["wsl", "win"].includes(ctx.machine.osKind)) return "wsl";
  if (/^\/home\//.test(file) && !["linux", "wsl"].includes(ctx.machine.osKind)) return "linux";
  return undefined;
}

type RemoteResult = { response?: ResolveResponse; offline?: boolean; detail?: string };
async function resolveRemote(ctx: KernelContext, node: ReturnType<KernelContext["nodeConfigs"]>[number], candidates: string[]): Promise<RemoteResult> {
  if (ctx.lastNodeStatus.find((entry) => entry.nodeId === node.nodeId)?.online === false) return { offline: true };
  try {
    const response = await getPeerBridge(ctx.dir).fetch(node, "/api/fs/files/resolve", {
      method: "POST", timeoutMs: 8000, skipIfBackedOff: true, body: JSON.stringify({ candidates, allowCrossNode: false }),
    });
    if (!response.ok) return { offline: [502, 503, 504].includes(response.status), detail: "目标节点无法解析文件（HTTP " + response.status + "）" };
    const parsed = ResolveFilesResponse.safeParse(await response.json());
    return parsed.success ? { response: parsed.data } : { detail: "目标节点返回的文件协议不兼容，请更新后重试" };
  } catch (error) {
    return { offline: isPeerTransportFailure(error) || (error as { code?: string }).code === "PEER_BACKOFF",
      detail: "目标节点暂时无法完成文件解析，请检查节点连接与版本" };
  }
}

export async function resolveNodeFileCandidates(ctx: KernelContext, cwd: string, input: ResolveRequest, owner?: Owner): Promise<ResolveResponse> {
  const req = ResolveFilesRequest.parse(input), local = resolveLocalNodeFileCandidates(ctx, cwd, req.candidates, owner);
  if (!req.allowCrossNode) return local;
  const sourceId = req.sourceMachineId && req.sourceMachineId !== ctx.machine.machineId ? req.sourceMachineId : undefined;
  const nodes = ctx.nodeConfigs().filter((entry) => !entry.isLocal);
  const pending = local.results.flatMap((result, index) => {
    const desiredOs = foreignPath(ctx, result.candidate);
    // A denial is final and must never be retried on another node.
    if (result.errorCode === FILE_ERROR_CODES.SENSITIVE_PATH || (!sourceId && !desiredOs) ||
        result.status === "resolved" || result.status === "ambiguous" || !parseFileReference(result.candidate)) return [];
    return [{ result, index, targets: nodes.filter((entry) => {
      if (sourceId) return entry.nodeId === sourceId;
      const status = ctx.lastNodeStatus.find((s) => s.nodeId === entry.nodeId);
      if (status?.online === false) return false;
      if (!status?.osKind) return true;
      return status.osKind === desiredOs || ((desiredOs === "win" || desiredOs === "linux") && status.osKind === "wsl");
    }) }];
  });
  // One bounded, read-only request per paired node for the whole candidate batch.
  const batches = await Promise.all(nodes.map(async (node) => {
    const items = pending.filter((item) => item.targets.includes(node));
    return { node, items, remote: items.length ? await resolveRemote(ctx, node, items.map((item) => item.result.candidate)) : undefined };
  }));
  for (const { result, index, targets } of pending) {
    const hits: ResolvedFileMatch[] = [];
    let offline = targets.length === 0, incomplete = false, ambiguous = false;
    let detail: string | undefined, remoteFailure: ResolvedCandidateResult | undefined;
    for (const target of targets) {
      const batch = batches.find((item) => item.node === target)!, remote = batch.remote!;
      offline ||= Boolean(remote.offline);
      detail ??= remote.detail;
      const found = remote.response?.results[batch.items.findIndex((item) => item.index === index)];
      if (!found || found.candidate !== result.candidate) continue;
      if (found.status === "resolved" || found.status === "ambiguous") {
        hits.push(...found.matches.map((match) => ({ ...match, nodePath: match.nodePath ?? match.absPath, targetNodeId: target.nodeId })));
        incomplete ||= Boolean(found.incomplete);
        ambiguous ||= found.status === "ambiguous";
      } else if (!remoteFailure || found.errorCode === FILE_ERROR_CODES.SENSITIVE_PATH) remoteFailure = found;
    }
    ambiguous ||= hits.length > 1 || incomplete;
    if (hits.length) local.results[index] = { ...result, status: ambiguous ? "ambiguous" : "resolved", matches: hits.slice(0, MAX_FILE_RESOLVE_MATCHES),
      incomplete: incomplete || undefined, errorKind: ambiguous ? "ambiguous_location" : undefined, errorCode: undefined, errorDetail: undefined };
    else if (remoteFailure) local.results[index] = remoteFailure;
    else Object.assign(result, { errorKind: offline ? "node_offline" : "preview_forbidden", errorCode: FILE_ERROR_CODES.CROSS_NODE_MISMATCH,
      errorDetail: offline ? "目标节点当前离线或未连接，请重新连接来源节点后重试" : detail ?? "无法确认来源节点上的文件位置" });
  }
  return local;
}

function scopeRoots(ctx: KernelContext, scope: FileAccessScope, owner: Owner): RootEntry[] {
  if (scope === "kb") { const root = resolveNodeKbRoot(ctx); return root ? [{ root, scope }] : []; }
  if (scope === "user_root") return userRoots().map((root) => ({ root, scope }));
  return projectRoots(ctx).filter((entry) => entry.scope === scope && (!owner.projectId || entry.projectId === owner.projectId) && (!owner.threadId || entry.threadId === owner.threadId));
}

export function openNodeFile(ctx: KernelContext, req: NodeFileOpenRequest) {
  if (isSensitivePath(ctx, req.path)) throw sensitiveError();
  const parsed = parseFileReference(req.path), ref = parsed && localPath(parsed.file);
  if (!ref) throw fileError(403, "文件路径格式无效或越界", FILE_ERROR_CODES.OUTSIDE_SCOPE);
  const roots = scopeRoots(ctx, req.scope, req), absolute = path.isAbsolute(ref) || path.win32.isAbsolute(ref);
  let inTree = !absolute;
  for (const entry of roots) {
    const candidate = absolute ? path.resolve(ref) : path.resolve(entry.root, ref);
    if (!inside(entry.root, candidate)) continue;
    inTree = true;
    const opened = safeOpen(ctx, entry.root, candidate);
    if (opened) return { ...opened, root: entry.root, scope: entry.scope };
  }
  throw fileError(inTree || !roots.length ? 404 : 403, inTree || !roots.length ? "允许范围内未找到原文件" : "文件不在指定只读范围内",
    inTree || !roots.length ? FILE_ERROR_CODES.NOT_FOUND : FILE_ERROR_CODES.OUTSIDE_SCOPE);
}

export function nodeFileVersion(st: fs.Stats) {
  return createHash("sha256").update([st.dev, st.ino, st.size, st.mtimeMs, st.ctimeMs].join(":")).digest("hex");
}

const formats: Record<string, [ExtendedFilePreviewResponse["kind"], string]> = {
  md: ["markdown", "text/markdown"], mdx: ["markdown", "text/markdown"], pdf: ["pdf", "application/pdf"],
  png: ["image", "image/png"], jpg: ["image", "image/jpeg"], jpeg: ["image", "image/jpeg"], gif: ["image", "image/gif"],
  webp: ["image", "image/webp"], svg: ["image", "image/svg+xml"], avif: ["image", "image/avif"], bmp: ["image", "image/bmp"],
  mp4: ["video", "video/mp4"], m4v: ["video", "video/mp4"], mov: ["video", "video/quicktime"], webm: ["video", "video/webm"],
  mp3: ["binary", "audio/mpeg"], wav: ["binary", "audio/wav"], ogg: ["binary", "audio/ogg"], m4a: ["binary", "audio/mp4"],
  flac: ["binary", "audio/flac"], aac: ["binary", "audio/aac"], csv: ["text", "text/csv"], json: ["text", "application/json"],
  html: ["text", "text/html"], htm: ["text", "text/html"], xml: ["text", "application/xml"],
  xlsx: ["binary", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"], xls: ["binary", "application/vnd.ms-excel"],
  docx: ["binary", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"], zip: ["binary", "application/zip"],
};

function assertUnchanged(opened: ReturnType<typeof openNodeFile>, version = nodeFileVersion(opened.st)) {
  const checked = fs.realpathSync(opened.absPath);
  if (!inside(opened.root, checked) || nodeFileVersion(fs.fstatSync(opened.fd)) !== version || nodeFileVersion(fs.statSync(checked)) !== version)
    throw httpError(409, "来源文件已变化，请重新打开后复制");
}

function readBytes(fd: number, size: number, offset = 0) {
  const bytes = Buffer.alloc(size);
  for (let read = 0; read < size;) {
    const count = fs.readSync(fd, bytes, read, size - read, offset + read);
    if (!count) throw httpError(409, "来源文件已变化，请重新打开后复制");
    read += count;
  }
  return bytes;
}

export function readNodeFilePreview(ctx: KernelContext, scope: FileAccessScope, nodePath: string) {
  const opened = openNodeFile(ctx, { scope, path: nodePath });
  try {
    const known = formats[path.extname(opened.absPath).slice(1).toLowerCase()];
    const bytes = readBytes(opened.fd, !known || ["text", "markdown"].includes(known[0]) ? Math.min(opened.st.size, 2 * 1024 * 1024) : 0);
    let format = known;
    if (!format) {
      let binary = bytes.includes(0);
      try { new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: bytes.length < opened.st.size }); }
      catch { binary = true; }
      format = binary ? ["binary", "application/octet-stream"] : ["text", "text/plain"];
    }
    assertUnchanged(opened);
    const [kind, mimeType] = format, isText = kind === "text" || kind === "markdown";
    const preview: ExtendedFilePreviewResponse & { absPath: string; nodePath: string } = {
      kind, mimeType, relPath: opened.relPath, absPath: opened.absPath, nodePath: opened.absPath, scope, sizeBytes: opened.st.size,
      fileVersion: nodeFileVersion(opened.st), truncated: isText && bytes.length < opened.st.size,
      ...(isText ? { contentText: bytes.toString("utf8") } : { downloadUrl: "/api/fs/files/raw?" + new URLSearchParams({ scope, path: opened.absPath }) }),
    };
    return { preview, absPath: opened.absPath, root: opened.root };
  } finally { fs.closeSync(opened.fd); }
}

export function readNodeFileRaw(ctx: KernelContext, scope: FileAccessScope, nodePath: string) {
  const opened = openNodeFile(ctx, { scope, path: nodePath });
  try {
    if (opened.st.size > MAX_RAW_PREVIEW_BYTES) throw httpError(413, "文件超过 32 MiB，请使用分片读取");
    const bytes = readBytes(opened.fd, opened.st.size);
    assertUnchanged(opened);
    const mimeType = formats[path.extname(opened.absPath).slice(1).toLowerCase()]?.[1] ?? "application/octet-stream";
    return { bytes, mimeType, fileVersion: nodeFileVersion(opened.st), absPath: opened.absPath };
  } finally { fs.closeSync(opened.fd); }
}

export function readNodeFileChunk(ctx: KernelContext, scope: FileAccessScope, nodePath: string, offset: number, version: string | null) {
  if (!version || !Number.isSafeInteger(offset) || offset < 0) throw httpError(400, "无效的复制位置");
  const opened = openNodeFile(ctx, { scope, path: nodePath });
  try {
    if (nodeFileVersion(opened.st) !== version || offset > opened.st.size) throw httpError(409, "来源文件已变化，请重新打开后复制");
    const bytes = readBytes(opened.fd, Math.min(FILE_CHUNK_BYTES, opened.st.size - offset), offset);
    assertUnchanged(opened, version);
    return { bytes, sha256: createHash("sha256").update(bytes).digest("hex"), transferCap: version };
  } finally { fs.closeSync(opened.fd); }
}
