import type { MarkdownStore } from "../memory/markdownStore";
import { summarySchema } from "./scanParser";
import {
  checkSecrets,
  maskKnownSecrets,
  assertPublishable,
  isCredentialPath,
} from "./opsSanitizeGuard";
import type { FleetDeviceDetail } from "./types";
export function buildKbScanSummary(
  devices: FleetDeviceDetail[],
  knownSecrets: string[] = [],
) {
  const clean = (s: string) => maskKnownSecrets(s, knownSecrets);
  const payload = summarySchema.parse({ version: 1, devices });
  for (const d of payload.devices) {
    d.name = clean(d.name);
    if (d.scanFile) d.scanFile = clean(d.scanFile);
    if (d.uptime) d.uptime = clean(d.uptime);
    for (const key of ["issues", "timers", "crons"] as const) d[key] = d[key].map(clean);
    if (d.diff.prevScanDate) d.diff.prevScanDate = clean(d.diff.prevScanDate);
    d.diff.added = d.diff.added.map(clean);
    d.diff.removed = d.diff.removed.map(clean);
    d.services = Object.fromEntries(
      Object.entries(d.services).map(([group, rows]) => [clean(group), rows.map(clean)]),
    );
  }
  const safe = (s: string) => !isCredentialPath(s);
  for (const d of payload.devices) {
    d.services = Object.fromEntries(
      Object.entries(d.services)
        .filter(([k]) => safe(k))
        .map(([k, v]) => [k, v.filter(safe)]),
    );
    for (const key of ["issues", "timers", "crons"] as const) d[key] = d[key].filter(safe);
    d.diff.added = d.diff.added.filter(safe);
    d.diff.removed = d.diff.removed.filter(safe);
  }
  const json = JSON.stringify(payload).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e");
  if (!safe(json)) throw Error("扫描摘要含受限数据");
  const humanContent = [
    "# 扫描摘要",
    "",
    ...payload.devices.flatMap((d) => [
      "## " + d.name,
      (d.scannedAt ?? "无扫描记录") + " · " + { ok: "正常", issue: "有异常", unknown: "未知" }[d.status],
      ...(d.uptime ? ["- 运行时间：" + d.uptime] : []),
      ...d.issues.map((s) => "- 不对劲：" + s),
      ...Object.entries(d.services).map(([k, v]) => "- " + k + "：" + v.join("、")),
      ...d.timers.map((s) => "- 定时任务：" + s),
      ...d.crons.map((s) => "- Cron：" + s),
      ...(d.ports.length ? ["- 监听端口：" + d.ports.join("、")] : []),
      ...(d.unclaimedPorts.length ? ["- 未认领端口：" + d.unclaimedPorts.join("、")] : []),
      ...d.diff.added.map((s) => "- 新增：" + s),
      ...d.diff.removed.map((s) => "- 移除：" + s),
      "",
    ]),
  ].join("\n");
  assertPublishable(humanContent);
  if (!checkSecrets(json).ok) {
    throw Error("检测到敏感信息，拒绝写入");
  }
  return payload;
}

/**
 * Read-only scan summary builder (v0.2.7 F-011): never mutates `工具/扫描摘要.md` in the KB.
 */
export function writeKbScanSummary(
  _store: Pick<MarkdownStore, "applyBatchChanges" | "readOptional">,
  devices: FleetDeviceDetail[],
  knownSecrets: string[] = [],
) {
  return buildKbScanSummary(devices, knownSecrets);
}
