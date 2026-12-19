import { useEffect, useState } from "react";
import { Lock } from "lucide-react";
import { toast } from "sonner";
import type { AcpConfigOption } from "../../../shared/protocol";
import { RemoteHttpError } from "../../../shared/remoteClient";
import { errorLabel, setThreadConfigOption, useWorkbench } from "../../store/workbenchStore";
import { AGY_EFFORT_CACHE_LOSS_TOAST, isEffortConfigOptionId, shouldWarnAgyEffortCacheLoss } from "../../store/agyEffortHint";
import { extractConciseReason } from "../../store/errorHumanize";
import { SelectMenu, type SelectOption } from "../../ui";
import { AlertBanner } from "../../ui";

export function formatReadOnlyConfigReason(reason: string, type: string): string {
  if (reason.startsWith("unsupported_type:")) {
    return `暂不支持直接修改 ${type} 类型配置项，仅作只读展示`;
  }
  if (reason === "agent_read_only") {
    return "智能体将该配置项标记为只读";
  }
  if (reason === "empty_options") {
    return "当前没有可选值";
  }
  if (reason === "invalid_select_state") {
    return "智能体返回的选择项格式不完整，暂以只读展示";
  }
  return `只读（${reason}）`;
}

const SPEED_CHOICE_LABELS: Readonly<Record<string, string>> = {
  standard: "标准",
  fast: "快速",
  ultrafast: "极速",
  "ultra-fast": "极速",
  deep: "深度",
  slow: "精细",
  balanced: "均衡",
  auto: "自动",
};

const MODE_CHOICE_LABELS: Readonly<Record<string, string>> = {
  build: "构建",
  plan: "规划",
  ask: "问答",
  chat: "对话",
  code: "编码",
  agent: "代理",
  architect: "架构",
  edit: "编辑",
  debug: "调试",
  review: "审查",
  research: "调研",
  auto: "自动",
  default: "默认",
  general: "通用",
  explore: "探索",
  bypass: "跳过确认",
};

const GENERIC_CHOICE_LABELS: Readonly<Record<string, string>> = {
  standard: "标准",
  default: "默认",
  auto: "自动",
  none: "关闭",
  off: "关闭",
  minimal: "极简",
  low: "低",
  medium: "中",
  high: "高",
  "extra high": "超高",
  xhigh: "超高",
  max: "最大",
  ultra: "极致",
  persistent: "持久",
  build: "构建",
  plan: "规划",
  ask: "问答",
  code: "编码",
  chat: "对话",
  agent: "代理",
  fast: "快速",
  deep: "深度",
};

const OPTION_NAME_LABELS: Readonly<Record<string, string>> = {
  speed: "响应速度",
  mode: "工作模式",
  "session mode": "工作模式",
  session_mode: "工作模式",
  agent: "工作模式",
  preset: "预设",
  thought_level: "思考深度",
  thinking: "思考深度",
  "thought level": "思考深度",
  reasoning_effort: "思考深度",
  "reasoning effort": "思考深度",
  effort: "思考深度",
  reasoning: "思考深度",
};

export function localizeConfigOptionName(opt: Pick<AcpConfigOption, "id" | "name">): string {
  const rawName = opt.name?.trim() ?? "";
  const lowerName = rawName.toLowerCase();
  const lowerId = opt.id.trim().toLowerCase();
  if (lowerId === "speed" && (!rawName || lowerName === "speed")) return "响应速度";
  if (OPTION_NAME_LABELS[lowerName]) return OPTION_NAME_LABELS[lowerName];
  if ((!rawName || /^[\x00-\x7f]+$/.test(rawName)) && OPTION_NAME_LABELS[lowerId]) {
    return OPTION_NAME_LABELS[lowerId];
  }
  return rawName || opt.id;
}

export function localizeConfigChoiceLabel(optId: string, value: string, rawName?: string, category?: string): string {
  const trimmedName = rawName?.trim() ?? "";
  const valKey = value.trim().toLowerCase();
  const nameKey = trimmedName.toLowerCase();
  const idKey = optId.trim().toLowerCase();
  if (idKey === "speed" || idKey.includes("speed")) {
    return SPEED_CHOICE_LABELS[valKey] ?? SPEED_CHOICE_LABELS[nameKey] ?? (trimmedName || value);
  }
  if (idKey === "mode" || idKey.includes("mode") || idKey === "agent" || category?.trim().toLowerCase() === "mode") {
    return (
      MODE_CHOICE_LABELS[valKey] ??
      MODE_CHOICE_LABELS[nameKey] ??
      GENERIC_CHOICE_LABELS[valKey] ??
      GENERIC_CHOICE_LABELS[nameKey] ??
      (trimmedName || value)
    );
  }
  return GENERIC_CHOICE_LABELS[valKey] ?? GENERIC_CHOICE_LABELS[nameKey] ?? (trimmedName || value);
}

export function formatReadOnlyConfigValue(val: unknown, optId?: string, category?: string): string {
  if (val === undefined || val === null) return "未设置";
  if (typeof val === "boolean") return val ? "开启" : "关闭";
  if (typeof val === "number") return String(val);
  if (typeof val === "string") {
    const localized = optId ? localizeConfigChoiceLabel(optId, val, val, category) : val;
    return localized.length > 32 ? localized.slice(0, 31) + "…" : localized || "空";
  }
  try {
    const raw = JSON.stringify(val);
    return raw.length > 32 ? raw.slice(0, 31) + "…" : raw;
  } catch {
    return "只读";
  }
}

export function flattenSelectOptionsForUi(opt: Extract<AcpConfigOption, { interactive: true }>): SelectOption[] {
  const out: SelectOption[] = [];
  for (const item of opt.options) {
    if ("options" in item) {
      for (const choice of item.options) {
        out.push({
          value: choice.value,
          label: localizeConfigChoiceLabel(opt.id, choice.value, choice.name, opt.category),
          description: choice.description,
          group: choice.group ?? item.name,
        });
      }
    } else {
      out.push({
        value: item.value,
        label: localizeConfigChoiceLabel(opt.id, item.value, item.name, opt.category),
        description: item.description,
        group: item.group,
      });
    }
  }
  return out;
}

export function AcpConfigOptionsBar({
  nodeId,
  threadId,
  configOptions,
  absorbedEffortId,
  absorbedPermissionId,
  entryId,
  hasActiveSession,
  disabled = false,
}: {
  nodeId: string;
  threadId: string;
  configOptions?: AcpConfigOption[];
  /** When ModelPicker has absorbed the interactive effort option, omit it here so model + effort stay unified. */
  absorbedEffortId?: string;
  /** When Syn's PermissionPicker has absorbed the agent's permission/mode option, omit it here so permissions stay unified. */
  absorbedPermissionId?: string;
  entryId?: string;
  hasActiveSession?: boolean;
  disabled?: boolean;
}) {
  const scopeKey = `${nodeId}:${threadId}`;
  const [state, setState] = useState<{
    scopeKey: string;
    optimistic: Record<string, string>;
    busyIds: Record<string, boolean>;
    lastError: string | null;
  }>({
    scopeKey,
    optimistic: {},
    busyIds: {},
    lastError: null,
  });

  useEffect(() => {
    setState((prev) =>
      prev.scopeKey === scopeKey ? prev : { scopeKey, optimistic: {}, busyIds: {}, lastError: null },
    );
  }, [scopeKey]);

  const nonModelOptions = (configOptions ?? []).filter(
    (o) =>
      o.category !== "model" &&
      o.id !== "model" &&
      (!absorbedEffortId || o.id !== absorbedEffortId) &&
      (!absorbedPermissionId || o.id !== absorbedPermissionId),
  );
  if (!nonModelOptions.length) return null;

  const activeOptimistic = state.scopeKey === scopeKey ? state.optimistic : {};
  const activeBusy = state.scopeKey === scopeKey ? state.busyIds : {};
  const lastError = state.scopeKey === scopeKey ? state.lastError : null;

  async function handleSelect(opt: Extract<AcpConfigOption, { interactive: true }>, nextValue: string) {
    if (nextValue === opt.currentValue || activeBusy[opt.id] || disabled) return;
    // 5a-4: Non-blocking lightweight toast when switching AGY thinking effort mid-session (NEVER a confirm dialog)
    const threadRecord = useWorkbench.getState().nodes[nodeId]?.snapshot?.threads.find((t) => t.threadId === threadId);
    const effectiveEntryId = entryId ?? threadRecord?.entryId;
    const effectiveActive = hasActiveSession ?? Boolean(threadRecord?.acpSessionId || useWorkbench.getState().items.length > 0);
    if (
      isEffortConfigOptionId(opt.id, opt.category) &&
      shouldWarnAgyEffortCacheLoss({
        entryId: effectiveEntryId,
        hasActiveSession: effectiveActive,
        prevEffort: opt.currentValue,
        nextEffort: nextValue,
      })
    ) {
      toast.info(AGY_EFFORT_CACHE_LOSS_TOAST.title, {
        id: AGY_EFFORT_CACHE_LOSS_TOAST.id,
        description: AGY_EFFORT_CACHE_LOSS_TOAST.description,
      });
    }
    setState((prev) => {
      const base = prev.scopeKey === scopeKey ? prev : { scopeKey, optimistic: {}, busyIds: {}, lastError: null };
      return {
        ...base,
        optimistic: { ...base.optimistic, [opt.id]: nextValue },
        busyIds: { ...base.busyIds, [opt.id]: true },
        lastError: null,
      };
    });
    try {
      await setThreadConfigOption(nodeId, threadId, opt.id, nextValue);
      setState((prev) => {
        if (prev.scopeKey !== scopeKey) return prev;
        const nextOpt = { ...prev.optimistic };
        const nextBusy = { ...prev.busyIds };
        delete nextOpt[opt.id];
        delete nextBusy[opt.id];
        return { ...prev, optimistic: nextOpt, busyIds: nextBusy };
      });
    } catch (err) {
      const baseMsg = errorLabel(err);
      const conciseDetail = err instanceof RemoteHttpError ? extractConciseReason(err.errorEnvelope) : undefined;
      const msg = conciseDetail && !baseMsg.includes(conciseDetail) ? `${baseMsg}（${conciseDetail}）` : baseMsg;
      // Roll back optimistic value immediately so UI reflects the actual effective currentValue
      setState((prev) => {
        if (prev.scopeKey !== scopeKey) return prev;
        const nextOpt = { ...prev.optimistic };
        const nextBusy = { ...prev.busyIds };
        delete nextOpt[opt.id];
        delete nextBusy[opt.id];
        return { ...prev, optimistic: nextOpt, busyIds: nextBusy, lastError: msg };
      });
      toast.error(msg);
    }
  }

  return (
    <div
      data-testid="acp-config-options-bar"
      data-thread-scope={scopeKey}
      className="inline-flex shrink-0 flex-nowrap items-center gap-0.5"
    >
      {nonModelOptions.map((opt) => {
        const displayName = localizeConfigOptionName(opt);
        if (opt.interactive) {
          const uiOptions = flattenSelectOptionsForUi(opt);
          const effectiveValue = activeOptimistic[opt.id] ?? opt.currentValue;
          const isSaving = Boolean(activeBusy[opt.id]);
          const isMode =
            opt.category === "mode" ||
            opt.id === "mode" ||
            opt.id === "agent" ||
            opt.id.toLowerCase().includes("mode");
          const tip = isMode
            ? `智能体工作模式：${displayName}（仅作用于智能体会话内部，不影响 Syn 权限与落槌确认）${opt.description ? " · " + opt.description : ""}`
            : [displayName, opt.description].filter(Boolean).join(" · ");
          const selectedOpt = uiOptions.find((c) => c.value === effectiveValue);
          const fallbackLabel = localizeConfigChoiceLabel(opt.id, effectiveValue, effectiveValue, opt.category);
          return (
            <span
              key={opt.id}
              data-testid={`acp-config-option-${opt.id}`}
              data-config-id={opt.id}
              data-current-value={effectiveValue}
              title={tip}
              className="inline-flex min-w-0 items-center"
            >
              {isMode && <span className="pl-1 text-[11px] text-muted-foreground/75">模式：</span>}
              <SelectMenu
                size="xs"
                variant="ghost"
                ariaLabel={displayName}
                title={tip}
                disabled={disabled || isSaving}
                value={effectiveValue}
                placeholder={selectedOpt?.label ?? fallbackLabel}
                options={uiOptions.map((item) => ({
                  ...item,
                  label: item.label,
                  description: item.description ? `${displayName} · ${item.description}` : displayName,
                }))}
                onChange={(val) => void handleSelect(opt, val)}
                className="max-w-[120px] px-1.5 text-muted-foreground hover:text-foreground"
              />
            </span>
          );
        }
        const reasonText = formatReadOnlyConfigReason(opt.readOnlyReason, opt.type);
        const valueText = formatReadOnlyConfigValue(opt.currentValue, opt.id, opt.category);
        const fullTitle = `${displayName}（${opt.type}）：${valueText} · ${reasonText}${opt.description ? " · " + opt.description : ""}`;
        return (
          <span
            key={opt.id}
            data-testid={`acp-config-readonly-${opt.id}`}
            data-config-id={opt.id}
            data-read-only-reason={opt.readOnlyReason}
            aria-readonly="true"
            title={fullTitle}
            className="inline-flex h-6 max-w-[200px] items-center gap-1 px-1.5 text-[11px] text-muted-foreground"
          >
            <Lock size={10} className="shrink-0 opacity-75" aria-hidden="true" />
            <span title={`${displayName}: ${valueText}`} className="truncate">
              {displayName}: {valueText}
            </span>
            <span className="sr-only">（{reasonText}）</span>
          </span>
        );
      })}
      {lastError && (
        <AlertBanner
          variant="error"
          compact
          showIcon={false}
          data-testid="acp-config-option-error"
          className="max-w-[260px] truncate rounded px-1.5 py-0.5 text-[11px]"
        >
          {lastError}
        </AlertBanner>
      )}
    </div>
  );
}
