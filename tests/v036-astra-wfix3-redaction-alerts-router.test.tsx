// @vitest-environment happy-dom
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { WebSocket as WsClient } from "ws";
import { AlertStateStore } from "../src/kernel/alerts/alertStateStore";
import { MarkdownStore } from "../src/kernel/memory/markdownStore";
import { EventBus } from "../src/kernel/eventBus";
import { reconcileSharedSuppressionsWithPeers } from "../src/kernel/modules/notifications";
import { createRouter } from "../src/kernel/modules/router";
import type { KernelContext } from "../src/kernel/modules/context";
import { startIsolatedInboxGateway } from "./helpers/isolatedInboxGateway";
import { startKernel } from "../src/kernel/server";
import { ErrorEnvelopeView } from "../src/renderer/widgets/ChatCore/ChatTranscript";
import { redactDiagnosticForExport } from "../src/renderer/utils/redactionExit";
import {
  buildErrorEnvelope,
  sanitizeErrorText,
  type ErrorEnvelope,
} from "../src/shared/errorEnvelope";
import {
  createRedactionExit,
  registerRedactionSecrets,
} from "../src/shared/redaction";
import { scrubPresignedUrlsForDiagnostic } from "../src/shared/urlPolicy";
import { RemoteKernelClient } from "../src/shared/remoteClient";
import { KernelSnapshot, type WsEventPayload, type WsServerMessage } from "../src/shared/protocol";
import { z } from "zod";
import { ensureTestStorage } from "./testStorage";

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const nodeHttpFetch: typeof fetch = (input, init) =>
  new Promise((resolve, reject) => {
    const target = typeof input === "string" ? new URL(input) : input instanceof URL ? input : new URL(input.url);
    const headers: Record<string, string> = {};
    if (init?.headers) new Headers(init.headers).forEach((v, k) => { headers[k] = v; });
    const req = http.request(target, { method: init?.method ?? "GET", headers, signal: init?.signal ?? undefined }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const respHeaders = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          if (typeof v === "string") respHeaders.set(k, v);
        }
        resolve(new Response(Buffer.concat(chunks).toString("utf8"), { status: res.statusCode ?? 500, headers: respHeaders }));
      });
    });
    req.on("error", reject);
    if (typeof init?.body === "string") req.write(init.body);
    req.end();
  });

function pushAcrossSplits(factory: () => { push(c: string): string; flush(): string }, payload: string, step: number): string {
  const s = factory();
  let out = "";
  for (let i = 0; i < payload.length; i += step) {
    out += s.push(payload.slice(i, i + step));
  }
  return out + s.flush();
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  ensureTestStorage();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("v0.3.6 W-Fix3: A62-05 / A62-06 / A62-07 / A62-08 / A62-18", () => {
  it("A62-05: recordExternalSuppression preserves original snoozedUntil/ackedAt and ignores expired snoozes", () => {
    const dir = makeTempDir("wfix3-alert-store-");
    const store = new AlertStateStore(dir);
    const baseNow = Date.parse("2026-12-10T10:00:00.000Z");
    const originalUntil = "2026-12-11T10:00:00.000Z";
    const originalAckedAt = "2026-12-10T09:30:00.000Z";

    // Seed an active shared alert first (like WSL having observed it before going offline)
    store.reconcile(
      [
        {
          id: "renewal:vps-prod-1",
          nodeId: "wsl-1",
          source: "renewal",
          severity: "warn",
          title: "VPS 续费",
          summary: "即将到期",
        },
      ],
      new Set(),
      baseNow,
    );

    // Delayed reconnect sync arrives 2 hours later with original snoozedUntil -> MUST NOT extend to now + duration!
    const delayedNow = baseNow + 2 * 3_600_000;
    const snoozed = store.recordExternalSuppression({
      id: "renewal:vps-prod-1",
      action: "snooze",
      snoozeReq: { duration: "1d" },
      snoozedUntil: originalUntil,
      now: delayedNow,
    });
    expect(snoozed?.status).toBe("snoozed");
    expect(snoozed?.snoozedUntil).toBe(originalUntil);

    // Expired snoozedUntil must be ignored and NOT written
    const expired = store.recordExternalSuppression({
      id: "renewal:vps-expired",
      action: "snooze",
      snoozeReq: { duration: "1d" },
      snoozedUntil: "2026-12-10T09:00:00.000Z",
      now: delayedNow,
    });
    expect(expired).toBeUndefined();
    expect(store.suppressedIds(delayedNow).has("renewal:vps-expired")).toBe(false);

    // Explicit ackedAt preserved
    const acked = store.recordExternalSuppression({
      id: "morning_decision:m-1",
      action: "ack",
      ackedAt: originalAckedAt,
      now: delayedNow,
    });
    expect(acked?.status).toBe("acked");
    expect(acked?.ackedAt).toBe(originalAckedAt);
  });

  it("A62-05: offline dismissal + reconnect reconciliation syncs shared alerts bidirectionally without blocking fast node", async () => {
    vi.stubEnv("SYN_SECRET_STORE", "file");
    vi.stubEnv("SYN_V2_DISABLE_AUTO_PROBE", "1");
    vi.stubGlobal("fetch", nodeHttpFetch);

    const dir = makeTempDir("wfix3-reconcile-kernel-");
    const kbDir = makeTempDir("wfix3-reconcile-kb-");

    // Seed an urgent shared renewal item so Node A has a shared alert to ack/snooze
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    fs.writeFileSync(
      path.join(kbDir, "续费与成本台账.md"),
      [
        "# 续费与成本台账",
        "",
        "| 分类 | 名称 | 用途/项目 | 计费周期 | 费用(原币) | 下次到期/重置日 | 续费方式 | 风险级 | 状态/备注 |",
        "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
        `| 服务器VPS | 共享对账VPS | 生产 | 年付 | CNY 199 | ${tomorrow} | 手动续费 | P0 | 测试 |`,
      ].join("\n"),
      "utf8",
    );

    const peerPosts: Array<{ url: string; body: Record<string, unknown> }> = [];
    const peerSnoozedUntil = new Date(Date.now() + 12 * 3_600_000).toISOString();
    let peerInboxDelayMs = 0;
    const peerSuppressedKeys: Array<{ key: string; status: "acked" | "snoozed"; until?: string; updatedAt: string }> = [
      { key: "overview_decision:shared-42", status: "snoozed", until: peerSnoozedUntil, updatedAt: new Date().toISOString() },
      { key: "evolution_brief:b1", status: "acked", updatedAt: "2026-12-10T08:00:00.000Z" },
    ];

    const peerServer = http.createServer((req, res) => {
      const reqUrl = req.url ?? "/";
      if (req.method === "GET" && reqUrl === "/api/inbox") {
        const respond = () => {
          res.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify({
              revision: "peer-rev",
              generatedAt: new Date().toISOString(),
              nodeId: "peer-wsl",
              items: [],
              counts: { total: 0, blocked: 0, decisions: 0, reminders: 0, critical: 0, warn: 0, info: 0 },
              sourceErrors: [],
              suppressedKeys: peerSuppressedKeys,
            }),
          );
        };
        if (peerInboxDelayMs > 0) setTimeout(respond, peerInboxDelayMs);
        else respond();
        return;
      }
      if (req.method === "POST" && reqUrl.startsWith("/api/alerts/")) {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
          peerPosts.push({ url: reqUrl, body: parsed });
          res.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify({
              ok: true,
              alert: {
                id: decodeURIComponent(reqUrl.split("/")[3] ?? ""),
                nodeId: "peer-wsl",
                source: "renewal",
                severity: "warn",
                title: "t",
                summary: "s",
                status: reqUrl.endsWith("/snooze") ? "snoozed" : "acked",
                fingerprint: "fp",
                firstSeenAt: new Date().toISOString(),
                lastSeenAt: new Date().toISOString(),
                ackedAt: reqUrl.endsWith("/ack") ? new Date().toISOString() : null,
                snoozedUntil: typeof parsed.snoozedUntil === "string" ? parsed.snoozedUntil : null,
                reopenedAt: null,
                reopenCount: 0,
              },
            }),
          );
        });
        return;
      }
      res.writeHead(404).end("{}");
    });
    await new Promise<void>((resolve) => peerServer.listen(0, "127.0.0.1", () => resolve()));
    onTestFinished(() => new Promise<void>((resolve) => peerServer.close(() => resolve())));
    const peerPort = (peerServer.address() as import("node:net").AddressInfo).port;
    const peerUrl = `http://127.0.0.1:${peerPort}`;

    onTestFinished(await startIsolatedInboxGateway(dir));

    // Start fast Node A with peer initially OFFLINE (nodes.json configured, probe status cached offline)
    const kernel = await startKernel({
      port: 0,
      dataDir: dir,
      kbDir,
      host: "127.0.0.1",
      authToken: "reconcile-tok",
      disableAutoMagpie: true,
      entries: [],
    });
    onTestFinished(() => kernel.dispose());

    const client = new RemoteKernelClient(kernel.baseUrl, { token: "reconcile-tok", fetch: nodeHttpFetch });
    const store = new AlertStateStore(dir);
    // Pre-populate a local-only alert suppression (must NOT be pushed to peer) and an offline-dismissed shared alert
    store.recordExternalSuppression({
      id: "quota:anthropic",
      action: "ack",
      ackedAt: new Date().toISOString(),
    });
    const sharedSnoozeUntil = new Date(Date.now() + 86_400_000).toISOString();
    store.recordExternalSuppression({
      id: "morning_decision:offline-1",
      action: "snooze",
      snoozedUntil: sharedSnoozeUntil,
    });

    // Save peer config; while peer is NOT yet reconciled, Node A snoozes a live shared renewal alert offline
    const inbox = await client.getInbox();
    const renewalItem = inbox.items.find((i) => i.alertId?.startsWith("renewal:") || i.id.startsWith("renewal:"));
    expect(renewalItem).toBeTruthy();
    const renewalKey = renewalItem!.alertId ?? renewalItem!.id;
    const ackRes = await client.ackAlert(renewalKey);
    expect(ackRes.ok).toBe(true);
    expect(peerPosts).toHaveLength(0); // Peer not configured yet -> zero peer calls during fast ack

    // Now configure peer in nodes.json (PUT /api/nodes triggers bus.emit({ type: "nodes-updated" }) -> background reconcile!)
    const updatedConfigs = [
      { nodeId: "local", label: "Local", baseUrl: kernel.baseUrl, isLocal: true, token: "reconcile-tok" },
      { nodeId: "peer-wsl", label: "WSL", baseUrl: peerUrl, isLocal: false, token: "peer-tok" },
    ];
    await client.request("/api/nodes", z.unknown(), {
      method: "PUT",
      body: JSON.stringify({ nodes: updatedConfigs }),
    });

    // Wait for background reconciliation triggered by nodes-updated
    await expect.poll(() => peerPosts.length, { timeout: 4000 }).toBeGreaterThanOrEqual(2);

    // Verify local shared snooze + ack were pushed with original timestamps, while local-only quota:anthropic was NOT pushed
    const pushedUrls = peerPosts.map((p) => decodeURIComponent(p.url));
    expect(pushedUrls.some((u) => u.includes("morning_decision:offline-1/snooze"))).toBe(true);
    expect(pushedUrls.some((u) => u.includes(`${renewalKey}/ack`))).toBe(true);
    expect(pushedUrls.some((u) => u.includes("quota:anthropic"))).toBe(false);

    const snoozePost = peerPosts.find((p) => p.url.includes("morning_decision"))!;
    expect(snoozePost.body.snoozedUntil).toBe(sharedSnoozeUntil);
    expect(snoozePost.body.propagated).toBe(true);

    // Verify bidirectional pull: Peer B's suppressions landed in Node A's AlertStateStore with exact original until
    const pulled = store.listSuppressedEntries(Date.now());
    expect(pulled.find((e) => e.key === "overview_decision:shared-42")).toMatchObject({
      status: "snoozed",
      until: peerSnoozedUntil,
    });
    expect(pulled.find((e) => e.key === "evolution_brief:b1")?.status).toBe("acked");

    // Verify slow peer (>3.5s) NEVER blocks fast node GET /api/inbox
    peerInboxDelayMs = 4000;
    const fakeCtx = {
      dir,
      closing: false,
      shutdown: new AbortController(),
      nodeConfigs: () => updatedConfigs,
      lastNodeStatus: [{ nodeId: "peer-wsl", online: true }],
      bus: { emit: vi.fn() },
    } as unknown as KernelContext;
    const bgPromise = reconcileSharedSuppressionsWithPeers(fakeCtx);
    const t0 = Date.now();
    const fastInbox = await client.getInbox();
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(fastInbox.nodeId).toBeTruthy();
    await bgPromise;

    // Carbon-R5-P1-2: Even when cached lastNodeStatus marks a paired peer as online:false (stale probe-cache),
    // background reconcile MUST still contact the recovered peer and pull/push shared suppressions.
    peerInboxDelayMs = 0;
    const staleStoreDir = makeTempDir("syn-p1-2-stale-offline-");
    const staleStore = new AlertStateStore(staleStoreDir);
    const localOfflineAckUntil = new Date(Date.now() + 3_600_000).toISOString();
    staleStore.recordExternalSuppression({
      id: "morning_decision:stale-peer-1",
      action: "snooze",
      snoozedUntil: localOfflineAckUntil,
    });
    const beforePosts = peerPosts.length;
    const staleOfflineCtx = {
      dir: staleStoreDir,
      closing: false,
      shutdown: new AbortController(),
      nodeConfigs: () => updatedConfigs,
      lastNodeStatus: [{ nodeId: "peer-wsl", online: false }],
      bus: { emit: vi.fn() },
    } as unknown as KernelContext;
    await reconcileSharedSuppressionsWithPeers(staleOfflineCtx);
    // Pulled peer's shared suppressions despite cached online:false
    const stalePulled = staleStore.listSuppressedEntries(Date.now());
    expect(stalePulled.find((e) => e.key === "overview_decision:shared-42")).toMatchObject({
      status: "snoozed",
      until: peerSnoozedUntil,
    });
    expect(stalePulled.find((e) => e.key === "evolution_brief:b1")?.status).toBe("acked");
    // Pushed local offline suppression to recovered peer despite cached online:false
    expect(
      peerPosts.slice(beforePosts).some((p) => decodeURIComponent(p.url).includes("morning_decision:stale-peer-1/snooze")),
    ).toBe(true);
  });

  it("A62-06: EventBus sanitizes real-time & replay frames across chunks for all 4 stream kinds while keeping presigned URLs & bounding LRU", () => {
    const sentinel = "ws_bus_vault_secret_884422";
    const unreg = registerRedactionSecrets([sentinel]);
    onTestFinished(unreg);

    const presigned =
      "https://storage.runwayml.com/upload/clip.mp4?Expires=1893456000&sig=RealSig987&token=RealTok654";
    const skSplitA = "sk-proj-split";
    const skSplitB = "SecretValue9988776655";
    const broadcastFrames: Array<Extract<WsServerMessage, { type: "event" }>> = [];
    const bus = new EventBus((frame) => broadcastFrames.push(frame), 512);

    // 1. assistant-delta with split registered secret, split sk-proj, presigned URL, and trailing suffix flushed on transcript-item
    bus.emit({ type: "assistant-delta", threadId: "t1", itemId: "a1", delta: `code uploadToken=tok1 ${presigned} ` });
    bus.emit({ type: "assistant-delta", threadId: "t1", itemId: "a1", delta: `leak=${sentinel.slice(0, 10)}` });
    bus.emit({ type: "assistant-delta", threadId: "t1", itemId: "a1", delta: `${sentinel.slice(10)} ${skSplitA}` });
    bus.emit({ type: "assistant-delta", threadId: "t1", itemId: "a1", delta: `${skSplitB}` });
    bus.emit({
      type: "transcript-item",
      item: {
        type: "assistant",
        itemId: "a1",
        threadId: "t1",
        text: `final ${sentinel} ${skSplitA}${skSplitB} ${presigned}`,
        status: "completed",
        createdAt: "2026-12-10T10:00:00.000Z",
      },
    });

    // 2. thought-delta flushed on thread-updated non-running
    bus.emit({ type: "thought-delta", threadId: "t2", itemId: "th1", delta: `thinking ${skSplitA}` });
    bus.emit({ type: "thought-delta", threadId: "t2", itemId: "th1", delta: `${skSplitB}` });
    bus.emit({
      type: "thread-updated",
      thread: {
        threadId: "t2",
        projectId: "p1",
        entryId: "claude",
        title: "t",
        status: "idle",
        originKind: "user",
        queuedCount: 0,
        archived: false,
        lastActivityAt: "2026-12-10T10:00:00.000Z",
        createdAt: "2026-12-10T10:00:00.000Z",
        updatedAt: "2026-12-10T10:00:00.000Z",
      },
    });

    // 3. room-stream delta with split secret + done
    bus.emit({
      type: "room-stream",
      roomId: "r1",
      roundId: "rnd1",
      memberId: "m1",
      kind: "blind_answer",
      phase: "delta",
      delta: `ans ${sentinel.slice(0, 8)}`,
      seq: 1,
    });
    bus.emit({
      type: "room-stream",
      roomId: "r1",
      roundId: "rnd1",
      memberId: "m1",
      kind: "blind_answer",
      phase: "delta",
      delta: `${sentinel.slice(8)} ok`,
      seq: 2,
    });
    bus.emit({
      type: "room-stream",
      roomId: "r1",
      roundId: "rnd1",
      memberId: "m1",
      kind: "blind_answer",
      phase: "done",
      seq: 3,
      message: {
        messageId: "msg1",
        kind: "blind_answer",
        roundId: "rnd1",
        mode: "blind",
        content: `ans ${sentinel} ok`,
        memberId: "m1",
        memberLabel: "M1",
        entryId: "claude",
        status: "ok",
        createdAt: "2026-12-10T10:00:00.000Z",
      },
    });

    // 4. terminal-output split secret flushed on terminal-deleted
    bus.emit({ type: "terminal-output", terminalId: "term1", data: `out=${skSplitA}` });
    bus.emit({ type: "terminal-output", terminalId: "term1", data: `${skSplitB}` });
    bus.emit({ type: "terminal-deleted", terminalId: "term1" });

    // Check BOTH live broadcast AND replay!
    const replayed: WsServerMessage[] = [];
    bus.replay(bus.epoch, 0, (f) => replayed.push(f));
    const replayedEvents = replayed.filter((f): f is Extract<WsServerMessage, { type: "event" }> => f.type === "event");
    expect(replayedEvents).toEqual(broadcastFrames);

    const allSerialized = JSON.stringify(broadcastFrames);
    expect(allSerialized).not.toContain(sentinel);
    expect(allSerialized).not.toContain(`${skSplitA}${skSplitB}`);
    expect(allSerialized).toContain(presigned);
    expect(allSerialized).toContain("uploadToken=tok1");

    const assistantDeltas = broadcastFrames
      .map((f) => f.event)
      .filter((e): e is Extract<WsEventPayload, { type: "assistant-delta" }> => e.type === "assistant-delta")
      .map((e) => e.delta)
      .join("");
    expect(assistantDeltas).toContain("[REDACTED]");
    expect(assistantDeltas).toContain(presigned);

    const thoughtDeltas = broadcastFrames
      .map((f) => f.event)
      .filter((e): e is Extract<WsEventPayload, { type: "thought-delta" }> => e.type === "thought-delta")
      .map((e) => e.delta)
      .join("");
    expect(thoughtDeltas).toBe("thinking [REDACTED]");

    const termDeltas = broadcastFrames
      .map((f) => f.event)
      .filter((e): e is Extract<WsEventPayload, { type: "terminal-output" }> => e.type === "terminal-output")
      .map((e) => e.data)
      .join("");
    expect(termDeltas).toBe("out=[REDACTED]");

    // Bounded LRU <= 256: emitting 270 distinct streams stays bounded
    for (let i = 0; i < 270; i++) {
      bus.emit({ type: "assistant-delta", threadId: `lru-${i}`, itemId: "i1", delta: `msg ${i} ` });
    }
    const streamsMap = (bus as unknown as { streams: Map<string, unknown> }).streams;
    expect(streamsMap.size).toBeLessThanOrEqual(256);
  });

  it("A62-06: real startKernel WS live push and lastSeenSeq=0 replay redact split secrets before ws.send", async () => {
    vi.stubEnv("SYN_SECRET_STORE", "file");
    vi.stubEnv("SYN_V2_DISABLE_AUTO_PROBE", "1");
    const sentinel = "ws_live_kernel_secret_773311";
    const unreg = registerRedactionSecrets([sentinel]);
    onTestFinished(unreg);

    const dir = makeTempDir("wfix3-ws-kernel-");
    const kbDir = makeTempDir("wfix3-ws-kb-");
    const kernel = await startKernel({
      port: 0,
      dataDir: dir,
      kbDir,
      host: "127.0.0.1",
      authToken: "ws-redaction-tok",
      disableAutoMagpie: true,
      entries: [],
    });
    onTestFinished(() => kernel.dispose());

    const client = new RemoteKernelClient(kernel.baseUrl, { token: "ws-redaction-tok", fetch: nodeHttpFetch });
    const snap = await client.request("/api/snapshot", KernelSnapshot);
    const ticket1 = await client.request("/api/ws-ticket", z.object({ ticket: z.string() }), { method: "POST" });
    const ws1 = new WsClient(`${kernel.baseUrl.replace(/^http/, "ws")}/ws?ticket=${encodeURIComponent(ticket1.ticket)}`);
    const liveFrames: WsServerMessage[] = [];
    await new Promise<void>((resolve, reject) => {
      ws1.on("open", () => resolve());
      ws1.on("error", reject);
    });
    ws1.on("message", (raw) => {
      liveFrames.push(JSON.parse(raw.toString("utf8")) as WsServerMessage);
    });
    onTestFinished(() => ws1.close());

    const presigned = "https://s3.amazonaws.com/b/k?X-Amz-Signature=deadbeef&X-Amz-Date=20261210T000000Z";
    const proj = await client.request("/api/projects", z.object({ projectId: z.string() }), {
      method: "POST",
      body: JSON.stringify({ name: "ws-redaction-proj", cwd: dir }),
    });
    const scriptPath = path.join(dir, "stream-secret.mjs");
    fs.writeFileSync(
      scriptPath,
      [
        `const s = ${JSON.stringify(sentinel)};`,
        `const u = ${JSON.stringify(presigned)};`,
        `process.stdout.write("url=" + u + " secret=" + s.slice(0, 12));`,
        `setTimeout(() => { process.stdout.write(s.slice(12) + "!\\n"); process.exit(0); }, 40);`,
      ].join("\n"),
    );
    const term = await client.request("/api/terminals", z.object({ terminalId: z.string() }), {
      method: "POST",
      body: JSON.stringify({ projectId: proj.projectId }),
    });
    expect(term.terminalId).toBeTruthy();
    await client.request(`/api/terminals/${encodeURIComponent(term.terminalId)}/input`, z.object({ ok: z.boolean() }), {
      method: "POST",
      body: JSON.stringify({ data: `${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)}; exit 0\n` }),
    });

    await expect
      .poll(
        () =>
          liveFrames.some(
            (f) =>
              f.type === "event" &&
              f.event.type === "terminal-updated" &&
              f.event.terminal.terminalId === term.terminalId &&
              f.event.terminal.status === "exited",
          ),
        { timeout: 5000 },
      )
      .toBe(true);
    const liveSerialized = JSON.stringify(liveFrames);
    expect(liveSerialized).not.toContain(sentinel);
    expect(liveSerialized).toContain("[REDACTED]!");
    expect(liveSerialized).toContain(presigned);

    // Reconnect with lastSeenSeq=0 -> replay from EventBus ring
    const ticket2 = await client.request("/api/ws-ticket", z.object({ ticket: z.string() }), { method: "POST" });
    const ws2 = new WsClient(
      `${kernel.baseUrl.replace(/^http/, "ws")}/ws?ticket=${encodeURIComponent(ticket2.ticket)}&epoch=${encodeURIComponent(snap.epoch)}&lastSeenSeq=0`,
    );
    const replayFrames: WsServerMessage[] = [];
    ws2.on("message", (raw) => {
      replayFrames.push(JSON.parse(raw.toString("utf8")) as WsServerMessage);
    });
    await new Promise<void>((resolve, reject) => {
      ws2.on("open", () => resolve());
      ws2.on("error", reject);
    });
    onTestFinished(() => ws2.close());

    await expect
      .poll(
        () =>
          replayFrames.some(
            (f) =>
              f.type === "event" &&
              f.event.type === "terminal-updated" &&
              f.event.terminal.terminalId === term.terminalId &&
              f.event.terminal.status === "exited",
          ),
        { timeout: 3000 },
      )
      .toBe(true);
    const replaySerialized = JSON.stringify(replayFrames);
    expect(replaySerialized).not.toContain(sentinel);
    expect(replaySerialized).toContain("[REDACTED]!");
    expect(replaySerialized).toContain(presigned);
  });

  it("A62-07: Tier 1 diagnostic scrubs presigned signatures while Tier 2 business and Tier 3 targeted remain verbatim", () => {
    const awsUrl =
      "https://bucket.s3.amazonaws.com/path/video.mp4?X-Amz-Date=20261210T000000Z&X-Amz-SignedHeaders=host&X-Amz-Credential=AKIASECRET123&X-Amz-Security-Token=SessionSecretXYZ&X-Amz-Signature=SigHex998877&requestId=req-123";
    const gcsUrl =
      "https://storage.googleapis.com/b/o?GoogleAccessId=svc@proj.iam.gserviceaccount.com&Expires=1893456000&X-Goog-Signature=GcsSig4455";
    const genericPresigned =
      "https://uploads.example.com/pkg.tgz?Expires=1893456000&requestId=req-99&sig=SigSecret11&signature=SigSecret22&token=TokSecret33";
    const normalUrl = "https://example.com/docs?token=publicShare&requestId=req-1";

    const scrubbed = scrubPresignedUrlsForDiagnostic(`${awsUrl} ${gcsUrl} ${genericPresigned} ${normalUrl}`);
    expect(scrubbed).toContain("https://bucket.s3.amazonaws.com/path/video.mp4?");
    expect(scrubbed).toContain("X-Amz-Date=20261210T000000Z");
    expect(scrubbed).toContain("X-Amz-SignedHeaders=host");
    expect(scrubbed).toContain("requestId=req-123");
    expect(scrubbed).toContain("X-Amz-Credential=[REDACTED]");
    expect(scrubbed).toContain("X-Amz-Security-Token=[REDACTED]");
    expect(scrubbed).toContain("X-Amz-Signature=[REDACTED]");
    expect(scrubbed).not.toContain("AKIASECRET123");
    expect(scrubbed).not.toContain("SessionSecretXYZ");
    expect(scrubbed).not.toContain("SigHex998877");

    expect(scrubbed).toContain("GoogleAccessId=[REDACTED]");
    expect(scrubbed).toContain("X-Goog-Signature=[REDACTED]");
    expect(scrubbed).not.toContain("GcsSig4455");

    expect(scrubbed).toContain("Expires=1893456000");
    expect(scrubbed).toContain("requestId=req-99");
    expect(scrubbed).toContain("sig=[REDACTED]");
    expect(scrubbed).toContain("signature=[REDACTED]");
    expect(scrubbed).toContain("token=[REDACTED]");
    expect(scrubbed).not.toContain("SigSecret11");
    expect(scrubbed).not.toContain("TokSecret33");
    expect(scrubbed).toContain(normalUrl);

    const exit = createRedactionExit("kernel");
    // Tier 1 diagnostic text & stream
    const diagStreamOut = pushAcrossSplits(() => exit.createDiagnosticStream(), `url=${awsUrl} ok`, 4);
    expect(diagStreamOut).toContain("X-Amz-Signature=[REDACTED]");
    expect(diagStreamOut).toContain("X-Amz-Date=20261210T000000Z");
    expect(diagStreamOut).not.toContain("SigHex998877");

    // Tier 2 business text & stream remain verbatim
    expect(exit.businessText(awsUrl)).toBe(awsUrl);
    expect(pushAcrossSplits(() => exit.createBusinessStream(), `url=${awsUrl} ok`, 4)).toBe(`url=${awsUrl} ok`);

    // Tier 3 targeted unwrap verbatim vs toDiagnosticCopy scrubbed
    const targeted = exit.targeted({ url: awsUrl }, "upstream");
    expect(targeted.unwrap().url).toBe(awsUrl);
    const diagCopy = targeted.toDiagnosticCopy();
    expect(diagCopy.url).toContain("X-Amz-Signature=[REDACTED]");
    expect(diagCopy.url).toContain("X-Amz-Date=20261210T000000Z");
    expect(diagCopy.url).not.toContain("SigHex998877");
  });

  it("A62-08: errorEnvelope uses redactDiagnosticText and ErrorEnvelopeView clipboard export calls redactDiagnosticForExport", async () => {
    const vaultSecret = "unprefixed_vault_box_secret_a62_08";
    const unreg = registerRedactionSecrets([vaultSecret]);
    onTestFinished(unreg);

    const presigned =
      "https://bucket.s3.amazonaws.com/trace.log?X-Amz-Date=20261210T000000Z&X-Amz-Credential=AKIACRED&X-Amz-Security-Token=TokVal&X-Amz-Signature=SigVal123";

    // 1. sanitizeErrorText & buildErrorEnvelope automatically redact registered secrets & scrub presigned signatures WITHOUT extraMask
    const sanitized = sanitizeErrorText(`boom ${vaultSecret} link=${presigned}`);
    expect(sanitized).not.toContain(vaultSecret);
    expect(sanitized).not.toContain("SigVal123");
    expect(sanitized).toContain("X-Amz-Signature=[REDACTED]");
    expect(sanitized).toContain("X-Amz-Date=20261210T000000Z");

    const envelope: ErrorEnvelope = buildErrorEnvelope({
      source: "gateway",
      message: `upstream failed: ${vaultSecret} ${presigned}`,
      callId: "call-a62-08",
      status: 502,
      code: "bad_gateway",
    });
    expect(envelope.redactedText).not.toContain(vaultSecret);
    expect(envelope.redactedText).not.toContain("SigVal123");
    expect(envelope.redactedText).toContain("X-Amz-Signature=[REDACTED]");

    // 2. ErrorEnvelopeView clipboard copy routes through redactDiagnosticForExport
    let copiedText = "";
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: vi.fn(async (text: string) => {
          copiedText = text;
        }),
      },
    });

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    onTestFinished(() => {
      act(() => root.unmount());
      container.remove();
    });

    const rawMessage = `error ${vaultSecret} ${presigned}`;
    await act(async () => {
      root.render(h(ErrorEnvelopeView, { message: rawMessage, envelope }));
    });
    const copyBtn = container.querySelector<HTMLButtonElement>('[data-copy-error-diagnostic="true"]')!;
    expect(copyBtn).toBeTruthy();
    await act(async () => {
      copyBtn.click();
    });

    expect(copiedText).toContain("call-a62-08");
    expect(copiedText).toContain("X-Amz-Signature=[REDACTED]");
    expect(copiedText).not.toContain(vaultSecret);
    expect(copiedText).not.toContain("SigVal123");
    expect(copiedText).toBe(redactDiagnosticForExport(copiedText));
  });

  it("A62-18: router executes generic req.onReceipt hooks with zero morning-report business logic", async () => {
    // 1. Structural check: router.ts no longer embeds morning-report business side effects
    const routerSource = fs.readFileSync(
      path.resolve(process.cwd(), "src/kernel/modules/router.ts"),
      "utf8",
    );
    expect(routerSource).not.toContain("saveMorningAction");
    expect(routerSource.slice(routerSource.indexOf("const actionReceipt ="))).not.toContain("publishMemory");
    expect(routerSource.slice(routerSource.indexOf("const actionReceipt ="))).not.toContain("undo_morning_change");
    expect(routerSource.slice(routerSource.indexOf("const actionReceipt ="))).not.toContain("decide_morning_item");

    // 2. End-to-end morning decide via startKernel still saves morning action, publishes memory-updated, and returns auditId + receipt
    vi.stubEnv("SYN_SECRET_STORE", "file");
    vi.stubEnv("SYN_V2_DISABLE_AUTO_PROBE", "1");
    vi.stubGlobal("fetch", nodeHttpFetch);
    const dir = makeTempDir("wfix3-morning-kernel-");
    const kbDir = makeTempDir("wfix3-morning-kb-");
    fs.writeFileSync(
      path.join(kbDir, "总览.md"),
      "## 在跑\n### 甲\n- 等他定：选择数据库方案。\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(kbDir, "教训.md"),
      "## 经验\n- 旧条目\n",
      "utf8",
    );

    const kernel = await startKernel({
      port: 0,
      dataDir: dir,
      kbDir,
      host: "127.0.0.1",
      authToken: "morning-tok",
      disableAutoMagpie: true,
      entries: [],
    });
    onTestFinished(() => kernel.dispose());

    const client = new RemoteKernelClient(kernel.baseUrl, { token: "morning-tok", fetch: nodeHttpFetch });
    const snap = await client.request("/api/snapshot", KernelSnapshot);
    const ticket = await client.request("/api/ws-ticket", z.object({ ticket: z.string() }), { method: "POST" });
    const ws = new WsClient(
      `${kernel.baseUrl.replace(/^http/, "ws")}/ws?ticket=${encodeURIComponent(ticket.ticket)}&epoch=${encodeURIComponent(snap.epoch)}&lastSeenSeq=0`,
    );
    const wsEvents: WsEventPayload[] = [];
    await new Promise<void>((resolve, reject) => {
      ws.on("open", () => resolve());
      ws.on("error", reject);
    });
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf8")) as WsServerMessage;
      if (msg.type === "event") wsEvents.push(msg.event);
    });
    onTestFinished(() => ws.close());

    const report = await client.request(
      "/api/overview/morning-report",
      z.object({
        pendingDecisions: z.array(z.object({ decisionId: z.string(), text: z.string() })),
      }),
    );
    expect(report.pendingDecisions.length).toBeGreaterThanOrEqual(1);
    const decisionId = report.pendingDecisions[0].decisionId;

    const decideRes = await client.request(
      "/api/overview/morning-report/decide",
      z.object({
        decisionId: z.string(),
        changeId: z.string(),
        auditId: z.string(),
        receipt: z.object({ auditId: z.string() }),
      }),
      {
        method: "POST",
        body: JSON.stringify({ decisionId, decision: "选用 SQLite" }),
      },
    );
    expect(decideRes.auditId).toBe(decideRes.receipt.auditId);
    const afterReport = await client.request(
      "/api/overview/morning-report",
      z.object({ pendingDecisions: z.array(z.object({ decisionId: z.string() })) }),
    );
    expect(afterReport.pendingDecisions.some((d) => d.decisionId === decisionId)).toBe(false);
    await expect
      .poll(() => wsEvents.some((e) => e.type === "memory-updated" && e.reason === "decide_morning_item"), { timeout: 3000 })
      .toBe(true);

    // Also verify undo_morning_change via req.onReceipt
    new MarkdownStore(dir, kbDir).writeDoc("教训.md", "## 经验\n- 新条目\n", {
      by: "automation",
      summary: "自动更新教训",
    });
    const reportWithChange = await client.request(
      "/api/overview/morning-report",
      z.object({
        changes: z.array(z.object({ entryId: z.string(), currentFileHash: z.string(), summary: z.string() })),
      }),
    );
    const entry = reportWithChange.changes.find((c) => c.summary === "新条目");
    expect(entry).toBeTruthy();
    const undoRes = await client.request(
      "/api/overview/morning-report/undo",
      z.object({
        entryId: z.string(),
        changeId: z.string(),
        auditId: z.string(),
        receipt: z.object({ auditId: z.string() }),
      }),
      {
        method: "POST",
        body: JSON.stringify({ entryId: entry!.entryId, expectedFileHash: entry!.currentFileHash }),
      },
    );
    expect(undoRes.auditId).toBe(undoRes.receipt.auditId);
    await expect
      .poll(() => wsEvents.some((e) => e.type === "memory-updated" && e.reason === "undo_morning_change"), { timeout: 3000 })
      .toBe(true);

    // 3. Generic router export check
    expect(typeof createRouter).toBe("function");
  });
});
