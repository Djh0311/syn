import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeft, ExternalLink, Loader2, Square } from "lucide-react";
import { toast } from "sonner";
import type { ConversationThreadRecord, SendMessageRequest, ThreadRecord } from "../../../shared/protocol";
import {
  clearComposerDraft,
  getComposerEntry,
  saveComposerDraft,
  setComposerFragments,
} from "../../store/composerEnhancements";
import { deriveThreadDisplayActivity, isLegacyHermesEntryId } from "../../store/threadActivityState";
import { useWorkflows } from "../../store/useWorkflows";
import {
  cancelThread,
  errorLabel,
  governanceClient,
  loadBotThreadDetail,
  retainBotView,
  setThreadDraft,
  setThreadReferences,
  setThreadWorkflows,
  useWorkbench,
  type NodeView,
} from "../../store/workbenchStore";
import { addQuote, clearSentQuotes, composeQuoteMessage, removeQuote, useQuoteSelection, type QuoteItem } from "../../store/quoteSelection";
import { ThreadStatusIndicator } from "../ChatCore/ThreadStatusIndicator";
import { AlertBanner, Btn, Tag } from "../../ui";
import { ThreadBrandIcon } from "../BrandIcons";
import { AttachmentNoticeBar } from "../ChatCore/AttachmentNoticeBar";
import { ChatComposer } from "../ChatCore/ChatComposer";
import { ChatTranscript } from "../ChatCore/ChatTranscript";
import { DraftAttachmentChip, uploadAttachments, useImageDraft } from "../ChatCore/ContextBadge";
import { useTranscriptScroll } from "../ChatCore/useTranscriptScroll";
import { WorkflowChips, WorkflowPicker } from "../ChatCore/WorkflowPicker";

const SUBAGENT_DETAIL_TAIL = 80;

export function getSubagentReadOnlyReason(
  child: ConversationThreadRecord,
  allThreads: readonly ThreadRecord[],
  online: boolean,
  installedEntryIds?: ReadonlySet<string>,
): string | undefined {
  if (child.archived) {
    return "该子代理已归档，仅支持只读查看，无法继续追问";
  }
  const handedOffDownstream = allThreads.some(
    (t) => (t as ConversationThreadRecord).handoffMeta?.fromThreadId === child.threadId,
  );
  if (child.worktree?.status === "handed_off" || child.worktree?.handedOffTo || handedOffDownstream) {
    return child.worktree?.handedOffTo
      ? "工作副本已交接给后续对话，仅供查看，无法继续追问"
      : "该子代理已交接给后续对话，仅供查看，无法继续追问";
  }
  if (child.originKind === "schedule") {
    return "一次性/定时任务子会话不支持直接追问，请前往定时任务或新建子代理";
  }
  if (child.status === "load_error") {
    return "该子代理会话加载失败，无法直接追问，请先去主窗口重试恢复";
  }
  if (child.status === "error") {
    return "该子代理执行报错，只读查看；可点上方在主对话窗口打开排障";
  }
  if (isLegacyHermesEntryId(child.entryId)) {
    return "Hermes 入口已下线，仅供只读浏览，无法继续追问";
  }
  if (!online) {
    return "所在机器当前离线，连上后才能继续追问";
  }
  if (installedEntryIds && !installedEntryIds.has(child.entryId)) {
    return "当前电脑未安装该子代理所属驱动，只读查看";
  }
  return undefined;
}

export interface SubagentDrawerViewProps {
  active: boolean;
  node: NodeView;
  child: ConversationThreadRecord;
  rootThreadId?: string;
  parentTitle?: string;
  defaultModelByEntry: Record<string, string>;
  onBackToList: () => void;
  onOpenInMain: (nodeId: string, threadId: string) => void;
}

export function SubagentDrawerView({
  active,
  node,
  child,
  rootThreadId,
  parentTitle,
  defaultModelByEntry,
  onBackToList,
  onOpenInMain,
}: SubagentDrawerViewProps) {
  const nodeId = node.config.nodeId;
  const online = node.status === "online";
  const snap = node.snapshot;
  const drawerKey = `${nodeId}:${child.threadId}`;
  const draftKey = `subagent:${nodeId}:${child.threadId}`;

  const items = useWorkbench((s) => s.botItemsByThread[drawerKey]);
  const quotes = useQuoteSelection((s) => s.quotes[draftKey]);
  const draftText = useWorkbench((s) => s.draftsByThread[draftKey] ?? "");
  const selectedWorkflowIds = useWorkbench((s) => s.selectedWorkflowIdsByKey?.[draftKey]) ?? [];
  const references = useWorkbench((s) => s.referencedIdsByKey?.[draftKey]) ?? [];

  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [reloadSeq, setReloadSeq] = useState(0);
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [composerHint, setComposerHint] = useState("");
  const fieldRef = useRef<HTMLTextAreaElement>(null);

  const onQuote = useCallback((quote: QuoteItem) => {
    addQuote(draftKey, quote);
    fieldRef.current?.focus({ preventScroll: true });
  }, [draftKey]);
  const imageDraft = useImageDraft(draftKey);
  const workflows = useWorkflows(active ? nodeId : "");

  useEffect(() => {
    setComposerHint("");
  }, [drawerKey]);

  // Retain cache entry ONLY while the subagent drawer is actively open and viewing this child.
  useEffect(() => {
    if (!active || !nodeId || !child.threadId) return;
    return retainBotView(drawerKey);
  }, [active, nodeId, child.threadId, drawerKey]);

  // Lazy-fetch tail=80 transcript ONLY when active & viewing this subagent.
  useEffect(() => {
    if (!active || !online || !nodeId || !child.threadId) return;
    let cancelled = false;
    setLoading(true);
    setLoadError("");
    void loadBotThreadDetail(nodeId, child.threadId, { tail: SUBAGENT_DETAIL_TAIL })
      .catch((err) => {
        if (cancelled) return;
        setLoadError(errorLabel(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [active, online, nodeId, child.threadId, drawerKey, snap?.epoch, reloadSeq]);

  const installedEntryIds = snap
    ? new Set(snap.entries.filter((e) => e.installed).map((e) => e.id))
    : undefined;
  const readOnlyReason = getSubagentReadOnlyReason(child, snap?.threads ?? [], online, installedEntryIds);
  const activity = deriveThreadDisplayActivity({ nodeId, thread: child, items, online, hasPendingApproval: snap?.pendingApprovals.some((p) => p.threadId === child.threadId) });
  const running = activity.running;
  const entryLabel = snap?.entries.find((e) => e.id === child.entryId)?.label ?? child.entryId;
  const modelLabel = child.modelId?.split("/").filter(Boolean).at(-1) ?? entryLabel;

  const { scroll, content, sentinel, detached, newCount, toBottom, scrollProps } = useTranscriptScroll(
    nodeId,
    child.threadId,
    items ?? [],
    undefined,
    false,
    false,
  );

  const picker = {
    items: workflows?.data?.items ?? [],
    ids: selectedWorkflowIds,
    disabled: Boolean(readOnlyReason) || sending,
    change: (ids: string[]) => setThreadWorkflows(draftKey, ids),
  };

  async function handleSend({ textOverride, queued = false }: { textOverride?: string; queued?: boolean }) {
    const raw = textOverride ?? useWorkbench.getState().draftsByThread[draftKey] ?? "";
    const submittedQuotes = [...(quotes ?? [])];
    const text = composeQuoteMessage(raw, submittedQuotes);
    const entries = imageDraft.entries;
    if (readOnlyReason || (!text && !entries.length) || sending) return;
    if (/^\/btw(?:\s|$)/i.test(raw.trim())) {
      setComposerHint("子代理抽屉暂不支持 /btw 临时快问，请点上方「在主对话窗口打开」使用");
      return;
    }
    setComposerHint("");

    const submittedTextbox = useWorkbench.getState().draftsByThread[draftKey] ?? "";
    const submittedFragmentIds = new Set(getComposerEntry(draftKey).fragments.map((f) => f.id));
    const submittedEntries = [...entries];
    const submittedWorkflowIds = [...selectedWorkflowIds];
    const submittedReferences = [...references];

    setSending(true);
    toBottom();
    const requestId = crypto.randomUUID();
    let optimisticAdded = false;
    try {
      const uploaded = submittedEntries.length
        ? await uploadAttachments(nodeId, child.projectId, child.threadId, submittedEntries)
        : undefined;
      if (submittedEntries.length && uploaded) imageDraft.setUploaded(uploaded, submittedEntries);

      const isQueue = running && queued;
      if (!isQueue) {
        optimisticAdded = true;
        useWorkbench.setState((s) => {
          const cur = s.botItemsByThread[drawerKey] ?? [];
          if (cur.some((item) => item.itemId === requestId)) return {};
          return {
            botItemsByThread: {
              ...s.botItemsByThread,
              [drawerKey]: [
                ...cur,
                {
                  itemId: requestId,
                  threadId: child.threadId,
                  type: "user",
                  createdAt: new Date().toISOString(),
                  text,
                  ...(uploaded?.length ? { attachments: uploaded } : {}),
                  creationSource: "user",
                },
              ],
            },
          };
        });
      }

      const api = governanceClient(nodeId);
      const body: SendMessageRequest = {
        requestId,
        creationSource: "user",
        fromSubagentDrawer: true,
        ...(rootThreadId ? { drawerRootThreadId: rootThreadId } : {}),
        text,
        entryId: child.entryId,
        ...(child.modelId !== undefined ? { modelId: child.modelId } : {}),
        ...(uploaded?.length ? { attachments: uploaded } : {}),
        ...(submittedWorkflowIds.length ? { workflowIds: submittedWorkflowIds } : {}),
        ...(submittedReferences.length ? { referencedThreadIds: submittedReferences } : {}),
      };
      if (isQueue) {
        await api.queueMessage(child.threadId, body);
      } else if (running) {
        await api.steerMessage(child.threadId, body);
      } else {
        await api.sendMessage(child.threadId, body);
      }

      if (submittedQuotes.length) clearSentQuotes(draftKey, submittedQuotes);
      if (uploaded?.length) imageDraft.clearSubmitted(uploaded);
      if (submittedWorkflowIds.length) {
        const curWfs = useWorkbench.getState().selectedWorkflowIdsByKey?.[draftKey] ?? [];
        const sentWfs = new Set(submittedWorkflowIds);
        const nextWfs = curWfs.filter((id) => !sentWfs.has(id));
        if (nextWfs.length !== curWfs.length) setThreadWorkflows(draftKey, nextWfs);
      }
      if (submittedReferences.length) {
        const curRefs = useWorkbench.getState().referencedIdsByKey?.[draftKey] ?? [];
        const sentRefs = new Set(submittedReferences);
        const nextRefs = curRefs.filter((id) => !sentRefs.has(id));
        if (nextRefs.length !== curRefs.length) setThreadReferences(draftKey, nextRefs);
      }
      const remainingFragments = getComposerEntry(draftKey).fragments.filter(
        (f) => !submittedFragmentIds.has(f.id),
      );
      const currentDraft = useWorkbench.getState().draftsByThread[draftKey] ?? "";
      if (currentDraft === submittedTextbox && remainingFragments.length === 0) {
        clearComposerDraft(draftKey);
        setThreadDraft(draftKey, "");
      } else {
        setComposerFragments(draftKey, remainingFragments);
        if (currentDraft === submittedTextbox) {
          setThreadDraft(draftKey, "");
          const latestEntry = getComposerEntry(draftKey);
          if (latestEntry.draft) {
            saveComposerDraft(draftKey, { ...latestEntry.draft, text: "", fragments: remainingFragments });
          }
        }
      }
    } catch (err) {
      if (optimisticAdded) {
        useWorkbench.setState((s) => {
          const cur = s.botItemsByThread[drawerKey];
          if (!cur?.some((item) => item.itemId === requestId)) return {};
          return {
            botItemsByThread: {
              ...s.botItemsByThread,
              [drawerKey]: cur.filter((item) => item.itemId !== requestId),
            },
          };
        });
      }
      toast.error(errorLabel(err));
    } finally {
      setSending(false);
    }
  }

  return (
    <section
      data-testid="subagent-drawer"
      data-subagent-drawer="true"
      data-subagent-id={child.threadId}
      aria-label={`子代理对话：${child.title}`}
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background/60 text-xs dark:bg-card/50"
    >
      {/* Distinct subagent identity header */}
      <div
        data-testid="subagent-drawer-header"
        className="shrink-0 space-y-1.5 border-b border-primary/20 bg-primary/5 px-3 py-2 dark:bg-primary/10"
      >
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <Btn
            size="xs"
            variant="ghost"
            data-testid="subagent-drawer-back-list"
            onClick={onBackToList}
            className="h-6 shrink-0 gap-1 px-1.5 text-[11px]"
          >
            <ArrowLeft size={12} />
            返回列表
          </Btn>
          <div className="flex shrink-0 items-center gap-1">
            {running && online && (
              <Btn
                size="xs"
                variant="ghost"
                data-testid="subagent-drawer-cancel"
                disabled={stopping}
                onClick={() => {
                  setStopping(true);
                  void cancelThread(child.threadId, nodeId)
                    .then(() => toast.success(`已中止子代理「${child.title}」`))
                    .catch((err) => toast.error(errorLabel(err)))
                    .finally(() => setStopping(false));
                }}
                className="h-6 gap-1 px-1.5 text-[11px] text-destructive hover:text-destructive"
              >
                <Square size={10} />
                中止
              </Btn>
            )}
            <Btn
              size="xs"
              variant="ghost"
              data-testid="subagent-drawer-open-main"
              title="在主对话窗口打开"
              aria-label="在主对话窗口打开"
              onClick={() => onOpenInMain(nodeId, child.threadId)}
              className="h-6 gap-1 px-1.5 text-[11px]"
            >
              <ExternalLink size={12} />
            </Btn>
          </div>
        </div>

        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <ThreadBrandIcon
            entryId={child.entryId}
            modelId={child.modelId}
            defaultModelByEntry={defaultModelByEntry}
            className="size-4 shrink-0"
          />
          <span className="min-w-0 truncate font-semibold text-foreground" title={child.title}>
            {child.title}
          </span>
          <Tag className="shrink-0 bg-primary/10 text-primary">子代理</Tag>
          {modelLabel && (
            <Tag className="max-w-36 shrink-0 truncate" title={child.modelId ?? entryLabel}>
              {modelLabel}
            </Tag>
          )}
          <ThreadStatusIndicator status={activity.unifiedStatus ?? "idle"} idleSlot={<span className="text-[10px] text-muted-foreground">{child.archived ? "已归档" : "空闲"}</span>} />
        </div>
        {parentTitle && (
          <p className="truncate text-[10.5px] text-muted-foreground" title={`派生自「${parentTitle}」`}>
            派生自「{parentTitle}」
          </p>
        )}
      </div>

      {/* Transcript area */}
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
        <div
          ref={scroll}
          data-chat-scroll
          style={{ overflowAnchor: "none" }}
          {...scrollProps}
          className="min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden px-3 py-2.5"
          aria-live="polite"
        >
          <div ref={content} className="min-w-0 max-w-full space-y-3">
            <div ref={sentinel} data-history-sentinel className="h-px" aria-hidden="true" />
            {loading && !items && (
              <div data-testid="subagent-drawer-loading" className="flex items-center justify-center gap-2 py-8 text-muted-foreground">
                <Loader2 size={14} className="animate-spin" />
                <span>正在读取子代理对话记录…</span>
              </div>
            )}
            {loadError && !items && (
              <AlertBanner variant="error" compact data-testid="subagent-drawer-load-error">
                <div className="flex items-center justify-between gap-2">
                  <span>读取记录失败：{loadError}</span>
                  <Btn size="xs" variant="outline" onClick={() => setReloadSeq((v) => v + 1)}>
                    重试
                  </Btn>
                </div>
              </AlertBanner>
            )}
            {!loading && !loadError && items && items.length === 0 && (
              <p className="py-6 text-center text-xs text-muted-foreground">该子代理暂无对话记录</p>
            )}
            {items && (
              <ChatTranscript
                compact
                items={items}
                nodeId={nodeId}
                projectId={child.projectId}
                threadId={child.threadId}
                online={online}
                onQuote={readOnlyReason ? undefined : onQuote}
              />
            )}
          </div>
        </div>
        {detached && (
          <button
            type="button"
            className="absolute bottom-2 right-3 rounded-full border bg-card px-2.5 py-1 text-[11px] shadow"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => toBottom({ smooth: true })}
          >
            {newCount ? `${newCount} 条新消息 ↓` : "↓ 回到底部"}
          </button>
        )}
      </div>

      {/* Follow-up composer */}
      <div
        data-testid="subagent-drawer-composer"
        data-drawer-composer="subagent"
        className="shrink-0 border-t border-border/60 bg-background/80 px-2.5 pb-2.5 pt-2 dark:bg-card/70"
      >
        {readOnlyReason && (
          <div
            data-testid="subagent-drawer-readonly-banner"
            role="status"
            className="mb-1.5 rounded-lg border border-border/70 bg-muted/60 px-2.5 py-1.5 text-[11px] text-muted-foreground"
          >
            {readOnlyReason}
          </div>
        )}
        {composerHint && (
          <AlertBanner variant="error" compact data-testid="subagent-drawer-btw-hint" className="mb-1.5">
            {composerHint}
          </AlertBanner>
        )}
        <ChatComposer
          key={draftKey}
          draftKey={draftKey}
          nodeId={nodeId}
          historyItems={items}
          compact
          inputRef={fieldRef}
          ariaLabel={`追问 ${child.title}`}
          disabled={Boolean(readOnlyReason)}
          onImages={readOnlyReason ? undefined : imageDraft.add}
          onDropFiles={readOnlyReason ? undefined : imageDraft.add}
          draftAttachments={imageDraft.entries}
          onRestoreAttachments={imageDraft.setEntries}
          above={
            <>
              {imageDraft.entries.map((entry, i) => (
                <DraftAttachmentChip
                  key={i}
                  entry={entry}
                  nodeId={nodeId}
                  projectId={child.projectId}
                  threadId={child.threadId}
                  remove={() => imageDraft.removeEntry(entry)}
                />
              ))}
              <AttachmentNoticeBar notice={imageDraft.notice} onDismiss={imageDraft.clearNotice} />
              <WorkflowChips {...picker} />
              {quotes?.map((quote, index) => (
                <div key={index} data-testid="quote-capsule" className="mb-2 flex items-center gap-2 rounded-lg bg-accent px-3 py-1 text-xs">
                  <span className="truncate">{typeof quote === "string" ? quote : quote.text}</span>
                  <button type="button" aria-label="移除引用" onClick={() => removeQuote(draftKey, index)}>×</button>
                </div>
              ))}
            </>
          }
          placeholder={
            readOnlyReason ??
            (activity.streamingOutput
              ? "正在输出回答：回车排队等说完发，点「立刻打断」立即插话"
              : activity.backgroundWaiting
                ? "后台定时任务等待中：回车直接插话（会中断后台定时），想保留定时请点「改为排队」"
                : child.status === "waiting_approval"
                  ? "当前正在等待确认批准；回车可补充追问"
                  : running
                    ? "正在思考/执行工具：回车直接插话，点「改为排队」排到本轮后"
                    : `追问 ${child.title}...`)
          }
          value={draftText}
          onChange={(text) => {
            if (composerHint) setComposerHint("");
            setThreadDraft(draftKey, text);
          }}
          mentions={{
            snapshot: snap,
            nodeId,
            projectId: child.projectId,
            threadId: child.threadId,
            refs: references,
            workflows: picker.items,
            workflowIds: picker.ids,
            onChangeWorkflows: picker.change,
            changeRefs: (ids) => setThreadReferences(draftKey, ids),
            command: () => {},
            hideThreadLifecycleSlashCommands: true,
          }}
          onSend={(o) => void handleSend({ textOverride: o.textOverride, queued: running && o.queued })}
          running={running}
          streamingOutput={activity.streamingOutput}
          backgroundWaiting={activity.backgroundWaiting}
          busy={sending}
          locked={Boolean(readOnlyReason) || sending}
          canSend={!readOnlyReason && (!!draftText.trim() || !!imageDraft.entries.length || !!quotes?.length) && !sending}
          canRunAction={!readOnlyReason && (!!draftText.trim() || !!imageDraft.entries.length || !!quotes?.length) && !sending}
          stopTitle="停止这个子代理（已经完成的步骤会保留）"
          onStop={() => {
            setStopping(true);
            void cancelThread(child.threadId, nodeId)
              .then(() => toast.success(`已中止子代理「${child.title}」`))
              .catch((err) => toast.error(errorLabel(err)))
              .finally(() => setStopping(false));
          }}
          workflowSlot={
            <WorkflowPicker
              key={draftKey}
              {...picker}
              emptyText={workflows?.error}
              manage={() => {
                useWorkbench.setState({ pageNodeChoice: nodeId });
                window.dispatchEvent(new CustomEvent("syn:open-view", { detail: { view: "workflows" } }));
              }}
            />
          }
        />
      </div>
    </section>
  );
}
