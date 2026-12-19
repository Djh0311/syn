// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { reconcileTerminals } from "../src/renderer/store/terminalCache";
import {
  RemoteHttpError,
  RemoteKernelClient,
  RemoteSocketCoordinator,
} from "../src/shared/remoteClient";
import { KernelSnapshot } from "../src/shared/protocol";
import * as store from "../src/renderer/store/workbenchStore";
import { HandoffComposer } from "../src/renderer/widgets/HandoffComposer";
import { WorktreeBar } from "../src/renderer/widgets/ChatCore/WorktreeBar";
import { ChatView, DraftChatView } from "../src/renderer/features/chat/ChatView";
import { McpPanel } from "../src/renderer/features/capabilities/McpPanel";
import { TerminalPane } from "../src/renderer/widgets/AppShell/TerminalPane";
import { terminalLinks, terminalTheme } from "../src/renderer/widgets/AppShell/terminalBuffer";
import { SettingsView } from "../src/renderer/features/settings/SettingsView";
import { ensureTestStorage } from "./testStorage";

const opened = vi.hoisted(() => vi.fn());
const terminalKeys = vi.hoisted(() => vi.fn());
const selectMatch = vi.hoisted(() => vi.fn());
const focusTerminal = vi.hoisted(() => vi.fn());
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    options = {};
    cols = 80;
    rows = 24;
    open = opened;
    attachCustomKeyEventHandler = terminalKeys;
    select = selectMatch;
    focus = focusTerminal;
    scrollToLine = vi.fn();
    clearSelection = vi.fn();
    onWriteParsed = () => ({ dispose: vi.fn() });
    buffer = {
      active: {
        length: 1,
        getLine: () => {
          const text = "find then find";
          return {
            length: text.length,
            translateToString: () => text,
            getCell: (x: number) => ({ getWidth: () => 1, getChars: () => text[x] }),
          };
        },
      },
    };
    registerLinkProvider = vi.fn();
    loadAddon = vi.fn();
    onData = () => ({ dispose: vi.fn() });
    dispose = vi.fn();
    write = vi.fn();
    refresh = vi.fn();
  },
}));
vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    fit = vi.fn();
  },
}));
const at = new Date().toISOString();
const entries = ["codex", "claude"].map((id) => ({
  id,
  label: id,
  installed: true,
  command: id,
  models: [
    { modelId: "default", name: "默认" },
    { modelId: "manual", name: "手选" },
  ],
  capabilities: { cancel: true, mcp: false, loadSession: true },
}));
const snapshot = KernelSnapshot.parse({
  epoch: "e",
  seq: 1,
  machine: { machineId: "n", hostname: "n", displayName: "n", osKind: "linux" },
  entries,
  settings: { defaultAgent: "claude", defaultModel: "default" },
  threads: [
    {
      threadId: "t",
      title: "父对话",
      projectId: "p",
      entryId: "codex",
      status: "idle",
      archived: false,
      createdAt: at,
      updatedAt: at,
      lastActivityAt: at,
    },
  ],
  projects: [
    { projectId: "p", machineId: "n", name: "项目", cwd: "/tmp/p", createdAt: at, updatedAt: at },
  ],
  pendingApprovals: [],
  touchedFilesByThread: {},
});
const node: store.NodeView = {
  status: "online",
  config: { nodeId: "n", label: "机器", baseUrl: "http://localhost", token: "", isLocal: true },
  snapshot,
};
const initial = store.useWorkbench.getState();
const meta = {
  path: "/tmp/w",
  branch: "syn/wt-t",
  baseCommit: "c",
  baseBranch: "main",
  createdAt: at,
  status: "active" as const,
};
const wt = {
  ...meta,
  exists: true,
  dirtyFiles: ["a"],
  aheadCount: 1,
  hasUnmergedChanges: true,
  conflictInProgress: false,
  conflictFiles: [],
};
let root: ReturnType<typeof createRoot>;
function mockApi(api: object) {
  vi.spyOn(store, "governanceClient").mockReturnValue(
    api as ReturnType<typeof store.governanceClient>,
  );
}
beforeEach(() => {
  ensureTestStorage();
  localStorage.clear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  store.useWorkbench.setState(
    { ...initial, nodes: { n: node }, selected: { nodeId: "n", threadId: "t" } },
    true,
  );
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  act(() => root.unmount());
  reconcileTerminals("n", new Set());
  document.body.replaceChildren();
  store.useWorkbench.setState(initial, true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
function click(label: string) {
  const btn = [...document.querySelectorAll("button")].find(
    (b) => b.getAttribute("aria-label") === label || b.textContent === label,
  );
  expect(btn?.disabled, label).toBe(false);
  return act(async () => btn!.click());
}
function fill(field: HTMLInputElement | HTMLTextAreaElement, value: string) {
  return act(async () => {
    const proto =
      field.tagName === "INPUT" ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("retries an unchanged handoff with one key and starts a new key after editing the note", async () => {
  const send = vi.spyOn(store, "handoffThread").mockRejectedValue(Error());
  const close = vi.fn();
  await act(async () =>
    root.render(
      h(HandoffComposer, {
        nodeId: "n",
        thread: snapshot.threads[0],
        entries: snapshot.entries,
        initialNote: "备注",
        disabled: false,
        close,
      }),
    ),
  );
  await click("交接并发送");
  await click("交接并发送");
  const [thread, body, key] = send.mock.calls[0];
  expect(thread).toBe("t");
  expect(body).toMatchObject({ agentId: "claude", note: "备注", autoSendFirstMessage: true });
  expect(key).toBeTruthy();
  expect(send.mock.calls[1][2]).toBe(key);
  await fill(document.querySelector("textarea")!, "继续");
  send.mockResolvedValue();
  await click("交接并发送");
  expect(send.mock.calls[2][2]).not.toBe(key);
  expect(close).toHaveBeenCalledOnce();
});

it("renders merge conflict paths, aborts, and routes discard to the governed client", async () => {
  const api = {
    getThreadWorktree: vi.fn().mockResolvedValue(wt),
    mergeThreadWorktree: vi
      .fn()
      .mockResolvedValue({ ok: false, conflicted: true, conflictFiles: ["src/file.ts"] }),
    abortThreadWorktreeMerge: vi.fn(),
    discardThreadWorktree: vi.fn(),
  };
  mockApi(api);
  await act(async () =>
    root.render(
      h(WorktreeBar, { nodeId: "n", threadId: "t", meta, status: "idle", offline: false }),
    ),
  );
  expect(document.body.textContent).toContain("只在本机合并回 main");
  await click("合并回去");
  expect(document.body.textContent).toContain("src/file.ts");
  await click("中止合并");
  expect(api.abortThreadWorktreeMerge).toHaveBeenCalledWith("t");
  await click("丢弃副本");
  expect(api.discardThreadWorktree).toHaveBeenCalledWith("t");
  expect(api.getThreadWorktree).toHaveBeenCalledTimes(4);
});

it("keeps the draft bound to a deleted project, including references, permission and workflow", async () => {
  store.saveLastModelChoice("codex", "manual");
  store.startNewChat();
  expect(store.useWorkbench.getState().draftChat).toMatchObject({
    entryId: "claude",
    modelId: "default",
  });
  store.updateDraftChat({
    text: "留下",
    workflowIds: ["w"],
    permissionMode: "ask",
    referencedThreadIds: ["r"],
    modelPicked: true,
    modelId: "manual",
  });
  store.applyWorkbenchEvent("n", { type: "project-deleted", projectId: "p" });
  const draft = store.useWorkbench.getState().draftChat!;
  await act(async () => root.render(h(DraftChatView, { draft })));
  expect(document.body.textContent).toContain("草稿已保留");
  expect(document.querySelector<HTMLButtonElement>('button[aria-label="发送"]')?.disabled).toBe(
    true,
  );
  expect(store.useWorkbench.getState().draftChat).toEqual(draft);
});

it("refreshes MCP over WebSocket and patches the enabled field alone", async () => {
  const row = {
    id: "m",
    name: "连接",
    enabled: true,
    transport: { type: "stdio", command: "mock" },
  };
  const api = {
    listMcpConnectionRecords: vi.fn().mockResolvedValue([row]),
    updateMcpConnection: vi.fn(),
  };
  mockApi(api);
  await act(async () => root.render(h(McpPanel, { nodeId: "n" })));
  await act(async () => store.applyWorkbenchEvent("n", { type: "mcp-updated", version: 2 }));
  expect(api.listMcpConnectionRecords).toHaveBeenCalledTimes(2);
  await act(async () =>
    // v0.3.7 S2: McpPanel row switch uses aria-label="切换 <name>" (button[role="switch"]).
    document.querySelector<HTMLButtonElement>('button[aria-label="切换 连接"]')!.click(),
  );
  expect(api.updateMcpConnection).toHaveBeenCalledWith("m", { enabled: false });
});

it("uses notification defaults in the unified settings and saves a partial patch", async () => {
  const api = {
    getSettings: vi.fn().mockResolvedValue({ notifications: { onApproval: true } }),
    updateSettings: vi
      .fn()
      .mockResolvedValueOnce({ notifications: { desktop: true, onApproval: true } })
      .mockResolvedValueOnce({ notifications: { desktop: true, onApproval: false } }),
  };
  mockApi(api);
  await act(async () =>
    root.render(h(SettingsView, { machines: vi.fn(), gateway: vi.fn(), trash: vi.fn() })),
  );
  await click("通知与飞书");
  const switches = () => [
    ...document.querySelectorAll<HTMLButtonElement>(
      'button[role="switch"][aria-label="桌面通知（总开关）"], button[role="switch"][aria-label="对话完成时"], button[role="switch"][aria-label="需要你批准时"], button[role="switch"][aria-label="出错时"]',
    ),
  ];
  expect(switches()).toHaveLength(4);
  expect(switches().map((c) => c.getAttribute("aria-checked") === "true")).toEqual([false, false, true, false]);
  expect(switches().slice(1).every((c) => c.disabled)).toBe(true);
  api.getSettings.mockResolvedValue({ notifications: { desktop: true, onApproval: true } });
  await act(async () => switches()[0].click());
  await act(async () => switches()[2].click());
  expect(api.updateSettings).toHaveBeenNthCalledWith(1, { notifications: { desktop: true } });
  expect(api.updateSettings).toHaveBeenNthCalledWith(2, { notifications: { onApproval: false } });
});

it("keeps the xterm instance across snapshot sequence changes and creates in the worktree", async () => {
  opened.mockClear();
  const terminal = {
    terminalId: "tt",
    projectId: "p",
    shell: "bash",
    cwd: "/tmp/w",
    threadId: "t",
    worktreeBranch: meta.branch,
    title: "shell",
    cols: 80,
    rows: 24,
    status: "running" as const,
    createdAt: at,
    lastActivityAt: at,
  };
  vi.spyOn(store, "readTerminalOutput").mockResolvedValue({
    terminal,
    output: "",
    totalBytes: 0,
    truncated: false,
  });
  const create = vi.spyOn(store, "createTerminal").mockResolvedValue(terminal);
  for (const seq of [1, 2, 3]) {
    await act(async () =>
      root.render(
        h(TerminalPane, {
          node: { ...node, snapshot: { ...snapshot, seq, terminals: [terminal] } },
          projectId: "p",
          threadId: "t",
        }),
      ),
    );
  }
  expect(opened).toHaveBeenCalledOnce();
  const keyHandler = terminalKeys.mock.lastCall![0];
  await act(async () => keyHandler(new KeyboardEvent("keydown", { key: "f", ctrlKey: true })));
  await fill(document.querySelector<HTMLInputElement>('[aria-label="终端内搜索"]')!, "find");
  expect(document.body.textContent).toContain("1 / 2");
  await click("下一处");
  expect(selectMatch).toHaveBeenLastCalledWith(10, 0, 4);
  await click("上一处");
  expect(selectMatch).toHaveBeenLastCalledWith(0, 0, 4);
  await click("关闭搜索");
  expect(focusTerminal).toHaveBeenCalled();
  expect(document.body.textContent).toContain(meta.branch);
  await click("+ 新建终端");
  expect(create).toHaveBeenCalledWith("n", { projectId: "p", threadId: "t" });
});
it("recognizes terminal file locations and links and supplies all sixteen ANSI colors", () => {
  expect(
    terminalLinks("见 src/foo/bar.ts:12 和 https://example.test/path.").map((l) => l.text),
  ).toEqual(["src/foo/bar.ts:12", "https://example.test/path"]);
  expect(Object.keys(terminalTheme(false))).toHaveLength(19);
  expect(terminalTheme(true).red).not.toBe(terminalTheme(false).red);
});

it("loads preview metadata and raw media in the active worktree only", async () => {
  const { FileDrawer } = await import("../src/renderer/widgets/FileDrawer");
  const preview = vi
    .spyOn(store, "loadFilePreview")
    .mockResolvedValue({ kind: "image", relPath: "image.png" } as Awaited<
      ReturnType<typeof store.loadFilePreview>
    >);
  const raw = vi.spyOn(store, "loadFileRawBlobUrl").mockResolvedValue("blob:fixture");
  store.useWorkbench.setState({
    pendingFilePreview: { nodeId: "n", projectId: "p", relPath: "image.png", seq: 1 },
  });
  for (const status of ["active", "merged"] as const) {
    await act(async () =>
      root.render(
        h(FileDrawer, { node, thread: { ...snapshot.threads[0], worktree: { ...meta, status } } }),
      ),
    );
    for (const read of [preview, raw])
      expect(read).toHaveBeenLastCalledWith(
        "n",
        "p",
        "image.png",
        expect.any(AbortSignal),
        status === "active" ? "t" : undefined,
      );
    if (status === "active") {
      // A resolved project path and the implicit current worktree may both contain this file.
      for (const scope of [{ threadId: null }, { threadId: "other" }, {}]) {
        await act(async () => store.openFilePreview({ nodeId: "n", projectId: "p", ...scope, relPath: "image.png" }));
        for (const read of [preview, raw])
          expect(read).toHaveBeenLastCalledWith("n", "p", "image.png", expect.any(AbortSignal),
            "threadId" in scope ? scope.threadId ?? undefined : "t");
      }
    }
  }
});

it("writes the sidebar theme to the node and follows system preference changes", async () => {
  const { App } = await import("../src/renderer/App");
  vi.spyOn(store, "bootstrap").mockResolvedValue();
  const media = Object.assign(new EventTarget(), { matches: false });
  vi.spyOn(window, "matchMedia").mockReturnValue(media as MediaQueryList);
  const updateSettings = vi.fn().mockResolvedValue({ theme: "light" });
  mockApi({ updateSettings });
  await act(async () => root.render(h(App)));
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true }));
  });
  const toggle = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((o) =>
    o.textContent?.includes("切换深色 / 浅色主题"),
  )!;
  await act(async () => toggle.click());
  expect(updateSettings).toHaveBeenCalledWith({ theme: "light" });
  expect(document.documentElement.classList.contains("light")).toBe(true);
  await act(async () =>
    store.applyWorkbenchEvent("n", { type: "settings-updated", settings: { theme: "system" } }),
  );
  expect(document.documentElement.classList.contains("light")).toBe(false);
  await act(async () => {
    media.matches = true;
    media.dispatchEvent(new Event("change"));
  });
  expect(document.documentElement.classList.contains("light")).toBe(true);
});

it("fills a late model catalog and preserves a manual selection through another probe", async () => {
  function Draft() {
    const draft = store.useWorkbench((s) => s.draftChat)!;
    return h(DraftChatView, { draft });
  }
  mockApi({
    getProjectGitInfo: vi.fn().mockResolvedValue({ isGitRepo: true, worktreeAllowed: true }),
  });
  vi.spyOn(store, "refreshModels").mockResolvedValue(undefined);
  store.applyWorkbenchEvent("n", {
    type: "entries-updated",
    entries: snapshot.entries.map((e) => ({ ...e, models: [] })),
  });
  store.startNewChat({ fresh: true });
  await act(async () => root.render(h(Draft)));
  expect(store.useWorkbench.getState().draftChat?.modelId).toBe("");
  await act(async () =>
    store.applyWorkbenchEvent("n", { type: "entries-updated", entries: snapshot.entries }),
  );
  expect(store.useWorkbench.getState().draftChat?.modelId).toBe("default");
  await act(async () => store.updateDraftChat({ modelPicked: true, modelId: "manual" }));
  await act(async () =>
    store.applyWorkbenchEvent("n", { type: "entries-updated", entries: [...snapshot.entries] }),
  );
  expect(store.useWorkbench.getState().draftChat?.modelId).toBe("manual");
  // 旧预期 → 新预期（2026-12-17 第三波第 2 批拍板）：底栏移除「工作副本」开关，但保留 store/后端 useWorktree 能力
  expect(document.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="工作副本"]')).toBeNull();
  await act(async () => store.updateDraftChat({ useWorktree: true }));
  expect(store.useWorkbench.getState().draftChat?.useWorktree).toBe(true);
});

it("keeps live terminal data out of the display until the kernel returns masked history", async () => {
  const { followTerminalHistory } = await import("../src/renderer/store/terminalHistory");
  const read = vi.spyOn(store, "readTerminalOutput");
  const result = {
    output: "prompt",
    seq: 1,
    epoch: "e",
    truncated: false,
    totalBytes: 6,
  } as Awaited<ReturnType<typeof store.readTerminalOutput>>;
  read
    .mockResolvedValueOnce(result)
    .mockResolvedValueOnce({ ...result, seq: 2, output: "prompt\r\nTOKEN=[REDACTED]\r\n" });
  const write = vi.fn();
  const stop = followTerminalHistory("n", "term", write, vi.fn());
  try {
    await vi.waitFor(() => expect(write).toHaveBeenCalledWith("prompt"));
    store.applyWorkbenchEvent(
      "n",
      { type: "terminal-output", terminalId: "term", data: "\r\nTOKEN=fixture-value\r\n" },
      { epoch: "e", seq: 2 },
    );
    await vi.waitFor(() => expect(write).toHaveBeenCalledWith("\r\nTOKEN=[REDACTED]\r\n"));
    expect(write.mock.calls.flat().join("")).not.toContain("fixture-value");
  } finally {
    stop();
  }
});

it("accepts display control sequences only when their printable text matches masked history", async () => {
  const { verifiedDisplay, historyDelta } = await import("../src/renderer/store/terminalHistory");
  const frame = "\x1b[2J\x1b[Hready";
  expect(verifiedDisplay(frame, "ready")).toBe(frame);
  expect(verifiedDisplay("\x1b[Htoken=fixture", "token=[REDACTED]")).toBe("token=[REDACTED]");
  expect(verifiedDisplay("\x1b]52;c;fixture\x07", "")).toBe("");
  expect(historyDelta("first\nb\nb\n", "b\nb\nc\n")).toBe("c\n");
});

it("keeps Windows and POSIX terminal file links within the project", async () => {
  const { projectRelativePath } = await import("../src/renderer/widgets/AppShell/terminalBuffer");
  expect(projectRelativePath("C:\\repo\\src\\main.ts:12:2", "c:\\repo")).toBe("src/main.ts");
  expect(projectRelativePath("/work/app/src/main.ts:4", "/work/app")).toBe("src/main.ts");
  expect(projectRelativePath("C:\\elsewhere\\main.ts", "D:\\repo")).toBeUndefined();
  expect(projectRelativePath("../outside.ts", "/work")).toBeUndefined();
});

it("adds and removes credential rows and preserves untouched saved values", async () => {
  const row = {
    id: "c",
    name: "Example",
    transport: {
      type: "http",
      url: "https://example.test",
      headers: { Existing: "[REDACTED]", Remove: "[REDACTED]" },
    },
  };
  const api = {
    listMcpConnectionRecords: vi.fn().mockResolvedValue([row]),
    updateMcpConnection: vi.fn(),
  };
  mockApi(api);
  await act(async () => root.render(h(McpPanel, { nodeId: "n" })));
  await act(async () => document.querySelector<HTMLElement>('[data-mcp-id="c"]')!.click());
  await click("编辑配置与凭据");
  const buttons = [...document.querySelectorAll("button")].filter(
    (b) => b.textContent === "移除",
  );
  await act(async () => buttons[1].click());
  await click("+ 新增一行");
  await fill(document.querySelectorAll<HTMLInputElement>('[aria-label="键名"]')[1], "Added");
  await fill(document.querySelectorAll<HTMLInputElement>('[aria-label="凭据值"]')[1], "fixture");
  await click("保存连接");
  expect(api.updateMcpConnection).toHaveBeenCalledWith("c", {
    transport: { ...row.transport, headers: { Existing: "[REDACTED]", Added: "fixture" } },
  });
});

function descriptor(id: string, threadId?: string) {
  return {
    terminalId: id,
    threadId,
    projectId: "p",
    title: id,
    cols: 80,
    rows: 24,
    cwd: "/tmp/w",
    shell: "sh",
    status: "running" as const,
    createdAt: at,
    lastActivityAt: at,
  };
}
function renderTerminals(terminals: ReturnType<typeof descriptor>[], threadId: string) {
  return act(async () =>
    root.render(
      h(TerminalPane, {
        node: { ...node, snapshot: { ...snapshot, terminals } },
        projectId: "p",
        threadId,
      }),
    ),
  );
}
it("F29 preserves the detached screen and subscription through A → B → A, disposing on deletion", async () => {
  opened.mockClear();
  const tabs = [descriptor("A", "t"), descriptor("B", "t")];
  let extra = "";
  const read = vi.spyOn(store, "readTerminalOutput").mockImplementation(async (_, id) => ({
    terminal: tabs.find((t) => t.terminalId === id)!,
    output: id + (id === "A" ? extra : ""),
    seq: extra ? 2 : 1,
    epoch: "e",
    truncated: false,
    totalBytes: 1 + extra.length,
  }));
  await renderTerminals(tabs, "t");
  const container = opened.mock.calls[0][0] as HTMLElement;
  const screen = opened.mock.contexts[0] as {
    write: ReturnType<typeof vi.fn>;
    dispose: ReturnType<typeof vi.fn>;
  };
  await click("B");
  expect(container.isConnected).toBe(false);
  extra = "后台输出";
  store.applyWorkbenchEvent(
    "n",
    { type: "terminal-output", terminalId: "A", data: extra },
    { epoch: "e", seq: 2 },
  );
  await vi.waitFor(() => expect(screen.write).toHaveBeenCalledWith(extra));
  const reads = read.mock.calls.length;
  await click("A");
  expect(container.isConnected).toBe(true);
  expect(opened).toHaveBeenCalledTimes(2);
  expect(read).toHaveBeenCalledTimes(reads);
  expect(screen.dispose).not.toHaveBeenCalled();
  await click("B");
  await act(async () =>
    store.applyWorkbenchEvent("n", { type: "terminal-deleted", terminalId: "A" }),
  );
  expect(screen.dispose).toHaveBeenCalledOnce();
});
it("F25 selects the conversation's own terminal, restores its choice, and falls back only to shared terminals", async () => {
  opened.mockClear();
  const tabs = [descriptor("A1", "A"), descriptor("A2", "A"), descriptor("B1", "B")];
  vi.spyOn(store, "readTerminalOutput").mockResolvedValue({
    terminal: tabs[0],
    output: "",
    truncated: false,
    totalBytes: 0,
  });
  await renderTerminals(tabs, "A");
  await click("A2");
  const a2 = opened.mock.calls[1][0];
  await renderTerminals(tabs, "B");
  expect(a2.isConnected).toBe(false);
  const b1 = opened.mock.calls[2][0];
  await renderTerminals(tabs, "A");
  expect(a2.isConnected).toBe(true);
  expect(b1.isConnected).toBe(false);
  await renderTerminals(tabs, "C");
  expect(a2.isConnected).toBe(false);
  expect(b1.isConnected).toBe(false);
  expect(document.body.textContent).not.toContain("清屏");
  await renderTerminals([...tabs, descriptor("共享")], "C");
  expect(opened).toHaveBeenCalledTimes(4);
  expect(document.body.textContent).toContain("清屏");
});
it("F27 waits for git info and preserves the worktree request and untrimmed draft on rejection", async () => {
  let finish!: (v: unknown) => void;
  mockApi({
    getProjectGitInfo: () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  });
  const create = vi
    .spyOn(store, "createThread")
    .mockRejectedValue(new RemoteHttpError(400, "不是 Git 仓库"));
  store.startNewChat({ fresh: true });
  store.updateDraftChat({
    useWorktree: true,
    text: "  正文  ",
    referencedThreadIds: ["r"],
    permissionMode: "ask",
  });
  function Draft() {
    return h(DraftChatView, { draft: store.useWorkbench((s) => s.draftChat)! });
  }
  await act(async () => root.render(h(Draft)));
  // 旧预期 → 新预期（2026-12-17 第三波第 2 批拍板）：底栏移除「工作副本」开关后 DraftChatView 不再发 getProjectGitInfo 并阻塞发送按钮（aria-busy），直接透传 useWorktree: true 至后端并在拒收后保留草稿与错误提示
  expect(document.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="工作副本"]')).toBeNull();
  expect(document.querySelector<HTMLButtonElement>('button[aria-busy="true"]')).toBeNull();
  void finish;
  await act(async () =>
    document.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!.click(),
  );
  expect(create).toHaveBeenCalledWith("n", expect.objectContaining({ useWorktree: true }), {
    select: false,
  });
  expect(store.useWorkbench.getState().draftChat).toMatchObject({
    text: "  正文  ",
    useWorktree: true,
    referencedThreadIds: ["r"],
    permissionMode: "ask",
  });
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("不是 Git 仓库");
});
it("F26 keeps the latest worktree and handoff metadata on a partial permission response", async () => {
  vi.spyOn(RemoteSocketCoordinator.prototype, "start").mockImplementation(() => {});
  const config = { ...node.config, nodeId: "permission", isLocal: false };
  window.synDesktop = {
    getBootstrap: async () => ({ nodes: [config] }),
    deleteNode: vi.fn(),
  } as unknown as typeof window.synDesktop;
  await store.bootstrap();
  try {
    const current = {
      ...snapshot.threads[0],
      worktree: meta,
      handoffMeta: { fromThreadId: "original" },
    };
    store.useWorkbench.setState({
      nodes: { permission: { ...node, config, snapshot: { ...snapshot, threads: [current] } } },
    });
    vi.spyOn(RemoteKernelClient.prototype, "updateThread").mockResolvedValue({
      ...snapshot.threads[0],
      permissionMode: "auto",
    });
    await store.updateThreadPermissionMode("permission", "t", "auto");
    expect(store.useWorkbench.getState().nodes.permission.snapshot?.threads[0]).toMatchObject({
      ...current,
      permissionMode: "auto",
    });
  } finally {
    await store.removeNode("permission");
  }
});
it("F20 rejects placeholders in locked repair, then replaces the configuration by its original ID", async () => {
  const patch = vi.fn();
  mockApi({
    listMcpConnectionRecords: vi
      .fn()
      .mockResolvedValue([{ id: "locked-id", name: "锁定", locked: true, enabled: false }]),
    updateMcpConnection: patch,
  });
  await act(async () => root.render(h(McpPanel, { nodeId: "n" })));
  await act(async () => document.querySelector<HTMLElement>('[data-mcp-id="locked-id"]')!.click());
  await click("重新填写凭据");
  const input = (label: string) =>
    [...document.querySelectorAll("label")]
      .find((el) => el.textContent.trim() === label)!
      .querySelector("input")!;
  await fill(input("连接名称"), "重新配置");
  await fill(input("启动命令"), "tool");
  await click("+ 新增一行");
  await fill(document.querySelector('[aria-label="键名"]')!, "SETTING");
  const value = document.querySelector<HTMLInputElement>('[aria-label="凭据值"]')!;
  await fill(value, "[REDACTED]");
  await click("保存连接");
  expect(patch).not.toHaveBeenCalled();
  await fill(value, "fixture");
  await click("保存连接");
  expect(patch).toHaveBeenCalledWith(
    "locked-id",
    expect.objectContaining({
      name: "重新配置",
      enabled: false,
      timeoutMs: 15000,
      transport: {
        type: "stdio",
        command: "tool",
        args: [],
        env: { SETTING: "fixture" },
        cwd: undefined,
      },
    }),
  );
});
it("F21 immediately hides stale active actions after transfer and jumps to the owning child", async () => {
  mockApi({ getThreadWorktree: vi.fn().mockResolvedValue(wt) });
  const select = vi.spyOn(store, "selectThread").mockResolvedValue();
  await act(async () =>
    root.render(
      h(WorktreeBar, {
        nodeId: "n",
        threadId: "t",
        meta: { ...meta, status: "handed_off", handedOffTo: "child" },
        status: "idle",
        offline: false,
      }),
    ),
  );
  expect(document.body.textContent).toContain("工作副本已交给后续对话");
  expect(document.body.textContent).not.toContain("丢弃副本");
  await click("去子对话继续");
  expect(select).toHaveBeenCalledWith("n", "child");
});
it("F41 distinguishes fork ancestry from a handoff and links both to the correct source", async () => {
  const select = vi.spyOn(store, "selectThread").mockResolvedValue();
  const thread = { ...snapshot.threads[0], previousThreadId: "parent" };
  const props = { node, drawer: false, toggleDrawer: vi.fn() };
  await act(async () => root.render(h(ChatView, { ...props, thread })));
  expect(document.body.textContent).toContain("分叉自原对话");
  await click("查看原对话");
  expect(select).toHaveBeenLastCalledWith("n", "parent");
  await act(async () =>
    root.render(
      h(ChatView, {
        ...props,
        thread: {
          ...thread,
          handoffMeta: { fromThreadId: "origin", fromAgentLabel: "Claude", toAgentLabel: "Codex" },
        },
      }),
    ),
  );
  expect(document.body.textContent).toContain("从 Claude 交给 Codex");
  expect(document.body.textContent).not.toContain("分叉自原对话");
  await click("查看原对话");
  expect(select).toHaveBeenLastCalledWith("n", "origin");
});

it("F24 sends the thread ID for a pasted file", async () => {
  const upload = vi
    .spyOn(store, "uploadAttachment")
    .mockResolvedValue({ relPath: "assets/test.txt" } as Awaited<
      ReturnType<typeof store.uploadAttachment>
    >);
  await act(async () =>
    root.render(
      h(ChatView, {
        node,
        thread: { ...snapshot.threads[0], worktree: meta },
        drawer: false,
        toggleDrawer: vi.fn(),
      }),
    ),
  );
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", {
    value: { files: [new File(["ok"], "test.txt", { type: "text/plain" })] },
  });
  await act(async () => {
    document.querySelector("textarea")!.dispatchEvent(event);
  });
  expect(upload).not.toHaveBeenCalled();
  await act(async () => {
    document.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!.click();
    await vi.waitFor(() =>
      expect(upload).toHaveBeenCalledWith(
        "n",
        "p",
        { fileName: "test.txt", mimeType: "text/plain", contentBase64: "b2s=" },
        "t",
      ),
    );
  });
});

it("F36 probes an empty handoff catalog and offers retry after failure", async () => {
  const target = { ...snapshot.entries[1], id: "target-probe", models: [] };
  let reject!: (e: Error) => void;
  const probe = vi
    .spyOn(store, "refreshModels")
    .mockReturnValueOnce(
      new Promise((_, r) => {
        reject = r;
      }),
    )
    .mockResolvedValue({ ...target, models: snapshot.entries[1].models });
  const render = (catalog: typeof snapshot.entries) =>
    root.render(
      h(HandoffComposer, {
        nodeId: "n",
        thread: snapshot.threads[0],
        entries: catalog,
        initialNote: "",
        disabled: false,
        close: vi.fn(),
      }),
    );
  await act(async () => render([snapshot.entries[0], target]));
  expect(document.body.textContent).toContain("正在读取模型…");
  expect(probe).toHaveBeenCalledWith("n", target.id);
  await act(async () => reject(Error("offline")));
  expect(document.body.textContent).toContain("读取模型失败");
  await click("重新读取模型");
  expect(probe).toHaveBeenCalledTimes(2);
  await act(async () =>
    render([snapshot.entries[0], { ...target, models: snapshot.entries[1].models }]),
  );
  expect(document.body.textContent).not.toContain("读取模型失败");
});

it("F38 displays the scheduler's default auto-archive value and respects explicit false", async () => {
  const api = { getSettings: vi.fn().mockResolvedValue({}) };
  mockApi(api);
  await act(async () =>
    root.render(h(SettingsView, { machines: vi.fn(), gateway: vi.fn(), trash: vi.fn() })),
  );
  const autoArchiveSwitch = () =>
    document.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="定时任务成功后自动归档"]')!;
  expect(autoArchiveSwitch().getAttribute("aria-checked")).toBe("true");
  await act(async () =>
    store.applyWorkbenchEvent("n", {
      type: "settings-updated",
      settings: { autoArchiveOnSuccess: false },
    }),
  );
  expect(autoArchiveSwitch().getAttribute("aria-checked")).toBe("false");
});

it("F39 opens the complete URL from either wrapped physical row with display-cell coordinates", async () => {
  const { wrappedTerminalLinks } = await import("../src/renderer/widgets/AppShell/terminalBuffer");
  const lines = ["见 https://exam", "ple.test/a", "next.txt"].map((text, index) => {
    const cells = [...text].flatMap((c) => (c === "见" ? [c, ""] : [c]));
    return {
      length: cells.length,
      isWrapped: index === 1,
      translateToString: () => text,
      getCell: (x: number) => ({
        getWidth: () => (cells[x] === "见" ? 2 : cells[x] === "" ? 0 : 1),
        getChars: () => cells[x],
      }),
    };
  });
  const buffer = {
    length: lines.length,
    getLine: (i: number) => lines[i],
  } as unknown as Parameters<typeof wrappedTerminalLinks>[0];
  const link = {
    text: "https://example.test/a",
    range: { start: { x: 4, y: 1 }, end: { x: 10, y: 2 } },
  };
  expect(wrappedTerminalLinks(buffer, 1)).toEqual([link]);
  expect(wrappedTerminalLinks(buffer, 2)).toEqual([link]);
  expect(wrappedTerminalLinks(buffer, 3)[0].text).toBe("next.txt");
});

it("F42 distinguishes an unreported tool catalog from an empty one", async () => {
  const connection = {
    id: "m",
    name: "tool",
    enabled: true,
    transport: { type: "sse", url: "https://example.test" },
  };
  const result = { ok: true, reachable: true, latencyMs: 1 };
  mockApi({
    listMcpConnectionRecords: vi.fn().mockResolvedValue([connection]),
    probeMcpConnection: vi
      .fn()
      .mockResolvedValueOnce(result)
      .mockResolvedValueOnce({ ...result, tools: [] }),
  });
  await act(async () => root.render(h(McpPanel, { nodeId: "n" })));
  await act(async () => document.querySelector<HTMLElement>('[data-mcp-id="m"]')!.click());
  await click("试连");
  expect(document.querySelector('[data-testid="mcp-detail-drawer"]')?.textContent).toContain("已连通 · 工具数量未知");
  await click("试连");
  expect(document.querySelector('[data-testid="mcp-detail-drawer"]')?.textContent).toContain("0 个工具");
});

it("接手对话已删除时，旧的工作副本详情不会让跳转按钮重新出现", async () => {
  const stale = { ...wt, status: "handed_off", handedOffTo: "old" };
  mockApi({ getThreadWorktree: vi.fn().mockResolvedValue(stale) });
  await act(async () => root.render(h(WorktreeBar, {
    nodeId: "n", threadId: "t", status: "idle", offline: false,
    meta: { ...meta, status: "handed_off", discardedAt: at },
  })));
  expect(document.body.textContent).not.toContain("去子对话继续");
  expect(document.body.textContent).toContain("已丢弃");
  expect(document.body.textContent).not.toContain("丢弃副本");
});
