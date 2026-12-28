// @vitest-environment happy-dom
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { request } from "node:http";
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import { fixture } from "./kernelFixture";
import { configRootDir, commitUnifiedConfig, readCommittedUnifiedConfig } from "../src/infra/config/unifiedConfigStore";
import { createDefaultUnifiedConfigDomains } from "../src/shared/contracts/unifiedConfig";
import { morningEditorialInputs } from "../src/kernel/memory/morningWindowHelpers";
import { stillHighAfterCompact } from "../src/kernel/bots/botMaintenance";
import { syncSharedFactsToProjects } from "../src/kernel/harness/sharedFactSync";
import { writeCliAdapter, loadCliAdapter, assertAdapterWriter, exportCliAdapterSyncBundle, mirrorCliAdapterSyncBundle } from "../src/kernel/agent/cliAdapterLoader";
import factory from "../src/kernel/agent/adapters/factoryDefaultAdapter";
import { prepareManagedFactoryHome } from "../src/account-gateway/nativeProviders/factoryProvider";
import { unsealGcm } from "../src/infra/secretBox";
import { IndexDb, now } from "../src/kernel/db";
import { TranscriptStore } from "../src/kernel/transcriptStore";
import { RoomStore } from "../src/kernel/rooms/roomStore";
import { RoomService } from "../src/kernel/rooms/roomService";
import { RoomRunner } from "../src/kernel/rooms/roomRunner";
import { EventBus } from "../src/kernel/eventBus";
import { createMockRoomSubchannels } from "./helpers/roomTestSubchannel";
import { ModelPicker } from "../src/renderer/widgets/ChatCore/ModelPicker";
import { BotShortcut } from "../src/renderer/widgets/AppShell/BotShortcut";
import { subagentScope } from "../src/renderer/widgets/AppShell/SubagentPanel";
import { useWorkbench } from "../src/renderer/store/workbenchStore";
import { bindMessageFileView, openMessageFileTarget } from "../src/renderer/store/messageFiles";
import { readingPositions, cacheKey } from "../src/renderer/store/transcriptReadTracker";
import * as scroll from "../src/renderer/widgets/ChatCore/useTranscriptScroll";
import { mergeTranscriptByIdentityAndOrder } from "../src/renderer/store/transcriptSyncEngine";

function temp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "v0320-b1-tb-"));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const domain = "runtime-and-automation";
function commit(dir: string, baseRev: number, prompt: string, ratio: number) {
  const runtime = createDefaultUnifiedConfigDomains()[domain];
  return commitUnifiedConfig(dir, { machineId: "wsl", primaryWriterMachineId: "wsl", primaryWriterOnline: true,
    input: { baseRev, domains: { [domain]: { ...runtime, prompts: { morningEditorPromptOverride: prompt },
      botMaintenance: { highWaterRolloverRatio: ratio }, sharedFacts: [{ id: "shared-render", name: "共享渲染服务",
        currentFact: "节点已迁移到乙机", staleTerms: [], updatedAt: "2026-12-27", source: "验收回执" }] } } } });
}

it("V4 同进程热读主编提示词与水位，破坏当前 JSON 后恢复上一版", () => {
  const dataDir = temp();
  const read = () => [
    morningEditorialInputs({ dataDir, answeredIds: new Set(), briefs: [], roomsSummary: [] }).editor,
    stillHighAfterCompact({ ok: true, afterUsed: 71 }, 100, dataDir),
  ];
  commit(dataDir, 0, "上一版", .8);
  expect(read()).toEqual(["上一版",false]);
  commit(dataDir, 1, "热更新", .7);
  expect(read()).toEqual(["热更新",true]);
  fs.writeFileSync(path.join(configRootDir(dataDir),"revisions/2",domain+".json"), "{");
  expect(readCommittedUnifiedConfig(dataDir).current?.currentRev).toBe(1);
  expect(read()).toEqual(["上一版",false]);
});

it("V4 无依赖注释，两个项目正文引用共享事实，第三个保持原状", () => {
  const dataDir = temp();
  commit(dataDir, 0, "主编", .7);
  const projects = ["a","b","c"].map(name => {
    const cwd = path.join(dataDir,name);
    fs.mkdirSync(path.join(cwd,"docs/harness"), { recursive: true });
    fs.writeFileSync(path.join(cwd,"docs/harness/plan.md"), name === "c" ? "独立项目" : "使用共享渲染服务交付");
    return { name, projectId: name, cwd };
  });
  expect(syncSharedFactsToProjects({ dataDir, projects }).updatedProjects).toBe(2);
  expect(projects.map(p => fs.readFileSync(path.join(p.cwd,"docs/harness/plan.md"),"utf8").includes("节点已迁移到乙机")))
    .toEqual([true,true,false]);
});

const source = (version: string) => `export default {provider:"factory",prepareAuth(){return {env:{}}},
  buildSpawnArgs(){return {args:["acp"]}},parseCatalogAndEfforts(){return {models:[{modelId:"m"}]}},
  probeCacheKeyParts(){return ["${version}"]}}`;
const probe = { entryId: "factory", command: "droid", cliVersion: "1.42.0", adapterSha: "test-sha", configRev: 17, accountScope: "team" };

it("V4 真 ESM 按 SHA 加载，篡改、语法错误、缺方法逐个回退，双坏用内置", async () => {
  const dataDir = temp(), writer = { dataDir, machineId: "wsl", primaryWriterMachineId: "wsl" };
  const lastGood = writeCliAdapter(writer, source("previous"));
  const active = writeCliAdapter(writer, source("active"));
  const { file, dir } = assertAdapterWriter(writer);
  const select = async (ref: typeof active, backup?: typeof active) => {
    fs.writeFileSync(file, JSON.stringify({ updatedAt: now(), providers: { factory: { active: ref, lastGood: backup } } }));
    return loadCliAdapter(dataDir);
  };
  const loaded = await select(active,lastGood);
  expect(loaded.adapterSha).toBe(createHash("sha256").update(source("active")).digest("hex"));
  expect(loaded.adapter.probeCacheKeyParts(probe)).toEqual(["active"]);
  fs.writeFileSync(path.join(dir,active.file), source("different"));
  const syntax = writeCliAdapter(writer,"export default {");
  const missing = writeCliAdapter(writer, source("missing").replace("prepareAuth","unrelated"));
  for (const ref of [active,syntax,missing]) {
    const recovered = await select(ref,lastGood);
    expect(recovered.adapterSha).toBe(lastGood.sha256);
    expect(recovered.adapter.probeCacheKeyParts(probe)).toEqual(["previous"]);
  }
  const throwing = writeCliAdapter(writer,source("throws").replace('return ["throws"]','throw Error("test")'));
  expect((await select(throwing,lastGood)).adapter.probeCacheKeyParts(probe)).toEqual(["previous"]);
  expect((await select(syntax,missing)).adapterSha).toBe("builtin");
});

it("V4 内核 HTTP 拒绝无票据的适配器写入与切换", async () => {
  const authToken = randomUUID(), f = await fixture({ authToken });
  for (const op of ["write","switch"]) {
    const result = await new Promise<{ status?: number; body: string }>((resolve,reject) => {
      const req = request(f.url + "/api/settings/unified-config/cli-adapters/" + op,
        { method: "POST", headers: { authorization: "Bearer " + authToken, "content-type": "application/json", "x-syn-desktop-ui": "1" } },
        res => {
          let body = "";
          res.on("data", chunk => body += chunk);
          res.on("end", () => resolve({ status: res.statusCode, body }));
        });
      req.on("error",reject);
      req.end(JSON.stringify(op === "write" ? { source: source("denied") } : { provider: "factory" }));
    });
    expect(result.status,result.body).toBe(428);
    expect(result.body).toContain("architecture_or_service_switch");
  }
  expect(fs.existsSync(path.join(configRootDir(f.dataDir),"adapters/manifest.json"))).toBe(false);
});

it("V4 Factory 托管 HOME 只封装短期凭据，密钥和密文均为 0600", () => {
  const accountId = "offline";
  const { homeDir } = prepareManagedFactoryHome({ dataDir: temp(), accountId, vault: {
    list: () => [{ provider: "factory", accountId }],
    getAuth: () => ({ access_token: "temporary", refresh_token: "never-copy" }),
  } as never });
  const read = (name: string) => {
    const file = path.join(homeDir, ".factory", "auth.v2." + name);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    return fs.readFileSync(file,"utf8").trim();
  };
  const [nonce,tag,data] = read("file").split(":");
  expect(Buffer.from(nonce,"base64")).toHaveLength(16);
  const payload = unsealGcm(Buffer.from(read("key"),"base64"), { nonce,tag,data }, undefined, 16);
  expect(JSON.parse(payload.toString())).toEqual({ access_token: "temporary" });
});

it("V4 思考档位仅属于对应模型，未声明档位不继承，缓存键绑定四维", () => {
  const six = ["off","low","medium","high","xhigh","max"];
  const availableModels = [0,4,3,0].map((n,i) => ({ modelId: "m"+i,
    _meta: { factory: { supportedReasoningEfforts: six.slice(1,n+1) } } }));
  const { models } = factory.parseCatalogAndEfforts({ configOptions: [{ id: "reasoning_effort",
    currentValue: "high", options: six.map(value => ({value})) }] }, { currentModelId: "m0", availableModels });
  expect(models.map(m => m.efforts)).toEqual([six,six.slice(1,5),six.slice(1,4),undefined]);
  expect(factory.probeCacheKeyParts(probe)).toEqual(["1.42.0","test-sha","17","team"]);
});

function mount() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const div = document.createElement("div");
  document.body.append(div);
  const root = createRoot(div);
  onTestFinished(async () => {
    await act(async () => root.unmount());
    div.remove();
    vi.unstubAllGlobals();
  });
  return { div, root };
}

it.each([true,false])("V4 打开真实 ModelPicker，显示旧缓存时间，探测失败=%s", async failed => {
  const { root, div } = mount();
  const probeCachedAt = "2026-12-19T03:30:00Z";
  const entry = { id: "factory", label: "Factory", installed: true, command: "droid", probeCachedAt,
    ...(failed ? { probeSucceeded: false, probeError: "连接超时" } : {}),
    models: [{ modelId: "mini", name: "Mini" }], capabilities: { mcp: true, loadSession: true, cancel: true, nativeCompact: false } };
  await act(async () => root.render(h(ModelPicker, { entries: [entry], entryId: "factory", modelId: "mini", onSelect: vi.fn() })));
  await act(async () => div.querySelector<HTMLButtonElement>('[data-testid="unified-model-picker-trigger"]')!.click());
  const text = document.querySelector('[data-testid="model-picker-probe-status"]')?.textContent;
  expect(text).toContain(new Date(probeCachedAt).toLocaleString("zh-CN",{ hour12:false }));
  if (failed) expect(text).toContain("连接超时");
});

it("V5 RoomStore 并发 24 条，重开后席位上下文保留每条原话", async () => {
  const dir = temp(), rooms = new RoomStore(dir);
  const { roomId, members } = rooms.create({ title: "并发", members: ["a","b"].map(label => ({label, entryId:"mock"})) });
  const questions = Array.from({length:24}, (_,i) => "问题 " + i + "\n  不得改写。");
  await Promise.all(questions.map((content,i) => rooms.appendMessagesAtomic(roomId, [{
    messageId: "u"+i, kind: "user", roundId: "r"+i, mode: "mention", content, status: "ok", createdAt: now(),
  }])));
  const messages = new RoomStore(dir).get(roomId).messages;
  expect(messages.map(m => m.content).sort()).toEqual([...questions].sort());
  expect(new Set(messages.map(m => m.seq)).size).toBe(24);
  const service = new RoomService({ dir, bus: new EventBus(() => {}) });
  const prompts: string[] = [];
  const subchannels = createMockRoomSubchannels(async ({ prompt }) => {
    prompts.push(prompt);
    return { ok:true, text:"长答".repeat(9000) };
  }, { service });
  const runner = new RoomRunner({ dir, service, subchannels });
  const memberId = members[0].memberId;
  const ask = (prompt: string) => runner.runMentionRound(roomId,{ prompt,targetMemberIds:[memberId] });
  await ask("原席位问题");
  const binding = rooms.getSubchannels(roomId)[memberId];
  expect(binding.lastSeenSeq).toBeGreaterThan(0);
  const ensure = subchannels.ensureSubchannel.bind(subchannels);
  subchannels.ensureSubchannel = input => ensure({ ...input, existingThreadId:null });
  await ask("重建后问题");
  expect(rooms.getSubchannels(roomId)[memberId].activeThreadId).not.toBe(binding.activeThreadId);
  expect(prompts).toHaveLength(2);
  for (const q of [...questions,"原席位问题"]) expect(prompts[1]).toContain("[用户原话] "+q);
});

it("V5 助手仅直属与旧窗异常，主管只见自身未归档子树", () => {
  const row = (threadId: string, parentThreadId?: string, status = "idle", archived = false, botId?: string) =>
    ({ threadId, parentThreadId, archived, originKind: botId ? "bot" : "user", botId, status, lastActivityAt: now() });
  const threads = [row("assistant",undefined,"idle",false,"b"),row("lead","assistant"),row("other","assistant"),
    row("child","lead"),row("leaf","child"),row("gone","lead","idle",true),
    row("old",undefined,"idle",true,"b"),row("running","old","running"),row("error","old","error"),row("ended","old"),
    row("stranger",undefined,"idle",true,"x"),row("foreign","stranger","running")];
  const scope = (i: number) => {
    const {root,children} = subagentScope(threads[i] as never,{threads} as never);
    return [root?.threadId,children.map(c => c.threadId).sort()];
  };
  expect(scope(0)).toEqual(["assistant",["error","lead","other","running"]]);
  expect(scope(1)).toEqual(["lead",["child","leaf"]]);
});

it("V5 bots 文件点击保留主选区，离开后恢复默认", async () => {
  const state = useWorkbench.getState();
  const release = bindMessageFileView("bots");
  onTestFinished(() => { release(); useWorkbench.setState(state,true); });
  const target = { nodeId: "n", projectId: "p", threadId: "t", relPath: "doc.md" };
  await openMessageFileTarget(target);
  expect(useWorkbench.getState().pendingFilePreview).toMatchObject({ ...target, preserveMainSelection:true });
  release();
  await openMessageFileTarget(target);
  expect(useWorkbench.getState().pendingFilePreview?.preserveMainSelection).toBe(false);
});

it("V5 隐藏 BotShortcut 不读写主窗口阅读锚点", async () => {
  const state = useWorkbench.getState(), key = cacheKey("n","t");
  const position = { anchors: [{ id:"old",offset:42 }], expanded:[], detached:true };
  readingPositions.set(key,structuredClone(position));
  const hook = vi.spyOn(scroll,"useTranscriptScroll");
  onTestFinished(() => { hook.mockRestore(); readingPositions.delete(key); useWorkbench.setState(state,true); });
  const snapshot = { epoch:"e",seq:1, entries:[], projects:[], pendingApprovals:[], bots:[
    { botId:"b",name:"助手",entryId:"mock",mode:"persistent",activeThreadId:"t",status:"idle" }],
    threads:[{threadId:"t",title:"助手",projectId:"p",entryId:"mock",status:"idle"}] };
  useWorkbench.setState({nodes:{n:{config:{nodeId:"n"},status:"online",snapshot}}} as never);
  const {root} = mount();
  await act(async () => root.render(h(BotShortcut,{open:false,setOpen:vi.fn(),openFull:vi.fn()})));
  expect(hook).toHaveBeenCalled();
  expect(hook.mock.calls.every(([node,id]) => !node && !id)).toBe(true);
  await act(async () => root.render(null));
  expect(readingPositions.get(key)).toEqual(position);
});

it("V5 同 epoch 尾页刷新保留历史消息和 __prev_thread__ 游标", () => {
  const item = (threadId:string,itemId:string) => ({threadId,itemId,type:"user" as const,text:itemId,createdAt:now()});
  const oldestPageCursor = "__prev_thread__:old::a", epoch = "epoch";
  const current = item("new","b");
  const result = mergeTranscriptByIdentityAndOrder({items:[item("old","a"),current],oldestPageCursor,epoch,totalItems:1},
    {items:[current,item("new","c")],epoch,seq:3,hasMoreBefore:false,totalItems:2},"tail_refresh");
  expect(result.items.map(i=>i.itemId)).toEqual(["a","b","c"]);
  expect(result.oldestPageCursor).toBe(oldestPageCursor);
  expect(result.hasGap).toBe(false);
});

it("V5 SQLite 精确八表，重开后项目分组、消息和附件机器与绝对路径均在", () => {
  const dir = temp(), db = new IndexDb(dir);
  const {projectId} = db.createProject("local","项目",dir,false,"group-9");
  const {threadId} = db.createThread(projectId,"mock","消息");
  const sourceOrigin = { machineId:"remote", absolutePath:"/remote/doc.md",projectId,threadId };
  new TranscriptStore(dir).append({type:"user",threadId,itemId:"m",createdAt:now(),text:"附件",sourceOrigin,
    attachments:[{relPath:"doc.md",sourceOrigin}]});
  db.sql.close();
  const reopened = new IndexDb(dir);
  onTestFinished(() => reopened.sql.close());
  expect(reopened.sql.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map(r => r.name))
    .toEqual(["bots","idempotency_requests","notifications","projects","schedules","threads","toolbox_items","touched_files"]);
  expect(reopened.project(projectId).workspaceGroupId).toBe("group-9");
  expect(new TranscriptStore(dir).read(threadId)[0]).toMatchObject({ sourceOrigin,attachments:[{sourceOrigin}] });
});

it("V4 从机拒绝哈希篡改、非法文件名和同内容软链，拒绝时不提交清单", () => {
  const writer = { dataDir: temp(), machineId: "wsl", primaryWriterMachineId: "wsl" };
  const active = writeCliAdapter(writer, source("sync"));
  const { dir, file } = assertAdapterWriter(writer);
  fs.writeFileSync(file, JSON.stringify({ primaryWriterMachineId: "wsl", updatedAt: now(), providers: { factory: { active } } }));
  const bundle = exportCliAdapterSyncBundle(writer.dataDir)!;
  expect(bundle.files).toEqual({ [active.file]: source("sync") });
  const secondary = temp(), mirror = path.join(configRootDir(secondary), "adapters");
  const tampered = structuredClone(bundle);
  tampered.manifest.providers.factory.active!.sha256 = "0".repeat(64);
  expect(() => mirrorCliAdapterSyncBundle(secondary, tampered)).toThrow(/SHA-256/);
  const invalid = structuredClone(bundle);
  invalid.manifest.providers.factory.active!.file = "../escape.mjs";
  invalid.files = { "../escape.mjs": source("sync") };
  expect(() => mirrorCliAdapterSyncBundle(secondary, invalid)).toThrow();
  expect(fs.existsSync(path.join(configRootDir(secondary), "escape.mjs"))).toBe(false);
  fs.mkdirSync(mirror, { recursive: true });
  const target = path.join(mirror, active.file);
  fs.symlinkSync(path.join(dir, active.file), target);
  expect(() => mirrorCliAdapterSyncBundle(secondary, bundle)).toThrow(/路径异常/);
  expect(fs.lstatSync(target).isSymbolicLink()).toBe(true);
  expect(fs.existsSync(path.join(mirror, "manifest.json"))).toBe(false);
});
