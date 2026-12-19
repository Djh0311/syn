// @vitest-environment happy-dom
import { GavelModal } from "../src/renderer/widgets/GavelModal";
import { MemoryPanel } from "../src/renderer/features/memory/MemoryView";
import { TodoInboxView } from "../src/renderer/features/todo/UnifiedInboxPane";
import { KernelSnapshot, MemoryState } from "../src/shared/protocol";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { MorningBriefingView } from "../src/renderer/features/memory/morning/MorningBriefingView";
import * as wb from "../src/renderer/store/workbenchStore";
import type { MorningReport } from "../src/shared/protocol";

const report: MorningReport = {
  date: "2026-11-25",
  relPath: null,
  summaryLines: ["项目进度摘要"],
  changes: [
    {
      entryId: "e",
      relPath: "教训.md",
      category: "lesson",
      categoryLabel: "教训",
      section: "经验",
      kind: "modified",
      summary: "新办法",
      beforeLines: ["旧"],
      afterLines: ["新"],
      contextBefore: [],
      contextAfter: [],
      sourceType: "git",
      sourceRef: "commit",
      timestamp: "2026-11-25T00:00:00Z",
      currentFileHash: "file",
      requiresGavel: false,
      reverted: false,
      canUndo: true,
    },
  ],
  pendingDecisions: [
    {
      source: "overview_md",
      decisionId: "o",
      projectName: "乙",
      text: "颜色",
      relPath: "总览.md",
      projectCardPath: "项目卡-乙.md",
      currentFileHash: "overview",
    },
    {
      source: "overview_md",
      decisionId: "o2",
      projectName: "丙",
      text: "预算",
      relPath: "总览.md",
      projectCardPath: null,
      currentFileHash: "overview",
    },
    {
      source: "ledger",
      decisionId: "legacy-ledger",
      itemId: "legacy-item",
      number: 7,
      projectName: "旧项目",
      title: "旧台账不应渲染",
      detail: "旧 detail",
      suggestedAction: "旧 action",
    },
  ],
};
function Card({ data = report }: { data?: MorningReport }) {
  return <MorningBriefingView nodeId="node" report={data} reload={reload} openMemory={vi.fn()} />;
}
let root: ReturnType<typeof createRoot>;
const reload = vi.fn();
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(<Card />));
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  reload.mockClear();
});
async function click(selector: string, index = 0) {
  const el = document.querySelectorAll<HTMLButtonElement>(selector)[index];
  expect(el).toBeTruthy();
  await act(async () => el.click());
}
it("默认折叠差异细节，使用当前哈希撤销，冲突自动刷新", async () => {
  expect(document.body.textContent).toContain("长期记忆变动 1 处");
  expect(document.body.textContent).toContain("待拍板 2 项");
  const details = [...document.querySelectorAll("details")];
  expect(details.every((d) => !d.open)).toBe(true);
  await click("[data-testid=morning-briefing-toggle-details]");
  expect(document.body.textContent).toContain("项目进度摘要");
  const undo = vi.spyOn(wb, "undoMorningChange").mockRejectedValue({ status: 409 });
  await click("[data-testid=morning-briefing-change-undo]");
  expect(undo).toHaveBeenCalledWith("node", { entryId: "e", date: report.date, expectedFileHash: "file" });
  expect(document.querySelector("[role=alert]")?.textContent).toContain("重新读取");
  expect(reload).toHaveBeenCalledTimes(1);
});

it("提交总览拍板（含超限回落说明）并从回执撤销，不再出现想法台账分支", async () => {
  const decide = vi.spyOn(wb, "decideMorningItem").mockResolvedValue({
    auditId: "audit",
    writtenTo: "总览.md",
    fallbackReason: "项目卡超 3500 字回落",
  } as Awaited<ReturnType<typeof wb.decideMorningItem>>);
  const undo = vi.spyOn(wb, "undoAudit").mockResolvedValue({} as Awaited<ReturnType<typeof wb.undoAudit>>);
  expect(document.body.textContent).not.toContain("想法台账.md");
  expect(document.body.textContent).toContain("旧版节点台账条目已不再作为依据");
  expect(document.body.textContent).not.toContain("旧台账不应渲染");
  const inlineOpen = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "直接拍板")!;
  expect(inlineOpen).toBeTruthy();
  await act(async () => inlineOpen.click());
  const input = document.querySelector<HTMLInputElement>('input[aria-label="你的决定"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "决定");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click("button[type=submit]");
  expect(decide).toHaveBeenCalledWith("node", {
    source: "overview_md",
    decisionId: "o",
    decision: "决定",
    expectedFileHash: "overview",
  });
  expect(document.querySelector("[data-testid=morning-briefing-receipt]")?.textContent).toContain(
    "已记下你的决定，写入 总览.md（项目卡超 3500 字回落）",
  );
  await click("[data-testid=morning-briefing-receipt] button");
  expect(undo).toHaveBeenCalledWith("node", "audit");
  expect(reload).toHaveBeenCalledTimes(2);
});

it("拍板前显示项目卡或总览.md 两种知识库写入位置", () => {
  const cards = [...document.querySelectorAll("[data-testid=morning-overview-decision-card]")];
  expect(cards.map((c) => c.textContent)).toEqual([
    expect.stringContaining("写入 项目卡-乙.md"),
    expect.stringContaining("写入 总览.md 该项目下"),
  ]);
  expect(document.querySelector("[data-source=ledger]")).toBeNull();
});

it("零文件变更时只读展示昨晚长期记忆没有变动，不再渲染过期画像审批链接", async () => {
  expect(document.querySelector("[data-testid=morning-pending-proposals]")).toBeNull();
  const data = {
    ...report,
    changes: [],
    pendingProposals: [{ proposalId: "p", reason: "画像建议", createdAt: "2026-11-25T00:00:00Z" }],
  };
  await act(async () => root.render(<Card data={data} />));
  expect(document.body.textContent).toContain("昨晚长期记忆没有变动");
  expect(document.querySelector("[data-testid=morning-pending-proposals]")).toBeNull();
});

it("TodoInboxView renders MorningReport pendingDecisions cleanly without duplicate cards", async () => {
  const snap = KernelSnapshot.parse({
    epoch: "fixture",
    seq: 1,
    machine: { machineId: "node", displayName: "本机", hostname: "fixture", osKind: "linux" },
    entries: [],
    projects: [],
    threads: [],
    pendingApprovals: [],
    touchedFilesByThread: {},
  });
  wb.useWorkbench.setState({
    nodes: { node: { config: { nodeId: "node", label: "本机", baseUrl: "http://fixture.invalid", token: "", isLocal: true }, status: "online", snapshot: snap } },
  });
  await act(async () =>
    root.render(
      <TodoInboxView
        nodeId="node"
        openThread={vi.fn()}
        openMemory={vi.fn()}
        openOps={vi.fn()}
        openRenewals={vi.fn()}
        openView={vi.fn()}
        openUsage={vi.fn()}
        inbox={{
          revision: "rev-morning",
          generatedAt: new Date().toISOString(),
          nodeId: "node",
          sourceErrors: [],
          counts: { total: report.pendingDecisions.length, blocked: 0, decisions: report.pendingDecisions.length, reminders: 0, critical: 0, warn: report.pendingDecisions.length, info: 0 },
          items: report.pendingDecisions.map((morningItem) => ({
            id: `morning-decision:${morningItem.decisionId}`,
            group: "decisions",
            sourceKind: "morning_decision",
            sourceLabel: "晨报",
            severity: "warn",
            title: morningItem.text ?? "晨报待定",
            summary: morningItem.projectName,
            nodeId: "node",
            payload: { kind: "morning_decision", morningItem, morningReport: report },
          })),
        }}
      />,
    ),
  );
  expect(document.body.textContent).toContain("颜色");
  expect(document.body.textContent).toContain("预算");
});

vi.mock("../src/shared/remoteClient", async (load) => ({
  ...(await load<typeof import("../src/shared/remoteClient")>()),
  RemoteSocketCoordinator: class {
    start() {}
  },
}));

it.each(["晨报单条撤销", "记忆历史退回"])("%s 画像等待人工落槌，同一请求只带票重试一次", async (operation) => {
  const history = operation === "记忆历史退回";
  const at = new Date().toISOString();
  const record = { changeId: "change", by: "user", paths: ["我是谁.md"], summary: "画像", createdAt: at };
  const config = { nodeId: "node", label: "隔离", baseUrl: "http://fixture.invalid", token: "", isLocal: false };
  const snapshot = KernelSnapshot.parse({
    epoch: "fixture",
    seq: 1,
    machine: { machineId: "node", displayName: "隔离", hostname: "fixture", osKind: "linux" },
    entries: [],
    projects: [],
    threads: [],
    pendingApprovals: [],
    touchedFilesByThread: {},
  });
  const ticket = {
    id: "ticket",
    capabilityId: history ? "revert_change" : "undo_morning_change",
    category: "identity_or_rules",
    caller: "desktop",
    summary: "确认画像修改",
    argsDigest: "hash",
    argsPreview: "{}",
    createdAt: Date.now(),
    expiresAt: Date.now() + 60000,
    status: "pending",
  };
  const auditId = crypto.randomUUID();
  const requests: { ticket: string | null; body: unknown }[] = [];
  window.synDesktop = { getBootstrap: async () => ({ nodes: [config] }) } as unknown as typeof window.synDesktop;
  try {
    await wb.bootstrap();
  } finally {
    delete window.synDesktop;
  }
  wb.useWorkbench.setState({ nodes: { node: { config, status: "online", snapshot } }, gavelOutcomes: {}, focusedGavel: undefined });
  vi.stubGlobal("fetch", async (url: URL, init: RequestInit) => {
    if (String(url).endsWith("/confirm")) return Response.json({ ...ticket, status: "confirmed" });
    if (!String(url).endsWith(history ? "/memory/history/change/revert" : "/morning-report/undo"))
      throw Error("unexpected route");
    const bound = new Headers(init.headers).get("X-Gavel-Ticket");
    requests.push({ ticket: bound, body: init.body ? JSON.parse(String(init.body)) : undefined });
    return bound
      ? Response.json(
          history
            ? record
            : {
                entryId: "e",
                changeId: "change",
                auditId,
                receipt: { auditId, summary: "已撤销", undoable: true, createdAt: new Date().toISOString() },
              },
        )
      : Response.json({ code: "GAVEL_REQUIRED", ticket }, { status: 428 });
  });
  const identity: MorningReport = {
    ...report,
    changes: [{ ...report.changes[0], category: "whoami", relPath: "我是谁.md", requiresGavel: true }],
  };
  if (history) {
    const state = MemoryState.parse({
      history: [record],
      proposals: [],
      dailyState: null,
      startupContext: {
        docPath: "我是谁.md",
        label: "我是谁（精简版）",
        content: "旧",
        fullContent: "旧",
        charCount: 1,
        promptBlock: "旧",
        verificationHint: "核对",
        includesProjectCards: false,
        updatedAt: at,
      },
    });
    await act(async () =>
      root.render(
        <>
          <MemoryPanel nodeId="node" state={state} reload={reload} />
          <GavelModal />
        </>,
      ),
    );
    const revert = [...document.querySelectorAll("button")].find((b) => b.textContent === "一键退回")!;
    await act(async () => revert.click());
  } else {
    await act(async () =>
      root.render(
        <>
          <Card data={identity} />
          <GavelModal />
        </>,
      ),
    );
    await click("[data-testid=morning-briefing-toggle-details]");
    await click("[data-testid=morning-briefing-change-undo]");
  }
  expect(requests).toHaveLength(1);
  const confirm = [...document.querySelectorAll("button")].find((b) => b.textContent === "确认执行");
  expect(confirm).toBeTruthy();
  await act(async () => confirm!.click());
  const body = history ? undefined : { entryId: "e", date: report.date, expectedFileHash: "file" };
  expect(requests).toEqual([
    { ticket: null, body },
    { ticket: "ticket", body },
  ]);
  if (!history) expect(document.querySelector("[data-testid=morning-briefing-change-row]")?.textContent).toContain("已撤销");
  expect(document.querySelector("[data-testid=morning-briefing-change-undo]")).toBeNull();
  expect(reload).toHaveBeenCalledTimes(1);
});
