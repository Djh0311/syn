import { InstallReviewNotice } from "./InstallReviewNotice";
import { reviewSkillInstall } from "../../../shared/externalInstallReview";
import { useCallback, useEffect, useMemo, useState } from "react";
import { BookOpen, FolderCode, MessageSquarePlus, RefreshCw, Server, Sparkles } from "lucide-react";
import type { SkillDetail, SkillSourceKind, SkillSummary } from "../../../shared/protocol";
import { resolveSkillDisplay } from "../../../shared/skillDisplayCatalog";
import * as wb from "../../store/workbenchStore";
import MarkdownBody from "../../widgets/ChatCore/MarkdownBody";
import { AlertBanner, Btn, Card, EmptyState, Modal, SearchInput, Tag, cn } from "../../ui";

type SkillSourceFilter = "all" | SkillSourceKind;

const SOURCE_ORDER: readonly SkillSourceKind[] = [
  "agents",
  "claude",
  "codex",
  "gemini",
  "antigravity-builtin",
  "project",
];

const SOURCE_FILTER_LABELS: Record<SkillSourceKind, string> = {
  agents: "Agents",
  claude: "Claude",
  codex: "Codex",
  gemini: "Gemini",
  "antigravity-builtin": "Antigravity 内置",
  project: "项目",
};

function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function sourceBadgeClass(kind: SkillSourceKind): string {
  if (kind === "project") return "bg-primary/10 text-primary";
  if (kind === "antigravity-builtin") return "bg-ok/12 text-ok";
  if (kind === "claude") return "bg-warn/14 text-warn";
  return "bg-secondary text-muted-foreground";
}

function SkillGlyph({ kind }: { kind: SkillSourceKind }) {
  if (kind === "project") {
    return (
      <span className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
        <FolderCode size={16} aria-hidden />
      </span>
    );
  }
  return (
    <span className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg bg-secondary text-foreground/80">
      <Sparkles size={16} aria-hidden />
    </span>
  );
}

const reviewSkill = (detail: SkillDetail) => reviewSkillInstall({
  source: detail.primarySource, path: detail.path, content: detail.content,
});

export function SkillsResourceView({
  nodeId,
  openMachines,
  onUseSkill,
  onCountChange,
}: {
  nodeId: string;
  openMachines: () => void;
  onUseSkill: (skill: SkillSummary, targetNodeId: string) => void;
  onCountChange?: (count: number) => void;
}) {
  const [revision, setRevision] = useState(0);
  const [sourceFilter, setSourceFilter] = useState<SkillSourceFilter>("all");
  const [query, setQuery] = useState("");
  const [useAfterCheck, setUseAfterCheck] = useState(false);
  const [viewingId, setViewingId] = useState<string | null>(null);
  const [detailState, setDetailState] = useState<{
    id: string;
    loading: boolean;
    data?: SkillDetail;
    error?: string;
  } | null>(null);

  const node = wb.useWorkbench((s) => (nodeId ? s.nodes[nodeId] : undefined));
  const nodeOnline = Boolean(node && node.status === "online");
  const machineLabel = node?.config.label || node?.snapshot?.machine.displayName || nodeId;

  const listRead = wb.useNodeRead(
    nodeId,
    revision,
    useCallback((signal: AbortSignal) => wb.client(nodeId).listSkills(signal), [nodeId]),
  );

  const items = useMemo(() => listRead?.data?.items ?? [], [listRead?.data?.items]);

  useEffect(() => {
    if (listRead?.data) {
      onCountChange?.(listRead.data.items.length);
    }
  }, [listRead?.data, onCountChange]);

  useEffect(() => {
    setViewingId(null);
    setDetailState(null);
    setSourceFilter("all");
  }, [nodeId]);

  useEffect(() => {
    if (!viewingId || !nodeId) {
      setDetailState(null);
      return;
    }
    const controller = new AbortController();
    setDetailState({ id: viewingId, loading: true });
    wb.client(nodeId)
      .getSkillDetail(viewingId, controller.signal)
      .then((detail) => {
        if (controller.signal.aborted) return;
        if (useAfterCheck) {
          const check = reviewSkill(detail);
          if (!check.blockers.length && !check.risks.length) {
            setViewingId(null);
            onUseSkill(detail, nodeId);
            return;
          }
        }
        setDetailState({ id: viewingId, loading: false, data: detail });
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setDetailState({ id: viewingId, loading: false, error: wb.errorLabel(err) });
      });
    return () => controller.abort();
  }, [viewingId, nodeId, revision, useAfterCheck, onUseSkill]);

  const sourceCounts = useMemo(() => {
    const counts = new Map<SkillSourceKind, number>();
    for (const item of items) {
      const kinds = new Set<SkillSourceKind>([item.primarySource, ...item.sources.map((s) => s.kind)]);
      for (const kind of kinds) {
        counts.set(kind, (counts.get(kind) ?? 0) + 1);
      }
    }
    return SOURCE_ORDER.filter((k) => (counts.get(k) ?? 0) > 0).map((kind) => ({
      kind,
      label: SOURCE_FILTER_LABELS[kind],
      count: counts.get(kind) ?? 0,
    }));
  }, [items]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return items.filter((item) => {
      if (sourceFilter !== "all") {
        const hasSource = item.primarySource === sourceFilter || item.sources.some((s) => s.kind === sourceFilter);
        if (!hasSource) return false;
      }
      if (!q) return true;
      const display = resolveSkillDisplay(item);
      return [
        item.displayName ?? display.displayName,
        item.summaryZh ?? display.summaryZh,
        ...display.keywords,
        item.name,
        item.description,
        item.path,
        item.primarySourceLabel,
        item.projectName ?? "",
        item.machineName,
        ...item.sources.flatMap((s) => [s.label, s.path, s.projectName ?? ""]),
      ].some((v) => v.toLowerCase().includes(q));
    });
  }, [items, sourceFilter, query]);

  const viewingSummary = viewingId ? items.find((item) => item.id === viewingId) ?? null : null;
  const modalSkill = detailState?.id === viewingId && detailState.data ? detailState.data : viewingSummary;
  const modalDisplay = modalSkill ? resolveSkillDisplay(modalSkill) : null;
  const review = detailState?.id === viewingId && detailState.data ? reviewSkill(detailState.data) : null;

  if (!nodeId) {
    return (
      <Card>
        <EmptyState
          icon={<BookOpen size={22} />}
          title="没有在线的机器"
          hint="先连接一台机器，即可只读浏览该机器及已登记项目中的全部 Skill。"
          action={
            <Btn variant="solid" onClick={openMachines}>
              管理机器
            </Btn>
          }
        />
      </Card>
    );
  }

  return (
    <div data-testid="skills-resource-view" className="w-full min-w-0 space-y-4 overflow-x-hidden">
      {!nodeOnline && (
        <AlertBanner variant="warning">
          当前选中的机器「{machineLabel}」处于离线状态，无法加载 Skill 列表或带入对话。
        </AlertBanner>
      )}
      {listRead?.error && (
        <AlertBanner variant="warning">
          Skill 列表读取失败：{listRead.error}
        </AlertBanner>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div
          role="group"
          aria-label="Skill 来源筛选"
          data-testid="skills-source-filters"
          className="flex min-w-0 flex-wrap items-center gap-1.5"
        >
          <button
            type="button"
            aria-pressed={sourceFilter === "all"}
            data-testid="skills-filter-all"
            onClick={() => setSourceFilter("all")}
            className={cn(
              "inline-flex h-7 shrink-0 items-center whitespace-nowrap rounded-full px-2.5 text-xs transition-colors",
              sourceFilter === "all"
                ? "hairline bg-card font-semibold text-foreground shadow-xs"
                : "text-muted-foreground hover:bg-secondary hover:text-foreground",
            )}
          >
            全部 <span className="num ml-1 text-[11px] opacity-70">({items.length})</span>
          </button>
          {sourceCounts.map(({ kind, label, count }) => {
            const active = sourceFilter === kind;
            return (
              <button
                key={kind}
                type="button"
                aria-pressed={active}
                data-testid={`skills-filter-${kind}`}
                onClick={() => setSourceFilter(kind)}
                className={cn(
                  "inline-flex h-7 shrink-0 items-center whitespace-nowrap rounded-full px-2.5 text-xs transition-colors",
                  active
                    ? "hairline bg-card font-semibold text-foreground shadow-xs"
                    : "text-muted-foreground hover:bg-secondary hover:text-foreground",
                )}
              >
                <span>{label}</span>
                <span className="num ml-1 text-[11px] opacity-70">({count})</span>
              </button>
            );
          })}
        </div>

        <div className="ml-auto flex min-w-0 max-w-full flex-wrap items-center gap-2">
          <SearchInput
            value={query}
            onChange={setQuery}
            placeholder="搜索 Skill 名称、用途或路径…"
            aria-label="搜索 Skill"
            data-testid="skills-search-input"
            className="min-w-0 max-w-full w-48 sm:w-56"
          />
          <Btn
            size="sm"
            variant="outline"
            data-testid="skills-refresh-btn"
            onClick={() => setRevision((n) => n + 1)}
          >
            <RefreshCw size={12} aria-hidden />
            刷新
          </Btn>
        </div>
      </div>

      {!listRead?.data && !listRead?.error ? (
        <p className="text-xs text-muted-foreground">正在扫描本机与项目中的 Skill…</p>
      ) : filtered.length === 0 ? (
        <Card>
          <EmptyState
            icon={<BookOpen size={22} />}
            title={query || sourceFilter !== "all" ? "没有匹配的 Skill" : "暂未发现 Skill"}
            hint={
              query || sourceFilter !== "all"
                ? "可清除筛选条件查看该机器扫描到的全部 Skill。"
                : "支持只读发现 .agents / .claude / .codex / .gemini 及项目目录中的 SKILL.md。"
            }
            action={
              query || sourceFilter !== "all" ? (
                <Btn
                  variant="outline"
                  onClick={() => {
                    setQuery("");
                    setSourceFilter("all");
                  }}
                >
                  清除筛选
                </Btn>
              ) : undefined
            }
          />
        </Card>
      ) : (
        <div
          data-testid="skills-grid"
          className="grid min-w-0 grid-cols-1 gap-3 md:grid-cols-2"
        >
          {filtered.map((skill) => {
            const display = resolveSkillDisplay(skill);
            const displayName = skill.displayName || display.displayName;
            const uniqueSourceTags = Array.from(
              new Map(skill.sources.map((s) => [`${s.kind}:${s.projectId ?? ""}`, s])).values(),
            );
            return (
              <article
                key={skill.id}
                data-testid={`skill-card-${skill.id}`}
                onClick={() => { setUseAfterCheck(false); setViewingId(skill.id); }}
                className="group flex min-h-[136px] min-w-0 cursor-pointer flex-col overflow-hidden rounded-xl border border-border/80 bg-card p-4 shadow-[0_1px_2px_rgba(0,0,0,0.03)] transition-colors hover:border-border hover:bg-accent/25 dark:shadow-none"
              >
                <div className="flex min-w-0 items-start justify-between gap-2.5">
                  <div className="flex min-w-0 flex-1 items-center gap-2.5">
                    <SkillGlyph kind={skill.primarySource} />
                    <div className="min-w-0 flex-1">
                      <button
                        type="button"
                        aria-label={`查看 Skill ${displayName}`}
                        title={displayName}
                        onClick={(e) => {
                          e.stopPropagation();
                          setViewingId(skill.id);
                        }}
                        className="block max-w-full truncate text-left text-[13.5px] font-semibold leading-snug text-foreground"
                      >
                        {displayName}
                      </button>
                      {displayName !== skill.name && (
                        <p className="mt-0.5 truncate font-mono text-[10px] text-muted-foreground" title={skill.name}>{skill.name}</p>
                      )}
                      <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-muted-foreground">
                        <Server size={10} aria-hidden className="shrink-0 opacity-75" />
                        <span className="truncate">{skill.machineName}</span>
                        <span>·</span>
                        <span className="num shrink-0">{formatByteSize(skill.totalDirSizeBytes)}</span>
                        <span>·</span>
                        <span className="num shrink-0">{skill.fileCount} 文件</span>
                      </div>
                    </div>
                  </div>
                  <div className="flex max-w-[46%] shrink-0 flex-wrap items-center justify-end gap-1">
                    {uniqueSourceTags.map((src) => (
                      <Tag
                        key={`${src.kind}:${src.projectId ?? ""}`}
                        className={cn("whitespace-nowrap", sourceBadgeClass(src.kind))}
                      >
                        {src.label}
                      </Tag>
                    ))}
                  </div>
                </div>

                <p className="mt-2.5 line-clamp-2 text-xs leading-relaxed text-muted-foreground">
                  {skill.summaryZh || display.summaryZh}
                </p>

                <div
                  className="mt-auto flex min-w-0 flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2.5"
                  onClick={(e) => e.stopPropagation()}
                >
                  <span
                    title={skill.path}
                    className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground/85"
                  >
                    {skill.path}
                  </span>
                  <div className="flex shrink-0 items-center gap-1">
                    <Btn
                      size="xs"
                      variant="solid"
                      data-testid={`skill-use-btn-${skill.id}`}
                      title="查看来源、权限和风险，核对后可带入草稿"
                      onClick={() => { setUseAfterCheck(true); setViewingId(skill.id); }}
                    >
                      <MessageSquarePlus size={11} aria-hidden />
                      带入对话
                    </Btn>
                    <Btn
                      size="xs"
                      variant="outline"
                      data-testid={`skill-view-btn-${skill.id}`}
                      onClick={() => { setUseAfterCheck(false); setViewingId(skill.id); }}
                    >
                      查看
                    </Btn>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {viewingId && modalSkill && (
        <Modal
          open
          wide
          onClose={() => setViewingId(null)}
          title={modalSkill.displayName || modalDisplay?.displayName || modalSkill.name}
          footer={
            <>
              <span className="mr-auto truncate text-xs text-muted-foreground">
                只读浏览 · {modalSkill.machineName} · {formatByteSize(modalSkill.totalDirSizeBytes)}（{modalSkill.fileCount} 文件）
              </span>
              <Btn variant="outline" onClick={() => setViewingId(null)}>
                关闭
              </Btn>
              <Btn
                variant="solid"
                data-testid="skill-modal-use-btn"
                disabled={!review || !!review.blockers.length}
                onClick={() => {
                  setViewingId(null);
                  onUseSkill(modalSkill, nodeId);
                }}
              >
                <MessageSquarePlus size={13} aria-hidden />
                带入对话
              </Btn>
            </>
          }
        >
          <div className="mb-3 space-y-2 border-b border-border/60 pb-3">
            {(modalSkill.displayName || modalDisplay?.displayName) !== modalSkill.name && (
              <p className="break-all font-mono text-xs text-muted-foreground">{modalSkill.name}</p>
            )}
            <p className="line-clamp-2 break-words text-xs text-muted-foreground">{modalSkill.summaryZh || modalDisplay?.summaryZh}</p>
            <div className="flex flex-wrap items-center gap-1.5">
              <Tag className="bg-secondary/75 text-muted-foreground">只读</Tag>
              {modalSkill.sources.map((src) => (
                <Tag key={`${src.kind}:${src.path}`} className={cn("whitespace-nowrap", sourceBadgeClass(src.kind))}>
                  {src.label}
                </Tag>
              ))}
            </div>
            <div className="space-y-1 text-[11px] text-muted-foreground">
              {modalSkill.sources.map((src) => (
                <div key={`${src.kind}:${src.path}`} className="flex items-center gap-2">
                  <span className="shrink-0 font-medium text-foreground/80">{src.label}:</span>
                  <span className="min-w-0 truncate font-mono">{src.path}</span>
                </div>
              ))}
            </div>
          </div>

          {detailState?.id === viewingId && detailState.loading ? (
            <p className="py-4 text-xs text-muted-foreground">正在读取 SKILL.md 正文…</p>
          ) : detailState?.id === viewingId && detailState.error ? (
            <AlertBanner variant="error">Skill 正文读取失败：{detailState.error}</AlertBanner>
          ) : detailState?.id === viewingId && detailState.data ? (
            <div data-testid="skill-detail-markdown">
              {review && <InstallReviewNotice review={review} />}
              <MarkdownBody text={detailState.data.content} />
            </div>
          ) : null}
        </Modal>
      )}
    </div>
  );
}
