import conversations from "../src/kernel/modules/conversations";
import type { KernelContext } from "../src/kernel/modules/context";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { fixture } from "./kernelFixture";
import { NotificationOutbox } from "../src/kernel/notificationOutbox";
import { SessionHistoryStore } from "../src/kernel/sessionHistoryStore";

const webhook = "https://open.feishu.cn/open-apis/bot/v2/hook/group-b-fake-token";
const signingSecret = "group-b-test-signing-secret";
let stub: http.Server;
let stubUrl: string;
let feishuCode: number;
let modelRequests: number;
let gatewayAccountsFail: boolean;
let allowed: Set<string>;
beforeEach(async () => {
  feishuCode = 9499; modelRequests = 0; gatewayAccountsFail = false;
  stub = http.createServer((req, res) => {
    req.resume();
    if (req.url === "/v1/models") { modelRequests++; res.writeHead(500).end("upstream unavailable"); return; }
    if (req.url === "/api/accounts") {
      if (gatewayAccountsFail) { res.writeHead(502, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "Gateway request failed" } })); return; }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ accounts: [] }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ code: feishuCode }));
  });
  await new Promise<void>((resolve, reject) => stub.once("error", reject).listen(0, "127.0.0.1", resolve));
  stubUrl = `http://127.0.0.1:${(stub.address() as import("node:net").AddressInfo).port}`;
  // All six kernel isolation settings; neither gateway discovery nor real MCP is permitted.
  for (const [key, value] of Object.entries({
    SYN_OWN_GATEWAY_URL: stubUrl, SYN_OWN_MCP_URL: stubUrl, SYN_GATEWAY_BACKEND: "own",
    SYN_V2_DISABLE_AUTO_MAGPIE: "1", SYN_V2_DISABLE_AUTO_PROBE: "1", SYN_V2_DISABLE_DEFAULT_MCP: "1",
    SYN_SECRET_STORE: "file",
  })) vi.stubEnv(key, value);
  allowed = new Set([stubUrl]);
  const nativeFetch = globalThis.fetch;
  vi.stubGlobal("fetch", (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === webhook) return nativeFetch(stubUrl + "/feishu", init);
    if (!allowed.has(new URL(url).origin)) throw Error("Test blocked non-fixture network access");
    return nativeFetch(input, init);
  });
});
afterEach(async () => {
  if (stub?.listening) { stub.closeAllConnections(); await new Promise<void>(resolve => stub.close(() => resolve())); }
  vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs();
});
async function isolated() {
  const f = await fixture(); allowed.add(f.url);
  const dispatch = vi.spyOn(f.kernel.moduleHost, "dispatchRoute");
  const request = async (url: string, method = "GET", body?: unknown) => {
    try { return { status: 200, body: await f.client.request(url, z.any(), { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }) }; }
    catch (error) { const e = error as { status: number; message: string }; return { status: e.status, body: e.message }; }
  };
  const healthy = (id: string) => expect(f.kernel.moduleHost.listModuleStates().find(m => m.id === id)).toMatchObject({ status: "healthy", faultCount: 0 });
  const dispatched = (section: string, method: string) => expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ path: "/api/" + section, method }));
  return Object.assign(f, { request, healthy, dispatched, dispatch });
}
it("R02: catalog 500 returns 502 without tripping conversations or altering transcript; both gateway 503 cases stay healthy", async () => {
  let control!: KernelContext["control"];
  const routes = conversations.routes!;
  vi.spyOn(conversations, "routes").mockImplementation(ctx => { control = ctx.control; return routes(ctx); });
  const f = await isolated(), thread = await f.thread();
  await f.message(thread.threadId, "plain"); const before = await f.done(thread.threadId);
  const file = path.join(f.dataDir, "threads", thread.threadId + ".jsonl"); const bytes = fs.readFileSync(file);
  expect((await f.request(`/api/threads/${thread.threadId}/btw`, "POST", { question: "测试旁白" })).status).toBe(502);
  expect(modelRequests).toBe(1); f.dispatched("threads", "POST"); f.healthy("conversations");
  expect((await f.request("/api/threads")).status).toBe(200);
  expect((await f.client.getThreadDetail(thread.threadId)).items).toEqual(before.items); expect(fs.readFileSync(file)).toEqual(bytes);
  // Reach both guards through the same real ModuleHost route, overriding only the fixture context field.
  for (const gateway of ["", "https://not-local.invalid"]) {
    Reflect.set(control, "ownGatewayUrl", gateway);
    expect((await f.request(`/api/threads/${thread.threadId}/btw`, "POST", { question: "测试旁白" })).status).toBe(503);
    f.healthy("conversations"); expect((await f.request("/api/threads")).status).toBe(200); expect(fs.readFileSync(file)).toEqual(bytes);
  }
});
it("R03/O2: expected route failures retain subscriptions; corrupt ciphertext cannot block desktop or governance delivery", async () => {
  const f = await isolated(), thread = await f.thread();
  await f.client.updateSettings({ notifications: { desktop: true, onComplete: true } });
  const invalid = "https://invalid.example/private-hook";
  const bad = await f.request("/api/notifications/feishu", "PATCH", { webhookUrl: invalid });
  expect(bad.status).toBe(400); expect(JSON.stringify(bad.body)).not.toContain(invalid); f.healthy("notifications");
  expect((await f.request("/api/notifications/feishu/test", "POST")).status).toBe(409); f.healthy("notifications");
  expect((await f.request("/api/notifications/feishu", "PATCH", { enabled: true })).status).toBe(400); f.healthy("notifications");
  expect(fs.existsSync(path.join(f.dataDir, "modules/notifications/feishu-config.json"))).toBe(false);
  expect((await f.request("/api/notifications/feishu", "PATCH", { webhookUrl: webhook, signingSecret, enabled: true })).status).toBe(200);
  const failed = await f.request("/api/notifications/feishu/test", "POST"); expect(failed.status).toBe(502);
  expect(JSON.stringify(failed.body)).not.toContain(webhook); expect(JSON.stringify(failed.body)).not.toContain(signingSecret);
  f.healthy("notifications"); f.dispatched("notifications", "PATCH"); f.dispatched("notifications", "POST");
  const append = vi.spyOn(NotificationOutbox.prototype, "append");
  await f.kernel.moduleHost.eventBus.emit("thread.settled", { thread, outcome: "ok" });
  expect(append.mock.calls.filter(([e]) => e.source === "desktop")).toHaveLength(1);
  expect(new NotificationOutbox(f.dataDir).replay().entries.filter(e => e.source === "feishu")).toHaveLength(1);
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  fs.writeFileSync(path.join(f.dataDir, "modules/notifications/feishu-secret.json"), JSON.stringify({ nonce: Buffer.alloc(12).toString("base64"), tag: Buffer.alloc(16).toString("base64"), data: Buffer.from("broken ciphertext").toString("base64") }));
  append.mockClear();
  await f.kernel.moduleHost.eventBus.emit("thread.settled", { thread: { ...thread, updatedAt: new Date().toISOString() }, outcome: "ok" });
  expect(append.mock.calls.filter(([e]) => e.source === "desktop")).toHaveLength(1); f.healthy("notifications");
  await f.kernel.moduleHost.eventBus.emit("gavel.requested", { id: "g", capabilityId: "c", caller: "test", category: "destructive_delete", argsDigest: "d", summary: "确认", argsPreview: "{}", createdAt: 1, expiresAt: 600001, status: "pending" });
  expect(append.mock.calls.filter(([e]) => e.source === "governance")).toHaveLength(1); f.healthy("notifications");
  expect(warning).toHaveBeenCalledTimes(2); expect(JSON.stringify(warning.mock.calls)).not.toContain(webhook); expect(JSON.stringify(warning.mock.calls)).not.toContain(signingSecret);
});
it("O1: real SQLite path failure returns isolated 500; async scan, expected 4xx and Zod errors retain healthy core", async () => {
  const f = await isolated(); const index = path.join(f.dataDir, "modules/session-history/index.sqlite"); fs.mkdirSync(index, { recursive: true });
  const result = await f.request("/api/session-history?q=abc");
  expect(result.status).toBe(500); expect(result.body).toContain("历史索引暂不可用"); f.healthy("core"); f.dispatched("session-history", "GET");
  expect((await f.request("/api/session-history/scan", "POST")).status).toBe(500); f.healthy("core");
  expect((await f.request("/api/snapshot")).status).toBe(200); f.dispatched("snapshot", "GET");
  fs.rmdirSync(index);
  expect((await f.request("/api/session-history/missing/restore", "POST", { mode: "resume" })).status).toBe(404); f.healthy("core");
  vi.spyOn(SessionHistoryStore.prototype, "get").mockReturnValue({ id: "external", source: "codex", sessionId: "external", title: "history", body: "", preview: "", cwd: "", model: "", messages: 0, updatedAt: 0 });
  expect((await f.request("/api/session-history/external/restore", "POST", { mode: "resume" })).status).toBe(409);
  expect((await f.request("/api/session-history/external/restore", "POST", { mode: "invalid" })).status).toBe(400);
  vi.spyOn(SessionHistoryStore.prototype, "search").mockImplementationOnce(() => { throw new z.ZodError([{ code: "custom", path: [], message: "test validation failure" }]); });
  expect((await f.request("/api/session-history?q=abc")).status).toBe(400);
  vi.spyOn(SessionHistoryStore.prototype, "scan").mockRejectedValueOnce(Object.assign(Error("expected conflict"), { status: 409 }));
  expect((await f.request("/api/session-history/scan", "POST")).status).toBe(409);
  f.healthy("core"); expect((await f.request("/api/snapshot")).status).toBe(200);
});
it("R02-cap: capability invocation hitting upstream gateway 502 returns 502 without degrading gateway module", async () => {
  const f = await isolated();
  gatewayAccountsFail = true;
  const capRes = await f.request("/api/capabilities/gateway_accounts_list/invoke", "POST", { input: {} });
  expect(capRes.status).toBe(502);
  f.healthy("gateway");
  const directRes = await f.request("/api/gateway/accounts");
  expect(directRes.status).toBe(502);
  f.healthy("gateway");
  gatewayAccountsFail = false;
  const okCap = await f.request("/api/capabilities/gateway_accounts_list/invoke", "POST", { input: {} });
  expect(okCap.status).toBe(200);
  f.healthy("gateway");
});
