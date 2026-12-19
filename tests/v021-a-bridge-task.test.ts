import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { bridgeTaskUser, renderWindowsBridgeTaskXml } from "../src/bridge/winWslBridge";
import { inspectWindowsBridge, parseBridgeInspectionOutput, renderBridgeSwitch, renderBridgeTaskUpdate } from "../src/shared/serviceUnit";
import { runDoctorChecks } from "../src/kernel/doctor";

vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, execFileSync: vi.fn(actual.execFileSync) };
});
test("A-19 S4U uses matching user IDs and preserves the versioned executable and trailing arguments across inspection and updates", () => {
  const node = "C:\\Program Files\\node.exe", script = "C:\\Syn Data\\versions\\1.2\\bridge.cjs";
  const env = {USERDOMAIN:"DOMAIN",USERNAME:"fixture"};
  expect(bridgeTaskUser(undefined,"linux",env)).toBeUndefined();
  expect(bridgeTaskUser("other","linux",env)).toBe("other");
  const user = bridgeTaskUser(undefined,"win32",env);
  expect(user).toBe("DOMAIN\\fixture");
  const xml = renderWindowsBridgeTaskXml({nodeBin:node,scriptPath:script,listenPort:18940,
    targetHost:"127.0.0.1",targetPort:18941,user});
  const tag = (key: string) => new RegExp("<"+key+">([^<]+)</"+key+">").exec(xml)![1].replaceAll("&quot;", '"');
  const trigger = /<LogonTrigger>[^]*?<UserId>([^<]+)<\/UserId>[^]*?<\/LogonTrigger>/.exec(xml);
  const principal = /<Principal id="Author"><UserId>([^<]+)<\/UserId>/.exec(xml);
  expect(trigger?.[1]).toBe(user);
  expect(principal?.[1]).toBe(trigger?.[1]);
  expect(tag("Command")).toBe(node);
  expect(tag("LogonType")).toBe("S4U");
  expect(renderWindowsBridgeTaskXml({nodeBin:node,scriptPath:script,listenPort:18940,
    targetHost:"127.0.0.1",targetPort:18941})).toContain("<LogonType>S4U</LogonType>");
  expect(tag("Hidden")).toBe("true");
  expect(xml).toContain("<RestartOnFailure>");
  const args = tag("Arguments"), hash = "ab".repeat(32);
  function regex(ps: string, variable: string) {
    const pattern = ps.split("[regex]::Match("+variable+",")[1].trim().split("'")[1].replace("(?i)","");
    return new RegExp(pattern,"i");
  }
  function simulateInspection(ps: string) {
    const matched = regex(ps,"$action.Arguments").exec(args)!;
    expect(matched[1]).toBe(script);
    return regex(ps,"$script").exec(matched[1])![2];
  }
  vi.mocked(execFileSync).mockImplementationOnce((_command, argv) => {
    const ps = Buffer.from((argv as string[]).at(-1)!, "base64").toString("utf16le");
    expect(ps).toContain("$task.Principal.LogonType");
    return simulateInspection(ps) + " " + hash.toUpperCase() + " " + tag("LogonType");
  });
  const observation = inspectWindowsBridge();
  expect(observation).toEqual({version:"1.2",sha256:hash,logonType:"S4U"});
  expect(parseBridgeInspectionOutput("1.2 "+hash)).toEqual({version:"1.2",sha256:hash});
  const update = renderBridgeTaskUpdate(node,script);
  expect(regex(update,"$action.Arguments").exec(args)?.[0]).toBe('"'+script+'"');
  expect(update).toContain("$action.Arguments.Substring($match.Length)");
  const change = renderBridgeSwitch(observation,{version:"1.3",sha256:hash});
  expect(simulateInspection(change)).toBe("1.2");
  expect(change).toContain("$action.Arguments.Substring($m.Length)");
  expect(update + change).not.toMatch(/Set-ScheduledTask[^\r\n]+-Principal/);
});

test.each([["1.0","InteractiveToken","warn","warn"],["1.2","S4U","ok","ok"]])(
  "A-21 doctor compares %s / %s with active version", async (version,logonType,aligned,s4u) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(),"syn-bridge-doctor-"));
    try {
      fs.mkdirSync(path.join(dir,"versions"));
      fs.writeFileSync(path.join(dir,"versions/state.json"),JSON.stringify({schemaVersion:1,activeVersion:"1.2",
        previousVersion:null,updatedAt:new Date().toISOString(),history:[]}));
      const url = "http://127.0.0.1:9";
      const report = await runDoctorChecks({dataDir:dir,home:dir,kernelUrl:url,gatewayUrl:url,mcpUrl:url,
        inspectBridge:() => ({version,logonType})});
      const check = (id: string) => report.checks.find(c => c.id === id);
      expect(check("bridge_version")?.status).toBe(aligned);
      expect(check("bridge_logon_type")?.status).toBe(s4u);
      if (aligned === "warn") expect(check("bridge_version")?.suggestion).toContain("syn upgrade apply --version 1.2 --apply-service --windows-bridge");
      if (s4u === "warn") expect(check("bridge_logon_type")?.suggestion).toContain("S4U");
    } finally { fs.rmSync(dir,{recursive:true,force:true}); }
  });
