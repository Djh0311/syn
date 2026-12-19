import { ZodError } from "zod";
import { redactSecrets } from "../shared/redaction";
import type { CapabilityRegistry, CapabilityDefinition } from "./capabilityRegistry";
import { GavelRequiredError } from "./gavelGate";
import { KbPrimaryError } from "./memory/kbPrimary";
import { OperationFailure } from "./modules/domain";

const TRANSIENT_WINDOW_MS = 30_000;
const TRANSIENT_TRIP_THRESHOLD = 3;
const MODULE_RECOVERY_COOLDOWN_MS = 15_000;

function isIsolatedUpstreamError(error: unknown): boolean {
  if (error instanceof OperationFailure) return true;
  if (!error || typeof error !== "object") return false;
  const rec = error as { statusCode?: unknown; status?: unknown; isolateFault?: unknown };
  if (rec.isolateFault === true) return true;
  const code = typeof rec.statusCode === "number" ? rec.statusCode : rec.status;
  // 502 Bad Gateway and 504 Gateway Timeout represent upstream dependency/proxy failures,
  // not an internal crash of the local kernel module itself.
  return code === 502 || code === 504;
}

function expected(error: unknown) {
  const status = error as { statusCode?: number; status?: number } | null;
  const code = status?.statusCode ?? status?.status;
  return (
    error instanceof ZodError ||
    error instanceof GavelRequiredError ||
    error instanceof KbPrimaryError ||
    isIsolatedUpstreamError(error) ||
    (typeof code === "number" && code >= 400 && code < 500)
  );
}

function isTransientModuleError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const rec = error as { code?: unknown; status?: unknown; statusCode?: unknown; message?: unknown };
  const status = typeof rec.statusCode === "number" ? rec.statusCode : rec.status;
  if (status === 503 || status === 429) return true;
  if (
    typeof rec.code === "string" &&
    /^(SQLITE_BUSY|SQLITE_LOCKED|EBUSY|EAGAIN|ETIMEDOUT|VAULT_LOCK_BUSY|MODULE_TRANSIENT_BUSY|ECONNRESET|ECONNREFUSED|EPIPE)$/.test(
      rec.code,
    )
  ) {
    return true;
  }
  const msg = typeof rec.message === "string" ? rec.message : "";
  return /SQLITE_BUSY|database is locked|lock.*(busy|timeout|held)|temporarily busy/i.test(msg);
}
type Listener = { moduleId: string; handler(payload: unknown): unknown };
export class KernelEventBus {
  private topics = new Map<string, Set<Listener>>();
  constructor(private onModuleFault: (id: string, error: unknown) => void = () => {}) {}
  on(topic: string, moduleId: string, handler: Listener["handler"]) {
    const listeners = this.topics.get(topic) ?? new Set<Listener>();
    this.topics.set(topic, listeners);
    const subscription = { moduleId, handler };
    listeners.add(subscription);
    return () => {
      listeners.delete(subscription);
    };
  }
  offModule(id: string) {
    for (const [topic, listeners] of this.topics) {
      for (const item of listeners) if (item.moduleId === id) listeners.delete(item);
      if (!listeners.size) this.topics.delete(topic);
    }
  }
  async emit(topic: string, payload: unknown) {
    const listeners = this.topics.get(topic);
    for (const item of [...(listeners ?? [])]) {
      if (!listeners?.has(item)) continue;
      try {
        await item.handler(payload);
      } catch (error) {
        try {
          await this.onModuleFault(item.moduleId, error);
        } catch {
          /* isolate observer faults */
        }
      }
    }
  }
}
export interface RouteContext {
  method: string;
  path: string;
  body?: unknown;
}
export interface ModuleRoute {
  method: string;
  path: string;
  handler(req: RouteContext): unknown;
}
export interface KernelModule<Ctx> {
  id: string;
  name: string;
  init?(ctx: Ctx): void | Promise<void>;
  routes?(ctx: Ctx): ModuleRoute[];
  capabilities?(ctx: Ctx): CapabilityDefinition[];
  dispose?(): void | Promise<void>;
}
export interface ModuleState {
  id: string;
  name: string;
  status: "healthy" | "degraded" | "stopped";
  initializedAt?: number;
  faultCount: number;
  lastError?: string;
  lastFaultAt?: number;
  degradedReason?: string;
}
type Entry<C> = {
  mod: KernelModule<C>;
  state: ModuleState;
  routes: ModuleRoute[];
  needsDispose: boolean;
  transientTimestamps: number[];
  recovering?: Promise<void>;
};
export class ModuleHost<Ctx> {
  private entries = new Map<string, Entry<Ctx>>();
  private lastCtx?: Ctx;
  readonly eventBus = new KernelEventBus((id, error) => {
    this.recordNon4xxFault(id, error);
  });
  private injected: Set<string>;
  constructor(
    private options: {
      capabilityRegistry?: CapabilityRegistry;
      faultModules?: Set<string>;
    } = {},
  ) {
    this.injected = new Set([
      ...(options.faultModules ?? []),
      ...(process.env.SYN_V2_FAULT_MODULES ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    ]);
  }
  register(mod: KernelModule<Ctx>) {
    if (this.entries.has(mod.id)) throw Error("Duplicate module");
    this.entries.set(mod.id, {
      mod,
      routes: [],
      needsDispose: false,
      transientTimestamps: [],
      state: { id: mod.id, name: mod.name, status: "stopped", faultCount: 0 },
    });
  }
  private entry(id: string) {
    const entry = this.entries.get(id);
    if (!entry) throw Error("Unknown module");
    return entry;
  }
  tripModule(id: string, reason: unknown) {
    const { state } = this.entry(id);
    const message = redactSecrets(reason instanceof Error ? reason.message : String(reason));
    console.warn(`[moduleHost] module ${id} tripped to degraded: ${message}`);
    Object.assign(state, {
      status: "degraded",
      lastFaultAt: Date.now(),
      lastError: message,
      degradedReason: message,
    });
    state.faultCount++;
    this.eventBus.offModule(id);
    this.options.capabilityRegistry?.unregisterModule(id);
  }
  private recordNon4xxFault(id: string, error: unknown): "transient" | "tripped" | "ignored" {
    if (expected(error)) return "ignored";
    const entry = this.entry(id);
    if (isTransientModuleError(error)) {
      const nowMs = Date.now();
      entry.transientTimestamps = entry.transientTimestamps.filter((t) => nowMs - t <= TRANSIENT_WINDOW_MS);
      entry.transientTimestamps.push(nowMs);
      if (entry.transientTimestamps.length < TRANSIENT_TRIP_THRESHOLD) {
        const msg = redactSecrets(error instanceof Error ? error.message : String(error));
        console.warn(
          `[moduleHost] transient fault in module ${id} (${entry.transientTimestamps.length}/${TRANSIENT_TRIP_THRESHOLD} in 30s): ${msg}`,
        );
        return "transient";
      }
      entry.transientTimestamps = [];
    }
    this.tripModule(id, error);
    return "tripped";
  }
  private async initialize(entry: Entry<Ctx>, ctx: Ctx) {
    const { mod, state } = entry;
    try {
      entry.routes = mod.routes?.(ctx) ?? [];
      if (this.injected.has(mod.id)) throw Error("Injected module fault");
      entry.needsDispose = true;
      await mod.init?.(ctx);
      if (state.status === "degraded") {
        this.eventBus.offModule(mod.id);
        return;
      }
      for (const definition of mod.capabilities?.(ctx) ?? []) {
        this.options.capabilityRegistry?.register({
          ...definition,
          moduleId: mod.id,
          evaluatePolicy:
            definition.evaluatePolicy &&
            ((input, invocation) =>
              this.guardSync(mod.id, () => definition.evaluatePolicy!(input, invocation))),
          summarize:
            definition.summarize &&
            ((input, result) => this.guardSync(mod.id, () => definition.summarize!(input, result))),
          handler: (input, invocation) =>
            this.runGuarded(mod.id, () => definition.handler(input, invocation)),
        });
      }
      Object.assign(state, {
        status: "healthy",
        initializedAt: Date.now(),
        degradedReason: undefined,
      });
    } catch (error) {
      this.tripModule(mod.id, error);
    }
  }
  async initAll(ctx: Ctx) {
    this.lastCtx = ctx;
    for (const entry of this.entries.values())
      if (entry.state.status === "stopped") await this.initialize(entry, ctx);
  }
  private unavailable(state: ModuleState) {
    return Object.assign(Error("Module degraded"), {
      statusCode: 503,
      moduleId: state.id,
      reason: state.degradedReason,
    });
  }
  private transientBusy(id: string, error: unknown) {
    const msg = redactSecrets(error instanceof Error ? error.message : String(error));
    return Object.assign(Error(`Module temporarily busy: ${msg}`), {
      statusCode: 503,
      code: "MODULE_TRANSIENT_BUSY",
      moduleId: id,
      retryAfterMs: 1000,
    });
  }
  private handleFault(id: string, error: unknown): never {
    if (error instanceof OperationFailure) throw error.error;
    if (expected(error)) throw error;
    const outcome = this.recordNon4xxFault(id, error);
    if (outcome === "transient") throw this.transientBusy(id, error);
    throw this.unavailable(this.entry(id).state);
  }
  private guardSync<T>(id: string, fn: () => T): T {
    const { state } = this.entry(id);
    if (state.status !== "healthy") throw this.unavailable(state);
    try {
      return fn();
    } catch (error) {
      return this.handleFault(id, error);
    }
  }
  private async maybeAutoRecover(id: string): Promise<void> {
    const entry = this.entry(id);
    if (entry.state.status !== "degraded" || this.injected.has(id) || this.lastCtx === undefined) return;
    if (entry.recovering) {
      await entry.recovering;
      return;
    }
    const lastFaultAt = entry.state.lastFaultAt ?? 0;
    if (Date.now() - lastFaultAt < MODULE_RECOVERY_COOLDOWN_MS) return;
    const ctx = this.lastCtx;
    entry.recovering = this.recoverModule(id, ctx).finally(() => {
      entry.recovering = undefined;
    });
    await entry.recovering;
  }
  async runGuarded<T>(id: string, fn: () => T): Promise<Awaited<T>> {
    await this.maybeAutoRecover(id);
    const result = this.guardSync(id, fn);
    try {
      return await result;
    } catch (error) {
      return this.handleFault(id, error);
    }
  }
  async dispatchRoute(req: RouteContext) {
    for (const { mod, routes, state } of this.entries.values()) {
      const route = routes.find(
        (r) => r.method.toUpperCase() === req.method.toUpperCase() && r.path === req.path,
      );
      if (!route) continue;
      try {
        return await this.runGuarded(mod.id, () => route.handler(req));
      } catch (error) {
        if (state.status === "healthy") throw error;
        return {
          statusCode: 503,
          body: {
            error: "Module degraded",
            moduleId: mod.id,
            reason: state.degradedReason,
          },
        };
      }
    }
  }
  listModuleStates() {
    return Array.from(this.entries.values(), (e) => ({ ...e.state }));
  }
  private async stop(entry: Entry<Ctx>) {
    try {
      if (entry.needsDispose) await entry.mod.dispose?.();
      entry.state.status = "stopped";
    } catch (error) {
      this.tripModule(entry.mod.id, error);
    } finally {
      entry.needsDispose = false;
      this.eventBus.offModule(entry.mod.id);
      this.options.capabilityRegistry?.unregisterModule(entry.mod.id);
    }
  }
  async recoverModule(id: string, ctx: Ctx) {
    const entry = this.entry(id);
    if (entry.state.status === "healthy") return;
    this.injected.delete(id);
    await this.stop(entry);
    if (entry.state.status === "stopped") await this.initialize(entry, ctx);
  }
  async disposeAll() {
    for (const entry of this.entries.values()) await this.stop(entry);
  }
}

export { withModuleFileLock } from "../infra/gateway/moduleStorage";
