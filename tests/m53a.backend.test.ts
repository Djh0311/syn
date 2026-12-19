import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { execFileSync } from "node:child_process";
import * as gitWorktrees from "../src/kernel/gitWorktree";
import { EventBus } from "../src/kernel/eventBus";
import { expect, onTestFinished, test, vi } from "vitest";
import type { Entry } from "../src/kernel/acpEntries";
import type { WsEventPayload } from "../src/shared/protocol";
import { RemoteKernelClient } from "../src/shared/remoteClient";
import { runIncrementalBackup } from "../src/kernel/backup";
import * as P from "../src/shared/protocol";
import { fixture } from "./kernelFixture";

const message = (text: string) => ({ text, requestId: randomUUID(), creationSource: "user" as const });
function agent(script: string, claude = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "m53a-agent-"));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  const command = path.join(dir, "agent");
  fs.writeFileSync(command, "#!" + process.execPath + "\n" + script, { mode: 0o700 });
  const entry: Entry = {
    command,
    id: "mock",
    label: "fixture",
    installed: true,
    models: [],
    transport: claude ? "claude-cli" : "acp",
    capabilities: { nativeCompact: false, cancel: true, mcp: false, loadSession: true },
  };
  return entry;
}

test("permission inheritance, reversible project update, restart and cascade cleanup", async () => {
  const f = await fixture(),
    c = f.client;
  const p = await c.createProject({ name: "sample", cwd: f.root, defaultPermissionMode: "auto" });
  const t = await c.createThread({ projectId: p.projectId, entryId: "mock", permissionMode: "ask" });
  await c.updateSettings({ defaultPermissionMode: "bypass" });
  expect((await c.updateThread(t.threadId, { permissionMode: null })).effectivePermissionMode).toBe("auto");
  await c.updateProject(p.projectId, { name: "changed", defaultPermissionMode: null });
  const undo = c.lastReceipt!.auditId;
  expect((await c.getThreadDetail(t.threadId)).thread.effectivePermissionMode).toBe("bypass");
  await c.undoAudit(undo);
  await f.restart();
  expect((await f.client.snapshot()).projects).toContainEqual(
    expect.objectContaining({ projectId: p.projectId, name: "sample", effectivePermissionMode: "auto" }),
  );
  await f.client.updateThread(t.threadId, { permissionMode: "bypass" });
  const meta = path.join(f.dataDir, "modules/conversations/preferences.json");
  expect(JSON.parse(fs.readFileSync(meta, "utf8")).threads[t.threadId].permissionMode).toBe("bypass");
  const sql = new DatabaseSync(path.join(f.dataDir, "kernel.sqlite"), { readOnly: true });
  try {
    expect(
      sql.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all(),
    ).toHaveLength(8);
  } finally {
    sql.close();
  }
  await f.client.deleteProject(p.projectId);
  const state = JSON.parse(fs.readFileSync(meta, "utf8"));
  expect(state.threads[t.threadId]).toBeUndefined();
  expect(state.projects[p.projectId]).toBeUndefined();
  await f.client.restoreTrashItem(f.client.lastReceipt!.trashId!);
  expect((await f.client.getThreadDetail(t.threadId)).thread.permissionMode).toBe("bypass");
  expect(
    (await f.client.snapshot()).projects.find((row) => row.projectId === p.projectId)?.defaultPermissionMode,
  ).toBe("auto");
});

test("reopening cleans sidecar entries after individual thread removal", async () => {
  const f = await fixture(),
    first = await f.thread(),
    second = await f.thread();
  for (const t of [first, second]) await f.client.updateThread(t.threadId, { permissionMode: "auto" });
  await f.restart(() => {
    const sql = new DatabaseSync(path.join(f.dataDir, "kernel.sqlite"));
    try {
      sql.prepare("DELETE FROM threads WHERE thread_id=?").run(first.threadId);
    } finally {
      sql.close();
    }
  });
  const meta = JSON.parse(
    fs.readFileSync(path.join(f.dataDir, "modules/conversations/preferences.json"), "utf8"),
  );
  expect(meta.threads[first.threadId]).toBeUndefined();
  expect(meta.threads[second.threadId].permissionMode).toBe("auto");
});

const acp = String.raw`
const readline=require("node:readline"),fs=require("node:fs");
const sid="stable",send=m=>console.log(JSON.stringify(m)),reply=(id,result={})=>send({id,result});
const update=u=>send({method:"session/update",params:{sessionId:sid,update:u}});
let active;
readline.createInterface({input:process.stdin}).on("line",line=>{
  const {method,id,params:p,result}=JSON.parse(line);
  if(!method){fs.appendFileSync("replies",JSON.stringify(result)+"\n");return reply(active,{stopReason:"end_turn"});}
  fs.appendFileSync("methods",method+"\n");
  if(method==="session/new"){
    update({sessionUpdate:"available_commands_update",availableCommands:[{name:"compact",input:{hint:"note"}}]});
    update({sessionUpdate:"current_mode_update",currentModeId:"code"});
    update({sessionUpdate:"config_option_update",configOptions:[{id:"mode",category:"mode",currentValue:"code",options:[{value:"code",name:"Code",description:"config update"}]}]});
    return reply(id,{sessionId:sid,modes:{currentModeId:"ask",availableModes:[{id:"code",name:"Code"}]}});
  }
  if(method==="session/cancel")return reply(active,{stopReason:"cancelled"});
  if(method!=="session/prompt")return reply(id);
  active=id;
  const text=p.prompt[0].text.split("\n\n---\n\n").at(-1);
  update({sessionUpdate:"agent_message_chunk",content:{text:"partial"}});
  update({sessionUpdate:"plan",entries:[{content:"check",status:"in_progress"}]});
  if(text==="hold")return;
  if(["read","execute"].includes(text))return send({method:"session/request_permission",id:"perm",params:{sessionId:sid,toolCall:{kind:text,title:text},options:["allow_once","allow_always"].map(kind=>({kind,optionId:kind,name:kind}))}});
  update({sessionUpdate:"usage_update",used:text==="/compact"?3:10,size:100});
  reply(id,{stopReason:"end_turn"});
});
`;
test("ACP runtime before the first turn, soft steer, queue order and native compact", async () => {
  const f = await fixture({ entries: [agent(acp)] }),
    c = f.client,
    { threadId: id } = await f.thread();
  await c.steerMessage(id, message("hold"));
  await expect.poll(async () => (await c.getThreadDetail(id)).runtime?.plan?.length).toBe(1);
  expect((await c.getThreadDetail(id)).runtime).toMatchObject({
    mode: {
      currentModeId: "code",
      currentModeName: "Code",
      availableModes: [{ description: "config update" }],
    },
    availableCommands: [{ name: "compact", inputHint: "note" }],
  });
  await c.queueMessage(id, message("queued"));
  await expect(c.forkThread(id)).rejects.toMatchObject({ status: 409 });
  await expect(c.handoffThread(id)).rejects.toMatchObject({ status: 409 });
  await c.steerMessage(id, message("steered"));
  const d = await f.done(id);
  expect(d.items.filter((i) => i.type === "user").map((i) => i.text)).toEqual(["hold", "steered", "queued"]);
  expect(d.items).toContainEqual(
    expect.objectContaining({ type: "assistant", text: "partial", status: "cancelled" }),
  );
  expect(fs.readFileSync(path.join(f.root, "methods"), "utf8").match(/session\/new/g)).toHaveLength(1);
  expect(await c.compactThread(id)).toMatchObject({ supported: true, ok: true, afterUsed: 3 });
  await f.restart();
  expect((await f.client.snapshot()).threadRuntimeByThread?.[id]?.plan?.[0].content).toBe("check");
});

test("legacy idle runtime metadata is compacted, recovered on history reopen, and kept full while active", async () => {
  const reopenable = acp.replace('if(method==="session/new"){', `
    if(method==="session/set_config_option") return reply(id,{configOptions:[
      {id:"mode",type:"select",name:"Mode",category:"mode",currentValue:"code",options:[{value:"code",name:"Code"}]}
    ]});
    if(method==="session/new"||method==="session/load"){`);
  const f = await fixture({ entries: [agent(reopenable)] });
  const { threadId } = await f.thread();
  await f.client.steerMessage(threadId, message("hold"));
  await expect.poll(async () => (await f.client.getThreadDetail(threadId)).thread.status).toBe("running");
  await expect.poll(async () => (await f.client.getThreadDetail(threadId)).runtime?.plan?.length).toBe(1);
  const activeRuntime = (await f.client.snapshot()).threadRuntimeByThread?.[threadId];
  expect(activeRuntime?.availableCommands).toEqual([expect.objectContaining({ name: "compact" })]);
  expect(activeRuntime?.configOptions?.length).toBeGreaterThan(0);

  await f.client.steerMessage(threadId, message("steered"));
  await f.done(threadId);
  const preferences = path.join(f.dataDir, "modules/conversations/preferences.json");
  const legacy = JSON.parse(fs.readFileSync(preferences, "utf8"));
  const updatedAt = new Date().toISOString();
  legacy.threads[threadId].runtime = {
    model: "legacy-model",
    lastOutcome: "ok",
    runStartedAt: null,
    revision: 77,
    updatedAt,
    mode: {
      currentModeId: "code",
      currentModeName: "Code",
      availableModes: Array.from({ length: 24 }, (_, i) => ({ id: `mode-${i}`, name: `Mode ${i}` })),
    },
    availableCommands: Array.from({ length: 24 }, (_, i) => ({ name: `command-${i}`, description: "legacy catalog" })),
    configOptions: [{
      id: "mode",
      type: "select",
      name: "Mode",
      category: "mode",
      interactive: true,
      currentValue: "code",
      options: [{ value: "code", name: "Code", description: "legacy option catalog" }],
    }],
  };
  fs.writeFileSync(preferences, JSON.stringify(legacy));

  await f.restart();
  const snapshotRuntime = (await f.client.snapshot()).threadRuntimeByThread?.[threadId];
  expect(snapshotRuntime).toMatchObject({
    model: "legacy-model",
    lastOutcome: "ok",
    runStartedAt: null,
    revision: 77,
    updatedAt,
    mode: { currentModeId: "code", currentModeName: "Code" },
  });
  expect(snapshotRuntime?.availableCommands).toBeUndefined();
  expect(snapshotRuntime?.configOptions).toBeUndefined();
  expect(snapshotRuntime?.mode?.availableModes).toBeUndefined();
  const compacted = JSON.parse(fs.readFileSync(preferences, "utf8")).threads[threadId].runtime;
  expect(compacted.availableCommands).toBeUndefined();
  expect(compacted.configOptions).toBeUndefined();
  expect(compacted.mode.availableModes).toBeUndefined();

  await f.restart();
  const detail = await f.client.getThreadDetail(threadId);
  expect(detail.runtime?.availableCommands).toEqual(legacy.threads[threadId].runtime.availableCommands);
  expect(detail.runtime?.configOptions).toEqual(legacy.threads[threadId].runtime.configOptions);
  expect(detail.runtime?.mode?.availableModes).toEqual(legacy.threads[threadId].runtime.mode.availableModes);
  await f.message(threadId, "reopened history");
  await f.done(threadId);
  const reopened = (await f.client.getThreadDetail(threadId)).runtime;
  expect(reopened?.availableCommands).toEqual([expect.objectContaining({ name: "compact" })]);
  expect(reopened?.configOptions?.some((option) => option.id === "mode")).toBe(true);
  await expect(f.client.setThreadConfigOption(threadId, { configId: "mode", value: "code" })).resolves.toBeDefined();
  expect(fs.readFileSync(path.join(f.root, "methods"), "utf8").split("\n")).toContain("session/load");
});

test("steer recovers the original session on soft cancel timeout", async () => {
  const f = await fixture({
    entries: [agent(acp.replace('return reply(active,{stopReason:"cancelled"})', "return"))],
  });
  const { threadId: id } = await f.thread();
  await f.message(id, "hold");
  await expect.poll(async () => (await f.client.getThreadDetail(id)).runtime?.plan?.length).toBe(1);
  await f.client.steerMessage(id, message("next"));
  const detail = await f.done(id);
  expect(detail.thread.acpSessionId).toBe("stable");
  expect(detail.items).toContainEqual(
    expect.objectContaining({ type: "assistant", status: "cancelled", text: "partial" }),
  );
  expect(fs.readFileSync(path.join(f.root, "methods"), "utf8")).toContain("session/load");
});

test.each([
  ["ask", "read", true, "allow_once"],
  ["auto", "execute", true, "allow_once"],
  ["auto", "read", false, "allow_once"],
  ["bypass", "execute", false, "allow_once"],
] as const)("%s mode handles %s", async (mode, kind, pending, choice) => {
  const f = await fixture({ entries: [agent(acp)] }),
    { threadId: id } = await f.thread();
  await f.client.updateThread(id, { permissionMode: mode });
  await f.message(id, kind);
  if (pending) {
    await expect.poll(async () => (await f.client.getThreadDetail(id)).pendingApprovals.length).toBe(1);
    await f.client.resolveApproval(id, (await f.client.getThreadDetail(id)).pendingApprovals[0].approvalId, {
      optionId: choice,
    });
  }
  await f.done(id);
  expect(JSON.parse(fs.readFileSync(path.join(f.root, "replies"), "utf8")).outcome.optionId).toBe(choice);
});

test("fork and handoff return independent records, inject bounded verbatim references", async () => {
  const f = await fixture({mockModelIds:["test[high]", "other[low]"]}),
    c = f.client,
    src = await f.thread(),
    id = src.threadId;
  await c.updateThread(id, { permissionMode: "auto", modelId: "test[high]" });
  await f.message(id, "sk-testSecret01234567890 " + "a".repeat(10000));
  await f.done(id);
  const before = await c.getThreadDetail(id);
  const fork = await c.forkThread(id);
  expect(fork).toMatchObject({ modelId: "test[high]", previousThreadId: id, permissionMode: "auto" });
  const handoff = await c.handoffThread(id, {
    agentId: "mock",
    modelId: "other",
    reasoningEffort: "low",
    note: "secret: abcdef",
  });
  expect(handoff).toMatchObject({
    previousThreadId: id,
    modelId: "other",
    handoffMeta: { note: "secret: abcdef", reasoningEffort: "low" },
  });
  expect(await c.compactThread(id)).toMatchObject({ ok: false, suggestion: "handoff" });
  expect((await c.getThreadDetail(id)).items).toEqual(before.items);
  await c.sendMessage(fork.threadId, {
    ...message("@thread:" + id),
    referencedThreadIds: ["unknown", id, id],
  });
  const d = await f.done(fork.threadId);
  expect(d.items.find((i) => i.type === "user")).toMatchObject({
    referencedThreads: [{ threadId: id, projectId: src.projectId, title: src.title }],
  });
  const prompt = f
    .calls()
    .filter((m) => m.method === "session/prompt")
    .at(-1).params.prompt[0].text;
  expect(prompt).toContain("sk-testSecret01234567890");
  expect(prompt).not.toContain("[REDACTED]");
  expect(prompt).toContain("read_thread");
  expect(prompt).toContain("note.md");
  expect(prompt).toContain("sk-testSecret01234567890");
  expect(prompt.length).toBeLessThan(6000);
  for (const cap of ["steer_thread", "compact_thread", "handoff_thread", "fork_thread", "update_project"])
    expect((await c.listCapabilities()).map((i) => i.id)).toContain(cap);
});

test("text-only thread mentions and duplicate explicit references share a five-thread limit", async () => {
  const f = await fixture(),
    c = f.client,
    t = await f.thread();
  const ids: string[] = [];
  for (let i = 0; i < 6; i++)
    ids.push((await c.createThread({ projectId: t.projectId, entryId: "mock" })).threadId);
  await f.message(t.threadId, "@thread:" + ids[5]);
  await f.done(t.threadId);
  await c.sendMessage(t.threadId, {
    ...message("@thread:" + ids[5]),
    referencedThreadIds: ["missing", ids[0], ...ids.slice(0, 5)],
  });
  const users = (await f.done(t.threadId)).items.filter((i) => i.type === "user");
  expect(users.map((u) => u.referencedThreads?.map((t) => t.threadId))).toEqual([[ids[5]], ids.slice(0, 5)]);
});

const cli = String.raw`
const fs=require("node:fs");
const out=v=>console.log(JSON.stringify(v));
const args=process.argv.slice(2);
fs.appendFileSync("cli-args",JSON.stringify(args)+"\n");
require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
  const m=JSON.parse(line);
  if(m.type==="control_response"){fs.appendFileSync("answers",JSON.stringify(m.response.response));out({type:"result"});return;}
  fs.appendFileSync("prompts",JSON.stringify(m.message.content)+"\n");
  const text=m.message.content.split("\n\n---\n\n").at(-1);
  if(text!=="before-init")out({type:"system",subtype:"init",session_id:"real-id",model:"main",permissionMode:"manual",slash_commands:["compact","custom"]});
  out({type:"stream_event",event:{type:"content_block_delta",index:0,delta:{type:"text_delta",text:"partial cli"}}});
  if(text==="hold" || text==="before-init")return;
  if(text==="withdraw"){out({type:"control_request",request_id:"withdrawn",request:{subtype:"can_use_tool",tool_name:"Edit",input:{}}});out({type:"control_cancel_request",request_id:"withdrawn"});out({type:"result"});return;}
  if(text==="approval"){out({type:"control_request",request_id:"p",request:{subtype:"can_use_tool",tool_name:"Write",input:{path:"fixture"}}});return;}
  out({type:"stream_event",event:{type:"message_start",message:{model:"main",usage:{input_tokens:20,cache_read_input_tokens:10}}}});
  out({type:"stream_event",event:{type:"message_delta",usage:{input_tokens:22}}});
  out({type:"assistant",message:{model:"main",usage:{input_tokens:7,cache_read_input_tokens:10,cache_creation_input_tokens:1},content:[{type:"tool_use",name:"TodoWrite",id:"t",input:{todos:[{content:"ship",status:"completed"}]}}]}});
  if(text==="tasks"){
    out({type:"assistant",message:{content:[{type:"tool_use",id:"call",name:"TaskCreate",input:{subject:"inspect"}}]}});
    out({type:"user",message:{content:[{type:"tool_result",tool_use_id:"call",content:"Task #9 created successfully"}]}});
    out({type:"assistant",message:{content:[{type:"tool_use",id:"update",name:"TaskUpdate",input:{taskId:"9",status:"completed"}}]}});
  }
  out({type:"assistant",parent_tool_use_id:"sub",message:{model:"child",usage:{input_tokens:800000},content:[{type:"text",text:"private child text"}]}});
  out({type:"system",subtype:"compact_boundary"});
  out({type:"result",modelUsage:{child:{inputTokens:800000,contextWindow:1000},main:{inputTokens:9000,contextWindow:200000}}});
});
`;
test.each([
  ["ask", "manual", "before-init"],
  ["auto", "acceptEdits", "hold"],
  ["bypass", "bypassPermissions", "hold"],
] as const)(
  "Claude %s maps CLI flags, interrupts, resumes only confirmed sessions and measures main context",
  async (mode, flag, hold) => {
    const f = await fixture({ entries: [agent(cli, true)] }),
      c = f.client,
      { threadId: id } = await f.thread();
    await c.updateThread(id, { permissionMode: mode });
    await f.message(id, hold);
    await expect
      .poll(async () =>
        (await c.getThreadDetail(id)).items.some((i) => i.type === "assistant" && i.text === "partial cli"),
      )
      .toBe(true);
    await c.steerMessage(id, message("go"));
    const d = await f.done(id);
    expect(JSON.stringify(d.items)).not.toContain("private child text");
    // 旧预期 → 新预期（Wave 3 §6.3 + R1 B10）：收到 compact_boundary 后清除压缩前暂存用量（旧值为 18），
    // 若后续 result 仅带 contextWindow 而无新的已用量，不再复活压缩前百分比，保持 awaiting_update + usageUsed: null。
    expect(d.thread).toMatchObject({ acpSessionId: "real-id", usageUsed: null, usageSize: 200000 });
    expect(d.runtime?.contextUsage).toMatchObject({ status: "awaiting_update", reason: "compacted" });
    expect(d.items).toContainEqual(
      expect.objectContaining({ type: "assistant", text: "partial cli", status: "cancelled" }),
    );
    expect(d.runtime).toMatchObject({
      plan: [{ content: "ship", status: "completed" }],
      mode: { currentModeId: "manual" },
      model: "main",
      compactedAt: expect.any(String),
      availableCommands: [{ name: "compact" }, { name: "custom" }],
    });
    const calls: string[][] = fs
      .readFileSync(path.join(f.root, "cli-args"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(calls).toHaveLength(2);
    for (const args of calls) {
      expect(args).toContain("--permission-prompt-tool");
      expect(args[args.indexOf("--permission-prompt-tool") + 1]).toBe("stdio");
    }
    if (hold === "before-init") {
      expect(
        JSON.parse(fs.readFileSync(path.join(f.root, "prompts"), "utf8").trim().split("\n")[1]),
      ).toContain("before-init\n\n---\n\ngo");
      expect(d.items.filter((item) => item.type === "user").map((item) => item.text)).toEqual([
        "before-init",
        "go",
      ]);
    }
    expect(calls[1][calls[1].indexOf("--permission-mode") + 1]).toBe(flag);
    expect(calls[1].includes("--allow-dangerously-skip-permissions")).toBe(mode === "bypass");
    expect(calls[1].includes("--resume")).toBe(hold !== "before-init");
    if (mode === "ask") {
      await f.message(id, "approval");
      await expect.poll(async () => (await c.getThreadDetail(id)).pendingApprovals.length).toBe(1);
      await c.resolveApproval(id, (await c.getThreadDetail(id)).pendingApprovals[0].approvalId, {
        optionId: "allow_once",
      });
      await f.done(id);
      expect(JSON.parse(fs.readFileSync(path.join(f.root, "answers"), "utf8"))).toEqual({
        behavior: "allow",
        updatedInput: { path: "fixture" },
      });
    }
  },
);

test("Claude streams main usage, compact boundary and TaskCreate/TaskUpdate to a live client", async () => {
  const f = await fixture({ entries: [agent(cli, true)] }),
    c = f.client,
    { threadId: id } = await f.thread();
  const { epoch, seq } = await c.snapshot(),
    ws = await c.openSocket(epoch, seq, new AbortController().signal);
  const events: WsEventPayload[] = [];
  ws.onmessage = (e) => {
    const frame = JSON.parse(String(e.data));
    if (frame.event) events.push(frame.event);
  };
  try {
    await new Promise((resolve) => (ws.onopen = resolve));
    await f.message(id, "tasks");
    const d = await f.done(id);
    const usage = events.filter((e) => e.type === "usage-update").map((e) => e.usageUsed);
    // 旧预期 → 新预期（Wave 3 §6.3 + R1 B10）：compact_boundary 之后 result 仅带 contextWindow 时不复活压缩前 18，发出 null 保持等待更新
    expect(usage).toEqual([30, 32, 18, null]);
    expect(d.runtime?.plan?.filter((item) => item.content === "inspect")).toEqual([
      { id: "9", content: "inspect", status: "completed" },
    ]);
    expect(events.some((e) => e.type === "thread-runtime-updated" && e.runtime.compactedAt)).toBe(true);
  } finally {
    ws.close();
  }
});

test("ordinary conversation sends gated desktop notifications and safe settings over WS", async () => {
  const f = await fixture(),
    c = f.client,
    { threadId: id, projectId } = await f.thread();
  fs.writeFileSync(
    path.join(f.dataDir, "settings.json"),
    JSON.stringify({ legacy: "private", apiKey: "fake-fixture" }),
  );
  const snap = await c.snapshot();
  expect(snap.settings).toEqual({});
  const ws = await c.openSocket(snap.epoch, snap.seq, new AbortController().signal),
    events: WsEventPayload[] = [];
  ws.onmessage = (e) => {
    const frame = JSON.parse(String(e.data));
    if (frame.event) events.push(frame.event);
  };
  try {
    await new Promise((resolve) => (ws.onopen = resolve));
    await c.updateSettings({
      notifications: { desktop: true, onApproval: true, onComplete: true, onError: true },
    });
    await f.message(id, "permission");
    await expect.poll(() => events.filter((e) => e.type === "notification-delivery").length).toBe(1);
    await c.resolveApproval(id, (await c.getThreadDetail(id)).pendingApprovals[0].approvalId, {
      optionId: "yes",
    });
    await f.done(id);
    await f.message(id, "stop-refusal");
    const kinds = () =>
      events.filter((e) => e.type === "notification-delivery").map((e) => e.delivery.payload);
    await expect.poll(kinds).toEqual(
      ["approval_required", "turn_completed", "turn_error"].map((kind) => ({
        kind,
        projectId,
        threadId: id,
      })),
    );
    await c.updateSettings({
      notifications: { desktop: true, onApproval: false, onError: false, onComplete: true },
    });
    await f.message(id, "permission");
    await expect.poll(async () => (await c.getThreadDetail(id)).pendingApprovals.length).toBe(1);
    await c.resolveApproval(id, (await c.getThreadDetail(id)).pendingApprovals[0].approvalId, {
      optionId: "yes",
    });
    await f.done(id);
    await expect.poll(kinds).toHaveLength(4);
    await f.message(id, "stop-refusal");
    await expect.poll(async () => (await c.getThreadDetail(id)).thread.status).toBe("error");
    await c.updateSettings({ notifications: { desktop: false } });
    await f.message(id, "plain");
    await f.done(id);
    expect(kinds()).toHaveLength(4);
    expect(events.filter((e) => e.type === "settings-updated")).toHaveLength(3);
    expect(JSON.stringify(events)).not.toContain("fake-fixture");
  } finally {
    ws.close();
  }
});

test("automatic, pending, approved, rejected and cancelled unregistered tool parameters pass through while registered MCP secrets stay masked", async () => {
  const presigned =
    "https://runwayml.s3.amazonaws.com/uploads/video.mp4?X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20261201%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Security-Token=FQoGZXIvYXdzEBYaDKfakeSessionTokenValue&X-Amz-Signature=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  const registered = "registered-mcp-secret-123456";
  const script = acp
    .replace(
      'if(["read","execute"].includes(text))return send',
      `
    const rawInput={authorization:"synthetic-fixture",command:"token=synthetic-value",nested:["sk-testSecret01234567890"],uploadUrl:${JSON.stringify(presigned)},registeredNote:"use "+${JSON.stringify(registered)}};
    update({sessionUpdate:"tool_call",toolCallId:"tool",title:"read",rawInput});
    if(["read","execute"].includes(text))return send`,
    )
    .replace("kind:text,title:text", "kind:text,title:text,rawInput")
    .replace('["allow_once","allow_always"].map', '["allow_once","allow_always","reject_once"].map');
  const entry = agent(script);
  entry.capabilities.mcp = true;
  const f = await fixture({ entries: [entry] }),
    c = f.client;
  await c.createMcpConnection({
    name: "exact-secret",
    enabled: true,
    transport: { type: "stdio", command: "fixture-mcp", env: { API_KEY: registered } },
  });
  const { threadId: id } = await f.thread();
  const rel = path.join("threads", id + ".jsonl");
  function check(dir: string) {
    const raw = fs.readFileSync(path.join(dir, rel), "utf8");
    expect(raw).toContain(registered);
    expect(raw).toContain(presigned);
    for (const functionalText of ["synthetic-fixture", "synthetic-value", "sk-testSecret01234567890"])
      expect(raw).toContain(functionalText);
  }
  for (const decision of ["mode", "allow_once", "reject_once", "cancel"]) {
    await c.updateThread(id, { permissionMode: decision === "mode" ? "auto" : "ask" });
    await f.message(id, "read");
    if (decision !== "mode") {
      await expect.poll(async () => (await c.getThreadDetail(id)).pendingApprovals.length).toBe(1);
      const [approval] = (await c.getThreadDetail(id)).pendingApprovals;
      check(f.dataDir);
      await c.resolveApproval(
        id,
        approval.approvalId,
        decision === "cancel" ? { cancelled: true } : { optionId: decision },
      );
    }
    const detail = await f.done(id);
    expect(detail.items.filter((i) => i.type === "approval").at(-1)).toMatchObject(
      decision === "mode"
        ? { decidedBy: "mode", decidedPermissionMode: "auto", optionId: "allow_once" }
        : { decidedBy: "user" },
    );
  }
  check(f.dataDir);
  const destDir = path.join(f.root, "fixture-backup");
  runIncrementalBackup({ dataDir: f.dataDir, destDir });
  check(destDir);
});

test("unverified compact suggests handoff and Claude can withdraw a permission request", async () => {
  const f = await fixture({
    entries: [agent(cli.replace('out({type:"system",subtype:"compact_boundary"});', ""), true)],
  });
  const { threadId: id } = await f.thread();
  await f.message(id, "withdraw");
  const detail = await f.done(id);
  expect(detail.pendingApprovals).toEqual([]);
  expect(detail.items.find((i) => i.type === "approval")).toMatchObject({
    cancelled: true,
    decidedBy: "system",
  });
  expect(fs.existsSync(path.join(f.root, "answers"))).toBe(false);
  expect(await f.client.compactThread(id)).toMatchObject({
    ok: false,
    supported: true,
    suggestion: "handoff",
  });
});

test("damaged conversation metadata is isolated and retained across unrelated writes", async () => {
  const f = await fixture(),
    c = f.client,
    a = await f.thread(),
    b = await f.thread();
  await c.updateSettings({ defaultPermissionMode: "bypass" });
  await c.updateThread(b.threadId, { permissionMode: "auto" });
  const file = path.join(f.dataDir, "modules/conversations/preferences.json");
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  raw.threads[a.threadId] = { permissionMode: "broken", runtime: { keep: "fixture" } };
  fs.writeFileSync(file, JSON.stringify(raw));
  const snapshot = await c.snapshot();
  expect(snapshot.threads.find((t) => t.threadId === a.threadId)?.effectivePermissionMode).toBe("ask");
  expect(snapshot.threads.find((t) => t.threadId === b.threadId)?.effectivePermissionMode).toBe("auto");
  await c.updateThread(b.threadId, { permissionMode: "ask" });
  expect(JSON.parse(fs.readFileSync(file, "utf8")).threads[a.threadId]).toEqual(raw.threads[a.threadId]);
  const overLimitNote = "password=x ".repeat(400);
  await expect(c.handoffThread(b.threadId, { note: overLimitNote })).rejects.toMatchObject({ status: 400 });
  const note = "password=x ".repeat(100).trim();
  const branch = await c.handoffThread(b.threadId, { note });
  expect(branch.handoffMeta?.note).toBe(note);
  expect(branch.handoffMeta!.note!.length).toBeLessThanOrEqual(2000);
  const recoverablePreferences = fs.readFileSync(file, "utf8");
  fs.writeFileSync(file, "{broken");
  expect((await c.getThreadDetail(b.threadId)).thread.effectivePermissionMode).toBe("ask");
  await expect(c.updateThread(b.threadId, { permissionMode: "auto" })).rejects.toMatchObject({ status: 409 });
  expect(fs.readFileSync(file, "utf8")).toBe("{broken");
  fs.writeFileSync(file, recoverablePreferences);
  await f.restart();
  const recovered = await f.client.getThreadDetail(b.threadId);
  expect(recovered.thread.effectivePermissionMode).toBe("ask");
  expect((await f.client.getThreadDetail(branch.threadId)).thread.handoffMeta?.note).toBe(note);
});

test("message limits and shared notification defaults", () => {
  expect(
    P.SendMessageRequest.safeParse({ ...message("hi"), referencedThreadIds: Array(21).fill("id") }).success,
  ).toBe(false);
  expect(
    P.SendMessageRequest.safeParse({ ...message("hi"), attachments: [{ relPath: "x".repeat(1025) }] })
      .success,
  ).toBe(false);
  expect(P.resolveNotificationSettings({ desktop: true, onError: "true" })).toEqual({
    desktop: true,
    onComplete: false,
    onApproval: false,
    onError: false,
  });
});

test("ACP steer sends both instructions after a failed load and keeps waiters busy", async () => {
  const script = acp
    .replace('return reply(active,{stopReason:"cancelled"})', "return")
    .replace(
      'if(method==="session/new"){',
      'if(method==="session/load")return process.exit(1); if(method==="session/new"){',
    )
    .replace("active=id;", 'active=id;fs.appendFileSync("wire",JSON.stringify(p.prompt[0].text)+"\\n");')
    .replace(
      'if(text==="hold")return;',
      'if(text==="hold")return;if(text==="next"){setTimeout(()=>reply(id,{stopReason:"end_turn"}),250);return;}',
    );
  const f = await fixture({ entries: [agent(script)] }),
    c = f.client,
    { threadId: id } = await f.thread();
  await f.message(id, "hold");
  await expect.poll(async () => (await c.getThreadDetail(id)).runtime?.plan?.length).toBe(1);
  const wait = c
    .waitThreads({ threadIds: [id] })
    .then((reply) => ({ reply, wire: fs.readFileSync(path.join(f.root, "wire"), "utf8") }));
  await c.steerMessage(id, message("next"));
  const { wire, reply } = await wait;
  expect(reply.timedOut).toBe(false);
  expect(JSON.parse(wire.trim().split("\n").at(-1)!)).toContain("hold\n\n---\n\nnext");
  expect((await c.getThreadDetail(id)).items.filter((i) => i.type === "user").map((i) => i.text)).toEqual([
    "hold",
    "next",
  ]);
});

test("failed handover releases waiting messages and their receipts", async () => {
  const f = await fixture({
    entries: [agent(acp.replace('return reply(active,{stopReason:"cancelled"})', "return process.exit(1)"))],
  });
  const c = f.client,
    { threadId: id } = await f.thread();
  await f.message(id, "hold");
  await expect.poll(async () => (await c.getThreadDetail(id)).runtime?.plan?.length).toBe(1);
  const queued = message("queued");
  await c.queueMessage(id, queued);
  await expect(c.steerMessage(id, message("next"))).rejects.toMatchObject({ status: 409 });
  expect((await c.getThreadDetail(id)).thread.queuedCount).toBe(0);
  expect((await c.queueMessage(id, queued)).deduplicated).toBe(false);
  await f.done(id);
});

test("CLI approval grants use the original parameters; deny and cancel differ on the wire", async () => {
  const script = cli.replace('input:{path:"fixture"}', 'input:{path:"fixture",token:"fixture-original"}');
  const f = await fixture({ entries: [agent(script, true)] }),
    c = f.client,
    { threadId: id } = await f.thread();
  for (const decision of ["allow_once", "reject_once", "cancel"]) {
    await f.message(id, "approval");
    await expect.poll(async () => (await c.getThreadDetail(id)).pendingApprovals.length).toBe(1);
    const [approval] = (await c.getThreadDetail(id)).pendingApprovals;
    expect(approval.rawInput).toMatchObject({ token: "fixture-original" });
    await c.resolveApproval(
      id,
      approval.approvalId,
      decision === "cancel" ? { cancelled: true } : { optionId: decision },
    );
    await f.done(id);
    const answers = path.join(f.root, "answers");
    expect(JSON.parse(fs.readFileSync(answers, "utf8"))).toMatchObject(
      decision === "allow_once"
        ? { behavior: "allow", updatedInput: { token: "fixture-original" } }
        : decision === "cancel"
          ? { behavior: "deny", interrupt: true }
          : { behavior: "deny" },
    );
    fs.writeFileSync(answers, "");
  }
});

test("mixed permission undo restores default model and rejects incompatible session ownership", async () => {
  const f = await fixture(),
    c = f.client,
    { threadId: id } = await f.thread();
  await c.updateThread(id, { permissionMode: "auto", modelId: "explicit" });
  await c.undoAudit(c.lastReceipt!.auditId);
  expect((await c.getThreadDetail(id)).thread.modelId ?? null).toBeNull();
  await c.updateThread(id, { permissionMode: "ask", entryId: "lenny" });
  const undo = c.lastReceipt!.auditId;
  await f.message(id, "plain");
  await f.done(id);
  await expect(c.undoAudit(undo)).rejects.toMatchObject({ status: 409 });
});

test("restored Claude plan survives a partial update and native commands bypass prefixes but keep explicit attachments (v0.2.5 A2 I-6 / G-09 T2-01)", async () => {
  const script = cli
    .replace(
      'if(text==="tasks"){',
      'if(text==="resume-task"){out({type:"assistant",message:{content:[{type:"tool_use",id:"u2",name:"TaskUpdate",input:{taskId:"9",status:"in_progress"}}]}});out({type:"result"});return;} if(text==="tasks"){',
    )
    .replace(
      '  out({type:"assistant",message:{model:"main",usage:',
      '  if(text!=="resume-task")out({type:"assistant",message:{model:"main",usage:',
    );
  const f = await fixture({ entries: [agent(script, true)] }),
    t = await f.thread();
  await f.message(t.threadId, "tasks");
  await f.done(t.threadId);
  await f.restart();
  await f.message(t.threadId, "resume-task");
  const d = await f.done(t.threadId);
  expect(d.runtime?.plan).toEqual([
    { content: "ship", status: "completed" },
    { id: "9", content: "inspect", status: "in_progress" },
  ]);
  const branch = await f.client.forkThread(t.threadId);
  await f.client.sendMessage(branch.threadId, {
    ...message("/custom note"),
    referencedThreadIds: [t.threadId],
  });
  await f.done(branch.threadId);
  let prompts = fs.readFileSync(path.join(f.root, "prompts"), "utf8").trim().split("\n");
  expect(JSON.parse(prompts.at(-1)!)).toBe("/custom note");
  await f.client.sendMessage(branch.threadId, {
    ...message("/custom note"),
    referencedThreadIds: [t.threadId],
    attachments: [{ relPath: "extra" }],
  });
  await f.done(branch.threadId);
  prompts = fs.readFileSync(path.join(f.root, "prompts"), "utf8").trim().split("\n");
  expect(JSON.parse(prompts.at(-1)!)).toBe("/custom note\n\n附件文件引用：\nextra");
});

test("MCP steer derives authorship and filters self and system-project references", async () => {
  const f = await fixture(),
    c = f.client,
    t = await f.thread();
  const systemPath = path.join(f.root, "sys");
  fs.mkdirSync(systemPath);
  const project = await c.createProject({ name: "system fixture", cwd: systemPath });
  const hidden = await c.createThread({ projectId: project.projectId, entryId: "mock" });
  const db = new DatabaseSync(path.join(f.dataDir, "kernel.sqlite"));
  try {
    db.prepare("UPDATE projects SET is_system=1 WHERE project_id=?").run(project.projectId);
  } finally {
    db.close();
  }
  const mcp = new RemoteKernelClient(f.url, {
    token: (await c.issueToken({ caller: "mcp", label: "fixture" })).token,
  });
  const tool = (await c.listCapabilities()).find((c) => c.id === "steer_thread")!;
  expect(tool.inputSchema.properties).not.toHaveProperty("creationSource");
  await mcp.invokeCapability("steer_thread", {
    threadId: t.threadId,
    ...message("look"),
    referencedThreadIds: [t.threadId, hidden.threadId],
  });
  const d = await f.done(t.threadId);
  const user = d.items.find((i) => i.type === "user");
  expect(user).toMatchObject({ creationSource: "mcp" });
  expect(user?.referencedThreads).toBeUndefined();
});

test("undo settings republishes safe settings and hydrated inherited modes", async () => {
  const f = await fixture(),
    c = f.client,
    t = await f.thread(),
    snapshot = await c.snapshot();
  const socket = await c.openSocket(snapshot.epoch, snapshot.seq, new AbortController().signal);
  const events: WsEventPayload[] = [];
  socket.onmessage = (e) => {
    const frame = JSON.parse(String(e.data));
    if (frame.event) events.push(frame.event);
  };
  try {
    await new Promise((resolve) => (socket.onopen = resolve));
    await c.updateSettings({ defaultPermissionMode: "auto" });
    const undo = c.lastReceipt!.auditId;
    await c.undoAudit(undo);
    await expect.poll(() => events.filter((e) => e.type === "settings-updated").length).toBe(2);
    expect(
      events.filter((e) => e.type === "thread-updated" && e.thread.threadId === t.threadId).at(-1),
    ).toMatchObject({ thread: { effectivePermissionMode: "ask", permissionMode: null } });
    expect(
      events.filter((e) => e.type === "project-updated" && e.project.projectId === t.projectId).at(-1),
    ).toMatchObject({ project: { effectivePermissionMode: "ask", defaultPermissionMode: null } });
  } finally {
    socket.close();
  }
});

test("archives independently of permissions, reopens the same cwd and restores a large-runtime project from trash",async()=>{
  const f=await fixture(), c=f.client, project=await f.project();
  const thread = await c.createThread({projectId:project.projectId,entryId:"mock"});
  const file=path.join(f.dataDir,"modules/conversations/preferences.json");
  await c.updateProject(project.projectId,{defaultPermissionMode:"auto",archived:true});
  const disk=JSON.parse(fs.readFileSync(file,"utf8"));
  expect(disk.projects[project.projectId]).toBe("auto");
  expect(disk.archivedProjects[project.projectId].archivedAt).toBeTypeOf("string");
  const reopened=await f.project();
  expect(reopened).toMatchObject({projectId:project.projectId,archived:false});
  const raw=JSON.parse(fs.readFileSync(file,"utf8"));
  raw.threads[thread.threadId]={permissionMode:"ask",runtime:{model:"x".repeat(300_000)}};
  fs.writeFileSync(file,JSON.stringify(raw));
  await c.deleteProject(project.projectId);
  await c.restoreTrashItem(c.lastReceipt!.trashId!);
  expect((await c.getThreadDetail(thread.threadId)).runtime?.model).toBeUndefined();
  const system=(await c.snapshot()).projects.find(p=>p.isSystem);
  if (system) await expect(c.updateProject(system.projectId,{archived:true})).rejects.toMatchObject({status:403});
});

test("L2 discards the worktree when project deletion finishes during creation", async () => {
  const f = await fixture(), cwd = path.join(f.root,"git-fixture");
  fs.mkdirSync(cwd);
  execFileSync("git",["init","-q"],{cwd});
  execFileSync("git",["-c","user.name=Fixture","-c","user.email=fixture@example.test","commit","--allow-empty","-qm","fixture"],{cwd});
  const project = await f.client.createProject({name:"race fixture",cwd});
  let created!: (wt:{threadId:string; path:string})=>void, resume!: ()=>void;
  const ready = new Promise<{threadId:string; path:string}>(resolve=>{created=resolve;});
  const pausedUntilDeleted = new Promise<void>(resolve=>{resume=resolve;});
  const create = gitWorktrees.createWorktree;
  const paused = vi.spyOn(gitWorktrees,"createWorktree").mockImplementationOnce(async (...args) => {
    const wt = await create(...args);
    created({threadId:args[3],path:wt.path});
    await pausedUntilDeleted;
    return wt;
  });
  const emitted = vi.spyOn(EventBus.prototype,"emit");
  try {
    const result = f.client.createThread({projectId:project.projectId,entryId:"mock",useWorktree:true,permissionMode:"auto"})
      .then(()=>({status:201}),error=>error);
    const wt = await Promise.race([ready,result.then(error=>{throw error;})]);
    await f.client.deleteProject(project.projectId);
    expect((await f.client.snapshot()).projects.some(p=>p.projectId===project.projectId)).toBe(false);
    resume();
    expect(await result).toMatchObject({status:409});
    expect(fs.existsSync(wt.path)).toBe(false);
    expect(emitted.mock.calls.some(([e])=>e.type==="thread-updated" && e.thread.threadId===wt.threadId)).toBe(false);
    const file = path.join(f.dataDir,"modules/conversations/preferences.json");
    expect(fs.existsSync(file) && fs.readFileSync(file,"utf8").includes(wt.threadId)).toBe(false);
  } finally {resume(); paused.mockRestore(); emitted.mockRestore();}
});
