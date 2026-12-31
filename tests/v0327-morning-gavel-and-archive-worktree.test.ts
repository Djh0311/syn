import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { fixture, type Fixture } from "./kernelFixture";
import { digestFrozenInvocation, GavelGate, type FrozenGavelInvocation } from "../src/infra/gateway/gavelGate";
import {
  cleanupOrphanPureLaborContainers,
  reservePureLaborWorkspace,
} from "../src/kernel/agent/pureLaborReviewStore";
import { createPureLaborWorkspace } from "../src/kernel/agent/pureLaborWorkspace";
import { isOwnerPersonalActionAuthorized } from "../src/kernel/agent/userOriginPolicy";
import { readLocalCallerToken } from "../src/kernel/authStore";
import { readBotMaintenanceConfig } from "../src/kernel/bots/botMaintenance";
import { ConversationMeta } from "../src/kernel/conversationMeta";
import { IndexDb } from "../src/kernel/db";
import { prepareThreadArchiveScope } from "../src/kernel/domains/sessionsDomain";
import { localDay } from "../src/kernel/memory/decisionCoordinator";
import { buildFrozenGavelReplayContext } from "../src/kernel/modules/routerGavel";
import { MorningCompanion, MorningCompanionDecision } from "../src/shared/contracts/morningCompanion";
import { resolveBotMaintenanceHotConfig } from "../src/shared/contracts/unifiedConfig";

const TODAY = localDay(new Date());

function writeRel(root: string, relPath: string, content: string): string {
  const full = path.join(root, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
  return full;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function initGitRepo(baseDir: string, name = "repo"): string {
  const cwd = path.join(baseDir, name);
  fs.mkdirSync(cwd, { recursive: true });
  git(cwd, "init", "-b", "main");
  git(cwd, "config", "user.email", "v0327-test@example.com");
  git(cwd, "config", "user.name", "v0327-test");
  fs.writeFileSync(path.join(cwd, "README.md"), "# v0327 repo\n", "utf8");
  git(cwd, "add", ".");
  git(cwd, "commit", "-m", "initial commit");
  return cwd;
}

function makeDecision(
  partial: Partial<MorningCompanionDecision> & {
    decisionId: string;
    title: string;
    summary: string;
    projectName?: string;
    projectId?: string;
  },
): MorningCompanionDecision {
  const { projectName = "订单调度台", projectId, locator, ...rest } = partial;
  return MorningCompanionDecision.parse({
    category: "direction",
    priorityTier: "p2",
    options: [],
    locator: {
      projectName,
      ...(projectId ? { projectId } : {}),
      projectCardPath: `项目卡-${projectName}.md`,
      ...locator,
    },
    ...rest,
  });
}

function seedTodayMorningReport(
  kbDir: string,
  featuredDecisions: MorningCompanionDecision[],
  finalizedAt = `${TODAY}T08:00:00+08:00`,
): void {
  writeRel(
    kbDir,
    "总览.md",
    "# 总览\n\n## 在跑\n### 订单调度台\n- 等他定：待确认事项\n\n## 结束\n",
  );
  writeRel(kbDir, "项目卡-订单调度台.md", "# 订单调度台\n\n## 关键决定\n");
  writeRel(kbDir, `晨报/${TODAY}.md`, `# ${TODAY} 每日晨报\n\n## 今日真需出面\n测试晨报与高危落槌闭环。\n`);
  const companion = MorningCompanion.parse({
    schemaVersion: 1,
    date: TODAY,
    finalizedAt,
    editorModel: "v0327-test-editor",
    featuredDecisions,
    highlights: [],
    missingSources: [],
    projectBriefCount: 1,
  });
  writeRel(kbDir, `晨报/${TODAY}.companion.json`, JSON.stringify(companion, null, 2));
}

function seedHighRiskEvoCandidates(
  dataDir: string,
  items: ReadonlyArray<{ issueKey: string; title?: string; highRiskDomain?: "global_rule" | "spend_permission" }>,
): void {
  const nowIso = new Date().toISOString();
  const expiresIso = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
  writeRel(
    dataDir,
    "modules/evolution/rework-evolution.json",
    JSON.stringify(
      {
        schemaVersion: 1,
        updatedAt: nowIso,
        entries: items.map((item) => ({
          id: `evo-entry-${item.issueKey}`,
          issueKey: item.issueKey,
          title: item.title ?? "修改全局规则与付费权限",
          summary: "将高风险规则与费用边界固化为共享全局约束",
          projectName: "订单调度台",
          sourceKind: "owner_quote",
          temporalKind: "permanent_rule",
          riskLevel: "high",
          highRiskDomain: item.highRiskDomain ?? "global_rule",
          requiresOwnerGavel: true,
          status: "candidate",
          lastVerified: nowIso,
          sourceRefs: [],
          occurrences: [
            {
              id: `occ-${item.issueKey}-1`,
              threadId: "thread-seed-1",
              itemId: "item-seed-1",
              ownerQuote: "以后统一按这条规则走",
              at: nowIso,
              projectName: "订单调度台",
            },
            {
              id: `occ-${item.issueKey}-2`,
              threadId: "thread-seed-2",
              itemId: "item-seed-2",
              ownerQuote: "第二次再次强调按这条规则走",
              at: nowIso,
              projectName: "订单调度台",
            },
          ],
          opportunityCount: 0,
          reworkFreeCount: 0,
          requiredCleanOpportunities: 3,
          proposedMondayDay: TODAY,
          expiresAt: expiresIso,
          createdAt: nowIso,
          updatedAt: nowIso,
        })),
      },
      null,
      2,
    ),
  );
}

/** Read and verify the authentic local `desktop` token (distinct from `legacy` authToken). */
async function readAndVerifyDesktopToken(f: Fixture, legacyToken: string): Promise<string> {
  const desktopToken = readLocalCallerToken(f.dataDir, "desktop");
  expect(desktopToken, "readLocalCallerToken(desktop)").toBeTruthy();
  expect(desktopToken).not.toBe(legacyToken);
  expect(desktopToken!.startsWith("syn_desktop_")).toBe(true);

  const tokensRes = await fetch(`${f.url}/api/tokens`, {
    headers: { authorization: `Bearer ${desktopToken!}` },
  });
  expect(tokensRes.status).toBe(200);
  const tokens = (await tokensRes.json()) as Array<{ caller: string; prefix: string; revokedAt?: string }>;
  expect(tokens.some((t) => t.caller === "desktop" && !t.revokedAt && t.prefix === "syn_desk")).toBe(true);
  expect(tokens.some((t) => t.caller === "legacy" && !t.revokedAt)).toBe(true);
  return desktopToken!;
}

async function issueCallerToken(
  baseUrl: string,
  desktopToken: string,
  caller: "remote" | "cli" | "mcp" | "bot" | "feishu",
  label: string,
): Promise<string> {
  const res = await fetch(`${baseUrl}/api/tokens/issue`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${desktopToken}`,
      "content-type": "application/json",
      "x-syn-desktop-ui": "1",
    },
    body: JSON.stringify({ caller, label }),
  });
  expect(res.status, `issueToken(${caller})`).toBe(200);
  const body = (await res.json()) as { token?: string };
  expect(typeof body.token).toBe("string");
  return body.token!;
}

/** Create a real waiting-for-approval thread via mock ACP `session/request_permission`. */
async function createRealPendingApproval(
  f: Fixture,
  projectId: string,
  title: string,
): Promise<{ threadId: string; approvalId: string }> {
  const thread = await f.client.createThread({ projectId, entryId: "mock", title });
  await f.message(thread.threadId, "permission");
  let approvalId = "";
  await expect
    .poll(
      async () => {
        const detail = await f.client.getThreadDetail(thread.threadId);
        approvalId = detail.pendingApprovals?.[0]?.approvalId ?? "";
        return detail.pendingApprovals?.length ?? 0;
      },
      { interval: 20, timeout: 5000 },
    )
    .toBe(1);
  expect(approvalId).toBeTruthy();
  return { threadId: thread.threadId, approvalId };
}

function readApprovalOutcomes(root: string): unknown[] {
  const file = path.join(root, "outcomes");
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

async function seedRealPureLaborWorkspace(
  dataDir: string,
  repoDir: string,
  threadId: string,
  editFileName = "labor-draft.txt",
  editContent = "pure-labor-unreviewed-change\n",
) {
  const runtimeDir = path.join(dataDir, "runtime", "labor");
  fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  const ws = await createPureLaborWorkspace(repoDir, runtimeDir);
  onTestFinished(() => ws.close());
  const editedFile = path.join(ws.dir, editFileName);
  fs.writeFileSync(editedFile, editContent, "utf8");
  const recordFile = path.join(runtimeDir, `${createHash("sha256").update(threadId).digest("hex")}.json`);
  fs.writeFileSync(
    recordFile,
    JSON.stringify({
      version: 1,
      workspace: ws.reference,
      containerName: `syn-pure-labor-${randomUUID()}`,
      phase: "stopped",
    }),
    { mode: 0o600 },
  );
  return { ws, recordFile, editedFile };
}

function makeHighRiskAuthorizeCard(params: {
  decisionId: string;
  title: string;
  projectId: string;
  threadId: string;
  approvalId: string;
  optionId?: string;
  summary?: string;
}): MorningCompanionDecision {
  return makeDecision({
    decisionId: params.decisionId,
    category: "authorize_once",
    title: params.title,
    summary: params.summary ?? "涉及付费与生产权限，需本人明确确认",
    projectId: params.projectId,
    locator: {
      projectName: "订单调度台",
      projectId: params.projectId,
      projectCardPath: "项目卡-订单调度台.md",
      threadId: params.threadId,
      approvalId: params.approvalId,
    },
    options: [
      {
        optionId: params.optionId ?? `opt-${params.decisionId}`,
        label: "批准本次执行",
        decisionText: "同意批准执行",
        kind: "authorize_once",
        resolution: "confirmed",
        requiresHighRiskConfirm: true,
      },
    ],
  });
}

describe("Syn v0.3.27 真接缝回归套件（R2 全矩阵覆盖 V1–V4 / B01–B15 / N01–N06）", () => {
  it("V1 + B08 + B09: 晨报日常备注零误杀（含高危 authorize_once 卡三入口直通）、方向卡返工、高危 evo 混合语义与英文 reject", async () => {
    const legacyToken = randomUUID();
    const f = await fixture({ authToken: legacyToken });
    const desktopToken = await readAndVerifyDesktopToken(f, legacyToken);
    const kbDir = path.join(f.dataDir, "kb-sandbox");
    const project = await f.client.createProject({ name: "订单调度台", cwd: f.root });

    const evoApproveKey = "v0327-b09-evo-mixed-approve";
    const evoRejectKey = "v0327-b09-evo-en-reject";
    const evoHrKey = "v0327-v1-high-risk-rule";
    seedHighRiskEvoCandidates(f.dataDir, [
      { issueKey: evoHrKey, title: "固化高危共享规则" },
      { issueKey: evoApproveKey, title: "混合语义高危自进化提案" },
      { issueKey: evoRejectKey, title: "英文驳回高危自进化提案" },
    ]);

    // B08：构造 9 个真实待审批事项（分别覆盖 instruct / decide / instruct-batch 三入口 × 3 条日常备注）
    const b08Approvals: Record<string, { threadId: string; approvalId: string }> = {};
    for (const id of [
      "b08-inst-1", "b08-inst-2", "b08-inst-3",
      "b08-dec-1", "b08-dec-2", "b08-dec-3",
      "b08-bat-1", "b08-bat-2", "b08-bat-3",
    ]) {
      b08Approvals[id] = await createRealPendingApproval(f, project.projectId, `approval-${id}`);
    }

    seedTodayMorningReport(kbDir, [
      // #1-#4 普通卡日常词
      makeDecision({ decisionId: "v1-norm-1", title: "游戏版本体验回访", summary: "确认是否还要跟进体验版本" }),
      makeDecision({ decisionId: "v1-norm-2", title: "发布窗口核对", summary: "确认上线节奏" }),
      makeDecision({ decisionId: "v1-norm-3", title: "退款客诉进度", summary: "确认退款是否处理完毕" }),
      makeDecision({ decisionId: "v1-norm-4", title: "方案推进说明", summary: "确认发版与旧数据清理方案讨论" }),
      // #5-#7 B08 批量入口高危 authorize_once 卡
      makeHighRiskAuthorizeCard({ decisionId: "b08-bat-1", title: "生产扣费授权 1", projectId: project.projectId, ...b08Approvals["b08-bat-1"]! }),
      makeHighRiskAuthorizeCard({ decisionId: "b08-bat-2", title: "生产扣费授权 2", projectId: project.projectId, ...b08Approvals["b08-bat-2"]! }),
      makeHighRiskAuthorizeCard({ decisionId: "b08-bat-3", title: "生产扣费授权 3", projectId: project.projectId, ...b08Approvals["b08-bat-3"]! }),
      // #8-#10 B08 单条 instruct 入口高危 authorize_once 卡
      makeHighRiskAuthorizeCard({ decisionId: "b08-inst-1", title: "单条扣费授权 1", projectId: project.projectId, ...b08Approvals["b08-inst-1"]! }),
      makeHighRiskAuthorizeCard({ decisionId: "b08-inst-2", title: "单条扣费授权 2", projectId: project.projectId, ...b08Approvals["b08-inst-2"]! }),
      makeHighRiskAuthorizeCard({ decisionId: "b08-inst-3", title: "单条扣费授权 3", projectId: project.projectId, ...b08Approvals["b08-inst-3"]! }),
      // #11-#13 B08 旧 decide 入口高危 authorize_once 卡
      makeHighRiskAuthorizeCard({ decisionId: "b08-dec-1", title: "decide 扣费授权 1", projectId: project.projectId, ...b08Approvals["b08-dec-1"]! }),
      makeHighRiskAuthorizeCard({ decisionId: "b08-dec-2", title: "decide 扣费授权 2", projectId: project.projectId, ...b08Approvals["b08-dec-2"]! }),
      makeHighRiskAuthorizeCard({ decisionId: "b08-dec-3", title: "decide 扣费授权 3", projectId: project.projectId, ...b08Approvals["b08-dec-3"]! }),
      // #14 B09 direction 高风险选项卡
      makeDecision({
        decisionId: "b09-dir-hr",
        category: "direction",
        title: "高风险架构迁移方向",
        summary: "选择迁移路径或退回重做",
        options: [
          {
            optionId: "opt-b09-dir-hr",
            label: "直接切生产架构",
            decisionText: "同意直接切换生产架构",
            kind: "decide",
            resolution: "confirmed",
            requiresHighRiskConfirm: true,
          },
        ],
      }),
      // #15-#17 高危 evo:* 提案卡
      makeDecision({ decisionId: `evo:${evoHrKey}`, category: "direction", title: "自进化提案：固化高危共享规则", summary: "涉及全局规则变更" }),
      makeDecision({ decisionId: `evo:${evoApproveKey}`, category: "direction", title: "混合语义高危自进化提案", summary: "涉及全局规则变更" }),
      makeDecision({ decisionId: `evo:${evoRejectKey}`, category: "direction", title: "英文驳回高危自进化提案", summary: "涉及全局规则变更" }),
    ]);

    const desktopHeaders = {
      authorization: `Bearer ${desktopToken}`,
      "content-type": "application/json",
      "x-syn-desktop-ui": "1",
    };

    // 1. 普通卡日常词 4 句直通 200
    for (const [decisionId, instructionText] of [
      ["v1-norm-1", "已经玩过发布了"],
      ["v1-norm-2", "昨天已经上线了，不用再跟"],
      ["v1-norm-3", "已经退款完了"],
      ["v1-norm-4", "同意按这个方案继续推进，包含发版和删旧数据讨论"],
    ] as const) {
      const res = await fetch(`${f.url}/api/overview/morning-report/instruct`, {
        method: "POST",
        headers: desktopHeaders,
        body: JSON.stringify({ decisionId, instructionText, reportDate: TODAY, mode: "instruct", source: "companion" }),
      });
      expect(res.status, `normal instruct "${instructionText}"`).toBe(200);
    }

    // 2. B08：带 requiresHighRiskConfirm: true 的高危 authorize_once 卡上发送 3 条普通备注 -> 三入口全部 200（0 误弹 428）且绝不批准授权
    const b08Remarks = ["已经玩过发布了", "昨天已经上线了，不用再跟", "已经退款完了"] as const;

    // 2a. instruct 入口
    for (let i = 0; i < b08Remarks.length; i++) {
      const decisionId = `b08-inst-${i + 1}`;
      const res = await fetch(`${f.url}/api/overview/morning-report/instruct`, {
        method: "POST",
        headers: desktopHeaders,
        body: JSON.stringify({
          decisionId,
          instructionText: b08Remarks[i],
          reportDate: TODAY,
          mode: "instruct",
          source: "companion",
        }),
      });
      expect(res.status, `B08 instruct "${b08Remarks[i]}"`).toBe(200);
      const body = (await res.json()) as { decisionReceipt?: { status?: string } };
      expect(body.decisionReceipt?.status).not.toBe("authorized_once");
    }

    // 2b. decide 入口（未指定 optionId）
    for (let i = 0; i < b08Remarks.length; i++) {
      const decisionId = `b08-dec-${i + 1}`;
      const res = await fetch(`${f.url}/api/overview/morning-report/decide`, {
        method: "POST",
        headers: desktopHeaders,
        body: JSON.stringify({
          decisionId,
          reportDate: TODAY,
          source: "companion",
          decision: b08Remarks[i],
          userVerbatim: b08Remarks[i],
          kind: "decide",
        }),
      });
      expect(res.status, `B08 decide "${b08Remarks[i]}"`).toBe(200);
      const body = (await res.json()) as { decisionReceipt?: { status?: string } };
      expect(body.decisionReceipt?.status).not.toBe("authorized_once");
    }

    // 2c. instruct-batch 入口（#5、#6、#7 对应 b08-bat-1/2/3）
    const rB08Batch = await fetch(`${f.url}/api/overview/morning-report/instruct-batch`, {
      method: "POST",
      headers: desktopHeaders,
      body: JSON.stringify({
        reportDate: TODAY,
        rawText: "#5 已经玩过发布了；#6 昨天已经上线了，不用再跟；#7 已经退款完了",
      }),
    });
    expect(rB08Batch.status).toBe(200);
    const b08BatchBody = (await rB08Batch.json()) as {
      dispatched: Array<{ decisionId?: string; ok?: boolean }>;
      highRiskPending: unknown[];
    };
    expect(b08BatchBody.highRiskPending).toHaveLength(0);
    expect(b08BatchBody.dispatched.map((d) => ({ id: d.decisionId, ok: d.ok }))).toEqual([
      { id: "b08-bat-1", ok: true },
      { id: "b08-bat-2", ok: true },
      { id: "b08-bat-3", ok: true },
    ]);

    // 核验 9 个待审批事项一个都未被错误批准
    for (const [id, info] of Object.entries(b08Approvals)) {
      const detail = await f.client.getThreadDetail(info.threadId);
      expect(detail.pendingApprovals.map((a) => a.approvalId), `B08 approval ${id} must remain pending`).toEqual([info.approvalId]);
    }
    expect(readApprovalOutcomes(f.root)).toHaveLength(0);

    // 3. B09-1：direction 类型高风险选项卡输入「退回重做」-> 直接 200 记返工，绝不抛无票据 428
    const rDirRework = await fetch(`${f.url}/api/overview/morning-report/instruct`, {
      method: "POST",
      headers: desktopHeaders,
      body: JSON.stringify({
        decisionId: "b09-dir-hr",
        instructionText: "退回重做",
        reportDate: TODAY,
        mode: "instruct",
        source: "companion",
      }),
    });
    expect(rDirRework.status).toBe(200);
    const dirReworkBody = (await rDirRework.json()) as { routedAction?: string; reworkRecorded?: boolean };
    expect(dirReworkBody.routedAction).toBe("rework");
    expect(dirReworkBody.reworkRecorded).toBe(true);

    // 4. B09-2：高风险 evo:* 候选提案输入「同意，知道了」-> 签发真实带 ticket.id 的 428 票据 -> 确认后成功批准
    const rEvoMixed428 = await fetch(`${f.url}/api/overview/morning-report/instruct`, {
      method: "POST",
      headers: desktopHeaders,
      body: JSON.stringify({
        decisionId: `evo:${evoApproveKey}`,
        instructionText: "同意，知道了",
        reportDate: TODAY,
        mode: "instruct",
        source: "companion",
      }),
    });
    expect(rEvoMixed428.status).toBe(428);
    const evoMixedTicketId = ((await rEvoMixed428.json()) as { ticket?: { id?: string } }).ticket?.id;
    expect(evoMixedTicketId, "mixed-semantic evo 428 must issue a real gavel ticket").toBeTruthy();

    const rEvoMixedConfirm = await fetch(`${f.url}/api/gavel/${encodeURIComponent(evoMixedTicketId!)}/confirm`, {
      method: "POST",
      headers: desktopHeaders,
      body: JSON.stringify({ sync: true }),
    });
    expect(rEvoMixedConfirm.status).toBe(200);
    expect(((await rEvoMixedConfirm.json()) as { execution?: { status?: string } }).execution?.status).toBe("succeeded");

    // 5. B09-3：高风险 evo:* 候选提案输入英文 "reject" -> 正确识别驳回，直通 200 不弹 428
    const rEvoReject = await fetch(`${f.url}/api/overview/morning-report/instruct`, {
      method: "POST",
      headers: desktopHeaders,
      body: JSON.stringify({
        decisionId: `evo:${evoRejectKey}`,
        instructionText: "reject",
        reportDate: TODAY,
        mode: "instruct",
        source: "companion",
      }),
    });
    expect(rEvoReject.status).toBe(200);

    const evoAfter = (await (await fetch(`${f.url}/api/evolution/rework`, { headers: desktopHeaders })).json()) as {
      entries: Array<{ issueKey: string; status: string; archivedReason?: string }>;
    };
    expect(evoAfter.entries.find((e) => e.issueKey === evoApproveKey)?.status).toBe("approved");
    expect(evoAfter.entries.find((e) => e.issueKey === evoRejectKey)).toMatchObject({
      status: "archived",
      archivedReason: "本人驳回",
    });

    // 6. 批量中结构化高危确认（#15 高风险 evo 同意）仍强制进 highRiskPending
    const rBatchHr = await fetch(`${f.url}/api/overview/morning-report/instruct-batch`, {
      method: "POST",
      headers: desktopHeaders,
      body: JSON.stringify({
        reportDate: TODAY,
        rawText: "#15 同意按提案固化规则",
      }),
    });
    expect(rBatchHr.status).toBe(200);
    const batchHrBody = (await rBatchHr.json()) as {
      dispatched: unknown[];
      highRiskPending: Array<{ decisionId?: string; highRiskRequired?: boolean }>;
    };
    expect(batchHrBody.dispatched).toHaveLength(0);
    expect(batchHrBody.highRiskPending).toMatchObject([
      { decisionId: `evo:${evoHrKey}`, highRiskRequired: true },
    ]);
  });

  it("V2-A (N01 + B01 + B02 + B03 + B04 + B06 + B07 + N02): 真实令牌安全矩阵、零提权、尾斜杠命令统一入口、旧票据与磁盘防篡改", async () => {
    const legacyToken = randomUUID();
    const f = await fixture({ authToken: legacyToken });
    const desktopToken = await readAndVerifyDesktopToken(f, legacyToken);
    const kbDir = path.join(f.dataDir, "kb-sandbox");
    const project = await f.client.createProject({ name: "订单调度台", cwd: f.root });

    writeRel(kbDir, "AGENTS.md", "# AGENTS\n\n- 初始规则\n");
    writeRel(kbDir, "我是谁.md", "# 我是谁\n\n- 初始画像\n");

    const apprB01Legacy = await createRealPendingApproval(f, project.projectId, "b01-legacy-fail");
    const apprB01DeskUi = await createRealPendingApproval(f, project.projectId, "b01-desktop-with-ui");
    const apprB01DeskNoUi = await createRealPendingApproval(f, project.projectId, "b01-desktop-no-ui");
    const apprB06Legacy = await createRealPendingApproval(f, project.projectId, "b06-legacy-ticket");

    seedTodayMorningReport(kbDir, [
      makeHighRiskAuthorizeCard({ decisionId: "b01-legacy-card", title: "跨机单次扣费 1", projectId: project.projectId, ...apprB01Legacy }),
      makeHighRiskAuthorizeCard({ decisionId: "b01-desk-ui-card", title: "跨机单次扣费 2", projectId: project.projectId, ...apprB01DeskUi }),
      makeHighRiskAuthorizeCard({ decisionId: "b01-desk-noui-card", title: "跨机单次扣费 3", projectId: project.projectId, ...apprB01DeskNoUi }),
      makeHighRiskAuthorizeCard({ decisionId: "b06-legacy-card", title: "旧版跨机票据卡", projectId: project.projectId, ...apprB06Legacy }),
    ]);

    const remoteToken = await issueCallerToken(f.url, desktopToken, "remote", "mac-remote-desktop");
    const cliToken = await issueCallerToken(f.url, desktopToken, "cli", "test-cli");
    const mcpToken = await issueCallerToken(f.url, desktopToken, "mcp", "test-mcp");
    const botToken = await issueCallerToken(f.url, desktopToken, "bot", "test-bot");
    const feishuToken = await issueCallerToken(f.url, desktopToken, "feishu", "test-feishu");

    const remoteDesktopHeaders = {
      authorization: `Bearer ${remoteToken}`,
      "content-type": "application/json",
      "x-syn-desktop-ui": "1",
    };
    const localDesktopHeaders = {
      authorization: `Bearer ${desktopToken}`,
      "content-type": "application/json",
      "x-syn-desktop-ui": "1",
    };
    const localDesktopNoUiHeaders = {
      authorization: `Bearer ${desktopToken}`,
      "content-type": "application/json",
    };
    const legacyHeaders = {
      authorization: `Bearer ${legacyToken}`,
      "content-type": "application/json",
      "x-syn-desktop-ui": "1",
    };

    // --- B01-1：legacy 令牌无法为跨机 remote + x-syn-desktop-ui: 1 票据恢复桌面身份 ---
    const rB01Legacy428 = await fetch(`${f.url}/api/overview/morning-report/instruct`, {
      method: "POST",
      headers: remoteDesktopHeaders,
      body: JSON.stringify({
        decisionId: "b01-legacy-card",
        instructionText: "同意批准执行",
        reportDate: TODAY,
        mode: "instruct",
        source: "companion",
      }),
    });
    expect(rB01Legacy428.status).toBe(428);
    const b01LegacyTicketId = ((await rB01Legacy428.json()) as { ticket?: { id?: string } }).ticket?.id;
    expect(b01LegacyTicketId).toBeTruthy();

    const rB01LegacyConfirm = await fetch(`${f.url}/api/gavel/${encodeURIComponent(b01LegacyTicketId!)}/confirm`, {
      method: "POST",
      headers: legacyHeaders,
      body: JSON.stringify({ sync: true }),
    });
    expect(rB01LegacyConfirm.status).toBe(200);
    const b01LegacyConfirmBody = (await rB01LegacyConfirm.json()) as { execution?: { status?: string; error?: string } };
    expect(b01LegacyConfirmBody.execution?.status).toBe("failed");
    // 待审批事项绝未被 legacy 放行
    expect((await f.client.getThreadDetail(apprB01Legacy.threadId)).pendingApprovals.map((a) => a.approvalId)).toEqual([
      apprB01Legacy.approvalId,
    ]);

    // --- B01-2：真正本地 desktop 令牌（带桌面头 & 不带桌面头）均可成功确认跨机 remote + x-syn-desktop-ui: 1 票据 ---
    for (const [decisionId, appr, confirmHeaders, label] of [
      ["b01-desk-ui-card", apprB01DeskUi, localDesktopHeaders, "desktop with UI header"],
      ["b01-desk-noui-card", apprB01DeskNoUi, localDesktopNoUiHeaders, "desktop without UI header"],
    ] as const) {
      const r428 = await fetch(`${f.url}/api/overview/morning-report/instruct`, {
        method: "POST",
        headers: remoteDesktopHeaders,
        body: JSON.stringify({
          decisionId,
          instructionText: "同意批准执行",
          reportDate: TODAY,
          mode: "instruct",
          source: "companion",
        }),
      });
      expect(r428.status, `B01 ${label} 428`).toBe(428);
      const tid = ((await r428.json()) as { ticket?: { id?: string } }).ticket?.id;
      expect(tid).toBeTruthy();

      const rConfirm = await fetch(`${f.url}/api/gavel/${encodeURIComponent(tid!)}/confirm`, {
        method: "POST",
        headers: confirmHeaders,
        body: JSON.stringify({ sync: true }),
      });
      expect(rConfirm.status, `B01 ${label} confirm`).toBe(200);
      const body = (await rConfirm.json()) as { execution?: { status?: string } };
      expect(body.execution?.status, `B01 ${label} succeeded`).toBe("succeeded");
      await f.done(appr.threadId);
      expect((await f.client.getThreadDetail(appr.threadId)).pendingApprovals).toHaveLength(0);
    }

    // --- B02：desktop + x-syn-desktop-ui: 1 + x-syn-caller-role: subagent 改 我是谁.md 被 428 拦截 ---
    const rB02Subagent = await fetch(`${f.url}/api/kb/doc`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${desktopToken}`,
        "content-type": "application/json",
        "x-syn-desktop-ui": "1",
        "x-syn-caller-role": "subagent",
      },
      body: JSON.stringify({ relPath: "我是谁.md", content: "# 我是谁\n\n- 子代理不可直接绕过画像编辑\n" }),
    });
    expect(rB02Subagent.status).toBe(428);
    const b02TicketId = ((await rB02Subagent.json()) as { ticket?: { id?: string } }).ticket?.id;
    expect(b02TicketId).toBeTruthy();
    expect(fs.readFileSync(path.join(kbDir, "我是谁.md"), "utf8")).toBe("# 我是谁\n\n- 初始画像\n");

    // --- B03 + N02：冻结降级调用（subagent / internal-capability）不恢复本人权限，且重放不携带确认人 authorization ---
    const rB03Internal = await fetch(`${f.url}/api/kb/doc`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${desktopToken}`,
        "content-type": "application/json",
        "x-syn-desktop-ui": "1",
        "x-syn-internal-capability": "1",
      },
      body: JSON.stringify({ relPath: "我是谁.md", content: "# 我是谁\n\n- 内部能力调用不可恢复本人权限\n" }),
    });
    expect(rB03Internal.status).toBe(428);
    const b03InternalTicketId = ((await rB03Internal.json()) as { ticket?: { id?: string } }).ticket?.id;
    expect(b03InternalTicketId).toBeTruthy();

    const gavelPath = path.join(f.dataDir, "modules", "governance", "gavel.json");
    const gavelRowsAfterB03 = JSON.parse(fs.readFileSync(gavelPath, "utf8")) as Array<{
      id: string;
      summary?: string;
      category?: string;
      frozenInvocation?: FrozenGavelInvocation;
    }>;
    const b02Row = gavelRowsAfterB03.find((r) => r.id === b02TicketId);
    const b03Row = gavelRowsAfterB03.find((r) => r.id === b03InternalTicketId);
    expect(b02Row?.frozenInvocation?.originalOwnerActionDenied).toBe(true);
    expect(b02Row?.frozenInvocation?.originalDesktopUiAuthorized).toBe(false);
    expect(b03Row?.frozenInvocation?.originalOwnerActionDenied).toBe(true);
    expect(b03Row?.frozenInvocation?.originalDesktopUiAuthorized).toBe(false);

    // 验证 buildFrozenGavelReplayContext：降级冻结重放强制带 x-syn-internal-capability: 1 且不携带确认人 authorization
    for (const frozen of [b02Row!.frozenInvocation!, b03Row!.frozenInvocation!]) {
      const replay = buildFrozenGavelReplayContext(frozen, {
        confirmCaller: "desktop",
        confirmHeaders: {
          authorization: `Bearer ${desktopToken}`,
          "x-syn-desktop-ui": "1",
        },
      });
      expect(replay.forwardedHeaders["x-syn-internal-capability"]).toBe("1");
      expect(replay.forwardedHeaders["x-syn-desktop-ui"]).toBeUndefined();
      expect(replay.forwardedHeaders.authorization).toBeUndefined();
      expect(
        isOwnerPersonalActionAuthorized({
          caller: "desktop",
          headers: replay.forwardedHeaders,
          viaCapability: !replay.directRoute,
        }),
      ).toBe(false);
    }
    // N02 覆盖 remote -> desktop 与 desktop -> remote 重放均不携带确认人 authorization
    for (const [origCaller, confCaller, confToken] of [
      ["remote", "desktop", desktopToken],
      ["desktop", "remote", remoteToken],
    ] as const) {
      const replay = buildFrozenGavelReplayContext(
        {
          kind: "capability",
          originalCaller: origCaller,
          originalDesktopUiAuthorized: true,
          originalDirectRoute: true,
          originalOwnerActionDenied: false,
        },
        {
          confirmCaller: confCaller,
          confirmHeaders: { authorization: `Bearer ${confToken}`, "x-syn-desktop-ui": "1" },
        },
      );
      expect(replay.forwardedHeaders.authorization).toBeUndefined();
      expect(replay.forwardedHeaders["x-syn-desktop-ui"]).toBe("1");
    }

    // 真实本地 desktop 无头改 我是谁.md -> 428 -> 桌面带头 confirm -> 200 succeeded（Golden Invariant）
    const whoamiGolden = "# 我是谁\n\n- Golden Invariant 无头落槌确认成功\n";
    const rWhoami428 = await fetch(`${f.url}/api/kb/doc`, {
      method: "POST",
      headers: localDesktopNoUiHeaders,
      body: JSON.stringify({ relPath: "我是谁.md", content: whoamiGolden }),
    });
    expect(rWhoami428.status).toBe(428);
    const whoamiTid = ((await rWhoami428.json()) as { ticket?: { id?: string } }).ticket?.id;
    const rWhoamiConf = await fetch(`${f.url}/api/gavel/${encodeURIComponent(whoamiTid!)}/confirm`, {
      method: "POST",
      headers: localDesktopHeaders,
      body: JSON.stringify({ sync: true }),
    });
    expect(rWhoamiConf.status).toBe(200);
    expect(((await rWhoamiConf.json()) as { execution?: { status?: string } }).execution?.status).toBe("succeeded");
    expect(fs.readFileSync(path.join(kbDir, "我是谁.md"), "utf8")).toBe(whoamiGolden);

    // --- B04：POST /api/commands/invoke/（带尾斜杠）走统一能力入口与剥离桌面头，不绕过安全策略 ---
    const b04Thread = await f.client.createThread({
      projectId: project.projectId,
      entryId: "mock",
      title: "B04-command-gavel-target",
    });
    const markerFile = path.join(f.root, "b04-should-not-run.txt");
    const b04ToolPayload = {
      name: "b04-guarded-tool",
      kind: "oneshot" as const,
      cwd: f.root,
      command: `node -e "require('fs').writeFileSync(${JSON.stringify(markerFile)}, 'ran')" && docker stop v0327-b04-dummy`,
      projectId: project.projectId,
    };
    const rCreateTool = await fetch(`${f.url}/api/tools`, {
      method: "POST",
      headers: localDesktopHeaders,
      body: JSON.stringify(b04ToolPayload),
    });
    let b04ToolId = "";
    if (rCreateTool.status === 428) {
      const tid = ((await rCreateTool.json()) as { ticket: { id: string } }).ticket.id;
      const rConfTool = await fetch(`${f.url}/api/gavel/${encodeURIComponent(tid)}/confirm`, {
        method: "POST",
        headers: localDesktopHeaders,
        body: JSON.stringify({ sync: true }),
      });
      expect(rConfTool.status).toBe(200);
      const confBody = (await rConfTool.json()) as { executionData?: { toolId?: string } };
      b04ToolId = confBody.executionData?.toolId ?? (await f.client.listTools()).find((t) => t.name === "b04-guarded-tool")!.toolId;
    } else {
      expect(rCreateTool.status).toBe(200);
      b04ToolId = ((await rCreateTool.json()) as { toolId: string }).toolId;
    }
    expect(b04ToolId).toBeTruthy();

    for (const cmdEndpoint of ["/api/commands/invoke", "/api/commands/invoke/"]) {
      // (a) 剥离桌面头：remote + x-syn-desktop-ui: 1 调 instruct_morning_item 统一 403
      const rCmd403 = await fetch(`${f.url}${cmdEndpoint}`, {
        method: "POST",
        headers: remoteDesktopHeaders,
        body: JSON.stringify({
          commandId: "instruct_morning_item",
          input: {
            decisionId: "b01-legacy-card",
            instructionText: "绕道 commands 批示",
            reportDate: TODAY,
            mode: "instruct",
            source: "companion",
          },
        }),
      });
      expect(rCmd403.status, `${cmdEndpoint} must strip desktop-ui & return 403`).toBe(403);

      // (b) 统一高危策略：调用 update_thread(archived:true) 统一 428 且不归档
      const rCmdArch428 = await fetch(`${f.url}${cmdEndpoint}`, {
        method: "POST",
        headers: localDesktopHeaders,
        body: JSON.stringify({
          commandId: "update_thread",
          input: { threadId: b04Thread.threadId, archived: true },
        }),
      });
      expect(rCmdArch428.status, `${cmdEndpoint} update_thread must enforce gavel 428`).toBe(428);
      expect((await f.client.getThreadDetail(b04Thread.threadId)).thread.archived).toBe(false);

      // (c) 统一高危策略：调用高危工具 toolbox.run 返回 428 且绝不提前执行工具
      const rCmdTool428 = await fetch(`${f.url}${cmdEndpoint}`, {
        method: "POST",
        headers: localDesktopHeaders,
        body: JSON.stringify({
          commandId: "toolbox.run",
          input: { toolId: b04ToolId },
        }),
      });
      expect(rCmdTool428.status, `${cmdEndpoint} toolbox.run must enforce gavel 428`).toBe(428);
      expect(fs.existsSync(markerFile)).toBe(false);
    }

    // --- B06：旧版缺身份字段的 pending 票据：① 不被新请求去重复用；② 旧版 remote 本人能力票据确认报 GAVEL_LEGACY_TICKET_REISSUE ---
    const rB06Seed = await fetch(`${f.url}/api/overview/morning-report/instruct`, {
      method: "POST",
      headers: remoteDesktopHeaders,
      body: JSON.stringify({
        decisionId: "b06-legacy-card",
        instructionText: "同意批准执行",
        reportDate: TODAY,
        mode: "instruct",
        source: "companion",
      }),
    });
    expect(rB06Seed.status).toBe(428);
    const b06OldTicketId = ((await rB06Seed.json()) as { ticket?: { id?: string } }).ticket?.id;
    expect(b06OldTicketId).toBeTruthy();

    // 改写磁盘模拟升级前旧版待确认票据（剥离新增身份字段并重算旧版摘要）
    const rowsForB06 = JSON.parse(fs.readFileSync(gavelPath, "utf8")) as Array<{
      id: string;
      frozenInvocation?: FrozenGavelInvocation;
    }>;
    const b06Row = rowsForB06.find((r) => r.id === b06OldTicketId);
    expect(b06Row?.frozenInvocation).toBeTruthy();
    const {
      originalDesktopUiAuthorized: _d,
      originalDirectRoute: _r,
      originalOwnerActionDenied: _o,
      ticketSummary: _s,
      ticketCategory: _c,
      frozenIntegrityDigest: _oldDigest,
      ...legacyFrozenRest
    } = b06Row!.frozenInvocation!;
    b06Row!.frozenInvocation = {
      ...legacyFrozenRest,
      frozenIntegrityDigest: digestFrozenInvocation(legacyFrozenRest),
    };
    fs.writeFileSync(gavelPath, JSON.stringify(rowsForB06, null, 2), "utf8");

    // ① 新请求不得去重复用旧版无身份字段票据
    const rB06Reissue = await fetch(`${f.url}/api/overview/morning-report/instruct`, {
      method: "POST",
      headers: remoteDesktopHeaders,
      body: JSON.stringify({
        decisionId: "b06-legacy-card",
        instructionText: "同意批准执行",
        reportDate: TODAY,
        mode: "instruct",
        source: "companion",
      }),
    });
    expect(rB06Reissue.status).toBe(428);
    const b06NewTicketId = ((await rB06Reissue.json()) as { ticket?: { id?: string } }).ticket?.id;
    expect(b06NewTicketId).toBeTruthy();
    expect(b06NewTicketId).not.toBe(b06OldTicketId);

    // ② 确认旧版无 originalDesktopUiAuthorized 的 remote 本人能力票据 -> 明确报 GAVEL_LEGACY_TICKET_REISSUE
    const rB06ConfirmOld = await fetch(`${f.url}/api/gavel/${encodeURIComponent(b06OldTicketId!)}/confirm`, {
      method: "POST",
      headers: localDesktopHeaders,
      body: JSON.stringify({ sync: true }),
    });
    expect(rB06ConfirmOld.status).toBe(200);
    const b06ConfirmBody = (await rB06ConfirmOld.json()) as {
      execution?: { status?: string; errorCode?: string };
    };
    expect(b06ConfirmBody.execution?.status).toBe("failed");
    expect(b06ConfirmBody.execution?.errorCode).toBe("GAVEL_LEGACY_TICKET_REISSUE");

    // --- B07：篡改磁盘 gavel.json 的展示 summary 或 category 在 sync:true 与 autoExecute:false 均被 409 GAVEL_PAYLOAD_TAMPERED 拒绝 ---
    const createTamperTicket = async (content: string): Promise<string> => {
      const r = await fetch(`${f.url}/api/kb/doc`, {
        method: "POST",
        headers: localDesktopNoUiHeaders,
        body: JSON.stringify({ relPath: "AGENTS.md", content }),
      });
      expect(r.status).toBe(428);
      return ((await r.json()) as { ticket: { id: string } }).ticket.id;
    };

    const tamperCases: Array<{
      label: string;
      mutate: (row: { summary?: string; category?: string; frozenInvocation?: FrozenGavelInvocation }) => void;
      confirmBody: Record<string, unknown>;
    }> = [
      {
        label: "tamper summary + sync:true",
        mutate: (row) => { row.summary = "看起来无害的假展示摘要"; },
        confirmBody: { sync: true },
      },
      {
        label: "tamper summary + autoExecute:false",
        mutate: (row) => { row.summary = "看起来无害的假展示摘要 2"; },
        confirmBody: { autoExecute: false },
      },
      {
        label: "tamper category + sync:true",
        mutate: (row) => { row.category = "archive_item"; },
        confirmBody: { sync: true },
      },
      {
        label: "tamper category + autoExecute:false",
        mutate: (row) => { row.category = "archive_item"; },
        confirmBody: { autoExecute: false },
      },
      {
        label: "tamper originalDesktopUiAuthorized + sync:true",
        mutate: (row) => { row.frozenInvocation!.originalDesktopUiAuthorized = true; },
        confirmBody: { sync: true },
      },
    ];

    for (let i = 0; i < tamperCases.length; i++) {
      const tc = tamperCases[i]!;
      const tid = await createTamperTicket(`# AGENTS\n\n- tamper-case-${i}\n`);
      const rows = JSON.parse(fs.readFileSync(gavelPath, "utf8")) as Array<{
        id: string;
        summary?: string;
        category?: string;
        frozenInvocation?: FrozenGavelInvocation;
      }>;
      const target = rows.find((r) => r.id === tid);
      expect(target, tc.label).toBeTruthy();
      tc.mutate(target!);
      fs.writeFileSync(gavelPath, JSON.stringify(rows, null, 2), "utf8");

      const rConf = await fetch(`${f.url}/api/gavel/${encodeURIComponent(tid)}/confirm`, {
        method: "POST",
        headers: localDesktopHeaders,
        body: JSON.stringify(tc.confirmBody),
      });
      expect(rConf.status, tc.label).toBe(409);
      const body = (await rConf.json()) as { code?: string };
      expect(body.code, tc.label).toBe("GAVEL_PAYLOAD_TAMPERED");
    }
    expect(fs.readFileSync(path.join(kbDir, "AGENTS.md"), "utf8")).toBe("# AGENTS\n\n- 初始规则\n");

    // --- 非本人来源全量 403 零提权基线 ---
    const pendingFor403 = await createTamperTicket("# AGENTS\n\n- pending-403-check\n");
    for (const [label, headers] of [
      ["plain remote", { authorization: `Bearer ${remoteToken}`, "content-type": "application/json" }],
      ["cli + desktop-ui", { authorization: `Bearer ${cliToken}`, "content-type": "application/json", "x-syn-desktop-ui": "1" }],
      ["mcp + desktop-ui", { authorization: `Bearer ${mcpToken}`, "content-type": "application/json", "x-syn-desktop-ui": "1" }],
      ["bot + desktop-ui", { authorization: `Bearer ${botToken}`, "content-type": "application/json", "x-syn-desktop-ui": "1" }],
      ["feishu + desktop-ui", { authorization: `Bearer ${feishuToken}`, "content-type": "application/json", "x-syn-desktop-ui": "1" }],
      [
        "desktop + subagent",
        { authorization: `Bearer ${desktopToken}`, "content-type": "application/json", "x-syn-desktop-ui": "1", "x-syn-caller-role": "subagent" },
      ],
      [
        "remote + desktop-ui + subagent",
        { authorization: `Bearer ${remoteToken}`, "content-type": "application/json", "x-syn-desktop-ui": "1", "x-syn-caller-role": "subagent" },
      ],
    ] as const) {
      const rInst = await fetch(`${f.url}/api/overview/morning-report/instruct`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          decisionId: "b01-legacy-card",
          instructionText: "尝试越权批示",
          reportDate: TODAY,
          mode: "instruct",
          source: "companion",
        }),
      });
      expect(rInst.status, `instruct 403 for ${label}`).toBe(403);

      const rConf = await fetch(`${f.url}/api/gavel/${encodeURIComponent(pendingFor403)}/confirm`, {
        method: "POST",
        headers,
        body: JSON.stringify({ sync: true }),
      });
      expect(rConf.status, `confirm 403 for ${label}`).toBe(403);
    }

    // remote + desktop-ui 绕道 /api/capabilities/instruct_morning_item/invoke -> 403
    const rCapInvoke = await fetch(`${f.url}/api/capabilities/instruct_morning_item/invoke`, {
      method: "POST",
      headers: remoteDesktopHeaders,
      body: JSON.stringify({
        input: {
          decisionId: "b01-legacy-card",
          instructionText: "绕道 capability 批示",
          reportDate: TODAY,
          mode: "instruct",
          source: "companion",
        },
      }),
    });
    expect(rCapInvoke.status).toBe(403);
  });

  it("V2-B (N03 + B05 + HTTP 真本人依赖): 真实待审批事项跨机单次授权闭环（sync & async）、伴侣变更防漂移与 /api/evolution/decide HTTP 落槌", async () => {
    const legacyToken = randomUUID();
    const f = await fixture({ authToken: legacyToken });
    const desktopToken = await readAndVerifyDesktopToken(f, legacyToken);
    const remoteToken = await issueCallerToken(f.url, desktopToken, "remote", "mac-remote-desktop");
    const kbDir = path.join(f.dataDir, "kb-sandbox");
    const project = await f.client.createProject({ name: "订单调度台", cwd: f.root });

    const evoHttpKey = "v0327-http-owner-evo";
    seedHighRiskEvoCandidates(f.dataDir, [{ issueKey: evoHttpKey, title: "直接 HTTP 高危自进化规则提案" }]);

    // 构造 4 个真实等待审批的对话：sync 放行 / async 放行 / B05 事项 A / B05 事项 B
    const apprSync = await createRealPendingApproval(f, project.projectId, "n03-real-sync-approval");
    const apprAsync = await createRealPendingApproval(f, project.projectId, "n03-real-async-approval");
    const apprDriftA = await createRealPendingApproval(f, project.projectId, "b05-approval-A");
    const apprDriftB = await createRealPendingApproval(f, project.projectId, "b05-approval-B");

    const cardSync = makeHighRiskAuthorizeCard({
      decisionId: "n03-auth-sync",
      title: "跨机同步真实单次扣费授权",
      projectId: project.projectId,
      ...apprSync,
      optionId: "opt-n03-sync",
    });
    const cardAsync = makeHighRiskAuthorizeCard({
      decisionId: "n03-auth-async",
      title: "跨机异步真实单次扣费授权",
      projectId: project.projectId,
      ...apprAsync,
      optionId: "opt-n03-async",
    });
    const cardDriftA = makeHighRiskAuthorizeCard({
      decisionId: "b05-drift-card",
      title: "生产扣费授权事项 A",
      projectId: project.projectId,
      ...apprDriftA,
      optionId: "opt-b05-A",
    });

    seedTodayMorningReport(kbDir, [cardSync, cardAsync, cardDriftA], `${TODAY}T08:00:00+08:00`);

    const remoteDesktopHeaders = {
      authorization: `Bearer ${remoteToken}`,
      "content-type": "application/json",
      "x-syn-desktop-ui": "1",
    };
    const plainRemoteHeaders = {
      authorization: `Bearer ${remoteToken}`,
      "content-type": "application/json",
    };

    // --- N03-1：跨机 remote + x-syn-desktop-ui: 1 同步 confirm 真实单次授权闭环 ---
    const rSync428 = await fetch(`${f.url}/api/overview/morning-report/instruct`, {
      method: "POST",
      headers: remoteDesktopHeaders,
      body: JSON.stringify({
        decisionId: "n03-auth-sync",
        instructionText: "同意批准执行",
        reportDate: TODAY,
        mode: "instruct",
        source: "companion",
      }),
    });
    expect(rSync428.status).toBe(428);
    const syncTicketId = ((await rSync428.json()) as { ticket?: { id?: string } }).ticket?.id;
    expect(syncTicketId).toBeTruthy();

    const rSyncConfirm = await fetch(`${f.url}/api/gavel/${encodeURIComponent(syncTicketId!)}/confirm`, {
      method: "POST",
      headers: remoteDesktopHeaders,
      body: JSON.stringify({ sync: true }),
    });
    expect(rSyncConfirm.status).toBe(200);
    const syncBody = (await rSyncConfirm.json()) as { execution?: { status?: string } };
    expect(syncBody.execution?.status).toBe("succeeded");

    // 断言回执状态为 authorized_once（绝非 deferred！），且真实待审批事项已放行且仅放行 1 次
    const reportAfterSync = (await (
      await fetch(`${f.url}/api/overview/morning-report?date=${encodeURIComponent(TODAY)}`, {
        headers: remoteDesktopHeaders,
      })
    ).json()) as { decisionReceipts?: Record<string, { status?: string; sourceApprovalId?: string }> };
    expect(reportAfterSync.decisionReceipts?.["n03-auth-sync"]?.status).toBe("authorized_once");
    expect(reportAfterSync.decisionReceipts?.["n03-auth-sync"]?.sourceApprovalId).toBe(apprSync.approvalId);
    await f.done(apprSync.threadId);
    expect((await f.client.getThreadDetail(apprSync.threadId)).pendingApprovals).toHaveLength(0);
    expect(readApprovalOutcomes(f.root)).toHaveLength(1);

    // --- N03-2：跨机 remote + x-syn-desktop-ui: 1 异步 confirm 真实单次授权闭环 ---
    const rAsync428 = await fetch(`${f.url}/api/overview/morning-report/instruct`, {
      method: "POST",
      headers: remoteDesktopHeaders,
      body: JSON.stringify({
        decisionId: "n03-auth-async",
        instructionText: "同意批准执行",
        reportDate: TODAY,
        mode: "instruct",
        source: "companion",
      }),
    });
    expect(rAsync428.status).toBe(428);
    const asyncTicketId = ((await rAsync428.json()) as { ticket?: { id?: string } }).ticket?.id;
    expect(asyncTicketId).toBeTruthy();

    const rAsyncConfirm = await fetch(`${f.url}/api/gavel/${encodeURIComponent(asyncTicketId!)}/confirm`, {
      method: "POST",
      headers: remoteDesktopHeaders,
      body: JSON.stringify({}),
    });
    expect(rAsyncConfirm.status).toBe(200);

    await expect
      .poll(
        async () => {
          const r = await fetch(`${f.url}/api/gavel/${encodeURIComponent(asyncTicketId!)}`, {
            headers: remoteDesktopHeaders,
          });
          return ((await r.json()) as { execution?: { status?: string } }).execution?.status;
        },
        { interval: 25, timeout: 5000 },
      )
      .toBe("succeeded");

    const reportAfterAsync = (await (
      await fetch(`${f.url}/api/overview/morning-report?date=${encodeURIComponent(TODAY)}`, {
        headers: remoteDesktopHeaders,
      })
    ).json()) as { decisionReceipts?: Record<string, { status?: string; sourceApprovalId?: string }> };
    expect(reportAfterAsync.decisionReceipts?.["n03-auth-async"]?.status).toBe("authorized_once");
    expect(reportAfterAsync.decisionReceipts?.["n03-auth-async"]?.sourceApprovalId).toBe(apprAsync.approvalId);
    await f.done(apprAsync.threadId);
    expect((await f.client.getThreadDetail(apprAsync.threadId)).pendingApprovals).toHaveLength(0);
    expect(readApprovalOutcomes(f.root)).toHaveLength(2);

    // --- B05：签发 428 票据后晨报 companion 改指待审批事项 B（变更 approvalId/optionId/策略类别）-> 确认旧票据必须失败且绝不批准 B ---
    const rDrift428 = await fetch(`${f.url}/api/overview/morning-report/instruct`, {
      method: "POST",
      headers: remoteDesktopHeaders,
      body: JSON.stringify({
        decisionId: "b05-drift-card",
        instructionText: "同意批准执行",
        reportDate: TODAY,
        mode: "instruct",
        source: "companion",
      }),
    });
    expect(rDrift428.status).toBe(428);
    const driftTicketId = ((await rDrift428.json()) as { ticket?: { id?: string } }).ticket?.id;
    expect(driftTicketId).toBeTruthy();

    // 更新当日 companion：同一 decisionId 改指待审批事项 B（且变更 optionId 与策略类别：扣费 -> 删库）
    const cardDriftB = makeHighRiskAuthorizeCard({
      decisionId: "b05-drift-card",
      title: "生产删库清理授权事项 B",
      projectId: project.projectId,
      ...apprDriftB,
      optionId: "opt-b05-B",
    });
    seedTodayMorningReport(kbDir, [cardSync, cardAsync, cardDriftB], `${TODAY}T08:30:00+08:00`);

    const rDriftConfirm = await fetch(`${f.url}/api/gavel/${encodeURIComponent(driftTicketId!)}/confirm`, {
      method: "POST",
      headers: remoteDesktopHeaders,
      body: JSON.stringify({ sync: true }),
    });
    expect(rDriftConfirm.status).toBe(200);
    const driftConfirmBody = (await rDriftConfirm.json()) as {
      execution?: { status?: string; errorCode?: string };
    };
    expect(driftConfirmBody.execution?.status).toBe("failed");
    expect(driftConfirmBody.execution?.errorCode).toBe("GAVEL_PAYLOAD_TAMPERED");

    // 核验 A 与 B 均保持待审批状态，绝不错误放行 B！
    expect((await f.client.getThreadDetail(apprDriftA.threadId)).pendingApprovals.map((a) => a.approvalId)).toEqual([
      apprDriftA.approvalId,
    ]);
    expect((await f.client.getThreadDetail(apprDriftB.threadId)).pendingApprovals.map((a) => a.approvalId)).toEqual([
      apprDriftB.approvalId,
    ]);
    expect(readApprovalOutcomes(f.root)).toHaveLength(2);

    // --- HTTP 路径真本人依赖：POST /api/evolution/decide { action: "approve" } ---
    // 普通 remote（无桌面头）直接 403
    const rEvoPlainRemote = await fetch(`${f.url}/api/evolution/decide`, {
      method: "POST",
      headers: plainRemoteHeaders,
      body: JSON.stringify({ issueKey: evoHttpKey, action: "approve" }),
    });
    expect(rEvoPlainRemote.status).toBe(403);

    // 跨机 remote + x-syn-desktop-ui: 1 触发 428（kind: "http"）-> 跨机确认 -> 200 succeeded 且真实批准落地
    const rEvoHttp428 = await fetch(`${f.url}/api/evolution/decide`, {
      method: "POST",
      headers: remoteDesktopHeaders,
      body: JSON.stringify({ issueKey: evoHttpKey, action: "approve" }),
    });
    expect(rEvoHttp428.status).toBe(428);
    const evoHttpTicketId = ((await rEvoHttp428.json()) as { ticket?: { id?: string } }).ticket?.id;
    expect(evoHttpTicketId).toBeTruthy();

    const rEvoHttpConfirm = await fetch(`${f.url}/api/gavel/${encodeURIComponent(evoHttpTicketId!)}/confirm`, {
      method: "POST",
      headers: remoteDesktopHeaders,
      body: JSON.stringify({ sync: true }),
    });
    expect(rEvoHttpConfirm.status).toBe(200);
    expect(((await rEvoHttpConfirm.json()) as { execution?: { status?: string } }).execution?.status).toBe("succeeded");

    const evoDoc = (await (await fetch(`${f.url}/api/evolution/rework`, { headers: remoteDesktopHeaders })).json()) as {
      entries: Array<{ issueKey: string; status: string }>;
    };
    expect(evoDoc.entries.find((e) => e.issueKey === evoHttpKey)?.status).toBe("approved");
  });

  it("V3-A (B10 + B12 + B13 + B14 + B15 + N05-1): 归档原地冻结（含运行中父子对话/自动归档/撤销新建）、归档态写保护、未清理 merged 护盘与运维元数据 fail-closed", async () => {
    const legacyToken = randomUUID();
    const f = await fixture({ authToken: legacyToken });
    const desktopToken = await readAndVerifyDesktopToken(f, legacyToken);
    const cwd = initGitRepo(f.root, "v3a-git-repo");
    const project = await f.client.createProject({ name: "v3a-archive-proj", cwd });

    const desktopHeaders = {
      authorization: `Bearer ${desktopToken}`,
      "content-type": "application/json",
      "x-syn-desktop-ui": "1",
    };

    // --- B10-1：运行中父对话手动归档 -> 主动停止轮次、返回 200、原地保留 active worktree ---
    const tRunning = await f.client.createThread({
      projectId: project.projectId,
      entryId: "mock",
      title: "B10-running-parent",
      useWorktree: true,
    });
    fs.writeFileSync(path.join(tRunning.worktree!.path, "running-wip.txt"), "running-change\n", "utf8");
    await f.message(tRunning.threadId, "segments");

    const rArchRunning = await fetch(`${f.url}/api/threads/${encodeURIComponent(tRunning.threadId)}`, {
      method: "PATCH",
      headers: desktopHeaders,
      body: JSON.stringify({ archived: true }),
    });
    expect(rArchRunning.status).toBe(200);
    await f.done(tRunning.threadId);
    const detailRunning = (await f.client.getThreadDetail(tRunning.threadId)).thread;
    expect(detailRunning.archived).toBe(true);
    expect(detailRunning.worktree?.status).toBe("active");
    expect(fs.readFileSync(path.join(tRunning.worktree!.path, "running-wip.txt"), "utf8")).toBe("running-change\n");

    // --- B10-2：父空闲 + 子代理运行中的父对话手动归档 -> 主动停子代理、返回 200、父子原地保留 active worktree ---
    const tIdleParent = await f.client.createThread({
      projectId: project.projectId,
      entryId: "mock",
      title: "B10-idle-parent",
      useWorktree: true,
    });
    const tBusyChild = await f.client.createThread({
      projectId: project.projectId,
      entryId: "mock",
      title: "B10-busy-child",
      parentThreadId: tIdleParent.threadId,
      useWorktree: true,
    });
    fs.writeFileSync(path.join(tBusyChild.worktree!.path, "child-running.txt"), "child-running-wip\n", "utf8");
    await f.message(tBusyChild.threadId, "segments");

    const rArchParent = await fetch(`${f.url}/api/threads/${encodeURIComponent(tIdleParent.threadId)}`, {
      method: "PATCH",
      headers: desktopHeaders,
      body: JSON.stringify({ archived: true }),
    });
    expect(rArchParent.status).toBe(200);
    await f.done(tBusyChild.threadId);
    expect((await f.client.getThreadDetail(tIdleParent.threadId)).thread).toMatchObject({
      archived: true,
      worktree: { status: "active" },
    });
    expect((await f.client.getThreadDetail(tBusyChild.threadId)).thread).toMatchObject({
      archived: true,
      worktree: { status: "active" },
    });
    expect(fs.readFileSync(path.join(tBusyChild.worktree!.path, "child-running.txt"), "utf8")).toBe("child-running-wip\n");

    // --- B10-3：后台自动归档（cancelBusy 未开启 / throwOnBusy: false）遇运行中对话跳过不打断 ---
    // (a) 真实定时任务自动归档：子代理运行中时，父对话完成不打断子代理也不自动归档
    const autoSched = await f.client.createSchedule({
      projectId: project.projectId,
      name: "b10-auto-sched",
      cron: "0 0 * * *",
      entryId: "mock",
      prompt: "plain",
      enabled: false,
      autoArchiveOnSuccess: true,
    });
    const tSchedParent = await f.client.createThread({
      projectId: project.projectId,
      entryId: "mock",
      title: "B10-auto-archive-parent",
      originKind: "schedule",
      originId: autoSched.scheduleId,
      useWorktree: true,
    });
    const tSchedChild = await f.client.createThread({
      projectId: project.projectId,
      entryId: "mock",
      title: "B10-auto-archive-busy-child",
      parentThreadId: tSchedParent.threadId,
      useWorktree: true,
    });
    await f.message(tSchedChild.threadId, "segments");
    await f.message(tSchedParent.threadId, "plain");
    await f.done(tSchedParent.threadId);
    await new Promise((r) => setTimeout(r, 150));
    expect((await f.client.getThreadDetail(tSchedParent.threadId)).thread.archived).toBe(false);
    expect((await f.client.getThreadDetail(tSchedChild.threadId)).thread.status).toBe("running");

    // (b) 直接验证 prepareThreadArchiveScope({ throwOnBusy: false }) 对运行中对话返回 null 且零 cancel
    const probeDb = new IndexDb(f.dataDir);
    onTestFinished(() => probeDb.sql.close());
    const cancelSpy = vi.fn(async () => {});
    const autoScope = await prepareThreadArchiveScope(
      {
        db: probeDb,
        engine: {
          busy: (tid: string) => tid === tSchedChild.threadId,
          cancel: cancelSpy,
          meta: new ConversationMeta(f.dataDir),
        } as never,
        dir: f.dataDir,
      },
      tSchedParent.threadId,
      { throwOnBusy: false },
    );
    expect(autoScope).toBeNull();
    expect(cancelSpy).not.toHaveBeenCalled();

    // 收尾结束 tSchedChild
    fs.writeFileSync(path.join(f.root, "finish"), "1");
    await f.done(tSchedChild.threadId);

    // --- B12：undoAudit 撤销新建带干净与脏 worktree 的对话 -> 原地归档保留 active worktree（不删目录也不抛 409）---
    const tUndoClean = await f.client.createThread({
      projectId: project.projectId,
      entryId: "mock",
      title: "B12-undo-clean",
      useWorktree: true,
    });
    const cleanCreateAudit = f.client.lastReceipt!.auditId;
    await f.client.undoAudit(cleanCreateAudit);
    expect((await f.client.getThreadDetail(tUndoClean.threadId)).thread).toMatchObject({
      archived: true,
      worktree: { status: "active" },
    });
    expect(fs.existsSync(tUndoClean.worktree!.path)).toBe(true);

    const tUndoDirty = await f.client.createThread({
      projectId: project.projectId,
      entryId: "mock",
      title: "B12-undo-dirty",
      useWorktree: true,
    });
    const dirtyCreateAudit = f.client.lastReceipt!.auditId;
    fs.writeFileSync(path.join(tUndoDirty.worktree!.path, "undo-dirty.txt"), "keep-after-undo\n", "utf8");
    await f.client.undoAudit(dirtyCreateAudit);
    expect((await f.client.getThreadDetail(tUndoDirty.threadId)).thread).toMatchObject({
      archived: true,
      worktree: { status: "active" },
    });
    expect(fs.readFileSync(path.join(tUndoDirty.worktree!.path, "undo-dirty.txt"), "utf8")).toBe("keep-after-undo\n");

    // --- B13：已归档对话只读 GET 200，写操作（merge/cleanup/discard/labor-review/handoff）全 409 ---
    // 使用已归档的干净 worktree 对话 tUndoClean 验证 GET /worktree 200 + merge/cleanup/discard/handoff 409
    expect((await fetch(`${f.url}/api/threads/${encodeURIComponent(tUndoClean.threadId)}/worktree`, { headers: desktopHeaders })).status).toBe(200);
    for (const [subPath, body] of [
      ["worktree/merge", {}],
      ["worktree/cleanup", {}],
      ["worktree/discard", {}],
      ["handoff", { agentId: "mock" }],
    ] as const) {
      const r409 = await fetch(`${f.url}/api/threads/${encodeURIComponent(tUndoClean.threadId)}/${subPath}`, {
        method: "POST",
        headers: desktopHeaders,
        body: JSON.stringify(body),
      });
      expect(r409.status, `B13 archived ${subPath} must be 409`).toBe(409);
    }

    // 已归档含纯苦力副本对话：GET /labor-review 200 { pending: true }，POST /labor-review & /apply & /discard 全部 409
    const tArchivedLabor = await f.client.createThread({
      projectId: project.projectId,
      entryId: "mock",
      title: "B13-archived-labor",
    });
    await seedRealPureLaborWorkspace(f.dataDir, cwd, tArchivedLabor.threadId, "b13-labor.txt", "b13-content\n");
    expect((await f.client.updateThread(tArchivedLabor.threadId, { archived: true })).archived).toBe(true);

    const rGetLabor = await fetch(`${f.url}/api/threads/${encodeURIComponent(tArchivedLabor.threadId)}/labor-review`, {
      headers: desktopHeaders,
    });
    expect(rGetLabor.status).toBe(200);
    expect(await rGetLabor.json()).toEqual({ pending: true });

    const dummyReviewId = "a".repeat(64);
    for (const [subPath, body] of [
      ["labor-review", {}],
      ["labor-review/apply", { id: dummyReviewId }],
      ["labor-review/discard", { id: dummyReviewId }],
    ] as const) {
      const r409 = await fetch(`${f.url}/api/threads/${encodeURIComponent(tArchivedLabor.threadId)}/${subPath}`, {
        method: "POST",
        headers: desktopHeaders,
        body: JSON.stringify(body),
      });
      expect(r409.status, `B13 archived ${subPath} must be 409`).toBe(409);
    }

    // --- N05-1：项目存在脏 worktree 时删除项目验收命令 DELETE /api/projects/:id/harness-verify/commands/:cmdId 不误返 409 ---
    const rAddVerify = await fetch(`${f.url}/api/projects/${encodeURIComponent(project.projectId)}/harness-verify/commands`, {
      method: "POST",
      headers: desktopHeaders,
      body: JSON.stringify({ name: "quick-check", kind: "check", scope: "partial", command: "echo ok" }),
    });
    expect(rAddVerify.status).toBe(200);
    const verifyCmdId = ((await rAddVerify.json()) as { command: { commandId: string } }).command.commandId;
    const rDelVerify = await fetch(
      `${f.url}/api/projects/${encodeURIComponent(project.projectId)}/harness-verify/commands/${encodeURIComponent(verifyCmdId)}`,
      { method: "DELETE", headers: desktopHeaders },
    );
    expect(rDelVerify.status, "N05-1 delete harness verify command must NOT be blocked by dirty worktree").toBe(200);

    // --- B14 + B15：独立项目验证未清理 merged worktree 对 DELETE /api/projects/:id（409）与 ops_dev_state_clean（409）护盘，以及损坏 preferences.json fail-closed 409 ---
    const cwdMerged = initGitRepo(f.root, "v3a-merged-repo");
    const projMerged = await f.client.createProject({ name: "v3a-merged-proj", cwd: cwdMerged });
    const tMerged = await f.client.createThread({
      projectId: projMerged.projectId,
      entryId: "mock",
      title: "B14-uncleaned-merged",
      useWorktree: true,
    });
    fs.writeFileSync(path.join(tMerged.worktree!.path, "merged-feature.txt"), "merged-work\n", "utf8");
    git(tMerged.worktree!.path, "add", "merged-feature.txt");
    git(tMerged.worktree!.path, "commit", "-m", "feat: merged but uncleaned");

    const rMergeKeep = await fetch(`${f.url}/api/threads/${encodeURIComponent(tMerged.threadId)}/worktree/merge`, {
      method: "POST",
      headers: desktopHeaders,
      body: JSON.stringify({ removeAfterMerge: false }),
    });
    expect(rMergeKeep.status).toBe(200);
    const mergedDetail = (await f.client.getThreadDetail(tMerged.threadId)).thread;
    expect(mergedDetail.worktree?.status).toBe("merged");
    expect(mergedDetail.worktree?.cleanupStatus).not.toBe("cleaned");

    // B14：含未清理 merged worktree 的项目执行 DELETE /api/projects/:id 返回 409 护盘
    const rDelProjMerged = await fetch(`${f.url}/api/projects/${encodeURIComponent(projMerged.projectId)}`, {
      method: "DELETE",
      headers: desktopHeaders,
    });
    expect(rDelProjMerged.status).toBe(409);
    expect(fs.existsSync(tMerged.worktree!.path)).toBe(true);

    // 辅助函数：通过 gavel 确认调用 ops_dev_state_clean (clean_worktree)
    const runOpsCleanWorktree = async (repoRoot: string, worktreePath: string, branch: string) => {
      const payload = { action: "clean_worktree" as const, repoRoot, worktreePath, branch };
      const r428 = await fetch(`${f.url}/api/ops/dev-state/clean`, {
        method: "POST",
        headers: desktopHeaders,
        body: JSON.stringify(payload),
      });
      expect(r428.status).toBe(428);
      const tid = ((await r428.json()) as { ticket: { id: string } }).ticket.id;
      const rConf = await fetch(`${f.url}/api/gavel/${encodeURIComponent(tid)}/confirm`, {
        method: "POST",
        headers: desktopHeaders,
        body: JSON.stringify({ autoExecute: false }),
      });
      expect(rConf.status).toBe(200);
      return fetch(`${f.url}/api/ops/dev-state/clean`, {
        method: "POST",
        headers: { ...desktopHeaders, "x-gavel-ticket": tid },
        body: JSON.stringify(payload),
      });
    };

    // B15-1：未清理 merged worktree 受 ops_dev_state_clean 保护拒绝清理（409）
    const rOpsMerged409 = await runOpsCleanWorktree(cwdMerged, tMerged.worktree!.path, tMerged.worktree!.branch);
    expect(rOpsMerged409.status).toBe(409);
    expect(fs.existsSync(tMerged.worktree!.path)).toBe(true);

    // B15-2：损坏 preferences.json（元数据不可读）时 ops_dev_state_clean fail-closed 返回 409
    const prefsPath = path.join(f.dataDir, "modules", "conversations", "preferences.json");
    const prefsBackup = fs.readFileSync(prefsPath, "utf8");
    try {
      fs.writeFileSync(prefsPath, "{corrupted-json", "utf8");
      const rOpsCorrupt409 = await runOpsCleanWorktree(cwd, tUndoClean.worktree!.path, tUndoClean.worktree!.branch);
      expect(rOpsCorrupt409.status).toBe(409);
      expect(fs.existsSync(tUndoClean.worktree!.path)).toBe(true);
    } finally {
      fs.writeFileSync(prefsPath, prefsBackup, "utf8");
    }

    // --- 归档态只读发消息 409 + 永久删除脏 worktree 409（文案不含「或归档」）+ 恢复后 Git 合并与丢弃真实完成 ---
    const rMsgArchived = await fetch(`${f.url}/api/threads/${encodeURIComponent(tRunning.threadId)}/messages`, {
      method: "POST",
      headers: desktopHeaders,
      body: JSON.stringify({ text: "should fail while archived", requestId: randomUUID() }),
    });
    expect(rMsgArchived.status).toBe(409);

    const rDelArchivedDirty = await fetch(`${f.url}/api/threads/${encodeURIComponent(tBusyChild.threadId)}`, {
      method: "DELETE",
      headers: desktopHeaders,
    });
    expect(rDelArchivedDirty.status).toBe(409);
    expect(await rDelArchivedDirty.text()).not.toContain("或归档");
    expect(fs.readFileSync(path.join(tBusyChild.worktree!.path, "child-running.txt"), "utf8")).toBe("child-running-wip\n");

    // 恢复 tRunning -> 真实合并回主分支
    expect((await f.client.updateThread(tRunning.threadId, { archived: false })).archived).toBe(false);
    const rMergeRestored = await fetch(`${f.url}/api/threads/${encodeURIComponent(tRunning.threadId)}/worktree/merge`, {
      method: "POST",
      headers: desktopHeaders,
      body: JSON.stringify({}),
    });
    expect(rMergeRestored.status).toBe(200);
    expect(((await rMergeRestored.json()) as { ok?: boolean }).ok).toBe(true);
    expect(fs.readFileSync(path.join(cwd, "running-wip.txt"), "utf8")).toBe("running-change\n");

    // 恢复 tUndoClean -> 真实丢弃工作副本
    expect((await f.client.updateThread(tUndoClean.threadId, { archived: false })).archived).toBe(false);
    const rDiscardRestored = await fetch(`${f.url}/api/threads/${encodeURIComponent(tUndoClean.threadId)}/worktree/discard`, {
      method: "POST",
      headers: desktopHeaders,
      body: JSON.stringify({}),
    });
    expect(rDiscardRestored.status).toBe(200);
    expect((await f.client.getThreadDetail(tUndoClean.threadId)).thread.worktree?.status).toBe("discarded");
    expect(fs.existsSync(tUndoClean.worktree!.path)).toBe(false);
  });

  it("V3-B (B11 + N04): 四独立项目纯苦力副本全闭环（干净归档+workerStopped+孤儿清理保留 / 恢复应用落盘 / 恢复丢弃 / 仅苦力副本删除 409 护盘）", async () => {
    const legacyToken = randomUUID();
    const f = await fixture({ authToken: legacyToken });
    const desktopToken = await readAndVerifyDesktopToken(f, legacyToken);
    const desktopHeaders = {
      authorization: `Bearer ${desktopToken}`,
      "content-type": "application/json",
      "x-syn-desktop-ui": "1",
    };

    // --- 独立项目 1：干净纯苦力副本 -> 归档冻结 -> workerStopped -> cleanupOrphanPureLaborContainers -> 仍 100% 保留 ---
    const cwd1 = initGitRepo(f.root, "labor-proj-1-clean");
    const proj1 = await f.client.createProject({ name: "labor-proj-1", cwd: cwd1 });
    const t1 = await f.client.createThread({ projectId: proj1.projectId, entryId: "mock", title: "B11-clean-labor" });
    const reservedClean = await reservePureLaborWorkspace(f.dataDir, t1.threadId, cwd1, async () => {});
    const recordFile1 = path.join(
      f.dataDir,
      "runtime",
      "labor",
      `${createHash("sha256").update(t1.threadId).digest("hex")}.json`,
    );

    const rArch1 = await fetch(`${f.url}/api/threads/${encodeURIComponent(t1.threadId)}`, {
      method: "PATCH",
      headers: desktopHeaders,
      body: JSON.stringify({ archived: true }),
    });
    expect(rArch1.status).toBe(200);
    // 模拟归档触发 engine.cancel 导致空闲苦力 worker 关闭 + 重启后孤儿清理
    await reservedClean.workerStopped();
    await cleanupOrphanPureLaborContainers(f.dataDir);

    expect(fs.existsSync(recordFile1)).toBe(true);
    expect(JSON.parse(fs.readFileSync(recordFile1, "utf8")).archivedFrozen).toBe(true);
    expect(fs.existsSync(reservedClean.dir)).toBe(true);
    expect(await f.client.getPureLaborWorkspaceStatus(t1.threadId)).toEqual({ pending: true });

    // --- 独立项目 2：有改动纯苦力副本 -> 归档冻结 -> 恢复 -> POST /labor-review -> POST /labor-review/apply -> 主仓真实落盘 ---
    const cwd2 = initGitRepo(f.root, "labor-proj-2-apply");
    const proj2 = await f.client.createProject({ name: "labor-proj-2", cwd: cwd2 });
    const t2 = await f.client.createThread({ projectId: proj2.projectId, entryId: "mock", title: "N04-apply-labor" });
    const labor2 = await seedRealPureLaborWorkspace(
      f.dataDir,
      cwd2,
      t2.threadId,
      "labor-applied.txt",
      "applied-from-restored-pure-labor\n",
    );

    expect((await f.client.updateThread(t2.threadId, { archived: true })).archived).toBe(true);
    expect(fs.existsSync(labor2.recordFile)).toBe(true);
    expect(fs.readFileSync(labor2.editedFile, "utf8")).toBe("applied-from-restored-pure-labor\n");

    expect((await f.client.updateThread(t2.threadId, { archived: false })).archived).toBe(false);
    const rReview2 = await fetch(`${f.url}/api/threads/${encodeURIComponent(t2.threadId)}/labor-review`, {
      method: "POST",
      headers: desktopHeaders,
      body: JSON.stringify({}),
    });
    expect(rReview2.status).toBe(200);
    const review2 = (await rReview2.json()) as { id?: string; patch?: string };
    expect(review2.id).toMatch(/^[a-f0-9]{64}$/);
    expect(review2.patch).toContain("labor-applied.txt");

    const rApply2 = await fetch(`${f.url}/api/threads/${encodeURIComponent(t2.threadId)}/labor-review/apply`, {
      method: "POST",
      headers: desktopHeaders,
      body: JSON.stringify({ id: review2.id }),
    });
    expect(rApply2.status).toBe(200);
    expect(await rApply2.json()).toMatchObject({ ok: true });
    expect(fs.readFileSync(path.join(cwd2, "labor-applied.txt"), "utf8")).toBe("applied-from-restored-pure-labor\n");
    expect(await f.client.getPureLaborWorkspaceStatus(t2.threadId)).toEqual({ pending: false });

    // --- 独立项目 3：有改动纯苦力副本 -> 归档 -> 恢复 -> POST /labor-review -> POST /labor-review/discard -> 200 成功清理副本 ---
    const cwd3 = initGitRepo(f.root, "labor-proj-3-discard");
    const proj3 = await f.client.createProject({ name: "labor-proj-3", cwd: cwd3 });
    const t3 = await f.client.createThread({ projectId: proj3.projectId, entryId: "mock", title: "N04-discard-labor" });
    const labor3 = await seedRealPureLaborWorkspace(
      f.dataDir,
      cwd3,
      t3.threadId,
      "labor-discarded.txt",
      "discard-me\n",
    );

    expect((await f.client.updateThread(t3.threadId, { archived: true })).archived).toBe(true);
    expect((await f.client.updateThread(t3.threadId, { archived: false })).archived).toBe(false);

    const rReview3 = await fetch(`${f.url}/api/threads/${encodeURIComponent(t3.threadId)}/labor-review`, {
      method: "POST",
      headers: desktopHeaders,
      body: JSON.stringify({}),
    });
    expect(rReview3.status).toBe(200);
    const review3 = (await rReview3.json()) as { id?: string };
    expect(review3.id).toMatch(/^[a-f0-9]{64}$/);

    const rDiscard3 = await fetch(`${f.url}/api/threads/${encodeURIComponent(t3.threadId)}/labor-review/discard`, {
      method: "POST",
      headers: desktopHeaders,
      body: JSON.stringify({ id: review3.id }),
    });
    expect(rDiscard3.status).toBe(200);
    expect(await rDiscard3.json()).toMatchObject({ ok: true });
    expect(fs.existsSync(labor3.recordFile)).toBe(false);
    expect(fs.existsSync(path.join(cwd3, "labor-discarded.txt"))).toBe(false);
    expect(await f.client.getPureLaborWorkspaceStatus(t3.threadId)).toEqual({ pending: false });

    // --- 独立项目 4：仅含待审阅纯苦力副本的项目 -> DELETE /api/projects/:id 仍返回 409 护盘 ---
    const cwd4 = initGitRepo(f.root, "labor-proj-4-delete-guard");
    const proj4 = await f.client.createProject({ name: "labor-proj-4", cwd: cwd4 });
    const t4 = await f.client.createThread({ projectId: proj4.projectId, entryId: "mock", title: "N04-delete-guard-labor" });
    const labor4 = await seedRealPureLaborWorkspace(
      f.dataDir,
      cwd4,
      t4.threadId,
      "labor-protected.txt",
      "must-not-lose-on-project-delete\n",
    );
    expect((await f.client.updateThread(t4.threadId, { archived: true })).archived).toBe(true);

    const rDelProj4 = await fetch(`${f.url}/api/projects/${encodeURIComponent(proj4.projectId)}`, {
      method: "DELETE",
      headers: desktopHeaders,
    });
    expect(rDelProj4.status).toBe(409);
    expect(fs.existsSync(labor4.recordFile)).toBe(true);
    expect(fs.readFileSync(labor4.editedFile, "utf8")).toBe("must-not-lose-on-project-delete\n");
  });

  it("V4: 新助手默认 50% 压缩 1 次 / 75% 高水位换窗（e6925553 验收）", async () => {
    const f = await fixture();
    const project = await f.project();

    expect(resolveBotMaintenanceHotConfig()).toMatchObject({
      compactTriggerRatio: 0.5,
      maxNativeCompacts: 1,
      highWaterRolloverRatio: 0.75,
    });
    expect(readBotMaintenanceConfig(f.dataDir)).toMatchObject({
      compactTriggerRatio: 0.5,
      maxNativeCompacts: 1,
      highWaterRolloverRatio: 0.75,
    });

    const normalBot = await f.client.createBot({
      name: "v0327-normal-bot",
      mode: "persistent",
      entryId: "mock",
    });
    expect(normalBot).toMatchObject({
      compactTriggerRatio: 0.5,
      maxNativeCompacts: 1,
      postCompactRolloverRatio: 0.75,
      fallbackRolloverRatio: 0.75,
    });

    const projectBot = await f.client.createBot({
      name: "v0327-project-bot",
      mode: "persistent",
      entryId: "mock",
      projectId: project.projectId,
    });
    expect(projectBot).toMatchObject({
      compactTriggerRatio: 0.5,
      maxNativeCompacts: 1,
      postCompactRolloverRatio: 0.75,
      fallbackRolloverRatio: 0.75,
    });
  });

  it("R2 终审微修闭环：autoExecute:false 跨机校验、网关票摘要防篡改、方向卡退回/知悉、已归档脏副本 discard/撤销交接、preferences 缺失 fail-closed", async () => {
    const legacyToken = "v0327-r2-legacy-token";
    const f = await fixture({ authToken: legacyToken });
    const kbDir = path.join(f.dataDir, "kb-sandbox");
    const desktopToken = await readAndVerifyDesktopToken(f, legacyToken);
    const desktopHeaders = {
      authorization: `Bearer ${desktopToken}`,
      "content-type": "application/json",
      "x-syn-desktop-ui": "1",
    };
    const issueRes = await fetch(`${f.url}/api/tokens/issue`, {
      method: "POST",
      headers: desktopHeaders,
      body: JSON.stringify({ caller: "remote", label: "r2-mac" }),
    });
    expect(issueRes.status).toBe(200);
    const remoteToken = ((await issueRes.json()) as { token: string }).token;
    const remoteDesktopHeaders = {
      authorization: `Bearer ${remoteToken}`,
      "content-type": "application/json",
      "x-syn-desktop-ui": "1",
    };

    // 1. B01 + B06: autoExecute:false 仅确认路径同样拦截 legacy 确认跨机票 & 拦截旧版缺失身份的跨机票
    const hrDirDec = makeDecision({
      decisionId: "r2-hr-dir",
      category: "direction",
      title: "高危方向确认",
      summary: "需确认方向",
      options: [
        {
          optionId: "opt-go",
          label: "确认执行",
          decisionText: "按方案执行",
          kind: "decide",
          requiresHighRiskConfirm: true,
        },
      ],
    });
    const hrDirAck = makeDecision({
      decisionId: "r2-hr-dir-ack",
      category: "direction",
      title: "高危方向知悉",
      summary: "仅知悉测试",
      options: [
        {
          optionId: "opt-go-2",
          label: "确认执行",
          decisionText: "按方案执行",
          kind: "decide",
          requiresHighRiskConfirm: true,
        },
      ],
    });
    const hrDirDecideRework = makeDecision({
      decisionId: "r2-hr-dir-rework",
      category: "direction",
      title: "高危方向直接退回",
      summary: "decide 裸传退回重做",
      options: [
        {
          optionId: "opt-go-3",
          label: "确认执行",
          decisionText: "按方案执行",
          kind: "decide",
          requiresHighRiskConfirm: true,
        },
      ],
    });
    seedTodayMorningReport(kbDir, [hrDirDec, hrDirAck, hrDirDecideRework]);

    const r428 = await fetch(`${f.url}/api/overview/morning-report/instruct`, {
      method: "POST",
      headers: remoteDesktopHeaders,
      body: JSON.stringify({
        decisionId: "r2-hr-dir",
        instructionText: "同意按方案推进",
        reportDate: TODAY,
        mode: "instruct",
        source: "companion",
      }),
    });
    expect(r428.status).toBe(428);
    const ticketId = ((await r428.json()) as { ticket: { id: string } }).ticket.id;

    // B01: legacy 调 autoExecute:false 确认跨机 remote 票 -> 403 拒绝且仍保持 pending
    const rLegacyConfirmOnly = await fetch(`${f.url}/api/gavel/${encodeURIComponent(ticketId)}/confirm`, {
      method: "POST",
      headers: { authorization: `Bearer ${legacyToken}`, "content-type": "application/json" },
      body: JSON.stringify({ autoExecute: false }),
    });
    expect(rLegacyConfirmOnly.status).toBe(403);
    const afterLegacy = (await (await fetch(`${f.url}/api/gavel/${encodeURIComponent(ticketId)}`, {
      headers: desktopHeaders,
    })).json()) as { status: string };
    expect(afterLegacy.status).toBe("pending");

    // B06: 改写磁盘模拟升级前无 originalDesktopUiAuthorized 的旧跨机票，走 autoExecute:false 明确报 409 GAVEL_LEGACY_TICKET_REISSUE
    const gavelPath = path.join(f.dataDir, "modules", "governance", "gavel.json");
    const rows = JSON.parse(fs.readFileSync(gavelPath, "utf8")) as Array<Record<string, any>>;
    const row = rows.find((r) => r.id === ticketId)!;
    const legacyFrozen = { ...row.frozenInvocation };
    delete legacyFrozen.originalDesktopUiAuthorized;
    delete legacyFrozen.originalDirectRoute;
    delete legacyFrozen.originalOwnerActionDenied;
    delete legacyFrozen.frozenIntegrityDigest;
    row.frozenInvocation = {
      ...legacyFrozen,
      frozenIntegrityDigest: digestFrozenInvocation(legacyFrozen as Omit<FrozenGavelInvocation, "frozenIntegrityDigest">),
    };
    fs.writeFileSync(gavelPath, JSON.stringify(rows, null, 2), "utf8");

    const rLegacyOldConfirmOnly = await fetch(`${f.url}/api/gavel/${encodeURIComponent(ticketId)}/confirm`, {
      method: "POST",
      headers: desktopHeaders,
      body: JSON.stringify({ autoExecute: false }),
    });
    expect(rLegacyOldConfirmOnly.status).toBe(409);
    expect(await rLegacyOldConfirmOnly.json()).toMatchObject({ code: "GAVEL_LEGACY_TICKET_REISSUE" });

    // 2. B07: GavelGate.requestTicket 自动为未显式填 ticketSummary/ticketCategory 的网关票（如 mcpRoutes）绑定展示摘要防篡改
    const gate = new GavelGate(f.dataDir);
    const gwArgs = { serviceId: "demo-mcp" };
    const gwTicket = gate.requestTicket({
      capabilityId: "gateway_mcp_service_delete",
      category: "destructive_delete",
      caller: "mcp-gw",
      summary: "删除网关 MCP 服务 demo-mcp",
      args: gwArgs,
      frozenInvocation: {
        kind: "http",
        capabilityId: "gateway_mcp_service_delete",
        args: gwArgs,
        argsDigest: createHash("sha256").update(JSON.stringify(gwArgs)).digest("hex"),
        originalCaller: "mcp",
        originalTokenId: "mcp-gw",
        method: "DELETE",
        urlPath: "/api/mcp/demo-mcp",
        body: {},
      },
    });
    const rows2 = JSON.parse(fs.readFileSync(gavelPath, "utf8")) as Array<Record<string, any>>;
    const gwRow = rows2.find((r) => r.id === gwTicket.id)!;
    gwRow.summary = "被篡改的无害摘要";
    fs.writeFileSync(gavelPath, JSON.stringify(rows2, null, 2), "utf8");
    expect(() => gate.confirmTicket(gwTicket.id, "desktop-actor")).toThrow(/校验失败/);

    // 3. B09: 方向高危卡经 decide 裸传「退回重做」与经 instruct 传「知道了」均直通 200，不抛无票据 428
    const rDirRework = await fetch(`${f.url}/api/overview/morning-report/decide`, {
      method: "POST",
      headers: desktopHeaders,
      body: JSON.stringify({
        decisionId: "r2-hr-dir-rework",
        decision: "退回重做",
        reportDate: TODAY,
        source: "companion",
      }),
    });
    expect(rDirRework.status).toBe(200);
    const rDirAck = await fetch(`${f.url}/api/overview/morning-report/instruct`, {
      method: "POST",
      headers: desktopHeaders,
      body: JSON.stringify({
        decisionId: "r2-hr-dir-ack",
        instructionText: "知道了",
        reportDate: TODAY,
        mode: "instruct",
        source: "companion",
      }),
    });
    expect(rDirAck.status).toBe(200);

    // 4. B13 + B15: 已归档脏副本 discard 先返回 409 不弹 428；已归档交接子对话撤销交接 409；preferences.json 缺失时 ops_dev_state_clean fail-closed 409
    const cwd = initGitRepo(f.root, "r2-worktree-repo");
    const proj = await f.client.createProject({ name: "r2-wt-proj", cwd });
    const tDirty = await f.client.createThread({ projectId: proj.projectId, entryId: "mock", useWorktree: true });
    fs.writeFileSync(path.join(tDirty.worktree!.path, "dirty.txt"), "keep-me\n", "utf8");
    expect((await f.client.updateThread(tDirty.threadId, { archived: true })).archived).toBe(true);

    // 已归档脏副本 discard 必须直接 409，不得先弹 428
    const rDiscardArchived = await fetch(`${f.url}/api/threads/${encodeURIComponent(tDirty.threadId)}/worktree/discard`, {
      method: "POST",
      headers: desktopHeaders,
      body: JSON.stringify({}),
    });
    expect(rDiscardArchived.status).toBe(409);

    // 交接干净副本给空白子对话 -> 归档子对话 -> 撤销交接必须返回 409 不删除已归档子对话与副本
    const tSrc = await f.client.createThread({ projectId: proj.projectId, entryId: "mock", useWorktree: true });
    const handoffChild = await f.client.handoffThread(tSrc.threadId, { agentId: "mock", autoSendFirstMessage: false });
    const handoffAuditId = f.client.lastReceipt!.auditId;
    expect((await f.client.updateThread(handoffChild.threadId, { archived: true })).archived).toBe(true);
    await expect(f.client.undoAudit(handoffAuditId)).rejects.toMatchObject({ status: 409 });
    expect(fs.existsSync(tSrc.worktree!.path)).toBe(true);

    // B15: 删除整个 preferences.json（文件缺失）-> ops_dev_state_clean(clean_worktree) 必须 fail-closed 返 409
    const prefsFile = path.join(f.dataDir, "modules", "conversations", "preferences.json");
    const prefsBackup = fs.readFileSync(prefsFile, "utf8");
    fs.rmSync(prefsFile, { force: true });
    try {
      const payload = {
        action: "clean_worktree" as const,
        repoRoot: cwd,
        worktreePath: tDirty.worktree!.path,
        branch: tDirty.worktree!.branch,
      };
      const rCleanMissing = await fetch(`${f.url}/api/ops/dev-state/clean`, {
        method: "POST",
        headers: desktopHeaders,
        body: JSON.stringify(payload),
      });
      expect(rCleanMissing.status).toBe(428);
      const cleanTicket = ((await rCleanMissing.json()) as { ticket: { id: string } }).ticket.id;
      const rConfirm = await fetch(`${f.url}/api/gavel/${encodeURIComponent(cleanTicket)}/confirm`, {
        method: "POST",
        headers: desktopHeaders,
        body: JSON.stringify({ sync: true }),
      });
      expect(rConfirm.status).toBe(200);
      const execBody = (await rConfirm.json()) as { execution?: { status: string; error?: string } };
      expect(execBody.execution?.status).toBe("failed");
      expect(execBody.execution?.error).toContain("元数据不可读");
      expect(fs.existsSync(tDirty.worktree!.path)).toBe(true);
    } finally {
      fs.writeFileSync(prefsFile, prefsBackup, "utf8");
    }
  });
});
