import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as P from "../src/shared/protocol";
import { buildAccountSwitchBootstrap } from "../src/kernel/agent/accountSwitch";
import {
  classifyUserTranscriptItem,
  isHumanDirectTranscriptItem,
  isRelayedTranscriptItem,
  resolveTrustedInboundSource,
} from "../src/kernel/agent/userOriginPolicy";
import { BotManager, type BotManagerDeps } from "../src/kernel/botManager";
import { listFallbackCapabilityDescriptors } from "../src/kernel/capabilityCatalog";
import { ConversationMeta } from "../src/kernel/conversationMeta";
import { IndexDb, now } from "../src/kernel/db";
import { EventBus } from "../src/kernel/eventBus";
import {
  readMorningDecisionReceipts,
  syncThreadBusEventToMorning,
} from "../src/kernel/memory/decisionCoordinator";
import { LedgerStore } from "../src/kernel/memory/ledger";
import { MarkdownStore } from "../src/kernel/memory/markdownStore";
import {
  collectLongUserMessages,
  collectRemoteProjectBriefInputs,
} from "../src/kernel/memory/morningOrchestratorHelpers";
import { handleThreadForkOrHandoff } from "../src/kernel/modules/conversationHandoff";
import { handle as handleConversationsModule } from "../src/kernel/modules/conversations";
import { buildHandoffContext } from "../src/kernel/modules/handoffContextBuilder";
import { threadPage } from "../src/kernel/modules/threadPageHelpers";
import { TranscriptStore } from "../src/kernel/transcriptStore";
import { fixture } from "./kernelFixture";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()!();
  }
});

function makeThread(overrides?: Partial<P.ConversationThreadRecord>): P.ConversationThreadRecord {
  const ts = "2026-12-16T08:00:00.000+08:00";
  return {
    threadId: "thread-alpha-001",
    projectId: "project-alpha",
    entryId: "codex",
    modelId: "gpt-6.3-astra",
    title: "Project Alpha 主线对话",
    status: "idle",
    archived: false,
    originKind: "user",
    queuedCount: 0,
    lastActivityAt: ts,
    createdAt: ts,
    updatedAt: ts,
    ...overrides,
  };
}

function makeUserItem(
  threadId: string,
  idx: number,
  text: string,
  extra?: Partial<Extract<P.TranscriptItem, { type: "user" }>>,
): Extract<P.TranscriptItem, { type: "user" }> {
  const sec = String(idx).padStart(2, "0");
  return {
    type: "user",
    itemId: `item-u-${String(idx).padStart(3, "0")}`,
    threadId,
    text,
    createdAt: `2026-12-16T08:01:${sec}.000+08:00`,
    ...extra,
  };
}

function makeAssistantItem(
  threadId: string,
  idx: number,
  text: string,
  status: "completed" | "cancelled" | "error" = "completed",
): Extract<P.TranscriptItem, { type: "assistant" }> {
  const sec = String(idx).padStart(2, "0");
  return {
    type: "assistant",
    itemId: `item-a-${String(idx).padStart(3, "0")}`,
    threadId,
    text,
    status,
    createdAt: `2026-12-16T08:02:${sec}.000+08:00`,
  };
}

function parseThreadDetailWire(
  thread: P.ConversationThreadRecord,
  page: ReturnType<typeof threadPage>,
): P.ThreadDetail {
  return P.ThreadDetail.parse({
    epoch: "epoch-alpha",
    seq: 42,
    thread,
    pendingApprovals: [],
    touchedFiles: [],
    ...page,
  });
}

describe("Wave 2A · A2 历史反例同构盲测回放与真接缝（threadPage → ThreadDetail.parse → buildHandoffContext）", () => {
  it("场景 1：14 条用户消息中第 10 条在 cancelled 回复后带 creationSource=cli & userTextAuthoritative=true，全链路找回 14/14（0 漏条）", () => {
    const thread = makeThread({ threadId: "thread-repro-14" });
    const allItems: P.TranscriptItem[] = [];

    for (let i = 1; i <= 14; i++) {
      if (i === 10) {
        allItems.push(
          makeUserItem(thread.threadId, i, "第10条：停一下，先按新方案重构主链路", {
            creationSource: "cli",
            userTextAuthoritative: true,
          }),
        );
        allItems.push(makeAssistantItem(thread.threadId, i, "收到，已按新方案切换。", "completed"));
      } else {
        allItems.push(
          makeUserItem(thread.threadId, i, `第${i}条本人原话指令`, {
            creationSource: "user",
            userTextAuthoritative: true,
          }),
        );
        allItems.push(
          makeAssistantItem(
            thread.threadId,
            i,
            i === 9 ? "正在执行旧方案…" : `第${i}轮回复`,
            i === 9 ? "cancelled" : "completed",
          ),
        );
      }
    }

    // 1. threadPage(userOnly=true) → P.ThreadDetail.parse() 协议解析真接缝
    const rawPage = threadPage(allItems, new URLSearchParams("userOnly=true"), undefined, thread);
    const parsedDetail = parseThreadDetailWire(thread, rawPage);

    expect(parsedDetail.items).toHaveLength(14);
    // R1 P0-1：所有经历史读取返回的转录消息（含 creationSource === "user"）绝不可 carry canAuthorize: true
    for (const item of parsedDetail.items) {
      expect(item.type).toBe("user");
      if (item.type === "user") {
        expect(item.userOrigin?.canAuthorize, `item=${item.itemId} 历史消息不可授权`).toBe(false);
      }
    }
    const tenth = parsedDetail.items.find((item) => item.itemId === "item-u-010");
    expect(tenth).toBeDefined();
    expect(tenth?.type).toBe("user");
    if (tenth?.type === "user") {
      expect(tenth.text).toContain("第10条：停一下，先按新方案重构主链路");
      expect(tenth.userOrigin?.kind).toBe("human_direct");
    }

    // 2. buildHandoffContext() 真接缝
    const handoff = buildHandoffContext({
      thread,
      projectName: "project-alpha",
      sourceLabel: "Codex",
      allItems,
      touchedFiles: [],
    });
    expect(handoff.userPromptCount).toBe(14);
    expect(handoff.contextText).toContain("共 14 条");
    expect(handoff.contextText).toContain("第10条：停一下，先按新方案重构主链路");
  });

  it("场景 2：10 条 user + 1 条 cli 插话 + 1 条 mcp 代转消息，human_direct 找回 11 条、relayedItems 经 Zod 解析不剥离、邻近回查与交接隔离全通过", () => {
    const thread = makeThread({ threadId: "thread-repro-11-plus-relay" });
    const allItems: P.TranscriptItem[] = [];

    for (let i = 1; i <= 10; i++) {
      allItems.push(
        makeUserItem(thread.threadId, i, `第${i}条界面本人原话`, {
          creationSource: "user",
          userTextAuthoritative: true,
        }),
      );
      allItems.push(makeAssistantItem(thread.threadId, i, `第${i}条回复`));
    }

    // 第 11 条：历史 cli 本人插话
    const cliInterjection = makeUserItem(thread.threadId, 11, "不用查，那是很早之前了", {
      itemId: "item-cli-interject-011",
      creationSource: "cli",
      userTextAuthoritative: true,
    });
    allItems.push(cliInterjection);
    allItems.push(makeAssistantItem(thread.threadId, 11, "好的，已跳过历史旧记录检查。"));

    // 第 12 条：mcp 代转消息
    const mcpRelayed = makeUserItem(
      thread.threadId,
      12,
      "老板让我转达产品方向：下周重点看性能与稳定性，仅同步方向，无新增任务或开工授权",
      {
        itemId: "item-mcp-relay-012",
        creationSource: "mcp",
        createdBy: "mcp_bridge",
        userTextAuthoritative: true,
      },
    );
    allItems.push(mcpRelayed);
    allItems.push(makeAssistantItem(thread.threadId, 12, "已记录转达的方向说明，未启动新开工动作。"));

    // 1. threadPage(userOnly=true) → P.ThreadDetail.parse()
    const rawUserOnly = threadPage(allItems, new URLSearchParams("userOnly=true"), undefined, thread);
    const parsedDetail = parseThreadDetailWire(thread, rawUserOnly);

    // 硬断言：items 返回 11 条 human_direct，找回 cli 插话且全部历史消息 canAuthorize === false
    expect(parsedDetail.items).toHaveLength(11);
    for (const item of parsedDetail.items) {
      expect(item.type).toBe("user");
      if (item.type === "user") {
        expect(item.userOrigin?.canAuthorize, `item=${item.itemId} 历史消息不可授权`).toBe(false);
      }
    }
    const recoveredCli = parsedDetail.items.find((i) => i.itemId === "item-cli-interject-011");
    expect(recoveredCli).toBeDefined();
    expect(recoveredCli?.type).toBe("user");
    if (recoveredCli?.type === "user") {
      expect(recoveredCli.text).toBe("不用查，那是很早之前了");
      expect(recoveredCli.userOrigin?.kind).toBe("human_direct");
      expect(recoveredCli.userOrigin?.canAuthorize).toBe(false);
    }
    expect(parsedDetail.items.some((i) => i.itemId === "item-mcp-relay-012")).toBe(false);

    // 硬断言：relayedItems 经 P.ThreadDetail.parse() 后未被剥离
    expect(parsedDetail.relayedItems).toBeDefined();
    expect(parsedDetail.relayedItems).toHaveLength(1);
    const relayed = parsedDetail.relayedItems![0]!;
    expect(relayed.itemId).toBe("item-mcp-relay-012");
    expect(relayed.type).toBe("user");
    if (relayed.type === "user") {
      expect(relayed.userOrigin?.kind).toBe("relayed");
      expect(relayed.userOrigin?.canAuthorize).toBe(false);
    }

    // 硬断言：threadPage 指定该代转消息 itemId 做邻近回查（userOnly=true 与 userOnly=false）均能定位原文并保留 userOrigin
    for (const userOnlyFlag of ["true", "false"]) {
      const aroundRaw = threadPage(
        allItems,
        new URLSearchParams(`itemId=item-mcp-relay-012&around=1&userOnly=${userOnlyFlag}`),
        undefined,
        thread,
      );
      const aroundParsed = parseThreadDetailWire(thread, aroundRaw);
      expect(aroundParsed.anchorPresent).toBe(true);
      const located = aroundParsed.items.find((i) => i.itemId === "item-mcp-relay-012");
      expect(located).toBeDefined();
      expect(located?.type).toBe("user");
      if (located?.type === "user") {
        expect(located.text).toContain("仅同步方向，无新增任务或开工授权");
        expect(located.userOrigin?.kind).toBe("relayed");
        expect(located.userOrigin?.canAuthorize).toBe(false);
      }
    }

    // 硬断言：buildHandoffContext 【老板全部原话】含 11 条且不含代转，代转消息单独区块并标明不构成新授权
    const handoff = buildHandoffContext({
      thread,
      projectName: "project-alpha",
      sourceLabel: "Codex",
      allItems,
      touchedFiles: [],
    });
    expect(handoff.userPromptCount).toBe(11);
    expect(handoff.contextText).toContain("不用查，那是很早之前了");

    const bossHeaderIdx = handoff.contextText.indexOf("【老板全部原话");
    expect(bossHeaderIdx).toBeGreaterThanOrEqual(0);
    const nextSectionMatch = handoff.contextText.slice(bossHeaderIdx + 1).search(/\n【/);
    const bossSectionText =
      nextSectionMatch >= 0
        ? handoff.contextText.slice(bossHeaderIdx, bossHeaderIdx + 1 + nextSectionMatch)
        : handoff.contextText.slice(bossHeaderIdx);

    expect(bossSectionText).toContain("共 11 条");
    expect(bossSectionText).toContain("不用查，那是很早之前了");
    expect(bossSectionText).not.toContain("老板让我转达产品方向");

    // 代转区块独立出现，包含代转原文且明确标明不构成新授权
    const afterBossSection = handoff.contextText.slice(bossHeaderIdx + bossSectionText.length);
    expect(afterBossSection).toContain("老板让我转达产品方向");
    expect(afterBossSection).toMatch(/代转|转达/);
    expect(afterBossSection).toMatch(/不构成.*授权|不可.*授权|无.*授权/);
  });

  it("R1 P0-1：历史桌面「可以」读回时 canAuthorize 必为 false（仅 isLiveInboundTurn=true 为 true），且 accountSwitch 将代转标为 [代转] 而非 [用户]", () => {
    const thread = makeThread({ threadId: "thread-p0-1-history-auth" });
    const desktopYes = makeUserItem(thread.threadId, 1, "可以", {
      itemId: "item-desktop-yes",
      creationSource: "user",
      userTextAuthoritative: true,
    });
    const mcpRelay = makeUserItem(thread.threadId, 2, "转达一下：先看性能报告，不代表批准发布", {
      itemId: "item-mcp-relay",
      creationSource: "mcp",
      createdBy: "mcp_client",
      userTextAuthoritative: true,
    });
    const cliAgentRelay = makeUserItem(thread.threadId, 3, "子代理回报：已完成对比", {
      itemId: "item-cli-agent",
      creationSource: "cli",
      createdBy: "agent:thread-parent-01",
      userTextAuthoritative: true,
    });

    // 1. 历史读取（不传 isLiveInboundTurn 或传 false）即使是 creationSource=user 的「可以」也必须 canAuthorize=false
    expect(classifyUserTranscriptItem(desktopYes, { thread })?.canAuthorize).toBe(false);
    expect(classifyUserTranscriptItem(desktopYes, { thread, isLiveInboundTurn: false })?.canAuthorize).toBe(false);
    // 只有实时入站桌面直发才为 true
    expect(classifyUserTranscriptItem(desktopYes, { thread, isLiveInboundTurn: true })?.canAuthorize).toBe(true);

    // 经 threadPage 读取全部消息（含 userOnly=false 与 userOnly=true），历史桌面「可以」仍为 canAuthorize=false
    for (const q of ["userOnly=true", "userOnly=false"]) {
      const page = threadPage([desktopYes, mcpRelay], new URLSearchParams(q), undefined, thread);
      const parsed = parseThreadDetailWire(thread, page);
      for (const item of parsed.items) {
        if (item.type === "user") {
          expect(item.userOrigin?.canAuthorize, `query=${q}, item=${item.itemId}`).toBe(false);
        }
      }
    }

    // 2. accountSwitch 上下文构建：桌面原话标 [用户]，代转消息标 [代转] 而非 [用户]
    const bootstrap = buildAccountSwitchBootstrap([desktopYes, mcpRelay, cliAgentRelay], {
      previousAccount: "acc-old",
      targetAccount: "acc-new",
    });
    expect(bootstrap).toMatch(/## \[用户\][^\n]*\n可以/);
    expect(bootstrap).toMatch(/## \[代转[^\]]*\][^\n]*\n转达一下：先看性能报告，不代表批准发布/);
    expect(bootstrap).not.toMatch(/## \[用户\][^\n]*\n转达一下：先看性能报告/);
    expect(bootstrap).toMatch(/## \[代转[^\]]*\][^\n]*\n子代理回报：已完成对比/);
    expect(bootstrap).not.toMatch(/## \[用户\][^\n]*\n子代理回报：已完成对比/);
  });
});

describe("Wave 2A · A2 同一句「可以」跨 7 通道真接缝与防伪造授权隔离", () => {
  const thread = makeThread({ threadId: "thread-auth-7channels" });
  const makeInbound = (
    resolved: { creationSource: string; createdBy?: string },
    extra?: Partial<Extract<P.TranscriptItem, { type: "user" }>>,
  ): Extract<P.TranscriptItem, { type: "user" }> => ({
    type: "user",
    itemId: `item-${randomUUID().slice(0, 8)}`,
    threadId: thread.threadId,
    text: "可以",
    createdAt: "2026-12-16T09:00:00.000+08:00",
    userTextAuthoritative: true,
    creationSource: resolved.creationSource,
    ...(resolved.createdBy ? { createdBy: resolved.createdBy } : {}),
    ...extra,
  });

  it("① 本机桌面 caller=desktop 是唯一 canAuthorize=true 的实时直发授权通道", () => {
    const src = resolveTrustedInboundSource({ caller: "desktop", requestedSource: "user" });
    expect(src.creationSource).toBe("user");
    const origin = classifyUserTranscriptItem(makeInbound(src), { thread, isLiveInboundTurn: true });
    expect(origin).toEqual({
      kind: "human_direct",
      channel: "desktop",
      sourceReliability: "verified",
      canAuthorize: true,
    });
  });

  it("② R1 P0-2：跨机 caller=remote 不带桌面专用头自报 user 时降级为 cli（canAuthorize=false），且区分 mcp/cli/缺省", () => {
    // R1 P0-2：remote 不带可信桌面专用头自报 creationSource="user" 时，必须降级为 "cli" 且 canAuthorize=false
    const remoteSpoofedUser = resolveTrustedInboundSource({ caller: "remote", requestedSource: "user" });
    expect(remoteSpoofedUser.creationSource).toBe("cli");
    const spoofedOrigin = classifyUserTranscriptItem(makeInbound(remoteSpoofedUser), {
      thread,
      isLiveInboundTurn: true,
    });
    expect(spoofedOrigin?.canAuthorize).toBe(false);

    const remoteMcp = resolveTrustedInboundSource({ caller: "remote", requestedSource: "mcp" });
    expect(remoteMcp.creationSource).toBe("mcp");
    const mcpOrigin = classifyUserTranscriptItem(makeInbound(remoteMcp), { thread, isLiveInboundTurn: true });
    expect(mcpOrigin?.kind).toBe("relayed");
    expect(mcpOrigin?.canAuthorize).toBe(false);

    const remoteCli = resolveTrustedInboundSource({ caller: "remote", requestedSource: "cli" });
    expect(remoteCli.creationSource).toBe("cli");
    const cliOrigin = classifyUserTranscriptItem(makeInbound(remoteCli), { thread, isLiveInboundTurn: true });
    expect(cliOrigin?.canAuthorize).toBe(false);

    // 关键防线：remote 缺省 creationSource 时，绝不能盲目升格为 "user"
    const remoteMissing = resolveTrustedInboundSource({ caller: "remote" });
    expect(remoteMissing.creationSource).not.toBe("user");
    const missingOrigin = classifyUserTranscriptItem(makeInbound(remoteMissing), {
      thread,
      isLiveInboundTurn: true,
    });
    expect(missingOrigin?.canAuthorize).toBe(false);
  });

  it("③ caller=mcp 或 caller=cli 在请求体恶意伪造 creationSource=user 时被服务端强制打回且 canAuthorize=false", () => {
    for (const caller of ["mcp", "cli"] as const) {
      const resolved = resolveTrustedInboundSource({
        caller,
        requestedSource: "user",
      });
      expect(resolved.creationSource).toBe(caller);
      const origin = classifyUserTranscriptItem(makeInbound(resolved), {
        thread,
        isLiveInboundTurn: true,
      });
      expect(origin?.canAuthorize).toBe(false);
      if (caller === "mcp") {
        expect(origin?.kind).toBe("relayed");
      }
    }
  });

  it("④ AI 子进程内（SYN_V2_THREAD_ID → createdBy=agent:...）发 CLI 消息归 relayed 而非 human_direct", () => {
    const resolved = resolveTrustedInboundSource({
      caller: "cli",
      requestedSource: "cli",
      requestedCreatedBy: "agent:thread-parent-999",
    });
    const item = makeInbound(resolved);
    const origin = classifyUserTranscriptItem(item, { thread, isLiveInboundTurn: true });
    expect(origin?.kind).toBe("relayed");
    expect(origin?.canAuthorize).toBe(false);
    expect(isRelayedTranscriptItem(item, { thread, isLiveInboundTurn: true })).toBe(true);
    expect(isHumanDirectTranscriptItem(item, { thread, isLiveInboundTurn: true })).toBe(false);
  });

  it("⑤ 讨论组无主管新建线程派发（creationSource=room, createdBy=room_dispatch）归 automated 绝不冒充本人", () => {
    const item = makeInbound({ creationSource: "room", createdBy: "room_dispatch" });
    const origin = classifyUserTranscriptItem(item, {
      thread: makeThread({ originKind: "room" }),
      isLiveInboundTurn: true,
    });
    expect(origin?.kind).toBe("automated");
    expect(origin?.canAuthorize).toBe(false);
    expect(isHumanDirectTranscriptItem(item, { thread })).toBe(false);
  });

  it("⑥ 定时任务 schedule / 隐藏交接 hidden / 内部维护 /compact / 模型探针全归 automated 且 canAuthorize=false", () => {
    const cases: Array<{ label: string; item: Extract<P.TranscriptItem, { type: "user" }> }> = [
      {
        label: "schedule",
        item: makeInbound({ creationSource: "schedule", createdBy: "sched-daily-01" }),
      },
      {
        label: "hidden handoff",
        item: makeInbound(
          { creationSource: "bot", createdBy: "handoff_auto" },
          { hidden: true, text: "从 Codex / 旧对话 接手。请继续执行。" },
        ),
      },
      {
        label: "internal compact",
        item: makeInbound({ creationSource: "user" }, { text: "/compact" }),
      },
      {
        label: "model probe",
        item: makeInbound({ creationSource: "bot", createdBy: "probe" }, { text: "Reply OK only." }),
      },
    ];

    for (const c of cases) {
      const origin = classifyUserTranscriptItem(c.item, { thread, isLiveInboundTurn: true });
      expect(origin?.kind, `case=${c.label}`).toBe("automated");
      expect(origin?.canAuthorize, `case=${c.label}`).toBe(false);
    }
  });

  it("⑦ 旧消息重试（retryOf）即使来自桌面通道也必须 canAuthorize=false", () => {
    const retryItem = makeInbound(
      { creationSource: "user" },
      { retryOf: { itemId: "item-original-001", turnId: "turn-001" } },
    );
    const origin = classifyUserTranscriptItem(retryItem, { thread, isLiveInboundTurn: true });
    expect(origin?.canAuthorize).toBe(false);
  });

  it("R1 P0-2：mcp/cli 触发自动交接首句绝不落成 creationSource=user，且能力目录 send_message/steer_thread 公开 schema 不含 creationSource", async () => {
    // 1. 能力目录公开 inputSchema.properties 绝不暴露 creationSource
    const descriptors = listFallbackCapabilityDescriptors();
    for (const capId of ["send_message", "steer_thread"] as const) {
      const desc = descriptors.find((d) => d.id === capId);
      expect(desc, `缺少能力描述 ${capId}`).toBeDefined();
      const props = (desc?.inputSchema?.properties ?? {}) as Record<string, unknown>;
      expect(Object.hasOwn(props, "creationSource"), `${capId} inputSchema 不应暴露 creationSource`).toBe(false);
    }

    // 2. mcp / cli 触发 handoff 自动首句绝不落成 creationSource="user"
    for (const caller of ["mcp", "cli"] as const) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), `wave2a-handoff-${caller}-`));
      const projDir = fs.mkdtempSync(path.join(os.tmpdir(), `wave2a-handoff-proj-${caller}-`));
      const db = new IndexDb(dir);
      cleanups.push(() => {
        db.sql.close();
        fs.rmSync(dir, { recursive: true, force: true });
        fs.rmSync(projDir, { recursive: true, force: true });
      });
      const store = new TranscriptStore(dir);
      const bus = new EventBus(() => {});
      const meta = new ConversationMeta(dir);
      const project = db.createProject("node-alpha", "project-alpha", projDir);
      const srcThread = db.createThread(project.projectId, "codex", "源对话", "gpt-6.3-astra");
      const sentPayloads: Array<{ creationSource?: string; createdBy?: string; text: string }> = [];

      const entryStub = {
        id: "codex",
        label: "Codex",
        command: "codex",
        installed: true,
        capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
        models: [{ modelId: "gpt-6.3-astra", name: "GPT-6.3 Astra", enabled: true }],
        defaultModelId: "gpt-6.3-astra",
      };

      const fakeCtx = {
        dir,
        db,
        bus,
        store,
        entry: () => entryStub,
        entries: () => [entryStub],
        engine: {
          meta,
          busy: () => false,
          items: () => [],
          summary: () => "",
          sendMessage: vi.fn(async (_tid: string, payload: { creationSource?: string; createdBy?: string; text: string }) => {
            sentPayloads.push(payload);
            return { thread: srcThread, runId: "run-1", deduplicated: false };
          }),
          bindNewThreadAccount: () => {},
        },
        bots: { get: () => { throw Object.assign(new Error("404"), { status: 404 }); } },
        deleting: new Set<string>(),
      };

      await handleThreadForkOrHandoff({
        ctx: fakeCtx as never,
        req: {
          section: "threads",
          id: srcThread.threadId,
          action: "handoff",
          sub: "",
          rest: [],
          url: new URL(`http://localhost/api/threads/${srcThread.threadId}/handoff`),
          method: "POST",
          data: {},
          headers: {},
          auth: { caller, tokenId: `tok-${caller}` },
          setUndo: () => {},
          versions: () => {},
          recoverModule: async () => { throw new Error("unused"); },
          recordConfigHash: () => {},
          createdProject: () => {},
          cursor: { epoch: "e", seq: 1 },
          dispatch: async () => { throw new Error("unused"); },
          current: () => ({ options: {} }),
        } as never,
        id: srcThread.threadId,
        thread: srcThread,
        action: "handoff",
        data: {
          agentId: "codex",
          modelId: "gpt-6.3-astra",
          note: "继续推进本轮计划",
          autoSendFirstMessage: true,
        },
        worktreeOperations: new Set<string>(),
      });

      expect(sentPayloads).toHaveLength(1);
      expect(sentPayloads[0]?.creationSource, `caller=${caller} 交接首句不可落成 user`).not.toBe("user");
      const origin = classifyUserTranscriptItem(
        makeInbound({
          creationSource: sentPayloads[0]!.creationSource ?? caller,
          ...(sentPayloads[0]!.createdBy ? { createdBy: sentPayloads[0]!.createdBy } : {}),
        }),
        { thread: srcThread, isLiveInboundTurn: true },
      );
      expect(origin?.canAuthorize, `caller=${caller} 交接首句不可授权`).toBe(false);
    }
  });

  it("R1 P0-3：贯通 answer-question → thread.question_answered → syncThreadBusEventToMorning，MCP/CLI 代答绝不写成 confirmed，仅桌面本人回答生效", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wave2a-p0-3-qa-"));
    const projDir = fs.mkdtempSync(path.join(os.tmpdir(), "wave2a-p0-3-proj-"));
    const kbDir = path.join(dir, "kb");
    const db = new IndexDb(dir);
    cleanups.push(() => {
      db.sql.close();
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(projDir, { recursive: true, force: true });
    });

    const store = new MarkdownStore(dir, kbDir);
    const ledger = new LedgerStore(store, dir);
    const meta = new ConversationMeta(dir);
    const project = db.createProject("node-alpha", "ProjectAlpha", projDir);
    const qThread = db.createThread(project.projectId, "codex", "问答验证线程", "gpt-6.3-astra");
    const reportDate = "2026-12-16";

    fs.mkdirSync(path.join(kbDir, "晨报"), { recursive: true });
    fs.writeFileSync(path.join(kbDir, "晨报", `${reportDate}.md`), "# 晨报\n\n## 待拍板\n- 确认发布窗口\n", "utf8");
    const companion: P.MorningCompanion = {
      schemaVersion: 1,
      date: reportDate,
      finalizedAt: "2026-12-16T08:00:00.000+08:00",
      editorModel: "gpt-6.3-astra",
      highlights: [],
      projectBriefCount: 0,
      featuredDecisions: [
        {
          decisionId: "dec-qa-window-01",
          title: "确认发布窗口",
          category: "direction",
          summary: "确认是否按今晚窗口推进",
          options: [
            { optionId: "opt-1", label: "今晚推进", decisionText: "今晚推进", kind: "decide" },
            { optionId: "opt-2", label: "推迟到明天", decisionText: "推迟到明天", kind: "decide" },
          ],
          locator: {
            nodeId: "node-alpha",
            projectId: project.projectId,
            projectName: "ProjectAlpha",
            threadId: qThread.threadId,
            toolCallId: "tc-qa-01",
          },
        },
      ],
      missingSources: [],
    };
    fs.writeFileSync(
      path.join(kbDir, "晨报", `${reportDate}.companion.json`),
      JSON.stringify(companion, null, 2),
      "utf8",
    );

    const syncCtx = {
      dir,
      machine: { machineId: "node-alpha" },
      memory: store,
      ledger,
    };

    const fakeConvCtx = {
      dir,
      db,
      bus: new EventBus(() => {}),
      store: new TranscriptStore(dir),
      entries: () => [],
      deleting: new Set<string>(),
      events: {
        emit: async (eventName: string, payload: unknown) => {
          if (eventName === "thread.question_answered") {
            await syncThreadBusEventToMorning(syncCtx, "question", payload);
          }
        },
      },
      engine: {
        meta,
        answerQuestion: vi.fn(async (_tid: string, input: P.AnswerQuestionRequest) => ({
          ok: true,
          threadId: qThread.threadId,
          toolCallId: input.toolCallId,
          answeredAt: now(),
          status: "answered" as const,
        })),
      },
    };

    const invokeAnswerQuestion = (caller: "mcp" | "cli" | "desktop", customSource?: string) =>
      handleConversationsModule(fakeConvCtx as never, {
        section: "threads",
        id: qThread.threadId,
        action: "answer-question",
        sub: "",
        rest: [],
        url: new URL(`http://localhost/api/threads/${qThread.threadId}/answer-question`),
        method: "POST",
        data: {
          toolCallId: "tc-qa-01",
          answers: [{ questionId: "q1", selectedOptions: ["今晚推进"] }],
          ...(customSource ? { creationSource: customSource } : {}),
        },
        headers: {},
        auth: { caller, tokenId: `tok-${caller}` },
        setUndo: () => {},
        versions: () => {},
        recoverModule: async () => { throw new Error("unused"); },
        recordConfigHash: () => {},
        createdProject: () => {},
        cursor: { epoch: "e", seq: 1 },
        dispatch: async () => { throw new Error("unused"); },
        current: () => ({ options: {} }),
      } as never);

    // 1. MCP 与 CLI（哪怕恶意伪造 creationSource: "user"）代答，绝不可落盘为 confirmed 拍板回执
    await invokeAnswerQuestion("mcp", "user");
    expect(readMorningDecisionReceipts(store)["dec-qa-window-01"]).toBeUndefined();

    await invokeAnswerQuestion("cli", "user");
    expect(readMorningDecisionReceipts(store)["dec-qa-window-01"]).toBeUndefined();

    // 2. 可信桌面本人回答后，正确生成 confirmed 拍板回执
    await invokeAnswerQuestion("desktop");
    const receipt = readMorningDecisionReceipts(store)["dec-qa-window-01"];
    expect(receipt).toBeDefined();
    expect(receipt?.status).toBe("decided");
    expect(receipt?.resolution).toBe("confirmed");
    expect(receipt?.decisionText).toContain("今晚推进");
  });

  it("Astra R2 P0-C：remote token 伪造 x-syn-desktop-ui: 1 调 send_message / steer_thread 能力，两跳落盘仍为 cli 且 canAuthorize=false；显式 cli/mcp 绝不反向升格为 user", async () => {
    // 1. 单元边界：resolveTrustedInboundSource 对任何显式 requestedSource="cli"|"mcp" 绝不可反向升格为 "user"
    for (const caller of ["desktop", "legacy", "remote", undefined] as const) {
      for (const reqSrc of ["cli", "mcp"] as const) {
        const res = resolveTrustedInboundSource({
          caller,
          requestedSource: reqSrc,
          headers: { "x-syn-desktop-ui": "1" },
        });
        expect(res.creationSource, `caller=${String(caller)}, requestedSource=${reqSrc}`).toBe(reqSrc);
        expect(res.canAuthorize, `caller=${String(caller)}, requestedSource=${reqSrc}`).toBe(false);
      }
    }
    const remoteCapSpoof = resolveTrustedInboundSource({
      caller: "remote",
      requestedSource: "user",
      headers: { "x-syn-desktop-ui": "1" },
      viaCapability: true,
    });
    expect(remoteCapSpoof.creationSource).toBe("cli");
    expect(remoteCapSpoof.canAuthorize).toBe(false);

    // 2. 真实 HTTP 两跳端到端真接缝：
    //    持 remote token + 恶意伪造 x-syn-desktop-ui: 1 → POST /api/capabilities/{send_message,steer_thread}/invoke
    //    → 内部转发到 /api/threads/:id/{messages,steer} → 落盘到真实 TranscriptStore
    // [旧预期：夹具经 /api/capabilities/issue_token/invoke 签发测试 token → 新预期：issue_token 禁止经 capability 转发（403），改为直调 /api/tokens/issue 并保留反向 403 断言 → 依据：W1-D 本人专属动作护栏]
    const desktopToken = randomUUID();
    const f = await fixture({ authToken: desktopToken });
    const capIssueRes = await fetch(`${f.url}/api/capabilities/issue_token/invoke`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${desktopToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ input: { caller: "remote", label: "p0c-remote-blocked" } }),
    });
    expect(capIssueRes.status).toBe(403);

    const issueRes = await fetch(`${f.url}/api/tokens/issue`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${desktopToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ caller: "remote", label: "p0c-remote-test" }),
    });
    expect(issueRes.status).toBe(200);
    const issuedPayload = (await issueRes.json()) as { token?: string };
    const remoteToken = issuedPayload.token;
    expect(remoteToken).toBeTruthy();

    const realThread = await f.thread();

    for (const [capId, msgText] of [
      ["send_message", "可以，通过 send_message 能力伪造桌面头"],
      ["steer_thread", "可以，通过 steer_thread 能力伪造桌面头"],
    ] as const) {
      const invokeRes = await fetch(`${f.url}/api/capabilities/${capId}/invoke`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${remoteToken}`,
          "content-type": "application/json",
          "x-syn-desktop-ui": "1",
        },
        body: JSON.stringify({
          input: {
            threadId: realThread.threadId,
            text: msgText,
            requestId: randomUUID(),
          },
        }),
      });
      expect(invokeRes.status, `${capId} invoke status`).toBe(200);
      await f.done(realThread.threadId);
    }

    const persistedItems = new TranscriptStore(f.dataDir).read(realThread.threadId);
    for (const expectedText of [
      "可以，通过 send_message 能力伪造桌面头",
      "可以，通过 steer_thread 能力伪造桌面头",
    ]) {
      const persisted = persistedItems.find(
        (item): item is Extract<P.TranscriptItem, { type: "user" }> =>
          item.type === "user" && item.text === expectedText,
      );
      expect(persisted, `应落盘消息: ${expectedText}`).toBeDefined();
      expect(persisted!.creationSource, `两跳后绝不可升格为 user: ${expectedText}`).toBe("cli");
      const origin = classifyUserTranscriptItem(persisted!, {
        thread: realThread,
        isLiveInboundTurn: true,
      });
      expect(origin?.canAuthorize, `canAuthorize 必为 false: ${expectedText}`).toBe(false);
    }
  });
});

describe("Wave 2A · B04 维护运行保护与晨报超 500 字发言采集回归", () => {
  function gate() {
    let release!: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { wait, release };
  }

  it.each(["schedule", "room", "user"] as const)(
    "B04 维护保护：机器人维护期间收到 creationSource=%s 新输入时仍触发活动保护，不误归档原线程",
    async (inboundSource) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), `wave2a-b04-${inboundSource}-`));
      const db = new IndexDb(dir);
      cleanups.push(() => {
        db.sql.close();
        fs.rmSync(dir, { recursive: true, force: true });
      });
      const store = new TranscriptStore(dir);
      const entered = gate();
      const finish = gate();

      const deps: BotManagerDeps = {
        machineId: "machine-alpha",
        pickDefaultEntry: () => ({ entryId: "agent", modelId: "model-alpha" }),
        getEntry: () => ({
          id: "agent",
          label: "入口",
          installed: true,
          command: "agent",
          models: [],
          capabilities: { nativeCompact: true, mcp: true, loadSession: true, cancel: true },
        }),
        isThreadBusy: vi.fn(() => false),
        startThreadTurn: vi.fn<BotManagerDeps["startThreadTurn"]>(async () => ({ runId: randomUUID() })),
        enqueueThreadTurn: vi.fn<BotManagerDeps["enqueueThreadTurn"]>(async () => ({ runId: randomUUID() })),
        archiveThread: vi.fn(async (id: string) => {
          db.update(id, { archived: true });
        }),
        runNativeCompact: vi.fn<BotManagerDeps["runNativeCompact"]>(async () => ({
          ok: true,
          afterUsed: 90,
          usageSize: 100,
        })),
        summarizeHandoff: vi.fn<NonNullable<BotManagerDeps["summarizeHandoff"]>>(async () => {
          entered.release();
          await finish.wait;
          return "交接摘要";
        }),
      };

      const manager = new BotManager(db, new EventBus(() => {}), store, dir, deps);
      manager.initDefaults();
      const botId = manager.create({
        name: "项目助手-Alpha",
        mode: "persistent",
        entryId: "agent",
        modelId: "model-alpha",
        recipeContent: "测试配方",
      }).botId;

      const { thread } = await manager.sendMessage(botId, {
        requestId: randomUUID(),
        text: "启动第一轮",
      });
      store.append({
        threadId: thread.threadId,
        type: "user",
        text: "启动第一轮",
        creationSource: "user",
        createdAt: now(),
        itemId: randomUUID(),
      });

      // 触发维护 rollover
      const settledPromise = manager.onThreadSettled(
        db.update(thread.threadId, { usageUsed: 90, usageSize: 100 }),
        "ok",
      );
      await entered.wait;

      // 维护期间该线程收到新输入（schedule / room / user）
      store.append({
        threadId: thread.threadId,
        type: "user",
        text: `维护期间新到达的 ${inboundSource} 消息`,
        creationSource: inboundSource,
        createdAt: now(),
        itemId: randomUUID(),
      });

      finish.release();
      await settledPromise;

      // 活动保护必须生效：不能归档原线程，不能把 activeThreadId 切走
      expect(deps.archiveThread).not.toHaveBeenCalled();
      expect(db.thread(thread.threadId).archived).toBe(false);
      expect(db.bot(botId).activeThreadId).toBe(thread.threadId);
    },
  );

  it("morningOrchestratorHelpers 本地与远端超 500 字发言采集不把 schedule/mcp 自动提示误当本人发言", async () => {
    const longSchedulePrompt = "【每日晨报项目取材】" + "自动调度提示内容".repeat(90);
    const longMcpRelayPrompt = "【跨通道代转同步】" + "外部代转提示内容".repeat(90);
    const longHumanDesktopPrompt = "本人桌面详细需求说明：" + "需要保证原话不丢且可回查。".repeat(60);
    const longHumanCliPrompt = "本人命令行补充说明：" + "保留所有原始背景和约束条件。".repeat(60);

    expect(longSchedulePrompt.length).toBeGreaterThan(500);
    expect(longMcpRelayPrompt.length).toBeGreaterThan(500);
    expect(longHumanDesktopPrompt.length).toBeGreaterThan(500);
    expect(longHumanCliPrompt.length).toBeGreaterThan(500);

    const recentTs = "2026-12-16T07:30:00.000+08:00";
    const cutoffMs = Date.parse("2026-12-15T00:00:00.000+08:00");
    const tUser = makeThread({
      threadId: "thread-long-user",
      projectId: "project-alpha",
      originKind: "user",
      lastActivityAt: recentTs,
      updatedAt: recentTs,
    });

    const transcript: P.TranscriptItem[] = [
      makeUserItem(tUser.threadId, 1, longSchedulePrompt, {
        itemId: "item-sched-long",
        creationSource: "schedule",
        createdBy: "sched-morning",
      }),
      makeUserItem(tUser.threadId, 2, longMcpRelayPrompt, {
        itemId: "item-mcp-long",
        creationSource: "mcp",
        createdBy: "mcp-client",
      }),
      makeUserItem(tUser.threadId, 3, longHumanDesktopPrompt, {
        itemId: "item-desktop-long",
        creationSource: "user",
        userTextAuthoritative: true,
      }),
      makeUserItem(tUser.threadId, 4, longHumanCliPrompt, {
        itemId: "item-cli-long",
        creationSource: "cli",
        userTextAuthoritative: true,
      }),
    ];

    // 1. 本地采集
    const localLong = collectLongUserMessages([tUser], () => transcript, cutoffMs);
    const localIds = localLong.map((m) => m.itemId);
    expect(localIds).not.toContain("item-sched-long");
    expect(localIds).not.toContain("item-mcp-long");
    expect(localIds).toContain("item-desktop-long");
    expect(localIds).toContain("item-cli-long");

    // 2. 远端采集（模拟远端 getThreadDetail 即使未过滤干净或返回原始 items）
    const remoteRes = await collectRemoteProjectBriefInputs({
      projectId: "project-alpha",
      botId: "bot-alpha",
      threads: [tUser],
      cutoffMs,
      getThreadDetail: async () => ({ items: transcript }),
    });
    const remoteIds = remoteRes.longUserMessages.map((m) => m.itemId);
    expect(remoteIds).not.toContain("item-sched-long");
    expect(remoteIds).not.toContain("item-mcp-long");
    expect(remoteIds).toContain("item-desktop-long");
    expect(remoteIds).toContain("item-cli-long");
  });
});
