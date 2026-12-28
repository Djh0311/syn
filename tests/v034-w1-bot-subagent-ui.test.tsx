// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BotRecord, ProjectRecord, ThreadRecord } from "../src/shared/protocol";
import { ActiveThreadView } from "../src/renderer/features/chat/ActiveThreadView";
import { BotDraftChatView } from "../src/renderer/features/chat/BotDraftChatView";
import { BotShortcut } from "../src/renderer/widgets/AppShell/BotShortcut";
import {
  collectSubagentChildren,
  resolveSubagentRootThread,
  SubagentPanel,
} from "../src/renderer/widgets/AppShell/SubagentPanel";
import { RightPanelContext } from "../src/renderer/ui";
import * as workbench from "../src/renderer/store/workbenchStore";

const cleanups: (() => void)[] = [];

beforeEach(() => {
  localStorage.clear();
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

const ts = "2026-12-09T12:00:00.000Z";
const makeProject = (overrides: Partial<ProjectRecord> = {}): ProjectRecord => ({
  projectId: "p-work",
  machineId: "m1",
  name: "业务项目A",
  cwd: "/tmp/work-a",
  isSystem: false,
  archived: false,
  createdAt: ts,
  updatedAt: ts,
  ...overrides,
});

const makeBot = (overrides: Partial<BotRecord> = {}): BotRecord => ({
  botId: "b-ctrl",
  name: "总控机器人",
  mode: "persistent",
  entryId: "agy",
  modelId: "gemini-4-hydrogen-high",
  recipeFile: "recipes/b-ctrl.md",
  allowedCommands: [],
  maxNativeCompacts: 2,
  nativeCompactCount: 0,
  compactTriggerRatio: 0.5,
  postCompactRolloverRatio: 0.5,
  fallbackRolloverRatio: 0.55,
  activeThreadId: "t-bot-2",
  previousThreadId: "t-bot-1",
  status: "idle",
  lastError: null,
  createdAt: ts,
  updatedAt: ts,
  ...overrides,
});

const makeThread = (overrides: Partial<ThreadRecord> = {}): ThreadRecord => ({
  threadId: "t-bot-2",
  projectId: "p-sys",
  entryId: "agy",
  modelId: "gemini-4-hydrogen-high",
  title: "总控机器人",
  originKind: "bot",
  originId: "b-ctrl",
  botId: "b-ctrl",
  queuedCount: 0,
  status: "idle",
  archived: false,
  lastActivityAt: ts,
  createdAt: ts,
  updatedAt: ts,
  parentThreadId: null,
  ...overrides,
});

function makeNode(threads: ThreadRecord[], projects: ProjectRecord[], bots: BotRecord[] = [makeBot()]): workbench.NodeView {
  return {
    config: { nodeId: "local", label: "本机", baseUrl: "http://127.0.0.1:4201", token: "", isLocal: true },
    status: "online",
    snapshot: {
      epoch: "e1",
      seq: 1,
      machine: { machineId: "m1", name: "本机", hostname: "host.example.test", displayName: "本机", osKind: "linux" },
      settings: {},
      projects,
      threads,
      entries: [
        {
          id: "agy",
          label: "AGY",
          command: "agy",
          installed: true,
          automationAllowed: true,
          models: [{ modelId: "gemini-4-hydrogen-high", name: "Gemini" }],
          capabilities: { nativeCompact: true, cancel: true, mcp: true, loadSession: true },
        },
      ],
      terminals: [],
      pendingApprovals: [],
      tools: [],
      schedules: [],
      bots,
      touchedFilesByThread: {},
    } as unknown as workbench.NodeView["snapshot"],
  } as unknown as workbench.NodeView;
}

describe("v0.3.4 W-1 SubagentPanel & /new reset UI", () => {
  it("1. unlocks SubagentPanel for system-project bots, includes rolled-over history subagents, and persists target project selection", async () => {
    const sysProj = makeProject({ projectId: "p-sys", name: "Syn 机器人内部会话", cwd: "/tmp/sys", isSystem: true });
    const workA = makeProject({ projectId: "p-work-a", name: "前端仓库", cwd: "/tmp/work-a" });
    const workB = makeProject({ projectId: "p-work-b", name: "后端仓库", cwd: "/tmp/work-b" });

    const botPrev = makeThread({ threadId: "t-bot-1", archived: true, lastActivityAt: "2026-12-09T11:00:00.000Z" });
    const botCur = makeThread({ threadId: "t-bot-2", previousThreadId: "t-bot-1", lastActivityAt: "2026-12-09T12:00:00.000Z" });
    const childFromOldWindow = makeThread({
      threadId: "t-sub-old",
      projectId: "p-work-b",
      title: "历史窗口派出的后端子代理",
      originKind: "user",
      botId: undefined,
      parentThreadId: "t-bot-1",
      status: "running",
      lastActivityAt: "2026-12-09T12:05:00.000Z",
    });

    const allThreads = [botPrev, botCur, childFromOldWindow];
    const projects = [sysProj, workA, workB];

    // Historical rolled-over bot's active subagent is still visible under current bot thread!
    expect(collectSubagentChildren(botCur, allThreads, projects).map((t) => t.threadId)).toEqual(["t-sub-old"]);
    // The supervisor owns its own subtree, even when surfaced from an older bot window.
    expect(resolveSubagentRootThread(childFromOldWindow, allThreads, projects)?.threadId).toBe("t-sub-old");

    localStorage.setItem("syn-ui:subagent-target-project:local", "p-work-b");
    const createSpy = vi.spyOn(workbench, "createThread").mockResolvedValue(
      makeThread({
        threadId: "t-sub-new",
        projectId: "p-work-b",
        originKind: "user",
        botId: undefined,
        parentThreadId: "t-bot-2",
        title: "检查 API",
      }) as never,
    );
    const sendSpy = vi.spyOn(workbench, "sendMessageToNode").mockResolvedValue({} as never);

    const node = makeNode(allThreads, projects);
    const host = await render(<SubagentPanel node={node} thread={botCur} openThread={() => {}} />);

    expect(host.querySelector('[data-testid="subagent-bot-isolated"]')).toBeNull();
    expect(host.querySelector('[data-testid="subagent-card-t-sub-old"]')).toBeTruthy();
    expect(host.textContent).toContain("项目：后端仓库");
    expect(host.querySelector('[data-testid="subagent-spawn-project"]')?.getAttribute("data-selected-project")).toBe("p-work-b");

    const promptEl = host.querySelector<HTMLTextAreaElement>('[data-testid="subagent-spawn-prompt"]')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
      setter.call(promptEl, "检查 API 回归");
      promptEl.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      host.querySelector<HTMLFormElement>('[data-testid="subagent-spawn-form"]')!.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
    });

    expect(createSpy).toHaveBeenCalledWith(
      "local",
      expect.objectContaining({
        projectId: "p-work-b",
        parentThreadId: "t-bot-2",
      }),
      { select: false },
    );
    expect(sendSpy).toHaveBeenCalledWith("local", "t-sub-new", "检查 API 回归", "agy", "gemini-4-hydrogen-high");
  });

  it("2. BotDraftChatView onNewSession and ActiveThreadView /new call POST /api/bots/:id/reset and clear previousThreadId", async () => {
    const sysProj = makeProject({ projectId: "p-sys", name: "系统项目", isSystem: true });
    const bot = makeBot({ status: "error", lastError: "模型失败", activeThreadId: "t-bot-2", previousThreadId: "t-bot-1" });
    const botThread = makeThread({ threadId: "t-bot-2", previousThreadId: "t-bot-1" });
    const node = makeNode([botThread], [sysProj], [bot]);
    workbench.useWorkbench.setState({
      nodes: { local: node },
      selected: { nodeId: "local", threadId: "t-bot-2" },
    });

    const resetBot: BotRecord = { ...bot, activeThreadId: null, previousThreadId: null, status: "idle", lastError: null };
    const reqSpy = vi.fn(async () => resetBot);
    vi.spyOn(workbench, "governanceClient").mockReturnValue({
      request: reqSpy,
      getQueuedMessages: vi.fn(async () => []),
    } as never);

    const draftHost = await render(
      <RightPanelContext.Provider
        value={{ open: false, toggle: () => {}, filesAvailable: false, openRightMode: () => {} }}
      >
        <BotDraftChatView draft={{ nodeId: "local", botId: "b-ctrl", text: "" }} />
      </RightPanelContext.Provider>,
    );

    const newSessionBtn = [...draftHost.querySelectorAll("button")].find((b) => b.textContent === "新开会话")!;
    await act(async () => newSessionBtn.click());
    expect(reqSpy).toHaveBeenCalledWith(
      "/api/bots/b-ctrl/reset",
      expect.anything(),
      expect.objectContaining({ method: "POST", body: JSON.stringify({ clearPrevious: true }) }),
    );
    expect(workbench.useWorkbench.getState().nodes.local.snapshot?.bots[0].previousThreadId).toBeNull();

    // ActiveThreadView /new also calls /api/bots/:id/reset
    reqSpy.mockClear();
    workbench.useWorkbench.setState({
      nodes: { local: makeNode([botThread], [sysProj], [bot]) },
      selected: { nodeId: "local", threadId: "t-bot-2" },
    });
    const activeHost = await render(
      <RightPanelContext.Provider
        value={{ open: false, toggle: () => {}, filesAvailable: false, openRightMode: () => {} }}
      >
        <ActiveThreadView
          node={workbench.useWorkbench.getState().nodes.local}
          thread={botThread}
          drawer={false}
          toggleDrawer={() => {}}
        />
      </RightPanelContext.Provider>,
    );
    const box = activeHost.querySelector<HTMLTextAreaElement>("[data-chat-composer] textarea")!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
      setter.call(box, "/new");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(reqSpy).toHaveBeenCalledWith(
      "/api/bots/b-ctrl/reset",
      expect.anything(),
      expect.objectContaining({ method: "POST", body: JSON.stringify({ clearPrevious: true }) }),
    );
    expect(workbench.useWorkbench.getState().nodes.local.snapshot?.bots[0].previousThreadId).toBeNull();
  });

  it("3. P1-4: opens cross-project selector for non-system bot threads and intercepts /new in BotShortcut", async () => {
    const workA = makeProject({ projectId: "p-work-a", name: "前端仓库", cwd: "/tmp/work-a" });
    const workB = makeProject({ projectId: "p-work-b", name: "后端仓库", cwd: "/tmp/work-b" });
    const bot = makeBot({ projectId: "p-work-b", activeThreadId: "t-bot-work", previousThreadId: null });
    const botThread = makeThread({ threadId: "t-bot-work", projectId: "p-work-b" });
    const node = makeNode([botThread], [workA, workB], [bot]);

    const subHost = await render(<SubagentPanel node={node} thread={botThread} openThread={() => {}} />);
    const projectPicker = subHost.querySelector('[data-testid="subagent-spawn-project"]');
    expect(projectPicker).toBeTruthy();
    expect(projectPicker?.getAttribute("data-selected-project")).toBe("p-work-b");

    // BotShortcut intercepts /new and calls POST /api/bots/:id/reset instead of submitBotMessage
    const resetBot: BotRecord = { ...bot, activeThreadId: null, previousThreadId: null, status: "idle", lastError: null };
    const reqSpy = vi.fn(async () => resetBot);
    const submitBotSpy = vi.spyOn(workbench, "submitBotMessage");
    vi.spyOn(workbench, "governanceClient").mockReturnValue({
      request: reqSpy,
      sendBotMessage: vi.fn(),
    } as never);
    vi.spyOn(workbench, "loadBotThreadDetail").mockResolvedValue(undefined as never);
    vi.spyOn(workbench, "loadMemoryState").mockResolvedValue({ history: [], dailyState: null, proposals: [] } as never);
    vi.spyOn(workbench, "getWorkflows").mockResolvedValue({ items: [] } as never);
    workbench.useWorkbench.setState({ nodes: { local: node }, botItemsByThread: { "local:t-bot-work": [] } });

    const shortcutHost = await render(
      <BotShortcut open={true} setOpen={() => {}} openFull={() => {}} />,
    );
    const ta = shortcutHost.querySelector<HTMLTextAreaElement>("[data-chat-composer] textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(ta, "/new");
      ta.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(reqSpy).toHaveBeenCalledWith(
      "/api/bots/b-ctrl/reset",
      expect.anything(),
      expect.objectContaining({ method: "POST", body: JSON.stringify({ clearPrevious: true }) }),
    );
    expect(submitBotSpy).not.toHaveBeenCalled();
  });
});
