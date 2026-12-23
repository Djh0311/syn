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
import { resolveLocalNodeFileCandidates, resolveNodeFileCandidates } from "./nodeFileLocator";

export function resolveProjectFileCandidatesWithContext(
  ctx: KernelContext,
  cwd: string,
  candidates: string[],
  stats = { visited: 0 },
): ResolveFilesResponse {
  return resolveLocalNodeFileCandidates(ctx, cwd, candidates, undefined, stats);
}

export function resolveThreadFiles(ctx: KernelContext, projectId: string, req: ResolveFilesRequest & { allowCrossNode: false }): ResolveFilesResponse;
export function resolveThreadFiles(ctx: KernelContext, projectId: string, req: ResolveFilesRequest): Promise<ResolveFilesResponse>;
export function resolveThreadFiles(ctx: KernelContext, projectId: string, req: ResolveFilesRequest): ResolveFilesResponse | Promise<ResolveFilesResponse> {
  const id = req.threadId ?? null;
  const root = filesRoot(ctx, projectId, id);
  const owner = { projectId, threadId: id ?? undefined };
  function withOriginals(response: ResolveFilesResponse) {
    if (!id) return response;
    let originals: string | undefined;
    for (const [i, item] of response.results.entries()) {
      const rel = parseFileReference(item.candidate)?.file;
      if (!rel || !isManagedAttachmentPath(rel)) continue;
      originals ??= filesRoot(ctx, projectId, id, ".syn/attachments");
      if (originals !== root && fs.existsSync(path.join(originals, rel))) {
        response.results[i] = resolveLocalNodeFileCandidates(ctx, originals, [item.candidate], owner).results[0];
        for (const match of response.results[i].matches) match.scope = "worktree";
      }
    }
    return response;
  }
  return req.allowCrossNode === false
    ? withOriginals(resolveLocalNodeFileCandidates(ctx, root, req.candidates, owner))
    : resolveNodeFileCandidates(ctx, root, { ...req, allowCrossNode: true }, owner).then(withOriginals);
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
