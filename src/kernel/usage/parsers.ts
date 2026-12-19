import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { basename } from "node:path";
import type { UsageProviderKey } from "../../shared/protocol";
import type { Channels } from "./pricing";
import type { LedgerRow } from "./turnLedger";
import { project, type Metadata, type Selection } from "./projection";
import { readStepModels } from "./agyModel";

export type ScannedTranscriptProvider = "codex" | "agy" | "lenny" | "claude";

export interface UsageRecord extends Channels {
  provider: UsageProviderKey;
  model: string;
  sessionId: string;
  cwd: string;
  ts: number;
  reportedCostUsd: number;
  reportedTotalTokens?: number;
  coverage?: "complete" | "partial" | "missing";
  observed?: { total: boolean; input: boolean; output: boolean; read: boolean; write: boolean };
  key?: string;
  meterIdentity?: string;
  receiptIds?: string[];
  sessionLinked?: boolean;
  explicitFree?: boolean;
  projectId?: string;
  ledgerRow?: LedgerRow;
  scanProvider?: string;
  sessionKeys?: readonly string[];
  reconciliation?: LedgerRow["reconciliation"];
}
export interface Transcript {
  path: string;
  provider: UsageProviderKey;
  sessionId?: string;
  database?: string;
}
const select = (...keys: string[]): Selection => Object.fromEntries(keys.map((key) => [key, true]));
const counters = select(
  "input_tokens",
  "output_tokens",
  "cached_input_tokens",
  "cache_write_input_tokens",
  "reasoning_output_tokens",
  "total_tokens",
);
const piUsage = {
  ...select("input", "output", "reasoning", "cacheRead", "cacheWrite", "totalTokens"),
  cost: select("total"),
};
const claudeCounters = select(
  "input_tokens",
  "cache_read_input_tokens",
  "cache_creation_input_tokens",
  "output_tokens",
  "total_tokens",
);
const selections: Record<ScannedTranscriptProvider, Selection> = {
  claude: {
    ...select("type", "timestamp", "sessionId", "cwd", "requestId", "costUSD"),
    message: {
      ...select("model", "id"),
      usage: { ...claudeCounters, iterations: [{ ...claudeCounters, ...select("model", "type") }] },
    },
  },
  codex: {
    ...select("type", "timestamp"),
    payload: {
      ...select("type", "cwd", "id", "session_id", "model", "response_id", "forked_from_id"),
      source: { subagent: { thread_spawn: select("parent_thread_id") } },
      usage: counters,
      info: { last_token_usage: counters, total_token_usage: counters },
    },
  },
  lenny: {
    ...select("type", "id", "cwd", "timestamp", "model", "provider"),
    usage: piUsage,
    message: { ...select("role", "model", "responseModel", "provider"), usage: piUsage },
  },
  agy: select(
    "type",
    "status",
    "step_index",
    "created_at",
    "cwd",
    "model",
    "input_tokens",
    "cache_read_tokens",
    "output_tokens",
  ),
};
const obj = (v: Metadata[string]): Metadata =>
  typeof v === "object" && !Array.isArray(v) ? v : {};
const str = (v: Metadata[string]) => (typeof v === "string" ? v : "");
const integer = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) >= 0;
const count = (v: Metadata[string]) => (integer(v) ? v : 0);
const cost = (v: Metadata[string]) => (typeof v === "number" && v > 0 ? v : 0);
export const channels = [
  "uncachedInputTokens",
  "cachedInputTokens",
  "cacheCreationTokens",
  "outputTokens",
  "reasoningTokens",
] as const;
const parts = (
  input: number,
  read: number,
  write: number,
  output: number,
  reasoning = 0,
): Channels => ({
  uncachedInputTokens: input,
  cachedInputTokens: read,
  cacheCreationTokens: write,
  outputTokens: output,
  reasoningTokens: Math.min(reasoning, output),
});
export const tokens = (r: Channels & { reportedTotalTokens?: number }) =>
  r.reportedTotalTokens ?? (r.uncachedInputTokens + r.cachedInputTokens + r.cacheCreationTokens + r.outputTokens);
type Counters = Channels & Pick<UsageRecord, "coverage" | "observed" | "reportedTotalTokens">;

/** Native Claude and Pi input excludes cache, and reasoning is a subset of output.
 * Carry reported totals even when only some detail fields are present. */
function nativeParts(source: Metadata, pi = false): Counters {
  const input = pi ? source.input : source.input_tokens;
  const output = pi ? source.output : source.output_tokens;
  const read = pi ? source.cacheRead : source.cache_read_input_tokens;
  const write = pi ? source.cacheWrite : source.cache_creation_input_tokens;
  const total = pi ? source.totalTokens : source.total_tokens;
  const result: Counters = parts(count(input), count(read), count(write), count(output), count(source.reasoning));
  const complete = [input, output, read, write].every(integer);
  const reported = integer(total);
  const consistent = !reported || total === tokens(result);
  if (reported) result.reportedTotalTokens = total;
  result.observed = {
    total: reported || complete, input: integer(input), output: integer(output), read: integer(read), write: integer(write),
  };
  result.coverage = complete && consistent ? "complete" : Object.values(result.observed).some(Boolean) ? "partial" : "missing";
  return result;
}

function mergeNativeBreakdown(previous: UsageRecord, current: UsageRecord) {
  for (const k of channels) previous[k] = Math.max(previous[k], current[k]);
  previous.reportedCostUsd = Math.max(previous.reportedCostUsd, current.reportedCostUsd);
  const total = Math.max(previous.reportedTotalTokens ?? -1, current.reportedTotalTokens ?? -1);
  if (total >= 0) previous.reportedTotalTokens = total;
  if (!previous.observed || !current.observed) return;
  const observed = { ...previous.observed };
  for (const key of Object.keys(observed) as (keyof typeof observed)[]) observed[key] ||= current.observed[key];
  const complete = observed.input && observed.output && observed.read && observed.write;
  observed.total ||= complete;
  previous.observed = observed;
  const sum = previous.uncachedInputTokens + previous.cachedInputTokens + previous.cacheCreationTokens + previous.outputTokens;
  previous.coverage = complete && (total < 0 || total === sum) ? "complete" :
    Object.values(observed).some(Boolean) ? "partial" : "missing";
}

export function codexParts(raw: Metadata[string], cumulative = false) {
  const u = obj(raw);
  const {
    input_tokens: input,
    output_tokens: output,
    cached_input_tokens: read = 0,
    cache_write_input_tokens: write = 0,
    reasoning_output_tokens: reasoning = 0,
  } = u;
  if (
    !integer(input) ||
    !integer(output) ||
    !integer(read) ||
    !integer(write) ||
    !integer(reasoning) ||
    read + write > input ||
    reasoning > output ||
    (u.total_tokens !== undefined &&
      (!integer(u.total_tokens) ||
        (cumulative ? u.total_tokens < input + output : u.total_tokens !== input + output)))
  )
    return;
  return parts(input - read - write, read, write, output, reasoning);
}

export async function parseTranscriptWithStats(file: Transcript): Promise<{
  records: UsageRecord[];
  corruptLines: number;
}> {
  let sessionId = file.sessionId ?? basename(file.path, ".jsonl"),
    cwd = "",
    model = "";
  let sawMeta = false,
    ledger = false,
    signature = "",
    baselineAt = -Infinity;
  let baseline: Channels | undefined;
  let forkCopyAt: number | undefined;
  let sequenceStart = "";
  let pending: UsageRecord[] = [];
  const seenResponses = new Set<string>();
  const records: UsageRecord[] = [];
  let corruptLines = 0;
  let models: ReturnType<typeof readStepModels> | undefined;
  const selection = Object.hasOwn(selections, file.provider)
    ? selections[file.provider as ScannedTranscriptProvider]
    : undefined;
  if (!selection) return { records: [], corruptLines: 0 };
  const stream = createReadStream(file.path, { encoding: "utf8" });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      const r = project(line, selection);
      if (!r) {
        if (line.trim()) corruptLines++;
        continue;
      }
      const p = obj(r.payload),
        m = obj(r.message);
      const time = r.timestamp ?? r.created_at;
      const ts = typeof time === "number" ? time : Date.parse(str(time));
      let totals: Counters | undefined,
        key: string | undefined,
        reportedCostUsd = 0;
      let identifiedRequest = false;
      switch (file.provider) {
        case "claude": {
          if (r.type !== "assistant" || !m.usage || !str(m.model) || m.model === "<synthetic>")
            continue;
          const u = obj(m.usage);
          model = str(m.model);
          cwd = str(r.cwd);
          sessionId = str(r.sessionId) || basename(file.path, ".jsonl");
          if (str(m.id) || str(r.requestId)) key = JSON.stringify([str(m.id), str(r.requestId)]);
          totals = nativeParts(u);
          if (Number.isFinite(ts) && Array.isArray(u.iterations)) {
            for (const [i, advisor] of u.iterations.entries()) {
              if (
                advisor.type !== "advisor_message" ||
                !str(advisor.model) ||
                advisor.model === "<synthetic>"
              )
                continue;
              const usage = nativeParts(advisor);
              if (usage.coverage !== "missing")
                records.push({
                  ...usage,
                  provider: "claude",
                  model: str(advisor.model),
                  sessionId,
                  cwd,
                  ts,
                  reportedCostUsd: 0,
                  key: key && key + ":advisor:" + i,
                });
            }
          }
          reportedCostUsd = cost(r.costUSD);
          break;
        }
        case "codex": {
          if (r.type === "session_meta" && !sawMeta) {
            sessionId = str(p.id ?? p.session_id) || sessionId;
            cwd = str(p.cwd);
            sawMeta = true;
            const spawn = obj(obj(obj(p.source).subagent).thread_spawn);
            if (Number.isFinite(ts) && (str(p.forked_from_id) || str(spawn.parent_thread_id)))
              forkCopyAt = ts;
          }
          if (r.type === "turn_context") {
            model = str(p.model) || model;
            cwd = str(p.cwd) || cwd;
            ledger = false;
          }
          if (!model || !Number.isFinite(ts)) continue;
          if (p.type !== "token_count" && r.type !== "token_usage_record") continue;
          const copied = forkCopyAt !== undefined && ts - forkCopyAt < 1000;
          forkCopyAt = copied ? ts : undefined;
          if (r.type === "token_usage_record") {
            const responseId = str(p.response_id);
            const usage = obj(p.usage);
            totals = codexParts(usage);
            if (!totals && responseId && usage.total_tokens === 0 && Object.values(usage).every(value => value === 0)) {
              totals = { ...parts(0, 0, 0, 0), reportedTotalTokens: 0, coverage: "partial", observed: {
                total: true, input: integer(usage.input_tokens), output: integer(usage.output_tokens),
                read: integer(usage.cached_input_tokens), write: integer(usage.cache_write_input_tokens),
              } };
            }
            if (!totals || copied) continue;
            if (!responseId) {
              pending.push({
                ...totals,
                provider: "codex",
                sessionId,
                cwd,
                model,
                ts,
                reportedCostUsd: 0,
              });
              ledger = false;
              continue;
            }
            if (seenResponses.has(responseId)) continue;
            seenResponses.add(responseId);
            ledger = true;
            key = JSON.stringify([sessionId, responseId]);
            identifiedRequest = true;
            baseline ??= parts(0, 0, 0, 0);
            for (const request of pending) {
              records.push(request);
              for (const k of channels) baseline[k] += request[k];
            }
            pending = [];
            for (const k of channels) baseline[k] += totals[k];
            baselineAt = ts;
            break;
          }
          if (p.type !== "token_count") continue;
          const info = obj(p.info),
            cumulative = codexParts(info.total_token_usage, true),
            last = codexParts(info.last_token_usage);
          if (info.total_token_usage && !cumulative) continue;
          if (cumulative) {
            const previous = baseline;
            if (ts < baselineAt) continue;
            const history = pending;
            pending = [];
            const lowered = previous && channels.some((k) => cumulative[k] < previous[k]);
            if (lowered && ts === baselineAt && tokens(cumulative) > 0) continue;
            baseline = cumulative;
            baselineAt = ts;
            if (copied || ledger || !last || !tokens(last)) {
              signature = last && tokens(last) ? JSON.stringify(last) : "";
              if (!tokens(cumulative)) sequenceStart = "";
              continue;
            }
            if (previous && channels.every((k) => previous[k] === cumulative[k])) continue;
            const restart = channels.every((k) => last[k] === cumulative[k]);
            if (restart) {
              const start = JSON.stringify([ts, last]);
              if (sequenceStart === start) {
                baseline = previous;
                continue;
              }
              sequenceStart = start;
            }
            if (channels.some((k) => last[k] > cumulative[k])) continue;
            if (
              previous &&
              !restart &&
              !lowered &&
              channels.some((k) => cumulative[k] - previous[k] !== last[k])
            ) {
              const final = history.at(-1);
              if (
                !final ||
                channels.some(
                  (k) =>
                    history.reduce((sum, r) => sum + r[k], 0) !== cumulative[k] - previous[k] ||
                    final[k] < last[k],
                )
              )
                continue;
              for (const k of channels) final[k] -= last[k];
              records.push(...history.filter((r) => tokens(r) > 0));
            }
          } else {
            if (ledger || !last || JSON.stringify(last) === signature) continue;
            baseline ??= parts(0, 0, 0, 0);
            for (const k of channels) baseline[k] += last[k];
            baselineAt = ts;
            if (copied) {
              signature = JSON.stringify(last);
              continue;
            }
          }
          totals = last;
          signature = JSON.stringify(last);
          break;
        }
        case "lenny": {
          if (r.type === "session") {
            sessionId = str(r.id) || sessionId;
            cwd = str(r.cwd);
            continue;
          }
          if (
            !["message", "assistant", "usage", "compaction", "branch_summary"].includes(
              str(r.type),
            ) ||
            !str(r.id)
          )
            continue;
          const source = r.type === "message" ? m : r;
          if (r.type === "message" && !["assistant", "toolResult"].includes(str(m.role))) continue;
          const u = obj(source.usage),
            name = str(source.responseModel ?? source.model);
          model =
            name && str(source.provider) ? source.provider + "/" + name : name || "Tools/summaries";
          totals = nativeParts(u, true);
          reportedCostUsd = cost(obj(u.cost).total);
          key = JSON.stringify([r.id, ts, model]);
          break;
        }
        case "agy": {
          if (
            (r.type !== "PLANNER_RESPONSE" && r.type !== "CHECKPOINT") ||
            r.status !== "DONE" ||
            typeof r.created_at !== "string" ||
            !integer(r.step_index) ||
            !integer(r.input_tokens) ||
            !integer(r.cache_read_tokens) ||
            !integer(r.output_tokens)
          )
            continue;
          if (file.database) models ??= readStepModels(file.database);
          model = models?.get(r.step_index) || str(r.model) || "unknown-agy-model";
          cwd = str(r.cwd);
          totals = parts(r.input_tokens, r.cache_read_tokens, 0, r.output_tokens);
          key = JSON.stringify([sessionId, r.step_index]);
          identifiedRequest = r.type === "PLANNER_RESPONSE";
        }
      }
      if (totals && Number.isFinite(ts) && (identifiedRequest || tokens(totals) || reportedCostUsd || totals.observed?.total)) {
        records.push({
          ...totals,
          provider: file.provider,
          model,
          sessionId,
          cwd,
          ts,
          reportedCostUsd,
          key,
        });
      }
    }
  } finally {
    lines.close();
    stream.destroy();
  }
  return { records, corruptLines };
}
const corruptCountByRecords = new WeakMap<UsageRecord[], number>();
export function getParsedCorruptLines(records: UsageRecord[]): number {
  return corruptCountByRecords.get(records) ?? 0;
}
export async function parseTranscript(file: Transcript): Promise<UsageRecord[]> {
  const result = await parseTranscriptWithStats(file);
  corruptCountByRecords.set(result.records, result.corruptLines);
  return result.records;
}

export function mergeRecords(files: Iterable<UsageRecord[]>) {
  const records: UsageRecord[] = [],
    keyed = new Map<string, UsageRecord>(),
    conflicts = new Set<string>();
  for (const rows of files)
    for (const r of rows) {
      if (!r.key) {
        records.push(r);
        continue;
      }
      const id = JSON.stringify([r.provider, r.sessionId, r.key]),
        prev = keyed.get(id);
      if (!prev) {
        const copy = { ...r };
        keyed.set(id, copy);
        records.push(copy);
        continue;
      }
      if (r.provider === "claude") {
        mergeNativeBreakdown(prev, r);
      } else if (
        r.provider === "agy" &&
        (r.ts !== prev.ts || r.model !== prev.model || channels.some((k) => r[k] !== prev[k]))
      )
        conflicts.add(id);
    }
  return { records, agySkippedConflicts: conflicts.size };
}
