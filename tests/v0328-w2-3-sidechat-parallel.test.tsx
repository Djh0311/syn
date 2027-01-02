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
import { registerBotMemoryCapabilities } from "../src/kernel/bots/botMemoryStore";
import { CapabilityRegistry } from "../src/kernel/capabilityRegistry";
import { ComposerWithSideAction, SideChatToggle, TerminalToggle } from "../src/renderer/widgets/ChatCore/ContextBadge";
import { SideChatPanel } from "../src/renderer/widgets/AppShell/SideChatPanel";
import * as sideChatClient from "../src/renderer/store/sideChatClient";
import { classifyUserTranscriptItem } from "../src/kernel/agent/userOriginPolicy";
import { RightPanelContext } from "../src/renderer/ui";
import type { AcpEntryDescriptor, BotRecord } from "../src/shared/protocol";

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

describe("v0.3.28 W2-3: parallel side-chat (/btw button above TerminalToggle, zero main pollution, delegation & memory merge)", () => {
  it("runs side-chat in isolated originKind=sidechat thread without polluting main bot context, interrupting approvals, or triggering W2-1 wakeup", async () => {
    const dir = makeTempDir("syn-w23-sidechat-");
    const db = new IndexDb(dir);
    const bus = new EventBus(() => {});
    const store = new TranscriptStore(dir);
    const project = db.createProject("m-1", "主仓", dir, false);

    let mainThreadId = "";
    let mainBusy = true;
    let mainWaitingApproval = true;
    const mainTurnCalls: Array<{ threadId: string; text: string; creationSource?: string; createdBy?: string }> = [];
    const sideTurnCalls: Array<{ threadId: string; text: string }> = [];
    const parentMap = new Map<string, string>();

    const manager = new BotManager(db, bus, store, dir, {
      machineId: "m-1",
      getEntry: makeEntry,
      pickDefaultEntry: () => ({ entryId: "agy", modelId: "m-1" }),
      isThreadBusy: (tid) => Boolean(mainThreadId) && tid === mainThreadId && mainBusy,
      hasPendingApprovals: (tid) => Boolean(mainThreadId) && tid === mainThreadId && mainWaitingApproval,
      getParentThreadId: (tid) => parentMap.get(tid) ?? null,
      startThreadTurn: async ({ thread, text, creationSource, createdBy }) => {
        mainTurnCalls.push({ threadId: thread.threadId, text, creationSource, createdBy });
        return { runId: randomUUID() };
      },
      enqueueThreadTurn: async ({ threadId, text, creationSource, createdBy }) => {
        mainTurnCalls.push({ threadId, text, creationSource, createdBy });
        return { runId: randomUUID(), queued: true };
      },
      startSideChatTurn: async ({ thread, text }) => {
        sideTurnCalls.push({ threadId: thread.threadId, text });
        store.append({
          itemId: randomUUID(),
          threadId: thread.threadId,
          createdAt: new Date().toISOString(),
          type: "user",
          text,
        });
        store.append({
          itemId: randomUUID(),
          threadId: thread.threadId,
          createdAt: new Date().toISOString(),
          type: "assistant",
          status: "completed",
          text: "侧边回复：当前主线正在处理打包任务。",
        });
        return { runId: randomUUID(), queued: false };
      },
      spawnSubagentForMain: async ({ projectId, entryId, modelId, title, task, parentThreadId, bindingEpoch, onThreadCreated }) => {
        const sub = db.createThread(projectId, entryId, title, modelId ?? null, { originKind: "user", bindingEpoch: bindingEpoch ?? null });
        if (parentThreadId) parentMap.set(sub.threadId, parentThreadId);
        onThreadCreated?.(sub);
        store.append({
          itemId: randomUUID(),
          threadId: sub.threadId,
          createdAt: new Date().toISOString(),
          type: "assistant",
          status: "completed",
          text: `已执行侧边派活：${task}`,
        });
        return { thread: sub, runId: "side-sub-run-1" };
      },
      archiveThread: async () => {},
      runNativeCompact: async () => ({ ok: true, afterUsed: 1000, usageSize: 100_000 }),
    });
    manager.initDefaults(false);

    const bot = manager.create({
      name: "主仓 · 项目助手",
      mode: "persistent",
      entryId: "agy",
      projectId: project.projectId,
      recipeContent: "主助手固定配方",
    });
    const mainThread = (await manager.sendMessage(bot.botId, { requestId: randomUUID(), text: "执行长任务" })).thread;
    mainThreadId = mainThread.threadId;
    mainTurnCalls.length = 0;

    // 1. Send side-chat Q&A while main thread is busy & waiting approval:
    //    - creates isolated originKind="sidechat" thread (NOT bot, NOT room)
    //    - does NOT overwrite bot.activeThreadId
    //    - does NOT pollute main thread transcript or interrupt approval
    const sideRes = await manager.sideChatService.sendMessage(bot.botId, {
      requestId: randomUUID(),
      text: "现在主线卡在哪一步了？",
    });
    const sideThreadId = sideRes.state.threadId!;
    expect(sideThreadId).toBeTruthy();
    expect(sideThreadId).not.toBe(mainThread.threadId);
    const sideThread = db.thread(sideThreadId);
    expect(sideThread.originKind).toBe("sidechat");
    expect(sideThread.botId).toBeNull();
    expect(manager.get(bot.botId).activeThreadId).toBe(mainThread.threadId);
    expect(sideTurnCalls).toHaveLength(1);
    expect(mainTurnCalls).toHaveLength(0);
    expect(store.read(mainThread.threadId).some((i) => i.type === "user" && i.text.includes("卡在哪一步"))).toBe(false);

    // Side-chat settling MUST NOT trigger W2-1 wakeup on main bot.
    await manager.onThreadSettled(sideThread, "ok", { runId: sideRes.runId });
    expect(mainTurnCalls).toHaveLength(0);

    // 2. Side-chat CANNOT directly blind-overwrite memory.md via update_bot_memory,
    //    and instead merges factual deltas under lock preserving existing room conclusions.
    await manager.memoryStore.appendApprovedRoomConclusion(bot.botId, {
      roomId: "room-1",
      roundId: "round-1",
      roomTitle: "架构讨论组",
      approvedAt: "2027-01-01T10:00:00Z",
      conclusionMarkdown: "严守 SQLite 8 表红线",
    });
    const defs: import("../src/kernel/capabilityRegistry").CapabilityDefinition[] = [];
    registerBotMemoryCapabilities({ definitions: defs, store: manager.memoryStore, db });
    const reg = new CapabilityRegistry({ dataDir: dir });
    for (const d of defs) reg.register(d);

    await expect(
      reg.invoke(
        "update_bot_memory",
        { botId: bot.botId, content: "- 2027-01-02 覆盖测试（来源：侧边）" },
        { caller: "mcp", originThreadId: sideThreadId },
      ),
    ).rejects.toThrow(/侧边对话无权直接写入/);

    // Side-chat has zero direct write capability on memory.md; memory proposals are handed off to main bot only.
    expect("mergeMemoryDeltaForMain" in manager.sideChatService).toBe(false);
    expect("mergeMemoryDelta" in manager.memoryStore).toBe(false);
    expect(fs.existsSync(path.join(dir, "bots", "side-chat-state.json"))).toBe(false);
    const memBefore = manager.memoryStore.readMemory(bot.botId).content;
    await manager.sideChatService.sendMessage(bot.botId, {
      requestId: randomUUID(),
      text: "这个长期记一下：发布窗口延后到明天上午",
    });
    const memProposalMsg = store.read(sideThreadId).filter((i) => i.type === "user").at(-1)!;
    const memProposalHandoff = await manager.sideChatService.handoffChangeToMain(bot.botId, {
      kind: "memory_proposal",
      sourceMessageId: memProposalMsg.itemId,
    });
    expect(memProposalHandoff.status).toBe("deferred_for_approval");
    expect(memProposalHandoff.deferredForApproval).toBe(true);
    // memory.md itself MUST remain untouched until main bot reviews and writes as sole writer!
    expect(manager.memoryStore.readMemory(bot.botId).content).toBe(memBefore);

    // 3. B10: Mid-turn change handoff while main thread waits for approval:
    //    - reads back REAL user message from side-chat thread (rejects fabricated/unknown sourceMessageId!)
    //    - returns delivered:false, queued:true, deferredForApproval:true (preserves original approval)
    //    - flushes AUTOMATICALLY and EXACTLY ONCE when approval resolves, with relayed non-authorizing origin!
    await manager.sideChatService.sendMessage(bot.botId, {
      requestId: randomUUID(),
      text: "方向改了，先别发外网",
    });
    const sideUserMsgs = store.read(sideThreadId).filter((i) => i.type === "user");
    const realChangeMsg = sideUserMsgs[sideUserMsgs.length - 1]!;

    // Unknown/forged sourceMessageId must be rejected!
    await expect(
      manager.sideChatService.handoffChangeToMain(bot.botId, {
        originalText: "伪造原话",
        sourceMessageId: "forged-msg-id",
      }),
    ).rejects.toThrow(/sourceMessageId|未在当前侧边对话中找到/);

    const deferredChange = await manager.sideChatService.handoffChangeToMain(bot.botId, {
      originalText: "哪怕传入别的内容也会回读真实原话",
      sourceMessageId: realChangeMsg.itemId,
    });
    expect(deferredChange.delivered).toBe(false);
    expect(deferredChange.queued).toBe(true);
    expect(deferredChange.deferredForApproval).toBe(true);
    expect(deferredChange.status).toBe("deferred_for_approval");
    expect(mainTurnCalls).toHaveLength(0);
    expect(manager.sideChatService.listPendingHandoffs(bot.botId)).toHaveLength(2);

    // Once approval clears, flushing deferred handoffs delivers the EXACT original messages once!
    mainWaitingApproval = false;
    mainBusy = false;
    await manager.flushDeferredSideChatHandoffs(mainThread.threadId);
    expect(mainTurnCalls).toHaveLength(2);
    const changeTurn = mainTurnCalls.find((c) => c.text.includes("方向改了，先别发外网"))!;
    expect(changeTurn).toBeTruthy();
    expect(changeTurn.text).not.toContain("哪怕传入别的内容");
    expect(changeTurn.text).toContain(realChangeMsg.itemId);
    expect(changeTurn.creationSource).toBe("bot");
    expect(changeTurn.createdBy).toBe("relay:sidechat_handoff");
    expect(manager.sideChatService.listPendingHandoffs(bot.botId)).toHaveLength(0);

    // Verify userOriginPolicy classifies this handoff as relayed with canAuthorize=false (NEVER human_direct!).
    const origin = classifyUserTranscriptItem(
      {
        itemId: randomUUID(),
        threadId: mainThread.threadId,
        createdAt: new Date().toISOString(),
        type: "user",
        text: changeTurn.text,
        creationSource: changeTurn.creationSource as "bot",
        createdBy: changeTurn.createdBy,
      },
      { thread: mainThread, isLiveInboundTurn: true },
    );
    expect(origin?.kind).not.toBe("human_direct");
    expect(origin?.canAuthorize).toBe(false);

    // Replaying the same sourceMessageId must be deduplicated (0 extra deliveries).
    const replayChange = await manager.sideChatService.handoffChangeToMain(bot.botId, {
      sourceMessageId: realChangeMsg.itemId,
    });
    expect(replayChange.deduplicated).toBe(true);
    expect(mainTurnCalls).toHaveLength(2);

    // 4. B11: Side-chat delegates a new subagent bound to main bot with requestId replay protection -> 1 child, 1 receipt, 1 wakeup!
    mainTurnCalls.length = 0;
    const sharedReqId = randomUUID();
    const [d1, d2] = await Promise.all([
      manager.sideChatService.dispatchSubagentForMain(bot.botId, {
        title: "侧边顺手查日志",
        task: "检查最近错误日志",
        requestId: sharedReqId,
      }),
      manager.sideChatService.dispatchSubagentForMain(bot.botId, {
        title: "侧边顺手查日志",
        task: "检查最近错误日志",
        requestId: sharedReqId,
      }),
    ]);
    expect(d1.subagentThread.threadId).toBe(d2.subagentThread.threadId);
    expect(d1.ownerBotId).toBe(bot.botId);
    const receipts = store.read(mainThread.threadId).filter((i) => i.type === "assistant" && i.text.includes("[侧边对话派工回执]"));
    expect(receipts).toHaveLength(1);

    await manager.onThreadSettled(d1.subagentThread, "ok", { runId: d1.runId });
    expect(mainTurnCalls).toHaveLength(1);
    expect(mainTurnCalls[0]!.threadId).toBe(mainThread.threadId);
    expect(mainTurnCalls[0]!.createdBy).toBe("subagent_wakeup");

    // 5. Reset clears side-chat without touching main bot thread.
    const resetState = await manager.sideChatService.reset(bot.botId);
    expect(resetState.threadId).toBeNull();
    expect(resetState.messages).toHaveLength(0);
    expect(manager.get(bot.botId).activeThreadId).toBe(mainThread.threadId);
  });

  it("places SideChatToggle directly above TerminalToggle inside composer-side-actions with matching size-9 geometry", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const toggleSideChat = vi.fn();
    const toggleTerminal = vi.fn();
    const root = createRoot(host);

    await act(async () => {
      root.render(
        React.createElement(
          RightPanelContext.Provider,
          {
            value: {
              open: false,
              toggle: () => {},
              sideChatAvailable: true,
              sideChatOpen: false,
              toggleSideChat,
            },
          },
          React.createElement(ComposerWithSideAction, {
            composer: React.createElement("div", { "data-chat-composer": "1" }, "主输入框"),
            sideAction: React.createElement(
              React.Fragment,
              null,
              React.createElement(SideChatToggle, {}),
              React.createElement(TerminalToggle, { external: true, running: 0, toggle: toggleTerminal }),
            ),
          }),
        ),
      );
    });

    const sideCol = host.querySelector('[data-testid="composer-side-actions"]')!;
    const buttons = Array.from(sideCol.querySelectorAll("button"));
    expect(buttons.map((b) => b.getAttribute("data-testid"))).toEqual([
      "composer-side-chat-btn",
      "composer-external-terminal-btn",
    ]);
    // Both buttons share identical size-9 rounded-2xl geometry
    expect(buttons[0]!.className).toContain("size-9");
    expect(buttons[1]!.className).toContain("size-9");
    expect(buttons[0]!.className).toContain("rounded-2xl");
    expect(buttons[1]!.className).toContain("rounded-2xl");

    await act(async () => {
      buttons[0]!.click();
    });
    expect(toggleSideChat).toHaveBeenCalledTimes(1);

    await act(async () => root.unmount());
    host.remove();
  });

  it("B12/NB3: switching from Project A to Project B while B is slow clears A's messages immediately and never hands A's message to B", async () => {
    let resolveB!: (v: sideChatClient.SideChatState) => void;
    const bPromise = new Promise<sideChatClient.SideChatState>((r) => { resolveB = r; });

    const getSpy = vi.spyOn(sideChatClient, "getBotSideChatState").mockImplementation(async (_nodeId, botId) => {
      if (botId === "bot-a") {
        return {
          sessionId: "sess-a",
          botId: "bot-a",
          botName: "项目A助手",
          threadId: "t-side-a",
          running: false,
          mainThreadId: "t-main-a",
          mainThreadBusy: false,
          mainThreadWaitingApproval: false,
          messages: [{ itemId: "msg-a1", role: "user", text: "A 的机密原话", createdAt: "2027-01-02T00:00:00Z" }],
          error: null,
          updatedAt: "2027-01-02T00:00:00Z",
        };
      }
      return bPromise;
    });
    const handoffSpy = vi.spyOn(sideChatClient, "handoffSideChatChangeToMain").mockResolvedValue({
      delivered: true,
      queued: false,
      deferredForApproval: false,
      threadId: "t-main-b",
    });

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const node = { config: { nodeId: "local", label: "WSL", baseUrl: "http://127.0.0.1", token: "t", isLocal: true }, status: "online" as const };
    const botA = { botId: "bot-a", name: "项目A助手" } as BotRecord;
    const botB = { botId: "bot-b", name: "项目B助手" } as BotRecord;

    await act(async () => {
      root.render(React.createElement(SideChatPanel, { active: true, nodeId: "local", node, parentBot: botA, liveMainBusy: false }));
    });
    expect(host.textContent).toContain("A 的机密原话");

    // Switch to Project B while B's load is still pending: A's messages & handoff button MUST vanish immediately!
    await act(async () => {
      root.render(React.createElement(SideChatPanel, { active: true, nodeId: "local", node, parentBot: botB, liveMainBusy: true, liveMainWaitingApproval: false }));
    });
    expect(host.textContent).toContain("项目B助手");
    expect(host.textContent).toContain("主线运行中 · 并行零打断");
    expect(host.textContent).not.toContain("A 的机密原话");
    expect(host.querySelector('[data-testid="sidechat-handoff-btn-msg-a1"]')).toBeNull();
    expect(handoffSpy).not.toHaveBeenCalled();

    // Resolve B -> only B's message renders
    await act(async () => {
      resolveB({
        sessionId: "sess-b",
        botId: "bot-b",
        botName: "项目B助手",
        threadId: "t-side-b",
        running: false,
        mainThreadId: "t-main-b",
        mainThreadBusy: true,
        mainThreadWaitingApproval: false,
        messages: [{ itemId: "msg-b1", role: "user", text: "B 的原话", createdAt: "2027-01-02T00:01:00Z" }],
        error: null,
        updatedAt: "2027-01-02T00:01:00Z",
      });
      await Promise.resolve();
    });
    expect(host.textContent).toContain("B 的原话");
    expect(host.textContent).not.toContain("A 的机密原话");

    getSpy.mockRestore();
    handoffSpy.mockRestore();
    await act(async () => root.unmount());
    host.remove();
  });
});
