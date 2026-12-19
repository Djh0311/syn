import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IndexDb } from "../src/kernel/db";
import { EventBus } from "../src/kernel/eventBus";
import { ModuleRegistry } from "../src/kernel/moduleRegistry";
import { ToolboxManager, validateToolCommand } from "../src/kernel/toolbox";

describe.skipIf(process.platform === "win32")("toolbox", () => {
  let dir: string, db: IndexDb, manager: ToolboxManager, registry: ModuleRegistry;
  const events = vi.fn();
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-tools-"));
    db = new IndexDb(dir);
    registry = new ModuleRegistry();
    manager = new ToolboxManager(db, new EventBus(events), dir, registry);
  });
  afterEach(async () => {
    await manager.dispose();
    db.sql.close();
    fs.rmSync(dir, { recursive: true, force: true });
    events.mockClear();
  });
  const create = (command: string, kind: "daemon" | "oneshot" = "oneshot") =>
    manager.create({ name: "test", cwd: dir, command, kind }).toolId;

  it("validates personal commands on create, update and launch", () => {
    // P14: read-only operational queries are legitimate personal toolbox commands.
    for (const command of ["docker ps", "systemctl --user status", "launchctl list", "wsl.exe -l -v"])
      expect(() => validateToolCommand(command)).not.toThrow();
    // Every Poracode host kill variant is rejected with 403, even on direct manager calls.
    for (const command of [
      "taskkill /IM poracode.exe",
      "taskkill /f /im Poracode.exe",
      "cmd.exe /c taskkill /f /im poracode.exe",
      "wsl.exe -e taskkill /im poracode.exe",
      "Stop-Process -Name Poracode",
      "wmic process where name='Poracode.exe' delete",
      "task^kill /im poracode.exe",
      "pkill winWslBridge",
    ])
      expect(() => create(command)).toThrow(expect.objectContaining({ status: 403 }));
    expect(() => validateToolCommand("python my-docker-notes.py")).not.toThrow();
    const id = create("true");
    expect(() => manager.update(id, { command: "taskkill /im poracode.exe" })).toThrow(expect.objectContaining({ status: 403 }));
    db.updateTool(id, { command: "taskkill /im poracode.exe" });
    expect(() => manager.run(id)).toThrow(expect.objectContaining({ status: 403 }));
  });

  it("settles oneshots, publishes both streams and reloads the persisted tail", async () => {
    const id = create("seq 1 410; printf 'last' >&2; exit 3");
    expect(registry.listCommands()).toHaveLength(4);
    expect(registry.invokeCommand("toolbox.list")).toEqual(manager.list());
    expect(() => registry.invokeCommand("missing")).toThrow(expect.objectContaining({ status: 404 }));
    expect(registry.invokeCommand("toolbox.run", { toolId: id })).toMatchObject({ status: "running" });
    await vi.waitFor(() => expect(manager.get(id)).toMatchObject({ status: "error", lastExitCode: 3,
      errorMessage: expect.stringContaining("3"), lastDurationMs: expect.any(Number) }));
    const logs = manager.readLogs(id);
    expect(logs.truncated).toBe(true);
    expect(logs.lines).toHaveLength(400);
    expect(logs.lines).toContain("last");
    expect(events).toHaveBeenCalledWith(expect.objectContaining({ event: { type: "tool-log", toolId: id, line: "410" } }));
    await manager.dispose();
    expect(registry.listCommands()).toEqual([]);
    manager = new ToolboxManager(db, new EventBus(events), dir, registry);
    expect(manager.readLogs(id)).toEqual(logs);
    manager.update(id, { command: "true" });
    manager.run(id);
    await vi.waitFor(() => expect(manager.get(id)).toMatchObject({ status: "stopped", lastExitCode: 0 }));
    await manager.delete(id);
    expect(manager.list()).toEqual([]);
  });

  it("bounds the log file and preserves its latest 400 lines across reopen", async () => {
    const id = create(`awk 'BEGIN {for (i=1; i<=2500; i++) printf "%d %01024d\\n", i, 0}'`);
    manager.run(id);
    await vi.waitFor(() => expect(manager.get(id).status).toBe("stopped"), { timeout: 5000 });
    const directory = path.join(dir, "toolbox-logs");
    expect(fs.statSync(directory).mode & 0o777).toBe(0o700);
    const size = fs.statSync(path.join(directory, id + ".log")).size;
    expect(size).toBeLessThanOrEqual(2 * 1024 * 1024);
    const logs = manager.readLogs(id);
    expect(logs.lines[0]).toMatch(/^2101 /);
    expect(logs.lines.at(-1)).toMatch(/^2500 /);
    await manager.dispose();
    manager = new ToolboxManager(db, new EventBus(events), dir, registry);
    expect(manager.readLogs(id)).toEqual(logs);
  });

  it.each(["stop", "dispose"])("reaps daemon and child on %s", async action => {
    const id = create("sleep 90 & echo $$ $! > pids; wait", "daemon");
    registry.invokeCommand("toolbox.start", { toolId: id });
    expect(() => manager.start(id)).toThrow(expect.objectContaining({ status: 409 }));
    expect(() => manager.update(id, { command: "true" })).toThrow(expect.objectContaining({ status: 409 }));
    const file = path.join(dir, "pids");
    await vi.waitFor(() => expect(fs.existsSync(file)).toBe(true));
    const pids = fs.readFileSync(file, "utf8").trim().split(" ").map(Number);
    if (action === "stop") await registry.invokeCommand("toolbox.stop", { toolId: id });
    else await manager.dispose();
    expect(manager.get(id).status).toBe("stopped");
    for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
  });
});
it("flushes pending tool logs before snapshot cursor capture",async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'syn-log-cursor-')),db=new IndexDb(dir),bus=new EventBus(()=>{}),manager=new ToolboxManager(db,bus,dir,new ModuleRegistry());
  try{
    const tool=manager.create({name:'fixture',cwd:dir,command:'true',kind:'oneshot'});
    (manager as any).append(tool.toolId,['abc'],'stdout');const before=bus.seq;
    manager.flush(tool.toolId);expect(manager.readLogs(tool.toolId).lines).toEqual(['abc']);const cursor=bus.seq;expect(cursor).toBeGreaterThan(before);manager.flush(tool.toolId);expect(bus.seq).toBe(cursor);
  }finally{await manager.dispose();db.sql.close();fs.rmSync(dir,{recursive:true,force:true});}
});

it("blocks Windows full-path and chained Poracode host kill commands with 403", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-toolbox-host-"));
  const db = new IndexDb(dir), bus = new EventBus(() => {}), manager = new ToolboxManager(db, bus, dir, new ModuleRegistry());
  try {
    for (const cmd of [
      "C:\\Windows\\System32\\taskkill.exe /F /IM Poracode.exe",
      "Stop-Process -Path C:\\App\\Poracode.exe",
      "launchctl list; taskkill /f /im Poracode.exe",
      "wsl -l && taskkill /im poracode.exe",
    ]) {
      expect(() => manager.create({ name: "bad", cwd: dir, command: cmd, kind: "oneshot" }), cmd).toThrow(
        expect.objectContaining({ status: 403 }),
      );
    }
    expect(() => manager.create({ name: "ok", cwd: dir, command: "tasklist | findstr poracode", kind: "oneshot" })).not.toThrow();
  } finally {
    void manager.dispose();
    db.sql.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
