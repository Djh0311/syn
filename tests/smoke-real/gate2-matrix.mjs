import assert from "node:assert/strict";
import { sleep, waitFor } from "./harness.mjs";

async function assertElementUnoccluded(cdp, findElJs, label) {
  const info = await waitFor(
    () =>
      cdp.js(`(() => {
        const el = (${findElJs})();
        if (!el || el.offsetParent === null || el.disabled) return null;
        let r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return null;
        let scroller = el.parentElement;
        while (scroller && scroller !== document.body) {
          const ov = getComputedStyle(scroller).overflowY;
          if (ov === "auto" || ov === "scroll") break;
          scroller = scroller.parentElement;
        }
        const sr = scroller && scroller !== document.body ? scroller.getBoundingClientRect() : null;
        const clipTop = sr ? Math.max(0, sr.top) : 0;
        const clipBottom = sr ? Math.min(window.innerHeight, sr.bottom) : window.innerHeight;
        if (r.top < clipTop || r.bottom > clipBottom || r.left < 0 || r.right > window.innerWidth) {
          el.scrollIntoView({ block: "nearest", inline: "nearest" });
          r = el.getBoundingClientRect();
          if (r.bottom > clipBottom && scroller && scroller !== document.body) {
            scroller.scrollTop += Math.ceil(r.bottom - clipBottom);
            r = el.getBoundingClientRect();
          }
        }
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        const hit = document.elementFromPoint(cx, cy);
        const ok = Boolean(hit && (hit === el || el.contains(hit)));
        return {
          rect: { x: r.left, y: r.top, w: r.width, h: r.height },
          inViewport: r.left >= 0 && r.right <= window.innerWidth && r.top >= 0 && r.bottom <= window.innerHeight,
          ok,
          hitDesc: hit ? (hit.tagName + (hit.getAttribute("data-testid") ? "[data-testid=" + hit.getAttribute("data-testid") + "]" : "") + "." + String(hit.className || "").slice(0, 60)) : "null",
        };
      })()`),
    label,
    10_000,
  );
  assert(info.inViewport, `${label} outside viewport: ${JSON.stringify(info.rect)}`);
  assert(info.ok, `${label} occluded at center by ${info.hitDesc}`);
  return info.rect;
}

async function assertPopoverInViewportAndUnoccluded(cdp, selector, label) {
  const info = await waitFor(
    () =>
      cdp.js(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return null;
        const style = getComputedStyle(el);
        if (style.opacity === "0" || style.visibility === "hidden" || style.display === "none") return null;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return null;
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        const hit = document.elementFromPoint(cx, cy);
        const firstItem = el.querySelector('[role="menuitem"], [role="option"], button');
        const ir = firstItem?.getBoundingClientRect();
        const itemHit = ir && ir.width > 0 && ir.height > 0 ? document.elementFromPoint(ir.left + ir.width / 2, ir.top + ir.height / 2) : hit;
        return {
          rect: { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height },
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
          inViewport: r.left >= 0 && r.right <= window.innerWidth && r.top >= 0 && r.bottom <= window.innerHeight,
          centerOk: Boolean(hit && (hit === el || el.contains(hit))),
          itemOk: Boolean(itemHit && (itemHit === el || el.contains(itemHit))),
          hitDesc: hit ? hit.tagName : "null",
          itemHitDesc: itemHit ? itemHit.tagName : "null",
        };
      })()`),
    `${label} popover visible`,
    8_000,
  );
  assert(
    info.inViewport,
    `${label} clipped outside viewport (${info.innerWidth}x${info.innerHeight}): ${JSON.stringify(info.rect)}`,
  );
  assert(info.centerOk && info.itemOk, `${label} occluded (center=${info.hitDesc}, item=${info.itemHitDesc})`);
  return info.rect;
}

async function clickButtonByText(cdp, selector, textMatch) {
  const rect = await assertElementUnoccluded(
    cdp,
    `() => {
      const els = [...document.querySelectorAll(${JSON.stringify(selector)})];
      return els.find(e => e.offsetParent !== null && !e.disabled && (e.textContent || "").includes(${JSON.stringify(textMatch)})) || null;
    }`,
    `Visible button "${textMatch}" matching ${selector}`,
  );
  await cdp.frame(2);
  const freshRect = await assertElementUnoccluded(
    cdp,
    `() => {
      const els = [...document.querySelectorAll(${JSON.stringify(selector)})];
      return els.find(e => e.offsetParent !== null && !e.disabled && (e.textContent || "").includes(${JSON.stringify(textMatch)})) || null;
    }`,
    `Fresh button "${textMatch}" matching ${selector}`,
  );
  await cdp.clickRect(freshRect || rect);
  await cdp.frame(2);
}

export async function runGate2({ cdp, getKernel, front }) {
  const kernel = getKernel();
  const startedAt = Date.now();
  const details = {
    filterPillsVisited: [],
    actionsTested: [],
    ssotMatches: true,
    usageStatus200: false,
    ledgerStatus200: false,
    daPartialVerified: false,
    roCodex82Verified: false,
    agyNoPiIcon: false,
    quotaStripMinimalAndHover: false,
  };

  await cdp.goto(front.baseUrl);
  await cdp.setViewport(1280, 800, 1);

  // 1. Verify /api/usage & /api/usage/ledger return HTTP 200 despite dirty 续费与成本台账.md
  const usageRes = await kernel.apiRaw("/api/usage?range=7d");
  assert.equal(usageRes.status, 200, `Expected /api/usage 200, got ${usageRes.status}`);
  details.usageStatus200 = true;

  const ledgerRes = await kernel.apiRaw("/api/usage/ledger?range=7d");
  assert.equal(ledgerRes.status, 200, `Expected /api/usage/ledger 200, got ${ledgerRes.status}`);
  details.ledgerStatus200 = true;

  const renewalsRes = await kernel.apiRaw("/api/renewals");
  assert.equal(renewalsRes.status, 200, `Expected /api/renewals 200, got ${renewalsRes.status}`);
  assert((renewalsRes.body?.parseAnomalies?.length ?? 0) >= 1, "Expected >=1 parseAnomalies from dirty ledger row");

  // 2. Verify minimal 7d quota strip/rings without redundant period text + hover tooltip
  const agyPillRect = await waitFor(
    () =>
      cdp.js(`(() => {
        const el =
          document.querySelector('[data-testid="sidebar-quota-pill"][data-source="agy"]') ||
          document.querySelector('[data-testid="floating-quota-ring"][data-source="agy"]');
        if (!el) return null;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return null;
        return {
          x: r.left,
          y: r.top,
          w: r.width,
          h: r.height,
          text: (el.textContent || "") + " " + (el.getAttribute("aria-label") || ""),
        };
      })()`),
    "sidebar/floating quota ring[data-source=agy]",
    15_000,
  );
  assert(!/月度|7天|30d/.test(agyPillRect.text), `Quota strip/ring should not contain redundant period text: "${agyPillRect.text}"`);
  await cdp.hoverRect(agyPillRect);
  const tooltipInfo = await waitFor(
    () =>
      cdp.js(`(() => {
        const tip = document.querySelector('[data-testid="quota-hover-tooltip"]');
        if (!tip) return null;
        return { text: tip.textContent || "" };
      })()`),
    "quota-hover-tooltip",
    5_000,
  );
  assert(tooltipInfo.text.includes("Gemini") && tooltipInfo.text.includes("Claude"), `Tooltip missing pool breakdown: ${tooltipInfo.text}`);
  await cdp.pressKey("Escape");
  await cdp.frame(2);
  details.quotaStripMinimalAndHover = true;

  // 3. Navigate to Usage view -> check new v0.3.7 2-tab top bar (总览 | 全部模型), 9-vendor ribbon, 4 Hero KPIs, 70/30 chart + quick board, and global rules button
  await clickButtonByText(cdp, "[data-rail-nav-id='usage']", "用量");
  await waitFor(() => cdp.js(`!![...document.querySelectorAll('[data-testid="usage-view"] [data-testid="page-sub-bar"] button')].find(b => (b.textContent || '').trim() === '总览')`), "总览 tab", 15_000);
  await clickButtonByText(cdp, '[data-testid="usage-view"] [data-testid="page-sub-bar"] button', "总览");
  await waitFor(() => cdp.js(`!!document.querySelector('[data-testid="usage-slim-quota-top"]')`), "usage-slim-quota-top", 15_000);
  await waitFor(() => cdp.js(`!!document.querySelector('[data-testid="usage-slim-chart"]')`), "usage slim summary render", 10_000);
  await waitFor(() => cdp.js(`!!document.querySelector('[data-testid="usage-hero-kpis"]')`), "usage-hero-kpis", 10_000);
  await waitFor(() => cdp.js(`!!document.querySelector('[data-testid="unified-account-quick-board"]')`), "unified-account-quick-board", 10_000);

  const tab1Check = await cdp.js(`(() => {
    const codex = document.querySelector('[data-testid="usage-slim-quota-item"][data-source="codex"]');
    const agy = document.querySelector('[data-testid="usage-slim-quota-item"][data-source="agy"]');
    const agyIcons = [...document.querySelectorAll('[data-source="agy"] svg[data-brand-icon]')].map(e => e.getAttribute('data-brand-icon'));
    const mainBtns = [...document.querySelectorAll('[data-testid="usage-view"] [data-testid="page-sub-bar"] button')].map(b => (b.textContent || '').trim());
    const hasOverviewTab = mainBtns.includes('总览');
    const hasAllModelsTab = mainBtns.includes('全部模型');
    const hasLegacyTabs = mainBtns.some(t => ['算力与账号', '全部号池', '分流', '模型开关', '账号与分流'].includes(t));
    const hasGlobalRulesBtn = !!document.querySelector('[data-testid="usage-global-rules-btn"]');
    const kpiCount = document.querySelectorAll('[data-testid="usage-hero-kpis"] > div').length;
    const ribbonVendors = [
      ...[...document.querySelectorAll('[data-testid="usage-slim-quota-item"]')].map(e => e.getAttribute('data-source')),
      ...(document.querySelector('[data-testid="ribbon-chip-opencode"]') ? ['opencode'] : []),
      ...(document.querySelector('[data-testid="ribbon-chip-apikey"]') ? ['apikey'] : []),
    ];
    const hasReadFailed = document.body.textContent.includes("读取失败");
    return {
      codexText: codex?.textContent || "",
      agyPresent: !!agy,
      agyIcons,
      hasOverviewTab,
      hasAllModelsTab,
      hasLegacyTabs,
      hasGlobalRulesBtn,
      kpiCount,
      ribbonVendors,
      hasReadFailed,
    };
  })()`);
  assert.equal(tab1Check.hasOverviewTab, true, "Missing 总览 tab");
  assert.equal(tab1Check.hasAllModelsTab, true, "Missing 全部模型 tab");
  assert.equal(tab1Check.hasLegacyTabs, false, "Legacy v0.3.6 tabs should be removed in v0.3.7");
  assert.equal(tab1Check.hasGlobalRulesBtn, true, "Missing 跨渠道全局规则 button");
  assert.equal(tab1Check.kpiCount, 4, `Expected 4 Hero KPIs, got ${tab1Check.kpiCount}`);
  assert(tab1Check.ribbonVendors.length >= 9, `Expected 9-vendor ribbon, got ${JSON.stringify(tab1Check.ribbonVendors)}`);
  assert.equal(tab1Check.hasReadFailed, false, "UsageView must not display 读取失败");
  const quota = await kernel.api("/api/gateway/quotas");
  const codexSource = quota.sources.find((s) => s.id === "codex");
  assert(codexSource, "Expected codex source in /api/gateway/quotas");
  assert.equal(
    codexSource.aggregationMode,
    "tier-weighted",
    `Expected codex aggregationMode=tier-weighted, got ${codexSource.aggregationMode}`,
  );
  const plusTier = codexSource.tierBreakdown?.find((t) => t.planLabel === "Plus" && t.weight === 1 && t.remainingPct === 75);
  const freeTier = codexSource.tierBreakdown?.find((t) => t.planLabel === "Free" && t.weight === 0.1 && t.remainingPct === 82);
  assert(
    plusTier && freeTier,
    `Expected codex tierBreakdown to include Plus(w=1, 75%) and Free(w=0.1, 82%), got ${JSON.stringify(codexSource.tierBreakdown)}`,
  );
  const expectedPct = (plusTier.remainingPct * plusTier.weight + freeTier.remainingPct * freeTier.weight) / (plusTier.weight + freeTier.weight);
  assert(
    typeof codexSource.primaryRemainingPct === "number" && Math.abs(codexSource.primaryRemainingPct - expectedPct) < 0.05,
    `Expected codex primaryRemainingPct≈${expectedPct.toFixed(3)}, got ${codexSource.primaryRemainingPct}`,
  );
  const expectedCodexDisplay = `${Math.round(expectedPct)}%`;
  assert(
    tab1Check.codexText.includes(expectedCodexDisplay),
    `Expected Codex pool quota (${expectedCodexDisplay}) in ribbon, got: ${tab1Check.codexText}`,
  );
  assert(tab1Check.agyPresent, "AGY missing in vendor ribbon");
  assert(!tab1Check.agyIcons.includes("gateway"), `AGY rendered gateway(pi) icon: ${JSON.stringify(tab1Check.agyIcons)}`);
  details.agyNoPiIcon = true;

  // 4. Directly on 总览 below 70/30 stage: verify 0 duplicate board/MCP + all 7 vendor pools + 13+ unified cards
  await waitFor(
    () =>
      cdp.js(`(() => {
        const cards = [...document.querySelectorAll('[data-testid="gateway-account-card"]')];
        return cards.length >= 13 && cards.some(c => (c.textContent || '').includes('ro***@example.test'));
      })()`),
    "13+ unified account cards with aliases",
    15_000,
  );

  const accountNames = await cdp.js(`[...document.querySelectorAll('[data-testid="gateway-account-card"]')].map(card => {
    const name = card.querySelector("span.truncate[title]");
    const toggle = card.querySelector('[data-testid="account-pool-toggle"]');
    return {
      shown: name?.getBoundingClientRect().width ?? 0,
      full: name?.scrollWidth ?? 0,
      overflow: card.scrollWidth - card.clientWidth,
      toggleOutside: !!toggle && toggle.getBoundingClientRect().right > card.getBoundingClientRect().right,
    };
  })`);
  details.accountNames = accountNames.length;
  assert(accountNames.length >= 13, "Account cards must remain mounted");
  for (const [i, item] of accountNames.entries()) {
    assert(item.shown > 0 && item.shown + 1 >= Math.min(64, item.full)
      && item.overflow <= 1 && !item.toggleOutside, `Account card ${i + 1} hides the name or controls: ${JSON.stringify(item)}`);
  }

  const tab2Structure = await cdp.js(`(() => {
    const roCard = [...document.querySelectorAll('[data-testid="gateway-account-card"]')].find(c => (c.textContent || '').includes('ro***@example.test'));
    return {
      hasQuotaBoard: !!document.querySelector('[data-testid="quota-summary-board"]'),
      hasMcpDup: !!document.querySelector('[data-testid="mcp-connections"]'),
      pools: [...document.querySelectorAll('[data-testid="account-group"]')].map(g => g.getAttribute('data-source')),
      roText: roCard?.querySelector('[data-testid="quota-meter"]')?.textContent || '',
      remainingBar: roCard?.querySelector('[data-testid="quota-meter"] .bg-ok')?.style.width,
    };
  })()`);
  const ro = codexSource.accounts?.find(a => a.id === "ro-shadow@example.test");
  const remaining = ro?.windows?.[0]?.remainingPct;
  assert.equal(remaining, 82, "Expected Codex ro*** to retain 82% of its 30 day window");
  assert(tab2Structure.roText.includes(`剩 ${remaining}%`), `Unexpected Codex ro*** remaining percentage: ${tab2Structure.roText}`);
  assert.equal(tab2Structure.remainingBar, `${remaining}%`, "Remaining quota must match the length of the green bar");
  details.roCodexRemaining = remaining;
  details.roCodex82Verified = true;
  assert.equal(tab2Structure.hasQuotaBoard, false, "Tab 2 must not render duplicate quota-summary-board");
  assert.equal(tab2Structure.hasMcpDup, false, "Tab 2 must not render duplicate mcp-connections");
  for (const src of ["agy", "codex", "devin", "cursor", "factory", "warp", "claude"]) {
    assert(tab2Structure.pools.includes(src), `Pool "${src}" missing from unified Tab 2: ${JSON.stringify(tab2Structure.pools)}`);
    details.filterPillsVisited.push(src);
  }

  // Verify da*** displays amber partial (bg-warn / 部分可用 · Gemini 49%) and never dead exhausted state
  const daCardInfo = await cdp.js(`(() => {
    const cards = [...document.querySelectorAll('[data-testid="gateway-account-card"]')];
    const da = cards.find(c => (c.textContent || "").includes("da***@example.test"));
    if (!da) return null;
    return {
      effectiveState: da.getAttribute("data-effective-state"),
      text: da.textContent || "",
      hasWarnBar: !!da.querySelector(".bg-warn"),
    };
  })()`);
  assert(daCardInfo, "da*** card not found");
  assert.equal(daCardInfo.effectiveState, "partial", `Expected da*** effectiveState=partial, got ${daCardInfo.effectiveState}`);
  assert(
    daCardInfo.hasWarnBar && daCardInfo.text.includes("部分可用") && daCardInfo.text.includes("49%") && !daCardInfo.text.includes("额度用尽"),
    `da*** should render amber partial state with Gemini 49%, got: ${JSON.stringify(daCardInfo)}`,
  );
  details.daPartialVerified = true;

  // Verify al*** displays 档位待同步 rather than unknown
  const alCardText = await cdp.js(`(() => {
    const cards = [...document.querySelectorAll('[data-testid="gateway-account-card"]')];
    return cards.find(c => (c.textContent || "").includes("al***@example.test"))?.textContent || "";
  })()`);
  assert(alCardText.includes("档位待同步"), `New account al*** should show 档位待同步, got: ${alCardText}`);
  assert(!/\bunknown\b/i.test(alCardText), `New account al*** leaked raw "unknown": ${alCardText}`);

  // Verify AGY cards never use GatewayIcon (pi)
  const agyGroupIcons = await cdp.js(`(() => {
    const sec = document.querySelector('[data-testid="account-group"][data-source="agy"]');
    if (!sec) return [];
    return [...sec.querySelectorAll('svg[data-brand-icon]')].map(s => s.getAttribute('data-brand-icon'));
  })()`);
  assert(agyGroupIcons.length > 0 && !agyGroupIcons.includes("gateway"), `AGY group rendered invalid icon: ${JSON.stringify(agyGroupIcons)}`);

  // 5. Exercise interactive matrix actions & cross-check /api/gateway/accounts SSOT
  // 5a. Lock & unlock va***
  const lockBtnRect = await cdp.js(`(() => {
    const card = [...document.querySelectorAll('[data-testid="gateway-account-card"]')].find(c => (c.textContent || "").includes("va***@example.test"));
    const btn = card?.querySelector('[data-testid="account-lock-btn"]');
    if (!btn) return null;
    btn.scrollIntoView({ block: "center" });
    const r = btn.getBoundingClientRect();
    return { x: r.left, y: r.top, w: r.width, h: r.height };
  })()`);
  assert(lockBtnRect, "va*** lock button missing");
  await cdp.clickRect(lockBtnRect);
  await waitFor(async () => {
    const accs = await kernel.api("/api/gateway/accounts");
    return accs.accounts.find((a) => a.email === "va-shadow@example.test")?.locked === true;
  }, "va*** lock persisted in SSOT");
  details.actionsTested.push("lock");

  // Unlock va*** (wait for UI aria-pressed==="true" & re-query rect because locking sorts va*** to top of its group)
  const unlockBtnRect = await waitFor(
    () =>
      cdp.js(`(() => {
        const card = [...document.querySelectorAll('[data-testid="gateway-account-card"]')].find(c => (c.textContent || "").includes("va***@example.test"));
        const btn = card?.querySelector('[data-testid="account-lock-btn"]');
        if (!btn || btn.disabled || btn.getAttribute("aria-pressed") !== "true") return null;
        btn.scrollIntoView({ block: "center" });
        const r = btn.getBoundingClientRect();
        return { x: r.left, y: r.top, w: r.width, h: r.height };
      })()`),
    "va*** unlock button (aria-pressed=true)",
  );
  await cdp.frame(2);
  await cdp.clickRect(unlockBtnRect);
  await waitFor(async () => {
    const accs = await kernel.api("/api/gateway/accounts");
    return accs.accounts.find((a) => a.email === "va-shadow@example.test")?.locked === false;
  }, "va*** unlock persisted in SSOT");
  await waitFor(
    () =>
      cdp.js(`(() => {
        const card = [...document.querySelectorAll('[data-testid="gateway-account-card"]')].find(c => (c.textContent || "").includes("va***@example.test"));
        const btn = card?.querySelector('[data-testid="account-lock-btn"]');
        return Boolean(btn && !btn.disabled && btn.getAttribute("aria-pressed") === "false");
      })()`),
    "va*** unlock settled in UI",
  );
  await cdp.frame(2);
  details.actionsTested.push("unlock");

  // 5b. Set preferred on va*** then restore jo***
  // Locking va*** in 5a promotes it to order[0] (already preferred/first); if so, promote jo*** first so va***'s button is active.
  const vaAlreadyPreferred = await kernel.api("/api/gateway/accounts").then(
    (accs) => accs.accounts.find((a) => a.email === "va-shadow@example.test")?.preferred === true,
  );
  if (vaAlreadyPreferred) {
    const preJoRect = await assertElementUnoccluded(
      cdp,
      `() => {
        const card = [...document.querySelectorAll('[data-testid="gateway-account-card"]')].find(c => (c.textContent || "").includes("jo***@example.test"));
        return [...(card?.querySelectorAll('button') || [])].find(b => (b.title || "").includes("首选") && !b.disabled) || null;
      }`,
      "jo*** pre-restore preferred button",
    );
    await cdp.clickRect(preJoRect);
    await waitFor(async () => {
      const accs = await kernel.api("/api/gateway/accounts");
      return accs.accounts.find((a) => a.email === "jo-shadow@example.test")?.preferred === true;
    }, "jo*** pre-restore preferred in SSOT");
    await cdp.frame(2);
  }
  const prefVaRect = await assertElementUnoccluded(
    cdp,
    `() => {
      const card = [...document.querySelectorAll('[data-testid="gateway-account-card"]')].find(c => (c.textContent || "").includes("va***@example.test"));
      return [...(card?.querySelectorAll('button') || [])].find(b => (b.title || "").includes("首选") && !b.disabled) || null;
    }`,
    "va*** set preferred button",
  );
  await cdp.clickRect(prefVaRect);
  await waitFor(async () => {
    const accs = await kernel.api("/api/gateway/accounts");
    return accs.accounts.find((a) => a.email === "va-shadow@example.test")?.preferred === true;
  }, "va*** preferred persisted in SSOT");
  await cdp.frame(2);
  details.actionsTested.push("setPreferred");

  const prefJoRect = await assertElementUnoccluded(
    cdp,
    `() => {
      const card = [...document.querySelectorAll('[data-testid="gateway-account-card"]')].find(c => (c.textContent || "").includes("jo***@example.test"));
      return [...(card?.querySelectorAll('button') || [])].find(b => (b.title || "").includes("首选") && !b.disabled) || null;
    }`,
    "jo*** set preferred button",
  );
  await cdp.clickRect(prefJoRect);
  await waitFor(async () => {
    const accs = await kernel.api("/api/gateway/accounts");
    return accs.accounts.find((a) => a.email === "jo-shadow@example.test")?.preferred === true;
  }, "jo*** preferred restored");

  // 5c. Zero-modal pool toggle off & on for cu***
  const poolOffRect = await cdp.js(`(() => {
    const card = [...document.querySelectorAll('[data-testid="gateway-account-card"]')].find(c => (c.textContent || "").includes("cu***@example.test"));
    const btn = card?.querySelector('[data-testid="account-pool-toggle"]');
    if (!btn) return null;
    btn.scrollIntoView({ block: "center" });
    const r = btn.getBoundingClientRect();
    return { x: r.left, y: r.top, w: r.width, h: r.height };
  })()`);
  assert(poolOffRect, "cu*** pool off button missing");
  await cdp.clickRect(poolOffRect);
  await waitFor(async () => {
    const accs = await kernel.api("/api/gateway/accounts");
    return accs.accounts.find((a) => a.email === "cu-shadow@example.test")?.poolRemoved === true;
  }, "cu*** poolRemoved=true in SSOT (zero-modal)");
  assert.equal(await cdp.js(`!!document.querySelector('[role="dialog"]')`), false, "Disabling account must not open confirmation modal");

  // Expand 已停用账号, verify disabled account「更多」portal menu is unoccluded & inside viewport, then one-click 重新启用 cu*** (zero-modal)
  await clickButtonByText(cdp, '[data-testid="toggle-disabled-accounts"]', "已停用账号");
  const disabledMoreRect = await assertElementUnoccluded(
    cdp,
    `() => {
      const card = [...document.querySelectorAll('[data-testid="gateway-account-card"]')].find(c => (c.textContent || "").includes("cu***@example.test"));
      return card?.querySelector('[data-testid="account-more-menu"]') || null;
    }`,
    "disabled cu*** more menu button",
  );
  await cdp.clickRect(disabledMoreRect);
  await assertPopoverInViewportAndUnoccluded(cdp, '[data-testid="account-more-popover"]', "disabled account more menu");
  await cdp.pressKey("Escape");
  await waitFor(() => cdp.js(`!document.querySelector('[data-testid="account-more-popover"]')`), "disabled more menu closed on Escape");
  details.actionsTested.push("disabledAccountMoreMenu");

  const poolOnRect = await assertElementUnoccluded(
    cdp,
    `() => {
      const card = [...document.querySelectorAll('[data-testid="gateway-account-card"]')].find(c => (c.textContent || "").includes("cu***@example.test"));
      const btn = card?.querySelector('[data-testid="account-pool-toggle"]');
      return btn && !btn.disabled && btn.getAttribute("aria-label") === "重新启用" && btn.getAttribute("aria-checked") === "false" ? btn : null;
    }`,
    "cu*** 重新启用 button",
  );
  await cdp.clickRect(poolOnRect);
  await waitFor(async () => {
    const accs = await kernel.api("/api/gateway/accounts");
    return accs.accounts.find((a) => a.email === "cu-shadow@example.test")?.poolRemoved === false;
  }, "cu*** poolRemoved=false restored in SSOT (zero-modal)");
  assert.equal(await cdp.js(`!!document.querySelector('[role="dialog"]')`), false, "Re-enabling account must not open confirmation modal");
  details.actionsTested.push("poolToggle");

  // Wait for UI to finish moving cu*** out of 已停用账号 back into its active group before clicking 更多
  await waitFor(
    () =>
      cdp.js(`(() => {
        const card = [...document.querySelectorAll('[data-testid="gateway-account-card"]')].find(c => (c.textContent || "").includes("cu***@example.test"));
        const btn = card?.querySelector('[data-testid="account-pool-toggle"]');
        return Boolean(btn && btn.getAttribute("aria-label") === "停用" && btn.getAttribute("aria-checked") === "true");
      })()`),
    "cu*** restored into active account group in UI",
    8_000,
  );
  await cdp.frame(2);

  // 5d. Alias edit on cu*** via portal 更多 menu (NO scrollIntoView center cheating)
  const moreMenuRect = await assertElementUnoccluded(
    cdp,
    `() => {
      const card = [...document.querySelectorAll('[data-testid="gateway-account-card"]')].find(c => (c.textContent || "").includes("cu***@example.test"));
      return card?.querySelector('[data-testid="account-more-menu"]') || null;
    }`,
    "cu*** more menu button",
  );
  await cdp.clickRect(moreMenuRect);
  await assertPopoverInViewportAndUnoccluded(cdp, '[data-testid="account-more-popover"]', "cu*** more menu");
  await clickButtonByText(cdp, '[data-testid="account-more-popover"] [role="menuitem"]', "改别名");
  await waitFor(() => cdp.js(`!!document.querySelector('[role="dialog"] input')`), "alias modal input");
  await cdp.js(`(() => {
    const inp = document.querySelector('[role="dialog"] input');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(inp, 'cu-edited***@example.test');
    inp.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await clickButtonByText(cdp, '[role="dialog"] button', "保存");
  await waitFor(async () => {
    const accs = await kernel.api("/api/gateway/accounts");
    return accs.accounts.find((a) => a.email === "cu-shadow@example.test")?.alias === "cu-edited***@example.test";
  }, "cu*** alias edited in SSOT");
  await waitFor(() => cdp.js(`!document.querySelector('[role="dialog"]')`), "alias modal closed");
  await cdp.frame(2);
  details.actionsTested.push("aliasEdit");

  // Bottom-most account row 更多 menu boundary check (natural scrollIntoView nearest -> must stay 100% in viewport)
  const bottomMoreRect = await assertElementUnoccluded(
    cdp,
    `() => {
      const cards = [...document.querySelectorAll('[data-testid="gateway-account-card"]')].filter(c => c.querySelector('[data-testid="account-more-menu"]'));
      const last = cards.at(-1);
      return last?.querySelector('[data-testid="account-more-menu"]') || null;
    }`,
    "bottom-most account more menu button",
  );
  await cdp.clickRect(bottomMoreRect);
  await assertPopoverInViewportAndUnoccluded(cdp, '[data-testid="account-more-popover"]', "bottom-most account more menu");
  await cdp.pressKey("Escape");
  await waitFor(() => cdp.js(`!document.querySelector('[data-testid="account-more-popover"]')`), "bottom more menu closed on Escape");
  details.actionsTested.push("bottomRowMoreMenuBoundary");

  // 5e. Single quota refresh + All quota refresh
  await clickButtonByText(cdp, '[data-testid="account-manager"] button', "刷新额度");
  await waitFor(
    () => cdp.js(`(() => {
      const b = [...document.querySelectorAll('[data-testid="account-manager"] button')].find(x => (x.textContent||'').includes('刷新额度'));
      return b && !b.disabled;
    })()`),
    "refreshAll finished",
    15_000,
  );
  details.actionsTested.push("refreshAll");

  // Single refresh via portal more menu on de***
  const deMoreRect = await assertElementUnoccluded(
    cdp,
    `() => {
      const card = [...document.querySelectorAll('[data-testid="gateway-account-card"]')].find(c => (c.textContent || "").includes("de***@example.test"));
      return card?.querySelector('[data-testid="account-more-menu"]') || null;
    }`,
    "de*** more menu button",
  );
  await cdp.clickRect(deMoreRect);
  await assertPopoverInViewportAndUnoccluded(cdp, '[data-testid="account-more-popover"]', "de*** more menu");
  await clickButtonByText(cdp, '[data-testid="account-more-popover"] [role="menuitem"]', "刷新");
  await sleep(300);
  details.actionsTested.push("refreshSingle");

  // 5f. Tombstone delete of storage="magpie" account sh*** via 更多 menu -> single-step 428 GavelModal
  const shMoreRect = await assertElementUnoccluded(
    cdp,
    `() => {
      const card = [...document.querySelectorAll('[data-testid="gateway-account-card"]')].find(c => (c.textContent || "").includes("sh***@example.test"));
      return card?.querySelector('[data-testid="account-more-menu"]') || null;
    }`,
    "sh*** more menu button",
  );
  await cdp.clickRect(shMoreRect);
  await assertPopoverInViewportAndUnoccluded(cdp, '[data-testid="account-more-popover"]', "sh*** more menu");
  await clickButtonByText(cdp, '[data-testid="account-more-popover"] [role="menuitem"]', "删除账号");
  await waitFor(() => cdp.js(`!!document.querySelector('[data-testid="gateway-delete-consequences"]')`), "gavel delete modal");
  await clickButtonByText(cdp, '[role="dialog"] button', "确认");
  await waitFor(async () => {
    const accs = await kernel.api("/api/gateway/accounts");
    return !accs.accounts.some((a) => a.email === "sh-shadow@example.test");
  }, "sh*** deleted from SSOT");
  // v0.3.13: GavelModal now displays the real execution receipt after kernel auto-execution; verify and close it.
  await waitFor(() => cdp.js(`!!document.querySelector('[data-testid="gavel-execution-receipt"]')`), "gavel execution receipt");
  await clickButtonByText(cdp, '[role="dialog"] button', "关闭");
  await waitFor(() => cdp.js(`!document.querySelector('[role="dialog"]')`), "gavel modal closed");
  details.actionsTested.push("tombstoneDeleteMagpie");

  // 5g. Add account modal open & vendor picker check
  await clickButtonByText(cdp, '[data-testid="add-account-btn"]', "添加账号");
  const vendorCount = await waitFor(() => cdp.js(`document.querySelectorAll('[data-testid="login-vendor-card"]').length`), "login-vendor-card");
  assert(vendorCount >= 3, `Expected >=3 vendor cards in add modal, got ${vendorCount}`);
  await clickButtonByText(cdp, '[role="dialog"] button', "取消");
  details.actionsTested.push("addAccountModal");

  // 6. Exercise v0.3.7 pool micro-strategy pills, inline per-card SVG bezier routing, GlobalRoutingDrawer, and 全部模型 tab
  await waitFor(() => cdp.js(`document.querySelectorAll('[data-testid="pool-micro-strategy-agy"] button').length === 3`), "AGY pool micro-strategy pills", 10_000);
  await cdp.js(`document.querySelector('[data-testid="pool-micro-strategy-agy"]')?.scrollIntoView({ block: 'center' })`);
  await waitFor(() => cdp.js(`!document.querySelector('[data-sonner-toast]')`), "transient sonner toast cleared", 8_000).catch(() => {});

  for (const pillValue of ["order", "drain", "rotate"]) {
    const pillRect = await assertElementUnoccluded(
      cdp,
      `() => document.querySelector('[data-testid="pool-strategy-pill-agy-${pillValue}"]')`,
      `AGY micro-strategy pill ${pillValue}`,
    );
    await cdp.clickRect(pillRect);
    await waitFor(
      () => cdp.js(`document.querySelector('[data-testid="pool-strategy-pill-agy-${pillValue}"]')?.getAttribute('aria-pressed') === 'true'`),
      `AGY micro-strategy ${pillValue} active`,
      8_000,
    );
  }
  const routingAfter = await kernel.api("/api/gateway/routing");
  assert.equal(routingAfter.agy.strategy, "rotate", "Expected AGY strategy switched to rotate (均衡消耗)");
  details.actionsTested.push("poolMicroStrategySwitch");

  // Expand per-account inline SVG bezier routing panel via card「分流」button
  const cardRouteRect = await assertElementUnoccluded(
    cdp,
    `() => {
      const card = [...document.querySelectorAll('[data-testid="gateway-account-card"]')].find(c => (c.textContent || "").includes("da***@example.test"));
      return card?.querySelector('[data-testid="account-routing-btn"]') || null;
    }`,
    "da*** inline 分流 button",
  );
  await cdp.clickRect(cardRouteRect);
  await waitFor(
    () => cdp.js(`!!document.querySelector('[data-testid="account-routing-svg"] [data-testid="account-routing-bezier"]')`),
    "inline SVG bezier routing panel",
    8_000,
  );
  const collapseRouteRect = await assertElementUnoccluded(
    cdp,
    `() => {
      const card = [...document.querySelectorAll('[data-testid="gateway-account-card"]')].find(c => (c.textContent || "").includes("da***@example.test"));
      return card?.querySelector('[data-testid="account-routing-btn"]') || null;
    }`,
    "da*** inline 分流 collapse button",
  );
  await cdp.clickRect(collapseRouteRect);
  await waitFor(() => cdp.js(`!document.querySelector('[data-testid="account-routing-svg-panel"]')`), "inline SVG routing collapsed", 5_000);
  details.actionsTested.push("inlineSvgRouting");

  // Open GlobalRoutingDrawer (跨渠道全局规则) and verify live-routing-feed + lenny-routing-card
  const globalRulesRect = await assertElementUnoccluded(
    cdp,
    `() => document.querySelector('[data-testid="usage-global-rules-btn"]')`,
    "跨渠道全局规则 button",
  );
  await cdp.clickRect(globalRulesRect);
  await waitFor(() => cdp.js(`!!document.querySelector('[data-testid="usage-global-rules-drawer"]')`), "usage-global-rules-drawer", 8_000);
  await waitFor(() => cdp.js(`!!document.querySelector('[data-testid="lenny-routing-card"]')`), "lenny-routing-card in drawer", 8_000);
  await waitFor(() => cdp.js(`!!document.querySelector('[data-testid="live-routing-feed"]')`), "live-routing-feed in drawer", 8_000);
  await cdp.pressKey("Escape");
  await waitFor(() => cdp.js(`!document.querySelector('[data-testid="usage-global-rules-drawer"]')`), "global rules drawer closed", 5_000);
  details.actionsTested.push("globalRoutingDrawer");

  // Switch to「全部模型」tab and verify ModelSwitchboardView mounts cleanly, then return to「总览」
  await clickButtonByText(cdp, '[data-testid="usage-view"] [data-testid="page-sub-bar"] button', "全部模型");
  await waitFor(() => cdp.js(`!!document.querySelector('[data-testid="model-switchboard-view"]')`), "model-switchboard-view", 10_000);
  await clickButtonByText(cdp, '[data-testid="usage-view"] [data-testid="page-sub-bar"] button', "总览");
  await waitFor(() => cdp.js(`!!document.querySelector('[data-testid="usage-overview-stage"]')`), "usage-overview-stage restored", 10_000);
  details.actionsTested.push("allModelsTab");

  // 6b. Real-Chromium U-01 / U-02 / U-05 / Agent Upgrade regression check (#18)
  const r2LayoutCheck = await cdp.js(`(() => {
    const shell = document.querySelector('[data-testid="usage-view"]');
    const header = shell?.querySelector('header');
    const body = shell?.querySelector('[data-page-shell-body]');
    const ribbonOverview = document.querySelector('[data-testid="ribbon-chip-overview"]');
    const legacyCustomize = document.querySelector('[data-testid="usage-layout-customize"]');
    const upgradeBtn = document.querySelector('[data-testid="usage-agent-upgrade-trigger"]');
    return {
      headerTop: header ? Math.round(header.getBoundingClientRect().top) : -999,
      shellScrollTop: shell ? shell.scrollTop : -1,
      parentScrollTop: shell?.parentElement ? shell.parentElement.scrollTop : -1,
      bodyScrollHeight: body ? body.scrollHeight : 0,
      ribbonOverviewText: ribbonOverview?.textContent || "",
      hasLegacyCustomize: !!legacyCustomize,
      upgradeBtnText: upgradeBtn?.textContent || "",
    };
  })()`);
  assert(r2LayoutCheck.headerTop >= 0 && r2LayoutCheck.headerTop <= 2, `PageHeader shifted off-top! ${JSON.stringify(r2LayoutCheck)}`);
  assert.equal(r2LayoutCheck.shellScrollTop, 0, `PageShell outer scrolled! ${JSON.stringify(r2LayoutCheck)}`);
  assert.equal(r2LayoutCheck.parentScrollTop, 0, `App main wrapper scrolled! ${JSON.stringify(r2LayoutCheck)}`);
  assert(r2LayoutCheck.ribbonOverviewText.includes("全部号池"), `Expected 全部号池 chip, got ${r2LayoutCheck.ribbonOverviewText}`);
  assert.equal(r2LayoutCheck.hasLegacyCustomize, false, "Legacy usage-layout-customize button must be removed");
  assert(r2LayoutCheck.upgradeBtnText.includes("Agent 升级"), `Expected Agent 升级 trigger, got ${r2LayoutCheck.upgradeBtnText}`);

  // Enter Codex vendor stage -> collapse Codex -> return via TOP「总览」-> header pinned, Codex stays collapsed, no spurious scroll
  await cdp.js(`document.querySelector('[data-testid="usage-view"] [data-page-shell-body]')?.scrollTo(0, 0)`);
  await cdp.frame(2);
  const codexChipRect = await assertElementUnoccluded(
    cdp,
    `() => document.querySelector('[data-testid="usage-slim-quota-item"][data-source="codex"]')`,
    "Codex vendor ribbon chip",
  );
  await cdp.clickRect(codexChipRect);
  await waitFor(() => cdp.js(`!!document.querySelector('[data-testid="usage-vendor-stage-codex"]')`), "codex vendor stage mounted", 8_000);
  const vendorStageCheck = await cdp.js(`(() => {
    const shell = document.querySelector('[data-testid="usage-view"]');
    const header = shell?.querySelector('header');
    const ribbon = document.querySelector('[data-testid="usage-slim-quota-top"]');
    const upgradeBtn = document.querySelector('[data-testid="usage-agent-upgrade-trigger"]');
    return {
      headerTop: header ? Math.round(header.getBoundingClientRect().top) : -999,
      ribbonTop: ribbon ? Math.round(ribbon.getBoundingClientRect().top) : -999,
      upgradeBtnText: upgradeBtn?.textContent || "",
    };
  })()`);
  assert(vendorStageCheck.headerTop >= 0 && vendorStageCheck.headerTop <= 2, `Vendor stage shifted PageHeader: ${JSON.stringify(vendorStageCheck)}`);
  assert(vendorStageCheck.ribbonTop >= 40, `Vendor ribbon scrolled out of view: ${JSON.stringify(vendorStageCheck)}`);
  assert(vendorStageCheck.upgradeBtnText.includes("Codex 升级"), `Expected Codex 升级 label, got ${vendorStageCheck.upgradeBtnText}`);

  const collapseCodexRect = await assertElementUnoccluded(
    cdp,
    `() => document.querySelector('[data-testid="toggle-accounts-codex"]')`,
    "Codex pool collapse button",
  );
  await cdp.clickRect(collapseCodexRect);
  await waitFor(() => cdp.js(`document.querySelector('[data-testid="toggle-accounts-codex"]')?.getAttribute('aria-expanded') === 'false'`), "codex pool collapsed", 5_000);

  await clickButtonByText(cdp, '[data-testid="usage-view"] [data-testid="page-sub-bar"] button', "总览");
  await waitFor(() => cdp.js(`!!document.querySelector('[data-testid="usage-slim-main"]')`), "top 总览 returned to overview", 8_000);
  await sleep(120);
  const afterReturnCheck = await cdp.js(`(() => {
    const shell = document.querySelector('[data-testid="usage-view"]');
    const header = shell?.querySelector('header');
    const body = shell?.querySelector('[data-page-shell-body]');
    const codexToggle = document.querySelector('[data-testid="toggle-accounts-codex"]');
    return {
      headerTop: header ? Math.round(header.getBoundingClientRect().top) : -999,
      shellScrollTop: shell ? shell.scrollTop : -1,
      parentScrollTop: shell?.parentElement ? shell.parentElement.scrollTop : -1,
      bodyScrollTop: body ? Math.round(body.scrollTop) : -1,
      codexExpanded: codexToggle?.getAttribute('aria-expanded'),
    };
  })()`);
  assert(afterReturnCheck.headerTop >= 0 && afterReturnCheck.headerTop <= 2, `Header shifted after return: ${JSON.stringify(afterReturnCheck)}`);
  assert.equal(afterReturnCheck.shellScrollTop, 0, `PageShell scrolled after return: ${JSON.stringify(afterReturnCheck)}`);
  assert.equal(afterReturnCheck.parentScrollTop, 0, `Parent scrolled after return: ${JSON.stringify(afterReturnCheck)}`);
  assert(afterReturnCheck.bodyScrollTop <= 40, `Overview jumped down after return from Codex: ${JSON.stringify(afterReturnCheck)}`);
  assert.equal(afterReturnCheck.codexExpanded, "false", `Collapsed Codex pool was forcibly expanded: ${JSON.stringify(afterReturnCheck)}`);

  // Restore Codex expanded state & open/close Agent Upgrade modal
  const expandCodexRect = await assertElementUnoccluded(
    cdp,
    `() => document.querySelector('[data-testid="toggle-accounts-codex"]')`,
    "Codex pool re-expand button",
  );
  await cdp.clickRect(expandCodexRect);
  await cdp.js(`document.querySelector('[data-testid="usage-view"] [data-page-shell-body]')?.scrollTo(0, 0)`);
  await cdp.frame(2);
  const upgradeTriggerRect = await assertElementUnoccluded(
    cdp,
    `() => document.querySelector('[data-testid="usage-agent-upgrade-trigger"]')`,
    "Agent 升级 button",
  );
  await cdp.clickRect(upgradeTriggerRect);
  await waitFor(() => cdp.js(`!!document.querySelector('[data-testid="agent-upgrade-modal-body"]')`), "agent upgrade modal opened", 8_000);
  await cdp.pressKey("Escape");
  await waitFor(() => cdp.js(`!document.querySelector('[data-testid="agent-upgrade-modal-body"]')`), "agent upgrade modal closed", 5_000);
  details.actionsTested.push("r2ScrollHeaderPinAndAgentUpgradeModal");

  // 7. Assert zero swallowed generic 409 toast, zero pageerror, zero unhandledrejection
  const errors = await cdp.js(`({
    pageErrors: window.__smoke.pageErrors,
    unhandledRejections: window.__smoke.unhandledRejections,
    bodyText: document.body.textContent || "",
  })`);
  assert.equal(errors.pageErrors.length, 0, `Page errors detected: ${JSON.stringify(errors.pageErrors)}`);
  assert.equal(errors.unhandledRejections.length, 0, `Unhandled rejections: ${JSON.stringify(errors.unhandledRejections)}`);
  assert.equal(cdp.runtimeExceptions.length, 0, `Runtime exceptions: ${JSON.stringify(cdp.runtimeExceptions)}`);
  assert(!errors.bodyText.includes("内容刚刚被别处改过"), "Detected swallowed generic 409 toast!");

  return {
    gate: "Gate 2: Filter Matrix & UI/SSOT Consistency",
    status: "PASS",
    durationMs: Date.now() - startedAt,
    details,
  };
}
