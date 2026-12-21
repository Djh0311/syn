import { useMemo } from "react";
import { Ban, KeyRound, ShieldAlert } from "lucide-react";
import { canCombine1mAndFast, type LennyModelMeta } from "../../../shared/contracts/lenny";
import { evaluateProjectSensitivity, type ProjectSensitivityResult } from "../../../shared/projectSensitivity";
import type { AcpEntryDescriptor, AcpModelDescriptor } from "../../../shared/protocol";
import {
  APIKEY_TAB_ID,
  PURE_LABOR_TAB_ID,
  classifyLennyModel,
  favoriteKeyAliases,
  isApiKeyModelDescriptor,
  isFamilyFavorited,
  isPureLaborModelDescriptor,
  resolveLennyModelTabId,
  toggleFavoriteKey,
} from "../../store/apiKeyModelGrouping";
import { useWorkbench, type WorkbenchState } from "../../store/workbenchStore";

export {
  APIKEY_TAB_ID,
  PURE_LABOR_TAB_ID,
  classifyLennyModel,
  favoriteKeyAliases,
  isApiKeyModelDescriptor,
  isFamilyFavorited,
  isPureLaborModelDescriptor,
  resolveLennyModelTabId,
  toggleFavoriteKey,
};
const FAVORITES_KEY = "syn-model-favorites-v1";

export function loadFavorites(): string[] {
  try {
    const raw = localStorage.getItem(FAVORITES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export function saveFavorites(list: string[]) {
  try {
    localStorage.setItem(FAVORITES_KEY, JSON.stringify(list));
  } catch {
    /* ignore storage quota errors */
  }
}

export function resolveFamilyPureLaborMeta(
  family: { entryId: string; variants: ReadonlyArray<{ modelId: string }> },
  entries: readonly AcpEntryDescriptor[],
): { isPureLabor: boolean; requiresNonUsNode: boolean } {
  const entry = entries.find((e) => e.id === family.entryId);
  let isPureLabor = false;
  let requiresNonUsNode = false;
  for (const variant of family.variants) {
    const raw = entry?.models.find((m) => m.modelId === variant.modelId);
    if (classifyLennyModel(raw ?? { modelId: variant.modelId }) === "pure_labor") {
      isPureLabor = true;
    }
    if (raw?.requiresNonUsNode === true) requiresNonUsNode = true;
  }
  return { isPureLabor, requiresNonUsNode };
}

function selectActiveProjectTuple(state: WorkbenchState): {
  projectName: string;
  projectCwd: string;
  kbDir: string;
} {
  let nodeId: string | undefined;
  let projectId: string | undefined;
  if (state.draftChat && (!state.selected || state.mainOpenTarget === "draft")) {
    nodeId = state.draftChat.nodeId;
    projectId = state.draftChat.projectId;
  } else if (state.draftBotChat) {
    nodeId = state.draftBotChat.nodeId;
    const snap = state.nodes[nodeId]?.snapshot;
    projectId = snap?.bots.find((b) => b.botId === state.draftBotChat!.botId)?.projectId ?? undefined;
  } else if (state.selected) {
    nodeId = state.selected.nodeId;
    const snap = state.nodes[nodeId]?.snapshot;
    projectId = snap?.threads.find((t) => t.threadId === state.selected!.threadId)?.projectId;
  } else if (state.draftChat) {
    nodeId = state.draftChat.nodeId;
    projectId = state.draftChat.projectId;
  }
  const effectiveNodeId = nodeId ?? state.pageNodeChoice ?? Object.keys(state.nodes)[0];
  const snapshot = effectiveNodeId ? state.nodes[effectiveNodeId]?.snapshot : undefined;
  const project = projectId ? snapshot?.projects.find((p) => p.projectId === projectId) : undefined;
  return {
    projectName: project?.name ?? "",
    projectCwd: project?.cwd ?? "",
    kbDir: snapshot?.settings?.kbDir ?? "",
  };
}

function selectProjectTuple(state: WorkbenchState, explicitProjectId?: string | null): {
  projectName: string;
  projectCwd: string;
  kbDir: string;
} {
  const wanted = explicitProjectId?.trim();
  if (!wanted) return selectActiveProjectTuple(state);
  for (const node of Object.values(state.nodes)) {
    const project = node.snapshot?.projects.find((item) => item.projectId === wanted);
    if (project) {
      return {
        projectName: project.name ?? "",
        projectCwd: project.cwd ?? "",
        kbDir: node.snapshot?.settings?.kbDir ?? "",
      };
    }
  }
  return selectActiveProjectTuple(state);
}

export function isPureLaborModelBlocked(model: Pick<AcpModelDescriptor, "modelId" | "isApiKeyModel" | "apiKeyGroup"> | null | undefined, sensitive: boolean): boolean {
  return sensitive && classifyLennyModel(model ?? { modelId: "" }) === "pure_labor";
}

export function useProjectSensitivity(projectId?: string | null): ProjectSensitivityResult {
  const projectName = useWorkbench((state) => selectProjectTuple(state, projectId).projectName);
  const projectCwd = useWorkbench((state) => selectProjectTuple(state, projectId).projectCwd);
  const kbDir = useWorkbench((state) => selectProjectTuple(state, projectId).kbDir);
  return useMemo(
    () => evaluateProjectSensitivity({ projectName, projectCwd, kbDir }),
    [projectName, projectCwd, kbDir],
  );
}

export function useCurrentWorkbenchProjectSensitivity(
  explicitReason?: string | null,
): ProjectSensitivityResult {
  const projectName = useWorkbench((state) => selectActiveProjectTuple(state).projectName);
  const projectCwd = useWorkbench((state) => selectActiveProjectTuple(state).projectCwd);
  const kbDir = useWorkbench((state) => selectActiveProjectTuple(state).kbDir);
  return useMemo(() => {
    if (explicitReason !== undefined) {
      const trimmed = typeof explicitReason === "string" ? explicitReason.trim() : "";
      return trimmed ? { sensitive: true, reason: trimmed } : { sensitive: false, reason: null };
    }
    return evaluateProjectSensitivity({ projectName, projectCwd, kbDir });
  }, [explicitReason, projectName, projectCwd, kbDir]);
}

export function splitLennySubscriptionAndApiKeyModels<
  T extends Pick<AcpModelDescriptor, "modelId" | "isApiKeyModel" | "apiKeyGroup">,
>(
  models: readonly T[],
): { subscriptionModels: T[]; apiKeyModels: T[]; pureLaborModels: T[] } {
  const subscriptionModels: T[] = [];
  const apiKeyModels: T[] = [];
  const pureLaborModels: T[] = [];
  for (const m of models) {
    const bucket = classifyLennyModel(m);
    if (bucket === "pure_labor") pureLaborModels.push(m);
    else if (bucket === "apikey") apiKeyModels.push(m);
    else subscriptionModels.push(m);
  }
  return { subscriptionModels, apiKeyModels, pureLaborModels };
}

export function buildPickerFamiliesMap<TFamily extends { key: string }>(
  entries: readonly AcpEntryDescriptor[],
  groupFn: (entry: AcpEntryDescriptor) => TFamily[],
): Map<string, TFamily[]> {
  const map = new Map<string, TFamily[]>();
  for (const e of entries) {
    if (!e.installed) {
      map.set(e.id, []);
      continue;
    }
    if (e.id === "lenny") {
      const { subscriptionModels, apiKeyModels, pureLaborModels } = splitLennySubscriptionAndApiKeyModels(e.models);
      map.set(e.id, groupFn({ ...e, models: subscriptionModels }));
      map.set(
        APIKEY_TAB_ID,
        groupFn({ ...e, models: apiKeyModels }).map((f) => ({ ...f, key: `${APIKEY_TAB_ID}::${f.key}` })),
      );
      map.set(
        PURE_LABOR_TAB_ID,
        groupFn({ ...e, models: pureLaborModels }).map((f) => ({ ...f, key: `${PURE_LABOR_TAB_ID}::${f.key}` })),
      );
    } else {
      map.set(e.id, groupFn(e));
    }
  }
  return map;
}

export function ApiKeyRailButton({
  active,
  selectable,
  onClick,
}: {
  active: boolean;
  selectable: boolean;
  onClick: () => void;
}) {
  return (
    <button
      key={APIKEY_TAB_ID}
      type="button"
      data-testid="model-picker-apikey-tab"
      title="按量 API Key 独立入口（与订阅号池隔离）"
      aria-label="API Key"
      aria-pressed={active}
      aria-disabled={!selectable}
      onClick={onClick}
      className={`relative flex w-full flex-col items-center justify-center gap-0.5 rounded-lg py-1.5 transition-colors ${
        active
          ? "bg-accent text-foreground"
          : selectable
            ? "text-muted-foreground hover:bg-accent/60 hover:text-foreground"
            : "cursor-not-allowed text-muted-foreground/35"
      }`}
    >
      <KeyRound className="size-4" />
      <span className="max-w-full truncate px-0.5 text-[9.5px] leading-none">API Key</span>
      {active && <span className="absolute right-0 top-2 h-5 w-0.5 rounded-full bg-primary" />}
    </button>
  );
}

export function PureLaborRailButton({
  active,
  selectable,
  sensitiveBlocked = false,
  sensitiveReason,
  onClick,
}: {
  active: boolean;
  selectable: boolean;
  sensitiveBlocked?: boolean;
  sensitiveReason?: string | null;
  onClick: () => void;
}) {
  const isDisabled = !selectable || sensitiveBlocked;
  const tooltip = sensitiveBlocked
    ? sensitiveReason?.trim() || "敏感项目已禁用纯苦力入口（外部高危公益站不可用）"
    : "纯苦力独立入口（外部高危公益站/中转站与自动轮换池，敏感项目自动禁用）";

  return (
    <button
      key={PURE_LABOR_TAB_ID}
      type="button"
      data-testid="model-picker-pure-labor-tab"
      data-sensitive-disabled={sensitiveBlocked ? "true" : undefined}
      title={tooltip}
      aria-label={sensitiveBlocked ? "纯苦力（敏感项目已禁用）" : "纯苦力"}
      aria-pressed={!isDisabled && active}
      aria-disabled={isDisabled ? "true" : "false"}
      disabled={isDisabled}
      onClick={() => {
        if (isDisabled) return;
        onClick();
      }}
      className={`relative flex w-full flex-col items-center justify-center gap-0.5 rounded-lg py-1.5 transition-colors ${
        sensitiveBlocked
          ? "cursor-not-allowed text-muted-foreground opacity-60 line-through"
          : active
            ? "bg-warn/15 text-warn"
            : selectable
              ? "text-warn/85 hover:bg-warn/10 hover:text-warn"
              : "cursor-not-allowed text-muted-foreground/35"
      }`}
    >
      {sensitiveBlocked ? (
        <Ban className="size-4 text-muted-foreground" aria-hidden />
      ) : (
        <ShieldAlert className="size-4 text-warn" aria-hidden />
      )}
      <span className={`max-w-full truncate px-0.5 text-[9.5px] leading-none ${sensitiveBlocked ? "line-through" : ""}`}>
        纯苦力
      </span>
      {active && !isDisabled && <span className="absolute right-0 top-2 h-5 w-0.5 rounded-full bg-warn" />}
    </button>
  );
}

export interface LennyVariantTogglesProps {
  modelId: string;
  contextWindow?: number | null;
  lennyMeta?: LennyModelMeta;
  onSelectVariant: (nextModelId: string) => void;
}

export function LennyVariantToggles({
  modelId,
  contextWindow,
  lennyMeta,
  onSelectVariant,
}: LennyVariantTogglesProps) {
  const has1mVariant = Boolean(lennyMeta?.variant1mModelId);
  const hasFastVariant = Boolean(lennyMeta?.variantFastModelId);
  const supports1m = Boolean(
    lennyMeta?.supports1m === true || has1mVariant || (typeof contextWindow === "number" && contextWindow >= 900_000),
  );
  const supportsFast = Boolean(lennyMeta?.supportsFast === true || hasFastVariant);
  const combine1mAndFast = canCombine1mAndFast(lennyMeta);

  const is1mActive = Boolean(
    (lennyMeta?.variant1mModelId && modelId === lennyMeta.variant1mModelId) ||
    (lennyMeta?.variant1mFastModelId && modelId === lennyMeta.variant1mFastModelId) ||
    /(?:-|@)1m(?:$|-fast)/i.test(modelId) ||
    (supports1m && !has1mVariant && typeof contextWindow === "number" && contextWindow >= 900_000),
  );
  const isFastActive = Boolean(
    (lennyMeta?.variantFastModelId && modelId === lennyMeta.variantFastModelId) ||
    (lennyMeta?.variant1mFastModelId && modelId === lennyMeta.variant1mFastModelId) ||
    /-fast(?:-1m|@1m)?$/i.test(modelId),
  );

  if (!lennyMeta && !supports1m && !supportsFast) return null;

  const toggle1mDisabled = !supports1m || (isFastActive && !combine1mAndFast && !is1mActive);
  const toggleFastDisabled = !supportsFast || (is1mActive && !combine1mAndFast && !isFastActive);

  const handleToggle1m = () => {
    if (toggle1mDisabled) return;
    if (is1mActive) {
      const target = isFastActive ? (lennyMeta?.variantFastModelId ?? lennyMeta?.baseModelId) : lennyMeta?.baseModelId;
      if (target && target !== modelId) onSelectVariant(target);
      return;
    }
    const target = isFastActive ? lennyMeta?.variant1mFastModelId : lennyMeta?.variant1mModelId;
    if (target && target !== modelId) onSelectVariant(target);
  };

  const handleToggleFast = () => {
    if (toggleFastDisabled) return;
    if (isFastActive) {
      const target = is1mActive ? (lennyMeta?.variant1mModelId ?? lennyMeta?.baseModelId) : lennyMeta?.baseModelId;
      if (target && target !== modelId) onSelectVariant(target);
      return;
    }
    const target = is1mActive ? lennyMeta?.variant1mFastModelId : lennyMeta?.variantFastModelId;
    if (target && target !== modelId) onSelectVariant(target);
  };

  const disable1mReason = !supports1m
    ? "该模型为 200K 上下文，不支持 1M"
    : isFastActive && !combine1mAndFast
      ? "当前模型不支持 1M 与极速同时开启"
      : undefined;
  const disableFastReason = !supportsFast
    ? "该模型不支持极速模式"
    : is1mActive && !combine1mAndFast
      ? "当前模型不支持 1M 与极速同时开启"
      : undefined;

  return (
    <div data-testid="lenny-variant-toggles" className="mt-2 space-y-1.5 border-t pt-2">
      <div className="px-1 text-[10px] font-medium uppercase tracking-wider text-muted-foreground/80">
        规格变体
      </div>
      <div className="flex flex-col gap-1">
        <button
          type="button"
          data-testid="lenny-toggle-1m"
          aria-pressed={is1mActive}
          disabled={toggle1mDisabled}
          title={disable1mReason ?? "切换 1M 超长上下文变体"}
          onClick={handleToggle1m}
          className={`flex items-center justify-between rounded-lg px-2 py-1 text-[11px] transition-colors ${
            is1mActive
              ? "bg-accent font-medium text-foreground"
              : toggle1mDisabled
                ? "cursor-not-allowed text-muted-foreground/45"
                : "text-muted-foreground hover:bg-accent/60 hover:text-foreground"
          }`}
        >
          <span>1M 上下文</span>
          <span className="text-[10px]">{!supports1m ? "200K" : is1mActive ? "已启用" : "切换"}</span>
        </button>
        <button
          type="button"
          data-testid="lenny-toggle-fast"
          aria-pressed={isFastActive}
          disabled={toggleFastDisabled}
          title={disableFastReason ?? "切换极速档位"}
          onClick={handleToggleFast}
          className={`flex items-center justify-between rounded-lg px-2 py-1 text-[11px] transition-colors ${
            isFastActive
              ? "bg-accent font-medium text-foreground"
              : toggleFastDisabled
                ? "cursor-not-allowed text-muted-foreground/45"
                : "text-muted-foreground hover:bg-accent/60 hover:text-foreground"
          }`}
        >
          <span>极速 Fast</span>
          <span className="text-[10px]">{!supportsFast ? "不支持" : isFastActive ? "已启用" : "切换"}</span>
        </button>
      </div>
      {!combine1mAndFast && supports1m && supportsFast && (
        <p className="px-1 text-[10px] leading-snug text-muted-foreground">1M 与极速不可同时组合</p>
      )}
    </div>
  );
}
