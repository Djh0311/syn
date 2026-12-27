import { SendMessageResponse } from "../shared/protocol";
import {
  DEFAULT_PURE_LABOR_PRIMARY_MODEL,
  parseApiKeyModelId,
  PURE_LABOR_AUTO_FULL_MODEL_ID,
  PURE_LABOR_ERROR_CODES,
  PURE_LABOR_POOL_PROVIDER_ID,
} from "../shared/contracts/apiKeyProviders";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { creationSource, SpawnSubagentRequest } from "../shared/protocol/core";
import { RemoteHttpError, type RemoteKernelClient } from "../shared/remoteClient";
import {
  classifyPureLaborFailure,
  runPureLaborPreflightForProject,
} from "./agent/pureLaborPreflight";

export { runPureLaborPreflightForProject };

const STRUCTURED_PURE_LABOR_CODES = new Set<string>(Object.values(PURE_LABOR_ERROR_CODES));

function isPureLaborSpawnModel(modelId?: string | null): boolean {
  if (!modelId) return false;
  if (modelId === PURE_LABOR_AUTO_FULL_MODEL_ID) return true;
  const parsed = parseApiKeyModelId(modelId);
  return parsed?.providerId === PURE_LABOR_POOL_PROVIDER_ID;
}

function extractStructuredPureLaborCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const obj = error as Record<string, unknown>;
  const direct = typeof obj.code === "string" ? obj.code : undefined;
  if (direct && STRUCTURED_PURE_LABOR_CODES.has(direct)) return direct;
  const env = obj.errorEnvelope && typeof obj.errorEnvelope === "object"
    ? (obj.errorEnvelope as Record<string, unknown>)
    : undefined;
  const envCode = typeof env?.code === "string" ? env.code : undefined;
  if (envCode && STRUCTURED_PURE_LABOR_CODES.has(envCode)) return envCode;
  return undefined;
}

export async function executeSpawnSubagent(
  ctx: { client: RemoteKernelClient; source: z.infer<typeof creationSource> },
  req: SpawnSubagentRequest,
) {
  const { task, requestId = randomUUID(), createdBy, ...creation } = req;
  if (creation.entryId === "lenny" && !creation.modelId) {
    creation.modelId = PURE_LABOR_AUTO_FULL_MODEL_ID;
    creation.effort ??= DEFAULT_PURE_LABOR_PRIMARY_MODEL.effort;
  }
  let projectId = creation.projectId;
  if (!projectId && creation.parentThreadId) {
    projectId = (await ctx.client.getThreadDetail(creation.parentThreadId)).thread.projectId;
  }
  if (!projectId) throw new Error("派工需要 projectId 或有效的 parentThreadId，请明确子代理所属项目");
  // Keep creation + first send inside one kernel rollback scope. External DELETE/discard
  // are separately gated destructive actions and cannot serve as compensation.
  let result: z.infer<typeof SendMessageResponse> & { pureLabor: boolean };
  try {
    result = await ctx.client.request("/api/threads", SendMessageResponse.extend({ pureLabor: z.boolean() }), {
      method: "POST",
      body: JSON.stringify({
        ...creation, projectId,
        firstMessage: { text: task, requestId, creationSource: ctx.source, createdBy },
      }),
    });
  } catch (error) {
    const structuredCode = extractStructuredPureLaborCode(error);
    if (creation.entryId === "lenny" && (structuredCode || isPureLaborSpawnModel(creation.modelId))) {
      if (structuredCode) {
        const classified = classifyPureLaborFailure(error);
        const detail =
          (error instanceof RemoteHttpError && error.detail?.trim()) || classified.message;
        throw Object.assign(new Error(detail), {
          code: classified.code,
          category: classified.category,
          retryable: classified.retryable,
          status: classified.status,
          ...(error instanceof RemoteHttpError && error.errorEnvelope
            ? { errorEnvelope: error.errorEnvelope }
            : {}),
        });
      }
    }
    throw error;
  }
  const thread = result.thread;
  return {
    threadId: thread.threadId,
    projectId: thread.projectId,
    parentThreadId: thread.parentThreadId ?? null,
    entryId: thread.entryId,
    modelId: thread.modelId,
    effort: thread.effort ?? creation.effort,
    permissionMode: thread.permissionMode ?? thread.effectivePermissionMode,
    runId: result.runId,
    status: result.thread.status,
    pureLabor: result.pureLabor,
  };
}
