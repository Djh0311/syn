import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import { beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import {
  MORNING_DECISIONS_DEFERRED_REL,
  MORNING_DECISIONS_LEDGER_REL,
  readMorningDecisionReceipts,
  readMorningDecisionsLedgerDoc,
  resolveReportDecisionReceipts,
  syncThreadResolutionToMorningDecisions,
} from "../src/kernel/memory/decisionCoordinator";
import { LedgerStore } from "../src/kernel/memory/ledger";
import { MarkdownStore, hashContent } from "../src/kernel/memory/markdownStore";
import {
  readAnsweredAndSnoozedSets,
  sanitizeAndBuildCompanion,
} from "../src/kernel/memory/morningOrchestratorHelpers";
import { MorningService } from "../src/kernel/memory/morningReport";
import { handle as handleMemoryModule } from "../src/kernel/modules/memory";
import { MorningStageItem } from "../src/renderer/features/memory/morning/MorningStageItem";
import type { MorningStageEntry } from "../src/renderer/features/memory/morning/morningAdapter";
import * as workbenchStore from "../src/renderer/store/workbenchStore";
import { RemoteHttpError } from "../src/shared/remoteClient/transport";
import * as P from "../src/shared/protocol";

beforeAll(() => {
  process.env.SYN_V2_KB_PRIMARY_FORCE_OFFLINE = "1";
});

const DAY = "2026-12-16";
const STAMP = `${DAY}T08:00:00.000Z`;
const SCREENSHOT_VERBATIM = "这个需要等运营给出明确的商品表再说。";

const CF7272F_16_TYPING_CONDITIONALS = [
  "同意推送延期至下月",
  "同意推送延迟至另行通知",
  "确认放行以测试通过为准",
  "同意推送前先运行测试脚本",
  "同意推送。仅限周五晚上推送代码",
  "同意推送。周五晚上再提交代码",
  "同意推送。仅周五可推送代码",
  "同意推送. 仅周五可推送代码",
  "同意执行周五凌晨重启服务",
  "同意推送具体时间听我通知",
  "同意推送代码具体时间听我通知",
  "同意推送时间看群消息",
  "同意推送听主管命令",
  "同意执行两小时后发送通知",
  "同意执行次日发送通知",
  "同意推送改为定时发送通知",
] as const;

const CF7272F_13_CONDITIONAL_BUTTONS = [
  { optionId: "after-tests", label: "确认（仅限本次，等测试通过后再推送）", decisionText: "确认（仅限本次，等测试通过后再推送）", kind: "authorize_once" as const },
  { optionId: "approve-after-tests", label: "确认（仅限本次，等测试通过后再推送）", decisionText: "确认（仅限本次，等测试通过后再推送）", kind: "authorize_once" as const },
  { optionId: "confirmed-after-tests", label: "确认（仅限本次，等测试通过后再推送）", decisionText: "确认（仅限本次，等测试通过后再推送）", kind: "authorize_once" as const, resolution: "confirmed" as const },
  { optionId: "allow-after-tests", label: "仅允许本次推送（等测试通过后再推送）", decisionText: "仅允许本次推送（等测试通过后再推送）", kind: "authorize_once" as const },
  { optionId: "once-1", label: "仅允许本次在测试成功后推送", decisionText: "仅允许本次在测试成功后推送", kind: "authorize_once" as const },
  { optionId: "once-2", label: "确认放行仅在测试成功后生效", decisionText: "确认放行仅在测试成功后生效", kind: "authorize_once" as const },
  { optionId: "once-3", label: "确认放行须经主管批准", decisionText: "确认放行须经主管批准", kind: "authorize_once" as const },
  { optionId: "mismatch-label", label: "仅允许本次 · 测试通过才允许推送", decisionText: "仅允许本次推送", kind: "authorize_once" as const },
  { optionId: "mismatch-label-conf", label: "测试通过才允许推送", decisionText: "仅允许本次推送", kind: "authorize_once" as const, resolution: "confirmed" as const },
  { optionId: "postpone-next-month", label: "同意推送延期至下月", decisionText: "同意推送延期至下月", kind: "authorize_once" as const },
  { optionId: "delay-until-notice", label: "同意推送延迟至另行通知", decisionText: "同意推送延迟至另行通知", kind: "authorize_once" as const },
  { optionId: "subject-to-tests", label: "确认放行以测试通过为准", decisionText: "确认放行以测试通过为准", kind: "authorize_once" as const },
  { optionId: "pre-run-script", label: "同意推送前先运行测试脚本", decisionText: "同意推送前先运行测试脚本", kind: "authorize_once" as const },
] as const;

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeTmpKb(prefix: string) {
  const root = makeTempDir(prefix);
  const kbDir = path.join(root, "01-精华层");
  fs.mkdirSync(path.join(kbDir, "晨报"), { recursive: true });
  const store = new MarkdownStore(root, kbDir);
  const ledger = new LedgerStore(store, root);
  return { root, kbDir, store, ledger };
}

function makeMemoryReq(data: Record<string, unknown>) {
  return {
    section: "overview",
    id: "morning-report",
    action: "decide",
    sub: "",
    rest: [],
    url: new URL("http://localhost/api/overview/morning-report/decide"),
    method: "POST",
    data,
    headers: {},
    auth: { caller: "desktop", tokenId: "tok" },
    setUndo: () => {},
    versions: () => {},
    recoverModule: async () => { throw new Error("unused"); },
    recordConfigHash: () => {},
    createdProject: () => {},
    cursor: { epoch: "e", seq: 1 },
    dispatch: async () => { throw new Error("unused"); },
    current: () => ({ options: {} }),
  } as never;
}

function makeAuthorizeCardEnv(prefix: string, extraOptions: Array<Record<string, unknown>> = []) {
  const { root, kbDir, store, ledger } = makeTmpKb(prefix);
  const overviewItem = "测试分支推送单次授权";
  const overviewDecisionId = hashContent(JSON.stringify(["社交棋", overviewItem]));
  fs.writeFileSync(
    path.join(kbDir, "总览.md"),
    `# 总览\n\n> 更新：${DAY}\n\n## 在跑\n### 社交棋\n- 等他定：${overviewItem}。\n\n## 结束\n`,
    "utf8",
  );
  const companion = {
    schemaVersion: 1,
    date: DAY,
    finalizedAt: `${DAY}T08:00:00+08:00`,
    editorModel: "gpt-6.3-astra[high]",
    featuredDecisions: [
      {
        decisionId: "dec-opt-cond",
        overviewDecisionId,
        category: "authorize_once",
        title: overviewItem,
        summary: "推送授权",
        options: [
          ...CF7272F_13_CONDITIONAL_BUTTONS,
          { optionId: "allow-clean", label: "仅允许本次推送", decisionText: "仅允许本次推送", kind: "authorize_once" },
          ...extraOptions,
        ],
        locator: { projectName: "社交棋", threadId: "t-p01", approvalId: "APP-P" },
      },
    ],
    highlights: [],
    missingSources: [],
    projectBriefCount: 1,
  };
  fs.writeFileSync(path.join(kbDir, `晨报/${DAY}.md`), `# ${DAY}\n\n- ok`, "utf8");
  fs.writeFileSync(path.join(kbDir, `晨报/${DAY}.companion.json`), JSON.stringify(companion, null, 2), "utf8");

  const resolvedCalls: Array<[string, string, P.ResolveApprovalRequest]> = [];
  const ctx = {
    dir: root,
    machine: { machineId: "local" },
    db: { thread: () => ({ archived: false }), projects: () => [] },
    store: { read: () => [] },
    memory: store,
    ledger,
    publishMemory: vi.fn(),
    engine: {
      pendingQuestion: () => null,
      answerQuestion: vi.fn(),
      pending: (tid?: string) =>
        !tid || tid === "t-p01"
          ? [
              P.PendingApproval.parse({
                approvalId: "APP-P",
                threadId: "t-p01",
                createdAt: STAMP,
                title: "git push",
                kind: "exec",
                rawInput: {},
                options: [
                  { optionId: "1", name: "Allow once", kind: "allow_once" },
                  { optionId: "2", name: "Reject once", kind: "reject_once" },
                ],
              }),
            ]
          : [],
      resolve: (tid: string, appId: string, ans: P.ResolveApprovalRequest) => {
        resolvedCalls.push([tid, appId, ans]);
        return {};
      },
    },
    nodeConfigs: () => [],
    nodeStatus: async () => ({ localNodeId: "local", nodes: [] }),
  };

  return { root, kbDir, store, ledger, ctx, resolvedCalls, overviewItem, overviewDecisionId };
}

describe("Fix-First Item 2 · Morning & Overview Reply Classification, Deferred Progress, Compat & Hard Binding", () => {
  it.each(CF7272F_16_TYPING_CONDITIONALS)(
    "2.1 cf7272f typing conditional prompt #%# (%s) -> deferred, verbatim saved, 0 approval calls, 总览.md preserved",
    async (prompt) => {
      const { store, ctx, resolvedCalls, overviewItem } = makeAuthorizeCardEnv("ff2-type16-");
      const res = await handleMemoryModule(
        ctx as never,
        makeMemoryReq({
          source: "companion",
          reportDate: DAY,
          decisionId: "dec-opt-cond",
          kind: "authorize_once",
          decision: prompt,
        }),
      );
      expect(res.decisionReceipt?.status).toBe("deferred");
      expect(res.decisionReceipt?.userVerbatim).toBe(prompt);
      expect(resolvedCalls).toHaveLength(0);
      expect(store.readOptional("总览.md")).toContain(`- 等他定：${overviewItem}。`);
    },
  );

  it("2.2 cf7272f 13 conditional buttons (incl. #3 confirmed-after-tests & #9 mismatch-label-conf) execute 0 approvals; 14th clean button allows once", async () => {
    for (const btn of CF7272F_13_CONDITIONAL_BUTTONS) {
      const { ctx, resolvedCalls, store, overviewItem } = makeAuthorizeCardEnv("ff2-btn13-");
      let res: { decisionReceipt?: { status?: string } } | undefined;
      let errStatus: number | undefined;
      try {
        res = await handleMemoryModule(
          ctx as never,
          makeMemoryReq({
            source: "companion",
            reportDate: DAY,
            decisionId: "dec-opt-cond",
            optionId: btn.optionId,
            kind: "authorize_once",
            decision: btn.decisionText,
            ...("resolution" in btn ? { resolution: btn.resolution } : {}),
          }),
        );
      } catch (err: unknown) {
        const e = err as { status?: number; statusCode?: number };
        errStatus = e.status ?? e.statusCode;
      }
      if (errStatus !== undefined) {
        expect(errStatus).toBe(400);
        expect(resolvedCalls).toHaveLength(0);
        expect(store.readOptional("总览.md")).toContain(`- 等他定：${overviewItem}。`);
      } else if ("resolution" in btn && btn.resolution === "confirmed") {
        // [旧预期：#3 confirmed-after-tests 与 #9 mismatch-label-conf 靠中文条件句正则拦截为 deferred 且 0 次调用 → 新预期：显式带 resolution: "confirmed" 的按钮按结构化字段放行 authorized_once → 依据：波次 2 口径 3A 取消中文自由文本猜授权/验收正则，仅认显式按钮/结构化 resolution]
        expect(res?.decisionReceipt?.status).toBe("authorized_once");
        expect(resolvedCalls).toEqual([["t-p01", "APP-P", { optionId: "1" }]]);
      } else {
        expect(res?.decisionReceipt?.status).toBe("deferred");
        expect(res?.decisionReceipt?.status).not.toBe("authorized_once");
        expect(resolvedCalls).toHaveLength(0);
        expect(store.readOptional("总览.md")).toContain(`- 等他定：${overviewItem}。`);
      }
    }

    // [旧预期：无 resolution 字段的 "仅允许本次推送" 按钮 authorized_once → 新预期：无显式 resolution 保守 deferred 且 0 次调用；显式 resolution: "confirmed" 按钮才 authorized_once → 依据：波次 2 口径 3A 取消中文自由文本猜授权/验收正则，仅认显式按钮/结构化 resolution]
    const cleanEnv = makeAuthorizeCardEnv("ff2-btn14-");
    const okClean = await handleMemoryModule(
      cleanEnv.ctx as never,
      makeMemoryReq({
        source: "companion",
        reportDate: DAY,
        decisionId: "dec-opt-cond",
        optionId: "allow-clean",
        kind: "authorize_once",
        decision: "仅允许本次推送",
      }),
    );
    expect(okClean.decisionReceipt?.status).toBe("deferred");
    expect(cleanEnv.resolvedCalls).toHaveLength(0);

    const confirmedCleanEnv = makeAuthorizeCardEnv("ff2-btn14-confirmed-", [
      { optionId: "allow-clean-confirmed", label: "仅允许本次推送", decisionText: "仅允许本次推送", kind: "authorize_once", resolution: "confirmed" },
    ]);
    const okConfirmedClean = await handleMemoryModule(
      confirmedCleanEnv.ctx as never,
      makeMemoryReq({
        source: "companion",
        reportDate: DAY,
        decisionId: "dec-opt-cond",
        optionId: "allow-clean-confirmed",
        kind: "authorize_once",
        resolution: "confirmed",
        decision: "仅允许本次推送",
      }),
    );
    expect(okConfirmedClean.decisionReceipt?.status).toBe("authorized_once");
    expect(confirmedCleanEnv.resolvedCalls).toEqual([["t-p01", "APP-P", { optionId: "1" }]]);
  });

  it("2.3 handles short affirmations, explicit rejection, conditional negation -> deferred (not rejected), and explicit deferred button", async () => {
    // [旧预期：自由文本 "同意" / "好，发吧" 靠中文正则猜 authorized_once 并调 resolve → 新预期：自由文本一律保守 deferred 且 0 次调用 → 依据：波次 2 口径 3A 取消中文自由文本猜授权/验收正则，仅认显式按钮/结构化 resolution]
    for (const affirm of ["同意", "好，发吧"]) {
      const env = makeAuthorizeCardEnv("ff2-affirm-");
      const res = await handleMemoryModule(
        env.ctx as never,
        makeMemoryReq({
          source: "companion",
          reportDate: DAY,
          decisionId: "dec-opt-cond",
          kind: "authorize_once",
          decision: affirm,
        }),
      );
      expect(res.decisionReceipt?.status).toBe("deferred");
      expect(env.resolvedCalls).toHaveLength(0);
    }

    // Explicit short rejection -> rejected & resolves reject_once
    const rejEnv = makeAuthorizeCardEnv("ff2-reject-");
    const rejRes = await handleMemoryModule(
      rejEnv.ctx as never,
      makeMemoryReq({
        source: "companion",
        reportDate: DAY,
        decisionId: "dec-opt-cond",
        kind: "authorize_once",
        decision: "拒绝",
      }),
    );
    expect(rejRes.decisionReceipt?.resolution).toBe("rejected");
    expect(rejEnv.resolvedCalls).toEqual([["t-p01", "APP-P", { optionId: "2" }]]);

    // Conditional negation "先别推，等我通知" -> deferred (NOT rejected!), 0 approval calls
    const condNegEnv = makeAuthorizeCardEnv("ff2-condneg-");
    const condNegRes = await handleMemoryModule(
      condNegEnv.ctx as never,
      makeMemoryReq({
        source: "companion",
        reportDate: DAY,
        decisionId: "dec-opt-cond",
        kind: "authorize_once",
        decision: "先别推，等我通知",
      }),
    );
    expect(condNegRes.decisionReceipt?.status).toBe("deferred");
    expect(condNegRes.decisionReceipt?.resolution).not.toBe("rejected");
    expect(condNegEnv.resolvedCalls).toHaveLength(0);
    expect(condNegEnv.store.readOptional("总览.md")).toContain(`- 等他定：${condNegEnv.overviewItem}。`);

    // Explicit "暂缓" button (resolution: "deferred") -> deferred, 0 approval calls
    const deferBtnEnv = makeAuthorizeCardEnv("ff2-deferbtn-", [
      { optionId: "defer-explicit", label: "暂缓", decisionText: "先缓一缓", kind: "authorize_once", resolution: "deferred" },
    ]);
    const deferBtnRes = await handleMemoryModule(
      deferBtnEnv.ctx as never,
      makeMemoryReq({
        source: "companion",
        reportDate: DAY,
        decisionId: "dec-opt-cond",
        optionId: "defer-explicit",
        kind: "authorize_once",
        resolution: "deferred",
        decision: "先缓一缓",
      }),
    );
    expect(deferBtnRes.decisionReceipt?.status).toBe("deferred");
    expect(deferBtnEnv.resolvedCalls).toHaveLength(0);
    expect(deferBtnEnv.store.readOptional("总览.md")).toContain(`- 等他定：${deferBtnEnv.overviewItem}。`);
  });

  it("2.4 screenshot verbatim ('这个需要等运营给出明确的商品表再说。') works across single overview_md, compound overview_md, companion card, cooldown snooze/restore, formal override, and thread reverse-sync", async () => {
    // A) Single overview_md item
    {
      const { root, kbDir, store, ledger } = makeTmpKb("ff2-shot-single-");
      const rawItem = "确认首波上架选品清单";
      fs.writeFileSync(
        path.join(kbDir, "总览.md"),
        `# 总览\n\n> 更新：${DAY}\n\n## 在跑\n### 电商运营\n- 等他定：${rawItem}。\n\n## 结束\n`,
        "utf8",
      );
      const cid = hashContent(JSON.stringify(["电商运营", rawItem]));
      const svc = new MorningService(store, ledger);
      const deferred = svc.decide(
        P.MorningDecideRequest.parse({
          source: "overview_md",
          decisionId: cid,
          projectName: "电商运营",
          decision: SCREENSHOT_VERBATIM,
        }),
      );
      expect(deferred.decisionReceipt?.status).toBe("deferred");
      expect(deferred.decisionReceipt?.userVerbatim).toBe(SCREENSHOT_VERBATIM);
      expect(store.readOptional("总览.md")).toContain(`- 等他定：${rawItem}。`);
      const recentMd = store.readOptional("最近动态.md") ?? "";
      expect(recentMd).toContain(SCREENSHOT_VERBATIM);
      expect(recentMd).not.toContain(`定了 ${SCREENSHOT_VERBATIM}`);
      expect(recentMd).not.toMatch(/：定了\s+.*商品表/);

      // Cooldown active -> snoozedIds suppresses; after cooldown -> restored
      const nowMs = Date.now();
      const duringCooldown = readAnsweredAndSnoozedSets({ dir: root, memory: store }, nowMs + 60_000);
      expect(duringCooldown.snoozedIds.has(cid)).toBe(true);
      expect(duringCooldown.answeredIds.has(cid)).toBe(false);

      const afterCooldown = readAnsweredAndSnoozedSets({ dir: root, memory: store }, nowMs + 14 * 24 * 60 * 60 * 1000);
      expect(afterCooldown.snoozedIds.has(cid)).toBe(false);

      // Subsequent formal decision overrides deferred cleanly
      const formal = svc.decide(
        P.MorningDecideRequest.parse({
          source: "overview_md",
          decisionId: cid,
          projectName: "电商运营",
          decision: "按第一版商品表直接上线",
        }),
      );
      expect(formal.alreadyDecided).not.toBe(true);
      expect(formal.decisionReceipt?.status).toBe("decided");
      expect(store.readOptional("总览.md")).not.toContain(`- 等他定：${rawItem}。`);
    }

    // B) Compound overview_md item
    {
      const { kbDir, store, ledger } = makeTmpKb("ff2-shot-compound-");
      const rawCompound = "确认首波上架选品清单与推广预算";
      fs.writeFileSync(
        path.join(kbDir, "总览.md"),
        `# 总览\n\n> 更新：${DAY}\n\n## 在跑\n### 电商运营\n- 等他定：${rawCompound}。\n\n## 结束\n`,
        "utf8",
      );
      const cid = hashContent(JSON.stringify(["电商运营", rawCompound]));
      const svc = new MorningService(store, ledger);
      const deferred = svc.decide(
        P.MorningDecideRequest.parse({
          source: "overview_md",
          decisionId: cid,
          projectName: "电商运营",
          decision: SCREENSHOT_VERBATIM,
        }),
      );
      expect(deferred.decisionReceipt?.status).toBe("deferred");
      expect(deferred.decisionReceipt?.userVerbatim).toBe(SCREENSHOT_VERBATIM);
      expect(store.readOptional("总览.md")).toContain(`- 等他定：${rawCompound}。`);
      const recentMd = store.readOptional("最近动态.md") ?? "";
      expect(recentMd).toContain(SCREENSHOT_VERBATIM);
      expect(recentMd).not.toContain(`定了 ${SCREENSHOT_VERBATIM}`);
    }

    // C) Companion authorize_once card -> deferred -> cooldown suppresses in sanitizeAndBuildCompanion -> restores after cooldown -> reverse-sync from thread approval succeeds
    {
      const env = makeAuthorizeCardEnv("ff2-shot-companion-");
      const defRes = await handleMemoryModule(
        env.ctx as never,
        makeMemoryReq({
          source: "companion",
          reportDate: DAY,
          decisionId: "dec-opt-cond",
          kind: "authorize_once",
          decision: SCREENSHOT_VERBATIM,
        }),
      );
      expect(defRes.decisionReceipt?.status).toBe("deferred");
      expect(defRes.decisionReceipt?.userVerbatim).toBe(SCREENSHOT_VERBATIM);
      expect(env.resolvedCalls).toHaveLength(0);
      expect(env.store.readOptional("总览.md")).toContain(`- 等他定：${env.overviewItem}。`);
      const recentMd = env.store.readOptional("最近动态.md") ?? "";
      expect(recentMd).toContain(SCREENSHOT_VERBATIM);
      expect(recentMd).not.toContain(`定了 ${SCREENSHOT_VERBATIM}`);

      const rawCompanion = JSON.parse(env.store.readOptional(`晨报/${DAY}.companion.json`)!) as Record<string, unknown>;
      const nowMs = Date.now();
      const coolSets = readAnsweredAndSnoozedSets({ dir: env.root, memory: env.store }, nowMs + 60_000);
      expect(coolSets.snoozedIds.has("dec-opt-cond") || coolSets.snoozedIds.has(env.overviewDecisionId)).toBe(true);
      const suppressedComp = sanitizeAndBuildCompanion({
        rawCompanion,
        day: DAY,
        nowIso: STAMP,
        missingSources: [],
        briefCount: 1,
        answeredIds: coolSets.answeredIds,
        snoozedIds: coolSets.snoozedIds,
      });
      expect(suppressedComp.featuredDecisions).toHaveLength(0);

      const postCoolSets = readAnsweredAndSnoozedSets(
        { dir: env.root, memory: env.store },
        nowMs + 14 * 24 * 60 * 60 * 1000,
      );
      const restoredComp = sanitizeAndBuildCompanion({
        rawCompanion,
        day: DAY,
        nowIso: STAMP,
        missingSources: [],
        briefCount: 1,
        answeredIds: postCoolSets.answeredIds,
        snoozedIds: postCoolSets.snoozedIds,
      });
      expect(restoredComp.featuredDecisions.map((d) => d.decisionId)).toContain("dec-opt-cond");

      // Direct approval in original thread reverse-syncs deferred card -> authorized_once
      const synced = await syncThreadResolutionToMorningDecisions(
        {
          dir: env.root,
          machine: { machineId: "local" },
          memory: env.store,
          ledger: env.ledger,
          publishMemory: vi.fn(),
        },
        {
          kind: "approval",
          threadId: "t-p01",
          approvalId: "APP-P",
          answerText: "已在原对话允许本次",
        },
      );
      expect(synced).not.toBeNull();
      expect(synced?.decisionReceipt?.status).toBe("authorized_once");
      expect(readMorningDecisionReceipts(env.store)["dec-opt-cond"]?.status).toBe("authorized_once");
    }
  });

  it("2.5 legacy 0.3.8 ledger schema parses decisions.companion.json with prior receipt + deferred progress without error and preserves prior 100%", () => {
    const { kbDir, store, ledger } = makeTmpKb("ff2-legacy038-");
    fs.writeFileSync(
      path.join(kbDir, "总览.md"),
      `# 总览\n\n> 更新：${DAY}\n\n## 在跑\n### 项目甲\n- 等他定：首批发布策略；运营商品表确认。\n\n## 结束\n`,
      "utf8",
    );
    const svc = new MorningService(store, ledger);
    const priorId = hashContent(JSON.stringify(["项目甲", "首批发布策略"]));
    const deferredId = hashContent(JSON.stringify(["项目甲", "运营商品表确认"]));

    const priorOut = svc.decide(
      P.MorningDecideRequest.parse({
        source: "overview_md",
        decisionId: priorId,
        projectName: "项目甲",
        decision: "先上内测",
      }),
    );
    expect(priorOut.decisionReceipt?.status).toBe("decided");

    const defOut = svc.decide(
      P.MorningDecideRequest.parse({
        source: "overview_md",
        decisionId: deferredId,
        projectName: "项目甲",
        decision: SCREENSHOT_VERBATIM,
      }),
    );
    expect(defOut.decisionReceipt?.status).toBe("deferred");

    const rawLedger = store.readOptional(MORNING_DECISIONS_LEDGER_REL);
    expect(rawLedger).toBeTruthy();

    // Strict 0.3.8 five-status ledger schema MUST parse cleanly and retain `prior` 100%
    const StrictFiveStatusReceipt = z.object({
      decisionId: z.string(),
      status: z.enum(["decided", "authorized_once", "artifact_accepted", "artifact_rejected", "revoked"]),
      decisionText: z.string(),
      decidedAt: z.string(),
    });
    const Legacy038LedgerDoc = z.object({
      schemaVersion: z.literal(1),
      updatedAt: z.string(),
      receipts: z.record(z.string(), StrictFiveStatusReceipt),
    });

    const parsedByLegacy = Legacy038LedgerDoc.parse(JSON.parse(rawLedger!));
    expect(parsedByLegacy.receipts[priorId]).toMatchObject({
      decisionId: priorId,
      status: "decided",
      decisionText: "先上内测",
    });
    // Current report reader exposes both prior persisted receipt and deferred progress (while persisted receipts stays strictly 5-status)
    const reportReceipts = resolveReportDecisionReceipts(store, null);
    expect(reportReceipts[priorId]?.status).toBe("decided");
    expect(reportReceipts[deferredId]?.status).toBe("deferred");
    expect(readMorningDecisionsLedgerDoc(store).deferredNotes[deferredId]?.userVerbatim).toBe(SCREENSHOT_VERBATIM);
  });

  it("2.6 approval target hard-binding: card A with tampered threadId/approvalId of card B executes 0 calls on B across initial submit and retry", async () => {
    const { root, kbDir, store, ledger } = makeTmpKb("ff2-hardbind-");
    const companion = P.MorningCompanion.parse({
      schemaVersion: 1,
      date: DAY,
      finalizedAt: `${DAY}T08:00:00+08:00`,
      editorModel: "gpt-6.3-astra[high]",
      featuredDecisions: [
        {
          decisionId: "dec-card-a",
          category: "authorize_once",
          title: "甲卡片单次授权",
          summary: "仅限甲审批",
          options: [{ optionId: "allow-a", label: "仅允许本次推送", decisionText: "仅允许本次推送", kind: "authorize_once", resolution: "confirmed" }],
          locator: { projectName: "项目甲", threadId: "t-a", approvalId: "APP-A" },
        },
        {
          decisionId: "dec-card-b",
          category: "authorize_once",
          title: "乙卡片单次授权",
          summary: "仅限乙审批",
          options: [{ optionId: "allow-b", label: "仅允许本次推送", decisionText: "仅允许本次推送", kind: "authorize_once", resolution: "confirmed" }],
          locator: { projectName: "项目乙", threadId: "t-b", approvalId: "APP-B" },
        },
      ],
      highlights: [],
      missingSources: [],
      projectBriefCount: 2,
    });
    fs.writeFileSync(path.join(kbDir, `晨报/${DAY}.md`), `# ${DAY}\n\n- ok`, "utf8");
    fs.writeFileSync(path.join(kbDir, `晨报/${DAY}.companion.json`), JSON.stringify(companion, null, 2), "utf8");

    const resolvedCalls: Array<{ threadId: string; approvalId: string; answer: P.ResolveApprovalRequest }> = [];
    const ctx = {
      dir: root,
      machine: { machineId: "local" },
      db: { thread: () => ({ archived: false }), projects: () => [] },
      store: { read: () => [] },
      memory: store,
      ledger,
      publishMemory: vi.fn(),
      engine: {
        pendingQuestion: () => null,
        answerQuestion: vi.fn(),
        pending: (tid?: string) => {
          const all = [
            P.PendingApproval.parse({
              approvalId: "APP-A",
              threadId: "t-a",
              createdAt: STAMP,
              title: "Approval A",
              kind: "exec",
              rawInput: {},
              options: [{ optionId: "1", name: "Allow A", kind: "allow_once" }],
            }),
            P.PendingApproval.parse({
              approvalId: "APP-B",
              threadId: "t-b",
              createdAt: STAMP,
              title: "Approval B",
              kind: "exec",
              rawInput: {},
              options: [{ optionId: "1", name: "Allow B", kind: "allow_once" }],
            }),
          ];
          return tid ? all.filter((a) => a.threadId === tid) : all;
        },
        resolve: (threadId: string, approvalId: string, answer: P.ResolveApprovalRequest) => {
          resolvedCalls.push({ threadId, approvalId, answer });
          return {};
        },
      },
      nodeConfigs: () => [],
      nodeStatus: async () => ({ localNodeId: "local", nodes: [] }),
    };

    // Initial submit: card A passing tampered B threadId/approvalId MUST NEVER resolve B
    let initErrStatus: number | undefined;
    try {
      await handleMemoryModule(
        ctx as never,
        makeMemoryReq({
          source: "companion",
          reportDate: DAY,
          decisionId: "dec-card-a",
          optionId: "allow-a",
          kind: "authorize_once",
          decision: "仅允许本次推送",
          targetThreadId: "t-b",
          targetApprovalId: "APP-B",
        }),
      );
    } catch (err: unknown) {
      const e = err as { status?: number; statusCode?: number };
      initErrStatus = e.status ?? e.statusCode;
      expect([400, 403, 409]).toContain(initErrStatus);
    }
    expect(resolvedCalls.filter((c) => c.approvalId === "APP-B" || c.threadId === "t-b")).toHaveLength(0);

    // Retry path (persisted receipt for card A without threadDelivery, retrying with tampered B target) MUST NEVER resolve B
    const retryEnv = makeTmpKb("ff2-hardbind-retry-");
    fs.writeFileSync(path.join(retryEnv.kbDir, `晨报/${DAY}.md`), `# ${DAY}\n\n- ok`, "utf8");
    fs.writeFileSync(path.join(retryEnv.kbDir, `晨报/${DAY}.companion.json`), JSON.stringify(companion, null, 2), "utf8");
    fs.writeFileSync(
      path.join(retryEnv.kbDir, MORNING_DECISIONS_LEDGER_REL),
      JSON.stringify(
        {
          schemaVersion: 1,
          updatedAt: STAMP,
          receipts: {
            "dec-card-a": {
              decisionId: "dec-card-a",
              status: "authorized_once",
              resolution: "confirmed",
              optionId: "allow-a",
              decisionText: "仅允许本次推送",
              sourceThreadId: "t-a",
              decidedAt: STAMP,
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );
    const retryResolved: Array<{ threadId: string; approvalId: string }> = [];
    const retryCtx = {
      ...ctx,
      dir: retryEnv.root,
      memory: retryEnv.store,
      ledger: retryEnv.ledger,
      engine: {
        ...ctx.engine,
        resolve: (threadId: string, approvalId: string) => {
          retryResolved.push({ threadId, approvalId });
          return {};
        },
      },
    };
    let retryErrStatus: number | undefined;
    try {
      await handleMemoryModule(
        retryCtx as never,
        makeMemoryReq({
          source: "companion",
          reportDate: DAY,
          decisionId: "dec-card-a",
          optionId: "allow-a",
          kind: "authorize_once",
          decision: "仅允许本次推送",
          targetThreadId: "t-b",
          targetApprovalId: "APP-B",
        }),
      );
    } catch (err: unknown) {
      const e = err as { status?: number; statusCode?: number };
      retryErrStatus = e.status ?? e.statusCode;
      expect([400, 403, 409]).toContain(retryErrStatus);
    }
    expect(retryResolved.filter((c) => c.approvalId === "APP-B" || c.threadId === "t-b")).toHaveLength(0);
  });

  it("2.7 Astra R1-2.1: conditional/ambiguous typing & button inputs ('同意推送，周末发', '同意推送，拿到签字再发', '预算超标就拒绝', '不取消') all defer with 0 approve/reject calls, while clean allow/reject still work", async () => {
    const cases = [
      { id: "cond-weekend", text: "同意推送，周末发" },
      { id: "cond-signoff", text: "同意推送，拿到签字再发" },
      { id: "cond-budget", text: "预算超标就拒绝" },
      { id: "cond-nocancel", text: "不取消" },
    ] as const;

    for (const c of cases) {
      // Typing path (fresh ledger per case)
      const typeEnv = makeAuthorizeCardEnv("ff2-r1-21-type-");
      const typeRes = await handleMemoryModule(
        typeEnv.ctx as never,
        makeMemoryReq({
          source: "companion",
          reportDate: DAY,
          decisionId: "dec-opt-cond",
          kind: "authorize_once",
          decision: c.text,
        }),
      );
      expect(typeRes.decisionReceipt?.status).toBe("deferred");
      expect(typeRes.decisionReceipt?.userVerbatim).toBe(c.text);
      expect(typeEnv.resolvedCalls).toHaveLength(0);

      // Same-text button path (fresh ledger per case)
      const btnEnv = makeAuthorizeCardEnv("ff2-r1-21-btn-", [
        { optionId: c.id, label: c.text, decisionText: c.text, kind: "authorize_once" },
      ]);
      const btnRes = await handleMemoryModule(
        btnEnv.ctx as never,
        makeMemoryReq({
          source: "companion",
          reportDate: DAY,
          decisionId: "dec-opt-cond",
          optionId: c.id,
          kind: "authorize_once",
          decision: c.text,
        }),
      );
      expect(btnRes.decisionReceipt?.status).toBe("deferred");
      expect(btnRes.decisionReceipt?.userVerbatim).toBe(c.text);
      expect(btnEnv.resolvedCalls).toHaveLength(0);
    }

    // [旧预期：无 resolution 字段的 "仅允许本次推送" 按钮 authorized_once → 新预期：无显式 resolution 保守 deferred 且 0 次调用；显式 resolution: "confirmed" 按钮才 authorized_once → 依据：波次 2 口径 3A 取消中文自由文本猜授权/验收正则，仅认显式按钮/结构化 resolution]
    const allowEnv = makeAuthorizeCardEnv("ff2-r1-21-allow-");
    const allowRes = await handleMemoryModule(
      allowEnv.ctx as never,
      makeMemoryReq({ source: "companion", reportDate: DAY, decisionId: "dec-opt-cond", optionId: "allow-clean", kind: "authorize_once", decision: "仅允许本次推送" }),
    );
    expect(allowRes.decisionReceipt?.status).toBe("deferred");
    expect(allowEnv.resolvedCalls).toHaveLength(0);

    const allowConfirmedEnv = makeAuthorizeCardEnv("ff2-r1-21-allow-confirmed-", [
      { optionId: "allow-clean-confirmed", label: "仅允许本次推送", decisionText: "仅允许本次推送", kind: "authorize_once", resolution: "confirmed" },
    ]);
    const allowConfirmedRes = await handleMemoryModule(
      allowConfirmedEnv.ctx as never,
      makeMemoryReq({
        source: "companion",
        reportDate: DAY,
        decisionId: "dec-opt-cond",
        optionId: "allow-clean-confirmed",
        kind: "authorize_once",
        resolution: "confirmed",
        decision: "仅允许本次推送",
      }),
    );
    expect(allowConfirmedRes.decisionReceipt?.status).toBe("authorized_once");
    expect(allowConfirmedEnv.resolvedCalls).toEqual([["t-p01", "APP-P", { optionId: "1" }]]);

    const denyEnv = makeAuthorizeCardEnv("ff2-r1-21-deny-");
    const denyRes = await handleMemoryModule(
      denyEnv.ctx as never,
      makeMemoryReq({ source: "companion", reportDate: DAY, decisionId: "dec-opt-cond", kind: "authorize_once", decision: "拒绝" }),
    );
    expect(denyRes.decisionReceipt?.resolution).toBe("rejected");
    expect(denyEnv.resolvedCalls).toEqual([["t-p01", "APP-P", { optionId: "2" }]]);
  });

  it("2.8 Astra R1-2.2: same decisionId on a new day with different approval (t-b/APP-B) executes 0 allow calls on APP-B when rejecting (ignores stale undelivered t-a/APP-A authorized_once receipt)", async () => {
    const dayOld = "2026-12-15";
    const dayNew = "2026-12-16";
    const { root, kbDir, store, ledger } = makeTmpKb("ff2-r1-22-");

    // Prior day persisted receipt bound to t-a / APP-A (authorized_once, no threadDelivery)
    fs.writeFileSync(
      path.join(kbDir, MORNING_DECISIONS_LEDGER_REL),
      JSON.stringify(
        {
          schemaVersion: 1,
          updatedAt: `${dayOld}T08:00:00.000Z`,
          receipts: {
            "dec-reused-id": {
              decisionId: "dec-reused-id",
              status: "authorized_once",
              resolution: "confirmed",
              decisionText: "仅允许本次推送",
              sourceThreadId: "t-a",
              sourceApprovalId: "APP-A",
              decidedAt: `${dayOld}T08:05:00.000Z`,
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    // New day companion card reuses decisionId but binds t-b / APP-B
    const newCompanion = P.MorningCompanion.parse({
      schemaVersion: 1,
      date: dayNew,
      finalizedAt: `${dayNew}T08:00:00+08:00`,
      editorModel: "gpt-6.3-astra[high]",
      featuredDecisions: [
        {
          decisionId: "dec-reused-id",
          category: "authorize_once",
          title: "新一日代码推送授权",
          summary: "绑定新审批 APP-B",
          options: [
            { optionId: "allow-b", label: "仅允许本次推送", decisionText: "仅允许本次推送", kind: "authorize_once", resolution: "confirmed" },
            { optionId: "deny-b", label: "拒绝", decisionText: "拒绝", kind: "authorize_once", resolution: "rejected" },
          ],
          locator: { projectName: "项目乙", threadId: "t-b", approvalId: "APP-B" },
        },
      ],
      highlights: [],
      missingSources: [],
      projectBriefCount: 1,
    });
    fs.writeFileSync(path.join(kbDir, `晨报/${dayNew}.md`), `# ${dayNew}\n\n- ok`, "utf8");
    fs.writeFileSync(path.join(kbDir, `晨报/${dayNew}.companion.json`), JSON.stringify(newCompanion, null, 2), "utf8");

    const resolvedCalls: Array<{ threadId: string; approvalId: string; answer: P.ResolveApprovalRequest }> = [];
    const ctx = {
      dir: root,
      machine: { machineId: "local" },
      db: { thread: () => ({ archived: false }), projects: () => [] },
      store: { read: () => [] },
      memory: store,
      ledger,
      publishMemory: vi.fn(),
      engine: {
        pendingQuestion: () => null,
        answerQuestion: vi.fn(),
        pending: (tid?: string) =>
          tid === "t-b"
            ? [
                P.PendingApproval.parse({
                  approvalId: "APP-B",
                  threadId: "t-b",
                  createdAt: STAMP,
                  title: "Push B",
                  kind: "exec",
                  rawInput: {},
                  options: [
                    { optionId: "1", name: "Allow B", kind: "allow_once" },
                    { optionId: "2", name: "Reject B", kind: "reject_once" },
                  ],
                }),
              ]
            : [],
        resolve: (threadId: string, approvalId: string, answer: P.ResolveApprovalRequest) => {
          resolvedCalls.push({ threadId, approvalId, answer });
          return {};
        },
      },
      nodeConfigs: () => [],
      nodeStatus: async () => ({ localNodeId: "local", nodes: [] }),
    };

    const res = await handleMemoryModule(
      ctx as never,
      makeMemoryReq({
        source: "companion",
        reportDate: dayNew,
        decisionId: "dec-reused-id",
        kind: "authorize_once",
        decision: "拒绝",
      }),
    );
    expect(res.decisionReceipt?.resolution).toBe("rejected");
    expect(resolvedCalls.filter((c) => c.approvalId === "APP-B" && c.answer.optionId === "1")).toHaveLength(0);
    expect(resolvedCalls).toEqual([{ threadId: "t-b", approvalId: "APP-B", answer: { optionId: "2" } }]);
  });

  it("2.9 Astra R1-2.3: real 0.3.8 read-parse-writeback roundtrip on decisions.companion.json preserves deferred note, cooldown, sourceApprovalId hard-binding, and legacy+new receipts 100%", async () => {
    const env = makeAuthorizeCardEnv("ff2-r1-23-");
    const deferredId = hashContent(JSON.stringify(["社交棋", "测试分支推送单次授权"]));
    const companionWithSecondCard = P.MorningCompanion.parse({
      schemaVersion: 1,
      date: DAY,
      finalizedAt: `${DAY}T08:00:00+08:00`,
      editorModel: "gpt-6.3-astra[high]",
      featuredDecisions: [
        {
          decisionId: "dec-opt-cond",
          overviewDecisionId: deferredId,
          category: "authorize_once",
          title: "测试分支推送单次授权",
          summary: "推送授权",
          options: [{ optionId: "allow-clean", label: "仅允许本次推送", decisionText: "仅允许本次推送", kind: "authorize_once", resolution: "confirmed" }],
          locator: { projectName: "社交棋", threadId: "t-p01", approvalId: "APP-P" },
        },
        {
          decisionId: "dec-auth-a",
          category: "authorize_once",
          title: "已授权审批A",
          summary: "绑定 APP-A",
          options: [{ optionId: "allow-a", label: "仅允许本次推送", decisionText: "仅允许本次推送", kind: "authorize_once", resolution: "confirmed" }],
          locator: { projectName: "社交棋", threadId: "t-a", approvalId: "APP-A" },
        },
      ],
      highlights: [],
      missingSources: [],
      projectBriefCount: 2,
    });
    fs.writeFileSync(path.join(env.kbDir, `晨报/${DAY}.companion.json`), JSON.stringify(companionWithSecondCard, null, 2), "utf8");

    // Step 1: Write 1 deferred progress (falls into standalone decisions.deferred.json) + 1 formal authorized_once receipt with sourceApprovalId
    const defRes = await handleMemoryModule(
      env.ctx as never,
      makeMemoryReq({
        source: "companion",
        reportDate: DAY,
        decisionId: "dec-opt-cond",
        kind: "authorize_once",
        decision: SCREENSHOT_VERBATIM,
      }),
    );
    expect(defRes.decisionReceipt?.status).toBe("deferred");
    expect(env.store.readOptional(MORNING_DECISIONS_DEFERRED_REL)).toContain(SCREENSHOT_VERBATIM);

    const authSvc = new MorningService(env.store, env.ledger);
    const formalA = authSvc.decide(
      P.MorningDecideRequest.parse({
        source: "companion",
        reportDate: DAY,
        decisionId: "dec-auth-a",
        optionId: "allow-a",
        kind: "authorize_once",
        decision: "仅允许本次推送",
      }),
    );
    expect(formalA.decisionReceipt?.status).toBe("authorized_once");

    // Step 2: Simulate real 0.3.8 strict 5-status parse + add 1 legacy decision + write back overwriting decisions.companion.json
    const Strict038Receipt = z.object({
      decisionId: z.string(),
      status: z.enum(["decided", "authorized_once", "artifact_accepted", "artifact_rejected", "revoked"]),
      decisionText: z.string(),
      decidedAt: z.string(),
      sourceThreadId: z.string().optional(),
      resolution: z.enum(["confirmed", "rejected"]).optional(),
      optionId: z.string().optional(),
    });
    const Legacy038Doc = z.object({
      schemaVersion: z.literal(1),
      updatedAt: z.string(),
      receipts: z.record(z.string(), Strict038Receipt),
    });
    const rawBefore = env.store.readOptional(MORNING_DECISIONS_LEDGER_REL)!;
    const strippedBy038 = Legacy038Doc.parse(JSON.parse(rawBefore));
    strippedBy038.receipts["legacy-038-decision"] = {
      decisionId: "legacy-038-decision",
      status: "decided",
      decisionText: "旧版写入决定",
      decidedAt: STAMP,
    };
    strippedBy038.updatedAt = new Date().toISOString();
    fs.writeFileSync(path.join(env.kbDir, MORNING_DECISIONS_LEDGER_REL), JSON.stringify(strippedBy038, null, 2) + "\n", "utf8");

    // Step 3: New version reads back -> deferred note, cooldown, historical+legacy receipts, AND cross-card hard binding all intact!
    const mergedReceipts = resolveReportDecisionReceipts(env.store, companionWithSecondCard);
    expect(mergedReceipts["dec-opt-cond"]?.status).toBe("deferred");
    expect(mergedReceipts["dec-opt-cond"]?.userVerbatim).toBe(SCREENSHOT_VERBATIM);
    expect(mergedReceipts["dec-auth-a"]?.status).toBe("authorized_once");
    expect(mergedReceipts["legacy-038-decision"]?.decisionText).toBe("旧版写入决定");

    const snoozeSets = readAnsweredAndSnoozedSets({ dir: env.root, memory: env.store }, Date.now() + 60_000);
    expect(snoozeSets.snoozedIds.has("dec-opt-cond")).toBe(true);

    const bCalls: unknown[] = [];
    const tamperCtx = {
      ...env.ctx,
      engine: {
        ...env.ctx.engine,
        pending: (tid?: string) =>
          tid === "t-b"
            ? [
                P.PendingApproval.parse({
                  approvalId: "APP-B",
                  threadId: "t-b",
                  createdAt: STAMP,
                  title: "Push B",
                  kind: "exec",
                  rawInput: {},
                  options: [{ optionId: "1", name: "Allow B", kind: "allow_once" }],
                }),
              ]
            : [],
        resolve: (tid: string, appId: string) => {
          bCalls.push([tid, appId]);
          return {};
        },
      },
    };
    try {
      await handleMemoryModule(
        tamperCtx as never,
        makeMemoryReq({
          source: "companion",
          reportDate: DAY,
          decisionId: "dec-auth-a",
          optionId: "allow-a",
          kind: "authorize_once",
          decision: "仅允许本次推送",
          targetThreadId: "t-b",
          targetApprovalId: "APP-B",
        }),
      );
    } catch (err: unknown) {
      const status = (err as { status?: number; statusCode?: number })?.status ?? (err as { statusCode?: number })?.statusCode;
      expect([400, 403, 409]).toContain(status);
    }
    expect(bCalls).toHaveLength(0);
  });

  it("2.10 Astra R1-2.4: deferring project A's subQuestionId='q1' suppresses only project A during cooldown without suppressing project B's 'q1', then restores project A after cooldown", async () => {
    const { root, kbDir, store, ledger } = makeTmpKb("ff2-r1-24-");
    const rawCompanion: Record<string, unknown> = {
      schemaVersion: 1,
      date: DAY,
      finalizedAt: `${DAY}T08:00:00+08:00`,
      editorModel: "gpt-6.3-astra[high]",
      featuredDecisions: [
        {
          decisionId: "dec-a-q1",
          subQuestionId: "q1",
          subQuestionClause: "发布节奏",
          category: "direction",
          title: "项目甲发布节奏",
          summary: "项目甲 q1",
          options: [{ optionId: "a1", label: "先内测", decisionText: "先内测", kind: "decide" }],
          locator: { projectName: "项目甲" },
        },
        {
          decisionId: "dec-b-q1",
          subQuestionId: "q1",
          subQuestionClause: "发布节奏",
          category: "direction",
          title: "项目乙发布节奏",
          summary: "项目乙 q1",
          options: [{ optionId: "b1", label: "先内测", decisionText: "先内测", kind: "decide" }],
          locator: { projectName: "项目乙" },
        },
      ],
      highlights: [],
      missingSources: [],
      projectBriefCount: 2,
    };
    fs.writeFileSync(path.join(kbDir, `晨报/${DAY}.md`), `# ${DAY}\n\n- ok`, "utf8");
    fs.writeFileSync(path.join(kbDir, `晨报/${DAY}.companion.json`), JSON.stringify(rawCompanion, null, 2), "utf8");

    const svc = new MorningService(store, ledger);
    const deferred = svc.decide(
      P.MorningDecideRequest.parse({
        source: "companion",
        reportDate: DAY,
        decisionId: "dec-a-q1",
        decision: SCREENSHOT_VERBATIM,
      }),
    );
    expect(deferred.decisionReceipt?.status).toBe("deferred");

    const nowMs = Date.now();
    const during = readAnsweredAndSnoozedSets({ dir: root, memory: store }, nowMs + 60_000);
    const filteredDuring = sanitizeAndBuildCompanion({
      rawCompanion,
      day: DAY,
      nowIso: STAMP,
      missingSources: [],
      briefCount: 2,
      answeredIds: during.answeredIds,
      snoozedIds: during.snoozedIds,
      subIdOwners: during.subIdOwners,
    });
    expect(filteredDuring.featuredDecisions.map((d) => d.decisionId)).toEqual(["dec-b-q1"]);

    const after = readAnsweredAndSnoozedSets({ dir: root, memory: store }, nowMs + 14 * 24 * 60 * 60 * 1000);
    const filteredAfter = sanitizeAndBuildCompanion({
      rawCompanion,
      day: DAY,
      nowIso: STAMP,
      missingSources: [],
      briefCount: 2,
      answeredIds: after.answeredIds,
      snoozedIds: after.snoozedIds,
      subIdOwners: after.subIdOwners,
    });
    expect(filteredAfter.featuredDecisions.map((d) => d.decisionId)).toEqual(["dec-a-q1", "dec-b-q1"]);
  });

  it("2.11 Astra R1-2.5: MorningStageItem does not pre-open high-risk confirm and shows error (not high-risk confirm) on non-high-risk 409 conflict", async () => {
    // [旧预期：MorningDecisionCard 点击条件选项不预弹确认框，非高危 409 冲突展示错误而非高危确认框 → 新预期：v0.3.25 升级为 MorningStageItem + 行内自然语言批注走 instructMorningItem，保留同样不预弹高危确认框与非高危 409 仅报错误不误弹高危确认条的不变量 → 依据：v0.3.25 晨报重构]
    const win = new Window({ url: "http://localhost/" });
    const prevGlobals = {
      window: globalThis.window,
      document: globalThis.document,
      HTMLElement: globalThis.HTMLElement,
      HTMLButtonElement: globalThis.HTMLButtonElement,
      HTMLTextAreaElement: globalThis.HTMLTextAreaElement,
      Node: globalThis.Node,
      Event: globalThis.Event,
      IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
    };
    Object.assign(globalThis, {
      window: win,
      document: win.document,
      HTMLElement: win.HTMLElement,
      HTMLButtonElement: win.HTMLButtonElement,
      HTMLTextAreaElement: win.HTMLTextAreaElement,
      Node: win.Node,
      Event: win.Event,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    const host = win.document.createElement("div");
    win.document.body.appendChild(host);
    const root = createRoot(host as unknown as Element);
    onTestFinished(async () => {
      await act(async () => { root.unmount(); });
      win.close();
      Object.assign(globalThis, prevGlobals);
    });

    const instructSpy = vi
      .spyOn(workbenchStore, "instructMorningItem")
      .mockResolvedValueOnce({
        decisionId: "dec-hr-ui",
        changeId: "chg-1",
        auditId: "aud-1",
        routedAction: "defer",
        routedSummary: "已暂缓",
        receipt: { auditId: "aud-1", action: "instruct_morning_item", summary: "ok", undoable: false },
        decisionReceipt: {
          decisionId: "dec-hr-ui",
          status: "deferred",
          resolution: "deferred",
          decisionText: "同意推送，周末发",
          ownerVerbatim: "同意推送，周末发",
          decidedAt: STAMP,
        },
      } as never)
      .mockRejectedValueOnce(new RemoteHttpError(409, "审批目标与卡片绑定不一致"));
    onTestFinished(() => instructSpy.mockRestore());

    const decision = P.MorningCompanionDecision.parse({
      decisionId: "dec-hr-ui",
      category: "authorize_once",
      title: "高风险推送授权",
      summary: "测试高风险确认框边界",
      options: [],
      locator: { projectName: "社交棋", threadId: "t-a", approvalId: "APP-A" },
    });
    const entry: MorningStageEntry = {
      num: 1,
      decisionId: decision.decisionId,
      tier: "p2",
      source: "companion",
      projectName: "社交棋",
      projectCardPath: null,
      tagText: "社交棋 · 单次授权",
      title: decision.title,
      body: decision.summary,
      advice: "建议确认后执行",
      predictedInstruction: "同意推送，周末发",
      extraLink: null,
      evidence: [],
      decision,
    };

    await act(async () => {
      root.render(
        h(MorningStageItem, {
          reportNodeId: "local",
          reportDate: DAY,
          entry,
          isAnnotating: true,
          onToggleAnnotator: vi.fn(),
          onCloseAnnotator: vi.fn(),
          onSettled: vi.fn(),
        }),
      );
    });

    // 1) Submitting conditional text MUST NOT pre-open high-risk confirm dialog; submits directly
    const submitBtn = win.document.querySelector('[data-testid="morning-predict-submit-btn"]') as unknown as HTMLButtonElement;
    expect(submitBtn).toBeTruthy();
    await act(async () => {
      submitBtn.click();
    });
    expect(win.document.querySelector('[data-testid="morning-high-risk-confirm"]')).toBeNull();
    expect(instructSpy).toHaveBeenCalledTimes(1);

    // 2) Submitting when backend returns non-high-risk 409 MUST show error text and NEVER open high-risk confirm dialog
    await act(async () => {
      submitBtn.click();
    });
    expect(win.document.querySelector('[data-testid="morning-high-risk-confirm"]')).toBeNull();
    expect(host.textContent).toContain("审批目标与卡片绑定不一致");
  });
});
