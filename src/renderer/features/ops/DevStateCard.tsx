import { useCallback, useRef, useState, type ReactNode } from "react";
import {
  Container,
  FileArchive,
  FolderGit2,
  GitBranch,
  HardDrive,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
} from "lucide-react";
import { toast } from "sonner";
import { formatBytes, formatRelativeTime, formatTime } from "../../../shared/format";
import type {
  DevStateSizeItem,
  DevStateSummary,
  OpsDevStateCleanRequest,
} from "../../../shared/protocol";
import {
  errorLabel,
  governanceClient,
  useNodeRead,
  useWorkbench,
} from "../../store/workbenchStore";
import { StatTile, toneBorder, toneText, type Tone } from "./OpsCharts";
import { Btn, Card, Tag, cn } from "../../ui";

const BUCKET_LABELS: Record<Exclude<DevStateSizeItem["bucket"], "ai_cache">, string> = {
  B: "桶 B · 已发布阶段报告",
  C: "桶 C · 待确认过程副本",
  D: "桶 D · 一次性产物",
};

function Pill({
  children,
  tone,
  title,
}: {
  children: ReactNode;
  tone?: Tone;
  title?: string;
}) {
  return (
    <span
      title={title}
      className={cn(
        "inline-flex items-center rounded-full hairline px-2 py-0.5 text-[11px]",
        tone
          ? cn(
              toneText[tone],
              toneBorder[tone],
              tone === "ok"
                ? "bg-ok/10"
                : tone === "bad"
                  ? "bg-destructive/10"
                  : tone === "warn"
                    ? "bg-warn/10"
                    : "",
            )
          : "text-foreground/90",
      )}
    >
      {children}
    </span>
  );
}

function PanelSection({
  title,
  hint,
  right,
  children,
  testId,
}: {
  title: ReactNode;
  hint?: ReactNode;
  right?: ReactNode;
  children: ReactNode;
  testId?: string;
}) {
  return (
    <div data-testid={testId} className="space-y-2 rounded-lg hairline bg-background/40 p-3">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-xs font-medium text-foreground">{title}</h3>
        {hint && <span className="text-[11px] text-muted-foreground">{hint}</span>}
        {right && <div className="ml-auto flex flex-wrap items-center gap-1.5">{right}</div>}
      </div>
      {children}
    </div>
  );
}

function renderBackupSub(data: DevStateSummary): string {
  const synText =
    data.backup.syn.integrityOk === false
      ? "Syn 校验失败"
      : data.backup.syn.backedUpAt
        ? `Syn ${formatTime(data.backup.syn.backedUpAt)}`
        : "Syn 无记录";
  const sysText = !data.backup.system0415.applicable
    ? "04:15 未启用"
    : data.backup.system0415.failed
      ? "04:15 上次失败"
      : data.backup.system0415.lastOkAt
        ? `04:15 ${formatTime(data.backup.system0415.lastOkAt)}`
        : "04:15 无记录";
  return `${synText} · ${sysText}`;
}

export function DevStateCard({ id }: { id: string }) {
  const opsVersion = useWorkbench((s) => s.opsVersion);
  const [refreshSeq, setRefreshSeq] = useState(0);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [scanning, setScanning] = useState(false);
  const pendingForceRef = useRef(false);

  const read = useCallback(() => {
    const force = pendingForceRef.current;
    let api: ReturnType<typeof governanceClient> | undefined;
    try {
      api = typeof governanceClient === "function" ? governanceClient(id) : undefined;
    } catch {
      api = undefined;
    }
    if (typeof api?.opsDevState !== "function") {
      pendingForceRef.current = false;
      setScanning(false);
      return Promise.resolve(undefined);
    }
    return api
      .opsDevState(force)
      .finally(() => {
        pendingForceRef.current = false;
        setScanning(false);
      });
  }, [id, refreshSeq]);

  const result = useNodeRead(id, opsVersion + refreshSeq, read);

  const triggerRescan = () => {
    pendingForceRef.current = true;
    setScanning(true);
    setRefreshSeq((n) => n + 1);
  };

  // Never pass a component-unmount AbortSignal so confirming a gavel ticket from Home completes cleanly.
  const runClean = async (key: string, payload: OpsDevStateCleanRequest) => {
    setBusyKey(key);
    try {
      const res = await governanceClient(id).opsDevStateClean(payload);
      toast.success(res.summary || "清理完成");
      pendingForceRef.current = true;
      setRefreshSeq((n) => n + 1);
      useWorkbench.setState((s) => ({ opsVersion: s.opsVersion + 1 }));
    } catch (error) {
      toast.error(errorLabel(error));
    } finally {
      setBusyKey(null);
    }
  };

  const data = result?.data;

  return (
    <Card data-testid="dev-state-card" className="space-y-3 p-3.5">
      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-0">
          <h2 className="text-[13px] font-medium text-foreground">开发状态管理</h2>
          <p className="text-[11px] text-muted-foreground">
            {data
              ? `上次扫描 ${formatTime(data.collectedAt)} · 未推送代码只展示，由你自行逐步推送`
              : "汇总本机仓库、Worktree、容器卷、过程文件、AI 缓存与备份状态"}
          </p>
        </div>
        <div className="ml-auto flex items-center gap-2">
          <Btn
            variant="outline"
            size="sm"
            loading={scanning}
            disabled={!id || busyKey !== null}
            onClick={triggerRescan}
          >
            <RefreshCw size={12} aria-hidden />
            重新扫描开发态
          </Btn>
        </div>
      </div>

      {!data ? (
        <p
          role="status"
          className={cn("text-xs", result?.error ? "text-destructive" : "text-muted-foreground")}
        >
          {result?.error ?? (result ? "暂无开发态数据" : "正在扫描开发态…")}
        </p>
      ) : (
        <DevStateContent
          data={data}
          busyKey={busyKey}
          onClean={runClean}
        />
      )}
    </Card>
  );
}

function DevStateContent({
  data,
  busyKey,
  onClean,
}: {
  data: DevStateSummary;
  busyKey: string | null;
  onClean: (key: string, payload: OpsDevStateCleanRequest) => Promise<void>;
}) {
  const regularContainers = data.exitedContainers.filter((c) => !c.isProtectedAsset);
  const protectedContainers = data.exitedContainers.filter((c) => c.isProtectedAsset);
  const protectedVolumes = data.protectedUnusedVolumes;

  const repoTone: Tone =
    data.noUpstreamCount > 0 || data.uncommittedTotal > 0 || data.unpushedTotal > 0
      ? "warn"
      : "ok";
  const wtTone: Tone = data.idleWorktreeCount > 0 ? "warn" : "ok";
  const dockerTone: Tone = !data.dockerAvailable
    ? "idle"
    : data.exitedContainers.length > 0 || data.protectedUnusedVolumes.length > 0
      ? "warn"
      : "ok";

  const sizeErrorCount =
    data.processFiles.filter((item) => Boolean(item.sizeError?.trim())).length +
    data.aiCaches.filter((item) => Boolean(item.sizeError?.trim())).length;

  const bucketGroups = (["B", "C", "D"] as const).map((bucket) => ({
    bucket,
    title: BUCKET_LABELS[bucket],
    items: data.processFiles.filter((item) => item.bucket === bucket),
  }));

  return (
    <div className="space-y-3">
      {/* Top 5 core StatTiles */}
      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-5">
        <StatTile
          label="未提交 / 未推送"
          icon={<GitBranch size={12} aria-hidden />}
          tone={repoTone}
          value={`${data.uncommittedTotal} / ${data.unpushedTotal}`}
          sub={`共 ${data.totalRepos} 仓 · ${data.noUpstreamCount} 无上游`}
        />
        <StatTile
          label="闲置 Worktree"
          icon={<FolderGit2 size={12} aria-hidden />}
          tone={wtTone}
          value={data.idleWorktreeCount}
          sub={`共 ${data.worktrees.length} 个工作副本`}
        />
        <StatTile
          label="已退出容器 & 业务卷"
          icon={<Container size={12} aria-hidden />}
          tone={dockerTone}
          value={`${data.exitedContainers.length} / ${data.protectedUnusedVolumes.length}`}
          sub={data.dockerAvailable ? "隔离区容器与卷仅支持逐项单删" : "Docker 不可用"}
        />
        <StatTile
          label="过程文件 + AI 缓存"
          icon={<HardDrive size={12} aria-hidden />}
          tone="idle"
          value={formatBytes(data.processTotalBytes + data.aiCacheTotalBytes)}
          sub={`过程 ${formatBytes(data.processTotalBytes)} · AI ${formatBytes(data.aiCacheTotalBytes)}${sizeErrorCount > 0 ? ` · 含 ${sizeErrorCount} 项统计超时` : ""}`}
        />
        <StatTile
          label="最近一次备份成功"
          icon={<ShieldCheck size={12} aria-hidden />}
          tone={data.backup.status}
          value={
            data.backup.latestSuccessAt
              ? formatRelativeTime(data.backup.latestSuccessAt)
              : "暂无记录"
          }
          sub={renderBackupSub(data)}
        />
      </div>

      {/* 1. Repos */}
      <PanelSection
        title="仓库状态明细"
        hint="未推送代码只展示，由你自行逐步推送"
      >
        {data.repos.length === 0 ? (
          <p className="text-xs text-muted-foreground">未发现 Git 仓库</p>
        ) : (
          <div className="grid gap-2 lg:grid-cols-2">
            {data.repos.map((r) => {
              const clean =
                !r.error &&
                r.changed === 0 &&
                r.untracked === 0 &&
                (r.unpushed ?? 0) === 0 &&
                !r.noUpstream &&
                !(r.unpushedBranches?.length ?? 0);
              return (
                <div key={r.path} className="space-y-1 rounded-md hairline bg-card px-2.5 py-2">
                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                    <span className="text-xs font-medium text-foreground">
                      {r.name}
                      {r.branch && (
                        <span className="ml-1.5 font-normal text-muted-foreground">
                          · {r.branch}
                        </span>
                      )}
                    </span>
                    {r.lastCommitAt && (
                      <span className="text-[11px] text-muted-foreground">
                        {formatRelativeTime(r.lastCommitAt)}
                      </span>
                    )}
                  </div>
                  <p className="break-all font-mono text-[11px] text-muted-foreground">{r.path}</p>
                  <div className="flex flex-wrap gap-1">
                    {clean && <Pill tone="ok">已同步</Pill>}
                    {r.changed > 0 && <Pill tone="warn">未提交 {r.changed}</Pill>}
                    {r.untracked > 0 && <Pill tone="warn">未跟踪 {r.untracked}</Pill>}
                    {r.unpushed !== null && r.unpushed > 0 && (
                      <Pill tone="warn">未推送 {r.unpushed}</Pill>
                    )}
                    {r.noUpstream && <Pill tone="bad">无远程分支</Pill>}
                    {!!r.unpushedBranches?.length && (
                      <Pill title={r.unpushedBranches.join("、")}>
                        {r.unpushedBranches.length} 个分支未推送
                      </Pill>
                    )}
                    {r.error && <Pill tone="warn">{r.error}</Pill>}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </PanelSection>

      {/* 2. Worktrees */}
      <PanelSection
        title="Worktree 工作副本"
        hint="当前运行目录、已锁定或活跃对话工作树受保护，不会标记闲置"
      >
        {data.worktrees.length === 0 ? (
          <p className="text-xs text-muted-foreground">没有额外 Worktree 副本</p>
        ) : (
          <div className="space-y-1.5">
            {data.worktrees.map((wt) => {
              const key = `wt:${wt.path}`;
              return (
                <div
                  key={wt.path}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md hairline bg-card px-2.5 py-2"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-xs font-medium text-foreground">{wt.repoName}</span>
                      {wt.branch && <Tag>{wt.branch}</Tag>}
                      <Tag>{wt.source === "syn" ? "Syn" : "Git"}</Tag>
                      {wt.protected && (
                        <Pill tone="ok" title={wt.protectedReason ?? undefined}>
                          受保护{wt.protectedReason ? ` · ${wt.protectedReason}` : ""}
                        </Pill>
                      )}
                      {!wt.protected && wt.idle && <Pill tone="warn">闲置</Pill>}
                      {!wt.protected && !wt.idle && <Pill>活跃</Pill>}
                      {wt.dirtyCount > 0 && <Pill tone="warn">改动 {wt.dirtyCount}</Pill>}
                      {wt.idleDays !== null && (
                        <span className="text-[11px] text-muted-foreground">
                          静默 {wt.idleDays} 天
                        </span>
                      )}
                    </div>
                    <p className="break-all font-mono text-[11px] text-muted-foreground">
                      {wt.path}
                    </p>
                  </div>
                  {wt.idle && !wt.protected && (
                    <Btn
                      variant="danger"
                      size="xs"
                      loading={busyKey === key}
                      disabled={busyKey !== null}
                      onClick={() =>
                        void onClean(key, {
                          action: "clean_worktree",
                          repoRoot: wt.repoRoot,
                          worktreePath: wt.path,
                          branch: wt.branch ?? undefined,
                        })
                      }
                    >
                      清理（需落槌）
                    </Btn>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </PanelSection>

      {/* 3. Containers & isolated business stack section */}
      <div className="space-y-3">
        <PanelSection
          title="普通已退出容器"
          hint={data.dockerAvailable ? "普通容器可单删或批量清理" : "Docker 当前不可用"}
          right={
            regularContainers.length > 0 && (
              <Btn
                variant="danger"
                size="xs"
                loading={busyKey === "containers:batch"}
                disabled={busyKey !== null}
                onClick={() =>
                  void onClean("containers:batch", {
                    action: "clean_exited_containers",
                    containerIds: regularContainers.map((c) => c.id),
                  })
                }
              >
                清理普通已退出容器（需落槌）
              </Btn>
            )
          }
        >
          {!data.dockerAvailable ? (
            <p className="text-xs text-muted-foreground">未检测到可用 Docker 守护进程</p>
          ) : regularContainers.length === 0 ? (
            <p className="text-xs text-muted-foreground">没有可清理的普通已退出容器</p>
          ) : (
            <div className="space-y-1.5">
              {regularContainers.map((c) => {
                const key = `container:${c.id}`;
                return (
                  <div
                    key={c.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-md hairline bg-card px-2.5 py-1.5"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-xs font-medium text-foreground">{c.name}</p>
                      <p className="truncate font-mono text-[11px] text-muted-foreground">
                        {c.image} · {c.status}
                      </p>
                    </div>
                    <Btn
                      variant="danger"
                      size="xs"
                      loading={busyKey === key}
                      disabled={busyKey !== null}
                      onClick={() =>
                        void onClean(key, {
                          action: "clean_exited_containers",
                          containerIds: [c.id],
                        })
                      }
                    >
                      清理（需落槌）
                    </Btn>
                  </div>
                );
              })}
            </div>
          )}
        </PanelSection>

        <PanelSection
          testId="dev-state-protected-section"
          title={
            <span className="inline-flex items-center gap-1">
              <ShieldAlert size={13} aria-hidden className="text-warn" />
              业务容器与闲置数据卷（隔离区）
            </span>
          }
          hint="禁止批量清理；现役生产栈永久受保护"
        >
          {!data.dockerAvailable ? (
            <p className="text-xs text-muted-foreground">未检测到可用 Docker 守护进程</p>
          ) : protectedContainers.length === 0 && protectedVolumes.length === 0 ? (
            <p className="text-xs text-muted-foreground">没有隔离区已退出容器或闲置数据卷</p>
          ) : (
            <div className="grid gap-1.5 lg:grid-cols-2">
              {protectedContainers.map((c) => {
                const key = `protected-c:${c.id}`;
                return (
                  <div
                    key={c.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-md hairline bg-card px-2.5 py-1.5"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-xs font-medium text-foreground">{c.name}</span>
                        <Tag>容器</Tag>
                        {c.isProtectedProd && <Pill tone="bad">生产栈保护</Pill>}
                      </div>
                      <p className="truncate font-mono text-[11px] text-muted-foreground">
                        {c.image} · {c.status}
                      </p>
                    </div>
                    {!c.isProtectedProd && (
                      <Btn
                        variant="danger"
                        size="xs"
                        loading={busyKey === key}
                        disabled={busyKey !== null}
                        onClick={() =>
                          void onClean(key, {
                            action: "clean_protected_container",
                            containerId: c.id,
                            containerName: c.name,
                          })
                        }
                      >
                        单独清理（需落槌）
                      </Btn>
                    )}
                  </div>
                );
              })}
              {protectedVolumes.map((v) => {
                const key = `protected-v:${v.name}`;
                return (
                  <div
                    key={v.name}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-md hairline bg-card px-2.5 py-1.5"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-xs font-medium text-foreground">{v.name}</span>
                        <Tag>数据卷</Tag>
                        {v.isProtectedProd && <Pill tone="bad">生产栈保护</Pill>}
                      </div>
                      <p className="truncate font-mono text-[11px] text-muted-foreground">
                        driver: {v.driver} · dangling
                      </p>
                    </div>
                    {!v.isProtectedProd && (
                      <Btn
                        variant="danger"
                        size="xs"
                        loading={busyKey === key}
                        disabled={busyKey !== null}
                        onClick={() =>
                          void onClean(key, {
                            action: "clean_protected_volume",
                            volumeName: v.name,
                          })
                        }
                      >
                        单独清理（需落槌）
                      </Btn>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </PanelSection>
      </div>

      {/* 4. Process files (B/C/D) & AI caches */}
      <div className="grid gap-3 lg:grid-cols-2">
        <PanelSection
          title={
            <span className="inline-flex items-center gap-1">
              <FileArchive size={13} aria-hidden />
              过程文件（{formatBytes(data.processTotalBytes)}）
            </span>
          }
          hint="桶 B 报告仅移动归档，不删除文件"
        >
          {data.processFiles.length === 0 ? (
            <p className="text-xs text-muted-foreground">未发现过程文件目录</p>
          ) : (
            <div className="space-y-2">
              {bucketGroups.map(
                (group) =>
                  group.items.length > 0 && (
                    <div key={group.bucket} className="space-y-1">
                      <p className="text-[11px] font-medium text-muted-foreground">{group.title}</p>
                      {group.items.map((item) => {
                        const key = `archive:${item.id}`;
                        return (
                          <div
                            key={item.id}
                            className="flex flex-wrap items-center justify-between gap-2 rounded-md hairline bg-card px-2.5 py-1.5"
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="text-xs font-medium text-foreground">
                                  {item.label}
                                </span>
                                {item.sizeError?.trim() ? (
                                  <Pill tone="warn">{item.sizeError}</Pill>
                                ) : (
                                  <span className="num text-[11px] text-muted-foreground">
                                    {formatBytes(item.bytes)}
                                  </span>
                                )}
                                {item.reportCount !== undefined && item.reportCount > 0 && (
                                  <Pill tone="warn">可归档 {item.reportCount} 份</Pill>
                                )}
                              </div>
                              <p className="break-all font-mono text-[11px] text-muted-foreground">
                                {item.path}
                              </p>
                            </div>
                            {item.archivable && item.repoRoot && (
                              <Btn
                                variant="outline"
                                size="xs"
                                loading={busyKey === key}
                                disabled={busyKey !== null}
                                onClick={() =>
                                  void onClean(key, {
                                    action: "archive_reports",
                                    repoRoot: item.repoRoot!,
                                  })
                                }
                              >
                                归档历史报告（需落槌）
                              </Btn>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  ),
              )}
            </div>
          )}
        </PanelSection>

        <PanelSection
          title={`AI 缓存体积（${formatBytes(data.aiCacheTotalBytes)}）`}
          hint="仅统计目录占用，不读取内容或加锁数据库"
        >
          {data.aiCaches.length === 0 ? (
            <p className="text-xs text-muted-foreground">未发现 AI 缓存目录</p>
          ) : (
            <div className="space-y-1.5">
              {data.aiCaches.map((item) => (
                <div
                  key={item.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md hairline bg-card px-2.5 py-1.5"
                >
                  <div className="min-w-0 flex-1">
                    <p className="text-xs font-medium text-foreground">{item.label}</p>
                    <p className="break-all font-mono text-[11px] text-muted-foreground">
                      {item.path}
                    </p>
                  </div>
                  {item.sizeError?.trim() ? (
                    <Pill tone="warn">{item.sizeError}</Pill>
                  ) : (
                    <span className="num shrink-0 text-xs font-medium text-foreground">
                      {formatBytes(item.bytes)}
                    </span>
                  )}
                </div>
              ))}
            </div>
          )}
        </PanelSection>
      </div>
    </div>
  );
}
