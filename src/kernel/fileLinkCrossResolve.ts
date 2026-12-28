import fs from "node:fs";
import path from "node:path";
import {
  parseFileReference,
  type ResolveFilesRequest,
  type ResolveFilesResponse,
} from "../shared/fileLinkProtocol";
import type { MessageSourceOrigin, TranscriptItem } from "../shared/protocol";
import { EventBus } from "./eventBus";
import type { KernelContext } from "./modules/context";
import { isManagedAttachmentPath } from "./filePreview";
import { filesRoot } from "./projectFilesRoot";
import { effectiveThreadCwd } from "./gitWorktree";
import { messageAbsolutePath, isWslPathNegativelyCached, resolveLocalNodeFileCandidates, resolveNodeFileCandidates } from "./nodeFileLocator";

export function resolveThreadFiles(ctx: KernelContext, projectId: string, req: ResolveFilesRequest): Promise<ResolveFilesResponse> {
  const id = req.threadId ?? null;
  const root = filesRoot(ctx, projectId, id, undefined, { allowNegativelyCachedRaw: true });
  const owner = { projectId, threadId: id ?? undefined };
  function withOriginals(response: ResolveFilesResponse) {
    if (!id) return response;
    let originals: string | undefined;
    for (const [i, item] of response.results.entries()) {
      const rel = parseFileReference(item.candidate)?.file;
      if (!rel || !isManagedAttachmentPath(rel)) continue;
      originals ??= filesRoot(ctx, projectId, id, ".syn/attachments", { allowNegativelyCachedRaw: true });
      if (
        originals !== root &&
        !isWslPathNegativelyCached(originals) &&
        fs.existsSync(path.join(originals, rel))
      ) {
        response.results[i] = resolveLocalNodeFileCandidates(ctx, originals, [item.candidate], owner).results[0];
        for (const match of response.results[i].matches) match.scope = "worktree";
      }
    }
    return response;
  }
  return resolveNodeFileCandidates(
    ctx,
    root,
    { ...req, allowCrossNode: req.allowCrossNode !== false },
    owner,
  ).then(withOriginals);
}

const originStampedStores = new WeakSet<object>();
const originStampedBuses = new WeakSet<object>();

type OriginStampCtx = Pick<KernelContext, "db"> & { engine?: KernelContext["engine"]; machine?: { machineId?: string } };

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
  let machineId = ctx.machine?.machineId;
  let absolutePath: string | undefined;
  if (resolvedProjectId && ctx.db.project) {
    try {
      const project = ctx.db.project(resolvedProjectId);
      machineId ??= project.machineId;
      const worktree = ctx.engine?.meta.requireReadable().threads[threadId]?.worktree;
      absolutePath = messageAbsolutePath(effectiveThreadCwd(project.cwd, worktree));
    } catch (error) {
      // A retired worktree must never redirect a message to another directory.
      console.warn("[fileLinkCrossResolve] message root unavailable:", error);
    }
  }
  return {
    ...(absolutePath ? { absolutePath } : {}),
    ...(machineId ? { machineId } : {}),
    ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
    threadId,
  };
}

function completeOrigin(saved: MessageSourceOrigin | undefined, local: MessageSourceOrigin): MessageSourceOrigin {
  if (!saved) return local;
  if ((saved.machineId && saved.machineId !== local.machineId) ||
      (saved.projectId && saved.projectId !== local.projectId) ||
      (saved.threadId && saved.threadId !== local.threadId)) return saved;
  return { ...local, ...saved };
}

export function stampAttachmentsSourceOrigin<T extends { relPath?: string; sourceOrigin?: MessageSourceOrigin }>(
  attachments: T[] | undefined,
  origin: MessageSourceOrigin,
): T[] | undefined {
  if (!attachments?.length) return attachments;
  return attachments.map(att => {
    const { absolutePath: root, ...owner } = origin;
    const absolutePath = att.relPath && messageAbsolutePath(root, att.relPath);
    return { ...att, sourceOrigin: completeOrigin(att.sourceOrigin, { ...owner, ...(absolutePath ? { absolutePath } : {}) }) };
  });
}

export function stampTranscriptItemOrigin(ctx: OriginStampCtx, item: TranscriptItem): TranscriptItem {
  if (item.type !== "user" && item.type !== "assistant") return item;
  const origin = completeOrigin(item.sourceOrigin, buildMessageSourceOrigin(ctx, item.threadId));
  if (item.type === "user") {
    const attachments = stampAttachmentsSourceOrigin(item.attachments, origin);
    return { ...item, sourceOrigin: origin, ...(attachments ? { attachments } : {}) };
  }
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
