// @vitest-environment happy-dom
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, onTestFinished } from "vitest";
import { hashContent } from "../src/kernel/memory/markdownStore";
import { MorningBriefingView } from "../src/renderer/features/memory/morning/MorningBriefingView";
import { localTodayDate } from "../src/renderer/features/memory/morning/morningAdapter";
import { TodoInboxView } from "../src/renderer/features/todo/UnifiedInboxPane";
import { useMorningSessionStore } from "../src/renderer/store/morningSessionStore";
import { resetSharedInboxCacheForTest } from "../src/renderer/store/useSiteAttentionCount";
import * as wb from "../src/renderer/store/workbenchStore";
import { MorningCompanion } from "../src/shared/contracts/morningCompanion";
import { fixture } from "./kernelFixture";
import { ensureTestStorage } from "./testStorage";

beforeAll(() => {
  process.env.SYN_V2_KB_PRIMARY_FORCE_OFFLINE = "1";
});

let hostEl: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(async () => {
  if (root) {
    const r = root;
    root = null;
    await act(async () => {
      r.unmount();
    });
  }
  hostEl?.remove();
  hostEl = null;
  resetSharedInboxCacheForTest();
});

describe("phase1 batch 3 & 4 full-stack zero-mock seam test (React UI <-> HTTP Kernel <-> Real ACP Subprocess)", () => {
  it("clicks options in MorningBriefingView -> updates real KB, resolves real ACP subprocess approval once, syncs TodoInboxView, and never wakes historical threads", async () => {
    ensureTestStorage();
    useMorningSessionStore.setState({
      sessionsByReportKey: {},
      returnContext: null,
      returnToMorningSeq: 0,
      receiptOverridesByReportKey: {},
    });

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "p1-34-seam-"));
    onTestFinished(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
    const kbDir = path.join(tmpRoot, "vault", "01-精华层");
    fs.mkdirSync(path.join(kbDir, "晨报"), { recursive: true });

    const token = "seam-token-p1-34";
    const f = await fixture({ kbDir, authToken: token });
    (window as unknown as { happyDOM?: { setURL(u: string): void } }).happyDOM?.setURL(f.url);
    const initialSnap = await f.client.snapshot();
    const nodeId = initialSnap.machine.machineId;

    // Create a real project + two real ACP subprocess threads on the live kernel:
    // 1) waitingApprovalThread: live Node ACP subprocess paused on `session/request_permission` (`waiting_approval`)
    // 2) historicalThread: completed `idle` historical discussion (must NEVER be woken!)
    const project = await f.client.createProject({ name: "社交棋", cwd: f.root });
    const waitingApprovalThread = await f.client.createThread({
      projectId: project.projectId,
      entryId: "mock",
      title: "社交棋预览分支一次性写入审批",
    });
    await f.message(waitingApprovalThread.threadId, "preview permission");
    await expect
      .poll(async () => (await f.client.getThreadDetail(waitingApprovalThread.threadId)).pendingApprovals.length, {
        interval: 20,
        timeout: 4000,
      })
      .toBe(1);
    const waitingApprovalId = (await f.client.getThreadDetail(waitingApprovalThread.threadId)).pendingApprovals[0]!.approvalId;

    const historicalThread = await f.client.createThread({
      projectId: project.projectId,
      entryId: "mock",
      title: "社交棋历史规则复盘",
    });
    await f.message(historicalThread.threadId, "plain");
    await f.done(historicalThread.threadId);
    const historicalItemsBefore = (await f.client.getThreadDetail(historicalThread.threadId)).items.length;

    const reportDate = localTodayDate();
    const overviewMd = [
      "# 总览",
      "",
      "> 更新：2026-12-13",
      "",
      "## 在跑",
      "### 社交棋",
      "- 现在：核心对局流程跑通。",
      "- 下一步：确认内测启动顺序与代码推送时间。",
      "- 等他定：内测启动顺序与代码推送时间。",
      "",
      "## 结束",
      "",
    ].join("\n");
    fs.writeFileSync(path.join(kbDir, "总览.md"), overviewMd, "utf8");

    const cardMd = [
      "# 项目卡-社交棋",
      "",
      "> 更新：2026-12-13",
      "",
      "## 关键决定",
      "- 12-10：保留三段式回合结构",
      "",
      "## 现状",
      "- 等待内测启动顺序拍板",
      "",
    ].join("\n");
    fs.writeFileSync(path.join(kbDir, "项目卡-社交棋.md"), cardMd, "utf8");

    const reportMd = [
      `# ${reportDate} 每日晨报`,
      "",
      "## 公司重要变化",
      "- 社交棋：核心流程已就绪，需拍板内测启动顺序；代码推送时间保持独立待定。",
      "",
    ].join("\n");
    fs.writeFileSync(path.join(kbDir, `晨报/${reportDate}.md`), reportMd, "utf8");

    const overviewDecisionId = hashContent(JSON.stringify(["社交棋", "内测启动顺序与代码推送时间"]));
    const companion = MorningCompanion.parse({
      schemaVersion: 1,
      date: reportDate,
      finalizedAt: `${reportDate}T08:00:00+08:00`,
      editorModel: "gpt-6.3-astra[high]",
      featuredDecisions: [
        {
          decisionId: "dec-seam-order",
          overviewDecisionId,
          subQuestionId: "sq-order",
          subQuestionClause: "内测启动顺序",
          category: "direction",
          title: "社交棋内测启动顺序",
          summary: "关联一条已空闲的历史讨论对话，拍板后只关闭已答子项、绝不自动唤醒历史对话。",
          options: [
            {
              optionId: "opt-core-first",
              label: "先核心规则内测",
              decisionText: "先完成核心规则内测，暂不对外放量",
              kind: "decide",
              scopeNote: "仅覆盖首批内测节奏，不含远端推送时间",
            },
          ],
          locator: {
            nodeId,
            projectId: project.projectId,
            projectName: "社交棋",
            projectCardPath: "项目卡-社交棋.md",
            threadId: historicalThread.threadId,
          },
        },
        {
          decisionId: "dec-seam-auth-once",
          category: "authorize_once",
          title: "预览说明单文件写入单次授权",
          summary: "原工作会话正在明确等待本次审批，允许后将直接恢复该会话继续执行，不写入项目卡长期规则。",
          options: [
            {
              optionId: "opt-allow-once",
              label: "仅允许本次写入 note.md",
              decisionText: "仅允许本次写入预览说明文件 note.md",
              kind: "authorize_once",
              resolution: "confirmed",
            },
          ],
          locator: {
            nodeId,
            projectId: project.projectId,
            projectName: "社交棋",
            projectCardPath: "项目卡-社交棋.md",
            threadId: waitingApprovalThread.threadId,
            approvalId: waitingApprovalId,
          },
        },
      ],
      highlights: [],
      missingSources: [],
      projectBriefCount: 1,
    });
    fs.writeFileSync(
      path.join(kbDir, `晨报/${reportDate}.companion.json`),
      JSON.stringify(companion, null, 2),
      "utf8",
    );

    // Wire workbenchStore + connections directly to the live HTTP kernel client (0 mocks!)
    const snap = await f.client.snapshot();
    wb.connections.set(nodeId, { client: f.client, socket: null as never });
    onTestFinished(() => {
      wb.connections.delete(nodeId);
    });
    wb.useWorkbench.setState({
      nodes: {
        [nodeId]: {
          config: { nodeId, label: "WSL 隔离节点", baseUrl: f.url, token },
          status: "online",
          connectionGeneration: 1,
          snapshot: snap,
        } as never,
      },
    });

    const inboxBefore = await f.client.getInbox();
    expect(
      inboxBefore.items.filter((i) => i.sourceKind === "overview_decision").map((i) => i.title),
    ).toEqual(["内测启动顺序与代码推送时间"]);

    let liveReport = await f.client.getMorningReport({ date: reportDate });
    let reloadCount = 0;

    hostEl = document.createElement("div");
    document.body.appendChild(hostEl);
    root = createRoot(hostEl);

    const renderMorning = async () => {
      await act(async () => {
        root!.render(
          h(MorningBriefingView, {
            nodeId,
            report: liveReport,
            reload: () => {
              reloadCount += 1;
            },
          }),
        );
      });
    };
    await renderMorning();

    // [旧预期 → 新预期 → 依据：v0.3.25 晨报重构]
    // 旧预期：点击旧版选项胶囊 morning-companion-option-pill 直接走 decideMorningItem
    // 新预期：点击「批一句」展开行内预测输入框并确认发送，经真实 /api/overview/morning-report/instruct 更新 KB、仅关闭已答子项且绝不唤醒历史对话
    const orderCard = hostEl.querySelector<HTMLElement>('[data-decision-id="dec-seam-order"]')!;
    await act(async () => {
      orderCard.querySelector<HTMLButtonElement>('[data-testid="morning-annotate-btn"]')!.click();
    });
    await act(async () => {
      orderCard.querySelector<HTMLButtonElement>('[data-testid="morning-predict-submit-btn"]')!.click();
    });
    await expect.poll(() => reloadCount, { timeout: 4000 }).toBeGreaterThanOrEqual(1);

    const historicalAfter = await f.client.getThreadDetail(historicalThread.threadId);
    expect(historicalAfter.items.length).toBe(historicalItemsBefore);
    expect(fs.readFileSync(path.join(kbDir, `晨报/${reportDate}.md`), "utf8")).toBe(reportMd);
    expect(fs.readFileSync(path.join(kbDir, "总览.md"), "utf8")).toContain("- 等他定：代码推送时间。");
    expect(fs.readFileSync(path.join(kbDir, "项目卡-社交棋.md"), "utf8")).toContain(
      "定了 内测启动顺序 → 先完成核心规则内测，暂不对外放量",
    );

    liveReport = await f.client.getMorningReport({ date: reportDate });
    expect(liveReport.decisionReceipts?.["dec-seam-order"]?.threadDelivery).toMatchObject({
      attempted: false,
      delivered: false,
      skippedReason: "not_waiting",
      threadId: historicalThread.threadId,
    });
    await renderMorning();

    // 2) Submit one-time authorization instruction ("仅允许本次写入预览说明文件 note.md") -> resolves real ACP subprocess approval once & resumes turn to idle!
    const prevReload = reloadCount;
    const authCard = hostEl.querySelector<HTMLElement>('[data-decision-id="dec-seam-auth-once"]')!;
    await act(async () => {
      authCard.querySelector<HTMLButtonElement>('[data-testid="morning-annotate-btn"]')!.click();
    });
    await act(async () => {
      authCard.querySelector<HTMLButtonElement>('[data-testid="morning-predict-submit-btn"]')!.click();
    });
    await expect.poll(() => reloadCount, { timeout: 4000 }).toBeGreaterThan(prevReload);

    // The real Node ACP subprocess received the `allow_once` RPC response and completed its turn!
    const resumedDetail = await f.done(waitingApprovalThread.threadId);
    expect(resumedDetail.pendingApprovals).toHaveLength(0);

    // Verify one-time authorization did NOT pollute `项目卡-社交棋.md` long-term rules!
    const cardContentAfterAuth = fs.readFileSync(path.join(kbDir, "项目卡-社交棋.md"), "utf8");
    expect(cardContentAfterAuth).not.toContain("note.md");

    liveReport = await f.client.getMorningReport({ date: reportDate });
    expect(liveReport.decisionReceipts?.["dec-seam-auth-once"]?.status).toBe("authorized_once");
    expect(liveReport.decisionReceipts?.["dec-seam-auth-once"]?.threadDelivery).toMatchObject({
      attempted: true,
      delivered: true,
      deliveryKind: "approval_resolution",
      threadId: waitingApprovalThread.threadId,
    });

    // 3) Render live TodoInboxView against live GET /api/inbox -> answered clause gone, `代码推送时间` preserved!
    const inboxAfter = await f.client.getInbox();
    expect(
      inboxAfter.items.filter((i) => i.sourceKind === "overview_decision").map((i) => i.title),
    ).toEqual(["代码推送时间"]);

    await act(async () => {
      root!.render(
        h(TodoInboxView, {
          nodeId,
          inbox: inboxAfter,
        }),
      );
    });
    expect(hostEl.textContent).toContain("代码推送时间");
    expect(hostEl.textContent).not.toContain("内测启动顺序与代码推送时间");
  });
});
