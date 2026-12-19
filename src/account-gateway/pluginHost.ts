import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { maskAccountSecrets, registerAccountSecrets, StaleAuthWriteError } from "./accountVault";
import { LENNY_SOURCES } from "../infra/gateway/quotas";
import { fail, isRow, type Row } from "../infra/gateway/storage";
import { assertNotClaudeTeamSource, guardAccount } from "../infra/gateway/redlineGate";
import { createBlackboxLogger, redactSecrets, type BlackboxLogger } from "../shared/blackbox";
import {
  PluginRuntime,
  findInstalledPluginEntry,
  type FromWorker,
  type Operation,
  type Plugin,
  type PluginRequestMeta,
  type ToWorker,
  type WireError,
} from "./pluginWorker";
import {
  PluginTimeoutError,
  WorkerTerminatedError,
  createInitialStatuses,
  fromWireError,
  isEligibleSlot,
  readSlotAuth,
  readSourceSlots,
  sanitizePluginError,
  stripFraming,
  toWireError,
  type AuthContext,
  type Child,
  type HostOptions,
  type Pending,
  type PluginUsageResult,
  type PluginWorkerStatus,
  type Source,
  type WorkerRec,
} from "./pluginHostTypes";
import {
  handleWorkerHead,
  refWorkerHandles,
  retireWorkerProcess,
  spawnWorkerProcess,
  tapInProcessBody,
  writeWorkerFrame,
  type WorkerHostAdapter,
} from "./pluginHostWorker";

export {
  PluginTimeoutError,
  type AuthContext,
  type HostOptions,
  type Plugin,
  type PluginUsageResult,
  type PluginWorkerStatus,
  type Source,
};

export class PluginHost {
  constructor(
    private configHome: string,
    private options: HostOptions = {},
  ) {}

  private statuses = createInitialStatuses();
  private activeUsage = new Map<Source, { id: number; done: Promise<void>; finish(): void }>();
  private usageQueues = new Map<Source, Promise<PluginUsageResult[]>>();
  private manualAt = new Map<string, number>();
  private backoff = new Map<string, { until: number; reason: string; attempts: number; lastAttempt: number }>();
  private workers = new Map<Source, WorkerRec>();
  private consecutiveCrashes = new Map<Source, number>();
  private workerStartedAt = new Map<Source, number>();
  private inflight = new Set<Pending>();
  private runtimes = new Map<Source, PluginRuntime>();
  private authContext = new AsyncLocalStorage<AuthContext>();
  private saved = new Map<Source, Row>();
  private reaping = new Set<Promise<void>>();
  private seq = 0;
  private closed = false;
  private closing?: Promise<void>;
  private logger?: BlackboxLogger;

  private readonly workerHost: WorkerHostAdapter = {
    workers: this.workers,
    statuses: this.statuses,
    reaping: this.reaping,
    isClosed: () => this.closed,
    cooldownMs: () => this.cooldownMs(),
    onWorkerSpawned: (source) => {
      this.workerStartedAt.set(source, Date.now());
    },
    recordCrashCooldownMs: (source) => this.recordCrashCooldownMs(source),
    log: (level, message) => this.log(level, message),
    onWorkerFrame: (rec, frame) => this.onWorkerFrame(rec, frame),
    settleOk: (p, value) => this.settleOk(p, value),
    failCall: (p, error) => this.failCall(p, error),
    finishPending: (p) => this.finishPending(p),
    markOutcome: (p, ok, error) => this.markOutcome(p, ok, error),
    resetStreamIdle: (p) => this.resetStreamIdle(p),
  };

  private log(level: "warn" | "error", message: string) {
    try {
      const safe = redactSecrets(maskAccountSecrets(message));
      if (this.options.onLog) this.options.onLog(level, safe);
      else
        (this.logger ??= createBlackboxLogger({
          name: "account-gateway-plugins",
        })).write(level, safe);
    } catch {
      /* Diagnostics never affect the call path. */
    }
  }
  private timeoutFor(kind: Operation["method"]) {
    return kind === "request"
      ? this.options.requestTimeoutMs ?? 120000
      : kind === "models"
        ? this.options.modelsTimeoutMs ?? 20000
        : this.options.usageTimeoutMs ?? 20000;
  }
  private cooldownMs() {
    return this.options.cooldownMs ?? 5000;
  }
  private recordCrashCooldownMs(source: Source): number {
    const now = Date.now();
    const startedAt = this.workerStartedAt.get(source);
    const prev = startedAt !== undefined && now - startedAt > 60_000 ? 0 : (this.consecutiveCrashes.get(source) ?? 0);
    const next = prev + 1;
    this.consecutiveCrashes.set(source, next);
    this.workerStartedAt.delete(source);
    const baseCooldown = this.cooldownMs();
    const maxCooldownMs = Math.max(baseCooldown, 60_000);
    return Math.min(maxCooldownMs, baseCooldown * 2 ** Math.min(next - 1, 4));
  }

  private slots(source: Source) {
    return readSourceSlots(this.configHome, source);
  }
  usageAccountIds(source: Source): string[] {
    const ids = [
      ...(this.options.listAccounts?.(source) ?? []),
      ...this.slots(source).filter(s => isEligibleSlot(this.options, source, s)).map(s => s.accountId),
    ];
    return [...new Map(ids.map(id => [id.toLowerCase(), id])).values()];
  }
  slotReadAuth(source: Source, context: AuthContext): Row | undefined {
    return readSlotAuth(this.configHome, this.options, source, context);
  }
  slotUsageAuth(source: Source, context: AuthContext): Row | undefined {
    return context.kind === "usage" ? this.slotReadAuth(source, context) : undefined;
  }
  private async readAuth(source: Source): Promise<Row> {
    const context = this.authContext.getStore();
    if (!context || context.signal.aborted) throw new StaleAuthWriteError();
    const saved = this.saved.get(source);
    const fromMemory = context.accountId === undefined || (typeof saved?.accountId === "string" && saved.accountId.toLowerCase() === context.accountId.toLowerCase());
    const value = (fromMemory ? saved : undefined) ?? (this.options.getAuth ? await this.options.getAuth(source, context) :
      this.slotReadAuth(source, context));
    const row = isRow(value) ? value : {};
    if (context.accountId !== undefined && (typeof row.accountId !== "string" || row.accountId.toLowerCase() !== context.accountId.toLowerCase())) throw new StaleAuthWriteError();
    registerAccountSecrets(row);
    if (context.signal.aborted) throw new StaleAuthWriteError();
    guardAccount(source, row.accountId, row);
    return row;
  }
  private async saveAuth(source: Source, value: Row) {
    registerAccountSecrets(value);
    const context = this.authContext.getStore();
    if (!context || context.signal.aborted) throw new StaleAuthWriteError();
    guardAccount(source, value.accountId, value);
    if (value.rotating && !this.options.setAuth)
      fail("轮换刷新需要 setAuth 持久化回调", 503);
    await this.options.setAuth?.(source, value, context);
    if (context.signal.aborted) throw new StaleAuthWriteError();
    if (!this.options.setAuth) this.saved.set(source, value);
  }

  private anyPending(source: Source) {
    for (const p of this.inflight) if (p.source === source) return true;
    return false;
  }
  private markOutcome(p: Pending, ok: boolean, error?: unknown) {
    if (p.outcomeRecorded) return;
    p.outcomeRecorded = true;
    const st = this.statuses.get(p.source)!;
    st.lastDurationMs = Date.now() - p.startedAt;
    if (ok) {
      if (p.kind !== "usage") st.lastOkAt = Date.now();
      st.cooldownUntil = null;
      this.consecutiveCrashes.set(p.source, 0);
      st.state = this.anyPending(p.source) ? "running" : "idle";
    } else {
      st.lastErrorAt = Date.now();
      st.lastError = sanitizePluginError(error).message;
      st.state = "degraded";
    }
  }
  private settleOk(p: Pending, value: unknown) {
    if (p.settled) return;
    p.settled = true;
    p.resolve(value);
  }
  private failCall(p: Pending, error: unknown) {
    const safe = sanitizePluginError(error);
    if (p.streamOpen) {
      p.streamOpen = false;
      try {
        p.controller?.error(safe);
      } catch {
        /* Stream already closed. */
      }
    }
    if (!p.settled) {
      p.settled = true;
      p.reject(safe);
    }
    this.markOutcome(p, false, safe);
  }
  private interruptCall(p: Pending, reason: unknown) {
    p.interrupted = true;
    if (p.streamOpen) {
      p.streamOpen = false;
      try {
        p.controller?.error(reason);
      } catch {
        /* Stream already closed. */
      }
    }
    if (!p.settled) {
      p.settled = true;
      p.reject(reason);
    }
  }
  private closeStream(p: Pending) {
    if (!p.streamOpen) return;
    p.streamOpen = false;
    try {
      p.controller?.close();
    } catch {
      /* Stream already errored. */
    }
  }
  private finishPending(p: Pending) {
    if (p.done) return;
    p.done = true;
    p.authAbort.abort();
    p.auth.onAuthFinished?.();
    clearTimeout(p.timer);
    if (p.signal && p.onSignalAbort)
      p.signal.removeEventListener("abort", p.onSignalAbort);
    this.inflight.delete(p);
    const rec = p.rec;
    if (rec) {
      rec.pending.delete(p.id);
      if (!rec.retired && rec.pending.size === 0) refWorkerHandles(rec, false);
    }
  }

  private newPending(
    source: Source,
    kind: Operation["method"],
    signal?: AbortSignal,
    accountId?: string,
    suppressTimeoutMetric = false,
  ): Pending {
    const authAbort = new AbortController();
    const p = {
      authAbort,
      auth: { opId: randomUUID(), signal: authAbort.signal, accountId, kind },
      id: ++this.seq,
      source,
      kind,
      startedAt: Date.now(),
      runInContext: AsyncLocalStorage.snapshot() as <T>(fn: () => T) => T,
      settled: false,
      done: false,
      interrupted: false,
      draining: false,
      timeoutInitiator: false,
      suppressTimeoutMetric,
      outcomeRecorded: false,
      streamOpen: false,
    } as Pending;
    p.promise = new Promise((resolve, reject) => {
      p.resolve = resolve;
      p.reject = reject;
    });
    p.timer = setTimeout(() => this.onDeadline(p), this.timeoutFor(kind));
    if (signal) {
      p.signal = signal;
      p.onSignalAbort = () => this.onUserAbort(p, signal.reason);
      signal.addEventListener("abort", p.onSignalAbort, { once: true });
    }
    this.inflight.add(p);
    const st = this.statuses.get(source)!;
    if (st.state === "idle") st.state = "running";
    return p;
  }

  private onDeadline(p: Pending) {
    if (p.done) return;
    const st = this.statuses.get(p.source)!;
    if (!p.suppressTimeoutMetric) {
      st.timeoutCount++;
      st.state = "degraded";
      st.cooldownUntil = Date.now() + this.cooldownMs();
    }
    p.timeoutInitiator = true;
    if ([p, ...(p.rec?.pending.values() ?? [])].some(other =>
      (other.auth.keepAuthUntil ?? 0) > Date.now() && !other.authAbort.signal.aborted)) {
      const error = new PluginTimeoutError();
      this.onUserAbort(p, error);
      this.markOutcome(p, false, error);
      return;
    }
    if (p.rec && [...p.rec.pending.values()].some(other => other !== p && !other.done)) {
      this.onUserAbort(p, new PluginTimeoutError());
    } else if (p.rec) {
      retireWorkerProcess(p.rec, { reason: "deadline" }, this.workerHost);
    } else {
      const error = new PluginTimeoutError();
      p.ac?.abort(error);
      this.failCall(p, error);
      this.finishPending(p);
    }
  }
  private resetStreamIdle(p: Pending) {
    clearTimeout(p.timer);
    p.timer = setTimeout(() => {
      if (p.done) return;
      const error = new PluginTimeoutError("Plugin stream idle timeout");
      this.statuses.get(p.source)!.timeoutCount++;
      this.onUserAbort(p, error);
      this.markOutcome(p, false, error);
    }, this.options.streamIdleMs ?? 300000);
  }
  private onUserAbort(p: Pending, reason: unknown) {
    if (p.done || p.interrupted) return;
    const remaining = (p.auth.keepAuthUntil ?? 0) - Date.now();
    const preserveAuth = remaining > 0 && !p.authAbort.signal.aborted;
    p.draining = preserveAuth;
    if (!preserveAuth) p.authAbort.abort();
    if (p.rec && !p.rec.retired)
      writeWorkerFrame(p.rec, { type: "cancel", id: p.id, preserveAuth }, this.workerHost);
    this.interruptCall(p, reason);
    p.ac?.abort(reason);
    if (preserveAuth || p.rec) {
      clearTimeout(p.timer);
      p.timer = setTimeout(() => this.finishInterrupted(p), preserveAuth ? remaining : this.timeoutFor(p.kind)).unref();
    } else this.finishPending(p);
  }
  private finishInterrupted(p: Pending) {
    this.finishPending(p);
    // Do not reap a peer performing another account's pending refresh.
    if (p.rec && !p.rec.retired && !p.rec.pending.size)
      retireWorkerProcess(p.rec, { reason: "cancel drain deadline" }, this.workerHost);
  }

  private invoke(
    source: Source,
    op: Operation,
    signal?: AbortSignal,
    accountId?: string,
  ): Promise<unknown> {
    const p = this.newPending(source, op.method, signal, accountId);
    return this.dispatchPending(p, op, signal);
  }
  private dispatchPending(p: Pending, op: Operation, signal?: AbortSignal) {
    const source = p.source;
    void (async () => {
      try {
        await this.waitCooldown(p);
        if (p.done || p.interrupted) return;
        if (this.closed) fail("Plugin host closed", 503);
        const plugin = this.options.plugins?.[source];
        if (plugin || this.options.isolate === false)
          this.authContext.run(p.auth, () => this.runInProcess(p, plugin, op, signal));
        else this.dispatchToWorker(p, op);
      } catch (e) {
        if (!p.done) {
          this.failCall(p, e);
          this.finishPending(p);
        }
      }
    })();
    return p.promise;
  }
  private async waitCooldown(p: Pending) {
    for (;;) {
      if (p.done || p.interrupted || this.closed) return;
      const until = this.statuses.get(p.source)!.cooldownUntil;
      const remaining = until === null ? 0 : until - Date.now();
      if (remaining <= 0) return;
      await new Promise((r) =>
        setTimeout(r, Math.min(remaining, this.cooldownMs())),
      );
    }
  }

  private runInProcess(
    p: Pending,
    plugin: Plugin | undefined,
    op: Operation,
    signal?: AbortSignal,
  ) {
    const ac = new AbortController();
    p.ac = ac;
    const composite = (p.composite = signal
      ? AbortSignal.any([signal, ac.signal])
      : ac.signal);
    const runtime = this.runtimeFor(p.source, plugin);
    const failed = (e: unknown) => {
      if (p.done) return;
      if (!p.interrupted) this.failCall(p, e);
      this.finishPending(p);
    };
    if (op.method === "request") {
      // Observe the real completion, not a race against the result signal.
      // onUserAbort closes the caller-facing result independently.
      void runtime.request(op.model, op.body, op.sessionID, composite, { protocol: op.protocol, upstreamPath: op.upstreamPath, traceHeaders: op.traceHeaders, forwardHeaders: op.forwardHeaders }).then((res) => {
        if (p.done || p.interrupted) {
          void res.body?.cancel().catch(() => undefined);
          this.finishPending(p);
          return;
        }
        if (!res.body) {
          this.settleOk(p, res);
          this.finishPending(p);
          this.markOutcome(p, true);
          return;
        }
        p.stream = tapInProcessBody(p, res.body, this.workerHost);
        this.settleOk(
          p,
          new Response(p.stream, {
            status: res.status,
            statusText: res.statusText,
            headers: stripFraming(res.headers),
          }),
        );
        this.resetStreamIdle(p);
      }, failed);
      return;
    }
    const finishUsage = this.trackUsage(p);
    void Promise.resolve(
      op.method === "models" ? runtime.models() : op.method === "refresh" ? runtime.refreshAuth(op.leadMs) : runtime.usage(op.method === "usage" && op.targeted),
    ).then((value) => {
      if (p.done) return;
      this.settleOk(p, value);
      this.finishPending(p);
      if (!p.interrupted) this.markOutcome(p, true);
    }, failed).finally(finishUsage);
  }
  private runtimeFor(source: Source, plugin: Plugin | undefined) {
    let runtime = this.runtimes.get(source);
    if (!runtime) {
      runtime = new PluginRuntime(this.configHome, source, {
        plugin,
        getAuth: () => this.readAuth(source),
        setAuth: (value) => this.saveAuth(source, value),
        hasPersistence: !!this.options.setAuth,
        fetch: this.options.fetch,
      });
      this.runtimes.set(source, runtime);
    }
    return runtime;
  }

  // A caller deadline can settle p.promise before the actual hook exits.
  private trackUsage(p: Pending, child?: Child) {
    if (!p.trackUsage) return;
    let release!: () => void;
    const done = new Promise<void>(resolve => { release = resolve; });
    const finish = () => {
      child?.off("close", finish);
      if (this.activeUsage.get(p.source)?.id === p.id) this.activeUsage.delete(p.source);
      release();
    };
    this.activeUsage.set(p.source, { id: p.id, done, finish });
    child?.once("close", finish);
    return finish;
  }
  private dispatchToWorker(p: Pending, op: Operation) {
    const rec = spawnWorkerProcess(this.configHome, this.options, p.source, this.workerHost);
    p.rec = rec;
    rec.pending.set(p.id, p);
    if (rec.pending.size === 1) refWorkerHandles(rec, true);
    if (op.method === "request") {
      p.stream = new ReadableStream<Uint8Array>({
        start: (controller) => {
          p.controller = controller;
          p.streamOpen = true;
        },
        pull: () => {
          if (!p.done && !p.interrupted && !rec.retired)
            writeWorkerFrame(rec, { type: "pull", id: p.id }, this.workerHost);
        },
        cancel: () => {
          p.streamOpen = false;
          this.onUserAbort(p, new WorkerTerminatedError("Plugin response cancelled"));
        },
      });
    }
    const frame = { type: "call", id: p.id, ...op } as ToWorker;
    if (writeWorkerFrame(rec, frame, this.workerHost)) this.trackUsage(p, rec.child);
    else {
      this.failCall(p, new WorkerTerminatedError("Plugin worker unavailable"));
      this.finishPending(p);
    }
  }

  private onWorkerFrame(rec: WorkerRec, frame: FromWorker) {
    if (!isRow(frame) || typeof frame.type !== "string") return;
    if (frame.type === "auth") {
      void this.onAuthRequest(rec, frame);
      return;
    }
    if (typeof frame.id !== "number") return;
    const active = this.activeUsage.get(rec.source);
    if ((frame.type === "result" || frame.type === "error") && active?.id === frame.id) active.finish();
    const p = rec.pending.get(frame.id);
    if (!p || p.done) return;
    switch (frame.type) {
      case "result": {
        if (p.kind === "request") return;
        const valid = frame.data === undefined || isRow(frame.data);
        if (valid) this.settleOk(p, frame.data);
        else this.failCall(p, fail("Invalid plugin result", 502));
        this.finishPending(p);
        if (valid && !p.interrupted) this.markOutcome(p, true);
        return;
      }
      case "error":
        if (!p.interrupted) this.failCall(p, fromWireError(frame.error));
        this.finishPending(p);
        return;
      case "head":
        if (p.kind !== "request") return;
        return handleWorkerHead(rec, p, frame, this.workerHost);
      case "chunk":
        if (p.kind !== "request") return;
        if (p.streamOpen && typeof frame.data === "string") {
          try {
            p.controller!.enqueue(Buffer.from(frame.data, "base64"));
            if (p.settled && !p.interrupted) this.resetStreamIdle(p);
          } catch (e) {
            this.failCall(p, e);
            this.finishPending(p);
          }
        }
        return;
      case "end":
        if (p.kind !== "request") return;
        this.closeStream(p);
        this.finishPending(p);
        if (!p.interrupted) this.markOutcome(p, true);
        return;
    }
  }

  private async onAuthRequest(
    rec: WorkerRec,
    frame: { id: number; rpcId: number; method: "get" | "set"; data?: Row },
  ) {
    const rpcId = frame.rpcId;
    const respond = (data?: Row, error?: WireError) => {
      if (rec.retired) return;
      writeWorkerFrame(rec, {
        type: "authResult",
        rpcId,
        ...(data !== undefined ? { data } : {}),
        ...(error ? { error } : {}),
      }, this.workerHost);
    };
    const p = typeof frame.id === "number" ? rec.pending.get(frame.id) : undefined;
    try {
      if (!p || p.done || p.authAbort.signal.aborted || (p.interrupted && !p.draining)) fail("Plugin operation interrupted", 503);
      assertNotClaudeTeamSource({ source: rec.source });
      if (frame.method === "get") {
        respond(await p!.runInContext(() => this.authContext.run(p!.auth, () => this.readAuth(rec.source))));
      } else if (frame.method === "set") {
        if (!isRow(frame.data)) fail("Invalid auth update");
        await p!.runInContext(() => this.authContext.run(p!.auth, () => this.saveAuth(rec.source, frame.data!)));
        respond({});
      } else fail("Unknown auth request");
    } catch (error) {
      const safe = sanitizePluginError(error);
      respond(undefined, toWireError(safe));
      if (
        p &&
        !p.done &&
        !p.interrupted &&
        rec.pending.get(frame.id) === p
      ) {
        this.failCall(p, safe);
        p.interrupted = true;
        p.authAbort.abort();
        if (!rec.retired) writeWorkerFrame(rec, { type: "cancel", id: p.id }, this.workerHost);
      }
    }
  }

  hasConfiguredPlugin(id: string): boolean {
    const source = this.checked(id);
    return Boolean(this.options.plugins?.[source] || findInstalledPluginEntry(this.configHome, source));
  }
  async refreshAuth(id: string, accountId: string, leadMs: number): Promise<{ refreshed: boolean }> {
    const source = this.checked(id);
    const result = await this.invoke(source, { method: "refresh", leadMs }, undefined, accountId);
    return { refreshed: isRow(result) && result.refreshed === true };
  }
  async models(id: string, accountId?: string) {
    const source = this.checked(id);
    return (await this.invoke(source, { method: "models" }, undefined, accountId)) as Row;
  }
  async usage(id: string, accountId?: string) {
    const source = this.checked(id);
    return (await this.invoke(source, { method: "usage", targeted: accountId !== undefined }, undefined, accountId)) as Row | undefined;
  }
  async request(id: string, model: string, body: Row, sessionID: string | undefined, signal: AbortSignal, accountId?: string, requestMeta?: PluginRequestMeta) {
    const source = this.checked(id);
    signal.throwIfAborted();
    return (await this.invoke(source, { method: "request", model, body, sessionID, ...requestMeta }, signal, accountId)) as Response;
  }
  private checked(id: string): Source {
    assertNotClaudeTeamSource({ source: id });
    if (!(LENNY_SOURCES as readonly string[]).includes(id))
      fail("Unknown provider");
    return id as Source;
  }

  getPluginStatuses(): PluginWorkerStatus[] {
    return LENNY_SOURCES.map(source => {
      const status = { ...this.statuses.get(source)! };
      for (const [key, cooldown] of this.backoff) {
        if (key.startsWith(source + "/") && cooldown.until > Date.now() && cooldown.until >= (status.cooldownUntil ?? 0))
          Object.assign(status, { cooldownUntil: cooldown.until, lastError: cooldown.reason });
      }
      return status;
    });
  }
  async collectAllUsage(
    sources: Source[] = [...LENNY_SOURCES],
    accountId?: string,
    manual = false,
  ): Promise<PluginUsageResult[]> {
    if (accountId !== undefined && sources.length !== 1) fail("Specify exactly one provider when collecting a single account");
    const results = await Promise.all(sources.map(source => {
      this.checked(source);
      const previous = this.usageQueues.get(source);
      const job = (previous ?? Promise.resolve()).catch(() => undefined).then(async () => {
        const ids = accountId === undefined ? this.usageAccountIds(source) : [accountId];
        const rows: PluginUsageResult[] = [];
        if (!ids.length && this.slots(source).length) return rows;
        for (const id of ids.length ? ids : [undefined]) {
          if (id && this.options.accountRemoved?.(source, id)) continue;
          await this.activeUsage.get(source)?.done;
          if (this.closed) break;
          rows.push(await this.collectSlot(source, id, manual));
        }
        return rows;
      });
      this.usageQueues.set(source, job);
      return job.finally(() => { if (this.usageQueues.get(source) === job) this.usageQueues.delete(source); });
    }));
    return results.flat();
  }
  private async collectSlot(source: Source, id?: string, manual = false, retriesRemaining = 1): Promise<PluginUsageResult> {
    const key = source + "/" + (id ?? "").toLowerCase(), start = Date.now();
    const lastManual = this.manualAt.get(key);
    if (manual && lastManual !== undefined && start - lastManual < 45_000)
      return { source, accountId: id, ok: false, error: "刚刷新过，请稍后再试", durationMs: 0 };
    const cooldown = this.backoff.get(key);
    if (cooldown && cooldown.until > start && (!manual || start - cooldown.lastAttempt < 45_000))
      return { source, accountId: id, ok: false, error: cooldown.reason, durationMs: 0 };
    if (manual) this.manualAt.set(key, start);
    this.backoff.delete(key);
    const allowTimeoutRetry =
      retriesRemaining > 0 &&
      (this.options.usageRetryDelayMs !== undefined || this.timeoutFor("usage") >= 1000);
    const op = this.newPending(source, "usage", undefined, id, allowTimeoutRetry);
    op.trackUsage = true;
    try {
      let data = await this.dispatchPending(op, { method: "usage", targeted: id !== undefined }) as Row | undefined;
      const identity = op.auth.usageIdentity;
      if (data && id && identity && identity.toLowerCase() !== id.toLowerCase()) {
        // Some hooks identify the reading by email even when two slots share it.
        const attribute = (row: Row) => {
          const reported = row.accountId ?? row.user ?? row.quota?.user;
          return typeof reported === "string" && reported.toLowerCase() === identity.toLowerCase() ? { ...row, accountId: id } : row;
        };
        data = Array.isArray(data.accounts) ? { ...data, accounts: data.accounts.filter(isRow).map(attribute) } : attribute(data);
      }
      const failure = [data, ...(Array.isArray(data?.accounts) ? data.accounts : [])].find(row =>
        row && (this.backoffStatus(row) || (typeof row.error === "string" ? row.error.trim() : isRow(row.error))));
      if (failure) throw failure;
      this.statuses.get(source)!.lastOkAt = Date.now();
      return { source, accountId: op.auth.resolvedAccountId ?? id, data, ok: true, durationMs: Date.now() - start };
    } catch (error) {
      const status = this.backoffStatus(error);
      const safe = sanitizePluginError(error);
      if (safe instanceof PluginTimeoutError && allowTimeoutRetry && !this.closed) {
        const delayMs = this.options.usageRetryDelayMs ?? 800;
        if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
        if (!this.closed) return this.collectSlot(source, id, false, retriesRemaining - 1);
      }
      const rawStatus = status ?? (isRow(safe) && typeof (safe as Row).statusCode === "number" ? String((safe as Row).statusCode) : undefined);
      const errCode = isRow(safe) && typeof (safe as Row).code === "string" ? (safe as Row).code as string : undefined;
      let reason = safe.message;
      if (status) {
        const attempts = (cooldown?.attempts ?? 0) + 1;
        const minutes = status === "403" ? 120 : [2, 10, 30][Math.min(2, attempts - 1)];
        reason = "HTTP " + status + " · 退避 " + (minutes === 120 ? "2 小时" : minutes + " 分钟");
        this.backoff.set(key, { reason, attempts, lastAttempt: start, until: Date.now() + minutes * 60_000 });
      }
      Object.assign(this.statuses.get(source)!, { lastErrorAt: Date.now(), lastError: reason, state: "degraded" });
      return {
        source,
        accountId: op.auth.resolvedAccountId ?? id,
        ok: false,
        error: reason,
        ...(errCode ? { errorCode: errCode } : {}),
        ...(rawStatus && /^\d+$/.test(rawStatus) ? { statusCode: Number(rawStatus) } : {}),
        timedOut: safe instanceof PluginTimeoutError || undefined,
        durationMs: Date.now() - start,
      };
    }
  }
  private backoffStatus(error: unknown): string | undefined {
    const row = isRow(error) ? error : {};
    const structured = row.statusCode ?? row.status ?? row.error?.status ?? row.error?.statusCode;
    if (structured !== undefined) return /^(401|403|429)$/.test(String(structured)) ? String(structured) : undefined;
    const errCode = typeof row.code === "string" ? row.code : isRow(row.error) && typeof row.error.code === "string" ? row.error.code : undefined;
    if (errCode && /^(?:invalid_grant|auth_expired|unauthorized)$/i.test(errCode)) return "401";
    const message = [row.error?.message,
      row.message, typeof row.error === "string" ? row.error : "", typeof error === "string" ? error : ""].join(" ");
    if (row.signIn === "expired" || /sign[- ]in (?:has |is )?expired|sign[- ]in again/i.test(message)) return "401";
    return /\bHTTP(?: error)?\s*[: ]\s*(401|403|429)\b/i.exec(message)?.[1];
  }
  async close(): Promise<void> {
    this.closing ??= (async () => {
      this.closed = true;
      for (const active of this.activeUsage.values()) active.finish();
      for (const rec of [...this.workers.values()])
        retireWorkerProcess(rec, { closing: true, reason: "host closed" }, this.workerHost);
      for (const p of [...this.inflight]) {
        this.failCall(p, new WorkerTerminatedError("Plugin host closed"));
        this.finishPending(p);
      }
      while (this.reaping.size) await Promise.all([...this.reaping]);
      this.consecutiveCrashes.clear();
      this.workerStartedAt.clear();
      for (const st of this.statuses.values()) {
        st.state = "stopped";
        st.pid = null;
      }
    })();
    return this.closing;
  }
}
