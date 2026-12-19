import { existsSync } from "node:fs";
import { join } from "node:path";
import type { IpcMain, IpcMainInvokeEvent } from "electron";
import type { BrowserBounds } from "../../shared/contracts/browser";
import { BrowserEngineManager, type HostWindowAdapter } from "./browserManager";
import { BrowserWsClient } from "./browserWsClient";

/** Registers main-process Electron IPC channels for browser space & relay control. */
export function registerBrowserIpcHandlers(deps: {
  ipcMain: Pick<IpcMain, "handle"> & { removeHandler?: (channel: string) => void };
  trusted: (event: IpcMainInvokeEvent) => void;
  getMainWindow: () => HostWindowAdapter | null | undefined;
  dataDir: string;
  origin?: string;
  autoConnect?: boolean;
}): BrowserEngineManager {
  const manager = new BrowserEngineManager({
    dataDir: deps.dataDir,
    origin: deps.origin,
    getMainWindow: deps.getMainWindow,
  });
  const wsClient = new BrowserWsClient({
    dataDir: deps.dataDir,
    defaultOrigin: deps.origin || `http://127.0.0.1:${process.env.SYN_V2_PORT || 18940}`,
    target: manager,
    onConnectionChange: (connected) => manager.setRelayConnected(connected),
  });
  manager.attachWsClient(wsClient);
  const hasLocalKernelConfig =
    existsSync(join(deps.dataDir, "auth.json")) ||
    existsSync(join(deps.dataDir, "kernel-endpoint.json"));
  if (
    deps.autoConnect === true ||
    (deps.autoConnect !== false && process.env.VITEST !== "true" && hasLocalKernelConfig)
  ) {
    void wsClient.connect().catch((err) => {
      console.warn("[browser] initial WS relay connect failed:", err);
    });
  }
  void import("electron")
    .then(({ app }) => {
      app?.on?.("before-quit", () => {
        void manager.dispose();
      });
    })
    .catch((err) => {
      console.warn("[browser] electron app before-quit hook registration skipped:", err);
    });

  const handle = (channel: string, fn: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => {
    deps.ipcMain.removeHandler?.(channel);
    deps.ipcMain.handle(channel, (event, ...args) => {
      deps.trusted(event);
      return fn(event, ...args);
    });
  };

  handle("syn:browser-get-state", async () => {
    await manager.ensureSpacesLoaded();
    return manager.getState();
  });
  handle("syn:browser-attach", (_e, bounds) => manager.attach(bounds as BrowserBounds));
  handle("syn:browser-resize", (_e, bounds) => manager.resize(bounds as BrowserBounds));
  handle("syn:browser-set-overlay-hidden", (_e, hidden) => manager.setOverlayHidden(Boolean(hidden)));
  handle("syn:browser-detach", () => manager.detach());
  handle("syn:browser-navigate", (_e, url, spaceId) => {
    const u =
      typeof url === "object" && url !== null && "url" in url ? String((url as { url: unknown }).url) : String(url ?? "");
    const sid =
      typeof spaceId === "string"
        ? spaceId
        : typeof url === "object" && url !== null && "spaceId" in url
          ? String((url as { spaceId?: unknown }).spaceId ?? "") || undefined
          : undefined;
    return manager.navigate(u, sid);
  });
  handle("syn:browser-nav-action", (_e, action, spaceId) =>
    manager.navAction(action as "back" | "forward" | "reload" | "stop", typeof spaceId === "string" ? spaceId : undefined),
  );
  handle("syn:browser-switch-space", (_e, spaceId) => manager.switchSpace(String(spaceId ?? "")));
  handle("syn:browser-create-space", (_e, name) => manager.createSpace(String(name ?? "")));
  handle("syn:browser-rename-space", (_e, spaceId, name) =>
    manager.renameSpace(String(spaceId ?? ""), String(name ?? "")),
  );
  handle("syn:browser-clear-space", (_e, spaceId) => manager.clearSpace(String(spaceId ?? "")));
  handle("syn:browser-set-control-mode", (_e, mode, reason, spaceId) =>
    manager.setControlMode(
      mode === "human" ? "human" : "ai",
      typeof reason === "string" ? reason : undefined,
      typeof spaceId === "string" && spaceId.trim() ? spaceId.trim() : undefined,
    ),
  );
  handle("syn:browser-stop", (_e, opts) => {
    const rec = opts && typeof opts === "object" ? (opts as Record<string, unknown>) : {};
    const reason = typeof rec.reason === "string" ? rec.reason : undefined;
    if (rec.all === true) return manager.stopAllSpaces(reason);
    const sid = typeof rec.spaceId === "string" && rec.spaceId.trim() ? rec.spaceId.trim() : undefined;
    return manager.stopSpace(sid, reason);
  });
  handle("syn:browser-import-cookies", (_e, req) => manager.importCookies(req));
  handle("syn:browser-cookie-bridge-info", () => manager.getCookieBridgeInfo());
  handle("syn:browser-connect-relay", (_e, opts) => {
    const rec = opts && typeof opts === "object" ? (opts as Record<string, unknown>) : {};
    const origin =
      typeof rec.origin === "string"
        ? rec.origin
        : typeof rec.baseUrl === "string"
          ? rec.baseUrl
          : undefined;
    return wsClient.connect({
      origin,
      token: typeof rec.token === "string" ? rec.token : undefined,
    });
  });

  return manager;
}
