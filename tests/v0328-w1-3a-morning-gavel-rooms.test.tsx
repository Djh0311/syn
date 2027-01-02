// @vitest-environment happy-dom
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { GavelGate } from "../src/infra/gateway/gavelGate";
import { IndexDb } from "../src/kernel/db";
import { buildDeliveryHints, localDay, readMorningDecisionReceipts, readMorningDecisionsLedgerDoc } from "../src/kernel/memory/decisionCoordinator";
import { handleMorningDecisionFollowUp } from "../src/kernel/memory/decisionFollowUp";
import { deliverDecisionToWaitingThread, resolveArtifactKindDecision } from "../src/kernel/memory/decisionHelpers";
import { LedgerStore } from "../src/kernel/memory/ledger";
import { MarkdownStore } from "../src/kernel/memory/markdownStore";
import { handleMorningInstruct } from "../src/kernel/memory/morningInstructionRouter";
import { enrichMorningMissingSources } from "../src/kernel/memory/morningMissingSources";
import { MorningService } from "../src/kernel/memory/morningReport";
import { ensureActiveProjectAssistants } from "../src/kernel/memory/projectAssistantFleet";
import type { KernelContext } from "../src/kernel/modules/context";
import { attachAttendanceAndSummaryHash, summarizeRoundAttendance } from "../src/kernel/rooms/roomRoundHelpers";
import { computeRoomSummaryHash } from "../src/kernel/rooms/roomSteward";
import type { RoomMetaFile } from "../src/kernel/rooms/roomStore";
import { GavelHistorySection } from "../src/renderer/features/audit/GavelHistorySection";
import { MorningMasthead } from "../src/renderer/features/memory/morning/MorningMasthead";
import { MorningReadingStream } from "../src/renderer/features/memory/morning/MorningReadingStream";
import { MorningResolvedReceiptBar } from "../src/renderer/features/memory/morning/MorningResolvedReceiptBar";
import { GavelCard } from "../src/renderer/widgets/GavelModal";
import { MorningCompanion, MorningCompanionDecision, type MorningMissingSource } from "../src/shared/contracts/morningCompanion";
import type { DiscussionRoom, RoomMessage } from "../src/shared/contracts/rooms";
import { projectGavelTwoColumnStatus } from "../src/shared/gavelStatus";
import { formatMorningMissingSource } from "../src/shared/morningMissingSource";
import * as P from "../src/shared/protocol";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const TODAY = localDay(new Date());
const mountedRoots: Root[] = [];

afterEach(() => {
  while (mountedRoots.length) act(() => mountedRoots.pop()!.unmount());
  document.body.innerHTML = "";
});

function renderDom(element: React.ReactElement): HTMLElement {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  mountedRoots.push(root);
  act(() => root.render(element));
  return host;
}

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

describe("W1-3A Spec 1: 晨报页头缺席/超时机器直写", () => {
  it("reuses preflight online/auth state to classify unreachable/unauthorized/timeout/partial without extra probes and enriches lastSuccessAt", async () => {
    const dir = makeTempDir("syn-w1-3a-fleet-");
    const db = new IndexDb(dir);
    onTestFinished(() => db.sql.close());
    const nowMs = Date.parse("2027-01-02T08:05:00+08:00");

    writeRel(dir, "modules/morning/briefs/2026-12-26/node-timeout__proj-mac.json", JSON.stringify({
      version: 1, day: "2026-12-26", nodeId: "node-timeout", machineLabel: "MacBook Pro", isLocal: false,
      projectId: "proj-mac", projectName: "个人IP", cwd: "/Users/dev/ip", botId: "bot-ip", threadId: "th-1",
      status: "ok", briefMarkdown: "昨日完成剪辑", coveredUntil: "2026-12-26T08:00:00+08:00", generatedAt: "2026-12-26T08:04:00+08:00",
    }));

    const probeNodes = vi.fn().mockResolvedValue({
      nodes: [
        { nodeId: "local", label: "WSL 台式机", online: true, authorized: true },
        { nodeId: "node-lid", label: "Mac Mini", online: false, authorized: null, failureKind: "unreachable", failureDetail: "connect ETIMEDOUT" },
        { nodeId: "node-auth", label: "Mac Auth", online: false, authorized: false, failureKind: "auth_failed", failureDetail: "401 Unauthorized" },
        { nodeId: "node-timeout", label: "MacBook Pro", online: true, authorized: true },
        { nodeId: "node-partial", label: "Mac Partial", online: true, authorized: true },
      ],
    });
    const configs: P.MachineNodeConfig[] = [
      { nodeId: "local", label: "WSL 台式机", baseUrl: "http://127.0.0.1:4100", token: "tok-local", isLocal: true },
      { nodeId: "node-lid", label: "Mac Mini", baseUrl: "http://100.64.0.2:4100", token: "tok-lid", isLocal: false },
      { nodeId: "node-auth", label: "Mac Auth", baseUrl: "http://100.64.0.3:4100", token: "tok-auth", isLocal: false },
      { nodeId: "node-timeout", label: "MacBook Pro", baseUrl: "http://100.64.0.4:4100", token: "tok-timeout", isLocal: false },
      { nodeId: "node-partial", label: "Mac Partial", baseUrl: "http://100.64.0.5:4100", token: "tok-partial", isLocal: false },
    ];

    const fleet = await ensureActiveProjectAssistants(
      {
        dir, machine: { machineId: "local", displayName: "WSL 台式机" }, db,
        bus: { emit: () => {} } as never,
        bots: { list: () => [], create: () => { throw new Error("unexpected create"); } },
        store: { read: () => [] }, nodeConfigs: () => configs, nodeStatus: probeNodes,
      },
      {
        nowMs, probeNodes,
        createRemoteClient: (cfg) => ({
          snapshot: async () => { throw new Error(cfg.nodeId === "node-timeout" ? "The operation was aborted due to timeout" : "snapshot payload incomplete"); },
          listBots: async () => [],
          createBot: async () => { throw new Error("unexpected"); },
        }),
      },
    );

    expect(probeNodes).toHaveBeenCalledTimes(1);
    const byId = new Map(fleet.offlineNodes.map((n) => [n.nodeId, n]));
    expect(byId.get("node-lid")?.failureKind).toBe("unreachable");
    expect(byId.get("node-auth")?.failureKind).toBe("unauthorized");
    expect(byId.get("node-timeout")?.failureKind).toBe("timeout");
    expect(byId.get("node-partial")?.failureKind).toBe("partial");

    const missingSources: MorningMissingSource[] = fleet.offlineNodes.map((off) => ({
      sourceKind: "remote_node", label: off.machineLabel, ...off, reason: "这台机器未完整检查，" + off.reason,
    }));
    enrichMorningMissingSources(missingSources, dir, configs, nowMs);

    const macLid = missingSources.find((m) => m.nodeId === "node-lid")!;
    const macTimeout = missingSources.find((m) => m.nodeId === "node-timeout")!;
    expect(macLid.lastSuccessAt).toBeNull();
    expect(formatMorningMissingSource(macLid)).toMatch(/Mac Mini.*合盖不可达.*最后成功时间：未知.*昨夜具体事项未知.*未查到不代表没干活/);
    expect(macTimeout.lastSuccessAt).toBe("2026-12-26T08:04:00+08:00");
    // N1: keep lastSuccessAt, never list days-old brief project names as last night's unread projects
    const timeoutFmt = formatMorningMissingSource(macTimeout);
    expect(timeoutFmt).toMatch(/MacBook Pro.*在线取材超时.*昨夜具体事项未知.*未查到不代表没干活/);
    expect(timeoutFmt).not.toContain("个人IP");
    // N1: legacy remote_node without failureKind labels "暂不可达" (never hard-labeled "合盖不可达") & P5 avoids duplicate "Mac：Mac ·"
    const legacyRemote: MorningMissingSource = { sourceKind: "remote_node", label: "Mac", machineLabel: "Mac", nodeId: "mac-legacy", reason: "离线" };
    expect(formatMorningMissingSource(legacyRemote)).toContain("暂不可达");
    expect(formatMorningMissingSource(legacyRemote)).not.toContain("合盖不可达");
    const streamHost = renderDom(h(MorningReadingStream, {
      reportNodeId: "local", reportDate: "2027-01-02", p3Items: [], p4Items: [], shelvedItems: [], opsAlerts: [],
      missingSources: [legacyRemote], receipts: {}, onSettled: () => {},
    }));
    const p5Text = streamHost.querySelector('[data-testid="morning-section-p5"]')?.textContent ?? "";
    expect(p5Text).toContain("Mac：暂不可达 ·");
    expect(p5Text).not.toContain("Mac：Mac ·");

    const host = renderDom(h(MorningMasthead, {
      greeting: "早安", shortDateTitle: "1 月 2 日", weekdaySubtitle: "周六 · 早报", date: "2027-01-02", latestDate: "2027-01-02",
      isHistoricalReadOnly: false, canReturnLatest: false, switchingDate: false, activeChangesCount: 0, missingSourcesCount: missingSources.length, missingSources,
      chatBusy: false, hasAskWithDoc: false, onPrevDay: () => {}, onReturnLatest: () => {}, onOpenMemoryDrawer: () => {}, onJumpMissingSources: () => {}, onRefresh: () => {}, onAskGeneral: () => {},
    }));
    const headerMissing = host.querySelector('[data-testid="morning-masthead-missing-sources"]')?.textContent ?? "";
    for (const token of ["Mac Mini", "合盖不可达", "鉴权失败", "在线取材超时", "局部缺项", "最后成功时间：未知", "未查到不代表没干活"]) {
      expect(headerMissing).toContain(token);
    }
  });
});

describe("W1-3A Spec 2: 12/30 批示无目标回显 + 12/31 正向自由文本不凭空暂缓", () => {
  it("routes rolled-over local thread once to assistant, blocks offline/unauth/missing targets honestly, and removes fake fallback copy", async () => {
    const root = makeTempDir("syn-w1-3a-followup-");
    const db = new IndexDb(root);
    onTestFinished(() => db.sql.close());
    const proj = db.createProject("local", "配音工坊", root);
    const archivedThread = db.createThread(proj.projectId, "mock", "旧窗");
    db.sql.prepare("UPDATE threads SET archived = 1 WHERE thread_id = ?").run(archivedThread.threadId);
    const sendLocalBot = vi.fn().mockResolvedValue({ runId: "run-1", thread: { threadId: "th-bot-active" } });

    const baseCtx = {
      machine: { machineId: "local" }, db, store: { read: () => [] },
      engine: { pendingQuestion: () => null, answerQuestion: vi.fn(), pending: () => [], resolve: vi.fn() },
      nodeConfigs: (): P.MachineNodeConfig[] => [
        { nodeId: "local", label: "WSL", baseUrl: "http://127.0.0.1:4100", token: "tok-local", isLocal: true },
        { nodeId: "mac-1", label: "Mac", baseUrl: "http://100.64.0.9:4100", token: "tok-mac", isLocal: false },
      ],
      nodeStatus: async () => ({
        localNodeId: "local",
        nodes: [{ nodeId: "local", online: true, authorized: true }, { nodeId: "mac-1", online: false, authorized: true }],
      }),
      bots: {
        list: (): P.BotRecord[] => [{
          botId: "bot-dub", name: "配音工坊助手", projectId: proj.projectId, entryId: "mock", mode: "persistent",
          isProjectAssistant: true, archived: false, enabled: true, maxNativeCompacts: 1, compactTriggerRatio: 0.4,
          postCompactRolloverRatio: 0.45, fallbackRolloverRatio: 0.45, nativeCompactCount: 0, status: "idle",
          createdAt: `${TODAY}T00:00:00+08:00`, updatedAt: `${TODAY}T00:00:00+08:00`,
        } as P.BotRecord],
        sendMessage: sendLocalBot,
      },
    };

    const receiptLocal: P.MorningDecisionReceipt = {
      decisionId: "dec-rolled-1", decisionRev: 1, status: "decided", decisionText: "启用轻量配音备用方案",
      userVerbatim: "启用轻量配音备用方案", decidedAt: `${TODAY}T08:30:00+08:00`, projectName: "配音工坊",
      sourceProjectId: proj.projectId, sourceNodeId: "local", sourceThreadId: archivedThread.threadId,
    };
    const reqLocal = P.MorningDecideRequest.parse({
      source: "companion", reportDate: TODAY, decisionId: "dec-rolled-1", decision: "启用轻量配音备用方案", projectName: "配音工坊",
    });
    const r1 = await handleMorningDecisionFollowUp(baseCtx, { request: reqLocal, receipt: receiptLocal, hints: { decisionKind: "decide" } });
    const r1Replay = await handleMorningDecisionFollowUp(baseCtx, { request: reqLocal, receipt: receiptLocal, hints: { decisionKind: "decide" } });
    expect(r1.followUp.phase).toBe("dispatched");
    expect(r1.followUp.target?.mode).toBe("assistant_handoff");
    expect(r1Replay.idempotentReplay).toBe(true);
    expect(sendLocalBot).toHaveBeenCalledTimes(1);

    // Offline remote -> blocked honestly, no local fallback
    const receiptRemote: P.MorningDecisionReceipt = {
      decisionId: "dec-remote-off", decisionRev: 1, status: "decided", decisionText: "推进Mac任务",
      userVerbatim: "推进Mac任务", decidedAt: `${TODAY}T08:35:00+08:00`, projectName: "配音工坊",
      sourceNodeId: "mac-1", sourceThreadId: "th-remote-1",
    };
    const rOffline = await handleMorningDecisionFollowUp(baseCtx, {
      request: P.MorningDecideRequest.parse({ source: "companion", reportDate: TODAY, decisionId: "dec-remote-off", decision: "推进Mac任务" }),
      receipt: receiptRemote, hints: { decisionKind: "decide" },
    });
    expect(rOffline.followUp.phase).toBe("blocked");
    expect(rOffline.followUp.blockedReason).toMatch(/已记录，未送达.*离线/);
    expect(sendLocalBot).toHaveBeenCalledTimes(1);

    // Unauthorized remote preflight -> skippedReason="unauthorized"
    const unauthDelivery = await deliverDecisionToWaitingThread(
      { ...baseCtx, nodeStatus: async () => ({ localNodeId: "local", nodes: [{ nodeId: "mac-1", online: true, authorized: false }] }) },
      P.MorningDecideRequest.parse({ source: "companion", reportDate: TODAY, decisionId: "dec-unauth", decision: "继续" }),
      { ...receiptRemote, decisionId: "dec-unauth" },
    );
    expect(unauthDelivery).toMatchObject({ delivered: false, skippedReason: "unauthorized" });

    // Missing target -> blocked honestly; ReceiptBar NEVER renders fake "已记录并交由对应助手"
    const rMissing = await handleMorningDecisionFollowUp(
      { ...baseCtx, bots: { list: () => [], sendMessage: sendLocalBot } },
      {
        request: P.MorningDecideRequest.parse({ source: "companion", reportDate: TODAY, decisionId: "dec-no-target", decision: "继续处理", intent: "continue" }),
        receipt: { decisionId: "dec-no-target", decisionRev: 1, status: "decided", decisionText: "继续处理", userVerbatim: "继续处理", decidedAt: `${TODAY}T08:40:00+08:00`, projectName: "无助手项目" },
        hints: { decisionKind: "decide" },
      },
    );
    expect(rMissing.followUp.phase).toBe("blocked");
    expect(rMissing.followUp.blockedReason).toContain("已记录，未送达");

    const barHost = renderDom(h(MorningResolvedReceiptBar, {
      reportNodeId: "local",
      entry: { num: 1, decisionId: "dec-no-target", tier: "p1", source: "companion", projectName: "配音工坊", projectCardPath: "项目卡-配音工坊.md", tagText: "待拍板", title: "轻量配音备用方案", body: "", advice: "", predictedInstruction: "", extraLink: null, evidence: [] },
      receipt: { decisionId: "dec-no-target", status: "decided", decisionText: "启用备用方案", decidedAt: `${TODAY}T08:40:00+08:00`, threadDelivery: { attempted: false, delivered: false, skippedReason: "no_thread" } },
      readOnly: false, submitting: false, errorMessage: "", followUpAnswers: {},
      onFollowUpAnswerChange: () => {}, onSubmitFollowUpConfirm: () => {}, onStartAmend: () => {}, onRevoke: () => {},
    }));
    expect(barHost.textContent ?? "").not.toContain("已记录并交由对应助手");
    expect(barHost.textContent ?? "").toContain("已记录，未送达");
  });

  it("persists positive free-text '全都可以发' without forced defer or publish auto-auth, while preserving amend/defer/rework/already-published", async () => {
    const root = makeTempDir("syn-w1-3a-1231-");
    const dataDir = path.join(root, "data");
    const kbDir = path.join(root, "kb");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(kbDir, { recursive: true });
    writeRel(kbDir, "总览.md", "# 总览\n\n## 在跑\n### 电商带货\n- 等他定：四条新品带货片，哪些可以发？\n\n## 结束\n");
    writeRel(kbDir, "项目卡-电商带货.md", "# 电商带货\n\n## 关键决定\n");
    writeRel(kbDir, `晨报/${TODAY}.md`, `# ${TODAY} 晨报\n`);

    const makeCard = (decisionId: string) => MorningCompanionDecision.parse({
      decisionId, category: "accept_artifact", priorityTier: "p1", title: "四条新品带货片，哪些可以发？",
      summary: "四条样片已完成剪辑，请给验收意见。", options: [],
      locator: { projectName: "电商带货", projectCardPath: "项目卡-电商带货.md" },
    });
    writeRel(kbDir, `晨报/${TODAY}.companion.json`, JSON.stringify(MorningCompanion.parse({
      schemaVersion: 1, date: TODAY, finalizedAt: `${TODAY}T08:00:00+08:00`, editorModel: "test",
      featuredDecisions: ["art-all-ok", "art-no-prob", "art-great", "art-not-bad", "art-predicted", "art-already-pub", "art-real-defer", "art-rework", "art-direct-decide"].map(makeCard),
      highlights: [], missingSources: [], projectBriefCount: 1,
    }), null, 2));

    const db = new IndexDb(dataDir);
    onTestFinished(() => db.sql.close());
    const memory = new MarkdownStore(dataDir, kbDir);
    const ledger = new LedgerStore(memory);
    const morning = new MorningService(memory, ledger);
    const sendBot = vi.fn();
    const ctx = {
      dir: dataDir, db, memory, ledger, publishMemory: vi.fn(),
      machine: { machineId: "local", displayName: "WSL", hostname: "wsl", osKind: "linux" },
      nodeConfigs: () => [], nodeStatus: async () => ({ nodes: [] }),
      bots: { list: () => [], sendMessage: sendBot },
      engine: { pending: () => [], pendingQuestion: () => null, resolve: vi.fn(), answerQuestion: vi.fn() },
    } as unknown as KernelContext;

    for (const [id, text] of [["art-all-ok", "全都可以发"], ["art-no-prob", "没问题，全都可以发"], ["art-great", "特别好，全都可以发"], ["art-not-bad", "这四条都不错"]] as const) {
      const r = await handleMorningInstruct(ctx, { decisionId: id, instructionText: text, reportDate: TODAY, mode: "instruct", source: "companion" }, { morning, callerCanAuthorize: true, gavelApproved: false });
      expect(r.decisionReceipt?.status, text).toBe("decided");
      expect(r.decisionReceipt?.snoozeUntil, text).toBeUndefined();
      expect(r.followUp?.phase, text).toBe("recorded");
      expect(r.decisionReceipt?.scopeNote, text).toContain("另行确认");
      expect(readMorningDecisionsLedgerDoc(memory).deferredNotes?.[id], text).toBeUndefined();
    }
    expect(sendBot).not.toHaveBeenCalled();

    const rPred = await handleMorningInstruct(ctx, { decisionId: "art-predicted", instructionText: "我看过交付物了，先按当前版本推进，细节有问题再单点返工。", reportDate: TODAY, mode: "instruct", source: "companion" }, { morning, callerCanAuthorize: true, gavelApproved: false });
    expect(rPred.decisionReceipt?.status).toBe("decided");
    expect(rPred.decisionReceipt?.snoozeUntil).toBeUndefined();
    const rPub = await handleMorningInstruct(ctx, { decisionId: "art-already-pub", instructionText: "已经玩过发布了", reportDate: TODAY, mode: "instruct", source: "companion" }, { morning, callerCanAuthorize: true, gavelApproved: false });
    expect(rPub.decisionReceipt).toMatchObject({ status: "decided", ownerVerbatim: "已经玩过发布了" });
    const rRework = await handleMorningInstruct(ctx, { decisionId: "art-rework", instructionText: "打回重做第2条", reportDate: TODAY, mode: "instruct", source: "companion" }, { morning, callerCanAuthorize: true, gavelApproved: false });
    expect(rRework.decisionReceipt?.status).toBe("artifact_rejected");
    const rDef = await handleMorningInstruct(ctx, { decisionId: "art-real-defer", instructionText: "先放放，过几天再说", reportDate: TODAY, mode: "instruct", source: "companion" }, { morning, callerCanAuthorize: true, gavelApproved: false });
    expect(rDef.decisionReceipt?.status).toBe("deferred");
    expect(rDef.decisionReceipt?.snoozeUntil).toBeTruthy();
    // B9: amend path must match first-answer path (decided + recorded, never defer, never dispatch publish)
    const rAmend = await handleMorningInstruct(ctx, { decisionId: "art-real-defer", instructionText: "没问题，全都可以发", reportDate: TODAY, mode: "amend", source: "companion" }, { morning, callerCanAuthorize: true, gavelApproved: false });
    expect(rAmend.decisionReceipt?.status).toBe("decided");
    expect(rAmend.decisionReceipt?.snoozeUntil).toBeUndefined();
    expect(rAmend.followUp?.phase).toBe("recorded");
    expect(sendBot).not.toHaveBeenCalled();
    expect(readMorningDecisionsLedgerDoc(memory).deferredNotes?.["art-real-defer"]).toBeUndefined();
    expect(readMorningDecisionReceipts(memory)["art-real-defer"]?.decisionText).toBe("没问题，全都可以发");
    const directAmendFu = await handleMorningDecisionFollowUp(ctx as never, {
      request: P.MorningDecideRequest.parse({ source: "companion", reportDate: TODAY, decisionId: "art-real-defer", kind: "amend", intent: "continue", decision: "特别好，全都可以发" }),
      receipt: rAmend.decisionReceipt!, hints: { decisionKind: "amend", matchedCompanion: makeCard("art-real-defer") },
    });
    expect(directAmendFu.followUp.phase).toBe("recorded");
    expect(resolveArtifactKindDecision({ kind: "accept_artifact", decision: "没问题，全都可以发", userVerbatim: "没问题，全都可以发" }, false)).toEqual({ recordReviewOpinion: true });
    expect(resolveArtifactKindDecision({ kind: "accept_artifact", decision: "特别好，全都可以发", userVerbatim: "特别好，全都可以发" }, false)).toEqual({ recordReviewOpinion: true });
    expect(resolveArtifactKindDecision({ kind: "accept_artifact", decision: "验收通过不了，必须返工", userVerbatim: "验收通过不了，必须返工" }, false)).toEqual({ deferFreeText: true });
    expect(resolveArtifactKindDecision({ kind: "accept_artifact", decision: "先放放", userVerbatim: "先放放" }, false)).toEqual({ deferFreeText: true });
    const directRes = morning.decide(P.MorningDecideRequest.parse({ source: "companion", reportDate: TODAY, decisionId: "art-direct-decide", kind: "accept_artifact", decision: "全都可以发", userVerbatim: "全都可以发" }));
    expect(directRes.decisionReceipt?.status).toBe("decided");
    expect(buildDeliveryHints(memory, P.MorningDecideRequest.parse({ source: "companion", decisionId: "art-all-ok", decision: "全都可以发" }), readMorningDecisionReceipts(memory)["art-all-ok"]!).isAuthorizeOnce).toBe(false);
  });
});

describe("W1-3A Spec 3: 428 确认单全链路两列拆分与重启一致性", () => {
  it("projects 8 persisted WSL-like tickets + pending/rejected/expired/legacy/running across restart in GavelHistorySection & GavelCard", () => {
    const dir = makeTempDir("syn-w1-3a-gavel-");
    const now = Date.now();
    const baseRow = (id: string, status: P.GavelTicket["status"], execution?: P.GavelTicket["execution"]) => ({
      id, capabilityId: "kb_write", caller: "desktop", category: "identity_or_rules" as const,
      argsDigest: createHash("sha256").update(id).digest("hex"), summary: `操作 ${id}`, argsPreview: "{}",
      createdAt: now - 10_000, expiresAt: status === "expired" ? now - 1000 : now + 60_000, status,
      ...(execution ? { execution } : {}),
    });

    const persisted = [
      baseRow("t-ok-1", "consumed", { status: "succeeded", summary: "写入成功", executedAt: new Date(now).toISOString() }),
      baseRow("t-ok-2", "consumed", { status: "succeeded", summary: "升级成功", executedAt: new Date(now).toISOString() }),
      baseRow("t-fail-1", "consumed", { status: "failed", error: "仅本人可执行晨报批示操作", executedAt: new Date(now).toISOString() }),
      baseRow("t-fail-2", "consumed", { status: "failed", error: "仅本人可执行晨报批示操作", executedAt: new Date(now).toISOString() }),
      ...["t-unk-1", "t-unk-2", "t-unk-3", "t-unk-4"].map((id) => baseRow(id, "consumed")),
      baseRow("t-pending", "pending"),
      baseRow("t-rejected", "rejected"),
      baseRow("t-expired", "expired"),
      baseRow("t-legacy", "confirmed", { status: "skipped_legacy", summary: "旧版未执行", executedAt: new Date(now).toISOString() }),
      baseRow("t-running", "consumed", { status: "running", summary: "后台执行中", executedAt: new Date(now).toISOString() }),
    ];
    writeRel(dir, "modules/governance/gavel.json", JSON.stringify(persisted, null, 2));

    const list1 = new GavelGate(dir, 600_000, { readOnly: true }).listTickets();
    const list2 = new GavelGate(dir, 600_000, { readOnly: true }).listTickets();
    expect(list2).toEqual(list1);

    const byId = new Map(list2.map((t) => [t.id, t]));
    expect(byId.get("t-ok-1")).toMatchObject({ confirmationStatus: "approved", executionStatus: "succeeded" });
    expect(byId.get("t-fail-1")).toMatchObject({ confirmationStatus: "approved", executionStatus: "failed" });
    for (const unkId of ["t-unk-1", "t-unk-2", "t-unk-3", "t-unk-4"]) {
      expect(byId.get(unkId)).toMatchObject({ confirmationStatus: "approved", executionStatus: "unknown" });
      expect(projectGavelTwoColumnStatus(byId.get(unkId)!)).toMatchObject({ confirmationLabel: "已批", executionLabel: "未知" });
    }
    expect(byId.get("t-pending")).toMatchObject({ confirmationStatus: "pending", executionStatus: "not_executed" });
    expect(byId.get("t-rejected")).toMatchObject({ confirmationStatus: "rejected", executionStatus: "not_executed" });
    expect(byId.get("t-expired")).toMatchObject({ confirmationStatus: "expired", executionStatus: "not_executed" });
    expect(byId.get("t-legacy")).toMatchObject({ confirmationStatus: "approved", executionStatus: "not_executed" });
    expect(byId.get("t-running")).toMatchObject({ confirmationStatus: "approved", executionStatus: "running" });
    const historyHost = renderDom(h(GavelHistorySection, { tickets: list2, loading: false, now, onRetry: () => {} }));
    const tableText = historyHost.querySelector('[data-testid="gavel-history-table"]')?.textContent ?? "";
    expect(tableText).toContain("确认状态");
    expect(tableText).toContain("执行结果");
    expect(historyHost.querySelector('[data-testid="gavel-history-row-t-unk-1"] [data-testid="gavel-history-confirm-cell"]')?.textContent).toBe("已批");
    expect(historyHost.querySelector('[data-testid="gavel-history-row-t-unk-1"] [data-testid="gavel-history-exec-cell"]')?.textContent).toBe("未知");
    expect(historyHost.querySelector('[data-testid="gavel-history-row-t-ok-1"] [data-testid="gavel-history-exec-cell"]')?.textContent).toBe("成功");
    expect(historyHost.querySelector('[data-testid="gavel-history-row-t-fail-1"] [data-testid="gavel-history-exec-cell"]')?.textContent).toBe("失败");
    const cardHost = renderDom(h(GavelCard, { nodeId: "local", label: "WSL", ticket: byId.get("t-pending")!, now }));
    expect(cardHost.querySelector('[data-testid="gavel-confirmation-status"]')?.textContent).toContain("待确认");
    expect(cardHost.querySelector('[data-testid="gavel-execution-status"]')?.textContent).toContain("未执行");
  });
});

describe("W1-3A Spec 4: 讨论组总结头部明列缺席与报错席位", () => {
  const makeRoom = (messages: RoomMessage[], unrevealedRoundIds: string[] = []): { room: DiscussionRoom; meta: RoomMetaFile } => ({
    room: {
      roomId: "room-1", title: "syn的设计（闭环性）", mode: "blind",
      members: ["甲", "乙", "丙", "丁"].map((n, i) => ({ memberId: `m${i + 1}`, label: `席位${n}`, entryId: "mock", enabled: true })),
      messages, unrevealedRoundIds, createdAt: "2027-01-02T00:00:00Z", updatedAt: "2027-01-02T00:00:00Z",
    } as DiscussionRoom,
    meta: {
      schemaVersion: 1, roomId: "room-1", unrevealedRoundIds, stagedBlindAnswers: {},
      subchannels: {}, approvals: [], exports: [], lastSettledSeq: 0, lastDistilledSeq: 0,
    } as unknown as RoomMetaFile,
  });

  it("reports 2/4 absent/error seats, counts retried seat once, respects 2-seat mentions, hides unrevealed blind identities, and preserves summaryHash", () => {
    const r1 = "round-2-of-4";
    const { room, meta } = makeRoom([
      { messageId: "u1", kind: "user", roundId: r1, mode: "blind", content: "闭环怎么设计", status: "ok", createdAt: "2027-01-02T01:00:00Z" },
      { messageId: "a1", kind: "blind_answer", roundId: r1, mode: "blind", memberId: "m1", memberLabel: "席位甲", content: "观点甲", status: "ok", createdAt: "2027-01-02T01:01:00Z" },
      { messageId: "a2", kind: "blind_answer", roundId: r1, mode: "blind", memberId: "m2", memberLabel: "席位乙", content: "观点乙", status: "ok", createdAt: "2027-01-02T01:01:00Z" },
      { messageId: "a3", kind: "blind_answer", roundId: r1, mode: "blind", memberId: "m3", memberLabel: "席位丙", content: "", status: "error", error: "503 Service Unavailable", createdAt: "2027-01-02T01:01:00Z" },
    ]);
    const att = summarizeRoundAttendance({ room, meta, roundId: r1, activeSeatIds: new Set() });
    expect(att).toMatchObject({ expectedCount: 4, answeredCount: 2 });
    expect(att.headerLine).toContain("本轮应答 4 席、实答 2 席、缺席/报错席位：");
    expect(att.headerLine).toContain("席位丙（报错）");
    expect(att.headerLine).toContain("席位丁（缺席未答）");

    room.messages.push({ messageId: "a3-retry", kind: "blind_answer", roundId: r1, mode: "blind", memberId: "m3", memberLabel: "席位丙", content: "补答成功", status: "ok", createdAt: "2027-01-02T01:02:00Z" });
    const attRetry = summarizeRoundAttendance({ room, meta, roundId: r1, activeSeatIds: new Set() });
    expect(attRetry).toMatchObject({ expectedCount: 4, answeredCount: 3 });
    expect(attRetry.headerLine).not.toContain("席位丙");
    expect(attRetry.headerLine).toContain("席位丁（缺席未答）");

    const r2 = "round-mention-2";
    const mentionSetup = makeRoom([
      { messageId: "u2", kind: "user", roundId: r2, mode: "mention", content: "@席位甲 @席位乙", targetMemberIds: ["m1", "m2"], status: "ok", createdAt: "2027-01-02T02:00:00Z" },
      { messageId: "b1", kind: "mention_reply", roundId: r2, mode: "mention", memberId: "m1", memberLabel: "席位甲", content: "答甲", status: "ok", createdAt: "2027-01-02T02:01:00Z" },
      { messageId: "b2", kind: "mention_reply", roundId: r2, mode: "mention", memberId: "m2", memberLabel: "席位乙", content: "答乙", status: "ok", createdAt: "2027-01-02T02:01:00Z" },
    ]);
    expect(summarizeRoundAttendance({ ...mentionSetup, roundId: r2, activeSeatIds: new Set() }).headerLine)
      .toBe("> 本轮应答 2 席、实答 2 席、缺席/报错席位：无");

    const r3 = "round-unrevealed";
    const blindSetup = makeRoom([{ messageId: "u3", kind: "user", roundId: r3, mode: "blind", content: "盲评题", status: "ok", createdAt: "2027-01-02T03:00:00Z" }], [r3]);
    blindSetup.meta.stagedBlindAnswers[r3] = [{ messageId: "s1", kind: "blind_answer", roundId: r3, mode: "blind", memberId: "m1", memberLabel: "席位甲", content: "机密回答", status: "ok", createdAt: "2027-01-02T03:01:00Z" }];
    const attBlind = summarizeRoundAttendance({ ...blindSetup, roundId: r3, activeSeatIds: new Set(["m2"]) });
    expect(attBlind.isUnrevealed).toBe(true);
    expect(attBlind.headerLine).not.toContain("席位甲");
    expect(attBlind.headerLine).not.toContain("席位乙");
    expect(attBlind.headerLine).toContain("尚未揭晓");

    const stewardDraft = attachAttendanceAndSummaryHash(
      { messageId: randomUUID(), kind: "steward_summary", roundId: r1, mode: "blind", content: "## 共识\n- 采用闭环方案", status: "ok", createdAt: "2027-01-02T01:05:00Z" },
      att.headerLine, computeRoomSummaryHash,
      { displayContent: "## 共识\n- 采用闭环方案", summary: { consensus: ["采用闭环方案"], divergences: [], pendingDecisions: [], suggestions: [], suggestedFollowUps: [] } },
    );
    expect(stewardDraft.content.startsWith(att.headerLine)).toBe(true);
    expect(stewardDraft.summaryHash).toBe(computeRoomSummaryHash(stewardDraft));

    const judgeDraft = attachAttendanceAndSummaryHash(
      { messageId: randomUUID(), kind: "judge_summary", roundId: r1, mode: "blind", content: "1. 共识要点：闭环", status: "ok", createdAt: "2027-01-02T01:06:00Z" },
      att.headerLine, computeRoomSummaryHash,
    );
    expect(judgeDraft.content.startsWith(att.headerLine)).toBe(true);
    expect(judgeDraft.summaryHash).toBe(computeRoomSummaryHash(judgeDraft));
  });
});
