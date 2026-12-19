import type { ProjectIdeaItem, ProjectSourceLink, ProjectTodoItem } from "../../../shared/contracts/projectHarnessPlan";
import { cn } from "../../ui";

export type PipelineRowKind = "doing" | "verify" | "todo" | "idea" | "done";

const DOT_STYLES: Record<PipelineRowKind, string> = {
  doing: "border-primary bg-primary",
  verify: "border-warn bg-warn/20",
  todo: "border-muted-foreground/70 bg-transparent",
  idea: "border-dashed border-muted-foreground/70 bg-transparent",
  done: "border-ok bg-ok",
};

export function ProjectTodoRow({
  item,
  kind,
  onInsert,
  onOpenSource,
}: {
  item: ProjectTodoItem;
  kind: Exclude<PipelineRowKind, "idea">;
  onInsert?: (item: ProjectTodoItem) => void;
  onOpenSource: (source: ProjectSourceLink) => void;
}) {
  const waitingText =
    item.waitingKind !== null
      ? item.waitingLabel?.trim() || (item.waitingKind === "verify" ? "等你验" : "等你定")
      : null;

  return (
    <div
      data-testid={`project-todo-item-${item.itemId}`}
      className="group/item relative grid grid-cols-[14px_1fr] gap-1.5 rounded-lg px-2 py-1.5 transition-colors hover:bg-card hover:shadow-xs focus-within:bg-card focus-within:shadow-xs"
    >
      <span
        aria-hidden
        className={cn("mt-[5px] size-2 rounded-full border-[1.5px]", DOT_STYLES[kind])}
      />
      <div className="min-w-0">
        <div className="text-[12.5px] leading-[1.45] text-foreground break-words">{item.title}</div>
        <div className="mt-0.5 flex flex-wrap items-center gap-1 text-[10.5px] text-muted-foreground">
          {waitingText && (
            <span className="rounded bg-warn/15 px-1.5 py-0 font-semibold text-warn">{waitingText}</span>
          )}
          {item.authorKind === "ai" && (
            <span className="rounded bg-primary/10 px-1.5 py-0 text-primary">AI 提</span>
          )}
          {item.tags.map((tag) => (
            <span
              key={tag}
              className={cn(
                "rounded px-1.5 py-0",
                tag.includes("暂停") ? "bg-accent text-muted-foreground" : "bg-secondary text-muted-foreground",
              )}
            >
              {tag}
            </span>
          ))}
          {item.source && (
            <button
              type="button"
              onClick={() => onOpenSource(item.source!)}
              title={item.source.href}
              className="rounded border border-border px-1.5 py-0 text-muted-foreground transition-colors hover:border-foreground/30 hover:text-foreground"
            >
              {item.source.label}
            </button>
          )}
          {item.date && <span>{item.date}</span>}
        </div>
      </div>

      <div className="pointer-events-none absolute right-1.5 top-1 hidden items-center gap-1 rounded-md bg-card/95 pl-1 group-hover/item:pointer-events-auto group-hover/item:flex group-focus-within/item:pointer-events-auto group-focus-within/item:flex">
        {onInsert && kind !== "done" && (
          <button
            type="button"
            data-testid={`todo-insert-btn-${item.itemId}`}
            onClick={() => onInsert(item)}
            className="rounded border border-border bg-card px-1.5 py-0.5 text-[10.5px] text-foreground shadow-2xs transition-colors hover:bg-accent"
          >
            带入对话
          </button>
        )}
        {item.source && (
          <button
            type="button"
            data-testid={`todo-source-btn-${item.itemId}`}
            onClick={() => onOpenSource(item.source!)}
            className="rounded border border-border bg-card px-1.5 py-0.5 text-[10.5px] text-foreground shadow-2xs transition-colors hover:bg-accent"
          >
            出处
          </button>
        )}
      </div>
    </div>
  );
}

export function ProjectIdeaRow({
  item,
  promoting,
  nodeOnline,
  onPromote,
  onInsert,
  onOpenSource,
}: {
  item: ProjectIdeaItem;
  promoting: boolean;
  nodeOnline: boolean;
  onPromote: (item: ProjectIdeaItem) => void;
  onInsert: (item: ProjectIdeaItem) => void;
  onOpenSource: (source: ProjectSourceLink) => void;
}) {
  return (
    <div
      data-testid={`project-idea-item-${item.itemId}`}
      className="group/item relative grid grid-cols-[14px_1fr] gap-1.5 rounded-lg px-2 py-1.5 transition-colors hover:bg-card hover:shadow-xs focus-within:bg-card focus-within:shadow-xs"
    >
      <span
        aria-hidden
        className={cn("mt-[5px] size-2 rounded-full border-[1.5px]", DOT_STYLES.idea)}
      />
      <div className="min-w-0">
        <div className="text-[12.5px] leading-[1.45] text-foreground break-words">{item.title}</div>
        <div className="mt-0.5 flex flex-wrap items-center gap-1 text-[10.5px] text-muted-foreground">
          {item.authorKind === "ai" && (
            <span className="rounded bg-primary/10 px-1.5 py-0 text-primary">AI 提</span>
          )}
          {item.channelLabel && (
            <span className="rounded bg-secondary px-1.5 py-0 text-muted-foreground">{item.channelLabel}</span>
          )}
          {item.tags.map((tag) => (
            <span key={tag} className="rounded bg-secondary px-1.5 py-0 text-muted-foreground">
              {tag}
            </span>
          ))}
          {item.source && (
            <button
              type="button"
              onClick={() => onOpenSource(item.source!)}
              title={item.source.href}
              className="rounded border border-border px-1.5 py-0 text-muted-foreground transition-colors hover:border-foreground/30 hover:text-foreground"
            >
              {item.source.label}
            </button>
          )}
          {item.date && <span>{item.date}</span>}
        </div>
      </div>

      <div className="pointer-events-none absolute right-1.5 top-1 hidden items-center gap-1 rounded-md bg-card/95 pl-1 group-hover/item:pointer-events-auto group-hover/item:flex group-focus-within/item:pointer-events-auto group-focus-within/item:flex">
        <button
          type="button"
          data-testid={`idea-promote-btn-${item.itemId}`}
          disabled={!nodeOnline || promoting}
          onClick={() => onPromote(item)}
          className="rounded border border-primary/40 bg-card px-1.5 py-0.5 text-[10.5px] font-medium text-primary shadow-2xs transition-colors hover:bg-primary/10 disabled:opacity-45"
        >
          {promoting ? "转换中…" : "转待办"}
        </button>
        <button
          type="button"
          data-testid={`idea-insert-btn-${item.itemId}`}
          onClick={() => onInsert(item)}
          className="rounded border border-border bg-card px-1.5 py-0.5 text-[10.5px] text-foreground shadow-2xs transition-colors hover:bg-accent"
        >
          带入对话
        </button>
        {item.source && (
          <button
            type="button"
            data-testid={`idea-source-btn-${item.itemId}`}
            onClick={() => onOpenSource(item.source!)}
            className="rounded border border-border bg-card px-1.5 py-0.5 text-[10.5px] text-foreground shadow-2xs transition-colors hover:bg-accent"
          >
            出处
          </button>
        )}
      </div>
    </div>
  );
}
