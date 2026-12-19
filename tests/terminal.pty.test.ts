import * as driver from "../src/kernel/ptyDriver";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IndexDb } from "../src/kernel/db";
import { EventBus } from "../src/kernel/eventBus";
import { TerminalManager } from "../src/kernel/terminalManager";

describe.skipIf(process.platform === "win32")("terminal PTY", () => {
  let dir: string, db: IndexDb, manager: TerminalManager, projectId: string;
  const events = vi.fn();
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-pty-"));
    db = new IndexDb(dir);
    projectId = db.createProject("local", "test", dir).projectId;
    manager = new TerminalManager(db, new EventBus(events), () => ({ SHELL: "/bin/sh", PTY_TEST: "injected" }));
  });
  afterEach(async () => {
    await manager.dispose();
    db.sql.close();
    fs.rmSync(dir, { recursive: true, force: true });
    events.mockClear();
  });

  it.each(["darwin", "linux"])("selects interactive shell flags on %s", platform => {
    const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
    const spawn = vi.spyOn(driver, "spawnPty").mockImplementation(() => { throw Error("captured"); });
    try {
      Object.defineProperty(process, "platform", { ...descriptor, value: platform });
      expect(() => manager.create({ projectId })).toThrow("captured");
      expect(spawn.mock.calls[0][0].args).toEqual(platform === "darwin" ? ["-l", "-i"] : ["-i"]);
    } finally { Object.defineProperty(process, "platform", descriptor); spawn.mockRestore(); }
  });

  it("uses a controlling terminal, supports resizing, Ctrl-C and ANSI snapshots", async () => {
    const { terminalId: id } = manager.create({ projectId, cols: 91, rows: 31 });
    const raw = () => manager.readOutput(id, { stripAnsi: false }).output;
    manager.writeInput(id, "stty size; printf '\\033[31m%s\\033[0m\\n' \"$PTY_TEST\"\n");
    await vi.waitFor(() => expect(raw()).toContain("\x1b[31minjected\x1b[0m"));
    expect(raw()).toContain("stty size;");
    expect(raw()).toContain("31 91");
    expect(manager.readOutput(id).output).not.toContain("\x1b");
    manager.resize(id, 99, 32);
    manager.writeInput(id, "stty size; sleep 90\n");
    await vi.waitFor(() => expect(raw()).toContain("32 99"));
    manager.writeInput(id, "\x03");
    manager.writeInput(id, "exit 7\n");
    await vi.waitFor(() => expect(manager.get(id)).toMatchObject({ status: "exited", exitCode: 7, cols: 99 }));
    expect(() => manager.writeInput(id, "x")).toThrow(expect.objectContaining({ status: 409 }));
    expect(() => manager.resize(id, 80, 24)).toThrow(expect.objectContaining({ status: 409 }));
    expect(events).toHaveBeenCalledWith(expect.objectContaining({ event: expect.objectContaining({ type: "terminal-output" }) }));
  });

  it.each(["close", "dispose"] as const)("reaps the shell and its background job on %s", async action => {
    const { terminalId: id } = manager.create({ projectId });
    manager.writeInput(id, "sleep 90 & echo $$ $! > pids\n");
    const file = path.join(dir, "pids");
    await vi.waitFor(() => expect(fs.existsSync(file)).toBe(true));
    const pids = fs.readFileSync(file, "utf8").trim().split(" ").map(Number);
    expect(pids).toHaveLength(2);
    if (action === "close") await manager.close(id);
    else await manager.dispose();
    for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
    expect(manager.list()).toEqual([]);
  });

  it("tracks repeated lines through ring eviction with an independent cursor", async()=>{
    const {terminalId:id}=manager.create({projectId});
    manager.writeInput(id,"yes repeated | head -n 40000; printf 'marker1\\n'\n");
    await vi.waitFor(()=>expect(manager.readOutput(id).output).toContain("repeated\r\nmarker1"),{timeout:8000});
    const full=manager.readOutput(id);
    manager.writeInput(id,"printf 'repeated\\nmarker2\\n'\n");
    await vi.waitFor(()=>expect(manager.readOutput(id,{afterByte:full.cursor}).output).toContain("repeated\r\nmarker2"));
    const next=manager.readOutput(id,{afterByte:full.cursor});
    expect(next).toMatchObject({startByte:full.cursor,reset:false,truncated:false});
    expect(manager.readOutput(id,{afterByte:next.cursor}).output).toBe("");
    expect(manager.readOutput(id,{afterByte:0})).toMatchObject({reset:true,truncated:true});
  });
  it("caps retained bytes while keeping the latest output and cumulative count", async () => {
    const { terminalId: id } = manager.create({ projectId });
    manager.writeInput(id, "head -c 300000 /dev/zero | tr '\\000' x; exit\n");
    await vi.waitFor(() => expect(manager.get(id).status).toBe("exited"));
    const snapshot = manager.readOutput(id, { maxChars: 500000 });
    expect(snapshot.totalBytes).toBeGreaterThanOrEqual(300000);
    expect(snapshot.truncated).toBe(true);
    expect(snapshot.output.length).toBeLessThanOrEqual(256 * 1024);
    expect(manager.readOutput(id, { maxChars: 10 }).output).toHaveLength(10);
  });

  it.each([265, 320])("翻环后旧 UTF-8 游标必须 reset（%i KB）", (kilobytes) => {
    const spawn = vi.spyOn(driver, "spawnPty").mockReturnValue({
      pid: undefined, write: () => true, resize: () => true, kill: async () => {},
    });
    try {
      const { terminalId } = manager.create({ projectId });
      const { onData } = spawn.mock.calls[0][0];
      onData("汉".repeat(100000));
      const previous = manager.readOutput(terminalId, { maxChars: 300000 }).cursor;
      expect(previous).toBe(300000);
      if (previous === undefined) throw Error("缺少初始游标");
      onData("汉".repeat(180000));
      onData("\n" + ("a".repeat(999) + "\n").repeat(kilobytes));
      const snapshot = manager.readOutput(terminalId, { afterByte: previous, maxChars: 300000 });
      expect(snapshot).toMatchObject({ reset: true, truncated: true });
      expect(snapshot.startByte).toBeGreaterThan(previous);
      expect(snapshot.endByte).toBeGreaterThan(previous);
      expect(manager.readOutput(terminalId, { afterByte: snapshot.cursor })).toMatchObject({
        endByte: snapshot.endByte, output: "", reset: false,
      });
    } finally {
      spawn.mockRestore();
    }
  });
});
