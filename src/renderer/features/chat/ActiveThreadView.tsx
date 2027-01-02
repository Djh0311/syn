import { historyEndLabel } from "../../store/prevThreadPagination";
import { resolveUnifiedThreadStatus } from "../../../shared/threadDisplayStatus";
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { Zap } from "lucide-react";
import { toast } from "sonner";
import { resetBotSession, useBotChatController } from "../../store/useBotChatController";
import { resolveFastMode } from "../../../shared/fastMode";
import { BotErrorRecoveryNotice, ThreadErrorRecoverySection, useBotRecoveryActions, useTranscriptJump } from "./BotDraftChatView";
import { BtwAsideCard } from "../../widgets/ChatCore/BtwAsideCard";
import { ChatComposer } from "../../widgets/ChatCore/ChatComposer";
import { AttachmentNoticeBar } from "../../widgets/ChatCore/AttachmentNoticeBar";
import { ChatTranscript } from "../../widgets/ChatCore/ChatTranscript";
import {
  ActiveThreadHeader,
  ComposerWithSideAction,
  DraftAttachmentChip,
  SideChatToggle,
  TerminalToggle,
  ThreadContext,
  composeDocMessage,
  enableModelsHint,
  floatingBodyReserve,
  floatingDockReserve,
  floatingStickyRightClass,
  noCatalogHint,
  restoreFailedThreadDraft,
  submitChatMessage,
  uploadAttachments,
  useImageDraft,
  type Files,
} from "../../widgets/ChatCore/ContextBadge";
import { isThreadStartedForComposer } from "../../widgets/ChatCore/threadStartState";
import { clearComposerDraft, getComposerEntry, stashComposerDraft } from "../../store/composerEnhancements";
import { applyActiveThreadModelSelect, EntryLoggedOutBanner, resolveLiveModelEntries, useThreadQueueSync } from "./chatModelHelpers";
import { FollowUpQueueBar } from "../../widgets/ChatCore/FollowUpQueueBar";
import { HandoffModal } from "../../widgets/HandoffComposer";
import { openHandoff, setHandoffDraft, useHandoffDraft } from "../../store/handoffDraft";
import { BotMemoryDrawer } from "../../widgets/AppShell/BotMemoryDrawer";
import { ModelPicker, entryDisplayName } from "../../widgets/ChatCore/ModelPicker";
import { PermissionPicker } from "../../widgets/ChatCore/PermissionPicker";
import { PlanPanel } from "../../widgets/ChatCore/PlanPanel";
import { BackgroundWaitBanner } from "../../widgets/ChatCore/BackgroundWaitBanner";
import { QuestionCard } from "../../widgets/ChatCore/QuestionCard";
import { TurnScrubber } from "../../widgets/ChatCore/TurnScrubber";
import { Btn, RightPanelContext, cn, formatTime, isWindowsDesktop } from "../../ui";
import { chatComposerWidthClass, chatTranscriptWidthClass, chatWidthModeAttr } from "../../widgets/ChatCore/chatLayoutWidth";
import { ACTIVE_STREAM_WINDOW_MS, deriveThreadDisplayActivity, getLastVisibleDeltaAt, isLegacyHermesEntryId, type ThreadWithActivity } from "../../store/threadActivityState";
import { useTranscriptScroll } from "../../widgets/ChatCore/useTranscriptScroll";
import { WorkflowChips, WorkflowPicker } from "../../widgets/ChatCore/WorkflowPicker";
import { WorktreeBar, worktreeView } from "../../widgets/ChatCore/WorktreeBar";
import { PureLaborReviewBar, isPureLaborReviewThread } from "../../widgets/ChatCore/PureLaborReviewBar";
import { probeEntryModels } from "../../store/modelProbe";
import { addQuote, clearSentQuotes, composeQuoteMessage, removeQuote, useQuoteSelection, type QuoteItem, type QuoteSelection } from "../../store/quoteSelection";
import { useWorkflows } from "../../store/useWorkflows";
import { normalizeBrandId } from "../../../shared/brandCatalog";
import { splitLegacyModelEffort } from "../../../shared/modelIdentity";
import { findPermissionConfigOption } from "../../../shared/permissionTranslation";
import { type KernelSnapshot, type RetryLineage, type TranscriptItem } from "../../../shared/protocol";
import {
  cancelThread,
  clearPendingDocRef,
  compactThread,
  ensureThreadItemLoaded,
  errorLabel,
  forkThread,
  governanceClient,
  isEntryModelAvailable,
  isPoisonedDoubleEffortModelId,
  refreshModels,
  sanitizePoisonedModelId,
  selectThread,
  setThreadConfigOption,
  getNavigationGeneration,
  setThreadDraft,
  setThreadReferences,
  setThreadWorkflows,
  startNewChat,
  updateThreadPermissionMode,
  useWorkbench,
  type NodeView,
} from "../../store/workbenchStore";

export function ActiveThreadView({
  node,
  thread,
  toggleTerminal,
  terminalOpen,
  onOpenGatewaySettings,
  onOpenModels,
  onManageWorkflows,
  onBackArchived,
}: {
  node: NodeView;
  thread: KernelSnapshot["threads"][number];
  drawer: boolean;
  toggleTerminal?: () => void;
  toggleDrawer: () => void;
  terminalOpen?: boolean;
  onManageWorkflows?: (nodeId: string) => void;
  onManageMcp?: () => void;
  onBackArchived?: () => void;
  onOpenGatewaySettings?: () => void;
  onOpenModels?: () => void;
}) {
  const oldestPageCursor = useWorkbench((s) => s.oldestPageCursor);
  const items = useWorkbench((s) => s.items);
  const userPrompts = useWorkbench((s) => s.userPrompts);
  const loading = useWorkbench((s) => s.loading);
  const detailError = useWorkbench((s) => s.detailError);
  const { threadId } = thread;
  const { queuedMessages, mutate: mutateQueue, stopAndClear: stopAndClearQueue } = useThreadQueueSync(
    node.config.nodeId,
    threadId,
    thread.queuedCount,
  );
  const docRef = useWorkbench((s) =>
    s.pendingDocRef?.nodeId === node.config.nodeId && s.selected?.threadId === threadId ? s.pendingDocRef : null,
  );
  const draftKey = node.config.nodeId + ":" + threadId;
  const imageDraft = useImageDraft(draftKey);
  const input = useWorkbench((s) => s.draftsByThread[draftKey] ?? "");
  const quotes = useQuoteSelection((s) => s.quotes[draftKey]);
  function setInput(next: string | ((value: string) => string)) {
    setThreadDraft(draftKey, typeof next === "string" ? next : next(useWorkbench.getState().draftsByThread[draftKey] ?? ""));
  }
  const activeScope = useRef(draftKey);
  activeScope.current = draftKey;
  const [entryChoice, setEntry] = useState("");
  const [modelChoice, setModel] = useState<string>();
  const [effortChoice, setEffortChoice] = useState<string>();
  const composer = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const focusComposer = () => {
      const active = document.activeElement;
      const typing = active instanceof HTMLElement && (active.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName));
      if (!typing && !document.querySelector('[aria-modal="true"]')) composer.current?.focus({ preventScroll: true });
    };
    if (typeof requestAnimationFrame !== "function") {
      focusComposer();
      return;
    }
    const raf = requestAnimationFrame(focusComposer);
    return () => cancelAnimationFrame(raf);
  }, []);
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const lock = useRef(false);
  const { scroll, content, sentinel, detached, newCount, retry, historyState, toBottom, scrollProps } =
    useTranscriptScroll(node.config.nodeId, threadId, items, oldestPageCursor, loading, detailError);
  const { revealTarget, revealItemOnThread } = useTranscriptJump({ nodeId: node.config.nodeId, threadId, loading, scroll });

  const online = node.status === "online";
  const snap = node.snapshot!;
  const isLegacyHermes = isLegacyHermesEntryId(thread.entryId);
  const running = ["running", "waiting_approval"].includes(thread.status);
  const targetEntryId = entryChoice || thread.entryId;
  const entry =
    snap.entries.find((e) => e.id === targetEntryId) ??
    snap.entries.find((e) => normalizeBrandId(e.id) === normalizeBrandId(targetEntryId));
  const rawRequestedModel =
    modelChoice ??
    (entry && (entry.id === thread.entryId || normalizeBrandId(entry.id) === normalizeBrandId(thread.entryId)) ? thread.modelId : undefined) ??
    "";
  const sanitizedRequestedModel = sanitizePoisonedModelId(rawRequestedModel);
  const requestedModel =
    rawRequestedModel && isPoisonedDoubleEffortModelId(rawRequestedModel) && entry?.models.length && !isEntryModelAvailable(entry, sanitizedRequestedModel)
      ? ""
      : sanitizedRequestedModel;

  useEffect(() => {
    if (!online || !entry?.installed || entry.models.length) return;
    void probeEntryModels(node.config.nodeId, entry.id).catch((e) => toast.error(errorLabel(e)));
  }, [online, node.config.nodeId, entry?.id, entry?.installed, entry?.models.length]);

  const baseOfModel = (m: string) => splitLegacyModelEffort(m ?? "").modelId;
  const isModelInCatalog = (mId: string) =>
    !isPoisonedDoubleEffortModelId(mId) &&
    (!entry?.managedCatalog || entry.models.some((m) => m.modelId === mId || m.modelId === baseOfModel(mId)));

  useEffect(() => {
    if (modelChoice && isPoisonedDoubleEffortModelId(modelChoice)) {
      const cleaned = sanitizePoisonedModelId(modelChoice);
      setModel(!cleaned || (entry?.models.length && !isEntryModelAvailable(entry, cleaned)) ? "" : cleaned);
      return;
    }
    if (entry?.managedCatalog && modelChoice && !isModelInCatalog(modelChoice)) setModel("");
  }, [modelChoice, entry]);

  const closedModel = Boolean(entry?.managedCatalog && requestedModel && !isModelInCatalog(requestedModel));
  const model = closedModel ? "" : requestedModel;
  const storeSending = useWorkbench((s) => !!s.sendingThreads[node.config.nodeId + ":" + threadId]);
  const isBusy = busy || storeSending;
  const pending = useMemo(
    () => (node.status === "unauthorized" ? [] : snap.pendingApprovals.filter((p) => p.threadId === threadId)),
    [node.status, snap.pendingApprovals, threadId],
  );
  // Send turns into Stop in the same spot; arm it shortly after so a double-click on Send never stops the turn it just started.
  const [stopArmed, setStopArmed] = useState(running);
  useEffect(() => {
    if (!running) { setStopArmed(false); return; }
    const timer = setTimeout(() => setStopArmed(true), 800);
    return () => clearTimeout(timer);
  }, [running]);
  const rightPanel = useContext(RightPanelContext);
  const [stickyPrompt, setStickyPrompt] = useState(false);
  const runtime = snap.threadRuntimeByThread?.[threadId];
  const lastUser = useMemo(() => items.findLast((x) => x.type === "user"), [items]);
  const [, setActivityTick] = useState(0);
  const activity = deriveThreadDisplayActivity({ nodeId: node.config.nodeId, thread, items });
  const legacyDeltaAt = running && (thread as ThreadWithActivity).streamingOutput === undefined ? getLastVisibleDeltaAt(node.config.nodeId, threadId) : 0;
  useEffect(() => {
    if (!running || !legacyDeltaAt) return;
    const remain = Math.max(50, ACTIVE_STREAM_WINDOW_MS - (Date.now() - legacyDeltaAt) + 30);
    const timer = setTimeout(() => setActivityTick((n) => n + 1), remain);
    return () => clearTimeout(timer);
  }, [running, legacyDeltaAt]);

  async function act(task: () => Promise<unknown>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    try { await task(); } catch (e) { toast.error(errorLabel(e)); } finally { lock.current = false; setBusy(false); }
  }

  const workflows = useWorkflows(node.config.nodeId);
  const selectedIds = useWorkbench((s) => s.selectedWorkflowIdsByKey[draftKey]);
  const picker = { items: workflows?.data?.items ?? [], ids: selectedIds ?? [], disabled: isBusy || !online || thread.archived, change: (ids: string[]) => setThreadWorkflows(draftKey, ids) };
  const references = useWorkbench((s) => s.referencedIdsByKey?.[draftKey]);
  const { liveModelOption, liveEffortOption, hasActiveSessionForLiveModels, activeEntryForLive, absorbEffortInModelPicker, entriesWithLiveModels } = useMemo(() => resolveLiveModelEntries(snap.entries, thread, runtime), [snap.entries, thread, runtime]);
  const syncedEffort =
    (absorbEffortInModelPicker && hasActiveSessionForLiveModels ? liveEffortOption?.currentValue : undefined) ??
    thread.effort ??
    (absorbEffortInModelPicker ? liveEffortOption?.currentValue : undefined);
  useEffect(() => { setEffortChoice(undefined); setModel(undefined); setEntry(""); }, [threadId, node.config.nodeId]);
  useEffect(() => {
    if (effortChoice && syncedEffort?.toLowerCase() === effortChoice.toLowerCase()) setEffortChoice(undefined);
  }, [effortChoice, syncedEffort]);
  const bot = thread.botId ? snap.bots.find((b) => b.botId === thread.botId) : undefined;
  const botApproval = !!bot && (pending.length > 0 || thread.status === "waiting_approval");
  const botFreshSession = Boolean(bot && (thread.archived || (bot.mode === "persistent" && bot.activeThreadId !== threadId)));
  const botAutoNew = Boolean(bot && (bot.mode === "oneshot" || thread.archived || thread.status === "load_error" || bot.activeThreadId !== threadId));
  const botChat = useBotChatController({
    scopeKey: draftKey, nodeId: node.config.nodeId, node, bot, mainThreadId: threadId, mainThread: thread,
    draftFirstTurn: botFreshSession,
    eagerThreadPermission: !botAutoNew,
  });
  const fast = !botAutoNew && hasActiveSessionForLiveModels && targetEntryId === thread.entryId
    && (!modelChoice || modelChoice === (liveModelOption?.currentValue ?? thread.modelId))
    && runtime?.configCatalogComplete !== false ? resolveFastMode(runtime?.configOptions) : undefined;
  const project = snap.projects.find((p) => p.projectId === thread.projectId);
  const botRecovery = useBotRecoveryActions({
    nodeId: node.config.nodeId,
    bot,
    snap,
    online,
    running,
    onResetSession: () => {
      if (!bot) return;
      useWorkbench.setState({ draftChat: undefined, draftBotChat: { nodeId: node.config.nodeId, botId: bot.botId, text: "" } });
    },
  });

  const [btw, setBtw] = useState<{ question: string; key: number; draftKey: string }>();
  useEffect(() => setBtw(undefined), [threadId, node.config.nodeId]);
  const handoff = useHandoffDraft(draftKey);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const forkKey = useRef("");
  const meta = thread.handoffMeta;
  const { worktree, handoffHint } = worktreeView(thread, snap.threads);
  const parentId = (meta?.fromThreadId ?? thread.previousThreadId) || undefined;
  const label = (id?: string) => (id ? entryDisplayName(snap.entries.find((e) => e.id === id) ?? { id, label: id }) : "原智能体");

  function command(name: string, note?: string, rawCommandDraft = useWorkbench.getState().draftsByThread[draftKey] ?? "") {
    if (!online || isBusy || lock.current || thread.archived) return;
    if (name === "new" && bot && running) { toast.info("请等本轮结束后再新开对话"); return; }
    if (name === "fork" && thread.worktree?.status === "active") { toast.info("这个对话有进行中的工作副本：请先合并或丢弃，或改用「换智能体」交接"); return; }
    if (name === "handoff" && running) { toast.info("请等本轮结束后交接"); return; }
    if (rawCommandDraft) {
      setThreadDraft(draftKey, "");
      clearComposerDraft(draftKey);
    }
    void act(async () => {
      try {
        if (name === "new") {
          if (bot) {
            await resetBotSession(node.config.nodeId, bot.botId, { clearPrevious: true });
            useWorkbench.setState({ draftChat: undefined, draftBotChat: { nodeId: node.config.nodeId, botId: bot.botId, text: "" } });
          } else {
            startNewChat({ nodeId: node.config.nodeId, projectId: thread.projectId, fresh: true });
          }
        }
        if (name === "fork") {
          await forkThread(threadId, (forkKey.current ||= crypto.randomUUID()));
          forkKey.current = "";
          toast.success("已打开分叉对话");
        }
        if (name === "handoff") openHandoff(draftKey, note, rawCommandDraft);
        if (name === "compact") {
          const result = await compactThread(threadId);
          if (!result.ok) {
            if (!result.supported) toast.info("这个智能体不支持压缩上下文，可用 /handoff 换新对话继续");
            else if (result.suggestion === "handoff") toast.info("未能确认已压缩，可用 /handoff 换新对话继续");
            else throw new Error("上下文压缩失败");
            if (rawCommandDraft && !(useWorkbench.getState().draftsByThread[draftKey] ?? "").trim()) {
              restoreFailedThreadDraft({ draftKey, failedText: rawCommandDraft, silentToast: true });
            }
          } else {
            toast.success("上下文已压缩");
          }
        }
      } catch (err) {
        if (rawCommandDraft) {
          restoreFailedThreadDraft({ draftKey, failedText: rawCommandDraft, error: err });
          return;
        }
        throw err;
      }
    });
  }
  const commandRef = useRef(command);
  commandRef.current = command;
  useEffect(() => {
    const onThreadAction = (e: Event) => {
      const detail = (e as CustomEvent<{ threadId?: string; action?: "compact" | "handoff" }>).detail;
      if (!detail || detail.threadId !== threadId || !detail.action) return;
      if (!running && online && !thread.archived) commandRef.current(detail.action, undefined, "");
    };
    window.addEventListener("syn-thread-action", onThreadAction);
    return () => window.removeEventListener("syn-thread-action", onThreadAction);
  }, [threadId, running, online, thread.archived]);

  function editUserItem(item: Extract<TranscriptItem, { type: "user" }>) {
    if (item.threadId && item.threadId !== threadId) return;
    stashComposerDraft(draftKey, {
      text: input, fragments: getComposerEntry(draftKey).fragments, cursor: composer.current?.selectionStart ?? input.length,
      workflows: selectedIds ?? [], refs: references ?? [],
    });
    setInput(item.text);
    imageDraft.setUploaded(item.attachments);
    setThreadWorkflows(draftKey, item.workflows?.map((w) => w.id) ?? []);
    setThreadReferences(draftKey, item.referencedThreads?.map((r) => r.threadId) ?? []);
    composer.current?.focus();
    toast("已填入输入框，原消息保留");
  }

  function clearComposerOptimistically(
    sentQuotes: QuoteSelection[],
    hadAttachments: boolean,
    hadRefs: boolean,
    hadWorkflows: boolean,
    hadDocRef: typeof docRef,
  ) {
    setThreadDraft(draftKey, "");
    clearComposerDraft(draftKey, { keepBotPermission: botAutoNew });
    if (hadAttachments) imageDraft.clear();
    if (hadRefs && useWorkbench.getState().referencedIdsByKey[draftKey] === references) setThreadReferences(draftKey, []);
    if (hadWorkflows) setThreadWorkflows(draftKey, []);
    if (hadDocRef && hadDocRef === useWorkbench.getState().pendingDocRef) clearPendingDocRef();
    if (sentQuotes.length) clearSentQuotes(draftKey, sentQuotes);
  }

  function submit(text: string, clear: boolean, queued = false, retryOf?: RetryLineage) {
    const aside = /^\/btw(?:\s+([\s\S]*))?$/.exec(text.trim());
    if (aside) {
      if (!aside[1]?.trim()) { toast.info("请在 /btw 后输入问题"); return; }
      if (clear) {
        setThreadDraft(draftKey, "");
        clearComposerDraft(draftKey);
      }
      setBtw({ question: aside[1].trim(), key: Date.now(), draftKey });
      return;
    }
    const syn = clear && /^\/(new|fork|compact)$|^\/(handoff)(?:\s+([\s\S]+))?$/.exec(text.trimEnd());
    if (syn) { command(syn[1] ?? syn[2], syn[3], text); return; }
    const generation = getNavigationGeneration();
    const sentQuotes = clear ? [...(quotes ?? [])] : [];
    const entries = clear ? [...imageDraft.entries] : [];
    const submittedWorkflowIds = clear ? [...(selectedIds ?? [])] : [];
    const submittedRefIds = clear ? [...(references ?? [])] : [];
    const submittedDocRef = clear && docRef?.relPath ? docRef : null;
    const failedText = clear ? text : "";
    const hasQuoteOrDoc = sentQuotes.length > 0 || Boolean(submittedDocRef);
    const message = hasQuoteOrDoc ? composeDocMessage(composeQuoteMessage(text, sentQuotes), submittedDocRef?.relPath) : text;
    if (bot) {
      if ((!message && !entries.length && (clear || !lastUser?.attachments?.length)) || thread.worktree?.status === "handed_off" || !online || isBusy || lock.current) return;
      if (botApproval) { toast.info("请先处理助手待审批项，再发送消息"); return; }
      const wfIds = clear ? selectedIds : lastUser?.workflows?.map((w) => w.id);
      const refIds = clear ? references : lastUser?.referencedThreads?.map((r) => r.threadId);
      const activeDocRef = submittedDocRef ?? undefined;
      const botEffort = effortChoice ?? thread.effort ?? bot.effort ?? undefined;
      if (clear) {
        clearComposerOptimistically(sentQuotes, entries.length > 0, submittedRefIds.length > 0, submittedWorkflowIds.length > 0, submittedDocRef);
      }
      if (!detached) toBottom();
      void act(async () => {
        let uploaded: Files | undefined;
        let activeThreadId: string | undefined;
        try {
          const result = await botChat.sendMessage({
            text: message, effort: botEffort, queued: botFreshSession ? false : queued,
            workflowIds: wfIds, referencedThreadIds: refIds, docRef: activeDocRef, retryOf,
            entryId: entryChoice || undefined, modelId: model || undefined,
            permissionMode: botAutoNew ? botChat.permissionValue : undefined,
            expectedThreadId: botFreshSession ? undefined : threadId,
            prepareAttachments: async () => {
              if (!entries.length) return clear ? undefined : lastUser?.attachments;
              if (!botChat.targetProjectId) throw new Error("找不到助手接收附件的项目，请刷新后重试");
              uploaded = await uploadAttachments(node.config.nodeId, botChat.targetProjectId, botChat.activeThread?.threadId ?? "", entries);
              return uploaded;
            },
          });
          if (!result.sent) throw new Error(result.message ?? "助手暂时无法发送，请核对连接和会话状态");
          activeThreadId = result.threadId;
        } catch (err) {
          if (clear) {
            const state = useWorkbench.getState();
            const latest = state.nodes[node.config.nodeId]?.snapshot?.bots.find((b) => b.botId === bot.botId);
            const active = latest?.previousThreadId === threadId && latest.activeThreadId;
            restoreFailedThreadDraft({
              draftKey: active && state.selected?.threadId === active ? node.config.nodeId + ":" + active : draftKey,
              failedText, workflows: submittedWorkflowIds, refs: submittedRefIds,
              attachments: entries, uploaded: entries.length ? uploaded : undefined,
              quotes: sentQuotes, docRef: submittedDocRef, error: err,
            });
          } else throw err;
          return;
        }
        if (generation === getNavigationGeneration() && activeThreadId && activeThreadId !== threadId) {
          await selectThread(node.config.nodeId, activeThreadId);
        }
      });
      return;
    }
    if ((!message && !entries.length && (clear || !lastUser?.attachments?.length)) || isLegacyHermes || thread.worktree?.status === "handed_off" || !online || isBusy || thread.archived || thread.status === "load_error" || !entry?.installed) return;
    if (entry.managedCatalog && !entry.models.length) { toast.error(enableModelsHint); return; }
    if (lock.current) return;
    const wfIdsToSend = clear ? selectedIds : lastUser?.workflows?.map((w) => w.id);
    const refIdsToSend = clear ? references : lastUser?.referencedThreads?.map((r) => r.threadId);
    if (clear) {
      clearComposerOptimistically(sentQuotes, entries.length > 0, submittedRefIds.length > 0, submittedWorkflowIds.length > 0, submittedDocRef);
    }
    if (!detached) toBottom();
    void act(async () => {
      let uploaded: Files | undefined;
      try {
        if (entries.length) {
          uploaded = await uploadAttachments(node.config.nodeId, thread.projectId, threadId, entries);
        }
        const rawChoiceForSend = modelChoice !== undefined ? sanitizePoisonedModelId(modelChoice) : undefined;
        const cleanChoiceForSend =
          rawChoiceForSend && modelChoice && isPoisonedDoubleEffortModelId(modelChoice) && entry?.models.length && !isEntryModelAvailable(entry, rawChoiceForSend)
            ? ""
            : rawChoiceForSend;
        const effectiveEffortForSend = effortChoice !== undefined ? effortChoice : (thread.effort ?? undefined);
        await submitChatMessage(
          running,
          threadId,
          message,
          entry.id,
          requestedModel && closedModel ? "" : cleanChoiceForSend,
          wfIdsToSend,
          refIdsToSend,
          queued,
          uploaded ?? (clear ? undefined : lastUser?.attachments),
          retryOf,
          effectiveEffortForSend ?? undefined,
          node.config.nodeId,
        );
      } catch (err) {
        if (clear) {
          restoreFailedThreadDraft({
            draftKey,
            failedText,
            workflows: submittedWorkflowIds,
            refs: submittedRefIds,
            attachments: entries,
            uploaded,
            quotes: sentQuotes,
            docRef: submittedDocRef,
            error: err,
          });
        } else {
          throw err;
        }
      }
    });
  }

  const transcriptActionsRef = useRef({
    submit,
    act: (_fn: () => Promise<unknown>) => Promise.resolve(),
    editUserItem: (_item: Extract<TranscriptItem, { type: "user" }>) => {},
    items: [] as TranscriptItem[],
    lastUserText: undefined as string | undefined,
  });
  transcriptActionsRef.current = { submit, act, editUserItem, items, lastUserText: lastUser?.text };
  const canRetryInterrupted = Boolean(lastUser && !running && !isBusy && online && (botAutoNew ? lastUser.createdBy !== "harness_closeout_auto" : !thread.archived && entry?.installed));
  const stableRetryInterrupted = useCallback(() => {
    const text = transcriptActionsRef.current.lastUserText;
    const prompt = transcriptActionsRef.current.items.findLast(i => i.type === "user");
    if (text !== undefined) transcriptActionsRef.current.submit(text, false, false,
      prompt?.createdBy === "harness_closeout_auto" ? { itemId: prompt.itemId } : undefined);
  }, []);
  const stableQuote = useCallback((quote: QuoteItem) => { addQuote(draftKey, quote); composer.current?.focus({ preventScroll: true }); }, [draftKey]);
  const stableFork = useCallback((itemId: string) => {
    const sourceThreadId = transcriptActionsRef.current.items.find((it) => it.itemId === itemId)?.threadId || threadId;
    void transcriptActionsRef.current.act(() => forkThread(sourceThreadId, crypto.randomUUID(), itemId));
  }, [threadId]);
  const stableEditUserItem = useCallback((item: Extract<TranscriptItem, { type: "user" }>) => { transcriptActionsRef.current.editUserItem(item); }, []);

  // Once conversation has started (or while transcript state is still loading), completely clear the below-composer auxiliary bar.
  const hasStarted = isThreadStartedForComposer({ thread, items, loading, running });
  const showProjectAux = !hasStarted && Boolean(project && !project.isSystem);
  const showContextAux = !hasStarted && online;
  const showAuxiliary = !hasStarted && (showProjectAux || showContextAux);
  const openingDocsLocked = running || thread.archived || items.some((i) => i.type === "user");
  const floatingState = rightPanel?.floatingCardState;
  const winWide = isWindowsDesktop();

  return (
    <main data-thread-id={threadId} data-chat-width-mode={chatWidthModeAttr(winWide)} className="@container flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-chat">
      <ActiveThreadHeader
        node={node}
        thread={thread}
        bot={bot}
        parentId={parentId}
        items={items}
        runtime={runtime}
        livePermissionActive={Boolean(findPermissionConfigOption(runtime?.configOptions))}
        busy={busy}
        running={running}
        online={online}
        showOpeningDocs={hasStarted && !loading && online}
        openingDocsLocked={openingDocsLocked}
        act={act}
        onBackArchived={onBackArchived}
        onOpenBotMemory={bot ? () => setMemoryOpen(true) : undefined}
      />
      {bot && (
        <BotMemoryDrawer open={memoryOpen} onClose={() => setMemoryOpen(false)} nodeId={node.config.nodeId} botId={bot.botId} botName={bot.name} />
      )}
      <PureLaborReviewBar key={threadId} nodeId={node.config.nodeId} threadId={threadId} route={thread.entryId + ":" + thread.modelId} selected={Boolean(isPureLaborReviewThread(thread, snap.entries))} online={online} disabled={!online || isBusy} />
      {worktree && <WorktreeBar nodeId={node.config.nodeId} threadId={threadId} meta={worktree} status={thread.status} offline={!online} />}
      <div className="relative flex min-h-0 flex-1">
        <TurnScrubber items={items} allPrompts={userPrompts} onJumpMissing={ensureThreadItemLoaded} onRevealItem={revealItemOnThread} scroll={scroll} onStickyChange={setStickyPrompt} stickyRightClass={floatingStickyRightClass(floatingState)} />
        <div ref={scroll} data-chat-scroll data-thread-id={threadId} tabIndex={0} style={{ overflowAnchor: "none" }} {...scrollProps} className={cn("min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden", floatingBodyReserve(floatingState))}>
          <div ref={content} data-testid="chat-transcript-content" className={cn("mx-auto min-w-0 max-w-full space-y-6 px-6 py-8 @[640px]:px-10 text-[14px] leading-relaxed", chatTranscriptWidthClass(winWide))}>
            <div ref={sentinel} data-history-sentinel className="h-px" aria-hidden="true" />
            {bot && !loading && !detailError && !oldestPageCursor && historyState === "idle" && items.length > 0 && (
              <div role="status" className="text-center text-xs text-muted-foreground">{historyEndLabel(node.config.nodeId, threadId)}</div>
            )}
            {(meta || parentId) && (
              <section className="rounded-lg border bg-card p-3 text-sm">
                <strong>{meta ? <>从 {meta.fromAgentLabel ?? label(meta?.fromEntryId ?? snap.threads.find((t) => t.threadId === parentId)?.entryId)} 交给 {meta?.toAgentLabel ?? label(meta.toEntryId ?? thread.entryId)}</> : "分叉自原对话"}</strong>
                {meta?.note && !meta.firstMessageAutoSent && <p className="min-w-0 max-w-full whitespace-pre-wrap break-words [overflow-wrap:anywhere]">{meta.note}</p>}
                {parentId && <Btn onClick={() => selectThread(node.config.nodeId, parentId)}>查看原对话</Btn>}
              </section>
            )}
            {loading && <p className="text-xs text-muted-foreground">正在同步对话…</p>}
            {detailError && <Btn variant="outline" onClick={() => selectThread(node.config.nodeId, threadId)}>聊天记录没读出来 · 重新读取</Btn>}
            <ChatTranscript
              displayStatus={resolveUnifiedThreadStatus(thread)}
              agy={thread.entryId === "agy" || thread.entryId === "antigravity"}
              onRetryInterrupted={canRetryInterrupted ? stableRetryInterrupted : undefined}
              onQuote={stableQuote}
              onFork={stableFork}
              onEdit={stableEditUserItem}
              revealItemId={revealTarget?.threadId === threadId ? revealTarget.itemId : undefined}
              revealSeq={revealTarget?.threadId === threadId ? revealTarget.seq : undefined}
              items={items}
              pending={pending}
              online={online}
              nodeId={node.config.nodeId}
              projectId={thread.projectId}
              threadId={threadId}
              failure={thread.status === "error" && lastUser?.createdBy !== "harness_closeout_auto" ? thread.errorMessage || "这一轮没有完成" : undefined}
            />
            <ThreadErrorRecoverySection
              nodeId={node.config.nodeId}
              thread={thread}
              project={project}
              entry={entry}
              items={items}
              lastUser={lastUser}
              busy={busy}
              isBusy={isBusy}
              running={running}
              online={online}
              botAutoNew={botAutoNew}
              refreshing={refreshing}
              setRefreshing={setRefreshing}
              act={act}
              submit={submit}
              editUserItem={editUserItem}
              setInput={setInput}
              clearDraftAttachmentsForThread={() => imageDraft.clear()}
              focusComposer={() => composer.current?.focus()}
              onOpenGatewaySettings={onOpenGatewaySettings}
              onOpenHandoff={() => openHandoff(draftKey, "")}
            />
            {bot?.status === "error" && thread.status !== "error" && (
              <BotErrorRecoveryNotice error={bot.lastError || "上次运行出现错误"} refreshing={botRecovery.refreshing} resetting={botRecovery.resetting} onRefresh={botRecovery.onRefresh} onNewSession={botRecovery.onNewSession} />
            )}
          </div>
        </div>
        <div className={cn("absolute inset-x-0 z-30 mx-auto flex h-6 w-fit items-center justify-center rounded-full bg-card px-3 text-xs text-muted-foreground shadow transition-[top]", stickyPrompt ? "top-10" : "top-1", historyState === "idle" && "pointer-events-none opacity-0")} aria-live="polite">
          {historyState === "loading" && <span>正在载入更早消息…</span>}
          {historyState === "error" && <span className="flex items-center gap-2">更早消息没读出来 <button type="button" className="underline" onClick={() => void retry()}>重试</button></span>}
        </div>
        {detached && (
          <button type="button" className="absolute bottom-2 right-4 rounded-full border bg-card px-3 py-1 text-xs shadow" onMouseDown={(event) => event.preventDefault()} onClick={() => toBottom({ smooth: true })}>
            {newCount ? `${newCount} 条新消息 ↓` : "↓ 回到底部"}
          </button>
        )}
      </div>
      <div data-testid="chat-composer-dock" className={cn("w-full shrink-0", floatingDockReserve(floatingState))}>
        <div className={cn("mx-auto w-full px-4 pb-4 pt-1 @[520px]:px-6 @[520px]:pb-5 [&_[data-testid='composer-bottom-left']]:min-w-[min(220px,100%)]", chatComposerWidthClass(winWide))}>
          <PlanPanel plan={runtime?.plan} />
          {thread.autoResume && (
            <div role="status" className="mb-2 flex items-center justify-between gap-3 rounded-xl bg-card px-3 py-2 text-xs shadow-xs">
              <span className="min-w-0">将在 {formatTime(thread.autoResume.resumeAt)} 自动接着跑 · {thread.autoResume.reason}</span>
              <Btn size="xs" variant="outline" disabled={busy || !online} onClick={() => act(async () => { await governanceClient(node.config.nodeId).cancelAutoResume(threadId); toast.success("已取消自动续跑"); })}>取消自动续跑</Btn>
            </div>
          )}
          <EntryLoggedOutBanner
            entry={entry}
            nodeId={node.config.nodeId}
            projectId={thread.projectId}
            disabled={busy || !online}
            onOpenGatewaySettings={onOpenGatewaySettings}
          />
          {isLegacyHermes && (
            <div data-testid="legacy-hermes-readonly-banner" role="status" className="mb-2 flex items-center justify-between gap-2 rounded-xl border bg-card px-3 py-2 text-xs text-muted-foreground shadow-xs">
              <span>Hermes 入口已下线，此历史对话仅供只读浏览</span>
              <Btn variant="outline" size="xs" disabled={running || !online} onClick={() => openHandoff(draftKey, "")}>换智能体继续</Btn>
            </div>
          )}
          <BackgroundWaitBanner backgroundWaiting={activity.backgroundWaiting} backgroundWait={activity.backgroundWait} approvalPending={pending.length > 0 || thread.status === "waiting_approval"} canInterrupt={online && running && stopArmed && entry?.capabilities.cancel !== false && !thread.archived && !isLegacyHermes} stopping={busy} onStop={() => void act(async () => { await cancelThread(threadId, node.config.nodeId); toast("已停止本轮，未执行的排队消息已保留"); })} />
          <QuestionCard nodeId={node.config.nodeId} threadId={threadId} online={online} disabled={thread.archived || isLegacyHermes} />
          <ComposerWithSideAction
            composer={<ChatComposer
                onImages={imageDraft.add}
                onDropFiles={imageDraft.add}
                draftAttachments={imageDraft.entries}
                onRestoreAttachments={imageDraft.setEntries}
                above={
                  <>
                    {imageDraft.entries.map((entry, i) => (
                      <DraftAttachmentChip key={i} entry={entry} nodeId={node.config.nodeId} projectId={thread.projectId} threadId={threadId} remove={() => imageDraft.removeEntry(entry)} />
                    ))}
                    <AttachmentNoticeBar notice={imageDraft.notice} onDismiss={imageDraft.clearNotice} />
                    {btw && (
                      <BtwAsideCard
                        key={btw.key}
                        nodeId={node.config.nodeId}
                        projectId={thread.projectId}
                        threadId={threadId}
                        question={btw.question}
                        close={() => setBtw(undefined)}
                        onFailRestore={(q) => restoreFailedThreadDraft({ draftKey: btw.draftKey, failedText: `/btw ${q}`, silentToast: true })}
                        onRestoreQuestion={(q) => {
                          restoreFailedThreadDraft({ draftKey: btw.draftKey, failedText: `/btw ${q}`, silentToast: true });
                          setBtw(undefined);
                          composer.current?.focus();
                        }}
                      />
                    )}
                    <FollowUpQueueBar
                      queuedMessages={queuedMessages}
                      disabled={!online}
                      onStopAndClear={stopAndClearQueue}
                      change={mutateQueue}
                    />
                    {quotes?.map((q, i) => (
                      <div key={i} data-testid="quote-capsule" className="mb-2 flex items-center gap-2 rounded-lg bg-accent px-3 py-1 text-xs">
                        <span className="truncate">{typeof q === "string" ? q : q.text}</span>
                        <button aria-label="移除引用" onClick={() => removeQuote(draftKey, i)}>×</button>
                      </div>
                    ))}
                    {docRef && (
                      <div className="mb-2 flex items-center justify-between gap-2 rounded-lg bg-accent px-3 py-1.5 text-xs">
                        <span className="truncate" title={docRef.title}>引用知识库：{docRef.relPath}</span>
                        <button aria-label="移除知识库引用" onClick={clearPendingDocRef} className="text-muted-foreground hover:text-foreground">×</button>
                      </div>
                    )}
                    <WorkflowChips {...picker} />
                  </>
                }
                mentions={{ snapshot: snap, nodeId: node.config.nodeId, projectId: thread.projectId, threadId, refs: references ?? [], workflows: picker.items, workflowIds: picker.ids, onChangeWorkflows: picker.change, changeRefs: (ids) => setThreadReferences(draftKey, ids), command }}
                inputRef={composer}
                draftKey={draftKey}
                value={input}
                onChange={setInput}
                onSend={({ queued, textOverride }: { queued: boolean; textOverride?: string }) => submit(textOverride ?? useWorkbench.getState().draftsByThread[draftKey] ?? "", true, running && queued)}
                onStop={() => act(async () => { await cancelThread(threadId); toast("已停止这一轮，已输出的内容都保留着"); })}
                running={running}
                streamingOutput={activity.streamingOutput}
                backgroundWaiting={activity.backgroundWaiting}
                stopReady={stopArmed}
                busy={isBusy}
                locked={isBusy || !online}
                canSend={isLegacyHermes || botApproval ? false : botAutoNew ? Boolean((input.trim() || docRef || imageDraft.entries.length) && online && thread.worktree?.status !== "handed_off") : !((!input.trim() && !docRef && !imageDraft.entries.length) || thread.archived || thread.worktree?.status === "handed_off" || thread.status === "load_error" || !entry?.installed)}
                canRunAction={!isLegacyHermes && online && !isBusy && (Boolean(input.trim()) || Boolean(docRef) || Boolean(imageDraft.entries.length))}
                disabled={isLegacyHermes || (bot ? !online || thread.worktree?.status === "handed_off" : thread.archived || thread.worktree?.status === "handed_off")}
                placeholder={
                  isLegacyHermes ? "Hermes 入口已下线，此历史对话仅供只读浏览"
                    : handoffHint ? handoffHint
                    : bot && thread.archived ? `这是「${bot.name}」的历史记录，直接发消息会自动开启新对话`
                    : thread.archived ? "这个对话已归档，点右上角「取消归档」即可继续"
                    : botApproval ? "请先处理上方助手待审批项，再发送消息"
                    : running && bot && !bot.supportsMessageSteer ? "当前设备不支持助手插话，请选择排队或更新内核"
                    : activity.streamingOutput ? "正在输出回答：回车排队等说完发，点「立刻打断」立即插话"
                    : activity.backgroundWaiting ? "后台定时任务等待中：回车直接插话（会中断后台定时），想保留定时请点「改为排队」"
                    : thread.status === "waiting_approval" ? "当前正在等待上方确认卡批准；回车可补充插话"
                    : running ? "正在思考/执行工具：回车直接插话，点「改为排队」排到本轮后"
                    : "输入任何事，@ 引用文件或对话，/ 命令"
                }
                workflowSlot={<WorkflowPicker key={draftKey} {...picker} emptyText={workflows?.error} manage={() => onManageWorkflows?.(node.config.nodeId)} />}
                modelSlot={
                  <ModelPicker
                    key={node.config.nodeId + ":model"}
                    entries={entriesWithLiveModels}
                    entryId={entry?.id ?? thread.entryId}
                    modelId={hasActiveSessionForLiveModels && thread.entryId !== "lenny" && liveModelOption && !modelChoice ? liveModelOption.currentValue : model}
                    effort={effortChoice ?? syncedEffort ?? undefined}
                    lockedEntryId={thread.acpSessionId ? thread.entryId : null}
                    disabled={!online || thread.archived || isLegacyHermes}
                    selectionPending={busy}
                    refreshing={refreshing}
                    className="min-w-[120px] max-w-[340px]"
                    onSelect={(nextEntryId, nextModelId, nextEffort) =>
                      void act(async () => applyActiveThreadModelSelect({
                        nodeId: node.config.nodeId, thread, bot, entryId: entry?.id, model, runtime,
                        liveModelOption, liveEffortOption, hasActiveSessionForLiveModels, activeEntryForLive,
                        hasStarted, running, online, nextEntryId, nextModelId, nextEffort, setEntry,
                        setModel: next => { if (activeScope.current === draftKey) setModel(next); },
                        setEffortChoice: next => { if (activeScope.current === draftKey) setEffortChoice(next); },
                      }))
                    }
                    onOpenGatewaySettings={onOpenGatewaySettings}
                    onOpenModels={onOpenModels}
                    onRefreshEntry={async (targetEntryId) => {
                      setRefreshing(true);
                      try {
                        const r = await refreshModels(node.config.nodeId, targetEntryId);
                        if (!r?.models.length) toast(noCatalogHint);
                        else toast.success("已刷新模型清单");
                      } catch (e) { toast.error(errorLabel(e)); } finally { setRefreshing(false); }
                    }}
                  />
                }
                permissionSlot={<>
                  {fast && (
                    <button type="button" role="switch" aria-checked={fast.enabled} aria-label="快速"
                      title={fast.enabled ? "关闭快速模式" : "开启快速模式"}
                      className={`inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-1 text-xs hover:bg-accent disabled:opacity-50 ${fast.enabled ? "bg-primary/10 text-primary" : "text-muted-foreground"}`}
                      disabled={running || isBusy || !online || thread.archived || isLegacyHermes}
                      onClick={() => void act(async () => {
                        const value = fast.enabled ? fast.off : fast.on;
                        const res = await setThreadConfigOption(node.config.nodeId, threadId, fast.configId, value);
                        const confirmed = resolveFastMode(res.runtime.configOptions);
                        if (confirmed?.configId !== fast.configId || confirmed.enabled === fast.enabled) {
                          throw new Error("智能体未确认速度切换，保留原设置");
                        }
                      })}>
                      <Zap size={13} fill={fast.enabled ? "currentColor" : "none"} />快速
                    </button>
                  )}
                  <PermissionPicker
                    value={botAutoNew ? botChat.permissionValue : thread.permissionMode}
                    inherited={botAutoNew ? botChat.permissionInherited : project?.defaultPermissionMode ?? snap.settings?.defaultPermissionMode ?? project?.effectivePermissionMode ?? (!thread.permissionMode ? thread.effectivePermissionMode : undefined)}
                    disabled={isBusy || !online || (thread.archived && !botAutoNew) || isLegacyHermes}
                    change={botAutoNew ? botChat.changePermission : (mode) => void act(async () => { await updateThreadPermissionMode(node.config.nodeId, threadId, mode); if (running && thread.entryId === "claude") toast.info("本轮按原模式，下一轮生效"); })}
                  />
                </>}
                status={thread.queuedCount ? <span className="whitespace-nowrap text-[11px]" title="这些消息会在当前这轮结束后依次发出">已排队 {thread.queuedCount} 条</span> : undefined}
                started={hasStarted}
                auxiliary={
                  showAuxiliary ? (
                    <div className="flex flex-wrap items-center gap-2">
                      {showContextAux && <ThreadContext locked={running || items.some((i) => i.type === "user")} nodeId={node.config.nodeId} threadId={threadId} />}
                      {showProjectAux && project && (
                        <span data-testid="composer-aux-project" className="text-[11px] text-muted-foreground">
                          项目：{project.name}
                        </span>
                      )}
                    </div>
                  ) : undefined
                }
              />}
            sideAction={<><SideChatToggle disabled={!online} /><TerminalToggle external open={terminalOpen} toggle={toggleTerminal} running={snap.terminals?.filter((t) => t.projectId === thread.projectId && t.status === "running").length ?? 0} /></>}
          />
        </div>
      </div>
      <HandoffModal open={Boolean(handoff)} nodeId={node.config.nodeId} thread={thread} entries={bot ? snap.entries.filter((e) => e.automationAllowed !== false) : snap.entries} initialNote={handoff?.note ?? ""} disabled={running || !online || thread.archived || isBusy} onManageWorkflows={onManageWorkflows} onOpenGatewaySettings={onOpenGatewaySettings} onOpenModels={onOpenModels} close={() => setHandoffDraft(draftKey, undefined)} />
    </main>
  );
}
