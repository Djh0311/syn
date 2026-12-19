const STORAGE_KEY = "synCookieBridgeConfig";

const siteHostEl = document.getElementById("siteHost");
const spaceSelectEl = document.getElementById("spaceSelect");
const bridgeUrlEl = document.getElementById("bridgeUrl");
const bridgeTokenEl = document.getElementById("bridgeToken");
const sendBtnEl = document.getElementById("sendBtn");
const statusBoxEl = document.getElementById("statusBox");

let activeTabUrl = "";

function showStatus(ok, message) {
  statusBoxEl.className = `status ${ok ? "ok" : "err"}`;
  statusBoxEl.textContent = message;
}

function normalizeBridgeUrl(raw) {
  const trimmed = String(raw || "").trim().replace(/\/+$/, "");
  const parsed = new URL(trimmed);
  if (parsed.protocol !== "http:" || parsed.hostname !== "127.0.0.1") {
    throw new Error("Bridge URL 必须为 http://127.0.0.1:<port>");
  }
  return parsed.origin;
}

async function saveConfig() {
  await chrome.storage.local.set({
    [STORAGE_KEY]: {
      bridgeUrl: bridgeUrlEl.value.trim(),
      bridgeToken: bridgeTokenEl.value.trim(),
      spaceId: spaceSelectEl.value,
    },
  });
}

async function refreshSpacesIfConfigured() {
  const rawUrl = bridgeUrlEl.value.trim();
  const token = bridgeTokenEl.value.trim();
  if (!rawUrl || !token) return;
  try {
    const origin = normalizeBridgeUrl(rawUrl);
    const res = await fetch(`${origin}/spaces`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) return;
    const data = await res.json();
    if (!Array.isArray(data.spaces) || data.spaces.length === 0) return;
    const prev = spaceSelectEl.value;
    spaceSelectEl.innerHTML = "";
    for (const space of data.spaces) {
      const opt = document.createElement("option");
      opt.value = space.spaceId;
      opt.textContent = `${space.name} (${space.spaceId})`;
      spaceSelectEl.appendChild(opt);
    }
    if (data.spaces.some((s) => s.spaceId === prev)) {
      spaceSelectEl.value = prev;
    }
  } catch {
    // Keep default options when Syn is offline or unconfigured.
  }
}

async function init() {
  const stored = await chrome.storage.local.get(STORAGE_KEY);
  const cfg = stored[STORAGE_KEY] || {};
  if (cfg.bridgeUrl) bridgeUrlEl.value = cfg.bridgeUrl;
  if (cfg.bridgeToken) bridgeTokenEl.value = cfg.bridgeToken;
  if (cfg.spaceId) spaceSelectEl.value = cfg.spaceId;

  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  const tab = tabs && tabs[0];
  if (!tab || !tab.url || !/^https?:\/\//i.test(tab.url)) {
    siteHostEl.textContent = "当前标签页不是 http/https 站点，无法同步";
    sendBtnEl.disabled = true;
    return;
  }

  activeTabUrl = tab.url;
  const parsed = new URL(activeTabUrl);
  siteHostEl.textContent = `${parsed.hostname} (${parsed.origin})`;
  await refreshSpacesIfConfigured();
}

bridgeUrlEl.addEventListener("change", () => {
  void saveConfig().then(refreshSpacesIfConfigured);
});
bridgeTokenEl.addEventListener("change", () => {
  void saveConfig().then(refreshSpacesIfConfigured);
});
spaceSelectEl.addEventListener("change", () => {
  void saveConfig();
});

sendBtnEl.addEventListener("click", async () => {
  if (!activeTabUrl) return;
  sendBtnEl.disabled = true;
  try {
    const origin = normalizeBridgeUrl(bridgeUrlEl.value);
    const token = bridgeTokenEl.value.trim();
    if (!token) throw new Error("请先填入 Bridge Token");
    await saveConfig();

    const rawCookies = await chrome.cookies.getAll({ url: activeTabUrl });
    const cookies = rawCookies.map((c) => ({
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path,
      secure: c.secure,
      httpOnly: c.httpOnly,
      sameSite: c.sameSite,
      ...(typeof c.expirationDate === "number" ? { expirationDate: c.expirationDate } : {}),
    }));

    const res = await fetch(`${origin}/import`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        spaceId: spaceSelectEl.value,
        url: activeTabUrl,
        cookies,
        source: "extension",
      }),
    });

    const result = await res.json();
    if (!res.ok || !result.ok) {
      showStatus(
        false,
        `同步被拒绝或失败：${result.error || result.blockedReason || "HTTP " + res.status}`,
      );
      return;
    }

    showStatus(
      true,
      `已导入 ${result.imported} 条 ${result.domain} Cookie 到「${result.spaceId}」（跳过 ${result.skipped} 条）`,
    );
  } catch (err) {
    showStatus(false, err instanceof Error ? err.message : String(err));
  } finally {
    sendBtnEl.disabled = false;
  }
});

void init();
