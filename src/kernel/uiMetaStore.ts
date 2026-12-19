import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { createModuleStorage } from "../infra/gateway/moduleStorage";
import { withModuleFileLock } from "./moduleHost";

export const uiMetaEntry = z.object({
  pinned: z.boolean().optional(), unread: z.boolean().optional(),
  snoozeUntil: z.number().finite().nonnegative().nullable().optional(),
  snoozeFiredAt: z.number().finite().nonnegative().nullable().optional(),
  kanbanColumn: z.enum(["todo", "doing", "review", "done"]).nullable().optional(),
}).strict();
export const uiMetaSchema = z.record(z.string(), uiMetaEntry);
export type UiMetaEntry = z.infer<typeof uiMetaEntry>;
export const uiMetaPatch = z.object({
  threadId: z.string().min(1).max(256).refine(v => !["__proto__", "constructor", "prototype"].includes(v)),
  patch: uiMetaEntry.omit({ snoozeFiredAt: true }).strict(),
}).strict();

const uiMetaReadCache = new Map<string, { stamp: string; value: Record<string, UiMetaEntry> }>();
const snoozeReschedulers = new Map<string, Set<() => void>>();
function notifySnoozeReschedule(file: string) {
  const listeners = snoozeReschedulers.get(file);
  if (!listeners) return;
  for (const fn of listeners) fn();
}
function uiMetaFileStamp(file: string): string {
  try {
    const st = fs.statSync(file, { throwIfNoEntry: false });
    return st ? `${st.ino}:${st.size}:${st.mtimeMs}` : "missing";
  } catch {
    return "missing";
  }
}

export class UiMetaStore {
  private storage;
  constructor(dataDir: string) { this.storage = createModuleStorage(dataDir, "conversations"); }
  private readUnlocked() {
    try {
      const value = this.storage.readJson("ui-meta.json", uiMetaSchema) ?? {};
      const file = this.storage.resolve("ui-meta.json");
      if (fs.existsSync(file)) fs.chmodSync(file, 0o600);
      return value;
    } catch (error) {
      if (!(error instanceof SyntaxError || error instanceof z.ZodError)) throw error;
      fs.renameSync(this.storage.resolve("ui-meta.json"),
        this.storage.resolve("ui-meta.corrupt-" + Date.now() + "-" + randomUUID() + ".json"));
      return {};
    }
  }
  read() {
    const file = this.storage.resolve("ui-meta.json");
    const stamp = uiMetaFileStamp(file);
    const cached = uiMetaReadCache.get(file);
    if (cached && cached.stamp === stamp) return { ...cached.value };
    try {
      const value = this.storage.readJson("ui-meta.json", uiMetaSchema) ?? {};
      if (uiMetaReadCache.size >= 32 && !uiMetaReadCache.has(file)) {
        const oldest = uiMetaReadCache.keys().next().value;
        if (oldest !== undefined) uiMetaReadCache.delete(oldest);
      }
      uiMetaReadCache.set(file, { stamp, value });
      return { ...value };
    } catch (error) {
      if (!(error instanceof SyntaxError || error instanceof z.ZodError)) throw error;
      uiMetaReadCache.delete(file);
      return withModuleFileLock(this.storage, "ui-meta.json", () => this.readUnlocked());
    }
  }
  patch(input: unknown) {
    const {threadId, patch} = uiMetaPatch.parse(input);
    return withModuleFileLock(this.storage, "ui-meta.json", () => {
      const state = this.readUnlocked();
      state[threadId] = {...state[threadId], ...patch,
        ...(Object.hasOwn(patch, "snoozeUntil") ? {snoozeFiredAt: null} : {})};
      this.storage.writeJson("ui-meta.json", state);
      const file = this.storage.resolve("ui-meta.json");
      uiMetaReadCache.delete(file);
      notifySnoozeReschedule(file);
      return state;
    });
  }
  // Delivery must be synchronous and durable/idempotent by the supplied key.
  tick(deliver: (threadId: string, key: string) => void, now = Date.now()) {
    if (!fs.existsSync(this.storage.resolve("ui-meta.json"))) return;
    try {
      const peek = this.storage.readJson("ui-meta.json", uiMetaSchema);
      if (peek && !Object.values(peek).some(m => m.snoozeUntil != null && m.snoozeUntil <= now && m.snoozeFiredAt == null)) return;
    } catch { /* Fall through to locked corrupt-file recovery. */ }
    return withModuleFileLock(this.storage, "ui-meta.json", () => {
      const state = this.readUnlocked();
      for (const [id, meta] of Object.entries(state)) {
        if (meta.snoozeUntil == null || meta.snoozeUntil > now || meta.snoozeFiredAt != null) continue;
        deliver(id, "ui-snooze:" + id + ":" + meta.snoozeUntil);
        meta.snoozeUntil = null; meta.snoozeFiredAt = now; meta.unread = true;
        this.storage.writeJson("ui-meta.json", state);
      }
    });
  }
  private nextSnoozeDelay(now = Date.now()): number | undefined {
    const state = this.read();
    let earliest: number | undefined;
    for (const meta of Object.values(state)) {
      if (meta.snoozeUntil == null || meta.snoozeFiredAt != null) continue;
      if (earliest === undefined || meta.snoozeUntil < earliest) earliest = meta.snoozeUntil;
    }
    if (earliest === undefined) return undefined;
    return Math.min(Math.max(10, earliest - now), 0x7fffffff);
  }
  start(deliver: (id: string, key: string) => void, onError: (error: unknown) => void, _intervalMs = 1000, shouldStop = () => false) {
    const file = this.storage.resolve("ui-meta.json");
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    const arm = () => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (stopped || shouldStop()) return;
      try {
        this.tick(deliver);
        const delay = this.nextSnoozeDelay();
        if (delay !== undefined) {
          timer = setTimeout(arm, delay);
          timer.unref();
        }
      } catch (error) {
        onError(error);
        timer = setTimeout(arm, 5000);
        timer.unref();
      }
    };
    let listeners = snoozeReschedulers.get(file);
    if (!listeners) {
      listeners = new Set();
      snoozeReschedulers.set(file, listeners);
    }
    const onPatch = () => {
      if (!stopped) arm();
    };
    listeners.add(onPatch);
    arm();
    return () => {
      stopped = true;
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      listeners?.delete(onPatch);
      if (listeners && listeners.size === 0) snoozeReschedulers.delete(file);
    };
  }
}
