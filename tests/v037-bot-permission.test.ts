import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { ConversationMeta } from "../src/kernel/conversationMeta";
import type { PermissionMode } from "../src/shared/protocol";
import { fixture } from "./kernelFixture";

async function permissionBot(mode: "oneshot" | "persistent" = "oneshot") {
  const f = await fixture();
  const script = join(f.root, "mock.mjs");
  writeFileSync(script, readFileSync(script, "utf8").replace('if(method==="initialize")', `
    const state = path.join(root,"access");
    const current = () => fs.existsSync(state) ? fs.readFileSync(state,"utf8") : "workspace-write";
    const options = () => [{id:"mode",type:"select",name:"mode",currentValue:current(),
      options:["read-only","workspace-write","agent-full-access"].map(value=>({name:value,value}))}];
    if(method==="session/new"||method==="session/load")
      return reply(id,{sessionId:p.sessionId||crypto.randomUUID(),configOptions:options()});
    if(method==="session/set_config_option"){
      if(fs.existsSync(path.join(root,"refuse")))return send({id,error:{code:-32000,message:"access denied"}});
      const apply=()=>{fs.writeFileSync(state,p.value);reply(id,{configOptions:options()})};
      if(!fs.existsSync(path.join(root,"hold")))return apply();
      const wait=setInterval(()=>{if(fs.existsSync(path.join(root,"continue"))){clearInterval(wait);apply()}},10);
      return;
    }
    if(method==="session/prompt")fs.appendFileSync(path.join(root,"observed"),current()+"\\n");
    if(method==="initialize")`));
  const { projectId } = await f.project();
  await f.client.updateProject(projectId, { defaultPermissionMode: "auto" });
  const bot = await f.client.createBot({ name: "当班核对", entryId: "mock", projectId, mode });
  const ask = (permissionMode?: PermissionMode, requestId = crypto.randomUUID()) => {
    const params = { text: "核对今天的班次", requestId, creationSource: "user" as const, permissionMode };
    return f.client.sendBotMessage(bot.botId, params);
  };
  const sent = () => {
    const file = join(f.root, "observed");
    return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : [];
  };
  return { f, ask, sent, bot, projectId, flag: (name: string) => writeFileSync(join(f.root, name), "") };
}

it("一次性助手从首句起等权限确认，不改旧对话，重发同一请求不重复执行", async () => {
  const { f, ask, sent, flag, projectId } = await permissionBot();
  const old = await ask();
  expect((await f.done(old.thread.threadId)).thread.effectivePermissionMode).toBe("auto");
  expect(sent()).toEqual(["workspace-write"]);
  flag("hold");
  const requestId = crypto.randomUUID();
  const next = await ask("ask", requestId);
  const id = next.thread.threadId;
  expect(id).not.toBe(old.thread.threadId);
  const thread = (await f.client.getThreadDetail(id)).thread;
  expect(thread).toMatchObject({ projectId, permissionMode: "ask", effectivePermissionMode: "ask" });
  await expect.poll(() => f.calls().some(c => c.method === "session/set_config_option" && c.params.value === "read-only")).toBe(true);
  expect(sent()).toEqual(["workspace-write"]);
  flag("continue");
  await f.done(id);
  expect(sent()).toEqual(["workspace-write", "read-only"]);
  expect((await ask("ask", requestId)).deduplicated).toBe(true);
  expect((await f.client.getThreadDetail(old.thread.threadId)).thread.effectivePermissionMode).toBe("auto");
  const after = await ask("bypass");
  await f.done(after.thread.threadId);
  expect(sent()).toEqual(["workspace-write", "read-only", "agent-full-access"]);
});

it("从历史入口向常驻助手发消息，权限在实际接收的会话上生效", async () => {
  const { f, ask, sent } = await permissionBot("persistent");
  const first = await ask();
  await f.done(first.thread.threadId);
  const next = await ask("ask");
  expect(next.thread.threadId).toBe(first.thread.threadId);
  expect((await f.done(next.thread.threadId)).thread.effectivePermissionMode).toBe("ask");
  expect(sent()).toEqual(["workspace-write", "read-only"]);
});

it("本地权限保存失败，不能发出消息或留下误激活的新会话，原请求可重试", async () => {
  const { f, ask, sent, bot } = await permissionBot();
  const req = crypto.randomUUID();
  const fn = vi.spyOn(ConversationMeta.prototype, "setThread").mockImplementationOnce(() => { throw Error("元数据写入失败"); });
  try {
    await expect(ask("ask", req)).rejects.toThrow("助手权限保存失败");
    expect(sent()).toEqual([]);
    const snapshot = await f.client.snapshot();
    expect(snapshot.threads.filter(t => t.botId === bot.botId)).toHaveLength(0);
    expect(snapshot.bots.find(b => b.botId === bot.botId)?.activeThreadId).toBeFalsy();
  } finally { fn.mockRestore(); }
  const next = await ask("ask", req);
  await f.done(next.thread.threadId);
  expect(sent()).toEqual(["read-only"]);
});

it("助手明确支持所选档但拒绝降权时，不能沿用更宽的原档位开工", async () => {
  const { f, ask, sent, flag } = await permissionBot();
  flag("refuse");
  const { thread } = await ask("ask");
  const detail = () => f.client.getThreadDetail(thread.threadId);
  await expect.poll(async () => (await detail()).thread.status, { interval: 20 }).not.toBe("running");
  expect(sent()).toEqual([]);
  expect((await detail()).thread.errorMessage).toContain("权限");
});

it("常驻助手忙时只拦本次换档，普通消息仍排队，等前一轮确认后两条都按原档运行", async () => {
  const { f, ask, sent, flag, bot } = await permissionBot("persistent");
  flag("hold");
  const start = await ask("ask");
  const id = start.thread.threadId;
  await expect.poll(() => f.calls().some(c => c.method === "session/set_config_option")).toBe(true);
  try {
    await expect(ask("bypass")).rejects.toThrow("本轮结束");
    const queued = await ask();
    expect(queued).toMatchObject({ thread: { threadId: id }, queued: true });
    const snapshot = await f.client.snapshot();
    expect(snapshot.bots.find(b => b.botId === bot.botId)?.supportsMessagePermission).toBe(true);
    expect(snapshot.threads.find(t => t.threadId === id)?.permissionMode).toBe("ask");
    expect(sent()).toEqual([]);
  } finally {
    flag("continue");
  }
  await expect.poll(sent, { timeout: 5000 }).toEqual(["read-only", "read-only"]);
  await f.done(id);
});
