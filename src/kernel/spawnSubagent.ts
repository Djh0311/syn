import { SendMessageResponse } from "../shared/protocol";
import { httpError } from "./db";
import { DEFAULT_PURE_LABOR_PRIMARY_MODEL, PURE_LABOR_AUTO_FULL_MODEL_ID } from "../shared/contracts/apiKeyProviders";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { creationSource, SpawnSubagentRequest } from "../shared/protocol/core";
import type { RemoteKernelClient } from "../shared/remoteClient";

export async function executeSpawnSubagent(
  ctx: { client: RemoteKernelClient; source: z.infer<typeof creationSource> },
  req: SpawnSubagentRequest,
) {
  const { task, requestId = randomUUID(), createdBy, ...creation } = req;
  if (creation.entryId === "lenny" && !creation.modelId) {
    creation.modelId = PURE_LABOR_AUTO_FULL_MODEL_ID;
    creation.effort ??= DEFAULT_PURE_LABOR_PRIMARY_MODEL.effort;
  }
  if (ctx.source !== "user" && creation.permissionMode === "bypass") throw httpError(403, "子代理不能申请绕过审批");
  let projectId = creation.projectId;
  if (!projectId && creation.parentThreadId) {
    projectId = (await ctx.client.getThreadDetail(creation.parentThreadId)).thread.projectId;
  }
  if (!projectId) throw new Error("派工需要 projectId 或有效的 parentThreadId，请明确子代理所属项目");
  // Keep creation + first send inside one kernel rollback scope. External DELETE/discard
  // are separately gated destructive actions and cannot serve as compensation.
  const result = await ctx.client.request("/api/threads", SendMessageResponse.extend({ pureLabor: z.boolean() }), {
    method: "POST",
    body: JSON.stringify({
      ...creation, projectId,
      firstMessage: { text: task, requestId, creationSource: ctx.source, createdBy },
    }),
  });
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
