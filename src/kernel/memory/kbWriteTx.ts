import { AsyncLocalStorage } from "node:async_hooks";
import type { KbSyncPublishResult } from "../../shared/protocol";
import type { StoreTxState } from "./markdownStorePaths";

export interface KbWriteTxStore {
  flushPending(): Promise<KbSyncPublishResult | undefined>;
}

export interface KbWriteTxContext {
  perStore: Map<KbWriteTxStore, StoreTxState>;
}

export const kbTxStorage = new AsyncLocalStorage<KbWriteTxContext>();

/** Run a callback within a shared KB write transaction, flushing pending primary writes on completion. */
export async function runKbWriteTransaction<T>(fn: () => Promise<T> | T): Promise<T> {
  if (kbTxStorage.getStore()) {
    return await fn();
  }
  const ctx: KbWriteTxContext = { perStore: new Map() };
  return kbTxStorage.run(ctx, async () => {
    const result = await fn();
    await flushActiveKbWriteTransaction();
    return result;
  });
}

/** Run a callback inside a fresh isolated KB write transaction. */
export async function runIsolatedWriteTransaction<T>(fn: () => Promise<T> | T): Promise<T> {
  const ctx: KbWriteTxContext = { perStore: new Map() };
  return kbTxStorage.run(ctx, async () => {
    const result = await fn();
    await flushActiveKbWriteTransaction();
    return result;
  });
}

/** Flush any staged primary KB writes associated with the active async transaction context. */
export async function flushActiveKbWriteTransaction(): Promise<KbSyncPublishResult | void> {
  const ctx = kbTxStorage.getStore();
  if (!ctx || ctx.perStore.size === 0) return;
  let last: KbSyncPublishResult | undefined;
  for (const store of [...ctx.perStore.keys()]) {
    last = await store.flushPending();
  }
  return last;
}
