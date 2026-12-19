import {it,expect,vi} from "vitest";
import { SwitchGuard, confirmSwitch } from "../src/kernel/upgrade/switchGuard";

it("defers ongoing work, rechecks immediately before switching and releases on failed restart",async()=>{
  const reasons=["待决定"];
  const pause=vi.fn();
  const guard=new SwitchGuard(()=>[...reasons],pause);
  await expect(guard.prepare()).rejects.toThrow("待决定");
  reasons.pop();
  const first=await guard.prepare();
  const finish=guard.beginWrite();
  await expect(confirmSwitch(first.socketPath)).rejects.toThrow("写入");
  finish();
  const second=await guard.prepare();
  const release=await confirmSwitch(second.socketPath);
  expect(pause).toHaveBeenCalledWith(true);
  expect(()=>guard.beginWrite()).toThrow("切换");
  release();
  await vi.waitFor(()=>expect(guard.switching).toBe(false));
  expect(pause).toHaveBeenLastCalledWith(false);
  guard.beginWrite()();
  await expect(confirmSwitch(second.socketPath)).rejects.toThrow();
});

import {randomUUID} from "node:crypto";
import {fixture} from "./kernelFixture";
import {RemoteKernelClient} from "../src/shared/remoteClient";

it("a new desktop client recovers the same waiting run and releases the queue once", async()=>{
  const token=randomUUID();
  const f=await fixture({authToken:token});
  const thread=await f.thread();
  const id=thread.threadId;
  await f.client.updateThread(id,{permissionMode:"ask"});
  const started=await f.message(id,"permission");
  await expect.poll(async()=>(await f.client.getThreadDetail(id)).pendingApprovals.length).toBe(1);
  const before=await f.client.getThreadDetail(id);
  const queued=await f.client.queueMessage(id,{requestId:randomUUID(),text:"next-002"});
  expect(queued.queued).toBe(true);
  const reconnected=new RemoteKernelClient(f.url,{token});
  const same=await reconnected.getThreadDetail(id);
  expect(same.epoch).toBe(before.epoch);
  expect(same.thread.acpSessionId).toBe(before.thread.acpSessionId);
  expect(same.thread.queuedCount).toBe(1);
  expect(same.pendingApprovals.map(a=>a.approvalId)).toEqual(before.pendingApprovals.map(a=>a.approvalId));
  const approvalId=same.pendingApprovals[0].approvalId;
  await reconnected.resolveApproval(id,approvalId,{optionId:"yes"});
  await expect.poll(async()=>(await reconnected.getThreadDetail(id)).items.some(i=>i.type==="assistant"&&i.text.includes("next-002"))).toBe(true);
  const after=await f.done(id);
  expect(after.thread.queuedCount).toBe(0);
  expect(after.pendingApprovals).toHaveLength(0);
  expect(after.items.filter(i=>i.type==="user").map(i=>i.text)).toEqual(["permission","next-002"]);
  expect(f.calls().filter(c=>c.method==="session/prompt")).toHaveLength(2);
  expect(started.runId).not.toBe(queued.runId);
});

it("keeps upgrade progress readable during a switch but refuses new work until it releases", async () => {
  const token = randomUUID();
  const f = await fixture({ authToken: token });
  const { threadId } = await f.thread();
  const blocked = vi.spyOn(SwitchGuard.prototype, "beginWrite").mockImplementation(() => {
    throw Object.assign(new Error("正在切换版本"), { status: 503 });
  });
  try {
    const status = await fetch(f.url + "/api/capabilities/fleet_upgrade_status/invoke", {
      method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({ input: {} }),
    });
    expect(status.status).toBe(200);
    expect((await status.json()).result).toMatchObject({ activeJob: null, history: [] });
    const call = (id: string, input: object) => fetch(f.url + "/api/capabilities/" + id + "/invoke", {
      method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({ input }),
    });
    expect((await call("fleet_upgrade_plan", { targetNodes: ["local"], targetVersion: "0.3.7" })).status).toBe(200);
    expect((await call("list_capabilities", {})).status).toBe(200);
    expect(blocked).not.toHaveBeenCalled();
    const staging = { fromReleaseFeed: true, stageFromFeed: true, releaseFeedLocalDir: f.root };
    expect((await call("fleet_upgrade_plan", staging)).status).toBe(503);
    expect((await call("fleet_upgrade_check_feed", { stage: true, releaseFeedLocalDir: f.root })).status).toBe(503);
    expect((await call("invoke_capability", { id: "fleet_upgrade_plan", input: staging })).status).toBe(503);
    blocked.mockClear();
    await expect(f.message(threadId, "arrived")).rejects.toThrow("正在切换版本");
    expect(blocked).toHaveBeenCalledOnce();
  } finally {
    blocked.mockRestore();
  }
  expect((await f.client.getThreadDetail(threadId)).items).toHaveLength(0);
  await f.message(threadId, "arrived");
  expect((await f.done(threadId)).items.filter(item => item.type === "user")).toHaveLength(1);
});
