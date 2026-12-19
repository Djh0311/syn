import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  deleteApiKeyProvider,
  getApiKeyProvider,
  getApiKeyProviderSecret,
  listApiKeyProviders,
} from "../src/account-gateway/apiKeyProviders";
import { McpVault } from "../src/account-gateway/mcpVault";
import { startGateway } from "../src/account-gateway/server";
import { capabilityTools as cliCapabilityTools } from "../src/cli/cliCatalog";
import { applyApiKeyProvidersSyncBundle, applyMcpVaultSyncBundle } from "../src/infra/gateway/credentialBundleOwner";
import { mutateMcpRemoteSyncRecord } from "../src/infra/gateway/mcpRemoteSyncStore";
import { clearProtectedKeyCacheForTests } from "../src/infra/secretStore";
import { capabilityTools as kernelCapabilityTools } from "../src/kernel/capabilityCatalog";
import type { CapabilityDefinition } from "../src/kernel/capabilityRegistry";
import { isRenewalSyncOwner } from "../src/kernel/config";
import {
  CREDENTIAL_SYNC_PATH,
  deliverCredentialSyncEnvelopeViaOwner,
  exportCredentialSyncEnvelope,
  recordDeletedApiKeyProviderTombstone,
  syncCredentialsWithPeers,
} from "../src/kernel/credentialSync";
import { readGatewayStorageId } from "../src/kernel/gateway/ownGatewayBackend";
import { MarkdownStore } from "../src/kernel/memory/markdownStore";
import { MorningService } from "../src/kernel/memory/morningReport";
import { startKernel } from "../src/kernel/server";
import { registerFleetUpgradeCapabilities } from "../src/kernel/upgrade/fleetOrchestrator";
import { readFleetJobStore } from "../src/kernel/upgrade/fleetJobStore";
import { formatFallbackMcpTools } from "../src/mcp/synMcpServer";
import { CAPABILITY_SUMMARIES, fixedCapabilityGavelCategory } from "../src/shared/capabilitySummaries";
import { RoomListResponseSchema, type DiscussionRoom } from "../src/shared/contracts/rooms";
import type * as P from "../src/shared/protocol";
import { RemoteKernelClient } from "../src/shared/remoteClient";
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  LONG_POLL_TIMEOUT_MS,
  resolveRequestTimeoutMs,
} from "../src/shared/remoteClientTimeout";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("Syn v0.3.6 W2-A backend architectural debts & timeouts", () => {
  const prevSecretStore = process.env.SYN_SECRET_STORE;

  beforeEach(() => {
    process.env.SYN_SECRET_STORE = "file";
    clearProtectedKeyCacheForTests();
  });

  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()!();
    }
    while (tempDirs.length) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
    if (prevSecretStore === undefined) delete process.env.SYN_SECRET_STORE;
    else process.env.SYN_SECRET_STORE = prevSecretStore;
    clearProtectedKeyCacheForTests();
  });

  it("1. 验金石 #1（债 #1）：经由 create_discussion_room 能力创建讨论组时，内核 EventBus 立刻发出 room-updated(created) 且 REST GET /api/rooms 立即可见", async () => {
    const dir = makeTempDir("syn-w2a-rooms-");
    const token = "syn_w2a_room_test_token";
    const kernel = await startKernel({
      dataDir: dir,
      host: "127.0.0.1",
      port: 0,
      authToken: token,
      disableAutoMagpie: true,
      entries: [],
    });
    cleanups.push(() => kernel.dispose());

    const client = new RemoteKernelClient(kernel.baseUrl, { token });
    const snap = await client.snapshot();
    const wsAbort = new AbortController();
    const socket = await client.openSocket(snap.epoch, snap.seq, wsAbort.signal);
    cleanups.push(async () => {
      wsAbort.abort();
      socket.close();
    });
    const events: P.WsEventPayload[] = [];
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("open", () => resolve(), { once: true });
      socket.addEventListener("error", (err) => reject(err), { once: true });
    });
    const roomUpdatedPromise = new Promise<Extract<P.WsEventPayload, { type: "room-updated" }>>((resolve) => {
      socket.addEventListener("message", (ev) => {
        const frame = JSON.parse(String(ev.data)) as { type?: string; event?: P.WsEventPayload };
        if (frame.type === "event" && frame.event) {
          events.push(frame.event);
          if (frame.event.type === "room-updated") {
            resolve(frame.event);
          }
        }
      });
    });

    const createdRes = await client.invokeCapability("create_discussion_room", {
      title: "验金石零刷新讨论组",
      mode: "blind",
      members: [
        { label: "模型甲", entryId: "codex" },
        { label: "模型乙", entryId: "claude" },
      ],
    });
    const created = createdRes.result as DiscussionRoom;
    expect(created.roomId).toBeTruthy();

    const roomEvent = await Promise.race([
      roomUpdatedPromise,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Timed out waiting for room-updated WS event")), 3000)),
    ]);
    expect(roomEvent.roomId).toBe(created.roomId);
    expect(roomEvent.action).toBe("created");
    expect(roomEvent.summary?.title).toBe("验金石零刷新讨论组");

    const listRes = await client.request("/api/rooms", RoomListResponseSchema);
    expect(listRes.rooms.some((r) => r.roomId === created.roomId && r.title === "验金石零刷新讨论组")).toBe(true);
  });

  it("2. 债 #2：变更包经所有者校验落盘（含运行中本机网关 HTTP 入口与防跨站护栏）且非 mcpRemoteServices 的 400 不被降级掩错", async () => {
    const dir = makeTempDir("syn-w2a-cred-owner-");
    const stateDir = path.join(dir, "account-gateway");
    const gw = await startGateway({
      dataDir: dir,
      stateDir,
      host: "127.0.0.1",
      port: 0,
      mcpPort: 0,
      refreshMs: 0,
      configHome: makeTempDir("syn-w2a-cfg-"),
      lennyHome: makeTempDir("syn-w2a-lenny-"),
    });
    cleanups.push(() => gw.close());

    const storageId = readGatewayStorageId(dir);
    expect(storageId).toBeTruthy();

    // Cross-site browser headers must be rejected with 403 on owner sync-apply endpoints
    const crossSiteApi = await fetch(`http://127.0.0.1:${gw.port}/api/api-key-providers/sync-apply`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "sec-fetch-site": "cross-site",
        "x-syn-storage-id": storageId!,
      },
      body: JSON.stringify({ version: 1, items: [] }),
    });
    expect(crossSiteApi.status).toBe(403);

    const crossSiteMcp = await fetch(`http://127.0.0.1:${gw.mcpPort}/api/mcp/vault/sync-apply`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://evil.example",
        "x-syn-storage-id": storageId!,
      },
      body: JSON.stringify({ version: 1, items: [] }),
    });
    expect(crossSiteMcp.status).toBe(403);

    // Deliver envelope via running gateway owner HTTP endpoints
    const mergeRes = await deliverCredentialSyncEnvelopeViaOwner(
      {
        dir,
        control: {
          accountGateway: {
            gatewayUrl: `http://127.0.0.1:${gw.port}`,
            mcpUrl: `http://127.0.0.1:${gw.mcpPort}`,
            usesLocalAccountStore: true,
          },
        },
      },
      {
        version: 1,
        sourceMachineId: "remote-mac",
        exportedAt: "2026-12-10T10:00:00.000Z",
        apiKeyProviders: [
          {
            providerId: "deepseek",
            displayName: "DeepSeek Owner",
            baseUrl: "https://api.deepseek.com/v1",
            enabled: true,
            apiKey: "sk-owner-delivered-9999",
            models: [{ id: "deepseek-chat", enabled: true }],
            updatedAt: "2026-12-10T10:00:00.000Z",
          },
          {
            providerId: "claude-team",
            displayName: "Forbidden",
            baseUrl: "https://api.example.com/v1",
            enabled: true,
            apiKey: "sk-ant-oat-forbidden",
            models: [],
            updatedAt: "2026-12-10T10:00:00.000Z",
          },
        ],
        mcpSecrets: [
          {
            serviceId: "mobbin",
            secretPayload: { accessToken: "mobbin_owner_tok_8888" },
            updatedAt: "2026-12-10T10:00:00.000Z",
          },
        ],
      },
    );
    expect(mergeRes).toEqual({ appliedApiKeys: 1, appliedMcp: 1, skipped: 0, rejected: 1 });
    expect(getApiKeyProvider(dir, "deepseek")?.displayName).toBe("DeepSeek Owner");
    expect(getApiKeyProviderSecret(dir, "deepseek")).toBe("sk-owner-delivered-9999");
    expect(listApiKeyProviders(dir).some((p) => p.providerId === "claude-team")).toBe(false);
    expect(new McpVault(stateDir).get("mobbin")?.accessToken).toBe("mobbin_owner_tok_8888");

    // Direct L2 owner version validation rejects unsupported bundle version
    expect(() => applyApiKeyProvidersSyncBundle(dir, { version: 99, items: [] })).toThrow();
    expect(() => applyMcpVaultSyncBundle(dir, { version: 99, items: [] })).toThrow();

    // Non-mcpRemoteServices HTTP 400 must NOT downgrade & mask error
    const dirPush = makeTempDir("syn-w2a-push-400-");
    mutateMcpRemoteSyncRecord(dirPush, (cur) => ({
      next: {
        ...cur,
        localCatalog: [
          {
            id: "linear",
            name: "Linear",
            transport: "http",
            url: "https://mcp.linear.app/mcp",
            enabled: true,
            source: "custom",
          },
        ],
      },
      value: undefined,
    }));

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const nonDowngradeCalls: Array<{ body: Record<string, unknown> }> = [];
      const bad400Fetch: typeof fetch = vi.fn(async (_url, init) => {
        if (init?.method === "POST") {
          nonDowngradeCalls.push({ body: JSON.parse(String(init.body)) });
          return new Response(JSON.stringify({ error: "Invalid timestamp in payload" }), {
            status: 400,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({
            version: 1,
            sourceMachineId: "peer-1",
            exportedAt: "2026-12-10T10:00:00.000Z",
            apiKeyProviders: [],
            mcpSecrets: [],
          }),
          { status: 200 },
        );
      });

      const failRes = await syncCredentialsWithPeers(
        {
          dir: dirPush,
          machine: { machineId: "node-a" },
          nodeConfigs: () => [{ nodeId: "peer-1", baseUrl: "http://127.0.0.1:18941", isLocal: false, token: "tok" }],
        },
        { fetchImpl: bad400Fetch, direction: "push" },
      );
      expect(nonDowngradeCalls).toHaveLength(1);
      expect(failRes.peersFailed).toBe(1);
      expect(failRes.results[0].error).toContain("HTTP 400");
      expect(failRes.results[0].error).toContain("Invalid timestamp in payload");

      // Explicit unrecognized_keys on mcpRemoteServices SHOULD downgrade to legacy envelope
      const downgradeBodies: Array<Record<string, unknown>> = [];
      const compatFetch: typeof fetch = vi.fn(async (url, init) => {
        if (String(url).endsWith(CREDENTIAL_SYNC_PATH) && init?.method === "POST") {
          const parsed = JSON.parse(String(init.body)) as Record<string, unknown>;
          downgradeBodies.push(parsed);
          if ("mcpRemoteServices" in parsed) {
            return new Response(
              JSON.stringify({
                error: "Validation error",
                issues: [{ code: "unrecognized_keys", keys: ["mcpRemoteServices"] }],
              }),
              { status: 400, headers: { "content-type": "application/json" } },
            );
          }
          return new Response(JSON.stringify({ appliedApiKeys: 0, appliedMcp: 0, skipped: 0, rejected: 0 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response("{}", { status: 200 });
      });

      const okRes = await syncCredentialsWithPeers(
        {
          dir: dirPush,
          machine: { machineId: "node-a" },
          nodeConfigs: () => [{ nodeId: "peer-1", baseUrl: "http://127.0.0.1:18941", isLocal: false, token: "tok" }],
        },
        { fetchImpl: compatFetch, direction: "push" },
      );
      expect(okRes.peersSucceeded).toBe(1);
      expect(downgradeBodies).toHaveLength(2);
      expect("mcpRemoteServices" in downgradeBodies[0]).toBe(true);
      expect("mcpRemoteServices" in downgradeBodies[1]).toBe(false);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("2b. 债 #2 三连修：冷启 storageId:undefined 仍走 HTTP sync-apply + 409 回落 + 同包 clearHeaderIds 不丢新凭据 + 异步窗口新 tombstone 不被覆盖", async () => {
    const dir = makeTempDir("syn-w2a-cred-3fix-");
    const stateDir = path.join(dir, "account-gateway");
    const gw = await startGateway({
      dataDir: dir,
      stateDir,
      host: "127.0.0.1",
      port: 0,
      mcpPort: 0,
      refreshMs: 0,
      configHome: makeTempDir("syn-w2a-3fix-cfg-"),
      lennyHome: makeTempDir("syn-w2a-3fix-lenny-"),
    });
    cleanups.push(() => gw.close());
    const storageId = readGatewayStorageId(dir)!;
    expect(storageId).toBeTruthy();

    // (1a) Cold start: accountGateway.storageId is undefined and usesLocalAccountStore is false -> MUST still deliver via HTTP sync-apply!
    let sawMcpSyncApplyHeader = "";
    const spyFetch: typeof fetch = async (url, init) => {
      if (String(url).endsWith("/api/mcp/vault/sync-apply")) {
        sawMcpSyncApplyHeader = new Headers(init?.headers).get("x-syn-storage-id") ?? "";
      }
      return fetch(url, init);
    };
    const coldRes = await deliverCredentialSyncEnvelopeViaOwner(
      {
        dir,
        control: {
          accountGateway: {
            gatewayUrl: `http://127.0.0.1:${gw.port}`,
            mcpUrl: `http://127.0.0.1:${gw.mcpPort}`,
            usesLocalAccountStore: false,
            storageId: undefined,
          },
        } as never,
      },
      {
        version: 1,
        sourceMachineId: "remote-mac",
        exportedAt: "2026-12-10T08:00:00.000Z",
        apiKeyProviders: [],
        mcpSecrets: [
          {
            serviceId: "linear",
            secretPayload: { headers: { Authorization: "Bearer old-hdr" }, accessToken: "old-tok" },
            updatedAt: "2026-12-10T08:00:00.000Z",
          },
        ],
        mcpRemoteServices: [
          {
            id: "linear",
            name: "Linear",
            transport: "http",
            url: "https://mcp.linear.app/mcp",
            enabled: true,
            updatedAt: "2026-12-10T08:00:00.000Z",
          },
        ],
      },
      { fetchImpl: spyFetch },
    );
    expect(sawMcpSyncApplyHeader).toBe(storageId);
    expect(coldRes.appliedMcp).toBe(1);

    // (1b) Mismatched x-syn-storage-id on /api/mcp/vault/sync-apply returns 409 (aligned with server.ts:474) instead of 403
    const mismatchMcpRes = await fetch(`http://127.0.0.1:${gw.mcpPort}/api/mcp/vault/sync-apply`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-syn-storage-id": "00000000-0000-4000-8000-000000000000",
      },
      body: JSON.stringify({ version: 1, items: [] }),
    });
    expect(mismatchMcpRes.status).toBe(409);

    // (2) Same-bundle clearHeaderIds (origin changed) + newer mcpSecret (timestamp older than Date.now()) MUST apply without being skipped!
    const stateBefore = JSON.parse(
      fs.readFileSync(path.join(dir, "modules", "credential-sync", "state.json"), "utf8"),
    ) as { mcpSecrets: Record<string, { updatedAt: string; hash?: string }> };
    const bundleRes = applyMcpVaultSyncBundle(
      dir,
      {
        version: 1,
        exportedAt: "2026-12-10T09:00:00.000Z",
        clearHeaderIds: ["linear"],
        items: [
          {
            serviceId: "linear",
            secretPayload: { accessToken: "new-cross-origin-tok" },
            updatedAt: "2026-12-10T09:00:00.000Z",
          },
        ],
        knownMeta: stateBefore.mcpSecrets,
      },
    );
    expect(bundleRes.applied).toBe(1);
    expect(bundleRes.skipped).toBe(0);
    expect(bundleRes.cleared).toBe(1);
    expect(new McpVault(stateDir).get("linear")).toEqual({ accessToken: "new-cross-origin-tok" });

    // (3) Tombstone written during async HTTP delivery window must NOT be clobbered by stale snapshot in persistMergedSyncMeta!
    // Seed provider "tombstone-race" at t=10:00:00, then deliver another key "other-key" while concurrent tombstone fires mid-await.
    await deliverCredentialSyncEnvelopeViaOwner(
      { dir, control: undefined },
      {
        version: 1,
        sourceMachineId: "remote-mac",
        exportedAt: "2026-12-10T10:00:00.000Z",
        apiKeyProviders: [
          {
            providerId: "tombstone-race",
            displayName: "Race",
            baseUrl: "https://api.example.com/v1",
            enabled: true,
            apiKey: "sk-race-1111",
            models: [],
            updatedAt: "2026-12-10T10:00:00.000Z",
          },
        ],
        mcpSecrets: [],
      },
    );

    let injectedTombstone = false;
    const racingFetch: typeof fetch = async (url, init) => {
      if (!injectedTombstone && String(url).endsWith("/api/api-key-providers/sync-apply")) {
        injectedTombstone = true;
        deleteApiKeyProvider(dir, "tombstone-race");
        recordDeletedApiKeyProviderTombstone(dir, "tombstone-race");
      }
      return fetch(url, init);
    };
    await deliverCredentialSyncEnvelopeViaOwner(
      {
        dir,
        control: {
          accountGateway: {
            gatewayUrl: `http://127.0.0.1:${gw.port}`,
            mcpUrl: `http://127.0.0.1:${gw.mcpPort}`,
            usesLocalAccountStore: true,
            storageId,
          },
        } as never,
      },
      {
        version: 1,
        sourceMachineId: "remote-mac",
        exportedAt: "2026-12-10T10:05:00.000Z",
        apiKeyProviders: [
          {
            providerId: "other-key",
            displayName: "Other",
            baseUrl: "https://api.example.com/v1",
            enabled: true,
            apiKey: "sk-other-2222",
            models: [],
            updatedAt: "2026-12-10T10:05:00.000Z",
          },
        ],
        mcpSecrets: [],
      },
      { fetchImpl: racingFetch },
    );

    const stateAfter = JSON.parse(
      fs.readFileSync(path.join(dir, "modules", "credential-sync", "state.json"), "utf8"),
    ) as { apiKeyProviders: Record<string, { deleted?: boolean }> };
    expect(stateAfter.apiKeyProviders["tombstone-race"]?.deleted).toBe(true);

    const exported = exportCredentialSyncEnvelope(dir, "local-node");
    const tombstoned = exported.apiKeyProviders.find((p) => p.providerId === "tombstone-race");
    expect(tombstoned?.deleted).toBe(true);
  });

  it("3. 债 #4：显式 renewalSyncNode/machineRole 控制续费定时归属 + 晨间撤销靠结构化 kind/sourceId/undoOf 识别（改掉中文 summary 仍识别）", () => {
    const dirDefault = makeTempDir("syn-w2a-cfg-default-");
    expect(isRenewalSyncOwner(dirDefault, { machineId: "m1", osKind: "wsl" })).toBe(true);
    expect(isRenewalSyncOwner(dirDefault, { machineId: "m2", osKind: "mac" })).toBe(true);
    expect(isRenewalSyncOwner(dirDefault, { machineId: "m3", osKind: "linux" })).toBe(true);

    // Explicit renewalSyncNode overrides osKind
    const dirLocalMac = makeTempDir("syn-w2a-cfg-local-");
    fs.writeFileSync(path.join(dirLocalMac, "settings.json"), JSON.stringify({ renewalSyncNode: "local" }));
    expect(isRenewalSyncOwner(dirLocalMac, { machineId: "mac-1", osKind: "mac" })).toBe(true);

    const dirRemoteWsl = makeTempDir("syn-w2a-cfg-remote-");
    fs.writeFileSync(path.join(dirRemoteWsl, "settings.json"), JSON.stringify({ renewalSyncNode: "remote" }));
    expect(isRenewalSyncOwner(dirRemoteWsl, { machineId: "wsl-1", osKind: "wsl" })).toBe(false);

    const dirSpecific = makeTempDir("syn-w2a-cfg-nodeid-");
    fs.writeFileSync(path.join(dirSpecific, "settings.json"), JSON.stringify({ renewalSyncNode: "mac-studio" }));
    expect(isRenewalSyncOwner(dirSpecific, { machineId: "mac-studio", osKind: "mac" })).toBe(true);
    expect(isRenewalSyncOwner(dirSpecific, { machineId: "wsl-1", osKind: "wsl" })).toBe(false);

    const dirRole = makeTempDir("syn-w2a-cfg-role-");
    fs.writeFileSync(path.join(dirRole, "settings.json"), JSON.stringify({ machineRole: "primary" }));
    expect(isRenewalSyncOwner(dirRole, { machineId: "mac-1", osKind: "mac" })).toBe(true);

    const dirSecondary = makeTempDir("syn-w2a-cfg-secondary-");
    fs.writeFileSync(path.join(dirSecondary, "settings.json"), JSON.stringify({ machineRole: "secondary" }));
    expect(isRenewalSyncOwner(dirSecondary, { machineId: "wsl-1", osKind: "wsl" })).toBe(false);
    expect(isRenewalSyncOwner(dirSecondary, { machineId: "mac-1", osKind: "mac" })).toBe(false);
    expect(isRenewalSyncOwner(dirSecondary, { machineId: "lin-1", osKind: "linux" })).toBe(false);

    const dirReadOnly = makeTempDir("syn-w2a-cfg-readonly-");
    fs.writeFileSync(path.join(dirReadOnly, "settings.json"), JSON.stringify({ readOnlyMode: true }));
    expect(isRenewalSyncOwner(dirReadOnly, { machineId: "wsl-1", osKind: "wsl" })).toBe(false);

    // Morning undo structured foreign key
    const kbDir = makeTempDir("syn-w2a-kb-");
    const dataDir = makeTempDir("syn-w2a-data-");
    fs.writeFileSync(path.join(kbDir, "教训.md"), "# 教训\n\n## 新规则\n\n- 旧条\n");
    const store = new MarkdownStore(dataDir, kbDir);
    store.applyBatchChanges(
      [{ relPath: "教训.md", content: "# 教训\n\n## 新规则\n\n- 旧条\n- 自动沉淀新规矩\n" }],
      { by: "distill", summary: "自动沉淀一条教训" },
    );
    const service = new MorningService(store);
    const today = new Date().toLocaleDateString("en-CA");
    const beforeReport = service.report(today);
    const targetEntry = beforeReport.changes.find((c) => c.afterLines.some((l) => l.includes("自动沉淀新规矩")));
    expect(targetEntry).toBeDefined();

    const undoRes = service.undo({ date: today, entryId: targetEntry!.entryId }, false);
    const historyFile = path.join(kbDir, ".syn-memory", "history.json");
    const historyRows = JSON.parse(fs.readFileSync(historyFile, "utf8")) as P.MemoryChange[];
    const undoRecord = historyRows.find((h) => h.changeId === undoRes.changeId)!;
    expect(undoRecord.kind).toBe("morning_undo");
    expect(undoRecord.sourceId).toBe(targetEntry!.entryId);
    expect(undoRecord.undoOf).toBe(targetEntry!.sourceRef);

    // Mutate Chinese summary to arbitrary non-Chinese text; report must still recognize reverted via kind + sourceId!
    undoRecord.summary = "custom-non-chinese-undo-summary";
    fs.writeFileSync(historyFile, JSON.stringify(historyRows));

    const afterReport = service.report(today);
    const afterEntry = afterReport.changes.find((c) => c.entryId === targetEntry!.entryId);
    expect(afterEntry?.reverted).toBe(true);
    expect(afterEntry?.canUndo).toBe(false);
    expect(afterEntry?.undoChangeId).toBe(undoRes.changeId);
  });

  it("4. 债 #6：router.ts <= 1200 行、能力单登记 REST/CLI/MCP 一致、核心落槌/撤销行为不退化", async () => {
    const routerText = fs.readFileSync(path.resolve(__dirname, "../src/kernel/modules/router.ts"), "utf8");
    const routerLines = routerText.split(/\r?\n/).length - (routerText.endsWith("\n") ? 1 : 0);
    expect(routerLines).toBeLessThanOrEqual(1200);

    // Unified catalog consistency across kernel capabilityTools, CLI cliCatalog, and MCP fallback tools
    const mcpTools = new Map(formatFallbackMcpTools().map((t) => [t.name, t]));
    for (const [id, kernelTool] of kernelCapabilityTools.entries()) {
      const cliTool = cliCapabilityTools.get(id);
      expect(cliTool, `CLI missing capability ${id}`).toBeDefined();
      expect(cliTool!.description).toBe(kernelTool.description);
      if (id !== "issue_token") {
        const mcpTool = mcpTools.get(id);
        expect(mcpTool, `MCP missing capability ${id}`).toBeDefined();
        expect(mcpTool!.description).toBe(kernelTool.description);
      }
      expect(CAPABILITY_SUMMARIES[id], `CAPABILITY_SUMMARIES missing ${id}`).toBeTruthy();
    }
    expect(fixedCapabilityGavelCategory("upgrade_apply")).toBe("architecture_or_service_switch");
    expect(fixedCapabilityGavelCategory("delete_trash_item")).toBe("destructive_delete");

    // Verify router dispatch + audit undo + gavel still work end-to-end on real kernel
    const dir = makeTempDir("syn-w2a-router-");
    const token = "syn_w2a_router_test_token";
    const kernel = await startKernel({
      dataDir: dir,
      host: "127.0.0.1",
      port: 0,
      authToken: token,
      disableAutoMagpie: true,
      entries: [],
    });
    cleanups.push(() => kernel.dispose());

    const client = new RemoteKernelClient(kernel.baseUrl, { token });
    const proj = await client.createProject({ name: "Router Test Proj", cwd: dir });
    const updatedProj = await client.updateProject(proj.projectId, { name: "Router Test Proj Renamed" });
    expect(updatedProj.name).toBe("Router Test Proj Renamed");

    // Audit undo restores previous project name via routerUndo
    const auditLog = await client.listAudit();
    const updateEntry = auditLog.find((a) => a.target === `project:${proj.projectId}`);
    expect(updateEntry).toBeDefined();
    await client.undoAudit(updateEntry!.auditId);
    const snapAfterUndo = await client.snapshot();
    expect(snapAfterUndo.projects.find((p) => p.projectId === proj.projectId)?.name).toBe("Router Test Proj");

    // Gavel required for delete_trash_item (returns 428)
    await expect(client.invokeCapability("delete_trash_item", { id: "nonexistent" })).rejects.toMatchObject({
      status: 428,
    });
  });

  it("5. 超时补齐：remoteClient 默认 deadline 生效（不卡死且保留长轮询宽限）+ fleetOrchestrator 并发独立结算", async () => {
    // 5a. remoteClient defaultTimeoutMs aborts hanging requests; init.signal combines via AbortSignal.any; /api/threads/wait gets long-poll grace
    let observedSignals: AbortSignal[] = [];
    const hangingFetch: typeof fetch = vi.fn((_url, init) => {
      const sig = init?.signal;
      if (sig) observedSignals.push(sig);
      return new Promise<Response>((_resolve, reject) => {
        sig?.addEventListener("abort", () => {
          reject(sig.reason ?? new DOMException("The operation was aborted", "TimeoutError"));
        });
      });
    });

    const fastTimeoutClient = new RemoteKernelClient("http://127.0.0.1:18940", {
      fetch: hangingFetch,
      defaultTimeoutMs: 60,
    });
    const t0 = Date.now();
    await expect(fastTimeoutClient.listModules()).rejects.toThrow();
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(observedSignals[0]?.aborted).toBe(true);

    // External signal aborts earlier than defaultTimeoutMs
    const callerCtrl = new AbortController();
    const comboClient = new RemoteKernelClient("http://127.0.0.1:18940", {
      fetch: hangingFetch,
      defaultTimeoutMs: 10_000,
    });
    setTimeout(() => callerCtrl.abort(new Error("caller aborted")), 30);
    await expect(comboClient.snapshot(callerCtrl.signal)).rejects.toThrow("caller aborted");

    // /api/threads/wait gets >= LONG_POLL_TIMEOUT_MS even when defaultTimeoutMs is short (60ms)
    const waitCtrl = new AbortController();
    setTimeout(() => waitCtrl.abort(new Error("manual stop wait")), 150);
    await expect(
      fastTimeoutClient.waitThreads({ threadIds: ["t1"], timeoutMs: 5000 }, waitCtrl.signal),
    ).rejects.toThrow("manual stop wait");

    // Long-running REST + capability/command invoke endpoints relax to LONG_POLL_TIMEOUT_MS; /api/snapshot keeps 30_000ms
    expect(resolveRequestTimeoutMs("/api/snapshot", undefined)).toBe(DEFAULT_REQUEST_TIMEOUT_MS);
    expect(DEFAULT_REQUEST_TIMEOUT_MS).toBe(30_000);
    expect(resolveRequestTimeoutMs("/api/rooms/r1/blind", "{}")).toBe(LONG_POLL_TIMEOUT_MS);
    expect(resolveRequestTimeoutMs("/api/capabilities/wait_threads/invoke", "{}")).toBe(LONG_POLL_TIMEOUT_MS);
    expect(
      resolveRequestTimeoutMs("/api/capabilities/invoke_capability/invoke", JSON.stringify({ id: "wait_threads", input: {} })),
    ).toBe(LONG_POLL_TIMEOUT_MS);
    expect(
      resolveRequestTimeoutMs(
        "/api/capabilities/invoke_capability/invoke",
        JSON.stringify({ input: { id: "fleet_upgrade_execute", input: {} } }),
      ),
    ).toBe(LONG_POLL_TIMEOUT_MS);
    expect(
      resolveRequestTimeoutMs("/api/commands/invoke", JSON.stringify({ commandId: "compact_thread", input: {} })),
    ).toBe(LONG_POLL_TIMEOUT_MS);
    expect(
      resolveRequestTimeoutMs("/api/capabilities/delete_trash_item/invoke", JSON.stringify({ input: { id: "t1" } })),
    ).toBe(DEFAULT_REQUEST_TIMEOUT_MS);

    for (const [reqPath, reqBody] of [
      ["/api/rooms/r1/blind", JSON.stringify({ prompt: "hi" })],
      ["/api/capabilities/wait_threads/invoke", JSON.stringify({ input: { threadIds: ["t1"] } })],
      ["/api/capabilities/invoke_capability/invoke", JSON.stringify({ id: "wait_threads", input: { threadIds: ["t1"] } })],
    ] as const) {
      const ctrl = new AbortController();
      setTimeout(() => ctrl.abort(new Error(`manual stop ${reqPath}`)), 120);
      await expect(
        fastTimeoutClient.request(reqPath, RoomListResponseSchema, {
          method: "POST",
          body: reqBody,
          signal: ctrl.signal,
        }),
      ).rejects.toThrow(`manual stop ${reqPath}`);
    }
    await expect(fastTimeoutClient.snapshot()).rejects.toThrow();

    // 5b. fleetOrchestrator dispatches remote targets with bounded concurrency (<= 3) and one slow/failing node does not block others
    const fleetDir = makeTempDir("syn-w2a-fleet-");
    const definitions: CapabilityDefinition[] = [];
    const configs: P.MachineNodeConfig[] = [
      { nodeId: "local-1", label: "WSL", baseUrl: "http://127.0.0.1:18940", isLocal: true, token: "" },
      { nodeId: "remote-slow", label: "Slow", baseUrl: "http://10.0.0.2:18940", isLocal: false, token: "tok2" },
      { nodeId: "remote-fail", label: "Fail", baseUrl: "http://10.0.0.3:18940", isLocal: false, token: "tok3" },
      { nodeId: "remote-fast-1", label: "Fast1", baseUrl: "http://10.0.0.4:18940", isLocal: false, token: "tok4" },
      { nodeId: "remote-fast-2", label: "Fast2", baseUrl: "http://10.0.0.5:18940", isLocal: false, token: "tok5" },
    ];
    let inFlight = 0;
    let maxInFlight = 0;
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((r) => {
      releaseSlow = r;
    });
    const finishedOrder: string[] = [];

    registerFleetUpgradeCapabilities({
      dir: fleetDir,
      machine: { machineId: "local-1", hostname: "local", displayName: "WSL", osKind: "wsl" },
      definitions,
      nodeConfigs: () => configs,
      nodeStatus: async () => ({
        localNodeId: "local-1",
        nodes: configs.map((c) => ({
          nodeId: c.nodeId,
          label: c.label,
          baseUrl: c.baseUrl,
          isLocal: c.isLocal,
          online: true,
          version: "0.3.5",
          osKind: "mac" as const,
        })),
      }),
      getBaseUrl: () => "http://127.0.0.1:18940",
      dispatchRemoteExecute: async (cfg) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          if (cfg.nodeId === "remote-slow") {
            await slowGate;
          } else if (cfg.nodeId === "remote-fail") {
            await new Promise((r) => setTimeout(r, 15));
            throw new Error("boom remote-fail");
          } else {
            await new Promise((r) => setTimeout(r, 10));
          }
          finishedOrder.push(cfg.nodeId);
        } finally {
          inFlight -= 1;
        }
      },
    });

    const planCap = definitions.find((d) => d.id === "fleet_upgrade_plan")!;
    const execCap = definitions.find((d) => d.id === "fleet_upgrade_execute")!;
    const plan = (await planCap.handler(
      {
        targetVersion: "0.3.6",
        targetNodes: ["remote-slow", "remote-fail", "remote-fast-1", "remote-fast-2"],
        macAppSourcePath: "/tmp/Syn.app",
      },
      {} as never,
    )) as { planDigest: string; targets: Array<{ nodeId: string; ready: boolean }> };

    const execPromise = execCap.handler(
      {
        targetVersion: "0.3.6",
        planDigest: plan.planDigest,
        targetNodes: ["remote-slow", "remote-fail", "remote-fast-1", "remote-fast-2"],
        macAppSourcePath: "/tmp/Syn.app",
      },
      { consumedGavel: true } as never,
    );

    // Wait briefly for fast nodes and failing node to settle BEFORE slow node releases
    await new Promise((r) => setTimeout(r, 80));
    expect(finishedOrder).toContain("remote-fast-1");
    expect(finishedOrder).toContain("remote-fast-2");
    expect(maxInFlight).toBeLessThanOrEqual(3);
    expect(maxInFlight).toBeGreaterThanOrEqual(2);

    releaseSlow();
    const execResult = (await execPromise) as { ok: boolean; job: { jobId: string; status: string } };
    expect(execResult.job.status).toBe("running");
    const jobStore = readFleetJobStore(fleetDir);
    const failTarget = jobStore.activeJob?.targets.find((t) => t.nodeId === "remote-fail");
    expect(failTarget?.status).toBe("failed");
    expect(failTarget?.detail).toContain("boom remote-fail");
    const slowTarget = jobStore.activeJob?.targets.find((t) => t.nodeId === "remote-slow");
    expect(slowTarget?.status).toBe("running");
    expect(slowTarget?.detail).toContain("已下发远端独立更新器");
  });
});
