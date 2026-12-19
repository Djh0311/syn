import { useEffect, useRef, useState } from "react";
import { MASCOT_BOT_TEMPLATE } from "../../shared/contracts/mascot";
import { DEFAULT_OPENING_DOCS } from "../../shared/openingDocsDefaults";
import type {
  AcpEntryDescriptor,
  BotRecord,
  KernelSnapshot,
  PermissionMode,
  SendBotMessageRequest,
  SendBotMessageResponse,
  TranscriptItem,
} from "../../shared/protocol";
import { RemoteKernelClient } from "../../shared/remoteClient";
import { isThreadStartedForComposer } from "./draftModelStore";
import { getComposerEntry, setComposerBotPermission, useComposerEnhancements } from "./composerEnhancements";
import { deriveThreadDisplayActivity, isLegacyHermesEntryId } from "./threadActivityState";
import {
  applyWorkbenchEvent,
  cancelThread,
  createBot,
  draftDefaults,
  governanceClient,
  handleNodeSnapshot,
  loadBotThreadDetail,
  queueMessageToNode,
  refreshModels,
  retainBotView,
  steerMessageToNode,
  submitBotMessage,
  updateThread,
  useWorkbench,
  WorkbenchInputError,
  type NodeView,
} from "./workbenchStore";

export type BotDestinationInput = Omit<SendBotMessageRequest, "requestId" | "creationSource" | "permissionMode">;
export type SnapshotThread = KernelSnapshot["threads"][number];
export type ThreadDisplayActivity = ReturnType<typeof deriveThreadDisplayActivity>;

/**
 * Authoritative live 1:1 primary thread for a bot.
 * Never falls back to historical or archived threads, and never crosses into room subchannels.
 */
export function resolveActiveBotPrimaryThread(
  snap?: KernelSnapshot,
  bot?: BotRecord,
): SnapshotThread | undefined {
  if (!snap || !bot || bot.mode !== "persistent" || !bot.activeThreadId) return undefined;
  return snap.threads.find(
    (t) =>
      t.threadId === bot.activeThreadId &&
      t.originKind !== "room" &&
      !t.archived &&
      t.status !== "load_error",
  );
}

/**
 * Authoritative displayable 1:1 primary thread for a bot (allows showing load_error recovery
 * on the current active thread, while strictly excluding archived threads and room subchannels).
 * When activeThreadId is cleared (e.g. after `/new`), returns undefined so UI shows a clean session.
 */
export function resolveDisplayBotPrimaryThread(
  snap?: KernelSnapshot,
  bot?: BotRecord,
): SnapshotThread | undefined {
  if (!snap || !bot || bot.mode !== "persistent" || !bot.activeThreadId) return undefined;
  return snap.threads.find(
    (t) => t.threadId === bot.activeThreadId && t.originKind !== "room" && !t.archived,
  );
}

/** Typed bot session reset through RemoteKernelClient.resetBot, updating local workbench state. */
export async function resetBotSession(
  nodeId: string,
  botId: string,
  opts?: { clearPrevious?: boolean },
): Promise<BotRecord> {
  const clearPrevious = opts?.clearPrevious !== false;
  const remote = governanceClient(nodeId);
  const updatedBot =
    typeof remote.resetBot === "function"
      ? await remote.resetBot(botId, { clearPrevious })
      : await RemoteKernelClient.prototype.resetBot.call(remote, botId, { clearPrevious });
  applyWorkbenchEvent(nodeId, { type: "bot-updated", bot: updatedBot });
  return updatedBot;
}

/** Shared action to create the default persistent "桌宠助理" bot and bind mascot state to it. */
export async function createAndBindDefaultMascotBot(
  node: NodeView,
  opts?: {
    persistBinding?: (boundBotKey: string, created: BotRecord) => Promise<void> | void;
  },
): Promise<{ bot: BotRecord; boundBotKey: string }> {
  if (!node.snapshot) {
    throw new WorkbenchInputError("当前没有可用在线节点，请先连接设备");
  }
  const defaults = draftDefaults(node.snapshot, undefined, undefined, node.config.nodeId);
  if (!defaults.entryId) {
    throw new WorkbenchInputError("请先配置可用智能体后再创建桌宠助理");
  }
  const created = await createBot(node.config.nodeId, {
    name: MASCOT_BOT_TEMPLATE.name,
    mode: MASCOT_BOT_TEMPLATE.mode,
    entryId: defaults.entryId,
    ...(defaults.modelId ? { modelId: defaults.modelId } : {}),
    recipeContent: `# ${MASCOT_BOT_TEMPLATE.name}\n\n${MASCOT_BOT_TEMPLATE.recipe}\n`,
  });
  const boundBotKey = `${node.config.nodeId}:${created.botId}`;
  if (opts?.persistBinding) {
    await opts.persistBinding(boundBotKey, created);
  } else if (typeof window !== "undefined" && window.synDesktop?.mascotUpdateState) {
    await window.synDesktop.mascotUpdateState({ boundBotKey });
  }
  return { bot: created, boundBotKey };
}

/**
 * Shared bot destination & first-turn atomic permission helper.
 * Used directly by ActiveThreadView (botAutoNew) and composed by useBotChatController across all 3 shells.
 */
export function useBotDestination(key: string, snap?: KernelSnapshot, bot?: BotRecord) {
  const choice = useComposerEnhancements((s) => s.entries[key]?.botPermission);
  const value = choice?.mode;
  const change = (mode: PermissionMode) => setComposerBotPermission(key, mode);
  const active = resolveActiveBotPrimaryThread(snap, bot);
  const project =
    snap?.projects.find((p) => p.projectId === (active?.projectId ?? bot?.projectId)) ??
    snap?.projects.find((p) => p.isSystem);
  const inherited =
    active?.effectivePermissionMode ??
    active?.permissionMode ??
    project?.effectivePermissionMode ??
    project?.defaultPermissionMode ??
    snap?.settings?.defaultPermissionMode;

  function check() {
    if (value && !bot?.supportsMessagePermission) {
      throw new WorkbenchInputError("当前设备还不支持为助手首句指定权限，本次未发送。请先更新该设备。");
    }
  }

  async function send(nodeId: string, botId: string, input: BotDestinationInput): Promise<SendBotMessageResponse> {
    const { text, attachments, effort, workflowIds, referencedThreadIds, docRef, openingDocs } = input;
    const hasCustomOpeningDocs = Boolean(
      openingDocs &&
        (openingDocs.whoamiEnabled !== DEFAULT_OPENING_DOCS.whoamiEnabled ||
          openingDocs.agentsMdEnabled !== DEFAULT_OPENING_DOCS.agentsMdEnabled),
    );
    const response =
      workflowIds?.length || referencedThreadIds?.length || docRef || hasCustomOpeningDocs
        ? await governanceClient(nodeId).sendBotMessage(botId, {
            requestId: crypto.randomUUID(),
            creationSource: "user",
            text,
            ...(attachments?.length ? { attachments } : {}),
            ...(workflowIds?.length ? { workflowIds } : {}),
            ...(referencedThreadIds?.length ? { referencedThreadIds } : {}),
            ...(docRef ? { docRef } : {}),
            ...(openingDocs !== undefined ? { openingDocs } : {}),
            ...(effort !== undefined ? { effort } : {}),
            ...(value ? { permissionMode: value } : {}),
          })
        : value
          ? await submitBotMessage(nodeId, botId, text, attachments, effort, value)
          : effort !== undefined
            ? await submitBotMessage(nodeId, botId, text, attachments, effort)
            : "attachments" in input
              ? await submitBotMessage(nodeId, botId, text, attachments)
              : await submitBotMessage(nodeId, botId, text);
    if (choice && getComposerEntry(key).botPermission === choice) setComposerBotPermission(key);
    return response;
  }

  return { projectId: project?.projectId, threadId: active?.threadId ?? "", inherited, value, change, check, send };
}

export interface BotChatControllerOptions {
  /** Isolated draft / permission key for this bot in the current shell. */
  scopeKey: string;
  /** Target nodeId when resolved and online; undefined when offline/unbound. */
  nodeId?: string;
  /** Target NodeView from workbenchStore. */
  node?: NodeView;
  /** Target BotRecord when available on an online node. */
  bot?: BotRecord;
  /** When true, retains and loads the active primary thread transcript. */
  active?: boolean;
  /**
   * When true (BotShortcut / SpotlightApp), picking a permission while a live active thread
   * already exists updates that thread directly; before a thread exists, it is stored in the
   * scoped composer draft and submitted atomically with POST /api/bots/:id/messages.
   * When false (BotDraftChatView), permission changes always stay in the scoped draft until send.
   */
  eagerThreadPermission?: boolean;
  /**
   * Explicit draft first-turn mode (e.g., BotDraftChatView): never skip permissionMode or silently
   * convert a first-turn draft into a live-thread steer when another window starts an active session.
   */
  draftFirstTurn?: boolean;
  /** Optional error callback for background transcript detail fetches. */
  onLoadError?: (error: unknown) => void;
}

export interface BotChatSendInput extends BotDestinationInput {
  queued?: boolean;
  /** Optional upload step executed inside the per-scope send lock after permission preflight. */
  prepareAttachments?: () => Promise<SendBotMessageRequest["attachments"] | undefined>;
}

export type BotChatSendBlockReason = "needs_approval" | "concurrent_active_session";

export type BotChatSendResult =
  | { sent: false; blockedReason?: BotChatSendBlockReason; message?: string; threadId?: string }
  | { sent: true; mode: "queued" | "steered"; threadId: string; uploaded?: SendBotMessageRequest["attachments"] }
  | {
      sent: true;
      mode: "bot_message";
      response: SendBotMessageResponse;
      threadId?: string;
      uploaded?: SendBotMessageRequest["attachments"];
    };

export interface BotChatController {
  online: boolean;
  snap?: KernelSnapshot;
  activeThread?: SnapshotThread;
  displayThread?: SnapshotThread;
  threadId?: string;
  items?: TranscriptItem[];
  activity: ThreadDisplayActivity;
  running: boolean;
  isLegacyHermes: boolean;
  needsApproval: boolean;
  hasStarted: boolean;
  hasWorktree: boolean;
  targetProjectId?: string;
  botProject?: KernelSnapshot["projects"][number];
  canLiveThreadSend: boolean;
  permissionValue?: PermissionMode;
  permissionInherited?: PermissionMode;
  busy: boolean;
  resetting: boolean;
  stopping: boolean;
  refreshingModels: boolean;
  checkPermissionSupport: () => void;
  changePermission: (mode: PermissionMode) => Promise<void>;
  sendMessage: (input: BotChatSendInput) => Promise<BotChatSendResult>;
  resetSession: (opts?: { clearPrevious?: boolean }) => Promise<BotRecord | undefined>;
  stopRunning: () => Promise<boolean>;
  refreshEntryModels: () => Promise<AcpEntryDescriptor | undefined>;
}

const IDLE_ACTIVITY: ThreadDisplayActivity = {
  running: false,
  streamingOutput: false,
  backgroundWaiting: false,
};

/**
 * Single shared assistant chat controller for BotDraftChatView, BotShortcut, and SpotlightApp.
 * Enforces all 5 behavioral invariants:
 * - No silent fallback when offline/unbound (requires explicit online node + bot).
 * - Atomic first-turn permissionMode submission (never post-send permission patching).
 * - Strict activeThreadId resolution (never resurrects archived/historical threads after /new).
 * - Strict 1:1 primary thread isolation (never crosses into discussion room subchannels).
 * - Unified live steer/queue, reset, stop, model refresh, and history subscription.
 */
export function useBotChatController(opts: BotChatControllerOptions): BotChatController {
  const {
    scopeKey,
    nodeId,
    node,
    bot,
    active = false,
    eagerThreadPermission = true,
    draftFirstTurn = false,
    onLoadError,
  } = opts;
  const isDraftFirstTurn = Boolean(draftFirstTurn || !eagerThreadPermission);
  const online = Boolean(node?.status === "online" && nodeId && bot);
  const snap = online ? node?.snapshot : undefined;
  const activeThread = resolveActiveBotPrimaryThread(snap, bot);
  const displayThread = resolveDisplayBotPrimaryThread(snap, bot);
  const threadId = displayThread?.threadId;
  const destination = useBotDestination(scopeKey, snap, bot);
  const items = useWorkbench((s) =>
    active && online && nodeId && threadId ? s.botItemsByThread[`${nodeId}:${threadId}`] : undefined,
  );
  const activity =
    online && displayThread && nodeId
      ? deriveThreadDisplayActivity({ nodeId, thread: displayThread, items })
      : IDLE_ACTIVITY;
  const running = activity.running;
  const isLegacyHermes = isLegacyHermesEntryId(displayThread?.entryId ?? bot?.entryId);
  const needsApproval = Boolean(
    displayThread?.status === "waiting_approval" ||
      (threadId && snap?.pendingApprovals?.some((a) => a.threadId === threadId)),
  );
  const hasStarted = isThreadStartedForComposer({
    thread: displayThread,
    items,
    loading: Boolean(active && online && threadId && items === undefined),
    running,
  });
  const botProjectId = bot?.projectId ?? displayThread?.projectId;
  const botProject = snap?.projects.find((p) => p.projectId === botProjectId && !p.isSystem);
  const hasWorktree = Boolean(bot?.useWorktree || displayThread?.worktree?.status === "active");
  const canLiveThreadSend = Boolean(
    online && bot && bot.mode === "persistent" && activeThread && !needsApproval && !isDraftFirstTurn && !destination.value,
  );

  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(() => new Set());
  const busyKeysRef = useRef<Set<string>>(new Set());
  const [resetting, setResetting] = useState(false);
  const resetLockRef = useRef(false);
  const [stopping, setStopping] = useState(false);
  const stopLockRef = useRef(false);
  const [refreshingModels, setRefreshingModels] = useState(false);
  const refreshLockRef = useRef(false);
  const onLoadErrorRef = useRef(onLoadError);
  onLoadErrorRef.current = onLoadError;

  const busy = busyKeys.has(scopeKey);
  const seq = snap?.seq;
  const epoch = snap?.epoch;

  useEffect(() => {
    if (active && online && nodeId && threadId) {
      return retainBotView(`${nodeId}:${threadId}`);
    }
  }, [active, online, nodeId, threadId]);

  useEffect(() => {
    if (active && online && nodeId && threadId) {
      void loadBotThreadDetail(nodeId, threadId).catch((error) => {
        onLoadErrorRef.current?.(error);
      });
    }
  }, [active, online, nodeId, threadId, seq, epoch]);

  function enterBusy(key: string): boolean {
    if (busyKeysRef.current.has(key)) return false;
    busyKeysRef.current.add(key);
    setBusyKeys(new Set(busyKeysRef.current));
    return true;
  }

  function leaveBusy(key: string) {
    if (!busyKeysRef.current.has(key)) return;
    busyKeysRef.current.delete(key);
    setBusyKeys(new Set(busyKeysRef.current));
  }

  const permissionValue =
    eagerThreadPermission && activeThread
      ? (activeThread.permissionMode ?? destination.value)
      : destination.value;

  async function changePermission(mode: PermissionMode): Promise<void> {
    if (!online || !nodeId || !bot) return;
    if (eagerThreadPermission && activeThread) {
      await updateThread(nodeId, activeThread.threadId, { permissionMode: mode });
      if (getComposerEntry(scopeKey).botPermission) setComposerBotPermission(scopeKey);
      return;
    }
    destination.change(mode);
  }

  async function refreshConcurrentNodeState(targetNodeId: string, targetNode?: NodeView, targetThreadId?: string): Promise<void> {
    try {
      const remote = governanceClient(targetNodeId);
      if (typeof remote?.snapshot === "function" && targetNode?.config) {
        const nextSnap = await remote.snapshot();
        if (nextSnap) {
          handleNodeSnapshot(targetNodeId, targetNode.config, nextSnap, remote);
        }
      }
      if (targetThreadId) {
        await loadBotThreadDetail(targetNodeId, targetThreadId);
      }
    } catch (error) {
      if (onLoadErrorRef.current) onLoadErrorRef.current(error);
      else console.warn("[useBotChatController] failed to refresh node state after send guard", error);
    }
  }

  function inspectLatestSendContext(targetNodeId: string, targetBot: BotRecord, queued: boolean) {
    const storeNode =
      typeof useWorkbench.getState === "function" ? useWorkbench.getState()?.nodes?.[targetNodeId] : undefined;
    const latestNode = storeNode ?? node;
    const latestOnline = Boolean(latestNode?.status === "online" && latestNode?.snapshot);
    const latestSnap = latestOnline ? latestNode?.snapshot : undefined;
    const latestBot = latestSnap?.bots.find((b) => b.botId === targetBot.botId) ?? targetBot;
    const latestActiveThread = resolveActiveBotPrimaryThread(latestSnap, latestBot);
    const latestDisplayThread = resolveDisplayBotPrimaryThread(latestSnap, latestBot);
    const latestThreadId = latestDisplayThread?.threadId;
    const latestNeedsApproval = Boolean(
      latestDisplayThread?.status === "waiting_approval" ||
        (latestThreadId && latestSnap?.pendingApprovals?.some((a) => a.threadId === latestThreadId)),
    );
    const latestRunning = Boolean(
      latestDisplayThread &&
        deriveThreadDisplayActivity({ nodeId: targetNodeId, thread: latestDisplayThread, items }).running,
    );
    const hasPendingDraftPermission = Boolean(destination.value || getComposerEntry(scopeKey).botPermission?.mode);
    const latestCanLiveThread = Boolean(latestOnline && latestBot.mode === "persistent" && latestActiveThread);
    const blockedConcurrent = Boolean(
      (isDraftFirstTurn || hasPendingDraftPermission) && latestCanLiveThread && latestActiveThread && (latestRunning || queued),
    );
    return {
      latestNode,
      latestOnline,
      latestBot,
      latestActiveThread,
      latestThreadId,
      latestNeedsApproval,
      latestRunning,
      latestCanLiveThread,
      blockedConcurrent,
    };
  }

  async function sendMessage(input: BotChatSendInput): Promise<BotChatSendResult> {
    if (!online || !nodeId || !bot || isLegacyHermes) return { sent: false };
    const submittedKey = scopeKey;
    if (!enterBusy(submittedKey)) return { sent: false };
    try {
      const { queued = false, prepareAttachments, ...destInput } = input;
      const pre = inspectLatestSendContext(nodeId, bot, queued);
      if (!pre.latestOnline || isLegacyHermesEntryId(pre.latestBot.entryId)) return { sent: false };
      if (pre.latestNeedsApproval) {
        if (isDraftFirstTurn) void refreshConcurrentNodeState(nodeId, pre.latestNode, pre.latestThreadId);
        return {
          sent: false,
          blockedReason: "needs_approval",
          message: "当前对话有待审批操作，请先处理待审批项后再发送",
          threadId: pre.latestThreadId,
        };
      }
      if (pre.blockedConcurrent && pre.latestActiveThread) {
        void refreshConcurrentNodeState(nodeId, pre.latestNode, pre.latestActiveThread.threadId);
        return {
          sent: false,
          blockedReason: "concurrent_active_session",
          message: "该助手已有其他窗口新开并正在运行会话，已保留当前草稿并刷新状态，请先查看该会话",
          threadId: pre.latestActiveThread.threadId,
        };
      }

      const preLiveThread = Boolean(pre.latestCanLiveThread && pre.latestActiveThread && (pre.latestRunning || queued));
      if (!preLiveThread) {
        destination.check();
      }
      const uploaded = prepareAttachments ? await prepareAttachments() : destInput.attachments;
      const attArg = uploaded?.length ? uploaded : undefined;

      const post = prepareAttachments ? inspectLatestSendContext(nodeId, bot, queued) : pre;
      if (!post.latestOnline || isLegacyHermesEntryId(post.latestBot.entryId)) return { sent: false };
      if (post.latestNeedsApproval) {
        if (isDraftFirstTurn) void refreshConcurrentNodeState(nodeId, post.latestNode, post.latestThreadId);
        return {
          sent: false,
          blockedReason: "needs_approval",
          message: "当前对话有待审批操作，请先处理待审批项后再发送",
          threadId: post.latestThreadId,
        };
      }
      if (post.blockedConcurrent && post.latestActiveThread) {
        void refreshConcurrentNodeState(nodeId, post.latestNode, post.latestActiveThread.threadId);
        return {
          sent: false,
          blockedReason: "concurrent_active_session",
          message: "该助手已有其他窗口新开并正在运行会话，已保留当前草稿并刷新状态，请先查看该会话",
          threadId: post.latestActiveThread.threadId,
        };
      }

      const effectiveEffort =
        destInput.effort !== undefined ? destInput.effort : (post.latestBot.effort ?? post.latestActiveThread?.effort ?? undefined);
      const shouldUseLiveThread = Boolean(post.latestCanLiveThread && post.latestActiveThread && (post.latestRunning || queued));

      if (shouldUseLiveThread && post.latestActiveThread) {
        const sendLive = queued ? queueMessageToNode : steerMessageToNode;
        await sendLive(
          nodeId,
          post.latestActiveThread.threadId,
          destInput.text,
          post.latestActiveThread.entryId,
          undefined,
          destInput.workflowIds?.length ? destInput.workflowIds : undefined,
          destInput.referencedThreadIds?.length ? destInput.referencedThreadIds : undefined,
          attArg,
          undefined,
          effectiveEffort,
        );
        return { sent: true, mode: queued ? "queued" : "steered", threadId: post.latestActiveThread.threadId, uploaded: attArg };
      }

      const payload: BotDestinationInput = {
        text: destInput.text,
        ...(attArg ? { attachments: attArg } : "attachments" in destInput ? { attachments: destInput.attachments } : {}),
        ...(destInput.workflowIds?.length ? { workflowIds: destInput.workflowIds } : {}),
        ...(destInput.referencedThreadIds?.length ? { referencedThreadIds: destInput.referencedThreadIds } : {}),
        ...(destInput.docRef ? { docRef: destInput.docRef } : {}),
        ...(destInput.openingDocs !== undefined ? { openingDocs: destInput.openingDocs } : {}),
        ...(effectiveEffort !== undefined ? { effort: effectiveEffort } : {}),
      };
      const response = await destination.send(nodeId, post.latestBot.botId, payload);
      return {
        sent: true,
        mode: "bot_message",
        response,
        threadId: response?.thread?.threadId,
        uploaded: attArg,
      };
    } finally {
      leaveBusy(submittedKey);
    }
  }

  async function resetSession(resetOpts?: { clearPrevious?: boolean }): Promise<BotRecord | undefined> {
    if (!online || !nodeId || !bot || resetLockRef.current || busyKeysRef.current.has(scopeKey)) {
      return undefined;
    }
    if (running) {
      throw new WorkbenchInputError("请等本轮结束后再新开对话");
    }
    resetLockRef.current = true;
    setResetting(true);
    enterBusy(scopeKey);
    try {
      const updated = await resetBotSession(nodeId, bot.botId, resetOpts);
      setComposerBotPermission(scopeKey);
      return updated;
    } finally {
      resetLockRef.current = false;
      setResetting(false);
      leaveBusy(scopeKey);
    }
  }

  async function stopRunning(): Promise<boolean> {
    if (!online || !nodeId || !threadId || stopLockRef.current) return false;
    stopLockRef.current = true;
    setStopping(true);
    try {
      await cancelThread(threadId, nodeId);
      return true;
    } finally {
      stopLockRef.current = false;
      setStopping(false);
    }
  }

  async function refreshEntryModels(): Promise<AcpEntryDescriptor | undefined> {
    if (!online || !nodeId || !bot || refreshLockRef.current) return undefined;
    refreshLockRef.current = true;
    setRefreshingModels(true);
    try {
      return await refreshModels(nodeId, bot.entryId);
    } finally {
      refreshLockRef.current = false;
      setRefreshingModels(false);
    }
  }

  return {
    online,
    snap,
    activeThread,
    displayThread,
    threadId,
    items,
    activity,
    running,
    isLegacyHermes,
    needsApproval,
    hasStarted,
    hasWorktree,
    targetProjectId: destination.projectId,
    botProject,
    canLiveThreadSend,
    permissionValue,
    permissionInherited: destination.inherited,
    busy,
    resetting,
    stopping,
    refreshingModels,
    checkPermissionSupport: destination.check,
    changePermission,
    sendMessage,
    resetSession,
    stopRunning,
    refreshEntryModels,
  };
}
