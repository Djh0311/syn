import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { fixture } from "./kernelFixture";
import { detectOmpBinary, type Entry } from "../src/kernel/acpEntries";
import { parseOpenCodeAccounts } from "../src/kernel/agent/officialAccountCli";
import { OfficialAccountList, type OfficialEntryId } from "../src/shared/contracts/officialAccounts";
import { ledgerReport } from "../src/kernel/usage/turnLedger";
import { readRequestLedger } from "../src/kernel/usage/requestLedger";

// Synthetic CLI with two opaque stored identities, no credentials or external requests.
// Use the real capability RPCs, ACP subprocess, thread metadata and usage ledger.
const script = String.raw`#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
const dir = path.dirname(process.argv[1]);
const file = name => path.join(dir,name);
const args = process.argv.slice(2);
const print = data => process.stdout.write(JSON.stringify(data)+"\n");
const profile = process.env.OMP_PROFILE || "main";
const omp = process.argv[1].endsWith("omp.mjs");
const active = () => fs.existsSync(file("active")) ? fs.readFileSync(file("active"),"utf8") : "cred_a";
if (args[0] === "--version") { console.log(omp ? "omp/19.5.1" : "2.5.1"); process.exit(0); }
if (args[0] === "auth" && args[1] === "list") {
  if (fs.existsSync(file("bad-list"))) { console.error("private diagnostic");process.exit(1); }
  const selected = active();
  print([{id:"google",name:"Google",connections:[selected,selected==="cred_a"?"cred_b":"cred_a"].map(id=>({
    type:"credential",id,label:id==="cred_a"?"Primary":"Second",method:"oauth",secret:"private diagnostic"
  }))},{id:"other",name:"Other",connections:[{type:"env",name:"PRIVATE_ENV"}]}]);
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "switch" && args[2] === "google" && ["cred_a","cred_b"].includes(args[3])) {
  if (!fs.existsSync(file("ignore-switch"))) fs.writeFileSync(file("active"),args[3]);
  process.exit(0);
}
if (args[0] === "usage" && args[1] === "accounts") {
  print({accounts:profile==="blank" ? [] : [{provider:"google",identityKey:"private-"+profile}]});
  process.exit(0);
}
if (args[0] !== "acp") process.exit(2);
// A running ACP adapter can cache the active account at process startup.
const launchedWith = omp ? profile : active();
const models = {currentModelId:"google/demo",availableModels:[{modelId:"google/demo",name:"Demo"}]};
createInterface({input:process.stdin}).on("line",line=>{
  const {id,method,params:p}=JSON.parse(line);
  const send = data => print({jsonrpc:"2.0",...data});
  const reply = result => send({id,result});
  if (method==="initialize") return reply({protocolVersion:1,agentCapabilities:{loadSession:true}});
  if (method==="session/new") return reply({sessionId:crypto.randomUUID(),models});
  if (method==="session/load") return reply({models});
  if (method==="session/prompt") {
    const text=p.prompt.map(part=>part.text).filter(Boolean).join(" ");
    const who=launchedWith;
    fs.appendFileSync(file("observed"),JSON.stringify({who,text})+"\n");
    if (text.endsWith("hold")) return;
    send({method:"session/update",params:{sessionId:p.sessionId,update:{
      sessionUpdate:"agent_message_chunk",content:{type:"text",text:"answer from "+who},
    }}});
    const usage=omp?{inputTokens:12,outputTokens:18,totalTokens:50,cachedReadTokens:20}:
      {inputTokens:10,outputTokens:12,thoughtTokens:8,cachedReadTokens:20,cachedWriteTokens:10,totalTokens:60};
    return reply({stopReason:"end_turn",usage});
  }
  if(id!=null)reply({});
});
`;

async function machine(entryId: OfficialEntryId) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "syn-official-"));
  const file = (name: string) => path.join(home, name);
  onTestFinished(() => fs.rmSync(home, {recursive:true,force:true}));
  const command = file(entryId + ".mjs");
  fs.writeFileSync(command, script, { mode: 0o755 });
  for (const profile of ["work", "blank"]) fs.mkdirSync(file(".omp/profiles/" + profile + "/agent"), { recursive: true });
  const entry: Entry = {
    command, id: entryId, label: entryId, installed: true, args: ["acp"], env: { HOME: home, OMP_PROFILE: "", PI_PROFILE: "" },
    capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
    models: [{ modelId: "google/demo", name: "Demo" }], defaultModelId: "google/demo", isolated: true,
  };
  const f = await fixture({ entries: [entry] });
  const project = await f.project();
  const thread = () => f.client.createThread({ entryId, projectId: project.projectId, modelId: "google/demo" });
  const list = async (threadId?: string) => OfficialAccountList.parse((await f.client.invokeCapability("official_accounts", { entryId, threadId })).result);
  const select = (account: string) => f.client.invokeCapability("official_account_select", { entryId, account });
  const observed = () => fs.readFileSync(file("observed"), "utf8").trim().split("\n").map(s=>JSON.parse(s));
  const send = async (id: string, text: string) => {
    await f.message(id, text);
    return f.done(id);
  };
  return { f, command, file, list, thread, select, observed, send };
}

it("uses only safe picker fields and treats an external connection as ambiguous", () => {
  const rows = parseOpenCodeAccounts(JSON.stringify([{ id:"vendor", connections:[
    { type: "env", name: "PRIVATE_ENV" }, { type: "credential", id: "cred_demo", label:"username@invalid.test", access: "PRIVATE" },
  ] }]));
  expect(rows[0]?.item).toMatchObject({active:true, selectable:true, provider:"vendor"});
  expect(rows[0]?.identity).toBeUndefined();
  expect(JSON.stringify(rows[0]?.item)).not.toMatch(/PRIVATE|cred_demo|username/);
});

it("OpenCode verifies provider activation, keeps two conversations, and bills the account active at prompt start", async () => {
  const { f, list, thread, observed, send, file, select } = await machine("opencode");
  const a = (await thread()).threadId, b = (await thread()).threadId;
  const first = await list(a);
  expect(first.scope).toBe("machine-provider");
  expect(first.items).toHaveLength(2);
  expect(JSON.stringify(first)).not.toMatch(/private diagnostic|cred_a|cred_b|PRIVATE_ENV/);
  const [one, two] = first.items;
  expect(one.active).toBe(true);
  const earlier = await send(a, "before");
  const second = await send(b, "parallel context");
  const switched = await f.client.switchThreadAccount(a, { account: two.id });
  expect(switched.mode).toBe("official_machine_provider");
  expect(switched.thread.acpSessionId).toBe(earlier.thread.acpSessionId);
  expect((await list(b)).items[0]).toMatchObject({id:two.id,active:true});
  const continued = await send(b, "after");
  expect(continued.thread.acpSessionId).toBe(second.thread.acpSessionId);
  expect(observed().at(-1)?.who).toBe("cred_b");
  await f.restart();
  expect((await list(a)).items[0]?.id).toBe(two.id);
  const later = await send(a, "continue");
  expect(later.items.some(i=>i.type==="assistant" && i.text.includes("answer from cred_a"))).toBe(true);
  expect(observed().map(row=>row.who)).toEqual(["cred_a","cred_a","cred_b","cred_b"]);
  // [旧预期：ledgerRows(f.dataDir) → 新预期：readRequestLedger(f.dataDir).rows → 依据：波次 2 包 2B 物理删旧]
  const rows = readRequestLedger(f.dataDir).rows;
  expect(rows).toHaveLength(4);
  expect(rows[0]).toMatchObject({ entryId: "opencode", account: two.id, inputTokens:10, cacheReadTokens:20, cacheWriteTokens:10, outputTokens:20, reasoningTokens:8, totalTokens:60 });
  expect(ledgerReport(rows).ledger.entryAccounts).toEqual(expect.arrayContaining([
    expect.objectContaining({ account:one.id, turns:2, tokens:expect.objectContaining({totalTokens:120,cacheHitPct:50}) }),
    expect.objectContaining({ account:two.id, turns:2, tokens:expect.objectContaining({totalTokens:120,cacheHitPct:50}) }),
  ]));
  fs.writeFileSync(file("ignore-switch"),"");
  await expect(select(one.id)).rejects.toThrow();
  expect((await list()).items[0]?.id).toBe(two.id);
  fs.writeFileSync(file("bad-list"),"");
  await expect(list()).rejects.not.toThrow(/private diagnostic/);
}, 30_000);

it("OpenCode rejects switching while a different conversation is working or the target is unavailable", async () => {
  const { f, list, thread, select, file } = await machine("opencode");
  const a = (await thread()).threadId, b = (await thread()).threadId;
  const [,two] = (await list(a)).items;
  await expect(f.client.switchThreadAccount(a,{account:"not-a-choice"})).rejects.toMatchObject({status:409});
  await f.message(b,"hold");
  await expect.poll(()=>fs.existsSync(file("observed"))).toBe(true);
  await expect(select(two.id)).rejects.toThrow();
  expect((await list()).items[0]?.active).toBe(true);
  expect(fs.existsSync(file("active"))).toBe(false);
}, 20_000);

it("OMP keeps each profile across restart, changes the new-chat default, and bootstraps only the requested thread", async () => {
  const { f, list, thread, select, send, observed, command, file } = await machine("omp");
  expect(detectOmpBinary({SYN_OMP_BIN:command})).toBe(command);
  const initial = await list();
  expect(initial.scope).toBe("new-chats");
  const original = initial.items.find(i=>i.active)!;
  const work = initial.items.find(i=>i.label==="work")!;
  const blank = initial.items.find(i=>i.label==="blank")!;
  expect(blank.selectable).toBe(false);
  expect(JSON.stringify(initial)).not.toContain("private-");
  await expect(select(blank.id)).rejects.toThrow();
  const a = (await thread()).threadId;
  const notStarted = (await thread()).threadId;
  await send(a,"initial message");
  await select(work.id);
  const b = (await thread()).threadId;
  await send(b,"separate");
  await f.restart();
  expect((await list()).items.find(i=>i.active)?.id).toBe(work.id);
  expect((await list(a)).items.find(i=>i.active)?.id).toBe(original.id);
  expect((await list(notStarted)).items.find(i=>i.active)?.id).toBe(original.id);
  await send(a,"still original");
  const switched = await f.client.switchThreadAccount(a, {account:work.id});
  expect(switched).toMatchObject({ mode:"clean_session_bootstrap", thread:{threadId:a,acpSessionId:null} });
  await send(a,"continue");
  expect(observed().map(row=>row.who)).toEqual(["main","work","main","work"]);
  expect(observed().at(-1).text).toContain("initial message");
  // [旧预期：ledgerRows(f.dataDir) → 新预期：readRequestLedger(f.dataDir).rows → 依据：波次 2 包 2B 物理删旧]
  const rows = readRequestLedger(f.dataDir).rows;
  expect(rows[0]).toMatchObject({entryId:"omp",totalTokens:50,cacheReadTokens:20,cacheWriteTokens:0});
  expect(new Set(rows.map(r=>r.account)).size).toBe(2);
  expect((await list(b)).items.find(i=>i.active)?.id).toBe(work.id);
  fs.renameSync(file(".omp/profiles/work"),file(".omp/profiles/renamed"));
  await f.restart();
  await expect(f.message(b,"unavailable")).rejects.toMatchObject({status:409});
  expect(observed()).toHaveLength(4);
}, 30_000);
