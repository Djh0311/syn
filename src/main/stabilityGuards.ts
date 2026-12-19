import { fstatSync } from "node:fs";
import { homedir } from "node:os";
import { join, normalize } from "node:path";

export const TCC_SLOW_HINT_MESSAGE =
  "macOS 正在等待你授予文件夹访问权限，请在系统弹窗中点击“允许”";
export const TCC_PROTECTED_SUBDIRS = ["Desktop", "Documents", "Downloads"] as const;
export const DEFAULT_TCC_SLOW_MS = 15_000;
export const DEFAULT_CRASH_RECOVERY_MAX_ATTEMPTS = 3;
export const DEFAULT_CRASH_RECOVERY_WINDOW_MS = 60_000;

export interface GuardLogger {
  write: (level: "info" | "warn" | "error", message: string) => void;
}

export interface GuardWebContents {
  isDestroyed?: () => boolean;
  on?(event: string, listener: (...args: any[]) => void): unknown;
  removeListener?(event: string, listener: (...args: any[]) => void): unknown;
  reload?: () => void;
  invalidate?: () => void;
  send?: (channel: string, ...args: unknown[]) => void;
}

export interface GuardWindow {
  isDestroyed?: () => boolean;
  webContents?: GuardWebContents;
}

export interface GuardApp {
  on?(event: string, listener: (...args: any[]) => void): unknown;
  removeListener?(event: string, listener: (...args: any[]) => void): unknown;
}

export function createBoundedRecoveryLimiter(opts?: {
  maxAttempts?: number;
  windowMs?: number;
  now?: () => number;
}) {
  const maxAttempts = opts?.maxAttempts ?? DEFAULT_CRASH_RECOVERY_MAX_ATTEMPTS;
  const windowMs = opts?.windowMs ?? DEFAULT_CRASH_RECOVERY_WINDOW_MS;
  const now = opts?.now ?? Date.now;
  let timestamps: number[] = [];

  return {
    tryAcquire(): { allowed: boolean; attemptsInWindow: number } {
      const current = now();
      timestamps = timestamps.filter((ts) => current - ts < windowMs);
      if (timestamps.length >= maxAttempts) {
        return { allowed: false, attemptsInWindow: timestamps.length };
      }
      timestamps.push(current);
      return { allowed: true, attemptsInWindow: timestamps.length };
    },
    reset(): void {
      timestamps = [];
    },
  };
}

export function installGpuCrashRecovery(opts: {
  app: GuardApp;
  logger: GuardLogger;
  getWindow: () => GuardWindow | null | undefined;
  maxAttempts?: number;
  windowMs?: number;
  now?: () => number;
  onLimitReached?: (attemptsInWindow: number) => void;
}): { dispose: () => void } {
  const limiter = createBoundedRecoveryLimiter({
    maxAttempts: opts.maxAttempts,
    windowMs: opts.windowMs,
    now: opts.now,
  });

  const onChildProcessGone = (_event: unknown, rawDetails: unknown) => {
    const details = (rawDetails && typeof rawDetails === "object" ? rawDetails : {}) as {
      type?: unknown;
      reason?: unknown;
      exitCode?: unknown;
    };
    if (details.type !== "GPU") return;
    const reason = typeof details.reason === "string" ? details.reason : "unknown";
    const exitCode = typeof details.exitCode === "number" ? details.exitCode : -1;
    const ticket = limiter.tryAcquire();
    if (!ticket.allowed) {
      opts.logger.write(
        "warn",
        `[stability] GPU process gone (${reason}, code=${exitCode}); recovery limit reached (${ticket.attemptsInWindow}), skipping reload`,
      );
      opts.onLimitReached?.(ticket.attemptsInWindow);
      return;
    }
    opts.logger.write(
      "warn",
      `[stability] GPU process gone (${reason}, code=${exitCode}); attempting self-heal ${ticket.attemptsInWindow}`,
    );
    const win = opts.getWindow();
    if (win && !win.isDestroyed?.()) {
      try {
        const wc = win.webContents;
        if (!wc || wc.isDestroyed?.()) return;
        wc.invalidate?.();
        if (reason !== "clean-exit") {
          wc.reload?.();
        }
      } catch (err) {
        opts.logger.write("warn", `[stability] GPU self-heal failed: ${String(err)}`);
      }
    }
  };

  opts.app.on?.("child-process-gone", onChildProcessGone);
  return {
    dispose: () => {
      opts.app.removeListener?.("child-process-gone", onChildProcessGone);
    },
  };
}

export type BoundedRecoveryLimiter = ReturnType<typeof createBoundedRecoveryLimiter>;

export interface RendererGoneLimitMeta {
  attemptsInWindow: number;
  reason: string;
  exitCode: number;
}

export function formatRendererGoneDetail(label: string, meta: RendererGoneLimitMeta): string {
  return `${label} 渲染进程连续崩溃（已达恢复上限 ${meta.attemptsInWindow} 次，reason=${meta.reason}, exitCode=${meta.exitCode}）`;
}

export function attachWebContentsCrashRecovery(
  wc: GuardWebContents | null | undefined,
  opts: {
    label: string;
    logger: GuardLogger;
    limiter?: BoundedRecoveryLimiter;
    maxAttempts?: number;
    windowMs?: number;
    now?: () => number;
    onRecover: (info: { reason: string; exitCode: number; attemptsInWindow: number }) => void | Promise<void>;
    onLimitReached?: (detail: string, meta: RendererGoneLimitMeta) => void;
  },
): { dispose: () => void } {
  if (!wc || wc.isDestroyed?.()) {
    return { dispose: () => {} };
  }
  const limiter =
    opts.limiter ??
    createBoundedRecoveryLimiter({
      maxAttempts: opts.maxAttempts,
      windowMs: opts.windowMs,
      now: opts.now,
    });

  const onRenderProcessGone = (_event: unknown, rawDetails: unknown) => {
    const details = (rawDetails && typeof rawDetails === "object" ? rawDetails : {}) as {
      reason?: unknown;
      exitCode?: unknown;
    };
    const reason = typeof details.reason === "string" ? details.reason : "unknown";
    const exitCode = typeof details.exitCode === "number" ? details.exitCode : -1;
    if (reason === "clean-exit") {
      opts.logger.write("info", `[stability] ${opts.label} renderer exited cleanly`);
      return;
    }
    const ticket = limiter.tryAcquire();
    if (!ticket.allowed) {
      const meta: RendererGoneLimitMeta = { attemptsInWindow: ticket.attemptsInWindow, reason, exitCode };
      const detail = formatRendererGoneDetail(opts.label, meta);
      opts.logger.write(
        "warn",
        `[stability] ${opts.label} render-process-gone (${reason}, code=${exitCode}); recovery limit reached (${ticket.attemptsInWindow})`,
      );
      opts.onLimitReached?.(detail, meta);
      return;
    }
    opts.logger.write(
      "warn",
      `[stability] ${opts.label} render-process-gone (${reason}, code=${exitCode}); recovering (${ticket.attemptsInWindow})`,
    );
    try {
      const result = opts.onRecover({ reason, exitCode, attemptsInWindow: ticket.attemptsInWindow });
      if (result && typeof (result as Promise<unknown>).catch === "function") {
        void (result as Promise<unknown>).catch((err) => {
          opts.logger.write("warn", `[stability] ${opts.label} recovery failed: ${String(err)}`);
        });
      }
    } catch (err) {
      opts.logger.write("warn", `[stability] ${opts.label} recovery failed: ${String(err)}`);
    }
  };

  wc.on?.("render-process-gone", onRenderProcessGone);
  return {
    dispose: () => {
      try {
        if (wc.isDestroyed?.()) return;
        wc.removeListener?.("render-process-gone", onRenderProcessGone);
      } catch {
        // Ignore Electron getter errors if webContents was destroyed concurrently.
      }
    },
  };
}

export function attachRendererGoneGuard(
  win: GuardWindow,
  opts: {
    logger: GuardLogger;
    maxAttempts?: number;
    windowMs?: number;
    now?: () => number;
    onLimitReached?: (detail: string, meta: RendererGoneLimitMeta) => void;
  },
): { dispose: () => void } {
  if (win.isDestroyed?.()) {
    return { dispose: () => {} };
  }
  const initialWc = win.webContents;
  if (!initialWc || initialWc.isDestroyed?.()) {
    return { dispose: () => {} };
  }
  return attachWebContentsCrashRecovery(initialWc, {
    label: "主窗口",
    logger: opts.logger,
    maxAttempts: opts.maxAttempts,
    windowMs: opts.windowMs,
    now: opts.now,
    onRecover: () => {
      if (win.isDestroyed?.()) return;
      const wc = win.webContents;
      if (wc && !wc.isDestroyed?.()) {
        wc.reload?.();
      }
    },
    onLimitReached: opts.onLimitReached,
  });
}

export interface StdinLike {
  isTTY?: boolean;
  destroyed?: boolean;
  readableEnded?: boolean;
  readable?: boolean;
  on?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  removeListener?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  resume?: () => void;
}

export function isStdinPipe(
  stdin: StdinLike | null | undefined,
  statFn: (fd: number) => { isFIFO: () => boolean } = fstatSync,
): boolean {
  if (!stdin || stdin.isTTY === true || stdin.destroyed === true || stdin.readableEnded === true || stdin.readable === false) {
    return false;
  }
  try {
    return Boolean(statFn(0)?.isFIFO?.());
  } catch {
    return false;
  }
}

export function installWindowsStdinShutdownGuard(opts: {
  platform?: NodeJS.Platform;
  stdin?: StdinLike | null;
  isPipe?: boolean;
  logger: GuardLogger;
  onRequestQuit: () => void;
}): { attached: boolean; dispose: () => void } {
  const platform = opts.platform ?? process.platform;
  const stdin = opts.stdin === undefined ? (process.stdin as StdinLike) : opts.stdin;
  if (platform !== "win32" || !stdin || typeof stdin.on !== "function") {
    return { attached: false, dispose: () => {} };
  }
  const pipe = opts.isPipe ?? isStdinPipe(stdin);
  if (!pipe) {
    return { attached: false, dispose: () => {} };
  }

  let triggered = false;
  const triggerQuit = (signalName: string) => {
    if (triggered) return;
    triggered = true;
    opts.logger.write("info", `[stability] Windows stdin pipe ${signalName}; initiating graceful shutdown`);
    opts.onRequestQuit();
  };
  const onEnd = () => triggerQuit("end");
  const onClose = () => triggerQuit("close");

  stdin.on("end", onEnd);
  stdin.on("close", onClose);
  try {
    stdin.resume?.();
  } catch {
    // Ignore read resume errors if stdin already closing.
  }

  return {
    attached: true,
    dispose: () => {
      stdin.removeListener?.("end", onEnd);
      stdin.removeListener?.("close", onClose);
    },
  };
}

export function isMacTccProtectedPath(
  targetPath: string | undefined,
  homeDir = homedir(),
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== "darwin" || !targetPath || !homeDir) return false;
  const normalizedTarget = normalize(targetPath).replace(/\/+$/, "").toLowerCase();
  const normalizedHome = normalize(homeDir).replace(/\/+$/, "").toLowerCase();
  for (const sub of TCC_PROTECTED_SUBDIRS) {
    const protectedPrefix = join(normalizedHome, sub).replace(/\/+$/, "").toLowerCase();
    if (normalizedTarget === protectedPrefix || normalizedTarget.startsWith(protectedPrefix + "/")) {
      return true;
    }
  }
  return false;
}

export function isPermissionError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: unknown }).code;
  return code === "EPERM" || code === "EACCES";
}

export async function runWithMacTccGuard<T>(opts: {
  platform?: NodeJS.Platform;
  targetPath?: string;
  timeoutMs?: number;
  alwaysArmOnDarwin?: boolean;
  homeDir?: string;
  onSlowHint: (hint: { path?: string; message: string }) => void;
  run: () => Promise<T>;
}): Promise<T> {
  const platform = opts.platform ?? process.platform;
  if (platform !== "darwin") {
    return opts.run();
  }
  const shouldArmTimer =
    opts.alwaysArmOnDarwin === true || isMacTccProtectedPath(opts.targetPath, opts.homeDir, platform);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TCC_SLOW_MS;
  let hintSent = false;
  const emitHint = () => {
    if (hintSent) return;
    hintSent = true;
    opts.onSlowHint({
      ...(opts.targetPath ? { path: opts.targetPath } : {}),
      message: TCC_SLOW_HINT_MESSAGE,
    });
  };
  const timer = shouldArmTimer ? setTimeout(emitHint, timeoutMs) : undefined;
  try {
    return await opts.run();
  } catch (err) {
    if (isPermissionError(err)) {
      emitHint();
    }
    throw err;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
