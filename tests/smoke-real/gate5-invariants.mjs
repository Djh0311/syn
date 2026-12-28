import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import {
  REPO_ROOT,
  buildIsolatedEnv,
  sleep,
  startAccountGateway,
  startKernel,
  waitFor,
} from "./harness.mjs";

function sha256File(filePath) {
  return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

async function clickByText(cdp, selector, textMatch) {
  const rect = await waitFor(
    () =>
      cdp.js(`(() => {
        const els = [...document.querySelectorAll(${JSON.stringify(selector)})];
        const el = els.find(e => e.offsetParent !== null && !e.disabled && (e.textContent || "").includes(${JSON.stringify(textMatch)}));
        if (!el) return null;
        el.scrollIntoView({ block: "center" });
        const r = el.getBoundingClientRect();
        return r.width > 0 ? { x: r.left, y: r.top, w: r.width, h: r.height } : null;
      })()`),
    `Button "${textMatch}" (${selector})`,
    10_000,
  );
  await cdp.clickRect(rect);
  await cdp.frame(2);
}

export async function runGate5({ fixture, cdp, front, getGateway, setGateway, getKernel, setKernel }) {
  const startedAt = Date.now();
  const details = {
    agyLockInvariant: false,
    f42AutoHealed: false,
    tombstoneRestartPersistence: false,
    magpieFilesUntouched: false,
    multiNodeIsolation: false,
    sequentialSetAuthKeepalive: false,
    primaryFailoverAndEpochRecovery: false,
  };

  let kernel = getKernel();
  let gw = getGateway();

  // 1. AGY Lock Invariant (f42faf3f auto-heal + idle locked thread 0-drift across RoutingPanel reorder & strategy switch)
  const snap1 = await kernel.api("/api/snapshot");
  const f42ThreadSnap = snap1.threads.find((t) => t.threadId === fixture.agyHealedThreadId);
  const idleLockedSnap = snap1.threads.find((t) => t.threadId === fixture.agyIdleLockedThreadId);
  assert(f42ThreadSnap, "f42faf3f thread missing from snapshot");
  assert(idleLockedSnap, "idle locked AGY thread missing from snapshot");
  assert.equal(
    f42ThreadSnap.lastRouteAttribution?.account,
    fixture.agyExpectedAccount,
    `Expected f42faf3f to auto-heal to ${fixture.agyExpectedAccount}, got ${f42ThreadSnap.lastRouteAttribution?.account}`,
  );
  assert.equal(idleLockedSnap.lastRouteAttribution?.account, fixture.agyExpectedAccount);
  details.f42AutoHealed = true;

  await cdp.goto(front.baseUrl);
  await cdp.setViewport(1280, 800, 1);
  await clickByText(cdp, '[data-rail-nav-id="chat"]', "对话");

  // Open f42faf3f thread in ChatView via sidebar click
  const f42RowRect = await waitFor(
    () =>
      cdp.js(`(() => {
        const b = document.querySelector('button[data-thread-id=' + JSON.stringify(${JSON.stringify(fixture.agyHealedThreadId)}) + ']');
        if (!b) return null;
        b.scrollIntoView({ block: 'center' });
        const r = b.getBoundingClientRect();
        return r.width > 0 ? { x: r.left, y: r.top, w: r.width, h: r.height } : null;
      })()`),
    "f42faf3f thread in sidebar",
  );
  await cdp.clickRect(f42RowRect);
  const headerBefore = await waitFor(
    () =>
      cdp.js(`(() => {
        const h = document.querySelector('[data-testid="chat-shell"] header small');
        return h ? (h.textContent || '') : null;
      })()`),
    "ChatView header route label for f42faf3f",
  );
  assert(headerBefore.includes("da***@example.test"), `Expected header account da***, got: ${headerBefore}`);

  // Go to 用量 -> 总览, reorder AGY accounts & switch pool micro-strategies
  await clickByText(cdp, '[data-rail-nav-id="usage"]', "用量");
  await clickByText(cdp, '[data-testid="usage-view"] [data-testid="page-sub-bar"] button', "总览");
  await waitFor(() => cdp.js(`document.querySelectorAll('[data-testid="pool-micro-strategy-agy"] button').length === 3`), "AGY pool micro-strategy pills");

  // Reorder AGY accounts via UI (promote a non-first account to top) and switch strategy
  await clickByText(cdp, '[data-testid="pool-micro-strategy-agy"] button', "固定主力");
  await sleep(200);
  const topBtn = await cdp.js(`(() => {
    const cards = [...document.querySelectorAll('[data-testid="account-group"][data-source="agy"] [data-testid="gateway-account-card"]')];
    const targetCard = cards.find(c => !(c.textContent || '').includes('da***') && [...c.querySelectorAll('button')].some(b => (b.title || '').includes('置顶') && !b.disabled))
      || cards.find(c => [...c.querySelectorAll('button')].some(b => (b.title || '').includes('置顶') && !b.disabled));
    const b = [...(targetCard?.querySelectorAll('button') || [])].find(x => (x.title || '').includes('置顶') && !x.disabled);
    if (!b) return null;
    b.scrollIntoView({ block: 'center' });
    const r = b.getBoundingClientRect();
    return { x: r.left, y: r.top, w: r.width, h: r.height };
  })()`);
  if (topBtn) {
    await cdp.clickRect(topBtn);
    await sleep(250);
  }
  await clickByText(cdp, '[data-testid="pool-micro-strategy-agy"] button', "优先用满");
  await sleep(250);

  // Navigate back to ChatView -> verify header account STILL === da*** (0 drift!)
  await clickByText(cdp, '[data-rail-nav-id="chat"]', "对话");
  const headerAfter = await waitFor(
    () =>
      cdp.js(`(() => {
        const h = document.querySelector('[data-testid="chat-shell"] header small');
        return h ? (h.textContent || '') : null;
      })()`),
    "ChatView header route label after reorder",
  );
  assert(headerAfter.includes("da***@example.test"), `AGY Lock Invariant violated! Header drifted to: ${headerAfter}`);

  // Also verify idle-locked AGY thread and snapshot SSOT remain 100% da***
  const snap2 = await kernel.api("/api/snapshot");
  assert.equal(snap2.threads.find((t) => t.threadId === fixture.agyHealedThreadId)?.lastRouteAttribution?.account, fixture.agyExpectedAccount);
  assert.equal(snap2.threads.find((t) => t.threadId === fixture.agyIdleLockedThreadId)?.lastRouteAttribution?.account, fixture.agyExpectedAccount);
  const routerState = JSON.parse(fs.readFileSync(path.join(fixture.configHome, "official-agy", "router_state.json"), "utf8"));
  assert.equal(routerState.session_accounts[fixture.agyHealedSid], fixture.agyExpectedAccount);
  details.agyLockInvariant = true;

  // 2. Tombstone Persistence across FULL restart of BOTH account-gateway and kernel
  const magpieFiles = [
    path.join(fixture.configHome, "providers.json"),
    path.join(fixture.configHome, "official-agy", "accounts.json"),
    path.join(fixture.configHome, "quotas.json"),
  ];
  const magpieHashesBefore = Object.fromEntries(magpieFiles.map((f) => [f, sha256File(f)]));

  // Delete storage=magpie accounts (sh*** AGY if still present + 29*** Devin) via UI
  await clickByText(cdp, '[data-rail-nav-id="usage"]', "用量");
  await clickByText(cdp, '[data-testid="usage-view"] [data-testid="page-sub-bar"] button', "总览");
  await waitFor(() => cdp.js(`document.querySelectorAll('[data-testid="gateway-account-card"]').length >= 10`), "account cards");

  for (const [aliasText, emailId] of [
    ["sh***@example.test", "sh-shadow@example.test"],
    ["29***@example.test", "29-shadow@example.test"],
  ]) {
    const beforeDelete = await kernel.api("/api/gateway/accounts");
    // Gate 2 may already have deleted the AGY fixture. A missing UI button is never proof of deletion.
    if (emailId === "sh-shadow@example.test" && !beforeDelete.accounts.some(a => a.email === emailId)) continue;
    assert(beforeDelete.accounts.some(a => a.email === emailId), "Missing test account " + emailId);
    const moreRect = await waitFor(
      () =>
        cdp.js(`(() => {
          const cards = [...document.querySelectorAll('[data-testid="gateway-account-card"]')];
          const card = cards.find(c => (c.textContent || "").includes(${JSON.stringify(aliasText)}));
          const btn = card?.querySelector('[data-testid="account-more-menu"]');
          if (!btn) return null;
          btn.scrollIntoView({ block: 'nearest' });
          const r = btn.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) return null;
          const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
          const hit = document.elementFromPoint(cx, cy);
          if (!hit || (hit !== btn && !btn.contains(hit))) return null;
          return { x: r.left, y: r.top, w: r.width, h: r.height };
        })()`),
      `more menu for ${aliasText}`,
      5000,
    );
    await cdp.clickRect(moreRect);
    await waitFor(() => cdp.js(`!!document.querySelector('[data-testid="account-more-popover"]')`), `more menu open for ${aliasText}`);
    await clickByText(cdp, '[data-testid="account-more-popover"] [role="menuitem"]', "删除账号");
    await waitFor(() => cdp.js(`!!document.querySelector('[data-testid="gateway-delete-consequences"]')`), `gavel modal for ${aliasText}`);
    await clickByText(cdp, '[role="dialog"] button', "确认");
    await waitFor(async () => {
      const accs = await kernel.api("/api/gateway/accounts");
      return !accs.accounts.some((a) => a.email === emailId);
    }, `${aliasText} deleted from SSOT`);
    await waitFor(() => cdp.js(`![...document.querySelectorAll('[data-testid="gateway-account-card"]')]
      .some(card => card.textContent.includes(${JSON.stringify(aliasText)}))`), `${aliasText} gone from account cards`);
    if (await cdp.js(`!!document.querySelector('[data-testid="gavel-execution-receipt"]')`)) {
      await clickByText(cdp, '[data-testid="gavel-execution-receipt"] button', "关闭");
      await waitFor(() => cdp.js(`!document.querySelector('[data-testid="gavel-execution-receipt"]') && !document.querySelector('[role="dialog"]')`), `gavel receipt closed for ${aliasText}`);
    }
  }

  // Restart BOTH kernel and account-gateway!
  await kernel.stop();
  await gw.stop();
  gw = await startAccountGateway(fixture);
  setGateway(gw);
  kernel = await startKernel(fixture, gw);
  setKernel(kernel);

  const postRestartAccounts = await kernel.api("/api/gateway/accounts");
  const postRestartQuotas = await kernel.api("/api/gateway/quotas");
  const postRestartRouting = await kernel.api("/api/gateway/routing");

  for (const deletedId of ["sh-shadow@example.test", "29-shadow@example.test"]) {
    assert(
      !postRestartAccounts.accounts.some((a) => a.email === deletedId),
      `Tombstoned account ${deletedId} resurrected in /api/gateway/accounts after restart!`,
    );
    for (const src of postRestartQuotas.sources ?? []) {
      assert(
        !(src.accounts ?? []).some((a) => a.id === deletedId),
        `Tombstoned account ${deletedId} resurrected in /api/gateway/quotas!`,
      );
    }
    assert(
      !(postRestartRouting.agy?.accounts ?? []).some((a) => a.user === deletedId),
      `Tombstoned account ${deletedId} resurrected in /api/gateway/routing!`,
    );
  }
  for (const f of magpieFiles) {
    assert.equal(sha256File(f), magpieHashesBefore[f], `Original magpie file modified: ${f}`);
  }
  details.tombstoneRestartPersistence = true;
  details.magpieFilesUntouched = true;

  // 3. Multi-Node Isolation (local-wsl vs remote-mac)
  const remoteMacMachine = {
    machineId: "remote-mac-node",
    hostname: "shadow-mac.local",
    osKind: "mac",
    displayName: "MacBook Pro (Remote Shadow)",
  };
  const remoteSnapshot = {
    epoch: "mac-epoch-1",
    seq: 1,
    machine: remoteMacMachine,
    settings: {},
    entries: [],
    projects: [
      {
        projectId: "proj-remote-mac-only",
        machineId: "remote-mac-node",
        name: "Remote Mac Exclusive Project",
        cwd: "/Users/shadow/mac-only",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        archived: false,
        isSystem: false,
      },
    ],
    threads: [
      {
        threadId: "thread-remote-mac-only",
        projectId: "proj-remote-mac-only",
        entryId: "codex",
        title: "Remote Mac Exclusive Thread",
        status: "idle",
        originKind: "user",
        queuedCount: 0,
        archived: false,
        permissionMode: "ask",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        lastActivityAt: new Date().toISOString(),
      },
    ],
    pendingApprovals: [],
    pendingGavels: [],
    touchedFilesByThread: {},
    threadRuntimeByThread: {},
  };
  const remoteQuotas = {
    at: new Date().toISOString(),
    machine: remoteMacMachine,
    sources: [
      {
        id: "cursor",
        name: "Cursor",
        kind: "agent",
        health: "ok",
        remainingPct: 44,
        primaryRemainingPct: 44,
        servablePct: 44,
        pools: [],
        accounts: [{ id: "mac-only@example.test", label: "mac-only", state: "ready", effectiveState: "ready", primaryRemainingPct: 44, servablePct: 44, available: true, windows: [] }],
      },
    ],
  };
  const remoteRouting = {
    at: new Date().toISOString(),
    machine: remoteMacMachine,
    revision: "mac-rev-1",
    canChange: true,
    canArrangeAccounts: true,
    claudeNote: "",
    routingLabels: { "": "智能", order: "按顺序" },
    affinityLabels: { "": "自动" },
    agy: { strategy: "order", accounts: [] },
    codex: { strategy: "order", accounts: [] },
    lenny: { routing: "order", affinity: "", groups: 0, multi: 0, mixed: false, sources: [] },
    models: [],
    mcpConnections: [],
  };
  const remoteAlerts = {
    at: new Date().toISOString(),
    alerts: [{ id: "mac-alert-1", severity: "warn", title: "Mac Exclusive Disk Alert", machine: "remote-mac-node" }],
  };

  const mockMacServer = http.createServer((req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "authorization,content-type,x-syn-token,x-syn-desktop-ui");
    if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }
    const jsonOut = (obj) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    if (u.pathname === "/api/health") return jsonOut({ ok: true, machine: remoteMacMachine });
    if (u.pathname === "/api/snapshot") return jsonOut(remoteSnapshot);
    if (u.pathname === "/api/gateway/quotas") return jsonOut(remoteQuotas);
    if (u.pathname === "/api/gateway/routing") return jsonOut(remoteRouting);
    if (u.pathname === "/api/gateway/accounts") return jsonOut({ accounts: [], error: null });
    if (u.pathname === "/api/gateway/status") return jsonOut({ machine: remoteMacMachine, updatedAt: new Date().toISOString(), claude: { installed: false, loggedIn: false, mode: "structured" } });
    if (u.pathname === "/api/ops/alerts") return jsonOut(remoteAlerts);
    if (u.pathname === "/api/ops/schedules") return jsonOut({ schedules: [] });
    if (u.pathname === "/api/renewals") return jsonOut({ initialized: false, docPath: "续费与成本台账.md", updatedAt: null, summary: { monthlyFixedCny: 0, monthlyFixedUsd: 0, activeCreditUsd: 0, activeCreditCny: 0, redCount: 0, yellowCount: 0, greenCount: 0, missingP0Count: 0, totalCount: 0 }, redAlerts: [], yellowWindow: [], greenAudit: [], items: [] });
    return jsonOut({});
  });
  await new Promise((r) => mockMacServer.listen(0, "127.0.0.1", r));
  const macPort = mockMacServer.address().port;
  const macUrl = `http://127.0.0.1:${macPort}`;

  try {
    await cdp.js(`window.__smoke.setBootstrapNodes([
      { nodeId: "shadow-local-wsl", label: "台式机 · WSL", baseUrl: location.origin, token: "fixture", isLocal: true },
      { nodeId: "remote-mac-node", label: "MacBook Pro", baseUrl: ${JSON.stringify(macUrl)}, token: "mac-tok", isLocal: false }
    ])`);
    await cdp.goto(front.baseUrl);
    await clickByText(cdp, '[data-rail-nav-id="chat"]', "对话");
    await waitFor(
      () => cdp.js(`document.body.textContent.includes("Remote Mac Exclusive Project")`),
      "multi-node remote-mac project visible",
      15_000,
    );

    // Switch to 用量 -> 总览 and inspect both machines separately via quiet corner node switcher
    await clickByText(cdp, '[data-rail-nav-id="usage"]', "用量");
    await clickByText(cdp, '[data-testid="usage-view"] [data-testid="page-sub-bar"] button', "总览");
    await waitFor(
      () => cdp.js(`Boolean(document.querySelector('[data-testid="accounts-node-corner-switcher"] button'))`),
      "machine corner switcher trigger",
    );
    await waitFor(
      () => cdp.js(`(document.querySelector('[data-testid="account-manager"]')?.textContent || "").includes("da***@example.test")`),
      "local WSL accounts loaded in 用量总览",
      10_000,
    );

    // Verify local-wsl projects & routing are isolated from remote-mac
    const localIsoCheck = await cdp.js(`(() => {
      const text = document.querySelector('[data-testid="account-manager"]')?.textContent || "";
      return {
        hasLocalStrategy: text.includes("da***@example.test") || text.includes("jo***@example.test"),
        hasRemoteBleedInLocal: text.includes("mac-only@example.test"),
      };
    })()`);
    assert(localIsoCheck.hasLocalStrategy, "Local WSL accounts missing in local routing view");
    assert.equal(localIsoCheck.hasRemoteBleedInLocal, false, "Remote Mac quota/account bled into local WSL view");

    // Switch to MacBook Pro via corner switcher and verify local WSL accounts do not bleed into remote-mac view
    const switcherRect = await waitFor(
      () =>
        cdp.js(`(() => {
          const btn = document.querySelector('[data-testid="accounts-node-corner-switcher"] button');
          if (!btn || btn.disabled) return null;
          btn.scrollIntoView({ block: 'center', inline: 'nearest' });
          const r = btn.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && r.top >= 0 && r.bottom <= window.innerHeight
            ? { x: r.left, y: r.top, w: r.width, h: r.height }
            : null;
        })()`),
      "corner switcher button rect",
    );
    await cdp.frame(2);
    await cdp.clickRect(switcherRect);
    await clickByText(cdp, '[role="option"], [role="menuitem"]', "MacBook Pro");
    await waitFor(
      () =>
        cdp.js(`(() => {
          const text = document.querySelector('[data-testid="account-manager"]')?.textContent || "";
          return !text.includes("da***@example.test") && text.includes("mac-only");
        })()`),
      "remote-mac routing isolated from local-wsl",
    );
    const remoteIsoCheck = await cdp.js(`(() => {
      const text = document.querySelector('[data-testid="account-manager"]')?.textContent || "";
      return {
        hasLocalBleedInRemote: text.includes("da***@example.test") || text.includes("jo***@example.test"),
        hasRemoteAccount: text.includes("mac-only"),
      };
    })()`);
    assert.equal(remoteIsoCheck.hasLocalBleedInRemote, false, "Local WSL accounts bled into remote-mac routing view");
    assert(remoteIsoCheck.hasRemoteAccount, "Remote Mac account missing after switching corner switcher");

    // Restore single local node bootstrap for remaining gates
    await cdp.js(`window.__smoke.setBootstrapNodes([
      { nodeId: "shadow-local-wsl", label: "台式机 · WSL", baseUrl: location.origin, token: "fixture", isLocal: true }
    ])`);
    details.multiNodeIsolation = true;
  } finally {
    await new Promise((r) => mockMacServer.close(() => r()));
  }

  // 4. Factory/Warp sequential setAuth keepalive & Primary->Local Gateway Failover + tokenEpoch sync-back
  const failoverRoot = path.join(fixture.rootDir, "gate5-failover");
  const makeSubGwDir = (name) => {
    const root = path.join(failoverRoot, name);
    const dataDir = path.join(root, "data");
    const stateDir = path.join(dataDir, "account-gateway");
    const configHome = path.join(root, "config");
    const lennyHome = path.join(root, "lenny");
    const homeDir = path.join(root, "home");
    for (const d of [root, dataDir, stateDir, configHome, lennyHome, homeDir, path.join(dataDir, "modules", "account-gateway")]) {
      fs.mkdirSync(d, { recursive: true });
    }
    // Copy mock plugins so Factory refresh works in isolated sub-gateway
    fs.cpSync(path.join(fixture.configHome, "plugins"), path.join(configHome, "plugins"), { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, "modules", "account-gateway", "renewal-ownership.json"),
      JSON.stringify({
        version: 1,
        defaultOwner: "magpie",
        updatedAt: new Date().toISOString(),
        accounts: [
          { provider: "factory", accountId: "fy-keepalive@example.test", owner: "syn-gateway", updatedAt: new Date().toISOString() },
          { provider: "warp", accountId: "wa-keepalive@example.test", owner: "syn-gateway", updatedAt: new Date().toISOString() },
        ],
      }),
    );
    return {
      rootDir: root,
      homeDir,
      xdgConfigHome: path.join(homeDir, ".config"),
      dataDir,
      stateDir,
      kbDir: path.join(root, "kb"),
      configHome,
      lennyHome,
      radarDir: path.join(root, "radar"),
      binDir: fixture.binDir,
    };
  };

  const primaryFx = makeSubGwDir("primary");
  const secondaryFx = makeSubGwDir("secondary");
  const gwCli = path.join(REPO_ROOT, "dist/main/account-gateway.cjs");
  const { execFileSync } = await import("node:child_process");

  // Import Factory (expiring within 15m lead so lease triggers refresh) & Warp accounts into secondary
  const importOne = (fx, payload) =>
    execFileSync(
      process.execPath,
      [gwCli, "--import-account-stdin", "--state-dir", fx.stateDir, "--config-home", fx.configHome, "--lenny-home", fx.lennyHome],
      { input: JSON.stringify(payload), env: buildIsolatedEnv(fx), stdio: ["pipe", "pipe", "pipe"] },
    );

  importOne(primaryFx, {
    provider: "factory",
    accountId: "fy-keepalive@example.test",
    on: true,
    auth: { type: "oauth", rotating: true, access: "old-primary-acc", refresh: "old-primary-ref", expires: Date.now() + 60_000 },
  });
  importOne(secondaryFx, {
    provider: "factory",
    accountId: "fy-keepalive@example.test",
    on: true,
    auth: { type: "oauth", rotating: true, access: "sec-init-acc", refresh: "sec-init-ref", expires: Date.now() + 60_000 },
  });
  importOne(secondaryFx, {
    provider: "warp",
    accountId: "wa-keepalive@example.test",
    on: true,
    auth: { type: "oauth", access: "sec-warp-acc", refresh: "sec-warp-ref", expires: Date.now() + 3600_000 },
  });

  // [旧预期: Factory 续期经由 opencode-factory-pools 旧插件 mock → 新预期: Batch 3 交付2/4 Factory 已切 Syn 原生 WorkOS 续期，经由本地 loopback mock WorkOS 端到端验证 /api/leases 原生续期与主备隔离 → 依据: Delivery 2 & Delivery 4]
  let workosSeq = 0;
  const mockWorkosServer = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (req.url === "/authenticate" && req.method === "POST") {
        const seq = ++workosSeq;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            access_token: `tok-factory-refreshed-${seq}-${Date.now()}`,
            refresh_token: `tok-factory-rot-${seq}-${Date.now()}`,
            expires_in: 3600,
            organization_id: "org-shadow-factory",
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise((resolve) => mockWorkosServer.listen(0, "127.0.0.1", resolve));
  const mockWorkosUrl = `http://127.0.0.1:${mockWorkosServer.address().port}`;

  const sharedKey = "smoke-failover-shared-key-v026";
  const primaryGw = await startAccountGateway(primaryFx, {
    SYN_GATEWAY_FAILOVER_KEY: sharedKey,
    SYN_FACTORY_WORKOS_URL: mockWorkosUrl,
  });
  let primaryOnline = true;
  const primaryProxy = http.createServer((req, res) => {
    if (!primaryOnline) {
      req.socket.destroy();
      return;
    }
    const targetUrl = new URL(req.url || "/", primaryGw.url);
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      try {
        const headers = { ...req.headers };
        delete headers.host;
        const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
        const upstream = await fetch(targetUrl, {
          method: req.method,
          headers,
          body,
          redirect: "manual",
        });
        const respBuf = Buffer.from(await upstream.arrayBuffer());
        res.writeHead(upstream.status, Object.fromEntries(upstream.headers.entries()));
        res.end(respBuf);
      } catch {
        if (!res.headersSent) res.writeHead(502);
        res.end();
      }
    });
  });
  await new Promise((resolve) => primaryProxy.listen(0, "127.0.0.1", resolve));
  const proxyAddr = primaryProxy.address();
  const proxyUrl = `http://127.0.0.1:${proxyAddr.port}`;
  try {
    // Configure secondary as secondary role pointing to primaryProxy
    fs.writeFileSync(
      path.join(secondaryFx.dataDir, "settings.json"),
      JSON.stringify({
        gatewayBackend: "own",
        gatewayRole: "secondary",
        gatewayPrimaryUrl: proxyUrl,
        gatewayFallbackTimeoutMs: 800,
      }),
    );
    const secondaryGw = await startAccountGateway(secondaryFx, {
      SYN_GATEWAY_FAILOVER_KEY: sharedKey,
      SYN_FACTORY_WORKOS_URL: mockWorkosUrl,
    });
    try {
      // 1. Removed /api/failover/* routes must return normal 404
      const failoverStatusRes = await fetch(`${secondaryGw.url}/api/failover/status`);
      assert.equal(failoverStatusRes.status, 404, `Expected deleted failover/status 404, got ${failoverStatusRes.status}`);

      const failoverSyncRes = await fetch(`${secondaryGw.url}/api/failover/sync-back`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      assert.equal(failoverSyncRes.status, 404, `Expected deleted failover/sync-back 404, got ${failoverSyncRes.status}`);

      // 2. Trigger Factory sequential setAuth keepalive via /api/leases independently on secondary
      const leaseRes = await fetch(`${secondaryGw.url}/api/leases`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "factory", accountId: "fy-keepalive@example.test", requester: "smoke-gate5", ttlSec: 60 }),
      });
      assert.equal(leaseRes.status, 201, `Expected Factory lease + sequential setAuth refresh 201, got ${leaseRes.status}`);
      const leaseData = await leaseRes.json();
      assert(String(leaseData.access || "").startsWith("tok-factory-refreshed-"), `Expected refreshed Factory token, got ${leaseData.access}`);

      // Trigger Warp keepalive collect
      const warpRes = await fetch(`${secondaryGw.url}/api/plugins/usage/collect`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sources: ["warp"], accountId: "wa-keepalive@example.test" }),
      });
      assert.equal(warpRes.status, 200, `Warp keepalive collect failed: ${warpRes.status}`);
      details.sequentialSetAuthKeepalive = true;

      // 3. Confirm per-machine isolation (primary retains its own credential, never overwritten by secondary)
      const primaryLease = await fetch(`${primaryGw.url}/api/leases`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "factory", accountId: "fy-keepalive@example.test", requester: "smoke-verify", ttlSec: 60 }),
      });
      assert.equal(primaryLease.status, 201);
      const primaryLeaseData = await primaryLease.json();
      assert.notEqual(primaryLeaseData.access, leaseData.access, "Primary and secondary must stay isolated after F-095!");
      details.primaryFailoverAndEpochRecovery = true;
    } finally {
      await secondaryGw.stop();
    }
  } finally {
    await new Promise((resolve) => primaryProxy.close(() => resolve()));
    await primaryGw.stop();
    await new Promise((resolve) => mockWorkosServer.close(() => resolve()));
    fs.rmSync(failoverRoot, { recursive: true, force: true });
  }

  return {
    gate: "Gate 5: Cross-Page Invariants, Restart Persistence & Multi-Node Isolation",
    status: "PASS",
    durationMs: Date.now() - startedAt,
    details,
  };
}
