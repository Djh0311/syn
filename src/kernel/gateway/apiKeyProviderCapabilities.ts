import { z } from "zod";
import {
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

async function notifyProvidersChanged(deps: ApiKeyProviderCapabilityDeps): Promise<void> {
  if (!deps.onProvidersChanged) return;
  try {
    await deps.onProvidersChanged();
  } catch (err) {
    console.warn("[ApiKeyProvider] 同步渠道模型目录失败:", err);
  }
}

function triggerCredentialSyncPush(
  deps: ApiKeyProviderCapabilityDeps,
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
const VERIFY_TIMEOUT_MS = 90_000;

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
  deps: ApiKeyProviderCapabilityDeps,
  path: string,
  opts: { method: "GET" | "POST" | "PUT" | "DELETE"; body?: unknown; timeoutMs?: number },
): Promise<unknown> {
  const origin = resolveGatewayOrigin(deps.getGatewayBaseUrl);
  const fetchFn = deps.fetchImpl ?? fetch;
  const token = deps.getGatewayToken?.()?.trim();
  let response: Response;
  try {
    response = await fetchFn(`${origin}${path}`, {
      method: opts.method,
      headers: {
        accept: "application/json",
        ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      redirect: "error",
      signal: AbortSignal.timeout(opts.timeoutMs ?? REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err ?? "无法连接账号网关");
    throw httpError(503, `无法连接本机账号网关：${redactSecrets(msg)}`);
  }

  let payload: unknown = null;
  try {
    payload = await response.json();
  } catch {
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
    handler: async (input) => {
      const data = input.providerId
        ? await callGatewayJson(
            deps,
            `/api/api-key-providers/${encodeURIComponent(input.providerId)}`,
            { method: "PUT", body: input },
          )
        : await callGatewayJson(deps, "/api/api-key-providers", { method: "POST", body: input });
      const parsed = z.object({ provider: ApiKeyProviderPublic }).parse(data);
      await notifyProvidersChanged(deps);
      triggerCredentialSyncPush(deps, { reason: "upsert", providerId: parsed.provider.providerId });
      return parsed;
    },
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
    handler: async (input) => {
      const data = await callGatewayJson(
        deps,
        `/api/api-key-providers/${encodeURIComponent(input.providerId)}/verify`,
        { method: "POST", body: input, timeoutMs: VERIFY_TIMEOUT_MS },
      );
      return ApiKeyProviderVerifyResult.parse(data);
    },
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
