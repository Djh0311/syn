// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { foldStaleMorningInventory } from "../src/kernel/memory/morningOrchestrator";
import { adaptMorningReport } from "../src/renderer/features/memory/morning/morningAdapter";
import { MorningDecisionCard } from "../src/renderer/features/memory/morning/MorningDecisionCard";
import { MorningFeaturedSection } from "../src/renderer/features/memory/morning/MorningFeaturedSection";
import { useMorningSessionStore } from "../src/renderer/store/morningSessionStore";
import { projectHarnessKey, useProjectHarnessStore } from "../src/renderer/store/projectHarnessStore";
import * as wb from "../src/renderer/store/workbenchStore";
import { MermaidDiagram } from "../src/renderer/widgets/ChatCore/markdown/MermaidDiagram";
import { ProjectPanel } from "../src/renderer/widgets/ProjectPanel/ProjectPanel";
import * as P from "../src/shared/protocol";
import { ensureTestStorage } from "./testStorage";

const mockMermaidRender = vi.fn();
const mockMermaidInitialize = vi.fn();
vi.mock("mermaid", () => ({
  default: {
    initialize: (...args: unknown[]) => mockMermaidInitialize(...args),
    render: (...args: unknown[]) => mockMermaidRender(...args),
  },
}));

describe("Wave 2 UI Real-Seam Tests · Morning Grouping, Decision Follow-Up, ProjectPanel & MermaidDiagram (happy-dom)", () => {
  let container: HTMLDivElement;
  let root: Root;
  const originalWbState = wb.useWorkbench.getState();

  beforeEach(() => {
    ensureTestStorage();
    window.localStorage.clear();
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    mockMermaidInitialize.mockReset();
    mockMermaidRender.mockReset();
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
    wb.useWorkbench.setState(originalWbState, true);
    useProjectHarnessStore.setState({ entries: {}, viewByProject: {} });
    useMorningSessionStore.setState({ returnContext: null, receiptOverridesByReportKey: {} });
  });

  it("W2-B ProjectPanel UI surfaces errored subagent badge while keeping running subagent out of doingItems", async () => {
    const nowIso = new Date().toISOString();
    const project: P.ProjectRecord = {
      projectId: "p-ui",
      machineId: "local",
      name: "PanelProj",
      cwd: "/tmp/panel-proj",
      archived: false,
      isSystem: false,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    const threads: P.ThreadRecord[] = [
      {
        threadId: "t-main",
        projectId: "p-ui",
        title: "主任务",
        entryId: "agy",
        acpSessionId: null,
        status: "running",
        archived: false,
        originKind: "user",
        queuedCount: 0,
        lastActivityAt: nowIso,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
      {
        threadId: "t-sub-run",
        projectId: "p-ui",
        parentThreadId: "t-main",
        title: "在跑子代理",
        entryId: "agy",
        acpSessionId: null,
        status: "running",
        archived: false,
        originKind: "user",
        queuedCount: 0,
        lastActivityAt: nowIso,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
      {
        threadId: "t-sub-err",
        projectId: "p-ui",
        parentThreadId: "t-main",
        title: "报错子代理",
        entryId: "agy",
        acpSessionId: null,
        status: "error",
        errorMessage: "script failed",
        archived: false,
        originKind: "user",
        queuedCount: 0,
        lastActivityAt: nowIso,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ];
    const snapshot = P.KernelSnapshot.parse({
      epoch: "e1",
      seq: 1,
      machine: { machineId: "local", displayName: "Local", hostname: "local", osKind: "linux" },
      settings: { defaultAgent: "agy", defaultModel: "m1" },
      entries: [],
      projects: [project],
      threads,
      bots: [],
      pendingApprovals: [],
      touchedFilesByThread: {},
    });
    const nodeView: wb.NodeView = {
      config: { nodeId: "local", label: "Local", baseUrl: "http://127.0.0.1:18940", isLocal: true, token: "" },
      status: "online",
      snapshot,
    };
    const key = projectHarnessKey("local", "p-ui");
    useProjectHarnessStore.setState({
      entries: {
        [key]: {
          key,
          nodeId: "local",
          projectId: "p-ui",
          plan: {
            status: "ok",
            entryPlanRelPath: "docs/harness/plan.md",
            masterPlan: null,
            currentStage: "QA 阶段",
            latestHandoffRelPath: null,
            todos: [],
            ideas: [],
            awaitingDecisions: [],
            conflicts: [],
            packets: [],
          } as never,
          planStatus: "ready",
          planError: null,
          verify: null,
          verifyStatus: "ready",
          verifyError: null,
          activeThreads: threads.filter((t) => t.status === "running"),
          activeThreadsStatus: "ready",
          activeThreadsError: null,
          packetsStatus: "ready",
          packets: [],
          packetsError: null,
          packetDetails: {},
          logsByRunId: {},
          promotingIdeaIds: {},
          runningCommandIds: {},
          aligningDocs: false,
          lastSyncedAt: Date.now(),
        },
      },
    });

    await act(async () => {
      root.render(
        h(ProjectPanel, {
          active: false, // disable background network sync in test
          context: {
            active: { nodeId: "local", projectId: "p-ui", node: nodeView, project, activeThread: threads[0] },
            selectableProjects: [],
            selectManualProject: vi.fn(),
            clearManualProject: vi.fn(),
          } as never,
          onOpenThread: vi.fn(),
          onClose: vi.fn(),
        }),
      );
    });

    expect(container.textContent).toContain("1 派工出错");
    expect(container.textContent).toContain("主任务");
    expect(container.textContent).not.toContain("在跑子代理");
  });

  it("W2-C MorningFeaturedSection collapses 6 projects into 4 top-level groups (top 3 + 其他项目与动态) with 0 items swallowed, persists expand/collapse to localStorage, and renders stale inventory in collapsible section", async () => {
    const day = "2026-12-25";
    const projects = ["ProjA", "ProjB", "ProjC", "ProjD", "ProjE", "ProjF"];
    const activeDecisions: P.MorningCompanionDecision[] = projects.map((name, idx) => ({
      decisionId: `dec-${idx + 1}`,
      category: "direction",
      title: `${name} 待定事项`,
      summary: `${name} 概要`,
      updatedAt: `${day}T07:00:00+08:00`,
      options: [{ optionId: "o1", label: "确认", decisionText: `${name} 确认`, kind: "decide" }],
      locator: { projectName: name, nodeId: "local" },
    }));
    // Give ProjA an extra highlight so ordering is deterministic
    const activeHighlights: P.MorningCompanionHighlight[] = [
      {
        id: "hl-a",
        section: "achievement",
        title: "ProjA 额外成果",
        summary: "已上线",
        updatedAt: `${day}T06:00:00+08:00`,
        locator: { projectName: "ProjA" },
      },
      {
        id: "hl-f",
        section: "change",
        title: "ProjF 改动",
        summary: "有新进展",
        updatedAt: `${day}T06:00:00+08:00`,
        locator: { projectName: "ProjF" },
      },
    ];
    const staleDecision: P.MorningCompanionDecision = {
      decisionId: "dec-stale-1",
      category: "direction",
      title: "五天前老库存待定",
      summary: "长期未动",
      staleArchived: true,
      updatedAt: "2026-12-19T08:00:00+08:00",
      options: [{ optionId: "o1", label: "处理", decisionText: "处理", kind: "decide" }],
      locator: { projectName: "LegacyProj", nodeId: "local" },
    };

    const report: P.MorningReport = {
      date: day,
      relPath: `晨报/${day}.md`,
      companionRelPath: `晨报/${day}.companion.json`,
      markdownContent: `# ${day}\n\n## 今日真需出面\n- 概览\n`,
      companion: P.MorningCompanion.parse({
        schemaVersion: 1,
        date: day,
        finalizedAt: `${day}T08:00:00+08:00`,
        editorModel: "gpt-6.3-astra[high]",
        featuredDecisions: [...activeDecisions, staleDecision],
        highlights: activeHighlights,
        missingSources: [],
        projectBriefCount: 6,
      }),
      decisionReceipts: {},
      summaryLines: [],
      changes: [],
      pendingDecisions: [],
      pendingProposals: [],
      staleThresholdDays: 3,
      pendingFollowUps: [],
    };

    const adapted = adaptMorningReport(report, new Date(`${day}T08:30:00+08:00`));
    // 6 distinct active projects -> 4 top-level groups (top 3 + 其他项目与动态) with ZERO items swallowed
    expect(adapted.topProjectGroups).toHaveLength(4);
    expect(adapted.topProjectGroups[3]!.isOtherBucket).toBe(true);
    expect(adapted.topProjectGroups[3]!.title).toBe("其他项目与动态");
    const totalGroupedDecisions = adapted.topProjectGroups.reduce((s, g) => s + g.decisions.length, 0);
    const totalGroupedHighlights = adapted.topProjectGroups.reduce((s, g) => s + g.highlights.length, 0);
    expect(totalGroupedDecisions).toBe(6);
    expect(totalGroupedHighlights).toBe(2);
    expect(adapted.staleDecisions.map((d) => d.decisionId)).toEqual(["dec-stale-1"]);

    const renderSection = () =>
      h(MorningFeaturedSection, {
        reportNodeId: "local",
        adapted,
        receiptsByDecisionId: {},
        draftsByKey: {},
        onDraftChange: vi.fn(),
        selectedContextKey: null,
        onSelectContext: vi.fn(),
        stripBriefMarkdown: (s: string) => s,
        chatBusy: false,
      });

    await act(async () => {
      root.render(renderSection());
    });

    const groupEls = container.querySelectorAll('[data-testid="morning-top-project-group"]');
    expect(groupEls).toHaveLength(4);
    expect(groupEls[3]!.textContent).toContain("其他项目与动态");
    // All 6 active decision titles rendered (0 swallowed)
    for (const name of projects) {
      expect(container.textContent).toContain(`${name} 待定事项`);
    }

    // Collapse first group -> aria-expanded=false & persisted to localStorage
    const firstGroupId = groupEls[0]!.getAttribute("data-group-id")!;
    const firstToggle = groupEls[0]!.querySelector('[data-testid="morning-top-project-group-toggle"]') as HTMLButtonElement;
    expect(firstToggle.getAttribute("aria-expanded")).toBe("true");
    await act(async () => {
      firstToggle.click();
    });
    expect(firstToggle.getAttribute("aria-expanded")).toBe("false");
    const persisted = JSON.parse(window.localStorage.getItem("syn-ui:morning-top-groups-v1") ?? "{}") as Record<string, boolean>;
    expect(persisted[firstGroupId]).toBe(false);

    // Stale inventory section defaults collapsed, expands on click to show stale card
    const staleSection = container.querySelector('[data-testid="morning-stale-inventory-section"]')!;
    expect(staleSection).toBeTruthy();
    const staleToggle = staleSection.querySelector('[data-testid="morning-stale-inventory-toggle"]') as HTMLButtonElement;
    expect(staleToggle.getAttribute("aria-expanded")).toBe("false");
    expect(staleSection.textContent).not.toContain("五天前老库存待定");
    await act(async () => {
      staleToggle.click();
    });
    expect(staleToggle.getAttribute("aria-expanded")).toBe("true");
    expect(staleSection.textContent).toContain("五天前老库存待定");

    // Remount restores collapsed group & expanded stale state from localStorage
    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    await act(async () => {
      root.render(renderSection());
    });
    const remountFirstToggle = container
      .querySelector(`[data-group-id="${firstGroupId}"] [data-testid="morning-top-project-group-toggle"]`) as HTMLButtonElement;
    expect(remountFirstToggle.getAttribute("aria-expanded")).toBe("false");
    const remountStaleToggle = container.querySelector('[data-testid="morning-stale-inventory-toggle"]') as HTMLButtonElement;
    expect(remountStaleToggle.getAttribute("aria-expanded")).toBe("true");
  });

  it("W2-D MorningDecisionCard intent pills submit correct intent and awaiting_confirmation renders inline Q&A submitting confirmFollowUp + followUpAnswers", async () => {
    const decideSpy = vi.spyOn(wb, "decideMorningItem").mockResolvedValue({
      decisionId: "dec-ui-1",
      writtenTo: "最近动态.md",
      changeId: "chg-ui-1",
      alreadyDecided: false,
    } as never);

    const decision: P.MorningCompanionDecision = {
      decisionId: "dec-ui-1",
      category: "direction",
      title: "是否重构同步模块",
      summary: "请选择处理意图",
      options: [
        { optionId: "opt-a", label: "采用新方案", decisionText: "采用新方案", kind: "decide" },
        { optionId: "opt-reject", label: "驳回此提案", decisionText: "驳回此提案", kind: "decide", resolution: "rejected" },
      ],
      locator: { projectName: "Syn", nodeId: "local", threadId: "t-1" },
    };

    const renderCard = (receipt?: P.MorningDecisionReceipt, draftValue = "") =>
      h(MorningDecisionCard, {
        reportNodeId: "local",
        reportDate: "2026-12-25",
        decision,
        receipt,
        stripBriefMarkdown: (s: string) => s,
        draftValue,
        onDraftChange: vi.fn(),
      });

    await act(async () => {
      root.render(renderCard(undefined, "自定义补充决定"));
    });

    // [旧预期：存在独立 3 粒意图选择条 morning-decision-intent-record/continue/rework 先选意图再点选项 → 新预期：去掉重复意图选择条，预设选项直接按卡片/选项语义提交（continue/rework），自定义表单直接提供「仅记档 / 继续做 / 退回修改」动作按钮 → 依据：第 1 批纠偏重构（MorningDecisionCard.tsx）]
    expect(container.querySelector('[data-testid="morning-decision-intent-record"]')).toBeNull();
    expect(container.querySelector('[data-testid="morning-decision-intent-continue"]')).toBeNull();
    expect(container.querySelector('[data-testid="morning-decision-intent-rework"]')).toBeNull();

    const findDirectBtn = (label: string) =>
      Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.trim() === label) as HTMLButtonElement | undefined;
    const recordActionBtn = findDirectBtn("仅记档");
    const continueActionBtn = findDirectBtn("继续做");
    const reworkActionBtn = findDirectBtn("退回修改");
    expect(recordActionBtn).toBeTruthy();
    expect(continueActionBtn).toBeTruthy();
    expect(reworkActionBtn).toBeTruthy();

    // Direct custom action buttons submit corresponding intents directly
    await act(async () => {
      recordActionBtn!.click();
    });
    expect(decideSpy).toHaveBeenLastCalledWith("local", expect.objectContaining({ intent: "record", decision: "自定义补充决定" }));

    await act(async () => {
      continueActionBtn!.click();
    });
    expect(decideSpy).toHaveBeenLastCalledWith("local", expect.objectContaining({ intent: "continue", decision: "自定义补充决定" }));

    await act(async () => {
      reworkActionBtn!.click();
    });
    expect(decideSpy).toHaveBeenLastCalledWith(
      "local",
      expect.objectContaining({ intent: "rework", decision: "自定义补充决定", resolution: "rejected" }),
    );

    // Preset option pills directly submit inferred intent (continue for normal option with threadId, rework for rejected option)
    const optionBtns = Array.from(
      container.querySelectorAll('[data-testid="morning-companion-option-pill"]'),
    ) as HTMLButtonElement[];
    const optionBtn = optionBtns[0]!;
    const rejectedOptionBtn = optionBtns[1]!;
    await act(async () => {
      optionBtn.click();
    });
    expect(decideSpy).toHaveBeenLastCalledWith("local", expect.objectContaining({ intent: "continue", decision: "采用新方案" }));

    await act(async () => {
      rejectedOptionBtn.click();
    });
    expect(decideSpy).toHaveBeenLastCalledWith(
      "local",
      expect.objectContaining({ intent: "rework", decision: "驳回此提案", resolution: "rejected" }),
    );

    // Render with awaiting_confirmation followUp receipt -> renders inline Q&A and confirm button
    const awaitingReceipt: P.MorningDecisionReceipt = {
      decisionId: "dec-ui-1",
      intent: "rework",
      status: "decided",
      decisionText: "驳回",
      userVerbatim: "驳回",
      projectName: "Syn",
      sourceNodeId: "local",
      sourceThreadId: "t-1",
      decidedAt: "2026-12-25T08:10:00+08:00",
      followUp: {
        intent: "rework",
        phase: "awaiting_confirmation",
        assessmentSummary: "开工前需确认返工重点。",
        questions: [
          {
            questionId: "q-scope",
            question: "这次返工希望重点修改哪一部分？",
            reason: "避免返工偏题",
            suggestedOptions: ["按问题清单修复", "重做结构"],
          },
        ],
      },
    };
    await act(async () => {
      root.render(renderCard(awaitingReceipt));
    });

    const confirmPanel = container.querySelector('[data-testid="morning-followup-confirm-panel"]');
    expect(confirmPanel).toBeTruthy();
    expect(confirmPanel!.textContent).toContain("这次返工希望重点修改哪一部分？");

    const answerInput = container.querySelector('[data-testid="morning-followup-answer-input"]') as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(answerInput, "优先修复边界用例");
      answerInput.dispatchEvent(new Event("input", { bubbles: true }));
    });

    const confirmBtn = container.querySelector('[data-testid="morning-followup-confirm-btn"]') as HTMLButtonElement;
    expect(confirmBtn.textContent).toContain("确认并放行继续");
    await act(async () => {
      confirmBtn.click();
    });

    expect(decideSpy).toHaveBeenLastCalledWith(
      "local",
      expect.objectContaining({
        intent: "rework",
        confirmFollowUp: true,
        followUpAnswers: [{ questionId: "q-scope", answer: "优先修复边界用例" }],
      }),
    );
  });

  it("W2-E MermaidDiagram defaults to fit mode, supports zoom toolbar, modal open/pan/Escape close, source/diagram toggle, and SVG sanitization", async () => {
    const rawSvgWithXss = [
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 400" style="max-width: 800px;">',
      "<script>window.__xss = true;</script>",
      '<g onload="alert(1)"><a href="javascript:alert(2)"><rect width="100" height="50" /></a></g>',
      "</svg>",
    ].join("");
    mockMermaidRender.mockResolvedValue({ svg: rawSvgWithXss });

    await act(async () => {
      root.render(
        h(MermaidDiagram, {
          raw: "flowchart TD\nA-->B",
          copyButton: h("button", { type: "button" }, "复制"),
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // 1. Default fit mode & readout
    const stage = container.querySelector(".mermaid-diagram-stage") as HTMLDivElement;
    expect(stage.getAttribute("data-zoom-mode")).toBe("fit");
    const svgHost = container.querySelector(".mermaid-diagram-svg") as HTMLDivElement;
    expect(svgHost.getAttribute("data-zoom-mode")).toBe("fit");
    expect(svgHost.getAttribute("data-has-size")).toBe("true");
    expect(container.querySelector('[data-testid="mermaid-zoom-readout"]')?.textContent).toBe("适应");

    // 2. SVG sanitization verified (no <script>, no onload, no javascript: href)
    const renderedSvg = svgHost.querySelector("svg")!;
    expect(renderedSvg).toBeTruthy();
    expect(renderedSvg.querySelector("script")).toBeNull();
    expect(renderedSvg.querySelector("g")?.getAttribute("onload")).toBeNull();
    expect(renderedSvg.querySelector("a")?.getAttribute("href")).toBeNull();

    // 3. Zoom toolbar buttons: 放大流程图, 缩小流程图, 原始尺寸 100%, 适应宽度
    const zoomInBtn = container.querySelector('button[aria-label="放大流程图"]') as HTMLButtonElement;
    const zoomOutBtn = container.querySelector('button[aria-label="缩小流程图"]') as HTMLButtonElement;
    const fitBtn = container.querySelector('button[aria-label="适应宽度"]') as HTMLButtonElement;
    const fullBtn = container.querySelector('button[aria-label="原始尺寸 100%"]') as HTMLButtonElement;
    const modalBtn = container.querySelector('button[aria-label="弹窗大图查看"]') as HTMLButtonElement;
    expect(zoomInBtn).toBeTruthy();
    expect(zoomOutBtn).toBeTruthy();
    expect(fitBtn).toBeTruthy();
    expect(fullBtn).toBeTruthy();
    expect(modalBtn).toBeTruthy();

    await act(async () => {
      zoomInBtn.click();
    });
    expect(stage.getAttribute("data-zoom-mode")).toBe("manual");
    expect(container.querySelector('[data-testid="mermaid-zoom-readout"]')?.textContent).toBe("125%");
    expect(svgHost.style.getPropertyValue("--mermaid-zoom")).toBe("1.25");

    await act(async () => {
      zoomOutBtn.click();
    });
    expect(container.querySelector('[data-testid="mermaid-zoom-readout"]')?.textContent).toBe("100%");

    await act(async () => {
      fitBtn.click();
    });
    expect(stage.getAttribute("data-zoom-mode")).toBe("fit");
    expect(container.querySelector('[data-testid="mermaid-zoom-readout"]')?.textContent).toBe("适应");

    await act(async () => {
      fullBtn.click();
    });
    expect(stage.getAttribute("data-zoom-mode")).toBe("manual");
    expect(container.querySelector('[data-testid="mermaid-zoom-readout"]')?.textContent).toBe("100%");

    // 4. Open modal -> pointer drag pan -> Escape closes modal
    await act(async () => {
      modalBtn.click();
    });
    const backdrop = document.body.querySelector('[data-testid="mermaid-modal-backdrop"]') as HTMLDivElement;
    expect(backdrop).toBeTruthy();
    expect(backdrop.getAttribute("role")).toBe("dialog");
    // Modal SVG is also sanitized
    expect(backdrop.querySelector("script")).toBeNull();

    const modalStage = document.body.querySelector('[data-testid="mermaid-modal-stage"]') as HTMLDivElement;
    const panLayer = document.body.querySelector('[data-testid="mermaid-modal-pan-layer"]') as HTMLDivElement;
    expect(panLayer.style.transform).toBe("translate(0px, 0px)");

    await act(async () => {
      modalStage.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerId: 1, clientX: 100, clientY: 100 }));
      modalStage.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, button: 0, pointerId: 1, clientX: 160, clientY: 145 }));
      modalStage.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0, pointerId: 1, clientX: 160, clientY: 145 }));
    });
    expect(panLayer.style.transform).toBe("translate(60px, 45px)");

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(document.body.querySelector('[data-testid="mermaid-modal-backdrop"]')).toBeNull();

    // 5. Preserved 源码 / 图表 toggle
    const sourceToggle = container.querySelector('button[aria-label="显示源码"]') as HTMLButtonElement;
    expect(sourceToggle.textContent).toBe("源码");
    await act(async () => {
      sourceToggle.click();
    });
    expect(container.querySelector("code.language-mermaid")?.textContent).toContain("flowchart TD");
    const diagramToggle = container.querySelector('button[aria-label="显示图表"]') as HTMLButtonElement;
    expect(diagramToggle.textContent).toBe("图表");
    await act(async () => {
      diagramToggle.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector(".mermaid-diagram-svg svg")).toBeTruthy();
  });

  it("P1-08: backend foldStaleMorningInventory (v1 -> v2 with 4-day-old updatedAt) -> frontend adaptMorningReport keeps v2 active and NOT re-folded into stale inventory", () => {
    const day = "2026-12-25";
    const fourDaysOld = "2026-12-21T07:00:00+08:00";

    const prevCompanion = P.MorningCompanion.parse({
      schemaVersion: 1,
      date: "2026-12-21",
      finalizedAt: "2026-12-21T08:00:00+08:00",
      editorModel: "gpt-6.3-astra[high]",
      featuredDecisions: [
        {
          decisionId: "dec-v1-to-v2",
          category: "accept_artifact",
          title: "设计稿验收",
          summary: "旧版 v1",
          updatedAt: fourDaysOld,
          versionTag: "v1",
          options: [{ optionId: "o1", label: "验收", decisionText: "验收", kind: "accept_artifact", resolution: "confirmed" }],
          locator: { projectName: "DesignProj", artifactRelPath: "out/home.png", artifactVersion: "v1" },
        },
      ],
      highlights: [],
      missingSources: [],
      projectBriefCount: 1,
    });

    const todayRaw = P.MorningCompanion.parse({
      schemaVersion: 1,
      date: day,
      finalizedAt: `${day}T08:00:00+08:00`,
      editorModel: "gpt-6.3-astra[high]",
      featuredDecisions: [
        {
          decisionId: "dec-v1-to-v2",
          category: "accept_artifact",
          title: "设计稿验收",
          summary: "已出新版 v2",
          updatedAt: fourDaysOld, // still carries 4-day-old updatedAt, but version bumped v1 -> v2!
          versionTag: "v2",
          options: [{ optionId: "o1", label: "验收", decisionText: "验收", kind: "accept_artifact", resolution: "confirmed" }],
          locator: { projectName: "DesignProj", artifactRelPath: "out/home.png", artifactVersion: "v2" },
        },
      ],
      highlights: [],
      missingSources: [],
      projectBriefCount: 1,
    });

    const folded = foldStaleMorningInventory(todayRaw, {
      day,
      staleDays: 3,
      previousCompanions: [prevCompanion],
    });
    expect(folded.featuredDecisions[0]!.staleArchived).toBe(false);

    const adapted = adaptMorningReport(
      {
        date: day,
        relPath: `晨报/${day}.md`,
        companionRelPath: `晨报/${day}.companion.json`,
        markdownContent: `# ${day}\n`,
        companion: folded,
        decisionReceipts: {},
        summaryLines: [],
        changes: [],
        pendingDecisions: [],
        pendingProposals: [],
        staleThresholdDays: 3,
        pendingFollowUps: [],
      },
      new Date(`${day}T08:30:00+08:00`),
    );

    // v2 stays active in topProjectGroups and is NOT re-folded into staleDecisions!
    expect(adapted.staleDecisions).toEqual([]);
    const activeIds = adapted.topProjectGroups.flatMap((g) => g.decisions.map((d) => d.decisionId));
    expect(activeIds).toEqual(["dec-v1-to-v2"]);
  });

  it("P2-07: MermaidDiagram zoom-out from fit mode shrinks relative to fitted scale rather than jumping relative to 100%", async () => {
    mockMermaidRender.mockResolvedValue({
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 400"><rect width="800" height="400" /></svg>',
    });

    await act(async () => {
      root.render(
        h(MermaidDiagram, {
          raw: "flowchart LR\nA-->B-->C",
          copyButton: h("button", { type: "button" }, "复制"),
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const stage = container.querySelector(".mermaid-diagram-stage") as HTMLDivElement;
    const svgHost = container.querySelector(".mermaid-diagram-svg") as HTMLDivElement;
    const renderedSvg = svgHost.querySelector("svg")!;
    expect(stage.getAttribute("data-zoom-mode")).toBe("fit");

    // Simulate container fitting an 800px SVG down to 480px (fitted scale = 0.60 = 60%)
    vi.spyOn(renderedSvg, "getBoundingClientRect").mockReturnValue({
      width: 480,
      height: 240,
      top: 0,
      left: 0,
      right: 480,
      bottom: 240,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    const zoomOutBtn = container.querySelector('button[aria-label="缩小流程图"]') as HTMLButtonElement;
    await act(async () => {
      zoomOutBtn.click();
    });

    // Shrunk relative to fitted 60%: 0.60 - 0.25 = 0.35 (35%), NOT 1.00 - 0.25 = 0.75 (75%)!
    expect(stage.getAttribute("data-zoom-mode")).toBe("manual");
    expect(container.querySelector('[data-testid="mermaid-zoom-readout"]')?.textContent).toBe("35%");
    expect(svgHost.style.getPropertyValue("--mermaid-zoom")).toBe("0.35");
  });
});
