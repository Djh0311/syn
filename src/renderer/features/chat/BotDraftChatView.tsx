import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { Bot, Link2 } from "lucide-react";
import { toast } from "sonner";
import { resolveDefaultOpeningDocs } from "../../../shared/openingDocsDefaults";
import { normalizeBrandId } from "../../../shared/brandCatalog";
import { resetBotSession, useBotChatController } from "../../store/useBotChatController";
import {
  foldUserAttachmentMarkers,
  type KernelSnapshot,
  type RetryLineage,
  type TranscriptItem,
} from "../../../shared/protocol";
import { AlertBanner } from "../../ui/AlertBanner";
import { BotModelPicker } from "../../widgets/BotEditorForm";
import { EntryLoggedOutBanner } from "./chatModelHelpers";
import { BotMemoryDrawer } from "../../widgets/AppShell/BotMemoryDrawer";
import { ChatComposer } from "../../widgets/ChatCore/ChatComposer";
import { AttachmentNoticeBar } from "../../widgets/ChatCore/AttachmentNoticeBar";
import { ErrorEnvelopeView } from "../../widgets/ChatCore/ChatTranscript";
import {
  ChatHeaderShell,
  ComposerWithSideAction,
  DraftAttachmentChip,
  OpeningDocsPopover,
  SideChatToggle,
  TerminalToggle,
  ThreadContext,
  floatingBodyReserve,
  getDraftAttachments,
  uploadAttachments,
  useImageDraft,
} from "../../widgets/ChatCore/ContextBadge";
import { PermissionPicker } from "../../widgets/ChatCore/PermissionPicker";
import { Btn, Dot, RightPanelContext, Tag, cn, isWindowsDesktop } from "../../ui";
import { chatComposerWidthClass, chatWidthModeAttr } from "../../widgets/ChatCore/chatLayoutWidth";
import { WorkflowChips, WorkflowPicker } from "../../widgets/ChatCore/WorkflowPicker";
import { useWorkflows } from "../../store/useWorkflows";
import { clearComposerDraft, getComposerEntry } from "../../store/composerEnhancements";
import { clearSearchHighlights, highlightQueryInElement } from "../../store/transcriptHighlight";
import {
  clearDraftBotChat,
  getNavigationGeneration,
  clearPendingTranscriptJump,
  ensureThreadItemLoaded,
  errorLabel,
  loadEarlierMessages,
  loadMemoryState,
  openBotThreadInMain,
  openClaudeLoginTerminal,
  refreshModels,
  retryLoadSession,
  selectThread,
  setThreadReferences,
  setThreadWorkflows,
  startNewChat,
  statusColor,
  statusLabel,
  updateDraftBotChat,
  useNodeRead,
  useWorkbench,
  waitForThreadReady,
  type DraftBotChat,
} from "../../store/workbenchStore";

export function BotErrorRecoveryNotice({
  botId,
  error,
  refreshing,
  resetting,
  onRefresh,
  onNewSession,
  compact = false,
}: {
  botId?: string;
  error: string;
  refreshing: boolean;
  resetting: boolean;
  onRefresh: () => void;
  onNewSession: () => void;
  compact?: boolean;
}) {
  const [dismissedFor, setDismissedFor] = useState<string | null>(null);
  const recoveryKey = JSON.stringify([botId ?? "", error]);
  useEffect(() => setDismissedFor(null), [botId, error]);
  if (dismissedFor === recoveryKey) return null;
  return (
    <AlertBanner
      as="section"
      data-testid="bot-error-recovery"
      variant="error"
      role="alert"
      bare
      dismissible={false}
      className={cn("flex items-start gap-2 rounded-xl bg-secondary/55 text-xs dark:bg-secondary/35", compact ? "px-3 py-2" : "px-3.5 py-2.5")}
    >
      <span className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
        <span className="block min-w-0 flex-1">
          <strong className="block text-[12px] font-medium text-foreground/90">助手上次运行没有顺利完成</strong>
          <span className="mt-0.5 block break-words leading-5 text-muted-foreground">{error}</span>
        </span>
        <span className="flex shrink-0 items-center gap-1.5">
          <Btn size="xs" variant="solid" loading={refreshing} disabled={resetting} onClick={onRefresh}>
            刷新模型
          </Btn>
          <Btn size="xs" variant="outline" loading={resetting} disabled={refreshing} onClick={onNewSession}>
            新开会话
          </Btn>
        </span>
      </span>
      <button
        type="button"
        aria-label="关闭报错提示"
        data-testid="alert-banner-dismiss"
        title="关闭报错提示"
        onClick={() => setDismissedFor(recoveryKey)}
        className="ml-auto grid size-6 shrink-0 self-start place-items-center rounded text-muted-foreground hover:bg-background/50 hover:text-foreground"
      >
        ×
      </button>
    </AlertBanner>
  );
}

export function useBotRecoveryActions({
  nodeId,
  bot,
  snap,
  online,
  running = false,
  onResetSession,
}: {
  nodeId: string;
  bot?: KernelSnapshot["bots"][number];
  snap?: KernelSnapshot;
  online: boolean;
  running?: boolean;
  onResetSession: () => void;
}) {
  const [refreshing, setRefreshing] = useState(false);
  const [resetting, setResetting] = useState(false);
  const refreshInFlight = useRef(false);
  const resetInFlight = useRef(false);

  const onRefresh = () => {
    if (!bot || refreshInFlight.current) return;
    refreshInFlight.current = true;
    setRefreshing(true);
    void refreshModels(nodeId, bot.entryId)
      .then((r) => {
        if (!r?.models.length) toast("这个智能体暂时没有返回模型列表，可稍后再刷新");
        else toast.success("已刷新模型清单，可直接重选模型");
      })
      .catch((e) => toast.error(errorLabel(e)))
      .finally(() => {
        refreshInFlight.current = false;
        setRefreshing(false);
      });
  };

  const onNewSession = () => {
    if (!bot || !online || running || resetInFlight.current) return;
    resetInFlight.current = true;
    setResetting(true);
    void (async () => {
      await resetBotSession(nodeId, bot.botId, { clearPrevious: true });
      onResetSession();
      toast.success("已新开会话，直接发消息即可");
    })()
      .catch((e) => toast.error(errorLabel(e)))
      .finally(() => {
        resetInFlight.current = false;
        setResetting(false);
      });
  };

  return { refreshing, resetting, onRefresh, onNewSession };
}

export function ThreadErrorRecoverySection({
  nodeId,
  thread,
  project,
  entry,
  items,
  lastUser,
  busy,
  isBusy,
  running,
  online,
  botAutoNew,
  refreshing,
  setRefreshing,
  act,
  submit,
  editUserItem,
  setInput,
  clearDraftAttachmentsForThread,
  focusComposer,
  onOpenGatewaySettings,
  onOpenHandoff,
}: {
  nodeId: string;
  thread: KernelSnapshot["threads"][number];
  project?: KernelSnapshot["projects"][number];
  entry?: KernelSnapshot["entries"][number];
  items: TranscriptItem[];
  lastUser?: Extract<TranscriptItem, { type: "user" }>;
  busy: boolean;
  isBusy: boolean;
  running: boolean;
  online: boolean;
  botAutoNew: boolean;
  refreshing: boolean;
  setRefreshing: (val: boolean) => void;
  act: (task: () => Promise<unknown>) => Promise<void>;
  submit: (text: string, clear: boolean, queued?: boolean, retryOf?: RetryLineage) => void;
  editUserItem: (item: Extract<TranscriptItem, { type: "user" }>) => void;
  setInput: (next: string | ((val: string) => string)) => void;
  clearDraftAttachmentsForThread: () => void;
  focusComposer: () => void;
  onOpenGatewaySettings?: () => void;
  onOpenHandoff: () => void;
}) {
  const { threadId } = thread;
  return (
    <>
      {thread.status === "load_error" && (
        <AlertBanner as="section" variant="error" role="alert" bare className="flex items-start gap-2 rounded-xl border bg-card p-4">
          <div className="space-y-3">
            <strong>智能体没能接上这个对话</strong>
            <p className="text-muted-foreground">{thread.loadErrorMessage || "机器没能恢复智能体之前的会话。"}</p>
            <div className="flex gap-2">
              <Btn disabled={!online || busy} loading={busy} variant="solid" title="再试一次接上原来的会话" onClick={() => void act(() => retryLoadSession(threadId, "retry"))}>
                重试恢复会话
              </Btn>
              {thread.entryId === "agy" || thread.entryId === "antigravity" ? (
                <Btn
                  disabled={!online || busy}
                  variant="outline"
                  title="当前 AGY 对话已绑定原账号，可新建一个新对话继续"
                  onClick={() => {
                    startNewChat({
                      nodeId,
                      projectId: project?.isSystem ? undefined : thread.projectId,
                      fresh: true,
                    });
                  }}
                >
                  新建对话
                </Btn>
              ) : (
                <Btn disabled={!online || busy} variant="outline" title="让智能体开一个新会话接着聊；这里的聊天记录仍然保留" onClick={() => void act(() => retryLoadSession(threadId, "fresh"))}>
                  新开会话续聊
                </Btn>
              )}
            </div>
          </div>
        </AlertBanner>
      )}
      {thread.status === "error" && lastUser?.createdBy !== "harness_closeout_auto" && (() => {
        const failureText = thread.errorMessage || "这一轮没有完成";
        const systemErrors = items.filter(
          (i): i is Extract<TranscriptItem, { type: "system_error" }> => i.type === "system_error",
        );
        const sameFailure = (i: (typeof systemErrors)[number]) => i.message.trim() === failureText.trim();
        const absorbed =
          systemErrors.findLast((i) => sameFailure(i) && Boolean(i.errorEnvelope)) ??
          systemErrors.findLast(sameFailure);
        const envAction = absorbed?.errorEnvelope?.action;
        const envSource = absorbed?.errorEnvelope?.source;
        const isGatewayAuth =
          envSource === "gateway" ||
          ["lenny", "agy", "cursor", "factory", "devin", "codex", "warp"].includes(normalizeBrandId(thread.entryId));
        const recoveryButtons = (
          <>
            {(envAction === "choose_model" || envAction === "choose_effort") && entry && (
              <Btn
                size="xs"
                variant="solid"
                disabled={busy || !online || !entry.installed}
                loading={refreshing}
                onClick={() => {
                  setRefreshing(true);
                  void refreshModels(nodeId, entry.id)
                    .catch((e) => toast.error(errorLabel(e)))
                    .finally(() => {
                      setRefreshing(false);
                      const trigger =
                        document.querySelector<HTMLButtonElement>(
                          `[data-thread-id="${threadId}"] [data-testid="unified-model-picker-trigger"]`,
                        ) ?? document.querySelector<HTMLButtonElement>('[data-testid="unified-model-picker-trigger"]');
                      trigger?.focus();
                      trigger?.click();
                    });
                }}
              >
                刷新并重选模型
              </Btn>
            )}
            {envAction === "reauthenticate" && thread.entryId === "claude" && (
              <Btn
                size="xs"
                variant="solid"
                disabled={busy || !online}
                onClick={() => void act(() => openClaudeLoginTerminal(nodeId, { projectId: thread.projectId }))}
              >
                去终端登录
              </Btn>
            )}
            {envAction === "reauthenticate" && thread.entryId !== "claude" && isGatewayAuth && onOpenGatewaySettings && (
              <Btn size="xs" variant="solid" onClick={onOpenGatewaySettings}>
                去账号管理重新登录
              </Btn>
            )}
            {(envAction === "switch_account" ||
              absorbed?.errorEnvelope?.category === "all_candidates_failed" ||
              (envSource === "gateway" && envAction === "inspect")) && (
              <>
                {onOpenGatewaySettings && (
                  <Btn size="xs" variant="solid" onClick={onOpenGatewaySettings}>
                    查看分流与换号
                  </Btn>
                )}
                <Btn
                  size="xs"
                  variant="outline"
                  disabled={running || isBusy || !online || thread.archived}
                  onClick={onOpenHandoff}
                >
                  换智能体交接
                </Btn>
              </>
            )}
            {envAction === "remove_image" && lastUser && (
              <Btn
                size="xs"
                variant="solid"
                onClick={() => {
                  const cleanText = foldUserAttachmentMarkers(lastUser.text, lastUser.attachments, {
                    userTextAuthoritative: lastUser.userTextAuthoritative,
                    createdBy: lastUser.createdBy,
                  });
                  setInput(cleanText);
                  clearDraftAttachmentsForThread();
                  focusComposer();
                }}
              >
                退回输入框移除图片
              </Btn>
            )}
            {envAction === "revise_request" && lastUser && (
              <Btn size="xs" variant="solid" onClick={() => editUserItem(lastUser)}>
                填入输入框修改
              </Btn>
            )}
          </>
        );
        return (
          <AlertBanner as="section" data-transcript-item-id={absorbed?.itemId} variant="error" role="alert" bare className="flex items-start gap-2 rounded-xl border bg-card p-4">
            <ErrorEnvelopeView
              message={failureText}
              envelope={absorbed?.errorEnvelope}
              actions={
                <>
                  <Btn size="xs" variant="outline" disabled={busy || !online || !lastUser || (!botAutoNew && (thread.archived || !entry?.installed))} onClick={() => lastUser && submit(lastUser.text, false, false, { itemId: lastUser.itemId, ...(absorbed?.errorEnvelope?.callId ? { callId: absorbed.errorEnvelope.callId } : {}), ...(absorbed?.errorEnvelope?.turnId ? { turnId: absorbed.errorEnvelope.turnId } : {}) })}>
                    重试
                  </Btn>
                  {recoveryButtons}
                </>
              }
            />
          </AlertBanner>
        );
      })()}
    </>
  );
}

export function BotDraftChatView({
  draft,
  openBots,
  terminalOpen,
  toggleTerminal,
  onManageWorkflows,
  onOpenGatewaySettings,
}: {
  draft: DraftBotChat;
  openBots?: () => void;
  terminalOpen?: boolean;
  toggleTerminal?: () => void;
  onManageWorkflows?: (nodeId: string) => void;
  onOpenGatewaySettings?: () => void;
}) {
  const nodes = useWorkbench((s) => s.nodes);
  const node = nodes[draft.nodeId];
  const online = node?.status === "online";
  const snap = node?.snapshot;
  const bot = snap?.bots.find((b) => b.botId === draft.botId);
  const text = draft.text ?? "";
  const openingDocs = resolveDefaultOpeningDocs({
    whoamiEnabled: draft.openingWhoamiEnabled,
    agentsMdEnabled: draft.openingAgentsMdEnabled,
  });
  const openingWhoamiEnabled = openingDocs.whoamiEnabled;
  const openingAgentsMdEnabled = openingDocs.agentsMdEnabled;
  const attachmentKey = `bot-draft:${draft.nodeId}:${draft.botId}`;
  const imageDraft = useImageDraft(attachmentKey);
  const controller = useBotChatController({
    scopeKey: attachmentKey,
    nodeId: draft.nodeId,
    node,
    bot,
    active: false,
    eagerThreadPermission: false,
    draftFirstTurn: true,
  });
  const isLegacyHermes = controller.isLegacyHermes;
  const targetProjectId = controller.targetProjectId;
  const botDraftProjectId = targetProjectId ?? snap?.projects.find((p) => !p.isSystem && !p.archived)?.projectId;
  const runningTerminals =
    (botDraftProjectId ? snap?.terminals?.filter((t) => t.projectId === botDraftProjectId && t.status === "running").length : 0) ?? 0;
  const busy = controller.busy;
  const [memoryOpen, setMemoryOpen] = useState(false);
  const workflows = useWorkflows(draft.nodeId);
  const memoryVersion = useWorkbench((s) => s.memoryVersion);
  const botDraftMemory = useNodeRead(
    online && node ? draft.nodeId : "",
    memoryVersion,
    useCallback((signal: AbortSignal) => loadMemoryState(draft.nodeId, signal), [draft.nodeId]),
  );
  const selectedIds = useWorkbench((s) => s.selectedWorkflowIdsByKey[attachmentKey]) ?? [];
  const picker = {
    items: workflows?.data?.items ?? [],
    ids: selectedIds,
    disabled: busy || !online,
    change: (ids: string[]) => setThreadWorkflows(attachmentKey, ids),
  };
  const references = useWorkbench((s) => s.referencedIdsByKey?.[attachmentKey]) ?? [];
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const titlebarInset = useTitlebarInset();
  const leftInset = useLeftTitlebarInset();
  const rightPanel = useContext(RightPanelContext);
  const effectiveTerminalOpen = terminalOpen ?? Boolean(typeof document !== "undefined" && document.querySelector("[data-terminal-pane]"));
  const effectiveToggleTerminal =
    toggleTerminal ??
    (() =>
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "`", code: "Backquote", ctrlKey: true, bubbles: true, cancelable: true }),
      ));

  useEffect(() => {
    textareaRef.current?.focus();
  }, [draft.nodeId, draft.botId]);

  function resetBotDraft() {
    updateDraftBotChat({ text: "" });
    setThreadWorkflows(attachmentKey, []);
    setThreadReferences(attachmentKey, []);
    clearComposerDraft(attachmentKey);
  }

  const botRecovery = useBotRecoveryActions({
    nodeId: draft.nodeId,
    bot,
    snap,
    online: Boolean(online),
    onResetSession: resetBotDraft,
  });

  async function send(textOverride?: string) {
    const trimmed = (textOverride ?? text).trim();
    if (trimmed === "/new") {
      botRecovery.onNewSession();
      return;
    }
    if ((!trimmed && !imageDraft.entries.length) || isLegacyHermes || !online || !node || !bot || busy || (imageDraft.entries.length && !targetProjectId)) return;
    const generation = getNavigationGeneration();
    try {
      const result = await controller.sendMessage({
        text: trimmed,
        attachments: undefined,
        effort: bot.effort ?? undefined,
        workflowIds: selectedIds,
        referencedThreadIds: references,
        openingDocs: { whoamiEnabled: openingWhoamiEnabled, agentsMdEnabled: openingAgentsMdEnabled },
        prepareAttachments:
          imageDraft.entries.length && targetProjectId
            ? async () => {
                const uploaded = await uploadAttachments(draft.nodeId, targetProjectId, controller.threadId ?? "", imageDraft.entries);
                if (uploaded) imageDraft.setUploaded(uploaded, imageDraft.entries);
                return uploaded;
              }
            : undefined,
      });
      if (!result.sent) {
        if (result.message) toast.info(result.message);
        return;
      }
      const targetThreadId = result.threadId;
      const current = useWorkbench.getState().draftBotChat;
      const here = current?.nodeId === draft.nodeId && current.botId === draft.botId;
      const content = here ? current.text : getComposerEntry(attachmentKey).draft?.text;
      const files = getDraftAttachments(attachmentKey);
      if ((content && content !== (textOverride ?? text)) || (files.length && files !== imageDraft.entries)) return;
      setThreadWorkflows(attachmentKey, []);
      setThreadReferences(attachmentKey, []);
      clearComposerDraft(attachmentKey);
      imageDraft.clear();
      if (!here) return;
      if (generation !== getNavigationGeneration()) {
        updateDraftBotChat({ text: "" });
        return;
      }
      clearDraftBotChat();
      if (targetThreadId) await selectThread(draft.nodeId, targetThreadId);
    } catch (e) {
      toast.error(errorLabel(e));
    }
  }

  const winWide = isWindowsDesktop();
  return (
    <main data-testid="bot-draft-chat-view" data-chat-width-mode={chatWidthModeAttr(winWide)} className="@container flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-chat">
      <ChatHeaderShell
        leftInset={leftInset}
        titlebarInset={titlebarInset}
        status={!online && (
          <span className="inline-flex items-center gap-1.5 rounded-full bg-warn/10 px-2 py-0.5 text-[11px] text-warn">
            <Dot c={statusColor[node?.status ?? "offline"]} />
            {node ? statusLabel[node.status] : "离线"}
          </span>
        )}
        actions={
          <div className="flex items-center gap-1">
            {controller.hasStarted && controller.threadId && online && (
              <ThreadContext nodeId={draft.nodeId} threadId={controller.threadId} locked={controller.running || (controller.items ?? []).some((i) => i.type === "user")} placement="bottom" align="end" compact />
            )}
            {bot && <Btn size="xs" variant="ghost" data-testid="bot-memory-trigger" title="查看与编辑助手薄记忆本和完工单" onClick={() => setMemoryOpen(true)}>记忆本</Btn>}
            {openBots && <Btn size="xs" variant="ghost" onClick={openBots}>管理助手</Btn>}
          </div>
        }
      >
        <h1 className="flex min-w-0 flex-1 items-center gap-2 truncate text-[14px] font-medium">
          <Bot size={15} className="shrink-0 text-muted-foreground" />
          <span className="truncate">{bot?.name ?? "助手"}</span>
          {bot && <Tag>{bot.mode === "persistent" ? "持续陪伴" : "单次独立"}</Tag>}
        </h1>
      </ChatHeaderShell>
      {bot && (
        <BotMemoryDrawer open={memoryOpen} onClose={() => setMemoryOpen(false)} nodeId={draft.nodeId} botId={bot.botId} botName={bot.name} />
      )}

      <div className={cn("flex min-h-0 flex-1 flex-col items-center justify-center px-6", floatingBodyReserve(rightPanel?.floatingCardState))}>
        <div className="mb-8 flex flex-col items-center text-center">
          <div className="mb-3 grid size-10 place-items-center rounded-2xl bg-accent/80 text-foreground/80">
            <Bot size={18} />
          </div>
          <h2 className="text-base font-medium text-foreground">{bot ? `和「${bot.name}」对话` : "助手不可用"}</h2>
          {bot?.previousThreadId && (
            <button
              type="button"
              onClick={() => void openBotThreadInMain(draft.nodeId, bot.previousThreadId!)}
              className="mt-1.5 inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
            >
              <Link2 size={12} />
              查看上一段对话记录
            </button>
          )}
        </div>

        {bot?.status === "error" && (
          <div className={cn("mb-4 w-full", chatComposerWidthClass(winWide))}>
            <BotErrorRecoveryNotice
              botId={bot.botId}
              compact
              error={bot.lastError || "上次运行出现错误"}
              refreshing={botRecovery.refreshing}
              resetting={botRecovery.resetting}
              onRefresh={botRecovery.onRefresh}
              onNewSession={botRecovery.onNewSession}
            />
          </div>
        )}

        {controller.threadId && (controller.needsApproval || controller.running) && (
          <div data-testid="bot-draft-concurrent-banner" role="status" className={cn("mb-3 flex w-full items-center justify-between gap-2 rounded-xl border border-warn/30 bg-warn/10 px-3 py-2 text-xs text-foreground", chatComposerWidthClass(winWide))}>
            <span>{controller.needsApproval ? "该助手当前有待审批操作，已保留草稿，请先处理确认卡" : "该助手已在其他窗口开启并运行会话，已保留当前草稿"}</span>
            <Btn variant="outline" size="xs" onClick={() => void openBotThreadInMain(draft.nodeId, controller.threadId!)}>查看当前会话</Btn>
          </div>
        )}
        {isLegacyHermes && (
          <div data-testid="legacy-hermes-readonly-banner" role="status" className={cn("mb-3 flex w-full items-center justify-between gap-2 rounded-xl border bg-card px-3 py-2 text-xs text-muted-foreground shadow-xs", chatComposerWidthClass(winWide))}>
            <span>Hermes 入口已下线，此助手历史对话仅供只读浏览，请编辑助手切换为 OpenCode 或其他智能体</span>
            {openBots && <Btn variant="outline" size="xs" onClick={openBots}>去切换</Btn>}
          </div>
        )}
        {(() => {
          const botEntry = !isLegacyHermes && bot
            ? (snap?.entries.find((e) => e.id === bot.entryId) ?? snap?.entries.find((e) => normalizeBrandId(e.id) === normalizeBrandId(bot.entryId)))
            : undefined;
          return (
            <EntryLoggedOutBanner
              entry={botEntry}
              nodeId={draft.nodeId}
              projectId={botDraftProjectId}
              disabled={busy || !online}
              onOpenGatewaySettings={onOpenGatewaySettings}
              testId="bot-draft-logged-out-banner"
              className={cn("mb-3 w-full border", chatComposerWidthClass(winWide))}
            />
          );
        })()}
        <div className={cn("w-full [&_[data-testid='composer-bottom-left']]:min-w-[min(220px,100%)]", chatComposerWidthClass(winWide))}>
          <ComposerWithSideAction
            composer={
              <ChatComposer
                key={attachmentKey}
                draftKey={attachmentKey}
                inputRef={textareaRef}
                ariaLabel="给机器人发消息"
                value={text}
                onChange={(next) => updateDraftBotChat({ text: next })}
                onSend={({ textOverride }: { queued: boolean; textOverride?: string }) => void send(textOverride ?? useWorkbench.getState().draftBotChat?.text ?? text)}
                onImages={imageDraft.add}
                onDropFiles={imageDraft.add}
                draftAttachments={imageDraft.entries}
                onRestoreAttachments={imageDraft.setEntries}
                above={
                  <>
                    {imageDraft.entries.map((entry, i) => (
                      <DraftAttachmentChip
                        key={i}
                        entry={entry}
                        nodeId={draft.nodeId}
                        projectId={targetProjectId}
                        threadId={controller.threadId}
                        remove={() => imageDraft.removeEntry(entry)}
                      />
                    ))}
                    <AttachmentNoticeBar notice={imageDraft.notice} onDismiss={imageDraft.clearNotice} />
                    <WorkflowChips {...picker} />
                  </>
                }
                mentions={{
                  snapshot: snap,
                  nodeId: draft.nodeId,
                  projectId: targetProjectId,
                  refs: references,
                  workflows: picker.items,
                  workflowIds: picker.ids,
                  onChangeWorkflows: picker.change,
                  changeRefs: (ids) => setThreadReferences(attachmentKey, ids),
                  command: (name) => {
                    if (name === "new") botRecovery.onNewSession();
                  },
                }}
                readOnly={busy || isLegacyHermes}
                disabled={!bot || !online || isLegacyHermes}
                rows={3}
                placeholder={isLegacyHermes ? "Hermes 入口已下线，此历史对话仅供只读浏览" : bot ? `给${bot.name}发消息…（Enter 发送，Shift+Enter 换行）` : "助手当前离线或已删除"}
                busy={busy}
                canSend={!isLegacyHermes && !!bot && online && (!!text.trim() || !!imageDraft.entries.length) && !busy && (!imageDraft.entries.length || !!targetProjectId)}
                workflowSlot={node && bot && <WorkflowPicker key={attachmentKey} {...picker} emptyText={workflows?.error} manage={() => { if (onManageWorkflows) onManageWorkflows(draft.nodeId); else useWorkbench.setState({ pageNodeChoice: draft.nodeId }); }} />}
                modelSlot={node && bot && <BotModelPicker node={node} bot={bot} className="min-w-[120px] max-w-[340px]" />}
                permissionSlot={node && bot && <PermissionPicker value={controller.permissionValue} inherited={controller.permissionInherited} disabled={busy || !online} change={(mode) => { void controller.changePermission(mode); }} />}
                started={controller.hasStarted}
                auxiliary={
                  node && bot && !controller.hasStarted ? (
                    <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                      {botDraftMemory?.data?.startupContext && (
                        <OpeningDocsPopover
                          ctx={botDraftMemory.data.startupContext}
                          whoami={{ enabled: openingWhoamiEnabled }}
                          agentsMd={{ enabled: openingAgentsMdEnabled }}
                          busy={busy}
                          onToggleWhoami={(next) => { updateDraftBotChat({ openingWhoamiEnabled: next }); toast.success(next ? "这个对话将带入「我是谁」" : "这个对话不再带入「我是谁」"); }}
                          onToggleAgentsMd={(next) => { updateDraftBotChat({ openingAgentsMdEnabled: next }); toast.success(next ? "这个对话将带入「AGENTS.md」" : "这个对话不再带入「AGENTS.md」"); }}
                          onSetAll={(enabled) => { updateDraftBotChat({ openingWhoamiEnabled: enabled, openingAgentsMdEnabled: enabled }); toast.success(enabled ? "这个对话将带入全部开场白" : "这个对话不再带入开场白"); }}
                        />
                      )}
                      <span data-testid="composer-aux-project">项目：{controller.botProject?.name ?? "默认工作区"}</span>
                    </div>
                  ) : undefined
                }
              />
            }
            sideAction={
              <>
                <SideChatToggle disabled={!online} />
                <TerminalToggle
                  external
                  disabled={!botDraftProjectId}
                  open={effectiveTerminalOpen}
                  toggle={effectiveToggleTerminal}
                  running={runningTerminals}
                />
              </>
            }
          />
        </div>
      </div>
    </main>
  );
}

// Re-export ui titlebar hooks for convenience if needed elsewhere
import { useLeftTitlebarInset, useTitlebarInset } from "../../ui";
export { useLeftTitlebarInset, useTitlebarInset };

export function useTranscriptJump({
  nodeId,
  threadId,
  loading,
  scroll,
}: {
  nodeId: string;
  threadId: string;
  loading: boolean;
  scroll: React.RefObject<HTMLDivElement | null>;
}) {
  const pendingJump = useWorkbench((s) => s.pendingTranscriptJump);
  const activeJumpHighlightRef = useRef<{ el: HTMLElement | null; timer?: ReturnType<typeof setTimeout> }>({ el: null });
  const clearActiveJumpHighlight = useCallback(() => {
    const cur = activeJumpHighlightRef.current;
    if (cur.timer) { clearTimeout(cur.timer); cur.timer = undefined; }
    if (cur.el) {
      cur.el.removeAttribute("data-search-jump-target");
      cur.el.classList.remove("ring-2", "ring-ring/70", "rounded-xl", "bg-accent/30");
      clearSearchHighlights(cur.el);
      cur.el = null;
    }
  }, []);
  const [revealTarget, setRevealTarget] = useState<{ threadId: string; itemId: string; seq: number } | null>(null);
  const revealItemOnThread = useCallback(
    (itemId: string) => setRevealTarget((prev) => ({ threadId, itemId, seq: (prev?.seq ?? 0) + 1 })),
    [threadId],
  );
  useEffect(() => clearActiveJumpHighlight, [threadId, nodeId, clearActiveJumpHighlight]);
  useEffect(() => {
    if (!pendingJump || pendingJump.nodeId !== nodeId || pendingJump.threadId !== threadId || loading) return;
    let cancelled = false;
    const seq = pendingJump.seq;
    void (async () => {
      await waitForThreadReady();
      if (cancelled) return;
      let targetItemId = pendingJump.itemId;
      if (targetItemId) {
        await ensureThreadItemLoaded(targetItemId);
      } else if (pendingJump.query.trim()) {
        const needle = pendingJump.query.trim().toLowerCase();
        for (let step = 0; step < 30 && !cancelled; step++) {
          const st = useWorkbench.getState();
          if (st.selected?.nodeId !== nodeId || st.selected?.threadId !== threadId) return;
          const match = st.items.find((it) => (it.type === "user" || it.type === "assistant") && it.text.toLowerCase().includes(needle));
          if (match) { targetItemId = match.itemId; break; }
          if (!st.oldestPageCursor) break;
          await loadEarlierMessages(() => {});
        }
      }
      if (cancelled) return;
      if (targetItemId) setRevealTarget((prev) => ({ threadId, itemId: targetItemId!, seq: (prev?.seq ?? 0) + 1 }));
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      if (cancelled || !scroll.current) return;
      let targetEl: HTMLElement | null = null;
      if (targetItemId) {
        const safeEsc = typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(targetItemId) : targetItemId.replace(/"/g, '\\"');
        targetEl = scroll.current.querySelector<HTMLElement>(`[data-item-id="${safeEsc}"]`);
      }
      if (!targetEl && pendingJump.query.trim()) {
        const needle = pendingJump.query.trim().toLowerCase();
        for (const el of scroll.current.querySelectorAll<HTMLElement>("[data-item-id]")) {
          if ((el.textContent ?? "").toLowerCase().includes(needle)) { targetEl = el; break; }
        }
      }
      clearPendingTranscriptJump(seq);
      if (!targetEl) return;
      clearActiveJumpHighlight();
      targetEl.scrollIntoView?.({ behavior: "auto", block: "center" });
      targetEl.setAttribute("data-search-jump-target", "true");
      targetEl.classList.add("ring-2", "ring-ring/70", "rounded-xl", "bg-accent/30");
      if (pendingJump.query.trim()) highlightQueryInElement(targetEl, pendingJump.query);
      activeJumpHighlightRef.current = { el: targetEl, timer: setTimeout(() => clearActiveJumpHighlight(), 6000) };
    })();
    return () => { cancelled = true; };
  }, [pendingJump, loading, nodeId, threadId, scroll, clearActiveJumpHighlight]);
  return { revealTarget, revealItemOnThread };
}
