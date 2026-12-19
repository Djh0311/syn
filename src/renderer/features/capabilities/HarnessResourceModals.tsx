import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Check,
  ChevronRight,
  CirclePlus,
  FileText,
  Folder,
  FolderOpen,
  Info,
  Pencil,
  Plus,
  Terminal,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import type {
  HarnessTemplate,
  HarnessTemplateDiffPreview,
  HarnessTemplateItem,
  ProjectHarnessTemplateAlignment,
  ProjectHarnessVerifyState,
  ProjectVerifyCommand,
} from "../../../shared/contracts/projectHarnessVerify";
import type { ProjectRecord } from "../../../shared/protocol";
import * as wb from "../../store/workbenchStore";
import { refreshProjectHarness } from "../../store/projectHarnessStore";
import {
  AlertBanner,
  Btn,
  Card,
  EmptyState,
  Modal,
  Seg,
  SelectMenu,
  Tag,
  cn,
} from "../../ui";

function TemplateItemRow({
  item,
  badgeState,
  expandable = false,
}: {
  item: HarnessTemplateItem;
  badgeState?: "add" | "keep" | "extra";
  expandable?: boolean;
}) {
  const isDir = item.kind === "dir" || item.relPath.endsWith("/");
  const rowInner = (
    <div className="flex min-w-0 flex-1 items-center gap-2.5 text-xs">
      {isDir ? (
        <Folder size={14} className="shrink-0 text-primary" aria-hidden />
      ) : (
        <FileText size={14} className="shrink-0 text-muted-foreground" aria-hidden />
      )}
      <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-2">
        <span className="font-medium text-foreground">{item.label}</span>
        <code className="break-all font-mono text-[11px] text-muted-foreground">{item.relPath}</code>
      </div>
      {badgeState === "add" && (
        <span className="inline-flex shrink-0 items-center gap-1 text-[11px] font-medium text-primary">
          <CirclePlus size={12} aria-hidden />
          待新增
        </span>
      )}
      {badgeState === "keep" && (
        <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-ok">
          <Check size={12} aria-hidden />
          已有保留
        </span>
      )}
      {badgeState === "extra" && (
        <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-muted-foreground">
          保留原文件
        </span>
      )}
    </div>
  );

  if (!expandable) {
    return <div className="flex items-center rounded-lg px-2.5 py-1.5 hover:bg-accent/40">{rowInner}</div>;
  }

  return (
    <details className="group rounded-lg border border-transparent open:border-border/60 open:bg-card/70">
      <summary className="flex cursor-pointer list-none items-center gap-2 rounded-lg px-2.5 py-2 hover:bg-accent/45 [&::-webkit-details-marker]:hidden">
        {rowInner}
        <ChevronRight
          size={13}
          aria-hidden
          className="shrink-0 text-muted-foreground transition-transform group-open:rotate-90"
        />
      </summary>
      <div className="space-y-1 border-t border-border/50 px-3 py-2 text-xs leading-relaxed text-muted-foreground">
        <p>{item.summary}</p>
        {item.guidance && <p className="text-[11.5px] text-foreground/80">{item.guidance}</p>}
      </div>
    </details>
  );
}

export function TemplateDetailModal({
  template,
  initialVersion,
  usedCount,
  onClose,
  onShowUsedProjects,
  onUseForProject,
}: {
  template: HarnessTemplate | null;
  initialVersion?: string;
  usedCount: number;
  onClose: () => void;
  onShowUsedProjects: (templateId: string) => void;
  onUseForProject: (templateId: string, version: string) => void;
}) {
  const [selectedVer, setSelectedVer] = useState(initialVersion || template?.latestVersion || "");
  useEffect(() => {
    if (template) setSelectedVer(initialVersion || template.latestVersion);
  }, [template, initialVersion]);

  if (!template) return null;
  const verObj =
    template.versions.find((v) => v.version === selectedVer) ?? template.versions[0]!;
  const versionOptions = template.versions.map((v, idx) => ({
    value: v.version,
    label: `v${v.version}${idx === 0 || v.isLatest ? " · 最新" : ""}`,
  }));

  return (
    <Modal
      open
      wide
      onClose={onClose}
      title={template.name}
      footer={
        <div className="flex w-full items-center justify-between gap-2">
          <span className="text-xs text-muted-foreground">
            版本 v{verObj.version} · 共 {verObj.items.length} 项
          </span>
          <div className="flex items-center gap-2">
            <Btn variant="outline" onClick={() => onShowUsedProjects(template.templateId)}>
              使用项目 ({usedCount})
            </Btn>
            <Btn
              variant="solid"
              data-testid="harness-detail-use-btn"
              onClick={() => onUseForProject(template.templateId, verObj.version)}
            >
              用于项目
            </Btn>
          </div>
        </div>
      }
    >
      <div className="space-y-3.5 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Tag className={template.source === "cloned" ? "bg-warn/15 text-warn" : "bg-primary/12 text-primary"}>
            {template.source === "cloned"
              ? `克隆自 ${template.sourceProjectName || "已有项目"}`
              : "内置模板"}
          </Tag>
          <div className="w-36">
            <SelectMenu
              size="sm"
              ariaLabel="模板版本"
              value={verObj.version}
              onChange={setSelectedVer}
              options={versionOptions}
            />
          </div>
        </div>

        <p className="leading-relaxed text-foreground/90">{template.description}</p>

        <Card className="space-y-1 p-2.5">
          <div className="flex items-center justify-between px-2 pb-1 text-[11.5px] text-muted-foreground">
            <strong className="font-semibold text-foreground">docs/harness/</strong>
            <span>{verObj.items.length} 项规范条目</span>
          </div>
          <div className="space-y-0.5">
            {verObj.items.map((item) => (
              <TemplateItemRow key={item.itemKey} item={item} expandable />
            ))}
          </div>
        </Card>

        <div className="flex items-start gap-2 rounded-lg bg-secondary/55 px-3 py-2 text-[11.5px] text-muted-foreground">
          <Info size={14} className="mt-0.5 shrink-0" aria-hidden />
          <span>点击条目可查看用途说明。模板只提供目录与文档约定，开场、收尾、命令执行与验收记录均由 Syn 原生负责。</span>
        </div>
      </div>
    </Modal>
  );
}

export function CloneTemplateModal({
  open,
  nodeId,
  projects,
  alignments,
  existingNames,
  onClose,
  onCloned,
}: {
  open: boolean;
  nodeId: string;
  projects: readonly ProjectRecord[];
  alignments: readonly ProjectHarnessTemplateAlignment[];
  existingNames: ReadonlySet<string>;
  onClose: () => void;
  onCloned: (created: HarnessTemplate) => void;
}) {
  const candidates = useMemo(() => {
    const withHarness = projects.filter((p) => {
      if (p.isSystem || p.archived) return false;
      const al = alignments.find((a) => a.projectId === p.projectId);
      return !al || al.existingRelPaths.length > 0 || al.status !== "uninstalled";
    });
    return withHarness.length > 0 ? withHarness : projects.filter((p) => !p.isSystem && !p.archived);
  }, [projects, alignments]);

  const [sourceProjectId, setSourceProjectId] = useState("");
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open) return;
    const first = candidates[0];
    setSourceProjectId(first?.projectId ?? "");
    setName(first ? `${first.name} · 规范` : "");
    setDescription("");
    setError("");
  }, [open, candidates]);

  if (!open) return null;

  const selectedAlignment = alignments.find((a) => a.projectId === sourceProjectId);
  const handleSelectProject = (pid: string) => {
    setSourceProjectId(pid);
    const proj = candidates.find((p) => p.projectId === pid);
    if (proj) setName(`${proj.name} · 规范`);
    setError("");
  };

  const handleSubmit = async () => {
    const trimmed = name.trim();
    if (!sourceProjectId) {
      setError("请选择来源项目。");
      return;
    }
    if (!trimmed || existingNames.has(trimmed)) {
      setError("请填写一个未使用的模板名称。");
      return;
    }
    setSubmitting(true);
    setError("");
    try {
      const created = await wb.client(nodeId).cloneHarnessTemplate({
        sourceProjectId,
        name: trimmed,
        ...(description.trim() ? { description: description.trim() } : {}),
      });
      toast.success(`已克隆模板「${created.name}」`);
      onCloned(created);
    } catch (e) {
      setError(wb.errorLabel(e));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      open
      onClose={onClose}
      title="从项目克隆"
      footer={
        <div className="flex w-full items-center justify-between gap-2">
          <span className="text-xs text-muted-foreground">只复制目录与空白规范，不复制业务正文或密钥</span>
          <div className="flex items-center gap-2">
            <Btn variant="ghost" onClick={onClose} disabled={submitting}>
              取消
            </Btn>
            <Btn
              variant="solid"
              data-testid="harness-clone-submit"
              loading={submitting}
              disabled={submitting || !candidates.length}
              onClick={() => void handleSubmit()}
            >
              生成模板
            </Btn>
          </div>
        </div>
      }
    >
      <div className="space-y-3 text-xs">
        {candidates.length === 0 ? (
          <EmptyState
            icon={<FolderOpen size={20} />}
            title="当前机器暂无可克隆项目"
            hint="先在一个项目中建立 docs/harness/ 结构后再克隆为复用模板。"
          />
        ) : (
          <>
            <div className="space-y-1">
              <span className="font-medium text-foreground">来源项目</span>
              <SelectMenu
                ariaLabel="来源项目"
                value={sourceProjectId}
                onChange={handleSelectProject}
                options={candidates.map((p) => ({ value: p.projectId, label: p.name, description: p.cwd }))}
              />
            </div>

            <label className="block space-y-1">
              <span className="font-medium text-foreground">模板名称</span>
              <input
                type="text"
                aria-label="模板名称"
                data-testid="harness-clone-name-input"
                maxLength={80}
                value={name}
                onChange={(e) => {
                  setName(e.target.value);
                  setError("");
                }}
                placeholder="输入模板名称"
                className="w-full rounded-lg border border-border bg-card px-3 py-2 text-xs text-foreground outline-none focus:border-ring"
              />
            </label>

            <label className="block space-y-1">
              <span className="font-medium text-foreground">用途说明（可选）</span>
              <input
                type="text"
                aria-label="用途说明"
                maxLength={240}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="简述适用场景"
                className="w-full rounded-lg border border-border bg-card px-3 py-2 text-xs text-foreground outline-none focus:border-ring"
              />
            </label>

            <div className="rounded-lg bg-secondary/60 px-3 py-2 text-[11.5px] text-muted-foreground">
              仅复制来源项目 `docs/harness/` 下的规范骨架（当前检测到{" "}
              {selectedAlignment?.existingRelPaths.length ?? 0} 项）。不会复制项目正文、代码、登记命令或账号凭据。
            </div>
          </>
        )}
        {error && <AlertBanner variant="error">{error}</AlertBanner>}
      </div>
    </Modal>
  );
}

export function UseTemplateModal({
  open,
  nodeId,
  templates,
  projects,
  alignments,
  initialMode = "existing",
  initialProjectId,
  initialTemplateId,
  initialVersion,
  onClose,
  onApplied,
  onBound,
}: {
  open: boolean;
  nodeId: string;
  templates: readonly HarnessTemplate[];
  projects: readonly ProjectRecord[];
  alignments?: readonly ProjectHarnessTemplateAlignment[];
  initialMode?: "existing" | "new";
  initialProjectId?: string;
  initialTemplateId?: string;
  initialVersion?: string;
  onClose: () => void;
  onApplied: (projectId: string) => void;
  onBound?: (projectId: string) => void;
}) {
  const activeProjects = useMemo(
    () => projects.filter((p) => !p.isSystem && !p.archived),
    [projects],
  );
  const [mode, setMode] = useState<"existing" | "new">(initialMode);
  const [projectId, setProjectId] = useState("");
  const [newProjName, setNewProjName] = useState("");
  const [newProjCwd, setNewProjCwd] = useState("");
  const [templateId, setTemplateId] = useState("");
  const [version, setVersion] = useState("");
  const [previewState, setPreviewState] = useState<{ key: string; result: HarnessTemplateDiffPreview } | null>(null);
  const [confirmedKey, setConfirmedKey] = useState("");
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open) return;
    const nextMode = activeProjects.length === 0 ? "new" : initialMode;
    setMode(nextMode);
    setProjectId(initialProjectId || activeProjects[0]?.projectId || "");
    const tpl =
      templates.find((t) => t.templateId === initialTemplateId) ?? templates[0];
    setTemplateId(nextMode === "new" ? "" : tpl?.templateId ?? "");
    setVersion(nextMode === "new" ? "" : initialVersion || tpl?.latestVersion || "");
    setPreviewState(null);
    setConfirmedKey("");
    setNewProjName("");
    setNewProjCwd("");
    setError("");
  }, [open, initialMode, initialProjectId, initialTemplateId, initialVersion, activeProjects, templates]);

  const selectedTemplate = templates.find((t) => t.templateId === templateId) ?? null;
  const selectedVersionObj =
    selectedTemplate?.versions.find((v) => v.version === version) ??
    selectedTemplate?.versions[0] ??
    null;
  const unboundDetected = mode === "existing" && alignments?.some((row) =>
    row.projectId === projectId && row.recognitionState === "unbound_detected");
  const cwd = mode === "new" ? newProjCwd.trim() : activeProjects.find((p) => p.projectId === projectId)?.cwd ?? "";
  const targetVersion = selectedVersionObj?.version ?? "";
  const previewKey = JSON.stringify([nodeId, mode, projectId, cwd, templateId, version, targetVersion]);
  const preview = previewState?.key === previewKey ? previewState.result : null;
  const installing = mode === "existing" || !!templateId;
  const confirmed = confirmedKey === previewKey;
  const needsConfirmation = !!preview && preview.add.length + preview.keep.length + preview.extra.length > 0;
  const previewReady = !!selectedTemplate && !!selectedVersionObj && !!preview && !loadingPreview &&
    preview.templateId === templateId && preview.version === targetVersion;
  const installationBlocked = installing && (!previewReady || (needsConfirmation && !confirmed));
  const alreadyAligned = mode === "existing" && preview?.alreadyAligned === true;
  const applyBlocked = submitting || installationBlocked || alreadyAligned || (mode === "new" && (!newProjName.trim() || !cwd));

  useEffect(() => {
    setPreviewState(null);
    setConfirmedKey("");
    setLoadingPreview(open && installing);
    setError("");
    if (!open || !nodeId || !cwd || !selectedTemplate || !selectedVersionObj || (mode === "existing" && !projectId)) return;
    const ctrl = new AbortController();
    void Promise.resolve().then(async () => {
      const selection = { templateId, version: targetVersion };
      if (mode === "existing") return wb.client(nodeId).previewProjectHarnessTemplate(projectId, selection, ctrl.signal);
      const inspection = await wb.client(nodeId).inspectHarnessDir({ cwd, ...selection }, ctrl.signal);
      if (!inspection.preview) throw new Error("目录预览不可用，请重新选择目录或模板。");
      return inspection.preview;
    })
      .then((res) => {
        if (!ctrl.signal.aborted) setPreviewState({ key: previewKey, result: res });
      })
      .catch((e) => {
        if (!ctrl.signal.aborted) setError(wb.errorLabel(e));
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setLoadingPreview(false);
      });
    return () => ctrl.abort();
  }, [open, mode, nodeId, projectId, cwd, templateId, targetVersion, previewKey, installing, selectedTemplate, selectedVersionObj]);

  if (!open) return null;

  const templateOptions = [
    ...(mode === "new" ? [{ value: "", label: "不安装（仅创建项目）" }] : []),
    ...templates.map((t) => ({ value: t.templateId, label: t.name })),
  ];
  const versionOptions = (selectedTemplate?.versions ?? []).map((v, idx) => ({
    value: v.version,
    label: `v${v.version}${idx === 0 || v.isLatest ? " · 最新" : ""}`,
  }));

  const handleApply = async () => {
    if (applyBlocked) return;
    setSubmitting(true);
    setError("");
    try {
      let targetProjectId = projectId;
      if (mode === "new") {
        const cleanName = newProjName.trim();
        const cleanCwd = newProjCwd.trim();
        if (!cleanName || !cleanCwd) {
          setError("请填写项目名称和项目目录。");
          setSubmitting(false);
          return;
        }
        const createdProj = await wb.client(nodeId).createProject({
          name: cleanName,
          cwd: cleanCwd,
        });
        targetProjectId = createdProj.projectId;
        if (!templateId) {
          toast.success(`已创建项目「${createdProj.name}」（未安装规范）`);
          onApplied(targetProjectId);
          return;
        }
      }
      if (!targetProjectId || !selectedTemplate || !selectedVersionObj) {
        setError("请选择目标项目与规范模板。");
        setSubmitting(false);
        return;
      }
      const res = await wb.client(nodeId).applyProjectHarnessTemplate(targetProjectId, {
        templateId: selectedTemplate.templateId,
        version: selectedVersionObj.version,
        confirmAddOnly: true,
        expectedCreateRelPaths: preview!.add.map((item) => item.relPath),
      });
      await refreshProjectHarness(nodeId, targetProjectId);
      toast.success(
        mode === "new"
          ? `已创建项目并生成 ${res.createdRelPaths.length} 项规范文档`
          : `已补齐 ${res.createdRelPaths.length} 项缺失文档（保留既有 ${res.keptRelPaths.length} 项）`,
      );
      onApplied(targetProjectId);
    } catch (e) {
      setError(wb.errorLabel(e));
    } finally {
      setSubmitting(false);
    }
  };

  const handleBindOnly = async () => {
    if (submitting || installationBlocked || !unboundDetected || !projectId || !selectedTemplate || !selectedVersionObj) return;
    setSubmitting(true);
    setError("");
    try {
      await wb.client(nodeId).bindProjectHarnessTemplate(projectId, {
        templateId: selectedTemplate.templateId,
        version: selectedVersionObj.version,
      });
      toast.success("已绑定模板与版本，未改动目录文件");
      (onBound ?? onApplied)(projectId);
    } catch (e) { setError(wb.errorLabel(e)); }
    finally { setSubmitting(false); }
  };

  const submitLabel =
    mode === "new"
      ? !templateId
        ? "仅创建项目"
        : "创建并生成规范"
      : alreadyAligned
        ? "当前已对齐"
        : preview
          ? preview.add.length > 0
            ? `确认只补缺 (${preview.add.length} 项)`
            : "确认切换规范版本"
          : "确认应用";

  return (
    <Modal
      open
      wide
      onClose={onClose}
      title="用于项目"
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <span className="text-xs text-muted-foreground">只新增缺失项，绝不覆盖或删除既有文档</span>
          <div className="flex flex-wrap items-center gap-2">
            <Btn variant="ghost" onClick={onClose} disabled={submitting}>
              取消
            </Btn>
            {unboundDetected && (
              <Btn variant="outline" data-testid="harness-modal-bind-only" disabled={submitting || installationBlocked}
                onClick={() => void handleBindOnly()}>仅绑定（不写文件）</Btn>
            )}
            <Btn
              variant="solid"
              data-testid="harness-apply-submit"
              loading={submitting}
              disabled={applyBlocked}
              onClick={() => void handleApply()}
            >
              {submitLabel}
            </Btn>
          </div>
        </div>
      }
    >
      <div className="space-y-3.5 text-xs">
        <Seg
          value={mode}
          options={[
            { v: "existing" as const, l: "已有项目" },
            { v: "new" as const, l: "新建项目" },
          ]}
          onChange={(next) => {
            setMode(next);
            if (next === "new") {
              setTemplateId("");
              setVersion("");
            } else if (!templateId) {
              const first = templates[0];
              setTemplateId(first?.templateId ?? "");
              setVersion(first?.latestVersion ?? "");
            }
            setError("");
          }}
        />

        {mode === "existing" ? (
          <div className="space-y-1">
            <span className="font-medium text-foreground">选择项目</span>
            <SelectMenu
              ariaLabel="选择项目"
              value={projectId}
              onChange={setProjectId}
              options={activeProjects.map((p) => ({ value: p.projectId, label: p.name, description: p.cwd }))}
            />
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="space-y-1">
              <span className="font-medium text-foreground">项目名称</span>
              <input
                type="text"
                aria-label="新建项目名称"
                data-testid="harness-new-project-name"
                value={newProjName}
                onChange={(e) => setNewProjName(e.target.value)}
                placeholder="例如 产品短片"
                className="w-full rounded-lg border border-border bg-card px-3 py-2 text-xs text-foreground outline-none focus:border-ring"
              />
            </label>
            <label className="space-y-1">
              <span className="font-medium text-foreground">项目目录（绝对路径）</span>
              <input
                type="text"
                aria-label="新建项目目录"
                data-testid="harness-new-project-cwd"
                value={newProjCwd}
                onChange={(e) => setNewProjCwd(e.target.value)}
                placeholder="/path/to/project"
                className="w-full rounded-lg border border-border bg-card px-3 py-2 font-mono text-xs text-foreground outline-none focus:border-ring"
              />
            </label>
          </div>
        )}

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <span className="font-medium text-foreground">项目规范</span>
            <SelectMenu
              ariaLabel="项目规范"
              value={templateId}
              onChange={(nextId) => {
                setTemplateId(nextId);
                const hit = templates.find((t) => t.templateId === nextId);
                if (hit) setVersion(hit.latestVersion);
              }}
              options={templateOptions}
            />
          </div>
          {templateId && selectedTemplate && (
            <div className="space-y-1">
              <span className="font-medium text-foreground">模板版本</span>
              <SelectMenu
                ariaLabel="模板版本"
                value={selectedVersionObj?.version ?? ""}
                onChange={setVersion}
                options={versionOptions}
              />
            </div>
          )}
        </div>

        {unboundDetected && <AlertBanner variant="warning">检测到已有规范，未绑定，不猜测版本</AlertBanner>}

        {mode === "new" && !templateId ? (
          <div className="rounded-lg bg-primary/10 px-3 py-2 text-[11.5px] text-foreground">
            只创建项目，不生成任何 docs/harness/ 文档。
          </div>
        ) : loadingPreview ? (
          <p className="py-3 text-center text-muted-foreground">正在对比项目目录差异…</p>
        ) : preview ? (
          <div className="space-y-2.5" data-testid="harness-diff-preview">
            <div
              className={cn(
                "rounded-lg px-3 py-2 text-[11.5px]",
                preview.alreadyAligned
                  ? "bg-ok/12 text-ok"
                  : "bg-primary/10 text-foreground",
              )}
            >
              {preview.alreadyAligned
                ? `当前项目已对齐「${preview.templateName} v${preview.version}」，无需变更。`
                : `将新增 ${preview.add.length} 项，原样保留既有 ${preview.keep.length} 项${
                    preview.extra.length > 0 ? `（模板外 ${preview.extra.length} 项亦原样保留）` : ""
                  }，不覆盖、不删除。`}
            </div>
            {preview.add.length > 0 && (
              <Card className="space-y-1 p-2">
                <div className="px-2 text-[11px] font-semibold text-primary">
                  将新增 ({preview.add.length})
                </div>
                {preview.add.map((item) => (
                  <TemplateItemRow key={item.itemKey} item={item} badgeState="add" />
                ))}
              </Card>
            )}
            {preview.keep.length > 0 && (
              <Card className="space-y-1 p-2">
                <div className="px-2 text-[11px] font-semibold text-muted-foreground">
                  已有，保留原文 ({preview.keep.length})
                </div>
                {preview.keep.map((item) => (
                  <TemplateItemRow key={item.itemKey} item={item} badgeState="keep" />
                ))}
              </Card>
            )}
            {preview.extra.length > 0 && (
              <Card className="space-y-1 p-2">
                <div className="px-2 text-[11px] font-semibold text-muted-foreground">
                  模板之外，仍保留 ({preview.extra.length})
                </div>
                {preview.extra.map((item) => (
                  <TemplateItemRow key={item.itemKey} item={item} badgeState="extra" />
                ))}
              </Card>
            )}
          </div>
        ) : null}

        {installing && previewReady && needsConfirmation && (
          <label className="flex items-start gap-2 text-[11.5px]">
            <input type="checkbox" data-testid="harness-preview-confirm" checked={confirmed}
              onChange={(e) => setConfirmedKey(e.target.checked ? previewKey : "")} />
            <span>已确认目录预览，仅新增以上缺失项，保留已有文件；仅绑定时不写文件。</span>
          </label>
        )}
        {error && <AlertBanner variant="error">{error}</AlertBanner>}
      </div>
    </Modal>
  );
}

export function ProjectConfigsModal({
  open,
  nodeId,
  projects,
  alignments,
  templates,
  filterTemplateId,
  initialCommandsProjectId,
  onClearFilter,
  onClose,
  onConfigureProject,
  onNewProject,
}: {
  open: boolean;
  nodeId: string;
  projects: readonly ProjectRecord[];
  alignments: readonly ProjectHarnessTemplateAlignment[];
  templates: readonly HarnessTemplate[];
  filterTemplateId?: string | null;
  initialCommandsProjectId?: string | null;
  onClearFilter: () => void;
  onClose: () => void;
  onConfigureProject: (projectId: string, templateId?: string, version?: string) => void;
  onNewProject: () => void;
}) {
  const [commandsProjectId, setCommandsProjectId] = useState<string | null>(initialCommandsProjectId ?? null);
  const [verifyState, setVerifyState] = useState<ProjectHarnessVerifyState | null>(null);
  const [loadingVerify, setLoadingVerify] = useState(false);
  const [editingCmd, setEditingCmd] = useState<ProjectVerifyCommand | "new" | null>(null);
  const [cmdName, setCmdName] = useState("");
  const [cmdText, setCmdText] = useState("");
  const [cmdKind, setCmdKind] = useState<"check" | "test">("check");
  const [cmdScope, setCmdScope] = useState<"partial" | "full">("partial");
  const [savingCmd, setSavingCmd] = useState(false);
  const [cmdError, setCmdError] = useState("");

  useEffect(() => {
    if (open) {
      setCommandsProjectId(initialCommandsProjectId ?? null);
      setEditingCmd(null);
      setCmdError("");
    }
  }, [open, initialCommandsProjectId]);

  const loadCommands = useCallback(
    async (pid: string) => {
      setLoadingVerify(true);
      setCmdError("");
      try {
        const st = await wb.client(nodeId).getProjectHarnessVerify(pid);
        setVerifyState(st);
      } catch (e) {
        setCmdError(wb.errorLabel(e));
      } finally {
        setLoadingVerify(false);
      }
    },
    [nodeId],
  );

  useEffect(() => {
    if (open && commandsProjectId) {
      void loadCommands(commandsProjectId);
    }
  }, [open, commandsProjectId, loadCommands]);

  if (!open) return null;

  const activeProjects = projects.filter((p) => !p.isSystem && !p.archived);
  const rows = activeProjects
    .map((proj) => ({
      proj,
      alignment: alignments.find((a) => a.projectId === proj.projectId),
    }))
    .filter((r) => !filterTemplateId || r.alignment?.templateId === filterTemplateId);

  const filterTplName = filterTemplateId
    ? templates.find((t) => t.templateId === filterTemplateId)?.name
    : null;

  const beginEditCommand = (target: ProjectVerifyCommand | "new") => {
    setEditingCmd(target);
    setCmdError("");
    if (target === "new") {
      setCmdName("");
      setCmdText("");
      setCmdKind("check");
      setCmdScope("partial");
    } else {
      setCmdName(target.name);
      setCmdText(target.command);
      setCmdKind(target.kind);
      setCmdScope(target.scope);
    }
  };

  const handleSaveCommand = async () => {
    if (!commandsProjectId || !editingCmd) return;
    if (!cmdName.trim() || !cmdText.trim()) {
      setCmdError("命令名称和命令内容均须填写。");
      return;
    }
    setSavingCmd(true);
    setCmdError("");
    try {
      const body = {
        name: cmdName.trim(),
        command: cmdText.trim(),
        kind: cmdKind,
        scope: cmdScope,
      };
      const res =
        editingCmd === "new"
          ? await wb.client(nodeId).createProjectVerifyCommand(commandsProjectId, body)
          : await wb.client(nodeId).updateProjectVerifyCommand(commandsProjectId, editingCmd.commandId, body);
      setVerifyState(res.state);
      setEditingCmd(null);
      await refreshProjectHarness(nodeId, commandsProjectId);
      toast.success("已保存验收命令登记");
    } catch (e) {
      setCmdError(wb.errorLabel(e));
    } finally {
      setSavingCmd(false);
    }
  };

  const handleDeleteCommand = async (commandId: string) => {
    if (!commandsProjectId) return;
    setSavingCmd(true);
    setCmdError("");
    try {
      const res = await wb.client(nodeId).deleteProjectVerifyCommand(commandsProjectId, commandId);
      setVerifyState(res.state);
      setEditingCmd(null);
      await refreshProjectHarness(nodeId, commandsProjectId);
      toast.success("已移除命令登记");
    } catch (e) {
      setCmdError(wb.errorLabel(e));
    } finally {
      setSavingCmd(false);
    }
  };

  const activeCmdProject = commandsProjectId
    ? activeProjects.find((p) => p.projectId === commandsProjectId)
    : null;

  if (activeCmdProject) {
    return (
      <Modal
        open
        wide
        onClose={onClose}
        title={`${activeCmdProject.name} · 验收命令`}
        footer={
          <div className="flex w-full items-center justify-between gap-2">
            <Btn
              variant="ghost"
              onClick={() => {
                if (editingCmd) setEditingCmd(null);
                else setCommandsProjectId(null);
              }}
            >
              {editingCmd ? "返回命令列表" : "返回项目配置"}
            </Btn>
            {!editingCmd ? (
              <Btn
                variant="solid"
                data-testid="harness-add-verify-cmd-btn"
                onClick={() => beginEditCommand("new")}
              >
                <Plus size={14} />
                登记命令
              </Btn>
            ) : (
              <div className="flex items-center gap-2">
                {editingCmd !== "new" && (
                  <Btn
                    variant="danger"
                    disabled={savingCmd}
                    onClick={() => void handleDeleteCommand(editingCmd.commandId)}
                  >
                    <Trash2 size={13} />
                    移除登记
                  </Btn>
                )}
                <Btn
                  variant="solid"
                  data-testid="harness-save-verify-cmd-btn"
                  loading={savingCmd}
                  onClick={() => void handleSaveCommand()}
                >
                  保存
                </Btn>
              </div>
            )}
          </div>
        }
      >
        <div className="space-y-3 text-xs">
          {editingCmd ? (
            <div className="space-y-3">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <label className="space-y-1">
                  <span className="font-medium text-foreground">名称</span>
                  <input
                    type="text"
                    aria-label="命令名称"
                    data-testid="harness-cmd-name-input"
                    maxLength={60}
                    value={cmdName}
                    onChange={(e) => setCmdName(e.target.value)}
                    placeholder="例如 全量测试"
                    className="w-full rounded-lg border border-border bg-card px-3 py-2 text-xs text-foreground outline-none focus:border-ring"
                  />
                </label>
                <div className="space-y-1">
                  <span className="font-medium text-foreground">类型</span>
                  <SelectMenu
                    ariaLabel="命令类型"
                    value={cmdKind}
                    onChange={(v) => setCmdKind(v === "test" ? "test" : "check")}
                    options={[
                      { value: "check", label: "检查（类型 / 架构 / Lint）" },
                      { value: "test", label: "测试（校验真实用例数防假绿）" },
                    ]}
                  />
                </div>
                <div className="space-y-1">
                  <span className="font-medium text-foreground">覆盖范围</span>
                  <SelectMenu
                    ariaLabel="覆盖范围"
                    value={cmdScope}
                    onChange={(v) => setCmdScope(v === "full" ? "full" : "partial")}
                    options={[
                      { value: "partial", label: "局部验证（不单独给整项目绿勾）" },
                      { value: "full", label: "全量门禁（通过后计入整项目验收）" },
                    ]}
                  />
                </div>
              </div>
              <label className="block space-y-1">
                <span className="font-medium text-foreground">执行命令</span>
                <input
                  type="text"
                  aria-label="执行命令"
                  data-testid="harness-cmd-text-input"
                  value={cmdText}
                  onChange={(e) => setCmdText(e.target.value)}
                  placeholder="例如 pnpm test"
                  className="w-full rounded-lg border border-border bg-card px-3 py-2 font-mono text-xs text-foreground outline-none focus:border-ring"
                />
              </label>
              <div className="rounded-lg bg-secondary/60 px-3 py-2 text-[11.5px] text-muted-foreground">
                保存仅登记命令，不会自动执行任何项目脚本；实际点击运行后才生成验收记录，0 用例或全跳过硬拦截不判通过。
              </div>
            </div>
          ) : loadingVerify ? (
            <p className="py-4 text-center text-muted-foreground">正在读取已登记的验收命令…</p>
          ) : (verifyState?.commands.length ?? 0) === 0 ? (
            <EmptyState
              icon={<Terminal size={20} />}
              title="还没有登记验收命令"
              hint="可登记该项目原本就有的检查或测试命令，供右侧项目面板运行与留档。"
              action={
                <Btn variant="solid" onClick={() => beginEditCommand("new")}>
                  <Plus size={14} />
                  登记第一条命令
                </Btn>
              }
            />
          ) : (
            <Card className="divide-y divide-border/60 p-1">
              {verifyState!.commands.map((cmd) => (
                <div key={cmd.commandId} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5">
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <strong className="font-medium text-foreground">{cmd.name}</strong>
                      <Tag>{cmd.kind === "test" ? "测试" : "检查"}</Tag>
                      <Tag className={cmd.scope === "full" ? "bg-primary/12 text-primary" : ""}>
                        {cmd.scope === "full" ? "全量门禁" : "局部"}
                      </Tag>
                    </div>
                    <code className="block break-all font-mono text-[11px] text-muted-foreground">{cmd.command}</code>
                  </div>
                  <Btn
                    size="xs"
                    variant="ghost"
                    aria-label={`编辑 ${cmd.name}`}
                    onClick={() => beginEditCommand(cmd)}
                  >
                    <Pencil size={13} />
                    编辑
                  </Btn>
                </div>
              ))}
            </Card>
          )}
          {cmdError && <AlertBanner variant="error">{cmdError}</AlertBanner>}
        </div>
      </Modal>
    );
  }

  return (
    <Modal
      open
      wide
      onClose={onClose}
      title={filterTplName ? `${filterTplName} · 使用项目` : "项目配置"}
      footer={
        <div className="flex w-full items-center justify-between gap-2">
          <span className="text-xs text-muted-foreground">补齐前先预览差异，现有文件一律原样保留</span>
          <div className="flex items-center gap-2">
            <Btn variant="outline" onClick={onNewProject}>
              <Plus size={14} />
              新建项目
            </Btn>
            <Btn variant="solid" onClick={onClose}>
              完成
            </Btn>
          </div>
        </div>
      }
    >
      <div className="space-y-3 text-xs">
        <div className="flex items-center justify-between text-muted-foreground">
          <span>共 {rows.length} 个项目</span>
          {filterTemplateId && (
            <Btn size="xs" variant="ghost" onClick={onClearFilter}>
              查看全部项目配置
            </Btn>
          )}
        </div>
        {rows.length === 0 ? (
          <EmptyState
            icon={<FolderOpen size={20} />}
            title={filterTplName ? "还没有项目使用这份模板" : "当前机器暂无项目"}
            hint="可以点击下方新建项目，或在模板卡片上点「用于项目」将规范应用到现有项目。"
          />
        ) : (
          <Card className="divide-y divide-border/60 p-1" data-testid="harness-project-config-list">
            {rows.map(({ proj, alignment }) => {
              const st = alignment?.status ?? "uninstalled";
              const badgeCls =
                st === "aligned"
                  ? "bg-ok/15 text-ok"
                  : st === "updatable" || st === "missing_items"
                    ? "bg-warn/15 text-warn"
                    : "bg-secondary text-muted-foreground";
              const actionLabel =
                st === "updatable"
                  ? "预览更新"
                  : st === "missing_items"
                    ? "补齐缺项"
                    : st === "uninstalled"
                      ? "选择模板"
                      : "切换模板";
              return (
                <div key={proj.projectId} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5">
                  <div className="min-w-0 flex-1">
                    <div className="font-medium text-foreground">{proj.name}</div>
                    <div className="truncate text-[11px] text-muted-foreground">
                      {alignment?.templateName
                        ? `${alignment.templateName} v${alignment.installedVersion ?? "?"}${
                            alignment.latestVersion && alignment.latestVersion !== alignment.installedVersion
                              ? ` → v${alignment.latestVersion}`
                              : ""
                          }`
                        : "未安装 Harness 模板"}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Tag className={badgeCls}>{alignment?.statusLabel ?? "未安装"}</Tag>
                    <Btn
                      size="xs"
                      variant="outline"
                      onClick={() =>
                        onConfigureProject(
                          proj.projectId,
                          alignment?.templateId ?? undefined,
                          alignment?.latestVersion ?? undefined,
                        )
                      }
                    >
                      {actionLabel}
                    </Btn>
                    <Btn
                      size="xs"
                      variant="ghost"
                      data-testid={`harness-open-project-cmds-${proj.projectId}`}
                      onClick={() => setCommandsProjectId(proj.projectId)}
                    >
                      验收命令
                    </Btn>
                  </div>
                </div>
              );
            })}
          </Card>
        )}
      </div>
    </Modal>
  );
}
