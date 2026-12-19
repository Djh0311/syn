import { FolderKanban, X } from "lucide-react";
import { Btn, Dot } from "../../ui";
import { formatProjectDeviceShortLabel } from "../AppShell/projectDeviceLabel";
import type { SelectableProjectOption } from "../AppShell/useRightProjectContext";

export function ProjectPanelSelector({
  projects,
  onSelect,
  onClose,
}: {
  projects: readonly SelectableProjectOption[];
  onSelect: (nodeId: string, projectId: string) => void;
  onClose: () => void;
}) {
  return (
    <div data-testid="project-panel-root" data-project-bound="false" className="flex h-full min-h-0 flex-col bg-chat">
      <div className="flex h-9 shrink-0 items-center justify-between border-b border-border/70 px-3">
        <span className="text-[13px] font-semibold text-foreground">项目后续</span>
        <Btn
          size="xs"
          variant="ghost"
          aria-label="收起右侧栏"
          title="收起展开面板"
          onClick={onClose}
          className="size-6 justify-center px-0"
        >
          <X size={13} />
        </Btn>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        <div className="mb-2 flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
          <FolderKanban size={13} />
          <span>选择要查看的项目</span>
        </div>
        {projects.length === 0 ? (
          <p className="rounded-xl border border-dashed border-border p-4 text-center text-xs text-muted-foreground">
            当前暂无可查看的业务项目
          </p>
        ) : (
          <div data-testid="project-selector-list" className="space-y-1">
            {projects.map((opt) => {
              const shortDev = formatProjectDeviceShortLabel(opt.nodeLabel, opt.nodeOsKind);
              return (
                <button
                  key={`${opt.nodeId}:${opt.projectId}`}
                  type="button"
                  data-testid={`project-selector-item-${opt.projectId}`}
                  onClick={() => onSelect(opt.nodeId, opt.projectId)}
                  className="flex w-full items-center gap-2 rounded-xl border border-border/70 bg-card px-2.5 py-2 text-left transition-colors hover:bg-accent/55"
                >
                  <Dot c={opt.nodeOnline ? "bg-ok" : "bg-muted-foreground/45"} />
                  <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
                    {opt.project.name}
                  </span>
                  {shortDev && (
                    <span
                      title={opt.nodeLabel}
                      className="shrink-0 rounded bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground"
                    >
                      {shortDev}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
