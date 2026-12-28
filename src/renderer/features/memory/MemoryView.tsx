import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { BookOpen, Pencil, RefreshCw } from "lucide-react";
import type { KbSyncPublishResult } from "../../../shared/protocol";
import { toast } from "sonner";
import { RemoteHttpError } from "../../../shared/remoteClient";
import type { MemoryState, MemoryChangeDetail } from "../../../shared/protocol";
import { useMorningSessionStore } from "../../store/morningSessionStore";
import * as wb from "../../store/workbenchStore";
import { toastKbWriteOutcome } from "../../widgets/kbSyncToast";
import MarkdownBody from "../../widgets/ChatCore/MarkdownBody";
import { MorningBriefingView } from "./morning/MorningBriefingView";
import {
  Btn,
  Card,
  EmptyState,
  Modal,
  PageHeader,
  PageShell,
  PageSubBar,
  SearchInput,
  Seg,
  Tag,
  cn,
  formatTime,
  usePaneResize,
  useUiPersistedState,
} from "../../ui";
import { AlertBanner } from "../../ui/AlertBanner";
import {
  actorLabel,
  classifyKbPrimaryFreshness,
  classifyMemoryChange,
  humanizeMemoryChangeSummary,
  isKbOfflineReadOnly,
  loadKbDocBaseline,
  memoryDocBase,
  readableDiff,
  saveKbDocDirect,
  summarizeFileDiff,
  type Ask,
  type KbJumpTarget,
  type KbPrimaryFreshnessInfo,
  type MemoryChangeCategory,
  type MemoryChangeClassifyInput,
} from "./memoryHelpers";
import { KbSyncAlertBanner, KbSyncNoticeBanner, NodePicker } from "./MemoryBanners";
import { DocumentReader, Library } from "./MemoryDocumentReader";

export {
  classifyKbPrimaryFreshness,
  classifyMemoryChange,
  DocumentReader,
  humanizeMemoryChangeSummary,
  KbSyncAlertBanner,
  KbSyncNoticeBanner,
  NodePicker,
  readableDiff,
  summarizeFileDiff,
  type KbJumpTarget,
  type KbPrimaryFreshnessInfo,
  type MemoryChangeCategory,
  type MemoryChangeClassifyInput,
};

type MemoryHistoryFilter = "core" | "all";
const isMemoryHistoryFilter = (v: unknown): v is MemoryHistoryFilter => v === "core" || v === "all";
type MemoryTab = "morning" | "mem" | "kb";
const isMemoryTab = (v: unknown): v is MemoryTab => v === "morning" || v === "mem" || v === "kb";

export function MemoryPanel({
  nodeId,
  state,
  reload,
  openKbDoc,
}: {
  nodeId: string;
  state: MemoryState;
  reload: () => void;
  openKbDoc?: (relPath: string) => void;
}) {
  const defaultProjectId = wb.useWorkbench(
    (s) =>
      (s.nodes[nodeId]?.snapshot?.projects ?? []).find((p) => !p.isSystem && !p.archived)?.projectId ??
      s.nodes[nodeId]?.snapshot?.projects[0]?.projectId,
  );
  const [expanded, expand] = useUiPersistedState<boolean>(
    "syn-ui:memory-whoami-expanded",
    false,
    (v): v is boolean => typeof v === "boolean",
  );
  const [editingWhoami, setEditingWhoami] = useState(false);
  const [whoamiDraft, setWhoamiDraft] = useState("");
  const [whoamiHash, setWhoamiHash] = useState<string | undefined>(undefined);
  const [loadingWhoamiEdit, setLoadingWhoamiEdit] = useState(false);
  const [savingWhoami, setSavingWhoami] = useState(false);
  const [whoamiError, setWhoamiError] = useState("");
  const historyPane = usePaneResize({
    storageKey: "syn-memory-history-width",
    label: "调整记忆变更栏宽度",
    initial: 360,
    min: 300,
    max: 520,
    side: "right",
    className: "hidden @min-[740px]:block",
  });
  const [detail, setDetail] = useState<MemoryChangeDetail>();
  const [busy, setBusy] = useState<string>();
  const [historyFilter, setHistoryFilter] = useUiPersistedState<MemoryHistoryFilter>(
    "syn-ui:memory-history-filter",
    "core",
    isMemoryHistoryFilter,
  );
  const [historyQuery, setHistoryQuery] = useState("");
  const [changesCollapsed, setChangesCollapsed] = useUiPersistedState<boolean>(
    "syn-ui:memory-changes-collapsed",
    false,
    (v): v is boolean => typeof v === "boolean",
  );

  const gitHistory = state.gitHistory ?? [];
  const allHistory = [
    ...state.history.map((h) => ({ ...h, source: h.source ?? ("syn" as const) })),
    ...gitHistory.map((h) => ({ ...h, source: "git" as const, revertable: false })),
  ].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const historyRows = allHistory.map((entry) => {
    const category = classifyMemoryChange(entry);
    return { entry, category, human: humanizeMemoryChangeSummary(entry) };
  });
  const coreCount = historyRows.filter((row) => row.category === "core").length;
  const historyNeedle = historyQuery.trim().toLowerCase();
  const mergedHistory = (historyFilter === "all" ? historyRows : historyRows.filter((row) => row.category === "core"))
    .filter((row) => {
      if (!historyNeedle) return true;
      return [
        row.human.headline,
        row.human.categoryLabel,
        actorLabel(row.entry.by),
        ...row.entry.paths.map((p) => memoryDocBase(p) || p),
      ].some((v) => v.toLowerCase().includes(historyNeedle));
    });
  const totalHistory = state.history.length + gitHistory.length;

  async function run(key: string, task: () => Promise<unknown>, done?: string) {
    setBusy(key);
    try {
      const res = (await task()) as { kbSync?: KbSyncPublishResult } | undefined;
      if (done) {
        reload();
        toastKbWriteOutcome(res, done);
      }
    } catch (e) {
      toast.error(wb.errorLabel(e));
    } finally {
      setBusy(undefined);
    }
  }

  const { startupContext: ctx } = state;
  const observedAt = (state as typeof state & { observedAt?: string }).observedAt ?? state.kbSyncStatus?.checkedAt;
  const offlineReadOnly = isKbOfflineReadOnly(state.kbSyncStatus);
  const syncAbnormal = Boolean(state.kbSyncStatus && !state.kbSyncStatus.healthy);
  const writeModeLabel = offlineReadOnly
    ? "离线只读降级"
    : syncAbnormal
      ? "同步异常"
      : state.kbSyncStatus
        ? "远端知识主本直写"
        : "可直接编辑";
  const historyWidth = changesCollapsed ? 44 : historyPane.width;

  async function beginEditWhoami() {
    if (offlineReadOnly || loadingWhoamiEdit) return;
    setLoadingWhoamiEdit(true);
    setWhoamiError("");
    try {
      const baseline = await loadKbDocBaseline(nodeId, "我是谁.md", ctx.fullContent);
      setWhoamiDraft(baseline.content);
      setWhoamiHash(baseline.fileHash);
      setEditingWhoami(true);
    } catch (e) {
      toast.error(wb.errorLabel(e));
    } finally {
      setLoadingWhoamiEdit(false);
    }
  }

  async function saveWhoami() {
    if (savingWhoami) return;
    setSavingWhoami(true);
    setWhoamiError("");
    try {
      const res = await saveKbDocDirect(nodeId, "我是谁.md", whoamiDraft, whoamiHash);
      if (res.kbSync?.status === "failed") {
        setWhoamiError(`未写入远端知识主本：${res.kbSync.detail || "同步失败"}`);
        return;
      }
      setEditingWhoami(false);
      setWhoamiHash(res.fileHash);
      reload();
      toastKbWriteOutcome(res, "已保存「我是谁.md」");
    } catch (e) {
      if (e instanceof RemoteHttpError && e.status === 409) {
        setWhoamiError("文档刚被其他写入更新，请点「重新读取」后再保存");
      } else {
        setWhoamiError(wb.errorLabel(e));
      }
    } finally {
      setSavingWhoami(false);
    }
  }

  return (
    <>
      <div
        data-testid="memory-longterm-panel"
        className="flex h-full min-h-0 w-full flex-1 flex-col gap-4 overflow-hidden px-5 py-4 @min-[740px]:flex-row"
        style={{ "--pane-width": historyWidth + "px" } as CSSProperties}
      >
        <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3.5 overflow-hidden">
          <Card className="flex min-h-0 flex-1 flex-col overflow-hidden p-4">
            <div className="flex shrink-0 flex-wrap items-center gap-2 border-b pb-3 font-medium">
              <span>我是谁</span>
              <span title="新对话开头唯一自动带上的资料；项目资料不会自动带入">
                <Tag>每个新对话自动带上</Tag>
              </span>
              <span
                title={
                  offlineReadOnly
                    ? "当前远端知识主本不可达或处于只读模式，仅可只读查看本机镜像"
                    : syncAbnormal
                      ? "当前远端同步异常，请先参考上方同步提示恢复"
                      : "支持直接编辑并一步保存至远端知识主本（零确认弹窗）"
                }
              >
                <Tag
                  data-testid="kb-write-mode-badge"
                  className={offlineReadOnly || syncAbnormal ? "border-warn/40 text-warn" : "border-ok/40 text-ok"}
                >
                  {writeModeLabel}
                </Tag>
              </span>
              <span className="num ml-auto text-xs font-normal text-muted-foreground">
                {expanded ? `全文 ${ctx.fullContent.length} 字` : `精简版 ${ctx.charCount} 字`}
                {observedAt ? ` · 观测于 ${formatTime(observedAt)}` : ""}
              </span>
              {!editingWhoami && ctx.fullContent !== ctx.content && (
                <Seg
                  value={expanded ? "full" : "compact"}
                  onChange={(v) => expand(v === "full")}
                  options={[
                    { v: "compact", l: "精简版" },
                    { v: "full", l: "全文" },
                  ]}
                />
              )}
              {!editingWhoami && (
                <Btn
                  size="xs"
                  variant="outline"
                  data-testid="whoami-edit-btn"
                  loading={loadingWhoamiEdit}
                  disabled={offlineReadOnly}
                  title={offlineReadOnly ? "离线只读降级状态下不可直写" : "直接编辑「我是谁.md」"}
                  onClick={() => void beginEditWhoami()}
                >
                  {!loadingWhoamiEdit && <Pencil size={11} aria-hidden />}
                  编辑
                </Btn>
              )}
            </div>
            {editingWhoami ? (
              <div className="mt-3 flex min-h-0 flex-1 flex-col gap-2">
                <textarea
                  data-testid="whoami-editor"
                  aria-label="编辑我是谁"
                  value={whoamiDraft}
                  disabled={savingWhoami}
                  onChange={(e) => setWhoamiDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
                      e.preventDefault();
                      void saveWhoami();
                    } else if (e.key === "Escape" && !savingWhoami) {
                      e.preventDefault();
                      setEditingWhoami(false);
                      setWhoamiError("");
                    }
                  }}
                  className="min-h-0 w-full flex-1 resize-none overflow-y-auto rounded-lg hairline bg-background p-3.5 font-mono text-xs leading-6 outline-none focus:border-ring"
                />
                {whoamiError && (
                  <AlertBanner
                    variant="error"
                    compact
                    action={
                      <Btn size="xs" variant="outline" onClick={() => void beginEditWhoami()}>
                        重新读取
                      </Btn>
                    }
                  >
                    {whoamiError}
                  </AlertBanner>
                )}
                <div className="flex shrink-0 items-center justify-end gap-2">
                  <Btn
                    size="xs"
                    variant="outline"
                    disabled={savingWhoami}
                    onClick={() => {
                      setEditingWhoami(false);
                      setWhoamiError("");
                    }}
                  >
                    取消
                  </Btn>
                  <Btn size="xs" variant="solid" data-testid="whoami-save-btn" loading={savingWhoami} onClick={() => void saveWhoami()}>
                    ⌘S 保存
                  </Btn>
                </div>
              </div>
            ) : (
              <div
                data-testid="memory-whoami-scroll"
                className="mt-3 min-h-0 flex-1 overflow-y-auto break-words pr-1"
              >
                <MarkdownBody
                  text={expanded ? ctx.fullContent : ctx.content}
                  nodeId={nodeId}
                  projectId={defaultProjectId}
                  messageId="kb:我是谁.md"
                  kbDocPath="我是谁.md"
                  onOpenKbDoc={openKbDoc}
                />
              </div>
            )}
          </Card>
        </div>
        {!changesCollapsed && historyPane.separator}
        <section
          id={historyPane.paneId}
          data-testid="memory-history-sidebar"
          className={cn("min-h-0 min-w-0 shrink-0", changesCollapsed ? "w-11" : "w-full @min-[740px]:w-[var(--pane-width)]")}
        >
          {changesCollapsed ? (
            <Card className="flex h-full min-h-0 flex-col overflow-hidden">
              <button
                type="button"
                aria-expanded={false}
                aria-label="展开记忆变更"
                title="展开记忆变更"
                onClick={() => setChangesCollapsed(false)}
                className="flex h-full w-full flex-col items-center gap-2 py-3 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              >
                <span className="[writing-mode:vertical-rl] tracking-wide">记忆变更 ({totalHistory})</span>
                <span className="mt-auto font-medium">展开</span>
              </button>
            </Card>
          ) : (
            <Card className="flex h-full min-h-0 flex-col overflow-hidden">
              <div className="shrink-0 border-b px-3.5 py-3">
                <div className="flex items-center gap-2">
                  <h3 className="min-w-0 truncate font-medium">记忆变更</h3>
                  <Tag>{historyFilter === "core" ? coreCount : totalHistory}</Tag>
                  <Btn
                    size="xs"
                    className="ml-auto"
                    aria-expanded={true}
                    aria-label="收起记忆变更"
                    title="收起记忆变更栏"
                    onClick={() => setChangesCollapsed(true)}
                  >
                    收起
                  </Btn>
                </div>
                <div className="mt-2.5 grid grid-cols-2 gap-1.5" role="tablist" aria-label="记忆变更分类筛选">
                  {([
                    ["core", "核心结论", coreCount],
                    ["all", "全部含同步", totalHistory],
                  ] as const).map(([key, label, count]) => {
                    const active = historyFilter === key;
                    return (
                      <button
                        key={key}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        data-testid={`memory-history-filter-${key}`}
                        onClick={() => setHistoryFilter(key)}
                        className={cn(
                          "flex h-7 min-w-0 items-center justify-between gap-1.5 whitespace-nowrap rounded-md px-2.5 text-[11.5px] transition-colors",
                          active
                            ? "bg-accent font-medium text-foreground shadow-2xs"
                            : "bg-secondary/65 text-muted-foreground hover:bg-accent/70 hover:text-foreground",
                        )}
                      >
                        <span className="truncate">{label}</span>
                        <span className="num shrink-0 text-[10.5px] opacity-75">{count}</span>
                      </button>
                    );
                  })}
                </div>
                <SearchInput
                  size="sm"
                  value={historyQuery}
                  onChange={setHistoryQuery}
                  placeholder="搜索记忆变更、文件或来源…"
                  aria-label="搜索记忆变更"
                  data-testid="memory-history-search"
                  className="mt-2 w-full"
                />
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto p-3">
                {!mergedHistory.length &&
                  (historyNeedle ? (
                    <div className="rounded-lg bg-accent/45 p-3 text-xs text-muted-foreground">
                      <p>没有匹配的记忆变更记录</p>
                      <Btn size="xs" variant="outline" className="mt-2" onClick={() => setHistoryQuery("")}>
                        清除搜索
                      </Btn>
                    </div>
                  ) : historyFilter === "core" && coreCount === 0 && totalHistory > 0 ? (
                    <div className="rounded-lg bg-accent/45 p-3 text-xs text-muted-foreground">
                      <p>{`近期没有核心结论变动（另有 ${totalHistory} 条例行同步/备份已自动收起）`}</p>
                      <Btn size="xs" variant="outline" className="mt-2" onClick={() => setHistoryFilter("all")}>
                        查看全部含同步
                      </Btn>
                    </div>
                  ) : (
                    <p className="text-xs text-muted-foreground">{totalHistory ? "这一类近期没有变更记录" : "还没有变更记录"}</p>
                  ))}
                <div className={mergedHistory.length ? "space-y-2.5" : ""}>
                  {mergedHistory.map((row) => {
                    const h = row.entry;
                    const docNames = h.paths.map((p) => memoryDocBase(p) || p);
                    const isBackup = row.category === "backup";
                    const canRevert = h.source !== "git" && h.revertable !== false;
                    return (
                      <article
                        key={`${h.source}:${h.changeId}`}
                        data-testid="memory-history-card"
                        className="space-y-2 break-words rounded-xl border border-border/80 bg-card p-3 shadow-[0_1px_2px_rgba(0,0,0,0.03)] transition-colors hover:border-border dark:shadow-none"
                      >
                        <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                            <Tag>{row.human.categoryLabel}</Tag>
                            {isBackup && <Tag>只读</Tag>}
                          </div>
                          <time className="num shrink-0 whitespace-nowrap">
                            {new Date(h.createdAt).toLocaleString("zh-CN", {
                              month: "numeric",
                              day: "numeric",
                              hour: "2-digit",
                              minute: "2-digit",
                            })}
                          </time>
                        </div>
                        <p className="text-[12.5px] font-medium leading-snug text-foreground">{row.human.headline}</p>
                        {docNames.length > 0 && (
                          <div className="flex flex-wrap items-center gap-1">
                            {docNames.slice(0, 6).map((name, idx) => (
                              <Tag key={`${h.changeId}:${idx}`}>{name}</Tag>
                            ))}
                            {docNames.length > 6 && <Tag>+{docNames.length - 6}</Tag>}
                          </div>
                        )}
                        <div className="flex items-center justify-between gap-2 border-t border-border/60 pt-2">
                          <span className="truncate text-[11px] text-muted-foreground" title={isBackup ? "自动备份" : actorLabel(h.by)}>
                            {isBackup ? "自动备份" : actorLabel(h.by)}
                          </span>
                          <div className="flex shrink-0 items-center gap-1.5">
                            <Btn
                              size="xs"
                              variant="outline"
                              disabled={!!busy}
                              loading={busy === "detail:" + h.changeId}
                              onClick={() => run("detail:" + h.changeId, async () => setDetail(await wb.getHistoryDetail(nodeId, h.changeId)))}
                            >
                              查看差异
                            </Btn>
                            {canRevert && (
                              <Btn
                                size="xs"
                                disabled={!!busy || !!h.revertedAt}
                                loading={busy === "revert:" + h.changeId}
                                title={
                                  h.revertedAt
                                    ? "这次改动已经退回过了"
                                    : "撤销这次改动，恢复到改动前；退回本身也会留下一条记录"
                                }
                                onClick={() =>
                                  run("revert:" + h.changeId, () => wb.revertMemoryChange(nodeId, h.changeId), "已退回这次改动")
                                }
                              >
                                {h.revertedAt ? "已退回" : "一键退回"}
                              </Btn>
                            )}
                          </div>
                        </div>
                      </article>
                    );
                  })}
                </div>
              </div>
            </Card>
          )}
        </section>
      </div>
      {detail && (
        <Modal open wide onClose={() => setDetail(undefined)} title="变更摘要">
          <div className="space-y-3">
            {detail.files.map((f) => {
              const summary = summarizeFileDiff(f.relPath, f.diffLines);
              return (
                <section key={f.relPath} className="rounded-xl bg-secondary/55 p-3.5 text-xs">
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <h4 className="font-medium text-foreground">{summary.title}</h4>
                    <span className="text-[11px] text-muted-foreground">{summary.oneLine}</span>
                  </div>
                  {summary.highlights.length > 0 && (
                    <ul className="mt-2 space-y-1 text-foreground/85">
                      {summary.highlights.map((line, i) => (
                        <li key={i} className="flex items-start gap-1.5 leading-5">
                          <span className="mt-2 size-1 shrink-0 rounded-full bg-muted-foreground" />
                          <span>{line}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                  <details className="mt-2.5 text-[11px] text-muted-foreground">
                    <summary className="cursor-pointer select-none hover:text-foreground">查看原始对比</summary>
                    <pre className="mt-2 whitespace-pre-wrap break-words rounded-lg bg-background p-2.5 text-[11px]">
                      {readableDiff(f.diffLines).map((l, i) => (
                        <span
                          key={i}
                          className={
                            l.type === "add"
                              ? "block bg-ok/10 text-foreground"
                              : l.type === "del"
                                ? "block bg-destructive/10 text-muted-foreground line-through"
                                : "block text-muted-foreground"
                          }
                        >
                          {{ add: "+ ", del: "- ", ctx: "  " }[l.type]}
                          {l.text}
                        </span>
                      ))}
                    </pre>
                  </details>
                </section>
              );
            })}
          </div>
        </Modal>
      )}
    </>
  );
}

export function MemoryView({
  askWithDoc,
  kbJumpTarget,
  morningJumpSeq,
  openThread,
}: {
  askWithDoc: Ask;
  kbJumpTarget?: KbJumpTarget;
  morningJumpSeq?: number;
  openThread?: (nodeId: string, threadId: string) => void;
}) {
  const page = wb.usePageNode();
  const { nodeId } = page;
  const returnToMorningSeq = useMorningSessionStore((s) => s.returnToMorningSeq);
  const [tab, setTab] = useUiPersistedState<MemoryTab>(
    "syn-ui:memory-tab",
    kbJumpTarget ? "kb" : "morning",
    isMemoryTab,
  );
  const [kbTarget, setKbTarget] = useState<KbJumpTarget | undefined>(kbJumpTarget);
  const [refresh, bump] = useState(0);
  const [manualRefreshing, setManualRefreshing] = useState(false);
  const activeKbPathRef = useRef<string>(kbJumpTarget?.relPath ?? "");

  useEffect(() => {
    if (!kbJumpTarget) return;
    if (kbJumpTarget.nodeId && kbJumpTarget.nodeId !== nodeId) {
      page.choose(kbJumpTarget.nodeId);
    }
    setKbTarget(kbJumpTarget);
    setTab("kb");
  }, [kbJumpTarget?.seq]);

  useEffect(() => {
    if (morningJumpSeq || returnToMorningSeq) setTab("morning");
  }, [morningJumpSeq, returnToMorningSeq, setTab]);

  useEffect(() => {
    useMorningSessionStore.getState().setActiveMemoryTab(tab);
  }, [tab]);

  const version = wb.useWorkbench((s) => s.memoryVersion) + refresh;
  const state = wb.useNodeRead(
    nodeId,
    version,
    useCallback((s: AbortSignal) => wb.loadMemoryState(nodeId, s), [nodeId]),
  );
  const morning = wb.useNodeRead(
    tab === "morning" ? nodeId : "",
    version,
    useCallback((s: AbortSignal) => wb.getMorningReport(nodeId, {}, s), [nodeId]),
  );
  const freshness = classifyKbPrimaryFreshness(state?.data?.kbSyncStatus);
  const freshnessHeader =
    freshness.tier === "online" ? (
      <span
        data-testid="kb-freshness-status"
        data-freshness-tier="online"
        className="inline-block max-w-full truncate whitespace-nowrap text-xs text-muted-foreground"
        title={freshness.headerText}
      >
        {freshness.headerText}
      </span>
    ) : freshness.tier === "gray_le_1h" ? (
      <span
        data-testid="kb-freshness-status"
        data-freshness-tier="gray_le_1h"
        title={freshness.headerText}
        className="inline-flex max-w-full items-center truncate whitespace-nowrap rounded-full hairline bg-muted/50 px-2 py-0.5 text-[11px] text-muted-foreground"
      >
        {freshness.headerText}
      </span>
    ) : freshness.tier === "amber_1h_4h" ? (
      <span
        data-testid="kb-freshness-status"
        data-freshness-tier="amber_1h_4h"
        title={freshness.bannerText}
        className="inline-flex max-w-full items-center truncate whitespace-nowrap rounded-full border border-warn/40 bg-warn/10 px-2 py-0.5 text-[11px] text-warn"
      >
        {freshness.headerText}
      </span>
    ) : freshness.tier === "unhealthy" ? (
      <span
        data-testid="kb-freshness-status"
        data-freshness-tier="unhealthy"
        className="inline-flex max-w-full items-center truncate whitespace-nowrap rounded-full border border-destructive/40 bg-destructive/10 px-2 py-0.5 text-[11px] text-destructive"
      >
        {freshness.headerText}
      </span>
    ) : undefined;

  function jumpToKbDoc(relPath: string) {
    setKbTarget({ relPath, seq: Date.now() });
    setTab("kb");
  }

  async function handleManualRefresh() {
    if (!nodeId || manualRefreshing) return;
    setManualRefreshing(true);
    try {
      const targetPath = tab === "kb" && activeKbPathRef.current ? activeKbPathRef.current : "我是谁.md";
      await wb.readKbDoc(nodeId, targetPath, { fresh: true });
      bump((n) => n + 1);
    } catch (e) {
      toast.error(wb.errorLabel(e));
    } finally {
      setManualRefreshing(false);
    }
  }

  return (
    <PageShell
      data-testid="memory-view"
      scroll={false}
      contentClassName="p-0"
      className="@container text-[13px]"
      header={<PageHeader title="知识" sub={freshnessHeader} />}
      subBar={
        <PageSubBar
          left={
            nodeId && (
              <Seg
                value={tab}
                onChange={setTab}
                options={[
                  { v: "morning", l: "晨报" },
                  { v: "mem", l: "长期记忆" },
                  { v: "kb", l: "知识库" },
                ]}
              />
            )
          }
          right={
            <>
              <NodePicker page={page} />
              {nodeId && (
                <Btn
                  size="xs"
                  variant="outline"
                  data-testid="memory-refresh-btn"
                  loading={manualRefreshing}
                  onClick={() => void handleManualRefresh()}
                  title="向远端知识主本对齐并刷新本机镜像（1.2 秒预算）"
                >
                  {!manualRefreshing && <RefreshCw size={12} />}
                  立即刷新
                </Btn>
              )}
            </>
          }
        />
      }
    >
      {/* Single 3-in-1 Hoisted Dismissible Sync Banner */}
      {nodeId && state?.data?.kbSyncStatus && (
        <KbSyncNoticeBanner status={state.data.kbSyncStatus} className="mx-5 mt-3 shrink-0" />
      )}

      {!nodeId ? (
        <EmptyState className="m-auto" icon={<BookOpen size={22} />} title="没有在线的机器" hint="机器连上后自动显示" />
      ) : tab === "kb" ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <Library
            key={nodeId}
            nodeId={nodeId}
            version={version}
            ask={askWithDoc}
            initialTarget={kbTarget}
            kbSyncStatus={state?.data?.kbSyncStatus}
            onSaved={() => bump((n) => n + 1)}
            onActivePathChange={(p) => {
              activeKbPathRef.current = p;
            }}
          />
        </div>
      ) : tab === "morning" ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {morning?.data ? (
            <MorningBriefingView
              nodeId={nodeId}
              report={morning.data}
              reload={() => bump((n) => n + 1)}
              openMemory={() => setTab("mem")}
              openKbDoc={jumpToKbDoc}
              openThread={openThread}
              askWithDoc={askWithDoc}
            />
          ) : morning?.error ? (
            <EmptyState
              className="m-auto"
              title="晨报暂时读不出来"
              hint={morning.error}
              action={
                <Btn variant="outline" onClick={() => bump((n) => n + 1)}>
                  重试
                </Btn>
              }
            />
          ) : (
            <p className="m-auto text-xs text-muted-foreground">正在读取晨报…</p>
          )}
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 overflow-hidden">
          {state?.data ? (
            <MemoryPanel
              key={nodeId}
              nodeId={nodeId}
              state={state.data}
              reload={() => bump((n) => n + 1)}
              openKbDoc={jumpToKbDoc}
            />
          ) : state?.error ? (
            <EmptyState
              className="m-auto"
              title="知识暂时读不出来"
              hint={state.error}
              action={
                <Btn variant="outline" onClick={() => bump((n) => n + 1)}>
                  重试
                </Btn>
              }
            />
          ) : (
            <p className="m-auto text-xs text-muted-foreground">正在读取知识…</p>
          )}
        </div>
      )}
    </PageShell>
  );
}
