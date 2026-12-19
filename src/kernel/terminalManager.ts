import { effectiveThreadCwd } from "./gitWorktree";
import type { ConversationMeta } from "./conversationMeta";
import { createRedactLineState, redactLine, type RedactLineState, scanOversizedPrefix } from "../shared/redaction";
import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";
import { CreateTerminalRequest, TerminalResizeRequest, type TerminalDescriptor, type TerminalOutputResponse } from "../shared/protocol";
import { IndexDb, httpError, now } from "./db";
import { EventBus } from "./eventBus";
import { spawnPty } from "./ptyDriver";

class OutputRing {
  private buffer = Buffer.alloc(256 * 1024);
  totalBytes = 0;
  append(text: string) {
    const bytes = Buffer.from(text);
    this.totalBytes += bytes.length;
    const retained = bytes.subarray(Math.max(0, bytes.length - this.buffer.length));
    const start = (this.totalBytes - retained.length) % this.buffer.length;
    const copied = retained.copy(this.buffer, start);
    retained.copy(this.buffer, 0, copied);
  }
  read() {
    const length = this.buffer.length;
    if (this.totalBytes <= length) return this.buffer.toString("utf8", 0, this.totalBytes);
    const start = this.totalBytes % length;
    const tail = Buffer.concat([this.buffer.subarray(start), this.buffer.subarray(0, start)]);
    let index = 0;
    while ((tail[index] & 0xc0) === 0x80) index++;
    return tail.toString("utf8", index);
  }
  get truncated() { return this.totalBytes > this.buffer.length; }
}

// Complete lines enter this ring only after masking. Keep an unfinished line
// separately so successive PTY chunks can complete a header or a JSON value.
class RedactedOutput {
  private lastEnd = 0;
  private history = new OutputRing();
  private state = createRedactLineState();
  private partial = "";
  private oversized = false;

  private mask(line: string, state: RedactLineState) {
    const plain = stripVTControlCharacters(line);
    const safe = redactLine(plain, state);
    // Only replay ANSI styling in a snapshot. Other controls (such as OSC)
    // can contain payloads that disappear from the normalized text.
    const styled = line.replace(/\x1b\[[0-9;:]*m/g, "");
    return safe === plain && styled === plain ? line : safe;
  }
  append(chunk: string) {
    const lines = (this.partial + chunk).split("\n");
    this.partial = lines.pop()!;
    for (const line of lines) {
      const rendered = this.oversized ? "[oversized line omitted]" : this.mask(line, this.state);
      if (this.oversized) {
        this.offset += Math.max(0, Buffer.byteLength(line) - Buffer.byteLength(rendered));
      }
      this.history.append(rendered + "\n");
      this.oversized = false;
    }
    if (this.partial.length > 256 * 1024) {
      const dropped = Buffer.byteLength(this.partial);
      this.partial = scanOversizedPrefix(stripVTControlCharacters(this.partial), this.state);
      this.offset += Math.max(0, dropped - Buffer.byteLength(this.partial));
      this.oversized = true;
    }
  }
  private offset = 0;
  private previous?: { at: number; pending: string };
  read() {
    const pending = this.oversized ? "[oversized line omitted]" : this.mask(this.partial, { ...this.state });
    const omittedPending = this.oversized
      ? Math.max(0, Buffer.byteLength(this.partial) - Buffer.byteLength(pending))
      : 0;
    const history = this.history.read();
    const text = history + pending;
    const first = this.history.totalBytes - Buffer.byteLength(history);
    const previous = this.previous;
    if (previous && (previous.at < first ||
        !Buffer.from(text).subarray(previous.at - first).toString().startsWith(previous.pending))) {
      // A masked or evicted prefix can no longer be joined to the previous snapshot.
      this.offset += previous.at + Buffer.byteLength(previous.pending) + 1;
    }
    this.previous = { at: this.history.totalBytes, pending };
    const end = this.offset + this.history.totalBytes + Buffer.byteLength(pending) + omittedPending;
    this.offset += Math.max(0, this.lastEnd - end);
    this.lastEnd = Math.max(this.lastEnd, end);
    return {
      text,
      end: this.lastEnd,
      truncated: this.history.truncated || this.offset > 0 || this.oversized,
    };
  }
}

interface Session {
  terminal: TerminalDescriptor;
  output: OutputRing;
  safeOutput: RedactedOutput;
  pty: ReturnType<typeof spawnPty>;
  closing: boolean;
  flush: () => void;
}

export class TerminalManager {
  private sessions = new Map<string, Session>();
  private disposed = false;
  constructor(private db: IndexDb, private bus: EventBus, private envProvider?: () => NodeJS.ProcessEnv, private meta?: ConversationMeta) {}
  create(request: CreateTerminalRequest, launchCommand?: { file: string; args: string[]; title?: string; env?: NodeJS.ProcessEnv }) {
    if (this.disposed) throw httpError(409, "Terminal manager disposed");
    const req = CreateTerminalRequest.parse(request);
    const project = this.db.project(req.projectId);
    const thread = req.threadId ? this.db.thread(req.threadId) : undefined;
    if (thread && thread.projectId !== project.projectId) throw httpError(400, "对话不属于此项目");
    const state = this.meta?.requireReadable();
    const wt = thread && state?.threads[thread.threadId]?.worktree;
    project.cwd = effectiveThreadCwd(project.cwd, wt);
    if (!statSync(project.cwd, { throwIfNoEntry: false })?.isDirectory()) throw httpError(400, "Invalid terminal cwd");
    const baseEnv: NodeJS.ProcessEnv = launchCommand?.env
      ? { ...launchCommand.env }
      : { ...process.env, ...this.envProvider?.() };
    if (!req.threadId) delete baseEnv.SYN_V2_THREAD_ID;
    const threadEnv: NodeJS.ProcessEnv = {
      SYN_V2_PROJECT_ID: project.projectId,
      ...(req.threadId ? { SYN_V2_THREAD_ID: req.threadId } : {}),
    };
    const env: NodeJS.ProcessEnv = { ...baseEnv, ...threadEnv };
    const shell = launchCommand?.file ?? (env.SHELL || (existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh"));
    const terminalId = randomUUID();
    const output = new OutputRing();
    const safeOutput = new RedactedOutput();
    const terminal: TerminalDescriptor = {
      threadId: req.threadId, worktreeBranch: wt?.status === "active" ? wt.branch : undefined,
      terminalId, projectId: project.projectId, title: launchCommand?.title ?? req.title ?? project.name, cwd: project.cwd, shell,
      cols: req.cols ?? 80, rows: req.rows ?? 24, createdAt: now(), lastActivityAt: now(), status: "running",
    };
    let pending = "";
    let timer: ReturnType<typeof setTimeout> | undefined;
    const flush = () => {
      clearTimeout(timer); timer = undefined;
      if (pending) { const data = pending; pending = ""; this.bus.emit({ type: "terminal-output", terminalId, data }); }
    };
    const pty = spawnPty({ ...terminal, env, args: launchCommand?.args ?? (process.platform === "darwin" ? ["-l", "-i"] : ["-i"]),
      onData: data => {
        output.append(data);
        safeOutput.append(data);
        terminal.lastActivityAt = now();
        pending += data;
        if (Buffer.byteLength(pending) >= 16384) flush();
        else timer ??= setTimeout(flush, 30);
      },
      onExit: exitCode => {
        flush();
        Object.assign(terminal, { exitCode, status: "exited", lastActivityAt: now() });
        this.updated(terminal);
      },
    });
    this.sessions.set(terminalId, { terminal, output, safeOutput, pty, closing: false, flush });
    this.updated(terminal);
    return { ...terminal };
  }
  private updated(terminal: TerminalDescriptor) { this.bus.emit({ type: "terminal-updated", terminal: { ...terminal } }); }
  private session(id: string) {
    const session = this.sessions.get(id);
    if (!session) throw httpError(404, "Terminal not found");
    return session;
  }
  private running(id: string) {
    const session = this.session(id);
    if (session.terminal.status === "exited" || session.closing) throw httpError(409, "Terminal closed");
    return session;
  }
  list() { return Array.from(this.sessions.values(), entry => ({ ...entry.terminal })); }
  get(id: string) { return { ...this.session(id).terminal }; }
  flush(id: string) { this.session(id).flush(); }
  readOutput(id: string, { maxChars = 16000, stripAnsi = true, redact = true, afterByte }: {maxChars?:number;stripAnsi?:boolean;redact?:boolean;afterByte?:number} = {}): TerminalOutputResponse {
    const { output, safeOutput } = this.session(id);
    const view = redact
      ? safeOutput.read()
      : { text: output.read(), end: output.totalBytes, truncated: output.truncated };
    const bytes = Buffer.from(view.text);
    const first = view.end - bytes.length;
    const reset = afterByte !== undefined && (afterByte < first || afterByte > view.end);
    let index = afterByte === undefined || reset ? 0 : afterByte-first;
    while ((bytes[index] & 0xc0) === 0x80) index++;
    const text = bytes.toString("utf8",index);
    const start = Math.max(0, text.length - Math.max(0, Math.floor(maxChars)));
    const skip = /[\uDC00-\uDFFF]/.test(text.charAt(start)) ? 1 : 0;
    const tail = text.slice(start + skip);
    return {
      terminal: this.get(id),
      output: stripAnsi ? stripVTControlCharacters(tail) : tail,
      cursor: view.end,
      startByte: view.end - Buffer.byteLength(tail),
      endByte: view.end,
      reset: reset || (afterByte !== undefined && start > 0),
      totalBytes: view.end,
      truncated: reset || start > 0 || (afterByte === undefined && view.truncated),
    };
  }
  writeInput(id: string, data: string) { this.running(id).pty.write(data); }
  resize(id: string, cols: number, rows: number) {
    const { terminal, pty } = this.running(id);
    TerminalResizeRequest.parse({ cols, rows });
    pty.resize(cols, rows);
    Object.assign(terminal, { cols, rows, lastActivityAt: now() });
    this.updated(terminal);
    return { ...terminal };
  }
  async close(id: string) {
    const session = this.session(id);
    session.closing = true;
    await session.pty.kill();
    session.flush();
    if (this.sessions.delete(id)) this.bus.emit({ type: "terminal-deleted", terminalId: id });
  }
  async dispose() {
    this.disposed = true;
    await Promise.all(Array.from(this.sessions.keys(), id => this.close(id)));
  }
}
