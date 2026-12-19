import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { splitLegacyModelEffort } from "../../shared/modelIdentity";
import { DEFAULT_OPENING_DOCS, resolveDefaultOpeningDocs } from "../../shared/openingDocsDefaults";
import type {
  AcpEntryDescriptor,
  HandoffPreviewResponse,
  PermissionMode,
  ThreadRecord,
  TranscriptItem,
} from "../../shared/protocol";
import { clearComposerDraft, combinedText, useComposerEnhancements } from "../store/composerEnhancements";
import { setHandoffDraft, useHandoffDraft } from "../store/handoffDraft";
import { probeEntryModels } from "../store/modelProbe";
import { useWorkflows } from "../store/useWorkflows";
import {
  client,
  errorLabel,
  handoffThread,
  loadMemoryState,
  refreshModels,
  setThreadWorkflows,
  useNodeRead,
  useWorkbench,
} from "../store/workbenchStore";
import { AlertBanner, Btn, Modal } from "../ui";
import { AttachmentNoticeBar } from "./ChatCore/AttachmentNoticeBar";
import { ChatComposer } from "./ChatCore/ChatComposer";
import {
  DraftAttachmentChip,
  OpeningDocsPopover,
  clearDraftAttachments,
  noCatalogHint,
  restoreFailedThreadDraft,
  uploadAttachments,
  useImageDraft,
  type DraftAttachmentEntry,
} from "./ChatCore/ContextBadge";
import { ModelPicker } from "./ChatCore/ModelPicker";
import { PermissionPicker } from "./ChatCore/PermissionPicker";
import { WorkflowChips, WorkflowPicker } from "./ChatCore/WorkflowPicker";

function cleanupHandoffComposerKey(handoffComposerKey: string) {
  clearDraftAttachments(handoffComposerKey);
  clearComposerDraft(handoffComposerKey);
  setThreadWorkflows(handoffComposerKey, []);
}

export function HandoffComposer({
  nodeId,
  thread,
  entries,
  initialNote,
  disabled,
  close,
  onBusyChange,
  inModal = false,
  onManageWorkflows,
  onOpenGatewaySettings,
  onOpenModels,
}: {
  nodeId: string;
  thread: ThreadRecord;
  entries: AcpEntryDescriptor[];
  initialNote: string;
  disabled: boolean;
  close: () => void;
  onBusyChange?: (busy: boolean) => void;
  inModal?: boolean;
  onManageWorkflows?: (nodeId: string) => void;
  onOpenGatewaySettings?: () => void;
  onOpenModels?: () => void;
}) {
  const scope = nodeId + ":" + thread.threadId;
  const handoffComposerKey = "handoff:" + scope;
  const saved = useHandoffDraft(scope);
  useState(() => {
    if (!saved) clearComposerDraft(handoffComposerKey);
  });
  const installed = entries.filter((e) => e.installed);
  const initial = installed.find((e) => e.id !== thread.entryId) ?? installed[0];
  const [agent, setAgent] = useState(saved?.agent ?? initial?.id ?? "");
  const [model, setModel] = useState(saved?.model ?? initial?.defaultModelId ?? "");
  const [effort, setEffort] = useState(saved?.effort ?? "");
  const [note, setNote] = useState(saved?.note ?? initialNote);
  const [permissionMode, setPermissionMode] = useState<PermissionMode | null | undefined>(() =>
    saved?.permissionMode !== undefined ? saved.permissionMode : thread.permissionMode,
  );
  const [refs, setRefs] = useState<string[]>(() => saved?.referencedThreadIds ?? []);
  const openingDefaults = resolveDefaultOpeningDocs(DEFAULT_OPENING_DOCS);
  const [openingWhoamiEnabled, setOpeningWhoamiEnabled] = useState(openingDefaults.whoamiEnabled);
  const [openingAgentsMdEnabled, setOpeningAgentsMdEnabled] = useState(openingDefaults.agentsMdEnabled);
  const [busy, setBusy] = useState(false);
  const memoryVersion = useWorkbench((s) => s.memoryVersion);
  const handoffMemory = useNodeRead(
    nodeId,
    memoryVersion,
    useCallback((signal: AbortSignal) => loadMemoryState(nodeId, signal), [nodeId]),
  );
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  const key = useRef(saved?.requestId ?? "");
  const sending = useRef(false);
  const input = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    input.current?.focus();
  }, []);
  useEffect(() => {
    onBusyChange?.(busy);
  }, [busy, onBusyChange]);

  const imageDraft = useImageDraft(handoffComposerKey);
  const workflows = useWorkflows(nodeId);
  const storeWorkflowIds = useWorkbench((s) => s.selectedWorkflowIdsByKey[handoffComposerKey]);
  const selectedWorkflowIds = storeWorkflowIds ?? saved?.workflowIds ?? [];
  useEffect(() => {
    if (saved?.workflowIds?.length && storeWorkflowIds === undefined) {
      setThreadWorkflows(handoffComposerKey, saved.workflowIds);
    }
  }, [handoffComposerKey, saved?.workflowIds, storeWorkflowIds]);

  const composerEntry = useComposerEnhancements((s) => s.entries[handoffComposerKey]);
  const fragments = composerEntry?.fragments ?? [];
  const effectiveText = combinedText(note, fragments);
  const trimmedNote = effectiveText.trim();
  const hasFirstMessage = Boolean(trimmedNote || imageDraft.entries.length);
  const actionLabel = hasFirstMessage ? "交接并发送" : "确认交接";
  const actionTitle = hasFirstMessage ? "交接并发送首条消息（Enter）" : "确认交接（Enter）";
  const entry = installed.find((e) => e.id === agent);
  const [attempt, setAttempt] = useState(0);
  const [probeStatus, setProbeStatus] = useState("");
  const [serverPreview, setServerPreview] = useState<HandoffPreviewResponse | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const selected = useWorkbench((s) => s.selected);
  const storeItems = useWorkbench((s) => s.items);
  const botItems = useWorkbench((s) => s.botItemsByThread[`${nodeId}:${thread.threadId}`]);
  const snapshot = useWorkbench((s) => s.nodes[nodeId]?.snapshot);
  const project = snapshot?.projects.find((p) => p.projectId === thread.projectId);
  const inheritedPermissionMode =
    project?.defaultPermissionMode ??
    snapshot?.settings?.defaultPermissionMode ??
    project?.effectivePermissionMode ??
    (!thread.permissionMode ? thread.effectivePermissionMode : undefined);
  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    setServerPreview(null);
    setPreviewLoading(true);
    void (async () => {
      try {
        const remote = client(nodeId);
        if (typeof remote?.getHandoffPreview !== "function") return;
        const preview = await remote.getHandoffPreview(thread.threadId, undefined, controller.signal);
        if (active) setServerPreview(preview);
      } catch (err) {
        if (!controller.signal.aborted) {
          console.debug("[HandoffComposer] handoff-preview fallback:", err);
        }
      } finally {
        if (active) setPreviewLoading(false);
      }
    })();
    return () => {
      active = false;
      controller.abort();
    };
  }, [nodeId, thread.threadId]);
  const allItems = (
    selected?.nodeId === nodeId && selected.threadId === thread.threadId ? storeItems : (botItems ?? [])
  ).filter((i) => i.threadId === thread.threadId && !(i.type === "user" && i.hidden));
  const touchedFiles = snapshot?.touchedFilesByThread[thread.threadId] ?? [];
  const projectName = project?.name ?? thread.projectId;
  const clip = (value: string, max: number) => value.slice(0, max);
  const recentMessages = allItems
    .filter(
      (i): i is Extract<TranscriptItem, { type: "assistant" | "user" }> => i.type === "assistant" || i.type === "user",
    )
    .slice(-4);
  const excerpts = recentMessages.map((i) => `${i.type}: ${clip(i.text, 280)}`);
  const recentFiles = [...touchedFiles]
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    .slice(0, 6)
    .map((f) => clip(f.relPath, 100));
  const localPreviewText = [
    `引用对话 ${thread.threadId} · ${clip(thread.title, 120)} · 项目 ${clip(projectName, 120)} (${thread.projectId})`,
    "近期文件：" + (recentFiles.length ? recentFiles.join("、") : "无"),
    ...(excerpts.length ? excerpts : ["（暂无消息摘要）"]),
    `如需完整内容可调用 read_thread({ threadId: "${thread.threadId}" }) 或 syn threads read ${thread.threadId}`,
  ].join("\n");
  const contextPreviewText = serverPreview?.contextText ?? localPreviewText;

  useEffect(() => {
    if (!entry || entry.models.length) {
      setProbeStatus("");
      return;
    }
    let active = true;
    setProbeStatus("正在读取模型…");
    void probeEntryModels(nodeId, entry.id, attempt > 0)
      .then((result) => {
        if (active) setProbeStatus(result?.models.length ? "" : "这个智能体没有返回模型列表，将使用它的默认模型");
      })
      .catch((e) => {
        if (active) setProbeStatus("读取模型失败：" + errorLabel(e));
      });
    return () => {
      active = false;
    };
  }, [nodeId, entry?.id, entry?.models.length, attempt]);

  function persistDraft(
    patch: {
      note?: string;
      agent?: string;
      model?: string;
      effort?: string;
      permissionMode?: PermissionMode | null;
      referencedThreadIds?: string[];
      workflowIds?: string[];
      requestId?: string;
    } = {},
  ) {
    if (!saved) return;
    const nextEffort = patch.effort !== undefined ? patch.effort : effort;
    const nextPerm = patch.permissionMode !== undefined ? patch.permissionMode : permissionMode;
    const nextRefs = patch.referencedThreadIds ?? refs;
    const nextWorkflows = patch.workflowIds ?? selectedWorkflowIds;
    setHandoffDraft(scope, {
      sourceCommand: saved.sourceCommand,
      note: patch.note ?? note,
      agent: patch.agent ?? agent,
      model: patch.model ?? model,
      ...(nextEffort ? { effort: nextEffort } : {}),
      ...(nextPerm !== undefined ? { permissionMode: nextPerm } : {}),
      ...(nextRefs.length ? { referencedThreadIds: nextRefs } : {}),
      ...(nextWorkflows.length ? { workflowIds: nextWorkflows } : {}),
      ...(patch.requestId ? { requestId: patch.requestId } : {}),
    });
  }

  function cancel() {
    cleanupHandoffComposerKey(handoffComposerKey);
    if (saved?.sourceCommand) {
      restoreFailedThreadDraft({ draftKey: scope, failedText: saved.sourceCommand, silentToast: true });
    }
    close();
  }

  function choose(id: string, modelId: string, nextEffort?: string) {
    const cleanEffort = nextEffort ?? "";
    if (id !== agent || modelId !== model || cleanEffort !== effort) key.current = "";
    if (agent !== id) setAttempt(0);
    persistDraft({ agent: id, model: modelId, effort: cleanEffort });
    setError("");
    setAgent(id);
    setModel(modelId);
    setEffort(cleanEffort);
  }

  function updateNote(text: string) {
    key.current = "";
    setNote(text);
    setError("");
    persistDraft({ note: text });
  }

  function updateRefs(nextRefs: string[]) {
    key.current = "";
    setError("");
    setRefs(nextRefs);
    persistDraft({ referencedThreadIds: nextRefs });
  }

  function updateWorkflows(nextIds: string[]) {
    key.current = "";
    setError("");
    setThreadWorkflows(handoffComposerKey, nextIds);
    persistDraft({ workflowIds: nextIds });
  }

  function updatePermissionMode(nextMode: PermissionMode) {
    if (nextMode !== permissionMode) key.current = "";
    setError("");
    setPermissionMode(nextMode);
    persistDraft({ permissionMode: nextMode });
  }

  function handleAddFiles(files: File[]) {
    key.current = "";
    setError("");
    imageDraft.add(files);
  }

  function handleRemoveEntry(target: DraftAttachmentEntry) {
    key.current = "";
    setError("");
    imageDraft.removeEntry(target);
  }

  function handleRestoreEntries(entriesList: DraftAttachmentEntry[]) {
    key.current = "";
    setError("");
    imageDraft.setEntries(entriesList);
  }

  async function handleRefresh(targetEntryId: string) {
    setRefreshing(true);
    try {
      const r = await refreshModels(nodeId, targetEntryId);
      if (!r?.models.length) toast(noCatalogHint);
      else toast.success("已刷新模型清单");
    } catch (e) {
      toast.error(errorLabel(e));
    } finally {
      setRefreshing(false);
    }
  }

  const workflowPicker = {
    items: workflows?.data?.items ?? [],
    ids: selectedWorkflowIds,
    disabled: disabled || busy,
    change: updateWorkflows,
  };

  async function submit(textOverride?: string) {
    if (busy || disabled || !entry || sending.current) return;
    sending.current = true;
    key.current ||= crypto.randomUUID();
    persistDraft({ requestId: key.current });
    setBusy(true);
    setError("");
    try {
      const finalTrimmed = (textOverride ?? effectiveText).trim();
      const activePersistentBot =
        thread.originKind === "bot" && thread.botId
          ? snapshot?.bots.find(
              (b) => b.botId === thread.botId && b.mode === "persistent" && b.activeThreadId === thread.threadId,
            )
          : undefined;
      const fallbackUserProject =
        project?.isSystem && !activePersistentBot
          ? (snapshot?.projects.find((p) => !p.isSystem && !p.archived) ??
            snapshot?.projects.find((p) => !p.isSystem))
          : undefined;
      const uploadProjectId = fallbackUserProject?.projectId ?? thread.projectId;
      const uploadThreadId = fallbackUserProject ? undefined : thread.threadId;
      const uploaded = imageDraft.entries.length
        ? await uploadAttachments(nodeId, uploadProjectId, uploadThreadId, imageDraft.entries)
        : undefined;

      const parsed = splitLegacyModelEffort(model);
      type Effort = NonNullable<Parameters<typeof handoffThread>[1]>["reasoningEffort"];
      const selectedEffort = effort || parsed.effort;
      const reasoningEffort =
        selectedEffort && selectedEffort.toLowerCase() !== "default" ? (selectedEffort as Effort) : undefined;
      await handoffThread(
        thread.threadId,
        {
          agentId: agent,
          modelId: parsed.modelId || model || undefined,
          ...(reasoningEffort ? { reasoningEffort } : {}),
          ...(finalTrimmed
            ? finalTrimmed.length <= 2000
              ? { note: finalTrimmed }
              : { firstMessage: finalTrimmed }
            : {}),
          ...(permissionMode !== undefined ? { permissionMode } : {}),
          ...(selectedWorkflowIds.length ? { workflowIds: selectedWorkflowIds } : {}),
          openingDocs: { whoamiEnabled: openingWhoamiEnabled, agentsMdEnabled: openingAgentsMdEnabled },
          ...(refs.length ? { referencedThreadIds: refs } : {}),
          ...(uploaded?.length ? { attachments: uploaded } : {}),
          autoSendFirstMessage: true,
        },
        key.current,
      );
      cleanupHandoffComposerKey(handoffComposerKey);
      close();
    } catch (e) {
      setError(errorLabel(e));
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  return (
    <div className="grid gap-2.5">
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className={inModal ? "text-muted-foreground" : "font-medium"}>
          {inModal ? "新开接手对话 · 保留原对话记录与未发草稿" : "换智能体继续 · 新开对话，保留原记录"}
        </span>
        <Btn size="xs" variant="outline" disabled={busy} onClick={cancel}>
          取消交接
        </Btn>
      </div>
      <details data-testid="handoff-context-preview" className="rounded-lg border bg-background/50 px-3 py-2 text-xs">
        <summary className="cursor-pointer select-none text-muted-foreground hover:text-foreground">
          {serverPreview
            ? `将携带的上下文预览（${serverPreview.userPromptCount} 条老板原话${serverPreview.hasLastAssistantReply ? " · 含上轮回复" : ""} · ${serverPreview.touchedFileCount} 个改动文件 · 约 ${contextPreviewText.length} 字${serverPreview.truncated ? " · 已按预算截断" : ""}）`
            : previewLoading
              ? `将携带的上下文预览（正在加载完整历史… · ${recentFiles.length} 个改动文件 · 约 ${contextPreviewText.length} 字）`
              : `将携带的上下文预览（最近 ${recentMessages.length} 条消息摘要 · ${recentFiles.length} 个改动文件 · 约 ${contextPreviewText.length} 字）`}
        </summary>
        <div className="mt-2 space-y-2 border-t pt-2">
          {!serverPreview && recentFiles.length > 0 && (
            <div>
              <div className="mb-1 text-[11px] font-medium text-muted-foreground">改动文件（{recentFiles.length}）</div>
              <ul className="space-y-0.5 font-mono text-[11px] text-foreground/85">
                {recentFiles.map((file) => (
                  <li key={file} className="truncate">
                    {file}
                  </li>
                ))}
              </ul>
            </div>
          )}
          <div>
            <div className="mb-1 text-[11px] font-medium text-muted-foreground">将传递给新智能体的上下文摘要</div>
            <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md bg-accent/40 p-2 font-mono text-[11px] leading-relaxed text-foreground/90">
              {contextPreviewText}
            </pre>
          </div>
        </div>
      </details>
      {probeStatus && (
        <div role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
          {probeStatus}
          {probeStatus !== "正在读取模型…" && (
            <Btn size="xs" onClick={() => setAttempt((n) => n + 1)}>
              重新读取模型
            </Btn>
          )}
        </div>
      )}
      {error && (
        <AlertBanner variant="error" compact>
          {error}
        </AlertBanner>
      )}
      <ChatComposer
        inputRef={input}
        draftKey={handoffComposerKey}
        historyItems={[]}
        value={note}
        onChange={updateNote}
        onImages={handleAddFiles}
        onDropFiles={handleAddFiles}
        draftAttachments={imageDraft.entries}
        onRestoreAttachments={handleRestoreEntries}
        above={
          <>
            {imageDraft.entries.map((item, i) => (
              <DraftAttachmentChip
                key={i}
                entry={item}
                nodeId={nodeId}
                projectId={thread.projectId}
                threadId={thread.threadId}
                remove={() => handleRemoveEntry(item)}
              />
            ))}
            <AttachmentNoticeBar notice={imageDraft.notice} onDismiss={imageDraft.clearNotice} />
            <WorkflowChips {...workflowPicker} />
          </>
        }
        mentions={
          snapshot
            ? {
                snapshot,
                nodeId,
                projectId: thread.projectId,
                threadId: thread.threadId,
                refs,
                workflows: workflowPicker.items,
                workflowIds: workflowPicker.ids,
                onChangeWorkflows: workflowPicker.change,
                changeRefs: updateRefs,
                command: (name) => updateNote(`/${name} `),
              }
            : undefined
        }
        ariaLabel="给接手智能体的首条消息（可选）"
        placeholder="输入任何事，@ 引用文件或对话，/ 命令"
        sendTitle={actionTitle}
        sendLabel={actionLabel}
        canSend={!!entry}
        locked={disabled || busy}
        readOnly={busy}
        busy={busy}
        onSend={({ textOverride }) => void submit(textOverride)}
        workflowSlot={
          <WorkflowPicker
            key={handoffComposerKey}
            {...workflowPicker}
            emptyText={workflows?.error}
            manage={() => onManageWorkflows?.(nodeId)}
          />
        }
        modelSlot={
          <ModelPicker
            entries={installed}
            entryId={agent}
            modelId={model}
            effort={effort}
            disabled={busy}
            refreshing={refreshing}
            onSelect={choose}
            onRefreshEntry={handleRefresh}
            onOpenGatewaySettings={onOpenGatewaySettings}
            onOpenModels={onOpenModels}
          />
        }
        permissionSlot={
          <PermissionPicker
            value={permissionMode}
            inherited={inheritedPermissionMode}
            disabled={busy}
            change={updatePermissionMode}
          />
        }
        auxiliary={
          handoffMemory?.data?.startupContext ? (
            <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
              <OpeningDocsPopover
                ctx={handoffMemory.data.startupContext}
                whoami={{ enabled: openingWhoamiEnabled }}
                agentsMd={{ enabled: openingAgentsMdEnabled }}
                busy={busy}
                onToggleWhoami={setOpeningWhoamiEnabled}
                onToggleAgentsMd={setOpeningAgentsMdEnabled}
                onSetAll={(enabled) => { setOpeningWhoamiEnabled(enabled); setOpeningAgentsMdEnabled(enabled); }}
              />
            </div>
          ) : undefined
        }
      />
    </div>
  );
}

export function HandoffModal({
  open,
  nodeId,
  thread,
  entries,
  initialNote,
  disabled,
  close,
  onManageWorkflows,
  onOpenGatewaySettings,
  onOpenModels,
}: {
  open: boolean;
  nodeId: string;
  thread: ThreadRecord;
  entries: AcpEntryDescriptor[];
  initialNote: string;
  disabled: boolean;
  close: () => void;
  onManageWorkflows?: (nodeId: string) => void;
  onOpenGatewaySettings?: () => void;
  onOpenModels?: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const scope = nodeId + ":" + thread.threadId;
  const saved = useHandoffDraft(scope);
  useEffect(() => {
    if (!open) setBusy(false);
  }, [open]);
  function handleClose() {
    if (busy) return;
    cleanupHandoffComposerKey("handoff:" + scope);
    if (saved?.sourceCommand) {
      restoreFailedThreadDraft({ draftKey: scope, failedText: saved.sourceCommand, silentToast: true });
    }
    close();
  }
  return (
    <Modal open={open} onClose={handleClose} title="换智能体继续" wide>
      {open && (
        <HandoffComposer
          key={scope}
          nodeId={nodeId}
          thread={thread}
          entries={entries}
          initialNote={initialNote}
          disabled={disabled}
          close={close}
          onBusyChange={setBusy}
          inModal
          onManageWorkflows={onManageWorkflows}
          onOpenGatewaySettings={onOpenGatewaySettings}
          onOpenModels={onOpenModels}
        />
      )}
    </Modal>
  );
}
