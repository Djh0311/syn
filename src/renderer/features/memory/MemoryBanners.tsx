import { AlertTriangle } from "lucide-react";
import type { KbSyncStatus } from "../../../shared/protocol";
import * as wb from "../../store/workbenchStore";
import { AlertBanner } from "../../ui/AlertBanner";
import { SelectMenu, Tag, cn } from "../../ui";
import {
  classifyKbPrimaryFreshness,
  LEGACY_SYNC_STATE_LABELS,
  PRIMARY_SYNC_STATE_LABELS,
} from "./memoryHelpers";

export function KbSyncAlertBanner({
  status,
  className,
}: {
  status?: KbSyncStatus | null;
  className?: string;
}) {
  if (!status || status.healthy) return null;
  const severe = ["ff_blocked_by_local_changes", "diverged", "publish_failed"].includes(status.state);
  const labels = status.primary ? PRIMARY_SYNC_STATE_LABELS : LEGACY_SYNC_STATE_LABELS;
  return (
    <AlertBanner
      as="section"
      variant={severe ? "error" : "warning"}
      role="alert"
      bare
      data-testid="kb-sync-alert"
      data-sync-state={status.state}
      className={cn(
        "flex items-start justify-between gap-3 rounded-xl border px-3.5 py-2.5 text-xs",
        severe
          ? "border-destructive/45 bg-destructive/10 text-foreground"
          : "border-warn/45 bg-warn/10 text-foreground",
        className,
      )}
    >
      <div>
        <div className="flex flex-wrap items-center gap-2">
          <AlertTriangle size={14} className={severe ? "shrink-0 text-destructive" : "shrink-0 text-warn"} />
          <strong className={severe ? "text-destructive" : "text-warn"}>
            知识库同步异常 · {labels[status.state]}
          </strong>
          <Tag>{status.writeMode === "read-only" ? "本机只读" : "远端知识主本"}</Tag>
          {status.dirtyCount > 0 && <Tag>精华层未提交/未跟踪 {status.dirtyCount} 项</Tag>}
          {(status.dirtyOtherCount ?? 0) > 0 && <Tag>其他目录 {status.dirtyOtherCount} 项（提示）</Tag>}
          {status.primary ? (
            <>
              {status.aheadCount > 0 && <Tag>本机镜像多出 {status.aheadCount} 次提交</Tag>}
              {status.behindCount > 0 && <Tag>落后主本 {status.behindCount} 次</Tag>}
            </>
          ) : (
            <>
              {status.aheadCount > 0 && <Tag>超前中心仓 {status.aheadCount} 次</Tag>}
              {status.behindCount > 0 && <Tag>落后中心仓 {status.behindCount} 次</Tag>}
            </>
          )}
        </div>
        <p className="mt-1.5 leading-5 text-foreground/90">{status.summary}</p>
        {status.actionHint && <p className="mt-1 leading-5 text-muted-foreground">处置提示：{status.actionHint}</p>}
      </div>
    </AlertBanner>
  );
}

export function KbSyncNoticeBanner({
  status,
  className,
}: {
  status?: KbSyncStatus | null;
  className?: string;
}) {
  if (!status) return null;
  if (!status.healthy) return <KbSyncAlertBanner status={status} className={className} />;
  const freshness = classifyKbPrimaryFreshness(status);
  if (freshness.tier !== "amber_1h_4h") return null;
  return (
    <AlertBanner
      as="section"
      variant="warning"
      role="status"
      showIcon
      data-testid="kb-sync-amber-notice"
      className={cn("rounded-xl", className)}
    >
      <span className="min-w-0 break-words leading-5 text-foreground/90">{freshness.bannerText}</span>
    </AlertBanner>
  );
}

export function NodePicker({ page }: { page: ReturnType<typeof wb.usePageNode> }) {
  if (page.online.length < 2) return null;
  return (
    <SelectMenu
      ariaLabel="切换机器"
      size="sm"
      value={page.nodeId ?? ""}
      onChange={page.choose}
      options={page.online.map(({ config }) => ({ value: config.nodeId, label: config.label }))}
    />
  );
}
