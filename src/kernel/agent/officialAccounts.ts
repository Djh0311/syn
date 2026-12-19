import {
  type OfficialAccountItem,
  type OfficialAccountList,
  type OfficialAccountQuery,
  type OfficialAccountRemoveInput,
  type OfficialAccountRemoveResult,
  type OfficialEntryId,
} from "../../shared/contracts/officialAccounts";
import type { ThreadRecord } from "../../shared/protocol";
import type { Entry } from "../acpEntries";
import { httpError, now } from "../db";
import type { EngineHost } from "./types";
import { clearCliAuthExpiredSignal, getCliAuthExpiredSignal, getCliAuthExpiredSignals, type CliAuthExpiredSignal } from "./cliAuthWatch";
import {
  activateOpenCodeAccount, ompDefault, ompEnvironment, ompProfileId, ompProfiles, openCodeProvider,
  readOmpProfile, readOpenCodeAccounts, removeOmpAccount, removeOpenCodeAccount, resolveOmpProfile, setOmpDefault,
  type OfficialIdentity,
} from "./officialAccountCli";

function ompSelection(host: EngineHost, thread?: ThreadRecord) {
  if (thread) {
    const binding = host.meta.getAccountOverride(thread.threadId);
    if (binding?.provider === "omp") return binding.account;
    // Legacy ACP sessions belong to the CLI's original profile.
    if (thread.acpSessionId) return ompProfileId(null);
  }
  return ompProfileId(ompDefault(host.dir));
}

function isThreadOccupied(host: EngineHost, id: string): boolean {
  return Boolean(host.busy(id) || host.sessions.get(id)?.turn || host.queues.get(id)?.length || host.pending(id).length);
}

/** Pin the choice when creating a chat, including chats awaiting their first message. */
export function pinNewOmpThread(host: EngineHost, thread: ThreadRecord) {
  if (thread.entryId !== "omp" || host.meta.getAccountOverride(thread.threadId)?.provider === "omp") return;
  if (changes.get(host)?.has("omp:default")) {
    throw httpError(409, "正在切换或移除 OMP 默认配置，请稍后再新建对话");
  }
  const account = ompProfileId(ompDefault(host.dir));
  host.meta.setAccountOverride(thread.threadId, { provider: "omp", account, switchedAt: now() });
}

export function bindOmpSession(host: EngineHost, thread: ThreadRecord, entry: Entry) {
  const override = host.meta.getAccountOverride(thread.threadId);
  if (override?.provider === "omp" && override.needsReselect) {
    throw httpError(409, override.reselectReason || "原 OMP 配置已移除，请先重新选择配置");
  }
  const account = ompSelection(host, thread);
  const profile = resolveOmpProfile(entry, account);
  if (override?.provider !== "omp") {
    host.meta.setAccountOverride(thread.threadId, { provider: "omp", account, switchedAt: now() });
  }
  return ompEnvironment(profile);
}

function applyOpenCodeExpiredSignals(
  items: OfficialAccountItem[],
  expiredSignals: readonly CliAuthExpiredSignal[],
): OfficialAccountItem[] {
  if (!expiredSignals.length || !items.length) return items;
  return items.map((item) => {
    if (!item.active) return item;
    const providerLower = item.provider.toLowerCase();
    const isOAuth = /oauth/i.test(item.detail);
    const matched = expiredSignals.find((sig) => {
      if (sig.provider) return sig.provider.toLowerCase() === providerLower;
      const detailLower = sig.detail.toLowerCase();
      if (detailLower.includes(providerLower)) return true;
      const anyExplicitMatch = items.some((other) => detailLower.includes(other.provider.toLowerCase()));
      if (anyExplicitMatch) return false;
      return isOAuth;
    });
    if (!matched) return item;
    return {
      ...item,
      authStatus: "expired",
      statusMessage: matched.detail,
    };
  });
}

export async function listOfficialAccounts(host: EngineHost, query: OfficialAccountQuery): Promise<OfficialAccountList> {
  const { entryId, threadId } = query;
  const entry = host.lookup(entryId);
  const thread = threadId ? host.db.thread(threadId) : undefined;
  if (thread && thread.entryId !== entryId) throw httpError(409, "对话入口已变化，请刷新后重试");
  const scope = entryId === "opencode" ? "machine-provider" : thread ? "thread" : "new-chats";
  const result: OfficialAccountList = { entryId, scope, installed: entry.installed, items: [] };
  if (!entry.installed) return result;
  if (entryId === "opencode") {
    const provider = openCodeProvider(thread?.modelId);
    if (thread && !provider) return { ...result, warning: "尚未确认当前模型的供应商，请到用量页选择账号。" };
    const expiredSignals = getCliAuthExpiredSignals("opencode", { dataDir: host.dir });
    const rawItems = (await readOpenCodeAccounts(entry))
      .map(row => row.item)
      .filter(item => !provider || item.provider === provider);
    result.items = applyOpenCodeExpiredSignals(rawItems, expiredSignals);
  } else {
    const active = ompSelection(host, thread);
    const profiles = ompProfiles(entry);
    const expiredSignal = getCliAuthExpiredSignal("omp", { dataDir: host.dir });
    const expiredProfileId = expiredSignal
      ? expiredSignal.profile !== undefined && expiredSignal.profile !== null
        ? ompProfileId(expiredSignal.profile)
        : active
      : undefined;
    // Limit simultaneous CLI processes when a machine has many profiles.
    for (let i = 0; i < profiles.length; i += 3) {
      const batch = await Promise.allSettled(profiles.slice(i, i + 3).map(p => readOmpProfile(entry, p, active)));
      for (const row of batch) {
        if (row.status === "fulfilled") {
          const item = row.value.item;
          if (expiredSignal && expiredProfileId === item.id) {
            result.items.push({
              ...item,
              authStatus: "expired",
              statusMessage: expiredSignal.detail,
            });
          } else {
            result.items.push(item);
          }
        } else {
          result.warning = "部分 OMP 配置读取失败，请确认安装及登录状态后刷新。";
        }
      }
    }
    if (!result.items.some(item => item.active)) result.warning = "当前 OMP 配置不可用，请重新选择。";
    const threadOverride = thread ? host.meta.getAccountOverride(thread.threadId) : undefined;
    if (threadOverride?.provider === "omp" && threadOverride.needsReselect) {
      result.needsReselect = true;
      result.warning = threadOverride.reselectReason || "原 OMP 配置已移除，请重新选择配置";
    }
  }
  return result;
}

const changes = new WeakMap<EngineHost, Set<string>>();

function acquireOfficialLocks(host: EngineHost, keys: readonly string[], busyMessage: string): () => void {
  const uniqueKeys = [...new Set(keys)];
  const locked = changes.get(host) ?? new Set<string>();
  for (const key of uniqueKeys) {
    if (locked.has(key)) throw httpError(409, busyMessage);
  }
  changes.set(host, locked);
  for (const key of uniqueKeys) locked.add(key);
  return () => {
    for (const key of uniqueKeys) locked.delete(key);
  };
}

export function assertOfficialSelectionStable(host: EngineHost, entryId: string, threadId: string) {
  if (entryId !== "opencode" && entryId !== "omp") return;
  const locked = changes.get(host);
  if (entryId === "opencode") {
    if (locked?.has("opencode")) throw httpError(409, "正在切换或移除账号，请稍后重试");
    return;
  }
  const thread = host.db.thread(threadId);
  const override = host.meta.getAccountOverride(threadId);
  if (override?.provider === "omp" && override.needsReselect) {
    throw httpError(409, override.reselectReason || "原 OMP 配置已移除，请先重新选择配置后再发送");
  }
  const boundAccount = ompSelection(host, thread);
  if (
    locked &&
    (locked.has("omp:thread:" + threadId) ||
      locked.has("omp:profile:" + boundAccount) ||
      locked.has("omp:default"))
  ) {
    throw httpError(409, "正在切换或变更 OMP 配置，请稍后重试");
  }
  // Check the binding before recording a user message or spawning a process.
  resolveOmpProfile(host.lookup(entryId), boundAccount);
}

/** Hold the same gate across CLI selection and session rebinding. No background switch on prompt. */
export async function withOfficialSelection<T>(
  host: EngineHost, entryId: OfficialEntryId, account: string, threadId: string | undefined,
  apply: (selection: { id: string; previous: string | null }) => Promise<T> | T,
): Promise<T> {
  const thread = threadId ? host.db.thread(threadId) : undefined;
  const previousOmp = entryId === "omp" ? ompSelection(host, thread) : undefined;
  const lockKeys =
    entryId === "opencode"
      ? ["opencode"]
      : threadId
        ? ["omp:thread:" + threadId, "omp:profile:" + account, ...(previousOmp ? ["omp:profile:" + previousOmp] : [])]
        : ["omp:default", "omp:profile:" + account, ...(previousOmp ? ["omp:profile:" + previousOmp] : [])];
  if (entryId === "omp" && threadId && changes.get(host)?.has("omp:default")) {
    throw httpError(409, "正在变更 OMP 默认配置，请稍后重试");
  }
  const release = acquireOfficialLocks(host, lockKeys, "账号切换或变更进行中，请稍后重试");
  try {
    const entry = host.lookup(entryId);
    if (thread && (thread.archived || thread.entryId !== entryId)) throw httpError(409, "当前对话不可换号");
    if (!entry.installed) throw httpError(409, "该机器未安装此入口");
    if (threadId && isThreadOccupied(host, threadId)) throw httpError(409, "对话仍有任务，请在完成后换号");
    if (entryId === "opencode") {
      const rows = await readOpenCodeAccounts(entry);
      const choice = rows.find(row => row.item.id === account && row.item.selectable);
      if (!choice || (thread && openCodeProvider(thread.modelId) !== choice.item.provider)) {
        throw httpError(409, "当前供应商没有这个可切换的账号，请刷新本机列表");
      }
      const provider = choice.item.provider;
      const previous = rows.find(r => r.item.provider === provider && r.item.active)?.item.id ?? null;
      const reload = [];
      for (const active of host.db.threads()) {
        if (active.entryId !== entryId) continue;
        if (isThreadOccupied(host, active.threadId)) {
          throw httpError(409, "这台机器仍有 OpenCode 任务，请在完成后切换供应商账号");
        }
        const session = host.sessions.get(active.threadId);
        if (session?.sid && !choice.item.active) {
          if (!session.restorable || active.acpSessionId !== session.sid) {
            throw httpError(409, "有 OpenCode 对话无法恢复原会话，请先关闭对应对话再换号");
          }
          reload.push(session);
        }
      }
      try {
        await activateOpenCodeAccount(entry, choice);
      } finally {
        // A switch can succeed while its readback fails. Clear cached bindings
        // lazily via the normal ACP session/load path even in that case.
        for (const session of reload) session.reloadOfficialAccount = true;
      }
      return await apply({ id: account, previous });
    }
    const previous = ompSelection(host, thread);
    const profile = resolveOmpProfile(entry, account);
    const target = await readOmpProfile(entry, profile, previous);
    const needsReselect = Boolean(thread && host.meta.getAccountOverride(thread.threadId)?.needsReselect);
    if (!target.item.selectable || (needsReselect && target.identities.length === 0)) {
      throw httpError(409, "此 OMP 配置尚未登录，请先重新登录或选择其他可用配置");
    }
    if (!thread) setOmpDefault(host.dir, profile);
    return await apply({ id: account, previous });
  } finally {
    release();
  }
}

/**
 * Remove a single OpenCode credential or OMP single-provider account strictly via official CLI.
 * Shares the same concurrency lock as `withOfficialSelection` and blocks when active tasks exist.
 */
export async function removeOfficialAccount(
  host: EngineHost,
  input: OfficialAccountRemoveInput,
): Promise<OfficialAccountRemoveResult> {
  const { entryId, account, targetProvider, expectedIdentityFingerprint } = input;
  const lockKeys =
    entryId === "opencode"
      ? ["opencode"]
      : ["omp:default", "omp:profile:" + account];
  const release = acquireOfficialLocks(host, lockKeys, "账号切换或移除进行中，请稍后重试");
  try {
    const entry = host.lookup(entryId);
    if (!entry.installed) throw httpError(409, "该机器未安装此入口");

    if (entryId === "opencode") {
      const rows = await readOpenCodeAccounts(entry);
      const choice = rows.find((row) => row.item.id === account && row.item.selectable);
      if (!choice) {
        throw httpError(404, "未找到可移除的 OpenCode 账号，请刷新本机列表");
      }
      const reload = [];
      for (const active of host.db.threads()) {
        if (active.entryId !== "opencode") continue;
        if (isThreadOccupied(host, active.threadId)) {
          throw httpError(409, "这台机器仍有活跃的 OpenCode 任务（运行中/排队中/待审批），请在完成后再移除账号");
        }
        const session = host.sessions.get(active.threadId);
        if (session?.sid && choice.item.active) {
          if (!session.restorable || active.acpSessionId !== session.sid) {
            throw httpError(409, "有 OpenCode 对话无法恢复原会话，请先关闭对应对话再移除当前账号");
          }
          reload.push(session);
        }
      }
      let remaining: Awaited<ReturnType<typeof removeOpenCodeAccount>> = [];
      try {
        remaining = await removeOpenCodeAccount(entry, choice);
      } finally {
        for (const session of reload) session.reloadOfficialAccount = true;
      }
      const hasRemainingForProvider = remaining.some((r) => r.item.provider === choice.item.provider);
      if (choice.item.active || !hasRemainingForProvider) {
        clearCliAuthExpiredSignal("opencode", { dataDir: host.dir, provider: choice.item.provider });
      }
      const accounts = await listOfficialAccounts(host, { entryId: "opencode" });
      return {
        entryId: "opencode",
        removedAccount: account,
        mode: "removed",
        message: `已通过官方 CLI 移除 OpenCode 账号（${choice.item.label}）`,
        affectedThreadIds: [],
        accounts,
      };
    }

    // OMP removal path: strictly via official CLI, never touching agent.db or deleting profile directories.
    const requiredFingerprint = expectedIdentityFingerprint?.trim();
    if (!requiredFingerprint) {
      throw httpError(400, "移除 OMP 账号必须提供最新身份指纹，请先刷新账号列表后再试");
    }

    // 1. Block if ANY OMP thread on this machine has active/queued/pending work.
    for (const thread of host.db.threads()) {
      if (thread.entryId !== "omp") continue;
      if (isThreadOccupied(host, thread.threadId)) {
        throw httpError(409, "这台机器仍有活跃的 OMP 任务（运行中/排队中/待审批），请在完成后再移除配置账号");
      }
    }

    const currentDefault = ompDefault(host.dir);
    const currentDefaultId = ompProfileId(currentDefault);
    const profile = resolveOmpProfile(entry, account);
    const target = await readOmpProfile(entry, profile, currentDefaultId);
    if (target.item.identityFingerprint !== requiredFingerprint) {
      throw httpError(409, "OMP 配置下的账号已发生变化，请刷新列表后重新确认移除");
    }

    // Capture pre-migration bound threads before updating default config.
    const preBoundThreadIds = new Set(
      host.db
        .threads()
        .filter((t) => t.entryId === "omp" && ompSelection(host, t) === account)
        .map((t) => t.threadId),
    );

    const findFallbackOmpProfile = async (): Promise<{ profile: string | null; id: string | null }> => {
      for (const candidate of ompProfiles(entry)) {
        if (candidate === profile) continue;
        try {
          const inspected = await readOmpProfile(entry, candidate, "");
          if (inspected.identities.length > 0) {
            return { profile: candidate, id: inspected.item.id };
          }
        } catch (err) {
          console.warn("[officialAccounts] inspect fallback omp profile failed:", err);
        }
      }
      return { profile: null, id: null };
    };

    // 2. If removing the active default profile and this logout will empty it, migrate default BEFORE logout.
    // Rollback ONLY if logout command itself fails or returns interactive_required (never after exitCode === 0).
    const distinctProviders = [...new Set(target.identities.map((i) => i.provider))];
    const willEmptyProfile =
      target.identities.length === 1 &&
      distinctProviders.length === 1 &&
      (!targetProvider || distinctProviders[0] === targetProvider);

    let preMigratedDefault = false;
    let nextDefault: string | null | undefined;
    if (currentDefaultId === account && willEmptyProfile) {
      const fallback = await findFallbackOmpProfile();
      setOmpDefault(host.dir, fallback.profile);
      preMigratedDefault = true;
      nextDefault = fallback.id;
    }

    let outcome: Awaited<ReturnType<typeof removeOmpAccount>>;
    try {
      outcome = await removeOmpAccount(entry, target, {
        targetProvider,
        expectedIdentityFingerprint: requiredFingerprint,
      });
    } catch (err) {
      if (preMigratedDefault) {
        setOmpDefault(host.dir, currentDefault);
      }
      throw err;
    }

    if (outcome.mode === "interactive_required") {
      if (preMigratedDefault) {
        setOmpDefault(host.dir, currentDefault);
      }
      const accounts = await listOfficialAccounts(host, { entryId: "omp" });
      return {
        entryId: "omp",
        removedAccount: account,
        mode: "interactive_required",
        message: outcome.message,
        fallbackCommand: outcome.fallbackCommand,
        affectedThreadIds: [],
        accounts,
      };
    }

    // Stage 1 (`omp auth-broker logout`) exited 0! Never roll back default migration on post-logout readback failure.
    const affectedThreadIds: string[] = [];
    const profileStillHasAccounts = Boolean(outcome.after && outcome.after.identities.length > 0);
    const profileEmptied = outcome.after ? outcome.after.identities.length === 0 : willEmptyProfile;
    let defaultMigrated = preMigratedDefault;

    if (profileStillHasAccounts) {
      if (preMigratedDefault) {
        setOmpDefault(host.dir, currentDefault);
        defaultMigrated = false;
        nextDefault = undefined;
      }
    } else if (profileEmptied) {
      if (currentDefaultId === account && !preMigratedDefault) {
        const fallback = await findFallbackOmpProfile();
        setOmpDefault(host.dir, fallback.profile);
        defaultMigrated = true;
        nextDefault = fallback.id;
      }

      // 3. Re-read host.db.threads() under lock after logout to catch every thread bound to the emptied profile.
      const latestThreads = host.db.threads().filter(
        (t) =>
          t.entryId === "omp" &&
          (preBoundThreadIds.has(t.threadId) ||
            ompSelection(host, t) === account ||
            host.meta.getAccountOverride(t.threadId)?.account === account),
      );
      for (const thread of latestThreads) {
        if (host.sessions.has(thread.threadId)) {
          await host.cancel(thread.threadId);
        }
        const prev = host.meta.getAccountOverride(thread.threadId);
        host.meta.setAccountOverride(thread.threadId, {
          provider: "omp",
          account: prev?.account ?? account,
          switchedAt: prev?.switchedAt ?? now(),
          ...(prev?.pendingBootstrap ? { pendingBootstrap: prev.pendingBootstrap } : {}),
          needsReselect: true,
          reselectReason: "原 OMP 配置已移除，请重新选择配置",
        });
        host.bus.emit({ type: "thread-updated", thread: host.meta.thread(host.db.thread(thread.threadId)) });
        affectedThreadIds.push(thread.threadId);
      }
    }

    const ompSignal = getCliAuthExpiredSignal("omp", { dataDir: host.dir });
    if (ompSignal && (ompSignal.profile == null || ompProfileId(ompSignal.profile) === account)) {
      clearCliAuthExpiredSignal("omp", { dataDir: host.dir, profile });
    }

    let accounts: OfficialAccountList;
    let refreshFailed = Boolean(outcome.readbackError);
    try {
      accounts = await listOfficialAccounts(host, { entryId: "omp" });
      if (accounts.warning && refreshFailed) {
        accounts = { ...accounts, warning: "账号已退出，但部分 OMP 配置刷新失败，请手动刷新。" };
      }
    } catch (err) {
      refreshFailed = true;
      console.warn("[officialAccounts] post-logout OMP account list refresh failed:", err);
      accounts = {
        entryId: "omp",
        installed: entry.installed,
        scope: "new-chats",
        items: [],
        warning: "账号已退出，但刷新列表失败，请手动刷新。",
      };
    }

    const message = refreshFailed
      ? defaultMigrated
        ? "账号已退出且默认配置已迁移，但刷新列表失败请手动刷新"
        : "账号已退出，但刷新列表失败请手动刷新"
      : outcome.message;

    return {
      entryId: "omp",
      removedAccount: account,
      mode: "removed",
      message,
      ...(nextDefault !== undefined ? { nextDefault } : {}),
      affectedThreadIds,
      accounts,
    };
  } finally {
    release();
  }
}

/** Capture just the unambiguous provider identities before the prompt. The final model can change. */
export async function captureOfficialAccounts(host: EngineHost, thread: ThreadRecord, entry: Entry): Promise<OfficialIdentity[]> {
  if (entry.id === "opencode") {
    const rows = await readOpenCodeAccounts(entry).catch(() => []);
    return rows.flatMap(r => r.item.active && r.identity ? [r.identity] : []);
  }
  if (entry.id !== "omp") return [];
  const activeId = ompSelection(host, thread);
  const profile = resolveOmpProfile(entry, activeId);
  const row = await readOmpProfile(entry, profile, activeId).catch(() => undefined);
  if (profile !== null && !row?.item.selectable) throw httpError(409, "无法核实当前 OMP 配置的登录状态，请重新登录或换号");
  return row?.identities ?? [];
}

export function identityForModel(identities: OfficialIdentity[] | undefined, model: string | null) {
  const provider = openCodeProvider(model);
  const matches = identities?.filter(row => row.provider === provider);
  return matches?.length === 1 ? matches[0] : undefined;
}
