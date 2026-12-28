import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { Archive, ArchiveRestore, AtSign, EyeOff, FolderOutput, LayoutGrid, MessageSquare, RefreshCw, Send, Sparkles, Trash2, Users } from "lucide-react";
import { toast } from "sonner";
import type {
  RoomApprovalRecord,
  RoomConclusionExportReceipt,
  RoomMember,
  RoomMessage,
  RoomMode,
  StewardFollowUpChip,
  StewardStructuredSummary,
} from "../../../../shared/contracts/rooms";
import { usePersistedState } from "../../../store/persistedState";
import {
  clearDiscussionRoom,
  clearRoomFocusTarget,
  updateRoom,
  usePersistedRoomLayoutMode,
  usePersistedRoomViewMode,
  useRoomFocusTarget,
  type RoomLayoutMode,
} from "../../../store/roomsClient";
import { useRoomDraft } from "../../../store/roomDraft";
import {
  applyRoomDetail,
  applyRoomSummaryUpsert,
  getRoomUiViewState,
  patchRoomUiViewState,
  setRoomScrollTop,
  useRoomDetail,
  useRoomUiViewState,
} from "../../../store/roomsStore";
import { errorLabel, selectThread, useWorkbench } from "../../../store/workbenchStore";
import { Btn, EmptyState, PageHeader, RightPanelContext, Seg, Switch, Tag, cn, isWindowsDesktop, useConfirm, useLeftTitlebarInset, useTitlebarInset } from "../../../ui";
import { chatComposerWidthClass, chatTranscriptWidthClass, chatWidthModeAttr } from "../../../widgets/ChatCore/chatLayoutWidth";
import { RoomConclusionExportModal } from "./RoomConclusionExportModal";
import { RoomGroupAvatar, detectMentionQuery, groupMessagesByRound, resolveEntryLabel, shortModelLabel, type RoomMentionCandidate } from "./RoomGroupAvatar";
import { RoomMemberDock } from "./RoomMemberDock";
import { RoomQuoteComposerBar } from "./RoomQuoteComposerBar";
import { RoomTopicCard, resolveExportDispatchDisplay } from "./RoomTopicCard";
import { parseStewardMention, useRoomSessionActions } from "./useRoomSessionActions";

export const ROOMS_DOCK_OPEN_KEY = "syn-ui:rooms-dock-open";
const MAX_QUOTED_MESSAGES = 8;

export function DiscussionRoomView(props: {
  nodeId: string;
  roomId: string;
  onOpenThread?: (nodeId: string, threadId: string) => void;
}) {
  return <RoomSession key={JSON.stringify([props.nodeId, props.roomId])} {...props} />;
}

function RoomSession({
  nodeId,
  roomId,
  onOpenThread,
}: {
  nodeId: string;
  roomId: string;
  onOpenThread?: (nodeId: string, threadId: string) => void;
}) {
  const detail = useRoomDetail(nodeId, roomId);
  const cachedView = useRoomUiViewState(nodeId, roomId);
  const node = useWorkbench((s) => s.nodes[nodeId]);
  const entries = node?.snapshot?.entries ?? [];
  const entriesById = useMemo(() => new Map(entries.map((e) => [e.id, e])), [entries]);
  const nodeLabel = node?.config.label || node?.snapshot?.machine?.displayName || nodeId;

  const hydratedRoomMode = detail?.room?.roomId === roomId ? detail.room.mode : undefined;
  const [persistedLayoutMode, setPersistedLayoutMode] = usePersistedRoomLayoutMode("chat");
  const [persistedViewMode, setPersistedViewMode] = usePersistedRoomViewMode(nodeId, roomId, hydratedRoomMode);
  const layoutMode = cachedView.layoutMode ?? persistedLayoutMode;
  const viewMode = cachedView.viewMode ?? persistedViewMode;
  const setLayoutMode = (next: RoomLayoutMode) => {
    setPersistedLayoutMode(next);
    patchRoomUiViewState(nodeId, roomId, { layoutMode: next });
  };
  const setViewMode = (next: RoomMode) => {
    setPersistedViewMode(next);
    patchRoomUiViewState(nodeId, roomId, { viewMode: next });
  };
  const [dockOpen, setDockOpen] = usePersistedState<boolean>(ROOMS_DOCK_OPEN_KEY, true);
  const expandedMemberId = cachedView.expandedMemberId ?? null;
  const setExpandedMemberId = (next: string | null) => patchRoomUiViewState(nodeId, roomId, { expandedMemberId: next });
  const [exportState, setExportState] = useState<{
    open: boolean;
    roundId?: string;
    steward?: StewardStructuredSummary;
    fallbackText?: string;
    summaryMessageId?: string;
    summaryHash?: string;
  }>({ open: false });
  const highlightedRoundId = cachedView.highlightedRoundId ?? null;
  const setHighlightedRoundId = (next: string | null) => patchRoomUiViewState(nodeId, roomId, { highlightedRoundId: next });

  const persistViewModeRef = useRef(setPersistedViewMode);
  persistViewModeRef.current = setPersistedViewMode;
  useEffect(() => {
    setPersistedLayoutMode(layoutMode);
  }, [layoutMode, setPersistedLayoutMode]);
  useEffect(() => {
    if (!hydratedRoomMode) return;
    persistViewModeRef.current(viewMode);
  }, [hydratedRoomMode, viewMode, nodeId, roomId]);

  const rightPanel = useContext(RightPanelContext);
  const titlebarInset = useTitlebarInset();
  const leftInset = useLeftTitlebarInset();
  const winWide = isWindowsDesktop();
  const effectiveDockOpen = rightPanel?.roomDockContainer ? dockOpen && !rightPanel.open : dockOpen;
  useEffect(() => {
    rightPanel?.onRoomDockOpenChange?.(dockOpen);
    return () => rightPanel?.onRoomDockOpenChange?.(false);
  }, [dockOpen, rightPanel?.onRoomDockOpenChange]);
  useEffect(() => {
    const ref = rightPanel?.closeRoomDockRef;
    if (!ref) return;
    ref.current = () => setDockOpen(false);
    return () => {
      ref.current = null;
    };
  }, [rightPanel?.closeRoomDockRef, setDockOpen]);

  const { draft, field, clearSent } = useRoomDraft(nodeId, roomId);
  const { prompt, quotedRoundId, quotedRoundTargetMemberId, quotedMessageIds } = draft;
  const setPrompt = field("prompt");
  const setQuotedRoundId = field("quotedRoundId");
  const setQuotedRoundTargetMemberId = field("quotedRoundTargetMemberId");
  const setQuotedMessageIds = field("quotedMessageIds");
  const [cursorPos, setCursorPos] = useState(0);
  const [mentionIdx, setMentionIdx] = useState(0);
  const [mentionDismissedAt, setMentionDismissedAt] = useState<number | null>(null);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [confirmUi, confirm] = useConfirm();
  const focusTarget = useRoomFocusTarget();

  const restoredScrollKeyRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!detail?.room || detail.room.roomId !== roomId) return;
    const key = nodeId + "::" + roomId;
    if (restoredScrollKeyRef.current === key) return;
    const top = getRoomUiViewState(nodeId, roomId).scrollTop;
    if (top === undefined) {
      restoredScrollKeyRef.current = key;
      return;
    }
    const frame = requestAnimationFrame(() => {
      if (!scrollRef.current) return;
      scrollRef.current.scrollTop = top;
      restoredScrollKeyRef.current = key;
    });
    return () => cancelAnimationFrame(frame);
  }, [nodeId, roomId, detail?.hydratedAt, detail?.room]);

  const {
    room, activeMembers, activeStreams, hasActiveStreams, canStartRound, memberById, enabledSpeakers,
    loading, loadError, submitting, judgingRound, hasPendingDraft,
    fetchRoom, applyMemberUpdate, toggleArchive, removeRoom, sendRound, runJudge, controlRound,
    stopSeat, summarizeReady, retrySeat, switchMemberAccount, toggleEvalMode, toggleStewardEnabled,
    selectStewardMember, approveConclusion, exportConclusion,
  } = useRoomSessionActions({
    nodeId,
    roomId,
    detail,
    viewMode,
    onOpenDock: () => setDockOpen(true),
    confirm,
  });

  const rounds = useMemo(() => groupMessagesByRound(room?.messages ?? []), [room?.messages]);
  const allMessagesById = useMemo(() => new Map((room?.messages ?? []).map((m) => [m.messageId, m])), [room?.messages]);
  const allRoundIndexById = useMemo(() => new Map(rounds.map((r, i) => [r.roundId, i + 1])), [rounds]);
  const unrevealedSet = useMemo(() => new Set(room?.unrevealedRoundIds ?? []), [room?.unrevealedRoundIds]);
  const streamsByRound = useMemo(() => {
    const map = new Map<string, typeof activeStreams>();
    for (const s of activeStreams) {
      const list = map.get(s.roundId);
      if (list) list.push(s);
      else map.set(s.roundId, [s]);
    }
    return map;
  }, [activeStreams]);

  const approvalsByRound = useMemo(() => {
    const map = new Map<string, RoomApprovalRecord>();
    for (const rec of room?.approvals ?? []) {
      map.set(rec.roundId, rec);
    }
    return map;
  }, [room?.approvals]);

  const exportsByRound = useMemo(() => {
    const map = new Map<string, RoomConclusionExportReceipt[]>();
    for (const rec of room?.exports ?? []) {
      const key = rec.roundId ?? "__room__";
      if (rec.mode === "dispatch_supervisor" && rec.roundId) {
        const latestApproval = approvalsByRound.get(rec.roundId);
        if (latestApproval && rec.approvalId && rec.approvalId !== latestApproval.approvalId) {
          continue;
        }
      }
      const list = map.get(key);
      if (list) {
        if (rec.mode === "dispatch_supervisor") {
          const dupIdx = list.findIndex(
            (x) => x.mode === "dispatch_supervisor" && x.targetProjectId === rec.targetProjectId,
          );
          if (dupIdx >= 0) list[dupIdx] = rec;
          else list.push(rec);
        } else {
          list.push(rec);
        }
      } else {
        map.set(key, [rec]);
      }
    }
    return map;
  }, [room?.exports, approvalsByRound]);

  useEffect(() => {
    if (!focusTarget || focusTarget.nodeId !== nodeId || focusTarget.roomId !== roomId) return;
    if (!rounds.some((r) => r.roundId === focusTarget.roundId)) return;
    setHighlightedRoundId(focusTarget.roundId);
    requestAnimationFrame(() => {
      const el = scrollRef.current?.querySelector<HTMLElement>(`[data-testid="topic-card-${focusTarget.roundId}"]`);
      el?.scrollIntoView?.({ block: "center", behavior: "smooth" });
    });
    clearRoomFocusTarget();
  }, [focusTarget, nodeId, roomId, rounds]);

  const quotedMessages = useMemo(
    () => quotedMessageIds.map((id) => allMessagesById.get(id)).filter((m): m is RoomMessage => Boolean(m)),
    [quotedMessageIds, allMessagesById],
  );

  const stewardEnabled = room?.stewardEnabled === true;
  const promptMentionsSteward = useMemo(
    () => parseStewardMention(prompt, activeMembers).mentionsSteward,
    [prompt, activeMembers],
  );
  const canSendCurrentPrompt = !submitting && !judgingRound && (canStartRound || promptMentionsSteward);

  const stewardHostMember = useMemo(() => {
    if (!room) return undefined;
    return (
      (room.stewardMemberId ? activeMembers.find((m) => m.memberId === room.stewardMemberId) : undefined) ??
      enabledSpeakers[0] ??
      activeMembers[0]
    );
  }, [room, activeMembers, enabledSpeakers]);

  const latestSummarizableRoundId = useMemo(() => {
    for (let i = rounds.length - 1; i >= 0; i--) {
      const r = rounds[i]!;
      if (unrevealedSet.has(r.roundId)) continue;
      const hasOkReply = [...r.answers, ...r.mentions].some(
        (m) => m.status === "ok" && m.content.trim().length > 0,
      );
      if (hasOkReply) return r.roundId;
    }
    return null;
  }, [rounds, unrevealedSet]);

  const composerMembers = useMemo<RoomMember[]>(() => {
    return [
      ...activeMembers,
      {
        memberId: "__steward__",
        label: "AI大管家",
        entryId: stewardHostMember?.entryId ?? "agy",
        ...(stewardHostMember?.modelId ? { modelId: stewardHostMember.modelId } : {}),
        enabled: true,
      },
    ];
  }, [activeMembers, stewardHostMember]);

  const mentionMatch = useMemo(() => {
    if (!room) return null;
    const found = detectMentionQuery(prompt, cursorPos);
    return !found || mentionDismissedAt === found.start ? null : found;
  }, [viewMode, stewardEnabled, room, prompt, cursorPos, mentionDismissedAt]);

  const mentionCandidates = useMemo<RoomMentionCandidate[]>(() => {
    if (!room || !mentionMatch) return [];
    const q = mentionMatch.query.trim().toLowerCase();
    const stewardCandidate: RoomMentionCandidate[] = [
          {
            id: "__steward__",
            label: "AI大管家",
            insert: "@AI大管家 ",
            description: stewardHostMember
              ? `大管家 · 手动 @ 才上场 · ${resolveEntryLabel(entriesById, stewardHostMember.entryId)} · ${shortModelLabel(entriesById.get(stewardHostMember.entryId), stewardHostMember.modelId)}`
              : "大管家 · 手动 @ 才上场",
            ...(stewardHostMember
              ? { entryId: stewardHostMember.entryId, modelId: stewardHostMember.modelId }
              : {}),
          },
      ];
    const items: RoomMentionCandidate[] =
      viewMode === "mention"
        ? [
            { id: "__all__", label: "all · 全体成员", insert: "@all ", description: `同时向全部 ${activeMembers.length} 位成员追问` },
            ...activeMembers.map((m) => ({
              id: m.memberId,
              label: m.label,
              insert: `@${m.label} `,
              description: m.modelId
                ? `${resolveEntryLabel(entriesById, m.entryId)} · ${shortModelLabel(entriesById.get(m.entryId), m.modelId)}`
                : resolveEntryLabel(entriesById, m.entryId),
              entryId: m.entryId,
              modelId: m.modelId,
            })),
            ...stewardCandidate,
          ]
        : stewardCandidate;
    return !q
      ? items
      : items.filter((item) => {
          if (item.label.toLowerCase().includes(q) || item.id.toLowerCase().includes(q)) return true;
          if (item.id === "__all__" && "全体".includes(q)) return true;
          if (
            item.id === "__steward__" &&
            ["ai大管家", "ai管家", "大管家", "管家", "steward"].some((alias) => alias.includes(q))
          ) {
            return true;
          }
          return false;
        });
  }, [room, mentionMatch, viewMode, stewardHostMember, activeMembers, entriesById]);

  useEffect(() => { setMentionIdx(0); }, [mentionMatch?.query, mentionMatch?.start]);

  function handleToggleQuoteMessage(msg: RoomMessage) {
    setQuotedMessageIds((prev) => {
      if (prev.includes(msg.messageId)) return prev.filter((id) => id !== msg.messageId);
      if (prev.length >= MAX_QUOTED_MESSAGES) { toast.warning(`最多可同时引用 ${MAX_QUOTED_MESSAGES} 条 AI 回复`); return prev; }
      return [...prev, msg.messageId];
    });
  }

  function handleQuoteRound(targetRoundId: string, targetMemberId?: string) {
    setQuotedRoundId(targetRoundId);
    setQuotedRoundTargetMemberId(targetMemberId ?? null);
    if (targetMemberId) {
      setViewMode("mention");
      const target = memberById.get(targetMemberId);
      if (target && !prompt.includes(`@${target.label}`)) {
        const prefix = `@${target.label} `;
        setPrompt((prev) => (prev.trim() ? `${prefix}${prev}` : prefix));
        setCursorPos(prefix.length);
      }
    }
    requestAnimationFrame(() => textareaRef.current?.focus());
  }

  function handlePickFollowUpChip(targetRoundId: string, chip: StewardFollowUpChip) {
    setViewMode("mention");
    setQuotedRoundId(targetRoundId);
    const firstTarget = chip.targetMemberIds[0] ? memberById.get(chip.targetMemberIds[0]) : undefined;
    setQuotedRoundTargetMemberId(firstTarget?.memberId ?? null);
    const mentions = chip.targetMemberIds
      .map((id) => memberById.get(id)?.label)
      .filter((lbl): lbl is string => Boolean(lbl))
      .map((lbl) => `@${lbl}`)
      .join(" ");
    const nextText = mentions ? `${mentions} ${chip.prompt}` : chip.prompt;
    setPrompt(nextText);
    setCursorPos(nextText.length);
    requestAnimationFrame(() => textareaRef.current?.focus());
  }

  function handleOpenDispatchedThread(threadId: string) {
    if (onOpenThread) {
      onOpenThread(nodeId, threadId);
      return;
    }
    clearDiscussionRoom();
    void selectThread(nodeId, threadId);
  }

  function notifyExportReceiptToast(rec: RoomConclusionExportReceipt) {
    const disp = resolveExportDispatchDisplay(rec);
    const syncFailed = rec.harnessSync?.synced === false && rec.harnessSync.skippedReason !== "harness_absent";
    if (disp.status === "accepted") {
      if (syncFailed) {
        toast.warning(`已落盘 ${rec.fileRelPath} 并派发主管，但同步项目面板失败：${rec.harnessSync?.skippedReason ?? "请在弹窗重试"}`);
      } else {
        toast.success(`已落盘 ${rec.fileRelPath} 并已派发给项目主管开干`);
      }
    } else if (disp.status === "running") {
      if (syncFailed) {
        toast.warning(`已拍板派发，下游项目助手正在执行（${rec.fileRelPath}），但同步项目面板失败：${rec.harnessSync?.skippedReason ?? "请在弹窗重试"}`);
      } else {
        toast.success(`已拍板派发，下游项目助手正在执行（${rec.fileRelPath}）`);
      }
    } else if (disp.status === "completed") {
      if (syncFailed) {
        toast.warning(`下游项目助手已执行完成（${rec.fileRelPath}），但同步项目面板失败：${rec.harnessSync?.skippedReason ?? "请在弹窗重试"}`);
      } else {
        toast.success(`下游项目助手已执行完成（${rec.fileRelPath}）`);
      }
    } else if (disp.status === "queued") {
      toast.info(`已落盘 ${rec.fileRelPath}，派发已排队待主管受理`);
    } else if (disp.status === "failed") {
      toast.error(`已落盘 ${rec.fileRelPath}，但派发主管失败：${rec.dispatchError ?? "请点击重试"}`);
    } else if (disp.status === "unverified") {
      toast.warning(`已落盘 ${rec.fileRelPath}，派发状态待核实，请点击核实状态（不会重复派发）`);
    } else if (syncFailed) {
      toast.warning(`结论文件已保存（${rec.fileRelPath}），但同步至项目面板失败：${rec.harnessSync?.skippedReason ?? "请重试"}`);
    } else if (rec.harnessSync?.synced === false && rec.harnessSync.skippedReason === "harness_absent") {
      toast.info(`结论文件已保存（${rec.fileRelPath}），该项目尚未初始化 docs/harness 计划目录`);
    } else {
      toast.success(`已保存 ${rec.fileRelPath}（未派发）`);
    }
  }

  async function handleRetryDispatch(rec: RoomConclusionExportReceipt) {
    if (rec.roundId) {
      const latestApproval = approvalsByRound.get(rec.roundId);
      if (latestApproval && rec.approvalId && rec.approvalId !== latestApproval.approvalId) {
        toast.error("该回执属于已过期的旧拍板版本，请按最新拍板重新交办");
        return;
      }
    }
    const disp = resolveExportDispatchDisplay(rec);
    const isVerifyOnly = disp.status === "unverified" || disp.status === "queued";
    const dispatchId =
      disp.status === "failed"
        ? (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
            ? crypto.randomUUID()
            : `retry_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`)
        : rec.dispatchId;
    const res = await exportConclusion({
      targetProjectId: rec.targetProjectId,
      ...(rec.roundId ? { roundId: rec.roundId } : {}),
      ...(dispatchId ? { dispatchId } : {}),
      ...(rec.summaryMessageId ? { summaryMessageId: rec.summaryMessageId } : {}),
      mode: "dispatch_supervisor",
      verifyOnly: isVerifyOnly,
      ...(rec.bossNote ? { bossNote: rec.bossNote } : {}),
      sections: {
        approved: rec.approvedSnapshot ?? [],
        pending: rec.pendingSnapshot ?? [],
        suggestions: rec.suggestionsSnapshot ?? [],
      },
    });
    if (res?.exportReceipt) {
      notifyExportReceiptToast(res.exportReceipt);
    }
  }

  function applyMentionCandidate(cand: RoomMentionCandidate) {
    if (!mentionMatch) return;
    const before = prompt.slice(0, mentionMatch.start);
    const nextPos = before.length + cand.insert.length;
    setPrompt(before + cand.insert + prompt.slice(mentionMatch.end));
    setCursorPos(nextPos);
    setMentionDismissedAt(null);
    requestAnimationFrame(() => { textareaRef.current?.focus(); textareaRef.current?.setSelectionRange(nextPos, nextPos); });
  }

  function insertMentionChip(tokenToInsert: string) {
    const el = textareaRef.current;
    const start = el?.selectionStart ?? prompt.length;
    const end = el?.selectionEnd ?? prompt.length;
    const token = `${start > 0 && !/\s$/.test(prompt.slice(0, start)) ? " " : ""}${tokenToInsert} `;
    const nextPos = start + token.length;
    setPrompt(prompt.slice(0, start) + token + prompt.slice(end));
    setCursorPos(nextPos);
    requestAnimationFrame(() => { el?.focus(); el?.setSelectionRange(nextPos, nextPos); });
  }

  function handleMentionSteward() {
    if (room?.archived) return;
    setViewMode("mention");
    insertMentionChip("@AI大管家");
  }

  function triggerSend() {
    const saved = { prompt, quotedRoundId, quotedRoundTargetMemberId, quotedMessageIds };
    void sendRound({
      ...saved,
      onSent: () => {
        clearSent();
        setCursorPos(0);
        requestAnimationFrame(() => { if (scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight; });
      },
    });
  }

  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (mentionMatch && mentionCandidates.length > 0) {
      if (e.key === "ArrowDown") { e.preventDefault(); setMentionIdx((i) => (i + 1) % mentionCandidates.length); return; }
      if (e.key === "ArrowUp") { e.preventDefault(); setMentionIdx((i) => (i - 1 + mentionCandidates.length) % mentionCandidates.length); return; }
      if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); applyMentionCandidate(mentionCandidates[mentionIdx] ?? mentionCandidates[0]); return; }
      if (e.key === "Escape") { e.preventDefault(); setMentionDismissedAt(mentionMatch.start); return; }
    }
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      triggerSend();
    }
  }

  if (loading && !room) {
    return (
      <main data-testid="discussion-room-view" className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-chat">
        <PageHeader title="多模型讨论组" />
        <div className="m-auto text-xs text-muted-foreground">正在加载讨论组…</div>
      </main>
    );
  }
  if (loadError && !room) {
    return (
      <main data-testid="discussion-room-view" className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-chat">
        <PageHeader title="多模型讨论组" />
        <EmptyState title="无法加载讨论组" hint={loadError} action={<div className="flex items-center gap-2"><Btn size="xs" variant="outline" onClick={() => void fetchRoom(true)}>重试</Btn><Btn size="xs" variant="ghost" onClick={clearDiscussionRoom}>返回助手</Btn></div>} />
      </main>
    );
  }
  if (!room) return null;

  async function handleMemberUpdate(nextMembers: RoomMember[]): Promise<boolean> {
    if (!room || room.roomId !== roomId) return false;
    if (hasActiveStreams || submitting || judgingRound) {
      applyMemberUpdate(nextMembers);
      return false;
    }
    try {
      const next = await updateRoom(nodeId, room.roomId, { members: nextMembers });
      applyRoomDetail(nodeId, { ...next, activeStreams });
      applyRoomSummaryUpsert(nodeId, next);
      return true;
    } catch (err) {
      toast.error(errorLabel(err));
      return false;
    }
  }

  const memberDock = (
    <RoomMemberDock
      nodeId={nodeId}
      open={effectiveDockOpen}
      embedded={Boolean(rightPanel?.roomDockContainer)}
      members={activeMembers}
      entries={entries}
      bots={node?.snapshot?.bots ?? []}
      evalMode={Boolean(room.evalMode)}
      stewardEnabled={stewardEnabled}
      stewardMemberId={room.stewardMemberId ?? null}
      targetProjectId={room.targetProjectId ?? null}
      expandedMemberId={expandedMemberId}
      hasActiveStreams={hasActiveStreams}
      hasPendingDraft={hasPendingDraft}
      archived={room.archived}
      onClose={() => setDockOpen(false)}
      onToggleExpand={(id) => setExpandedMemberId(expandedMemberId === id ? null : id)}
      onUpdateMembers={handleMemberUpdate}
      onSwitchMemberAccount={(id, acc) => void switchMemberAccount(id, acc)}
      onToggleEvalMode={(next) => void toggleEvalMode(next)}
      onToggleStewardEnabled={(next) => void toggleStewardEnabled(next)}
      onChangeStewardMember={(memberId) => void selectStewardMember(memberId)}
      onMentionSteward={handleMentionSteward}
    />
  );

  const roomLevelExports = exportsByRound.get("__room__") ?? [];

  return (
    <div data-testid="discussion-room-view" className="flex h-full min-h-0 min-w-0 flex-1 overflow-hidden bg-chat">
      {confirmUi}
      <main data-chat-width-mode={chatWidthModeAttr(winWide)} className="@container flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        <header
          className={cn(
            "flex min-h-[52px] shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-b border-border bg-background/90 px-4 py-1.5",
            leftInset && "pl-7",
            titlebarInset && "pr-[138px]",
          )}
        >
          <div className="flex min-w-[160px] flex-1 items-center gap-2">
            <RoomGroupAvatar members={activeMembers} />
            <h1 title={room.title} className="min-w-0 truncate text-[14px] font-semibold text-foreground">{room.title}</h1>
            <Tag className="shrink-0">{activeMembers.length} 人</Tag>
            <Tag className="shrink-0">{nodeLabel}</Tag>
            {room.evalMode && <span data-testid="room-eval-mode-badge"><Tag className="shrink-0 bg-warn/12 text-warn">考场模式</Tag></span>}
            {room.archived && <Tag className="shrink-0 bg-warn/12 text-warn">已归档</Tag>}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Seg<RoomLayoutMode> value={layoutMode} onChange={setLayoutMode} options={[
              { v: "chat", l: <span className="inline-flex items-center gap-1"><MessageSquare size={11} />群聊气泡</span> },
              { v: "grid", l: <span className="inline-flex items-center gap-1"><LayoutGrid size={11} />并排对比</span> },
            ]} />
            <Seg<RoomMode> value={viewMode} onChange={setViewMode} options={[
              { v: "blind", l: <span className="inline-flex items-center gap-1"><EyeOff size={11} />并行盲评</span> },
              { v: "mention", l: <span className="inline-flex items-center gap-1"><AtSign size={11} />@追问</span> },
            ]} />
            <div
              data-testid="room-steward-header-control"
              className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg border border-border bg-secondary/60 px-2 text-[11px] text-foreground"
            >
              <Sparkles size={11} className={cn("shrink-0", stewardEnabled ? "text-ok" : "text-muted-foreground")} />
              <span className="whitespace-nowrap font-medium">AI 大管家</span>
              <Switch
                checked={stewardEnabled}
                disabled={room.archived}
                label="AI 大管家开关"
                data-testid="room-steward-toggle"
                onCheckedChange={(next) => void toggleStewardEnabled(next)}
              />
            </div>
            {!room.archived && rounds.length > 0 && (
              <Btn
                size="xs"
                variant="outline"
                data-testid="room-header-export-btn"
                onClick={() => {
                  const lastRound = rounds[rounds.length - 1];
                  const lastSteward = (lastRound?.stewards ?? []).filter((m) => m.status === "ok").at(-1)
                    ?? lastRound?.judges.filter((m) => m.status === "ok").at(-1);
                  setExportState({
                    open: true,
                    roundId: lastRound?.roundId,
                    steward: lastSteward?.steward,
                    fallbackText: lastSteward?.content,
                    summaryMessageId: lastSteward?.messageId,
                    summaryHash: lastSteward?.summaryHash,
                  });
                }}
              >
                <FolderOutput size={12} />转出结论
              </Btn>
            )}
            <Btn size="xs" variant="ghost" title="刷新讨论组" onClick={() => void fetchRoom(true)}><RefreshCw size={12} /></Btn>
            <Btn size="xs" variant="outline" title={room.archived ? "恢复讨论组" : "归档讨论组"} onClick={() => void toggleArchive()}>
              {room.archived ? <ArchiveRestore size={12} /> : <Archive size={12} />}{room.archived ? "恢复" : "归档"}
            </Btn>
            <Btn size="xs" variant="danger" title="删除讨论组" onClick={() => void removeRoom()}><Trash2 size={12} /></Btn>
            <Btn size="xs" variant="outline" pressed={effectiveDockOpen} data-testid="toggle-room-dock-btn" onClick={() => { if (rightPanel?.open) { rightPanel.closeRightPanel?.(); setDockOpen(true); } else { setDockOpen((v) => !v); } }}>
              <Users size={12} />群成员
            </Btn>
          </div>
        </header>

        <section ref={scrollRef} onScroll={(e) => setRoomScrollTop(nodeId, roomId, e.currentTarget.scrollTop)} data-testid="room-scroll-area" className="min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden px-5 py-4">
          <div className={cn("mx-auto min-w-0 w-full max-w-full space-y-4", layoutMode === "grid" ? (winWide ? "max-w-[1200px]" : "max-w-[960px]") : chatTranscriptWidthClass(winWide))}>
            {roomLevelExports.length > 0 && (
              <div className="flex flex-wrap items-center gap-2">
                {roomLevelExports.map((rec) => {
                  const disp = resolveExportDispatchDisplay(rec);
                  return (
                    <div key={rec.exportId} data-testid={`export-receipt-chip-${rec.exportId}`} className="inline-flex flex-wrap items-center gap-2 rounded-xl border border-border bg-secondary/70 px-3 py-1.5 text-[11px]">
                      <FolderOutput size={12} className="shrink-0 text-primary" />
                      <span className="font-medium text-foreground">{rec.targetProjectName ?? rec.targetProjectId}</span>
                      <code className="font-mono text-[10.5px] text-muted-foreground">{rec.fileRelPath}</code>
                      <Tag className={cn("text-[10px]", disp.toneClass)}>{disp.label}</Tag>
                      {rec.dispatchedThreadId && (disp.status === "queued" || disp.status === "accepted" || disp.status === "running" || disp.status === "completed" || disp.status === "failed") && (
                        <button type="button" onClick={() => handleOpenDispatchedThread(rec.dispatchedThreadId!)} className="font-medium text-primary hover:underline">
                          查看主管执行
                        </button>
                      )}
                      {!room.archived && (disp.status === "failed" || disp.status === "unverified" || disp.status === "queued") && (
                        <button
                          type="button"
                          onClick={() => void handleRetryDispatch(rec).catch((err) => console.warn("[DiscussionRoomView] retryDispatch failed:", err))}
                          className="font-medium text-primary hover:underline"
                        >
                          {disp.status === "failed" ? "重试派发" : "核实状态"}
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
            {rounds.length === 0 ? (
              <EmptyState
                icon={viewMode === "blind" ? <EyeOff size={22} /> : <AtSign size={22} />}
                title={viewMode === "blind" ? "并行盲评已就绪" : "@追问已就绪"}
                hint="发送问题瞬间上屏；「并行盲评」由开启成员各自独立流式作答，「@追问」支持定向或引用话题卡继续讨论。"
              />
            ) : (
              rounds.map((round, idx) => (
                <RoomTopicCard
                  key={round.roundId}
                  round={round}
                  topicIndex={idx + 1}
                  layoutMode={layoutMode}
                  members={activeMembers}
                  memberById={memberById}
                  entriesById={entriesById}
                  activeStreamsForRound={streamsByRound.get(round.roundId) ?? []}
                  isUnrevealedBlind={unrevealedSet.has(round.roundId)}
                  stewardEnabled={stewardEnabled}
                  highlighted={highlightedRoundId === round.roundId}
                  approvalForRound={approvalsByRound.get(round.roundId)}
                  exportsForRound={exportsByRound.get(round.roundId) ?? []}
                  archived={room.archived}
                  submitting={submitting}
                  canStartRound={canStartRound}
                  judgingRound={judgingRound}
                  quotedMessageIds={quotedMessageIds}
                  quotedRoundId={quotedRoundId}
                  allMessagesById={allMessagesById}
                  allRoundIndexById={allRoundIndexById}
                  onFocusMemberConfig={(id) => { if (rightPanel?.open) rightPanel.closeRightPanel?.(); setDockOpen(true); setExpandedMemberId(id); }}
                  onToggleQuoteMessage={handleToggleQuoteMessage}
                  onQuoteRound={handleQuoteRound}
                  onControlRound={controlRound}
                  onRunJudge={(rid, jid) => void runJudge(rid, jid)}
                  onStopSeat={(rid, mid) => void stopSeat(rid, mid)}
                  onSummarizeReady={(rid, opts) => void summarizeReady(rid, opts)}
                  onRetrySeat={(rid, mid) => void retrySeat(rid, mid)}
                  onApproveConclusion={(rid, summary) => {
                    const liveSummary = room.messages.findLast(
                      (m) => m.roundId === rid && (m.kind === "steward_summary" || m.kind === "judge_summary") && m.status === "ok",
                    );
                    const summaryMessageId = summary?.messageId ?? liveSummary?.messageId ?? "";
                    const summaryHash = summary?.summaryHash ?? liveSummary?.summaryHash ?? "";
                    void approveConclusion({
                      roundId: rid,
                      summaryMessageId,
                      summaryHash,
                      approveAll: true,
                    }).catch((err) => {
                      console.warn("[DiscussionRoomView] approveConclusion failed:", err);
                    });
                  }}
                  onOpenExportModal={(rid, steward, fallbackText, summaryMeta) =>
                    setExportState({
                      open: true,
                      roundId: rid,
                      steward,
                      fallbackText,
                      summaryMessageId: summaryMeta?.messageId,
                      summaryHash: summaryMeta?.summaryHash,
                    })
                  }
                  onPickFollowUpChip={handlePickFollowUpChip}
                  onOpenDispatchedThread={handleOpenDispatchedThread}
                  onRetryDispatch={(rec) =>
                    void handleRetryDispatch(rec).catch((err) => console.warn("[DiscussionRoomView] retryDispatch failed:", err))
                  }
                />
              ))
            )}
          </div>
        </section>

        <footer className="relative shrink-0 border-t border-border bg-chat px-5 py-3">
          <div className={cn("mx-auto w-full rounded-xl border border-border bg-card px-3 py-2.5 focus-within:border-ring", chatComposerWidthClass(winWide))}>
            <RoomQuoteComposerBar
              viewMode={viewMode} archived={room.archived} members={composerMembers} memberById={memberById}
              quotedRoundId={quotedRoundId} quotedRoundIndex={quotedRoundId ? allRoundIndexById.get(quotedRoundId) : undefined}
              quotedRoundTargetMemberId={quotedRoundTargetMemberId} quotedMessages={quotedMessages}
              onClearQuotedRound={() => { setQuotedRoundId(null); setQuotedRoundTargetMemberId(null); }}
              onRemoveQuotedMessage={(id) => setQuotedMessageIds((prev) => prev.filter((x) => x !== id))}
              onClearAllQuotes={() => { setQuotedRoundId(null); setQuotedRoundTargetMemberId(null); setQuotedMessageIds([]); }}
              mentionMatch={mentionMatch} mentionCandidates={mentionCandidates} mentionIdx={mentionIdx}
              onApplyMentionCandidate={applyMentionCandidate} onInsertMentionChip={insertMentionChip} computedSpeakers={enabledSpeakers}
            />
            <div className="flex items-end gap-2">
              <textarea
                ref={textareaRef} rows={2} disabled={submitting || room.archived}
                aria-label={viewMode === "blind" ? "输入盲评会诊问题" : "输入 @ 追问内容"} value={prompt}
                onChange={(e) => { setPrompt(e.target.value); setCursorPos(e.target.selectionStart ?? e.target.value.length); setMentionDismissedAt(null); }}
                onClick={(e) => setCursorPos(e.currentTarget.selectionStart ?? 0)}
                onKeyUp={(e) => setCursorPos(e.currentTarget.selectionStart ?? 0)}
                onKeyDown={handleKeyDown}
                placeholder={room.archived ? "讨论组已归档，点击右上角「恢复」后可继续对话" : viewMode === "blind" ? "输入问题回车发起新话题（发送瞬间上屏，右侧开启的成员各自独立流式吐字）" : "输入 @ 成员名 或 @all 发起定向追问… Enter 发送，Shift+Enter 换行"}
                className="min-h-[40px] max-h-32 flex-1 resize-none bg-transparent text-[13px] leading-relaxed text-foreground outline-none placeholder:text-muted-foreground disabled:opacity-50"
              />
              {!room.archived && latestSummarizableRoundId && (
                <Btn
                  size="sm"
                  variant="outline"
                  disabled={submitting || judgingRound !== null || !canStartRound}
                  data-testid="room-summon-steward-btn"
                  title="喊 AI 大管家总结当前最新话题"
                  onClick={() => void summarizeReady(latestSummarizableRoundId, { partial: false })}
                  className="h-8 shrink-0 px-2.5"
                >
                  <Sparkles size={12} />喊大管家总结
                </Btn>
              )}
              <Btn size="sm" variant="solid" loading={submitting} disabled={room.archived || !prompt.trim() || !canSendCurrentPrompt} data-testid="room-send-btn" onClick={triggerSend} className="h-8 shrink-0 px-3">
                {!submitting && <Send size={12} />}发送
              </Btn>
            </div>
          </div>
        </footer>
      </main>

      {rightPanel?.roomDockContainer ? createPortal(memberDock, rightPanel.roomDockContainer) : memberDock}

      <RoomConclusionExportModal
        open={exportState.open}
        roomId={room.roomId}
        roundId={exportState.roundId}
        projects={node?.snapshot?.projects ?? []}
        defaultProjectId={room.targetProjectId}
        steward={exportState.steward}
        fallbackText={exportState.fallbackText}
        approvalRecord={exportState.roundId ? approvalsByRound.get(exportState.roundId) : undefined}
        summaryMessageId={exportState.summaryMessageId}
        summaryHash={exportState.summaryHash}
        onApproveAll={async (opts) => {
          const liveSummary = room.messages.findLast(
            (m) => m.roundId === opts.roundId && (m.kind === "steward_summary" || m.kind === "judge_summary") && m.status === "ok",
          );
          const summaryMessageId = opts.summaryMessageId ?? liveSummary?.messageId ?? "";
          const summaryHash = opts.summaryHash ?? liveSummary?.summaryHash ?? "";
          const res = await approveConclusion({
            roundId: opts.roundId,
            summaryMessageId,
            summaryHash,
            ...(opts.approvedItems?.length
              ? { approvedItems: opts.approvedItems, approveAll: false }
              : { approveAll: opts.approveAll ?? true }),
            ...(opts.bossNote ? { bossNote: opts.bossNote } : {}),
          });
          if (!res) return null;
          const latestApproval = res.room.approvals?.findLast((a) => a.roundId === opts.roundId);
          if (!latestApproval && !opts.approvedItems?.length && !Array.isArray(res.remainingPending)) return undefined;
          const approvedItems = latestApproval?.approvedItems ?? res.approvedItems;
          return {
            approvedItems,
            ...(Array.isArray(res.remainingPending) ? { remainingPending: res.remainingPending } : {}),
          };
        }}
        onClose={() => setExportState({ open: false })}
        onSubmit={async (payload) => {
          const res = await exportConclusion(payload);
          if (res?.exportReceipt) {
            notifyExportReceiptToast(res.exportReceipt);
          }
          return res;
        }}
      />
    </div>
  );
}
