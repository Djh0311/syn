import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { Sparkles } from "lucide-react";
import { toast } from "sonner";
import { RemoteHttpError } from "../../../shared/remoteClient";
import { splitLegacyModelEffort } from "../../../shared/modelIdentity";
import { redactSecrets } from "../../../shared/redaction";
import { normalizeBrandId } from "../../../shared/brandCatalog";
import { resolveDefaultOpeningDocs } from "../../../shared/openingDocsDefaults";
import { attachmentDisplayName, type KernelSnapshot } from "../../../shared/protocol";
import { flattenSelectOptionsForUi } from "../../widgets/ChatCore/AcpConfigOptionsBar";
import { AlertBanner } from "../../ui/AlertBanner";
import { ChatComposer } from "../../widgets/ChatCore/ChatComposer";
import { AttachmentNoticeBar } from "../../widgets/ChatCore/AttachmentNoticeBar";
import {
  ChatHeaderShell,
  ComposerWithSideAction,
  DraftAttachmentChip,
  OpeningDocsPopover,
  TerminalToggle,
  clearDraftAttachments,
  deriveThreadTitle,
  enableModelsHint,
  floatingBodyReserve,
  getDraftAttachments,
  noCatalogHint,
  restoreFailedThreadDraft,
  restoreMergedDraftAttachments,
  uploadAttachments,
  useImageDraft,
  type Files,
} from "../../widgets/ChatCore/ContextBadge";
import { clearComposerDraft, draftChatScopeKey, restoreFailedDraftChat } from "../../store/composerEnhancements";
import { ModelPicker, hasPrebakedEffortModelId, splitPickerModelEffort } from "../../widgets/ChatCore/ModelPicker";
import { PermissionPicker } from "../../widgets/ChatCore/PermissionPicker";
import { Btn, Dot, RightPanelContext, SelectMenu, cn, isWindowsDesktop, useLeftTitlebarInset, useTitlebarInset } from "../../ui";
import { chatComposerWidthClass, chatWidthModeAttr } from "../../widgets/ChatCore/chatLayoutWidth";
import { WorkflowChips, WorkflowPicker } from "../../widgets/ChatCore/WorkflowPicker";
import { probeEntryModels } from "../../store/modelProbe";
import { useWorkflows } from "../../store/useWorkflows";
import {
  clearDraftChat,
  createThread,
  draftDefaults,
  errorLabel,
  getNavigationGeneration,
  isEntryModelAvailable,
  isPoisonedDoubleEffortModelId,
  loadMemoryState,
  refreshModels,
  sanitizePoisonedModelId,
  saveLastModelChoice,
  selectThread,
  sendMessageToNode,
  setThreadConfigOption,
  setThreadDraft,
  setThreadReferences,
  setThreadWorkflows,
  startNewChat,
  statusColor,
  statusLabel,
  updateBot,
  updateDraftChat,
  updateThread,
  useNodeRead,
  useWorkbench,
  type DraftChat,
} from "../../store/workbenchStore";
import { AGY_EFFORT_CACHE_LOSS_TOAST, extractEffortLevel, isEffortConfigOptionId, shouldWarnAgyEffortCacheLoss } from "../../store/agyEffortHint";

type InteractiveConfigOption = Extract<
  NonNullable<NonNullable<KernelSnapshot["threadRuntimeByThread"]>[string]["configOptions"]>[number],
  { interactive: true }
>;

export function resolveLiveModelEntries(
  entries: KernelSnapshot["entries"],
  thread: KernelSnapshot["threads"][number],
  runtime?: NonNullable<KernelSnapshot["threadRuntimeByThread"]>[string],
) {
  const liveModelOption = runtime?.configOptions?.find(
    (o): o is InteractiveConfigOption => o.interactive && (o.category === "model" || o.id === "model"),
  );
  const liveEffortOption = runtime?.configOptions?.find(
    (o): o is InteractiveConfigOption => o.interactive && isEffortConfigOptionId(o.id, o.category),
  );
  const hasActiveSessionForLiveModels = Boolean(
    thread.acpSessionId && thread.status !== "error" && thread.status !== "load_error",
  );
  const activeEntryForLive =
    entries.find((e) => e.id === thread.entryId) ??
    entries.find((e) => normalizeBrandId(e.id) === normalizeBrandId(thread.entryId));
  const entryHasPrebakedVariants = Boolean(
    activeEntryForLive?.models.some((m) => Boolean(m.variantEffort || hasPrebakedEffortModelId(m.modelId))),
  );
  const liveModelChoices = liveModelOption && thread.entryId !== "lenny" && hasActiveSessionForLiveModels ? flattenSelectOptionsForUi(liveModelOption) : [];
  const liveEffortChoices = liveEffortOption ? flattenSelectOptionsForUi(liveEffortOption) : [];
  const activeModelId = thread.entryId !== "lenny" && hasActiveSessionForLiveModels && liveModelOption?.currentValue
    ? liveModelOption.currentValue : thread.modelId || activeEntryForLive?.defaultModelId || activeEntryForLive?.models[0]?.modelId;
  const activeModelDesc = activeModelId ? activeEntryForLive?.models.find((m) => m.modelId === activeModelId) : undefined;
  const projectedLiveEffortOnActive = Boolean(
    !entryHasPrebakedVariants && liveEffortChoices.length && liveModelOption?.currentValue && liveModelChoices.some((c) => c.value === liveModelOption.currentValue),
  );
  const absorbEffortInModelPicker = Boolean(
    liveEffortOption && (entryHasPrebakedVariants || activeModelDesc?.efforts?.length || projectedLiveEffortOnActive || !hasActiveSessionForLiveModels),
  );
  // Keep the backend-curated model catalog as the single source of truth;
  // never replace or expand e.models with raw unfiltered runtime.configOptions.
  const entriesWithLiveModels =
    liveModelOption && liveModelChoices.length
      ? entries.map((e) => {
          if (e.id !== thread.entryId) return e;
          const liveCurrent = liveModelOption.currentValue;
          const hasMatchingCuratedModel = Boolean(
            liveCurrent && e.models.some((m) => m.modelId === liveCurrent || m.familyId === liveCurrent),
          );
          if (entryHasPrebakedVariants || !liveEffortChoices.length) {
            return hasMatchingCuratedModel
              ? { ...e, defaultModelId: liveCurrent || e.defaultModelId }
              : e;
          }
          // Project liveEffortOption only onto the currently active curated model (F-038).
          return {
            ...e,
            ...(hasMatchingCuratedModel ? { defaultModelId: liveCurrent || e.defaultModelId } : {}),
            models: e.models.map((existing) => {
              const isActive = existing.modelId === liveCurrent;
              if (!isActive || existing.efforts?.length) return existing;
              return {
                ...existing,
                efforts: liveEffortChoices.map((o) => o.value),
                ...(liveEffortOption?.currentValue ? { defaultEffort: liveEffortOption.currentValue } : {}),
              };
            }),
          };
        })
      : entries;

  return {
    liveModelOption,
    liveEffortOption,
    hasActiveSessionForLiveModels,
    activeEntryForLive,
    absorbEffortInModelPicker,
    entriesWithLiveModels,
  };
}

export const threadRunStartCache = new Map<string, number>();

export function resolveRunStartTimestamp(
  threadKey: string,
  serverIso?: string | null,
  lastUserCreatedAt?: string | null,
): number {
  const serverTs = serverIso ? Date.parse(serverIso) : NaN;
  if (Number.isFinite(serverTs)) {
    threadRunStartCache.set(threadKey, serverTs);
    return serverTs;
  }
  const cached = threadRunStartCache.get(threadKey);
  if (cached !== undefined) return cached;
  const userTs = lastUserCreatedAt ? Date.parse(lastUserCreatedAt) : NaN;
  const started = Number.isFinite(userTs) ? userTs : Date.now();
  threadRunStartCache.set(threadKey, started);
  return started;
}

export function applyActiveThreadModelSelect(params: {
  nodeId: string;
  thread: KernelSnapshot["threads"][number];
  bot?: KernelSnapshot["bots"][number];
  entryId?: string;
  model: string;
  runtime?: NonNullable<KernelSnapshot["threadRuntimeByThread"]>[string];
  liveModelOption?: InteractiveConfigOption;
  liveEffortOption?: InteractiveConfigOption;
  hasActiveSessionForLiveModels: boolean;
  activeEntryForLive?: KernelSnapshot["entries"][number];
  hasStarted: boolean;
  running: boolean;
  online: boolean;
  nextEntryId: string;
  nextModelId: string;
  nextEffort?: string;
  setEntry: (id: string) => void;
  setModel: (fn: string | ((cur: string | undefined) => string | undefined)) => void;
  setEffortChoice: (effort: string | undefined) => void;
}) {
  const {
    nodeId,
    thread,
    bot,
    entryId,
    model,
    runtime,
    liveModelOption,
    liveEffortOption,
    hasActiveSessionForLiveModels,
    activeEntryForLive,
    hasStarted,
    running,
    online,
    nextEntryId,
    nextModelId,
    nextEffort,
    setEntry,
    setModel,
    setEffortChoice,
  } = params;
  const { threadId } = thread;
  const cleanModelId = sanitizePoisonedModelId(nextModelId);
  saveLastModelChoice(nextEntryId, cleanModelId, nodeId);
  const entryChanged = nextEntryId !== (entryId ?? thread.entryId);
  if (!entryChanged) {
    const activeEntryId = entryId ?? thread.entryId;
    const effectivePrevModel = model || thread.modelId || activeEntryForLive?.defaultModelId;
    const currentDesc = activeEntryForLive?.models.find((m) => m.modelId === effectivePrevModel);
    const nextDesc = activeEntryForLive?.models.find((m) => m.modelId === cleanModelId);
    const switchedModelFamily = Boolean(currentDesc?.familyId && nextDesc?.familyId && currentDesc.familyId !== nextDesc.familyId);
    const prevEffort = liveEffortOption?.currentValue ?? currentDesc?.variantEffort ?? extractEffortLevel(effectivePrevModel);
    const nextEffortNorm = nextEffort ?? nextDesc?.variantEffort ?? extractEffortLevel(cleanModelId);
    if (
      !switchedModelFamily &&
      shouldWarnAgyEffortCacheLoss({ entryId: activeEntryId, hasActiveSession: hasStarted, prevEffort, nextEffort: nextEffortNorm })
    ) {
      toast.info(AGY_EFFORT_CACHE_LOSS_TOAST.title, {
        id: AGY_EFFORT_CACHE_LOSS_TOAST.id,
        description: AGY_EFFORT_CACHE_LOSS_TOAST.description,
      });
    }
  }
  if (entryChanged) setEntry(nextEntryId);
  setModel(cleanModelId);
  setEffortChoice(nextEffort);
  const toEffortPatch = (cur?: string | null) =>
    nextEffort ? { effort: nextEffort } : cur != null ? { effort: null } : {};
  if (!entryChanged && cleanModelId && (liveModelOption || liveEffortOption) && hasActiveSessionForLiveModels && !running && online && !thread.archived) {
    const matchedDesc = activeEntryForLive?.models.find((m) => m.modelId === cleanModelId);
    const splitBracket = splitPickerModelEffort(cleanModelId);
    const liveChoices = liveModelOption ? flattenSelectOptionsForUi(liveModelOption) : [];
    const exactLiveChoice = liveChoices.some((c) => c.value === cleanModelId);
    const splitFamily = !liveModelOption ? undefined
      : exactLiveChoice ? cleanModelId
      : matchedDesc?.familyId && liveChoices.some((c) => c.value === matchedDesc.familyId) ? matchedDesc.familyId
      : splitBracket.effort && liveChoices.some((c) => c.value === splitBracket.modelId) ? splitBracket.modelId
      : undefined;
    const splitEffort = nextEffort?.toLowerCase() ?? (exactLiveChoice ? undefined : matchedDesc?.variantEffort?.toLowerCase() ?? splitBracket.effort);
    const hasLiveEffort = Boolean(
      !splitFamily && cleanModelId === thread.modelId && liveEffortOption && splitEffort &&
        flattenSelectOptionsForUi(liveEffortOption).some((c) => c.value.toLowerCase() === splitEffort),
    );
    if (splitFamily || hasLiveEffort) {
      const requestModel = cleanModelId;
      return (async () => {
        let latestOptions = runtime?.configOptions;
        let confirmedEffort: string | undefined;
        if (splitFamily && liveModelOption && splitFamily !== liveModelOption.currentValue) {
          const res = await setThreadConfigOption(nodeId, threadId, liveModelOption.id, splitFamily);
          latestOptions = res.runtime?.configOptions ?? latestOptions;
          const actual = latestOptions?.find(o => o.id === liveModelOption.id);
          if (actual?.interactive && actual.currentValue !== splitFamily && actual.currentValue !== cleanModelId) {
            throw new Error("智能体返回了其他模型，已显示实际选择");
          }
        }
        if (splitEffort) {
          const freshEffortOpt = latestOptions?.find(
            (o): o is InteractiveConfigOption => o.interactive && isEffortConfigOptionId(o.id, o.category),
          );
          const targetEffort = freshEffortOpt && flattenSelectOptionsForUi(freshEffortOpt).find((c) => c.value.toLowerCase() === splitEffort)?.value;
          if (freshEffortOpt && targetEffort && freshEffortOpt.currentValue !== targetEffort) {
            const effortRes = await setThreadConfigOption(nodeId, threadId, freshEffortOpt.id, targetEffort);
            latestOptions = effortRes.runtime?.configOptions ?? latestOptions;
            confirmedEffort =
              effortRes.runtime?.configOptions?.find((o): o is InteractiveConfigOption => o.interactive && isEffortConfigOptionId(o.id, o.category))?.currentValue ??
              effortRes.thread?.effort ??
              undefined;
            if (confirmedEffort && confirmedEffort.toLowerCase() !== splitEffort && confirmedEffort !== freshEffortOpt.currentValue) {
              throw new Error("智能体返回了其他思考档位，已显示实际值");
            }
          }
        }
        if (requestModel !== thread.modelId || nextEffort !== (thread.effort ?? undefined)) {
          const updated = await updateThread(nodeId, threadId, { modelId: requestModel, ...toEffortPatch(thread.effort) });
          confirmedEffort = confirmedEffort ?? updated?.effort ?? undefined;
        }
        if (bot) {
          await updateBot(nodeId, bot.botId, { modelId: requestModel || null, ...toEffortPatch(bot.effort) }).catch((e) => toast.error(errorLabel(e)));
        }
        const snap = useWorkbench.getState().nodes[nodeId]?.snapshot;
        const normNext = nextEffort?.toLowerCase();
        const liveOpt = snap?.threadRuntimeByThread?.[threadId]?.configOptions?.find(
          (o): o is InteractiveConfigOption => o.interactive && isEffortConfigOptionId(o.id, o.category),
        );
        const liveEffortVal = liveOpt?.currentValue ?? snap?.threads.find((t) => t.threadId === threadId)?.effort;
        const synced = snap ? (normNext ? liveEffortVal?.toLowerCase() === normNext : !liveEffortVal) : Boolean(!normNext || confirmedEffort?.toLowerCase() === normNext);
        if (synced) setEffortChoice(undefined);
      })()
        .catch((e) => {
          toast.error(errorLabel(e));
          setEffortChoice(undefined);
        })
        .finally(() => {
          setModel((current) => (current === requestModel ? undefined : current));
        });
    }
  }
  if (!entryChanged && !running && online && !thread.archived) {
    return updateThread(nodeId, threadId, { modelId: cleanModelId || null, ...toEffortPatch(thread.effort) })
      .then(() => {
        if (bot) void updateBot(nodeId, bot.botId, { modelId: cleanModelId || null, ...toEffortPatch(bot.effort) }).catch((e) => toast.error(errorLabel(e)));
      })
      .catch((e) => {
        toast.error(errorLabel(e));
        setEffortChoice(undefined);
        setModel(current => current === cleanModelId ? undefined : current);
      });
  }
  if ((entryChanged || !cleanModelId) && thread.modelId && !running) {
    return updateThread(nodeId, threadId, { modelId: null, ...toEffortPatch(thread.effort) }).catch((e) => toast.error(errorLabel(e)));
  }
}

export function DraftChatView({
  draft,
  toggleTerminal,
  terminalOpen,
  onOpenGatewaySettings,
  onOpenModels,
  onManageWorkflows,
}: {
  draft: DraftChat;
  toggleTerminal?: () => void;
  terminalOpen?: boolean;
  onManageWorkflows?: (nodeId: string) => void;
  onOpenGatewaySettings?: () => void;
  onOpenModels?: () => void;
}) {
  const nodes = useWorkbench((s) => s.nodes);
  const onlineNodes = Object.values(nodes).filter((n) => n.status === "online" && n.snapshot);
  const allProjects = onlineNodes.flatMap((n) =>
    (n.snapshot?.projects ?? [])
      .filter((p) => !p.isSystem && !p.archived)
      .map((p) => ({
        key: `${n.config.nodeId}::${p.projectId}`,
        nodeId: n.config.nodeId,
        nodeLabel: n.config.label,
        projectId: p.projectId,
        name: p.name,
      })),
  );
  const currentProjectKey = `${draft.nodeId}::${draft.projectId}`;
  // Never silently switch to another machine when the draft's bound node is temporarily reconnecting/offline (H-P1-4).
  const boundNode = nodes[draft.nodeId];
  const boundProject = boundNode?.snapshot?.projects
    .filter((p) => !p.isSystem && !p.archived)
    .find((p) => p.projectId === draft.projectId);
  const currentProject = allProjects.find((p) => p.key === currentProjectKey);
  const node = boundNode;
  const snap = node?.snapshot;
  const online = node?.status === "online";

  const entries = snap?.entries ?? [];
  const entry = entries.find((e) => e.id === draft.entryId) ?? entries.find((e) => e.installed) ?? entries[0];

  useEffect(() => {
    if (!snap) return;
    if (draft.modelId && isPoisonedDoubleEffortModelId(draft.modelId)) {
      const cleaned = sanitizePoisonedModelId(draft.modelId);
      const nextModelId =
        cleaned && (!entry?.models.length || isEntryModelAvailable(entry, cleaned))
          ? cleaned
          : draftDefaults(
              snap,
              snap.threads.find((t) => t.threadId === useWorkbench.getState().selected?.threadId)?.entryId,
              draft.entryId,
              draft.nodeId,
            ).modelId;
      updateDraftChat({ modelId: nextModelId });
      return;
    }
    if (draft.modelPicked && draft.modelId) return;
    const defaults = draftDefaults(
      snap,
      snap.threads.find((t) => t.threadId === useWorkbench.getState().selected?.threadId)?.entryId,
      draft.modelPicked ? draft.entryId : undefined,
      draft.nodeId,
    );
    if (defaults.entryId !== draft.entryId || defaults.modelId !== draft.modelId) updateDraftChat(defaults);
  }, [snap?.entries, snap?.settings, entry, draft.modelPicked, draft.modelId, draft.entryId, draft.draftId, draft.nodeId]);

  const text = draft.text ?? "";
  const openingDocs = resolveDefaultOpeningDocs({
    whoamiEnabled: draft.openingWhoamiEnabled ?? draft.contextEnabled,
    agentsMdEnabled: draft.openingAgentsMdEnabled,
  });
  const openingWhoamiEnabled = openingDocs.whoamiEnabled;
  const openingAgentsMdEnabled = openingDocs.agentsMdEnabled;
  const [busy, setBusy] = useState(false);
  const [selectedEffort, setSelectedEffort] = useState<string>(() => draft.effort ?? splitPickerModelEffort(draft.modelId ?? "").effort ?? "");
  useEffect(() => { setSelectedEffort(draft.effort ?? splitPickerModelEffort(draft.modelId ?? "").effort ?? ""); }, [draft.draftId]);
  const effectiveEffort = (draft.effort !== undefined ? draft.effort : selectedEffort) || undefined;
  const workflows = useWorkflows(draft.nodeId);
  const picker = {
    items: workflows?.data?.items ?? [],
    ids: draft.workflowIds ?? [],
    disabled: busy || !online,
    change: (workflowIds: string[]) => updateDraftChat({ workflowIds }),
  };

  const [refreshing, setRefreshing] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const titlebarInset = useTitlebarInset();
  const leftInset = useLeftTitlebarInset();
  const rightPanel = useContext(RightPanelContext);

  const memoryVersion = useWorkbench((s) => s.memoryVersion);
  const draftMemory = useNodeRead(
    online && node ? node.config.nodeId : "",
    memoryVersion,
    useCallback((signal: AbortSignal) => loadMemoryState(node!.config.nodeId, signal), [node?.config.nodeId]),
  );

  useEffect(() => {
    textareaRef.current?.focus();
  }, [draft.projectId, draft.nodeId]);

  useEffect(() => {
    if (!online || !node || !entry?.installed || entry.models.length) return;
    void probeEntryModels(node.config.nodeId, entry.id).catch((e) => toast.error(errorLabel(e)));
  }, [online, node?.config.nodeId, entry?.id, entry?.installed, entry?.models.length]);

  const baseOfModel = (m: string) => splitLegacyModelEffort(m ?? "").modelId;
  const sanitizedDraftModelId = sanitizePoisonedModelId(draft.modelId);
  const draftModelPoisonedAndMissing = Boolean(
    draft.modelId &&
      isPoisonedDoubleEffortModelId(draft.modelId) &&
      entry?.models.length &&
      !isEntryModelAvailable(entry, sanitizedDraftModelId),
  );
  const modelId =
    draftModelPoisonedAndMissing ||
    (entry?.managedCatalog &&
      sanitizedDraftModelId &&
      !entry.models.some((m) => m.modelId === sanitizedDraftModelId || m.modelId === baseOfModel(sanitizedDraftModelId)))
      ? ""
      : sanitizedDraftModelId;

  function newDraft() {
    if (!busy && currentProject) {
      clearComposerDraft(draftKey);
      imageDraft.clear();
      startNewChat({ ...currentProject, fresh: true });
    }
  }
  const draftKey = draftChatScopeKey(draft);
  const imageDraft = useImageDraft(draftKey);
  const [creationError, setCreationError] = useState("");
  useEffect(() => { setCreationError(""); }, [draft.draftId, draft.nodeId, draft.projectId]);

  async function send(textOverride?: string) {
    const body = textOverride ?? text;
    const trimmed = body.trim();
    if (trimmed === "/new") {
      newDraft();
      return;
    }
    if ((!trimmed && !imageDraft.entries.length) || !online || !node || !currentProject || !entry?.installed || busy) return;
    if (entry.managedCatalog && !entry.models.length) {
      toast.error(enableModelsHint);
      return;
    }
    const failedDraftText = trimmed ? body : "";
    const submittedWorkflowIds = [...picker.ids];
    const submittedRefIds = [...(draft.referencedThreadIds ?? [])];
    const submittedAttachments = [...imageDraft.entries];
    const submittedDraftSnapshot: DraftChat = { ...draft };
    const submittedDraftId = draft.draftId;
    const targetNodeId = currentProject.nodeId;
    const targetProjectId = currentProject.projectId;
    setBusy(true);
    setCreationError("");
    const generation = getNavigationGeneration();
    clearComposerDraft(draftKey);
    imageDraft.clear();
    updateDraftChat({ text: "", workflowIds: [], referencedThreadIds: [] });
    useWorkbench.setState((s) => (
      s.savedDraftChat?.nodeId === targetNodeId && s.savedDraftChat?.projectId === targetProjectId && s.savedDraftChat?.draftId === submittedDraftId
        ? { savedDraftChat: undefined }
        : {}
    ));
    function openCreatedThread(id: string) {
      if (getNavigationGeneration() !== generation) return;
      clearDraftChat();
      void selectThread(targetNodeId, id).catch((e) => toast.error(errorLabel(e)));
    }
    let createdThreadId: string | undefined;
    let uploadedAttachments: Files | undefined;
    try {
      const firstAttachmentName = submittedAttachments[0]?.kind === "file"
        ? submittedAttachments[0].file.name
        : submittedAttachments[0] ? attachmentDisplayName(submittedAttachments[0].attachment) : undefined;
      const created = await createThread(
        targetNodeId,
        {
          projectId: targetProjectId,
          useWorktree: !!draft.useWorktree,
          entryId: entry.id,
          modelId: modelId || undefined,
          ...(effectiveEffort ? { effort: effectiveEffort } : {}),
          permissionMode: draft.permissionMode ?? null,
          openingDocs: { whoamiEnabled: openingWhoamiEnabled, agentsMdEnabled: openingAgentsMdEnabled },
          title: deriveThreadTitle(trimmed || firstAttachmentName || "附件"),
        },
        { select: false },
      );
      if (!created) throw new Error("机器连接已中断");
      createdThreadId = created.threadId;
      const newDraftKey = targetNodeId + ":" + created.threadId;
      setThreadDraft(newDraftKey, "");
      clearComposerDraft(newDraftKey);
      clearComposerDraft(draftKey);
      // Kick off sendMessageToNode BEFORE selecting thread so sendingThreads[key] is immediately true on ChatView mount.
      const extras: [string[]?, string[]?, Files?] = [];
      if (submittedAttachments.length) {
        uploadedAttachments = await uploadAttachments(targetNodeId, targetProjectId, created.threadId, submittedAttachments);
        extras[2] = uploadedAttachments;
      }
      if (submittedWorkflowIds.length) extras[0] = submittedWorkflowIds;
      if (submittedRefIds.length) extras[1] = submittedRefIds;
      const sendingPromise = sendMessageToNode(
        targetNodeId,
        created.threadId,
        failedDraftText,
        entry.id,
        // The new thread already owns the selected model. Match its composer on an image retry.
        extras[2] ? undefined : modelId || undefined,
        extras[0],
        extras[1],
        extras[2],
        undefined,
        effectiveEffort,
      );
      if (!submittedAttachments.length) openCreatedThread(created.threadId);
      await sendingPromise;
      clearComposerDraft(draftKey);
      clearComposerDraft(newDraftKey);
      clearDraftAttachments(draftKey);
      clearDraftAttachments(newDraftKey);
      if (submittedAttachments.length) openCreatedThread(created.threadId);
    } catch (e) {
      if (!createdThreadId) {
        const detail = e instanceof RemoteHttpError && draft.useWorktree ? e.reason || e.detail : undefined;
        const msg = detail ? redactSecrets(detail).slice(0, 300) : errorLabel(e);
        const curDraft = useWorkbench.getState().draftChat;
        const sameActiveDraft = Boolean(
          curDraft && curDraft.nodeId === submittedDraftSnapshot.nodeId && curDraft.projectId === submittedDraftSnapshot.projectId && curDraft.draftId === submittedDraftId,
        );
        if (sameActiveDraft) setCreationError(msg);
        toast.error(
          sameActiveDraft || !curDraft
            ? (msg ? `上条消息发送失败，已自动填回输入框：${msg}` : "上条消息发送失败，已自动填回输入框")
            : (msg ? `原新建对话发送失败，草稿已保留：${msg}` : "原新建对话发送失败，草稿已保留"),
        );
        restoreFailedDraftChat({
          draftKey,
          failedText: failedDraftText,
          workflows: submittedWorkflowIds,
          refs: submittedRefIds,
          submittedDraftSnapshot,
          submittedDraft: { nodeId: submittedDraftSnapshot.nodeId, projectId: submittedDraftSnapshot.projectId, draftId: submittedDraftId },
          restoreAttachments: submittedAttachments.length
            ? (targetKey) => restoreMergedDraftAttachments(targetKey, submittedAttachments)
            : undefined,
        });
      } else {
        const targetKey = targetNodeId + ":" + createdThreadId;
        restoreFailedThreadDraft({
          draftKey: targetKey,
          failedText: failedDraftText,
          workflows: submittedWorkflowIds,
          refs: submittedRefIds,
          attachments: submittedAttachments,
          uploaded: uploadedAttachments,
          error: e,
        });
        openCreatedThread(createdThreadId);
      }
    } finally {
      setBusy(false);
    }
  }

  const winWide = isWindowsDesktop();
  return (
    <main data-testid="draft-chat-view" data-chat-width-mode={chatWidthModeAttr(winWide)} className="@container flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-chat">
      <ChatHeaderShell
        leftInset={leftInset}
        titlebarInset={titlebarInset}
        status={!online && (
          <span className="inline-flex items-center gap-1.5 rounded-full bg-warn/10 px-2 py-0.5 text-[11px] text-warn">
            <Dot c={statusColor[node?.status ?? "offline"]} />
            {node ? statusLabel[node.status] : "离线"}
          </span>
        )}
      >
        <h1 className="min-w-0 flex-1 truncate text-[14px] font-medium">新对话</h1>
      </ChatHeaderShell>

      {!currentProject && (
        <AlertBanner as="p" variant="warning" role="alert" bare className="flex items-start gap-2 border-b bg-warn/10 px-5 py-2 text-xs text-warn">
          {onlineNodes.length > 1 || !boundProject ? `${boundNode?.config.label ?? "原机器"} · ` : ""}{boundProject?.name ?? "原项目"}：所在机器离线或项目已移除，草稿已保留。请在下方重新选一个项目再发送。
        </AlertBanner>
      )}
      {creationError && (
        <AlertBanner as="p" variant="warning" role="alert" bare className="flex items-start gap-2 border-b bg-warn/10 px-5 py-2 text-xs text-warn">
          {creationError}
        </AlertBanner>
      )}
      <div data-testid="draft-chat-scroll" className="min-h-0 flex-1 overflow-y-auto">
        <div className={cn("flex min-h-full w-full flex-col items-center justify-center px-6 py-4", floatingBodyReserve(rightPanel?.floatingCardState))}>
        <div className="mb-8 flex flex-col items-center text-center">
          <div className="mb-3 grid size-10 place-items-center rounded-2xl bg-accent/80 text-foreground/80">
            <Sparkles size={18} />
          </div>
          <h2 className="text-base font-medium text-foreground">有什么想推进的事？</h2>
          {currentProject ? (
            allProjects.length === 1 && (
              <p className="mt-1 text-xs text-muted-foreground">
                将在「{currentProject.name}」里开工
              </p>
            )
          ) : (
            !allProjects.length && <p className="mt-1 text-xs text-warn">还没有在线的机器或项目，先在左侧添加项目</p>
          )}
        </div>

        <div className={cn("w-full", chatComposerWidthClass(winWide))}>
          <ComposerWithSideAction
            composer={
              <ChatComposer
                key={draftKey}
                onImages={imageDraft.add}
                onDropFiles={imageDraft.add}
                draftAttachments={imageDraft.entries}
                onRestoreAttachments={imageDraft.setEntries}
                above={<>{imageDraft.entries.map((entry, i) => <DraftAttachmentChip key={i} entry={entry} nodeId={currentProject?.nodeId} projectId={currentProject?.projectId} remove={() => imageDraft.removeEntry(entry)} />)}<AttachmentNoticeBar notice={imageDraft.notice} onDismiss={imageDraft.clearNotice} /><WorkflowChips {...picker} /></>}
                mentions={{ snapshot: snap, nodeId: currentProject?.nodeId ?? draft.nodeId, projectId: currentProject?.projectId ?? draft.projectId, refs: draft.referencedThreadIds ?? [], workflows: picker.items, workflowIds: picker.ids, onChangeWorkflows: picker.change, changeRefs: (ids) => updateDraftChat({ referencedThreadIds: ids }), command: newDraft }}
                value={text}
                onChange={(nextText) => updateDraftChat({ text: nextText })}
                onSend={({ textOverride }: { queued: boolean; textOverride?: string }) => void send(textOverride ?? useWorkbench.getState().draftChat?.text ?? text)}
                inputRef={textareaRef}
                draftKey={draftKey}
                readOnly={busy}
                rows={3}
                placeholder="直接输入消息开始对话…（Enter 发送，Shift+Enter 换行）"
                busy={busy}
                sendLabel="发送"
                sendTitle="发送（Enter）"
                canSend={!busy && online && (!!text.trim() || !!imageDraft.entries.length) && !!currentProject && !!entry?.installed}
                workflowSlot={<WorkflowPicker key={draft.draftId} {...picker} emptyText={workflows?.error} manage={() => onManageWorkflows?.(draft.nodeId)} />}
                modelSlot={
                  <ModelPicker
                    entries={entries}
                    entryId={entry?.id ?? ""}
                    modelId={modelId}
                    effort={effectiveEffort}
                    disabled={busy || !online}
                    refreshing={refreshing}
                    onSelect={(nextEntryId, nextModelId, nextEffort) => {
                      const cleanModelId = sanitizePoisonedModelId(nextModelId);
                      setSelectedEffort(nextEffort ?? "");
                      updateDraftChat({ modelPicked: true, entryId: nextEntryId, modelId: cleanModelId, effort: nextEffort ?? null });
                      saveLastModelChoice(nextEntryId, cleanModelId, draft.nodeId);
                    }}
                    onOpenGatewaySettings={onOpenGatewaySettings}
                    onOpenModels={onOpenModels}
                    onRefreshEntry={async (targetEntryId) => {
                      if (!node) return;
                      setRefreshing(true);
                      try {
                        const r = await refreshModels(node.config.nodeId, targetEntryId);
                        if (!r?.models.length) toast(noCatalogHint);
                      } catch (e) {
                        toast.error(errorLabel(e));
                      } finally {
                        setRefreshing(false);
                      }
                    }}
                  />
                }
                permissionSlot={
                  <PermissionPicker
                    value={draft.permissionMode}
                    inherited={boundProject?.defaultPermissionMode ?? snap?.settings?.defaultPermissionMode ?? boundProject?.effectivePermissionMode}
                    disabled={busy || !online}
                    change={(permissionMode) => updateDraftChat({ permissionMode })}
                  />
                }
                auxiliary={
                  <div className="flex flex-wrap items-center gap-2">
                    {draftMemory?.data?.startupContext && (
                      <OpeningDocsPopover
                        ctx={draftMemory.data.startupContext}
                        whoami={{ enabled: openingWhoamiEnabled }}
                        agentsMd={{ enabled: openingAgentsMdEnabled }}
                        busy={busy}
                        onToggleWhoami={(next) => { updateDraftChat({ openingWhoamiEnabled: next, contextEnabled: next }); toast.success(next ? "这个对话将带入「我是谁」" : "这个对话不再带入「我是谁」"); }}
                        onToggleAgentsMd={(next) => { updateDraftChat({ openingAgentsMdEnabled: next }); toast.success(next ? "这个对话将带入「AGENTS.md」" : "这个对话不再带入「AGENTS.md」"); }}
                        onSetAll={(enabled) => { updateDraftChat({ openingWhoamiEnabled: enabled, openingAgentsMdEnabled: enabled, contextEnabled: enabled }); toast.success(enabled ? "这个对话将带入全部开场白" : "这个对话不再带入开场白"); }}
                      />
                    )}
                    {allProjects.length > 0 && (
                      (allProjects.length > 1 || !currentProject) ? (
                        <SelectMenu
                          searchable
                          variant="ghost"
                          size="sm"
                          ariaLabel="目标项目"
                          value={currentProject?.key ?? ""}
                          onChange={(val) => {
                            const picked = allProjects.find((p) => p.key === val);
                            if (picked) {
                              const targetSnap = nodes[picked.nodeId]?.snapshot;
                              const sameNode = picked.nodeId === draft.nodeId;
                              const nextEntry =
                                targetSnap?.entries.find((e) => e.installed && e.id === draft.entryId) ??
                                targetSnap?.entries.find((e) => e.installed);
                              const crossNodeDefaults = !sameNode && targetSnap
                                ? draftDefaults(targetSnap, undefined, undefined, picked.nodeId)
                                : undefined;
                              const sameNodeCleanedModel = sanitizePoisonedModelId(draft.modelId);
                              const sameNodeModelValid =
                                !sameNodeCleanedModel ||
                                !nextEntry?.models.length ||
                                isEntryModelAvailable(nextEntry, sameNodeCleanedModel);
                              updateDraftChat({
                                nodeId: picked.nodeId,
                                useWorktree: false,
                                modelPicked: sameNode && draft.modelPicked && sameNodeModelValid,
                                projectId: picked.projectId,
                                entryId: sameNode ? (nextEntry?.id ?? draft.entryId) : (crossNodeDefaults?.entryId || nextEntry?.id || draft.entryId),
                                referencedThreadIds: sameNode ? draft.referencedThreadIds : [],
                                workflowIds: sameNode ? draft.workflowIds : [],
                                modelId: sameNode ? (sameNodeModelValid ? sameNodeCleanedModel : "") : (crossNodeDefaults?.modelId ?? ""),
                              });
                            }
                          }}
                          className="max-w-[180px] text-muted-foreground hover:text-foreground"
                          options={allProjects.map((p) => ({
                            value: p.key,
                            label: p.name,
                            description: onlineNodes.length > 1 ? p.nodeLabel : undefined,
                          }))}
                        />
                      ) : (
                        <span data-testid="composer-aux-project" className="text-[11px] text-muted-foreground">
                          项目：{currentProject.name}
                        </span>
                      )
                    )}
                  </div>
                }
              />
            }
            sideAction={
              <TerminalToggle
                external
                disabled={!currentProject}
                open={terminalOpen}
                toggle={toggleTerminal}
                running={snap?.terminals.filter((t) => t.projectId === draft.projectId && t.status === "running").length ?? 0}
              />
            }
          />
        </div>
        </div>
      </div>
    </main>
  );
}
