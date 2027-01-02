import { useEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowUpRight, GitBranch, Loader2, Plus, Quote, Square } from "lucide-react";
import { toast } from "sonner";
import { normalizeBrandId } from "../../../shared/brandCatalog";
import type { KernelSnapshot, ProjectRecord, ThreadRecord, TranscriptItem } from "../../../shared/protocol";
import { isPlainObject, pruneRecordKeys, readPersisted, usePersistedState, writePersisted } from "../../store/persistedState";
import { pushComposerFragment, saveComposerDraft } from "../../store/composerEnhancements";
import {
  cancelThread,
  createThread,
  fetchThreadDetail,
  sendMessageToNode,
  setThreadDraft,
  updateThread,
  type NodeView,
} from "../../store/workbenchStore";
import { deriveThreadDisplayActivity } from "../../store/threadActivityState";
import { ThreadStatusIndicator } from "../ChatCore/ThreadStatusIndicator";
import { ThreadBrandIcon } from "../BrandIcons";
import { SelectMenu, Btn, cn } from "../../ui";
import { readBindingEpoch } from "./expertHelpers";
import { SubagentDrawerView } from "./SubagentDrawerView";

export interface RequestedSubagentTarget {
  nodeId?: string;
  parentThreadId?: string;
  subagentThreadId: string;
  seq: number;
}

interface SpawnDraft {
  prompt: string;
  title: string;
  entryOverride: string;
}

const EMPTY_SPAWN_DRAFT: SpawnDraft = { prompt: "", title: "", entryOverride: "" };
const SPAWN_DRAFT_STORAGE_KEY = "syn-ui:subagent-spawn-drafts-v1";
const MAX_SPAWN_DRAFTS = 30;

function isSpawnDraftMap(value: unknown): value is Record<string, SpawnDraft> {
  if (!isPlainObject(value)) return false;
  return Object.values(value).every(
    (entry) =>
      isPlainObject(entry) &&
      typeof entry.prompt === "string" &&
      typeof entry.title === "string" &&
      typeof entry.entryOverride === "string",
  );
}

function loadPersistedSpawnDrafts(): Record<string, SpawnDraft> {
  return pruneRecordKeys(readPersisted<Record<string, SpawnDraft>>(SPAWN_DRAFT_STORAGE_KEY, {}, isSpawnDraftMap), MAX_SPAWN_DRAFTS);
}

function saveSubagentFollowupDraft(nodeId: string, threadId: string, text: string) {
  const draftKey = `subagent:${nodeId}:${threadId}`;
  setThreadDraft(draftKey, text);
  saveComposerDraft(draftKey, { text, refs: [], workflows: [], cursor: text.length, fragments: [] });
}

function buildDefaultModelByEntry(snap?: KernelSnapshot): Record<string, string> {
  const map: Record<string, string> = {};
  for (const entry of snap?.entries ?? []) {
    const candidate = entry.defaultModelId?.trim() || entry.models?.[0]?.modelId?.trim();
    if (!candidate) continue;
    map[entry.id] = candidate;
    const canonical = normalizeBrandId(entry.id);
    if (canonical !== "unknown" && !map[canonical]) {
      map[canonical] = candidate;
    }
  }
  return map;
}

export function collectVisibleParentIds(
  threads: readonly ThreadRecord[] | undefined,
  projects?: readonly ProjectRecord[] | undefined,
): Set<string> {
  const ids = new Set<string>();
  if (!threads?.length) return ids;
  const projectMap = projects ? new Map(projects.map((p) => [p.projectId, p])) : undefined;
  for (const t of threads) {
    const proj = projectMap?.get(t.projectId);
    if (
      !t.archived &&
      !t.botId &&
      t.originKind !== "bot" &&
      !proj?.isSystem &&
      (!proj?.archived || ["running", "waiting_approval"].includes(t.status))
    ) {
      ids.add(t.threadId);
    }
  }
  return ids;
}

export function isFoldedSubagent(
  thread: Pick<ThreadRecord, "archived" | "botId" | "originKind" | "parentThreadId">,
  activeParentIds: ReadonlySet<string>,
): boolean {
  if (thread.archived || thread.botId || thread.originKind === "bot") return false;
  if (!thread.parentThreadId) return false;
  return activeParentIds.has(thread.parentThreadId);
}

/**
 * Cycle-safe climb to the topmost visible non-bot ancestor root for any nesting depth (A -> B -> C -> ...).
 * Guarantees: Sidebar visible threads ∪ (⋃ visible roots' SubagentPanel descendants) === all active non-bot threads.
 */
export function resolveSubagentRootThread(
  activeThread: ThreadRecord | undefined,
  threads: readonly ThreadRecord[] | undefined,
  projects?: readonly ProjectRecord[] | undefined,
): ThreadRecord | undefined {
  if (!activeThread || !threads?.length) return activeThread;
  if (activeThread.botId || activeThread.originKind === "bot") return activeThread;
  const visibleIds = collectVisibleParentIds(threads, projects);
  const byId = new Map(threads.map((t) => [t.threadId, t]));
  const visited = new Set<string>([activeThread.threadId]);
  let current = activeThread;
  while (current.parentThreadId && visibleIds.has(current.parentThreadId)) {
    if (visited.has(current.parentThreadId)) break;
    const parent = byId.get(current.parentThreadId);
    if (!parent) break;
    visited.add(parent.threadId);
    current = parent;
  }
  return current;
}

export function groupFoldedDescendantsByRoot(
  threads: readonly ThreadRecord[] | undefined,
  projects?: readonly ProjectRecord[] | undefined,
): { visibleParentIds: Set<string>; descendantsByRoot: Map<string, ThreadRecord[]> } {
  const visibleParentIds = collectVisibleParentIds(threads, projects);
  const descendantsByRoot = new Map<string, ThreadRecord[]>();
  if (!threads?.length) return { visibleParentIds, descendantsByRoot };
  const byId = new Map(threads.map((t) => [t.threadId, t]));
  for (const t of threads) {
    if (!isFoldedSubagent(t, visibleParentIds)) continue;
    const visited = new Set<string>([t.threadId]);
    let root = t;
    while (root.parentThreadId && visibleParentIds.has(root.parentThreadId)) {
      if (visited.has(root.parentThreadId)) break;
      const parent = byId.get(root.parentThreadId);
      if (!parent) break;
      visited.add(parent.threadId);
      root = parent;
    }
    if (root.threadId !== t.threadId) {
      const list = descendantsByRoot.get(root.threadId) ?? [];
      list.push(t);
      descendantsByRoot.set(root.threadId, list);
    }
  }
  return { visibleParentIds, descendantsByRoot };
}

export function collectSubagentChildren(
  rootThread: ThreadRecord | undefined,
  threads: readonly ThreadRecord[] | undefined,
  projects?: readonly ProjectRecord[] | undefined,
): ThreadRecord[] {
  if (!rootThread || !threads?.length) return [];
  if (rootThread.botId || rootThread.originKind === "bot") {
    const archivedWindows = new Set<string>();
    const rootEpoch = readBindingEpoch(rootThread);

    if (rootEpoch) {
      // Same binding epoch + same project rollover windows only (strictly isolates rebinds A -> B -> A).
      for (const t of threads) {
        if (
          t.threadId !== rootThread.threadId &&
          t.archived &&
          t.originKind !== "room" &&
          rootThread.botId &&
          t.botId === rootThread.botId &&
          t.projectId === rootThread.projectId &&
          readBindingEpoch(t) === rootEpoch
        ) {
          archivedWindows.add(t.threadId);
        }
      }
    } else {
      // Legacy fallback without bindingEpoch: walk previousThreadId chain if present;
      // otherwise match same bot + same project (and no newer bindingEpoch) for unmigrated historical threads.
      const byId = new Map(threads.map((t) => [t.threadId, t]));
      const visited = new Set<string>([rootThread.threadId]);
      let cursorId = rootThread.previousThreadId ?? null;
      if (cursorId) {
        while (cursorId && !visited.has(cursorId)) {
          visited.add(cursorId);
          const prev = byId.get(cursorId);
          if (!prev) break;
          if (
            prev.originKind === "room" ||
            (rootThread.botId && prev.botId && prev.botId !== rootThread.botId) ||
            prev.projectId !== rootThread.projectId ||
            readBindingEpoch(prev) !== null
          ) {
            break;
          }
          if (prev.archived) {
            archivedWindows.add(prev.threadId);
          }
          cursorId = prev.previousThreadId ?? null;
        }
      } else if (rootThread.botId) {
        for (const t of threads) {
          if (
            t.threadId !== rootThread.threadId &&
            t.archived &&
            t.originKind !== "room" &&
            t.botId === rootThread.botId &&
            t.projectId === rootThread.projectId &&
            readBindingEpoch(t) === null
          ) {
            archivedWindows.add(t.threadId);
          }
        }
      }
    }

    const children = threads.filter((t) => {
      if (
        t.archived ||
        t.botId ||
        t.originKind === "bot" ||
        t.originKind === "sidechat" ||
        !t.parentThreadId
      ) {
        return false;
      }
      const childEpoch = readBindingEpoch(t);
      if (rootEpoch && childEpoch && childEpoch !== rootEpoch) {
        return false;
      }
      if (t.parentThreadId === rootThread.threadId && !rootThread.archived) return true;
      return (
        archivedWindows.has(t.parentThreadId) &&
        ["running", "waiting_approval", "error", "load_error"].includes(t.status)
      );
    });
    return children.sort(
      (a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt) || a.threadId.localeCompare(b.threadId),
    );
  }
  const { descendantsByRoot } = groupFoldedDescendantsByRoot(threads, projects);
  return [...(descendantsByRoot.get(rootThread.threadId) ?? [])].sort(
    (a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt) || a.threadId.localeCompare(b.threadId),
  );
}

export function subagentScope(thread?: ThreadRecord, snapshot?: KernelSnapshot) {
  const root = resolveSubagentRootThread(thread, snapshot?.threads, snapshot?.projects);
  const children = collectSubagentChildren(root, snapshot?.threads, snapshot?.projects);
  return { root, children };
}

export function formatSubagentSummaryFragment(
  child: Pick<ThreadRecord, "threadId" | "title" | "status" | "errorMessage">,
  items: readonly TranscriptItem[] = [],
): string {
  const latestAssistant = [...items]
    .reverse()
    .find(
      (item): item is Extract<TranscriptItem, { type: "assistant" }> =>
        item.type === "assistant" && typeof item.text === "string" && item.text.trim().length > 0,
    );
  const body = latestAssistant
    ? latestAssistant.text.trim().slice(0, 1200)
    : child.errorMessage?.trim()
      ? `执行异常：${child.errorMessage.trim().slice(0, 400)}`
      : `当前状态：${statusText(child.status)}`;
  return `\n[子代理「${child.title}」摘要]\n${body}\n`;
}

function statusText(status: ThreadRecord["status"]) {
  switch (status) {
    case "running":
      return "运行中";
    case "waiting_approval":
      return "等待确认";
    case "error":
    case "load_error":
      return "报错";
    default:
      return "空闲";
  }
}

export function SubagentPanel({
  active = true,
  node,
  nodes,
  thread,
  unreadKeys,
  openThread,
  requestedSubagent,
  onClose,
}: {
  active?: boolean;
  node?: NodeView;
  nodes?: Record<string, NodeView>;
  thread?: ThreadRecord;
  unreadKeys?: ReadonlySet<string>;
  openThread: (nodeId: string, threadId: string) => void;
  requestedSubagent?: RequestedSubagentTarget;
  onClose?: () => void;
}) {
  const [spawnDrafts, setSpawnDrafts] = useState<Record<string, SpawnDraft>>(loadPersistedSpawnDrafts);
  const [spawning, setSpawning] = useState(false);
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());
  const [activeDrawer, setActiveDrawer] = useState<{ nodeId: string; threadId: string; child?: ThreadRecord } | null>(
    null,
  );

  const nodeIdForHook = node?.config.nodeId;
  const scope = subagentScope(thread, node?.snapshot);
  const rootThreadForHook = scope.root;
  const spawnKey = nodeIdForHook && rootThreadForHook ? `${nodeIdForHook}:${rootThreadForHook.threadId}` : "";
  const prevSpawnKeyRef = useRef(spawnKey);
  const lastRequestedSeqRef = useRef(0);

  const [savedTargetProjectId, setSavedTargetProjectId] = usePersistedState<string>(
    `syn-ui:subagent-target-project:${node?.config.nodeId ?? "default"}`,
    "",
  );

  useEffect(() => {
    if (prevSpawnKeyRef.current !== spawnKey) {
      prevSpawnKeyRef.current = spawnKey;
      setActiveDrawer(null);
    }
  }, [spawnKey]);

  useEffect(() => {
    if (!requestedSubagent?.subagentThreadId) return;
    if (requestedSubagent.seq === lastRequestedSeqRef.current) return;
    lastRequestedSeqRef.current = requestedSubagent.seq;
    const targetNodeId = requestedSubagent.nodeId ?? nodeIdForHook ?? "";
    if (!targetNodeId) return;
    setActiveDrawer({ nodeId: targetNodeId, threadId: requestedSubagent.subagentThreadId });
  }, [requestedSubagent, nodeIdForHook]);

  useEffect(() => {
    const onOpenSubagentDrawer = (event: Event) => {
      const detail = (
        event as CustomEvent<{
          nodeId?: unknown;
          parentThreadId?: unknown;
          subagentThreadId?: unknown;
        }>
      ).detail;
      if (typeof detail?.subagentThreadId !== "string" || !detail.subagentThreadId) return;
      const targetNodeId = typeof detail.nodeId === "string" && detail.nodeId ? detail.nodeId : (nodeIdForHook ?? "");
      if (!targetNodeId) return;
      setActiveDrawer({ nodeId: targetNodeId, threadId: detail.subagentThreadId });
    };
    window.addEventListener("syn:open-subagent-drawer", onOpenSubagentDrawer);
    return () => window.removeEventListener("syn:open-subagent-drawer", onOpenSubagentDrawer);
  }, [nodeIdForHook]);

  useEffect(() => {
    if (!active || !activeDrawer) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.repeat || e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
      if (
        document.querySelector(
          '[aria-modal="true"], [data-testid="file-context-menu"], [data-file-inline-input="true"], [role="listbox"], [role="menu"]',
        )
      ) {
        return;
      }
      e.preventDefault();
      if (onClose) {
        onClose();
      } else {
        setActiveDrawer(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active, activeDrawer, onClose]);

  function markBusy(childId: string, busy: boolean) {
    setBusyIds((prev) => {
      const next = new Set(prev);
      if (busy) next.add(childId);
      else next.delete(childId);
      return next;
    });
  }

  function updateSpawnDraft(key: string, patch: Partial<SpawnDraft>) {
    if (!key) return;
    setSpawnDrafts((prev) => {
      const merged = { ...(prev[key] ?? EMPTY_SPAWN_DRAFT), ...patch };
      const next = { ...prev };
      delete next[key];
      if (merged.prompt || merged.title || merged.entryOverride) {
        next[key] = merged;
      }
      const bounded = pruneRecordKeys(next, MAX_SPAWN_DRAFTS);
      writePersisted(SPAWN_DRAFT_STORAGE_KEY, Object.keys(bounded).length ? bounded : undefined);
      return bounded;
    });
  }

  const drawerNode = activeDrawer
    ? (nodes?.[activeDrawer.nodeId] ?? (node?.config.nodeId === activeDrawer.nodeId ? node : node))
    : undefined;
  const drawerChild =
    (activeDrawer && drawerNode?.snapshot
      ? drawerNode.snapshot.threads.find((t) => t.threadId === activeDrawer.threadId)
      : undefined) ?? activeDrawer?.child;

  if (drawerNode && drawerChild) {
    const drawerDirectParent =
      drawerChild.parentThreadId && drawerChild.parentThreadId !== rootThreadForHook?.threadId
        ? drawerNode.snapshot?.threads.find((t) => t.threadId === drawerChild.parentThreadId)
        : undefined;
    const drawerRootThreadId =
      rootThreadForHook?.threadId ??
      (drawerChild.parentThreadId
        ? resolveSubagentRootThread(drawerChild, drawerNode.snapshot?.threads, drawerNode.snapshot?.projects)?.threadId
        : undefined);
    return (
      <SubagentDrawerView
        key={`${activeDrawer?.nodeId}:${activeDrawer?.threadId}`}
        active={active}
        node={drawerNode}
        child={drawerChild}
        rootThreadId={drawerRootThreadId}
        parentTitle={drawerDirectParent?.title}
        defaultModelByEntry={buildDefaultModelByEntry(drawerNode.snapshot)}
        onBackToList={() => setActiveDrawer(null)}
        onOpenInMain={openThread}
      />
    );
  }

  if (!node || !thread) {
    return (
      <div data-testid="subagent-panel-empty" className="flex flex-1 flex-col items-center justify-center p-5 text-center text-xs text-muted-foreground">
        <GitBranch size={18} className="mb-2 opacity-50" />
        <p>请先打开一个对话</p>
        <p className="mt-1 text-[11px] opacity-80">AI 或工作流派出的子对话将收纳在此处，不挤占左侧主对话栏。</p>
      </div>
    );
  }

  const snap = node.snapshot;
  const nodeId = node.config.nodeId;
  const rootThread = rootThreadForHook ?? thread;
  const isBotThread = Boolean(rootThread.botId || rootThread.originKind === "bot");
  const project = snap?.projects.find((p) => p.projectId === rootThread.projectId);
  if (!isBotThread && project?.isSystem) {
    return (
      <div data-testid="subagent-bot-isolated" className="flex flex-1 flex-col items-center justify-center p-5 text-center text-xs text-muted-foreground">
        <GitBranch size={18} className="mb-2 opacity-50" />
        <p className="font-medium text-foreground/85">系统内部会话不支持派生子代理</p>
        <p className="mt-1 text-[11px] opacity-80">请在业务项目对话或机器人对话中使用子代理功能。</p>
      </div>
    );
  }

  const currentSpawnDraft = (spawnKey ? spawnDrafts[spawnKey] : undefined) ?? EMPTY_SPAWN_DRAFT;
  const { prompt, title, entryOverride } = currentSpawnDraft;
  const viewingChild = rootThread.threadId !== thread.threadId;
  const children = scope.children;
  const threadById = new Map((snap?.threads ?? []).map((t) => [t.threadId, t]));
  const projectById = new Map((snap?.projects ?? []).map((p) => [p.projectId, p]));
  const eligibleTargetProjects = (snap?.projects ?? []).filter((p) => !p.isSystem && !p.archived);
  const needsTargetProjectPicker = isBotThread || Boolean(project?.isSystem);
  const botBoundProjectId =
    (rootThread.botId ? snap?.bots.find((b) => b.botId === rootThread.botId)?.projectId : undefined) ??
    (!project?.isSystem ? rootThread.projectId : undefined);
  const defaultBotProjectId =
    botBoundProjectId && eligibleTargetProjects.some((p) => p.projectId === botBoundProjectId)
      ? botBoundProjectId
      : (eligibleTargetProjects[0]?.projectId ?? "");
  const targetProjectId = needsTargetProjectPicker
    ? savedTargetProjectId && eligibleTargetProjects.some((p) => p.projectId === savedTargetProjectId)
      ? savedTargetProjectId
      : defaultBotProjectId
    : rootThread.projectId;
  const defaultModelByEntry = buildDefaultModelByEntry(snap);
  const installedEntries = [...(snap?.entries ?? []).filter((e) => e.installed)].sort((a, b) => {
    const aLoggedOut = (a as { authState?: string }).authState === "logged_out" ? 1 : 0;
    const bLoggedOut = (b as { authState?: string }).authState === "logged_out" ? 1 : 0;
    return aLoggedOut - bLoggedOut;
  });
  const selectedEntryId =
    entryOverride && installedEntries.some((e) => e.id === entryOverride)
      ? entryOverride
      : installedEntries.some((e) => e.id === rootThread.entryId)
        ? rootThread.entryId
        : (installedEntries[0]?.id ?? rootThread.entryId);
  const online = node.status === "online";

  async function handleSpawn(e: React.FormEvent) {
    e.preventDefault();
    if (!online || spawning) return;
    if (!targetProjectId) {
      toast.error("请先创建一个可用项目后再派出子代理");
      return;
    }
    const submittedKey = spawnKey;
    const trimmedPrompt = prompt.trim();
    const derivedTitle = title.trim() || (trimmedPrompt ? trimmedPrompt.slice(0, 24) : `子代理 ${children.length + 1}`);
    const modelId = selectedEntryId === rootThread.entryId ? rootThread.modelId ?? undefined : undefined;
    setSpawning(true);
    let createdThread: ThreadRecord | undefined;
    try {
      const created = await createThread(
        nodeId,
        {
          projectId: targetProjectId,
          entryId: selectedEntryId,
          modelId,
          title: derivedTitle,
          parentThreadId: rootThread.threadId,
        },
        { select: false },
      );
      createdThread = created;
      if (created && trimmedPrompt) {
        await sendMessageToNode(nodeId, created.threadId, trimmedPrompt, selectedEntryId, modelId);
      }
      updateSpawnDraft(submittedKey, { prompt: "", title: "" });
      toast.success("已派出子代理");
    } catch (error) {
      if (createdThread) {
        if (prompt) saveSubagentFollowupDraft(nodeId, createdThread.threadId, prompt);
        setActiveDrawer({ nodeId, threadId: createdThread.threadId, child: createdThread });
        updateSpawnDraft(submittedKey, { prompt: "", title: "" });
        toast.error(
          `子对话已创建，首条消息发送失败：${error instanceof Error ? error.message : String(error)}`,
        );
      } else {
        toast.error(error instanceof Error ? error.message : "派出子代理失败");
      }
    } finally {
      setSpawning(false);
    }
  }

  async function handleCancel(child: ThreadRecord) {
    if (!online || busyIds.has(child.threadId)) return;
    markBusy(child.threadId, true);
    try {
      await cancelThread(child.threadId, nodeId);
      toast.success(`已中止子代理「${child.title}」`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "中止子代理失败");
    } finally {
      markBusy(child.threadId, false);
    }
  }

  async function handleQuote(child: ThreadRecord) {
    if (busyIds.has(child.threadId)) return;
    markBusy(child.threadId, true);
    try {
      let items: TranscriptItem[] = [];
      if (online) {
        const detail = await fetchThreadDetail(nodeId, child.threadId, { tail: 50 });
        items = detail.items ?? [];
      }
      const summary = formatSubagentSummaryFragment(child, items);
      pushComposerFragment(`${nodeId}:${rootThread.threadId}`, summary, "subagent");
      if (viewingChild) openThread(nodeId, rootThread.threadId);
      toast.success("已插入子代理摘要到输入框");
    } catch (error) {
      toast.error(error instanceof Error ? `读取子代理摘要失败：${error.message}` : "读取子代理摘要失败");
    } finally {
      markBusy(child.threadId, false);
    }
  }

  async function handlePromote(child: ThreadRecord) {
    if (!online || busyIds.has(child.threadId)) return;
    markBusy(child.threadId, true);
    try {
      await updateThread(nodeId, child.threadId, { parentThreadId: null });
      toast.success(`已将「${child.title}」提拔为主对话`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "提拔为主对话失败");
    } finally {
      markBusy(child.threadId, false);
    }
  }

  return (
    <div data-testid="subagent-panel" className="flex min-h-0 flex-1 flex-col overflow-hidden text-xs">
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 px-3 py-2">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="truncate font-medium text-foreground" title={rootThread.title}>
              {rootThread.title}
            </span>
            <span
              title={isBotThread ? "仅直属子代理，同绑定旧窗口仅保留运行中或报错的任务" : "当前主管下未归档的子代理"}
              className="num shrink-0 rounded-full border border-border/75 bg-secondary/80 px-1.5 py-0.5 text-[10px] font-medium text-foreground/85"
            >
              {children.length} {isBotThread ? "直属子代理" : "子代理"}
            </span>
          </div>
          {viewingChild && (
            <p className="mt-0.5 truncate text-[10.5px] text-muted-foreground">
              当前查看子代理：{thread.title}
            </p>
          )}
        </div>
        {viewingChild && (
          <Btn
            size="xs"
            variant="ghost"
            data-testid="subagent-back-parent"
            onClick={() => openThread(nodeId, rootThread.threadId)}
            className="shrink-0 gap-1"
          >
            <ArrowLeft size={12} />
            返回主管
          </Btn>
        )}
      </div>

      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-2.5">
        {children.length === 0 ? (
          <div data-testid="subagent-list-empty" className="rounded-xl bg-secondary/45 px-3 py-4 text-center text-[11px] text-muted-foreground">
            当前对话尚无 AI 派生的子代理对话。
            <br />
            可在下方直接派出，或由主管对话调用 <code className="rounded bg-background/80 px-1 py-0.5 text-[10px]">create_thread</code> 挂载。
          </div>
        ) : (
          children.map((child) => {
            const active = child.threadId === thread.threadId;
            const isRunning = child.status === "running" || child.status === "waiting_approval";
            const childKey = JSON.stringify([nodeId, child.threadId]);
            const activity = deriveThreadDisplayActivity({
              nodeId,
              thread: child,
              online,
              hasPendingApproval: snap?.pendingApprovals.some((p) => p.threadId === child.threadId),
              outcome: snap?.threadRuntimeByThread?.[child.threadId]?.lastOutcome,
              isUnread: unreadKeys?.has(childKey) ?? false,
            });
            const disabled = busyIds.has(child.threadId);
            const directParent =
              child.parentThreadId && child.parentThreadId !== rootThread.threadId
                ? threadById.get(child.parentThreadId)
                : undefined;
            return (
              <div
                key={child.threadId}
                data-testid={`subagent-card-${child.threadId}`}
                data-subagent-status={child.status}
                role="button"
                tabIndex={0}
                aria-label={`打开子代理：${child.title}`}
                onClick={() => setActiveDrawer({ nodeId, threadId: child.threadId })}
                onKeyDown={(e) => {
                  if (e.target !== e.currentTarget || (e.key !== "Enter" && e.key !== " ")) return;
                  e.preventDefault();
                  setActiveDrawer({ nodeId, threadId: child.threadId });
                }}
                className={cn(
                  "cursor-pointer rounded-xl p-2.5 transition-colors ring-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  active
                    ? "bg-accent/85 ring-primary/65 dark:bg-accent/70"
                    : "bg-card/95 ring-border/80 hover:bg-accent/40",
                )}
              >
                <div className="flex min-h-6 items-start gap-2">
                  <ThreadBrandIcon
                    entryId={child.entryId}
                    modelId={child.modelId}
                    defaultModelByEntry={defaultModelByEntry}
                    className="mt-0.5 size-3.5 shrink-0"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="min-w-0 flex-1 truncate font-medium text-foreground" title={child.title}>
                        {child.title}
                      </span>
                      <ThreadStatusIndicator status={activity.unifiedStatus ?? "idle"} idleSlot={<span className="text-[10px] text-muted-foreground">{statusText(child.status)}</span>} />
                    </div>
                    {directParent && (
                      <p className="mt-0.5 truncate text-[10px] text-muted-foreground">
                        ↳ 派生自「{directParent.title}」
                      </p>
                    )}
                    {child.projectId !== rootThread.projectId && (
                      <p
                        title={`项目：${projectById.get(child.projectId)?.name ?? child.projectId}`}
                        className="mt-0.5 truncate text-[10px] text-muted-foreground"
                      >
                        项目：{projectById.get(child.projectId)?.name ?? child.projectId}
                      </p>
                    )}
                    {child.errorMessage && (
                      <p className="mt-1 line-clamp-2 text-[10.5px] font-medium text-destructive">{child.errorMessage}</p>
                    )}
                  </div>
                </div>
                <div className="mt-2 flex flex-wrap items-center gap-1">
                  {isRunning && (
                    <button
                      type="button"
                      data-testid={`subagent-cancel-${child.threadId}`}
                      disabled={!online || disabled}
                      onClick={(e) => { e.stopPropagation(); void handleCancel(child); }}
                      className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] font-medium text-destructive transition-colors hover:bg-destructive/12 disabled:opacity-50"
                    >
                      <Square size={10} />
                      中止
                    </button>
                  )}
                  <button
                    type="button"
                    data-testid={`subagent-quote-${child.threadId}`}
                    disabled={disabled}
                    onClick={(e) => { e.stopPropagation(); void handleQuote(child); }}
                    className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] text-muted-foreground transition-colors hover:bg-accent/80 hover:text-foreground disabled:opacity-50"
                    title="提取子代理最新回复摘要并插入主管对话输入框"
                  >
                    <Quote size={11} />
                    引用摘要
                  </button>
                  <button
                    type="button"
                    data-testid={`subagent-promote-${child.threadId}`}
                    disabled={!online || disabled}
                    onClick={(e) => { e.stopPropagation(); void handlePromote(child); }}
                    className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] text-muted-foreground transition-colors hover:bg-accent/80 hover:text-foreground disabled:opacity-50"
                    title="解除父子挂载并回到左侧对话栏"
                  >
                    <ArrowUpRight size={11} />
                    提拔为主对话
                  </button>
                </div>
              </div>
            );
          })
        )}
      </div>

      <form
        data-testid="subagent-spawn-form"
        onSubmit={(e) => void handleSpawn(e)}
        className="shrink-0 space-y-1.5 border-t border-border/60 bg-secondary/25 p-2.5"
      >
        {needsTargetProjectPicker && (
          eligibleTargetProjects.length > 0 ? (
            <div data-testid="subagent-spawn-project" data-selected-project={targetProjectId} className="flex items-center gap-1.5">
              <span className="shrink-0 text-[10.5px] text-muted-foreground">目标项目</span>
              <SelectMenu
                ariaLabel="选择子代理目标项目"
                value={targetProjectId}
                onChange={(v) => setSavedTargetProjectId(v)}
                disabled={!online || spawning}
                size="xs"
                side="top"
                align="start"
                options={eligibleTargetProjects.map((p) => ({ value: p.projectId, label: p.name }))}
                className="min-w-0 flex-1"
              />
            </div>
          ) : (
            <p data-testid="subagent-no-target-project" className="text-[11px] text-muted-foreground">
              暂无可用业务项目，请先在左侧添加项目后再派生工作子代理。
            </p>
          )
        )}
        <div className="flex items-center gap-1.5">
          <input
            type="text"
            data-testid="subagent-spawn-title"
            value={title}
            onChange={(e) => updateSpawnDraft(spawnKey, { title: e.target.value })}
            placeholder="子代理标题（可选）"
            disabled={!online || spawning}
            className="min-w-0 flex-1 rounded-lg bg-background px-2 py-1 text-[11.5px] ring-1 ring-border/70 outline-none focus:ring-ring"
          />
          {installedEntries.length > 0 && (
            <div data-testid="subagent-spawn-entry" data-selected-entry={selectedEntryId} className="max-w-32 shrink-0">
              <SelectMenu
                ariaLabel="选择子代理入口"
                value={selectedEntryId}
                onChange={(v) => updateSpawnDraft(spawnKey, { entryOverride: v })}
                disabled={!online || spawning}
                size="xs"
                side="top"
                align="end"
                options={installedEntries.map((entry) => ({ value: entry.id, label: entry.label }))}
                className="max-w-32"
              />
            </div>
          )}
        </div>
        <textarea
          rows={2}
          data-testid="subagent-spawn-prompt"
          value={prompt}
          onChange={(e) => updateSpawnDraft(spawnKey, { prompt: e.target.value })}
          placeholder="输入子代理任务说明（留空则仅创建子对话）"
          disabled={!online || spawning}
          className="w-full resize-none rounded-lg bg-background px-2 py-1.5 text-[11.5px] ring-1 ring-border/70 outline-none focus:ring-ring"
        />
        <div className="flex items-center justify-end">
          <Btn
            type="submit"
            size="xs"
            variant="solid"
            data-testid="subagent-spawn-submit"
            disabled={!online || spawning || !targetProjectId}
            className="gap-1"
          >
            {spawning ? <Loader2 size={11} className="animate-spin" /> : <Plus size={11} />}
            派出子代理
          </Btn>
        </div>
      </form>
    </div>
  );
}
