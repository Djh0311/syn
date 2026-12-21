import type { KernelSnapshot, ThreadPayload, ThreadRuntimeInfo } from "../../../shared/protocol";
import { isSameBaseModelId, normalizeBaseModelId } from "../../../shared/modelIdentity";
import { ContextUsage } from "../ChatCore/PlanPanel";

type ContextThread = Partial<Pick<ThreadPayload, "entryId" | "modelId" | "contextUsage" | "usageUsed" | "usageSize" | "updatedAt">>;
export interface FloatingContextUsageState {
  status: "awaiting_update" | "measured" | "estimated" | "empty";
  used?: number;
  size?: number;
  tooltip: string;
}

const timestamp = (value?: string) => value ? Date.parse(value) || 0 : 0;
const nonnegative = (value?: number | null) => value != null && Number.isFinite(value) && value >= 0 ? value : undefined;

/** Resolve freshness before using any token counts, including legacy fallback counts. */
export function deriveFloatingContextUsage(
  thread?: ContextThread,
  runtime?: ThreadRuntimeInfo,
  nodeStatus?: string,
  nodeLastReconnectedAt?: string,
  entries: readonly KernelSnapshot["entries"][number][] = [],
): FloatingContextUsageState {
  const states = [thread?.contextUsage, runtime?.contextUsage].filter((state) => state !== undefined);
  states.sort((a, b) => {
    const freshness = a.updatedAt && b.updatedAt ? timestamp(b.updatedAt) - timestamp(a.updatedAt) : 0;
    return freshness || Number(b.status === "awaiting_update") - Number(a.status === "awaiting_update");
  });
  const usage = states[0];
  const updatedAt = timestamp(usage?.updatedAt);
  if (usage?.status === "awaiting_update") {
    const reason = usage.reason === "model_switched" ? "已切换模型，等待当前模型实报"
      : usage.reason === "compacted" ? "已压缩上下文，等待模型下次实报更新"
        : usage.reason === "reconnected" ? "重连同步中，等待当前模型重新实报"
          : "会话已更新，等待当前模型实报";
    return { status: "awaiting_update", tooltip: reason };
  }

  const used = nonnegative(usage ? usage.used : thread?.usageUsed);
  if (used === undefined) {
    if (timestamp(runtime?.compactedAt) > updatedAt) {
      return { status: "awaiting_update", tooltip: "已压缩上下文，等待模型下次实报更新" };
    }
    return { status: "empty", tooltip: "新对话尚无上下文用量" };
  }

  const effectiveUpdatedAt = updatedAt || timestamp(thread?.updatedAt);
  if (nodeStatus === "reconnecting" || (nodeLastReconnectedAt && timestamp(nodeLastReconnectedAt) > effectiveUpdatedAt)) {
    return { status: "awaiting_update", tooltip: "重连同步中，等待当前模型重新实报" };
  }
  if (normalizeBaseModelId(usage?.modelId) && normalizeBaseModelId(thread?.modelId) && !isSameBaseModelId(usage?.modelId, thread?.modelId)) {
    return { status: "awaiting_update", tooltip: "已切换模型，等待当前模型实报" };
  }
  if (timestamp(runtime?.compactedAt) > updatedAt) {
    return { status: "awaiting_update", tooltip: "已压缩上下文，等待模型下次实报更新" };
  }
  const reportedSize = nonnegative(usage?.size);
  const modelIds = [usage?.modelId, thread?.modelId].map(normalizeBaseModelId).filter(Boolean);
  const modelIdSet = new Set(modelIds);
  const catalogSize = entries
    .find((entry) => entry.id === thread?.entryId)
    ?.models.find((model) => [model.modelId, model.familyId].some((id) => modelIdSet.has(normalizeBaseModelId(id))))
    ?.contextWindow;
  const resolvedMeasuredSize = reportedSize && reportedSize > 0 ? reportedSize : catalogSize;
  if (usage?.status === "measured" && resolvedMeasuredSize && resolvedMeasuredSize > 0) {
    return { status: "measured", used, size: resolvedMeasuredSize, tooltip: "当前模型实报 · " + used.toLocaleString("en-US") + " / " + resolvedMeasuredSize.toLocaleString("en-US") + " tokens" };
  }
  const legacySize = !usage ? nonnegative(thread?.usageSize) : undefined;
  if (!usage && legacySize && legacySize > 0) {
    return { status: "measured", used, size: legacySize, tooltip: "当前模型实报 · " + used.toLocaleString("en-US") + " / " + legacySize.toLocaleString("en-US") + " tokens" };
  }
  const size = [reportedSize, catalogSize].find((value) => value != null && Number.isFinite(value) && value > 0) ?? undefined;
  return { status: "estimated", used, size, tooltip: `估算值，待模型下次实报更新 · ${used.toLocaleString("en-US")} / ${size?.toLocaleString("en-US") ?? "窗口未知"} tokens` };
}

export function FloatingContextUsage({ usage, onCompact, onHandoff }: {
  usage: FloatingContextUsageState;
  onCompact?: () => void;
  onHandoff?: () => void;
}) {
  return (
    <span data-testid="composer-context-usage" data-context-source={usage.status} title={usage.tooltip} className="inline-flex items-center text-[11px] tabular-nums">
      {usage.status === "awaiting_update" ? <span className="text-muted-foreground">等待更新</span>
        : usage.status === "empty" ? <span className="text-muted-foreground">—</span>
          : <ContextUsage used={usage.used} size={usage.size} estimated={usage.status === "estimated"} tooltip={usage.tooltip} onCompact={onCompact} onHandoff={onHandoff} />}
    </span>
  );
}
