import type {
  BrowserBounds,
  BrowserControlMode,
  BrowserCookieImportRequest,
  BrowserCookieImportResult,
  BrowserPanelState,
} from "../../../shared/contracts/browser";

export interface DesktopBrowserApi {
  browserGetState: () => Promise<BrowserPanelState>;
  browserAttach: (bounds: BrowserBounds) => Promise<BrowserPanelState>;
  browserResize: (bounds: BrowserBounds) => Promise<BrowserPanelState>;
  browserSetOverlayHidden: (hidden: boolean) => Promise<BrowserPanelState>;
  browserDetach: () => Promise<void>;
  browserNavigate: (url: string, spaceId?: string) => Promise<BrowserPanelState>;
  browserNavAction: (action: "back" | "forward" | "reload" | "stop", spaceId?: string) => Promise<BrowserPanelState>;
  browserSwitchSpace: (spaceId: string) => Promise<BrowserPanelState>;
  browserCreateSpace: (name: string) => Promise<BrowserPanelState>;
  browserRenameSpace: (spaceId: string, name: string) => Promise<BrowserPanelState>;
  browserClearSpace: (spaceId: string) => Promise<BrowserPanelState>;
  browserSetControlMode: (
    mode: BrowserControlMode,
    reason?: string,
    spaceId?: string,
  ) => Promise<BrowserPanelState>;
  browserStop?: (opts?: { spaceId?: string; all?: boolean; reason?: string }) => Promise<BrowserPanelState>;
  browserImportCookies: (req: BrowserCookieImportRequest) => Promise<BrowserCookieImportResult>;
  browserGetCookieBridgeInfo: () => Promise<{ port: number; bridgeUrl: string; token: string; extensionDir?: string }>;
  browserConnectRelay: (opts: {
    baseUrl: string;
    token?: string;
    clientId?: string;
  }) => Promise<{ ok: boolean; clientId?: string; error?: string }>;
  onBrowserStateChange: (cb: (state: BrowserPanelState) => void) => () => void;
  onBrowserExitFullscreen?: (cb: () => void) => () => void;
}

/**
 * Safely resolves the Electron preload browser API without requiring direct changes
 * to `desktopBridge.ts` during parallel branch development.
 */
export function getDesktopBrowserApi(): DesktopBrowserApi | null {
  if (typeof window === "undefined") return null;
  const raw = (window as { synDesktop?: Record<string, unknown> }).synDesktop;
  if (!raw || typeof raw.browserGetState !== "function") return null;
  const candidate = raw as unknown as DesktopBrowserApi & {
    browserGetCookieBridgeInfo: () => Promise<{ port: number; url?: string; bridgeUrl?: string; token: string; extensionDir?: string }>;
    browserConnectRelay: (opts: { origin?: string; baseUrl?: string; token?: string; clientId?: string }) => Promise<{ ok: boolean; clientId?: string; error?: string }>;
  };
  return {
    ...candidate,
    browserGetCookieBridgeInfo: async () => {
      const info = (await candidate.browserGetCookieBridgeInfo()) as {
        port: number;
        url?: string;
        bridgeUrl?: string;
        token: string;
        extensionDir?: string;
      };
      return {
        port: info.port,
        bridgeUrl: info.bridgeUrl ?? info.url ?? `http://127.0.0.1:${info.port}`,
        token: info.token,
        ...(info.extensionDir ? { extensionDir: info.extensionDir } : {}),
      };
    },
    browserConnectRelay: (opts) => candidate.browserConnectRelay(opts),
    ...(typeof raw.browserStop === "function" ? { browserStop: candidate.browserStop } : {}),
    ...(typeof raw.onBrowserExitFullscreen === "function"
      ? { onBrowserExitFullscreen: candidate.onBrowserExitFullscreen }
      : {}),
  };
}
