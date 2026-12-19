import { useCallback, useMemo, useState } from "react";
import { ChevronDown, ChevronUp, Clapperboard, CodeXml, Copy, FolderOpen, Layers, NotebookText, Plus } from "lucide-react";
import { toast } from "sonner";
import type { HarnessTemplate, ProjectHarnessTemplateAlignment } from "../../../shared/contracts/projectHarnessVerify";
import * as wb from "../../store/workbenchStore";
import { AlertBanner, Btn, Card, EmptyState, SearchInput, Tag, cn } from "../../ui";
import { HarnessTemplateProjectPanel } from "./HarnessTemplateProjectPanel";
import {
  CloneTemplateModal,
  ProjectConfigsModal,
  TemplateDetailModal,
  UseTemplateModal,
} from "./HarnessResourceModals";

type TemplateCategoryFilter = "all" | "builtin" | "cloned";

function TemplateGlyph({ template }: { template: HarnessTemplate }) {
  if (template.source === "cloned") {
    return (
      <span className="inline-flex size-9 shrink-0 items-center justify-center rounded-xl bg-warn/14 text-warn">
        <Copy size={18} aria-hidden />
      </span>
    );
  }
  if (template.templateId === "sw") {
    return (
      <span className="inline-flex size-9 shrink-0 items-center justify-center rounded-xl bg-primary/12 text-primary">
        <CodeXml size={18} aria-hidden />
      </span>
    );
  }
  if (template.templateId === "vid") {
    return (
      <span className="inline-flex size-9 shrink-0 items-center justify-center rounded-xl bg-accent text-foreground">
        <Clapperboard size={18} aria-hidden />
      </span>
    );
  }
  return (
    <span className="inline-flex size-9 shrink-0 items-center justify-center rounded-xl bg-ok/14 text-ok">
      <NotebookText size={18} aria-hidden />
    </span>
  );
}

export function HarnessResourceView({
  nodeId,
  openMachines,
}: {
  nodeId: string;
  openMachines: () => void;
}) {
  const [revision, setRevision] = useState(0);
  const [category, setCategory] = useState<TemplateCategoryFilter>("all");
  const [query, setQuery] = useState("");
  const [detailTarget, setDetailTarget] = useState<{ templateId: string; version?: string } | null>(null);
  const [cloneOpen, setCloneOpen] = useState(false);
  const [expandedTemplates, setExpandedTemplates] = useState<Set<string>>(() => new Set());
  const [busyProjectId, setBusyProjectId] = useState<string | null>(null);
  const [useModalState, setUseModalState] = useState<{
    mode: "existing" | "new";
    projectId?: string;
    templateId?: string;
    version?: string;
  } | null>(null);
  const [configsModalState, setConfigsModalState] = useState<{
    filterTemplateId?: string | null;
    commandsProjectId?: string | null;
  } | null>(null);

  const node = wb.useWorkbench((s) => (nodeId ? s.nodes[nodeId] : undefined));
  const projects = useMemo(() => node?.snapshot?.projects ?? [], [node?.snapshot?.projects]);

  const templatesRead = wb.useNodeRead(
    nodeId,
    revision,
    useCallback((signal: AbortSignal) => wb.client(nodeId).listHarnessTemplates(signal), [nodeId]),
  );
  const alignmentsRead = wb.useNodeRead(
    nodeId,
    revision,
    useCallback((signal: AbortSignal) => wb.client(nodeId).listHarnessProjectAlignments(signal), [nodeId]),
  );

  const templates = useMemo(() => templatesRead?.data ?? [], [templatesRead?.data]);
  const alignments = useMemo(() => (alignmentsRead?.data ?? []).map((row) => ({
    ...row,
    projectName: row.projectName || projects.find((p) => p.projectId === row.projectId)?.name,
  })), [alignmentsRead?.data, projects]);

  const counts = useMemo(() => {
    const builtin = templates.filter((t) => t.source === "builtin").length;
    const cloned = templates.filter((t) => t.source === "cloned").length;
    return { all: templates.length, builtin, cloned };
  }, [templates]);

  const { boundByTemplate, candidatesByTemplate, unmatchedUnbound } = useMemo(() => {
    const boundByTemplate = new Map<string, ProjectHarnessTemplateAlignment[]>();
    const candidatesByTemplate = new Map<string, ProjectHarnessTemplateAlignment[]>();
    const unmatchedUnbound: ProjectHarnessTemplateAlignment[] = [];
    for (const al of alignments) {
      const bound = al.recognitionState === "bound" || al.recognitionState === "partial_missing" ||
        (al.recognitionState == null && !!al.templateId && al.status !== "uninstalled");
      if (bound && al.templateId) {
        const rows = boundByTemplate.get(al.templateId) ?? [];
        rows.push(al);
        boundByTemplate.set(al.templateId, rows);
      } else if (al.recognitionState === "unbound_detected") {
        if (!al.candidateTemplateIds?.length) unmatchedUnbound.push(al);
        for (const templateId of new Set(al.candidateTemplateIds ?? [])) {
          const rows = candidatesByTemplate.get(templateId) ?? [];
          rows.push(al);
          candidatesByTemplate.set(templateId, rows);
        }
      }
    }
    return { boundByTemplate, candidatesByTemplate, unmatchedUnbound };
  }, [alignments]);

  async function bindOnly(projectId: string, templateId: string, version: string) {
    if (busyProjectId) return;
    setBusyProjectId(projectId);
    try {
      await wb.client(nodeId).bindProjectHarnessTemplate(projectId, { templateId, version });
      toast.success("已绑定模板与版本，未改动目录文件");
      setRevision((n) => n + 1);
      wb.refreshOverviewAsync(nodeId);
    } catch (e) { toast.error(wb.errorLabel(e)); }
    finally { setBusyProjectId(null); }
  }

  const filteredTemplates = useMemo(() => {
    const q = query.trim().toLowerCase();
    return templates.filter((tpl) => {
      if (category === "builtin" && tpl.source !== "builtin") return false;
      if (category === "cloned" && tpl.source !== "cloned") return false;
      if (!q) return true;
      const haystack = [
        tpl.name,
        tpl.description,
        tpl.sourceProjectName ?? "",
        ...tpl.versions.flatMap((v) => [
          `v${v.version}`,
          ...v.items.flatMap((it) => [it.label, it.relPath, it.summary]),
        ]),
      ]
        .join(" ")
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [templates, category, query]);

  if (!nodeId) {
    return (
      <Card>
        <EmptyState
          icon={<Layers size={22} />}
          title="没有在线的机器"
          hint="先连接一台机器，即可查看和管理该机器上的项目 Harness 规范模板与验收命令。"
          action={
            <Btn variant="solid" onClick={openMachines}>
              管理机器
            </Btn>
          }
        />
      </Card>
    );
  }

  const detailTemplate = detailTarget
    ? templates.find((t) => t.templateId === detailTarget.templateId) ?? null
    : null;
  const existingNames = new Set(templates.map((t) => t.name));

  return (
    <div data-testid="harness-resource-view" className="space-y-4">
      {(templatesRead?.error || alignmentsRead?.error) && (
        <AlertBanner variant="warning">
          Harness 模板目录读取失败：{templatesRead?.error || alignmentsRead?.error}
        </AlertBanner>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div
          role="group"
          aria-label="模板分类"
          data-testid="harness-category-filters"
          className="flex flex-wrap items-center gap-1.5"
        >
          {(
            [
              ["all", "全部", counts.all],
              ["builtin", "内置", counts.builtin],
              ["cloned", "项目克隆", counts.cloned],
            ] as const
          ).map(([key, label, count]) => {
            const active = category === key;
            return (
              <button
                key={key}
                type="button"
                aria-pressed={active}
                data-testid={`harness-filter-${key}`}
                onClick={() => setCategory(key)}
                className={cn(
                  "inline-flex items-center gap-1 rounded-full px-3 py-1 text-xs font-medium transition-colors",
                  active
                    ? "bg-foreground text-background"
                    : "bg-secondary/75 text-muted-foreground hover:bg-secondary hover:text-foreground",
                )}
              >
                <span>{label}</span>
                <span className={cn("num text-[11px]", active ? "opacity-85" : "opacity-70")}>
                  ({count})
                </span>
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="w-56 sm:w-64">
            <SearchInput
              aria-label="搜索模板"
              data-testid="harness-search-input"
              value={query}
              onChange={setQuery}
              placeholder="搜索模板名称或内容…"
            />
          </div>
          <Btn
            variant="outline"
            data-testid="harness-open-project-configs"
            onClick={() => setConfigsModalState({ filterTemplateId: null })}
          >
            项目配置
          </Btn>
          <Btn
            variant="solid"
            data-testid="harness-open-clone"
            onClick={() => setCloneOpen(true)}
          >
            <Plus size={14} />
            从项目克隆
          </Btn>
        </div>
      </div>

      {filteredTemplates.length === 0 ? (
        <Card>
          <EmptyState
            icon={<FolderOpen size={22} />}
            title={query || category !== "all" ? "没有匹配的规范模板" : "暂无规范模板"}
            hint={
              query || category !== "all"
                ? "可清除筛选条件查看全部内置与克隆模板。"
                : "正在加载内置规范模板，或可从已有项目克隆。"
            }
            action={
              query || category !== "all" ? (
                <Btn
                  variant="outline"
                  onClick={() => {
                    setCategory("all");
                    setQuery("");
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
          data-testid="harness-template-grid"
          className="grid grid-cols-1 gap-3.5 md:grid-cols-2"
        >
          {filteredTemplates.map((tpl) => {
            const latestVer =
              tpl.versions.find((v) => v.version === tpl.latestVersion) ?? tpl.versions[0]!;
            const boundRows = boundByTemplate.get(tpl.templateId) ?? [];
            const candidateRows = candidatesByTemplate.get(tpl.templateId) ?? [];
            const isExpanded = expandedTemplates.has(tpl.templateId);
            return (
              <Card
                key={tpl.templateId}
                data-testid={`harness-template-card-${tpl.templateId}`}
                className="flex flex-col justify-between gap-3 p-4 transition-colors hover:border-border"
              >
                <div className="space-y-2">
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2.5">
                      <TemplateGlyph template={tpl} />
                      <button
                        type="button"
                        onClick={() => setDetailTarget({ templateId: tpl.templateId })}
                        className="truncate text-left text-[14px] font-semibold text-foreground hover:underline"
                      >
                        {tpl.name}
                      </button>
                    </div>
                    <Tag
                      className={
                        tpl.source === "cloned"
                          ? "bg-warn/14 text-warn"
                          : "bg-secondary text-muted-foreground"
                      }
                    >
                      {tpl.source === "cloned" ? "项目克隆" : "内置"}
                    </Tag>
                  </div>
                  <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">
                    {tpl.description}
                  </p>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/50 pt-2.5 text-xs">
                  <div className="flex flex-wrap items-center gap-2.5 text-muted-foreground">
                    <span>
                      v{latestVer.version} · {latestVer.items.length} 项
                    </span>
                    <button
                      type="button"
                      data-testid={`harness-toggle-projects-${tpl.templateId}`}
                      aria-expanded={isExpanded}
                      onClick={() => setExpandedTemplates((previous) => {
                        const next = new Set(previous);
                        if (next.has(tpl.templateId)) next.delete(tpl.templateId);
                        else next.add(tpl.templateId);
                        return next;
                      })}
                      className="inline-flex flex-wrap items-center gap-1 text-primary hover:underline"
                    >
                      <span>{boundRows.length} 个已绑定{candidateRows.length > 0 ? ` · ${candidateRows.length} 个未绑定候选` : ""}</span>
                      {isExpanded ? <ChevronUp size={13} aria-hidden /> : <ChevronDown size={13} aria-hidden />}
                    </button>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Btn
                      size="xs"
                      variant="outline"
                      data-testid={`harness-view-btn-${tpl.templateId}`}
                      onClick={() => setDetailTarget({ templateId: tpl.templateId })}
                    >
                      查看
                    </Btn>
                    <Btn
                      size="xs"
                      variant="solid"
                      data-testid={`harness-use-btn-${tpl.templateId}`}
                      onClick={() =>
                        setUseModalState({
                          mode: "existing",
                          templateId: tpl.templateId,
                          version: latestVer.version,
                        })
                      }
                    >
                      用于项目
                    </Btn>
                  </div>
                </div>
                {isExpanded && <HarnessTemplateProjectPanel
                  nodeLabel={node?.config.label || nodeId}
                  template={tpl}
                  boundRows={boundRows}
                  candidateRows={candidateRows}
                  busyProjectId={busyProjectId}
                  onBindOnly={(projectId, templateId, version) => void bindOnly(projectId, templateId, version)}
                  onPreviewFill={(projectId, templateId, version) => setUseModalState({ mode: "existing", projectId, templateId, version })}
                />}
              </Card>
            );
          })}
        </div>
      )}

      {unmatchedUnbound.length > 0 && (
        <Card className="space-y-2 p-3 text-xs" data-testid="harness-unmatched-projects">
          <h3 className="font-medium">检测到已有规范但未归属模板的项目（{unmatchedUnbound.length}）</h3>
          {unmatchedUnbound.map((row) => (
            <p key={row.projectId} className="break-all text-muted-foreground">
              {row.projectName || row.projectId} · {node?.config.label || nodeId} · 已有规范，未绑定（不猜测版本）
              {!!row.detectedFiles?.length && ` · ${row.detectedFiles.slice(0, 4).join("、")}`}
            </p>
          ))}
        </Card>
      )}

      <TemplateDetailModal
        template={detailTemplate}
        initialVersion={detailTarget?.version}
        usedCount={detailTemplate ? boundByTemplate.get(detailTemplate.templateId)?.length ?? 0 : 0}
        onClose={() => setDetailTarget(null)}
        onShowUsedProjects={(tid) => {
          setDetailTarget(null);
          setConfigsModalState({ filterTemplateId: tid });
        }}
        onUseForProject={(tid, ver) => {
          setDetailTarget(null);
          setUseModalState({ mode: "existing", templateId: tid, version: ver });
        }}
      />

      <CloneTemplateModal
        open={cloneOpen}
        nodeId={nodeId}
        projects={projects}
        alignments={alignments}
        existingNames={existingNames}
        onClose={() => setCloneOpen(false)}
        onCloned={(created) => {
          setCloneOpen(false);
          setRevision((n) => n + 1);
          setDetailTarget({ templateId: created.templateId, version: created.latestVersion });
        }}
      />

      <UseTemplateModal
        open={useModalState !== null}
        nodeId={nodeId}
        templates={templates}
        projects={projects}
        alignments={alignments}
        initialMode={useModalState?.mode}
        initialProjectId={useModalState?.projectId}
        initialTemplateId={useModalState?.templateId}
        initialVersion={useModalState?.version}
        onClose={() => setUseModalState(null)}
        onBound={() => {
          setUseModalState(null);
          setRevision((n) => n + 1);
          wb.refreshOverviewAsync(nodeId);
        }}
        onApplied={(appliedProjectId) => {
          setUseModalState(null);
          setRevision((n) => n + 1);
          wb.refreshOverviewAsync(nodeId);
          setConfigsModalState({ filterTemplateId: null, commandsProjectId: appliedProjectId });
        }}
      />

      <ProjectConfigsModal
        open={configsModalState !== null}
        nodeId={nodeId}
        projects={projects}
        alignments={alignments}
        templates={templates}
        filterTemplateId={configsModalState?.filterTemplateId}
        initialCommandsProjectId={configsModalState?.commandsProjectId}
        onClearFilter={() => setConfigsModalState({ filterTemplateId: null })}
        onClose={() => setConfigsModalState(null)}
        onConfigureProject={(pid, tid, ver) => {
          setConfigsModalState(null);
          setUseModalState({
            mode: "existing",
            projectId: pid,
            templateId: tid,
            version: ver,
          });
        }}
        onNewProject={() => {
          setConfigsModalState(null);
          setUseModalState({ mode: "new", templateId: "" });
        }}
      />
    </div>
  );
}
