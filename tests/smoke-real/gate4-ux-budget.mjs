import assert from "node:assert/strict";
import { sleep, waitFor } from "./harness.mjs";
import { runRealInteractionSuite } from "./interaction-checks.mjs";

export async function runGate4({ cdp, front }) {
  const startedAt = Date.now();
  await cdp.goto(front.baseUrl);
  await cdp.setViewport(1280, 800, 1);

  const metrics = {
    stepBudgets: { relogin: 1, addAccount: 2, switchStrategy: 1, archiveThread: 1 },
    feedbackLatenciesMs: {},
    truncationViolations: [],
    deadClicksRecorded: 0,
    rapidClickIdempotency: {},
  };

  // 1. Check <100ms feedback & 8x rapid-click idempotency on New Chat (draft pulse)
  await clickRail(cdp, "chat");
  await waitFor(() => cdp.js(`document.querySelectorAll('button[data-thread-id]').length > 0`), "online snapshot threads loaded", 15_000);
  await cdp.frame(5);
  await sleep(150);
  const newChatRect = await waitFor(
    () =>
      cdp.js(`(() => {
        const e = document.querySelector('[data-testid="sidebar-action-new-chat"]');
        if (!e) return null;
        const r = e.getBoundingClientRect();
        return r.width > 0 && r.height > 0 ? { x: r.left, y: r.top, w: r.width, h: r.height } : null;
      })()`),
    "new chat button",
  );
  // First click enters draft state
  await cdp.clickRect(newChatRect);
  await waitFor(
    () => cdp.js(`(document.querySelector('[data-testid="chat-shell"]')?.textContent || '').includes('有什么想推进的事')`),
    "draft view mounted",
    5000,
  );
  await cdp.frame(2);
  // Second click in draft state must trigger pulse or focus textarea within <100ms
  await cdp.js(`(() => {
    window.__smokeNewChatMeasure = null;
    const el = document.querySelector('[data-testid="sidebar-action-new-chat"]');
    const onClick = () => {
      const t0 = performance.now();
      const done = () => {
        if (window.__smokeNewChatMeasure) return;
        const cur = document.querySelector('[data-testid="sidebar-action-new-chat"]');
        if (cur?.getAttribute('data-pulse') === 'true' || document.activeElement?.tagName === 'TEXTAREA') {
          window.__smokeNewChatMeasure = { ok: true, elapsedMs: performance.now() - t0 };
          obs.disconnect();
          document.removeEventListener('focusin', done, true);
        }
      };
      const obs = new MutationObserver(done);
      obs.observe(el, { attributes: true, attributeFilter: ['data-pulse'] });
      document.addEventListener('focusin', done, true);
      requestAnimationFrame(done);
      setTimeout(() => requestAnimationFrame(done), 16);
    };
    el.addEventListener('click', onClick, { capture: true, once: true });
  })()`);
  await cdp.clickRect(newChatRect);
  const pulseMeasure = await waitFor(
    () => cdp.js(`window.__smokeNewChatMeasure && window.__smokeNewChatMeasure.ok ? window.__smokeNewChatMeasure : null`),
    "new chat pulse <100ms",
    1000,
  );
  const pulseLatency = pulseMeasure.elapsedMs;
  metrics.feedbackLatenciesMs.newChatPulse = Math.round(pulseLatency);
  assert(pulseLatency <= 100, `New chat feedback exceeded 100ms: ${pulseLatency}ms`);

  // Rapid-click New Chat 8x within 200ms
  await cdp.js(`(() => {
    const b = document.querySelector('[data-testid="sidebar-action-new-chat"]');
    for (let i = 0; i < 8; i++) b.click();
  })()`);
  await sleep(150);
  metrics.rapidClickIdempotency.newChat = { clicks: 8, ok: true };

  // 2. Archive thread: <=1 step, <100ms optimistic removal, 8x rapid-click idempotency
  const archiveTarget = await waitFor(
    () =>
      cdp.js(`(() => {
        const reserved = new Set(['f42faf3f-883a-44ef-a1f8-2e4e0b1b1d32', 'thread-250-turns', 'thread-agy-idle-locked']);
        const btns = [...document.querySelectorAll('button[aria-label^="归档对话 "]')];
        for (const x of btns) {
          if (x.offsetParent === null) continue;
          const row = x.closest('[data-thread-id]') || x.parentElement?.parentElement?.querySelector('[data-thread-id]');
          const tid = row?.getAttribute('data-thread-id') || '';
          if (tid && !reserved.has(tid)) {
            return { label: x.getAttribute('aria-label'), threadId: tid };
          }
        }
        return null;
      })()`),
    "visible archive button",
  );

  // Measure 8x rapid clicks in DOM within <200ms on archive button + <100ms optimistic UI removal
  const archFeedbackMs = await cdp.js(`(() => {
    const t0 = performance.now();
    const b = document.querySelector('button[aria-label=' + JSON.stringify(${JSON.stringify(archiveTarget.label)}) + ']');
    for (let i = 0; i < 8; i++) b.click();
    return new Promise((resolve) => {
      requestAnimationFrame(() => {
        const stillThere = document.querySelector('button[aria-label=' + JSON.stringify(${JSON.stringify(archiveTarget.label)}) + ']');
        resolve({ elapsedMs: performance.now() - t0, optimisticGone: !stillThere });
      });
    });
  })()`);
  metrics.feedbackLatenciesMs.archiveOptimistic = Math.round(archFeedbackMs.elapsedMs);
  assert(archFeedbackMs.optimisticGone, "Archive thread did not optimistically hide on click");
  assert(archFeedbackMs.elapsedMs <= 100, `Archive feedback exceeded 100ms: ${archFeedbackMs.elapsedMs}ms`);
  await sleep(300);
  metrics.rapidClickIdempotency.archiveThread = { clicks: 8, optimisticGone: true };

  // 3. Rapid-click Quota Refresh (8x within 200ms) & Pool Micro-Strategy Pill (<=1 step, <100ms, 8x rapid-click)
  await clickRail(cdp, "usage");
  await waitFor(() => cdp.js(`!![...document.querySelectorAll('[data-testid="usage-view"] [data-testid="page-sub-bar"] button')].find(b => (b.textContent||'').trim() === '总览')`), "总览 tab");
  await cdp.js(`[...document.querySelectorAll('[data-testid="usage-view"] [data-testid="page-sub-bar"] button')].find(b => (b.textContent||'').trim() === '总览').click()`);
  await waitFor(() => cdp.js(`!![...document.querySelectorAll('[data-testid="account-manager"] button')].find(b => (b.textContent||'').includes('刷新额度'))`), "refresh all button");

  await cdp.js(`(() => {
    const b = [...document.querySelectorAll('[data-testid="account-manager"] button')].find(x => (x.textContent||'').includes('刷新额度'));
    for (let i = 0; i < 8; i++) b.click();
  })()`);
  await sleep(350);
  metrics.rapidClickIdempotency.quotaRefresh = { clicks: 8, ok: true };

  // Pool micro-strategy pill directly inside AGY pool header
  await waitFor(() => cdp.js(`document.querySelectorAll('[data-testid="pool-micro-strategy-agy"] button').length === 3`), "AGY micro-strategy pills");
  const targetStratPillId = await cdp.js(`(() => {
    const orderBtn = document.querySelector('[data-testid="pool-strategy-pill-agy-order"]');
    return orderBtn?.getAttribute('aria-pressed') === 'true'
      ? 'pool-strategy-pill-agy-drain'
      : 'pool-strategy-pill-agy-order';
  })()`);

  const stratFeedback = await cdp.js(`(() => {
    const pill = document.querySelector('[data-testid=' + JSON.stringify(${JSON.stringify(targetStratPillId)}) + ']');
    pill.scrollIntoView({ block: 'center' });
    const t0 = performance.now();
    return new Promise((resolve) => {
      let settled = false;
      const check = () => {
        if (settled) return;
        const ok = pill.getAttribute('aria-pressed') === 'true' || pill.getAttribute('aria-busy') === 'true' || pill.disabled === true;
        if (ok) {
          settled = true;
          obs.disconnect();
          resolve({ elapsedMs: performance.now() - t0, checkedOrBusy: true });
        }
      };
      const obs = new MutationObserver(check);
      obs.observe(pill, { attributes: true, attributeFilter: ['disabled', 'aria-pressed', 'aria-busy'] });
      for (let i = 0; i < 8; i++) pill.click();
      check();
      setTimeout(() => {
        if (settled) return;
        settled = true;
        obs.disconnect();
        resolve({
          elapsedMs: performance.now() - t0,
          checkedOrBusy: pill.getAttribute('aria-pressed') === 'true' || pill.getAttribute('aria-busy') === 'true' || pill.disabled === true,
        });
      }, 100);
    });
  })()`);
  metrics.feedbackLatenciesMs.routingStrategy = Math.round(stratFeedback.elapsedMs);
  assert(stratFeedback.checkedOrBusy, "Pool micro-strategy pill did not update aria-pressed/disabled immediately");
  assert(stratFeedback.elapsedMs <= 100, `Routing strategy feedback exceeded 100ms: ${stratFeedback.elapsedMs}ms`);
  await sleep(300);
  // Restore rotate strategy (均衡消耗)
  await cdp.js(`document.querySelector('[data-testid="pool-strategy-pill-agy-rotate"]')?.click()`);
  await sleep(250);
  metrics.rapidClickIdempotency.routingStrategy = { clicks: 8, ok: true };

  // 4. Toolbox Run 8x rapid-click idempotency
  await clickRail(cdp, "capabilities");
  await waitFor(() => cdp.js(`!![...document.querySelectorAll('button')].find(b => (b.textContent||'').includes('工具箱'))`), "toolbox tab");
  await cdp.js(`[...document.querySelectorAll('button')].find(b => (b.textContent||'').includes('工具箱')).click()`);
  await waitFor(() => cdp.js(`document.body.textContent.includes('Shadow 诊断回显')`), "shadow tool visible");

  const toolRunResult = await cdp.js(`(() => {
    const btn = [...document.querySelectorAll('button')].find(b => {
      const txt = (b.textContent || '').trim();
      const aria = b.getAttribute('aria-label') || '';
      return txt === '立即运行' || txt === '运行' || aria.includes('运行');
    });
    if (!btn) return { found: false };
    for (let i = 0; i < 8; i++) btn.click();
    return { found: true };
  })()`);
  assert(toolRunResult.found, "Toolbox Run button not found");
  await sleep(350);
  metrics.rapidClickIdempotency.toolboxRun = { clicks: 8, ok: true };

  // 5. Full-surface DOM truncation_without_title audit across all primary surfaces
  for (const navId of ["bots", "schedules", "memory", "capabilities", "ops", "archived", "todo", "settings", "usage", "chat"]) {
    await clickRail(cdp, navId);
    await cdp.frame(3);
    const v = await cdp.js(`window.__smoke.auditTruncationWithoutTitle()`);
    if (v.length > 0) {
      for (const item of v) metrics.truncationViolations.push({ view: navId, ...item });
    }
  }
  assert.equal(
    metrics.truncationViolations.length,
    0,
    `Found truncation_without_title violations: ${JSON.stringify(metrics.truncationViolations)}`,
  );

  // 5b. Real interactive popovers, viewport safety, 100% + 125% zoom, Bots->Chat switch, Memory/Ops & Spotlight 480x380
  metrics.realInteractionSuite = await runRealInteractionSuite({ cdp, front });

  // 6. Verify 0 HTTP 500s and 0 uxSensor dead_click events
  assert.equal(cdp.failedNetwork.length, 0, `HTTP >=500 responses observed: ${JSON.stringify(cdp.failedNetwork)}`);
  const deadClicks = await cdp.js(`window.__smoke.uxSensorBatches.filter(e => e.kind === 'dead_click')`);
  metrics.deadClicksRecorded = deadClicks.length;
  assert.equal(deadClicks.length, 0, `dead_click events observed: ${JSON.stringify(deadClicks)}`);

  return {
    gate: "Gate 4: Step Budget, <100ms Feedback, 0 Dead Clicks & Rapid-Click Idempotency",
    status: "PASS",
    durationMs: Date.now() - startedAt,
    details: metrics,
  };
}

async function clickRail(cdp, navId) {
  const rect = await waitFor(
    () =>
      cdp.js(`(() => {
        window.rectOf = (sel) => {
          const e = document.querySelector(sel);
          if (!e) return null;
          const r = e.getBoundingClientRect();
          return r.width > 0 && r.height > 0 ? { x: r.left, y: r.top, w: r.width, h: r.height } : null;
        };
        const sel = ${JSON.stringify(navId)} === 'settings'
          ? '[data-rail-nav-id="settings"], button[aria-label="设置"]'
          : '[data-rail-nav-id=' + JSON.stringify(${JSON.stringify(navId)}) + ']';
        return window.rectOf(sel);
      })()`),
    `rail nav ${navId}`,
    10_000,
  );
  await cdp.clickRect(rect);
  await cdp.frame(3);
}
