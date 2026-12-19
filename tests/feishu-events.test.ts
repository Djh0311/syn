import { afterEach, beforeEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { createHash, createHmac } from "node:crypto";
import { FeishuEvents, defaultFeishuEvents } from "../src/kernel/feishuEvents";
import { NotificationOutbox } from "../src/kernel/notificationOutbox";
import { sendFeishuText } from "../src/kernel/ops/feishuAlert";
import notifications from "../src/kernel/modules/notifications";
import type { KernelContext } from "../src/kernel/modules/context";
const webhookUrl = "https://open.feishu.cn/open-apis/bot/v2/hook/fake-test-token";
let dir: string, service: FeishuEvents, outbox: NotificationOutbox, server: http.Server;
let bodies: any[], code: number, status: number, disconnect: boolean, now: Date;
let transport: typeof fetch;
beforeEach(async () => {
  vi.stubEnv("SYN_SECRET_STORE", "file");
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-feishu-test-"));
  bodies = []; code = 0; status = 200; disconnect = false; now = new Date(2026, 10, 27, 12);
  server = http.createServer((req, res) => { let body = ""; req.on("data", c => body += c); req.on("end", () => { bodies.push(JSON.parse(body)); if (disconnect) { req.socket.destroy(); return; } res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify({ code })); }); });
  await new Promise<void>((r, reject) => server.once("error", reject).listen(0, "127.0.0.1", r));
  const port = (server.address() as import("node:net").AddressInfo).port;
  const nativeFetch = globalThis.fetch;
  transport = async (_url, init) => nativeFetch(`http://127.0.0.1:${port}`, init);
  vi.stubGlobal("fetch", transport);
  outbox = new NotificationOutbox(dir); service = new FeishuEvents(dir, outbox, transport, () => now);
  service.update({ webhookUrl, enabled: true });
});
afterEach(async () => { await notifications.dispose(); await service.stop(); if (server.listening) { server.closeAllConnections(); await new Promise<void>((r, reject) => server.close(e => e ? reject(e) : r())); } fs.rmSync(dir, { recursive: true, force: true }); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
it.each(["nonzero", "network", "http"])("does not ack %s failures; retries and resumes durable cursor without duplicate", async failure => {
  service.enqueue("error", "报错", "失败", "one", "t");
  service.enqueue("approval", "批准", "待批", "two", "another");
  if (failure === "nonzero") code = 9499;
  if (failure === "network") disconnect = true;
  if (failure === "http") status = 500;
  await service.tick(); expect(outbox.getConsumerCursor("feishu")).toBe(0); expect(bodies).toHaveLength(1);
  code = 0; status = 200; disconnect = false;
  await service.tick(); expect(outbox.getConsumerCursor("feishu")).toBe(2); expect(bodies).toHaveLength(3);
  const restarted = new FeishuEvents(dir, new NotificationOutbox(dir), transport);
  restarted.enqueue("error", "报错", "失败", "one", "t"); await restarted.tick(); expect(bodies).toHaveLength(3);
});
it("defaults skip schedule success but send failure; type/master switches, overnight quiet hours and 60s cooldown", async () => {
  expect(service.get().events.scheduleComplete).toBe(false);
  service.enqueue("scheduleComplete", "成功", "ok", "1"); service.enqueue("scheduleError", "失败", "error", "2"); await service.tick(); expect(bodies).toHaveLength(1);
  service.enqueue("error", "失败", "error", "3", "thread"); await service.tick();
  service.enqueue("approval", "审批", "approval", "4", "thread"); await service.tick(); expect(bodies).toHaveLength(2);
  now = new Date(now.valueOf() + 60000); service.enqueue("approval", "审批", "approval", "5", "thread"); await service.tick(); expect(bodies).toHaveLength(3);
  service.update({ events: { ...defaultFeishuEvents, error: false } }); service.enqueue("error", "失败", "error", "6"); await service.tick(); expect(bodies).toHaveLength(3);
  service.update({ quietHours: { enabled: true, start: "23:00", end: "08:00" } });
  const cursorBeforeQuiet = outbox.getConsumerCursor("feishu");
  for (const hour of [23, 0, 7]) { now.setHours(hour); service.enqueue("approval", "审批", "approval", "quiet" + hour); await service.tick(); }
  expect(bodies).toHaveLength(3);
  expect(outbox.getConsumerCursor("feishu")).toBe(cursorBeforeQuiet);
  now.setHours(8); service.enqueue("approval", "审批", "approval", "boundary"); await service.tick();
  expect(bodies).toHaveLength(7);
  expect(outbox.getConsumerCursor("feishu")).toBe(outbox.replay().latestCursor);
  service.update({ enabled: false }); service.enqueue("approval", "审批", "approval", "disabled"); await service.tick(); expect(bodies).toHaveLength(7); expect(outbox.getConsumerCursor("feishu")).toBe(outbox.replay().latestCursor);
});
it("redacts titles/body before storage and truncation, seals secrets, leaves ops snapshot byte-identical", async () => {
  const ops = path.join(dir, "modules/ops"); fs.mkdirSync(ops, { recursive: true }); const file = path.join(ops, "alerts-state.json"); fs.writeFileSync(file, '{"active":{"existing":true}}'); const hash = () => createHash("sha256").update(fs.readFileSync(file)).digest("hex"); const before = hash();
  service.update({ signingSecret: "test-signing-secret" });
  const secrets = ["sk-short", webhookUrl, "eyJabc.abc.def", "ghp_abcdef", "Bearer abcdef", "fake-test-token", "test-signing-secret"];
  const injected = secrets.join(" "); service.enqueue("error", injected, injected + "长".repeat(300), "redact"); await service.tick();
  const text = bodies[0].content.text as string; for (const s of secrets) expect(text).not.toContain(s); expect(text).toContain("[REDACTED]"); expect(text.split("\n")[1].length).toBeLessThanOrEqual(120);
  const timestamp = bodies[0].timestamp; expect(bodies[0].sign).toBe(createHmac("sha256", timestamp + "\ntest-signing-secret").digest("base64"));
  for (const f of fs.readdirSync(path.join(dir, "modules/notifications"))) expect(fs.readFileSync(path.join(dir, "modules/notifications", f), "utf8")).not.toContain("open-apis/bot/v2/hook/");
  expect(fs.statSync(path.join(dir, "modules/notifications/feishu-secret.json")).mode & 0o777).toBe(0o600); expect(JSON.stringify(service.get())).not.toContain(webhookUrl); expect(hash()).toBe(before);
  expect(fs.readdirSync(ops)).toEqual(["alerts-state.json"]);
  await new FeishuEvents(dir, outbox, transport).test(); expect(bodies).toHaveLength(2);
});
it.each(["http://open.feishu.cn/open-apis/bot/v2/hook/private", "https://evil.example/private", webhookUrl + "?secret=private", "https://open.feishu.cn.evil.example/private"])("rejects URL without echo: %s", async url => {
  await expect(sendFeishuText({ webhookUrl: url, text: "test", fetch: transport })).rejects.toMatchObject({ status: 400, message: "飞书 Webhook 地址无效" }); expect(bodies).toHaveLength(0);
});
it("subscribes all real domain sources independently of desktop, including bot and gavel validity", async () => {
  service.update({ events: { ...defaultFeishuEvents, scheduleComplete: true }, cooldownSec: 0 });
  const handlers = new Map<string, (p: unknown) => unknown>();
  const thread = { threadId: "t", projectId: "p", entryId: "mock", title: "完成", status: "idle", archived: false, createdAt: "2026-11-27T00:00:00Z", updatedAt: "2026-11-27T00:00:00Z", lastActivityAt: "2026-11-27T00:00:00Z" };
  const deliver = vi.fn((e: any) => outbox.append(e));
  const ctx = { dir, outbox, deliver, events: { on: (name: string, _id: string, fn: (p: unknown) => unknown) => handlers.set(name, fn) }, engine: { meta: { safeSettings: () => ({ notifications: { desktop: false } }) } }, db: { thread: () => ({ ...thread, originKind: "user" }) } } as unknown as KernelContext;
  notifications.init!(ctx);
  // Stop background polling so assertions control each replay deterministically.
  await notifications.dispose();
  for (const [originKind, outcome] of [["user", "ok"], ["schedule", "ok"], ["schedule", "error"], ["bot", "ok"], ["user", "error"]]) handlers.get("thread.settled")!({ thread: { ...thread, threadId: originKind + outcome, originKind }, outcome });
  handlers.get("approval.requested")!({ approvalId: "a", threadId: "t", title: "批准", kind: "tool", rawInput: {}, options: [], createdAt: thread.createdAt });
  handlers.get("gavel.requested")!({ id: "g", capabilityId: "c", caller: "test", category: "destructive_delete", argsDigest: "d", summary: "确认", argsPreview: "{}", createdAt: 1, expiresAt: 600001, status: "pending" });
  handlers.get("job.dead")!({ id: "j", kind: "test", dedupeKey: "j", payload: {}, status: "dead", attempts: 1, maxAttempts: 1, nextRunAt: 0, createdAt: 0, updatedAt: 0, finishedAt: 1 });
  handlers.get("turn_error")!({ threadId: "t", message: "运行失败", eventId: "runtime-error" });
  await service.tick(); expect(bodies).toHaveLength(9); expect(bodies.some(b => b.content.text.includes("10 分钟内有效"))).toBe(true);
  expect(outbox.replay().entries.filter(e => e.source === "feishu").map(e => e.eventType)).toEqual(["complete", "scheduleComplete", "scheduleError", "scheduleComplete", "error", "approval", "gavel", "jobDead", "error"]);
  expect(deliver.mock.calls.some(([e]) => e.source === "desktop")).toBe(false);
});

it("automatically retries failed delivery on its next poll, serializing concurrent ticks", async () => {
  service.enqueue("error", "报错", "retry", "poll"); code = 9499;
  service.start();
  await vi.waitFor(() => expect(bodies).toHaveLength(1));
  expect(outbox.getConsumerCursor("feishu")).toBe(0);
  code = 0;
  await vi.waitFor(() => expect(outbox.getConsumerCursor("feishu")).toBe(1), { timeout: 7000, interval: 50 });
  await Promise.all([service.tick(), service.tick()]); expect(bodies).toHaveLength(2);
});

it("rejects enabling an unconfigured consumer without persisting enabled state", async () => {
  const empty = path.join(dir, "unconfigured"); fs.mkdirSync(empty);
  const fresh = new FeishuEvents(empty, new NotificationOutbox(empty), transport);
  expect(() => fresh.update({ enabled: true })).toThrow("请先填写飞书 Webhook");
  expect(fresh.get()).toMatchObject({ configured: false, enabled: false });
  expect(fs.existsSync(path.join(empty, "modules/notifications/feishu-config.json"))).toBe(false);
  await expect(fresh.test()).rejects.toMatchObject({ status: 409, message: "请先配置飞书 Webhook" });
  expect(fresh.update({ webhookUrl, enabled: true })).toMatchObject({ configured: true, enabled: true });
});
