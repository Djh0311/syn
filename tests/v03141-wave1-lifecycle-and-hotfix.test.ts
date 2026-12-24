import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { isIndexIncomplete, recoverCorruptKernelSqlite } from "../src/kernel/dbRecovery";
import { TrashStore } from "../src/kernel/trashStore";
import { restoreBackup, runIncrementalBackup } from "../src/kernel/backup";
import { purgeExpiredLocalArtifactsAsync } from "../src/kernel/maintenanceCleanup";
import { ConversationMeta } from "../src/kernel/conversationMeta";
import { createPureLaborWorkspace, openPureLaborWorkspace } from "../src/kernel/agent/pureLaborWorkspace";
import { createWorktree, guardThreadWorktree } from "../src/kernel/gitWorktree";
import { PureLaborSession } from "../src/kernel/agent/pureLaborSession";
import { reclaimIdle, type LifecycleState } from "../src/kernel/agent/sessionLifecycle";
import type { EngineHost, Session } from "../src/kernel/agent/types";
import { KbDocSaveResponseSchema } from "../src/renderer/features/memory/memoryHelpers";
import { BrowserEngineManager } from "../src/main/browser/browserManager";
import * as wb from "../src/renderer/store/workbenchStore";
import type { TranscriptItem } from "../src/shared/protocol";

const day = 86_400_000;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function tempDir(prefix = "syn-w1-life-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function putFile(file: string, content: string | Buffer) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

function initGitRepo(repo: string) {
  fs.mkdirSync(repo, { recursive: true });
  putFile(path.join(repo, "README.md"), "# repo\n");
  execFileSync("git", ["init", "-b", "main", repo]);
  execFileSync("git", ["-C", repo, "config", "user.name", "Wave1 Test"]);
  execFileSync("git", ["-C", repo, "config", "user.email", "w1@example.invalid"]);
  execFileSync("git", ["-C", repo, "add", "."]);
  execFileSync("git", ["-C", repo, "commit", "-m", "init"]);
}

describe("Wave 1 · 底座 4 · 防丢数据与资源生命周期", () => {
  it("B-P0-9: SQLite recovery writes index-incomplete.json and TrashStore refuses to sweep surviving JSONLs", () => {
    const dataDir = tempDir("syn-w1-dbrecov-");
    const dbPath = path.join(dataDir, "kernel.sqlite");
    fs.writeFileSync(dbPath, "CORRUPTED-NOT-SQLITE-BYTES");
    const survivorId = "survivor-thread-999";
    const survivorFile = putFile(
      path.join(dataDir, "threads", `${survivorId}.jsonl`),
      JSON.stringify({ type: "user", itemId: "u1", threadId: survivorId, text: "keep me", createdAt: new Date().toISOString() }) + "\n",
    );

    const recovery = recoverCorruptKernelSqlite(dataDir, new Error("database disk image is malformed"));
    expect(recovery.rebuiltFresh || recovery.restoredFromSnapshot !== null).toBe(true);
    expect(isIndexIncomplete(dataDir)).toBe(true);
    expect(fs.existsSync(path.join(dataDir, "modules", "governance", "index-incomplete.json"))).toBe(true);

    // Recovered DB only knows "recovered-old-1", NOT survivorId.
    const trash = new TrashStore(dataDir, () => new Set(["recovered-old-1"]));
    const trashed = trash.put({
      kind: "thread",
      resourceId: "deleted-thread-1",
      title: "已删对话",
      deletedBy: "user",
      auditId: "audit-1",
      payload: {},
    });
    trash.permanentlyDelete(trashed.trashId);

    expect(fs.existsSync(survivorFile)).toBe(true);
    expect(fs.readFileSync(survivorFile, "utf8")).toContain("keep me");
  });

  it("B-P0-10 & B03: backup restore rolls back real tx.json journal, stays retryable, and fails closed on rollback-incomplete", async () => {
    const root = tempDir("syn-w1-backup-");
    const dataDir = path.join(root, "data");
    const backupDir = path.join(root, "backup");
    fs.mkdirSync(dataDir, { recursive: true });
    // Build a valid minimal kernel.sqlite + settings.json and create a real incremental backup.
    const db = new DatabaseSync(path.join(dataDir, "kernel.sqlite"));
    db.exec("PRAGMA user_version = 1; CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT);");
    db.close();
    const settingsPath = putFile(path.join(dataDir, "settings.json"), '{"theme":"original"}');
    runIncrementalBackup({ dataDir, destDir: backupDir });

    // Simulate power loss mid-restore using the REAL production tx.json schema (target/saved/existed/directories/publish).
    const stageDir = path.join(dataDir, ".syn-backup-stage");
    fs.mkdirSync(path.join(stageDir, "originals"), { recursive: true });
    const savedId = randomUUID();
    const savedOrig = putFile(path.join(stageDir, savedId), '{"theme":"precious-original"}');
    putFile(settingsPath, '{"theme":"corrupted-mid-restore"}');
    putFile(
      path.join(stageDir, "lock.json"),
      JSON.stringify({ pid: 99999999, bootedAt: 1, kind: "restore", startedAt: new Date().toISOString() }),
    );
    putFile(
      path.join(stageDir, "tx.json"),
      JSON.stringify({
        phase: "applying",
        entries: [{ target: settingsPath, saved: savedOrig, existed: true }],
        directories: [],
        publish: true,
      }),
    );

    const backupMod = (await import("../src/kernel/backup")) as typeof import("../src/kernel/backup") & {
      recoverInterruptedBackupRestoreIfNeeded: (dir: string) => void;
    };
    expect(typeof backupMod.recoverInterruptedBackupRestoreIfNeeded).toBe("function");

    // 1. Recovery MUST actually restore the overwritten target file to its original bytes.
    backupMod.recoverInterruptedBackupRestoreIfNeeded(dataDir);
    expect(fs.readFileSync(settingsPath, "utf8")).toBe('{"theme":"precious-original"}');
    expect(fs.existsSync(stageDir)).toBe(false);

    // 2. Subsequent valid backup restore MUST succeed cleanly (retryability).
    const retried = restoreBackup({ dataDir, backupDir, allowWhileRunning: true });
    expect(retried.restoredCount).toBeGreaterThan(0);
    expect(fs.readFileSync(settingsPath, "utf8")).toBe('{"theme":"original"}');

    // 3. B03: When rollback-incomplete marker exists, startup recovery MUST throw fail-closed!
    putFile(path.join(stageDir, "rollback-incomplete"), new Date().toISOString());
    expect(() => backupMod.recoverInterruptedBackupRestoreIfNeeded(dataDir)).toThrow(/回滚未完成|rollback-incomplete|保留临时目录/i);
  });

  it("A-P0-7 & R2-B05: async 30-day cleanup fails closed without db, protects merged/pending AND merged/failed independently of activeThreadIds, deletes control orphan, and preserves main logs", async () => {
    const dir = tempDir("syn-w1-clean-");
    const repo = path.join(tempDir("syn-w1-clean-repo-"), "main");
    initGitRepo(repo);

    const nowMs = Date.now();
    const old = new Date(nowMs - 40 * day);

    const activeWt = path.join(dir, "modules/conversations/worktrees/p/active-db-thread");
    const handoffPendingWt = path.join(dir, "modules/conversations/worktrees/p/deleted-orig-pending");
    const handoffFailedWt = path.join(dir, "modules/conversations/worktrees/p/deleted-orig-failed");
    const controlOrphanWt = path.join(dir, "modules/conversations/worktrees/p/true-orphan");
    for (const [wtPath, branch] of [
      [activeWt, "syn/wt-active"],
      [handoffPendingWt, "syn/wt-handoff-pending"],
      [handoffFailedWt, "syn/wt-handoff-failed"],
      [controlOrphanWt, "syn/wt-orphan"],
    ] as const) {
      fs.mkdirSync(path.dirname(wtPath), { recursive: true });
      execFileSync("git", ["-C", repo, "worktree", "add", "-b", branch, wtPath, "main"]);
    }

    const mainLogs = [
      putFile(path.join(dir, "logs/kernel.log"), "main-log"),
      putFile(path.join(dir, "logs/syn-launchd.log"), "launchd-log"),
      putFile(path.join(dir, "logs/crashes.log"), "crash-log"),
    ];
    const expiredLog = putFile(path.join(dir, "logs/expired-2025.log"), "old");

    const age = (p: string) => {
      const st = fs.lstatSync(p);
      if (st.isDirectory()) {
        for (const entry of fs.readdirSync(p)) age(path.join(p, entry));
      }
      if (!st.isSymbolicLink()) fs.utimesSync(p, old, old);
    };
    age(dir);

    const meta = new ConversationMeta(dir);
    // Original threads deleted; successor threads (NOT in activeThreadIds!) hold merged/pending and merged/failed worktrees.
    meta.setWorktree("successor-pending-B", {
      path: handoffPendingWt,
      branch: "syn/wt-handoff-pending",
      baseBranch: "main",
      baseCommit: "abc",
      status: "merged",
      cleanupStatus: "pending",
      createdAt: old.toISOString(),
    });
    meta.setWorktree("successor-failed-C", {
      path: handoffFailedWt,
      branch: "syn/wt-handoff-failed",
      baseBranch: "main",
      baseCommit: "abc",
      status: "merged",
      cleanupStatus: "failed",
      createdAt: old.toISOString(),
    });

    // 1. Without db -> fail-closed! All 4 worktrees MUST survive.
    const noDb = await purgeExpiredLocalArtifactsAsync({
      dataDir: dir,
      nowMs,
      meta,
      activeThreadIds: new Set(["active-db-thread"]),
    });
    expect(noDb?.skipped).toEqual(
      expect.arrayContaining([{ category: "orphan-worktrees", reason: expect.stringMatching(/fail-closed/) }]),
    );
    expect(fs.existsSync(activeWt)).toBe(true);
    expect(fs.existsSync(handoffPendingWt)).toBe(true);
    expect(fs.existsSync(handoffFailedWt)).toBe(true);
    expect(fs.existsSync(controlOrphanWt)).toBe(true);

    // 2. With db, successor-pending-B & successor-failed-C deliberately EXCLUDED from activeThreadIds:
    //    R2-B05 proves merged && cleanupStatus !== "cleaned" protects them independently of activeThreadIds!
    const fakeDb = {
      sql: {
        prepare: () => ({
          all: () => [
            { thread_id: "active-db-thread" },
            { thread_id: "successor-pending-B" },
            { thread_id: "successor-failed-C" },
          ],
        }),
      },
    };
    const withDb = await purgeExpiredLocalArtifactsAsync({
      dataDir: dir,
      nowMs,
      meta,
      db: fakeDb,
      activeThreadIds: new Set(["active-db-thread"]),
    });
    expect(withDb?.counts.orphanWorktrees).toBe(1);
    expect(fs.existsSync(controlOrphanWt)).toBe(false);
    expect(fs.existsSync(activeWt)).toBe(true);
    expect(fs.existsSync(handoffPendingWt)).toBe(true);
    expect(fs.existsSync(handoffFailedWt)).toBe(true);
    for (const mainLog of mainLogs) expect(fs.existsSync(mainLog), mainLog).toBe(true);
    expect(fs.existsSync(expiredLog)).toBe(false);
  });

  it("R2-B01: recoverInterruptedBackupRestoreIfNeeded refuses read-only machine with uncommitted tx.json and performs zero disk writes", async () => {
    const root = tempDir("syn-w1-r2b01-");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    putFile(
      path.join(dataDir, "machine.json"),
      JSON.stringify({ machineId: "ro-mach-1", hostname: "ro-host", displayName: "ReadOnly", osKind: "linux", readOnlyMode: true }),
    );
    const settingsPath = putFile(path.join(dataDir, "settings.json"), '{"theme":"corrupted-mid-restore"}');
    const stageDir = path.join(dataDir, ".syn-backup-stage");
    fs.mkdirSync(path.join(stageDir, "originals"), { recursive: true });
    const savedOrig = putFile(path.join(stageDir, randomUUID()), '{"theme":"precious-original"}');
    putFile(
      path.join(stageDir, "lock.json"),
      JSON.stringify({ pid: 99999999, bootedAt: 1, kind: "restore", startedAt: new Date().toISOString() }),
    );
    putFile(
      path.join(stageDir, "tx.json"),
      JSON.stringify({
        phase: "applying",
        entries: [{ target: settingsPath, saved: savedOrig, existed: true }],
        directories: [],
        publish: true,
      }),
    );

    const snapshotDir = (base: string): Record<string, string> => {
      const out: Record<string, string> = {};
      const walk = (cur: string) => {
        for (const entry of fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
          const full = path.join(cur, entry.name);
          const rel = path.relative(base, full).replaceAll(path.sep, "/");
          if (entry.isDirectory()) {
            out[rel] = "<dir>";
            walk(full);
          } else {
            out[rel] = fs.readFileSync(full, "utf8");
          }
        }
      };
      walk(base);
      return out;
    };
    const before = snapshotDir(dataDir);

    const { recoverInterruptedBackupRestoreIfNeeded } = await import("../src/kernel/backup");
    expect(() => recoverInterruptedBackupRestoreIfNeeded(dataDir)).toThrow(/只读/);

    const after = snapshotDir(dataDir);
    expect(after).toEqual(before);
    expect(fs.existsSync(path.join(dataDir, ".syn-backup-stage.lock"))).toBe(false);
  });

  it("R2-B04: assessWorktreeCleanupSafety allows named idle & merged detached HEAD worktrees but protects detached HEAD with unique commits", async () => {
    const { assessWorktreeCleanupSafety } = await import("../src/kernel/gitWorktree");
    const root = tempDir("syn-w1-r2b04-");
    const repo = path.join(root, "repo");
    initGitRepo(repo);

    // 1. Named branch idle worktree (merged into main / zero ahead)
    const namedWt = path.join(root, "wt-named");
    execFileSync("git", ["-C", repo, "worktree", "add", "-b", "syn/wt-named-idle", namedWt, "main"]);

    // 2. Detached HEAD worktree pointing at a commit already merged into main
    const mergedCommit = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const detachedMergedWt = path.join(root, "wt-detached-merged");
    execFileSync("git", ["-C", repo, "worktree", "add", "--detach", detachedMergedWt, mergedCommit]);

    // 3. Detached HEAD worktree containing a unique unmerged commit
    const detachedUniqueWt = path.join(root, "wt-detached-unique");
    execFileSync("git", ["-C", repo, "worktree", "add", "--detach", detachedUniqueWt, mergedCommit]);
    putFile(path.join(detachedUniqueWt, "unique-work.txt"), "do not lose me\n");
    execFileSync("git", ["-C", detachedUniqueWt, "add", "unique-work.txt"]);
    execFileSync("git", ["-C", detachedUniqueWt, "config", "user.name", "Wave1 Test"]);
    execFileSync("git", ["-C", detachedUniqueWt, "config", "user.email", "w1@example.invalid"]);
    execFileSync("git", ["-C", detachedUniqueWt, "commit", "-m", "detached unique commit"]);

    const resNamed = await assessWorktreeCleanupSafety(namedWt, undefined, { checkUnmergedCommits: false });
    expect(resNamed.safe).toBe(true);

    const resMergedDetached = await assessWorktreeCleanupSafety(detachedMergedWt, undefined, { checkUnmergedCommits: false });
    expect(resMergedDetached.safe).toBe(true);

    const resUniqueDetached = await assessWorktreeCleanupSafety(detachedUniqueWt, undefined, { checkUnmergedCommits: false });
    expect(resUniqueDetached.safe).toBe(false);
    expect(resUniqueDetached.reason).toContain("游离提交");
  });

  it("A-P0-6: reclaimIdle automatically stops idle PureLaborSession containers after short TTL", async () => {
    const closeSpy = vi.fn(async () => {});
    const fakePureLaborRpc = Object.create(PureLaborSession.prototype) as PureLaborSession & {
      idle: boolean;
      close: () => Promise<void>;
    };
    Object.defineProperty(fakePureLaborRpc, "idle", { get: () => true, configurable: true });
    fakePureLaborRpc.close = closeSpy;

    const idlePureLaborSession = {
      sid: "pl-sid-1",
      restorable: false,
      lastActiveAt: Date.now() - 5 * 60_000,
      closing: false,
      rpc: fakePureLaborRpc,
    } as unknown as Session;

    const host = {
      sessions: new Map([["t-pl-1", idlePureLaborSession]]),
      queues: new Map(),
      retryCleanup: new Map(),
      db: { thread: () => ({ status: "idle" }) },
      busy: () => false,
      pending: () => [],
      getAutoResume: () => undefined,
    } as unknown as EngineHost;

    const state: LifecycleState = {
      idleTimeoutMs: 30 * 60_000,
      idleLimit: 8,
      hibernations: new Set(),
      hibernating: new Map(),
    } as unknown as LifecycleState;

    const reclaimed = await reclaimIdle(host, state, false);
    expect(reclaimed).toBe(1);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(host.sessions.has("t-pl-1")).toBe(false);
  });

  it("B-P1-11: pureLaborWorkspace preserves non-UTF-8 / GBK bytes losslessly during review/apply", async () => {
    const root = tempDir("syn-w1-gbk-");
    const repo = path.join(root, "repo");
    const runtimeDir = path.join(root, "runtime");
    initGitRepo(repo);

    const ws = await createPureLaborWorkspace(repo, runtimeDir);
    onTestFinished(() => ws.close());
    // Non-UTF-8 GBK bytes ("你好") + raw invalid UTF-8 tail bytes.
    const gbkBytes = Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0x0a, 0xff, 0xfe]);
    fs.writeFileSync(path.join(ws.dir, "gbk.txt"), gbkBytes);

    const reviewed = await ws.review();
    const reopened = openPureLaborWorkspace(runtimeDir, ws.reference);
    const reReview = await reopened.review();
    await reopened.apply(reReview.id, repo);

    expect(reviewed.id).not.toBe("");
    const applied = fs.readFileSync(path.join(repo, "gbk.txt"));
    expect(applied.equals(gbkBytes)).toBe(true);
  });

  it("B-P1-11: gitWorktree guardThreadWorktree refuses to silently delete non-cache .gitignore files", async () => {
    const root = tempDir("syn-w1-wtign-");
    const repo = path.join(root, "repo");
    const dataDir = path.join(root, "data");
    initGitRepo(repo);
    putFile(path.join(repo, ".gitignore"), "local-notes.txt\n");
    execFileSync("git", ["-C", repo, "add", ".gitignore"]);
    execFileSync("git", ["-C", repo, "commit", "-m", "add gitignore"]);

    const wt = await createWorktree(dataDir, repo, "p1", "thread-ign-1");
    const ignoredFile = putFile(path.join(wt.path, "local-notes.txt"), "IMPORTANT_USER_NOTE");
    const meta = new ConversationMeta(dataDir);
    meta.setWorktree("thread-ign-1", wt);

    await expect(guardThreadWorktree(meta, "thread-ign-1", { cwd: repo })).rejects.toThrow(/忽略|ignored|local-notes|保留|工作副本/i);
    expect(fs.existsSync(ignoredFile)).toBe(true);
    expect(fs.readFileSync(ignoredFile, "utf8")).toBe("IMPORTANT_USER_NOTE");
  });
});

describe("Wave 1 · 包 1D · 3 项现网立即可感知 P0", () => {
  it("B-P0-12 (1): KbDocSaveResponseSchema accepts kbSync.status === 'ok'", () => {
    const parsed = KbDocSaveResponseSchema.safeParse({
      relPath: "notes/hello.md",
      title: "Hello",
      shelf: "notes",
      updatedAt: new Date().toISOString(),
      sizeBytes: 12,
      content: "# Hello\n",
      kbSync: {
        status: "ok",
        at: new Date().toISOString(),
        commitSha: null,
        paths: ["notes/hello.md"],
        detail: "synced",
        usedTailscale: false,
      },
    });
    expect(parsed.success).toBe(true);
  });

  it("B-P0-12 (2): BrowserEngineManager closing host window detaches instead of disposing singleton", async () => {
    const makeWindow = () => {
      const win = Object.assign(new EventEmitter(), {
        destroyed: false,
        isDestroyed() {
          return this.destroyed;
        },
        isMinimized: () => false,
        contentView: {
          addChildView: vi.fn(),
          removeChildView: vi.fn(),
        },
      });
      return win;
    };

    let currentWin = makeWindow();
    const fakeView = {
      setBounds: vi.fn(),
      setVisible: vi.fn(),
      webContents: {
        isDestroyed: () => false,
        getURL: () => "",
        getTitle: () => "",
        canGoBack: () => false,
        canGoForward: () => false,
        isLoading: () => false,
        close: vi.fn(),
      },
    };

    const mgr = new BrowserEngineManager({
      dataDir: tempDir("syn-w1-br-"),
      getMainWindow: () => currentWin as unknown as Electron.BaseWindow,
    });
    const spaceId = mgr.getState?.().activeSpaceId ?? "space-main";
    (mgr as unknown as { attached: boolean; activeSpaceId: string; bounds: { x: number; y: number; width: number; height: number } }).attached = true;
    (mgr as unknown as { activeSpaceId: string }).activeSpaceId = spaceId;
    (mgr as unknown as { bounds: { x: number; y: number; width: number; height: number } }).bounds = { x: 0, y: 0, width: 800, height: 600 };
    (mgr as unknown as { views: Map<string, unknown> }).views.set(spaceId, fakeView);
    (mgr as unknown as { mountView: (id: string, view: unknown) => void }).mountView(spaceId, fakeView);
    expect(currentWin.contentView.addChildView).toHaveBeenCalledWith(fakeView);

    currentWin.destroyed = true;
    currentWin.emit("closed");
    expect((mgr as unknown as { disposed: boolean }).disposed).toBe(false);
    expect((mgr as unknown as { attached: boolean }).attached).toBe(false);
    expect(fakeView.setVisible).toHaveBeenCalledWith(false);

    // Re-mounting onto a newly created host window works smoothly.
    const nextWin = makeWindow();
    currentWin = nextWin;
    (mgr as unknown as { attached: boolean }).attached = true;
    (mgr as unknown as { mountView: (id: string, view: unknown) => void }).mountView(spaceId, fakeView);
    expect(nextWin.contentView.addChildView).toHaveBeenCalledWith(fakeView);
    expect((mgr as unknown as { disposed: boolean }).disposed).toBe(false);

    // Only explicit dispose() destroys the singleton.
    await mgr.dispose();
    expect((mgr as unknown as { disposed: boolean }).disposed).toBe(true);
  });

  it("A-P0-8: transcriptHistoryStore paginates continuously past 1500 items without sending { tail: 50, anchorItemId }", async () => {
    const { ensureThreadItemLoaded, transcriptState } = await import("../src/renderer/store/transcriptHistoryStore");
    const { bumpNavigationGeneration } = await import("../src/renderer/store/nodeConnectionStore");
    const nodeId = "node-page-test";
    const threadId = "thread-1600";
    const nowIso = new Date().toISOString();
    const total = 1600;
    const allItems: TranscriptItem[] = Array.from({ length: total }, (_, idx) => ({
      itemId: `item-${String(idx + 1).padStart(4, "0")}`,
      threadId,
      type: "assistant",
      text: `msg ${idx + 1}`,
      createdAt: nowIso,
    }));

    const calls: Array<Record<string, unknown>> = [];
    const fakeThread = {
      threadId,
      projectId: "proj-1",
      entryId: "mock",
      title: "长对话",
      originKind: "user" as const,
      status: "idle" as const,
      archived: false,
      queuedCount: 0,
      createdAt: nowIso,
      updatedAt: nowIso,
      lastActivityAt: nowIso,
    };

    const fakeClient = {
      getThreadDetail: vi.fn(async (_tid: string, _signal?: AbortSignal, page?: Record<string, unknown>) => {
        calls.push(page ?? {});
        if (page && "beforeItemId" in page && typeof page.beforeItemId === "string") {
          const endIdx = allItems.findIndex((i) => i.itemId === page.beforeItemId);
          const startIdx = Math.max(0, endIdx - 50);
          const slice = allItems.slice(startIdx, endIdx);
          return {
            epoch: "e1",
            seq: 1,
            thread: fakeThread,
            items: slice,
            pendingApprovals: [],
            touchedFiles: [],
            hasMoreBefore: startIdx > 0,
            oldestItemId: slice[0]?.itemId,
            totalItems: total,
          };
        }
        // Mirror real server bug: { tail: 50, anchorItemId } returns ONLY the newest 50 items!
        const tailSlice = allItems.slice(total - 50);
        return {
          epoch: "e1",
          seq: 1,
          thread: fakeThread,
          items: tailSlice,
          pendingApprovals: [],
          touchedFiles: [],
          hasMoreBefore: true,
          oldestItemId: tailSlice[0]?.itemId,
          totalItems: total,
          anchorPresent: Boolean(page?.anchorItemId),
        };
      }),
    };

    const { connections } = await import("../src/renderer/store/nodeConnectionStore");
    connections.set(nodeId, {
      client: fakeClient as unknown as ReturnType<typeof wb.client>,
      socket: { dispose: () => {} } as never,
    });
    onTestFinished(() => {
      connections.delete(nodeId);
    });
    wb.useWorkbench.setState({
      selected: { nodeId, threadId },
      items: allItems.slice(total - 50),
      oldestPageCursor: allItems[total - 50]!.itemId,
    });
    transcriptState.detailWatermark = { epoch: "e1", seq: 1 };
    transcriptState.reading = undefined;

    const found = await ensureThreadItemLoaded("item-0001");
    expect(found).toBe(true);
    expect(wb.useWorkbench.getState().items.some((i) => i.itemId === "item-0001")).toBe(true);
    expect(calls.some((p) => "anchorItemId" in p)).toBe(false);
    expect(calls.length).toBeGreaterThan(30);

    // Navigation change mid-pagination cancels cleanly and returns false.
    wb.useWorkbench.setState({
      selected: { nodeId, threadId },
      items: allItems.slice(total - 50),
      oldestPageCursor: allItems[total - 50]!.itemId,
    });
    transcriptState.detailWatermark = { epoch: "e1", seq: 1 };
    transcriptState.reading = undefined;
    let callCount = 0;
    fakeClient.getThreadDetail.mockImplementation(async (_tid: string, _signal?: AbortSignal, page?: Record<string, unknown>) => {
      callCount++;
      if (callCount === 3) {
        bumpNavigationGeneration();
        wb.useWorkbench.setState({ selected: { nodeId, threadId: "other-thread" }, items: [], oldestPageCursor: undefined });
      }
      const endIdx = allItems.findIndex((i) => i.itemId === page?.beforeItemId);
      const startIdx = Math.max(0, endIdx - 50);
      const slice = allItems.slice(startIdx, endIdx);
      return {
        epoch: "e1",
        seq: 1,
        thread: fakeThread,
        items: slice,
        pendingApprovals: [],
        touchedFiles: [],
        hasMoreBefore: startIdx > 0,
        oldestItemId: slice[0]?.itemId,
        totalItems: total,
      };
    });
    const cancelled = await ensureThreadItemLoaded("item-0001");
    expect(cancelled).toBe(false);
    expect(wb.useWorkbench.getState().selected?.threadId).toBe("other-thread");
  });

  it("M01: ensureThreadItemLoaded locates items past 200 pages (210 pages) and stops safely on repeated cursors", async () => {
    const { ensureThreadItemLoaded, transcriptState } = await import("../src/renderer/store/transcriptHistoryStore");
    const { connections } = await import("../src/renderer/store/nodeConnectionStore");
    const nodeId = "node-m01-test";
    const threadId = "thread-10500";
    const nowIso = new Date().toISOString();
    const total = 10_500; // 210 pages of 50 items
    const allItems: TranscriptItem[] = Array.from({ length: total }, (_, idx) => ({
      itemId: `m01-${String(idx + 1).padStart(5, "0")}`,
      threadId,
      type: "assistant",
      text: `msg ${idx + 1}`,
      createdAt: nowIso,
    }));
    const fakeThread = {
      threadId,
      projectId: "proj-1",
      entryId: "mock",
      title: "超长对话 M01",
      originKind: "user" as const,
      status: "idle" as const,
      archived: false,
      queuedCount: 0,
      createdAt: nowIso,
      updatedAt: nowIso,
      lastActivityAt: nowIso,
    };
    const fakeClient = {
      getThreadDetail: vi.fn(async (_tid: string, _signal?: AbortSignal, page?: Record<string, unknown>) => {
        const endIdx = allItems.findIndex((i) => i.itemId === page?.beforeItemId);
        const startIdx = Math.max(0, endIdx - 50);
        const slice = allItems.slice(startIdx, endIdx);
        return {
          epoch: "e1",
          seq: 1,
          thread: fakeThread,
          items: slice,
          pendingApprovals: [],
          touchedFiles: [],
          hasMoreBefore: startIdx > 0,
          oldestItemId: slice[0]?.itemId,
          totalItems: total,
        };
      }),
    };
    connections.set(nodeId, {
      client: fakeClient as unknown as ReturnType<typeof wb.client>,
      socket: { dispose: () => {} } as never,
    });
    onTestFinished(() => {
      connections.delete(nodeId);
    });
    wb.useWorkbench.setState({
      selected: { nodeId, threadId },
      items: allItems.slice(total - 50),
      oldestPageCursor: allItems[total - 50]!.itemId,
    });
    transcriptState.detailWatermark = { epoch: "e1", seq: 1 };
    transcriptState.reading = undefined;

    const foundPast200 = await ensureThreadItemLoaded("m01-00001");
    expect(foundPast200).toBe(true);
    expect(wb.useWorkbench.getState().items.some((i) => i.itemId === "m01-00001")).toBe(true);
    expect(fakeClient.getThreadDetail.mock.calls.length).toBeGreaterThan(200);

    // Repeated cursor cycle guard: must exit cleanly with false without hanging.
    let repeatCalls = 0;
    fakeClient.getThreadDetail.mockImplementation(async () => {
      repeatCalls++;
      return {
        epoch: "e1",
        seq: 1,
        thread: fakeThread,
        items: allItems.slice(100, 150),
        pendingApprovals: [],
        touchedFiles: [],
        hasMoreBefore: true,
        oldestItemId: "stuck-cursor-same",
        totalItems: total,
      };
    });
    wb.useWorkbench.setState({
      selected: { nodeId, threadId },
      items: allItems.slice(total - 50),
      oldestPageCursor: "stuck-cursor-same",
    });
    transcriptState.detailWatermark = { epoch: "e1", seq: 1 };
    transcriptState.reading = undefined;
    const cycleRes = await ensureThreadItemLoaded("never-exists-id");
    expect(cycleRes).toBe(false);
    expect(repeatCalls).toBeLessThanOrEqual(3);
  });
});
