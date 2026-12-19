import { TerminalManager } from "../src/kernel/terminalManager";
import { AcpEngine } from "../src/kernel/acpEngine";
import { BotManager } from "../src/kernel/botManager";
import { ToolboxManager } from "../src/kernel/toolbox";
import http from "node:http";
import { gunzipSync } from "node:zlib";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { startKernel } from "../src/kernel/server";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { expect, test, vi } from "vitest";
import { fixture, type Fixture } from "./kernelFixture";
import { RemoteSocketCoordinator } from "../src/shared/remoteClient";
import { RemoteSocketReconnectPolicy } from "../src/shared/socketPolicy";
import { KernelSnapshot, WsServerMessage } from "../src/shared/protocol";
import { startTcpBridge } from "../src/bridge/winWslBridge";

async function connect(f: Fixture, epoch: string, seq: number) {
  const ws = await f.client.openSocket(epoch, seq, new AbortController().signal);
  const frames: WsServerMessage[] = [];
  ws.onmessage = (e) => frames.push(WsServerMessage.parse(JSON.parse(String(e.data))));
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = reject;
  });
  return {
    ws,
    frames,
    close: () =>
      new Promise<void>((r) => {
        ws.onclose = () => r();
        ws.close();
      }),
  };
}
function rawGet(url: string, token: string, acceptEncoding?: string) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
    const req = http.get(url, {
      headers: {
        authorization: `Bearer ${token}`,
        ...(acceptEncoding ? { "accept-encoding": acceptEncoding } : {}),
      },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({
        status: res.statusCode ?? 0,
        headers: res.headers,
        body: Buffer.concat(chunks),
      }));
      res.on("error", reject);
    });
    req.on("error", reject);
  });
}
test.each([
  { count: 3, size: 512 },
  { count: 6, size: 4 },
])("deterministic offline recovery with ring size $size", async ({ count, size }) => {
  const f = await fixture({ eventRingSize: size }),
    initial = await f.client.snapshot();
  const online = await connect(f, initial.epoch, 0);
  const project = await f.project();
  await expect.poll(() => online.frames).toMatchObject([{ type: "event", seq: 1 },{type:"event",seq:2,event:{type:"audit-recorded"}}]);
  await online.close();
  const { threadId: id } = await f.client.createThread({
    entryId: "mock",
    projectId: project.projectId,
  });
  for (let i = 0; i < count; i++) {
    await f.message(id, "offline " + i);
    await f.done(id);
  }
  const last = (await f.client.health()).seq,
    replay = await connect(f, initial.epoch, 1);
  try {
    if (size === 4) {
      await expect
        .poll(() => replay.frames)
        .toEqual([{ type: "resync-required", epoch: initial.epoch, seq: last }]);
      const snap = await f.client.snapshot();
      expect(snap.seq).toBe(last);
      expect(snap.threads).toMatchObject([{ threadId: id, status: "idle" }]);
      expect((await f.client.getThreadDetail(id)).items.filter((i) => i.type === "user")).toHaveLength(
        count,
      );
    } else {
      await expect.poll(() => replay.frames.length).toBe(last - 1);
      expect(replay.frames.map((m) => (m.type === "event" ? m.seq : null))).toEqual(
        Array.from({ length: last - 1 }, (_, i) => i + 2),
      );
    }
  } finally {
    await replay.close();
  }
});
test("gzip negotiates for ordinary and cached snapshot JSON after redaction, and honors refusal", async () => {
  const token = randomUUID();
  const f = await fixture({ authToken: token });
  const project = await f.project();
  const thread = await f.client.createThread({ projectId: project.projectId, entryId: "mock" });
  await f.message(thread.threadId, "payload ".repeat(1200));
  await f.done(thread.threadId);

  for (const route of [`/api/threads/${thread.threadId}`, "/api/snapshot"]) {
    const compressed = await rawGet(f.url + route, token, "gzip, br");
    expect(compressed.status).toBe(200);
    expect(compressed.headers["content-encoding"]).toBe("gzip");
    const decoded = gunzipSync(compressed.body).toString("utf8");
    expect(() => JSON.parse(decoded)).not.toThrow();
    if (route === "/api/snapshot") {
      expect(JSON.parse(decoded).threads).toContainEqual(expect.objectContaining({ threadId: thread.threadId }));
    } else {
      expect(JSON.parse(decoded).thread.threadId).toBe(thread.threadId);
    }
  }

  for (const acceptEncoding of ["gzip;q=0, identity;q=1", "br"]) {
    const response = await rawGet(f.url + `/api/threads/${thread.threadId}`, token, acceptEncoding);
    expect(response.status).toBe(200);
    expect(response.headers["content-encoding"]).toBeUndefined();
    expect(() => JSON.parse(response.body.toString("utf8"))).not.toThrow();
  }
});
test("epoch reset and durable request idempotency across disconnect and restart", async () => {
  const f = await fixture(),
    { threadId: id } = await f.thread(),
    epoch = (await f.client.health()).epoch;
  const ws = await connect(f, epoch, 0),
    request = randomUUID();
  const first = await f.message(id, "once", request);
  await ws.close();
  const check = async () =>
    expect(await f.message(id, "duplicate", request)).toEqual({ ...first, deduplicated: true });
  await check();
  await f.done(id);
  const seq = (await f.client.health()).seq;
  await f.restart();
  const next = await connect(f, epoch, seq);
  try {
    await expect.poll(() => next.frames[0]?.type).toBe("resync-required");
    const snap = await f.client.snapshot();
    expect(next.frames[0]).toMatchObject({ epoch: snap.epoch, seq: snap.seq });
    expect(snap.epoch).not.toBe(epoch);
    expect(snap.threads).toMatchObject([{ threadId: id, status: "idle" }]);
    await check();
    expect((await f.client.getThreadDetail(id)).items.filter((i) => i.type === "user")).toHaveLength(1);
    expect(f.calls().filter((m) => m.method === "session/prompt")).toHaveLength(1);
  } finally {
    await next.close();
  }
});
test("revoke closes all token sockets and stops coordinator retries", async () => {
  const f = await fixture(),
    states: string[] = [];
  const coordinator = new RemoteSocketCoordinator(f.client, {
    onSnapshot() {},
    onEvent() {},
    onStatusChange: (s) => states.push(s),
  });
  coordinator.start();
  try {
    await expect.poll(() => states.at(-1)).toBe("online");
    const stream = await connect(f, "", 0);
    const close = new Promise<CloseEvent>((r) => (stream.ws.onclose = r));
    await f.client.revokeToken();
    expect(await close).toMatchObject({ code: 1008, reason: "revoked" });
    await expect.poll(() => states.at(-1)).toBe("unauthorized");
    await expect(f.client.openSocket("", 0, new AbortController().signal)).rejects.toMatchObject({
      status: 401,
    });
  } finally {
    coordinator.dispose();
  }
});
test("60 consecutive default reconnects observe Poracode full-jitter 1–20 second contract", () => {
  const policy = new RemoteSocketReconnectPolicy();
  const delays = Array.from({ length: 60 }, () => policy.nextDelay());
  expect(delays[0]).toBeGreaterThanOrEqual(500);
  expect(Math.min(...delays.slice(1))).toBeGreaterThanOrEqual(1000);
  expect(Math.max(...delays)).toBeLessThanOrEqual(20000);
});
test("a slow initial snapshot reconnects without refetching it, and disposal cancels later retries", async () => {
  vi.useFakeTimers();
  const snapshot = KernelSnapshot.parse({
    epoch: "slow-fixture", seq: 9,
    machine: { machineId: "fixture", displayName: "Fixture", hostname: "fixture", osKind: "linux" },
    entries: [], projects: [], threads: [], pendingApprovals: [], touchedFilesByThread: {},
  });
  const states: string[] = [];
  const snapshots: unknown[] = [];
  const sockets: Array<{ readyState: number; onopen?: (() => void) | null; onclose?: ((event: CloseEvent) => void) | null }> = [];
  const client = {
    snapshot: vi.fn((_signal?: AbortSignal) => new Promise<typeof snapshot>((resolve) => {
      setTimeout(() => resolve(snapshot), 16000);
    })),
    openSocket: vi.fn(async () => {
      const socket = {
        readyState: 0,
        onopen: null as (() => void) | null,
        onclose: null as ((event: CloseEvent) => void) | null,
        close() {},
        send() {},
      };
      sockets.push(socket);
      setTimeout(() => { socket.readyState = 1; socket.onopen?.(); }, 0);
      return socket as unknown as WebSocket;
    }),
  };
  const coordinator = new RemoteSocketCoordinator(client, {
    onSnapshot: (value) => snapshots.push(value),
    onEvent() {},
    onStatusChange: (state) => states.push(state),
  });
  const random = vi.spyOn(Math, "random").mockReturnValue(0);
  try {
    coordinator.start();
    await vi.advanceTimersByTimeAsync(16000);
    await vi.advanceTimersByTimeAsync(1);
    expect(client.snapshot).toHaveBeenCalledTimes(1);
    expect(snapshots).toEqual([snapshot]);
    expect(states.at(-1)).toBe("online");

    sockets[0].onclose?.({ code: 1006, reason: "link interrupted" } as CloseEvent);
    await vi.advanceTimersByTimeAsync(1000);
    expect(client.openSocket).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(states.at(-1)).toBe("online");
    expect(client.snapshot).toHaveBeenCalledTimes(1);

    coordinator.dispose();
    await vi.advanceTimersByTimeAsync(60000);
    expect(client.openSocket).toHaveBeenCalledTimes(2);
  } finally {
    coordinator.dispose();
    random.mockRestore();
    vi.useRealTimers();
  }
});
test("TCP bridge forwards HTTP and WS upgrades", async () => {
  const f = await fixture();
  const bridge = await startTcpBridge({ listenPort: 0, targetPort: Number(new URL(f.url).port) });
  try {
    const origin = "http://127.0.0.1:" + bridge.port;
    expect(await (await fetch(origin + "/api/health")).json()).toMatchObject({ ok: true });
    const direct = await f.client.request("/api/ws-ticket", z.object({ ticket: z.string() }), {
      method: "POST",
    });
    const ws = new WebSocket(origin.replace("http:", "ws:") + "/ws?ticket=" + direct.ticket);
    await new Promise<void>((r) => (ws.onopen = () => r()));
    const pong = new Promise((r) => (ws.onmessage = (e) => r(JSON.parse(String(e.data)))));
    ws.send(JSON.stringify({ type: "ping", id: "bridge" }));
    expect(await pong).toEqual({ type: "pong", id: "bridge" });
    const closed = new Promise((r) => (ws.onclose = r));
    ws.close();
    await closed;
  } finally {
    await bridge.dispose();
  }
});

test("exclusive ownership, eight-table index and interrupted transcript recovery", async () => {
  const f = await fixture();
  await expect(startKernel({ dataDir: f.dataDir, port: 0 })).rejects.toThrow("Kernel already running");
  const machine = (await f.client.health()).machine;
  expect(fs.statSync(f.dataDir).mode & 0o777).toBe(0o700);
  expect(fs.statSync(path.join(f.dataDir, "auth.json")).mode & 0o777).toBe(0o600);
  const project = await f.project(),
    ids = [];
  const sql = new DatabaseSync(path.join(f.dataDir, "kernel.sqlite"));
  try {
    expect(
      sql
        .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
        .all()
        .map((r) => r.name),
    ).toEqual(["bots", "idempotency_requests", "notifications", "projects", "schedules", "threads", "toolbox_items", "touched_files"]);
    for (const status of ["running", "waiting_approval"]) {
      const { threadId: id } = await f.client.createThread({
        entryId: "mock",
        projectId: project.projectId,
      });
      ids.push(id);
      sql
        .prepare("UPDATE threads SET status=?,acp_session_id=? WHERE thread_id=?")
        .run(status, "old-session", id);
      fs.writeFileSync(
        path.join(f.dataDir, "threads", id + ".jsonl"),
        JSON.stringify({
          threadId: id,
          type: "user",
          text: "old",
          itemId: randomUUID(),
          createdAt: new Date().toISOString(),
        }) + '\n{"type":',
      );
    }
  } finally {
    sql.close();
  }
  await f.restart(() => {
    const lock = path.join(f.dataDir, "kernel.lock");
    expect(fs.existsSync(lock)).toBe(false);
    fs.writeFileSync(lock, JSON.stringify({ pid: 2147483647 }));
  });
  const snapshot = await f.client.snapshot();
  expect(snapshot.machine).toEqual(machine);
  for (const id of ids) {
    const d = await f.client.getThreadDetail(id);
    expect(d.thread).toMatchObject({ status: "error", acpSessionId: "old-session" });
    expect(d.items).toMatchObject([{ text: "old" }, {type: "system_error", message: expect.stringContaining("已中断")}]);
    await f.message(id, "new");
    expect((await f.done(id)).items.filter((i) => i.type === "user").map((i) => i.text)).toEqual([
      "old",
      "new",
    ]);
  }
});

test("deleting a project closes its terminals, removes schedules and detaches tools across live clients", async () => {
  const f = await fixture();
  const p = await f.project(), projectId = p.projectId;
  const alias = path.join(f.root,"alias");
  fs.symlinkSync(f.root,alias,"dir");
  expect(await f.client.createProject({name:"alias", cwd:alias})).toEqual(p);
  const schedule = {projectId, name:"task", cron:"@daily", enabled:false, prompt:"test", entryId:"mock"};
  const tool = {projectId, name:"echo", kind:"oneshot" as const, command:"echo ok", cwd:f.root};
  const s = await f.client.createSchedule(schedule), t = await f.client.createTool(tool);
  const running = await f.client.createTerminal({projectId}), exited = await f.client.createTerminal({projectId});
  await f.client.sendTerminalInput(exited.terminalId,{data:"exit\n"});
  await expect.poll(async () => (await f.client.listTerminals()).find(t => t.terminalId === exited.terminalId)?.status).toBe("exited");
  const snap = await f.client.snapshot(), ws = await connect(f,snap.epoch,snap.seq);
  const close = TerminalManager.prototype.close;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const blocked = vi.spyOn(TerminalManager.prototype,"close").mockImplementation(async function(this:TerminalManager,id) {
    await gate;
    return close.call(this,id);
  });
  const deletion = f.client.deleteProject(projectId);
  try {
    await expect.poll(() => blocked.mock.calls.length).toBe(2);
    for (const create of [() => f.client.createSchedule(schedule), () => f.client.createTool(tool),
      () => f.client.createTerminal({projectId}), () => f.client.updateTool(t.toolId,{projectId})])
      await expect(create()).rejects.toMatchObject({status:409});
    release();
    await deletion;
    const after = await f.client.snapshot();
    expect(after.schedules).toEqual([]);
    expect(after.terminals).toEqual([]);
    expect(after.tools).toMatchObject([{toolId:t.toolId,projectId:null}]);
    await expect.poll(() => ws.frames.filter(f => f.type === "event").map(f => f.event)).toEqual(expect.arrayContaining([
      {type:"schedule-deleted", scheduleId:s.scheduleId}, {type:"tool-updated",tool:after.tools[0]},
      {type:"terminal-deleted",terminalId:running.terminalId}, {type:"terminal-deleted",terminalId:exited.terminalId}
    ]));
  } finally { release(); await deletion; blocked.mockRestore(); await ws.close(); }
});

test("shutdown cancels the engine before draining bot locks and disposing terminal and tool processes", async () => {
  const f = await fixture();
  const engine = vi.spyOn(AcpEngine.prototype,"dispose");
  const bots = vi.spyOn(BotManager.prototype,"dispose");
  const terminals = vi.spyOn(TerminalManager.prototype,"dispose");
  const toolbox = vi.spyOn(ToolboxManager.prototype,"dispose");
  try {
    await f.dispose();
    expect(engine).toHaveBeenCalledBefore(bots);
    expect(bots).toHaveBeenCalledBefore(terminals);
    expect(bots).toHaveBeenCalledBefore(toolbox);
  } finally { vi.restoreAllMocks(); }
});
