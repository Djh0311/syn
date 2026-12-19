import { createExactStreamSanitizer, createRedactLineState, redactLine, redactImageData, redactSecrets, redactValue } from "../shared/redaction";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createBlackboxLogger, pipeStreamToBlackbox } from "../shared/blackbox";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { atomic, read } from "../infra/gateway/storage";
import { createInterface } from "node:readline";
import { z } from "zod";
import type { AgentPlanEntry, PermissionMode } from "../shared/protocol";
import { SetClaudeModeRequest, type AcpModelDescriptor, type ClaudeStatus } from "../shared/protocol";
import { findExecutable, pathCandidates } from "./processHelpers";
import { ANTHROPIC_ADAPTIVE_EFFORTS } from "../shared/modelEfforts";
import { splitLegacyModelEffort, toBracketedEffortModelId } from "../shared/modelIdentity";
import { withBoundedFileLock } from "../infra/gateway/moduleStorage";
import { spawnDetachedProcess, captureTreeAsync, killProcessTree as terminateTree, watchProcessTree } from "./processTree";
import type { Entry } from "./acpEntries";
import type { RpcData } from "./acpRpc";
const masked = "[REDACTED]";
// Short settings like "1" and "on" are ordinary text, not safe substring matches.
const minMcpSecretLength = 8;
const NON_SECRET_MCP_ENV_KEYS = new Set([
  "SYN_V2_THREAD_ID",
  "SYN_V2_PROJECT_ID",
  "SYN_V2_DATA_DIR",
  "SYN_V2_URL",
  "ELECTRON_RUN_AS_NODE",
]);

/** Exact values from the connections actually injected into a session. */
export function managedMcpSecrets(servers: unknown[]) {
  const values = new Set<string>();
  for (const server of servers as RpcData[]) for (const key of ["env", "headers"]) {
    const fields = server?.[key];
    const pairs: [string | undefined, unknown][] = Array.isArray(fields)
      ? fields.map((field: RpcData) => [typeof field?.name === "string" ? field.name : undefined, field?.value])
      : Object.entries(fields ?? {});
    for (const [fieldName, value] of pairs) {
      if (key === "env" && fieldName && NON_SECRET_MCP_ENV_KEYS.has(fieldName)) continue;
      if (typeof value !== "string" || value.trim().length < minMcpSecretLength) continue;
      values.add(value);
      const auth = /^(?:Bearer|Basic)\s+(.+)$/i.exec(value);
      if (auth && auth[1].trim().length >= minMcpSecretLength) values.add(auth[1]);
    }
  }
  return [...values].sort((a, b) => b.length - a.length);
}

export class KnownMcpSecrets {
  private pattern?: RegExp;
  constructor(readonly values: string[]) {
    if (values.length) {
      const escape = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      this.pattern = new RegExp([...values, masked].sort((a,b) => b.length-a.length).map(escape).join("|"), "g");
    }
  }
  text(text: string) { return this.pattern ? text.replace(this.pattern, masked) : text; }
  value<T>(value: T): T {
    if (!this.pattern) return value;
    if (typeof value === "string") return this.text(value) as T;
    if (Array.isArray(value)) return value.map(v => this.value(v)) as T;
    if (value && typeof value === "object")
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [this.text(k), this.value(v)])) as T;
    return value;
  }
  stream() {
    let tail = "";
    return {
      push: (delta: string) => {
        const text = tail + delta;
        // Hold only a suffix that can still become a known value.
        let end = text.length;
        for (const value of this.values) {
          for (let n = Math.min(value.length - 1, text.length); n > text.length - end; n--) {
            if (text.endsWith(value.slice(0, n))) { end = text.length - n; break; }
          }
        }
        let offset = 0, output = "";
        for (const match of this.pattern ? text.matchAll(this.pattern) : []) {
          if (match.index >= end) break;
          output += text.slice(offset, match.index) + masked;
          offset = match.index + match[0].length;
        }
        tail = text.slice(Math.max(end, offset));
        return output + text.slice(offset, end);
      },
      flush: () => {
        const output = this.text(tail);
        tail = "";
        return output;
      },
    };
  }
}

const loginMessage = "Claude 官方 CLI 尚未登录，请在‘模型与用量 → 升级与工具连接’或对话栏点击‘官方终端登录’完成本人登录。";
const loginPattern = /not logged in|please run.*login/i;
export function normalizeModelId<T extends string | null | undefined>(value: T, options: Iterable<string>, _allowUnlisted = false): T | string {
  if (!value) return value;
  const ids = new Set(options);
  if (ids.has(value)) return value;
  const bracketed = toBracketedEffortModelId(value);
  return ids.has(bracketed) ? bracketed : value;
}
export function isCodexEntry(entry: Entry) {
  return entry.id === "codex" || /^codex-acp(?:\.exe)?$/i.test(path.basename(entry.command));
}
export function entryModelId<T extends string | null | undefined>(entry: Entry, requested: T, live?: Iterable<string>) {
  if (entry.id === "lenny" && typeof requested === "string" && live) {
    const ids = new Set(live);
    if (!ids.has(requested)) {
      const bare = requested.replace(/^lenny(?::model)?\//, "");
      const legacyExact = `lenny:model/${bare}`;
      if (ids.has(legacyExact)) return legacyExact;
      const legacyBase = `lenny:model/${bare.replace(/@\d+[km]$/i, "")}`;
      if (ids.has(legacyBase)) return legacyBase;
      const modernExact = `lenny/${bare}`;
      if (ids.has(modernExact)) return modernExact;
    }
  }
  if (!isCodexEntry(entry)) return requested;
  return normalizeModelId(requested, [...(live ?? []), ...entry.models.map(m => m.modelId)], live !== undefined);
}
export function splitModelEffort(value?: string | null): { model?: string; effort?: string } {
  if (!value) return {};
  const parsed = splitLegacyModelEffort(value);
  return {
    ...(parsed.modelId ? { model: parsed.modelId } : {}),
    ...(parsed.effort ? { effort: parsed.effort } : {}),
  };
}
const CLAUDE_ALIAS_LABELS: Record<string, string> = {
  fable: "Claude Fable",
  opus: "Claude Opus",
  sonnet: "Claude Sonnet",
  haiku: "Claude Haiku",
};
const VALID_CLAUDE_EFFORTS = /^[a-z][a-z0-9_-]{0,31}$/;
export function defaultClaudeModels(efforts: string[] = [...ANTHROPIC_ADAPTIVE_EFFORTS]): AcpModelDescriptor[] {
  return [
    { modelId: "opus", name: "Claude Opus", efforts, defaultEffort: efforts.includes("medium") ? "medium" : efforts[0] },
    { modelId: "sonnet", name: "Claude Sonnet", efforts, defaultEffort: efforts.includes("medium") ? "medium" : efforts[0] },
  ];
}
function formatClaudeModelName(value: string, resolvedModel?: string, displayName?: string, description?: string): string {
  const ctxSuffix = /\[1m\]/i.test(value) ? " (1M)" : "";
  // Prefer concrete version from description prefix ("Opus 5.5 · ...") or resolvedModel ("claude-opus-5-5").
  const descPrefix = description?.split("·")[0]?.trim();
  if (descPrefix && /\d/.test(descPrefix)) {
    const clean = /^claude\s/i.test(descPrefix) ? descPrefix : `Claude ${descPrefix}`;
    return clean.includes("1M") ? clean : clean + ctxSuffix;
  }
  const source = resolvedModel || value.replace(/\[1m\]$/i, "");
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d+))?/i.exec(source);
  if (m) {
    const family = m[1][0].toUpperCase() + m[1].slice(1).toLowerCase();
    const ver = m[3] ? `${m[2]}.${m[3]}` : m[2];
    return `Claude ${family} ${ver}${ctxSuffix}`;
  }
  if (displayName && !/^default\b/i.test(displayName)) {
    const clean = /^claude\s/i.test(displayName) ? displayName : `Claude ${displayName}`;
    return clean + ctxSuffix;
  }
  return CLAUDE_ALIAS_LABELS[value.toLowerCase()] ?? `Claude ${value}`;
}
export async function probeClaudeSdkModels(
  bin: string,
  dataDir?: string,
  spawnImpl: typeof spawn = spawn,
): Promise<{ models: AcpModelDescriptor[]; defaultModelId?: string } | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val: { models: AcpModelDescriptor[]; defaultModelId?: string } | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.kill(); } catch { /* ignore */ }
      resolve(val);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawnImpl(bin, ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"], {
        env: claudeEnvironment(),
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch {
      resolve(null);
      return;
    }
    if (child.stderr && dataDir) pipeStreamToBlackbox(child.stderr, createBlackboxLogger({ name: "kernel", dataDir }), "claude-probe/stderr");
    else child.stderr?.resume();
    const timer = setTimeout(() => finish(null), 6000);
    let buf = "";
    child.stdin?.once("error", () => finish(null));
    child.once("error", () => finish(null));
    child.once("exit", () => finish(null));
    child.stdout?.on("data", (chunk: Buffer | string) => {
      buf += chunk.toString();
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.type === "control_response") {
            const rawModels = msg.response?.response?.models;
            if (!Array.isArray(rawModels) || !rawModels.length) {
              finish(null);
              return;
            }
            type RawClaudeModel = {
              value?: string;
              resolvedModel?: string;
              displayName?: string;
              description?: string;
              supportsEffort?: boolean;
              supportedEffortLevels?: string[];
            };
            const list = rawModels as RawClaudeModel[];
            const defaultEntry = list.find((m) => m.value === "default");
            const nonDefault = list.filter((m) => m.value && m.value !== "default");
            const sourceList = nonDefault.length ? nonDefault : list.filter((m) => m.value);
            const models: AcpModelDescriptor[] = [];
            const seen = new Set<string>();
            for (const m of sourceList) {
              const modelId = m.value!;
              if (seen.has(modelId)) continue;
              seen.add(modelId);
              const efforts = Array.isArray(m.supportedEffortLevels)
                ? [...new Set(m.supportedEffortLevels.map((s) => String(s).toLowerCase()).filter((s) => VALID_CLAUDE_EFFORTS.test(s)))]
                : [];
              const defaultEffort = efforts.includes("medium") ? "medium" : efforts[0];
              models.push({
                modelId,
                name: formatClaudeModelName(modelId, m.resolvedModel, m.displayName, m.description),
                group: "Anthropic",
                ...(m.description ? { description: m.description } : {}),
                ...(efforts.length ? { efforts, ...(defaultEffort ? { defaultEffort } : {}) } : {}),
              });
            }
            const defaultMatched = defaultEntry?.resolvedModel
              ? sourceList.find((m) => m.resolvedModel === defaultEntry.resolvedModel)?.value
              : models[0]?.modelId;
            finish(models.length ? { models, defaultModelId: defaultMatched } : null);
            return;
          }
        } catch { /* wait for full JSON line */ }
      }
    });
    try {
      child.stdin?.write(JSON.stringify({ type: "control_request", request_id: "syn-probe-1", request: { subtype: "initialize" } }) + "\n");
      child.stdin?.end();
    } catch {
      finish(null);
    }
  });
}
export async function probeClaudeCapabilities(
  bin: string,
  execImpl = execFile,
  dataDir?: string,
  spawnImpl: typeof spawn = spawn,
): Promise<{ models: AcpModelDescriptor[]; defaultModelId?: string; probeSucceeded?: boolean; probeError?: string }> {
  // When using the real execFile (production), query official Claude CLI SDK initialize handshake first
  // so concrete versioned names (e.g. Claude Opus 5.5, Claude Fable 5.2 (1M)) and exact per-model efforts are returned.
  if (execImpl === execFile) {
    const sdk = await probeClaudeSdkModels(bin, dataDir, spawnImpl);
    if (sdk?.models.length) return { ...sdk, probeSucceeded: true };
  }
  const exec = promisify(execImpl);
  try {
    const { stdout } = await exec(bin, ["--help"], { timeout: 6000, env: claudeEnvironment() });
    const help = String(stdout);
    const effortMatch = /--effort\s+<[^>]+>[\s\S]{0,200}?\(([^)]+)\)/i.exec(help);
    const parsedEfforts = (effortMatch?.[1] ?? "")
      .split(/[,|/\s]+/)
      .map(s => s.trim().toLowerCase())
      .filter(s => VALID_CLAUDE_EFFORTS.test(s));
    const efforts = parsedEfforts.length ? [...new Set(parsedEfforts)] : [...ANTHROPIC_ADAPTIVE_EFFORTS];
    const modelSection = /--model\s+<[^>]+>[\s\S]{0,260}/i.exec(help)?.[0] ?? "";
    const aliases: string[] = [];
    for (const alias of ["fable", "opus", "sonnet", "haiku"]) {
      if (alias === "opus" || alias === "sonnet" || new RegExp(`['"\`\\b]${alias}['"\`\\b]`, "i").test(modelSection)) {
        aliases.push(alias);
      }
    }
    const defaultEffort = efforts.includes("medium") ? "medium" : efforts[0];
    return {
      models: aliases.map(alias => ({
        modelId: alias,
        name: CLAUDE_ALIAS_LABELS[alias] ?? `Claude ${alias}`,
        group: "Anthropic",
        efforts,
        defaultEffort,
      })),
      probeSucceeded: false,
      probeError: "CLI 帮助文本不是模型能力枚举证据",
    };
  } catch {
    return {
      models: defaultClaudeModels(),
      probeSucceeded: false,
      probeError: "无法读取 Claude 官方 CLI 模型清单",
    };
  }
}
export function claudeEnvironment(extra: NodeJS.ProcessEnv = {}) {
  const env = { ...process.env, ...extra };
  delete env.ANTHROPIC_BASE_URL;
  delete env.ANTHROPIC_AUTH_TOKEN;
  delete env.ANTHROPIC_API_KEY;
  return env;
}
export function detectClaudeBinary() {
  return findExecutable([process.env.SYN_V2_CLAUDE_BIN, path.join(os.homedir(), ".local/bin/claude"), "/opt/homebrew/bin/claude", ...pathCandidates("claude")].filter((p): p is string => !!p));
}
const claudeAuthOutput = z.object({
  loggedIn: z.boolean(), authMethod: z.string().nullish(), subscriptionType: z.string().nullish(),
  email: z.string().nullish(), orgName: z.string().nullish(),
});
export async function probeClaudeAuth(bin: string, execImpl = execFile): Promise<ClaudeStatus> {
  const exec = promisify(execImpl);
  const status: ClaudeStatus = { installed: true, binaryPath: bin, loggedIn: false, mode: "structured" };
  try {
    const { stdout } = await exec(bin, ["auth", "status"], { timeout: 8000, env: claudeEnvironment() });
    Object.assign(status, redactValue(claudeAuthOutput.parse(JSON.parse(String(stdout)))));
  } catch (error) {
    // Some official CLI versions exit nonzero for a logged-out account.
    try { Object.assign(status, redactValue(claudeAuthOutput.parse(JSON.parse(String((error as { stdout?: string }).stdout))))); }
    catch { status.error = "无法确认 Claude 官方 CLI 登录状态"; }
  }
  try { status.version = String((await exec(bin, ["--version"], { timeout: 8000, env: claudeEnvironment() })).stdout).trim(); } catch { /* auth still useful */ }
  return status;
}
const resetTime = z.union([z.number(), z.string()]).nullish();
const legacyRateLimits = z.object({
  status: z.string().optional(), rateLimitType: z.string().optional(),
  utilization: z.number().optional(), resetsAt: resetTime,
  unifiedWindows: z.record(z.string(), z.object({ utilization: z.number().nullish(), resetsAt: resetTime })).optional(),
});
const usageRateLimits = z.object({
  limits: z.array(z.object({
    kind: z.string(), percent: z.number().nullish(), resets_at: resetTime,
    scope: z.object({ model: z.object({ display_name: z.string().nullish() }).nullish() }).nullish(),
  })),
});
function rateLimitSnapshot(m: RpcData) {
  const usage = usageRateLimits.safeParse(m?.usage_report?.rate_limits);
  const legacy = legacyRateLimits.safeParse(m?.rate_limit_info);
  if (!legacy.success && !usage.success) return;
  return { ...legacy.data, ...(usage.success && { rate_limits: usage.data }) };
}
type RateLimitSnapshot = NonNullable<ReturnType<typeof rateLimitSnapshot>>;
function publicClaudeToolResultContent(content: unknown): unknown {
  const textBlock = (text: string) => ({ type: "content", content: { type: "text", text } });
  if (typeof content === "string") return content ? [textBlock(content)] : [];
  if (!Array.isArray(content)) return content;
  const out: unknown[] = [];
  for (const block of content) {
    if (typeof block === "string") {
      if (block) out.push(textBlock(block));
      continue;
    }
    if (block && typeof block === "object" && !Array.isArray(block)) {
      const row = block as Record<string, unknown>;
      if (row.type === "text" && typeof row.text === "string") {
        if (row.text) out.push(textBlock(row.text));
        continue;
      }
      if (["image", "audio", "resource", "resource_link"].includes(String(row.type))) {
        out.push({ type: "content", content: block });
        continue;
      }
      if (row.type === "content") {
        out.push(block);
        continue;
      }
    }
    out.push(block);
  }
  return out;
}

function snapshotRank(record: RateLimitSnapshot) {
  if (record.rate_limits?.limits.length) return 2;
  return Object.keys(record.unifiedWindows ?? {}).length ? 1 : 0;
}
function saveClaudeRateLimits(dir: string, snapshot: RateLimitSnapshot, sanitize: (value: unknown) => unknown = value => value) {
  const file = path.join(dir, "gateway/claude-rate-limit.json");
  return withBoundedFileLock(file + ".lock", () => {
    const hasWindows = snapshotRank(snapshot) > 0;
    // readAt dates measured quota, not a status-only notification.
    let record = { ...snapshot, readAt: hasWindows ? new Date().toISOString() : undefined };
    if (!hasWindows) {
      const cached = read<RpcData>(file, {});
      const previous = rateLimitSnapshot({
        rate_limit_info: cached?.rate_limit_info ?? cached,
        usage_report: { rate_limits: cached?.rate_limits ?? cached?.usage_report?.rate_limits },
      });
      // A status-only event must not discard prior windows or make them look newer.
      if (previous && snapshotRank(previous) > 0) record = {
        ...previous,
        ...(snapshot.status !== undefined && { status: snapshot.status }),
        readAt: typeof cached.readAt === "string" ? cached.readAt : undefined,
      };
    }
    atomic(file, JSON.stringify(redactValue(sanitize(record))));
    return hasWindows;
  });
}
const usageProbes = new Map<string, { until: number; pending?: Promise<boolean> }>();
export async function probeClaudeUsageQuota(bin: string, dataDir: string, execImpl = execFile): Promise<boolean> {
  if (execImpl !== execFile) return false;
  const key = path.resolve(dataDir);
  const now = Date.now();
  const previous = usageProbes.get(key);
  if (previous?.pending) return previous.pending;
  if (previous && previous.until > now) return false;
  for (const [dir, probe] of usageProbes) if (!probe.pending && probe.until <= now) usageProbes.delete(dir);
  const attempt = { until: now + 60_000, pending: undefined as Promise<boolean> | undefined };
  usageProbes.set(key, attempt);
  attempt.pending = (async () => {
    try {
      const exec = promisify(execImpl);
      const { stdout } = await exec(bin, ["-p", "/usage", "--output-format", "stream-json", "--verbose", "--strict-mcp-config"], {
        env: claudeEnvironment(), timeout: 10_000, killSignal: "SIGKILL",
      });
      let best: RateLimitSnapshot | undefined;
      for (const line of String(stdout).split("\n")) {
        try {
          const snapshot = rateLimitSnapshot(JSON.parse(line));
          if (snapshot && (!best || snapshotRank(snapshot) >= snapshotRank(best))) best = snapshot;
        } catch { /* Ignore non-JSON diagnostics without logging them. */ }
      }
      return best ? saveClaudeRateLimits(dataDir, best) : false;
    } catch { return false; }
  })();
  try { return await attempt.pending; }
  finally { attempt.pending = undefined; }
}
export function getClaudeMode(dir: string): SetClaudeModeRequest {
  try { return SetClaudeModeRequest.parse(JSON.parse(fs.readFileSync(path.join(dir, "gateway/claude-mode.json"), "utf8"))); }
  catch { return { mode: "structured" }; }
}
export function setClaudeMode(dir: string, request: SetClaudeModeRequest) {
  const value = SetClaudeModeRequest.parse(request);
  fs.mkdirSync(path.join(dir, "gateway"), { recursive: true, mode: 0o700 });
  const file = path.join(dir, "gateway/claude-mode.json");
  return withBoundedFileLock(file + ".lock", () => {
    const tmp = file + "." + randomUUID();
    fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, file);
    return value;
  });
}
/** Presents the existing engine's session/update interface over the official CLI. */
export class ClaudeCliRunner {
  child!: ReturnType<typeof spawnDetachedProcess>;
  private sid = randomUUID() as string;
  private resume = false;
  private model?: string;
  private effort?: string;
  private servers: unknown[] = [];
  permissionMode:PermissionMode="ask";
  restrictedWriteScope?: "harness_docs_only";
  private permissionInputs=new Map<string,unknown>();
  private contextWindows=new Map<string,number>();
  private plan=new Map<string,AgentPlanEntry>();
  private stopped = false;
  private cleanup?: Promise<void>;
  private mcpFile?: string;
  private task?: Promise<RpcData>;
  constructor(private entry: Entry, private cwd: string, private dir: string,
    private receive: (message: RpcData) => void, private onExit: () => void,
    private extraEnv?: NodeJS.ProcessEnv, private threadId = randomUUID() as string,
    private onSession?: (sid: string, model?: string) => void) { this.entry = { ...entry }; this.receive = message => receive(this.safeMessage(message)); }
  async init(): Promise<RpcData> { return { agentCapabilities: { loadSession: true, promptCapabilities:{image:!!this.onSession}, mcpCapabilities:{http:true,sse:true} } }; }
  send(message: RpcData) {
    if (message.method === "session/cancel") {
      void this.close().catch(() => {});
      return;
    }
    if (!this.permissionInputs.has(message.id)) return;
    const input = this.permissionInputs.get(message.id);
    this.permissionInputs.delete(message.id);
    const response =
      message.result?.outcome?.optionId === "allow_once"
        ? { behavior: "allow", updatedInput: input }
        : { behavior: "deny", message: "用户未授权", ...(message.result?.outcome?.outcome==="cancelled" ? {interrupt:true} : {}) };
    this.child.stdin.write(
      JSON.stringify({
        type: "control_response",
        response: { subtype: "success", request_id: message.id, response },
      }) + "\n",
    );
  }
  initializePlan(entries:AgentPlanEntry[]) {
    this.plan.clear();
    for(const [index,entry] of entries.entries()) this.plan.set(entry.id ?? String(index),entry);
  }
  private updatePlan(block: RpcData) {
    const input = block.input;
    if (block.type !== "tool_result" && (!input || typeof input !== "object")) return;
    if (block.type === "tool_result") {
      const pending = this.plan.get(block.tool_use_id);
      if (!pending) return;
      const text = typeof block.content === "string" ? block.content : JSON.stringify(block.content);
      const taskId = block.task?.id ?? /Task #(\d+) created/i.exec(text ?? "")?.[1];
      if (!taskId) return;
      this.plan.delete(block.tool_use_id);
      this.plan.set(String(taskId), { ...pending, id: String(taskId) });
    } else if (block.name === "TodoWrite" && Array.isArray(input.todos)) {
      this.plan.clear();
      for (const [i, t] of input.todos.entries())
        this.plan.set(String(i), { content: t.content, status: t.status });
    } else if (block.name === "TaskCreate" && input.subject) {
      this.plan.set(block.id, { id: block.id, content: input.subject, status: "pending" });
    } else if (block.name === "TaskUpdate" && input.taskId) {
      const key = String(input.taskId),
        old = this.plan.get(key);
      if (input.status === "deleted") this.plan.delete(key);
      else
        this.plan.set(key, {
          id: key,
          content: input.subject ?? old?.content ?? key,
          status: input.status ?? old?.status ?? "pending",
        });
    } else return;
    this.update({ sessionUpdate: "plan", entries: [...this.plan.values()] });
  }
  async call(method: string, params: RpcData, timeout = 0): Promise<RpcData> {
    if (method === "session/new" || method === "session/load" || method === "session/resume") {
      this.resume = method !== "session/new"; this.sid = params.sessionId ?? this.sid; this.servers = params.mcpServers ?? [];
      return { sessionId: this.sid };
    }
    if (method === "session/set_model" || method === "session/set_config_option") {
      if (params.configId === "reasoning_effort" || params.configId === "thought_level") {
        if (params.value === null || params.value === "") {
          this.effort = undefined;
          return {};
        }
        if (typeof params.value === "string" && !VALID_CLAUDE_EFFORTS.test(params.value)) throw Error("智能体拒绝思考档位");
        this.effort = typeof params.value === "string" ? params.value : undefined;
      } else {
        const parsed = splitModelEffort(params.modelId ?? params.value);
        this.model = parsed.model;
        const explicitEffort = "effort" in params ? params.effort : parsed.effort;
        if (explicitEffort === null || explicitEffort === "") {
          this.effort = undefined;
        } else if (typeof explicitEffort === "string") {
          if (!VALID_CLAUDE_EFFORTS.test(explicitEffort)) throw Error("智能体拒绝思考档位");
          this.effort = explicitEffort;
        }
      }
      return {};
    }
    if (method === "session/cancel") { await this.close(); return {}; }
    if (method !== "session/prompt") throw new Error("Unsupported Claude operation");
    this.task = this.run(params.prompt.filter((p:RpcData) => p.type === "text" || typeof p.text === "string").map((p:RpcData) => p.text).join("\n"), timeout, params.prompt.filter((p:RpcData) => p.type === "image"));
    return this.task;
  }
  setManagedMcpServers(_servers: unknown[]) {}
  private safeText(text: string) { return redactImageData(text); }
  private safeValue(value: unknown): unknown {
    if (typeof value === "string") return redactImageData(value);
    if (Array.isArray(value)) return value.map(v => this.safeValue(v));
    if (value && typeof value === "object")
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [redactImageData(k), this.safeValue(v)]));
    return value;
  }
  private safeMessage(message: RpcData) {
    // Only payload fields are text. Protocol discriminators and correlation IDs are opaque.
    const result = {...message};
    if (message.params) {
      const params = result.params = {...message.params};
      const payload = (value: RpcData) => {
        const copy = {...value};
        for (const key of ["rawInput","rawOutput","title","error","message"]) {
          if (key in copy) copy[key] = this.safeValue(copy[key]);
        }
        return copy;
      };
      if (params.update) {
        const update = params.update = payload(params.update);
        if (update.sessionUpdate === "plan" && Array.isArray(update.entries))
          update.entries = update.entries.map((e:RpcData)=>({...e,content:this.safeText(e.content)}));
      }
      if (params.toolCall) params.toolCall = payload(params.toolCall);
    }
    if (message.error) result.error = {...message.error,message:this.safeText(String(message.error.message ?? ""))};
    return result;
  }
  private update(update: RpcData) { this.receive({ method: "session/update", params: { sessionId: this.sid, update } }); }
  private async run(prompt: string, timeout: number, images:RpcData[]): Promise<RpcData> {
    if (this.stopped) return { stopReason: "cancelled" };
    const args = ["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages"];
    const interactive = !!this.onSession;
    const restricted = this.restrictedWriteScope === "harness_docs_only";
    const useStreamStdin = interactive || restricted;
    args.push(
      "--permission-mode",
      restricted
        ? "manual"
        : { ask: "manual", auto: "acceptEdits", bypass: "bypassPermissions" }[this.permissionMode],
    );
    if (!restricted && this.permissionMode === "bypass") args.push("--allow-dangerously-skip-permissions");
    if (useStreamStdin) args.push("--input-format", "stream-json", "--permission-prompts", "host", "--permission-prompt-tool", "stdio");
    if (this.resume) args.push("--resume", this.sid);
    if (this.model) args.push("--model", this.model);
    if (this.effort) args.push("--effort", this.effort);
    try {
    if (this.servers.length) {
      this.mcpFile = path.join(this.dir, `claude-mcp-${this.threadId}-${randomUUID()}.json`);
      const mcpServers = Object.fromEntries(this.servers.map((server) => {
        const { name, ...config } = server as RpcData;
        if (Array.isArray(config.headers)) config.headers = Object.fromEntries(config.headers.map((e: RpcData) => [e.name, e.value]));
        if (Array.isArray(config.env)) config.env = Object.fromEntries(config.env.map((e: RpcData) => [e.name, e.value]));
        return [name, config];
      }));
      fs.writeFileSync(this.mcpFile, JSON.stringify({ mcpServers }), { mode: 0o600, flag: "wx" });
      args.push("--mcp-config", this.mcpFile);
    }
    if(!useStreamStdin)args.push("--", prompt);
      const child = this.child = spawnDetachedProcess(this.entry.command, args, this.cwd, claudeEnvironment({ ...this.entry.env, ...this.extraEnv }), true);
      this.cleanup = undefined;
      watchProcessTree(child);
      this.permissionInputs.clear();
      child.stdin.on("error", () => {
        /* child exit reports the turn failure */
      });
      if (useStreamStdin)
        child.stdin.write(
          JSON.stringify({
            type: "user",
            session_id: this.resume ? this.sid : "",
            parent_tool_use_id: null,
            message: { role: "user", content: images.length ? [{type:"text",text:prompt}, ...images.map(i => ({type:"image",source:{type:"base64",media_type:i.mimeType,data:i.data}}))] : prompt },
          }) + "\n",
        );
      else child.stdin.end();
      let used: number | undefined, modelName: string | undefined;
      let turnUsage:RpcData|undefined;
      let counts: RpcData = {};
      const usage = (u: RpcData | undefined, reset: boolean) => {
        if (!u) return;
        if (reset) counts = {};
        const fields = ["input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"];
        if (!fields.some((k) => typeof u[k] === "number")) return;
        Object.assign(counts, u);
        used = fields.reduce((sum, k) => sum + (counts[k] ?? 0), 0);
        this.update({
          sessionUpdate: "usage_update",
          used,
          size: modelName ? (this.contextWindows.get(modelName) ?? null) : null,
        });
      };
      let stderr = "", failed = false, resultSeen = false, failure = "Claude CLI 执行失败", textSeen = false;
      type TextType = "text" | "thinking";
      type Ledger = {
        byIndex: Map<number, { type: TextType | "tool_use"; acc: string }>;
        cursor: number;
        tools: Set<string>;
        inputSent: Set<string>;
      };
      const messages = new Map<string, Ledger>();
      let anonSeq = 0, currentMessageId: string | undefined;
      const anonymousKey = () => "anon:" + (++anonSeq);
      function ledger(key = currentMessageId ??= anonymousKey()): Ledger {
        let record = messages.get(key);
        if (!record) {
          record = { byIndex: new Map(), cursor: 0, tools: new Set(), inputSent: new Set() };
          messages.set(key, record);
        }
        return record;
      }
      const streamText = (index: number, type: TextType, value: string) => {
        const entries = ledger().byIndex;
        const acc = entries.get(index)?.acc ?? "";
        entries.set(index, { type, acc: acc + value });
        emitBlock({ type, [type]: value });
      };
      const tools = new Map<number, { id: string; json: string }>();
      const exactStream = () => createExactStreamSanitizer();
      const streams = { text: exactStream(), thinking: exactStream() };
      const emitText = (type: TextType, text: string) => {
        if (text) this.update({ sessionUpdate: type === "text" ? "agent_message_chunk" : "agent_thought_chunk",
          content: { type: "text", text } });
      };
      const flushText = (_atControl = false) => {
        for (const type of ["thinking", "text"] as const) {
          emitText(type, streams[type].flush());
        }
      };
      const CLAUDE_PATH_KEYS = [
        "path", "file_path", "filePath", "filepath", "oldPath", "newPath", "old_path", "new_path",
        "target", "target_path", "targetPath", "destination", "dest_path", "notebook_path",
      ] as const;
      const extractClaudeLocations = (input: unknown): Array<{ path: string }> | undefined => {
        if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
        const obj = input as Record<string, unknown>;
        const seen = new Set<string>();
        const push = (v: unknown) => { if (typeof v === "string" && v.trim()) seen.add(v.trim()); };
        for (const k of CLAUDE_PATH_KEYS) push(obj[k]);
        for (const lk of ["files", "paths", "edits", "targets"] as const) {
          const list = obj[lk];
          if (!Array.isArray(list)) continue;
          for (const item of list) {
            if (typeof item === "string") push(item);
            else if (item && typeof item === "object") {
              for (const k of CLAUDE_PATH_KEYS) push((item as Record<string, unknown>)[k]);
            }
          }
        }
        return seen.size ? [...seen].map((p) => ({ path: p })) : undefined;
      };
      const emitBlock = (block: RpcData) => {
        if (block.type === "text" || block.type === "thinking") {
          const text = block.text ?? block.thinking;
          if (typeof text === "string" && text) {
            textSeen ||= block.type === "text";
            const type: keyof typeof streams = block.type;
            emitText(type, streams[type].push(text));
          }
        } else if (block.type === "tool_use") {
          flushText(true);
          const locations = extractClaudeLocations(block.input);
          this.update({
            sessionUpdate: "tool_call",
            toolCallId: block.id,
            title: block.name,
            rawInput: block.input,
            ...(locations ? { locations } : {}),
            status: "in_progress",
          });
        } else if (block.type === "tool_result") {
          flushText(true);
          this.update({
            sessionUpdate: "tool_call_update",
            toolCallId: block.tool_use_id,
            content: publicClaudeToolResultContent(block.content),
            rawOutput: block.content,
            status: block.is_error ? "failed" : "completed",
          });
        }
      };
      const logger = createBlackboxLogger({name:"kernel",dataDir:this.dir});
      const stderrLineState = createRedactLineState();
      const errorLines = createInterface({input:child.stderr});
      errorLines.on("line", line => logger.write("claude/stderr", redactImageData(redactLine(line, stderrLineState))));
      child.stderr.setEncoding("utf8").on("data", (data: string) => { stderr = (stderr + data).slice(-8192); });
      const lines = createInterface({ input: child.stdout });
      lines.on("line", line => {
        try {
          let m;
          try { m = JSON.parse(line); } catch (e) {
            if (!(e instanceof SyntaxError)) throw e;
            logger.write("claude/stdout", "Skipped non-JSON line");
            return;
          }
          try {
            const snapshot = rateLimitSnapshot(m);
            if (snapshot) saveClaudeRateLimits(this.dir, snapshot, value => this.safeValue(value));
          } catch { /* An optional quota snapshot must not fail the turn. */ }
          if(m.type==="control_cancel_request"){
            if(this.permissionInputs.delete(m.request_id))
              this.receive({method:"session/cancel_permission",params:{sessionId:this.sid,requestId:m.request_id}});
            return;
          }
          if(m.parent_tool_use_id && m.type!=="control_request")return;
          if (m.type === "system" && m.subtype === "init") {
            if (typeof m.session_id === "string") { this.sid = m.session_id; this.resume = true; this.onSession?.(this.sid, m.model); }
            if(Array.isArray(m.slash_commands))this.update({sessionUpdate:"available_commands_update",availableCommands:m.slash_commands.map((name:string)=>({name}))});
            if(m.permissionMode)this.update({sessionUpdate:"current_mode_update",currentModeId:m.permissionMode});
            if(m.model)this.update({sessionUpdate:"model_update",model:modelName=m.model});
          } else if(m.type==="control_request" && m.request?.subtype==="can_use_tool"){
            flushText(true);
            const r=m.request;
            const locations = extractClaudeLocations(r.input);
            this.permissionInputs.set(m.request_id,r.input);
            this.receive({id:m.request_id,method:"session/request_permission",params:{sessionId:this.sid,toolCall:{toolCallId:r.tool_use_id ?? m.request_id,title:r.tool_name,kind:"other",rawInput:r.input,...(locations ? { locations } : {})},
              options:["allow_once","reject_once"].map(kind=>({kind,optionId:kind,name:kind==="allow_once"?"允许一次":"拒绝"}))}});
          } else if(m.type==="control_request"){
            child.stdin.write(JSON.stringify({type:"control_response",response:{subtype:"error",request_id:m.request_id,error:"Unsupported control request"}})+"\n");
          } else if(m.type==="system" && m.subtype==="compact_boundary"){
            used = undefined;
            counts = {};
            this.update({sessionUpdate:"compact_boundary"});
          } else if (m.type === "stream_event") {
            const e = m.event;
            if (!m.parent_tool_use_id && e.type === "message_start") {
              modelName = e.message?.model ?? modelName;
              usage(e.message?.usage, true);
            }
            if (!m.parent_tool_use_id && e.type === "message_delta") usage(e.usage, false);
            if (e.type === "message_start") {
              const key = e.message?.id ?? anonymousKey();
              if (key !== currentMessageId) { currentMessageId = key; tools.clear(); }
            }
            if (e.type === "content_block_start") {
              const b = e.content_block;
              if (b.type === "tool_use") {
                tools.set(e.index, { id: b.id, json: "" });
                const rec = ledger();
                rec.byIndex.set(e.index, { type: "tool_use", acc: b.id });
                const ids = rec.tools;
                if (!ids.has(b.id)) emitBlock(b);
                ids.add(b.id);
              } else if (b.type === "text" || b.type === "thinking") {
                streamText(e.index, b.type, b[b.type] ?? "");
              }
            } else if (e.type === "content_block_delta") {
              const d = e.delta;
              if (d.type === "text_delta") streamText(e.index, "text", d.text);
              if (d.type === "thinking_delta") streamText(e.index, "thinking", d.thinking);
              if (d.type === "input_json_delta" && tools.has(e.index)) tools.get(e.index)!.json += d.partial_json;
            } else if (e.type === "content_block_stop") {
              const t = tools.get(e.index);
              tools.delete(e.index);
              const rec = ledger();
              if (t?.json && !rec.inputSent.has(t.id)) {
                let input;
                try { input = JSON.parse(t.json); } catch { return; } // A snapshot can supply truncated input.
                const locations = extractClaudeLocations(input);
                this.update({ sessionUpdate: "tool_call_update", toolCallId: t.id, rawInput: input, ...(locations ? { locations } : {}) });
                rec.inputSent.add(t.id);
              }
            }
          } else if (m.type === "user") {
            for (const block of m.message?.content ?? []) if (block.type === "tool_result") {
              this.updatePlan(block);
              emitBlock(block);
            }
          } else if (m.type === "assistant") {
            modelName = m.message?.model ?? modelName;
            usage(m.message?.usage, true);
            const rec = ledger(m.message?.id ?? currentMessageId ?? anonymousKey());
            const blocks: RpcData[] = m.message?.content ?? [];
            for (const [i, block] of blocks.entries()) {
              if (block.type === "tool_use") this.updatePlan(block);
              if (blocks.length > 1 && i < rec.cursor) continue;
              let pos = i;
              const type = block.type;
              const value = type === "tool_use" ? block.id : block[type];
              if (blocks.length === 1) {
                // A singleton describes the next block, even if its text equals a previous block.
                pos = rec.cursor;
                let first = Infinity;
                for (const [index, entry] of rec.byIndex) {
                  if (index < rec.cursor || index >= first || entry.type !== type) continue;
                  if (type === "tool_use" ? entry.acc === value : typeof value === "string" && value.startsWith(entry.acc))
                    first = index;
                }
                if (first !== Infinity) pos = first;
              }
              if (type === "tool_use") {
                const hasInput = block.input && typeof block.input === "object" &&
                  !Array.isArray(block.input) && Object.keys(block.input).length > 0;
                if (!rec.tools.has(block.id)) emitBlock(block);
                else if (hasInput && !rec.inputSent.has(block.id)) {
                  const locations = extractClaudeLocations(block.input);
                  this.update({ sessionUpdate: "tool_call_update", toolCallId: block.id, rawInput: block.input, ...(locations ? { locations } : {}) });
                }
                if (hasInput) rec.inputSent.add(block.id);
                rec.tools.add(block.id);
              } else if ((type === "text" || type === "thinking") && typeof value === "string") {
                const entry = rec.byIndex.get(pos);
                const length = entry && entry.type === type && value.startsWith(entry.acc) ? entry.acc.length : 0;
                // A-05: 只有累积快照中流被截断且后一块已发出时，迟到的补尾才会追加在末尾。
                // 实际 CLI 2.1.326+ 使用逐块快照，不会触发。
                emitBlock({ type, [type]: value.slice(length) });
                rec.byIndex.set(pos, { type, acc: value });
              }
              rec.cursor = pos + 1;
            }
          } else if (m.type === "result") {
            resultSeen = true; failed ||= m.is_error === true;
            if (m.is_error === true) failure = loginPattern.test(String(m.result ?? "")) ? loginMessage : String(m.result ?? failure);
            if (!textSeen && typeof m.result === "string" && !failed) emitBlock({ type: "text", text: m.result });
            flushText();
            turnUsage=m.usage;
            const models = m.modelUsage ?? m.model_usage_since_last_result ?? {};
            const window = modelName ? models[modelName] : undefined;
            turnUsage ??= window ?? (Object.keys(counts).length ? counts:undefined);
            if (modelName && window?.contextWindow) this.contextWindows.set(modelName, window.contextWindow);
            if (used !== undefined || window)
              this.update({
                sessionUpdate: "usage_update",
                used: used ?? null,
                size: window?.contextWindow ?? null,
              });
            if (useStreamStdin) child.stdin.end();
          }
        } catch { failed = true; failure = "Claude CLI 返回无效流数据"; }
      });
      let timer: ReturnType<typeof setTimeout> | undefined;
      let timedOut = false;
      if (timeout) timer = setTimeout(() => { timedOut = true; failed = true; void this.close().catch(() => {}); }, timeout);
      const code = await new Promise<number | null>((resolve, reject) => {
        let drain: ReturnType<typeof setTimeout> | undefined;
        child.once("error", () => { failed = true; });
        child.once("exit", code => { drain = setTimeout(() => {
          void this.cleanChild().then(() => resolve(code), reject);
        }, 2000); });
        child.once("close", code => { clearTimeout(drain); resolve(code); });
      });
      clearTimeout(timer); lines.close();
      flushText();
      await this.cleanChild();
      if (timedOut) throw Object.assign(new Error("请求超时，可点重试"), { code: "timeout", source: "kernel", turnUsage });
      if (this.stopped) return { stopReason: "cancelled",usage:turnUsage };
      if (code !== 0 && loginPattern.test(stderr)) throw Object.assign(new Error(loginMessage),{code:"login_expired",source:"upstream",hasUpstreamResponse:true,turnUsage});
      if (this.resume && /no conversation found|session.*not found|could not find session/i.test(failure + (code !== 0 ? stderr : "")))
        throw Object.assign(new Error("Claude 会话无法恢复"), { code: "load_error", source: "local", turnUsage });
      if (failed || code !== 0 || !resultSeen) {
        if (!resultSeen) {
          const stderrDetail = stderr.trim() ? ` (${this.safeText(stderr.trim())})` : "";
          const exitMsg = code !== null ? `Claude CLI 进程退出 (${code})${stderrDetail}` : `${this.safeText(failure)}${stderrDetail}`;
          throw Object.assign(new Error(exitMsg), { code: "process-exit", source: "local", turnUsage });
        }
        throw Object.assign(new Error(this.safeText(failure)), { source: "upstream", hasUpstreamResponse: true, turnUsage });
      }
      return { stopReason: "end_turn",usage:turnUsage };
    } finally { try { this.onExit(); } finally { if (this.mcpFile) { fs.rmSync(this.mcpFile, { force: true }); this.mcpFile = undefined; } } }
  }
  private cleanChild() { return this.cleanup ??= this.child ? terminateTree(this.child).catch(error => { this.cleanup = undefined; throw error; }) : Promise.resolve(); }
  async close() { this.stopped = true; if (this.child) await captureTreeAsync(this.child); await this.cleanChild(); }
}
