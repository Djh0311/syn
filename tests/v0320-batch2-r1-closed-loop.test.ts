import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { fixture, type Fixture } from "./kernelFixture";
import { commitUnifiedConfig } from "../src/infra/config/unifiedConfigStore";
import { IndexDb } from "../src/kernel/db";
import {
  collectMondayEvolutionPromptLines, listReworkEvolution, markMondayEvolutionProposalsDelivered,
  readEvolutionHotConfig, recordReworkOccurrence, resolveEvolutionDecision,
} from "../src/kernel/evolution/reworkEvolution";
import { MORNING_DECISIONS_LEDGER_REL, readMorningDecisionReceipts } from "../src/kernel/memory/decisionCoordinator";
import { MarkdownStore } from "../src/kernel/memory/markdownStore";
import { buildMorningEditorPrompt, extractRecurringIssuesFromKb } from "../src/kernel/memory/morningOrchestratorHelpers";
import { gatherRadarAndClipsWindowed } from "../src/kernel/memory/morningWindowHelpers";
import { listProjectFacts } from "../src/kernel/memory/projectFactStore";
import { TranscriptStore } from "../src/kernel/transcriptStore";
import { CORE_MCP_TOOL_NAMES, listMcpTools } from "../src/mcp/synMcpServer";
import { EvolutionLedgerDocSchema, type RecordReworkInput } from "../src/shared/contracts/evolution";
import { MorningCompanion, type MorningCompanionDecision } from "../src/shared/contracts/morningCompanion";
import { createDefaultUnifiedConfigDomains, EvolutionHotConfigSchema } from "../src/shared/contracts/unifiedConfig";
import { RemoteKernelClient } from "../src/shared/remoteClient";

const monday = "2026-12-28", day = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();
function temp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-b2-r1-"));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function write(dir: string, key: string, content: string) {
  const file = path.join(dir, key);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}
function freeze() {
  vi.useFakeTimers({ toFake: ["Date"] });
  onTestFinished(() => { vi.useRealTimers(); });
  return Date.now();
}
function post(client: RemoteKernelClient, action: string, data: object) {
  return client.request("/api/evolution/" + action, z.any(), { method: "POST", body: JSON.stringify(data) });
}
const ledgerFile = (dir: string) => path.join(dir, "modules/evolution/rework-evolution.json");
const ledger = (dir: string) => EvolutionLedgerDocSchema.parse(JSON.parse(fs.readFileSync(ledgerFile(dir), "utf8")));
const entries = (f: Fixture) => ledger(f.dataDir).entries;

async function evidence(f: Fixture) {
  const { projectId, threadId } = await f.thread();
  const store = new TranscriptStore(f.dataDir);
  function quote(itemId: string, text: string, at = Date.now()) {
    store.append({ type: "user", creationSource: "user", threadId, itemId, text, createdAt: iso(at) });
    return { threadId, itemId, ownerQuote: text, sourceKind: "owner_quote" as const };
  }
  const fact = (itemId: string, status: "done" | "rework", summary: string) => {
    quote(itemId, summary);
    return f.client.recordProjectFact({ projectId, topicKey: "caption", status, summary, ownerQuoteExcerpt: summary,
      sourceKind: "owner_quote", sourceThreadId: threadId, sourceItemId: itemId });
  };
  return { projectId, threadId, quote, fact };
}

it("B1 项目事实的两次本人返工生成候选，完成交付自动记一次无返工机会", async () => {
  const f = await fixture(), { projectId, threadId, fact } = await evidence(f);
  const issueKey = projectId + ":caption";
  const quotes = ["字幕遮住了商品，请改", "字幕还在挡价格，返工"];
  for (const [index, text] of quotes.entries()) {
    const itemId = "cut-" + index;
    const { fact: saved } = await fact(itemId, "rework", text);
    expect(saved).toMatchObject({ status: "rework", sourceKind: "owner_quote", sourceItemId: itemId });
    expect(entries(f)).toMatchObject([{ issueKey, status: index ? "candidate" : "active",
      sourceKind: "owner_quote", opportunityCount: 0, reworkFreeCount: 0 }]);
    expect(entries(f)[0].occurrences[index]).toMatchObject({ threadId, itemId, at: saved.ownerQuoteAt, ownerQuote: text });
  }
  expect((await fact("final", "done", "已验收成片")).fact.sourceKind).toBe("owner_quote");
  expect(entries(f)).toMatchObject([{ issueKey, status: "candidate", opportunityCount: 1, reworkFreeCount: 1 }]);
  expect(entries(f)[0].occurrences.map(o => o.ownerQuote)).toEqual(quotes);
});

async function newsroom() {
  const kbDir = temp(), f = await fixture({ kbDir });
  const { projectId, quote } = await evidence(f);
  const nodeId = (await f.client.health()).machine.machineId;
  const projectCardPath = "项目卡-mock.md";
  const locator = { projectId, projectName: "mock", projectCardPath, nodeId };
  write(kbDir, "总览.md", "# 总览\n\n## 在跑\n### mock\n- 现在：剪辑中。\n");
  write(kbDir, projectCardPath, "# 项目卡-mock\n\n## 关键决定\n");
  const store = new MarkdownStore(f.dataDir, kbDir);
  function publish(card: MorningCompanionDecision, date = monday) {
    const companion = MorningCompanion.parse({ schemaVersion: 1, date, finalizedAt: date + "T08:00:00+08:00",
      featuredDecisions: [card], editorModel: "mock", projectBriefCount: 1, highlights: [], missingSources: [] });
    write(kbDir, "晨报/" + date + ".md", "# 晨报\n" + card.title);
    write(kbDir, "晨报/" + date + ".companion.json", JSON.stringify(companion));
  }
  return { f, store, kbDir, locator, publish, quote };
}

it("B1 普通晨报卡退回 v1 写入本人返工，验收真实 v2 文件累计一次机会", async () => {
  const { f, store, locator, publish } = await newsroom();
  const decisionId = "clip-export", artifactRelPath = "out/成片.txt";
  const options = [
    { optionId: "reject", kind: "reject_artifact" as const, label: "退回", decisionText: "字幕挡住商品，退回修改" },
    { optionId: "accept", kind: "accept_artifact" as const, label: "验收", decisionText: "验收通过" },
  ];
  async function vote(i: number) {
    const artifactVersion = "v" + (i + 1);
    const file = write(f.root, artifactRelPath, "成片 " + artifactVersion);
    const artifactSha256 = createHash("sha256").update(fs.readFileSync(file)).digest("hex");
    const reportDate = i ? "2026-12-29" : monday;
    publish({ decisionId, title: "验收成片", summary: "视频交付", category: "accept_artifact", options,
      locator: { ...locator, artifactRelPath, artifactSha256, artifactVersion } }, reportDate);
    const { kind, optionId, decisionText } = options[i];
    return f.client.decideMorningItem({ decisionId, reportDate, source: "companion", kind, optionId,
      decision: decisionText, userVerbatim: decisionText, artifactVersion,
      ...(i === 0 ? { reason: options[0].decisionText } : {}) });
  }
  expect((await vote(0)).decisionReceipt).toMatchObject({ status: "artifact_rejected", artifactVersion: "v1" });
  expect(entries(f)).toMatchObject([{ issueKey: decisionId, status: "active", sourceKind: "owner_quote",
    sourceRefs: ["decision:" + decisionId], occurrences: [{ ownerQuote: options[0].decisionText }], opportunityCount: 0 }]);
  expect((await vote(1)).decisionReceipt).toMatchObject({ status: "artifact_accepted", artifactVersion: "v2" });
  expect(readMorningDecisionReceipts(store)[decisionId].status).toBe("artifact_accepted");
  expect(entries(f)).toMatchObject([{ issueKey: decisionId, opportunityCount: 1, reworkFreeCount: 1 }]);
  expect(entries(f)[0].occurrences).toHaveLength(1);
});

it("B1 仅点击退回按钮，模板文案不作为本人原话入账", async () => {
  const { f, locator, publish } = await newsroom();
  const decisionId = "clip-no-comment", artifactRelPath = "out/样片.txt";
  const content = "样片 v1";
  write(f.root, artifactRelPath, content);
  const artifactSha256 = createHash("sha256").update(content).digest("hex");
  const option = { kind: "reject_artifact" as const, optionId: "redo", label: "还要改", decisionText: "退回重做样片" };
  publish({ decisionId, title: "验收样片", summary: "视频交付", category: "accept_artifact", options: [option],
    locator: { ...locator, artifactRelPath, artifactSha256, artifactVersion: "v1" } });
  const result = await f.client.decideMorningItem({ decisionId, reportDate: monday, source: "companion",
    kind: option.kind, optionId: option.optionId, decision: option.decisionText, userVerbatim: option.decisionText });
  expect(result.decisionReceipt?.status).toBe("artifact_rejected");
  expect(entries(f)).toMatchObject([{ issueKey: decisionId, sourceKind: "verified_receipt",
    occurrences: [{ ownerQuote: expect.stringContaining("未附") }] }]);
  expect(entries(f)[0].occurrences[0].ownerQuote).not.toContain(option.decisionText);
});

async function candidate(highRisk = false) {
  const room = await newsroom(), { f, quote, locator, publish } = room;
  const issueKey = "caption", decisionId = "evo:" + issueKey;
  for (const i of [1, 2]) {
    await post(f.client, "rework", { issueKey, title: "字幕避让", summary: "保留安全区",
      retireWhen: "连续两次成片无返工", requiredCleanOpportunities: 2,
      ...quote("cut" + i, "第" + i + "版字幕遮挡价格"), ...(highRisk ? { highRiskDomain: "global_rule" } : {}) });
  }
  const { candidateLines } = collectMondayEvolutionPromptLines(f.dataDir, { day: monday });
  expect(candidateLines).toEqual([expect.stringContaining("decisionId=" + decisionId)]);
  function vote(decision: string, reportDate = monday) {
    const optionId = decision === "退役" ? "retire" : decision === "批准" ? "approve" : "reject";
    publish({ decisionId, title: decision + "字幕避让补丁", summary: "复核补丁", category: "direction", locator,
      options: [{ optionId, kind: "decide", label: decision, decisionText: decision }] }, reportDate);
    return f.client.decideMorningItem({ decisionId, reportDate, source: "companion", optionId,
      kind: "decide", decision, intent: "record" });
  }
  async function readyToRetire() {
    for (let i = 0; i < 2; i++) await post(f.client, "opportunities", { issueKey, reworkOccurred: false });
    expect(await post(f.client, "retire-scan", {})).toMatchObject({ pendingRetire: [{ issueKey, status: "pending_retire" }] });
    const { pendingRetireLines } = collectMondayEvolutionPromptLines(f.dataDir, { day: "2027-01-04" });
    // R2 NB-1: pending_retire uses dedicated `evo:retire:<key>` so prior approval receipt never suppresses it.
    expect(pendingRetireLines).toEqual([expect.stringContaining("decisionId=evo:retire:" + issueKey)]);
  }
  return { ...room, vote, readyToRetire, issueKey, decisionId, candidateLines };
}

it.each([["批准", "approved"], ["驳回", "archived"]])("B1 周一候选卡%s写入台账与回执", async (action, status) => {
  const { f, vote, decisionId, store, issueKey } = await candidate();
  expect((await vote(action)).decisionReceipt).toMatchObject({ decisionId, decisionText: action });
  expect(entries(f)).toMatchObject([{ issueKey, status }]);
  expect(readMorningDecisionReceipts(store)[decisionId].decisionText).toBe(action);
});

it("B1 已批准的临时补丁经扫描后由周一待退役卡确认退役", async () => {
  const { f, issueKey, readyToRetire, vote, decisionId } = await candidate();
  await post(f.client, "decide", { issueKey, action: "approve" });
  await readyToRetire();
  expect((await vote("退役", "2027-01-04")).decisionReceipt).toMatchObject({ decisionId, decisionText: "退役" });
  expect(entries(f)).toMatchObject([{ issueKey, status: "retired" }]);
});

it("B1 同一 evo 卡上周批准后，本周退役不能复用上周的批准回执", async () => {
  freeze();
  vi.setSystemTime(new Date(monday + "T08:00:00+08:00"));
  const { f, vote, readyToRetire, store, decisionId, issueKey } = await candidate();
  markMondayEvolutionProposalsDelivered(f.dataDir, [issueKey], monday);
  await vote("批准");
  expect(entries(f)[0].status).toBe("approved");
  vi.setSystemTime(new Date("2027-01-04T08:00:00+08:00"));
  await readyToRetire();
  const result = await vote("退役", "2027-01-04");
  expect({ status: entries(f)[0].status, decision: readMorningDecisionReceipts(store)[decisionId].decisionText,
    replay: !!result.alreadyDecided }).toEqual({ status: "retired", decision: "退役", replay: false });
});

it("B1 高风险候选未落槌返回 428，台账、项目卡与晨报回执均不变", async () => {
  const { f, store, vote, decisionId, locator } = await candidate(true);
  const before = () => [entries(f), store.readOptional(MORNING_DECISIONS_LEDGER_REL), store.readOptional(locator.projectCardPath)];
  const snapshot = before();
  expect(entries(f)[0]).toMatchObject({ status: "candidate", requiresOwnerGavel: true });
  await expect(vote("批准")).rejects.toMatchObject({ status: 428 });
  expect(before()).toEqual(snapshot);
  expect(readMorningDecisionReceipts(store)[decisionId]).toBeUndefined();
});

it("B1 主编提示词将重复毛病和真实候选合并为一段，证据不重复", async () => {
  const { f, store, kbDir, candidateLines } = await candidate();
  write(kbDir, "工具/重复毛病台账.md", "- 导出漏音轨，累计 3 次，须检查声道\n");
  const recurringIssues = extractRecurringIssuesFromKb(store);
  expect(recurringIssues).toEqual([expect.stringContaining("导出漏音轨")]);
  const prompt = buildMorningEditorPrompt({ day: monday, dataDir: f.dataDir, briefs: [], missingSources: [],
    answeredIds: new Set(), snoozedIds: new Set(), roomsSummary: [], orphanThreads: [], radarSummary: "",
    clipsSummary: "", overviewPendingText: "", opsAnomalies: { activeAlerts: [], unresolvedNotifications: [], renewalAlerts: [] },
    recurringIssues: [...recurringIssues, ...candidateLines], mondayEvolutionCandidates: candidateLines });
  const blocks = prompt.split(/(?=^### )/m).filter(block => /^### [^\n]*(重复毛病|自进化候选)/.test(block));
  expect(blocks).toHaveLength(1);
  for (const line of [...recurringIssues, ...candidateLines]) {
    expect(blocks[0]).toContain(line);
    expect(prompt.split(line)).toHaveLength(2);
  }
});

async function mcpClient(f: Fixture) {
  const { token } = await f.client.issueToken({ caller: "mcp", label: "r1-test" });
  return new RemoteKernelClient(f.url, { token });
}
const recallIds = ["kb_recall_status", "kb_recall_proactive", "kb_recall_cite"];
it("B2 能力目录新增四项可调用能力，在线 MCP 核心直连仍严格为 17 项", async () => {
  const f = await fixture(), client = await mcpClient(f);
  const { items } = await client.listCapabilityCatalog({ includeRemoteNodes: false, kind: "capability", limit: 500 });
  const online = await listMcpTools(async () => ({ client, url: f.url, local: true }));
  expect(online).toHaveLength(17);
  expect(online.map(t => t.name).sort()).toEqual([...CORE_MCP_TOOL_NAMES].sort());
  for (const id of [...recallIds, "propose_ai_idea"]) {
    expect(items.find(i => i.invokeCapabilityId === id)).toMatchObject({ available: true, callable: true });
    expect(online.map(t => t.name)).not.toContain(id);
  }
});

it("B2 经真实能力调用登记视频选题，30 天停推期间不记召回，成品引用后恢复", async () => {
  const f = await fixture(), client = await mcpClient(f);
  const t0 = freeze(), relPath = "主题剪藏收件箱/访谈/首屏.md";
  const status = () => client.invokeCapability("kb_recall_status");
  const select = () => client.invokeCapability("kb_recall_proactive", { trigger: "video_skill", relPaths: [relPath] });
  expect((await status()).result).toMatchObject({ proactiveRecallCount: 0, artifactCitationCount: 0, proactiveEnabled: true });
  expect((await select()).result).toMatchObject({ proactiveRecallCount: 1 });
  vi.setSystemTime(t0 + 30 * day);
  expect((await status()).result).toMatchObject({ autoDisabled: true, proactiveEnabled: false, daysSinceLastCitationOrStart: 30 });
  expect((await select()).result).toMatchObject({ proactiveRecallCount: 1, proactiveEnabled: false });
  const artifactRef = "成片/开场.mp4";
  expect((await client.invokeCapability("kb_recall_cite", { relPath, artifactRef })).result)
    .toMatchObject({ artifactCitationCount: 1, proactiveEnabled: true, autoDisabled: false });
  expect((await select()).result).toMatchObject({ proactiveRecallCount: 2 });
  expect((await status()).result).toMatchObject({ proactiveEnabled: true, artifactCitationCount: 1, daysSinceLastCitationOrStart: 0 });
});

it("B2 propose_ai_idea 拦截自嗨，放行业务提案并落盘项目想法箱", async () => {
  const f = await fixture(), client = await mcpClient(f), { projectId } = await f.project();
  fs.mkdirSync(path.join(f.root, "docs/harness"), { recursive: true });
  const file = path.join(f.root, "docs/harness/ideas.md");
  const propose = (title: string, summary: string) => client.invokeCapability("propose_ai_idea", {
    projectId, title, summary, estimatedImpactScore: 100, activePriorityLink: "直播销售", evidenceRefs: ["工单#82"],
  });
  expect((await propose("给 Syn 加个新面板", "调整界面布局")).result).toMatchObject({
    accepted: false, written: false, reasons: expect.arrayContaining([expect.stringContaining("元工程")]),
  });
  expect(fs.existsSync(file)).toBe(false);
  expect((await propose("恢复直播下单", "修复商品链接失效导致无法付款")).result)
    .toMatchObject({ accepted: true, written: true });
  const contents = fs.readFileSync(file, "utf8");
  expect(contents).toContain("[来源: AI高权提案] 恢复直播下单");
  expect(contents).not.toContain("新面板");
});

it("N1 MCP 令牌即使持有真实原话也只能登记推断，禁止裁决、纠偏及扫描", async () => {
  const f = await fixture(), client = await mcpClient(f), { quote } = await evidence(f);
  const issueKey = "mask", body = { issueKey, title: "遮挡", summary: "字幕挡住商品", ...quote("direct", "请把字幕移开") };
  expect(await post(client, "rework", body)).toMatchObject({ issueKey, sourceKind: "ai_inference" });
  for (const i of [1, 2]) await post(f.client, "rework", { ...body, ...quote("real" + i, "字幕遮挡第" + i + "次") });
  const before = entries(f);
  expect(before).toMatchObject([{ issueKey, status: "candidate", sourceKind: "owner_quote" }]);
  await expect(post(client, "decide", { issueKey, action: "approve" })).rejects.toMatchObject({ status: 403 });
  await expect(post(client, "recheck", { sourceRef: "item:real1", correctionReason: "误报" })).rejects.toMatchObject({ status: 403 });
  await expect(post(client, "retire-scan", {})).rejects.toMatchObject({ status: 403 });
  expect(entries(f)).toEqual(before);
});

it("N1 非本人提交高风险批准也应先返回 403，不能创建落槌票据", async () => {
  const { f, issueKey } = await candidate(true), client = await mcpClient(f);
  const before = new Set((await f.client.listGavelTickets()).map(ticket => ticket.id));
  const httpStatus = await post(client, "decide", { issueKey, action: "approve" }).then(() => 200, error => error.status);
  const newTickets = (await f.client.listGavelTickets()).filter(t => !before.has(t.id))
    .map(({ caller, category, status }) => ({ caller, category, status }));
  expect({ httpStatus, newTickets, status: entries(f)[0].status })
    .toEqual({ httpStatus: 403, newTickets: [], status: "candidate" });
});

it("N3 二次推断不续期，第 14 天后归档，本人原话重开且清空旧证据", async () => {
  const f = await fixture(), { quote } = await evidence(f), t0 = freeze();
  const issueKey = "mask", base = { issueKey, title: "遮挡", summary: "重做字幕" };
  async function infer(i: number) {
    return post(f.client, "rework", { ...base, threadId: "bot", itemId: "guess" + i,
      ownerQuote: "推断遮挡", sourceKind: "ai_inference", sourceRefs: ["doc:guess"] });
  }
  expect((await infer(1)).lastVerified).toBe(iso(t0));
  vi.setSystemTime(t0 + 13 * day);
  expect(await infer(2)).toMatchObject({ lastVerified: iso(t0), updatedAt: iso(Date.now()), status: "candidate" });
  expect(listReworkEvolution(f.dataDir, t0 + 14 * day).archived).toEqual([]);
  vi.setSystemTime(t0 + 14 * day + 1);
  expect(listReworkEvolution(f.dataDir).archived).toMatchObject([{ issueKey, status: "archived" }]);
  const real = quote("real", "请返工，字幕挡住商品");
  await post(f.client, "rework", { ...base, ...real });
  expect(entries(f)).toMatchObject([{ issueKey, sourceKind: "owner_quote", status: "active", lastVerified: iso(Date.now()),
    sourceRefs: [], occurrences: [{ itemId: "real", ownerQuote: real.ownerQuote }] }]);
  expect(entries(f)[0].archivedReason).toBeUndefined();
});

it("N3 送达七天过期后，本人新返工另起周期且不沿用旧过期时间", async () => {
  const { f, quote, issueKey } = await candidate();
  const t0 = freeze();
  markMondayEvolutionProposalsDelivered(f.dataDir, [issueKey], monday, t0);
  vi.setSystemTime(t0 + 7 * day);
  expect(listReworkEvolution(f.dataDir).expired).toMatchObject([{ issueKey }]);
  for (const i of [1, 2]) {
    const item = quote("next" + i, "新视频第" + i + "次字幕返工");
    await post(f.client, "rework", { issueKey, title: "新视频字幕", summary: "请调整", ...item });
    const entry = entries(f)[0];
    expect(entry).toMatchObject({ status: i === 1 ? "active" : "candidate", sourceKind: "owner_quote" });
    expect(entry.occurrences.map(o => o.itemId)).toEqual(["next1", "next2"].slice(0, i));
    expect(entry.expiresAt).toBeUndefined();
    expect(entry.proposedMondayDay).toBeUndefined();
  }
});

it("N4 误判完成核销待办，HTTP 纠偏恢复原通知并清除旧核销关联", async () => {
  const f = await fixture(), { projectId, fact, threadId } = await evidence(f);
  const db = new IndexDb(f.dataDir);
  onTestFinished(() => db.sql.close());
  const create = (key: string) => db.createNotification({ projectId, dedupKey: "todo:" + key, title: "验收",
    message: "请核查字幕", level: "info", resolved: false }).notificationId;
  const target = create("caption"), other = create("audio");
  db.updateNotification(other, { resolved: true });
  expect(db.notification(target).resolved).toBe(false);
  const result = await fact("bad", "done", "字幕已全部修好");
  expect(result.clearedNotificationIds).toEqual([target]);
  expect(db.notification(target).resolved).toBe(true);
  // [旧预期：旧配对凭据 legacy 可直接调 /api/evolution/recheck → 新预期：旧配对凭据由 evolution.ts 403 拦截，须由真实 desktop 身份直连纠偏 → 依据：v0.3.22 独立测试与 R1 复审加固桌面直连门禁]
  const { token } = await f.client.issueToken({ caller: "desktop", label: "r1-desktop" });
  const desktop = new RemoteKernelClient(f.url, { token });
  const correct = () => desktop.request("/api/evolution/recheck", z.any(), {
    method: "POST", body: JSON.stringify({ sourceRef: "thread:" + threadId + "#bad", correctionReason: "串单" }),
    headers: { "x-syn-desktop-ui": "1" },
  });
  expect(await correct()).toMatchObject({ affectedFactIds: [result.fact.id], restoredNotificationIds: [target] });
  expect(db.notification(target).resolved).toBe(false);
  expect(db.notification(other).resolved).toBe(true);
  expect(listProjectFacts(f.dataDir, projectId)).toMatchObject([{ needsRecheck: true, clearedNotificationIds: [] }]);
  db.updateNotification(target, { resolved: true });
  expect((await correct()).restoredNotificationIds).toEqual([]);
  expect(db.notification(target).resolved).toBe(true);
});

it("N6 演练有真实选材也不建指标，已有指标跨停推边界也不改写", () => {
  const dir = temp(), root = temp(), kbDir = path.join(root, "01-精华层");
  fs.mkdirSync(kbDir);
  const clip = write(root, "02-Topics/作者/实录.md", "# 访谈实录".padEnd(1850, "文"));
  const file = path.join(dir, "modules/memory/kb-recall-metrics.json");
  const store = new MarkdownStore(dir, kbDir), t0 = Date.now();
  const rehearse = (nowMs: number) => gatherRadarAndClipsWindowed(store, { nowMs, readOnlyMetrics: true });
  expect(rehearse(t0).clipsSummary).toContain("访谈实录");
  expect(fs.existsSync(file)).toBe(false);
  expect(gatherRadarAndClipsWindowed(store, { nowMs: t0 }).clipsSummary).toContain("访谈实录");
  const snapshot = () => ({ stat: fs.statSync(file, { bigint: true }).mtimeNs, bytes: fs.readFileSync(file, "utf8") });
  const before = snapshot();
  expect(JSON.parse(before.bytes)).toMatchObject({ proactiveRecallCount: 1, autoDisabledAt: null });
  expect(rehearse(t0 + 1000).clipsSummary).toContain("访谈实录");
  const end = t0 + 30 * day;
  fs.utimesSync(clip, new Date(end), new Date(end));
  expect(rehearse(end)).toMatchObject({ clipsSummary: "", clipProactiveDisabled: true });
  expect(snapshot()).toEqual(before);
});

it("N10 热配置降到 1 仍需两次独立证据才可展示和批准，包括历史单次候选", () => {
  const dir = temp(), key = "runtime-and-automation", issueKey = "caption";
  const evolution = EvolutionHotConfigSchema.parse({ reworkMinCount: 1 });
  commitUnifiedConfig(dir, { machineId: "local", primaryWriterMachineId: "local", primaryWriterOnline: true,
    input: { baseRev: 0, domains: { [key]: { ...createDefaultUnifiedConfigDomains()[key], evolution } } } });
  expect(readEvolutionHotConfig(dir).reworkMinCount).toBe(1);
  const occurrence = (itemId: string): RecordReworkInput => ({ issueKey, title: "字幕", summary: "避让价格",
    threadId: "edit", itemId, ownerQuote: "返工" + itemId });
  const collect = () => collectMondayEvolutionPromptLines(dir, { day: monday }).candidateLines;
  const approve = () => resolveEvolutionDecision(dir, { issueKey, action: "approve" });
  expect(recordReworkOccurrence(dir, occurrence("one")).status).toBe("active");
  expect(collect()).toEqual([]);
  expect(approve).toThrow(expect.objectContaining({ status: 409 }));
  // 模拟旧版本已把一次返工标成 candidate，分别检查展示和裁决的独立防线。
  const old = ledger(dir);
  old.entries[0].status = "candidate";
  fs.writeFileSync(ledgerFile(dir), JSON.stringify(EvolutionLedgerDocSchema.parse(old)));
  expect(collect()).toEqual([]);
  expect(approve).toThrow(expect.objectContaining({ status: 409 }));
  expect(recordReworkOccurrence(dir, occurrence("two")).status).toBe("candidate");
  expect(collect()).toEqual([expect.stringContaining("decisionId=evo:caption")]);
  expect(approve().status).toBe("approved");
});
