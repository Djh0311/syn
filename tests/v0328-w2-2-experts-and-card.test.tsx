// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import React from "react";
import { createRoot } from "react-dom/client";
import { act } from "react";
import { IndexDb } from "../src/kernel/db";
import { EventBus } from "../src/kernel/eventBus";
import { TranscriptStore } from "../src/kernel/transcriptStore";
import { BotManager } from "../src/kernel/botManager";
import {
  findCachedProjectAssistantBot,
  isDedicatedProjectAssistantBot,
  selectActiveBusinessProjects,
} from "../src/kernel/memory/projectAssistantFleet";
import { isProtectedBuiltinOrProjectBot } from "../src/kernel/bots/botLifecycleGuard";
import {
  isExpertSubagentBot,
  isProjectAssistantGroupBot,
  isProtectedBotRecord,
} from "../src/shared/contracts/botLifecycle";
import { CreateBotRequest, UpdateBotRequest, type AcpEntryDescriptor } from "../src/shared/protocol";
import { buildProjectAssistantRecipe } from "../src/kernel/bots/projectAssistantRecipe";
import { FloatingActionCard } from "../src/renderer/widgets/AppShell/FloatingActionCard";
import { RightPanelContext } from "../src/renderer/ui";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeEntry(id: string): AcpEntryDescriptor {
  return {
    id,
    name: id,
    installed: true,
    automationAllowed: true,
    capabilities: { nativeCompact: true, streaming: true, approval: true, cancel: true, resume: true },
    models: [{ modelId: "m-1", name: "m-1", contextWindow: 100_000 }],
    defaultModelId: "m-1",
  } as unknown as AcpEntryDescriptor;
}

describe("v0.3.28 W2-2: persistent expert subagents (0 new tables, 6-way isolation, FloatingActionCard experts replacement)", () => {
  it("keeps strictly 8 SQLite tables, adds parent_bot_id idempotently, and blocks setting parentBotId via generic create/update", () => {
    const dir = makeTempDir("syn-w22-db-");
    const db = new IndexDb(dir);
    const tables = db.sql
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT GLOB 'sqlite_*' ORDER BY name")
      .all()
      .map((r) => String(r.name));
    expect(tables).toHaveLength(8);
    expect(tables).toEqual([
      "bots",
      "idempotency_requests",
      "notifications",
      "projects",
      "schedules",
      "threads",
      "toolbox_items",
      "touched_files",
    ]);
    const botCols = db.sql
      .prepare("PRAGMA table_info(bots)")
      .all()
      .map((r) => String(r.name));
    expect(botCols).toContain("parent_bot_id");

    // Re-opening DB is idempotent
    db.sql.close();
    const db2 = new IndexDb(dir);
    expect(
      db2.sql
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT GLOB 'sqlite_*'")
        .all(),
    ).toHaveLength(8);

    // Generic UpdateBotRequest rejects unknown parentBotId field (strict schema), CreateBotRequest strips it.
    expect(UpdateBotRequest.safeParse({ parentBotId: "parent-1" }).success).toBe(false);
    const parsedCreate = CreateBotRequest.parse({
      name: "普通助手",
      mode: "persistent",
      entryId: "agy",
      parentBotId: "fake-parent",
    } as unknown as Record<string, unknown>);
    expect("parentBotId" in parsedCreate).toBe(false);
    db2.sql.close();
  });

  it("handles proposal -> reject (0 side effects) -> approve (idempotent single creation) -> delegated one-way wakeup & full 6-way isolation", async () => {
    const dir = makeTempDir("syn-w22-flow-");
    const db = new IndexDb(dir);
    const bus = new EventBus(() => {});
    const store = new TranscriptStore(dir);
    const project = db.createProject("m-1", "电商工坊", dir, false);
    const wakeCalls: Array<{ threadId: string; text: string; createdBy?: string }> = [];

    const manager = new BotManager(db, bus, store, dir, {
      machineId: "m-1",
      getEntry: makeEntry,
      pickDefaultEntry: () => ({ entryId: "agy", modelId: "m-1" }),
      isThreadBusy: () => false,
      startThreadTurn: async ({ thread, text, createdBy }) => {
        wakeCalls.push({ threadId: thread.threadId, text, createdBy });
        return { runId: randomUUID() };
      },
      enqueueThreadTurn: async ({ threadId, text, createdBy }) => {
        wakeCalls.push({ threadId, text, createdBy });
        return { runId: randomUUID(), queued: true };
      },
      archiveThread: async () => {},
      runNativeCompact: async () => ({ ok: true, afterUsed: 1000, usageSize: 100_000 }),
    });
    manager.initDefaults(false);

    const mainBot = manager.create({
      name: "电商工坊 · 项目助手",
      mode: "persistent",
      entryId: "agy",
      projectId: project.projectId,
      recipeContent: buildProjectAssistantRecipe(project),
    });
    const mainThread = (await manager.sendMessage(mainBot.botId, { requestId: randomUUID(), text: "开工" })).thread;

    // 1. Propose expert #1 -> does NOT create a bot yet -> reject has 0 side effects.
    const propReject = manager.expertService.propose(
      {
        parentBotId: mainBot.botId,
        name: "选品分析师",
        role: "电商选品专项专家",
        responsibilities: "高频爆款拆解与毛利测算",
        rationale: "过去两周已反复拆解 6 次爆款选品",
      },
      mainThread.threadId,
    );
    expect(propReject.status).toBe("pending");
    expect(manager.list().filter((b) => b.parentBotId === mainBot.botId)).toHaveLength(0);

    const rejected = manager.expertService.rejectProposal(mainBot.botId, propReject.proposalId);
    expect(rejected.status).toBe("rejected");
    expect(manager.list().filter((b) => b.parentBotId === mainBot.botId)).toHaveLength(0);

    // 2. Propose expert #2 -> approve creates exactly 1 persistent expert bot; replay approve is idempotent (no duplicate).
    const propApprove = manager.expertService.propose(
      {
        parentBotId: mainBot.botId,
        name: "剪辑审片专家",
        role: "视频剪辑与声画终审专家",
        responsibilities: "逐帧审片、原声核验与成片质量把关",
        rationale: "每次出片都需同类审片与节奏复盘",
      },
      mainThread.threadId,
    );
    const approved1 = manager.expertService.approveProposal(mainBot.botId, propApprove.proposalId);
    const approved2 = manager.expertService.approveProposal(mainBot.botId, propApprove.proposalId);
    expect(approved1.bot.botId).toBe(approved2.bot.botId);
    expect(approved1.bot.parentBotId).toBe(mainBot.botId);
    expect(approved1.bot.projectId).toBe(project.projectId);
    expect(manager.list().filter((b) => b.parentBotId === mainBot.botId)).toHaveLength(1);

    const expert = approved1.bot;
    // Expert cannot propose a nested sub-expert.
    expect(() =>
      manager.expertService.propose({
        parentBotId: expert.botId,
        name: "套娃专家",
        role: "x",
        responsibilities: "x",
        rationale: "x",
      }),
    ).toThrow(/不可再提议/);

    // 3. Full 6-way isolation checks
    expect(isExpertSubagentBot(expert)).toBe(true);
    expect(isProjectAssistantGroupBot(expert)).toBe(false);
    expect(isProtectedBotRecord(expert)).toBe(false);
    expect(isProtectedBuiltinOrProjectBot(expert, db)).toBe(false);
    expect(isDedicatedProjectAssistantBot(expert, project)).toBe(false);
    expect(findCachedProjectAssistantBot([expert, mainBot], project.projectId, [project])?.botId).toBe(mainBot.botId);
    // Even if mainBot is missing, expert MUST NEVER impersonate project's dedicated assistant!
    expect(findCachedProjectAssistantBot([expert], project.projectId, [project])).toBeUndefined();

    const activeScan = await selectActiveBusinessProjects({
      nodeId: "local",
      machineLabel: "WSL",
      isLocal: true,
      projects: [project],
      threads: [],
      bots: [mainBot, expert],
    });
    expect(activeScan.activeProjects.length).toBeLessThanOrEqual(1);

    // 4. Delegated task settles -> wakes parent mainBot once; non-delegated expert maintenance/turn does NOT spuriously wake mainBot.
    wakeCalls.length = 0;
    const delegated = await manager.expertService.delegateTask({
      parentBotId: mainBot.botId,
      parentThreadId: mainThread.threadId,
      expertBotId: expert.botId,
      task: "复核 028 号成片声画同步",
    });
    // Only the delegation turn sent to the expert so far.
    expect(wakeCalls).toHaveLength(1);
    expect(wakeCalls[0]!.threadId).toBe(delegated.thread.threadId);

    store.append({
      itemId: randomUUID(),
      threadId: delegated.thread.threadId,
      createdAt: new Date().toISOString(),
      type: "assistant",
      status: "completed",
      text: "已完成 028 号逐帧与原声核验，无穿帮与音画错位。",
    });
    await manager.onThreadSettled(delegated.thread, "ok", { runId: delegated.runId });
    expect(wakeCalls).toHaveLength(2);
    expect(wakeCalls[1]!.threadId).toBe(mainThread.threadId);
    expect(wakeCalls[1]!.createdBy).toBe("subagent_wakeup");

    // Non-delegated expert turn (different runId) does NOT wake mainBot.
    await manager.onThreadSettled(delegated.thread, "ok", { runId: "non-delegated-maintenance-run" });
    expect(wakeCalls).toHaveLength(2);
  });

  it("renders FloatingActionCard row 1 with 文件 / 专家 / 项目 / 浏览器 replacing 助理 and keeping 子代理 separate", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const openRightMode = vi.fn();
    const root = createRoot(host);

    await act(async () => {
      root.render(
        React.createElement(
          RightPanelContext.Provider,
          {
            value: {
              open: false,
              toggle: () => {},
              rightMode: "experts",
              filesAvailable: true,
              openRightMode,
              expertCount: 2,
              expertRunning: false,
              subagentCount: 1,
            },
          },
          React.createElement(FloatingActionCard, {
            collapsed: false,
            runningCount: 0,
            threadInfo: { projectName: "电商工坊", touchedFiles: 3 },
          }),
        ),
      );
    });

    const row1Buttons = Array.from(
      host.querySelectorAll<HTMLButtonElement>('[data-testid^="top-right-mode-"]'),
    );
    expect(row1Buttons.map((b) => b.getAttribute("data-testid"))).toEqual([
      "top-right-mode-files",
      "top-right-mode-experts",
      "top-right-mode-project",
      "top-right-mode-browser",
    ]);
    expect(row1Buttons.map((b) => b.getAttribute("aria-label"))).toEqual([
      "文件",
      "专家",
      "项目",
      "浏览器",
    ]);
    expect(host.querySelector('[data-testid="top-right-mode-bot"]')).toBeNull();

    // Clicking 「专家」 opens independent experts mode; 「子代理」 remains in expandable more-entries row.
    await act(async () => {
      row1Buttons[1]!.click();
    });
    expect(openRightMode).toHaveBeenCalledWith("experts");

    const moreToggle = host.querySelector<HTMLButtonElement>('[data-testid="floating-more-entries-toggle"]')!;
    await act(async () => {
      moreToggle.click();
    });
    const subagentBtn = host.querySelector<HTMLButtonElement>('[data-testid="top-right-mode-subagent"]');
    expect(subagentBtn).toBeTruthy();

    await act(async () => root.unmount());
    host.remove();
  });
});
