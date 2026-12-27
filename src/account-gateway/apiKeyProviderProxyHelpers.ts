import { maskApiKeyHint } from "../infra/gateway/apiKeyBundleHelpers";
import { isRow, type Row } from "../infra/gateway/storage";
import {
  ApiKeyProviderModel,
  inferApiKeyModelVendor,
  isApiKeyModelEnabled,
} from "../shared/contracts/apiKeyProviders";

const BLOCKED_METADATA_HOSTS = new Set([
  "169.254.169.254",
  "169.254.170.2",
  "metadata.google.internal",
  "metadata.goog",
  "fd00:ec2::254",
  "[fd00:ec2::254]",
]);

export function httpErr(
  message: string,
  statusCode = 400,
  code?: string,
): Error & { statusCode: number; code?: string } {
  return Object.assign(new Error(message), { statusCode, ...(code ? { code } : {}) });
}

export const maskKeyHint = maskApiKeyHint;

export function normalizeAndValidateProviderBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw httpErr("Base URL 不能为空", 400, "invalid_base_url");
  if (!URL.canParse(trimmed)) throw httpErr("Base URL 格式无效", 400, "invalid_base_url");
  const url = new URL(trimmed);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw httpErr("Base URL 仅支持 http:// 或 https:// 协议", 400, "invalid_protocol");
  }
  if (url.username || url.password || url.hash) {
    throw httpErr("Base URL 不允许包含用户名、密码或片段", 400, "invalid_base_url");
  }
  const host = url.hostname.toLowerCase();
  if (!host || BLOCKED_METADATA_HOSTS.has(host)) {
    throw httpErr("Base URL 主机地址被安全策略拒绝", 400, "blocked_host");
  }
  const cleanPath = url.pathname.replace(/\/+$/, "");
  return `${url.origin}${cleanPath}${url.search}`;
}

export function dedupeModels(models: readonly ApiKeyProviderModel[]): ApiKeyProviderModel[] {
  const seen = new Map<string, ApiKeyProviderModel>();
  for (const raw of models) {
    const parsed = ApiKeyProviderModel.parse(raw);
    if (!seen.has(parsed.id)) {
      seen.set(parsed.id, parsed);
    }
  }
  return [...seen.values()];
}

function extractContextWindow(row: Row): number | undefined {
  for (const key of ["context_window", "contextWindow", "context_length", "max_model_len"]) {
    const v = row[key];
    if (typeof v === "number" && Number.isSafeInteger(v) && v > 0) return v;
  }
  return undefined;
}

function parsePricingScalar(raw: unknown): string | number | null | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && raw.trim().length > 0) return raw.trim();
  if (raw === null) return null;
  return undefined;
}

function extractModelPricing(
  row: Row,
): ApiKeyProviderModel["pricing"] {
  if (!isRow(row.pricing)) return undefined;
  const prompt = parsePricingScalar(row.pricing.prompt);
  const completion = parsePricingScalar(row.pricing.completion);
  const explicitIsFree = typeof row.pricing.isFree === "boolean" ? row.pricing.isFree : undefined;
  if (prompt === undefined && completion === undefined && explicitIsFree === undefined) {
    return undefined;
  }
  const promptNum = prompt === null || prompt === undefined ? null : Number(prompt);
  const completionNum = completion === null || completion === undefined ? null : Number(completion);
  const anyPositive =
    (promptNum !== null && Number.isFinite(promptNum) && promptNum > 0) ||
    (completionNum !== null && Number.isFinite(completionNum) && completionNum > 0);
  const bothZero =
    promptNum !== null &&
    Number.isFinite(promptNum) &&
    promptNum === 0 &&
    completionNum !== null &&
    Number.isFinite(completionNum) &&
    completionNum === 0;
  const isFree = anyPositive ? false : bothZero ? true : explicitIsFree === false ? false : undefined;
  return {
    ...(prompt !== undefined ? { prompt } : {}),
    ...(completion !== undefined ? { completion } : {}),
    ...(isFree !== undefined ? { isFree } : {}),
  };
}

export function parseUpstreamModelsPayload(
  payload: unknown,
  providerDisplayName?: string,
): ApiKeyProviderModel[] {
  let rows: unknown[] = [];
  if (Array.isArray(payload)) {
    rows = payload;
  } else if (isRow(payload)) {
    if (Array.isArray(payload.data)) rows = payload.data;
    else if (Array.isArray(payload.models)) rows = payload.models;
  }
  const models: ApiKeyProviderModel[] = [];
  for (const item of rows) {
    if (typeof item === "string" && item.trim()) {
      const id = item.trim();
      models.push({
        id,
        vendor: inferApiKeyModelVendor({ id, providerDisplayName }),
        enabled: true,
      });
      continue;
    }
    if (!isRow(item)) continue;
    const rawId = [item.id, item.model, item.name].find(
      (v): v is string => typeof v === "string" && v.trim().length > 0,
    );
    if (!rawId) continue;
    const id = rawId.trim();
    const rawDisplay = [item.name, item.display_name, item.displayName].find(
      (v): v is string => typeof v === "string" && v.trim().length > 0 && v.trim() !== id,
    );
    const ownedBy = [item.owned_by, item.ownedBy, item.vendor, item.provider].find(
      (v): v is string => typeof v === "string" && v.trim().length > 0,
    );
    const displayName = rawDisplay?.trim();
    const contextWindow = extractContextWindow(item);
    const pricing = extractModelPricing(item);
    const vendor = inferApiKeyModelVendor({
      id,
      displayName,
      ownedBy: ownedBy?.trim(),
      providerDisplayName,
    });
    models.push({
      id,
      ...(displayName ? { displayName } : {}),
      ...(contextWindow ? { contextWindow } : {}),
      ...(pricing ? { pricing } : {}),
      vendor,
      enabled: typeof item.enabled === "boolean" ? item.enabled : true,
    });
  }
  return dedupeModels(models);
}

export function mergeFetchedApiKeyModels(
  existing: readonly ApiKeyProviderModel[],
  fetched: readonly ApiKeyProviderModel[],
  providerDisplayName?: string,
): ApiKeyProviderModel[] {
  const existingById = new Map(existing.map((m) => [m.id, m]));
  const disabledIds = new Set(existing.filter((m) => !isApiKeyModelEnabled(m)).map((m) => m.id));
  return dedupeModels(fetched).map((model) => {
    const prev = existingById.get(model.id);
    const vendor =
      model.vendor?.trim() ||
      inferApiKeyModelVendor({
        id: model.id,
        displayName: model.displayName,
        providerDisplayName,
      });
    const enabled = prev?.userToggled
      ? isApiKeyModelEnabled(prev)
      : disabledIds.has(model.id)
        ? false
        : isApiKeyModelEnabled(model);
    return {
      ...model,
      vendor,
      enabled,
      ...(prev?.userToggled ? { userToggled: true } : {}),
      ...(prev?.allowPaid !== undefined ? { allowPaid: prev.allowPaid } : {}),
      ...(model.pricing === undefined && prev?.pricing !== undefined ? { pricing: prev.pricing } : {}),
    };
  });
}

export const CODEX_CLI_RS_ORIGINATOR = "codex_cli_rs";
export const CODEX_CLI_RS_USER_AGENT = "codex_cli_rs/0.177.4 (Syn-Gateway)";

export function buildProviderRequestHeaders(
  apiKey: string | undefined,
  defaultHeaders?: Record<string, string>,
  accept = "application/json",
  opts?: { normalizeCodexCliHeaders?: boolean },
): Record<string, string> {
  const custom: Record<string, string> = {};
  if (defaultHeaders) {
    for (const [k, v] of Object.entries(defaultHeaders)) {
      const lower = k.trim().toLowerCase();
      if (opts?.normalizeCodexCliHeaders && (lower === "originator" || lower === "user-agent")) {
        continue;
      }
      custom[k] = v;
    }
  }
  return {
    accept,
    ...custom,
    ...(opts?.normalizeCodexCliHeaders
      ? {
          originator: CODEX_CLI_RS_ORIGINATOR,
          "User-Agent": CODEX_CLI_RS_USER_AGENT,
        }
      : {}),
    ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
  };
}
