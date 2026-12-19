import { httpError } from "./db";

const aliases = new Map([
  ["@hourly", "0 * * * *"], ["@daily", "0 0 * * *"], ["@weekly", "0 0 * * 0"],
]);

function invalid(expr: string): never {
  throw httpError(400, `无效的定时表达式：${expr}`);
}

function parseField(source: string, low: number, high: number, expr: string) {
  const values = new Set<number>();
  for (const part of source.split(",")) {
    const match = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part);
    if (!match) invalid(expr);
    const [first, last] = match[1].split("-").map(Number);
    const wildcard = match[1] === "*";
    const start = wildcard ? low : first;
    const end = wildcard ? high : last ?? first;
    const step = Number(match[2] ?? 1);
    if (start < low || end > high || end < start || !Number.isSafeInteger(step) ||
        step < 1 || (match[2] && !wildcard && last === undefined)) invalid(expr);
    for (let n = start; n <= end; n += step) values.add(n);
  }
  return values;
}

function parse(expr: string) {
  const normalized = expr.trim();
  const fields = (aliases.get(normalized) ?? normalized).split(/\s+/);
  if (fields.length !== 5) invalid(expr);
  const bounds = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];
  const values = fields.map((field, i) => parseField(field, bounds[i][0], bounds[i][1], expr));
  return { fields, values };
}

export function validateCron(expr: string) { parse(expr); }

export function matchesCron(expr: string, date: Date) {
  const { fields, values: [min, hour, dom, month, dow] } = parse(expr);
  const day = dom.has(date.getDate());
  const weekday = dow.has(date.getDay()) || (date.getDay() === 0 && dow.has(7));
  // Traditional cron combines day fields with AND when either starts with a star.
  const dayMatches = fields[2].startsWith("*") || fields[4].startsWith("*")
    ? day && weekday : day || weekday;
  return min.has(date.getMinutes()) && hour.has(date.getHours()) &&
    month.has(date.getMonth() + 1) && dayMatches;
}

const pad = (n: number) => String(n).padStart(2, "0");

export function minuteSlot(date: Date) {
  return `${String(date.getFullYear()).padStart(4, "0")}-${pad(date.getMonth()+1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function formatCronSummary(expr: string) {
  const { fields, values } = parse(expr);
  const [min, hour, dom, month, dow] = fields;
  if (dom === "*" && month === "*" && dow === "*") {
    if (/^\d+$/.test(hour) && /^\d+$/.test(min)) return `每天 ${pad(+hour)}:${pad(+min)}`;
    if (/^\*\/\d+$/.test(hour) && /^\d+$/.test(min))
      return `每 ${+hour.slice(2)} 小时` + (+min ? `（第 ${pad(+min)} 分）` : "");
    if (hour === "*") {
      if (min === "*") return "每分钟";
      if (min.startsWith("*/") && /^\d+$/.test(min.slice(2))) return `每 ${+min.slice(2)} 分钟`;
      if (/^\d+$/.test(min)) return +min ? `每小时第 ${pad(+min)} 分` : "每小时整点";
    }
  }
  if (dom === "*" && month === "*" && /^[0-7,-]+$/.test(dow) && /^\d+$/.test(hour) && /^\d+$/.test(min)) {
    const days = [...new Set([...values[4]].map(n => "日一二三四五六"[n % 7]))];
    return (dow === "1-5" ? "工作日" : "每周" + days.join("、")) + ` ${pad(+hour)}:${pad(+min)}`;
  }
  return expr;
}
