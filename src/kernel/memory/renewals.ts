import { checkSecrets } from "../../shared/redaction";
export { checkSecrets } from "../../shared/redaction";
import { createHash } from "node:crypto";
import {
  CreateRenewalRequest,
  type MarkRenewedRequest,
  type RenewalAnomaly,
  type RenewalItem,
  type RenewalLedgerTolerantResponse,
  type RenewalParseAnomaly,
  type RenewalsPayload,
  type UpdateRenewalRequest,
} from "../../shared/protocol";
import fs from "node:fs";
import path from "node:path";
import { isStoppedRenewal } from "../../shared/alertRules";
import { getRenewalGatewayAnchors, normalizeRenewalGatewayAnchor } from "../../shared/renewalAnchors";
import { defaultDataDir } from "../config";
import { resolveUserEnvConfig } from "../userEnvConfig";
import { MarkdownStore, hashContent, readCheckedFile } from "./markdownStore";
import { localDay } from "./ledger";
import { seedRows } from "./renewalSeed";

export const docPath = "续费与成本台账.md";
const columns = ["category", "name", "purpose", "cycle", "costRaw", "nextDueDate", "method", "risk", "notes"] as const;
const headings = [
  "分类",
  "名称",
  "用途/项目",
  "计费周期",
  "费用(原币)",
  "下次到期/重置日",
  "续费方式",
  "风险级",
  "状态/备注",
];
type Row = CreateRenewalRequest & { id: string };
const error = (status: number, message: string) => Object.assign(Error(message), { status });
export function checkMarkdownDirectory(directory: string) {
  if (!fs.lstatSync(directory).isDirectory()) throw Error("请选择本地目录");
  const root=fs.realpathSync(directory);
  const hits:string[]=[];
  function visit(dir:string) {
    if (fs.realpathSync(dir)!==dir) throw Error("扫描目录已变更");
    for (const entry of fs.readdirSync(dir,{withFileTypes:true})) {
      const file=path.join(dir,entry.name);
      if (entry.isDirectory()) visit(file);
      else if (entry.isFile() && /\.md$/i.test(entry.name)) {
        const rel=path.relative(root,file).split(path.sep).join("/");
        const {content}=readCheckedFile(root,rel);
        content.split(/\r?\n/).forEach((line,i)=>{
          if (!checkSecrets(line).ok) hits.push(rel+":"+(i+1));
        });
      }
    }
  }
  visit(root);
  return hits.sort();
}
function guard(text: string) {
  if (!checkSecrets(text).ok) throw error(400, "不可写入密文、密码、Token 或卡号，仅可填写密码库条目名");
}

function cells(line: string) {
  const values: string[] = [];
  let cell = "";
  const body = line.trim().replace(/^\|/, "");
  for (let i = 0; i < body.length; i++) {
    const c = body[i],
      next = body[i + 1];
    if (c === "\\" && (next === "\\" || next === "|" || next === "n")) {
      cell += next === "n" ? "\n" : next;
      i++;
    } else if (c === "|") {
      values.push(cell.trim());
      cell = "";
    } else cell += c;
  }
  if (cell || !body.endsWith("|")) values.push(cell.trim());
  return values;
}
function rowFrom(values: string[]) {
  if (values.length !== 9) throw error(400, "台账行须包含 9 列，请检查 Markdown 表格");
  const parsed = CreateRenewalRequest.safeParse(Object.fromEntries(columns.map((key, i) => [key, values[i]])));
  if (!parsed.success) throw error(400, "台账行的分类、名称、周期、日期、续费方式或风险级无效");
  return parsed.data;
}
function assignId(row: CreateRenewalRequest, used: Set<string>) {
  const base = createHash("sha256")
    .update(JSON.stringify(columns.map((k) => row[k])))
    .digest("hex")
    .slice(0, 12);
  let id = base,
    seq = 1;
  while (used.has(id)) id = base + "-" + ++seq;
  used.add(id);
  return id;
}
export interface ParsedRenewalTable {
  before: string[];
  after: string[];
  newline: string;
  rows: Row[];
  preservedRawRows?: Array<{ afterValidCount: number; raw: string }>;
}
export interface TolerantParsedRenewalTable extends ParsedRenewalTable {
  parseAnomalies: RenewalParseAnomaly[];
}
function formatRowParseReason(lineNumber: number, error: ReturnType<typeof CreateRenewalRequest.safeParse> & { success: false }): string {
  const issue = error.error.issues[0];
  const colKey = typeof issue?.path?.[0] === "string" ? issue.path[0] : "";
  const colIndex = columns.indexOf(colKey as (typeof columns)[number]);
  const colName = colIndex >= 0 ? headings[colIndex] : "";
  const detail = issue?.message || "格式无效";
  return colName
    ? `第 ${lineNumber} 行「${colName}」列无效：${detail}`
    : `第 ${lineNumber} 行台账格式无效：${detail}`;
}
export function parseRenewalTable(text: string): ParsedRenewalTable;
export function parseRenewalTable(text: string, options: { tolerant: false }): ParsedRenewalTable;
export function parseRenewalTable(text: string, options: { tolerant: true }): TolerantParsedRenewalTable;
export function parseRenewalTable(text: string, options?: { tolerant?: boolean }): ParsedRenewalTable | TolerantParsedRenewalTable;
export function parseRenewalTable(
  text: string,
  options?: { tolerant?: boolean },
): ParsedRenewalTable | TolerantParsedRenewalTable {
  const tolerant = options?.tolerant === true;
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => {
    const values = cells(line);
    return values.length === headings.length && headings.every((heading, index) => values[index] === heading);
  });
  const divider = start >= 0 ? cells(lines[start + 1] ?? "") : [];
  if (divider.length !== 9 || divider.some((v) => !/^:?-{3,}:?$/.test(v))) {
    if (!tolerant) throw error(400, "未找到标准 9 列续费台账表头");
    return {
      before: lines,
      after: [],
      newline,
      rows: [],
      parseAnomalies: [
        {
          line: start >= 0 ? start + 2 : 1,
          raw: lines[start >= 0 ? start + 1 : 0] ?? "",
          reason: "未找到标准 9 列续费台账表头",
          hint: `请保留标准 9 列表头：| ${headings.join(" | ")} |`,
        },
      ],
    };
  }
  let end = start + 2;
  const parsed: { row: CreateRenewalRequest; id?: string }[] = [];
  const parseAnomalies: RenewalParseAnomaly[] = [];
  const preservedRawRows: Array<{ afterValidCount: number; raw: string }> = [];
  const used = new Set<string>();
  while (end < lines.length && lines[end].includes("|")) {
    const lineNumber = end + 1;
    const rawLine = lines[end++];
    const values = cells(rawLine);
    if (tolerant && values.length !== 9) {
      parseAnomalies.push({
        line: lineNumber,
        raw: rawLine,
        reason: `第 ${lineNumber} 行包含 ${values.length} 列，须为 9 列`,
        hint: "请检查该行是否多余或缺少 | 分隔符",
      });
      preservedRawRows.push({ afterValidCount: parsed.length, raw: rawLine });
      continue;
    }
    const marker = /\s*<!-- syn-renewal:([a-f0-9]{12}(?:-\d+)?) -->$/.exec(values[8] ?? "");
    const id = marker?.[1];
    if (marker && id) {
      if (used.has(id)) {
        if (!tolerant) throw error(400, "台账含重复条目标识");
        parseAnomalies.push({
          line: lineNumber,
          raw: rawLine,
          reason: `第 ${lineNumber} 行条目标识 ${id} 重复`,
          hint: "请删除重复行或移除重复的 <!-- syn-renewal:... --> 注释",
        });
        preservedRawRows.push({ afterValidCount: parsed.length, raw: rawLine });
        continue;
      }
      values[8] = values[8].slice(0, marker.index);
    }
    if (!tolerant) {
      if (id) used.add(id);
      parsed.push({ row: rowFrom(values), id });
      continue;
    }
    const rowResult = CreateRenewalRequest.safeParse(
      Object.fromEntries(columns.map((key, i) => [key, values[i]])),
    );
    if (!rowResult.success) {
      parseAnomalies.push({
        line: lineNumber,
        raw: rawLine,
        reason: formatRowParseReason(lineNumber, rowResult),
        hint: "分类需为 域名证书/服务器VPS/AI订阅额度/SaaS与保号；到期日支持 YYYY-MM-DD、待补、长期、已停订 或 -",
      });
      preservedRawRows.push({ afterValidCount: parsed.length, raw: rawLine });
      continue;
    }
    if (id) used.add(id);
    parsed.push({ row: rowResult.data, id });
  }
  const base: ParsedRenewalTable = {
    before: lines.slice(0, start),
    after: lines.slice(end),
    newline,
    rows: parsed.map(({ row, id }) => ({ ...row, id: id ?? assignId(row, used) })),
    ...(preservedRawRows.length ? { preservedRawRows } : {}),
  };
  return tolerant ? { ...base, parseAnomalies } : base;
}
export function parseRenewalTableTolerant(text: string): TolerantParsedRenewalTable {
  return parseRenewalTable(text, { tolerant: true });
}
export function serializeRenewalTable(table: ReturnType<typeof parseRenewalTable>) {
  const line = (values: readonly string[]) => "| " + values.join(" | ") + " |";
  const escape = (v: string) =>
    v
      .replace(/\\/g, "\\\\")
      .replace(/\|/g, "\\|")
      .replace(/\r\n?|\n/g, "\\n");
  const serializedRows = table.rows.map((row) =>
    line(columns.map((k) => escape(row[k]) + (k === "notes" ? " <!-- syn-renewal:" + row.id + " -->" : ""))),
  );
  const bodyLines: string[] = [];
  const preserved = table.preservedRawRows ?? [];
  let preservedIdx = 0;
  for (let i = 0; i <= serializedRows.length; i++) {
    while (preservedIdx < preserved.length && preserved[preservedIdx].afterValidCount <= i) {
      bodyLines.push(preserved[preservedIdx++].raw);
    }
    if (i < serializedRows.length) bodyLines.push(serializedRows[i]);
  }
  while (preservedIdx < preserved.length) {
    bodyLines.push(preserved[preservedIdx++].raw);
  }
  return [...table.before, line(headings), line(headings.map(() => "---")), ...bodyLines, ...table.after].join(
    table.newline,
  );
}

type BillingPeriod = { count: number; days: boolean };

function interval(cycle: string): BillingPeriod | null {
  const aliases: Record<string, string> = {
    月付: "1个月",
    每月: "1个月",
    月度: "1个月",
    季付: "3个月",
    每季: "3个月",
    半年: "6个月",
    半年付: "6个月",
    年付: "1年",
    每年: "1年",
    年度: "1年",
    周付: "7天",
    每周: "7天",
    双周: "14天",
  };
  const trimmed = cycle.trim();
  const match = /^(\d+)\s*(天|个?月|年)$/.exec(Object.hasOwn(aliases, trimmed) ? aliases[trimmed] : trimmed);
  if (!match) return null;
  const count = Number(match[1]) * (match[2] === "年" ? 12 : 1);
  return Number.isSafeInteger(count) && count > 0 ? { count, days: match[2] === "天" } : null;
}

function hasNoFixedDueDate(row: Pick<CreateRenewalRequest, "cycle" | "method">): boolean {
  const cycle = row.cycle.trim();
  return cycle === "按量" || cycle === "按量计费" || cycle === "一次性" || row.method === "按量余额";
}

function parseCostPeriodUnit(rawUnit?: string): BillingPeriod | null {
  if (!rawUnit) return null;
  const u = rawUnit.trim().toLowerCase();
  if (/^(?:月|个月|mo|mon|month|monthly)$/.test(u)) return { count: 1, days: false };
  if (/^(?:季|季度|qtr|quarter|quarterly)$/.test(u)) return { count: 3, days: false };
  if (/^(?:半年|half[- ]?year)$/.test(u)) return { count: 6, days: false };
  if (/^(?:年|yr|year|yearly|annual)$/.test(u)) return { count: 12, days: false };
  if (/^(?:周|星期|wk|week|weekly)$/.test(u)) return { count: 7, days: true };
  if (/^(?:天|日|d|day|daily)$/.test(u)) return { count: 1, days: true };
  const numUnit = /^(\d+)\s*(天|日|个?月|年|mo|months?|yr|years?|w|weeks?|d|days?)$/i.exec(u);
  if (numUnit) {
    const n = Number(numUnit[1]);
    if (!Number.isSafeInteger(n) || n <= 0) return null;
    const kind = numUnit[2].toLowerCase();
    if (/^(?:年|yr|years?)$/.test(kind)) return { count: n * 12, days: false };
    if (/^(?:个?月|mo|months?)$/.test(kind)) return { count: n, days: false };
    if (/^(?:w|weeks?)$/.test(kind)) return { count: n * 7, days: true };
    return { count: n, days: true };
  }
  return null;
}

function calendarDay(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const d = new Date(value + "T00:00:00Z");
  return Number.isFinite(d.valueOf()) && d.toISOString().startsWith(value) ? d : null;
}
export function computeNextDueDate(currentDueDate: string, cycle: string, today = new Date()) {
  const step = interval(cycle);
  if (!step) return null;
  const day = localDay(today),
    due = calendarDay(currentDueDate);
  const base = due && currentDueDate >= day ? due : calendarDay(day)!;
  if (step.days) base.setUTCDate(base.getUTCDate() + step.count);
  else {
    const original = base.getUTCDate();
    base.setUTCMonth(base.getUTCMonth() + step.count + 1, 0);
    base.setUTCDate(Math.min(original, base.getUTCDate()));
  }
  return Number.isFinite(base.valueOf()) && base.getUTCFullYear() <= 9999 ? base.toISOString().slice(0, 10) : null;
}
function amount(cost: string): { usd: boolean; value: number; period: BillingPeriod | null } | null {
  const trimmed = cost.trim().replace(/^(?:大约|约|余额|剩余|~|≈)\s*/, "");
  if (!trimmed) return null;
  const m =
    /^(?:(USD|US\$|\$|美元|CNY|RMB|[¥￥]|人民币)\s*([\d,]+(?:\.\d+)?)|([\d,]+(?:\.\d+)?)\s*(USD|美元|CNY|RMB|元|人民币))(?:\s*\/\s*(\d*\s*(?:个月|半年|季度|季|月|年|周|星期|天|日|months?|mon|mo|quarters?|qtr|years?|yr|weeks?|wk|days?|d)))?(?:\s*(?:\([^)]*\)|（[^）]*）|\+[^|]*))*$/i.exec(
      trimmed,
    );
  if (!m) return null;
  const raw = m[2] ?? m[3];
  if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(raw)) return null;
  const value = Number(raw.replace(/,/g, ""));
  if (!Number.isFinite(value)) return null;
  const currencyToken = m[1] ?? m[4];
  return {
    usd: /USD|\$|美元/i.test(currencyToken),
    value,
    period: parseCostPeriodUnit(m[5]),
  };
}
const IGNORE_COMMENT_RE = /<!--\s*syn-gw-ignored:([^>]*?)-->/gi;
const STANDALONE_IGNORE_LINE_RE = /^\s*<!--\s*syn-gw-ignored:[^>]*?-->\s*$/i;

export function extractGatewayAnchor(text: string): string | null {
  return getRenewalGatewayAnchors({ notes: text })[0] ?? null;
}

export function isPendingGatewayConfirm(
  row: Pick<CreateRenewalRequest, "costRaw" | "cycle" | "notes"> &
    Partial<Pick<CreateRenewalRequest, "name" | "purpose" | "nextDueDate" | "risk">>,
): boolean {
  if (isStoppedRenewal(row)) return false;
  if (row.notes.includes("[待确认 · 网关同步]")) return true;
  if (getRenewalGatewayAnchors(row).length > 0) {
    return row.costRaw.trim() === "待补" || row.cycle.trim() === "待确认";
  }
  return false;
}

export function parseIgnoredGatewayAnchors(afterLines: string[]): Set<string> {
  const result = new Set<string>();
  for (const line of afterLines) {
    IGNORE_COMMENT_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = IGNORE_COMMENT_RE.exec(line)) !== null) {
      for (const part of match[1].split(",")) {
        const anchor = part.trim().toLowerCase();
        if (anchor && !anchor.endsWith("/")) result.add(anchor);
      }
    }
  }
  return result;
}

export function upsertIgnoredGatewayAnchors(afterLines: string[], anchors: Set<string>): string[] {
  const normalized = [
    ...new Set([...anchors].map((a) => a.trim().toLowerCase()).filter((a) => a && !a.endsWith("/"))),
  ].sort();
  const commentLine = normalized.length ? `<!-- syn-gw-ignored: ${normalized.join(", ")} -->` : null;
  const hadTrailingEmpty = afterLines.length > 0 && afterLines[afterLines.length - 1] === "";
  const out: string[] = [];
  let placed = false;

  for (const line of afterLines) {
    if (STANDALONE_IGNORE_LINE_RE.test(line)) {
      if (commentLine && !placed) {
        out.push(commentLine);
        placed = true;
      }
      continue;
    }
    IGNORE_COMMENT_RE.lastIndex = 0;
    if (IGNORE_COMMENT_RE.test(line)) {
      const stripped = line.replace(IGNORE_COMMENT_RE, "").trimEnd();
      if (stripped) out.push(stripped);
      if (commentLine && !placed) {
        out.push(commentLine);
        placed = true;
      }
      continue;
    }
    out.push(line);
  }

  if (commentLine && !placed) {
    while (out.length > 0 && out[out.length - 1] === "") out.pop();
    out.push("", commentLine);
    if (hadTrailingEmpty) out.push("");
  } else if (!commentLine) {
    while (out.length > 1 && out[out.length - 1] === "" && out[out.length - 2] === "") out.pop();
  }
  return out;
}

function normalizeRenewalName(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, " ");
}

export function detectRenewalAnomalies(
  rows: readonly CreateRenewalRequest[],
  items: RenewalItem[],
): RenewalItem[] {
  const sourceRows = rows.length ? rows : items;
  const nameCounts = new Map<string, number>();
  const anchorCounts = new Map<string, number>();
  for (const row of sourceRows) {
    const normName = normalizeRenewalName(row.name);
    if (normName) nameCounts.set(normName, (nameCounts.get(normName) ?? 0) + 1);
    for (const anchor of getRenewalGatewayAnchors(row)) {
      anchorCounts.set(anchor, (anchorCounts.get(anchor) ?? 0) + 1);
    }
  }

  return items.map((item) => {
    const anchors = getRenewalGatewayAnchors(item);
    const gatewayAnchor = anchors[0] ?? (item.gatewayAnchor && normalizeRenewalGatewayAnchor(item.gatewayAnchor)) ?? null;
    const isStopped = isStoppedRenewal(item);
    const pendingConfirm = !isStopped && (item.pendingConfirm ?? isPendingGatewayConfirm(item));
    const anomalies: RenewalAnomaly[] = [];
    const trimmedCost = item.costRaw.trim();
    const parsedCost = amount(trimmedCost);

    if (item.method === "永久免费") {
      if (calendarDay(item.nextDueDate) !== null) {
        anomalies.push({
          kind: "free_with_due_date",
          severity: "warn",
          message: `永久免费条目填写了具体到期日 ${item.nextDueDate}，请确认是否改为「长期」或「-」`,
        });
      }
      const isZeroOrEmptyFreeCost =
        trimmedCost === "" ||
        ["免费", "待补", "-", "无"].includes(trimmedCost) ||
        /^([$¥￥]|USD|CNY|RMB)?\s*0+(\.0+)?$/i.test(trimmedCost) ||
        (parsedCost !== null && parsedCost.value === 0);
      if ((parsedCost?.value ?? 0) > 0 || !isZeroOrEmptyFreeCost) {
        anomalies.push({
          kind: "free_with_positive_cost",
          severity: "warn",
          message: `永久免费条目填写了费用「${trimmedCost}」，请核对是否为免费或调整续费方式`,
        });
      }
    } else if (!isStopped) {
      if (!pendingConfirm && (!trimmedCost || trimmedCost === "待补")) {
        anomalies.push({
          kind: "missing_cost",
          severity: "warn",
          message: "付费或额度条目缺少费用信息（当前为待补或空）",
        });
      } else if (trimmedCost !== "" && trimmedCost !== "待补" && parsedCost === null) {
        anomalies.push({
          kind: "unparseable_cost",
          severity: "warn",
          message: `费用「${trimmedCost}」无法解析为标准金额（如 $20 或 CNY 120）`,
        });
      }

      if (
        (item.method === "手动续费" || item.method === "自动扣款") &&
        !pendingConfirm &&
        !hasNoFixedDueDate(item) &&
        !parsedCost?.period &&
        interval(item.cycle) === null
      ) {
        anomalies.push({
          kind: "invalid_cycle",
          severity: "warn",
          message: `计费周期「${item.cycle}」无法推算续费间隔（支持如 月付、季付、年付、30天）`,
        });
      }

      if (
        item.daysUntil !== null &&
        item.daysUntil < 0 &&
        /(?:^|[\s，,。；;·])(正常|在用|运行中|已续费|active)(?:$|[\s，,。；;·])/i.test(item.notes) &&
        !/停用|已停|过期|不续|取消/.test(item.notes)
      ) {
        anomalies.push({
          kind: "expired_marked_normal",
          severity: "critical",
          message: `条目已过期 ${Math.abs(item.daysUntil)} 天，但备注仍标注为正常/在用`,
        });
      }
    }

    const dupName = (nameCounts.get(normalizeRenewalName(item.name)) ?? 0) >= 2;
    const dupAnchor = anchors.find(anchor => (anchorCounts.get(anchor) ?? 0) >= 2);
    if (dupName || dupAnchor) {
      anomalies.push({
        kind: "duplicate_entry",
        severity: "warn",
        message: dupAnchor
          ? `存在重复网关锚点 [gw:${dupAnchor}]`
          : `存在重复条目名称「${item.name.trim()}」`,
      });
    }

    return {
      ...item,
      gatewayAnchor,
      pendingConfirm,
      anomalies,
    };
  });
}

export function evaluateRenewal(row: Row, today = new Date()): RenewalItem {
  const { nextDueDate, method, risk, notes } = row;
  const isFree = method === "永久免费";
  const isStopped = isStoppedRenewal(row);
  const noFixedDueDate = hasNoFixedDueDate(row);
  const due = isFree || isStopped ? null : calendarDay(nextDueDate),
    missingDate = !isFree && !isStopped && !noFixedDueDate && nextDueDate === "待补";
  const daysUntil = due ? (due.valueOf() - calendarDay(localDay(today))!.valueOf()) / 86400000 : null;
  const money = isFree || isStopped ? null : amount(row.costRaw),
    step = money?.period ?? interval(row.cycle);
  const fixed = method === "手动续费" || method === "自动扣款";
  const monthly = fixed && money && step ? (money.value * (step.days ? 30 : 1)) / step.count : null;
  const credit = method === "限时赠金(到期停)" && (daysUntil === null || daysUntil >= 0) ? (money?.value ?? null) : null;
  const lowBalance =
    !isStopped &&
    method === "按量余额" &&
    ((!!money && money.value < (money.usd ? 2 : 15)) || /低余额|仅余|快见底|见底|告急|不足/.test(notes));
  let alertLevel: RenewalItem["alertLevel"] = "none",
    alertReason: string | null = null;
  if (!isFree && !isStopped) {
    if (daysUntil !== null && daysUntil <= 3)
      alertReason = daysUntil < 0 ? "已过期" : "3 天内到期或重置";
    else if (
      method === "自动扣款" &&
      daysUntil !== null &&
      daysUntil <= 7 &&
      /取消|关掉|防扣|防自动|停用|不续/.test(notes)
    )
      alertReason = "即将自动扣款，请确认取消";
    else if (lowBalance) alertReason = "低余额";
    else if (risk === "P0" && missingDate) alertReason = "P0 缺失到期日，请补填";
    if (alertReason) alertLevel = "red";
    else if ((daysUntil !== null && daysUntil >= 4 && daysUntil <= 14) || (risk === "P1" && missingDate)) {
      alertLevel = "yellow";
      alertReason = missingDate ? "请补填到期日" : "近期续费窗口";
    } else if (risk === "P0" && ["域名证书", "服务器VPS"].includes(row.category) && daysUntil !== null && daysUntil >= 15 && daysUntil <= 30) {
      alertLevel = "green";
      alertReason = "周日体检提前预警";
    }
  }
  return {
    ...row,
    daysUntil,
    missingDate,
    lowBalance,
    alertLevel,
    alertReason,
    canQuickRenew: !isFree && !isStopped && computeNextDueDate(nextDueDate, row.cycle, today) !== null,
    monthlyCostCny: money?.usd === false ? monthly : null,
    monthlyCostUsd: money?.usd ? monthly : null,
    creditAmountCny: money?.usd === false ? credit : null,
    creditAmountUsd: money?.usd ? credit : null,
    gatewayAnchor: getRenewalGatewayAnchors(row)[0] ?? null,
    pendingConfirm: isPendingGatewayConfirm(row),
  };
}

export function hasHealthyRenewalBalance(item: RenewalItem): boolean {
  return item.method === "按量余额" &&
    !item.lowBalance &&
    !isStoppedRenewal(item) &&
    amount(item.costRaw) !== null;
}

function priority(i: RenewalItem) {
  if (i.alertLevel === "red")
    return i.daysUntil !== null && i.daysUntil <= 7 && i.alertReason !== "低余额" ? 0 : i.lowBalance ? 1 : 2;
  return { yellow: 3, green: 4, none: 5 }[i.alertLevel];
}
export class RenewalStore {
  constructor(private store: MarkdownStore) {}
  contentSignature = "";
  private listCache?: {
    key: string;
    contentSignature: string;
    payload: RenewalsPayload;
  };
  list(today = new Date()): RenewalsPayload {
    let doc;
    try {
      doc = this.store.readDoc(docPath);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    const kbSync = this.store.lastSyncResult?.paths.includes(docPath) ? this.store.lastSyncResult : undefined;
    const cacheKey = [
      localDay(today),
      doc ? `${doc.updatedAt}:${doc.content.length}:${doc.content}` : "missing",
      kbSync ? `${kbSync.status}:${kbSync.at}:${kbSync.detail}` : "",
    ].join("\0");
    if (this.listCache && this.listCache.key === cacheKey) {
      this.contentSignature = this.listCache.contentSignature;
      return this.listCache.payload;
    }
    const parsedTable = doc ? parseRenewalTable(doc.content, { tolerant: true }) : null;
    const rawRows = parsedTable ? parsedTable.rows : [];
    const parseAnomalies = parsedTable?.parseAnomalies ?? [];
    const evaluated = rawRows
      .map((row) => evaluateRenewal(row, today))
      .sort((a, b) => priority(a) - priority(b) || (a.daysUntil ?? Infinity) - (b.daysUntil ?? Infinity));
    const items = detectRenewalAnomalies(rawRows, evaluated);
    const redAlerts = items.filter((i) => i.alertLevel === "red"),
      yellowWindow = items.filter((i) => i.alertLevel === "yellow"),
      greenAudit = items.filter((i) => i.alertLevel === "green"),
      anomalies = items.filter((i) => (i.anomalies?.length ?? 0) > 0),
      pendingConfirmItems = items.filter((i) => i.pendingConfirm);
    const sum = (key: "monthlyCostCny" | "monthlyCostUsd" | "creditAmountCny" | "creditAmountUsd") =>
      items.reduce((n, i) => n + (i[key] ?? 0), 0);
    this.contentSignature = doc ? createHash("sha256").update(doc.content).digest("hex") : "missing";
    const payload: RenewalsPayload = {
      docPath,
      ...(kbSync && { kbSync }),
      initialized: !!doc,
      updatedAt: doc?.updatedAt ?? null,
      items,
      redAlerts,
      yellowWindow,
      greenAudit,
      anomalies,
      ...(parseAnomalies.length ? { parseAnomalies } : {}),
      pendingConfirmItems,
      summary: {
        totalCount: items.length,
        redCount: redAlerts.length,
        yellowCount: yellowWindow.length,
        greenCount: greenAudit.length,
        missingP0Count: items.filter((i) => i.risk === "P0" && i.missingDate).length,
        monthlyFixedCny: sum("monthlyCostCny"),
        monthlyFixedUsd: sum("monthlyCostUsd"),
        activeCreditCny: sum("creditAmountCny"),
        activeCreditUsd: sum("creditAmountUsd"),
        anomalyCount: anomalies.length,
        pendingConfirmCount: pendingConfirmItems.length,
        lowBalanceCount: items.filter((i) => i.lowBalance).length,
      },
    };
    this.listCache = { key: cacheKey, contentSignature: this.contentSignature, payload };
    return payload;
  }
  listTolerant(today = new Date()): RenewalLedgerTolerantResponse {
    const payload = this.list(today);
    return {
      items: payload.items,
      ...(payload.parseAnomalies?.length ? { anomalies: payload.parseAnomalies } : {}),
    };
  }
  getIgnoredGatewayAnchors(): Set<string> {
    const content = this.store.readOptional(docPath);
    if (content === null) return new Set();
    const ignored = parseIgnoredGatewayAnchors(parseRenewalTable(content, { tolerant: true }).after);
    return new Set([...ignored].map(normalizeRenewalGatewayAnchor).filter(anchor => anchor !== null));
  }
  clearIgnoredGatewayAnchors(anchors: Iterable<string>): RenewalsPayload {
    const toRemove = new Set([...anchors].map(normalizeRenewalGatewayAnchor));
    toRemove.delete(null);
    if (!toRemove.size) return this.list();
    const existing = this.store.readOptional(docPath);
    if (existing === null) return this.list();
    guard(existing);
    const current = parseIgnoredGatewayAnchors(parseRenewalTable(existing, { tolerant: true }).after);
    const shouldRemove = (anchor: string) => toRemove.has(normalizeRenewalGatewayAnchor(anchor));
    if (![...current].some(shouldRemove)) return this.list();
    return this.change("恢复已忽略网关对账锚点", (_rows, table) => {
      const ignored = parseIgnoredGatewayAnchors(table.after);
      table.after = upsertIgnoredGatewayAnchors(table.after, new Set([...ignored].filter(anchor => !shouldRemove(anchor))));
    });
  }
  private change(summary: string, edit: (rows: Row[], table: ReturnType<typeof parseRenewalTable>) => void, by = "user") {
    this.listCache = undefined;
    const previous = this.store.readOptional(docPath);
    const table =
      previous === null
        ? { before: ["# 续费与成本台账", ""], after: [""], newline: "\n", rows: [] }
        : parseRenewalTable(previous, { tolerant: true });
    if (
      "parseAnomalies" in table &&
      table.parseAnomalies.some((a) => a.reason === "未找到标准 9 列续费台账表头")
    ) {
      throw error(400, "未找到标准 9 列续费台账表头");
    }
    edit(table.rows, table);
    for (const row of table.rows) for (const key of columns) guard(row[key]);
    const content = serializeRenewalTable(table);
    guard(content);
    const change = this.store.applyBatchChanges(
      [
        {
          relPath: docPath,
          content,
          ...(previous !== null ? { expectedFileHash: hashContent(previous) } : {}),
        },
      ],
      { by, summary },
    );
    return { ...this.list(), ...(change.kbSync && { kbSync: change.kbSync }) };
  }
  syncBatch(
    creates: CreateRenewalRequest[],
    updates: { id: string; patch: UpdateRenewalRequest }[],
    summary = "回填证书与域名",
    opts?: { by?: string },
  ): RenewalsPayload {
    if (!creates.length && !updates.length) return this.list();
    return this.change(
      summary,
      (rows) => {
        const used = new Set(rows.map((r) => r.id));
        for (const { id, patch } of updates) {
          const row = rows.find((r) => r.id === id);
          if (!row) throw error(409, "续费条目已变更");
          const { id: _rowId, ...fields } = row;
          Object.assign(row, CreateRenewalRequest.parse({ ...fields, ...patch }));
        }
        for (const input of creates) {
          const row = CreateRenewalRequest.parse(input);
          rows.push({ ...row, id: assignId(row, used) });
        }
      },
      opts?.by ?? "automation",
    );
  }
  seed(seedFile?: string) {
    if (this.store.readOptional(docPath) !== null) return this.list();
    const configuredSeedFile =
      seedFile ??
      resolveUserEnvConfig(this.store.snapshotDataDir ?? defaultDataDir()).renewalSeedFile;
    if (configuredSeedFile && fs.existsSync(configuredSeedFile)) {
      const raw = fs.readFileSync(configuredSeedFile, "utf8");
      if (raw.includes("| 类别 |") || raw.includes("| 名称 |")) {
        const parsed = parseRenewalTable(raw, { tolerant: true });
        return this.change("生成续费预填台账", (rows) => {
          const used = new Set<string>();
          for (const row of parsed.rows) {
            rows.push({ ...row, id: assignId(row, used) });
          }
        });
      }
      const lines = raw
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith("#"));
      return this.change("生成续费预填台账", (rows) => {
        const used = new Set<string>();
        for (const line of lines) {
          const row = rowFrom(line.split(" | "));
          rows.push({ ...row, id: assignId(row, used) });
        }
      });
    }
    return this.change("生成续费预填台账", (rows) => {
      const used = new Set<string>();
      for (const line of seedRows) {
        const row = rowFrom(line.split(" | "));
        rows.push({ ...row, id: assignId(row, used) });
      }
    });
  }
  create(input: CreateRenewalRequest) {
    return this.change("新增续费条目", (rows) =>
      rows.push({ ...input, id: assignId(input, new Set(rows.map((r) => r.id))) }),
    );
  }
  private edit(id: string, summary: string, fn: (row: Row, rows: Row[], table: ReturnType<typeof parseRenewalTable>) => void) {
    return this.change(summary, (rows, table) => {
      const row = rows.find((r) => r.id === id);
      if (!row) throw error(404, "续费条目不存在");
      fn(row, rows, table);
    });
  }
  update(id: string, patch: UpdateRenewalRequest) {
    return this.edit(id, "编辑续费条目", (row) => Object.assign(row, patch));
  }
  delete(id: string) {
    return this.edit(id, "删除续费条目", (row, rows, table) => {
      rows.splice(rows.indexOf(row), 1);
      const anchors = getRenewalGatewayAnchors(row);
      if (anchors.length > 0) {
        const ignored = parseIgnoredGatewayAnchors(table.after);
        for (const anchor of anchors) ignored.add(anchor);
        table.after = upsertIgnoredGatewayAnchors(table.after, ignored);
      }
    });
  }
  renew(id: string, input: MarkRenewedRequest) {
    return this.edit(id, "登记已续费", (row) => {
      if (input.expectedDueDate !== undefined && input.expectedDueDate !== row.nextDueDate) throw error(409, "到期日已变更，请刷新台账");
      if (isStoppedRenewal(row) || row.method === "永久免费") {
        throw error(409, "条目已停订或永久免费，请先编辑续费方案");
      }
      const date = input.nextDueDate ?? computeNextDueDate(row.nextDueDate, row.cycle);
      if (!date) throw error(400, "无法推算此周期，请填写下次到期日");
      row.nextDueDate = date;
      if (input.notes !== undefined) row.notes = input.notes;
    });
  }
}
