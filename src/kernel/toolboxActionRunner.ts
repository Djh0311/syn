import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { RunToolRequest, ToolActionSchema, ToolActionSpec, ToolExecutionSummary, ToolParamSpec, ToolRecord } from "../shared/protocol";
import { redactSecrets } from "../shared/redaction";
import { httpError } from "./db";
import { assertNotKillingPoracodeHost } from "./gavelGate";
import { killProcessTree, spawnDetachedProcess, watchProcessTree } from "./processTree";

function canonical(value: unknown, preserveKeyOrder = false): unknown {
  if (Array.isArray(value)) return value.map((item) => canonical(item, false));
  if (value && typeof value === "object") {
    const entries = Object.entries(value).filter(([, v]) => v !== undefined);
    if (preserveKeyOrder) {
      // Preserve declaration order for parameter maps because positional argv order depends on it.
      return entries.map(([k, v]) => [k, canonical(v, false)]);
    }
    return Object.fromEntries(
      entries
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => [k, canonical(v, k === "params")]),
    );
  }
  return value;
}

export function computeActionSchemaDigest(schema: ToolActionSchema): string {
  return createHash("sha256").update(JSON.stringify(canonical(schema))).digest("hex");
}

const expandHome = (value: string) => value.startsWith("~/") ? path.join(os.homedir(), value.slice(2)) : value;

// Resolve missing leaves through their nearest existing parent. A dangling link is
// an invalid path, since treating that link as a missing directory would bypass containment.
function realPathWithMissingLeaf(value: string): string {
  let current = value;
  const missing: string[] = [];
  for (;;) {
    try { return path.join(fs.realpathSync(current), ...missing); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || fs.lstatSync(current, { throwIfNoEntry: false })) {
        throw httpError(400, "无法解析路径参数");
      }
      const parent = path.dirname(current);
      if (parent === current) throw httpError(400, "无法解析路径参数");
      missing.unshift(path.basename(current));
      current = parent;
    }
  }
}

function normalizeParam(name: string, value: unknown, spec: ToolParamSpec, schema: ToolActionSchema, cwd: string) {
  const invalid = (reason: string): never => { throw httpError(400, `参数 ${name} ${reason}`); };
  if (spec.type === "number") {
    if (typeof value !== "number" || !Number.isFinite(value)) return invalid("必须为有限数");
    return value;
  }
  if (spec.type === "boolean") {
    if (typeof value !== "boolean") return invalid("必须为布尔值");
    return value;
  }
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) return invalid("必须为非空且不含空字符的字符串");
  if (spec.maxLength !== undefined && value.length > spec.maxLength) return invalid("超过允许长度");
  if (spec.type === "enum" && !spec.enumValues?.includes(value)) return invalid("不在允许的枚举值中");
  if (spec.type === "string" && spec.pattern !== undefined) {
    let pattern: RegExp;
    try { pattern = new RegExp(spec.pattern); }
    catch { return invalid("的模板正则表达式无效"); }
    if (!pattern.test(value)) return invalid("不符合模板要求");
  }
  if (spec.type !== "path") return value;
  const targetReal = realPathWithMissingLeaf(path.resolve(expandHome(cwd), expandHome(value)));
  const roots = spec.allowedRoots ?? schema.allowedPathRoots;
  if (roots?.length) {
    const rootReals = roots.map(root => {
      if (root.includes("\0")) return invalid("的允许路径根无效");
      try { return fs.realpathSync(path.resolve(expandHome(cwd), expandHome(root))); }
      catch { return invalid("的允许路径根无法解析"); }
    });
    if (!rootReals.some(root => {
      const relative = path.relative(root, targetReal);
      return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
    })) throw httpError(403, "路径参数超出该工具允许范围");
  }
  return targetReal;
}

export interface ResolvedToolAction {
  actionName: string;
  actionSpec: ToolActionSpec;
  program: string;
  argv: string[];
  normalizedArgs: Record<string, unknown>;
  schemaDigest: string;
}

export function resolveAndValidateToolAction(tool: ToolRecord, req?: RunToolRequest): ResolvedToolAction | null {
  const schema = tool.actionSchema;
  if (!schema) {
    if (req?.action !== undefined || (req?.args && Object.keys(req.args).length)) {
      throw httpError(400, "该工具未声明受限参数模板，不支持传参执行");
    }
    return null;
  }
  const actionName = req?.action?.trim() || schema.defaultAction;
  if (!actionName || !Object.hasOwn(schema.actions, actionName)) throw httpError(400, "请指定该工具已声明的受限动作");
  const actionSpec = schema.actions[actionName];
  const rawArgs = req?.args ?? {};
  if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) throw httpError(400, "工具参数必须为对象");
  const params = actionSpec.params ?? {};
  for (const key of Object.keys(rawArgs)) {
    if (!Object.hasOwn(params, key)) throw httpError(400, `工具动作未声明参数 ${key}`);
  }
  const normalizedArgs: Record<string, unknown> = {};
  for (const [name, spec] of Object.entries(params)) {
    const value = Object.hasOwn(rawArgs, name) ? rawArgs[name] : undefined;
    if (value === undefined) {
      if (spec.required) throw httpError(400, `缺少必填参数 ${name}`);
      continue;
    }
    normalizedArgs[name] = normalizeParam(name, value, spec, schema, tool.cwd);
  }
  const rawProgram = expandHome(actionSpec.program ?? schema.program);
  if (!rawProgram.trim() || rawProgram.includes("\0")) throw httpError(400, "工具固定程序无效");
  assertNotKillingPoracodeHost(rawProgram);
  let program = rawProgram;
  if (path.isAbsolute(rawProgram) || rawProgram.includes(path.sep) || rawProgram === "." || rawProgram === "..") {
    program = path.resolve(expandHome(tool.cwd), rawProgram);
    try {
      if (fs.statSync(program).isDirectory()) throw Error("directory");
    } catch { throw httpError(400, "工具固定程序不存在或为目录"); }
  }
  const placeholderRe = /^\{\{([a-zA-Z][a-zA-Z0-9_-]{0,47})\}\}$/;
  const rawFixedArgs = actionSpec.fixedArgs ?? [];
  const argv: string[] = [];
  const substitutedParams = new Set<string>();
  for (let i = 0; i < rawFixedArgs.length; i++) {
    const token = rawFixedArgs[i]!;
    const nextToken = rawFixedArgs[i + 1];
    // Handle optional flag + placeholder pair cleanly when the optional param is omitted.
    if (/^-{1,2}[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/.test(token) && nextToken !== undefined) {
      const nextMatch = placeholderRe.exec(nextToken);
      if (nextMatch) {
        const paramName = nextMatch[1]!;
        if (!Object.hasOwn(params, paramName)) {
          throw httpError(400, `工具固定参数模板引用了未声明参数 ${paramName}`);
        }
        substitutedParams.add(paramName);
        if (Object.hasOwn(normalizedArgs, paramName)) {
          argv.push(token, String(normalizedArgs[paramName]));
        }
        i += 1;
        continue;
      }
    }
    const match = placeholderRe.exec(token);
    if (match) {
      const paramName = match[1]!;
      if (!Object.hasOwn(params, paramName)) {
        throw httpError(400, `工具固定参数模板引用了未声明参数 ${paramName}`);
      }
      substitutedParams.add(paramName);
      if (Object.hasOwn(normalizedArgs, paramName)) {
        argv.push(String(normalizedArgs[paramName]));
      }
      continue;
    }
    argv.push(token);
  }
  for (const [name, spec] of Object.entries(params).map(([name, spec], index) => ({ name, spec, index }))
    .sort((a, b) => (a.spec.order ?? a.index) - (b.spec.order ?? b.index) || a.index - b.index)
    .map(({ name, spec }) => [name, spec] as const)) {
    if (substitutedParams.has(name) || !Object.hasOwn(normalizedArgs, name)) continue;
    const value = normalizedArgs[name];
    if (spec.flag) {
      if (spec.type === "boolean") { if (value === true) argv.push(spec.flag); }
      else argv.push(spec.flag, String(value));
    } else argv.push(String(value));
  }
  if (argv.some(arg => arg.includes("\0"))) throw httpError(400, "工具固定参数含空字符");
  assertNotKillingPoracodeHost([program, ...argv].join(" "));
  return { actionName, actionSpec, program, argv, normalizedArgs, schemaDigest: computeActionSchemaDigest(schema) };
}

function tryParseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

function parseStdout(stdout: string): unknown {
  const direct = tryParseJson(stdout);
  if (direct.ok) return direct.value;
  let start = -1, quoted = false, escaped = false;
  const stack: string[] = [];
  let result: unknown;
  for (let i = 0; i < stdout.length; i++) {
    const c = stdout[i];
    if (start < 0) {
      if (c === "{" || c === "[") { start = i; stack.push(c); }
      continue;
    }
    if (quoted) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') quoted = false;
      continue;
    }
    if (c === '"') quoted = true;
    else if (c === "{" || c === "[") stack.push(c);
    else if (c === "}" || c === "]") {
      if (stack.pop() !== (c === "}" ? "{" : "[")) { stack.length = 0; start = -1; continue; }
      if (!stack.length) {
        const block = tryParseJson(stdout.slice(start, i + 1));
        if (block.ok) result = block.value;
        start = -1;
      }
    }
  }
  if (result !== undefined) return result;
  for (const line of stdout.trim().split(/\r?\n/).reverse()) {
    const parsed = tryParseJson(line);
    if (parsed.ok) return parsed.value;
  }
  return undefined;
}

export async function executeDeclarativeToolAction(
  _tool: ToolRecord,
  resolved: ResolvedToolAction,
  opts: { cwd: string; machine?: string; nodeId?: string; signal?: AbortSignal },
): Promise<ToolExecutionSummary> {
  const runId = randomUUID(), began = Date.now();
  const maxOutput = 1024 * 1024;
  let stdout = "", stderr = "", timedOut = false, cancelled = Boolean(opts.signal?.aborted), spawnError: string | undefined;
  let exitCode: number | null = null;
  const append = (current: string, chunk: string) => (current + chunk).slice(-maxOutput);
  if (!cancelled) {
    try {
      const child = spawnDetachedProcess(resolved.program, resolved.argv, opts.cwd);
      watchProcessTree(child);
      child.stdin.on("error", error => { spawnError ??= error.message; });
      child.stdin.end();
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout = append(stdout, chunk); });
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr = append(stderr, chunk); });
      let cleanup: Promise<void> | undefined;
      const kill = () => cleanup ??= killProcessTree(child).catch(error => {
        spawnError ??= String(error);
        cleanup = undefined;
      });
      const cancel = () => { cancelled = true; void kill(); };
      const timer = setTimeout(() => { timedOut = true; void kill(); }, resolved.actionSpec.timeoutMs ?? 60_000);
      opts.signal?.addEventListener("abort", cancel, { once: true });
      if (opts.signal?.aborted) cancel();
      try {
        exitCode = await new Promise<number | null>(resolve => {
          child.once("error", error => { spawnError = error.message; });
          child.once("exit", () => { void kill(); });
          child.once("close", code => resolve(code));
        });
        await kill();
      } finally {
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", cancel);
      }
    } catch (error) { spawnError = error instanceof Error ? error.message : String(error); }
  }
  if (timedOut) stderr = append(stderr, "\n工具动作执行超时");
  if (cancelled) stderr = append(stderr, "\n工具动作已取消");
  if (spawnError) stderr = append(stderr, "\n" + spawnError);
  stdout = redactSecrets(stripVTControlCharacters(stdout));
  stderr = redactSecrets(stripVTControlCharacters(stderr));
  const parsedResult = resolved.actionSpec.resultMode !== "text_tail" ? parseStdout(stdout) : undefined;
  return {
    runId, action: resolved.actionName, normalizedArgs: resolved.normalizedArgs,
    exitCode, ok: exitCode === 0 && !timedOut && !cancelled && !spawnError,
    durationMs: Math.max(0, Date.now() - began),
    ...(parsedResult !== undefined ? { parsedResult } : {}),
    stdoutTail: stdout.slice(-16_384), stderrTail: stderr.slice(-16_384), machine: opts.machine, nodeId: opts.nodeId,
  };
}
