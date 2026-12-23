import { randomUUID } from "node:crypto";
import type { z } from "zod";
import type { creationSource, SpawnSubagentRequest } from "../shared/protocol/core";
import type { RemoteKernelClient } from "../shared/remoteClient";
import { isPureLaborCatalogModel } from "./gateway/modelEnablementGuard";

export async function executeSpawnSubagent(
  ctx: { client: RemoteKernelClient; source: z.infer<typeof creationSource> },
  req: SpawnSubagentRequest,
) {
  const { task, requestId = randomUUID(), createdBy, ...creation } = req;
  let projectId = creation.projectId;
  if (!projectId && creation.parentThreadId) {
    projectId = (await ctx.client.getThreadDetail(creation.parentThreadId)).thread.projectId;
  }
  if (!projectId) throw new Error("派工需要 projectId 或有效的 parentThreadId，请明确子代理所属项目");
  // POST /api/threads reuses assertNewThreadModelAllowed and validateParentThreadLink:
  // sensitive lineage, parent permissions and cycles fail closed before any task is sent.
  const thread = await ctx.client.createThread({ ...creation, projectId });
  const result = await ctx.client.sendMessage(thread.threadId, {
    text: task,
    requestId,
    creationSource: ctx.source,
    ...(createdBy ? { createdBy } : {}),
    ...(creation.workflowIds ? { workflowIds: creation.workflowIds } : {}),
  });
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
    pureLabor: isPureLaborCatalogModel(thread.modelId),
  };
}
