// @vitest-environment happy-dom
import { randomUUID } from "node:crypto";
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { AcpEngine } from "../src/kernel/acpEngine";
import { ActiveThreadView } from "../src/renderer/features/chat/ActiveThreadView";
import { getComposerEntry, useComposerEnhancements } from "../src/renderer/store/composerEnhancements";
import { setHandoffDraft } from "../src/renderer/store/handoffDraft";
import * as store from "../src/renderer/store/workbenchStore";
import {
  clearDraftAttachments,
  getDraftAttachments,
  writeDraftEntries,
} from "../src/renderer/widgets/ChatCore/ContextBadge";
import { HandoffModal } from "../src/renderer/widgets/HandoffComposer";
import {
  KernelSnapshot,
  type AcpEntryDescriptor,
  type ConversationThreadRecord,
} from "../src/shared/protocol";
import { fixture } from "./kernelFixture";
import { ensureTestStorage } from "./testStorage";

(window as unknown as import("happy-dom").Window).happyDOM.settings.fetch.disableSameOriginPolicy = true;

const at = "2026-12-13T10:00:00.000Z";
const times = { createdAt: at, updatedAt: at, lastActivityAt: at };

const mockEntries: AcpEntryDescriptor[] = [
  {
    id: "claude",
    label: "Claude",
    command: "claude",
    installed: true,
    models: [{ modelId: "claude-sonnet", name: "Claude Sonnet" }],
    capabilities: { nativeCompact: false, mcp: false, loadSession: true, cancel: true },
  },
  {
    id: "codex",
    label: "Codex",
    command: "codex",
    installed: true,
    models: [{ modelId: "gpt-5", name: "GPT-5" }],
    capabilities: { nativeCompact: false, mcp: false, loadSession: true, cancel: true },
  },
];

function makeSnapshot(threads: ConversationThreadRecord[]): KernelSnapshot {
  return KernelSnapshot.parse({
    epoch: "e1",
    seq: 1,
    machine: { machineId: "n", hostname: "local", displayName: "测试机", osKind: "linux" },
    settings: { defaultAgent: "claude", defaultModel: "claude-sonnet", defaultPermissionMode: "ask" },
    entries: mockEntries,
    projects: [{ projectId: "p1", machineId: "n", name: "测试项目", cwd: "/tmp/demo", ...times }],
    threads,
    pendingApprovals: [],
    touchedFilesByThread: {
      t0: [{ relPath: "src/app.ts", action: "modified", threadId: "t0", updatedAt: at }],
    },
  });
}

function makeBaseThread(overrides: Partial<ConversationThreadRecord> = {}): ConversationThreadRecord {
  return {
    threadId: "t0",
    projectId: "p1",
    entryId: "claude",
    modelId: "claude-sonnet",
    title: "原对话",
    status: "idle",
    originKind: "user",
    queuedCount: 0,
    archived: false,
    permissionMode: "ask",
    ...times,
    ...overrides,
  };
}

let root: Root;
const initialState = store.useWorkbench.getState();

beforeEach(() => {
  ensureTestStorage();
  localStorage.clear();
  sessionStorage.clear();
  clearDraftAttachments("n:t0");
  clearDraftAttachments("n:t1");
  clearDraftAttachments("handoff:n:t0");
  clearDraftAttachments("handoff:n:t1");
  setHandoffDraft("n:t0", undefined);
  setHandoffDraft("n:t1", undefined);
  useComposerEnhancements.setState({ entries: {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(40, 300, 180, 28));
  const t0 = makeBaseThread();
  const snapshot = makeSnapshot([t0]);
  const node: store.NodeView = {
    config: { nodeId: "n", label: "本机", baseUrl: "http://localhost", token: "", isLocal: true },
    status: "online",
    snapshot,
  };
  store.useWorkbench.setState(
    { ...initialState, nodes: { n: node }, selected: { nodeId: "n", threadId: "t0" } },
    true,
  );
  root = createRoot(document.body.appendChild(document.createElement("div")));
});

afterEach(() => {
  act(() => root.unmount());
  store.connections.clear();
  store.useWorkbench.setState(initialState, true);
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function fillTextarea(el: HTMLTextAreaElement, value: string) {
  await act(async () => {
    const proto = HTMLTextAreaElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
    el.setSelectionRange(value.length, value.length);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function findButton(label: string) {
  return [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (b) => b.getAttribute("aria-label") === label || b.textContent?.includes(label),
  );
}

describe("Phase 1 1C: modal handoff & auto-send first message", () => {
  it("1. mounts handoff in [role='dialog'] while preserving original thread draft & attachments across open, cancel, and error", async () => {
    const node = store.useWorkbench.getState().nodes.n!;
    const thread = node.snapshot!.threads[0]!;
    store.setThreadDraft("n:t0", "原对话尚未发送的草稿");
    writeDraftEntries("n:t0", [{ kind: "file", file: new File(["hello"], "spec.txt", { type: "text/plain" }) }]);

    await act(async () => {
      root.render(h(ActiveThreadView, { node, thread, drawer: false, toggleDrawer: vi.fn() }));
    });

    const bottomTextarea = () =>
      document.querySelector<HTMLTextAreaElement>('[data-thread-id="t0"] [data-chat-composer] textarea')!;
    expect(bottomTextarea().value).toBe("原对话尚未发送的草稿");
    expect(document.body.textContent).toContain("spec.txt");

    // Open handoff modal via thread action event (preserves bottom draft)
    await act(async () => {
      window.dispatchEvent(new CustomEvent("syn-thread-action", { detail: { threadId: "t0", action: "handoff" } }));
    });

    const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog).toBeTruthy();
    expect(document.querySelectorAll("[data-chat-composer] textarea")).toHaveLength(2);
    expect(bottomTextarea().value).toBe("原对话尚未发送的草稿");
    expect(document.querySelector('[data-thread-id="t0"]')?.textContent).toContain("spec.txt");

    const modalTextarea = dialog!.querySelector<HTMLTextAreaElement>("[data-chat-composer] textarea")!;
    await fillTextarea(modalTextarea, "给接手方的新任务");
    expect(bottomTextarea().value).toBe("原对话尚未发送的草稿");

    // Cancel via 取消交接 button -> closes dialog and preserves original draft & attachment
    await act(async () => {
      findButton("取消交接")!.click();
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(bottomTextarea().value).toBe("原对话尚未发送的草稿");
    expect(document.querySelector('[data-thread-id="t0"]')?.textContent).toContain("spec.txt");

    // Re-open, fail handoffThread -> dialog stays open with error and original draft stays intact
    const handoffSpy = vi.spyOn(store, "handoffThread").mockRejectedValueOnce(new Error("网络断开"));
    await act(async () => {
      window.dispatchEvent(new CustomEvent("syn-thread-action", { detail: { threadId: "t0", action: "handoff" } }));
    });
    const modalTa2 = document.querySelector<HTMLTextAreaElement>('[role="dialog"] [data-chat-composer] textarea')!;
    await fillTextarea(modalTa2, "失败也不丢草稿");
    await act(async () => {
      findButton("交接并发送")!.click();
    });
    expect(handoffSpy).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[role="dialog"]')).toBeTruthy();
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("操作失败");
    expect(bottomTextarea().value).toBe("原对话尚未发送的草稿");
  });

  it("2. auto-sends first message once in the same first turn with bootstrapContext (without duplicate note) and renders note once in UI", async () => {
    const f = await fixture();
    const c = f.client;
    const parent = await f.thread("mock");
    await c.sendMessage(parent.threadId, { text: "先排查登录流程", requestId: randomUUID(), creationSource: "user" });
    await f.done(parent.threadId);

    const firstMsg = "请接手并修复登录超时问题";
    const child = await c.handoffThread(
      parent.threadId,
      { agentId: "lenny", note: firstMsg, autoSendFirstMessage: true },
      undefined,
      "idem-auto-send-1",
    );
    expect(child.handoffMeta?.handoffRequestId).toBe("idem-auto-send-1");

    const detail = await f.done(child.threadId);
    expect(detail.thread.handoffMeta?.firstMessageAutoSent).toBe(true);
    expect(detail.items.filter((i) => i.type === "user")).toHaveLength(1);
    expect(detail.items.find((i) => i.type === "user")).toMatchObject({ text: firstMsg });
    expect(detail.items.some((i) => i.type === "assistant" && i.text.includes(`answer ${firstMsg}`))).toBe(true);

    // Verify wire session/prompt for child received bootstrapContext + firstMsg in 1 turn, with firstMsg appearing once
    const promptCalls = f.calls().filter((call: { method: string; params?: { prompt?: Array<{ text?: string }> } }) => {
      if (call.method !== "session/prompt") return false;
      const promptText = call.params?.prompt?.[0]?.text ?? "";
      return promptText.includes(firstMsg);
    });
    expect(promptCalls).toHaveLength(1);
    const fullPromptText = promptCalls[0].params.prompt[0].text as string;
    expect(fullPromptText).toContain(`从 mock / ${parent.title} 接手。`);
    expect(fullPromptText.split(firstMsg)).toHaveLength(2);

    // Backward compatibility: legacy handoff without autoSendFirstMessage stays idle with 0 items and preserves note in bootstrap
    const legacyChild = await c.handoffThread(parent.threadId, { agentId: "lenny", note: "老调用仅传备注" });
    expect(legacyChild.handoffMeta?.firstMessageAutoSent).toBeUndefined();
    expect((await c.getThreadDetail(legacyChild.threadId)).items).toHaveLength(0);
    await c.sendMessage(legacyChild.threadId, { text: "手动第一句", requestId: randomUUID(), creationSource: "user" });
    await f.done(legacyChild.threadId);
    const legacyPrompt = f
      .calls()
      .find(
        (call: { method: string; params?: { prompt?: Array<{ text?: string }> } }) =>
          call.method === "session/prompt" && (call.params?.prompt?.[0]?.text ?? "").includes("手动第一句"),
      );
    expect(legacyPrompt.params.prompt[0].text).toContain("老调用仅传备注");

    // UI check: ActiveThreadView does not duplicate meta.note in the divider card when firstMessageAutoSent is true
    const uiChild = makeBaseThread({
      threadId: "t1",
      entryId: "codex",
      previousThreadId: "t0",
      handoffMeta: {
        fromThreadId: "t0",
        fromAgentLabel: "Claude",
        toAgentLabel: "Codex",
        note: firstMsg,
        autoSendFirstMessage: true,
        firstMessageAutoSent: true,
      },
    });
    const uiSnap = makeSnapshot([makeBaseThread(), uiChild]);
    const uiNode: store.NodeView = {
      config: { nodeId: "n", label: "本机", baseUrl: "http://localhost", token: "", isLocal: true },
      status: "online",
      snapshot: uiSnap,
    };
    store.useWorkbench.setState({
      nodes: { n: uiNode },
      selected: { nodeId: "n", threadId: "t1" },
      items: [{ type: "user", threadId: "t1", itemId: "u-first", text: firstMsg, createdAt: at }],
    });

    await act(async () => {
      root.render(h(ActiveThreadView, { node: uiNode, thread: uiChild, drawer: false, toggleDrawer: vi.fn() }));
    });
    const transcriptContent = document.querySelector('[data-testid="chat-transcript-content"]')!;
    expect(transcriptContent.textContent).toContain("从 Claude 交给 Codex");
    expect((transcriptContent.textContent ?? "").split(firstMsg)).toHaveLength(2);
  });

  it("3. deduplicates double-clicks in modal and concurrent/repeated idempotency keys on backend", async () => {
    // UI double-click guard
    let resolveHandoff!: () => void;
    const handoffSpy = vi
      .spyOn(store, "handoffThread")
      .mockImplementation(() => new Promise<void>((r) => { resolveHandoff = r; }));
    const node = store.useWorkbench.getState().nodes.n!;
    const thread = node.snapshot!.threads[0]!;

    await act(async () => {
      root.render(
        h(HandoffModal, {
          open: true,
          nodeId: "n",
          thread,
          entries: mockEntries,
          initialNote: "双击防重消息",
          disabled: false,
          close: vi.fn(),
        }),
      );
    });
    const sendBtn = findButton("交接并发送")!;
    await act(async () => {
      sendBtn.click();
      sendBtn.click();
    });
    expect(handoffSpy).toHaveBeenCalledTimes(1);
    expect(handoffSpy.mock.calls[0]![1]).toMatchObject({
      note: "双击防重消息",
      autoSendFirstMessage: true,
    });
    expect(handoffSpy.mock.calls[0]![2]).toMatch(/^[0-9a-f-]{36}$/i);
    await act(async () => resolveHandoff());

    // Backend concurrent & sequential idempotency with autoSendFirstMessage
    const f = await fixture();
    const c = f.client;
    const parent = await f.thread("mock");
    const body = { agentId: "lenny", note: "幂等并发首发", autoSendFirstMessage: true };
    const [h1, h2] = await Promise.all([
      c.handoffThread(parent.threadId, body, undefined, "same-idem-key"),
      c.handoffThread(parent.threadId, body, undefined, "same-idem-key"),
    ]);
    const h3 = await c.handoffThread(parent.threadId, body, undefined, "same-idem-key");
    expect(h1.threadId).toBe(h2.threadId);
    expect(h3.threadId).toBe(h1.threadId);

    const detail = await f.done(h1.threadId);
    expect(detail.items.filter((i) => i.type === "user")).toHaveLength(1);
    const snap = await c.snapshot();
    expect(snap.threads.filter((t) => t.previousThreadId === parent.threadId)).toHaveLength(1);
    const childPrompts = f
      .calls()
      .filter(
        (call: { method: string; params?: { prompt?: Array<{ text?: string }> } }) =>
          call.method === "session/prompt" && (call.params?.prompt?.[0]?.text ?? "").includes("幂等并发首发"),
      );
    expect(childPrompts).toHaveLength(1);
  });

  it("4. on creation ok + auto-send failure: avoids 500/duplicate thread, jumps to child, prefills draft, keeps bootstrapContext valid, and allows one-click resend", async () => {
    // Backend: first send fails -> returns child with firstMessageAutoSent: false & error, preserves bootstrapContext for manual resend
    const f = await fixture();
    const c = f.client;
    const parent = await f.thread("mock");
    const sendSpy = vi.spyOn(AcpEngine.prototype, "sendMessage").mockImplementationOnce(() => {
      throw new Error("首条消息网关暂不可达");
    });

    const child = await c.handoffThread(
      parent.threadId,
      { agentId: "lenny", note: "需要补发的首条消息", autoSendFirstMessage: true },
      undefined,
      "idem-fail-first-1",
    );
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(child.handoffMeta?.firstMessageAutoSent).toBe(false);
    expect(child.handoffMeta?.firstMessageError).toContain("首条消息网关暂不可达");
    expect((await c.getThreadDetail(child.threadId)).items).toHaveLength(0);

    // Retrying handoff with same idempotencyKey returns existing child instead of creating a second thread
    const replay = await c.handoffThread(
      parent.threadId,
      { agentId: "lenny", note: "需要补发的首条消息", autoSendFirstMessage: true },
      undefined,
      "idem-fail-first-1",
    );
    expect(replay.threadId).toBe(child.threadId);
    expect((await c.snapshot()).threads.filter((t) => t.previousThreadId === parent.threadId)).toHaveLength(1);

    // Manual one-click resend on the child thread still receives bootstrapContext + message
    await c.sendMessage(child.threadId, {
      text: "需要补发的首条消息",
      requestId: randomUUID(),
      creationSource: "user",
    });
    const finalDetail = await f.done(child.threadId);
    expect(finalDetail.items.filter((i) => i.type === "user")).toHaveLength(1);
    const resendPrompt = f
      .calls()
      .find(
        (call: { method: string; params?: { prompt?: Array<{ text?: string }> } }) =>
          call.method === "session/prompt" && (call.params?.prompt?.[0]?.text ?? "").includes("需要补发的首条消息"),
      );
    expect(resendPrompt.params.prompt[0].text).toContain(`从 mock / ${parent.title} 接手。`);
    expect(resendPrompt.params.prompt[0].text.split("需要补发的首条消息")).toHaveLength(2);

    // Frontend store + ActiveThreadView: jumps to created child, prefills draft, shows toast, allows resend
    const returnedChild = makeBaseThread({
      threadId: "t-child-fail",
      entryId: "codex",
      modelId: "gpt-5",
      previousThreadId: "t0",
      handoffMeta: {
        fromThreadId: "t0",
        fromAgentLabel: "Claude",
        toAgentLabel: "Codex",
        note: "补发草稿内容",
        autoSendFirstMessage: true,
        firstMessageAutoSent: false,
        firstMessageError: "上游超时",
      },
    });
    const fakeClient = {
      handoffThread: vi.fn().mockResolvedValue(returnedChild),
      getThreadDetail: vi.fn().mockResolvedValue({
        thread: returnedChild,
        items: [],
        queuedMessages: [],
        runtime: {},
        pendingApprovals: [],
        pendingQuestion: null,
        touchedFiles: [],
      }),
      getQueuedMessages: vi.fn().mockResolvedValue([]),
      sendMessage: vi.fn().mockResolvedValue({ thread: returnedChild, runId: "r1", queued: false }),
    };
    store.connections.set("n", { client: fakeClient as never, socket: {} as never });
    const toastErrSpy = vi.spyOn(toast, "error");

    await act(async () => {
      await store.handoffThread(
        "t0",
        { agentId: "codex", note: "补发草稿内容", autoSendFirstMessage: true },
        "idem-ui-fail-1",
      );
    });
    expect(toastErrSpy).toHaveBeenCalledWith(expect.stringContaining("接手对话已创建，首条消息未能自动发出"));
    expect(store.useWorkbench.getState().selected).toEqual({ nodeId: "n", threadId: "t-child-fail" });
    expect(fakeClient.getThreadDetail.mock.calls[0]?.[0]).toBe("t-child-fail");
    expect(store.useWorkbench.getState().draftsByThread["n:t-child-fail"]).toBe("补发草稿内容");
    expect(getComposerEntry("n:t-child-fail").draft?.text).toBe("补发草稿内容");

    const updatedNode = store.useWorkbench.getState().nodes.n!;
    await act(async () => {
      root.render(
        h(ActiveThreadView, { node: updatedNode, thread: returnedChild, drawer: false, toggleDrawer: vi.fn() }),
      );
    });
    const childTextarea = document.querySelector<HTMLTextAreaElement>(
      '[data-thread-id="t-child-fail"] [data-chat-composer] textarea',
    )!;
    expect(childTextarea.value).toBe("补发草稿内容");

    await act(async () => {
      childTextarea.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Enter", cancelable: true }));
    });
    expect(fakeClient.sendMessage).toHaveBeenCalledWith(
      "t-child-fail",
      expect.objectContaining({ text: "补发草稿内容", creationSource: "user" }),
    );
  });

  it("5. renders unified composer parity in HandoffModal (full 3-column ModelPicker, WorkflowPicker, paperclip, PermissionPicker, @ mentions, circular Send) while isolating parent state", async () => {
    const siblingThread = makeBaseThread({
      threadId: "t-ref",
      title: "架构设计讨论",
      entryId: "codex",
      modelId: "gpt-5",
    });
    const t0 = makeBaseThread({ permissionMode: "ask" });
    const snapshot = makeSnapshot([t0, siblingThread]);
    const fakeClient = {
      getWorkflows: vi.fn().mockResolvedValue({
        docPath: "工作流.md",
        exists: true,
        updatedAt: at,
        items: [
          {
            id: "wf-tdd",
            title: "严格 TDD 流程",
            source: "工作流.md",
            summary: "先红后绿再重构",
            body: "1. 先写失败测试\n2. 最小实现转绿",
          },
        ],
      }),
      getQueuedMessages: vi.fn().mockResolvedValue([]),
      uploadAttachment: vi.fn().mockResolvedValue({
        relPath: ".syn-attachments/diagram.png",
        sizeBytes: 12,
        mimeType: "image/png",
      }),
    };
    store.connections.set("n", { client: fakeClient as never, socket: {} as never });
    const node: store.NodeView = {
      config: { nodeId: "n", label: "本机", baseUrl: "http://localhost", token: "", isLocal: true },
      status: "online",
      snapshot,
    };
    store.useWorkbench.setState(
      {
        ...initialState,
        nodes: { n: node },
        selected: { nodeId: "n", threadId: "t0" },
      },
      true,
    );

    // Seed parent thread draft, attachment, workflow, and reference
    store.setThreadDraft("n:t0", "父对话保留草稿");
    store.setThreadWorkflows("n:t0", ["wf-parent"]);
    store.setThreadReferences("n:t0", ["t-parent-ref"]);
    writeDraftEntries("n:t0", [
      { kind: "file", file: new File(["parent-data"], "parent-keep.txt", { type: "text/plain" }) },
    ]);

    await act(async () => {
      root.render(h(ActiveThreadView, { node, thread: t0, drawer: false, toggleDrawer: vi.fn() }));
    });
    await act(async () => {
      window.dispatchEvent(new CustomEvent("syn-thread-action", { detail: { threadId: "t0", action: "handoff" } }));
    });

    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog).toBeTruthy();

    // Header bar and context preview live OUTSIDE [data-chat-composer]
    const modalComposer = dialog.querySelector<HTMLElement>("[data-chat-composer]")!;
    expect(modalComposer).toBeTruthy();
    expect(dialog.querySelector('[data-testid="handoff-context-preview"]')).toBeTruthy();
    expect(modalComposer.querySelector('[data-testid="handoff-context-preview"]')).toBeNull();
    expect(modalComposer.textContent).not.toContain("取消交接");

    // Zero legacy [aria-label="交给哪个智能体"] dropdown!
    expect(document.querySelector('[aria-label="交给哪个智能体"]')).toBeNull();

    // Circular paper-plane send button: aria-label="确认交接" when empty, rounded-full, no text label inside button
    const emptySendBtn = modalComposer.querySelector<HTMLButtonElement>('button[aria-label="确认交接"]')!;
    expect(emptySendBtn).toBeTruthy();
    expect(emptySendBtn.className).toContain("rounded-full");
    expect(emptySendBtn.textContent?.trim() ?? "").toBe("");

    // WorkflowPicker, paperclip button, PermissionPicker all rendered inside modal composer
    expect(modalComposer.querySelector('button[aria-label="工作流"]')).toBeTruthy();
    expect(modalComposer.querySelector('button[aria-label="添加文件或图片"]')).toBeTruthy();
    expect(modalComposer.querySelector('button[aria-label="对话权限模式"]')).toBeTruthy();

    // Unified 3-column ModelPicker receives ALL installed entries (claude + codex) and switches cross-vendor without closing
    const pickerTrigger = modalComposer.querySelector<HTMLButtonElement>('[data-testid="unified-model-picker-trigger"]')!;
    expect(pickerTrigger).toBeTruthy();
    await act(async () => {
      pickerTrigger.click();
    });
    const popover = document.querySelector<HTMLElement>('[data-testid="unified-model-picker-popover"]')!;
    expect(popover).toBeTruthy();
    const claudeTab = [...popover.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.getAttribute("aria-label") === "Claude",
    )!;
    const codexTab = [...popover.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.getAttribute("aria-label") === "Codex",
    )!;
    expect(claudeTab).toBeTruthy();
    expect(codexTab).toBeTruthy();
    expect(claudeTab.getAttribute("aria-disabled")).toBe("false");
    expect(codexTab.getAttribute("aria-disabled")).toBe("false");

    // Switch tab to Claude inside 3-column ModelPicker -> popover stays open and allows picking Claude Sonnet
    await act(async () => {
      claudeTab.click();
    });
    expect(document.querySelector('[data-testid="unified-model-picker-popover"]')).toBeTruthy();
    const sonnetOption = [...popover.querySelectorAll<HTMLElement>('[role="option"]')].find((o) =>
      o.textContent?.includes("Claude Sonnet"),
    )!;
    expect(sonnetOption).toBeTruthy();
    await act(async () => {
      sonnetOption.click();
    });

    // Add attachment via hidden file input -> button aria-label switches from "确认交接" to "交接并发送" even with empty text!
    const fileInput = modalComposer.querySelector<HTMLInputElement>('[data-testid="composer-file-input"]')!;
    const handoffFile = new File(["handoff-note"], "handoff-spec.md", { type: "text/markdown" });
    await act(async () => {
      Object.defineProperty(fileInput, "files", { value: [handoffFile], configurable: true });
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(modalComposer.textContent).toContain("handoff-spec.md");
    expect(modalComposer.querySelector('button[aria-label="交接并发送"]')).toBeTruthy();
    expect(modalComposer.querySelector('button[aria-label="确认交接"]')).toBeNull();

    // Select workflow via WorkflowPicker
    await act(async () => {
      modalComposer.querySelector<HTMLButtonElement>('button[aria-label="工作流"]')!.click();
    });
    await act(async () => {
      const wfSwitch = document.querySelector<HTMLButtonElement>(
        '[data-testid="workflow-carry-switch"] button[role="switch"]',
      )!;
      wfSwitch.click();
    });
    await act(async () => {
      const wfOption = [...document.querySelectorAll<HTMLElement>('[role="menuitem"], [role="option"]')].find((el) =>
        el.textContent?.includes("严格 TDD 流程"),
      )!;
      wfOption.click();
    });
    expect(modalComposer.textContent).toContain("严格 TDD 流程");

    // Mention sibling thread via @ popover
    const modalTa = modalComposer.querySelector<HTMLTextAreaElement>("textarea")!;
    await fillTextarea(modalTa, "@架构");
    const mentionChoice = [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes("架构设计讨论"),
    )!;
    expect(mentionChoice).toBeTruthy();
    await act(async () => {
      mentionChoice.click();
    });
    expect(modalComposer.textContent).toContain("@架构设计讨论");

    // Select PermissionMode = bypass ("完全访问")
    await act(async () => {
      modalComposer.querySelector<HTMLButtonElement>('button[aria-label="对话权限模式"]')!.click();
    });
    await act(async () => {
      const bypassItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"], [role="option"]')].find((el) =>
        el.textContent?.includes("完全访问"),
      )!;
      bypassItem.click();
    });

    // Submit with >2000 char message -> sends firstMessage, permissionMode, workflowIds, referencedThreadIds, attachments
    const longMsg = "长文交接指令：" + "A".repeat(2200);
    await fillTextarea(modalTa, longMsg);
    const handoffSpy = vi.spyOn(store, "handoffThread").mockResolvedValue(undefined);
    await act(async () => {
      modalComposer.querySelector<HTMLButtonElement>('button[aria-label="交接并发送"]')!.click();
      await vi.waitFor(() => expect(handoffSpy).toHaveBeenCalledTimes(1));
    });
    expect(handoffSpy.mock.calls[0]![0]).toBe("t0");
    expect(handoffSpy.mock.calls[0]![1]).toEqual({
      agentId: "claude",
      modelId: "claude-sonnet",
      firstMessage: longMsg,
      openingDocs: { whoamiEnabled: false, agentsMdEnabled: false },
      permissionMode: "bypass",
      workflowIds: ["wf-tdd"],
      referencedThreadIds: ["t-ref"],
      attachments: [
        {
          relPath: ".syn-attachments/diagram.png",
          sizeBytes: 12,
          mimeType: "image/png",
          name: "handoff-spec.md",
        },
      ],
      autoSendFirstMessage: true,
    });

    // Modal closed & handoffComposerKey cleaned up, while parent thread's draft, attachments, workflows, and refs are 100% untouched!
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(getDraftAttachments("handoff:n:t0")).toHaveLength(0);
    expect(store.useWorkbench.getState().selectedWorkflowIdsByKey["handoff:n:t0"]).toEqual([]);
    expect(getComposerEntry("handoff:n:t0").draft).toBeUndefined();

    expect(store.useWorkbench.getState().draftsByThread["n:t0"]).toBe("父对话保留草稿");
    expect(store.useWorkbench.getState().selectedWorkflowIdsByKey["n:t0"]).toEqual(["wf-parent"]);
    expect(store.useWorkbench.getState().referencedIdsByKey["n:t0"]).toEqual(["t-parent-ref"]);
    expect(getDraftAttachments("n:t0")).toHaveLength(1);
    expect(document.querySelector('[data-thread-id="t0"]')?.textContent).toContain("parent-keep.txt");
  });

  it("6. forwards >2000 char firstMessage, permissionMode, workflowIds, referencedThreadIds, and attachments end-to-end on backend (including attachment-only handoff & failed auto-send restore)", async () => {
    // 旧预期：默认 ask 源线程交接传 permissionMode: "bypass" 可提权至 bypass
    // 新预期：按 B-P0-4 拍板，handoff 以源线程 effectivePermissionMode 为不可突破天花板；
    //   1) ask 源线程传 bypass 被钳制/拒绝不提权；2) bypass 源线程继续端到端验证全部参数透传。
    // 依据：Wave 1 B-P0-4
    const f = await fixture();
    const c = f.client;
    const askParent = await f.thread("mock");
    const askHanded = await c.handoffThread(askParent.threadId, { agentId: "lenny", permissionMode: "bypass" }).catch((e) => e);
    if (askHanded instanceof Error) {
      expect((askHanded as { status?: number }).status).toBe(403);
    } else {
      expect(askHanded.permissionMode).not.toBe("bypass");
      expect(askHanded.effectivePermissionMode).not.toBe("bypass");
    }
    const bypassProj = await f.project();
    const parent = await c.createThread({ projectId: bypassProj.projectId, entryId: "mock", permissionMode: "bypass" });
    const refThread = await f.thread("mock");
    await c.sendMessage(refThread.threadId, {
      text: "参考对话里的关键结论",
      requestId: randomUUID(),
      creationSource: "user",
    });
    await f.done(refThread.threadId);

    // R1-B01 契约升级：旧预期 createWorkflow 无需落槌直写 → 新预期写入 工作流/*.md 受 428 identity_or_rules 落槌保护，确认票据后继续原 handoff 端到端断言。
    const wfReq = {
      title: "交接核对清单",
      source: "测试",
      body: "第一步：运行回归测试",
    };
    const wfGavel = await c.createWorkflow(wfReq).catch((e) => e);
    expect(wfGavel).toMatchObject({ status: 428, code: "GAVEL_REQUIRED", ticket: { category: "identity_or_rules" } });
    // v0.3.13 explicit two-step mode for withGavelTicket retry
    await c.confirmGavelTicket(wfGavel.ticket.id, { autoExecute: false });
    const wfCreated = await c.withGavelTicket(wfGavel.ticket.id).createWorkflow(wfReq);
    const wfId = wfCreated.items[0]!.id;

    const uploaded = await c.uploadAttachment(
      parent.projectId,
      {
        fileName: "trace.txt",
        mimeType: "text/plain",
        contentBase64: Buffer.from("stacktrace-payload", "utf8").toString("base64"),
      },
      parent.threadId,
    );

    const longFirstMessage = "超长首条指令开始-" + "X".repeat(2400) + "-超长首条指令结束";
    const child = await c.handoffThread(
      parent.threadId,
      {
        agentId: "lenny",
        firstMessage: longFirstMessage,
        permissionMode: "bypass",
        workflowIds: [wfId],
        referencedThreadIds: [refThread.threadId],
        attachments: [
          {
            relPath: uploaded.relPath,
            name: "trace.txt",
            mimeType: uploaded.mimeType,
            sizeBytes: uploaded.sizeBytes,
          },
        ],
        autoSendFirstMessage: true,
      },
      undefined,
      "idem-e2e-full-composer",
    );

    expect(child.permissionMode).toBe("bypass");
    expect(child.effectivePermissionMode).toBe("bypass");

    const detail = await f.done(child.threadId);
    expect(detail.thread.handoffMeta?.firstMessageAutoSent).toBe(true);
    const firstUser = detail.items.find((i) => i.type === "user");
    expect(firstUser).toBeTruthy();
    if (firstUser?.type === "user") {
      expect(firstUser.text).toBe(longFirstMessage);
      expect(firstUser.workflows).toEqual([{ id: wfId, title: "交接核对清单" }]);
      expect(firstUser.referencedThreads?.[0]).toMatchObject({ threadId: refThread.threadId });
      expect(firstUser.attachments).toEqual([
        {
          relPath: uploaded.relPath,
          name: "trace.txt",
          mimeType: uploaded.mimeType,
          sizeBytes: uploaded.sizeBytes,
          sourceOrigin: expect.objectContaining({
            projectId: expect.any(String),
            threadId: child.threadId,
          }),
        },
      ]);
    }

    const wireCall = f
      .calls()
      .find(
        (call: { method: string; params?: { prompt?: Array<{ text?: string }> } }) =>
          call.method === "session/prompt" && (call.params?.prompt?.[0]?.text ?? "").includes(longFirstMessage),
      );
    expect(wireCall).toBeTruthy();
    const wireText = wireCall.params.prompt[0].text as string;
    expect(wireText).toContain("第一步：运行回归测试");
    expect(wireText).toContain(refThread.threadId);
    expect(wireText).toContain(uploaded.relPath);

    // Attachment-only auto-send works end-to-end without any note/firstMessage text
    const attOnlyChild = await c.handoffThread(
      parent.threadId,
      {
        agentId: "lenny",
        attachments: [{ relPath: uploaded.relPath, name: "trace.txt", mimeType: "text/plain", sizeBytes: uploaded.sizeBytes }],
        autoSendFirstMessage: true,
      },
      undefined,
      "idem-e2e-attachment-only",
    );
    const attOnlyDetail = await f.done(attOnlyChild.threadId);
    expect(attOnlyDetail.thread.handoffMeta?.firstMessageAutoSent).toBe(true);
    expect(attOnlyDetail.items.filter((i) => i.type === "user")).toHaveLength(1);

    // Frontend failedAutoSend restores >2000 char firstMessage, refs, workflows, and uploaded attachments to child draftKey
    const failedChild = makeBaseThread({
      threadId: "t-child-full-fail",
      entryId: "codex",
      modelId: "gpt-5",
      permissionMode: "bypass",
      previousThreadId: "t0",
      handoffMeta: {
        fromThreadId: "t0",
        firstMessage: longFirstMessage,
        workflowIds: ["wf-tdd"],
        referencedThreadIds: ["t-ref"],
        attachments: [{ relPath: ".syn-attachments/trace.txt", name: "trace.txt", mimeType: "text/plain", sizeBytes: 18 }],
        autoSendFirstMessage: true,
        firstMessageAutoSent: false,
        firstMessageError: "网关离线",
      },
    });
    const fakeClient = {
      handoffThread: vi.fn().mockResolvedValue(failedChild),
      getThreadDetail: vi.fn().mockResolvedValue({
        thread: failedChild,
        items: [],
        queuedMessages: [],
        runtime: {},
        pendingApprovals: [],
        pendingQuestion: null,
        touchedFiles: [],
      }),
      getQueuedMessages: vi.fn().mockResolvedValue([]),
    };
    store.connections.set("n", { client: fakeClient as never, socket: {} as never });

    await act(async () => {
      await store.handoffThread(
        "t0",
        {
          agentId: "codex",
          firstMessage: longFirstMessage,
          permissionMode: "bypass",
          workflowIds: ["wf-tdd"],
          referencedThreadIds: ["t-ref"],
          attachments: [{ relPath: ".syn-attachments/trace.txt", name: "trace.txt", mimeType: "text/plain", sizeBytes: 18 }],
          autoSendFirstMessage: true,
        },
        "idem-ui-full-fail",
      );
    });
    expect(store.useWorkbench.getState().draftsByThread["n:t-child-full-fail"]).toBe(longFirstMessage);
    expect(store.useWorkbench.getState().selectedWorkflowIdsByKey["n:t-child-full-fail"]).toEqual(["wf-tdd"]);
    expect(store.useWorkbench.getState().referencedIdsByKey["n:t-child-full-fail"]).toEqual(["t-ref"]);
    expect(getDraftAttachments("n:t-child-full-fail")).toEqual([
      {
        kind: "uploaded",
        attachment: { relPath: ".syn-attachments/trace.txt", name: "trace.txt", mimeType: "text/plain", sizeBytes: 18 },
      },
    ]);
  });
});
