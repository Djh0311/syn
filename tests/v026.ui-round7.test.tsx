// @vitest-environment happy-dom
import { act, createElement as h, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  findPermissionConfigOption,
  isPermissionConfigOption,
  translateSynPermissionToAgentValue,
} from "../src/shared/permissionTranslation";
import { KernelSnapshot, type AcpConfigOption, type TranscriptItem } from "../src/shared/protocol";
import { formatFooterDateTime } from "../src/shared/format";
import { normalizeRailOrder, reorderRailIds } from "../src/renderer/widgets/AppShell/Sidebar";
import { CollapsedThreadTray, collectCollapsedTrayThreads } from "../src/renderer/widgets/AppShell/CollapsedThreadTray";
import { FloatingActionCard } from "../src/renderer/widgets/AppShell/FloatingActionCard";
import { extractQuotaRingSlices } from "../src/renderer/widgets/AppShell/SidebarQuotaStrip";
import { ChatComposer } from "../src/renderer/widgets/ChatCore/ChatComposer";
import { TurnScrubber } from "../src/renderer/widgets/ChatCore/TurnScrubber";
import { ChatTranscript } from "../src/renderer/widgets/ChatCore/ChatTranscript";
import { RouteMetadata } from "../src/renderer/widgets/ChatCore/RouteMetadata";
import { RightPanelContext } from "../src/renderer/ui";
import * as store from "../src/renderer/store/workbenchStore";
import { ensureTestStorage } from "./testStorage";

const at = "2026-11-29T03:50:00Z";

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  ensureTestStorage();
  localStorage.clear();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

async function render(el: React.ReactElement) {
  await act(async () => root.render(el));
}

describe("Round 7 UI/UX polish & permission translation layer", () => {
  it("translates Syn PermissionMode cleanly across AGY and Devin ACP mode configOptions", () => {
    const agyMode: AcpConfigOption = {
      id: "mode",
      type: "select",
      name: "Mode",
      category: "mode",
      interactive: true,
      currentValue: "default",
      options: [
        { value: "default", name: "Default", description: "Ask before edits and commands" },
        { value: "accept-edits", name: "Accept edits", description: "Approve file edits" },
        { value: "auto", name: "Auto", description: "Approve edits and safe commands" },
        { value: "plan", name: "Plan", description: "Plan carefully" },
      ],
    };
    const devinMode: AcpConfigOption = {
      id: "mode",
      type: "select",
      name: "Session Mode",
      category: "mode",
      interactive: true,
      currentValue: "accept-edits",
      options: [
        { value: "accept-edits", name: "Code", description: "Write and edit code" },
        { value: "smart", name: "Smart", description: "Auto-approve safe actions" },
        { value: "ask", name: "Ask", description: "Answer questions without code changes" },
        { value: "plan", name: "Plan", description: "Plan changes" },
        { value: "bypass", name: "Bypass Permissions", description: "Auto-approve all tool calls" },
      ],
    };
    const speedOpt: AcpConfigOption = {
      id: "speed",
      type: "select",
      name: "Speed",
      category: "model_config",
      interactive: true,
      currentValue: "standard",
      options: [
        { value: "standard", name: "Standard" },
        { value: "ultrafast", name: "Ultrafast" },
      ],
    };

    expect(isPermissionConfigOption(agyMode)).toBe(true);
    expect(isPermissionConfigOption(devinMode)).toBe(true);
    expect(isPermissionConfigOption(speedOpt)).toBe(false);
    expect(findPermissionConfigOption([speedOpt, devinMode])?.id).toBe("mode");

    // AGY translation
    expect(translateSynPermissionToAgentValue("ask", agyMode)).toEqual({ configId: "mode", value: "default" });
    expect(translateSynPermissionToAgentValue("auto", agyMode)).toEqual({ configId: "mode", value: "accept-edits" });
    expect(translateSynPermissionToAgentValue("bypass", agyMode)).toEqual({ configId: "mode", value: "auto" });

    // Devin translation (bypass -> bypass, auto -> accept-edits, ask avoids read-only Q&A mode)
    expect(translateSynPermissionToAgentValue("bypass", devinMode)).toEqual({ configId: "mode", value: "bypass" });
    expect(translateSynPermissionToAgentValue("auto", devinMode)).toEqual({ configId: "mode", value: "accept-edits" });
    expect(translateSynPermissionToAgentValue("ask", devinMode)).toEqual({ configId: "mode", value: "accept-edits" });
  });

  it("reorders left icon rail nav IDs cleanly and preserves 9-item rail without overview", () => {
    const def = normalizeRailOrder(null);
    expect(def).toHaveLength(9);
    expect(def).not.toContain("overview");
    expect(def.slice(0, 5)).toEqual(["chat", "bots", "schedules", "usage", "archived"]);
    expect(def.slice(5)).toEqual(["todo", "capabilities", "memory", "ops"]);
    // Top fixed items stay locked in place
    expect(reorderRailIds(def, "usage", "bots")).toEqual(def);
    expect(reorderRailIds(def, "schedules", "bots")).toEqual(def);
    // Bottom 4 items reorder cleanly
    const moved = reorderRailIds(def, "memory", "todo");
    expect(moved.indexOf("memory")).toBe(5);
    expect(moved.indexOf("todo")).toBe(6);
    expect(normalizeRailOrder(["ops", "overview" as never, "invalid" as never])).toEqual([
      "chat",
      "bots",
      "schedules",
      "usage",
      "archived",
      "ops",
      "todo",
      "capabilities",
      "memory",
    ]);
  });

  it("CollapsedThreadTray only surfaces waiting_approval, running, error and completed (unread) threads at icon width", async () => {
    const snap = KernelSnapshot.parse({
      version: "0.2.6",
      epoch: "e1",
      seq: 1,
      machine: { machineId: "m1", displayName: "本机", osKind: "linux", hostname: "h1" },
      modules: [],
      entries: [{ id: "agy", label: "AGY", command: "agy", installed: true, models: [], capabilities: { mcp: true, loadSession: true, cancel: true, nativeCompact: false } }],
      projects: [{ projectId: "p1", machineId: "m1", name: "Syn", cwd: "/tmp/syn", createdAt: at, updatedAt: at }],
      threads: [
        { threadId: "t-run", projectId: "p1", title: "运行中任务", entryId: "agy", status: "running", archived: false, createdAt: at, updatedAt: at, lastActivityAt: at },
        { threadId: "t-wait", projectId: "p1", title: "待确认任务", entryId: "agy", status: "waiting_approval", archived: false, createdAt: at, updatedAt: at, lastActivityAt: at },
        { threadId: "t-err", projectId: "p1", title: "失败任务", entryId: "agy", status: "error", archived: false, createdAt: at, updatedAt: at, lastActivityAt: at },
        { threadId: "t-done", projectId: "p1", title: "刚完成任务", entryId: "agy", status: "idle", archived: false, createdAt: at, updatedAt: at, lastActivityAt: at },
        { threadId: "t-old", projectId: "p1", title: "普通历史空闲", entryId: "agy", status: "idle", archived: false, createdAt: at, updatedAt: at, lastActivityAt: at },
      ],
      pendingApprovals: [],
      touchedFilesByThread: {},
    });
    const node: store.NodeView = {
      config: { nodeId: "n1", label: "本机", baseUrl: "http://127.0.0.1:18940", token: "t", isLocal: true },
      status: "online",
      snapshot: snap,
    };
    const unreadKeys = new Set([JSON.stringify(["n1", "t-done"])]);
    const collected = collectCollapsedTrayThreads([node], {}, unreadKeys);
    expect(collected.map((c) => [c.thread.threadId, c.status])).toEqual([
      ["t-wait", "waiting_approval"],
      ["t-run", "running"],
      ["t-err", "error"],
      ["t-done", "completed"],
    ]);

    const prevNodes = store.useWorkbench.getState().nodes;
    store.useWorkbench.setState({ nodes: { n1: node } });
    const openThread = vi.fn();
    try {
      await render(h(CollapsedThreadTray, { openThread, unreadKeys }));
      await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="collapsed-thread-tray-toggle"]')!.click());
      const list = host.querySelector('[data-testid="collapsed-thread-tray-list"]')!;
      expect(list.className).toContain("w-11");
      expect(list.className).toContain("z-50");
      const items = [...list.querySelectorAll('[data-testid="collapsed-tray-item"]')];
      expect(items).toHaveLength(4);
      await act(async () => (items[0] as HTMLButtonElement).click());
      expect(openThread).toHaveBeenCalledWith("n1", "t-wait");
    } finally {
      store.useWorkbench.setState({ nodes: prevNodes });
    }
  });

  it("FloatingActionCard shows concentric quota rings / 上下文占用 / 输出速率 and draggable collapsed pill", async () => {
    const items: TranscriptItem[] = [
      { type: "user", threadId: "t1", itemId: "u1", text: "hi", createdAt: at },
      {
        type: "assistant",
        threadId: "t1",
        itemId: "a1",
        text: "done",
        status: "completed",
        createdAt: at,
        durationMs: 2000,
        turnUsage: {
          usageStatus: "measured",
          inputTokens: 100,
          outputTokens: 200,
          totalTokens: 300,
          durationMs: 2000,
          estimatedUsd: null,
        } as never,
      },
    ];
    await render(
      h(
        RightPanelContext.Provider,
        { value: { open: false, toggle: vi.fn(), rightMode: "files", openRightMode: vi.fn(), filesAvailable: true } },
        h(FloatingActionCard, {
          threadInfo: {
            touchedFiles: 3,
            onlineNodeCount: 2,
            totalNodeCount: 2,
            threadId: "t1",
            usageUsed: 67_000,
            usageSize: 100_000,
            items,
          },
        }),
      ),
    );
    const card = host.querySelector('[data-testid="floating-action-card"]')!;
    expect(card.querySelector('[data-testid="floating-quota-rings"]')).toBeTruthy();
    expect(card.textContent).toContain("实时额度");
    expect(card.textContent).toContain("上下文占用");
    expect(card.textContent).toContain("输出速率");
    expect(card.textContent).toContain("67%");
    expect(card.textContent).toContain("100 tok/s");
    expect(card.textContent).not.toContain("本轮改动");
    expect(card.textContent).not.toContain("在线机器");
    expect(card.textContent).not.toContain("活跃与看板");
    expect(card.textContent).not.toContain("当前对话");

    // Concentric quota slice extraction: dual windows vs single window
    const dualSlices = extractQuotaRingSlices({
      id: "claude",
      kind: "claude",
      name: "Claude",
      health: "ok",
      remainingPct: 92,
      pools: [],
      accounts: [],
      summaryWindows: [
        { id: "five_hour", label: "5 小时", leftPct: 96, resetExpired: false },
        { id: "seven_day", label: "7 天", leftPct: 92, resetExpired: false },
      ],
    });
    expect(dualSlices).toHaveLength(2);
    expect(dualSlices.map((s) => s.pct)).toEqual([96, 92]);

    const singleSlices = extractQuotaRingSlices({
      id: "warp",
      kind: "lenny",
      name: "Warp",
      health: "ok",
      remainingPct: 99,
      pools: [],
      accounts: [],
      summaryWindows: [{ id: "credits", label: "模型额度", leftPct: 99, resetExpired: false }],
    });
    expect(singleSlices).toHaveLength(1);
    expect(singleSlices[0].pct).toBe(99);

    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="floating-card-collapse-btn"]')!.click());
    const pill = host.querySelector<HTMLElement>('[data-testid="floating-action-card"]')!;
    expect(pill.dataset.floatingState).toBe("collapsed");
    expect(pill.dataset.draggable).toBe("true");
  });

  it("ChatComposer renders attachment button immediately to the left of tools when leadingTools is provided", async () => {
    await render(
      h(ChatComposer, {
        value: "",
        onChange: vi.fn(),
        onSend: vi.fn(),
        canSend: false,
        onImages: vi.fn(),
        leadingTools: h("button", { type: "button", "data-testid": "lead-btn" }, "权限"),
        tools: h("button", { type: "button", "data-testid": "model-btn" }, "模型"),
      }),
    );
    const buttons = [...host.querySelectorAll('[data-testid="composer-toolbar"] button')];
    const leadIdx = buttons.findIndex((b) => b.getAttribute("data-testid") === "lead-btn");
    const attachIdx = buttons.findIndex((b) => b.getAttribute("aria-label") === "添加文件或图片");
    const modelIdx = buttons.findIndex((b) => b.getAttribute("data-testid") === "model-btn");
    expect(leadIdx).toBeGreaterThanOrEqual(0);
    expect(attachIdx).toBe(leadIdx + 1);
    expect(modelIdx).toBe(attachIdx + 1);
  });

  it("TurnScrubber renders for >=1 user messages with fixed-size hover preview card", async () => {
    const scroll = createRef<HTMLDivElement>();
    const items: TranscriptItem[] = [
      { type: "user", threadId: "t1", itemId: "u1", text: "第一条提问内容", createdAt: at },
    ];
    await render(
      h(
        "div",
        {},
        h("div", { ref: scroll }, h(ChatTranscript, { items })),
        h(TurnScrubber, { items, scroll }),
      ),
    );
    const nav = host.querySelector('[data-testid="turn-scrubber"]');
    expect(nav).toBeTruthy();
    const btn = nav!.querySelector("button")!;
    await act(async () => {
      btn.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      btn.focus();
    });
    const preview = host.querySelector('[data-testid="turn-scrubber-preview"]')!;
    expect(preview).toBeTruthy();
    expect(preview.className).toContain("w-72");
    expect(preview.className).toContain("h-28");
    expect(preview.textContent).toContain("第一条提问内容");
  });

  it("ChatTranscript omits timestamps on intermediate AI messages and aligns clean footer with Copy/Fork on final reply", async () => {
    const items: TranscriptItem[] = [
      { type: "user", threadId: "t1", itemId: "u1", text: "修一下 bug", createdAt: at },
      { type: "assistant", threadId: "t1", itemId: "a-mid", text: "先查一下源码", status: "completed", createdAt: at, durationMs: 5000 },
      { type: "tool_call", threadId: "t1", itemId: "tc1", toolCallId: "c1", title: "读取文件", status: "completed", createdAt: at },
      {
        type: "assistant",
        threadId: "t1",
        itemId: "a-final",
        text: "已经修好了",
        status: "completed",
        createdAt: at,
        durationMs: 1_177_000,
        routeAttribution: { source: "devin", accessMode: "official-cli", cliVersion: "3000.16.11", account: null, alias: null, why: null },
        turnUsage: {
          usageStatus: "measured",
          totalTokens: 5_400_000,
          durationMs: 1_177_000,
          estimatedUsd: 1.2,
        } as never,
      },
    ];
    await render(h(ChatTranscript, { items, onFork: vi.fn() }));
    const midEl = host.querySelector('[data-item-id="a-mid"]')!;
    const finalEl = host.querySelector('[data-item-id="a-final"]')!;
    expect(midEl.querySelector('[data-testid="reply-footer-meta"]')).toBeNull();
    const footerMeta = finalEl.querySelector('[data-testid="reply-footer-meta"]')!;
    expect(footerMeta).toBeTruthy();
    expect(footerMeta.textContent).toBe(`${formatFooterDateTime(at)} · 19m 37s · 5.4M Token`);
    expect(footerMeta.textContent).not.toContain("用时");
    expect(footerMeta.textContent).not.toContain("Devin");
    const footerRow = finalEl.querySelector('[data-testid="assistant-footer-row"]')!;
    expect(footerRow.querySelector('[data-testid="reply-footer-meta"]')).toBeTruthy();
    expect(footerRow.querySelector('[aria-label="复制全文"]')).toBeTruthy();
    expect(footerRow.querySelector('[aria-label="从此处分叉"]')).toBeTruthy();
    // Process summary does not inject intermediate duration
    const processEl = host.querySelector("[data-chat-process]")!;
    expect(processEl.textContent).toContain("已处理 · 1 步");

    // Standalone RouteMetadata preserves detailed diagnostics in tooltip
    await render(
      h(RouteMetadata, {
        createdAt: at,
        durationMs: 1_177_000,
        status: "completed",
        usage: { usageStatus: "measured", totalTokens: 5_400_000, durationMs: 1_177_000, estimatedUsd: 1.2 } as never,
      }),
    );
    const p = host.querySelector("p")!;
    expect(p.textContent).toBe(`${formatFooterDateTime(at)} · 19m 37s · 5.4M Token`);
    expect(p.title).toContain("5,400,000 Token");
  });
});

it("keeps thoughts, manual approvals, failures and the final response visible around grouped auto approvals", async () => {
  const base = { threadId:"tg", createdAt: at };
  const permission = { ...base, title:"运行检查", kind:"execute", rawInput:{command:"pnpm test"}, options:[{optionId:"allow",kind:"allow_once",name:"执行"}] };
  const pending = { ...permission, approvalId:"p" };
  const items: TranscriptItem[] = [
    {...base, type:"user", itemId:"u", text:"检查结果"},
    {...base, type:"thought", itemId:"h", text:"核对输出"},
    {...base, type:"approval", itemId:"a", approval:{...permission,approvalId:"a"}, decidedBy:"mode", decidedPermissionMode:"bypass", optionId:"allow"},
    {...base, type:"tool_call", itemId:"t", toolCallId:"t", title:"检查", status:"in_progress"},
  ];
  await render(h(ChatTranscript, {items}));
  const details = host.querySelector<HTMLDetailsElement>("details[data-chat-process]")!;
  expect(details.textContent).toContain("正在执行 · 检查");
  expect(details.textContent).toContain("pnpm test");
  expect(details.querySelectorAll('[data-approval-id="a"]')).toHaveLength(1);
  expect(host.querySelector('section[data-approval-id="a"]')).toBeNull();
  details.open = true;
  const finished: TranscriptItem[] = [
    ...items.slice(0,3),
    {...base,type:"tool_call",itemId:"t",toolCallId:"t",title:"检查",status:"failed",rawOutput:{stderr:"检查失败原因"}},
    {...base,type:"approval",itemId:"p",approval:pending},
    {...base,type:"assistant",itemId:"answer",text:"等待操作",status:"completed"},
  ];
  await render(h(ChatTranscript, {items:finished,pending:[pending]}));
  expect(host.querySelector<HTMLDetailsElement>("details[data-chat-process]")?.open).toBe(true);
  expect(host.querySelector('[data-failed-step="t"]')?.textContent).toContain("检查失败原因");
  expect(host.querySelector('section[data-approval-id="p"]')?.textContent).toContain("需要你允许");
  expect(host.querySelector('[data-item-id="answer"]')?.textContent).not.toContain("pnpm test");
  expect(host.textContent).toContain("核对输出");
  await render(h(ChatTranscript, {key:"replay",items:structuredClone(finished),pending:[pending]}));
  expect(host.querySelectorAll('[data-approval-id="a"]')).toHaveLength(1);
  expect(host.querySelector('section[data-approval-id="p"]')).toBeTruthy();
});
