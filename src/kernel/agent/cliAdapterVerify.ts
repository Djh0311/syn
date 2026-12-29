import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readCommittedUnifiedConfig } from "../../infra/config/unifiedConfigStore";
import { resolveCliAdaptersHotConfig } from "../../shared/contracts/unifiedConfig";
import { registerRedactionSecrets } from "../../shared/redaction";
import { CliAdapterVerifyResultSchema, type CliAdapterCatalogModel, type CliAdapterVerifyResult, type CliAdapterVersionRef } from "../../shared/contracts/cliAdapter";
import { detectFactoryBinary } from "../acpEntries";
import { Rpc, type RpcData } from "../acpRpc";
import { withBoundedFileLock } from "../../infra/gateway/moduleStorage";
import { writePrivateAtomicSync } from "../../infra/gateway/credentialBundleOwner";
import { CliAdapterProviderSchema, loadCliAdapter, assertAdapterWriter, importCandidate, checkAdapterFile, type AdapterWriter } from "./cliAdapterLoader";
import { prepareGatewayFactoryCredential, resolveNativeVaultAccount, withFactorySafeArgs } from "./nativeAcpAuth";
import builtin, { readFactoryAccess } from "./adapters/factoryDefaultAdapter";

interface Credentials { accessToken?: string; organizationId?: string; apiKey?: string }
interface VerifyOptions {
  dataDir: string;
  provider: string;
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
function selectEffortSamples(models: CliAdapterCatalogModel[]): string[] {
  const remaining = models.filter(m => m.efforts?.length);
  const families = new Set<string>();
  const sets = new Set<string>();
  const samples: string[] = [];
  const family = (m: CliAdapterCatalogModel) =>
    (m.familyId || m.familyName || m.vendor || m.modelId.split(/[-_./:]/)[0]).toLowerCase();
  const signature = (m: CliAdapterCatalogModel) => [...new Set(m.efforts)].sort().join(",");
  const score = (m: CliAdapterCatalogModel) =>
    (sets.has(signature(m)) ? 0 : 4) + (families.has(family(m)) ? 0 : 2) +
    (/mini|flash|haiku|lite|fast|nano|small/i.test(m.modelId + " " + m.name) ? 1 : 0);
  while (remaining.length && samples.length < 3) {
    const best = remaining.reduce((a, b) => score(b) > score(a) ? b : a);
    if (sets.has(signature(best))) break;
    remaining.splice(remaining.indexOf(best), 1);
    samples.push(best.modelId);
    sets.add(signature(best));
    families.add(family(best));
  }
  // The final selected model also serves the live turn. Leave the preferred light sample last.
  return samples.reverse();
}

const option = (result: RpcData, id: string) => result.configOptions?.find((o: RpcData) => o.id === id);

function publishVerifiedAdapter(opts: AdapterWriter, provider: string, ref: CliAdapterVersionRef, expected: string) {
  // All providers update one manifest. Share the original lock with older writers.
  return withBoundedFileLock(path.join(opts.dataDir, "runtime", "factory-adapter.lock"), () => {
    const { dir, manifest, file, configRev } = assertAdapterWriter(opts, provider);
    checkAdapterFile(dir, ref);
    const row = manifest.providers[provider];
    if (JSON.stringify([dir, configRev, row]) !== expected) throw Error("验证期间适配器已切换，请重试");
    const verifiedAt = new Date().toISOString();
    const lastGood = row?.active?.sha256 === ref.sha256 ? row.lastGood : row?.active;
    manifest.providers[provider] = { active: { ...ref, verifiedAt }, lastGood };
    manifest.primaryWriterMachineId = opts.machineId;
    manifest.updatedAt = verifiedAt;
    writePrivateAtomicSync(file, JSON.stringify(manifest, null, 2));
  });
}

export async function verifyCliAdapter(opts: VerifyOptions): Promise<CliAdapterVerifyResult> {
  const provider = CliAdapterProviderSchema.parse(opts.provider);
  const factory = provider === "factory";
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
    const view = readCommittedUnifiedConfig(opts.dataDir);
    const config = resolveCliAdaptersHotConfig(view.domains["runtime-and-automation"]);
    const configRev = view.current?.currentRev ?? 0;
    let adapterSha = opts.candidate?.sha256 ?? "builtin";
    if (!config.enabledProviders.includes(provider)) throw Error("未启用此 CLI");
    let adapter;
    let expected = "";
    if (opts.candidate) {
      if (!opts.writer || opts.writer.dataDir !== opts.dataDir) throw Error("缺少主写机");
      const state = assertAdapterWriter(opts.writer, provider);
      if (state.configRev !== configRev) throw Error("适配器配置已更新，请重试");
      expected = JSON.stringify([state.dir, state.configRev, state.manifest.providers[provider]]);
      adapter = await importCandidate(state.dir, opts.candidate, provider);
    } else if (opts.switchActive) throw Error("无候选版本");
    else if (factory) adapter = builtin;
    else ({ adapter, adapterSha } = await loadCliAdapter(opts.dataDir, provider));
    const command = opts.command ?? (factory ? detectFactoryBinary() : undefined);
    failure = "未找到 " + provider + " CLI";
    if (!command) throw Error(failure);
    failure = `网关没有可用 ${provider} 凭据，请检查登录状态`;
    const credentials = opts.credentials ?? (factory ? await gatewayCredentials(opts) : {});
    const token = credentials.accessToken ?? credentials.apiKey;
    if (factory && !token) throw Error(failure);
    if (token) registerRedactionSecrets([token]);
    home = fs.mkdtempSync(path.join(os.tmpdir(), "syn-" + provider + "-check-"));
    failure = "无法准备隔离登录环境";
    const auth = await adapter.prepareAuth({ provider, homeDir: home, ...credentials,
      authMode: credentials.apiKey ? "api-key" : credentials.accessToken ? "oauth" : undefined });
    const spec = adapter.buildSpawnArgs({ provider, command, args: factory ? withFactorySafeArgs() : undefined, env: auth.env });
    const env = { PATH: process.env.PATH, LANG: process.env.LANG, ...spec.env, ...auth.env,
      HOME: home, USERPROFILE: home,
      ...(factory ? { FACTORY_DISABLE_KEYRING: "1", FACTORY_API_KEY: auth.env.FACTORY_API_KEY ?? "" } : {}) };
    let reply = "";
    failure = "启动或认证失败，请检查 CLI 与账号有效期";
    rpc = new Rpc({
      id: provider, command, label: provider, installed: true, args: factory ? withFactorySafeArgs(spec.args) : spec.args, models: [],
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
    const actual = new Map<string, RpcData>();
    for (const row of raw.models?.availableModels ?? []) {
      if (typeof row?.modelId === "string" && row.modelId.trim()) actual.set(row.modelId, row);
    }
    const models = new Map(parsed.models.filter(m => actual.has(m.modelId)).map(m => [m.modelId, m]));
    result.modelCount = models.size;
    const required = opts.requiredModels ?? config.verifyRequiredModels?.[provider] ?? (parsed.defaultModelId ? [parsed.defaultModelId] : []);
    if (!models.size || required.some(id => !models.has(id))) throw Error(failure);
    const parts = adapter.probeCacheKeyParts({ entryId: provider, command, cliVersion: result.cliVersion,
      adapterSha, configRev, accountScope: "verification" });
    failure = "探测缓存键缺少版本、指纹、配置版本或账号范围";
    if (![result.cliVersion ?? "", adapterSha, String(configRev), "verification"].every(p => parts.includes(p))) throw Error(failure);
    pass("已核对主力模型，共 " + models.size + " 个模型");

    failure = "需要至少两个来自真实目录且档位不同的抽检模型";
    const configured = config.verifySampleModels?.[provider];
    const samples = configured?.length ? [...new Set(configured)] : selectEffortSamples([...models.values()]);
    if (samples.length < 2 || samples.some(id => !models.has(id))) throw Error(failure);
    for (const modelId of samples) {
      failure = modelId + " 的档位与服务端不符或设置未获确认";
      const model = models.get(modelId)!;
      const declared = actual.get(modelId)?._meta?.[provider];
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
      publishVerifiedAdapter(opts.writer, provider, opts.candidate, expected);
      result.switched = true;
    }
    result.ok = true;
  } catch (err) {
    const i = result.steps.length;
    const code = (err as { code?: unknown })?.code;
    result.reason = (labels[i] ?? "切换") + "失败：" + failure + (String(code) === "-32000" ? "（-32000）" : "");
    if (i < stages.length) result.steps.push({ step: stages[i], ok: false, detail: result.reason, durationMs: Date.now() - start });
  } finally {
    await rpc?.close().catch(() => console.warn(provider, "自检进程清理失败"));
    if (home) {
      try { fs.rmSync(home, { recursive: true, force: true }); }
      catch { console.warn(provider, "隔离目录清理失败"); }
    }
  }
  return CliAdapterVerifyResultSchema.parse(result);
}
