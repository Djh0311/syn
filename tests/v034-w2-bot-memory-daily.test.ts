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
import { runIncrementalBackup } from "../src/kernel/backup";
import { BotMemoryStore } from "../src/kernel/bots/botMemoryStore";
import { CapabilityRegistry } from "../src/kernel/capabilityRegistry";
import { EventBus } from "../src/kernel/eventBus";
import { IndexDb } from "../src/kernel/db";
import { createKnowledgeDomain } from "../src/kernel/domains/knowledgeDomain";
import { createSystemDomain } from "../src/kernel/domains/systemDomain";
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
    expect(() => store.writeMemory("helper-1", "未注明来源")).toThrow(/日期.*来源/);
    const prefix = "2026-12-10 来源：用户确认\n";
    const remaining = BOT_MEMORY_MAX_BYTES - Buffer.byteLength(prefix);
    const exactBytes = prefix + "中".repeat(Math.floor(remaining / 3)) + "x".repeat(remaining % 3);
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
    expect(countArchives).toEqual(["done-archive-2026-12.md"]);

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
    store.writeMemory("ops-bot", "# 关注主线\n- 2026-12-10 来源：用户确认 每周检查 example.test 节点");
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

  it("rejects backup-excluded botIds (400) and rejects oversized external memory.md without truncating it", () => {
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

    // Oversized external UTF-8 content must survive both read and write attempts.
    store.writeMemory("safe-bot", "2026-12-10 来源：用户确认 init");
    const memPath = path.join(dataDir, "bots", "memory", "safe-bot", "memory.md");
    const over16k = "a" + "中".repeat(2730) + "🚀" + "汉".repeat(3000); // > 16KB
    expect(Buffer.byteLength(over16k, "utf8")).toBeGreaterThan(16 * 1024);
    fs.writeFileSync(memPath, over16k, { encoding: "utf8" });

    expect(() => store.readMemory("safe-bot")).toThrow(expect.objectContaining({ status: 409 }));
    expect(() => store.writeMemory("safe-bot", "2026-12-10 来源：用户确认 修改")).toThrow(
      expect.objectContaining({ status: 409 }),
    );
    expect(fs.readFileSync(memPath, "utf8")).toBe(over16k);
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

    // 2027-01-02 #v0.3.28-w2-4 B02: non-desktop update_bot_memory now requires verified active bot originThreadId;
    // desktop UI caller passes desktopUiAuthorized: true (or uses PUT /api/bots/:id/memory).
    const ctx = { caller: "desktop" as const, desktopUiAuthorized: true };
    const updated = await capabilities.invoke("update_bot_memory", { botId: "bot-a", content: "2026-12-10 来源：用户确认 只读巡检" }, ctx);
    expect(updated.result).toMatchObject({ botId: "bot-a", content: "2026-12-10 来源：用户确认 只读巡检" });

    const fetched = await capabilities.invoke("read_bot_memory", { botId: "bot-a" }, ctx);
    expect(fetched.result).toMatchObject({ botId: "bot-a", content: "2026-12-10 来源：用户确认 只读巡检" });

    const doneRes = await capabilities.invoke("read_bot_done_log", { botId: "bot-a" }, ctx);
    expect(doneRes.result).toMatchObject({ botId: "bot-a", entries: [] });

    await expect(
      capabilities.invoke("update_bot_memory", { botId: "bot-a", content: "x".repeat(9000) }, ctx),
    ).rejects.toThrow(/8KB/);
    db.sql.close();
  });
});

describe("knowledgeDomain and archived done entries", () => {
  it("refreshes overview without generating daily summaries", async () => {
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

    expect(kd.memory.getDailyState()).toBeNull();
    expect(bStore.readDoneLog("kd-bot", { day: yesterdayStr }).entries[0].conclusion).toBe("通过 knowledgeDomain 复用 done.md");
    db.sql.close();
    kd.dispose();
  });

  it("[P1-2] captures all subagent done entries and multiple same-thread completions across rolled archives without losing any", async () => {
    const dir = trackDir(makeTempDir());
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

    const { entries } = botMemoryStore.readDoneLog("swarm-bot", { day: "2026-12-10" });
    expect(entries.filter(e => e.source === "subagent")).toHaveLength(2);
    expect(entries.filter(e => e.threadId === "t-multi")).toHaveLength(2);
    const doc = entries.map(e => e.conclusion).join("\n");
    expect(doc).toContain("已归档子代理结论：节点 A 证书有效");
    expect(doc).toContain("活跃子代理结论：发现 1 个超时告警");
    expect(doc).toContain("同线程第一次完工：拉取最新镜像");
    expect(doc).toContain("同线程第二次完工：完成灰度切换");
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
