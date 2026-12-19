import { join } from "node:path";
import { z } from "zod";
import {
  evaluateCandidateEligibility,
  ReportLennyCooldownRequestSchema,
  resolveGatewayCooldownFact,
  type ReportLennyCooldownRequest,
} from "../shared/contracts/lenny";
import {
  AutoResumePlan,
  isQuotaExhaustedCause,
  type ClassifyErrorInput,
  type ErrorCause,
  type GatewayRoutingResponse,
  type QuotaAccount,
} from "../shared/protocol";
import { atomic, read } from "../infra/gateway/storage";
import { withBoundedFileLock } from "../infra/gateway/moduleStorage";
import { guardAccount } from "../infra/gateway/redlineGate";
import {
  canonicalAgent,
  isAccountAutoSwitchExcluded,
  isVendorAutoSwitchEnabled,
  lockedAccount,
  readSelector,
  removed,
  type Selector,
} from "../infra/gateway/selector";
import { publicField } from "../infra/gateway/publicField";

export const SUPPORTED_AUTO_RESUME_ENTRIES = new Set(["lenny", "codex", "agy", "antigravity"]);

export function isSupportedAutoResumeEntry(entryId: string): boolean {
  return SUPPORTED_AUTO_RESUME_ENTRIES.has(entryId);
}

function isEntryProviderCompatible(entryId: string, provider: string): boolean {
  if (entryId === "lenny") return true;
  const canon = canonicalAgent(provider.trim().toLowerCase());
  if (entryId === "codex") return canon === "codex";
  if (entryId === "agy" || entryId === "antigravity") return canon === "antigravity";
  return false;
}

export const quotaFailure = (
  input: string | (ClassifyErrorInput & { errorEnvelope?: Pick<ErrorCause, "category"> | null }),
) => isQuotaExhaustedCause(input);
type Plan = z.infer<typeof AutoResumePlan>;
type Input = {
  entryId: string;
  threadId: string;
  provider: string;
  account?: string;
  retryCount: number;
  requestId?: string;
  hadToolSideEffect?: boolean;
  toolSummary?: string;
  gatewayAttemptsCount?: number;
  failedCallId?: string;
  failedTurnId?: string;
  modelId?: string;
  errorStatus?: number;
  errorCode?: string;
  errorMessage?: string;
};
const schema = z.object({
  plans: z.record(z.string(), AutoResumePlan),
  cooldowns: z.record(z.string(), z.number()),
});

type RoutingSnapshot = Pick<
  GatewayRoutingResponse,
  "lennyCooldowns" | "lennyPausedSources" | "poolExcluded" | "vendorAutoSwitch" | "autoSwitchExcluded"
>;

function isApiKeyPoolCandidate(provider: string, accountId?: string): boolean {
  const p = provider.trim().toLowerCase();
  const a = (accountId ?? "").trim().toLowerCase();
  return (
    p === "apikey" ||
    p.startsWith("apikey:") ||
    p.startsWith("apikey/") ||
    p.startsWith("lenny/apikey/") ||
    a.startsWith("apikey:") ||
    a.startsWith("apikey/") ||
    a.startsWith("lenny/apikey/")
  );
}

function findAccountById(accounts: readonly QuotaAccount[], targetId: string): QuotaAccount | undefined {
  const lower = targetId.toLowerCase();
  return accounts.find((a) => a.id === targetId) ?? accounts.find((a) => a.id.toLowerCase() === lower);
}

export class LennyAutoResume {
  private readonly dataDir: string;
  private file: string;
  private state: z.infer<typeof schema>;
  private timers = new Map<string, NodeJS.Timeout>();
  private closed = false;
  private attempts = new Map<string, symbol>();
  private activeWakes = new Set<string>();
  private generations = new Map<string, number>();
  private planGenerations = new WeakMap<Plan, number>();
  constructor(
    dir: string,
    private ops: {
      settings: () => { enabled: boolean; maxSwitchesPerTurn: number; allowWaitForReset: boolean };
      accounts: (source: string) => Promise<QuotaAccount[]>;
      refreshAccounts?: (source: string) => Promise<QuotaAccount[]>;
      select: (source: string, account: string) => Promise<void>;
      resume: (plan: Plan, account?: string) => unknown;
      notify: (id: string, message: string) => void;
      stopped?: (id: string, message: string, outcome: "error" | "cancelled") => void;
      valid: (id: string, requestId?: string) => boolean;
      routing?: () => Promise<RoutingSnapshot>;
      reportCooldown?: (req: ReportLennyCooldownRequest) => Promise<void> | void;
      gatewayUrl?: string;
    },
  ) {
    this.dataDir = dir;
    this.file = join(dir, "modules/account-gateway/lenny-auto-resume.json");
    this.state = schema.parse(read(this.file, { plans: {}, cooldowns: {} }));
    for (const p of Object.values(this.state.plans)) {
      this.planGenerations.set(p, this.bumpGeneration(p.threadId));
      this.arm(p);
    }
  }
  private readSelectorSafe(): Selector {
    try {
      return readSelector(this.dataDir);
    } catch (err) {
      console.warn("[LennyAutoResume] 读取选号配置失败，降级为空配置:", err);
      return { order: {}, excluded: {}, updatedAt: "" };
    }
  }
  private isVendorSwitchAllowed(selector: Selector, gwRouting: RoutingSnapshot | null, provider: string): boolean {
    if (!isVendorAutoSwitchEnabled(selector, provider)) return false;
    const canon = canonicalAgent(provider.trim().toLowerCase());
    if (gwRouting?.vendorAutoSwitch?.[canon] === false || gwRouting?.vendorAutoSwitch?.[provider] === false) {
      return false;
    }
    return true;
  }
  private buildProviderSets(gwRouting: RoutingSnapshot | null, provider: string) {
    const canon = canonicalAgent(provider.trim().toLowerCase());
    const rawLower = provider.trim().toLowerCase();
    const matchesProv = (p: string) => {
      const lower = p.trim().toLowerCase();
      return lower === rawLower || canonicalAgent(lower) === canon;
    };
    const poolExcludedSet = new Set(
      (gwRouting?.poolExcluded ?? []).filter((x) => matchesProv(x.provider)).map((x) => x.account.toLowerCase()),
    );
    const autoSwitchExcludedSet = new Set(
      (gwRouting?.autoSwitchExcluded ?? []).filter((x) => matchesProv(x.provider)).map((x) => x.account.toLowerCase()),
    );
    const pausedSource = Boolean(gwRouting?.lennyPausedSources?.some((s) => matchesProv(s)));
    return { canon, poolExcludedSet, autoSwitchExcludedSet, pausedSource };
  }
  private isCandidatePoolRemoved(
    selector: Selector,
    poolExcludedSet: ReadonlySet<string>,
    provider: string,
    candidate: QuotaAccount,
  ): boolean {
    const canon = canonicalAgent(provider.trim().toLowerCase());
    return (
      removed(selector, canon, candidate.id) ||
      removed(selector, provider, candidate.id) ||
      poolExcludedSet.has(candidate.id.toLowerCase()) ||
      (candidate as { poolRemoved?: boolean }).poolRemoved === true
    );
  }
  private isCandidateAutoSwitchBlocked(
    selector: Selector,
    autoSwitchExcludedSet: ReadonlySet<string>,
    provider: string,
    accountId: string,
  ): boolean {
    return (
      isAccountAutoSwitchExcluded(selector, provider, accountId) ||
      autoSwitchExcludedSet.has(accountId.toLowerCase())
    );
  }
  private cooldownKey(provider: string, accountId: string): string {
    return JSON.stringify([canonicalAgent(provider.trim().toLowerCase()), accountId.toLowerCase()]);
  }
  private resolveFallbackExhaustedAccount(
    selector: Selector,
    poolExcludedSet: ReadonlySet<string>,
    provider: string,
    accounts: readonly QuotaAccount[],
  ): string | undefined {
    const canon = canonicalAgent(provider.trim().toLowerCase());
    const locked = lockedAccount(selector, canon) ?? lockedAccount(selector, provider);
    if (locked) return locked;
    const isUsableInPool = (a: QuotaAccount) =>
      !this.isCandidatePoolRemoved(selector, poolExcludedSet, provider, a) &&
      a.state !== "off" &&
      !a.needsReauth &&
      a.authState !== "expired" &&
      a.state !== "needsLogin";
    const activeAccounts = accounts.filter(isUsableInPool);
    return activeAccounts.length === 1 ? activeAccounts[0]!.id : undefined;
  }
  private bumpGeneration(id: string): number {
    const next = (this.generations.get(id) ?? 0) + 1;
    this.generations.set(id, next);
    return next;
  }
  private isCurrentGeneration(id: string, gen: number): boolean {
    return !this.closed && this.generations.get(id) === gen;
  }
  private async readGatewayRouting(): Promise<RoutingSnapshot | null> {
    if (!this.ops.routing) return null;
    try {
      return await this.ops.routing();
    } catch (err) {
      console.warn("[LennyAutoResume] 读取网关路由快照失败，降级本地状态:", err);
      return null;
    }
  }
  private async emitCooldownReport(req: ReportLennyCooldownRequest) {
    const parsed = ReportLennyCooldownRequestSchema.parse(req);
    if (this.ops.reportCooldown) {
      try {
        await this.ops.reportCooldown(parsed);
      } catch (err) {
        console.warn("[LennyAutoResume] 回写网关冷却失败:", err);
      }
      return;
    }
    const gwUrl = this.ops.gatewayUrl ?? process.env.SYN_OWN_GATEWAY_URL;
    if (!gwUrl) return;
    try {
      await fetch(`${gwUrl.replace(/\/+$/, "")}/api/routing/lenny/cooldown`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(parsed),
        signal: AbortSignal.timeout(1500),
      });
    } catch (err) {
      console.warn("[LennyAutoResume] 上报网关冷却失败:", err);
    }
  }
  async reportTransientFailure(input: {
    source: string;
    accountId?: string;
    modelId?: string;
    status: number;
    code?: string;
    message?: string;
    resetAt?: string;
    durationMs?: number;
  }) {
    if (this.closed) return;
    const tier = input.status === 429 ? "quota_exhausted" : "transient_502";
    const now = Date.now();
    const resetMs = input.resetAt ? Date.parse(input.resetAt) : NaN;
    const durationMs = input.durationMs ?? (Number.isFinite(resetMs) && resetMs > now ? resetMs - now : tier === "quota_exhausted" ? 300_000 : 30_000);
    if (input.accountId) {
      this.state.cooldowns[this.cooldownKey(input.source, input.accountId)] = now + durationMs;
      this.save();
    }
    await this.emitCooldownReport({
      source: input.source,
      ...(input.accountId ? { accountId: input.accountId } : {}),
      ...(input.modelId ? { modelId: input.modelId } : {}),
      ...(input.code ? { errorFingerprint: input.code } : {}),
      tier,
      reason: input.message?.trim() || `HTTP ${input.status}`,
      ...(input.resetAt ? { resetAt: input.resetAt } : { durationMs }),
    });
  }
  plan(id: string) {
    return this.state.plans[id];
  }
  private save() {
    withBoundedFileLock(this.file + ".lock", () => {
      const now = Date.now();
      for (const [k, until] of Object.entries(this.state.cooldowns)) {
        if (!(until > now)) delete this.state.cooldowns[k];
      }
      atomic(this.file, JSON.stringify(this.state));
    });
  }
  isActivelyAttempting(id: string): boolean {
    return this.attempts.has(id) || this.activeWakes.has(id) || this.plan(id)?.state === "switching";
  }
  pending(id: string) {
    return this.isActivelyAttempting(id) || !!this.plan(id);
  }
  private stop(id: string, message: string, outcome: "error" | "cancelled" = "error") {
    this.clear(id);
    this.ops.notify(id, message);
    this.ops.stopped?.(id, message, outcome);
  }
  cancel(id: string) {
    this.bumpGeneration(id);
    if (this.pending(id)) this.stop(id, "自动续跑已取消", "cancelled");
  }
  private clear(id: string) {
    this.attempts.delete(id);
    this.activeWakes.delete(id);
    clearTimeout(this.timers.get(id));
    this.timers.delete(id);
    if (this.state.plans[id]) {
      delete this.state.plans[id];
      this.save();
    }
  }
  private arm(p: Plan) {
    const timer = setTimeout(
      () =>
        void this.wake(p).catch((error) => {
          console.warn("[LennyAutoResume] wake 失败:", error);
          if (this.plan(p.threadId) !== p) return;
          const code = (error as { code?: string | number })?.code;
          const suffix = code ? `（错误码 ${code}）` : "";
          this.stop(p.threadId, `自动续跑失败${suffix}，请手动继续`);
        }),
      Math.max(0, Date.parse(p.resumeAt) - Date.now()),
    );
    this.timers.set(p.threadId, timer.unref());
  }
  private async wake(p: Plan) {
    const gen = this.planGenerations.get(p);
    if (this.state.plans[p.threadId] !== p || this.closed || (gen !== undefined && !this.isCurrentGeneration(p.threadId, gen))) return;
    this.activeWakes.add(p.threadId);
    try {
      await this.wakeInternal(p, gen);
    } finally {
      this.activeWakes.delete(p.threadId);
    }
  }
  private async wakeInternal(p: Plan, gen: number | undefined) {
    if (this.state.plans[p.threadId] !== p || this.closed || (gen !== undefined && !this.isCurrentGeneration(p.threadId, gen))) return;
    guardAccount(p.provider, p.exhaustedAccount);
    const [initialAccounts, gwRouting] = await Promise.all([this.ops.accounts(p.provider), this.readGatewayRouting()]);
    if (this.state.plans[p.threadId] !== p || this.closed || (gen !== undefined && !this.isCurrentGeneration(p.threadId, gen))) return;
    const target = p.resumeAccount ?? p.exhaustedAccount;
    let accounts = initialAccounts;
    let candidate = findAccountById(accounts, target);
    const now = Date.now();
    const resumeAtMs = Date.parse(p.resumeAt);
    const resetTimeReached = Number.isFinite(resumeAtMs) && now >= resumeAtMs;
    if (
      p.state === "waiting_reset" &&
      resetTimeReached &&
      this.ops.refreshAccounts &&
      (!candidate || !candidate.available || candidate.stale || !["ready", "partial"].includes(candidate.state))
    ) {
      try {
        accounts = await this.ops.refreshAccounts(p.provider);
        if (this.state.plans[p.threadId] !== p || this.closed || (gen !== undefined && !this.isCurrentGeneration(p.threadId, gen))) return;
        candidate = findAccountById(accounts, target);
      } catch (err) {
        console.warn("[LennyAutoResume] 到点刷新额度失败，使用最新可读快照核判:", err);
      }
    }
    guardAccount(p.provider, target, candidate);
    const selector = this.readSelectorSafe();
    const { canon, poolExcludedSet, autoSwitchExcludedSet, pausedSource } = this.buildProviderSets(gwRouting, p.provider);
    const locked = lockedAccount(selector, canon) ?? lockedAccount(selector, p.provider);
    if (target !== p.exhaustedAccount && !this.isVendorSwitchAllowed(selector, gwRouting, p.provider)) {
      this.stop(p.threadId, "该厂商已关闭自动换号，已停止自动续跑");
      return;
    }
    const gwCd = candidate
      ? resolveGatewayCooldownFact(gwRouting?.lennyCooldowns, { source: p.provider, accountId: candidate.id, nowMs: now })
      : { cooldownUntilMs: null };
    const localCd =
      candidate && candidate.id.toLowerCase() !== p.exhaustedAccount.toLowerCase()
        ? (this.state.cooldowns[this.cooldownKey(p.provider, candidate.id)] ?? null)
        : null;
    const cooldownUntilMs = gwCd.cooldownUntilMs && localCd ? Math.max(gwCd.cooldownUntilMs, localCd) : (gwCd.cooldownUntilMs ?? localCd);
    const candidateRemoved = candidate ? this.isCandidatePoolRemoved(selector, poolExcludedSet, p.provider, candidate) : true;
    const candidateAutoSwitchBlocked = candidate
      ? this.isCandidateAutoSwitchBlocked(selector, autoSwitchExcludedSet, p.provider, candidate.id)
      : false;
    const elig = candidate
      ? evaluateCandidateEligibility({
          source: p.provider,
          accountId: candidate.id,
          nowMs: now,
          enabled: candidate.state !== "off",
          removed: candidateRemoved,
          pausedSource,
          lockedAccountId: locked,
          cooldownUntilMs,
          authState: candidate.needsReauth ? "expired" : candidate.authState,
          accountState: candidate.state,
          remainingPct: candidate.servablePct ?? candidate.primaryRemainingPct ?? candidate.bottleneckPct,
          quotaCollectionTimedOut: candidate.lastErrorCode === "timeout",
          isApiKeyPool: isApiKeyPoolCandidate(p.provider, candidate.id),
          allowApiKeyPool: false,
        })
      : { eligible: false, reasons: ["disabled"] as const };
    // L135: When reset boundary arrives and cached snapshot still predates reset (with resetExpired or refreshAccounts),
    // allow probing recovery if auth, pool status, lock, cooldown, and source pause are clean.
    const readAtMs = candidate?.readAt ? Date.parse(candidate.readAt) : NaN;
    const candResetMs = candidate?.nextResetAt ? Date.parse(candidate.nextResetAt) : NaN;
    const snapshotPredatesReset =
      Boolean(candidate?.resetExpired) ||
      (Boolean(this.ops.refreshAccounts) &&
        Number.isFinite(readAtMs) &&
        Number.isFinite(resumeAtMs) &&
        readAtMs < resumeAtMs);
    const resetBoundaryPassed =
      Boolean(candidate?.resetExpired) ||
      (Number.isFinite(candResetMs) && candResetMs <= now) ||
      (resetTimeReached && (!Number.isFinite(candResetMs) || candResetMs <= resumeAtMs));
    const hasOnlyStaleQuotaBlocker =
      elig.reasons.length === 0 || (elig.reasons.length === 1 && elig.reasons[0] === "quota_exhausted");
    const allowResetRecoveryProbe =
      p.state === "waiting_reset" &&
      !!candidate &&
      (!candidate.stale || Boolean(this.ops.refreshAccounts)) &&
      !candidateRemoved &&
      !(target !== p.exhaustedAccount && candidateAutoSwitchBlocked) &&
      !isApiKeyPoolCandidate(p.provider, candidate.id) &&
      candidate.state !== "off" &&
      !candidate.needsReauth &&
      candidate.authState !== "expired" &&
      candidate.state !== "needsLogin" &&
      resetTimeReached &&
      resetBoundaryPassed &&
      snapshotPredatesReset &&
      hasOnlyStaleQuotaBlocker;
    const candidateReady =
      !!candidate &&
      !candidateRemoved &&
      !(target !== p.exhaustedAccount && candidateAutoSwitchBlocked) &&
      ((candidate.available && !candidate.stale && ["ready", "partial"].includes(candidate.state) && elig.eligible) ||
        allowResetRecoveryProbe);
    const allowed =
      this.ops.settings().enabled &&
      (p.state === "switching" || this.ops.settings().allowWaitForReset) &&
      this.ops.valid(p.threadId, p.requestId) &&
      candidateReady;
    if (allowed && target !== p.exhaustedAccount) {
      if (locked && locked.toLowerCase() !== target.toLowerCase()) {
        this.stop(p.threadId, `当前来源已手动锁定账号 ${locked}，已取消自动切换`);
        return;
      }
      guardAccount(p.provider, target);
      await this.ops.select(p.provider, target);
    }
    if (this.plan(p.threadId) !== p || this.closed || (gen !== undefined && !this.isCurrentGeneration(p.threadId, gen))) return;
    if (!this.ops.settings().enabled) {
      this.stop(p.threadId, "全局自动续跑已关闭，已停止自动续跑");
      return;
    }
    if (!allowed || !this.ops.valid(p.threadId, p.requestId)) {
      this.stop(p.threadId, "自动续跑已停止，账号或对话状态已变化");
      return;
    }
    await Promise.resolve(this.ops.resume(p, target));
    this.clear(p.threadId);
  }
  async exhausted(input: Input) {
    if (!isSupportedAutoResumeEntry(input.entryId) || !isEntryProviderCompatible(input.entryId, input.provider) || this.closed) return;
    const { entryId, threadId, provider, retryCount } = input;
    const initialAccount = input.account?.trim() ?? "";
    const gen = this.bumpGeneration(threadId);
    if (isApiKeyPoolCandidate(provider, initialAccount) || isApiKeyPoolCandidate(provider, input.modelId)) {
      return this.stop(threadId, "按量 API Key 渠道额度受限，绝不自动借用其他付费渠道");
    }
    if ((input.gatewayAttemptsCount ?? 0) > 1) {
      return this.stop(threadId, "账号网关已完成候选切换尝试，不再叠加内核自动续跑");
    }
    if (initialAccount) {
      guardAccount(provider, initialAccount);
    } else if (entryId === "lenny") {
      return this.stop(threadId, "额度用尽，自动续跑未启用或账号无法确认");
    } else {
      guardAccount(provider, "probe-pending");
    }
    const selector = this.readSelectorSafe();
    if (!isVendorAutoSwitchEnabled(selector, provider)) {
      return this.stop(threadId, "该厂商已关闭自动换号，已停止自动续跑");
    }
    const canonProvider = canonicalAgent(provider.trim().toLowerCase());
    const locked = lockedAccount(selector, canonProvider) ?? lockedAccount(selector, provider);
    if (locked) {
      return this.stop(
        threadId,
        `当前来源已手动锁定账号 ${locked}，不自动切换其他账号；请解锁或更换订阅继续`,
      );
    }
    if (!this.ops.settings().enabled) {
      return this.stop(threadId, "全局自动续跑已关闭，已停止自动换号；请在设置或用量工作台开启");
    }
    if (
      publicField(provider) !== provider ||
      (initialAccount ? publicField(initialAccount) !== initialAccount : entryId === "lenny")
    ) {
      return this.stop(threadId, "额度用尽，自动续跑未启用或账号无法确认");
    }
    const attempt = Symbol();
    this.attempts.set(threadId, attempt);
    const active = () =>
      this.isCurrentGeneration(threadId, gen) &&
      this.attempts.get(threadId) === attempt &&
      this.ops.settings().enabled &&
      this.ops.valid(threadId, input.requestId);
    try {
      const [accounts, gwRouting] = await Promise.all([this.ops.accounts(provider), this.readGatewayRouting()]);
      if (!active()) {
        if (this.isCurrentGeneration(threadId, gen) && this.attempts.get(threadId) === attempt)
          this.stop(threadId, "对话或自动续跑设置已变化");
        return;
      }
      const latestSelector = this.readSelectorSafe();
      if (!this.isVendorSwitchAllowed(latestSelector, gwRouting, provider)) {
        this.stop(threadId, "该厂商已关闭自动换号，已停止自动续跑");
        return;
      }
      const latestLocked = lockedAccount(latestSelector, canonProvider) ?? lockedAccount(latestSelector, provider);
      if (latestLocked) {
        this.stop(
          threadId,
          `当前来源已手动锁定账号 ${latestLocked}，不自动切换其他账号；请解锁或更换订阅继续`,
        );
        return;
      }
      const { poolExcludedSet, autoSwitchExcludedSet, pausedSource } = this.buildProviderSets(gwRouting, provider);
      const account =
        initialAccount || this.resolveFallbackExhaustedAccount(latestSelector, poolExcludedSet, provider, accounts) || "";
      if (!account || publicField(account) !== account) {
        this.stop(threadId, "额度用尽，无法确认当前来源账号，已停止自动续跑");
        return;
      }
      guardAccount(provider, account);
      const old = findAccountById(accounts, account);
      if (!old) {
        this.stop(threadId, "额度用尽，原账号已不在可用号池");
        return;
      }
      guardAccount(provider, old.id, old);
      const now = Date.now();
      const resetAt = Date.parse(old.nextResetAt ?? "");
      const isTransient502 = input.errorStatus === 502 || input.errorStatus === 503 || input.errorStatus === 504;
      const cooldownUntil = isTransient502 ? now + 30_000 : (resetAt > now ? resetAt : now + 300_000);
      this.state.cooldowns[this.cooldownKey(provider, old.id)] = cooldownUntil;
      this.save();
      void this.emitCooldownReport({
        source: provider,
        accountId: old.id,
        ...(input.modelId ? { modelId: input.modelId } : {}),
        ...(input.errorCode ? { errorFingerprint: input.errorCode } : {}),
        tier: isTransient502 ? "transient_502" : "quota_exhausted",
        reason: input.errorMessage?.trim() || (isTransient502 ? `HTTP ${input.errorStatus}` : "额度用尽"),
        resetAt: new Date(cooldownUntil).toISOString(),
      });
      if (retryCount >= this.ops.settings().maxSwitchesPerTurn) {
        this.stop(
          threadId,
          `本轮换号续跑已达上限（${this.ops.settings().maxSwitchesPerTurn} 次），已停止自动重试，请检查账号额度或手动继续`,
        );
        return;
      }
      const available = accounts.find((a) => {
        if (!a.available || !["ready", "partial"].includes(a.state) || a.id.toLowerCase() === old.id.toLowerCase()) {
          return false;
        }
        if (this.isCandidateAutoSwitchBlocked(latestSelector, autoSwitchExcludedSet, provider, a.id)) {
          return false;
        }
        const gwCd = resolveGatewayCooldownFact(gwRouting?.lennyCooldowns, { source: provider, accountId: a.id, modelId: input.modelId, nowMs: now });
        const localCd = this.state.cooldowns[this.cooldownKey(provider, a.id)] ?? null;
        const cooldownUntilMs = gwCd.cooldownUntilMs && localCd ? Math.max(gwCd.cooldownUntilMs, localCd) : (gwCd.cooldownUntilMs ?? localCd);
        return evaluateCandidateEligibility({
          source: provider,
          accountId: a.id,
          modelId: input.modelId,
          nowMs: now,
          enabled: a.state !== "off",
          removed: this.isCandidatePoolRemoved(latestSelector, poolExcludedSet, provider, a),
          pausedSource,
          lockedAccountId: latestLocked,
          cooldownUntilMs,
          authState: a.needsReauth ? "expired" : a.authState,
          accountState: a.state,
          remainingPct: a.servablePct ?? a.primaryRemainingPct ?? a.bottleneckPct,
          quotaCollectionTimedOut: a.lastErrorCode === "timeout",
          isApiKeyPool: isApiKeyPoolCandidate(provider, a.id),
          allowApiKeyPool: false,
        }).eligible;
      });
      const plan: Plan = {
        threadId,
        provider,
        exhaustedAccount: account,
        requestId: input.requestId,
        ...(input.failedCallId ? { failedCallId: input.failedCallId } : {}),
        ...(input.failedTurnId ? { failedTurnId: input.failedTurnId } : {}),
        retryCount: retryCount + 1,
        hadToolSideEffect: input.hadToolSideEffect === true,
        ...(input.toolSummary ? { toolSummary: input.toolSummary } : {}),
        reason: isTransient502 ? `上游波动 (${input.errorStatus})` : "额度用尽",
        state: "waiting_reset",
        resumeAt: new Date(now).toISOString(),
      };
      this.planGenerations.set(plan, gen);
      if (available && this.ops.valid(threadId, input.requestId)) {
        guardAccount(provider, available.id, available);
        plan.state = "switching";
        plan.resumeAccount = available.id;
        this.state.plans[threadId] = plan;
        this.save();
        await this.ops.select(provider, available.id);
        if (active() && this.state.plans[threadId] === plan) {
          const switchMsg =
            entryId === "lenny"
              ? "额度用尽，已设置同来源首选账号 " + available.id + "，正在继续"
              : "额度用尽，已为当前对话切换至账号 " + available.id + "，正在继续";
          this.ops.notify(threadId, switchMsg);
          await Promise.resolve(this.ops.resume(plan, available.id));
          this.clear(threadId);
        } else if (this.isCurrentGeneration(threadId, gen) && !this.closed && this.plan(threadId) === plan) {
          this.stop(threadId, "对话或自动续跑设置已变化");
        }
        return;
      }
      const resetting = accounts
        .filter((a) => {
          if (isApiKeyPoolCandidate(provider, a.id)) return false;
          if (a.id.toLowerCase() === old.id.toLowerCase()) return true;
          return (
            a.state === "exhausted" &&
            !this.isCandidatePoolRemoved(latestSelector, poolExcludedSet, provider, a) &&
            !this.isCandidateAutoSwitchBlocked(latestSelector, autoSwitchExcludedSet, provider, a.id)
          );
        })
        .map((a) => ({ account: a.id, time: Date.parse(a.nextResetAt ?? "") }))
        .filter((a) => a.time > now && a.time <= now + 86400000)
        .sort((a, b) => a.time - b.time)[0];
      const reset = resetting?.time;
      if (
        !this.ops.settings().allowWaitForReset ||
        !Number.isFinite(reset) ||
        !this.ops.valid(threadId, input.requestId) ||
        !this.isCurrentGeneration(threadId, gen)
      ) {
        this.stop(threadId, "额度用尽，没有可用账号或可靠的重置时间，请手动继续");
        return;
      }
      plan.resumeAccount = resetting.account;
      plan.resumeAt = new Date(reset).toISOString();
      this.state.plans[threadId] = plan;
      this.save();
      this.arm(plan);
      this.ops.notify(
        threadId,
        "额度用尽，将于 " +
          new Date(reset).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" }) +
          " 自动续跑",
      );
    } catch (error) {
      console.warn("[LennyAutoResume] exhausted 处理失败:", error);
      if (this.isCurrentGeneration(threadId, gen) && this.attempts.get(threadId) === attempt) {
        const code = (error as { code?: string | number })?.code;
        const suffix = code ? `（错误码 ${code}）` : "";
        this.stop(threadId, `无法自动续跑${suffix}，请检查同来源账号状态`);
      }
    } finally {
      if (this.attempts.get(threadId) === attempt) {
        this.attempts.delete(threadId);
      }
    }
  }
  dispose() {
    this.closed = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
  }
}

export const UniversalAutoResume = LennyAutoResume;
export type UniversalAutoResume = LennyAutoResume;
