import { Fragment, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Ban, KeyRound, Plus, ShieldAlert } from "lucide-react";
import { formatCompactTokens } from "../../../../shared/format";
import type { AcpEntryDescriptor } from "../../../../shared/protocol";
import { groupVisibleModelFamilies } from "../../../store/apiKeyModelGrouping";
import { ModelVendorIcon, ThreadBrandIcon } from "../../../widgets/BrandIcons";
import { entryDisplayName, groupEntryModelFamilies, pickPreferredVariant, type ModelFamily } from "../../../widgets/ChatCore/ModelPicker";
import {
  APIKEY_TAB_ID,
  PURE_LABOR_TAB_ID,
  buildPickerFamiliesMap,
  isPureLaborModelBlocked,
  resolveFamilyPureLaborMeta,
  useProjectSensitivity,
} from "../../../widgets/ChatCore/ModelPickerLennyToggles";
import { useSafeTriangleCorridor } from "../../../ui/safeTriangle";
import { SearchInput, cn } from "../../../ui";

interface RoomInlineModelPickerProps {
  entries: readonly AcpEntryDescriptor[];
  open: boolean;
  disabled?: boolean;
  projectId?: string | null;
  onPickMember: (pick: { entryId: string; modelId: string; effort?: string; displayName: string }) => void;
}

/** Embedded 3-column Syn ModelPicker for CreateRoomModal Zone ② with Safe Triangle corridor. */
export function RoomInlineModelPicker({ entries, open, disabled, projectId, onPickMember }: RoomInlineModelPickerProps) {
  const listId = useId();
  const effortColRef = useRef<HTMLDivElement>(null);
  const selectableEntries = useMemo(() => entries.filter((e) => e.installed && e.automationAllowed !== false), [entries]);
  const [activeEntryId, setActiveEntryId] = useState<string>(() => selectableEntries[0]?.id ?? "");
  const [query, setQuery] = useState("");
  const [highlightedKey, setHighlightedKey] = useState<string | null>(null);
  const { cancelCorridor, handleRowPointer, onEffortPointerEnter, onListPointerLeave, markKeyboardNav } =
    useSafeTriangleCorridor(open, effortColRef);
  const sensitivity = useProjectSensitivity(projectId);

  const familiesByEntry = useMemo(
    () => buildPickerFamiliesMap(selectableEntries, groupEntryModelFamilies),
    [selectableEntries],
  );
  const lennyEntry = selectableEntries.find((e) => e.id === "lenny");
  const apiKeyFamilies = familiesByEntry.get(APIKEY_TAB_ID) ?? [];
  const pureLaborFamilies = familiesByEntry.get(PURE_LABOR_TAB_ID) ?? [];
  const showApiKeyTab = Boolean(lennyEntry && apiKeyFamilies.length > 0);
  const showPureLaborTab = Boolean(lennyEntry && pureLaborFamilies.length > 0);

  useEffect(() => {
    if (!open) { setQuery(""); setHighlightedKey(null); return; }
    const isValidTab =
      selectableEntries.some((e) => e.id === activeEntryId) ||
      (showApiKeyTab && activeEntryId === APIKEY_TAB_ID) ||
      (showPureLaborTab && !sensitivity.sensitive && activeEntryId === PURE_LABOR_TAB_ID);
    if (!isValidTab) {
      setActiveEntryId(
        activeEntryId === PURE_LABOR_TAB_ID && lennyEntry
          ? lennyEntry.id
          : (selectableEntries[0]?.id ?? ""),
      );
      setHighlightedKey(null);
    }
  }, [open, selectableEntries, activeEntryId, showApiKeyTab, showPureLaborTab, sensitivity.sensitive, lennyEntry]);

  const trimmedQuery = query.trim().toLowerCase();
  const isSearching = trimmedQuery.length > 0;
  const isVirtualTab = activeEntryId === APIKEY_TAB_ID || activeEntryId === PURE_LABOR_TAB_ID;
  const activeEntry = isVirtualTab ? lennyEntry : (selectableEntries.find((e) => e.id === activeEntryId) ?? selectableEntries[0]);

  const visibleFamilies = useMemo(() => {
    if (!isSearching) {
      if (activeEntryId === APIKEY_TAB_ID) return apiKeyFamilies;
      if (activeEntryId === PURE_LABOR_TAB_ID) return pureLaborFamilies;
      return activeEntry ? familiesByEntry.get(activeEntry.id) ?? [] : [];
    }
    return selectableEntries
      .flatMap((e) => [
        ...(familiesByEntry.get(e.id) ?? []),
        ...(e.id === "lenny"
          ? [
              ...apiKeyFamilies.map((f) => ({ ...f, entryLabel: `${f.entryLabel} · API Key` })),
              ...pureLaborFamilies.map((f) => ({ ...f, entryLabel: `${f.entryLabel} · 纯苦力` })),
            ]
          : []),
      ])
      .filter((f) =>
        [f.baseName, f.group, f.entryLabel, f.entryId, ...f.variants.map((v) => `${v.modelId} ${v.rawName} ${v.effort?.label ?? ""}`)]
          .join(" ").toLowerCase().includes(trimmedQuery),
      );
  }, [isSearching, activeEntryId, apiKeyFamilies, pureLaborFamilies, selectableEntries, familiesByEntry, trimmedQuery, activeEntry]);

  const groupedVisible = useMemo(() => groupVisibleModelFamilies(visibleFamilies, { byEntry: isSearching }), [visibleFamilies, isSearching]);
  const flatVisible = useMemo(() => [...groupedVisible.values()].flat(), [groupedVisible]);

  function isFamilyBlocked(family: ModelFamily): boolean {
    return sensitivity.sensitive && resolveFamilyPureLaborMeta(family, selectableEntries).isPureLabor;
  }

  const highlightedFamily =
    flatVisible.find((f) => f.key === highlightedKey) ??
    flatVisible.find((f) => !isFamilyBlocked(f)) ??
    flatVisible[0];
  const highlightedBlocked = highlightedFamily ? isFamilyBlocked(highlightedFamily) : false;
  const showEffortVariants = (highlightedFamily?.variants.length ?? 0) > 1;

  function pickFamilyDefault(family: ModelFamily) {
    if (disabled || isFamilyBlocked(family)) return;
    const chosen = pickPreferredVariant(family);
    onPickMember({ entryId: family.entryId, modelId: chosen.modelId, effort: chosen.effort?.id, displayName: family.baseName });
  }

  function isVariantBlocked(family: ModelFamily, modelId: string): boolean {
    const raw = selectableEntries.find((e) => e.id === family.entryId)?.models.find((m) => m.modelId === modelId);
    return isPureLaborModelBlocked(raw ?? { modelId }, sensitivity.sensitive);
  }

  function handleKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (!flatVisible.length) return;
    if (["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) {
      e.preventDefault();
      markKeyboardNav();
      if (e.key === "Home") { setHighlightedKey(flatVisible[0].key); return; }
      if (e.key === "End") { setHighlightedKey(flatVisible[flatVisible.length - 1].key); return; }
      const idx = highlightedFamily ? flatVisible.findIndex((f) => f.key === highlightedFamily.key) : -1;
      setHighlightedKey(flatVisible[(idx + (e.key === "ArrowDown" ? 1 : -1) + flatVisible.length) % flatVisible.length].key);
    } else if (e.key === "Enter" && highlightedFamily) {
      e.preventDefault();
      pickFamilyDefault(highlightedFamily);
    }
  }

  return (
    <div data-testid="room-inline-model-picker" onKeyDown={handleKeyDown} className="grid h-[276px] grid-cols-[142px_minmax(0,1fr)_136px] overflow-hidden rounded-xl border border-border bg-sidebar">
      <div aria-label="选择入口" className="flex min-h-0 flex-col gap-1 overflow-y-auto border-r border-border bg-background/70 p-2">
        {selectableEntries.map((entry) => {
          const active = !isSearching && !isVirtualTab && activeEntry?.id === entry.id;
          return (
            <button
              key={entry.id} type="button" aria-pressed={active}
              onClick={() => { setQuery(""); setActiveEntryId(entry.id); setHighlightedKey(familiesByEntry.get(entry.id)?.[0]?.key ?? null); }}
              className={cn("flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition-colors", active ? "bg-card font-semibold text-foreground ring-1 ring-border" : "text-muted-foreground hover:bg-accent hover:text-foreground")}
            >
              <ThreadBrandIcon entryId={entry.id} modelId={entry.defaultModelId ?? entry.models[0]?.modelId} className="size-4 shrink-0" />
              <span className="min-w-0 truncate">{entryDisplayName(entry)}</span>
            </button>
          );
        })}
        {showApiKeyTab && (
          <button
            key={APIKEY_TAB_ID}
            type="button"
            data-testid="model-picker-apikey-tab"
            aria-pressed={!isSearching && activeEntryId === APIKEY_TAB_ID}
            title="按量 API Key 独立入口（与订阅号池隔离）"
            onClick={() => { setQuery(""); setActiveEntryId(APIKEY_TAB_ID); setHighlightedKey(apiKeyFamilies[0]?.key ?? null); }}
            className={cn(
              "flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition-colors",
              !isSearching && activeEntryId === APIKEY_TAB_ID
                ? "bg-card font-semibold text-foreground ring-1 ring-border"
                : "text-muted-foreground hover:bg-accent hover:text-foreground",
            )}
          >
            <KeyRound className="size-4 shrink-0" aria-hidden />
            <span className="min-w-0 truncate">API Key</span>
          </button>
        )}
        {showPureLaborTab && (
          <button
            key={PURE_LABOR_TAB_ID}
            type="button"
            data-testid="model-picker-pure-labor-tab"
            disabled={disabled || sensitivity.sensitive}
            aria-disabled={disabled || sensitivity.sensitive ? "true" : "false"}
            aria-pressed={!isSearching && !sensitivity.sensitive && activeEntryId === PURE_LABOR_TAB_ID}
            data-sensitive-disabled={sensitivity.sensitive ? "true" : undefined}
            title={
              sensitivity.sensitive
                ? (sensitivity.reason?.trim() || "敏感项目已禁用纯苦力入口（外部高危公益站不可用）")
                : "纯苦力独立入口（外部高危公益站/中转站与自动轮换池，敏感项目自动禁用）"
            }
            onClick={() => {
              if (disabled || sensitivity.sensitive) return;
              setQuery("");
              setActiveEntryId(PURE_LABOR_TAB_ID);
              setHighlightedKey(pureLaborFamilies[0]?.key ?? null);
            }}
            className={cn(
              "flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition-colors",
              sensitivity.sensitive
                ? "cursor-not-allowed text-muted-foreground line-through opacity-60"
                : !isSearching && activeEntryId === PURE_LABOR_TAB_ID
                  ? "bg-warn/15 font-semibold text-warn ring-1 ring-warn/35"
                  : "text-warn/85 hover:bg-warn/10 hover:text-warn",
            )}
          >
            {sensitivity.sensitive ? (
              <Ban className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            ) : (
              <ShieldAlert className="size-4 shrink-0 text-warn" aria-hidden />
            )}
            <span className={cn("min-w-0 truncate", sensitivity.sensitive && "line-through")}>纯苦力</span>
          </button>
        )}
        {!selectableEntries.length && <div className="p-2 text-[11px] text-muted-foreground">暂无可用入口</div>}
      </div>

      <div className="flex min-h-0 min-w-0 flex-col bg-card">
        <div className="shrink-0 border-b border-border p-1.5">
          <SearchInput
            size="xs"
            aria-label="搜索模型名称"
            value={query}
            onChange={(val) => { setQuery(val); setHighlightedKey(null); }}
            placeholder="搜索模型名称…"
            className="border-0 bg-transparent shadow-none"
          />
        </div>
        <div id={listId} role="listbox" aria-label="可选模型" onPointerLeave={onListPointerLeave} onScroll={cancelCorridor} className="min-h-0 flex-1 space-y-0.5 overflow-y-auto p-1.5">
          {[...groupedVisible].map(([group, list]) => (
            <Fragment key={group || "__ungrouped"}>
              {group && <div className="px-2 pb-1 pt-1.5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground/80 first:pt-0.5">{group}</div>}
              {list.map((family) => {
                const pureLaborBlocked = isFamilyBlocked(family);
                const isHighlighted = highlightedFamily?.key === family.key;
                const ctxBadge = typeof family.contextWindow === "number" && family.contextWindow > 0
                  ? formatCompactTokens(family.contextWindow, { decimals: 1, trimTrailingZero: true })
                  : null;
                return (
                  <button
                    key={family.key} type="button" role="option" aria-selected={isHighlighted}
                    disabled={disabled || pureLaborBlocked}
                    aria-disabled={pureLaborBlocked ? "true" : disabled ? "true" : "false"}
                    data-sensitive-disabled={pureLaborBlocked ? "true" : undefined}
                    data-family-key={family.key} data-highlighted={isHighlighted ? "true" : undefined}
                    onPointerEnter={(e) => handleRowPointer(family.key, highlightedFamily?.key, showEffortVariants, e, setHighlightedKey)}
                    onPointerMove={(e) => handleRowPointer(family.key, highlightedFamily?.key, showEffortVariants, e, setHighlightedKey)}
                    onClick={() => pickFamilyDefault(family)}
                    className={cn("flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition-colors", pureLaborBlocked && "cursor-not-allowed text-muted-foreground line-through opacity-60", isHighlighted && !pureLaborBlocked ? "bg-accent text-foreground" : "text-foreground/90 hover:bg-accent/60")}
                  >
                    <ModelVendorIcon group={family.group} modelId={family.variants[0]?.modelId} name={family.baseName} fallbackEntryId={family.entryId} className="size-3.5 shrink-0" />
                    <span title={family.baseName} className="min-w-0 flex-1 truncate font-medium">{family.baseName}</span>
                    {ctxBadge && <span className="shrink-0 rounded bg-secondary px-1 py-px text-[10px] text-muted-foreground">{ctxBadge}</span>}
                    {family.hasDefault && <span className="shrink-0 rounded bg-secondary px-1 py-px text-[10px] text-muted-foreground">默认</span>}
                  </button>
                );
              })}
            </Fragment>
          ))}
          {!flatVisible.length && (
            <div className="flex h-full flex-col items-center justify-center gap-2 px-3 py-6 text-center text-xs text-muted-foreground">
              <span>{!isVirtualTab && activeEntry && !activeEntry.models.length && !isSearching ? `${entryDisplayName(activeEntry)} 使用默认模型` : "没有匹配模型"}</span>
              {!isVirtualTab && activeEntry && !activeEntry.models.length && !isSearching && (
                <button
                  type="button" disabled={disabled}
                  onClick={() => onPickMember({ entryId: activeEntry.id, modelId: activeEntry.defaultModelId ?? "", displayName: entryDisplayName(activeEntry) })}
                  className="inline-flex items-center gap-1 rounded-md border border-border bg-secondary px-2.5 py-1 text-[11px] text-foreground hover:bg-accent"
                >
                  <Plus size={12} />加入 {entryDisplayName(activeEntry)}
                </button>
              )}
            </div>
          )}
        </div>
      </div>

      <div ref={effortColRef} aria-label="思考程度" data-testid="model-picker-effort-column" onPointerEnter={onEffortPointerEnter} className="flex min-h-0 flex-col border-l border-border bg-sidebar p-2">
        <div className="mb-1 px-1 text-[10.5px] font-semibold text-muted-foreground">思考程度</div>
        {highlightedFamily ? (
          <>
            <div title={highlightedFamily.baseName} className="mb-1.5 truncate px-1 text-[11px] font-medium text-foreground">{highlightedFamily.baseName}</div>
            {showEffortVariants ? (
              <div className="min-h-0 flex-1 space-y-1 overflow-y-auto">
                {highlightedFamily.variants.map((variant) => {
                  const blocked = isVariantBlocked(highlightedFamily, variant.modelId);
                  return (
                    <button
                      key={variant.modelId + "::" + (variant.effort?.id ?? "std")} type="button" disabled={disabled || blocked}
                      aria-disabled={blocked ? "true" : disabled ? "true" : "false"}
                      data-sensitive-disabled={blocked ? "true" : undefined}
                      onClick={() => { if (blocked) return; onPickMember({ entryId: highlightedFamily.entryId, modelId: variant.modelId, effort: variant.effort?.id, displayName: highlightedFamily.baseName }); }}
                      className={cn("flex w-full items-center justify-between rounded-lg border border-transparent px-2 py-1.5 text-left text-xs text-foreground/90 transition-colors hover:border-ring hover:bg-card", blocked && "cursor-not-allowed text-muted-foreground line-through opacity-60")}
                    >
                      <span className="truncate">{variant.effort?.label ?? "标准"}</span>
                      <span className="shrink-0 text-[10.5px] text-muted-foreground">+ 加入</span>
                    </button>
                  );
                })}
              </div>
            ) : (
              <div className="space-y-2 px-1">
                <div className="rounded-lg bg-accent/55 px-2 py-1.5 text-[11px] text-foreground/90">
                  {highlightedFamily.variants[0]?.effort?.label ? `${highlightedFamily.variants[0].effort.label}（固定）` : "标准思考"}
                </div>
                <button
                  type="button"
                  disabled={disabled || highlightedBlocked}
                  aria-disabled={highlightedBlocked ? "true" : disabled ? "true" : "false"}
                  data-sensitive-disabled={highlightedBlocked ? "true" : undefined}
                  onClick={() => pickFamilyDefault(highlightedFamily)}
                  className={cn(
                    "flex w-full items-center justify-center gap-1 rounded-lg border border-border bg-card px-2 py-1.5 text-[11px] font-medium transition-colors",
                    highlightedBlocked
                      ? "cursor-not-allowed text-muted-foreground line-through opacity-60"
                      : "text-foreground hover:bg-accent",
                  )}
                >
                  <Plus size={12} />加入该模型
                </button>
              </div>
            )}
          </>
        ) : (
          <div className="px-1 text-[11px] text-muted-foreground">选择模型</div>
        )}
      </div>
    </div>
  );
}
