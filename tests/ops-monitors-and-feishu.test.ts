import { it, expect, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHmac } from "node:crypto";
import {
  getMonitoringSummary,
  getKomariProbe,
  clearKomariProbeCache,
  collectOpsAlerts,
  dispatchFeishuAlerts,
  feishuConfiguration,
} from "../src/kernel/ops";
const now = new Date("2026-11-24T12:00:00Z");
it("只发 GET，映射节点资源、心跳和未解决问题", async () => {
  const fetcher = vi.fn(async (url: RequestInfo | URL, opts?: RequestInit) => {
    expect(opts?.method).toBe("GET");
    switch (new URL(String(url)).pathname) {
      case "/api/nodes":
        return Response.json({
          data: [
            { uuid: "one", name: "Mac", mem_total: 64, disk_total: 100, traffic_limit: 200 },
            { uuid: "two", name: "WSL" },
          ],
        });
      case "/api/recent/one":
        return Response.json({
          data: [{ updated_at: now.toISOString(), cpu: 42, ram: 16, disk: 85, totalUp: 100, totalDown: 70 }],
        });
      case "/api/recent/two":
        return Response.json({ data: [{ updated_at: "2026-11-24T11:54:59Z" }] });
      case "/api/status-page/syn":
        return Response.json({ publicGroupList: [{ monitorList: [{ id: 3, name: "web" }] }] });
      case "/api/status-page/heartbeat/syn":
        return Response.json({ heartbeatList: { 3: [{ status: 1 }] } });
      case "/api/0/organizations/syn/issues/":
        expect(opts?.headers).toEqual({ Authorization: "Bearer MY_PRIVATE_VALUE" });
        return Response.json([{ id: "1", title: "MY_PRIVATE_VALUE error" }]);
      default:
        throw Error("未知接口");
    }
  });
  const monitoring = await getMonitoringSummary({
    now,
    komariUrl: "https://komari.test",
    kumaUrl: "https://kuma.test",
    kumaSlug: "syn",
    sentryOrg: "syn",
    sentryToken: "MY_PRIVATE_VALUE",
    fetch: fetcher,
  });
  expect(monitoring.komari.nodes[0]).toMatchObject({
    ramUsed: 16,
    cpu: 42,
    ramTotal: 64,
    diskPercent: 85,
    traffic: 170,
    trafficPercent: 85,
    online: true,
  });
  expect(monitoring.uptimeKuma).toMatchObject({ status: "ok", monitors: [{ id: 3, status: 1 }] });
  expect(monitoring.sentry.issues[0].title).toBe("[REDACTED] error");
  expect(
    collectOpsAlerts({ monitoring, jobs: [{ job: "backup_daily", lastRunAt: null, reason: "失败" }] }).map(
      (a) => a.alertKey,
    ),
  ).toEqual(["job:backup_daily", "disk:one", "traffic:one", "offline:two"]);
});
it("空状态页降级，无配置时不编造记录", async () => {
  const fetcher = vi.fn(async () => Response.json({}));
  const s = await getMonitoringSummary({ kumaUrl: "https://k.test", kumaSlug: "none", fetch: fetcher });
  expect(s.uptimeKuma).toEqual({
    status: "reachable_no_status_page",
    url: "https://k.test/status/none",
    monitors: [],
  });
  expect(s.sentry.configured).toBe(false);
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect((await getMonitoringSummary({ fetch: fetcher })).uptimeKuma.status).toBe("not_configured");
});
it("签名、按本地日期去重、恢复失败可重试、令牌不会回显", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ops-alert-")),
    token = "fake-hook-12345678",
    secret = "private signing value";
  try {
    const webhookUrl = "https://open.feishu.cn/open-apis/bot/v2/hook/" + token;
    const fetcher = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      expect(body.sign).toBe(createHmac("sha256", body.timestamp + "\n" + secret).digest("base64"));
      expect(body.content.text).not.toContain(token);
      return Response.json({ code: 0 });
    });
    const opts = {
      now,
      dataDir,
      items: [{ alertKey: "disk", message: webhookUrl + " " + secret }],
      webhookUrl,
      signingSecret: secret,
      fetch: fetcher,
    };
    expect((await dispatchFeishuAlerts(opts)).sent).toEqual(["disk"]);
    expect((await dispatchFeishuAlerts(opts)).skipped).toBe(1);
    expect((await dispatchFeishuAlerts({ ...opts, now: new Date(+now + 86400000) })).sent).toEqual(["disk"]);
    const failed = await dispatchFeishuAlerts({
      ...opts,
      items: [],
      fetch: async () => {
        throw Error(webhookUrl + secret);
      },
    });
    expect(failed.failed).toEqual(["disk"]);
    expect(JSON.stringify([failed, feishuConfiguration(webhookUrl)])).not.toContain(token);
    const state = fs.readFileSync(path.join(dataDir, "modules/ops/alerts-state.json"), "utf8");
    expect(state).not.toContain(token);
    expect(state).not.toContain(secret);
    expect((await dispatchFeishuAlerts({ ...opts, items: [] })).recovered).toEqual(["disk"]);
    expect(fetcher.mock.calls.at(-1)?.[1]?.body).toContain("已恢复");
    expect((await dispatchFeishuAlerts({ ...opts, items: [] })).recovered).toEqual([]);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

it("设备异常、备份失败和证书阈值生成独立键，域名 15 天暂不提醒", () => {
  const alerts = collectOpsAlerts({
    devices: [
      {
        id: "mac",
        name: "Mac",
        status: "issue",
        issues: ["风扇告警"],
        scannedAt: null,
        ageMs: null,
        freshness: "missing",
        scanFile: null,
        source: "running_doc",
        services: {},
        ports: [],
        unclaimedPorts: [],
        timers: [],
        crons: [],
        uptime: null,
        diff: { prevScanDate: null, added: [], removed: [] },
      },
    ],
    backup: {
      syn: { backedUpAt: null, integrityOk: false },
      wsl: { lastOkAt: null, failed: false },
      unbackedRepos: [],
    },
    certs: [
      {
        domain: "example.vip",
        tls: {
          validTo: "2026-12-08",
          validFrom: null,
          subjectCN: null,
          issuer: null,
          daysRemaining: 14,
          error: null,
        },
        registration: { expiresAt: "2026-12-09", daysRemaining: 15, error: null },
      },
    ],
  });
  expect(alerts.map((a) => a.alertKey)).toEqual(["device:mac", "backup:failure", "证书:example.vip"]);
});

it("Komari 陈旧的节点登记时间不能替代缺失的指标时间", async () => {
  const summary = await getMonitoringSummary({
    komariUrl: "https://fixture.test",
    now,
    fetch: async (url) => {
      if (String(url).endsWith("/api/nodes"))
        return Response.json([{ uuid: "one", updated_at: "2020-01-01" }]);
      throw Error("metrics unavailable");
    },
  });
  expect(summary.komari.nodes[0]).toMatchObject({ online: null, updatedAt: "2020-01-01T00:00:00.000Z" });
  expect(collectOpsAlerts({ monitoring: summary })).toEqual([]);
});

it("Komari 两条读路径共享 15 秒样本，完整、部分和失败指标各自保真", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "komari-sample-"));
  const sampleAt = new Date("2026-11-24T12:00:00Z");
  fs.writeFileSync(path.join(dataDir, "settings.json"), JSON.stringify({ ops: { komariUrl: "https://fixture.test" } }));
  const requests: string[] = [];
  const fetcher = vi.fn(async (url: RequestInfo | URL) => {
    const route = new URL(String(url)).pathname;
    requests.push(route);
    if (route === "/api/nodes") {
      return Response.json([
        { uuid: "complete", name: "Complete host", mem_total: 800, disk_total: 300, traffic_limit: 1000 },
        { uuid: "partial", name: "Partial host", updated_at: "2020-01-01T00:00:00Z" },
        { uuid: "failed", name: "Failed host", updated_at: "2020-01-01T00:00:00Z" },
      ]);
    }
    if (route === "/api/recent/complete") {
      return Response.json([{
        updated_at: sampleAt.toISOString(),
        cpu: { usage: 23 },
        ram: { used: 400, total: 800 },
        disk: { used: 150, total: 300 },
        network: { down: 1024, up: 512 },
        traffic: { used: 250 },
        trafficPeriod: { start: "2026-11-01T00:00:00Z", end: "2026-12-01T00:00:00Z" },
        uptime: 3600,
        probe_target: "edge.example.test",
        probe_latency_ms: 17,
      }]);
    }
    if (route === "/api/recent/partial") {
      return Response.json([{ updated_at: sampleAt.toISOString(), cpu: 41, ram: { used: 64 }, network: { down: 12 }, probe_latency_ms: 900 }]);
    }
    if (route === "/api/recent/failed") throw new Error("synthetic metrics unavailable");
    throw new Error("unexpected fixture route");
  });

  clearKomariProbeCache();
  try {
    const probe = await getKomariProbe({ dataDir, fetch: fetcher, now: () => sampleAt });
    const summary = await getMonitoringSummary({ dataDir, fetch: fetcher, now: sampleAt });

    expect(probe.reachable).toBe(true);
    expect(probe.nodes).toHaveLength(3);
    expect(probe.nodes.find((node) => node.id === "complete")).toMatchObject({
      online: true, cpuPct: 23, memUsedBytes: 400, memTotalBytes: 800,
      diskUsedBytes: 150, diskTotalBytes: 300, netInBps: 1024, netOutBps: 512,
      trafficUsedBytes: 250, trafficPeriodStart: "2026-11-01T00:00:00.000Z",
      trafficPeriodEnd: "2026-12-01T00:00:00.000Z", probePath: "edge.example.test", probeLatencyMs: 17,
    });
    expect(probe.nodes.find((node) => node.id === "partial")).toMatchObject({
      online: true, cpuPct: 41, memUsedBytes: 64, memTotalBytes: null,
      diskUsedBytes: null, diskTotalBytes: null, netInBps: 12, netOutBps: null,
      trafficUsedBytes: null, trafficLimitBytes: null, trafficPeriodStart: null,
      trafficPeriodEnd: null, probePath: null, probeLatencyMs: null,
    });
    expect(probe.nodes.find((node) => node.id === "failed")).toMatchObject({
      online: null, updatedAt: "2020-01-01T00:00:00.000Z", cpuPct: null, memUsedBytes: null,
      diskUsedBytes: null, netInBps: null, trafficUsedBytes: null, probeLatencyMs: null,
      failureReason: "synthetic metrics unavailable",
    });
    expect(summary.komari.nodes).toHaveLength(3);
    expect(summary.komari.nodes.find((node) => node.uuid === "complete")).toMatchObject({ cpu: 23, diskPercent: 50, probeLatencyMs: 17 });
    expect(summary.komari.nodes.find((node) => node.uuid === "failed")).toMatchObject({ online: null, cpu: null, diskPercent: null, failureReason: "synthetic metrics unavailable" });

    // The probe-card and monitoring-summary paths read the same cache entry instead of resampling.
    expect(requests.filter((route) => route === "/api/nodes")).toHaveLength(1);
    expect(requests.filter((route) => route.startsWith("/api/recent/"))).toHaveLength(3);
    await new Promise((resolve) => setTimeout(resolve, 15_050));
    await getMonitoringSummary({ dataDir, fetch: fetcher, now: sampleAt });
    expect(requests.filter((route) => route === "/api/nodes")).toHaveLength(2);
    expect(requests.filter((route) => route.startsWith("/api/recent/"))).toHaveLength(6);
  } finally {
    clearKomariProbeCache();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}, 30_000);

it("Komari 探针时钟超前 10 秒保持 online: true，异常超前 60 秒以上判 online: null", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "komari-skew-"));
  const baseNow = new Date("2026-12-19T08:00:00.000Z");
  fs.writeFileSync(path.join(dataDir, "settings.json"), JSON.stringify({ ops: { komariUrl: "https://skew.test" } }));
  const ahead10s = new Date(baseNow.getTime() + 10_000).toISOString();
  const ahead61s = new Date(baseNow.getTime() + 61_000).toISOString();

  const fetcher = vi.fn(async (url: RequestInfo | URL) => {
    const route = new URL(String(url)).pathname;
    if (route === "/api/nodes") {
      return Response.json([
        { uuid: "skew-ok", name: "轻微超前节点" },
        { uuid: "skew-far", name: "异常超前节点" },
      ]);
    }
    if (route === "/api/recent/skew-ok") {
      return Response.json([{ updated_at: ahead10s, cpu: 15 }]);
    }
    if (route === "/api/recent/skew-far") {
      return Response.json([{ updated_at: ahead61s, cpu: 20 }]);
    }
    throw new Error(`unexpected route: ${route}`);
  });

  clearKomariProbeCache();
  try {
    const probe = await getKomariProbe({ dataDir, fetch: fetcher, now: () => baseNow });
    expect(probe.nodes.find((n) => n.id === "skew-ok")).toMatchObject({ online: true, cpuPct: 15 });
    expect(probe.nodes.find((n) => n.id === "skew-far")).toMatchObject({ online: null, cpuPct: 20 });

    const summary = await getMonitoringSummary({ dataDir, fetch: fetcher, now: baseNow });
    expect(summary.komari.nodes.find((n) => n.uuid === "skew-ok")?.online).toBe(true);
    expect(summary.komari.nodes.find((n) => n.uuid === "skew-far")?.online).toBeNull();
    expect(collectOpsAlerts({ monitoring: summary })).toEqual([]);
  } finally {
    clearKomariProbeCache();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
