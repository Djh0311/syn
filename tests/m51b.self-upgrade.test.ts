import { version as packageVersion } from "../package.json";
import { pluginWorkerFixture } from "./fixtures/upgrade-plugin-worker";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { createHash } from "node:crypto";
import { beforeEach, afterEach, expect, test, vi } from "vitest";
import { inspectNodeBinStability, resolveStableNodeBin } from "../src/shared/serviceUnit";
import { applyVersion, detectVersionMismatch, inferBaselineVersion, listInstalledVersions, probeVersion, readUpgradeState,
  rollbackVersion, stageVersion, verifyVersionIntegrity, VERSION_BUNDLE_FILES } from "../src/shared/selfUpgrade";

let root: string, dataDir: string, sourceDir: string;
const good = "0.1.0", bad = "0.1.1-bad";
const runtime = pluginWorkerFixture + `
const fs = require("node:fs"), http = require("node:http");
const arg = name => process.argv[process.argv.indexOf(name)+1];
const tmp = process.env.SYN_V2_DATA_DIR;
if (tmp !== process.cwd() || tmp !== process.env.HOME || arg("--host") !== "127.0.0.1" ||
    process.env.SYN_V2_DISABLE_AUTO_MAGPIE !== "1") process.exit(12);
const ports = [arg("--port"), new URL(process.env.SYN_OWN_GATEWAY_URL).port, new URL(process.env.SYN_OWN_MCP_URL).port];
const fixtureInfo = JSON.stringify({tmp, pid:process.pid, ports});
const serve = (endpoint, data) => http.createServer((req,res) => {
  if (endpoint === "/status" && pluginResponse(req,res)) return;
  res.writeHead(req.url === endpoint ? 200 : 404);
  res.end(JSON.stringify({ok:true, version:${JSON.stringify(good)},...data}));
}).listen(Number(arg("--port")), "127.0.0.1");
`;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "self-upgrade-test-"));
  dataDir = path.join(root, "data");
  sourceDir = path.join(root, "source");
  fs.mkdirSync(sourceDir);
  for (const file of VERSION_BUNDLE_FILES) fs.writeFileSync(path.join(sourceDir,file), "// unused");
  fs.copyFileSync(path.resolve("dist/main/bridge.cjs"),path.join(sourceDir,"bridge.cjs"));
  fs.writeFileSync(path.join(sourceDir,"syn-mcp.cjs"), 'process.stdin.once("data", () => console.log(JSON.stringify({jsonrpc:"2.0",id:1,result:{}})));');
  fs.writeFileSync(path.join(sourceDir,"syn.cjs"), 'if(process.argv[2] === "--help") console.log("syn help");');
  fs.writeFileSync(path.join(sourceDir,"kernel.cjs"), runtime + `
    if (arg("--data-dir") !== tmp || new Set(ports).size !== 3) process.exit(13);
    new (require("node:sqlite").DatabaseSync)(tmp + "/kernel.sqlite").exec("PRAGMA user_version=1");
    fs.writeFileSync(${JSON.stringify(path.join(root, "kernel-info.json"))}, fixtureInfo);
    serve("/api/health", {});`);
  fs.writeFileSync(path.join(sourceDir,"account-gateway.cjs"), runtime + `
    if (arg("--state-dir") !== tmp + "/account-gateway" || arg("--mcp-port") !== ports[2]) process.exit(14);
    require("node:net").createServer().listen(Number(arg("--mcp-port")), "127.0.0.1");
    fs.writeFileSync(${JSON.stringify(path.join(root, "gateway-info.json"))}, fixtureInfo);
    serve("/status", {backend:"syn-account-gateway"});`);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
const stage = (version = good) => stageVersion({ dataDir, version, sourceDir });
const installed = (version: string, file: string) => path.join(dataDir,"versions",version,file);
test("F9 identifies volatile runtimes and honors explicit Node", () => {
  for (const file of ["/opt/homebrew/Cellar/node/24/bin/node","/usr/local/Cellar/node/22/bin/node",
    "/u/.nvm/versions/node/22/bin/node","/u/.fnm/node","/u/.volta/tools/image/node/22/node","/u/.asdf/installs/nodejs/22/node",
    "/u/.local/share/mise/installs/node/22/bin/node","/u/.nodenv/versions/22/bin/node","/var/folders/x/node",
    "C:\\Users\\a\\AppData\\Local\\Temp\\node.exe","/tmp/node","/x/agy-cli-homes/a/bin/node","/Syn.app/Contents/MacOS/Syn"])
    expect(inspectNodeBinStability(file)).toMatchObject({ stable:false, original:file, warning:expect.stringContaining("易变动目录") });
  expect(inspectNodeBinStability("/usr/bin/node")).toEqual({stable:true, original:"/usr/bin/node",resolved:"/usr/bin/node"});
  const stable = path.join(root,".local/node24/bin/node");
  fs.mkdirSync(path.dirname(stable), {recursive:true});
  fs.writeFileSync(stable,'#!/bin/sh\n[ "$1" = "--version" ] && echo v22.0.0\n',{mode:0o700});
  expect(resolveStableNodeBin(undefined,"linux",{realHome:root,execPath:"/tmp/volatile"})).toBe(stable);
  expect(resolveStableNodeBin("/tmp/override")).toBe("/tmp/override");
});
test("F30 skips a stable executable that reports Node 20", () => {
  const candidate = path.join(root, ".local/node24/bin/node");
  fs.mkdirSync(path.dirname(candidate), { recursive: true });
  fs.writeFileSync(candidate, '#!/bin/sh\necho v20.18.0\n', { mode: 0o700 });
  let selected: string;
  try { selected = resolveStableNodeBin(undefined, "linux", { realHome: root, execPath: "/tmp/volatile/node" }); }
  catch (e) { expect(String(e)).toContain("--node-bin"); return; }
  expect(["/usr/local/bin/node", "/usr/bin/node"]).toContain(selected);
});
test("stages all bundle bytes and hashes with private permissions", () => {
  const manifest = stage();
  const mode = (p: string) => fs.statSync(p).mode & 0o777;
  expect(mode(installed(good,""))).toBe(0o700);
  for (const file of VERSION_BUNDLE_FILES) {
    const bytes = fs.readFileSync(path.join(sourceDir,file));
    expect(fs.readFileSync(installed(good,file))).toEqual(bytes);
    expect(manifest.files[file]).toEqual({size:bytes.length,sha256:createHash("sha256").update(bytes).digest("hex")});
    expect(mode(installed(good,file))).toBe(0o600);
  }
  expect(JSON.parse(fs.readFileSync(installed(good,"manifest.json"),"utf8"))).toEqual(manifest);
  expect(mode(installed(good,"manifest.json"))).toBe(0o600);
  expect(mode(path.join(dataDir,"versions/state.json"))).toBe(0o600);
  expect(readUpgradeState(dataDir)).toMatchObject({activeVersion:null, history:[{action:"stage", version:good}]});
  expect(listInstalledVersions(dataDir)).toEqual([good]);
  expect(verifyVersionIntegrity(dataDir,good).ok).toBe(true);
  fs.unlinkSync(installed(good,"manifest.json"));
  expect(verifyVersionIntegrity(dataDir,good).ok).toBe(true);
  fs.unlinkSync(installed(good,"syn-mcp.cjs"));
  fs.symlinkSync(path.join(sourceDir,"syn-mcp.cjs"),installed(good,"syn-mcp.cjs"));
  expect(verifyVersionIntegrity(dataDir,good).ok).toBe(false);
});
test("rejects traversal, missing, empty and linked files without publishing", () => {
  for (const version of ["../escape","x/y","a".repeat(65),"state.json"]) expect(() => stage(version)).toThrow();
  const file = path.join(sourceDir,"bridge.cjs");
  fs.unlinkSync(file);
  expect(() => stage()).toThrow();
  fs.symlinkSync(path.join(sourceDir,"syn.cjs"),file);
  expect(() => stage()).toThrow();
  fs.unlinkSync(file);
  fs.writeFileSync(file,"");
  expect(() => stage()).toThrow();
  expect(listInstalledVersions(dataDir)).toEqual([]);
  expect(readUpgradeState(dataDir).history).toEqual([]);
});
test("probe runs isolated CLI, gateway, kernel and database checks and cleans up", async () => {
  stage();
  const result = await probeVersion({dataDir,version:good});
  expect(result).toMatchObject({ok:true});
  if (!result.ok) throw Error(result.error);
  expect(result.checks).toContainEqual({stage:"bridge_e2e",ok:true});
  const k = JSON.parse(fs.readFileSync(path.join(root, "kernel-info.json"), "utf8"));
  const g = JSON.parse(fs.readFileSync(path.join(root, "gateway-info.json"), "utf8"));
  expect([result.kernelVersion, result.gatewayVersion]).toEqual([good, good]);
  expect(k.tmp).toBe(g.tmp);
  expect(path.basename(k.tmp)).toMatch(/^syn-upgrade-probe-/);
  expect(fs.existsSync(k.tmp)).toBe(false);
  for (const pid of [k.pid,g.pid]) expect(() => process.kill(pid,0)).toThrow();
  expect(fs.readdirSync(dataDir)).toEqual(["versions"]);
});
test("blocks a crashing or tampered release and rolls back a forced activation", async () => {
  const first = await applyVersion({dataDir,version:good,sourceDir});
  const shim = () => fs.readFileSync(first.shimPath,"utf8");
  const original = shim();
  fs.writeFileSync(path.join(sourceDir,"kernel.cjs"),'console.error("FAKE_TOKEN=fixture-value");process.exit(1)');
  stage(bad);
  await expect(applyVersion({dataDir,version:bad})).rejects.toThrow(/试运行失败(?![\s\S]*fixture-value)/);
  expect(readUpgradeState(dataDir).activeVersion).toBe(good);
  expect(shim()).toBe(original);
  await applyVersion({dataDir,version:bad,skipProbe:true});
  expect(shim()).toContain(installed(bad,"syn.cjs"));
  const back = await rollbackVersion({dataDir});
  expect(back.state).toMatchObject({activeVersion:good,previousVersion:bad});
  expect(back.state.history.at(-1)).toMatchObject({action:"rollback",version:good,fromVersion:bad});
  expect(shim()).toBe(original);
  expect((await probeVersion({dataDir,version:good})).ok).toBe(true);
  fs.appendFileSync(installed(bad,"syn.cjs"),"// corruption");
  expect(await probeVersion({dataDir,version:bad})).toMatchObject({ok:false,stage:"integrity"});
  await expect(applyVersion({dataDir,version:bad,skipProbe:true})).rejects.toThrow("SHA256");
  expect(shim()).toBe(original);
  expect(readUpgradeState(dataDir).activeVersion).toBe(good);
});
test("F26 adopts a legacy installation and preserves its rollback target", async () => {
  const shim = path.join(dataDir, "bin", "syn");
  fs.mkdirSync(path.dirname(shim), { recursive: true });
  fs.cpSync(sourceDir, installed(good, ""), { recursive: true });
  fs.writeFileSync(shim, "#!/bin/sh\nexec '" + process.execPath + "' '" + installed(good, "syn.cjs") + "' \"$@\"\n");
  const original = fs.readFileSync(installed(good, "bridge.cjs"));
  fs.appendFileSync(path.join(sourceDir, "bridge.cjs"), "\n// updated");
  expect(inferBaselineVersion(dataDir)).toBe(good);
  expect(() => stageVersion({dataDir, version:good, sourceDir, overwrite:true})).toThrow("未登记在用版本，请改用新版本号");
  expect(fs.readFileSync(installed(good, "bridge.cjs"))).toEqual(original);
  expect(fs.existsSync(path.join(dataDir, "versions/state.json"))).toBe(false);
  for (const name of ["kernel.cjs", "account-gateway.cjs"]) {
    const file = path.join(sourceDir, name);
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace('version:"0.1.0"', 'version:"0.1.1"'));
  }
  const applied = await applyVersion({dataDir, version:"0.1.1", sourceDir});
  expect(applied.state.previousVersion).toBe(good);
  expect(applied.state.history.at(-1)?.fromVersion).toBe(good);
  const back = await rollbackVersion({dataDir});
  expect(back.state.activeVersion).toBe(good);
  expect(inferBaselineVersion(dataDir)).toBe(good);
});
test("F26 prefers successful apply history over a newer staged release", async () => {
  const options = {dataDir, sourceDir, skipProbe:true};
  await applyVersion({...options, version:good});
  await applyVersion({...options, version:"0.1.1"});
  stage("0.1.2");
  const state = readUpgradeState(dataDir);
  fs.writeFileSync(path.join(dataDir,"versions/state.json"), JSON.stringify({...state, previousVersion:null}));
  expect((await rollbackVersion({dataDir, skipProbe:true})).state.activeVersion).toBe(good);
});
test.each(["linux","darwin"] as const)("F27 rollback restores both service files on %s", async platform => {
  const options = {dataDir,home:root,platform,skipProbe:true};
  await expect(rollbackVersion(options)).rejects.toThrow("没有可回退的历史版本");
  await applyVersion({...options, version:good, sourceDir});
  const applied = await applyVersion({...options, version:bad, sourceDir, updateServiceFiles:true});
  expect(readUpgradeState(dataDir).history.at(-1)?.serviceFiles).toBe(true);
  for (const file of applied.serviceFiles) expect(fs.readFileSync(file,"utf8")).toContain(installed(bad,""));
  const r = await rollbackVersion(options);
  expect(r.serviceFiles).toHaveLength(platform === "darwin" ? 3 : 2);
  expect(r.serviceFiles).toEqual(applied.serviceFiles);
  expect(r.reloadHint).toContain(platform === "linux" ? "daemon-reload" : "launchctl");
  for (const file of r.serviceFiles) expect(fs.readFileSync(file,"utf8")).toContain(installed(good,""));
});
test("reports mismatches for each observed component", () => {
  const args = {runningVersion:good,activeVersion:"a",kernelVersion:"k",gatewayVersion:"g",nodes:[{label:"远端",version:"n"}]};
  const result = detectVersionMismatch(args);
  expect(result.mismatches.map(m => m.version).sort()).toEqual(["a","g","k","n"]);
  expect(result.summary).toContain("版本不一致");
  expect(result.consistent).toBe(false);
  expect(detectVersionMismatch({runningVersion:good,kernelVersion:good}).consistent).toBe(true);
});

test.skipIf(process.platform !== "linux" && process.platform !== "darwin")("atomically overwrites an inactive candidate", async () => {
  await applyVersion({dataDir, version:"active", sourceDir, skipProbe:true});
  stage();
  const original = fs.readFileSync(installed(good,"bridge.cjs"));
  fs.writeFileSync(path.join(sourceDir,"bridge.cjs"),"");
  expect(() => stageVersion({dataDir,sourceDir,version:good,overwrite:true})).toThrow();
  expect(fs.readFileSync(installed(good,"bridge.cjs"))).toEqual(original);
  fs.writeFileSync(path.join(sourceDir,"bridge.cjs"),"// replacement");
  stageVersion({dataDir,sourceDir,version:good,overwrite:true});
  expect(fs.readFileSync(installed(good,"bridge.cjs"),"utf8")).toBe("// replacement");
  expect(verifyVersionIntegrity(dataDir,good).ok).toBe(true);
});
test("F32 resolves the probe cwd and HOME through a TMPDIR symlink", async () => {
  const real = path.join(root, "tmp-real"), link = path.join(root, "tmp-link");
  fs.mkdirSync(real);
  fs.symlinkSync(real, link, process.platform === "win32" ? "junction" : "dir");
  stage();
  vi.stubEnv("TMPDIR", link);
  vi.stubEnv("TEMP", link);
  try {
    const result = await probeVersion({ dataDir, version: good, nodeBin: process.execPath });
    if (!result.ok) throw Error(result.stage + ": " + result.error);
    expect(result.checks).toContainEqual({ stage: "plugin_worker", ok: true });
    expect(fs.readdirSync(real)).toEqual([]);
  } finally { vi.unstubAllEnvs(); }
});

test("probes the five standalone build artifacts", async () => {
  stageVersion({dataDir,sourceDir:path.resolve("dist/main"),version:packageVersion});
  const result = await probeVersion({dataDir,version:packageVersion});
  if (!result.ok) throw Error(result.stage + " " + result.error);
  expect(result.checks).toContainEqual({stage:"database",ok:true});
  expect(fs.readdirSync(dataDir)).toEqual(["versions"]);
});

test.each([
  ["HTTP 500", 'http.createServer((req,res) => { res.writeHead(500); res.end(); }).listen(+arg("--port"),"127.0.0.1");', "kernel"],
  ["超时", 'setInterval(() => {}, 500);', "kernel"],
  ["kernel.sqlite", 'serve("/api/health", {});', "database"],
])("cleans up a failed isolated probe (%s)", async (message, body, expectedStage) => {
  // Only this fixture emits its temporary home and PID for post-cleanup assertions.
  fs.writeFileSync(path.join(sourceDir,"kernel.cjs"), runtime + '\nconsole.error("fixture " + JSON.stringify([tmp,process.pid]));\n' + body);
  stage();
  const r = await probeVersion({dataDir,version:good,timeoutMs:2000});
  if (r.ok) throw Error("预期试运行失败");
  expect(r.stage).toBe(expectedStage);
  expect(r.error).toContain(message);
  const [tmp,pid] = JSON.parse(/fixture (\[.*\])/.exec(r.error)![1]);
  expect(fs.existsSync(tmp)).toBe(false);
  expect(() => process.kill(pid,0)).toThrow();
});

test.skipIf(process.platform === "win32").each(["SIGINT", "SIGTERM"] as const)(
  "F29 removes the probe directory and stops its kernel on %s", async signal => {
    const marker = path.join(root, "ready.json");
    fs.writeFileSync(path.join(sourceDir, "kernel.cjs"), runtime +
      '\nfs.writeFileSync(' + JSON.stringify(marker) + ', JSON.stringify({tmp, pid:process.pid})); setInterval(() => {}, 1000);');
    stage();
    const child = spawn(process.execPath, [path.resolve("dist/main/syn.cjs"), "upgrade", "test", "--version", good, "--data-dir", dataDir],
      { cwd: root, env: { HOME: root, SYN_V2_DATA_DIR: dataDir, PATH: path.dirname(process.execPath) }, stdio: "ignore" });
    const closed = new Promise<number | null>((resolve, reject) => child.once("error", reject).once("close", resolve));
    try {
      const deadline = Date.now() + 6000;
      while (!fs.existsSync(marker) && child.exitCode === null && Date.now() < deadline) await delay(20);
      const { tmp, pid } = JSON.parse(fs.readFileSync(marker, "utf8"));
      child.kill(signal);
      expect(await closed).toBe(signal === "SIGINT" ? 130 : 143);
      expect(fs.existsSync(tmp)).toBe(false);
      expect(() => process.kill(pid, 0)).toThrow();
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      await closed;
    }
  });
