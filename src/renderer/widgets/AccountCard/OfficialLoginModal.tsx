import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import {
  AlertTriangle,
  ArrowLeftRight,
  CheckCircle2,
  ClipboardPaste,
  ExternalLink,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Terminal,
} from "lucide-react";
import { toast } from "sonner";
import type { OfficialEntryId } from "../../../shared/contracts/officialAccounts";
import type {
  OfficialTerminalLoginCallbackResponse,
  OfficialTerminalLoginSessionView,
  OfficialTerminalLoginStartRequest,
} from "../../../shared/contracts/officialTerminalLogin";
import * as api from "../../store/workbenchStore";
import { AlertBanner, Btn, Modal, Tag, cn, isMacDesktop, isWindowsDesktop } from "../../ui";

export interface OfficialLoginModalProps {
  open: boolean;
  nodeId: string;
  entryId: OfficialEntryId;
  profile?: string;
  provider?: string;
  onClose: () => void;
  onCompleted: () => void;
}

type RelayMode = "idle" | "starting" | "auto" | "port_occupied" | "fallback";

type TerminalCallbackAck = Partial<OfficialTerminalLoginCallbackResponse> & {
  callbackDelivered?: boolean;
  completed?: boolean;
};

type OfficialTerminalLoginStartWithMethod = OfficialTerminalLoginStartRequest & {
  method?: string;
};

const POLL_INTERVAL_MS = 1000;
const SAFE_PROVIDER_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

const PROVIDER_PRESETS: Record<OfficialEntryId, readonly { id: string; label: string }[]> = {
  opencode: [
    { id: "google-ai-plan", label: "Google AI Plan" },
    { id: "anthropic", label: "Anthropic" },
    { id: "openrouter", label: "OpenRouter" },
  ],
  omp: [
    { id: "google-ai-ultra", label: "Google AI Ultra" },
    { id: "openai-codex", label: "OpenAI Codex" },
    { id: "anthropic", label: "Anthropic" },
  ],
};

function defaultProviderFor(entryId: OfficialEntryId): string {
  return entryId === "omp" ? "google-ai-ultra" : "google-ai-plan";
}

function normalizeSafeProvider(raw?: string): string | undefined {
  const trimmed = raw?.trim().toLowerCase();
  if (!trimmed) return undefined;
  return SAFE_PROVIDER_RE.test(trimmed) ? trimmed : undefined;
}

function safeOfficialOAuthUrl(raw?: string): string | undefined {
  if (!raw) return undefined;
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== "https:" || url.username || url.password) return undefined;
    const host = url.hostname.toLowerCase();
    if (!host || host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "0.0.0.0") {
      return undefined;
    }
    return url.toString();
  } catch {
    return undefined;
  }
}

function isTerminalStatus(status?: OfficialTerminalLoginSessionView["status"]): boolean {
  return status === "completed" || status === "failed" || status === "cancelled" || status === "expired";
}

function isAckTrulyCompleted(ack?: TerminalCallbackAck | null): boolean {
  if (!ack) return false;
  if (ack.completed === true) return true;
  if (ack.session?.status === "completed") return true;
  return false;
}

function resolveOperatorLabel(nodes: ReturnType<typeof api.useWorkbench.getState>["nodes"]): string {
  const local = Object.values(nodes).find((n) => n.config.isLocal);
  if (local?.config.label) return local.config.label;
  if (isMacDesktop()) return "Mac（本机）";
  if (isWindowsDesktop()) return "Windows（本机）";
  return "当前操作端";
}

/**
 * Bidirectional cross-machine terminal OAuth login modal (Mac <-> Windows symmetric).
 * - Requires explicit provider before launching remote CLI to avoid interactive menu hangs (B5).
 * - Uses monotonic attemptSeqRef + mountedRef to prevent stale async cross-talk and orphan sessions (R2).
 * - Never auto-opens browser when the local callback port is occupied by another process (B7).
 * - Distinguishes callback delivery from CLI exit-0 completion (B8).
 * - Never logs callback URL, code, state, or relayToken.
 */
export function OfficialLoginModal({
  open,
  nodeId,
  entryId,
  profile,
  provider,
  onClose,
  onCompleted,
}: OfficialLoginModalProps) {
  const nodes = api.useWorkbench((s) => s.nodes);
  const targetNode = nodes[nodeId];
  const targetLabel = targetNode?.config.label || nodeId;
  const operatorLabel = resolveOperatorLabel(nodes);

  const explicitProvider = normalizeSafeProvider(provider);
  const [selectedProvider, setSelectedProvider] = useState<string>(
    () => explicitProvider ?? defaultProviderFor(entryId),
  );
  const [selectedMethod, setSelectedMethod] = useState<string>("");
  const [activeLaunch, setActiveLaunch] = useState<{ provider: string; method?: string } | null>(() =>
    explicitProvider ? { provider: explicitProvider } : null,
  );

  const [session, setSession] = useState<OfficialTerminalLoginSessionView | null>(null);
  const [relayMode, setRelayMode] = useState<RelayMode>("idle");
  const [relayReason, setRelayReason] = useState<string>("");
  const [occupiedPort, setOccupiedPort] = useState<number | null>(null);
  const [callbackDelivered, setCallbackDelivered] = useState(false);
  const [callbackInput, setCallbackInput] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [errorText, setErrorText] = useState("");
  const [browserOpened, setBrowserOpened] = useState(false);

  const mountedRef = useRef(true);
  const attemptSeqRef = useRef(0);
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const relayTokenRef = useRef("");
  const relayIdRef = useRef<string | null>(null);
  const callbackInputRef = useRef<HTMLInputElement | null>(null);
  const sessionIdRef = useRef<string | null>(null);
  const sessionStatusRef = useRef<OfficialTerminalLoginSessionView["status"] | undefined>(undefined);
  const relayAttemptedRef = useRef(false);
  const completedNotifiedRef = useRef(false);
  const onCompletedRef = useRef(onCompleted);
  onCompletedRef.current = onCompleted;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      attemptSeqRef.current += 1;
      if (pollTimerRef.current !== null) {
        clearTimeout(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
  }, []);

  const isCurrentAttempt = useCallback((seq: number) => mountedRef.current && seq === attemptSeqRef.current, []);

  const clearPollTimer = useCallback(() => {
    if (pollTimerRef.current !== null) {
      clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  const cancelRelayById = useCallback(async (rid: string | null | undefined) => {
    if (!rid) return;
    const desktop = typeof window !== "undefined" ? window.synDesktop : undefined;
    if (!desktop?.oauthRelayCancel) return;
    try {
      await desktop.oauthRelayCancel(rid);
    } catch {
      console.warn("[OfficialLoginModal] 本地回环监听已关闭或无需取消");
    }
  }, []);

  const stopLocalRelay = useCallback(async () => {
    const rid = relayIdRef.current;
    relayIdRef.current = null;
    await cancelRelayById(rid);
  }, [cancelRelayById]);

  const cancelRemoteSessionById = useCallback(
    async (sid: string | null | undefined) => {
      if (!sid) return;
      try {
        await api.governanceClient(nodeId).cancelOfficialTerminalLogin(sid);
      } catch {
        console.warn("[OfficialLoginModal] 取消远端终端登录会话失败或已结束");
      }
    },
    [nodeId],
  );

  const openAuthInBrowser = useCallback((rawUrl: string) => {
    const safe = safeOfficialOAuthUrl(rawUrl);
    if (!safe) {
      setErrorText("目标机返回的授权地址格式无效，仅允许安全的 HTTPS 授权页面。");
      return;
    }
    const desktop = typeof window !== "undefined" ? window.synDesktop : undefined;
    if (desktop?.openExternal) {
      void desktop.openExternal(safe).then(
        () => {
          if (mountedRef.current) setBrowserOpened(true);
        },
        (err) => {
          if (mountedRef.current) setErrorText(`打开浏览器失败：${api.errorLabel(err)}`);
        },
      );
      return;
    }
    if (typeof window !== "undefined" && typeof window.open === "function") {
      window.open(safe, "_blank", "noopener,noreferrer");
      if (mountedRef.current) setBrowserOpened(true);
    }
  }, []);

  const handleTerminalCompletion = useCallback(
    async (seq: number) => {
      if (!isCurrentAttempt(seq) || completedNotifiedRef.current) return;
      completedNotifiedRef.current = true;
      clearPollTimer();
      setCallbackDelivered(false);
      setCallbackInput("");
      if (callbackInputRef.current) callbackInputRef.current.value = "";
      relayTokenRef.current = "";
      await stopLocalRelay();
      toast.success(`${entryId === "omp" ? "OMP" : "OpenCode"} 跨机终端登录已完成`);
      onCompletedRef.current();
    },
    [clearPollTimer, entryId, isCurrentAttempt, stopLocalRelay],
  );

  const startAutoRelayIfReady = useCallback(
    async (view: OfficialTerminalLoginSessionView, seq: number) => {
      if (!isCurrentAttempt(seq) || relayAttemptedRef.current) return;
      if (!view.authUrl) return;
      relayAttemptedRef.current = true;

      const desktop = typeof window !== "undefined" ? window.synDesktop : undefined;
      const expected = view.expectedCallback;
      const token = relayTokenRef.current;
      const nodeCfg = api.useWorkbench.getState().nodes[nodeId]?.config;

      if (!expected) {
        setRelayMode("fallback");
        setOccupiedPort(null);
        setRelayReason("未检测到本地回环回调端口，请完成授权后按提示操作或粘贴回调网址。");
        openAuthInBrowser(view.authUrl);
        return;
      }

      const activeOrigin = api.getNodeActiveOrigin(nodeId) ?? nodeCfg?.baseUrl;
      if (!desktop?.oauthRelayStart || !token || !activeOrigin) {
        setRelayMode("fallback");
        setOccupiedPort(null);
        setRelayReason("当前环境未启用本地自动接回，请在浏览器授权后粘贴回调网址。");
        openAuthInBrowser(view.authUrl);
        return;
      }

      setRelayMode("starting");
      setOccupiedPort(null);
      setRelayReason("");
      try {
        const started = await desktop.oauthRelayStart({
          kind: "terminal",
          provider: entryId,
          listenPort: expected.port,
          callbackPath: expected.path,
          hostLabel: expected.host,
          machineId: view.machineId,
          nodeBaseUrl: activeOrigin,
          completePath: `/api/gateway/official-login/${view.sessionId}/callback`,
          ...(nodeCfg.token ? { authToken: nodeCfg.token } : {}),
          ...(expected.expectedState ? { expectedState: expected.expectedState } : {}),
          relayToken: token,
        });
        if (!isCurrentAttempt(seq)) {
          // Stale or unmounted attempt: discard immediately, NEVER open browser, reclaim local relay.
          await cancelRelayById(started.relayId);
          return;
        }
        // B7: When target local callback port is occupied, NEVER auto-open browser.
        if (started.fallbackPasteOnly || !started.relayId) {
          setRelayMode("port_occupied");
          setOccupiedPort(expected.port);
          setRelayReason(started.reason || `本机端口 ${expected.port} 已被其他程序占用。`);
          return;
        }
        relayIdRef.current = started.relayId;
        setRelayMode("auto");
        setOccupiedPort(null);
        setRelayReason("");
        openAuthInBrowser(view.authUrl);

        if (desktop.oauthRelayWait) {
          void desktop.oauthRelayWait(started.relayId).then(
            async (res) => {
              if (!isCurrentAttempt(seq)) return;
              if (res.ok) {
                const body =
                  res.body && typeof res.body === "object" ? (res.body as TerminalCallbackAck) : undefined;
                if (body?.session) {
                  setSession(body.session);
                  sessionStatusRef.current = body.session.status;
                }
                // B8: Only mark completed when CLI truly exited 0 / backend confirms completed.
                if (isAckTrulyCompleted(body)) {
                  setSession((prev) => (prev ? { ...prev, status: "completed", consumed: true } : prev));
                  sessionStatusRef.current = "completed";
                  await handleTerminalCompletion(seq);
                } else {
                  setCallbackDelivered(true);
                  await stopLocalRelay();
                }
              } else if (res.status !== 499) {
                setRelayMode("fallback");
                setRelayReason(res.error || "自动接回未成功，请直接粘贴浏览器回调网址完成登录。");
              }
            },
            (err) => {
              if (!isCurrentAttempt(seq)) return;
              setRelayMode("fallback");
              setRelayReason(`自动接回中断（${api.errorLabel(err)}），请使用下方粘贴回调网址完成登录。`);
            },
          );
        }
      } catch (err) {
        if (!isCurrentAttempt(seq)) return;
        setRelayMode("port_occupied");
        setOccupiedPort(expected.port);
        setRelayReason(`未能绑定本机回调端口 ${expected.port}（${api.errorLabel(err)}）。`);
      }
    },
    [cancelRelayById, entryId, handleTerminalCompletion, isCurrentAttempt, nodeId, openAuthInBrowser, stopLocalRelay],
  );

  const schedulePoll = useCallback(
    (sid: string, seq: number) => {
      clearPollTimer();
      if (!isCurrentAttempt(seq)) return;
      pollTimerRef.current = setTimeout(() => {
        void (async () => {
          if (!isCurrentAttempt(seq)) return;
          try {
            const next = await api.governanceClient(nodeId).getOfficialTerminalLogin(sid);
            if (!isCurrentAttempt(seq)) return;
            setSession(next);
            sessionStatusRef.current = next.status;
            if (next.status === "callback_forwarded") {
              setCallbackDelivered(true);
            }
            if (next.authUrl && !relayAttemptedRef.current && next.status !== "callback_forwarded") {
              void startAutoRelayIfReady(next, seq);
            }
            if (next.status === "completed") {
              await handleTerminalCompletion(seq);
              return;
            }
            if (isTerminalStatus(next.status)) {
              setCallbackDelivered(false);
              await stopLocalRelay();
              relayTokenRef.current = "";
              if (next.error) setErrorText(next.error);
              else if (next.message) setErrorText(next.message);
              return;
            }
            schedulePoll(sid, seq);
          } catch (err) {
            if (!isCurrentAttempt(seq)) return;
            setErrorText(`获取登录状态失败：${api.errorLabel(err)}`);
            schedulePoll(sid, seq);
          }
        })();
      }, POLL_INTERVAL_MS);
    },
    [clearPollTimer, handleTerminalCompletion, isCurrentAttempt, nodeId, startAutoRelayIfReady, stopLocalRelay],
  );

  useEffect(() => {
    if (!open || !activeLaunch) return;
    const seq = ++attemptSeqRef.current;
    clearPollTimer();
    relayAttemptedRef.current = false;
    completedNotifiedRef.current = false;
    relayTokenRef.current = "";
    relayIdRef.current = null;
    sessionIdRef.current = null;
    sessionStatusRef.current = undefined;
    setSession(null);
    setRelayMode("idle");
    setRelayReason("");
    setOccupiedPort(null);
    setCallbackDelivered(false);
    setCallbackInput("");
    setSubmitting(false);
    setErrorText("");
    setBrowserOpened(false);

    const startPayload = {
      entryId,
      ...(profile ? { profile } : {}),
      provider: activeLaunch.provider,
      ...(activeLaunch.method ? { method: activeLaunch.method } : {}),
    } as OfficialTerminalLoginStartWithMethod;

    void (async () => {
      try {
        const started = await api
          .governanceClient(nodeId)
          .startOfficialTerminalLogin(startPayload as OfficialTerminalLoginStartRequest);
        if (!isCurrentAttempt(seq)) {
          // Stale or unmounted start response: discard and immediately cancel orphan backend session.
          await cancelRemoteSessionById(started.session.sessionId);
          return;
        }
        relayTokenRef.current = started.relayToken;
        sessionIdRef.current = started.session.sessionId;
        sessionStatusRef.current = started.session.status;
        setSession(started.session);
        if (started.session.authUrl) {
          void startAutoRelayIfReady(started.session, seq);
        }
        if (started.session.status === "completed") {
          await handleTerminalCompletion(seq);
          return;
        }
        if (!isTerminalStatus(started.session.status)) {
          schedulePoll(started.session.sessionId, seq);
        }
      } catch (err) {
        if (!isCurrentAttempt(seq)) return;
        setErrorText(`无法在目标机启动官方登录：${api.errorLabel(err)}`);
      }
    })();

    return () => {
      attemptSeqRef.current += 1;
      clearPollTimer();
      const sid = sessionIdRef.current;
      const status = sessionStatusRef.current;
      sessionIdRef.current = null;
      sessionStatusRef.current = undefined;
      relayTokenRef.current = "";
      void stopLocalRelay();
      if (sid && !isTerminalStatus(status)) {
        void cancelRemoteSessionById(sid);
      }
    };
  }, [
    activeLaunch,
    cancelRemoteSessionById,
    clearPollTimer,
    entryId,
    handleTerminalCompletion,
    isCurrentAttempt,
    nodeId,
    open,
    profile,
    schedulePoll,
    startAutoRelayIfReady,
    stopLocalRelay,
  ]);

  function handleCloseModal() {
    attemptSeqRef.current += 1;
    clearPollTimer();
    const sid = sessionIdRef.current;
    const status = sessionStatusRef.current;
    sessionIdRef.current = null;
    sessionStatusRef.current = undefined;
    relayTokenRef.current = "";
    void stopLocalRelay();
    if (sid && !isTerminalStatus(status)) {
      void cancelRemoteSessionById(sid);
    }
    onClose();
  }

  function handleConfirmProvider(e: FormEvent) {
    e.preventDefault();
    const clean = normalizeSafeProvider(selectedProvider);
    if (!clean) {
      setErrorText("供应商名称格式无效：请使用小写字母或数字开头，可含小写字母、数字、点、下划线和短横线。");
      return;
    }
    const cleanMethod = entryId === "opencode" ? selectedMethod.trim() || undefined : undefined;
    setErrorText("");
    setActiveLaunch({ provider: clean, ...(cleanMethod ? { method: cleanMethod } : {}) });
  }

  function handleRetryAutoRelay() {
    if (!session || isTerminalStatus(session.status)) return;
    const nextSeq = ++attemptSeqRef.current;
    clearPollTimer();
    relayAttemptedRef.current = false;
    setErrorText("");
    void stopLocalRelay().then(() => {
      if (!isCurrentAttempt(nextSeq)) return;
      void startAutoRelayIfReady(session, nextSeq);
      schedulePoll(session.sessionId, nextSeq);
    });
  }

  function handleConfirmManualOpen() {
    if (!session?.authUrl || isTerminalStatus(session.status)) return;
    setRelayMode("fallback");
    openAuthInBrowser(session.authUrl);
  }

  async function handleSubmitCallback(e: FormEvent) {
    e.preventDefault();
    const trimmed = callbackInput.trim();
    if (!trimmed || !session || submitting) return;
    const seq = attemptSeqRef.current;
    const token = relayTokenRef.current;
    if (!token) {
      setErrorText("当前登录会话口令已失效，请关闭弹窗后重新发起登录。");
      return;
    }
    setSubmitting(true);
    setErrorText("");
    try {
      const client = api.governanceClient(nodeId);
      const res = (await client.submitOfficialTerminalLoginCallback(session.sessionId, {
        relayToken: token,
        machineId: session.machineId,
        callbackUrl: trimmed,
      })) as OfficialTerminalLoginCallbackResponse & { callbackDelivered?: boolean; completed?: boolean };
      if (!isCurrentAttempt(seq)) return;
      setCallbackInput("");
      if (callbackInputRef.current) callbackInputRef.current.value = "";
      setSession(res.session);
      sessionStatusRef.current = res.session.status;
      // B8: Never declare success until CLI actually completes (status === "completed" / completed === true).
      if (isAckTrulyCompleted(res)) {
        await handleTerminalCompletion(seq);
      } else if (res.ok || res.callbackDelivered || res.session.status === "callback_forwarded") {
        setCallbackDelivered(true);
        await stopLocalRelay();
      } else {
        setErrorText(res.message || "回调校验未通过，请确认粘贴的是本次完整回调网址。");
      }
    } catch (err) {
      if (isCurrentAttempt(seq)) setErrorText(api.errorLabel(err));
    } finally {
      if (mountedRef.current) setSubmitting(false);
    }
  }

  const entryTitle = entryId === "omp" ? "OMP" : "OpenCode";
  const presets = PROVIDER_PRESETS[entryId];
  const isChoosingProvider = activeLaunch === null;
  const status = session?.status ?? "starting";
  const isDone = status === "completed";
  const isFailed = status === "failed" || status === "expired" || status === "cancelled";
  const waitingCliConfirm = (callbackDelivered || status === "callback_forwarded") && !isDone && !isFailed;
  const isPortOccupied = relayMode === "port_occupied" && !isDone && !isFailed && !waitingCliConfirm;
  const highlightFallback = relayMode === "fallback" && !isDone && !isFailed && !waitingCliConfirm;
  const cleanSelectedProvider = normalizeSafeProvider(selectedProvider);

  return (
    <Modal
      open={open}
      onClose={handleCloseModal}
      title={`${entryTitle} 跨机终端登录${profile ? ` · ${profile}` : ""}`}
      footer={
        <>
          {!isDone && (
            <Btn variant="outline" size="sm" onClick={handleCloseModal}>
              取消登录
            </Btn>
          )}
          {isDone && (
            <Btn variant="solid" size="sm" onClick={handleCloseModal}>
              完成
            </Btn>
          )}
        </>
      }
    >
      <div className="space-y-3 text-xs" data-testid="official-login-modal">
        <div className="flex items-center justify-between gap-2 rounded-xl bg-sidebar/55 px-3 py-2.5">
          <div className="min-w-0">
            <div className="text-[10.5px] text-muted-foreground">发起登录的终端</div>
            <div className="truncate font-semibold text-foreground">{targetLabel}</div>
          </div>
          <ArrowLeftRight size={15} className="shrink-0 text-muted-foreground" aria-hidden />
          <div className="min-w-0 text-right">
            <div className="text-[10.5px] text-muted-foreground">打开授权页的设备</div>
            <div className="truncate font-semibold text-foreground">{operatorLabel}</div>
          </div>
        </div>

        {isChoosingProvider ? (
          <form
            onSubmit={handleConfirmProvider}
            data-testid="official-login-provider-form"
            className="space-y-3 rounded-xl border bg-secondary/30 p-3"
          >
            <div className="space-y-1">
              <div className="font-medium text-foreground">选择要登录的供应商</div>
              <p className="text-[11px] text-muted-foreground">
                明确指定供应商后，目标机将直接进入该供应商的官方授权流程，避免终端停在交互菜单。
              </p>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {presets.map((preset) => {
                const active = selectedProvider.trim().toLowerCase() === preset.id;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    data-testid={`official-login-provider-preset-${preset.id}`}
                    aria-pressed={active}
                    onClick={() => {
                      setSelectedProvider(preset.id);
                      setErrorText("");
                    }}
                    className={cn(
                      "rounded-lg border px-2.5 py-1 text-[11px] font-medium transition-colors",
                      active
                        ? "border-primary bg-primary/15 text-primary"
                        : "border-border bg-background text-foreground/85 hover:bg-accent",
                    )}
                  >
                    {preset.label}
                  </button>
                );
              })}
            </div>
            <div className="space-y-2">
              <div className="space-y-1">
                <label htmlFor="official-login-provider-input" className="text-[11px] text-muted-foreground">
                  或自定义供应商 ID
                </label>
                <div className="flex items-center gap-2">
                  <input
                    id="official-login-provider-input"
                    data-testid="official-login-provider-input"
                    type="text"
                    value={selectedProvider}
                    onChange={(e) => setSelectedProvider(e.target.value)}
                    placeholder={defaultProviderFor(entryId)}
                    className="h-8 min-w-0 flex-1 rounded-lg border bg-background px-2.5 font-mono text-xs text-foreground outline-none focus-visible:border-ring"
                  />
                  <Btn
                    type="submit"
                    size="sm"
                    variant="solid"
                    data-testid="official-login-provider-confirm"
                    disabled={!cleanSelectedProvider}
                  >
                    开始登录
                  </Btn>
                </div>
              </div>
              {entryId === "opencode" && (
                <div className="space-y-1">
                  <label htmlFor="official-login-method-input" className="text-[11px] text-muted-foreground">
                    认证方式（<code>--method</code>，可选）
                  </label>
                  <input
                    id="official-login-method-input"
                    data-testid="official-login-method-input"
                    type="text"
                    value={selectedMethod}
                    onChange={(e) => setSelectedMethod(e.target.value)}
                    placeholder="如需要二级认证方式的供应商（如 openai）可填写具体 method，否则留空"
                    className="h-8 w-full rounded-lg border bg-background px-2.5 text-xs text-foreground outline-none focus-visible:border-ring"
                  />
                </div>
              )}
            </div>
            {errorText && (
              <AlertBanner compact variant="warning" onDismiss={() => setErrorText("")}>
                {errorText}
              </AlertBanner>
            )}
          </form>
        ) : (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
              <span>
                在「{operatorLabel}」浏览器完成官方授权后，Syn 会把本次回调安全转回「{targetLabel}」的官方终端进程。
              </span>
              <Tag data-testid="official-login-active-provider">
                供应商：{activeLaunch.provider}
                {activeLaunch.method ? ` · ${activeLaunch.method}` : ""}
              </Tag>
            </div>

            <div
              data-testid="official-login-status-box"
              className={cn(
                "flex items-center justify-between gap-2 rounded-xl border px-3 py-2.5",
                isDone
                  ? "border-ok/35 bg-ok/10 text-ok"
                  : isFailed
                    ? "border-destructive/35 bg-destructive/10 text-destructive"
                    : waitingCliConfirm
                      ? "border-primary/35 bg-primary/10 text-foreground"
                      : isPortOccupied
                        ? "border-warn/45 bg-warn/10 text-warn"
                        : "border-border bg-secondary/40 text-foreground",
              )}
            >
              <div className="flex min-w-0 items-center gap-2">
                {isDone ? (
                  <CheckCircle2 size={15} className="shrink-0" aria-hidden />
                ) : isFailed ? (
                  <Terminal size={15} className="shrink-0" aria-hidden />
                ) : isPortOccupied ? (
                  <AlertTriangle size={15} className="shrink-0" aria-hidden />
                ) : (
                  <Loader2 size={15} className="shrink-0 animate-spin text-primary" aria-hidden />
                )}
                <span
                  data-testid={waitingCliConfirm ? "official-login-callback-delivered" : undefined}
                  className="min-w-0 truncate font-medium"
                >
                  {isDone
                    ? "已完成授权，目标机账号列表正在刷新"
                    : status === "expired"
                      ? "本次登录会话已超时，请重新发起"
                      : status === "cancelled"
                        ? "登录已取消"
                        : status === "failed"
                          ? session?.error || "目标机终端登录失败"
                          : waitingCliConfirm
                            ? "回调已送达目标机，正在等待官方命令行确认写入凭据…"
                            : isPortOccupied
                              ? `本机端口 ${occupiedPort ?? ""} 被占用，已暂停自动打开浏览器`
                              : relayMode === "auto"
                                ? "已开启自动接回，请在浏览器完成授权"
                                : relayMode === "fallback"
                                  ? "请完成浏览器授权后，将回调网址粘贴到下方"
                                  : session?.authUrl
                                    ? "已获取官方授权链接，正在准备接回通道…"
                                    : `正在等待「${targetLabel}」终端输出官方授权链接…`}
                </span>
              </div>
              {session?.authUrl && !isDone && !isFailed && !isPortOccupied && !waitingCliConfirm && (
                <Btn
                  size="xs"
                  variant="outline"
                  data-testid="official-login-open-browser"
                  onClick={() => openAuthInBrowser(session.authUrl!)}
                >
                  <ExternalLink size={11} aria-hidden />
                  {browserOpened ? "重新打开授权页" : "打开授权页"}
                </Btn>
              )}
            </div>

            {isPortOccupied && (
              <div
                data-testid="official-login-port-occupied-warning"
                className="space-y-2.5 rounded-xl border border-warn/50 bg-warn/10 p-3 text-xs"
              >
                <div className="flex items-start gap-2 text-warn">
                  <AlertTriangle size={15} className="mt-0.5 shrink-0" aria-hidden />
                  <p className="leading-relaxed">
                    本机端口 <strong>{occupiedPort}</strong> 已被其他程序占用，为防授权码发往错误进程，已暂停自动打开浏览器；建议释放该端口后点击「重试自动接回」，或在确认本机环境安全后手动点击「我已确认，手动打开授权页」并粘贴回调网址。
                  </p>
                </div>
                {relayReason && <p className="text-[11px] text-muted-foreground">原因：{relayReason}</p>}
                <div className="flex flex-wrap items-center gap-2">
                  <Btn
                    size="xs"
                    variant="solid"
                    data-testid="official-login-retry-relay"
                    onClick={handleRetryAutoRelay}
                  >
                    <RefreshCw size={11} aria-hidden />
                    重试自动接回
                  </Btn>
                  <Btn
                    size="xs"
                    variant="outline"
                    data-testid="official-login-confirm-manual-open"
                    onClick={handleConfirmManualOpen}
                  >
                    <ExternalLink size={11} aria-hidden />
                    我已确认，手动打开授权页
                  </Btn>
                </div>
              </div>
            )}

            {session?.deviceCode && !isDone && (
              <div className="flex items-center justify-between gap-2 rounded-lg bg-accent/50 px-3 py-2">
                <span className="text-muted-foreground">设备授权码</span>
                <code className="rounded bg-background px-2 py-0.5 font-mono text-sm font-semibold tracking-wider text-foreground">
                  {session.deviceCode}
                </code>
              </div>
            )}

            {relayMode === "auto" && !isDone && !isFailed && !waitingCliConfirm && (
              <div className="flex items-center gap-1.5 text-[11px] text-ok">
                <ShieldCheck size={13} className="shrink-0" aria-hidden />
                <span>本机临时回环监听已就绪（完成后自动关闭，无常驻服务）。</span>
              </div>
            )}

            {relayReason && !isDone && !isPortOccupied && !waitingCliConfirm && (
              <AlertBanner compact variant="warning">
                {relayReason}
              </AlertBanner>
            )}

            {errorText && (
              <AlertBanner compact variant="warning" onDismiss={() => setErrorText("")}>
                {errorText}
              </AlertBanner>
            )}

            {!isDone && !isFailed && !waitingCliConfirm && (
              <form
                onSubmit={(e) => void handleSubmitCallback(e)}
                data-testid="official-login-fallback-form"
                className={cn(
                  "space-y-2 rounded-xl border p-3 transition-colors",
                  highlightFallback ? "border-warn/50 bg-warn/10" : "border-border/70 bg-secondary/25",
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <label
                    htmlFor="official-login-callback-input"
                    className="flex items-center gap-1.5 font-medium text-foreground"
                  >
                    <ClipboardPaste size={13} aria-hidden />
                    没自动接住？粘贴本次回调网址
                  </label>
                  {highlightFallback && <Tag className="text-warn">推荐兜底</Tag>}
                </div>
                <p className="text-[11px] text-muted-foreground">
                  如果浏览器跳转后页面提示无法访问，直接复制浏览器地址栏完整网址（以{" "}
                  <code>http://127.0.0.1:...</code> 或 <code>http://localhost:...</code> 开头）粘贴到这里即可交回目标终端。
                </p>
                <div className="flex items-center gap-2">
                  <input
                    ref={callbackInputRef}
                    id="official-login-callback-input"
                    data-testid="official-login-callback-input"
                    type="text"
                    autoComplete="off"
                    spellCheck={false}
                    value={callbackInput}
                    onChange={(e) => setCallbackInput(e.target.value)}
                    disabled={!session || submitting}
                    placeholder="粘贴本次浏览器跳转后的回调网址…"
                    className="h-8 min-w-0 flex-1 rounded-lg border bg-background px-2.5 text-xs text-foreground outline-none focus-visible:border-ring"
                  />
                  <Btn
                    type="submit"
                    size="sm"
                    variant="solid"
                    data-testid="official-login-callback-submit"
                    loading={submitting}
                    disabled={!session || !callbackInput.trim() || submitting}
                  >
                    转交回调
                  </Btn>
                </div>
              </form>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}
