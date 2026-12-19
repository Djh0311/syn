// @vitest-environment happy-dom
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import * as P from "../src/shared/protocol";
import type { ProjectHarnessPlanResolution } from "../src/shared/contracts/projectHarnessPlan";
import type { ProjectHarnessVerifyState } from "../src/shared/contracts/projectHarnessVerify";
import type { DiscussionRoomDetailResponse } from "../src/shared/contracts/rooms";
import { RemoteKernelClient } from "../src/shared/remoteClient";
import {
  normalizeCanonicalDiscussionRef as backendNormalizeCanonicalDiscussionRef,
  parseProjectIdeaBox,
  resolveProjectHarnessPlan,
} from "../src/kernel/harness/projectPlanReader";
import {
  promoteIdeaToTodo,
  syncRoomConclusionsToProjectHarness,
} from "../src/kernel/harness/projectPlanWriter";
import { isDecisionReceiptActiveForTodo } from "../src/kernel/memory/decisionCoordinator";
import {
  matchesOverviewProjectAlias,
  mergeProjectAwaitingDecisions,
  parseOverviewAwaitingEntries,
  resolveProjectOverviewAwaitingDecisions,
  resolveProjectOverviewAwaitingState,
  restoreOverviewAwaitingClause,
} from "../src/kernel/memory/overviewDecisions";
import { EventBus } from "../src/kernel/eventBus";
import { exportRoomConclusion } from "../src/kernel/rooms/roomConclusionExporter";
import { RoomService } from "../src/kernel/rooms/roomService";
import { computeRoomSummaryHash } from "../src/kernel/rooms/roomSteward";
import { RoomStore } from "../src/kernel/rooms/roomStore";
import * as nodeStore from "../src/renderer/store/nodeConnectionStore";
import {
  DEFAULT_PROJECT_PANEL_VIEW,
  projectHarnessKey,
  refreshProjectHarness,
  useProjectHarnessStore,
} from "../src/renderer/store/projectHarnessStore";
import * as workbenchStore from "../src/renderer/store/workbenchStore";
import { RightPanelContext } from "../src/renderer/ui";
import { DiscussionRoomView } from "../src/renderer/features/bots/rooms/DiscussionRoomView";
import { RoomConclusionExportModal } from "../src/renderer/features/bots/rooms/RoomConclusionExportModal";
import { FloatingActionCard } from "../src/renderer/widgets/AppShell/FloatingActionCard";
import { formatProjectDeviceShortLabel } from "../src/renderer/widgets/AppShell/projectDeviceLabel";
import { Sidebar } from "../src/renderer/widgets/AppShell/Sidebar";
import { useRightProjectContext } from "../src/renderer/widgets/AppShell/useRightProjectContext";
import { ProjectPanel } from "../src/renderer/widgets/ProjectPanel/ProjectPanel";
import { ProjectPanelPipelineView } from "../src/renderer/widgets/ProjectPanel/ProjectPanelPipelineView";
import {
  deduplicateIdeasAgainstTodos,
  normalizeCanonicalDiscussionRef as frontendNormalizeCanonicalDiscussionRef,
  openProjectSourceLink,
} from "../src/renderer/widgets/ProjectPanel/projectPanelUtils";

const cleanups: Array<() => void> = [];

afterEach(() => {
  vi.restoreAllMocks();
  useProjectHarnessStore.setState({ entries: {}, viewByProject: {} });
  nodeStore.connections.clear();
  nodeStore.useWorkbench.setState({
    nodes: {},
    selected: undefined,
    draftChat: undefined,
    draftBotChat: undefined,
    pendingFilePreview: undefined,
  });
  while (cleanups.length > 0) {
    cleanups.pop()!();
  }
});

function createTempHarnessDir(label = "b2"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `syn-${label}-`));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "docs", "harness", "done"), { recursive: true });
  fs.mkdirSync(path.join(dir, "docs", "harness", "next"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "docs", "harness", "next", "master.md"),
    "# 总纲\n\n<a id=\"wave2-b\"></a>\n\n## 第二波 B\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(dir, "docs", "harness", "plan.md"),
    [
      "# 项目计划",
      "",
      "## 当前入口",
      "",
      "接手只看 [总纲](next/master.md#wave2-b)。",
      "",
      "## 待办清单",
      "",
      "- [在做] 主线面板打通 ｜ 出处：[总纲](next/master.md#wave2-b) ｜ 2026-12-16",
      "",
    ].join("\n"),
    "utf8",
  );
  fs.writeFileSync(
    path.join(dir, "docs", "harness", "ideas.md"),
    [
      "# 想法箱",
      "",
      "- [2026-12-16] [AI 提] [来源:讨论组·仅建议] 给面板加导出统计 ｜ 出处：[讨论结论](discussions/2026-12-16-room-a.md#item-11223344) [ref:discussions/2026-12-16-room-a.md#item-11223344]",
      "",
    ].join("\n"),
    "utf8",
  );
  fs.writeFileSync(
    path.join(dir, "docs", "harness", "MISTAKES.md"),
    "# 错题本\n\n## 2026-12-16 · 勿忘真接缝\n\n必须测真实写入路径。\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(dir, "docs", "harness", "done", "legacy-packet.md"),
    "# 历史任务包（无关联对话）\n\n参考 [总纲](next/master.md#wave2-b) 与 [讨论组](syn://rooms/room-hist)。\n",
    "utf8",
  );
  return dir;
}

function mountJsdom(node: React.ReactElement): { host: HTMLDivElement; root: Root; rerender: (el: React.ReactElement) => Promise<void> } {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  cleanups.push(() => {
    act(() => root.unmount());
    host.remove();
  });
  act(() => root.render(node));
  return {
    host,
    root,
    rerender: async (el: React.ReactElement) => {
      await act(async () => root.render(el));
    },
  };
}

function makeSnapshot(nodeId: string, label: string, osKind: "wsl" | "mac", projects: P.ProjectRecord[], threads: P.ThreadRecord[]): P.KernelSnapshot {
  const ts = "2026-12-16T08:00:00.000+08:00";
  return P.KernelSnapshot.parse({
    epoch: "e1",
    seq: 1,
    machine: { machineId: nodeId, displayName: label, hostname: nodeId, osKind },
    entries: [{ id: "mock", label: "Mock", command: "mock", installed: true, models: [], capabilities: { mcp: false, loadSession: true, cancel: true, nativeCompact: false } }],
    projects,
    threads,
    pendingApprovals: [],
    touchedFilesByThread: {},
    bots: [],
    schedules: [],
    notifications: [],
    terminals: [],
    generatedAt: ts,
  });
}

describe("Wave 2B B2 · 讨论组导出与转待办真接缝、面板 UI、设备短名、切项目与出处导航", () => {
  it("真接缝：讨论组导出三段分流 + 同态幂等 + 待拍板获批升级去重 + 想法转待办保留 [AI 提]/出处/ref + 并发追加 0 丢失与中断重试", async () => {
    const projectDir = createTempHarnessDir("b2-seam");
    const roomDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-b2-rooms-"));
    cleanups.push(() => fs.rmSync(roomDataDir, { recursive: true, force: true }));

    const roomStore = new RoomStore(roomDataDir);
    const roomService = new RoomService({ dir: roomDataDir, store: roomStore, bus: new EventBus(() => {}) });
    const room = roomService.createRoom({
      title: "架构讨论组",
      targetProjectId: "p-main",
      members: [
        { memberId: "m1", label: "Carbon", entryId: "agy" },
        { memberId: "m2", label: "Astra", entryId: "codex" },
      ],
    });

    const summaryMsg = {
      messageId: "msg-sum-1",
      kind: "steward_summary" as const,
      roundId: "round-1",
      mode: "blind" as const,
      content: "摘要",
      status: "ok" as const,
      steward: {
        consensus: ["把右侧项目面板接入真 API"],
        divergences: [],
        pendingDecisions: ["是否合并旧工具箱卡片"],
        suggestions: ["给完成格补一个快速筛选"],
        suggestedFollowUps: [],
      },
      createdAt: "2026-12-16T09:00:00.000Z",
    };
    const summaryHash = computeRoomSummaryHash(summaryMsg);
    await roomStore.appendMessages(room.roomId, [
      {
        messageId: "msg-u-1",
        kind: "user",
        roundId: "round-1",
        mode: "blind",
        content: "讨论第二波 B2 面板落盘",
        status: "ok",
        createdAt: "2026-12-16T08:59:00.000Z",
      },
      { ...summaryMsg, summaryHash },
    ]);

    // Boss approves item #1 ONLY before Export 1 (item #2 remains pending, item #3 is suggestion)
    await roomService.withRoomWriteTx(room.roomId, (tx) => {
      tx.upsertApproval({
        approvalId: "appr-1",
        roundId: "round-1",
        summaryMessageId: summaryMsg.messageId,
        summaryHash,
        approvedItems: ["把右侧项目面板接入真 API"],
        objectedItems: [],
        approvedAt: "2026-12-16T09:05:00.000Z",
        participantBotIds: [],
        memoryWrittenBotIds: [],
        memoryWritebackCount: 0,
      });
    });

    // Export 1: save_followup with approved + pending + suggestions via real exportRoomConclusion
    const exporterDeps = {
      service: roomService,
      getProject: () => ({ projectId: "p-main", name: "Syn v2", cwd: projectDir }),
      listBots: () => [],
      sendBotMessage: async () => ({ threadId: null }),
      createThreadAndSend: async () => ({ threadId: "t-unused" }),
    };
    const res1 = await exportRoomConclusion(
      room.roomId,
      {
        targetProjectId: "p-main",
        roundId: "round-1",
        summaryMessageId: summaryMsg.messageId,
        mode: "save_followup",
        sections: {
          approved: ["把右侧项目面板接入真 API"],
          pending: ["是否合并旧工具箱卡片"],
          suggestions: ["给完成格补一个快速筛选"],
        },
      },
      exporterDeps,
    );
    expect(res1.ok).toBe(true);
    expect(res1.exportReceipt.harnessSync).toMatchObject({
      synced: true,
      addedTodos: 1,
      addedIdeas: 2,
      upgradedToTodos: 0,
      skippedDuplicates: 0,
    });

    const planAfter1 = resolveProjectHarnessPlan(projectDir);
    expect(planAfter1.todos.some((t) => t.title.includes("把右侧项目面板接入真 API"))).toBe(true);
    const pendingIdea = planAfter1.ideas.find((i) => i.title.includes("是否合并旧工具箱卡片"));
    const suggestIdea = planAfter1.ideas.find((i) => i.title.includes("给完成格补一个快速筛选"));
    expect(pendingIdea?.channel).toBe("room_pending");
    expect(pendingIdea?.authorKind).toBe("ai");
    expect(pendingIdea?.discussionRef).toMatch(/^(?:docs\/harness\/)?discussions\/.+#item-[0-9a-f]{8}$/);
    expect(pendingIdea?.source?.resolvedRelPath).toMatch(/^docs\/harness\/discussions\/.+\.md$/);
    expect(suggestIdea?.channel).toBe("room_suggest");

    // Export 2: repeat exact same export -> idempotent (0 duplicates!)
    const res2 = await exportRoomConclusion(
      room.roomId,
      {
        targetProjectId: "p-main",
        roundId: "round-1",
        summaryMessageId: summaryMsg.messageId,
        mode: "save_followup",
        sections: {
          approved: ["把右侧项目面板接入真 API"],
          pending: ["是否合并旧工具箱卡片"],
          suggestions: ["给完成格补一个快速筛选"],
        },
      },
      exporterDeps,
    );
    expect(res2.exportReceipt.harnessSync?.addedTodos).toBe(0);
    expect(res2.exportReceipt.harnessSync?.addedIdeas).toBe(0);
    expect(res2.exportReceipt.harnessSync?.skippedDuplicates).toBe(3);

    // Export 3: pending item gets boss approval and upgrades via real `exportRoomConclusion` -> moves into plan.md AND removes old pending line from ideas.md!
    await roomService.withRoomWriteTx(room.roomId, (tx) => {
      tx.upsertApproval({
        approvalId: "appr-2",
        roundId: "round-1",
        summaryMessageId: summaryMsg.messageId,
        summaryHash,
        approvedItems: ["把右侧项目面板接入真 API", "是否合并旧工具箱卡片"],
        objectedItems: [],
        approvedAt: "2026-12-16T09:10:00.000Z",
        participantBotIds: [],
        memoryWrittenBotIds: [],
        memoryWritebackCount: 0,
      });
    });

    const res3 = await exportRoomConclusion(
      room.roomId,
      {
        targetProjectId: "p-main",
        roundId: "round-1",
        summaryMessageId: summaryMsg.messageId,
        mode: "save_followup",
        sections: {
          approved: ["把右侧项目面板接入真 API", "是否合并旧工具箱卡片"],
          pending: [],
          suggestions: ["给完成格补一个快速筛选"],
        },
      },
      exporterDeps,
    );
    expect(res3.exportReceipt.harnessSync?.upgradedToTodos).toBe(1);
    expect(res3.exportReceipt.harnessSync?.addedTodos).toBe(1);

    const planAfterUpgrade = resolveProjectHarnessPlan(projectDir);
    const upgradedTodos = planAfterUpgrade.todos.filter((t) => t.title.includes("是否合并旧工具箱卡片"));
    const remainingPendingIdeas = planAfterUpgrade.ideas.filter((i) => i.title.includes("是否合并旧工具箱卡片"));
    expect(upgradedTodos).toHaveLength(1);
    expect(remainingPendingIdeas).toHaveLength(0);

    // Promote an [AI 提] idea -> preserves [AI 提], source, and [ref:...#item-<8hex>], and removes from ideas.md
    const aiIdea = planAfterUpgrade.ideas.find((i) => i.title.includes("给面板加导出统计"))!;
    expect(aiIdea).toBeTruthy();

    // Simulate concurrent 08:15 external append to ideas.md right between Step 1 (plan.md) and Step 2 (ideas.md)
    const externalAppendedLine = "- [2026-12-16] [本人] [来源:早报] 08:15 外部定时追加的新想法 ｜ 出处：[早报](kb://晨报.md)";
    const ideasAbs = path.join(projectDir, "docs", "harness", "ideas.md");
    const origOpenSync = fs.openSync.bind(fs);
    let injectedExternalAppend = false;
    vi.spyOn(fs, "openSync").mockImplementation((target, flags, mode) => {
      if (!injectedExternalAppend && String(target).endsWith("ideas.md") && flags === "r+") {
        injectedExternalAppend = true;
        // External lockless append lands right after Step 1 (plan.md) and just as Step 2 opens ideas.md!
        fs.appendFileSync(ideasAbs, `${externalAppendedLine}\n`, "utf8");
      }
      return mode === undefined ? origOpenSync(target, flags) : origOpenSync(target, flags, mode);
    });

    const promoteRes = await promoteIdeaToTodo(projectDir, { ideaItemId: aiIdea.itemId, rawLine: aiIdea.rawLine });
    vi.restoreAllMocks();
    expect(injectedExternalAppend).toBe(true);
    expect(promoteRes.promoted).toBe(true);
    expect(promoteRes.todoLine).toContain("[AI 提]");
    expect(promoteRes.todoLine).toContain("出处：[讨论结论](discussions/2026-12-16-room-a.md#item-11223344)");
    expect(promoteRes.todoLine).toContain("[ref:discussions/2026-12-16-room-a.md#item-11223344]");

    // External 08:15 appended idea MUST NOT BE LOST!
    const finalPlan = resolveProjectHarnessPlan(projectDir);
    expect(finalPlan.ideas.some((i) => i.title.includes("08:15 外部定时追加的新想法"))).toBe(true);
    expect(finalPlan.ideas.some((i) => i.title.includes("给面板加导出统计"))).toBe(false);
    expect(finalPlan.todos.some((t) => t.title.includes("给面板加导出统计") && t.authorKind === "ai")).toBe(true);

    // Step-2 crash recovery simulation: idea line manually still on disk in ideas.md while todo is already in plan.md
    // -> reader already hides it from UI, and retry deduplicates & physically removes the stale line from ideas.md!
    const crashLine = "- [2026-12-16] [AI 提] [来源:讨论组·仅建议] 给面板加导出统计 ｜ 出处：[讨论结论](discussions/2026-12-16-room-a.md#item-11223344) [ref:discussions/2026-12-16-room-a.md#item-11223344]";
    fs.appendFileSync(ideasAbs, `${crashLine}\n`, "utf8");
    const rawDiskIdeas = parseProjectIdeaBox(fs.readFileSync(ideasAbs, "utf8"), "docs/harness/ideas.md");
    const dupIdea = rawDiskIdeas.find((i) => i.title.includes("给面板加导出统计"))!;
    expect(dupIdea).toBeTruthy();
    // Reader hides already-absorbed ref from UI even before retry
    expect(resolveProjectHarnessPlan(projectDir).ideas.some((i) => i.title.includes("给面板加导出统计"))).toBe(false);
    const retryRes = await promoteIdeaToTodo(projectDir, { ideaItemId: dupIdea.itemId, rawLine: dupIdea.rawLine });
    expect(retryRes.deduplicated).toBe(true);
    expect(retryRes.plan.todos.filter((t) => t.title.includes("给面板加导出统计"))).toHaveLength(1);
    expect(retryRes.plan.ideas.some((i) => i.title.includes("给面板加导出统计"))).toBe(false);
    expect(fs.readFileSync(ideasAbs, "utf8")).not.toContain("给面板加导出统计");
    expect(retryRes.plan.ideas.some((i) => i.title.includes("08:15 外部定时追加的新想法"))).toBe(true);
  });

  it("悬浮卡顶排四钮与更多入口、左栏设备短名贴右优先收缩且悬停留全称", async () => {
    // 1. FloatingActionCard: Files / Bot / Project / Browser + down arrow reveals More Entries (subagent w/ count & error)
    const openRightMode = vi.fn();
    const toggle = vi.fn();
    const { host } = mountJsdom(
      h(
        RightPanelContext.Provider,
        {
          value: {
            open: true,
            toggle,
            rightMode: "project",
            openRightMode,
            filesAvailable: true,
            subagentCount: 3,
            subagentError: true,
          },
        },
        h(FloatingActionCard, { panelExpanded: true }),
      ),
    );
    const primaryOrder = [...host.querySelectorAll('button[data-testid^="top-right-mode-"]')].map((el) =>
      el.getAttribute("data-testid"),
    );
    expect(primaryOrder).toEqual([
      "top-right-mode-files",
      "top-right-mode-bot",
      "top-right-mode-project",
      "top-right-mode-browser",
    ]);
    // Clicking active top-row button toggles drawer via openRightMode("project")
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="top-right-mode-project"]')!.click());
    expect(openRightMode).toHaveBeenCalledWith("project");

    // Clicking down arrow opens more entries row with subagent count (3) without calling panel.toggle()
    const moreBtn = host.querySelector<HTMLButtonElement>('[data-testid="floating-more-entries-toggle"]')!;
    await act(async () => moreBtn.click());
    expect(toggle).not.toHaveBeenCalled();
    const subBtn = host.querySelector<HTMLButtonElement>('[data-testid="top-right-mode-subagent"]')!;
    expect(subBtn.textContent).toContain("子代理");
    expect(subBtn.textContent).toContain("3");

    // 2. Left sidebar short device label (`WSL` / `Mac`), right-aligned (`ml-auto`), shrinks first (`shrink-[9999]`), `title` keeps full name
    expect(formatProjectDeviceShortLabel("台式机 · WSL", "wsl")).toBe("WSL");
    expect(formatProjectDeviceShortLabel("公司电脑 · Mac", "mac")).toBe("Mac");
    expect(formatProjectDeviceShortLabel("无分隔机器", "wsl")).toBe("WSL");

    const ts = "2026-12-16T08:00:00.000+08:00";
    const p1: P.ProjectRecord = { projectId: "p-wsl", machineId: "n1", name: "Syn v2", cwd: "/tmp/syn-v2", archived: false, isSystem: false, createdAt: ts, updatedAt: ts };
    const p2: P.ProjectRecord = { projectId: "p-mac", machineId: "n2", name: "Syn Mac", cwd: "/Users/me/syn", archived: false, isSystem: false, createdAt: ts, updatedAt: ts };
    nodeStore.useWorkbench.setState({
      nodes: {
        n1: {
          config: { nodeId: "n1", label: "台式机 · WSL", baseUrl: "http://127.0.0.1:1", token: "t", isLocal: true },
          status: "online",
          snapshot: makeSnapshot("n1", "台式机 · WSL", "wsl", [p1], []),
        },
        n2: {
          config: { nodeId: "n2", label: "MacBook · Mac", baseUrl: "http://127.0.0.1:2", token: "t", isLocal: false },
          status: "online",
          snapshot: makeSnapshot("n2", "MacBook · Mac", "mac", [p2], []),
        },
      },
    });
    const { host: sideHost } = mountJsdom(
      h(Sidebar, { view: "chat", setView: vi.fn(), openDialog: vi.fn(), onNewChat: vi.fn() }),
    );
    const wslBadge = sideHost.querySelector<HTMLElement>('[data-project-heading="p-wsl"] small')!;
    const macBadge = sideHost.querySelector<HTMLElement>('[data-project-heading="p-mac"] small')!;
    expect(wslBadge.textContent).toBe("WSL");
    expect(wslBadge.getAttribute("title")).toBe("台式机 · WSL");
    expect(wslBadge.className).toContain("ml-auto");
    expect(wslBadge.className).toContain("shrink-[9999]");
    expect(macBadge.textContent).toBe("Mac");
    expect(macBadge.getAttribute("title")).toBe("MacBook · Mac");
  });

  it("右侧项目面板真接缝：甲改文档+乙测失败同显、同项目切对话保视图态、换项目丢弃旧响应、未关联项目选项目零残留、N件等你对齐总览、历史任务包无对话可读、出处导航带 threadId:null+#anchor 与 nodeId", async () => {
    const dirA = createTempHarnessDir("b2-panel-a");
    const dirB = createTempHarnessDir("b2-panel-b");
    const ts = "2026-12-16T08:00:00.000+08:00";

    const projA: P.ProjectRecord = { projectId: "proj-a", machineId: "node-wsl", name: "Syn v2", cwd: dirA, archived: false, isSystem: false, createdAt: ts, updatedAt: ts };
    const projB: P.ProjectRecord = { projectId: "proj-b", machineId: "node-wsl", name: "视频工坊", cwd: dirB, archived: false, isSystem: false, createdAt: ts, updatedAt: ts };
    const sysProj: P.ProjectRecord = { projectId: "proj-sys", machineId: "node-wsl", name: "系统", cwd: dirA, archived: false, isSystem: true, createdAt: ts, updatedAt: ts };
    const tA1: P.ThreadRecord = {
      threadId: "t-a1", projectId: "proj-a", entryId: "mock", title: "对话 A1", status: "idle",
      archived: false, originKind: "user", queuedCount: 0, lastActivityAt: ts, createdAt: ts, updatedAt: ts,
    };
    const tA2: P.ThreadRecord = { ...tA1, threadId: "t-a2", title: "对话 A2" };
    const tB1: P.ThreadRecord = { ...tA1, threadId: "t-b1", projectId: "proj-b", title: "对话 B1" };
    const tSys: P.ThreadRecord = { ...tA1, threadId: "t-sys", projectId: "proj-sys", title: "系统对话" };

    // 1. Verify "N 件等你" aligns with 《总览.md》 decisionId (compound sub-question inboxItemId + resolve & revoke restore)
    const overviewMd = [
      "# 项目总览",
      "> 更新：2026-12-16",
      "",
      "## 在做",
      "",
      "### Syn v2",
      "- 等他定：旧仓是否封存 [decisionId:dec-archive-old]；宣传片口播是否定稿 [decisionId:dec-video-script]。",
    ].join("\n");
    const parsedEntries = parseOverviewAwaitingEntries(overviewMd);
    expect(parsedEntries.map((e) => e.decisionId)).toEqual(["dec-archive-old", "dec-video-script"]);

    const ledgerItems: P.LedgerItem[] = parsedEntries.map((e) => ({
      itemId: e.decisionId,
      projectName: e.projectName,
      category: "awaiting_user",
      title: e.cleanText,
      detail: e.rawText,
      overviewStatus: "unhandled",
      awaitingDecision: true,
      createdAt: ts,
      updatedAt: ts,
    })) as unknown as P.LedgerItem[];

    const awaitingBefore = resolveProjectOverviewAwaitingDecisions({
      projectName: "Syn v2",
      projectCwd: dirA,
      overviewDecisions: ledgerItems,
      decisionReceipts: {},
      isReceiptActiveForTodo: () => false,
    });
    expect(awaitingBefore.map((a) => a.decisionId)).toEqual(["dec-archive-old", "dec-video-script"]);
    expect(awaitingBefore[0]?.inboxItemId).toBe("overview-decision:dec-archive-old");

    // Once answered (receipt active) -> cleared from awaiting!
    const awaitingAfterAnswer = resolveProjectOverviewAwaitingDecisions({
      projectName: "Syn v2",
      projectCwd: dirA,
      overviewDecisions: ledgerItems,
      decisionReceipts: {
        "dec-archive-old": {
          decisionId: "dec-archive-old",
          choice: "确认封存",
          resolvedAt: ts,
          status: "resolved",
        } as unknown as P.MorningDecisionReceipt,
      },
      isReceiptActiveForTodo: (_item, receipt) => Boolean(receipt),
    });
    expect(awaitingAfterAnswer.map((a) => a.decisionId)).toEqual(["dec-video-script"]);

    // Revoke restores the clause back into 总览.md
    const removedOverview = overviewMd.replace("旧仓是否封存 [decisionId:dec-archive-old]；", "");
    const restoredOverview = restoreOverviewAwaitingClause(
      removedOverview,
      "Syn v2",
      "旧仓是否封存",
      "2026-12-16",
      "dec-archive-old",
    );
    expect(restoredOverview).toContain("旧仓是否封存 [decisionId:dec-archive-old]");

    const planA: ProjectHarnessPlanResolution = {
      ...resolveProjectHarnessPlan(dirA, { overviewAwaiting: awaitingBefore }),
      lastUpdatedAt: "2026-12-16T11:30:00.000Z",
      lastUpdatedRelPath: "docs/harness/plan.md",
      lastUpdatedLabel: "plan.md 已更新",
      awaitingDecisions: mergeProjectAwaitingDecisions(awaitingBefore, []),
    };
    const planB: ProjectHarnessPlanResolution = {
      ...resolveProjectHarnessPlan(dirB),
      currentStage: "视频工坊 · 小样审片",
    };

    const verifyFailA: ProjectHarnessVerifyState = {
      projectId: "proj-a",
      currentGitHead: "aaaa",
      currentWorktreeFingerprint: "fp-a",
      fingerprintAvailable: true,
      commands: [
        { commandId: "c1", name: "单测", kind: "test", scope: "full", command: "pnpm test", createdAt: ts, updatedAt: ts },
      ],
      latestRunsByCommandId: {
        c1: {
          runId: "r-fail",
          commandId: "c1",
          name: "单测",
          kind: "test",
          scope: "full",
          command: "pnpm test",
          gitHead: "aaaa",
          worktreeFingerprint: "fp-a",
          ranAt: "2026-12-16T11:32:00.000Z",
          durationMs: 200,
          exitCode: 1,
          testCount: 10,
          passedCount: 8,
          failedCount: 2,
          skippedCount: 0,
          zeroTestGuard: "ok",
          status: "fail",
          staleAfterCodeEdit: false,
          evidenceComplete: true,
        },
      },
      recentRuns: [],
      activeRuns: [],
      summary: {
        overallStatus: "fail",
        statusLabel: "验收未通过",
        totalCommands: 1,
        fullGateCommands: 1,
        passedCommands: 0,
        failedCommands: 1,
        staleCommands: 0,
        missingCommands: 0,
        latestRanAt: "2026-12-16T11:32:00.000Z",
        totalPassedTests: 8,
        totalFailedTests: 2,
        totalSkippedTests: 0,
        staleAfterCodeEdit: false,
        gaps: ["命令「单测」最近一次运行失败（exitCode=1）"],
      },
    };
    const verifyB: ProjectHarnessVerifyState = {
      ...verifyFailA,
      projectId: "proj-b",
      commands: [],
      latestRunsByCommandId: {},
      summary: {
        ...verifyFailA.summary,
        overallStatus: "unconfigured",
        statusLabel: "未配置验收命令",
        totalCommands: 0,
        fullGateCommands: 0,
        failedCommands: 0,
        gaps: [],
      },
    };

    // Setup workbench node & controllable real RemoteKernelClient to test race-condition request abortion!
    let resolveDelayedA!: (val: unknown) => void;
    let delayedASignal: AbortSignal | undefined;
    const fakeClient = new RemoteKernelClient("http://127.0.0.1:1", { token: "t" });
    vi.spyOn(fakeClient, "request").mockImplementation((url: string, _schema: unknown, opts?: RequestInit) => {
      if (url.includes("/projects/proj-a/harness-plan?listPackets=1")) {
        return Promise.resolve([
          { relPath: "docs/harness/done/legacy-packet.md", category: "done", title: "历史任务包（无关联对话）", linkedThreadId: null },
        ]) as never;
      }
      if (url.includes("/projects/proj-a/harness-plan?packet=")) {
        return Promise.resolve({
          relPath: "docs/harness/done/legacy-packet.md",
          category: "done",
          title: "历史任务包（无关联对话）",
          linkedThreadId: null,
          content: "# 历史任务包（无关联对话）\n\n正文依然可读。",
          links: [
            { label: "总纲", href: "next/master.md#wave2-b", resolvedRelPath: "docs/harness/next/master.md", anchor: "wave2-b" },
            { label: "讨论组", href: "syn://rooms/room-hist" },
          ],
        }) as never;
      }
      if (url.includes("/projects/proj-a/harness-plan") && opts?.signal && !delayedASignal) {
        delayedASignal = opts.signal;
        return new Promise((resolve) => {
          resolveDelayedA = resolve;
        }) as never;
      }
      if (url.includes("/projects/proj-a/harness-plan")) return Promise.resolve(planA) as never;
      if (url.includes("/projects/proj-a/harness-verify")) return Promise.resolve(verifyFailA) as never;
      if (url.includes("/projects/proj-b/harness-plan")) return Promise.resolve(planB) as never;
      if (url.includes("/projects/proj-b/harness-verify")) return Promise.resolve(verifyB) as never;
      if (url.includes("/active-threads")) return Promise.resolve([]) as never;
      return Promise.resolve({}) as never;
    });

    const nodeView: nodeStore.NodeView = {
      config: { nodeId: "node-wsl", label: "台式机 · WSL", baseUrl: "http://127.0.0.1:1", token: "t", isLocal: true },
      status: "online",
      connectionGeneration: 1,
      snapshot: makeSnapshot("node-wsl", "台式机 · WSL", "wsl", [projA, projB, sysProj], [tA1, tA2, tB1, tSys]),
    };
    nodeStore.useWorkbench.setState({ nodes: { "node-wsl": nodeView } });
    nodeStore.connections.set("node-wsl", { client: fakeClient } as never);

    // Verify stale in-flight request for proj-a is discarded/aborted when switching to proj-b
    const slowRefreshA = refreshProjectHarness("node-wsl", "proj-a");
    expect(delayedASignal?.aborted).toBe(false);
    // Pre-seed proj-a ready state, switch via harness component below
    // Trigger abort by re-requesting or switching
    const { abortProjectHarnessRequests } = await import("../src/renderer/store/projectHarnessStore");
    abortProjectHarnessRequests("node-wsl", "proj-a");
    expect(delayedASignal?.aborted).toBe(true);
    resolveDelayedA({ ...planA, currentStage: "陈旧响应绝不能覆盖" });
    await slowRefreshA;
    expect(useProjectHarnessStore.getState().entries[projectHarnessKey("node-wsl", "proj-a")]?.plan).toBeNull();

    // Now render a real Harness Host component using `useRightProjectContext` + `ProjectPanel`
    function TestHost({ thread }: { thread?: P.ThreadRecord }) {
      const nodes = nodeStore.useWorkbench((s) => s.nodes);
      const context = useRightProjectContext({
        view: "chat",
        nodes,
        selected: thread ? { nodeId: "node-wsl", threadId: thread.threadId } : undefined,
        node: nodeView,
        thread,
      });
      return h(ProjectPanel, {
        active: true,
        context,
        onOpenThread: vi.fn(),
        onClose: vi.fn(),
      });
    }

    const { host, rerender } = mountJsdom(h(TestHost, { thread: tA1 }));

    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="project-panel-root"]')?.getAttribute("data-project-id")).toBe("proj-a");
      expect(host.textContent).toContain("plan.md 已更新");
      expect(host.textContent).toContain("验收失败");
    });

    // "甲改文档 + 乙测试失败" simultaneously visible!
    expect(host.textContent).toContain("plan.md 已更新");
    expect(host.querySelector('[data-testid="project-verify-badge"]')?.getAttribute("data-verify-status")).toBe("fail");

    // "2 件等你" expands & clicking item dispatches `syn:deep-link` with frontend connection `nodeId=node-wsl`
    const deepLinks: Array<{ url: string; nodeId: string }> = [];
    const onDeepLink = (ev: Event) => {
      deepLinks.push((ev as CustomEvent<{ url: string; nodeId: string }>).detail);
    };
    window.addEventListener("syn:deep-link", onDeepLink);
    cleanups.push(() => window.removeEventListener("syn:deep-link", onDeepLink));

    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="project-awaiting-bar"]')!.click());
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="project-awaiting-item-dec-archive-old"]')!.click());
    expect(deepLinks.at(-1)?.url).toContain("syn://inbox?itemId=overview-decision%3Adec-archive-old");
    expect(deepLinks.at(-1)?.url).toContain("nodeId=node-wsl");

    // Legacy task packet with `linkedThreadId: null` can expand & read body + links
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="project-task-packets-toggle"]')!.click());
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="project-packet-item-docs/harness/done/legacy-packet.md"]')).toBeTruthy();
    });
    await act(async () =>
      host.querySelector<HTMLButtonElement>('[data-testid="project-packet-item-docs/harness/done/legacy-packet.md"]')!.click(),
    );
    await vi.waitFor(() => {
      expect(host.textContent).toContain("正文依然可读。");
    });

    // Source link navigation: project-root file passes `threadId: null` + `#anchor`, `syn://rooms/...` carries `nodeId`
    const openPreviewSpy = vi.spyOn(workbenchStore, "openFilePreview");
    openProjectSourceLink(
      { label: "总纲", href: "next/master.md#wave2-b", resolvedRelPath: "docs/harness/next/master.md", anchor: "wave2-b" },
      { nodeId: "node-wsl", projectId: "proj-a", onOpenThread: vi.fn() },
    );
    expect(openPreviewSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        nodeId: "node-wsl",
        projectId: "proj-a",
        threadId: null,
        relPath: "docs/harness/next/master.md",
        anchor: "wave2-b",
      }),
    );
    openProjectSourceLink(
      { label: "讨论组", href: "syn://rooms/room-hist" },
      { nodeId: "node-wsl", projectId: "proj-a", onOpenThread: vi.fn() },
    );
    expect(deepLinks.at(-1)?.url).toBe("syn://rooms/room-hist?nodeId=node-wsl");

    // Switch to "想法" view on proj-a -> switching to another thread (tA2) in SAME project preserves view state!
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="project-pipe-idea"]')!.click());
    expect(host.querySelector('[data-testid="project-view-idea"]')).toBeTruthy();
    await rerender(h(TestHost, { thread: tA2 }));
    expect(host.querySelector('[data-testid="project-view-idea"]')).toBeTruthy();

    // Switching to another project (tB1 -> proj-b) immediately switches panel to proj-b
    await rerender(h(TestHost, { thread: tB1 }));
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="project-panel-root"]')?.getAttribute("data-project-id")).toBe("proj-b");
      expect(host.textContent).toContain("视频工坊");
    });

    // Switching to an unbound/system thread (tSys) shows "选择要查看的项目" and NEVER leaks previous project!
    await rerender(h(TestHost, { thread: tSys }));
    expect(host.querySelector('[data-testid="project-panel-root"]')?.getAttribute("data-project-bound")).toBe("false");
    expect(host.textContent).toContain("选择要查看的项目");
    expect(host.textContent).not.toContain("视频工坊 · 项目后续");
    expect(host.textContent).not.toContain("Syn v2 · 项目后续");
  });

  it("R1→R2 补强：已答 decisionId 绝不从 plan.md 复活（撤回后恢复 1 条）& 相似项目名 syn-v2 绝不误匹配 syn-v3 或 async-tools", () => {
    const dir = createTempHarnessDir("b2-r2-decisions");
    const ts = "2026-12-16T09:00:00.000+08:00";

    // Write the EXACT same `decisionId` into BOTH `docs/harness/plan.md` `[等你定]` AND `总览.md`!
    fs.writeFileSync(
      path.join(dir, "docs", "harness", "plan.md"),
      [
        "# 项目计划",
        "",
        "## 待办清单",
        "",
        "- [待办] [等你定] 决定旧接口下线日期 [decisionId:dec-sunset-api] ｜ 2026-12-16",
        "",
      ].join("\n"),
      "utf8",
    );

    const overviewMd = [
      "# 项目总览",
      "> 更新：2026-12-16",
      "",
      "## 在做",
      "",
      "### syn-v2",
      "- 等他定：决定旧接口下线日期 [decisionId:dec-sunset-api]。",
      "",
      "### syn-v3",
      "- 等他定：v3 引擎是否重写 [decisionId:dec-v3-only]。",
      "",
      "### async-tools",
      "- 等他定：async-tools 是否开源 [decisionId:dec-async-only]。",
    ].join("\n");

    const parsed = parseOverviewAwaitingEntries(overviewMd);
    const ledgerItems: P.LedgerItem[] = parsed.map((e) => ({
      itemId: e.decisionId,
      projectName: e.projectName,
      category: "awaiting_user",
      title: e.cleanText,
      detail: e.rawText,
      overviewStatus: "unhandled",
      awaitingDecision: true,
      createdAt: ts,
      updatedAt: ts,
    })) as unknown as P.LedgerItem[];

    // 1. Similar project names MUST NOT cross-match (`syn-v2` != `syn-v3`, `syn-v2` != `async-tools`)
    expect(matchesOverviewProjectAlias({ projectName: "syn-v2", projectCwd: "/home/u/syn-v2" }, "syn-v2")).toBe(true);
    expect(matchesOverviewProjectAlias({ projectName: "syn-v2", projectCwd: "/home/u/syn-v2" }, "Syn v2")).toBe(true);
    expect(matchesOverviewProjectAlias({ projectName: "syn-v2", projectCwd: "/home/u/syn-v2" }, "syn-v3")).toBe(false);
    expect(matchesOverviewProjectAlias({ projectName: "syn-v2", projectCwd: "/home/u/syn-v2" }, "async-tools")).toBe(false);

    // 2. With valid `decided` receipt -> `resolveProjectOverviewAwaitingState` + `resolveProjectHarnessPlan`
    //    MUST return empty `awaitingDecisions` (NEVER resurrects from `plan.md` `[等你定]`!)
    const decidedState = resolveProjectOverviewAwaitingState({
      projectName: "syn-v2",
      projectCwd: "/home/u/syn-v2",
      overviewDecisions: ledgerItems,
      decisionReceipts: {
        "dec-sunset-api": {
          decisionId: "dec-sunset-api",
          projectName: "syn-v2",
          sourceText: "决定旧接口下线日期",
          decisionText: "2026-12-20 下线旧接口",
          decidedAt: ts,
          status: "decided",
        } as unknown as P.MorningDecisionReceipt,
      },
      isReceiptActiveForTodo: isDecisionReceiptActiveForTodo,
    });
    expect(decidedState.items).toEqual([]);
    expect(decidedState.resolvedDecisionIds.has("dec-sunset-api")).toBe(true);

    const planWhileDecided = resolveProjectHarnessPlan(dir, {
      overviewAwaiting: decidedState.items,
      resolvedDecisionIds: decidedState.resolvedDecisionIds,
    });
    expect(planWhileDecided.awaitingDecisions).toEqual([]);
    // B6: pipeline todo item ALSO clears yellow `等你定` badge while resolved!
    const decidedTodo = planWhileDecided.todos.find((t) => t.decisionId === "dec-sunset-api");
    expect(decidedTodo).toBeTruthy();
    expect(decidedTodo?.waitingKind).toBeNull();
    expect(decidedTodo?.waitingLabel).toBeNull();
    const { host: decidedPipeHost } = mountJsdom(
      h(ProjectPanelPipelineView, {
        nodeId: "node-wsl",
        projectId: "proj-b6",
        nodeOnline: true,
        viewState: { ...DEFAULT_PROJECT_PANEL_VIEW, pipelineView: "active" },
        doingItems: [],
        verifyItems: [],
        todoItems: planWhileDecided.todos,
        doneItems: [],
        dedupedIdeas: [],
        recentMistakes: [],
        promotingIdeaIds: {},
        onOpenSource: vi.fn(),
        onInsertTodo: vi.fn(),
        onInsertIdea: vi.fn(),
        onPromoteIdea: vi.fn(),
      }),
    );
    expect(decidedPipeHost.textContent).toContain("决定旧接口下线日期");
    expect(decidedPipeHost.textContent).not.toContain("等你定");

    // 3. After revoking the receipt -> strictly restores 1 awaiting decision AND restores `等你定` on pipeline todo row!
    const revokedState = resolveProjectOverviewAwaitingState({
      projectName: "syn-v2",
      projectCwd: "/home/u/syn-v2",
      overviewDecisions: ledgerItems,
      decisionReceipts: {
        "dec-sunset-api": {
          decisionId: "dec-sunset-api",
          projectName: "syn-v2",
          sourceText: "决定旧接口下线日期",
          decisionText: "2026-12-20 下线旧接口",
          decidedAt: ts,
          status: "revoked",
        } as unknown as P.MorningDecisionReceipt,
      },
      isReceiptActiveForTodo: isDecisionReceiptActiveForTodo,
    });
    const planAfterRevoke = resolveProjectHarnessPlan(dir, {
      overviewAwaiting: revokedState.items,
      resolvedDecisionIds: revokedState.resolvedDecisionIds,
    });
    expect(planAfterRevoke.awaitingDecisions).toHaveLength(1);
    expect(planAfterRevoke.awaitingDecisions?.[0]?.decisionId).toBe("dec-sunset-api");
    expect(planAfterRevoke.awaitingDecisions?.[0]?.origin).toBe("both");
    const revokedTodo = planAfterRevoke.todos.find((t) => t.decisionId === "dec-sunset-api");
    expect(revokedTodo?.waitingKind).toBe("decision");
    expect(revokedTodo?.waitingLabel).toBe("等你定");
    const { host: revokedPipeHost } = mountJsdom(
      h(ProjectPanelPipelineView, {
        nodeId: "node-wsl",
        projectId: "proj-b6",
        nodeOnline: true,
        viewState: { ...DEFAULT_PROJECT_PANEL_VIEW, pipelineView: "active" },
        doingItems: [],
        verifyItems: [],
        todoItems: planAfterRevoke.todos,
        doneItems: [],
        dedupedIdeas: [],
        recentMistakes: [],
        promotingIdeaIds: {},
        onOpenSource: vi.fn(),
        onInsertTodo: vi.fn(),
        onInsertIdea: vi.fn(),
        onPromoteIdea: vi.fn(),
      }),
    );
    expect(revokedPipeHost.textContent).toContain("决定旧接口下线日期");
    expect(revokedPipeHost.textContent).toContain("等你定");
  });

  it("R1→R2 & Astra R2 B5 补强：同 inode 原地写回使外部提前打开的 O_APPEND 旧句柄在 promoteIdeaToTodo 返回后延迟追加仍 0 丢失（11-1+1=11）& 跨讨论同名事项不互相覆盖/隐藏", async () => {
    const dir = createTempHarnessDir("b2-r2-cas-and-cross-room");
    const ideasAbs = path.join(dir, "docs", "harness", "ideas.md");

    // 1. Seed 11 ideas in `ideas.md`, open an external O_APPEND fd ("a") BEFORE promoteIdeaToTodo starts,
    //    record original inode, let promoteIdeaToTodo COMPLETELY FINISH AND RETURN, verify inode UNCHANGED,
    //    and ONLY THEN write the 12th idea via that pre-opened old O_APPEND fd!
    const initialIdeaLines = Array.from({ length: 11 }, (_, idx) => {
      const num = idx + 1;
      return `- [2026-12-16] [本人] [来源:手动] 初始想法第 ${num} 条`;
    });
    fs.writeFileSync(ideasAbs, ["# 想法箱", "", ...initialIdeaLines, ""].join("\n"), "utf8");
    const beforeIno = fs.statSync(ideasAbs).ino;
    const beforePlan = resolveProjectHarnessPlan(dir);
    expect(beforePlan.ideas).toHaveLength(11);
    const targetToPromote = beforePlan.ideas[0]!;

    const externalOldInodeFd = fs.openSync(ideasAbs, "a");
    cleanups.push(() => {
      try {
        fs.closeSync(externalOldInodeFd);
      } catch {
        /* already closed */
      }
    });

    const promoteRes = await promoteIdeaToTodo(dir, {
      ideaItemId: targetToPromote.itemId,
      rawLine: targetToPromote.rawLine,
    });
    expect(promoteRes.promoted).toBe(true);
    // Inode MUST remain identical across promoteIdeaToTodo!
    const afterIno = fs.statSync(ideasAbs).ino;
    expect(afterIno).toBe(beforeIno);

    // Delayed O_APPEND write AFTER promoteIdeaToTodo completely returned!
    const lateAppendLine = "- [2026-12-16] [本人] [来源:外部脚本] 返回后经提前打开的 O_APPEND 旧句柄延迟追加的第12条想法\n";
    fs.writeSync(externalOldInodeFd, lateAppendLine);
    fs.closeSync(externalOldInodeFd);

    const finalPlanAfterDelayedAppend = resolveProjectHarnessPlan(dir);
    // 11 - 1 promoted + 1 delayed O_APPEND = 11 ideas, 0 lost!
    expect(finalPlanAfterDelayedAppend.ideas).toHaveLength(11);
    expect(finalPlanAfterDelayedAppend.ideas.some((i) => i.title.includes("初始想法第 1 条"))).toBe(false);
    expect(
      finalPlanAfterDelayedAppend.ideas.some((i) =>
        i.title.includes("返回后经提前打开的 O_APPEND 旧句柄延迟追加的第12条想法"),
      ),
    ).toBe(true);
    expect(finalPlanAfterDelayedAppend.todos.some((t) => t.title.includes("初始想法第 1 条"))).toBe(true);

    // 2. Two distinct discussions `discussions/a.md` and `discussions/b.md` containing IDENTICAL item text:
    //    BOTH MUST be preserved (never overwrite/dedup/hide across different discussions!);
    //    only same-discussion-file cross-state upgrade merges & removes the old pending row.
    const crossDir = createTempHarnessDir("b2-r2-cross-disc");
    const sharedText = "统一项目面板导出按钮文案";
    const syncA = await syncRoomConclusionsToProjectHarness(crossDir, {
      discussionRelPath: "docs/harness/discussions/a.md",
      exportedAt: "2026-12-16T10:00:00.000Z",
      approved: [sharedText],
      pending: [],
      suggestions: [],
    });
    expect(syncA).toMatchObject({ synced: true, addedTodos: 1, addedIdeas: 0 });

    const syncB = await syncRoomConclusionsToProjectHarness(crossDir, {
      discussionRelPath: "docs/harness/discussions/b.md",
      exportedAt: "2026-12-16T10:05:00.000Z",
      approved: [],
      pending: [sharedText],
      suggestions: [],
    });
    expect(syncB).toMatchObject({ synced: true, addedTodos: 0, addedIdeas: 1, skippedDuplicates: 0 });

    const planCross = resolveProjectHarnessPlan(crossDir);
    expect(planCross.todos.filter((t) => t.title === sharedText)).toHaveLength(1);
    expect(planCross.ideas.filter((i) => i.title === sharedText)).toHaveLength(1);
    expect(planCross.todos.find((t) => t.title === sharedText)?.discussionRef).toMatch(/^(?:docs\/harness\/)?discussions\/a\.md#item-[0-9a-f]{8}$/);
    expect(planCross.ideas.find((i) => i.title === sharedText)?.discussionRef).toMatch(/^(?:docs\/harness\/)?discussions\/b\.md#item-[0-9a-f]{8}$/);
    // Frontend dedup MUST NOT hide `discussions/b.md` idea just because `discussions/a.md` has same text in todos!
    const visibleIdeas = deduplicateIdeasAgainstTodos(planCross.todos, planCross.ideas);
    expect(visibleIdeas.filter((i) => i.title === sharedText)).toHaveLength(1);

    // Now upgrade `discussions/b.md` itself from pending -> approved: MUST add 2nd todo AND remove `discussions/b.md` pending row from ideas.md!
    const syncBUpgrade = await syncRoomConclusionsToProjectHarness(crossDir, {
      discussionRelPath: "docs/harness/discussions/b.md",
      exportedAt: "2026-12-16T10:10:00.000Z",
      approved: [sharedText],
      pending: [],
      suggestions: [],
    });
    expect(syncBUpgrade).toMatchObject({ synced: true, addedTodos: 1, upgradedToTodos: 1 });
    const planAfterBUpgrade = resolveProjectHarnessPlan(crossDir);
    expect(planAfterBUpgrade.todos.filter((t) => t.title === sharedText)).toHaveLength(2);
    expect(planAfterBUpgrade.ideas.filter((i) => i.title === sharedText)).toHaveLength(0);
  });

  it("R1→R2 补强：前端真消费链路（一键对齐走服务端 align-docs、运行中改码弹 warning、刷新失败旧绿勾/在跑翻告警、DiscussionRoomView→ExportModal 透传回执+失败不关窗重试、subagent 激活后仍可收起/展开更多入口）", async () => {
    const dir = createTempHarnessDir("b2-r2-ui-chain");
    const ts = "2026-12-16T12:00:00.000+08:00";
    const proj: P.ProjectRecord = {
      projectId: "proj-ui",
      machineId: "node-wsl",
      name: "Syn v2",
      cwd: dir,
      archived: false,
      isSystem: false,
      createdAt: ts,
      updatedAt: ts,
    };
    const thread: P.ThreadRecord = {
      threadId: "t-ui-1",
      projectId: "proj-ui",
      entryId: "mock",
      title: "当前对话",
      status: "idle",
      archived: false,
      originKind: "user",
      queuedCount: 0,
      lastActivityAt: ts,
      createdAt: ts,
      updatedAt: ts,
    };
    const plan = resolveProjectHarnessPlan(dir);
    const verifyPass: ProjectHarnessVerifyState = {
      projectId: "proj-ui",
      currentGitHead: "head1",
      currentWorktreeFingerprint: "fp1",
      fingerprintAvailable: true,
      commands: [
        { commandId: "cmd-1", name: "全量单测", kind: "test", scope: "full", command: "pnpm test", createdAt: ts, updatedAt: ts },
      ],
      latestRunsByCommandId: {
        "cmd-1": {
          runId: "r-pass",
          commandId: "cmd-1",
          name: "全量单测",
          kind: "test",
          scope: "full",
          command: "pnpm test",
          gitHead: "head1",
          worktreeFingerprint: "fp1",
          ranAt: ts,
          durationMs: 120,
          exitCode: 0,
          testCount: 10,
          passedCount: 10,
          failedCount: 0,
          skippedCount: 0,
          zeroTestGuard: "ok",
          status: "pass",
          staleAfterCodeEdit: false,
          evidenceComplete: true,
        },
      },
      recentRuns: [],
      activeRuns: [],
      summary: {
        overallStatus: "pass",
        statusLabel: "验收已通过",
        totalCommands: 1,
        fullGateCommands: 1,
        passedCommands: 1,
        failedCommands: 0,
        staleCommands: 0,
        missingCommands: 0,
        latestRanAt: ts,
        totalPassedTests: 10,
        totalFailedTests: 0,
        totalSkippedTests: 0,
        staleAfterCodeEdit: false,
        gaps: [],
      },
    };

    const alignCalls: Array<{ url: string; body: unknown }> = [];
    let failRefresh = false;
    let exportAttempt = 0;

    const roomDetail: DiscussionRoomDetailResponse = {
      roomId: "room-r2-ui",
      title: "结论透传讨论组",
      mode: "blind",
      targetProjectId: "proj-ui",
      archived: false,
      members: [
        { memberId: "m1", label: "Carbon", entryId: "mock", enabled: true },
      ],
      approvals: [],
      exports: [],
      trimmedCount: 0,
      messages: [
        {
          messageId: "msg-u1",
          kind: "user",
          roundId: "round-r2",
          mode: "blind",
          content: "讨论导出同步失败重试",
          status: "ok",
          createdAt: ts,
        },
        {
          messageId: "msg-s1",
          kind: "steward_summary",
          roundId: "round-r2",
          mode: "blind",
          content: "总结",
          status: "ok",
          summaryHash: "hash-r2",
          steward: {
            consensus: ["同步失败不静默关窗"],
            divergences: [],
            pendingDecisions: ["是否补充重试提示"],
            suggestions: [],
            suggestedFollowUps: [],
          },
          createdAt: ts,
        },
      ],
      createdAt: ts,
      updatedAt: ts,
    };

    const fakeClient = new RemoteKernelClient("http://127.0.0.1:1", { token: "t" });
    vi.spyOn(fakeClient, "request").mockImplementation((url: string, _schema: unknown, opts?: RequestInit) => {
      if (url.includes("/projects/proj-ui/harness-align-docs") && opts?.method === "POST") {
        alignCalls.push({ url, body: typeof opts.body === "string" ? JSON.parse(opts.body) : null });
        return Promise.resolve({ thread, runId: "run-align-1", queued: false, deduplicated: false }) as never;
      }
      if (url.includes("/projects/proj-ui/harness-verify/run") && opts?.method === "POST") {
        return Promise.resolve({
          deduplicated: false,
          run: {
            ...verifyPass.latestRunsByCommandId["cmd-1"]!,
            runId: "r-mut",
            mutatedDuringRun: true,
            staleAfterCodeEdit: true,
          },
          state: {
            ...verifyPass,
            summary: { ...verifyPass.summary, overallStatus: "stale", staleAfterCodeEdit: true },
          },
        }) as never;
      }
      if (url.includes("/projects/proj-ui/harness-plan")) return Promise.resolve(plan) as never;
      if (url.includes("/projects/proj-ui/harness-verify")) {
        if (failRefresh) return Promise.reject(new Error("verify endpoint 503")) as never;
        return Promise.resolve(verifyPass) as never;
      }
      if (url.includes("/active-threads")) {
        if (failRefresh) return Promise.reject(new Error("active-threads 503")) as never;
        return Promise.resolve([{ threadId: "t-ui-1", title: "当前对话", status: "running", lastActivityAt: ts }]) as never;
      }
      if (url.includes(`/api/rooms/${roomDetail.roomId}/export-conclusion`) && opts?.method === "POST") {
        exportAttempt++;
        const synced = exportAttempt >= 2;
        return Promise.resolve({
          ok: true,
          room: roomDetail,
          exportReceipt: {
            exportId: `exp-${exportAttempt}`,
            roomId: roomDetail.roomId,
            targetProjectId: "proj-ui",
            fileRelPath: "docs/harness/discussions/2026-12-16-room-r2-ui.md",
            mode: "save_followup",
            approvedCount: 0,
            pendingCount: 2,
            suggestionsCount: 0,
            exportedAt: ts,
            harnessSync: synced
              ? { synced: true, addedTodos: 0, addedIdeas: 2, upgradedToTodos: 0, skippedDuplicates: 0, skippedReason: null }
              : { synced: false, addedTodos: 0, addedIdeas: 0, upgradedToTodos: 0, skippedDuplicates: 0, skippedReason: "plan.md CAS 冲突" },
          },
        }) as never;
      }
      if (url.endsWith(`/api/rooms/${roomDetail.roomId}`)) {
        return Promise.resolve(roomDetail) as never;
      }
      return Promise.resolve({}) as never;
    });

    const nodeView: nodeStore.NodeView = {
      config: { nodeId: "node-wsl", label: "台式机 · WSL", baseUrl: "http://127.0.0.1:1", token: "t", isLocal: true },
      status: "online",
      connectionGeneration: 1,
      snapshot: makeSnapshot("node-wsl", "台式机 · WSL", "wsl", [proj], [thread]),
    };
    nodeStore.useWorkbench.setState({ nodes: { "node-wsl": nodeView } });
    nodeStore.connections.set("node-wsl", { client: fakeClient } as never);

    const warnSpy = vi.spyOn(toast, "warning").mockImplementation(() => "" as never);
    const successSpy = vi.spyOn(toast, "success").mockImplementation(() => "" as never);

    function PanelHost() {
      const nodes = nodeStore.useWorkbench((s) => s.nodes);
      const context = useRightProjectContext({
        view: "chat",
        nodes,
        selected: { nodeId: "node-wsl", threadId: thread.threadId },
        node: nodeView,
        thread,
      });
      return h(ProjectPanel, { active: true, context, onOpenThread: vi.fn(), onClose: vi.fn() });
    }

    const { host: panelHost } = mountJsdom(h(PanelHost));

    // Wait for initial green pass badge + active running count
    await vi.waitFor(() => {
      const badge = panelHost.querySelector<HTMLButtonElement>('[data-testid="project-verify-badge"]');
      expect(badge?.textContent).toContain("✓ 验收");
      expect(panelHost.querySelector('[data-testid="project-active-threads-badge"]')?.textContent).toContain("在跑 1");
    });

    // 1. Expand verify section -> click "一键对齐文档" -> MUST hit server POST /api/projects/:id/harness-align-docs!
    await act(async () => panelHost.querySelector<HTMLButtonElement>('[data-testid="project-verify-badge"]')!.click());
    await vi.waitFor(() => {
      expect(panelHost.querySelector('[data-testid="project-align-docs-btn"]')).toBeTruthy();
    });
    await act(async () => panelHost.querySelector<HTMLButtonElement>('[data-testid="project-align-docs-btn"]')!.click());
    await vi.waitFor(() => {
      expect(alignCalls).toHaveLength(1);
    });
    expect(alignCalls[0]).toEqual({
      url: "/api/projects/proj-ui/harness-align-docs",
      body: { threadId: "t-ui-1" },
    });

    // 2. Running verify when `mutatedDuringRun: true` -> MUST fire `toast.warning` (NEVER `toast.success`!)
    warnSpy.mockClear();
    successSpy.mockClear();
    await act(async () => panelHost.querySelector<HTMLButtonElement>('[data-testid="verify-run-btn-cmd-1"]')!.click());
    await vi.waitFor(() => {
      expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/验收期间|待复验/));
    });
    expect(successSpy).not.toHaveBeenCalled();

    // 3. When refresh of verify & active-threads fails AFTER a prior cached green pass,
    //    existing green pass badge MUST flip to yellow warning & active-threads MUST flip to `⚠ 在跑未确认`!
    // First re-seed fresh pass state, then fail the next refresh
    await refreshProjectHarness("node-wsl", "proj-ui", { silent: false });
    await vi.waitFor(() => {
      expect(panelHost.querySelector('[data-testid="project-verify-badge"]')?.textContent).toContain("✓ 验收");
    });
    failRefresh = true;
    await refreshProjectHarness("node-wsl", "proj-ui", { silent: false });
    await vi.waitFor(() => {
      const verifyBadge = panelHost.querySelector<HTMLButtonElement>('[data-testid="project-verify-badge"]')!;
      expect(verifyBadge.textContent).toContain("⚠ 验收状态读取失败");
      expect(verifyBadge.className).toContain("text-warn");
      expect(verifyBadge.className).not.toContain("text-ok");
      const activeBadge = panelHost.querySelector<HTMLButtonElement>('[data-testid="project-active-threads-badge"]')!;
      expect(activeBadge.textContent).toBe("⚠ 在跑未确认");
      expect(activeBadge.className).toContain("text-warn");
    });

    // 4. Real `DiscussionRoomView` -> `RoomConclusionExportModal` pass-through:
    //    sync failure keeps modal OPEN with retry button; clicking retry succeeds and updates state to `synced`!
    const { host: roomHost } = mountJsdom(h(DiscussionRoomView, { nodeId: "node-wsl", roomId: roomDetail.roomId }));
    await vi.waitFor(() => {
      expect(roomHost.querySelector('[data-testid="room-header-export-btn"]')).toBeTruthy();
    });
    await act(async () => roomHost.querySelector<HTMLButtonElement>('[data-testid="room-header-export-btn"]')!.click());
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="room-conclusion-export-modal"]')).toBeTruthy();
    });
    await act(async () =>
      document.body.querySelector<HTMLButtonElement>('[data-testid="export-save-followup-btn"]')!.click(),
    );
    await vi.waitFor(() => {
      const receiptEl = document.body.querySelector('[data-testid="export-harness-sync-receipt"]');
      expect(receiptEl).toBeTruthy();
      expect(receiptEl?.getAttribute("data-sync-state")).toBe("failed");
      expect(receiptEl?.textContent).toContain("同步至项目面板失败");
      expect(document.body.querySelector('[data-testid="export-retry-harness-sync-btn"]')).toBeTruthy();
    });
    // Modal did NOT silently close on failure! Click retry -> succeeds!
    expect(document.body.querySelector('[data-testid="room-conclusion-export-modal"]')).toBeTruthy();
    await act(async () =>
      document.body.querySelector<HTMLButtonElement>('[data-testid="export-retry-harness-sync-btn"]')!.click(),
    );
    await vi.waitFor(() => {
      const receiptEl = document.body.querySelector('[data-testid="export-harness-sync-receipt"]');
      expect(receiptEl?.getAttribute("data-sync-state")).toBe("synced");
      expect(receiptEl?.textContent).toContain("已同步至项目面板");
    });
    expect(exportAttempt).toBe(2);

    // 5. `FloatingActionCard` with `subagent` active: down arrow (`floating-more-entries-toggle`) can STILL freely collapse & re-expand!
    const { host: cardHost } = mountJsdom(
      h(
        RightPanelContext.Provider,
        {
          value: {
            open: true,
            toggle: vi.fn(),
            rightMode: "subagent",
            openRightMode: vi.fn(),
            filesAvailable: true,
            subagentCount: 2,
          },
        },
        h(FloatingActionCard, { panelExpanded: true }),
      ),
    );
    const moreToggle = cardHost.querySelector<HTMLButtonElement>('[data-testid="floating-more-entries-toggle"]')!;
    // Initially expanded when subagent is active
    expect(moreToggle.getAttribute("aria-expanded")).toBe("true");
    expect(cardHost.querySelector('[data-testid="floating-more-entries-row"]')).toBeTruthy();
    // Clicking down arrow collapses the more-entries row even while subagent remains active!
    await act(async () => moreToggle.click());
    expect(moreToggle.getAttribute("aria-expanded")).toBe("false");
    expect(cardHost.querySelector('[data-testid="floating-more-entries-row"]')).toBeNull();
    // Clicking again re-expands it cleanly!
    await act(async () => moreToggle.click());
    expect(moreToggle.getAttribute("aria-expanded")).toBe("true");
    expect(cardHost.querySelector('[data-testid="floating-more-entries-row"]')).toBeTruthy();
  });

  it("Astra R2 终审裁决 B7 & N-04：dispatch_supervisor 同步失败后点击重试不重复派发主管且保 accepted/INDEX 已派发主管；前后端 normalizeCanonicalDiscussionRef 100% 一致（大小写敏感+折叠路径）", async () => {
    // --- N-04: Frontend & backend `normalizeCanonicalDiscussionRef` 100% identical ---
    const lowerRef = "discussions/a.md#item-12345678";
    const upperRef = "discussions/A.md#item-12345678";
    const dotDotRef = "discussions/x/../a.md#item-12345678";
    const prefixedRef = "docs/harness/discussions/a.md#item-12345678";

    expect(frontendNormalizeCanonicalDiscussionRef(lowerRef)).toBe(backendNormalizeCanonicalDiscussionRef(lowerRef));
    expect(frontendNormalizeCanonicalDiscussionRef(upperRef)).toBe(backendNormalizeCanonicalDiscussionRef(upperRef));
    expect(frontendNormalizeCanonicalDiscussionRef(dotDotRef)).toBe(backendNormalizeCanonicalDiscussionRef(dotDotRef));
    expect(frontendNormalizeCanonicalDiscussionRef(prefixedRef)).toBe(
      backendNormalizeCanonicalDiscussionRef(prefixedRef),
    );
    // Case-sensitive: `a.md` !== `A.md`
    expect(backendNormalizeCanonicalDiscussionRef(lowerRef)).not.toBe(
      backendNormalizeCanonicalDiscussionRef(upperRef),
    );
    // Path folding: `discussions/x/../a.md` === `discussions/a.md` === `docs/harness/discussions/a.md`
    expect(backendNormalizeCanonicalDiscussionRef(dotDotRef)).toBe(backendNormalizeCanonicalDiscussionRef(lowerRef));
    expect(backendNormalizeCanonicalDiscussionRef(prefixedRef)).toBe(
      backendNormalizeCanonicalDiscussionRef(lowerRef),
    );

    // --- B7: `dispatch_supervisor` accepted + harnessSync failed -> click retry in RoomConclusionExportModal ->
    //         supervisor accepted count stays 1, receipt preserves `dispatchStatus: "accepted"` & `mode: "dispatch_supervisor"`,
    //         `INDEX.md` preserves "已派发主管", and harnessSync flips to `synced: true`! ---
    const projectDir = createTempHarnessDir("b2-b7-dispatch-retry");
    const roomDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-b2-b7-rooms-"));
    cleanups.push(() => fs.rmSync(roomDataDir, { recursive: true, force: true }));
    const ts = "2026-12-16T15:00:00.000Z";

    const roomStore = new RoomStore(roomDataDir);
    const roomService = new RoomService({ dir: roomDataDir, store: roomStore, bus: new EventBus(() => {}) });
    const room = roomService.createRoom({
      title: "B7派发重试回归",
      targetProjectId: "p-b7",
      members: [
        { memberId: "m1", label: "Carbon", entryId: "agy" },
        { memberId: "m2", label: "Astra", entryId: "codex" },
      ],
    });
    const approvedText = "把 B7 重试同步改为不覆写已派发主管状态";
    const summaryMsg = {
      messageId: "msg-sum-b7",
      kind: "steward_summary" as const,
      roundId: "round-b7",
      mode: "blind" as const,
      content: "摘要",
      status: "ok" as const,
      steward: {
        consensus: [approvedText],
        divergences: [],
        pendingDecisions: [],
        suggestions: ["保留派发凭证"],
        suggestedFollowUps: [],
      },
      createdAt: ts,
    };
    const summaryHash = computeRoomSummaryHash(summaryMsg);
    await roomStore.appendMessages(room.roomId, [
      {
        messageId: "msg-u-b7",
        kind: "user",
        roundId: "round-b7",
        mode: "blind",
        content: "讨论 B7",
        status: "ok",
        createdAt: ts,
      },
      { ...summaryMsg, summaryHash },
    ]);
    const approvalRecord = {
      approvalId: "appr-b7",
      roundId: "round-b7",
      summaryMessageId: summaryMsg.messageId,
      summaryHash,
      approvedItems: [approvedText],
      objectedItems: [],
      approvedAt: ts,
      participantBotIds: [],
      memoryWrittenBotIds: [],
      memoryWritebackCount: 0,
    };
    await roomService.withRoomWriteTx(room.roomId, (tx) => {
      tx.upsertApproval(approvalRecord);
    });

    let supervisorAcceptCount = 0;
    const dispatchedIds = new Map<string, string>();
    const exporterDeps = {
      service: roomService,
      getProject: () => ({ projectId: "p-b7", name: "Syn B7", cwd: projectDir }),
      listBots: () => [
        {
          botId: "bot-sup-b7",
          name: "项目主管",
          projectId: "p-b7",
          mode: "persistent" as const,
          enabled: true,
          activeThreadId: "t-sup-b7",
        },
      ],
      sendBotMessage: async (_botId: string, _prompt: string, dispatchId: string) => {
        supervisorAcceptCount++;
        dispatchedIds.set(dispatchId, "t-sup-b7");
        return { threadId: "t-sup-b7", queued: false, deduplicated: false };
      },
      createThreadAndSend: async (input: { dispatchId: string }) => {
        supervisorAcceptCount++;
        dispatchedIds.set(input.dispatchId, "t-sup-b7-thread");
        return { threadId: "t-sup-b7-thread", queued: false, deduplicated: false };
      },
      lookupBotDispatchReceipt: (_botId: string, dispatchId: string) =>
        dispatchedIds.has(dispatchId)
          ? { found: true, threadId: dispatchedIds.get(dispatchId)!, queued: false }
          : { found: false },
      lookupProjectDispatchReceipt: (_projectId: string, dispatchId: string) =>
        dispatchedIds.has(dispatchId)
          ? { found: true, threadId: dispatchedIds.get(dispatchId)!, queued: false }
          : { found: false },
    };

    // Inject ONE transient write failure on `docs/harness/plan.md` during first `dispatch_supervisor` export
    const origOpenSync = fs.openSync.bind(fs);
    let failPlanWriteOnce = true;
    const openSpy = vi.spyOn(fs, "openSync").mockImplementation((target, flags, mode) => {
      if (failPlanWriteOnce && String(target).endsWith("plan.md") && flags === "r+") {
        failPlanWriteOnce = false;
        throw Object.assign(new Error("simulated transient EACCES on plan.md"), { code: "EACCES" });
      }
      return mode === undefined ? origOpenSync(target, flags) : origOpenSync(target, flags, mode);
    });

    const receipts: Array<NonNullable<Awaited<ReturnType<typeof exportRoomConclusion>>["exportReceipt"]>> = [];
    const projRecord: P.ProjectRecord = {
      projectId: "p-b7",
      machineId: "n1",
      name: "Syn B7",
      cwd: projectDir,
      archived: false,
      isSystem: false,
      createdAt: ts,
      updatedAt: ts,
    };

    const onClose = vi.fn();
    mountJsdom(
      h(RoomConclusionExportModal, {
        open: true,
        roomId: room.roomId,
        roundId: "round-b7",
        projects: [projRecord],
        defaultProjectId: "p-b7",
        steward: summaryMsg.steward,
        approvalRecord,
        summaryMessageId: summaryMsg.messageId,
        summaryHash,
        onClose,
        onSubmit: async (payload) => {
          const res = await exportRoomConclusion(room.roomId, payload, exporterDeps);
          receipts.push(res.exportReceipt);
          return res;
        },
      }),
    );

    // 1. Click "交给项目主管开干": supervisor accepts (count=1), harnessSync fails, modal stays open!
    await act(async () =>
      document.body.querySelector<HTMLButtonElement>('[data-testid="export-dispatch-btn"]')!.click(),
    );
    await vi.waitFor(() => {
      const el = document.body.querySelector('[data-testid="export-harness-sync-receipt"]');
      expect(el?.getAttribute("data-sync-state")).toBe("failed");
      expect(document.body.querySelector('[data-testid="export-retry-harness-sync-btn"]')).toBeTruthy();
    });
    openSpy.mockRestore();
    expect(supervisorAcceptCount).toBe(1);
    expect(onClose).not.toHaveBeenCalled();
    expect(receipts[0]?.mode).toBe("dispatch_supervisor");
    expect(receipts[0]?.dispatchStatus).toBe("accepted");
    expect(receipts[0]?.harnessSync?.synced).toBe(false);

    // 2. Click "重试同步到项目面板": supervisor MUST NOT be dispatched a 2nd time,
    //    receipt keeps `mode: "dispatch_supervisor"` & `dispatchStatus: "accepted"`,
    //    `INDEX.md` stays `已派发主管`, and harnessSync becomes `synced: true`!
    await act(async () =>
      document.body.querySelector<HTMLButtonElement>('[data-testid="export-retry-harness-sync-btn"]')!.click(),
    );
    await vi.waitFor(() => {
      const el = document.body.querySelector('[data-testid="export-harness-sync-receipt"]');
      expect(el?.getAttribute("data-sync-state")).toBe("synced");
    });

    expect(supervisorAcceptCount).toBe(1);
    expect(receipts).toHaveLength(2);
    expect(receipts[1]?.mode).toBe("dispatch_supervisor");
    expect(receipts[1]?.dispatchStatus).toBe("accepted");
    expect(receipts[1]?.harnessSync?.synced).toBe(true);
    const indexMd = fs.readFileSync(path.join(projectDir, "docs", "harness", "discussions", "INDEX.md"), "utf8");
    expect(indexMd).toContain("已派发主管");
    expect(indexMd).not.toContain("已保存（未派发）");
    expect(resolveProjectHarnessPlan(projectDir).todos.some((t) => t.title.includes(approvedText))).toBe(true);
  });
});
