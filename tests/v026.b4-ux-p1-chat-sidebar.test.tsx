// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const toastCalls = vi.hoisted(() => ({ calls: [] as unknown[][] }));
vi.mock("sonner", async (importOriginal) => {
  const actual = await importOriginal<typeof import("sonner")>();
  const wrapped = Object.assign(
    (...args: unknown[]) => {
      toastCalls.calls.push(args);
      return actual.toast(...(args as Parameters<typeof actual.toast>));
    },
    actual.toast,
  );
  return { ...actual, toast: wrapped };
});
import { toast } from "sonner";
import { KernelSnapshot, type TranscriptItem } from "../src/shared/protocol";
import * as store from "../src/renderer/store/workbenchStore";
import { clearResourceStore } from "../src/renderer/store/resourceStore";
import * as uiMetaClient from "../src/renderer/store/uiMetaClient";
import { Sidebar } from "../src/renderer/widgets/AppShell/Sidebar";
import MarkdownBody from "../src/renderer/widgets/ChatCore/MarkdownBody";
import { ChatTranscript } from "../src/renderer/widgets/ChatCore/ChatTranscript";
import { ChatView } from "../src/renderer/features/chat/ChatView";
import { HandoffComposer } from "../src/renderer/widgets/HandoffComposer";
import { clearDraftAttachments } from "../src/renderer/features/chat/ChatView";
import { ensureTestStorage } from "./testStorage";

const at = new Date(Date.now() - 2 * 60 * 60_000).toISOString();
const earlier = new Date(Date.now() - 4 * 60 * 60_000).toISOString();
const times = { createdAt: at, updatedAt: at, lastActivityAt: at };

const snapshot = KernelSnapshot.parse({
  epoch: "e1",
  seq: 1,
  machine: { machineId: "n1", hostname: "host", displayName: "测试机", osKind: "linux" },
  settings: { defaultAgent: "claude", defaultModel: "claude-opus", defaultPermissionMode: "ask" },
  entries: [
    {
      id: "claude",
      label: "Claude",
      command: "claude",
      installed: true,
      automationAllowed: true,
      capabilities: { mcp: true, loadSession: true, cancel: true },
      models: [{ modelId: "claude-opus", name: "Claude Opus" }],
    },
    {
      id: "codex",
      label: "Codex",
      command: "codex",
      installed: true,
      automationAllowed: true,
      capabilities: { mcp: true, loadSession: true, cancel: true },
      models: [{ modelId: "gpt-5", name: "GPT-5" }],
    },
  ],
  projects: [{ projectId: "p1", machineId: "n1", name: "核心仓库", cwd: "/tmp/repo", isSystem: false, ...times }],
  threads: [
    {
      threadId: "t1",
      title: "第一条主对话",
      projectId: "p1",
      entryId: "claude",
      modelId: "claude-opus",
      status: "idle",
      archived: false,
      ...times,
    },
    {
      threadId: "t2",
      title: "第二条旧对话",
      projectId: "p1",
      entryId: "claude",
      modelId: "claude-opus",
      status: "idle",
      archived: false,
      createdAt: earlier,
      updatedAt: earlier,
      lastActivityAt: earlier,
    },
    {
      threadId: "tb1",
      title: "巡检机器人行",
      projectId: "p1",
      entryId: "claude",
      modelId: "claude-opus",
      botId: "b1",
      originKind: "bot",
      originId: "b1",
      status: "idle",
      archived: false,
      createdAt: earlier,
      updatedAt: earlier,
      lastActivityAt: earlier,
    },
  ],
  threadRuntimeByThread: {
    t1: {
      availableCommands: [{ name: "review", description: "代码复核", inputHint: "文件" }],
    },
  },
  pendingApprovals: [],
  touchedFilesByThread: {
    t1: [
      { relPath: "src/renderer/widgets/AppShell/Sidebar.tsx", action: "modified", threadId: "t1", updatedAt: at },
      { relPath: "src/renderer/features/chat/ChatView.tsx", action: "modified", threadId: "t1", updatedAt: at },
    ],
  },
});

const baseNode: store.NodeView = {
  config: { nodeId: "n1", label: "本机", baseUrl: "http://127.0.0.1:4771", token: "tok", isLocal: true },
  status: "online",
  snapshot,
};

let root: Root;
const initial = store.useWorkbench.getState();

const render = (el: ReturnType<typeof h>) => act(async () => root.render(el));
const click = (el: Element | null | undefined) =>
  act(async () => {
    expect(el).toBeTruthy();
    (el as HTMLElement).click();
  });

async function fillInput(el: HTMLInputElement | HTMLTextAreaElement, value: string, caret = value.length) {
  await act(async () => {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
    el.setSelectionRange(caret, caret);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

beforeEach(() => {
  ensureTestStorage();
  localStorage.clear();
  clearResourceStore();
  clearDraftAttachments();
  toastCalls.calls = [];
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(40, 200, 320, 32));
  store.useWorkbench.setState(
    {
      ...initial,
      nodes: { n1: baseNode },
      selected: { nodeId: "n1", threadId: "t1" },
      items: [],
      selectedWorkflowIdsByKey: {},
      draftsByThread: {},
      referencedIdsByKey: {},
    },
    true,
  );
  root = createRoot(document.body.appendChild(document.createElement("div")));
});

afterEach(() => {
  act(() => root.unmount());
  store.useWorkbench.setState(initial, true);
  document.body.replaceChildren();
  clearDraftAttachments();
  delete (window as { synDesktop?: unknown }).synDesktop;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("v0.2.6 B4 UX P1 chat & sidebar", () => {
  it("UX-08: supports context menu (rename/unread/archive), F2/double-click rename, and preserves f2b invariants", async () => {
    let currentMeta: uiMetaClient.UiMeta = { t2: { pinned: true, unread: false } };
    const reqMock = vi.fn(async (_path: string, _schema: unknown, init?: RequestInit) => {
      if (init?.method === "PATCH") {
        const body = JSON.parse(String(init.body)) as { threadId: string; patch: Record<string, unknown> };
        currentMeta = { ...currentMeta, [body.threadId]: { ...currentMeta[body.threadId], ...body.patch } };
      }
      return currentMeta;
    });
    vi.spyOn(store, "governanceClient").mockReturnValue({
      request: reqMock,
    } as never);
    const updateThreadSpy = vi.spyOn(store, "updateThread").mockResolvedValue(snapshot.threads[0]);

    await render(h(Sidebar, { view: "chat", setView: vi.fn(), openDialog: vi.fn(), onNewChat: vi.fn() }));

    // Invariants: zero ellipsis buttons, chronological order (pinned does NOT reorder), no forbidden glyphs
    expect(document.querySelectorAll('[aria-label="对话操作"]')).toHaveLength(0);
    expect([...document.querySelectorAll("[data-thread-id]")].map((el) => el.getAttribute("data-thread-id"))).toEqual([
      "t1",
      "t2",
      "tb1",
    ]);
    expect(document.body.textContent).not.toMatch(/📌|●|提醒：/);
    expect(document.querySelector('[aria-label^="归档对话 巡检机器人行"]')).toBeNull();

    // Right-click t1 -> menu shows 重命名, 标为未读, 归档
    const row1 = document.querySelector<HTMLButtonElement>('button[data-thread-id="t1"]')!;
    await act(async () => {
      row1.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 50, clientY: 80 }));
    });
    const menu = document.querySelector('[role="menu"][aria-label="对话快捷菜单"]')!;
    expect(menu).toBeTruthy();
    expect(menu.textContent).toContain("重命名");
    expect(menu.textContent).toContain("标为未读");
    expect(menu.textContent).toContain("归档");

    // Click 标为未读 -> calls PATCH /api/ui-meta and highlights the title without implying success
    await click([...menu.querySelectorAll('[role="menuitem"]')].find((b) => b.textContent === "标为未读"));
    await vi.waitFor(() => expect(document.querySelector('[data-thread-id="t1"] [data-unread="true"]')).toBeTruthy());
    expect(document.body.textContent).not.toMatch(/📌|●|提醒：/);

    // Right-click t1 again -> now shows 标为已读, click Escape to close
    await act(async () => {
      row1.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 50, clientY: 80 }));
    });
    expect(document.querySelector('[role="menu"]')?.textContent).toContain("标为已读");
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(document.querySelector('[role="menu"]')).toBeNull();

    // Right-click bot row tb1 -> NO 归档 menu item
    const botRow = document.querySelector<HTMLButtonElement>('button[data-thread-id="tb1"]')!;
    await act(async () => {
      botRow.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 50, clientY: 120 }));
    });
    const botMenu = document.querySelector('[role="menu"][aria-label="对话快捷菜单"]')!;
    expect(botMenu.textContent).toContain("重命名");
    expect(botMenu.textContent).not.toContain("归档");
    await act(async () => {
      document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    });
    expect(document.querySelector('[role="menu"]')).toBeNull();

    // Right-click t2 -> click 归档 -> calls updateThread with archived: true
    const row2 = document.querySelector<HTMLButtonElement>('button[data-thread-id="t2"]')!;
    await act(async () => {
      row2.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 50, clientY: 100 }));
    });
    await click(
      [...document.querySelectorAll('[role="menu"] [role="menuitem"]')].find((b) => b.textContent === "归档"),
    );
    expect(updateThreadSpy).toHaveBeenCalledWith("n1", "t2", { archived: true });

    // Double-click title to rename -> Esc cancels
    const titleSpan = row1.querySelector('span[title="第一条主对话"]')!;
    await act(async () => {
      titleSpan.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });
    const renameInput = document.querySelector<HTMLInputElement>('input[aria-label="重命名对话"]')!;
    expect(renameInput.value).toBe("第一条主对话");
    await fillInput(renameInput, "临时输入");
    await act(async () => {
      renameInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(document.querySelector('input[aria-label="重命名对话"]')).toBeNull();
    expect(updateThreadSpy).toHaveBeenCalledTimes(1);

    // F2 on selected thread opens inline rename -> Enter saves
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "F2", bubbles: true, cancelable: true }));
    });
    const renameInput2 = document.querySelector<HTMLInputElement>('input[aria-label="重命名对话"]')!;
    await fillInput(renameInput2, "F2 新标题");
    await act(async () => {
      renameInput2.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(updateThreadSpy).toHaveBeenCalledWith("n1", "t1", { title: "F2 新标题" });
  });

  it("UX-15: renders clean inline outside chips without inline action buttons and opens Portal popover on click", async () => {
    const showItemInFolder = vi.fn().mockRejectedValueOnce(new Error("dir")).mockResolvedValue(undefined);
    const openDirectoryPath = vi.fn().mockResolvedValue(undefined);
    const toastErrorSpy = vi.spyOn(toast, "error").mockImplementation(() => "");
    const toastSuccessSpy = vi.spyOn(toast, "success").mockImplementation(() => "");
    window.synDesktop = { showItemInFolder, openDirectoryPath } as unknown as typeof window.synDesktop;
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });

    vi.spyOn(store, "resolveProjectFiles").mockResolvedValue({
      results: [
        { candidate: "/tmp/outside.ts", status: "outside", matches: [] },
        { candidate: "c.ts", status: "outside", matches: [] },
        { candidate: "/mnt/outside.png", status: "outside", matches: [] },
      ],
    });

    await render(
      h(MarkdownBody, {
        text: "`/tmp/outside.ts` `c.ts` ![图](/mnt/outside.png)",
        messageId: "m-ux15",
        nodeId: "n1",
        projectId: "p1",
        threadId: "t1",
      }),
    );

    // Initial render: zero inline 复制路径 / 在文件夹显示 buttons and clean paragraph textContent
    expect(document.querySelectorAll('button[aria-label="复制路径"]')).toHaveLength(0);
    expect(document.querySelectorAll('button[aria-label="在文件夹显示"]')).toHaveLength(0);
    expect(document.querySelector('[data-testid="outside-path-popover"]')).toBeNull();
    const paragraph = document.querySelector(".markdown p")!;
    expect(paragraph.textContent).not.toContain("复制路径");
    expect(paragraph.textContent).not.toContain("在文件夹显示");

    // Relative outside path keeps plain inert <code> without clickable chip or popover
    const relCode = [...document.querySelectorAll('code[title="项目外文件，不提供预览"]')].find(
      (el) => el.textContent === "c.ts",
    );
    expect(relCode).toBeTruthy();
    expect(relCode?.closest("button")).toBeNull();
    expect(relCode?.closest("span")).toBeNull();
    await click(relCode!);
    expect(document.querySelector('[data-testid="outside-path-popover"]')).toBeNull();

    // Local absolute outside file chip opens Portal popover in document.body (outside .markdown)
    const fileChip = document.querySelector<HTMLButtonElement>('button[data-outside-path-chip="/tmp/outside.ts"]')!;
    expect(fileChip).toBeTruthy();
    expect(fileChip.getAttribute("title")).toBe("/tmp/outside.ts");
    expect(fileChip.querySelector("code")?.textContent).toBe("/tmp/outside.ts");

    await click(fileChip);
    const filePopover = document.querySelector<HTMLElement>('[data-testid="outside-path-popover"]')!;
    expect(filePopover).toBeTruthy();
    expect(filePopover.parentElement).toBe(document.body);
    expect(filePopover.className).toContain("select-none");
    expect(filePopover.closest(".markdown")).toBeNull();
    expect(filePopover.textContent).toContain("/tmp/outside.ts");
    expect(paragraph.textContent).not.toContain("复制路径");
    expect(paragraph.textContent).not.toContain("在文件夹显示");

    // Esc closes the popover
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(document.querySelector('[data-testid="outside-path-popover"]')).toBeNull();

    // Clicking outside closes the popover
    await click(fileChip);
    expect(document.querySelector('[data-testid="outside-path-popover"]')).toBeTruthy();
    await act(async () => {
      document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true }));
    });
    expect(document.querySelector('[data-testid="outside-path-popover"]')).toBeNull();

    // Reopen file chip and click 复制路径 -> copies, toasts, and closes popover
    await click(fileChip);
    const copyBtn = document.querySelector<HTMLButtonElement>('[data-testid="outside-path-popover"] button[aria-label="复制路径"]')!;
    await click(copyBtn);
    expect(writeText).toHaveBeenCalledWith("/tmp/outside.ts");
    await vi.waitFor(() => expect(toastSuccessSpy).toHaveBeenCalledWith("已复制路径"));
    expect(document.querySelector('[data-testid="outside-path-popover"]')).toBeNull();

    // Reopen file chip and click 在文件夹显示 -> P8: first reveal fails showItemInFolder -> no openDirectoryPath fallback, error toast, closes popover
    await click(fileChip);
    const revealBtn1 = document.querySelector<HTMLButtonElement>('[data-testid="outside-path-popover"] button[aria-label="在文件夹显示"]')!;
    await click(revealBtn1);
    expect(document.querySelector('[data-testid="outside-path-popover"]')).toBeNull();
    await vi.waitFor(() => expect(showItemInFolder).toHaveBeenCalledWith("/tmp/outside.ts"));
    expect(openDirectoryPath).not.toHaveBeenCalled();
    expect(toastErrorSpy).toHaveBeenCalledWith("无法在文件夹中显示");

    // Local absolute outside image notice opens Portal popover and second reveal succeeds
    const imgNotice = document.querySelector<HTMLButtonElement>('button[data-image-rejected="outside"]')!;
    expect(imgNotice).toBeTruthy();
    expect(imgNotice.getAttribute("title")).toBe("/mnt/outside.png");
    await click(imgNotice);
    const imgPopover = document.querySelector<HTMLElement>('[data-testid="outside-path-popover"]')!;
    expect(imgPopover).toBeTruthy();
    expect(imgPopover.textContent).toContain("/mnt/outside.png");

    const revealBtn2 = imgPopover.querySelector<HTMLButtonElement>('button[aria-label="在文件夹显示"]')!;
    await click(revealBtn2);
    expect(document.querySelector('[data-testid="outside-path-popover"]')).toBeNull();
    await vi.waitFor(() => expect(showItemInFolder).toHaveBeenLastCalledWith("/mnt/outside.png"));
    expect(openDirectoryPath).not.toHaveBeenCalled();
    expect(toastSuccessSpy).toHaveBeenCalledWith("已在文件夹中显示");

    // Remote node -> zero buttons & no popover
    store.useWorkbench.setState({
      nodes: { n1: { ...baseNode, config: { ...baseNode.config, isLocal: false } } },
    });
    await render(
      h(MarkdownBody, {
        text: "`/tmp/outside.ts` `c.ts` ![图](/mnt/outside.png)",
        messageId: "m-ux15-remote",
        nodeId: "n1",
        projectId: "p1",
        threadId: "t1",
      }),
    );
    expect(document.querySelectorAll("button")).toHaveLength(0);
    expect(document.querySelector('[data-testid="outside-path-popover"]')).toBeNull();
  });

  it("UX-16: dims last assistant action bar to opacity-60, shows 已复制 for 1800ms, and toasts on edit", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const toastSpy = vi.spyOn(toast, "info").mockImplementation(() => "");
    // Note: toast(...) calls default function on sonner; spy/verify via ChatView with toast mock or module behavior
    void toastSpy;

    const items: TranscriptItem[] = [
      { type: "user", threadId: "t1", itemId: "u1", text: "第一问", createdAt: earlier },
      { type: "assistant", threadId: "t1", itemId: "a1", text: "第一答", status: "completed", createdAt: earlier },
      { type: "user", threadId: "t1", itemId: "u2", text: "第二问", createdAt: at },
      { type: "assistant", threadId: "t1", itemId: "a2", text: "第二答", status: "completed", createdAt: at },
    ];

    await render(h(ChatTranscript, { items, nodeId: "n1", projectId: "p1", threadId: "t1", onFork: vi.fn(), onEdit: vi.fn() }));
    const a1Bar = document.querySelector('[data-item-id="a1"] button[aria-label="复制全文"]')!.parentElement!;
    const a2Bar = document.querySelector('[data-item-id="a2"] button[aria-label="复制全文"]')!.parentElement!;
    expect(a1Bar.className).toContain("opacity-0");
    expect(a1Bar.className).toContain("group-hover:opacity-100");
    expect(a2Bar.className).toContain("opacity-60");
    expect(a2Bar.className).toContain("group-hover:opacity-100");

    vi.useFakeTimers();
    const copyBtn = document.querySelector<HTMLButtonElement>('[data-item-id="a2"] button[aria-label="复制全文"]')!;
    await click(copyBtn);
    expect(copyBtn.querySelector(".lucide-check")).toBeTruthy();
    expect(copyBtn.textContent).toContain("已复制");
    await act(async () => vi.advanceTimersByTime(1799));
    expect(copyBtn.querySelector(".lucide-check")).toBeTruthy();
    await act(async () => vi.advanceTimersByTime(1));
    expect(copyBtn.querySelector(".lucide-copy")).toBeTruthy();
    vi.useRealTimers();

    // Pure image reply keeps zero copy button even when it is the last assistant message
    const pureImg: TranscriptItem = {
      type: "assistant",
      threadId: "t1",
      itemId: "a-img",
      createdAt: at,
      text: "",
      contentBlocks: [{ type: "image", attachment: { relPath: "only.png", mimeType: "image/png", sizeBytes: 10 } }],
    };
    await render(h(ChatTranscript, { items: [pureImg], nodeId: "n1", projectId: "p1", threadId: "t1" }));
    expect(document.querySelector('button[aria-label="复制全文"]')).toBeNull();

    // Edit in ChatView fires toast("已填入输入框，原消息保留")
    vi.spyOn(store, "getWorkflows").mockResolvedValue({ items: [] } as never);
    vi.spyOn(store, "governanceClient").mockReturnValue({
      listMcpConnectionRecords: async () => [],
      getQueuedMessages: async () => [],
    } as never);
    store.useWorkbench.setState({ items });
    await render(h(ChatView, { node: baseNode, thread: snapshot.threads[0], drawer: false, toggleDrawer: vi.fn() }));
    const editBtn = document.querySelector<HTMLButtonElement>('[data-item-id="u1"] button[aria-label="编辑后重发"]')!;
    await click(editBtn);
    expect(store.useWorkbench.getState().draftsByThread["n1:t1"]).toBe("第一问");
    expect(toastCalls.calls.some((args) => args[0] === "已填入输入框，原消息保留")).toBe(true);
  });

  it("UX-19 & UX-20: groups slash commands with workflows, separates stop button, and keeps Enter=steer & waiting_approval placeholder", async () => {
    vi.spyOn(store, "getWorkflows").mockResolvedValue({
      items: [
        { id: "wf-1", title: "代码审计", summary: "检查安全漏洞", body: "audit", source: "user" },
        { id: "wf-2", title: "发布检查", summary: "核对 changelog", body: "release", source: "user" },
      ],
    } as never);
    vi.spyOn(store, "governanceClient").mockReturnValue({
      listMcpConnectionRecords: async () => [],
      getQueuedMessages: async () => [],
    } as never);
    const steer = vi.spyOn(store, "steerMessageToNode").mockResolvedValue();
    const queue = vi.spyOn(store, "queueMessageToNode").mockResolvedValue();
    const infoSpy = vi.spyOn(toast, "info");

    const runningThread = { ...snapshot.threads[0], status: "running" as const };
    await render(h(ChatView, { node: baseNode, thread: runningThread, drawer: false, toggleDrawer: vi.fn(), onStop: vi.fn() } as never));

    // UX-20: running send group + stop separator + title="排队" + aria-label="停止"
    expect(document.querySelector('[data-testid="running-send-actions"]')).toBeTruthy();
    expect(document.querySelector('[title^="排队"]')).toBeTruthy();
    const stopGroup = document.querySelector('[data-testid="composer-stop-group"]')!;
    expect(stopGroup.className).toContain("ml-0.5");
    expect(stopGroup.className).toContain("border-l");
    expect(stopGroup.className).toContain("pl-1.5");
    expect(stopGroup.querySelector('button[aria-label="停止"]')).toBeTruthy();

    // UX-19: / menu groups（C1 工作流目录化变更：旧分组标题「我的工作流」→ 新分组区分「通用工作流」与「项目工作流」）
    await act(async () => {});
    const textarea = document.querySelector<HTMLTextAreaElement>("[data-chat-composer] textarea")!;
    await fillInput(textarea, "/");
    await vi.waitFor(() => {
      const listbox = document.querySelector('[role="listbox"]');
      expect(listbox?.textContent).toContain("通用工作流");
    });
    const listbox = document.querySelector('[role="listbox"]')!;
    expect(listbox.textContent).toContain("Syn 命令");
    expect(listbox.textContent).toContain("当前智能体命令");
    expect(listbox.textContent).toContain("通用工作流");

    // Non-start "正文 /" hides Syn 命令
    await fillInput(textarea, "正文 /");
    expect(document.querySelector('[role="listbox"]')?.textContent).not.toContain("Syn 命令");
    expect([...document.querySelectorAll('[role="option"]')].some((o) => o.textContent?.includes("/new"))).toBe(false);

    // Fuzzy match workflow summary and mount on click, clearing /token
    await fillInput(textarea, "请用 /安全");
    const wfOption = [...document.querySelectorAll('[role="option"]')].find((o) => o.textContent?.includes("代码审计"))!;
    expect(wfOption).toBeTruthy();
    await click(wfOption);
    expect(store.useWorkbench.getState().selectedWorkflowIdsByKey["n1:t1"]).toEqual(["wf-1"]);
    expect(textarea.value).toBe("请用 ");

    // Selecting already-attached workflow does not duplicate and notifies lightly
    await fillInput(textarea, "请用 /代码审计");
    const wfOptionAgain = [...document.querySelectorAll('[role="option"]')].find((o) => o.textContent?.includes("代码审计"))!;
    await click(wfOptionAgain);
    expect(store.useWorkbench.getState().selectedWorkflowIdsByKey["n1:t1"]).toEqual(["wf-1"]);
    expect(infoSpy).toHaveBeenCalledWith("工作流「代码审计」已在当前对话中");

    // UX-20: Enter steers, Ctrl+Enter queues
    await fillInput(textarea, "立即插话");
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(steer).toHaveBeenCalledWith("n1", "t1", "立即插话", "claude", undefined, ["wf-1"]);

    await fillInput(textarea, "排到后面");
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true }));
    });
    expect(queue).toHaveBeenCalledWith("n1", "t1", "排到后面", "claude", undefined);

    // waiting_approval placeholder unchanged
    await render(
      h(ChatView, {
        node: baseNode,
        thread: { ...snapshot.threads[0], status: "waiting_approval" },
        drawer: false,
        toggleDrawer: vi.fn(),
      }),
    );
    expect(document.querySelector("textarea")?.getAttribute("placeholder")).toBe("当前正在等待上方确认卡批准；回车可补充插话");
  });

  it("UX-21: renders collapsed context preview in HandoffComposer with single textarea", async () => {
    store.useWorkbench.setState({
      items: [
        { type: "user", threadId: "t1", itemId: "u1", text: "请检查侧栏", createdAt: earlier },
        { type: "assistant", threadId: "t1", itemId: "a1", text: "已完成侧栏右键菜单", status: "completed", createdAt: at },
      ],
    });

    await render(
      h(HandoffComposer, {
        nodeId: "n1",
        thread: snapshot.threads[0],
        entries: snapshot.entries,
        initialNote: "请接手收尾",
        disabled: false,
        close: vi.fn(),
      }),
    );

    expect(document.querySelector('[role="dialog"]')).toBeNull();
    const dialog = document.querySelector('[data-chat-composer]')!;
    expect(dialog).toBeTruthy();
    expect(dialog.querySelector('[data-testid="handoff-context-preview"]')).toBeNull();
    const details = document.querySelector<HTMLDetailsElement>('[data-testid="handoff-context-preview"]')!;
    expect(details).toBeTruthy();
    expect(details.open).toBe(false);
    expect(details.querySelector("summary")?.textContent).toMatch(
      /将携带的上下文预览（最近 2 条消息摘要 · 2 个改动文件 · 约 \d+ 字）/,
    );
    expect(details.textContent).toContain("src/renderer/widgets/AppShell/Sidebar.tsx");
    expect(details.querySelector("pre")?.textContent).toContain("user: 请检查侧栏");
    expect(details.querySelector("pre")?.textContent).toContain("assistant: 已完成侧栏右键菜单");

    // Strictly ONE textarea inside HandoffComposer (for handoff note)
    const textareas = dialog.querySelectorAll("textarea");
    expect(textareas).toHaveLength(1);
    expect(textareas[0].value).toBe("请接手收尾");
  });
});
