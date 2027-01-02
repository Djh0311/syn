import { randomUUID } from "node:crypto";
import fs from "node:fs";
import {
  PURE_LABOR_AUTO_MODEL_ID,
  PURE_LABOR_POOL_PROVIDER_ID,
  parseApiKeyModelId,
} from "../../shared/contracts/apiKeyProviders";
import type { ManualSelectedApiKeyTarget } from "../../shared/contracts/paidBillingPolicy";
import { splitLegacyModelEffort } from "../../shared/modelIdentity";
import { pureLaborRequestPolicy } from "./pureLaborProxyPolicy";
import { evaluateProjectSensitivity } from "../../shared/projectSensitivity";
import type { ThreadRecord } from "../../shared/protocol";
import type { Entry } from "../acpEntries";
import type { Rpc, RpcData } from "../acpRpc";
import { httpError } from "../db";
import { isPureLaborCatalogModel } from "../gateway/modelEnablementGuard";
import { startLennySessionProxy, type ActiveTurnTrace, type LennySessionProxy } from "./lennySessionProxy";
import { newIsolatedCodexSession, resolvePureLaborContainerDefaults, startIsolatedCodex } from "./pureLaborIsolation";
import { runPureLaborPreflightForProject } from "./pureLaborPreflight";
import { reservePureLaborWorkspace } from "./pureLaborReviewStore";
export { closeAndReviewPureLaborWorkspace, finishPureLaborReview, hasPureLaborWorkspace } from "./pureLaborReviewStore";
import { isThreadSensitive } from "./sensitiveReferenceGuard";
import type { EngineHost } from "./types";

type SessionOptions = {
  host: EngineHost;
  thread: ThreadRecord;
  entry: Entry;
  cwd: string;
  getActiveTurn: () => ActiveTurnTrace | undefined;
  receive: (message: RpcData) => void;
  onExit: () => void;
};
export function isPureLaborThreadModel(dir: string, thread: Pick<ThreadRecord, "modelId">, entry: Entry) {
  const modelId = thread.modelId ?? entry.defaultModelId;
  return Boolean(modelId && (isPureLaborCatalogModel(modelId, dir) ||
    isPureLaborCatalogModel(modelId, { matchedModel: entry.models.find(model => model.modelId === modelId) })));
}

export const PURE_LABOR_IDLE_TTL_MS = 120_000;

export class PureLaborSession {
  private readonly token = randomUUID();
  private relay?: LennySessionProxy;
  private worker?: Awaited<ReturnType<typeof startIsolatedCodex>>;
  private workspace?: Awaited<ReturnType<typeof reservePureLaborWorkspace>>;
  private starting?: Promise<Rpc>;
  private stopping?: Promise<void>;
  private closed = false;
  private activePolicy?: ReturnType<PureLaborSession["policy"]>;
  private readOnly?: boolean;
  private requestedEffort?: string | null;
  private pendingManualTarget?: ManualSelectedApiKeyTarget;

  constructor(private readonly options: SessionOptions) {}

  get idle() { return !this.activePolicy; }
  get child() { return this.worker?.rpc.child; }
  getTurnGatewayReceipts(turnId: string) { return this.relay?.getTurnReceipts(turnId) ?? []; }

  matchesPermissions(thread: ThreadRecord) {
    return this.readOnly === undefined || this.readOnly === (thread.effectivePermissionMode === "ask");
  }

  private blocked() {
    const { host, thread, cwd, entry } = this.options;
    const kbDir = host.meta.safeSettings?.()?.kbDir;
    const physicalKbDir = kbDir && fs.existsSync(kbDir) ? fs.realpathSync(kbDir) : kbDir;
    const project = host.db.project(thread.projectId);
    const paths = new Set([cwd, fs.realpathSync(cwd), project.cwd, fs.realpathSync(project.cwd)]);
    return !isPureLaborThreadModel(host.dir, host.meta.thread(host.db.thread(thread.threadId)), entry) ||
      isThreadSensitive(host, thread.threadId) || (this.workspace !== undefined && !this.workspace.coversKnowledgeBase(kbDir)) ||
      [...paths].some(projectCwd => evaluateProjectSensitivity({ dataDir: host.dir, projectName: project.name, projectCwd, kbDir: physicalKbDir }).sensitive);
  }

  setResolvedEffort(effort: string | undefined) { this.requestedEffort = effort ?? null; }
  setManualSelectedTarget(target: ManualSelectedApiKeyTarget | undefined) { this.pendingManualTarget = target; }

  private policy() {
    const { host, thread, entry } = this.options;
    const current = host.meta.thread(host.db.thread(thread.threadId));
    const effort = this.requestedEffort === undefined ? current.effort ?? undefined : this.requestedEffort;
    return pureLaborRequestPolicy(current.modelId ?? entry.defaultModelId ?? "", effort, this.token);
  }

  private async start(): Promise<Rpc> {
    const { host, thread, cwd, getActiveTurn, receive, onExit } = this.options;
    if (this.closed || this.blocked()) throw httpError(403, "当前对话未授权苦力 Codex");
    const url = new URL(host.getOwnGatewayUrl() ?? "http://127.0.0.1:3460");
    if (!["127.0.0.1", "[::1]", "localhost"].includes(url.hostname) || url.username || url.password) {
      throw httpError(503, "苦力 Codex 需要本机账号网关");
    }
    const project = host.db.project(thread.projectId);
    const kbDir = host.meta.safeSettings?.()?.kbDir;
    const currentThread = host.meta.thread(host.db.thread(thread.threadId));
    const parsedTarget = parseApiKeyModelId(
      splitLegacyModelEffort(currentThread.modelId ?? this.options.entry.defaultModelId ?? "").modelId,
    );
    const activeManualTarget = getActiveTurn()?.manualSelectedTarget ?? this.pendingManualTarget;
    const isManualConcreteTarget = Boolean(
      parsedTarget &&
        parsedTarget.providerId !== PURE_LABOR_POOL_PROVIDER_ID &&
        activeManualTarget &&
        activeManualTarget.providerId.trim().toLowerCase() === parsedTarget.providerId &&
        activeManualTarget.upstreamModelId.trim().toLowerCase() === parsedTarget.modelId.toLowerCase(),
    );
    await runPureLaborPreflightForProject({
      projectDir: cwd,
      projectName: project.name,
      dataDir: host.dir,
      kbDir,
      checkSandbox: true,
      checkProviderPool: true,
      ...(isManualConcreteTarget && parsedTarget
        ? {
            targetProviderId: parsedTarget.providerId,
            targetModelId: parsedTarget.modelId,
            isManualTarget: true,
          }
        : {}),
    });
    const policy = this.policy();
    const readOnly = this.readOnly = host.meta.thread(thread).effectivePermissionMode === "ask";
    this.relay = await startLennySessionProxy(url.toString(), {
      sessionId: `pl-${this.token}`,
      threadId: thread.threadId,
      isSensitiveProject: () => this.closed || this.blocked() || (!readOnly && host.meta.thread(host.db.thread(thread.threadId)).effectivePermissionMode === "ask"),
      getActiveTrace: getActiveTurn,
      pureLabor: () => this.activePolicy ?? policy,
    });
    if (this.closed) throw httpError(409, "苦力 Codex 已停止");
    const workspace = this.workspace = await reservePureLaborWorkspace(
      host.dir, thread.threadId, cwd, () => this.close(), kbDir,
    );
    try {
      if (this.closed || this.blocked()) throw httpError(403, "当前对话未授权苦力 Codex");
      const primary = resolvePureLaborContainerDefaults(host.dir);
      this.worker = await startIsolatedCodex({
        workspaceDir: workspace.dir,
        containerName: workspace.containerName,
        beforeCreate: workspace.beforeCreate,
        onStartupStopped: workspace.workerStopped,
        dataDir: host.dir,
        relayOrigin: this.relay.origin,
        token: this.token,
        model: policy.cliModel === PURE_LABOR_AUTO_MODEL_ID ? primary.modelId : policy.cliModel,
        effort: policy.effort ?? (policy.cliModel === PURE_LABOR_AUTO_MODEL_ID ? primary.effort : ""),
        readOnly,
        receive: message => {
          const update = message.params?.update?.sessionUpdate;
          if (!["current_mode_update", "config_option_update", "config_options_update"].includes(update)) receive(message);
        },
        onExit,
      });
      return this.worker.rpc;
    } catch (error) {
      await workspace.startFailed();
      throw error;
    }
  }

  async init() {
    const rpc = await (this.starting ??= this.start());
    return rpc.init();
  }

  async call(method: string, params: RpcData, timeout?: number) {
    if (this.closed) throw httpError(409, "苦力 Codex 已停止，工作副本待审阅");
    const rpc = await (this.starting ??= this.start());
    if (method === "session/new") return newIsolatedCodexSession(rpc, timeout);
    if (method === "session/set_mode" || method === "session/set_config_option") {
      throw httpError(403, "苦力 Codex 的内部设置由隔离环境和账号网关控制");
    }
    if (method === "session/load" || method === "session/resume") throw httpError(409, "无法把其他入口的会话载入苦力 Codex");
    if (method !== "session/prompt") return rpc.call(method, params, timeout);
    this.activePolicy = this.policy();
    try {
      return await rpc.call(method, params, timeout);
    } finally {
      this.activePolicy = undefined;
    }
  }

  send(message: RpcData) { this.worker?.rpc.send(message); }

  close() {
    this.closed = true;
    return (this.stopping ??= (async () => {
      await this.starting?.catch(() => undefined);
      await this.relay?.close();
      if (this.worker) {
        await this.worker.close();
        try { await this.worker.rpc.close(); }
        finally { await this.workspace?.workerStopped(); }
      }
    })().catch(error => {
      this.stopping = undefined;
      throw error;
    }));
  }
}
