import fs from "node:fs";
import { join } from "node:path";
import {
  SynHubServiceUsageStatsSchema,
  type SynHubServiceUsageStats,
} from "../shared/contracts/synHubCodeMode";
import { atomicWriteSync } from "./mcpVault";

const MAX_TRACKED_SERVICES = 512;
const PERSIST_DEBOUNCE_MS = 1_200;

function emptyUsageStats(): SynHubServiceUsageStats {
  return {
    findCalls: 0,
    singleToolCalls: 0,
    codeModeExecutions: 0,
    codeModeToolCalls: 0,
    readOnlyCalls: 0,
    writeCalls: 0,
    blockedCalls: 0,
  };
}

export class SynHubUsageStore {
  private readonly stats = new Map<string, SynHubServiceUsageStats>();
  private readonly filePath?: string;
  private flushTimer?: NodeJS.Timeout;
  private dirty = false;

  constructor(stateDir?: string) {
    if (stateDir) {
      this.filePath = join(stateDir, "mcp", "usage-stats.json");
      this.loadFromDisk();
    }
  }

  private loadFromDisk(): void {
    if (!this.filePath || !fs.existsSync(this.filePath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as unknown;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
      const services = (raw as { services?: unknown }).services ?? raw;
      if (!services || typeof services !== "object" || Array.isArray(services)) return;
      for (const [serviceId, entry] of Object.entries(services as Record<string, unknown>)) {
        if (!serviceId || this.stats.size >= MAX_TRACKED_SERVICES) continue;
        const parsed = SynHubServiceUsageStatsSchema.safeParse(entry);
        if (parsed.success) {
          this.stats.set(serviceId, parsed.data);
        }
      }
    } catch (err) {
      void err;
    }
  }

  private ensureRow(serviceId: string): SynHubServiceUsageStats {
    const existing = this.stats.get(serviceId);
    if (existing) return existing;

    if (this.stats.size >= MAX_TRACKED_SERVICES) {
      let oldestKey: string | undefined;
      let oldestTime = Infinity;
      for (const [key, row] of this.stats) {
        const ts = row.lastUsedAt ? Date.parse(row.lastUsedAt) : 0;
        const numericTs = Number.isFinite(ts) ? ts : 0;
        if (numericTs < oldestTime) {
          oldestTime = numericTs;
          oldestKey = key;
        }
      }
      if (oldestKey !== undefined) {
        this.stats.delete(oldestKey);
      }
    }

    const created = emptyUsageStats();
    this.stats.set(serviceId, created);
    return created;
  }

  private markDirty(): void {
    this.dirty = true;
    if (!this.filePath || this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      this.flushSync();
    }, PERSIST_DEBOUNCE_MS);
    this.flushTimer.unref();
  }

  get(serviceId: string): SynHubServiceUsageStats | undefined {
    const row = this.stats.get(serviceId);
    return row ? { ...row } : undefined;
  }

  getOrEmpty(serviceId: string): SynHubServiceUsageStats {
    return this.get(serviceId) ?? emptyUsageStats();
  }

  recordFindTouch(serviceIds: Iterable<string>, nowIso = new Date().toISOString()): void {
    let touched = false;
    for (const id of serviceIds) {
      if (!id) continue;
      const row = this.ensureRow(id);
      row.findCalls += 1;
      row.lastUsedAt = nowIso;
      touched = true;
    }
    if (touched) this.markDirty();
  }

  recordSingleToolCall(
    serviceId: string,
    opts: { isReadOnly: boolean },
    nowIso = new Date().toISOString(),
  ): void {
    if (!serviceId) return;
    const row = this.ensureRow(serviceId);
    row.singleToolCalls += 1;
    if (opts.isReadOnly) row.readOnlyCalls += 1;
    else row.writeCalls += 1;
    row.lastUsedAt = nowIso;
    this.markDirty();
  }

  recordCodeModeOutcome(
    params: {
      executedCalls: ReadonlyArray<{ serviceId: string; isReadOnly: boolean }>;
      blockedCalls: ReadonlyArray<{ serviceId: string }>;
    },
    nowIso = new Date().toISOString(),
  ): void {
    const executionTouchedServices = new Set<string>();

    for (const call of params.executedCalls) {
      if (!call.serviceId) continue;
      executionTouchedServices.add(call.serviceId);
      const row = this.ensureRow(call.serviceId);
      row.codeModeToolCalls += 1;
      if (call.isReadOnly) row.readOnlyCalls += 1;
      else row.writeCalls += 1;
      row.lastUsedAt = nowIso;
    }

    for (const blocked of params.blockedCalls) {
      if (!blocked.serviceId) continue;
      executionTouchedServices.add(blocked.serviceId);
      const row = this.ensureRow(blocked.serviceId);
      row.blockedCalls += 1;
      row.lastUsedAt = nowIso;
    }

    for (const serviceId of executionTouchedServices) {
      const row = this.ensureRow(serviceId);
      row.codeModeExecutions += 1;
    }

    if (executionTouchedServices.size > 0) {
      this.markDirty();
    }
  }

  recordBlockedCall(serviceId: string, nowIso = new Date().toISOString()): void {
    if (!serviceId) return;
    const row = this.ensureRow(serviceId);
    row.blockedCalls += 1;
    row.lastUsedAt = nowIso;
    this.markDirty();
  }

  flushSync(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    if (!this.dirty || !this.filePath) return;
    this.dirty = false;
    try {
      const services: Record<string, SynHubServiceUsageStats> = Object.create(null);
      for (const [id, row] of this.stats) {
        services[id] = row;
      }
      atomicWriteSync(
        this.filePath,
        JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), services }, null, 2),
        0o600,
      );
    } catch (err) {
      void err;
    }
  }

  close(): void {
    this.flushSync();
  }
}
