// @vitest-environment happy-dom
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  fetchApiKeyProviderModels,
  getApiKeyProvider,
  getApiKeyProviderSecret,
  listApiKeyProviders,
  listEnabledApiKeyCatalogModels,
  upsertApiKeyProvider,
} from "../src/account-gateway/apiKeyProviders";
import { McpVault } from "../src/account-gateway/mcpVault";
import {
  readApiKeyProviderMetadataUnlocked,
  readApiKeyProviderSecretsUnlocked,
  readMcpVaultUnlocked,
  resolveCredentialStorePaths,
} from "../src/infra/gateway/credentialBundleOwner";
import {
  AlertStateStore,
  shouldSuppressionOverwrite,
} from "../src/kernel/alerts/alertStateStore";
import { buildInboxReadModel } from "../src/kernel/alerts/inboxReadModel";
import {
  deliverCredentialSyncEnvelopeViaOwner,
  syncCredentialsWithPeers,
} from "../src/kernel/credentialSync";
import {
  handle as handleNotifications,
  reconcileSharedSuppressionsWithPeers,
} from "../src/kernel/modules/notifications";
import {
  createPeerBridge,
  DEFAULT_PEER_BACKOFF_SCHEDULE_MS,
  getPeerBridge,
  markPeerOnline,
  PeerBackoffError,
  resetPeerBridgeForTest,
} from "../src/kernel/peerBridge";
import { BrowserEngineManager, type BrowserViewAdapter, type HostWindowAdapter } from "../src/main/browser/browserManager";
import { proxyTimeoutMs } from "../src/main/proxyTimeout";
import { createSpotlight, TrustedWindows } from "../src/main/spotlightWindow";
import { attachRendererGoneGuard } from "../src/main/stabilityGuards";
import {
  fetchAllNodesTrayThreads,
  markTrayNodeOnline,
  resetTrayNodeBackoffForTest,
  TRAY_OFFLINE_BACKOFF_SCHEDULE_MS,
  TrayNodeBackoffTracker,
} from "../src/main/trayTicker";
import {
  mergeMultiNodeInbox,
  summarizeActionableSiteAttentionMultiNode,
  summarizeP0BlockersMultiNode,
  type NodeInboxSlice,
} from "../src/renderer/store/unifiedInbox";
import {
  resetSharedInboxCacheForTest,
  useNodeInboxSlices,
  useP0BlockerSummary,
  useSiteAttentionCount,
  useSiteAttentionSummary,
} from "../src/renderer/store/useSiteAttentionCount";
import * as wb from "../src/renderer/store/workbenchStore";
import type { InboxItem, InboxResponse, KernelSnapshot, MachineNodeConfig } from "../src/shared/protocol";
import { ensureTestStorage } from "./testStorage";

function makeTempDir(prefix: string): string {
  vi.stubEnv("SYN_SECRET_STORE", "file");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const nodeHttpFetch: typeof fetch = (input, init) =>
  new Promise((resolve, reject) => {
    const target =
      typeof input === "string" ? new URL(input) : input instanceof URL ? input : new URL(input.url);
    const headers: Record<string, string> = {};
    if (init?.headers) new Headers(init.headers).forEach((v, k) => { headers[k] = v; });
    const req = http.request(target, { method: init?.method ?? "GET", headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const respHeaders = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          if (Array.isArray(v)) respHeaders.set(k, v.join(", "));
          else if (v !== undefined) respHeaders.set(k, v);
        }
        resolve(new Response(Buffer.concat(chunks), { status: res.statusCode ?? 200, headers: respHeaders }));
      });
    });
    req.on("error", reject);
    if (init?.signal) {
      if (init.signal.aborted) {
        req.destroy(init.signal.reason instanceof Error ? init.signal.reason : new Error("Aborted"));
        return;
      }
      init.signal.addEventListener("abort", () => {
        req.destroy(init.signal!.reason instanceof Error ? init.signal!.reason : new Error("Aborted"));
      }, { once: true });
    }
    if (typeof init?.body === "string") req.write(init.body);
    req.end();
  });

async function startHttpMockServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, bodyText: string) => void | Promise<void>,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    await handler(req, res, Buffer.concat(chunks).toString("utf8"));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  const close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  onTestFinished(close);
  return { url: `http://127.0.0.1:${port}`, close };
}

function writeTestStorageId(dataDir: string): string {
  const storageId = randomUUID();
  const gwDir = path.join(dataDir, "account-gateway");
  fs.mkdirSync(gwDir, { recursive: true, mode: 0o700 });
  const file = path.join(gwDir, "storage-id.json");
  fs.writeFileSync(file, JSON.stringify({ storageId }), { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return storageId;
}

function makeInbox(
  nodeId: string,
  items: Array<InboxItem & { sharedScope?: boolean }>,
  suppressedKeys?: InboxResponse["suppressedKeys"],
): InboxResponse {
  return {
    revision: "rev-test",
    nodeId,
    generatedAt: "2026-12-11T10:00:00.000Z",
    counts: {
      blocked: items.filter((i) => i.group === "blocked").length,
      decisions: items.filter((i) => i.group === "decisions").length,
      reminders: items.filter((i) => i.group === "reminders").length,
      critical: items.filter((i) => i.severity === "critical").length,
      warn: items.filter((i) => i.severity === "warn").length,
      info: items.filter((i) => i.severity === "info").length,
      total: items.length,
    },
    items,
    sourceErrors: [],
    ...(suppressedKeys ? { suppressedKeys } : {}),
  };
}

afterEach(() => {
  resetPeerBridgeForTest();
  resetTrayNodeBackoffForTest();
  resetSharedInboxCacheForTest();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("v0.3.6-clean Pack 4 + P1-1 API Key + Fault Patch #1", () => {
  it("P1-7: peerBridge applies 30s->60s->120s->300s backoff and markPeerOnline immediately clears backoff & triggers catch-up", async () => {
    let clock = 1_000_000;
    const bridge = createPeerBridge({ now: () => clock });
    const onlineEvents: Array<{ nodeId: string; wasBackedOff: boolean }> = [];
    const unsubscribe = bridge.onPeerOnline((nodeId, info) => onlineEvents.push({ nodeId, ...info }));

    const peer = { nodeId: "peer-remote", baseUrl: "http://127.0.0.1:19999/extra/path", token: "tok-secret-1234" };
    let fetchCalls = 0;
    const timeoutFetch: typeof fetch = vi.fn(async () => {
      fetchCalls += 1;
      const err = new Error("The operation timed out");
      err.name = "TimeoutError";
      throw err;
    });

    const expectedDelays = [...DEFAULT_PEER_BACKOFF_SCHEDULE_MS, DEFAULT_PEER_BACKOFF_SCHEDULE_MS[3]];
    for (let i = 0; i < expectedDelays.length; i += 1) {
      await expect(
        bridge.fetch(peer, "/api/alerts/suppressions", { fetchImpl: timeoutFetch, skipIfBackedOff: true }),
      ).rejects.toThrow(/timed out/i);
      const state = bridge.getBackoff("peer-remote");
      expect(state?.failures).toBe(i + 1);
      expect(state?.nextRetryAt).toBe(clock + expectedDelays[i]!);
      expect(bridge.isInBackoff("peer-remote", clock)).toBe(true);

      // Immediate retry while backed off must short-circuit without calling fetchImpl
      const before = fetchCalls;
      await expect(
        bridge.fetch(peer, "/api/alerts/suppressions", { fetchImpl: timeoutFetch, skipIfBackedOff: true }),
      ).rejects.toBeInstanceOf(PeerBackoffError);
      expect(fetchCalls).toBe(before);

      // Advance clock right past backoff expiry for the next failure step
      clock += expectedDelays[i]! + 1;
    }

    // markPeerOnline immediately clears backoff and triggers catch-up listeners
    await expect(
      bridge.fetch(peer, "/api/alerts/suppressions", { fetchImpl: timeoutFetch, skipIfBackedOff: true }),
    ).rejects.toThrow();
    expect(bridge.isInBackoff("peer-remote", clock)).toBe(true);
    const wasBackedOff = bridge.markPeerOnline("peer-remote");
    expect(wasBackedOff).toBe(true);
    expect(bridge.isInBackoff("peer-remote", clock)).toBe(false);
    expect(onlineEvents).toEqual([{ nodeId: "peer-remote", wasBackedOff: true }]);

    // After markPeerOnline, next call succeeds immediately with normalized origin & Bearer token
    let seenUrl = "";
    let seenAuth = "";
    const okFetch: typeof fetch = vi.fn(async (input, init) => {
      seenUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      seenAuth = new Headers(init?.headers).get("authorization") ?? "";
      return new Response(JSON.stringify({ suppressedAlerts: [] }), { status: 200 });
    });
    const res = await bridge.fetch(peer, "/api/alerts/suppressions", { fetchImpl: okFetch, skipIfBackedOff: true });
    expect(res.status).toBe(200);
    expect(seenUrl).toBe("http://127.0.0.1:19999/api/alerts/suppressions");
    expect(seenAuth).toBe("Bearer tok-secret-1234");
    unsubscribe();
  });

  it("P1-7 & P1-6: GET /api/alerts/suppressions is lightweight, reconcile skips backed-off peers, falls back on 404, and arbitrates suppressions by action timestamp", async () => {
    const dirA = makeTempDir("syn-p16-a-");
    const dirB = makeTempDir("syn-p16-b-");
    const storeA = new AlertStateStore(dirA);
    const storeB = new AlertStateStore(dirB);

    // Pure timestamp arbitration unit checks:
    // Newer ack beats older snooze; late old snooze never overwrites newer ack; two snoozes pick newer timestamp or later expiry
    const baseNow = Date.now();
    const t1 = baseNow - 7_200_000;
    const t2 = baseNow - 3_600_000;
    const t3 = baseNow;
    const untilSoon = new Date(t3 + 3_600_000).toISOString();
    const untilFar = new Date(t3 + 86_400_000).toISOString();

    expect(
      shouldSuppressionOverwrite(
        { status: "snoozed", updatedAt: new Date(t1).toISOString(), until: untilFar },
        { status: "acked", updatedAt: new Date(t2).toISOString() },
        t2,
      ),
    ).toBe(true);
    expect(
      shouldSuppressionOverwrite(
        { status: "acked", updatedAt: new Date(t2).toISOString() },
        { status: "snoozed", updatedAt: new Date(t1).toISOString(), until: untilFar },
        t2,
      ),
    ).toBe(false);
    expect(
      shouldSuppressionOverwrite(
        { status: "snoozed", updatedAt: new Date(t1).toISOString(), until: untilFar },
        { status: "snoozed", updatedAt: new Date(t2).toISOString(), until: untilSoon },
        t2,
      ),
    ).toBe(true);
    expect(
      shouldSuppressionOverwrite(
        { status: "snoozed", updatedAt: new Date(t2).toISOString(), until: untilSoon },
        { status: "snoozed", updatedAt: new Date(t2).toISOString(), until: untilFar },
        t2,
      ),
    ).toBe(true);

    // Direct AlertStateStore arbitration checks
    storeA.recordExternalSuppression({
      id: "provider:openai:quota",
      action: "snooze",
      snoozedUntil: untilFar,
      updatedAt: new Date(t1).toISOString(),
      now: t1,
    });
    expect(storeA.get("provider:openai:quota", t2)?.status).toBe("snoozed");

    // Newer ack replaces older snooze
    storeA.recordExternalSuppression({
      id: "provider:openai:quota",
      action: "ack",
      updatedAt: new Date(t2).toISOString(),
      now: t2,
    });
    expect(storeA.get("provider:openai:quota", t2)?.status).toBe("acked");

    // Late arriving older snooze MUST NOT overwrite newer ack!
    storeA.recordExternalSuppression({
      id: "provider:openai:quota",
      action: "snooze",
      snoozedUntil: untilFar,
      updatedAt: new Date(t1).toISOString(),
      now: t3,
    });
    expect(storeA.get("provider:openai:quota", t3)?.status).toBe("acked");

    // Lightweight GET /api/alerts/suppressions handler check (<5ms pure local AlertStateStore read)
    const ctxB = {
      dir: dirB,
      machine: { machineId: "node-b" },
      alerts: storeB,
      nodeConfigs: () => [],
      bus: { emit: vi.fn() },
    } as never;
    storeB.recordExternalSuppression({
      id: "renewal:shared-item",
      action: "snooze",
      snoozedUntil: untilFar,
      updatedAt: new Date(t1).toISOString(),
      now: t1,
    });

    const suppRes = (await handleNotifications(ctxB, {
      section: "alerts",
      id: "suppressions",
      method: "GET",
      data: {},
      url: new URL("http://127.0.0.1/api/alerts/suppressions"),
      headers: {},
    } as never)) as { suppressedKeys: Array<{ key: string; status: string; updatedAt?: string }> };
    expect(suppRes.suppressedKeys).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: "renewal:shared-item", status: "snoozed" }),
      ]),
    );

    // Cross-node reconciliation:
    // Local A has NEWER ack (t2) for renewal:shared-item, Peer B has OLDER snooze (t1) for SAME key!
    // Reconcile MUST call lightweight /api/alerts/suppressions (NOT /api/inbox) AND push newer ack over peer's old snooze!
    storeA.recordExternalSuppression({
      id: "renewal:shared-item",
      action: "ack",
      updatedAt: new Date(t2).toISOString(),
      now: t2,
    });

    const seenPaths: string[] = [];
    const peerServer = await startHttpMockServer(async (req, res, bodyText) => {
      const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      seenPaths.push(`${req.method} ${pathname}`);
      if (req.method === "GET" && pathname === "/api/alerts/suppressions") {
        const out = await handleNotifications(ctxB, {
          section: "alerts",
          id: "suppressions",
          method: "GET",
          data: {},
          url: new URL(`http://127.0.0.1${pathname}`),
          headers: {},
        } as never);
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(out));
        return;
      }
      if (req.method === "POST" && pathname.startsWith("/api/alerts/")) {
        const parts = pathname.split("/").filter(Boolean);
        const alertId = decodeURIComponent(parts[2] ?? "");
        const action = parts[3] ?? "";
        const data = bodyText ? JSON.parse(bodyText) : {};
        const out = await handleNotifications(ctxB, {
          section: "alerts",
          id: alertId,
          action,
          method: "POST",
          data,
          url: new URL(`http://127.0.0.1${pathname}`),
          headers: {},
        } as never);
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(out));
        return;
      }
      res.writeHead(404).end("not found");
    });

    const ctxA = {
      dir: dirA,
      machine: { machineId: "node-a" },
      alerts: storeA,
      nodeConfigs: () => [
        { nodeId: "node-a", label: "Local", baseUrl: "http://127.0.0.1:18940", isLocal: true, token: "t-a" },
        { nodeId: "node-b", label: "PeerB", baseUrl: peerServer.url, isLocal: false, token: "t-b" },
      ],
      bus: { emit: vi.fn() },
    } as never;

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(nodeHttpFetch);
    await reconcileSharedSuppressionsWithPeers(ctxA);
    expect(seenPaths).toContain("GET /api/alerts/suppressions");
    expect(seenPaths.some((p) => p.includes("/api/inbox"))).toBe(false);
    // Peer B's older snooze MUST now be overwritten by Local A's newer ack!
    expect(storeB.get("renewal:shared-item", t3)?.status).toBe("acked");

    // Backoff + markPeerOnline test via reconcileSharedSuppressionsWithPeers
    const dirC = makeTempDir("syn-p17-backoff-");
    const storeC = new AlertStateStore(dirC);
    let peerAttempts = 0;
    fetchSpy.mockImplementation(async () => {
      peerAttempts += 1;
      const err = new Error("Request timed out");
      err.name = "TimeoutError";
      throw err;
    });
    const ctxC = {
      dir: dirC,
      machine: { machineId: "node-c" },
      alerts: storeC,
      nodeConfigs: () => [
        { nodeId: "node-sleep", label: "SleepPeer", baseUrl: "http://127.0.0.1:19998", isLocal: false, token: "t-s" },
      ],
      bus: { emit: vi.fn() },
    } as never;

    await reconcileSharedSuppressionsWithPeers(ctxC);
    expect(peerAttempts).toBe(1);
    expect(getPeerBridge(dirC).isInBackoff("node-sleep", undefined, "suppressions")).toBe(true);

    // Second tick while peer is in suppression backoff MUST skip without calling fetch!
    await reconcileSharedSuppressionsWithPeers(ctxC);
    expect(peerAttempts).toBe(1);

    // Unrelated markPeerOnline / health success MUST NOT clear suppression backoff;
    // only suppression-scope recovery clears it.
    markPeerOnline("node-sleep", dirC);
    await reconcileSharedSuppressionsWithPeers(ctxC);
    expect(peerAttempts).toBe(1);

    getPeerBridge(dirC).recordSuccess("node-sleep", "suppressions");
    await reconcileSharedSuppressionsWithPeers(ctxC);
    expect(peerAttempts).toBe(2);

    // Legacy 404 fallback on /api/alerts/suppressions -> falls back to /api/inbox without crashing
    const dirLegacy = makeTempDir("syn-p17-legacy-");
    const storeLegacy = new AlertStateStore(dirLegacy);
    const legacyPaths: string[] = [];
    fetchSpy.mockImplementation(async (input) => {
      const p = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url).pathname;
      legacyPaths.push(p);
      if (p === "/api/alerts/suppressions") return new Response("Not Found", { status: 404 });
      if (p === "/api/inbox") {
        return new Response(
          JSON.stringify(
            makeInbox("legacy-peer", [], [
              { key: "renewal:from-legacy", status: "acked", updatedAt: new Date(t2).toISOString() },
            ]),
          ),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("{}", { status: 200 });
    });
    const ctxLegacy = {
      dir: dirLegacy,
      machine: { machineId: "node-legacy-local" },
      alerts: storeLegacy,
      nodeConfigs: () => [
        { nodeId: "legacy-peer", label: "Legacy", baseUrl: "http://127.0.0.1:19997", isLocal: false, token: "t-l" },
      ],
      bus: { emit: vi.fn() },
    } as never;
    await reconcileSharedSuppressionsWithPeers(ctxLegacy);
    expect(legacyPaths).toEqual(["/api/alerts/suppressions", "/api/inbox"]);
    expect(storeLegacy.get("renewal:from-legacy", t3)?.status).toBe("acked");
  });

  it("P1-5: inboxReadModel emits explicit sharedScope and frontend retains offline node snapshots read-only across all views", async () => {
    const dir = makeTempDir("syn-p15-inbox-");
    const inbox = await buildInboxReadModel({
      dir,
      machine: { machineId: "node-a", displayName: "NodeA", hostname: "node-a", osKind: "linux" },
      db: {
        notifications: () => [],
        threads: () => [{ threadId: "t-local-1", title: "Local Task", status: "idle" }],
      },
      engine: {
        pending: () => [
          {
            approvalId: "ap-local-1",
            threadId: "t-local-1",
            toolCallId: "tc-1",
            title: "Run local build command",
            createdAt: "2026-12-11T09:00:00.000Z",
          },
        ],
      },
      readRenewals: async () => ({
        items: [
          {
            id: "r-shared-1",
            name: "Shared API Plan",
            category: "api",
            dueDate: "2026-12-12",
            daysLeft: 1,
            status: "red",
            costRaw: "$20",
            cycle: "月付",
            method: "信用卡",
            pendingConfirm: true,
            alertReason: "明天到期",
          },
        ],
      }),
      healthy: (id: string) => id === "workflows",
    } as never);

    const sharedItem = inbox.items.find((i) => i.id.includes("renewal:r-shared-1"));
    const localItem = inbox.items.find((i) => i.id.includes("approval:node-a:ap-local-1"));
    expect(sharedItem).toBeDefined();
    expect(localItem).toBeDefined();
    expect(sharedItem?.sharedScope).toBe(true);
    expect(sharedItem?.payload?.sharedScope).toBe(true);
    expect(localItem?.sharedScope).toBe(false);
    expect(localItem?.payload?.sharedScope).toBe(false);

    // Pure merge test: offline node's last slice is retained and marked offline/readOnly
    const nodeAInbox = makeInbox("node-a", [
      {
        id: "approval:node-a:ap1",
        group: "blocked",
        sourceKind: "approval",
        sourceLabel: "审批",
        severity: "critical",
        title: "A 节点审批",
        summary: "需要确认",
        nodeId: "node-a",
        sharedScope: false,
      },
    ]);
    const nodeBInbox = makeInbox("node-b", [
      {
        id: "ops:disk:root",
        group: "blocked",
        sourceKind: "unified_alert",
        sourceLabel: "运维",
        severity: "critical",
        title: "B 节点磁盘告警",
        summary: "95%",
        nodeId: "node-b",
        sharedScope: false,
      },
    ]);
    const mergedWithOffline = mergeMultiNodeInbox({
      nodes: [
        { config: { nodeId: "node-a", label: "NodeA", isLocal: true }, status: "online" },
        { config: { nodeId: "node-b", label: "NodeB", isLocal: false }, status: "offline" },
      ],
      slicesByNode: {
        "node-a": { inbox: nodeAInbox, offline: false, readOnly: false },
        "node-b": { inbox: nodeBInbox, offline: true, readOnly: true },
      },
    });
    expect(mergedWithOffline.items).toHaveLength(2);
    const retainedB = mergedWithOffline.items.find((i) => i.nodeId === "node-b");
    expect(retainedB).toMatchObject({ title: "B 节点磁盘告警", offline: true, readOnly: true, sharedScope: false });

    // React hook test: online -> offline transition stops polling offline node while retaining its snapshot across all 3 views!
    ensureTestStorage();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

    let pollCountA = 0;
    let pollCountB = 0;
    vi.spyOn(wb, "governanceClient").mockImplementation((nodeId: string) => ({
      getInbox: async () => {
        if (nodeId === "node-a") {
          pollCountA += 1;
          return nodeAInbox;
        }
        pollCountB += 1;
        return nodeBInbox;
      },
    }) as never);

    wb.useWorkbench.setState({
      nodes: {
        "node-a": { config: { nodeId: "node-a", label: "NodeA", baseUrl: "http://127.0.0.1:1", token: "t", isLocal: true }, status: "online" },
        "node-b": { config: { nodeId: "node-b", label: "NodeB", baseUrl: "http://127.0.0.1:2", token: "t", isLocal: false }, status: "online" },
      },
    });

    let latestCount = 0;
    let latestExtraTotal = 0;
    let latestP0Total = 0;
    let latestSlices: Record<string, NodeInboxSlice> = {};
    let latestMergedCount = 0;

    function Probe() {
      const nodes = wb.useWorkbench((s) => s.nodes);
      const { allNodes, slicesByNode } = useNodeInboxSlices(nodes);
      const count = useSiteAttentionCount(nodes);
      const summary = useSiteAttentionSummary(nodes);
      const p0 = useP0BlockerSummary(nodes);
      latestSlices = slicesByNode;
      latestCount = count;
      latestExtraTotal = summary.extraTotal;
      latestP0Total = p0.total;
      latestMergedCount = mergeMultiNodeInbox({ nodes: allNodes, slicesByNode }).counts.total;
      return h("div", null, `${count}:${summary.extraTotal}:${p0.total}`);
    }

    const container = document.createElement("div");
    const root = createRoot(container as unknown as Element);
    onTestFinished(() => act(() => { root.unmount(); }));

    await act(async () => {
      root.render(h(Probe));
    });
    await vi.waitFor(() => {
      expect(latestMergedCount).toBe(2);
      expect(latestCount).toBe(1);
      expect(latestExtraTotal).toBe(1);
      expect(latestP0Total).toBe(2);
    });
    expect(pollCountA).toBe(1);
    expect(pollCountB).toBe(1);
    expect(latestSlices["node-b"]?.offline).toBe(false);

    // Now node-b disconnects! Frontend must NOT poll node-b and MUST retain node-b's snapshot (offline + readOnly)
    await act(async () => {
      wb.useWorkbench.setState({
        nodes: {
          "node-a": { config: { nodeId: "node-a", label: "NodeA", baseUrl: "http://127.0.0.1:1", token: "t", isLocal: true }, status: "online" },
          "node-b": { config: { nodeId: "node-b", label: "NodeB", baseUrl: "http://127.0.0.1:2", token: "t", isLocal: false }, status: "offline" },
        },
      });
    });
    await act(async () => {
      window.dispatchEvent(new Event("syn:inbox-sync"));
    });
    await vi.waitFor(() => {
      expect(latestSlices["node-b"]?.offline).toBe(true);
      expect(latestSlices["node-b"]?.readOnly).toBe(true);
    });
    // Node-b was NOT polled after going offline
    expect(pollCountB).toBe(1);
    // All views still include node-b's retained item ("掉线不消待办")!
    expect(latestMergedCount).toBe(2);
    expect(latestCount).toBe(1);
    expect(latestExtraTotal).toBe(1);
    expect(latestP0Total).toBe(2);
    const directSummary = summarizeActionableSiteAttentionMultiNode({
      nodes: [
        { config: { nodeId: "node-a", label: "NodeA", isLocal: true }, status: "online" },
        { config: { nodeId: "node-b", label: "NodeB", isLocal: false }, status: "offline" },
      ],
      slicesByNode: latestSlices,
    });
    const directP0 = summarizeP0BlockersMultiNode({
      nodes: [
        { config: { nodeId: "node-a", label: "NodeA", isLocal: true }, status: "online" },
        { config: { nodeId: "node-b", label: "NodeB", isLocal: false }, status: "offline" },
      ],
      slicesByNode: latestSlices,
    });
    expect(latestExtraTotal).toBe(directSummary.extraTotal);
    expect(latestP0Total).toBe(directP0.total);

    // Even if ALL nodes go offline, retained slices are NEVER wiped to empty
    await act(async () => {
      wb.useWorkbench.setState({
        nodes: {
          "node-a": { config: { nodeId: "node-a", label: "NodeA", baseUrl: "http://127.0.0.1:1", token: "t", isLocal: true }, status: "offline" },
          "node-b": { config: { nodeId: "node-b", label: "NodeB", baseUrl: "http://127.0.0.1:2", token: "t", isLocal: false }, status: "offline" },
        },
      });
    });
    await vi.waitFor(() => {
      expect(latestSlices["node-a"]?.offline).toBe(true);
      expect(latestSlices["node-b"]?.offline).toBe(true);
    });
    expect(latestMergedCount).toBe(2);
    expect(latestCount).toBe(1);
    expect(latestP0Total).toBe(2);
  });

  it("P1-10: apiKeyProviders & mcpVault share credentialBundleOwner primitives, and credentialSync distinguishes ECONNREFUSED vs Timeout/AbortError", async () => {
    const dir = makeTempDir("syn-p110-owner-");
    const stateDir = path.join(dir, "account-gateway");

    // 1) Unified storage primitives interop check (apiKeyProviders + mcpVault <-> credentialBundleOwner)
    upsertApiKeyProvider(dir, {
      providerId: "deepseek",
      displayName: "DeepSeek",
      baseUrl: "https://api.deepseek.com/v1",
      apiKey: "sk-ds-shared-primitive-9999",
      models: [{ id: "deepseek-chat" }],
    });
    const metaViaOwner = readApiKeyProviderMetadataUnlocked(dir);
    const secretsViaOwner = readApiKeyProviderSecretsUnlocked(dir);
    expect(metaViaOwner.map((p) => p.providerId)).toEqual(["deepseek"]);
    expect(secretsViaOwner.deepseek).toBe("sk-ds-shared-primitive-9999");
    expect(getApiKeyProviderSecret(dir, "deepseek")).toBe("sk-ds-shared-primitive-9999");

    const vault = new McpVault(stateDir);
    vault.update("github-remote", { headers: { Authorization: "Bearer gh-secret-token-1234" } });
    const mcpViaOwner = readMcpVaultUnlocked(dir, { mcpDir: path.join(stateDir, "mcp") });
    expect(mcpViaOwner.entries.get("github-remote")?.headers?.Authorization).toBe("Bearer gh-secret-token-1234");
    const paths = resolveCredentialStorePaths(dir);
    expect(fs.statSync(paths.apiSecretsFile).mode & 0o777).toBe(0o600);
    expect(fs.statSync(paths.mcpVaultFile).mode & 0o777).toBe(0o600);

    // 2) credentialSync: ECONNREFUSED -> safely falls back to L2 local file owner
    const dirRefused = makeTempDir("syn-p110-refused-");
    const storageIdRefused = writeTestStorageId(dirRefused);
    const refusedFetch: typeof fetch = vi.fn(async () => {
      const err = new Error("fetch failed");
      (err as Error & { cause?: unknown }).cause = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:19876"), {
        code: "ECONNREFUSED",
      });
      throw err;
    });
    const envelope = {
      version: 1,
      sourceMachineId: "peer-a",
      exportedAt: "2026-12-11T10:00:00.000Z",
      apiKeyProviders: [
        {
          providerId: "relay-refused",
          displayName: "Relay Refused",
          baseUrl: "https://relay.example.test/v1",
          enabled: true,
          apiKey: "sk-refused-fallback-1234",
          models: [{ id: "openai/gpt-5", enabled: true }],
          updatedAt: "2026-12-11T10:00:00.000Z",
        },
      ],
      mcpSecrets: [],
    };
    const refusedRes = await deliverCredentialSyncEnvelopeViaOwner(
      {
        dir: dirRefused,
        control: { accountGateway: { gatewayUrl: "http://127.0.0.1:19876", storageId: storageIdRefused } },
      },
      envelope,
      { fetchImpl: refusedFetch },
    );
    expect(refusedRes.appliedApiKeys).toBe(1);
    expect(getApiKeyProvider(dirRefused, "relay-refused")?.providerId).toBe("relay-refused");
    // Only 1 POST was attempted; no liveness probe needed on ECONNREFUSED
    expect(refusedFetch).toHaveBeenCalledTimes(1);

    // 3) credentialSync: TimeoutError with ALIVE owner -> probes /status, redelivers idempotently, succeeds via owner without touching L2 directly
    const dirRetryOk = makeTempDir("syn-p110-timeout-ok-");
    const storageIdRetry = writeTestStorageId(dirRetryOk);
    const seenUrlsRetry: string[] = [];
    let postAttempt = 0;
    const retryOkFetch: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      seenUrlsRetry.push(`${init?.method ?? "GET"} ${new URL(url).pathname}`);
      if (url.endsWith("/status")) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      postAttempt += 1;
      if (postAttempt === 1) {
        const err = new Error("The operation timed out");
        err.name = "TimeoutError";
        throw err;
      }
      return new Response(
        JSON.stringify({
          applied: 1,
          skipped: 0,
          rejected: 0,
          nextMeta: { "relay-refused": { updatedAt: "2026-12-11T10:00:00.000Z", deleted: false } },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    const retryRes = await deliverCredentialSyncEnvelopeViaOwner(
      {
        dir: dirRetryOk,
        control: { accountGateway: { gatewayUrl: "http://127.0.0.1:19877", storageId: storageIdRetry } },
      },
      envelope,
      { fetchImpl: retryOkFetch },
    );
    expect(retryRes.appliedApiKeys).toBe(1);
    expect(seenUrlsRetry).toEqual([
      "POST /api/api-key-providers/sync-apply",
      "GET /status",
      "POST /api/api-key-providers/sync-apply",
    ]);
    // Because the running owner handled it, L2 disk was NOT written directly
    expect(readApiKeyProviderMetadataUnlocked(dirRetryOk)).toEqual([]);

    // 4) credentialSync: TimeoutError when owner stays slow/unresponsive -> throws 504 and NEVER blindly bypasses running gateway to mutate L2 disk!
    const dirTimeoutFail = makeTempDir("syn-p110-timeout-fail-");
    const storageIdFail = writeTestStorageId(dirTimeoutFail);
    const alwaysTimeoutFetch: typeof fetch = vi.fn(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/status")) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      const err = new Error("The operation was aborted");
      err.name = "AbortError";
      throw err;
    });
    await expect(
      deliverCredentialSyncEnvelopeViaOwner(
        {
          dir: dirTimeoutFail,
          control: { accountGateway: { gatewayUrl: "http://127.0.0.1:19878", storageId: storageIdFail } },
        },
        envelope,
        { fetchImpl: alwaysTimeoutFetch },
      ),
    ).rejects.toMatchObject({ status: 504 });
    // CRITICAL: L2 disk MUST remain untouched!
    expect(readApiKeyProviderMetadataUnlocked(dirTimeoutFail)).toEqual([]);

    // 5) syncCredentialsWithPeers uses peerBridge backoff when respectBackoff=true
    const dirPeerSync = makeTempDir("syn-p17-credsync-");
    let peerSyncFetchCalls = 0;
    const peerSyncFetch: typeof fetch = vi.fn(async () => {
      peerSyncFetchCalls += 1;
      const err = new Error("The operation timed out");
      err.name = "TimeoutError";
      throw err;
    });
    const syncCtx = {
      dir: dirPeerSync,
      machine: { machineId: "node-local" },
      nodeConfigs: () => [
        { nodeId: "peer-away", label: "Away", baseUrl: "http://127.0.0.1:19879", isLocal: false, token: "tok-sync" },
      ],
    };
    const r1 = await syncCredentialsWithPeers(syncCtx, { fetchImpl: peerSyncFetch, respectBackoff: true });
    expect(r1.peersFailed).toBe(1);
    expect(peerSyncFetchCalls).toBe(1);
    const r2 = await syncCredentialsWithPeers(syncCtx, { fetchImpl: peerSyncFetch, respectBackoff: true });
    expect(r2.results[0]?.skippedBackoff).toBe(true);
    expect(peerSyncFetchCalls).toBe(1);
  });

  it("P1-1: apiKeyProviders curates cached models on read exit, removes distinctVendors>=3 bypass, and never mis-promotes auto-hidden models to userToggled", async () => {
    const dir = makeTempDir("syn-p11-apikey-");
    const paths = resolveCredentialStorePaths(dir);
    fs.mkdirSync(paths.gatewayDir, { recursive: true, mode: 0o700 });

    // Simulate legacy on-disk cached OpenRouter models (all enabled=true, zero userToggled)
    // plus a 1-vendor 2-model Big-4 relay (<12 models and <3 vendors!)
    const ts = "2026-12-11T09:00:00.000Z";
    fs.writeFileSync(
      paths.apiMetaFile,
      JSON.stringify(
        {
          version: 1,
          providers: [
            {
              providerId: "openrouter",
              displayName: "OpenRouter",
              baseUrl: "https://openrouter.ai/api/v1",
              enabled: true,
              hasApiKey: true,
              models: [
                { id: "openai/gpt-4o", displayName: "OpenAI: GPT-4o", vendor: "OpenAI", enabled: true },
                { id: "openai/gpt-5", displayName: "OpenAI: GPT-5", vendor: "OpenAI", enabled: true },
                { id: "x-ai/grok-3", displayName: "xAI: Grok 3", vendor: "xAI", enabled: true },
                { id: "nousresearch/muse-ember-1.1:free", displayName: "Muse Ember (Free)", vendor: "Meta", enabled: true },
              ],
              createdAt: ts,
              updatedAt: ts,
            },
            {
              providerId: "single-vendor-relay",
              displayName: "Claude Relay",
              baseUrl: "https://relay.example.test/v1",
              enabled: true,
              hasApiKey: true,
              models: [
                { id: "claude-sonnet-4-5", vendor: "Anthropic", enabled: true },
                { id: "claude-sonnet-4-6", vendor: "Anthropic", enabled: true },
              ],
              createdAt: ts,
              updatedAt: ts,
            },
          ],
        },
        null,
        2,
      ),
    );

    // Read exit (listApiKeyProviders + getApiKeyProvider) MUST curate cached models immediately!
    const listed = listApiKeyProviders(dir);
    const orProvider = listed.find((p) => p.providerId === "openrouter")!;
    expect(Object.fromEntries(orProvider.models.map((m) => [m.id, m.enabled]))).toEqual({
      "openai/gpt-4o": false,
      "openai/gpt-5": true,
      "x-ai/grok-3": false,
      "nousresearch/muse-ember-1.1:free": true,
    });
    // Auto-hidden cached models MUST NOT have userToggled=true!
    expect(orProvider.models.every((m) => m.userToggled === undefined)).toBe(true);

    // Single-vendor 2-model relay MUST ALSO be curated (no distinctVendors >= 3 or length >= 12 bypass!)
    const relay = getApiKeyProvider(dir, "single-vendor-relay")!;
    expect(Object.fromEntries(relay.models.map((m) => [m.id, m.enabled]))).toEqual({
      "claude-sonnet-4-5": false,
      "claude-sonnet-4-6": true,
    });
    expect(relay.models.find((m) => m.id === "claude-sonnet-4-5")?.userToggled).toBeUndefined();

    // Catalog output follows the single read exit
    const enabledIds = listEnabledApiKeyCatalogModels(dir).map((m) => m.modelId);
    expect(enabledIds).toEqual([
      "lenny/apikey/openrouter/openai/gpt-5",
      "lenny/apikey/openrouter/nousresearch/muse-ember-1.1:free",
      "lenny/apikey/single-vendor-relay/claude-sonnet-4-6",
    ]);

    // Repeated fetches MUST NOT mis-promote auto-hidden models to userToggled:true, while preserving genuine userToggled:true!
    upsertApiKeyProvider(dir, {
      providerId: "openrouter",
      displayName: "OpenRouter",
      baseUrl: "https://openrouter.ai/api/v1",
      apiKey: "sk-or-fetch-test-1234",
      models: [
        { id: "openai/gpt-5", enabled: false, userToggled: true }, // genuine manual disable
        { id: "x-ai/grok-3", enabled: false }, // auto-hidden (NO userToggled)
      ],
    });

    // Fetch #1: x-ai/grok-3 still paid -> stays enabled=false with userToggled=undefined
    await fetchApiKeyProviderModels(dir, "openrouter", {
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            data: [
              { id: "openai/gpt-5", name: "OpenAI: GPT-5" },
              { id: "x-ai/grok-3", name: "xAI: Grok 3" },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });
    const afterFetch1 = getApiKeyProvider(dir, "openrouter")!;
    expect(afterFetch1.models.find((m) => m.id === "openai/gpt-5")).toMatchObject({ enabled: false, userToggled: true });
    expect(afterFetch1.models.find((m) => m.id === "x-ai/grok-3")?.enabled).toBe(false);
    expect(afterFetch1.models.find((m) => m.id === "x-ai/grok-3")?.userToggled).toBeUndefined();

    // Fetch #2: x-ai/grok-3 becomes free ("(Free)") -> because it was NOT mis-promoted to userToggled:true, it automatically turns ON!
    await fetchApiKeyProviderModels(dir, "openrouter", {
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            data: [
              { id: "openai/gpt-5", name: "OpenAI: GPT-5" },
              { id: "x-ai/grok-3", name: "xAI: Grok 3 (Free)" },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });
    const afterFetch2 = getApiKeyProvider(dir, "openrouter")!;
    expect(afterFetch2.models.find((m) => m.id === "x-ai/grok-3")?.enabled).toBe(true);
    expect(afterFetch2.models.find((m) => m.id === "x-ai/grok-3")?.userToggled).toBeUndefined();
    // Genuine manual toggle stays respected across both fetches
    expect(afterFetch2.models.find((m) => m.id === "openai/gpt-5")).toMatchObject({ enabled: false, userToggled: true });
  });

  it("P2-5: proxyTimeoutMs returns 660s for long-running paths and trayTicker skips backed-off offline remote nodes", async () => {
    // Long-running routes receive 660_000ms instead of 120_000ms
    const longPaths = [
      "/api/rooms/r1/blind",
      "/api/rooms/r1/judge",
      "/api/rooms/r1/mention",
      "/api/ops/backup-run",
      "/api/mcp/gateway/probe-all",
      "/api/mcp/services/github/probe",
      "/api/upgrade/apply",
      "/api/threads/t1/compact",
      "/api/capabilities/ops_backup_run/invoke",
    ];
    for (const p of longPaths) {
      expect(proxyTimeoutMs("POST", p), p).toBe(660_000);
    }
    expect(
      proxyTimeoutMs("POST", "/api/commands/invoke", JSON.stringify({ id: "fleet_upgrade_execute" })),
    ).toBe(660_000);
    expect(proxyTimeoutMs("POST", "/api/threads/t1/retry-load")).toBe(200_000);
    expect(proxyTimeoutMs("POST", "/api/entries/codex/probe")).toBe(200_000);
    expect(proxyTimeoutMs("GET", "/api/threads")).toBe(120_000);

    // Tray polling backoff for offline remote nodes
    const tracker = new TrayNodeBackoffTracker();
    const nodes: MachineNodeConfig[] = [
      { nodeId: "local-node", label: "Local", baseUrl: "http://127.0.0.1:18940", isLocal: true, token: "" },
      { nodeId: "remote-node", label: "Remote", baseUrl: "http://127.0.0.1:18941", isLocal: false, token: "tok" },
    ];
    const mkSnap = (id: string): KernelSnapshot =>
      ({
        machine: { machineId: id, displayName: id, hostname: id, osKind: "linux" },
        threads: [],
        pendingApprovals: [],
      }) as unknown as KernelSnapshot;

    const fetchedIds: string[] = [];
    let remoteOnline = false;
    const fetchSnap = async (node: MachineNodeConfig) => {
      fetchedIds.push(node.nodeId);
      if (node.nodeId === "remote-node" && !remoteOnline) throw new Error("timeout");
      return mkSnap(node.nodeId);
    };

    const t0 = 500_000;
    const poll1 = await fetchAllNodesTrayThreads(async () => nodes, fetchSnap, t0, { backoff: tracker });
    expect(poll1.succeededNodes).toBe(1);
    expect(poll1.failedNodeIds).toEqual(["remote-node"]);
    expect(poll1.skippedNodeIds).toEqual([]);
    expect(tracker.getState("remote-node")).toEqual({
      failures: 1,
      nextRetryAt: t0 + TRAY_OFFLINE_BACKOFF_SCHEDULE_MS[0],
    });

    // 10s later (inside 30s backoff): remote-node is SKIPPED without invoking fetchSnap!
    fetchedIds.length = 0;
    const poll2 = await fetchAllNodesTrayThreads(async () => nodes, fetchSnap, t0 + 10_000, { backoff: tracker });
    expect(fetchedIds).toEqual(["local-node"]);
    expect(poll2.skippedNodeIds).toEqual(["remote-node"]);
    expect(poll2.succeededNodes).toBe(1);

    // After backoff expiry (30s+): remote-node is tried again and succeeds once online
    remoteOnline = true;
    fetchedIds.length = 0;
    const poll3 = await fetchAllNodesTrayThreads(
      async () => nodes,
      fetchSnap,
      t0 + TRAY_OFFLINE_BACKOFF_SCHEDULE_MS[0] + 1,
      { backoff: tracker },
    );
    expect(fetchedIds).toEqual(["local-node", "remote-node"]);
    expect(poll3.succeededNodes).toBe(2);
    expect(poll3.skippedNodeIds).toEqual([]);
    expect(tracker.getState("remote-node")).toBeUndefined();

    // Default tracker markTrayNodeOnline clears immediately
    const defaultPollFail = await fetchAllNodesTrayThreads(
      async () => nodes,
      async (n) => {
        if (n.nodeId === "remote-node") throw new Error("down");
        return mkSnap(n.nodeId);
      },
      t0,
    );
    expect(defaultPollFail.failedNodeIds).toEqual(["remote-node"]);
    expect(markTrayNodeOnline("remote-node")).toBe(true);
  });

  it("Fault Patch #1: main window onLimitReached passes Safe Mode detail; BrowserEngineManager & Spotlight perform bounded crash recovery", async () => {
    // 1) Main window renderer gone guard passes formatted detail string to onLimitReached (triggers Safe Mode)
    let clock = 10_000;
    const winListeners = new Map<string, (...args: unknown[]) => void>();
    const reload = vi.fn();
    const safeModeTrigger = vi.fn();
    const logs: string[] = [];
    const logger = { write: (level: string, msg: string) => logs.push(`${level}:${msg}`) };

    const guard = attachRendererGoneGuard(
      {
        isDestroyed: () => false,
        webContents: {
          isDestroyed: () => false,
          on: (evt, fn) => winListeners.set(evt, fn),
          removeListener: (evt) => winListeners.delete(evt),
          reload,
        },
      },
      {
        logger,
        now: () => clock,
        onLimitReached: (detail, meta) => safeModeTrigger(detail, meta),
      },
    );

    const onMainGone = winListeners.get("render-process-gone")!;
    onMainGone({}, { reason: "clean-exit", exitCode: 0 });
    expect(reload).toHaveBeenCalledTimes(0);

    for (let i = 0; i < 3; i += 1) {
      onMainGone({}, { reason: "crashed", exitCode: 139 });
    }
    expect(reload).toHaveBeenCalledTimes(3);
    expect(safeModeTrigger).toHaveBeenCalledTimes(0);

    // 4th crash within 60s hits limit -> triggers Safe Mode callback with descriptive detail
    onMainGone({}, { reason: "oom", exitCode: 137 });
    expect(reload).toHaveBeenCalledTimes(3);
    expect(safeModeTrigger).toHaveBeenCalledTimes(1);
    expect(safeModeTrigger.mock.calls[0][0]).toContain("主窗口");
    expect(safeModeTrigger.mock.calls[0][0]).toContain("oom");
    expect(safeModeTrigger.mock.calls[0][1]).toEqual({ attemptsInWindow: 3, reason: "oom", exitCode: 137 });
    guard.dispose();

    // 2) Built-in BrowserEngineManager WebContentsView bounded crash recovery
    const browserDir = makeTempDir("syn-fp1-browser-");
    let browserClock = 20_000;
    const browserLogs: string[] = [];
    const createdViews: Array<{
      id: number;
      listeners: Map<string, Array<(...args: unknown[]) => void>>;
      loadURL: ReturnType<typeof vi.fn>;
      setVisible: ReturnType<typeof vi.fn>;
      view: BrowserViewAdapter;
    }> = [];
    const hostAddedViews: unknown[] = [];
    const hostRemovedViews: unknown[] = [];
    const hostWin: HostWindowAdapter = {
      isDestroyed: () => false,
      contentView: {
        addChildView: (v) => hostAddedViews.push(v),
        removeChildView: (v) => hostRemovedViews.push(v),
      },
    };

    const manager = new BrowserEngineManager({
      dataDir: browserDir,
      defaultHomeUrl: "https://example.test",
      logger: { write: (level, msg) => browserLogs.push(`${level}:${msg}`) },
      crashRecoveryNow: () => browserClock,
      getMainWindow: () => hostWin,
      createView: () => {
        const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
        const loadURL = vi.fn(async () => {});
        const setVisible = vi.fn();
        const view: BrowserViewAdapter = {
          setBounds: vi.fn(),
          setVisible,
          webContents: {
            loadURL,
            getURL: () => "https://example.test",
            getTitle: () => "Example",
            canGoBack: () => false,
            canGoForward: () => false,
            goBack: () => {},
            goForward: () => {},
            reload: () => {},
            executeJavaScript: async () => undefined as never,
            on: (evt, fn) => {
              const list = listeners.get(evt) ?? [];
              list.push(fn);
              listeners.set(evt, list);
            },
            removeListener: (evt, fn) => {
              const list = listeners.get(evt) ?? [];
              listeners.set(evt, list.filter((f) => f !== fn));
            },
            isDestroyed: () => false,
          },
        };
        createdViews.push({ id: createdViews.length + 1, listeners, loadURL, setVisible, view });
        return view;
      },
    });
    onTestFinished(() => manager.dispose());

    await manager.attach({ x: 0, y: 0, width: 800, height: 600 });
    expect(createdViews).toHaveLength(1);

    const emitBrowserCrash = (viewIdx: number, reason: string, exitCode = 139) => {
      const fns = createdViews[viewIdx]!.listeners.get("render-process-gone") ?? [];
      for (const fn of fns) fn({}, { reason, exitCode });
    };

    // clean-exit is ignored
    emitBrowserCrash(0, "clean-exit", 0);
    expect(createdViews).toHaveLength(1);

    // 3 crashes within 60s -> each rebuilds and remounts a fresh WebContentsView
    emitBrowserCrash(0, "crashed");
    await vi.waitFor(() => expect(createdViews).toHaveLength(2));
    emitBrowserCrash(1, "crashed");
    await vi.waitFor(() => expect(createdViews).toHaveLength(3));
    emitBrowserCrash(2, "crashed");
    await vi.waitFor(() => expect(createdViews).toHaveLength(4));

    // 4th crash within 60s -> hits cap, detaches dead view, does NOT infinitely loop
    emitBrowserCrash(3, "oom", 137);
    await new Promise((r) => setTimeout(r, 20));
    expect(createdViews).toHaveLength(4);
    expect(hostRemovedViews).toContain(createdViews[3]!.view);
    expect(browserLogs.some((l) => l.includes("recovery limit reached"))).toBe(true);

    // After 60s window expires, navigating creates a fresh view and recovery works again
    browserClock += 61_000;
    await manager.navigate("https://example.test/reloaded");
    expect(createdViews).toHaveLength(5);
    emitBrowserCrash(4, "crashed");
    await vi.waitFor(() => expect(createdViews).toHaveLength(6));

    // 3) Spotlight window bounded render-process-gone recovery
    const spotlightDir = makeTempDir("syn-fp1-spotlight-");
    let spotClock = 30_000;
    const spotLogs: string[] = [];
    const spotWindows: Array<{
      id: number;
      visible: boolean;
      destroyed: boolean;
      wcListeners: Map<string, Array<(...args: unknown[]) => void>>;
      winListeners: Map<string, Array<(...args: unknown[]) => void>>;
      destroy: ReturnType<typeof vi.fn>;
      show: ReturnType<typeof vi.fn>;
      focus: ReturnType<typeof vi.fn>;
    }> = [];

    const registry = new TrustedWindows();
    const spotlight = createSpotlight({
      dataDir: spotlightDir,
      preload: "/tmp/preload.cjs",
      registry,
      logger: { write: (level, msg) => spotLogs.push(`${level}:${msg}`) },
      now: () => spotClock,
      load: async () => {},
      createWindow: () => {
        const wcListeners = new Map<string, Array<(...args: unknown[]) => void>>();
        const winListeners = new Map<string, Array<(...args: unknown[]) => void>>();
        const rec = {
          id: spotWindows.length + 1,
          visible: false,
          destroyed: false,
          wcListeners,
          winListeners,
          destroy: vi.fn(() => {
            if (rec.destroyed) return;
            rec.destroyed = true;
            rec.visible = false;
            for (const fn of winListeners.get("closed") ?? []) fn();
          }),
          show: vi.fn(() => { rec.visible = true; }),
          focus: vi.fn(),
        };
        spotWindows.push(rec);
        return {
          isDestroyed: () => rec.destroyed,
          isVisible: () => rec.visible,
          show: rec.show,
          focus: rec.focus,
          hide: () => { rec.visible = false; },
          destroy: rec.destroy,
          getBounds: () => ({ x: 100, y: 100, width: 640, height: 540 }),
          on: (evt: string, fn: (...args: unknown[]) => void) => {
            const list = winListeners.get(evt) ?? [];
            list.push(fn);
            winListeners.set(evt, list);
          },
          once: (evt: string, fn: (...args: unknown[]) => void) => {
            const list = winListeners.get(evt) ?? [];
            list.push(fn);
            winListeners.set(evt, list);
          },
          webContents: {
            mainFrame: {},
            isDestroyed: () => rec.destroyed,
            setWindowOpenHandler: () => {},
            on: (evt: string, fn: (...args: unknown[]) => void) => {
              const list = wcListeners.get(evt) ?? [];
              list.push(fn);
              wcListeners.set(evt, list);
            },
            removeListener: (evt: string, fn: (...args: unknown[]) => void) => {
              const list = wcListeners.get(evt) ?? [];
              wcListeners.set(evt, list.filter((f) => f !== fn));
            },
          },
        } as never;
      },
    });

    await spotlight.toggle();
    expect(spotWindows).toHaveLength(1);
    expect(spotWindows[0]!.visible).toBe(true);

    const emitSpotCrash = (idx: number, reason: string) => {
      for (const fn of spotWindows[idx]!.wcListeners.get("render-process-gone") ?? []) {
        fn({}, { reason, exitCode: 139 });
      }
    };

    // clean-exit ignored
    emitSpotCrash(0, "clean-exit");
    expect(spotWindows).toHaveLength(1);

    // 3 crashes rebuild Spotlight automatically and restore visibility
    emitSpotCrash(0, "crashed");
    await vi.waitFor(() => expect(spotWindows).toHaveLength(2));
    expect(spotWindows[0]!.destroyed).toBe(true);
    expect(spotWindows[1]!.visible).toBe(true);

    emitSpotCrash(1, "crashed");
    await vi.waitFor(() => expect(spotWindows).toHaveLength(3));
    emitSpotCrash(2, "crashed");
    await vi.waitFor(() => expect(spotWindows).toHaveLength(4));

    // 4th crash within 60s destroys dead window cleanly without infinite loop
    emitSpotCrash(3, "crashed");
    await new Promise((r) => setTimeout(r, 20));
    expect(spotWindows).toHaveLength(4);
    expect(spotWindows[3]!.destroyed).toBe(true);
    expect(spotLogs.some((l) => l.includes("Spotlight") && l.includes("recovery limit reached"))).toBe(true);
  });
});
