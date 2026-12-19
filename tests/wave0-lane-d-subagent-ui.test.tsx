// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { FleetDeviceDetail, ProjectRecord, ThreadRecord, ToolRecord, TranscriptItem } from "../src/shared/protocol";
import { getComposerEntry, pushComposerFragment, useComposerEnhancements } from "../src/renderer/store/composerEnhancements";
import { clearDraftAttachments, getDraftAttachments, writeDraftEntries } from "../src/renderer/store/draftAttachments";
import { composerPermissionKey } from "../src/renderer/store/keyboardFlow";
import * as workbench from "../src/renderer/store/workbenchStore";
import { AppRightCompanionDock } from "../src/renderer/widgets/AppShell/AppRightCompanionDock";
import { SubagentDrawerView, getSubagentReadOnlyReason } from "../src/renderer/widgets/AppShell/SubagentDrawerView";
import { SubagentPanel } from "../src/renderer/widgets/AppShell/SubagentPanel";
import { ChatComposer } from "../src/renderer/widgets/ChatCore/ChatComposer";
import { ThinkingPreview } from "../src/renderer/widgets/ChatCore/ThinkingPreview";
import { deriveToolChips } from "../src/renderer/features/capabilities/ToolboxView";
import { OpsDeviceDrawer } from "../src/renderer/features/ops/OpsDeviceDrawer";
import type { RightPanelMode } from "../src/renderer/ui";

const cleanups: (() => void)[] = [];
const now = "2026-12-14T12:00:00.000Z";

async function render(element: React.ReactElement) {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(element));
  cleanups.push(() => {
    act(() => root.unmount());
    host.remove();
  });
  return {
    host,
    rerender: async (next: React.ReactElement) => {
      await act(async () => root.render(next));
    },
  };
}

async function flushUi() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function fillInput(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")!.set!;
  setter.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

const makeProject = (overrides: Partial<ProjectRecord> = {}): ProjectRecord => ({
  projectId: "p1",
  machineId: "m1",
  name: "Syn Project",
  cwd: "/tmp/syn",
  isSystem: false,
  archived: false,
  createdAt: now,
  updatedAt: now,
  ...overrides,
});

const makeThread = (overrides: Partial<ThreadRecord> = {}): ThreadRecord => ({
  threadId: "t-parent",
  projectId: "p1",
  entryId: "agy",
  modelId: "gemini-4-neon-high",
  title: "主管对话",
  originKind: "user",
  queuedCount: 0,
  status: "idle",
  archived: false,
  lastActivityAt: now,
  createdAt: now,
  updatedAt: now,
  parentThreadId: null,
  ...overrides,
});

function makeNode(threads: ThreadRecord[], overrides: Partial<workbench.NodeView> = {}): workbench.NodeView {
  return {
    config: { nodeId: "local", label: "WSL", baseUrl: "http://127.0.0.1:4201", token: "", isLocal: true },
    status: "online",
    snapshot: {
      protocolVersion: 1,
      serverVersion: "0.3.7",
      epoch: "ep-1",
      seq: 1,
      machine: { machineId: "m1", name: "WSL", osKind: "linux", hostKind: "wsl", online: true },
      projects: [makeProject()],
      threads,
      entries: [
        {
          id: "agy",
          label: "Antigravity",
          installed: true,
          models: [{ modelId: "gemini-4-neon-high", label: "Neon High" }],
          capabilities: { nativeCompact: false, cancel: true, mcp: true, loadSession: true },
        },
      ],
      terminals: [],
      pendingApprovals: [],
      tools: [],
      schedules: [],
      bots: [],
      workflows: [],
      touchedFilesByThread: {},
    } as unknown as workbench.NodeView["snapshot"],
    ...overrides,
  };
}

beforeEach(() => {
  localStorage.clear();
  useComposerEnhancements.setState({ entries: {}, failedDraftsByKey: {} });
  clearDraftAttachments("subagent:local:t-child-1");
  clearDraftAttachments("subagent:local:t-child-2");
  workbench.useWorkbench.setState({
    nodes: {},
    selected: undefined,
    draftsByThread: {},
    selectedWorkflowIdsByKey: {},
    referencedIdsByKey: {},
    botItemsByThread: {},
    opsVersion: 0,
  });
});

afterEach(() => {
  workbench.connections.delete("local");
  vi.restoreAllMocks();
  delete (window as { synDesktop?: unknown }).synDesktop;
  cleanups.splice(0).reverse().forEach((fn) => fn());
  document.body.innerHTML = "";
});

describe("Wave 0 Lane D: Subagent right drawer, isolation, OpsDeviceDrawer & duration formatting", () => {
  it("1. isolates spawn drafts by nodeId:rootThreadId and drawer drafts (text/fragments/attachments) by subagent:nodeId:childId, and sends fromSubagentDrawer: true", async () => {
    const parent1 = makeThread({ threadId: "t-p1", title: "对话一" });
    const parent2 = makeThread({ threadId: "t-p2", title: "对话二" });
    const child1 = makeThread({ threadId: "t-child-1", title: "前端侦探", parentThreadId: "t-p1" });
    const child2 = makeThread({ threadId: "t-child-2", title: "后端审计", parentThreadId: "t-p1" });
    const node = makeNode([parent1, parent2, child1, child2]);
    workbench.useWorkbench.setState({ nodes: { local: node } });

    vi.spyOn(workbench, "loadBotThreadDetail").mockResolvedValue(undefined as never);
    const sendSpy = vi.fn(async () => ({ thread: child1, runId: "r1", deduplicated: false }));
    vi.spyOn(workbench, "governanceClient").mockReturnValue({
      sendMessage: sendSpy,
      queueMessage: vi.fn(),
      steerMessage: vi.fn(),
      getWorkflows: vi.fn(async () => ({ items: [] })),
    } as never);

    const { host, rerender } = await render(
      <SubagentPanel node={node} thread={parent1} openThread={vi.fn()} />,
    );

    // Spawn draft isolation across root conversations
    const spawnPrompt1 = host.querySelector<HTMLTextAreaElement>('[data-testid="subagent-spawn-prompt"]')!;
    const spawnTitle1 = host.querySelector<HTMLInputElement>('[data-testid="subagent-spawn-title"]')!;
    await act(async () => {
      fillInput(spawnPrompt1, "任务草稿 A");
      fillInput(spawnTitle1, "标题 A");
    });

    await rerender(<SubagentPanel node={node} thread={parent2} openThread={vi.fn()} />);
    expect(host.querySelector<HTMLTextAreaElement>('[data-testid="subagent-spawn-prompt"]')!.value).toBe("");
    expect(host.querySelector<HTMLInputElement>('[data-testid="subagent-spawn-title"]')!.value).toBe("");
    await act(async () => {
      fillInput(host.querySelector<HTMLTextAreaElement>('[data-testid="subagent-spawn-prompt"]')!, "任务草稿 B");
    });

    await rerender(<SubagentPanel node={node} thread={parent1} openThread={vi.fn()} />);
    expect(host.querySelector<HTMLTextAreaElement>('[data-testid="subagent-spawn-prompt"]')!.value).toBe("任务草稿 A");
    expect(host.querySelector<HTMLInputElement>('[data-testid="subagent-spawn-title"]')!.value).toBe("标题 A");

    // 旧预期 → 新预期（2026-12-17 第三波第 2 批拍板）：移除次级「查看」按钮（subagent-open-*），改为单击整张子代理卡（subagent-card-*）直接进右栏抽屉
    expect(host.querySelector('[data-testid="subagent-open-t-child-1"]')).toBeNull();
    await act(async () => {
      host.querySelector<HTMLElement>('[data-testid="subagent-card-t-child-1"]')!.click();
    });
    await flushUi();

    const drawer = host.querySelector('[data-testid="subagent-drawer"]')!;
    expect(drawer).toBeTruthy();
    expect(drawer.querySelector('[data-testid="subagent-drawer-header"]')?.textContent).toContain("前端侦探");
    const box1 = drawer.querySelector<HTMLTextAreaElement>('[data-chat-composer] textarea')!;
    expect(box1.placeholder).toBe("追问 前端侦探...");

    await act(async () => {
      fillInput(box1, "继续检查 CSS");
      pushComposerFragment("subagent:local:t-child-1", "片段内容", "paste");
      writeDraftEntries("subagent:local:t-child-1", [
        { kind: "file", file: new File(["x"], "shot.png", { type: "image/png" }) },
      ]);
    });

    // Switch back to list and open child2 -> zero draft/fragment/attachment leakage
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="subagent-drawer-back-list"]')!.click();
    });
    // 旧预期 → 新预期（2026-12-17 第三波第 2 批拍板）：单击整张子代理卡（subagent-card-*）进入 child2 抽屉
    await act(async () => {
      host.querySelector<HTMLElement>('[data-testid="subagent-card-t-child-2"]')!.click();
    });
    await flushUi();
    const box2 = host.querySelector<HTMLTextAreaElement>('[data-chat-composer] textarea')!;
    expect(box2.placeholder).toBe("追问 后端审计...");
    expect(box2.value).toBe("");
    expect(host.querySelector('[data-fragment-kind="paste"]')).toBeNull();
    expect(getDraftAttachments("subagent:local:t-child-2")).toHaveLength(0);

    // Return to child1 -> draft, fragment and attachment preserved
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="subagent-drawer-back-list"]')!.click();
    });
    // 旧预期 → 新预期（2026-12-17 第三波第 2 批拍板）：单击整张子代理卡（subagent-card-*）重新进入 child1 抽屉
    await act(async () => {
      host.querySelector<HTMLElement>('[data-testid="subagent-card-t-child-1"]')!.click();
    });
    await flushUi();
    const box1Restored = host.querySelector<HTMLTextAreaElement>('[data-chat-composer] textarea')!;
    expect(box1Restored.value).toBe("继续检查 CSS");
    expect(host.querySelector('[data-fragment-kind="paste"]')).toBeTruthy();
    expect(getDraftAttachments("subagent:local:t-child-1")).toHaveLength(1);

    // Clear attachment (to avoid uploadAttachment mock) and send follow-up with fromSubagentDrawer: true
    await act(async () => {
      clearDraftAttachments("subagent:local:t-child-1");
    });
    await act(async () => {
      box1Restored.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await flushUi();
    expect(sendSpy).toHaveBeenCalledWith(
      "t-child-1",
      expect.objectContaining({
        fromSubagentDrawer: true,
        drawerRootThreadId: "t-p1",
        text: "继续检查 CSS片段内容",
      }),
    );
  });

  it("2. lazy-loads tail=80 transcript only when active & open via botItemsByThread + retainBotView, and releases on close", async () => {
    const parent = makeThread({ threadId: "t-parent" });
    const child = makeThread({ threadId: "t-child-lazy", title: "懒加载子代理", parentThreadId: "t-parent" });
    const node = makeNode([parent, child]);
    workbench.useWorkbench.setState({ nodes: { local: node } });

    const releaseSpy = vi.fn();
    const retainSpy = vi.spyOn(workbench, "retainBotView").mockReturnValue(releaseSpy);
    const detailSpy = vi.spyOn(workbench, "loadBotThreadDetail").mockImplementation(async (nodeId, threadId) => {
      workbench.useWorkbench.setState((s) => ({
        botItemsByThread: {
          ...s.botItemsByThread,
          [`${nodeId}:${threadId}`]: [
            {
              itemId: "a-lazy",
              threadId,
              type: "assistant",
              text: "懒加载历史正文",
              createdAt: now,
            },
          ],
        },
      }));
    });
    vi.spyOn(workbench, "governanceClient").mockReturnValue({
      getWorkflows: vi.fn(async () => ({ items: [] })),
    } as never);

    // List view -> zero fetch, zero retain
    const { host, rerender } = await render(
      <SubagentPanel active={false} node={node} thread={parent} openThread={vi.fn()} />,
    );
    expect(detailSpy).not.toHaveBeenCalled();
    expect(retainSpy).not.toHaveBeenCalled();

    // 旧预期 → 新预期（2026-12-17 第三波第 2 批拍板）：移除次级「查看」按钮（subagent-open-*），单击整张子代理卡（subagent-card-*）触发懒加载
    await rerender(<SubagentPanel active={true} node={node} thread={parent} openThread={vi.fn()} />);
    expect(host.querySelector('[data-testid="subagent-open-t-child-lazy"]')).toBeNull();
    await act(async () => {
      host.querySelector<HTMLElement>('[data-testid="subagent-card-t-child-lazy"]')!.click();
    });
    await flushUi();

    expect(retainSpy).toHaveBeenCalledWith("local:t-child-lazy");
    expect(detailSpy).toHaveBeenCalledWith("local", "t-child-lazy", { tail: 80 });
    expect(workbench.useWorkbench.getState().botItemsByThread["local:t-child-lazy"]).toHaveLength(1);
    expect(host.textContent).toContain("懒加载历史正文");

    // Closing drawer (active=false) releases retainBotView immediately
    await rerender(<SubagentPanel active={false} node={node} thread={parent} openThread={vi.fn()} />);
    expect(releaseSpy).toHaveBeenCalledTimes(1);
  });

  it("3. listens to syn:open-subagent-drawer in AppRightCompanionDock even before subagent mode is visited and opens the target child", async () => {
    const parent = makeThread({ threadId: "t-parent" });
    const child = makeThread({ threadId: "t-child-jump", title: "直达子代理", parentThreadId: "t-parent" });
    const node = makeNode([parent, child]);
    workbench.useWorkbench.setState({ nodes: { local: node } });

    vi.spyOn(workbench, "loadBotThreadDetail").mockResolvedValue(undefined as never);
    vi.spyOn(workbench, "governanceClient").mockReturnValue({
      getWorkflows: vi.fn(async () => ({ items: [] })),
    } as never);

    const ensureMode = vi.fn();
    const setRightOpen = vi.fn();
    const rightWidth = { width: 340, drag: () => ({ onPointerDown: () => {} }) } as unknown as ComponentPropsWidth;

    const baseProps = {
      rightDockVisible: false,
      windowsDesktop: false,
      rightWidth,
      rightOpen: false,
      showingRoomDock: false,
      floatingCollapsed: false,
      runningCount: 0,
      p0Summary: { total: 0, threadErrors: 0, approvals: 0, gavels: 0, redRenewals: 0, items: [] },
      activeThreadInfo: { isDraft: true },
      onFloatingCollapsedChange: vi.fn(),
      onJumpP0: vi.fn(),
      onOpenUsage: vi.fn(),
      setRoomDockHost: vi.fn(),
      shownMode: "bot" as RightPanelMode,
      setRightOpen,
      onEnsureRightMode: ensureMode,
      visitedModes: new Set<RightPanelMode>(["bot"]),
      nodes: { local: node },
      node,
      thread: parent,
      showingBot: false,
      draftActive: false,
      onOpenBots: vi.fn(),
      onManageWorkflows: vi.fn(),
      onOpenThread: vi.fn(),
    };

    const { host, rerender } = await render(<AppRightCompanionDock {...baseProps} />);

    await act(async () => {
      window.dispatchEvent(
        new CustomEvent("syn:open-subagent-drawer", {
          detail: { nodeId: "local", projectId: "p1", parentThreadId: "t-parent", subagentThreadId: "t-child-jump" },
        }),
      );
    });
    expect(ensureMode).toHaveBeenCalledWith("subagent");

    await rerender(
      <AppRightCompanionDock
        {...baseProps}
        rightDockVisible={true}
        rightOpen={true}
        shownMode="subagent"
        visitedModes={new Set<RightPanelMode>(["bot", "subagent"])}
      />,
    );
    await flushUi();

    expect(host.querySelector('[data-testid="subagent-drawer"]')?.getAttribute("data-subagent-id")).toBe("t-child-jump");
    expect(host.querySelector('[data-testid="subagent-drawer-header"]')?.textContent).toContain("直达子代理");
  });

  it("4. disables follow-up input with plain-Chinese reason for archived, handed_off, schedule, load_error, error, 0-installed-entries, and offline subagents", async () => {
    const parent = makeThread({ threadId: "t-parent" });
    const archivedChild = makeThread({ threadId: "c-arch", title: "已归档子", parentThreadId: "t-parent", archived: true });
    const handedOffChild = makeThread({
      threadId: "c-handoff",
      title: "已交接子",
      parentThreadId: "t-parent",
      worktree: {
        path: "/tmp/wt",
        branch: "syn/wt",
        baseBranch: "main",
        baseCommit: "abc",
        createdAt: now,
        status: "handed_off",
        handedOffTo: "t-next",
      },
    } as Partial<ThreadRecord>);
    const scheduleChild = makeThread({
      threadId: "c-sched",
      title: "定时子任务",
      parentThreadId: "t-parent",
      originKind: "schedule",
    });
    const loadErrChild = makeThread({
      threadId: "c-err",
      title: "加载失败子",
      parentThreadId: "t-parent",
      status: "load_error",
    });
    const execErrChild = makeThread({
      threadId: "c-exec-err",
      title: "执行报错子",
      parentThreadId: "t-parent",
      status: "error",
    });

    const node = makeNode([parent, archivedChild, handedOffChild, scheduleChild, loadErrChild, execErrChild]);
    workbench.useWorkbench.setState({ nodes: { local: node } });
    vi.spyOn(workbench, "loadBotThreadDetail").mockResolvedValue(undefined as never);
    vi.spyOn(workbench, "governanceClient").mockReturnValue({
      getWorkflows: vi.fn(async () => ({ items: [] })),
    } as never);

    const cases: { threadId: string; expectText: string }[] = [
      { threadId: "c-arch", expectText: "已归档" },
      { threadId: "c-handoff", expectText: "交接" },
      { threadId: "c-sched", expectText: "定时任务" },
      { threadId: "c-err", expectText: "加载失败" },
      { threadId: "c-exec-err", expectText: "执行报错" },
    ];

    for (const c of cases) {
      const { host } = await render(<SubagentPanel node={node} thread={parent} openThread={vi.fn()} />);
      await act(async () => {
        window.dispatchEvent(
          new CustomEvent("syn:open-subagent-drawer", {
            detail: { nodeId: "local", subagentThreadId: c.threadId },
          }),
        );
      });
      await flushUi();
      const banner = host.querySelector('[data-testid="subagent-drawer-readonly-banner"]');
      const ta = host.querySelector<HTMLTextAreaElement>('[data-chat-composer] textarea')!;
      expect(banner?.textContent).toContain(c.expectText);
      expect(ta.disabled).toBe(true);
      expect(ta.placeholder).toContain(c.expectText);
    }

    // Snapshot loaded with 0 installed entries -> disabled with plain-Chinese reason; missing snapshot -> not treated as uninstalled
    expect(getSubagentReadOnlyReason(makeThread({ threadId: "c-ok" }), [], true, undefined)).toBeUndefined();
    const zeroInstalledNode = makeNode([parent, makeThread({ threadId: "c-zero", title: "无驱动子", parentThreadId: "t-parent" })]);
    zeroInstalledNode.snapshot!.entries = [];
    workbench.useWorkbench.setState({ nodes: { local: zeroInstalledNode } });
    const { host: zeroHost } = await render(<SubagentPanel node={zeroInstalledNode} thread={parent} openThread={vi.fn()} />);
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent("syn:open-subagent-drawer", { detail: { nodeId: "local", subagentThreadId: "c-zero" } }),
      );
    });
    await flushUi();
    expect(zeroHost.querySelector('[data-testid="subagent-drawer-readonly-banner"]')?.textContent).toContain("未安装该子代理所属驱动");
    expect(zeroHost.querySelector<HTMLTextAreaElement>('[data-chat-composer] textarea')!.disabled).toBe(true);

    const offlineNode = makeNode([parent, makeThread({ threadId: "c-off", title: "离线子", parentThreadId: "t-parent" })], {
      status: "offline",
    });
    const { host: offHost } = await render(<SubagentPanel node={offlineNode} thread={parent} openThread={vi.fn()} />);
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent("syn:open-subagent-drawer", { detail: { nodeId: "local", subagentThreadId: "c-off" } }),
      );
    });
    await flushUi();
    expect(offHost.querySelector('[data-testid="subagent-drawer-readonly-banner"]')?.textContent).toContain("离线");
    expect(offHost.querySelector<HTMLTextAreaElement>('[data-chat-composer] textarea')!.disabled).toBe(true);
  });

  it("5. enforces Shift+Tab main-chat isolation and unified Esc hierarchy (popup -> restore expanded -> close drawer)", async () => {
    // Shift+Tab isolation
    const mainBox = document.createElement("div");
    mainBox.setAttribute("data-chat-composer", "");
    const mainTa = document.createElement("textarea");
    mainBox.append(mainTa);

    const drawerWrap = document.createElement("div");
    drawerWrap.setAttribute("data-subagent-drawer", "true");
    const drawerComposer = document.createElement("div");
    drawerComposer.setAttribute("data-chat-composer", "");
    const drawerTa = document.createElement("textarea");
    drawerComposer.append(drawerTa);
    drawerWrap.append(drawerComposer);
    document.body.append(mainBox, drawerWrap);

    expect(composerPermissionKey({ key: "Tab", shiftKey: true }, mainTa)).toBe(true);
    expect(composerPermissionKey({ key: "Tab", shiftKey: true }, drawerTa)).toBe(false);

    // Esc hierarchy via AppRightCompanionDock
    const setRightOpen = vi.fn();
    const parent = makeThread({ threadId: "t-parent" });
    const child = makeThread({ threadId: "t-c1", title: "Esc 测试子代理", parentThreadId: "t-parent" });
    const node = makeNode([parent, child]);
    workbench.useWorkbench.setState({ nodes: { local: node } });

    const rightWidth = { width: 340, drag: () => ({ onPointerDown: () => {} }) } as unknown as ComponentPropsWidth;
    const dockProps = {
      rightDockVisible: true,
      windowsDesktop: false,
      rightWidth,
      rightOpen: true,
      showingRoomDock: false,
      floatingCollapsed: false,
      runningCount: 0,
      p0Summary: { total: 0, threadErrors: 0, approvals: 0, gavels: 0, redRenewals: 0, items: [] },
      activeThreadInfo: { isDraft: true },
      onFloatingCollapsedChange: vi.fn(),
      onJumpP0: vi.fn(),
      onOpenUsage: vi.fn(),
      setRoomDockHost: vi.fn(),
      shownMode: "subagent" as RightPanelMode,
      setRightOpen,
      visitedModes: new Set<RightPanelMode>(["subagent"]),
      nodes: { local: node },
      node,
      thread: parent,
      showingBot: false,
      draftActive: false,
      onOpenBots: vi.fn(),
      onManageWorkflows: vi.fn(),
      onOpenThread: vi.fn(),
    };

    await render(<AppRightCompanionDock {...dockProps} />);

    // Level 1: open listbox popup blocks drawer Esc
    const listbox = document.createElement("div");
    listbox.setAttribute("role", "listbox");
    document.body.append(listbox);
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(setRightOpen).not.toHaveBeenCalled();
    listbox.remove();

    // 旧预期 → 新预期（2026-12-17 第三波第 2 批拍板 + R1 NB4 拆净废弃参数）：子代理移除放大/还原态，Esc 仅保留 popup -> 关闭抽屉两级
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(setRightOpen).toHaveBeenCalledWith(false);
  });

  it("6. prevents async readClipboardFiles from polluting switched composer and skips hidden: true items on ArrowUp", async () => {
    const node = makeNode([makeThread({ threadId: "t-c1" }), makeThread({ threadId: "t-c2" })]);
    workbench.useWorkbench.setState({ nodes: { local: node } });

    let resolveClipboard!: (paths: string[]) => void;
    (window as { synDesktop?: { readClipboardFiles: () => Promise<string[]> } }).synDesktop = {
      readClipboardFiles: () =>
        new Promise<string[]>((resolve) => {
          resolveClipboard = resolve;
        }),
    };

    const onChange1 = vi.fn();
    const onChange2 = vi.fn();
    const { host, rerender } = await render(
      <ChatComposer
        draftKey="subagent:local:t-c1"
        nodeId="local"
        value=""
        onChange={onChange1}
        onSend={vi.fn()}
        canSend={true}
      />,
    );

    const ta = host.querySelector<HTMLTextAreaElement>("textarea")!;
    await act(async () => {
      const pasteEvent = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(pasteEvent, "clipboardData", {
        value: { files: [], getData: () => "" },
      });
      ta.dispatchEvent(pasteEvent);
    });

    // Switch to another subagent composer before clipboard resolves
    await rerender(
      <ChatComposer
        draftKey="subagent:local:t-c2"
        nodeId="local"
        value=""
        onChange={onChange2}
        onSend={vi.fn()}
        canSend={true}
      />,
    );

    await act(async () => {
      resolveClipboard(["/tmp/clipboard-pic.png"]);
      await Promise.resolve();
    });

    expect(onChange2).not.toHaveBeenCalledWith(expect.stringContaining("clipboard-pic.png"));
    expect(getComposerEntry("subagent:local:t-c1").draft?.text).toContain("/tmp/clipboard-pic.png");
    expect(workbench.useWorkbench.getState().draftsByThread["subagent:local:t-c1"]).toContain("/tmp/clipboard-pic.png");

    // ArrowUp history skips item.hidden === true
    let val = "";
    const onChangeHist = vi.fn((t: string) => {
      val = t;
    });
    const historyItems: TranscriptItem[] = [
      { itemId: "u1", threadId: "t-c2", type: "user", text: "普通历史提问", createdAt: now },
      { itemId: "u2", threadId: "t-c2", type: "user", text: "隐藏系统注入消息", hidden: true, createdAt: now },
    ];
    const { host: histHost } = await render(
      <ChatComposer
        draftKey="subagent:local:t-c2-hist"
        nodeId="local"
        historyItems={historyItems}
        mentions={{
          nodeId: "local",
          threadId: "t-c2",
          refs: [],
          changeRefs: vi.fn(),
          command: vi.fn(),
        }}
        value={val}
        onChange={onChangeHist}
        onSend={vi.fn()}
        canSend={true}
      />,
    );
    const taHist = histHost.querySelector<HTMLTextAreaElement>("textarea")!;
    await act(async () => {
      taHist.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true }));
    });
    expect(onChangeHist).toHaveBeenCalledWith("普通历史提问");
    expect(onChangeHist).not.toHaveBeenCalledWith("隐藏系统注入消息");
  });

  it("7. OpsDeviceDrawer clears old device details immediately on switch and rejects mismatched/stale id responses", async () => {
    let resolveHostB!: (v: FleetDeviceDetail) => void;
    const hostBPromise = new Promise<FleetDeviceDetail>((r) => {
      resolveHostB = r;
    });

    const hostADetail: FleetDeviceDetail = {
      id: "host-a",
      name: "Host A",
      scanFile: null,
      scannedAt: now,
      ageMs: 0,
      freshness: "fresh",
      status: "ok",
      uptime: "1d",
      issues: [],
      services: { core: ["HOST_A_SERVICE"] },
      timers: [],
      crons: [],
      ports: [],
      unclaimedPorts: [],
      diff: { prevScanDate: null, added: [], removed: [] },
      source: "raw_scan",
    };

    const api = {
      opsDeviceDetail: vi.fn((devId: string) =>
        devId === "host-a" ? Promise.resolve(hostADetail) : hostBPromise,
      ),
    };
    vi.spyOn(workbench, "governanceClient").mockReturnValue(api as never);

    const { rerender } = await render(
      <OpsDeviceDrawer
        id="local"
        device="host-a"
        close={vi.fn()}
        now={Date.parse(now)}
        onOpenServiceLog={vi.fn()}
      />,
    );
    await flushUi();
    expect(document.querySelector('[data-testid="ops-device-drawer"]')?.textContent).toContain("HOST_A_SERVICE");

    // Switch to host-b while host-b is still loading -> HOST_A_SERVICE must disappear immediately and loading indicator shows
    await rerender(
      <OpsDeviceDrawer
        id="local"
        device="host-b"
        close={vi.fn()}
        now={Date.parse(now)}
        onOpenServiceLog={vi.fn()}
      />,
    );
    const drawerDuringLoad = document.querySelector('[data-testid="ops-device-drawer"]')!;
    expect(drawerDuringLoad.textContent).not.toContain("HOST_A_SERVICE");
    expect(drawerDuringLoad.querySelector('[data-testid="drawer-detail-loading"]')).toBeTruthy();

    // If host-b resolves with mismatched id "host-a", discard it cleanly
    await act(async () => {
      resolveHostB({ ...hostADetail, id: "host-a", services: { core: ["MISMATCHED_A_SERVICE"] } });
      await Promise.resolve();
    });
    await flushUi();
    const drawerAfterMismatch = document.querySelector('[data-testid="ops-device-drawer"]')!;
    expect(drawerAfterMismatch.textContent).not.toContain("MISMATCHED_A_SERVICE");
    expect(drawerAfterMismatch.textContent).toContain("不匹配");
  });

  it("8. ThinkingPreview and ToolboxView format > 60 min durations as hours via shared formatDuration (65 min -> 1h 5m)", async () => {
    const sixtyFiveMinMs = 65 * 60_000;
    const { host } = await render(
      <ThinkingPreview
        thoughts={[{ itemId: "th-1", text: "长时间推演内容", createdAt: now }]}
        durationMs={sixtyFiveMinMs}
      />,
    );
    expect(host.querySelector('[data-testid="thinking-preview"]')?.textContent).toContain("已思考 1h 5m");
    expect(host.querySelector('[data-testid="thinking-preview"]')?.textContent).not.toContain("65m");

    const tool: ToolRecord = {
      toolId: "tool-1",
      name: "长跑脚本",
      purpose: "只读检查",
      kind: "oneshot",
      command: "echo ok",
      cwd: "/tmp/work",
      status: "stopped",
      lastDurationMs: sixtyFiveMinMs,
      createdAt: now,
      updatedAt: now,
    };
    const chips = deriveToolChips(tool);
    expect(chips).toContain("上次耗时 1h 5m");
  });

  it("9. P1-5: loadBotThreadDetail({ tail: 80 }) buffers mid-load WS deltas and replays seq > detail.seq in order", async () => {
    const child = makeThread({ threadId: "t-stream-child", title: "流式子代理", parentThreadId: "t-parent" });
    const node = makeNode([makeThread({ threadId: "t-parent" }), child]);
    workbench.useWorkbench.setState({ nodes: { local: node } });

    let resolveDetail!: (v: unknown) => void;
    const getDetailSpy = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveDetail = resolve;
        }),
    );
    workbench.connections.set("local", {
      client: { getThreadDetail: getDetailSpy } as never,
      socket: {} as never,
    });

    const reading = workbench.loadBotThreadDetail("local", "t-stream-child", { tail: 80 });
    expect(getDetailSpy).toHaveBeenCalledWith("t-stream-child", undefined, { tail: 80 });

    // Mid-load WS delta arrives at seq=3 and seq=4 before HTTP response returns at seq=2
    workbench.applyWorkbenchEvent(
      "local",
      { type: "assistant-delta", threadId: "t-stream-child", itemId: "a1", delta: " world" },
      { epoch: "ep-1", seq: 3 },
    );
    workbench.applyWorkbenchEvent(
      "local",
      { type: "assistant-delta", threadId: "t-stream-child", itemId: "a1", delta: "!" },
      { epoch: "ep-1", seq: 4 },
    );

    resolveDetail({
      epoch: "ep-1",
      seq: 2,
      thread: child,
      items: [{ itemId: "a1", threadId: "t-stream-child", type: "assistant", text: "hello", createdAt: now }],
      pendingApprovals: [],
      touchedFiles: [],
    });
    await reading;

    // Duplicate seq=4 is ignored; seq=5 appends cleanly
    workbench.applyWorkbenchEvent(
      "local",
      { type: "assistant-delta", threadId: "t-stream-child", itemId: "a1", delta: "!" },
      { epoch: "ep-1", seq: 4 },
    );
    workbench.applyWorkbenchEvent(
      "local",
      { type: "assistant-delta", threadId: "t-stream-child", itemId: "a1", delta: " done" },
      { epoch: "ep-1", seq: 5 },
    );

    const items = workbench.useWorkbench.getState().botItemsByThread["local:t-stream-child"];
    expect(items).toHaveLength(1);
    expect((items[0] as Extract<TranscriptItem, { type: "assistant" }>).text).toBe("hello world! done");
  });

  it("10. P1-6 & P1-9 & P2-1: preserves concurrent typing during send, blocks /btw, hides lifecycle slash commands, and resets fullscreen on open-in-main", async () => {
    const parent = makeThread({ threadId: "t-parent" });
    const child = makeThread({ threadId: "t-child-send", title: "追问子代理", parentThreadId: "t-parent" });
    const node = makeNode([parent, child]);
    workbench.useWorkbench.setState({ nodes: { local: node } });
    vi.spyOn(workbench, "loadBotThreadDetail").mockResolvedValue(undefined as never);

    let resolveSend!: (v: unknown) => void;
    const sendSpy = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveSend = resolve;
        }),
    );
    vi.spyOn(workbench, "governanceClient").mockReturnValue({
      sendMessage: sendSpy,
      queueMessage: vi.fn(),
      steerMessage: vi.fn(),
      getWorkflows: vi.fn(async () => ({ items: [] })),
    } as never);

    const onOpenInMain = vi.fn();
    // 旧预期 → 新预期（2026-12-17 第三波第 2 批拍板）：SubagentDrawerView 移除 expanded / onToggleExpanded 及放大按钮
    const { host } = await render(
      <SubagentDrawerView
        active={true}
        node={node}
        child={child}
        rootThreadId="t-parent"
        defaultModelByEntry={{ agy: "gemini-4-neon-high" }}
        onBackToList={vi.fn()}
        onOpenInMain={onOpenInMain}
      />,
    );
    await flushUi();
    expect(host.querySelector('[data-testid="subagent-drawer-expand-toggle"]')).toBeNull();

    const ta = host.querySelector<HTMLTextAreaElement>('[data-chat-composer] textarea')!;
    // Typing "/" in SubagentDrawerView must NOT open popover with /btw, /new, /fork, /compact, /handoff
    await act(async () => {
      fillInput(ta, "/");
    });
    expect(document.body.querySelector('[role="listbox"]')).toBeNull();

    // Submitting "/btw ..." is blocked locally and preserves draft
    await act(async () => {
      fillInput(ta, "/btw 临时问一句");
    });
    await act(async () => {
      ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(sendSpy).not.toHaveBeenCalled();
    expect(host.querySelector('[data-testid="subagent-drawer-btw-hint"]')?.textContent).toContain("暂不支持 /btw");
    expect(ta.value).toBe("/btw 临时问一句");

    // Start valid send, then type new text + add ref while send is in-flight
    await act(async () => {
      fillInput(ta, "第一条追问");
      workbench.setThreadReferences("subagent:local:t-child-send", ["ref-1"]);
    });
    await act(async () => {
      ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(sendSpy).toHaveBeenCalledTimes(1);

    await act(async () => {
      fillInput(ta, "发送期间新打的草稿");
      workbench.setThreadReferences("subagent:local:t-child-send", ["ref-1", "ref-2"]);
    });

    await act(async () => {
      resolveSend({ thread: child, runId: "r-send", deduplicated: false });
      await Promise.resolve();
    });
    await flushUi();

    expect(workbench.useWorkbench.getState().draftsByThread["subagent:local:t-child-send"]).toBe("发送期间新打的草稿");
    expect(workbench.useWorkbench.getState().referencedIdsByKey["subagent:local:t-child-send"]).toEqual(["ref-2"]);
  });

  it("11. P1-7 & P2-1: persists spawn drafts in localStorage, preserves prompt into child drawer on initial send failure, and resets expanded on open-in-main", async () => {
    const parent = makeThread({ threadId: "t-parent" });
    const createdChild = makeThread({ threadId: "t-child-new", title: "新子代理", parentThreadId: "t-parent" });
    const node = makeNode([parent]);
    workbench.useWorkbench.setState({ nodes: { local: node } });
    vi.spyOn(workbench, "loadBotThreadDetail").mockResolvedValue(undefined as never);
    vi.spyOn(workbench, "governanceClient").mockReturnValue({
      getWorkflows: vi.fn(async () => ({ items: [] })),
    } as never);

    const { host, rerender } = await render(<SubagentPanel node={node} thread={parent} openThread={vi.fn()} />);
    await act(async () => {
      fillInput(host.querySelector<HTMLInputElement>('[data-testid="subagent-spawn-title"]')!, "持久标题");
      fillInput(host.querySelector<HTMLTextAreaElement>('[data-testid="subagent-spawn-prompt"]')!, "重要任务说明");
    });

    // Unmount and remount to simulate page refresh -> spawn draft survives via localStorage
    cleanups.pop()?.();
    const { host: remountedHost, rerender: rerenderRemounted } = await render(
      <SubagentPanel node={node} thread={parent} openThread={vi.fn()} />,
    );
    expect(remountedHost.querySelector<HTMLInputElement>('[data-testid="subagent-spawn-title"]')!.value).toBe("持久标题");
    expect(remountedHost.querySelector<HTMLTextAreaElement>('[data-testid="subagent-spawn-prompt"]')!.value).toBe("重要任务说明");

    // 1) createThread fails -> title & prompt remain intact in spawn form
    const createSpy = vi.spyOn(workbench, "createThread").mockRejectedValueOnce(new Error("网络超时"));
    await act(async () => {
      remountedHost.querySelector<HTMLFormElement>('[data-testid="subagent-spawn-form"]')!.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
    });
    await flushUi();
    expect(remountedHost.querySelector<HTMLInputElement>('[data-testid="subagent-spawn-title"]')!.value).toBe("持久标题");
    expect(remountedHost.querySelector<HTMLTextAreaElement>('[data-testid="subagent-spawn-prompt"]')!.value).toBe("重要任务说明");

    // 2) createThread succeeds, initial send fails -> opens child drawer with prompt prefilled & clears spawn form
    createSpy.mockImplementationOnce(async () => {
      workbench.applyWorkbenchEvent("local", { type: "thread-updated", thread: createdChild });
      return createdChild as never;
    });
    vi.spyOn(workbench, "sendMessageToNode").mockRejectedValueOnce(new Error("套餐额度不足"));

    const openThreadSpy = vi.fn();
    // 旧预期 → 新预期（2026-12-17 第三波第 2 批拍板）：SubagentPanel 移除 expanded / onToggleExpanded，点击「在主对话窗口打开」直接回调 openThread
    await rerenderRemounted(
      <SubagentPanel
        node={workbench.useWorkbench.getState().nodes.local}
        thread={parent}
        openThread={openThreadSpy}
      />,
    );
    await act(async () => {
      remountedHost.querySelector<HTMLFormElement>('[data-testid="subagent-spawn-form"]')!.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
    });
    await flushUi();

    expect(workbench.useWorkbench.getState().draftsByThread["subagent:local:t-child-new"]).toBe("重要任务说明");
    expect(remountedHost.querySelector('[data-testid="subagent-drawer"]')?.getAttribute("data-subagent-id")).toBe("t-child-new");
    expect(remountedHost.querySelector('[data-testid="subagent-drawer-expand-toggle"]')).toBeNull();
    expect(remountedHost.querySelector<HTMLTextAreaElement>('[data-chat-composer] textarea')!.value).toBe("重要任务说明");

    // Clicking "在主对话窗口打开" directly opens child thread in main view (no expand state to reset)
    await act(async () => {
      remountedHost.querySelector<HTMLButtonElement>('[data-testid="subagent-drawer-open-main"]')!.click();
    });
    expect(openThreadSpy).toHaveBeenCalledWith("local", "t-child-new");
  });

  it("10. Astra R2 P1-6: pasting a 1,500-char long fragment while first message is sending preserves the fragment & persisted draft", async () => {
    const parent = makeThread({ threadId: "t-parent-frag", title: "父会话" });
    const child = makeThread({ threadId: "t-child-frag", parentThreadId: parent.threadId, title: "子会话" });
    const node = makeNode([parent, child]);
    workbench.useWorkbench.setState((s) => ({ nodes: { ...s.nodes, local: node } }));

    let resolveSend!: () => void;
    const sendPromise = new Promise<void>((res) => {
      resolveSend = res;
    });
    const fakeGov = {
      sendMessage: vi.fn(async () => {
        await sendPromise;
        return { thread: child, runId: "r1", deduplicated: false };
      }),
      queueMessage: vi.fn(),
      steerMessage: vi.fn(),
    };
    vi.spyOn(workbench, "governanceClient").mockReturnValue(fakeGov as never);
    vi.spyOn(workbench, "loadBotThreadDetail").mockResolvedValue(undefined);

    const draftKey = "subagent:local:t-child-frag";
    workbench.setThreadDraft(draftKey, "第一条短追问");

    // 旧预期 → 新预期（2026-12-17 第三波第 2 批拍板）：SubagentDrawerView 移除 expanded / onToggleExpanded 属性
    const { host } = await render(
      <SubagentDrawerView
        active={true}
        node={workbench.useWorkbench.getState().nodes.local}
        child={child}
        rootThreadId={parent.threadId}
        defaultModelByEntry={{ agy: "gemini-4-neon" }}
        onBackToList={() => {}}
        onOpenInMain={() => {}}
      />,
    );
    await flushUi();

    // Trigger send of first message
    await act(async () => {
      const sendBtn = host.querySelector<HTMLButtonElement>('[data-chat-composer] button[aria-label="发送"]')!;
      sendBtn.click();
    });

    // While send is in flight, paste a 1,500-char long fragment
    const longPaste = "长文片段".repeat(400);
    await act(async () => {
      pushComposerFragment(draftKey, longPaste, "paste");
    });
    expect(getComposerEntry(draftKey).fragments).toHaveLength(1);

    // Resolve first send -> new 1,500-char fragment MUST survive!
    await act(async () => {
      resolveSend();
      await sendPromise;
    });
    await flushUi();

    expect(getComposerEntry(draftKey).fragments).toHaveLength(1);
    expect(getComposerEntry(draftKey).fragments[0]?.text).toBe(longPaste);
    expect(getComposerEntry(draftKey).draft?.fragments).toHaveLength(1);
  });
});

type ComponentPropsWidth = React.ComponentProps<typeof AppRightCompanionDock>["rightWidth"];
