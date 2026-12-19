import { useCallback, useEffect, useRef, useState } from "react";
import { Bot } from "lucide-react";
import { DEFAULT_OPENING_DOCS } from "../shared/openingDocsDefaults";
import { ChatComposer } from "./widgets/ChatCore/ChatComposer";
import { AttachmentNoticeBar } from "./widgets/ChatCore/AttachmentNoticeBar";
import { ChatTranscript } from "./widgets/ChatCore/ChatTranscript";
import { DraftAttachmentChip, OpeningDocsPopover, ThreadContext, uploadAttachments, useImageDraft } from "./widgets/ChatCore/ContextBadge";
import { useTranscriptScroll } from "./widgets/ChatCore/useTranscriptScroll";
import { Btn, Dot, EmptyState, SelectMenu } from "./ui";
import { BotModelPicker } from "./widgets/BotEditorForm";
import { PermissionPicker } from "./widgets/ChatCore/PermissionPicker";
import { WorkflowChips, WorkflowPicker } from "./widgets/ChatCore/WorkflowPicker";
import { useWorkflows } from "./store/useWorkflows";
import {
  bootstrap,
  disableDesktopNotifications,
  errorLabel,
  loadMemoryState,
  setThreadReferences,
  setThreadWorkflows,
  useNodeRead,
  useWorkbench,
} from "./store/workbenchStore";
import { clearComposerDraft, setComposerFragments } from "./store/composerEnhancements";
import { createAndBindDefaultMascotBot, useBotChatController } from "./store/useBotChatController";
import { MessageShellContext } from "./store/messageFiles";
import {
  MASCOT_PREFERRED_BOT_NAMES,
  parseBoundBotKey,
  pickMascotBoundBot,
  sanitizeBoundBotKey,
} from "../shared/contracts/mascot";

type QuoteCapsule = { title: string; text: string };

export function spotlightEscape(event: KeyboardEvent, hide: () => void) {
  if (event.key === "Escape" && !event.defaultPrevented && !event.isComposing && event.keyCode !== 229) {
    event.preventDefault();
    hide();
  }
}

export function SpotlightApp() {
  const nodes = useWorkbench((s) => s.nodes);
  const onlineNodes = Object.values(nodes).filter((n) => n.status === "online");
  const bots = onlineNodes.flatMap((node) =>
    (node.snapshot?.bots ?? []).map((bot) => ({
      key: `${node.config.nodeId}:${bot.botId}`,
      node,
      bot,
      isLocal: node.config.isLocal,
    })),
  );

  // Sole source of truth for boundBotKey: main-process mascot-state.json + syn:mascot-state IPC.
  const [boundBotKey, setBoundBotKey] = useState<string>("");
  const [bindingStatus, setBindingStatus] = useState<"loading" | "ready" | "failed">(() =>
    typeof window === "undefined" || !window.synDesktop?.mascotGetState ? "ready" : "loading",
  );
  const [bindingLoadError, setBindingLoadError] = useState<string>("");
  const [savingBinding, setSavingBinding] = useState<boolean>(false);
  const bindingReady = bindingStatus === "ready";
  const bindingLoadFailed = bindingStatus === "failed";
  const bindingLoading = bindingStatus === "loading";
  const cleanBoundKey = sanitizeBoundBotKey(boundBotKey);
  const parsedBound = parseBoundBotKey(cleanBoundKey);
  const boundNode = parsedBound ? nodes[parsedBound.nodeId] : undefined;
  const boundCachedBot = parsedBound
    ? boundNode?.snapshot?.bots.find((b) => b.botId === parsedBound.botId)
    : undefined;

  const row = bindingReady ? pickMascotBoundBot(bots, cleanBoundKey) : undefined;
  const isExplicitBindingUnavailable = Boolean(bindingReady && cleanBoundKey && !row);
  const isExplicitBindingOffline = Boolean(
    isExplicitBindingUnavailable && (!boundNode || boundNode.status !== "online"),
  );
  const hasDedicatedMascotBot = bots.some((b) => MASCOT_PREFERRED_BOT_NAMES.has(b.bot.name.trim()));
  const fallbackNode = onlineNodes.find((n) => n.config.isLocal) ?? onlineNodes[0];
  const nodeId = row?.node.config.nodeId;

  // Drafts, quotes, workflows, references, attachments, and permissions are strictly isolated per bot key.
  const botScopeKey = bindingReady ? (cleanBoundKey ?? row?.key ?? "none") : "none";
  const composerScopeKey = `spotlight:${botScopeKey}`;
  const [draftsByKey, setDraftsByKey] = useState<Record<string, string>>({});
  const [openingDocsByKey, setOpeningDocsByKey] = useState<Record<string, { whoamiEnabled: boolean; agentsMdEnabled: boolean }>>({});
  const openingDocs = openingDocsByKey[botScopeKey] ?? DEFAULT_OPENING_DOCS;
  const setOpeningDoc = (patch: Partial<{ whoamiEnabled: boolean; agentsMdEnabled: boolean }>) =>
    setOpeningDocsByKey((s) => ({ ...s, [botScopeKey]: { ...(s[botScopeKey] ?? DEFAULT_OPENING_DOCS), ...patch } }));
  const setOpeningDocs = (enabled: boolean) =>
    setOpeningDocsByKey((s) => ({ ...s, [botScopeKey]: { whoamiEnabled: enabled, agentsMdEnabled: enabled } }));
  const resetOpeningDocs = useCallback((targetKey: string) => {
    if (!targetKey || targetKey === "none") return;
    setOpeningDocsByKey((s) => {
      if (!Object.hasOwn(s, targetKey)) return s;
      const next = { ...s };
      delete next[targetKey];
      return next;
    });
  }, []);
  const [capsulesByKey, setCapsulesByKey] = useState<Record<string, QuoteCapsule[]>>({});
  const [pendingQuotes, setPendingQuotes] = useState<QuoteCapsule[]>([]);
  const [message, setMessage] = useState("");
  const [creatingBot, setCreatingBot] = useState(false);
  const [composerVersion, setComposerVersion] = useState(0);

  const aliveRef = useRef(true);
  const confirmedBoundBotKeyRef = useRef<string>("");
  const bindLoadSeqRef = useRef(0);
  const bindSaveSeqRef = useRef(0);
  const bindingReadyRef = useRef(bindingReady);
  bindingReadyRef.current = bindingReady;
  const botScopeKeyRef = useRef(botScopeKey);
  botScopeKeyRef.current = botScopeKey;

  const handleLoadError = useCallback((e: unknown) => {
    setMessage("加载历史失败：" + errorLabel(e));
  }, []);

  const controller = useBotChatController({
    scopeKey: composerScopeKey,
    nodeId,
    node: row?.node,
    bot: row?.bot,
    active: true,
    eagerThreadPermission: true,
    onLoadError: handleLoadError,
  });

  const thread = controller.displayThread;
  const tid = controller.threadId;
  const items = controller.items;
  const busy = controller.busy;
  const running = controller.running;
  const activity = controller.activity;
  const isLegacyHermes = controller.isLegacyHermes;
  const needsApproval = controller.needsApproval;
  const targetProjectId = controller.targetProjectId;
  const botProject = controller.botProject;
  const hasStarted = controller.hasStarted;

  const openingSessionToken = row ? `${row.bot.activeThreadId ?? ""}|${tid ?? ""}` : null;
  const openingSessionByKeyRef = useRef<Record<string, string>>({});
  useEffect(() => {
    if (!botScopeKey || botScopeKey === "none" || openingSessionToken === null) return;
    const prevToken = openingSessionByKeyRef.current[botScopeKey];
    if (prevToken !== undefined && prevToken !== openingSessionToken) {
      resetOpeningDocs(botScopeKey);
    }
    openingSessionByKeyRef.current[botScopeKey] = openingSessionToken;
  }, [botScopeKey, openingSessionToken, resetOpeningDocs]);

  const text = draftsByKey[botScopeKey] ?? "";
  const setText = (next: string) => setDraftsByKey((s) => ({ ...s, [botScopeKey]: next }));
  const capsules = botScopeKey === "none" ? pendingQuotes : (capsulesByKey[botScopeKey] ?? []);
  const workflowIds = useWorkbench((s) => s.selectedWorkflowIdsByKey[composerScopeKey]) ?? [];
  const referencedThreadIds = useWorkbench((s) => s.referencedIdsByKey?.[composerScopeKey]) ?? [];
  const setWorkflowIds = (ids: string[]) => setThreadWorkflows(composerScopeKey, ids);
  const setReferencedThreadIds = (ids: string[]) => setThreadReferences(composerScopeKey, ids);

  const workflows = useWorkflows(nodeId ?? "");
  const memoryVersion = useWorkbench((s) => s.memoryVersion);
  const spotlightMemory = useNodeRead(
    nodeId ?? "",
    memoryVersion,
    useCallback((signal: AbortSignal) => loadMemoryState(nodeId!, signal), [nodeId]),
  );

  const imageDraft = useImageDraft(composerScopeKey);
  const theme = (row?.node ?? boundNode ?? fallbackNode)?.snapshot?.settings?.theme ?? "system";

  const { scroll, content, sentinel, detached, newCount, toBottom, scrollProps } = useTranscriptScroll(
    nodeId ?? "",
    tid ?? "",
    items ?? [],
    undefined,
    false,
    false,
  );

  useEffect(() => {
    const media = window.matchMedia?.("(prefers-color-scheme: light)");
    const update = () => {
      const isLight = theme === "light" || (theme === "system" && !!media?.matches);
      document.documentElement.classList.toggle("light", isLight);
      document.documentElement.classList.toggle("dark", !isLight);
    };
    update();
    media?.addEventListener("change", update);
    return () => media?.removeEventListener("change", update);
  }, [theme]);

  const loadMascotBinding = useCallback(() => {
    const getter = window.synDesktop?.mascotGetState;
    if (!getter) {
      confirmedBoundBotKeyRef.current = "";
      setBindingLoadError("");
      setBindingStatus("ready");
      return;
    }
    const seq = ++bindLoadSeqRef.current;
    setBindingStatus("loading");
    setBindingLoadError("");
    void getter()
      .then((v) => {
        if (!aliveRef.current || seq !== bindLoadSeqRef.current) return;
        const next = sanitizeBoundBotKey(v?.state?.boundBotKey) ?? "";
        confirmedBoundBotKeyRef.current = next;
        setBoundBotKey(next);
        setBindingLoadError("");
        setBindingStatus("ready");
        setMessage("");
      })
      .catch((e) => {
        if (!aliveRef.current || seq !== bindLoadSeqRef.current) return;
        const label = errorLabel(e);
        setBindingLoadError(label);
        setBindingStatus("failed");
        setMessage("读取桌宠绑定失败：" + label);
      });
  }, []);

  useEffect(() => {
    aliveRef.current = true;
    disableDesktopNotifications();
    void bootstrap().catch((e) => setMessage("服务连接失败：" + errorLabel(e)));
    if (window.synDesktop?.mascotGetState) {
      loadMascotBinding();
    }
    const offMascot = window.synDesktop?.onMascotState?.((v) => {
      if (!aliveRef.current || !v) return;
      const next = sanitizeBoundBotKey(v.state?.boundBotKey) ?? "";
      bindLoadSeqRef.current += 1;
      bindSaveSeqRef.current += 1;
      confirmedBoundBotKeyRef.current = next;
      setBoundBotKey(next);
      setBindingLoadError("");
      setBindingStatus("ready");
      setSavingBinding(false);
    });
    const offQuote = window.synDesktop?.onSpotlightSeedQuote?.((quote) => {
      if (!quote?.text?.trim()) return;
      const capsule: QuoteCapsule = { title: quote.title || "引用", text: quote.text };
      const targetKey = botScopeKeyRef.current;
      if (!bindingReadyRef.current || targetKey === "none") {
        setPendingQuotes((prev) => [...prev, capsule]);
        return;
      }
      setCapsulesByKey((prev) => ({ ...prev, [targetKey]: [...(prev[targetKey] ?? []), capsule] }));
    });
    return () => {
      aliveRef.current = false;
      offMascot?.();
      offQuote?.();
    };
  }, [loadMascotBinding]);

  useEffect(() => {
    if (!bindingReady || !pendingQuotes.length || botScopeKey === "none") return;
    setCapsulesByKey((prev) => ({
      ...prev,
      [botScopeKey]: [...(prev[botScopeKey] ?? []), ...pendingQuotes],
    }));
    setPendingQuotes([]);
  }, [bindingReady, pendingQuotes, botScopeKey]);

  useEffect(() => {
    const handler = (event: KeyboardEvent) =>
      spotlightEscape(event, () => {
        void window.synDesktop?.hideSpotlight().catch((e) => setMessage("暂时无法收起：" + errorLabel(e)));
      });
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, []);

  function bindBot(nextKey: string) {
    if (!bindingReady) return;
    const clean = sanitizeBoundBotKey(nextKey) ?? "";
    const updater = window.synDesktop?.mascotUpdateState;
    setBoundBotKey(clean);
    setMessage("");
    if (!updater) {
      confirmedBoundBotKeyRef.current = clean;
      return;
    }
    const seq = ++bindSaveSeqRef.current;
    setSavingBinding(true);
    void updater({ boundBotKey: clean })
      .then((res) => {
        if (!aliveRef.current || seq !== bindSaveSeqRef.current) return;
        const persisted =
          res && typeof res === "object" && "state" in res && res.state
            ? (sanitizeBoundBotKey(res.state.boundBotKey) ?? "")
            : clean;
        confirmedBoundBotKeyRef.current = persisted;
        setBoundBotKey(persisted);
      })
      .catch((e) => {
        if (!aliveRef.current || seq !== bindSaveSeqRef.current) return;
        setBoundBotKey(confirmedBoundBotKeyRef.current);
        setMessage("保存桌宠绑定失败：" + errorLabel(e));
      })
      .finally(() => {
        if (aliveRef.current && seq === bindSaveSeqRef.current) {
          setSavingBinding(false);
        }
      });
  }

  function clearScope(targetBotKey: string, targetComposerKey: string, clearAttachments = true) {
    clearComposerDraft(targetComposerKey);
    setComposerFragments(targetComposerKey, []);
    if (clearAttachments) imageDraft.clear();
    setDraftsByKey((s) => ({ ...s, [targetBotKey]: "" }));
    setCapsulesByKey((s) => ({ ...s, [targetBotKey]: [] }));
    resetOpeningDocs(targetBotKey);
    setThreadWorkflows(targetComposerKey, []);
    setThreadReferences(targetComposerKey, []);
    setMessage("");
    setComposerVersion((v) => v + 1);
  }

  async function handleCreateMascotBot() {
    if (!bindingReady || savingBinding || !fallbackNode?.snapshot || creatingBot || busy) return;
    setCreatingBot(true);
    setMessage("");
    try {
      const { bot: created } = await createAndBindDefaultMascotBot(fallbackNode, {
        persistBinding: async (nextKey) => {
          const clean = sanitizeBoundBotKey(nextKey) ?? "";
          const updater = window.synDesktop?.mascotUpdateState;
          if (!updater) {
            confirmedBoundBotKeyRef.current = clean;
            setBoundBotKey(clean);
            return;
          }
          const seq = ++bindSaveSeqRef.current;
          setSavingBinding(true);
          setBoundBotKey(clean);
          try {
            const res = await updater({ boundBotKey: clean });
            if (!aliveRef.current || seq !== bindSaveSeqRef.current) return;
            const persisted =
              res && typeof res === "object" && "state" in res && res.state
                ? (sanitizeBoundBotKey(res.state.boundBotKey) ?? "")
                : clean;
            confirmedBoundBotKeyRef.current = persisted;
            setBoundBotKey(persisted);
          } catch (e) {
            if (aliveRef.current && seq === bindSaveSeqRef.current) {
              setBoundBotKey(confirmedBoundBotKeyRef.current);
            }
            throw e;
          } finally {
            if (aliveRef.current && seq === bindSaveSeqRef.current) {
              setSavingBinding(false);
            }
          }
        },
      });
      setMessage(`已创建并绑定「${created.name}」`);
    } catch (e) {
      setMessage("创建桌宠助理失败：" + errorLabel(e));
    } finally {
      setCreatingBot(false);
    }
  }

  async function handleResetSession() {
    if (!row || !nodeId || busy) return;
    if (running) {
      setMessage("请等本轮结束后再新开会话");
      return;
    }
    const targetBotKey = botScopeKey;
    const targetComposerKey = composerScopeKey;
    setMessage("");
    try {
      const updated = await controller.resetSession({ clearPrevious: true });
      if (!updated) return;
      clearScope(targetBotKey, targetComposerKey);
      setMessage("已新开会话，直接发消息即可");
    } catch (e) {
      setMessage("新开会话失败：" + errorLabel(e));
    }
  }

  async function send(override?: string, queued = false) {
    if (!bindingReady || savingBinding || busy || needsApproval || isLegacyHermes || !controller.online || !nodeId || !row) return;
    const targetBotKey = botScopeKey;
    const targetComposerKey = composerScopeKey;
    const rawText = (override ?? text).trim();
    if (rawText === "/new" && !capsules.length && !imageDraft.entries.length) {
      await handleResetSession();
      return;
    }
    const combined = (override ?? text) + capsules.map((c) => `\n\n引用 · ${c.title}\n${c.text}`).join("");
    const entries = imageDraft.entries;
    if (!combined.trim() && !entries.length) return;
    if (entries.length && !targetProjectId) {
      setMessage("当前机器人未关联可用工作区，暂无法上传附件");
      return;
    }
    setMessage("");
    toBottom();
    try {
      const result = await controller.sendMessage({
        text: combined,
        queued,
        ...(workflowIds.length ? { workflowIds } : {}),
        ...(referencedThreadIds.length ? { referencedThreadIds } : {}),
        ...(!hasStarted ? { openingDocs } : {}),
        prepareAttachments:
          entries.length && targetProjectId
            ? async () => {
                const uploaded = await uploadAttachments(nodeId, targetProjectId, tid ?? "", entries);
                if (uploaded) imageDraft.setUploaded(uploaded, entries);
                return uploaded;
              }
            : undefined,
      });
      if (!result.sent) {
        if (result.message) setMessage(result.message);
        return;
      }
      if (result.uploaded?.length) imageDraft.clearSubmitted(result.uploaded);
      clearScope(targetBotKey, targetComposerKey, !result.uploaded?.length);
    } catch (e) {
      setMessage("发送未完成：" + errorLabel(e));
    }
  }

  function stopRunning() {
    void controller.stopRunning().catch((e) => setMessage("停止失败：" + errorLabel(e)));
  }

  async function transfer(opts?: { clearDraft?: boolean }) {
    if (!nodeId || !tid || busy) return;
    try {
      if (!window.synDesktop) throw Error("桌面桥接不可用");
      await window.synDesktop.transferSpotlight({ nodeId, threadId: tid });
      if (opts?.clearDraft !== false) {
        clearScope(botScopeKey, composerScopeKey);
      } else {
        setMessage("");
      }
    } catch (e) {
      setMessage("转入主窗口失败：" + errorLabel(e));
    }
  }

  const boundBotDisplayName = boundCachedBot?.name ?? parsedBound?.botId ?? cleanBoundKey ?? "已绑定机器人";
  const boundNodeLabel = boundNode?.config.label ?? parsedBound?.nodeId ?? "";
  const unavailableLabel = isExplicitBindingUnavailable
    ? `${boundBotDisplayName}${boundNodeLabel ? ` · ${boundNodeLabel}` : ""}（${isExplicitBindingOffline ? "离线" : "已不存在"}）`
    : "";
  const selectorOptions = [
    ...(isExplicitBindingUnavailable && cleanBoundKey
      ? [
          { value: cleanBoundKey, label: unavailableLabel },
          { value: "", label: "自动绑定（恢复默认）" },
        ]
      : []),
    ...bots.map((b) => ({
      value: b.key,
      label: b.bot.name + (onlineNodes.length > 1 ? ` · ${b.node.config.label}` : ""),
    })),
  ];
  const showSelector = bindingReady && selectorOptions.length > 1;
  const canSend =
    bindingReady &&
    !savingBinding &&
    !isLegacyHermes &&
    controller.online &&
    !needsApproval &&
    !busy &&
    (!!text.trim() || capsules.length > 0 || imageDraft.entries.length > 0) &&
    (!imageDraft.entries.length || !!targetProjectId);

  return (
    <main className="flex h-screen flex-col gap-3 bg-background p-4 text-foreground">
      <header className="flex min-w-0 items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <Dot
            c={
              bindingLoadFailed
                ? "bg-destructive"
                : isExplicitBindingUnavailable
                  ? "bg-warn"
                  : !row
                    ? "bg-muted-foreground"
                    : running
                      ? "bg-ok animate-pulse"
                      : thread?.status === "error"
                        ? "bg-destructive"
                        : "bg-ok"
            }
          />
          <span
            style={{ WebkitAppRegion: "drag" } as React.CSSProperties}
            className="shrink-0 text-xs font-medium text-muted-foreground"
          >
            小桌宠
          </span>
          {showSelector ? (
            <SelectMenu
              ariaLabel="小桌宠绑定机器人"
              variant="ghost"
              size="sm"
              className="max-w-[220px] font-medium"
              value={isExplicitBindingUnavailable ? (cleanBoundKey ?? "") : (row?.key ?? "")}
              onChange={bindBot}
              options={selectorOptions}
            />
          ) : (
            <span
              className="min-w-0 truncate text-xs font-medium"
              title={
                bindingLoadFailed
                  ? "读取桌宠绑定失败"
                  : bindingLoading
                    ? "正在读取绑定状态"
                    : isExplicitBindingUnavailable
                      ? unavailableLabel
                      : (row?.bot.name ?? "未绑定机器人")
              }
            >
              {bindingLoadFailed
                ? "读取桌宠绑定失败"
                : bindingLoading
                  ? "正在读取绑定…"
                  : isExplicitBindingUnavailable
                    ? unavailableLabel
                    : row
                      ? row.bot.name
                      : "未绑定机器人"}
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {row && nodeId && hasStarted && tid && (
            <ThreadContext
              nodeId={nodeId}
              threadId={tid}
              threadStatus={thread?.status}
              threadUpdatedAt={thread?.updatedAt}
              locked={running || (items ?? []).some((i) => i.type === "user")}
              placement="bottom"
              align="end"
              compact
            />
          )}
          {bindingReady && !hasDedicatedMascotBot && fallbackNode?.snapshot && (
            <Btn
              size="xs"
              variant="outline"
              className="shrink-0"
              loading={creatingBot}
              disabled={busy || savingBinding}
              onClick={() => void handleCreateMascotBot()}
            >
              + 建桌宠助理
            </Btn>
          )}
          {row?.bot.mode === "persistent" && tid && !thread?.archived && (
            <Btn
              size="xs"
              variant="ghost"
              className="shrink-0"
              disabled={busy || running}
              onClick={() => void handleResetSession()}
            >
              新开会话
            </Btn>
          )}
          <Btn size="xs" className="shrink-0" disabled={busy || !nodeId || !tid} onClick={() => void transfer({ clearDraft: true })}>
            转入主窗口
          </Btn>
        </div>
      </header>

      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
        <div
          ref={scroll}
          data-chat-scroll
          style={{ overflowAnchor: "none" }}
          {...scrollProps}
          className="min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden"
          aria-live="polite"
        >
          <div ref={content} className="min-w-0 max-w-full space-y-3">
            <div ref={sentinel} data-history-sentinel className="h-px" aria-hidden="true" />
            {bindingLoadFailed ? (
              <div
                data-testid="mascot-binding-load-failed-banner"
                role="alert"
                className="rounded-xl border border-destructive/30 bg-destructive/10 p-4 text-xs text-foreground"
              >
                <p className="font-medium">读取桌宠绑定失败</p>
                <p className="mt-1 text-muted-foreground">
                  {bindingLoadError ? `原因：${bindingLoadError}。` : ""}为避免误发到其他机器人，已暂停发送，不会自动选择助手。
                </p>
                <div className="mt-2.5 flex flex-wrap gap-2">
                  <Btn size="xs" variant="outline" onClick={loadMascotBinding}>
                    重试读取绑定
                  </Btn>
                </div>
              </div>
            ) : bindingLoading ? (
              <p role="status" className="py-6 text-center text-xs text-muted-foreground">
                正在读取桌宠绑定状态…
              </p>
            ) : isExplicitBindingUnavailable ? (
              <div
                data-testid="mascot-bound-offline-banner"
                role="status"
                className="rounded-xl border border-warn/30 bg-warn/10 p-4 text-xs text-foreground"
              >
                <p className="font-medium">
                  {isExplicitBindingOffline
                    ? `绑定的机器人「${boundBotDisplayName}」所在机器${boundNodeLabel ? `「${boundNodeLabel}」` : ""}当前离线`
                    : `绑定的机器人「${boundBotDisplayName}」当前不存在或已删除`}
                </p>
                <p className="mt-1 text-muted-foreground">
                  你的草稿和剪藏已保留，发送已暂停，不会自动切换到其他机器或机器人。
                </p>
                {bots.length > 0 && (
                  <div className="mt-2.5 flex flex-wrap gap-2">
                    <Btn size="xs" variant="outline" onClick={() => bindBot("")}>
                      改回自动绑定
                    </Btn>
                  </div>
                )}
              </div>
            ) : !row ? (
              <EmptyState
                icon={<Bot className="size-5" />}
                title="还没有可绑定的机器人"
                hint={onlineNodes.length ? "创建一个常驻「桌宠助理」，即可像总控助理一样持续对话" : "机器未连接"}
                action={
                  fallbackNode?.snapshot ? (
                    <Btn
                      size="xs"
                      variant="solid"
                      loading={creatingBot}
                      onClick={() => void handleCreateMascotBot()}
                    >
                      一键创建「桌宠助理」
                    </Btn>
                  ) : undefined
                }
              />
            ) : null}
            {row && (!items || !items.length) && (
              <p className="py-6 text-center text-xs text-muted-foreground">
                已绑定「{row.bot.name}」，随时发消息、引用文字或安排任务
              </p>
            )}
            {row && items && items.length > 0 && (
              <MessageShellContext.Provider value="spotlight">
                <ChatTranscript
                  compact
                  nodeId={nodeId}
                  projectId={thread?.projectId ?? targetProjectId}
                  threadId={tid}
                  items={items}
                  online={controller.online}
                />
              </MessageShellContext.Provider>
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

      <div className="flex gap-3 text-xs">
        <Btn
          size="xs"
          onClick={async () => {
            try {
              if (!window.synDesktop) throw Error("桌面桥接不可用");
              const clip = await window.synDesktop.readSpotlightClipboard();
              if (clip.text) {
                setCapsulesByKey((prev) => ({
                  ...prev,
                  [botScopeKey]: [...(prev[botScopeKey] ?? []), { title: "剪贴板", text: clip.text }],
                }));
              }
            } catch (e) {
              setMessage("暂时无法读取剪贴板：" + errorLabel(e));
            }
          }}
        >
          引用剪贴板
        </Btn>
      </div>
      {message && (
        <p role="status" className="text-xs text-muted-foreground">
          {message}
        </p>
      )}
      {running && (
        <p role="status" className="text-xs text-muted-foreground">
          {activity.backgroundWaiting ? "后台定时任务等待中…" : "运行中…"}
        </p>
      )}
      {isLegacyHermes && (
        <p role="status" data-testid="legacy-hermes-readonly-banner" className="text-xs text-muted-foreground">
          Hermes 入口已下线，此历史对话仅供只读浏览
        </p>
      )}
      {needsApproval && (
        <Btn size="xs" disabled={busy || !nodeId || !tid} onClick={() => void transfer({ clearDraft: false })}>
          需要审批 · 转入主窗口处理
        </Btn>
      )}

      <ChatComposer
        key={`${composerScopeKey}:${composerVersion}`}
        draftKey={composerScopeKey}
        historyItems={items}
        compact
        value={text}
        onChange={setText}
        busy={busy}
        locked={busy || savingBinding || !bindingReady || needsApproval || !controller.online}
        disabled={!bindingReady || savingBinding || !controller.online || isLegacyHermes}
        placeholder={
          bindingLoadFailed
            ? "读取桌宠绑定失败，请先重试后再发送…"
            : bindingLoading
              ? "正在读取桌宠绑定状态…"
              : isExplicitBindingUnavailable
                ? isExplicitBindingOffline
                  ? "已绑定的机器离线，草稿已保留，暂不能发送…"
                  : "已绑定的机器人不可用，草稿已保留，请先改绑…"
                : isLegacyHermes
                  ? "Hermes 入口已下线，仅供只读浏览"
                  : !row
                    ? "请先创建或绑定一个机器人后开始对话"
                    : activity.streamingOutput
                      ? "正在输出回答：回车排队等说完发，点「立刻打断」立即插话"
                      : activity.backgroundWaiting
                        ? "后台定时任务等待中：回车直接插话（会中断后台定时），想保留定时请点「改为排队」"
                        : running
                          ? "正在思考/执行工具：回车直接插话，点「改为排队」排到本轮后"
                          : `随时输入问题给${row.bot.name}… @ 引用对话（Enter 发送，Shift+Enter 换行）`
        }
        mentions={
          row?.node.snapshot && nodeId
            ? {
                snapshot: row.node.snapshot,
                nodeId,
                projectId: targetProjectId,
                threadId: tid,
                refs: referencedThreadIds,
                workflows: workflows?.data?.items ?? [],
                workflowIds,
                onChangeWorkflows: setWorkflowIds,
                changeRefs: setReferencedThreadIds,
                command: (name) => {
                  if (name === "new") void handleResetSession();
                },
              }
            : undefined
        }
        running={running && !needsApproval}
        streamingOutput={activity.streamingOutput}
        backgroundWaiting={activity.backgroundWaiting}
        onStop={running && !needsApproval && tid ? stopRunning : undefined}
        onImages={imageDraft.add}
        onDropFiles={imageDraft.add}
        draftAttachments={imageDraft.entries}
        onRestoreAttachments={imageDraft.setEntries}
        canSend={canSend}
        canRunAction={
          bindingReady &&
          !savingBinding &&
          !isLegacyHermes &&
          controller.canLiveThreadSend &&
          (!!text.trim() || capsules.length > 0 || imageDraft.entries.length > 0) &&
          !busy &&
          !needsApproval
        }
        onSend={(o) => {
          void send(o.textOverride, running && o.queued);
        }}
        workflowSlot={
          <WorkflowPicker
            items={workflows?.data?.items ?? []}
            ids={workflowIds}
            disabled={busy || !controller.online}
            emptyText={workflows?.error}
            manage={() => setMessage("请在主窗口「资源 → 工作流」中管理工作流")}
            change={setWorkflowIds}
          />
        }
        modelSlot={row ? <BotModelPicker key={row.key} node={row.node} bot={row.bot} className="max-w-44 gap-1 px-1.5" /> : undefined}
        permissionSlot={
          <PermissionPicker
            value={controller.permissionValue}
            inherited={controller.permissionInherited}
            disabled={busy || !controller.online}
            change={(mode) => {
              void controller.changePermission(mode).catch((e) => setMessage("权限切换失败：" + errorLabel(e)));
            }}
          />
        }
        started={hasStarted}
        auxiliary={
          row && !hasStarted ? (
            <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
              {spotlightMemory?.data?.startupContext ? (
                <OpeningDocsPopover
                  ctx={spotlightMemory.data.startupContext}
                  whoami={{ enabled: openingDocs.whoamiEnabled }}
                  agentsMd={{ enabled: openingDocs.agentsMdEnabled }}
                  busy={busy}
                  onToggleWhoami={(next) => setOpeningDoc({ whoamiEnabled: next })}
                  onToggleAgentsMd={(next) => setOpeningDoc({ agentsMdEnabled: next })}
                  onSetAll={setOpeningDocs}
                />
              ) : (
                <span>开场白</span>
              )}
              <span data-testid="composer-aux-project">
                机器人：{row.bot.name}（{botProject?.name ?? "默认工作区"}）
              </span>
            </div>
          ) : undefined
        }
        above={
          <>
            {imageDraft.entries.map((entry, i) => (
              <DraftAttachmentChip
                key={i}
                entry={entry}
                nodeId={nodeId}
                projectId={targetProjectId}
                threadId={tid}
                remove={() => imageDraft.removeEntry(entry)}
              />
            ))}
            <AttachmentNoticeBar notice={imageDraft.notice} onDismiss={imageDraft.clearNotice} />
            <div className="flex flex-wrap gap-2">
              {capsules.map((c, i) => (
                <Btn
                  size="xs"
                  key={i}
                  title={c.text}
                  onClick={() => {
                    if (botScopeKey === "none") {
                      setPendingQuotes((all) => all.filter((_, j) => i !== j));
                    } else {
                      setCapsulesByKey((prev) => ({
                        ...prev,
                        [botScopeKey]: (prev[botScopeKey] ?? []).filter((_, j) => i !== j),
                      }));
                    }
                  }}
                  className="rounded-full bg-accent px-2 text-xs"
                >
                  {c.title} · {c.text.slice(0, 35)} ×
                </Btn>
              ))}
            </div>
            <WorkflowChips
              items={workflows?.data?.items ?? []}
              ids={workflowIds}
              disabled={busy || !controller.online}
              change={setWorkflowIds}
            />
          </>
        }
      />
    </main>
  );
}
