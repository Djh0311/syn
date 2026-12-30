// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ImageLightbox, type GalleryImage } from "../src/renderer/widgets/ImageLightbox";
import { MorningStageItem } from "../src/renderer/features/memory/morning/MorningStageItem";
import type { MorningStageEntry } from "../src/renderer/features/memory/morning/morningAdapter";
import * as wb from "../src/renderer/store/workbenchStore";
import { KernelSnapshot } from "../src/shared/protocol";
import { ActiveThreadView } from "../src/renderer/features/chat/ActiveThreadView";
import * as chat from "../src/renderer/store/useBotChatController";
import { claimWindowsDesktop } from "../src/renderer/store/desktopUpgradeReceipt";
import { createInitialFleetStages, type FleetUpgradeJob } from "../src/shared/contracts/upgradeFleet";
import { ensureTestStorage } from "./testStorage";

describe("v0.3.16 R1 Regressions · UI Seams (happy-dom)", () => {
  let container: HTMLDivElement;
  let root: Root;
  const originalState = wb.useWorkbench.getState();

  beforeEach(() => {
    ensureTestStorage();
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
    vi.useRealTimers();
    wb.useWorkbench.setState(originalState, true);
  });

  it("R1-B02: MorningStageItem keeps annotator collapsed by default, guards IME Enter, and sends rejection text via instructMorningItem without auto-accepting artifact", async () => {
    // [旧预期：MorningDecisionCard 成品验收自由输入框回车不触发 accept_artifact，点显式「验收通过」按钮才发 accept_artifact + confirmed → 新预期：v0.3.25 升级为 MorningStageItem + MorningPredictAnnotator 自然语言批注走 instructMorningItem；保留未点批一句不露输入框防误触、中文 IME 组字态按 Enter 绝不误提交、以及否定返工原话走 instructMorningItem 不误发 accept_artifact 的防误触不变量 → 依据：v0.3.25 晨报重构]
    const decideSpy = vi.spyOn(wb, "decideMorningItem");
    const instructSpy = vi.spyOn(wb, "instructMorningItem").mockResolvedValue({
      decisionId: "art-r1-b02",
      changeId: "chg-1",
      auditId: "aud-1",
      alreadyDecided: false,
      writtenTo: "晨报/decisions.companion.json",
      routedAction: "rework",
      routedSummary: "已退回返工",
      ownerVerbatim: "先别验收，图片需要重做",
    } as never);

    const entry: MorningStageEntry = {
      num: 1,
      decisionId: "art-r1-b02",
      tier: "p1",
      source: "companion",
      projectName: "Demo",
      projectCardPath: null,
      tagText: "Demo · 成品亲审",
      title: "封面图验收",
      body: "请核对封面图",
      advice: "建议检查尺寸后批示",
      predictedInstruction: "先别验收，图片需要重做",
      extraLink: { label: "查看成品原件", path: "out/cover.png" },
      evidence: [],
      decision: {
        decisionId: "art-r1-b02",
        category: "accept_artifact",
        title: "封面图验收",
        summary: "请核对封面图",
        locator: {
          projectName: "Demo",
          nodeId: "local-18940",
          artifactRelPath: "out/cover.png",
          artifactVersion: "v1",
        },
        options: [],
      },
    };

    let open = false;
    const renderCard = () =>
      h(MorningStageItem, {
        reportNodeId: "local-18940",
        reportDate: "2026-12-24",
        entry,
        isAnnotating: open,
        onToggleAnnotator: () => {
          open = !open;
          root.render(renderCard());
        },
        onCloseAnnotator: () => {
          open = false;
        },
        onSettled: vi.fn(),
      });

    await act(async () => {
      root.render(renderCard());
    });

    // 默认折叠，不暴露输入框防误触
    expect(container.querySelector('[data-testid="morning-predict-annotator"]')).toBeNull();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="morning-annotate-btn"]')!.click();
    });

    const textarea = container.querySelector<HTMLTextAreaElement>('[data-testid="morning-predict-textarea"]')!;
    expect(textarea).toBeTruthy();
    expect(textarea.value).toBe("先别验收，图片需要重做");

    // IME 组字态按 Enter 绝不误提交
    await act(async () => {
      textarea.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      textarea.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    });
    expect(instructSpy).not.toHaveBeenCalled();
    expect(decideSpy).not.toHaveBeenCalled();

    // 正常提交否定原话走 instructMorningItem，绝不误触发 decideMorningItem(accept_artifact)
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(decideSpy).not.toHaveBeenCalled();
    expect(instructSpy).toHaveBeenCalledWith(
      "local-18940",
      expect.objectContaining({
        decisionId: "art-r1-b02",
        mode: "instruct",
        instructionText: "先别验收，图片需要重做",
      }),
    );
  });

  it.each(["回车提交", "点击发送", "先放放暂缓"])("R2-B02: %s 通过 instructMorningItem 忠实传递原话与明确模式", async (action) => {
    // [旧预期：MorningDecisionCard 备注按钮/回车发 authorize_once deferred、验收通过/按说明通过发 accept_artifact confirmed → 新预期：v0.3.25 MorningStageItem 统一经由 instructMorningItem 提交（普通批示保留完整原话供后端确定性路由，先放放显式传 mode:"defer"） → 依据：v0.3.25 晨报重构]
    const instruct = vi.spyOn(wb, "instructMorningItem").mockResolvedValue({
      decisionId: "decision-" + action,
      changeId: "change",
      routedAction: action === "先放放暂缓" ? "defer" : "proceed",
      routedSummary: "已记录",
    } as never);
    const entry: MorningStageEntry = {
      num: 1,
      decisionId: "decision-" + action,
      tier: "p1",
      source: "companion",
      projectName: "Demo",
      projectCardPath: null,
      tagText: "Demo · 成品亲审",
      title: "请确认",
      body: "测试",
      advice: "建议核对后确认",
      predictedInstruction: "尺寸已核对，按建议推进",
      extraLink: null,
      evidence: [],
      decision: {
        decisionId: "decision-" + action,
        title: "请确认",
        summary: "测试",
        category: "accept_artifact",
        locator: { projectName: "Demo", nodeId: "node", artifactRelPath: "out/a.png", artifactVersion: "v1" },
        options: [],
      },
    };
    await act(async () => {
      root.render(
        h(MorningStageItem, {
          reportNodeId: "node",
          reportDate: "2026-12-24",
          entry,
          isAnnotating: true,
          onToggleAnnotator: vi.fn(),
          onCloseAnnotator: vi.fn(),
          onSettled: vi.fn(),
        }),
      );
    });
    const textarea = container.querySelector<HTMLTextAreaElement>('[data-testid="morning-predict-textarea"]')!;
    expect(textarea).toBeTruthy();
    await act(async () => {
      if (action === "回车提交") {
        textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      } else if (action === "点击发送") {
        container.querySelector<HTMLButtonElement>('[data-testid="morning-predict-submit-btn"]')!.click();
      } else {
        container.querySelector<HTMLButtonElement>('[data-testid="morning-predict-defer-btn"]')!.click();
      }
    });
    expect(instruct).toHaveBeenCalledTimes(1);
    expect(instruct.mock.calls[0][1]).toMatchObject(
      action === "先放放暂缓"
        ? { decisionId: "decision-" + action, mode: "defer" }
        : { decisionId: "decision-" + action, mode: "instruct", instructionText: "尺寸已核对，按建议推进" },
    );
  });

  it.each(["草稿首轮", "活跃插话", "历史并发", "历史空闲"])("R2-B04: 常驻助手 %s", async (entry) => {
    const history = entry.startsWith("历史");
    const draft = entry === "草稿首轮";
    const running = entry === "历史并发" || entry === "活跃插话";
    const at = new Date().toISOString();
    const times = { createdAt: at, updatedAt: at, lastActivityAt: at };
    const nodeId = "bot-node";
    const snapshot = KernelSnapshot.parse({
      epoch: "e1", seq: 1, machine: { machineId: nodeId, hostname: "test", displayName: nodeId, osKind: "linux" },
      settings: { defaultAgent: "agy", defaultModel: "model" },
      entries: [{ id: "agy", label: "AGY", command: "agy", installed: true, models: [{ modelId: "model", name: "Model" }],
        capabilities: { mcp: true, loadSession: true, cancel: true } }],
      projects: [{ projectId: "p1", machineId: nodeId, name: "Demo", cwd: "/demo", ...times }],
      threads: ["T1", "T2"].map(threadId => ({
        threadId, projectId: "p1", botId: "bot", entryId: "agy", modelId: "model", title: threadId,
        status: threadId === "T2" && running ? "running" : "idle", archived: threadId === "T1",
        originKind: "bot", originId: "bot", queuedCount: 0, ...times,
      })),
      bots: [{
        botId: "bot", projectId: "p1", name: "常驻", recipeFile: "bot.md", entryId: "agy", modelId: "model",
        mode: "persistent", activeThreadId: draft ? null : "T2", supportsMessageSteer: true, allowedCommands: [],
        maxNativeCompacts: 1, nativeCompactCount: 0, compactTriggerRatio: 0.6, postCompactRolloverRatio: 0.5,
        fallbackRolloverRatio: 0.65, status: running ? "running" : "idle", ...times,
      }],
      pendingApprovals: [], touchedFilesByThread: {},
    });
    const node: wb.NodeView = {
      config: { nodeId, label: nodeId, baseUrl: "http://127.0.0.1:18940", isLocal: true, token: "" }, snapshot, status: "online",
    };
    const threadId = history ? "T1" : "T2";
    const scopeKey = nodeId + ":" + (draft ? "draft" : threadId);
    const text = "保留我的草稿";
    wb.useWorkbench.setState({ nodes: { [nodeId]: node }, selected: { nodeId, threadId }, items: [], draftsByThread: { [scopeKey]: text } });
    vi.spyOn(wb, "getWorkflows").mockResolvedValue({ items: [] } as never);
    vi.spyOn(wb, "governanceClient").mockReturnValue({ getQueuedMessages: async () => [], listMcpConnectionRecords: async () => [] } as never);
    vi.spyOn(wb, "loadBotThreadDetail").mockResolvedValue(undefined as never);
    vi.spyOn(wb, "selectThread").mockResolvedValue(undefined as never);
    const submit = vi.spyOn(wb, "submitBotMessage").mockResolvedValue({ activeThreadId: running ? "T2" : "T3", queued: false } as never);
    const realController = chat.useBotChatController;
    const results: chat.BotChatSendResult[] = [];
    const controller = vi.spyOn(chat, "useBotChatController").mockImplementation(function useObservedController(opts) {
      const actual = realController(opts);
      return { ...actual, sendMessage: async input => {
        const result = await actual.sendMessage(input);
        results.push(result);
        return result;
      } };
    });
    let current!: chat.BotChatController;
    function Probe() {
      current = chat.useBotChatController({
        nodeId, node, bot: snapshot.bots[0], scopeKey, mainThreadId: draft ? undefined : "T2",
        draftFirstTurn: draft, eagerThreadPermission: !draft,
      });
      return null;
    }
    await act(async () => {
      root.render(history
        ? h(ActiveThreadView, { node, thread: snapshot.threads[0], drawer: false, toggleDrawer: vi.fn() })
        : h(Probe));
    });
    await act(async () => {
      if (history) {
        container.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!.click();
      } else {
        await current.sendMessage({ text, expectedThreadId: draft ? undefined : "T2" });
      }
    });
    if (history) expect(controller).toHaveBeenCalledWith(expect.objectContaining({ mainThreadId: "T1", draftFirstTurn: true }));
    if (entry === "历史并发") {
      expect(results).toMatchObject([{ sent: false, blockedReason: "concurrent_active_session" }]);
      expect(submit).not.toHaveBeenCalled();
      expect(wb.useWorkbench.getState().draftsByThread[scopeKey]).toBe(text);
      expect(container.querySelector("textarea")?.value).toBe(text);
      return;
    }
    expect(submit).toHaveBeenCalledTimes(1);
    const payload = submit.mock.calls[0][2];
    if (entry === "活跃插话") {
      expect(payload).toMatchObject({ expectedThreadId: "T2", delivery: "steer" });
      expect(payload.requireFreshSession).not.toBe(true);
    } else {
      expect(payload.requireFreshSession).toBe(true);
      expect(payload.expectedThreadId).toBeUndefined();
      expect(payload.delivery).toBeUndefined();
    }
  });

  it("R2-B05: 等待空闲超过五分钟仍按秒查询，后台成功才接手桌面", async () => {
    vi.useFakeTimers();
    const claim = { nodeId: "local", jobId: "fleet-r2", receiptId: "receipt" };
    const at = new Date().toISOString();
    const job: FleetUpgradeJob = {
      jobId: claim.jobId, planDigest: "a".repeat(64), targetVersion: "0.3.16", previousVersion: "0.3.15",
      status: "queued_wait_idle", currentStage: "backend", startedAt: at, updatedAt: at, stages: createInitialFleetStages(),
      targets: [{ nodeId: "mac", label: "Mac", platform: "darwin", status: "queued_wait_idle",
        previousVersion: "0.3.15", activeVersion: "0.3.15", rolledBack: false }],
    };
    let ready = false;
    const polls: number[] = [];
    const invoke = vi.spyOn(wb, "invokeCapability").mockImplementation(async (_node, id) => {
      if (id === "fleet_upgrade_status") {
        polls.push(Date.now());
        const activeJob = ready
          ? { ...job, status: "running", targets: [{ ...job.targets[0], status: "succeeded" }] } : job;
        return { result: { activeJob }, idempotentReplay: false };
      }
      return { result: { ok: true }, idempotentReplay: false };
    });
    const waiting = claimWindowsDesktop(claim, job, () => polls.length < 310, { waitIdleTimeoutMs: 24 * 60 * 60_000 });
    const completion = expect(waiting).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(999);
    expect(invoke).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(polls[1] - polls[0]).toBe(1000);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(polls).toHaveLength(302);
    expect(invoke).toHaveBeenCalledTimes(302);
    ready = true;
    await vi.advanceTimersByTimeAsync(1000);
    await completion;
    expect(invoke).toHaveBeenLastCalledWith(claim.nodeId, "fleet_upgrade_desktop_receipt",
      { jobId: claim.jobId, receiptId: claim.receiptId, event: "claim" });
    localStorage.removeItem("syn-ui:desktop-upgrade:" + JSON.stringify([claim.nodeId, claim.jobId]));
  });

  it("R1-M01: ImageLightbox advances across 3 images on two consecutive ArrowRight presses (1/3 -> 2/3 -> 3/3)", async () => {
    const images: GalleryImage[] = [
      { id: "img-1", name: "one.png", src: "data:image/png;base64,iVBORw0KGgo=" },
      { id: "img-2", name: "two.png", src: "data:image/png;base64,iVBORw0KGgo=" },
      { id: "img-3", name: "three.png", src: "data:image/png;base64,iVBORw0KGgo=" },
    ];

    await act(async () => {
      root.render(
        h(ImageLightbox, {
          images,
          initialIndex: 0,
          close: () => {},
        }),
      );
    });

    const getTopBarText = () => document.body.querySelector('[data-testid="lightbox-top-bar"]')?.textContent ?? "";
    expect(getTopBarText()).toContain("1/3");

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(getTopBarText()).toContain("2/3");

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(getTopBarText()).toContain("3/3");
  });
});
