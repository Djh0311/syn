import path from "node:path";
import { getKbRecallStatus, KB_RECALL_CITE_HINT, OPENING_NOTE_MIN_SCORE, recordProactiveClipRecall } from "../memory/kbRecallPolicy";
import { reconcileInterruptedQueues } from "../agent/queueJournal";
import { setPureLaborWorkspaceArchived } from "../agent/pureLaborReviewStore";
import { isReadOnlyToolKind } from "../agent/types";
import { ConversationMeta, isPermissionModeExceeding } from "../conversationMeta";
import {
  readLegacyThreadContextSafe,
  resolveOpeningDocsPromptBlocks,
  type ExtendedStartupContextProvider,
} from "../agent/openingDocsState";
import { effectiveThreadCwd } from "../gitWorktree";
import { WebSocketServer, WebSocket } from "ws";
import * as P from "../../shared/protocol";
import { AcpEngine } from "../acpEngine";
import type { Entry } from "../acpEntries";
import type { BotManager } from "../botManager";
import { isReadOnlyMachine } from "../config";
import { httpError, now, type IndexDb } from "../db";
import { assertProjectRunnable } from "../projectLifecycle";
import type { EventBus } from "../eventBus";
import type { MarkdownStore } from "../memory";
import type { ModuleHost } from "../moduleHost";
import { TerminalManager } from "../terminalManager";
import { TranscriptStore } from "../transcriptStore";
import { isSameBaseModelId } from "../../shared/modelIdentity";
import { matchesBindingEpoch } from "../bots/botBindingEpoch";
import {
  BOT_THREAD_ARCHIVE_FORBIDDEN_MESSAGE,
  isBotOwnedThread,
  isRolloverRetiredThread,
  retireBotRolloverThread,
} from "../bots/botLifecycleGuard";

export function collectDescendantSubagents(
  db: IndexDb,
  metaState: { threads: Record<string, { parentThreadId?: string | null }> },
  rootId: string,
): string[] {
  const metaThreads = metaState.threads ?? {};
  const allThreads = db.threads();
  const rootThread = allThreads.find((t) => t.threadId === rootId);
  if (rootThread && (rootThread.originKind === "bot" || Boolean(rootThread.botId))) {
    return [];
  }
  const visited = new Set<string>([rootId]);
  const queue = [rootId];
  const descendants: string[] = [];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const candidate of allThreads) {
      if (visited.has(candidate.threadId)) continue;
      if (candidate.originKind === "bot" || Boolean(candidate.botId)) continue;
      if (metaThreads[candidate.threadId]?.parentThreadId !== current) continue;
      visited.add(candidate.threadId);
      descendants.push(candidate.threadId);
      queue.push(candidate.threadId);
    }
  }
  return descendants;
}

function orderThreadsTopDown<T extends P.ThreadRecord>(
  rootId: string,
  children: readonly T[],
  metaThreads: Record<string, { parentThreadId?: string | null }>,
): T[] {
  if (children.length <= 1) return [...children];
  const byParent = new Map<string, T[]>();
  for (const child of children) {
    const pid = metaThreads[child.threadId]?.parentThreadId ?? child.parentThreadId ?? "";
    const list = byParent.get(pid);
    if (list) list.push(child);
    else byParent.set(pid, [child]);
  }
  const ordered: T[] = [];
  const seen = new Set<string>([rootId]);
  const queue = [rootId];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const next of byParent.get(cur) ?? []) {
      if (seen.has(next.threadId)) continue;
      seen.add(next.threadId);
      ordered.push(next);
      queue.push(next.threadId);
    }
  }
  for (const child of children) {
    if (!seen.has(child.threadId)) {
      seen.add(child.threadId);
      ordered.push(child);
    }
  }
  return ordered;
}

function resolveArchiveDir(deps: { db: IndexDb; dir?: string }): string | undefined {
  if (deps.dir) return deps.dir;
  try {
    const file =
      deps.db.sql?.location?.() ??
      (deps.db.sql?.prepare("PRAGMA database_list").get() as { file?: unknown } | undefined)?.file;
    if (typeof file === "string" && file && file !== ":memory:") return path.dirname(file);
  } catch (err) {
    console.warn("[sessionsDomain] resolveArchiveDir fallback failed:", err);
  }
  return undefined;
}

/**
 * Prepare a thread (and its unarchived non-bot descendants) for archival.
 *
 * - When `cancelBusy` is true (manual archive), freezes pure-labor workspaces first and actively
 *   cancels running turns child-first (aligned with `archiveProjectCascade`), re-verifying until
 *   the scope converges.
 * - When `cancelBusy` is falsy (auto-archive / bot rollover), skips busy threads without interrupting.
 *
 * Archiving always freezes Git worktrees and pure-labor workspaces in place without deleting them.
 */
export async function prepareThreadArchiveScope(
  deps: { db: IndexDb; engine: AcpEngine; dir?: string },
  id: string,
  opts: {
    cancelBusy?: boolean;
    throwOnBusy: boolean;
  },
): Promise<string[] | null> {
  const { db, engine } = deps;
  const resolvedDir = resolveArchiveDir(deps);
  const cancelled = new Set<string>();
  const frozenInScope = new Set<string>();

  const freezeTargets = (targetIds: readonly string[]) => {
    if (!resolvedDir) return;
    const newlyAdded: string[] = [];
    for (const tid of targetIds) {
      if (frozenInScope.has(tid)) continue;
      frozenInScope.add(tid);
      newlyAdded.push(tid);
    }
    if (newlyAdded.length > 0) {
      setPureLaborWorkspaceArchived(resolvedDir, newlyAdded, true);
    }
  };

  const rollbackFrozen = () => {
    if (!resolvedDir || frozenInScope.size === 0) return;
    const toUnfreeze: string[] = [];
    for (const tid of frozenInScope) {
      try {
        if (!db.thread(tid).archived) toUnfreeze.push(tid);
      } catch (err) {
        if ((err as { status?: number })?.status !== 404) {
          console.warn("[sessionsDomain] rollbackFrozen thread lookup failed:", tid, err);
        }
      }
    }
    if (toUnfreeze.length > 0) {
      setPureLaborWorkspaceArchived(resolvedDir, toUnfreeze, false);
    }
  };

  let lastStillBusy = false;
  try {
    for (let pass = 0; pass < 5; pass++) {
      const root = db.thread(id);
      const isBotThread = root.originKind === "bot" || Boolean(root.botId);
      const childIds = isBotThread
        ? []
        : collectDescendantSubagents(db, engine.meta.read(), id).filter((cid) => !db.thread(cid).archived);
      const targetIds = [id, ...childIds];

      if (!opts.cancelBusy && targetIds.some((tid) => engine.busy(tid))) {
        rollbackFrozen();
        if (opts.throwOnBusy) throw httpError(409, "Thread busy");
        return null;
      }

      // Freeze pure-labor workspaces BEFORE cancelling so closing idle/active workers never drops clean copies.
      freezeTargets(targetIds);

      const cancelOrder = [...childIds].reverse().concat(id);
      for (const tid of cancelOrder) {
        if (cancelled.has(tid) && !(opts.cancelBusy && engine.busy(tid))) continue;
        await engine.cancel(tid, false);
        cancelled.add(tid);
      }

      const freshRoot = db.thread(id);
      const freshIsBot = freshRoot.originKind === "bot" || Boolean(freshRoot.botId);
      const verifiedChildIds = freshIsBot
        ? []
        : collectDescendantSubagents(db, engine.meta.read(), id).filter((cid) => !db.thread(cid).archived);
      const verifiedTargets = [id, ...verifiedChildIds];
      freezeTargets(verifiedTargets);

      const anyBusy = verifiedTargets.some((tid) => engine.busy(tid));
      lastStillBusy = anyBusy;
      if (anyBusy) {
        if (!opts.cancelBusy) {
          rollbackFrozen();
          if (opts.throwOnBusy) throw httpError(409, "Thread busy");
          return null;
        }
        continue;
      }
      if (verifiedTargets.every((tid) => cancelled.has(tid))) {
        return verifiedChildIds;
      }
    }
  } catch (err) {
    rollbackFrozen();
    throw err;
  }

  rollbackFrozen();
  if (lastStillBusy) {
    if (opts.throwOnBusy) throw httpError(409, "Thread busy");
    return null;
  }
  if (opts.throwOnBusy) throw httpError(409, "归档范围在清理期间持续变化，请重试");
  return null;
}

export interface SessionsDomainDeps {
  db: IndexDb;
  dir: string;
  bus: EventBus;
  host: Pick<ModuleHost<unknown>, "eventBus">;
  entry: (id: string) => Entry;
  notify: (req: P.CreateNotificationRequest) => void;
  kernelEnv: () => Record<string, string>;
  issueManusOrigin?: (thread: P.ThreadRecord) => string | undefined;
  healthy: (id: string) => boolean;
  getMemory: () => MarkdownStore | undefined;
  getWorkflows: () => { resolveWorkflowsForPrompt(ids: string[], opts: { projectId: string }): P.WorkflowItem[] } | undefined;
  getBots: () => BotManager;
  resolveManagedModel: ConstructorParameters<typeof AcpEngine>[8];
  customMcpServers?: unknown[];
  defaultMcp: unknown;
}

export interface SessionsDomain {
  readonly wss: WebSocketServer;
  readonly sockets: Map<WebSocket, string>;
  readonly tickets: Map<string, { tokenId: string; expiry: number }>;
  readonly deleting: Set<string>;
  readonly store: TranscriptStore;
  readonly engine: AcpEngine;
  readonly terminals: TerminalManager;
  send(ws: WebSocket, frame: P.WsServerMessage): void;
  eligible(thread: P.ThreadRecord): boolean;
  transcript(id: string): { items: P.TranscriptItem[]; complete: boolean };
  validateParentThreadLink(
    childId: string | null,
    childProjectId: string,
    childOriginKind: string | undefined,
    childBotId: string | null | undefined,
    parentThreadId: string,
    requestedPermissionMode?: P.PermissionMode | null,
  ): void;
  collectDescendantSubagents(rootId: string): string[];
  updateThread(id: string, patch: P.UpdateThreadRequest): P.ThreadRecord;
  unarchiveThreads(
    rootId: string,
    childIds?: readonly string[],
    rootPatch?: Omit<P.UpdateThreadRequest, "archived">,
  ): P.ThreadRecord;
  archiveThread(id: string): Promise<void>;
}

/**
 * Sessions domain: ACP engine, lifetime route binding, transcripts, terminals,
 * websocket fanout, and thread parent/archive lifecycle.
 */
export function createSessionsDomain(deps: SessionsDomainDeps): SessionsDomain {
  const { db, dir, bus, host, entry, notify, kernelEnv, healthy } = deps;
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  const sockets = new Map<WebSocket, string>();
  const tickets = new Map<string, { tokenId: string; expiry: number }>();
  const deleting = new Set<string>();

  const knownRoomThreadIds = new Set<string>();
  const isRoomThreadId = (threadId: string | null | undefined): boolean => {
    if (!threadId) return false;
    if (knownRoomThreadIds.has(threadId)) return true;
    try {
      const isRoom = db.thread(threadId).originKind === "room";
      if (isRoom) knownRoomThreadIds.add(threadId);
      return isRoom;
    } catch (err) {
      if ((err as { status?: number })?.status !== 404) {
        console.warn("[sessionsDomain] isRoomThreadId lookup failed:", threadId, err);
      }
      return false;
    }
  };

  function send(ws: WebSocket, frame: P.WsServerMessage) {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (frame.type === "event") {
      const ev = frame.event;
      if (ev.type === "thread-updated") {
        if (ev.thread.originKind === "room") {
          knownRoomThreadIds.add(ev.thread.threadId);
          return;
        }
      } else if (ev.type === "thread-deleted") {
        const isRoom = isRoomThreadId(ev.threadId);
        knownRoomThreadIds.delete(ev.threadId);
        if (isRoom) return;
      } else if (ev.type === "transcript-item") {
        if (isRoomThreadId(ev.item.threadId)) return;
      } else if (
        ev.type === "assistant-delta" ||
        ev.type === "thought-delta" ||
        ev.type === "question-card-updated" ||
        ev.type === "touched-files-updated" ||
        ev.type === "thread-runtime-updated" ||
        ev.type === "usage-update" ||
        ev.type === "approval-resolved"
      ) {
        if (isRoomThreadId(ev.threadId)) return;
      } else if (ev.type === "approval-requested") {
        if (isRoomThreadId(ev.approval.threadId)) return;
      }
    }
    if (ws.bufferedAmount > 4 * 1024 * 1024) ws.terminate();
    else ws.send(JSON.stringify(frame));
  }

  const store = new TranscriptStore(dir, {
    resolveCwd: id => effectiveThreadCwd(db.project(db.thread(id).projectId).cwd, new ConversationMeta(dir).requireReadable().threads[id]?.worktree),
  });
  if (!isReadOnlyMachine(dir)) {
    db.recoverInterruptedThreads(store);
    reconcileInterruptedQueues(dir, db, store);
  }

  const emitOpeningDocsRefresh = (id: string) => {
    try {
      const live = db.thread(id);
      if (live.originKind === "room") return;
      bus.emit({ type: "thread-updated", thread: engine.meta.thread(live) });
    } catch (err) {
      if ((err as { status?: number })?.status !== 404) {
        console.warn("[sessionsDomain] emitOpeningDocsRefresh thread lookup failed:", id, err);
      }
    }
    bus.emit({ type: "memory-updated", reason: "thread-context", updatedAt: now() });
  };

  const startupProvider: ExtendedStartupContextProvider = {
    resolveWorkflows(threadId, ids) {
      const workflows = deps.getWorkflows();
      if (!workflows || !healthy("workflows")) return [];
      const scope = { projectId: db.thread(threadId).projectId };
      if (ids) return workflows.resolveWorkflowsForPrompt(ids, scope);
      const memory = deps.getMemory();
      const initial = readLegacyThreadContextSafe(memory, threadId)?.workflowIds;
      if (!initial?.length || store.read(threadId).some((item) => item.type === "user")) return [];
      return workflows.resolveWorkflowsForPrompt(initial, scope);
    },
    recallOpeningKnowledge({ query, projectName }) {
      const memory = deps.getMemory();
      if (!memory || !healthy("memory")) return null;
      const compact = query.replace(/[\s\p{P}\p{S}]/gu, "");
      if (Array.from(compact).length < 6 || /^(?:你好|您好|在吗|在不在|hello|hi|hey|ok|早上好|晚上好|谢谢)+$/i.test(compact)) return null;
      // A project match can strengthen a prompt match, but cannot trigger recall by itself.
      if (!process.env.VITEST && process.env.NODE_ENV !== "test") memory.scheduleSearchIndexWarmup?.();
      const status = getKbRecallStatus(dir);
      const hits = memory.searchKb(query.trim().slice(0, 160), status.maxTotalHits, {
        minScore: OPENING_NOTE_MIN_SCORE, opening: { projectName: projectName?.trim().slice(0, 48) }, skipIfIndexCold: true,
      }).filter(hit => status.proactiveEnabled || (!hit.untrustedReference && hit.recallTier === "personal_note"));
      if (!hits.length) return null;
      const clips = hits.filter(h => h.untrustedReference).map(h => h.relPath);
      if (clips.length) recordProactiveClipRecall(dir, "opening", clips);
      return ["[相关知识库定位提示，仅作参考]", ...hits.map(h => h.untrustedReference
        ? `- ${h.recallTier}\n${h.snippet}` : `- ${h.recallTier} | ${h.relPath} | ${h.title.slice(0, 80)} | ${h.snippet}`),
        ...(clips.length ? [KB_RECALL_CITE_HINT] : []),
      ].join("\n");
    },
    resolveOpeningDocs(thread) {
      const memory = deps.getMemory();
      if (!memory || !healthy("memory")) return null;
      return resolveOpeningDocsPromptBlocks({ thread, meta: engine.meta, memory });
    },
    getPromptBlock(thread) {
      const resolved = startupProvider.resolveOpeningDocs?.(thread);
      return resolved && resolved.blocks.length ? resolved.blocks.join("\n\n---\n\n") : null;
    },
    markOpeningDocsAttempted(id, sent) {
      if (!sent.whoami && !sent.agentsMd) return;
      const memory = deps.getMemory();
      const legacy = memory && healthy("memory") ? readLegacyThreadContextSafe(memory, id) : undefined;
      engine.meta.markThreadOpeningDocsAttempted(id, sent, { legacyFallback: legacy });
      emitOpeningDocsRefresh(id);
    },
    clearOpeningDocsAttempted(id, sent) {
      if (!sent.whoami && !sent.agentsMd) return;
      const memory = deps.getMemory();
      const legacy = memory && healthy("memory") ? readLegacyThreadContextSafe(memory, id) : undefined;
      engine.meta.clearThreadOpeningDocsAttempted(id, sent, { legacyFallback: legacy });
      emitOpeningDocsRefresh(id);
    },
    markOpeningDocsApplied(id, sent) {
      if (!sent.whoami && !sent.agentsMd) return;
      const memory = deps.getMemory();
      const legacy = memory && healthy("memory") ? readLegacyThreadContextSafe(memory, id) : undefined;
      engine.meta.markThreadOpeningDocsSent(id, sent, { legacyFallback: legacy });
      if (sent.whoami && memory && healthy("memory") && memory.getWriteMode() !== "read-only") {
        try {
          memory.markThreadContextApplied(id);
        } catch (err) {
          console.warn("[sessionsDomain] legacy markThreadContextApplied skipped:", id, err);
        }
      }
      emitOpeningDocsRefresh(id);
    },
    markApplied(id) {
      startupProvider.markOpeningDocsApplied?.(id, { whoami: true, agentsMd: false });
    },
  };

  const engine = new AcpEngine(
    db,
    store,
    bus,
    dir,
    deps.customMcpServers ?? (process.env.SYN_V2_DISABLE_DEFAULT_MCP === "1" ? [] : [deps.defaultMcp]),
    (id) => (id === "lenny" ? { ...entry(id) } : entry(id)),
    notify,
    startupProvider,
    deps.resolveManagedModel,
  );

  // Room requests are hidden from desktop approval UI. Resolve them without granting
  // persistent permissions or treating an untyped tool as a read.
  host.eventBus.on?.("approval.requested", "sessions-room-readonly", (raw) => {
    const approval = P.PendingApproval.parse(raw);
    const { threadId, approvalId } = approval;
    if (!isRoomThreadId(threadId) || !engine.pending(threadId).some((a) => a.approvalId === approvalId)) return;
    const once = isReadOnlyToolKind(approval.kind) && approval.options.find((o) => o.kind === "allow_once");
    engine.resolve(threadId, approvalId, once ? { optionId: once.optionId } : { cancelled: true }, "system");
  });

  engine.setKernelEnvProvider((t) => ({
    ...kernelEnv(),
    SYN_V2_THREAD_ID: t.threadId,
    SYN_V2_PROJECT_ID: t.projectId,
    SYN_V2_MANUS_ORIGIN: deps.issueManusOrigin?.(t),
  }));

  const terminals = new TerminalManager(db, bus, kernelEnv, engine.meta);

  function eligible(thread: P.ThreadRecord) {
    return (
      thread.originKind !== "room" &&
      thread.botId !== "archive-distiller" &&
      thread.botId !== "daily-summarizer"
    );
  }

  function transcript(id: string) {
    const { items, skippedLines } = engine.itemsWithMeta(id);
    return {
      items,
      complete:
        skippedLines === 0 && items.filter((i) => i.type === "assistant").at(-1)?.status !== "streaming",
    };
  }

  function validateParentThreadLink(
    childId: string | null,
    childProjectId: string,
    childOriginKind: string | undefined,
    childBotId: string | null | undefined,
    parentThreadId: string,
    requestedPermissionMode?: P.PermissionMode | null,
  ) {
    if (childId && parentThreadId === childId) throw httpError(400, "不能将对话设为自己的父对话");
    let parent: P.ThreadRecord;
    try {
      parent = db.thread(parentThreadId);
    } catch (error) {
      if ((error as { status?: number }).status === 404) throw httpError(400, "父对话不存在");
      throw error;
    }
    if (parent.originKind === "room") throw httpError(403, "讨论组席位不能作为父对话");
    if (parent.originKind === "sidechat") {
      throw httpError(403, "侧边对话不能直接作为子代理父对话，请归口绑定至所属主助手的活动主窗");
    }
    if (parent.originKind === "bot" && parent.botId) {
      if (parent.archived || parent.rolloverRetired) {
        throw httpError(409, "已归档或旧窗助手会话不能作为新子代理的父对话");
      }
      try {
        const ownerBot = db.bot(parent.botId);
        if (!matchesBindingEpoch(ownerBot.bindingEpoch, parent.bindingEpoch)) {
          throw httpError(409, "来源助手会话属于旧项目绑定届次，不能作为新子代理的父对话");
        }
      } catch (err) {
        if ((err as { status?: number })?.status !== 404) throw err;
      }
    }
    const childProject = db.project(childProjectId);
    const parentProject = db.project(parent.projectId);
    const parentIsBot = parent.originKind === "bot" || Boolean(parent.botId);
    const childIsBot = childOriginKind === "bot" || Boolean(childBotId);
    if (childProject.isSystem || childIsBot) {
      throw httpError(400, "机器人会话与子代理相互隔离，不支持建立父子关系");
    }
    if (!parentIsBot) {
      if (parentProject.isSystem) {
        throw httpError(400, "机器人会话与子代理相互隔离，不支持建立父子关系");
      }
      if (parent.projectId !== childProjectId) {
        throw httpError(400, "父子对话必须属于同一项目");
      }
    }
    const metaState = engine.meta.read();
    if (childId) {
      const metaThreads = metaState.threads;
      const visited = new Set<string>([childId]);
      let cursor: string | undefined = parentThreadId;
      while (cursor) {
        if (visited.has(cursor)) throw httpError(400, "不能形成父子对话循环引用");
        visited.add(cursor);
        cursor = metaThreads[cursor]?.parentThreadId;
      }
    }
    if (requestedPermissionMode) {
      const parentEffective = engine.meta.resolveEffectivePermissionMode(parent.threadId, parent.projectId, {
        state: metaState,
      });
      if (isPermissionModeExceeding(requestedPermissionMode, parentEffective)) {
        throw httpError(400, "子代理权限不能超过父对话");
      }
    }
  }

  function collectThreadDescendants(rootId: string): string[] {
    return collectDescendantSubagents(db, engine.meta.read(), rootId);
  }

  function collectAllDescendantThreadIds(
    metaState: { threads: Record<string, { parentThreadId?: string | null }> },
    rootId: string,
  ): string[] {
    const metaThreads = metaState.threads ?? {};
    const allThreads = db.threads();
    const visited = new Set<string>([rootId]);
    const queue = [rootId];
    const descendants: string[] = [];
    while (queue.length > 0) {
      const current = queue.shift()!;
      for (const candidate of allThreads) {
        if (visited.has(candidate.threadId)) continue;
        if (metaThreads[candidate.threadId]?.parentThreadId !== current) continue;
        visited.add(candidate.threadId);
        descendants.push(candidate.threadId);
        queue.push(candidate.threadId);
      }
    }
    return descendants;
  }

  function applyThreadMetaPatch(
    id: string,
    patch: Pick<P.UpdateThreadRequest, "permissionMode" | "parentThreadId" | "effort" | "pinned" | "favorited">,
  ) {
    const { permissionMode, parentThreadId, effort, pinned, favorited } = patch;
    const existing = db.thread(id);
    const touchesPermissionGraph = permissionMode !== undefined || parentThreadId !== undefined;
    const beforeState = touchesPermissionGraph ? engine.meta.read() : undefined;
    const beforeGlobal = touchesPermissionGraph ? (engine.meta.safeSettings().defaultPermissionMode ?? "ask") : undefined;
    const descendantBeforeMode = new Map<string, P.PermissionMode>();
    if (touchesPermissionGraph && beforeState && beforeGlobal) {
      descendantBeforeMode.set(
        id,
        engine.meta.resolveEffectivePermissionMode(id, existing.projectId, {
          state: beforeState,
          globalMode: beforeGlobal,
        }),
      );
      for (const descId of collectAllDescendantThreadIds(beforeState, id)) {
        try {
          const descThread = db.thread(descId);
          descendantBeforeMode.set(
            descId,
            engine.meta.resolveEffectivePermissionMode(descId, descThread.projectId, {
              state: beforeState,
              globalMode: beforeGlobal,
            }),
          );
        } catch (err) {
          if ((err as { status?: number })?.status !== 404) {
            console.warn("[sessionsDomain] read descendant before permission failed:", descId, err);
          }
        }
      }
    }

    engine.meta.updateThreadMetaAtomic(id, existing.projectId, {
      permissionMode,
      parentThreadId,
      effort,
      pinned,
      favorited,
    });

    if (touchesPermissionGraph) {
      const afterState = engine.meta.read();
      const afterGlobal = engine.meta.safeSettings().defaultPermissionMode ?? "ask";
      const affectedIds = [id, ...collectAllDescendantThreadIds(afterState, id)];
      for (const targetId of affectedIds) {
        try {
          const liveThread = db.thread(targetId);
          const hydrated = engine.meta.thread(liveThread, afterState, afterGlobal);
          const prevMode = descendantBeforeMode.get(targetId);
          const downgraded = Boolean(prevMode && isPermissionModeExceeding(prevMode, hydrated.effectivePermissionMode));
          const syncTask = downgraded
            ? engine.enforceDowngradedPermission(targetId, entry(liveThread.entryId))
            : engine.syncPermissionMode(targetId, entry(liveThread.entryId), true);
          void syncTask.catch((err) => {
            console.warn("[sessionsDomain] syncPermissionMode failed:", targetId, err);
          });
          if (targetId !== id && prevMode !== hydrated.effectivePermissionMode) {
            bus.emit({ type: "thread-updated", thread: hydrated });
          }
        } catch (err) {
          if ((err as { status?: number })?.status !== 404 && (err as { status?: number })?.status !== 410) {
            console.warn("[sessionsDomain] syncPermissionMode entry lookup failed:", targetId, err);
          }
        }
      }
    }
  }

  function updateThread(id: string, patch: P.UpdateThreadRequest) {
    const existing = db.thread(id);
    const wasArchived = existing.archived;
    const { permissionMode, parentThreadId, effort, pinned, favorited, ...fields } = patch;
    if (fields.archived === false) {
      if (isRolloverRetiredThread(existing)) {
        throw httpError(409, BOT_THREAD_ARCHIVE_FORBIDDEN_MESSAGE);
      }
      assertProjectRunnable(db, existing.projectId, undefined, "解档对话");
    }
    if (parentThreadId !== undefined && parentThreadId !== null) {
      validateParentThreadLink(id, existing.projectId, existing.originKind, existing.botId, parentThreadId, permissionMode);
    }
    applyThreadMetaPatch(id, { permissionMode, parentThreadId, effort, pinned, favorited });
    const modelOrEntryChanged =
      (patch.modelId !== undefined && !isSameBaseModelId(existing.modelId, patch.modelId)) ||
      (patch.entryId !== undefined && patch.entryId !== existing.entryId);
    if (!wasArchived && patch.archived === true) {
      let rootRow!: P.ThreadRecord;
      const childRows: P.ThreadRecord[] = [];
      db.transaction(() => {
        const freshRoot = db.thread(id);
        const freshIsBot = freshRoot.originKind === "bot" || Boolean(freshRoot.botId);
        const childIds = freshIsBot
          ? []
          : collectThreadDescendants(id).filter((cid) => !db.thread(cid).archived);
        for (const childId of childIds) {
          childRows.push(db.update(childId, { archived: true }));
        }
        rootRow = db.update(id, { ...fields, archived: true });
      });
      setPureLaborWorkspaceArchived(dir, [id, ...childRows.map((row) => row.threadId)], true);
      if (modelOrEntryChanged) {
        engine.invalidateContextUsage(id, "model_switched", rootRow.modelId ?? null);
        rootRow = db.thread(id);
      }
      const metaState = engine.meta.read();
      const globalMode = engine.meta.safeSettings().defaultPermissionMode ?? "ask";
      const hydratedChildren = childRows.map((row) => engine.meta.thread(row, metaState, globalMode));
      const thread = engine.meta.thread(rootRow, metaState, globalMode);
      // Protocol v1 compatible broadcast ordering: children deepest-first BEFORE parent.
      for (const child of [...hydratedChildren].reverse()) {
        bus.emit({ type: "thread-updated", thread: child });
      }
      bus.emit({ type: "thread-updated", thread });
      for (const child of hydratedChildren) {
        if (eligible(child)) {
          void host.eventBus.emit("thread.archived", child);
        }
      }
      if (eligible(thread)) {
        void host.eventBus.emit("thread.archived", thread);
      }
      if (thread.originKind === "bot" && thread.botId) {
        deps.getBots().syncArchivedThread(id);
      }
      if ((patch.modelId !== undefined || effort !== undefined) && thread.originKind === "bot" && thread.botId) {
        deps.getBots().syncActiveModel(thread.botId, thread.modelId ?? null, id, effort);
      }
      return thread;
    }
    const hasDbFields = Object.keys(fields).length > 0;
    const hasLegacyMeta = permissionMode !== undefined || parentThreadId !== undefined || effort !== undefined;
    let thread =
      hasDbFields || hasLegacyMeta
        ? engine.update(id, fields)
        : (() => {
            const hydrated = engine.meta.thread(db.thread(id));
            bus.emit({ type: "thread-updated", thread: hydrated });
            return hydrated;
          })();
    if (fields.archived === false) {
      setPureLaborWorkspaceArchived(dir, [id], false);
    }
    if (modelOrEntryChanged) {
      engine.invalidateContextUsage(id, "model_switched", thread.modelId ?? null);
      thread = engine.meta.thread(db.thread(id));
    }
    if ((patch.modelId !== undefined || effort !== undefined) && thread.originKind === "bot" && thread.botId) {
      deps.getBots().syncActiveModel(thread.botId, thread.modelId ?? null, id, effort);
    }
    return thread;
  }

  function unarchiveThreads(
    rootId: string,
    childIds: readonly string[] = [],
    rootPatch?: Omit<P.UpdateThreadRequest, "archived">,
  ): P.ThreadRecord {
    const existing = db.thread(rootId);
    if (
      isRolloverRetiredThread(existing) ||
      (isBotOwnedThread(existing) && existing.originKind !== "room")
    ) {
      throw httpError(409, BOT_THREAD_ARCHIVE_FORBIDDEN_MESSAGE);
    }
    assertProjectRunnable(db, existing.projectId, undefined, "解档对话");
    const {
      permissionMode,
      parentThreadId,
      effort,
      pinned,
      favorited,
      archived: _ignoredArchived,
      ...fields
    } = (rootPatch ?? {}) as P.UpdateThreadRequest;
    if (parentThreadId !== undefined && parentThreadId !== null) {
      validateParentThreadLink(rootId, existing.projectId, existing.originKind, existing.botId, parentThreadId, permissionMode);
    }
    const modelOrEntryChanged =
      (fields.modelId !== undefined && !isSameBaseModelId(existing.modelId, fields.modelId)) ||
      (fields.entryId !== undefined && fields.entryId !== existing.entryId);
    let rootRow!: P.ThreadRecord;
    const childRows: P.ThreadRecord[] = [];
    const seen = new Set<string>([rootId]);
    const uniqueChildIds: string[] = [];
    for (const cid of childIds) {
      if (!cid || seen.has(cid)) continue;
      seen.add(cid);
      uniqueChildIds.push(cid);
    }
    db.transaction(() => {
      rootRow = db.update(rootId, { ...fields, archived: false, archiveBatchId: null });
      for (const childId of uniqueChildIds) {
        let child: P.ThreadRecord;
        try {
          child = db.thread(childId);
        } catch (err) {
          if ((err as { status?: number })?.status === 404) continue;
          throw err;
        }
        if (
          isRolloverRetiredThread(child) ||
          (isBotOwnedThread(child) && child.originKind !== "room")
        ) {
          continue;
        }
        childRows.push(db.update(childId, { archived: false, archiveBatchId: null }));
      }
    });
    setPureLaborWorkspaceArchived(dir, [rootId, ...childRows.map((row) => row.threadId)], false);
    applyThreadMetaPatch(rootId, { permissionMode, parentThreadId, effort, pinned, favorited });
    if (modelOrEntryChanged) {
      engine.invalidateContextUsage(rootId, "model_switched", rootRow.modelId ?? null);
      rootRow = db.thread(rootId);
    }
    const metaState = engine.meta.read();
    const globalMode = engine.meta.safeSettings().defaultPermissionMode ?? "ask";
    const hydratedRoot = engine.meta.thread(rootRow, metaState, globalMode);
    const hydratedChildren = orderThreadsTopDown(
      rootId,
      childRows.map((row) => engine.meta.thread(row, metaState, globalMode)),
      metaState.threads ?? {},
    );
    // Protocol v1 compatible broadcast ordering: parent FIRST, then descendants top-down.
    bus.emit({ type: "thread-updated", thread: hydratedRoot });
    for (const child of hydratedChildren) {
      bus.emit({ type: "thread-updated", thread: child });
    }
    if ((fields.modelId !== undefined || effort !== undefined) && hydratedRoot.originKind === "bot" && hydratedRoot.botId) {
      deps.getBots().syncActiveModel(hydratedRoot.botId, hydratedRoot.modelId ?? null, rootId, effort);
    }
    return hydratedRoot;
  }

  async function archiveThread(id: string) {
    let existing: P.ThreadRecord;
    try {
      existing = db.thread(id);
    } catch (err) {
      if ((err as { status?: number })?.status === 404) return;
      throw err;
    }
    if (isBotOwnedThread(existing) && existing.originKind !== "room") {
      await retireBotRolloverThread(
        {
          db,
          bus,
          engine,
          prepareArchiveScope: (tid, opts) =>
            prepareThreadArchiveScope({ db, engine, dir }, tid, { throwOnBusy: opts.throwOnBusy }),
        },
        id,
      );
      return;
    }
    const verified = await prepareThreadArchiveScope(
      { db, engine, dir },
      id,
      { throwOnBusy: false },
    );
    if (verified === null) return;
    updateThread(id, { archived: true });
  }

  return {
    wss,
    sockets,
    tickets,
    deleting,
    store,
    engine,
    terminals,
    send,
    eligible,
    transcript,
    validateParentThreadLink,
    collectDescendantSubagents: collectThreadDescendants,
    updateThread,
    unarchiveThreads,
    archiveThread,
  };
}
