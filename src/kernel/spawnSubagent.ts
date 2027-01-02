import { SendMessageResponse } from "../shared/protocol";
import {
  parseApiKeyModelId,
  PURE_LABOR_AUTO_FULL_MODEL_ID,
  PURE_LABOR_ERROR_CODES,
  PURE_LABOR_POOL_PROVIDER_ID,
} from "../shared/contracts/apiKeyProviders";
import { resolvePureLaborDefaultsHotConfig, RolesAndPreferencesDomainSchema } from "../shared/contracts/unifiedConfig";
import { readCommittedUnifiedConfig } from "../infra/config/unifiedConfigStore";
import { setTimeout as delay } from "node:timers/promises";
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

type SpawnContext = {
  client: RemoteKernelClient;
  source: z.infer<typeof creationSource>;
  dir?: string;
  dataDir?: string;
  getUnifiedConfig?: RemoteKernelClient["getUnifiedConfig"];
};

async function defaultLaborEffort(ctx: SpawnContext) {
  const fallback = resolvePureLaborDefaultsHotConfig().primaryModel.effort;
  try {
    const dir = ctx.dir ?? ctx.dataDir;
    if (dir) return resolvePureLaborDefaultsHotConfig(readCommittedUnifiedConfig(dir).domains["roles-and-preferences"]).primaryModel.effort;
    const read = ctx.getUnifiedConfig?.bind(ctx) ?? ctx.client.getUnifiedConfig?.bind(ctx.client);
    if (!read) return fallback;
    const view = await Promise.race([
      read({ includeRevisions: false, includeGlobalRules: false }),
      delay(150, undefined, { ref: false }),
    ]);
    const domains = view?.domains as Record<string, unknown> | undefined;
    const domain = RolesAndPreferencesDomainSchema.safeParse(domains?.["roles-and-preferences"]);
    return resolvePureLaborDefaultsHotConfig(domain.data).primaryModel.effort;
  } catch {
    return fallback;
  }
}

export async function executeSpawnSubagent(
  ctx: SpawnContext,
  req: SpawnSubagentRequest,
) {
  const { task, requestId = randomUUID(), createdBy, ...creation } = req;
  const useLaborDefaults = creation.entryId === "lenny" && !creation.modelId;
  const effort = useLaborDefaults && creation.effort == null ? defaultLaborEffort(ctx) : undefined;
  let projectId = creation.projectId;
  if (creation.parentThreadId) {
    const parentDetail = await ctx.client.getThreadDetail(creation.parentThreadId);
    const parentThread = parentDetail.thread;
    if (parentThread.originKind === "sidechat") {
      if (parentThread.archived || parentThread.rolloverRetired || !parentThread.originId) {
        throw new Error("当前侧边对话已归档或无效，无法派发子代理");
      }
      const resolved = await ctx.client.request(
        `/api/bots/${encodeURIComponent(parentThread.originId)}/side-chat/resolve-parent`,
        z.object({
          parentThreadId: z.string().min(1),
          projectId: z.string().min(1),
          bindingEpoch: z.string().nullable().optional(),
        }),
        {
          method: "POST",
          body: JSON.stringify({ sideChatThreadId: creation.parentThreadId }),
        },
      );
      creation.parentThreadId = resolved.parentThreadId;
      if (!projectId) projectId = resolved.projectId;
    } else if (!projectId) {
      projectId = parentThread.projectId;
    }
  }
  if (!projectId) throw new Error("派工需要 projectId 或有效的 parentThreadId，请明确子代理所属项目");
  if (useLaborDefaults) creation.modelId = PURE_LABOR_AUTO_FULL_MODEL_ID;
  if (effort) creation.effort = await effort;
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
