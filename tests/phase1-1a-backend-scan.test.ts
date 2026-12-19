import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { reconcileLoadedHistory, projectRetryLineage } from "../src/kernel/agent/replayProjector";
import { matchReplayedUserMessage } from "../src/kernel/agent/replayUserMatch";
import { buildWorkflowPromptPrefix } from "../src/kernel/memory/workflows";
import { TranscriptStore } from "../src/kernel/transcriptStore";
import { nativePermissionHint } from "../src/shared/permissionTranslation";
import type { AcpConfigOption, TranscriptItem } from "../src/shared/protocol";
import { SettingsManager } from "../src/kernel/settingsManager";
import { AlertStateStore } from "../src/kernel/alerts/alertStateStore";
import { buildInboxReadModel } from "../src/kernel/alerts/inboxReadModel";
import { reconcilePrimaryPendingWrites } from "../src/kernel/memory/markdownStoreSync";
import { KbMirrorCoordinator } from "../src/kernel/memory/kbMirror";
import { MarkdownStore } from "../src/kernel/memory/markdownStore";
import { LedgerStore, localDay } from "../src/kernel/memory/ledger";
import { MorningService } from "../src/kernel/memory/morningReport";
import { DailySummaryService, DistillationPipeline } from "../src/kernel/memory";
import { BotMemoryStore } from "../src/kernel/bots/botMemoryStore";
import { isReadOnlyMachine, resolveKbWriteMode } from "../src/kernel/config";
import { migrateLegacyDistillFiles } from "../src/kernel/memory/legacyDistillMigration";
import { TrashStore } from "../src/kernel/trashStore";
import { KbPrimaryClient } from "../src/kernel/memory/kbPrimary";
import { EXTENDED_REQUEST_TIMEOUT_MS, resolveRequestTimeoutMs } from "../src/shared/remoteClientTimeout";
import { proxyTimeoutMs } from "../src/main/proxyTimeout";
import { createGatewayDomain } from "../src/kernel/domains/gatewayDomain";
import { EventBus } from "../src/kernel/eventBus";
import { entries as buildEntries } from "../src/kernel/acpEntries";

const tempDirs: string[] = [];
function makeTemp(prefix = "syn-p1-1a-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Phase 1 1A-W1: Post-switch fixes (A1 & A2)", () => {
  it("A1: matches workflow + opening context + attachment suffixes and heals duplicate .recovery.jsonl turns idempotently", () => {
    const dir = makeTemp("syn-a1-replay-");
    const store = new TranscriptStore(dir);
    const threadId = "thread-wf-replay";
    const nowIso = "2026-12-13T12:00:00.000Z";

    const wfPrefix = buildWorkflowPromptPrefix([
      { id: "wf-1", title: "排障清单", source: "", body: "1. 先看日志\n2. 再跑测试", summary: "排障" },
    ]);
    const openingCtx = "项目上下文：测试仓库";
    const attRel = ".syn/attachments/spec.md";

    const u1: Extract<TranscriptItem, { type: "user" }> = {
      type: "user",
      threadId,
      itemId: "u1",
      createdAt: nowIso,
      text: "请按工作流核对问题",
      workflows: [{ id: "wf-1", title: "排障清单" }],
      attachments: [{ relPath: attRel, name: "spec.md", sizeBytes: 120, mimeType: "text/markdown" }],
      userTextAuthoritative: true,
    };
    const a1: Extract<TranscriptItem, { type: "assistant" }> = {
      type: "assistant",
      threadId,
      itemId: "a1",
      createdAt: nowIso,
      status: "completed",
      text: "已完成工作流核对。",
    };
    const u2: Extract<TranscriptItem, { type: "user" }> = {
      type: "user",
      threadId,
      itemId: "u2",
      createdAt: nowIso,
      text: "/review 检查附件",
      attachments: [{ relPath: attRel, name: "spec.md", sizeBytes: 120, mimeType: "text/markdown" }],
      userTextAuthoritative: true,
    };
    const a2: Extract<TranscriptItem, { type: "assistant" }> = {
      type: "assistant",
      threadId,
      itemId: "a2",
      createdAt: nowIso,
      status: "completed",
      text: "已检查附件。",
    };

    store.append(u1);
    store.append(a1);
    store.append(u2);
    store.append(a2);

    const wrappedU1 = `${openingCtx}\n\n---\n\n${wfPrefix}${attRel}\n\n---\n\n  ${u1.text}  \r\n`;
    const wrappedU2 = `${openingCtx}\n\n---\n\n${u2.text}\n\n附件文件引用：\n${attRel}\n`;

    expect(matchReplayedUserMessage(wrappedU1, u1, dir)).toBe(true);
    expect(matchReplayedUserMessage(wrappedU2, u2, dir)).toBe(true);

    // Simulate legacy buggy .recovery.jsonl entries previously spliced before u1 & u2
    const legacyDupU1: Extract<TranscriptItem, { type: "user" }> = {
      type: "user",
      threadId,
      itemId: randomUUID(),
      createdAt: nowIso,
      text: `${wfPrefix}${u1.text}`,
      userTextAuthoritative: true,
    };
    const legacyDupA1: Extract<TranscriptItem, { type: "assistant" }> = {
      type: "assistant",
      threadId,
      itemId: randomUUID(),
      createdAt: nowIso,
      status: "completed",
      text: a1.text,
    };
    const legacyDupU2: Extract<TranscriptItem, { type: "user" }> = {
      type: "user",
      threadId,
      itemId: randomUUID(),
      createdAt: nowIso,
      text: wrappedU2,
      userTextAuthoritative: true,
    };
    const legacyDupA2: Extract<TranscriptItem, { type: "assistant" }> = {
      type: "assistant",
      threadId,
      itemId: randomUUID(),
      createdAt: nowIso,
      status: "completed",
      text: a2.text,
    };
    store.insertRecoveryBatch(threadId, "u1", [legacyDupU1, legacyDupA1]);
    store.insertRecoveryBatch(threadId, "u2", [legacyDupU2, legacyDupA2]);

    // 1. Projection automatically heals duplicate turns without touching .recovery.jsonl
    const projected = projectRetryLineage(store.read(threadId));
    expect(projected.map((item) => item.itemId)).toEqual(["u1", "a1", "u2", "a2"]);

    // 2. Reconnect session/load reconciliation matches cleanly and emits 0 new items
    const emit = vi.fn();
    const host = {
      store,
      bus: { emit },
      questions: new Map(),
      closedQuestions: new Map(),
    } as unknown as Parameters<typeof reconcileLoadedHistory>[0];
    const session = { cwd: dir } as Parameters<typeof reconcileLoadedHistory>[2];
    const history = {
      targetSid: "acp-sid-1",
      turns: [
        {
          userText: wrappedU1,
          parts: [{ type: "assistant", text: a1.text, blocks: [{ type: "text", text: a1.text }] }],
          tools: [],
        },
        {
          userText: wrappedU2,
          parts: [{ type: "assistant", text: a2.text, blocks: [{ type: "text", text: a2.text }] }],
          tools: [],
        },
      ],
      stagedImages: new Set<string>(),
      imageBudget: { remainingBytes: 1024 * 1024, remainingCount: 10 },
      textBytes: 0,
      overflowed: false,
    } as Parameters<typeof reconcileLoadedHistory>[3];

    reconcileLoadedHistory(host, threadId, session, history);
    reconcileLoadedHistory(host, threadId, session, history);
    expect(emit).not.toHaveBeenCalled();

    // Legitimate repeated plain user turns (same text, no wrapper) remain distinct
    const plainRepeatUser: Extract<TranscriptItem, { type: "user" }> = {
      type: "user",
      threadId,
      itemId: "u3",
      createdAt: nowIso,
      text: "继续",
      userTextAuthoritative: true,
    };
    const plainRepeatUser2: Extract<TranscriptItem, { type: "user" }> = {
      type: "user",
      threadId,
      itemId: "u4",
      createdAt: nowIso,
      text: "继续",
      userTextAuthoritative: true,
    };
    store.append(plainRepeatUser);
    store.append(plainRepeatUser2);
    expect(projectRetryLineage(store.read(threadId)).map((i) => i.itemId)).toEqual(["u1", "a1", "u2", "a2", "u3", "u4"]);
  });

  it("A2: suppresses false-positive bypass hint for AGY auto while preserving Codex read-only/workspace-write hints", () => {
    const mkMode = (values: string[], currentValue: string): AcpConfigOption => ({
      id: "mode",
      name: "Mode",
      type: "select",
      category: "mode",
      interactive: true,
      currentValue,
      options: values.map((v) => ({ value: v, name: v })),
    });

    // AGY has no dedicated full-access option; auto is its highest mapped option
    expect(nativePermissionHint("bypass", [mkMode(["default", "accept-edits", "auto", "plan"], "auto")])).toBeUndefined();
    // AGY still warns if not yet switched to auto
    expect(nativePermissionHint("bypass", [mkMode(["default", "accept-edits", "auto", "plan"], "default")])).toContain("未确认完全访问");

    // Codex has agent-full-access; read-only and workspace-write must keep warning
    const codexOptions = ["read-only", "workspace-write", "agent", "agent-full-access"];
    expect(nativePermissionHint("bypass", [mkMode(codexOptions, "read-only")])).toContain("read-only");
    expect(nativePermissionHint("bypass", [mkMode(codexOptions, "workspace-write")])).toContain("workspace-write");
    expect(nativePermissionHint("bypass", [mkMode(codexOptions, "agent-full-access")])).toBeUndefined();
  });
});

describe("Phase 1 1A-W1: 11 reproduced backend scan bugs (B1-B11)", () => {
  it("L46: restoring first theme update preserves later notification settings and settings.json", () => {
    const d = makeTemp("syn-l46-");
    const s = new SettingsManager(d);
    const first = s.update({ theme: "dark" });
    s.update({ notifications: { desktop: true } });
    const file = path.join(d, "settings.json");
    const before = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(before.notifications.desktop).toBe(true);
    s.restore(first.snapshotId);
    const after = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
    expect(after?.notifications?.desktop).toBe(true);
    expect(after?.theme).toBeUndefined();
  });

  const sampleAlert = {
    id: "ops:backup:failure",
    nodeId: "shared",
    source: "ops",
    severity: "warn" as const,
    title: "备份失败",
    summary: "备份失败",
    fingerprint: "backup-failed",
  };

  it("L64: peer ack expires after a healthy reconcile interval and reactivates on recurrence", () => {
    const a = new AlertStateStore(makeTemp("syn-l64-"));
    const t = Date.now();
    a.reconcile([sampleAlert], new Set(), t);
    a.recordExternalSuppression({ ...sampleAlert, action: "ack", now: t + 1 });
    expect(a.get(sampleAlert.id, t + 2)?.status).toBe("acked");
    a.reconcile([], new Set(), t + 3);
    expect(a.get(sampleAlert.id, t + 4)?.status).toBeUndefined();
    a.reconcile([sampleAlert], new Set(), t + 5);
    expect(a.get(sampleAlert.id, t + 6)?.status).toBe("active");
  });

  it("L131: worsening to critical on first local observation after remote ack reactivates alert", () => {
    const a = new AlertStateStore(makeTemp("syn-l131-"));
    const t = Date.now();
    const afterSync = a.recordExternalSuppression({ id: sampleAlert.id, action: "ack", now: t + 1 });
    expect(afterSync?.status).toBe("acked");
    a.reconcile(
      [{ ...sampleAlert, severity: "critical", summary: "备份长期失败", fingerprint: "backup-overdue" }],
      new Set(),
      t + 2,
    );
    expect(a.get(sampleAlert.id, t + 3)?.status).toBe("active");
  });

  it("L132: stale older remote acknowledgement cannot cancel a newer local reopen", () => {
    const a = new AlertStateStore(makeTemp("syn-l132-"));
    const t = Date.now();
    a.reconcile([sampleAlert], new Set(), t);
    a.ack(sampleAlert.id, t + 1);
    a.reopen(sampleAlert.id, t + 1000);
    expect(a.get(sampleAlert.id, t + 1001)?.status).toBe("active");
    a.recordExternalSuppression({
      ...sampleAlert,
      action: "ack",
      updatedAt: new Date(t + 1).toISOString(),
      now: t + 1100,
    });
    expect(a.get(sampleAlert.id, t + 1101)?.status).toBe("active");
  });

  it("L133: inbox-only warn quota ack does not hide critical exhausted quota", async () => {
    const d = makeTemp("syn-l133-");
    const s = new AlertStateStore(d);
    const t = Date.now();
    let pct = 12;
    const read = async (dir: string, now: number) => {
      const ctx = {
        dir,
        machine: { machineId: "isolated" },
        healthy: (k: string) => k === "gateway",
        db: { notifications: () => [], threads: () => [] },
        control: { listPassiveAccountsForReconcile: async () => [] },
        gateway: {
          getQuotas: async () => ({
            at: new Date(now).toISOString(),
            sources: [{ id: "test", name: "本地测试", kind: "agent", health: "ok", remainingPct: pct, accounts: [], pools: [] }],
          }),
        },
      };
      const result = await buildInboxReadModel(ctx as never, now);
      return result.items.find((item) => item.sourceKind === "quota");
    };
    const low = await read(d, t);
    expect(low?.severity).toBe("warn");
    s.seedInboxItem(low!, undefined, t + 1);
    expect(s.ack(low!.id, t + 2)?.status).toBe("acked");
    expect(await read(d, t + 3)).toBeUndefined();
    pct = 0;
    const exhausted = await read(d, t + 4);
    expect(exhausted?.severity).toBe("critical");
  });

  it("L128: reconcilePrimaryPendingWrites preserves concurrent history entries written during async status probe", async () => {
    const d = makeTemp("syn-l128-");
    const historyPath = path.join(d, "history.json");
    const save = (items: unknown[]) => fs.writeFileSync(historyPath, JSON.stringify(items));
    const load = () => JSON.parse(fs.readFileSync(historyPath, "utf8"));
    save([{ changeId: "A", paths: ["A.md"], kbSync: { status: "pending", queueId: "A" } }]);
    let resolveTask!: (value: { found: boolean; route: "direct"; commitSha: string }) => void;
    const taskPromise = new Promise<{ found: boolean; route: "direct"; commitSha: string }>((resolve) => {
      resolveTask = resolve;
    });
    let requested = false;
    const host = {
      getStorageMode: () => "primary",
      listHistory: load,
      kbPrimaryClient: {
        status: async () => {
          requested = true;
          return await taskPromise;
        },
      },
      kbDir: d,
      snapshotDataDir: d,
      writeLocalFile: (rel: string, text: string) => {
        expect(path.basename(rel)).toBe("history.json");
        fs.writeFileSync(historyPath, text);
      },
      readFromDisk: () => null,
      setLastSyncResult: () => {},
      setLastPrimaryOutcome: () => {},
      onKbSyncResult: () => {},
    };
    const run = reconcilePrimaryPendingWrites(host as never);
    expect(requested).toBe(true);
    save([{ changeId: "B", paths: ["B.md"], kbSync: { status: "ok" } }, ...load()]);
    resolveTask({ found: true, route: "direct", commitSha: "abcdef" });
    await run;
    expect(load().map((item: { changeId: string }) => item.changeId)).toEqual(["B", "A"]);
    expect(load().find((item: { changeId: string }) => item.changeId === "A")?.kbSync?.status).toBe("ok");
  });

  it("L129: zero-budget refresh catches onChanged failure internally without unhandledRejection", async () => {
    const d = makeTemp("syn-l129-");
    vi.stubEnv("SYN_V2_KB_PRIMARY_FORCE_OFFLINE", "1");
    let activated = false;
    const events: string[] = [];
    const onRejected = (reason: unknown) => {
      if (reason instanceof Error && reason.message === "L129 isolated test callback failure") {
        events.push(reason.message);
      }
    };
    process.on("unhandledRejection", onRejected);
    try {
      const mirror = new KbMirrorCoordinator({
        kbDir: d,
        onChanged: () => {
          if (activated) throw new Error("L129 isolated test callback failure");
        },
      });
      mirror.recordWriteOutcome({ reachable: true, route: "direct", writeStatus: "ok" });
      activated = true;
      const output = await mirror.ensureFresh({ waitBudgetMs: 0 });
      await new Promise((r) => setTimeout(r, 25));
      expect(output.timedOutBudget).toBe(true);
      expect(events).toEqual([]);
    } finally {
      process.off("unhandledRejection", onRejected);
    }
  });

  it("L183: nested sub-bullets stay attached to their parent when a decision is inserted into 最近动态.md", () => {
    const root = makeTemp("syn-l183-");
    const kb = path.join(root, "vault", "01-精华层");
    const store = new MarkdownStore(root, kb);
    const service = new MorningService(store, new LedgerStore(store));
    fs.writeFileSync(path.join(kb, "总览.md"), "# 总览\n\n## 在跑\n### 没有对应卡的项目\n- 等他定：是否采用回落保护？\n\n## 结束\n");
    const recent = path.join(kb, "最近动态.md");
    const section = localDay(new Date()).slice(5);
    fs.writeFileSync(recent, `# 最近动态\n\n## ${section}\n\n- 旧一\n  - 旧一的子条目\n- 旧二\n`);
    const item = service.report().pendingDecisions[0];
    expect(item).toBeDefined();
    service.decide({
      decisionId: item.decisionId,
      source: "overview_md",
      decision: "按甲方案",
      expectedFileHash: item.currentFileHash,
    });
    const result = fs.readFileSync(recent, "utf8");
    expect(result).toContain("- 旧一\n  - 旧一的子条目");
  });

  it("L185: missing extraReadOnlyShelves directory (ENOENT) does not break listShelves or searchKb", () => {
    const root = makeTemp("syn-l185-");
    const kb = path.join(root, "vault", "01-精华层");
    const radar = path.join(root, "radar");
    fs.mkdirSync(radar);
    const store = new MarkdownStore(root, kb, {
      extraReadOnlyShelves: [{ shelf: "外部资料", mountPrefix: "资料", dir: radar }],
    });
    fs.writeFileSync(path.join(kb, "本地文档.md"), "# 本地文档\n测试搜索");
    fs.writeFileSync(path.join(radar, "外部文档.md"), "# 外部文档");
    expect(store.listShelves().flatMap((x) => x.docs).length).toBeGreaterThanOrEqual(2);
    expect(store.searchKb("测试搜索").length).toBeGreaterThan(0);

    fs.renameSync(radar, radar + "-unmounted");
    expect(store.listShelves().flatMap((x) => x.docs).some((d) => d.relPath === "本地文档.md")).toBe(true);
    expect(store.searchKb("测试搜索").some((h) => h.relPath === "本地文档.md")).toBe(true);
    expect(store.readDoc("本地文档.md").content).toContain("测试搜索");
  });

  it("L191: done entry at 00:30 Asia/Shanghai belongs strictly to localDay 2026-12-14 and never 2026-12-13", async () => {
    vi.stubEnv("TZ", "Asia/Shanghai");
    const root = makeTemp("syn-l191-");
    const kb = path.join(root, "vault", "01-精华层");
    const store = new MarkdownStore(root, kb);
    const botStore = new BotMemoryStore(root);
    const timestamp = "2026-12-13T16:30:00.000Z";
    expect(localDay(new Date(timestamp))).toBe("2026-12-14");
    botStore.appendDoneEntry("test-bot", {
      timestamp,
      threadId: "t1",
      title: "同一个项目",
      touchedFilesCount: 0,
      status: "ok",
      conclusion: "完成",
      source: "bot",
    });
    const dec13 = botStore.readDoneLog("test-bot", { day: "2026-12-13" }).entries.map((e) => e.threadId);
    const dec14 = botStore.readDoneLog("test-bot", { day: "2026-12-14" }).entries.map((e) => e.threadId);
    expect(dec13).toEqual([]);
    expect(dec14).toEqual(["t1"]);

    const pipeline = new DistillationPipeline(store, new LedgerStore(store), {
      runPrompt: async () => {
        throw Error("Model should not be invoked");
      },
    });
    const service = new DailySummaryService(pipeline, { dataDir: root, botMemoryStore: botStore });
    const s13 = await service.runDailySummary({
      day: "2026-12-13",
      threads: [],
      projects: [],
      readTranscript: () => [],
      readTouchedFiles: () => [],
    });
    const s14 = await service.runDailySummary({
      day: "2026-12-14",
      threads: [],
      projects: [],
      readTranscript: () => [],
      readTouchedFiles: () => [],
    });
    expect(store.readDoc(s13.relPath).content).not.toContain(timestamp);
    expect(store.readDoc(s14.relPath).content).toContain(timestamp);
  });

  it("L187: readTranscript throwing alone records UNKNOWN gap and performs 0 model calls", async () => {
    const root = makeTemp("syn-l187-");
    const kb = path.join(root, "vault", "01-精华层");
    const store = new MarkdownStore(root, kb);
    const calls: string[] = [];
    const pipeline = new DistillationPipeline(store, new LedgerStore(store), {
      runPrompt: async (input) => {
        calls.push(JSON.stringify(input));
        throw Error("No actual model runner installed");
      },
    });
    const botMemoryStore = new BotMemoryStore(root);
    botMemoryStore.appendDoneEntry("test-bot", {
      timestamp: "2026-12-14T00:30:00.000Z",
      threadId: "t-control",
      title: "对照记录",
      touchedFilesCount: 0,
      status: "ok",
      conclusion: "已交付",
      source: "bot",
    });
    const service = new DailySummaryService(pipeline, { dataDir: root, botMemoryStore });
    const state = await service.runDailySummary({
      day: "2026-12-14",
      threads: [
        {
          threadId: "t-missing",
          projectId: "test-project",
          title: "缺失记录",
          archived: false,
          lastActivityAt: "2026-12-14T01:00:00Z",
        } as never,
      ],
      projects: [{ projectId: "test-project", title: "test", name: "test" } as never],
      readTranscript: () => {
        throw Error("isolated transcript read error");
      },
      readTouchedFiles: () => [],
    });
    expect(calls).toHaveLength(0);
    expect(state.coverageStatus).toBe("UNKNOWN");
  });
});

describe("Phase 1 1A-W1: Medium-severity closeout checks (C1-C6)", () => {
  it("L111: updating one agent preserves cached model lists of other agents", async () => {
    const dir = makeTemp("syn-l111-");
    let catalog = buildEntries(dir);
    let capturedOnUpdated: ((ids?: readonly string[]) => Promise<void> | void) | undefined;
    const domain = createGatewayDomain({
      db: { threads: () => [], projects: () => [] } as never,
      dir,
      machine: { machineId: "m1", displayName: "m1", hostname: "m1", osKind: "linux" },
      bus: new EventBus(() => {}),
      settings: { read: () => ({}) } as never,
      commands: { registerModule: () => {} } as never,
      options: {
        gatewayService: {
          selectorClosureOptions: {},
          probeStatus: async () => ({ storageId: "s", vault: {}, mcpRunning: false, detail: "" }),
          backend: { kind: "own" },
          ownGatewayUrl: "http://127.0.0.1:1",
          ownMcpUrl: "http://127.0.0.1:2",
        },
        upgradeService: (opts: { onActiveVersionsChanged?: (ids?: readonly string[]) => Promise<void> | void }) => {
          capturedOnUpdated = opts.onActiveVersionsChanged;
          return {
            getState: () => ({}),
            dispose: () => {},
          } as never;
        },
      } as never,
      getCatalog: () => catalog,
      setCatalog: (next) => {
        catalog = next;
      },
      entry: (id) => catalog.get(id)!,
      descriptors: () => [],
      getEngine: () => ({ probe: async () => {} }) as never,
      getTerminals: () => ({}) as never,
      getDeleting: () => new Set(),
      getJobs: () => ({ registerPeriodic: () => {}, list: () => [] }) as never,
      getRenewals: () => undefined,
      getMemoryOptional: () => null,
      getUsageSummary: async () => ({}) as never,
      usageRange: { days: 7 } as never,
      notify: () => {},
      isClosing: () => true,
    });

    const codex = catalog.get("codex")!;
    const claude = catalog.get("claude")!;
    const opencode = catalog.get("opencode")!;
    codex.models = [{ modelId: "gpt-codex", name: "GPT Codex" }];
    claude.models = [{ modelId: "claude-sonnet", name: "Claude Sonnet" }];
    claude.probeSucceeded = true;
    opencode.models = [{ modelId: "opencode-pro", name: "OpenCode Pro" }];
    opencode.probeSucceeded = true;

    const cacheDir = path.join(dir, "modules", "entries");
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(
      path.join(cacheDir, "catalog-cache.json"),
      JSON.stringify({
        codex: { schemaVersion: 2, models: codex.models, updatedAt: new Date().toISOString() },
        opencode: { schemaVersion: 2, models: opencode.models, updatedAt: new Date().toISOString() },
      }),
    );

    await capturedOnUpdated?.(["codex"]);
    expect(catalog.get("codex")?.models).toEqual([]);
    expect(catalog.get("claude")?.models.map((m) => m.modelId)).toEqual(["claude-sonnet"]);
    expect(catalog.get("opencode")?.models.map((m) => m.modelId)).toEqual(["opencode-pro"]);
    const cacheAfter = JSON.parse(fs.readFileSync(path.join(cacheDir, "catalog-cache.json"), "utf8"));
    expect(cacheAfter.codex).toBeUndefined();
    expect(cacheAfter.opencode?.models).toEqual([{ modelId: "opencode-pro", name: "OpenCode Pro" }]);
    void domain;
  });

  it("L127: corrupted or non-object settings.json fails closed to read-only mode", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const dir = makeTemp("syn-l127-");
    fs.writeFileSync(path.join(dir, "settings.json"), "{corrupt-json", "utf8");
    expect(isReadOnlyMachine(dir)).toBe(true);
    expect(resolveKbWriteMode(dir)).toBe("read-only");

    fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify(["not-an-object"]), "utf8");
    expect(isReadOnlyMachine(dir)).toBe(true);
    expect(resolveKbWriteMode(dir)).toBe("read-only");
  });

  it("L130: migrateLegacyDistillFiles resolves parent symlinks before git tracking check and never deletes tracked files", () => {
    const root = makeTemp("syn-l130-");
    const realParent = path.join(root, "real-parent");
    const linkParent = path.join(root, "link-parent");
    const realKb = path.join(realParent, "kb");
    const linkKb = path.join(linkParent, "kb");
    const dataDir = path.join(root, "data");
    const backupDir = path.join(root, "backup");
    fs.mkdirSync(path.join(realKb, "沉淀"), { recursive: true });
    execFileSync("git", ["init"], { cwd: realKb, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "ci@example.com"], { cwd: realKb, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "CI"], { cwd: realKb, stdio: "ignore" });
    const trackedDoc = path.join(realKb, "沉淀", "tracked-note.md");
    fs.writeFileSync(trackedDoc, "# 对话沉淀 t1\n\n## 摘要\n保留跟踪文件\n", "utf8");
    execFileSync("git", ["add", "沉淀/tracked-note.md"], { cwd: realKb, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: realKb, stdio: "ignore" });
    fs.symlinkSync(realParent, linkParent);

    const res = migrateLegacyDistillFiles({ kbDir: linkKb, dataDir, backupDir });
    expect(res.migrated).toEqual([]);
    expect(res.skipped.some((s) => s.path.endsWith("tracked-note.md"))).toBe(true);
    expect(fs.existsSync(trackedDoc)).toBe(true);
  });

  it("L158: purging expired trash after restore does not delete live restored thread transcript", async () => {
    const dir = makeTemp("syn-l158-");
    const threadsDir = path.join(dir, "threads");
    fs.mkdirSync(threadsDir, { recursive: true });
    const tid = "restored-thread-1";
    const liveFile = path.join(threadsDir, `${tid}.jsonl`);
    const liveRecovery = path.join(threadsDir, `${tid}.recovery.jsonl`);
    fs.writeFileSync(liveFile, '{"type":"user","text":"hello"}\n');
    fs.writeFileSync(liveRecovery, '{"schemaVersion":1,"items":[]}\n');

    const liveIds = new Set<string>();
    const trash = new TrashStore(dir, () => liveIds);
    trash.parkTranscript(tid);
    const item = trash.put({
      kind: "thread",
      resourceId: tid,
      title: "Restored Thread",
      deletedBy: "user",
      payload: { threadId: tid },
    });

    await trash.restore(item.trashId, () => {
      trash.restoreTranscript(tid);
      liveIds.add(tid);
    });
    expect(fs.existsSync(liveFile)).toBe(true);
    expect(fs.existsSync(liveRecovery)).toBe(true);

    const after31Days = Date.now() + 31 * 86_400_000;
    expect(trash.purgeExpired(after31Days)).toBe(1);
    expect(fs.existsSync(liveFile)).toBe(true);
    expect(fs.existsSync(liveRecovery)).toBe(true);
  });

  it("L159: KbPrimaryClient triggers read-back status self-healing on SSH ServerAlive exit 255 timeout", async () => {
    const client = new KbPrimaryClient({
      config: { host: "primary-host", helperCommand: "syn-kb-write v1", transport: "mock" },
      transport: async (payload) => {
        if (payload.op === "apply") {
          return {
            ok: false,
            code: 255,
            stdout: "",
            stderr: "Timeout, server primary-host not responding.",
            timedOut: false,
          };
        }
        if (payload.op === "status") {
          return {
            ok: true,
            code: 0,
            stdout: JSON.stringify({ ok: true, found: true, commitSha: "deadbeef", head: "deadbeef" }),
            stderr: "",
            timedOut: false,
          };
        }
        return { ok: false, code: 1, stdout: "", stderr: "unexpected", timedOut: false };
      },
    });
    const res = await client.apply({
      writeId: "stable-write-id-1",
      message: "test",
      files: [{ relPath: "doc.md", content: "# Test", expectSha256: null }],
    });
    expect(res.ok).toBe(true);
    expect(res.idempotent).toBe(true);
    expect(res.writeId).toBe("stable-write-id-1");
    expect(res.commitSha).toBe("deadbeef");
  });

  it("L162: remoteClientTimeout aligns session/load retry-load and entry probe timeouts with proxyTimeoutMs (200s)", () => {
    expect(EXTENDED_REQUEST_TIMEOUT_MS).toBe(200_000);
    expect(resolveRequestTimeoutMs("/api/threads/t-1/retry-load", "{}")).toBe(200_000);
    expect(resolveRequestTimeoutMs("/api/entries/codex/probe", undefined)).toBe(200_000);
    expect(proxyTimeoutMs("POST", "/api/threads/t-1/retry-load")).toBe(200_000);
    expect(proxyTimeoutMs("POST", "/api/entries/codex/probe")).toBe(200_000);
    expect(resolveRequestTimeoutMs("/api/threads/t-1/messages", "{}")).toBe(30_000);
  });
});
