// @vitest-environment happy-dom
import { GavelModal } from "../src/renderer/widgets/GavelModal";
import { MemoryPanel } from "../src/renderer/features/memory/MemoryView";
import { TodoInboxView } from "../src/renderer/features/todo/UnifiedInboxPane";
import { KernelSnapshot, MemoryState } from "../src/shared/protocol";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { MorningBriefingView } from "../src/renderer/features/memory/morning/MorningBriefingView";
import { localTodayDate } from "../src/renderer/features/memory/morning/morningAdapter";
import { useMorningSessionStore } from "../src/renderer/store/morningSessionStore";
import * as wb from "../src/renderer/store/workbenchStore";
import type { MorningReport } from "../src/shared/protocol";

const TODAY = localTodayDate();

const report: MorningReport = {
  date: TODAY,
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
      timestamp: `${TODAY}T00:00:00Z`,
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
  useMorningSessionStore.setState({
    sessionsByReportKey: {},
    receiptOverridesByReportKey: {},
    activeMemoryTab: "morning",
    returnContext: null,
    returnToMorningSeq: 0,
  });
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
  // [旧预期 → 新预期 → 依据：v0.3.25 晨报重构]
  // 旧预期：常驻「长期记忆变动 1 处」「待拍板 2 项」并用 morning-briefing-toggle-details / morning-briefing-change-undo
  // 新预期：1 行报头显示「记忆变动 (1)」胶囊，默认隐藏 MorningMemoryDrawer；点开后前后对比默认折叠，点撤销走当前哈希并在 409 冲突时提示重新读取并刷新
  expect(document.querySelector("[data-testid=morning-memory-changes-pill]")?.textContent).toContain("记忆变动 (1)");
  expect(document.body.textContent).toContain("2 项待看");
  expect(document.body.textContent).toContain("项目进度摘要");
  expect(document.querySelector("[data-testid=morning-memory-drawer]")).toBeNull();
  await click("[data-testid=morning-memory-changes-pill]");
  const drawer = document.querySelector("[data-testid=morning-memory-drawer]")!;
  expect(drawer).toBeTruthy();
  expect(drawer.textContent).toContain("展开前后对比");
  expect(drawer.textContent).not.toContain("- 旧");
  const undo = vi.spyOn(wb, "undoMorningChange").mockRejectedValue({ status: 409 });
  await click("[data-testid=morning-memory-undo-btn]");
  expect(undo).toHaveBeenCalledWith("node", { entryId: "e", date: report.date, expectedFileHash: "file" });
  expect(document.querySelector("[role=alert]")?.textContent).toContain("重新读取");
  expect(reload).toHaveBeenCalledTimes(1);
});

it("提交总览拍板（含超限回落说明）并从回执撤销，不再出现想法台账分支", async () => {
  // [旧预期 → 新预期 → 依据：v0.3.25 晨报重构]
  // 旧预期：点击「直接拍板」调 decideMorningItem 展示 morning-briefing-receipt 并用 undoAudit 撤销
  // 新预期：点击「批一句」通过行内预测输入框调 instructMorningItem，塌缩为 1 行回执并可通过「撤回」恢复待批，仍彻底不渲染想法台账与旧台账条目
  const instruct = vi
    .spyOn(wb, "instructMorningItem")
    .mockResolvedValueOnce({
      decisionId: "o",
      changeId: "chg-o",
      auditId: "audit",
      writtenTo: "总览.md",
      routedAction: "proceed",
      routedSummary: "已写入 总览.md（项目卡超 3500 字回落）",
      ownerVerbatim: "决定",
      decisionReceipt: {
        decisionId: "o",
        status: "decided",
        decisionText: "决定",
        ownerVerbatim: "决定",
        routedSummary: "已写入 总览.md（项目卡超 3500 字回落）",
        writtenTo: "总览.md",
        decidedAt: `${TODAY}T08:10:00Z`,
      },
    } as Awaited<ReturnType<typeof wb.instructMorningItem>>)
    .mockResolvedValueOnce({
      decisionId: "o",
      changeId: "chg-o-rev",
      auditId: "audit-rev",
      routedAction: "revoke",
      routedSummary: "已撤回批示并恢复待定",
      ownerVerbatim: "",
      decisionReceipt: {
        decisionId: "o",
        status: "revoked",
        decisionText: "撤回",
        decidedAt: `${TODAY}T08:10:00Z`,
        revokedAt: `${TODAY}T08:11:00Z`,
      },
    } as Awaited<ReturnType<typeof wb.instructMorningItem>>);
  expect(document.body.textContent).not.toContain("想法台账.md");
  expect(document.body.textContent).not.toContain("旧台账不应渲染");
  await click('[data-decision-id="o"] [data-testid="morning-annotate-btn"]');
  const input = document.querySelector<HTMLTextAreaElement>('[data-testid="morning-predict-textarea"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, "决定");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await click('[data-testid="morning-predict-submit-btn"]');
  expect(instruct).toHaveBeenNthCalledWith(
    1,
    "node",
    expect.objectContaining({
      decisionId: "o",
      source: "overview_md",
      mode: "instruct",
      instructionText: "决定",
      expectedFileHash: "overview",
    }),
  );
  const resolvedBar = document.querySelector('[data-testid="morning-stage-item-resolved"][data-decision-id="o"]');
  expect(resolvedBar?.textContent).toContain("「决定」");
  expect(resolvedBar?.textContent).toContain("已写入 总览.md（项目卡超 3500 字回落）");
  await click('[data-decision-id="o"] [data-testid="morning-item-revoke-btn"]');
  expect(instruct).toHaveBeenNthCalledWith(
    2,
    "node",
    expect.objectContaining({ decisionId: "o", mode: "revoke" }),
  );
  expect(document.querySelector('[data-testid="morning-stage-item"][data-decision-id="o"]')).toBeTruthy();
  expect(reload).toHaveBeenCalledTimes(2);
});

it("拍板前显示项目卡或总览.md 两种知识库写入位置", async () => {
  // [旧预期 → 新预期 → 依据：v0.3.25 晨报重构]
  // 旧预期：morning-overview-decision-card 直接展示「写入 项目卡-乙.md」与「写入 总览.md 该项目下」
  // 新预期：morning-stage-item 对有项目卡条目展示「打开项目卡」入口、无项目卡条目仅留「看依据」且依据显示「来源：总览.md」，且不渲染旧 ledger 条目
  const cards = [...document.querySelectorAll<HTMLElement>("[data-testid=morning-stage-item]")];
  expect(cards).toHaveLength(2);
  expect(cards[0].textContent).toContain("打开项目卡");
  expect(cards[1].textContent).not.toContain("打开项目卡");
  await click('[data-decision-id="o2"] [data-testid="morning-item-evidence-btn"]');
  expect(cards[1].querySelector('[data-testid="morning-item-evidence-box"]')?.textContent).toContain("来源：总览.md");
  expect(document.querySelector("[data-source=ledger]")).toBeNull();
  expect(document.body.textContent).not.toContain("旧台账不应渲染");
});

it("零文件变更时隐藏报头记忆变动胶囊，不再渲染过期画像审批链接", async () => {
  // [旧预期 → 新预期 → 依据：v0.3.25 晨报重构]
  // 旧预期：零变更时常驻显示「昨晚长期记忆没有变动」
  // 新预期：零变更时报头隐藏「记忆变动 (N)」胶囊（morning-memory-changes-pill 为 null），且绝不渲染过期画像审批链接
  expect(document.querySelector("[data-testid=morning-pending-proposals]")).toBeNull();
  const data = {
    ...report,
    changes: [],
    pendingProposals: [{ proposalId: "p", reason: "画像建议", createdAt: `${TODAY}T00:00:00Z` }],
  };
  await act(async () => root.render(<Card data={data} />));
  expect(document.querySelector("[data-testid=morning-memory-changes-pill]")).toBeNull();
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
    // [旧预期 → 新预期 → 依据：v0.3.25 晨报重构]
    // 旧预期：展开 morning-briefing-toggle-details 并点 morning-briefing-change-undo
    // 新预期：点报头「记忆变动 (1)」胶囊打开 MorningMemoryDrawer，点 morning-memory-undo-btn 触发 428 落槌重试
    await click("[data-testid=morning-memory-changes-pill]");
    await click("[data-testid=morning-memory-undo-btn]");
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
  if (!history) {
    expect(document.querySelector("[data-testid=morning-memory-diff-card]")?.textContent).toContain("已撤销");
    expect(document.querySelector<HTMLButtonElement>("[data-testid=morning-memory-undo-btn]")?.disabled).toBe(true);
  }
  expect(reload).toHaveBeenCalledTimes(1);
});
