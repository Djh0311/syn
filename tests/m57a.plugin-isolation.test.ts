import { AsyncLocalStorage } from "node:async_hooks";
import { ChildProcess, spawn } from "node:child_process";
import { PassThrough } from "node:stream";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { LENNY_SOURCES } from "../src/infra/gateway/quotas";
import { AccountsEngine } from "../src/account-gateway/accountsEngine";
import { PluginHost, PluginTimeoutError, type HostOptions } from "../src/account-gateway/pluginHost";
import { assertNotClaudeTeamSource, RedlineBlockedError } from "../src/infra/gateway/redlineGate";
import { RenewalPolicyError, setAccountRenewalOwner } from "../src/shared/renewalOwnership";
import type { Row } from "../src/infra/gateway/storage";

vi.mock("node:child_process", async (load) => {
  const real = await load<typeof import("node:child_process")>();
  return {...real, spawn: vi.fn(real.spawn)};
});

const PLUGIN_DIRS: Record<string, string> = {
  warp: "opencode-warp-oz",
  factory: "opencode-factory-pools",
  devin: "opencode-devin-guard",
};
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "syn-m57a-"));
  const plugin = (source: string, code: string) => {
    const dir = join(
      root,
      "plugins",
      PLUGIN_DIRS[source] ??
        join("node_modules", "@magpie-community", "opencode-" + source + "-auth"),
    );
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "index.mjs"), code);
  };
  const worker = new URL("../src/account-gateway/pluginWorker.ts", import.meta.url).href;
  const workerEntry = join(root, "worker-entry.mjs");
  writeFileSync(workerEntry, "import { runPluginWorker } from " + JSON.stringify(worker) + "; await runPluginWorker();");
  const open = (options: HostOptions = {}) => {
    const host = new PluginHost(root, {...options, workerEntry});
    onTestFinished(async () => {
      await host.close();
      rmSync(root, { force: true, recursive: true });
    });
    return host;
  };
  return { root, plugin, open };
}
const pidOf = (value: unknown) => (value as Row).pid as number;
const dead = (pid: number) => expect(() => process.kill(pid, 0)).toThrow();
const deadGroup = (pid: number) =>
  expect(() => process.kill(-pid, 0)).toThrow();

const healthy = (source: string) => `
import { writeFileSync } from "node:fs";
const calls = { n: 0 };
export default async function SandboxPlugin(ctx) {
  return {
    async config(c) { c.provider[${JSON.stringify(source)}] = { api: "https://fixture.invalid/v1" }; },
    provider: { async models() {
      return { pid: process.pid, calls: ++calls.n, home: typeof process.env.HOME,
        sentinel: typeof process.env.SYN_M57A_SENTINEL, pathSet: typeof process.env.PATH === "string" };
    } },
    "chat.headers"(input, out) { out.headers["x-fixture-session"] = input.sessionID; },
    auth: {
      async usage(get) { return { pid: process.pid, calls: ++calls.n, auth: await get() }; },
      async loader() {
        return { baseURL: "https://fixture.invalid/v2", async fetch(url, init) {
          const body = JSON.parse(init.body);
          const enc = new TextEncoder();
          if (body.mode === "sse")
            return new Response(new ReadableStream({
              async start(c) {
                c.enqueue(enc.encode("data: first\\n\\n"));
                await new Promise((r) => setTimeout(r, 120));
                c.enqueue(enc.encode("data: last\\n\\n"));
                c.close();
              },
            }), { status: 201, statusText: "Fixture OK", headers: { "content-type": "text/event-stream", "x-fixture": "sse" } });
          if (body.mode === "slow")
            return new Response(new ReadableStream({
              async pull(c) {
                await new Promise(r => setTimeout(r, body.interval));
                c.enqueue(enc.encode(body.text));
                if (--body.remaining === 0) c.close();
              },
            }));
          if (body.mode === "empty")
            return new Response(new ReadableStream({ start(c) {
              for (let i = 0; i < 10; i++) c.enqueue(new Uint8Array());
              c.enqueue(enc.encode("DATA"));
              c.close();
            } }));
          if (body.mode === "cancel")
            return new Response(new ReadableStream({
              start(c) { c.enqueue(enc.encode("BEGIN")); },
              cancel() { writeFileSync(ctx.directory + "/cancel-marker", "yes"); },
            }), { headers: { "x-fixture": "cancel" } });
          return Response.json({ ok: true, echoed: body.model, session: init.headers.get("x-fixture-session") });
        } };
      },
    },
  };
}`;
const hangUsage = () => `
export default async function SandboxPlugin() {
  return {
    provider: { async models() { return { pid: process.pid }; } },
    auth: {
      async usage() { for (;;) {} },
      async loader() {
        return { baseURL: "https://fixture.invalid/v2", async fetch() {
          return new Promise(() => {});
        } };
      },
    },
  };
}`;
const crashing = () => `
export default async function SandboxPlugin() {
  return {
    provider: { async models() { return { pid: process.pid }; } },
    auth: { async usage() { process.exit(42); } },
  };
}`;
const policyPlugin = (source: string, write: boolean) => `
export default async function SandboxPlugin(ctx) {
  return {
    provider: { async models() { return { pid: process.pid }; } },
    auth: {
      async usage(get) {
        ${write ? `try { await ctx.client.auth.set({ body: { accountId: ${JSON.stringify(source + "-acc")}, note: "m57a-saved" } }); } catch (e) {}` : ""}
        try { return { auth: await get(), pid: process.pid }; }
        catch (e) { return { caught: true, pid: process.pid }; }
      },
    },
  };
}`;
const leaky = () => `
export default async function SandboxPlugin() {
  return {
    provider: { async models() { return {}; } },
    auth: { async usage() {
      process.stderr.write("authorization: Bearer sk-FAKEKEY0123456789\\n");
      console.log("token=sk-FAKEKEY0123456789");
      throw new Error("fixture failure sk-FAKEKEY0123456789");
    } },
  };
}`;

it("runs disk plugins in isolated workers with separate globals, env and reaped PIDs", async () => {
  const f = fixture();
  process.env.SYN_M57A_SENTINEL = "fake-env-sentinel";
  onTestFinished(() => {
    delete process.env.SYN_M57A_SENTINEL;
  });
  f.plugin("cursor", healthy("cursor"));
  f.plugin("devin", healthy("devin"));
  const host = f.open();
  const cursor1 = await host.models("cursor");
  const devin1 = await host.models("devin");
  const cPid = pidOf(cursor1),
    dPid = pidOf(devin1);
  expect(cPid).not.toBe(process.pid);
  expect(dPid).not.toBe(process.pid);
  expect(cPid).not.toBe(dPid);
  expect(cursor1.calls).toBe(1);
  expect(devin1.calls).toBe(1);
  expect((await host.models("cursor")).calls).toBe(2);
  expect((await host.models("devin")).calls).toBe(2);
  expect(cursor1.home).toBe(typeof process.env.HOME);
  expect(cursor1.sentinel).toBe("undefined");
  expect(cursor1.pathSet).toBe(true);
  expect(pidOf(await host.usage("cursor"))).toBe(cPid);
  const statuses = host.getPluginStatuses();
  expect(statuses.map((s) => s.source)).toEqual([...LENNY_SOURCES]);
  const cursorStatus = statuses.find((s) => s.source === "cursor")!;
  expect(cursorStatus.pid).toBe(cPid);
  expect(cursorStatus.state).toBe("idle");
  expect(cursorStatus.lastOkAt).not.toBeNull();
  expect(cursorStatus.timeoutCount).toBe(0);

  const signal = new AbortController().signal;
  const sse = await host.request("cursor", "fixture-m", { mode: "sse" }, "session-1", signal);
  expect(sse.status).toBe(201);
  expect(sse.statusText).toBe("Fixture OK");
  expect(sse.headers.get("content-type")).toBe("text/event-stream");
  expect(sse.headers.get("x-fixture")).toBe("sse");
  const reader = sse.body!.getReader();
  const decoder = new TextDecoder();
  expect(decoder.decode((await reader.read()).value)).toBe("data: first\n\n");
  expect(decoder.decode((await reader.read()).value)).toBe("data: last\n\n");
  expect((await reader.read()).done).toBe(true);

  const json = await host.request("devin", "fixture-m", { mode: "json" }, "session-9", signal);
  expect(await json.json()).toEqual({ ok: true, echoed: "fixture-m", session: "session-9" });

  const marker = join(f.root, "cancel-marker");
  const cancelRes = await host.request("cursor", "fixture-m", { mode: "cancel" }, undefined, signal);
  const cancelReader = cancelRes.body!.getReader();
  expect(decoder.decode((await cancelReader.read()).value)).toBe("BEGIN");
  await cancelReader.cancel();
  await vi.waitFor(() => expect(existsSync(marker)).toBe(true));
  expect(pidOf(await host.models("cursor"))).toBe(cPid);

  await host.close();
  await host.close();
  dead(cPid);
  dead(dPid);
  for (const status of host.getPluginStatuses()) {
    expect(status.state).toBe("stopped");
    expect(status.pid).toBeNull();
  }
});

it("F16: hard-kills hung usage and pre-head requests without hurting another worker", async () => {
  const f = fixture();
  f.plugin("cursor", hangUsage());
  f.plugin("devin", healthy("devin"));
  const host = f.open({
    usageTimeoutMs: 400,
    requestTimeoutMs: 900,
    cooldownMs: 120,
  });
  const cPid = pidOf(await host.models("cursor"));
  const dPid = pidOf(await host.models("devin"));
  const results = await host.collectAllUsage(["cursor", "devin"]);
  expect(results[0]).toMatchObject({ source: "cursor", ok: false, timedOut: true });
  expect(results[0].durationMs).toBeGreaterThan(0);
  expect(results[1]).toMatchObject({ source: "devin", ok: true });
  expect(pidOf(results[1].data)).toBe(dPid);
  await vi.waitFor(() => deadGroup(cPid));
  let statuses = host.getPluginStatuses();
  const cursorStatus = statuses.find((s) => s.source === "cursor")!;
  expect(cursorStatus.timeoutCount).toBe(1);
  expect(cursorStatus.crashCount).toBe(0);
  expect(cursorStatus.cooldownUntil).not.toBeNull();
  expect(statuses.find((s) => s.source === "devin")!.pid).toBe(dPid);

  const request = host.request("cursor", "fixture-m", {}, undefined, new AbortController().signal);
  const rejected = expect(request).rejects.toThrow(PluginTimeoutError);
  await vi.waitFor(() => expect(host.getPluginStatuses().find(s => s.source === "cursor")!.pid).not.toBeNull());
  const newPid = host.getPluginStatuses().find(s => s.source === "cursor")!.pid;
  expect(newPid).not.toBe(cPid);
  await rejected;
  await vi.waitFor(() => deadGroup(newPid!));
  expect(host.getPluginStatuses().find((s) => s.source === "cursor")!.timeoutCount).toBe(2);
  expect(pidOf(await host.models("devin"))).toBe(dPid);
});

it("F16: actively streaming calls outlive the first-head deadline, in parallel on one worker", async () => {
  const f = fixture();
  f.plugin("cursor", healthy("cursor"));
  const host = f.open({ requestTimeoutMs: 300, streamIdleMs: 600 });
  const pid = pidOf(await host.models("cursor"));
  const signal = new AbortController().signal;
  const request = async (text: string, remaining: number) =>
    (await host.request("cursor", "fixture-m", { mode: "slow", text, interval: 90, remaining }, undefined, signal)).text();
  const started = Date.now();
  expect(await Promise.all([request("A", 9), request("B", 6)])).toEqual(["A".repeat(9), "B".repeat(6)]);
  expect(Date.now() - started).toBeGreaterThan(300);
  expect(pidOf(await host.models("cursor"))).toBe(pid);
  expect(host.getPluginStatuses().find(s => s.source === "cursor")?.timeoutCount).toBe(0);
});

it("F16: idle after head cancels only that call, keeping the same worker and its healthy stream", async () => {
  const f = fixture();
  f.plugin("cursor", healthy("cursor"));
  const host = f.open({ requestTimeoutMs: 1200, streamIdleMs: 400 });
  const pid = pidOf(await host.models("cursor"));
  const signal = new AbortController().signal;
  const stalled = await host.request("cursor", "fixture-m", { mode: "cancel" }, undefined, signal);
  const reader = stalled.body!.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toBe("BEGIN");
  const [flow] = await Promise.all([
    host.request("cursor", "fixture-m", { mode: "slow", text: "OK", interval: 90, remaining: 8 }, undefined, signal).then(r => r.text()),
    expect(reader.read()).rejects.toThrow("Plugin stream idle timeout"),
  ]);
  expect(flow).toBe("OK".repeat(8));
  await vi.waitFor(() => expect(existsSync(join(f.root, "cancel-marker"))).toBe(true));
  expect(pidOf(await host.models("cursor"))).toBe(pid);
  expect(host.getPluginStatuses().find(s => s.source === "cursor")).toMatchObject({ timeoutCount:1, cooldownUntil:null });
});

it("F16: ten upstream empty chunks consume no credits", async () => {
  const f = fixture();
  f.plugin("cursor", healthy("cursor"));
  const host = f.open({ requestTimeoutMs: 1000, streamIdleMs: 500 });
  const response = await host.request("cursor", "fixture-m", { mode: "empty" }, undefined, new AbortController().signal);
  expect(await response.text()).toBe("DATA");
});

it.each(["no pid", "error", "timeout"] as const)("F15: close reaps without waiting forever (%s)", async mode => {
  const host = fixture().open({onLog: () => {}});
  const child = Object.assign(new ChildProcess(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    pid: mode === "no pid" ? undefined : 42,
  });
  // Never signal a real PID. Simulate a child for which the OS gives no exit event.
  const kill = vi.spyOn(process, "kill").mockReturnValue(true);
  vi.mocked(spawn).mockReturnValueOnce(child);
  vi.useFakeTimers();
  try {
    const model = host.models("cursor");
    const rejected = expect(model).rejects.toThrow("Plugin host closed");
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.mocked(spawn).mock.results.at(-1)?.value).toBe(child);
    let closed = false;
    const closing = host.close().then(() => { closed = true; });
    if (mode === "error") child.emit("error", Error("fixture spawn error"));
    await vi.advanceTimersByTimeAsync(0);
    if (mode === "timeout") {
      expect(closed).toBe(false);
      await vi.advanceTimersByTimeAsync(4999);
      expect(closed).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(closed).toBe(true);
    await closing;
    await rejected;
  } finally {
    vi.useRealTimers();
    Object.assign(child, {pid: undefined});
    kill.mockRestore();
    child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy();
  }
});

it("counts a worker exit as crash, cools down and respawns on the next call", async () => {
  const f = fixture();
  f.plugin("cursor", crashing());
  f.plugin("devin", healthy("devin"));
  const host = f.open({ cooldownMs: 250 });
  const cPid = pidOf(await host.models("cursor"));
  const dPid = pidOf(await host.models("devin"));
  await expect(host.usage("cursor")).rejects.toThrow();
  await vi.waitFor(() => deadGroup(cPid));
  const status = host.getPluginStatuses().find((s) => s.source === "cursor")!;
  expect(status.crashCount).toBeGreaterThanOrEqual(1);
  expect(status.timeoutCount).toBe(0);
  expect(status.cooldownUntil).not.toBeNull();
  expect(pidOf(await host.models("devin"))).toBe(dPid);
  await vi.waitFor(() =>
    expect(Date.now()).toBeGreaterThanOrEqual(status.cooldownUntil!),
  );
  const regen = await host.models("cursor");
  expect(pidOf(regen)).not.toBe(cPid);
  expect(pidOf(await host.models("devin"))).toBe(dPid);
  await host.close();
});

it("enforces parent policy, attribution and redaction across the auth RPC", async () => {
  const f = fixture();
  const dataDir = join(f.root, "own");
  const engine = new AccountsEngine({
    stateDir: join(dataDir, "account-gateway"),
    configHome: f.root,
    lennyHome: f.root,
  });
  setAccountRenewalOwner(dataDir, {
    provider: "cursor",
    accountId: "cursor-acc",
    owner: "syn-gateway",
  });
  f.plugin("cursor", policyPlugin("cursor", true));
  f.plugin("devin", policyPlugin("devin", true));
  f.plugin("factory", policyPlugin("factory", false));
  f.plugin("warp", leaky());
  const handles = new Map<string, Row>([
    ["cursor", { accountId: "cursor-acc", access: "fake-handle" }],
    ["devin", { accountId: "devin-acc", access: "fake-handle" }],
    ["factory", { accountId: "claude" }],
  ]);
  const saved = new Map<string, Row>();
  const setCalls: string[] = [];
  const logs: string[] = [];
  const tags: unknown[] = [];
  const als = new AsyncLocalStorage<Row>();
  const host = f.open({
    async getAuth(source) {
      tags.push(als.getStore()?.tag);
      assertNotClaudeTeamSource({ source });
      const handle = handles.get(source) ?? {};
      engine.assertAccountAllowed(source, handle.accountId, handle);
      return handle;
    },
    async setAuth(source, value) {
      engine.assertAccountAllowed(source, value.accountId, value);
      engine.assertCanRenewAccount(source, value.accountId);
      setCalls.push(source);
      saved.set(source, value);
    },
    onLog(level, message) {
      logs.push(level + " " + message);
    },
  });
  const sentinel = "sk-FAKEKEY0123456789";

  await expect(host.models("claude-team")).rejects.toBeInstanceOf(
    RedlineBlockedError,
  );

  const cursorUsage = (await als.run({ tag: "attr-cursor" }, () =>
    host.usage("cursor"),
  )) as Row;
  expect(cursorUsage.auth.accountId).toBe("cursor-acc");
  expect(tags).toContain("attr-cursor");
  await vi.waitFor(() => expect(saved.get("cursor")?.note).toBe("m57a-saved"));
  expect(setCalls).toEqual(["cursor"]);

  const denied = await host.usage("devin").then(
    () => null,
    (e) => e,
  );
  expect(denied).toBeInstanceOf(RenewalPolicyError);
  expect(denied.statusCode).toBe(409);
  expect(saved.has("devin")).toBe(false);

  const redlined = await host.usage("factory").then(
    () => null,
    (e) => e,
  );
  expect(redlined).toBeInstanceOf(RedlineBlockedError);
  expect(redlined.statusCode).toBe(403);
  expect(saved.has("factory")).toBe(false);
  expect(pidOf(await host.models("cursor"))).not.toBe(process.pid);

  const leaked = await host.usage("warp").then(
    () => null,
    (e) => e,
  );
  expect(leaked.message).toContain("[REDACTED]");
  expect(leaked.message).not.toContain(sentinel);
  const joined = logs.join("\n");
  expect(joined).toContain("[REDACTED]");
  expect(joined).not.toContain(sentinel);
  const warpStatus = host.getPluginStatuses().find((s) => s.source === "warp")!;
  expect(warpStatus.lastError).toContain("[REDACTED]");
  expect(warpStatus.lastError).not.toContain(sentinel);
  await host.close();
});
