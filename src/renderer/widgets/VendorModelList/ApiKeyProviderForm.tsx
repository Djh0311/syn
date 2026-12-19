import type { Dispatch, FormEvent, SetStateAction } from "react";
import { Plus, Trash2 } from "lucide-react";
import {
  API_KEY_PROVIDER_PRESETS,
  APIKEY_URGENCY_TIER_LABELS,
  type ApiKeyEntryInput,
  type ApiKeyProviderGroup,
  type ApiKeyProviderPublic,
  type ApiKeyUrgencyTier,
} from "../../../shared/contracts/apiKeyProviders";
import { Btn, SelectMenu, cn } from "../../ui";

export interface ApiKeyFormKeyRow {
  uid: string;
  id?: string;
  keyHint?: string;
  apiKey: string;
  label: string;
  enabled: boolean;
  urgencyTier?: ApiKeyUrgencyTier;
}

export interface ApiKeyProviderFormState {
  editingId: string | null;
  presetId: string;
  providerId: string;
  displayName: string;
  baseUrl: string;
  apiKey: string;
  keyRows: ApiKeyFormKeyRow[];
  batchKeysText: string;
  clearApiKey: boolean;
  enabled: boolean;
  group: ApiKeyProviderGroup;
  autoRotate: boolean;
  urgencyTier: ApiKeyUrgencyTier;
  requiresNonUsNode: boolean;
  headersText: string;
  expectedUpdatedAt: string | null;
}

const URGENCY_OPTIONS: readonly ApiKeyUrgencyTier[] = [
  "24h_trial",
  "daily_bucket",
  "7d_keepalive",
  "long_term",
];

let nextRowUid = 1;
export function makeFormKeyRowUid(): string {
  nextRowUid += 1;
  return `krow-${nextRowUid}`;
}

export function emptyApiKeyProviderForm(
  defaultGroup?: ApiKeyProviderGroup,
): ApiKeyProviderFormState {
  if (defaultGroup === "pure_labor") {
    return {
      editingId: null,
      presetId: "custom",
      providerId: "",
      displayName: "",
      baseUrl: "",
      apiKey: "",
      keyRows: [],
      batchKeysText: "",
      clearApiKey: false,
      enabled: true,
      group: "pure_labor",
      autoRotate: true,
      urgencyTier: "long_term",
      requiresNonUsNode: false,
      headersText: "",
      expectedUpdatedAt: null,
    };
  }
  return {
    editingId: null,
    presetId: "openrouter",
    providerId: "openrouter",
    displayName: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    apiKey: "",
    keyRows: [],
    batchKeysText: "",
    clearApiKey: false,
    enabled: true,
    group: "standard",
    autoRotate: false,
    urgencyTier: "long_term",
    requiresNonUsNode: false,
    headersText: "HTTP-Referer: https://syn.local\nX-Title: Syn",
    expectedUpdatedAt: null,
  };
}

export function headersToText(headers?: Record<string, string>): string {
  if (!headers) return "";
  return Object.entries(headers)
    .map(([k, v]) => `${k}: ${v}`)
    .join("\n");
}

export function parseHeadersText(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const colon = trimmed.indexOf(":");
    const eq = trimmed.indexOf("=");
    const sep = colon > 0 && (eq < 0 || colon < eq) ? colon : eq;
    if (sep <= 0) continue;
    const key = trimmed.slice(0, sep).trim();
    const val = trimmed.slice(sep + 1).trim();
    if (key) out[key] = val;
  }
  return out;
}

export function parseBatchApiKeysText(text: string): Array<{ apiKey: string; label?: string }> {
  const out: Array<{ apiKey: string; label?: string }> = [];
  const seen = new Set<string>();
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let apiKey = trimmed;
    let label: string | undefined;
    const pipeIdx = trimmed.indexOf("|");
    const hashIdx = trimmed.indexOf("#");
    if (pipeIdx > 0) {
      const left = trimmed.slice(0, pipeIdx).trim();
      const right = trimmed.slice(pipeIdx + 1).trim();
      if (left.startsWith("sk-") || !right.startsWith("sk-")) {
        apiKey = left;
        label = right || undefined;
      } else {
        apiKey = right;
        label = left || undefined;
      }
    } else if (hashIdx > 0) {
      apiKey = trimmed.slice(0, hashIdx).trim();
      label = trimmed.slice(hashIdx + 1).trim() || undefined;
    }
    if (!apiKey || seen.has(apiKey)) continue;
    seen.add(apiKey);
    out.push({ apiKey, ...(label ? { label } : {}) });
  }
  return out;
}

export function providerToFormKeyRows(
  p: Pick<ApiKeyProviderPublic, "hasApiKey" | "keyHint" | "keys">,
): ApiKeyFormKeyRow[] {
  if (p.keys?.length) {
    return p.keys.map((k) => ({
      uid: makeFormKeyRowUid(),
      id: k.id,
      keyHint: k.keyHint,
      apiKey: "",
      label: k.label ?? "",
      enabled: k.enabled,
      urgencyTier: k.urgencyTier,
    }));
  }
  if (p.hasApiKey) {
    return [
      {
        uid: makeFormKeyRowUid(),
        id: "key-1",
        keyHint: p.keyHint ?? "***",
        apiKey: "",
        label: "",
        enabled: true,
      },
    ];
  }
  return [];
}

export function buildApiKeysUpsertPayload(form: ApiKeyProviderFormState): {
  apiKey?: string;
  apiKeys?: ApiKeyEntryInput[];
  clearApiKey?: boolean;
} {
  if (form.clearApiKey) return { clearApiKey: true, apiKeys: [] };
  const batchParsed = parseBatchApiKeysText(form.batchKeysText);
  const singleTrimmed = form.apiKey.trim();

  if (!form.editingId && form.keyRows.length === 0 && batchParsed.length === 0) {
    return singleTrimmed ? { apiKey: singleTrimmed } : {};
  }

  const entries: ApiKeyEntryInput[] = [];
  for (const row of form.keyRows) {
    const cleanSecret = row.apiKey.trim();
    if (!row.id && !cleanSecret) continue;
    entries.push({
      ...(row.id ? { id: row.id } : {}),
      ...(cleanSecret ? { apiKey: cleanSecret } : {}),
      ...(row.label.trim() ? { label: row.label.trim() } : {}),
      enabled: row.enabled,
      ...(row.urgencyTier ? { urgencyTier: row.urgencyTier } : {}),
    });
  }
  if (singleTrimmed && !entries.some((e) => e.apiKey === singleTrimmed)) {
    entries.push({ apiKey: singleTrimmed, enabled: true });
  }
  for (const item of batchParsed) {
    if (!entries.some((e) => e.apiKey === item.apiKey)) {
      entries.push({
        apiKey: item.apiKey,
        ...(item.label ? { label: item.label } : {}),
        enabled: true,
      });
    }
  }
  if (entries.length === 0) {
    return form.editingId ? { clearApiKey: true, apiKeys: [] } : {};
  }
  return { apiKeys: entries };
}

export function ApiKeyProviderForm({
  form,
  setForm,
  saving,
  onApplyPreset,
  onSubmit,
  onCancel,
}: {
  form: ApiKeyProviderFormState;
  setForm: Dispatch<SetStateAction<ApiKeyProviderFormState>>;
  saving: boolean;
  onApplyPreset: (presetId: string) => void;
  onSubmit: (e: FormEvent) => void;
  onCancel: () => void;
}) {
  function handleAppendBatchKeys() {
    const parsed = parseBatchApiKeysText(form.batchKeysText);
    if (!parsed.length) return;
    setForm((prev) => ({
      ...prev,
      clearApiKey: false,
      batchKeysText: "",
      keyRows: [
        ...prev.keyRows,
        ...parsed.map((item) => ({
          uid: makeFormKeyRowUid(),
          apiKey: item.apiKey,
          label: item.label ?? "",
          enabled: true,
        })),
      ],
    }));
  }

  function handleAddBlankKeyRow() {
    setForm((prev) => ({
      ...prev,
      clearApiKey: false,
      keyRows: [
        ...prev.keyRows,
        {
          uid: makeFormKeyRowUid(),
          apiKey: "",
          label: "",
          enabled: true,
        },
      ],
    }));
  }

  return (
    <form
      onSubmit={onSubmit}
      data-testid="apikey-provider-form"
      className="space-y-3 rounded-xl border bg-muted/25 p-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium text-foreground">
          {form.editingId
            ? `编辑渠道：${form.displayName || form.editingId}`
            : form.group === "pure_labor"
              ? "新增纯苦力池渠道（外部高危）"
              : "新增纯 API Key 渠道"}
        </span>
        {!form.editingId && (
          <div className="flex flex-wrap items-center gap-1">
            {API_KEY_PROVIDER_PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                data-testid={`apikey-preset-${preset.id}`}
                onClick={() => onApplyPreset(preset.id)}
                className={cn(
                  "rounded-md border px-2 py-0.5 text-[11px] transition-colors",
                  form.presetId === preset.id
                    ? "border-primary bg-primary/10 text-primary font-medium"
                    : "bg-card text-muted-foreground hover:text-foreground",
                )}
              >
                {preset.label}
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Group Switcher + Rotation & Urgency Policy */}
      <div className="space-y-2 rounded-lg border bg-background/70 p-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <span className="text-[11px] text-muted-foreground">渠道安全分组：</span>
            <button
              type="button"
              data-testid="apikey-group-standard"
              onClick={() => setForm((prev) => ({ ...prev, group: "standard" }))}
              className={cn(
                "rounded-md border px-2.5 py-1 text-[11px] transition-colors",
                form.group === "standard"
                  ? "border-primary bg-primary/10 font-medium text-primary"
                  : "bg-card text-muted-foreground hover:text-foreground",
              )}
            >
              常规自有渠道
            </button>
            <button
              type="button"
              data-testid="apikey-group-pure-labor"
              onClick={() =>
                setForm((prev) => ({
                  ...prev,
                  group: "pure_labor",
                  autoRotate: prev.editingId ? prev.autoRotate : true,
                }))
              }
              className={cn(
                "rounded-md border px-2.5 py-1 text-[11px] transition-colors",
                form.group === "pure_labor"
                  ? "border-warn bg-warn/15 font-medium text-warn"
                  : "bg-card text-muted-foreground hover:text-foreground",
              )}
            >
              纯苦力（外部高危）
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <label className="inline-flex items-center gap-1.5 text-[11px] text-foreground">
              <input
                type="checkbox"
                data-testid="apikey-input-auto-rotate"
                checked={form.autoRotate}
                onChange={(e) => setForm((prev) => ({ ...prev, autoRotate: e.target.checked }))}
              />
              参与自动化轮换
            </label>
            <div className="inline-flex items-center gap-1.5 text-[11px] text-foreground" data-testid="apikey-select-urgency">
              <span className="text-muted-foreground">紧迫度</span>
              <SelectMenu
                size="xs"
                ariaLabel="渠道过期紧迫度"
                value={form.urgencyTier}
                onChange={(val) =>
                  setForm((prev) => ({ ...prev, urgencyTier: val as ApiKeyUrgencyTier }))
                }
                options={URGENCY_OPTIONS.map((tier) => ({
                  value: tier,
                  label: APIKEY_URGENCY_TIER_LABELS[tier],
                }))}
                className="min-w-[128px]"
              />
            </div>
            <label className="inline-flex items-center gap-1.5 text-[11px] text-foreground">
              <input
                type="checkbox"
                data-testid="apikey-input-non-us"
                checked={form.requiresNonUsNode}
                onChange={(e) => setForm((prev) => ({ ...prev, requiresNonUsNode: e.target.checked }))}
              />
              需非美区节点
            </label>
          </div>
        </div>
        {form.group === "pure_labor" && (
          <p className="text-[11px] text-warn">
            外部公益站/中转站存在日志留存与掺假风险：生产业务与个人知识库等敏感项目将自动禁用该分组模型；轮换池按紧迫度（24h 体验包 &gt; 每日水桶 &gt; 7 天保活 &gt; 长期粮仓）优先消耗，全部耗尽时单向回退付费订阅。
          </p>
        )}
      </div>

      <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
        <label className="space-y-1">
          <span className="text-[11px] text-muted-foreground">渠道名称</span>
          <input
            data-testid="apikey-input-display-name"
            className="w-full rounded-md border bg-background px-2.5 py-1.5 text-xs"
            placeholder="例如 OpenRouter / DeepSeek / 公益站"
            value={form.displayName}
            onChange={(e) => setForm((prev) => ({ ...prev, displayName: e.target.value }))}
          />
        </label>
        <label className="space-y-1">
          <span className="text-[11px] text-muted-foreground">渠道 ID（用于模型路由前缀）</span>
          <input
            data-testid="apikey-input-provider-id"
            disabled={Boolean(form.editingId)}
            className="w-full rounded-md border bg-background px-2.5 py-1.5 text-xs disabled:opacity-60"
            placeholder="留空自动生成，如 openrouter"
            value={form.providerId}
            onChange={(e) => setForm((prev) => ({ ...prev, providerId: e.target.value }))}
          />
        </label>
        <label className="space-y-1 md:col-span-2">
          <span className="text-[11px] text-muted-foreground">Base URL（仅支持 http:// / https://）</span>
          <input
            data-testid="apikey-input-base-url"
            className="w-full rounded-md border bg-background px-2.5 py-1.5 text-xs"
            placeholder="https://openrouter.ai/api/v1"
            value={form.baseUrl}
            onChange={(e) => setForm((prev) => ({ ...prev, baseUrl: e.target.value }))}
          />
        </label>
        <label className="space-y-1 md:col-span-2">
          <span className="text-[11px] text-muted-foreground">
            主 API Key（加密存储，不在元数据中保存明文；如需单站多把 Key 可在下方批量粘贴或逐条添加）
          </span>
          <input
            type="password"
            autoComplete="off"
            data-testid="apikey-input-secret"
            className="w-full rounded-md border bg-background px-2.5 py-1.5 text-xs"
            placeholder={
              form.editingId
                ? form.keyRows.length > 0
                  ? "可选：追加一把新密钥（已有密钥在下方列表管理）"
                  : "留空则保留现有加密密钥"
                : "sk-...（本地 Ollama 可留空）"
            }
            value={form.apiKey}
            onChange={(e) => setForm((prev) => ({ ...prev, apiKey: e.target.value, clearApiKey: false }))}
          />
        </label>

        {/* Single-Site Multi-Key List & Batch Paste */}
        <div className="space-y-2 rounded-lg border bg-background/60 p-2.5 md:col-span-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[11px] font-medium text-foreground">
              单站多 Key 列表（{form.keyRows.length} 条）
            </span>
            <Btn size="xs" variant="outline" onClick={handleAddBlankKeyRow} data-testid="apikey-add-key-row">
              <Plus size={11} aria-hidden />
              添加单条 Key
            </Btn>
          </div>

          {form.keyRows.length > 0 && (
            <div className="space-y-1.5" data-testid="apikey-key-rows">
              {form.keyRows.map((row, idx) => (
                <div
                  key={row.uid}
                  data-testid={`apikey-key-row-${idx}`}
                  className="flex flex-wrap items-center gap-1.5 rounded-md border bg-card px-2 py-1.5"
                >
                  <label className="inline-flex items-center gap-1 text-[11px]">
                    <input
                      type="checkbox"
                      checked={row.enabled}
                      onChange={(e) =>
                        setForm((prev) => ({
                          ...prev,
                          keyRows: prev.keyRows.map((r) =>
                            r.uid === row.uid ? { ...r, enabled: e.target.checked } : r,
                          ),
                        }))
                      }
                    />
                    启用
                  </label>
                  {row.id && !row.apiKey ? (
                    <span className="rounded bg-muted px-2 py-1 font-mono text-[11px] text-muted-foreground">
                      {row.keyHint || "已保存密钥"}
                    </span>
                  ) : (
                    <input
                      type="password"
                      autoComplete="off"
                      placeholder="sk-..."
                      value={row.apiKey}
                      onChange={(e) =>
                        setForm((prev) => ({
                          ...prev,
                          keyRows: prev.keyRows.map((r) =>
                            r.uid === row.uid ? { ...r, apiKey: e.target.value } : r,
                          ),
                        }))
                      }
                      className="min-w-[160px] flex-1 rounded border bg-background px-2 py-1 text-xs"
                    />
                  )}
                  <input
                    type="text"
                    placeholder="备注（如 账号A / 体验卡）"
                    value={row.label}
                    onChange={(e) =>
                      setForm((prev) => ({
                        ...prev,
                        keyRows: prev.keyRows.map((r) =>
                          r.uid === row.uid ? { ...r, label: e.target.value } : r,
                        ),
                      }))
                    }
                    className="w-36 rounded border bg-background px-2 py-1 text-xs"
                  />
                  <SelectMenu
                    size="xs"
                    ariaLabel="单把 Key 紧迫度覆盖"
                    value={row.urgencyTier ?? ""}
                    onChange={(val) =>
                      setForm((prev) => ({
                        ...prev,
                        keyRows: prev.keyRows.map((r) =>
                          r.uid === row.uid
                            ? {
                                ...r,
                                urgencyTier: (val || undefined) as ApiKeyUrgencyTier | undefined,
                              }
                            : r,
                        ),
                      }))
                    }
                    options={[
                      { value: "", label: "跟随渠道紧迫度" },
                      ...URGENCY_OPTIONS.map((tier) => ({
                        value: tier,
                        label: APIKEY_URGENCY_TIER_LABELS[tier],
                      })),
                    ]}
                    className="min-w-[132px]"
                  />
                  <Btn
                    size="xs"
                    variant="ghost"
                    title="移除该把 Key"
                    onClick={() =>
                      setForm((prev) => ({
                        ...prev,
                        keyRows: prev.keyRows.filter((r) => r.uid !== row.uid),
                      }))
                    }
                  >
                    <Trash2 size={11} aria-hidden />
                  </Btn>
                </div>
              ))}
            </div>
          )}

          <div className="space-y-1">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] text-muted-foreground">
                多行批量粘贴（每行一把 Key，支持 <code>sk-xxx # 备注</code> 或 <code>sk-xxx | 备注</code>）
              </span>
              {form.batchKeysText.trim() && (
                <Btn
                  size="xs"
                  variant="outline"
                  onClick={handleAppendBatchKeys}
                  data-testid="apikey-batch-parse-btn"
                >
                  解析加入列表
                </Btn>
              )}
            </div>
            <textarea
              rows={2}
              data-testid="apikey-batch-keys"
              className="w-full rounded-md border bg-background px-2.5 py-1.5 text-xs"
              placeholder={"sk-xxxx # 体验号1\nsk-yyyy # 体验号2"}
              value={form.batchKeysText}
              onChange={(e) =>
                setForm((prev) => ({ ...prev, batchKeysText: e.target.value, clearApiKey: false }))
              }
            />
          </div>
        </div>

        <label className="space-y-1 md:col-span-2">
          <span className="text-[11px] text-muted-foreground">
            可选自定义请求头（每行一条 Key: Value，如 x-openai-actor-authorization 或 HTTP-Referer）
          </span>
          <textarea
            rows={2}
            data-testid="apikey-input-headers"
            className="w-full rounded-md border bg-background px-2.5 py-1.5 text-xs"
            placeholder={"HTTP-Referer: https://syn.local\nX-Title: Syn"}
            value={form.headersText}
            onChange={(e) => setForm((prev) => ({ ...prev, headersText: e.target.value }))}
          />
        </label>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-3">
          <label className="inline-flex items-center gap-1.5 text-[11px] text-foreground">
            <input
              type="checkbox"
              checked={form.enabled}
              onChange={(e) => setForm((prev) => ({ ...prev, enabled: e.target.checked }))}
            />
            保存后立即启用
          </label>
          {form.editingId && (
            <label className="inline-flex items-center gap-1.5 text-[11px] text-muted-foreground">
              <input
                type="checkbox"
                checked={form.clearApiKey}
                onChange={(e) =>
                  setForm((prev) => ({
                    ...prev,
                    clearApiKey: e.target.checked,
                    apiKey: e.target.checked ? "" : prev.apiKey,
                    batchKeysText: e.target.checked ? "" : prev.batchKeysText,
                    keyRows: e.target.checked ? [] : prev.keyRows,
                  }))
                }
              />
              清除全部已有密钥
            </label>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          <Btn size="xs" variant="ghost" onClick={onCancel}>
            取消
          </Btn>
          <Btn
            type="submit"
            size="xs"
            variant="solid"
            data-testid="apikey-form-submit"
            loading={saving}
          >
            {form.editingId ? "保存修改" : "添加渠道"}
          </Btn>
        </div>
      </div>
    </form>
  );
}
