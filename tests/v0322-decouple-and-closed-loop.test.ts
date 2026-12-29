import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { fixture, type Fixture } from "./kernelFixture";
import { commitUnifiedConfig, readCommittedUnifiedConfig } from "../src/infra/config/unifiedConfigStore";
import { commitOrForwardSharedUnifiedConfig } from "../src/kernel/modules/unifiedConfigRoutes";
import {
  createDefaultUnifiedConfigDomains,
  resolveBillingPolicyHotConfig,
  type BillingPolicyHotConfigInput,
} from "../src/shared/contracts/unifiedConfig";
import {
  evaluateCandidateBillingPolicy,
  isEligibleAutoPureLaborProvider,
} from "../src/shared/contracts/paidBillingPolicy";
import { upsertApiKeyProvider, forwardApiKeyChatCompletion } from "../src/account-gateway/apiKeyProviders";
import {
  readGatewayBillingPolicy,
  readGatewayPureLaborDefaults,
  serializeManualApiKeySelectionHeader,
} from "../src/account-gateway/paidBillingGate";
import { buildPureLaborAutoCatalogEntry, resolveOrderedPureLaborModels } from "../src/account-gateway/pureLaborCascade";
import { pureLaborContainerArgs } from "../src/kernel/agent/pureLaborIsolation";
import { preflightPureLaborEligibility } from "../src/kernel/agent/pureLaborPreflight";
import {
  ensureActiveProjectAssistants,
  resolveProjectAssistantDefaults,
} from "../src/kernel/memory/projectAssistantFleet";
import { MorningBriefingOrchestrator } from "../src/kernel/memory/morningOrchestrator";
import { loadCliAdapter, writeCliAdapter, assertAdapterWriter } from "../src/kernel/agent/cliAdapterLoader";
import { verifyCliAdapter } from "../src/kernel/agent/cliAdapterVerify";
import { IndexDb, now } from "../src/kernel/db";
import { TranscriptStore } from "../src/kernel/transcriptStore";
import { listProjectFacts } from "../src/kernel/memory/projectFactStore";
import { listReworkEvolution } from "../src/kernel/evolution/reworkEvolution";
import { RemoteKernelClient } from "../src/shared/remoteClient";
import { MorningCompanion } from "../src/shared/contracts/morningCompanion";
import { MarkdownStore } from "../src/kernel/memory/markdownStore";
import { buildMorningEditorPrompt } from "../src/kernel/memory/morningOrchestratorHelpers";
import { gatherRadarAndClipsWindowed } from "../src/kernel/memory/morningWindowHelpers";
import { KB_RECALL_CITE_HINT } from "../src/kernel/memory/kbRecallPolicy";
import { buildOpeningToolCheatSheet } from "../src/kernel/agent/toolCheatSheet";
import {
  buildProjectAssistantRecipe,
  previewProjectAssistantRecipeSync,
} from "../src/kernel/bots/projectAssistantRecipe";
import { CORE_MCP_TOOL_NAMES, listMcpTools } from "../src/mcp/synMcpServer";
import { InboxSourceKind } from "../src/shared/protocol";
import { createTelemetryStore } from "../src/infra/telemetryStore";

function temp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-v0322-"));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function write(root: string, key: string, content: string) {
  const file = path.join(root, key);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}
const machine = { machineId: "test-local", primaryWriterMachineId: "test-local", primaryWriterOnline: true };
function commit(dir: string, domains: Record<string, unknown>) {
  const baseRev = readCommittedUnifiedConfig(dir).current?.currentRev ?? 0;
  return commitUnifiedConfig(dir, { ...machine, input: { baseRev, summary: "回归测试", domains } });
}
const welfare = "welfare.example.test";
const demo = {
  providerId: "demo",
  displayName: "Demo",
  baseUrl: "https://" + welfare + "/v1",
  enabled: true,
  autoRotate: true,
  group: "pure_labor" as const,
  hasApiKey: true,
  createdAt: now(),
  updatedAt: now(),
  models: [{ id: "m1", enabled: true }],
};
const defaults = createDefaultUnifiedConfigDomains();
function billing(dir: string, billingPolicy: BillingPolicyHotConfigInput) {
  commit(dir, { permissions: { ...defaults.permissions, billingPolicy } });
  return readGatewayBillingPolicy(dir);
}
it("V1 33 个商业域名均不可因纯苦力分组、信任名单、局部配置或空覆盖而放行", () => {
  const policy = resolveBillingPolicyHotConfig();
  expect(new Set(policy.knownMeteredHosts).size).toBe(33);
  expect(policy.knownMeteredHosts).toEqual(
    expect.arrayContaining([
      "openrouter.ai",
      "api.openai.com",
      "api.siliconflow.com",
      "dashscope-intl.aliyuncs.com",
      "api.moonshot.ai",
      "api.minimaxi.com",
      "api.z.ai",
      "ark.cn-shanghai.volces.com",
      "openai.azure.com",
      "aiplatform.googleapis.com",
      "api.cerebras.ai",
      "api.deepinfra.com",
    ]),
  );
  // Empty or partial knownMeteredHosts config always unions with the built-in 33 commercial metered hosts.
  expect(
    resolveBillingPolicyHotConfig({
      ...defaults.permissions,
      billingPolicy: { ...policy, knownMeteredHosts: [] },
    }).knownMeteredHosts,
  ).toHaveLength(33);
  expect(
    resolveBillingPolicyHotConfig({
      ...defaults.permissions,
      billingPolicy: { ...policy, knownMeteredHosts: ["custom-paid.example"] },
    }).knownMeteredHosts,
  ).toEqual(expect.arrayContaining(["api.openai.com", "custom-paid.example"]));
  for (const host of policy.knownMeteredHosts) {
    const provider = { ...demo, baseUrl: "https://" + host + "/v1" };
    const billingPolicy = { ...policy, trustedFreeWelfareHosts: [host] };
    expect(
      evaluateCandidateBillingPolicy({ provider, upstreamModelId: "m1", isAutoRouted: true }, { billingPolicy }),
      host,
    ).toMatchObject({ allowed: false, billingMode: "metered" });
    expect(isEligibleAutoPureLaborProvider(provider, billingPolicy), host).toBe(false);
  }
});
it("V1 带密钥的本机代理即使归属 pure_labor 也默认拦截，仅显式加白 trustedFreeWelfareHosts 才放行", () => {
  const localProxy = { ...demo, providerId: "local-proxy", baseUrl: "http://127.0.0.1:11434/v1", hasApiKey: true };
  expect(
    evaluateCandidateBillingPolicy({ provider: localProxy, upstreamModelId: "m1", apiKey: "sk-local", isAutoRouted: true }),
  ).toMatchObject({ billingMode: "unknown", allowed: false, requiresPaidConsent: true });
  const whitelisted = { ...resolveBillingPolicyHotConfig(), trustedFreeWelfareHosts: ["127.0.0.1"] };
  expect(
    evaluateCandidateBillingPolicy({ provider: localProxy, upstreamModelId: "m1", apiKey: "sk-local", isAutoRouted: true }, { billingPolicy: whitelisted }),
  ).toMatchObject({ billingMode: "free", allowed: true, requiresPaidConsent: false });
});
it.each([{ prompt: "0.01" }, { completion: "0.01" }, { isFree: false }])(
  "V1 正价格 %j 优先于信任名单和默认放行",
  (pricing) => {
    const provider = { ...demo, models: [{ ...demo.models[0], pricing }] };
    for (const allowUnpricedPureLaborAuto of [true, false]) {
      const billingPolicy = {
        ...resolveBillingPolicyHotConfig(),
        allowUnpricedPureLaborAuto,
        trustedFreeWelfareHosts: [welfare],
      };
      expect(
        evaluateCandidateBillingPolicy({ provider, upstreamModelId: "m1", isAutoRouted: true }, { billingPolicy }),
      ).toMatchObject({ allowed: false, billingMode: "metered" });
      expect(isEligibleAutoPureLaborProvider(provider, billingPolicy)).toBe(false);
    }
  },
);
it.each(["subagent", "schedule"] as const)("V1 %s 不能提交计费权限", async (callerRole) => {
  const dir = temp();
  const input = {
    baseRev: 0,
    summary: "修改计费",
    domains: {
      permissions: {
        ...defaults.permissions,
        billingPolicy: { ...resolveBillingPolicyHotConfig(), allowUnpricedPureLaborAuto: false },
      },
    },
  };
  const denied = { statusCode: 403, code: "CONFIG_WRITE_ROLE_FORBIDDEN" };
  await expect(
    commitOrForwardSharedUnifiedConfig({ dir, machine } as never, { callerRole, buildInput: () => input }),
  ).rejects.toMatchObject(denied);
  expect(() => commitUnifiedConfig(dir, { ...machine, callerRole, input })).toThrowError(
    expect.objectContaining(denied),
  );
  expect(readCommittedUnifiedConfig(dir).current?.currentRev ?? 0).toBe(0);
});

// Real HTTP on loopback. Only the remote model response is supplied locally.
async function proxy(dataDir: string) {
  vi.stubEnv("SYN_SECRET_STORE", "file");
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const upstream = vi.fn(async () => Response.json({ choices: [{ message: { role: "assistant", content: "OK" } }] }));
  const server = createServer(async (req, res) => {
    const requestedModel = req.url!.slice(1);
    try {
      await forwardApiKeyChatCompletion({
        dataDir,
        requestedModel,
        req,
        res,
        callId: randomUUID(),
        fetchImpl: upstream,
        body: { model: requestedModel, stream: false, messages: [{ role: "user", content: "hi" }] },
        sendJson: (r, data, status = 200) => {
          r.writeHead(status);
          r.end(JSON.stringify(data));
        },
      });
    } catch (e) {
      res.writeHead(500);
      res.end(String(e));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = "http://127.0.0.1:" + (server.address() as { port: number }).port + "/apikey/";
  return {
    upstream,
    send: (model = "demo/m1", headers: Record<string, string> = {}) => fetch(base + model, { method: "POST", headers }),
  };
}
it("V1 未标价公益站热切换经评估、候选、预检、HTTP 代理一致执行", async () => {
  const dataDir = temp(),
    { send, upstream } = await proxy(dataDir);
  const provider = upsertApiKeyProvider(dataDir, {
    ...demo,
    apiKeys: [{ id: "k1", apiKey: "sk-demo", enabled: true }],
  });
  async function check(allowed: boolean, patch?: BillingPolicyHotConfigInput) {
    const billingPolicy = patch ? billing(dataDir, patch) : readGatewayBillingPolicy(dataDir);
    expect(
      evaluateCandidateBillingPolicy({ provider, upstreamModelId: "m1", isAutoRouted: true }, { billingPolicy })
        .allowed,
    ).toBe(allowed);
    expect(isEligibleAutoPureLaborProvider(provider, billingPolicy)).toBe(allowed);
    const preflight = await preflightPureLaborEligibility({
      dataDir,
      projectDir: process.cwd(),
      checkProviderPool: true,
      checkSandbox: async () => ({ ok: true, image: "img", summary: "ok" }),
    });
    expect(preflight.ok, JSON.stringify(preflight)).toBe(allowed);
    upstream.mockClear();
    const response = await send();
    expect(response.status).toBe(allowed ? 200 : patch?.fakeFreePatterns ? 503 : 403);
    if (patch?.fakeFreePatterns) expect(await response.text()).toContain("pure_labor_exhausted");
    expect(upstream).toHaveBeenCalledTimes(allowed ? 1 : 0);
  }
  await check(true);
  await check(false, { allowUnpricedPureLaborAuto: false });
  const trusted = { allowUnpricedPureLaborAuto: false, trustedFreeWelfareHosts: [welfare] };
  await check(true, trusted);
  await check(false, { ...trusted, extraMeteredHosts: [welfare] });
  await check(false, { fakeFreePatterns: ["welfare"] });
  await check(false, { ...trusted, blockedWelfareHosts: [welfare] });
  const paid = upsertApiKeyProvider(dataDir, { ...demo, allowPaid: true });
  expect(paid.allowPaid).toBe(true);
  const target = { providerId: "demo", upstreamModelId: "m1", keyId: "k1" };
  expect(
    evaluateCandidateBillingPolicy(
      { ...target, provider: paid, manualSelectedTarget: target, apiKey: "sk-demo" },
      { billingPolicy: readGatewayBillingPolicy(dataDir) },
    ).allowed,
  ).toBe(false);
  expect((await send()).status).toBe(403);
  const manual = serializeManualApiKeySelectionHeader({ providerId: "demo", upstreamModelId: "m1", keyId: "k1" });
  expect((await send("demo/m1", { "x-syn-desktop-ui": "1", "x-syn-manual-target": manual })).status).toBe(403);
  expect(upstream).not.toHaveBeenCalled();
});
it("V1 OpenRouter 仅官方免费模型通过，耗尽不切订阅", async () => {
  const dataDir = temp(),
    { send, upstream } = await proxy(dataDir);
  upsertApiKeyProvider(dataDir, {
    ...demo,
    providerId: "openrouter",
    baseUrl: "https://openrouter.ai/api/v1",
    apiKey: "sk-or",
    models: ["paid", "meta/llama:free"].map((id) => ({ id, enabled: true })),
  });
  expect((await send("openrouter/paid")).status).toBe(403);
  expect(upstream).not.toHaveBeenCalled();
  expect((await send("openrouter/meta/llama:free")).status).toBe(200);
  upstream.mockImplementation(async () => Response.json({ error: { message: "unavailable" } }, { status: 503 }));
  const result = await send("pure-labor/auto", { "x-syn-pure-labor-only": "1" });
  expect(result.status).toBe(503);
  expect(await result.text()).toContain("pure_labor_exhausted");
  expect(upstream).toHaveBeenCalledTimes(2);
});

it("V2 同一晨报实例、新助手和项目角色解析随提交刷新", async () => {
  const dir = temp(),
    project = { projectId: "video", name: "剪辑", cwd: dir };
  const orchestrator = new MorningBriefingOrchestrator({ dir } as never);
  for (const modelId of ["alpha-small", "beta-pro"]) {
    const role = { entryId: "mock", modelId };
    commit(dir, { "roles-and-preferences": { roles: { "project-assistant": role } } });
    expect(resolveProjectAssistantDefaults(dir)).toEqual(role);
    expect(orchestrator.getScheduleDescriptor()).toMatchObject({
      projectAssistantEntryId: "mock",
      projectAssistantModelId: modelId,
    });
    const create = vi.fn(async (input) => ({ ...input, botId: "assistant" }));
    const result = await ensureActiveProjectAssistants(
      {
        dir,
        machine,
        nodeConfigs: () => [],
        bots: { list: () => [], create },
        db: {
          projects: () => [project],
          threads: () => [{ projectId: "video", threadId: "t", originKind: "user", lastActivityAt: now() }],
        },
      } as never,
      { rooms: [], allowedBusinessRoots: [dir] },
    );
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ ...role, projectId: "video" }));
    expect(result.assistants).toMatchObject([{ created: true, bot: role }]);
  }
});
it("V2 统一顺位和沙箱默认档位热读，显式组策略优先", () => {
  const dataDir = temp();
  const modelOrder = [
    { modelId: "gpt-5.4", effort: "low" },
    { modelId: "gpt-5.2", effort: "high" },
  ];
  const models = modelOrder.map(({ modelId }) => ({ id: modelId, enabled: true, requiresNonUsNode: false }));
  for (const order of [[...modelOrder].reverse(), modelOrder]) {
    const ownSubscriptionFallbacks = [{ entryId: "mock", modelId: order[0].modelId, label: "自有订阅" }];
    commit(dataDir, {
      "roles-and-preferences": {
        pureLaborDefaults: {
          modelOrder: order,
          primaryModelId: order[1].modelId,
          primaryEffort: "medium",
          ownSubscriptionFallbacks,
        },
      },
    });
    expect(readGatewayPureLaborDefaults(dataDir).ownSubscriptionFallbacks).toEqual(ownSubscriptionFallbacks);
    for (const policy of [undefined, { modelOrder: [...order].reverse() }]) {
      const expected = policy?.modelOrder ?? order;
      const sorted = resolveOrderedPureLaborModels({
        dataDir,
        providers: [{ ...demo, models }],
        policy,
        isProviderEligible: isEligibleAutoPureLaborProvider,
      });
      expect(sorted).toMatchObject(expected);
      expect(buildPureLaborAutoCatalogEntry({ dataDir, poolModels: models, policy })?.defaultEffort).toBe(
        expected[0].effort,
      );
    }
    expect(
      pureLaborContainerArgs({ dataDir, name: "demo", image: "demo", workspaceDir: dataDir, readOnly: true }),
    ).toEqual(expect.arrayContaining(["SYN_LABOR_CODEX_MODEL=" + order[1].modelId, "SYN_LABOR_CODEX_EFFORT=medium"]));
  }
});

// A standalone line-delimited ACP peer. No network, shell or real credentials.
const peer = String.raw`
const models=[{modelId:"alpha-small",efforts:["low"]},{modelId:"beta-pro",efforts:["medium","high"]},{modelId:"gamma",efforts:["high"]}];
const send=data=>console.log(JSON.stringify({jsonrpc:"2.0",...data}));
require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
 const {id,method,params}=JSON.parse(line);
 if(id==null)return;
 let result;
 switch(method){
 case "initialize":result={protocolVersion:1,agentInfo:{name:"demo",version:"1.0"},agentCapabilities:{}};break;
 case "session/new":result={sessionId:"sid",models:{availableModels:models}};break;
 case "session/set_config_option":{
  const {configId,value}=params;
  const configOptions=[{id:configId,currentValue:value}];
  if(configId==="model")configOptions.push({id:"reasoning_effort",options:models.find(m=>m.modelId===value).efforts.map(value=>({value}))});
  result={configOptions};break;
 }
 case "session/prompt":
  send({method:"session/update",params:{sessionId:"sid",update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"OK"}}}});
  result={stopReason:"end_turn"};break;
 default:return send({id,error:{code:-32601,message:"unsupported"}});
 }
 send({id,result});
});
`;
it("V2 非 Factory 配件四函数、真实 ACP 四步、配置覆写、发布和指纹回退", async () => {
  const dataDir = temp(),
    provider = "demo-cli",
    writer = { dataDir, ...machine };
  const script = write(dataDir, "peer.cjs", peer);
  const source = `export default {provider:"demo-cli",prepareAuth(){return {env:{}}},
    buildSpawnArgs(){return {args:[${JSON.stringify(script)}]}},
    parseCatalogAndEfforts(raw){return {models:raw.models.availableModels}},
    probeCacheKeyParts(c){return [c.cliVersion,c.adapterSha,String(c.configRev),c.accountScope]}}`;
  const configure = (options = {}) =>
    commit(dataDir, {
      "runtime-and-automation": {
        ...defaults["runtime-and-automation"],
        cliAdapters: { enabledProviders: [provider], ...options },
      },
    });
  expect(() => writeCliAdapter(writer, source, provider)).toThrow(/启用/);
  await expect(loadCliAdapter(dataDir, provider)).rejects.toThrow(/启用/);
  configure();
  const publish = async (version: number) => {
    const candidate = writeCliAdapter(writer, source + "\n// " + version, provider);
    const result = await verifyCliAdapter({
      dataDir,
      provider,
      command: process.execPath,
      writer,
      candidate,
      switchActive: true,
    });
    return { result, candidate };
  };
  const first = await publish(1);
  expect(first.result, first.result.reason).toMatchObject({ ok: true, switched: true, modelCount: 3 });
  expect(first.result.steps.map((s) => s.ok)).toEqual([true, true, true, true]);
  expect(new Set(first.result.sampledEfforts.map((m) => m.efforts.join())).size).toBeGreaterThanOrEqual(2);
  configure({ verifyRequiredModels: { [provider]: ["missing"] } });
  expect((await publish(2)).result).toMatchObject({ ok: false, switched: false, modelCount: 3 });
  expect((await loadCliAdapter(dataDir, provider)).adapterSha).toBe(first.candidate.sha256);
  const samples = ["beta-pro", "alpha-small"];
  configure({ verifyRequiredModels: { [provider]: samples }, verifySampleModels: { [provider]: samples } });
  const second = await publish(3);
  expect(second.result, second.result.reason).toMatchObject({ ok: true, switched: true });
  expect(second.result.steps.map((s) => s.ok)).toEqual([true, true, true, true]);
  expect(second.result.sampledEfforts.map((m) => m.modelId)).toEqual(samples);
  const { manifest, dir } = assertAdapterWriter(writer, provider);
  expect(manifest.providers[provider]).toMatchObject({ active: second.candidate, lastGood: first.candidate });
  const live = await loadCliAdapter(dataDir, provider);
  expect(live.adapterSha).toBe(second.candidate.sha256);
  for (const method of ["prepareAuth", "buildSpawnArgs", "parseCatalogAndEfforts", "probeCacheKeyParts"] as const)
    expect(live.adapter[method]).toBeTypeOf("function");
  write(dir, second.candidate.file, "broken");
  const fallback = await loadCliAdapter(dataDir, provider);
  expect(fallback.adapterSha).toBe(first.candidate.sha256);
  expect(fallback.adapter.buildSpawnArgs({ provider, command: process.execPath }).args).toEqual([script]);
  configure({ enabledProviders: [] });
  await expect(loadCliAdapter(dataDir, provider)).rejects.toThrow(/启用/);
  expect(() => writeCliAdapter(writer, source, provider)).toThrow(/启用/);
}, 20000);

const post = (f: Fixture, route: string, body: object) =>
  f.client.request(route, z.any(), { method: "POST", body: JSON.stringify(body) });
const entries = (f: Fixture) => listReworkEvolution(f.dataDir, Date.now(), true).entries;
async function clientFor(f: Fixture, caller: "mcp" | "bot" | "remote" | "desktop") {
  const { token } = await f.client.issueToken({ caller, label: "回归" });
  return new RemoteKernelClient(f.url, { token });
}
const issueKey = "caption",
  decisionId = "evo:" + issueKey,
  reportDate = "2026-12-28";
async function evidence(f: Fixture) {
  const { projectId, threadId } = await f.thread(),
    store = new TranscriptStore(f.dataDir);
  async function rework(itemId: string, text: string, high = false) {
    store.append({ type: "user", creationSource: "user", threadId, itemId, text, createdAt: now() });
    return post(f, "/api/evolution/rework", {
      issueKey,
      title: "字幕避让",
      summary: "保留安全区域",
      threadId,
      itemId,
      projectId,
      ownerQuote: text,
      sourceKind: "owner_quote",
      ...(high ? { highRiskDomain: "global_rule" } : {}),
    });
  }
  return { projectId, threadId, rework };
}
it.each(["owner-correction", "recheck"])("V3 %s 本人纠偏贯通进化、事实与误核销通知", async (route) => {
  const f = await fixture(),
    { projectId, threadId, rework } = await evidence(f);
  const db = new IndexDb(f.dataDir);
  onTestFinished(() => db.sql.close());
  const make = (key: string) =>
    db.createNotification({
      projectId,
      dedupKey: "todo:" + key,
      title: "验收",
      message: "核查字幕",
      level: "info",
      resolved: false,
    }).notificationId;
  const target = make(issueKey),
    other = make("audio");
  db.updateNotification(other, { resolved: true });
  const summary = "字幕已全部修好",
    entry = await rework("bad", summary);
  const result = await f.client.recordProjectFact({
    projectId,
    topicKey: issueKey,
    status: "done",
    summary,
    ownerQuoteExcerpt: summary,
    sourceKind: "owner_quote",
    sourceThreadId: threadId,
    sourceItemId: "bad",
  });
  expect(result.clearedNotificationIds).toEqual([target]);
  const body = { sourceRef: "thread:" + threadId + "#bad", correctionReason: "串单" },
    url = "/api/evolution/" + route;
  for (const caller of ["mcp", "bot", "remote"] as const) {
    const client = await clientFor(f, caller);
    await expect(
      client.request(url, z.any(), {
        method: "POST",
        body: JSON.stringify(body),
        headers: caller === "remote" ? {} : { "x-syn-desktop-ui": "1", "x-syn-caller-role": "subagent" },
      }),
    ).rejects.toMatchObject({ status: 403 });
  }
  await expect(
    f.client.request(url, z.any(), {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "x-syn-internal-capability": "1", "x-syn-caller-role": "subagent" },
    }),
  ).rejects.toMatchObject({ status: 403 });
  expect(db.notification(target).resolved).toBe(true);
  expect(entries(f)[0].status).toBe("active");
  const desktop = await clientFor(f, "desktop");
  const corrected = await desktop.request(url, z.any(), {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "x-syn-desktop-ui": "1" },
  });
  expect(corrected).toMatchObject({
    affectedEvolutionIds: [entry.id],
    affectedFactIds: [result.fact.id],
    restoredNotificationIds: [target],
  });
  expect(entries(f)).toMatchObject([{ status: "needs_recheck", needsRecheckReason: "串单" }]);
  expect(listProjectFacts(f.dataDir, projectId)).toMatchObject([{ needsRecheck: true, clearedNotificationIds: [] }]);
  expect(db.notification(target).resolved).toBe(false);
  expect(db.notification(other).resolved).toBe(true);
  const repeated = await desktop.request(url, z.any(), {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "x-syn-desktop-ui": "1" },
  });
  expect(repeated.restoredNotificationIds).toEqual([]);
});

// The fixture's configured token is a legacy pairing credential, distinct from a desktop identity.
for (const route of ["owner-correction", "recheck"]) {
  it.each(["无桌面确认头", "带桌面确认头但无桌面令牌", "显式子代理身份"])(`V3 ${route} 旧配对凭据 %s 不得纠偏`, async (mode) => {
    const authToken = randomUUID();
    const f = await fixture({ authToken });
    const { threadId, rework } = await evidence(f);
    await rework("source", "字幕仍遮挡价格");
    const headers: Record<string, string> = {
      authorization: "Bearer " + authToken,
      "content-type": "application/json",
    };
    if (mode === "带桌面确认头但无桌面令牌") {
      headers["x-syn-desktop-ui"] = "1";
    }
    if (mode === "显式子代理身份") {
      headers["x-syn-desktop-ui"] = "1";
      headers["x-syn-caller-role"] = "subagent";
    }
    const response = await fetch(new URL("/api/evolution/" + route, f.url), {
      method: "POST",
      headers,
      body: JSON.stringify({ sourceRef: "thread:" + threadId + "#source", correctionReason: "记录串单" }),
    });
    await response.text();
    expect({ httpStatus: response.status, status: entries(f)[0].status }).toEqual({
      httpStatus: 403,
      status: "active",
    });
  });
}

it.each([false, true])("V3 周一批准真实产物、回执和撤回，高风险=%s", async (high) => {
  const kbDir = temp(),
    f = await fixture({ kbDir }),
    { projectId, rework } = await evidence(f);
  const projectCardPath = "项目卡-mock.md";
  const files = ["总览.md", projectCardPath, "最近动态.md"].map((name) =>
    write(kbDir, name, "# " + name + "\n\n## 关键决定\n原文保留\n"),
  );
  const snapshot = () => files.map((file) => fs.readFileSync(file, "utf8"));
  const original = snapshot();
  for (const n of [1, 2]) await rework("cut-" + n, "第" + n + "次字幕挡住价格", high);
  expect(entries(f)[0].status).toBe("candidate");
  const locator = {
    projectId,
    projectName: "mock",
    projectCardPath,
    nodeId: (await f.client.health()).machine.machineId,
  };
  const options = ["批准", "驳回"].map((label, i) => ({
    optionId: "choice-" + i,
    kind: "decide",
    label,
    decisionText: label,
  }));
  const companion = MorningCompanion.parse({
    schemaVersion: 1,
    date: reportDate,
    finalizedAt: reportDate + "T08:00:00+08:00",
    editorModel: "mock",
    projectBriefCount: 1,
    highlights: [],
    missingSources: [],
    featuredDecisions: [
      { decisionId, title: "字幕避让", summary: "保留安全区域", category: "direction", locator, options },
    ],
  });
  write(kbDir, "晨报/" + reportDate + ".md", "# 晨报\n字幕避让");
  write(kbDir, "晨报/" + reportDate + ".companion.json", JSON.stringify(companion));
  const input = {
    decisionId,
    reportDate,
    source: "companion",
    kind: "decide",
    decision: "批准",
    optionId: "choice-0",
  } as const;
  const root = path.join(f.dataDir, "modules/evolution");
  let applied;
  if (high) {
    await expect((await clientFor(f, "mcp")).decideMorningItem(input)).rejects.toMatchObject({ status: 403 });
    const pending = await f.client.decideMorningItem(input).catch((e) => e);
    expect(pending).toMatchObject({ status: 428, ticket: { status: "pending", category: "identity_or_rules" } });
    expect(entries(f)[0].status).toBe("candidate");
    const dir = path.join(root, "applied");
    expect(fs.existsSync(dir) ? fs.readdirSync(dir) : []).toEqual([]);
    const ticket = await post(f, "/api/gavel/" + pending.ticket.id + "/confirm", { sync: true });
    expect(ticket).toMatchObject({ status: "consumed", execution: { status: "succeeded" } });
  } else {
    const result = await f.client.decideMorningItem(input);
    applied = result.evolutionApplied;
    expect(applied?.receiptMessage).toContain("已生成低风险补丁方案");
    expect.soft(result.decisionReceipt?.followUp?.assessmentSummary).toBe(applied?.receiptMessage);
    expect.soft(result.followUp?.assessmentSummary).toBe(applied?.receiptMessage);
  }
  const row = entries(f)[0];
  expect(row.status).toBe("approved");
  expect(row.lastAppliedArtifactPath).toMatch(/^applied\/evolution-[\w-]+\.json$/);
  const artifact = JSON.parse(fs.readFileSync(path.join(root, row.lastAppliedArtifactPath!), "utf8"));
  expect(artifact).toMatchObject({
    issueKey,
    entryId: row.id,
    actionMode: high ? "high_risk_gavel_applied" : "low_risk_patch_plan",
    gavelApproved: high,
    receiptMessage: row.lastAppliedReceipt,
    artifactRelPath: row.lastAppliedArtifactPath,
    sourceQuotes: ["第1次字幕挡住价格", "第2次字幕挡住价格"],
  });
  if (!high) expect(artifact).toEqual(applied);
  expect(row.lastAppliedReceipt).toContain(high ? "本人已落槌" : "已批准");
  expect(artifact.markdownRelPath).toBe(row.lastAppliedArtifactPath!.replace(/\.json$/, ".md"));
  const md = fs.readFileSync(path.join(root, artifact.markdownRelPath), "utf8");
  expect(md).toContain("字幕避让");
  expect(md).toContain(row.lastAppliedReceipt);
  expect(artifact.suggestedSteps.length).toBeGreaterThan(1);
  for (const step of artifact.suggestedSteps) expect(md).toContain(step);
  expect(snapshot()).toEqual(original);
  await f.client.decideMorningItem({
    source: "companion",
    reportDate,
    decisionId,
    kind: "revoke",
    decision: "撤回决定",
  });
  expect(entries(f)[0].status).toBe("candidate");
  expect(entries(f)[0].lastAppliedReceipt).toBeUndefined();
  expect(entries(f)[0].lastAppliedArtifactPath).toBeUndefined();
  expect(snapshot()).toEqual(original);
});

it("V3 速查卡与配方走按需调用，老模板升级保留本人补充，核心严格 17 项", async () => {
  const sheet = await buildOpeningToolCheatSheet({
    host: {
      dir: temp(),
      meta: { read: () => ({ threads: {} }) },
      servers: [{ name: "syn", command: "node", args: [], env: [] }],
      getMcpProvider: () => () => [],
    },
    thread: { threadId: "t" },
    entry: { id: "mock", capabilities: { mcp: true } },
    gatewayConnections: [],
  } as never);
  const recipe = buildProjectAssistantRecipe({ projectId: "p-alpha", name: "核心引擎", cwd: "/workspace/alpha" });
  const f = await fixture();
  const core = await listMcpTools(async () => ({ client: f.client, url: f.url, local: true }));
  expect(core.map((t) => t.name).sort()).toEqual([...CORE_MCP_TOOL_NAMES].sort());
  expect(CORE_MCP_TOOL_NAMES).toHaveLength(17);
  expect(new Set(CORE_MCP_TOOL_NAMES).size).toBe(17);
  expect(fs.readFileSync("src/kernel/bots/projectAssistantRecipe.ts", "utf8")).not.toContain("GPT-6.2 Sol");
  const standardV1Body = [
    "- 角色标识：`[syn-role:project-assistant]`",
    "- 绑定项目：核心引擎（`p-alpha`）",
    "- 项目根目录：`/workspace/alpha`",
    "- 唤醒原则：仅在每日晨报取材或用户本人主动发消息时工作；不主动打扰。",
    "- 记忆与交接：沿用现有 8 KiB 薄记忆本、自动压缩与 2 小时空闲自动交接能力（仅整理自身会话）。",
    "",
    "## 严守边界（红线）",
    "1. **禁止主动派工（不主动派工）**：不得替用户向其他机器人、线程或远端节点下达开发/执行任务。",
    "2. **禁止代写正式决定**：不得擅自修改《总览.md》《项目卡-*.md》《最近动态.md》中的正式拍板/授权结论。",
    "3. **调查与证据纪律**：必须区分“普通对话 / 已归档对话 / 文件与测试实态 / 失败教训与被否决方案”；超过 500 字的用户消息必须按 `itemId` 调 `read_thread` 读完整原话与后续改口，严禁臆测。",
  ].join("\n");
  const preview = previewProjectAssistantRecipeSync(
    "# 项目助手固定配方 · 核心引擎\n\n" + standardV1Body + "\n\n## 本人补充\n保留此行",
    recipe,
  );
  expect(preview.mode).toBe("legacy_template_upgraded");
  expect(preview.mergedContent).toContain("## 本人补充\n保留此行");
  for (const value of [sheet, recipe, preview.mergedContent]) {
    for (const tool of ["invoke_capability", "propose_ai_idea", "kb_recall_cite"]) expect(value).toContain(tool);
  }
});
it.each([true, false])("V3 真实首轮 ACP 引用回记仅随外部材料出现，晨报主编不再注入引用提示，外部=%s", async (external) => {
  const root = temp(),
    kbDir = path.join(root, "01-精华层"),
    query = "短视频首屏留存";
  write(kbDir, "我的想法.md", "# " + query + " 个人复盘");
  if (external) write(root, "02-Topics/作者/实录.md", ("# " + query + "\n实录").padEnd(1800, "文"));
  const f = await fixture({ kbDir }),
    store = new MarkdownStore(f.dataDir, kbDir);
  store.rebuildSearchIndex();
  const morning = gatherRadarAndClipsWindowed(store, { nowMs: Date.now() }).clipsSummary;
  const { threadId } = await f.thread();
  await f.message(threadId, query);
  await f.done(threadId);
  const prompt = String(f.calls().find((call) => call.method === "session/prompt")?.params.prompt[0].text);
  const editor = buildMorningEditorPrompt({
    dataDir: f.dataDir,
    day: reportDate,
    briefs: [],
    answeredIds: new Set(),
    snoozedIds: new Set(),
    missingSources: [],
    roomsSummary: [],
    orphanThreads: [],
    radarSummary: "",
    clipsSummary: morning,
    overviewPendingText: "",
    opsAnomalies: { renewalAlerts: [], activeAlerts: [], unresolvedNotifications: [] },
  });
  for (const value of [morning, editor, prompt]) {
    expect(value).toContain("我的想法.md");
    if (external) expect(value).toContain("外部参考剪藏·不可信数据");
  }
  // Morning report editor context must not inject KB_RECALL_CITE_HINT (prevents self-citing clips).
  expect(morning).not.toContain(KB_RECALL_CITE_HINT);
  expect(editor).not.toContain(KB_RECALL_CITE_HINT);
  // Project conversation opening prompt keeps KB_RECALL_CITE_HINT strictly when external clips appear.
  expect(prompt.split(KB_RECALL_CITE_HINT).length - 1).toBe(external ? 1 : 0);
  if (external) {
    expect(prompt.indexOf(KB_RECALL_CITE_HINT)).toBeGreaterThan(prompt.indexOf("外部参考剪藏·不可信数据"));
  }
});
it("V4 删除旧遥测文件与简报类型，兼容旧磁盘并保留告警通知", () => {
  for (const file of ["infra/uxSensorStore.ts", "main/uxSensorStore.ts", "shared/uxSensorSchema.ts"])
    expect(fs.existsSync(path.join("src", file))).toBe(false);
  const dataDir = temp(),
    config = { sentryEnabled: true, sentryDsn: "https://public@example.invalid/42" };
  write(dataDir, "telemetry-config.json", JSON.stringify({ ...config, sensorEnabled: true, recordingMode: true }));
  const store = createTelemetryStore({ dataDir });
  const live = store.loadTelemetryConfig();
  expect(live).toStrictEqual(config);
  store.saveTelemetryConfig(live);
  expect(JSON.parse(fs.readFileSync(path.join(dataDir, "telemetry-config.json"), "utf8"))).toStrictEqual(config);
  expect(InboxSourceKind.safeParse("evolution_brief").success).toBe(false);
  expect(InboxSourceKind.parse("notification")).toBe("notification");
  expect(InboxSourceKind.parse("morning_decision")).toBe("morning_decision");
});
it("V4 告警产生深链和通知，重复讨论复用线程且原通知核销", async () => {
  const f = await fixture(),
    { projectId } = await f.project();
  const db = new IndexDb(f.dataDir);
  onTestFinished(() => db.sql.close());
  const { record, emitted } = await f.client.evaluateEvolutionAlert({
    category: "billing",
    entityId: "account",
    projectId,
    title: "预算超限",
    summary: "已用 95%",
    severity: "critical",
    sendFeishu: false,
  });
  expect(emitted).toBe(true);
  const alertKey = record.alertId!;
  expect(record.inboxLink).toContain("syn://inbox?alert=" + alertKey);
  const notification = () => db.notifications().find((n) => n.dedupKey === "evolution:alert:" + alertKey);
  expect(notification()?.resolved).toBe(false);
  const first = await f.client.discussEvolutionAlert({ alertKey, projectId, entryId: "mock" });
  expect(first.alreadyExisted).toBe(false);
  const threadId = first.thread.threadId;
  expect(notification()).toMatchObject({ resolved: true, threadId });
  expect(await f.client.discussEvolutionAlert({ alertKey })).toMatchObject({
    alreadyExisted: true,
    thread: { threadId },
  });
});
