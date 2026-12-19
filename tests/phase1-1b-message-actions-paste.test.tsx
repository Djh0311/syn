// @vitest-environment happy-dom
import { act, createElement as h, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatComposer } from "../src/renderer/widgets/ChatCore/ChatComposer";
import { ChatTranscript } from "../src/renderer/widgets/ChatCore/ChatTranscript";
import { ActiveThreadView } from "../src/renderer/features/chat/ActiveThreadView";
import { clearDraftAttachments, getDraftAttachments } from "../src/renderer/widgets/ChatCore/ContextBadge";
import { getComposerEntry } from "../src/renderer/store/composerEnhancements";
import { useQuoteSelection } from "../src/renderer/store/quoteSelection";
import * as store from "../src/renderer/store/workbenchStore";
import { KernelSnapshot, type TranscriptItem } from "../src/shared/protocol";
import { ensureTestStorage } from "./testStorage";

const at = "2026-12-13T18:30:00.000Z";
const times = { createdAt: at, updatedAt: at, lastActivityAt: at };

function makeSnapshot(threadStatus: "idle" | "error" = "idle") {
  return KernelSnapshot.parse({
    epoch: "e1",
    seq: 1,
    machine: { machineId: "n1", hostname: "mac", displayName: "Mac", osKind: "mac" },
    settings: { defaultAgent: "agent", defaultModel: "model" },
    entries: [
      {
        id: "agent",
        label: "Agent",
        command: "mock",
        installed: true,
        models: [{ modelId: "model", name: "Model" }],
        capabilities: { mcp: true, loadSession: true, cancel: true },
      },
    ],
    projects: [{ projectId: "p1", machineId: "n1", name: "测试项目", cwd: "/tmp/p1", ...times }],
    threads: [
      {
        threadId: "t1",
        title: "测试对话",
        projectId: "p1",
        entryId: "agent",
        status: threadStatus,
        archived: false,
        ...(threadStatus === "error" ? { errorMessage: "上一轮中断" } : {}),
        ...times,
      },
    ],
    pendingApprovals: [],
    touchedFilesByThread: {},
  });
}

function makeLocalNode(snap: KernelSnapshot, osKind: "mac" | "wsl" | "linux" = "mac"): store.NodeView {
  return {
    config: { nodeId: "n1", label: "本机", baseUrl: "http://127.0.0.1:18940", token: "tok", isLocal: true },
    status: "online",
    snapshot: { ...snap, machine: { ...snap.machine, osKind, ...(osKind === "wsl" ? { wslDistro: "Ubuntu-24.04" } : {}) } },
  };
}

let root: Root;
const initialWorkbench = store.useWorkbench.getState();

beforeEach(() => {
  ensureTestStorage();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("SYN_OWN_GATEWAY_URL", "http://127.0.0.1:9");
  store.useWorkbench.setState(
    {
      ...initialWorkbench,
      nodes: { n1: makeLocalNode(makeSnapshot()) },
      selected: { nodeId: "n1", threadId: "t1" },
      items: [],
      draftsByThread: {},
    },
    true,
  );
  useQuoteSelection.setState({ quotes: {} });
  clearDraftAttachments();
  const host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  clearDraftAttachments();
  delete (window as { synDesktop?: unknown }).synDesktop;
  store.useWorkbench.setState(initialWorkbench, true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function render(el: ReactNode) {
  await act(async () => {
    root.render(el);
  });
  await act(async () => {
    await Promise.resolve();
  });
}

function dispatchPaste(
  el: HTMLTextAreaElement,
  opts: { files?: File[]; uriList?: string; plain?: string },
) {
  const evt = new Event("paste", { bubbles: true, cancelable: true });
  const files = opts.files ?? [];
  Object.defineProperty(evt, "clipboardData", {
    value: {
      files,
      getData: (type: string) => {
        if (type === "text/uri-list") return opts.uriList ?? "";
        if (type === "text/plain") return opts.plain ?? "";
        return "";
      },
    },
  });
  el.dispatchEvent(evt);
  return evt;
}

describe("Phase 1B: 对话消息下方操作与剪贴板文件粘贴引用", () => {
  it("用户消息下方操作严格按顺序为 4 项，仅附件用户消息保留分叉与编辑重发，且编辑保留历史与草稿", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    vi.spyOn(store, "getWorkflows").mockResolvedValue({ items: [] } as never);
    vi.spyOn(store, "governanceClient").mockReturnValue({
      listMcpConnectionRecords: async () => [],
      getQueuedMessages: async () => [],
    } as never);

    const items: TranscriptItem[] = [
      {
        type: "user",
        threadId: "t1",
        itemId: "u1",
        text: "@.syn/attachments/log.txt\n请帮我排查问题",
        attachments: [{ relPath: ".syn/attachments/log.txt", name: "log.txt", sizeBytes: 12 }],
        createdBy: "syn-legacy-attachment-compat",
        createdAt: at,
      },
      {
        type: "user",
        threadId: "t1",
        itemId: "u-attach-only",
        text: "",
        attachments: [{ relPath: ".syn/attachments/only.png", name: "only.png", mimeType: "image/png", sizeBytes: 10 }],
        createdAt: at,
      },
    ];

    const onQuote = vi.fn();
    const onFork = vi.fn();
    const onEdit = vi.fn();

    await render(
      h(ChatTranscript, {
        items,
        nodeId: "n1",
        projectId: "p1",
        threadId: "t1",
        online: true,
        onQuote,
        onFork,
        onEdit,
      }),
    );

    const u1Bar = document.querySelector('[data-item-id="u1"] [data-testid="user-action-bar"]')!;
    expect(u1Bar.className).toContain("opacity-0");
    expect(u1Bar.className).toContain("group-hover:opacity-100");
    expect(u1Bar.className).toContain("group-focus-within:opacity-100");
    const u1Labels = [...u1Bar.querySelectorAll("button")].map((b) => b.getAttribute("aria-label"));
    expect(u1Labels).toEqual(["复制全文", "引用回复", "从此处分叉", "编辑后重发"]);

    await act(async () => {
      u1Bar.querySelector<HTMLButtonElement>('button[aria-label="复制全文"]')!.click();
      u1Bar.querySelector<HTMLButtonElement>('button[aria-label="引用回复"]')!.click();
      u1Bar.querySelector<HTMLButtonElement>('button[aria-label="从此处分叉"]')!.click();
      u1Bar.querySelector<HTMLButtonElement>('button[aria-label="编辑后重发"]')!.click();
    });
    expect(writeText).toHaveBeenCalledWith("请帮我排查问题");
    expect(onQuote).toHaveBeenCalledWith({ text: "请帮我排查问题", itemId: "u1", threadId: "t1" });
    expect(onFork).toHaveBeenCalledWith("u1");
    expect(onEdit).toHaveBeenCalledWith(
      expect.objectContaining({
        itemId: "u1",
        text: "请帮我排查问题",
        attachments: [{ relPath: ".syn/attachments/log.txt", name: "log.txt", sizeBytes: 12 }],
      }),
    );

    // 仅附件无纯文字用户消息：保留「从此处分叉」与「编辑后重发」
    const uOnlyBar = document.querySelector('[data-item-id="u-attach-only"] [data-testid="user-action-bar"]')!;
    const uOnlyLabels = [...uOnlyBar.querySelectorAll("button")].map((b) => b.getAttribute("aria-label"));
    expect(uOnlyLabels).toEqual(["从此处分叉", "编辑后重发"]);

    // 离线时「从此处分叉」禁用
    await render(
      h(ChatTranscript, {
        items,
        nodeId: "n1",
        projectId: "p1",
        threadId: "t1",
        online: false,
        onQuote,
        onFork,
        onEdit,
      }),
    );
    expect(
      document.querySelector<HTMLButtonElement>('[data-item-id="u1"] button[aria-label="从此处分叉"]')!.disabled,
    ).toBe(true);

    // 在 ActiveThreadView 中验证：引用回复进入胶囊且保留草稿；编辑回填保留历史与原草稿暂存且不自动发送
    const sendSpy = vi.spyOn(store, "sendMessageToNode").mockResolvedValue();
    store.useWorkbench.setState({ items: [items[0]], draftsByThread: { "n1:t1": "未发草稿" } });
    await render(
      h(ActiveThreadView, {
        node: makeLocalNode(makeSnapshot()),
        thread: makeSnapshot().threads[0],
        drawer: false,
        toggleDrawer: vi.fn(),
      }),
    );

    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-item-id="u1"] button[aria-label="引用回复"]')!.click();
    });
    expect(document.querySelector('[data-testid="quote-capsule"]')?.textContent).toContain("请帮我排查问题");
    expect(store.useWorkbench.getState().draftsByThread["n1:t1"]).toBe("未发草稿");

    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-item-id="u1"] button[aria-label="编辑后重发"]')!.click();
    });
    expect(store.useWorkbench.getState().draftsByThread["n1:t1"]).toBe("请帮我排查问题");
    expect(getDraftAttachments("n1:t1")).toMatchObject([
      { kind: "uploaded", attachment: { relPath: ".syn/attachments/log.txt" } },
    ]);
    expect(getComposerEntry("n1:t1").stashes[0]?.text).toBe("未发草稿");
    expect(document.querySelector('[data-item-id="u1"]')).toBeTruthy();
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it("AI 回复下方操作严格为 3 项（无编辑重发），末条微显且支持选区引用与失败/中断附加重试", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });

    const items: TranscriptItem[] = [
      { type: "user", threadId: "t1", itemId: "u1", text: "第一问", createdAt: at },
      { type: "assistant", threadId: "t1", itemId: "a1", text: "<think>内部思考</think>第一条回答", status: "completed", createdAt: at },
      { type: "user", threadId: "t1", itemId: "u2", text: "第二问", createdAt: at },
      {
        type: "assistant",
        threadId: "t1",
        itemId: "a2",
        text: "<think>思考过程</think>第二条完整回答片段",
        status: "completed",
        createdAt: at,
        durationMs: 1500,
      },
    ];

    const onQuote = vi.fn();
    const onFork = vi.fn();
    const onRetry = vi.fn();

    await render(
      h(ChatTranscript, {
        items,
        nodeId: "n1",
        projectId: "p1",
        threadId: "t1",
        online: true,
        onQuote,
        onFork,
        onRetryInterrupted: onRetry,
      }),
    );

    const a1Bar = document.querySelector('[data-item-id="a1"] [data-testid="assistant-action-bar"]')!;
    const a2Bar = document.querySelector('[data-item-id="a2"] [data-testid="assistant-action-bar"]')!;
    expect(a1Bar.className).toContain("opacity-0");
    expect(a2Bar.className).toContain("opacity-60");
    expect(a2Bar.className).toContain("group-hover:opacity-100");
    expect(a2Bar.className).toContain("group-focus-within:opacity-100");

    // 正常完成时：严格 3 个按钮，无重试、绝无编辑后重发
    expect([...a1Bar.querySelectorAll("button")].map((b) => b.getAttribute("aria-label"))).toEqual([
      "复制全文",
      "引用回复",
      "从此处分叉",
    ]);
    expect([...a2Bar.querySelectorAll("button")].map((b) => b.getAttribute("aria-label"))).toEqual([
      "复制全文",
      "引用回复",
      "从此处分叉",
    ]);
    expect(document.querySelector('[data-item-id="a2"] button[aria-label="编辑后重发"]')).toBeNull();
    expect(document.querySelector('[data-item-id="a2"] [data-testid="reply-footer-meta"]')).toBeTruthy();

    // 复制全文去除思考块
    await act(async () => {
      a2Bar.querySelector<HTMLButtonElement>('button[aria-label="复制全文"]')!.click();
    });
    expect(writeText).toHaveBeenCalledWith("第二条完整回答片段");

    // 无选区时点击引用回复：引用该 AI 回复正文
    window.getSelection()?.removeAllRanges();
    await act(async () => {
      a2Bar.querySelector<HTMLButtonElement>('button[aria-label="引用回复"]')!.click();
    });
    expect(onQuote).toHaveBeenLastCalledWith({ text: "第二条完整回答片段", itemId: "a2", threadId: "t1" });

    // 有选区时点击引用回复：优先引用所选片段
    const a2Row = document.querySelector('[data-item-id="a2"]')!;
    const markdownEl = a2Row.querySelector(".markdown")!;
    await act(async () => {
      const range = document.createRange();
      range.selectNodeContents(markdownEl);
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);
      vi.spyOn(sel, "toString").mockReturnValue("回答片段");
      a2Bar.querySelector<HTMLButtonElement>('button[aria-label="引用回复"]')!.click();
    });
    expect(onQuote).toHaveBeenLastCalledWith({ text: "回答片段", itemId: "a2", threadId: "t1" });

    // 失败 / 中断状态时：仅最后一条 AI 回复附加「重试」按钮
    const failedItems: TranscriptItem[] = [
      { type: "user", threadId: "t1", itemId: "u1", text: "第一问", createdAt: at },
      { type: "assistant", threadId: "t1", itemId: "a1", text: "旧错误", status: "error", createdAt: at },
      { type: "user", threadId: "t1", itemId: "u2", text: "第二问", createdAt: at },
      { type: "assistant", threadId: "t1", itemId: "a2", text: "中断输出", status: "cancelled", createdAt: at },
    ];
    await render(
      h(ChatTranscript, {
        items: failedItems,
        nodeId: "n1",
        projectId: "p1",
        threadId: "t1",
        online: true,
        onQuote,
        onFork,
        onRetryInterrupted: onRetry,
      }),
    );

    const oldBar = document.querySelector('[data-item-id="a1"] [data-testid="assistant-action-bar"]')!;
    const lastBar = document.querySelector('[data-item-id="a2"] [data-testid="assistant-action-bar"]')!;
    expect([...oldBar.querySelectorAll("button")].map((b) => b.getAttribute("aria-label"))).toEqual([
      "复制全文",
      "引用回复",
      "从此处分叉",
    ]);
    expect([...lastBar.querySelectorAll("button")].map((b) => b.getAttribute("aria-label"))).toEqual([
      "复制全文",
      "引用回复",
      "从此处分叉",
      "重试",
    ]);

    await act(async () => {
      lastBar.querySelector<HTMLButtonElement>('button[aria-label="重试"]')!.click();
    });
    expect(onRetry).toHaveBeenCalledTimes(1);

    // 离线时「从此处分叉」禁用
    await render(
      h(ChatTranscript, {
        items: failedItems,
        nodeId: "n1",
        projectId: "p1",
        threadId: "t1",
        online: false,
        onQuote,
        onFork,
        onRetryInterrupted: onRetry,
      }),
    );
    expect(
      document.querySelector<HTMLButtonElement>('[data-item-id="a2"] button[aria-label="从此处分叉"]')!.disabled,
    ).toBe(true);
  });

  it("ChatComposer 粘贴文件引用（files / text/uri-list / synDesktop.readClipboardFiles）插入光标处且完整保留原有草稿", async () => {
    function Harness({
      nodeId,
      threadId,
      initialText,
    }: {
      nodeId: string;
      threadId: string;
      initialText: string;
    }) {
      const [text, setText] = useState(initialText);
      return h(ChatComposer, {
        draftKey: `${nodeId}:${threadId}`,
        value: text,
        onChange: setText,
        canSend: Boolean(text.trim()),
        onSend: vi.fn(),
        mentions: {
          nodeId,
          threadId,
          refs: [],
          changeRefs: vi.fn(),
          command: vi.fn(),
        },
      });
    }

    // 1) 通道一：clipboardData.files + synDesktop.getPathForFile（同机）
    const fileWithPath = new File(["hello"], "demo.txt", { type: "text/plain" });
    const readClipboardFiles = vi.fn(async () => ["/Users/alice/from-native.md"]);
    (window as { synDesktop?: unknown }).synDesktop = {
      platform: "darwin",
      getPathForFile: (f: File) => (f === fileWithPath ? "/Users/alice/demo.txt" : ""),
      readClipboardFiles,
    };

    await render(h(Harness, { key: "c1", nodeId: "n1", threadId: "t-c1", initialText: "请帮我检查一下" }));
    const textarea1 = document.querySelector("textarea")!;
    await act(async () => {
      textarea1.setSelectionRange(5, 5); // "请帮我检查" | "一下"
      const evt = dispatchPaste(textarea1, { files: [fileWithPath] });
      expect(evt.defaultPrevented).toBe(true);
    });
    expect(textarea1.value).toBe("请帮我检查 /Users/alice/demo.txt 一下");
    expect(readClipboardFiles).not.toHaveBeenCalled();

    // 2) 通道二：clipboardData.files 为空，text/uri-list 含 file:// URI
    await render(h(Harness, { key: "c2", nodeId: "n1", threadId: "t-c2", initialText: "请帮我检查" }));
    const textarea2 = document.querySelector("textarea")!;
    await act(async () => {
      textarea2.setSelectionRange(5, 5);
      const evt = dispatchPaste(textarea2, {
        files: [],
        uriList: "# comment\r\nfile:///Users/alice/my%20doc.md\r\n",
      });
      expect(evt.defaultPrevented).toBe(true);
    });
    expect(textarea2.value).toBe('请帮我检查 "/Users/alice/my doc.md"');

    // 3) 通道三：files 与 uri-list 与 text/plain 均为空，回退到 synDesktop.readClipboardFiles() 并支持 WSL 路径规范化
    store.useWorkbench.setState({
      nodes: { n1: makeLocalNode(makeSnapshot(), "wsl") },
      selected: { nodeId: "n1", threadId: "t-c3" },
    });
    const wslReadClipboard = vi.fn(async () => ["D:\\repo\\spec file.md"]);
    (window as { synDesktop?: unknown }).synDesktop = {
      platform: "win32",
      readClipboardFiles: wslReadClipboard,
    };

    await render(h(Harness, { key: "c3", nodeId: "n1", threadId: "t-c3", initialText: "请帮我检查" }));
    const textarea3 = document.querySelector("textarea")!;
    await act(async () => {
      textarea3.setSelectionRange(5, 5);
      const evt = dispatchPaste(textarea3, { files: [], uriList: "", plain: "" });
      expect(evt.defaultPrevented).toBe(true);
      await Promise.resolve();
    });
    expect(wslReadClipboard).toHaveBeenCalledTimes(1);
    expect(textarea3.value).toBe('请帮我检查 "/mnt/d/repo/spec file.md"');

    // 4) 跨机节点：绝不覆盖清空原有草稿文字，给出友好提示
    (window as { synDesktop?: unknown }).synDesktop = {
      platform: "darwin",
      readClipboardFiles: vi.fn(async () => ["/Users/alice/local-temp.txt"]),
    };
    store.useWorkbench.setState({
      nodes: {
        "remote-1": {
          config: { nodeId: "remote-1", label: "远端", baseUrl: "http://100.64.0.2:18940", token: "t", isLocal: false },
          status: "online",
          snapshot: makeSnapshot(),
        },
      },
      selected: { nodeId: "remote-1", threadId: "t-c4" },
    });
    await render(h(Harness, { key: "c4", nodeId: "remote-1", threadId: "t-c4", initialText: "跨机草稿内容" }));
    const textarea4 = document.querySelector("textarea")!;
    await act(async () => {
      dispatchPaste(textarea4, { files: [], uriList: "", plain: "" });
      await Promise.resolve();
    });
    expect(textarea4.value).toBe("跨机草稿内容");
    expect(document.querySelector('[role="status"]')?.textContent).toContain("跨机对话");

    // 5) noteAction 纯备注框不拦截粘贴为文件引用
    function NoteHarness() {
      const [text, setText] = useState("备注");
      return h(ChatComposer, {
        draftKey: "n1:note",
        value: text,
        onChange: setText,
        canSend: true,
        onSend: vi.fn(),
        noteAction: "确认交接",
      });
    }
    const noteReadClipboard = vi.fn(async () => ["/Users/alice/should-not-insert.md"]);
    (window as { synDesktop?: unknown }).synDesktop = {
      platform: "darwin",
      readClipboardFiles: noteReadClipboard,
    };
    await render(h(NoteHarness, { key: "note" }));
    const noteTextarea = document.querySelector("textarea")!;
    await act(async () => {
      const evt = dispatchPaste(noteTextarea, { files: [], uriList: "file:///Users/alice/x.md", plain: "" });
      expect(evt.defaultPrevented).toBe(false);
    });
    expect(noteReadClipboard).not.toHaveBeenCalled();
    expect(noteTextarea.value).toBe("备注");
  });

  it("ActiveThreadView 在本轮出错时给最后一条 AI 回复启用操作栏重试并重发上一条用户消息", async () => {
    vi.spyOn(store, "getWorkflows").mockResolvedValue({ items: [] } as never);
    vi.spyOn(store, "governanceClient").mockReturnValue({
      listMcpConnectionRecords: async () => [],
      getQueuedMessages: async () => [],
    } as never);
    const sendSpy = vi.spyOn(store, "sendMessageToNode").mockResolvedValue();
    const errSnap = makeSnapshot("error");
    const items: TranscriptItem[] = [
      { type: "user", threadId: "t1", itemId: "u1", text: "重新跑一次", createdAt: at },
      { type: "assistant", threadId: "t1", itemId: "a1", text: "部分输出", status: "error", createdAt: at },
    ];
    store.useWorkbench.setState({ items, nodes: { n1: makeLocalNode(errSnap) } });
    await render(
      h(ActiveThreadView, {
        node: makeLocalNode(errSnap),
        thread: errSnap.threads[0],
        drawer: false,
        toggleDrawer: vi.fn(),
      }),
    );
    const retryBtn = document.querySelector<HTMLButtonElement>(
      '[data-item-id="a1"] [data-testid="assistant-action-bar"] button[aria-label="重试"]',
    );
    expect(retryBtn).toBeTruthy();
    await act(async () => {
      retryBtn!.click();
    });
    expect(sendSpy).toHaveBeenCalledWith("n1", "t1", "重新跑一次", "agent", undefined);
  });
});
