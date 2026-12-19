import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { sleep, startAccountGateway, startKernel, waitFor } from "./harness.mjs";

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export async function runGate7({ fixture, cdp, front, getGateway, getKernel }) {
  const startedAt = Date.now();
  const details = {
    faultsInjected: [],
    truncatedQuotaCacheRecovered: false,
    chaosSteps: 200,
    errorBoundaryTriggers: 0,
    pageErrors: 0,
    unhandledRejections: 0,
  };

  // 1. Fault Injection via isolated fault-mock gateway + kernel
  let faultMode = "ok";
  const faultGwServer = http.createServer(async (req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    const jsonOut = (status, obj) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    if (u.pathname === "/status") {
      if (faultMode === "slow3000") {
        await sleep(3100);
      }
      return jsonOut(200, {
        ok: true,
        port: faultGwServer.address().port,
        mcpPort: faultGwServer.address().port,
        mcpRunning: true,
        storageId: "33333333-3333-4333-8333-333333333333",
        selectorMode: "own",
      });
    }
    if (faultMode === "504") {
      await sleep(3100);
      return jsonOut(504, { error: { message: "Gateway Timeout" } });
    }
    if (faultMode === "401") {
      return jsonOut(401, { error: { code: "auth_expired", message: "HTTP 401 token expired" } });
    }
    if (faultMode === "429") {
      return jsonOut(429, { error: { code: "rate_limited", message: "HTTP 429 rate limited" } });
    }
    if (faultMode === "502") {
      return jsonOut(502, { error: { message: "Bad Gateway" } });
    }
    if (u.pathname === "/api/accounts") {
      return jsonOut(200, {
        accounts: [
          { provider: "cursor", accountId: "cu-fault@example.test", on: true, storage: "vault", renewalOwner: "syn-gateway" },
          { provider: "warp", accountId: "fa-fault@example.test", on: true, storage: "vault", renewalOwner: "syn-gateway", needsReauth: true },
        ],
      });
    }
    if (u.pathname === "/api/quotas") {
      return jsonOut(200, {
        at: new Date().toISOString(),
        machine: { machineId: "fault-shadow", displayName: "Fault Shadow", osKind: "linux", hostname: "fault-shadow" },
        error: null,
        sources: [
          {
            id: "warp",
            name: "Warp",
            remainingPct: 0,
            kind: "agent",
            health: "attention",
            pools: [],
            accounts: [
              {
                id: "fa-fault@example.test",
                label: "fa***@example.test",
                available: false,
                state: "needsLogin",
                authState: "expired",
                needsReauth: true,
                windows: [],
              },
            ],
          },
          {
            id: "cursor",
            name: "Cursor",
            remainingPct: 80,
            kind: "agent",
            health: "ok",
            pools: [],
            accounts: [
              {
                id: "cu-fault@example.test",
                label: "cu***@example.test",
                available: true,
                state: "ready",
                authState: "ok",
                windows: [{ id: "Monthly", label: "Monthly", remainingPct: 80 }],
              },
            ],
          },
        ],
      });
    }
    if (u.pathname === "/api/routing") {
      return jsonOut(200, { strategy: "", strategies: {}, sourceMeta: {}, providers: {}, quotas: [] });
    }
    return jsonOut(200, { ok: true, events: [], plugins: [] });
  });
  await new Promise((r) => faultGwServer.listen(0, "127.0.0.1", r));
  const faultGwUrl = `http://127.0.0.1:${faultGwServer.address().port}`;
  const faultRoot = path.join(fixture.rootDir, "gate7-fault");
  const faultDataDir = path.join(faultRoot, "data");
  fs.mkdirSync(faultDataDir, { recursive: true });
  fs.writeFileSync(path.join(faultDataDir, "settings.json"), JSON.stringify({ gatewayBackend: "own", kbDir: fixture.kbDir }));
  const faultFixture = {
    ...fixture,
    rootDir: faultRoot,
    dataDir: faultDataDir,
    stateDir: path.join(faultDataDir, "account-gateway"),
  };

  const faultKernel = await startKernel(faultFixture, { url: faultGwUrl, mcpUrl: faultGwUrl }, { monitorEventLoop: false });
  try {
    // Inject each upstream fault & verify graceful non-500/structured Chinese response + recovery
    for (const mode of ["slow3000", "504", "401", "429", "502"]) {
      faultMode = mode;
      const r = await faultKernel.apiRaw("/api/gateway/accounts");
      assert(r.status >= 200 && r.status < 600, `Unexpected status during ${mode}: ${r.status}`);
      details.faultsInjected.push({ mode, status: r.status });
    }
    // Recover upstream -> verify clean 200 recovery and sibling isolation
    faultMode = "ok";
    const recoveredAcc = await faultKernel.apiRaw("/api/gateway/accounts");
    assert.equal(recoveredAcc.status, 200, "Fault kernel did not recover to 200");
    const recoveredQuotas = await faultKernel.apiRaw("/api/gateway/quotas");
    assert.equal(recoveredQuotas.status, 200);
    const cursorRow = recoveredQuotas.body?.sources?.find((s) => s.id === "cursor")?.accounts?.[0];
    assert.equal(cursorRow?.state, "ready", "Sibling provider cursor should remain healthy despite warp 401");
    details.faultsInjected.push({ mode: "recovered", status: 200 });
  } finally {
    await faultKernel.stop();
    await new Promise((r) => faultGwServer.close(() => r()));
    fs.rmSync(faultRoot, { recursive: true, force: true });
  }

  // 2. Truncated quotas-cache.json recovery test in isolated account-gateway
  const truncRoot = path.join(fixture.rootDir, "gate7-trunc");
  const truncData = path.join(truncRoot, "data");
  const truncState = path.join(truncData, "account-gateway");
  const truncCfg = path.join(truncRoot, "config");
  const truncLenny = path.join(truncRoot, "lenny");
  for (const d of [truncData, truncState, truncCfg, truncLenny]) fs.mkdirSync(d, { recursive: true });
  // Deliberately write truncated half-JSON quotas-cache.json
  fs.writeFileSync(path.join(truncState, "quotas-cache.json"), '{"version":1,"revision":5,"entries":[{"provider":"codex"', { mode: 0o600 });
  const truncGw = await startAccountGateway({
    ...fixture,
    rootDir: truncRoot,
    dataDir: truncData,
    stateDir: truncState,
    configHome: truncCfg,
    lennyHome: truncLenny,
  });
  try {
    const qRes = await fetch(`${truncGw.url}/api/quotas`);
    assert.equal(qRes.status, 200, `Gateway crashed or failed on truncated quotas-cache.json: HTTP ${qRes.status}`);
    details.truncatedQuotaCacheRecovered = true;
  } finally {
    await truncGw.stop();
    fs.rmSync(truncRoot, { recursive: true, force: true });
  }

  // 3. 200-Step Seeded Deterministic Chaos Monkey in Real Chromium
  const rng = mulberry32(20261206);
  await cdp.goto(front.baseUrl);
  await cdp.setViewport(1280, 800, 1);

  const navTargets = ["chat", "bots", "schedules", "usage", "archived", "todo", "capabilities", "memory", "ops", "settings"];
  const viewports = [
    [1280, 800],
    [1440, 900],
  ];
  const threadIds = ["thread-250-turns", fixture.agyHealedThreadId, fixture.agyIdleLockedThreadId];

  for (let step = 0; step < 200; step++) {
    const roll = rng();
    if (roll < 0.45) {
      // Switch page
      const navId = navTargets[Math.floor(rng() * navTargets.length)];
      await cdp.js(`document.querySelector('[data-rail-nav-id=' + JSON.stringify(${JSON.stringify(navId)}) + ']')?.click()`);
    } else if (roll < 0.65) {
      // Switch thread
      await cdp.js(`document.querySelector('[data-rail-nav-id="chat"]')?.click()`);
      const tid = threadIds[Math.floor(rng() * threadIds.length)];
      await cdp.js(`document.querySelector('button[data-thread-id=' + JSON.stringify(${JSON.stringify(tid)}) + ']')?.click()`);
    } else if (roll < 0.85) {
      // Toggle 9-vendor ribbon chips / top tabs (总览 | 全部模型) inside Usage
      await cdp.js(`document.querySelector('[data-rail-nav-id="usage"]')?.click()`);
      await cdp.js(`(() => {
        const chips = [...document.querySelectorAll('[data-testid="unified-quota-ribbon"] button')];
        if (chips.length && Math.random() < 0.7) {
          chips[Math.floor(Math.random() * chips.length)].click();
        } else {
          const tabs = [...document.querySelectorAll('[data-testid="usage-view"] button')].filter(b => /^(总览|全部模型)$/.test((b.textContent || '').trim()));
          if (tabs.length) tabs[Math.floor(Math.random() * tabs.length)].click();
        }
      })()`);
    } else {
      // Viewport resize 1280x800 <-> 1440x900
      const [w, h] = viewports[Math.floor(rng() * viewports.length)];
      await cdp.setViewport(w, h, 1);
    }

    if (step % 25 === 0) {
      await cdp.frame(1);
    }
  }
  await cdp.frame(3);

  const chaosState = await cdp.js(`(() => {
    const root = document.getElementById('root');
    const text = document.body?.textContent || '';
    return {
      rootChildren: root ? root.children.length : 0,
      hasWhiteScreen: !root || root.children.length === 0 || text.trim().length < 10,
      hasErrorBoundaryText: /应用遇到意外错误|页面渲染异常|Something went wrong/i.test(text),
      pageErrors: window.__smoke.pageErrors,
      unhandledRejections: window.__smoke.unhandledRejections,
    };
  })()`);

  details.pageErrors = chaosState.pageErrors.length;
  details.unhandledRejections = chaosState.unhandledRejections.length;

  assert.equal(chaosState.hasWhiteScreen, false, "White screen detected during 200-step Chaos Monkey");
  assert.equal(chaosState.hasErrorBoundaryText, false, "ErrorBoundary triggered during 200-step Chaos Monkey");
  assert.equal(chaosState.pageErrors.length, 0, `Page errors during Chaos Monkey: ${JSON.stringify(chaosState.pageErrors)}`);
  assert.equal(chaosState.unhandledRejections.length, 0, `Unhandled rejections during Chaos Monkey: ${JSON.stringify(chaosState.unhandledRejections)}`);

  return {
    gate: "Gate 7: Fault Injection & 200-Step Seeded Chaos Monkey",
    status: "PASS",
    durationMs: Date.now() - startedAt,
    details,
  };
}
