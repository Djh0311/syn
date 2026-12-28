import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { startKernel } from "../src/kernel/server";
import { RemoteKernelClient } from "../src/shared/remoteClient";
import {
  EvolutionAlertDedupeStore,
  formatEvolutionFeishuSummary,
} from "../src/kernel/alerts/alertStateStore";
import {
  EVOLUTION_FEISHU_MAX_CHARS,
  parseInboxDeepLink,
} from "../src/shared/evolutionProtocol";

function makeTempDir(prefix: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("v026 Stage 4b Evolution Engine & Alert Dedupe (4b-1..4b-3)", () => {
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

  test("4b-1b: quarantine corrupted alert-dedupe.json", () => {
    const dataDir = makeTempDir("v026-4b-corrupt-");
    const evoDir = path.join(dataDir, "modules", "evolution");
    fs.mkdirSync(evoDir, { recursive: true });
    fs.writeFileSync(path.join(evoDir, "alert-dedupe.json"), "{bad", "utf8");

    const alertStore = new EvolutionAlertDedupeStore(dataDir);
    expect(alertStore.list()).toEqual([]);
    expect(fs.readdirSync(evoDir).some((f) => f.startsWith("alert-dedupe.json.corrupt-"))).toBe(true);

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

  test("4b-3b: isolated kernel correlates alerts and reuses discussion threads", async () => {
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
    await client.createProject({ name: "EvolutionDemo", cwd: projectDir });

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

  });
});
