import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MarkdownStore } from "../src/kernel/memory/markdownStore";
import { recordStoreBatch, type MutationHost } from "../src/kernel/memory/markdownStoreSync";
import type { KbMirrorCoordinator } from "../src/kernel/memory/kbMirror";
import type { KbPrimaryClient } from "../src/kernel/memory/kbPrimary";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("v0.3.6-W3-B MarkdownStore mirror getter & recordStoreBatch precedence", () => {
  it("P1-1: reconcilePendingWrites started in constructor sees kbMirror attached afterwards via attachMirror()", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "syn-w3-p1-1-"));
    tempDirs.push(root);
    const kbDir = path.join(root, "kb");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(path.join(kbDir, ".syn-memory"), { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    // Seed a pending write entry in .syn-memory/history.json so constructor's recoverPrimary()
    // immediately kicks off reconcilePendingWrites() before attachMirror() is called.
    const pendingEntry = {
      changeId: "chg-pending-1",
      by: "user",
      createdAt: "2026-12-11T00:00:00.000Z",
      summary: "pending write",
      paths: ["我是谁.md"],
      kbSync: {
        status: "pending",
        at: "2026-12-11T00:00:00.000Z",
        commitSha: null,
        paths: ["我是谁.md"],
        detail: "pending",
        usedTailscale: false,
        queueId: "write-id-42",
      },
    };
    fs.writeFileSync(path.join(kbDir, ".syn-memory", "history.json"), JSON.stringify([pendingEntry]), "utf8");

    let resolveStatus!: (val: { found: boolean; commitSha: string; route: "direct" | "tailscale" }) => void;
    const statusPromise = new Promise<{ found: boolean; commitSha: string; route: "direct" | "tailscale" }>(
      (resolve) => {
        resolveStatus = resolve;
      },
    );
    const fakePrimaryClient = {
      status: vi.fn(() => statusPromise),
    } as unknown as KbPrimaryClient;

    // 1. Construct store (mirrors knowledgeDomain.ts:200 — triggers recoverPrimary() -> reconcilePendingWrites() before attachMirror)
    const store = new MarkdownStore(dataDir, kbDir, {
      kbWriteMode: "sync-publish",
      kbPrimary: {
        enabled: true,
        host: "mock-primary",
        transport: "mock",
      },
      kbPrimaryClient: fakePrimaryClient,
    });

    // 2. Attach mirror AFTER construction (mirrors knowledgeDomain.ts:220)
    const recordWriteOutcome = vi.fn();
    const syncAfterWrite = vi.fn(async () => ({ ok: true }));
    const getProjection = vi.fn(() => ({
      mode: "primary" as const,
      reachable: true,
      route: "direct" as const,
      stale: false,
      lastSyncedAt: null,
      lastCommitSha: null,
      lastError: null,
      pendingWriteCount: 0,
    }));
    const fakeMirror = {
      recordWriteOutcome,
      syncAfterWrite,
      getProjection,
    } as unknown as KbMirrorCoordinator;
    store.attachMirror(fakeMirror);

    // 3. Resolve primary status check and await reconcile
    resolveStatus({ found: true, commitSha: "abc123def", route: "direct" });
    await store.reconcilePendingWrites();

    expect(fakePrimaryClient.status).toHaveBeenCalledWith("write-id-42");
    expect(recordWriteOutcome).toHaveBeenCalledWith(
      expect.objectContaining({
        reachable: true,
        route: "direct",
        writeId: "write-id-42",
        writeStatus: "ok",
        commitSha: "abc123def",
      }),
    );
    expect(syncAfterWrite).toHaveBeenCalledWith({ waitBudgetMs: 1200 });
  });

  it("P2-3: recordStoreBatch checks !storeTx (500 tx_required) before expectedFileHash (409) in primary mode", () => {
    const host = {
      assertWritable: () => {},
      getStorageMode: () => "primary",
      getWritingJobId: () => undefined,
      read: () => "current content",
      getStoreTx: () => undefined,
      jobPath: (id: string) => `.syn-kb/jobs/${id}.json`,
      jobWrites: () => [],
      commit: () => {},
      listHistory: () => [],
      onRevert: () => {},
    } as unknown as MutationHost;

    try {
      recordStoreBatch(
        host,
        [{ relPath: "我是谁.md", content: "next content", expectedFileHash: "wrong-hash" }],
        { by: "user", summary: "test" },
      );
      expect.unreachable("should have thrown 500 tx_required");
    } catch (err: unknown) {
      expect((err as { status?: number; code?: string }).status).toBe(500);
      expect((err as { status?: number; code?: string }).code).toBe("tx_required");
    }
  });
});
