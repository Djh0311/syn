import { isPeerTransportFailure } from "./peerBridge";
import path from "node:path";
import { z } from "zod";
import * as P from "../shared/protocol";
import { SHARED_CAPABILITY_SPEC_MAP } from "../shared/capabilitySpecs";
import type { InvokeRemoteToolRequest } from "../shared/contracts/remoteTools";
import type { RemoteKernelClient } from "../shared/remoteClient";

// Keep this finite: shell scripts, commands, nested invocations and tools with
// arbitrary filesystem arguments cannot establish a read-only project scope.
const projectReads = new Set([
  "get_project", "get_project_git_info", "get_project_harness_plan", "list_threads",
]);
const resourceReads = new Set(["read_thread", "read_tool_logs", "read_terminal"]);

export function remoteToolError(code: string, message: string, status = 403): never {
  throw Object.assign(new Error(message), { code, status });
}

export async function remoteTargetCall<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    const status = error && typeof error === "object"
      ? (error as { status?: unknown; statusCode?: unknown }).status ??
        (error as { status?: unknown; statusCode?: unknown }).statusCode
      : undefined;
    if ((typeof status !== "number" || status >= 500) && isPeerTransportFailure(error))
      remoteToolError("REMOTE_TOOL_UNREACHABLE", "目标节点不可达，请检查连接后重试", 502);
    throw error;
  }
}

export function remoteToolBlockReason(capability: P.CapabilityDescriptor): string | undefined {
  const spec = SHARED_CAPABILITY_SPEC_MAP.get(capability.id);
  if (capability.mutating || spec?.mutating !== false) return "工具没有可信的只读实现";
  if (capability.permission !== "normal" || spec.permission !== "normal" || capability.redlineReason)
    return "目标工具权限不允许跨机调用";
  if (!projectReads.has(capability.id) && !resourceReads.has(capability.id))
    return "工具尚不支持跨机项目路径互认";
  return undefined;
}

// Older peers must supply occupancy collections; schema defaults would turn
// missing evidence into an apparently idle target.
export const RemoteToolSnapshot = P.KernelSnapshot.extend({
  tools: z.array(P.ToolRecord),
  terminals: z.array(P.TerminalDescriptor),
  bots: z.array(P.BotRecord),
});
export type RemoteToolSnapshot = z.infer<typeof RemoteToolSnapshot>;

function pathApi(value: string) {
  return /^[A-Za-z]:[\\/]/.test(value) ? path.win32 : path.posix;
}

export function canonicalToolPath(value: string): string {
  const api = pathApi(value);
  if (!value || /[\x00-\x1f\x7f]/.test(value) || !api.isAbsolute(value) ||
      value.startsWith("\\\\") || value.startsWith("//") ||
      (api === path.posix ? value.includes("\\") : /[<>:"|?*]/.test(value.slice(2))) ||
      value.split(/[\\/]/).some(part => part === "." || part === ".."))
    return remoteToolError("REMOTE_TOOL_PATH_INVALID", "跨机目录必须是无歧义的绝对路径");
  const normalized = api.normalize(value);
  if (normalized === api.parse(normalized).root)
    return remoteToolError("REMOTE_TOOL_PATH_INVALID", "不能将文件系统根目录用作跨机项目");
  return normalized.replace(/[\\/]+$/, "");
}

function relativeDirectory(root: string, directory: string): string | undefined {
  const api = pathApi(root);
  if (api !== pathApi(directory)) return undefined;
  const relative = api.relative(canonicalToolPath(root), canonicalToolPath(directory));
  if (relative === ".." || relative.startsWith(".." + api.sep) || api.isAbsolute(relative)) return undefined;
  return relative;
}

function overlaps(root: string, other: string) {
  return relativeDirectory(root, other) !== undefined || relativeDirectory(other, root) !== undefined;
}

function project(snapshot: RemoteToolSnapshot, id: string) {
  if (snapshot.stale) remoteToolError("REMOTE_TOOL_STALE", "不能使用缓存项目或占用状态派工", 409);
  const matches = snapshot.projects.filter(item => item.projectId === id);
  const found = matches[0];
  if (matches.length !== 1 || !found || found.archived || found.isSystem || found.machineId !== snapshot.machine.machineId)
    return remoteToolError("REMOTE_TOOL_PROJECT_INVALID", "两端必须选择有效的已登记项目");
  return found;
}

function assertIdle(snapshot: RemoteToolSnapshot, target: P.ProjectRecord) {
  const projects = new Set(snapshot.projects.filter(item => overlaps(target.cwd, item.cwd)).map(item => item.projectId));
  const threads = snapshot.threads.filter(thread => projects.has(thread.projectId));
  const ids = new Set(threads.map(thread => thread.threadId));
  if (threads.some(thread => !["idle", "error"].includes(thread.status) || thread.queuedCount > 0 ||
      thread.streamingOutput || thread.backgroundWaiting || thread.backgroundWait?.waiting || thread.waitingQuestion ||
      snapshot.threadRuntimeByThread?.[thread.threadId]?.backgroundWait?.waiting) ||
      snapshot.pendingApprovals.some(approval => ids.has(approval.threadId)) ||
      snapshot.bots.some(bot => (bot.status === "running" || bot.status === "maintaining") &&
        (projects.has(bot.projectId ?? "") || ids.has(bot.activeThreadId ?? ""))) ||
      snapshot.tools.some(tool => tool.status === "running" &&
        (tool.projectId === target.projectId || overlaps(target.cwd, tool.cwd))) ||
      snapshot.terminals.some(terminal => terminal.status === "running" &&
        (terminal.projectId === target.projectId || overlaps(target.cwd, terminal.cwd))))
    remoteToolError("REMOTE_TOOL_BUSY", "目标项目有运行、排队、待审批或终端占用，未派工", 409);
}

const readThreadInput = z.strictObject({
  threadId: z.string().min(1), itemId: z.string().min(1).optional(),
  around: z.number().int().min(0).max(30).optional(), userOnly: z.boolean().optional(),
  tail: z.number().int().positive().optional(), beforeItemId: z.string().min(1).optional(),
  maxChars: z.number().int().positive().optional(),
});

export function prepareRemoteToolScope(
  request: InvokeRemoteToolRequest, capability: P.CapabilityDescriptor,
  source: RemoteToolSnapshot, target: RemoteToolSnapshot,
) {
  const sourceProject = project(source, request.sourceProjectId);
  const targetProject = project(target, request.targetProjectId);
  const sourceCwd = canonicalToolPath(sourceProject.cwd);
  const targetCwd = canonicalToolPath(targetProject.cwd);
  assertIdle(target, targetProject);
  const input = { ...request.input };
  let resourceCwd = targetCwd;
  if (projectReads.has(capability.id)) {
    if (input.projectId !== undefined && input.projectId !== sourceProject.projectId && input.projectId !== targetProject.projectId)
      remoteToolError("REMOTE_TOOL_SCOPE_MISMATCH", "工具参数指向未互认的项目");
    input.projectId = targetProject.projectId;
  } else if (capability.id === "read_thread") {
    const thread = target.threads.find(item => item.threadId === input.threadId);
    if (!thread || thread.projectId !== targetProject.projectId)
      remoteToolError("REMOTE_TOOL_SCOPE_MISMATCH", "目标对话不属于互认项目");
  } else {
    const resource = capability.id === "read_tool_logs"
      ? target.tools.find(item => item.toolId === input.toolId)
      : target.terminals.find(item => item.terminalId === input.terminalId);
    if (!resource || resource.projectId !== targetProject.projectId || relativeDirectory(targetCwd, resource.cwd) === undefined)
      remoteToolError("REMOTE_TOOL_SCOPE_MISMATCH", "目标工具或终端不属于互认目录");
    resourceCwd = canonicalToolPath(resource.cwd);
  }
  const schema = capability.id === "read_thread" ? readThreadInput : SHARED_CAPABILITY_SPEC_MAP.get(capability.id)!.schema.strict();
  const parsed = schema.safeParse(input);
  if (!parsed.success) remoteToolError("REMOTE_TOOL_INPUT_INVALID", "工具参数无效，禁止额外路径、权限或转调参数", 400);
  const relative = relativeDirectory(targetCwd, resourceCwd)!;
  // Only translate a relative suffix under the two explicitly selected projects.
  // Never infer a mapping from a name, a host OS, or a caller-provided cwd.
  const sourceResourceCwd = canonicalToolPath(pathApi(sourceCwd).join(sourceCwd, ...relative.split(/[\\/]/).filter(Boolean)));
  if (relativeDirectory(sourceCwd, sourceResourceCwd) === undefined)
    remoteToolError("REMOTE_TOOL_SCOPE_MISMATCH", "映射后的目录超出来源项目");
  return {
    input: parsed.data as Record<string, unknown>, sourceProject, targetProject,
    paths: { sourceCwd, targetCwd, sourceResourceCwd, targetResourceCwd: resourceCwd },
  };
}

export async function verifyRemoteToolDirectories(
  source: RemoteKernelClient, target: RemoteKernelClient, paths: ReturnType<typeof prepareRemoteToolScope>["paths"],
) {
  const checks = [
    [source, paths.sourceCwd], [target, paths.targetCwd],
    [source, paths.sourceResourceCwd], [target, paths.targetResourceCwd],
  ] as const;
  await Promise.all(checks.filter((check, index) => checks.findIndex(other => other[0] === check[0] && other[1] === check[1]) === index)
    .map(async ([client, directory]) => {
      const actual = await (client === target
        ? remoteTargetCall(() => client.listDirs(directory, AbortSignal.timeout(5000)))
        : client.listDirs(directory, AbortSignal.timeout(5000)));
      if (canonicalToolPath(actual.path) !== directory)
        remoteToolError("REMOTE_TOOL_PATH_CHANGED", "目录真实路径与登记路径不符，请重新互认", 409);
    }));
}
