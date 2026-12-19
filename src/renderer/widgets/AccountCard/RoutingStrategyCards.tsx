import type { ReactNode } from "react";
import { BatteryLow, ListOrdered, Repeat2, Sparkles } from "lucide-react";
import type { RoutingStrategyId } from "../../../shared/protocol";
import { Dot, SelectMenu, cn } from "../../ui";

export type RoutingEngineId = "agy" | "codex" | "lenny";

export const strategies: { v: RoutingStrategyId; l: string }[] = [
  "智能",
  "按顺序",
  "用完再换",
  "轮流",
  "用量少的优先",
  "到期前用完",
  "免费优先",
  "速度优先",
  "最便宜优先",
].map((l, i) => ({
  l,
  v: (["", "order", "drain", "rotate", "usage", "pace", "free", "fast", "cheap"] as const)[i],
}));

/** The four everyday strategies get a big visual card; the rest live under 「更多策略」. */
const primary: { v: RoutingStrategyId; hint: string; icon: ReactNode }[] = [
  { v: "", hint: "自动挑最合适", icon: <Sparkles size={16} /> },
  { v: "order", hint: "按顺序依次用", icon: <ListOrdered size={16} /> },
  { v: "drain", hint: "用完才换下个", icon: <BatteryLow size={16} /> },
  { v: "rotate", hint: "账号均匀轮换", icon: <Repeat2 size={16} /> },
];

/** AGY / Codex only understand the first six strategies; the account gateway understands all of them. */
export function strategiesFor(engine: RoutingEngineId) {
  return engine === "lenny" ? strategies : strategies.slice(0, 6);
}

export function StrategyPicker({
  engine,
  value,
  labels,
  disabled,
  compact = false,
  onChange,
}: {
  engine: RoutingEngineId;
  value: string;
  labels?: Record<string, string>;
  disabled: boolean;
  compact?: boolean;
  onChange: (v: RoutingStrategyId) => void;
}) {
  const label = (s: { v: RoutingStrategyId; l: string }) => labels?.[s.v] ?? s.l;
  const more = strategiesFor(engine).slice(4);
  const moreActive = more.some((s) => s.v === value);
  if (compact) {
    return (
      <div className="flex flex-wrap items-center gap-1" role="radiogroup" aria-label="选号策略">
        <div className="inline-flex flex-wrap items-center rounded-lg hairline bg-background/60 p-0.5">
          {primary.map((p) => {
            const s = strategies.find((x) => x.v === p.v)!;
            const on = value === p.v;
            return (
              <button
                key={p.v || "smart"}
                type="button"
                role="radio"
                aria-checked={on}
                aria-busy={disabled || undefined}
                data-testid="strategy-card"
                disabled={disabled}
                title={p.hint}
                onClick={() => {
                  if (!disabled && !on) onChange(p.v);
                }}
                className={cn(
                  "inline-flex h-6 items-center gap-1 rounded-md px-2 text-[11px] transition-colors disabled:cursor-not-allowed disabled:opacity-60",
                  on
                    ? "bg-accent font-medium text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {label(s)}
              </button>
            );
          })}
        </div>
        {more.length > 0 && (
          <SelectMenu
            size="xs"
            ariaLabel="更多策略"
            placeholder="更多策略"
            disabled={disabled}
            value={moreActive ? value : ""}
            onChange={(v) => {
              if (!disabled) onChange(v as RoutingStrategyId);
            }}
            options={more.map((s) => ({ value: s.v, label: label(s) }))}
          />
        )}
      </div>
    );
  }
  return (
    <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-5" role="radiogroup" aria-label="选号策略">
      {primary.map((p) => {
        const s = strategies.find((x) => x.v === p.v)!;
        const on = value === p.v;
        return (
          <button
            key={p.v || "smart"}
            type="button"
            role="radio"
            aria-checked={on}
            aria-busy={disabled || undefined}
            data-testid="strategy-card"
            disabled={disabled}
            onClick={() => {
              if (!disabled && !on) onChange(p.v);
            }}
            className={cn(
              "flex min-h-[52px] flex-col items-start gap-0.5 rounded-lg border px-2.5 py-2 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-60",
              on
                ? "border-primary/60 bg-accent text-foreground ring-1 ring-primary/25"
                : "border-border bg-background/50 text-foreground/85 hover:bg-accent/60",
            )}
          >
            <span className="flex w-full items-center gap-1.5">
              <span className={on ? "text-foreground" : "text-muted-foreground"}>{p.icon}</span>
              <strong className="text-[13px] font-medium">{label(s)}</strong>
              {on && <Dot c="bg-ok" className="ml-auto" />}
            </span>
            <span className="text-[11px] text-muted-foreground">{p.hint}</span>
          </button>
        );
      })}
      {more.length > 0 && (
        <div
          className={cn(
            "col-span-2 flex flex-col justify-center gap-1 rounded-lg border border-dashed px-3 py-2 sm:col-span-4 lg:col-span-1",
            moreActive ? "border-primary/60 bg-accent ring-1 ring-primary/25" : "border-border",
          )}
        >
          <span className="text-[11px] text-muted-foreground">{moreActive ? "当前策略" : "更多策略"}</span>
          <SelectMenu
            ariaLabel="更多策略"
            placeholder={`另有 ${more.length} 种…`}
            disabled={disabled}
            value={moreActive ? value : ""}
            onChange={(v) => {
              if (!disabled) onChange(v as RoutingStrategyId);
            }}
            options={more.map((s) => ({ value: s.v, label: label(s) }))}
          />
        </div>
      )}
    </div>
  );
}
