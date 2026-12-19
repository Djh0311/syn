import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  extOfPath,
  isMediaStreamPath,
  isSystemOpenSafePath,
  parseFileReference,
  type ResolveFilesRequest,
  type ResolveFilesResponse,
  type ResolvedFileMatch,
} from "../shared/fileLinkProtocol";
import type { MessageSourceOrigin, TranscriptItem } from "../shared/protocol";
import { loadRuntimeSettings } from "./config";
import { EventBus } from "./eventBus";
import type { KernelContext } from "./modules/context";
import { inside, isManagedAttachmentPath, resolveProjectFileCandidates } from "./filePreview";
import { filesRoot } from "./projectFilesRoot";
import { effectiveThreadCwd } from "./gitWorktree";

const KB_IGNORED_SEGMENTS = new Set([".git", ".syn-memory", ".vault-index", ".ds_store", "node_modules"]);

interface CrossRootEntry {
  realRoot: string;
  kind: "worktree" | "project";
  projectId: string;
  threadId?: string;
}

function isAllowedKbRelPath(relPath: string): boolean {
  if (!relPath || extOfPath(relPath) !== "md") return false;
  const parts = relPath.split("/");
  return !parts.some((seg) => !seg || seg === "." || seg === ".." || KB_IGNORED_SEGMENTS.has(seg.toLowerCase()) || seg.startsWith("._"));
}

function expandCandidateAbsPath(rawFile: string, wsl: boolean): string | undefined {
  const expanded = rawFile.startsWith("~/") ? path.join(os.homedir(), rawFile.slice(2)) : rawFile;
  if (!expanded || expanded.split(/[\\/]/).includes("..")) return undefined;
  const drive = wsl && /^([a-z]):\/(.+)$/i.exec(expanded);
  if (drive) return `/mnt/${drive[1].toLowerCase()}/${drive[2]}`;
  if (path.win32.isAbsolute(expanded) && !path.isAbsolute(expanded)) return undefined;
  return path.isAbsolute(expanded) ? expanded : undefined;
}

function matchInRoot(realRoot: string, file: string): { hit?: ResolvedFileMatch; inRootTree: boolean } {
  let ancestor = file;
  let absPath: string;
  for (;;) {
    try {
      absPath = fs.realpathSync(ancestor);
      break;
    } catch (error) {
      if (
        !inside(realRoot, ancestor) ||
        ancestor === realRoot ||
        !["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")
      ) {
        return { inRootTree: false };
      }
      if (fs.lstatSync(ancestor, { throwIfNoEntry: false })?.isSymbolicLink()) {
        return { inRootTree: false };
      }
      ancestor = path.dirname(ancestor);
    }
  }
  if (!inside(realRoot, absPath)) return { inRootTree: false };
  if (ancestor !== file) return { inRootTree: true };
  const st = fs.statSync(absPath, { throwIfNoEntry: false });
  if (!st?.isFile()) return { inRootTree: true };
  const relPath = path.relative(realRoot, absPath).split(path.sep).join("/");
  if (!relPath) return { inRootTree: true };
  return {
    inRootTree: true,
    hit: {
      relPath,
      absPath,
      isMedia: isMediaStreamPath(relPath),
      openableWithSystemApp: isSystemOpenSafePath(relPath),
    },
  };
}

function collectSameNodeProjectRoots(ctx: KernelContext): CrossRootEntry[] {
  const roots: CrossRootEntry[] = [];
  const projects = ctx.db.projects().filter((p) => !p.isSystem && p.machineId === ctx.machine.machineId);
  const projectMap = new Map(projects.map((p) => [p.projectId, p]));
  const metaThreads = ctx.engine.meta.read().threads;

  for (const thread of ctx.db.threads()) {
    const project = projectMap.get(thread.projectId);
    if (!project) continue;
    const wt = metaThreads[thread.threadId]?.worktree;
    if (wt?.status !== "active") continue;
    try {
      const wtBaseReal = fs.realpathSync(wt.path);
      const effective = effectiveThreadCwd(project.cwd, wt);
      const wtReal = fs.realpathSync(effective);
      if (!inside(wtBaseReal, wtReal)) continue;
      roots.push({
        realRoot: wtReal,
        kind: "worktree",
        projectId: project.projectId,
        threadId: thread.threadId,
      });
    } catch {
      /* Skip missing or inaccessible worktree directories. */
    }
  }

  for (const project of projects) {
    try {
      const realRoot = fs.realpathSync(project.cwd);
      if (!fs.statSync(realRoot).isDirectory()) continue;
      roots.push({
        realRoot,
        kind: "project",
        projectId: project.projectId,
      });
    } catch {
      /* Skip missing or inaccessible project directories. */
    }
  }

  // Prefer the most specific root (longest path) and prefer active worktrees over parent project cwd on exact ties.
  roots.sort((a, b) => {
    const lenDiff = b.realRoot.length - a.realRoot.length;
    if (lenDiff !== 0) return lenDiff;
    if (a.kind === b.kind) return 0;
    return a.kind === "worktree" ? -1 : 1;
  });

  return roots;
}

function resolveSameNodeKbRoot(ctx: KernelContext): string | undefined {
  const rawKbDir = ctx.memory?.kbDir || process.env.SYN_V2_KB_DIR || loadRuntimeSettings(ctx.dir).kbDir;
  if (!rawKbDir) return undefined;
  try {
    if (fs.lstatSync(rawKbDir, { throwIfNoEntry: false })?.isSymbolicLink()) return undefined;
    const realKb = fs.realpathSync(rawKbDir);
    return fs.statSync(realKb).isDirectory() ? realKb : undefined;
  } catch {
    return undefined;
  }
}

export function resolveProjectFileCandidatesWithContext(
  ctx: KernelContext,
  cwd: string,
  candidates: string[],
  stats = { visited: 0 },
): ResolveFilesResponse {
  const base = resolveProjectFileCandidates(cwd, candidates, stats);
  const hasOutside = base.results.some((r) => r.status === "outside");
  if (!hasOutside) return base;

  let projectRoots: CrossRootEntry[] | undefined;
  let kbRoot: string | null | undefined;

  for (const result of base.results) {
    if (result.status !== "outside") continue;
    const ref = parseFileReference(result.candidate);
    if (!ref?.file) continue;
    const absCandidate = expandCandidateAbsPath(ref.file, ctx.machine.osKind === "wsl");
    if (!absCandidate) continue;

    projectRoots ??= collectSameNodeProjectRoots(ctx);
    let matched = false;
    let inRegisteredProjectTree = false;

    for (const entry of projectRoots) {
      const check = matchInRoot(entry.realRoot, absCandidate);
      if (check.hit) {
        result.status = "resolved";
        delete result.errorKind;
        result.matches = [
          {
            ...check.hit,
            targetProjectId: entry.projectId,
            ...(entry.threadId ? { targetThreadId: entry.threadId } : {}),
          },
        ];
        matched = true;
        break;
      }
      if (check.inRootTree) {
        inRegisteredProjectTree = true;
      }
    }
    if (matched) continue;

    if (kbRoot === undefined) {
      kbRoot = resolveSameNodeKbRoot(ctx) ?? null;
    }
    if (kbRoot) {
      const kbCheck = matchInRoot(kbRoot, absCandidate);
      if (kbCheck.hit && isAllowedKbRelPath(kbCheck.hit.relPath)) {
        result.status = "resolved";
        delete result.errorKind;
        result.matches = [
          {
            relPath: kbCheck.hit.relPath,
            absPath: kbCheck.hit.absPath,
            isMedia: false,
            openableWithSystemApp: false,
            kbRelPath: kbCheck.hit.relPath,
          },
        ];
        continue;
      }
    }

    if (inRegisteredProjectTree) {
      result.status = "missing";
      result.errorKind = "missing_original";
    } else {
      result.errorKind = "preview_forbidden";
    }
  }

  return base;
}

export function resolveThreadFiles(ctx: KernelContext, projectId: string, req: ResolveFilesRequest) {
  const id = req.threadId ?? null;
  const root = filesRoot(ctx, projectId, id);
  const response = resolveProjectFileCandidatesWithContext(ctx, root, req.candidates);
  if (!id) return response;
  // A batch can mix files from main with an original that only exists in
  // the pending worktree. Keep the original order and one project search.
  let originals: string | undefined;
  for (const [i, item] of response.results.entries()) {
    const rel = parseFileReference(item.candidate)?.file;
    if (!rel || !isManagedAttachmentPath(rel)) continue;
    originals ??= filesRoot(ctx, projectId, id, ".syn/attachments");
    if (originals !== root && fs.existsSync(path.join(originals, rel))) {
      response.results[i] = resolveProjectFileCandidates(originals, [item.candidate]).results[0];
    }
  }
  return response;
}

const originStampedStores = new WeakSet<object>();
const originStampedBuses = new WeakSet<object>();

type OriginStampCtx = Pick<KernelContext, "db"> & { machine?: { machineId?: string } };

export function buildMessageSourceOrigin(ctx: OriginStampCtx, threadId: string, projectId?: string): MessageSourceOrigin {
  let resolvedProjectId = projectId;
  if (!resolvedProjectId) {
    try {
      resolvedProjectId = ctx.db.thread(threadId).projectId;
    } catch (err) {
      if ((err as { status?: number })?.status !== 404) {
        console.warn("[fileLinkCrossResolve] thread project lookup failed:", err);
      }
    }
  }
  return {
    ...(ctx.machine?.machineId ? { machineId: ctx.machine.machineId } : {}),
    ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
    threadId,
  };
}

export function stampAttachmentsSourceOrigin<T extends { sourceOrigin?: MessageSourceOrigin }>(
  attachments: T[] | undefined,
  origin: MessageSourceOrigin,
): T[] | undefined {
  if (!attachments?.length) return attachments;
  return attachments.map((att) => (att.sourceOrigin ? att : { ...att, sourceOrigin: origin }));
}

export function stampTranscriptItemOrigin(ctx: OriginStampCtx, item: TranscriptItem): TranscriptItem {
  if (item.type !== "user" && item.type !== "assistant") return item;
  const origin = item.sourceOrigin ?? buildMessageSourceOrigin(ctx, item.threadId);
  if (item.type === "user") {
    const attachments = stampAttachmentsSourceOrigin(item.attachments, origin);
    if (item.sourceOrigin && attachments === item.attachments) return item;
    return { ...item, sourceOrigin: origin, ...(attachments ? { attachments } : {}) };
  }
  if (item.sourceOrigin) return item;
  return { ...item, sourceOrigin: origin };
}

export function installMessageOriginStamping(ctx: KernelContext) {
  if (!originStampedStores.has(ctx.store)) {
    originStampedStores.add(ctx.store);
    const baseAppend = ctx.store.append.bind(ctx.store);
    ctx.store.append = (item: TranscriptItem) => baseAppend(stampTranscriptItemOrigin(ctx, item));
  }
  const bus: Pick<EventBus, "emit"> = ctx.bus;
  if (!(bus instanceof EventBus) && !originStampedBuses.has(bus)) {
    originStampedBuses.add(bus);
    const baseEmit = bus.emit.bind(bus);
    bus.emit = (event) =>
      baseEmit(event.type === "transcript-item" ? { ...event, item: stampTranscriptItemOrigin(ctx, event.item) } : event);
  }
}
