import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { beforeEach, expect, onTestFinished, test } from "vitest";

const exec = promisify(execFile);
let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "syn-service-"));
  onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
});
function copy(name: string) {
  const script = path.join(root, name + ".cjs");
  fs.copyFileSync(path.resolve("dist/main", name + ".cjs"), script);
  return script;
}
function environment(exitCode?: string) {
  return { HOME: path.join(root, "fake-agy-cli-homes/someone"), PATH: path.dirname(process.execPath),
    SYN_V2_DATA_DIR: path.join(root, "data"), SYN_V2_DISABLE_AUTO_PROBE: "1", SYN_V2_DISABLE_AUTO_MAGPIE: "1",
    SYN_V2_ALREADY_RUNNING_EXIT_CODE: exitCode };
}
function run(script: string, args: string[], exitCode?: string) {
  return exec(process.execPath, [script, ...args], { env: environment(exitCode), cwd: root, timeout: 6000 });
}
for (const name of ["account-gateway", "kernel"]) {
  for (const format of ["systemd", "launchd"]) {
    test(name + " prints stable " + format + " configuration from its standalone executable", async () => {
      const script = copy(name);
      for (const explicit of [false, true]) {
        const home = explicit ? root : os.userInfo().homedir;
        const customData = explicit && name === "kernel";
        const data = customData ? path.join(root, "custom data") : path.join(home, ".syn-v2");
        const args = ["--print-service", format, "--version", "2.3.4", "--node-bin", "/custom/node",
          "--path", "/extra:/custom", ...(explicit ? ["--home", home] : []), ...(customData ? ["--data-dir", data] : [])];
        const { stdout } = await run(script, args);
        expect(stdout).not.toContain("agy-cli-homes");
        expect(stdout).toContain(path.join(data, "versions/2.3.4", name + ".cjs"));
        const disableAutoMagpie = format === "systemd" ? 'Environment="SYN_V2_DISABLE_AUTO_MAGPIE=1"' :
          "<key>SYN_V2_DISABLE_AUTO_MAGPIE</key><string>1</string>";
        expect(stdout.includes(disableAutoMagpie)).toBe(name === "kernel");
        const launchedByService = format === "systemd" ? 'Environment="SYN_V2_LAUNCHED_BY=service"' :
          "<key>SYN_V2_LAUNCHED_BY</key><string>service</string>";
        expect(stdout).toContain(launchedByService);
        if (name === "account-gateway") {
          for (const dir of [".syn-v2/account-gateway", ".config/magpie", ".local/share/lenny"])
            expect(stdout).toContain(path.join(home, dir));
        }
        const dirs = ["/extra", "/custom", path.join(home, ".local/bin"), ...(format === "systemd"
          ? [path.join(home, ".local/node24/bin")] : ["/opt/homebrew/bin", "/opt/homebrew/sbin"]),
          "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":");
        if (format === "systemd") {
          expect(stdout).toMatch(/\[Unit\][^[]*StartLimitIntervalSec=0[^[]*\[Service\]/);
          for (const setting of ["Restart=on-failure", "RestartSec=5", "RestartPreventExitStatus=78",
            'Environment="PATH=' + dirs + '"', 'Environment="HOME=' + home + '"', 'Environment="SYN_V2_DATA_DIR=' + data + '"'])
            expect(stdout.split("\n")).toContain(setting);
        } else {
          for (const pair of ["Label</key><string>syn." + name, "PATH</key><string>" + dirs, "HOME</key><string>" + home,
            "SYN_V2_DATA_DIR</key><string>" + data, "SYN_V2_ALREADY_RUNNING_EXIT_CODE</key><string>0",
            "ThrottleInterval</key><integer>10", "KeepAlive</key><dict><key>SuccessfulExit</key><false/>",
            ...["StandardOutPath", "StandardErrorPath"].map(key => key + "</key><string>" + path.join(data, "logs", name + "-launchd.log"))])
            expect(stdout).toContain("<key>" + pair);
        }
      }
    });
  }
}
test("overrides and escapes the script path and rejects multiline arguments", async () => {
  const script = copy("kernel");
  const print = (format: string, file: string) => run(script, ["--print-service", format, "--home", root, "--script-path", file]);
  const file = path.join(root, 'a"$%&<');
  expect((await print("launchd", file)).stdout).toContain('a&quot;$%&amp;&lt;');
  expect((await print("systemd", file)).stdout).toContain('a\\"$$%%&<');
  for (const format of ["launchd", "systemd"])
    await expect(print(format, "bad\n/../file")).rejects.toMatchObject({ code: 1 });
});

async function start(script: string, args: string[], ready: RegExp) {
  const child = spawn(process.execPath, [script, ...args], { cwd: root, env: environment(), stdio: ["ignore", "pipe", "ignore"] });
  const closed = once(child, "close");
  onTestFinished(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await closed;
  });
  for await (const line of createInterface({ input: child.stdout })) {
    if (ready.test(line)) return { line, stop: async () => { child.kill("SIGTERM"); expect((await closed)[0]).toBe(0); } };
  }
  throw Error("Test service exited before reporting readiness");
}
async function expectDuplicate(script: string, args: string[]) {
  await expect(run(script, args)).rejects.toMatchObject({ code: 78 });
  await run(script, args, "0");
}
test("standalone kernel releases its lock and maps duplicate lock and listener exits", async () => {
  const script = copy("kernel"), data = path.join(root, "first");
  const args = ["--port", "0", "--data-dir", data];
  const kernel = await start(script, args, /^syn-v2 kernel /);
  await expectDuplicate(script, args);
  const owner = net.createServer().listen(0, "127.0.0.1");
  await once(owner, "listening");
  try {
    const port = String((owner.address() as net.AddressInfo).port);
    await expect(run(script, ["--data-dir", path.join(root,"second"), "--port", port], "0"))
      .rejects.toMatchObject({code: 1, stderr: expect.stringContaining("端口被占用")});
  } finally { await new Promise<void>(resolve => owner.close(() => resolve())); }
  expect(fs.readFileSync(path.join(data, "logs/kernel.log"), "utf8")).toContain("already running");
  await kernel.stop();
  expect(fs.existsSync(path.join(data, "kernel.lock"))).toBe(false);
});
test("standalone gateway distinguishes its lease from either occupied listener", async () => {
  const script = copy("account-gateway");
  const args = ["--port", "0", "--mcp-port", "0", "--state-dir", path.join(root, "first")];
  const gateway = await start(script, args, /^\{"port":/);
  await expectDuplicate(script, args);
  const { port } = JSON.parse(gateway.line);
  for (const flag of ["--port", "--mcp-port"]) {
    await expect(run(script, ["--state-dir", path.join(root, "second"), "--port", flag === "--port" ? String(port) : "0",
      "--mcp-port", flag === "--mcp-port" ? String(port) : "0"], "0")).rejects.toMatchObject({code: 1});
  }
  expect(fs.readFileSync(path.join(root, "second/logs/account-gateway.log"), "utf8")).toContain("端口被占用");
  await gateway.stop();
});
test("bridge help runs from a standalone copy", async () => {
  expect((await run(copy("bridge"), ["--help"])).stdout).toContain("syn-v2 bridge");
});

test("takes over a lock from the previous boot even when its PID is live", async () => {
  const { acquireLock } = await import("../src/kernel/config");
  const bootedAt = Math.round(Date.now()/1000 - os.uptime());
  const lock = path.join(root, "kernel.lock");
  fs.writeFileSync(lock, JSON.stringify({pid: process.pid, bootedAt: bootedAt - 300}));
  const release = acquireLock(root);
  try {
    const updated = JSON.parse(fs.readFileSync(lock, "utf8"));
    expect(updated.pid).toBe(process.pid);
    expect(Math.abs(updated.bootedAt - bootedAt)).toBeLessThan(2);
    expect(() => acquireLock(root)).toThrow("already running");
  } finally { release(); }
});
