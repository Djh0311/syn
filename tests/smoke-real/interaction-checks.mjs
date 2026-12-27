import assert from "node:assert/strict";
import { sleep, waitFor } from "./harness.mjs";

async function findUnoccludedRect(cdp, findElJs, label) {
  const info = await waitFor(
    () =>
      cdp.js(`(() => {
        const el = (${findElJs})();
        if (!el || el.disabled) return null;
        const st = getComputedStyle(el);
        if (st.display === "none" || st.visibility === "hidden" || (st.position !== "fixed" && el.offsetParent === null)) return null;
        let r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return null;
        if (r.top < 0 || r.bottom > window.innerHeight || r.left < 0 || r.right > window.innerWidth) {
          el.scrollIntoView({ block: "nearest", inline: "nearest" });
          r = el.getBoundingClientRect();
        }
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        const hit = document.elementFromPoint(cx, cy);
        const ok = Boolean(hit && (hit === el || el.contains(hit)));
        return {
          rect: { x: r.left, y: r.top, w: r.width, h: r.height },
          inViewport: r.left >= 0 && r.right <= window.innerWidth && r.top >= 0 && r.bottom <= window.innerHeight,
          ok,
          hitDesc: hit ? (hit.tagName + (hit.getAttribute("data-testid") ? "[data-testid=" + hit.getAttribute("data-testid") + "]" : "")) : "null",
        };
      })()`),
    label,
    10_000,
  );
  assert(info.inViewport, `${label} outside viewport: ${JSON.stringify(info.rect)}`);
  assert(info.ok, `${label} occluded at center by ${info.hitDesc}`);
  return info.rect;
}

async function assertPopoverViewportAndSidebar(cdp, selector, label, { allowSidebarOverlap = false } = {}) {
  const info = await waitFor(
    () =>
      cdp.js(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return null;
        const st = getComputedStyle(el);
        if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0") return null;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return null;
        const sidebar = document.getElementById("workbench-sidebar");
        const sr = sidebar ? sidebar.getBoundingClientRect() : null;
        const sidebarVisible = Boolean(sr && sr.width > 10 && getComputedStyle(sidebar).display !== "none");
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        const hit = document.elementFromPoint(cx, cy);
        return {
          rect: { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height },
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
          inViewport: r.left >= 0 && r.right <= window.innerWidth && r.top >= 0 && r.bottom <= window.innerHeight,
          sidebarRight: sidebarVisible ? sr.right : 0,
          overlapsSidebar: sidebarVisible ? r.left < sr.right - 2 : false,
          centerOk: Boolean(hit && (hit === el || el.contains(hit))),
          hitDesc: hit ? (hit.tagName + (hit.getAttribute("data-testid") ? "[data-testid=" + hit.getAttribute("data-testid") + "]" : "")) : "null",
        };
      })()`),
    `${label} popover visible`,
    8_000,
  );
  assert(
    info.inViewport,
    `${label} outside viewport (${info.innerWidth}x${info.innerHeight}): ${JSON.stringify(info.rect)}`,
  );
  if (!allowSidebarOverlap) {
    assert.equal(
      info.overlapsSidebar,
      false,
      `${label} overlapped left sidebar (sidebarRight=${info.sidebarRight}, rect=${JSON.stringify(info.rect)})`,
    );
  }
  assert(info.centerOk, `${label} occluded at center by ${info.hitDesc}`);
  return info.rect;
}

async function closePopoverWithEscape(cdp, selector, label) {
  await cdp.pressKey("Escape");
  await waitFor(() => cdp.js(`!document.querySelector(${JSON.stringify(selector)})`), `${label} closed on Escape`, 5_000);
  await cdp.frame(2);
}

async function verifyMatrixProfile(cdp, front, { width, height, scale, label }) {
  await cdp.goto(front.baseUrl);
  await cdp.setViewport(width, height, scale);
  await waitFor(() => cdp.js(`document.querySelectorAll('button[data-thread-id]').length > 0`), `${label}: sidebar threads mounted`, 15_000);
  await cdp.frame(3);

  // 1. Bots -> Chat rail switch must immediately return to Chat view
  const botsRailRect = await findUnoccludedRect(
    cdp,
    `() => document.querySelector('[data-rail-nav-id="bots"]')`,
    `${label}: bots rail nav`,
  );
  await cdp.clickRect(botsRailRect);
  await waitFor(
    () =>
      cdp.js(`(() => {
        const nav = document.querySelector('[data-rail-nav-id="bots"]');
        const isActive = nav?.getAttribute('aria-current') === 'page';
        const noChatNewBtn = !document.querySelector('[data-testid="sidebar-action-new-chat"]');
        return isActive && noChatNewBtn;
      })()`),
    `${label}: bots view active`,
    10_000,
  );

  const chatRailRect = await findUnoccludedRect(
    cdp,
    `() => document.querySelector('[data-rail-nav-id="chat"]')`,
    `${label}: chat rail nav`,
  );
  await cdp.clickRect(chatRailRect);
  await waitFor(
    () =>
      cdp.js(`(() => {
        const nav = document.querySelector('[data-rail-nav-id="chat"]');
        const isActive = nav?.getAttribute('aria-current') === 'page';
        const hasChatSidebar = Boolean(document.querySelector('[data-testid="sidebar-action-new-chat"]'));
        const hasChatMain = Boolean(document.querySelector('[data-testid="chat-shell"]') || document.querySelector('[data-testid="draft-chat-view"]'));
        const hasBotDraft = Boolean(document.querySelector('[data-testid="bot-draft-chat-view"]'));
        return isActive && hasChatSidebar && hasChatMain && !hasBotDraft;
      })()`),
    `${label}: bots -> chat switch returned to Chat view`,
    10_000,
  );

  // Select a started user thread so ActiveThreadView mounts and U1/U2 hiding rules can be verified
  const threadRect = await findUnoccludedRect(
    cdp,
    `() => document.querySelector('button[data-thread-id="thread-250-turns"]') || document.querySelector('button[data-thread-id]')`,
    `${label}: started sidebar thread`,
  );
  await cdp.clickRect(threadRect);
  await waitFor(
    () => cdp.js(`Boolean(document.querySelector('[data-testid="chat-shell"]') && document.querySelector('[data-transcript-item-id]'))`),
    `${label}: started chat shell visible`,
    10_000,
  );
  await cdp.frame(3);

  // 2. B2.3 removed all 4 top-right header buttons & LiveProgress; Ctrl+K opens & closes CommandPalette
  const headerRemoved = await cdp.js(`({
    copyBtn: Boolean(document.querySelector('[data-testid="copy-clean-markdown-btn"]')),
    archiveBtn: Boolean(document.querySelector('button[title*="归档：移到"]') || document.querySelector('button[title="本轮结束后才能归档"]')),
    searchBtn: Boolean(document.querySelector('[data-testid="global-search-btn"]')),
    historyUndoBtn: Boolean(document.querySelector('[data-testid="global-history-undo-btn"]')),
    liveProgress: Boolean(document.querySelector('[data-testid="live-progress"]')),
  })`);
  assert.deepEqual(
    headerRemoved,
    { copyBtn: false, archiveBtn: false, searchBtn: false, historyUndoBtn: false, liveProgress: false },
    `${label}: expected B2.3 top-right header buttons & LiveProgress to be removed, got ${JSON.stringify(headerRemoved)}`,
  );
  await cdp.pressKey("k", 2);
  await waitFor(() => cdp.js(`Boolean(document.querySelector('[role="dialog"] input'))`), `${label}: Ctrl+K command palette open`, 5_000);
  await closePopoverWithEscape(cdp, '[role="dialog"] input', `${label}: Ctrl+K command palette`);

  // 2b. Verify right floating card 4 primary mode buttons + more-entries toggle + card collapse while on ActiveThreadView (filesAvailable=true)
  // 2026-12-16 #wave2-b 需求变更：旧预期顶排为 files/bot/subagent/browser 且向下箭头(floating-drawer-toggle)开关右侧抽屉 → 本人新定顶排为 files/bot/project/browser，向下箭头(floating-more-entries-toggle)仅展开“更多入口”露出子代理，右侧抽屉由再点当前激活顶排模式钮收起/展开（出处：syn-evolution-2026-12-13.md#wave2-b）
  for (const mode of ["files", "bot", "project", "browser"]) {
    await findUnoccludedRect(cdp, `() => document.querySelector('[data-testid="top-right-mode-${mode}"]')`, `${label}: top-right-mode-${mode}`);
  }
  const moreToggleRect = await findUnoccludedRect(
    cdp,
    `() => document.querySelector('[data-testid="floating-more-entries-toggle"]')`,
    `${label}: floating-more-entries-toggle`,
  );
  const cardCollapseRect = await findUnoccludedRect(
    cdp,
    `() => document.querySelector('[data-testid="floating-card-collapse-btn"]')`,
    `${label}: floating-card-collapse-btn`,
  );
  await cdp.clickRect(cardCollapseRect);
  await waitFor(
    () => cdp.js(`document.querySelector('[data-testid="floating-action-card"]')?.getAttribute('data-floating-state') === 'collapsed'`),
    `${label}: floating card collapsed`,
    5_000,
  );
  const pillRect = await findUnoccludedRect(
    cdp,
    `() => document.querySelector('[data-testid="floating-action-card"][data-floating-state="collapsed"]')`,
    `${label}: collapsed floating card pill`,
  );
  await cdp.clickRect(pillRect);
  await waitFor(
    () => cdp.js(`document.querySelector('[data-testid="floating-action-card"]')?.getAttribute('data-floating-state') === 'expanded'`),
    `${label}: floating card re-expanded`,
    5_000,
  );
  // Clicking down arrow expands "more entries" revealing subagent entry (does NOT open right drawer)
  await cdp.clickRect(moreToggleRect);
  await waitFor(
    () => cdp.js(`(() => {
      const btn = document.querySelector('[data-testid="floating-more-entries-toggle"]');
      const subBtn = document.querySelector('[data-testid="top-right-mode-subagent"]');
      const body = document.querySelector('[data-testid="right-panel-body"]');
      return btn?.getAttribute('aria-expanded') === 'true' && Boolean(subBtn) && Boolean(body && body.hasAttribute('hidden'));
    })()`),
    `${label}: floating-more-entries-toggle expanded more entries with subagent`,
    5_000,
  );
  const moreToggleBackRect = await findUnoccludedRect(
    cdp,
    `() => document.querySelector('[data-testid="floating-more-entries-toggle"]')`,
    `${label}: floating-more-entries-toggle collapse`,
  );
  await cdp.clickRect(moreToggleBackRect);
  await waitFor(
    () => cdp.js(`(() => {
      const btn = document.querySelector('[data-testid="floating-more-entries-toggle"]');
      const subBtn = document.querySelector('[data-testid="top-right-mode-subagent"]');
      return btn?.getAttribute('aria-expanded') === 'false' && !subBtn;
    })()`),
    `${label}: floating-more-entries-toggle collapsed more entries`,
    5_000,
  );
  // Clicking top-row mode button (project) expands right drawer; clicking active button again collapses it
  const projectModeRect = await findUnoccludedRect(
    cdp,
    `() => document.querySelector('[data-testid="top-right-mode-project"]')`,
    `${label}: top-right-mode-project expand`,
  );
  await cdp.clickRect(projectModeRect);
  await waitFor(
    () => cdp.js(`(() => {
      const btn = document.querySelector('[data-testid="top-right-mode-project"]');
      const body = document.querySelector('[data-testid="right-panel-body"]');
      return btn?.getAttribute('aria-pressed') === 'true' && Boolean(body && !body.hasAttribute('hidden'));
    })()`),
    `${label}: top-right-mode-project expanded right drawer`,
    5_000,
  );
  const projectModeCollapseRect = await findUnoccludedRect(
    cdp,
    `() => document.querySelector('[data-testid="top-right-mode-project"]')`,
    `${label}: top-right-mode-project collapse`,
  );
  await cdp.clickRect(projectModeCollapseRect);
  await waitFor(
    () => cdp.js(`(() => {
      const btn = document.querySelector('[data-testid="top-right-mode-project"]');
      const body = document.querySelector('[data-testid="right-panel-body"]');
      return btn?.getAttribute('aria-pressed') === 'false' && Boolean(body && body.hasAttribute('hidden'));
    })()`),
    `${label}: top-right-mode-project collapsed right drawer`,
    5_000,
  );

  // 3a. U1/U2 + 2026-12-16 本人原话变更（对话 3ce38aed）：对话开始后输入框下方整个 auxiliary 区域必须彻底清空（0 残留），且绝不渲染 prepare-first-run-config
  const activeUiState = await cdp.js(`(() => ({
    hasPrepareBtn: Boolean(document.querySelector('[data-testid="prepare-first-run-config"]')),
    hasAuxBar: Boolean(document.querySelector('[data-testid="composer-auxiliary-bar"]')),
    hasProjectAux: Boolean(document.querySelector('[data-testid="composer-aux-project"]')),
    hasWorktreeAux: Boolean(document.querySelector('[data-testid="composer-aux-worktree"]')),
    hasWhoAmIBadge: Boolean(document.querySelector('[data-testid="composer-auxiliary-bar"] button[title*="我是谁"]')),
  }))()`);
  assert(!activeUiState.hasPrepareBtn, `${label}: prepare-first-run-config must not exist on ActiveThreadView (U1)`);
  assert(!activeUiState.hasAuxBar, `${label}: started ActiveThreadView must completely clear composer-auxiliary-bar (0 residue)`);
  assert(!activeUiState.hasProjectAux, `${label}: started ActiveThreadView must hide 项目 aux (U2)`);
  assert(!activeUiState.hasWorktreeAux, `${label}: started ActiveThreadView must hide 工作副本 aux below composer`);
  assert(!activeUiState.hasWhoAmIBadge, `${label}: started ActiveThreadView must hide 我是谁 ContextBadge (U2)`);

  // 3a-2. 2026-12-16 聊天消息滚动区禁止底部横向溢出（本人 14:54 截图反馈：scrollWidth <= clientWidth + 1）
  const chatScrollGeom = await cdp.js(`(() => {
    const el = document.querySelector('[data-chat-scroll]');
    if (!el) return null;
    const cs = getComputedStyle(el);
    return {
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
      overflowX: cs.overflowX,
    };
  })()`);
  assert(
    chatScrollGeom && chatScrollGeom.clientWidth > 0,
    `${label}: expected visible [data-chat-scroll] container on ActiveThreadView`,
  );
  assert(
    chatScrollGeom.scrollWidth <= chatScrollGeom.clientWidth + 1,
    `${label}: [data-chat-scroll] must not horizontally overflow (scrollWidth=${chatScrollGeom.scrollWidth} > clientWidth=${chatScrollGeom.clientWidth}, overflowX=${chatScrollGeom.overflowX})`,
  );
  assert.equal(
    chatScrollGeom.overflowX,
    "hidden",
    `${label}: [data-chat-scroll] must enforce overflow-x: hidden, got ${chatScrollGeom.overflowX}`,
  );

  // 4. Open ModelPicker -> verify popover inside viewport & clear of sidebar
  const modelTriggerRect = await findUnoccludedRect(
    cdp,
    `() => document.querySelector('main [data-testid="unified-model-picker-trigger"]')`,
    `${label}: ModelPicker trigger`,
  );
  await cdp.clickRect(modelTriggerRect);
  await assertPopoverViewportAndSidebar(cdp, '[data-testid="unified-model-picker-popover"]', `${label}: ModelPicker popover`);
  await closePopoverWithEscape(cdp, '[data-testid="unified-model-picker-popover"]', `${label}: ModelPicker popover`);

  // 5. Open WorkflowPicker -> verify popover inside viewport & clear of sidebar
  const wfTriggerRect = await findUnoccludedRect(
    cdp,
    `() => document.querySelector('main button[aria-label="工作流"]')`,
    `${label}: WorkflowPicker trigger`,
  );
  await cdp.clickRect(wfTriggerRect);
  await assertPopoverViewportAndSidebar(cdp, '[role="listbox"]', `${label}: WorkflowPicker popover`);
  await closePopoverWithEscape(cdp, '[role="listbox"]', `${label}: WorkflowPicker popover`);

  // 6. Open PermissionPicker -> verify popover inside viewport & clear of sidebar
  const permTriggerRect = await findUnoccludedRect(
    cdp,
    `() => document.querySelector('main button[aria-label="对话权限模式"]')`,
    `${label}: PermissionPicker trigger`,
  );
  await cdp.clickRect(permTriggerRect);
  await assertPopoverViewportAndSidebar(cdp, '[role="listbox"]', `${label}: PermissionPicker popover`);
  await closePopoverWithEscape(cdp, '[role="listbox"]', `${label}: PermissionPicker popover`);

  // 3b. Switch to DraftChatView -> verify 「开场白」 OpeningDocsPopover label visible (even at 125%) & dual switches inside viewport & clear of sidebar
  // 需求变更（开场白下拉双开关）：旧预期检查「我是谁」按钮与「我是谁.md · 精简版」弹窗 → 新预期检查「开场白」按钮与双开关弹窗（我是谁 / AGENTS.md）
  const newChatRect = await findUnoccludedRect(
    cdp,
    `() => document.querySelector('[data-testid="sidebar-action-new-chat"]')`,
    `${label}: sidebar-action-new-chat`,
  );
  await cdp.clickRect(newChatRect);
  await waitFor(
    () => cdp.js(`Boolean(document.querySelector('[data-testid="draft-chat-view"]'))`),
    `${label}: DraftChatView mounted`,
    10_000,
  );
  await cdp.frame(3);
  const draftHasPrepare = await cdp.js(`Boolean(document.querySelector('[data-testid="prepare-first-run-config"]'))`);
  assert(!draftHasPrepare, `${label}: prepare-first-run-config must not exist on DraftChatView (U1)`);
  const badgeBtnInfo = await waitFor(
    () =>
      cdp.js(`(() => {
        const btn = document.querySelector('[data-testid="composer-auxiliary-bar"] [data-testid="opening-docs-trigger"]');
        if (!btn) return null;
        const r = btn.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return null;
        const textSpan = [...btn.querySelectorAll('span')].find(s => (s.textContent || '').trim() === '开场白');
        const tr = textSpan?.getBoundingClientRect();
        return {
          rect: { x: r.left, y: r.top, w: r.width, h: r.height },
          textVisible: Boolean(tr && tr.width > 5 && tr.height > 5),
        };
      })()`),
    `${label}: DraftChatView 开场白 OpeningDocsPopover button`,
    10_000,
  );
  assert(badgeBtnInfo.textVisible, `${label}: 「开场白」 text was hidden/collapsed!`);
  await cdp.clickRect(badgeBtnInfo.rect);
  await assertPopoverViewportAndSidebar(cdp, '[role="dialog"][aria-label="开场白"]', `${label}: OpeningDocsPopover`);
  const hasDualSwitches = await cdp.js(`Boolean(
    document.querySelector('[role="dialog"][aria-label="开场白"] [data-testid="opening-switch-whoami"]') &&
    document.querySelector('[role="dialog"][aria-label="开场白"] [data-testid="opening-switch-agents"]')
  )`);
  assert(hasDualSwitches, `${label}: OpeningDocsPopover must render both 我是谁 and AGENTS.md switches`);

  // 真实点击切换双开关（仅在未禁用时验证切换并恢复），避免仅检查 DOM 存在
  for (const [docLabel, switchTid, previewTid] of [
    ["我是谁", "opening-switch-whoami", "opening-preview-whoami"],
    ["AGENTS.md", "opening-switch-agents", "opening-preview-agents"],
  ]) {
    const swInfo = await cdp.js(`(() => {
      const btn = document.querySelector('[role="dialog"][aria-label="开场白"] [data-testid="${switchTid}"]');
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      return {
        disabled: btn.disabled,
        checked: btn.getAttribute('aria-checked'),
        rect: { x: r.left, y: r.top, w: r.width, h: r.height },
      };
    })()`);
    assert(swInfo && swInfo.rect.w > 0 && swInfo.rect.h > 0, `${label}: ${docLabel} switch must be visible`);
    if (!swInfo.disabled) {
      await cdp.clickRect(swInfo.rect);
      await cdp.frame(2);
      const toggled = await cdp.js(
        `document.querySelector('[role="dialog"][aria-label="开场白"] [data-testid="${switchTid}"]')?.getAttribute('aria-checked')`,
      );
      assert(toggled !== swInfo.checked, `${label}: clicking ${docLabel} switch must toggle aria-checked (${swInfo.checked} -> ${toggled})`);
      // 恢复初始开关态
      await cdp.clickRect(swInfo.rect);
      await cdp.frame(2);
      const restored = await cdp.js(
        `document.querySelector('[role="dialog"][aria-label="开场白"] [data-testid="${switchTid}"]')?.getAttribute('aria-checked')`,
      );
      assert(restored === swInfo.checked, `${label}: second click on ${docLabel} switch must restore aria-checked`);
    }

    // 展开并核验正文预览区域渲染
    const previewRect = await cdp.js(`(() => {
      const btn = document.querySelector('[role="dialog"][aria-label="开场白"] [data-testid="${previewTid}"]');
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      return r.width > 0 && r.height > 0 ? { x: r.left, y: r.top, w: r.width, h: r.height } : null;
    })()`);
    assert(previewRect, `${label}: ${docLabel} preview button must be visible`);
    await cdp.clickRect(previewRect);
    await cdp.frame(2);
    const previewExpanded = await cdp.js(`(() => {
      const dlg = document.querySelector('[role="dialog"][aria-label="开场白"]');
      const btn = dlg?.querySelector('[data-testid="${previewTid}"]');
      const expanded = btn?.getAttribute('aria-expanded') === 'true';
      const hasPreviewBox = Boolean(dlg && (dlg.textContent || '').includes('${docLabel === "我是谁" ? "精简版" : "协作约定"}'));
      return { expanded, hasPreviewBox };
    })()`);
    assert(
      previewExpanded?.expanded && previewExpanded?.hasPreviewBox,
      `${label}: clicking ${docLabel} preview must expand preview content`,
    );
  }
  await closePopoverWithEscape(cdp, '[role="dialog"][aria-label="开场白"]', `${label}: OpeningDocsPopover`);

  // 7. Right-click sidebar thread -> verify context menu inside viewport & unoccluded
  const ctxThreadRect = await findUnoccludedRect(
    cdp,
    `() => document.querySelector('button[data-thread-id]')`,
    `${label}: sidebar thread for context menu`,
  );
  await cdp.rightClickRect(ctxThreadRect);
  await assertPopoverViewportAndSidebar(
    cdp,
    '[role="menu"][aria-label="对话快捷菜单"]',
    `${label}: Sidebar context menu`,
    { allowSidebarOverlap: true },
  );
  await closePopoverWithEscape(cdp, '[role="menu"][aria-label="对话快捷菜单"]', `${label}: Sidebar context menu`);

  // 8. Open right-dock assistant (BotShortcut) -> verify model trigger not clipped & toolbar scrollWidth <= clientWidth + 2
  const botModeRect = await findUnoccludedRect(
    cdp,
    `() => document.querySelector('[data-testid="top-right-mode-bot"]')`,
    `${label}: top-right-mode-bot`,
  );
  await cdp.clickRect(botModeRect);
  await waitFor(
    () =>
      cdp.js(`(() => {
        const dock = document.querySelector('[data-testid="chat-right-dock"]');
        if (!dock) return false;
        const expand = dock.querySelector('button[title="展开总控助理"]');
        if (expand) expand.click();
        return Boolean(dock.querySelector('[data-testid="bot-shortcut-toolbar"]'));
      })()`),
    `${label}: BotShortcut mounted in right dock`,
    8_000,
  );
  await cdp.frame(3);
  const dockCheck = await cdp.js(`(() => {
    const dock = document.querySelector('[data-testid="chat-right-dock"]');
    const dockRect = dock?.getBoundingClientRect();
    const trigger = dock?.querySelector('[data-testid="unified-model-picker-trigger"]');
    const tr = trigger?.getBoundingClientRect();
    const bar = dock?.querySelector('[data-testid="composer-bottom-left"]');
    const br = bar?.getBoundingClientRect();
    return {
      dockRight: dockRect?.right ?? 0,
      triggerWidth: tr?.width ?? 0,
      triggerRight: tr?.right ?? 0,
      barScrollWidth: bar?.scrollWidth ?? 0,
      barClientWidth: bar?.clientWidth ?? 0,
      barWidth: br?.width ?? 0,
    };
  })()`);
  assert(dockCheck.triggerWidth > 20, `${label}: Right-dock BotShortcut model button collapsed: ${JSON.stringify(dockCheck)}`);
  assert(
    dockCheck.triggerRight <= dockCheck.dockRight + 1,
    `${label}: Right-dock BotShortcut model button overflowed dock: ${JSON.stringify(dockCheck)}`,
  );
  assert(
    dockCheck.barScrollWidth <= dockCheck.barClientWidth + 2,
    `${label}: Right-dock BotShortcut bottom-left toolbar clipped: ${JSON.stringify(dockCheck)}`,
  );
  const closeRightRect = await findUnoccludedRect(
    cdp,
    `() => document.querySelector('[data-testid="chat-right-dock"] button[aria-label="收起右侧栏"]')`,
    `${label}: collapse right dock`,
  );
  await cdp.clickRect(closeRightRect);
  await cdp.frame(2);

  // 9. Verify MemoryView (知识): visible 「长期记忆」(我是谁 edit), 「知识库」(doc edit), and 「晨报」 tabs
  const memRailRect = await findUnoccludedRect(
    cdp,
    `() => document.querySelector('[data-rail-nav-id="memory"]')`,
    `${label}: memory rail nav`,
  );
  await cdp.clickRect(memRailRect);
  const memTabRect = await findUnoccludedRect(
    cdp,
    `() => [...document.querySelectorAll('[data-testid="memory-view"] button')].find(b => (b.textContent || '').trim() === '长期记忆')`,
    `${label}: 长期记忆 tab button`,
  );
  await cdp.clickRect(memTabRect);
  await waitFor(() => cdp.js(`Boolean(document.querySelector('[data-testid="whoami-edit-btn"]'))`), `${label}: whoami-edit-btn visible`, 10_000);
  const kbTabRect = await findUnoccludedRect(
    cdp,
    `() => [...document.querySelectorAll('[data-testid="memory-view"] button')].find(b => (b.textContent || '').trim() === '知识库')`,
    `${label}: 知识库 tab button`,
  );
  await cdp.clickRect(kbTabRect);
  await waitFor(() => cdp.js(`Boolean(document.querySelector('[data-testid="kb-doc-edit-btn"]'))`), `${label}: kb-doc-edit-btn visible`, 10_000);
  const morningTabRect = await findUnoccludedRect(
    cdp,
    `() => [...document.querySelectorAll('[data-testid="memory-view"] button')].find(b => (b.textContent || '').trim() === '晨报')`,
    `${label}: 晨报 tab button`,
  );
  await cdp.clickRect(morningTabRect);
  await cdp.frame(3);
  const morningOk = await waitFor(
    () =>
      cdp.js(`(() => {
        const txt = document.querySelector('[data-testid="memory-view"]')?.textContent || '';
        return txt.length > 10 && !txt.includes('正在读取晨报…');
      })()`),
    `${label}: 晨报 view loaded`,
    8_000,
  );
  assert(morningOk, `${label}: 晨报 view did not load`);

  // 10. Verify OpsView (设备): 3 tabs (机器与算力 | 监控与告警 | 备份与维护) & NO lying buttons (同步到续费页 / 存入知识库)
  const opsRailRect = await findUnoccludedRect(
    cdp,
    `() => document.querySelector('[data-rail-nav-id="ops"]')`,
    `${label}: ops rail nav`,
  );
  await cdp.clickRect(opsRailRect);
  await waitFor(
    () =>
      cdp.js(`(() => {
        const texts = [...document.querySelectorAll('main button')].map(b => (b.textContent || '').trim());
        return texts.includes('机器与算力') && texts.includes('监控与告警') && texts.includes('备份与维护');
      })()`),
    `${label}: OpsView 3 tabs`,
    8_000,
  );
  const lyingButtons = await cdp.js(`[...document.querySelectorAll('main button')].map(b => (b.textContent || '').trim()).filter(t => /同步到续费页|存入知识库/.test(t))`);
  assert.deepEqual(lyingButtons, [], `${label}: OpsView still has lying buttons: ${JSON.stringify(lyingButtons)}`);
  const opsTrunc = await cdp.js(`window.__smoke.auditTruncationWithoutTitle()`);
  assert.deepEqual(opsTrunc, [], `${label}: truncation/clipping violations on OpsView: ${JSON.stringify(opsTrunc)}`);

  // 11. Verify Capabilities (MCP | 工作流 | 工具箱 | 续费), Todo (no InboxQuickActionDrawer), Settings (5 sections)
  const capRailRect = await findUnoccludedRect(cdp, `() => document.querySelector('[data-rail-nav-id="capabilities"]')`, `${label}: capabilities rail nav`);
  await cdp.clickRect(capRailRect);
  const capTabsOk = await waitFor(
    () =>
      cdp.js(`(() => {
        const tabs = [...document.querySelectorAll('[data-testid="capabilities-tabs"] [role="tab"]')].map(e => e.getAttribute('data-testid'));
        return tabs.includes('capabilities-tab-mcp') && tabs.includes('capabilities-tab-workflows') && tabs.includes('capabilities-tab-toolbox') && tabs.includes('capabilities-tab-renewals');
      })()`),
    `${label}: Capabilities 4 tabs (MCP | 工作流 | 工具箱 | 续费)`,
    8_000,
  );
  assert(capTabsOk, `${label}: Missing Capabilities 4 tabs`);

  const todoRailRect = await findUnoccludedRect(cdp, `() => document.querySelector('[data-rail-nav-id="todo"]')`, `${label}: todo rail nav`);
  await cdp.clickRect(todoRailRect);
  await cdp.frame(2);
  const hasQuickDrawer = await cdp.js(`Boolean(document.querySelector('[data-testid="inbox-quick-action-drawer"]') || document.body.textContent.includes('InboxQuickActionDrawer'))`);
  assert.equal(hasQuickDrawer, false, `${label}: Todo must not render legacy InboxQuickActionDrawer`);

  // [旧预期：设置页左侧导航 5 项 → 新预期：W4-D 新增 "统一配置与规则" 分区，设置页左侧导航为 6 项 → 依据：W4-D 老板拍板]
  const settingsRailRect = await findUnoccludedRect(cdp, `() => document.querySelector('[data-rail-nav-id="settings"], button[aria-label="设置"]')`, `${label}: settings rail nav`);
  await cdp.clickRect(settingsRailRect);
  const settingsSectionsOk = await waitFor(
    () =>
      cdp.js(`(() => {
        const navBtns = [...document.querySelectorAll('nav[aria-label="设置分类"] button')].map(b => (b.textContent || '').trim());
        return navBtns.length === 6 && ['通用与外观', '智能体与默认值', '通知与飞书', '快捷键与唤起', '统一配置与规则', '诊断与高级'].every(s => navBtns.includes(s));
      })()`),
    `${label}: Settings 6 sections`,
    8_000,
  );
  assert(settingsSectionsOk, `${label}: Settings must have exactly 6 expected sections`);

  // Also run enhanced truncation + horizontal bar audit on final settled view
  const trunc = await cdp.js(`window.__smoke.auditTruncationWithoutTitle()`);
  assert.deepEqual(trunc, [], `${label}: truncation/clipping violations on SettingsView: ${JSON.stringify(trunc)}`);
}

async function verifySpotlight480x380(cdp, front) {
  await cdp.goto(`${front.baseUrl}/?window=spotlight`);
  await cdp.setViewport(480, 380, 1);
  const triggerRect = await findUnoccludedRect(
    cdp,
    `() => document.querySelector('[data-testid="unified-model-picker-trigger"]')`,
    "Spotlight 480x380: ModelPicker trigger",
  );
  await cdp.clickRect(triggerRect);

  const popRect = await assertPopoverViewportAndSidebar(
    cdp,
    '[data-testid="unified-model-picker-popover"]',
    "Spotlight 480x380: ModelPicker popover",
    { allowSidebarOverlap: true },
  );
  assert(popRect.right <= 480 && popRect.bottom <= 380, `Spotlight ModelPicker exceeded 480x380: ${JSON.stringify(popRect)}`);

  const leftRailCheck = await cdp.js(`(() => {
    const rail = document.querySelector('[data-testid="unified-model-picker-popover"] [aria-label="智能体"]');
    if (!rail) return null;
    const st = getComputedStyle(rail);
    const before = rail.scrollTop;
    if (rail.scrollHeight > rail.clientHeight) rail.scrollTop = 24;
    const after = rail.scrollTop;
    return {
      overflowY: st.overflowY,
      clientHeight: rail.clientHeight,
      scrollHeight: rail.scrollHeight,
      scrolled: rail.scrollHeight <= rail.clientHeight ? true : after > before,
    };
  })()`);
  assert(leftRailCheck, "Spotlight 480x380: ModelPicker left agent rail missing");
  assert(
    (leftRailCheck.overflowY === "auto" || leftRailCheck.overflowY === "scroll") && leftRailCheck.clientHeight > 0 && leftRailCheck.scrolled,
    `Spotlight 480x380: ModelPicker left rail not scrollable: ${JSON.stringify(leftRailCheck)}`,
  );

  // Pressing Esc must close ONLY ModelPicker, NOT the Spotlight window!
  await cdp.js(`window.__smoke.resetHideSpotlightCalls()`);
  await closePopoverWithEscape(cdp, '[data-testid="unified-model-picker-popover"]', "Spotlight 480x380: ModelPicker popover");
  const hideCalls = await cdp.js(`window.__smoke.hideSpotlightCalls`);
  assert.equal(hideCalls, 0, `Spotlight 480x380: Escape inside ModelPicker leaked and called hideSpotlight ${hideCalls} times!`);

  // Pressing Esc again on Spotlight (no popover open) hides Spotlight as expected
  await cdp.pressKey("Escape");
  await sleep(60);
  const hideCallsAfter = await cdp.js(`window.__smoke.hideSpotlightCalls`);
  assert.equal(hideCallsAfter, 1, "Spotlight 480x380: Escape when popover closed should hide Spotlight");
}

export async function runRealInteractionSuite({ cdp, front }) {
  const profiles = [
    { width: 1440, height: 900, scale: 1, label: "100% (1440x900)" },
    { width: 1152, height: 720, scale: 1.25, label: "125% (1152x720)" },
  ];
  for (const profile of profiles) {
    await verifyMatrixProfile(cdp, front, profile);
  }
  await verifySpotlight480x380(cdp, front);

  // Restore main page at standard viewport for subsequent gates
  await cdp.goto(front.baseUrl);
  await cdp.setViewport(1280, 800, 1);
  return {
    profilesTested: profiles.map((p) => p.label),
    spotlight480x380Verified: true,
  };
}
