// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BotRecord, ProjectRecord, ThreadRecord } from "../src/shared/protocol";
import * as sideChatClient from "../src/renderer/store/sideChatClient";
import * as expertClient from "../src/renderer/store/expertClient";
import { SideChatPanel } from "../src/renderer/widgets/AppShell/SideChatPanel";
import { ExpertsPanel } from "../src/renderer/widgets/AppShell/ExpertsPanel";
import { AppRightCompanionDock } from "../src/renderer/widgets/AppShell/AppRightCompanionDock";
import { collectSubagentChildren } from "../src/renderer/widgets/AppShell/SubagentPanel";
import { deriveActiveExpertContext } from "../src/renderer/widgets/AppShell/expertHelpers";
import type { NodeView } from "../src/renderer/store/workbenchStore";

type BotWithEpoch = BotRecord & { bindingEpoch?: string | null };
type ThreadWithEpoch = ThreadRecord & { bindingEpoch?: string | null };

const cleanups: (() => void)[] = [];

beforeEach(() => {
  sideChatClient.clearAllSideChatDrafts();
  localStorage.clear();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  cleanups.splice(0).reverse().forEach((fn) => fn());
  document.body.innerHTML = "";
});

async function render(element: React.ReactElement) {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(element);
  });
  const rerender = async (next: React.ReactElement) => {
    await act(async () => {
      root.render(next);
    });
  };
  const unmount = async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
  };
  cleanups.push(() => {
    act(() => root.unmount());
    host.remove();
  });
  return { host, rerender, unmount };
}

function setTextareaValue(el: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  setter.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

const TS = "2027-01-02T08:00:00.000Z";

function makeProject(overrides: Partial<ProjectRecord> = {}): ProjectRecord {
  return {
    projectId: "proj-a",
    machineId: "m1",
    name: "方块战车超长项目名称测试项目",
    cwd: "/tmp/proj-a",
    isSystem: false,
    archived: false,
    createdAt: TS,
    updatedAt: TS,
    ...overrides,
  };
}

function makeBot(overrides: Partial<BotWithEpoch> = {}): BotWithEpoch {
  return {
    botId: "bot-a",
    name: "主项目助手",
    mode: "persistent",
    entryId: "agy",
    modelId: "gemini-4-neon-high",
    projectId: "proj-a",
    recipeFile: "recipes/bot-a.md",
    allowedCommands: [],
    maxNativeCompacts: 2,
    nativeCompactCount: 0,
    compactTriggerRatio: 0.5,
    postCompactRolloverRatio: 0.5,
    fallbackRolloverRatio: 0.55,
    activeThreadId: "t-main-a",
    previousThreadId: null,
    status: "idle",
    lastError: null,
    createdAt: TS,
    updatedAt: TS,
    ...overrides,
  };
}

function makeThread(overrides: Partial<ThreadWithEpoch> = {}): ThreadWithEpoch {
  return {
    threadId: "t-main-a",
    projectId: "proj-a",
    entryId: "agy",
    modelId: "gemini-4-neon-high",
    title: "主项目助手",
    originKind: "bot",
    originId: "bot-a",
    botId: "bot-a",
    queuedCount: 0,
    status: "idle",
    archived: false,
    lastActivityAt: TS,
    createdAt: TS,
    updatedAt: TS,
    parentThreadId: null,
    previousThreadId: null,
    ...overrides,
  };
}

function makeNode(opts: {
  nodeId?: string;
  status?: NodeView["status"];
  projects?: ProjectRecord[];
  threads?: ThreadRecord[];
  bots?: BotRecord[];
  pendingApprovals?: Array<{ approvalId: string; threadId: string }>;
  withoutSnapshot?: boolean;
} = {}): NodeView {
  const nodeId = opts.nodeId ?? "local";
  return {
    config: { nodeId, label: "本机", baseUrl: "http://127.0.0.1:4201", token: "t", isLocal: true },
    status: opts.status ?? "online",
    snapshot: opts.withoutSnapshot
      ? undefined
      : ({
          epoch: "e1",
          seq: 1,
          machine: { machineId: "m1", name: "本机", hostname: "local", displayName: "本机", osKind: "linux" },
          settings: {},
          projects: opts.projects ?? [makeProject()],
          threads: opts.threads ?? [makeThread()],
          entries: [],
          terminals: [],
          pendingApprovals: opts.pendingApprovals ?? [],
          tools: [],
          schedules: [],
          bots: opts.bots ?? [makeBot()],
          touchedFilesByThread: {},
        } as unknown as NodeView["snapshot"]),
  } as NodeView;
}

function makeSideChatState(overrides: Partial<sideChatClient.SideChatState> = {}): sideChatClient.SideChatState {
  return {
    sessionId: "sess-1",
    botId: "bot-a",
    botName: "主项目助手",
    projectId: "proj-a",
    projectName: "方块战车超长项目名称测试项目",
    bindingEpoch: "ep-1",
    threadId: "t-side-1",
    running: false,
    mainThreadId: "t-main-a",
    mainThreadBusy: false,
    mainThreadWaitingApproval: false,
    mainThreadStatus: "idle",
    mainThreadError: null,
    messages: [],
    error: null,
    updatedAt: TS,
    ...overrides,
  };
}

describe("v0.3.28 Line E2: frontend side-chat, experts, dock & subagent real-state fixes", () => {
  it("1. SideChatPanel displays target project + bot and distinguishes all 7 real statuses (never masks missing/error/offline as idle)", async () => {
    const bot = makeBot({ bindingEpoch: "ep-1" });
    const nodeOnline = makeNode({ bots: [bot] });

    // (a) Failed load with no liveMainStatus -> MUST show "unknown", NEVER "idle"
    const getSpy = vi.spyOn(sideChatClient, "getBotSideChatState").mockRejectedValueOnce(new Error("timeout"));
    const { host, rerender } = await render(
      <SideChatPanel
        active={true}
        nodeId="local"
        node={nodeOnline}
        parentBot={bot}
        projectName="方块战车超长项目名称测试项目"
      />,
    );
    expect(host.querySelector('[data-testid="sidechat-target-project"]')?.textContent).toContain("方块战车超长项目名称测试项目");
    expect(host.querySelector('[data-testid="sidechat-target-bot"]')?.textContent).toContain("主项目助手");
    const statusEl = host.querySelector('[data-testid="sidechat-main-status"]')!;
    expect(statusEl.getAttribute("data-status")).toBe("unknown");
    expect(statusEl.textContent).toContain("主线状态未知");
    expect(host.textContent).not.toContain("主线待命");
    expect(host.querySelector('[data-testid="sidechat-retry-load-btn"]')).toBeTruthy();

    // (b) Error status from server shows error badge + error summary banner
    getSpy.mockResolvedValueOnce(
      makeSideChatState({ mainThreadStatus: "error", mainThreadError: "模型接口返回 503 过载" }),
    );
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="sidechat-retry-load-btn"]')!.click();
    });
    expect(host.querySelector('[data-testid="sidechat-main-status"]')?.getAttribute("data-status")).toBe("error");
    expect(host.querySelector('[data-testid="sidechat-main-error"]')?.textContent).toContain("模型接口返回 503 过载");

    // (c) Maintaining status
    await rerender(
      <SideChatPanel
        active={true}
        nodeId="local"
        node={nodeOnline}
        parentBot={bot}
        projectName="方块战车超长项目名称测试项目"
        liveMainStatus="maintaining"
      />,
    );
    expect(host.querySelector('[data-testid="sidechat-main-status"]')?.getAttribute("data-status")).toBe("maintaining");
    expect(host.querySelector('[data-testid="sidechat-main-status"]')?.textContent).toContain("换窗维护");

    // (d) Offline node shows offline status + banner (never idle!)
    const nodeOffline = makeNode({ status: "offline", withoutSnapshot: true });
    await rerender(
      <SideChatPanel
        active={true}
        nodeId="local"
        node={nodeOffline}
        parentBot={bot}
        projectName="方块战车超长项目名称测试项目"
      />,
    );
    expect(host.querySelector('[data-testid="sidechat-main-status"]')?.getAttribute("data-status")).toBe("offline");
    expect(host.querySelector('[data-testid="sidechat-offline-banner"]')).toBeTruthy();
  });

  it("1b. AppRightCompanionDock never coerces missing snapshot or missing mainTh to false/idle and passes projectName", async () => {
    vi.spyOn(sideChatClient, "getBotSideChatState").mockRejectedValue(new Error("still loading"));
    const botWithMissingThread = makeBot({
      botId: "bot-a",
      projectId: "proj-a",
      activeThreadId: "t-missing-from-snap",
      status: "idle",
      bindingEpoch: "ep-1",
    });
    const nodeMissingMainTh = makeNode({
      projects: [makeProject({ projectId: "proj-a", name: "抖音电商带货" })],
      threads: [], // activeThreadId not in snapshot!
      bots: [botWithMissingThread],
    });
    const ctx = deriveActiveExpertContext({
      nodes: { local: nodeMissingMainTh },
      node: nodeMissingMainTh,
      draftBotChat: { nodeId: "local", botId: "bot-a" },
    });
    expect(ctx.projectName).toBe("抖音电商带货");

    const { host } = await render(
      <AppRightCompanionDock
        rightDockVisible={true}
        windowsDesktop={false}
        rightWidth={{ width: 320, dragging: false, handleProps: {} } as never}
        rightOpen={true}
        showingRoomDock={false}
        floatingCollapsed={true}
        runningCount={0}
        p0Summary={{ total: 0, approvals: 0, threadErrors: 0, gavels: 0, renewals: 0, items: [] } as never}
        activeThreadInfo={undefined}
        onFloatingCollapsedChange={() => {}}
        onJumpP0={() => {}}
        onOpenUsage={() => {}}
        setRoomDockHost={() => {}}
        shownMode="sidechat"
        setRightOpen={() => {}}
        visitedModes={new Set(["sidechat"])}
        nodes={{ local: nodeMissingMainTh }}
        node={nodeMissingMainTh}
        showingBot={false}
        draftActive={true}
        onOpenBots={() => {}}
        onManageWorkflows={() => {}}
        onOpenThread={() => {}}
        activeExpertContext={ctx}
      />,
    );

    expect(host.querySelector('[data-testid="sidechat-target-project"]')?.textContent).toContain("抖音电商带货");
    // Missing mainTh + failed fetch MUST be "unknown", NEVER masked as "idle"!
    expect(host.querySelector('[data-testid="sidechat-main-status"]')?.getAttribute("data-status")).toBe("unknown");
  });

  it("2. Drafts persist across unmount/bot switch and isolate strictly by nodeId/projectId/botId/bindingEpoch", async () => {
    vi.spyOn(sideChatClient, "getBotSideChatState").mockImplementation(async (_nodeId, botId) =>
      makeSideChatState({ botId, botName: botId }),
    );
    const node = makeNode();
    const botA1 = makeBot({ botId: "bot-1", projectId: "proj-a", bindingEpoch: "ep-1" });
    const botB = makeBot({ botId: "bot-2", name: "助手B", projectId: "proj-b", bindingEpoch: "ep-b" });

    const { host, rerender, unmount } = await render(
      <SideChatPanel active={true} nodeId="local" node={node} parentBot={botA1} />,
    );
    const input = host.querySelector<HTMLTextAreaElement>('[data-testid="sidechat-input"]')!;
    await act(async () => setTextareaValue(input, "甲项目未发草稿"));
    expect(input.value).toBe("甲项目未发草稿");

    // Switch to Bot B -> empty draft
    await rerender(<SideChatPanel active={true} nodeId="local" node={node} parentBot={botB} />);
    expect(host.querySelector<HTMLTextAreaElement>('[data-testid="sidechat-input"]')!.value).toBe("");

    // Unmount completely (panel closed) & remount Bot A (same project & epoch) -> draft survives!
    await unmount();
    const mounted2 = await render(<SideChatPanel active={true} nodeId="local" node={node} parentBot={botA1} />);
    expect(mounted2.host.querySelector<HTMLTextAreaElement>('[data-testid="sidechat-input"]')!.value).toBe("甲项目未发草稿");

    // Rebind SAME botId to Project B -> isolated (empty)!
    const botReboundB = makeBot({ botId: "bot-1", projectId: "proj-b", bindingEpoch: "ep-2" });
    await mounted2.rerender(<SideChatPanel active={true} nodeId="local" node={node} parentBot={botReboundB} />);
    expect(mounted2.host.querySelector<HTMLTextAreaElement>('[data-testid="sidechat-input"]')!.value).toBe("");

    // Rebind SAME botId back to Project A with NEW bindingEpoch (A -> B -> A) -> STILL isolated!
    const botReboundA2 = makeBot({ botId: "bot-1", projectId: "proj-a", bindingEpoch: "ep-3" });
    await mounted2.rerender(<SideChatPanel active={true} nodeId="local" node={node} parentBot={botReboundA2} />);
    expect(mounted2.host.querySelector<HTMLTextAreaElement>('[data-testid="sidechat-input"]')!.value).toBe("");
  });

  it("3. Separates read/write seq, caps in-flight reads to 1 during slow (>1.5s) running polls, clears input on send, and supports send retry", async () => {
    vi.useFakeTimers();
    const bot = makeBot({ bindingEpoch: "ep-1" });
    const node = makeNode({ bots: [bot] });

    let inFlightReads = 0;
    let maxConcurrentReads = 0;
    const pendingResolvers: Array<(s: sideChatClient.SideChatState) => void> = [];
    const abortedSignals: AbortSignal[] = [];

    vi.spyOn(sideChatClient, "getBotSideChatState").mockImplementation((_nodeId, _botId, signal) => {
      inFlightReads += 1;
      maxConcurrentReads = Math.max(maxConcurrentReads, inFlightReads);
      return new Promise<sideChatClient.SideChatState>((resolve, reject) => {
        if (signal) {
          signal.addEventListener("abort", () => {
            abortedSignals.push(signal);
            inFlightReads -= 1;
            const err = new Error("aborted");
            err.name = "AbortError";
            reject(err);
          });
        }
        pendingResolvers.push((val) => {
          inFlightReads -= 1;
          resolve(val);
        });
      });
    });

    const sendSpy = vi.spyOn(sideChatClient, "sendBotSideChatMessage");

    const { host } = await render(<SideChatPanel active={true} nodeId="local" node={node} parentBot={bot} />);
    expect(pendingResolvers).toHaveLength(1);

    // Resolve initial load with running=true
    await act(async () => {
      pendingResolvers.shift()!(makeSideChatState({ running: true }));
      await Promise.resolve();
    });

    // Advance 1500ms -> 1 serial poll starts; advance another 3000ms while slow response is STILL pending -> STILL max 1 in flight!
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(inFlightReads).toBe(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3500);
    });
    expect(inFlightReads).toBe(1);
    expect(maxConcurrentReads).toBe(1);

    // Resolve the slow poll with running=false -> now stop polling & test send failure + retry + send while read in flight!
    await act(async () => {
      pendingResolvers.shift()!(makeSideChatState({ running: false }));
      await Promise.resolve();
    });

    // First send fails -> draft MUST stay intact + retry button appears
    sendSpy.mockRejectedValueOnce(new Error("网络抖动"));
    const input = host.querySelector<HTMLTextAreaElement>('[data-testid="sidechat-input"]')!;
    await act(async () => setTextareaValue(input, "查一下构建状态"));
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="sidechat-send-btn"]')!.click();
      await Promise.resolve();
    });
    expect(input.value).toBe("查一下构建状态");
    expect(host.querySelector('[data-testid="sidechat-retry-send-btn"]')).toBeTruthy();

    // Retry succeeds even if a background read happens concurrently -> draft MUST clear!
    let resolveSend!: (v: Awaited<ReturnType<typeof sideChatClient.sendBotSideChatMessage>>) => void;
    sendSpy.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolveSend = r;
        }),
    );
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="sidechat-retry-send-btn"]')!.click();
      await Promise.resolve();
    });
    await act(async () => {
      resolveSend({
        runId: "run-1",
        queued: false,
        state: makeSideChatState({
          running: true,
          messages: [{ itemId: "u-1", role: "user", text: "查一下构建状态", createdAt: TS }],
        }),
      });
      await Promise.resolve();
    });
    expect(host.querySelector<HTMLTextAreaElement>('[data-testid="sidechat-input"]')!.value).toBe("");
    expect(host.textContent).toContain("查一下构建状态");
  });

  it("4. Handoff receipts honestly show all 5 statuses and NEVER report delivered when delivered=false && queued=false", async () => {
    const bot = makeBot({ bindingEpoch: "ep-1" });
    const node = makeNode({ bots: [bot] });
    vi.spyOn(sideChatClient, "getBotSideChatState").mockResolvedValue(
      makeSideChatState({
        messages: [
          { itemId: "m1", role: "user", text: "先别发外网", createdAt: TS },
          { itemId: "m2", role: "user", text: "改发测试群", createdAt: TS },
          { itemId: "m3", role: "user", text: "跳过第三步", createdAt: TS },
          { itemId: "m4", role: "user", text: "直接合并", createdAt: TS },
          { itemId: "m5", role: "user", text: "撤回发布", createdAt: TS },
        ],
      }),
    );

    const handoffSpy = vi.spyOn(sideChatClient, "handoffSideChatChangeToMain");
    const { host } = await render(<SideChatPanel active={true} nodeId="local" node={node} parentBot={bot} />);

    // m1: delivered=false, queued=false, deferredForApproval=false (no status) -> MUST show undelivered + Retry button!
    handoffSpy.mockResolvedValueOnce({
      delivered: false,
      queued: false,
      deferredForApproval: false,
      threadId: null,
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="sidechat-handoff-btn-m1"]')!.click();
    });
    const m1Status = host.querySelector('[data-testid="sidechat-handoff-status-m1"]')!;
    expect(m1Status.getAttribute("data-handoff-status")).toBe("undelivered");
    expect(m1Status.textContent).toContain("未送到，可重试");
    expect(m1Status.textContent).not.toContain("已转交");
    const retryBtn = host.querySelector<HTMLButtonElement>('[data-testid="sidechat-handoff-retry-m1"]');
    expect(retryBtn).toBeTruthy();

    // Retry m1 -> succeeds as deferred_for_approval
    handoffSpy.mockResolvedValueOnce({
      delivered: false,
      queued: true,
      deferredForApproval: true,
      status: "deferred_for_approval",
      threadId: "t-main-a",
    });
    await act(async () => {
      retryBtn!.click();
    });
    const m1DeferredText = host.querySelector('[data-testid="sidechat-handoff-status-m1"]')?.textContent ?? "";
    expect(m1DeferredText).toContain("等待主助手接手（保留原审批）");
    expect(m1DeferredText).not.toContain("已暂缓后续");

    // m2: queued
    handoffSpy.mockResolvedValueOnce({
      delivered: false,
      queued: true,
      deferredForApproval: false,
      status: "queued",
      threadId: "t-main-a",
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="sidechat-handoff-btn-m2"]')!.click();
    });
    expect(host.querySelector('[data-testid="sidechat-handoff-status-m2"]')?.textContent).toContain("已排队等主窗接手");

    // m3: delivered
    handoffSpy.mockResolvedValueOnce({
      delivered: true,
      queued: false,
      deferredForApproval: false,
      status: "delivered",
      threadId: "t-main-a",
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="sidechat-handoff-btn-m3"]')!.click();
    });
    expect(host.querySelector('[data-testid="sidechat-handoff-status-m3"]')?.textContent).toContain("已送达主助手");

    // m4: already_executed
    handoffSpy.mockResolvedValueOnce({
      delivered: false,
      queued: false,
      deferredForApproval: false,
      status: "already_executed",
      reason: "发布步骤已完成",
      threadId: "t-main-a",
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="sidechat-handoff-btn-m4"]')!.click();
    });
    const m4Status = host.querySelector('[data-testid="sidechat-handoff-status-m4"]')!;
    expect(m4Status.getAttribute("data-handoff-status")).toBe("already_executed");
    expect(m4Status.textContent).toContain("已执行，未能拦住");
    expect(m4Status.textContent).toContain("发布步骤已完成");
  });

  it("5. ExpertsPanel displays project ownership, filters by projectId/bindingEpoch, and immediately reflects expert additions/deletions without clinging to stale array", async () => {
    const parent = makeBot({ botId: "bot-a", projectId: "proj-a", bindingEpoch: "ep-2" });
    const expValid = makeBot({
      botId: "exp-1",
      name: "审片专家",
      parentBotId: "bot-a",
      projectId: "proj-a",
      bindingEpoch: "ep-2",
      updatedAt: "2027-01-02T08:01:00.000Z",
    });
    const expWrongProject = makeBot({
      botId: "exp-wrong-proj",
      name: "旧项目专家",
      parentBotId: "bot-a",
      projectId: "proj-old",
      bindingEpoch: "ep-1",
    });
    const expWrongEpoch = makeBot({
      botId: "exp-wrong-ep",
      name: "旧届次专家",
      parentBotId: "bot-a",
      projectId: "proj-a",
      bindingEpoch: "ep-1",
    });
    const expAdded = makeBot({
      botId: "exp-2",
      name: "数据分析专家",
      parentBotId: "bot-a",
      projectId: "proj-a",
      bindingEpoch: "ep-2",
      updatedAt: "2027-01-02T08:02:00.000Z",
    });

    const node1 = makeNode({
      projects: [makeProject({ projectId: "proj-a", name: "个人 IP 剧场" })],
      bots: [parent, expValid, expWrongProject, expWrongEpoch],
    });
    const ctx1 = deriveActiveExpertContext({
      nodes: { local: node1 },
      node: node1,
      draftBotChat: { nodeId: "local", botId: "bot-a" },
    });
    expect(ctx1.experts.map((e) => e.botId)).toEqual(["exp-1"]);
    expect(ctx1.projectName).toBe("个人 IP 剧场");

    const overviewSpy = vi.spyOn(expertClient, "getBotExpertsOverview").mockResolvedValue({
      parentBot: parent,
      experts: [expValid, expWrongProject, expWrongEpoch],
      proposals: [
        {
          proposalId: "p-valid",
          parentBotId: "bot-a",
          parentBotName: parent.name,
          projectId: "proj-a",
          name: "字幕质检专家",
          role: "字幕核对",
          responsibilities: "核对错别字",
          rationale: "每期都需要",
          entryId: "agy",
          status: "pending",
          createdAt: TS,
        },
        {
          proposalId: "p-other-proj",
          parentBotId: "bot-a",
          parentBotName: parent.name,
          projectId: "proj-old",
          name: "串项目幽灵提议",
          role: "不应显示",
          responsibilities: "不应显示",
          rationale: "旧项目",
          entryId: "agy",
          status: "pending",
          createdAt: TS,
        },
      ],
    });

    const { host, rerender } = await render(
      <ExpertsPanel
        active={true}
        nodeId="local"
        node={node1}
        parentBot={parent}
        projectName="个人 IP 剧场"
        fallbackExperts={ctx1.experts}
        onOpenThread={() => {}}
      />,
    );

    expect(host.querySelector('[data-testid="experts-target-project"]')?.textContent).toContain("个人 IP 剧场");
    expect(host.querySelector('[data-testid="experts-target-bot"]')?.textContent).toContain("主项目助手");
    expect(host.querySelector('[data-testid="expert-card-exp-1"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="expert-card-exp-wrong-proj"]')).toBeNull();
    expect(host.querySelector('[data-testid="expert-card-exp-wrong-ep"]')).toBeNull();
    expect(host.querySelector('[data-testid="expert-proposal-card-p-valid"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="expert-proposal-card-p-other-proj"]')).toBeNull();

    // Now snapshot adds exp-2 -> MUST appear immediately and trigger refresh!
    overviewSpy.mockResolvedValueOnce({
      parentBot: parent,
      experts: [expValid, expAdded],
      proposals: [],
    });
    const node2 = makeNode({
      projects: [makeProject({ projectId: "proj-a", name: "个人 IP 剧场" })],
      bots: [parent, expValid, expAdded],
    });
    await rerender(
      <ExpertsPanel
        active={true}
        nodeId="local"
        node={node2}
        parentBot={parent}
        projectName="个人 IP 剧场"
        fallbackExperts={[expValid, expAdded]}
        onOpenThread={() => {}}
      />,
    );
    expect(host.querySelector('[data-testid="expert-card-exp-2"]')).toBeTruthy();

    // Now snapshot deletes ALL experts -> MUST immediately clear (never cling to old non-empty array)!
    overviewSpy.mockResolvedValueOnce({
      parentBot: parent,
      experts: [],
      proposals: [],
    });
    const nodeEmpty = makeNode({
      projects: [makeProject({ projectId: "proj-a", name: "个人 IP 剧场" })],
      bots: [parent],
    });
    await rerender(
      <ExpertsPanel
        active={true}
        nodeId="local"
        node={nodeEmpty}
        parentBot={parent}
        projectName="个人 IP 剧场"
        fallbackExperts={[]}
        onOpenThread={() => {}}
      />,
    );
    expect(host.querySelector('[data-testid="expert-card-exp-1"]')).toBeNull();
    expect(host.querySelector('[data-testid="expert-card-exp-2"]')).toBeNull();
    expect(host.textContent).toContain("暂无常驻专家");
  });

  it("6. collectSubagentChildren strictly isolates rebinds (A->B and A->B->A) via bindingEpoch/previousThreadId while keeping same-binding rollovers and excluding experts", () => {
    const projA = makeProject({ projectId: "proj-a", name: "甲项目" });
    const projB = makeProject({ projectId: "proj-b", name: "乙项目" });

    // Scenario A: Rebind A -> B (legacy threads without bindingEpoch)
    const archivedA = makeThread({
      threadId: "t-a-1",
      botId: "bot-shared",
      projectId: "proj-a",
      archived: true,
      lastActivityAt: "2027-01-02T07:00:00.000Z",
    });
    const subA = makeThread({
      threadId: "t-sub-a",
      projectId: "proj-a",
      originKind: "user",
      botId: undefined,
      parentThreadId: "t-a-1",
      status: "running",
      lastActivityAt: "2027-01-02T07:05:00.000Z",
    });
    const expertA = makeThread({
      threadId: "t-exp-a",
      projectId: "proj-a",
      originKind: "bot",
      botId: "exp-1",
      parentThreadId: "t-a-1",
      status: "running",
      lastActivityAt: "2027-01-02T07:06:00.000Z",
    });
    const currentB = makeThread({
      threadId: "t-b-1",
      botId: "bot-shared",
      projectId: "proj-b",
      archived: false,
      previousThreadId: "t-a-1", // even if stale previousThreadId points to proj-a, project mismatch stops climb!
      lastActivityAt: "2027-01-02T08:00:00.000Z",
    });

    expect(
      collectSubagentChildren(currentB, [archivedA, subA, expertA, currentB], [projA, projB]).map((t) => t.threadId),
    ).toEqual([]);

    // Scenario B: Rebind A -> B -> A with bindingEpoch ("ep-1" vs "ep-3") -> old A subagent MUST NOT leak into new A!
    const archivedA_ep1 = makeThread({
      threadId: "t-a-ep1",
      botId: "bot-shared",
      projectId: "proj-a",
      bindingEpoch: "ep-1",
      archived: true,
    });
    const subA_ep1 = makeThread({
      threadId: "t-sub-a-ep1",
      projectId: "proj-a",
      originKind: "user",
      botId: undefined,
      parentThreadId: "t-a-ep1",
      status: "running",
    });
    const archivedA_ep3_prev = makeThread({
      threadId: "t-a-ep3-1",
      botId: "bot-shared",
      projectId: "proj-a",
      bindingEpoch: "ep-3",
      archived: true,
    });
    const subA_ep3_rollover = makeThread({
      threadId: "t-sub-a-ep3-rollover",
      projectId: "proj-a",
      originKind: "user",
      botId: undefined,
      parentThreadId: "t-a-ep3-1",
      status: "running",
    });
    const expertA_ep3 = makeThread({
      threadId: "t-exp-a-ep3",
      projectId: "proj-a",
      originKind: "bot",
      botId: "exp-3",
      parentThreadId: "t-a-ep3-1",
      status: "running",
    });
    const currentA_ep3 = makeThread({
      threadId: "t-a-ep3-2",
      botId: "bot-shared",
      projectId: "proj-a",
      bindingEpoch: "ep-3",
      previousThreadId: "t-a-ep3-1",
      archived: false,
    });

    expect(
      collectSubagentChildren(
        currentA_ep3,
        [archivedA_ep1, subA_ep1, archivedA_ep3_prev, subA_ep3_rollover, expertA_ep3, currentA_ep3],
        [projA, projB],
      ).map((t) => t.threadId),
    ).toEqual(["t-sub-a-ep3-rollover"]);
  });

  it("3b. Scope switch aborts in-flight read and node reconnect (offline -> online) triggers automatic refresh", async () => {
    const botA = makeBot({ botId: "bot-a", projectId: "proj-a", bindingEpoch: "ep-1" });
    const botB = makeBot({ botId: "bot-b", name: "助手B", projectId: "proj-b", bindingEpoch: "ep-2" });
    const nodeOnline = makeNode({ bots: [botA, botB] });
    const nodeOffline = makeNode({ status: "offline", withoutSnapshot: true });

    let capturedSignalA: AbortSignal | undefined;
    let callCount = 0;
    vi.spyOn(sideChatClient, "getBotSideChatState").mockImplementation((_nodeId, botId, signal) => {
      callCount += 1;
      if (botId === "bot-a" && callCount === 1) {
        capturedSignalA = signal;
        return new Promise<sideChatClient.SideChatState>((_resolve, reject) => {
          signal?.addEventListener("abort", () => {
            const err = new Error("aborted");
            err.name = "AbortError";
            reject(err);
          });
        });
      }
      return Promise.resolve(makeSideChatState({ botId, projectId: botId === "bot-b" ? "proj-b" : "proj-a", bindingEpoch: botId === "bot-b" ? "ep-2" : "ep-1", mainThreadStatus: "idle" }));
    });

    const { host, rerender } = await render(
      <SideChatPanel active={true} nodeId="local" node={nodeOnline} parentBot={botA} />,
    );
    expect(capturedSignalA).toBeTruthy();
    expect(capturedSignalA!.aborted).toBe(false);

    // Switch scope to Bot B -> in-flight read for Bot A MUST be aborted!
    await rerender(<SideChatPanel active={true} nodeId="local" node={nodeOnline} parentBot={botB} />);
    expect(capturedSignalA!.aborted).toBe(true);
    expect(host.querySelector('[data-testid="sidechat-main-status"]')?.getAttribute("data-status")).toBe("idle");

    // Go offline -> status becomes offline
    const callsBeforeOffline = callCount;
    await rerender(<SideChatPanel active={true} nodeId="local" node={nodeOffline} parentBot={botB} />);
    expect(host.querySelector('[data-testid="sidechat-main-status"]')?.getAttribute("data-status")).toBe("offline");
    expect(callCount).toBe(callsBeforeOffline);

    // Reconnect online -> triggers automatic refresh!
    await rerender(<SideChatPanel active={true} nodeId="local" node={nodeOnline} parentBot={botB} />);
    expect(callCount).toBeGreaterThan(callsBeforeOffline);
    expect(host.querySelector('[data-testid="sidechat-main-status"]')?.getAttribute("data-status")).toBe("idle");
  });

  it("4b. Reloading SideChatState syncs backend handoffReceipts and restores undelivered retry button; mutations carry expectedBindingEpoch", async () => {
    const bot = makeBot({ bindingEpoch: "rebind-epoch-9" });
    const node = makeNode({ bots: [bot] });
    const getSpy = vi.spyOn(sideChatClient, "getBotSideChatState").mockResolvedValueOnce(
      makeSideChatState({
        bindingEpoch: "rebind-epoch-9",
        messages: [{ itemId: "m-drop", role: "user", text: "甲单先别发", createdAt: TS }],
        handoffReceipts: {
          "m-drop": { status: "queued", updatedAt: TS },
        },
      }),
    );

    const { host, rerender } = await render(
      <SideChatPanel active={true} nodeId="local" node={node} parentBot={bot} liveMainSignal="s1" />,
    );
    expect(host.querySelector('[data-testid="sidechat-handoff-status-m-drop"]')?.getAttribute("data-handoff-status")).toBe("queued");
    expect(host.querySelector('[data-testid="sidechat-handoff-retry-m-drop"]')).toBeNull();

    // Backend transitions handoff to undelivered after parent failure -> refresh restores red undelivered badge + retry button!
    getSpy.mockResolvedValueOnce(
      makeSideChatState({
        bindingEpoch: "rebind-epoch-9",
        messages: [{ itemId: "m-drop", role: "user", text: "甲单先别发", createdAt: TS }],
        handoffReceipts: {
          "m-drop": { status: "undelivered", updatedAt: "2027-01-02T08:05:00.000Z" },
        },
      }),
    );
    await rerender(
      <SideChatPanel active={true} nodeId="local" node={node} parentBot={bot} liveMainSignal="s2" />,
    );
    const statusAfter = host.querySelector('[data-testid="sidechat-handoff-status-m-drop"]')!;
    expect(statusAfter.getAttribute("data-handoff-status")).toBe("undelivered");
    expect(statusAfter.textContent).toContain("未送到，可重试");
    const retryBtn = host.querySelector<HTMLButtonElement>('[data-testid="sidechat-handoff-retry-m-drop"]');
    expect(retryBtn).toBeTruthy();

    // Clicking retry handoff, sending message, and resetting MUST include expectedBindingEpoch!
    const handoffSpy = vi.spyOn(sideChatClient, "handoffSideChatChangeToMain").mockResolvedValueOnce({
      delivered: true,
      queued: false,
      deferredForApproval: false,
      status: "delivered",
      threadId: "t-main-a",
    });
    await act(async () => {
      retryBtn!.click();
    });
    expect(handoffSpy).toHaveBeenCalledWith(
      "local",
      bot.botId,
      expect.objectContaining({
        sourceMessageId: "m-drop",
        expectedBindingEpoch: "rebind-epoch-9",
      }),
    );

    const sendSpy = vi.spyOn(sideChatClient, "sendBotSideChatMessage").mockResolvedValueOnce({
      runId: "r-ep",
      queued: false,
      state: makeSideChatState({ bindingEpoch: "rebind-epoch-9" }),
    });
    const input = host.querySelector<HTMLTextAreaElement>('[data-testid="sidechat-input"]')!;
    await act(async () => setTextareaValue(input, "确认一下"));
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="sidechat-send-btn"]')!.click();
    });
    expect(sendSpy).toHaveBeenCalledWith(
      "local",
      bot.botId,
      expect.objectContaining({ text: "确认一下", expectedBindingEpoch: "rebind-epoch-9" }),
    );

    const resetSpy = vi.spyOn(sideChatClient, "resetBotSideChat").mockResolvedValueOnce(
      makeSideChatState({ bindingEpoch: "rebind-epoch-9", messages: [], handoffReceipts: {} }),
    );
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="sidechat-reset-btn"]')!.click();
    });
    expect(resetSpy).toHaveBeenCalledWith("local", bot.botId, { expectedBindingEpoch: "rebind-epoch-9" });
  });
});
