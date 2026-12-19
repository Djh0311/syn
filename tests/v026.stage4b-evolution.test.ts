import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { startKernel } from "../src/kernel/server";
import { RemoteKernelClient } from "../src/shared/remoteClient";
import { EvolutionBriefService } from "../src/kernel/evolution/briefService";
import {
  EvolutionAlertDedupeStore,
  formatEvolutionFeishuSummary,
} from "../src/kernel/alerts/alertStateStore";
import {
  EVOLUTION_FEISHU_MAX_CHARS,
  EVOLUTION_PERIODIC_INTERVAL_MS,
  MAX_EVOLUTION_BRIEF_ITEMS,
  parseInboxDeepLink,
} from "../src/shared/evolutionProtocol";

function makeTempDir(prefix: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("v026 Stage 4b Evolution Engine & Alert Dedupe (4b-1..4b-3)", () => {
  test("4b-1: EvolutionBriefService hard caps items <= 5, honors 3-day periodic cadence, and reports '证据不足' honestly when evidence is empty", async () => {
    const dataDir = makeTempDir("v026-4b1-brief-");
    let nowMs = Date.parse("2026-12-05T08:00:00.000Z");
    const svc = new EvolutionBriefService(dataDir, undefined, () => new Date(nowMs));

    expect(svc.isPeriodicDue()).toBe(true);

    // Empty evidence -> must honestly report 证据不足 rather than fabricate items
    const emptyBrief = await svc.generateBrief({
      trigger: "periodic_3d",
      triggerReason: "每 3 天定期推演",
      sendFeishu: false,
      evidenceItems: [],
    });
    expect(emptyBrief.insufficientEvidence).toBe(true);
    expect(emptyBrief.items).toHaveLength(0);
    expect(emptyBrief.summary).toContain("证据不足");
    expect(emptyBrief.evidenceNote).toContain("证据不足");
    // B3: briefId always contains letter prefix 'b' before hex suffix -> mathematically immune to 16-digit Luhn redaction
    expect(emptyBrief.briefId).toMatch(/^eb-\d{8}-b[0-9a-f]{7}$/);
    expect(emptyBrief.inboxLink).toBe(`syn://inbox?brief=${encodeURIComponent(emptyBrief.briefId)}`);
    const feishuBriefSummary = formatEvolutionFeishuSummary({
      prefix: emptyBrief.title,
      body: emptyBrief.summary,
      inboxLink: emptyBrief.inboxLink,
    });
    expect(feishuBriefSummary.endsWith(emptyBrief.inboxLink)).toBe(true);
    expect(feishuBriefSummary.length).toBeLessThanOrEqual(EVOLUTION_FEISHU_MAX_CHARS);

    // Immediately after periodic brief, 3-day periodic cadence is NOT due yet
    expect(svc.isPeriodicDue(new Date(nowMs + 24 * 60 * 60 * 1000))).toBe(false);
    expect(svc.isPeriodicDue(new Date(nowMs + EVOLUTION_PERIODIC_INTERVAL_MS))).toBe(true);

    // Feed 9 evidence items (including duplicate titles & different priorities) -> hard capped at 5, P0 first
    const manyItems = Array.from({ length: 9 }, (_, i) => ({
      title: i === 8 ? "优化重试策略 #1" : `优化重试策略 #${i + 1}`,
      rationale: `证据支撑说明第 ${i + 1} 条，含真实回溯线索`,
      evidence: [`evidence:log:${i + 1}`],
      priority: (i === 5 || i === 6 ? "p0" : i % 2 === 0 ? "p1" : "p2") as "p0" | "p1" | "p2",
      suggestedAction: `执行动作 ${i + 1}`,
    }));
    const fullBrief = await svc.generateBrief({
      trigger: "event",
      triggerReason: "重大事件触发演进复盘",
      maxItems: 5,
      sendFeishu: false,
      evidenceItems: manyItems,
    });
    expect(fullBrief.insufficientEvidence).toBe(false);
    expect(fullBrief.items).toHaveLength(MAX_EVOLUTION_BRIEF_ITEMS);
    expect(fullBrief.items[0].priority).toBe("p0");
    expect(fullBrief.items[1].priority).toBe("p0");
    for (const item of fullBrief.items) {
      expect(item.evidence.length).toBeGreaterThan(0);
    }

    const listed = svc.listBriefs();
    expect(listed.briefs).toHaveLength(2);
    expect(listed.periodDays).toBe(3);
    expect(listed.maxItems).toBe(5);
    expect(listed.lastPeriodicAt).toBe("2026-12-05T08:00:00.000Z");
    expect(listed.nextPeriodicDueAt).toBe("2026-12-08T08:00:00.000Z");
  });

  test("4b-2: Same-day billing redline + renewal red alert correlate and push ONLY ONCE; state stays in modules/evolution/alert-dedupe.json", async () => {
    const dataDir = makeTempDir("v026-4b2-dedupe-");
    const sentFeishuPayloads: string[] = [];
    const mockFetch: typeof fetch = (async (_url, init) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { content?: { text?: string } };
      sentFeishuPayloads.push(parsed.content?.text ?? "");
      return new Response(JSON.stringify({ code: 0 }), { status: 200 });
    }) as typeof fetch;

    const store = new EvolutionAlertDedupeStore(dataDir, mockFetch);
    const webhook = { webhookUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/test-4b2" };
    const day1 = new Date("2026-12-05T09:00:00.000Z");

    // 1. Billing redline triggers first -> emits + sends 1 Feishu message <= 120 chars
    const billingRes = await store.evaluateAndNotify(
      {
        category: "billing",
        entityId: "codex-team-1",
        title: "Codex 月消费触及红线 92%",
        summary: "本月已用额度达到预算红线，请核查大额调用并评估切换路由。",
        severity: "critical",
        sendFeishu: true,
      },
      { now: day1, feishuWebhook: webhook },
    );
    expect(billingRes.emitted).toBe(true);
    expect(billingRes.suppressed).toBe(false);
    expect(billingRes.feishuDispatched).toBe(true);
    expect(sentFeishuPayloads).toHaveLength(1);
    expect(Array.from(sentFeishuPayloads[0]).length).toBeLessThanOrEqual(EVOLUTION_FEISHU_MAX_CHARS);
    expect(sentFeishuPayloads[0].length).toBeLessThanOrEqual(EVOLUTION_FEISHU_MAX_CHARS);
    expect(billingRes.record.alertId).toMatch(/^ea-[0-9a-f]{12}$/);
    expect(sentFeishuPayloads[0]).toContain(`syn://inbox?alert=${billingRes.record.alertId}`);

    // 2. Renewal critical alert on the SAME day -> correlated under cost_redline:2026-12-05 -> SUPPRESSED (0 extra Feishu push!)
    const renewalRes = await store.evaluateAndNotify(
      {
        category: "renewal",
        entityId: "cursor-pro-annual",
        title: "Cursor Pro 2 天后到期红灯",
        summary: "即将扣款 USD 200，需要尽快确认续费或取消。",
        severity: "critical",
        sendFeishu: true,
      },
      { now: new Date("2026-12-05T11:30:00.000Z"), feishuWebhook: webhook },
    );
    expect(renewalRes.emitted).toBe(false);
    expect(renewalRes.suppressed).toBe(true);
    expect(renewalRes.reason).toBe("suppressed_same_day_cost_redline");
    expect(renewalRes.feishuDispatched).toBe(false);
    expect(renewalRes.record.correlatedCategories).toEqual(expect.arrayContaining(["billing", "renewal"]));
    expect(renewalRes.record.suppressedCount).toBe(1);
    expect(sentFeishuPayloads).toHaveLength(1);

    // 3. phone_share on same day emits once, then dedupes exact same-day duplicate
    const share1 = await store.evaluateAndNotify(
      {
        category: "phone_share",
        entityId: "clip-42",
        title: "精选素材待沉淀：架构评审录音",
        summary: "手机端分享了 1 条精选语音摘要，可一键转讨论。",
        severity: "info",
        sendFeishu: true,
      },
      { now: day1, feishuWebhook: webhook },
    );
    expect(share1.emitted).toBe(true);
    expect(sentFeishuPayloads).toHaveLength(2);

    const share2 = await store.evaluateAndNotify(
      {
        category: "phone_share",
        entityId: "clip-42",
        title: "精选素材待沉淀：架构评审录音",
        summary: "重复上报",
        severity: "info",
        sendFeishu: true,
      },
      { now: new Date("2026-12-05T14:00:00.000Z"), feishuWebhook: webhook },
    );
    expect(share2.emitted).toBe(false);
    expect(share2.reason).toBe("suppressed_same_day_duplicate");
    expect(sentFeishuPayloads).toHaveLength(2);

    // 4. Next day -> billing redline can emit again cleanly
    const nextDay = await store.evaluateAndNotify(
      {
        category: "billing",
        entityId: "codex-team-1",
        title: "Codex 次日仍处红线",
        summary: "次日复核仍超红线。",
        severity: "critical",
        sendFeishu: true,
      },
      { now: new Date("2026-12-06T09:00:00.000Z"), feishuWebhook: webhook },
    );
    expect(nextDay.emitted).toBe(true);
    expect(sentFeishuPayloads).toHaveLength(3);

    // Verify isolation: alert-dedupe.json written inside modules/evolution/, NOT modules/ops/alerts-state.json
    expect(fs.existsSync(path.join(dataDir, "modules", "evolution", "alert-dedupe.json"))).toBe(true);
    expect(fs.existsSync(path.join(dataDir, "modules", "ops", "alerts-state.json"))).toBe(false);
  });

  test("4b-2b (MF-1 & MF-3): Asia/Shanghai 08:00 CST boundary merges billing+renewal warning, transient Feishu outage backfills once, and Chinese/secret/Luhn entityIds keep intact <=120-char links", async () => {
    const dataDir = makeTempDir("v026-4b2-mf13-");
    const sentPayloads: string[] = [];
    let failNext = true;
    const flakyFetch: typeof fetch = (async (_url, init) => {
      if (failNext) {
        failNext = false;
        throw new Error("simulated transient feishu timeout");
      }
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { content?: { text?: string } };
      sentPayloads.push(parsed.content?.text ?? "");
      return new Response(JSON.stringify({ code: 0 }), { status: 200 });
    }) as typeof fetch;

    const store = new EvolutionAlertDedupeStore(dataDir, flakyFetch);
    const webhook = { webhookUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/test-mf3" };

    // 07:30 CST (2026-12-04T23:30Z) billing alert fails network -> inbox persisted, feishuSent=false
    const r1 = await store.evaluateAndNotify(
      {
        category: "billing",
        entityId: "main-billing",
        title: "早间计费红线",
        summary: "已触及预算红线",
        severity: "critical",
        sendFeishu: true,
      },
      { now: new Date("2026-12-04T23:30:00.000Z"), feishuWebhook: webhook },
    );
    expect(r1.record.day).toBe("2026-12-05");
    expect(r1.feishuDispatched).toBe(false);
    expect(r1.record.feishuSent).toBe(false);

    // 08:05 CST (2026-12-05T00:05Z) SAME Shanghai calendar day renewal warning -> correlates AND backfills single Feishu push
    const r2 = await store.evaluateAndNotify(
      {
        category: "renewal",
        entityId: "cursor-annual",
        title: "续费即将到期",
        summary: "2 天后自动扣款",
        severity: "warning",
        sendFeishu: true,
      },
      { now: new Date("2026-12-05T00:05:00.000Z"), feishuWebhook: webhook },
    );
    expect(r2.record.day).toBe("2026-12-05");
    expect(r2.reason).toBe("suppressed_same_day_cost_redline");
    expect(r2.feishuDispatched).toBe(true);
    expect(r2.record.feishuSent).toBe(true);
    expect(sentPayloads).toHaveLength(1);

    // Third trigger on same Shanghai day -> strictly suppressed (0 extra Feishu pushes)
    const r3 = await store.evaluateAndNotify(
      {
        category: "renewal",
        entityId: "devin-annual",
        title: "又一条续费红灯",
        summary: "同日重复触发",
        severity: "critical",
        sendFeishu: true,
      },
      { now: new Date("2026-12-05T04:00:00.000Z"), feishuWebhook: webhook },
    );
    expect(r3.feishuDispatched).toBe(false);
    expect(sentPayloads).toHaveLength(1);

    // MF-1: Chinese long entityId, -secret entityId, and Luhn 16-digit entityId all yield compact <=33 char ASCII links
    for (const trickyEntity of [
      "架构评审录音分享测试超长中文标识符一二三四五六七八九十",
      "prod-jwt-secret",
      "clip-1234567812345670",
    ]) {
      const res = await store.evaluateAndNotify(
        {
          category: "phone_share",
          entityId: trickyEntity,
          title: "手机端分享了超长标题精选素材用于检验一百二十字上限截断逻辑",
          summary: "包含非常长的说明文案与敏感内容测试，确保深链绝对不会被截断也不会被二次脱敏篡改。",
          severity: "info",
          sendFeishu: true,
        },
        { now: new Date("2026-12-05T06:00:00.000Z"), feishuWebhook: webhook },
      );
      expect(res.feishuDispatched).toBe(true);
      expect(res.record.alertId).toMatch(/^ea-[0-9a-f]{12}$/);
      const payload = sentPayloads[sentPayloads.length - 1];
      expect(Array.from(payload).length).toBeLessThanOrEqual(EVOLUTION_FEISHU_MAX_CHARS);
      expect(payload.length).toBeLessThanOrEqual(EVOLUTION_FEISHU_MAX_CHARS);
      expect(payload.endsWith(`syn://inbox?alert=${res.record.alertId}`)).toBe(true);
      expect(payload).not.toContain("[REDACTED]");
    }
  });

  test("4b-1b (MF-5): Corrupted briefs.json / state.json / alert-dedupe.json quarantine & self-heal without throwing", async () => {
    const dataDir = makeTempDir("v026-4b-corrupt-");
    const evoDir = path.join(dataDir, "modules", "evolution");
    fs.mkdirSync(evoDir, { recursive: true });
    fs.writeFileSync(path.join(evoDir, "briefs.json"), "{broken json", "utf8");
    fs.writeFileSync(path.join(evoDir, "state.json"), JSON.stringify({ version: 1, lastPeriodicAt: "not-a-date" }), "utf8");
    fs.writeFileSync(path.join(evoDir, "alert-dedupe.json"), "{bad", "utf8");

    const briefSvc = new EvolutionBriefService(dataDir);
    const listed = briefSvc.listBriefs();
    expect(listed.briefs).toEqual([]);
    expect(listed.lastPeriodicAt).toBeNull();
    expect(listed.nextPeriodicDueAt).toBeNull();
    expect(fs.readdirSync(evoDir).some((f) => f.startsWith("briefs.json.corrupt-"))).toBe(true);

    const alertStore = new EvolutionAlertDedupeStore(dataDir);
    expect(alertStore.list()).toEqual([]);
    expect(fs.readdirSync(evoDir).some((f) => f.startsWith("alert-dedupe.json.corrupt-"))).toBe(true);

    // Concurrent generatePeriodicIfDue produces only 1 periodic brief
    const [b1, b2] = await Promise.all([
      briefSvc.generatePeriodicIfDue({ now: new Date("2026-12-05T08:00:00.000Z") }),
      briefSvc.generatePeriodicIfDue({ now: new Date("2026-12-05T08:00:00.000Z") }),
    ]);
    expect([b1, b2].filter(Boolean)).toHaveLength(1);
  });

  test("4b-3a: formatEvolutionFeishuSummary strictly caps <= 120 chars AFTER redaction while keeping full inbox link intact", () => {
    const link = "syn://inbox?brief=eb-20261205-deadbeef";
    const summary = formatEvolutionFeishuSummary({
      prefix: "3日项目演进简报 · 超长项目名称测试边界",
      body:
        "包含超长正文与敏感令牌 sk-ant-secret1234567890abcdef 以及更多非常非常非常非常非常非常非常非常非常非常非常长的分析说明用于测试 120 字硬截断与完整直达链接保留。",
      inboxLink: link,
      webhookUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/secret-hook-token",
    });
    expect(Array.from(summary).length).toBeLessThanOrEqual(EVOLUTION_FEISHU_MAX_CHARS);
    expect(summary.length).toBeLessThanOrEqual(EVOLUTION_FEISHU_MAX_CHARS);
    expect(summary.endsWith(link)).toBe(true);
    expect(summary).not.toContain("sk-ant-secret");
    expect(summary).not.toContain("secret-hook-token");

    // Deep link parser handles syn://inbox, #inbox, and ?view=inbox formats
    expect(parseInboxDeepLink(link)).toEqual({
      isInbox: true,
      briefId: "eb-20261205-deadbeef",
      alertKey: undefined,
      itemId: undefined,
    });
    expect(parseInboxDeepLink("#inbox?brief=eb-123&item=i-1")).toEqual({
      isInbox: true,
      briefId: "eb-123",
      alertKey: undefined,
      itemId: "i-1",
    });
    expect(parseInboxDeepLink("http://localhost:5173/?view=inbox&alert=cost_redline%3A2026-12-05#other")).toEqual({
      isInbox: true,
      briefId: undefined,
      alertKey: "cost_redline:2026-12-05",
      itemId: undefined,
    });
    // MF-2: Trailing-slash and triple-slash syn:// variants + Electron protocol registration contract
    expect(parseInboxDeepLink("syn://inbox/?brief=eb-trail")).toEqual({
      isInbox: true,
      briefId: "eb-trail",
      alertKey: undefined,
      itemId: undefined,
    });
    expect(parseInboxDeepLink("syn:///inbox?alert=ea-1234567890ab")).toEqual({
      isInbox: true,
      briefId: undefined,
      alertKey: "ea-1234567890ab",
      itemId: undefined,
    });
    expect(parseInboxDeepLink("#/inbox?brief=eb-hash")).toEqual({
      isInbox: true,
      briefId: "eb-hash",
      alertKey: undefined,
      itemId: undefined,
    });
    const builderSrc = fs.readFileSync(path.resolve("build/electron-builder.config.mjs"), "utf8");
    expect(builderSrc).toContain('schemes: ["syn"]');
    const mainSrc = fs.readFileSync(path.resolve("src/main/main.ts"), "utf8");
    expect(mainSrc).toContain("app.requestSingleInstanceLock");
    expect(mainSrc).toContain('setAsDefaultProtocolClient("syn")');
    expect(mainSrc).toContain("syn:deep-link");
    const preloadSrc = fs.readFileSync(path.resolve("src/main/preload.ts"), "utf8");
    expect(preloadSrc).toContain("onDeepLink");
  });

  test("4b-3b: Real isolated kernel HTTP E2E — generate brief, list briefs, evaluate correlated alerts, and one-click idempotent discuss creates a real thread", async () => {
    const dataDir = makeTempDir("v026-4b-kernel-");
    const projectDir = makeTempDir("v026-4b-proj-");
    const prevProbe = process.env.SYN_V2_DISABLE_AUTO_PROBE;
    process.env.SYN_V2_DISABLE_AUTO_PROBE = "1";
    const kernel = await startKernel({
      port: 0,
      dataDir,
      host: "127.0.0.1",
      authToken: "test-token-stage4b",
      disableAutoMagpie: true,
      entries: [],
    });
    onTestFinished(async () => {
      if (prevProbe === undefined) delete process.env.SYN_V2_DISABLE_AUTO_PROBE;
      else process.env.SYN_V2_DISABLE_AUTO_PROBE = prevProbe;
      await kernel.dispose();
    });

    const client = new RemoteKernelClient(kernel.baseUrl, {
      token: "test-token-stage4b",
    });

    // Create a workspace project so one-click discuss can spawn a real thread
    const project = await client.createProject({ name: "EvolutionDemo", cwd: projectDir });

    // Generate an event brief with 6 items -> capped at 5
    const brief = await client.generateEvolutionBrief({
      trigger: "event",
      triggerReason: "阶段 4b 端到端实测",
      projectId: project.projectId,
      sendFeishu: false,
      evidenceItems: Array.from({ length: 6 }, (_, i) => ({
        title: `演进建议 ${i + 1}`,
        rationale: `基于实测日志 #${i + 1} 的改进依据`,
        evidence: [`trace:e2e:${i + 1}`],
        priority: i === 0 ? "p0" : "p1",
      })),
    });
    expect(brief.items).toHaveLength(5);
    expect(brief.insufficientEvidence).toBe(false);
    expect(brief.projectId).toBe(project.projectId);
    expect(brief.inboxLink).toContain(brief.briefId);

    const listed = await client.listEvolutionBriefs();
    expect(listed.briefs.some((b) => b.briefId === brief.briefId)).toBe(true);

    // Inbox notification created with dedupKey evolution:brief:<id>
    const notifsBefore = await client.listNotifications();
    const briefNotif = notifsBefore.find((n) => n.dedupKey === `evolution:brief:${brief.briefId}`);
    expect(briefNotif).toBeTruthy();
    expect(briefNotif?.resolved).toBe(false);

    // One-click discuss creates a real discussion thread and resolves the inbox notification
    const discussed1 = await client.discussEvolutionBrief(brief.briefId, { projectId: project.projectId });
    expect(discussed1.alreadyExisted).toBe(false);
    expect(discussed1.thread.projectId).toBe(project.projectId);
    expect(discussed1.thread.title).toContain("讨论：");
    expect(discussed1.brief.discussionThreadId).toBe(discussed1.thread.threadId);
    expect(discussed1.brief.status).toBe("discussed");

    // Second click is idempotent and returns the same thread without duplicating
    const discussed2 = await client.discussEvolutionBrief(brief.briefId, { projectId: project.projectId });
    expect(discussed2.alreadyExisted).toBe(true);
    expect(discussed2.thread.threadId).toBe(discussed1.thread.threadId);

    // Associated inbox notification is now resolved
    const notifsAfter = await client.listNotifications();
    const resolvedNotif = notifsAfter.find((n) => n.notificationId === briefNotif!.notificationId);
    expect(resolvedNotif?.resolved).toBe(true);

    // Alert evaluate API correlates same-day billing + renewal critical alerts
    const a1 = await client.evaluateEvolutionAlert({
      category: "billing",
      entityId: "acct-main",
      title: "主账号月账单超红线",
      summary: "已超 95% 预算红线",
      severity: "critical",
      day: "2026-12-05",
      sendFeishu: false,
    });
    expect(a1.emitted).toBe(true);
    const a2 = await client.evaluateEvolutionAlert({
      category: "renewal",
      entityId: "plan-pro",
      title: "年度订阅明日自动扣款",
      summary: "明日扣款红灯",
      severity: "critical",
      day: "2026-12-05",
      sendFeishu: false,
    });
    expect(a2.emitted).toBe(false);
    expect(a2.suppressed).toBe(true);
    expect(a2.reason).toBe("suppressed_same_day_cost_redline");

    const alertsResp = await client.listEvolutionAlerts();
    expect(alertsResp.alerts).toHaveLength(1);
    expect(alertsResp.storagePath).toContain(path.join("modules", "evolution", "alert-dedupe.json"));

    // MF-4: Idempotent alert discuss persists discussionThreadId & reuses same thread on repeat call
    const alertKey = a1.record.alertId!;
    const [ad1, ad2] = await Promise.all([
      client.discussEvolutionAlert({ alertKey }),
      client.discussEvolutionAlert({ alertKey }),
    ]);
    expect(ad1.thread.threadId).toBe(ad2.thread.threadId);
    expect(ad1.alert.discussionThreadId).toBe(ad1.thread.threadId);

    // MF-4: Archive brief resolves its notification and transitions status to archived
    const emptyBrief = await client.generateEvolutionBrief({
      trigger: "manual",
      sendFeishu: false,
      evidenceItems: [],
    });
    expect(emptyBrief.insufficientEvidence).toBe(true);
    const archived = await client.archiveEvolutionBrief(emptyBrief.briefId);
    expect(archived.status).toBe("archived");

    // MF-4: Deleted project fallback when discussing a brief without explicit projectId in body
    const tempProjDir = makeTempDir("v026-4b-tempproj-");
    const tempProj = await client.createProject({ name: "TempProj", cwd: tempProjDir });
    const orphanBrief = await client.generateEvolutionBrief({
      trigger: "manual",
      projectId: tempProj.projectId,
      sendFeishu: false,
      evidenceItems: [
        { title: "孤立项目建议", rationale: "验证项目删除后回退", evidence: ["ev:1"], priority: "p1" },
      ],
    });
    await client.deleteProject(tempProj.projectId);
    const fallbackDiscuss = await client.discussEvolutionBrief(orphanBrief.briefId);
    expect(fallbackDiscuss.thread.projectId).toBe(project.projectId);
  });
});
