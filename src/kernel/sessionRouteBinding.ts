import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { resolveMagpiePaths } from "../adapters/legacy-magpie/paths";
import { resolveExactSessionAccount } from "../adapters/legacy-magpie/routerStateProjection";
import { RouteAttribution, type ThreadRecord } from "../shared/protocol";
import { routingAlias } from "../adapters/legacy-magpie/liveFeed";
import { atomic, read } from "../infra/gateway/storage";

const MAX_ROUTE_ENTRIES = 2000;

export type ThreadRouteAttribution = z.infer<typeof RouteAttribution>;

export function isStickyAgyEntryId(entryId: string | null | undefined): boolean {
  return entryId === "agy" || entryId === "antigravity";
}

function normalizeNonEmpty(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Persists and enforces lifetime per-thread AGY account bindings in
 * `modules/usage/thread-routes.json`:
 * 1. Bind-on-connect: locks `session_accounts[acpSessionId]` as soon as `acpSessionId` exists.
 * 2. Immutable once bound: turn settlement or background probes never overwrite an existing `.account`.
 * 3. Auto-heal on read: if `thread-routes.json` drifted from `session_accounts[acpSessionId]`, heal back.
 * 4. Zero `pool_current` / `last_selected_email` fallback: unbound legacy/historical threads keep `account: null`.
 */
export class SessionRouteBindingStore {
  readonly filePath: string;
  private routes: Partial<Record<string, ThreadRouteAttribution>>;
  private routesRevision = 0;
  private readonly agyRouteCache = new Map<
    string,
    { key: string; value: ThreadRouteAttribution | undefined }
  >();
  private readonly tickStatStamps = new Map<string, string>();
  private tickFlushScheduled = false;
  private dirty = false;
  private flushTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(dir: string) {
    this.filePath = path.join(dir, "modules/usage/thread-routes.json");
    this.routes = z.record(z.string(), RouteAttribution).catch({}).parse(read(this.filePath, {}));
    this.enforceEntryCap();
  }

  private enforceEntryCap(): void {
    const keys = Object.keys(this.routes);
    if (keys.length <= MAX_ROUTE_ENTRIES) return;
    const excess = keys.length - MAX_ROUTE_ENTRIES;
    for (let i = 0; i < excess; i++) {
      delete this.routes[keys[i]!];
    }
  }

  private scheduleDeferredFlush(): void {
    this.dirty = true;
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      if (!this.dirty) return;
      this.flush();
    }, 20);
    this.flushTimer.unref();
  }

  flush(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    if (!this.dirty) return;
    this.dirty = false;
    this.persist();
  }

  private statStamp(filePath: string): string {
    const cached = this.tickStatStamps.get(filePath);
    if (cached !== undefined) return cached;
    let stamp = "missing";
    try {
      const st = fs.statSync(filePath, { throwIfNoEntry: false });
      if (st?.isFile()) stamp = `${st.ino}:${st.size}:${st.mtimeMs}`;
    } catch {
      stamp = "missing";
    }
    this.tickStatStamps.set(filePath, stamp);
    if (!this.tickFlushScheduled) {
      this.tickFlushScheduled = true;
      queueMicrotask(() => {
        this.tickStatStamps.clear();
        this.tickFlushScheduled = false;
      });
    }
    return stamp;
  }

  private markRoutesMutated(threadId?: string): void {
    this.routesRevision++;
    if (threadId) {
      this.agyRouteCache.delete(threadId);
    } else {
      this.agyRouteCache.clear();
    }
  }

  get(threadId: string): ThreadRouteAttribution | undefined {
    return this.routes[threadId];
  }

  snapshot(): Partial<Record<string, ThreadRouteAttribution>> {
    return { ...this.routes };
  }

  /**
   * Compatibility helper used by the legacy `AcpEngine.routes` proxy so direct
   * bracket writes/deletes stay synchronized with `SessionRouteBindingStore`.
   */
  setCompatibilityRoute(threadId: string, route: ThreadRouteAttribution | undefined): void {
    if (route === undefined) {
      delete this.routes[threadId];
    } else {
      this.routes[threadId] = route;
      this.enforceEntryCap();
    }
    this.markRoutesMutated(threadId);
    this.persist();
  }

  delete(threadId: string): boolean {
    if (!(threadId in this.routes)) return false;
    delete this.routes[threadId];
    this.markRoutesMutated(threadId);
    this.persist();
    return true;
  }

  private persist(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    this.dirty = false;
    this.enforceEntryCap();
    atomic(this.filePath, JSON.stringify(this.routes));
  }

  private buildAgyRoute(
    configHome: string,
    account: string,
    why: string,
    existing?: ThreadRouteAttribution,
  ): ThreadRouteAttribution {
    const source = existing?.source && existing.source !== "agy" ? existing.source : "antigravity";
    return {
      ...(existing ?? {}),
      source,
      account,
      alias: routingAlias(configHome, source, account) ?? existing?.alias ?? null,
      why,
      accessMode: existing?.accessMode ?? "gateway",
    };
  }

  /**
   * Bind an AGY thread immediately on connect/load when `acpSessionId` is known.
   * Never overwrites an already-bound account unless `session_accounts` itself
   * holds a different exact account (auto-heal).
   */
  bindOnConnect(
    threadId: string,
    entryId: string,
    acpSessionId: string | null | undefined,
    configHome: string,
  ): ThreadRouteAttribution | undefined {
    if (!isStickyAgyEntryId(entryId)) return this.routes[threadId];
    const sid = normalizeNonEmpty(acpSessionId);
    if (!sid) return this.routes[threadId];

    const exactAccount = resolveExactSessionAccount(sid, configHome);
    const existing = this.routes[threadId];
    const existingAccount = normalizeNonEmpty(existing?.account);

    if (!exactAccount) {
      return existing;
    }

    if (existingAccount === exactAccount) {
      return existing;
    }

    const healed = existingAccount !== null && existingAccount !== exactAccount;
    const next = this.buildAgyRoute(
      configHome,
      exactAccount,
      healed ? "会话绑定账号（已自愈校准）" : "会话绑定账号",
      existing,
    );
    this.routes[threadId] = next;
    this.enforceEntryCap();
    this.markRoutesMutated(threadId);
    this.persist();
    return next;
  }

  /**
   * Resolve a thread's AGY route attribution for reads (`snapshot`, `thread` detail, preflight).
   * Auto-heals misbound historical records against `session_accounts[acpSessionId]`.
   * NEVER falls back to `pool_current` or `last_selected_email`.
   */
  resolveAgyThreadRoute(
    thread: Pick<ThreadRecord, "threadId" | "entryId" | "acpSessionId">,
    configHome: string,
  ): ThreadRouteAttribution | undefined {
    if (!isStickyAgyEntryId(thread.entryId)) return this.routes[thread.threadId];

    const sid = normalizeNonEmpty(thread.acpSessionId);
    const magpiePaths = resolveMagpiePaths({ magpieConfigDir: configHome });
    const routerStamp = this.statStamp(magpiePaths.routerStateFile);
    const providersStamp = this.statStamp(path.join(magpiePaths.configHome, "providers.json"));
    const cacheKey = `${configHome}\0${this.routesRevision}\0${sid ?? ""}\0${routerStamp}\0${providersStamp}`;
    const cached = this.agyRouteCache.get(thread.threadId);
    if (cached && cached.key === cacheKey) {
      return cached.value;
    }

    const existing = this.routes[thread.threadId];
    const existingAccount = normalizeNonEmpty(existing?.account);
    const exactAccount = sid ? resolveExactSessionAccount(sid, configHome) : null;

    let resolved: ThreadRouteAttribution | undefined;
    if (exactAccount) {
      if (existingAccount && existingAccount !== exactAccount) {
        const healed = this.buildAgyRoute(
          configHome,
          exactAccount,
          "会话绑定账号（已自愈校准）",
          existing,
        );
        this.routes[thread.threadId] = healed;
        this.enforceEntryCap();
        this.markRoutesMutated(thread.threadId);
        this.scheduleDeferredFlush();
        resolved = healed;
      } else if (!existingAccount) {
        resolved = this.buildAgyRoute(configHome, exactAccount, "会话绑定账号", existing);
      } else {
        resolved = existing;
      }
    } else if (existingAccount) {
      resolved = existing;
    } else {
      // Legacy/unbound session without session_accounts entry: keep account: null, never pool_current.
      resolved = existing ? { ...existing, account: null } : undefined;
    }

    if (this.agyRouteCache.size >= 1024 && !this.agyRouteCache.has(thread.threadId)) {
      const oldest = this.agyRouteCache.keys().next().value;
      if (oldest !== undefined) this.agyRouteCache.delete(oldest);
    }
    this.agyRouteCache.set(thread.threadId, {
      key: `${configHome}\0${this.routesRevision}\0${sid ?? ""}\0${routerStamp}\0${providersStamp}`,
      value: resolved,
    });
    return resolved;
  }

  /**
   * Resolve the authoritative immutable account (if any) before turn settlement.
   */
  resolveImmutableAccount(
    threadId: string,
    acpSessionId: string | null | undefined,
    configHome: string,
  ): { account: string; alias: string | null; healed: boolean } | null {
    const sid = normalizeNonEmpty(acpSessionId);
    const exactAccount = sid ? resolveExactSessionAccount(sid, configHome) : null;
    const existingAccount = normalizeNonEmpty(this.routes[threadId]?.account);

    if (exactAccount) {
      return {
        account: exactAccount,
        alias: routingAlias(configHome, "antigravity", exactAccount),
        healed: Boolean(existingAccount && existingAccount !== exactAccount),
      };
    }

    if (existingAccount) {
      return {
        account: existingAccount,
        alias:
          this.routes[threadId]?.alias ??
          routingAlias(configHome, this.routes[threadId]?.source || "antigravity", existingAccount),
        healed: false,
      };
    }

    return null;
  }

  /**
   * Persist explicit manual account switch attribution for a thread without
   * mutating global routing or other threads.
   */
  setManualSwitchRoute(
    threadId: string,
    source: string,
    account: string,
    configHome: string,
    accessMode: "gateway" | "lenny-pool" | "official-cli" = "gateway",
  ): ThreadRouteAttribution {
    const next: ThreadRouteAttribution = {
      source,
      account,
      alias: routingAlias(configHome, source, account) ?? null,
      why: "手动换号",
      accessMode,
    };
    this.routes[threadId] = next;
    this.enforceEntryCap();
    this.markRoutesMutated(threadId);
    this.persist();
    return next;
  }

  /**
   * Persist route attribution after turn settlement, enforcing lifetime immutability
   * for sticky AGY entries.
   */
  recordTurnRoute(
    threadId: string,
    entryId: string,
    candidate: ThreadRouteAttribution,
    acpSessionId: string | null | undefined,
    configHome: string,
  ): ThreadRouteAttribution {
    if (!isStickyAgyEntryId(entryId)) {
      this.routes[threadId] = candidate;
      this.markRoutesMutated(threadId);
      this.persist();
      return candidate;
    }

    const immutable = this.resolveImmutableAccount(threadId, acpSessionId, configHome);
    if (immutable) {
      const candidateAccount = normalizeNonEmpty(candidate.account);
      const mismatched = Boolean(candidateAccount && candidateAccount !== immutable.account);
      const locked: ThreadRouteAttribution = {
        ...candidate,
        source: candidate.source || "antigravity",
        account: immutable.account,
        alias: immutable.alias ?? candidate.alias ?? null,
        why: mismatched
          ? immutable.healed
            ? "会话绑定账号（已自愈校准）"
            : "会话绑定账号（已锁定）"
          : candidate.why,
        ...(mismatched ? { decision: undefined } : {}),
      };
      this.routes[threadId] = locked;
      this.markRoutesMutated(threadId);
      this.persist();
      return locked;
    }

    this.routes[threadId] = candidate;
    this.markRoutesMutated(threadId);
    this.persist();
    return candidate;
  }
}
