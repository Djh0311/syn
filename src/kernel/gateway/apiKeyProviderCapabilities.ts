import { z } from "zod";
import {
  API_KEY_PAID_CONSENT_REQUIRED,
  ApiKeyGroupPolicyUpdateInput,
  ApiKeyGroupPolicyUpdateResult,
  ApiKeyProviderFetchModelsResult,
  ApiKeyProviderIdInput,
  ApiKeyProviderListResponse,
  ApiKeyProviderPublic,
  ApiKeyProviderTestResult,
  ApiKeyProviderUpsertInput,
  ApiKeyProviderVerifyInput,
  ApiKeyProviderVerifyResult,
} from "../../shared/contracts/apiKeyProviders";
import { redactSecrets } from "../../shared/redaction";
import {
  LONG_TIMEOUT_TRANSPORT_THRESHOLD_MS,
  isNodeHttpRuntime,
  nodeLongTimeoutFetch,
} from "../../shared/remoteClient/nodeLongTimeoutFetch";
import { LONG_POLL_TIMEOUT_MS } from "../../shared/remoteClientTimeout";
import {
  assertOwnerPersonalAction,
  isOwnerPersonalActionAuthorized,
} from "../agent/userOriginPolicy";
import type { CapabilityDefinition } from "../capabilityRegistry";
import { triggerActiveCredentialSyncPush } from "../credentialSync";
import { httpError } from "../db";

export interface ApiKeyProviderCapabilityDeps {
  definitions: CapabilityDefinition[];
  getGatewayBaseUrl?: () => string;
  getGatewayToken?: () => string | undefined;
  fetchImpl?: typeof fetch;
  onProvidersChanged?: () => Promise<void> | void;
  onCredentialSyncPush?: (event: { reason: "upsert" | "delete"; providerId?: string }) => Promise<void> | void;
}

type ApiKeyProviderCallDeps = Pick<
  ApiKeyProviderCapabilityDeps,
  "getGatewayBaseUrl" | "getGatewayToken" | "fetchImpl"
>;

type ApiKeyProviderMutationDeps = Omit<ApiKeyProviderCapabilityDeps, "definitions">;

async function notifyProvidersChanged(deps: Pick<ApiKeyProviderCapabilityDeps, "onProvidersChanged">): Promise<void> {
  if (!deps.onProvidersChanged) return;
  try {
    await deps.onProvidersChanged();
  } catch (err) {
    console.warn("[ApiKeyProvider] 同步渠道模型目录失败:", err);
  }
}

function triggerCredentialSyncPush(
  deps: Pick<ApiKeyProviderCapabilityDeps, "onCredentialSyncPush">,
  event: { reason: "upsert" | "delete"; providerId?: string },
): void {
  const push = deps.onCredentialSyncPush ?? triggerActiveCredentialSyncPush;
  void Promise.resolve()
    .then(() => push(event))
    .catch((err) => {
      console.warn(
        "[ApiKeyProvider] 触发双端安全凭证同步失败:",
        redactSecrets(err instanceof Error ? err.message : String(err)),
      );
    });
}

const DEFAULT_GATEWAY_BASE_URL = "http://127.0.0.1:3460";
const REQUEST_TIMEOUT_MS = 20_000;
const VERIFY_TIMEOUT_MS = LONG_POLL_TIMEOUT_MS;

function resolveGatewayOrigin(getGatewayBaseUrl?: () => string): string {
  const raw =
    (getGatewayBaseUrl?.() ||
      process.env.SYN_OWN_GATEWAY_URL ||
      process.env.SYN_GATEWAY_URL ||
      DEFAULT_GATEWAY_BASE_URL).trim();
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw httpError(500, "账号网关地址无效");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw httpError(500, "账号网关仅支持 HTTP/HTTPS 地址");
  }
  return url.origin;
}

async function callGatewayJson(
  deps: ApiKeyProviderCallDeps,
  path: string,
  opts: {
    method: "GET" | "POST" | "PUT" | "DELETE";
    body?: unknown;
    timeoutMs?: number;
    extraHeaders?: Record<string, string>;
  },
): Promise<unknown> {
  const origin = resolveGatewayOrigin(deps.getGatewayBaseUrl);
  const fetchFn = deps.fetchImpl ?? fetch;
  const token = deps.getGatewayToken?.()?.trim();
  const timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const url = `${origin}${path}`;
  const reqInit: RequestInit = {
    method: opts.method,
    headers: {
      accept: "application/json",
      ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(opts.extraHeaders ?? {}),
    },
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  };
  const useNodeLongTransport =
    !deps.fetchImpl &&
    timeoutMs > LONG_TIMEOUT_TRANSPORT_THRESHOLD_MS &&
    isNodeHttpRuntime();
  let response: Response;
  try {
    response = useNodeLongTransport
      ? await nodeLongTimeoutFetch(url, reqInit, timeoutMs)
      : await fetchFn(url, reqInit);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err ?? "无法连接账号网关");
    throw httpError(503, `无法连接本机账号网关：${redactSecrets(msg)}`);
  }

  let payload: unknown = null;
  try {
    payload = await response.json();
  } catch (err) {
    if (response.ok) {
      const detail = redactSecrets(err instanceof Error ? err.message : String(err ?? "")).trim();
      throw httpError(
        502,
        detail ? `账号网关响应中断或返回非完整 JSON：${detail}` : "账号网关响应中断或返回非完整 JSON",
      );
    }
    payload = null;
  }

  if (!response.ok) {
    const errField =
      payload && typeof payload === "object" && "error" in payload
        ? (payload as { error?: unknown }).error
        : undefined;
    const rawMessage =
      typeof errField === "string"
        ? errField
        : errField &&
            typeof errField === "object" &&
            "message" in errField &&
            typeof (errField as { message?: unknown }).message === "string"
          ? (errField as { message: string }).message
          : `账号网关请求失败 (HTTP ${response.status})`;
    const status = response.status >= 400 && response.status < 600 ? response.status : 502;
    throw httpError(status, redactSecrets(rawMessage));
  }

  return payload;
}

function upsertDefinition<S extends z.ZodType, R>(
  definitions: CapabilityDefinition[],
  definition: CapabilityDefinition<S, R>,
): void {
  const boxed = definition as unknown as CapabilityDefinition;
  const idx = definitions.findIndex((d) => d.id === boxed.id);
  if (idx >= 0) definitions[idx] = boxed;
  else definitions.push(boxed);
}

export async function isApiKeyUpsertExpandingPaidConsent(
  deps: ApiKeyProviderCallDeps,
  input: ApiKeyProviderUpsertInput,
): Promise<boolean> {
  const wantsProviderPaid = input.allowPaid === true;
  const paidModelIds = (input.models ?? [])
    .filter((m) => m.allowPaid === true)
    .map((m) => m.id.trim().toLowerCase());
  if (!wantsProviderPaid && paidModelIds.length === 0) return false;
  const targetId = input.providerId?.trim().toLowerCase();
  if (!targetId) return true;
  try {
    const data = await callGatewayJson(deps, "/api/api-key-providers", { method: "GET" });
    const parsed = ApiKeyProviderListResponse.parse(data);
    const existing = parsed.providers.find((p) => p.providerId === targetId);
    if (!existing) return true;
    try {
      const prevOrigin = new URL(existing.baseUrl).origin.toLowerCase();
      const nextOrigin = new URL(input.baseUrl).origin.toLowerCase();
      if (prevOrigin !== nextOrigin) return true;
    } catch {
      return true;
    }
    if (wantsProviderPaid && existing.allowPaid !== true) return true;
    if (paidModelIds.length > 0) {
      const existingPaidModels = new Set(
        existing.models.filter((m) => m.allowPaid === true).map((m) => m.id.trim().toLowerCase()),
      );
      if (paidModelIds.some((id) => !existingPaidModels.has(id))) return true;
    }
    return false;
  } catch {
    // Fail-closed: require owner personal authorization if existing paid state cannot be verified.
    return true;
  }
}

export async function executeApiKeyProviderUpsert(
  deps: ApiKeyProviderMutationDeps,
  input: ApiKeyProviderUpsertInput,
  authCtx: {
    caller?: string | null;
    headers?: Record<string, string | string[] | undefined>;
    viaCapability?: boolean;
  },
): Promise<{ provider: ApiKeyProviderPublic }> {
  const expandsPaid = await isApiKeyUpsertExpandingPaidConsent(deps, input);
  if (expandsPaid) {
    assertOwnerPersonalAction(
      { caller: authCtx.caller, headers: authCtx.headers, viaCapability: authCtx.viaCapability },
      "开启按量付费许可",
      { code: API_KEY_PAID_CONSENT_REQUIRED },
    );
  }
  const extraHeaders = expandsPaid ? { "x-syn-desktop-ui": "1" } : undefined;
  const data = input.providerId
    ? await callGatewayJson(
        deps,
        `/api/api-key-providers/${encodeURIComponent(input.providerId)}`,
        { method: "PUT", body: input, extraHeaders },
      )
    : await callGatewayJson(deps, "/api/api-key-providers", { method: "POST", body: input, extraHeaders });
  const parsed = z.object({ provider: ApiKeyProviderPublic }).parse(data);
  await notifyProvidersChanged(deps);
  triggerCredentialSyncPush(deps, { reason: "upsert", providerId: parsed.provider.providerId });
  return parsed;
}

export async function executeApiKeyProviderVerify(
  deps: ApiKeyProviderCallDeps,
  input: ApiKeyProviderVerifyInput,
  authCtx: {
    caller?: string | null;
    headers?: Record<string, string | string[] | undefined>;
    viaCapability?: boolean;
  },
): Promise<ApiKeyProviderVerifyResult> {
  if (input.allowPaid === true) {
    assertOwnerPersonalAction(
      { caller: authCtx.caller, headers: authCtx.headers, viaCapability: authCtx.viaCapability },
      "执行按量付费模型验真",
      { code: API_KEY_PAID_CONSENT_REQUIRED },
    );
  }
  const isOwnerPersonal =
    !authCtx.viaCapability &&
    isOwnerPersonalActionAuthorized({
      caller: authCtx.caller,
      headers: authCtx.headers,
      viaCapability: authCtx.viaCapability,
    });
  const extraHeaders = isOwnerPersonal ? { "x-syn-desktop-ui": "1" } : undefined;
  const data = await callGatewayJson(
    deps,
    `/api/api-key-providers/${encodeURIComponent(input.providerId)}/verify`,
    { method: "POST", body: input, timeoutMs: VERIFY_TIMEOUT_MS, extraHeaders },
  );
  return ApiKeyProviderVerifyResult.parse(data);
}

export function registerApiKeyProviderCapabilities(deps: ApiKeyProviderCapabilityDeps): void {
  upsertDefinition(deps.definitions, {
    id: "gateway_apikey_providers_list",
    moduleId: "gateway",
    title: "列出纯 API Key 渠道",
    description: "读取网关中已配置的多渠道纯 API Key 配置（仅返回掩码与模型清单，绝不含明文密钥）",
    inputSchema: z.object({}),
    permission: "normal",
    mutating: false,
    handler: async () => {
      try {
        const data = await callGatewayJson(deps, "/api/api-key-providers", { method: "GET" });
        return ApiKeyProviderListResponse.parse(data);
      } catch (err) {
        const status = (err as { status?: number; statusCode?: number })?.status ??
          (err as { status?: number; statusCode?: number })?.statusCode;
        if (status === 404 || status === 500 || status === 502 || status === 503 || status === 504) {
          return {
            providers: [],
            unavailable: true,
            error: err instanceof Error ? err.message : "账号网关未启动或尚未升级到支持多渠道 API Key 的版本",
          };
        }
        throw err;
      }
    },
  });

  upsertDefinition(deps.definitions, {
    id: "gateway_apikey_provider_upsert",
    moduleId: "gateway",
    title: "新增或更新 API Key 渠道",
    description: "保存纯 API Key 渠道配置（Base URL、加密密钥、启用状态、自定义请求头与模型列表）",
    inputSchema: ApiKeyProviderUpsertInput,
    permission: "normal",
    mutating: true,
    handler: async (input, ctx) =>
      executeApiKeyProviderUpsert(deps, input, {
        caller: ctx?.authCaller ?? ctx?.caller,
        viaCapability: true,
      }),
  });

  upsertDefinition(deps.definitions, {
    id: "gateway_apikey_provider_delete",
    moduleId: "gateway",
    title: "删除 API Key 渠道",
    description: "删除指定纯 API Key 渠道及其加密密钥（需落槌确认）",
    inputSchema: ApiKeyProviderIdInput,
    permission: "gavel",
    gavelCategory: "destructive_delete",
    mutating: true,
    evaluatePolicy: (input) => ({
      summary: `永久删除纯 API Key 渠道「${input.providerId}」及其加密密钥`,
    }),
    handler: async (input) => {
      const data = await callGatewayJson(
        deps,
        `/api/api-key-providers/${encodeURIComponent(input.providerId)}`,
        { method: "DELETE" },
      );
      const parsed = z.object({ ok: z.literal(true), providerId: z.string() }).parse(data);
      await notifyProvidersChanged(deps);
      triggerCredentialSyncPush(deps, { reason: "delete", providerId: parsed.providerId });
      return parsed;
    },
  });

  upsertDefinition(deps.definitions, {
    id: "gateway_apikey_provider_fetch_models",
    moduleId: "gateway",
    title: "拉取 API Key 渠道模型列表",
    description: "调用渠道上游 /models 端点动态同步可用模型清单",
    inputSchema: ApiKeyProviderIdInput,
    permission: "normal",
    mutating: true,
    handler: async (input) => {
      const data = await callGatewayJson(
        deps,
        `/api/api-key-providers/${encodeURIComponent(input.providerId)}/fetch-models`,
        { method: "POST", body: {} },
      );
      const parsed = ApiKeyProviderFetchModelsResult.parse(data);
      await notifyProvidersChanged(deps);
      return parsed;
    },
  });

  upsertDefinition(deps.definitions, {
    id: "gateway_apikey_provider_test",
    moduleId: "gateway",
    title: "测试 API Key 渠道连接",
    description: "检查指定纯 API Key 渠道的连通性与鉴权状态",
    inputSchema: ApiKeyProviderIdInput,
    permission: "normal",
    mutating: false,
    handler: async (input) => {
      const data = await callGatewayJson(
        deps,
        `/api/api-key-providers/${encodeURIComponent(input.providerId)}/test`,
        { method: "POST", body: {} },
      );
      const parsed = ApiKeyProviderTestResult.parse(data);
      if (parsed.ok && (parsed.provider || (parsed.modelCount ?? 0) > 0)) {
        await notifyProvidersChanged(deps);
        triggerCredentialSyncPush(deps, { reason: "upsert", providerId: input.providerId });
      }
      return parsed;
    },
  });

  upsertDefinition(deps.definitions, {
    id: "gateway_apikey_provider_verify",
    moduleId: "gateway",
    title: "一键盲测验真 API Key 渠道模型",
    description: "运行内置封闭截止期/诺贝尔探针与单块 SVG 骑车动画盲测考题，检验渠道是否返回真实旗舰权重",
    inputSchema: ApiKeyProviderVerifyInput,
    permission: "normal",
    mutating: false,
    handler: async (input, ctx) =>
      executeApiKeyProviderVerify(deps, input, {
        caller: ctx?.authCaller ?? ctx?.caller,
        viaCapability: true,
      }),
  });

  upsertDefinition(deps.definitions, {
    id: "gateway_apikey_group_policy_update",
    moduleId: "gateway",
    title: "更新 API Key 分组模型顺延策略",
    description: "保存指定 API Key 分组（如 pure_labor）的模型顺延顺序与顺延开关，并刷新目录",
    inputSchema: ApiKeyGroupPolicyUpdateInput,
    permission: "normal",
    mutating: true,
    handler: async (input) => {
      const data = await callGatewayJson(
        deps,
        `/api/api-key-providers/groups/${encodeURIComponent(input.groupId)}/policy`,
        {
          method: "PUT",
          body: {
            modelOrder: input.modelOrder,
            ...(input.cascadeEnabled !== undefined ? { cascadeEnabled: input.cascadeEnabled } : {}),
          },
        },
      );
      const parsed = ApiKeyGroupPolicyUpdateResult.parse(data);
      await notifyProvidersChanged(deps);
      return parsed;
    },
  });
}
