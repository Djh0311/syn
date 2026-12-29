import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode, type SetStateAction } from "react";
import {
  Ellipsis,
  FlaskConical,
  KeyRound,
  Layers,
  Pencil,
  PlugZap,
  Plus,
  RefreshCw,
  ShieldAlert,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import {
  API_KEY_PROVIDER_PRESETS,
  APIKEY_URGENCY_TIER_LABELS,
  isApiKeyModelEnabled,
  normalizeApiKeyProviderId,
  type ApiKeyGroupPolicy,
  type ApiKeyProviderFetchModelsResult,
  type ApiKeyProviderGroup,
  type ApiKeyProviderListResponse,
  type ApiKeyProviderModel,
  type ApiKeyProviderPublic,
  type ApiKeyProviderTestResult,
  type ApiKeyProviderUpsertInput,
} from "../../../shared/contracts/apiKeyProviders";
import {
  PermissionsDomainSchema, RolesAndPreferencesDomainSchema, resolveBillingPolicyHotConfig, resolvePureLaborDefaultsHotConfig,
} from "../../../shared/contracts/unifiedConfig";
import * as api from "../../store/workbenchStore";
import { saveApiKeyProvider, saveProviderSettings } from "../../store/apiKeyProviderClient";
import { AccountGridCard } from "../AccountCard/AccountGridCard";
import { AccountPoolShell } from "../AccountCard/AccountPoolShell";
import {
  ApiKeyProviderForm,
  buildApiKeysUpsertPayload,
  emptyApiKeyProviderForm,
  headersToText,
  parseHeadersText,
  providerToFormKeyRows,
  type ApiKeyProviderFormState,
} from "./ApiKeyProviderForm";
import { ApiKeyProviderVerifyBox } from "./ApiKeyProviderVerifyBox";
import { ApiKeyVendorModelList } from "./ApiKeyVendorModelList";
import { PureLaborModelOrderBar } from "./PureLaborModelOrderBar";
import { AnchoredPopover, Btn, Modal, Switch, Tag } from "../../ui";

export function normalizeProviderFormOrigin(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    const protocol = url.protocol.toLowerCase();
    const hostname = url.hostname.toLowerCase().replace(/\.+$/, "");
    if (!hostname) return null;
    const isDefaultPort =
      (protocol === "https:" && (url.port === "" || url.port === "443")) ||
      (protocol === "http:" && (url.port === "" || url.port === "80"));
    return `${protocol}//${hostname}${isDefaultPort ? "" : `:${url.port}`}`;
  } catch (err) {
    if (err instanceof TypeError) return null;
    return null;
  }
}

export function applyOriginChangeHeaderGuard(
  prev: ApiKeyProviderFormState,
  next: ApiKeyProviderFormState,
  originalOrigin: string | null,
  alreadyCleared: boolean,
): { form: ApiKeyProviderFormState; clearedHeaders: boolean } {
  if (alreadyCleared || !next.editingId || !originalOrigin) {
    return { form: next, clearedHeaders: false };
  }
  const nextOrigin = normalizeProviderFormOrigin(next.baseUrl);
  if (!nextOrigin || nextOrigin === originalOrigin) {
    return { form: next, clearedHeaders: false };
  }
  if (!next.headersText.trim() || next.headersText !== prev.headersText) {
    return { form: next, clearedHeaders: false };
  }
  return {
    form: { ...next, headersText: "" },
    clearedHeaders: true,
  };
}

function summarizeEnabledModels(provider: ApiKeyProviderPublic): { label: string; title: string } {
  const enabled = provider.models.filter((m) => isApiKeyModelEnabled(m));
  if (provider.models.length === 0) {
    return { label: "未拉取模型", title: "点击管理或拉取模型列表" };
  }
  if (enabled.length === 0) {
    return { label: `0/${provider.models.length} 启用`, title: "所有模型均已停用" };
  }
  const preview = enabled
    .slice(0, 2)
    .map((m) => m.displayName?.trim() || m.id)
    .join("、");
  const suffix = enabled.length > 2 ? ` 等 ${enabled.length}/${provider.models.length}` : ` (${enabled.length}/${provider.models.length})`;
  return {
    label: `${preview}${suffix}`,
    title: enabled.map((m) => m.displayName?.trim() || m.id).join("、"),
  };
}

export function ApiKeyProvidersSection({
  nodeId,
  groupFilter,
  nodeSwitcher,
  onProvidersChange,
}: {
  nodeId: string;
  groupFilter?: ApiKeyProviderGroup;
  nodeSwitcher?: ReactNode;
  onProvidersChange?: (providers: ApiKeyProviderPublic[] | null) => void;
}) {
  return (
    <ProviderPanel
      key={`${nodeId}:${groupFilter ?? "all"}`}
      nodeId={nodeId}
      groupFilter={groupFilter}
      nodeSwitcher={nodeSwitcher}
      onProvidersChange={onProvidersChange}
    />
  );
}

function ProviderPanel({
  nodeId,
  groupFilter,
  nodeSwitcher,
  onProvidersChange,
}: {
  nodeId: string;
  groupFilter?: ApiKeyProviderGroup;
  nodeSwitcher?: ReactNode;
  onProvidersChange?: (providers: ApiKeyProviderPublic[] | null) => void;
}) {
  const settings = api.useWorkbench(state => state.nodes[nodeId]?.snapshot?.settings);
  const [billingPolicy, setBillingPolicy] = useState(() => resolveBillingPolicyHotConfig());
  const [pureLaborDefaults, setPureLaborDefaults] = useState(() => resolvePureLaborDefaultsHotConfig());
  const loadRequest = useRef(0);
  const [providers, setProviders] = useState<ApiKeyProviderPublic[]>([]);
  const [groupPolicies, setGroupPolicies] = useState<Record<string, ApiKeyGroupPolicy>>({});
  const providersRef = useRef<ApiKeyProviderPublic[]>([]);
  const onProvidersChangeRef = useRef(onProvidersChange);
  onProvidersChangeRef.current = onProvidersChange;
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [form, setForm] = useState<ApiKeyProviderFormState>(() =>
    emptyApiKeyProviderForm(groupFilter ?? "standard"),
  );
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [testResultByProvider, setTestResultByProvider] = useState<Record<string, ApiKeyProviderTestResult>>({});
  const [modelsModalProviderId, setModelsModalProviderId] = useState<string | null>(null);
  const [verifyModalProviderId, setVerifyModalProviderId] = useState<string | null>(null);
  const [moreMenu, setMoreMenu] = useState<{ provider: ApiKeyProviderPublic; anchor: HTMLElement } | null>(null);
  const [originHeaderNotice, setOriginHeaderNotice] = useState<string | null>(null);
  const editingOriginRef = useRef<{
    providerId: string;
    origin: string | null;
    initialHeadersText: string;
    clearedForOriginChange: boolean;
  } | null>(null);

  const mounted = useRef(true);
  const updateProviders = useCallback(
    (updater: (prev: ApiKeyProviderPublic[]) => ApiKeyProviderPublic[], notify = false) => {
      const next = updater(providersRef.current);
      providersRef.current = next;
      setProviders(next);
      if (notify) onProvidersChangeRef.current?.(next);
    },
    [],
  );

  const loadProviders = useCallback(
    async (notifyParent = false) => {
      setLoading(true);
      setLoadError(null);
      const request = ++loadRequest.current;
      void Promise.resolve().then(() =>
        api.governanceClient(nodeId).getUnifiedConfig({ includeRevisions: false, includeGlobalRules: false }),
      ).catch(() => undefined).then(view => {
        if (!mounted.current || request !== loadRequest.current || !view?.domains) return;
        const domains = view.domains as Record<string, unknown>;
        const parsedPermissions = PermissionsDomainSchema.safeParse(domains.permissions);
        if (parsedPermissions.success) {
          setBillingPolicy(resolveBillingPolicyHotConfig(parsedPermissions.data));
        }
        const parsedRoles = RolesAndPreferencesDomainSchema.safeParse(domains["roles-and-preferences"]);
        if (parsedRoles.success) {
          setPureLaborDefaults(resolvePureLaborDefaultsHotConfig(parsedRoles.data));
        }
      });
      try {
        const res = await api.invokeCapability(nodeId, "gateway_apikey_providers_list", {});
        if (!mounted.current || request !== loadRequest.current) return;
        const rawRes = res as { unavailable?: boolean; result?: unknown } | undefined;
        const data = rawRes?.result as
          | (ApiKeyProviderListResponse & { unavailable?: boolean; error?: string })
          | undefined;
        if (
          rawRes?.unavailable === true ||
          data?.unavailable === true ||
          Boolean(data?.error) ||
          !Array.isArray(data?.providers)
        ) {
          const errMsg =
            typeof data?.error === "string" && data.error.trim()
              ? data.error.trim()
              : "账号网关离线或未响应，暂时无法读取渠道列表";
          setLoadError(errMsg);
          onProvidersChangeRef.current?.(null);
          return;
        }
        setGroupPolicies(data.groupPolicies ?? {});
        updateProviders(() => data.providers, notifyParent);
      } catch (err) {
        if (!mounted.current || request !== loadRequest.current) return;
        setLoadError(api.errorLabel(err));
        onProvidersChangeRef.current?.(null);
      } finally {
        if (mounted.current && request === loadRequest.current) setLoading(false);
      }
    },
    [nodeId, updateProviders],
  );

  useEffect(() => {
    mounted.current = true;
    void loadProviders(false);
    return () => {
      mounted.current = false;
    };
  }, [loadProviders, settings]);

  const visibleProviders = groupFilter
    ? providers.filter((p) => (p.group ?? "standard") === groupFilter)
    : providers;

  function openAddForm() {
    editingOriginRef.current = null;
    setOriginHeaderNotice(null);
    setForm(emptyApiKeyProviderForm(groupFilter ?? "standard"));
    setFormOpen(true);
  }

  function openEditForm(p: ApiKeyProviderPublic) {
    const initialHeadersText = headersToText(p.defaultHeaders);
    editingOriginRef.current = {
      providerId: p.providerId,
      origin: normalizeProviderFormOrigin(p.baseUrl),
      initialHeadersText,
      clearedForOriginChange: false,
    };
    setOriginHeaderNotice(null);
    setForm({
      editingId: p.providerId,
      presetId: "custom",
      providerId: p.providerId,
      displayName: p.displayName,
      baseUrl: p.baseUrl,
      apiKey: "",
      keyRows: providerToFormKeyRows(p),
      batchKeysText: "",
      clearApiKey: false,
      enabled: p.enabled,
      group: p.group ?? "standard",
      autoRotate: p.autoRotate ?? false,
      urgencyTier: p.urgencyTier ?? "long_term",
      requiresNonUsNode: p.requiresNonUsNode ?? false,
      headersText: initialHeadersText,
      expectedUpdatedAt: p.updatedAt,
    });
    setFormOpen(true);
  }

  const handleFormChange = useCallback((updater: SetStateAction<ApiKeyProviderFormState>) => {
    let shouldNotifyCleared = false;
    setForm((prev) => {
      const candidate = typeof updater === "function" ? updater(prev) : updater;
      const meta = editingOriginRef.current;
      if (!meta || meta.providerId !== candidate.editingId) return candidate;
      const guarded = applyOriginChangeHeaderGuard(prev, candidate, meta.origin, meta.clearedForOriginChange);
      if (guarded.clearedHeaders) {
        meta.clearedForOriginChange = true;
        shouldNotifyCleared = true;
      }
      return guarded.form;
    });
    if (shouldNotifyCleared) {
      const msg = "检测到渠道域名已变更，已自动清空旧站自定义请求头，请按需为新站点重新填写";
      setOriginHeaderNotice(msg);
      toast.info(msg);
    }
  }, []);

  function applyPreset(presetId: string) {
    const preset = API_KEY_PROVIDER_PRESETS.find((x) => x.id === presetId);
    if (!preset) return;
    setForm((prev) => ({
      ...prev,
      presetId,
      providerId: prev.editingId ?? preset.providerId,
      displayName: preset.displayName || (prev.editingId ? prev.displayName : ""),
      baseUrl: preset.baseUrl || (prev.editingId ? prev.baseUrl : ""),
      headersText: preset.defaultHeaders ? headersToText(preset.defaultHeaders) : "",
    }));
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    const displayName = form.displayName.trim();
    const baseUrl = form.baseUrl.trim();
    if (!displayName || !baseUrl) {
      toast.error("请填写渠道名称与 Base URL");
      return;
    }
    const targetId =
      form.editingId ?? (form.providerId.trim() ? normalizeApiKeyProviderId(form.providerId) : undefined);
    if (!form.editingId && targetId && providers.some((p) => p.providerId === targetId)) {
      toast.error("该渠道 ID 已存在，请换一个 ID 或编辑已有渠道");
      return;
    }
    const keyPayload = buildApiKeysUpsertPayload(form);
    const hasNewSecret =
      Boolean(keyPayload.apiKey) || Boolean(keyPayload.apiKeys?.some((k) => Boolean(k.apiKey?.trim())));
    const shouldAutoFetch = !form.editingId || hasNewSecret;
    const originMeta = editingOriginRef.current;
    const submitOriginChanged = Boolean(
      form.editingId &&
        originMeta &&
        originMeta.providerId === form.editingId &&
        originMeta.origin &&
        normalizeProviderFormOrigin(baseUrl) !== originMeta.origin,
    );
    const effectiveHeadersText =
      submitOriginChanged &&
      originMeta &&
      originMeta.initialHeadersText.trim().length > 0 &&
      form.headersText.trim() === originMeta.initialHeadersText.trim()
        ? ""
        : form.headersText;
    const input: ApiKeyProviderUpsertInput = {
      ...(targetId ? { providerId: targetId } : {}),
      displayName,
      baseUrl,
      ...keyPayload,
      ...(form.clearApiKey ? { clearApiKey: true } : {}),
      enabled: form.enabled,
      group: form.group,
      autoRotate: form.autoRotate,
      urgencyTier: form.urgencyTier,
      requiresNonUsNode: form.requiresNonUsNode,
      defaultHeaders: parseHeadersText(effectiveHeadersText),
      expectedUpdatedAt: form.expectedUpdatedAt,
    };
    setBusyKey("save");
    try {
      const saved = await saveApiKeyProvider(nodeId, input);
      if (!mounted.current) return;
      updateProviders(
        (prev) =>
          prev.some((p) => p.providerId === saved.providerId)
            ? prev.map((p) => (p.providerId === saved.providerId ? saved : p))
            : [...prev, saved],
        true,
      );
      setFormOpen(false);

      if (shouldAutoFetch) {
        setBusyKey(`fetch:${saved.providerId}`);
        try {
          const fetchRes = await api.invokeCapability(nodeId, "gateway_apikey_provider_fetch_models", {
            providerId: saved.providerId,
          });
          if (!mounted.current) return;
          const fetched = fetchRes.result as ApiKeyProviderFetchModelsResult | undefined;
          if (fetched?.provider) {
            updateProviders(
              (prev) =>
                prev.map((row) => (row.providerId === fetched.provider.providerId ? fetched.provider : row)),
              true,
            );
            toast.success(
              `${form.editingId ? "已更新" : "已添加"}渠道 ${displayName}，自动同步 ${fetched.fetchedCount} 个模型`,
            );
          } else {
            toast.success(form.editingId ? `已更新渠道 ${displayName}` : `已添加渠道 ${displayName}`);
          }
        } catch {
          if (!mounted.current) return;
          toast.warning(
            `${form.editingId ? "已更新" : "已添加"}渠道 ${displayName}（自动拉取模型未成功，可稍后点「拉取模型列表」）`,
          );
        }
      } else {
        toast.success(form.editingId ? `已更新渠道 ${displayName}` : `已添加渠道 ${displayName}`);
      }
    } catch (err) {
      if (!mounted.current) return;
      toast.error(api.errorLabel(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function upsertModelsOrEnabled(
    p: ApiKeyProviderPublic,
    patch: { enabled?: boolean; models?: ApiKeyProviderModel[] },
    actionKey: string,
    okMessage: string,
  ) {
    setBusyKey(actionKey);
    try {
      const saved = await saveProviderSettings(nodeId, p, patch);
      if (!mounted.current) return;
      const returned = new Map(saved.models.map((m) => [m.id, m]));
      const requested = patch.models && new Set(patch.models.map((m) => m.id));
      if (
        (patch.enabled !== undefined && saved.enabled !== patch.enabled) ||
        patch.models?.some((m) => m.userToggled && returned.get(m.id)?.enabled !== m.enabled) ||
        (requested && p.models.some((m) => !requested.has(m.id) && returned.has(m.id)))
      ) {
        throw new api.WorkbenchInputError("渠道返回的模型设置与本次选择不一致，请核对后重试");
      }
      updateProviders((prev) => prev.map((row) => (row.providerId === saved.providerId ? saved : row)), true);
      toast.success(okMessage);
    } catch (err) {
      if (!mounted.current) return;
      toast.error(api.errorLabel(err));
      await loadProviders();
    } finally {
      setBusyKey(null);
    }
  }

  async function handleDelete(p: ApiKeyProviderPublic) {
    setBusyKey(`delete:${p.providerId}`);
    try {
      await api.invokeCapability(nodeId, "gateway_apikey_provider_delete", { providerId: p.providerId });
      if (!mounted.current) return;
      updateProviders((prev) => prev.filter((row) => row.providerId !== p.providerId), true);
      if (form.editingId === p.providerId) setFormOpen(false);
      if (modelsModalProviderId === p.providerId) setModelsModalProviderId(null);
      if (verifyModalProviderId === p.providerId) setVerifyModalProviderId(null);
      toast.success(`已删除渠道 ${p.displayName}`);
    } catch (err) {
      if (!mounted.current) return;
      toast.error(api.errorLabel(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleFetchModels(p: ApiKeyProviderPublic) {
    setBusyKey(`fetch:${p.providerId}`);
    try {
      const res = await api.invokeCapability(nodeId, "gateway_apikey_provider_fetch_models", {
        providerId: p.providerId,
      });
      if (!mounted.current) return;
      const result = res.result as ApiKeyProviderFetchModelsResult | undefined;
      if (result?.provider) {
        updateProviders(
          (prev) =>
            prev.map((row) => (row.providerId === result.provider.providerId ? result.provider : row)),
          true,
        );
        toast.success(`${p.displayName} 已同步 ${result.fetchedCount} 个模型`);
      } else {
        await loadProviders();
      }
    } catch (err) {
      if (!mounted.current) return;
      toast.error(api.errorLabel(err));
      await loadProviders();
    } finally {
      setBusyKey(null);
    }
  }

  async function handleTest(p: ApiKeyProviderPublic) {
    setBusyKey(`test:${p.providerId}`);
    try {
      const res = await api.invokeCapability(nodeId, "gateway_apikey_provider_test", {
        providerId: p.providerId,
      });
      if (!mounted.current) return;
      const result = res.result as ApiKeyProviderTestResult | undefined;
      if (result) {
        if (result.provider) {
          updateProviders(
            (prev) =>
              prev.map((row) => (row.providerId === result.provider!.providerId ? result.provider! : row)),
            true,
          );
        }
        setTestResultByProvider((prev) => ({ ...prev, [p.providerId]: result }));
        if (result.ok) toast.success(result.message);
        else toast.error(result.message);
      }
    } catch (err) {
      if (!mounted.current) return;
      toast.error(api.errorLabel(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleAddManualModel(p: ApiKeyProviderPublic, rawModelId: string) {
    const raw = rawModelId.trim();
    if (!raw) return;
    if (p.models.some((m) => m.id === raw)) {
      toast.info(`模型 ${raw} 已在列表中`);
      return;
    }
    const nextModels = [...p.models, { id: raw, enabled: true, userToggled: true }];
    await upsertModelsOrEnabled(p, { models: nextModels }, `add-model:${p.providerId}`, `已添加模型 ${raw}`);
  }

  async function handleRemoveManualModel(p: ApiKeyProviderPublic, modelId: string) {
    const nextModels = p.models.filter((m) => m.id !== modelId);
    await upsertModelsOrEnabled(
      p,
      { models: nextModels },
      `rm-model:${p.providerId}:${modelId}`,
      `已移除模型 ${modelId}`,
    );
  }

  async function handleToggleModel(p: ApiKeyProviderPublic, modelId: string, enabled: boolean) {
    const nextModels = p.models.map((m) => (m.id === modelId ? { ...m, enabled, userToggled: true } : m));
    await upsertModelsOrEnabled(
      p,
      { models: nextModels },
      `toggle-model:${p.providerId}:${modelId}`,
      enabled ? `已启用模型 ${modelId}` : `已停用模型 ${modelId}`,
    );
  }

  async function handleBulkToggleModels(p: ApiKeyProviderPublic, modelIds: string[], enabled: boolean) {
    const idSet = new Set(modelIds);
    const nextModels = p.models.map((m) => (idSet.has(m.id) ? { ...m, enabled, userToggled: true } : m));
    await upsertModelsOrEnabled(
      p,
      { models: nextModels },
      `bulk-models:${p.providerId}`,
      enabled ? `已开启 ${modelIds.length} 个模型` : `已停用 ${modelIds.length} 个模型`,
    );
  }

  const isPureLabor = groupFilter === "pure_labor";
  const totalKeyCount = visibleProviders.reduce((sum, p) => sum + (p.keyCount ?? (p.hasApiKey ? 1 : 0)), 0);
  const activeModelsProvider = modelsModalProviderId
    ? providers.find((p) => p.providerId === modelsModalProviderId) ?? null
    : null;
  const activeVerifyProvider = verifyModalProviderId
    ? providers.find((p) => p.providerId === verifyModalProviderId) ?? null
    : null;

  return (
    <>
      <AccountPoolShell
        testId="apikey-providers-section"
        icon={
          isPureLabor ? (
            <ShieldAlert size={16} className="text-warn" aria-hidden />
          ) : (
            <KeyRound size={16} className="text-primary" aria-hidden />
          )
        }
        title={isPureLabor ? "纯苦力池（外部高危公益渠道）" : "纯 API Key 通用网关渠道"}
        badges={isPureLabor ? <Tag className="text-warn">外部高危</Tag> : <Tag>自有渠道</Tag>}
        countText={`${visibleProviders.length} 渠道`}
        nodeSwitcher={nodeSwitcher}
        actions={
          <>
            <Btn
              size="xs"
              variant="solid"
              data-testid="apikey-add-toggle"
              onClick={() => (formOpen && !form.editingId ? setFormOpen(false) : openAddForm())}
            >
              <Plus size={12} aria-hidden />
              添加渠道
            </Btn>
            <Btn
              size="xs"
              variant="outline"
              loading={loading}
              disabled={busyKey !== null}
              onClick={() => void loadProviders(true)}
              title="刷新渠道列表"
            >
              <RefreshCw size={12} aria-hidden />
              刷新
            </Btn>
          </>
        }
        topBar={
          isPureLabor ? (
            <PureLaborModelOrderBar
              nodeId={nodeId}
              providers={visibleProviders}
              billingPolicy={billingPolicy}
              pureLaborDefaults={pureLaborDefaults}
              policy={groupPolicies.pure_labor}
              disabled={loading || busyKey !== null}
              onPolicyUpdated={(nextPolicy) =>
                setGroupPolicies((prev) => ({ ...prev, pure_labor: nextPolicy }))
              }
            />
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
              <span>
                单站支持多把密钥 · 可独立测试、拉取模型和验真 · 路由前缀{" "}
                <code className="text-foreground">lenny/apikey/&lt;providerId&gt;/&lt;model&gt;</code>
              </span>
              <span className="num shrink-0">{totalKeyCount} 把密钥</span>
            </div>
          )
        }
        notices={
          <>
            {loadError && (
              <div className="rounded-lg bg-warn/10 px-3 py-2 text-[11px] text-warn" data-testid="apikey-load-error">
                读取纯 API Key 渠道失败：{loadError}
              </div>
            )}
            {formOpen && (
              <div className="space-y-2">
                {originHeaderNotice && (
                  <div
                    className="rounded-lg border border-warn/40 bg-warn/10 px-3 py-1.5 text-[11px] text-warn"
                    data-testid="apikey-origin-headers-cleared-notice"
                  >
                    {originHeaderNotice}
                  </div>
                )}
                <ApiKeyProviderForm
                  form={form}
                  setForm={handleFormChange}
                  saving={busyKey === "save"}
                  onApplyPreset={applyPreset}
                  onSubmit={(e) => void handleSubmit(e)}
                  onCancel={() => {
                    setOriginHeaderNotice(null);
                    setFormOpen(false);
                  }}
                />
              </div>
            )}
          </>
        }
        emptyState={
          !visibleProviders.length && !loading && !loadError ? (
            <div className="rounded-lg border border-dashed px-3 py-4 text-center text-muted-foreground">
              {isPureLabor
                ? "暂未配置纯苦力渠道。点击右上角「添加渠道」，添加外部公益站或中转站并加入自动轮换池。"
                : groupFilter === "standard"
                  ? "暂未配置常规自有 API Key 渠道。点击右上角「添加渠道」，保存 Key 后将自动同步 OpenRouter / DeepSeek / 本地模型列表。"
                  : "暂未配置纯 API Key 渠道。点击右上角「添加渠道」，保存 Key 后将自动同步 OpenRouter / DeepSeek / 本地模型列表。"}
            </div>
          ) : undefined
        }
      >
        {visibleProviders.map((p, idx) => {
          const testRes = testResultByProvider[p.providerId];
          const totalKeys = p.keyCount ?? (p.hasApiKey ? 1 : 0);
          const activeKeys = p.activeKeyCount ?? totalKeys;
          const isCardPureLabor = p.group === "pure_labor";
          const hasIssue = Boolean(p.lastError || (testRes && !testRes.ok) || p.skipReason);
          const dotColor = !p.enabled
            ? "bg-muted-foreground/45"
            : hasIssue
              ? "bg-warn"
              : "bg-ok";
          const modelSummary = summarizeEnabledModels(p);
          const keySummary = !p.hasApiKey
            ? "未配置密钥"
            : totalKeys > 1
              ? `${activeKeys}/${totalKeys} 把 · ${p.keyHint ?? "多密钥"}`
              : `1 把 · ${p.keyHint ?? "已配置"}`;
          const protocolTag = p.skipReason === "responses_unsupported" ? "Chat Completions" : "Responses";
          const connectionText = testRes
            ? testRes.message
            : p.lastError
              ? p.lastError
              : p.skipReason === "responses_unsupported"
                ? "仅支持 Chat Completions"
                : p.enabled
                  ? "就绪"
                  : "已停用";
          const connectionTone = testRes
            ? testRes.ok
              ? "ok"
              : "danger"
            : p.lastError
              ? "warn"
              : p.enabled
                ? "default"
                : "muted";

          return (
            <AccountGridCard
              key={p.providerId}
              testId={`apikey-provider-card-${p.providerId}`}
              index={idx}
              icon={
                isCardPureLabor ? (
                  <ShieldAlert size={14} className="text-warn" aria-hidden />
                ) : (
                  <KeyRound size={14} className="text-primary" aria-hidden />
                )
              }
              dotColor={dotColor}
              title={p.displayName}
              titleTooltip={`${p.displayName} (${p.providerId}) · ${p.baseUrl}`}
              dimmed={!p.enabled}
              headerRight={
                <Switch
                  checked={p.enabled}
                  disabled={busyKey === `toggle:${p.providerId}`}
                  data-testid={`apikey-toggle-${p.providerId}`}
                  aria-label={`${p.displayName} ${p.enabled ? "已启用" : "已停用"}`}
                  onCheckedChange={(next) =>
                    void upsertModelsOrEnabled(
                      p,
                      { enabled: next },
                      `toggle:${p.providerId}`,
                      next ? `已启用 ${p.displayName}` : `已停用 ${p.displayName}`,
                    )
                  }
                />
              }
              tags={
                <>
                  <Tag className={isCardPureLabor ? "text-warn" : undefined}>{protocolTag}</Tag>
                  <span className={!p.enabled ? "text-muted-foreground" : hasIssue ? "text-warn" : "text-ok"}>
                    {!p.enabled ? "已停用" : hasIssue ? "连接异常" : "可用"}
                  </span>
                  {isCardPureLabor && (
                    <span
                      data-testid={`apikey-pure-labor-badge-${p.providerId}`}
                      className="rounded bg-warn/15 px-1.5 py-0.5 text-[10px] font-medium text-warn"
                    >
                      外部高危
                    </span>
                  )}
                  {p.urgencyTier && (
                    <Tag data-testid={`apikey-urgency-tag-${p.providerId}`}>
                      {APIKEY_URGENCY_TIER_LABELS[p.urgencyTier]}
                    </Tag>
                  )}
                  {p.requiresNonUsNode && (
                    <span className="rounded bg-warn/15 px-1.5 py-0.5 text-[10px] text-warn">需非美区</span>
                  )}
                </>
              }
              rows={[
                {
                  label: "API Key",
                  value: keySummary,
                  valueTitle: keySummary,
                  tone: p.hasApiKey ? "default" : "muted",
                },
                {
                  label: "启用模型",
                  value: (
                    <button
                      type="button"
                      data-testid={`apikey-models-manage-${p.providerId}`}
                      onClick={() => setModelsModalProviderId(p.providerId)}
                      className="truncate text-right text-foreground underline-offset-2 hover:text-primary hover:underline"
                    >
                      {modelSummary.label}
                    </button>
                  ),
                  valueTitle: modelSummary.title,
                },
                {
                  label: "连接状态",
                  value: connectionText,
                  valueTitle: connectionText,
                  tone: connectionTone,
                  testId: testRes ? `apikey-test-result-${p.providerId}` : undefined,
                },
              ]}
              note={
                <span className="block truncate" title={p.baseUrl}>
                  {totalKeys > 1 ? "多 Key 自动轮换" : "单 Key"} ·{" "}
                  {isCardPureLabor ? "仅限非敏感任务" : "自有渠道"} · {p.providerId}
                </span>
              }
              footerLeft={
                <Btn
                  size="xs"
                  variant="ghost"
                  data-testid={`apikey-test-${p.providerId}`}
                  loading={busyKey === `test:${p.providerId}`}
                  onClick={() => void handleTest(p)}
                >
                  <PlugZap size={11} aria-hidden />
                  测试连接
                </Btn>
              }
              footerRight={
                <>
                  <button
                    type="button"
                    data-testid={`apikey-more-${p.providerId}`}
                    aria-label={`${p.displayName} 更多操作`}
                    aria-haspopup="menu"
                    onClick={(e) => setMoreMenu({ provider: p, anchor: e.currentTarget })}
                    className="inline-flex h-6 items-center gap-1 rounded-md px-2 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  >
                    <Ellipsis size={12} aria-hidden />
                    更多
                  </button>
                  <Btn
                    size="xs"
                    variant="outline"
                    data-testid={`apikey-edit-${p.providerId}`}
                    onClick={() => openEditForm(p)}
                  >
                    <Pencil size={11} aria-hidden />
                    编辑
                  </Btn>
                </>
              }
            />
          );
        })}
      </AccountPoolShell>

      <AnchoredPopover
        open={Boolean(moreMenu)}
        onClose={() => setMoreMenu(null)}
        anchorEl={moreMenu?.anchor ?? null}
        placement="bottom"
        align="end"
        className="w-44 rounded-xl border bg-popover p-1.5 text-xs shadow-lg"
      >
        {moreMenu && (
          <div className="space-y-0.5" role="menu">
            <button
              type="button"
              role="menuitem"
              data-testid={`apikey-more-models-${moreMenu.provider.providerId}`}
              className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-accent"
              onClick={() => {
                const pid = moreMenu.provider.providerId;
                setMoreMenu(null);
                setModelsModalProviderId(pid);
              }}
            >
              <Layers size={12} aria-hidden />
              模型列表管理
            </button>
            <button
              type="button"
              role="menuitem"
              data-testid={`apikey-fetch-models-${moreMenu.provider.providerId}`}
              disabled={busyKey === `fetch:${moreMenu.provider.providerId}`}
              className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-accent disabled:opacity-50"
              onClick={() => {
                const target = moreMenu.provider;
                setMoreMenu(null);
                void handleFetchModels(target);
              }}
            >
              <RefreshCw size={12} aria-hidden />
              拉取模型列表
            </button>
            <button
              type="button"
              role="menuitem"
              data-testid={`apikey-verify-toggle-${moreMenu.provider.providerId}`}
              className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-accent"
              onClick={() => {
                const pid = moreMenu.provider.providerId;
                setMoreMenu(null);
                setVerifyModalProviderId(pid);
              }}
            >
              <FlaskConical size={12} aria-hidden />
              一键验真
            </button>
            <button
              type="button"
              role="menuitem"
              data-testid={`apikey-delete-${moreMenu.provider.providerId}`}
              disabled={busyKey === `delete:${moreMenu.provider.providerId}`}
              className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-destructive hover:bg-destructive/10 disabled:opacity-50"
              onClick={() => {
                const target = moreMenu.provider;
                setMoreMenu(null);
                void handleDelete(target);
              }}
            >
              <Trash2 size={12} aria-hidden />
              删除站点
            </button>
          </div>
        )}
      </AnchoredPopover>

      <Modal
        open={Boolean(activeModelsProvider)}
        onClose={() => setModelsModalProviderId(null)}
        wide
        title={activeModelsProvider ? `${activeModelsProvider.displayName} · 模型列表管理` : "模型列表管理"}
        footer={
          activeModelsProvider ? (
            <>
              <Btn
                size="sm"
                variant="outline"
                loading={busyKey === `fetch:${activeModelsProvider.providerId}`}
                onClick={() => void handleFetchModels(activeModelsProvider)}
              >
                <RefreshCw size={12} aria-hidden />
                拉取模型列表
              </Btn>
              <Btn size="sm" variant="solid" onClick={() => setModelsModalProviderId(null)}>
                完成
              </Btn>
            </>
          ) : undefined
        }
      >
        {activeModelsProvider && (
          <ApiKeyVendorModelList
            providerId={activeModelsProvider.providerId}
            providerDisplayName={activeModelsProvider.displayName}
            provider={activeModelsProvider}
            billingPolicy={billingPolicy}
            models={activeModelsProvider.models}
            busy={loading || busyKey !== null}
            onToggleModel={(modelId, enabled) => void handleToggleModel(activeModelsProvider, modelId, enabled)}
            onBulkToggleModels={(modelIds, enabled) =>
              void handleBulkToggleModels(activeModelsProvider, modelIds, enabled)
            }
            onAddManualModel={(modelId) => void handleAddManualModel(activeModelsProvider, modelId)}
            onRemoveModel={(modelId) => void handleRemoveManualModel(activeModelsProvider, modelId)}
          />
        )}
      </Modal>

      <Modal
        open={Boolean(activeVerifyProvider)}
        onClose={() => setVerifyModalProviderId(null)}
        wide
        title={activeVerifyProvider ? `${activeVerifyProvider.displayName} · 一键盲测验真` : "一键盲测验真"}
      >
        {activeVerifyProvider && (
          <ApiKeyProviderVerifyBox
            nodeId={nodeId}
            provider={activeVerifyProvider}
            onClose={() => setVerifyModalProviderId(null)}
          />
        )}
      </Modal>
    </>
  );
}
