import { z } from "zod";

const name = z.string().trim().min(1).max(200);

export const QueryRemoteToolsRequest = z.strictObject({
  targetNode: name.describe("已配对目标的节点 ID 或名称"),
  name: name.describe("目标工具的名称或名称片段"),
});

export const InvokeRemoteToolRequest = QueryRemoteToolsRequest.extend({
  sourceProjectId: name.describe("本机已登记项目，作为路径映射的来源"),
  targetProjectId: name.describe("目标机已登记项目，作为路径映射的目标"),
  input: z.record(z.string(), z.unknown()).default({}),
});

export type QueryRemoteToolsRequest = z.infer<typeof QueryRemoteToolsRequest>;
export type InvokeRemoteToolRequest = z.infer<typeof InvokeRemoteToolRequest>;
