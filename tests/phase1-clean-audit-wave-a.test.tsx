// @vitest-environment happy-dom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { toast } from "sonner";
import {
  KernelSnapshot,
  QuotaAccount,
  type GatewayRoutingResponse,
  type PendingQuestionCard,
  type QuotaSource,
  type SetRoutingStrategyRequest,
  type TranscriptItem,
} from "../src/shared/protocol";
import { RemoteHttpError } from "../src/shared/remoteClient";
import { AcpEngine } from "../src/kernel/acpEngine";
import type { Entry } from "../src/kernel/acpEntries";
import { finalizeAsyncContinuation } from "../src/kernel/agent/asyncContinuation";
import { handleIncomingRpcMessage } from "../src/kernel/agent/turnRunner";
import { threadSelectorPath } from "../src/kernel/agent/accountSwitch";
import { ConversationMeta } from "../src/kernel/conversationMeta";
import { httpError } from "../src/kernel/db";
import type { GatewayBackend } from "../src/kernel/gateway/backend";
import { GatewayService } from "../src/kernel/gateway/gatewayService";
import { LennyAutoResume } from "../src/kernel/lennyAutoResume";
import { mutateProjectFile } from "../src/kernel/projectFileOps";
import { updateSelector } from "../src/infra/gateway/selector";
import { AccountManagerPanel } from "../src/renderer/features/usage/AccountManagerPanel";
import { clearQuotaStore } from "../src/renderer/store/quotaStore";
import { clearResourceStore } from "../src/renderer/store/resourceStore";
import {
  applyWorkbenchEvent,
  clearThreadQuestionCards,
  markThreadQuestionToolCallHandled,
  setThreadQuestionCard,
  useQuestionCards,
} from "../src/renderer/store/chatSessionStore";
import * as store from "../src/renderer/store/workbenchStore";
import { FileDrawer } from "../src/renderer/widgets/FileDrawer";
import { executeFileContextAction } from "../src/renderer/widgets/fileDrawerOps";
import { fixture } from "./kernelFixture";
import { ensureTestStorage } from "./testStorage";

ensureTestStorage();
(window as unknown as import("happy-dom").Window).happyDOM.settings.fetch.disableSameOriginPolicy = true;

const nowIso = "2026-12-14T08:00:00.000Z";
const times = { createdAt: nowIso, updatedAt: nowIso, lastActivityAt: nowIso };
const initialWbState = store.useWorkbench.getState();

function makeTmpDir(prefix = "syn-wave-a-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeCard(toolCallId: string, question: string, status: PendingQuestionCard["status"] = "pending"): PendingQuestionCard {
  return {
    toolCallId,
    title: "请确认",
    createdAt: nowIso,
    status,
    questions: [
      {
        id: "q1",
        question,
        multiSelect: false,
        options: [{ label: "是" }, { label: "否" }],
      },
    ],
  };
}

function makeNode(opts: {
  nodeId: string;
  label: string;
  osKind: "mac" | "linux" | "win" | "wsl";
  isLocal: boolean;
  cwd: string;
  lennyAutoResume?: { enabled: boolean; maxSwitchesPerTurn: number; allowWaitForReset: boolean };
}): store.NodeView {
  const snapshot = KernelSnapshot.parse({
    epoch: "e-wave-a",
    seq: 1,
    machine: {
      machineId: opts.nodeId,
      hostname: `${opts.nodeId}.local`,
      displayName: opts.label,
      osKind: opts.osKind,
    },
    settings: {
      defaultAgent: "codex",
      defaultModel: "gpt-5",
      defaultPermissionMode: "ask",
      ...(opts.lennyAutoResume ? { lennyAutoResume: opts.lennyAutoResume } : {}),
    },
    entries: [
      {
        id: "codex",
        label: "Codex",
        command: "codex",
        installed: true,
        automationAllowed: true,
        capabilities: { nativeCompact: true, mcp: true, loadSession: true, cancel: true },
        models: [{ modelId: "gpt-5", name: "GPT-5" }],
      },
    ],
    projects: [{ projectId: "p1", machineId: opts.nodeId, name: "Syn项目", cwd: opts.cwd, isSystem: false, ...times }],
    threads: [
      {
        threadId: "t1",
        title: "Wave A 验证",
        projectId: "p1",
        entryId: "codex",
        modelId: "gpt-5",
        status: "idle",
        archived: false,
        ...times,
      },
    ],
    bots: [],
    pendingApprovals: [],
    touchedFilesByThread: {},
  });
  return {
    config: { nodeId: opts.nodeId, label: opts.label, baseUrl: "http://127.0.0.1:4771", token: "tok", isLocal: opts.isLocal },
    status: "online",
    snapshot,
  };
}

afterEach(() => {
  localStorage.clear();
  clearResourceStore();
  clearQuotaStore();
  clearThreadQuestionCards("n1");
  store.connections.clear();
  store.useWorkbench.setState(initialWbState, true);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Wave A Clean Audit Regressions (P1-05, P1-06, P2-01..P2-05)", () => {
  it("P1-05: late WS/sync update for answered question A never clears newer active question B", () => {
    const node = makeNode({ nodeId: "n1", label: "本机", osKind: "linux", isLocal: true, cwd: "/tmp/p" });
    store.useWorkbench.setState({ nodes: { n1: node }, selected: { nodeId: "n1", threadId: "t1" } });

    const cardB = makeCard("q-B", "新问题 B？", "pending");
    markThreadQuestionToolCallHandled("n1", "t1", "q-A");
    setThreadQuestionCard("n1", "t1", cardB, true);
    expect(useQuestionCards.getState().cards["n1:t1"]?.toolCallId).toBe("q-B");

    // Late pending WS update for already-handled q-A must be ignored without clearing q-B
    applyWorkbenchEvent("n1", {
      type: "question-card-updated",
      threadId: "t1",
      card: makeCard("q-A", "旧问题 A？", "pending"),
    });
    expect(useQuestionCards.getState().cards["n1:t1"]?.toolCallId).toBe("q-B");

    // Late answered WS update for q-A must also NOT clear q-B
    applyWorkbenchEvent("n1", {
      type: "question-card-updated",
      threadId: "t1",
      card: makeCard("q-A", "旧问题 A？", "answered"),
    });
    expect(useQuestionCards.getState().cards["n1:t1"]?.toolCallId).toBe("q-B");

    // Mismatched expectedToolCallId clear must NOT clear q-B
    setThreadQuestionCard("n1", "t1", null, false, "q-A");
    expect(useQuestionCards.getState().cards["n1:t1"]?.toolCallId).toBe("q-B");

    // Matching answered event or matching expectedToolCallId clears q-B cleanly
    applyWorkbenchEvent("n1", {
      type: "question-card-updated",
      threadId: "t1",
      card: makeCard("q-B", "新问题 B？", "answered"),
    });
    expect(useQuestionCards.getState().cards["n1:t1"]).toBeNull();
  });

  it("P2-01: fresh tool_call avoids O(M*N) store.read scan while tool_call_update and continuation preserve cross-turn lookup", () => {
    const storedItems: TranscriptItem[] = [
      {
        type: "tool_call",
        threadId: "t-perf",
        itemId: "tc-prev",
        toolCallId: "tc-prev",
        title: "Read prior.ts",
        status: "in_progress",
        rawInput: { path: "prior.ts" },
        createdAt: nowIso,
      },
    ];
    const readSpy = vi.fn(() => storedItems);
    const emitted: TranscriptItem[] = [];
    const host = {
      dir: "/tmp",
      isDisposed: () => false,
      store: { read: readSpy },
      item: (it: TranscriptItem) => emitted.push(it),
      questions: new Map(),
      closedQuestions: new Map(),
      sessions: new Map(),
      approvals: new Map(),
      pending: () => [],
      item_dummy: undefined,
      db: {
        thread: () => ({ threadId: "t-perf", entryId: "codex", projectId: "p1", archived: false, title: "t", status: "running" }),
        touched: () => [],
        update: vi.fn((_id: string, patch: Record<string, unknown>) => ({
          threadId: "t-perf",
          entryId: "codex",
          projectId: "p1",
          archived: false,
          title: "t",
          status: "running",
          ...patch,
        })),
      },
      bus: { emit: vi.fn() },
      lookup: () => ({ id: "codex", label: "Codex", command: "codex", installed: true, models: [], capabilities: {} }),
      meta: {
        read: () => ({ threads: {} }),
        thread: (rec?: Record<string, unknown>) => ({ ...(rec ?? {}), effectivePermissionMode: "ask" }),
        getAccountOverride: () => undefined,
        runtime: () => ({}),
      },
      routeBinding: { get: () => undefined },
      update: vi.fn(),
    } as never;

    const session = {
      sid: "sid-1",
      cwd: "/tmp",
      closing: false,
      lastActiveAt: Date.now(),
      restorable: false,
      rpc: {} as never,
      turn: {
        runId: "run-1",
        turnId: "turn-1",
        callIds: new Set<string>(),
        prompt: "hi",
        entryId: "codex",
        start: Date.now(),
        tools: new Map(),
        thought: { type: "thought", threadId: "t-perf", itemId: "th-1", text: "", createdAt: nowIso },
        assistant: { type: "assistant", threadId: "t-perf", itemId: "as-1", text: "", createdAt: nowIso },
        assistantBlocks: [],
        hasAssistantImage: false,
        imageBudget: { remainingBytes: 1024, remainingCount: 2 },
      },
    } as never;

    // 5 fresh tool_call updates -> ZERO calls to host.store.read!
    for (let i = 1; i <= 5; i++) {
      handleIncomingRpcMessage(host, "t-perf", session, {
        method: "session/update",
        params: {
          sessionId: "sid-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: `tc-new-${i}`,
            kind: "read",
            title: `Read file-${i}.ts`,
            status: "completed",
            rawInput: { path: `file-${i}.ts` },
          },
        },
      });
    }
    expect(readSpy).not.toHaveBeenCalled();

    // Cross-turn tool_call_update for tc-prev -> reads store once and preserves prior title/rawInput
    handleIncomingRpcMessage(host, "t-perf", session, {
      method: "session/update",
      params: {
        sessionId: "sid-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-prev",
          status: "completed",
          rawOutput: { ok: true },
        },
      },
    });
    expect(readSpy).toHaveBeenCalledTimes(1);
    const updatedPrev = emitted.find((i) => i.type === "tool_call" && i.toolCallId === "tc-prev");
    expect(updatedPrev).toMatchObject({ title: "Read prior.ts", status: "completed", rawInput: { path: "prior.ts" } });

    // Async continuation turn -> also checks prior store on tool_call
    readSpy.mockClear();
    const contSession = {
      sid: "sid-2",
      cwd: "/tmp",
      closing: false,
      lastActiveAt: Date.now(),
      restorable: false,
      rpc: {} as never,
    } as never;
    (host as { sessions: Map<string, unknown> }).sessions.set("t-perf", contSession);
    handleIncomingRpcMessage(host, "t-perf", contSession, {
      method: "session/update",
      params: {
        sessionId: "sid-2",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-prev",
          status: "completed",
        },
      },
    });
    expect(readSpy).toHaveBeenCalledTimes(1);
    finalizeAsyncContinuation(host, "t-perf", { reason: "idle" });
  });

  it("P2-02: cross-machine single-file copy/open falls back on 413 to chunked transfer (>32 MiB) and enforces 512 MiB cap", async () => {
    const remoteNode = makeNode({ nodeId: "n-remote", label: "远端机", osKind: "linux", isLocal: false, cwd: "/srv/app" });
    store.useWorkbench.setState({ nodes: { "n-remote": remoteNode } });

    const totalSize = 2 * 1024 * 1024 + 512; // Simulate >32 MiB response via 413 fallback with multi-chunk transfer
    const part1 = new Uint8Array(1024 * 1024).fill(0x41);
    const part2 = new Uint8Array(1024 * 1024).fill(0x42);
    const part3 = new Uint8Array(512).fill(0x43);
    const sha = (buf: Uint8Array) => createHash("sha256").update(buf).digest("hex");
    const getFileChunk = vi.fn(async (_pid: string, _rel: string, _ver: string, offset: number) => {
      if (offset === 0) return { data: part1.buffer, sha256: sha(part1) };
      if (offset === 1024 * 1024) return { data: part2.buffer, sha256: sha(part2) };
      if (offset === 2 * 1024 * 1024) return { data: part3.buffer, sha256: sha(part3) };
      return { data: new ArrayBuffer(0), sha256: sha(new Uint8Array(0)) };
    });
    store.connections.set("n-remote", { client: { getFileChunk } as never, socket: {} as never });

    vi.spyOn(store, "loadFileRawBlob").mockRejectedValue(new RemoteHttpError(413, "File exceeds 32 MiB"));
    vi.spyOn(store, "loadFilePreview").mockResolvedValue({
      relPath: "media/sample.mp4",
      absPath: "/srv/app/media/sample.mp4",
      kind: "video",
      mimeType: "video/mp4",
      sizeBytes: totalSize,
      fileVersion: "v-123",
      truncated: false,
    });
    const stageTempFileCopy = vi.fn().mockResolvedValue({ tempPath: "/tmp/sample.mp4" });
    window.synDesktop = { platform: "darwin", stageTempFileCopy } as unknown as typeof window.synDesktop;

    const env = {
      node: remoteNode,
      nodeId: "n-remote",
      projectId: "p1",
      rootAbsPath: "/srv/app",
      isLocalDesktop: false,
      isWindows: false,
      nodeLabel: "远端机",
      onStartInlineEdit: vi.fn(),
      onRequestPermanentDelete: vi.fn(),
      onRefresh: vi.fn(),
      onAfterDelete: vi.fn(),
    };

    await executeFileContextAction("copy-item", { kind: "file", relPath: "media/sample.mp4", name: "sample.mp4", source: "tree" }, env);
    expect(getFileChunk).toHaveBeenCalledTimes(4); // 3 chunks + 1 final revalidation at totalSize
    expect(stageTempFileCopy).toHaveBeenCalledWith({
      suggestedName: "sample.mp4",
      bytes: expect.any(Uint8Array),
      sourceLabel: "远端机",
      copyToClipboard: true,
    });
    const stagedBytes = stageTempFileCopy.mock.calls[0]![0].bytes as Uint8Array;
    expect(stagedBytes.byteLength).toBe(totalSize);
    expect(stagedBytes[0]).toBe(0x41);
    expect(stagedBytes[1024 * 1024]).toBe(0x42);
    expect(stagedBytes[2 * 1024 * 1024]).toBe(0x43);

    await executeFileContextAction("open-system", { kind: "file", relPath: "media/sample.mp4", name: "sample.mp4", source: "tree" }, env);
    expect(stageTempFileCopy).toHaveBeenCalledTimes(2);
    expect(stageTempFileCopy.mock.calls[1]![0].openWithSystem).toBe(true);

    // Over 512 MiB cap fails cleanly without OOM allocation
    const toastErr = vi.spyOn(toast, "error");
    vi.spyOn(store, "loadFilePreview").mockResolvedValueOnce({
      relPath: "media/huge.iso",
      absPath: "/srv/app/media/huge.iso",
      kind: "binary",
      mimeType: "application/octet-stream",
      sizeBytes: 600 * 1024 * 1024,
      fileVersion: "v-huge",
      truncated: false,
    });
    await executeFileContextAction("copy-item", { kind: "file", relPath: "media/huge.iso", name: "huge.iso", source: "tree" }, env);
    expect(toastErr).toHaveBeenCalledWith(expect.stringContaining("512 MiB"));
  });

  it("P2-03: blank-area context menu binds active subdirectory (resetting on blank click) and directory paste uses async fs.promises.cp", async () => {
    // 1. UI: FileDrawer tracks active directory for blank-area context menu
    const macNode = makeNode({ nodeId: "n-mac", label: "Mac", osKind: "mac", isLocal: true, cwd: "/Users/dev/repo" });
    store.useWorkbench.setState({ nodes: { "n-mac": macNode }, selected: { nodeId: "n-mac", threadId: "t1" } });
    window.synDesktop = { platform: "darwin" } as unknown as typeof window.synDesktop;

    vi.spyOn(store, "loadProjectFiles").mockImplementation(async (_n, _p, dir) => {
      if (dir === "src") {
        return { dir: "src", entries: [{ name: "App.tsx", relPath: "src/App.tsx", isDir: false, sizeBytes: 100 }] };
      }
      return {
        dir: "",
        entries: [
          { name: "src", relPath: "src", isDir: true },
          { name: "README.md", relPath: "README.md", isDir: false, sizeBytes: 50 },
        ],
      };
    });
    vi.spyOn(store, "loadProjectGitStatus").mockResolvedValue({
      isGitRepo: true,
      cwd: "/Users/dev/repo",
      branch: "main",
      truncated: false,
      files: [],
    });
    const mutateSpy = vi.spyOn(store, "mutateProjectFile").mockResolvedValue({ ok: true, op: "create_file", relPath: "src/helper.ts" });

    const host = document.body.appendChild(document.createElement("div"));
    const root: Root = createRoot(host);
    onTestFinished(async () => {
      await act(async () => root.unmount());
      host.remove();
    });

    await act(async () => root.render(h(FileDrawer, { node: macNode, thread: macNode.snapshot!.threads[0] })));
    await vi.waitFor(() => expect(host.querySelector('[data-project-file="src"]')).toBeTruthy());

    // Click folder "src" -> activeDir becomes "src"
    await act(async () => {
      host.querySelector<HTMLElement>('[data-project-file="src"]')!.click();
    });
    await vi.waitFor(() => expect(host.querySelector('[data-project-file="src/App.tsx"]')).toBeTruthy());

    // Right-click blank pane -> menu shows "src" target badge and creates file inside "src"
    const listPane = host.querySelector<HTMLElement>('[data-testid="file-drawer-list-pane"]')!;
    await act(async () => {
      listPane.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 80, clientY: 200 }));
    });
    const createFileBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="file-context-menu"] [data-file-menu-item="create-file"]')!;
    expect(createFileBtn.textContent).toContain("src");
    expect(createFileBtn.title).toContain("src/");

    await act(async () => createFileBtn.click());
    const input = host.querySelector<HTMLInputElement>('[data-testid="file-inline-create-input"]')!;
    expect(input).toBeTruthy();
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(input, "helper.ts");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(mutateSpy).toHaveBeenCalledWith("n-mac", "p1", {
      op: "create_file",
      dirRelPath: "src",
      name: "helper.ts",
      threadId: undefined,
    });

    // Left-click blank pane -> resets activeDir back to root ""
    await act(async () => listPane.click());
    await act(async () => {
      listPane.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 80, clientY: 200 }));
    });
    const rootCreateDirBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="file-context-menu"] [data-file-menu-item="create-dir"]')!;
    expect(rootCreateDirBtn.textContent).toContain("根目录");
    await act(async () => rootCreateDirBtn.click());
    const dirInput = host.querySelector<HTMLInputElement>('[data-testid="file-inline-create-input"]')!;
    await act(async () => {
      setter.call(dirInput, "docs");
      dirInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      dirInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(mutateSpy).toHaveBeenLastCalledWith("n-mac", "p1", {
      op: "create_dir",
      dirRelPath: "",
      name: "docs",
      threadId: undefined,
    });

    // 2. Backend: paste directory uses async fs.promises.cp instead of blocking fs.cpSync
    const base = makeTmpDir("syn-wave-a-paste-");
    const proj = path.join(base, "proj");
    const ext = path.join(base, "ext");
    fs.mkdirSync(path.join(proj, "sub"), { recursive: true });
    fs.mkdirSync(path.join(ext, "bundle/nested"), { recursive: true });
    fs.writeFileSync(path.join(ext, "bundle/nested/file.txt"), "async-copy-ok");

    const cpSyncSpy = vi.spyOn(fs, "cpSync");
    const cpAsyncSpy = vi.spyOn(fs.promises, "cp");
    const pasted = await mutateProjectFile(proj, {
      op: "paste",
      sourceAbsPaths: [path.join(ext, "bundle")],
      targetDirRelPath: "sub",
    });
    expect(pasted.ok).toBe(true);
    expect(pasted.relPaths).toEqual(["sub/bundle"]);
    expect(cpSyncSpy).not.toHaveBeenCalled();
    expect(cpAsyncSpy).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(path.join(proj, "sub/bundle/nested/file.txt"), "utf8")).toBe("async-copy-ok");
  });

  it("P2-04: handoff retry reconciles crash window before sendMessage AND crash window after sendMessage before meta persistence", async () => {
    const f = await fixture();
    const c = f.client;
    const parent = await f.thread("mock");

    // Case A: crash AFTER child + baseHandoffMeta created, BEFORE sendMessage completes & before firstMessageAutoSent is written
    const sendSpy = vi.spyOn(AcpEngine.prototype, "sendMessage").mockImplementationOnce(() => {
      throw new Error("simulated transient drop");
    });
    const origSetThread = ConversationMeta.prototype.setThread;
    let setCalls = 0;
    const setThreadSpy = vi.spyOn(ConversationMeta.prototype, "setThread").mockImplementation(function (this: ConversationMeta, id, mode, meta) {
      setCalls++;
      // 1st call persists baseHandoffMeta inside db.transaction; 2nd call tries to persist firstMessageAutoSent -> simulate process crash!
      if (setCalls === 2) {
        throw httpError(503, "simulated kernel crash before status write");
      }
      return origSetThread.call(this, id, mode, meta);
    });

    await expect(
      c.handoffThread(
        parent.threadId,
        { agentId: "lenny", note: "需要崩溃恢复的首条消息", autoSendFirstMessage: true },
        undefined,
        "idem-crash-before-send",
      ),
    ).rejects.toThrow();
    setThreadSpy.mockRestore();

    // Retry with same idempotencyKey -> reconciles by idempotently sending the first message once & persisting firstMessageAutoSent: true
    const recoveredA = await c.handoffThread(
      parent.threadId,
      { agentId: "lenny", note: "需要崩溃恢复的首条消息", autoSendFirstMessage: true },
      undefined,
      "idem-crash-before-send",
    );
    expect(recoveredA.handoffMeta?.firstMessageAutoSent).toBe(true);
    const detailA = await f.done(recoveredA.threadId);
    expect(detailA.items.filter((i) => i.type === "user")).toHaveLength(1);
    expect(detailA.items.find((i) => i.type === "user")?.text).toBe("需要崩溃恢复的首条消息");

    // Case B: crash AFTER sendMessage wrote deterministic user item, BEFORE firstMessageAutoSent: true was written
    setCalls = 0;
    const setThreadSpyB = vi.spyOn(ConversationMeta.prototype, "setThread").mockImplementation(function (this: ConversationMeta, id, mode, meta) {
      setCalls++;
      if (setCalls >= 2) {
        throw httpError(503, "simulated kernel crash after sendMessage");
      }
      return origSetThread.call(this, id, mode, meta);
    });
    await expect(
      c.handoffThread(
        parent.threadId,
        { agentId: "lenny", note: "已落盘但未写状态的首条消息", autoSendFirstMessage: true },
        undefined,
        "idem-crash-after-send",
      ),
    ).rejects.toThrow();
    setThreadSpyB.mockRestore();

    const sendCallsBeforeB = sendSpy.mock.calls.length;
    const recoveredB = await c.handoffThread(
      parent.threadId,
      { agentId: "lenny", note: "已落盘但未写状态的首条消息", autoSendFirstMessage: true },
      undefined,
      "idem-crash-after-send",
    );
    expect(recoveredB.handoffMeta?.firstMessageAutoSent).toBe(true);
    // Must NOT resend a duplicate user message!
    expect(sendSpy.mock.calls.length).toBe(sendCallsBeforeB);
    await f.done(recoveredB.threadId);
    expect((await c.getThreadDetail(recoveredB.threadId)).items.filter((i) => i.type === "user")).toHaveLength(1);
  });

  it("P1-06: manual account switch supersedes pure waiting_reset timer after validating target, while blocking truly active turns with 409", async () => {
    const tmp = makeTmpDir("syn-wave-a-1d-");
    const acpScript = path.join(tmp, "mock-acp.mjs");
    fs.writeFileSync(
      acpScript,
      String.raw`
import fs from "node:fs";
import { createInterface } from "node:readline";
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
const reply = (id, result = {}) => send({ id, result });
const update = (sessionId, u) => send({ method: "session/update", params: { sessionId, update: u } });
let holdId = null;
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params: p = {} } = JSON.parse(line);
  if (method === "initialize") return reply(id, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
  if (method === "session/new") return reply(id, { sessionId: "sid-" + Math.random().toString(36).slice(2, 7) });
  if (method === "session/cancel") {
    if (holdId !== null) { reply(holdId, { stopReason: "cancelled" }); holdId = null; }
    return;
  }
  if (method === "session/prompt") {
    const txt = String(p.prompt?.[0]?.text ?? "");
    if (txt.includes("QUOTA_WAIT")) {
      return send({ id, error: { code: -32000, message: "You've hit your 5-hour usage limit." } });
    }
    if (txt.includes("HOLD_TURN")) {
      holdId = id;
      return;
    }
    update(p.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OK" } });
    return reply(id, { stopReason: "end_turn" });
  }
  if (id !== undefined) reply(id, {});
});
`,
      { mode: 0o755 },
    );

    const dataDir = path.join(tmp, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    updateSelector(dataDir, (s) => {
      s.order = { codex: ["plus-a@example.test"] };
      s.excluded = { codex: ["plus-b@example.test"] };
    });

    const futureReset = new Date(Date.now() + 3_600_000).toISOString();
    const machine = { machineId: "m-wa", hostname: "host-wa", displayName: "WaveA", osKind: "linux" as const };
    const codexAccounts: QuotaAccount[] = [
      QuotaAccount.parse({ id: "plus-a@example.test", label: "A", available: false, state: "exhausted", nextResetAt: futureReset, windows: [] }),
      QuotaAccount.parse({ id: "plus-b@example.test", label: "B", available: true, state: "ready", windows: [] }),
      QuotaAccount.parse({ id: "plus-expired@example.test", label: "Expired", available: false, state: "needsLogin", needsReauth: true, authState: "expired", windows: [] }),
    ];
    const gw = new GatewayService({
      machine,
      dataDir,
      magpieConfigDir: dataDir,
      lennyDir: dataDir,
      claudeStatusProvider: () => ({ loggedIn: false }),
      backend: {
        kind: "own",
        probeStatus: async () => ({ running: true, port: 0 }),
        ensureRunning: async () => ({ running: true, port: 0 }),
        dispose: async () => {},
        getEnabledLennyModels: async () => null,
        getQuotas: async () => ({
          at: new Date().toISOString(),
          machine,
          sources: [{ id: "codex", name: "Codex", kind: "agent", health: "ok", remainingPct: 50, accounts: codexAccounts, pools: [] }],
        }),
        getRouting: async () => ({
          at: new Date().toISOString(),
          machine,
          canChange: true,
          canArrangeAccounts: true,
          claudeNote: "",
          agy: { strategy: "order", accounts: [] },
          codex: { strategy: "order", accounts: [] },
          lenny: { routing: "order", affinity: "session", groups: 0, multi: 0, mixed: false, sources: [] },
          models: [],
          mcpConnections: [],
        }),
        setRoutingStrategy: async () => { throw new Error("unused"); },
        setAccountOrder: async () => { throw new Error("unused"); },
        updateModels: async () => { throw new Error("unused"); },
        listMcpConnections: async () => [],
      } as GatewayBackend,
    });

    const entries: Entry[] = [
      {
        id: "codex",
        label: "Codex",
        command: process.execPath,
        args: [acpScript],
        installed: true,
        capabilities: { nativeCompact: false, mcp: false, loadSession: true, cancel: true },
        models: [],
      },
    ];
    const f = await fixture({ dataDir, gatewayService: gw, entries });
    await f.client.updateSettings({ lennyAutoResume: { enabled: true, maxSwitchesPerTurn: 2, allowWaitForReset: true } });

    const proj = await f.project();
    const thread = await f.client.createThread({ projectId: proj.projectId, entryId: "codex" });
    await f.message(thread.threadId, "QUOTA_WAIT");

    // Wait for waiting_reset plan to arm
    await expect
      .poll(async () => (await f.client.getThreadDetail(thread.threadId)).thread.autoResume?.state, { timeout: 6_000 })
      .toBe("waiting_reset");

    // Invalid target rejects 409 WITHOUT cancelling the waiting_reset timer
    await expect(
      f.client.switchThreadAccount(thread.threadId, { account: "plus-expired@example.test" }),
    ).rejects.toMatchObject({ status: 409 });
    expect((await f.client.getThreadDetail(thread.threadId)).thread.autoResume?.state).toBe("waiting_reset");

    // Valid manual switch supersedes waiting_reset timer and succeeds!
    const switched = await f.client.switchThreadAccount(thread.threadId, { account: "plus-b@example.test" });
    expect(switched.account).toBe("plus-b@example.test");
    expect(switched.mode).toBe("clean_session_bootstrap");
    expect((await f.client.getThreadDetail(thread.threadId)).thread.autoResume).toBeUndefined();
    expect(JSON.parse(fs.readFileSync(threadSelectorPath(dataDir, thread.threadId), "utf8")).locked.codex).toBe("plus-b@example.test");

    // When a real turn is actively running, manual switch STILL rejects with 409
    await f.message(thread.threadId, "HOLD_TURN");
    await expect
      .poll(async () => (await f.client.getThreadDetail(thread.threadId)).thread.status, { timeout: 5_000 })
      .toBe("running");
    await expect(
      f.client.switchThreadAccount(thread.threadId, { account: "plus-a@example.test" }),
    ).rejects.toMatchObject({ status: 409, message: expect.stringContaining("对话正在运行中") });
    await f.client.cancelThread(thread.threadId);
  });

  it("P2-05: aligns lennyAutoResume.enabled with Usage workbench switches (visible status + one-click/auto re-enable + clear stop reason)", async () => {
    // 1. Backend stops with clear global-disabled message when lennyAutoResume.enabled === false
    const dir = makeTmpDir("syn-wave-a-p205-");
    const stopped: Array<{ id: string; msg: string; outcome: string }> = [];
    const ar = new LennyAutoResume(dir, {
      settings: () => ({ enabled: false, maxSwitchesPerTurn: 2, allowWaitForReset: true }),
      accounts: async () => [],
      select: async () => {},
      resume: () => {},
      notify: () => {},
      stopped: (id, msg, outcome) => stopped.push({ id, msg, outcome }),
      valid: () => true,
    });
    onTestFinished(() => ar.dispose());
    await ar.exhausted({ entryId: "codex", threadId: "t-global-off", provider: "codex", account: "a@test", retryCount: 0 });
    expect(stopped).toContainEqual({
      id: "t-global-off",
      msg: "全局自动续跑已关闭，已停止自动换号；请在设置或用量工作台开启",
      outcome: "error",
    });

    // 2. Frontend Usage workbench detects lennyAutoResume.enabled === false, displays clear prompt, and syncs on vendor toggle
    let currentSettings = {
      defaultAgent: "codex",
      defaultModel: "gpt-5",
      defaultPermissionMode: "ask" as const,
      lennyAutoResume: { enabled: false, maxSwitchesPerTurn: 3, allowWaitForReset: true },
    };
    const node = makeNode({
      nodeId: "n1",
      label: "本机",
      osKind: "linux",
      isLocal: true,
      cwd: "/tmp/p",
      lennyAutoResume: currentSettings.lennyAutoResume,
    });
    store.useWorkbench.setState({ nodes: { n1: node }, selected: { nodeId: "n1", threadId: "t1" } });

    const routing: GatewayRoutingResponse = {
      at: nowIso,
      machine: node.snapshot!.machine,
      canChange: true,
      canArrangeAccounts: true,
      claudeNote: "",
      revision: "rev-1",
      agy: { strategy: "order", accounts: [] },
      codex: {
        strategy: "order",
        accounts: [{ user: "codex-a@example.test", name: "Codex A", first: true, pos: 0, state: "ready", left: 80, bound: 0, today: 0, week: 0 }],
      },
      lenny: { routing: "order", affinity: "session", groups: 0, multi: 0, mixed: false, sources: [] },
      models: [],
      mcpConnections: [],
      vendorAutoSwitch: { codex: false },
    };
    const quotaSources: QuotaSource[] = [
      {
        id: "codex",
        name: "Codex",
        kind: "agent",
        health: "ok",
        remainingPct: 80,
        pools: [],
        accounts: [{ id: "codex-a@example.test", label: "codex-a@example.test", available: true, state: "ready", windows: [] }],
      },
    ];
    const updateSettingsSpy = vi.fn(async (patch: { lennyAutoResume?: { enabled?: boolean } }) => {
      currentSettings = {
        ...currentSettings,
        lennyAutoResume: { ...currentSettings.lennyAutoResume, ...(patch.lennyAutoResume ?? {}) },
      };
      return currentSettings;
    });
    vi.spyOn(store, "loadGatewayRouting").mockResolvedValue(routing);
    vi.spyOn(store, "loadUsageSummary").mockResolvedValue({
      machine: node.snapshot!.machine,
      range: "24h",
      generatedAt: nowIso,
      pricingNote: "",
      overview: {
        totals: { totalTokens: 0, cachedInputTokens: 0, uncachedInputTokens: 0, cacheCreationTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheSavingsUsd: 0, estimatedUsd: 0, conversations: 0 },
        providers: [],
        series: [],
        byModel: [],
        byDate: [],
      },
      projects: [],
      scanMeta: { partial: false, pendingFiles: 0, filesScanned: 0, cachedFiles: 0, agySkippedConflicts: 0, elapsedMs: 1 },
      ledger: { totalTurns: 0, measuredTurns: 0, unknownTurns: 0, estimatedUsd: 0, byProvider: {}, byAccount: {}, byModel: {}, recentTurns: [] },
    });
    vi.spyOn(store, "getRenewals").mockResolvedValue({ items: [] } as never);
    vi.spyOn(store, "governanceClient").mockReturnValue({
      gatewayAccounts: vi.fn(async () => ({
        accounts: [{ agent: "codex", email: "codex-a@example.test", alias: "Codex A", preferred: true, poolRemoved: false, renewalOwner: "syn-gateway", canManage: true }],
        error: null,
      })),
      gatewayStatus: vi.fn(async () => ({
        machine: node.snapshot!.machine,
        backendMode: "own",
        magpie: { installed: true, running: true, gatewayPort: 0, webPort: 0, ownership: "managed" },
        claude: { installed: false, loggedIn: false, mode: "structured" },
        updatedAt: nowIso,
      })),
      updateSettings: updateSettingsSpy,
    } as never);
    const strategyCalls: SetRoutingStrategyRequest[] = [];
    vi.spyOn(store, "setRoutingStrategy").mockImplementation(async (_nid, req) => {
      strategyCalls.push(req);
      return { ...routing, revision: "rev-2", vendorAutoSwitch: { ...(routing.vendorAutoSwitch ?? {}), ...(req.vendorAutoSwitch ?? {}) } };
    });

    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    onTestFinished(async () => {
      await act(async () => root.unmount());
      container.remove();
    });

    await act(async () => {
      root.render(
        h(AccountManagerPanel, {
          nodeId: "n1",
          sources: [{ id: "codex", name: "Codex" }],
          quotaSources,
        }),
      );
    });
    await vi.waitFor(() => expect(container.querySelector('[data-testid="global-auto-resume-off-codex"]')).toBeTruthy());
    expect(container.querySelector('[data-testid="global-auto-resume-off-codex"]')?.textContent).toContain("全局自动续跑已关（点击开启）");

    // Enabling vendor switch automatically syncs global lennyAutoResume.enabled = true
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="vendor-auto-switch-codex"]')!.click();
    });
    await vi.waitFor(() => expect(strategyCalls).toHaveLength(1));
    await vi.waitFor(() => expect(updateSettingsSpy).toHaveBeenCalledWith({ lennyAutoResume: { enabled: true } }));
    await vi.waitFor(() => {
      expect(store.useWorkbench.getState().nodes.n1?.snapshot?.settings?.lennyAutoResume?.enabled).toBe(true);
      expect(container.querySelector('[data-testid="global-auto-resume-off-codex"]')).toBeNull();
    });
  });
});
