import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import type { CapabilityDefinition } from "../capabilityRegistry";
import { GatewayService } from "../gateway/gatewayService";
import { startKernel } from "../server";
import { BrowserControlRelay, registerBrowserCapabilities } from "./browserRelay";
import { BrowserEngineManager } from "../../main/browser/browserManager";
import { BrowserWsClient, serializeBoundedWsResponse, type BrowserRelaySocket } from "../../main/browser/browserWsClient";
import type { BrowserActResult, BrowserInspectResult, BrowserPanelState } from "../../shared/contracts/browser";

const tempDirs: string[] = [];
function makeTempDir(prefix = "syn-relay-e2e-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createNodeWsAdapter(url: string): BrowserRelaySocket {
  const ws = new WebSocket(url);
  const adapter: BrowserRelaySocket = {
    get readyState() {
      return ws.readyState;
    },
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    send: (data: string) => ws.send(data),
    close: () => ws.close(),
  };
  ws.on("open", () => adapter.onopen?.());
  ws.on("message", (raw) => adapter.onmessage?.({ data: raw.toString("utf8") }));
  ws.on("close", (code, reason) => adapter.onclose?.({ code, reason: reason.toString("utf8") }));
  ws.on("error", (err) => adapter.onerror?.(err));
  return adapter;
}

function makeMockSocket(readyState: number = WebSocket.OPEN): WebSocket {
  return { readyState } as unknown as WebSocket;
}

const samplePanelState: BrowserPanelState = {
  activeSpaceId: "research",
  spaces: [
    {
      spaceId: "research",
      name: "日常调研",
      partition: "persist:syn-space-research",
      createdAt: "2026-12-09T00:00:00.000Z",
      updatedAt: "2026-12-09T00:00:00.000Z",
      isDefault: true,
    },
  ],
  url: "https://example.com",
  title: "Example",
  loading: false,
  canGoBack: false,
  canGoForward: false,
  controlMode: "ai",
  overlayHidden: false,
  connectedRelay: true,
};

describe("BrowserControlRelay & registerBrowserCapabilities", () => {
  it("registers desktop clients, dispatches browser:request, and resolves browser:response", async () => {
    const relay = new BrowserControlRelay({ defaultTimeoutMs: 2000 });
    const ws = makeMockSocket();
    const sent: unknown[] = [];

    const handledReg = relay.handleMessage(
      ws,
      {
        type: "browser:register",
        clientId: "win-desktop-1",
        platform: "win32",
        label: "Windows Desktop",
        state: samplePanelState,
      },
      (_target, frame) => {
        sent.push(frame);
        queueMicrotask(() => {
          relay.handleMessage(
            ws,
            {
              type: "browser:response",
              requestId: frame.requestId,
              clientId: "win-desktop-1",
              ok: true,
              result: {
                ok: true,
                spaceId: "research",
                url: "https://example.com",
                title: "Example",
                controlMode: "ai",
                snapshotId: "snap-1",
                isDiff: false,
                elements: [{ ref: "@1", role: "button", tag: "button", name: "Continue" }],
                textExcerpt: "Example Domain",
                timestamp: "2026-12-09T00:00:00.000Z",
              } satisfies BrowserInspectResult,
            },
            () => {},
          );
        });
      },
    );

    expect(handledReg).toBe(true);
    expect(relay.listClients()).toHaveLength(1);
    expect(relay.listClients()[0].clientId).toBe("win-desktop-1");

    const res = await relay.invoke<BrowserInspectResult>("inspect", { spaceId: "research", mode: "full" });
    expect(res.ok).toBe(true);
    expect(res.snapshotId).toBe("snap-1");
    expect(res.elements[0].ref).toBe("@1");
    expect(sent).toHaveLength(1);
  });

  it("ignores non-browser frames, rejects unregistered browser:state, and updates registered client state", () => {
    const relay = new BrowserControlRelay();
    const ws = makeMockSocket();
    expect(relay.handleMessage(ws, { type: "ping", id: "1" }, () => {})).toBe(false);

    // Unregistered socket sending browser:state must be rejected
    expect(
      relay.handleMessage(
        ws,
        {
          type: "browser:state",
          clientId: "mac-1",
          state: { ...samplePanelState, controlMode: "human", url: "https://github.com" },
        },
        () => {},
      ),
    ).toBe(true);
    expect(relay.listClients()).toHaveLength(0);

    // After explicit register, browser:state updates the registered client
    relay.handleMessage(ws, { type: "browser:register", clientId: "mac-1" }, () => {});
    relay.handleMessage(
      ws,
      {
        type: "browser:state",
        clientId: "mac-1",
        state: { ...samplePanelState, controlMode: "human", url: "https://github.com" },
      },
      () => {},
    );
    // Mismatched clientId on browser:state is ignored
    relay.handleMessage(
      ws,
      {
        type: "browser:state",
        clientId: "spoofed-id",
        state: { ...samplePanelState, url: "https://evil.example.com" },
      },
      () => {},
    );

    const clients = relay.listClients();
    expect(clients).toHaveLength(1);
    expect(clients[0].clientId).toBe("mac-1");
    expect(clients[0].state?.controlMode).toBe("human");
    expect(clients[0].state?.url).toBe("https://github.com");
  });

  it("prevents another open socket from hijacking an active clientId while allowing same-socket updates and closed-socket takeover", async () => {
    const relay = new BrowserControlRelay();
    const ws1 = makeMockSocket(WebSocket.OPEN);
    const ws2 = makeMockSocket(WebSocket.OPEN);
    const sentToWs1: string[] = [];
    const sentToWs2: string[] = [];

    relay.handleMessage(
      ws1,
      { type: "browser:register", clientId: "win-1", label: "Legit Desktop" },
      (_target, frame) => {
        sentToWs1.push(frame.requestId);
        queueMicrotask(() => {
          relay.handleMessage(ws1, { type: "browser:response", requestId: frame.requestId, ok: true, result: { ok: true } }, () => {});
        });
      },
    );

    // Hijack attempt by ws2 while ws1 is still OPEN must be ignored
    relay.handleMessage(
      ws2,
      { type: "browser:register", clientId: "win-1", label: "Hijacker" },
      (_target, frame) => {
        sentToWs2.push(frame.requestId);
      },
    );
    expect(relay.listClients()).toHaveLength(1);
    expect(relay.listClients()[0].label).toBe("Legit Desktop");

    await relay.invoke("inspect", {}, { targetClientId: "win-1" });
    expect(sentToWs1).toHaveLength(1);
    expect(sentToWs2).toHaveLength(0);

    // Same socket re-registering updates metadata cleanly
    relay.handleMessage(
      ws1,
      { type: "browser:register", clientId: "win-1", label: "Legit Updated" },
      () => {},
    );
    expect(relay.listClients()[0].label).toBe("Legit Updated");

    // Once ws1 is CLOSED, ws2 may legitimately take over clientId
    (ws1 as unknown as { readyState: number }).readyState = WebSocket.CLOSED;
    relay.handleMessage(
      ws2,
      { type: "browser:register", clientId: "win-1", label: "Reconnected Desktop" },
      () => {},
    );
    expect(relay.listClients()).toHaveLength(1);
    expect(relay.listClients()[0].label).toBe("Reconnected Desktop");
  });

  it("rejects clearly when no desktop client is online or when targetClientId is missing", async () => {
    const relay = new BrowserControlRelay();
    await expect(relay.invoke("inspect", {})).rejects.toThrow(/没有在线的桌面浏览器客户端/);

    const ws = makeMockSocket();
    relay.handleMessage(ws, { type: "browser:register", clientId: "mac-1" }, () => {});
    await expect(relay.invoke("inspect", {}, { targetClientId: "win-missing" })).rejects.toThrow(/win-missing/);
  });

  it("rejects in-flight requests on disconnect and on timeout", async () => {
    vi.useFakeTimers();
    try {
      const relay = new BrowserControlRelay({ defaultTimeoutMs: 500 });
      const ws = makeMockSocket();
      relay.handleMessage(ws, { type: "browser:register", clientId: "win-1" }, () => {});

      const timeoutPromise = relay.invoke("inspect", {});
      const expectTimeout = expect(timeoutPromise).rejects.toThrow(/超时/);
      await vi.advanceTimersByTimeAsync(501);
      await expectTimeout;

      const disconnectPromise = relay.invoke("act", { steps: [{ type: "reload" }] });
      relay.handleDisconnect(ws);
      await expect(disconnectPromise).rejects.toThrow(/已断开/);
      expect(relay.listClients()).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("registers minimal 2 tools (browser_inspect / browser_act) as ephemeral with clientId+digest conflict guard and uncertainTransport lock", async () => {
    const relay = new BrowserControlRelay();
    const definitions: CapabilityDefinition[] = [];
    registerBrowserCapabilities({ relay, definitions });
    registerBrowserCapabilities({ relay, definitions }); // idempotent

    expect(definitions.map((d) => d.id)).toEqual(["browser_inspect", "browser_act"]);
    const inspectDef = definitions.find((d) => d.id === "browser_inspect")!;
    const actDef = definitions.find((d) => d.id === "browser_act")!;
    expect(inspectDef.mutating).toBe(false);
    expect(inspectDef.ephemeral).toBe(true);
    expect(actDef.mutating).toBe(true);
    expect(actDef.ephemeral).toBe(true);

    const ws = makeMockSocket();
    let actCalls = 0;
    let dropNextRequest = false;
    relay.handleMessage(
      ws,
      { type: "browser:register", clientId: "win-1", capabilitiesVersion: 2 },
      (_target, frame) => {
        if (frame.action === "act") {
          actCalls++;
          if (dropNextRequest) {
            dropNextRequest = false;
            queueMicrotask(() => relay.handleDisconnect(ws));
            return;
          }
          queueMicrotask(() => {
            relay.handleMessage(
              ws,
              {
                type: "browser:response",
                requestId: frame.requestId,
                ok: true,
                result: {
                  ok: true,
                  spaceId: "research",
                  actionReceiptId: `rcpt-1`,
                  ...(actCalls > 1 ? { deduplicated: true } : {}),
                  receipts: [
                    {
                      actionReceiptId: `rcpt-1`,
                      stepIndex: 0,
                      stepType: "click",
                      ok: true,
                      ...(actCalls > 1 ? { deduplicated: true } : {}),
                      at: "2026-12-09T00:00:00.000Z",
                    },
                  ],
                  url: "https://example.com",
                  title: "Example",
                  controlMode: "ai",
                } satisfies BrowserActResult,
              },
              () => {},
            );
          });
        }
      },
    );

    const ctx = { caller: "mcp" };
    const first = (await actDef.handler(
      { spaceId: "research", steps: [{ type: "click", ref: "@1" }], idempotencyKey: "k-1" },
      ctx,
    )) as BrowserActResult;
    expect(first.ok).toBe(true);
    expect(first.clientId).toBe("win-1");
    expect(first.deduplicated).toBeUndefined();
    expect(actCalls).toBe(1);

    // 旧预期：中继自身整包缓存 browser_act 成功响应并在重放时拦截转发（actCalls 保持 1）；
    // 新预期（B01 ephemeral:true + 单源裁决下沉桌面 TaskScheduler）：中继对同 clientId+同参数重放正常转发给桌面裁决（actCalls === 2），同时拦截换参冲突与断连未知结果。
    const replay = (await actDef.handler(
      { spaceId: "research", steps: [{ type: "click", ref: "@1" }], idempotencyKey: "k-1" },
      ctx,
    )) as BrowserActResult;
    expect(replay.deduplicated).toBe(true);
    expect(replay.receipts[0].deduplicated).toBe(true);
    expect(actCalls).toBe(2);

    await expect(
      actDef.handler(
        { spaceId: "research", steps: [{ type: "click", ref: "@2" }], idempotencyKey: "k-1" },
        ctx,
      ),
    ).rejects.toThrow(/IDEMPOTENCY_CONFLICT/);

    // Mid-flight /ws disconnect locks the idempotencyKey as UNCERTAIN_TRANSPORT_OUTCOME even after client reconnects
    dropNextRequest = true;
    await expect(
      actDef.handler(
        { spaceId: "research", steps: [{ type: "click", ref: "@3" }], idempotencyKey: "k-uncertain" },
        ctx,
      ),
    ).rejects.toThrow(/已断开/);

    const wsReconnected = makeMockSocket();
    relay.handleMessage(wsReconnected, { type: "browser:register", clientId: "win-1", capabilitiesVersion: 2 }, () => {});
    await expect(
      actDef.handler(
        { spaceId: "research", steps: [{ type: "click", ref: "@3" }], idempotencyKey: "k-uncertain" },
        ctx,
      ),
    ).rejects.toThrow(/UNCERTAIN_TRANSPORT_OUTCOME/);
  });

  it("end-to-end real seam (Kernel HTTP/WS + ModuleHost + CapabilityRegistry + stdio syn-mcp.cjs + BrowserWsClient + BrowserEngineManager)", async () => {
    const root = makeTempDir("syn-relay-real-seam-");
    const dataDir = path.join(root, "kernel-data");
    const desktopDataA = path.join(root, "desktop-a");
    const desktopDataB = path.join(root, "desktop-b");
    const token = "real-seam-browser-token";
    const gatewayService = new GatewayService({
      dataDir,
      magpieConfigDir: root,
      lennyDir: root,
      machine: { machineId: "relay-seam", displayName: "Relay Seam", hostname: "relay-seam", osKind: "linux" },
      execFileImpl: async () => {
        throw new Error("no gateway in seam test");
      },
      claudeStatusProvider: () => ({ loggedIn: false }),
    });
    gatewayService.modelCatalog = async () => null;

    const kernel = await startKernel({
      dataDir,
      authToken: token,
      entries: [],
      entriesFile: path.join(root, "entries.json"),
      port: 0,
      disableAutoMagpie: true,
      gatewayService,
    });

    const authHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    };

    let wsClientA: BrowserWsClient | null = null;
    let wsClientB: BrowserWsClient | null = null;
    let managerA: BrowserEngineManager | null = null;
    let managerB: BrowserEngineManager | null = null;

    try {
      // (a) 3 consecutive offline desktop calls must keep governance module healthy (isolateFault: true)
      for (let i = 0; i < 3; i++) {
        const res = await fetch(`${kernel.baseUrl}/api/capabilities/browser_inspect/invoke`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ input: { spaceId: "research" } }),
        });
        expect(res.status).toBe(503);
      }
      const catalogBody = (await fetch(`${kernel.baseUrl}/api/capabilities/catalog`, {
        headers: { authorization: `Bearer ${token}` },
      }).then((r) => r.json())) as {
        capabilities?: Array<{ id: string }>;
        items?: Array<{ id: string }>;
        result?: { capabilities?: Array<{ id: string }>; items?: Array<{ id: string }> };
      };
      const catalogList =
        catalogBody.capabilities ??
        catalogBody.items ??
        catalogBody.result?.capabilities ??
        catalogBody.result?.items ??
        [];
      expect(catalogList.some((c) => c.id === "browser_inspect")).toBe(true);
      expect(catalogList.some((c) => c.id === "browser_act")).toBe(true);
      const govStatus = kernel.moduleHost.listModuleStates().find((m) => m.id === "governance");
      expect(govStatus?.status).toBe("healthy");

      // Wire real BrowserEngineManager + real BrowserWsClient over real WebSocket to kernel
      let clickSubmitCount = 0;
      let statusReadCount = 0;
      let emitOversizedSnapshot = false;
      const observedCancelFrames: Array<{ targetRequestId?: string }> = [];

      const makeManager = (dir: string, label: string) =>
        new BrowserEngineManager({
          dataDir: dir,
          createView: (space) => {
            let currentUrl = `http://127.0.0.1:41001/${space.spaceId}`;
            let dbgAttached = false;
            const dbgListeners = new Map<string, Array<(...args: unknown[]) => void>>();
            const mockDebugger = {
              isAttached: () => dbgAttached,
              attach: () => {
                dbgAttached = true;
              },
              detach: () => {
                dbgAttached = false;
              },
              sendCommand: async <T>(method: string, params?: Record<string, unknown>): Promise<T> => {
                if (method === "Input.dispatchMouseEvent" && params?.type === "mousePressed") {
                  clickSubmitCount += 1;
                }
                return {} as T;
              },
              on: (ev: string, fn: (...args: unknown[]) => void) => {
                const arr = dbgListeners.get(ev) ?? [];
                arr.push(fn);
                dbgListeners.set(ev, arr);
              },
              removeListener: (ev: string, fn: (...args: unknown[]) => void) => {
                const arr = dbgListeners.get(ev);
                if (!arr) return;
                const i = arr.indexOf(fn);
                if (i >= 0) arr.splice(i, 1);
              },
            };
            return {
              setBounds: () => {},
              setVisible: () => {},
              webContents: {
                debugger: mockDebugger,
                loadURL: async (url: string) => {
                  currentUrl = url;
                },
                getURL: () => currentUrl,
                getTitle: () => `${label}-${space.spaceId}`,
                isLoading: () => false,
                canGoBack: () => false,
                canGoForward: () => false,
                goBack: () => {},
                goForward: () => {},
                reload: () => {},
                stop: () => {},
                capturePage: async () => ({
                  toDataURL: () => `data:image/png;base64,${"A".repeat(emitOversizedSnapshot ? 650_000 : 32)}`,
                }),
                executeJavaScript: async <T>(code: string): Promise<T> => {
                  if (code.includes("LIMIT")) {
                    if (emitOversizedSnapshot) {
                      return {
                        url: currentUrl,
                        title: `${label}-oversized`,
                        textExcerpt: "中".repeat(4000),
                        elements: Array.from({ length: 450 }, (_, idx) => ({
                          ref: `@e${idx + 1}`,
                          role: "button",
                          tag: "button",
                          name: `超大元素按钮_${idx}_${"测".repeat(140)}`,
                          text: "文".repeat(230),
                          href: `https://example.com/${"a".repeat(280)}`,
                          contextKey: `row=WK-${idx}:${"行".repeat(130)}`,
                        })),
                      } as T;
                    }
                    return {
                      url: currentUrl,
                      title: `${label}-${space.spaceId}`,
                      textExcerpt: "Ready",
                      elements: [{ ref: "@e1", role: "button", tag: "button", name: "确认核销入账" }],
                    } as T;
                  }
                  if (code.includes("collectMarkers")) {
                    return {
                      url: currentUrl,
                      title: `${label}-${space.spaceId}`,
                      text: "Ready",
                      markers: [],
                      hasPasswordInput: false,
                      hasOtpInput: false,
                      hasVisibleInput: false,
                    } as T;
                  }
                  if (code.includes("installClickProbe")) {
                    return {
                      found: true,
                      tag: "button",
                      role: "button",
                      name: "确认核销入账",
                      label: "确认核销入账",
                      editable: false,
                      triggersFileInput: false,
                      crossOriginFrame: false,
                      occluded: false,
                      centerX: 30,
                      centerY: 30,
                      probeId: "p-e2e",
                    } as T;
                  }
                  if (code.includes("__syn_click_probe_v2__")) {
                    return {
                      pointerDown: 1,
                      clickDelivered: 1,
                      hitTargetOk: true,
                      wrongTargetHit: false,
                      isTrusted: true,
                    } as T;
                  }
                  if (code.includes("visitRoots")) {
                    statusReadCount += 1;
                    return {
                      found: true,
                      text: statusReadCount === 1 ? "SYNC_PENDING|WK-9002" : "SETTLED_OK|WK-9002",
                    } as T;
                  }
                  return { ok: true } as T;
                },
              },
            };
          },
        });

      const createObservedWsAdapter = (url: string): BrowserRelaySocket => {
        const inner = createNodeWsAdapter(url);
        const wrapper: BrowserRelaySocket = {
          get readyState() {
            return inner.readyState;
          },
          get onopen() {
            return inner.onopen;
          },
          set onopen(fn) {
            inner.onopen = fn;
          },
          get onclose() {
            return inner.onclose;
          },
          set onclose(fn) {
            inner.onclose = fn;
          },
          get onerror() {
            return inner.onerror;
          },
          set onerror(fn) {
            inner.onerror = fn;
          },
          get onmessage() {
            return inner.onmessage;
          },
          set onmessage(fn) {
            inner.onmessage = fn
              ? (ev) => {
                  try {
                    const parsed = JSON.parse(String(ev.data)) as {
                      type?: string;
                      action?: string;
                      payload?: { targetRequestId?: string };
                    };
                    if (parsed.type === "browser:request" && parsed.action === "cancel") {
                      observedCancelFrames.push({ targetRequestId: parsed.payload?.targetRequestId });
                    }
                  } catch {
                    // ignore non-json
                  }
                  fn(ev);
                }
              : null;
          },
          send: (data: string) => inner.send(data),
          close: () => inner.close(),
        };
        return wrapper;
      };

      managerA = makeManager(desktopDataA, "desktop-mac");
      managerB = makeManager(desktopDataB, "desktop-win");
      wsClientA = new BrowserWsClient({
        dataDir: desktopDataA,
        defaultOrigin: kernel.baseUrl,
        target: managerA,
        clientId: "desktop-mac",
        createSocket: createObservedWsAdapter,
      });
      managerA.attachWsClient(wsClientA);
      wsClientB = new BrowserWsClient({
        dataDir: desktopDataB,
        defaultOrigin: kernel.baseUrl,
        target: managerB,
        clientId: "desktop-win",
        createSocket: createNodeWsAdapter,
      });
      managerB.attachWsClient(wsClientB);

      const connA = await wsClientA.connect({ origin: kernel.baseUrl, token });
      const connB = await wsClientB.connect({ origin: kernel.baseUrl, token });
      expect(connA.connected).toBe(true);
      expect(connB.connected).toBe(true);

      // Wait briefly until both browser:register frames settle in kernel relay
      await new Promise((r) => setTimeout(r, 40));

      // (b) Two desktops online without targetClientId -> AMBIGUOUS_BROWSER_CLIENT (HTTP 409)
      const ambRes = await fetch(`${kernel.baseUrl}/api/capabilities/browser_act/invoke`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          input: { spaceId: "research", steps: [{ type: "reload" }] },
        }),
      });
      expect(ambRes.status).toBe(409);
      const ambText = await ambRes.text();
      expect(ambText).toContain("AMBIGUOUS_BROWSER_CLIENT");

      // (c) Real stdio dist/main/syn-mcp.cjs subprocess -> kernel HTTP/Registry/WS -> desktop TaskScheduler
      // Verify human_takeover / partial failure {ok:false} is NOT cached 24h, and retrying with SAME idempotencyKey resumes cleanly with 0 double click!
      const mcpBin = path.resolve(process.cwd(), "dist/main/syn-mcp.cjs");
      expect(fs.existsSync(mcpBin)).toBe(true);
      const mcpChild = spawn(process.execPath, [mcpBin], {
        env: { ...process.env, SYN_V2_URL: kernel.baseUrl, SYN_V2_AUTH_TOKEN: token },
        stdio: ["pipe", "pipe", "pipe"],
      });
      const rl = createInterface({ input: mcpChild.stdout });
      const pendingRpc = new Map<number, (msg: Record<string, unknown>) => void>();
      rl.on("line", (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        try {
          const parsed = JSON.parse(trimmed) as Record<string, unknown>;
          if (typeof parsed.id === "number" && pendingRpc.has(parsed.id)) {
            const fn = pendingRpc.get(parsed.id)!;
            pendingRpc.delete(parsed.id);
            fn(parsed);
          }
        } catch {
          // ignore non-JSON diagnostic lines
        }
      });
      let rpcSeq = 1;
      const callMcp = (method: string, params: Record<string, unknown>) =>
        new Promise<Record<string, unknown>>((resolve, reject) => {
          const id = rpcSeq++;
          const timer = setTimeout(() => {
            pendingRpc.delete(id);
            reject(new Error(`MCP RPC timeout: ${method}`));
          }, 8000);
          pendingRpc.set(id, (msg) => {
            clearTimeout(timer);
            resolve(msg);
          });
          mcpChild.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
        });

      try {
        await callMcp("initialize", {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "relay-e2e-test", version: "1.0.0" },
        });

        const recoverArgs = {
          spaceId: "research",
          targetClientId: "desktop-mac",
          idempotencyKey: "e2e-mcp-recover-1",
          steps: [
            { type: "click", selector: "#btn-submit-settlement" },
            { type: "extract", selector: "#settlement-sync-status", expectText: "SETTLED_OK" },
          ],
        };

        // Call 1 while research is taken over by human -> {ok:false}, MUST NOT poison 24h cache
        await managerA.setControlMode("human", "人工核对", "research");
        const rTakeover = await callMcp("tools/call", { name: "browser_act", arguments: recoverArgs });
        const payloadTakeover = JSON.parse(
          ((rTakeover.result as { content: Array<{ text: string }> }).content[0]!).text,
        ) as BrowserActResult;
        expect(payloadTakeover.ok).toBe(false);
        expect(payloadTakeover.humanRequired?.reason).toBe("human_takeover");
        expect(clickSubmitCount).toBe(0);

        // Hand back to AI -> Call 2 with SAME idempotencyKey executes step 0 (clickSubmitCount=1), fails step 1 (SYNC_PENDING)
        await managerA.setControlMode("ai", undefined, "research");
        const rPartial = await callMcp("tools/call", { name: "browser_act", arguments: recoverArgs });
        const payloadPartial = JSON.parse(
          ((rPartial.result as { content: Array<{ text: string }> }).content[0]!).text,
        ) as BrowserActResult;
        expect(payloadPartial.ok).toBe(false);
        expect(clickSubmitCount).toBe(1);
        expect(payloadPartial.receipts[0]?.ok).toBe(true);
        expect(payloadPartial.receipts[1]?.ok).toBe(false);

        // Call 3 with SAME idempotencyKey -> resumes from checkpoint, skips step 0 (clickSubmitCount STAYS 1!), reads SETTLED_OK
        const rRecovered = await callMcp("tools/call", { name: "browser_act", arguments: recoverArgs });
        const payloadRecovered = JSON.parse(
          ((rRecovered.result as { content: Array<{ text: string }> }).content[0]!).text,
        ) as BrowserActResult;
        expect(payloadRecovered.ok).toBe(true);
        expect(payloadRecovered.clientId).toBe("desktop-mac");
        expect(clickSubmitCount).toBe(1);
        expect(payloadRecovered.receipts[0]?.deduplicated).toBe(true);
        expect(payloadRecovered.receipts[1]?.extractedText).toContain("SETTLED_OK");
      } finally {
        rl.close();
        mcpChild.kill("SIGTERM");
      }

      // (d1) HTTP AbortController.abort() propagates through router -> CapabilityRegistry -> BrowserControlRelay cancel frame -> aborts desktop long wait
      const ac = new AbortController();
      const abortStart = Date.now();
      const longActPromise = fetch(`${kernel.baseUrl}/api/capabilities/browser_act/invoke`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          input: {
            spaceId: "social",
            targetClientId: "desktop-mac",
            steps: [{ type: "wait", ms: 15_000 }],
          },
        }),
        signal: ac.signal,
      }).catch((err) => err);

      await new Promise((r) => setTimeout(r, 80));
      ac.abort();
      await longActPromise;

      // Wait for cancel frame to reach desktop and stop the in-flight social task well before 15s
      await new Promise((r) => setTimeout(r, 120));
      const elapsedAbortMs = Date.now() - abortStart;
      expect(elapsedAbortMs).toBeLessThan(2000);
      expect(observedCancelFrames.length).toBeGreaterThanOrEqual(1);
      expect(typeof observedCancelFrames[0]?.targetRequestId).toBe("string");
      const socialQuickRes = await fetch(`${kernel.baseUrl}/api/capabilities/browser_act/invoke`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          input: {
            spaceId: "social",
            targetClientId: "desktop-mac",
            steps: [{ type: "wait", ms: 10 }],
          },
        }),
      });
      expect(socialQuickRes.status).toBe(200);

      // (d2) Oversized snapshot (> 650 KiB) is bounded <= 512 KiB UTF-8 over real /ws without breaking the 1 MiB socket
      emitOversizedSnapshot = true;
      const bigInspectRes = await fetch(`${kernel.baseUrl}/api/capabilities/browser_inspect/invoke`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          input: {
            spaceId: "research",
            targetClientId: "desktop-mac",
            includeScreenshot: true,
            maxElements: 450,
          },
        }),
      });
      expect(bigInspectRes.status).toBe(200);
      const bigEnvelope = (await bigInspectRes.json()) as { result: BrowserInspectResult };
      expect(bigEnvelope.result.ok).toBe(true);
      expect(bigEnvelope.result.screenshotDataUrl).toBeUndefined();
      expect(bigEnvelope.result.truncatedDom).toBe(true);
      expect(bigEnvelope.result.elements.length).toBeLessThanOrEqual(80);
      expect(Buffer.byteLength(JSON.stringify(bigEnvelope.result), "utf8")).toBeLessThanOrEqual(512 * 1024);

      // Direct unit boundary check on serializeBoundedWsResponse <= 512 KiB
      const boundedStr = serializeBoundedWsResponse({
        type: "browser:response",
        requestId: "req-huge",
        ok: true,
        result: {
          ok: true,
          screenshotDataUrl: `data:image/png;base64,${"B".repeat(700_000)}`,
          elements: Array.from({ length: 300 }, (_, i) => ({ ref: `@e${i}`, name: "Z".repeat(500) })),
          textExcerpt: "文".repeat(10_000),
        },
      });
      expect(Buffer.byteLength(boundedStr, "utf8")).toBeLessThanOrEqual(512 * 1024);
    } finally {
      wsClientA?.stop();
      wsClientB?.stop();
      await managerA?.dispose();
      await managerB?.dispose();
      await kernel.dispose();
    }
  }, 20_000);

  it("rejects single-lane browser_act on legacy v1 desktop client with BROWSER_CLIENT_UPGRADE_REQUIRED and 0 forwarded writes (B11)", async () => {
    const relay = new BrowserControlRelay();
    const definitions: CapabilityDefinition[] = [];
    registerBrowserCapabilities({ relay, definitions });
    const actDef = definitions.find((d) => d.id === "browser_act")!;

    const wsLegacy = makeMockSocket();
    let legacyReceivedWrites = 0;
    // Register WITHOUT capabilitiesVersion -> defaults to v1
    relay.handleMessage(
      wsLegacy,
      { type: "browser:register", clientId: "legacy-desktop-v1", platform: "darwin" },
      (_target, frame) => {
        if (frame.action === "act") legacyReceivedWrites += 1;
      },
    );
    expect(relay.listClients()[0]?.capabilitiesVersion).toBe(1);

    let caughtErr: (Error & { code?: string; statusCode?: number }) | null = null;
    try {
      await actDef.handler(
        {
          spaceId: "research",
          steps: [
            { type: "extract", selector: "#status", expectText: "READY" },
            { type: "click", selector: "#submit-order" },
          ],
          idempotencyKey: "b11-legacy-guard",
        },
        { caller: "mcp" },
      );
    } catch (err) {
      caughtErr = err as Error & { code?: string; statusCode?: number };
    }

    expect(caughtErr).not.toBeNull();
    expect(caughtErr?.message).toContain("BROWSER_CLIENT_UPGRADE_REQUIRED");
    expect(caughtErr?.code).toBe("BROWSER_CLIENT_UPGRADE_REQUIRED");
    expect(caughtErr?.statusCode).toBe(409);
    expect(legacyReceivedWrites).toBe(0);
  });

  it("isolates lane A exceptions inside batch tasks[] and aborts lane B via real cancel frame with 0 late writes (B12)", async () => {
    const root = makeTempDir("syn-relay-b12-");
    const dataDir = path.join(root, "kernel-data");
    const desktopData = path.join(root, "desktop-b12");
    const token = "b12-seam-token";
    const gatewayService = new GatewayService({
      dataDir,
      magpieConfigDir: root,
      lennyDir: root,
      machine: { machineId: "relay-b12", displayName: "Relay B12", hostname: "relay-b12", osKind: "linux" },
      execFileImpl: async () => {
        throw new Error("no gateway in b12 test");
      },
      claudeStatusProvider: () => ({ loggedIn: false }),
    });
    gatewayService.modelCatalog = async () => null;

    const kernel = await startKernel({
      dataDir,
      authToken: token,
      entries: [],
      entriesFile: path.join(root, "entries.json"),
      port: 0,
      disableAutoMagpie: true,
      gatewayService,
    });

    const authHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    };

    let laneBLateWrites = 0;
    let laneBEnteredWait = false;
    const cancelFrames: Array<{ targetRequestId?: string }> = [];
    let manager: BrowserEngineManager | null = null;
    let wsClient: BrowserWsClient | null = null;

    try {
      manager = new BrowserEngineManager({
        dataDir: desktopData,
        createView: (space) => {
          if (space.spaceId === "research") {
            throw new Error("LANE_A_VIEW_CRASH");
          }
          let dbgAttached = false;
          const dbgListeners = new Map<string, Array<(...args: unknown[]) => void>>();
          return {
            setBounds: () => {},
            setVisible: () => {},
            webContents: {
              debugger: {
                isAttached: () => dbgAttached,
                attach: () => {
                  dbgAttached = true;
                },
                detach: () => {
                  dbgAttached = false;
                },
                sendCommand: async <T>(method: string, params?: Record<string, unknown>): Promise<T> => {
                  if (method === "Input.dispatchMouseEvent" && params?.type === "mousePressed") {
                    laneBLateWrites += 1;
                  }
                  return {} as T;
                },
                on: (ev: string, fn: (...args: unknown[]) => void) => {
                  const arr = dbgListeners.get(ev) ?? [];
                  arr.push(fn);
                  dbgListeners.set(ev, arr);
                },
                removeListener: (ev: string, fn: (...args: unknown[]) => void) => {
                  const arr = dbgListeners.get(ev);
                  if (!arr) return;
                  const i = arr.indexOf(fn);
                  if (i >= 0) arr.splice(i, 1);
                },
              },
              loadURL: async () => {},
              getURL: () => "http://127.0.0.1:41002/social",
              getTitle: () => "social",
              isLoading: () => false,
              canGoBack: () => false,
              canGoForward: () => false,
              goBack: () => {},
              goForward: () => {},
              reload: () => {},
              stop: () => {},
              executeJavaScript: async <T>(code: string): Promise<T> => {
                if (code.includes("LIMIT")) {
                  return { url: "http://127.0.0.1:41002/social", title: "social", textExcerpt: "Ready", elements: [] } as T;
                }
                if (code.includes("collectMarkers")) {
                  return {
                    url: "http://127.0.0.1:41002/social",
                    title: "social",
                    text: "Ready",
                    markers: [],
                    hasPasswordInput: false,
                    hasOtpInput: false,
                    hasVisibleInput: false,
                  } as T;
                }
                if (code.includes("visitRoots")) {
                  laneBEnteredWait = true;
                  return { found: false, text: "" } as T;
                }
                if (code.includes("installClickProbe")) {
                  return {
                    found: true,
                    tag: "button",
                    role: "button",
                    name: "提交",
                    label: "提交",
                    editable: false,
                    triggersFileInput: false,
                    crossOriginFrame: false,
                    occluded: false,
                    centerX: 25,
                    centerY: 25,
                    probeId: "p-b12",
                  } as T;
                }
                if (code.includes("__syn_click_probe_v2__")) {
                  return {
                    pointerDown: 1,
                    clickDelivered: 1,
                    hitTargetOk: true,
                    wrongTargetHit: false,
                    isTrusted: true,
                  } as T;
                }
                return { ok: true } as T;
              },
            },
          };
        },
      });

      // 1. Direct batch exception isolation: lane A throws in createView -> returns structured failure, sibling lane B completes normally!
      const isolatedBatch = await manager.act({
        tasks: [
          { taskId: "lane-a", spaceId: "research", steps: [{ type: "wait", ms: 5 }] },
          { taskId: "lane-b", spaceId: "social", steps: [{ type: "wait", ms: 10 }] },
        ],
      });
      expect(isolatedBatch.ok).toBe(false);
      expect(isolatedBatch.tasks).toHaveLength(2);
      expect(isolatedBatch.tasks?.[0]).toMatchObject({ taskId: "lane-a", ok: false, status: "failed" });
      expect(isolatedBatch.tasks?.[0]?.error).toContain("LANE_A_VIEW_CRASH");
      expect(isolatedBatch.tasks?.[1]).toMatchObject({ taskId: "lane-b", ok: true, status: "completed" });

      // 2. Real WS seam: lane A throws while lane B waits before a write step -> HTTP caller aborts -> real cancel frame arrives & lane B executes 0 late writes!
      const observedSocket = (url: string): BrowserRelaySocket => {
        const inner = createNodeWsAdapter(url);
        return {
          get readyState() {
            return inner.readyState;
          },
          get onopen() {
            return inner.onopen;
          },
          set onopen(fn) {
            inner.onopen = fn;
          },
          get onclose() {
            return inner.onclose;
          },
          set onclose(fn) {
            inner.onclose = fn;
          },
          get onerror() {
            return inner.onerror;
          },
          set onerror(fn) {
            inner.onerror = fn;
          },
          get onmessage() {
            return inner.onmessage;
          },
          set onmessage(fn) {
            inner.onmessage = fn
              ? (ev) => {
                  try {
                    const parsed = JSON.parse(String(ev.data)) as {
                      type?: string;
                      action?: string;
                      payload?: { targetRequestId?: string };
                    };
                    if (parsed.type === "browser:request" && parsed.action === "cancel") {
                      cancelFrames.push({ targetRequestId: parsed.payload?.targetRequestId });
                    }
                  } catch {
                    // ignore
                  }
                  fn(ev);
                }
              : null;
          },
          send: (d: string) => inner.send(d),
          close: () => inner.close(),
        };
      };

      wsClient = new BrowserWsClient({
        dataDir: desktopData,
        defaultOrigin: kernel.baseUrl,
        target: manager,
        clientId: "desktop-b12",
        createSocket: observedSocket,
      });
      manager.attachWsClient(wsClient);
      const conn = await wsClient.connect({ origin: kernel.baseUrl, token });
      expect(conn.connected).toBe(true);
      await new Promise((r) => setTimeout(r, 30));

      const ac = new AbortController();
      const tStart = Date.now();
      const abortedBatch = fetch(`${kernel.baseUrl}/api/capabilities/browser_act/invoke`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          input: {
            targetClientId: "desktop-b12",
            tasks: [
              { taskId: "lane-a", spaceId: "research", steps: [{ type: "wait", ms: 10 }] },
              {
                taskId: "lane-b",
                spaceId: "social",
                steps: [
                  { type: "wait", selector: "#never-ready", ms: 10_000 },
                  { type: "click", selector: "#late-write-btn" },
                ],
              },
            ],
          },
        }),
        signal: ac.signal,
      }).catch((err) => err);

      await vi.waitFor(() => {
        expect(laneBEnteredWait).toBe(true);
      });
      ac.abort();
      await abortedBatch;

      await vi.waitFor(() => {
        expect(cancelFrames.length).toBeGreaterThanOrEqual(1);
      });
      expect(Date.now() - tStart).toBeLessThan(2000);
      await new Promise((r) => setTimeout(r, 150));
      expect(laneBLateWrites).toBe(0);
    } finally {
      wsClient?.stop();
      await manager?.dispose();
      await kernel.dispose();
    }
  }, 20_000);
});
