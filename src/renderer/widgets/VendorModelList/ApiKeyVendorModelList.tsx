import { useMemo, useState } from "react";
import { ChevronDown, ChevronRight, Plus, Search, Sparkles, X } from "lucide-react";
import {
  formatApiKeyModelId,
  isApiKeyModelEnabled,
  type ApiKeyProviderModel,
  type ApiKeyProviderPublic,
} from "../../../shared/contracts/apiKeyProviders";
import {
  evaluateCandidateBillingPolicy, type BillingPolicy,
  type CandidateBillingMode,
} from "../../../shared/contracts/paidBillingPolicy";
import { isBooleanRecord, pruneRecordKeys, usePersistedState } from "../../store/persistedState";
import { groupApiKeyProviderModelsByVendor } from "../../store/apiKeyModelGrouping";
import { ModelVendorIcon } from "../BrandIcons";
import { lookupModelRoleTag } from "../../../shared/modelRoleTags";
import { Btn, Seg, Switch, Tag, cn } from "../../ui";

export type ApiKeyModelFilter = "all" | "enabled" | "free";
const isApiKeyModelFilter = (v: unknown): v is ApiKeyModelFilter => v === "all" || v === "enabled" || v === "free";

function formatContextWindow(tokens: number | null | undefined): string | null {
  if (!tokens || tokens <= 0) return null;
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(tokens % 1_000_000 === 0 ? 0 : 1)}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`;
  return String(tokens);
}

export function ApiKeyVendorModelList({
  provider,
  billingPolicy,
  providerId,
  providerDisplayName,
  providerBaseUrl,
  models,
  busy = false,
  onToggleModel,
  onBulkToggleModels,
  onAddManualModel,
  onRemoveModel,
  showManualAdd = true,
}: {
  billingPolicy?: BillingPolicy;
  provider?: Pick<
    ApiKeyProviderPublic,
    "providerId" | "displayName" | "baseUrl" | "group" | "allowPaid" | "models" | "hasApiKey" | "defaultHeaders" | "skipReason"
  >;
  providerId: string;
  providerDisplayName: string;
  providerBaseUrl?: string;
  models: ApiKeyProviderModel[];
  busy?: boolean;
  onToggleModel: (modelId: string, enabled: boolean) => void;
  onBulkToggleModels: (modelIds: string[], enabled: boolean) => void;
  onAddManualModel?: (modelId: string) => void;
  onRemoveModel?: (modelId: string) => void;
  showManualAdd?: boolean;
}) {
  const [query, setQuery] = usePersistedState<string>(`syn-ui:apikey-model-query:${providerId}`, "");
  const [filter, setFilter] = usePersistedState<ApiKeyModelFilter>(
    `syn-ui:apikey-model-filter:${providerId}`,
    "all",
    isApiKeyModelFilter,
  );
  const [collapsedVendors, setCollapsedVendors] = usePersistedState<Record<string, boolean>>(
    `syn-ui:apikey-collapsed-vendors:${providerId}`,
    {},
    isBooleanRecord,
  );
  const [manualId, setManualId] = useState("");

  const policyProvider = useMemo(
    () =>
      provider ?? {
        providerId,
        displayName: providerDisplayName,
        baseUrl:
          providerBaseUrl ??
          (providerId.trim().toLowerCase() === "openrouter" ? "https://openrouter.ai/api/v1" : ""),
        models,
        hasApiKey: true,
      },
    [provider, providerId, providerDisplayName, providerBaseUrl, models],
  );

  const billingModeById = useMemo(() => {
    const map = new Map<string, CandidateBillingMode>();
    for (const m of models) {
      map.set(
        m.id,
        evaluateCandidateBillingPolicy({
          provider: policyProvider,
          upstreamModelId: m.id,
          model: m,
          isAutoRouted: true,
        }, { billingPolicy }).billingMode,
      );
    }
    return map;
  }, [models, policyProvider, billingPolicy]);

  const enabledTotal = useMemo(() => models.filter((m) => isApiKeyModelEnabled(m)).length, [models]);
  const freeTotal = useMemo(() => models.filter((m) => billingModeById.get(m.id) === "free").length, [models, billingModeById]);

  const filteredModels = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return models.filter((m) => {
      if (filter === "enabled" && !isApiKeyModelEnabled(m)) return false;
      if (filter === "free" && billingModeById.get(m.id) !== "free") return false;
      if (!needle) return true;
      const hay = `${m.id} ${m.displayName ?? ""} ${m.vendor ?? ""}`.toLowerCase();
      return hay.includes(needle);
    });
  }, [models, query, filter, billingModeById]);

  const vendorGroups = useMemo(
    () => groupApiKeyProviderModelsByVendor(filteredModels, providerDisplayName),
    [filteredModels, providerDisplayName],
  );

  function submitManual() {
    const clean = manualId.trim();
    if (!clean || !onAddManualModel) return;
    onAddManualModel(clean);
    setManualId("");
  }

  return (
    <div className="space-y-2.5" data-testid={`apikey-vendor-model-list-${providerId}`}>
      <div className="flex flex-wrap items-center gap-2">
        <div
          className="flex h-7 min-w-[200px] flex-1 items-center gap-1.5 rounded-md border bg-background px-2.5 text-xs transition-colors hover:border-muted-foreground/50 focus-within:border-ring"
        >
          <Search
            size={13}
            aria-hidden
            className="shrink-0 text-muted-foreground"
          />
          <input
            type="text"
            aria-label={`搜索 ${providerDisplayName} 模型`}
            data-testid={`apikey-model-search-${providerId}`}
            placeholder="搜索模型名称、ID 或上游厂商…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            className="min-w-0 flex-1 bg-transparent text-xs text-foreground placeholder:text-muted-foreground focus:outline-none"
          />
          {query && (
            <button
              type="button"
              aria-label="清空模型搜索"
              onClick={() => setQuery("")}
              className="shrink-0 text-muted-foreground hover:text-foreground"
            >
              <X size={12} />
            </button>
          )}
        </div>

        <Seg
          value={filter}
          onChange={setFilter}
          options={[
            { v: "all", l: `全部 (${models.length})` },
            { v: "enabled", l: `已启用 (${enabledTotal})` },
            { v: "free", l: `限免推荐 (${freeTotal})` },
          ]}
        />
      </div>

      {models.length === 0 ? (
        <div className="rounded-lg border border-dashed bg-sidebar/40 px-3 py-3 text-center text-[11px] text-muted-foreground">
          暂未同步模型列表。保存 API Key 后会自动拉取，或点击「拉取模型列表」立即同步。
        </div>
      ) : vendorGroups.length === 0 ? (
        <div className="rounded-lg hairline bg-sidebar/40 px-3 py-3 text-center text-[11px] text-muted-foreground">
          没有匹配「{query.trim() || (filter === "free" ? "限免推荐" : "已启用")}」的模型
        </div>
      ) : (
        <div className="space-y-2">
          {vendorGroups.map(({ vendor, models: groupModels }) => {
            const isCollapsed = Boolean(collapsedVendors[vendor]);
            const groupEnabled = groupModels.filter((m) => isApiKeyModelEnabled(m)).length;
            const groupIds = groupModels.map((m) => m.id);
            const allEnabled = groupEnabled === groupModels.length;
            const noneEnabled = groupEnabled === 0;
            return (
              <section
                key={vendor}
                data-testid={`apikey-vendor-group-${providerId}-${vendor}`}
                className="overflow-hidden rounded-lg hairline bg-sidebar/45"
              >
                <div className="flex flex-wrap items-center gap-2 bg-card/75 px-2.5 py-1.5">
                  <button
                    type="button"
                    aria-expanded={!isCollapsed}
                    onClick={() =>
                      setCollapsedVendors((prev) => pruneRecordKeys({ ...prev, [vendor]: !isCollapsed }))
                    }
                    className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-xs font-medium text-foreground hover:text-primary"
                  >
                    {isCollapsed ? (
                      <ChevronRight size={13} className="shrink-0 text-muted-foreground" />
                    ) : (
                      <ChevronDown size={13} className="shrink-0 text-muted-foreground" />
                    )}
                    <ModelVendorIcon group={vendor} name={vendor} className="size-3.5 shrink-0" />
                    <span className="truncate">{vendor}</span>
                    <span className="num text-[11px] font-normal text-muted-foreground">
                      {groupEnabled}/{groupModels.length}
                    </span>
                  </button>
                  <div className="flex shrink-0 items-center gap-1">
                    <Btn
                      size="xs"
                      variant="ghost"
                      disabled={busy || allEnabled}
                      data-testid={`apikey-vendor-enable-all-${providerId}-${vendor}`}
                      onClick={() => onBulkToggleModels(groupIds, true)}
                    >
                      全选
                    </Btn>
                    <Btn
                      size="xs"
                      variant="ghost"
                      disabled={busy || noneEnabled}
                      data-testid={`apikey-vendor-disable-all-${providerId}-${vendor}`}
                      onClick={() => onBulkToggleModels(groupIds, false)}
                    >
                      全停
                    </Btn>
                  </div>
                </div>

                {!isCollapsed && (
                  <div className="divide-y divide-border/60 border-t bg-card/40">
                    {groupModels.map((m) => {
                      const enabled = isApiKeyModelEnabled(m);
                      const billingMode = billingModeById.get(m.id) ?? "unknown";
                      const ctx = formatContextWindow(m.contextWindow);
                      const fullRouteId = formatApiKeyModelId(providerId, m.id);
                      const roleTag = lookupModelRoleTag(m.id);
                      return (
                        <div
                          key={m.id}
                          title={fullRouteId}
                          data-testid={`apikey-model-row-${providerId}-${m.id}`}
                          className={cn(
                            "flex items-center justify-between gap-2 px-2.5 py-1.5 text-xs transition-colors hover:bg-secondary/45",
                            !enabled && "opacity-65",
                          )}
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="truncate font-medium text-foreground">
                                {m.displayName || m.id}
                              </span>
                              {billingMode === "free" && (
                                <Tag className="border-ok/40 bg-ok/10 px-1.5 py-0 text-[10px] text-ok">
                                  <Sparkles size={9} aria-hidden className="mr-0.5 inline" />
                                  免费
                                </Tag>
                              )}
                              {billingMode === "metered" && (
                                <Tag className="border-amber-500/40 bg-amber-500/10 px-1.5 py-0 text-[10px] text-amber-600 dark:text-amber-400">
                                  按量
                                </Tag>
                              )}
                              {billingMode === "unknown" && (
                                <Tag className="px-1.5 py-0 text-[10px] text-muted-foreground">
                                  未知
                                </Tag>
                              )}
                              {ctx && (
                                <Tag className="num px-1.5 py-0 text-[10px] text-muted-foreground">
                                  {ctx}
                                </Tag>
                              )}
                            </div>
                            {roleTag && (
                              <div title={roleTag.shortTag} className="max-w-full truncate text-[10px] text-muted-foreground">
                                {roleTag.shortTag}
                              </div>
                            )}
                            {m.displayName && m.displayName !== m.id && (
                              <div className="truncate font-mono text-[10.5px] text-muted-foreground">
                                {m.id}
                              </div>
                            )}
                          </div>

                          <div className="flex shrink-0 items-center gap-1.5">
                            <Switch
                              size="md"
                              checked={enabled}
                              onCheckedChange={(next) => onToggleModel(m.id, next)}
                              label={`${enabled ? "停用" : "启用"}模型 ${m.displayName || m.id}`}
                              data-testid={`apikey-model-toggle-${providerId}-${m.id}`}
                              disabled={busy}
                            />
                            {onRemoveModel && (
                              <button
                                type="button"
                                aria-label={`移除模型 ${m.id}`}
                                data-testid={`apikey-remove-model-${providerId}-${m.id}`}
                                disabled={busy}
                                onClick={() => onRemoveModel(m.id)}
                                className="inline-flex size-5 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive"
                              >
                                <X size={11} />
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      )}

      {showManualAdd && onAddManualModel && (
        <details
          data-testid={`apikey-manual-details-${providerId}`}
          className="group rounded-lg border border-dashed bg-sidebar/35 px-2.5 py-2 text-[11px]"
        >
          <summary className="flex cursor-pointer list-none items-center gap-1.5 font-medium text-muted-foreground hover:text-foreground">
            <ChevronRight
              size={12}
              className="shrink-0 transition-transform group-open:rotate-90"
            />
            <span>高级：手动补充模型 ID（保存 Key 后已自动拉取，常规无需填写）</span>
          </summary>
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <input
              data-testid={`apikey-add-model-input-${providerId}`}
              className="field h-7 min-w-[180px] flex-1 text-[11px]"
              placeholder="手动补充模型 ID（如 openrouter/auto 或 deepseek-reasoner）"
              value={manualId}
              onChange={(e) => setManualId(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  submitManual();
                }
              }}
            />
            <Btn
              size="xs"
              variant="outline"
              data-testid={`apikey-add-model-btn-${providerId}`}
              disabled={busy || !manualId.trim()}
              onClick={submitManual}
            >
              <Plus size={11} aria-hidden />
              添加模型
            </Btn>
          </div>
        </details>
      )}
    </div>
  );
}
