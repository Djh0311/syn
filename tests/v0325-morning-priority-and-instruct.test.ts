import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { fixture } from "./kernelFixture";
import { AlertStateStore } from "../src/kernel/alerts/alertStateStore";
import { IndexDb } from "../src/kernel/db";
import { listReworkEvolution } from "../src/kernel/evolution/reworkEvolution";
import {
  localDay,
  readMorningDecisionReceipts,
  readMorningDecisionsLedgerDoc,
  updateReceiptFollowUp,
} from "../src/kernel/memory/decisionCoordinator";
import { LedgerStore } from "../src/kernel/memory/ledger";
import { MarkdownStore } from "../src/kernel/memory/markdownStore";
import {
  handleMorningInstruct,
  handleMorningInstructBatch,
  isHighRiskInstruction,
  parseBatchInstructionSegments,
  parseMorningInstructionIntent,
} from "../src/kernel/memory/morningInstructionRouter";
import {
  buildMorningPriorityHints,
  postProcessCompanionPriority,
} from "../src/kernel/memory/morningPriorityClassifier";
import {
  DEFAULT_MORNING_CARD_RULES,
  DEFAULT_MORNING_EDITOR_PROMPT,
  DEFAULT_MORNING_PROJECT_BRIEF_PROMPT,
  MORNING_SCHEMA_CONTRACT_BLOCK,
} from "../src/kernel/memory/morningPromptStore";
import { MorningService } from "../src/kernel/memory/morningReport";
import type { KernelContext } from "../src/kernel/modules/context";
import { resolveRouterGavelDecision } from "../src/kernel/modules/routerGavel";
import {
  MorningCompanion,
  MorningCompanionDecision,
  type MorningCompanionHighlight,
  type MorningShelvedItem,
} from "../src/shared/contracts/morningCompanion";
import type { ThreadRecord, TranscriptItem } from "../src/shared/protocol";

const DAY = "2026-12-30";
const NOW_MS = Date.parse(`${DAY}T08:00:00+08:00`);

function shiftIsoDay(isoDay: string, deltaDays: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDay);
  if (!m) throw new Error(`Invalid ISO day: ${isoDay}`);
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + deltaDays)).toISOString().slice(0, 10);
}

const TODAY = localDay(new Date());
const YESTERDAY = shiftIsoDay(TODAY, -1);
const LEGACY_PAST_DAY = shiftIsoDay(TODAY, -10);

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeRel(root: string, relPath: string, content: string): string {
  const full = path.join(root, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
  return full;
}

function makeDecision(
  partial: Partial<MorningCompanionDecision> & {
    decisionId: string;
    title: string;
    summary: string;
    projectName?: string;
    projectId?: string;
    projectCardPath?: string | null;
  },
): MorningCompanionDecision {
  const { projectName = "视频工坊", projectId, projectCardPath, ...rest } = partial;
  return MorningCompanionDecision.parse({
    category: "direction",
    options: [],
    locator: {
      projectName,
      ...(projectId ? { projectId } : {}),
      ...(projectCardPath !== undefined ? { projectCardPath } : { projectCardPath: `项目卡-${projectName}.md` }),
    },
    ...rest,
  });
}

function makeCompanion(
  date: string,
  overrides: Partial<MorningCompanion> & { featuredDecisions: MorningCompanionDecision[] },
): MorningCompanion {
  return MorningCompanion.parse({
    schemaVersion: 1,
    date,
    finalizedAt: `${date}T08:00:00+08:00`,
    editorModel: "mock-editor",
    highlights: [],
    missingSources: [],
    projectBriefCount: 1,
    ...overrides,
  });
}

function makeThread(
  threadId: string,
  projectId: string,
  updatedAt: string,
  originKind: ThreadRecord["originKind"] = "user",
): ThreadRecord {
  return {
    threadId,
    projectId,
    entryId: "mock",
    title: `线程 ${threadId}`,
    status: "idle",
    originKind,
    archived: false,
    queuedCount: 0,
    createdAt: updatedAt,
    updatedAt,
    lastActivityAt: updatedAt,
  };
}

function createRealMorningSeam(options?: {
  day?: string;
  companion?: MorningCompanion | Record<string, unknown>;
  markdown?: string;
  overviewMd?: string;
  projectCards?: Record<string, string>;
  withDedicatedBotForProject?: "video" | "orders" | "both";
  withWorkspaceResolver?: boolean;
  flushPending?: () => Promise<{ status: string; detail?: string; paths?: string[]; at?: string; commitSha?: string | null; usedTailscale?: boolean }>;
}) {
  const day = options?.day ?? TODAY;
  const root = makeTempDir("syn-v0325-morning-seam-");
  const dataDir = path.join(root, "data");
  const kbDir = path.join(root, "kb");
  const wsVideo = path.join(root, "ws-video");
  const wsOrders = path.join(root, "ws-orders");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(kbDir, { recursive: true });
  fs.mkdirSync(wsVideo, { recursive: true });
  fs.mkdirSync(wsOrders, { recursive: true });

  const overviewMd =
    options?.overviewMd ??
    [
      "# 总览",
      "",
      "## 在跑",
      "### 视频工坊",
      "- 等他定：1) 确认样片字幕位置；2) 确认首批片头音乐风格",
      "### 订单调度台",
      "- 等他定：核对接口限流阈值",
      "",
      "## 结束",
      "",
    ].join("\n");
  writeRel(kbDir, "总览.md", overviewMd);

  const cards = options?.projectCards ?? {
    "项目卡-视频工坊.md": "# 视频工坊\n\n## 关键决定\n",
    "项目卡-订单调度台.md": "# 订单调度台\n\n## 关键决定\n",
    "项目卡-旧版工具箱.md": "# 旧版工具箱\n\n## 关键决定\n",
  };
  for (const [rel, body] of Object.entries(cards)) {
    writeRel(kbDir, rel, body);
  }

  writeRel(kbDir, `晨报/${day}.md`, options?.markdown ?? `# ${day} 每日晨报\n\n## 今日真需出面\n今天有待办需拍板。\n`);
  if (options?.companion) {
    writeRel(kbDir, `晨报/${day}.companion.json`, JSON.stringify(options.companion, null, 2));
  }

  const db = new IndexDb(dataDir);
  onTestFinished(() => db.sql.close());
  const project = db.createProject("local", "视频工坊", wsVideo);
  const ordersProject = db.createProject("local", "订单调度台", wsOrders);

  const memory = new MarkdownStore(dataDir, kbDir);
  if (options?.flushPending) {
    (memory as unknown as { flushPending: typeof options.flushPending }).flushPending = options.flushPending;
  }
  const ledger = new LedgerStore(memory);
  const resolveWorkspaceDir = options?.withWorkspaceResolver
    ? (ref: { projectId?: string; projectName?: string }) => {
        if (ref.projectId === project.projectId || ref.projectName === "视频工坊") return wsVideo;
        if (ref.projectId === ordersProject.projectId || ref.projectName === "订单调度台") return wsOrders;
        return undefined;
      }
    : undefined;
  const morning = new MorningService(memory, ledger, resolveWorkspaceDir);

  const sendBotMessage = vi.fn().mockResolvedValue({
    runId: "run-1",
    thread: { threadId: "th-bot-1" },
  });
  const publishMemory = vi.fn();
  const botsList: Array<Record<string, unknown>> = [];
  if (options?.withDedicatedBotForProject === "video" || options?.withDedicatedBotForProject === "both") {
    botsList.push({
      botId: "bot-video-assistant",
      name: "视频工坊项目助手",
      projectId: project.projectId,
      entryId: "mock",
      mode: "persistent",
      isProjectAssistant: true,
      archived: false,
      enabled: true,
      createdAt: `${day}T00:00:00+08:00`,
      updatedAt: `${day}T00:00:00+08:00`,
    });
  }
  if (options?.withDedicatedBotForProject === "orders" || options?.withDedicatedBotForProject === "both") {
    botsList.push({
      botId: "bot-orders-assistant",
      name: "订单调度台项目助手",
      projectId: ordersProject.projectId,
      entryId: "mock",
      mode: "persistent",
      isProjectAssistant: true,
      archived: false,
      enabled: true,
      createdAt: `${day}T00:00:00+08:00`,
      updatedAt: `${day}T00:00:00+08:00`,
    });
  }

  const enginePending = vi.fn().mockReturnValue([]);
  const enginePendingQuestion = vi.fn().mockReturnValue(undefined);
  const engineResolve = vi.fn().mockReturnValue({ ok: true });
  const engineAnswerQuestion = vi.fn().mockResolvedValue({ ok: true });
  const acpResolveApproval = vi.fn();

  const ctx = {
    dir: dataDir,
    db,
    memory,
    ledger,
    publishMemory,
    machine: { machineId: "local", displayName: "Local", hostname: "local-host", osKind: "linux" },
    nodeConfigs: () => [],
    nodeStatus: async () => ({ nodes: [] }),
    bots: {
      list: () => botsList,
      sendMessage: sendBotMessage,
    },
    engine: {
      pending: enginePending,
      pendingQuestion: enginePendingQuestion,
      resolve: engineResolve,
      answerQuestion: engineAnswerQuestion,
    },
    acp: {
      answer: vi.fn(),
      resolveApproval: acpResolveApproval,
    },
  } as unknown as KernelContext;

  return {
    root,
    dataDir,
    kbDir,
    wsVideo,
    wsOrders,
    db,
    memory,
    ledger,
    morning,
    ctx,
    project,
    ordersProject,
    sendBotMessage,
    publishMemory,
    enginePending,
    engineResolve,
    acpResolveApproval,
  };
}

describe("V1 晨报 5 档优先级预分类、自动沉底与默认提示词", () => {
  it("P1 昨晚交办/夜间交付永远排在 P2 过去 24h 新突发急事前面", () => {
    const p2Urgent = makeDecision({
      decisionId: "d-p2-urgent",
      priorityTier: "p2",
      projectName: "订单调度台",
      title: "接口配额突降告警，今日截止前需处理",
      summary: "过去 24 小时新突发算力归零告警，临近今日截止。",
    });
    const p1Delivery = makeDecision({
      decisionId: "d-p1-night",
      priorityTier: "p1",
      category: "accept_artifact",
      projectName: "视频工坊",
      title: "昨晚交办的样片已出炉待亲审",
      summary: "夜间批量渲染已完成，请确认字幕位置。",
      locator: {
        projectName: "视频工坊",
        projectCardPath: "项目卡-视频工坊.md",
        artifactRelPath: "成品/sample-v2.mp4",
        artifactVersion: "v2",
      },
    });
    const p2Inferred = makeDecision({
      decisionId: "d-p2-inferred",
      projectName: "客服工单",
      title: "临近超时的客户退款急事",
      summary: "有一笔售后退款将在今天截止前超时。",
    });
    const p1Inferred = makeDecision({
      decisionId: "d-p1-inferred",
      projectName: "视频工坊",
      title: "昨晚交办的片头方案已交付",
      summary: "昨晚交代的两版片头已完工待验收。",
    });

    const raw = makeCompanion(DAY, {
      featuredDecisions: [p2Urgent, p2Inferred, p1Delivery, p1Inferred],
    });
    const processed = postProcessCompanionPriority({
      companion: raw,
      day: DAY,
      nowMs: NOW_MS,
    });

    const ids = processed.featuredDecisions.map((d) => d.decisionId);
    const tiers = processed.featuredDecisions.map((d) => d.priorityTier);
    expect(ids).toEqual(["d-p1-night", "d-p1-inferred", "d-p2-urgent", "d-p2-inferred"]);
    expect(tiers).toEqual(["p1", "p1", "p2", "p2"]);
    expect(processed.featuredDecisions[0]?.extraLink).toEqual({
      label: "打开交付原件",
      path: "成品/sample-v2.mp4",
    });
  });

  it("连续 >=3 天未理项（同 ID 连续 3 天 + 改名换 decisionId 但项目 6 天无互动且前日有未决）自动沉底至 shelvedItems", () => {
    const sameIdStale = makeDecision({
      decisionId: "stale-same-id",
      projectName: "数据看板",
      title: "确认旧报表导出列顺序",
      summary: "等待确认报表导出字段顺序。",
      updatedAt: "2026-12-26T08:00:00+08:00",
    });
    const renamedCarryover = makeDecision({
      decisionId: "brand-new-id-day30",
      projectId: "proj-toolbox",
      projectName: "旧版工具箱",
      title: "换了新标题的历史配置整理",
      summary: "仍等待老板确认配置策略。",
      updatedAt: "2026-12-29T18:00:00+08:00",
    });
    const freshP1 = makeDecision({
      decisionId: "fresh-p1",
      priorityTier: "p1",
      projectName: "视频工坊",
      title: "昨晚交办的新分镜已产出",
      summary: "昨晚交代的分镜脚本已完工。",
      updatedAt: "2026-12-30T02:00:00+08:00",
    });

    const prevDay1 = makeCompanion("2026-12-29", {
      featuredDecisions: [
        makeDecision({ decisionId: "stale-same-id", projectName: "数据看板", title: "确认旧报表导出列顺序", summary: "待定" }),
        makeDecision({ decisionId: "old-id-29", projectId: "proj-toolbox", projectName: "旧版工具箱", title: "历史配置待定 A", summary: "待定" }),
      ],
    });
    const prevDay2 = makeCompanion("2026-12-28", {
      featuredDecisions: [
        makeDecision({ decisionId: "stale-same-id", projectName: "数据看板", title: "确认旧报表导出列顺序", summary: "待定" }),
        makeDecision({ decisionId: "old-id-28", projectId: "proj-toolbox", projectName: "旧版工具箱", title: "历史配置待定 B", summary: "待定" }),
      ],
    });
    const prevDay3 = makeCompanion("2026-12-27", {
      featuredDecisions: [
        makeDecision({ decisionId: "stale-same-id", projectName: "数据看板", title: "确认旧报表导出列顺序", summary: "待定" }),
      ],
    });

    const sixDaysAgoIso = new Date(NOW_MS - 6 * 86_400_000).toISOString();
    const toolboxThread = makeThread("th-toolbox-1", "proj-toolbox", sixDaysAgoIso, "user");
    const humanItem: TranscriptItem = {
      itemId: "item-human-old",
      threadId: "th-toolbox-1",
      type: "user",
      text: "先放着回头看",
      createdAt: sixDaysAgoIso,
    };

    const processed = postProcessCompanionPriority({
      companion: makeCompanion(DAY, { featuredDecisions: [sameIdStale, renamedCarryover, freshP1] }),
      day: DAY,
      nowMs: NOW_MS,
      previousCompanions: [prevDay1, prevDay2, prevDay3],
      projects: [{ projectId: "proj-toolbox", name: "旧版工具箱" }],
      threads: [toolboxThread],
      readThreadItems: (tid) => (tid === "th-toolbox-1" ? [humanItem] : []),
    });

    expect(processed.featuredDecisions.map((d) => d.decisionId)).toEqual(["fresh-p1"]);
    const shelvedIds = (processed.shelvedItems ?? []).map((s) => s.decisionId ?? s.id);
    expect(shelvedIds).toContain("stale-same-id");
    expect(shelvedIds).toContain("brand-new-id-day30");

    const renamedShelved = processed.shelvedItems!.find((s) => s.decisionId === "brand-new-id-day30");
    expect(renamedShelved?.inactiveDays).toBeGreaterThanOrEqual(6);
    expect(renamedShelved?.predictedInstruction).toBeTruthy();
    expect(renamedShelved?.advice).toBeTruthy();
  });

  it("P1-04 沉底 4 大反例 + 显式多日时长（146 小时/超 6 天）+ LLM shelvedItems 已决/静默过滤", () => {
    const twoHoursAgoIso = new Date(NOW_MS - 2 * 3600_000).toISOString();
    const sixDaysAgoIso = new Date(NOW_MS - 6 * 86_400_000).toISOString();

    // 反例 1：连续 3 天但老板 2 小时前刚发言 → 绝不沉底（保留活跃）
    const reengagedItem = makeDecision({
      decisionId: "reengaged-3d",
      projectId: "proj-reengaged",
      projectName: "活跃视频线",
      title: "片头节奏最终确认",
      summary: "等待继续推进。",
      updatedAt: "2026-12-27T08:00:00+08:00",
    });

    // 反例 2：老项目 6 天未理，但新编号首次出现 1 小时退款截止 → 绝不沉底（进 P2）
    const newUrgentInOldProject = makeDecision({
      decisionId: "new-refund-urgent-01",
      projectId: "proj-old-6d",
      projectName: "老项目六天未理",
      title: "新售后退款工单，仅剩 1 小时截止",
      summary: "客户刚刚发起新退款申诉，距离自动超时只剩 1 小时。",
      updatedAt: twoHoursAgoIso,
    });

    // 反例 3：老问题写明「连续断单，无新恶化」→ 沉底 P5（处理否定语义）
    const noWorseningOld = makeDecision({
      decisionId: "old-continuous-no-worsening",
      projectName: "老渠道监控",
      title: "老渠道连续断单，无新恶化",
      summary: "已持续 4 天连续断单，无新恶化迹象。",
      updatedAt: "2026-12-26T08:00:00+08:00",
    });

    // 反例 4：原标 p5_shelved（且 staleArchived:true）但最新出现「突然断单」→ 拉回 P2
    const revivedFromShelved = makeDecision({
      decisionId: "revived-sudden-drop",
      priorityTier: "p5_shelved",
      staleArchived: true,
      projectName: "主支付通道",
      title: "主通道昨夜突然断单告警",
      summary: "原本沉底观察的通道过去 24 小时突然断单，需立刻介入。",
      updatedAt: twoHoursAgoIso,
    });

    // 显式多日时长：「已静默断流约 146 小时（超 6 天），无新恶化」→ 沉底 P5 且 inactiveDays >= 6
    const explicit146h = makeDecision({
      decisionId: "explicit-146h-silent",
      projectName: "边缘采集器",
      title: "边缘节点数据回传停滞",
      summary: "已静默断流约 146 小时（超 6 天），无新恶化。",
      updatedAt: twoHoursAgoIso,
    });

    // LLM 直接写入 shelvedItems 的已决/已静默/已有回执项必须被过滤清除
    const llmShelved: MorningShelvedItem[] = [
      {
        id: "llm-answered-1",
        decisionId: "llm-answered-1",
        projectName: "旧工具",
        title: "已解决的历史项",
        summary: "已答复",
        inactiveDays: 5,
      },
      {
        id: "llm-snoozed-1",
        decisionId: "llm-snoozed-1",
        projectName: "旧工具",
        title: "已静默的历史项",
        summary: "已暂缓",
        inactiveDays: 5,
      },
      {
        id: "llm-receipted-1",
        decisionId: "llm-receipted-1",
        projectName: "旧工具",
        title: "已有回执的历史项",
        summary: "已有回执",
        inactiveDays: 4,
      },
      {
        id: "llm-valid-shelved",
        decisionId: "llm-valid-shelved",
        projectName: "旧工具",
        title: "真实仍待沉底项",
        summary: "未解决未静默",
        inactiveDays: 4,
      },
    ];

    const prev1 = makeCompanion("2026-12-29", {
      featuredDecisions: [
        makeDecision({ decisionId: "reengaged-3d", projectId: "proj-reengaged", projectName: "活跃视频线", title: "片头节奏最终确认", summary: "待定" }),
        makeDecision({ decisionId: "old-issue-29", projectId: "proj-old-6d", projectName: "老项目六天未理", title: "旧配置待定", summary: "待定" }),
      ],
    });
    const prev2 = makeCompanion("2026-12-28", {
      featuredDecisions: [
        makeDecision({ decisionId: "reengaged-3d", projectId: "proj-reengaged", projectName: "活跃视频线", title: "片头节奏最终确认", summary: "待定" }),
        makeDecision({ decisionId: "old-issue-28", projectId: "proj-old-6d", projectName: "老项目六天未理", title: "旧配置待定", summary: "待定" }),
      ],
    });
    const prev3 = makeCompanion("2026-12-27", {
      featuredDecisions: [
        makeDecision({ decisionId: "reengaged-3d", projectId: "proj-reengaged", projectName: "活跃视频线", title: "片头节奏最终确认", summary: "待定" }),
      ],
    });

    const thReengaged = makeThread("th-reengaged", "proj-reengaged", twoHoursAgoIso, "user");
    const thOld6d = makeThread("th-old6d", "proj-old-6d", sixDaysAgoIso, "user");

    const processed = postProcessCompanionPriority({
      companion: makeCompanion(DAY, {
        featuredDecisions: [reengagedItem, newUrgentInOldProject, noWorseningOld, revivedFromShelved, explicit146h],
        shelvedItems: llmShelved,
      }),
      day: DAY,
      nowMs: NOW_MS,
      previousCompanions: [prev1, prev2, prev3],
      pendingDecisionStreaks: [
        { id: "reengaged-3d", projectName: "活跃视频线", title: "片头节奏最终确认", streak: 3 },
        { id: "old-continuous-no-worsening", projectName: "老渠道监控", title: "老渠道连续断单", streak: 4 },
      ],
      projects: [
        { projectId: "proj-reengaged", name: "活跃视频线" },
        { projectId: "proj-old-6d", name: "老项目六天未理" },
      ],
      threads: [thReengaged, thOld6d],
      readThreadItems: (tid) => {
        if (tid === "th-reengaged") {
          return [{ itemId: "it-recent", threadId: tid, type: "user", text: "刚看了一下，今晚继续推进", createdAt: twoHoursAgoIso }];
        }
        if (tid === "th-old6d") {
          return [{ itemId: "it-old", threadId: tid, type: "user", text: "先搁着", createdAt: sixDaysAgoIso }];
        }
        return [];
      },
      answeredIds: new Set(["llm-answered-1"]),
      snoozedIds: new Set(["llm-snoozed-1"]),
      decisionReceipts: {
        "llm-receipted-1": {
          decisionId: "llm-receipted-1",
          status: "decided",
          decisionText: "已决定",
          decidedAt: twoHoursAgoIso,
        },
      },
    });

    const activeIds = processed.featuredDecisions.map((d) => d.decisionId);
    const shelvedIds = (processed.shelvedItems ?? []).map((s) => s.decisionId ?? s.id);

    // 反例 1、2、4 保留活跃，且 2、4 进 P2
    expect(activeIds).toContain("reengaged-3d");
    expect(activeIds).toContain("new-refund-urgent-01");
    expect(activeIds).toContain("revived-sudden-drop");
    expect(processed.featuredDecisions.find((d) => d.decisionId === "new-refund-urgent-01")?.priorityTier).toBe("p2");
    expect(processed.featuredDecisions.find((d) => d.decisionId === "revived-sudden-drop")?.priorityTier).toBe("p2");
    expect(processed.featuredDecisions.find((d) => d.decisionId === "revived-sudden-drop")?.staleArchived).not.toBe(true);

    // 反例 3 与 146 小时显式停滞沉底至 P5
    expect(activeIds).not.toContain("old-continuous-no-worsening");
    expect(activeIds).not.toContain("explicit-146h-silent");
    expect(shelvedIds).toContain("old-continuous-no-worsening");
    expect(shelvedIds).toContain("explicit-146h-silent");
    const explicitShelved = processed.shelvedItems!.find((s) => s.decisionId === "explicit-146h-silent");
    expect(explicitShelved?.inactiveDays).toBeGreaterThanOrEqual(6);

    // LLM shelvedItems 中的已决/已静默/已有回执项被过滤清除，仅保留有效项
    expect(shelvedIds).not.toContain("llm-answered-1");
    expect(shelvedIds).not.toContain("llm-snoozed-1");
    expect(shelvedIds).not.toContain("llm-receipted-1");
    expect(shelvedIds).toContain("llm-valid-shelved");
  });

  it("连续 3 天未理项若近 24h 有实质新恶化信号，不误沉底且留在 P2", () => {
    const worsening = makeDecision({
      decisionId: "worsening-item",
      projectName: "订单调度台",
      title: "订单队列积压持续，昨夜突然断单并算力归零",
      summary: "过去 24 小时新恶化：接口突然断单，余额归零，今日截止前须处理。",
      updatedAt: "2026-12-30T03:30:00+08:00",
    });

    const processed = postProcessCompanionPriority({
      companion: makeCompanion(DAY, { featuredDecisions: [worsening] }),
      day: DAY,
      nowMs: NOW_MS,
      pendingDecisionStreaks: [
        { id: "worsening-item", projectName: "订单调度台", title: "订单队列积压", streak: 4 },
      ],
    });

    expect(processed.featuredDecisions.map((d) => d.decisionId)).toEqual(["worsening-item"]);
    expect(processed.featuredDecisions[0]?.priorityTier).toBe("p2");
    expect(processed.shelvedItems ?? []).toHaveLength(0);
  });

  it("P1-04 & P2-6 R2 回归：子句级新恶化拉回 P2 + 模型 shelvedItems 失源过滤与 24h 新急事升回 P2 + 周一 evo: 留在 P5 不升 P2", () => {
    const mondayDay = "2026-12-28";
    const mondayNowMs = Date.parse(`${mondayDay}T08:00:00+08:00`);
    const oneHourAgoIso = new Date(mondayNowMs - 3600_000).toISOString();

    // 1. 「昨晚无新恶化，今天突然断单」按子句判定拉回 P2（绝不沉底）
    const clauseWorsening = makeDecision({
      decisionId: "clause-worsening-1",
      priorityTier: "p5_shelved",
      staleArchived: true,
      projectName: "订单调度台",
      title: "主渠道订单波动",
      summary: "昨晚无新恶化，今天突然断单，需立刻介入处理。",
      updatedAt: oneHourAgoIso,
    });

    // 2. 周一 evo: 自进化候选留在 P5（shelvedItems），绝不升回 P2（P2-6）
    const mondayEvo = makeDecision({
      decisionId: "evo:subtitle-layout-rule",
      priorityTier: "p2",
      projectName: "视频工坊",
      title: "周一自进化：固化字幕避让底栏规范",
      summary: "连续返工触发自进化候选，周一集中审阅。",
      updatedAt: oneHourAgoIso,
    });

    // 3. 模型直接写入 shelvedItems 的失源项被过滤 + 近 24h 新急事升回 P2
    const llmShelved: MorningShelvedItem[] = [
      {
        id: "shelved-missing-src",
        decisionId: "shelved-missing-src",
        projectId: "proj-offline-bot",
        projectName: "离线项目助手",
        title: "失源项目历史待办",
        summary: "项目助手离线未回报。",
        inactiveDays: 5,
      },
      {
        id: "shelved-remote-missing",
        decisionId: "shelved-remote-missing",
        projectName: "边缘节点任务",
        title: "失源远端节点旧项",
        summary: "节点离线。",
        inactiveDays: 4,
        locator: { projectName: "边缘节点任务", nodeId: "node-offline-1" },
      },
      {
        id: "shelved-24h-urgent",
        decisionId: "shelved-24h-urgent",
        projectName: "主支付通道",
        title: "主通道突然断单告警",
        summary: "过去 24 小时突然断单且余额归零，需立即处置。",
        inactiveDays: 4,
        updatedAt: oneHourAgoIso,
      },
      {
        id: "shelved-normal-keep",
        decisionId: "shelved-normal-keep",
        projectName: "旧版工具箱",
        title: "常规沉底清理项",
        summary: "多日未动，无新变化。",
        inactiveDays: 5,
      },
    ];

    const processed = postProcessCompanionPriority({
      companion: makeCompanion(mondayDay, {
        featuredDecisions: [clauseWorsening, mondayEvo],
        shelvedItems: llmShelved,
        missingSources: [
          { sourceKind: "project_assistant", projectId: "proj-offline-bot", label: "离线项目助手", reason: "超时未回报" },
          { sourceKind: "remote_node", nodeId: "node-offline-1", label: "备用节点", reason: "离线" },
        ],
      }),
      day: mondayDay,
      nowMs: mondayNowMs,
      pendingDecisionStreaks: [
        { id: "clause-worsening-1", projectName: "订单调度台", title: "主渠道订单波动", streak: 4 },
      ],
    });

    const activeIds = processed.featuredDecisions.map((d) => d.decisionId);
    const shelvedIds = (processed.shelvedItems ?? []).map((s) => s.decisionId ?? s.id);

    // 子句判定「昨晚无新恶化，今天突然断单」拉回 P2
    expect(activeIds).toContain("clause-worsening-1");
    expect(processed.featuredDecisions.find((d) => d.decisionId === "clause-worsening-1")?.priorityTier).toBe("p2");
    expect(shelvedIds).not.toContain("clause-worsening-1");

    // 模型 shelvedItems 失源项被过滤，24h 新急事升回 P2，常规项保留
    expect(shelvedIds).not.toContain("shelved-missing-src");
    expect(activeIds).not.toContain("shelved-missing-src");
    expect(shelvedIds).not.toContain("shelved-remote-missing");
    expect(activeIds).not.toContain("shelved-remote-missing");
    expect(activeIds).toContain("shelved-24h-urgent");
    expect(processed.featuredDecisions.find((d) => d.decisionId === "shelved-24h-urgent")?.priorityTier).toBe("p2");
    expect(shelvedIds).not.toContain("shelved-24h-urgent");
    expect(shelvedIds).toContain("shelved-normal-keep");

    // 周一 evo: 留在 P5（shelvedItems）绝不升 P2
    expect(activeIds).not.toContain("evo:subtitle-layout-rule");
    expect(shelvedIds).toContain("evo:subtitle-layout-rule");
  });

  it("自动补齐 advice/predictedInstruction/leadSummary/opsAlerts，并规范化 highlights.sourceKind 与 targetProjects", () => {
    const d1 = makeDecision({
      decisionId: "auto-p1",
      priorityTier: "p1",
      category: "accept_artifact",
      projectName: "视频工坊",
      title: "昨晚交办的首版配音成片已交付",
      summary: "夜间流程已完成 3 条配音样片。",
    });
    const d2 = makeDecision({
      decisionId: "auto-p2",
      priorityTier: "p2",
      category: "authorize_once",
      projectName: "订单调度台",
      title: "紧急扩容审批（今日截止）",
      summary: "需确认临时扩容额度。",
      locator: {
        projectName: "订单调度台",
        approvalId: "appr-001",
      },
    });
    const highlights: MorningCompanionHighlight[] = [
      {
        id: "h-mine",
        section: "content_topic",
        title: "个人灵感：把分镜校验做成一键模板",
        summary: "来自我的想法随手记，可复用在多个内容产线。",
        targetProjects: ["视频工坊"],
      },
      {
        id: "h-radar",
        section: "opportunity",
        title: "情报雷达发现轻量化字幕对齐开源工具",
        summary: "GitHub 新发布命令行工具，适合缩短人工校对时间。",
        sourceUrl: "https://github.com/example/subtitle-align",
        targetProjects: ["视频工坊", "内容选题库"],
      },
      {
        id: "h-proj",
        section: "achievement",
        title: "库存盘点自动化回归全绿",
        summary: "本周 40 条校验规则全部通过。",
        locator: { projectName: "库存助手" },
      },
    ];

    const processed = postProcessCompanionPriority({
      companion: makeCompanion(DAY, {
        featuredDecisions: [d2, d1],
        highlights,
      }),
      day: DAY,
      nowMs: NOW_MS,
      opsAnomalies: {
        renewalAlerts: ["[yellow] 语音合成包月将在 3 天后续费"],
        activeAlerts: ["[error] 备用构建机离线超过 2 小时"],
        unresolvedNotifications: ["[warn] 昨日备份脚本有一条警告"],
      },
    });

    for (const d of processed.featuredDecisions) {
      expect(d.advice?.trim().length).toBeGreaterThan(0);
      expect(d.predictedInstruction?.trim().length).toBeGreaterThan(0);
    }
    expect(processed.highlights.map((h) => h.sourceKind)).toEqual(["mine", "radar", "project"]);
    expect(processed.highlights[0]?.targetProjects).toEqual(["视频工坊"]);
    expect(processed.highlights[1]?.targetProjects).toEqual(["视频工坊", "内容选题库"]);
    expect(processed.leadSummary?.trim().length).toBeGreaterThan(0);
    expect(processed.opsAlerts?.length).toBe(3);
    expect(processed.opsAlerts?.some((a) => a.label === "近期到期" && a.severity === "warn")).toBe(true);
    expect(processed.opsAlerts?.some((a) => a.label === "运维异常" && a.severity === "error")).toBe(true);
  });

  it("buildMorningPriorityHints 输出 P1/P2/P5 预分类线索，且默认提示词零私有泄露并包含 5 档与 predictedInstruction 契约", () => {
    const hints = buildMorningPriorityHints({
      day: DAY,
      nowMs: NOW_MS,
      briefs: [
        {
          projectId: "p-video",
          projectName: "视频工坊",
          status: "active",
          briefMarkdown: "昨晚交办的样片已交付，请亲审。",
          activityReasons: ["用户发言", "夜间交付"],
          longUserMessages: ["把字幕抬高两行"],
        } as never,
      ],
      pendingDecisionStreaks: [
        { id: "old-streak-1", projectName: "旧版工具箱", title: "历史配置待确认", streak: 5 },
      ],
      opsAnomalies: {
        renewalAlerts: [],
        activeAlerts: ["[critical] 调度队列突发故障"],
        unresolvedNotifications: [],
      },
    });

    expect(hints).toContain("[P1候选] 视频工坊");
    expect(hints).toContain("[P2候选·告警]");
    expect(hints).toContain("[P5沉底候选] decisionId=old-streak-1");

    const allPrompts = [
      DEFAULT_MORNING_PROJECT_BRIEF_PROMPT,
      DEFAULT_MORNING_EDITOR_PROMPT,
      DEFAULT_MORNING_CARD_RULES,
      MORNING_SCHEMA_CONTRACT_BLOCK,
    ].join("\n");

    for (const tier of ["P1", "P2", "P3", "P4", "P5"]) {
      expect(allPrompts).toContain(tier);
    }
    expect(DEFAULT_MORNING_CARD_RULES).toContain("predictedInstruction");
    expect(MORNING_SCHEMA_CONTRACT_BLOCK).toContain("predictedInstruction");
    expect(MORNING_SCHEMA_CONTRACT_BLOCK).toContain("shelvedItems");
    expect(MORNING_SCHEMA_CONTRACT_BLOCK).toContain("leadSummary");
    expect(allPrompts).not.toMatch(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
    expect(allPrompts).not.toMatch(/\/home\/|\/Users\/|C:\\Users\\/i);
  });
});

describe("V2 单条 & 批量自然语言批示真接缝闭环", () => {
  it("defer / rework / proceed / acknowledge 四类意图闭环：精准消账《总览.md》、记录返工账本、真实唤醒专属助手与静默止噪", async () => {
    const dProceed = makeDecision({
      decisionId: "dec-proceed",
      priorityTier: "p1",
      projectName: "视频工坊",
      title: "确认样片字幕位置",
      summary: "请拍板样片字幕位置是否按建议上移。",
      subQuestionClause: "确认样片字幕位置",
    });
    const dDefer = makeDecision({
      decisionId: "dec-defer",
      priorityTier: "p1",
      projectName: "订单调度台",
      title: "核对接口限流阈值",
      summary: "是否调整限流参数。",
    });
    const dRework = makeDecision({
      decisionId: "dec-rework",
      priorityTier: "p1",
      category: "accept_artifact",
      projectName: "视频工坊",
      title: "验收首批配音成片",
      summary: "请检查配音节奏。",
      locator: {
        projectName: "视频工坊",
        projectCardPath: "项目卡-视频工坊.md",
        artifactRelPath: "成品/dub-v1.mp4",
        artifactVersion: "v1",
      },
    });
    const dAck = makeDecision({
      decisionId: "dec-ack",
      priorityTier: "p2",
      projectName: "订单调度台",
      title: "备用通道维护通知",
      summary: "今晚维护 10 分钟，无业务中断。",
    });

    const seam = createRealMorningSeam({
      companion: makeCompanion(TODAY, { featuredDecisions: [dProceed, dDefer, dRework, dAck] }),
      withDedicatedBotForProject: "video",
    });

    // 1. defer：落盘 deferred 回执、routedAction="defer"、不唤醒助手
    const deferRes = await handleMorningInstruct(
      seam.ctx,
      {
        decisionId: "dec-defer",
        instructionText: "先放放，过几天再说",
        reportDate: TODAY,
        mode: "instruct",
        source: "companion",
      },
      { morning: seam.morning, callerCanAuthorize: true, gavelApproved: false },
    );
    expect(deferRes.routedAction).toBe("defer");
    expect(deferRes.decisionReceipt?.status).toBe("deferred");
    expect(deferRes.decisionReceipt?.ownerVerbatim).toBe("先放放，过几天再说");
    expect(seam.sendBotMessage).not.toHaveBeenCalled();

    // 2. acknowledge：routedAction="acknowledge"、仅记档不唤醒
    const ackRes = await handleMorningInstruct(
      seam.ctx,
      {
        decisionId: "dec-ack",
        instructionText: "知道了不用提醒",
        reportDate: TODAY,
        mode: "instruct",
        source: "companion",
      },
      { morning: seam.morning, callerCanAuthorize: true, gavelApproved: false },
    );
    expect(ackRes.routedAction).toBe("acknowledge");
    expect(ackRes.followUp?.phase).toBe("recorded");
    expect(seam.sendBotMessage).not.toHaveBeenCalled();

    // 3. rework：保留 ownerVerbatim、写入 rework-evolution.json，且真实唤醒专属项目助手
    const reworkQuote = "太差了重做，把配音换掉";
    const reworkRes = await handleMorningInstruct(
      seam.ctx,
      {
        decisionId: "dec-rework",
        instructionText: reworkQuote,
        reportDate: TODAY,
        mode: "instruct",
        source: "companion",
      },
      { morning: seam.morning, callerCanAuthorize: true, gavelApproved: false },
    );
    expect(reworkRes.routedAction).toBe("rework");
    expect(reworkRes.ownerVerbatim).toBe(reworkQuote);
    expect(reworkRes.decisionReceipt?.ownerVerbatim).toBe(reworkQuote);
    expect(reworkRes.reworkRecorded).toBe(true);
    expect(reworkRes.followUp?.phase).toBe("dispatched");
    expect(seam.sendBotMessage).toHaveBeenCalledTimes(1);
    expect(seam.sendBotMessage.mock.calls[0]?.[0]).toBe("bot-video-assistant");
    expect(String(seam.sendBotMessage.mock.calls[0]?.[1]?.text ?? "")).toContain(reworkQuote);

    const evoDoc = listReworkEvolution(seam.dataDir, Date.now(), true);
    const matchedEvo = evoDoc.entries.find(
      (e) => e.issueKey === "dec-rework" || e.sourceRefs.includes("decision:dec-rework"),
    );
    expect(matchedEvo).toBeTruthy();
    expect(matchedEvo?.occurrences.some((o) => o.ownerQuote.includes(reworkQuote))).toBe(true);
    const evoPath = path.join(seam.dataDir, "modules", "evolution", "rework-evolution.json");
    expect(fs.existsSync(evoPath)).toBe(true);
    expect(fs.readFileSync(evoPath, "utf8")).toContain(reworkQuote);

    // 4. proceed：保留 ownerVerbatim、精准消账《总览.md》不误删同格其他未决子项，并唤醒助手
    const proceedRes = await handleMorningInstruct(
      seam.ctx,
      {
        decisionId: "dec-proceed",
        instructionText: "按建议推进",
        reportDate: TODAY,
        mode: "instruct",
        source: "companion",
      },
      { morning: seam.morning, callerCanAuthorize: true, gavelApproved: false },
    );
    expect(proceedRes.routedAction).toBe("proceed");
    expect(proceedRes.ownerVerbatim).toBe("按建议推进");
    expect(proceedRes.decisionReceipt?.ownerVerbatim).toBe("按建议推进");
    expect(proceedRes.followUp?.phase).toBe("dispatched");
    expect(seam.sendBotMessage).toHaveBeenCalledTimes(2);

    const updatedOverview = seam.memory.readDoc("总览.md").content;
    expect(updatedOverview).not.toContain("确认样片字幕位置");
    expect(updatedOverview).toContain("确认首批片头音乐风格");
    expect(updatedOverview).toContain("核对接口限流阈值");

    const refreshedReport = seam.morning.report(TODAY);
    expect(refreshedReport.decisionReceipts?.["dec-defer"]?.status).toBe("deferred");
    expect(refreshedReport.decisionReceipts?.["dec-defer"]?.routedAction).toBe("defer");
    expect(refreshedReport.decisionReceipts?.["dec-proceed"]?.ownerVerbatim).toBe("按建议推进");
  });

  it("P0-01 真实服务端落槌 + 非本人 403 + 客户端 highRiskConfirmed 不可绕过 + batch 高危强制进 highRiskPending", async () => {
    // [旧预期：普通自由文本卡片靠 HIGH_RISK_TERM_RE 关键词正则拦截「上线/发钱/删掉数据/改共享规则」→ 新预期：拆除晨报自由文本关键词硬拦截，普通卡片日常词直通 200，仅结构化高危卡片（requiresHighRiskConfirm: true 或高风险 evo:*）触发 428 落槌 → 依据：2026-12-31 13:43 老板拍板（v0.3.27 拆除晨报自由文本关键词硬拦截，仅保留结构化高危卡片/提案 428）]
    const makeHighRiskOption = (optionId: string, label: string, decisionText: string) => ({
      optionId,
      label,
      decisionText,
      kind: "decide" as const,
      requiresHighRiskConfirm: true,
    });
    const decisions = [
      makeDecision({
        decisionId: "hr-launch",
        priorityTier: "p2",
        projectName: "订单调度台",
        title: "是否上线版本",
        summary: "待定",
        options: [makeHighRiskOption("opt-launch", "确认上线", "不用等直接上线")],
      }),
      makeDecision({
        decisionId: "hr-money",
        priorityTier: "p2",
        projectName: "订单调度台",
        title: "费用结算",
        summary: "待定",
        options: [makeHighRiskOption("opt-money", "确认打款", "发钱")],
      }),
      makeDecision({
        decisionId: "hr-delete",
        priorityTier: "p2",
        projectName: "订单调度台",
        title: "历史数据清理",
        summary: "待定",
        options: [makeHighRiskOption("opt-delete", "确认清理", "删掉数据")],
      }),
      makeDecision({
        decisionId: "hr-rules",
        priorityTier: "p2",
        projectName: "订单调度台",
        title: "共享规范调整",
        summary: "待定",
        options: [makeHighRiskOption("opt-rules", "确认改规则", "改共享规则")],
      }),
      makeDecision({
        decisionId: "normal-free-text",
        priorityTier: "p2",
        projectName: "订单调度台",
        title: "版本体验跟进",
        summary: "待定",
      }),
    ];
    const seam = createRealMorningSeam({
      companion: makeCompanion(TODAY, { featuredDecisions: decisions }),
    });

    // 普通自由文本（不含结构化高危选项/高风险 evo:*）不再被关键词误拦
    expect(isHighRiskInstruction("先不要发版，只做测试").highRisk).toBe(false);
    expect(isHighRiskInstruction("已经玩过发布了").highRisk).toBe(false);
    expect(isHighRiskInstruction("不用等直接上线").highRisk).toBe(false);
    const normalFreeRes = await handleMorningInstruct(
      seam.ctx,
      {
        decisionId: "normal-free-text",
        instructionText: "已经玩过发布了",
        reportDate: TODAY,
        mode: "instruct",
        source: "companion",
      },
      { morning: seam.morning, callerCanAuthorize: true, gavelApproved: false },
    );
    expect(normalFreeRes.routedAction).toBe("proceed");
    expect(normalFreeRes.decisionReceipt?.ownerVerbatim).toBe("已经玩过发布了");

    const highRiskCases = [
      { id: "hr-launch", text: "不用等直接上线", expectedCategory: "architecture_or_service_switch" },
      { id: "hr-money", text: "发钱", expectedCategory: "spend_or_billing" },
      { id: "hr-delete", text: "删掉数据", expectedCategory: "destructive_delete" },
      { id: "hr-rules", text: "改共享规则", expectedCategory: "identity_or_rules" },
    ] as const;

    // 1. 非本人（callerCanAuthorize: false）直接抛 403
    await expect(
      handleMorningInstruct(
        seam.ctx,
        { decisionId: "hr-launch", instructionText: "按建议观察", reportDate: TODAY, mode: "instruct", source: "companion" },
        { morning: seam.morning, callerCanAuthorize: false, gavelApproved: false },
      ),
    ).rejects.toMatchObject({ status: 403 });

    await expect(
      handleMorningInstructBatch(
        seam.ctx,
        { reportDate: TODAY, rawText: "#1 按建议观察" },
        { morning: seam.morning, callerCanAuthorize: false, gavelApproved: false },
      ),
    ).rejects.toMatchObject({ status: 403 });

    // routerGavel.ts 非本人调用也抛 403
    await expect(
      resolveRouterGavelDecision(
        {
          ctx: seam.ctx,
          db: seam.db,
          audit: {} as never,
          getCallState: () => ({ auth: { caller: "mcp" }, headers: {} }),
        },
        "instruct_morning_item",
        { decisionId: "hr-launch", instructionText: "不用等直接上线", reportDate: TODAY, mode: "instruct" },
      ),
    ).rejects.toMatchObject({ status: 403 });

    await expect(
      resolveRouterGavelDecision(
        {
          ctx: seam.ctx,
          db: seam.db,
          audit: {} as never,
          getCallState: () => ({ auth: { caller: "bot" }, headers: {} }),
        },
        "instruct_morning_batch",
        { reportDate: TODAY, rawText: "#1 观察" },
      ),
    ).rejects.toMatchObject({ status: 403 });

    // 2. 4 项结构化高危卡片：即使客户端传 highRiskConfirmed: true 但 opts.gavelApproved=false，仍被 428 拦截
    for (const c of highRiskCases) {
      await expect(
        handleMorningInstruct(
          seam.ctx,
          {
            decisionId: c.id,
            instructionText: c.text,
            reportDate: TODAY,
            mode: "instruct",
            source: "companion",
            highRiskConfirmed: true,
          },
          { morning: seam.morning, callerCanAuthorize: true, gavelApproved: false },
        ),
      ).rejects.toMatchObject({ status: 428, code: "HIGH_RISK_CONFIRM_REQUIRED", highRiskRequired: true });

      // 3. 经由 routerGavel.ts 生成服务端绑定落槌凭据（绑定 decisionId / reportDate / instructionTextHash / decisionRev）
      const gavelMatch = await resolveRouterGavelDecision(
        {
          ctx: seam.ctx,
          db: seam.db,
          audit: {} as never,
          getCallState: () => ({ auth: { caller: "desktop" }, headers: { "x-syn-desktop-ui": "1" } }),
        },
        "instruct_morning_item",
        { decisionId: c.id, instructionText: c.text, reportDate: TODAY, mode: "instruct" },
      );
      expect(gavelMatch).toBeTruthy();
      expect(gavelMatch?.category).toBe(c.expectedCategory);
      expect(gavelMatch?.bind).toMatchObject({
        decisionId: c.id,
        reportDate: TODAY,
        instructionTextHash: createHash("sha256").update(c.text).digest("hex"),
        decisionRev: 0,
      });

      // 4. 仅当服务端 opts.gavelApproved=true 时才放行
      const okRes = await handleMorningInstruct(
        seam.ctx,
        {
          decisionId: c.id,
          instructionText: c.text,
          reportDate: TODAY,
          mode: "instruct",
          source: "companion",
        },
        { morning: seam.morning, callerCanAuthorize: true, gavelApproved: true },
      );
      expect(okRes.routedAction).toBe("proceed");
      expect(okRes.decisionReceipt?.ownerVerbatim).toBe(c.text);
    }

    // 5. batch 接口即使客户端夹带 highRiskConfirmed:true 且 opts.gavelApproved=true，结构化高危项仍强制进 highRiskPending 不得自动放行
    const batchSeam = createRealMorningSeam({
      companion: makeCompanion(TODAY, {
        featuredDecisions: [
          makeDecision({
            decisionId: "b-hr-1",
            priorityTier: "p2",
            projectName: "订单调度台",
            title: "是否上线",
            summary: "待定",
            options: [makeHighRiskOption("opt-b-launch", "确认上线", "不用等直接上线")],
          }),
        ],
      }),
    });
    const batchRes = await handleMorningInstructBatch(
      batchSeam.ctx,
      {
        reportDate: TODAY,
        rawText: "#1 不用等直接上线",
        highRiskConfirmed: true,
      } as never,
      { morning: batchSeam.morning, callerCanAuthorize: true, gavelApproved: true },
    );
    expect(batchRes.dispatched).toHaveLength(0);
    expect(batchRes.highRiskPending).toHaveLength(1);
    expect(batchRes.highRiskPending[0]).toMatchObject({
      num: 1,
      decisionId: "b-hr-1",
      ok: false,
      highRiskRequired: true,
    });
    expect(readMorningDecisionReceipts(batchSeam.memory)["b-hr-1"]).toBeUndefined();
  });

  it("P0-01 R2 回归：结构化高危单条与批量全拦 + 真实 HTTP/router 落槌票据全流程 + 旧 decide 接口同样拦截伪造高危确认（普通自由文本直通 200）", async () => {
    // [旧预期：无结构化高危标记时仅凭「不经审批上线」「删数据」词面即返回 highRisk: true 并触发 428 → 新预期：无结构化标记的自由文本返回 highRisk: false 且直通 200，仅结构化高危卡片（requiresHighRiskConfirm: true 或高风险 evo:*）触发单条/批量/旧 decide 428 落槌 → 依据：2026-12-31 13:43 老板拍板（v0.3.27 拆除晨报自由文本关键词硬拦截，仅保留结构化高危卡片/提案 428）]
    const makeHighRiskOpt = (optionId: string, label: string, decisionText: string) => ({
      optionId,
      label,
      decisionText,
      kind: "decide" as const,
      requiresHighRiskConfirm: true,
    });
    const hrDecision1 = makeDecision({
      decisionId: "r2-hr-1",
      priorityTier: "p2",
      projectName: "订单调度台",
      title: "审批发布",
      summary: "待定",
      options: [makeHighRiskOpt("opt-r2-1", "确认上线", "不经审批上线")],
    });
    const hrDecision2 = makeDecision({
      decisionId: "r2-hr-2",
      priorityTier: "p2",
      projectName: "订单调度台",
      title: "数据清理",
      summary: "待定",
      options: [makeHighRiskOpt("opt-r2-2", "确认清理", "删数据")],
    });

    // 1. 普通自由文本不再被词面误拦；结构化高危卡片单条与批量继续严格拦截
    expect(isHighRiskInstruction("已经玩过发布了").highRisk).toBe(false);
    expect(isHighRiskInstruction("不经审批上线").highRisk).toBe(false);
    expect(isHighRiskInstruction("删数据").highRisk).toBe(false);
    expect(isHighRiskInstruction("不经审批上线", hrDecision1).highRisk).toBe(true);
    expect(isHighRiskInstruction("删数据", hrDecision2).highRisk).toBe(true);

    const directSeam = createRealMorningSeam({
      companion: makeCompanion(TODAY, {
        featuredDecisions: [hrDecision1, hrDecision2],
      }),
    });
    for (const [id, text] of [
      ["r2-hr-1", "不经审批上线"],
      ["r2-hr-2", "删数据"],
    ] as const) {
      await expect(
        handleMorningInstruct(
          directSeam.ctx,
          { decisionId: id, instructionText: text, reportDate: TODAY, mode: "instruct", source: "companion", highRiskConfirmed: true },
          { morning: directSeam.morning, callerCanAuthorize: true, gavelApproved: false },
        ),
      ).rejects.toMatchObject({ status: 428, code: "HIGH_RISK_CONFIRM_REQUIRED", highRiskRequired: true });
    }
    const r2Batch = await handleMorningInstructBatch(
      directSeam.ctx,
      { reportDate: TODAY, rawText: "#1 不经审批上线；#2 删数据", highRiskConfirmed: true } as never,
      { morning: directSeam.morning, callerCanAuthorize: true, gavelApproved: true },
    );
    expect(r2Batch.dispatched).toHaveLength(0);
    expect(r2Batch.highRiskPending.map((h) => h.decisionId)).toEqual(["r2-hr-1", "r2-hr-2"]);

    // 2. 真实 HTTP/router 落槌票据全流程：普通卡直通 200；结构化高危卡 428 签发 gavel ticket -> /api/gavel/:id/confirm -> 带真实 gavelTicketId 重提放行
    const desktopToken = randomUUID();
    const f = await fixture({ authToken: desktopToken });
    const kbDir = path.join(f.dataDir, "kb-sandbox");
    writeRel(kbDir, "总览.md", "# 总览\n\n## 在跑\n### 订单调度台\n- 等他定：确认发布与清理方案\n\n## 结束\n");
    writeRel(kbDir, "项目卡-订单调度台.md", "# 订单调度台\n\n## 关键决定\n");
    writeRel(kbDir, `晨报/${TODAY}.md`, `# ${TODAY} 每日晨报\n\n## 今日真需出面\n测试高危落槌。\n`);
    writeRel(
      kbDir,
      `晨报/${TODAY}.companion.json`,
      JSON.stringify(
        makeCompanion(TODAY, {
          featuredDecisions: [
            makeDecision({
              decisionId: "http-hr-instruct",
              priorityTier: "p2",
              projectName: "订单调度台",
              title: "是否上线",
              summary: "待定",
              options: [makeHighRiskOpt("opt-http-1", "确认上线", "不经审批上线")],
            }),
            makeDecision({
              decisionId: "http-hr-decide",
              priorityTier: "p2",
              projectName: "订单调度台",
              title: "是否清理数据",
              summary: "待定",
              options: [makeHighRiskOpt("opt-http-2", "确认清理", "删数据")],
            }),
            makeDecision({
              decisionId: "http-normal-free",
              priorityTier: "p2",
              projectName: "订单调度台",
              title: "普通跟进卡片",
              summary: "待定",
            }),
          ],
        }),
        null,
        2,
      ),
    );

    const desktopHeaders = {
      authorization: `Bearer ${desktopToken}`,
      "content-type": "application/json",
      "x-syn-desktop-ui": "1",
    };

    // 2.0 普通卡片日常词（「已经玩过发布了」）直通 HTTP 200
    const rNormal = await fetch(`${f.url}/api/overview/morning-report/instruct`, {
      method: "POST",
      headers: desktopHeaders,
      body: JSON.stringify({
        decisionId: "http-normal-free",
        instructionText: "已经玩过发布了",
        reportDate: TODAY,
        mode: "instruct",
        source: "companion",
      }),
    });
    expect(rNormal.status).toBe(200);

    // 2a. 结构化高危 instruct 接口带伪造 highRiskConfirmed:true 仍返回 428 并签发真实 gavel ticket
    const instructPayload = {
      decisionId: "http-hr-instruct",
      instructionText: "不经审批上线",
      reportDate: TODAY,
      mode: "instruct",
      source: "companion",
      highRiskConfirmed: true,
    };
    const r428 = await fetch(`${f.url}/api/overview/morning-report/instruct`, {
      method: "POST",
      headers: desktopHeaders,
      body: JSON.stringify(instructPayload),
    });
    expect(r428.status).toBe(428);
    const body428 = (await r428.json()) as { ticket?: { id?: string; category?: string } };
    const instructTicketId = body428.ticket?.id;
    expect(instructTicketId).toBeTruthy();

    // 2b. 桌面本人确认落槌票据（不自动执行，由下一步显式带真实 gavelTicketId 重提验证）
    const rConfirm = await fetch(`${f.url}/api/gavel/${encodeURIComponent(instructTicketId!)}/confirm`, {
      method: "POST",
      headers: desktopHeaders,
      body: JSON.stringify({ autoExecute: false }),
    });
    expect(rConfirm.status).toBe(200);

    // 2c. 带真实 gavelTicketId 重提 -> 200 成功落盘
    const rReplay = await fetch(`${f.url}/api/overview/morning-report/instruct`, {
      method: "POST",
      headers: desktopHeaders,
      body: JSON.stringify({ ...instructPayload, gavelTicketId: instructTicketId }),
    });
    expect(rReplay.status).toBe(200);
    const bodyReplay = (await rReplay.json()) as { routedAction?: string; ownerVerbatim?: string };
    expect(bodyReplay.routedAction).toBe("proceed");
    expect(bodyReplay.ownerVerbatim).toBe("不经审批上线");

    // 3. 旧 decide 接口经真实 router/memory 同样拦截伪造 highRiskConfirmed:true，须真实落槌票据才放行
    const decidePayload = {
      decisionId: "http-hr-decide",
      reportDate: TODAY,
      source: "companion",
      decision: "删数据",
      userVerbatim: "删数据",
      kind: "decide",
      highRiskConfirmed: true,
    };
    const rDecide428 = await fetch(`${f.url}/api/overview/morning-report/decide`, {
      method: "POST",
      headers: desktopHeaders,
      body: JSON.stringify(decidePayload),
    });
    expect(rDecide428.status).toBe(428);
    const decide428Body = (await rDecide428.json()) as { ticket?: { id?: string } };
    const decideTicketId = decide428Body.ticket?.id;
    expect(decideTicketId).toBeTruthy();

    const rDecideConfirm = await fetch(`${f.url}/api/gavel/${encodeURIComponent(decideTicketId!)}/confirm`, {
      method: "POST",
      headers: desktopHeaders,
      body: JSON.stringify({ autoExecute: false }),
    });
    expect(rDecideConfirm.status).toBe(200);

    const rDecideOk = await fetch(`${f.url}/api/overview/morning-report/decide`, {
      method: "POST",
      headers: desktopHeaders,
      body: JSON.stringify({ ...decidePayload, gavelTicketId: decideTicketId }),
    });
    expect(rDecideOk.status).toBe(200);
    const decideOkBody = (await rDecideOk.json()) as { decisionId?: string; decisionReceipt?: { decisionText?: string } };
    expect(decideOkBody.decisionId).toBe("http-hr-decide");
    expect(decideOkBody.decisionReceipt?.decisionText).toBe("删数据");
  });

  it("P0-02 成品卡（accept_artifact）5 种原话：拒绝走返工、模糊/知晓保持待验收、明确签收且文件校验通过才 artifact_accepted", async () => {
    const seam = createRealMorningSeam({
      withDedicatedBotForProject: "video",
      withWorkspaceResolver: true,
    });
    const relArtifact = "成品/sample-v2.mp4";
    const absArtifact = writeRel(seam.wsVideo, relArtifact, "mock-video-v2-bytes");
    const stat = fs.statSync(absArtifact);
    const sha256 = createHash("sha256").update("mock-video-v2-bytes").digest("hex");

    const makeArtifactCard = (decisionId: string) =>
      makeDecision({
        decisionId,
        priorityTier: "p1",
        category: "accept_artifact",
        projectName: "视频工坊",
        projectId: seam.project.projectId,
        title: "样片 v2 待验收",
        summary: "已完成字幕与配音压制。",
        locator: {
          projectName: "视频工坊",
          projectId: seam.project.projectId,
          projectCardPath: "项目卡-视频工坊.md",
          artifactRelPath: relArtifact,
          artifactVersion: "v2",
          artifactSha256: sha256,
          artifactMtimeMs: stat.mtimeMs,
        },
      });

    writeRel(
      seam.kbDir,
      `晨报/${TODAY}.companion.json`,
      JSON.stringify(
        makeCompanion(TODAY, {
          featuredDecisions: [
            makeArtifactCard("art-reject-1"),
            makeArtifactCard("art-reject-2"),
            makeArtifactCard("art-wait-1"),
            makeArtifactCard("art-ack-1"),
            makeArtifactCard("art-accept-1"),
            makeArtifactCard("art-neg-1"),
            makeArtifactCard("art-neg-2"),
            makeArtifactCard("art-question-1"),
          ],
        }),
        null,
        2,
      ),
    );

    // 1. 「不通过」→ reject_artifact / rework
    const r1 = await handleMorningInstruct(
      seam.ctx,
      { decisionId: "art-reject-1", instructionText: "不通过", reportDate: TODAY, mode: "instruct", source: "companion" },
      { morning: seam.morning, callerCanAuthorize: true, gavelApproved: false },
    );
    expect(r1.routedAction).toBe("rework");
    expect(r1.decisionReceipt?.status).toBe("artifact_rejected");

    // 2. 「未通过」→ reject_artifact / rework
    const r2 = await handleMorningInstruct(
      seam.ctx,
      { decisionId: "art-reject-2", instructionText: "未通过", reportDate: TODAY, mode: "instruct", source: "companion" },
      { morning: seam.morning, callerCanAuthorize: true, gavelApproved: false },
    );
    expect(r2.routedAction).toBe("rework");
    expect(r2.decisionReceipt?.status).toBe("artifact_rejected");

    // 3. 「先核对字幕，晚点我再验收」→ 保持待验收（绝不是 artifact_accepted）
    const r3 = await handleMorningInstruct(
      seam.ctx,
      { decisionId: "art-wait-1", instructionText: "先核对字幕，晚点我再验收", reportDate: TODAY, mode: "instruct", source: "companion" },
      { morning: seam.morning, callerCanAuthorize: true, gavelApproved: false },
    );
    expect(r3.decisionReceipt?.status).toBe("deferred");
    expect(r3.decisionReceipt?.status).not.toBe("artifact_accepted");
    expect(r3.routedAction).toBe("defer");
    expect(r3.routedSummary).toContain("待验收");

    // 4. 「知道了」→ 保持待验收（绝不是 artifact_accepted），且不写入 3 天静默（snoozeUntil 不延 3 天）
    const r4 = await handleMorningInstruct(
      seam.ctx,
      { decisionId: "art-ack-1", instructionText: "知道了", reportDate: TODAY, mode: "instruct", source: "companion" },
      { morning: seam.morning, callerCanAuthorize: true, gavelApproved: false },
    );
    expect(r4.decisionReceipt?.status).toBe("deferred");
    expect(r4.decisionReceipt?.status).not.toBe("artifact_accepted");
    expect(r4.routedAction).toBe("defer");
    const ackDeferredNote = readMorningDecisionsLedgerDoc(seam.memory).deferredNotes?.["art-ack-1"];
    expect(ackDeferredNote).toBeTruthy();
    expect(Date.parse(ackDeferredNote!.snoozeUntil) - Date.parse(ackDeferredNote!.decidedAt)).toBeLessThan(60_000);

    // 4b. P0-02 R2 反例：「尚未验收通过」「不能确认签收」「验收通过了吗？」均绝不记为 artifact_accepted
    for (const [id, phrase] of [
      ["art-neg-1", "尚未验收通过"],
      ["art-neg-2", "不能确认签收"],
      ["art-question-1", "验收通过了吗？"],
    ] as const) {
      const negRes = await handleMorningInstruct(
        seam.ctx,
        { decisionId: id, instructionText: phrase, reportDate: TODAY, mode: "instruct", source: "companion" },
        { morning: seam.morning, callerCanAuthorize: true, gavelApproved: false },
      );
      expect(negRes.decisionReceipt?.status, `phrase "${phrase}" must never become artifact_accepted`).not.toBe(
        "artifact_accepted",
      );
      expect(readMorningDecisionReceipts(seam.memory)[id]?.status).not.toBe("artifact_accepted");
    }

    // 5. 「验收通过，确认签收」（且文件校验与版本绑定有效）→ artifact_accepted
    const r5 = await handleMorningInstruct(
      seam.ctx,
      { decisionId: "art-accept-1", instructionText: "验收通过，确认签收", reportDate: TODAY, mode: "instruct", source: "companion" },
      { morning: seam.morning, callerCanAuthorize: true, gavelApproved: false },
    );
    expect(r5.routedAction).toBe("proceed");
    expect(r5.decisionReceipt?.status).toBe("artifact_accepted");
    expect(r5.routedSummary).toContain("验收签收");
  });

  it("P1-01 《总览.md》同格兄弟项（逗号/斜杠分隔）精准消账：绝不清空为「无。」，保留未决兄弟项", async () => {
    const overviewMd = [
      "# 总览",
      "",
      "## 在跑",
      "### 视频工坊",
      "- 等他定：确认字幕位置，确认配音人选 [decisionId:a]",
      "### 订单调度台",
      "- 等他定：确认字幕位置 / 确认配音人选 [decisionId:b]",
      "",
      "## 结束",
      "",
    ].join("\n");

    const seam = createRealMorningSeam({
      overviewMd,
      companion: makeCompanion(TODAY, {
        featuredDecisions: [
          makeDecision({
            decisionId: "a",
            priorityTier: "p1",
            projectName: "视频工坊",
            title: "确认字幕位置，确认配音人选",
            summary: "两项待确认。",
          }),
          makeDecision({
            decisionId: "b",
            priorityTier: "p1",
            projectName: "订单调度台",
            title: "确认字幕位置 / 确认配音人选",
            summary: "斜杠分隔两项待确认。",
          }),
        ],
      }),
    });

    // 逗号分隔
    await handleMorningInstruct(
      seam.ctx,
      {
        decisionId: "a",
        instructionText: "只确认字幕位置，配音人选还没定",
        reportDate: TODAY,
        mode: "instruct",
        source: "companion",
      },
      { morning: seam.morning, callerCanAuthorize: true, gavelApproved: false },
    );
    // 斜杠分隔
    await handleMorningInstruct(
      seam.ctx,
      {
        decisionId: "b",
        instructionText: "只确认字幕位置，配音人选还没定",
        reportDate: TODAY,
        mode: "instruct",
        source: "companion",
      },
      { morning: seam.morning, callerCanAuthorize: true, gavelApproved: false },
    );

    const updated = seam.memory.readDoc("总览.md").content;
    const videoLine = updated.split("\n").find((l, i, arr) => i > 0 && arr[i - 1]?.includes("### 视频工坊")) ?? "";
    const ordersLine = updated.split("\n").find((l, i, arr) => i > 0 && arr[i - 1]?.includes("### 订单调度台")) ?? "";

    expect(videoLine).not.toContain("等他定：无。");
    expect(videoLine).toContain("确认配音人选");
    expect(videoLine).not.toContain("确认字幕位置");

    expect(ordersLine).not.toContain("等他定：无。");
    expect(ordersLine).toContain("确认配音人选");
    expect(ordersLine).not.toContain("确认字幕位置");

    // P1-01 R2 回归：批示「字幕位置定在下面，配音人选没定」（逗号与斜杠分隔）绝不清空为「无。」，保留「确认配音人选」
    const seamR2 = createRealMorningSeam({
      overviewMd,
      companion: makeCompanion(TODAY, {
        featuredDecisions: [
          makeDecision({
            decisionId: "a",
            priorityTier: "p1",
            projectName: "视频工坊",
            title: "确认字幕位置，确认配音人选",
            summary: "两项待确认。",
          }),
          makeDecision({
            decisionId: "b",
            priorityTier: "p1",
            projectName: "订单调度台",
            title: "确认字幕位置 / 确认配音人选",
            summary: "斜杠分隔两项待确认。",
          }),
        ],
      }),
    });
    for (const id of ["a", "b"] as const) {
      await handleMorningInstruct(
        seamR2.ctx,
        {
          decisionId: id,
          instructionText: "字幕位置定在下面，配音人选没定",
          reportDate: TODAY,
          mode: "instruct",
          source: "companion",
        },
        { morning: seamR2.morning, callerCanAuthorize: true, gavelApproved: false },
      );
    }
    const updatedR2 = seamR2.memory.readDoc("总览.md").content;
    const videoLineR2 = updatedR2.split("\n").find((l, i, arr) => i > 0 && arr[i - 1]?.includes("### 视频工坊")) ?? "";
    const ordersLineR2 = updatedR2.split("\n").find((l, i, arr) => i > 0 && arr[i - 1]?.includes("### 订单调度台")) ?? "";
    expect(videoLineR2).not.toContain("等他定：无。");
    expect(videoLineR2).toContain("确认配音人选");
    expect(videoLineR2).not.toContain("确认字幕位置");
    expect(ordersLineR2).not.toContain("等他定：无。");
    expect(ordersLineR2).toContain("确认配音人选");
    expect(ordersLineR2).not.toContain("确认字幕位置");
  });

  it("P1-02 批量批示防丢限制条件 + 防句中 #2 误拆 + 服务端映射校验 + 不覆盖已批决定", async () => {
    const d1 = makeDecision({ decisionId: "batch-1", priorityTier: "p1", projectName: "视频工坊", title: "样片草稿", summary: "待定" });
    const d2 = makeDecision({ decisionId: "batch-2", priorityTier: "p1", projectName: "订单调度台", title: "清单核对", summary: "待定" });
    const d3 = makeDecision({ decisionId: "batch-3", priorityTier: "p2", projectName: "订单调度台", title: "渠道推进", summary: "待定" });
    const seam = createRealMorningSeam({
      companion: makeCompanion(TODAY, { featuredDecisions: [d1, d2, d3] }),
      withDedicatedBotForProject: "both",
    });

    // 1. 「#1 先出草稿；不得直接发布；#2 核对清单」→ #1 完整保留「先出草稿；不得直接发布」，unmatchedSegments 为空
    const segs1 = parseBatchInstructionSegments("#1 先出草稿；不得直接发布；#2 核对清单");
    expect(segs1.unmatched).toEqual([]);
    expect(segs1.segments).toEqual([
      expect.objectContaining({ num: 1, text: "先出草稿；不得直接发布" }),
      expect.objectContaining({ num: 2, text: "核对清单" }),
    ]);

    const res1 = await handleMorningInstructBatch(
      seam.ctx,
      { reportDate: TODAY, rawText: "#1 先出草稿；不得直接发布；#2 核对清单" },
      { morning: seam.morning, callerCanAuthorize: true, gavelApproved: false },
    );
    expect(res1.unmatchedSegments).toEqual([]);
    expect(res1.highRiskPending).toEqual([]);
    expect(res1.dispatched.find((d) => d.num === 1)).toMatchObject({
      ok: true,
      decisionId: "batch-1",
      ownerVerbatim: "先出草稿；不得直接发布",
    });
    expect(res1.dispatched.find((d) => d.num === 2)).toMatchObject({
      ok: true,
      decisionId: "batch-2",
      ownerVerbatim: "核对清单",
    });

    // 2. 已批示事项再次走批量接口 → 返回 ok:false 拒绝静默覆盖，原回执不被篡改
    const overwriteRes = await handleMorningInstructBatch(
      seam.ctx,
      { reportDate: TODAY, rawText: "#1 改成另一套方案" },
      { morning: seam.morning, callerCanAuthorize: true, gavelApproved: false },
    );
    expect(overwriteRes.dispatched).toHaveLength(1);
    expect(overwriteRes.dispatched[0]).toMatchObject({
      num: 1,
      decisionId: "batch-1",
      ok: false,
    });
    expect(overwriteRes.dispatched[0]?.error).toContain("已批示");
    expect(readMorningDecisionReceipts(seam.memory)["batch-1"]?.ownerVerbatim).toBe("先出草稿；不得直接发布");

    // 3. 「1 暂停工单 #2 待核对；3 继续」→ 绝不错派给 #2，#3 正常派发
    const seam2 = createRealMorningSeam({
      companion: makeCompanion(TODAY, { featuredDecisions: [d1, d2, d3] }),
    });
    const segs2 = parseBatchInstructionSegments("1 暂停工单 #2 待核对；3 继续");
    expect(segs2.segments.map((s) => s.num)).toEqual([3]);
    expect(segs2.unmatched).toEqual(["1 暂停工单 #2 待核对"]);

    const res2 = await handleMorningInstructBatch(
      seam2.ctx,
      { reportDate: TODAY, rawText: "1 暂停工单 #2 待核对；3 继续" },
      { morning: seam2.morning, callerCanAuthorize: true, gavelApproved: false },
    );
    expect(res2.dispatched.map((d) => d.decisionId)).toEqual(["batch-3"]);
    expect(res2.unmatchedSegments).toEqual(["1 暂停工单 #2 待核对"]);
    expect(readMorningDecisionReceipts(seam2.memory)["batch-2"]).toBeUndefined();
    expect(readMorningDecisionReceipts(seam2.memory)["batch-1"]).toBeUndefined();

    // 4. 客户端传错编号映射（模拟刷新重排漂移）→ 服务端拒派并报错
    const driftRes = await handleMorningInstructBatch(
      seam2.ctx,
      {
        reportDate: TODAY,
        rawText: "#1 按建议推进",
        items: [{ num: 1, decisionId: "batch-2", projectName: "订单调度台", title: "清单核对", source: "companion" }],
      },
      { morning: seam2.morning, callerCanAuthorize: true, gavelApproved: false },
    );
    expect(driftRes.dispatched).toHaveLength(1);
    expect(driftRes.dispatched[0]).toMatchObject({ ok: false, num: 1 });
    expect(driftRes.dispatched[0]?.error).toContain("序号已变化");
    expect(readMorningDecisionReceipts(seam2.memory)["batch-1"]).toBeUndefined();
    expect(readMorningDecisionReceipts(seam2.memory)["batch-2"]).toBeUndefined();

    // 5. P1-02 R2 回归：「#1 先出草稿；2:30 前不得发布；#3 继续」严格只派 2 条（#1 与 #3，绝不把 2:30 拆成 #2）
    const seamTime = createRealMorningSeam({
      companion: makeCompanion(TODAY, { featuredDecisions: [d1, d2, d3] }),
      withDedicatedBotForProject: "both",
    });
    const timeParsed = parseBatchInstructionSegments("#1 先出草稿；2:30 前不得发布；#3 继续");
    expect(timeParsed.unmatched).toEqual([]);
    expect(timeParsed.segments).toEqual([
      expect.objectContaining({ num: 1, text: "先出草稿；2:30 前不得发布" }),
      expect.objectContaining({ num: 3, text: "继续" }),
    ]);

    const timeRes = await handleMorningInstructBatch(
      seamTime.ctx,
      { reportDate: TODAY, rawText: "#1 先出草稿；2:30 前不得发布；#3 继续" },
      { morning: seamTime.morning, callerCanAuthorize: true, gavelApproved: false },
    );
    expect(timeRes.unmatchedSegments).toEqual([]);
    expect(timeRes.highRiskPending).toEqual([]);
    expect(timeRes.dispatched).toHaveLength(2);
    expect(timeRes.dispatched.map((d) => ({ num: d.num, decisionId: d.decisionId, ok: d.ok }))).toEqual([
      { num: 1, decisionId: "batch-1", ok: true },
      { num: 3, decisionId: "batch-3", ok: true },
    ]);
    expect(readMorningDecisionReceipts(seamTime.memory)["batch-1"]?.ownerVerbatim).toBe("先出草稿；2:30 前不得发布");
    expect(readMorningDecisionReceipts(seamTime.memory)["batch-2"]).toBeUndefined();
    expect(readMorningDecisionReceipts(seamTime.memory)["batch-3"]?.ownerVerbatim).toBe("继续");

    // 6. P1-02 R2 回归：已暂缓事项走批量返回 ok:false 不覆盖
    await handleMorningInstruct(
      seamTime.ctx,
      { decisionId: "batch-2", instructionText: "先放放，过几天再说", reportDate: TODAY, mode: "defer", source: "companion" },
      { morning: seamTime.morning, callerCanAuthorize: true, gavelApproved: false },
    );
    const deferredOverwrite = await handleMorningInstructBatch(
      seamTime.ctx,
      { reportDate: TODAY, rawText: "#2 直接强推上线方案" },
      { morning: seamTime.morning, callerCanAuthorize: true, gavelApproved: false },
    );
    expect(deferredOverwrite.dispatched).toHaveLength(1);
    expect(deferredOverwrite.dispatched[0]).toMatchObject({
      num: 2,
      decisionId: "batch-2",
      ok: false,
    });
    expect(deferredOverwrite.dispatched[0]?.error).toContain("已暂缓");
    expect(readMorningDecisionsLedgerDoc(seamTime.memory).deferredNotes?.["batch-2"]?.userVerbatim).toBe("先放放，过几天再说");
  });

  it("P1-03 authorize_once 真实审批选项绑定成功授权；未匹配真实选项退化 deferred 时回执 routedAction=defer 且诚实报告暂缓", async () => {
    const authWithOption = makeDecision({
      decisionId: "auth-bound-1",
      priorityTier: "p2",
      category: "authorize_once",
      projectName: "订单调度台",
      title: "单次临时扩容放行",
      summary: "仅本次临时放行一次扩容调用。",
      options: [
        {
          optionId: "opt-allow-once",
          label: "同意放行",
          decisionText: "同意本次临时扩容放行",
          kind: "authorize_once",
          resolution: "confirmed",
          intent: "continue",
        },
        {
          optionId: "opt-reject",
          label: "拒绝",
          decisionText: "拒绝本次扩容",
          kind: "authorize_once",
          resolution: "rejected",
          intent: "rework",
        },
      ],
      locator: {
        projectName: "订单调度台",
        projectCardPath: "项目卡-订单调度台.md",
        approvalId: "appr-real-001",
      },
    });
    const authWithoutOption = makeDecision({
      decisionId: "auth-unbound-2",
      priorityTier: "p2",
      category: "authorize_once",
      projectName: "订单调度台",
      title: "无结构化选项的单次授权卡",
      summary: "缺少 confirmed 选项时，自由文本须保守退化为暂缓。",
      options: [],
      locator: {
        projectName: "订单调度台",
        projectCardPath: "项目卡-订单调度台.md",
        approvalId: "appr-real-002",
      },
    });

    const seam = createRealMorningSeam({
      companion: makeCompanion(TODAY, { featuredDecisions: [authWithOption, authWithoutOption] }),
      withDedicatedBotForProject: "orders",
    });

    // 1. 绑定真实 authorize_once confirmed 选项 → 成功授权
    const okAuth = await handleMorningInstruct(
      seam.ctx,
      { decisionId: "auth-bound-1", instructionText: "同意放行", reportDate: TODAY, mode: "instruct", source: "companion" },
      { morning: seam.morning, callerCanAuthorize: true, gavelApproved: false },
    );
    expect(okAuth.routedAction).toBe("authorize_once");
    expect(okAuth.decisionReceipt?.status).toBe("authorized_once");
    expect(okAuth.decisionReceipt?.optionId).toBe("opt-allow-once");
    expect(okAuth.routedSummary).toContain("授权");

    // 2. 无匹配 confirmed 选项退化为 deferred → routedAction 必须为 "defer" 且 routedSummary 诚实报告暂缓，绝不谎称已授权
    const degraded = await handleMorningInstruct(
      seam.ctx,
      { decisionId: "auth-unbound-2", instructionText: "同意放行", reportDate: TODAY, mode: "instruct", source: "companion" },
      { morning: seam.morning, callerCanAuthorize: true, gavelApproved: false },
    );
    expect(degraded.decisionReceipt?.status).toBe("deferred");
    expect(degraded.routedAction).toBe("defer");
    expect(degraded.routedSummary).toContain("暂缓");
    expect(degraded.routedSummary).not.toContain("已批准本次授权");
    expect(degraded.routedSummary).not.toContain("已记录本次授权");

    // 3. P1-03（P0）R2 回归：「不要放行」「禁止放行」-> rework/rejected；「等我确认后再放行」-> defer；审批回调 0 次收到 allow_once！
    const seamNegAuth = createRealMorningSeam({
      companion: makeCompanion(TODAY, {
        featuredDecisions: [
          makeDecision({
            decisionId: "auth-neg-1",
            priorityTier: "p2",
            category: "authorize_once",
            projectName: "订单调度台",
            projectId: "proj-orders-neg",
            title: "单次扩容放行 A",
            summary: "待审批",
            options: authWithOption.options,
            locator: {
              projectName: "订单调度台",
              projectCardPath: "项目卡-订单调度台.md",
              approvalId: "appr-neg-1",
              threadId: "th-auth-neg-1",
            },
          }),
          makeDecision({
            decisionId: "auth-neg-2",
            priorityTier: "p2",
            category: "authorize_once",
            projectName: "订单调度台",
            projectId: "proj-orders-neg",
            title: "单次扩容放行 B",
            summary: "待审批",
            options: authWithOption.options,
            locator: {
              projectName: "订单调度台",
              projectCardPath: "项目卡-订单调度台.md",
              approvalId: "appr-neg-2",
              threadId: "th-auth-neg-2",
            },
          }),
          makeDecision({
            decisionId: "auth-wait-3",
            priorityTier: "p2",
            category: "authorize_once",
            projectName: "订单调度台",
            projectId: "proj-orders-neg",
            title: "单次扩容放行 C",
            summary: "待审批",
            options: authWithOption.options,
            locator: {
              projectName: "订单调度台",
              projectCardPath: "项目卡-订单调度台.md",
              approvalId: "appr-wait-3",
              threadId: "th-auth-wait-3",
            },
          }),
        ],
      }),
      withDedicatedBotForProject: "orders",
    });

    const th1 = seamNegAuth.db.createThread(seamNegAuth.ordersProject.projectId, "mock", "审批线程1");
    const th2 = seamNegAuth.db.createThread(seamNegAuth.ordersProject.projectId, "mock", "审批线程2");
    const th3 = seamNegAuth.db.createThread(seamNegAuth.ordersProject.projectId, "mock", "审批线程3");
    // 覆写 companion 绑定真实本地线程与待审批对象
    writeRel(
      seamNegAuth.kbDir,
      `晨报/${TODAY}.companion.json`,
      JSON.stringify(
        makeCompanion(TODAY, {
          featuredDecisions: [
            makeDecision({
              decisionId: "auth-neg-1",
              priorityTier: "p2",
              category: "authorize_once",
              projectName: "订单调度台",
              projectId: seamNegAuth.ordersProject.projectId,
              title: "单次扩容放行 A",
              summary: "待审批",
              options: authWithOption.options,
              locator: {
                projectName: "订单调度台",
                projectId: seamNegAuth.ordersProject.projectId,
                projectCardPath: "项目卡-订单调度台.md",
                approvalId: "appr-neg-1",
                threadId: th1.threadId,
              },
            }),
            makeDecision({
              decisionId: "auth-neg-2",
              priorityTier: "p2",
              category: "authorize_once",
              projectName: "订单调度台",
              projectId: seamNegAuth.ordersProject.projectId,
              title: "单次扩容放行 B",
              summary: "待审批",
              options: authWithOption.options,
              locator: {
                projectName: "订单调度台",
                projectId: seamNegAuth.ordersProject.projectId,
                projectCardPath: "项目卡-订单调度台.md",
                approvalId: "appr-neg-2",
                threadId: th2.threadId,
              },
            }),
            makeDecision({
              decisionId: "auth-wait-3",
              priorityTier: "p2",
              category: "authorize_once",
              projectName: "订单调度台",
              projectId: seamNegAuth.ordersProject.projectId,
              title: "单次扩容放行 C",
              summary: "待审批",
              options: authWithOption.options,
              locator: {
                projectName: "订单调度台",
                projectId: seamNegAuth.ordersProject.projectId,
                projectCardPath: "项目卡-订单调度台.md",
                approvalId: "appr-wait-3",
                threadId: th3.threadId,
              },
            }),
          ],
        }),
        null,
        2,
      ),
    );
    const pendingByThread: Record<string, Array<{ approvalId: string; options: Array<{ optionId: string; kind: string; name: string }> }>> = {
      [th1.threadId]: [{ approvalId: "appr-neg-1", options: [{ optionId: "allow_once", kind: "allow_once", name: "允许一次" }, { optionId: "reject_once", kind: "reject_once", name: "拒绝" }] }],
      [th2.threadId]: [{ approvalId: "appr-neg-2", options: [{ optionId: "allow_once", kind: "allow_once", name: "允许一次" }, { optionId: "reject_once", kind: "reject_once", name: "拒绝" }] }],
      [th3.threadId]: [{ approvalId: "appr-wait-3", options: [{ optionId: "allow_once", kind: "allow_once", name: "允许一次" }, { optionId: "reject_once", kind: "reject_once", name: "拒绝" }] }],
    };
    seamNegAuth.enginePending.mockImplementation((tid: string) => pendingByThread[tid] ?? []);

    const neg1 = await handleMorningInstruct(
      seamNegAuth.ctx,
      { decisionId: "auth-neg-1", instructionText: "不要放行", reportDate: TODAY, mode: "instruct", source: "companion" },
      { morning: seamNegAuth.morning, callerCanAuthorize: true, gavelApproved: false },
    );
    expect(neg1.routedAction).toBe("rework");
    expect(neg1.decisionReceipt?.resolution).toBe("rejected");
    expect(neg1.decisionReceipt?.status).not.toBe("authorized_once");

    const neg2 = await handleMorningInstruct(
      seamNegAuth.ctx,
      { decisionId: "auth-neg-2", instructionText: "禁止放行", reportDate: TODAY, mode: "instruct", source: "companion" },
      { morning: seamNegAuth.morning, callerCanAuthorize: true, gavelApproved: false },
    );
    expect(neg2.routedAction).toBe("rework");
    expect(neg2.decisionReceipt?.resolution).toBe("rejected");
    expect(neg2.decisionReceipt?.status).not.toBe("authorized_once");

    const wait3 = await handleMorningInstruct(
      seamNegAuth.ctx,
      { decisionId: "auth-wait-3", instructionText: "等我确认后再放行", reportDate: TODAY, mode: "instruct", source: "companion" },
      { morning: seamNegAuth.morning, callerCanAuthorize: true, gavelApproved: false },
    );
    // v0.3.28 大局收口（蓝图第三节）：单次授权卡遇到条件/附前提原话，保留原卡待本人确认（不误批，也不擅自改成 defer 延后几天）
    expect(wait3.routedAction).toBe("proceed");
    expect(wait3.followUp?.phase).toBe("awaiting_confirmation");
    expect(wait3.decisionReceipt?.status).not.toBe("authorized_once");

    // 断言审批回调 0 次收到 allow_once
    const allEngineResolveCalls = seamNegAuth.engineResolve.mock.calls;
    const allAcpResolveCalls = seamNegAuth.acpResolveApproval.mock.calls;
    const allowOnceCalls = [...allEngineResolveCalls, ...allAcpResolveCalls].filter((args) =>
      JSON.stringify(args).includes("allow_once"),
    );
    expect(allowOnceCalls).toHaveLength(0);
  });

  it("P1-05 两周静默（14 天）+ 仅在 decisions.deferred.json 的首次暂缓项执行 mode:revoke 成功撤回不抛 409", async () => {
    const shelved: MorningShelvedItem = {
      id: "shelved-two-weeks",
      decisionId: "shelved-two-weeks",
      projectName: "旧版工具箱",
      projectCardPath: "项目卡-旧版工具箱.md",
      title: "旧版导出脚本清理",
      summary: "多日未理自动沉底。",
      inactiveDays: 6,
      advice: "暂不着急。",
      predictedInstruction: "最近先不管这项，两周内别提醒我。",
    };

    const seam = createRealMorningSeam({
      companion: makeCompanion(TODAY, { featuredDecisions: [], shelvedItems: [shelved] }),
    });

    const deferred = await handleMorningInstruct(
      seam.ctx,
      {
        decisionId: "shelved-two-weeks",
        instructionText: "最近先不管这项，两周内别提醒我",
        reportDate: TODAY,
        mode: "defer",
        source: "shelved",
      },
      { morning: seam.morning, callerCanAuthorize: true, gavelApproved: false },
    );
    expect(deferred.routedAction).toBe("defer");
    expect(deferred.decisionReceipt?.status).toBe("deferred");
    expect(deferred.routedSummary).toContain("14 天");

    const ledgerDoc = readMorningDecisionsLedgerDoc(seam.memory);
    expect(ledgerDoc.receipts["shelved-two-weeks"]).toBeUndefined();
    const deferredNote = ledgerDoc.deferredNotes?.["shelved-two-weeks"];
    expect(deferredNote).toBeTruthy();
    const diffDays = (Date.parse(deferredNote!.snoozeUntil) - Date.parse(deferredNote!.decidedAt)) / 86_400_000;
    expect(diffDays).toBeGreaterThan(13.5);
    expect(diffDays).toBeLessThan(14.5);

    // 首次暂缓后直接撤回：必须成功不抛 409
    const revoked = await handleMorningInstruct(
      seam.ctx,
      {
        decisionId: "shelved-two-weeks",
        instructionText: "",
        reportDate: TODAY,
        mode: "revoke",
        source: "shelved",
      },
      { morning: seam.morning, callerCanAuthorize: true, gavelApproved: false },
    );
    expect(revoked.routedAction).toBe("revoke");
    expect(revoked.decisionReceipt?.status).toBe("revoked");
    const afterLedger = readMorningDecisionsLedgerDoc(seam.memory);
    expect(afterLedger.deferredNotes?.["shelved-two-weeks"]).toBeUndefined();
    expect(afterLedger.receipts["shelved-two-weeks"]?.status).toBe("revoked");

    // P1-05 R2 回归：连续两次「暂缓 → 撤回 → 暂缓 → 撤回」，第二次撤回后刷新彻底恢复待定、不再残留暂缓
    const deferred2 = await handleMorningInstruct(
      seam.ctx,
      {
        decisionId: "shelved-two-weeks",
        instructionText: "先放放，过几天再说",
        reportDate: TODAY,
        mode: "defer",
        source: "shelved",
      },
      { morning: seam.morning, callerCanAuthorize: true, gavelApproved: false },
    );
    expect(deferred2.routedAction).toBe("defer");
    expect(deferred2.decisionReceipt?.status).toBe("deferred");

    const revoked2 = await handleMorningInstruct(
      seam.ctx,
      {
        decisionId: "shelved-two-weeks",
        instructionText: "",
        reportDate: TODAY,
        mode: "revoke",
        source: "shelved",
      },
      { morning: seam.morning, callerCanAuthorize: true, gavelApproved: false },
    );
    expect(revoked2.routedAction).toBe("revoke");
    expect(revoked2.decisionReceipt?.status).toBe("revoked");

    const afterSecondRevokeLedger = readMorningDecisionsLedgerDoc(seam.memory);
    expect(afterSecondRevokeLedger.deferredNotes?.["shelved-two-weeks"]).toBeUndefined();
    expect(afterSecondRevokeLedger.receipts["shelved-two-weeks"]?.status).toBe("revoked");
    const refreshedAfterSecondRevoke = seam.morning.report(TODAY);
    expect(refreshedAfterSecondRevoke.decisionReceipts?.["shelved-two-weeks"]?.status).toBe("revoked");
    expect(refreshedAfterSecondRevoke.decisionReceipts?.["shelved-two-weeks"]?.status).not.toBe("deferred");
  });

  it("P1-06 原子带版本回执防竞态：旧 decisionRev 晚返回严禁覆盖新批示的 ownerVerbatim 与 routedSummary", async () => {
    const d1 = makeDecision({
      decisionId: "race-dec-1",
      priorityTier: "p1",
      projectName: "视频工坊",
      title: "确认片头配色",
      summary: "待定。",
    });
    const seam = createRealMorningSeam({
      companion: makeCompanion(TODAY, { featuredDecisions: [d1] }),
      withDedicatedBotForProject: "video",
    });

    // 拦截第一次 sendBotMessage，让 A 在派发途中挂起
    let releaseFirstBot!: () => void;
    const firstBotGate = new Promise<void>((resolve) => {
      releaseFirstBot = resolve;
    });
    let firstBotStarted!: () => void;
    const firstBotEntered = new Promise<void>((resolve) => {
      firstBotStarted = resolve;
    });

    let callIdx = 0;
    seam.sendBotMessage.mockImplementation(async () => {
      callIdx++;
      if (callIdx === 1) {
        firstBotStarted();
        await firstBotGate;
        return { runId: "run-A", thread: { threadId: "th-A" } };
      }
      return { runId: "run-B", thread: { threadId: "th-B" } };
    });

    // 先发 A（在 sendBotMessage 挂起）
    const promiseA = handleMorningInstruct(
      seam.ctx,
      { decisionId: "race-dec-1", instructionText: "A 同意推进", reportDate: TODAY, mode: "instruct", source: "companion" },
      { morning: seam.morning, callerCanAuthorize: true, gavelApproved: false },
    );
    await firstBotEntered;

    // A 尚未写回执前，老板改为 B（amend，推进 decisionRev 到 2）
    const resB = await handleMorningInstruct(
      seam.ctx,
      { decisionId: "race-dec-1", instructionText: "B 改成退回重做", reportDate: TODAY, mode: "amend", source: "companion" },
      { morning: seam.morning, callerCanAuthorize: true, gavelApproved: false },
    );
    expect(resB.decisionReceipt?.decisionRev).toBeGreaterThanOrEqual(2);
    expect(resB.decisionReceipt?.ownerVerbatim).toBe("B 改成退回重做");

    // 放行迟到的 A
    releaseFirstBot();
    await promiseA;

    // 最终持久化回执必须保持 B，绝不被迟到的 A 覆盖
    const finalReceipt = readMorningDecisionReceipts(seam.memory)["race-dec-1"];
    expect(finalReceipt).toBeTruthy();
    expect(finalReceipt?.ownerVerbatim).toBe("B 改成退回重做");
    expect(finalReceipt?.routedAction).toBe("rework");
    expect(finalReceipt?.routedSummary).toContain("返工");
    expect(finalReceipt?.followUp?.runId).toBe("run-B");

    // 直接用旧 decisionRev=1 调用 updateReceiptFollowUp 也必须返回 undefined 且不覆盖
    const staleWrite = updateReceiptFollowUp(
      seam.memory,
      "race-dec-1",
      { intent: "continue", phase: "dispatched", assessmentSummary: "stale-A", questions: [] },
      undefined,
      undefined,
      undefined,
      1,
      { ownerVerbatim: "A 同意推进", routedAction: "proceed", routedSummary: "已转给「视频工坊」助手继续推进" },
    );
    expect(staleWrite).toBeUndefined();
    expect(readMorningDecisionReceipts(seam.memory)["race-dec-1"]?.ownerVerbatim).toBe("B 改成退回重做");

    // P1-06 R2 回归：撤回后 decisionRev 递增，旧派发晚返回绝不能让已撤回记录复活显示「继续推进、已派发」
    const seamRevokeRace = createRealMorningSeam({
      companion: makeCompanion(TODAY, {
        featuredDecisions: [
          makeDecision({
            decisionId: "race-revoke-1",
            priorityTier: "p1",
            projectName: "视频工坊",
            title: "撤回防复活验证",
            summary: "待定。",
          }),
        ],
      }),
      withDedicatedBotForProject: "video",
    });

    let releaseSlowDispatch!: () => void;
    const slowDispatchGate = new Promise<void>((resolve) => {
      releaseSlowDispatch = resolve;
    });
    let slowDispatchStarted!: () => void;
    const slowDispatchEntered = new Promise<void>((resolve) => {
      slowDispatchStarted = resolve;
    });
    seamRevokeRace.sendBotMessage.mockImplementationOnce(async () => {
      slowDispatchStarted();
      await slowDispatchGate;
      return { runId: "run-late-after-revoke", thread: { threadId: "th-late" } };
    });

    const slowPromise = handleMorningInstruct(
      seamRevokeRace.ctx,
      { decisionId: "race-revoke-1", instructionText: "同意继续推进", reportDate: TODAY, mode: "instruct", source: "companion" },
      { morning: seamRevokeRace.morning, callerCanAuthorize: true, gavelApproved: false },
    );
    await slowDispatchEntered;

    const revBeforeRevoke = readMorningDecisionReceipts(seamRevokeRace.memory)["race-revoke-1"]?.decisionRev ?? 1;
    const revokeRes = await handleMorningInstruct(
      seamRevokeRace.ctx,
      { decisionId: "race-revoke-1", instructionText: "", reportDate: TODAY, mode: "revoke", source: "companion" },
      { morning: seamRevokeRace.morning, callerCanAuthorize: true, gavelApproved: false },
    );
    expect(revokeRes.routedAction).toBe("revoke");
    expect(revokeRes.decisionReceipt?.status).toBe("revoked");
    expect(revokeRes.decisionReceipt?.decisionRev).toBeGreaterThan(revBeforeRevoke);

    // 放行迟到的旧派发
    releaseSlowDispatch();
    await slowPromise;

    const persistedAfterLate = readMorningDecisionReceipts(seamRevokeRace.memory)["race-revoke-1"];
    expect(persistedAfterLate?.status).toBe("revoked");
    expect(persistedAfterLate?.decisionRev).toBeGreaterThan(revBeforeRevoke);
    expect(persistedAfterLate?.routedAction).not.toBe("proceed");
    expect(persistedAfterLate?.routedSummary ?? "").not.toContain("继续推进");
    expect(persistedAfterLate?.routedSummary ?? "").not.toContain("已派发");
    expect(persistedAfterLate?.followUp).toBeUndefined();
    const reportAfterLate = seamRevokeRace.morning.report(TODAY);
    expect(reportAfterLate.decisionReceipts?.["race-revoke-1"]?.status).toBe("revoked");
    expect(reportAfterLate.decisionReceipts?.["race-revoke-1"]?.followUp).toBeUndefined();
  });

  it("P1-07 诚实回执 + 知晓「已在千牛点同意」止噪 + 1500 字长返工助手接收与返工账本", async () => {
    const dAck = makeDecision({
      decisionId: "ack-qianniu-1",
      priorityTier: "p2",
      projectName: "订单调度台",
      title: "客户售后退款申请提醒",
      summary: "待核对。",
    });
    const dLongRework = makeDecision({
      decisionId: "long-rework-1",
      priorityTier: "p1",
      category: "accept_artifact",
      projectName: "视频工坊",
      title: "样片长意见返工",
      summary: "待验收。",
      locator: {
        projectName: "视频工坊",
        projectCardPath: "项目卡-视频工坊.md",
        artifactRelPath: "成品/sample-long-v1.mp4",
        artifactVersion: "v1",
      },
    });
    const dNoBot = makeDecision({
      decisionId: "nobot-proceed-1",
      priorityTier: "p2",
      projectName: "订单调度台",
      title: "无专属助手项目推进项",
      summary: "待定。",
    });

    const seam = createRealMorningSeam({
      companion: makeCompanion(TODAY, { featuredDecisions: [dAck, dLongRework, dNoBot] }),
      withDedicatedBotForProject: "video", // 故意不给「订单调度台」配助手，验证未派发诚实回执
    });

    // 1. 「已在千牛点同意」稳定判为 acknowledge，不唤醒助手，且写入 AlertStateStore 止噪
    expect(parseMorningInstructionIntent("已在千牛点同意")).toBe("acknowledge");
    const ackRes = await handleMorningInstruct(
      seam.ctx,
      { decisionId: "ack-qianniu-1", instructionText: "已在千牛点同意", reportDate: TODAY, mode: "instruct", source: "companion" },
      { morning: seam.morning, callerCanAuthorize: true, gavelApproved: false },
    );
    expect(ackRes.routedAction).toBe("acknowledge");
    expect(ackRes.followUp?.phase).toBe("recorded");
    expect(ackRes.routedSummary).toContain("停止重复提醒");
    expect(seam.sendBotMessage).not.toHaveBeenCalled();

    const suppressed = new AlertStateStore(seam.dataDir).list().find((a) => a.id === "ack-qianniu-1");
    expect(suppressed?.status).toBe("acked");

    // 2. 1500 字长返工意见：不因 reason 上限失败，只被 rework-evolution.json 记录 1 次且完整保留尾部原话不截断至 1200 字
    const tailMarker = "尾部原话完整保留校验-END-1500";
    const longReworkText = `重做：${"请逐帧核对字幕位置与配音口型节奏。".repeat(88)}${tailMarker}`;
    expect(longReworkText.length).toBeGreaterThanOrEqual(1500);
    expect(longReworkText.length).toBeLessThanOrEqual(2000);

    const longRes = await handleMorningInstruct(
      seam.ctx,
      { decisionId: "long-rework-1", instructionText: longReworkText, reportDate: TODAY, mode: "instruct", source: "companion" },
      { morning: seam.morning, callerCanAuthorize: true, gavelApproved: false },
    );
    expect(longRes.routedAction).toBe("rework");
    expect(longRes.reworkRecorded).toBe(true);
    expect(longRes.followUp?.phase).toBe("dispatched");
    expect(seam.sendBotMessage).toHaveBeenCalledTimes(1);
    expect(seam.sendBotMessage.mock.calls[0]?.[0]).toBe("bot-video-assistant");
    const botPromptText = String(seam.sendBotMessage.mock.calls[0]?.[1]?.text ?? "");
    expect(botPromptText).toContain("请逐帧核对字幕位置与配音口型节奏");
    expect(botPromptText).toContain(tailMarker);

    const evoEntries = listReworkEvolution(seam.dataDir, Date.now(), true).entries;
    const longEvo = evoEntries.find((e) => e.issueKey === "long-rework-1" || e.sourceRefs.includes("decision:long-rework-1"));
    expect(longEvo).toBeTruthy();
    expect(longEvo?.occurrences).toHaveLength(1);
    expect(longEvo?.occurrences[0]?.ownerQuote).toContain(tailMarker);
    expect(longEvo?.occurrences[0]?.ownerQuote.length).toBeGreaterThanOrEqual(1500);

    // 3. 未派发 / blocked 时，绝不虚报「已派发」或「已转给...助手继续推进」
    const blockedRes = await handleMorningInstruct(
      seam.ctx,
      { decisionId: "nobot-proceed-1", instructionText: "按建议推进", reportDate: TODAY, mode: "instruct", source: "companion" },
      { morning: seam.morning, callerCanAuthorize: true, gavelApproved: false },
    );
    expect(blockedRes.followUp?.phase).toBe("blocked");
    expect(blockedRes.routedSummary).toContain("尚未派发");
    expect(blockedRes.routedSummary).not.toContain("已转给");

    // 4. pending_sync（flushPending 返回 pending）时也不虚报已派发，且 batch summary 不计入已派发
    const pendingSeam = createRealMorningSeam({
      companion: makeCompanion(TODAY, {
        featuredDecisions: [
          makeDecision({ decisionId: "sync-pending-1", priorityTier: "p1", projectName: "视频工坊", title: "待同步项", summary: "待定" }),
        ],
      }),
      withDedicatedBotForProject: "video",
      flushPending: async () => ({ status: "pending", detail: "远端同步队列排队中" }),
    });
    const batchPending = await handleMorningInstructBatch(
      pendingSeam.ctx,
      { reportDate: TODAY, rawText: "#1 按建议推进" },
      { morning: pendingSeam.morning, callerCanAuthorize: true, gavelApproved: false },
    );
    expect(batchPending.dispatched[0]?.ok).toBe(true);
    expect(batchPending.dispatched[0]?.receipt?.followUp?.phase).toBe("pending_sync");
    expect(batchPending.dispatched[0]?.routedSummary).toContain("尚未派发");
    expect(batchPending.summary).toContain("已记账未派发 1 条");
    expect(batchPending.summary).not.toMatch(/已派发 \d+ 条/);
    expect(pendingSeam.sendBotMessage).not.toHaveBeenCalled();
  });

  it("amend（修改批示）、revoke（撤回批示）与 P5 沉底项 shelvedItems 直接「批一句」完整闭环", async () => {
    const d1 = makeDecision({
      decisionId: "dec-amendable",
      priorityTier: "p1",
      projectName: "视频工坊",
      title: "确认片头配色方案",
      summary: "深蓝版与暖白版二选一。",
    });
    const shelved: MorningShelvedItem = {
      id: "shelved-old-1",
      decisionId: "shelved-old-1",
      projectName: "旧版工具箱",
      projectCardPath: "项目卡-旧版工具箱.md",
      title: "是否归档旧版脚本仓库",
      summary: "连续 5 天未打开，已自动沉底。",
      inactiveDays: 5,
      advice: "暂不着急，可继续搁置或直接收口。",
      predictedInstruction: "最近先不管这项，两周内别提醒我。",
    };

    const seam = createRealMorningSeam({
      companion: makeCompanion(TODAY, {
        featuredDecisions: [d1],
        shelvedItems: [shelved],
      }),
    });

    const first = await handleMorningInstruct(
      seam.ctx,
      {
        decisionId: "dec-amendable",
        instructionText: "先用深蓝版继续推进",
        reportDate: TODAY,
        mode: "instruct",
        source: "companion",
      },
      { morning: seam.morning, callerCanAuthorize: true, gavelApproved: false },
    );
    expect(first.routedAction).toBe("proceed");

    const amended = await handleMorningInstruct(
      seam.ctx,
      {
        decisionId: "dec-amendable",
        instructionText: "改成暖白版重做一版",
        reportDate: TODAY,
        mode: "amend",
        source: "companion",
      },
      { morning: seam.morning, callerCanAuthorize: true, gavelApproved: false },
    );
    expect(amended.routedAction).toBe("rework");
    expect(amended.decisionReceipt?.ownerVerbatim).toBe("改成暖白版重做一版");
    expect(amended.decisionReceipt?.amendedAt).toBeTruthy();

    const revoked = await handleMorningInstruct(
      seam.ctx,
      {
        decisionId: "dec-amendable",
        instructionText: "",
        reportDate: TODAY,
        mode: "revoke",
        source: "companion",
      },
      { morning: seam.morning, callerCanAuthorize: true, gavelApproved: false },
    );
    expect(revoked.routedAction).toBe("revoke");
    expect(revoked.decisionReceipt?.status).toBe("revoked");
    const receiptsAfterRevoke = readMorningDecisionReceipts(seam.memory);
    expect(receiptsAfterRevoke["dec-amendable"]?.status).toBe("revoked");

    const shelvedRes = await handleMorningInstruct(
      seam.ctx,
      {
        decisionId: "shelved-old-1",
        instructionText: "按建议整理归档清单后推进",
        reportDate: TODAY,
        mode: "instruct",
        source: "shelved",
      },
      { morning: seam.morning, callerCanAuthorize: true, gavelApproved: false },
    );
    expect(shelvedRes.routedAction).toBe("proceed");
    expect(shelvedRes.decisionReceipt?.ownerVerbatim).toBe("按建议整理归档清单后推进");
    expect(shelvedRes.decisionReceipt?.projectName).toBe("旧版工具箱");
  });

  it("底部批量总批示：严格按编号派发、越界/前导无编号透明进入 unmatchedSegments、单条高危拦截进入 highRiskPending 且不阻断其他项", async () => {
    const d1 = makeDecision({
      decisionId: "batch-1",
      priorityTier: "p1",
      projectName: "视频工坊",
      title: "样片字幕微调",
      summary: "待定",
    });
    const d2 = makeDecision({
      decisionId: "batch-2",
      priorityTier: "p1",
      projectName: "订单调度台",
      title: "限流参数更新",
      summary: "待定",
    });
    // [旧预期：#3 普通卡片凭「正式发版上线」关键词进入 highRiskPending → 新预期：普通卡片自由文本直通（#4 已经玩过发布了 正常派发），仅结构化高危卡片（#3 requiresHighRiskConfirm: true）进入 highRiskPending 且不阻断其他项 → 依据：2026-12-31 13:43 老板拍板（v0.3.27 拆除晨报自由文本关键词硬拦截，仅保留结构化高危卡片/提案 428）]
    const d3 = makeDecision({
      decisionId: "batch-3",
      priorityTier: "p2",
      projectName: "订单调度台",
      title: "正式发版窗口",
      summary: "待定",
      options: [
        {
          optionId: "opt-batch-release",
          label: "确认正式发版",
          decisionText: "同意正式发版上线",
          kind: "decide",
          requiresHighRiskConfirm: true,
        },
      ],
    });
    const d4 = makeDecision({
      decisionId: "batch-4",
      priorityTier: "p2",
      projectName: "订单调度台",
      title: "版本体验复盘",
      summary: "待定",
    });
    const seam = createRealMorningSeam({
      companion: makeCompanion(TODAY, { featuredDecisions: [d1, d2, d3, d4] }),
    });

    const parsed = parseBatchInstructionSegments("乱写无编号；#1 先放放；#2 按建议推进；#9 不存在");
    expect(parsed.segments.map((s) => s.num)).toEqual([1, 2, 9]);
    expect(parsed.unmatched).toEqual(["乱写无编号"]);

    const batchRes = await handleMorningInstructBatch(
      seam.ctx,
      {
        reportDate: TODAY,
        rawText: "乱写无编号；#1 先放放；#2 按建议推进；#3 同意正式发版上线；#4 已经玩过发布了；#9 不存在",
      },
      { morning: seam.morning, callerCanAuthorize: true, gavelApproved: false },
    );

    expect(batchRes.dispatched).toHaveLength(3);
    const out1 = batchRes.dispatched.find((d) => d.num === 1);
    const out2 = batchRes.dispatched.find((d) => d.num === 2);
    const out4 = batchRes.dispatched.find((d) => d.num === 4);
    expect(out1).toMatchObject({ ok: true, decisionId: "batch-1", routedAction: "defer" });
    expect(out2).toMatchObject({ ok: true, decisionId: "batch-2", routedAction: "proceed" });
    expect(out4).toMatchObject({ ok: true, decisionId: "batch-4", routedAction: "proceed" });

    expect(batchRes.highRiskPending).toHaveLength(1);
    expect(batchRes.highRiskPending[0]).toMatchObject({
      num: 3,
      decisionId: "batch-3",
      ok: false,
      highRiskRequired: true,
    });

    expect(batchRes.unmatchedSegments).toEqual(expect.arrayContaining(["#9 不存在", "乱写无编号"]));
    expect(batchRes.unmatchedSegments).toHaveLength(2);
    const receipts = readMorningDecisionReceipts(seam.memory);
    expect(receipts["batch-3"]).toBeUndefined();
    expect(receipts["batch-2"]?.ownerVerbatim).toBe("按建议推进");
    expect(receipts["batch-4"]?.ownerVerbatim).toBe("已经玩过发布了");
  });

  it("P1-08 历史晨报后端 409 只读硬保护（handleMorningInstruct / handleMorningInstructBatch / morning.undo）与旧版格式只读兼容", async () => {
    const legacyCompanion = {
      schemaVersion: 1,
      date: LEGACY_PAST_DAY,
      finalizedAt: `${LEGACY_PAST_DAY}T08:00:00+08:00`,
      editorModel: "legacy-editor",
      featuredDecisions: [
        {
          decisionId: "legacy-dec-1",
          category: "direction",
          title: "旧版待定方向确认",
          summary: "无 priorityTier 与 predictedInstruction 的历史条目。",
          options: [
            { optionId: "opt-a", label: "按原案推进", decisionText: "按原案推进", kind: "decide", intent: "continue" },
          ],
          locator: {
            projectName: "视频工坊",
            projectCardPath: "项目卡-视频工坊.md",
          },
        },
      ],
      highlights: [
        {
          id: "legacy-hl-1",
          section: "achievement",
          title: "历史成果",
          summary: "完成阶段交付。",
        },
      ],
      missingSources: [],
      projectBriefCount: 1,
    };

    const seam = createRealMorningSeam({
      day: LEGACY_PAST_DAY,
      companion: legacyCompanion,
      markdown: `# ${LEGACY_PAST_DAY} 每日晨报\n\n## 今日真需出面\n旧版晨报导语。\n`,
    });

    // 1. 旧版历史晨报可正常只读读取（兼容缺新字段）
    const report = seam.morning.report(LEGACY_PAST_DAY);
    expect(report.date).toBe(LEGACY_PAST_DAY);
    expect(report.companion?.featuredDecisions).toHaveLength(1);
    expect(report.companion?.leadSummary).toBeUndefined();
    expect(report.companion?.shelvedItems).toBeUndefined();

    // 2. 传入 reportDate 早于今日：handleMorningInstruct / handleMorningInstructBatch / undo 均抛 409
    await expect(
      handleMorningInstruct(
        seam.ctx,
        {
          decisionId: "legacy-dec-1",
          instructionText: "同意按原案推进",
          reportDate: LEGACY_PAST_DAY,
          mode: "instruct",
          source: "companion",
        },
        { morning: seam.morning, callerCanAuthorize: true, gavelApproved: false },
      ),
    ).rejects.toMatchObject({ status: 409 });

    await expect(
      handleMorningInstructBatch(
        seam.ctx,
        {
          reportDate: YESTERDAY,
          rawText: "#1 按原案推进",
        },
        { morning: seam.morning, callerCanAuthorize: true, gavelApproved: false },
      ),
    ).rejects.toMatchObject({ status: 409 });

    expect(() =>
      seam.morning.undo(
        {
          entryId: "ch-past-1",
          date: YESTERDAY,
        },
        true,
      ),
    ).toThrow(/历史晨报仅支持只读/);
    try {
      seam.morning.undo({ entryId: "ch-past-1", date: YESTERDAY }, true);
    } catch (err) {
      expect((err as { status?: number }).status).toBe(409);
    }

    // 2b. P1-08 R2 回归：昨日历史晨报事项，即使请求省略 reportDate 或伪造 reportDate=今日，也一律抛 409 拒绝
    const yesterdayOnlySeam = createRealMorningSeam({
      day: YESTERDAY,
      companion: makeCompanion(YESTERDAY, {
        featuredDecisions: [
          makeDecision({
            decisionId: "yesterday-only-dec-1",
            priorityTier: "p1",
            projectName: "视频工坊",
            title: "昨日历史待办",
            summary: "仅属于昨日晨报。",
          }),
        ],
      }),
      markdown: `# ${YESTERDAY} 每日晨报\n\n## 今日真需出面\n昨日历史晨报。\n`,
    });

    await expect(
      handleMorningInstruct(
        yesterdayOnlySeam.ctx,
        {
          decisionId: "yesterday-only-dec-1",
          instructionText: "按建议推进",
          mode: "instruct",
          source: "companion",
        },
        { morning: yesterdayOnlySeam.morning, callerCanAuthorize: true, gavelApproved: false },
      ),
    ).rejects.toMatchObject({ status: 409 });

    await expect(
      handleMorningInstruct(
        yesterdayOnlySeam.ctx,
        {
          decisionId: "yesterday-only-dec-1",
          instructionText: "按建议推进",
          reportDate: TODAY,
          mode: "instruct",
          source: "companion",
        },
        { morning: yesterdayOnlySeam.morning, callerCanAuthorize: true, gavelApproved: false },
      ),
    ).rejects.toMatchObject({ status: 409 });

    // 批量接口对昨日日期抛 409；省略 reportDate 或伪造 reportDate=今日 时绝不回落命中昨日事项
    await expect(
      handleMorningInstructBatch(
        yesterdayOnlySeam.ctx,
        {
          reportDate: YESTERDAY,
          rawText: "#1 按建议推进",
        },
        { morning: yesterdayOnlySeam.morning, callerCanAuthorize: true, gavelApproved: false },
      ),
    ).rejects.toMatchObject({ status: 409 });

    const omitDateBatch = await handleMorningInstructBatch(
      yesterdayOnlySeam.ctx,
      {
        rawText: "#1 按建议推进",
      },
      { morning: yesterdayOnlySeam.morning, callerCanAuthorize: true, gavelApproved: false },
    );
    expect(omitDateBatch.dispatched).toHaveLength(0);
    expect(readMorningDecisionReceipts(yesterdayOnlySeam.memory)["yesterday-only-dec-1"]).toBeUndefined();

    const forgedTodayBatch = await handleMorningInstructBatch(
      yesterdayOnlySeam.ctx,
      {
        reportDate: TODAY,
        rawText: "#1 按建议推进",
      },
      { morning: yesterdayOnlySeam.morning, callerCanAuthorize: true, gavelApproved: false },
    );
    expect(forgedTodayBatch.dispatched).toHaveLength(0);
    expect(readMorningDecisionReceipts(yesterdayOnlySeam.memory)["yesterday-only-dec-1"]).toBeUndefined();

    // 3. 当日旧格式 companion（无 v0.3.25 新字段）依然支持正常批示
    const todayLegacySeam = createRealMorningSeam({
      day: TODAY,
      companion: { ...legacyCompanion, date: TODAY, finalizedAt: `${TODAY}T08:00:00+08:00` },
      markdown: `# ${TODAY} 每日晨报\n\n## 今日真需出面\n旧格式今日晨报。\n`,
    });
    const res = await handleMorningInstruct(
      todayLegacySeam.ctx,
      {
        decisionId: "legacy-dec-1",
        instructionText: "同意按原案推进",
        reportDate: TODAY,
        mode: "instruct",
        source: "companion",
      },
      { morning: todayLegacySeam.morning, callerCanAuthorize: true, gavelApproved: false },
    );
    expect(res.routedAction).toBe("proceed");
    expect(res.decisionReceipt?.ownerVerbatim).toBe("同意按原案推进");
    expect(parseMorningInstructionIntent("知道了不用提醒")).toBe("acknowledge");
  });
});
