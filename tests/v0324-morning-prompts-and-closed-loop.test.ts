import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { commitUnifiedConfig } from "../src/infra/config/unifiedConfigStore";
import { readMorningDecisionReceipts } from "../src/kernel/memory/decisionCoordinator";
import { resolveMorningDecisionIntent } from "../src/kernel/memory/decisionFollowUp";
import { LedgerStore } from "../src/kernel/memory/ledger";
import { MarkdownStore } from "../src/kernel/memory/markdownStore";
import { MorningBriefingOrchestrator } from "../src/kernel/memory/morningOrchestrator";
import { buildMorningEditorPrompt, buildProjectBriefPrompt } from "../src/kernel/memory/morningOrchestratorHelpers";
import {
  DEFAULT_MORNING_CARD_RULES, DEFAULT_MORNING_EDITOR_PROMPT, DEFAULT_MORNING_PROJECT_BRIEF_PROMPT,
  isMondayInShanghai, loadMorningPromptBundle, readDailyUrgentReceiptForMorning,
} from "../src/kernel/memory/morningPromptStore";
import { MorningService } from "../src/kernel/memory/morningReport";
import { parseOverviewAwaitingEntries } from "../src/kernel/memory/overviewDecisions";
import { PROJECT_ASSISTANT_RECIPE_MARKER } from "../src/kernel/memory/projectAssistantFleet";
import type { KernelContext } from "../src/kernel/modules/context";
import { EvolutionLedgerDocSchema } from "../src/shared/contracts/evolution";
import { MorningCompanion, type MorningCompanionDecision } from "../src/shared/contracts/morningCompanion";
import { fixture, type Fixture } from "./kernelFixture";

const monday = "2026-12-28";
const day = "2026-12-30";
const nowIso = day + "T07:50:00+08:00";
const projectName = "零售订单系统";
const projectCardPath = `项目卡-${projectName}.md`;
const promptDir = "modules/config/prompts";
const promptNames = ["morning-editor", "morning-card-rules", "morning-project-brief"];
const receiptPath = "工具/每日任务记录/20261230.md";
const issuePath = "工具/重复毛病台账.md";
const outage = "零售订单系统生产断单 146 小时";
const capacity = "电商视频产线算力突降归零";
const fakeSecret = "sk-proj-" + "fake".repeat(10);

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-morning-"));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function write(root: string, rel: string, text: string | Buffer) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

function companion(date: string, featuredDecisions: MorningCompanionDecision[]) {
  return MorningCompanion.parse({
    schemaVersion: 1, date, finalizedAt: date + "T08:00:00+08:00", editorModel: "mock",
    featuredDecisions, highlights: [], missingSources: [], projectBriefCount: 1,
  });
}

function publish(kbDir: string, cards: MorningCompanionDecision[]) {
  write(kbDir, projectCardPath, "# " + projectName + "\n\n## 关键决定\n");
  write(kbDir, `晨报/${day}.md`, "# 晨报\n请确认待定事项");
  write(kbDir, `晨报/${day}.companion.json`, JSON.stringify(companion(day, cards)));
}

function editor(dataDir?: string, dailyUrgentReceipt?: ReturnType<typeof readDailyUrgentReceiptForMorning>) {
  return buildMorningEditorPrompt({
    day, dataDir, dailyUrgentReceipt, briefs: [], missingSources: [], roomsSummary: [], orphanThreads: [],
    radarSummary: "", clipsSummary: "", answeredIds: new Set(), snoozedIds: new Set(), overviewPendingText: "",
    opsAnomalies: { renewalAlerts: [], activeAlerts: [], unresolvedNotifications: [] },
  });
}

function brief(dataDir?: string) {
  return buildProjectBriefPrompt({
    dataDir, day, nowIso, cutoffIso: monday + "T07:50:00+08:00", threads: [], longUserMessages: [],
    activity: {
      nodeId: "local", machineLabel: "本机", isLocal: true, reasons: [], latestActivityAt: nowIso,
      recentThreadCount: 0, recentArchivedThreadCount: 0, recentFilePaths: [], latestFileMtimeAt: null, associatedRoomIds: [],
      project: { name: projectName, projectId: "orders", machineId: "local", cwd: dataDir ?? os.homedir(),
        isSystem: false, archived: false, createdAt: nowIso, updatedAt: nowIso },
    },
  });
}

function expectDefaults(dir: string) {
  expect(loadMorningPromptBundle(dir)).toMatchObject({
    editor: DEFAULT_MORNING_EDITOR_PROMPT, cardRules: DEFAULT_MORNING_CARD_RULES,
    projectBrief: DEFAULT_MORNING_PROJECT_BRIEF_PROMPT,
  });
}

describe("V4 晨报配置与急事", () => {
  it("主编、卡片、取材三个文件热改立即生效，保留已提交的全局规则和输出格式，去掉旧写作要求", () => {
    const home = tempDir();
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("SYN_V2_DATA_DIR", undefined);
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const dir = path.join(home, ".syn-v2");
    const globalRulesMd = "涉及库存数量时须注明统计时间";
    commitUnifiedConfig(dir, { machineId: "local", primaryWriterMachineId: "local", primaryWriterOnline: true,
      input: { baseRev: 0, globalRulesMd } });
    for (const revision of ["初版", "修订版"]) {
      const texts = ["主编先报缺货", "同批次只用一张卡", "取材只列库存变化"].map(s => revision + s);
      promptNames.forEach((name, i) => write(dir, `${promptDir}/${name}.md`, texts[i]));
      const output = editor();
      const project = brief();
      for (const prompt of [output, project]) {
        expect(prompt).toContain("global-rules.md");
        expect(prompt.split(globalRulesMd)).toHaveLength(2);
        if (revision === "修订版") expect(prompt).not.toContain("初版");
      }
      expect(output).toContain(texts[0]);
      expect(output).toContain(texts[1]);
      expect(project).toContain(texts[2]);
      expect(project).not.toContain("单项目建议 800");
      expect(output).not.toMatch(/独立晨报主编|平日 featuredDecisions|仅需独立验收的不同版本分卡|每张决定卡都须逐项写全|两条防噪音规矩/);
      expect(output).toContain("<<<MORNING_COMPANION_JSON>>>");
      expect(output).toContain("<<<END_MORNING_MARKDOWN>>>");
    }
  });

  it("提示词缺失、空白、超长或路径误建成目录时全部回退通用默认", () => {
    const dir = tempDir();
    expectDefaults(dir);
    const paths = promptNames.map(name => write(dir, `${promptDir}/${name}.md`, "  \n "));
    expectDefaults(dir);
    for (const file of paths) fs.writeFileSync(file, "x".repeat(512_001));
    expectDefaults(dir);
    for (const file of paths) {
      fs.unlinkSync(file);
      fs.mkdirSync(file);
    }
    expectDefaults(dir);
  });

  it("文件存在但读取时权限不足，回退默认提示词", () => {
    const dir = tempDir();
    const files = promptNames.map(name => write(dir, `${promptDir}/${name}.md`, "不应生效"));
    const open = fs.openSync;
    // 用真实路径模拟读权限丢失，保证高权限运行测试时仍能覆盖拒读分支。
    const spy = vi.spyOn(fs, "openSync").mockImplementation((file, flags, mode) => {
      if (files.includes(String(file))) throw Object.assign(Error("拒绝读取"), { code: "EACCES" });
      return open(file, flags, mode);
    });
    try {
      expectDefaults(dir);
      for (const file of files) expect(spy.mock.calls.some(([opened]) => opened === file)).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it("编码损坏的提示词不能作为主编或取材指令", () => {
    const dir = tempDir();
    for (const name of promptNames) write(dir, `${promptDir}/${name}.md`, Buffer.from([0xff, 0xfe, 0xc0]));
    expectDefaults(dir);
  });

  it.each(["目录", "文件"])("拒绝读取符号链接指向的提示词%s", mode => {
    const dir = tempDir();
    const other = tempDir();
    const prompts = path.join(dir, promptDir);
    fs.mkdirSync(path.dirname(prompts), { recursive: true });
    if (mode === "目录") fs.symlinkSync(other, prompts, "dir");
    else fs.mkdirSync(prompts);
    for (const name of promptNames) {
      const target = write(other, name + ".md", "禁止注入外部内容");
      if (mode === "文件") fs.symlinkSync(target, path.join(prompts, name + ".md"));
    }
    expectDefaults(dir);
  });

  it("07:35 长回执首尾的两条急事均置于项目简报之前，不透出疑似密钥", () => {
    const dir = tempDir(), kb = tempDir();
    const store = new MarkdownStore(dir, kb);
    write(kb, receiptPath, [outage, fakeSecret, "例行检查正常。".repeat(850), capacity, fakeSecret].join("\n"));
    const receipt = readDailyUrgentReceiptForMorning(store, day);
    expect(receipt).toMatchObject({ exists: true, relPath: receiptPath });
    const prompt = editor(dir, receipt);
    const start = prompt.indexOf("## 零、07:35");
    const end = prompt.indexOf("## 一、已落盘项目助手简报");
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const urgentBlock = prompt.slice(start, end);
    // [旧预期：07:35 巡检回执标「最高优先」 → 新预期：v0.3.25 严格区分 5 档优先级，07:35 回执限定仅过去 24h 新突发急事或硬截止进 P2、多日未理自动沉底 P5 严禁抢占 P1/P2 → 依据：v0.3.25 晨报重构]
    expect(urgentBlock).toContain("仅过去 24h 新突发急事或硬截止进 P2");
    expect(urgentBlock).toContain("严禁抢占 P1/P2");
    for (const text of [outage, capacity]) {
      expect(receipt.content).toContain(text);
      expect(urgentBlock).toContain(text);
    }
    expect(receipt.content).not.toContain(fakeSecret);
    expect(prompt).not.toContain(fakeSecret);
  });

  it("缺失回执时向主编明示路径和缺口，照常提供后续输入", () => {
    const dir = tempDir();
    const receipt = readDailyUrgentReceiptForMorning(new MarkdownStore(dir, tempDir()), day);
    expect(receipt).toEqual({ relPath: receiptPath, exists: false, content: null });
    const prompt = editor(dir, receipt);
    expect(prompt).toContain(receiptPath);
    expect(prompt).toMatch(/回执缺失.*透明提示/);
    expect(prompt).toContain("<<<END_MORNING_COMPANION_JSON>>>");
  });

  it.each([[monday, true], [day, false]] as const)("按上海日期 %s 编排，只在周一读取和注入未结的重复毛病", async (date, enabled) => {
    expect(isMondayInShanghai(date)).toBe(enabled);
    expect(isMondayInShanghai("2026-02-30")).toBe(false);
    const kbDir = tempDir();
    const f = await fixture({ kbDir });
    const ctx = (f.kernel.moduleHost as unknown as { lastCtx: KernelContext }).lastCtx;
    const issue = "导出遗漏核对单";
    write(kbDir, issuePath, `- ${issue}，累计 3 次，须检查清单\n`);
    write(kbDir, `工具/每日任务记录/${date.replaceAll("-", "")}.md`, outage + "\n" + capacity);
    const reads = vi.spyOn(ctx.memory, "readOptional");
    onTestFinished(() => { reads.mockRestore(); });
    let prompt = "";
    const result = await new MorningBriefingOrchestrator(ctx).orchestrate({
      day: date, nowMs: Date.parse(date + "T07:50:00+08:00"),
      readExternalRadarDigest: async () => ({ ok: true, summary: "" }),
      readPersonalClipsDigest: async () => ({ ok: true, summary: "" }),
      runMorningEditor: async input => {
        prompt = input.prompt;
        return { threadId: "editor", text: [
          "<<<MORNING_MARKDOWN>>>", "# 每日晨报", outage, "<<<END_MORNING_MARKDOWN>>>",
          "<<<MORNING_COMPANION_JSON>>>", JSON.stringify(companion(date, [])), "<<<END_MORNING_COMPANION_JSON>>>",
        ].join("\n") };
      },
    });
    expect(result.status).toBe("finalized");
    expect(reads.mock.calls.filter(([rel]) => rel === issuePath)).toHaveLength(enabled ? 1 : 0);
    expect(prompt.split(issue)).toHaveLength(enabled ? 2 : 1);
    expect(prompt).toContain(outage);
    expect(prompt).toContain(capacity);
  });
});

async function newsroom() {
  const kbDir = tempDir();
  const f = await fixture({ kbDir });
  const { projectId } = await f.client.createProject({ name: projectName, cwd: f.root });
  const nodeId = (await f.client.health()).machine.machineId;
  const bot = await f.client.createBot({ name: "订单项目助手", projectId, mode: "persistent", entryId: "mock" });
  await f.client.saveBotRecipe(bot.botId, PROJECT_ASSISTANT_RECIPE_MARKER + "\n# 订单项目助手");
  write(kbDir, "总览.md", `# 总览\n\n## 在跑\n### ${projectName}\n- 现在：复核中。\n`);
  return { f, kbDir, bot, locator: { projectId, projectName, projectCardPath, nodeId } };
}

// 检查隔离助手进程实际收到的请求，避免仅凭接口回报“已派工”判断成功。
async function handoff(f: Fixture, threadId: string) {
  await f.done(threadId);
  const calls = f.calls().filter(call => call.method === "session/prompt");
  expect(calls).toHaveLength(1);
  return calls[0].params.prompt[0].text as string;
}

describe("V2 晨报拍板与项目助手", () => {
  it("退回成品优先于选项和旧回执上错误的仅记档标记", () => {
    expect(resolveMorningDecisionIntent({ kind: "reject_artifact", intent: "record" },
      { status: "decided", intent: "record", followUp: { phase: "recorded", intent: "record", questions: [] } }))
      .toBe("rework");
    expect(resolveMorningDecisionIntent({ intent: "record" }, { status: "artifact_rejected", intent: "record" }))
      .toBe("rework");
  });

  it("首次写回就将误标记档的成品退回判为返工", () => {
    const dir = tempDir(), kb = tempDir();
    const store = new MarkdownStore(dir, kb);
    const service = new MorningService(store, new LedgerStore(store, dir));
    const decisionId = "reject-first", decision = "退回重新制作";
    publish(kb, [{ decisionId, category: "accept_artifact", title: "签收样片", summary: "核对样片",
      locator: { projectName, projectCardPath, artifactRelPath: "成品/样片.txt", artifactVersion: "v1" },
      options: [{ label: "还要改", optionId: "redo", decisionText: decision, kind: "reject_artifact", intent: "record" }] }]);
    const result = service.decide({ source: "companion", reportDate: day, decisionId, decision,
      kind: "reject_artifact", intent: "record", optionId: "redo", userVerbatim: decision });
    expect(result.decisionReceipt).toMatchObject({ status: "artifact_rejected", intent: "rework" });
    expect(readMorningDecisionReceipts(store)[decisionId].followUp?.phase).not.toBe("recorded");
  });

  it.each(["第二秒字幕挡住了售价，请上移两行", ""])("退回成品真实唤醒助手并按附言来源记账（%s）", async reason => {
    const { f, kbDir, bot, locator } = await newsroom();
    const decisionId = "clip-review", artifactRelPath = "成品/样片.txt", artifactVersion = "v1";
    const content = "第一版样片";
    write(f.root, artifactRelPath, content);
    const artifactSha256 = createHash("sha256").update(content).digest("hex");
    const option = { label: "还要改", optionId: "redo", decisionText: "样片退回重新制作",
      kind: "reject_artifact" as const, intent: "record" as const };
    publish(kbDir, [{ decisionId, category: "accept_artifact", title: "验收样片", summary: "待确认成品",
      locator: { ...locator, artifactRelPath, artifactVersion, artifactSha256 }, options: [option] }]);
    const result = await f.client.decideMorningItem({
      source: "companion", reportDate: day, decisionId, optionId: option.optionId, kind: option.kind,
      intent: option.intent, resolution: "rejected", decision: option.decisionText, artifactVersion,
      userVerbatim: reason || option.decisionText, ...(reason ? { reason } : {}),
    });
    expect(result.decisionReceipt).toMatchObject({ status: "artifact_rejected", intent: "rework" });
    expect(result.followUp).toMatchObject({ phase: "dispatched", intent: "rework",
      target: { mode: "assistant_handoff", projectId: locator.projectId, botId: bot.botId } });
    const text = await handoff(f, result.followUp!.target!.threadId!);
    expect(text).toContain("驳回返工");
    const file = path.join(f.dataDir, "modules/evolution/rework-evolution.json");
    const ledger = EvolutionLedgerDocSchema.parse(JSON.parse(fs.readFileSync(file, "utf8")));
    expect(ledger.entries).toMatchObject([{ issueKey: decisionId, sourceKind: reason ? "owner_quote" : "verified_receipt" }]);
    const { occurrences } = ledger.entries[0];
    expect(occurrences).toHaveLength(1);
    if (reason) {
      expect(text).toContain("老板返工要求：" + reason);
      expect(result.decisionReceipt?.reason).toBe(reason);
      expect(occurrences[0].ownerQuote).toBe(reason);
    } else {
      expect(result.decisionReceipt?.reason).toBeUndefined();
      expect(text).toMatch(/老板返工要求：.*未附具体文字说明/);
      expect(occurrences[0].ownerQuote).toContain("未附具体文字说明");
      expect(occurrences[0].ownerQuote).not.toContain(option.decisionText);
    }
  });

  it.each(["direction", "answer_question"] as const)("%s 只有项目定位也能继续执行", async category => {
    const { f, kbDir, bot, locator } = await newsroom();
    const decision = "按人工复核方案整理待处理订单";
    const decisionId = "review-orders";
    publish(kbDir, [{ decisionId, category, title: "订单处理方案", summary: "请选择订单复核方式", locator,
      options: [{ kind: "decide", label: "人工复核", optionId: "review", decisionText: decision }] }]);
    const result = await f.client.decideMorningItem({
      source: "companion", reportDate: day, decisionId, optionId: "review", kind: "decide", decision,
    });
    expect(result.decisionReceipt?.sourceThreadId).toBeUndefined();
    expect(result.decisionReceipt).toMatchObject({ intent: "continue", sourceProjectId: locator.projectId });
    expect(result.followUp).toMatchObject({ intent: "continue", phase: "dispatched",
      target: { mode: "assistant_handoff", projectId: locator.projectId, botId: bot.botId } });
    expect(await handoff(f, result.followUp!.target!.threadId!)).toContain(decision);
  });

  it("高风险单次授权缺少明确确认，拦截且不派工、不落决定", async () => {
    const { f, kbDir, locator } = await newsroom();
    const decisionId = "publish", decision = "仅批准本次发布";
    publish(kbDir, [{ decisionId, category: "authorize_once", title: "发布审批", summary: "仅限本次",
      locator: { ...locator, approvalId: "publish-once" }, options: [{
        label: "批准", kind: "authorize_once", resolution: "confirmed", requiresHighRiskConfirm: true,
        optionId: "confirm", decisionText: decision,
      }] }]);
    await expect(f.client.decideMorningItem({
      source: "companion", reportDate: day, decisionId, optionId: "confirm", decision,
      kind: "authorize_once", resolution: "confirmed", intent: "continue",
    })).rejects.toMatchObject({ status: 428 });
    expect(readMorningDecisionReceipts(new MarkdownStore(f.dataDir, kbDir))[decisionId]).toBeUndefined();
    expect(f.calls().filter(call => call.method === "session/prompt")).toHaveLength(0);
  });
});

function overviewCase(body: string, questions: { title: string; clause?: string; remaining?: string }[]) {
  const root = tempDir(), kbDir = tempDir();
  const store = new MarkdownStore(root, kbDir);
  const service = new MorningService(store, new LedgerStore(store, root));
  const prefix = `# 总览\n\n## 在跑\n### ${projectName}\n- 现在：核对中。\n- 等他定：`;
  const suffix = "\n### 新品店铺\n- 等他定：确认样品数量。\n\n## 结束\n";
  const original = prefix + body + suffix;
  write(kbDir, "总览.md", original);
  const entries = parseOverviewAwaitingEntries(original).filter(entry => entry.projectName === projectName);
  const cards = questions.map(({ title, clause, remaining }, i): MorningCompanionDecision => {
    const parent = entries.length === 1 ? entries[0] : entries.find(entry => entry.cleanText === clause);
    if (!parent) throw Error("找不到测试待定项");
    return {
      decisionId: "vote-" + i, overviewDecisionId: parent.decisionId,
      ...(questions.length > 1 || clause ? { subQuestionId: "part-" + i } : {}),
      ...(clause ? { subQuestionClause: clause } : {}),
      category: "direction", title, summary: "请确定处理方式", locator: { projectName, projectCardPath },
      options: [{ kind: "decide", optionId: "choose", label: "按建议执行", decisionText: "按建议执行" + title,
        ...(remaining ? { remainingOverviewClause: remaining } : {}) }],
    };
  });
  publish(kbDir, cards);

  function vote(i: number) {
    const card = cards[i];
    const result = service.decide({ source: "companion", reportDate: day, decisionId: card.decisionId,
      optionId: "choose", kind: "decide", decision: card.options[0].decisionText, intent: "record",
      overviewDecisionId: card.overviewDecisionId, subQuestionId: card.subQuestionId });
    expect(result.alreadyDecided).not.toBe(true);
    expect(readMorningDecisionReceipts(store)[card.decisionId]).toMatchObject({
      status: "decided", decisionText: card.options[0].decisionText,
      ...(card.subQuestionId ? { subQuestionId: card.subQuestionId } : {}),
    });
    const updated = store.readDoc("总览.md").content;
    expect(updated.startsWith(prefix)).toBe(true);
    expect(updated.endsWith(suffix)).toBe(true);
    return updated.slice(prefix.length, -suffix.length);
  }
  return { vote };
}

describe("V3 总览仅核销确实已答的部分", () => {
  it("四项成片合为一行，只点 015 且没有子句定位，保留其他成片和盲听拍板", () => {
    const body = "看片签收 v5.0 4 条成片（015/013/017/014），并盲听 16 条对比包拍板语音网关切引擎A还是引擎B。";
    const { vote } = overviewCase(body, ["015", "013", "017", "014"].map(id => ({ title: "确认成片 " + id })));
    const remaining = vote(0);
    expect(remaining).not.toBe("无。");
    expect(remaining).toContain("013/017/014");
    expect(remaining).toContain("盲听 16 条对比包拍板语音网关切引擎A还是引擎B。");
    expect(remaining).toContain("v5.0");
  });

  it("两项合并只定订单复核，无子句定位也要完整保留带小数价格的相框事项", () => {
    const frame = "+¥9.9 相框放照片怎么挂下单入口。";
    const { vote } = overviewCase("拍板元旦新品来单先全转人工复核还是补改自动后厨，以及 " + frame,
      [{ title: "新品订单处理策略" }, { title: "相框下单入口" }]);
    const remaining = vote(0);
    expect(remaining).not.toBe("无。");
    expect(remaining).toContain(frame);
  });

  const clauses = ["确定发货时间", "选择包装颜色", "确认赠品数量"];
  const questions = clauses.map(clause => ({ title: clause, clause }));
  it.each([
    ["分号", "确定发货时间；选择包装颜色；确认赠品数量。", "确定发货时间；确认赠品数量。"],
    ["编号", "①确定发货时间②选择包装颜色③确认赠品数量。", "①确定发货时间③确认赠品数量。"],
  ])("%s分隔时只剥离中间项，保留其他原文", (_, before, after) => {
    expect(overviewCase(before, questions).vote(1)).toBe(after);
  });

  it("整行只有一个决定且无子项，正常清账", () => {
    expect(overviewCase("确定发货时间。", [{ title: "确定发货时间" }]).vote(0)).toBe("无。");
  });

  it("选项明确给出剩余子句时原样保留", () => {
    const remaining = "确认赠品数量";
    const { vote } = overviewCase("确定发货时间以及确认赠品数量。", [
      { title: "安排发货", remaining }, { title: "核对赠品" },
    ]);
    expect(vote(0)).toBe(remaining + "。");
  });

  it("逐个处理兄弟项，仅最后一项结案后清空整行", () => {
    const { vote } = overviewCase("①确定发货时间②选择包装颜色③确认赠品数量。", questions);
    expect(vote(1)).toBe("①确定发货时间③确认赠品数量。");
    expect(vote(0)).toBe("③确认赠品数量。");
    expect(vote(2)).toBe("无。");
  });

  it("支持 1）与 1、编号分隔，且残余子句为空但仍有兄弟项时拒绝误清整行", () => {
    expect(overviewCase("1）确定发货时间 2）选择包装颜色 3）确认赠品数量。", questions).vote(1)).toBe("1）确定发货时间 3）确认赠品数量。");
    expect(overviewCase("1、确定发货时间 2、选择包装颜色 3、确认赠品数量。", questions).vote(0)).toBe("2、选择包装颜色 3、确认赠品数量。");
    const body = "确定发货时间以及选择包装颜色。";
    const { vote } = overviewCase(body, [
      { title: "确定发货时间", remaining: "无" },
      { title: "选择包装颜色" },
    ]);
    expect(vote(0)).toBe(body);
  });

  it("自进化 evo: 卡片无论批准或驳回，即使前端带 continue/rework 意图也强制仅记档不派工", () => {
    expect(resolveMorningDecisionIntent({
      decisionId: "evo:caption-safe", kind: "decide", intent: "continue", resolution: "confirmed", targetThreadId: "t-1",
    })).toBe("record");
    expect(resolveMorningDecisionIntent({
      decisionId: "evo:caption-safe", kind: "decide", intent: "rework", resolution: "rejected", targetThreadId: "t-1",
    })).toBe("record");
    expect(resolveMorningDecisionIntent({
      kind: "authorize_once", resolution: "rejected", targetThreadId: "t-1",
    })).toBe("rework");
  });

  it("热配置覆盖项目取材模板后仍保留代码层不可绕过的安全硬红线", () => {
    const dir = tempDir();
    write(dir, `${promptDir}/morning-project-brief.md`, "自定义极简取材模板：只列一条变化。");
    const out = brief(dir);
    expect(out).toContain("自定义极简取材模板");
    expect(out).toContain("待办状态本身不产生新授权");
    expect(out).toContain("严禁擅自开新任务、代写或拍板");
  });
});
