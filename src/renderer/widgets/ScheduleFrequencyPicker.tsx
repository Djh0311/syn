import { useState } from "react";
import { SelectMenu, cn } from "../ui";

type ScheduleUi =
  | { kind: "daily"; hour: number; minute: number }
  | { kind: "weekly"; hour: number; minute: number; days: number[] }
  | { kind: "hours"; interval: number; minute: number }
  | { kind: "minutes"; interval: number }
  | { kind: "custom"; expression: string };
const hours = [1, 2, 3, 4, 6, 8, 12],
  minutes = [5, 10, 15, 20, 30],
  days = [1, 2, 3, 4, 5, 6, 0];
const names = "日一二三四五六",
  pad = (n: number) => String(n).padStart(2, "0");
export function buildCronExpression(s: ScheduleUi): string {
  switch (s.kind) {
    case "custom":
      return s.expression;
    case "daily":
      return `${s.minute} ${s.hour} * * *`;
    case "weekly":
      return `${s.minute} ${s.hour} * * ${s.days.join(",")}`;
    case "hours":
      return `${s.minute} */${s.interval} * * *`;
    case "minutes":
      return `*/${s.interval} * * * *`;
  }
}
export function parseCronToScheduleUi(expression: string): ScheduleUi {
  const aliases = new Map([["@daily","0 0 * * *"],["@weekly","0 0 * * 0"],["@hourly","0 * * * *"]]);
  const fields = (aliases.get(expression.trim()) ?? expression.trim()).split(/\s+/),
    [m, h, date, month, week] = fields;
  if (fields.length === 5 && date === "*" && month === "*") {
    if (/^\d+$/.test(m) && +m < 60) {
      if (/^\d+$/.test(h) && +h < 24) {
        if (week === "*") return { kind: "daily", hour: +h, minute: +m };
        if (/^[0-7](-[0-7])?(,[0-7](-[0-7])?)*$/.test(week)) {
          const selected = new Set<number>();
          for (const range of week.split(",")) {
            const [start, end = start] = range.split("-").map(Number);
            if (end < start) return {kind:"custom", expression};
            for (let d = start; d <= end; d++) selected.add(d % 7);
          }
          return {kind:"weekly", hour:+h, minute:+m, days:[...selected]};
        }
      }
      if (week === "*" && (h === "*" || (/^\*\/\d+$/.test(h) && hours.includes(+h.slice(2)))))
        return { kind: "hours", minute: +m, interval: h === "*" ? 1 : +h.slice(2) };
    }
    if (h === "*" && week === "*" && /^\*\/\d+$/.test(m) && minutes.includes(+m.slice(2)))
      return { kind: "minutes", interval: +m.slice(2) };
  }
  return { kind: "custom", expression };
}
export function describeScheduleUi(s: ScheduleUi): string {
  switch (s.kind) {
    case "daily":
      return `每天 ${pad(s.hour)}:${pad(s.minute)}`;
    case "weekly":
      return `每周${s.days.map((d) => names[d]).join("、")} ${pad(s.hour)}:${pad(s.minute)}`;
    case "hours":
      return `每隔 ${s.interval} 小时的第 ${s.minute} 分钟`;
    case "minutes":
      return `每隔 ${s.interval} 分钟`;
    case "custom":
      return "按自定义规则";
  }
}

const CRON_ALIASES = new Map([
  ["@hourly", "0 * * * *"],
  ["@daily", "0 0 * * *"],
  ["@weekly", "0 0 * * 0"],
]);

function parseCronField(source: string, low: number, high: number): Set<number> | null {
  const values = new Set<number>();
  for (const part of source.split(",")) {
    const match = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part);
    if (!match) return null;
    const [first, last] = match[1].split("-").map(Number);
    const wildcard = match[1] === "*";
    const start = wildcard ? low : first;
    const end = wildcard ? high : last ?? first;
    const step = Number(match[2] ?? 1);
    if (
      start < low ||
      end > high ||
      end < start ||
      !Number.isSafeInteger(step) ||
      step < 1 ||
      (match[2] && !wildcard && last === undefined)
    ) {
      return null;
    }
    for (let n = start; n <= end; n += step) values.add(n);
  }
  return values;
}

/** Pure-frontend next-run estimator matching `src/kernel/cron.ts` (`matchesCron`) semantics without pulling `db.ts` into the renderer bundle. */
export function estimateNextCronRun(expr: string, nowMs = Date.now()): Date | null {
  const normalized = expr.trim();
  if (!normalized) return null;
  const fields = (CRON_ALIASES.get(normalized) ?? normalized).split(/\s+/);
  if (fields.length !== 5) return null;
  const bounds: readonly [number, number][] = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];
  const parsed: Set<number>[] = [];
  for (let i = 0; i < 5; i++) {
    const set = parseCronField(fields[i], bounds[i][0], bounds[i][1]);
    if (!set || !set.size) return null;
    parsed.push(set);
  }
  const [min, hour, dom, month, dow] = parsed;
  const andDay = fields[2].startsWith("*") || fields[4].startsWith("*");
  const limitMs = nowMs + 366 * 24 * 3600_000;
  let d = new Date(nowMs);
  d.setSeconds(0, 0);
  d.setMinutes(d.getMinutes() + 1);

  for (let step = 0; step < 1500 && d.getTime() <= limitMs; step++) {
    const prev = d.getTime();
    if (!month.has(d.getMonth() + 1)) {
      d.setMonth(d.getMonth() + 1, 1);
      d.setHours(0, 0, 0, 0);
      if (d.getTime() <= prev) d = new Date(prev + 60_000);
      continue;
    }
    const day = dom.has(d.getDate());
    const weekday = dow.has(d.getDay()) || (d.getDay() === 0 && dow.has(7));
    const dayMatches = andDay ? day && weekday : day || weekday;
    if (!dayMatches) {
      d.setDate(d.getDate() + 1);
      d.setHours(0, 0, 0, 0);
      if (d.getTime() <= prev) d = new Date(prev + 60_000);
      continue;
    }
    if (!hour.has(d.getHours())) {
      d.setHours(d.getHours() + 1, 0, 0, 0);
      if (d.getTime() <= prev) d = new Date(prev + 60_000);
      continue;
    }
    if (!min.has(d.getMinutes())) {
      d.setMinutes(d.getMinutes() + 1, 0, 0);
      if (d.getTime() <= prev) d = new Date(prev + 60_000);
      continue;
    }
    return d;
  }
  return null;
}

const kindTabs = [
  { kind: "daily", label: "每天", preset: "0 8 * * *" },
  { kind: "weekly", label: "每周", preset: "0 8 * * 1" },
  { kind: "hours", label: "每隔几小时", preset: "0 */2 * * *" },
  { kind: "minutes", label: "每隔几分钟", preset: "*/15 * * * *" },
  { kind: "custom", label: "自定义", preset: "" },
] as const;

const timePresets = [
  { label: "08:00", hour: 8, minute: 0 },
  { label: "09:00", hour: 9, minute: 0 },
  { label: "20:00", hour: 20, minute: 0 },
];

export function ScheduleFrequencyPicker({ initial = "0 8 * * *" }: { initial?: string }) {
  const [s, set] = useState(() => parseCronToScheduleUi(initial));
  const cron = buildCronExpression(s);
  const nextRun = estimateNextCronRun(cron);
  return (
    <section className="space-y-3 rounded-xl hairline bg-card/60 p-3.5 text-xs">
      {/* Frequency kind segmented tabs */}
      <div className="flex flex-wrap gap-1 rounded-lg bg-accent/55 p-1" role="group" aria-label="执行频率">
        {kindTabs.map((tab) => (
          <button
            type="button"
            key={tab.kind}
            aria-pressed={s.kind === tab.kind}
            onClick={() =>
              set(
                tab.kind === "custom"
                  ? { kind: "custom", expression: cron }
                  : parseCronToScheduleUi(tab.preset),
              )
            }
            className={cn(
              "h-6.5 flex-1 whitespace-nowrap rounded-md px-2.5 py-1 text-[11.5px] transition-colors",
              s.kind === tab.kind
                ? "bg-card font-medium text-foreground shadow-sm"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {/* Weekly day-of-week strip with quick helpers */}
      {s.kind === "weekly" && (
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center gap-1">
            {days.map((d) => (
              <button
                type="button"
                key={d}
                aria-pressed={s.days.includes(d)}
                title={s.days.length === 1 && s.days.includes(d) ? "至少保留一天" : undefined}
                className="rounded-full border px-2 py-1 transition-colors hover:bg-accent aria-pressed:border-foreground/25 aria-pressed:bg-foreground aria-pressed:text-background"
                onClick={() => {
                  const next = days.filter((day) => (day === d ? !s.days.includes(d) : s.days.includes(day)));
                  if (next.length) set({ ...s, days: next });
                }}
              >
                周{names[d]}
              </button>
            ))}
            <span className="mx-1 h-3.5 w-px bg-border" aria-hidden />
            {(
              [
                ["工作日", [1, 2, 3, 4, 5]],
                ["周末", [6, 0]],
                ["每天", [1, 2, 3, 4, 5, 6, 0]],
              ] as [string, number[]][]
            ).map(([label, selection]) => (
              <button
                type="button"
                key={label}
                className="rounded-full px-1.5 py-1 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                onClick={() => set({ ...s, days: [...selection] })}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Time of day for daily / weekly */}
      {(s.kind === "daily" || s.kind === "weekly") && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <span className="text-muted-foreground">执行时间</span>
          <span className="inline-flex items-center gap-1">
            <SelectMenu
              size="xs"
              ariaLabel="时"
              value={String(s.hour)}
              onChange={(v) => set({ ...s, hour: +v })}
              options={Array.from({ length: 24 }, (_, i) => i).map((n) => ({ value: String(n), label: pad(n) }))}
            />
            <span aria-hidden className="text-muted-foreground">:</span>
            <SelectMenu
              size="xs"
              ariaLabel="分"
              value={String(s.minute)}
              onChange={(v) => set({ ...s, minute: +v })}
              options={Array.from({ length: 60 }, (_, i) => i).map((n) => ({ value: String(n), label: pad(n) }))}
            />
          </span>
          <span className="inline-flex items-center gap-1">
            {timePresets.map((p) => (
              <button
                type="button"
                key={p.label}
                aria-pressed={s.hour === p.hour && s.minute === p.minute}
                onClick={() => set({ ...s, hour: p.hour, minute: p.minute })}
                className="num rounded-full border px-2 py-0.5 text-[11px] transition-colors hover:bg-accent aria-pressed:border-foreground/25 aria-pressed:bg-accent aria-pressed:text-foreground"
              >
                {p.label}
              </button>
            ))}
          </span>
        </div>
      )}

      {/* Interval selectors for hours / minutes */}
      {(s.kind === "hours" || s.kind === "minutes") && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-2">
          <span className="text-muted-foreground">每隔</span>
          <SelectMenu
            size="xs"
            ariaLabel={s.kind === "hours" ? "间隔小时" : "间隔分钟"}
            value={String(s.interval)}
            onChange={(v) => set({ ...s, interval: +v })}
            options={(s.kind === "hours" ? hours : minutes).map((n) => ({ value: String(n), label: String(n) }))}
          />
          <span className="text-muted-foreground">{s.kind === "hours" ? "小时" : "分钟"}</span>
          {s.kind === "hours" && (
            <>
              <span className="text-muted-foreground">的第</span>
              <SelectMenu
                size="xs"
                ariaLabel="分钟"
                value={String(s.minute)}
                onChange={(v) => set({ ...s, minute: +v })}
                options={Array.from({ length: 60 }, (_, i) => i).map((n) => ({ value: String(n), label: pad(n) }))}
              />
              <span className="text-muted-foreground">分钟</span>
            </>
          )}
        </div>
      )}

      {/* Direct cron input for custom rules */}
      {s.kind === "custom" && (
        <div className="space-y-1.5">
          <input
            aria-label="自定义执行规则"
            className="field font-mono"
            value={s.expression}
            placeholder="分 时 日 月 星期，例如 0 9 * * 1-5"
            onChange={(e) => set({ kind: "custom", expression: e.target.value })}
          />
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            五段依次是「分 时 日 月 星期」。例：<code className="num">0 9 * * 1-5</code> = 工作日 9 点，
            <code className="num">30 20 * * 0</code> = 每周日 20:30。
          </p>
        </div>
      )}

      {/* Live preview banner with next estimated run */}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg bg-accent/70 px-3 py-2">
        <span className="font-medium text-foreground/90">
          {s.kind === "custom" ? "按自定义规则运行" : describeScheduleUi(s)}
        </span>
        <span className="text-muted-foreground">到点会在所选项目里自动新开一条对话来执行</span>
        {nextRun ? (
          <span className="num ml-auto shrink-0 rounded-full bg-background/70 px-2 py-0.5 text-[11px] text-foreground/85">
            下次预计执行：{nextRun.getMonth() + 1}/{pad(nextRun.getDate())} {pad(nextRun.getHours())}:{pad(nextRun.getMinutes())}
          </span>
        ) : (
          <span className="ml-auto shrink-0 text-[11px] text-warn">暂时算不出下次执行时间，请检查规则</span>
        )}
      </div>

      <input type="hidden" name="cron" value={cron} />
      <details>
        <summary className="text-muted-foreground">高级：自定义执行规则（cron 表达式）</summary>
        <p className="mt-2 text-muted-foreground">五段依次是：分 时 日 月 星期，例如「0 9 * * 1-5」= 工作日 09:00。</p>
        <input
          aria-label="高级 cron 表达式"
          className="field mt-2 font-mono"
          value={cron}
          onChange={(e) => set({ kind: "custom", expression: e.target.value })}
          onBlur={() => set(parseCronToScheduleUi(cron))}
        />
      </details>
    </section>
  );
}
