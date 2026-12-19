/**
 * Single source of truth for normalizing scheduled/background task exit codes
 * and status strings across platforms (F-083).
 *
 * Pure data + pure functions only (L0 — no node:fs or runtime side effects).
 */
export type NormalizedTaskStatusKind = "running" | "ok" | "idle" | "disabled" | "failed";
export type NormalizedTaskTone = "ok" | "idle" | "bad";

export interface TaskExitStatusInput {
  id?: string | null;
  source?: string | null;
  kind?: string | null;
  lastStatus?: string | null;
  lastExitCode?: number | null;
  exitCode?: number | null;
  failed?: boolean | null;
  enabled?: boolean | null;
}

export interface NormalizedTaskExitStatus {
  status: NormalizedTaskStatusKind;
  failed: boolean;
  label: string;
  tone: NormalizedTaskTone;
  exitCode: number | null;
}

const WINDOWS_NON_ERROR_EXIT_CODES = new Set([0, 267009, 267011, 267014]);
// macOS launchd stops background/periodic agents cleanly with SIGTERM (15 / -15).
const LAUNCHD_BENIGN_EXIT_CODES = new Set([0, 15, -15]);

function looseStatusText(value: unknown): string {
  return typeof value === "string" ? value.trim() : typeof value === "number" || typeof value === "boolean" ? String(value) : "";
}

function hasRuntimeErrorText(statusStr: string): boolean {
  if (!statusStr) return false;
  if (/^PID\s+\S+\s*\/\s*LastExitStatus\s+\S+$/i.test(statusStr)) return false;
  return /(?:^|\b)(?:fail|failed|error|dead|timeout|crash|exception)\b|失败|错误|崩溃|异常/i.test(statusStr);
}

export function normalizeTaskExitStatus(input: TaskExitStatusInput): NormalizedTaskExitStatus {
  if (input.enabled === false) {
    return { status: "disabled", failed: false, label: "已停用", tone: "idle", exitCode: null };
  }
  if (input.id === "cron:unavailable") {
    return { status: "failed", failed: true, label: "调度不可用", tone: "bad", exitCode: null };
  }

  const source = (input.source ?? input.kind ?? "").trim().toLowerCase();
  const statusStr = looseStatusText(input.lastStatus);
  const rawExit = input.lastExitCode ?? input.exitCode;
  const directExit =
    typeof rawExit === "number" && Number.isFinite(rawExit)
      ? rawExit
      : /^-?\d+$/.test(statusStr)
        ? Number(statusStr)
        : null;

  const launchd = /^PID\s+(\S+)\s*\/\s*LastExitStatus\s+(\S+)$/i.exec(statusStr);
  if (launchd) {
    const [, pid, exitRaw] = launchd;
    if (/^[1-9]\d*$/.test(pid)) {
      return { status: "running", failed: false, label: "运行中", tone: "ok", exitCode: null };
    }
    if (/^-?\d+$/.test(exitRaw)) {
      const code = Number(exitRaw);
      if (code === 0) {
        return { status: "ok", failed: false, label: "上次正常", tone: "ok", exitCode: 0 };
      }
      if (LAUNCHD_BENIGN_EXIT_CODES.has(code)) {
        return { status: "idle", failed: false, label: "等待触发", tone: "idle", exitCode: code };
      }
      return { status: "failed", failed: true, label: `上次异常（退出码 ${code}）`, tone: "bad", exitCode: code };
    }
    if (exitRaw === "-" && input.failed !== true) {
      return { status: "idle", failed: false, label: "等待触发", tone: "idle", exitCode: null };
    }
    if (input.failed !== true) {
      return { status: "failed", failed: true, label: `上次异常（退出码 ${exitRaw}）`, tone: "bad", exitCode: null };
    }
  }

  // Evaluate explicit benign launchd exit codes (0, 15, -15) before honoring stale upstream `failed: true` (F-083).
  if (source === "launchd" && directExit != null && !hasRuntimeErrorText(statusStr)) {
    if (directExit === 0) return { status: "ok", failed: false, label: "上次正常", tone: "ok", exitCode: 0 };
    if (LAUNCHD_BENIGN_EXIT_CODES.has(directExit)) {
      return { status: "idle", failed: false, label: "等待触发", tone: "idle", exitCode: directExit };
    }
    return {
      status: "failed",
      failed: true,
      label: `上次异常（退出码 ${directExit}）`,
      tone: "bad",
      exitCode: directExit,
    };
  }

  if (input.failed === true) {
    return {
      status: "failed",
      failed: true,
      label: rawExit != null ? `上次异常（退出码 ${rawExit}）` : "上次失败",
      tone: "bad",
      exitCode: rawExit ?? null,
    };
  }

  // Explicit boolean `failed === false` overrides raw numeric hints when not actively running.
  if (input.failed === false) {
    if ((!source || source === "launchd") && /^PID\s+([1-9]\d*)\b/i.test(statusStr)) {
      return { status: "running", failed: false, label: "运行中", tone: "ok", exitCode: rawExit ?? null };
    }
    return { status: "ok", failed: false, label: "正常", tone: "ok", exitCode: rawExit ?? null };
  }

  if (directExit != null && (source === "windows-task" || !source)) {
    if (directExit === 0) return { status: "ok", failed: false, label: "上次成功", tone: "ok", exitCode: 0 };
    if (directExit === 267009) return { status: "running", failed: false, label: "运行中", tone: "ok", exitCode: directExit };
    if (directExit === 267011) return { status: "idle", failed: false, label: "尚未运行", tone: "idle", exitCode: directExit };
    if (directExit === 267014) return { status: "idle", failed: false, label: "已终止", tone: "idle", exitCode: directExit };
    if (!WINDOWS_NON_ERROR_EXIT_CODES.has(directExit)) {
      return {
        status: "failed",
        failed: true,
        label: `失败（退出码 ${directExit}）`,
        tone: "bad",
        exitCode: directExit,
      };
    }
  }

  if (directExit != null) {
    if (directExit === 0) return { status: "ok", failed: false, label: "上次成功", tone: "ok", exitCode: 0 };
    return {
      status: "failed",
      failed: true,
      label: `失败（退出码 ${directExit}）`,
      tone: "bad",
      exitCode: directExit,
    };
  }

  if (!statusStr) {
    return { status: "idle", failed: false, label: "尚未执行", tone: "idle", exitCode: null };
  }
  if (/^(0|ok|success|succeeded|成功|完成|active|exited 0)$/i.test(statusStr)) {
    return { status: "ok", failed: false, label: "上次成功", tone: "ok", exitCode: 0 };
  }
  if (/^(running|正在运行)$/i.test(statusStr)) {
    return { status: "running", failed: false, label: "运行中", tone: "ok", exitCode: null };
  }
  if (/^(就绪|ready)$/i.test(statusStr)) {
    return { status: "idle", failed: false, label: "等待调度", tone: "idle", exitCode: null };
  }
  if (/^(queued|排队中)$/i.test(statusStr)) {
    return { status: "idle", failed: false, label: "排队中", tone: "idle", exitCode: null };
  }
  if (/^(never|尚未执行)$/i.test(statusStr)) {
    return { status: "idle", failed: false, label: "尚未执行", tone: "idle", exitCode: null };
  }
  if (/^(disabled|已禁用|已停用)$/i.test(statusStr)) {
    return { status: "disabled", failed: false, label: "已停用", tone: "idle", exitCode: null };
  }
  if (["failed", "error", "dead", "timeout"].includes(statusStr.toLowerCase()) || /fail|error|失败|错误|dead|timeout/i.test(statusStr)) {
    return { status: "failed", failed: true, label: "上次失败", tone: "bad", exitCode: null };
  }
  return { status: "idle", failed: false, label: statusStr, tone: "idle", exitCode: null };
}
