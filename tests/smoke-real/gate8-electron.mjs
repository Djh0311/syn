import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { REPO_ROOT, buildIsolatedEnv, sleep, waitFor } from "./harness.mjs";

async function findFreePort() {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function statSnapshot(targetPath) {
  const st = fs.lstatSync(targetPath, { throwIfNoEntry: false });
  if (!st) return null;
  return { mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, size: st.size };
}

export async function runGate8({ fixture, getGateway }) {
  const startedAt = Date.now();
  const realHomeSynDir = path.join(os.homedir(), ".syn-v2");
  const realHomeBefore = statSnapshot(realHomeSynDir);

  const uuid = randomUUID().slice(0, 12);
  const electronRoot = path.join("/tmp", `syn-electron-smoke-${uuid}`);
  const userDataDir = path.join(electronRoot, "user-data");
  const smokeDataDir = path.join(electronRoot, "data");
  const sideEffectLog = path.join(electronRoot, "side-effects.jsonl");
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(smokeDataDir, { recursive: true });
  fs.writeFileSync(path.join(smokeDataDir, "settings.json"), JSON.stringify({
    gatewayBackend: "own",
    ownGatewayUrl: getGateway().url,
    ownMcpUrl: getGateway().mcpUrl,
    kbDir: fixture.kbDir,
    claudeOfficialStopped: true,
  }));

  const electronBin = path.join(REPO_ROOT, "node_modules", ".bin", "electron");
  assert(fs.existsSync(electronBin), `Electron binary not found at ${electronBin}`);

  const kernelPort = await findFreePort();
  const cdpPort = await findFreePort();

  const env = buildIsolatedEnv(fixture, {
    SYN_V2_DATA_DIR: smokeDataDir,
    SYN_V2_PORT: String(kernelPort),
    SYN_V2_CDP_PORT: String(cdpPort),
    SYN_OWN_GATEWAY_URL: getGateway().url,
    SYN_OWN_MCP_URL: getGateway().mcpUrl,
    SYN_V2_DISABLE_AUTO_BRIDGE: "1",
    SYN_V2_DISABLE_AUTO_MAGPIE: "1",
    SYN_V2_DISABLE_AUTO_PROBE: "1",
    SYN_V2_DISABLE_DEFAULT_MCP: "1",
    SYN_SMOKE_STUB_SIDE_EFFECTS: "1",
    SYN_SMOKE_SIDE_EFFECT_LOG: sideEffectLog,
  });

  const electronArgs = [
    path.join(REPO_ROOT, "dist/main/main.cjs"),
    "--no-sandbox",
    "--disable-gpu",
    `--user-data-dir=${userDataDir}`,
  ];

  const useXvfb = !process.env.DISPLAY && fs.existsSync("/usr/bin/xvfb-run");
  const cmd = useXvfb ? "/usr/bin/xvfb-run" : electronBin;
  const cmdArgs = useXvfb ? ["-a", electronBin, ...electronArgs] : electronArgs;

  const proc = spawn(cmd, cmdArgs, {
    cwd: REPO_ROOT,
    env,
    detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "pipe"],
  });

  function killProc(sig) {
    if (process.platform !== "win32" && proc.pid) {
      try {
        process.kill(-proc.pid, sig);
        return;
      } catch {
        // fall through to direct kill
      }
    }
    try {
      proc.kill(sig);
    } catch {
      // ignore already-exited
    }
  }

  let stdout = "";
  let stderr = "";
  proc.stdout.on("data", (d) => {
    stdout += d;
  });
  proc.stderr.on("data", (d) => {
    stderr = (stderr + d).slice(-4096);
  });

  let ws;
  let mascotWs;
  const getWindowParam = (rawUrl) => {
    if (!rawUrl) return undefined;
    try {
      return new URL(rawUrl).searchParams.get("window");
    } catch {
      return undefined;
    }
  };
  const connectCdp = async (webSocketDebuggerUrl) => {
    const socket = new WebSocket(webSocketDebuggerUrl);
    await once(socket, "open");
    let nextId = 0;
    const pending = new Map();
    const exceptions = [];
    socket.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.method === "Runtime.exceptionThrown") {
        const ex = msg.params?.exceptionDetails;
        exceptions.push(ex?.exception?.description ?? ex?.text ?? "Runtime.exceptionThrown");
      }
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message));
        else p.resolve(msg.result);
      }
    });
    const send = (method, params = {}) => {
      const id = ++nextId;
      const call = Promise.withResolvers();
      pending.set(id, call);
      socket.send(JSON.stringify({ id, method, params }));
      return call.promise;
    };
    const evalJs = async (expression) => {
      const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) {
        throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? "Renderer eval error");
      }
      return r.result?.value;
    };
    return { socket, send, evalJs, exceptions };
  };
  try {
    // Wait for Electron CDP endpoint to come up with BOTH main workbench and exact ?window=mascot targets
    const targets = await waitFor(async () => {
      if (proc.exitCode !== null) {
        throw new Error(`Electron exited prematurely (${proc.exitCode}): stdout=${stdout.slice(-1024)} stderr=${stderr}`);
      }
      const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`).catch(() => null);
      if (!res?.ok) return null;
      const list = await res.json();
      const mainPage = list.find((t) => t.type === "page" && t.webSocketDebuggerUrl && getWindowParam(t.url) === null);
      const mascotPage = list.find((t) => t.type === "page" && t.webSocketDebuggerUrl && getWindowParam(t.url) === "mascot");
      return mainPage && mascotPage ? list : null;
    }, "Electron CDP targets (main + mascot)", 30_000, 150).catch((err) => {
      throw new Error(`${err.message} (exitCode=${proc.exitCode}, signal=${proc.signalCode}, stdout=${stdout.slice(-1500)}, stderr=${stderr})`);
    });

    const pageTarget = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl && getWindowParam(t.url) === null);
    const mascotTarget = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl && getWindowParam(t.url) === "mascot");
    assert(pageTarget, `Main Electron page target missing: ${JSON.stringify(targets.map((t) => ({ type: t.type, url: t.url })))}`);
    assert(mascotTarget, `Mascot (?window=mascot) Electron page target missing: ${JSON.stringify(targets.map((t) => ({ type: t.type, url: t.url })))}`);
    const mainCdp = await connectCdp(pageTarget.webSocketDebuggerUrl);
    ws = mainCdp.socket;
    const evalRenderer = mainCdp.evalJs;

    const mascotCdp = await connectCdp(mascotTarget.webSocketDebuggerUrl);
    mascotWs = mascotCdp.socket;
    await mascotCdp.send("Runtime.enable");
    const mascotMountInfo = await waitFor(async () => {
      return await mascotCdp.evalJs(`(() => {
        const root = document.querySelector('#root');
        if (!root || root.childNodes.length === 0) return null;
        return {
          rootChildCount: root.childNodes.length,
          hasMascotClass: document.documentElement.classList.contains('mascot-window'),
        };
      })()`);
    }, "Electron mascot (#root) mount", 20_000, 150);
    assert(mascotMountInfo.rootChildCount > 0, `Mascot #root did not mount children: ${JSON.stringify(mascotMountInfo)}`);
    assert.deepEqual(mascotCdp.exceptions, [], `Mascot window threw runtime exceptions: ${JSON.stringify(mascotCdp.exceptions)}`);

    // Wait for renderer mount + window.synDesktop IPC handshake
    const mountInfo = await waitFor(async () => {
      const res = await evalRenderer(`(async () => {
        if (!window.synDesktop || typeof window.synDesktop.getBootstrap !== 'function') return null;
        const rail = document.querySelector('[data-testid="icon-rail"]');
        if (!rail) return null;
        const boot = await window.synDesktop.getBootstrap();
        return {
          hasSynDesktop: true,
          platform: window.synDesktop.platform,
          bootNodesCount: boot?.nodes?.length ?? 0,
          defaultDataDir: boot?.defaultDataDir,
          railVisible: rail.getBoundingClientRect().width > 0,
        };
      })()`);
      return res;
    }, "Electron renderer mount & syn:bootstrap IPC", 25_000, 150);

    assert.equal(mountInfo.hasSynDesktop, true);
    assert.equal(mountInfo.railVisible, true);
    assert.equal(mountInfo.defaultDataDir, smokeDataDir, "Electron main did not isolate defaultDataDir!");

    // Test syn:open-external stub in smoke mode (must NOT launch host browser)
    await evalRenderer(`window.synDesktop.openExternal("https://auth.openai.com/oauth/authorize?smoke=gate8")`);
    const sideEffects = await waitFor(() => {
      if (!fs.existsSync(sideEffectLog)) return null;
      const lines = fs.readFileSync(sideEffectLog, "utf8").trim().split("\n").filter(Boolean);
      return lines.length ? lines.map((l) => JSON.parse(l)) : null;
    }, "Electron smoke side-effect log", 5_000);
    assert(
      sideEffects.some((e) => e.kind === "openExternal" && e.detail?.host === "auth.openai.com"),
      `Expected stubbed openExternal event, got: ${JSON.stringify(sideEffects)}`,
    );

    const bootDurationMs = Date.now() - startedAt;

    // Graceful shutdown
    mascotWs?.close();
    mascotWs = undefined;
    ws.close();
    ws = undefined;
    killProc("SIGTERM");
    const exitPromise = once(proc, "exit");
    const exitResult = await Promise.race([exitPromise, sleep(8000).then(() => "TIMEOUT")]);
    if (exitResult === "TIMEOUT") {
      killProc("SIGKILL");
      throw new Error("Electron did not exit gracefully within 8s after SIGTERM");
    }
    const [exitCode, exitSignal] = Array.isArray(exitResult) ? exitResult : [proc.exitCode, proc.signalCode];
    assert(
      exitCode === 0 || exitSignal === "SIGTERM",
      `Unexpected Electron exit code=${exitCode} signal=${exitSignal} stderr=${stderr}`,
    );

    // Verify host ~/.syn-v2 untouched!
    const realHomeAfter = statSnapshot(realHomeSynDir);
    assert.deepEqual(realHomeAfter, realHomeBefore, "Host ~/.syn-v2 was modified during Gate 8 Electron smoke!");

    return {
      gate: "Gate 8: Real Electron Headless Smoke (100% Isolated)",
      status: "PASS",
      durationMs: Date.now() - startedAt,
      details: {
        electronBootMs: bootDurationMs,
        usedXvfb: useXvfb,
        mountInfo,
        mascotWindowPresent: true,
        mascotWindowUrl: mascotTarget.url,
        mascotMountInfo,
        mascotRuntimeExceptions: mascotCdp.exceptions.length,
        stubbedOpenExternalCount: sideEffects.length,
        exitCode: exitCode ?? 0,
        hostSynDirUntouched: true,
      },
    };
  } finally {
    try { mascotWs?.close(); } catch {}
    try { ws?.close(); } catch {}
    if (proc.exitCode === null && proc.signalCode === null) {
      killProc("SIGTERM");
      await Promise.race([once(proc, "exit").catch(() => {}), sleep(3000)]);
      if (proc.exitCode === null && proc.signalCode === null) killProc("SIGKILL");
    } else {
      killProc("SIGTERM");
      await Promise.race([once(proc, "close").catch(() => {}), sleep(1000)]);
      killProc("SIGKILL");
    }
    proc.stdout?.destroy();
    proc.stderr?.destroy();
    fs.rmSync(electronRoot, { recursive: true, force: true });
  }
}
