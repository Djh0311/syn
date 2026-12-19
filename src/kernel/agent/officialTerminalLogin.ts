import { spawn } from "node:child_process";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import os from "node:os";
import { stripVTControlCharacters } from "node:util";
import type { OfficialEntryId } from "../../shared/contracts/officialAccounts";
import {
  OfficialTerminalLoginCallbackRequest,
  OfficialTerminalLoginStartRequest,
  SafeOfficialLoginMethod,
  SafeOfficialLoginProvider,
  SafeOmpProfileName,
  type OfficialTerminalExpectedCallback,
  type OfficialTerminalLoginCallbackResponse,
  type OfficialTerminalLoginSessionView,
  type OfficialTerminalLoginStartResponse,
  type OfficialTerminalLoginStatus,
} from "../../shared/contracts/officialTerminalLogin";
import { redactSecrets } from "../../shared/redaction";
import type { Entry } from "../acpEntries";
import { httpError } from "../db";
import { spawnPty } from "../ptyDriver";
import { clearCliAuthExpiredSignal } from "./cliAuthWatch";
import { ompEnvironment } from "./officialAccountCli";

const DEFAULT_SESSION_TTL_MS = 10 * 60_000;
const FINISHED_SESSION_RETENTION_MS = 5 * 60_000;
const DEFAULT_START_WAIT_MS = 2_500;
const URL_STABILITY_WAIT_MS = 350;
const LOOPBACK_FORWARD_TIMEOUT_MS = 10_000;
const POST_CALLBACK_EXIT_WAIT_MS = 1_500;
const MAX_ACTIVE_SESSIONS = 8;
const MAX_RETAINED_SESSIONS = 64;
const MAX_OUTPUT_BUFFER_CHARS = 32_768;

const DEFAULT_OPENCODE_LOGIN_PROVIDER = "google-ai-plan";
const DEFAULT_OMP_LOGIN_PROVIDER = "google-ai-ultra";

const URL_CANDIDATE_RE = /https?:\/\/[^\s"'`<>)\]]+/gi;
const AUTH_URL_HINT_RE = /(?:oauth|authorize|\/auth\b|\/login\b|signin|device|accounts\.google\.com|auth\.openai\.com|claude\.ai)/i;
const LOCAL_SHORTCUT_LINE_RE = /local\s+shortcut|this\s+machine\s+only/i;
const OPENCODE_METHOD_PROMPT_RE = /select\s+login\s+method|pass\s+--method/i;
const DEVICE_CODE_RE = /(?:enter\s+code|user\s+code|verification\s+code|one-time\s+code|设备码|验证码)[^\n]{0,40}?\b([A-Z0-9]{4}-[A-Z0-9]{4})\b/i;

export interface OfficialTerminalLoginProcess {
  write?(data: string): void;
  kill(): Promise<void> | void;
}

export type OfficialTerminalLoginSpawn = (opts: {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  onData: (chunk: string) => void;
  onExit: (exitCode: number) => void;
}) => OfficialTerminalLoginProcess;

export interface OfficialTerminalLoginManagerDeps {
  machineId: string;
  dataDir: string;
  lookupEntry: (entryId: OfficialEntryId) => Entry;
  cwd?: string;
  ttlMs?: number;
  startWaitMs?: number;
  urlStabilityWaitMs?: number;
  fetchImpl?: typeof fetch;
  spawnImpl?: OfficialTerminalLoginSpawn;
  onCompleted?: (session: OfficialTerminalLoginSessionView) => void;
}

export interface OfficialTerminalLoginManager {
  start(rawInput: unknown): Promise<OfficialTerminalLoginStartResponse>;
  getSession(sessionId: string): OfficialTerminalLoginSessionView;
  submitCallback(sessionId: string, rawInput: unknown): Promise<OfficialTerminalLoginCallbackResponse>;
  cancel(sessionId: string): Promise<OfficialTerminalLoginSessionView>;
  dispose(): void;
}

interface InternalSession {
  sessionId: string;
  machineId: string;
  entryId: OfficialEntryId;
  profile: string | null;
  provider: string;
  method?: string;
  command: string;
  relayToken: string;
  status: OfficialTerminalLoginStatus;
  authUrl?: string;
  deviceCode?: string;
  expectedCallback?: OfficialTerminalExpectedCallback;
  createdAt: string;
  expiresAtMs: number;
  expiresAt: string;
  consumed: boolean;
  inFlight: boolean;
  message?: string;
  error?: string;
  outputBuffer: string;
  proc?: OfficialTerminalLoginProcess;
  ttlTimer?: ReturnType<typeof setTimeout>;
  urlStabilityTimer?: ReturnType<typeof setTimeout>;
  cleanupTimer?: ReturnType<typeof setTimeout>;
  authReadyResolvers: Array<() => void>;
  exitResolvers: Array<() => void>;
  exited: boolean;
}

function isActiveStatus(status: OfficialTerminalLoginStatus): boolean {
  return status === "starting" || status === "waiting_auth" || status === "callback_forwarded";
}

function safeTokenEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function sanitizeSafeErrorMessage(raw: string, fallback: string): string {
  const withoutQuery = raw.replace(/https?:\/\/[^\s"'`<>)\]]+/gi, "[url omitted]");
  const cleaned = redactSecrets(withoutQuery).replace(/\s+/g, " ").trim().slice(0, 200);
  return cleaned || fallback;
}

function trimTrailingPunctuation(raw: string): string {
  return raw.replace(/[.,;!?]+$/, "");
}

function parseLoopbackUrl(raw: string): { host: "127.0.0.1" | "localhost"; port: number; path: string } | undefined {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" || parsed.username || parsed.password) return undefined;
  if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") return undefined;
  if (!parsed.port || !/^\d+$/.test(parsed.port)) return undefined;
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  return {
    host: parsed.hostname,
    port,
    path: parsed.pathname || "/",
  };
}

export function parseExpectedCallbackFromAuthUrl(authUrl: string): OfficialTerminalExpectedCallback | undefined {
  let parsed: URL;
  try {
    parsed = new URL(authUrl);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) return undefined;
  const rawRedirect =
    parsed.searchParams.get("redirect_uri") ??
    parsed.searchParams.get("redirectUri") ??
    parsed.searchParams.get("callback") ??
    parsed.searchParams.get("callback_url");
  if (!rawRedirect) return undefined;
  const loopback = parseLoopbackUrl(rawRedirect);
  if (!loopback) return undefined;
  const state = parsed.searchParams.get("state")?.trim() || undefined;
  return {
    ...loopback,
    hasState: Boolean(state),
    ...(state ? { expectedState: state } : {}),
  };
}

function extractLineAt(text: string, index: number): string {
  const start = text.lastIndexOf("\n", index);
  const end = text.indexOf("\n", index);
  return text.slice(start < 0 ? 0 : start + 1, end < 0 ? text.length : end);
}

export function extractAuthSignalFromOutput(rawText: string): {
  authUrl?: string;
  expectedCallback?: OfficialTerminalExpectedCallback;
  urlTerminated: boolean;
  deviceCode?: string;
} {
  const plain = stripVTControlCharacters(rawText);
  let bestWithCb: {
    authUrl: string;
    expectedCallback: OfficialTerminalExpectedCallback;
    terminated: boolean;
  } | undefined;
  let bestHttpsFallback: { authUrl: string; terminated: boolean } | undefined;
  let fallbackLoopback: { expectedCallback: OfficialTerminalExpectedCallback; terminated: boolean } | undefined;

  for (const match of plain.matchAll(URL_CANDIDATE_RE)) {
    const rawCandidate = match[0];
    const startIdx = match.index ?? 0;
    const endIdx = startIdx + rawCandidate.length;
    const afterChar = plain[endIdx];
    const terminated = afterChar !== undefined && /\s/.test(afterChar);
    const candidate = trimTrailingPunctuation(rawCandidate);

    if (candidate.startsWith("https://")) {
      const cb = parseExpectedCallbackFromAuthUrl(candidate);
      if (cb) {
        const better =
          !bestWithCb ||
          (cb.hasState && !bestWithCb.expectedCallback.hasState) ||
          (cb.hasState === bestWithCb.expectedCallback.hasState && candidate.length >= bestWithCb.authUrl.length);
        if (better) {
          bestWithCb = { authUrl: candidate, expectedCallback: cb, terminated };
        }
      } else if (AUTH_URL_HINT_RE.test(candidate)) {
        if (!bestHttpsFallback || candidate.length >= bestHttpsFallback.authUrl.length) {
          bestHttpsFallback = { authUrl: candidate, terminated };
        }
      }
    } else if (candidate.startsWith("http://")) {
      const line = extractLineAt(plain, startIdx);
      if (LOCAL_SHORTCUT_LINE_RE.test(line)) continue;
      const loopback = parseLoopbackUrl(candidate);
      if (!loopback || loopback.path === "/launch") continue;
      if (!fallbackLoopback) {
        fallbackLoopback = {
          expectedCallback: { ...loopback, hasState: false },
          terminated,
        };
      }
    }
  }

  const deviceCode = DEVICE_CODE_RE.exec(plain)?.[1];
  if (bestWithCb) {
    return {
      authUrl: bestWithCb.authUrl,
      expectedCallback: bestWithCb.expectedCallback,
      urlTerminated: bestWithCb.terminated,
      ...(deviceCode ? { deviceCode } : {}),
    };
  }
  const authUrl = bestHttpsFallback?.authUrl;
  const expectedCallback = fallbackLoopback?.expectedCallback;
  const urlTerminated = bestHttpsFallback?.terminated ?? fallbackLoopback?.terminated ?? false;
  return {
    ...(authUrl ? { authUrl } : {}),
    ...(expectedCallback ? { expectedCallback } : {}),
    urlTerminated,
    ...(deviceCode ? { deviceCode } : {}),
  };
}

function buildWhitelistedCommand(
  entry: Entry,
  entryId: OfficialEntryId,
  profile?: string,
  provider?: string,
  method?: string,
): {
  args: string[];
  displayCommand: string;
  extraEnv: NodeJS.ProcessEnv;
  clearOmpProfileEnv: boolean;
  normalizedProfile: string | null;
  resolvedProvider: string;
  resolvedMethod?: string;
} {
  if (!entry.installed) {
    throw httpError(409, "当前节点尚未安装对应的官方 CLI");
  }
  if (entryId === "opencode") {
    if (profile) {
      throw httpError(400, "OpenCode 登录不支持指定 OMP profile 参数");
    }
    const resolvedProvider = provider
      ? SafeOfficialLoginProvider.parse(provider)
      : DEFAULT_OPENCODE_LOGIN_PROVIDER;
    const resolvedMethod = method ? SafeOfficialLoginMethod.parse(method) : undefined;
    return {
      args: resolvedMethod
        ? ["auth", "login", resolvedProvider, "--method", resolvedMethod]
        : ["auth", "login", resolvedProvider],
      displayCommand: resolvedMethod
        ? `opencode auth login ${resolvedProvider} --method ${resolvedMethod}`
        : `opencode auth login ${resolvedProvider}`,
      extraEnv: {},
      clearOmpProfileEnv: false,
      normalizedProfile: null,
      resolvedProvider,
      ...(resolvedMethod ? { resolvedMethod } : {}),
    };
  }
  if (method) {
    throw httpError(400, "OMP 登录不支持 --method 参数");
  }
  const resolvedProvider = provider
    ? SafeOfficialLoginProvider.parse(provider)
    : DEFAULT_OMP_LOGIN_PROVIDER;
  if (profile !== undefined) {
    const valid = SafeOmpProfileName.parse(profile);
    return {
      args: ["login", resolvedProvider],
      displayCommand: `omp --profile ${valid} login ${resolvedProvider}`,
      extraEnv: ompEnvironment(valid),
      clearOmpProfileEnv: false,
      normalizedProfile: valid,
      resolvedProvider,
    };
  }
  return {
    args: ["login", resolvedProvider],
    displayCommand: `omp login ${resolvedProvider}`,
    extraEnv: {},
    clearOmpProfileEnv: true,
    normalizedProfile: null,
    resolvedProvider,
  };
}

function defaultSpawnProcess(opts: {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  onData: (chunk: string) => void;
  onExit: (exitCode: number) => void;
}): OfficialTerminalLoginProcess {
  if (process.platform !== "win32") {
    try {
      const pty = spawnPty({
        cwd: opts.cwd,
        shell: opts.command,
        args: opts.args,
        cols: 240,
        rows: 32,
        env: opts.env,
        onData: opts.onData,
        onExit: opts.onExit,
      });
      return {
        write: (data) => pty.write(data),
        kill: () => pty.kill(),
      };
    } catch (err) {
      console.warn("[officialTerminalLogin] PTY launch unavailable, falling back to child_process:", err);
    }
  }

  // Keep stdin pipe open until session teardown; real OpenCode & OMP CLIs cancel login immediately if stdin hits EOF.
  const child = spawn(opts.command, opts.args, {
    cwd: opts.cwd,
    env: opts.env,
    windowsHide: true,
    detached: process.platform !== "win32",
    stdio: ["pipe", "pipe", "pipe"],
  });
  let exited = false;
  const finish = (code: number) => {
    if (exited) return;
    exited = true;
    opts.onExit(code);
  };
  child.stdin?.on("error", (err) => {
    if ((err as NodeJS.ErrnoException)?.code !== "EPIPE") {
      console.warn("[officialTerminalLogin] child stdin error:", err);
    }
  });
  child.stdout?.setEncoding("utf8").on("data", (chunk: string) => opts.onData(chunk));
  child.stderr?.setEncoding("utf8").on("data", (chunk: string) => opts.onData(chunk));
  child.once("error", () => finish(1));
  child.once("close", (code) => finish(typeof code === "number" ? code : 1));
  return {
    write: (data) => {
      if (!child.stdin?.destroyed) child.stdin?.write(data);
    },
    kill: () => {
      try {
        if (!child.stdin?.destroyed) child.stdin?.end();
      } catch (err) {
        console.warn("[officialTerminalLogin] close child stdin failed:", err);
      }
      if (process.platform !== "win32" && typeof child.pid === "number" && child.pid > 0) {
        try {
          process.kill(-child.pid, "SIGTERM");
          return;
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code !== "ESRCH") {
            console.warn("[officialTerminalLogin] process group SIGTERM fallback:", err);
          }
        }
      }
      try {
        child.kill("SIGTERM");
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "ESRCH") {
          console.warn("[officialTerminalLogin] child SIGTERM failed:", err);
        }
      }
    },
  };
}

function toView(session: InternalSession): OfficialTerminalLoginSessionView {
  return {
    sessionId: session.sessionId,
    machineId: session.machineId,
    entryId: session.entryId,
    profile: session.profile,
    provider: session.provider,
    ...(session.method ? { method: session.method } : {}),
    command: session.command,
    status: session.status,
    ...(session.authUrl ? { authUrl: session.authUrl } : {}),
    ...(session.deviceCode ? { deviceCode: session.deviceCode } : {}),
    ...(session.expectedCallback ? { expectedCallback: { ...session.expectedCallback } } : {}),
    createdAt: session.createdAt,
    expiresAt: session.expiresAt,
    consumed: session.consumed,
    ...(session.message ? { message: session.message } : {}),
    ...(session.error ? { error: session.error } : {}),
  };
}

export function createOfficialTerminalLoginManager(
  deps: OfficialTerminalLoginManagerDeps,
): OfficialTerminalLoginManager {
  const sessions = new Map<string, InternalSession>();
  const ttlMs = deps.ttlMs ?? DEFAULT_SESSION_TTL_MS;
  const startWaitMs = deps.startWaitMs ?? DEFAULT_START_WAIT_MS;
  const urlStabilityWaitMs = deps.urlStabilityWaitMs ?? URL_STABILITY_WAIT_MS;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const spawnImpl = deps.spawnImpl ?? defaultSpawnProcess;

  function resolveWaiters(resolvers: Array<() => void>) {
    for (const resolve of resolvers.splice(0)) resolve();
  }

  function clearStabilityTimer(session: InternalSession) {
    if (session.urlStabilityTimer) {
      clearTimeout(session.urlStabilityTimer);
      session.urlStabilityTimer = undefined;
    }
  }

  function scheduleCleanup(session: InternalSession) {
    if (session.cleanupTimer) return;
    session.cleanupTimer = setTimeout(() => {
      sessions.delete(session.sessionId);
    }, FINISHED_SESSION_RETENTION_MS);
    session.cleanupTimer.unref?.();
  }

  function stopProcess(session: InternalSession) {
    if (session.ttlTimer) {
      clearTimeout(session.ttlTimer);
      session.ttlTimer = undefined;
    }
    clearStabilityTimer(session);
    const proc = session.proc;
    session.proc = undefined;
    if (proc && !session.exited) {
      void Promise.resolve(proc.kill()).catch((err) => {
        console.warn("[officialTerminalLogin] stop process failed:", err);
      });
    }
  }

  function finalizeSession(
    session: InternalSession,
    status: Exclude<OfficialTerminalLoginStatus, "starting" | "waiting_auth" | "callback_forwarded">,
    opts?: { message?: string; error?: string },
  ) {
    if (!isActiveStatus(session.status)) {
      return;
    }
    session.status = status;
    session.outputBuffer = "";
    if (opts?.message) session.message = opts.message;
    if (opts?.error) session.error = opts.error;
    stopProcess(session);
    resolveWaiters(session.authReadyResolvers);
    resolveWaiters(session.exitResolvers);
    scheduleCleanup(session);
    if (status === "completed") {
      if (session.entryId === "opencode") {
        clearCliAuthExpiredSignal("opencode", { dataDir: deps.dataDir, provider: session.provider });
      } else {
        clearCliAuthExpiredSignal("omp", { dataDir: deps.dataDir, profile: session.profile });
      }
      try {
        deps.onCompleted?.(toView(session));
      } catch (err) {
        console.warn("[officialTerminalLogin] onCompleted hook failed:", err);
      }
    }
  }

  function evictExcessSessions() {
    while (sessions.size > MAX_RETAINED_SESSIONS) {
      const oldest = [...sessions.values()].find((s) => !isActiveStatus(s.status));
      if (!oldest) break;
      if (oldest.cleanupTimer) clearTimeout(oldest.cleanupTimer);
      sessions.delete(oldest.sessionId);
    }
  }

  function countActiveSessions(): number {
    let count = 0;
    for (const s of sessions.values()) {
      if (isActiveStatus(s.status)) count++;
    }
    return count;
  }

  function applyExtractedAuth(
    session: InternalSession,
    extracted: ReturnType<typeof extractAuthSignalFromOutput>,
    allowTransitionToWaiting: boolean,
  ) {
    if (session.consumed || session.inFlight) return;
    if (session.status !== "starting" && session.status !== "waiting_auth") return;

    let updated = false;
    if (extracted.authUrl) {
      const urlExtended =
        !session.authUrl ||
        extracted.authUrl.length > session.authUrl.length ||
        Boolean(extracted.expectedCallback?.hasState && !session.expectedCallback?.hasState) ||
        (extracted.authUrl !== session.authUrl &&
          Boolean(
            extracted.expectedCallback &&
              session.expectedCallback &&
              (extracted.expectedCallback.path.length > session.expectedCallback.path.length ||
                (extracted.expectedCallback.expectedState?.length ?? 0) >
                  (session.expectedCallback.expectedState?.length ?? 0)),
          ));
      if (urlExtended) {
        session.authUrl = extracted.authUrl;
        if (extracted.expectedCallback) {
          session.expectedCallback = { ...extracted.expectedCallback };
        }
        updated = true;
      }
    }
    if (extracted.expectedCallback && !updated) {
      const prev = session.expectedCallback;
      const next = extracted.expectedCallback;
      const cbChanged =
        !prev ||
        next.host !== prev.host ||
        next.port !== prev.port ||
        next.path !== prev.path ||
        next.hasState !== prev.hasState ||
        next.expectedState !== prev.expectedState;
      const cbImproved =
        !prev ||
        next.path.length > prev.path.length ||
        (next.hasState && !prev.hasState) ||
        (next.hasState && (next.expectedState?.length ?? 0) > (prev.expectedState?.length ?? 0)) ||
        (cbChanged && next.path.startsWith(prev.path));
      if (cbImproved && cbChanged) {
        session.expectedCallback = { ...next };
        updated = true;
      }
    }
    if (extracted.deviceCode && !session.deviceCode) {
      session.deviceCode = extracted.deviceCode;
      updated = true;
    }

    if (allowTransitionToWaiting && (session.authUrl || session.expectedCallback)) {
      const transitioned = session.status === "starting";
      session.status = "waiting_auth";
      session.message = session.expectedCallback
        ? "已获取官方授权链接，请在浏览器完成授权"
        : "已获取官方授权链接，请按页面提示完成授权";
      if (transitioned || updated) {
        resolveWaiters(session.authReadyResolvers);
      }
    }
  }

  async function start(rawInput: unknown): Promise<OfficialTerminalLoginStartResponse> {
    const input = OfficialTerminalLoginStartRequest.parse(rawInput);
    if (countActiveSessions() >= MAX_ACTIVE_SESSIONS) {
      throw httpError(429, "当前进行中的终端登录会话过多，请先完成或取消已有登录");
    }
    const entry = deps.lookupEntry(input.entryId);
    const {
      args,
      displayCommand,
      extraEnv,
      clearOmpProfileEnv,
      normalizedProfile,
      resolvedProvider,
      resolvedMethod,
    } = buildWhitelistedCommand(entry, input.entryId, input.profile, input.provider, input.method);

    const sessionId = randomUUID();
    const relayToken = randomBytes(24).toString("base64url");
    const createdMs = Date.now();
    const expiresAtMs = createdMs + ttlMs;
    const session: InternalSession = {
      sessionId,
      machineId: deps.machineId,
      entryId: input.entryId,
      profile: normalizedProfile,
      provider: resolvedProvider,
      ...(resolvedMethod ? { method: resolvedMethod } : {}),
      command: displayCommand,
      relayToken,
      status: "starting",
      createdAt: new Date(createdMs).toISOString(),
      expiresAtMs,
      expiresAt: new Date(expiresAtMs).toISOString(),
      consumed: false,
      inFlight: false,
      message: "正在目标机启动官方登录流程...",
      outputBuffer: "",
      authReadyResolvers: [],
      exitResolvers: [],
      exited: false,
    };

    sessions.set(sessionId, session);
    evictExcessSessions();

    session.ttlTimer = setTimeout(() => {
      if (isActiveStatus(session.status)) {
        finalizeSession(session, "expired", {
          error: "终端登录会话已超时（10 分钟），请重新发起登录",
          message: "登录会话已超时",
        });
      }
    }, ttlMs);
    session.ttlTimer.unref?.();

    const cwd = deps.cwd || entry.env?.HOME || os.homedir();
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...entry.env,
      ...extraEnv,
      TERM: "xterm-256color",
    };
    if (clearOmpProfileEnv) {
      delete env.OMP_PROFILE;
      delete env.PI_PROFILE;
    }

    try {
      session.proc = spawnImpl({
        command: entry.command,
        args,
        cwd,
        env,
        onData: (chunk) => {
          if (session.consumed || session.inFlight) return;
          if (session.status !== "starting" && session.status !== "waiting_auth") return;
          session.outputBuffer = (session.outputBuffer + chunk).slice(-MAX_OUTPUT_BUFFER_CHARS);
          const extracted = extractAuthSignalFromOutput(session.outputBuffer);

          // Fail fast when OpenCode pauses on a secondary auth-method selection menu without outputting an authUrl.
          if (
            session.entryId === "opencode" &&
            !extracted.authUrl &&
            !session.authUrl &&
            OPENCODE_METHOD_PROMPT_RE.test(stripVTControlCharacters(session.outputBuffer))
          ) {
            finalizeSession(session, "failed", {
              error: "该供应商有多种认证方式，请填写认证方式（--method）或在目标机终端交互登录",
              message: "需要指定认证方式（--method）",
            });
            return;
          }

          if (!extracted.authUrl && !extracted.expectedCallback && !extracted.deviceCode) return;

          if (session.status === "waiting_auth") {
            clearStabilityTimer(session);
            applyExtractedAuth(session, extracted, true);
            return;
          }

          // While in `starting`, only transition to `waiting_auth` when:
          // 1) the URL is explicitly terminated by whitespace/newline (`\s`), OR
          // 2) the URL already contains `state=` and output stays stable for >= 350ms.
          if (extracted.urlTerminated) {
            clearStabilityTimer(session);
            applyExtractedAuth(session, extracted, true);
            return;
          }

          clearStabilityTimer(session);
          if (extracted.expectedCallback?.hasState) {
            applyExtractedAuth(session, extracted, false);
            session.urlStabilityTimer = setTimeout(() => {
              session.urlStabilityTimer = undefined;
              if (session.consumed || session.inFlight) return;
              if (session.status !== "starting" && session.status !== "waiting_auth") return;
              const latest = extractAuthSignalFromOutput(session.outputBuffer);
              applyExtractedAuth(session, latest, true);
            }, urlStabilityWaitMs);
            session.urlStabilityTimer.unref?.();
          }
        },
        onExit: (exitCode) => {
          session.exited = true;
          session.proc = undefined;
          resolveWaiters(session.exitResolvers);
          if (isActiveStatus(session.status)) {
            if (exitCode === 0) {
              finalizeSession(session, "completed", { message: "官方 CLI 登录已完成" });
            } else {
              finalizeSession(session, "failed", {
                error: `官方登录进程退出（exit ${exitCode}），请重新发起登录`,
                message: "官方登录进程已退出",
              });
            }
          }
        },
      });
    } catch (err) {
      finalizeSession(session, "failed", {
        error: sanitizeSafeErrorMessage(err instanceof Error ? err.message : String(err), "无法启动官方登录进程"),
      });
      throw httpError(502, session.error || "无法启动官方登录进程");
    }

    if (session.status === "starting" && startWaitMs > 0) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, startWaitMs);
        timer.unref?.();
        session.authReadyResolvers.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }

    return {
      session: toView(session),
      relayToken,
    };
  }

  function getSession(sessionId: string): OfficialTerminalLoginSessionView {
    const session = sessions.get(sessionId);
    if (!session) throw httpError(404, "未找到对应的终端登录会话");
    if (isActiveStatus(session.status) && Date.now() > session.expiresAtMs) {
      finalizeSession(session, "expired", {
        error: "终端登录会话已超时，请重新发起登录",
        message: "登录会话已超时",
      });
    }
    return toView(session);
  }

  async function submitCallback(
    sessionId: string,
    rawInput: unknown,
  ): Promise<OfficialTerminalLoginCallbackResponse> {
    const input = OfficialTerminalLoginCallbackRequest.parse(rawInput);
    const session = sessions.get(sessionId);
    if (!session) throw httpError(404, "未找到对应的终端登录会话");

    if (session.status === "expired" || Date.now() > session.expiresAtMs) {
      finalizeSession(session, "expired", {
        error: "终端登录会话已超时，请重新发起登录",
        message: "登录会话已超时",
      });
      throw httpError(410, "终端登录会话已过期，请重新发起登录");
    }
    if (input.machineId !== deps.machineId) {
      throw httpError(409, "回调目标机器不匹配，已拒绝错机投递");
    }
    if (!safeTokenEqual(input.relayToken, session.relayToken)) {
      throw httpError(403, "登录转接口令校验失败");
    }
    if (session.status === "cancelled") {
      throw httpError(409, "终端登录会话已取消");
    }
    if (session.status === "failed") {
      throw httpError(409, "终端登录进程已异常退出，请重新发起登录");
    }
    if (session.status === "completed") {
      throw httpError(409, "该终端登录会话已完成，禁止重复回调");
    }
    if (session.status === "callback_forwarded" || session.consumed || session.inFlight) {
      throw httpError(409, "该终端登录会话回调已处理或正在处理中，禁止重复回调");
    }
    if (!session.expectedCallback) {
      throw httpError(409, "官方 CLI 尚未输出可锁定的本地回调地址，请稍后重试");
    }

    let parsed: URL;
    try {
      parsed = new URL(input.callbackUrl);
    } catch {
      throw httpError(400, "回调网址格式无效");
    }
    if (parsed.protocol !== "http:" || parsed.username || parsed.password) {
      throw httpError(400, "回调网址仅允许本机 http 回环地址");
    }
    if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") {
      throw httpError(400, "回调网址主机必须是 127.0.0.1 或 localhost");
    }
    if (!parsed.port || !/^\d+$/.test(parsed.port) || Number(parsed.port) !== session.expectedCallback.port) {
      throw httpError(400, "回调端口与本次官方 CLI 监听端口不一致，已拒绝转发");
    }
    if (parsed.pathname !== session.expectedCallback.path) {
      throw httpError(400, "回调路径与本次官方 CLI 约定路径不一致，已拒绝转发");
    }
    if (parsed.search.length <= 1) {
      throw httpError(400, "回调网址缺少 OAuth 查询参数");
    }
    if (session.expectedCallback.expectedState) {
      const actualState = parsed.searchParams.get("state") ?? "";
      if (!safeTokenEqual(actualState, session.expectedCallback.expectedState)) {
        throw httpError(400, "回调 state 校验失败，已拒绝转发");
      }
    }

    clearStabilityTimer(session);
    session.inFlight = true;
    session.consumed = true;
    const loopbackTarget = `http://127.0.0.1:${session.expectedCallback.port}${session.expectedCallback.path}${parsed.search}`;
    try {
      const resp = await fetchImpl(loopbackTarget, {
        method: "GET",
        redirect: "error",
        signal: AbortSignal.timeout(LOOPBACK_FORWARD_TIMEOUT_MS),
      });
      if (!resp.ok) {
        throw httpError(
          resp.status >= 400 && resp.status < 600 ? resp.status : 502,
          `本机官方 CLI 未接受授权回调（HTTP ${resp.status}）`,
        );
      }

      if (session.status === "starting" || session.status === "waiting_auth") {
        session.status = "callback_forwarded";
        session.message = "授权回调已送达目标机 CLI，正在等待 CLI 完成登录...";
      }

      if (!session.exited && session.status === "callback_forwarded") {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, POST_CALLBACK_EXIT_WAIT_MS);
          timer.unref?.();
          session.exitResolvers.push(() => {
            clearTimeout(timer);
            resolve();
          });
        });
      }

      const view = toView(session);
      if (view.status === "completed") {
        return {
          ok: true,
          callbackDelivered: true,
          completed: true,
          status: resp.status,
          session: view,
          message: "授权回调已送达，官方 CLI 登录已完成",
        };
      }
      if (view.status === "failed" || view.status === "expired" || view.status === "cancelled") {
        return {
          ok: false,
          callbackDelivered: true,
          completed: false,
          status: resp.status,
          session: view,
          message: view.error || "授权回调已送达，但目标机官方 CLI 登录未成功，请重试",
        };
      }
      return {
        ok: true,
        callbackDelivered: true,
        completed: false,
        status: resp.status,
        session: view,
        message: "授权回调已送达目标机 CLI，正在等待登录收尾...",
      };
    } catch (err) {
      if (err && typeof err === "object" && "status" in err && typeof (err as { status?: unknown }).status === "number") {
        throw err;
      }
      const safeMsg = sanitizeSafeErrorMessage(
        err instanceof Error ? err.message : String(err ?? ""),
        "向目标机本机回调端口转发失败",
      );
      throw httpError(502, `回调转发至目标机 CLI 失败：${safeMsg}`);
    } finally {
      session.inFlight = false;
    }
  }

  async function cancel(sessionId: string): Promise<OfficialTerminalLoginSessionView> {
    const session = sessions.get(sessionId);
    if (!session) throw httpError(404, "未找到对应的终端登录会话");
    if (isActiveStatus(session.status)) {
      finalizeSession(session, "cancelled", { message: "终端登录已取消" });
    }
    return toView(session);
  }

  function dispose() {
    for (const session of sessions.values()) {
      if (session.cleanupTimer) clearTimeout(session.cleanupTimer);
      stopProcess(session);
    }
    sessions.clear();
  }

  return { start, getSession, submitCallback, cancel, dispose };
}
