import {
  ApiKeyProviderVerifyResult,
  type ApiKeyProviderModel,
  type ApiKeyProviderPublic,
  type ApiKeyProviderUpsertInput,
  type ApiKeyProviderVerifyInput,
} from "../../shared/contracts/apiKeyProviders";
import { client, invokeCapability, WorkbenchInputError } from "./workbenchStore";

export async function saveApiKeyProvider(nodeId: string, input: ApiKeyProviderUpsertInput) {
  const response = await invokeCapability(nodeId, "gateway_apikey_provider_upsert", input);
  const saved = (response.result as { provider?: ApiKeyProviderPublic } | undefined)?.provider;
  if (!saved?.providerId || (input.providerId && saved.providerId !== input.providerId) || !Array.isArray(saved.models)) {
    throw new WorkbenchInputError("没有收到当前 API Key 渠道的保存结果");
  }
  return saved;
}

export function saveProviderSettings(
  nodeId: string,
  provider: ApiKeyProviderPublic,
  patch: { enabled?: boolean; models?: ApiKeyProviderModel[] },
) {
  const {
    providerId,
    displayName,
    baseUrl,
    enabled,
    group,
    autoRotate,
    urgencyTier,
    requiresNonUsNode,
    skipReason,
    defaultHeaders,
    updatedAt,
  } = provider;
  return saveApiKeyProvider(nodeId, {
    providerId,
    displayName,
    baseUrl,
    enabled,
    ...(group ? { group } : {}),
    ...(autoRotate !== undefined ? { autoRotate } : {}),
    ...(urgencyTier ? { urgencyTier } : {}),
    ...(requiresNonUsNode !== undefined ? { requiresNonUsNode } : {}),
    ...(skipReason ? { skipReason } : {}),
    ...(defaultHeaders ? { defaultHeaders } : {}),
    expectedUpdatedAt: updatedAt,
    ...patch,
  });
}

export async function verifyApiKeyProvider(
  nodeId: string,
  input: ApiKeyProviderVerifyInput,
): Promise<ApiKeyProviderVerifyResult> {
  const providerId = input.providerId.trim();
  return client(nodeId).request(
    `/api/gateway/api-key-providers/${encodeURIComponent(providerId)}/verify`,
    ApiKeyProviderVerifyResult,
    {
      method: "POST",
      headers: { "x-syn-desktop-ui": "1" },
      body: JSON.stringify(input),
    },
  );
}
