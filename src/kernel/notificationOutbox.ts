import fs from "node:fs";
import { withModuleFileLock } from "./moduleHost";
import { z } from "zod";
import { isReadOnlyMachine } from "./config";
import { redactValue } from "../shared/redaction";
import { redactGovernanceJson } from "./auditStore";
import { createModuleStorage } from "../infra/gateway/moduleStorage";
import { defaultGovernanceDataDir } from "./gavelGate";

const entrySchema = z.object({
  cursor: z.int().positive(),
  createdAt: z.number(),
  eventType: z.string(),
  title: z.string(),
  body: z.string(),
  level: z.string(),
  source: z.string(),
  threadId: z.string().optional(),
  nodeId: z.string().optional(),
  payload: z.json().optional(),
  dedupeKey: z.string().optional(),
});
export type NotificationEntry = z.infer<typeof entrySchema>;
const cursor = z.int().nonnegative();
export const MAX_OUTBOX_CAPACITY = 500;

export class NotificationOutbox {
  private storage;
  private capacity: number;
  private dataDir: string;
  constructor(
    dataDir = defaultGovernanceDataDir(),
    capacity = MAX_OUTBOX_CAPACITY,
  ) {
    this.dataDir = dataDir;
    this.capacity = Math.min(MAX_OUTBOX_CAPACITY, z.int().positive().parse(capacity));
    this.storage = createModuleStorage(dataDir, "notifications");
  }
  private read() {
    return (
      this.storage.readJson("outbox.json", z.object({ maxCursor: cursor, entries: entrySchema.array() })) ?? {
        maxCursor: 0,
        entries: [],
      }
    );
  }
  append(input: Omit<NotificationEntry, "cursor" | "createdAt">) {
    return withModuleFileLock(this.storage, "outbox.json", () => {
      const state = this.read(),
        safe = redactValue(input);
      const prior =
        safe.dedupeKey === undefined ? undefined : state.entries.find((e) => e.dedupeKey === safe.dedupeKey);
      if (prior) return prior;
      const entry = entrySchema.parse({
        ...safe,
        payload: safe.payload === undefined ? undefined : redactGovernanceJson(safe.payload),
        cursor: state.maxCursor + 1,
        createdAt: Date.now(),
      });
      this.storage.writeJson("outbox.json", {
        maxCursor: entry.cursor,
        entries: [...state.entries, entry].slice(-this.capacity),
      });
      return entry;
    });
  }
  listConsumers() {
    return (
      this.storage.readJson(
        "cursors.json",
        z.array(z.object({ consumerId: z.string(), ackedCursor: cursor })),
      ) ?? []
    );
  }
  getConsumerCursor(id: string) {
    return this.listConsumers().find((c) => c.consumerId === id)?.ackedCursor ?? 0;
  }
  ack(consumerId: string, value: number) {
    cursor.parse(value);
    return withModuleFileLock(this.storage, "cursors.json", () => {
      const latestCursor = this.read().maxCursor,
        consumers = this.listConsumers();
      const c = consumers.find((c) => c.consumerId === consumerId) ?? {
        consumerId,
        ackedCursor: 0,
      };
      c.ackedCursor = Math.max(c.ackedCursor, Math.min(value, latestCursor));
      if (!consumers.includes(c)) consumers.push(c);
      this.storage.writeJson("cursors.json", consumers);
      return { ...c, latestCursor };
    });
  }
  replay({
    afterCursor,
    consumerId,
    limit = 100,
    eventTypes,
  }: {
    afterCursor?: number;
    consumerId?: string;
    limit?: number;
    eventTypes?: string[];
  } = {}) {
    if (isReadOnlyMachine(this.dataDir) && !fs.existsSync(this.storage.resolve("outbox.json"))) {
      return {
        entries: [],
        nextCursor: 0,
        latestCursor: 0,
        oldestCursor: 0,
        gap: false,
        hasMore: false,
      };
    }
    const requested = cursor.parse(afterCursor ?? (consumerId ? this.getConsumerCursor(consumerId) : 0));
    const state = this.read();
    const oldestCursor = state.entries[0]?.cursor ?? 0;
    const after = Math.min(requested, state.maxCursor);
    const matches = state.entries.filter(
      (e) => e.cursor > after && (!eventTypes || eventTypes.includes(e.eventType)),
    );
    const entries = matches.slice(0, z.int().positive().parse(limit)),
      hasMore = entries.length < matches.length;
    return {
      entries,
      nextCursor: hasMore ? entries.at(-1)!.cursor : state.maxCursor,
      latestCursor: state.maxCursor,
      oldestCursor,
      gap: after < oldestCursor - 1,
      hasMore,
    };
  }
}
