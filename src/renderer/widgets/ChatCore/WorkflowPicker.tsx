import { useEffect, useRef, useState } from "react";
import { Workflow } from "lucide-react";
import type { WorkflowItem } from "../../../shared/protocol";
import { SelectMenu } from "../../ui";
import { Switch } from "../../ui";

interface Props {
  items: WorkflowItem[];
  ids: string[];
  change: (ids: string[]) => void;
  disabled?: boolean;
}
export function WorkflowChips({items, ids, change, disabled}: Props) {
  if (!ids.length) return null;
  return <div className="mb-2 flex flex-wrap gap-1">
    {ids.map(id => {
      const wf = items.find(i => i.id === id);
      const title = wf?.title ?? id;
      const isProject = wf?.scope === "project";
      const scopeHint = isProject ? `项目（${wf?.projectName || "项目专属"}）` : "通用";
      const tooltip = wf?.filePath ? `${scopeHint} · ${wf.filePath}（点一下移除）` : "点一下移除这个工作流";
      return <button key={id} disabled={disabled} aria-label={"移除工作流：" + title}
        title={tooltip}
        className="max-w-full truncate rounded-full bg-accent px-2 py-1 text-xs hover:bg-accent/70"
        onClick={() => change(ids.filter(i => i !== id))}>
        {isProject && wf?.projectName ? <span className="mr-1 opacity-75">[{wf.projectName}]</span> : null}
        {title} ×
      </button>;
    })}
  </div>;
}
/**
 * Workflows ride along with a turn only when 「本轮带入工作流」 is switched on (off by default).
 * Switching it off clears this turn's picks; once the turn is sent (picks cleared from outside) it falls back to off.
 */
export function WorkflowPicker({items, ids, change, disabled, manage, emptyText}: Props & {manage: () => void; emptyText?: string}) {
  const [armed, setArmed] = useState(false);
  const ownChange = useRef(false);
  const on = armed || ids.length > 0;
  useEffect(() => {
    if (ownChange.current) { ownChange.current = false; return; }
    if (!ids.length) setArmed(false);
  }, [ids.length]);
  // Nothing to pick yet: keep the composer toolbar quiet. Workflows are created on the 工作流 page.
  if (!items.length && !ids.length && !emptyText) return null;
  function pick(next: string[]) {
    ownChange.current = true;
    setArmed(true);
    change(next);
  }
  function toggle(next: boolean) {
    setArmed(next);
    if (!next && ids.length) { ownChange.current = true; change([]); }
  }
  return <SelectMenu ariaLabel="工作流" title={ids.length ? `工作流（已选 ${ids.length} 个）` : "工作流"} value="" selectedValues={ids} searchable side="top" variant="ghost" hideChevron
    disabled={disabled} className={ids.length ? "h-7 shrink-0 bg-accent text-foreground" : "size-7 shrink-0 text-muted-foreground hover:text-foreground"} searchPlaceholder="搜索工作流"
    placeholder={<span className="relative inline-flex items-center justify-center"><Workflow size={14}/>{ids.length > 0 && <span className="num ml-1 text-[10px] font-medium">{ids.length}</span>}</span>}
    headerAction={<label className="flex shrink-0 cursor-pointer items-center gap-1.5 border-l pl-2 text-[11px] text-muted-foreground"
      data-testid="workflow-carry-switch">
      本轮带入工作流
      <Switch on={on} label={on ? "关闭本轮带入工作流" : "开启本轮带入工作流"} disabled={disabled} onChange={toggle}/>
    </label>}
    options={items.map(i => {
      const isProject = i.scope === "project";
      const scopeLabel = isProject ? `项目（${i.projectName || "项目专属"}）` : "通用";
      return {
        value: i.id,
        label: i.title,
        group: isProject ? `项目工作流 · ${i.projectName || "项目专属"}` : "通用工作流",
        badge: (
          <span
            className={
              isProject
                ? "shrink-0 rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary"
                : "shrink-0 rounded bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground"
            }
          >
            {scopeLabel}
          </span>
        ),
        description: i.summary,
        searchText: [i.source, scopeLabel, i.projectName, i.filePath].filter(Boolean).join(" "),
        disabled: !on,
      };
    })}
    onChange={id => on && pick(ids.includes(id) ? ids.filter(i => i !== id) : [...ids,id])}
    emptyText={emptyText ?? "没有匹配的工作流"}
    footerAction={<button type="button" className="border-t p-2 text-left hover:bg-accent" onClick={manage}>管理工作流…</button>} />;
}
