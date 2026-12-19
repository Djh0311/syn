import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { McpRegistry } from "../src/kernel/mcpRegistry";
import { readOpsCredentials, updateOpsConfig } from "../src/kernel/modules/settingsMcp";
import { createModuleStorage } from "../src/infra/gateway/moduleStorage";

it("preserves both 0.1.7 key slots and ciphertext and keeps them readable by the old implementation", () => {
  vi.stubEnv("SYN_SECRET_STORE", "file");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-m57b-seals-"));
  onTestFinished(() => { fs.rmSync(dir, {recursive:true,force:true}); vi.unstubAllEnvs(); });
  const mcp = createModuleStorage(dir,"mcp"), ops = createModuleStorage(dir,"ops");
  const mcpKey = randomBytes(32), opsKey = randomBytes(32);
  function seal(key:Buffer, value:unknown, aad?:string) {
    const iv=randomBytes(12), cipher=createCipheriv("aes-256-gcm",key,iv);
    if (aad) cipher.setAAD(Buffer.from(aad));
    const ciphertext=Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
    return {iv:iv.toString("base64"),tag:cipher.getAuthTag().toString("base64"),ciphertext:ciphertext.toString("base64")};
  }
  const id = crypto.randomUUID();
  const connection = {id,name:"legacy fixture",enabled:true,createdAt:Date.now(),updatedAt:Date.now(),transport:{type:"stdio",command:"fixture",env:{FIXTURE:"mcp-synthetic-value"}}};
  mcp.writeJson("mcp-seal.json",mcpKey.toString("base64"));
  mcp.writeJson("connections.json",[{id,...seal(mcpKey,connection,id)}]);
  const credentials={sentryToken:"synthetic-value-for-ops-test"};
  ops.ensure(); fs.writeFileSync(ops.resolve("ops-secret.key"),opsKey,{mode:0o600});
  ops.writeJson("credentials.json",seal(opsKey,credentials));
  const files=[mcp.resolve("connections.json"),ops.resolve("credentials.json")];
  const original=files.map(f=>fs.readFileSync(f));
  const slots=[mcp.resolve("mcp-seal.json"),ops.resolve("ops-secret.key")];
  const originalSlots=slots.map(f=>fs.readFileSync(f));
  expect(new McpRegistry(dir).listEnabledForSession()).toMatchObject([connection]);
  expect(readOpsCredentials(dir)).toEqual({credentials,credentialsUnavailable:false});
  expect(files.map(f=>fs.readFileSync(f))).toEqual(original);
  expect(slots.map(f=>fs.readFileSync(f))).toEqual(originalSlots);
  function openAs017(key:Buffer, box:{iv:string;tag:string;ciphertext:string}, aad?:string) {
    const cipher=createDecipheriv("aes-256-gcm",key,Buffer.from(box.iv,"base64"),{authTagLength:16});
    if (aad) cipher.setAAD(Buffer.from(aad));
    cipher.setAuthTag(Buffer.from(box.tag,"base64"));
    return JSON.parse(Buffer.concat([cipher.update(Buffer.from(box.ciphertext,"base64")),cipher.final()]).toString());
  }
  const readMcpKey=()=>Buffer.from(JSON.parse(fs.readFileSync(slots[0],"utf8")),"base64");
  expect(openAs017(readMcpKey(),JSON.parse(fs.readFileSync(files[0],"utf8"))[0],id)).toEqual(connection);
  expect(openAs017(fs.readFileSync(slots[1]),JSON.parse(fs.readFileSync(files[1],"utf8")))).toEqual(credentials);
  for (const slot of slots) expect(fs.statSync(slot).mode&0o777).toBe(0o600);
  expect(new McpRegistry(dir).listEnabledForSession()).toMatchObject([connection]);
  expect(readOpsCredentials(dir).credentials).toEqual(credentials);
  updateOpsConfig(dir,{sentryToken:"synthetic-new-ops-value"});
  expect(readOpsCredentials(dir).credentials.sentryToken).toBe("synthetic-new-ops-value");
  expect(slots.map(f=>fs.readFileSync(f))).toEqual(originalSlots);
  expect(openAs017(fs.readFileSync(slots[1]),JSON.parse(fs.readFileSync(files[1],"utf8")))).toEqual({sentryToken:"synthetic-new-ops-value"});
});
