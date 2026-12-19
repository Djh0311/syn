// @vitest-environment happy-dom
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BOT_DONE_MAX_BYTES,
  BOT_DONE_MAX_ENTRIES,
  BOT_MEMORY_MAX_BYTES,
} from "../src/shared/contracts/botMemory";
import type { ProjectRecord, ThreadRecord, TouchedFile, TranscriptItem } from "../src/shared/protocol";
import { runIncrementalBackup } from "../src/kernel/backup";
import { BotMemoryStore } from "../src/kernel/bots/botMemoryStore";
import { CapabilityRegistry } from "../src/kernel/capabilityRegistry";
import { EventBus } from "../src/kernel/eventBus";
import { IndexDb } from "../src/kernel/db";
import { createKnowledgeDomain } from "../src/kernel/domains/knowledgeDomain";
import { createSystemDomain } from "../src/kernel/domains/systemDomain";
import { DailySummaryService, DistillationPipeline, LedgerStore, MarkdownStore, type DistillModelRunner } from "../src/kernel/memory";
import { localDay } from "../src/kernel/memory/ledger";
import { ModuleHost } from "../src/kernel/moduleHost";
import { readBotDoneLog, readBotMemory, updateBotMemory } from "../src/renderer/store/botMemoryClient";
import * as wb from "../src/renderer/store/workbenchStore";
import { BotMemoryDrawer } from "../src/renderer/widgets/AppShell/BotMemoryDrawer";
import { ensureTestStorage } from "./testStorage";

function makeTempDir(prefix = "v034-w2-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const dirsToCleanup: string[] = [];
function trackDir(dir: string): string {
  dirsToCleanup.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  while (dirsToCleanup.length) {
    const dir = dirsToCleanup.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("BotMemoryStore", () => {
  it("enforces path traversal & symlink guards and atomic 0o600 read/write with 8KB limit", () => {
    const dataDir = trackDir(makeTempDir());
    const store = new BotMemoryStore(dataDir);

    // Invalid botIds rejected
    for (const bad of ["", ".", "..", "../escape", "a/b", "a\\b", "bad id", "bot$1", "x".repeat(129)]) {
      expect(() => store.readMemory(bad)).toThrow();
      expect(() => store.writeMemory(bad, "hi")).toThrow();
      expect(() => store.readDoneLog(bad)).toThrow();
    }

    // Missing memory.md returns empty doc with updatedAt: null
    const empty = store.readMemory("helper-1");
    expect(empty).toEqual({
      botId: "helper-1",
      content: "",
      bytes: 0,
      maxBytes: BOT_MEMORY_MAX_BYTES,
      updatedAt: null,
    });

    // Exact 8192 bytes UTF-8 succeeds (including CJK multi-byte characters)
    const exactBytes = "中".repeat(2730) + "ab"; // 2730 * 3 + 2 = 8192 bytes
    expect(Buffer.byteLength(exactBytes, "utf8")).toBe(BOT_MEMORY_MAX_BYTES);
    const saved = store.writeMemory("helper-1", exactBytes);
    expect(saved.bytes).toBe(BOT_MEMORY_MAX_BYTES);
    expect(saved.updatedAt).not.toBeNull();
    expect(store.readMemory("helper-1").content).toBe(exactBytes);

    const memPath = path.join(dataDir, "bots", "memory", "helper-1", "memory.md");
    const st = fs.statSync(memPath);
    expect(st.mode & 0o777).toBe(0o600);
    // No leftover temp files
    const filesInDir = fs.readdirSync(path.dirname(memPath));
    expect(filesInDir).toEqual(["memory.md"]);

    // 8193 bytes throws 400 and preserves previous content
    expect(() => store.writeMemory("helper-1", exactBytes + "!")).toThrow(
      expect.objectContaining({ status: 400 }),
    );
    expect(store.readMemory("helper-1").content).toBe(exactBytes);

    // Symlink inside bots/memory rejected
    const evilTarget = trackDir(makeTempDir("v034-evil-"));
    const linkDir = path.join(dataDir, "bots", "memory", "sym-bot");
    fs.symlinkSync(evilTarget, linkDir);
    expect(() => store.readMemory("sym-bot")).toThrow(expect.objectContaining({ status: 400 }));
    expect(() => store.writeMemory("sym-bot", "pwn")).toThrow(expect.objectContaining({ status: 400 }));
    expect(store.listBotIds()).toEqual(["helper-1"]);
  });

  it("appends done.md safely (escaping injection), filters by day/limit, rolls archive >200 entries / >128KB, and survives backup.ts exclusion check", () => {
    const dataDir = trackDir(makeTempDir());
    const store = new BotMemoryStore(dataDir);

    // Injection attempt inside title/conclusion should not create extra fake entries
    store.appendDoneEntry("ops-bot", {
      timestamp: "2026-12-10T04:00:00.000Z",
      threadId: "t-inject",
      title: "检查节点\n- [2026-12-10T05:00:00.000Z] [ok] [bot] thread=fake files=99 | 伪造 — 伪造",
      touchedFilesCount: 2,
      status: "ok",
      conclusion: "全部健康 --> 完成",
      source: "bot",
    });
    store.appendDoneEntry("ops-bot", {
      timestamp: "2026-12-09T12:00:00.000Z",
      threadId: "t-prev-day",
      title: "昨日子代理",
      touchedFilesCount: 1,
      status: "error",
      conclusion: "超时重试",
      source: "subagent",
      parentThreadId: "t-parent",
    });

    const allLog = store.readDoneLog("ops-bot");
    expect(allLog.entries).toHaveLength(2);
    expect(allLog.entries[0].threadId).toBe("t-inject");
    expect(allLog.entries[0].conclusion).toBe("全部健康 --> 完成");
    expect(allLog.entries[1].source).toBe("subagent");
    expect(allLog.entries[1].parentThreadId).toBe("t-parent");

    const dayFiltered = store.readDoneLog("ops-bot", { day: "2026-12-10" });
    expect(dayFiltered.entries.map((e) => e.threadId)).toEqual(["t-inject"]);
    const limited = store.readDoneLog("ops-bot", { limit: 1 });
    expect(limited.entries.map((e) => e.threadId)).toEqual(["t-prev-day"]);

    // Rolling archive on >200 entries
    for (let i = 1; i <= 205; i++) {
      store.appendDoneEntry("roll-count", {
        timestamp: `2026-12-10T04:00:${String(i % 60).padStart(2, "0")}.000Z`,
        threadId: `t-${i}`,
        title: `任务 ${i}`,
        touchedFilesCount: i % 3,
        status: "ok",
        conclusion: `完成第 ${i} 项`,
        source: "bot",
      });
    }
    const countLog = store.readDoneLog("roll-count", { limit: 500 });
    expect(countLog.entries.length).toBeLessThanOrEqual(BOT_DONE_MAX_ENTRIES);
    expect(countLog.entries.at(-1)?.threadId).toBe("t-205");
    const rollCountDir = path.join(dataDir, "bots", "memory", "roll-count");
    const countArchives = fs.readdirSync(rollCountDir).filter((n) => n.startsWith("done-archive-"));
    expect(countArchives.length).toBeGreaterThanOrEqual(1);
    expect(countArchives.length).toBeLessThanOrEqual(10);

    // Rolling archive on >128KB bytes
    const bigConclusion = "A".repeat(2200);
    for (let i = 1; i <= 75; i++) {
      store.appendDoneEntry("roll-bytes", {
        timestamp: "2026-12-10T06:00:00.000Z",
        threadId: `tb-${i}`,
        title: `大日志 ${i}`,
        touchedFilesCount: 0,
        status: "ok",
        conclusion: bigConclusion,
        source: "bot",
      });
    }
    const bytesLog = store.readDoneLog("roll-bytes", { limit: 500 });
    expect(bytesLog.bytes).toBeLessThanOrEqual(BOT_DONE_MAX_BYTES);
    expect(bytesLog.entries.at(-1)?.threadId).toBe("tb-75");

    // Verify backup.ts includes memory.md, done.md, and done-archive-*.md (never hits backup.ts:24 excluded regex)
    store.writeMemory("ops-bot", "# 关注主线\n- 每周检查 example.test 节点");
    const destDir = path.join(dataDir, "backup", "latest");
    runIncrementalBackup({ dataDir, destDir });
    const manifest = JSON.parse(fs.readFileSync(path.join(destDir, "manifest.json"), "utf8")) as {
      files: Record<string, unknown>;
    };
    const backedKeys = Object.keys(manifest.files);
    expect(backedKeys).toContain("bots/memory/ops-bot/memory.md");
    expect(backedKeys).toContain("bots/memory/ops-bot/done.md");
    expect(backedKeys.some((k) => k.startsWith("bots/memory/roll-count/done-archive-"))).toBe(true);

    // readDoneLog with { day } spans done-archive-*.md + active done.md with 0 loss & timestamp ordering
    const rollCountAllDay = store.readDoneLog("roll-count", { day: "2026-12-10" });
    expect(rollCountAllDay.entries.length).toBe(205);
    expect(rollCountAllDay.entries.map((e) => e.threadId)).toEqual(
      expect.arrayContaining(["t-1", "t-50", "t-205"]),
    );
  });

  it("rejects backup-excluded botIds (400) and truncates oversized external memory.md safely on UTF-8 byte boundary", () => {
    const dataDir = trackDir(makeTempDir());
    const store = new BotMemoryStore(dataDir);

    // [P1-8] Reject backup.ts:24 excluded words and Windows reserved names
    for (const badBotId of [
      "my-token-bot",
      "oauth-helper",
      "secret_keeper",
      "credential-1",
      "logs",
      "backup",
      "con",
      "NUL",
      "com1",
    ]) {
      expect(() => store.readMemory(badBotId)).toThrow(expect.objectContaining({ status: 400 }));
      expect(() => store.writeMemory(badBotId, "hello")).toThrow(expect.objectContaining({ status: 400 }));
      expect(() => store.readDoneLog(badBotId)).toThrow(expect.objectContaining({ status: 400 }));
      expect(() =>
        store.appendDoneEntry(badBotId, {
          timestamp: "2026-12-10T04:00:00.000Z",
          threadId: "t-1",
          title: "x",
          touchedFilesCount: 0,
          status: "ok",
          conclusion: "ok",
          source: "bot",
        }),
      ).toThrow(expect.objectContaining({ status: 400 }));
    }

    // [P1-8] External 16KB UTF-8 memory.md (with 3-byte CJK & 4-byte emoji crossing 8192 boundary) safely truncated <= 8192
    store.writeMemory("safe-bot", "init");
    const memPath = path.join(dataDir, "bots", "memory", "safe-bot", "memory.md");
    const over16k = "a" + "中".repeat(2730) + "🚀" + "汉".repeat(3000); // > 16KB
    expect(Buffer.byteLength(over16k, "utf8")).toBeGreaterThan(16 * 1024);
    fs.writeFileSync(memPath, over16k, { encoding: "utf8" });

    const doc = store.readMemory("safe-bot");
    expect(doc.bytes).toBeLessThanOrEqual(BOT_MEMORY_MAX_BYTES);
    expect(Buffer.byteLength(doc.content, "utf8")).toBe(doc.bytes);
    expect(doc.content.length).toBeGreaterThan(2000);
    // Must not produce U+FFFD replacement char or dangling UTF-16 surrogates
    expect(doc.content).not.toContain("\uFFFD");
    expect(Buffer.from(doc.content, "utf8").toString("utf8")).toBe(doc.content);
  });
});

describe("systemDomain capability registration", () => {
  it("registers read_bot_memory, update_bot_memory, and read_bot_done_log and invokes them via CapabilityRegistry", async () => {
    const dir = trackDir(makeTempDir());
    const db = new IndexDb(dir);
    const bus = new EventBus(() => {});
    const capabilities = new CapabilityRegistry({ dataDir: dir });
    const host = new ModuleHost({});
    const machine = { machineId: "m-test", displayName: "Test Node", hostname: "node.example.test", osKind: "linux" as const };

    const sys = createSystemDomain({
      db,
      dir,
      machine,
      bus,
      host,
      capabilities,
      getBaseUrl: () => "http://100.64.0.1:4177",
      getEngine: () => ({ meta: {} }) as never,
      getBots: () => ({}) as never,
      getMcp: () => ({}) as never,
    });

    const ids = sys.definitions.map((d) => d.id);
    expect(ids).toEqual(expect.arrayContaining(["read_bot_memory", "update_bot_memory", "read_bot_done_log"]));

    for (const def of sys.definitions) {
      if (["read_bot_memory", "update_bot_memory", "read_bot_done_log"].includes(def.id)) {
        capabilities.register(def);
      }
    }

    const readDef = sys.definitions.find((d) => d.id === "read_bot_memory")!;
    const updateDef = sys.definitions.find((d) => d.id === "update_bot_memory")!;
    const doneDef = sys.definitions.find((d) => d.id === "read_bot_done_log")!;
    expect(readDef.mutating).toBe(false);
    expect(updateDef.mutating).toBe(true);
    expect(doneDef.mutating).toBe(false);

    const ctx = { caller: "desktop" as const };
    const updated = await capabilities.invoke("update_bot_memory", { botId: "bot-a", content: "记录：只读巡检" }, ctx);
    expect(updated.result).toMatchObject({ botId: "bot-a", content: "记录：只读巡检" });

    const fetched = await capabilities.invoke("read_bot_memory", { botId: "bot-a" }, ctx);
    expect(fetched.result).toMatchObject({ botId: "bot-a", content: "记录：只读巡检" });

    const doneRes = await capabilities.invoke("read_bot_done_log", { botId: "bot-a" }, ctx);
    expect(doneRes.result).toMatchObject({ botId: "bot-a", entries: [] });

    await expect(
      capabilities.invoke("update_bot_memory", { botId: "bot-a", content: "x".repeat(9000) }, ctx),
    ).rejects.toThrow(/8KB/);
    db.sql.close();
  });
});

describe("DailySummaryService + knowledgeDomain integration", () => {
  const project: ProjectRecord = {
    projectId: "proj-1",
    name: "Syn 演进",
    cwd: "/tmp/proj-1",
    machineId: "m-test",
    isSystem: false,
    createdAt: "2026-12-10T00:00:00.000Z",
  } as ProjectRecord;

  const dayDate = new Date("2026-12-10T08:00:00.000Z");
  const dayStr = localDay(dayDate);

  function mkThread(threadId: string, title: string, archived = false): ThreadRecord {
    return {
      threadId,
      projectId: project.projectId,
      title,
      entryId: "codex",
      modelId: "gpt-5",
      status: "idle",
      archived,
      createdAt: "2026-12-10T03:00:00.000Z",
      lastActivityAt: "2026-12-10T04:00:00.000Z",
    } as ThreadRecord;
  }

  function mkMsg(
    itemId: string,
    type: "user" | "assistant",
    threadId: string,
    text: string,
  ): TranscriptItem {
    return type === "user"
      ? {
          type: "user",
          itemId,
          threadId,
          createdAt: "2026-12-10T03:30:00.000Z",
          attachments: [],
          text,
          creationSource: "user",
        }
      : {
          type: "assistant",
          itemId,
          threadId,
          createdAt: "2026-12-10T04:00:00.000Z",
          text,
          status: "completed",
        };
  }

  it("reuses done.md with 0 LLM calls, merges short threads deterministically, dispatches read-only detective for oversized threads, and caps daily detective calls", async () => {
    const dir = trackDir(makeTempDir());
    const kbDir = path.join(dir, "vault", "01-精华层");
    const store = new MarkdownStore(dir, kbDir);
    const ledger = new LedgerStore(store, dir);
    const botMemoryStore = new BotMemoryStore(dir);

    botMemoryStore.writeMemory("helper-alpha", "长期主线：监控 example.test 与 100.64.0.2 健康状态");
    botMemoryStore.appendDoneEntry("helper-alpha", {
      timestamp: "2026-12-10T04:00:00.000Z",
      threadId: "t-done",
      title: "巡检 example.test 节点",
      touchedFilesCount: 3,
      status: "ok",
      conclusion: "全部服务正常，已归档指标",
      source: "bot",
    });

    const runPrompt = vi.fn<DistillModelRunner["runPrompt"]>(async ({ prompt }) => ({
      ok: true,
      entryId: "codex",
      text: prompt.includes("超长对话A") ? "侦探提炼：完成 A 方案重构" : "侦探提炼：完成 B 方案排查",
    }));

    const pipeline = new DistillationPipeline(store, ledger, { runPrompt });
    const service = new DailySummaryService(pipeline, {
      botMemoryStore,
      maxDetectiveCallsPerDay: 2,
      detectiveCharThreshold: 12_000,
      detectiveTurnThreshold: 16,
    });

    const threads = [
      mkThread("t-done", "巡检任务", true),
      mkThread("t-short", "短对话修正", false),
      mkThread("t-big-1", "超长对话A", false),
      mkThread("t-big-2", "超长对话B", false),
      mkThread("t-big-3", "超长对话C（超上限降级）", false),
    ];

    const readTranscript = vi.fn((threadId: string): TranscriptItem[] => {
      if (threadId === "t-short") {
        return [
          mkMsg("u1", "user", threadId, "请把按钮间距调宽一点"),
          mkMsg("a1", "assistant", threadId, "已调整间距并通过校验。"),
        ];
      }
      if (threadId === "t-big-1") {
        return [
          mkMsg("u2", "user", threadId, "超长对话A：" + "需求细节".repeat(3200)),
          mkMsg("a2", "assistant", threadId, "已完成重构。"),
        ];
      }
      if (threadId === "t-big-2") {
        // 16 turns triggers turn threshold even if chars < 12000
        return Array.from({ length: 16 }, (_, idx) =>
          mkMsg(`m-${idx}`, "user", threadId, `第 ${idx + 1} 轮追问`),
        );
      }
      return [
        mkMsg("u4", "user", threadId, "超长对话C：" + "日志".repeat(6500)),
        mkMsg("a4", "assistant", threadId, "已定位瓶颈并输出建议。"),
      ];
    });

    const touched: Record<string, TouchedFile[]> = {
      "t-short": [{ threadId: "t-short", relPath: "src/a.ts", action: "edit", updatedAt: "2026-12-10T04:00:00.000Z" }],
    };

    const state = await service.runDailySummary({
      threads,
      projects: [project],
      readTranscript,
      readTouchedFiles: (id) => touched[id] ?? [],
      nowDate: dayDate,
      day: dayStr,
    });

    expect(state.coverageStatus).toBe("full");
    // t-done did NOT read transcript
    expect(readTranscript).not.toHaveBeenCalledWith("t-done");
    // Only t-big-1 and t-big-2 called detective (cap = 2); t-short & t-big-3 did not call LLM
    expect(runPrompt).toHaveBeenCalledTimes(2);

    const doc = store.readDoc(state.relPath).content;
    expect(doc).not.toContain("已停用后台机械切片盲抽");
    expect(doc).toContain("done.md 复用 1 条 / 0 Token 确定性归并 1 条 / 只读侦探调用 2 次（上限或异常降级 1 条）");
    expect(doc).toContain("全部服务正常，已归档指标");
    expect(doc).toContain("改动 3 个文件");
    expect(doc).toContain("已调整间距并通过校验");
    expect(doc).toContain("改动 1 个文件");
    expect(doc).toContain("侦探提炼：完成 A 方案重构");
    expect(doc).toContain("侦探提炼：完成 B 方案排查");
    expect(doc).toContain("[已达今日侦探上限，已降级确定性摘要]");
    expect(doc).toContain("## 助手薄记忆要点");
    expect(doc).toContain("helper-alpha");
  });

  it("wires BotMemoryStore in knowledgeDomain.initializeMemory() -> refreshOverview()", async () => {
    const dir = trackDir(makeTempDir());
    const kbDir = path.join(dir, "vault", "01-精华层");
    const db = new IndexDb(dir);
    const createdProj = db.createProject("m-test", "Syn 演进", "/tmp/proj-1");
    const yesterdayIso = new Date(Date.now() - 86_400_000).toISOString();
    const yesterdayStr = localDay(new Date(Date.now() - 86_400_000));
    const createdThread = db.createThread(createdProj.projectId, "codex", "KD 完工单复用", "gpt-5");
    db.update(createdThread.threadId, { lastActivityAt: yesterdayIso });

    const bStore = new BotMemoryStore(dir);
    bStore.appendDoneEntry("kd-bot", {
      timestamp: yesterdayIso,
      threadId: createdThread.threadId,
      title: "KD 完工单复用",
      touchedFilesCount: 1,
      status: "ok",
      conclusion: "通过 knowledgeDomain 复用 done.md",
      source: "bot",
    });

    const distillSpy = vi.fn(async () => ({ ok: true, entryId: "codex", text: "unused" }));
    const kd = createKnowledgeDomain({
      db,
      dir,
      kbDir,
      machine: { machineId: "m-test", displayName: "Test", hostname: "node.example.test", osKind: "linux" },
      bus: new EventBus(() => {}),
      host: new ModuleHost({}),
      audit: { record: () => {} } as never,
      commands: { registerModule: () => {} } as never,
      distillModelRunner: {
        resolveEntry: () => ({ entryId: "codex", automationAllowed: true }),
        runPrompt: distillSpy,
      },
      shutdownSignal: new AbortController().signal,
      notify: () => {},
      healthy: () => true,
      getJobs: () => ({ list: () => [], throttler: { checkAndRecord: () => ({ allowed: true }) } }) as never,
      getToolbox: () => ({}) as never,
      getEngine: () => ({ meta: { read: () => ({ threads: {} }) } }) as never,
      selectBackground: () => ({ entry: { id: "codex" } as never, modelId: "gpt-5" }),
      account: () => undefined,
      eligible: () => true,
      transcript: () => {
        throw new Error("transcript should not be read when covered by done.md");
      },
      isClosing: () => false,
    });

    kd.initializeMemory();
    await kd.refreshOverview();
    expect(distillSpy).not.toHaveBeenCalled();

    const dailyRel = kd.memory.getDailyState()?.relPath;
    expect(dailyRel).toContain(yesterdayStr);
    const dailyText = kd.memory.readDoc(dailyRel!).content;
    expect(dailyText).toContain("通过 knowledgeDomain 复用 done.md");
    db.sql.close();
    kd.dispose();
  });

  it("[P1-1] persists daily detective quota per local day across runs/instances, reuses same-material cache, and enforces strict <= 1 cap", async () => {
    const dir = trackDir(makeTempDir());
    const kbDir = path.join(dir, "vault", "01-精华层");
    const store = new MarkdownStore(dir, kbDir);
    const ledger = new LedgerStore(store, dir);

    const runPrompt = vi.fn<DistillModelRunner["runPrompt"]>(async ({ prompt }) => ({
      ok: true,
      entryId: "codex",
      text: prompt.includes("超量材料甲") ? "侦探缓存结论：甲已收敛" : "侦探结论：乙",
    }));

    const pipeline = new DistillationPipeline(store, ledger, { runPrompt });
    const bigThreadA = mkThread("t-quota-a", "超量材料甲", false);
    const bigThreadB = mkThread("t-quota-b", "超量材料乙", false);

    const readTranscript = (id: string): TranscriptItem[] =>
      id === "t-quota-a"
        ? [mkMsg("ua", "user", id, "超量材料甲：" + "细节".repeat(6500)), mkMsg("aa", "assistant", id, "甲完成")]
        : [mkMsg("ub", "user", id, "超量材料乙：" + "日志".repeat(6500)), mkMsg("ab", "assistant", id, "乙完成")];

    // Run 1 (instance 1): calls detective once for t-quota-a
    const svc1 = new DailySummaryService(pipeline, { dataDir: dir, maxDetectiveCallsPerDay: 1 });
    await svc1.runDailySummary({
      threads: [bigThreadA],
      projects: [project],
      readTranscript,
      readTouchedFiles: () => [],
      nowDate: dayDate,
      day: dayStr,
    });
    expect(runPrompt).toHaveBeenCalledTimes(1);

    // Quota file exists in <dataDir>/modules/memory/daily-detective-state.json with 0o600 and survives backup.ts
    const stateFile = path.join(dir, "modules", "memory", "daily-detective-state.json");
    expect(fs.existsSync(stateFile)).toBe(true);
    expect(fs.statSync(stateFile).mode & 0o777).toBe(0o600);
    const destDir = path.join(dir, "backup", "latest");
    runIncrementalBackup({ dataDir: dir, destDir });
    const manifest = JSON.parse(fs.readFileSync(path.join(destDir, "manifest.json"), "utf8")) as {
      files: Record<string, unknown>;
    };
    expect(Object.keys(manifest.files)).toContain("modules/memory/daily-detective-state.json");

    // Run 2 (new instance 2 simulating restart) with SAME material -> 0 new LLM calls, reuses cached conclusion
    const svc2 = new DailySummaryService(pipeline, { dataDir: dir, maxDetectiveCallsPerDay: 1 });
    const stateSame = await svc2.runDailySummary({
      threads: [bigThreadA],
      projects: [project],
      readTranscript,
      readTouchedFiles: () => [],
      nowDate: dayDate,
      day: dayStr,
    });
    expect(runPrompt).toHaveBeenCalledTimes(1);
    const sameDoc = store.readDoc(stateSame.relPath).content;
    expect(sameDoc).toContain("侦探缓存结论：甲已收敛");
    expect(sameDoc).toContain("只读侦探调用 0 次");

    // Run 3 (new instance 3) with DIFFERENT oversized material on same day -> 0 new LLM calls, degrades immediately
    const svc3 = new DailySummaryService(pipeline, { dataDir: dir, maxDetectiveCallsPerDay: 1 });
    const stateDiff = await svc3.runDailySummary({
      threads: [bigThreadB],
      projects: [project],
      readTranscript,
      readTouchedFiles: () => [],
      nowDate: dayDate,
      day: dayStr,
    });
    expect(runPrompt).toHaveBeenCalledTimes(1);
    const diffDoc = store.readDoc(stateDiff.relPath).content;
    expect(diffDoc).toContain("[已达今日侦探上限，已降级确定性摘要]");

    // R2 P1-1: Different reportDay on the SAME quotaDay (nowDate) MUST share today's daily quota (still 1 total call)
    const earlierThread = {
      ...mkThread("t-earlier-day", "前一日超量材料", false),
      lastActivityAt: "2026-12-09T04:00:00.000Z",
    };
    const earlierRes = await svc3.runDailySummary({
      threads: [earlierThread],
      projects: [project],
      readTranscript: () => [mkMsg("ue", "user", earlierThread.threadId, "前日：" + "详".repeat(13000))],
      readTouchedFiles: () => [],
      nowDate: dayDate,
      day: "2026-12-09",
    });
    expect(runPrompt).toHaveBeenCalledTimes(1);
    expect(store.readDoc(earlierRes.relPath).content).toContain("[已达今日侦探上限，已降级确定性摘要]");

    // R2 P1-1: Concurrent runs on a fresh day with maxDetectiveCallsPerDay=1 MUST serialize & call model at most once
    const concDay = "2026-12-12";
    const concNow = new Date("2026-12-12T08:00:00.000Z");
    const concThread1 = { ...mkThread("t-conc-1", "并发超量1", false), lastActivityAt: "2026-12-12T03:00:00.000Z" };
    const concThread2 = { ...mkThread("t-conc-2", "并发超量2", false), lastActivityAt: "2026-12-12T03:30:00.000Z" };
    const beforeConcCalls = runPrompt.mock.calls.length;
    await Promise.all([
      svc1.runDailySummary({
        threads: [concThread1],
        projects: [project],
        readTranscript: () => [mkMsg("uc1", "user", concThread1.threadId, "并1：" + "甲".repeat(13000))],
        readTouchedFiles: () => [],
        nowDate: concNow,
        day: concDay,
      }),
      svc2.runDailySummary({
        threads: [concThread2],
        projects: [project],
        readTranscript: () => [mkMsg("uc2", "user", concThread2.threadId, "并2：" + "乙".repeat(13000))],
        readTouchedFiles: () => [],
        nowDate: concNow,
        day: concDay,
      }),
    ]);
    expect(runPrompt.mock.calls.length - beforeConcCalls).toBe(1);

    // R2 P1-1: Corrupted quota ledger MUST fail closed (0 detective calls, deterministic fallback, do NOT reset file)
    const rawCorrupt = "{corrupted-json";
    fs.writeFileSync(stateFile, rawCorrupt, "utf8");
    const beforeCorruptCalls = runPrompt.mock.calls.length;
    const corruptThread = { ...mkThread("t-corrupt", "损坏账本超量", false), lastActivityAt: "2026-12-13T03:00:00.000Z" };
    const corruptRes = await svc3.runDailySummary({
      threads: [corruptThread],
      projects: [project],
      readTranscript: () => [mkMsg("uk", "user", corruptThread.threadId, "损：" + "丙".repeat(13000))],
      readTouchedFiles: () => [],
      nowDate: new Date("2026-12-13T08:00:00.000Z"),
      day: "2026-12-13",
    });
    expect(runPrompt.mock.calls.length).toBe(beforeCorruptCalls);
    expect(store.readDoc(corruptRes.relPath).content).toContain("[侦探配额账本不可读，已降级确定性摘要]");
    expect(fs.readFileSync(stateFile, "utf8")).toBe(rawCorrupt);

    // Restore valid state for 14-day retention pruning check
    fs.writeFileSync(stateFile, JSON.stringify({ [dayStr]: { usedCalls: 1, cache: {} } }), "utf8");

    // Verify 14-day retention pruning when state accumulates > 14 days
    const seeded = JSON.parse(fs.readFileSync(stateFile, "utf8")) as Record<string, unknown>;
    for (let d = 1; d <= 16; d++) {
      seeded[`2026-11-${String(d).padStart(2, "0")}`] = { usedCalls: 1, cache: {} };
    }
    fs.writeFileSync(stateFile, JSON.stringify(seeded));
    const nextDay = "2026-12-11";
    const nextThread = { ...mkThread("t-next-day", "次日超量", false), lastActivityAt: "2026-12-11T04:00:00.000Z" };
    await svc3.runDailySummary({
      threads: [nextThread],
      projects: [project],
      readTranscript: () => [mkMsg("un", "user", nextThread.threadId, "次日：" + "详".repeat(13000))],
      readTouchedFiles: () => [],
      nowDate: new Date("2026-12-11T08:00:00.000Z"),
      day: nextDay,
    });
    const prunedKeys = Object.keys(JSON.parse(fs.readFileSync(stateFile, "utf8")) as Record<string, unknown>);
    expect(prunedKeys.length).toBeLessThanOrEqual(14);
    expect(prunedKeys).toContain(nextDay);
    expect(prunedKeys).not.toContain("2026-11-01");

    // Also verify in-memory per-day Map fallback when dataDir is NOT passed
    const memRunner = vi.fn<DistillModelRunner["runPrompt"]>(async () => ({
      ok: true,
      entryId: "codex",
      text: "内存态侦探结论",
    }));
    const memSvc = new DailySummaryService(new DistillationPipeline(store, ledger, { runPrompt: memRunner }), {
      maxDetectiveCallsPerDay: 1,
    });
    await memSvc.runDailySummary({
      threads: [bigThreadA],
      projects: [project],
      readTranscript,
      readTouchedFiles: () => [],
      nowDate: dayDate,
      day: dayStr,
    });
    await memSvc.runDailySummary({
      threads: [bigThreadA, bigThreadB],
      projects: [project],
      readTranscript,
      readTouchedFiles: () => [],
      nowDate: dayDate,
      day: dayStr,
    });
    expect(memRunner).toHaveBeenCalledTimes(1);
  });

  it("[P1-2] captures all subagent done entries and multiple same-thread completions across rolled archives without losing any", async () => {
    const dir = trackDir(makeTempDir());
    const kbDir = path.join(dir, "vault", "01-精华层");
    const store = new MarkdownStore(dir, kbDir);
    const ledger = new LedgerStore(store, dir);
    const botMemoryStore = new BotMemoryStore(dir);

    // Seed > 200 entries on the same day so earlier entries (including a subagent entry and first completion on t-multi) roll into done-archive-*.md
    botMemoryStore.appendDoneEntry("swarm-bot", {
      timestamp: "2026-12-10T01:00:00.000Z",
      threadId: "t-sub-archived",
      title: "归档子代理巡检",
      touchedFilesCount: 2,
      status: "ok",
      conclusion: "已归档子代理结论：节点 A 证书有效",
      source: "subagent",
      parentThreadId: "t-multi",
    });
    botMemoryStore.appendDoneEntry("swarm-bot", {
      timestamp: "2026-12-10T02:00:00.000Z",
      threadId: "t-multi",
      title: "同线程首轮完工",
      touchedFilesCount: 1,
      status: "ok",
      conclusion: "同线程第一次完工：拉取最新镜像",
      source: "bot",
    });
    for (let i = 1; i <= 202; i++) {
      botMemoryStore.appendDoneEntry("swarm-bot", {
        timestamp: `2026-12-10T03:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`,
        threadId: `t-filler-${i}`,
        title: `批量巡检 ${i}`,
        touchedFilesCount: 0,
        status: "ok",
        conclusion: `填充记录 ${i}`,
        source: "bot",
      });
    }
    // Second completion on the SAME thread t-multi + active subagent completion in done.md
    botMemoryStore.appendDoneEntry("swarm-bot", {
      timestamp: "2026-12-10T06:00:00.000Z",
      threadId: "t-multi",
      title: "同线程二轮完工",
      touchedFilesCount: 4,
      status: "ok",
      conclusion: "同线程第二次完工：完成灰度切换",
      source: "bot",
    });
    botMemoryStore.appendDoneEntry("swarm-bot", {
      timestamp: "2026-12-10T07:00:00.000Z",
      threadId: "t-sub-active",
      title: "活跃子代理回归",
      touchedFilesCount: 3,
      status: "error",
      conclusion: "活跃子代理结论：发现 1 个超时告警",
      source: "subagent",
      parentThreadId: "t-multi",
    });

    const runPrompt = vi.fn<DistillModelRunner["runPrompt"]>(async () => ({
      ok: true,
      entryId: "codex",
      text: "unused",
    }));
    const readTranscript = vi.fn((): TranscriptItem[] => []);
    const service = new DailySummaryService(new DistillationPipeline(store, ledger, { runPrompt }), {
      dataDir: dir,
      botMemoryStore,
    });

    // Even when isSubagent filters subagent threads from `threads`, daily summary MUST still include all done.md + archive entries
    const state = await service.runDailySummary({
      threads: [mkThread("t-multi", "主线程对话", false)],
      projects: [project],
      isSubagent: (id) => id.startsWith("t-sub-"),
      readTranscript,
      readTouchedFiles: () => [],
      nowDate: dayDate,
      day: dayStr,
    });

    expect(state.coverageStatus).toBe("full");
    expect(runPrompt).not.toHaveBeenCalled();
    expect(readTranscript).not.toHaveBeenCalledWith("t-multi");

    const doc = store.readDoc(state.relPath).content;
    expect(doc).toContain("[子代理完工]");
    expect(doc).toContain("[助手完工]");
    expect(doc).toContain("已归档子代理结论：节点 A 证书有效");
    expect(doc).toContain("活跃子代理结论：发现 1 个超时告警");
    expect(doc).toContain("同线程第一次完工：拉取最新镜像");
    expect(doc).toContain("同线程第二次完工：完成灰度切换");
    expect(doc).toContain("含子代理完工 2 条");
  });
});

describe("botMemoryClient + BotMemoryDrawer UI", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    ensureTestStorage();
    localStorage.clear();
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    localStorage.clear();
  });

  it("invokes commands via governanceClient and supports memory editing, 8KB guard, done.md cards, and persisted tabs", async () => {
    let storedMemory = "初始关注主线：每日巡检 example.test";
    const invokeCommand = vi.fn(async (body: { commandId: string; input?: Record<string, unknown> }) => {
      if (body.commandId === "read_bot_memory") {
        return {
          ok: true,
          result: {
            botId: body.input?.botId,
            content: storedMemory,
            bytes: Buffer.byteLength(storedMemory, "utf8"),
            maxBytes: BOT_MEMORY_MAX_BYTES,
            updatedAt: "2026-12-10T04:00:00.000Z",
          },
        };
      }
      if (body.commandId === "update_bot_memory") {
        storedMemory = String(body.input?.content ?? "");
        return {
          ok: true,
          result: {
            botId: body.input?.botId,
            content: storedMemory,
            bytes: Buffer.byteLength(storedMemory, "utf8"),
            maxBytes: BOT_MEMORY_MAX_BYTES,
            updatedAt: "2026-12-10T04:05:00.000Z",
          },
        };
      }
      if (body.commandId === "read_bot_done_log") {
        return {
          ok: true,
          result: {
            botId: body.input?.botId,
            content: "# done",
            entries: [
              {
                timestamp: "2026-12-10T03:00:00.000Z",
                threadId: "t-done-1",
                botId: body.input?.botId,
                title: "排查节点健康状态",
                touchedFilesCount: 2,
                status: "ok",
                conclusion: "100.64.0.10 节点恢复正常",
                source: "subagent",
              },
            ],
            bytes: 128,
            maxBytes: BOT_DONE_MAX_BYTES,
            updatedAt: "2026-12-10T03:00:00.000Z",
          },
        };
      }
      throw new Error("unexpected command: " + body.commandId);
    });

    vi.spyOn(wb, "governanceClient").mockReturnValue({ invokeCommand } as never);

    // Client direct unit test
    const doc = await readBotMemory("local-node", "bot-ui");
    expect(doc.content).toBe(storedMemory);
    const updated = await updateBotMemory("local-node", "bot-ui", "新记忆内容");
    expect(updated.content).toBe("新记忆内容");
    const log = await readBotDoneLog("local-node", "bot-ui", { limit: 10 });
    expect(log.entries).toHaveLength(1);

    const onClose = vi.fn();
    await act(async () => {
      root.render(
        h(BotMemoryDrawer, {
          open: true,
          onClose,
          nodeId: "local-node",
          botId: "bot-ui",
          botName: "巡检助手",
        }),
      );
    });

    const textarea = host.querySelector<HTMLTextAreaElement>('[data-testid="bot-memory-textarea"]')!;
    expect(textarea).toBeTruthy();
    expect(textarea.value).toBe("新记忆内容");

    const saveBtn = host.querySelector<HTMLButtonElement>('[data-testid="bot-memory-save-btn"]')!;
    expect(saveBtn.disabled).toBe(true); // not dirty yet

    // Over 8KB shows red warning and disables save
    const tooLarge = "汉".repeat(2800); // 8400 bytes
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, tooLarge);
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(host.querySelector('[data-testid="bot-memory-overlimit"]')).toBeTruthy();
    expect(saveBtn.disabled).toBe(true);

    // Valid edit enables save and persists via update_bot_memory
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "精简后记忆");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(host.querySelector('[data-testid="bot-memory-overlimit"]')).toBeNull();
    expect(saveBtn.disabled).toBe(false);
    await act(async () => saveBtn.click());
    expect(storedMemory).toBe("精简后记忆");

    // Switch to done.md tab and verify persistence in localStorage
    const doneTabBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("完工单"),
    )!;
    await act(async () => doneTabBtn.click());
    expect(localStorage.getItem("syn-ui:bot-memory-tab")).toBe("done");
    const doneList = host.querySelector('[data-testid="bot-done-list"]')!;
    expect(doneList.textContent).toContain("子代理");
    expect(doneList.textContent).toContain("排查节点健康状态");
    expect(doneList.textContent).toContain("100.64.0.10 节点恢复正常");

    // Esc closes drawer
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
