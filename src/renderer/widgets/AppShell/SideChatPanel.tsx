import { useCallback, useEffect, useRef, useState } from "react";
import { CornerUpLeft, FolderKanban, Loader2, MessageSquarePlus, RefreshCw, RotateCcw, Send, Square } from "lucide-react";
import { toast } from "sonner";
import type { BotRecord } from "../../../shared/protocol";
import {
  buildSideChatDraftKey,
  classifyHandoffReceipt,
  classifyHandoffReceiptFromState,
  clearSideChatDraft,
  getBotSideChatState,
  getSideChatDraft,
  handoffSideChatChangeToMain,
  resetBotSideChat,
  sendBotSideChatMessage,
  setSideChatDraft,
  stopBotSideChat,
  type HandoffReceiptView,
  type MainThreadStatus,
  type SideChatMessage,
  type SideChatState,
} from "../../store/sideChatClient";
import { errorLabel, type NodeView } from "../../store/workbenchStore";
import { AlertBanner, Btn, EmptyState, Tag, cn } from "../../ui";
import { readBindingEpoch } from "./expertHelpers";

export interface SideChatPanelProps {
  active: boolean;
  nodeId?: string;
  node?: NodeView;
  parentBot?: BotRecord;
  projectName?: string;
  liveMainBusy?: boolean;
  liveMainWaitingApproval?: boolean;
  liveMainStatus?: MainThreadStatus;
  liveMainError?: string | null;
  liveMainSignal?: string;
}

const RUNNING_POLL_DELAY_MS = 1500;

const MAIN_STATUS_BADGES: Record<MainThreadStatus, { label: string; cls: string }> = {
  waiting_approval: {
    label: "主线待审批 · 原审批不受影响",
    cls: "border-warn/60 bg-warn/15 text-warn font-medium",
  },
  running: {
    label: "主线运行中 · 并行零打断",
    cls: "border-ok/60 bg-ok/15 text-ok font-medium",
  },
  maintaining: {
    label: "主线换窗维护中",
    cls: "border-warn/60 bg-warn/15 text-warn font-medium",
  },
  error: {
    label: "主线异常报错",
    cls: "border-destructive/65 bg-destructive/15 text-destructive font-medium",
  },
  offline: {
    label: "节点已离线",
    cls: "border-destructive/55 bg-destructive/12 text-destructive font-medium",
  },
  idle: {
    label: "主线待命 · 零污染主窗",
    cls: "border-border/80 bg-secondary/80 text-foreground/85 font-medium",
  },
  unknown: {
    label: "主线状态未知",
    cls: "border-warn/55 bg-warn/12 text-warn font-medium",
  },
};

const HANDOFF_BADGE_CLASSES: Record<HandoffReceiptView["kind"], string> = {
  deferred_for_approval: "border-warn/55 bg-warn/12 text-warn",
  queued: "border-primary/45 bg-primary/10 text-foreground",
  delivered: "border-ok/55 bg-ok/12 text-ok",
  already_executed: "border-warn/60 bg-warn/15 text-warn",
  undelivered: "border-destructive/60 bg-destructive/12 text-destructive",
};

function isAbortError(cause: unknown): boolean {
  return Boolean(
    cause &&
      typeof cause === "object" &&
      ("name" in cause && (cause as { name?: unknown }).name === "AbortError"),
  );
}

function resolveEffectiveMainStatus(opts: {
  node?: NodeView;
  parentBot?: BotRecord;
  state: SideChatState | null;
  liveMainStatus?: MainThreadStatus;
  liveMainBusy?: boolean;
  liveMainWaitingApproval?: boolean;
  liveMainError?: string | null;
  loadError: string;
}): { status: MainThreadStatus; errorText: string | null } {
  const { node, parentBot, state, liveMainStatus, liveMainBusy, liveMainWaitingApproval, liveMainError, loadError } = opts;
  const errorText =
    liveMainError?.trim() ||
    state?.mainThreadError?.trim() ||
    (parentBot?.status === "error" ? parentBot.lastError?.trim() : "") ||
    null;

  if (node && node.status !== "online") {
    return { status: "offline", errorText };
  }
  if (liveMainStatus && liveMainStatus !== "unknown") {
    return { status: liveMainStatus, errorText };
  }
  if (state?.mainThreadStatus && state.mainThreadStatus !== "unknown") {
    return { status: state.mainThreadStatus, errorText };
  }
  if (liveMainWaitingApproval === true) {
    return { status: "waiting_approval", errorText };
  }
  if (parentBot?.status === "maintaining") {
    return { status: "maintaining", errorText };
  }
  if (parentBot?.status === "error" || Boolean(state?.mainThreadError)) {
    return { status: "error", errorText };
  }
  if (liveMainBusy === true) {
    return { status: "running", errorText };
  }
  if (state) {
    if (state.mainThreadStatus === "unknown") {
      return { status: "unknown", errorText };
    }
    if (state.mainThreadWaitingApproval) {
      return { status: "waiting_approval", errorText };
    }
    if (state.mainThreadBusy) {
      return { status: "running", errorText };
    }
    return { status: "idle", errorText };
  }
  if (loadError || liveMainStatus === "unknown") {
    return { status: "unknown", errorText };
  }
  return { status: "unknown", errorText };
}

function formatUpdatedTime(iso?: string | null): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function mergeStateHandoffReceipts(
  next: SideChatState,
  prev: Record<string, HandoffReceiptView>,
): Record<string, HandoffReceiptView> {
  if (!next.handoffReceipts) return prev;
  const activeIds = new Set(next.messages.filter((m) => m.role === "user").map((m) => m.itemId));
  const merged: Record<string, HandoffReceiptView> = {};
  for (const [id, receipt] of Object.entries(prev)) {
    if (activeIds.has(id)) merged[id] = receipt;
  }
  for (const [id, item] of Object.entries(next.handoffReceipts)) {
    if (!activeIds.has(id)) continue;
    merged[id] = classifyHandoffReceiptFromState(item, next.mainThreadId);
  }
  return merged;
}

export function SideChatPanel({
  active,
  nodeId,
  node,
  parentBot,
  projectName,
  liveMainBusy,
  liveMainWaitingApproval,
  liveMainStatus,
  liveMainError,
  liveMainSignal,
}: SideChatPanelProps) {
  const botProjectId = parentBot?.projectId ?? null;
  const botBindingEpoch = readBindingEpoch(parentBot);
  const scopeKey = buildSideChatDraftKey({
    nodeId,
    projectId: botProjectId,
    botId: parentBot?.botId,
    bindingEpoch: botBindingEpoch,
  });

  const [state, setState] = useState<SideChatState | null>(null);
  const [draft, setDraftState] = useState<string>(() => getSideChatDraft(scopeKey));
  const [loading, setLoading] = useState(false);
  const [sending, setSending] = useState(false);
  const [handoffingId, setHandoffingId] = useState<string | null>(null);
  const [handoffReceipts, setHandoffReceipts] = useState<Record<string, HandoffReceiptView>>({});
  const [error, setError] = useState("");
  const [failedAction, setFailedAction] = useState<"load" | "send" | null>(null);

  const scrollRef = useRef<HTMLDivElement>(null);
  const activeRef = useRef(active);
  activeRef.current = active;
  const activeScopeRef = useRef(scopeKey);
  activeScopeRef.current = scopeKey;
  const nodeOnlineRef = useRef(node?.status === "online");
  nodeOnlineRef.current = node?.status === "online";

  // Strictly separated read vs write sequence numbers + single in-flight read guard.
  const readSeqRef = useRef(0);
  const writeSeqRef = useRef(0);
  const readInFlightRef = useRef(false);
  const pendingReadRef = useRef(false);
  const readAbortRef = useRef<AbortController | null>(null);

  const setDraft = useCallback(
    (val: string) => {
      setSideChatDraft(scopeKey, val);
      setDraftState(val);
    },
    [scopeKey],
  );

  // Immediately clear stale state, abort in-flight read, and load scope-isolated draft on scope switch.
  useEffect(() => {
    readAbortRef.current?.abort();
    readAbortRef.current = null;
    readInFlightRef.current = false;
    pendingReadRef.current = false;
    readSeqRef.current += 1;
    writeSeqRef.current += 1;
    setState(null);
    setDraftState(getSideChatDraft(scopeKey));
    setError("");
    setFailedAction(null);
    setHandoffingId(null);
    setHandoffReceipts({});
    setSending(false);
    setLoading(false);
  }, [scopeKey]);

  // Abort any in-flight read on unmount.
  useEffect(() => {
    return () => {
      readAbortRef.current?.abort();
      readAbortRef.current = null;
      readInFlightRef.current = false;
      pendingReadRef.current = false;
    };
  }, []);

  const loadState = useCallback(
    async (opts?: { showSpinner?: boolean }) => {
      if (!nodeId || !parentBot?.botId || node?.status !== "online") return;
      if (readInFlightRef.current) {
        pendingReadRef.current = true;
        return;
      }
      const capturedScope = scopeKey;
      const capturedBotId = parentBot.botId;
      const capturedProjectId = botProjectId;
      const capturedEpoch = botBindingEpoch;
      const controller = new AbortController();
      readAbortRef.current = controller;
      readInFlightRef.current = true;
      const readSeq = ++readSeqRef.current;
      const writeSeqAtStart = writeSeqRef.current;
      if (opts?.showSpinner) setLoading(true);
      try {
        const next = await getBotSideChatState(nodeId, capturedBotId, controller.signal);
        if (
          activeScopeRef.current !== capturedScope ||
          readSeqRef.current !== readSeq ||
          writeSeqRef.current !== writeSeqAtStart
        ) {
          return;
        }
        if (next.botId !== capturedBotId) return;
        if (
          next.projectId !== undefined &&
          capturedProjectId !== null &&
          next.projectId !== capturedProjectId
        ) {
          return;
        }
        if (next.bindingEpoch && capturedEpoch && next.bindingEpoch !== capturedEpoch) {
          return;
        }
        setState(next);
        setHandoffReceipts((prev) => mergeStateHandoffReceipts(next, prev));
        setError("");
        setFailedAction((prev) => (prev === "load" ? null : prev));
      } catch (cause) {
        if (controller.signal.aborted || isAbortError(cause)) return;
        if (
          activeScopeRef.current !== capturedScope ||
          readSeqRef.current !== readSeq ||
          writeSeqRef.current !== writeSeqAtStart
        ) {
          return;
        }
        setError(errorLabel(cause));
        setFailedAction("load");
      } finally {
        if (readAbortRef.current === controller) {
          readAbortRef.current = null;
          readInFlightRef.current = false;
          if (activeScopeRef.current === capturedScope) {
            setLoading(false);
          }
          if (
            pendingReadRef.current &&
            activeRef.current &&
            nodeOnlineRef.current &&
            activeScopeRef.current === capturedScope
          ) {
            pendingReadRef.current = false;
            void loadState();
          } else {
            pendingReadRef.current = false;
          }
        }
      }
    },
    [nodeId, parentBot?.botId, node?.status, scopeKey, botProjectId, botBindingEpoch],
  );

  // Event-driven refresh: initial load, reconnect recovery, and main-thread / bot state transitions.
  const mainRefreshSignal = [
    liveMainSignal ?? "",
    liveMainStatus ?? "",
    liveMainError ?? "",
    parentBot?.status ?? "",
    parentBot?.activeThreadId ?? "",
    parentBot?.updatedAt ?? "",
  ].join("|");

  const hasLoadedScopeRef = useRef<string>("");
  useEffect(() => {
    if (!active || !nodeId || !parentBot?.botId || node?.status !== "online") return;
    const isInitialForScope = hasLoadedScopeRef.current !== scopeKey;
    hasLoadedScopeRef.current = scopeKey;
    void loadState({ showSpinner: isInitialForScope });
  }, [active, nodeId, parentBot?.botId, node?.status, scopeKey, mainRefreshSignal, loadState]);

  // Serial single-in-flight scheduler ONLY while side-chat itself is running (no blind setInterval!).
  useEffect(() => {
    if (!active || !nodeId || !parentBot?.botId || node?.status !== "online" || !state?.running) return;
    let cancelled = false;
    let timerId: number | undefined;
    const capturedScope = scopeKey;
    const scheduleNext = () => {
      if (cancelled) return;
      timerId = window.setTimeout(async () => {
        if (cancelled || activeScopeRef.current !== capturedScope) return;
        await loadState();
        if (!cancelled && activeScopeRef.current === capturedScope) {
          scheduleNext();
        }
      }, RUNNING_POLL_DELAY_MS);
    };
    scheduleNext();
    return () => {
      cancelled = true;
      if (timerId !== undefined) window.clearTimeout(timerId);
    };
  }, [active, nodeId, parentBot?.botId, node?.status, state?.running, scopeKey, loadState]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [state?.messages.length]);

  async function handleSend() {
    const text = draft.trim();
    if (!text || !nodeId || !parentBot?.botId || sending || node?.status !== "online") return;
    const capturedScope = scopeKey;
    const capturedBotId = parentBot.botId;
    const writeSeq = ++writeSeqRef.current;
    // Cancel any older in-flight read so it cannot compete with or confuse the write result.
    readAbortRef.current?.abort();
    readAbortRef.current = null;
    readInFlightRef.current = false;
    pendingReadRef.current = false;
    setSending(true);
    setError("");
    setFailedAction(null);
    try {
      const requestId =
        typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
          ? crypto.randomUUID()
          : `${Date.now()}-0000-4000-8000-000000000000`;
      const expectedBindingEpoch = state?.bindingEpoch ?? botBindingEpoch;
      const res = await sendBotSideChatMessage(nodeId, capturedBotId, {
        requestId,
        text,
        ...(expectedBindingEpoch !== undefined ? { expectedBindingEpoch } : {}),
      });
      // Write seq is NEVER incremented by background reads, so successful sends ALWAYS apply & clear input.
      if (activeScopeRef.current !== capturedScope || writeSeqRef.current !== writeSeq) {
        if (res.state.botId === capturedBotId) {
          clearSideChatDraft(capturedScope);
        }
        return;
      }
      readSeqRef.current += 1;
      setState(res.state);
      setHandoffReceipts((prev) => mergeStateHandoffReceipts(res.state, prev));
      clearSideChatDraft(capturedScope);
      setDraftState("");
    } catch (cause) {
      if (activeScopeRef.current !== capturedScope || writeSeqRef.current !== writeSeq) return;
      setError(errorLabel(cause));
      setFailedAction("send");
    } finally {
      if (activeScopeRef.current === capturedScope && writeSeqRef.current === writeSeq) {
        setSending(false);
      }
    }
  }

  async function handleStop() {
    if (!nodeId || !parentBot?.botId || node?.status !== "online") return;
    const capturedScope = scopeKey;
    const writeSeq = ++writeSeqRef.current;
    try {
      const expectedBindingEpoch = state?.bindingEpoch ?? botBindingEpoch;
      const next = await stopBotSideChat(
        nodeId,
        parentBot.botId,
        expectedBindingEpoch !== undefined ? { expectedBindingEpoch } : undefined,
      );
      if (activeScopeRef.current !== capturedScope || writeSeqRef.current !== writeSeq) return;
      readSeqRef.current += 1;
      setState(next);
      setHandoffReceipts((prev) => mergeStateHandoffReceipts(next, prev));
      toast("已停止侧边对话本轮（主线未受影响）");
    } catch (cause) {
      if (activeScopeRef.current === capturedScope && writeSeqRef.current === writeSeq) {
        setError(errorLabel(cause));
      }
    }
  }

  async function handleReset() {
    if (!nodeId || !parentBot?.botId || node?.status !== "online") return;
    const capturedScope = scopeKey;
    const writeSeq = ++writeSeqRef.current;
    readAbortRef.current?.abort();
    readAbortRef.current = null;
    readInFlightRef.current = false;
    pendingReadRef.current = false;
    try {
      const expectedBindingEpoch = state?.bindingEpoch ?? botBindingEpoch;
      const next = await resetBotSideChat(
        nodeId,
        parentBot.botId,
        expectedBindingEpoch !== undefined ? { expectedBindingEpoch } : undefined,
      );
      if (activeScopeRef.current !== capturedScope || writeSeqRef.current !== writeSeq) {
        clearSideChatDraft(capturedScope);
        return;
      }
      readSeqRef.current += 1;
      setState(next);
      clearSideChatDraft(capturedScope);
      setDraftState("");
      setHandoffReceipts({});
      setError("");
      setFailedAction(null);
      toast.success("已清空侧边对话并新起会话（主线上下文未变）");
    } catch (cause) {
      if (activeScopeRef.current === capturedScope && writeSeqRef.current === writeSeq) {
        setError(errorLabel(cause));
      }
    }
  }

  async function handleHandoffChange(msg: SideChatMessage) {
    if (!nodeId || !parentBot?.botId || handoffingId || node?.status !== "online") return;
    if (!state || state.botId !== parentBot.botId) return;
    const capturedScope = scopeKey;
    setHandoffingId(msg.itemId);
    setError("");
    try {
      const expectedBindingEpoch = state?.bindingEpoch ?? botBindingEpoch;
      const res = await handoffSideChatChangeToMain(nodeId, parentBot.botId, {
        originalText: msg.text,
        sourceMessageId: msg.itemId,
        ...(expectedBindingEpoch !== undefined ? { expectedBindingEpoch } : {}),
      });
      if (activeScopeRef.current !== capturedScope) return;
      const receipt = classifyHandoffReceipt(res);
      setHandoffReceipts((prev) => ({ ...prev, [msg.itemId]: receipt }));
      if (receipt.kind === "undelivered") {
        setError(receipt.detail);
        toast.error(receipt.detail);
      } else if (receipt.kind === "already_executed") {
        toast.warning(receipt.detail);
      } else {
        toast.success(receipt.detail);
      }
    } catch (cause) {
      if (activeScopeRef.current !== capturedScope) return;
      const msgText = errorLabel(cause);
      const failedReceipt: HandoffReceiptView = {
        kind: "undelivered",
        ok: false,
        retryable: true,
        label: "未送到，可重试",
        detail: `改口未能送到主助手：${msgText}`,
      };
      setHandoffReceipts((prev) => ({ ...prev, [msg.itemId]: failedReceipt }));
      setError(failedReceipt.detail);
      toast.error(failedReceipt.detail);
    } finally {
      if (activeScopeRef.current === capturedScope) setHandoffingId(null);
    }
  }

  if (!nodeId || !parentBot) {
    return (
      <div data-testid="sidechat-panel" className="flex min-h-0 flex-1 flex-col p-4">
        <EmptyState
          icon={<MessageSquarePlus className="size-7 opacity-60" />}
          title="未选中助手会话"
          hint="打开任意项目助手或总控助理后，可点击输入框右侧的「侧边对话」按钮，在不打断主线的情况下并行问答或顺手派活。"
        />
      </div>
    );
  }

  const snapshotProjectName = parentBot.projectId
    ? node?.snapshot?.projects.find((p) => p.projectId === parentBot.projectId)?.name
    : undefined;
  const effectiveProjectName =
    projectName?.trim() ||
    state?.projectName?.trim() ||
    snapshotProjectName?.trim() ||
    (parentBot.projectId ? parentBot.projectId : "全局 / 总控");

  const { status: effectiveMainStatus, errorText: effectiveMainError } = resolveEffectiveMainStatus({
    node,
    parentBot,
    state,
    liveMainStatus,
    liveMainBusy,
    liveMainWaitingApproval,
    liveMainError,
    loadError: error,
  });
  const mainStatusBadge = MAIN_STATUS_BADGES[effectiveMainStatus];
  const updatedTimeLabel = formatUpdatedTime(state?.updatedAt);
  const online = node?.status === "online";

  return (
    <div data-testid="sidechat-panel" className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="shrink-0 space-y-1.5 border-b border-border/70 bg-secondary/20 px-3 py-2 text-[11.5px]">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <span
              data-testid="sidechat-target-project"
              title={`目标项目：${effectiveProjectName}`}
              className="inline-flex max-w-[56%] shrink items-center gap-1 rounded-md border border-border/80 bg-background/90 px-1.5 py-0.5 text-[10.5px] font-medium text-foreground"
            >
              <FolderKanban size={11} className="shrink-0 text-muted-foreground" />
              <span className="truncate">{effectiveProjectName}</span>
            </span>
            <span className="shrink-0 text-muted-foreground/70" aria-hidden="true">·</span>
            <span
              data-testid="sidechat-target-bot"
              className="min-w-0 flex-1 truncate font-medium text-foreground"
              title={`所属主助手：${parentBot.name}`}
            >
              {parentBot.name}
            </span>
          </div>
          <Btn
            size="xs"
            variant="ghost"
            data-testid="sidechat-reset-btn"
            aria-label="清空新起侧边对话"
            title="清空当前侧边对话并新起（不动主线）"
            disabled={loading || sending || !online}
            onClick={() => void handleReset()}
            className="h-6 shrink-0 gap-1 px-1.5 text-[11px]"
          >
            <RotateCcw size={11} />
            <span>清空</span>
          </Btn>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span
              data-testid="sidechat-main-status"
              data-status={effectiveMainStatus}
              className={cn(
                "inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md border px-1.5 py-0.5 text-[10.5px]",
                mainStatusBadge.cls,
              )}
            >
              {mainStatusBadge.label}
            </span>
            {updatedTimeLabel && (
              <span className="text-[10px] text-muted-foreground" title={`最近更新：${state?.updatedAt}`}>
                更新 {updatedTimeLabel}
              </span>
            )}
          </div>
          {(effectiveMainStatus === "unknown" || failedAction === "load") && online && (
            <button
              type="button"
              data-testid="sidechat-refresh-btn"
              onClick={() => void loadState({ showSpinner: !state })}
              className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border/80 bg-background px-1.5 py-0.5 text-[10.5px] font-medium text-foreground transition-colors hover:bg-accent"
            >
              <RefreshCw size={10} className={cn(loading && "animate-spin")} />
              <span>刷新状态</span>
            </button>
          )}
        </div>
      </div>

      <div ref={scrollRef} data-testid="sidechat-messages" className="min-h-0 flex-1 space-y-2.5 overflow-y-auto p-3 text-xs">
        {effectiveMainStatus === "offline" && (
          <AlertBanner data-testid="sidechat-offline-banner" variant="error" compact>
            当前机器节点已离线，恢复连接后会自动补查最新状态。
          </AlertBanner>
        )}

        {effectiveMainStatus === "error" && (
          <AlertBanner data-testid="sidechat-main-error" variant="error" compact>
            <span className="font-medium">主窗异常：</span>
            {effectiveMainError || "主助手最近执行报错，请回左侧主窗核查详情。"}
          </AlertBanner>
        )}

        {error && (
          <AlertBanner
            data-testid="sidechat-error-banner"
            variant="error"
            compact
            action={
              failedAction === "send" && draft.trim() ? (
                <Btn
                  size="xs"
                  variant="outline"
                  data-testid="sidechat-retry-send-btn"
                  disabled={sending || !online}
                  onClick={() => void handleSend()}
                  className="shrink-0 border-destructive/50 text-destructive hover:bg-destructive/10"
                >
                  重试发送
                </Btn>
              ) : failedAction === "load" && online ? (
                <Btn
                  size="xs"
                  variant="outline"
                  data-testid="sidechat-retry-load-btn"
                  disabled={loading}
                  onClick={() => void loadState({ showSpinner: !state })}
                  className="shrink-0 border-destructive/50 text-destructive hover:bg-destructive/10"
                >
                  重试加载
                </Btn>
              ) : undefined
            }
          >
            {error}
          </AlertBanner>
        )}
        {state?.error && <AlertBanner variant="error" compact>{state.error}</AlertBanner>}

        {loading && !state ? (
          <div className="flex items-center justify-center gap-2 py-8 text-muted-foreground">
            <Loader2 className="size-4 animate-spin" />
            <span>正在加载侧边对话…</span>
          </div>
        ) : !state?.messages.length ? (
          <EmptyState
            icon={<MessageSquarePlus className="size-6 opacity-55" />}
            title="双窗口并行侧边对话"
            hint="主窗忙或闲都可随时发问：纯问答绝不打断主窗；顺手派新活自动归主助手交差；中途改口可一键将原话交给主线在下个安全点接手。"
          />
        ) : (
          state.messages.map((msg) => {
            const receipt = handoffReceipts[msg.itemId];
            return (
              <div
                key={msg.itemId}
                data-testid={`sidechat-msg-${msg.role}`}
                className={cn(
                  "space-y-1.5 rounded-xl px-3 py-2 text-[12px] leading-relaxed",
                  msg.role === "user"
                    ? "ml-4 bg-primary/12 text-foreground ring-1 ring-primary/25 dark:bg-primary/18 dark:ring-primary/35"
                    : msg.role === "system"
                      ? "border border-destructive/45 bg-destructive/10 text-destructive"
                      : "mr-3 bg-secondary/55 text-foreground ring-1 ring-border/75 dark:bg-secondary/45",
                )}
              >
                <div className="whitespace-pre-wrap break-words">{msg.text}</div>
                {msg.role === "user" && (
                  <div className="flex flex-wrap items-center justify-between gap-1.5 pt-0.5">
                    {receipt ? (
                      <div
                        data-testid={`sidechat-handoff-status-${msg.itemId}`}
                        data-handoff-status={receipt.kind}
                        className="flex min-w-0 flex-wrap items-center gap-1.5"
                      >
                        <Tag className={cn("shrink-0 text-[10px] font-medium", HANDOFF_BADGE_CLASSES[receipt.kind])}>
                          {receipt.label}
                        </Tag>
                        {!receipt.ok && (
                          <span className="break-words text-[10.5px] text-destructive dark:text-destructive">
                            {receipt.detail}
                          </span>
                        )}
                      </div>
                    ) : (
                      <span />
                    )}
                    {(!receipt || receipt.retryable) && (
                      <button
                        type="button"
                        data-testid={
                          receipt?.retryable
                            ? `sidechat-handoff-retry-${msg.itemId}`
                            : `sidechat-handoff-btn-${msg.itemId}`
                        }
                        disabled={Boolean(handoffingId) || !online}
                        onClick={() => void handleHandoffChange(msg)}
                        className={cn(
                          "inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-0.5 text-[10.5px] font-medium transition-colors disabled:opacity-50",
                          receipt?.retryable
                            ? "border border-destructive/55 bg-destructive/12 text-destructive hover:bg-destructive/20"
                            : "border border-border/70 bg-background/80 text-foreground/85 hover:bg-accent hover:text-foreground",
                        )}
                        title="将这条原话与来源交给主助手在下个安全点接手更新未执行安排"
                      >
                        <CornerUpLeft size={10} />
                        <span>
                          {handoffingId === msg.itemId
                            ? "转交中…"
                            : receipt?.retryable
                              ? "重试转交"
                              : "转主线改口"}
                        </span>
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })
        )}

        {state?.running && (
          <div className="flex items-center gap-1.5 px-1 text-[11px] text-muted-foreground">
            <Loader2 className="size-3 animate-spin" />
            <span>侧边对话思考中（左侧主窗不受打断）…</span>
          </div>
        )}
      </div>

      <div className="shrink-0 border-t border-border/70 bg-background/90 p-2.5">
        <div className="flex items-end gap-1.5">
          <textarea
            data-testid="sidechat-input"
            aria-label="侧边对话输入框"
            rows={2}
            placeholder={
              online
                ? `向「${effectiveProjectName} · ${parentBot.name}」发问、查进度或派活…`
                : "节点离线，恢复连接后可继续发送…"
            }
            value={draft}
            disabled={sending || !online}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void handleSend();
              }
            }}
            className="field min-h-[44px] max-h-[120px] flex-1 resize-none px-2.5 py-1.5 text-xs leading-5"
          />
          {state?.running ? (
            <Btn
              size="sm"
              variant="outline"
              data-testid="sidechat-stop-btn"
              aria-label="停止侧边对话"
              title="仅停止侧边本轮（不动主线）"
              disabled={!online}
              onClick={() => void handleStop()}
              className="size-9 shrink-0 justify-center px-0"
            >
              <Square size={13} />
            </Btn>
          ) : (
            <Btn
              size="sm"
              variant="solid"
              data-testid="sidechat-send-btn"
              aria-label="发送侧边对话"
              title="发送（Enter）"
              loading={sending}
              disabled={!draft.trim() || sending || !online}
              onClick={() => void handleSend()}
              className="size-9 shrink-0 justify-center px-0"
            >
              <Send size={13} />
            </Btn>
          )}
        </div>
      </div>
    </div>
  );
}
