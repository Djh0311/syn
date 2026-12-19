import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Globe } from "lucide-react";
import {
  DEFAULT_BROWSER_SPACES,
  type BrowserBounds,
  type BrowserPanelState,
  type BrowserSpace,
} from "../../../shared/contracts/browser";
import { useWorkbench } from "../../store/workbenchStore";
import { cn, isWindowsDesktop } from "../../ui";
import { BrowserDrawerHeader } from "./BrowserDrawerHeader";
import { BrowserToolbar } from "./BrowserToolbar";
import { CookieImportModal } from "./CookieImportModal";
import { getDesktopBrowserApi } from "./desktopBrowserApi";

export const DEFAULT_BROWSER_HOME_URL = "https://www.google.com";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

function isLoopbackBaseUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function buildDefaultSpaces(homeUrl: string): BrowserSpace[] {
  const now = new Date().toISOString();
  return DEFAULT_BROWSER_SPACES.map((s) => ({
    spaceId: s.spaceId,
    name: s.name,
    partition: `persist:syn-space-${s.spaceId}`,
    createdAt: now,
    updatedAt: now,
    currentUrl: homeUrl,
    isDefault: true,
    controlMode: "ai",
    humanRequired: null,
  }));
}

function buildInitialState(homeUrl: string): BrowserPanelState {
  const spaces = buildDefaultSpaces(homeUrl);
  return {
    activeSpaceId: spaces[0].spaceId,
    spaces,
    url: homeUrl,
    title: "新标签页",
    loading: false,
    canGoBack: false,
    canGoForward: false,
    controlMode: "ai",
    humanRequired: null,
    overlayHidden: false,
    snapshotDataUrl: null,
    connectedRelay: false,
    runningSpaceCount: 0,
  };
}

function normalizeUrlInput(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return DEFAULT_BROWSER_HOME_URL;
  if (/^(localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d+)?(?:[/?#]|$)/i.test(trimmed)) {
    return `http://${trimmed}`;
  }
  if (/^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

const OVERLAY_SELECTOR = [
  '[aria-modal="true"]',
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="menu"]',
  '[role="listbox"]',
  "[data-popover]",
  "[data-modal]",
].join(", ");

function isVisibleOverlayElement(el: Element): boolean {
  if (!(el instanceof HTMLElement)) return false;
  if (el.closest("[hidden], [inert]")) return false;
  if (el.closest("[data-sonner-toaster]") || el.getAttribute("role") === "tooltip") return false;
  if (el.style.display === "none" || el.style.visibility === "hidden") return false;
  return true;
}

/** Detects any open global Modal, CommandPalette, 428 GavelModal, or Popover that sits above WebContentsView. */
export function hasOpenGlobalOverlay(): boolean {
  if (typeof document === "undefined") return false;
  const matches = document.querySelectorAll(OVERLAY_SELECTOR);
  for (const el of matches) {
    if (isVisibleOverlayElement(el)) return true;
  }
  if (document.body) {
    for (const child of document.body.children) {
      if (!(child instanceof HTMLElement)) continue;
      if (child.classList.contains("fixed") && /z-\[(?:60|110)\]/.test(child.className)) {
        if (isVisibleOverlayElement(child)) return true;
      }
    }
  }
  return false;
}

export function BrowserPanel({
  active,
  className,
  onClose,
  fullscreen: fullscreenProp,
  onFullscreenChange,
  defaultHomeUrl = DEFAULT_BROWSER_HOME_URL,
}: {
  active: boolean;
  className?: string;
  onClose?: () => void;
  fullscreen?: boolean;
  onFullscreenChange?: (next: boolean) => void;
  defaultHomeUrl?: string;
}) {
  const api = useMemo(() => getDesktopBrowserApi(), []);
  const nodes = useWorkbench((s) => s.nodes);

  const homeUrl = defaultHomeUrl.trim() || DEFAULT_BROWSER_HOME_URL;
  const [state, setState] = useState<BrowserPanelState>(() => buildInitialState(homeUrl));
  const [urlInput, setUrlInput] = useState(state.url);
  const [urlFocused, setUrlFocused] = useState(false);
  const [creatingSpace, setCreatingSpace] = useState(false);
  const [newSpaceName, setNewSpaceName] = useState("");
  const [renamingSpaceId, setRenamingSpaceId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [cookieModalOpen, setCookieModalOpen] = useState(false);
  const [localFullscreen, setLocalFullscreen] = useState(false);
  const isFullscreen = fullscreenProp ?? localFullscreen;
  const fullscreenChangeRef = useRef(onFullscreenChange);
  fullscreenChangeRef.current = onFullscreenChange;
  const setIsFullscreen = useCallback((next: boolean) => {
    setLocalFullscreen(next);
    fullscreenChangeRef.current?.(next);
  }, []);
  const [globalOverlayOpen, setGlobalOverlayOpen] = useState(() => hasOpenGlobalOverlay());
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const hostRef = useRef<HTMLDivElement>(null);
  const attachedRef = useRef(false);
  const lastBoundsRef = useRef<BrowserBounds | null>(null);
  const lastHiddenRef = useRef<boolean | null>(null);
  const connectedNodeKeyRef = useRef<string>("");
  const latestStateSeqRef = useRef<number>(-1);
  const explicitBlankSpaces = useRef(new Set<string>());
  const homeFallbacks = useRef(new Map<string, string>());

  const shouldHideOverlay = !active || globalOverlayOpen || cookieModalOpen;

  const applyDesktopState = useCallback((next: BrowserPanelState) => {
    if (typeof next.stateSeq === "number") {
      if (next.stateSeq < latestStateSeqRef.current) return;
      latestStateSeqRef.current = next.stateSeq;
    }
    if (api) {
      // Desktop main process (browserHomeUrl + browserManager) is the single source of truth
      // for default home URL and legacy blank migration; respect explicit about:blank verbatim.
      setState(next);
      return;
    }
    const blank = (url?: string) => !url?.trim() || /^about:blank$/i.test(url.trim());
    const space = next.spaces.find(s => s.spaceId === next.activeSpaceId);
    const allowBlank = blank(homeUrl) || explicitBlankSpaces.current.has(next.activeSpaceId);
    const url = !blank(next.url) ? next.url : explicitBlankSpaces.current.has(next.activeSpaceId) ? "about:blank"
      : !blank(space?.currentUrl) ? space!.currentUrl! : allowBlank ? "about:blank" : homeUrl;
    setState(url === next.url ? next : { ...next, url, spaces: next.spaces.map(s => s === space ? { ...s, currentUrl: url } : s) });
  }, [api, homeUrl]);

  // Sync URL bar text from backend state unless user is actively typing.
  useEffect(() => {
    if (!urlFocused) setUrlInput(state.url);
  }, [state.url, urlFocused]);

  // Initial state hydration, live state subscription, and web-focused Esc exit-fullscreen listener.
  useEffect(() => {
    if (!api) return;
    let disposed = false;
    void api.browserGetState().then(
      (next) => {
        if (!disposed) applyDesktopState(next);
      },
      (err) => {
        if (!disposed) setErrorBanner(err instanceof Error ? err.message : "读取浏览器状态失败");
      },
    );
    const unsubscribeState = api.onBrowserStateChange((next) => {
      if (!disposed) applyDesktopState(next);
    });
    const unsubscribeExitFullscreen = api.onBrowserExitFullscreen?.(() => {
      if (!disposed) setIsFullscreen(false);
    });
    return () => {
      disposed = true;
      unsubscribeState();
      unsubscribeExitFullscreen?.();
      attachedRef.current = false;
      void api.browserDetach().catch((err) => {
        console.warn("[BrowserPanel] detach failed:", err);
      });
    };
  }, [api, applyDesktopState]);

  // Bind desktop browser WS relay strictly to the local kernel node (B10):
  // never fall back to remote onlineNodes[0], and never re-bind on remote chat selection.
  useEffect(() => {
    if (!api) return;
    const onlineNodes = Object.values(nodes).filter((n) => n.status === "online");
    const localNode = onlineNodes.find((n) => n.config.isLocal);
    if (!localNode) return;

    const explicitToken = localNode.config.token?.trim() || undefined;
    if (!isLoopbackBaseUrl(localNode.config.baseUrl) && !explicitToken) {
      return;
    }

    const key = `${localNode.config.nodeId}:${localNode.config.baseUrl}:${explicitToken ? "1" : "0"}`;
    if (connectedNodeKeyRef.current === key && state.connectedRelay) return;
    connectedNodeKeyRef.current = key;

    void api
      .browserConnectRelay({
        baseUrl: localNode.config.baseUrl,
        ...(explicitToken ? { token: explicitToken } : {}),
        clientId: localNode.config.nodeId,
      })
      .then((res) => {
        if (!res.ok && res.error) setErrorBanner(res.error);
      })
      .catch((err) => {
        setErrorBanner(err instanceof Error ? err.message : "连接浏览器 WS 中继失败");
      });
  }, [api, nodes, state.connectedRelay]);

  // Watch DOM for global Modals / Popovers / Ctrl+K / 428 GavelModal so native WebContentsView never occludes them.
  useEffect(() => {
    if (typeof document === "undefined" || !document.body) return;
    const syncOverlay = () => {
      const next = hasOpenGlobalOverlay();
      setGlobalOverlayOpen((prev) => (prev === next ? prev : next));
    };
    syncOverlay();
    const observer = new MutationObserver(syncOverlay);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["aria-modal", "role", "open", "data-state", "class", "hidden", "style"],
    });
    return () => observer.disconnect();
  }, []);

  const syncBounds = useCallback(() => {
    if (!api || !hostRef.current || !active || shouldHideOverlay) return;
    const rect = hostRef.current.getBoundingClientRect();
    const bounds: BrowserBounds = {
      x: Math.round(rect.left),
      y: Math.round(rect.top),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    };
    if (bounds.width <= 0 || bounds.height <= 0) return;

    const prev = lastBoundsRef.current;
    const same =
      prev &&
      prev.x === bounds.x &&
      prev.y === bounds.y &&
      prev.width === bounds.width &&
      prev.height === bounds.height;

    if (!attachedRef.current) {
      attachedRef.current = true;
      lastBoundsRef.current = bounds;
      void api
        .browserAttach(bounds)
        .then(applyDesktopState)
        .catch((err) => {
          setErrorBanner(err instanceof Error ? err.message : "挂载浏览器视图失败");
        });
      return;
    }

    if (same) return;
    lastBoundsRef.current = bounds;
    void api
      .browserResize(bounds)
      .then(applyDesktopState)
      .catch((err) => {
        setErrorBanner(err instanceof Error ? err.message : "同步浏览器视口尺寸失败");
      });
  }, [api, active, shouldHideOverlay, applyDesktopState]);

  // Propagate overlay hidden state to main process & restore bounds once uncovered.
  useEffect(() => {
    if (!api) return;
    if (lastHiddenRef.current === shouldHideOverlay) return;
    lastHiddenRef.current = shouldHideOverlay;
    void api
      .browserSetOverlayHidden(shouldHideOverlay)
      .then((next) => {
        applyDesktopState(next);
        if (!shouldHideOverlay) {
          lastBoundsRef.current = null;
          syncBounds();
        }
      })
      .catch((err) => {
        setErrorBanner(err instanceof Error ? err.message : "切换浏览器遮挡保护状态失败");
      });
  }, [api, shouldHideOverlay, syncBounds, applyDesktopState]);

  // Collapse fullscreen if panel becomes inactive, and support Esc to exit fullscreen when no modal/overlay is open.
  useEffect(() => {
    if (!active && isFullscreen) setIsFullscreen(false);
  }, [active, isFullscreen]);

  useEffect(() => {
    if (!active || !isFullscreen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.repeat || e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
      if (cookieModalOpen || hasOpenGlobalOverlay()) return;
      e.preventDefault();
      setIsFullscreen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active, isFullscreen, cookieModalOpen]);

  // Observe host viewport box via ResizeObserver + rAF throttling (also re-sync immediately on fullscreen toggle).
  useEffect(() => {
    if (!api || !active || shouldHideOverlay) return;
    const el = hostRef.current;
    if (!el) return;

    let rafId = 0;
    const scheduleSync = () => {
      if (rafId) return;
      if (typeof requestAnimationFrame === "function") {
        rafId = requestAnimationFrame(() => {
          rafId = 0;
          syncBounds();
        });
      } else {
        syncBounds();
      }
    };

    scheduleSync();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(scheduleSync) : null;
    ro?.observe(el);
    window.addEventListener("resize", scheduleSync);
    return () => {
      if (rafId && typeof cancelAnimationFrame === "function") cancelAnimationFrame(rafId);
      ro?.disconnect();
      window.removeEventListener("resize", scheduleSync);
    };
  }, [api, active, shouldHideOverlay, isFullscreen, syncBounds]);

  async function runAction(task: () => Promise<BrowserPanelState>) {
    setErrorBanner(null);
    try {
      const next = await task();
      applyDesktopState(next);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : "浏览器操作失败");
    }
  }

  function handleNavigateSubmit(e: React.FormEvent) {
    e.preventDefault();
    const targetUrl = urlInput.trim() ? normalizeUrlInput(urlInput) : homeUrl;
    if (/^about:blank$/i.test(targetUrl)) explicitBlankSpaces.current.add(state.activeSpaceId);
    else explicitBlankSpaces.current.delete(state.activeSpaceId);
    setUrlInput(targetUrl);
    if (api) {
      void runAction(() => api.browserNavigate(targetUrl, state.activeSpaceId));
    } else {
      setState((prev) => ({
        ...prev,
        url: targetUrl,
        title: targetUrl,
        spaces: prev.spaces.map((s) =>
          s.spaceId === prev.activeSpaceId ? { ...s, currentUrl: targetUrl, title: targetUrl } : s,
        ),
      }));
    }
  }

  function handleSwitchSpace(spaceId: string) {
    if (api) {
      void runAction(() => api.browserSwitchSpace(spaceId));
    } else {
      const target = state.spaces.find((s) => s.spaceId === spaceId);
      setState((prev) => ({
        ...prev,
        activeSpaceId: spaceId,
        url: target?.currentUrl?.trim() && !/^about:blank$/i.test(target.currentUrl.trim())
          ? target.currentUrl : explicitBlankSpaces.current.has(spaceId) ? "about:blank" : homeUrl,
        title: target?.title ?? target?.name ?? "新标签页",
        controlMode: target?.controlMode ?? prev.controlMode,
        humanRequired: target?.humanRequired ?? null,
      }));
    }
  }

  function handleCreateSpaceSubmit(e: React.FormEvent) {
    e.preventDefault();
    const name = newSpaceName.trim();
    if (!name) return;
    setNewSpaceName("");
    setCreatingSpace(false);
    if (api) {
      void runAction(() => api.browserCreateSpace(name));
    } else {
      const id = `space-${Date.now().toString(36)}`;
      const now = new Date().toISOString();
      const created: BrowserSpace = {
        spaceId: id,
        name,
        partition: `persist:syn-space-${id}`,
        createdAt: now,
        updatedAt: now,
        currentUrl: homeUrl,
        controlMode: "ai",
        humanRequired: null,
      };
      setState((prev) => ({
        ...prev,
        activeSpaceId: id,
        url: homeUrl,
        title: name,
        controlMode: "ai",
        humanRequired: null,
        spaces: [...prev.spaces, created],
      }));
    }
  }

  function handleRenameSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!renamingSpaceId) return;
    const nextName = renameValue.trim();
    const targetId = renamingSpaceId;
    setRenamingSpaceId(null);
    if (!nextName) return;
    if (api) {
      void runAction(() => api.browserRenameSpace(targetId, nextName));
    } else {
      setState((prev) => ({
        ...prev,
        spaces: prev.spaces.map((s) => (s.spaceId === targetId ? { ...s, name: nextName } : s)),
      }));
    }
  }

  function handleClearActiveSpace() {
    const targetId = state.activeSpaceId;
    explicitBlankSpaces.current.delete(targetId);
    if (api) {
      void runAction(() => api.browserClearSpace(targetId));
    } else {
      setState((prev) => ({
        ...prev,
        url: homeUrl,
        title: "已清空 Space",
        spaces: prev.spaces.map((s) =>
          s.spaceId === targetId ? { ...s, currentUrl: homeUrl } : s,
        ),
      }));
    }
  }

  function handleToggleControlMode() {
    const nextMode = state.controlMode === "ai" ? "human" : "ai";
    const targetSpaceId = state.activeSpaceId;
    if (api) {
      void runAction(() =>
        api.browserSetControlMode(
          nextMode,
          nextMode === "human" ? "用户点击一键接管" : undefined,
          targetSpaceId,
        ),
      );
    } else {
      const hr =
        nextMode === "human"
          ? { reason: "human_takeover", detail: "当前由人工接管中，AI 写入操作已暂停" }
          : null;
      setState((prev) => ({
        ...prev,
        controlMode: nextMode,
        humanRequired: hr,
        spaces: prev.spaces.map((s) =>
          s.spaceId === prev.activeSpaceId ? { ...s, controlMode: nextMode, humanRequired: hr } : s,
        ),
      }));
    }
  }

  function handleStopAll() {
    if (api) {
      if (!api.browserStop) {
        setErrorBanner("当前桌面桥接不支持全部停止操作，请升级桌面端");
        return;
      }
      void runAction(() => api.browserStop!({ all: true, reason: "用户点击全部停止" }));
    } else {
      const now = new Date().toISOString();
      const hr = { reason: "human_takeover", detail: "已触发全部停止，所有工作区已转人工接管" };
      setState((prev) => ({
        ...prev,
        controlMode: "human",
        humanRequired: hr,
        runningSpaceCount: 0,
        spaces: prev.spaces.map((s) => ({
          ...s,
          controlMode: "human",
          humanRequired: hr,
          activity: { status: "paused", summary: "已全部停止", updatedAt: now },
        })),
      }));
    }
  }

  const activeSpace = state.spaces.find((s) => s.spaceId === state.activeSpaceId);
  const isHuman = state.controlMode === "human";
  const fullscreenActive = isFullscreen && active;
  const runningSpaceCount =
    state.runningSpaceCount ??
    state.spaces.filter((s) => s.activity?.status === "running").length;
  const hasAnyAiSpace =
    state.spaces.length > 0
      ? state.spaces.some((s) => (s.controlMode ?? "ai") === "ai")
      : state.controlMode === "ai";

  return (
    <div
      data-testid="browser-panel"
      data-fullscreen={fullscreenActive ? "true" : "false"}
      className={cn(
        "flex min-h-0 flex-1 flex-col overflow-hidden text-xs",
        fullscreenActive && fullscreenProp === undefined &&
          cn(
            "app-no-drag fixed z-[45] bg-background",
            isWindowsDesktop() ? "inset-x-0 bottom-0 top-10" : "inset-0",
          ),
        className,
      )}
    >
      <BrowserDrawerHeader
        controlMode={state.controlMode}
        connectedRelay={Boolean(state.connectedRelay)}
        hasDesktopApi={Boolean(api)}
        isFullscreen={fullscreenActive}
        overlayFullscreen={fullscreenActive && fullscreenProp === undefined}
        activeSpaceName={activeSpace?.name}
        runningSpaceCount={runningSpaceCount}
        hasAnyAiSpace={hasAnyAiSpace}
        onToggleControlMode={handleToggleControlMode}
        onStopAll={handleStopAll}
        onToggleFullscreen={() => setIsFullscreen(!isFullscreen)}
        onClose={
          onClose
            ? () => {
                setIsFullscreen(false);
                onClose();
              }
            : undefined
        }
      />

      <BrowserToolbar
        hasDesktopApi={Boolean(api)}
        state={state}
        urlInput={urlInput}
        onUrlInputChange={setUrlInput}
        onUrlFocusChange={setUrlFocused}
        onNavigateSubmit={handleNavigateSubmit}
        onNavAction={(action) => api && void runAction(() => api.browserNavAction(action, state.activeSpaceId))}
        onSwitchSpace={handleSwitchSpace}
        creatingSpace={creatingSpace}
        newSpaceName={newSpaceName}
        onStartCreateSpace={() => setCreatingSpace(true)}
        onCancelCreateSpace={() => setCreatingSpace(false)}
        onNewSpaceNameChange={setNewSpaceName}
        onCreateSpaceSubmit={handleCreateSpaceSubmit}
        renamingSpaceId={renamingSpaceId}
        renameValue={renameValue}
        onStartRenameSpace={() => {
          setRenamingSpaceId(state.activeSpaceId);
          setRenameValue(activeSpace?.name ?? "");
        }}
        onRenameValueChange={setRenameValue}
        onRenameSubmit={handleRenameSubmit}
        onClearActiveSpace={handleClearActiveSpace}
        onOpenCookieModal={() => setCookieModalOpen(true)}
        errorBanner={errorBanner}
        onDismissError={() => setErrorBanner(null)}
      />

      {/* Native WebContentsView Host / Static Frame Placeholder / Non-Electron Preview */}
      <div
        ref={hostRef}
        data-testid="browser-view-host"
        className="relative flex min-h-0 flex-1 flex-col items-center justify-center overflow-hidden bg-background/50"
      >
        {!api ? (
          <div data-testid="browser-preview-fallback" className="max-w-xs space-y-2 p-4 text-center text-muted-foreground">
            <div className="mx-auto grid size-10 place-items-center rounded-xl bg-primary/10 text-primary">
              <Globe size={18} aria-hidden />
            </div>
            <div className="text-xs font-medium text-foreground">
              内置多 Space 隔离浏览器 · {activeSpace?.name ?? state.activeSpaceId} · {isHuman ? "人工接管中" : "AI 操控中"}
            </div>
            <p className="text-[11px] leading-5">
              当前处于非 Electron 预览模式（当前地址：{state.url}）。在 Syn 桌面端运行时此处将无缝嵌入独立分区{" "}
              <code>WebContentsView</code>。
            </p>
          </div>
        ) : shouldHideOverlay ? (
          <div
            data-testid="browser-overlay-placeholder"
            className="flex h-full w-full flex-col items-center justify-center bg-background/95 p-3 text-center"
          >
            {state.snapshotDataUrl ? (
              <div className="relative flex h-full w-full items-center justify-center overflow-hidden rounded-lg border border-border/60">
                <img
                  src={state.snapshotDataUrl}
                  alt="浏览器静态帧占位"
                  className="max-h-full max-w-full object-contain opacity-85"
                />
                <div className="absolute bottom-2 rounded-full bg-background/90 px-2.5 py-1 text-[10.5px] text-muted-foreground shadow ring-1 ring-border/70">
                  上层弹窗开启中，已自动隐藏原生视图防止遮挡
                </div>
              </div>
            ) : (
              <div className="space-y-1 text-muted-foreground">
                <Globe size={18} className="mx-auto opacity-70" aria-hidden />
                <p className="text-[11px]">上层弹窗或切换面板开启中，已暂停原生浏览器视图以防遮挡</p>
              </div>
            )}
          </div>
        ) : (
          <div className="pointer-events-none select-none text-[11px] text-muted-foreground/60">
            正在渲染隔离浏览器视图（{activeSpace?.name ?? state.activeSpaceId}）…
          </div>
        )}
      </div>

      <CookieImportModal
        open={cookieModalOpen}
        onClose={() => setCookieModalOpen(false)}
        api={api}
        spaces={state.spaces}
        activeSpaceId={state.activeSpaceId}
        currentUrl={state.url}
      />
    </div>
  );
}
