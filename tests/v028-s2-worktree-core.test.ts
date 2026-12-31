import { DatabaseSync } from "node:sqlite";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fixture } from "./kernelFixture";
import { BotManager } from "../src/kernel/botManager";
import { buildCapabilityCatalog } from "../src/kernel/capabilityCatalog";
import { IndexDb } from "../src/kernel/db";
import { EventBus } from "../src/kernel/eventBus";
import { createWorktree, discardWorktree, worktreeStatus } from "../src/kernel/gitWorktree";
import { Scheduler } from "../src/kernel/scheduler";
import { startKernel } from "../src/kernel/server";
import { SessionHistoryStore } from "../src/kernel/sessionHistoryStore";
import { SessionRouteBindingStore } from "../src/kernel/sessionRouteBinding";
import { TerminalManager } from "../src/kernel/terminalManager";
import { TranscriptStore } from "../src/kernel/transcriptStore";
import { TrashStore } from "../src/kernel/trashStore";
import { parseTranscriptWithStats } from "../src/kernel/usage/parsers";
import { ledgerReport } from "../src/kernel/usage/turnLedger";
import { getAppVersion } from "../src/shared/serviceUnit";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function initRepo(dir: string) {
  const cwd = path.join(dir, "repo");
  fs.mkdirSync(cwd, { recursive: true });
  git(cwd, "init", "-b", "main");
  git(cwd, "config", "user.name", "Fixture");
  git(cwd, "config", "user.email", "fixture@local");
  fs.writeFileSync(path.join(cwd, "note.md"), "initial\n");
  git(cwd, "add", ".");
  git(cwd, "commit", "-m", "initial");
  return cwd;
}

const dirs: string[] = [];
function tempDir(prefix: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("v0.2.8-S2 U4 worktree guard & core fixes", () => {
  it("U4 unit: handles missing dir+branch, dir-only deletion, and deleted baseBranch fallback", async () => {
    const dir = tempDir("syn-u4-unit-");
    const cwd = initRepo(dir);

    const wtMissingBoth = await createWorktree(dir, cwd, "p1", "t-both-1");
    fs.rmSync(wtMissingBoth.path, { recursive: true, force: true });
    git(cwd, "worktree", "prune");
    git(cwd, "branch", "-D", wtMissingBoth.branch);

    await expect(worktreeStatus(cwd, wtMissingBoth)).resolves.toMatchObject({
      exists: false,
      branchMissing: true,
      dirtyFiles: [],
      aheadCount: 0,
      hasUnmergedChanges: false,
    });

    const wtDirOnlyClean = await createWorktree(dir, cwd, "p1", "t-dironly-clean");
    fs.rmSync(wtDirOnlyClean.path, { recursive: true, force: true });
    await expect(worktreeStatus(cwd, wtDirOnlyClean)).resolves.toMatchObject({
      exists: false,
      dirtyFiles: [],
      aheadCount: 0,
      hasUnmergedChanges: false,
    });

    const wtDirOnlyAhead = await createWorktree(dir, cwd, "p1", "t-dironly-ahead");
    fs.writeFileSync(path.join(wtDirOnlyAhead.path, "ahead.txt"), "1\n");
    git(wtDirOnlyAhead.path, "add", ".");
    git(wtDirOnlyAhead.path, "commit", "-m", "ahead commit");
    fs.rmSync(wtDirOnlyAhead.path, { recursive: true, force: true });
    await expect(worktreeStatus(cwd, wtDirOnlyAhead)).resolves.toMatchObject({
      exists: false,
      dirtyFiles: [],
      aheadCount: 1,
      hasUnmergedChanges: true,
    });

    const wtBaseDeleted = await createWorktree(dir, cwd, "p1", "t-base-del");
    git(cwd, "checkout", "-b", "side-base");
    git(cwd, "branch", "-D", "main");
    fs.writeFileSync(path.join(wtBaseDeleted.path, "feat.txt"), "feature\n");
    git(wtBaseDeleted.path, "add", ".");
    git(wtBaseDeleted.path, "commit", "-m", "feature commit");
    await expect(worktreeStatus(cwd, wtBaseDeleted)).resolves.toMatchObject({
      exists: true,
      aheadCount: 1,
      hasUnmergedChanges: true,
    });

    await expect(worktreeStatus(cwd, { ...wtMissingBoth, status: "active" })).resolves.toMatchObject({
      branchMissing: true,
    });
  });

  it("U4 HTTP: external dir+branch delete unlocks discard without Gavel; 0-change auto-cleans archive/delete/project-trash; dirty/unmerged blocks 409", async () => {
    const f = await fixture();
    const cwd = initRepo(f.root);
    const project = await f.client.createProject({ name: "social-chess", cwd });

    // 1) External dir + branch deletion -> discard succeeds without 428 Gavel
    const tDead = await f.client.createThread({ projectId: project.projectId, entryId: "mock", useWorktree: true });
    fs.rmSync(tDead.worktree!.path, { recursive: true, force: true });
    git(cwd, "worktree", "prune");
    git(cwd, "branch", "-D", tDead.worktree!.branch);
    await expect(f.client.discardThreadWorktree(tDead.threadId)).resolves.toMatchObject({ ok: true });
    expect((await f.client.getThreadDetail(tDead.threadId)).thread.worktree?.status).toBe("discarded");

    // [旧预期：0 改动 worktree 归档时自动删除目录并置为 discarded，脏 worktree 归档抛 409 → 新预期：归档无论干净还是脏 worktree 一律原地冻结保留（status=active、目录和未提交改动原封不动），仅永久删除（deleteThread / deleteProject）保持 0 改动自动清理与脏改动 409 护盘 → 依据：2026-12-31 13:43 老板拍板（v0.3.27 归档单条对话原地冻结保留 worktree，永久删除仍 409 护盘）]
    // 2) 0-change active worktree -> archive freezes worktree in place & succeeds
    const tCleanArch = await f.client.createThread({ projectId: project.projectId, entryId: "mock", useWorktree: true });
    const cleanArchPath = tCleanArch.worktree!.path;
    const archived = await f.client.updateThread(tCleanArch.threadId, { archived: true });
    expect(archived.archived).toBe(true);
    expect(fs.existsSync(cleanArchPath)).toBe(true);
    expect((await f.client.getThreadDetail(tCleanArch.threadId)).thread.worktree?.status).toBe("active");

    // 3) 0-change active worktree -> thread delete auto-cleans & succeeds
    const tCleanDel = await f.client.createThread({ projectId: project.projectId, entryId: "mock", useWorktree: true });
    const cleanDelPath = tCleanDel.worktree!.path;
    await expect(f.client.deleteThread(tCleanDel.threadId)).resolves.toMatchObject({ ok: true });
    expect(fs.existsSync(cleanDelPath)).toBe(false);

    // 4) Dirty uncommitted file -> archive freezes worktree in place; permanent delete thread and delete project remain blocked with 409
    const tDirty = await f.client.createThread({ projectId: project.projectId, entryId: "mock", useWorktree: true });
    fs.writeFileSync(path.join(tDirty.worktree!.path, "dirty.txt"), "uncommitted\n");
    const dirtyArchived = await f.client.updateThread(tDirty.threadId, { archived: true });
    expect(dirtyArchived.archived).toBe(true);
    expect(fs.readFileSync(path.join(tDirty.worktree!.path, "dirty.txt"), "utf8")).toBe("uncommitted\n");
    await expect(f.client.deleteThread(tDirty.threadId)).rejects.toMatchObject({ status: 409 });
    await expect(f.client.deleteProject(project.projectId)).rejects.toMatchObject({ status: 409 });

    // Clean up dirty file -> project delete (move to trash) auto-cleans 0-change worktrees & succeeds
    fs.rmSync(path.join(tDirty.worktree!.path, "dirty.txt"));
    await expect(f.client.deleteProject(project.projectId)).resolves.toMatchObject({ ok: true });
    expect(fs.existsSync(tDirty.worktree!.path)).toBe(false);
    expect(fs.existsSync(cleanArchPath)).toBe(false);
  });

  it("U5: startup invalidates stale-version probe-cache.json and re-probes with current APP_VERSION", async () => {
    const f = await fixture();
    const cacheDir = path.join(f.dataDir, "modules", "machines");
    fs.mkdirSync(cacheDir, { recursive: true });
    const cacheFile = path.join(cacheDir, "probe-cache.json");

    await f.restart(() => {
      fs.writeFileSync(
        cacheFile,
        JSON.stringify([
          {
            nodeId: "local-stale",
            label: "Stale",
            baseUrl: "http://127.0.0.1:1",
            isLocal: true,
            online: true,
            reachable: true,
            authorized: true,
            failureKind: null,
            failureDetail: null,
            version: "0.0.1-stale-version",
            lastProbedAt: new Date(0).toISOString(),
            checkedAt: new Date(0).toISOString(),
            source: "live",
          },
        ]),
      );
    });

    await expect
      .poll(
        () => {
          if (!fs.existsSync(cacheFile)) return null;
          const rows = JSON.parse(fs.readFileSync(cacheFile, "utf8")) as Array<{ isLocal?: boolean; version?: string }>;
          return rows.find((r) => r.isLocal)?.version ?? null;
        },
        { interval: 25, timeout: 4000 },
      )
      .toBe(getAppVersion());
  });

  it("F-016: purging trashed project deletes orphaned threads/*.jsonl transcripts", () => {
    const dataDir = tempDir("syn-f016-purge-");
    const threadsDir = path.join(dataDir, "threads");
    fs.mkdirSync(threadsDir, { recursive: true });
    fs.writeFileSync(path.join(threadsDir, "live-thread.jsonl"), '{"type":"user","text":"keep"}\n');
    fs.writeFileSync(path.join(threadsDir, "orphan-thread.jsonl"), '{"type":"user","text":"purge"}\n');

    const trash = new TrashStore(dataDir, () => new Set(["live-thread"]));
    const parked = trash.put({
      kind: "project",
      title: "proj",
      resourceId: "proj-1",
      deletedBy: "user",
      payload: {
        project: { projectId: "proj-1", name: "proj", cwd: dataDir },
        threads: [{ threadId: "orphan-thread", projectId: "proj-1" }],
      },
    });
    expect(fs.existsSync(path.join(threadsDir, "orphan-thread.jsonl"))).toBe(true);
    trash.permanentlyDelete(parked.trashId);
    expect(fs.existsSync(path.join(threadsDir, "orphan-thread.jsonl"))).toBe(false);
    expect(fs.existsSync(path.join(threadsDir, "live-thread.jsonl"))).toBe(true);
  });

  it("F-104: resolveAgyThreadRoute performs zero synchronous disk writes and persists via deferred flush", async () => {
    const root = tempDir("syn-f104-route-");
    const dir = path.join(root, "data");
    const configHome = path.join(root, "magpie");
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(path.join(configHome, "official-agy"), { recursive: true });
    fs.writeFileSync(
      path.join(configHome, "official-agy", "router_state.json"),
      JSON.stringify({ session_accounts: { "acp-f104": "acct@example.com" } }),
    );
    const store = new SessionRouteBindingStore(dir);
    store.bindOnConnect("thread-f104", "agy", "acp-f104", configHome);
    await expect.poll(() => fs.existsSync(store.filePath)).toBe(true);

    // Mutate router_state.json so resolveAgyThreadRoute triggers deferred auto-heal write
    fs.writeFileSync(
      path.join(configHome, "official-agy", "router_state.json"),
      JSON.stringify({ session_accounts: { "acp-f104": "healed@example.com" } }),
    );
    const writeSpy = vi.spyOn(fs, "writeFileSync");
    const renameSpy = vi.spyOn(fs, "renameSync");
    const resolved = store.resolveAgyThreadRoute(
      { threadId: "thread-f104", entryId: "agy", acpSessionId: "acp-f104" },
      configHome,
    );
    expect(resolved?.account).toBe("healed@example.com");
    expect(writeSpy).not.toHaveBeenCalled();
    expect(renameSpy).not.toHaveBeenCalled();

    writeSpy.mockRestore();
    renameSpy.mockRestore();
    await expect
      .poll(() => fs.readFileSync(store.filePath, "utf8"))
      .toContain("healed@example.com");
  });

  it("F-062: computes non-null monthlyEquivalentUsd without SYN_USAGE_CNY_PER_USD and exposes corruptLines", async () => {
    vi.stubEnv("SYN_USAGE_CNY_PER_USD", "");
    const dir = tempDir("syn-f062-");
    const jsonlFile = path.join(dir, "usage.jsonl");
    fs.writeFileSync(jsonlFile, "{bad json line\n");
    const parsed = await parseTranscriptWithStats({ path: jsonlFile, provider: "claude" });
    expect(parsed.corruptLines).toBe(1);

    const report = ledgerReport(
      [],
      [
        {
          id: "sub-cny",
          category: "AI订阅额度",
          name: "SubCny",
          purpose: "test",
          cycle: "月付",
          costRaw: "¥72/月",
          nextDueDate: "2099-01-01",
          method: "自动扣款",
          risk: "P2",
          notes: "",
          daysUntil: 30,
          alertLevel: "none",
          alertReason: null,
          missingDate: false,
          lowBalance: false,
          canQuickRenew: false,
          monthlyCostCny: 72,
          monthlyCostUsd: null,
          creditAmountCny: null,
          creditAmountUsd: null,
        },
      ],
    );
    expect(report.scope).toBe("local_node");
    expect(report.renewalComparison.items[0].monthlyEquivalentUsd).toBeCloseTo(10, 5);
    expect(report.renewalComparison.monthlyEquivalentUsd).toBeCloseTo(10, 5);
  });

  it("F-064: self-heals corrupt index.sqlite, prunes deleted sessions, persists scannedAt, and surfaces skippedLines on thread read", async () => {
    const dir = tempDir("syn-f064-");
    const root = path.join(dir, "threads");
    fs.mkdirSync(root, { recursive: true });
    const sessionA = path.join(root, "sess-a.jsonl");
    const sessionB = path.join(root, "sess-b.jsonl");
    fs.writeFileSync(sessionA, JSON.stringify({ type: "user", text: "alpha message" }) + "\n");
    fs.writeFileSync(sessionB, JSON.stringify({ type: "user", text: "beta message" }) + "\n");

    const store = new SessionHistoryStore(dir, [{ source: "syn", path: root }]);
    const first = await store.scan();
    expect(first.scannedAt).toBeGreaterThan(0);
    expect(store.search().items).toHaveLength(2);

    // Deleting sessionB prunes it on rescan
    fs.rmSync(sessionB);
    await store.scan();
    expect(store.search().items.map((i) => i.sessionId)).toEqual(["sess-a"]);

    // Corrupting index.sqlite quarantines and self-heals cleanly
    fs.writeFileSync(store.indexPath, "NOT A VALID SQLITE DATABASE");
    const healed = new SessionHistoryStore(dir, [{ source: "syn", path: root }]);
    expect(healed.search().items).toHaveLength(0);
    await healed.scan();
    expect(healed.search().items.map((i) => i.sessionId)).toEqual(["sess-a"]);

    // Reopen reads persisted scannedAt from meta table
    const reopened = new SessionHistoryStore(dir, [{ source: "syn", path: root }]);
    reopened.search();
    expect(reopened.status.scannedAt).toBeGreaterThan(0);

    // HTTP thread read surfaces skippedLines when transcript contains corrupt JSONL lines
    const f = await fixture({ authToken: "f064-token" });
    const t = await f.thread();
    const transcriptFile = path.join(f.dataDir, "threads", t.threadId + ".jsonl");
    fs.writeFileSync(
      transcriptFile,
      JSON.stringify({
        itemId: "u-ok",
        threadId: t.threadId,
        type: "user",
        text: "ok",
        createdAt: new Date().toISOString(),
      }) + "\n{corrupt\n",
    );
    const res = await fetch(`${f.url}/api/threads/${encodeURIComponent(t.threadId)}`, {
      headers: { Authorization: "Bearer f064-token" },
    });
    expect(res.ok).toBe(true);
    const detail = (await res.json()) as { skippedLines?: number };
    expect(detail.skippedLines).toBe(1);
  });

  it("F-065: TerminalManager readOutput unifies cursor, endByte, and totalBytes coordinate space", async () => {
    const dir = tempDir("syn-f065-");
    const db = new IndexDb(dir);
    const bus = new EventBus(() => {});
    const manager = new TerminalManager(db, bus);
    try {
      const p = db.createProject("m1", "term-proj", dir);
      const created = manager.create(
        { projectId: p.projectId },
        { file: process.execPath, args: ["-e", "process.stdout.write('hello\\n' + 'x'.repeat(70000) + '\\nworld\\n'); setTimeout(() => {}, 50);"] },
      );
      await expect.poll(() => manager.readOutput(created.terminalId).output).toContain("world");
      const full = manager.readOutput(created.terminalId);
      expect(full.totalBytes).toBe(full.endByte);
      expect(full.cursor).toBe(full.endByte);

      const incremental = manager.readOutput(created.terminalId, { afterByte: full.cursor });
      expect(incremental.totalBytes).toBe(full.cursor);
      expect(incremental.endByte).toBe(full.cursor);
      expect(incremental.output).toBe("");
    } finally {
      await manager.dispose();
      db.sql.close();
    }
  });

  it("F-107: capabilityCatalog binds remote service availability to observed machineReachability", async () => {
    const catalog = await buildCapabilityCatalog({
      localNodeId: "local",
      localMachine: "win-wsl",
      remoteServices: {
        g4: { machine: "edge-host" },
        clipHub: { machine: "primary-host" },
      },
      machineReachability: {
        "edge-host": { reachable: false, reason: "SSH unreachable" },
        "primary-host": { reachable: true },
      },
      listCapabilities: () => [],
    });
    const g4 = catalog.items.find((i) => i.invokeCapabilityId === "g4_call");
    const clip = catalog.items.find((i) => i.invokeCapabilityId === "clip_hub_query");
    expect(g4?.available).toBe(false);
    expect(g4?.unavailableReason).toContain("SSH unreachable");
    expect(clip).toBeUndefined();
  });

  it("F-035: Scheduler locks last-scan.json and applies explicit timezone; BotManager uses model contextWindow", async () => {
    const dir = tempDir("syn-f035-");
    const db = new IndexDb(dir);
    const bus = new EventBus(() => {});
    const store = new TranscriptStore(dir);
    try {
      const project = db.createProject("m1", "sched-proj", dir);
      db.createSchedule({
        projectId: project.projectId,
        name: "shanghai-9am",
        cron: "0 9 * * *",
        cronText: "每天 09:00",
        entryId: "mock",
        prompt: "hi",
        enabled: true,
        autoArchiveOnSuccess: true,
      });

      const enqueued: string[] = [];
      const scheduler = new Scheduler(db, bus, {
        dataDir: dir,
        timezone: "Asia/Shanghai",
        lookupEntry: () => ({ automationAllowed: true }),
        startScheduledThread: async () => {
          throw Error("unused");
        },
        enqueueSlot: (s, slot) => {
          enqueued.push(`${s.scheduleId}:${slot}`);
        },
        isThreadActive: () => false,
        archiveThread: () => {},
        notify: () => {},
      });
      // 2026-03-01T01:00:00Z is 09:00 Asia/Shanghai
      await scheduler.tick(new Date("2026-03-01T01:00:00.000Z"));
      expect(enqueued).toHaveLength(1);
      expect(enqueued[0]).toContain("2026-03-01T09:00");
      const lastScanFile = path.join(dir, "modules", "automation", "last-scan.json");
      expect(JSON.parse(fs.readFileSync(lastScanFile, "utf8"))).toMatchObject({ timezone: "Asia/Shanghai" });

      const compactCalls: string[] = [];
      const bots = new BotManager(db, bus, store, dir, {
        machineId: "m1",
        getEntry: (id) => ({
          id,
          label: id,
          command: id,
          installed: true,
          automationAllowed: true,
          models: [{ modelId: "custom-10k", name: "Custom 10K", contextWindow: 10000 }],
          capabilities: { mcp: false, loadSession: true, cancel: true, nativeCompact: true },
        }),
        pickDefaultEntry: () => ({ entryId: "mock", modelId: "custom-10k" }),
        isThreadBusy: () => false,
        startThreadTurn: async () => ({ runId: "r1" }),
        enqueueThreadTurn: async () => ({ runId: "r2" }),
        archiveThread: async () => {},
        runNativeCompact: async (threadId) => {
          compactCalls.push(threadId);
          return { ok: true, beforeUsed: 8000, afterUsed: 2000, usageSize: 10000 };
        },
      });
      const bot = bots.create({
        name: "ctx-bot",
        mode: "persistent",
        projectId: project.projectId,
        entryId: "mock",
        modelId: "custom-10k",
        recipeContent: "keep short",
      });
      const sent = await bots.sendMessage(bot.botId, { text: "hello", requestId: "req-1" });
      // ~9000 tokens (~27000 chars) exceeds compactTriggerRatio (0.85) of 10k model window even without usageUsed/usageSize
      store.append({
        threadId: sent.thread.threadId,
        itemId: "u1",
        type: "user",
        text: "a".repeat(27000),
        createdAt: new Date().toISOString(),
      });
      await bots.onThreadSettled(db.thread(sent.thread.threadId), "ok");
      expect(compactCalls).toEqual([sent.thread.threadId]);
    } finally {
      db.sql.close();
    }
  });

  it("MF-1: 428 Gavel, busy thread archive/delete, and partial multi-thread project delete NEVER destroy clean worktrees", async () => {
    const f = await fixture({ authToken: "mf1-token" });
    const cwd = initRepo(f.root);
    const project = await f.client.createProject({ name: "mf1-proj", cwd });

    // (a) 428 unconfirmed update_thread(archived:true) capability invoke does NOT destroy active worktree
    const tGavel = await f.client.createThread({ projectId: project.projectId, entryId: "mock", useWorktree: true });
    const gavelWtPath = tGavel.worktree!.path;
    expect(fs.existsSync(gavelWtPath)).toBe(true);
    const capRes = await fetch(`${f.url}/api/capabilities/update_thread/invoke`, {
      method: "POST",
      headers: {
        authorization: "Bearer mf1-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({ input: { threadId: tGavel.threadId, archived: true } }),
    });
    expect(capRes.status).toBe(428);
    expect(fs.existsSync(gavelWtPath)).toBe(true);
    expect((await f.client.getThreadDetail(tGavel.threadId)).thread.worktree?.status).toBe("active");

    // [旧预期：运行中对话及含运行中子代理的父对话手动归档返回 409 → 新预期：手动归档主动取消运行中轮次并返回 200，同时原地保留 active worktree（不销毁目录）；永久删除运行中对话（deleteThread）仍返回 409 并保留 worktree → 依据：2026-12-31 13:43 老板拍板（v0.3.27 归档原地冻结保留 worktree，永久删除仍 409 护盘）+ Codex R1 B10 裁决]
    // (b) Busy thread delete still blocks with 409; manual archive actively cancels running turns (including busy child) and preserves active worktrees in place
    const tBusy = await f.client.createThread({ projectId: project.projectId, entryId: "mock", useWorktree: true });
    const busyWtPath = tBusy.worktree!.path;
    await f.message(tBusy.threadId, "segments");

    await expect(f.client.deleteThread(tBusy.threadId)).rejects.toMatchObject({ status: 409 });
    expect(fs.existsSync(busyWtPath)).toBe(true);
    expect((await f.client.getThreadDetail(tBusy.threadId)).thread.worktree?.status).toBe("active");

    const busyArchived = await f.client.updateThread(tBusy.threadId, { archived: true });
    expect(busyArchived.archived).toBe(true);
    expect(fs.existsSync(busyWtPath)).toBe(true);
    expect((await f.client.getThreadDetail(tBusy.threadId)).thread.worktree?.status).toBe("active");

    // Parent has clean active worktree while child is busy -> archiving parent cancels child, returns 200, and keeps both worktrees active in place!
    const tParent = await f.client.createThread({ projectId: project.projectId, entryId: "mock", useWorktree: true });
    const tChild = await f.client.createThread({
      projectId: project.projectId,
      entryId: "mock",
      useWorktree: true,
      parentThreadId: tParent.threadId,
    });
    await f.message(tChild.threadId, "segments");
    const parentArchived = await f.client.updateThread(tParent.threadId, { archived: true });
    expect(parentArchived.archived).toBe(true);
    expect(fs.existsSync(tParent.worktree!.path)).toBe(true);
    expect((await f.client.getThreadDetail(tParent.threadId)).thread.worktree?.status).toBe("active");
    expect((await f.client.getThreadDetail(tChild.threadId)).thread.archived).toBe(true);
    expect(fs.existsSync(tChild.worktree!.path)).toBe(true);
    expect((await f.client.getThreadDetail(tChild.threadId)).thread.worktree?.status).toBe("active");

    // Ensure cancelled turns settled to idle
    await f.done(tBusy.threadId);
    await f.done(tChild.threadId);

    // (c) Multi-thread project delete where thread 1 is clean and thread 2 is dirty throws 409 AND leaves thread 1 intact
    fs.writeFileSync(path.join(tChild.worktree!.path, "dirty.txt"), "uncommitted\n");
    await expect(f.client.deleteProject(project.projectId)).rejects.toMatchObject({ status: 409 });
    expect(fs.existsSync(tGavel.worktree!.path)).toBe(true);
    expect(fs.existsSync(tBusy.worktree!.path)).toBe(true);
    expect(fs.existsSync(tParent.worktree!.path)).toBe(true);
    expect((await f.client.getThreadDetail(tGavel.threadId)).thread.worktree?.status).toBe("active");
  });

  it("SF-2: worktreeStatus and discardWorktree tolerate missing .git on cwd and unpruned detached HEAD entries", async () => {
    const dir = tempDir("syn-sf2-");
    const cwd = initRepo(dir);

    // 1) Unpruned .git/worktrees/<id> with missing worktree dir, detached HEAD, and deleted branch
    const wtDetached = await createWorktree(dir, cwd, "p1", "t-sf2-unpruned");
    const wtGitMetaDir = path.join(cwd, ".git", "worktrees", "t-sf2-unpruned");
    const headCommit = git(cwd, "rev-parse", wtDetached.branch);
    fs.writeFileSync(path.join(wtGitMetaDir, "HEAD"), headCommit + "\n");
    fs.rmSync(wtDetached.path, { recursive: true, force: true });
    git(cwd, "branch", "-D", wtDetached.branch);
    // Intentionally leave .git/worktrees/t-sf2-unpruned unpruned with detached HEAD
    expect(fs.existsSync(wtGitMetaDir)).toBe(true);
    await expect(discardWorktree(cwd, wtDetached)).resolves.toBeUndefined();
    expect(fs.existsSync(wtGitMetaDir)).toBe(false);

    // 2) Main repo cwd exists as a plain directory (lost .git) and worktree dir is gone
    const wtLostGit = await createWorktree(dir, cwd, "p1", "t-sf2-lostgit");
    fs.rmSync(wtLostGit.path, { recursive: true, force: true });
    fs.rmSync(path.join(cwd, ".git"), { recursive: true, force: true });
    await expect(worktreeStatus(cwd, wtLostGit)).resolves.toMatchObject({
      exists: false,
      branchMissing: true,
      dirtyFiles: [],
      aheadCount: 0,
      hasUnmergedChanges: false,
    });
    await expect(discardWorktree(cwd, wtLostGit)).resolves.toBeUndefined();
  });

  it("MF-4: read-only observer serves inbox, alerts, deliveries, and session-history with 200 and zero disk writes", async () => {
    const dataDir = tempDir("syn-mf4-observer-");
    fs.writeFileSync(path.join(dataDir, "settings.json"), JSON.stringify({ readOnlyMode: true }));

    const listRelFiles = (rootDir: string): string[] => {
      const out: string[] = [];
      const walk = (cur: string) => {
        for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
          const full = path.join(cur, entry.name);
          const rel = path.relative(rootDir, full);
          out.push(rel);
          if (entry.isDirectory()) walk(full);
        }
      };
      walk(rootDir);
      return out.sort();
    };

    const beforeFiles = listRelFiles(dataDir);
    const observer = await startKernel({
      port: 0,
      dataDir,
      host: "127.0.0.1",
      authToken: "observer-tok",
      disableAutoMagpie: true,
      entries: [],
    });
    try {
      const headers = { authorization: "Bearer observer-tok" };

      const capsRes = await fetch(`${observer.baseUrl}/api/capabilities`, { headers });
      expect(capsRes.status).toBe(200);
      const caps = (await capsRes.json()) as Array<{ id: string }>;
      expect(caps.some((c) => c.id === "list_alerts" || c.id === "get_inbox")).toBe(false);

      const inboxRes = await fetch(`${observer.baseUrl}/api/inbox`, { headers });
      expect(inboxRes.status).toBe(200);

      const alertsRes = await fetch(`${observer.baseUrl}/api/alerts`, { headers });
      expect(alertsRes.status).toBe(200);

      const delivRes = await fetch(`${observer.baseUrl}/api/notifications/deliveries`, { headers });
      expect(delivRes.status).toBe(200);
      expect(await delivRes.json()).toMatchObject({ entries: [], latestCursor: 0 });

      const histRes = await fetch(`${observer.baseUrl}/api/session-history`, { headers });
      expect(histRes.status).toBe(200);
      expect(await histRes.json()).toMatchObject({ items: [] });

      // Zero new files, directories, sqlite files, or .lock files created in dataDir
      expect(listRelFiles(dataDir)).toEqual(beforeFiles);
    } finally {
      await observer.dispose();
    }

    // Verify SessionHistoryStore read-only with existing index.sqlite creates zero -wal/-shm files
    const existingDataDir = tempDir("syn-mf4-existing-hist-");
    const threadsDir = path.join(existingDataDir, "threads");
    fs.mkdirSync(threadsDir, { recursive: true });
    fs.writeFileSync(path.join(threadsDir, "s1.jsonl"), JSON.stringify({ type: "user", text: "observer hello" }) + "\n");
    const writableStore = new SessionHistoryStore(existingDataDir, [{ source: "syn", path: threadsDir }]);
    await writableStore.scan();
    for (const suffix of ["-wal", "-shm"]) fs.rmSync(writableStore.indexPath + suffix, { force: true });

    fs.writeFileSync(path.join(existingDataDir, "settings.json"), JSON.stringify({ readOnlyMode: true }));
    const roStore = new SessionHistoryStore(existingDataDir, [{ source: "syn", path: threadsDir }]);
    expect(roStore.search("observer").items).toHaveLength(1);
    expect(fs.existsSync(writableStore.indexPath + "-wal")).toBe(false);
    expect(fs.existsSync(writableStore.indexPath + "-shm")).toBe(false);
  });
});
