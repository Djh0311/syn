import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowUpRight, Bot, Maximize2, X } from "lucide-react";
import { toast } from "sonner";
import { DEFAULT_OPENING_DOCS } from "../../../shared/openingDocsDefaults";
import {
  errorLabel,
  loadMemoryState,
  openBotChat,
  openBotThreadInMain,
  setThreadReferences,
  setThreadWorkflows,
  useNodeRead,
  useWorkbench,
} from "../../store/workbenchStore";
import { useBotChatController } from "../../store/useBotChatController";
import { MessageShellContext } from "../../store/messageFiles";
import { parseBoundBotKey, sanitizeBoundBotKey } from "../../../shared/contracts/mascot";
import { AlertBanner } from "../../ui";
import { humanizeError } from "../../store/errorHumanize";
import { useWorkflows } from "../../store/useWorkflows";
import { BotModelPicker } from "../BotEditorForm";
import { DraftAttachmentChip, OpeningDocsPopover, ThreadContext, uploadAttachments, useImageDraft } from "../ChatCore/ContextBadge";
import { ChatTranscript } from "../ChatCore/ChatTranscript";
import { ChatComposer } from "../ChatCore/ChatComposer";
import { AttachmentNoticeBar } from "../ChatCore/AttachmentNoticeBar";
import { PermissionPicker } from "../ChatCore/PermissionPicker";
import { useTranscriptScroll } from "../ChatCore/useTranscriptScroll";
import { WorkflowChips, WorkflowPicker } from "../ChatCore/WorkflowPicker";
import { SelectMenu, cn, Btn, Dot, EmptyState } from "../../ui";

const fail = (e: unknown) => toast.error(errorLabel(e));

const EMPTY_ITEMS: never[] = [];

export function BotShortcut({
  openFull,
  open,
  setOpen,
  fullHeight = true,
  onClose,
  onManageWorkflows,
}: {
  fullHeight?: boolean;
  openFull: () => void;
  open: boolean;
  setOpen: (open: boolean) => void;
  onClose?: () => void;
  onManageWorkflows?: (nodeId: string) => void;
}) {
  const allNodes = useWorkbench((s) => s.nodes);
  const nodes = Object.values(allNodes).filter((n) => n.status === "online");
  const bots = nodes.flatMap((node) =>
    (node.snapshot?.bots ?? []).map((bot) => ({ key: node.config.nodeId + ":" + bot.botId, node, bot })),
  );
  const [selected, setSelected] = useState("");
  const cleanSelected = sanitizeBoundBotKey(selected);
  const parsedSelected = parseBoundBotKey(cleanSelected);
  const selectedNode = parsedSelected ? allNodes[parsedSelected.nodeId] : undefined;
  const selectedCachedBot = parsedSelected
    ? selectedNode?.snapshot?.bots.find((b) => b.botId === parsedSelected.botId)
    : undefined;
  const row = cleanSelected
    ? bots.find((b) => b.key === cleanSelected)
    : (bots.find((b) => b.bot.name === "总控助理") ?? bots[0]);
  const isSelectedUnavailable = Boolean(cleanSelected && !row);
  const isSelectedOffline = Boolean(
    isSelectedUnavailable && (!selectedNode || selectedNode.status !== "online"),
  );
  const id = row?.node.config.nodeId;
  const key = cleanSelected ?? row?.key ?? "";
  const draftKey = key ? `bot:${key}` : undefined;
  const attachmentKey = draftKey ?? "bot:none";
  const panel = useRef<HTMLElement>(null);
  const [hiddenInDom, setHiddenInDom] = useState(false);
  useLayoutEffect(() => {
    const element = panel.current;
    if (!open || !element) {
      setHiddenInDom(!open);
      return;
    }
    const isDomHidden = (el: HTMLElement): boolean => {
      let cur: HTMLElement | null = el;
      while (cur) {
        if (cur.hidden) return true;
        if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
          const cs = window.getComputedStyle(cur);
          if (cs.display === "none" || cs.visibility === "hidden") return true;
        }
        cur = cur.parentElement;
      }
      return false;
    };
    const measure = () => {
      if (isDomHidden(element)) {
        setHiddenInDom(true);
        return;
      }
      setHiddenInDom(false);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (rect && rect.width === 0 && rect.height === 0) {
        setHiddenInDom(true);
      } else {
        measure();
      }
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [open]);
  const visible = open && !hiddenInDom;
  const snapshot = row?.node.snapshot;
  // The retained bot view already consumes live frames. Keep the initial
  // read watermark stable until this view opens or the connection changes.
  const readSeq = useMemo(() => snapshot?.seq,
    [visible, id, row?.bot.activeThreadId, row?.node.connectionGeneration, snapshot?.epoch]);
  const controller = useBotChatController({
    scopeKey: attachmentKey,
    nodeId: id,
    node: row && snapshot && readSeq !== undefined ? { ...row.node, snapshot: { ...snapshot, seq: readSeq } } : row?.node,
    bot: row?.bot,
    active: visible,
    eagerThreadPermission: true,
    onLoadError: fail,
  });
  const thread = controller.displayThread;
  const tid = controller.threadId;
  const items = controller.items;
  const isLegacyHermes = controller.isLegacyHermes;
  const activity = controller.activity;
  const running = controller.running;
  const needsApproval = controller.needsApproval;
  const busy = controller.busy;
  const { scroll, content, sentinel, detached, newCount, toBottom, scrollProps } = useTranscriptScroll(
    visible && id ? `bot-shortcut:${id}` : "",
    visible && tid ? tid : "",
    items ?? EMPTY_ITEMS,
    undefined,
    !visible || Boolean(tid && !items),
    false,
  );
  const field = useRef<HTMLTextAreaElement>(null);

  // Opening the panel puts the cursor in the input, unless the user is already typing somewhere else.
  useEffect(() => {
    if (!open) return;
    const active = document.activeElement;
    const typing = active instanceof HTMLElement && active !== document.body &&
      (active.matches("input, textarea, [contenteditable=true]") || !!active.closest(".xterm, [data-terminal-pane]"));
    if (!typing) field.current?.focus({ preventScroll: true });
  }, [open, row?.key]);

  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [openingDocsByKey, setOpeningDocsByKey] = useState<Record<string, { whoamiEnabled: boolean; agentsMdEnabled: boolean }>>({});
  const openingDocs = openingDocsByKey[key] ?? DEFAULT_OPENING_DOCS;
  const setOpeningDoc = (patch: Partial<{ whoamiEnabled: boolean; agentsMdEnabled: boolean }>) =>
    setOpeningDocsByKey((s) => ({ ...s, [key]: { ...(s[key] ?? DEFAULT_OPENING_DOCS), ...patch } }));
  const setOpeningDocs = (enabled: boolean) =>
    setOpeningDocsByKey((s) => ({ ...s, [key]: { whoamiEnabled: enabled, agentsMdEnabled: enabled } }));
  const resetOpeningDocs = useCallback((targetKey: string) => {
    if (!targetKey) return;
    setOpeningDocsByKey((s) => {
      if (!Object.hasOwn(s, targetKey)) return s;
      const next = { ...s };
      delete next[targetKey];
      return next;
    });
  }, []);
  const openingSessionToken = row ? `${row.bot.activeThreadId ?? ""}|${tid ?? ""}` : null;
  const openingSessionByKeyRef = useRef<Record<string, string>>({});
  useEffect(() => {
    if (!key || openingSessionToken === null) return;
    const prevToken = openingSessionByKeyRef.current[key];
    if (prevToken !== undefined && prevToken !== openingSessionToken) {
      resetOpeningDocs(key);
    }
    openingSessionByKeyRef.current[key] = openingSessionToken;
  }, [key, openingSessionToken, resetOpeningDocs]);
  const imageDraft = useImageDraft(attachmentKey);
  const workflows = useWorkflows(id ?? "");
  const memoryVersion = useWorkbench((s) => s.memoryVersion);
  const botMemory = useNodeRead(
    open && id ? id : "",
    memoryVersion,
    useCallback((signal: AbortSignal) => loadMemoryState(id!, signal), [id]),
  );
  const selectedIds = useWorkbench((s) => (draftKey ? s.selectedWorkflowIdsByKey?.[draftKey] : undefined)) ?? [];
  const references = useWorkbench((s) => (draftKey ? s.referencedIdsByKey?.[draftKey] : undefined)) ?? [];
  const picker = {
    items: workflows?.data?.items ?? [],
    ids: selectedIds,
    disabled: busy || !row,
    change: (ids: string[]) => {
      if (draftKey) setThreadWorkflows(draftKey, ids);
    },
  };
  const botProject = controller.botProject;
  const targetProjectId = controller.targetProjectId;
  const hasStarted = controller.hasStarted;
  const input = drafts[key] ?? "";
  const setInput = (text: string) => setDrafts((s) => ({ ...s, [key]: text }));

  async function handleResetSession(clearKey?: string) {
    if (!row || !id || busy) return;
    if (running) {
      toast.info("请等本轮结束后再新开对话");
      return;
    }
    const targetKey = clearKey ?? key;
    try {
      const updated = await controller.resetSession({ clearPrevious: true });
      if (!updated) return;
      if (clearKey !== undefined) setDrafts((s) => ({ ...s, [clearKey]: "" }));
      resetOpeningDocs(targetKey);
      toast.success("已新开会话，直接发消息即可");
    } catch (e) {
      fail(e);
    }
  }

  async function send({ textOverride, queued = false }: { textOverride?: string; queued?: boolean }) {
    const submittedKey = key;
    const raw = textOverride ?? drafts[submittedKey] ?? "";
    const text = raw.trim();
    if (text === "/new") {
      await handleResetSession(submittedKey);
      return;
    }
    const entries = imageDraft.entries;
    if (!row || !id || isLegacyHermes || (!text && !entries.length) || busy) return;
    if (needsApproval) {
      toast.info("当前对话有待审批操作，请先处理待审批项后再发送");
      return;
    }
    if (entries.length && !targetProjectId) return;
    toBottom();
    try {
      const result = await controller.sendMessage({
        text,
        queued,
        ...(selectedIds.length ? { workflowIds: selectedIds } : {}),
        ...(references.length ? { referencedThreadIds: references } : {}),
        ...(!hasStarted ? { openingDocs } : {}),
        prepareAttachments:
          entries.length && targetProjectId
            ? async () => {
                const uploaded = await uploadAttachments(id, targetProjectId, tid ?? "", entries);
                if (uploaded) imageDraft.setUploaded(uploaded, entries);
                return uploaded;
              }
            : undefined,
      });
      if (!result.sent) {
        if (result.message) toast.info(result.message);
        return;
      }
      if (result.uploaded?.length) imageDraft.clearSubmitted(result.uploaded);
      if (!hasStarted) resetOpeningDocs(submittedKey);
      if (draftKey && selectedIds.length) setThreadWorkflows(draftKey, []);
      if (draftKey && references.length) setThreadReferences(draftKey, []);
      setDrafts((s) => {
        const cur = (s[submittedKey] ?? "").trim();
        return cur === text || textOverride !== undefined ? { ...s, [submittedKey]: "" } : s;
      });
    } catch (e) {
      fail(e);
    }
  }

  if (!open) {
    if (fullHeight) return null;
    return (
      <div className="flex shrink-0 justify-center p-2">
        <Btn title="展开总控助理" className="size-8 justify-center px-0" onClick={() => setOpen(true)}>
          <Bot className="size-4" />
        </Btn>
      </div>
    );
  }

  const selectedBotDisplayName = selectedCachedBot?.name ?? parsedSelected?.botId ?? cleanSelected ?? "已选助手";
  const selectedNodeLabel = selectedNode?.config.label ?? parsedSelected?.nodeId ?? "";
  const unavailableLabel = isSelectedUnavailable
    ? `${selectedBotDisplayName}${selectedNodeLabel ? ` · ${selectedNodeLabel}` : ""}（${isSelectedOffline ? "离线" : "已不存在"}）`
    : "";
  const selectorOptions = [
    ...(isSelectedUnavailable && cleanSelected
      ? [
          { value: cleanSelected, label: unavailableLabel },
          { value: "", label: "恢复自动选择" },
        ]
      : []),
    ...bots.map((b) => ({
      value: b.key,
      label: b.bot.name + (nodes.length > 1 ? " · " + b.node.config.label : ""),
    })),
  ];

  return (
    <section
      ref={panel}
      aria-label="机器人常驻面板"
      className={cn("flex min-h-0 flex-1 flex-col", fullHeight ? "h-full" : "h-[280px]")}
      onKeyDown={(e) => {
        // Escape inside the panel folds it away, after any open menu inside has had its turn.
        if (e.key === "Escape" && !e.defaultPrevented && !e.nativeEvent.isComposing) {
          e.preventDefault();
          if (onClose) onClose(); else setOpen(false);
        }
      }}
    >
      <div data-testid="bot-shortcut-toolbar" className="flex h-9 shrink-0 items-center gap-1.5 px-3">
        <Dot c={isSelectedUnavailable ? "bg-warn" : !row ? "bg-muted-foreground" : running ? "bg-ok animate-pulse" : thread?.status === "error" ? "bg-destructive" : "bg-ok"} />
        {selectorOptions.length > 1 ? <div className="flex min-w-0 flex-1"><SelectMenu
          ariaLabel="切换机器人"
          variant="ghost"
          size="sm"
          className="flex-1 font-medium"
          value={isSelectedUnavailable ? (cleanSelected ?? "") : (row?.key ?? "")}
          onChange={setSelected}
          options={selectorOptions}
        /></div> : <span className="min-w-0 flex-1 truncate px-1 text-xs font-medium">{isSelectedUnavailable ? unavailableLabel : (row?.bot.name ?? "总控助理")}</span>}
        <div className="flex shrink-0 items-center gap-1">
          {row && id && hasStarted && tid && (
            <ThreadContext
              nodeId={id}
              threadId={tid}
              threadStatus={thread?.status}
              threadUpdatedAt={thread?.updatedAt}
              locked={running || (items ?? []).some((i) => i.type === "user")}
              placement="bottom"
              align="end"
              compact
            />
          )}
          {row && id && (
            <Btn
              title="在主对话窗口打开"
              size="xs"
              className="px-1"
              onClick={() => {
                void openBotChat(id, row.bot.botId);
                onClose?.();
              }}
            >
              <Maximize2 className="size-3.5" />
            </Btn>
          )}
          <Btn title="打开「助手」页" size="xs" className="px-1" onClick={openFull}>
            <ArrowUpRight className="size-3.5" />
          </Btn>
          {!fullHeight && (
            <Btn
              title="收起总控助理（Esc）"
              size="xs"
              className="px-1"
              onClick={() => (onClose ? onClose() : setOpen(false))}
            >
              <X className="size-3.5" />
            </Btn>
          )}
        </div>
      </div>
      {needsApproval && id && tid && (
        <div className="border-b px-3 py-2">
          <Btn size="xs" variant="warn" onClick={() => openBotThreadInMain(id, tid)}>
            需要你确认 · 去处理
          </Btn>
        </div>
      )}
      {row && id && (row.bot.status === "error" || thread?.status === "error" || thread?.status === "load_error") && (() => {
        const rawErr = thread?.errorMessage ?? thread?.loadErrorMessage ?? row.bot.lastError ?? "上次回复未完成";
        const errInfo = humanizeError(rawErr);
        return (
          <AlertBanner data-testid="bot-shortcut-error-bar" variant="error" role="alert" bare className="flex items-start gap-2 border-b bg-destructive/5 px-3 py-2 text-[11px]">
            <div className="space-y-1.5">
              <div className="font-medium text-destructive">{errInfo.headline}</div>
              {errInfo.guidance && <div className="text-muted-foreground">{errInfo.guidance}</div>}
              <div className="flex flex-wrap items-center gap-1.5">
                <Btn
                  size="xs"
                  variant="solid"
                  loading={controller.refreshingModels}
                  onClick={() => {
                    void controller
                      .refreshEntryModels()
                      .then((r) => {
                        if (r === undefined) return;
                        if (!r.models.length) toast("这个智能体暂时没有返回模型列表，可稍后再刷新");
                        else toast.success("已刷新模型清单，可直接在下方重选模型");
                      })
                      .catch(fail);
                  }}
                >
                  刷新模型
                </Btn>
                {tid && row.bot.mode === "persistent" && !thread?.archived && (
                  <Btn
                    size="xs"
                    variant="outline"
                    onClick={() => void handleResetSession()}
                  >
                    新开会话
                  </Btn>
                )}
                {tid && (
                  <Btn
                    size="xs"
                    variant="ghost"
                    onClick={() => {
                      void openBotThreadInMain(id, tid);
                      onClose?.();
                    }}
                  >
                    去主窗查看
                  </Btn>
                )}
              </div>
            </div>
          </AlertBanner>
        );
      })()}
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
        <div
          ref={scroll}
          data-chat-scroll
          style={{ overflowAnchor: "none" }}
          {...scrollProps}
          className="min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden px-3.5 py-3"
          aria-live="polite"
        >
          <div ref={content} className="min-w-0 max-w-full space-y-3">
            <div ref={sentinel} data-history-sentinel className="h-px" aria-hidden="true" />
            {isSelectedUnavailable ? (
              <div
                data-testid="bot-shortcut-offline-banner"
                role="status"
                className="rounded-xl border border-warn/30 bg-warn/10 p-3.5 text-xs text-foreground"
              >
                <p className="font-medium">
                  {isSelectedOffline
                    ? `已选助手「${selectedBotDisplayName}」所在机器${selectedNodeLabel ? `「${selectedNodeLabel}」` : ""}当前离线`
                    : `已选助手「${selectedBotDisplayName}」当前不可用或已删除`}
                </p>
                <p className="mt-1 text-muted-foreground">
                  已保留当前选择与草稿，发送已暂停，不会自动切换到其他机器或助手。
                </p>
                {bots.length > 0 && (
                  <div className="mt-2.5 flex flex-wrap gap-2">
                    <Btn size="xs" variant="outline" onClick={() => setSelected("")}>
                      恢复自动选择
                    </Btn>
                  </div>
                )}
              </div>
            ) : !row ? <EmptyState icon={<Bot className="size-5" />} title="还没有可用的助手"
              hint={nodes.length ? undefined : "机器未连接"}
              action={nodes.length ? <Btn variant="outline" size="xs" onClick={openFull}>去创建</Btn> : undefined} /> : null}
            {row && (!items || !items.length) && (
              <p className="py-6 text-center text-xs text-muted-foreground">问进度、待办，或让我安排任务</p>
            )}
            {items && (
              <MessageShellContext.Provider value="bot_shortcut">
                <ChatTranscript
                  compact
                  items={items}
                  nodeId={id}
                  projectId={thread?.projectId ?? targetProjectId}
                  threadId={tid}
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
      <div className="shrink-0 px-2.5 pb-2.5 pt-1">
        {isLegacyHermes && (
          <div data-testid="legacy-hermes-readonly-banner" role="status" className="mb-1.5 flex items-center justify-between gap-2 rounded-lg border bg-card px-2.5 py-1.5 text-[11px] text-muted-foreground">
            <span className="truncate">Hermes 入口已下线，仅供只读浏览</span>
            {id && tid && <Btn size="xs" variant="outline" onClick={() => { void openBotThreadInMain(id, tid); onClose?.(); }}>换智能体</Btn>}
          </div>
        )}
        <ChatComposer
          key={attachmentKey}
          draftKey={draftKey}
          historyItems={items}
          compact
          inputRef={field}
          ariaLabel="给机器人发消息"
          disabled={!row || isLegacyHermes}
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
                  nodeId={id}
                  projectId={targetProjectId}
                  threadId={tid}
                  remove={() => imageDraft.removeEntry(entry)}
                />
              ))}
              <AttachmentNoticeBar notice={imageDraft.notice} onDismiss={imageDraft.clearNotice} />
              <WorkflowChips {...picker} />
            </>
          }
          placeholder={
            isSelectedUnavailable
              ? isSelectedOffline
                ? "已选助手所在机器离线，草稿已保留，暂不能发送…"
                : "已选助手当前不可用，草稿已保留，请先切换…"
              : isLegacyHermes
                ? "Hermes 入口已下线，仅供只读浏览"
                : !row
                  ? "暂时不能发消息"
                  : needsApproval
                    ? "当前有待确认操作，请先点上方「需要你确认 · 去处理」"
                    : activity.streamingOutput
                      ? "正在输出回答：回车排队等说完发，点「立刻打断」立即插话"
                      : activity.backgroundWaiting
                        ? "后台定时任务等待中：回车直接插话（会中断后台定时），想保留定时请点「改为排队」"
                        : running
                          ? "正在思考/执行工具：回车直接插话，点「改为排队」排到本轮后"
                          : `给${row.bot.name}发消息…`
          }
          value={input}
          onChange={setInput}
          mentions={row ? {
            snapshot: row.node.snapshot,
            nodeId: id,
            projectId: targetProjectId,
            threadId: tid,
            refs: references,
            workflows: picker.items,
            workflowIds: picker.ids,
            onChangeWorkflows: picker.change,
            changeRefs: (ids) => { if (draftKey) setThreadReferences(draftKey, ids); },
            command: (name) => { if (name === "new") void handleResetSession(key); },
          } : undefined}
          onSend={(o) => void send({ textOverride: o.textOverride, queued: running && !needsApproval && o.queued })}
          running={running && !needsApproval}
          streamingOutput={activity.streamingOutput}
          backgroundWaiting={activity.backgroundWaiting}
          busy={busy}
          canSend={!isLegacyHermes && !!row && !needsApproval && (!!input.trim() || !!imageDraft.entries.length) && !busy && (!imageDraft.entries.length || !!targetProjectId)}
          canRunAction={!isLegacyHermes && controller.canLiveThreadSend && !needsApproval && (!!input.trim() || !!imageDraft.entries.length) && !busy}
          locked={controller.stopping || needsApproval || !controller.online}
          stopTitle="停止这次回复（已经完成的步骤会保留）"
          onStop={thread && id ? () => {
            void controller.stopRunning().then((ok) => { if (ok) toast("已停止"); }, fail);
          } : undefined}
          workflowSlot={
            row && (
              <WorkflowPicker
                key={attachmentKey}
                {...picker}
                emptyText={workflows?.error}
                manage={() => {
                  if (id) useWorkbench.setState({ pageNodeChoice: id });
                  if (onManageWorkflows && id) onManageWorkflows(id);
                  else window.dispatchEvent(new CustomEvent("syn:open-view", { detail: { view: "workflows" } }));
                }}
              />
            )
          }
          modelSlot={row ? <BotModelPicker key={row.key} node={row.node} bot={row.bot} className="gap-1 px-1.5" /> : undefined}
          permissionSlot={
            row && (
              <PermissionPicker
                value={controller.permissionValue}
                inherited={controller.permissionInherited}
                disabled={busy || !row}
                change={(mode) => {
                  void controller.changePermission(mode).catch(fail);
                }}
              />
            )
          }
          started={hasStarted}
          auxiliary={
            row && !hasStarted ? (
              <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                {botMemory?.data?.startupContext && (
                  <OpeningDocsPopover
                    ctx={botMemory.data.startupContext}
                    whoami={{ enabled: openingDocs.whoamiEnabled }}
                    agentsMd={{ enabled: openingDocs.agentsMdEnabled }}
                    busy={busy}
                    onToggleWhoami={(next) => setOpeningDoc({ whoamiEnabled: next })}
                    onToggleAgentsMd={(next) => setOpeningDoc({ agentsMdEnabled: next })}
                    onSetAll={setOpeningDocs}
                  />
                )}
                <span data-testid="composer-aux-project">项目：{botProject?.name ?? "默认工作区"}</span>
              </div>
            ) : undefined
          }
        />
      </div>
    </section>
  );
}
