import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { formatApiKeyModelId, parseApiKeyModelId } from "../../shared/contracts/apiKeyProviders";
import { normalizeEffortLevel, splitLegacyModelEffort } from "../../shared/modelIdentity";
import { httpError } from "../db";

export interface PureLaborProxyPolicy {
  token: string;
  modelId: string;
  effort?: string;
}

export function pureLaborRequestPolicy(rawModel: string, effort: string | null | undefined, token: string) {
  const selected = splitLegacyModelEffort(rawModel);
  const model = parseApiKeyModelId(selected.modelId);
  const requested = effort === null ? undefined : effort ?? selected.effort;
  const normalized = normalizeEffortLevel(requested);
  if (!model || (requested && (!normalized || !["low", "medium", "high", "xhigh"].includes(normalized)))) {
    throw httpError(409, "苦力 Codex 无法使用所选模型或思考档位");
  }
  return { modelId: formatApiKeyModelId(model.providerId, model.modelId), cliModel: model.modelId, effort: normalized, token };
}

export const PURE_LABOR_REQUEST_MAX = 16 * 1024 * 1024;

function reject(res: ServerResponse, status: number, message: string) {
  res.writeHead(status, { "content-type": "application/json", connection: "close" });
  res.end(JSON.stringify({ error: { message } }));
}

function authorized(value: string | undefined, token: string) {
  if (!value || !token) return false;
  const expected = Buffer.from("Bearer " + token);
  const supplied = Buffer.from(value);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

const ALLOWED_RESPONSE_FIELDS = ["input", "instructions", "stream", "text", "include", "max_output_tokens", "parallel_tool_calls"];

export async function guardPureLaborProxyRequest(
  req: IncomingMessage,
  res: ServerResponse,
  policy: PureLaborProxyPolicy,
  hasTurn: () => boolean,
  isSensitive: () => boolean,
): Promise<string | undefined> {
  if (!authorized(req.headers.authorization, policy.token)) {
    reject(res, 401, "Invalid labor relay credential");
    return;
  }
  if (req.method !== "POST" || req.url !== "/v1/responses") {
    reject(res, 404, "Labor relay only exposes Responses");
    return;
  }
  if (!hasTurn() || isSensitive()) {
    reject(res, 403, "当前对话未授权苦力请求");
    return;
  }
  try {
    const chunks: Buffer[] = [];
    let count = 0;
    for await (const value of req) {
      const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
      count += chunk.length;
      if (count > PURE_LABOR_REQUEST_MAX) {
        reject(res, 413, "Labor relay request exceeds limit");
        return;
      }
      chunks.push(chunk);
    }
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("Invalid request");
    if (isSensitive()) {
      reject(res, 403, "当前对话未授权苦力请求");
      return;
    }
    const input = value as Record<string, unknown>;
    const body = Object.fromEntries(ALLOWED_RESPONSE_FIELDS.filter(key => Object.hasOwn(input, key)).map(key => [key, input[key]]));
    if (Array.isArray(input.tools)) {
      body.tools = input.tools.filter(tool => tool?.type === "function" || tool?.type === "custom");
    }
    if (typeof input.tool_choice === "string" && ["auto", "required", "none"].includes(input.tool_choice)) body.tool_choice = input.tool_choice;
    const summary = (input.reasoning as Record<string, unknown> | undefined)?.summary;
    const reasoning = {
      ...(policy.effort ? { effort: policy.effort } : {}),
      ...(typeof summary === "string" && ["auto", "concise", "detailed"].includes(summary) ? { summary } : {}),
    };
    if (Object.keys(reasoning).length) body.reasoning = reasoning;
    return JSON.stringify({ ...body, model: policy.modelId, store: false });
  } catch {
    if (!res.destroyed) reject(res, 400, "Invalid Responses request");
    return;
  }
}
