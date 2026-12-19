import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { createModuleStorage } from "../../infra/gateway/moduleStorage";
import type { OfficialAccountAuthStatus, OfficialAccountItem } from "../../shared/contracts/officialAccounts";
import { redactSecrets } from "../../shared/redaction";
import type { Entry } from "../acpEntries";
import { httpError } from "../db";

const DEFAULT_OFFICIAL_CLI_TIMEOUT_MS = 8_000;
const CLI_FORCE_KILL_GRACE_MS = 300;
const MAX_CLI_BUFFER_BYTES = 1024 * 1024;
const hash = (...parts: string[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 20);
const providerId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$/);
const openCodeList = z.array(z.object({
  id: providerId, name: z.string().optional(),
  connections: z.array(z.object({
    type: z.string(), id: z.string().optional(), label: z.string().optional(), method: z.string().optional(),
    status: z.string().optional(), state: z.string().optional(), error: z.string().optional(), detail: z.string().optional(),
    expired: z.boolean().optional(), authExpired: z.boolean().optional(),
  })),
}));
const OPENCODE_CONN_EXPIRED_RE =
  /invalid_grant|token[\s_-]*(?:expired|revoked)|refresh[\s_-]*(?:expired|revoked|invalid)|auth[\s_-]*expired|session[\s_-]*expired|unauthorized|\b401\b|re-?authenticate|re-?login|^(?:expired|token_expired|auth_expired|revoked)$/i;
const ompList = z.object({
  accounts: z.array(z.object({ provider: providerId, identityKey: z.string().min(1) })),
});
const profileName = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const ompSettings = z.object({ profile: z.string().regex(profileName).nullable() });
const ompFile = "omp-default.json";
export type OfficialIdentity = { provider: string; account: string; alias: string };
export type OpenCodeChoice = { item: OfficialAccountItem; credentialId?: string; identity?: OfficialIdentity };
export type OmpChoice = { item: OfficialAccountItem; profile: string | null; identities: OfficialIdentity[] };

function safeName(raw: string | undefined, fallback: string) {
  if (!raw || /[\p{C}]/u.test(raw) || redactSecrets(raw) !== raw || /[a-z0-9_=-]{28}/i.test(raw)) return fallback;
  return raw.trim().replace(/([^\s@])[^\s@]*@/g, "$1***@").slice(0, 64) || fallback;
}

export interface OfficialCliExecOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

function resolveCliTimeoutMs(override?: number): number {
  if (typeof override === "number" && Number.isFinite(override) && override > 0) return Math.floor(override);
  const envVal = Number(process.env.SYN_OFFICIAL_CLI_TIMEOUT_MS);
  return Number.isFinite(envVal) && envVal > 0 ? Math.floor(envVal) : DEFAULT_OFFICIAL_CLI_TIMEOUT_MS;
}

function terminateProcessTree(pid: number | undefined, signal: NodeJS.Signals, child: ReturnType<typeof spawn>) {
  if (process.platform !== "win32" && typeof pid === "number" && pid > 0) {
    try {
      process.kill(-pid, signal);
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ESRCH") {
        console.warn("[officialAccountCli] process group signal fallback:", err);
      }
    }
  }
  try {
    child.kill(signal);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ESRCH") {
      console.warn("[officialAccountCli] child signal failed:", err);
    }
  }
}

async function cli(
  entry: Entry,
  args: string[],
  extraEnv?: NodeJS.ProcessEnv,
  execOpts?: OfficialCliExecOptions,
): Promise<string> {
  if (!entry.installed) throw httpError(409, "当前节点尚未安装对应的官方 CLI");
  const timeoutMs = resolveCliTimeoutMs(execOpts?.timeoutMs);
  if (execOpts?.signal?.aborted) {
    throw httpError(504, "官方 CLI 操作已取消");
  }
  return await new Promise<string>((resolve, reject) => {
    const child = spawn(entry.command, args, {
      env: { ...process.env, ...entry.env, ...extraEnv },
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanupWait = () => {
      clearTimeout(timeoutTimer);
      execOpts?.signal?.removeEventListener("abort", onAbort);
    };
    const cleanupAll = () => {
      cleanupWait();
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
    };

    const forceTerminate = (reason: "timeout" | "abort") => {
      if (settled) return;
      settled = true;
      if (reason === "timeout") timedOut = true;
      else aborted = true;
      cleanupWait();
      terminateProcessTree(child.pid, "SIGTERM", child);
      killTimer = setTimeout(() => {
        killTimer = undefined;
        terminateProcessTree(child.pid, "SIGKILL", child);
      }, CLI_FORCE_KILL_GRACE_MS);
      killTimer.unref?.();
      child.stdout?.destroy();
      child.stderr?.destroy();
      reject(
        reason === "timeout"
          ? httpError(504, "官方 CLI 响应超时，已中止操作，请检查进程或登录状态")
          : httpError(504, "官方 CLI 操作已取消"),
      );
    };

    const onAbort = () => forceTerminate("abort");
    execOpts?.signal?.addEventListener("abort", onAbort, { once: true });

    const timeoutTimer = setTimeout(() => forceTerminate("timeout"), timeoutMs);
    timeoutTimer.unref?.();

    child.stdout?.on("data", (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > MAX_CLI_BUFFER_BYTES) {
        if (!settled) {
          settled = true;
          terminateProcessTree(child.pid, "SIGKILL", child);
          cleanupAll();
          reject(httpError(502, "官方 CLI 输出超出限制，请检查 CLI 版本和登录状态"));
        }
        return;
      }
      chunks.push(buf);
    });
    child.stderr?.on("data", () => {
      // Drain stderr to avoid child pipe backpressure without retaining sensitive diagnostics.
    });
    child.once("error", () => {
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
      if (settled || timedOut || aborted) return;
      settled = true;
      cleanupAll();
      reject(httpError(502, "官方 CLI 操作失败，请检查该节点的安装版本和登录状态后刷新"));
    });
    child.once("close", (code) => {
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
      if (settled || timedOut || aborted) return;
      settled = true;
      cleanupAll();
      if (code === 0) {
        resolve(Buffer.concat(chunks).toString("utf8"));
      } else {
        // Never propagate subprocess arguments, stderr, or a partial credential listing.
        reject(httpError(502, "官方 CLI 操作失败，请检查该节点的安装版本和登录状态后刷新"));
      }
    });
  });
}

/** OpenCode's official account picker marks the first *stored* credential per integration active. */
export function parseOpenCodeAccounts(raw: string): OpenCodeChoice[] {
  const integrations = openCodeList.parse(JSON.parse(raw));
  const rows: OpenCodeChoice[] = [];
  for (const { id: provider, name, connections } of integrations) {
    const stored = connections.filter(c => c.type === "credential");
    const external = connections.some(c => c.type !== "credential");
    stored.forEach(({ id, label, method, status, state, error, detail, expired, authExpired }, index) => {
      if (!id || !/^[A-Za-z0-9][\w.:-]{0,200}$/.test(id)) return;
      const account = "oc-" + hash(provider, id);
      const alias = safeName(label, safeName(name, provider)) + " · " + account.slice(-5);
      const statusCombined = [status, state, error, detail].filter((v): v is string => typeof v === "string" && v.trim().length > 0).join(" ");
      const isExpired = Boolean(
        expired === true ||
          authExpired === true ||
          (statusCombined && OPENCODE_CONN_EXPIRED_RE.test(statusCombined.trim())),
      );
      const authStatus: OfficialAccountAuthStatus = isExpired
        ? "expired"
        : status?.trim().toLowerCase() === "verified"
          ? "active_verified"
          : "stored";
      const statusMessage = isExpired
        ? "凭证已失效，请重新登录"
        : authStatus === "active_verified"
          ? "已验证可用"
          : method === "oauth"
            ? "已保存 OAuth 凭证（未验活）"
            : method === "key"
              ? "已保存 API Key"
              : "已保存凭证";
      rows.push({
        credentialId: id,
        identity: external ? undefined : { provider, account, alias },
        item: {
          id: account, provider, label: alias, active: index === 0, selectable: true,
          authStatus,
          statusMessage,
          detail: [method === "oauth" ? "OAuth" : method === "key" ? "API Key" : "已保存", external && "另有外部登录来源"].filter(Boolean).join(" · "),
        },
      });
    });
    if (external && !stored.length) rows.push({ item: {
      id: "env-" + hash(provider), provider, label: safeName(name, provider),
      detail: "由外部环境管理", active: true, selectable: false,
      authStatus: "stored",
      statusMessage: "由外部环境提供",
    } });
  }
  return rows;
}

export async function readOpenCodeAccounts(entry: Entry, execOpts?: OfficialCliExecOptions) {
  const raw = await cli(entry, ["auth", "list", "--format", "json"], undefined, execOpts);
  try { return parseOpenCodeAccounts(raw); }
  catch { throw httpError(502, "OpenCode 未返回可核实的账号列表，请检查 CLI 版本"); }
}

export async function activateOpenCodeAccount(
  entry: Entry,
  target: OpenCodeChoice,
  execOpts?: OfficialCliExecOptions,
) {
  if (!target.credentialId) throw httpError(400, "只能切换 OpenCode 已保存的账号");
  if (target.item.active) return;
  await cli(entry, ["auth", "switch", target.item.provider, target.credentialId], undefined, execOpts);
  const confirmed = await readOpenCodeAccounts(entry, execOpts).catch(() => []);
  if (!confirmed.some(row => row.item.id === target.item.id && row.item.active)) {
    throw httpError(409, "OpenCode 切换结果尚未确认，请刷新本机账号后再继续");
  }
}

export async function removeOpenCodeAccount(
  entry: Entry,
  target: OpenCodeChoice,
  execOpts?: OfficialCliExecOptions,
): Promise<OpenCodeChoice[]> {
  if (!target.credentialId) throw httpError(400, "只能移除 OpenCode 已保存的独立账号");
  await cli(entry, ["auth", "logout", target.item.provider, target.credentialId], undefined, execOpts);
  const confirmed = await readOpenCodeAccounts(entry, execOpts);
  if (confirmed.some((row) => row.credentialId === target.credentialId || row.item.id === target.item.id)) {
    throw httpError(409, "OpenCode 移除结果尚未确认，该账号仍在列表中，请刷新后重试");
  }
  return confirmed;
}

export function openCodeProvider(model: string | null | undefined) {
  return model?.includes("/") ? model.split("/")[0]?.trim().toLowerCase() : undefined;
}

export function ompDefault(dir: string) {
  const saved = createModuleStorage(dir, "entries").readJson(ompFile, ompSettings);
  return saved?.profile ?? null;
}

export function setOmpDefault(dir: string, profile: string | null) {
  createModuleStorage(dir, "entries").writeJson(ompFile, ompSettings.parse({ profile }));
}

export function ompProfileId(profile: string | null) {
  return profile == null ? "omp-default" : "omp-" + hash(profile);
}

export function ompEnvironment(profile: string | null): NodeJS.ProcessEnv {
  return profile == null ? {} : { OMP_PROFILE: profile, PI_PROFILE: profile };
}

export function ompProfiles(entry: Entry): (string | null)[] {
  const home = entry.env?.HOME || os.homedir();
  const root = path.join(home, ".omp", "profiles");
  const profiles: (string | null)[] = [null];
  try {
    for (const child of fs.readdirSync(root, { withFileTypes: true })) {
      if (child.isDirectory() && profileName.test(child.name) && fs.existsSync(path.join(root, child.name, "agent"))) {
        profiles.push(child.name);
      }
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw httpError(502, "无法列出本机 OMP 配置");
  }
  return profiles;
}

export function resolveOmpProfile(entry: Entry, id: string): string | null {
  const found = ompProfiles(entry).find(p => ompProfileId(p) === id);
  if (found === undefined) throw httpError(409, "原 OMP 配置已不可用，请手动重新选择账号");
  return found;
}

export function computeOmpIdentityFingerprint(identities: readonly OfficialIdentity[]): string {
  if (!identities.length) return "omp-fp-empty";
  const canonical = identities.map((i) => `${i.provider}:${i.account}`).sort();
  return "omp-fp-" + hash(...canonical).slice(0, 16);
}

/** OMP owns each profile's OAuth store and any rotation within it. No auth files are read. */
export async function readOmpProfile(
  entry: Entry,
  profile: string | null,
  activeId: string,
  execOpts?: OfficialCliExecOptions,
): Promise<OmpChoice> {
  const id = ompProfileId(profile);
  const label = profile ? safeName(profile, "配置 " + id.slice(-5)) : "OMP 默认配置";
  const raw = await cli(entry, ["usage", "accounts", "--json", "--no-extensions"], ompEnvironment(profile), execOpts);
  let identities: OfficialIdentity[];
  try {
    identities = ompList.parse(JSON.parse(raw)).accounts.map(({ provider, identityKey }) => {
      const account = "omp-acct-" + hash(provider, identityKey);
      return { provider, account, alias: label + " · " + provider + " · " + account.slice(-5) };
    });
  } catch {
    throw httpError(502, "OMP 未返回可核实的账号列表，请检查 CLI 版本");
  }
  const providers = [...new Set(identities.map(i => i.provider))];
  const identityFingerprint = computeOmpIdentityFingerprint(identities);
  return {
    profile, identities,
    item: {
      id, label, provider: providers.join(" / ") || "OMP", active: activeId === id,
      selectable: profile === null || identities.length > 0,
      authStatus: identities.length > 0 ? "stored" : "unknown",
      statusMessage: identities.length > 0 ? "已保存 OAuth 凭证（未验活）" : "未发现 OAuth 账号",
      identityFingerprint,
      detail: identities.length ? identities.map(i => i.provider + " · " + i.account.slice(-5)).join("、") +
        (providers.length < identities.length ? "（配置内由 OMP 选号）" : "") : "未发现 OAuth 账号",
    },
  };
}

export function ompInteractiveLoginCommand(profile: string | null): string {
  return profile ? `omp --profile ${profile} /login` : "omp /login";
}

export type OmpRemoveOutcome =
  | {
      mode: "removed";
      provider: string;
      logoutSucceeded: true;
      after: OmpChoice | null;
      readbackError?: string;
      message: string;
    }
  | { mode: "interactive_required"; fallbackCommand: string; message: string };

/**
 * Remove a single OMP provider account strictly via official CLI (`omp auth-broker logout <provider>`).
 * Never reads/writes `agent.db` or deletes `~/.omp/profiles/<name>`.
 * Requires `expectedIdentityFingerprint`, re-reads live OMP accounts under lock before logout:
 * - Fingerprint mismatch -> 409
 * - Fingerprint matches & >=2 accounts (or multiple providers) -> 200 `interactive_required`
 * - Splits logout execution (Stage 1) from post-logout readback (Stage 2) so a readback failure after exit 0
 *   is reported as `logoutSucceeded: true, after: null` without misleading callers into rolling back default migration.
 */
export async function removeOmpAccount(
  entry: Entry,
  target: OmpChoice,
  opts?: { targetProvider?: string; expectedIdentityFingerprint?: string },
  execOpts?: OfficialCliExecOptions,
): Promise<OmpRemoveOutcome> {
  const targetProvider = opts?.targetProvider;
  const expectedIdentityFingerprint = opts?.expectedIdentityFingerprint?.trim();
  if (!expectedIdentityFingerprint) {
    throw httpError(400, "移除 OMP 账号必须提供最新身份指纹，请先刷新账号列表后再试");
  }
  const fallbackCommand = ompInteractiveLoginCommand(target.profile);

  // Re-verify live identity list directly via official CLI right before executing logout.
  const live = await readOmpProfile(entry, target.profile, target.item.active ? target.item.id : "", execOpts);
  if (live.item.identityFingerprint !== expectedIdentityFingerprint) {
    throw httpError(409, "OMP 配置下的账号已发生变化，请刷新列表后重新确认移除");
  }
  if (target.item.identityFingerprint && live.item.identityFingerprint !== target.item.identityFingerprint) {
    throw httpError(409, "OMP 配置下的账号在操作期间已发生变化，请刷新后再试");
  }

  const providers = [...new Set(live.identities.map((i) => i.provider))];
  if (live.identities.length === 0) {
    return {
      mode: "interactive_required",
      fallbackCommand,
      message: "该 OMP 配置下未检测到可移除的 OAuth 账号；为避免误删本地配置目录，请按需在终端手动处理。",
    };
  }
  let providerToLogout: string | undefined;
  if (targetProvider) {
    const matched = live.identities.filter((i) => i.provider === targetProvider);
    if (matched.length === 0) {
      throw httpError(404, `该 OMP 配置下未找到供应商 ${targetProvider} 的账号`);
    }
    if (matched.length > 1) {
      return {
        mode: "interactive_required",
        fallbackCommand,
        message: `该 OMP 配置在供应商 ${targetProvider} 下存在 ${matched.length} 个账号，官方 CLI 无法按单号精确删除，为避免整组误删请在终端运行官方交互命令处理。`,
      };
    }
    providerToLogout = targetProvider;
  } else if (providers.length === 1 && live.identities.length === 1) {
    providerToLogout = providers[0];
  } else if (providers.length > 1) {
    return {
      mode: "interactive_required",
      fallbackCommand,
      message: `该 OMP 配置包含多个供应商（${providers.join(" / ")}），请指定具体供应商或使用官方交互命令退出，避免整组误删。`,
    };
  } else {
    return {
      mode: "interactive_required",
      fallbackCommand,
      message: `该 OMP 配置在同一供应商（${providers[0] ?? "OMP"}）下存在 ${live.identities.length} 个账号，官方 CLI 无法按单号精确删除，为避免整组误删请在终端运行官方交互命令处理。`,
    };
  }

  // Stage 1: execute official CLI logout command itself. Errors here mean logout did not complete.
  await cli(entry, ["auth-broker", "logout", providerToLogout], ompEnvironment(live.profile), execOpts);

  // Stage 2: post-logout readback verification. Failure here MUST NOT erase the fact that exitCode === 0 succeeded.
  let after: OmpChoice;
  try {
    after = await readOmpProfile(entry, live.profile, live.item.active ? live.item.id : "", execOpts);
  } catch (err) {
    console.warn("[officialAccountCli] post-logout OMP readback failed after exit 0:", err);
    return {
      mode: "removed",
      provider: providerToLogout,
      logoutSucceeded: true,
      after: null,
      readbackError: err instanceof Error ? err.message : String(err),
      message: `已通过官方 CLI 退出 ${live.item.label} 下的 ${providerToLogout} 账号，但刷新列表失败请手动刷新`,
    };
  }
  if (after.identities.some((i) => i.provider === providerToLogout)) {
    throw httpError(409, `OMP 移除 ${providerToLogout} 账号尚未生效，请刷新后重试`);
  }
  return {
    mode: "removed",
    provider: providerToLogout,
    logoutSucceeded: true,
    after,
    message: `已通过官方 CLI 移除 ${live.item.label} 下的 ${providerToLogout} 账号`,
  };
}
