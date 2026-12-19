// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { ProjectRecord, ThreadRecord } from "../src/shared/protocol";
import { getComposerEntry, useComposerEnhancements } from "../src/renderer/store/composerEnhancements";
import { ChatComposer } from "../src/renderer/widgets/ChatCore/ChatComposer";
import { FloatingActionCard } from "../src/renderer/widgets/AppShell/FloatingActionCard";
import { QuotaProvider } from "../src/renderer/widgets/AppShell/SidebarQuotaStrip";
import { collapsedProjectColor, Sidebar } from "../src/renderer/widgets/AppShell/Sidebar";
import {
  collectSubagentChildren,
  collectVisibleParentIds,
  formatSubagentSummaryFragment,
  isFoldedSubagent,
  resolveSubagentRootThread,
  SubagentPanel,
} from "../src/renderer/widgets/AppShell/SubagentPanel";
import { RightPanelContext } from "../src/renderer/ui";
import * as workbench from "../src/renderer/store/workbenchStore";

const cleanups: (() => void)[] = [];

beforeEach(() => {
  localStorage.clear();
  useComposerEnhancements.setState({ entries: {} });
});

afterEach(() => {
  vi.restoreAllMocks();
  cleanups.splice(0).reverse().forEach((fn) => fn());
  document.body.innerHTML = "";
});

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
  return host;
}

const now = "2026-12-05T04:00:00.000Z";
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

function makeNode(threads: ThreadRecord[], projects: ProjectRecord[] = [makeProject()]): workbench.NodeView {
  return {
    config: { nodeId: "local", label: "WSL", baseUrl: "http://127.0.0.1:4201", token: "", isLocal: true },
    status: "online",
    snapshot: {
      protocolVersion: 1,
      serverVersion: "0.2.6",
      machine: { machineId: "m1", name: "WSL", osKind: "linux", hostKind: "wsl", online: true },
      projects,
      threads,
      entries: [
        {
          id: "agy",
          label: "Antigravity",
          installed: true,
          models: [],
          capabilities: { nativeCompact: false, cancel: true, mcp: true, loadSession: true },
        },
      ],
      terminals: [],
      pendingApprovals: [],
      tools: [],
      schedules: [],
      bots: [],
      touchedFilesByThread: {},
    } as unknown as workbench.NodeView["snapshot"],
  } as unknown as workbench.NodeView;
}

describe("v026 Stage 2 Subagent UI (S4, S5, S6, S7, S8, MF-3)", () => {
  it("S4 & S6: hides ONLY AI children in Sidebar, keeps manual/fork/supervisor visible, removes child counters & project error red dot, unhides on parent archive", async () => {
    const parent = makeThread({ threadId: "t-parent", title: "主管对话" });
    const childRunning = makeThread({
      threadId: "t-child-run",
      title: "AI 侦探 1",
      status: "running",
      parentThreadId: "t-parent",
      lastActivityAt: "2026-12-05T04:02:00.000Z",
    });
    const childErr = makeThread({
      threadId: "t-child-err",
      title: "AI 写手报错",
      status: "error",
      errorMessage: "boom",
      parentThreadId: "t-parent",
      lastActivityAt: "2026-12-05T04:01:00.000Z",
    });
    const manual = makeThread({ threadId: "t-manual", title: "手动新建对话", parentThreadId: null });
    const forked = makeThread({
      threadId: "t-fork",
      title: "手动分叉对话",
      previousThreadId: "t-parent",
      parentThreadId: null,
    });

    const node = makeNode([parent, childRunning, childErr, manual, forked]);
    workbench.useWorkbench.setState({ nodes: { local: node }, selected: { nodeId: "local", threadId: "t-parent" } });

    const host = await render(
      <Sidebar
        view="chat"
        setView={() => {}}
        openDialog={() => {}}
        onNewChat={() => {}}
      />,
    );

    expect(host.querySelector('[data-thread-id="t-parent"]')).toBeTruthy();
    expect(host.querySelector('[data-thread-id="t-manual"]')).toBeTruthy();
    expect(host.querySelector('[data-thread-id="t-fork"]')).toBeTruthy();
    expect(host.querySelector('[data-thread-id="t-child-run"]')).toBeNull();
    expect(host.querySelector('[data-thread-id="t-child-err"]')).toBeNull();

    const badge = host.querySelector<HTMLButtonElement>('[data-testid="thread-subagent-badge"]');
    expect(badge).toBeNull();
    expect(host.textContent).not.toMatch(/\d+ 子/);
    expect(host.querySelector('[data-thread-id="t-parent"] [data-background-waiting="true"]')).toBeTruthy();
    expect(host.querySelector('[data-thread-id="t-parent"]')?.parentElement?.querySelector('[title="归档"]')?.className).toContain("absolute");

    expect(collapsedProjectColor([parent, childRunning, childErr])).toBe("bg-destructive");

    const activeIdsWhenParentArchived = new Set([childRunning.threadId, childErr.threadId, manual.threadId]);
    expect(isFoldedSubagent(childRunning, activeIdsWhenParentArchived)).toBe(false);
    expect(isFoldedSubagent(childErr, activeIdsWhenParentArchived)).toBe(false);
  });

  it("MF-3 (S4/S6): multi-level A -> B -> C keeps C in the right-hand SubagentPanel with zero invisible orphans, and unhides C if B is archived", async () => {
    const a = makeThread({ threadId: "t-a", title: "主管 A" });
    const b = makeThread({
      threadId: "t-b",
      title: "一级子代理 B",
      status: "idle",
      parentThreadId: "t-a",
      lastActivityAt: "2026-12-05T04:01:00.000Z",
    });
    const c = makeThread({
      threadId: "t-c",
      title: "二级子代理 C",
      status: "error",
      errorMessage: "nested failure",
      parentThreadId: "t-b",
      lastActivityAt: "2026-12-05T04:02:00.000Z",
    });
    const all = [a, b, c];
    const projects = [makeProject()];

    // Both B and C resolve up to root A and appear under A's SubagentPanel descendants
    expect(resolveSubagentRootThread(b, all, projects)?.threadId).toBe("t-a");
    expect(resolveSubagentRootThread(c, all, projects)?.threadId).toBe("t-a");
    expect(collectSubagentChildren(a, all, projects).map((t) => t.threadId)).toEqual(["t-c", "t-b"]);

    // Sidebar hides B & C, displays "2 子" with error red dot on A
    const node = makeNode(all, projects);
    workbench.useWorkbench.setState({ nodes: { local: node }, selected: { nodeId: "local", threadId: "t-a" } });
    const sideHost = await render(
      <Sidebar view="chat" setView={() => {}} openDialog={() => {}} onNewChat={() => {}} />,
    );
    expect(sideHost.querySelector('[data-thread-id="t-a"]')).toBeTruthy();
    expect(sideHost.querySelector('[data-thread-id="t-b"]')).toBeNull();
    expect(sideHost.querySelector('[data-thread-id="t-c"]')).toBeNull();
    const badge = sideHost.querySelector<HTMLButtonElement>('[data-testid="thread-subagent-badge"]');
    expect(badge).toBeNull();
    expect(sideHost.textContent).not.toMatch(/\d+ 子/);

    // SubagentPanel renders BOTH B and C (with C showing "派生自「一级子代理 B」")
    const panelHost = await render(<SubagentPanel node={node} thread={a} openThread={() => {}} />);
    expect(panelHost.querySelector('[data-testid="subagent-card-t-b"]')).toBeTruthy();
    expect(panelHost.querySelector('[data-testid="subagent-card-t-c"]')).toBeTruthy();
    expect(panelHost.textContent).toContain("派生自「一级子代理 B」");

    // If intermediate parent B is archived, C is no longer folded -> visible as top-level (zero invisible orphan)
    const archivedB = { ...b, archived: true };
    const visAfterArchive = collectVisibleParentIds([a, archivedB, c], projects);
    expect(isFoldedSubagent(c, visAfterArchive)).toBe(false);
  });

  it("S5 & S7: SubagentPanel supports spawn, cancel, quote via pushComposerFragment, promote, and isolates Bots", async () => {
    const parent = makeThread({ threadId: "t-parent", title: "主管对话" });
    const childRun = makeThread({
      threadId: "t-child-1",
      title: "子代理任务",
      status: "running",
      parentThreadId: "t-parent",
    });
    const botChild = makeThread({
      threadId: "t-bot-1",
      title: "机器人会话",
      originKind: "bot",
      botId: "bot-alpha",
      parentThreadId: "t-parent",
    });
    const node = makeNode([parent, childRun, botChild]);

    expect(collectSubagentChildren(parent, [parent, childRun, botChild]).map((t) => t.threadId)).toEqual(["t-child-1"]);

    const cancelSpy = vi.spyOn(workbench, "cancelThread").mockResolvedValue({} as never);
    const updateSpy = vi.spyOn(workbench, "updateThread").mockResolvedValue({ ...childRun, parentThreadId: null } as never);
    const detailSpy = vi.spyOn(workbench, "fetchThreadDetail").mockResolvedValue({
      thread: childRun,
      items: [{ itemId: "a1", type: "assistant", text: "侦探结论：全部验证通过", createdAt: now }],
    } as never);
    const createSpy = vi.spyOn(workbench, "createThread").mockResolvedValue(
      makeThread({ threadId: "t-child-new", title: "新子代理", parentThreadId: "t-parent" }) as never,
    );
    const sendSpy = vi.spyOn(workbench, "sendMessageToNode").mockResolvedValue({} as never);

    const openThread = vi.fn();
    const host = await render(<SubagentPanel node={node} thread={parent} openThread={openThread} />);

    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="subagent-cancel-t-child-1"]')!.click());
    expect(cancelSpy).toHaveBeenCalledWith("t-child-1", "local");

    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="subagent-quote-t-child-1"]')!.click());
    expect(detailSpy).toHaveBeenCalledWith("local", "t-child-1", { tail: 50 });
    const entry = getComposerEntry("local:t-parent");
    expect(entry.fragments).toHaveLength(1);
    expect(entry.fragments[0].kind).toBe("subagent");
    expect(entry.fragments[0].text).toContain("侦探结论：全部验证通过");

    const composerHost = await render(
      <ChatComposer
        draftKey="local:t-parent"
        value=""
        onChange={() => {}}
        onSend={() => {}}
        canSend={true}
        placeholder="输入消息"
      />,
    );
    expect(composerHost.querySelector('[data-fragment-kind="subagent"]')?.textContent).toContain("子代理摘要");

    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="subagent-promote-t-child-1"]')!.click());
    expect(updateSpy).toHaveBeenCalledWith("local", "t-child-1", { parentThreadId: null });

    const promptEl = host.querySelector<HTMLTextAreaElement>('[data-testid="subagent-spawn-prompt"]')!;
    const titleEl = host.querySelector<HTMLInputElement>('[data-testid="subagent-spawn-title"]')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
      setter.call(promptEl, "帮我检查日志");
      promptEl.dispatchEvent(new Event("input", { bubbles: true }));
      const titleSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      titleSetter.call(titleEl, "日志侦探");
      titleEl.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      host.querySelector<HTMLFormElement>('[data-testid="subagent-spawn-form"]')!.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
    });
    expect(createSpy).toHaveBeenCalledWith(
      "local",
      expect.objectContaining({
        projectId: "p1",
        parentThreadId: "t-parent",
        title: "日志侦探",
      }),
      { select: false },
    );
    expect(sendSpy).toHaveBeenCalledWith("local", "t-child-new", "帮我检查日志", "agy", "gemini-4-neon-high");

    const botHost = await render(<SubagentPanel node={node} thread={botChild} openThread={openThread} />);
    expect(botHost.querySelector('[data-testid="subagent-bot-isolated"]')).toBeNull();
    expect(botHost.querySelector('[data-testid="subagent-spawn-form"]')).toBeTruthy();
  });

  it("S8: FloatingActionCard adds subagent mode button while preserving concentric quota rings and context/rate tiles", async () => {
    const openRightMode = vi.fn();
    const host = await render(
      <QuotaProvider>
        <RightPanelContext.Provider
          value={{
            open: false,
            toggle: () => {},
            filesAvailable: true,
            openRightMode,
            subagentCount: 2,
            subagentRunning: true,
            subagentError: false,
          }}
        >
          <FloatingActionCard
            collapsed={false}
            panelExpanded={false}
            threadInfo={{ threadId: "t-parent", usageUsed: 12000, usageSize: 100000, running: false, items: [] }}
          />
        </RightPanelContext.Provider>
      </QuotaProvider>,
    );

    // 2026-12-16 #wave2-b 需求变更：旧预期子代理按钮直铺在悬浮卡顶排 → 本人新定顶排改为文件/助理/项目/浏览器，子代理移入向下箭头展开的“更多入口”并保留计数与运行/报错提示（出处：syn-evolution-2026-12-13.md#wave2-b）
    expect(host.querySelector('[data-testid="top-right-mode-project"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="top-right-mode-subagent"]')).toBeNull();
    const moreToggle = host.querySelector<HTMLButtonElement>('[data-testid="floating-more-entries-toggle"]')!;
    expect(moreToggle).toBeTruthy();
    expect(moreToggle.getAttribute("aria-expanded")).toBe("false");
    await act(async () => moreToggle.click());
    expect(moreToggle.getAttribute("aria-expanded")).toBe("true");

    const subBtn = host.querySelector<HTMLButtonElement>('[data-testid="top-right-mode-subagent"]');
    expect(subBtn).toBeTruthy();
    expect(subBtn?.textContent).toContain("子代理");
    expect(subBtn?.textContent).toContain("2");
    await act(async () => subBtn!.click());
    expect(openRightMode).toHaveBeenCalledWith("subagent");

    expect(host.textContent).toContain("上下文占用");
    expect(host.textContent).toContain("输出速率");
    expect(host.querySelector('[data-testid="composer-context-usage"]')).toBeTruthy();
  });

  it("formatSubagentSummaryFragment gracefully falls back on error/status", () => {
    const errChild = makeThread({ threadId: "c1", title: "侦探", status: "error", errorMessage: "network timeout" });
    expect(formatSubagentSummaryFragment(errChild, [])).toContain("network timeout");
  });
});
