import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket, WebSocketServer } from "ws";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, "../..");

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function waitFor(fn, label, timeoutMs = 20_000, intervalMs = 40) {
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (err) {
      lastErr = err;
    }
    await sleep(intervalMs);
  }
  throw new Error(`Timeout waiting for ${label}${lastErr ? `: ${lastErr.message}` : ""}`);
}

export function resolveChromeExecutable() {
  const candidates = [
    process.env.CHROMIUM,
    "/usr/bin/google-chrome",
    "/opt/google/chrome/chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error("No Chrome/Chromium executable found for CDP tests");
}

export function installSubprocessShims(binDir) {
  fs.mkdirSync(binDir, { recursive: true });
  const crontabLog = path.join(binDir, "crontab-calls.jsonl");
  const claudeLog = path.join(binDir, "claude-calls.jsonl");
  fs.writeFileSync(crontabLog, "", "utf8");
  fs.writeFileSync(claudeLog, "", "utf8");

  const crontabShim = path.join(binDir, "crontab");
  fs.writeFileSync(
    crontabShim,
    `#!/usr/bin/env bash
printf '{"ts":"%s","args":%s}\\n' "$(date -Is)" "$(${JSON.stringify(process.execPath)} -e 'console.log(JSON.stringify(process.argv.slice(1)))' -- "$@")" >> ${JSON.stringify(crontabLog)}
echo "no crontab for syn-shadow" >&2
exit 1
`,
    { mode: 0o755 },
  );

  const claudeShim = path.join(binDir, "claude");
  fs.writeFileSync(
    claudeShim,
    `#!/usr/bin/env bash
printf '{"ts":"%s","args":%s}\\n' "$(date -Is)" "$(${JSON.stringify(process.execPath)} -e 'console.log(JSON.stringify(process.argv.slice(1)))' -- "$@")" >> ${JSON.stringify(claudeLog)}
echo "claude shim: stopped" >&2
exit 1
`,
    { mode: 0o755 },
  );

  return {
    crontabLog,
    claudeLog,
    readCrontabCalls() {
      const text = fs.readFileSync(crontabLog, "utf8").trim();
      return text ? text.split("\n").map((l) => JSON.parse(l)) : [];
    },
    readClaudeCalls() {
      const text = fs.readFileSync(claudeLog, "utf8").trim();
      return text ? text.split("\n").map((l) => JSON.parse(l)) : [];
    },
    resetLogs() {
      fs.writeFileSync(crontabLog, "", "utf8");
      fs.writeFileSync(claudeLog, "", "utf8");
    },
  };
}

export function buildIsolatedEnv(fixture, extra = {}) {
  const clean = { ...process.env };
  for (const k of [
    "SYN_V2_URL",
    "SYN_V2_PORT",
    "SYN_V2_AUTH_TOKEN",
    "SYN_OWN_GATEWAY_URL",
    "SYN_OWN_MCP_URL",
    "SYN_SELECTOR_OVERRIDES",
    "SYN_V2_ENTRIES_FILE",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
  ]) {
    delete clean[k];
  }
  return {
    ...clean,
    HOME: fixture.homeDir,
    TMPDIR: path.join(fixture.rootDir, "tmp"),
    XDG_CONFIG_HOME: fixture.xdgConfigHome,
    XDG_CACHE_HOME: path.join(fixture.homeDir, ".cache"),
    XDG_DATA_HOME: path.join(fixture.homeDir, ".local", "share"),
    XDG_STATE_HOME: path.join(fixture.homeDir, ".local", "state"),
    SYN_V2_DATA_DIR: fixture.dataDir,
    SYN_V2_KB_DIR: fixture.kbDir,
    MAGPIE_CONFIG_DIR: fixture.configHome,
    LENNY_HOME: fixture.lennyHome,
    SYN_V2_RADAR_DIR: fixture.radarDir,
    SYN_V2_DISABLE_AUTO_BRIDGE: "1",
    SYN_V2_DISABLE_AUTO_MAGPIE: "1",
    SYN_V2_DISABLE_AUTO_PROBE: "1",
    SYN_V2_DISABLE_DEFAULT_MCP: "1",
    SYN_SECRET_STORE: "file",
    SYN_GATEWAY_BACKEND: "own",
    SYN_CODEX_CALLBACK_PORT: "0",
    SYN_AGY_OAUTH_URL: "http://127.0.0.1:9/mock-agy-oauth",
    SYN_AGY_QUOTA_URL: "http://127.0.0.1:9/mock-agy-quota",
    SYN_AGY_LOAD_CODE_ASSIST_URL: "http://127.0.0.1:9/mock-agy-load",
    SYN_AGY_USERINFO_URL: "http://127.0.0.1:9/mock-agy-userinfo",
    SYN_CODEX_OAUTH_URL: "http://127.0.0.1:9/mock-codex-oauth",
    SYN_CODEX_USAGE_URL: "http://127.0.0.1:9/mock-codex-usage",
    SYN_CODEX_MODELS_URL: "http://127.0.0.1:9/mock-codex-models",
    SYN_CODEX_RESET_CREDITS_URL: "http://127.0.0.1:9/mock-codex-reset",
    SYN_CODEX_RESET_CONSUME_URL: "http://127.0.0.1:9/mock-codex-consume",
    SYN_SMOKE_STUB_SIDE_EFFECTS: "1",
    PATH: `${fixture.binDir}${path.delimiter}${clean.PATH ?? ""}`,
    ...extra,
  };
}

export async function startAccountGateway(fixture, extraEnv = {}) {
  const stateDir = fixture.stateDir;
  const logDir = path.join(fixture.dataDir, "logs");
  fs.mkdirSync(path.join(fixture.rootDir, "tmp"), { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(logDir, { recursive: true });

  const env = buildIsolatedEnv(fixture, extraEnv);
  const proc = spawn(
    process.execPath,
    [
      path.join(REPO_ROOT, "dist/main/account-gateway.cjs"),
      "--host",
      "127.0.0.1",
      "--port",
      "0",
      "--mcp-port",
      "0",
      "--state-dir",
      stateDir,
      "--config-home",
      fixture.configHome,
      "--lenny-home",
      fixture.lennyHome,
      "--log-dir",
      logDir,
      "--refresh-ms",
      "0",
    ],
    { cwd: REPO_ROOT, env, stdio: ["ignore", "pipe", "pipe"] },
  );

  let stdout = "";
  let stderr = "";
  proc.stdout.on("data", (d) => {
    stdout += d;
  });
  proc.stderr.on("data", (d) => {
    stderr = (stderr + d).slice(-4096);
  });

  let ready = null;
  await waitFor(() => {
    if (proc.exitCode !== null) {
      throw new Error(`account-gateway exited (${proc.exitCode}): ${stderr}`);
    }
    for (const line of stdout.split(/\r?\n/)) {
      const t = line.trim();
      if (!t.startsWith("{")) continue;
      try {
        const parsed = JSON.parse(t);
        if (typeof parsed.port === "number" && typeof parsed.mcpPort === "number") {
          ready = parsed;
          return true;
        }
      } catch {
        // ignore non-json lines
      }
    }
    return false;
  }, "account-gateway startup", 20_000);

  const url = `http://127.0.0.1:${ready.port}`;
  const mcpUrl = `http://127.0.0.1:${ready.mcpPort}`;

  async function stop() {
    if (proc.exitCode !== null) return;
    proc.kill("SIGTERM");
    await Promise.race([once(proc, "exit").catch(() => {}), sleep(3000)]);
    if (proc.exitCode === null) proc.kill("SIGKILL");
  }

  return { proc, port: ready.port, mcpPort: ready.mcpPort, url, mcpUrl, stop, getStderr: () => stderr };
}

export async function startKernel(fixture, gw, opts = {}) {
  const elMonitorFile = path.join(fixture.rootDir, `el-monitor-${Date.now()}.json`);
  const env = buildIsolatedEnv(fixture, {
    SYN_V2_PORT: "0",
    SYN_V2_AUTH_TOKEN: opts.authToken ?? "fixture",
    SYN_OWN_GATEWAY_URL: gw.url,
    SYN_OWN_MCP_URL: gw.mcpUrl,
    SYN_SMOKE_EL_MONITOR_FILE: elMonitorFile,
    ...(opts.extraEnv ?? {}),
  });

  const nodeArgs = [
    ...(opts.monitorEventLoop !== false
      ? ["--import", path.join(__dirname, "el-monitor.mjs")]
      : []),
    path.join(REPO_ROOT, "dist/main/kernel.cjs"),
    "--host",
    "127.0.0.1",
    "--port",
    "0",
    "--data-dir",
    fixture.dataDir,
  ];

  const proc = spawn(process.execPath, nodeArgs, {
    cwd: REPO_ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stdout = "";
  let stderr = "";
  proc.stdout.on("data", (d) => {
    stdout += d;
  });
  proc.stderr.on("data", (d) => {
    stderr = (stderr + d).slice(-4096);
  });

  let baseUrl = "";
  await waitFor(() => {
    if (proc.exitCode !== null) {
      throw new Error(`kernel exited (${proc.exitCode}): ${stderr}`);
    }
    const m = /syn-v2 kernel (http:\/\/127\.0\.0\.1:\d+)/.exec(stdout);
    if (m) {
      baseUrl = m[1];
      return true;
    }
    return false;
  }, "kernel startup", 25_000);

  const port = Number(new URL(baseUrl).port);
  const token = opts.authToken ?? "fixture";

  async function apiRaw(apiPath, init = {}) {
    const headers = new Headers(init.headers ?? {});
    headers.set("authorization", `Bearer ${token}`);
    if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
    const t0 = performance.now();
    const res = await fetch(baseUrl + apiPath, { ...init, headers });
    const elapsedMs = performance.now() - t0;
    const text = await res.text();
    let body;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = text;
    }
    return { status: res.status, ok: res.ok, body, elapsedMs };
  }

  async function api(apiPath, init = {}) {
    const r = await apiRaw(apiPath, init);
    if (!r.ok) {
      throw new Error(`${init.method ?? "GET"} ${apiPath} -> HTTP ${r.status}: ${typeof r.body === "string" ? r.body : JSON.stringify(r.body)}`);
    }
    return r.body;
  }

  function readEventLoopMetrics() {
    try {
      return JSON.parse(fs.readFileSync(elMonitorFile, "utf8"));
    } catch {
      return null;
    }
  }

  async function resetEventLoopMetrics() {
    if (proc.exitCode === null) {
      proc.kill("SIGUSR2");
      await sleep(40);
    }
  }

  async function stop() {
    if (proc.exitCode !== null) return;
    proc.kill("SIGTERM");
    await Promise.race([once(proc, "exit").catch(() => {}), sleep(3000)]);
    if (proc.exitCode === null) proc.kill("SIGKILL");
  }

  return { proc, baseUrl, port, token, apiRaw, api, stop, readEventLoopMetrics, resetEventLoopMetrics, getStderr: () => stderr };
}

export async function startFrontendProxy(getKernelTarget) {
  const distRoot = path.join(REPO_ROOT, "dist/renderer");
  const types = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".json": "application/json",
  };
  const wsClients = new Set();

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    try {
      if (!u.pathname.startsWith("/api/")) {
        if (u.pathname === "/favicon.ico") {
          res.writeHead(204);
          return res.end();
        }
        const file = path.resolve(distRoot, "." + (u.pathname === "/" ? "/index.html" : u.pathname));
        if (!file.startsWith(distRoot + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
          res.writeHead(404);
          return res.end();
        }
        const bytes = fs.readFileSync(file);
        res.writeHead(200, {
          "content-type": types[path.extname(file)] ?? "application/octet-stream",
          "content-length": bytes.length,
          "cache-control": "no-store",
        });
        return res.end(bytes);
      }
      const target = getKernelTarget();
      if (!target) {
        res.writeHead(503, { "content-type": "application/json" });
        return res.end(JSON.stringify({ error: "Kernel offline" }));
      }
      const headers = { ...req.headers, host: `127.0.0.1:${target.port}` };
      if (headers.origin) headers.origin = target.baseUrl;
      delete headers["accept-encoding"];
      const chunks = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const body = Buffer.concat(chunks);
      if (body.length) headers["content-length"] = String(body.length);

      const proxy = http.request(
        { host: "127.0.0.1", port: target.port, path: u.pathname + u.search, method: req.method, headers },
        (up) => {
          res.writeHead(up.statusCode ?? 502, up.headers);
          up.pipe(res);
        },
      );
      proxy.on("error", () => {
        if (!res.headersSent) res.writeHead(502);
        res.end();
      });
      if (body.length) proxy.write(body);
      proxy.end();
    } catch {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    const target = getKernelTarget();
    if (!target) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (clientWs) => {
      wsClients.add(clientWs);
      const upstream = new WebSocket(`ws://127.0.0.1:${target.port}${req.url || "/ws"}`, {
        headers: { origin: target.baseUrl },
      });
      upstream.on("open", () => {
        clientWs.on("message", (data, isBinary) => {
          if (upstream.readyState === WebSocket.OPEN) upstream.send(data, { binary: isBinary });
        });
      });
      upstream.on("message", (data, isBinary) => {
        if (clientWs.readyState === WebSocket.OPEN) clientWs.send(data, { binary: isBinary });
      });
      const closeBoth = () => {
        wsClients.delete(clientWs);
        try { clientWs.close(); } catch {}
        try { upstream.close(); } catch {}
      };
      clientWs.on("close", closeBoth);
      upstream.on("close", closeBoth);
      upstream.on("error", closeBoth);
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  async function stop() {
    for (const c of wsClients) {
      try { c.close(); } catch {}
    }
    await new Promise((resolve) => server.close(() => resolve()));
  }

  return { server, port: addr.port, baseUrl, stop };
}

function smokePreloadScript(customNodes) {
  const externalOpens = [];
  const clipboardWrites = [];
  const deepLinkListeners = new Set();
  const deepLinkReceived = [];
  const pageErrors = [];
  const unhandledRejections = [];
  const longTasks = [];

  window.addEventListener("error", (e) => {
    pageErrors.push({ message: String(e.message || e.error || "error"), at: performance.now() });
  });
  window.addEventListener("unhandledrejection", (e) => {
    unhandledRejections.push({ reason: String(e.reason || "rejection"), at: performance.now() });
  });

  try {
    const obs = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        longTasks.push({
          name: entry.name,
          duration: entry.duration,
          startTime: entry.startTime,
        });
      }
    });
    obs.observe({ entryTypes: ["longtask"] });
  } catch {
    // longtask observer optional
  }

  // Intercept navigator.clipboard.writeText safely
  try {
    const origClip = navigator.clipboard;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text) => {
          clipboardWrites.push({ text: String(text), at: performance.now() });
        },
        readText: async () => clipboardWrites.at(-1)?.text ?? "",
        write: origClip?.write ? origClip.write.bind(origClip) : async () => {},
      },
    });
  } catch {
    // fallback if navigator.clipboard is non-configurable
  }

  let persistedNodes = null;
  try {
    const raw = localStorage.getItem("__smoke_bootstrap_nodes");
    if (raw) persistedNodes = JSON.parse(raw);
  } catch {
    // ignore storage read errors on about:blank
  }
  let nodesState =
    Array.isArray(persistedNodes) && persistedNodes.length
      ? persistedNodes
      : Array.isArray(customNodes) && customNodes.length
        ? customNodes
        : [{ nodeId: "shadow-local-wsl", label: "台式机 · WSL", baseUrl: location.origin, token: "fixture", isLocal: true }];

  let hideSpotlightCalls = 0;
  window.synDesktop = {
    platform: "linux",
    getBootstrap: async () => ({ nodes: nodesState, defaultDataDir: "/tmp/syn-shadow" }),
    saveNodes: async (next) => {
      if (Array.isArray(next)) nodesState = next;
    },
    deleteNode: async (nodeId) => {
      nodesState = nodesState.filter((n) => n.nodeId !== nodeId);
    },
    openExternal: async (rawUrl) => {
      externalOpens.push({ url: String(rawUrl), at: performance.now(), ts: Date.now() });
    },
    onDeepLink: (cb) => {
      deepLinkListeners.add(cb);
      return () => deepLinkListeners.delete(cb);
    },
    flushUxSensor: async (batch) => {
      window.__smoke.uxSensorBatches.push(...(Array.isArray(batch) ? batch : []));
      return { written: Array.isArray(batch) ? batch.length : 0, rejected: 0 };
    },
    getTelemetryConfig: async () => ({ sensorEnabled: true, recordingMode: false, sentryEnabled: false, sentryDsn: "" }),
    setTelemetryConfig: async (patch) => ({ config: { sensorEnabled: true, recordingMode: false, ...patch }, persisted: true }),
    setSleepBlocker: async () => {},
    syncTray: async () => {},
    onNotificationClick: () => () => {},
    onReleaseIdle: () => () => {},
    setTitleBarTheme: () => {},
    hideSpotlight: async () => {
      hideSpotlightCalls++;
      window.__smoke.hideSpotlightCalls = hideSpotlightCalls;
    },
    readSpotlightClipboard: async () => ({ text: "" }),
    transferSpotlight: async () => {},
    spotlightStatus: async () => ({ enabled: true, registered: true, conflict: false, accelerator: "Ctrl+Alt+Space" }),
  };

  window.__smoke = {
    externalOpens,
    clipboardWrites,
    deepLinkReceived,
    pageErrors,
    unhandledRejections,
    longTasks,
    uxSensorBatches: [],
    hideSpotlightCalls: 0,
    resetHideSpotlightCalls() {
      hideSpotlightCalls = 0;
      window.__smoke.hideSpotlightCalls = 0;
    },
    setBootstrapNodes(next) {
      nodesState = next;
      try {
        localStorage.setItem("__smoke_bootstrap_nodes", JSON.stringify(next));
      } catch {
        // ignore storage errors
      }
    },
    triggerDeepLink(url) {
      deepLinkReceived.push({ url, at: performance.now() });
      for (const fn of deepLinkListeners) fn(url);
    },
    clearCounters() {
      externalOpens.length = 0;
      clipboardWrites.length = 0;
      longTasks.length = 0;
    },
    auditTruncationWithoutTitle() {
      const violations = [];
      const els = document.querySelectorAll(".truncate, [class*='truncate']");
      for (const el of els) {
        const style = getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden") continue;
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) continue;
        const isOverflowing = el.scrollWidth - el.clientWidth > 2;
        if (!isOverflowing) continue;
        const ownTitle = el.getAttribute("title")?.trim();
        const ancestorTitle = el.closest("[title]")?.getAttribute("title")?.trim();
        const ariaLabel = el.getAttribute("aria-label")?.trim();
        if (!ownTitle && !ancestorTitle && !ariaLabel) {
          violations.push({
            kind: "truncate_without_title",
            tag: el.tagName,
            testId: el.getAttribute("data-testid"),
            text: (el.textContent || "").trim().slice(0, 60),
            overflowPx: el.scrollWidth - el.clientWidth,
          });
        }
      }
      // Also detect narrow toolbars / overflow-x-auto bars whose content is clipped horizontally
      const bars = document.querySelectorAll(
        "[class*='overflow-x-auto'], [data-testid='composer-toolbar'], [data-testid='composer-bottom-left'], [data-testid='bot-shortcut-toolbar']",
      );
      for (const bar of bars) {
        if (bar.closest("pre, code, table, [data-testid='file-source-lines'], .font-mono")) continue;
        if (bar.matches("pre, code, table, [data-testid='file-source-lines'], .font-mono")) continue;
        const style = getComputedStyle(bar);
        if (style.display === "none" || style.visibility === "hidden") continue;
        const rect = bar.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) continue;
        if (bar.scrollWidth - bar.clientWidth > 2) {
          violations.push({
            kind: "horizontal_bar_clipped",
            tag: bar.tagName,
            testId: bar.getAttribute("data-testid"),
            text: (bar.textContent || "").trim().slice(0, 60),
            overflowPx: bar.scrollWidth - bar.clientWidth,
          });
        }
      }
      return violations;
    },
  };
}

export async function launchChromeCdp(userDataDir, opts = {}) {
  const exe = resolveChromeExecutable();
  fs.mkdirSync(userDataDir, { recursive: true });
  const proc = spawn(
    exe,
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--disable-gpu",
      "--disable-extensions",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--disable-breakpad",
      "--disable-component-update",
      "--remote-debugging-pipe",
      "--disable-features=OverlayScrollbar",
      `--user-data-dir=${userDataDir}`,
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"] },
  );

  let stderr = "";
  let buffer = "";
  let seq = 0;
  let sessionId = "";
  const pending = new Map();
  const events = new EventEmitter();
  const runtimeExceptions = [];
  const failedNetwork = [];

  proc.stderr.on("data", (d) => {
    stderr = (stderr + d).slice(-4096);
  });
  function failAll(err) {
    for (const p of pending.values()) p.reject(err);
    pending.clear();
  }
  proc.once("error", failAll);
  proc.once("exit", (code, sig) => failAll(new Error(`Chrome exited ${code ?? sig}: ${stderr}`)));

  proc.stdio[4].setEncoding("utf8");
  proc.stdio[4].on("data", (chunk) => {
    buffer += chunk;
    let i;
    while ((i = buffer.indexOf("\0")) >= 0) {
      const msg = JSON.parse(buffer.slice(0, i));
      buffer = buffer.slice(i + 1);
      if (msg.id) {
        const p = pending.get(msg.id);
        if (p) {
          pending.delete(msg.id);
          if (msg.error) p.reject(new Error(msg.error.message));
          else p.resolve(msg.result);
        }
      } else {
        events.emit(msg.method, msg.params);
        if (msg.method === "Runtime.exceptionThrown") {
          const desc = String(msg.params?.exceptionDetails?.exception?.description ?? msg.params?.exceptionDetails?.text ?? "");
          runtimeExceptions.push(desc.slice(0, 300));
        } else if (msg.method === "Network.responseReceived" && msg.params?.response?.status >= 500) {
          failedNetwork.push({ url: msg.params.response.url, status: msg.params.response.status });
        }
      }
    }
  });

  function send(method, params = {}, sid = sessionId) {
    const id = ++seq;
    const call = Promise.withResolvers();
    pending.set(id, call);
    proc.stdio[3].write(JSON.stringify({ id, method, params, sessionId: sid }) + "\0");
    return call.promise;
  }

  try {
    const version = await send("Browser.getVersion");
    const { targetId } = await send("Target.createTarget", { url: "about:blank" });
    ({ sessionId } = await send("Target.attachToTarget", { targetId, flatten: true }));
    for (const domain of ["Page", "Runtime", "Network"]) {
      await send(`${domain}.enable`);
    }
    await send("Page.addScriptToEvaluateOnNewDocument", {
      source: `(${smokePreloadScript.toString()})(${JSON.stringify(opts.bootstrapNodes ?? null)})`,
    });
    await send("Emulation.setDeviceMetricsOverride", {
      width: opts.width ?? 1280,
      height: opts.height ?? 800,
      deviceScaleFactor: opts.scale ?? 1,
      mobile: false,
    });

    async function js(expression, timeoutMs = 15_000) {
      let timer;
      const tp = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`CDP evaluate timeout (${timeoutMs}ms)`)), timeoutMs);
      });
      try {
        const r = await Promise.race([
          send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }),
          tp,
        ]);
        if (r.exceptionDetails) {
          throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? "JS evaluate error");
        }
        return r.result?.value;
      } finally {
        clearTimeout(timer);
      }
    }

    async function frame(n = 2) {
      return js(`new Promise(r=>{let k=${n};function f(){--k?requestAnimationFrame(f):r(true)}requestAnimationFrame(f)})`);
    }

    async function goto(url) {
      await send("Page.navigate", { url });
      await waitFor(() => js("document.readyState === 'complete' && document.body && document.body.children.length > 0"), "page ready", 20_000);
      await frame(3);
    }

    async function setViewport(width, height, scale = 1) {
      await send("Emulation.setDeviceMetricsOverride", {
        width,
        height,
        deviceScaleFactor: scale,
        mobile: false,
      });
      await frame(2);
    }

    async function setColorScheme(scheme) {
      await send("Emulation.setEmulatedMedia", {
        features: [{ name: "prefers-color-scheme", value: scheme }],
      });
      await frame(2);
    }

    async function clickRect(rect, opts = {}) {
      assert(rect && rect.w > 0 && rect.h > 0, "click target has empty rect");
      const x = rect.x + rect.w / 2;
      const y = rect.y + rect.h / 2;
      if (opts.checkOcclusion) {
        const hitInfo = await js(`(() => {
          const hit = document.elementFromPoint(${x}, ${y});
          return hit ? { tag: hit.tagName, testId: hit.getAttribute('data-testid'), text: (hit.textContent || '').trim().slice(0, 40) } : null;
        })()`);
        assert(hitInfo, `No element at click point (${x}, ${y})`);
      }
      await send("Input.dispatchMouseEvent", { type: "mousePressed", button: "left", clickCount: 1, x, y });
      await send("Input.dispatchMouseEvent", { type: "mouseReleased", button: "left", clickCount: 1, x, y });
    }

    async function rightClickRect(rect) {
      assert(rect && rect.w > 0 && rect.h > 0, "right-click target has empty rect");
      const x = rect.x + rect.w / 2;
      const y = rect.y + rect.h / 2;
      await send("Input.dispatchMouseEvent", { type: "mousePressed", button: "right", clickCount: 1, x, y });
      await send("Input.dispatchMouseEvent", { type: "mouseReleased", button: "right", clickCount: 1, x, y });
    }

    async function hoverRect(rect) {
      assert(rect && rect.w > 0 && rect.h > 0, "hover target has empty rect");
      await send("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: rect.x + rect.w / 2,
        y: rect.y + rect.h / 2,
      });
    }

    async function pressKey(key, modifiers = 0) {
      const map = {
        Escape: { code: "Escape", vk: 27 },
        Enter: { code: "Enter", vk: 13 },
        k: { code: "KeyK", vk: 75 },
      };
      const info = map[key] ?? { code: key, vk: 0 };
      await send("Input.dispatchKeyEvent", {
        type: "keyDown",
        key,
        code: info.code,
        windowsVirtualKeyCode: info.vk,
        nativeVirtualKeyCode: info.vk,
        modifiers,
      });
      await send("Input.dispatchKeyEvent", {
        type: "keyUp",
        key,
        code: info.code,
        windowsVirtualKeyCode: info.vk,
        nativeVirtualKeyCode: info.vk,
        modifiers,
      });
    }

    async function close() {
      if (proc.exitCode !== null || proc.signalCode) return;
      const exited = once(proc, "exit").catch(() => {});
      await send("Browser.close").catch(() => {});
      await Promise.race([exited, sleep(3000)]);
      if (proc.exitCode === null) proc.kill("SIGKILL");
    }

    return {
      version,
      send,
      js,
      frame,
      goto,
      setViewport,
      setColorScheme,
      clickRect,
      rightClickRect,
      hoverRect,
      pressKey,
      close,
      runtimeExceptions,
      failedNetwork,
      until: (expr, label = expr, timeoutMs = 15_000) => waitFor(() => js(expr), label, timeoutMs),
    };
  } catch (err) {
    if (proc.exitCode === null) proc.kill("SIGKILL");
    throw err;
  }
}
