import { useState } from "react";
import { ChevronRight, Sparkles } from "lucide-react";
import { Btn, Switch, Tag, cn } from "../../ui";
import { ModelVendorIcon } from "../../widgets/BrandIcons";
import { lookupModelRoleTag } from "../../../shared/modelRoleTags";
import { withParts, type ManagedModel } from "./managedModels";

export function ManagedModelRow({
  row, machine, disabled, onChange, compact, showSource,
}: {
  row: ManagedModel;
  machine: string;
  disabled: boolean;
  onChange: (model: ManagedModel, enabled: boolean) => void;
  compact?: boolean;
  showSource?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const count = row.parts.filter(p => p.enabled).length;
  const mixed = count > 0 && count < row.parts.length;
  const multiple = row.parts.length > 1;
  const multiIds = new Set(row.parts.map(p => p.id)).size > 1;
  const units = row.isGateway ? (multiIds ? "项" : "个来源") : "个档位";
  const range = row.isGateway
    ? [...new Set(row.parts.map(p => p.label))].join("、")
    : row.providerId ? "此 API Key" : "该入口全部账号";
  const scope = [machine, row.sourceLabel, range].filter(Boolean).join(" · ");
  const roleTag = compact ? undefined : lookupModelRoleTag(row.id);
  const blocked = disabled || !row.parts.length;
  return (
    <div
      data-testid={compact ? `vendor-model-item-${row.id}` : "switchboard-model-row"}
      data-model-key={row.key} data-source={row.sourceKey}
      className={cn("min-w-0 text-xs transition-colors hover:bg-secondary/45",
        compact ? "rounded-lg hairline px-2.5 py-2" : "px-3.5 py-2.5", !row.enabled && "opacity-75")}
    >
      <div className="flex items-start gap-2">
        <ModelVendorIcon group={row.vendor} modelId={row.id} name={row.name} className="mt-0.5 size-4 shrink-0" />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="truncate text-[13px] font-medium" title={row.name}>{row.name}</span>
            {row.isFree && <Tag className="border-ok/35 bg-ok/10 px-1.5 py-0 text-[10.5px] text-ok"><Sparkles size={10} aria-hidden className="mr-0.5 inline" />限免</Tag>}
            {row.ctx && <span className="num text-[10px] text-muted-foreground">{row.ctx}</span>}
            {showSource && <span className="truncate rounded bg-secondary px-1.5 py-0.5 text-[11px]" data-testid="switchboard-source-tag">{row.sourceLabel}</span>}
          </div>
          {roleTag && <p className="max-w-full truncate text-[10px] text-muted-foreground" title={roleTag.shortTag}>{roleTag.shortTag}</p>}
          {row.description && <p className="mt-0.5 line-clamp-2 text-[11px] text-muted-foreground" title={row.description}>{row.description}</p>}
          <div className="mt-0.5 break-words text-[11px] text-muted-foreground" title={scope}>
            {showSource ? [machine, range].filter(Boolean).join(" · ") : scope}
          </div>
          {!multiIds && <p className="mt-0.5 truncate font-mono text-[10px] text-muted-foreground" title={row.id}>{row.id}</p>}
          {multiple && (
            <Btn size="xs" variant="ghost" data-testid="model-parts" aria-expanded={expanded} onClick={() => setExpanded(v => !v)}>
              <ChevronRight size={12} aria-hidden className={cn(expanded && "rotate-90")} />
              已启用 {count} / {row.parts.length} {units}
            </Btn>
          )}
        </div>
        <Switch size={compact ? "sm" : "md"} checked={row.enabled} mixed={mixed}
          label={`切换 ${row.name}`} testId={`switchboard-toggle-${row.key}`}
          title={`${scope} · ${row.enabled ? "关闭" : "开启"}${multiple ? "全部" : ""}${row.name}`}
          disabled={blocked} onCheckedChange={next => onChange(row, next)} />
      </div>
      {multiple && expanded && (
        <div className="mt-1.5 divide-y border-t pl-5">
          {row.parts.map(part => (
            <div key={JSON.stringify([part.source, part.id])} data-member-id={part.source ?? part.id}
              className="flex min-w-0 items-center justify-between gap-2 py-1.5 text-[11px]">
              <div className="min-w-0">
                <span className="font-medium">{part.label}</span>
                {multiIds && <span className="ml-2 break-all font-mono text-muted-foreground">{part.id}</span>}
              </div>
              <Switch checked={part.enabled} label={`切换 ${row.name} · ${part.label}`} disabled={blocked}
                onCheckedChange={next => onChange(withParts(row, [part]), next)} />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
