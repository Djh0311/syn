import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { runIncrementalBackup } from "../src/kernel/backup";
vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});
import { NotificationOutbox } from "../src/kernel/notificationOutbox";
import { SettingsManager } from "../src/kernel/settingsManager";
import { McpRegistry } from "../src/kernel/mcpRegistry";
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "m52b-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
it("replays retained notifications after durable acknowledgements", () => {
  const out = new NotificationOutbox(dir, 2);
  const input = {
    eventType: "ok",
    source: "test",
    title: "first",
    body: "token=sampleValue",
    level: "info",
    payload: { password: "sampleValue" },
    dedupeKey: "1",
  };
  const first = out.append(input);
  expect(out.append(input)).toEqual(first);
  expect(JSON.stringify(first)).not.toContain("sampleValue");
  out.ack("ui", 1);
  out.append({ ...input, dedupeKey: "2" });
  const next = new NotificationOutbox(dir, 2);
  expect(next.append({ ...input, dedupeKey: "3", eventType: "end" }).cursor).toBe(3);
  expect(next.replay({ consumerId: "ui", limit: 1 })).toMatchObject({
    entries: [{ cursor: 2 }],
    nextCursor: 2,
    latestCursor: 3,
    hasMore: true,
  });
  expect(next.replay({ eventTypes: ["end"] }).entries.map((e) => e.cursor)).toEqual([3]);
  expect(next.ack("ui", 0).ackedCursor).toBe(1);
});
it("filters settings recursively, rejects unsafe patches and restores only at the matching revision", () => {
  const file = join(dir, "settings.json"),
    manager = new SettingsManager(dir);
  writeFileSync(
    file,
    JSON.stringify({
      theme: "light",
      legacy: [{ api_key: "sampleValue", note: "copy sampleValue" }],
      auth: "sampleValue",
    }),
  );
  expect(manager.read()).toEqual({ theme: "light", legacy: [{ note: "copy [REDACTED]" }] });
  for (const patch of [
    { token: "x" },
    { unknown: true },
    { notifications: { password: "x" } },
    { theme: "other" },
  ])
    expect(() => manager.update(patch)).toThrow();
  for (const kbDir of [
    "/tmp/.ssh",
    "/tmp/.aws",
    "/tmp/.gnupg",
  ])
    expect(() => manager.update({ kbDir })).toThrow();
  const changed = manager.update({ theme: "dark" });
  expect(changed.after.theme).toBe("dark");
  expect(readFileSync(join(dir, "modules/settings", changed.snapshotId + ".json"), "utf8")).not.toContain(
    "sampleValue",
  );
  expect(manager.restore(changed).theme).toBe("light");
  expect(JSON.parse(readFileSync(file, "utf8")).auth).toBe("sampleValue");
  const second = manager.update({ theme: "system" });
  writeFileSync(file, '{"theme":"dark"}');
  expect(() => manager.restore(second.snapshotId)).toThrow("changed");
});
it("seals MCP secrets, restores sealed trash, and probes with saved values only in memory", async () => {
  vi.stubEnv("SYN_PRIVATE_TOKEN","host-only");
  vi.stubEnv("XDG_ACCESS_KEY","host-only");
  const registry = new McpRegistry(dir),
    script = join(dir, "fixture.cjs"),
    file = join(dir, "modules/mcp/connections.json");
  writeFileSync(
    script,
    `
const lines=require("node:readline").createInterface({input:process.stdin});
console.log("starting fixture");
let initialized=false;
lines.on("line",line=>{
  const m=JSON.parse(line);
  if(m.method==="notifications/initialized"){initialized=true;return;}
  const result=m.method==="initialize"?{serverInfo:{name:"fixture"}}:
    initialized && process.env.HOME && !process.env.SYN_PRIVATE_TOKEN && !process.env.XDG_ACCESS_KEY && process.env.CUSTOM==="sampleValue" && process.argv[3]==="fixtureArgument"?{tools:[{name:"echo",description:process.env.CUSTOM}]}:{};
  console.log(JSON.stringify({jsonrpc:"2.0",id:m.id,result}));
});`,
  );
  const input = {
    name: "fixture",
    transport: {
      type: "stdio",
      command: process.execPath,
      args: [script, "--token", "fixtureArgument"],
      env: { CUSTOM: "sampleValue" },
    },
  };
  const probe = await registry.probeMcpConnection(input);
  expect(probe).toMatchObject({
    ok: true,
    tools: [{ name: "echo", description: "sampleValue" }],
  });
  expect(existsSync(file)).toBe(false);
  const saved = registry.create(input);
  expect(() => registry.create(input)).toThrow("Duplicate");
  expect(registry.get(saved.id)).toEqual(saved);
  expect(saved.transport).toMatchObject({ args: [script, "--token", "fixtureArgument"] });
  registry.update(saved.id, { name: "renamed", transport: saved.transport });
  registry.update(saved.id, { name: "again" });
  const bytes = readFileSync(file, "utf8");
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(bytes).not.toContain("sampleValue");
  expect(await registry.probeMcpConnection({ transport: saved.transport }, saved.id)).toMatchObject({
    ok: true,
    tools: [{ name: "echo" }],
  });
  expect(readFileSync(file, "utf8")).toBe(bytes);
  const trash = registry.delete(saved.id);
  expect(JSON.stringify(trash)).not.toContain("sampleValue");
  expect(registry.list()).toEqual([]);
  expect(new McpRegistry(dir).restoreFromTrash(trash).transport).toEqual(saved.transport);
  const http = registry.create({
    name: "http",
    transport: {
      type: "http",
      url: "https://example.com",
      headers: { Custom: "sampleValue" },
    },
  });
  expect(http.transport).toMatchObject({ headers: { Custom: "[REDACTED]" } });
  expect(readFileSync(file, "utf8")).not.toContain("sampleValue");
});
it("kills a timed-out local probe and its child process group", async () => {
  const registry = new McpRegistry(dir),
    script = join(dir, "hang.cjs"),
    pids = join(dir, "pids");
  writeFileSync(
    script,
    `const c=require("node:child_process").spawn(process.execPath,["-e","setInterval(()=>{},10000)"],{stdio:"ignore",detached:true});
require("node:fs").writeFileSync(process.argv[2],JSON.stringify([process.pid,c.pid]));setInterval(()=>{},10000);`,
  );
  const result = await registry.probeMcpConnection({
    name: "hung",
    timeoutMs: 1000,
    transport: {
      type: "stdio",
      command: process.execPath,
      args: [script, pids],
    },
  });
  expect(result).toMatchObject({ ok: false, error: "MCP probe timed out" });
  for (const pid of JSON.parse(readFileSync(pids, "utf8"))) {
    let alive = true;
    try {
      process.kill(pid, 0);
      if (process.platform === "linux") alive = !/\) Z /.test(readFileSync("/proc/" + pid + "/stat", "utf8"));
    } catch (error) {
      if (!["ESRCH", "ENOENT"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      alive = false;
    }
    expect(alive).toBe(false);
  }
  expect(existsSync(join(dir, "modules/mcp/connections.json"))).toBe(false);
});
it("rejects embedded URL credentials and invalid protocols before probing", async () => {
  const registry = new McpRegistry(dir);
  await expect(
    registry.probeMcpConnection({
      name: "embedded-auth",
      transport: { type: "http", url: "http://user:pass@localhost/mcp" },
    }),
  ).rejects.toMatchObject({
    statusCode: 400,
  });
  await expect(
    registry.probeMcpConnection({
      name: "invalid-proto",
      transport: { type: "sse", url: "ftp://example.com/mcp" },
    }),
  ).rejects.toThrow();
});

it("checks HTTP and SSE reachability without persisting the candidate or following redirects", async () => {
  const { createServer } = await import("node:http");
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(req.method + " " + req.url);
    if (req.url === "/redirect") res.writeHead(302, { location: "/other" });
    else if (req.headers.custom === "sampleValue") {
      if (req.url === "/events") {
        res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
        res.write("event: endpoint\r\ndata: /rpc\r\n\r\n");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.write(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { serverInfo: { name: "fixture" } } }));
    } else res.writeHead(401);
    res.end();
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw Error("Missing test port");
    const registry = new McpRegistry(dir);
    for (const [type, endpoint, statusCode] of [
      ["http", "/rpc", 200],
      ["sse", "/events", 200],
      ["http", "/redirect", 302],
    ] as const) {
      const result = await registry.probeMcpConnection({
        name: "remote",
        transport: {
          type,
          url: "http://127.0.0.1:" + address.port + endpoint,
          headers: { Custom: "sampleValue" },
        },
      });
      expect(result).toMatchObject({ ok: statusCode === 200, reachable: true, statusCode });
      expect(JSON.stringify(result)).not.toContain("sampleValue");
    }
    expect(requests).toEqual(["POST /rpc", "GET /events", "POST /redirect"]);
    expect(existsSync(join(dir, "modules/mcp/connections.json"))).toBe(false);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it("binds credential placeholders to the saved destination before contacting either transport", async () => {
  const registry = new McpRegistry(dir);
  const file = join(dir, "modules/mcp/connections.json");
  const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: { serverInfo: { name: "fixture" } },
      }),
    ),
  );
  try {
    const http = registry.create({
      name: "remote",
      transport: {
        type: "http",
        url: "https://fixture.invalid/rpc",
        headers: { Authorization: "Bearer fixture" },
      },
    });
    const stdio = registry.create({
      name: "local",
      transport: {
        type: "stdio",
        command: "fixture",
        args: ["--token", "original-argument"],
        cwd: dir,
        env: { CUSTOM: "fixture-value" },
      },
    });
    const bytes = readFileSync(file);
    vi.mocked(spawn).mockClear();
    for (const [saved, patch] of [
      [http, { url: "https://other.invalid/rpc" }],
      [stdio, { command: "different-fixture" }],
      [stdio, { cwd: join(dir, "other") }],
      [stdio, { args: ["changed"] }],
    ] as const) {
      const candidate = { transport: { ...saved.transport, ...patch } };
      const error = { statusCode: 400, message: "目标已改变，请重新填写凭据" };
      expect(() => registry.update(saved.id, candidate)).toThrow(expect.objectContaining(error));
      await expect(registry.probeMcpConnection(candidate, saved.id)).rejects.toMatchObject(error);
    }
    const invalid = { transport: { ...stdio.transport, args: ["[REDACTED]x"] } };
    expect(() => registry.update(stdio.id, invalid)).toThrow(
      expect.objectContaining({ statusCode: 400, message: "含已遮蔽内容，不能原样保存" }),
    );
    await expect(registry.probeMcpConnection(invalid, stdio.id)).rejects.toMatchObject({ statusCode: 400 });
    expect(readFileSync(file)).toEqual(bytes);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
    const same = await registry.probeMcpConnection(
      { transport: { ...http.transport, url: "https://FIXTURE.invalid:443/rpc" } },
      http.id,
    );
    expect(same.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: "Bearer fixture" }) }),
    );
    expect(JSON.stringify(same)).not.toContain("Bearer fixture");
  } finally {
    fetchMock.mockRestore();
  }
});

it.each([
  ["http", "", "application/json"],
  ["http", "<html>Hello</html>", "text/html"],
  [
    "http",
    JSON.stringify({ jsonrpc: "2.0", id: 2, result: { serverInfo: { name: "wrong id" } } }),
    "application/json",
  ],
  ["http", " ".repeat(65536) + "{}", "application/json"],
  ["sse", "data: hello\n\n", "text/event-stream"],
  ["sse", "event: endpoint\ndata: /rpc\n\n", "text/html"],
])("reports a reachable %s endpoint with an invalid handshake", async (type, body, contentType) => {
  const fetchMock = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(new Response(body, { headers: { "content-type": contentType } }));
  try {
    const result = await new McpRegistry(dir).probeMcpConnection({
      name: "fixture",
      transport: { type, url: "https://fixture.invalid" },
    });
    expect(result).toMatchObject({ ok: false, reachable: true, statusCode: 200 });
  } finally {
    fetchMock.mockRestore();
  }
});

it("excludes the MCP seal from backups and lists locked records after ciphertext corruption", () => {
  const registry = new McpRegistry(dir),
    seal = "modules/mcp/mcp-seal.json";
  const { id } = registry.create({
    name: "sealed",
    transport: { type: "stdio", command: "fixture", env: { CUSTOM: "value" } },
  });
  runIncrementalBackup({ dataDir: dir });
  const backup = join(dir, "backup/latest"),
    manifest = JSON.parse(readFileSync(join(backup, "manifest.json"), "utf8"));
  expect(manifest.files).toHaveProperty(["modules/mcp/connections.json"]);
  expect(manifest.files).not.toHaveProperty([seal]);
  expect(existsSync(join(backup, seal))).toBe(false);
  // A pre-upgrade incremental mirror may already have a seal entry.
  writeFileSync(join(backup, seal), "obsolete fixture");
  manifest.files[seal] = manifest.files["modules/mcp/connections.json"];
  writeFileSync(join(backup, "manifest.json"), JSON.stringify(manifest));
  runIncrementalBackup({ dataDir: dir });
  expect(existsSync(join(backup, seal))).toBe(false);
  const envelope = join(dir, "modules/mcp/connections.json");
  const rows = JSON.parse(readFileSync(envelope, "utf8"));
  rows[0].tag = Buffer.alloc(16, 0).toString("base64");
  writeFileSync(envelope, JSON.stringify(rows));
  expect(registry.list()).toEqual([expect.objectContaining({ id, locked: true, name: "(需重新填写凭据)" })]);
});
it("removes legacy sensitive fields and redacts their copies from views and snapshots", () => {
  const manager = new SettingsManager(dir);
  const data = {
    passwd: "p@ss-123456",
    accessKey: "fixture-access",
    密码: "fixture-password",
    note: "p@ss-123456 / fixture-access / fixture-password",
  };
  writeFileSync(join(dir, "settings.json"), JSON.stringify(data));
  expect(manager.read()).toEqual({ note: "[REDACTED] / [REDACTED] / [REDACTED]" });
  const saved = manager.update({ theme: "light" });
  const snapshot = readFileSync(join(dir, "modules/settings", saved.snapshotId + ".json"), "utf8");
  for (const value of [data.passwd, data.accessKey, data.密码])
    expect(JSON.stringify(saved) + snapshot).not.toContain(value);
});

it("reports a retention gap and clamps future replay cursors after 2100 notifications", () => {
  const out = new NotificationOutbox(dir);
  const input = { eventType: "test", title: "", body: "", level: "info", source: "fixture" };
  for (let i = 0; i < 2100; i++) out.append(input);
  expect(out.replay({ afterCursor: 1, limit: 1 })).toMatchObject({
    oldestCursor: 1601,
    latestCursor: 2100,
    nextCursor: 1601,
    gap: true,
  });
  expect(out.replay({ afterCursor: 1600, limit: 1 }).gap).toBe(false);
  expect(out.replay({ afterCursor: 99999 })).toMatchObject({
    entries: [],
    gap: false,
    nextCursor: 2100,
    latestCursor: 2100,
  });
}, 60000);
