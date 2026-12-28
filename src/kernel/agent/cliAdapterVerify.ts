import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { registerRedactionSecrets } from "../../shared/redaction";
import { CliAdapterVerifyResultSchema, type CliAdapterVerifyResult, type CliAdapterVersionRef } from "../../shared/contracts/cliAdapter";
import { detectFactoryBinary } from "../acpEntries";
import { Rpc, type RpcData } from "../acpRpc";
import { withBoundedFileLock } from "../../infra/gateway/moduleStorage";
import { writePrivateAtomicSync } from "../../infra/gateway/credentialBundleOwner";
import { assertAdapterWriter, importCandidate, checkAdapterFile, type AdapterWriter } from "./cliAdapterLoader";
import { prepareGatewayFactoryCredential, resolveNativeVaultAccount, withFactorySafeArgs } from "./nativeAcpAuth";
import builtin, { readFactoryAccess } from "./adapters/factoryDefaultAdapter";

interface Credentials { accessToken?: string; organizationId?: string; apiKey?: string }
interface VerifyOptions {
  dataDir: string;
  provider: "factory";
  command?: string;
  ownGatewayUrl?: string;
  credentials?: Credentials;
  writer?: AdapterWriter;
  candidate?: CliAdapterVersionRef;
  switchActive?: boolean;
  requiredModels?: string[];
}

async function gatewayCredentials(opts: VerifyOptions): Promise<Credentials> {
  const account = await resolveNativeVaultAccount({ provider: "factory", dir: opts.dataDir, ownGatewayUrl: opts.ownGatewayUrl });
  if (!account) throw Error("缺少网关账号");
  const { prepared, factoryApiKey } = await prepareGatewayFactoryCredential(account.accountId, opts.dataDir, opts.ownGatewayUrl);
  if (factoryApiKey) return { apiKey: factoryApiKey };
  return readFactoryAccess(prepared.homeDir);
}

const stages = ["auth_session", "model_list", "heterogeneous_efforts", "live_turn"] as const;
const labels = ["隔离登录与会话创建", "主力模型清单", "跨模型档位切换及回读", "真实对话"];
const sampleIds = ["gpt-5.4-mini", "gemini-3.8-flash", "claude-haiku-5-5"];
const option = (result: RpcData, id: string) => result.configOptions?.find((o: RpcData) => o.id === id);

function publishVerifiedAdapter(opts: AdapterWriter, ref: CliAdapterVersionRef, expected: string) {
  return withBoundedFileLock(path.join(opts.dataDir, "runtime", "factory-adapter.lock"), () => {
    const { dir, manifest, file, configRev } = assertAdapterWriter(opts);
    checkAdapterFile(dir, ref);
    const row = manifest.providers.factory;
    if (JSON.stringify([dir, configRev, row]) !== expected) throw Error("验证期间适配器已切换，请重试");
    const verifiedAt = new Date().toISOString();
    const lastGood = row?.active?.sha256 === ref.sha256 ? row.lastGood : row?.active;
    manifest.providers.factory = { active: { ...ref, verifiedAt }, lastGood };
    manifest.primaryWriterMachineId = opts.machineId;
    manifest.updatedAt = verifiedAt;
    writePrivateAtomicSync(file, JSON.stringify(manifest, null, 2));
  });
}

export async function verifyCliAdapter(opts: VerifyOptions): Promise<CliAdapterVerifyResult> {
  const result: CliAdapterVerifyResult = {
    provider: opts.provider, ok: false, switched: false, modelCount: 0, sampledEfforts: [], steps: [],
    checkedAt: new Date().toISOString(), adapterFile: opts.candidate?.file, adapterSha256: opts.candidate?.sha256,
  };
  let start = Date.now();
  const pass = (detail: string) => {
    result.steps.push({ step: stages[result.steps.length], ok: true, detail, durationMs: Date.now() - start });
    start = Date.now();
  };
  let rpc: Rpc | undefined;
  let home: string | undefined;
  let failure = "适配器文件、指纹或接口校验失败";
  try {
    let adapter = builtin;
    let expected = "";
    if (opts.candidate) {
      if (!opts.writer || opts.writer.dataDir !== opts.dataDir) throw Error("缺少主写机");
      const state = assertAdapterWriter(opts.writer);
      expected = JSON.stringify([state.dir, state.configRev, state.manifest.providers.factory]);
      adapter = await importCandidate(state.dir, opts.candidate);
    } else if (opts.switchActive) throw Error("无候选版本");
    const command = opts.command ?? detectFactoryBinary();
    failure = "未找到 Factory CLI";
    if (!command) throw Error(failure);
    failure = "网关没有可用 Factory 凭据，请检查登录状态";
    const credentials = opts.credentials ?? await gatewayCredentials(opts);
    if (!credentials.accessToken && !credentials.apiKey) throw Error(failure);
    registerRedactionSecrets([credentials.accessToken ?? credentials.apiKey!]);
    home = fs.mkdtempSync(path.join(os.tmpdir(), "syn-factory-check-"));
    failure = "无法准备隔离登录环境";
    const auth = await adapter.prepareAuth({ provider: "factory", homeDir: home, ...credentials,
      authMode: credentials.apiKey ? "api-key" : "oauth" });
    const spec = adapter.buildSpawnArgs({ provider: "factory", command, args: withFactorySafeArgs(), env: auth.env });
    const env = { PATH: process.env.PATH, LANG: process.env.LANG, ...spec.env, ...auth.env,
      HOME: home, USERPROFILE: home, FACTORY_DISABLE_KEYRING: "1", FACTORY_API_KEY: auth.env.FACTORY_API_KEY ?? "" };
    let reply = "";
    failure = "启动或认证失败，请检查 CLI 与账号有效期";
    rpc = new Rpc({
      id: "factory", command, label: "Factory", installed: true, args: withFactorySafeArgs(spec.args), models: [],
      capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
    }, home, home, m => {
      if (m.id != null) rpc?.send({ id: m.id, error: { code: -32601, message: "Unsupported" } });
      const update = m.params?.update;
      if (m.method === "session/update" && update?.sessionUpdate === "agent_message_chunk" &&
          update.content?.type === "text" && typeof update.content.text === "string") reply += update.content.text;
    }, () => {}, env, true);
    const init = await rpc.init();
    result.cliVersion = init.agentInfo?.version;
    const raw = await rpc.call("session/new", { cwd: home, mcpServers: [] });
    const sessionId = raw.sessionId;
    if (typeof sessionId !== "string" || !sessionId.trim()) throw Error(failure);
    pass("隔离 HOME 登录成功，已创建 ACP 会话");

    failure = "未返回可用模型或缺少主力模型";
    const parsed = adapter.parseCatalogAndEfforts(raw, raw.models);
    const models = new Map(parsed.models.map(m => [m.modelId, m]));
    const actual = new Map<string, RpcData>(raw.models?.availableModels?.map((m: RpcData) => [m.modelId, m]));
    result.modelCount = models.size;
    const required = opts.requiredModels ?? ["claude-opus-5-6"];
    if (!models.size || required.some(id => !models.has(id) || !actual.has(id))) throw Error(failure);
    const parts = adapter.probeCacheKeyParts({ entryId: "factory", command, cliVersion: result.cliVersion,
      adapterSha: opts.candidate?.sha256 ?? "builtin", configRev: 0, accountScope: "verification" });
    failure = "探测缓存键缺少版本、指纹、配置版本或账号范围";
    if (![result.cliVersion ?? "", opts.candidate?.sha256 ?? "builtin", "0", "verification"].every(p => parts.includes(p))) throw Error(failure);
    pass("已核对主力模型，共 " + models.size + " 个模型");

    failure = "至少需要两个不同模型族且档位不同";
    const samples = sampleIds.filter(id => models.has(id) && actual.has(id));
    if (samples.length < 2) throw Error(failure);
    for (const modelId of samples) {
      failure = modelId + " 的档位与服务端不符或设置未获确认";
      const model = models.get(modelId)!;
      const declared = actual.get(modelId)?._meta?.factory;
      if (declared?.defaultReasoningEffort && model.defaultEffort !== declared.defaultReasoningEffort) throw Error(failure);
      const selected = await rpc.call("session/set_config_option", { sessionId, configId: "model", value: modelId });
      const efforts: string[] = option(selected, "reasoning_effort")?.options?.map((o: RpcData) => o.value);
      if (option(selected, "model")?.currentValue !== modelId || !efforts?.length ||
          JSON.stringify(efforts) !== JSON.stringify(model.efforts) || (model.defaultEffort && !efforts.includes(model.defaultEffort))) {
        throw Error(failure);
      }
      const value = efforts[0];
      const changed = await rpc.call("session/set_config_option", { sessionId, configId: "reasoning_effort", value });
      if (option(changed, "reasoning_effort")?.currentValue !== value) throw Error(failure);
      result.sampledEfforts.push({ modelId, efforts, defaultEffort: model.defaultEffort });
    }
    failure = "不同模型未返回异构档位";
    if (new Set(result.sampledEfforts.map(m => [...m.efforts].sort().join(","))).size < 2) throw Error(failure);
    pass("已逐模型核对并设置有效思考档位");

    failure = "未收到正常文本或对话未正常结束";
    const turn = await rpc.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "Reply only OK. Do not use tools." }] }, 60000);
    if (!/\bOK\b/i.test(reply) || turn.stopReason !== "end_turn") throw Error(failure);
    pass("收到 OK，stopReason=end_turn");
    if (opts.switchActive && opts.writer && opts.candidate) {
      failure = "发布失败，主写机、文件或当前版本已变化";
      publishVerifiedAdapter(opts.writer, opts.candidate, expected);
      result.switched = true;
    }
    result.ok = true;
  } catch (err) {
    const i = result.steps.length;
    const code = (err as { code?: unknown })?.code;
    result.reason = (labels[i] ?? "切换") + "失败：" + failure + (String(code) === "-32000" ? "（-32000）" : "");
    if (i < stages.length) result.steps.push({ step: stages[i], ok: false, detail: result.reason, durationMs: Date.now() - start });
  } finally {
    await rpc?.close().catch(() => console.warn("[Factory] 自检进程清理失败"));
    if (home) {
      try { fs.rmSync(home, { recursive: true, force: true }); }
      catch { console.warn("[Factory] 隔离目录清理失败"); }
    }
  }
  return CliAdapterVerifyResultSchema.parse(result);
}
