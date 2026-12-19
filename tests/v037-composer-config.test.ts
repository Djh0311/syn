import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { resolveFastMode } from "../src/shared/fastMode";
import { findPermissionConfigOption, nativePermissionHint, translateSynPermissionToAgentValue } from "../src/shared/permissionTranslation";
import type { AcpConfigOption } from "../src/shared/protocol";
import { fixture } from "./kernelFixture";

const select = (id: string, values: string[], currentValue = values[0]) => ({
  id, name: id, type: "select" as const, interactive: true as const, currentValue,
  options: values.map(value => ({ value, name: value })),
});
const mode = select("mode", ["read-only", "workspace-write", "agent", "agent-full-access"]);
const fast = select("fast-mode", ["off", "on"]);
const plan = select("collaboration_mode", ["default", "plan"]);

it("uses separate, explicit permission and speed capabilities", () => {
  expect(findPermissionConfigOption([plan, fast, mode])).toBe(mode);
  expect(findPermissionConfigOption([select("mode", ["build","plan","ask"])])).toBeUndefined();
  expect(translateSynPermissionToAgentValue("bypass", mode)?.value).toBe("agent-full-access");
  expect(translateSynPermissionToAgentValue("auto", mode)?.value).toBe("workspace-write");
  expect(translateSynPermissionToAgentValue("ask", mode)?.value).toBe("read-only");
  expect(nativePermissionHint("bypass", [mode])).toContain("read-only");
  expect(nativePermissionHint("ask", [mode])).toBeUndefined();
  expect(resolveFastMode([mode, plan, fast])?.on).toBe("on");
  expect(resolveFastMode([select("speed",["standard","fast"])])?.on).toBe("fast");
  for (const option of [plan, mode, select("speed",["standard","ultrafast"]), select("speed",["standard","fast","ultra"]),
    select("fast-mode",["off","on"],"disabled"), {...fast,interactive:false,readOnlyReason:"fixed"}] as AcpConfigOption[]) {
    expect(resolveFastMode([option])).toBeUndefined();
  }
});

it("reads back permission and fast mode across two toggles, restart, downgrade and a refused write", async () => {
  const f = await fixture();
  const script = join(f.root, "mock.mjs");
  const options = [mode, fast, plan].map(({interactive: _, ...opt}) => opt);
  writeFileSync(script, readFileSync(script, "utf8").replace('if(method==="initialize")', `
    const state = path.join(root,"options.json");
    const opts = fs.existsSync(state) ? JSON.parse(fs.readFileSync(state,"utf8")) : ${JSON.stringify(options)};
    if(method==="session/new" || method==="session/load")return reply(id,{sessionId:p.sessionId||"interactive",configOptions:opts});
    if(method==="session/set_config_option"){
      if(fs.existsSync(path.join(root,"reject")))return send({id,error:{code:-32000,message:"write denied"}});
      opts.find(o=>o.id===p.configId).currentValue=p.value;
      fs.writeFileSync(state,JSON.stringify(opts));
      return reply(id,{configOptions:opts});
    }
    if(method==="initialize")`));
  const {threadId:id} = await f.thread();
  await f.client.updateThread(id, {permissionMode:"bypass"});
  await f.message(id, "first");
  const first = await f.done(id);
  expect(findPermissionConfigOption(first.runtime?.configOptions)?.currentValue).toBe("agent-full-access");
  for (const value of ["on", "off", "on", "off", "on"]) {
    const res = await f.client.setThreadConfigOption(id, {configId:"fast-mode",value});
    expect(resolveFastMode(res.runtime.configOptions)?.enabled).toBe(value === "on");
    expect(findPermissionConfigOption(res.runtime.configOptions)?.currentValue).toBe("agent-full-access");
  }
  await f.restart();
  await f.message(id,"reload");
  expect(resolveFastMode((await f.done(id)).runtime?.configOptions)?.enabled).toBe(true);
  expect(f.calls().some(x=>x.method==="session/load")).toBe(true);
  await f.client.updateThread(id,{permissionMode:"auto"});
  const current = async () => findPermissionConfigOption((await f.client.getThreadDetail(id)).runtime?.configOptions)?.currentValue;
  await expect.poll(current).toBe("workspace-write");
  await f.client.updateThread(id,{permissionMode:"ask"});
  await expect.poll(current).toBe("read-only");
  expect(f.calls().filter(x=>x.method==="session/set_config_option"&&x.params.configId==="collaboration_mode")).toHaveLength(0);
  writeFileSync(join(f.root,"reject"),"");
  await expect(f.client.setThreadConfigOption(id,{configId:"fast-mode",value:"off"})).rejects.toThrow();
  expect(resolveFastMode((await f.client.getThreadDetail(id)).runtime?.configOptions)?.enabled).toBe(true);
});

it("tracks the next queued turn until its own outcome, distinct from reading and cancellation", async () => {
  const f = await fixture();
  const {threadId:id} = await f.thread();
  await f.client.updateThread(id,{permissionMode:"ask"});
  await f.message(id,"permission");
  await expect.poll(async () => (await f.client.getThreadDetail(id)).pendingApprovals.length).toBe(1);
  const approval = (await f.client.getThreadDetail(id)).pendingApprovals[0];
  await f.client.queueMessage(id,{requestId:crypto.randomUUID(),text:"segments"});
  await f.client.resolveApproval(id,approval.approvalId,{optionId:"yes"});
  await expect.poll(() => f.calls().filter(c=>c.method==="session/prompt").length).toBe(2);
  const next = await f.client.getThreadDetail(id);
  expect(next.runtime?.lastOutcome).toBeUndefined();
  expect(next.runtime?.runStartedAt).toBeTruthy();
  writeFileSync(join(f.root,"finish"),"");
  expect((await f.done(id)).runtime?.lastOutcome).toBe("ok");
  await f.message(id, "permission");
  await expect.poll(async () => (await f.client.getThreadDetail(id)).pendingApprovals.length).toBe(1);
  await f.client.cancelThread(id);
  expect((await f.done(id)).runtime?.lastOutcome).toBe("cancelled");
});

it("快速开关一端被拒不会覆盖另一端写成的值，旧请求失败也保留智能体主动回读", async () => {
  const authToken = crypto.randomUUID();
  const f = await fixture({ authToken });
  const { RemoteKernelClient } = await import("../src/shared/remoteClient");
  const peer = new RemoteKernelClient(f.url, { token: authToken });
  const script = join(f.root, "mock.mjs");
  const options = [fast, mode].map(({ interactive: _, ...opt }) => opt);
  writeFileSync(script, readFileSync(script, "utf8").replace('if(method==="initialize")', `
    const state = path.join(root, "options.json");
    const opts = fs.existsSync(state) ? JSON.parse(fs.readFileSync(state,"utf8")) : ${JSON.stringify(options)};
    if(method==="session/new" || method==="session/load")return reply(id,{sessionId:p.sessionId||"interactive",configOptions:opts});
    if(method==="session/set_config_option"){
      opts.find(o=>o.id===p.configId).currentValue=p.value;
      const save=()=>{fs.writeFileSync(state,JSON.stringify(opts));reply(id,{configOptions:opts})};
      if(p.configId!=="fast-mode")return save();
      if(p.value==="off"){
        fs.writeFileSync(state,JSON.stringify(opts));
        update(p.sessionId,{sessionUpdate:"config_option_update", configOptions:opts});
      }
      const timer=setInterval(()=>{
        if(!fs.existsSync(path.join(root, "finish-"+p.value)))return;
        clearInterval(timer);
        if(p.value==="on")save();else send({id,error:{code:-32000,message:"write denied"}});
      },10);
      return;
    }
    if(method==="initialize")`));
  const { threadId: id } = await f.thread();
  await f.message(id, "first");
  await f.done(id);
  const current = async (client = f.client) => resolveFastMode((await client.getThreadDetail(id)).runtime?.configOptions)?.enabled;
  expect(await current()).toBe(false);
  const accepted = f.client.setThreadConfigOption(id, { configId: "fast-mode", value: "on" });
  await expect.poll(() => f.calls().some(c => c.method === "session/set_config_option" && c.params.configId === "fast-mode")).toBe(true);
  await expect(peer.setThreadConfigOption(id, { configId: "fast-mode", value: "off" })).rejects.toMatchObject({ status: 409 });
  writeFileSync(join(f.root, "finish-on"), "");
  await accepted;
  expect(await current(peer)).toBe(true);
  const rejected = expect(peer.setThreadConfigOption(id, { configId: "fast-mode", value: "off" })).rejects.toThrow();
  await expect.poll(() => current()).toBe(false);
  writeFileSync(join(f.root, "finish-off"), "");
  await rejected;
  expect(await current()).toBe(false);
  expect(await current(peer)).toBe(false);
  expect(JSON.parse(readFileSync(join(f.root, "options.json"), "utf8"))[0].currentValue).toBe("off");
});
