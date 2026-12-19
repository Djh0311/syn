import assert from "node:assert/strict";
import { sleep, startKernel, waitFor } from "./harness.mjs";

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Number(sorted[idx].toFixed(2));
}

export async function runGate6({ fixture, shims, cdp, front, getGateway, getKernel, setKernel }) {
  const startedAt = Date.now();

  // Start a fresh kernel with empty caches to test cold Singleflight subprocess storm & clean EventLoop stats
  let kernel = getKernel();
  await kernel.stop();
  shims.resetLogs();
  kernel = await startKernel(fixture, getGateway());
  setKernel(kernel);
  await kernel.apiRaw("/api/health");
  await kernel.resetEventLoopMetrics();

  // 1. Subprocess storm counter: 10 concurrent requests to /api/ops/schedules + /api/ops/alerts
  const stormStartedAt = Date.now();
  const stormResults = await Promise.all([
    ...Array.from({ length: 5 }, () => kernel.apiRaw("/api/ops/schedules")),
    ...Array.from({ length: 5 }, () => kernel.apiRaw("/api/ops/alerts")),
  ]);
  for (const r of stormResults) {
    assert.equal(r.status, 200, `Storm ops request returned ${r.status}`);
  }
  await sleep(200);
  const stormWindowMs = Date.now() - stormStartedAt;
  const crontabCalls = shims.readCrontabCalls();
  const claudeCalls = shims.readClaudeCalls();

  assert(
    crontabCalls.length <= 1,
    `Subprocess storm: crontab invoked ${crontabCalls.length} times in ${stormWindowMs}ms (limit <= 1)`,
  );
  assert.equal(
    claudeCalls.length,
    0,
    `Stopped claude CLI spawned ${claudeCalls.length} times (limit === 0)`,
  );

  // 2. Hammer 7 core APIs (+ doctor) x 20 requests each -> P95 < 200ms
  const endpoints = [
    "/api/gateway/status",
    "/api/gateway/quotas",
    "/api/gateway/routing",
    "/api/gateway/live-feed",
    "/api/ops/schedules",
    "/api/ops/alerts",
    "/api/usage?range=7d",
    "/api/doctor",
  ];

  const apiP95s = {};
  for (const ep of endpoints) {
    // 1 warm call to ensure singleflight/projection initialization is measured realistically
    const warm = await kernel.apiRaw(ep);
    assert.equal(warm.status, 200, `Endpoint ${ep} failed warm check with HTTP ${warm.status}`);

    const timings = [];
    for (let i = 0; i < 20; i++) {
      const r = await kernel.apiRaw(ep);
      assert.equal(r.status, 200, `Endpoint ${ep} failed iteration ${i} with HTTP ${r.status}`);
      timings.push(r.elapsedMs);
    }
    const p95 = percentile(timings, 95);
    const max = Number(Math.max(...timings).toFixed(2));
    apiP95s[ep] = { p95Ms: p95, maxMs: max };
    assert(p95 < 200, `API ${ep} P95=${p95}ms exceeded 200ms hard limit`);
  }

  // 3. Renderer LongTask < 100ms across page switches, 250-turn thread open, and Ctrl+K
  await cdp.goto(front.baseUrl);
  await cdp.setViewport(1280, 800, 1);
  await cdp.js(`document.querySelector('[data-rail-nav-id="chat"]')?.click()`);
  // Wait for initial snapshot hydration & mount to settle before measuring interaction LongTasks
  await waitFor(() => cdp.js(`!!document.querySelector('button[data-thread-id="thread-250-turns"]')`), "initial snapshot settled", 15_000);
  await cdp.frame(5);
  await sleep(100);
  const bootLongTasks = await cdp.js(`window.__smoke.longTasks.slice()`);
  await cdp.js(`window.__smoke.clearCounters()`);

  // Navigate key pages & tag per-step LongTasks
  const longTaskBreakdown = {};
  const allLongTasks = [];
  const collectStepLongTasks = async (step) => {
    const tasks = await cdp.js(`window.__smoke.longTasks.splice(0)`);
    longTaskBreakdown[step] = tasks;
    for (const t of tasks) allLongTasks.push({ step, ...t });
  };
  for (const navId of ["todo", "usage", "ops", "chat"]) {
    const rect = await waitFor(
      () =>
        cdp.js(`(() => {
          const e = document.querySelector('[data-rail-nav-id=' + JSON.stringify(${JSON.stringify(navId)}) + ']');
          if (!e) return null;
          const r = e.getBoundingClientRect();
          return r.width > 0 ? { x: r.left, y: r.top, w: r.width, h: r.height } : null;
        })()`),
      `nav ${navId}`,
    );
    await cdp.clickRect(rect);
    await cdp.frame(3);
    await collectStepLongTasks(`nav:${navId}`);
  }

  // Open 250-turn long thread in ChatView
  const longThreadRect = await waitFor(
    () =>
      cdp.js(`(() => {
        const b = document.querySelector('button[data-thread-id="thread-250-turns"]');
        if (!b) return null;
        b.scrollIntoView({ block: 'center' });
        const r = b.getBoundingClientRect();
        return r.width > 0 ? { x: r.left, y: r.top, w: r.width, h: r.height } : null;
      })()`),
    "250-turn thread in sidebar",
  );
  await cdp.clickRect(longThreadRect);
  await waitFor(
    () =>
      cdp.js(`(() => {
        const sc = document.querySelector('[data-chat-scroll]');
        return sc && sc.dataset.threadId === "thread-250-turns" && sc.querySelectorAll('[data-transcript-item-id]').length > 0;
      })()`),
    "250-turn thread rendered",
    15_000,
  );
  await cdp.frame(4);
  await collectStepLongTasks("open:250-turn");

  // Open Ctrl+K command palette (Control modifier = 2 in CDP Input.dispatchKeyEvent)
  await cdp.pressKey("k", 2);
  await waitFor(() => cdp.js(`!!document.querySelector('[role="dialog"] input')`), "Ctrl+K command palette");
  await cdp.pressKey("Escape");
  await cdp.frame(3);
  await collectStepLongTasks("open:ctrl-k");

  const longTasks = allLongTasks;
  const maxLongTaskMs = longTasks.length ? Number(Math.max(...longTasks.map((t) => t.duration)).toFixed(2)) : 0;
  const bootLongTaskMaxMs = bootLongTasks.length ? Number(Math.max(...bootLongTasks.map((t) => t.duration)).toFixed(2)) : 0;

  // 4. Kernel EventLoop P99 < 50ms
  await sleep(300);
  const elStats = kernel.readEventLoopMetrics();
  const details = {
    eventLoopDelay: elStats,
    apiP95s,
    maxLongTaskMs,
    bootLongTaskMaxMs,
    longTaskCount: longTasks.length,
    longTaskBreakdown,
    crontabCallsIn2s: crontabCalls.length,
    stoppedClaudeSpawns: claudeCalls.length,
  };
  const failWithDetails = (msg) => {
    const err = new Error(msg);
    err.details = details;
    throw err;
  };
  if (bootLongTaskMaxMs >= 250) {
    failWithDetails(
      `Renderer startup boot LongTask=${bootLongTaskMaxMs}ms exceeded 250ms hard limit`,
    );
  }
  if (maxLongTaskMs >= 100) {
    failWithDetails(
      `Renderer max LongTask=${maxLongTaskMs}ms exceeded 100ms hard limit: ${JSON.stringify(longTasks.filter((t) => t.duration >= 100))}`,
    );
  }
  if (!elStats || typeof elStats.p99Ms !== "number") {
    failWithDetails("Missing kernel EventLoop delay metrics");
  }
  if (elStats.p99Ms >= 50) {
    failWithDetails(`Kernel EventLoop P99=${elStats.p99Ms}ms exceeded 50ms hard limit`);
  }

  return {
    gate: "Gate 6: Performance Hard Gate (5.1MB + 12MB + 150 Threads)",
    status: "PASS",
    durationMs: Date.now() - startedAt,
    details,
  };
}
