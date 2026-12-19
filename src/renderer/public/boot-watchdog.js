(function () {
  if (typeof window === "undefined" || typeof document === "undefined") return;
  if (window.__SYN_APP_MOUNTED__ === true) return;

  var OVERLAY_ID = "syn-boot-watchdog-fallback";
  var TIMEOUT_MS = 10000;
  var cleared = false;

  function removeOverlay() {
    var existing = document.getElementById(OVERLAY_ID);
    if (existing && existing.parentNode) {
      existing.parentNode.removeChild(existing);
    }
  }

  function showRecoveryScreen() {
    if (cleared || window.__SYN_APP_MOUNTED__ === true) return;
    if (document.getElementById(OVERLAY_ID)) return;

    var host = document.body || document.documentElement;
    if (!host) return;

    var overlay = document.createElement("div");
    overlay.id = OVERLAY_ID;
    overlay.setAttribute("role", "alertdialog");
    overlay.setAttribute("aria-modal", "true");
    overlay.setAttribute("aria-label", "Syn 启动恢复提示");
    overlay.style.position = "fixed";
    overlay.style.inset = "0";
    overlay.style.zIndex = "2147483647";
    overlay.style.display = "flex";
    overlay.style.alignItems = "center";
    overlay.style.justifyContent = "center";
    overlay.style.padding = "24px";
    overlay.style.backgroundColor = "#111111";
    overlay.style.color = "#f4f4f5";
    overlay.style.fontFamily =
      '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif';

    var card = document.createElement("div");
    card.style.maxWidth = "440px";
    card.style.width = "100%";
    card.style.borderRadius = "14px";
    card.style.border = "1px solid rgba(255, 255, 255, 0.12)";
    card.style.backgroundColor = "#18181b";
    card.style.padding = "24px";
    card.style.boxShadow = "0 20px 45px rgba(0, 0, 0, 0.45)";

    var title = document.createElement("h1");
    title.textContent = "Syn 界面启动超时";
    title.style.margin = "0 0 10px 0";
    title.style.fontSize = "18px";
    title.style.fontWeight = "600";

    var desc = document.createElement("p");
    desc.textContent =
      "工作台在 10 秒内未能完成挂载，可能是显卡渲染阻塞、缓存异常或本地资源加载失败。你可以尝试刷新重试，或进入安全模式恢复。";
    desc.style.margin = "0 0 18px 0";
    desc.style.fontSize = "13px";
    desc.style.lineHeight = "1.6";
    desc.style.color = "#a1a1aa";

    var actions = document.createElement("div");
    actions.style.display = "flex";
    actions.style.gap = "10px";
    actions.style.flexWrap = "wrap";

    var retryBtn = document.createElement("button");
    retryBtn.type = "button";
    retryBtn.textContent = "刷新重试";
    retryBtn.style.cursor = "pointer";
    retryBtn.style.border = "0";
    retryBtn.style.borderRadius = "8px";
    retryBtn.style.padding = "8px 16px";
    retryBtn.style.fontSize = "13px";
    retryBtn.style.fontWeight = "500";
    retryBtn.style.backgroundColor = "#fafafa";
    retryBtn.style.color = "#111111";
    retryBtn.onclick = function () {
      window.location.reload();
    };

    var safeBtn = document.createElement("button");
    safeBtn.type = "button";
    safeBtn.textContent = "进入安全模式";
    safeBtn.style.cursor = "pointer";
    safeBtn.style.border = "1px solid rgba(255, 255, 255, 0.18)";
    safeBtn.style.borderRadius = "8px";
    safeBtn.style.padding = "8px 16px";
    safeBtn.style.fontSize = "13px";
    safeBtn.style.fontWeight = "500";
    safeBtn.style.backgroundColor = "transparent";
    safeBtn.style.color = "#e4e4e7";
    safeBtn.onclick = function () {
      var bridge = window.synDesktop;
      if (bridge && typeof bridge.enterSafeMode === "function") {
        bridge.enterSafeMode().catch(function () {
          window.location.reload();
        });
        return;
      }
      if (bridge && typeof bridge.safeModeRelaunch === "function") {
        bridge.safeModeRelaunch().catch(function () {
          window.location.reload();
        });
        return;
      }
      window.location.reload();
    };

    actions.appendChild(retryBtn);
    actions.appendChild(safeBtn);
    card.appendChild(title);
    card.appendChild(desc);
    card.appendChild(actions);
    overlay.appendChild(card);
    host.appendChild(overlay);
  }

  var timer = window.setTimeout(showRecoveryScreen, TIMEOUT_MS);
  window.__SYN_BOOT_WATCHDOG_TIMER__ = timer;
  window.__SYN_CLEAR_BOOT_WATCHDOG__ = function () {
    cleared = true;
    if (timer !== null) {
      window.clearTimeout(timer);
      timer = null;
    }
    window.__SYN_BOOT_WATCHDOG_TIMER__ = null;
    removeOverlay();
  };
})();
