import { Suspense, lazy, useEffect } from "react";
import { startTraySync } from "./traySync";
import { toast } from "sonner";
import { ErrorBoundary } from "./ui/ErrorBoundary";
import { createRoot } from "react-dom/client";
import { tryRestoreUpgradeResume } from "./store/upgradeResume";
import { SpotlightApp } from "./SpotlightApp";
import { App } from "./App";
import "./styles.css";

const MascotApp = lazy(() => import("./mascot/MascotApp").then((m) => ({ default: m.MascotApp })));
const MascotMenuApp = lazy(() => import("./mascot/MascotMenuApp").then((m) => ({ default: m.MascotMenuApp })));
const windowKind = new URLSearchParams(window.location.search).get("window");
const isAuxiliaryWindow = windowKind === "spotlight" || windowKind === "mascot" || windowKind === "mascot-menu";

declare global {
  interface Window {
    __SYN_APP_MOUNTED__?: boolean;
    __SYN_BOOT_WATCHDOG_TIMER__?: number | null;
    __SYN_CLEAR_BOOT_WATCHDOG__?: () => void;
  }
}

function markBootMounted() {
  window.__SYN_APP_MOUNTED__ = true;
  window.__SYN_CLEAR_BOOT_WATCHDOG__?.();
}

function BootMountGuard({ children }: { children: React.ReactNode }) {
  useEffect(() => {
    markBootMounted();
    if (!isAuxiliaryWindow) {
      void tryRestoreUpgradeResume();
    }
    const offTccHint = window.synDesktop?.onTccSlowHint?.((hint) => {
      toast.info(
        hint?.message || "macOS 正在等待你授予文件夹访问权限，请在系统弹窗中点击“允许”",
        { id: "syn-tcc-slow-hint", duration: 8000 },
      );
    });
    return () => {
      offTccHint?.();
    };
  }, []);
  return <>{children}</>;
}

const recent = new Map<string,number>();
function report(source: string, reason: unknown, message: string) {
  const key = reason instanceof Error ? reason.message : String(reason);
  if (/^ResizeObserver loop (?:limit exceeded|completed with undelivered notifications)/.test(key)) return;
  console.error(source, reason);
  const now = Date.now();
  for (const [msg, at] of recent) if (now - at >= 5000) recent.delete(msg);
  if (recent.has(key)) return;
  recent.set(key, now);
  toast.error(message);
}
window.addEventListener("error", e => report("[Syn window.error]", e.error ?? e.message, "工作台遇到异常，可以重新打开当前页面"));
window.addEventListener("unhandledrejection", e => report("[Syn unhandledrejection]", e.reason, "操作未能完成，请稍后重试"));
document.documentElement.dataset.platform =
  window.synDesktop?.platform ??
  (/Windows/i.test(navigator.userAgent) ? "win32" : /Mac/i.test(navigator.userAgent) ? "darwin" : "linux");
if (!isAuxiliaryWindow) startTraySync();
createRoot(document.getElementById("root")!).render(
  <BootMountGuard>
    <ErrorBoundary>
      {new URLSearchParams(window.location.search).get("window") === "spotlight" ? (
        <SpotlightApp />
      ) : windowKind === "mascot" ? (
        <Suspense fallback={null}>
          <MascotApp />
        </Suspense>
      ) : windowKind === "mascot-menu" ? (
        <Suspense fallback={null}>
          <MascotMenuApp />
        </Suspense>
      ) : (
        <App />
      )}
    </ErrorBoundary>
  </BootMountGuard>,
);
