import { useCallback, useRef, useState } from "react";
import { toast } from "sonner";
import { normalizeBrandId } from "../../../shared/brandCatalog";
import type { KernelSnapshot, QueueMutation } from "../../../shared/protocol";
import { AGY_EFFORT_CACHE_LOSS_TOAST, extractEffortLevel, isEffortConfigOptionId, shouldWarnAgyEffortCacheLoss } from "../../store/agyEffortHint";
import {
  errorLabel,
  governanceClient,
  openClaudeLoginTerminal,
  sanitizePoisonedModelId,
  saveLastModelChoice,
  setThreadConfigOption,
  updateBot,
  updateThread,
  useNodeRead,
  useWorkbench,
} from "../../store/workbenchStore";
import { Btn, cn } from "../../ui";
import { flattenSelectOptionsForUi } from "../../widgets/ChatCore/AcpConfigOptionsBar";
import { entryDisplayName, hasPrebakedEffortModelId, splitPickerModelEffort } from "../../widgets/ChatCore/ModelPicker";

export type InteractiveConfigOption = Extract<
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
  const enabledActiveModels =
    activeEntryForLive?.models.filter((m) => (m as { enabled?: boolean }).enabled !== false) ?? [];
  const entryHasPrebakedVariants = Boolean(
    enabledActiveModels.some((m) => Boolean(m.variantEffort || hasPrebakedEffortModelId(m.modelId))),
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
          return {
            ...e,
            ...(hasMatchingCuratedModel ? { defaultModelId: liveCurrent || e.defaultModelId } : {}),
            models: e.models.map((existing) => {
              const isActive = existing.modelId === liveCurrent;
              if (!isActive) return existing;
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
    nodeId, thread, bot, entryId, model, runtime, liveModelOption, liveEffortOption,
    hasActiveSessionForLiveModels, activeEntryForLive, hasStarted, running, online,
    nextEntryId, nextModelId, nextEffort, setEntry, setModel, setEffortChoice,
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
        const switchedLiveModel = Boolean(splitFamily && liveModelOption && splitFamily !== liveModelOption.currentValue);
        if (switchedLiveModel && liveModelOption && splitFamily) {
          const res = await setThreadConfigOption(nodeId, threadId, liveModelOption.id, splitFamily);
          latestOptions = res.runtime?.configOptions ?? latestOptions;
          const actual = latestOptions?.find(o => o.id === liveModelOption.id);
          if (actual?.interactive && actual.currentValue !== splitFamily && actual.currentValue !== cleanModelId) {
            throw new Error("智能体返回了其他模型，已显示实际选择");
          }
        }
        let effectiveEffortToPersist: string | undefined = nextEffort;
        const freshEffortOpt = latestOptions?.find(
          (o): o is InteractiveConfigOption => o.interactive && isEffortConfigOptionId(o.id, o.category),
        );
        if (freshEffortOpt) {
          const freshChoices = flattenSelectOptionsForUi(freshEffortOpt);
          const targetEffort = splitEffort
            ? freshChoices.find((c) => c.value.toLowerCase() === splitEffort)?.value
            : undefined;
          if (targetEffort) {
            effectiveEffortToPersist = targetEffort;
            if (freshEffortOpt.currentValue !== targetEffort) {
              const effortRes = await setThreadConfigOption(nodeId, threadId, freshEffortOpt.id, targetEffort);
              latestOptions = effortRes.runtime?.configOptions ?? latestOptions;
              confirmedEffort =
                effortRes.runtime?.configOptions?.find((o): o is InteractiveConfigOption => o.interactive && isEffortConfigOptionId(o.id, o.category))?.currentValue ??
                effortRes.thread?.effort ??
                undefined;
              if (confirmedEffort && confirmedEffort.toLowerCase() !== splitEffort && confirmedEffort !== freshEffortOpt.currentValue) {
                throw new Error("智能体返回了其他思考档位，已显示实际值");
              }
            } else {
              confirmedEffort = freshEffortOpt.currentValue;
            }
          } else if (splitEffort) {
            effectiveEffortToPersist = freshEffortOpt.currentValue || freshChoices[0]?.value || undefined;
            confirmedEffort = effectiveEffortToPersist;
            setEffortChoice(undefined);
          }
        } else if (switchedLiveModel) {
          effectiveEffortToPersist = undefined;
          setEffortChoice(undefined);
        }
        const persistEffortPatch = effectiveEffortToPersist
          ? { effort: effectiveEffortToPersist }
          : thread.effort != null ? { effort: null } : {};
        if (requestModel !== thread.modelId || effectiveEffortToPersist !== (thread.effort ?? undefined)) {
          const updated = await updateThread(nodeId, threadId, { modelId: requestModel, ...persistEffortPatch });
          confirmedEffort = confirmedEffort ?? updated?.effort ?? undefined;
        }
        if (bot) {
          const botEffortPatch = effectiveEffortToPersist
            ? { effort: effectiveEffortToPersist }
            : bot.effort != null ? { effort: null } : {};
          await updateBot(nodeId, bot.botId, { modelId: requestModel || null, ...botEffortPatch }).catch((e) => toast.error(errorLabel(e)));
        }
        const snap = useWorkbench.getState().nodes[nodeId]?.snapshot;
        const normTarget = effectiveEffortToPersist?.toLowerCase();
        const liveOpt = snap?.threadRuntimeByThread?.[threadId]?.configOptions?.find(
          (o): o is InteractiveConfigOption => o.interactive && isEffortConfigOptionId(o.id, o.category),
        );
        const liveEffortVal = liveOpt?.currentValue ?? snap?.threads.find((t) => t.threadId === threadId)?.effort;
        const synced = snap ? (normTarget ? liveEffortVal?.toLowerCase() === normTarget : !liveEffortVal) : Boolean(!normTarget || confirmedEffort?.toLowerCase() === normTarget);
        if (synced || effectiveEffortToPersist !== nextEffort) setEffortChoice(undefined);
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

export function EntryLoggedOutBanner({
  entry,
  nodeId,
  projectId,
  disabled,
  onOpenGatewaySettings,
  className,
  testId,
}: {
  entry?: KernelSnapshot["entries"][number];
  nodeId: string;
  projectId?: string;
  disabled?: boolean;
  onOpenGatewaySettings?: () => void;
  className?: string;
  testId?: string;
}) {
  if (!entry || entry.authState !== "logged_out") return null;
  const isClaude = entry.id === "claude";
  const isDevin = normalizeBrandId(entry.id) === "devin";
  return (
    <div
      data-testid={testId}
      role="status"
      className={cn("mb-2 flex items-center justify-between gap-2 rounded-xl bg-card px-3 py-2 text-xs text-muted-foreground shadow-xs", className)}
    >
      <span>
        {isClaude
          ? "Claude 官方订阅已停用（未登录），请切换其他模型或在终端重新登录"
          : isDevin
            ? "Devin 尚未登录或凭据已失效，请前往账号管理重登（或在终端执行 devin auth login）"
            : `${entryDisplayName(entry)} 尚未登录或凭据已失效，请切换其他模型或重新登录`}
      </span>
      {isClaude ? (
        <Btn
          variant="outline"
          size="xs"
          disabled={disabled}
          onClick={() => void openClaudeLoginTerminal(nodeId, projectId ? { projectId } : {}).catch((e) => toast.error(errorLabel(e)))}
        >
          去终端登录
        </Btn>
      ) : onOpenGatewaySettings && (
        <Btn variant="outline" size="xs" disabled={disabled} onClick={onOpenGatewaySettings}>
          去账号管理重新登录
        </Btn>
      )}
    </div>
  );
}

export function useThreadQueueSync(nodeId: string, threadId: string, queuedCount: number) {
  const [queueRevision, setQueueRevision] = useState(0);
  const [queueSyncSig, setQueueSyncSig] = useState("");
  const queueVerKey = `${queuedCount}:${queueRevision}:${queueSyncSig}`;
  const queueVerRef = useRef({ key: queueVerKey, seq: 1 });
  if (queueVerRef.current.key !== queueVerKey) {
    queueVerRef.current = { key: queueVerKey, seq: queueVerRef.current.seq + 1 };
  }
  const queue = useNodeRead(
    nodeId + ":" + threadId,
    queueVerRef.current.seq,
    useCallback(() => governanceClient(nodeId).getQueuedMessages(threadId), [nodeId, threadId]),
  );
  const mutate = useCallback(
    async (mutation: QueueMutation) => {
      const nextQueue = await governanceClient(nodeId).mutateQueue(threadId, mutation);
      setQueueSyncSig(Array.isArray(nextQueue) ? nextQueue.map((q) => q.requestId).join(",") : "");
      setQueueRevision((v) => v + 1);
      return nextQueue;
    },
    [nodeId, threadId],
  );
  const stopAndClear = useCallback(async () => {
    await governanceClient(nodeId).cancelThread(threadId, { clearQueue: true });
    setQueueSyncSig("");
    setQueueRevision((v) => v + 1);
    toast("已停止本轮并清空排队消息");
  }, [nodeId, threadId]);
  return { queuedMessages: queue?.data ?? [], mutate, stopAndClear };
}
