import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { ManusClient, ManusClientError } from "../../infra/manus/manusClient";
import { ManusSecretStore, ManusSecretStoreError, normalizeManusBaseUrl } from "../../infra/manus/manusSecretStore";
import {
  MANUS_DEFAULT_BASE_URL,
  ManusConfigSetInput,
  ManusDownloadInput,
  ManusStatusOutput,
  ManusSubmitOutput,
  ManusReplyInput,
  ManusStatusInput,
  ManusSubmitInput,
  ManusTasksListInput,
} from "../../shared/contracts/manus";
import type { CapabilityDefinition, InvocationContext } from "../capabilityRegistry";
import type { MachineNodeConfig } from "../../shared/protocol";
import { doctorOrigin, RemoteKernelClient } from "../../shared/remoteClient";
import { httpError } from "../db";
import type { ManusResults, ManusResultTarget } from "./manusResults";

export interface RegisterManusCapabilitiesDeps {
  dir: string;
  definitions: CapabilityDefinition[];
  getProjectRoots: () => string[];
  fetchImpl?: typeof fetch;
  now?: () => Date;
  results?: ManusResults;
  getNodes?: () => MachineNodeConfig[];
  getThreadCwd?: (threadId: string) => string | undefined;
}

function pushDef<S extends z.ZodType, R>(defs: CapabilityDefinition[], def: CapabilityDefinition<S, R>): void {
  defs.push(def as unknown as CapabilityDefinition);
}

function toKernelError(err: unknown): Error {
  if (err instanceof ManusClientError || err instanceof ManusSecretStoreError) {
    return Object.assign(httpError(err.statusCode, err.message), { statusCode: err.statusCode, code: err.code });
  }
  return err instanceof Error ? err : new Error(String(err));
}

async function guarded<T>(fn: () => Promise<T> | T): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw toKernelError(err);
  }
}

const OriginBindingSchema = z.object({
  version: z.literal(1),
  origin: z.string().min(1),
});

function readOriginBinding(bindingPath: string): { origin: string } | undefined {
  try {
    if (!fs.existsSync(bindingPath)) return undefined;
    const parsed = OriginBindingSchema.parse(JSON.parse(fs.readFileSync(bindingPath, "utf8")));
    return { origin: parsed.origin };
  } catch {
    return undefined;
  }
}

export function registerManusCapabilities(deps: RegisterManusCapabilitiesDeps) {
  const secretStore = new ManusSecretStore(deps.dir, { now: deps.now });
  const bindingPath = path.join(path.resolve(deps.dir), "modules", "manus-origin-binding.json");
  const officialOrigin = new URL(MANUS_DEFAULT_BASE_URL).origin;
  const trustedOrigin = (boundOrigin?: string) => boundOrigin ?? readOriginBinding(bindingPath)?.origin ?? officialOrigin;
  const baseFetch = deps.fetchImpl ?? globalThis.fetch;
  const assertOriginBound = () => {
    const cfg = secretStore.getClientConfig();
    if (!cfg.apiKey) return;
    const reqOrigin = new URL(normalizeManusBaseUrl(cfg.baseUrl)).origin;
    const allowed = trustedOrigin(cfg.boundOrigin);
    if (reqOrigin !== allowed) {
      throw new ManusClientError(
        `拒绝将已保存的 Manus API Key 发往未绑定主机 (${reqOrigin} !== ${allowed})，请重新配置 API Key`,
        403,
        "MANUS_ORIGIN_MISMATCH",
      );
    }
  };
  const guardedFetch: typeof fetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    if (headers.has("API_KEY")) {
      const targetUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const reqOrigin = new URL(targetUrl).origin;
      const config = secretStore.getClientConfig();
      const allowed = trustedOrigin(config.boundOrigin);
      if (reqOrigin !== allowed || headers.get("API_KEY") !== config.apiKey) {
        throw new ManusClientError(
          "Manus 请求的凭据或服务主机与当前绑定不符，请重新配置或重试",
          403,
          "MANUS_ORIGIN_MISMATCH",
        );
      }
    }
    return baseFetch(input, init);
  };
  const client = new ManusClient({
    dataDir: deps.dir,
    secretStore,
    fetchImpl: guardedFetch,
    now: deps.now,
  });
  function getConnectionId(expected?: string) {
    assertOriginBound();
    const { connectionId } = secretStore.getClientConfig();
    if (expected && connectionId !== expected) {
      throw new ManusClientError("Manus 任务绑定的连接已变更", 409, "MANUS_CONNECTION_CHANGED");
    }
    return connectionId;
  }

  function source(invocation: InvocationContext) {
    const proof = invocation.manusOriginProof;
    if (proof === undefined) return;
    const origin = deps.results?.verify(proof);
    if (!origin) throw new ManusClientError("Manus 原对话来源不可验证", 403, "MANUS_ORIGIN_UNVERIFIED");
    return origin;
  }

  function trackReturn(
    origin: NonNullable<ReturnType<typeof source>>,
    connectionId: string,
    result: ManusSubmitOutput,
    target?: ManusResultTarget,
  ): ManusSubmitOutput {
    try {
      deps.results?.accept(origin, connectionId, result.task, target);
      return result;
    } catch {
      return { ...result, returnTrackingError: "任务已提交，回传登记失败。可以按任务编号查询结果。" };
    }
  }

  function peer(origin: string, nodeId?: string) {
    const matches = deps.getNodes?.().filter((row) => !row.isLocal && row.token &&
      (!nodeId || row.nodeId === nodeId) && doctorOrigin(row.baseUrl) === origin);
    const node = matches?.length === 1 ? matches[0] : undefined;
    if (!node) throw new ManusClientError("Manus 执行节点未配对或地址已变更", 403, "MANUS_PEER_UNAVAILABLE");
    const target: ManusResultTarget = { origin, nodeId: node.nodeId };
    return { target, client: new RemoteKernelClient(origin, { token: node.token, defaultTimeoutMs: 40_000 }) };
  }

  const start = () => deps.results?.start(async (row) => {
    if (!row.target) {
      getConnectionId(row.connectionId);
      return (await client.getTaskStatus({ taskId: row.taskId, refresh: true }, row.connectionId)).task;
    }
    const remote = peer(row.target.origin, row.target.nodeId);
    const response = await remote.client.invokeCapability("manus_status", { taskId: row.taskId, refresh: true }, {
      manusConnection: row.connectionId,
    });
    const checked = ManusStatusOutput.extend({ connectionId: z.literal(row.connectionId) }).parse(response.result);
    return checked.task;
  });

  pushDef(deps.definitions, {
    id: "manus_submit",
    moduleId: "toolbox",
    title: "提交 Manus 异步任务",
    description: "提交 Manus 异步任务。在会话中使用内置 syn 的 invoke_capability 或 syn manus submit，结果会自动回传原对话。",
    inputSchema: ManusSubmitInput,
    permission: "normal",
    mutating: true,
    evaluatePolicy: (_input, invocation) => {
      const origin = source(invocation);
      if (invocation.manusTargetOrigin !== undefined && !origin) {
        throw new ManusClientError("指定 Manus 执行节点时需要可验证的原对话来源", 403, "MANUS_ORIGIN_UNVERIFIED");
      }
      if (!origin && invocation.manusConnection === undefined) return;
      return { bind: {
        origin: origin ?? null,
        target: invocation.manusTargetOrigin ?? null,
        nodeId: invocation.manusTargetNode ?? null,
        connectionId: invocation.manusConnection ?? null,
      } };
    },
    handler: (input, invocation) =>
      guarded(async () => {
        const origin = source(invocation);
        if (invocation.manusTargetOrigin && origin) {
          const remote = peer(invocation.manusTargetOrigin, invocation.manusTargetNode);
          const config = await remote.client.invokeCapability("manus_config_get", {}, { manusConnection: "inspect" });
          const ready = z.object({ connectionId: z.string().min(1) }).safeParse(config.result);
          if (!ready.success) {
            throw new ManusClientError("目标节点需要配置 Manus 并支持任务回传", 409, "MANUS_PEER_NOT_READY");
          }
          const { connectionId } = ready.data;
          const response = await remote.client.invokeCapability("manus_submit", input, {
            manusConnection: connectionId, idempotencyKey: invocation.idempotencyKey,
          });
          const submitted = ManusSubmitOutput.parse(response.result);
          return trackReturn(origin, connectionId, submitted, remote.target);
        }
        const connectionId = getConnectionId(invocation.manusConnection);
        const submitted = await client.submitTask(input, connectionId);
        return origin && connectionId ? trackReturn(origin, connectionId, submitted) : submitted;
      }),
    summarize: (input, result) => `提交 Manus 任务 ${result.task.taskId}：${input.title ?? result.task.promptSummary}`,
  });

  pushDef(deps.definitions, {
    id: "manus_status",
    moduleId: "toolbox",
    title: "查询 Manus 任务状态",
    description: "查询 Manus 云端异步任务最新状态、文本结果与产物清单，并同步本地账本",
    inputSchema: ManusStatusInput,
    permission: "normal",
    mutating: false,
    handler: (input, invocation) =>
      guarded(async () => {
        if (invocation.manusConnection) {
          getConnectionId(invocation.manusConnection);
          const status = await client.getTaskStatus({ ...input, refresh: true }, invocation.manusConnection);
          return { ...status, connectionId: invocation.manusConnection };
        }
        if (input.refresh !== false) assertOriginBound();
        return client.getTaskStatus(input);
      }),
    summarize: (_input, result) => `查询 Manus 任务 ${result.task.taskId}（${result.task.status}）`,
  });

  pushDef(deps.definitions, {
    id: "manus_reply",
    moduleId: "toolbox",
    title: "回复 Manus 任务追问",
    description: "向等待输入或进行中的 Manus 异步任务发送追问/补充指令",
    inputSchema: ManusReplyInput,
    permission: "normal",
    mutating: true,
    handler: (input) =>
      guarded(() => {
        assertOriginBound();
        return client.replyTask(input);
      }),
    summarize: (input) => `回复 Manus 任务 ${input.taskId}`,
  });

  pushDef(deps.definitions, {
    id: "manus_download",
    moduleId: "toolbox",
    title: "下载 Manus 任务产物",
    description: "下载 Manus 任务产物至已登记项目目录或受控 manus-outputs/<taskId>/ 目录",
    inputSchema: ManusDownloadInput,
    permission: "normal",
    mutating: true,
    handler: (input, invocation) => guarded(() => {
      assertOriginBound();
      let targetDir = input.targetDir;
      const origin = source(invocation);
      const cwd = origin && deps.getThreadCwd?.(origin.threadId);
      if (targetDir && !path.isAbsolute(targetDir)) {
        if (path.posix.isAbsolute(targetDir) || path.win32.isAbsolute(targetDir)) {
          throw new ManusClientError("指定的下载目录不属于执行节点的路径格式", 400, "MANUS_INCOMPATIBLE_TARGET_PATH");
        }
        if (!cwd) throw new ManusClientError("相对下载目录需要原对话的工作目录，请提供绝对路径", 400, "MANUS_RELATIVE_TARGET_WITHOUT_CWD");
        targetDir = path.resolve(cwd, targetDir);
      }
      const allowedProjectRoots = cwd ? [...deps.getProjectRoots(), cwd] : deps.getProjectRoots();
      return client.downloadTaskArtifacts({ ...input, targetDir, allowedProjectRoots });
    }),
    summarize: (input, result) =>
      `下载 Manus 任务 ${input.taskId} 产物 ${result.files.length} 个至 ${result.targetDir}`,
  });

  pushDef(deps.definitions, {
    id: "manus_config_get",
    moduleId: "toolbox",
    title: "读取 Manus 配置状态",
    description: "查看 Manus API Key 配置状态（仅返回脱敏 hint，不回传明文）与 Base URL",
    inputSchema: z.object({}),
    permission: "normal",
    mutating: false,
    handler: (_input, invocation) => guarded(() => invocation.manusConnection === "inspect"
      ? { ...secretStore.getStatus(), connectionId: getConnectionId() }
      : secretStore.getStatus()),
  });

  pushDef(deps.definitions, {
    id: "manus_config_set",
    moduleId: "toolbox",
    title: "保存 Manus 配置",
    description: "加密存储 Manus API Key 至本机受保护密钥文件（0600）或更新 Base URL",
    inputSchema: ManusConfigSetInput,
    permission: "normal",
    mutating: true,
    ephemeral: true,
    evaluatePolicy: (_input, invocation) => {
      const authCaller = invocation.authCaller?.trim().toLowerCase();
      if (authCaller !== undefined) {
        if (!["desktop", "desktop_ui", "main"].includes(authCaller)) {
          throw httpError(403, "仅桌面本人或主会话可修改 Manus 配置", { statusCode: 403, code: "FORBIDDEN" });
        }
        return undefined;
      }
      const rawCaller = invocation.caller.trim().toLowerCase();
      if (["cli", "remote", "legacy", "subagent", "schedule", "bot", "mcp", "feishu", "room"].includes(rawCaller)) {
        throw httpError(403, "仅桌面本人或主会话可修改 Manus 配置", { statusCode: 403, code: "FORBIDDEN" });
      }
      return undefined;
    },
    handler: (input) =>
      guarded(() => {
        const parsed = ManusConfigSetInput.parse(input);
        const current = secretStore.getClientConfig();
        if (parsed.clearKey) return secretStore.updateConfig(parsed);
        const boundOrigin = trustedOrigin(current.boundOrigin);
        const nextBaseUrl = parsed.baseUrl !== undefined ? normalizeManusBaseUrl(parsed.baseUrl) : current.baseUrl;
        const nextOrigin = new URL(nextBaseUrl).origin;
        const hasExplicitKey = Boolean(parsed.apiKey?.trim());
        if (current.status.configured && !hasExplicitKey && nextOrigin !== boundOrigin) {
          throw Object.assign(
            httpError(
              400,
              `变更 Manus 服务主机（origin 从 ${boundOrigin} 变更为 ${nextOrigin}）时，必须显式重新提供 API Key 或先 clearKey，禁止将已保存密钥发往新主机`,
            ),
            { statusCode: 400, code: "MANUS_ORIGIN_CHANGE_REQUIRES_KEY" },
          );
        }
        return secretStore.updateConfig(parsed, { boundOrigin: nextOrigin });
      }),
    summarize: (input) =>
      input.clearKey
        ? "清除 Manus API Key"
        : input.apiKey
          ? "更新 Manus API Key 与连接配置"
          : "更新 Manus Base URL",
  });

  pushDef(deps.definitions, {
    id: "manus_config_test",
    moduleId: "toolbox",
    title: "测试 Manus 连通性",
    description: "使用本机已加密保存的 Manus API Key 探测远端 API 连通性",
    inputSchema: z.object({}),
    permission: "normal",
    mutating: false,
    handler: () =>
      guarded(() => {
        assertOriginBound();
        return client.testConnection();
      }),
  });

  pushDef(deps.definitions, {
    id: "manus_tasks_list",
    moduleId: "toolbox",
    title: "列出 Manus 任务账本",
    description: "读取本机有界 Manus 异步任务账本列表与裁剪摘要",
    inputSchema: ManusTasksListInput,
    permission: "normal",
    mutating: false,
    handler: (input) => guarded(() => client.listTasks(input)),
  });
  return { start, stop: () => deps.results?.stop() };
}
