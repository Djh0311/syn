import { probeFixture } from "./helpers/nodeProbe";
import { createElement as h } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import { expect, test, vi } from "vitest";
import * as P from "../src/shared/protocol";
import { KbSyncAlertBanner, MemoryPanel, DocumentReader, readableDiff } from "../src/renderer/features/memory/MemoryView";
import { composeDocMessage, ContextBadge } from "../src/renderer/features/chat/ChatView";
import { applyWorkbenchEvent, useWorkbench } from "../src/renderer/store/workbenchStore";

const at = "2026-11-22T00:00:00Z";
const ctx = P.StartupContextPayload.parse({
  docPath: "我是谁.md",
  label: "我是谁（精简版）",
  charCount: 3,
  content: "精简版",
  fullContent: "仅完整文件可见",
  verificationHint: "查证提示",
  promptBlock: "精简版\n查证提示",
  includesProjectCards: false,
  updatedAt: at,
});
function item(number: number, state: P.LedgerItem["overviewStatus"]) {
  return P.LedgerItem.parse({
    itemId: "item-" + number,
    number,
    title: "事项" + number,
    detail: "核对来源",
    projectName: "项目",
    category: "decision",
    decisionStatus: "user_confirmed",
    deliveryStatus: "not_started",
    overviewStatus: state,
    originAuthor: "ai",
    authorEvidence: { verified: false, note: "来自对话" },
    sources: [],
    deliveryEvidence: { dispatchedNodeId: "remote", dispatchedThreadId: "other", artifacts: [], rejectionNotes: [] },
    createdAt: at,
    updatedAt: at,
  });
}
test("memory shows compact profile and reversible history without proposal approval flow, reader renders Markdown separately", () => {
  const state: P.MemoryState = {
    startupContext: ctx,
    dailyState: null,
    proposals: [
      {
        proposalId: "p",
        by: "提案人",
        reason: "修订",
        baseContent: "相同\n旧行",
        proposedContent: "相同\n新行",
        status: "pending",
        createdAt: at,
      },
    ],
    history: [
      { changeId: "h", by: "自动沉淀", summary: "更新", createdAt: at, paths: ["日报.md"] },
      { changeId: "r", by: "本人", summary: "上次", createdAt: at, revertedAt: at, paths: ["昨日.md"] },
    ],
  };
  const memory = render(h(MemoryPanel, { nodeId: "home", state, reload: vi.fn() }));
  // [旧预期: 面板露出 AI 系统提示词 verificationHint("查证提示") → 新预期: 对用户隐藏 verificationHint → 依据: v0.3.19 L3-02]
  for (const text of ["查看差异", "一键退回", "已退回"])
    expect(memory).toContain(text);
  expect(memory).not.toContain("查证提示");
  expect(memory).not.toContain("需你点头才允许改写");
  expect(memory).not.toContain("确认应用");
  expect(memory).toMatch(/<button[^>]*disabled[^>]*>已退回/);
  expect(memory).not.toContain("仅完整文件可见");
  expect(memory).not.toContain("就这篇问 AI");
  const doc = {
    relPath: "精华层/文档.md",
    title: "文档",
    shelf: "精华层",
    sizeBytes: 20,
    updatedAt: at,
    content: "## 正文\n\n**重点**",
  };
  const reader = render(h(DocumentReader, { doc, ask: vi.fn() }));
  for (const text of ["就这篇问 AI", doc.relPath, "<h2>正文</h2>", "<strong>重点</strong>"])
    expect(reader).toContain(text);
  expect(reader).not.toContain("一键退回");
});

test("startup badge reflects thread setting and knowledge references prefix only the outgoing prompt", () => {
  // 需求变更（开场白下拉双开关）：旧预期按钮内嵌「将带入：我是谁（精简版 · 3字）」/「未带入记忆」→
  // 新预期统一为「开场白」触发器（data-testid="opening-docs-trigger"），并在 title 摘要中准确体现「我是谁：将带入」/「我是谁：已关闭」。
  const badge = (enabled: boolean) => render(h(ContextBadge, { ctx, enabled, busy: false, toggle: vi.fn() }));
  expect(badge(true)).toContain("开场白");
  expect(badge(true)).toContain("我是谁：将带入");
  expect(badge(false)).toContain("我是谁：已关闭");
  expect(composeDocMessage(" 问题 ", "精华/a.md")).toBe("【引用知识库：精华/a.md】\n（可用 kb_read 工具或 syn kb read \"精华/a.md\" 读取全文）\n问题");
  expect(composeDocMessage(" ", "a.md")).toBe("【引用知识库：a.md】\n（可用 kb_read 工具或 syn kb read \"a.md\" 读取全文）\n请基于这篇文档给我梳理结论和下一步建议");
  expect(composeDocMessage(" 无引用 ")).toBe("无引用");
});

test("WS projection invalidates exactly the corresponding store version", () => {
  const previous = useWorkbench.getState();
  const snapshot = P.KernelSnapshot.parse({
    epoch: "epoch",
    seq: 1,
    machine: { machineId: "m", displayName: "设备", hostname: "m", osKind: "linux" },
    entries: [],
    projects: [],
    threads: [],
    pendingApprovals: [],
    touchedFilesByThread: {},
  });
  const config = { nodeId: "home", label: "设备", baseUrl: "http://localhost", token: "", isLocal: true };
  useWorkbench.setState({
    nodes: { home: { config, status: "online", snapshot } },
    memoryVersion: 4,
    overviewVersion: 7,
  });
  try {
    for (const type of ["memory-updated", "overview-updated", "overview-updated"] as const)
      applyWorkbenchEvent("home", { type, reason: "changed", updatedAt: at });
    expect(useWorkbench.getState()).toMatchObject({ memoryVersion: 5, overviewVersion: 9 });
    expect(useWorkbench.getState().nodes.home.snapshot).toBe(snapshot);
  } finally {
    useWorkbench.setState(previous, true);
  }
});

test("KbSyncAlertBanner surfaces kb-sync-alert banner when kbSyncStatus is unhealthy", () => {
  const syncAlert: P.KbSyncStatus = {
    healthy: false,
    state: "ff_blocked_by_local_changes",
    writeMode: "sync-publish",
    isGitRepo: true,
    dirtyCount: 3,
    aheadCount: 0,
    behindCount: 5,
    syncScriptState: "ff_blocked_by_local_changes",
    lastPublish: null,
    summary: "知识库快进同步被本地未提交改动挡住",
    actionHint: "请先提交或清理脏文件",
    checkedAt: at,
  };
  const html = render(h(KbSyncAlertBanner, { status: syncAlert }));
  expect(html).toContain('data-testid="kb-sync-alert"');
  expect(html).toContain("快进同步被本地改动阻挡");
  expect(html).toContain("未提交/未跟踪 3 项");
  expect(html).toContain("落后中心仓 5 次");
});

test("chat, queue and explicitly targeted dispatch serialize the human author on the wire", async () => {
  const { RemoteKernelClient, RemoteSocketCoordinator } = await import("../src/shared/remoteClient");
  const wb = await import("../src/renderer/store/workbenchStore");
  const previous = wb.useWorkbench.getState();
  const machine = { machineId: "m", displayName: "设备", hostname: "test", osKind: "linux" };
  const snapshot = {
    machine,
    epoch: "epoch",
    seq: 0,
    entries: [],
    projects: [],
    threads: [],
    pendingApprovals: [],
    touchedFilesByThread: {},
  };
  const calls: { url: string; body: P.SendMessageRequest }[] = [];
  vi.spyOn(RemoteSocketCoordinator.prototype, "start").mockImplementation(() => {});
  vi.stubGlobal("window", {
    synDesktop: {
      saveNodes: async () => {},
      deleteNode: vi.fn(),
      httpRequest: async (req: { url: string; body?: string }) => {
        const { pathname } = new URL(req.url);
        let response: unknown;
        if (pathname === "/api/health")
          response = { ok: true, machine, epoch: "epoch", seq: 0, uptimeMs: 1, protocolVersion: 1 };
        else if (pathname === "/api/snapshot") response = snapshot;
        else {
          calls.push({ url: req.url, body: P.SendMessageRequest.parse(JSON.parse(req.body!)) });
          const threadId = pathname.split("/")[3];
          const thread = {
            threadId,
            entryId: "e",
            projectId: "p",
            title: "工作",
            status: "idle",
            archived: false,
            createdAt: at,
            updatedAt: at,
            lastActivityAt: at,
          };
          response = { thread, runId: "run", deduplicated: false, queued: true };
        }
        return { status: 200, headers: {}, bodyText: JSON.stringify(response) };
      },
    },
  });
  vi.spyOn(RemoteKernelClient.prototype,"probeConnectionWithSnapshot").mockImplementation(probeFixture);
  try {
    for (const nodeId of ["desk", "away"])
      await wb.addNode({ nodeId, label: nodeId, baseUrl: "http://" + nodeId + ".test", token: "", isLocal: false });
    wb.useWorkbench.setState({ selected: { nodeId: "desk", threadId: "chat" } });
    await wb.sendMessage("chat", "开始");
    await wb.queueMessage("chat", "补充");
    await wb.sendMessageToNode("away", "execution", "任务草稿");
    expect(calls.map(({ url, body }) => [url, body.text, body.creationSource])).toEqual([
      ["http://desk.test/api/threads/chat/messages", "开始", "user"],
      ["http://desk.test/api/threads/chat/queue", "补充", "user"],
      ["http://away.test/api/threads/execution/messages", "任务草稿", "user"],
    ]);
  } finally {
    await wb.removeNode("desk");
    await wb.removeNode("away");
    wb.useWorkbench.setState(previous, true);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  }
});

test("ledger diffs hide both JSON versions and keep two lines of context per hunk",()=>{
  const ctx=(text:string)=>({type:"ctx" as const,text});
  const lines=[...Array.from({length:6},(_,i)=>ctx(String(i))),{type:"add" as const,text:"A"},
    ...Array.from({length:7},(_,i)=>ctx("gap"+i)),{type:"del" as const,text:"B"},
    ctx("end"),ctx("<!-- SYN_LEDGER_DATA_START -->"),{type:"del" as const,text:"old JSON"},
    {type:"add" as const,text:"new JSON"},ctx("<!-- SYN_LEDGER_DATA_END -->")];
  expect(readableDiff(lines).map(l=>l.text)).toEqual(["⋯ 省略 4 行未改动","4","5","A","gap0","gap1","⋯ 省略 3 行未改动","gap5","gap6","B","end"]);
});

test("ledger items serialize decisionBasis and deliveryEvidence cleanly", () => {
  const task = item(3, "unhandled");
  task.decisionBasis = { summary: "定在周六", updatedAt: at, history: [] };
  task.deliveryEvidence.artifacts = ["docs/日期.md"];
  expect(task.decisionBasis.summary).toBe("定在周六");
  expect(task.deliveryEvidence.artifacts).toEqual(["docs/日期.md"]);
});
