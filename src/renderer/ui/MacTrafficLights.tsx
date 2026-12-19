import { useEffect, useState } from "react";
import type { DesktopWindowState, WindowControlAction } from "../../shared/contracts/desktopBridge";
import { cn } from "./primitives";
import { isMacDesktop } from "./shellChrome";

const DEFAULT_WINDOW_STATE: DesktopWindowState = {
  isFullScreen: false,
  isMaximized: false,
  isFocused: true,
};

export function useMacWindowState(): DesktopWindowState {
  const [state, setState] = useState<DesktopWindowState>(DEFAULT_WINDOW_STATE);
  const macDesktop = isMacDesktop();

  useEffect(() => {
    if (!macDesktop) return;
    let disposed = false;
    const bridge = window.synDesktop;
    if (typeof bridge?.getWindowState === "function") {
      void bridge
        .getWindowState()
        .then((next) => {
          if (!disposed && next) setState(next);
        })
        .catch(() => {});
    }
    const unsubscribe = bridge?.onWindowStateChange?.((next) => {
      if (!disposed && next) setState(next);
    });
    return () => {
      disposed = true;
      unsubscribe?.();
    };
  }, [macDesktop]);

  return state;
}

export function MacTrafficLights({
  windowState,
  className,
}: {
  windowState?: DesktopWindowState;
  className?: string;
}) {
  const subscribedState = useMacWindowState();
  const state = windowState ?? subscribedState;
  const macDesktop = isMacDesktop();

  if (!macDesktop || state.isFullScreen) {
    return null;
  }

  const sendControl = (action: WindowControlAction) => {
    void window.synDesktop?.windowControl?.(action);
  };

  const focused = state.isFocused !== false;
  const glyphClass =
    "pointer-events-none opacity-0 transition-opacity duration-100 group-hover/traffic:opacity-100 group-focus-within/traffic:opacity-100";

  return (
    <div
      data-testid="mac-traffic-lights"
      role="group"
      aria-label="窗口控制"
      className={cn("app-no-drag group/traffic inline-flex shrink-0 items-center gap-[5px]", className)}
    >
      <button
        type="button"
        aria-label="关闭窗口"
        title="关闭"
        onClick={() => sendControl("close")}
        className={cn(
          "grid size-3 place-items-center rounded-full border border-black/15 transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
          focused ? "bg-[#FF5F57]" : "bg-muted-foreground/30 group-hover/traffic:bg-[#FF5F57]",
        )}
      >
        <svg viewBox="0 0 8 8" className={cn("size-[7px]", glyphClass)} aria-hidden="true">
          <path d="M2 2L6 6M6 2L2 6" stroke="#4d0000" strokeWidth="1.2" strokeLinecap="round" />
        </svg>
      </button>

      <button
        type="button"
        aria-label="最小化窗口"
        title="最小化"
        onClick={() => sendControl("minimize")}
        className={cn(
          "grid size-3 place-items-center rounded-full border border-black/15 transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
          focused ? "bg-[#FEBC2E]" : "bg-muted-foreground/30 group-hover/traffic:bg-[#FEBC2E]",
        )}
      >
        <svg viewBox="0 0 8 8" className={cn("size-[7px]", glyphClass)} aria-hidden="true">
          <path d="M1.75 4H6.25" stroke="#5a3b00" strokeWidth="1.2" strokeLinecap="round" />
        </svg>
      </button>

      <button
        type="button"
        aria-label="全屏或缩放窗口"
        title="全屏"
        onClick={() => sendControl("maximize")}
        className={cn(
          "grid size-3 place-items-center rounded-full border border-black/15 transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
          focused ? "bg-[#28C840]" : "bg-muted-foreground/30 group-hover/traffic:bg-[#28C840]",
        )}
      >
        <svg viewBox="0 0 8 8" className={cn("size-[7px]", glyphClass)} aria-hidden="true">
          <path d="M4 1.75V6.25M1.75 4H6.25" stroke="#004d00" strokeWidth="1.2" strokeLinecap="round" />
        </svg>
      </button>
    </div>
  );
}
