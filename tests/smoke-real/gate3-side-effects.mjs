import assert from "node:assert/strict";
import { waitFor } from "./harness.mjs";

export async function runGate3({ cdp, front }) {
  const startedAt = Date.now();
  await cdp.goto(front.baseUrl);
  await cdp.setViewport(1280, 800, 1);

  // Navigate to 用量 -> 总览 (all account pools render directly below)
  const usageNavRect = await waitFor(
    () =>
      cdp.js(`(() => {
        const el = document.querySelector('[data-rail-nav-id="usage"]');
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return r.width > 0 ? { x: r.left, y: r.top, w: r.width, h: r.height } : null;
      })()`),
    "usage rail nav",
  );
  await cdp.clickRect(usageNavRect);
  const overviewTabRect = await waitFor(
    () =>
      cdp.js(`(() => {
        const btn = [...document.querySelectorAll('[data-testid="usage-view"] [data-testid="page-sub-bar"] button')].find(b => (b.textContent || '').trim() === '总览');
        if (!btn) return null;
        const r = btn.getBoundingClientRect();
        return r.width > 0 ? { x: r.left, y: r.top, w: r.width, h: r.height } : null;
      })()`),
    "总览 tab",
  );
  await cdp.clickRect(overviewTabRect);
  await waitFor(() => cdp.js(`!!document.querySelector('[data-testid="gateway-account-card"]')`), "unified account cards");
  await cdp.frame(2);

  // 1. Test 1-click "重新登录" in "全部" view
  await cdp.js(`window.__smoke.clearCounters()`);
  const scrollIntoScrollableContainer = `
    function scrollTargetIntoView(el) {
      let scroller = el.parentElement;
      while (scroller && scroller !== document.documentElement) {
        const st = getComputedStyle(scroller);
        if ((st.overflowY === 'auto' || st.overflowY === 'scroll') && scroller.scrollHeight > scroller.clientHeight) {
          break;
        }
        scroller = scroller.parentElement;
      }
      if (scroller && scroller !== document.documentElement) {
        const sr = scroller.getBoundingClientRect();
        const er = el.getBoundingClientRect();
        scroller.scrollTop += (er.top - sr.top) - (scroller.clientHeight / 2) + (er.height / 2);
      } else {
        el.scrollIntoView({ block: 'center' });
      }
    }
  `;
  await waitFor(
    () =>
      cdp.js(`(() => {
        ${scrollIntoScrollableContainer}
        const cards = [...document.querySelectorAll('[data-testid="gateway-account-card"]')];
        const btn = cards
          .flatMap(c => [...c.querySelectorAll('[data-testid="account-card-actions"] > button')])
          .find(b => b.textContent === '重新登录' && !b.closest('details:not([open])') && b.offsetParent !== null && !b.disabled);
        if (!btn) return false;
        scrollTargetIntoView(btn);
        return true;
      })()`),
    "relogin button in 全部 view",
  );
  await cdp.frame(3);
  const reloginRect = await cdp.js(`(() => {
    ${scrollIntoScrollableContainer}
    const cards = [...document.querySelectorAll('[data-testid="gateway-account-card"]')];
    const btn = cards
      .flatMap(c => [...c.querySelectorAll('[data-testid="account-card-actions"] > button')])
      .find(b => b.textContent === '重新登录' && !b.closest('details:not([open])') && b.offsetParent !== null && !b.disabled);
    if (!btn) return null;
    scrollTargetIntoView(btn);
    const r = btn.getBoundingClientRect();
    return r.width > 0 && r.height > 0 ? { x: r.left, y: r.top, w: r.width, h: r.height } : null;
  })()`);
  assert(reloginRect, "relogin button rect missing after scroll");

  await cdp.js(`(() => {
    window.__smokeClickAt = null;
    document.addEventListener('click', () => { window.__smokeClickAt = performance.now(); }, { capture: true, once: true });
  })()`);
  await cdp.clickRect(reloginRect);

  const reloginOpen = await waitFor(
    () => cdp.js(`window.__smoke.externalOpens[0] || null`),
    "openExternal after relogin click",
    3000,
  );
  const tReloginClick = await cdp.js(`window.__smokeClickAt`);
  const reloginLatencyMs = Math.round(reloginOpen.at - tReloginClick);
  assert(reloginLatencyMs <= 300, `openExternal latency on relogin exceeded 300ms: ${reloginLatencyMs}ms`);
  assert(/^https:\/\/app\.warp\.dev\/oauth\/authorize/.test(reloginOpen.url), `Unexpected relogin OAuth URL: ${reloginOpen.url}`);

  // Check top-pinned waiting banner is visible in first viewport (1280x800)
  let clipboardCaptured = false;
  try {
    const bannerCheck = await waitFor(
      () =>
        cdp.js(`(() => {
          const el = document.querySelector('[data-testid="account-login-banner"]');
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { top: r.top, bottom: r.bottom, width: r.width, height: r.height, hasCode: !!el.querySelector('button[title="复制验证码"]') };
        })()`),
      "account-login-banner visible",
    );
    assert(
      bannerCheck.top >= 0 && bannerCheck.bottom <= 800 && bannerCheck.width > 0 && bannerCheck.height > 0,
      `Login banner not visible in 1280x800 viewport: ${JSON.stringify(bannerCheck)}`,
    );

    // Test clipboard stub if userCode copy button is rendered
    if (bannerCheck.hasCode) {
      const copyRect = await cdp.js(`(() => {
        const b = document.querySelector('[data-testid="account-login-banner"] button[title="复制验证码"]');
        const r = b.getBoundingClientRect();
        return { x: r.left, y: r.top, w: r.width, h: r.height };
      })()`);
      await cdp.clickRect(copyRect);
      const clip = await waitFor(() => cdp.js(`window.__smoke.clipboardWrites[0] || null`), "clipboard write", 2000);
      assert(clip.text.length > 0, "Expected non-empty clipboard userCode");
      clipboardCaptured = true;
    }
  } finally {
    // Always cancel running relogin session before leaving or failing Gate 3 so subsequent gates are clean
    await cdp.js(`(() => {
      const b = [...document.querySelectorAll('[data-testid="account-login-banner"] button')].find(x => x.textContent === '取消登录');
      if (b && !b.disabled) b.click();
    })()`).catch(() => {});
    await waitFor(
      () => cdp.js(`![...document.querySelectorAll('[data-testid="account-login-banner"] button')].some(b => b.textContent === '取消登录')`),
      "relogin cancelled",
      5000,
    ).catch(() => {});
  }

  // 2. Test "添加账号 -> 选厂商 -> 确认登录" triggers openExternal <= 300ms & shows modal polling in viewport
  await cdp.js(`window.__smoke.clearCounters()`);
  await waitFor(
    () =>
      cdp.js(`(() => {
        const b = document.querySelector('[data-testid="add-account-btn"]');
        if (!b || b.disabled) return false;
        b.scrollIntoView({ block: 'center' });
        return true;
      })()`),
    "添加账号 button ready",
  );
  await cdp.frame(2);
  const addRect = await cdp.js(`(() => {
    const b = document.querySelector('[data-testid="add-account-btn"]');
    if (!b || b.disabled) return null;
    const r = b.getBoundingClientRect();
    return r.width > 0 && r.height > 0 ? { x: r.left, y: r.top, w: r.width, h: r.height } : null;
  })()`);
  assert(addRect, "添加账号 button missing or disabled");
  await cdp.clickRect(addRect);

  const codexCardRect = await waitFor(
    () =>
      cdp.js(`(() => {
        const el = document.querySelector('[data-testid="login-vendor-card"][data-vendor="codex"]');
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: r.left, y: r.top, w: r.width, h: r.height };
      })()`),
    "codex login vendor card",
  );
  await cdp.clickRect(codexCardRect);
  await cdp.frame(2);

  const confirmRect = await cdp.js(`(() => {
    const b = [...document.querySelectorAll('[role="dialog"] button')].find(x => x.textContent === '确认登录');
    if (!b) return null;
    const r = b.getBoundingClientRect();
    return { x: r.left, y: r.top, w: r.width, h: r.height };
  })()`);
  assert(confirmRect, "确认登录 button missing");
  await cdp.js(`(() => {
    window.__smokeClickAt = null;
    document.addEventListener('click', () => { window.__smokeClickAt = performance.now(); }, { capture: true, once: true });
  })()`);
  await cdp.clickRect(confirmRect);

  const addOpen = await waitFor(
    () => cdp.js(`window.__smoke.externalOpens[0] || null`),
    "openExternal after add-account confirm",
    3000,
  );
  const tAddConfirm = await cdp.js(`window.__smokeClickAt`);
  const addLatencyMs = Math.round(addOpen.at - tAddConfirm);
  assert(addLatencyMs <= 300, `openExternal latency on add account exceeded 300ms: ${addLatencyMs}ms`);
  assert(addOpen.url.startsWith("https://auth.openai.com/oauth/authorize"), `Unexpected Codex OAuth URL: ${addOpen.url}`);

  const modalPollingRect = await waitFor(
    () =>
      cdp.js(`(() => {
        const el = document.querySelector('[data-testid="login-modal-polling"]');
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { top: r.top, bottom: r.bottom, width: r.width, height: r.height };
      })()`),
    "login-modal-polling visible",
  );
  assert(
    modalPollingRect.top >= 0 && modalPollingRect.bottom <= 800 && modalPollingRect.width > 0,
    `Modal polling view outside 1280x800 viewport: ${JSON.stringify(modalPollingRect)}`,
  );

  // Cancel modal login session
  const modalCancelRect = await cdp.js(`(() => {
    const b = [...document.querySelectorAll('[role="dialog"] button')].find(x => x.textContent === '取消登录');
    const r = b.getBoundingClientRect();
    return { x: r.left, y: r.top, w: r.width, h: r.height };
  })()`);
  await cdp.clickRect(modalCancelRect);
  await cdp.frame(2);

  // 3. Verify syn:// deep-link callback recording
  await cdp.js(`window.__smoke.triggerDeepLink("syn://inbox?threadId=f42faf3f-883a-44ef-a1f8-2e4e0b1b1d32")`);
  const dl = await cdp.js(`window.__smoke.deepLinkReceived`);
  assert.equal(dl.length, 1, "syn:// deep link callback not captured");

  return {
    gate: "Gate 3: Side-Effect Stub Interceptor",
    status: "PASS",
    durationMs: Date.now() - startedAt,
    details: {
      reloginLatencyMs,
      reloginUrlHost: new URL(reloginOpen.url).host,
      addLatencyMs,
      addUrlHost: new URL(addOpen.url).host,
      clipboardCaptured,
      bannerInFirstViewport: true,
      modalPollingInFirstViewport: true,
      deepLinkCaptured: true,
    },
  };
}
