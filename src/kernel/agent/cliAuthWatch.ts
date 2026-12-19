import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { createModuleStorage } from "../../infra/gateway/moduleStorage";
import type { ClaudeStatus } from "../../shared/protocol";
import { redactSecrets } from "../../shared/redaction";
import { detectOmpBinary, detectOpenCodeBinary, type Entry } from "../acpEntries";
import { computeAlertFingerprint, type ObservedNodeAlert } from "../alerts/alertStateStore";
import { detectClaudeBinary, probeClaudeAuth } from "../claudeAdapter";
import { isReadOnlyMachine } from "../config";
import type { EventBus } from "../eventBus";
import { ompDefault, ompEnvironment, ompProfiles } from "./officialAccountCli";

export type ExecFileLike = (
  file: string,
  args: readonly string[],
  options: { env?: NodeJS.ProcessEnv; timeout?: number; maxBuffer?: number; windowsHide?: boolean },
) => Promise<{ stdout: string; stderr: string }>;

const execFileAsync = promisify(execFile);

export type DirectCliAuthEntryId = "claude" | "opencode" | "omp";

const CLI_AUTH_HISTORY_FILE = "cli-auth-history.json";
const OMP_PROFILE_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

const CLAUDE_OFFICIAL_LOGIN_COMMAND = "claude auth login";

const AUTH_EXPIRED_RE =
  /invalid_grant|token[\s_-]*(?:expired|revoked|invalid)|refresh[\s_-]*token[\s_-]*(?:expired|revoked|invalid)|auth[\s_-]*expired|session[\s_-]*expired|not\s+logged\s+in|please\s+run[^\n]*login|re-?authenticate|re-?login|needs?[_-\s]*(?:auth|login)|authorization\s+required|\b401\b|unauthorized|登录(?:已)?(?:过期|失效)|凭[证据](?:已)?(?:过期|失效)|授权(?:已)?(?:过期|失效)|重新登录/i;

const OPENCODE_AUTH_EXPIRED_RE =
  /invalid_grant|token[\s_-]*(?:expired|revoked)|refresh[\s_-]*token[\s_-]*(?:expired|revoked|invalid)|auth[\s_-]*expired|session[\s_-]*expired|unauthorized|\b401\b|re-?authenticate|re-?login|not\s+logged\s+in|please\s+run[^\n]*login|needs?[_-\s]*(?:auth|login)|authorization\s+required|登录(?:已)?(?:过期|失效)|凭[证据](?:已)?(?:过期|失效)|授权(?:已)?(?:过期|失效)|重新登录/i;

const OPENCODE_EXPLICIT_STATUS_EXPIRED_RE = /^(?:expired|token_expired|auth_expired|revoked|unauthorized)$/i;

const TRANSIENT_PROBE_FAILURE_RE =
  /timeout|timed?\s*out|ETIMEDOUT|ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|EPIPE|ENOENT|EACCES|\bnetwork\b|socket\s+hang\s+up|fetch\s+failed|bad\s+gateway|service\s+unavailable|gateway\s+timeout|\b(?:502|503|504)\b|spawn\s|响应超时|连接超时|网络(?:异常|错误|超时)|无法确认/i;

const CliAuthHistorySchema = z.object({
  version: z.literal(1).default(1),
  claude: z.boolean().default(false),
  opencodeOAuth: z.boolean().default(false),
  ompProfiles: z.record(z.string(), z.boolean()).default({}),
});
type CliAuthHistory = z.infer<typeof CliAuthHistorySchema>;

export interface CliAuthExpiredSignal {
  detail: string;
  profile?: string | null;
  provider?: string | null;
  at: number;
}

const OPENCODE_PROVIDER_SCOPE_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const OPENCODE_GLOBAL_SIGNAL_KEY = "__global__";

function normalizeProviderScope(raw?: string | null): string | null {
  if (typeof raw !== "string") return null;
  const normalized = raw.trim().toLowerCase();
  return OPENCODE_PROVIDER_SCOPE_RE.test(normalized) ? normalized : null;
}

interface RuntimeExpiredSignal {
  detail: string;
  profile?: string | null;
  provider?: string | null;
  at: number;
}

export interface CliAuthWatcherDeps {
  dir: string;
  nodeId: string;
  bus?: Pick<EventBus, "emit">;
  getCatalog?: () => Map<string, Entry>;
  isClaudeOfficialStopped?: () => boolean;
  isClosing?: () => boolean;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  intervalMs?: number;
  probeClaudeAuthFn?: (bin: string) => Promise<ClaudeStatus>;
  detectClaudeBinaryFn?: () => string | undefined;
  detectOpenCodeBinaryFn?: (env: NodeJS.ProcessEnv, homeDir: string) => string | undefined;
  detectOmpBinaryFn?: (env: NodeJS.ProcessEnv, homeDir: string) => string | undefined;
  execFileImpl?: ExecFileLike;
}

export interface CliAuthWatcher {
  getCachedCliAuthAlerts(): ObservedNodeAlert[];
  getExpiredSignal(entryId: DirectCliAuthEntryId): CliAuthExpiredSignal | undefined;
  getExpiredSignals(entryId: DirectCliAuthEntryId): CliAuthExpiredSignal[];
  clearCliAuthExpiredSignal(
    entryId: DirectCliAuthEntryId,
    opts?: { provider?: string | null; profile?: string | null },
  ): void;
  refreshNow(): Promise<ObservedNodeAlert[]>;
  reportCliAuthExpiredSignal(
    entryId: DirectCliAuthEntryId,
    detail?: string,
    opts?: { profile?: string | null; provider?: string | null; triggerRecheck?: boolean },
  ): void;
  start(): void;
  dispose(): void;
}

const activeWatchersByDir = new Map<string, CliAuthWatcher>();

function normalizeEpochMs(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw < 1e11 ? Math.floor(raw * 1000) : Math.floor(raw);
  }
  if (typeof raw === "string" && raw.trim()) {
    const trimmed = raw.trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isFinite(num) && num > 0) return num < 1e11 ? Math.floor(num * 1000) : Math.floor(num);
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

export function isTransientProbeFailure(text: string | undefined | null): boolean {
  return Boolean(text && TRANSIENT_PROBE_FAILURE_RE.test(text));
}

function isTimeoutOrTransientError(err: unknown): boolean {
  if (!err) return false;
  const anyErr = err as { killed?: boolean; code?: string | number; signal?: string; status?: number; message?: string };
  if (anyErr.killed === true || anyErr.signal === "SIGTERM" || anyErr.signal === "SIGKILL") return true;
  if (
    anyErr.code === "ETIMEDOUT" ||
    anyErr.code === "ECONNREFUSED" ||
    anyErr.code === "ECONNRESET" ||
    anyErr.code === "ENOTFOUND" ||
    anyErr.code === "EAI_AGAIN" ||
    anyErr.code === "ENOENT" ||
    anyErr.code === "EACCES"
  ) {
    return true;
  }
  if (anyErr.status === 502 || anyErr.status === 503 || anyErr.status === 504) return true;
  return isTransientProbeFailure(extractExecOutputText(err));
}

function extractExecOutputText(err: unknown): string {
  if (!err || typeof err !== "object") return String(err ?? "");
  const anyErr = err as { stdout?: unknown; stderr?: unknown; message?: unknown };
  return [anyErr.stdout, anyErr.stderr, anyErr.message]
    .filter((v) => typeof v === "string" && v.trim())
    .join("\n");
}

function sanitizeDetailText(raw: string | undefined, fallback: string): string {
  const clean = redactSecrets((raw ?? "").trim()).replace(/\s+/g, " ").slice(0, 220);
  return clean || fallback;
}

function hasClaudeLocalHistoryOnDisk(homeDir: string): boolean {
  const credentialFiles = [
    path.join(homeDir, ".claude", ".credentials.json"),
    path.join(homeDir, ".claude", "credentials.json"),
    path.join(homeDir, ".claude", "auth.json"),
  ];
  for (const file of credentialFiles) {
    try {
      const st = fs.statSync(file);
      if (st.isFile() && st.size > 2) return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        console.warn("[cliAuthWatch] inspect claude credentials failed:", err);
      }
    }
  }
  const claudeConfigPath = path.join(homeDir, ".claude.json");
  try {
    if (fs.existsSync(claudeConfigPath)) {
      const parsed = JSON.parse(fs.readFileSync(claudeConfigPath, "utf8")) as Record<string, unknown>;
      if (parsed && typeof parsed === "object") {
        if (parsed.oauthAccount && typeof parsed.oauthAccount === "object") return true;
        if (parsed.hasCompletedOnboarding === true && typeof parsed.userID === "string") return true;
      }
    }
  } catch (err) {
    console.warn("[cliAuthWatch] parse .claude.json failed:", err);
  }
  return false;
}

function serializeAlertsSignature(alerts: Iterable<ObservedNodeAlert>): string {
  return [...alerts]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((a) => `${a.id}|${a.fingerprint}|${a.title}|${a.summary}`)
    .join("\n");
}

export function createCliAuthWatcher(deps: CliAuthWatcherDeps): CliAuthWatcher {
  const storage = createModuleStorage(deps.dir, "entries");
  const cachedAlerts = new Map<DirectCliAuthEntryId, ObservedNodeAlert>();
  const runtimeSignals = new Map<DirectCliAuthEntryId, RuntimeExpiredSignal>();
  const openCodeProviderSignals = new Map<string, RuntimeExpiredSignal>();
  const openCodeCliExpiredSignals = new Map<string, RuntimeExpiredSignal>();
  let periodicTimer: ReturnType<typeof setInterval> | undefined;
  let startupTimer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: Promise<ObservedNodeAlert[]> | undefined;
  let disposed = false;

  const isStoppedClaude = (): boolean => {
    try {
      return deps.isClaudeOfficialStopped?.() === true;
    } catch (err) {
      console.warn("[cliAuthWatch] read isClaudeOfficialStopped failed:", err);
      return false;
    }
  };

  const readOnly = (): boolean => isReadOnlyMachine(deps.dir);
  const autoProbeDisabled = (): boolean =>
    Boolean(process.env.VITEST) || process.env.SYN_V2_DISABLE_AUTO_PROBE === "1" || readOnly();

  const readHistory = (): CliAuthHistory => {
    try {
      return (
        storage.readJson(CLI_AUTH_HISTORY_FILE, CliAuthHistorySchema) ?? {
          version: 1,
          claude: false,
          opencodeOAuth: false,
          ompProfiles: {},
        }
      );
    } catch (err) {
      console.warn("[cliAuthWatch] read cli-auth-history.json failed:", err);
      return { version: 1, claude: false, opencodeOAuth: false, ompProfiles: {} };
    }
  };

  const writeHistory = (next: CliAuthHistory): void => {
    if (readOnly()) return;
    try {
      storage.ensure();
      storage.writeJson(CLI_AUTH_HISTORY_FILE, next);
    } catch (err) {
      console.warn("[cliAuthWatch] write cli-auth-history.json failed:", err);
    }
  };

  const runExec: ExecFileLike =
    deps.execFileImpl ?? ((file, args, options) => execFileAsync(file, [...args], options));

  const buildCliAlert = (input: {
    entryId: DirectCliAuthEntryId;
    cliName: string;
    title: string;
    summary: string;
    loginCommand: string;
    profile?: string | null;
    detail?: string;
  }): ObservedNodeAlert => {
    const id = `cli_auth:${input.entryId}`;
    return {
      id,
      nodeId: deps.nodeId,
      source: "cli_auth",
      severity: "critical",
      title: input.title,
      summary: input.summary,
      fingerprint: computeAlertFingerprint({
        source: "cli_auth",
        title: input.title,
        summary: `${input.entryId}:${input.loginCommand}`,
      }),
      payload: {
        kind: "cli_auth",
        entryId: input.entryId,
        cliName: input.cliName,
        loginCommand: input.loginCommand,
        ...(input.profile ? { profile: input.profile } : {}),
        ...(input.detail ? { detail: input.detail } : {}),
      },
    };
  };

  const emitIfChanged = (beforeSig: string) => {
    const afterSig = serializeAlertsSignature(cachedAlerts.values());
    if (beforeSig !== afterSig && !disposed && !deps.isClosing?.()) {
      deps.bus?.emit({ type: "alerts-updated", at: new Date().toISOString() });
    }
  };

  const resolveEnvAndHome = (entry?: Entry): { env: NodeJS.ProcessEnv; homeDir: string } => {
    const baseEnv = deps.env ?? process.env;
    const env = entry?.env ? { ...baseEnv, ...entry.env } : baseEnv;
    const homeDir = deps.homeDir ?? entry?.env?.HOME?.trim() ?? env.HOME?.trim() ?? os.homedir();
    return { env, homeDir };
  };

  async function probeClaude(history: CliAuthHistory): Promise<{ historyChanged: boolean }> {
    if (isStoppedClaude()) {
      runtimeSignals.delete("claude");
      cachedAlerts.delete("claude");
      return { historyChanged: false };
    }
    const claudeEntry = deps.getCatalog?.().get("claude");
    const detectFn = deps.detectClaudeBinaryFn ?? detectClaudeBinary;
    const bin = claudeEntry?.installed ? claudeEntry.command : detectFn();
    if (!bin) {
      cachedAlerts.delete("claude");
      return { historyChanged: false };
    }
    const { homeDir } = resolveEnvAndHome(claudeEntry);
    const probeFn = deps.probeClaudeAuthFn ?? ((b: string) => probeClaudeAuth(b));
    let status: ClaudeStatus;
    try {
      status = await probeFn(bin);
    } catch (err) {
      if (isTimeoutOrTransientError(err)) {
        return { historyChanged: false };
      }
      const out = extractExecOutputText(err);
      if (!AUTH_EXPIRED_RE.test(out)) {
        return { historyChanged: false };
      }
      status = { installed: true, binaryPath: bin, loggedIn: false, mode: "structured" };
    }

    if (status.installed === false) {
      cachedAlerts.delete("claude");
      return { historyChanged: false };
    }

    if (status.error) {
      if (isTransientProbeFailure(status.error) || !AUTH_EXPIRED_RE.test(status.error)) {
        return { historyChanged: false };
      }
    }

    if (status.loggedIn) {
      runtimeSignals.delete("claude");
      cachedAlerts.delete("claude");
      if (!history.claude) {
        history.claude = true;
        return { historyChanged: true };
      }
      return { historyChanged: false };
    }

    const runtimeSignal = runtimeSignals.get("claude");
    const hadHistory =
      history.claude ||
      claudeEntry?.authState === "ready" ||
      Boolean(runtimeSignal) ||
      hasClaudeLocalHistoryOnDisk(homeDir);
    if (!hadHistory) {
      cachedAlerts.delete("claude");
      return { historyChanged: false };
    }

    const detail = runtimeSignal?.detail;
    cachedAlerts.set(
      "claude",
      buildCliAlert({
        entryId: "claude",
        cliName: "Claude CLI",
        title: "Claude CLI 登录已过期",
        summary: detail || "Claude 官方 CLI 登录凭证已失效，直连对话暂不可用，请启动终端重新登录。",
        loginCommand: CLAUDE_OFFICIAL_LOGIN_COMMAND,
        detail,
      }),
    );
    return { historyChanged: false };
  }

  const collectOpenCodeExpiredSignals = (): CliAuthExpiredSignal[] => {
    const merged = new Map<string, RuntimeExpiredSignal>();
    for (const [k, v] of openCodeCliExpiredSignals.entries()) merged.set(k, v);
    for (const [k, v] of openCodeProviderSignals.entries()) merged.set(k, v);
    return [...merged.values()].map((sig) => ({ ...sig }));
  };

  const syncOpenCodeAlertState = (): void => {
    const runtimeList = [...openCodeProviderSignals.values()];
    if (runtimeList.length > 0) {
      const combinedRuntimeDetail = [...new Set(runtimeList.map((s) => s.detail))].join("；");
      runtimeSignals.set("opencode", {
        detail: combinedRuntimeDetail,
        provider: runtimeList.length === 1 ? (runtimeList[0]?.provider ?? null) : null,
        at: Math.max(...runtimeList.map((s) => s.at)),
      });
    } else {
      runtimeSignals.delete("opencode");
    }

    const merged = collectOpenCodeExpiredSignals();
    if (merged.length === 0) {
      cachedAlerts.delete("opencode");
      return;
    }
    const summaryDetail = [...new Set(merged.map((s) => s.detail))].join("；");
    cachedAlerts.set(
      "opencode",
      buildCliAlert({
        entryId: "opencode",
        cliName: "OpenCode CLI",
        title: "OpenCode CLI 外部账号授权已过期",
        summary: summaryDetail,
        loginCommand: "opencode auth login",
        detail: summaryDetail,
      }),
    );
  };

  async function probeOpenCode(history: CliAuthHistory, now: number): Promise<{ historyChanged: boolean }> {
    const ocEntry = deps.getCatalog?.().get("opencode");
    const { env, homeDir } = resolveEnvAndHome(ocEntry);
    const detectFn = deps.detectOpenCodeBinaryFn ?? detectOpenCodeBinary;
    const bin = ocEntry?.installed ? ocEntry.command : detectFn(env, homeDir);
    if (!bin) {
      openCodeCliExpiredSignals.clear();
      if (openCodeProviderSignals.size === 0) cachedAlerts.delete("opencode");
      return { historyChanged: false };
    }

    let historyChanged = false;
    let cliHasOAuth = false;
    let cliHasStoredOAuth = false;
    const nextCliExpired = new Map<string, RuntimeExpiredSignal>();
    let cliTransientFailure = false;

    try {
      const authRes = await runExec(bin, ["auth", "list", "--format", "json"], {
        env,
        timeout: 4000,
        maxBuffer: 256 * 1024,
        windowsHide: true,
      }).catch(async (firstErr) => {
        if (isTimeoutOrTransientError(firstErr)) throw firstErr;
        return runExec(bin, ["auth", "list"], {
          env,
          timeout: 4000,
          maxBuffer: 256 * 1024,
          windowsHide: true,
        });
      });
      const stdout = authRes.stdout.trim();
      const combined = `${authRes.stdout}\n${authRes.stderr}`;
      if (stdout.startsWith("[")) {
        const parsed = JSON.parse(stdout) as Array<{
          id?: string;
          name?: string;
          connections?: Array<Record<string, unknown>>;
        }>;
        for (const integration of Array.isArray(parsed) ? parsed : []) {
          const providerScope = normalizeProviderScope(integration?.id);
          const providerLabel = String(integration?.name || integration?.id || "外部供应商");
          for (const conn of Array.isArray(integration?.connections) ? integration.connections : []) {
            const method = String(conn.method ?? conn.type ?? "").toLowerCase();
            if (method !== "oauth") continue;
            cliHasOAuth = true;
            const statusStr = [conn.status, conn.state, conn.error, conn.detail]
              .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
              .join(" ");
            if (isTransientProbeFailure(statusStr)) {
              cliTransientFailure = true;
              continue;
            }
            const expMs = normalizeEpochMs(conn.expiresAt ?? conn.expires);
            const hasExplicitAuthExpiry =
              conn.expired === true ||
              conn.authExpired === true ||
              (statusStr.length > 0 &&
                (OPENCODE_AUTH_EXPIRED_RE.test(statusStr) ||
                  OPENCODE_EXPLICIT_STATUS_EXPIRED_RE.test(statusStr.trim()))) ||
              (expMs !== null &&
                expMs <= now &&
                conn.refreshFailed === true &&
                statusStr.length > 0 &&
                OPENCODE_AUTH_EXPIRED_RE.test(statusStr));
            if (hasExplicitAuthExpiry) {
              const key = providerScope ?? OPENCODE_GLOBAL_SIGNAL_KEY;
              if (!nextCliExpired.has(key)) {
                nextCliExpired.set(key, {
                  detail: `${providerLabel} OAuth 授权已失效，请重新执行 opencode auth login`,
                  provider: providerScope,
                  at: now,
                });
              }
            } else {
              cliHasStoredOAuth = true;
            }
          }
        }
        if (!cliHasStoredOAuth && isTransientProbeFailure(combined)) {
          cliTransientFailure = true;
        }
      } else {
        if (isTransientProbeFailure(combined)) {
          cliTransientFailure = true;
        } else {
          for (const rawLine of combined.split(/\r?\n/)) {
            const line = rawLine.trim();
            if (!line || !/\boauth\b/i.test(line)) continue;
            cliHasOAuth = true;
            if (isTransientProbeFailure(line)) {
              cliTransientFailure = true;
              continue;
            }
            if (OPENCODE_AUTH_EXPIRED_RE.test(line) || /\b(?:token_expired|auth_expired|revoked)\b/i.test(line)) {
              if (!nextCliExpired.has(OPENCODE_GLOBAL_SIGNAL_KEY)) {
                nextCliExpired.set(OPENCODE_GLOBAL_SIGNAL_KEY, {
                  detail: `OpenCode OAuth 授权已过期（${sanitizeDetailText(line, "请重新登录")}）`,
                  provider: null,
                  at: now,
                });
              }
            } else {
              cliHasStoredOAuth = true;
            }
          }
        }
      }
    } catch (err) {
      if (isTimeoutOrTransientError(err)) {
        cliTransientFailure = true;
      } else {
        const out = extractExecOutputText(err);
        if (history.opencodeOAuth && OPENCODE_AUTH_EXPIRED_RE.test(out)) {
          nextCliExpired.set(OPENCODE_GLOBAL_SIGNAL_KEY, {
            detail: sanitizeDetailText(out, "OpenCode OAuth 刷新失败，请重新登录"),
            provider: null,
            at: now,
          });
        }
      }
    }

    if (cliHasOAuth && !history.opencodeOAuth) {
      history.opencodeOAuth = true;
      historyChanged = true;
    }

    const hasRuntimeSignals = openCodeProviderSignals.size > 0;
    const everConfiguredOAuth = cliHasOAuth || hasRuntimeSignals;

    if (!everConfiguredOAuth) {
      openCodeCliExpiredSignals.clear();
      cachedAlerts.delete("opencode");
      return { historyChanged };
    }

    if (cliTransientFailure && nextCliExpired.size === 0 && !hasRuntimeSignals) {
      return { historyChanged };
    }

    // `opencode auth list` only proves credentials are stored on disk, not that OAuth tokens are still valid.
    // Never auto-clear runtime provider expiry signals based on `opencode auth list` output; clear only via explicit re-login/removal for that provider.
    openCodeCliExpiredSignals.clear();
    for (const [k, v] of nextCliExpired.entries()) {
      openCodeCliExpiredSignals.set(k, v);
    }
    syncOpenCodeAlertState();
    return { historyChanged };
  }

  async function probeOmp(history: CliAuthHistory): Promise<{ historyChanged: boolean }> {
    const catalogEntry = deps.getCatalog?.().get("omp");
    const { env, homeDir } = resolveEnvAndHome(catalogEntry);
    const detectFn = deps.detectOmpBinaryFn ?? detectOmpBinary;
    const bin = catalogEntry?.installed ? catalogEntry.command : detectFn(env, homeDir);
    if (!bin) {
      cachedAlerts.delete("omp");
      return { historyChanged: false };
    }

    const syntheticEntry: Entry = catalogEntry ?? {
      id: "omp",
      label: "OMP",
      command: bin,
      installed: true,
      env: { HOME: homeDir },
      capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
      models: [],
    };

    let profiles: (string | null)[] = [null];
    try {
      profiles = ompProfiles(syntheticEntry);
    } catch (err) {
      console.warn("[cliAuthWatch] list omp profiles failed:", err);
      return { historyChanged: false };
    }

    let preferredProfile: string | null = null;
    try {
      preferredProfile = ompDefault(deps.dir);
    } catch (err) {
      console.warn("[cliAuthWatch] read omp default profile failed:", err);
    }

    const orderedProfiles = [
      ...(profiles.includes(preferredProfile) ? [preferredProfile] : []),
      ...profiles.filter((p) => p !== preferredProfile),
    ];

    const hasNamedProfiles = orderedProfiles.some((p) => p !== null);
    const hasDefaultAgentDir = fs.existsSync(path.join(homeDir, ".omp", "agent"));
    const hadAnyHistory = Object.values(history.ompProfiles).some(Boolean);
    const runtimeSignal = runtimeSignals.get("omp");

    if (!hasNamedProfiles && !hasDefaultAgentDir && !hadAnyHistory && !runtimeSignal) {
      cachedAlerts.delete("omp");
      return { historyChanged: false };
    }

    let historyChanged = false;
    let foundExpired: { profile: string | null; detail: string } | undefined;
    let anyTransientError = false;
    let anyHealthyAccount = false;

    for (const profile of orderedProfiles) {
      const profileKey = profile ?? "__default__";
      const hadProfileHistory = history.ompProfiles[profileKey] === true;
      if (profile === null && !hasDefaultAgentDir && !hadProfileHistory && hasNamedProfiles && preferredProfile !== null) {
        continue;
      }
      try {
        const res = await runExec(bin, ["usage", "accounts", "--json", "--no-extensions"], {
          env: { ...env, ...ompEnvironment(profile) },
          timeout: 5000,
          maxBuffer: 256 * 1024,
          windowsHide: true,
        });
        const rawCombined = [res.stdout, res.stderr]
          .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
          .join("\n");
        let parsed: {
          accounts?: Array<Record<string, unknown>>;
          error?: unknown;
          detail?: unknown;
          message?: unknown;
        } = {};
        try {
          parsed = JSON.parse(res.stdout.trim() || "{}") as typeof parsed;
        } catch (parseErr) {
          void parseErr;
          if (isTransientProbeFailure(rawCombined)) {
            anyTransientError = true;
            continue;
          }
          if (AUTH_EXPIRED_RE.test(rawCombined)) {
            foundExpired ??= {
              profile,
              detail: sanitizeDetailText(rawCombined, "OMP CLI 账号鉴权已失效，请重新登录。"),
            };
          } else {
            anyTransientError = true;
          }
          continue;
        }

        const accounts = Array.isArray(parsed.accounts) ? parsed.accounts : [];
        const topErr = [parsed.error, parsed.detail, parsed.message, res.stderr]
          .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
          .join(" ");

        if (isTransientProbeFailure(topErr) || (accounts.length === 0 && isTransientProbeFailure(rawCombined))) {
          anyTransientError = true;
          continue;
        }

        let accountTransient = false;
        const expiredAcc = accounts.find((acc) => {
          const accStatus = [acc.status, acc.state, acc.error, acc.detail]
            .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
            .join(" ");
          if (isTransientProbeFailure(accStatus)) {
            accountTransient = true;
            return false;
          }
          return (
            acc.expired === true ||
            acc.authExpired === true ||
            (accStatus.length > 0 &&
              (AUTH_EXPIRED_RE.test(accStatus) ||
                /^(?:expired|token_expired|auth_expired|revoked|unauthorized|needs_auth|needs_login)$/i.test(
                  accStatus.trim(),
                )))
          );
        });

        if (expiredAcc) {
          const provider = typeof expiredAcc.provider === "string" ? expiredAcc.provider : "OMP";
          foundExpired ??= {
            profile,
            detail: `${provider} 账号登录凭证已过期，请重新登录 OMP CLI。`,
          };
        } else if (accountTransient) {
          anyTransientError = true;
        } else if (accounts.length > 0) {
          anyHealthyAccount = true;
          if (!history.ompProfiles[profileKey]) {
            history.ompProfiles[profileKey] = true;
            historyChanged = true;
          }
        } else if (topErr) {
          if (AUTH_EXPIRED_RE.test(topErr)) {
            foundExpired ??= {
              profile,
              detail: sanitizeDetailText(topErr, "OMP CLI 登录凭证已过期，请重新登录。"),
            };
          } else {
            anyTransientError = true;
          }
        } else if (hadProfileHistory) {
          foundExpired ??= {
            profile,
            detail: "OMP CLI 原有绑定账号已失效或登出，请重新登录。",
          };
        }
      } catch (err) {
        if (isTimeoutOrTransientError(err)) {
          anyTransientError = true;
          continue;
        }
        const out = extractExecOutputText(err);
        if (AUTH_EXPIRED_RE.test(out)) {
          foundExpired ??= {
            profile,
            detail: sanitizeDetailText(out, "OMP CLI 账号鉴权已失效，请重新登录。"),
          };
        }
      }
    }

    if (!foundExpired && runtimeSignal && !anyHealthyAccount) {
      foundExpired = {
        profile: runtimeSignal.profile ?? preferredProfile,
        detail: runtimeSignal.detail,
      };
    }

    if (!foundExpired) {
      if (anyTransientError && !anyHealthyAccount) {
        return { historyChanged };
      }
      runtimeSignals.delete("omp");
      cachedAlerts.delete("omp");
      return { historyChanged };
    }

    const validProfile =
      foundExpired.profile && OMP_PROFILE_RE.test(foundExpired.profile) ? foundExpired.profile : null;
    const loginCommand = validProfile ? `omp --profile ${validProfile} login` : "omp login";
    cachedAlerts.set(
      "omp",
      buildCliAlert({
        entryId: "omp",
        cliName: "OMP CLI",
        title: validProfile ? `OMP CLI（${validProfile}）登录已过期` : "OMP CLI 登录已过期",
        summary: foundExpired.detail,
        loginCommand,
        profile: validProfile,
        detail: foundExpired.detail,
      }),
    );
    return { historyChanged };
  }

  function getCachedCliAuthAlerts(): ObservedNodeAlert[] {
    const out: ObservedNodeAlert[] = [];
    for (const [entryId, alert] of cachedAlerts.entries()) {
      if (entryId === "claude" && isStoppedClaude()) continue;
      out.push(alert);
    }
    return out;
  }

  function refreshNow(): Promise<ObservedNodeAlert[]> {
    if (disposed || deps.isClosing?.()) return Promise.resolve(getCachedCliAuthAlerts());
    if (inFlight) return inFlight;
    inFlight = (async () => {
      const beforeSig = serializeAlertsSignature(cachedAlerts.values());
      const history = readHistory();
      const now = Date.now();
      const [cRes, oRes, mRes] = await Promise.all([
        probeClaude(history),
        probeOpenCode(history, now),
        probeOmp(history),
      ]);
      if (cRes.historyChanged || oRes.historyChanged || mRes.historyChanged) {
        writeHistory(history);
      }
      emitIfChanged(beforeSig);
      return getCachedCliAuthAlerts();
    })().finally(() => {
      inFlight = undefined;
    });
    return inFlight;
  }

  function reportCliAuthExpiredSignal(
    entryId: DirectCliAuthEntryId,
    detail?: string,
    opts?: { profile?: string | null; provider?: string | null; triggerRecheck?: boolean },
  ): void {
    if (disposed || deps.isClosing?.()) return;
    if (entryId === "claude" && isStoppedClaude()) return;

    const beforeSig = serializeAlertsSignature(cachedAlerts.values());
    const cleanDetail = sanitizeDetailText(
      detail,
      entryId === "claude"
        ? "Claude 官方 CLI 登录凭证已失效，请启动终端重新登录。"
        : entryId === "opencode"
          ? "OpenCode 外部 OAuth 凭证已过期，请重新登录。"
          : "OMP CLI 账号鉴权已失效，请重新登录。",
    );
    const validProfile = opts?.profile && OMP_PROFILE_RE.test(opts.profile) ? opts.profile : null;
    const providerScope = entryId === "opencode" ? normalizeProviderScope(opts?.provider) : null;

    if (entryId === "claude") {
      runtimeSignals.set("claude", { detail: cleanDetail, profile: null, at: Date.now() });
      cachedAlerts.set(
        "claude",
        buildCliAlert({
          entryId: "claude",
          cliName: "Claude CLI",
          title: "Claude CLI 登录已过期",
          summary: cleanDetail,
          loginCommand: CLAUDE_OFFICIAL_LOGIN_COMMAND,
          detail: cleanDetail,
        }),
      );
    } else if (entryId === "opencode") {
      openCodeProviderSignals.set(providerScope ?? OPENCODE_GLOBAL_SIGNAL_KEY, {
        detail: cleanDetail,
        provider: providerScope,
        at: Date.now(),
      });
      syncOpenCodeAlertState();
    } else if (entryId === "omp") {
      runtimeSignals.set("omp", { detail: cleanDetail, profile: validProfile, at: Date.now() });
      const loginCommand = validProfile ? `omp --profile ${validProfile} login` : "omp login";
      cachedAlerts.set(
        "omp",
        buildCliAlert({
          entryId: "omp",
          cliName: "OMP CLI",
          title: validProfile ? `OMP CLI（${validProfile}）登录已过期` : "OMP CLI 登录已过期",
          summary: cleanDetail,
          loginCommand,
          profile: validProfile,
          detail: cleanDetail,
        }),
      );
    }
    emitIfChanged(beforeSig);

    if (opts?.triggerRecheck ?? !autoProbeDisabled()) {
      void refreshNow().catch((err) => {
        console.warn("[cliAuthWatch] async recheck after signal failed:", err);
      });
    }
  }

  function start(): void {
    if (disposed || autoProbeDisabled() || periodicTimer) return;
    const intervalMs = deps.intervalMs ?? 5 * 60 * 1000;
    startupTimer = setTimeout(() => {
      startupTimer = undefined;
      if (!disposed && !deps.isClosing?.() && !readOnly()) {
        void refreshNow().catch((err) => {
          console.warn("[cliAuthWatch] initial probe failed:", err);
        });
      }
    }, 6_000);
    startupTimer.unref?.();

    periodicTimer = setInterval(() => {
      if (disposed || deps.isClosing?.() || readOnly()) return;
      void refreshNow().catch((err) => {
        console.warn("[cliAuthWatch] periodic probe failed:", err);
      });
    }, intervalMs);
    periodicTimer.unref?.();
  }

  function dispose(): void {
    disposed = true;
    if (startupTimer) {
      clearTimeout(startupTimer);
      startupTimer = undefined;
    }
    if (periodicTimer) {
      clearInterval(periodicTimer);
      periodicTimer = undefined;
    }
    if (activeWatchersByDir.get(path.resolve(deps.dir)) === watcher) {
      activeWatchersByDir.delete(path.resolve(deps.dir));
    }
  }

  function getExpiredSignals(entryId: DirectCliAuthEntryId): CliAuthExpiredSignal[] {
    if (entryId === "opencode") {
      const scoped = collectOpenCodeExpiredSignals();
      if (scoped.length > 0) return scoped;
    }
    const runtime = runtimeSignals.get(entryId);
    if (runtime) return [{ ...runtime }];
    const alert = cachedAlerts.get(entryId);
    if (!alert) return [];
    const payload = (alert.payload ?? {}) as { detail?: unknown; profile?: unknown; provider?: unknown };
    return [
      {
        detail: typeof payload.detail === "string" && payload.detail.trim() ? payload.detail : alert.summary,
        profile: typeof payload.profile === "string" ? payload.profile : null,
        provider: typeof payload.provider === "string" ? payload.provider : null,
        at: Date.now(),
      },
    ];
  }

  function getExpiredSignal(entryId: DirectCliAuthEntryId): CliAuthExpiredSignal | undefined {
    return getExpiredSignals(entryId)[0];
  }

  function clearCliAuthExpiredSignal(
    entryId: DirectCliAuthEntryId,
    opts?: { provider?: string | null; profile?: string | null },
  ): void {
    const beforeSig = serializeAlertsSignature(cachedAlerts.values());
    if (entryId === "opencode") {
      const providerScope = normalizeProviderScope(opts?.provider);
      if (providerScope) {
        openCodeProviderSignals.delete(providerScope);
        openCodeCliExpiredSignals.delete(providerScope);
        const globalRuntime = openCodeProviderSignals.get(OPENCODE_GLOBAL_SIGNAL_KEY);
        if (globalRuntime && globalRuntime.detail.toLowerCase().includes(providerScope)) {
          openCodeProviderSignals.delete(OPENCODE_GLOBAL_SIGNAL_KEY);
        }
        const globalCli = openCodeCliExpiredSignals.get(OPENCODE_GLOBAL_SIGNAL_KEY);
        if (globalCli && globalCli.detail.toLowerCase().includes(providerScope)) {
          openCodeCliExpiredSignals.delete(OPENCODE_GLOBAL_SIGNAL_KEY);
        }
        syncOpenCodeAlertState();
      } else {
        openCodeProviderSignals.clear();
        openCodeCliExpiredSignals.clear();
        runtimeSignals.delete("opencode");
        cachedAlerts.delete("opencode");
      }
      emitIfChanged(beforeSig);
      return;
    }
    if (entryId === "omp" && opts?.profile !== undefined) {
      const current = runtimeSignals.get("omp");
      const alertProfile = ((cachedAlerts.get("omp")?.payload ?? {}) as { profile?: unknown }).profile;
      const currentProfile = current?.profile ?? (typeof alertProfile === "string" ? alertProfile : null);
      if (currentProfile !== null && currentProfile !== opts.profile) {
        return;
      }
    }
    runtimeSignals.delete(entryId);
    cachedAlerts.delete(entryId);
    emitIfChanged(beforeSig);
  }

  const watcher: CliAuthWatcher = {
    getCachedCliAuthAlerts,
    getExpiredSignal,
    getExpiredSignals,
    clearCliAuthExpiredSignal,
    refreshNow,
    reportCliAuthExpiredSignal,
    start,
    dispose,
  };
  activeWatchersByDir.set(path.resolve(deps.dir), watcher);
  return watcher;
}

export function getCliAuthExpiredSignals(
  entryId: DirectCliAuthEntryId,
  opts?: { dataDir?: string },
): CliAuthExpiredSignal[] {
  if (opts?.dataDir) {
    return activeWatchersByDir.get(path.resolve(opts.dataDir))?.getExpiredSignals(entryId) ?? [];
  }
  const collected: CliAuthExpiredSignal[] = [];
  for (const watcher of activeWatchersByDir.values()) {
    collected.push(...watcher.getExpiredSignals(entryId));
  }
  return collected;
}

export function getCliAuthExpiredSignal(
  entryId: DirectCliAuthEntryId,
  opts?: { dataDir?: string },
): CliAuthExpiredSignal | undefined {
  return getCliAuthExpiredSignals(entryId, opts)[0];
}

export function clearCliAuthExpiredSignal(
  entryId: DirectCliAuthEntryId,
  opts?: { dataDir?: string; provider?: string | null; profile?: string | null },
): void {
  if (opts?.dataDir) {
    activeWatchersByDir.get(path.resolve(opts.dataDir))?.clearCliAuthExpiredSignal(entryId, opts);
    return;
  }
  for (const watcher of activeWatchersByDir.values()) {
    watcher.clearCliAuthExpiredSignal(entryId, opts);
  }
}

export function reportCliAuthExpiredSignal(
  entryId: DirectCliAuthEntryId,
  detail?: string,
  opts?: { dataDir?: string; profile?: string | null; provider?: string | null; triggerRecheck?: boolean },
): void {
  if (opts?.dataDir) {
    activeWatchersByDir.get(path.resolve(opts.dataDir))?.reportCliAuthExpiredSignal(entryId, detail, opts);
    return;
  }
  for (const watcher of activeWatchersByDir.values()) {
    watcher.reportCliAuthExpiredSignal(entryId, detail, opts);
  }
}
