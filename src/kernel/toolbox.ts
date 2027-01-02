import { stripVTControlCharacters } from "node:util";
import { createRedactLineState, redactLine, redactSecrets, scanOversizedPrefix, type RedactLineState } from "../shared/redaction";
import { isSensitiveLexicalPath } from "../shared/sensitivePaths";
import fs from "node:fs";
import os from "node:os";
import { createHash } from "node:crypto";
import path from "node:path";
import { CreateToolRequest, UpdateToolRequest, type DiscoveredToolCandidate, type ToolLogsResponse, type ToolRecord, type RunToolRequest } from "../shared/protocol";
import { httpError, IndexDb, now } from "./db";
import { EventBus } from "./eventBus";
import { ModuleRegistry } from "./moduleRegistry";
import { killProcessTree, spawnDetachedProcess, watchProcessTree } from "./processTree";
import { assertNotKillingPoracodeHost } from "./gavelGate";
import { resolveUserEnvConfig } from "./userEnvConfig";
import { reviewToolInstall } from "../shared/externalInstallReview";
import { assertProjectRunnable } from "./projectLifecycle";
import { executeDeclarativeToolAction, resolveAndValidateToolAction } from "./toolboxActionRunner";
import { extractDescription, markProjectToolPromoted } from "./harness/projectHarnessTools";

export { extractDescription };

export function validateToolCommand(command: string) {
  assertNotKillingPoracodeHost(command);
}

const maxLines = 400;
const maxFile = 2 * 1024 * 1024;
interface LogTail { states: Map<string, RedactLineState>; lines: string[]; truncated: boolean; needsHistoricalScrub: boolean }
interface Run {
  stopRequested: boolean;
  kill: () => Promise<void>;
  done: Promise<ToolRecord>;
}

export class ToolboxManager {
  private directory: string;
  private logs = new Map<string, LogTail>();
  private runs = new Map<string, Run>();
  private readOnlyRuns = new Map<AbortController, { id: string; done: Promise<ToolRecord> }>();
  private deleting = new Set<string>();
  private disposed = false;
  private pendingLogs = new Map<string, { lines: string[]; bytes: number; timer: ReturnType<typeof setTimeout> }>();
  private flushLogs(id: string) {
    for (const source of ["stdout", "stderr"]) {
      const key = id + ":" + source;
      const pending = this.pendingLogs.get(key);
      if (!pending) continue;
      clearTimeout(pending.timer); this.pendingLogs.delete(key);
      // Keep each stream's tail independent, including when EOFs arrive together.
      const last = pending.lines.pop()!;
      if (pending.lines.length) this.bus.emit({ type: "tool-log", toolId: id, line: pending.lines.join("\n") });
      this.bus.emit({ type: "tool-log", toolId: id, line: last });
    }
  }

  constructor(private db: IndexDb, private bus: EventBus, private dataDir: string, private registry: ModuleRegistry, initialize=true) {
    this.directory = path.join(dataDir, "toolbox-logs");

    if(initialize) this.init();
    const actions = ["start", "stop", "run"] as const;
    registry.registerModule("toolbox", [
      { commandId: "toolbox.list", title: "列出工具", description: "读取个人工具及运行状态", handler: () => this.list() },
      ...actions.map(action => ({ commandId: "toolbox." + action, title: action,
        description: { start: "启动常驻工具", stop: "停止工具", run: "运行一次性工具" }[action], inputHint: "{ toolId }",
        mutating: true,
        handler: (input: Record<string, unknown>) => {
          if (typeof input.toolId !== "string") throw httpError(400, "Expected toolId");
          return action === "stop" ? this.stop(input.toolId) : this[action](input.toolId, input as RunToolRequest);
        },
      })),
    ]);
  }
  init() {fs.mkdirSync(this.directory,{recursive:true,mode:0o700});fs.chmodSync(this.directory,0o700)}
  list() { return this.db.tools(); }
  discover(options: { kbDir?: string; scanDirs?: string[]; synBin?:string } = {}): DiscoveredToolCandidate[] {
    const home = os.homedir();
    const scanDirs = options.scanDirs ?? [path.join(home, ".local/bin"), path.join(home, "bin")];
    const found = new Map<string, DiscoveredToolCandidate>();
    const registered = this.list();
    const userOps = resolveUserEnvConfig(this.dataDir).ops;
    const extraProtected = userOps.protectedServices
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    const protectedPart = ["clash", "poracode", ...extraProtected].join("|");
    const redlineTarget = new RegExp(`(?:^|[/\\\\])(?:${protectedPart})(?:[-_.].*)?$`, "i");
    const unsafe = (file: string) =>
      redlineTarget.test(file) ||
      userOps.protectedServices.some((svc) => {
        const t = svc.trim().toLowerCase();
        return Boolean(t) && path.basename(file).toLowerCase().includes(t);
      }) ||
      isSensitiveLexicalPath(file, { projectScoped: false, includeCredentialDirNames: true }) ||
      /\/\.git(?:\/|$)|\.(?:db|sqlite)$/i.test(file) ||
      /^\/(?:etc|sys|proc|dev|boot|usr\/(?:bin|sbin|lib\d*)|bin|sbin|lib\d*|run|var|private\/(?:etc|var)|System|Library)(?:\/|$)/i.test(file);
    const quote = (s: string) => /^[\w./-]+$/.test(s) ? s : "'" + s.replaceAll("'", "'\\''") + "'";
    const templates: Record<string,[string,string,string]> = {
      "scan_all.sh":["设备巡检","设备巡检",""],
      "build_index.py":["知识库维护","重建知识库索引",""],
      "daily_incremental_check.py":["知识库维护","知识库每日增量检查",""],
      "verify.sh":["只读合规自检","合规校验",""],
      "light-check.py":["只读合规自检","轻量网络合规检查",""],
    };
    const candidate=(key:string,name:string,purpose:string,category:string,command:string,cwd:string,source:DiscoveredToolCandidate["source"])=>{
      validateToolCommand(command);
      found.set(key,{candidateId:createHash("sha256").update(key).digest("hex"),name,purpose,category,
        command,cwd,kind:"oneshot",source,sourceDetail:category,alreadyRegistered:registered.some(t=>t.command===command)});
    };
    if (options.kbDir) {
      const command=quote(options.synBin ?? "syn")+" kb check-secrets --dir "+quote(options.kbDir);
      candidate("syn kb check-secrets","syn kb check-secrets","仅列出命中文件名与行号","知识库维护",command,options.kbDir,"kb");
    }
    const kbScripts=["build_index.py","daily_incremental_check.py"];
    const extraScripts = userOps.toolboxExtraScripts.map((raw) =>
      raw.startsWith("~/") ? path.join(home, raw.slice(2)) : raw,
    );
    const known = new Set([
      ...(options.kbDir ? ["scan_all.sh",...kbScripts].map(n=>path.join(options.kbDir!,"工具",n)) : []),
      ...extraScripts,
    ]);
    const add = (file: string, source: DiscoveredToolCandidate["source"], sourceDetail: string) => {
      try {
        const name=path.basename(file);
        const template=Object.hasOwn(templates,name) ? templates[name] : undefined;
        if (template && known.has(file)) {
          const real=fs.realpathSync(file), stat=fs.statSync(real);
          if (!stat.isFile() || stat.nlink!==1) return;
          if (real!==file) return;
          if (found.has(real)) return;
          const runner=stat.mode & 0o111 ? "" : name.endsWith(".py") ? "python3 " : name.endsWith(".sh") ? "bash " : undefined;
          if (runner===undefined) return;
          const cwd = path.dirname(file);
          candidate(real,name,template[1],template[0],runner+quote(real)+template[2],cwd,source);
          return;
        }
        if (unsafe(file)) return;
        const real = fs.realpathSync(file);
        if (found.has(real) || unsafe(real) || path.basename(real).startsWith(".")) return;
        const stat = fs.statSync(real);
        if (!stat.isFile() || stat.nlink!==1 || stat.size > 512 * 1024) return;
        const body = fs.readFileSync(real);
        if (body.includes(0)) return;
        const script = new TextDecoder("utf-8", { fatal: true }).decode(body);
        const interpreter: Record<string,string> = { ".py": "python3", ".sh": "sh", ".js": "node", ".mjs": "node", ".ts": "node" };
        const ext = path.extname(real);
        if (!(script.startsWith("#!") || (interpreter[ext] && (ext !== ".ts" || source === "kb")))) return;
        const shebang = /^#!(?:\/usr\/bin\/env\s+|[^\n ]*\/)(bash|sh|python3?|node)(?:\s|$)/.exec(script)?.[1];
        const runner = stat.mode & 0o111 ? "" : shebang ?? interpreter[ext];
        if (runner === undefined) return;
        const command = [runner, quote(real)].filter(Boolean).join(" ") + (template?.[2] ?? "");
        validateToolCommand(command);
        const description = extractDescription(script, ext);

        const cwd = path.dirname(real);
        found.set(real, { candidateId: createHash("sha256").update(real).digest("hex"), name, category:template?.[0],
          purpose: description || name,
          kind: "oneshot", source, sourceDetail, command, cwd,
          alreadyRegistered: registered.some(t => [command, real, quote(real)].includes(t.command) ||
            (t.cwd === cwd && t.command === "./" + name)) });
      } catch { /* Unreadable, unsafe or concurrently removed file. */ }
    };
    if (options.kbDir) for (const doc of ["资产总表.md", "在跑的东西.md"]) {
      const file = path.join(options.kbDir, doc);
      try {
        const stat=fs.lstatSync(file);
        if (stat.nlink!==1 || !stat.isFile() || fs.realpathSync(file) !== path.join(fs.realpathSync(options.kbDir), doc)) continue;
        let baseDir = options.kbDir;
        const projects = this.db.projects();
        for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
          const heading = /^#{2,3}\s+(.+?)\s*$/.exec(line);
          if (heading) {
            const name = heading[1].replace(/（含.*$/, "");
            baseDir = projects.find(p => p.name === name)?.cwd ?? options.kbDir;
            continue;
          }
          if (!/^\s*(?:[|｜]|[-*+]\s|\d+[.)]\s)/.test(line)) continue;
          const paths = line.matchAll(/`([^`]+?\.(?:sh|py|mjs|js|ts))`|(?:^|[\s|｜、(])([^\s`|｜、()]+?\.(?:sh|py|mjs|js|ts))(?=$|[\s|｜、)])/g);
          for (const match of paths) {
            const scriptPath = (match[1] ?? match[2]).replace(/^~\//, home + "/");
            add(path.resolve(baseDir, scriptPath), "kb", doc);
          }
        }
      } catch { /* Optional knowledge-base document. */ }
    }
    for (const file of known) add(file,options.kbDir && file.startsWith(options.kbDir+path.sep)?"kb":"local_bin",path.dirname(file));
    if(options.kbDir) for (const name of ["scan_all.sh","build_index.py","daily_incremental_check.py"])
      for(const dir of [options.kbDir,path.join(options.kbDir,"工具"),path.join(options.kbDir,"scripts"),path.resolve(options.kbDir,"../scripts")])
        add(path.join(dir,name),"kb","知识库维护");
    for (const dir of scanDirs) {
      let names: string[];
      try { names = fs.readdirSync(dir); } catch { continue; }
      for (const name of names) if (!name.startsWith(".")) add(path.join(dir, name), "local_bin", dir);
    }
    return [...found.values()];
  }
  get(id: string) { return this.db.tool(id); }
  private validate(req: CreateToolRequest, reviewed = false) {
    validateToolCommand(req.command);
    const reviewPlan = (cmd: string) => {
      validateToolCommand(cmd);
      if (!reviewed) {
        const review = reviewToolInstall({ command: cmd, cwd: req.cwd });
        if (review.blockers.length) throw httpError(403, review.blockers.join("；"));
      }
    };
    reviewPlan(req.command);
    if (req.actionSchema) {
      reviewPlan(req.actionSchema.program);
      for (const action of Object.values(req.actionSchema.actions)) {
        const prog = action.program ?? req.actionSchema.program;
        const planCmd = [prog, ...(action.fixedArgs ?? [])].join(" ").trim();
        if (planCmd) reviewPlan(planCmd);
      }
    }
    if (!fs.statSync(req.cwd, { throwIfNoEntry: false })?.isDirectory()) throw httpError(400, "Invalid tool cwd");
    if (req.projectId != null) this.db.project(req.projectId);
  }
  private updated(tool: ToolRecord) {
    this.bus.emit({ type: "tool-updated", tool });
    return tool;
  }
  private syncPromotedOriginDoc(tool: ToolRecord) {
    const originKey = tool.originKey?.trim();
    if (!originKey) return;
    const parts = originKey.split("/");
    const originProjectId = parts.length >= 3 ? parts[1]?.trim() : "";
    const targetProjectId = originProjectId || tool.projectId || "";
    if (!targetProjectId) return;
    try {
      const project = this.db.project(targetProjectId);
      if (!project.cwd || project.isSystem || project.archived) return;
      markProjectToolPromoted({
        projectCwd: project.cwd,
        dataDir: this.dataDir,
        projectId: project.projectId,
        originKey,
        promotedTo: `toolbox:${tool.toolId}`,
      });
    } catch (err) {
      console.warn("[ToolboxManager] markProjectToolPromoted failed:", tool.toolId, originKey, err);
    }
  }
  create(request: CreateToolRequest) {
    const req = CreateToolRequest.parse(request);
    this.validate(req);
    const created = this.updated(this.db.createTool({ ...req, purpose: req.purpose ?? "", originKey: req.originKey ?? null, status: "stopped" }));
    this.syncPromotedOriginDoc(created);
    return created;
  }
  update(id: string, request: UpdateToolRequest) {
    const tool = this.get(id);
    const patch = UpdateToolRequest.parse(request);
    const next = { ...tool, ...patch };
    const schemaUnchanged = JSON.stringify(next.actionSchema ?? null) === JSON.stringify(tool.actionSchema ?? null);
    this.validate(next, next.command === tool.command && next.cwd === tool.cwd && schemaUnchanged);
    if (this.runs.has(id) && (tool.command !== next.command || tool.cwd !== next.cwd || tool.kind !== next.kind))
      throw httpError(409, "Stop the tool before editing its process settings");
    const updated = this.updated(this.db.updateTool(id, patch));
    this.syncPromotedOriginDoc(updated);
    return updated;
  }
  private file(id: string) { return path.join(this.directory, id + ".log"); }
  private tail(id: string) {
    let tail = this.logs.get(id);
    if (!tail) {
      const file = this.file(id);
      const existedOnDisk = fs.existsSync(file);
      const content = existedOnDisk ? fs.readFileSync(file, "utf8") : "";
      const lines = redactSecrets(stripVTControlCharacters(content)).split("\n");
      if (!lines.at(-1)) lines.pop();
      tail = {
        states: new Map(),
        lines: lines.slice(-maxLines),
        truncated: lines.length > maxLines,
        needsHistoricalScrub: existedOnDisk && content.length > 0,
      };
      this.logs.set(id, tail);
    }
    return tail;
  }
  private append(id: string, lines: string[], source: string, omitFirst = false) {
    if (!lines.length) return;
    const tail = this.tail(id);
    const state = tail.states.get(source) ?? createRedactLineState();
    tail.states.set(source, state);
    lines = lines.map(line => redactLine(stripVTControlCharacters(line).replace(/\r$/, ""), state));
    const file = this.file(id);
    if (omitFirst) lines[0] = "[oversized line omitted]";
    fs.appendFileSync(file, lines.join("\n") + "\n", { mode: 0o600 });
    if (fs.statSync(file).size > maxFile) {
      const data = fs.readFileSync(file);
      // Leave room for subsequent appends instead of rewriting 2 MiB per line.
      // Lines were already sanitized by redactLine on append; avoid synchronous full-buffer rescanning.
      const start = data.length - maxFile / 2;
      const boundary = data.indexOf(10, start);
      const offset = boundary >= 0 && boundary < data.length - 1 ? boundary + 1 : start;
      if (tail.needsHistoricalScrub) {
        fs.writeFileSync(file, redactSecrets(data.subarray(offset).toString("utf8")));
        tail.needsHistoricalScrub = false;
      } else {
        fs.writeFileSync(file, data.subarray(offset));
      }
      tail.truncated = true;
    }
    tail.lines.push(...lines);
    if (tail.lines.length > maxLines) {
      tail.lines.splice(0, tail.lines.length - maxLines);
      tail.truncated = true;
    }
    const key = id + ":" + source;
    let pending = this.pendingLogs.get(key);
    if (!pending) { pending = { lines: [], bytes: 0, timer: setTimeout(() => this.flushLogs(id), 30) }; this.pendingLogs.set(key, pending); }
    pending.lines.push(...lines); pending.bytes += Buffer.byteLength(lines.join("\n"));
    if (pending.bytes >= 16384) this.flushLogs(id);
  }
  flush(id: string) { this.flushLogs(id); }
  readLogs(id: string): ToolLogsResponse {
    const tool = this.get(id);
    const tail = this.tail(id);
    const state = createRedactLineState();
    return { tool, lines: tail.lines.map(line => redactLine(line, state)), truncated: tail.truncated };
  }
  start(id: string): ToolRecord;
  start(id: string, req?: RunToolRequest): ToolRecord | Promise<ToolRecord>;
  start(id: string, req?: RunToolRequest) { return this.launchRequested(id, "daemon", req); }
  run(id: string): ToolRecord;
  run(id: string, req?: RunToolRequest): ToolRecord | Promise<ToolRecord>;
  run(id: string, req?: RunToolRequest) { return this.launchRequested(id, "oneshot", req); }
  private launchRequested(id: string, kind: ToolRecord["kind"], req?: RunToolRequest): ToolRecord | Promise<ToolRecord> {
    const tool = this.get(id);
    if (tool.kind !== kind) throw httpError(400, "Unexpected tool kind");
    const resolved = resolveAndValidateToolAction(tool, req);
    if (!resolved) return this.launch(id, kind);
    if (this.disposed || this.deleting.has(id) || (!resolved.actionSpec.readOnly && this.runs.has(id))) {
      throw httpError(409, "Tool unavailable or running");
    }
    if (tool.projectId != null) assertProjectRunnable(this.db, tool.projectId);
    if (!fs.statSync(tool.cwd, { throwIfNoEntry: false })?.isDirectory()) throw httpError(400, "Invalid tool cwd");
    const controller = new AbortController();
    const execute = () => executeDeclarativeToolAction(tool, resolved, { cwd: tool.cwd, machine: os.hostname(), signal: controller.signal });
    if (resolved.actionSpec.readOnly) {
      const done = Promise.resolve().then(execute).then(execution => ({ ...tool, execution }))
        .finally(() => this.readOnlyRuns.delete(controller));
      this.readOnlyRuns.set(controller, { id, done });
      return done;
    }
    this.updated(this.db.updateTool(id, { status: "running", lastRunAt: now(),
      errorMessage: null, lastDurationMs: null, lastExitCode: null }));
    const done = Promise.resolve().then(execute).then(execution => {
      const updated = this.updated(this.db.updateTool(id, {
        status: execution.ok || this.runs.get(id)?.stopRequested ? "stopped" : "error",
        lastDurationMs: execution.durationMs, lastExitCode: execution.exitCode,
        errorMessage: execution.ok || this.runs.get(id)?.stopRequested ? null
          : execution.stderrTail || `Process exited with ${execution.exitCode}`,
      }));
      return { ...updated, execution };
    }).catch(error => {
      this.updated(this.db.updateTool(id, { status: "error", errorMessage: redactSecrets(String(error)) }));
      throw error;
    }).finally(() => this.runs.delete(id));
    const kill = async () => { controller.abort(); await done; };
    this.runs.set(id, { stopRequested: false, kill, done });
    return done;
  }
  private launch(id: string, kind: ToolRecord["kind"]) {
    const tool = this.get(id);
    if (this.disposed || this.deleting.has(id) || this.runs.has(id)) throw httpError(409, "Tool unavailable or running");
    if (tool.kind !== kind) throw httpError(400, "Unexpected tool kind");
    if (tool.projectId != null) assertProjectRunnable(this.db, tool.projectId);
    this.validate(tool, true);
    this.tail(id).states.clear();
    const began = Date.now();
    const child = spawnDetachedProcess("/bin/sh", ["-lc", tool.command], tool.cwd);
    watchProcessTree(child);
    child.stdin.end();
    let failure: string | undefined;
    let cleanup: Promise<void> | undefined;
    const kill = () => cleanup ??= killProcessTree(child).catch(error => {
      cleanup = undefined;
      throw error;
    });
    const collect = (lines: string[], source: string, omitFirst = false) => {
      try { this.append(id, lines, source, omitFirst); }
      catch (error) { failure = String(error); }
    };
    for (const source of ["stdout", "stderr"] as const) {
      const stream = child[source];
      let partial = "", oversized = false;
      stream.setEncoding("utf8").on("data", (chunk: string) => {
        const lines = (partial + chunk).split("\n");
        partial = lines.pop()!;
        // Bound a single unterminated line as well as the on-disk log.
        if (oversized && lines.length) {
          const first = lines.shift()!;
          collect([first], source, true);
          oversized = false;
        }
        collect(lines, source);
        if (partial.length > maxFile) {
          const states = this.tail(id).states;
          const state = states.get(source) ?? createRedactLineState();
          states.set(source, state);
          partial = scanOversizedPrefix(stripVTControlCharacters(partial), state);
          oversized = true;
          this.tail(id).truncated = true;
        }
      }).on("end", () => { if (partial) collect([partial], source, oversized); this.flushLogs(id); });
    }
    child.once("error", error => { failure = error.message; });
    // A background descendant may still hold a pipe open after the shell exits.
    child.once("exit", () => { void kill().catch(error => { failure = String(error); }); });
    const done = new Promise<ToolRecord>((resolve) => child.once("close", (code, signal) => {
      this.flushLogs(id);
      void kill()
        .catch((error) => {
          failure ??= error instanceof Error ? error.message : String(error);
        })
        .finally(() => {
          const stopped = this.runs.get(id)?.stopRequested;
          const failed = !stopped && (code !== 0 || !!failure);
          const settled = this.db.updateTool(id, {
            status: failed ? "error" : "stopped",
            lastDurationMs: Math.max(0, Date.now() - began),
            lastExitCode: code,
            errorMessage: failed ? failure ?? `Process exited with ${signal ?? code}` : null,
          });
          this.runs.delete(id);
          resolve(this.updated(settled));
        });
    }));
    void done.catch(() => {});
    this.runs.set(id, { stopRequested: false, kill, done });
    return this.updated(this.db.updateTool(id, { status: "running", lastRunAt: now(),
      errorMessage: null, lastDurationMs: null, lastExitCode: null }));
  }
  isRunning(id: string) {
    return this.runs.has(id);
  }
  async stop(id: string) {
    const run = this.runs.get(id);
    if (!run) return this.get(id);
    run.stopRequested = true;
    await run.kill();
    return run.done;
  }
  async stopByProject(projectId: string) {
    if (!projectId) return [];
    const runningProjectTools = this.list().filter(
      (t) => t.projectId === projectId && (this.runs.has(t.toolId) || t.status === "running"),
    );
    await Promise.all(runningProjectTools.map((t) => this.stop(t.toolId)));
    return runningProjectTools.map((t) => t.toolId);
  }
  async delete(id: string) {
    this.get(id);
    this.deleting.add(id);
    try {
      await this.stop(id);
      const reads = [...this.readOnlyRuns].filter(([, run]) => run.id === id);
      for (const [controller] of reads) controller.abort();
      await Promise.all(reads.map(([, run]) => run.done));
      fs.rmSync(this.file(id), { force: true });
      this.db.deleteTool(id);
      this.logs.delete(id);
      this.bus.emit({ type: "tool-deleted", toolId: id });
    } finally { this.deleting.delete(id); }
  }
  async dispose() {
    this.disposed = true;
    this.registry.unregisterModule("toolbox");
    for (const controller of this.readOnlyRuns.keys()) controller.abort();
    await Promise.all([...Array.from(this.runs.keys(), id => this.stop(id)), ...Array.from(this.readOnlyRuns.values(), run => run.done)]);
  }
}
