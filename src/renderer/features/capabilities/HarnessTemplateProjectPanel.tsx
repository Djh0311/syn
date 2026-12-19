import type { HarnessTemplate, ProjectHarnessTemplateAlignment } from "../../../shared/contracts/projectHarnessVerify";
import { Btn, Tag } from "../../ui";

type ProjectAction = (projectId: string, templateId: string, version: string) => void;

export function HarnessTemplateProjectPanel({
  nodeLabel,
  template,
  boundRows,
  candidateRows,
  onBindOnly,
  onPreviewFill,
  busyProjectId,
}: {
  nodeLabel: string;
  template: HarnessTemplate;
  boundRows: readonly ProjectHarnessTemplateAlignment[];
  candidateRows: readonly ProjectHarnessTemplateAlignment[];
  onBindOnly: ProjectAction;
  onPreviewFill: ProjectAction;
  busyProjectId: string | null;
}) {
  if (!boundRows.length && !candidateRows.length) {
    return <p className="border-t border-border/50 pt-3 text-xs text-muted-foreground">暂无项目使用或匹配此模板</p>;
  }

  return (
    <div className="min-w-0 space-y-3 border-t border-border/50 pt-3 text-xs">
      {boundRows.length > 0 && (
        <section className="space-y-2" aria-label="已绑定项目">
          <h4 className="font-medium text-foreground">已绑定项目</h4>
          {boundRows.map((row) => {
            const missing = row.missingRelPaths;
            const updatable = row.status === "updatable" || !!(row.installedVersion && row.installedVersion !== template.latestVersion);
            const needsFill = missing.length > 0 || row.recognitionState === "partial_missing" || updatable;
            const status = missing.length > 0 ? `缺 ${missing.length} 项${updatable ? " · 可升级" : ""}` : updatable ? "可升级" : row.recognitionState === "partial_missing" ? "部分缺失" : "已同步";
            return (
              <div key={row.projectId} className="min-w-0 space-y-2 rounded-lg bg-background/60 p-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="min-w-0 break-all font-medium">{row.projectName || row.projectId}</span>
                  <Tag className={needsFill ? "bg-warn/15 text-warn" : "bg-ok/15 text-ok"}>{status}</Tag>
                </div>
                <p className="break-all text-[11px] text-muted-foreground">
                  {nodeLabel} · 已绑定版本 {row.installedVersion ? `v${row.installedVersion}` : "未记录"}
                </p>
                {missing.length > 0 && (
                  <details className="text-[11px] text-muted-foreground">
                    <summary className="cursor-pointer">缺失项（{missing.length}）</summary>
                    <ul className="mt-1 space-y-0.5 pl-3">
                      {missing.map((relPath) => <li key={relPath} className="break-all font-mono">{relPath}</li>)}
                    </ul>
                  </details>
                )}
                {needsFill && (
                  <Btn size="xs" variant="outline" data-testid={`harness-inline-fill-${row.projectId}`} disabled={!!busyProjectId}
                    onClick={() => onPreviewFill(row.projectId, template.templateId, updatable ? template.latestVersion : row.installedVersion ?? template.latestVersion)}>
                    预览后补齐
                  </Btn>
                )}
              </div>
            );
          })}
        </section>
      )}

      {candidateRows.length > 0 && (
        <section className="space-y-2" aria-label="已有规范，未绑定（候选）">
          <h4 className="font-medium text-foreground">已有规范，未绑定（候选）</h4>
          {candidateRows.map((row) => (
            <div key={row.projectId} className="min-w-0 space-y-2 rounded-lg bg-background/60 p-2.5">
              <p className="break-all font-medium">{row.projectName || row.projectId}</p>
              <p className="text-[11px] text-warn">已有规范，未绑定（不猜测版本）</p>
              <p className="break-all text-[11px] text-muted-foreground">{nodeLabel}</p>
              <p className="break-all text-[11px] text-muted-foreground">
                已检出关键文档：{row.detectedFiles?.slice(0, 4).join("、") || "未提供文档清单"}
              </p>
              <div className="flex flex-wrap items-center gap-1.5">
                <Btn size="xs" variant="outline" data-testid={`harness-inline-bind-${row.projectId}`}
                  disabled={!!busyProjectId} loading={busyProjectId === row.projectId}
                  onClick={() => onBindOnly(row.projectId, template.templateId, template.latestVersion)}>
                  仅绑定
                </Btn>
                <Btn size="xs" variant="outline" data-testid={`harness-inline-candidate-fill-${row.projectId}`} disabled={!!busyProjectId}
                  onClick={() => onPreviewFill(row.projectId, template.templateId, template.latestVersion)}>
                  预览后补齐
                </Btn>
              </div>
            </div>
          ))}
        </section>
      )}
    </div>
  );
}
