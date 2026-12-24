import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { expect, it, onTestFinished, vi } from "vitest";
import { configure } from "../src/kernel/config";
import { readLocalCallerToken } from "../src/kernel/authStore";
import { runIncrementalBackup, restoreBackup } from "../src/kernel/backup";
import { checkSecrets } from "../src/shared/redaction";
import { fixture } from "./kernelFixture";
import { RemoteKernelClient } from "../src/shared/remoteClient";
import { redactValue, redactError, redactSecrets } from "../src/shared/redaction";
import { IndexDb } from "../src/kernel/db";
import { EventBus } from "../src/kernel/eventBus";
import { ToolboxManager } from "../src/kernel/toolbox";
import { ModuleRegistry } from "../src/kernel/moduleRegistry";
import { TerminalManager } from "../src/kernel/terminalManager";

function temp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-wp3-"));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
it("redacts keys, string values, errors, causes and cycles without mutating the input", () => {
  const marker = "synthetic-private-value";
  const error = new Error("Bearer " + marker, { cause: { privateKey: marker } });
  const obj = { items: [{ refreshToken: [marker] }, error], self: {} };
  obj.self = obj;
  const safe = redactValue(obj);
  expect(safe.self).toBe("[Circular]");
  expect(safe.items).toMatchObject([{ refreshToken: "[REDACTED]" }, { message: "Bearer [REDACTED]", cause: { privateKey: "[REDACTED]" } }]);
  expect(JSON.stringify(safe).includes(marker)).toBe(false);
  expect(redactError(error).includes(marker)).toBe(false);
  expect(obj.self === obj).toBe(true);
});

it("detects high-confidence credentials and masks Bearer/values after sensitive CLI flags", () => {
  expect(redactSecrets("Bearer abcdefghijklmnopqrst")).toBe("Bearer [REDACTED]");
  expect(checkSecrets("sk-proj-abcdefghijklmnopqrstuvwxyz012345")).toEqual({ ok: false, matches: ["接口密钥"] });
  expect(checkSecrets("Bearer short; continuation").ok).toBe(true);
  for (const flag of ["--password", "--token", "--api-key", "-p", "--secret", "--auth_token"]) {
    expect(redactValue({ argv: [flag, "demoPlaceholderOnly", "--name", "visible"] }))
      .toEqual({ argv: [redactSecrets(flag), "[REDACTED]", "--name", "visible"] });
  }
});

it("preserves UUID references with interior Luhn matches in records, paths and prose", () => {
  // Each fixed UUID contains a decimal run that the old card rule masked.
  const refs = {
    auditId: "eed7b95c-2dc2-4263-9362-1337793080da",
    ticketId: "272164A3-F1B0-4627-8858-917108622C17",
    trashId: "5fc46a70-64e4-4244-8102-6998015ef6e3",
  };
  expect(redactValue(refs)).toEqual(refs);
  for (const text of [JSON.stringify(refs), "/audit/" + refs.auditId + "/undo", "票据{" + refs.ticketId + "}。"]) {
    expect(redactSecrets(text)).toBe(text);
    expect(checkSecrets(text).ok).toBe(true);
  }
  expect(redactSecrets("Bearer " + refs.auditId)).toBe("Bearer [REDACTED]");
  expect(redactValue({ token: refs.ticketId })).toEqual({ token: "[REDACTED]" });
});

it("preserves 30,000 random UUIDs in both masking and credential detection", () => {
  const ids = Array.from({ length: 30_000 }, () => randomUUID());
  expect(ids.filter(id => redactSecrets(id) !== id || !checkSecrets(id).ok)).toEqual([]);
});

it("does not misclassify 16–19 digit numeric IDs as card secrets (F-005)", () => {
  const id = "00000000-0000-4000-8000-000000000000";
  for (const pan of ["4242424242424242", "42222222222222220", "422222222222222224", "4222222222222222224"]) {
    for (const separator of ["", " ", "-"]) {
      const formatted = pan.match(/.{1,4}/g)!.join(separator);
      const text = formatted + " " + id + " " + formatted;
      expect(redactSecrets(text)).toBe(text);
      expect(checkSecrets(text).ok).toBe(true);
    }
  }
  const incomplete = "eed7b95c-2dc2-4263-9362-1337793080d";
  expect(redactSecrets(incomplete)).toBe(incomplete);
  expect(checkSecrets(incomplete).ok).toBe(true);
  expect(redactSecrets("4242-4242-4242-4243")).toBe("4242-4242-4242-4243");
});

it("keeps parser context through split keys, multiline headers and quoted values", () => {
  for (const sample of [
    '"refreshToken"\n: ["fixtureSensitive"]', 'Authorization:\nBasic fixtureSensitive',
    '"authorization": "first\nfixtureSensitive"', 'Cookie: [\n"fixtureSensitive"]',
  ]) expect(redactSecrets(sample + "\nfinished")).toMatch(/^(?![\s\S]*fixtureSensitive)[\s\S]*finished$/);
});

it.each([false, true])("persists only hashes and caller-bound envelopes, legacy=%s", migrate => {
  const dir = temp(), file = path.join(dir, "auth.json");
  const legacy = randomUUID(), denied = randomUUID(), configured = randomUUID();
  if (migrate) {
    fs.writeFileSync(file, JSON.stringify({ activeTokens: [legacy, denied], revokedTokens: [denied] }));
    expect(readLocalCallerToken(dir, "cli") === legacy).toBe(true);
  }
  const store = configure(dir, configured).authStore;
  const locals = (["desktop", "cli", "mcp"] as const).map(c => readLocalCallerToken(dir, c)!);
  expect(new Set(locals).size).toBe(3);
  expect(locals.map(t => store.authenticate(t)?.caller)).toEqual(["desktop", "cli", "mcp"]);
  expect(store.accepts(legacy)).toBe(migrate);
  expect(store.accepts(denied)).toBe(false);
  const remote = store.issueToken({ caller: "remote", label: "paired" });
  const extraCli = store.issueToken({ caller: "cli", label: "additional CLI" });
  expect(store.revokeToken(extraCli.record.id).rotated).toBeUndefined();
  expect(readLocalCallerToken(dir, "cli") === locals[1]).toBe(true);
  const cli = store.authenticate(locals[1])!;
  expect(store.revokeToken(cli.tokenId)).toMatchObject({ revoked: true, caller: "cli" });
  expect(store.revokeToken(configured).revoked).toBe(true);
  const restarted = configure(dir, configured).authStore;
  const refreshedCli = readLocalCallerToken(dir, "cli")!;
  expect(restarted.authenticate(refreshedCli)?.caller).toBe("cli");
  expect([locals[1], configured, denied].every(t => !restarted.accepts(t))).toBe(true);
  expect([locals[0], locals[2], remote.token].every(t => restarted.accepts(t))).toBe(true);
  const rotated = restarted.rotateLocalCallerToken("desktop");
  expect(restarted.accepts(locals[0])).toBe(false);
  expect(readLocalCallerToken(dir, "desktop") === rotated.token).toBe(true);
  const persisted = fs.readFileSync(file, "utf8"), listed = JSON.stringify(restarted.listTokens());
  for (const token of [...locals, refreshedCli, extraCli.token, rotated.token, remote.token, legacy, denied, configured])
    expect(persisted.includes(token) || listed.includes(token)).toBe(false);
  for (const record of JSON.parse(persisted).tokens) {
    expect(record.salt).toMatch(/^[a-f0-9]{32}$/);
    expect(record.hash).toMatch(/^[a-f0-9]{64}$/);
    expect(listed.includes(record.hash) || listed.includes(record.salt)).toBe(false);
  }
  for (const name of ["auth.json", "auth.seal"]) expect(fs.statSync(path.join(dir, name)).mode & 0o777).toBe(0o600);
});

it("rotates only the revoked local MCP credential and repairs a missing desktop envelope on boot", async () => {
  const f = await fixture();
  const local = (caller: "mcp" | "cli" | "desktop") => readLocalCallerToken(f.dataDir, caller)!;
  const entries = (token: string) => new RemoteKernelClient(f.url, { token }).entries();
  const desktop = local("desktop"), cli = local("cli"), oldMcp = local("mcp");
  const client = new RemoteKernelClient(f.url, { token: desktop });
  const mcp = (await client.listTokens()).find(record => record.caller === "mcp")!;
  const expected = await entries(oldMcp);
  expect(await client.revokeToken({ tokenId: mcp.id })).toMatchObject({ revoked: true, rotated: true });
  await expect(entries(oldMcp)).rejects.toMatchObject({ status: 401 });
  const newMcp = local("mcp");
  expect(newMcp !== oldMcp && local("cli") === cli && local("desktop") === desktop).toBe(true);
  for (const token of [desktop, cli, newMcp]) expect(await entries(token)).toEqual(expected);
  await f.restart(() => {
    const file = path.join(f.dataDir, "auth.json");
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    delete data.localSealed.desktop;
    fs.writeFileSync(file, JSON.stringify(data));
  });
  expect(local("desktop") !== desktop && local("cli") === cli && local("mcp") === newMcp).toBe(true);
  expect(await entries(local("desktop"))).toEqual(expected);
  await expect(entries(oldMcp)).rejects.toMatchObject({ status: 401 });
});

it("retries desktop IPC once on a local 401 and never sends the replacement to a remote origin", async () => {
  const dir = temp();
  const auth = configure(dir).authStore;
  // [旧预期：任意远端可代理 → 新预期：先配置远端，未登记地址不得发包 → 依据：波次 2 包 2B syn:http Origin 白名单]
  fs.writeFileSync(path.join(dir, "desktop-nodes.json"), JSON.stringify([
    { nodeId: "remote", label: "远端", baseUrl: "http://remote.invalid", token: "", isLocal: false },
  ]));
  const old = readLocalCallerToken(dir, "desktop")!;
  auth.revokeToken(old);
  const fresh = readLocalCallerToken(dir, "desktop")!;
  const contents = { mainFrame: {}, setWindowOpenHandler: vi.fn(), on: vi.fn() };
  const event = { sender: contents, senderFrame: contents.mainFrame };
  const handle = vi.fn();
  const windowLoaded = vi.fn();
  vi.stubEnv("SYN_V2_DATA_DIR", dir);
  vi.stubEnv("SYN_V2_PORT", "18940");
  vi.stubEnv("SYN_V2_CDP_PORT", "");
  vi.doMock("electron", () => ({
    app: { whenReady: () => Promise.resolve(), on: vi.fn() },
    ipcMain: { on: vi.fn(), handle },
    BrowserWindow: class { webContents = contents; on() {} once() {} isDestroyed() { return false; } loadFile() { windowLoaded(); } loadURL() { windowLoaded(); } },
    Tray: class { setContextMenu() {} on() {} },
    nativeImage: { createFromPath: () => ({ isEmpty: () => true }), createEmpty: vi.fn() },
    Menu: { buildFromTemplate: vi.fn() },
  }));
  vi.doMock("../src/main/services", () => ({ createServices: () => ({ ensureServices: async () => {} }) }));
  vi.doMock("../src/shared/blackbox", () => ({
    createBlackboxLogger: () => ({ write() {} }), installCrashHandlers() {}, mirrorProcessOutput() {},
  }));
  const transport = vi.fn(async (_url: URL, init: RequestInit) => {
    const ok = new Headers(init.headers).get("authorization") === "Bearer " + fresh;
    return new Response("{}", { status: ok ? 200 : 401 });
  });
  const exampleCalls = () => transport.mock.calls.filter(([url]) => new URL(url).pathname === "/api/example");
  vi.stubGlobal("fetch", transport);
  try {
    await import("../src/main/main");
    await vi.waitFor(() => expect(windowLoaded).toHaveBeenCalledTimes(1));
    const proxy = handle.mock.calls.find(([name]) => name === "syn:http")![1];
    const req = { url: "http://127.0.0.1:18940/api/example", method: "POST", body: "{}",
      headers: { authorization: "Bearer " + old, "x-idempotency-key": "example" } };
    expect((await proxy(event, req)).status).toBe(200);
    expect(exampleCalls()).toHaveLength(2);
    const retry = exampleCalls()[1][1];
    expect(retry.method).toBe("POST");
    expect(retry.body).toBe("{}");
    expect(new Headers(retry.headers).get("x-idempotency-key")).toBe("example");
    transport.mockClear();
    await expect(proxy(event, { ...req, url: "http://unknown.invalid/api/example" })).rejects.toThrow("拒绝向未配置的外部地址发起代理请求");
    expect(transport).not.toHaveBeenCalled();
    expect((await proxy(event, { ...req, url: "http://remote.invalid/api/example" })).status).toBe(401);
    expect(new Headers(exampleCalls()[0][1].headers).get("authorization")).toBe("Bearer " + old);
    expect(exampleCalls()).toHaveLength(1);
    transport.mockReset().mockImplementation(async () => new Response("{}", { status: 401 }));
    expect((await proxy(event, req)).status).toBe(401);
    expect(exampleCalls()).toHaveLength(2);
    for (const error of [new DOMException("Aborted", "AbortError"), Error("请求已取消")]) {
      transport.mockRejectedValueOnce(error);
      await expect(proxy(event, req)).resolves.toEqual({ status:499, headers:{}, cancelled:true });
    }
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.doUnmock("electron");
    vi.doUnmock("../src/main/services");
    vi.doUnmock("../src/shared/blackbox");
  }
});

it("registers the configured environment token once and honors its revocation across restart", () => {
  const dir = temp(), raw = randomUUID();
  vi.stubEnv("SYN_V2_AUTH_TOKEN", raw);
  try {
    const store = configure(dir).authStore;
    expect(store.authenticate(raw)?.caller).toBe("legacy");
    expect(readLocalCallerToken(dir, "desktop") === raw).toBe(false);
    expect(store.revokeToken(raw).revoked).toBe(true);
    const restarted = configure(dir).authStore;
    expect(restarted.accepts(raw)).toBe(false);
    expect(restarted.listTokens().filter(r => r.caller === "legacy")).toHaveLength(1);
    expect(fs.readFileSync(path.join(dir, "auth.json"), "utf8").includes(raw)).toBe(false);
  } finally { vi.unstubAllEnvs(); }
});

it("excludes the seal and auth subtree from backup and rejects injected manifest paths", () => {
  const dir = temp(), dest = temp();
  configure(dir, randomUUID());
  fs.mkdirSync(path.join(dir, "modules/auth"), { recursive: true });
  fs.writeFileSync(path.join(dir, "modules/auth/state.json"), "{}");
  runIncrementalBackup({ dataDir: dir, destDir: dest });
  const file = path.join(dest, "manifest.json"), manifest = JSON.parse(fs.readFileSync(file, "utf8"));
  for (const key of ["auth.json", "auth.seal", "modules/auth/state.json"]) {
    expect(Object.hasOwn(manifest.files, key) || fs.existsSync(path.join(dest, key))).toBe(false);
    fs.writeFileSync(file, JSON.stringify({ ...manifest, files: { ...manifest.files, [key]: manifest.files["machine.json"] } }));
    expect(() => restoreBackup({ dataDir: dir, backupDir: dest })).toThrow(/manifest/);
  }
});

it("keeps the destination machine identity and its local credentials during restore", () => {
  const source = temp(), target = temp(), dest = temp();
  configure(source);
  new IndexDb(source).sql.close();
  const original = configure(target);
  const desktop = readLocalCallerToken(target, "desktop");
  runIncrementalBackup({ dataDir: source, destDir: dest });
  restoreBackup({ dataDir: target, backupDir: dest });
  expect(configure(target).machine.machineId).toBe(original.machine.machineId);
  expect(desktop !== null && readLocalCallerToken(target, "desktop") === desktop).toBe(true);
});

it("masks tool files, live events, cached tails and older logs before tail truncation", async () => {
  const dir = temp(), db = new IndexDb(dir), events = vi.fn();
  const tools = new ToolboxManager(db, new EventBus(events), dir, new ModuleRegistry());
  const marker = "wp3SyntheticValue";
  const script = path.join(dir, "emit.sh");
  fs.writeFileSync(script, "echo 'activeTokens: ['\nsleep 0.05\necho '\"" + marker + "\"]'\necho 'Bearer " + marker + "'\necho 'API_KEY=" + marker + "'\necho finished\n");
  try {
    const id = tools.create({ name: "test", cwd: dir, command: "sh emit.sh", kind: "oneshot" }).toolId;
    const file = path.join(dir, "toolbox-logs", id + ".log");
    fs.writeFileSync(file, 'activeTokens: [\n' + ('"' + marker + '",\n').repeat(410) + ']\n');
    expect(tools.readLogs(id).lines.join("").includes(marker)).toBe(false);
    fs.truncateSync(file);
    tools.run(id);
    await vi.waitFor(() => expect(tools.get(id).status).toBe("stopped"));
    const ws = events.mock.calls.map(([frame]) => frame.event).filter(e => e.type === "tool-log").map(e => e.line).join("\n");
    for (const output of [ws, fs.readFileSync(file, "utf8"), tools.readLogs(id).lines.join("\n")]) {
      expect(output.includes(marker)).toBe(false);
      expect(output).toContain("finished");
      expect(output).toContain("[REDACTED]");
    }
  } finally { await tools.dispose(); db.sql.close(); }
});

it("scrubs retained historical credentials when the toolbox rotates its on-disk log", async () => {
  const dir = temp(), db = new IndexDb(dir);
  const tools = new ToolboxManager(db, new EventBus(() => {}), dir, new ModuleRegistry());
  const marker = "sk-" + "fixture".repeat(4);
  try {
    const id = tools.create({ name: "rotate", cwd: dir, command: "echo finished", kind: "oneshot" }).toolId;
    const file = path.join(dir, "toolbox-logs", id + ".log");
    fs.writeFileSync(file, ("x".repeat(1023) + "\n").repeat(2048) + "retained " + marker + "\n");
    const before = fs.statSync(file).size;
    tools.run(id);
    await vi.waitFor(() => expect(tools.get(id).status).toBe("stopped"), { timeout: 5000 });
    const after = fs.readFileSync(file, "utf8");
    expect(after.length).toBeLessThan(before);
    expect(after).toContain("retained [REDACTED]\nfinished");
    expect(after.includes(marker)).toBe(false);
  } finally { await tools.dispose(); db.sql.close(); }
});

it("masks terminal history before slicing, while interactive PTY events retain their bytes", async () => {
  const dir = temp(), db = new IndexDb(dir), events = vi.fn();
  const manager = new TerminalManager(db, new EventBus(events));
  const projectId = db.createProject("local", "fixture", dir).projectId;
  const marker = "wp3SyntheticValue";
  try {
    const { terminalId } = manager.create({ projectId }, { file: "/bin/sh", args: ["-c",
      "printf 'Bearer " + marker + "\\nSYN_V2_AUTH_TOKEN=" + marker + "\\npassword=" + marker + "'"] });
    await vi.waitFor(() => expect(manager.get(terminalId).status).toBe("exited"));
    for (const options of [{}, { maxChars: marker.length }, { stripAnsi: false }]) {
      const output = manager.readOutput(terminalId, options).output;
      expect(output.includes(marker)).toBe(false);
      expect(output).toContain("[REDACTED]");
    }
    expect(manager.readOutput(terminalId, { redact: false }).output.includes(marker)).toBe(true);
    expect(events.mock.calls.some(([f]) => f.event.type === "terminal-output" && f.event.data.includes(marker))).toBe(true);
  } finally { await manager.dispose(); db.sql.close(); }
});
