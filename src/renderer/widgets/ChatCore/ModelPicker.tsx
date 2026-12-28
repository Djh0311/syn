import {
  Fragment,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, Lock, RefreshCw, Search, Settings2, ShieldAlert, Star } from "lucide-react";
import {
  APIKEY_TAB_ID,
  ApiKeyRailButton,
  PURE_LABOR_TAB_ID,
  PureLaborRailButton,
  buildPickerFamiliesMap,
  classifyLennyModel,
  favoriteKeyAliases,
  isFamilyFavorited,
  isPureLaborModelDescriptor,
  LennyVariantToggles,
  loadFavorites,
  resolveFamilyPureLaborMeta,
  resolveLennyModelTabId,
  saveFavorites,
  toggleFavoriteKey,
  useCurrentWorkbenchProjectSensitivity,
} from "./ModelPickerLennyToggles";
import { normalizeBrandId } from "../../../shared/brandCatalog";
import { formatCompactTokens } from "../../../shared/format";
import { lookupModelRoleTag } from "../../../shared/modelRoleTags";
import type { AcpEntryDescriptor } from "../../../shared/protocol";
import { ModelVendorIcon, ProviderBrandIcon } from "../BrandIcons";
import { groupVisibleModelFamilies } from "../../store/apiKeyModelGrouping";
import { useSafeTriangleCorridor } from "../../ui/safeTriangle";
import {
  catalogSelection,
  compactTriggerModelName,
  effortMetaFor,
  entryDisplayName,
  entryShortLabel,
  groupEntryModelFamilies,
  hasPrebakedEffortModelId,
  normalizePickerEffort,
  parseModelEffort,
  pickPreferredVariant,
  resolveTriggerModelDisplay,
  splitPickerModelEffort,
  type CuratedModelDescriptor,
  type EffortMeta,
  type ModelFamily,
  type ModelVariant,
} from "./modelPickerHelpers";

export {
  catalogSelection,
  compactTriggerModelName,
  effortMetaFor,
  entryDisplayName,
  groupEntryModelFamilies,
  hasPrebakedEffortModelId,
  normalizePickerEffort,
  parseModelEffort,
  pickPreferredVariant,
  resolveTriggerModelDisplay,
  splitPickerModelEffort,
  type EffortMeta,
  type ModelFamily,
  type ModelVariant,
};

interface ModelPickerProps {
  entries: AcpEntryDescriptor[];
  entryId: string;
  modelId: string;
  effort?: string;
  lockedEntryId?: string | null;
  disabled?: boolean;
  selectionPending?: boolean;
  onSelect: (entryId: string, modelId: string, effort?: string) => void;
  onRefreshEntry?: (entryId: string) => void | Promise<void>;
  onOpenGatewaySettings?: () => void;
  onOpenModels?: () => void;
  refreshing?: boolean;
  readOnlyReason?: string;
  sensitiveProjectReason?: string | null;
  className?: string;
}

export function ModelPicker({
  entries,
  entryId,
  modelId,
  effort,
  lockedEntryId,
  disabled,
  selectionPending,
  onSelect,
  onRefreshEntry,
  onOpenGatewaySettings,
  onOpenModels,
  refreshing,
  readOnlyReason,
  sensitiveProjectReason,
  className = "",
}: ModelPickerProps) {
  const projectSensitivity = useCurrentWorkbenchProjectSensitivity(sensitiveProjectReason);
  const listId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const effortColRef = useRef<HTMLDivElement>(null);

  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [favorites, setFavorites] = useState<string[]>(() => loadFavorites());
  const [activeTab, setActiveTab] = useState<string>(entryId || entries[0]?.id || "favorites");
  const [highlightedKey, setHighlightedKey] = useState<string | null>(null);
  const [position, setPosition] = useState<CSSProperties>({});
  const { navSourceRef, cancelCorridor, handleRowPointer, onEffortPointerEnter, onListPointerLeave, markKeyboardNav } = useSafeTriangleCorridor(open, effortColRef);

  const normalizedTargetBrand = entryId ? normalizeBrandId(entryId) : lockedEntryId ? normalizeBrandId(lockedEntryId) : "";
  const activeEntry = entries.find((e) => e.id === entryId)
    ?? (normalizedTargetBrand ? entries.find((e) => normalizeBrandId(e.id) === normalizedTargetBrand) : undefined);
  const resolvedEntryId = activeEntry?.id ?? entryId;
  const lockedEntry = lockedEntryId
    ? (entries.find((e) => e.id === lockedEntryId) ??
        entries.find((e) => normalizeBrandId(e.id) === normalizeBrandId(lockedEntryId)))
    : undefined;
  const parsedModelSelection = splitPickerModelEffort(modelId);
  const hasExactLiteralModel = Boolean(modelId && activeEntry?.models.some((m) => m.modelId === modelId));
  const cleanSelectedModelId = hasExactLiteralModel ? modelId : (parsedModelSelection.modelId || modelId);
  const effectiveEffort = normalizePickerEffort(effort ?? parsedModelSelection.effort);
  const firstEnabledModelId = (activeEntry?.models as CuratedModelDescriptor[] | undefined)?.find((m) => m.enabled !== false)?.modelId;
  const effectiveModelId = catalogSelection(activeEntry, cleanSelectedModelId, effectiveEffort)?.modelId
    || cleanSelectedModelId || activeEntry?.defaultModelId || firstEnabledModelId || activeEntry?.models[0]?.modelId || "";

  const familiesByEntry = useMemo(
    () => (open ? buildPickerFamiliesMap(entries, groupEntryModelFamilies) : new Map<string, ModelFamily[]>()),
    [open, entries],
  );

  const allFamilies = useMemo(() => (open ? [...familiesByEntry.values()].flat() : []), [open, familiesByEntry]);
  const favoriteSet = useMemo(() => new Set(favorites), [favorites]);

  const isEntrySelectable = (e: AcpEntryDescriptor) =>
    e.installed && (!lockedEntryId || e.id === lockedEntryId || normalizeBrandId(e.id) === normalizeBrandId(lockedEntryId));

  const lennyEntry = entries.find((e) => e.id === "lenny");
  const selectedRawModel = useMemo(
    () =>
      activeEntry?.models.find((m) => m.modelId === effectiveModelId) ??
      activeEntry?.models.find((m) => m.modelId === cleanSelectedModelId) ??
      (effectiveModelId ? { modelId: effectiveModelId } : null),
    [activeEntry, effectiveModelId, cleanSelectedModelId],
  );
  const selectedTabId =
    activeEntry?.id === "lenny" ? resolveLennyModelTabId(selectedRawModel) : resolvedEntryId;
  const apiKeyFamilies = familiesByEntry.get(APIKEY_TAB_ID) ?? [];
  const pureLaborFamilies = familiesByEntry.get(PURE_LABOR_TAB_ID) ?? [];
  const selectedLennyBucket =
    activeEntry?.id === "lenny" ? classifyLennyModel(selectedRawModel) : "subscription";
  const showApiKeyTab = Boolean(
    lennyEntry?.installed && (apiKeyFamilies.length > 0 || selectedLennyBucket === "apikey"),
  );
  const showPureLaborTab = Boolean(
    lennyEntry?.installed && (pureLaborFamilies.length > 0 || selectedLennyBucket === "pure_labor"),
  );

  const currentFamily = useMemo(() => {
    if (!open || !activeEntry) return undefined;
    const list = familiesByEntry.get(selectedTabId) ?? [];
    return list.find(
      (f) =>
        f.variants.some((v) => v.modelId === effectiveModelId) ||
        f.key === `${selectedTabId}::${activeEntry.id}::${effectiveModelId}` ||
        f.key === `${activeEntry.id}::${effectiveModelId}`,
    );
  }, [open, activeEntry, selectedTabId, familiesByEntry, effectiveModelId]);

  const trimmedQuery = query.trim().toLowerCase();
  const isSearching = trimmedQuery.length > 0;

  const visibleFamilies = useMemo(() => {
    if (!open) return [];
    let pool: ModelFamily[];
    if (isSearching) {
      pool = entries.filter(isEntrySelectable).flatMap((e) => [
        ...(familiesByEntry.get(e.id) ?? []),
        ...(e.id === "lenny"
          ? [
              ...(familiesByEntry.get(APIKEY_TAB_ID) ?? []).map((f) => ({
                ...f,
                entryLabel: `${f.entryLabel} · API Key`,
              })),
              ...(familiesByEntry.get(PURE_LABOR_TAB_ID) ?? []).map((f) => ({
                ...f,
                entryLabel: `${f.entryLabel} · 纯苦力`,
              })),
            ]
          : []),
      ]);
      pool = pool.filter((f) => {
        const hay = [
          f.baseName,
          f.group,
          f.entryLabel,
          f.entryId,
          ...f.variants.map((v) => v.modelId + " " + v.rawName + " " + (v.effort?.label ?? "")),
        ]
          .join(" ")
          .toLowerCase();
        return hay.includes(trimmedQuery);
      });
    } else if (activeTab === "favorites") {
      pool = allFamilies.filter((f) => {
        const entry = entries.find((e) => e.id === f.entryId);
        return entry && isEntrySelectable(entry) && isFamilyFavorited(favoriteSet, f.key);
      });
    } else {
      pool = familiesByEntry.get(activeTab) ?? [];
    }
    return pool;
  }, [open, isSearching, entries, familiesByEntry, trimmedQuery, activeTab, allFamilies, favoriteSet, lockedEntryId]);

  const groupedVisible = useMemo(
    () => (open ? groupVisibleModelFamilies(visibleFamilies, { byEntry: isSearching || activeTab === "favorites" }) : new Map<string, ModelFamily[]>()),
    [open, visibleFamilies, isSearching, activeTab],
  );

  const flatVisible = useMemo(() => (open ? [...groupedVisible.values()].flat() : []), [open, groupedVisible]);

  function isFamilyBlockedBySensitivity(family: ModelFamily): boolean {
    return projectSensitivity.sensitive && resolveFamilyPureLaborMeta(family, entries).isPureLabor;
  }

  const selectableVisible = useMemo(
    () => flatVisible.filter((f) => !isFamilyBlockedBySensitivity(f)),
    [flatVisible, projectSensitivity.sensitive, entries],
  );

  const safeCurrentFamily =
    currentFamily && !isFamilyBlockedBySensitivity(currentFamily) ? currentFamily : undefined;

  const highlightedFamily =
    selectableVisible.find((f) => f.key === highlightedKey) ??
    (safeCurrentFamily && selectableVisible.some((f) => f.key === safeCurrentFamily.key) ? safeCurrentFamily : undefined) ??
    selectableVisible[0] ??
    undefined;

  const safeFallbackTab =
    (lennyEntry && isEntrySelectable(lennyEntry) ? "lenny" : undefined) ??
    entries.find(isEntrySelectable)?.id ??
    "favorites";

  useEffect(() => {
    if (open && projectSensitivity.sensitive && activeTab === PURE_LABOR_TAB_ID) {
      setActiveTab(safeFallbackTab);
      setHighlightedKey(null);
    }
  }, [open, projectSensitivity.sensitive, activeTab, safeFallbackTab]);

  const resolvedDisplay = useMemo(
    () => resolveTriggerModelDisplay(activeEntry, modelId, effectiveEffort),
    [activeEntry, modelId, effectiveEffort],
  );
  const confirmed = useRef<{ entryId: string; modelId: string; display: typeof resolvedDisplay } | null>(null);
  useLayoutEffect(() => {
    if (resolvedDisplay.model) confirmed.current = { entryId, modelId, display: resolvedDisplay };
    else if (!refreshing && activeEntry?.models.length) confirmed.current = null;
  }, [entryId, modelId, resolvedDisplay, refreshing, activeEntry]);
  const previous = confirmed.current;
  const triggerDisplay = !resolvedDisplay.model && (refreshing || !activeEntry?.models.length)
    && previous?.entryId === entryId && previous.modelId === modelId
    ? { ...previous.display, effort: resolvedDisplay.effort ?? previous.display.effort } : resolvedDisplay;
  const tabEntry = activeTab === APIKEY_TAB_ID || activeTab === PURE_LABOR_TAB_ID
    ? lennyEntry
    : activeTab !== "favorites"
      ? entries.find((e) => e.id === activeTab)
      : activeEntry;
  const isClaudeCliTab = Boolean(tabEntry && normalizeBrandId(tabEntry.id) === "claude");

  function openMenu() {
    if (disabled) return;
    setQuery("");
    const targetEntry = lockedEntry ?? activeEntry;
    const targetModel =
      targetEntry?.id === "lenny"
        ? (targetEntry.models.find((m) => m.modelId === effectiveModelId) ??
            targetEntry.models.find((m) => m.modelId === cleanSelectedModelId) ??
            (effectiveModelId ? { modelId: effectiveModelId } : null))
        : null;
    const rawPreferredTab =
      (targetEntry?.id === "lenny" ? resolveLennyModelTabId(targetModel) : targetEntry?.id)
      || entries.find(isEntrySelectable)?.id
      || "favorites";
    const preferredTab =
      projectSensitivity.sensitive && rawPreferredTab === PURE_LABOR_TAB_ID
        ? safeFallbackTab
        : rawPreferredTab;
    setActiveTab(preferredTab);
    setHighlightedKey(null);
    markKeyboardNav();
    setOpen(true);
  }

  function closeMenu(restoreFocus = true) {
    setOpen(false);
    if (restoreFocus) triggerRef.current?.focus();
  }

  const toggleFavorite = (key: string) =>
    setFavorites((prev) => {
      const next = toggleFavoriteKey(prev, key);
      saveFavorites(next);
      return next;
    });

  function isModelBlockedBySensitivity(targetEntryId: string, targetModelId: string): boolean {
    if (!projectSensitivity.sensitive) return false;
    const targetEntry = entries.find((e) => e.id === targetEntryId);
    const raw = targetEntry?.models.find((m) => m.modelId === targetModelId);
    return classifyLennyModel(raw ?? { modelId: targetModelId }) === "pure_labor";
  }

  function commitSelection(targetEntryId: string, targetModelId: string, shouldClose = true, targetEffort?: string) {
    if (selectionPending || disabled || readOnlyReason) return;
    if (isModelBlockedBySensitivity(targetEntryId, targetModelId)) return;
    onSelect(targetEntryId, targetModelId, targetEffort);
    if (shouldClose) closeMenu(true);
  }

  function handleFamilyClick(family: ModelFamily) {
    const targetEntry = entries.find((e) => e.id === family.entryId);
    if (!targetEntry || !isEntrySelectable(targetEntry)) return;
    if (isFamilyBlockedBySensitivity(family)) {
      return;
    }
    const chosen = pickPreferredVariant(
      family,
      family.entryId === resolvedEntryId ? effectiveModelId : undefined,
      family.entryId === resolvedEntryId ? effectiveEffort : undefined,
    );
    setHighlightedKey(family.key);
    const hasMultipleEfforts = family.variants.length > 1;
    const alreadySelectedFamily = currentFamily?.key === family.key && family.entryId === resolvedEntryId;
    commitSelection(
      family.entryId,
      chosen.modelId,
      !hasMultipleEfforts || alreadySelectedFamily,
      chosen.effort?.id,
    );
  }

  function handleKeyDown(e: KeyboardEvent) {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Escape" && open) {
      e.preventDefault();
      e.stopPropagation();
      closeMenu(true);
      return;
    }
    if (!open) {
      if (["ArrowDown", "ArrowUp", "Enter", " "].includes(e.key)) {
        e.preventDefault();
        openMenu();
      }
      return;
    }
    if (
      e.key === "ArrowRight" &&
      highlightedFamily &&
      !isFamilyBlockedBySensitivity(highlightedFamily) &&
      highlightedFamily.variants.length > 1
    ) {
      const firstEffort = panelRef.current?.querySelector<HTMLButtonElement>('[role="radio"]:not(:disabled)');
      if (firstEffort) {
        e.preventDefault();
        cancelCorridor();
        firstEffort.focus();
        return;
      }
    }
    if (e.key === "ArrowLeft" && e.target instanceof HTMLButtonElement && e.target.getAttribute("role") === "radio") {
      e.preventDefault();
      cancelCorridor();
      searchRef.current?.focus();
      return;
    }
    if (e.target instanceof HTMLButtonElement && panelRef.current?.contains(e.target)) {
      return;
    }
    if (["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) {
      e.preventDefault();
      markKeyboardNav();
      if (!selectableVisible.length) {
        setHighlightedKey(null);
        return;
      }
      if (e.key === "Home") { setHighlightedKey(selectableVisible[0].key); return; }
      if (e.key === "End") { setHighlightedKey(selectableVisible[selectableVisible.length - 1].key); return; }
      const idx = highlightedFamily ? selectableVisible.findIndex((f) => f.key === highlightedFamily.key) : -1;
      const delta = e.key === "ArrowDown" ? 1 : -1;
      const next = selectableVisible[(idx + delta + selectableVisible.length) % selectableVisible.length];
      if (next) setHighlightedKey(next.key);
      return;
    }
    if (e.key === "Enter" && highlightedFamily) {
      const targetEntry = entries.find((en) => en.id === highlightedFamily.entryId);
      if (!targetEntry || !isEntrySelectable(targetEntry) || isFamilyBlockedBySensitivity(highlightedFamily)) {
        e.preventDefault();
        return;
      }
      e.preventDefault();
      const chosen = pickPreferredVariant(
        highlightedFamily,
        highlightedFamily.entryId === resolvedEntryId ? effectiveModelId : undefined,
        highlightedFamily.entryId === resolvedEntryId ? effectiveEffort : undefined,
      );
      commitSelection(highlightedFamily.entryId, chosen.modelId, true, chosen.effort?.id);
    }
  }

  useLayoutEffect(() => {
    if (!open) return;
    function place() {
      const trigger = triggerRef.current;
      const panel = panelRef.current;
      if (!trigger || !panel) return;
      const r = trigger.getBoundingClientRect();
      const gap = 8;
      const margin = 8;
      const topMargin = innerHeight < 440 ? 8 : 40;
      if ((r.width > 0 || r.height > 0) && (r.bottom <= 0 || r.top >= innerHeight || r.right <= 0 || r.left >= innerWidth)) {
        closeMenu(false);
        return;
      }
      let minLeft = margin;
      if (!trigger.closest("[data-f1-sidebar]")) {
        const sidebarEl = document.querySelector<HTMLElement>("[data-f1-sidebar]");
        if (sidebarEl) {
          const sr = sidebarEl.getBoundingClientRect();
          if (sr.width > 0 && sr.right > margin && r.left >= sr.right - 8) {
            minLeft = Math.max(minLeft, sr.right + 4);
          }
        }
      }
      let maxRight = innerWidth - margin;
      if (!trigger.closest('[data-testid="chat-right-dock"]')) {
        const dockEl = document.querySelector<HTMLElement>('[data-testid="chat-right-dock"]');
        if (dockEl) {
          const dr = dockEl.getBoundingClientRect();
          if (dr.width > 0 && dr.left < innerWidth - margin && r.right <= dr.left + 8) {
            maxRight = Math.min(maxRight, dr.left - 4);
          }
        }
      }
      if (maxRight - minLeft < 340) {
        minLeft = margin;
        maxRight = innerWidth - margin;
      }
      const panelWidth = Math.max(240, Math.min(maxRight - minLeft, 510));
      const above = Math.max(0, r.top - gap - topMargin);
      const below = Math.max(0, innerHeight - r.bottom - gap - margin);
      const desiredHeight = 380;
      const openAbove = above >= Math.min(desiredHeight, 260) || above >= below;
      const lockedHeight = Math.max(160, Math.min(desiredHeight, openAbove ? above : below));
      const left = Math.max(minLeft, Math.min(r.left, maxRight - panelWidth));
      setPosition({
        left,
        width: panelWidth,
        top: openAbove ? undefined : Math.max(topMargin, Math.min(r.bottom + gap, innerHeight - margin - lockedHeight)),
        bottom: openAbove ? Math.max(margin, Math.min(innerHeight - r.top + gap, innerHeight - topMargin - lockedHeight)) : undefined,
        height: lockedHeight,
        maxHeight: lockedHeight,
      });
    }
    place();
    searchRef.current?.focus();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onOutside = (e: Event) => {
      const t = e.target as Node;
      if (!panelRef.current?.contains(t) && !triggerRef.current?.contains(t)) {
        closeMenu(false);
      }
    };
    const onWindowKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape" && !e.isComposing && e.keyCode !== 229 && !e.defaultPrevented) {
        e.preventDefault();
        e.stopPropagation();
        closeMenu(true);
      }
    };
    document.addEventListener("pointerdown", onOutside, true);
    window.addEventListener("keydown", onWindowKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onOutside, true);
      window.removeEventListener("keydown", onWindowKeyDown, true);
    };
  }, [open]);

  useEffect(() => {
    if (open && highlightedFamily && navSourceRef.current === "keyboard") {
      const escaped =
        typeof CSS !== "undefined" && CSS.escape
          ? CSS.escape(highlightedFamily.key)
          : highlightedFamily.key.replace(/"/g, '\\"');
      panelRef.current
        ?.querySelector(`[data-family-key="${escaped}"]`)
        ?.scrollIntoView?.({ block: "nearest" });
    }
  }, [open, highlightedFamily?.key]);

  const optionIds = useMemo(
    () => new Map(flatVisible.map((f, idx) => [f.key, `${listId}-opt-${idx}`])),
    [flatVisible, listId],
  );
  const activeOptionId = highlightedFamily ? optionIds.get(highlightedFamily.key) : undefined;
  const showEffortVariants = (highlightedFamily?.variants.length ?? 0) > 1;
  const highlightedSelectedVariant = highlightedFamily && pickPreferredVariant(
    highlightedFamily,
    highlightedFamily.entryId === resolvedEntryId ? effectiveModelId : undefined,
    highlightedFamily.entryId === resolvedEntryId ? effectiveEffort : undefined,
  );

  const highlightedRawModel = highlightedFamily
    ? entries.find((e) => e.id === highlightedFamily.entryId)?.models.find((m) => m.modelId === (highlightedSelectedVariant?.modelId ?? highlightedFamily.variants[0]?.modelId))
    : undefined;
  // Only say what the user can act on; internal plumbing (e.g. how tools are bridged) stays out of sight.
  const lockedDisplayEntry = lockedEntry ?? (lockedEntryId ? { id: normalizeBrandId(lockedEntryId), label: lockedEntryId } : undefined);
  const footerNote = lockedEntryId
    ? `这个对话已绑定 ${entryDisplayName(lockedDisplayEntry)}，可换模型；想换智能体请新建对话或用「换智能体」`
    : activeTab === PURE_LABOR_TAB_ID
      ? "纯苦力（外部高危公益站/自动轮换池）独立入口；敏感项目自动禁用"
    : activeTab === APIKEY_TAB_ID
      ? "按量 API Key 独立入口，与订阅号池隔离；订阅耗尽绝不自动借用按量 Key"
      : tabEntry?.id === "lenny"
        ? "聚合渠道只包含通过 Lenny 接入的部分厂商，直连和纯 API Key 另列"
      : tabEntry?.id === "devin"
        ? "Devin（官方 CLI）走本机 devin auth login 官方直连（支持 Fusion），与「Lenny · Devin 订阅池」独立"
        : tabEntry?.id === "omp" ? "OMP 官方 ACP 直连，可在用量页管理独立配置"
        : tabEntry?.id === "opencode" ? "OpenCode（官方 ACP）独立直连（支持内置免费模型与自有供应商），不经过聚合渠道" : null;

  const triggerFullName = triggerDisplay.fullName ?? triggerDisplay.name;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled || !!readOnlyReason}
        title={
          [
            readOnlyReason ? `模型由智能体标记为只读：${readOnlyReason}` : undefined,
            triggerFullName,
            triggerDisplay.effort ? `思考档位：${triggerDisplay.effort}` : undefined,
          ].filter(Boolean).join(" · ") || triggerFullName
        }
        role="combobox"
        aria-label="模型"
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-controls={open ? listId : undefined}
        data-testid="unified-model-picker-trigger"
        onKeyDown={handleKeyDown}
        onClick={() => (open ? closeMenu(true) : openMenu())}
        className={`inline-flex h-7 min-w-0 shrink max-w-[300px] items-center gap-1.5 overflow-hidden rounded-lg px-2 text-xs text-foreground/90 transition-colors hover:bg-accent disabled:opacity-50 ${
          open ? "bg-accent" : ""
        } ${className}`}
      >
        <span className="shrink-0">
          <ModelVendorIcon
            group={triggerDisplay.model?.vendor ?? triggerDisplay.model?.group}
            modelId={triggerDisplay.model?.modelId ?? modelId}
            name={triggerFullName}
            fallbackEntryId={normalizeBrandId(activeEntry?.id ?? (entryId || lockedEntryId || ""))}
            className="size-3.5"
          />
        </span>
        <span
          title={triggerFullName}
          className={`truncate font-medium ${triggerDisplay.unavailable ? "text-muted-foreground" : ""}`}
        >
          {triggerDisplay.name}
        </span>
        {isPureLaborModelDescriptor(triggerDisplay.model ?? selectedRawModel) && (
          <span
            data-testid="model-picker-trigger-pure-labor-badge"
            className="shrink-0 rounded bg-warn/15 px-1 py-px text-[9.5px] font-medium text-warn"
          >
            纯苦力 · 高危
          </span>
        )}
        {readOnlyReason && <Lock className="size-3 shrink-0 text-muted-foreground" aria-label="模型只读" />}
        {triggerDisplay.effort && (
          <span className="shrink-0 rounded bg-accent/80 px-1 py-px text-[10px] text-muted-foreground">
            {triggerDisplay.effort}
          </span>
        )}
        <ChevronDown size={12} className="shrink-0 text-muted-foreground" />
      </button>

      {open &&
        createPortal(
          <div
            ref={panelRef}
            tabIndex={-1}
            onKeyDown={handleKeyDown}
            style={position}
            data-testid="unified-model-picker-popover"
            className="fixed z-[100] flex flex-col overflow-hidden rounded-xl border bg-card text-xs text-foreground shadow-2xl"
          >
            <div className="flex min-h-0 flex-1">
              {/* Left Rail: Authentic Brand Icons + Crisp Short Labels */}
              <div
                aria-label="智能体"
                className="flex w-14 shrink-0 flex-col items-center gap-1 overflow-y-auto border-r bg-sidebar/80 px-1 py-1.5 [scrollbar-width:none]"
              >
                <button
                  type="button"
                  title="常用收藏"
                  aria-label="常用收藏"
                  aria-pressed={activeTab === "favorites"}
                  onClick={() => {
                    setQuery("");
                    setActiveTab("favorites");
                  }}
                  className={`relative flex w-full flex-col items-center justify-center gap-0.5 rounded-lg py-1.5 transition-colors ${
                    activeTab === "favorites"
                      ? "bg-accent text-foreground"
                      : "text-muted-foreground hover:bg-accent/60 hover:text-foreground"
                  }`}
                >
                  <Star className={`size-4 ${activeTab === "favorites" ? "fill-current text-warn" : ""}`} />
                  <span className="text-[9.5px] leading-none">收藏</span>
                  {activeTab === "favorites" && (
                    <span className="absolute right-0 top-2 h-5 w-0.5 rounded-full bg-primary" />
                  )}
                </button>
                <div className="my-0.5 h-px w-8 bg-border" />
                {entries.map((e) => {
                  const selectable = isEntrySelectable(e);
                  const isLockedOut = e.installed && !!lockedEntryId && e.id !== lockedEntryId && normalizeBrandId(e.id) !== normalizeBrandId(lockedEntryId);
                  const active = activeTab === e.id && !isSearching;
                  const fullLabel = entryDisplayName(e);
                  const tip = !e.installed
                    ? `${fullLabel} · 这台机器还没安装`
                    : isLockedOut
                      ? `${fullLabel} · 这个对话已绑定其他智能体，新建对话可选它`
                      : e.id === "lenny"
                        ? "账号网关：你自己的账号聚合（Cursor / Factory / Lenny · Devin 订阅池 / Warp 等聚合）"
                        : e.id === "devin"
                          ? "Devin（官方 CLI）：使用你本机 devin auth login 直连（含 Fusion），不经过聚合渠道"
                          : e.id === "omp" ? "OMP 官方 ACP 直连"
                          : e.id === "opencode" ? "OpenCode（官方 ACP）：独立直连，不经过聚合渠道" : fullLabel;
                  return (
                    <button
                      key={e.id}
                      type="button"
                      title={tip}
                      aria-label={fullLabel}
                      aria-pressed={active}
                      aria-disabled={!selectable}
                      onClick={() => {
                        if (!selectable) return;
                        setQuery("");
                        setActiveTab(e.id);
                        const first = familiesByEntry.get(e.id)?.[0];
                        setHighlightedKey(first?.key ?? null);
                      }}
                      className={`relative flex w-full flex-col items-center justify-center gap-0.5 rounded-lg py-1.5 transition-colors ${
                        active
                          ? "bg-accent text-foreground"
                          : selectable
                            ? "text-muted-foreground hover:bg-accent/60 hover:text-foreground"
                            : "cursor-not-allowed text-muted-foreground/35"
                      }`}
                    >
                      <ProviderBrandIcon id={e.id} className="size-4" />
                      <span title={entryDisplayName(e)} className="max-w-full truncate px-0.5 text-[9.5px] leading-none">
                        {entryShortLabel(e)}
                      </span>
                      {isLockedOut && <Lock className="absolute right-1 top-1 size-2.5 text-muted-foreground" />}
                      {active && <span className="absolute right-0 top-2 h-5 w-0.5 rounded-full bg-primary" />}
                    </button>
                  );
                })}
                {showApiKeyTab && lennyEntry && (
                  <ApiKeyRailButton
                    active={activeTab === APIKEY_TAB_ID && !isSearching}
                    selectable={isEntrySelectable(lennyEntry)}
                    onClick={() => {
                      if (!isEntrySelectable(lennyEntry)) return;
                      setQuery("");
                      setActiveTab(APIKEY_TAB_ID);
                      setHighlightedKey(apiKeyFamilies[0]?.key ?? null);
                    }}
                  />
                )}
                {showPureLaborTab && lennyEntry && (
                  <PureLaborRailButton
                    active={activeTab === PURE_LABOR_TAB_ID && !isSearching}
                    selectable={isEntrySelectable(lennyEntry)}
                    sensitiveBlocked={projectSensitivity.sensitive}
                    sensitiveReason={projectSensitivity.reason}
                    onClick={() => {
                      if (!isEntrySelectable(lennyEntry) || projectSensitivity.sensitive) return;
                      setQuery("");
                      setActiveTab(PURE_LABOR_TAB_ID);
                      setHighlightedKey(pureLaborFamilies[0]?.key ?? null);
                    }}
                  />
                )}
              </div>

              {/* Middle Column: Search + Deduplicated Model Families with Vendor Icons */}
              <div className="flex min-h-0 min-w-0 flex-1 flex-col">
                <div className="flex h-9 shrink-0 items-center gap-1.5 border-b px-2.5">
                  <Search size={13} className="shrink-0 text-muted-foreground" />
                  <input
                    ref={searchRef}
                    aria-label="搜索模型"
                    aria-controls={listId}
                    aria-activedescendant={activeOptionId}
                    placeholder="搜索模型…"
                    value={query}
                    onChange={(e) => {
                      setQuery(e.target.value);
                      setHighlightedKey(null);
                    }}
                    className="min-w-0 flex-1 bg-transparent text-xs outline-none placeholder:text-muted-foreground"
                  />
                  {tabEntry?.installed && onRefreshEntry && !isClaudeCliTab && (
                    <button
                      type="button"
                      title={refreshing ? "正在刷新模型列表…" : `重新读取 ${entryDisplayName(tabEntry)} 的模型列表`}
                      aria-label="刷新模型清单"
                      aria-busy={refreshing || undefined}
                      disabled={refreshing}
                      onClick={() => void onRefreshEntry(tabEntry.id)}
                      className="grid size-6 shrink-0 place-items-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
                    >
                      <RefreshCw size={12} className={refreshing ? "animate-spin" : ""} />
                    </button>
                  )}
                </div>

                {selectionPending && (
                  <p role="status" className="px-3 py-1 text-xs text-muted-foreground">操作完成后可切换模型</p>
                )}
                {!isSearching && activeTab === PURE_LABOR_TAB_ID && projectSensitivity.sensitive && (
                  <div
                    data-testid="model-picker-pure-labor-sensitive-banner"
                    role="status"
                    className="flex shrink-0 items-center gap-1.5 border-b border-warn/30 bg-warn/10 px-2.5 py-1.5 text-[10.5px] font-medium text-warn"
                  >
                    <ShieldAlert className="size-3.5 shrink-0" aria-hidden />
                    <span
                      className="truncate"
                      title={projectSensitivity.reason ?? "敏感项目已禁用外部高危「纯苦力」模型"}
                    >
                      {projectSensitivity.reason ?? "敏感项目已禁用外部高危「纯苦力」模型，请改用订阅或常规自有 API Key"}
                    </span>
                  </div>
                )}
                {tabEntry &&
                  (!isSearching || tabEntry.probeError || tabEntry.probeSucceeded === false) &&
                  tabEntry.probeSucceeded !== true &&
                  (tabEntry.probeSucceeded === false || tabEntry.probeError || tabEntry.probeCachedAt ||
                    tabEntry.capabilitySource === "probe_failed" ||
                    (!tabEntry.managedCatalog && !isClaudeCliTab && tabEntry.capabilitySource === "static_seed")) && (() => {
                    const isFailed = Boolean(tabEntry.probeError || tabEntry.capabilitySource === "probe_failed" || tabEntry.probeSucceeded === false);
                    const cached = tabEntry.probeCachedAt ? new Date(tabEntry.probeCachedAt).toLocaleString("zh-CN", { hour12: false }) : "";
                    const probeMsg = [
                      isFailed ? `模型探测失败：${tabEntry.probeError || "未收到有效模型清单，请重新连接"}` : "",
                      cached ? `${tabEntry.models.length ? "当前使用缓存" : "上次探测成功"}，更新于 ${cached}`
                        : tabEntry.models.length ? "显示已有清单，缓存时间未知" : "",
                    ].filter(Boolean).join("。") || "当前展示预设清单，请连接读取实际会话能力";
                    return (
                      <div role="status" data-testid="model-picker-probe-status" className="flex shrink-0 items-center justify-between gap-2 border-b bg-amber-50 px-3 py-2 text-sm font-medium text-amber-950 dark:bg-amber-950 dark:text-amber-100">
                        <span title={probeMsg} className="max-h-28 min-w-0 overflow-y-auto break-words">{probeMsg}</span>
                        {onRefreshEntry && tabEntry.installed && (
                          <button type="button" disabled={refreshing} onClick={() => void onRefreshEntry(tabEntry.id)} className="shrink-0 rounded border px-1.5 py-0.5 text-[10px] text-foreground hover:bg-accent">
                            {isFailed ? "重新探测" : "连接读取"}
                          </button>
                        )}
                      </div>
                    );
                  })()}

                <div
                  id={listId}
                  role="listbox"
                  aria-label="模型"
                  aria-activedescendant={activeOptionId}
                  onPointerLeave={onListPointerLeave}
                  onScroll={cancelCorridor}
                  className="min-h-0 flex-1 overflow-y-auto p-1"
                >
                  {!isSearching &&
                    activeTab === selectedTabId &&
                    Boolean(modelId) &&
                    triggerDisplay.unavailable &&
                    Boolean(activeEntry?.managedCatalog || activeEntry?.probeSucceeded !== undefined) && (
                      <div
                        role="option"
                        aria-disabled="true"
                        aria-selected="false"
                        data-testid="model-picker-unavailable-selection"
                        className="mb-1 flex cursor-not-allowed items-center justify-between gap-2 rounded-lg border border-dashed px-2 py-1.5 opacity-60"
                      >
                        <span title={modelId} className="truncate text-muted-foreground">{modelId}</span>
                        <span className="shrink-0 rounded bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground">
                          {triggerDisplay.model ? "所选档位不可用" : "当前无可用账号或已停用"}
                        </span>
                      </div>
                    )}
                  {!isSearching &&
                    activeTab === "favorites" &&
                    favorites
                      .filter((favKey) => {
                        const parts = favKey.split("::");
                        const isVirtualTab = parts[0] === APIKEY_TAB_ID || parts[0] === PURE_LABOR_TAB_ID;
                        const favEntryId = isVirtualTab ? parts[1] : parts[0];
                        const favEntry = entries.find((e) => e.id === favEntryId);
                        return (
                          favEntry &&
                          isEntrySelectable(favEntry) &&
                          (favEntry.managedCatalog || favEntry.probeSucceeded === true) &&
                          !allFamilies.some((f) => favoriteKeyAliases(f.key).includes(favKey))
                        );
                      })
                      .map((favKey) => {
                        const parts = favKey.split("::");
                        const isVirtualTab = parts[0] === APIKEY_TAB_ID || parts[0] === PURE_LABOR_TAB_ID;
                        const rawBase = isVirtualTab
                          ? (parts.slice(2).join("::") || favKey)
                          : (parts.slice(1).join("::") || favKey);
                        return (
                          <div
                            key={`unavailable-${favKey}`}
                            role="option"
                            aria-disabled="true"
                            aria-selected="false"
                            data-testid="model-picker-unavailable-favorite"
                            className="mb-1 flex cursor-not-allowed items-center justify-between gap-2 rounded-lg border border-dashed px-2 py-1.5 opacity-60"
                          >
                            <span title={rawBase} className="truncate text-muted-foreground">{rawBase}</span>
                            <span className="shrink-0 rounded bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground">
                              当前无可用账号或已停用
                            </span>
                            <button
                              type="button"
                              tabIndex={-1}
                              aria-label={`取消收藏 ${rawBase}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                toggleFavorite(favKey);
                              }}
                              className="grid size-5 shrink-0 place-items-center rounded text-warn"
                            >
                              <Star className="size-3 fill-current" />
                            </button>
                          </div>
                        );
                      })}
                  {[...groupedVisible].map(([group, list]) => (
                    <Fragment key={group}>
                      {group && (
                        <div className="px-2 pb-1 pt-2 text-[10px] font-medium uppercase tracking-wider text-muted-foreground/80 first:pt-1">
                          {group}
                        </div>
                      )}
                      {list.map((family) => {
                        const isSelected =
                          family.entryId === resolvedEntryId &&
                          family.variants.some((v) => v.modelId === effectiveModelId);
                        const isHighlighted = highlightedFamily?.key === family.key;
                        const isFav = isFamilyFavorited(favoriteSet, family.key);
                        const pureLaborMeta = resolveFamilyPureLaborMeta(family, entries);
                        const sensitiveBlocked = pureLaborMeta.isPureLabor && projectSensitivity.sensitive;
                        const sensitiveReason = sensitiveBlocked
                          ? (projectSensitivity.reason ?? "敏感项目默认禁用外部高危「纯苦力」公益站模型")
                          : undefined;
                        const ctxBadge = typeof family.contextWindow === "number" && Number.isFinite(family.contextWindow) && family.contextWindow > 0
                          ? formatCompactTokens(family.contextWindow, { decimals: 1, trimTrailingZero: true })
                          : null;
                        const roleTag = lookupModelRoleTag(family.variants[0]?.modelId ?? family.key.split("::").slice(1).join("::"));
                        return (
                          <div
                            key={family.key}
                            id={optionIds.get(family.key)}
                            role="option"
                            aria-disabled={selectionPending || sensitiveBlocked || undefined}
                            data-sensitive-disabled={sensitiveBlocked || undefined}
                            data-family-key={family.key}
                            data-active={isHighlighted}
                            aria-selected={isSelected}
                            title={sensitiveReason}
                            onPointerEnter={(e) => {
                              if (sensitiveBlocked) return;
                              handleRowPointer(family.key, highlightedFamily?.key, showEffortVariants, e, setHighlightedKey);
                            }}
                            onPointerMove={(e) => {
                              if (sensitiveBlocked) return;
                              handleRowPointer(family.key, highlightedFamily?.key, showEffortVariants, e, setHighlightedKey);
                            }}
                            onClick={() => handleFamilyClick(family)}
                            className={`group flex items-center gap-2 rounded-lg px-2 py-1.5 transition-colors ${
                              sensitiveBlocked
                                ? "cursor-not-allowed opacity-60"
                                : "cursor-pointer"
                            } ${
                              isHighlighted && !sensitiveBlocked ? "bg-accent" : sensitiveBlocked ? "" : "hover:bg-accent/60"
                            }`}
                          >
                            <span className="shrink-0 opacity-90">
                              <ModelVendorIcon
                                group={family.group}
                                modelId={family.variants[0]?.modelId}
                                name={family.baseName}
                                fallbackEntryId={family.entryId}
                                className="size-3.5"
                              />
                            </span>
                            <div className="min-w-0 flex-1">
                              <div
                                title={family.baseName}
                                className={`truncate font-medium ${
                                  sensitiveBlocked ? "text-muted-foreground line-through" : "text-foreground/95"
                                }`}
                              >
                                {family.baseName}
                              </div>
                              {sensitiveReason && (
                                <div
                                  data-testid="model-picker-sensitive-reason"
                                  className="truncate text-[10px] text-warn"
                                >
                                  {sensitiveReason}
                                </div>
                              )}
                              {roleTag && (
                                <div title={roleTag.shortTag} className="max-w-full truncate text-[10px] leading-4 text-muted-foreground">
                                  {roleTag.shortTag}
                                </div>
                              )}
                            </div>
                            {pureLaborMeta.isPureLabor && (
                              <span
                                data-testid="model-picker-pure-labor-badge"
                                className="shrink-0 rounded bg-warn/15 px-1.5 py-px text-[9.5px] font-medium text-warn"
                              >
                                {pureLaborMeta.requiresNonUsNode ? "纯苦力 · 高危 · 非美区" : "纯苦力 · 高危"}
                              </span>
                            )}
                            {!pureLaborMeta.isPureLabor && pureLaborMeta.requiresNonUsNode && (
                              <span className="shrink-0 rounded bg-warn/15 px-1 py-px text-[9.5px] text-warn">
                                非美区
                              </span>
                            )}
                            {ctxBadge && (
                              <span className="shrink-0 rounded bg-accent/60 px-1 py-px text-[9.5px] text-muted-foreground">
                                {ctxBadge}
                              </span>
                            )}
                            {family.hasDefault && (
                              <span className="shrink-0 rounded bg-secondary px-1 py-px text-[10px] text-muted-foreground">
                                默认
                              </span>
                            )}
                            <button
                              type="button"
                              tabIndex={-1}
                              disabled={sensitiveBlocked}
                              aria-disabled={sensitiveBlocked || undefined}
                              aria-label={isFav ? `取消收藏 ${family.baseName}` : `收藏 ${family.baseName}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                if (sensitiveBlocked) return;
                                toggleFavorite(family.key);
                              }}
                              className={`grid size-5 shrink-0 place-items-center rounded transition-opacity ${
                                sensitiveBlocked
                                  ? "cursor-not-allowed text-muted-foreground/40 opacity-40"
                                  : isFav
                                    ? "text-warn opacity-100"
                                    : "text-muted-foreground opacity-0 hover:text-foreground group-hover:opacity-100"
                              }`}
                            >
                              <Star className={`size-3 ${isFav ? "fill-current" : ""}`} />
                            </button>
                            {isSelected && <Check size={13} className="shrink-0 text-foreground" />}
                          </div>
                        );
                      })}
                    </Fragment>
                  ))}

                  {!flatVisible.length && (
                    <div className="flex h-full flex-col items-center justify-center gap-2 px-4 py-8 text-center text-muted-foreground">
                      <p>
                        {activeTab === "favorites" && !isSearching
                          ? "还没有收藏模型，点模型右侧星星可收藏"
                          : tabEntry && !tabEntry.managedCatalog && !isSearching
                            ? `${entryDisplayName(tabEntry)} 没有提供模型列表，可直接用它的默认模型`
                            : "没有匹配的模型"}
                      </p>
                      {tabEntry &&
                        activeTab !== APIKEY_TAB_ID &&
                        activeTab !== PURE_LABOR_TAB_ID &&
                        !tabEntry.managedCatalog &&
                        !isSearching &&
                        isEntrySelectable(tabEntry) && (
                        <button
                          type="button"
                          onClick={() => commitSelection(tabEntry.id, "", true)}
                          className="rounded-md border px-2.5 py-1 text-xs text-foreground hover:bg-accent"
                        >
                          直接使用 {entryDisplayName(tabEntry)}
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </div>

              {/* Right Docked Column: Unified Thinking / Reasoning Effort */}
              <div
                ref={effortColRef}
                aria-label="思考程度"
                data-testid="model-picker-effort-column"
                onPointerEnter={onEffortPointerEnter}
                className="flex min-h-0 w-[clamp(112px,30%,148px)] shrink-0 flex-col border-l bg-sidebar/50 p-2"
              >
                <div className="mb-1.5 px-1.5 text-[10px] font-medium uppercase tracking-wider text-muted-foreground/80">
                  思考程度
                </div>
                {highlightedFamily ? (
                  showEffortVariants ? (
                    <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto" role="radiogroup" aria-label="思考程度">
                      {highlightedFamily.variants.map((variant) => {
                        const checked =
                          variant.modelId === highlightedSelectedVariant?.modelId &&
                          variant.effort?.id === highlightedSelectedVariant?.effort?.id &&
                          (highlightedFamily.entryId !== resolvedEntryId || variant.modelId === effectiveModelId);
                        return (
                          <button
                            key={`${variant.modelId}::${variant.effort?.id ?? "std"}`}
                            type="button"
                            role="radio"
                            aria-checked={checked}
                            disabled={isFamilyBlockedBySensitivity(highlightedFamily)}
                            onClick={() => {
                              if (isFamilyBlockedBySensitivity(highlightedFamily)) return;
                              commitSelection(highlightedFamily.entryId, variant.modelId, true, variant.effort?.id);
                            }}
                            className={`flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${checked ? "bg-accent font-medium text-foreground" : "text-muted-foreground hover:bg-accent/60 hover:text-foreground"}`}
                          >
                            <span className="truncate" title={variant.effort?.shortLabel}>{variant.effort?.label ?? "标准"}</span>
                            {checked && <Check size={12} className="shrink-0" />}
                          </button>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="min-h-0 flex-1 space-y-2 overflow-y-auto px-1.5 py-1">
                      <div className="rounded-lg bg-accent/50 px-2 py-1.5 text-[11px] text-foreground/90">
                        {highlightedFamily.variants[0]?.effort?.label
                          ? `${highlightedFamily.variants[0].effort.label}（固定）`
                          : "标准思考"}
                      </div>
                      <p className="text-[10.5px] leading-relaxed text-muted-foreground">
                        这个模型会自己决定想多深，不用选
                      </p>
                    </div>
                  )
                ) : (
                  <p className="px-1.5 py-1 text-[11px] text-muted-foreground">先在左边选一个模型</p>
                )}
                {highlightedFamily?.entryId === "lenny" && highlightedRawModel && classifyLennyModel(highlightedRawModel) === "subscription" && (
                  <LennyVariantToggles
                    modelId={highlightedRawModel.modelId}
                    contextWindow={highlightedRawModel.contextWindow}
                    lennyMeta={highlightedRawModel.lennyMeta}
                    onSelectVariant={(nextId) => commitSelection("lenny", nextId, true, highlightedSelectedVariant?.effort?.id)}
                  />
                )}
              </div>
            </div>

            {(footerNote || (tabEntry?.id === "lenny" && (onOpenModels || onOpenGatewaySettings))) && (
              <div className="flex shrink-0 items-center justify-between gap-2 border-t bg-sidebar/60 px-3 py-1.5 text-[10.5px] text-muted-foreground">
                <span title={footerNote ?? undefined} className="truncate">{footerNote}</span>
                {tabEntry?.id === "lenny" && (onOpenModels || onOpenGatewaySettings) && (
                  <button
                    type="button"
                    onClick={() => {
                      closeMenu(false);
                      (onOpenModels ?? onOpenGatewaySettings)?.();
                    }}
                    className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] text-foreground/85 hover:bg-accent"
                  >
                    <Settings2 size={11} />
                    管理模型开关
                  </button>
                )}
              </div>
            )}
          </div>,
          document.body,
        )}
    </>
  );
}
