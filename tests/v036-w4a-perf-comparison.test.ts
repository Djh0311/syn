// @vitest-environment happy-dom
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import WsClient from "ws";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { readLocalCallerToken } from "../src/kernel/authStore";
import { startKernel } from "../src/kernel/server";
import * as wb from "../src/renderer/store/workbenchStore";
import {
  resetSharedInboxCacheForTest,
  useNodeInboxSlices,
  useP0BlockerSummary,
  useSiteAttentionCount,
} from "../src/renderer/store/useSiteAttentionCount";
import type { InboxItem, InboxResponse } from "../src/shared/protocol";
import {
  createRedactionExit,
  redactBusinessText,
  registerRedactionSecrets,
} from "../src/shared/redaction";
import { ensureTestStorage } from "./testStorage";

function readSelfFdCount(): number {
  return fs.readdirSync(`/proc/${process.pid}/fd`).length;
}

function httpRequestClose(url: string, opts: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: Number(parsed.port),
        path: parsed.pathname + parsed.search,
        method: opts.method ?? "GET",
        agent: false,
        headers: {
          connection: "close",
          ...(opts.headers ?? {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.from(c)));
        res.on("end", () => {
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") });
        });
      },
    );
    req.on("error", reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

function makeInbox(nodeId: string, items: Partial<InboxItem>[]): InboxResponse {
  const fullItems: InboxItem[] = items.map((item, idx) => ({
    id: item.id ?? `${nodeId}-item-${idx}`,
    group: item.group ?? "decisions",
    sourceKind: item.sourceKind ?? "unified_alert",
    sourceLabel: item.sourceLabel ?? "告警",
    severity: item.severity ?? "warn",
    title: item.title ?? `Item ${idx}`,
    summary: item.summary ?? "summary",
    nodeId,
    timestamp: item.timestamp ?? "2026-12-11T00:00:00.000Z",
    status: "active",
    ...(item.alertId ? { alertId: item.alertId } : {}),
    ...(item.payload ? { payload: item.payload } : {}),
  }));
  return {
    revision: `rev-${nodeId}-${fullItems.length}`,
    generatedAt: "2026-12-11T00:00:00.000Z",
    nodeId,
    items: fullItems,
    counts: {
      total: fullItems.length,
      blocked: fullItems.filter((i) => i.group === "blocked").length,
      decisions: fullItems.filter((i) => i.group === "decisions").length,
      reminders: fullItems.filter((i) => i.group === "reminders").length,
      critical: fullItems.filter((i) => i.severity === "critical").length,
      warn: fullItems.filter((i) => i.severity === "warn").length,
      info: fullItems.filter((i) => i.severity === "info").length,
    },
    sourceErrors: [],
  };
}

describe("v0.3.6 W4A-1 performance & stability regression checks", () => {
  let prevState: ReturnType<typeof wb.useWorkbench.getState> | undefined;

  afterEach(() => {
    vi.restoreAllMocks();
    resetSharedInboxCacheForTest();
    if (prevState) {
      wb.useWorkbench.setState(prevState, true);
      prevState = undefined;
    }
  });

  it("keeps FD count and heap bounded across multi-concurrent WS + streaming API waves", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "syn-w4a-stream-"));
    onTestFinished(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const dataDir = path.join(tmp, "data");
    const kbDir = path.join(tmp, "kb");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(kbDir, { recursive: true });

    const server = await startKernel({
      dataDir,
      kbDir,
      port: 0,
      host: "127.0.0.1",
      disableAutoMagpie: true,
      entries: [],
    });
    onTestFinished(() => server.dispose());

    const token = readLocalCallerToken(dataDir, "desktop") ?? "";
    const authHeaders = { authorization: `Bearer ${token}` };

    // Warm one request to stabilize SQLite / initial handles before reading baseline FD count
    const warm = await httpRequestClose(`${server.baseUrl}/api/snapshot`, { headers: authHeaders });
    expect(warm.status).toBe(200);
    await new Promise((r) => setTimeout(r, 80));

    const baselineFd = readSelfFdCount();
    const baselineHeapMB = process.memoryUsage().heapUsed / 1048576;

    for (let wave = 0; wave < 2; wave++) {
      // Open 12 concurrent WS clients
      const wsClients: WsClient[] = [];
      for (let i = 0; i < 12; i++) {
        const ticketRes = await httpRequestClose(`${server.baseUrl}/api/ws-ticket`, {
          method: "POST",
          headers: authHeaders,
        });
        expect(ticketRes.status).toBe(200);
        const ticket = JSON.parse(ticketRes.body).ticket as string;
        const ws = new WsClient(`ws://127.0.0.1:${server.port}/ws?ticket=${encodeURIComponent(ticket)}`, {
          headers: { origin: server.baseUrl },
        });
        await once(ws, "open");
        wsClients.push(ws);
      }

      // Burst 24 concurrent HTTP + WS broadcast notification requests
      const reqs = Array.from({ length: 24 }, (_, idx) =>
        idx % 6 === 5
          ? httpRequestClose(`${server.baseUrl}/api/notifications`, {
              method: "POST",
              headers: { ...authHeaders, "content-type": "application/json" },
              body: JSON.stringify({
                title: `Wave ${wave} burst ${idx}`,
                message: `Streaming redaction chunk ${"data ".repeat(20)}`,
                level: "info",
                dedupKey: `w4a-stream-${wave}-${idx}`,
              }),
            })
          : httpRequestClose(`${server.baseUrl}/api/snapshot`, { headers: authHeaders }),
      );
      const responses = await Promise.all(reqs);
      for (const res of responses) {
        expect(res.status).toBeGreaterThanOrEqual(200);
        expect(res.status).toBeLessThan(300);
      }

      // Close all 12 WS clients cleanly
      await Promise.all(
        wsClients.map(async (ws) => {
          if (ws.readyState === WsClient.CLOSED) return;
          const closed = once(ws, "close");
          ws.close();
          await Promise.race([closed, new Promise((r) => setTimeout(r, 1500))]);
        }),
      );
      await new Promise((r) => setTimeout(r, 120));
    }

    const settledFd = readSelfFdCount();
    const settledHeapMB = process.memoryUsage().heapUsed / 1048576;
    expect(settledFd - baselineFd).toBeLessThanOrEqual(6);
    expect(settledHeapMB - baselineHeapMB).toBeLessThan(80);
  }, 30_000);

  it("keeps redaction hot-path fast on large 150-thread/250-turn JSON payloads while preserving presigned URLs", () => {
    const secrets = Array.from({ length: 32 }, (_, i) => `vault_registered_secret_${i}_9988776655`);
    const unregister = registerRedactionSecrets(secrets);
    onTestFinished(unregister);

    const exit = createRedactionExit("kernel");
    const presigned =
      "https://runwayml.s3.amazonaws.com/uploads/video.mp4?X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20261201%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Security-Token=FQoGZXIvYXdzEBYaDKfakeSessionTokenValue&X-Amz-Signature=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    const cleanThreads = Array.from({ length: 150 }, (_, i) => ({
      threadId: `thread-${i}`,
      title: `Thread ${i} discussion`,
      status: "idle",
      summary: "ordinary text ".repeat(12),
    }));
    const cleanTurns = Array.from({ length: 250 }, (_, i) => ({
      itemId: `item-${i}`,
      type: i % 2 === 0 ? "user" : "assistant",
      text: `Turn ${i} payload ${"lorem ipsum dolor sit amet ".repeat(16)}`,
    }));
    const cleanPayload = { threads: cleanThreads, items: cleanTurns, uploadUrl: presigned };
    const cleanJsonText = JSON.stringify(cleanPayload);

    // Warmup JIT
    exit.businessJson(cleanPayload);
    redactBusinessText(cleanJsonText);

    const t0 = performance.now();
    for (let i = 0; i < 20; i++) {
      const out = exit.businessJson(cleanPayload);
      expect(out.length).toBe(cleanJsonText.length);
    }
    const cleanElapsedMs = performance.now() - t0;
    expect(cleanElapsedMs).toBeLessThan(250);

    // Verify correctness when a secret and sk-proj token ARE present alongside a presigned URL
    const dirtyPayload = {
      ...cleanPayload,
      leaked: `bad=${secrets[0]} and sk-proj-kernel0123456789abcdefghijk`,
    };
    const dirtyOut = exit.businessJson(dirtyPayload);
    expect(dirtyOut).toContain(presigned);
    expect(dirtyOut).not.toContain(secrets[0]);
    expect(dirtyOut).not.toContain("sk-proj-kernel0123456789abcdefghijk");
    expect(dirtyOut).toContain("[REDACTED]");
  });

  it("backfills fast node attention count immediately without waiting on slow or offline peers", async () => {
    ensureTestStorage();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    prevState = wb.useWorkbench.getState();
    resetSharedInboxCacheForTest();

    let resolveSlow!: (res: InboxResponse) => void;
    let fastCallCount = 0;
    const fastInbox = makeInbox("fast-local", [
      { id: "fast-1", group: "blocked", sourceKind: "unified_alert", severity: "critical", alertId: "fast-1" },
      { id: "fast-2", group: "decisions", sourceKind: "renewal", severity: "warn", alertId: "fast-2" },
    ]);
    const slowInbox = makeInbox("slow-remote", [
      { id: "slow-1", group: "blocked", sourceKind: "unified_alert", severity: "critical", alertId: "slow-1" },
      { id: "slow-2", group: "decisions", sourceKind: "unified_alert", severity: "warn", alertId: "slow-2" },
    ]);

    vi.spyOn(wb, "governanceClient").mockImplementation((nodeId: string) => {
      if (nodeId === "fast-local") {
        return {
          getInbox: async () => {
            fastCallCount++;
            if (fastCallCount === 1) return fastInbox;
            throw new Error("transient fast node error");
          },
        } as never;
      }
      if (nodeId === "slow-remote") {
        return {
          getInbox: () =>
            new Promise<InboxResponse>((resolve) => {
              resolveSlow = resolve;
            }),
        } as never;
      }
      return {
        getInbox: async () => {
          throw new Error("connect ECONNREFUSED 127.0.0.1:1");
        },
      } as never;
    });

    wb.useWorkbench.setState({
      nodes: {
        "fast-local": {
          config: { nodeId: "fast-local", label: "Fast Local", baseUrl: "http://127.0.0.1:1", token: "t", isLocal: true },
          status: "online",
        },
        "slow-remote": {
          config: { nodeId: "slow-remote", label: "Slow Remote", baseUrl: "http://127.0.0.1:2", token: "t", isLocal: false },
          status: "online",
        },
        "offline-remote": {
          config: { nodeId: "offline-remote", label: "Offline Remote", baseUrl: "http://127.0.0.1:3", token: "t", isLocal: false },
          status: "online",
        },
      },
    });

    let count = 0;
    let p0Total = 0;
    let loading = true;
    let sliceKeys: string[] = [];

    function Probe() {
      const nodes = wb.useWorkbench((s) => s.nodes);
      const slices = useNodeInboxSlices(nodes, "fast-local");
      count = useSiteAttentionCount(nodes, "fast-local");
      p0Total = useP0BlockerSummary(nodes, "fast-local").total;
      loading = slices.loading;
      sliceKeys = Object.keys(slices.slicesByNode);
      return null;
    }

    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    onTestFinished(() => {
      act(() => root.unmount());
      host.remove();
    });

    const t0 = performance.now();
    await act(async () => {
      root.render(h(Probe));
      await Promise.resolve();
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(sliceKeys).toContain("fast-local"));
    const fastLatencyMs = performance.now() - t0;

    // Fast node rendered immediately (<200ms) while slow-remote is still pending
    expect(fastLatencyMs).toBeLessThan(200);
    expect(count).toBe(2);
    expect(p0Total).toBe(1);
    expect(sliceKeys).toContain("offline-remote");
    expect(loading).toBe(true);

    // Resolve slow peer -> merged count advances to 4 and loading finishes
    await act(async () => {
      resolveSlow(slowInbox);
      await Promise.resolve();
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(loading).toBe(false));
    expect(count).toBe(4);
    expect(p0Total).toBe(2);

    // Trigger another refresh where fast-local transiently errors: retained fast-local slice must NOT zero out
    await act(async () => {
      wb.useWorkbench.setState((s) => ({ alertsVersion: (s.alertsVersion ?? 0) + 1 }));
      await Promise.resolve();
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(fastCallCount).toBe(2));
    expect(count).toBeGreaterThanOrEqual(2);
  });
});
