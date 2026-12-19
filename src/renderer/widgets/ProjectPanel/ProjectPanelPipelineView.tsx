import { ChevronDown, ChevronRight } from "lucide-react";
import type {
  MistakeEntry,
  ProjectIdeaItem,
  ProjectSourceLink,
  ProjectTodoItem,
} from "../../../shared/contracts/projectHarnessPlan";
import {
  setProjectPanelViewState,
  type ProjectPanelViewState,
  type ProjectPipelineView,
} from "../../store/projectHarnessStore";
import { openFilePreview } from "../../store/workbenchStore";
import { cn } from "../../ui";
import { ProjectIdeaRow, ProjectTodoRow } from "./ProjectPipelineItemRow";

const DONE_PREVIEW_LIMIT = 5;

export interface ProjectPanelPipelineViewProps {
  nodeId: string;
  projectId: string;
  nodeOnline: boolean;
  viewState: ProjectPanelViewState;
  doingItems: readonly ProjectTodoItem[];
  verifyItems: readonly ProjectTodoItem[];
  todoItems: readonly ProjectTodoItem[];
  doneItems: readonly ProjectTodoItem[];
  dedupedIdeas: readonly ProjectIdeaItem[];
  recentMistakes: readonly MistakeEntry[];
  promotingIdeaIds: Record<string, boolean>;
  onInsertTodo: (item: ProjectTodoItem) => void;
  onInsertIdea: (item: ProjectIdeaItem) => void;
  onPromoteIdea: (item: ProjectIdeaItem) => void;
  onOpenSource: (source: ProjectSourceLink) => void;
}

export function ProjectPanelPipelineView({
  nodeId,
  projectId,
  nodeOnline,
  viewState,
  doingItems,
  verifyItems,
  todoItems,
  doneItems,
  dedupedIdeas,
  recentMistakes,
  promotingIdeaIds,
  onInsertTodo,
  onInsertIdea,
  onPromoteIdea,
  onOpenSource,
}: ProjectPanelPipelineViewProps) {
  const setPipelineView = (pipelineView: ProjectPipelineView) => {
    setProjectPanelViewState(nodeId, projectId, { pipelineView });
  };

  const toggleGroupFold = (groupId: string) => {
    setProjectPanelViewState(nodeId, projectId, (prev) => ({
      ...prev,
      foldedGroups: { ...prev.foldedGroups, [groupId]: !prev.foldedGroups[groupId] },
    }));
  };

  const visibleDone = viewState.showAllDone ? doneItems : doneItems.slice(0, DONE_PREVIEW_LIMIT);
  const hiddenDoneCount = Math.max(0, doneItems.length - visibleDone.length);

  return (
    <>
      {/* 5-Cell Pipeline (.pipe) with "推进中" band over middle 3 cells */}
      <div data-testid="project-pipeline" className="relative mx-1 mb-2.5 mt-5 grid grid-cols-5 gap-1">
        <div
          aria-hidden
          className={cn(
            "pointer-events-none absolute -bottom-1 -top-1 left-[calc(20%+1px)] w-[calc(60%-2px)] rounded-[10px] bg-primary/10 transition-opacity",
            viewState.pipelineView === "active" ? "opacity-100" : "opacity-35",
          )}
        >
          <span className="absolute -top-4 left-1/2 -translate-x-1/2 whitespace-nowrap text-[10px] font-medium text-primary">
            推进中
          </span>
        </div>

        {(
          [
            { key: "idea", count: dedupedIdeas.length, label: "想法", view: "idea" as const, arrow: true },
            { key: "todo", count: todoItems.length, label: "待办", view: "active" as const, arrow: true },
            { key: "doing", count: doingItems.length, label: "在做", view: "active" as const, arrow: true },
            { key: "verify", count: verifyItems.length, label: "待验", view: "active" as const, arrow: true },
            { key: "done", count: doneItems.length, label: "完成", view: "done" as const, arrow: false },
          ] as const
        ).map((cell) => {
          const selected = viewState.pipelineView === cell.view;
          return (
            <button
              key={cell.key}
              type="button"
              data-testid={`project-pipe-${cell.key}`}
              aria-pressed={selected}
              onClick={() => setPipelineView(cell.view)}
              className={cn(
                "relative z-10 flex flex-col items-center rounded-lg border py-1.5 transition-colors",
                selected
                  ? "border-border bg-card shadow-2xs"
                  : "border-transparent bg-transparent hover:bg-card/60",
              )}
            >
              <span className="num text-[15px] font-semibold leading-tight text-foreground">{cell.count}</span>
              <span className="text-[11px] text-muted-foreground">{cell.label}</span>
              {cell.arrow && (
                <span aria-hidden className="absolute -right-1.5 top-3 text-[10px] text-muted-foreground/60">
                  ›
                </span>
              )}
            </button>
          );
        })}
      </div>

      {/* Active View (在做 / 待验 / 待办) */}
      {viewState.pipelineView === "active" && (
        <div data-testid="project-view-active" className="space-y-1.5">
          {(
            [
              { id: "doing", title: "在做", kind: "doing" as const, items: doingItems },
              { id: "verify", title: "待验", kind: "verify" as const, items: verifyItems },
              { id: "todo", title: "待办", kind: "todo" as const, items: todoItems },
            ] as const
          ).map((group) => {
            const folded = Boolean(viewState.foldedGroups[group.id]);
            return (
              <div key={group.id} data-testid={`project-group-${group.id}`}>
                <button
                  type="button"
                  onClick={() => toggleGroupFold(group.id)}
                  aria-expanded={!folded}
                  className="flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-[11.5px] font-semibold text-muted-foreground transition-colors hover:bg-card/70"
                >
                  {folded ? <ChevronRight size={11} /> : <ChevronDown size={11} />}
                  <span>{group.title}</span>
                  <span className="num font-medium">{group.items.length}</span>
                </button>
                {!folded && (
                  <div className="space-y-0.5">
                    {group.items.length === 0 ? (
                      <p className="px-6 py-1 text-[11px] text-muted-foreground/65">暂无</p>
                    ) : (
                      group.items.map((item) => (
                        <ProjectTodoRow
                          key={item.itemId}
                          item={item}
                          kind={group.kind}
                          onInsert={onInsertTodo}
                          onOpenSource={onOpenSource}
                        />
                      ))
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Ideas View (想法) */}
      {viewState.pipelineView === "idea" && (
        <div data-testid="project-view-idea" className="space-y-0.5">
          {dedupedIdeas.length === 0 ? (
            <p className="py-6 text-center text-xs text-muted-foreground">暂无待梳理的想法</p>
          ) : (
            dedupedIdeas.map((idea) => (
              <ProjectIdeaRow
                key={idea.itemId}
                item={idea}
                promoting={Boolean(promotingIdeaIds[idea.itemId])}
                nodeOnline={nodeOnline}
                onPromote={onPromoteIdea}
                onInsert={onInsertIdea}
                onOpenSource={onOpenSource}
              />
            ))
          )}
        </div>
      )}

      {/* Done View (完成 + 经验回流) */}
      {viewState.pipelineView === "done" && (
        <div data-testid="project-view-done" className="space-y-1">
          {doneItems.length === 0 ? (
            <p className="py-6 text-center text-xs text-muted-foreground">暂无已完成条目</p>
          ) : (
            <>
              <div className="space-y-0.5">
                {visibleDone.map((item) => (
                  <ProjectTodoRow
                    key={item.itemId}
                    item={item}
                    kind="done"
                    onOpenSource={onOpenSource}
                  />
                ))}
              </div>
              {hiddenDoneCount > 0 && (
                <button
                  type="button"
                  onClick={() => setProjectPanelViewState(nodeId, projectId, { showAllDone: true })}
                  className="block px-2 pt-0.5 text-[11.5px] text-primary hover:underline"
                >
                  更早的 {hiddenDoneCount} 件 ›
                </button>
              )}
            </>
          )}

          {/* 经验回流 Card */}
          <button
            type="button"
            data-testid="project-mistakes-backflow"
            onClick={() =>
              openFilePreview({
                nodeId,
                projectId,
                threadId: null,
                relPath: "docs/harness/MISTAKES.md",
                preserveMainSelection: true,
              })
            }
            className="mt-2 block w-full rounded-xl border border-dashed border-border bg-card/65 px-2.5 py-2 text-left text-[11.5px] text-muted-foreground transition-colors hover:bg-card"
          >
            <div className="flex items-center justify-between gap-2">
              <strong className="font-semibold text-foreground">经验回流</strong>
              <span className="text-[10.5px] text-primary">错题本 {recentMistakes.length} 条 ›</span>
            </div>
            {recentMistakes.length > 0 ? (
              <div className="mt-1 space-y-0.5 text-[11px]">
                {recentMistakes.slice(0, 2).map((m, idx) => (
                  <div key={`${m.lineNumber}-${idx}`} className="truncate">
                    · {m.date ? `${m.date} ` : ""}
                    {m.heading}
                  </div>
                ))}
              </div>
            ) : (
              <div className="mt-0.5 text-[11px]">暂无最新错题记录，点击查看 MISTAKES.md</div>
            )}
          </button>
        </div>
      )}
    </>
  );
}
