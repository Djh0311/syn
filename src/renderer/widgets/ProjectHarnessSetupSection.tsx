import { useEffect, useLayoutEffect, useMemo, useState } from "react";
import type { HarnessRecognitionState, HarnessTemplate, InspectHarnessDirResponse } from "../../shared/contracts/projectHarnessVerify";
import * as wb from "../store/workbenchStore";
import { AlertBanner, Btn, Card, SelectMenu, Tag, cn } from "../ui";

export type ProjectHarnessSetupSelection = {
  templateId?: string;
  version?: string;
  mode: "none" | "bind" | "apply";
  ready: boolean;
  nodeId?: string;
  cwd?: string;
  expectedCreateRelPaths?: string[];
};

const recognitionLabels: Record<HarnessRecognitionState, string> = {
  bound: "已绑定模板和版本",
  unbound_detected: "已有规范，未绑定",
  partial_missing: "部分缺失",
  unused: "未使用",
};

const recognitionClasses: Record<HarnessRecognitionState, string> = {
  bound: "bg-ok/15 text-ok",
  unbound_detected: "bg-warn/15 text-warn",
  partial_missing: "bg-warn/15 text-warn",
  unused: "bg-secondary text-muted-foreground",
};

export function ProjectHarnessSetupSection({
  nodeId,
  path,
  onSelectionChange,
}: {
  nodeId: string;
  path: string;
  onSelectionChange?: (selection: ProjectHarnessSetupSelection) => void;
}) {
  const nodeOnline = wb.useWorkbench((s) => Boolean(nodeId && s.nodes[nodeId]?.status === "online"));
  const [templates, setTemplates] = useState<HarnessTemplate[]>([]);
  const [templateId, setTemplateId] = useState("");
  const [version, setVersion] = useState("");
  const [actionMode, setActionMode] = useState<"bind" | "apply">("bind");
  const [inspectionState, setInspectionState] = useState<{ key: string; result: InspectHarnessDirResponse } | null>(null);
  const [confirmedKey, setConfirmedKey] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!nodeId || !nodeOnline) {
      setTemplates([]);
      setError("");
      setLoading(false);
      return;
    }
    let active = true;
    setError("");
    void Promise.resolve()
      .then(() => wb.client(nodeId).listHarnessTemplates())
      .then((items) => {
        if (!active) return;
        setTemplates(items);
        const first = items[0];
        if (first && templateId && !items.some((item) => item.templateId === templateId)) {
          setTemplateId("");
          setVersion("");
        } else if (first && templateId) {
          const selected = items.find((item) => item.templateId === templateId);
          if (selected && !version) setVersion(selected.latestVersion);
        }
      })
      .catch((e) => { if (active) setError(wb.errorLabel(e)); });
    return () => { active = false; };
  }, [nodeId, nodeOnline]);

  const selectedTemplate = templates.find((item) => item.templateId === templateId);
  const selectedVersion = selectedTemplate?.versions.find((item) => item.version === version) ?? selectedTemplate?.versions.find((item) => item.isLatest) ?? selectedTemplate?.versions[0];
  const cwd = path.trim();
  const targetVersion = selectedVersion?.version ?? version;
  const inspectionKey = JSON.stringify([nodeId, cwd, templateId, version, targetVersion]);
  const inspection = nodeOnline && inspectionState?.key === inspectionKey ? inspectionState.result : null;
  const preview = inspection?.preview;
  const candidateMode = inspection?.recognitionState === "unbound_detected" && !!templateId;
  const confirmationKey = JSON.stringify([inspectionKey, actionMode]);
  const confirmed = confirmedKey === confirmationKey;
  const needsConfirmation = !!preview && (preview.add.length + preview.keep.length + preview.extra.length > 0 || (inspection?.detectedFiles.length ?? 0) > 0);
  const previewReady = !!inspection && !!selectedVersion && preview?.templateId === templateId && preview?.version === targetVersion && !loading && !error;
  const pending = !!cwd && !!nodeId && nodeOnline && (!inspection || loading) && !error;
  const selection = useMemo<ProjectHarnessSetupSelection>(() => ({
    nodeId,
    cwd,
    ...(templateId ? { templateId, version: targetVersion } : {}),
    mode: candidateMode ? actionMode : templateId ? "apply" : "none",
    ready: !templateId || (previewReady && (!needsConfirmation || confirmed)),
    ...(previewReady && (!needsConfirmation || confirmed) ? { expectedCreateRelPaths: preview!.add.map((item) => item.relPath) } : {}),
  }), [nodeId, cwd, templateId, targetVersion, candidateMode, actionMode, previewReady, needsConfirmation, confirmed, preview]);

  useLayoutEffect(() => {
    onSelectionChange?.(selection);
  }, [onSelectionChange, selection]);

  useEffect(() => {
    setInspectionState(null);
    setConfirmedKey("");
    setError("");
    setLoading(!!cwd && !!nodeId && nodeOnline);
    if (!cwd || !nodeId || !nodeOnline) {
      return;
    }
    let active = true;
    const timer = window.setTimeout(() => {
      void Promise.resolve()
        .then(() => wb.client(nodeId).inspectHarnessDir({
          cwd,
          ...(templateId ? { templateId, version: targetVersion } : {}),
        }))
        .then((result) => { if (active) setInspectionState({ key: inspectionKey, result }); })
        .catch((e) => { if (active) setError(wb.errorLabel(e)); })
        .finally(() => { if (active) setLoading(false); });
    }, 350);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [nodeId, nodeOnline, cwd, templateId, targetVersion, inspectionKey]);

  const templateOptions = useMemo(
    () => [{ value: "", label: "不安装（仅创建项目）" }, ...templates.map((item) => ({ value: item.templateId, label: item.name }))],
    [templates],
  );
  const versionOptions = selectedTemplate?.versions.map((item) => ({
    value: item.version,
    label: `v${item.version}${item.isLatest || item.version === selectedTemplate.latestVersion ? " · 最新" : ""}`,
  })) ?? [];
  const recognitionState = inspection?.recognitionState;
  const typeConflicts = preview && "typeConflict" in preview && Array.isArray(preview.typeConflict) ? preview.typeConflict : undefined;

  return (
    <section className="col-span-2 space-y-2.5 rounded-xl border border-border/70 bg-background/45 p-3" data-testid="project-harness-setup">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-medium text-foreground">项目规范 · Harness</h3>
          <p className="mt-0.5 text-[11px] text-muted-foreground">默认不安装；已有目录内容会保留，补齐只新增缺失项。</p>
        </div>
        {recognitionState && <Tag className={cn(recognitionClasses[recognitionState])}>{recognitionLabels[recognitionState]}</Tag>}
      </div>

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <label className="grid gap-1.5">
          <span className="text-xs font-medium">规范模板</span>
          <SelectMenu ariaLabel="Harness 规范模板" value={templateId} onChange={(next) => {
            setTemplateId(next);
            const hit = templates.find((item) => item.templateId === next);
            setVersion(hit?.latestVersion ?? "");
          }} options={templateOptions} />
        </label>
        {selectedTemplate && (
          <label className="grid gap-1.5">
            <span className="text-xs font-medium">版本</span>
            <SelectMenu ariaLabel="Harness 模板版本" value={selectedVersion?.version ?? version} onChange={setVersion} options={versionOptions} />
          </label>
        )}
      </div>

      {pending && <p className="text-[11px] text-muted-foreground">正在检查目录里的 Harness 规范…</p>}
      {inspection && (
        <Card className="space-y-2 p-2.5">
          <div className="flex flex-wrap items-center gap-2 text-[11px]">
            <span className="text-muted-foreground">检测到 {inspection.detectedFiles.length} 项关键文档</span>
            {inspection.hasReadablePlan && <Tag>已有可读计划</Tag>}
            {inspection.candidateTemplateIds.length > 0 && <span className="text-warn">候选模板：{inspection.candidateTemplateIds.length} 个</span>}
          </div>
          {preview && templateId && (
            <div className="grid grid-cols-2 gap-1.5 text-[11px] sm:grid-cols-4">
              <span className="rounded-md bg-primary/10 px-2 py-1 text-primary">将新增 {preview.add.length} 项</span>
              <span className="rounded-md bg-ok/10 px-2 py-1 text-ok">已有保留 {preview.keep.length} 项</span>
              <span className="rounded-md bg-secondary px-2 py-1 text-muted-foreground">模板外保留 {preview.extra.length} 项</span>
              <span className="rounded-md bg-secondary px-2 py-1 text-muted-foreground">类型冲突 {typeConflicts ? `${typeConflicts.length} 项` : "统计未提供"}</span>
            </div>
          )}
          {candidateMode && (
            <div className="space-y-2 text-[11px]">
              <span className="text-warn">已有规范，未绑定，不猜测版本。</span>
              <div role="group" aria-label="已有规范处理方式" className="flex flex-wrap gap-1.5">
                <Btn size="xs" pressed={actionMode === "bind"} data-testid="project-harness-mode-bind" onClick={() => setActionMode("bind")}>
                  仅绑定（不改目录文件）
                </Btn>
                <Btn size="xs" pressed={actionMode === "apply"} data-testid="project-harness-mode-apply" onClick={() => setActionMode("apply")}>
                  预览后补齐（仅补缺失项）
                </Btn>
              </div>
            </div>
          )}
          {templateId && previewReady && needsConfirmation && (
            <label className="flex items-start gap-2 text-[11px]">
              <input type="checkbox" data-testid="project-harness-confirm" checked={confirmed}
                onChange={(e) => setConfirmedKey(e.target.checked ? confirmationKey : "")} />
              <span>{candidateMode && actionMode === "bind" ? "已确认目录预览，仅绑定所选模板与版本。" : "已确认目录预览，仅新增以上缺失项，保留已有文件。"}</span>
            </label>
          )}
        </Card>
      )}
      {error && <AlertBanner variant="warning">{error}</AlertBanner>}
    </section>
  );
}
