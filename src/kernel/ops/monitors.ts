import { redactSecrets, assertSafeTarget } from "./opsSanitizeGuard";
import type { MonitoringSummary } from "./types";
import { getKomariProbe } from "./komariProbe";
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
const pct = (used: number | null, total: number | null) =>
  used !== null && total ? (100 * used) / total : null;
export async function getMonitoringSummary(opts: {
  dataDir?: string;
  komariUrl?: string;
  kumaUrl?: string;
  kumaSlug?: string;
  sentryOrg?: string;
  sentryToken?: string;
  fetch?: typeof fetch;
  now?: Date;
}): Promise<MonitoringSummary> {
  const now = opts.now ?? new Date(),
    token = opts.sentryToken ?? process.env.SYN_SENTRY_TOKEN;
  const clean = (str: unknown) =>
    redactSecrets(token ? String(str).replaceAll(token, "[REDACTED]") : String(str));
  const summary: MonitoringSummary = {
    komari: {
      configured: !!opts.komariUrl,
      url: opts.komariUrl ? clean(opts.komariUrl.replace(/\/$/, "")) : null,
      nodes: [],
    },
    uptimeKuma: {
      status: "not_configured",
      url: opts.kumaUrl
        ? clean(
            opts.kumaSlug
              ? `${opts.kumaUrl.replace(/\/$/, "")}/status/${encodeURIComponent(opts.kumaSlug)}`
              : opts.kumaUrl.replace(/\/$/, ""),
          )
        : null,
      monitors: [],
    },
    sentry: {
      configured: !!(opts.sentryOrg && token),
      url: opts.sentryOrg
        ? clean(`https://sentry.io/organizations/${encodeURIComponent(opts.sentryOrg)}/issues/`)
        : null,
      issues: [],
    },
    warnings: [],
    fetchedAt: now.toISOString(),
    observedAt: now.toISOString(),
    generatedAt: now.toISOString(),
  };
  const request = async (url: string, headers?: HeadersInit) => {
    assertSafeTarget(url);
    const response = await (opts.fetch ?? fetch)(url, {
      method: "GET",
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw Error();
    return response;
  };
  if (opts.komariUrl || opts.dataDir) {
    const probe = await getKomariProbe({
      dataDir: opts.dataDir ?? ".",
      komariUrl: opts.dataDir ? undefined : opts.komariUrl,
      fetch: opts.fetch,
      now: opts.now ? () => now : undefined,
    });
    summary.komari.configured = probe.configured;
    summary.komari.url = probe.url;
    if (probe.configured && !probe.reachable) {
      summary.warnings.push(probe.error ? "Komari 清单不可用：" + probe.error : "Komari 清单不可用");
    } else {
      summary.komari.nodes = probe.nodes.map((node) => {
        if (node.failureReason) summary.warnings.push("Komari 节点指标不可用：" + node.name + "：" + node.failureReason);
        const diskUsed = node.diskUsedBytes ?? null;
        const diskTotal = node.diskTotalBytes ?? null;
        return {
          uuid: node.id,
          name: node.name,
          updatedAt: node.updatedAt,
          sampledAt: node.sampledAt,
          online: node.online,
          cpu: node.cpuPct,
          ramUsed: node.memUsedBytes,
          ramTotal: node.memTotalBytes,
          diskUsed,
          diskTotal,
          diskPercent: pct(diskUsed, diskTotal),
          traffic: node.trafficUsedBytes,
          trafficLimit: node.trafficLimitBytes,
          trafficPercent: pct(node.trafficUsedBytes, node.trafficLimitBytes),
          failureReason: node.failureReason,
          trafficPeriodStart: node.trafficPeriodStart,
          trafficPeriodEnd: node.trafficPeriodEnd,
          probeLatencyMs: node.probeLatencyMs,
          probePath: node.probePath,
        };
      });
    }
  }
  if (opts.kumaUrl) {
    const base = opts.kumaUrl.replace(/\/$/, ""),
      slug = encodeURIComponent(opts.kumaSlug ?? "");
    try {
      if (slug) {
        const page = await (await request(base + "/api/status-page/" + slug)).json();
        const monitors = (page.publicGroupList ?? []).flatMap(
          (g: { monitorList?: unknown[] }) => g.monitorList ?? [],
        );
        if (monitors.length) {
          const beats = await (await request(base + "/api/status-page/heartbeat/" + slug)).json();
          summary.uptimeKuma.monitors = monitors
            .map((m: { id: number; name: string }) => ({
              id: m.id,
              name: clean(m.name),
              status: num(beats.heartbeatList?.[m.id]?.at(-1)?.status),
            }));
          summary.uptimeKuma.status = "ok";
        }
      }
    } catch {
      summary.warnings.push("Uptime Kuma 状态页不可用");
    }
    if (summary.uptimeKuma.status !== "ok")
      try {
        const res = await request(base + "/");
        await res.body?.cancel();
        summary.uptimeKuma.status = "reachable_no_status_page";
      } catch {
        summary.uptimeKuma.status = "unreachable";
        summary.warnings.push("Uptime Kuma 无法连接");
      }
  }
  if (summary.sentry.configured)
    try {
      const issues = await (
        await request(
          "https://sentry.io/api/0/organizations/" +
            encodeURIComponent(opts.sentryOrg!) +
            "/issues/?query=is:unresolved&limit=20",
          { Authorization: "Bearer " + token },
        )
      ).json();
      summary.sentry.issues = issues
        .slice(0, 20)
        .map((i: { id: string; title: string }) => ({ id: clean(i.id), title: clean(i.title) }));
    } catch {
      summary.warnings.push("Sentry 未解决问题读取失败");
    }
  return summary;
}
