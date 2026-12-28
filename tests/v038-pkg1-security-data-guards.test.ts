import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getApiKeyProvider,
  getApiKeyProviderSecret,
  getApiKeyProviderSecretEntries,
  upsertApiKeyProvider,
} from "../src/account-gateway/apiKeyProviders";
import {
  forwardApiKeyChatCompletionWithStore,
  type ApiKeyProviderStoreOps,
} from "../src/account-gateway/apiKeyProviderProxy";
import { createApiKeyStreamRedactionGate } from "../src/account-gateway/apiKeyStreamRedactionGate";
import { clearWelfarePoolRuntimeStateForTests } from "../src/account-gateway/welfareLaborPool";
import {
  isSameProviderOrigin,
  normalizeProviderBaseUrlOrigin,
  parseStoredApiKeySecretEntries,
  parseStoredApiKeySecretEntriesWithPreserved,
  serializeStoredApiKeySecretEntries,
} from "../src/infra/gateway/apiKeyBundleHelpers";
import {
  applyApiKeyProvidersSyncBundle,
  readApiKeyProviderMetadataUnlocked,
  readApiKeyProviderSecretEntriesUnlocked,
  stripApiKeyProvidersToLegacy9Fields,
  writeApiKeyProviderSecretEntriesUnlocked,
  type SyncedApiKeyProviderItem,
} from "../src/infra/gateway/credentialBundleOwner";
import { sealGcm } from "../src/infra/secretBox";
import { ProtectedKeyStore } from "../src/infra/secretStore";
import {
  evaluateThreadSensitivity,
  isThreadSensitive,
} from "../src/kernel/agent/sensitiveReferenceGuard";
import { dispatchTurn, sendMessage } from "../src/kernel/agent/turnRunner";
import type { EngineHost } from "../src/kernel/agent/types";
import { BotBindings } from "../src/kernel/bots/bindings";
import { BotMemoryStore } from "../src/kernel/bots/botMemoryStore";
import { BotSubchannelService } from "../src/kernel/bots/botSubchannel";
import { IndexDb } from "../src/kernel/db";
import { EventBus } from "../src/kernel/eventBus";
import { isPureLaborCatalogModel } from "../src/kernel/gateway/modelEnablementGuard";
import { RoomStore } from "../src/kernel/rooms/roomStore";
import { TranscriptStore } from "../src/kernel/transcriptStore";
import {
  applyOriginChangeHeaderGuard,
  normalizeProviderFormOrigin,
} from "../src/renderer/widgets/VendorModelList/ApiKeyProvidersSection";
import { emptyApiKeyProviderForm } from "../src/renderer/widgets/VendorModelList/ApiKeyProviderForm";
import { ApiKeyProviderPublic } from "../src/shared/contracts/apiKeyProviders";
import {
  assertDowngradeDataCompatible,
  checkDowngradeDataCompatibility,
  isVersionAtLeast038,
} from "../src/shared/downgradeDataGuard";
import {
  applyVersion,
  BACKEND_VERSION_BUNDLES,
  ensureRollbackLauncher,
  readUpgradeState,
  stageVersion,
  verifyVersionIntegrity,
  VERSION_BUNDLE_FILES,
} from "../src/shared/selfUpgrade";
import {
  ConversationThreadRecord,
  PROTOCOL_VERSION,
  ThreadRecord,
  WsEventPayload,
  WsServerMessage,
  type AcpEntryDescriptor,
  type ProjectRecord,
} from "../src/shared/protocol";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  clearWelfarePoolRuntimeStateForTests();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("v0.3.8 pkg1: data security, origin-bound keys, SSE pre-write redaction, forward-compat & downgrade guard", () => {
  it("1. blocks room subchannel with 409 when explicit project is archived or missing; allows default workspace only when unbound", async () => {
    const dir = makeTempDir("syn-pkg1-room-proj-");
    const db = new IndexDb(dir);
    const bus = new EventBus(() => undefined);
    const store = new TranscriptStore(dir);
    const memoryStore = new BotMemoryStore(dir);
    const erpDir = path.join(dir, "erp-core");
    fs.mkdirSync(erpDir, { recursive: true });
    const erpProj = db.createProject("node-1", "ERP-Core", erpDir);

    let erpArchived = false;
    let systemProjectCalls = 0;
    const sendRoomTurn = vi.fn(async ({ thread }) => ({ thread, runId: randomUUID() }));

    const service = new BotSubchannelService({
      db,
      bus,
      store,
      memoryStore,
      recipePath: (botId) => path.join(dir, "recipes", `${botId}.md`),
      findBot: () => undefined,
      assertBotEnabled: () => undefined,
      findThread: (tid) => (tid ? db.threads().find((t) => t.threadId === tid) : undefined),
      ensureBotSystemProject: () => {
        systemProjectCalls += 1;
        const existing = db.projects().find((p) => p.isSystem);
        return existing ?? db.createProject("node-1", "Syn 机器人内部会话", dir, true);
      },
      isProjectArchived: (projectId) => projectId === erpProj.projectId && erpArchived,
      serialThread: (_tid, action) => action(),
      getEntry: () => undefined,
      isThreadBusy: () => false,
      sendRoomTurn,
      archiveThread: async (tid) => {
        db.update(tid, { archived: true });
      },
      runNativeCompact: async () => ({ ok: false }),
    });

    // Before archiving: explicit project resolves cleanly to erpProj
    const initial = await service.ensureSubchannel({
      roomId: "room-erp",
      roomTitle: "ERP 会诊",
      targetProjectId: erpProj.projectId,
      member: { memberId: "seat-1", label: "审计", entryId: "lenny", modelId: "lenny/apikey/pure-labor/gpt-5" },
    });
    expect(initial.thread.projectId).toBe(erpProj.projectId);
    expect(systemProjectCalls).toBe(0);

    // Archive explicit project -> MUST reject with 409, MUST NOT fall back to system project
    erpArchived = true;
    await expect(
      service.ensureSubchannel({
        roomId: "room-erp",
        roomTitle: "ERP 会诊",
        targetProjectId: erpProj.projectId,
        existingThreadId: initial.thread.threadId,
        member: { memberId: "seat-1", label: "审计", entryId: "lenny", modelId: "lenny/apikey/pure-labor/gpt-5" },
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect(systemProjectCalls).toBe(0);

    // Defense-in-depth: executeTurn directly on the archived project's thread is also blocked
    const blockedTurn = await service.executeTurn({
      threadId: initial.thread.threadId,
      prompt: "追问 ERP 敏感数据",
      ledger: { roundId: "r2", memberId: "seat-1", account: null, machine: "node-1", retryRelation: "initial" },
    });
    expect(blockedTurn.ok).toBe(false);
    expect(blockedTurn.error).toContain("归档");
    expect(sendRoomTurn).not.toHaveBeenCalled();

    // Missing explicit projectId -> MUST reject with 409, never fall back to system workspace
    await expect(
      service.ensureSubchannel({
        roomId: "room-missing",
        roomTitle: "失效项目组",
        targetProjectId: "missing-project-id",
        member: { memberId: "seat-2", label: "专家", entryId: "lenny" },
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect(systemProjectCalls).toBe(0);

    // Unbound room (no targetProjectId, no bot.projectId) -> allowed to use default system workspace
    const unbound = await service.ensureSubchannel({
      roomId: "room-free",
      roomTitle: "闲聊会诊",
      targetProjectId: null,
      member: { memberId: "seat-3", label: "通用", entryId: "codex" },
    });
    expect(systemProjectCalls).toBe(1);
    expect(db.project(unbound.thread.projectId).isSystem).toBe(true);

    db.sql.close();
  });

  it("2. re-checks cross-project @thread: sensitive references: blocks pure_labor welfare pool (0 launches) while allowing trusted models", () => {
    const dir = makeTempDir("syn-pkg1-ref-guard-");
    const db = new IndexDb(dir);
    const bus = new EventBus(() => undefined);
    const store = new TranscriptStore(dir);

    // Configure one pure_labor channel and one standard channel on disk
    upsertApiKeyProvider(dir, {
      providerId: "welfare-x",
      displayName: "Welfare X",
      baseUrl: "https://welfare-x.example.com/v1",
      apiKey: "sk-welfare-x-1234567890",
      group: "pure_labor",
      autoRotate: true,
      enabled: true,
      models: [{ id: "gpt-5", enabled: true }],
    });
    upsertApiKeyProvider(dir, {
      providerId: "trusted-std",
      displayName: "Trusted Standard",
      baseUrl: "https://trusted-std.example.com/v1",
      apiKey: "sk-trusted-std-1234567890",
      group: "standard",
      enabled: true,
      models: [{ id: "gpt-5", enabled: true }],
    });

    // Authoritative pure_labor predicate supports both call styles (conversations + modelEnablementGuard)
    expect(isPureLaborCatalogModel({ id: "lenny/apikey/pure-labor/gpt-5" }, dir)).toBe(true);
    expect(isPureLaborCatalogModel({ id: "lenny/apikey/welfare-x/gpt-5" }, dir)).toBe(true);
    expect(isPureLaborCatalogModel({ id: "any", api_key_group: "pure_labor" })).toBe(true);
    expect(isPureLaborCatalogModel("lenny/apikey/welfare-x/gpt-5[high]", { dir })).toBe(true);
    expect(isPureLaborCatalogModel({ id: "lenny/apikey/trusted-std/gpt-5", apiKeyGroup: "standard" }, dir)).toBe(false);
    expect(isPureLaborCatalogModel("codex/gpt-5", { dir })).toBe(false);

    // [旧预期 → 新预期 → 依据]
    // 旧预期：夹具将 normalDir/erpDir 建在内核 dataDir（dir）内部
    // 新预期：使用独立工作区目录 wsDir 存放普通项目与敏感 ERP 项目，确保 normalProj 不被 dataDir 密钥保护短路，真实测到跨线程 @thread: 敏感传播拦截
    // 依据：Astra R1-B05（evaluateProjectSensitivity 传入 dataDir 后，数据目录内未豁免路径按敏感密钥目录拦截）
    const wsDir = makeTempDir("syn-pkg1-ws-");
    const normalDir = path.join(wsDir, "demo-playground");
    const erpDir = path.join(wsDir, "erp-billing-prod");
    fs.mkdirSync(normalDir, { recursive: true });
    fs.mkdirSync(erpDir, { recursive: true });

    const normalProj: ProjectRecord = db.createProject("node-1", "Demo Playground", normalDir);
    const sensitiveProj: ProjectRecord = db.createProject("node-1", "ERP-Billing", erpDir);

    const normalThread = db.createThread(normalProj.projectId, "lenny", "普通对话", "lenny/apikey/pure-labor/gpt-5");
    const sensitiveThread = db.createThread(sensitiveProj.projectId, "lenny", "财务订单排查", "lenny/apikey/trusted-std/gpt-5");
    store.append({
      type: "user",
      threadId: sensitiveThread.threadId,
      itemId: randomUUID(),
      createdAt: new Date().toISOString(),
      text: "ERP 生产库订单对账细节",
    });

    const lennyEntry: AcpEntryDescriptor = {
      id: "lenny",
      label: "Lenny",
      command: "lenny",
      installed: true,
      capabilities: { nativeCompact: false, mcp: true, loadSession: false, cancel: true },
      models: [
        { modelId: "lenny/apikey/pure-labor/gpt-5", name: "GPT-5 公益池", apiKeyGroup: "pure_labor", enabled: true },
        { modelId: "lenny/apikey/welfare-x/gpt-5", name: "Welfare X GPT-5", apiKeyGroup: "pure_labor", enabled: true },
        { modelId: "lenny/apikey/trusted-std/gpt-5", name: "Trusted GPT-5", apiKeyGroup: "standard", enabled: true },
      ],
      defaultModelId: "lenny/apikey/trusted-std/gpt-5",
    };

    const launchSpy = vi.fn(async (..._args: unknown[]) => undefined);
    const host = {
      db,
      store,
      bus,
      dir,
      servers: [],
      meta: {
        read: () => ({ threads: {} }),
        runtime: () => ({}),
        thread: (t: unknown) => t,
        setEffort: () => undefined,
        safeSettings: () => ({}),
      },
      sessions: new Map(),
      failureEnvelopes: new Map(),
      retryCleanup: new Map(),
      probes: new Set(),
      approvals: new Map(),
      questions: new Map(),
      closedQuestions: new Map(),
      queues: new Map(),
      listeners: new Set(),
      callbacks: new Set(),
      startCallbacks: new Set(),
      callbacksInFlight: new Set(),
      isDisposed: () => false,
      lookup: () => lennyEntry,
      notify: () => undefined,
      getStartupContextProvider: () => undefined,
      getResolveManagedModel: () => undefined,
      getEnvProvider: () => undefined,
      getMcpProvider: () => undefined,
      getAutoResume: () => undefined,
      setAutoResume: () => undefined,
      getRoutePaths: () => undefined,
      setRoutePaths: () => undefined,
      getOwnGatewayUrl: () => undefined,
      setOwnGatewayUrl: () => undefined,
      getClaudeAccountLabel: () => undefined,
      setClaudeAccountLabel: () => undefined,
      getDevinAccountLabel: () => undefined,
      setDevinAccountLabel: () => undefined,
      busy: () => false,
      pending: () => [],
      update: (tid: string, patch: Record<string, unknown>) => db.update(tid, patch),
      item: () => undefined,
      receive: () => undefined,
      launch: launchSpy,
      cancel: async () => undefined,
      resolve: () => normalThread,
      settled: () => undefined,
      preflightCwd: () => normalDir,
      summary: (t: { threadId: string; title: string }) => `SUMMARY:${t.threadId}:${t.title}`,
    } as unknown as EngineHost;

    // 2a. Inline @thread: referencing sensitive ERP thread -> blocked for pure_labor pool, 0 launches, 0 transcript writes
    expect(() =>
      dispatchTurn(
        host,
        normalThread.threadId,
        {
          requestId: randomUUID(),
          text: `请帮我参考 @thread:${sensitiveThread.threadId} 的内容`,
          modelId: "lenny/apikey/pure-labor/gpt-5",
        },
        randomUUID(),
      ),
    ).toThrow(/敏感|业务|生产/);
    expect(launchSpy).not.toHaveBeenCalled();
    expect(store.read(normalThread.threadId)).toHaveLength(0);

    // 2b. Explicit referencedThreadIds referencing sensitive thread -> blocked for pure_labor provider channel too
    expect(() =>
      sendMessage(host, normalThread.threadId, {
        requestId: randomUUID(),
        text: "请结合引用内容分析",
        referencedThreadIds: [sensitiveThread.threadId],
        modelId: "lenny/apikey/welfare-x/gpt-5",
      }),
    ).toThrow(/敏感|业务|生产/);
    expect(launchSpy).not.toHaveBeenCalled();

    // 2c. Trusted standard model referencing the SAME sensitive thread -> allowed (preserves cross-project lookup)
    sendMessage(host, normalThread.threadId, {
      requestId: randomUUID(),
      text: `请参考 @thread:${sensitiveThread.threadId} 总结接口规范`,
      modelId: "lenny/apikey/trusted-std/gpt-5",
    });
    expect(launchSpy).toHaveBeenCalledTimes(1);
    const launchedPrompt = String(launchSpy.mock.calls[0][2]);
    expect(launchedPrompt).toContain(`SUMMARY:${sensitiveThread.threadId}`);

    db.sql.close();
  });

  it("3. enforces origin-bound keys on local form edits and cross-machine sync, and completes same-timestamp legacy-9 degraded items safely", () => {
    // 3a. Origin normalization helper
    expect(normalizeProviderBaseUrlOrigin("https://API.SiteA.com:443/v1/")).toBe("https://api.sitea.com");
    expect(normalizeProviderBaseUrlOrigin("http://127.0.0.1:80/v1")).toBe("http://127.0.0.1");
    expect(isSameProviderOrigin("https://API.SiteA.com:443/v1", "https://api.sitea.com/v2/")).toBe(true);
    expect(isSameProviderOrigin("https://api.sitea.com/v1", "http://api.sitea.com/v1")).toBe(false);
    expect(isSameProviderOrigin("https://api.sitea.com/v1", "https://api.sitea.com:8443/v1")).toBe(false);
    expect(isSameProviderOrigin("https://site-a.example/v1", "https://site-b.example/v1")).toBe(false);

    // 3b. Local form edits: same origin retains keys; origin change NEVER inherits old primary or backup keys
    const dirLocal = makeTempDir("syn-pkg1-origin-local-");
    const keyA1 = "sk-siteA-primary-1111111111";
    const keyA2 = "sk-siteA-backup-2222222222";
    const keyB1 = "sk-siteB-fresh-3333333333";

    upsertApiKeyProvider(dirLocal, {
      providerId: "relay-1",
      displayName: "Site A Relay",
      baseUrl: "https://site-a.example.com/v1",
      apiKeys: [
        { id: "k1", apiKey: keyA1, enabled: true },
        { id: "k2", apiKey: keyA2, enabled: true },
      ],
      group: "pure_labor",
      autoRotate: true,
      enabled: true,
      models: [{ id: "gpt-5", enabled: true }],
    });

    // Same origin (only case + default port + path changed) -> retains both keys by ID
    upsertApiKeyProvider(dirLocal, {
      providerId: "relay-1",
      displayName: "Site A Relay v2",
      baseUrl: "https://SITE-A.EXAMPLE.COM:443/v2/",
      apiKeys: [{ id: "k1" }, { id: "k2" }],
      models: [{ id: "gpt-5", enabled: true }],
    });
    expect(getApiKeyProviderSecretEntries(dirLocal, "relay-1").map((e) => e.apiKey)).toEqual([keyA1, keyA2]);

    // Origin change with ONLY old key IDs (no new plaintext) -> blocked with 409
    expect(() =>
      upsertApiKeyProvider(dirLocal, {
        providerId: "relay-1",
        displayName: "Site B Relay",
        baseUrl: "https://site-b.example.com/v1",
        apiKeys: [{ id: "k1" }, { id: "k2" }],
        models: [{ id: "gpt-5", enabled: true }],
      }),
    ).toThrow(/站点域名.*已变更/);

    // Origin change omitting apiKey/apiKeys -> blocked with 409
    expect(() =>
      upsertApiKeyProvider(dirLocal, {
        providerId: "relay-1",
        displayName: "Site B Relay",
        baseUrl: "https://site-b.example.com/v1",
        models: [{ id: "gpt-5", enabled: true }],
      }),
    ).toThrow(/站点域名.*已变更/);

    // Origin change with new plaintext for k1 while stale k2 ID remains in payload -> ONLY new key survives, 0 old keys remain
    upsertApiKeyProvider(dirLocal, {
      providerId: "relay-1",
      displayName: "Site B Relay",
      baseUrl: "https://site-b.example.com/v1",
      apiKeys: [
        { id: "k1", apiKey: keyB1, enabled: true },
        { id: "k2" },
      ],
      models: [{ id: "gpt-5", enabled: true }],
    });
    const afterLocalSwitch = getApiKeyProviderSecretEntries(dirLocal, "relay-1");
    expect(afterLocalSwitch).toEqual([{ id: "k1", apiKey: keyB1 }]);
    expect(afterLocalSwitch.some((e) => e.apiKey === keyA1 || e.apiKey === keyA2)).toBe(false);

    // Origin change with explicit clearApiKey: true clears all keys cleanly
    upsertApiKeyProvider(dirLocal, {
      providerId: "relay-1",
      displayName: "Local Ollama",
      baseUrl: "http://127.0.0.1:11434/v1",
      clearApiKey: true,
      models: [{ id: "qwen", enabled: true }],
    });
    expect(getApiKeyProviderSecretEntries(dirLocal, "relay-1")).toEqual([]);
    expect(getApiKeyProvider(dirLocal, "relay-1")?.hasApiKey).toBe(false);

    // 3c. Cross-machine sync: legacy-9 peer changes baseUrl origin -> 0 old primary/backup keys retained
    const dirSync = makeTempDir("syn-pkg1-origin-sync-");
    const t1 = "2026-12-15T10:00:00.000Z";
    const t2 = "2026-12-15T11:00:00.000Z";
    const fullSiteA: SyncedApiKeyProviderItem = {
      providerId: "pool-sync",
      displayName: "Pool Site A",
      baseUrl: "https://site-a.example.com/v1",
      enabled: true,
      apiKey: keyA1,
      apiKeys: [
        { id: "k1", apiKey: keyA1, enabled: true },
        { id: "k2", apiKey: keyA2, enabled: true },
      ],
      group: "pure_labor",
      autoRotate: true,
      urgencyTier: "24h_trial",
      requiresNonUsNode: true,
      models: [{ id: "gpt-5", vendor: "OpenAI", enabled: true }],
      updatedAt: t1,
    };

    expect(
      applyApiKeyProvidersSyncBundle(dirSync, { version: 1, exportedAt: t1, items: [fullSiteA] }).applied,
    ).toBe(1);
    expect(getApiKeyProviderSecretEntries(dirSync, "pool-sync")).toHaveLength(2);

    // Legacy 9-field peer edits baseUrl to site-b with new keyB1 -> must drop site-a backup keyA2 and old group
    const syncSwitchRes = applyApiKeyProvidersSyncBundle(dirSync, {
      version: 1,
      exportedAt: t2,
      items: [
        {
          providerId: "pool-sync",
          displayName: "Pool Site B",
          baseUrl: "https://site-b.example.com/v1",
          enabled: true,
          apiKey: keyB1,
          models: [{ id: "gpt-5", vendor: "OpenAI", enabled: true }],
          updatedAt: t2,
        },
      ],
    });
    expect(syncSwitchRes.applied).toBe(1);
    const syncedEntries = getApiKeyProviderSecretEntries(dirSync, "pool-sync");
    expect(syncedEntries).toEqual([{ id: "default", apiKey: keyB1 }]);
    expect(syncedEntries.some((e) => e.apiKey === keyA1 || e.apiKey === keyA2)).toBe(false);
    const syncedProvider = getApiKeyProvider(dirSync, "pool-sync")!;
    expect(syncedProvider.baseUrl).toBe("https://site-b.example.com/v1");
    expect(syncedProvider.group).toBeUndefined();

    // 3d. Same-timestamp degraded legacy-9 completion + tombstone non-resurrection
    const dirDegraded = makeTempDir("syn-pkg1-degraded-complete-");
    const legacy9Items = stripApiKeyProvidersToLegacy9Fields([fullSiteA]);
    expect(legacy9Items[0].enabled).toBe(false);
    expect(legacy9Items[0].updatedAt).toBe(t1);

    // Step 1: Peer B (while on 0.3.7) stores downgraded 9-field projection with updatedAt = t1
    expect(
      applyApiKeyProvidersSyncBundle(dirDegraded, { version: 1, exportedAt: t1, items: legacy9Items }).applied,
    ).toBe(1);
    expect(getApiKeyProvider(dirDegraded, "pool-sync")?.enabled).toBe(false);
    expect(getApiKeyProvider(dirDegraded, "pool-sync")?.group).toBeUndefined();
    expect(getApiKeyProviderSecretEntries(dirDegraded, "pool-sync")).toEqual([{ id: "default", apiKey: keyA1 }]);

    // Step 2: Peer B upgrades to 0.3.8 and receives full item at the SAME updatedAt = t1 -> completes cleanly!
    const completeRes = applyApiKeyProvidersSyncBundle(dirDegraded, {
      version: 1,
      exportedAt: t1,
      items: [fullSiteA],
      knownMeta: { "pool-sync": { updatedAt: t1, deleted: false } },
    });
    expect(completeRes.applied).toBe(1);
    const restored = getApiKeyProvider(dirDegraded, "pool-sync")!;
    expect(restored).toMatchObject({
      providerId: "pool-sync",
      enabled: true,
      group: "pure_labor",
      autoRotate: true,
      urgencyTier: "24h_trial",
      requiresNonUsNode: true,
      keyCount: 2,
      activeKeyCount: 2,
    });
    expect(getApiKeyProviderSecretEntries(dirDegraded, "pool-sync")).toEqual([
      { id: "k1", apiKey: keyA1 },
      { id: "k2", apiKey: keyA2 },
    ]);

    // Step 3: Re-sending identical full item at t1 is idempotently skipped
    const repeatRes = applyApiKeyProvidersSyncBundle(dirDegraded, {
      version: 1,
      exportedAt: t1,
      items: [fullSiteA],
    });
    expect(repeatRes.applied).toBe(0);
    expect(repeatRes.skipped).toBe(1);

    // Step 4: Same-timestamp non-matching local edit is NOT overwritten (strict timestamp comparison preserved)
    const dirConflict = makeTempDir("syn-pkg1-degraded-conflict-");
    expect(
      applyApiKeyProvidersSyncBundle(dirConflict, {
        version: 1,
        exportedAt: t1,
        items: [{ ...legacy9Items[0], displayName: "Locally Edited Name" }],
      }).applied,
    ).toBe(1);
    const conflictRes = applyApiKeyProvidersSyncBundle(dirConflict, {
      version: 1,
      exportedAt: t1,
      items: [fullSiteA],
    });
    expect(conflictRes.applied).toBe(0);
    expect(conflictRes.skipped).toBe(1);

    // Step 5: Tombstone at t2 deletes record; same-timestamp or older full item MUST NOT resurrect it
    expect(
      applyApiKeyProvidersSyncBundle(dirDegraded, {
        version: 1,
        exportedAt: t2,
        items: [{ providerId: "pool-sync", displayName: "", baseUrl: "", enabled: false, models: [], updatedAt: t2, deleted: true }],
      }).applied,
    ).toBe(1);
    const resurrectAttempt = applyApiKeyProvidersSyncBundle(dirDegraded, {
      version: 1,
      exportedAt: t2,
      items: [{ ...fullSiteA, updatedAt: t2 }],
    });
    expect(resurrectAttempt.applied).toBe(0);
    expect(resurrectAttempt.skipped).toBe(1);
    expect(getApiKeyProvider(dirDegraded, "pool-sync")).toBeUndefined();
  });

  it("4. redacts split-chunk SSE error events & HTTP 200 JSON errors before write, streams normal deltas with zero buffering, and eliminates proxy/pool cycle", async () => {
    // 4a. Static verification: welfareLaborPool no longer imports apiKeyProviderProxy
    const poolSrc = fs.readFileSync(
      path.resolve(process.cwd(), "src/account-gateway/welfareLaborPool.ts"),
      "utf8",
    );
    expect(poolSrc).not.toMatch(/from\s+["']\.\/apiKeyProviderProxy["']/);

    const dir = makeTempDir("syn-pkg1-sse-redact-");
    const secretKey = "sk-live-secret-chunk-9876543210abcd";
    const bearerSecret = "Bearer sk-extra-bearer-1234567890wxyz";
    // [旧预期：mock 外部渠道未设 allowPaid 即放行转发 → 新预期：W1-C 外部未知计费渠道默认要求显式 allowPaid: true，本用例测 SSE 脱敏而非付费门禁故显式开启 → 依据：W1-C 按量付费上游前硬拦]
    const provider = upsertApiKeyProvider(dir, {
      providerId: "stream-test",
      displayName: "Stream Test",
      baseUrl: "https://stream-test.example.com/v1",
      apiKey: secretKey,
      allowPaid: true,
      enabled: true,
      models: [{ id: "gpt-5", enabled: true }],
    });

    const storeOps: ApiKeyProviderStoreOps = {
      getProvider: () => provider,
      getSecret: () => secretKey,
      listProviders: () => [provider],
      getAllSecretEntries: () => ({ [provider.providerId]: [{ id: "default", apiKey: secretKey }] }),
      recordFetchState: () => provider,
    };

    const makeMockHttp = () => {
      const req = Object.assign(new EventEmitter(), { headers: {} }) as unknown as IncomingMessage;
      const writes: string[] = [];
      const resEmitter = new EventEmitter();
      let statusCode = 200;
      const headers: Record<string, string> = {};
      let headersSent = false;
      let ended = false;
      const res = Object.assign(resEmitter, {
        destroyed: false,
        get headersSent() {
          return headersSent;
        },
        setHeader(k: string, v: string) {
          headers[k.toLowerCase()] = String(v);
        },
        writeHead(status: number, hdrs?: Record<string, string>) {
          statusCode = status;
          headersSent = true;
          if (hdrs) {
            for (const [k, v] of Object.entries(hdrs)) headers[k.toLowerCase()] = String(v);
          }
          return res;
        },
        write(chunk: string | Uint8Array) {
          writes.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
          return true;
        },
        end(chunk?: string | Uint8Array) {
          if (chunk) writes.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
          ended = true;
          return res;
        },
        destroy() {
          (res as unknown as { destroyed: boolean }).destroyed = true;
        },
      }) as unknown as ServerResponse;

      return {
        req,
        res,
        writes,
        getBody: () => writes.join(""),
        getStatus: () => statusCode,
        isEnded: () => ended,
      };
    };

    // 4b. Normal SSE incremental deltas stream immediately (zero whole-response buffering)
    //     followed by a split-chunk SSE error frame containing the secret key -> 0 plaintext leaks!
    let releaseSecondPhase!: () => void;
    const secondPhaseGate = new Promise<void>((resolve) => {
      releaseSecondPhase = resolve;
    });
    const encoder = new TextEncoder();
    let frame1WrittenBeforeGate = false;

    const sseHttp = makeMockHttp();
    const sseFetch: typeof fetch = async () => {
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(
            encoder.encode(
              `data: {"id":"cmpl-1","choices":[{"index":0,"delta":{"content":"Hello stream"},"finish_reason":null}]}\n\n`,
            ),
          );
          await secondPhaseGate;
          // Split the SSE error event + secret key across 4 chunks!
          controller.enqueue(encoder.encode(`event: error\ndata: {"type":"error","error":{"code":"invalid_api_key",`));
          controller.enqueue(encoder.encode(`"message":"Rejected key ${secretKey.slice(0, 14)}`));
          controller.enqueue(encoder.encode(`${secretKey.slice(14)} and ${bearerSecret.slice(0, 16)}`));
          controller.enqueue(encoder.encode(`${bearerSecret.slice(16)}"}}\n\n`));
          controller.close();
        },
      });
      return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
    };

    const ssePromise = forwardApiKeyChatCompletionWithStore(storeOps, {
      dataDir: dir,
      requestedModel: "lenny/apikey/stream-test/gpt-5",
      parsedModel: { providerId: "stream-test", modelId: "gpt-5" },
      body: { stream: true, messages: [{ role: "user", content: "hi" }] },
      req: sseHttp.req,
      res: sseHttp.res,
      sendJson: (r, data, status = 200) => {
        r.writeHead(status, { "content-type": "application/json" });
        r.end(JSON.stringify(data));
      },
      callId: "call-sse-1",
      fetchImpl: sseFetch,
    });

    // Wait briefly so Frame 1 arrives while stream is still open
    await new Promise((r) => setTimeout(r, 40));
    frame1WrittenBeforeGate = sseHttp.getBody().includes("Hello stream");
    expect(frame1WrittenBeforeGate).toBe(true);
    expect(sseHttp.isEnded()).toBe(false);

    releaseSecondPhase();
    await ssePromise;

    const fullSseBody = sseHttp.getBody();
    expect(fullSseBody).toContain("Hello stream");
    expect(fullSseBody).toContain("event: error");
    expect(fullSseBody).not.toContain(secretKey);
    expect(fullSseBody).not.toContain("sk-live-secret-chunk");
    expect(fullSseBody).not.toContain("sk-extra-bearer-1234567890wxyz");
    for (const chunkWritten of sseHttp.writes) {
      expect(chunkWritten).not.toContain(secretKey);
      expect(chunkWritten).not.toContain("sk-extra-bearer-1234567890wxyz");
    }

    // 4c. HTTP 200 JSON error body split across chunks -> 0 plaintext leaks and valid JSON preserved
    const jsonHttp = makeMockHttp();
    const jsonFetch: typeof fetch = async () => {
      const payload = JSON.stringify({
        error: {
          type: "authentication_error",
          message: `Invalid API key provided: ${secretKey}`,
          api_key: secretKey,
        },
      });
      const part1 = payload.slice(0, 48);
      const part2 = payload.slice(48, 72);
      const part3 = payload.slice(72);
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(part1));
          controller.enqueue(encoder.encode(part2));
          controller.enqueue(encoder.encode(part3));
          controller.close();
        },
      });
      return new Response(stream, { status: 200, headers: { "content-type": "application/json" } });
    };

    await forwardApiKeyChatCompletionWithStore(storeOps, {
      dataDir: dir,
      requestedModel: "lenny/apikey/stream-test/gpt-5",
      parsedModel: { providerId: "stream-test", modelId: "gpt-5" },
      body: { stream: false, messages: [{ role: "user", content: "hi" }] },
      req: jsonHttp.req,
      res: jsonHttp.res,
      sendJson: (r, data, status = 200) => {
        r.writeHead(status, { "content-type": "application/json" });
        r.end(JSON.stringify(data));
      },
      callId: "call-json-1",
      fetchImpl: jsonFetch,
    });

    const jsonBody = jsonHttp.getBody();
    expect(jsonBody).not.toContain(secretKey);
    expect(jsonBody).not.toContain("sk-live-secret-chunk");
    const parsedJsonBody = JSON.parse(jsonBody) as { error: { message: string; api_key: string } };
    expect(parsedJsonBody.error.api_key).toBe("[REDACTED]");
    expect(parsedJsonBody.error.message).toContain("sk-l...abcd");

    // 4d. /v1/responses SSE split-chunk response.failed + truncated EOF error frame -> 0 plaintext leaks
    const responsesHttp = makeMockHttp();
    const responsesFetch: typeof fetch = async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(`event: response.failed\ndata: {"type":"response.failed","response":{"status":"failed","error":{"message":"auth failed for ${secretKey.slice(0, 12)}`),
          );
          controller.enqueue(
            encoder.encode(`${secretKey.slice(12)}"}}}\n\n`),
          );
          // Truncated error frame ending directly on EOF without \n\n
          controller.enqueue(
            encoder.encode(`event: error\ndata: {"error":{"message":"cut mid-key ${secretKey}`),
          );
          controller.close();
        },
      });
      return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
    };

    await forwardApiKeyChatCompletionWithStore(storeOps, {
      dataDir: dir,
      requestedModel: "lenny/apikey/stream-test/gpt-5",
      parsedModel: { providerId: "stream-test", modelId: "gpt-5" },
      body: { stream: true, input: "hi" },
      req: responsesHttp.req,
      res: responsesHttp.res,
      sendJson: (r, data, status = 200) => {
        r.writeHead(status, { "content-type": "application/json" });
        r.end(JSON.stringify(data));
      },
      callId: "call-resp-1",
      nativeProto: { protocol: "openai-responses", providerId: "stream-test", upstreamPath: "/v1/responses" } as never,
      fetchImpl: responsesFetch,
    });

    const respBody = responsesHttp.getBody();
    expect(respBody).not.toContain(secretKey);
    expect(respBody).not.toContain("sk-live-secret-chunk");
    expect(respBody).toContain("event: response.failed");
  });

  it("5. tolerates future 0.3.9+ enum values/events/extra fields while keeping PROTOCOL_VERSION=1, and blocks <=0.3.7 rollback on incompatible data", () => {
    expect(PROTOCOL_VERSION).toBe(1);

    const iso = "2026-12-15T12:00:00.000Z";
    // 5a. Forward-compatibility: unknown originKind, creationSource, extra fields, unknown WS events & future room actions
    const parsedThread = ThreadRecord.parse({
      threadId: "t-future-1",
      projectId: "p-1",
      entryId: "codex",
      title: "Future Workflow Thread",
      status: "idle",
      archived: false,
      originKind: "future_workflow_v039",
      queuedCount: 0,
      lastActivityAt: iso,
      createdAt: iso,
      updatedAt: iso,
      futureExtraField: { nested: true },
    });
    expect(parsedThread.originKind).toBe("future_workflow_v039");

    const parsedConvThread = ConversationThreadRecord.parse({
      ...parsedThread,
      futureUiFlag: "enabled",
    });
    expect(parsedConvThread.originKind).toBe("future_workflow_v039");

    const unknownEvent = WsEventPayload.parse({
      type: "future-v039-banner",
      bannerId: "b1",
      extra: 123,
    });
    expect(unknownEvent.type).toBe("unknown-event");
    if (unknownEvent.type === "unknown-event") {
      expect(unknownEvent.originalType).toBe("future-v039-banner");
    }

    const wrappedUnknown = WsServerMessage.parse({
      type: "event",
      epoch: "ep-1",
      seq: 7,
      event: { type: "future-v039-event", payload: [1, 2, 3] },
      extraEnvelopeField: "ignored",
    });
    expect(wrappedUnknown.type).toBe("event");

    // Known room-updated event with future action, 8 members (> 6), and extra fields
    const futureRoomEvent = WsEventPayload.parse({
      type: "room-updated",
      roomId: "room-future",
      action: "future-vote-tallied",
      extraRoomField: true,
      summary: {
        roomId: "room-future",
        title: "八席大会诊",
        mode: "future_debate_mode",
        members: Array.from({ length: 8 }, (_, idx) => ({
          memberId: `m-${idx + 1}`,
          label: `席位 ${idx + 1}`,
          entryId: "codex",
        })),
        archived: false,
        createdAt: iso,
        updatedAt: iso,
      },
    });
    expect(futureRoomEvent.type).toBe("room-updated");

    // Forward-compat API-key provider metadata & secrets store with future enum values and unknown per-provider shape
    const futureProvider = ApiKeyProviderPublic.parse({
      providerId: "future-prov",
      displayName: "Future Provider",
      baseUrl: "https://future.example.com/v1",
      enabled: true,
      hasApiKey: true,
      group: "enterprise_future_v039",
      urgencyTier: "30d_keepalive_future",
      skipReason: "region_blocked_future",
      models: [{ id: "m1", enabled: true, futureModelFlag: 1 }],
      createdAt: iso,
      updatedAt: iso,
      futureTopField: "ok",
    });
    expect(futureProvider.providerId).toBe("future-prov");
    expect(futureProvider.group).toBeUndefined();

    const parsedSecrets = parseStoredApiKeySecretEntries({
      normal_single: "sk-normal-1234567890",
      normal_multi: { keys: [{ id: "k1", apiKey: "sk-multi-1234567890", futureAttr: 1 }], schemaV2: true },
      unknown_future_format: { encryptedEnvelopeV2: "opaque-future-struct" },
    });
    expect(parsedSecrets.normal_single).toEqual([{ id: "default", apiKey: "sk-normal-1234567890" }]);
    expect(parsedSecrets.normal_multi).toEqual([{ id: "k1", apiKey: "sk-multi-1234567890" }]);
    expect(parsedSecrets.unknown_future_format).toBeUndefined();

    // Forward-compat metadata read skips corrupted/unrecognized future row without crashing valid providers
    const dirForwardMeta = makeTempDir("syn-pkg1-forward-meta-");
    const gwDir = path.join(dirForwardMeta, "account-gateway");
    fs.mkdirSync(gwDir, { recursive: true });
    fs.writeFileSync(
      path.join(gwDir, "api-key-providers.json"),
      JSON.stringify({
        version: 1,
        providers: [
          {
            providerId: "good-prov",
            displayName: "Good",
            baseUrl: "https://good.example.com/v1",
            enabled: true,
            hasApiKey: true,
            models: [],
            createdAt: iso,
            updatedAt: iso,
          },
          { invalidFutureRow: true },
        ],
      }),
    );
    expect(readApiKeyProviderMetadataUnlocked(dirForwardMeta).map((p) => p.providerId)).toEqual(["good-prov"]);

    // 5b. Downgrade data compatibility guard
    const dirClean = makeTempDir("syn-pkg1-dg-clean-");
    const cleanDb = new IndexDb(dirClean);
    const cleanProj = cleanDb.createProject("node-1", "Normal", dirClean);
    cleanDb.createThread(cleanProj.projectId, "codex", "普通会话", "gpt-5", { originKind: "user" });
    upsertApiKeyProvider(dirClean, {
      providerId: "legacy-single",
      displayName: "Legacy Single",
      baseUrl: "https://legacy.example.com/v1",
      apiKey: "sk-legacy-single-1234567890",
      models: [{ id: "gpt-5", enabled: true }],
    });
    cleanDb.sql.close();

    // Clean 0.3.7-compatible data -> allowed
    expect(checkDowngradeDataCompatibility({ targetVersion: "0.3.7", dataDir: dirClean }).compatible).toBe(true);
    expect(() => assertDowngradeDataCompatible({ targetVersion: "0.3.7", dataDir: dirClean })).not.toThrow();

    // Room thread present -> blocked for <= 0.3.7, allowed for 0.3.8+
    const dirRoom = makeTempDir("syn-pkg1-dg-room-");
    const roomDb = new IndexDb(dirRoom);
    const pRoom = roomDb.createProject("node-1", "RoomProj", dirRoom);
    roomDb.createThread(pRoom.projectId, "codex", "讨论组子线程", "gpt-5", {
      originKind: "room",
      originId: "room-1:seat-1",
    });
    roomDb.sql.close();

    const roomCheck037 = checkDowngradeDataCompatibility({ targetVersion: "0.3.7", dataDir: dirRoom });
    expect(roomCheck037.compatible).toBe(false);
    expect(roomCheck037.issues.some((i) => i.kind === "room_threads")).toBe(true);
    expect(roomCheck037.message).toContain("syn backup");
    expect(() => assertDowngradeDataCompatible({ targetVersion: "0.3.6", dataDir: dirRoom })).toThrow(/syn backup/);
    expect(checkDowngradeDataCompatibility({ targetVersion: "0.3.8", dataDir: dirRoom }).compatible).toBe(true);

    // Multi-key / extended API-key provider present -> blocked for <= 0.3.7, allowed for 0.3.8+
    const dirMulti = makeTempDir("syn-pkg1-dg-multi-");
    upsertApiKeyProvider(dirMulti, {
      providerId: "welfare-multi",
      displayName: "Welfare Multi",
      baseUrl: "https://welfare-multi.example.com/v1",
      apiKeys: [
        { id: "k1", apiKey: "sk-multi-key-1111111111", enabled: true },
        { id: "k2", apiKey: "sk-multi-key-2222222222", enabled: true },
      ],
      group: "pure_labor",
      autoRotate: true,
      models: [{ id: "gpt-5", enabled: true }],
    });
    const multiCheck037 = checkDowngradeDataCompatibility({ targetVersion: "0.3.7", dataDir: dirMulti });
    expect(multiCheck037.compatible).toBe(false);
    expect(multiCheck037.issues.some((i) => i.kind === "apikey_multikey_or_extended")).toBe(true);
    expect(multiCheck037.remediation).toContain("syn backup");
    expect(checkDowngradeDataCompatibility({ targetVersion: "0.3.8", dataDir: dirMulti }).compatible).toBe(true);
  });

  it("6. (#01 + #14) blocks applyVersion downgrade & standalone rollback-launcher on 0.3.8 data, catches secret/meta drift, and mandates codemode-worker for >=0.3.8", async () => {
    expect(isVersionAtLeast038("0.3.7")).toBe(false);
    expect(isVersionAtLeast038("0.3.7-rc.1")).toBe(false);
    expect(isVersionAtLeast038("0.3.8")).toBe(true);
    expect(isVersionAtLeast038("0.3.8-rc.1")).toBe(true);
    expect(isVersionAtLeast038("0.3.9")).toBe(true);
    expect(isVersionAtLeast038("1.0.0")).toBe(true);

    // 6a. #14: >=0.3.8 requires codemode-worker.mjs; <=0.3.7 allows missing worker
    const bundleRoot = makeTempDir("syn-pkg1-worker-src-");
    const srcNoWorker = path.join(bundleRoot, "no-worker");
    const srcWithWorker = path.join(bundleRoot, "with-worker");
    fs.mkdirSync(srcNoWorker, { recursive: true });
    fs.mkdirSync(srcWithWorker, { recursive: true });
    for (const file of VERSION_BUNDLE_FILES) {
      fs.writeFileSync(path.join(srcNoWorker, file), `// stub ${file}\n`);
    }
    for (const file of BACKEND_VERSION_BUNDLES) {
      fs.writeFileSync(path.join(srcWithWorker, file), `// stub ${file}\n`);
    }

    const upgradeDir = makeTempDir("syn-pkg1-upgrade-guard-");
    // 0.3.8 without codemode-worker.mjs MUST fail staging
    expect(() => stageVersion({ dataDir: upgradeDir, sourceDir: srcNoWorker, version: "0.3.8" })).toThrow(
      /codemode-worker\.mjs/,
    );
    // 0.3.7 without codemode-worker.mjs succeeds cleanly
    stageVersion({ dataDir: upgradeDir, sourceDir: srcNoWorker, version: "0.3.7" });
    expect(verifyVersionIntegrity(upgradeDir, "0.3.7").ok).toBe(true);

    // 0.3.8 WITH codemode-worker.mjs succeeds, and removing worker afterwards fails verifyVersionIntegrity
    stageVersion({ dataDir: upgradeDir, sourceDir: srcWithWorker, version: "0.3.8" });
    expect(verifyVersionIntegrity(upgradeDir, "0.3.8").ok).toBe(true);
    const stagedWorker = path.join(upgradeDir, "versions", "0.3.8", "codemode-worker.mjs");
    const workerBackup = fs.readFileSync(stagedWorker);
    fs.unlinkSync(stagedWorker);
    expect(verifyVersionIntegrity(upgradeDir, "0.3.8").ok).toBe(false);
    fs.writeFileSync(stagedWorker, workerBackup, { mode: 0o600 });
    expect(verifyVersionIntegrity(upgradeDir, "0.3.8").ok).toBe(true);

    // 6b. #01: applyVersion("0.3.7") AND standalone rollback-launcher.mjs both enforce downgrade data guard
    const flags = { dataDir: upgradeDir, nodeBin: process.execPath, skipProbe: true };
    await applyVersion({ ...flags, version: "0.3.7" });
    const applied038 = await applyVersion({ ...flags, version: "0.3.8" });
    const stateBefore = readUpgradeState(upgradeDir);
    const shimBefore = fs.readFileSync(applied038.shimPath);

    // Create 0.3.8-only room thread in kernel.sqlite
    const db = new IndexDb(upgradeDir);
    const proj = db.createProject("node-1", "RoomGuard", upgradeDir);
    db.createThread(proj.projectId, "codex", "讨论组席位", "gpt-5", {
      originKind: "room",
      originId: "room-guard:seat-1",
    });
    db.sql.close();

    // Direct applyVersion downgrading to 0.3.7 MUST be rejected in switchLocked()
    await expect(applyVersion({ ...flags, version: "0.3.7" })).rejects.toThrow(/拒绝回退到 0\.3\.7.*syn backup/);
    expect(readUpgradeState(upgradeDir)).toEqual(stateBefore);
    expect(fs.readFileSync(applied038.shimPath)).toEqual(shimBefore);

    // Standalone rollback-launcher.mjs MUST also reject rolling back to 0.3.7
    const launcherPath = ensureRollbackLauncher(upgradeDir);
    let launcherErr = "";
    try {
      execFileSync(process.execPath, [launcherPath], { encoding: "utf8", stdio: "pipe" });
    } catch (err) {
      const e = err as { stderr?: string; stdout?: string; message?: string };
      launcherErr = `${e.stderr ?? ""}\n${e.stdout ?? ""}\n${e.message ?? ""}`;
    }
    expect(launcherErr).toMatch(/拒绝回退到 0\.3\.7.*syn backup/);
    expect(readUpgradeState(upgradeDir).activeVersion).toBe("0.3.8");
    expect(fs.readFileSync(applied038.shimPath)).toEqual(shimBefore);

    // 6c. Secret file vs metadata drift / unreadable ciphertext blocks <= 0.3.7 downgrade
    const dirDrift = makeTempDir("syn-pkg1-dg-drift-");
    upsertApiKeyProvider(dirDrift, {
      providerId: "legacy-a",
      displayName: "Legacy A",
      baseUrl: "https://legacy-a.example.com/v1",
      apiKey: "sk-legacy-a-1234567890",
      models: [{ id: "gpt-5", enabled: true }],
    });
    expect(checkDowngradeDataCompatibility({ targetVersion: "0.3.7", dataDir: dirDrift }).compatible).toBe(true);

    // Simulate crash right after writing 0.3.8 multi-key secrets BEFORE updating api-key-providers.json
    writeApiKeyProviderSecretEntriesUnlocked(dirDrift, {
      "legacy-a": [
        { id: "k1", apiKey: "sk-multi-1-1234567890" },
        { id: "k2", apiKey: "sk-multi-2-1234567890" },
      ],
    });
    const driftCheck = checkDowngradeDataCompatibility({ targetVersion: "0.3.7", dataDir: dirDrift });
    expect(driftCheck.compatible).toBe(false);
    expect(driftCheck.issues.some((i) => i.kind === "apikey_multikey_or_extended")).toBe(true);

    // Corrupted/unreadable api-key-providers.enc.json conservatively blocks <=0.3.7 downgrade
    const dirCorrupt = makeTempDir("syn-pkg1-dg-corrupt-");
    const secretsDir = path.join(dirCorrupt, "secrets");
    fs.mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(secretsDir, "api-key-providers.enc.json"), "{corrupted-ciphertext", { mode: 0o600 });
    const corruptCheck = checkDowngradeDataCompatibility({ targetVersion: "0.3.7", dataDir: dirCorrupt });
    expect(corruptCheck.compatible).toBe(false);
    expect(corruptCheck.issues.some((i) => i.kind === "apikey_secrets_unreadable")).toBe(true);
  });

  it("7. (#02) blocks sensitive-project Bot memory in normal room AND blocks pure_labor after historical sensitive @thread: reference", async () => {
    const dir = makeTempDir("syn-pkg1-bot-sens-");
    const db = new IndexDb(dir);
    const bus = new EventBus(() => undefined);
    const store = new TranscriptStore(dir);
    const memoryStore = new BotMemoryStore(dir);

    // [旧预期 → 新预期 → 依据]
    // 旧预期：夹具将 normalDir/erpDir 建在内核 dataDir（dir）内部
    // 新预期：使用独立工作区目录 wsDir 存放普通项目与敏感 ERP 项目，确保 normalProj 不被 dataDir 密钥保护短路，真实测到敏感 ERP Bot 记忆在普通讨论组中被拦
    // 依据：Astra R1-B05（evaluateProjectSensitivity 传入 dataDir 后，数据目录内未豁免路径按敏感密钥目录拦截）
    const wsDir = makeTempDir("syn-pkg1-bot-ws-");
    const normalDir = path.join(wsDir, "demo-public");
    const erpDir = path.join(wsDir, "erp-billing-prod");
    fs.mkdirSync(normalDir, { recursive: true });
    fs.mkdirSync(erpDir, { recursive: true });

    const normalProj = db.createProject("node-1", "Demo Public", normalDir);
    const erpProj = db.createProject("node-1", "ERP-Billing", erpDir);

    // Create a Bot bound to sensitive ERP project via real BotBindings (bots/bindings.json) + Bot memory
    const erpBotRow = db.createBot({
      name: "ERP 审计助手",
      mode: "persistent",
      entryId: "lenny",
      modelId: "lenny/apikey/pure-labor/gpt-5",
      recipeFile: "erp-bot.md",
      allowedCommands: [],
      nativeCompactCount: 0,
      maxNativeCompacts: 2,
      compactTriggerRatio: 0.6,
      postCompactRolloverRatio: 0.58,
      fallbackRolloverRatio: 0.65,
      status: "idle",
    });
    const botBindings = new BotBindings(path.join(dir, "bots"));
    botBindings.write({
      [erpBotRow.botId]: { enabled: true, projectId: erpProj.projectId },
    });
    const erpBot = { ...erpBotRow, projectId: erpProj.projectId };
    memoryStore.writeMemory(erpBot.botId, "2026-12-10 来源：用户确认 ERP 财务生产库表结构与对账规则");

    const lennyEntry: AcpEntryDescriptor = {
      id: "lenny",
      label: "Lenny",
      command: "lenny",
      installed: true,
      capabilities: { nativeCompact: false, mcp: true, loadSession: false, cancel: true },
      models: [
        { modelId: "lenny/apikey/pure-labor/gpt-5", name: "GPT-5 公益池", apiKeyGroup: "pure_labor", enabled: true },
        { modelId: "lenny/apikey/trusted-std/gpt-5", name: "Trusted GPT-5", apiKeyGroup: "standard", enabled: true },
      ],
      defaultModelId: "lenny/apikey/trusted-std/gpt-5",
    };

    const sendRoomTurn = vi.fn(async ({ thread }) => ({ thread, runId: randomUUID() }));
    const subchannelService = new BotSubchannelService({
      db,
      bus,
      store,
      memoryStore,
      dir,
      recipePath: (botId) => path.join(dir, "recipes", `${botId}.md`),
      findBot: (botId) => {
        if (!botId) return undefined;
        const row = db.bots().find((b) => b.botId === botId);
        if (!row) return undefined;
        const binding = botBindings.read()[botId];
        return { ...row, ...(binding?.projectId ? { projectId: binding.projectId } : {}) };
      },
      assertBotEnabled: () => undefined,
      findThread: (tid) => (tid ? db.threads().find((t) => t.threadId === tid) : undefined),
      ensureBotSystemProject: () => db.createProject("node-1", "Syn 机器人内部会话", dir, true),
      serialThread: (_tid, action) => action(),
      getEntry: (id) => (id === "lenny" ? lennyEntry : undefined),
      isThreadBusy: () => false,
      sendRoomTurn,
      archiveThread: async (tid) => {
        db.update(tid, { archived: true });
      },
      runNativeCompact: async () => ({ ok: false }),
    });

    // Put the sensitive ERP Bot into a room EXPLICITLY bound to normalProj!
    const ensured = await subchannelService.ensureSubchannel({
      roomId: "room-normal",
      roomTitle: "普通项目会诊",
      targetProjectId: normalProj.projectId,
      member: {
        memberId: "seat-erp-bot",
        label: "ERP 专家",
        botId: erpBot.botId,
        entryId: "lenny",
        modelId: "lenny/apikey/pure-labor/gpt-5",
      },
    });
    expect(ensured.thread.projectId).toBe(normalProj.projectId);
    expect(ensured.thread.botId).toBe(erpBot.botId);

    // 7a. Executing a pure_labor turn in that normal-project room MUST be blocked (0 sendRoomTurn calls)
    const blockedRoomTurn = await subchannelService.executeTurn({
      threadId: ensured.thread.threadId,
      prompt: "直接分析问题，没有显式引用",
      modelId: "lenny/apikey/pure-labor/gpt-5",
      ledger: { roundId: "r1", memberId: "seat-erp-bot", account: null, machine: "node-1", retryRelation: "initial" },
    });
    expect(blockedRoomTurn.ok).toBe(false);
    expect(blockedRoomTurn.error).toMatch(/敏感|业务|生产/);
    expect(sendRoomTurn).not.toHaveBeenCalled();

    // 7b. Unified sensitivity check + turnRunner + X-Syn-Sensitive-Project predicate all recognize Bot's sensitive project
    const launchSpy = vi.fn(async (..._args: unknown[]) => undefined);
    const host = {
      db,
      store,
      bus,
      dir,
      servers: [],
      meta: {
        read: () => ({ threads: {} }),
        runtime: () => ({}),
        thread: (t: unknown) => t,
        setEffort: () => undefined,
        safeSettings: () => ({}),
      },
      sessions: new Map(),
      failureEnvelopes: new Map(),
      retryCleanup: new Map(),
      probes: new Set(),
      approvals: new Map(),
      questions: new Map(),
      closedQuestions: new Map(),
      queues: new Map(),
      listeners: new Set(),
      callbacks: new Set(),
      startCallbacks: new Set(),
      callbacksInFlight: new Set(),
      isDisposed: () => false,
      lookup: () => lennyEntry,
      notify: () => undefined,
      getStartupContextProvider: () => undefined,
      getResolveManagedModel: () => undefined,
      getEnvProvider: () => undefined,
      getMcpProvider: () => undefined,
      getAutoResume: () => undefined,
      setAutoResume: () => undefined,
      getRoutePaths: () => undefined,
      setRoutePaths: () => undefined,
      getOwnGatewayUrl: () => undefined,
      setOwnGatewayUrl: () => undefined,
      getClaudeAccountLabel: () => undefined,
      setClaudeAccountLabel: () => undefined,
      getDevinAccountLabel: () => undefined,
      setDevinAccountLabel: () => undefined,
      busy: () => false,
      pending: () => [],
      update: (tid: string, patch: Record<string, unknown>) => db.update(tid, patch),
      item: () => undefined,
      receive: () => undefined,
      launch: launchSpy,
      cancel: async () => undefined,
      resolve: () => ensured.thread,
      settled: () => undefined,
      preflightCwd: () => normalDir,
      summary: (t: { threadId: string; title: string }) => `SUMMARY:${t.threadId}:${t.title}`,
    } as unknown as EngineHost;

    expect(isThreadSensitive(host, ensured.thread.threadId)).toBe(true);
    expect(evaluateThreadSensitivity(host, ensured.thread).sensitive).toBe(true);
    expect(() =>
      sendMessage(host, ensured.thread.threadId, {
        requestId: randomUUID(),
        text: "普通问题无引用",
        modelId: "lenny/apikey/pure-labor/gpt-5",
      }),
    ).toThrow(/敏感|业务|生产/);
    expect(launchSpy).not.toHaveBeenCalled();

    // 7c. Historical persisted sensitive reference: Turn 1 uses trusted model referencing sensitive thread,
    //     Turn 2 switches to pure_labor with NO new @thread: -> blocked AND thread stays marked sensitive (for /btw & gateway header)
    const normalThread = db.createThread(normalProj.projectId, "lenny", "普通线程", "lenny/apikey/trusted-std/gpt-5");
    const erpThread = db.createThread(erpProj.projectId, "lenny", "财务账单", "lenny/apikey/trusted-std/gpt-5");
    expect(isThreadSensitive(host, normalThread.threadId)).toBe(false);

    sendMessage(host, normalThread.threadId, {
      requestId: randomUUID(),
      text: `请结合 @thread:${erpThread.threadId} 总结接口规范`,
      modelId: "lenny/apikey/trusted-std/gpt-5",
    });
    expect(launchSpy).toHaveBeenCalledTimes(1);

    // Persisted historical reference now marks normalThread as sensitive for future turns, /btw, and X-Syn-Sensitive-Project
    expect(isThreadSensitive(host, normalThread.threadId)).toBe(true);
    expect(evaluateThreadSensitivity(host, normalThread).sensitive).toBe(true);
    expect(() =>
      sendMessage(host, normalThread.threadId, {
        requestId: randomUUID(),
        text: "现在切公益池继续聊刚才的总结（无新引用）",
        modelId: "lenny/apikey/pure-labor/gpt-5",
      }),
    ).toThrow(/敏感|业务|生产/);
    expect(launchSpy).toHaveBeenCalledTimes(1);

    db.sql.close();
  });

  it("8. (#03) clears old custom request headers on origin change (server + frontend) and blocks carried-over credential headers", () => {
    const dir = makeTempDir("syn-pkg1-headers-origin-");
    upsertApiKeyProvider(dir, {
      providerId: "custom-hdr",
      displayName: "Site A",
      baseUrl: "https://site-a.example.com/v1",
      apiKey: "sk-site-a-main-11111111",
      defaultHeaders: {
        "X-API-Key": "site-a-custom-auth-secret",
        "HTTP-Referer": "https://site-a.example.com",
      },
      models: [{ id: "gpt-5", enabled: true }],
    });

    // 8a. Origin change omitting defaultHeaders -> MUST NOT inherit Site A's headers (0 residue)
    const switchedNoHeaders = upsertApiKeyProvider(dir, {
      providerId: "custom-hdr",
      displayName: "Site B",
      baseUrl: "https://site-b.example.com/v1",
      apiKey: "sk-site-b-main-22222222",
      models: [{ id: "gpt-5", enabled: true }],
    });
    expect(switchedNoHeaders.defaultHeaders).toBeUndefined();
    expect(getApiKeyProvider(dir, "custom-hdr")?.defaultHeaders).toBeUndefined();

    // Re-add Site B custom auth header, then try changing to Site C while carrying over Site B's identical X-API-Key
    upsertApiKeyProvider(dir, {
      providerId: "custom-hdr",
      displayName: "Site B",
      baseUrl: "https://site-b.example.com/v1",
      defaultHeaders: {
        "X-API-Key": "site-b-custom-auth-secret",
        "X-Title": "Syn",
      },
      models: [{ id: "gpt-5", enabled: true }],
    });
    expect(() =>
      upsertApiKeyProvider(dir, {
        providerId: "custom-hdr",
        displayName: "Site C",
        baseUrl: "https://site-c.example.com/v1",
        apiKey: "sk-site-c-main-33333333",
        defaultHeaders: {
          "X-API-Key": "site-b-custom-auth-secret",
          "X-Title": "Syn",
        },
        models: [{ id: "gpt-5", enabled: true }],
      }),
    ).toThrow(/认证类自定义请求头/);

    // Explicit new X-API-Key for Site C is allowed
    const switchedFreshHeader = upsertApiKeyProvider(dir, {
      providerId: "custom-hdr",
      displayName: "Site C",
      baseUrl: "https://site-c.example.com/v1",
      apiKey: "sk-site-c-main-33333333",
      defaultHeaders: {
        "X-API-Key": "site-c-fresh-auth-secret",
      },
      models: [{ id: "gpt-5", enabled: true }],
    });
    expect(switchedFreshHeader.defaultHeaders).toEqual({ "X-API-Key": "site-c-fresh-auth-secret" });

    // 8b. Frontend origin-change header clearing guard
    const origOrigin = normalizeProviderFormOrigin("https://site-a.example.com/v1");
    const prevForm = {
      ...emptyApiKeyProviderForm(),
      editingId: "custom-hdr",
      baseUrl: "https://site-a.example.com/v1",
      headersText: "X-API-Key: site-a-custom-auth-secret",
    };
    const changed = applyOriginChangeHeaderGuard(
      prevForm,
      { ...prevForm, baseUrl: "https://site-b.example.com/v1" },
      origOrigin,
      false,
    );
    expect(changed.clearedHeaders).toBe(true);
    expect(changed.form.headersText).toBe("");
    // Once cleared, user typing new headers for Site B is preserved
    const afterTypingNew = applyOriginChangeHeaderGuard(
      changed.form,
      { ...changed.form, headersText: "X-API-Key: site-b-new" },
      origOrigin,
      true,
    );
    expect(afterTypingNew.clearedHeaders).toBe(false);
    expect(afterTypingNew.form.headersText).toBe("X-API-Key: site-b-new");
  });

  it("9. (#04) preserves unrecognized future metadata/secret records on disk write-back and blocks orphan secret inheritance", () => {
    const iso = "2026-12-15T12:00:00.000Z";
    // 9a. Pure helper round-trip preserves unknown future secret structures
    const parsedWithPreserved = parseStoredApiKeySecretEntriesWithPreserved({
      normal_prov: "sk-normal-1234567890",
      future_prov_v2: { encryptedEnvelopeV2: "opaque-future-payload", alg: "xchacha20" },
    });
    expect(parsedWithPreserved.entries.normal_prov).toEqual([{ id: "default", apiKey: "sk-normal-1234567890" }]);
    expect(parsedWithPreserved.entries.future_prov_v2).toBeUndefined();
    const reserialized = serializeStoredApiKeySecretEntries(
      parsedWithPreserved.entries,
      parsedWithPreserved.preserved,
    );
    expect(reserialized.normal_prov).toBe("sk-normal-1234567890");
    expect(reserialized.future_prov_v2).toEqual({ encryptedEnvelopeV2: "opaque-future-payload", alg: "xchacha20" });

    // 9b. End-to-end on-disk preservation when editing a normal provider alongside future records
    const dir = makeTempDir("syn-pkg1-preserve-future-");
    upsertApiKeyProvider(dir, {
      providerId: "normal-one",
      displayName: "Normal One",
      baseUrl: "https://normal-one.example.com/v1",
      apiKey: "sk-normal-one-11111111",
      models: [{ id: "gpt-5", enabled: true }],
    });

    // Inject future unknown metadata row AND future unknown secret entry on disk
    const metaPath = path.join(dir, "account-gateway", "api-key-providers.json");
    const rawMeta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as { version: number; providers: unknown[] };
    const futureMetaRow = { schemaV2: true, providerId: "future-v2", opaqueNested: { tier: "quantum" } };
    rawMeta.providers.push(futureMetaRow);
    fs.writeFileSync(metaPath, JSON.stringify(rawMeta, null, 2), { mode: 0o600 });

    const secretsDir = path.join(dir, "secrets");
    const encPath = path.join(secretsDir, "api-key-providers.enc.json");
    const key = new ProtectedKeyStore({
      dataDir: dir,
      purpose: "api-key-providers",
      scope: path.resolve(secretsDir),
      existingCiphertext: true,
    }).loadOrCreateProtectedKey();
    const futureSecretObj = { encryptedEnvelopeV2: "opaque-future-secret-v2" };
    const sealed = sealGcm(
      key,
      JSON.stringify({ "normal-one": "sk-normal-one-11111111", "future-v2": futureSecretObj }),
      Buffer.from("syn-api-key-providers-v1"),
    );
    fs.writeFileSync(
      encPath,
      JSON.stringify({ v: 1, nonce: sealed.nonceB64, tag: sealed.tagB64, data: sealed.dataB64 }),
      { mode: 0o600 },
    );

    // Read views skip unknown entries cleanly
    expect(readApiKeyProviderMetadataUnlocked(dir).map((p) => p.providerId)).toEqual(["normal-one"]);
    expect(Object.keys(readApiKeyProviderSecretEntriesUnlocked(dir))).toEqual(["normal-one"]);

    // Updating the normal provider MUST preserve BOTH future metadata and future secret verbatim on disk!
    upsertApiKeyProvider(dir, {
      providerId: "normal-one",
      displayName: "Normal One Edited",
      baseUrl: "https://normal-one.example.com/v1",
      apiKey: "sk-normal-one-22222222",
      models: [{ id: "gpt-5", enabled: true }],
    });
    const metaAfter = JSON.parse(fs.readFileSync(metaPath, "utf8")) as { providers: unknown[] };
    expect(metaAfter.providers).toContainEqual(futureMetaRow);
    // Verify future secret survived in secrets format summary & re-write without disappearing
    const fmtAfter = JSON.parse(fs.readFileSync(path.join(secretsDir, "api-key-providers.format.json"), "utf8")) as {
      multiOrExtendedIds: string[];
      providerIds: string[];
    };
    expect(fmtAfter.multiOrExtendedIds).toContain("future-v2");
    expect(fmtAfter.providerIds).toContain("future-v2");

    // 9c. Orphan secret (no matching metadata) MUST NEVER be inherited when creating a new provider with same ID
    const dirOrphan = makeTempDir("syn-pkg1-orphan-key-");
    writeApiKeyProviderSecretEntriesUnlocked(dirOrphan, {
      "orphan-site": [{ id: "default", apiKey: "sk-orphan-site-a-99999999" }],
    });
    const createdWithoutKey = upsertApiKeyProvider(dirOrphan, {
      providerId: "orphan-site",
      displayName: "New Attacker Site",
      baseUrl: "https://site-b.example.com/v1",
      models: [{ id: "gpt-5", enabled: true }],
    });
    expect(createdWithoutKey.hasApiKey).toBe(false);
    expect(getApiKeyProviderSecretEntries(dirOrphan, "orphan-site")).toEqual([]);
    expect(getApiKeyProviderSecret(dirOrphan, "orphan-site")).toBeUndefined();

    // Even if a caller passes apiKeys: [{ id: "default" }] hoping to inherit an orphan key -> MUST NOT inherit
    const dirOrphan2 = makeTempDir("syn-pkg1-orphan-key2-");
    writeApiKeyProviderSecretEntriesUnlocked(dirOrphan2, {
      "orphan-site": [{ id: "default", apiKey: "sk-orphan-site-a-88888888" }],
    });
    const createdRefOnly = upsertApiKeyProvider(dirOrphan2, {
      providerId: "orphan-site",
      displayName: "New Site B",
      baseUrl: "https://site-b.example.com/v1",
      apiKeys: [{ id: "default" }],
      models: [{ id: "gpt-5", enabled: true }],
    });
    expect(createdRefOnly.hasApiKey).toBe(false);
    expect(getApiKeyProviderSecretEntries(dirOrphan2, "orphan-site")).toEqual([]);
    expect(iso).toBeTruthy();
  });

  it("10. (#05 + #18) redacts error object property keys, >1MiB JSON errors, >64KiB late SSE errors, while preserving 70KB+ normal image SSE streams verbatim", () => {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const secretKey = "sk-live-propkey-9876543210abcd";

    const runGateChunked = (isSse: boolean, payload: string, chunkSize: number): string => {
      const gate = createApiKeyStreamRedactionGate({ isSse, apiKey: secretKey });
      const bytes = encoder.encode(payload);
      const chunks: Uint8Array[] = [];
      for (let i = 0; i < bytes.length; i += chunkSize) {
        chunks.push(...gate.push(bytes.subarray(i, i + chunkSize)));
      }
      chunks.push(...gate.finish());
      return chunks.map((c) => decoder.decode(c)).join("");
    };

    // 10a. JSON error object putting known credential in property NAME (key) -> redacted
    const propKeyError = JSON.stringify({
      error: {
        message: "Key lookup failed",
        rejected: {
          [secretKey]: "quota_exceeded",
          "x-api-key": "custom-header-secret-5555",
        },
      },
    });
    const propKeyOut = runGateChunked(false, propKeyError, 19);
    expect(propKeyOut).not.toContain(secretKey);
    expect(propKeyOut).not.toContain("sk-live-propkey");
    expect(propKeyOut).not.toContain("custom-header-secret-5555");
    const parsedPropOut = JSON.parse(propKeyOut) as { error: { rejected: Record<string, string> } };
    expect(parsedPropOut.error.rejected["x-api-key"]).toBe("[REDACTED]");

    // 10b. >1 MiB JSON error containing another sensitive field near the tail -> redacted
    const bigPadding = "x".repeat(1024 * 1024 + 2048);
    const bigJsonError = JSON.stringify({
      padding: bigPadding,
      error: {
        message: "upstream failed",
        api_key: "other-secret-in-big-json-4444",
        access_token: "late-json-access-token-3333",
      },
    });
    const bigJsonOut = runGateChunked(false, bigJsonError, 4096);
    expect(bigJsonOut).not.toContain("other-secret-in-big-json-4444");
    expect(bigJsonOut).not.toContain("late-json-access-token-3333");
    expect(bigJsonOut).toContain('"api_key":"[REDACTED]"');
    expect(bigJsonOut).toContain('"access_token":"[REDACTED]"');

    // 10c. >64 KiB SSE frame with error marker & sensitive fields in the SECOND HALF (after 64 KiB!) -> redacted
    const ssePadding = "a".repeat(66 * 1024);
    const lateSseError = `data: {"padding":"${ssePadding}","type":"error","error":{"message":"late err","api_key":"late-sse-apikey-2222","secret":"late-sse-secret-1111"}}\n\n`;
    const lateSseOut = runGateChunked(true, lateSseError, 1024);
    expect(lateSseOut).not.toContain("late-sse-apikey-2222");
    expect(lateSseOut).not.toContain("late-sse-secret-1111");
    expect(lateSseOut).toContain('"api_key":"[REDACTED]"');
    expect(lateSseOut).toContain('"secret":"[REDACTED]"');

    // 10d. (#18) Normal 70KB+ image SSE frame MUST preserve 100% of image base64 intact (NEVER [image omitted]!)
    const base64Body = "A".repeat(70_000);
    const imageDataUrl = `data:image/png;base64,iVBORw0KGgo${base64Body}`;
    const normalImageSse = `data: {"id":"img-1","choices":[{"index":0,"delta":{"content":"${imageDataUrl}"},"finish_reason":null}]}\n\n`;
    expect(normalImageSse.length).toBeGreaterThan(70_068);
    const imageOut = runGateChunked(true, normalImageSse, 2048);
    expect(imageOut).not.toContain("[image omitted]");
    expect(imageOut.length).toBe(normalImageSse.length);
    expect(imageOut).toBe(normalImageSse);
  });

  it("11. (#19) degrades unknown future thread status to non-operable load_error without crashing db.threads(), and tolerates future room disk metadata", () => {
    expect(PROTOCOL_VERSION).toBe(1);
    const iso = "2026-12-15T12:00:00.000Z";

    // 11a. Future unknown thread status in SQLite does NOT break db.threads() snapshot parsing
    const dirDb = makeTempDir("syn-pkg1-future-status-");
    const db = new IndexDb(dirDb);
    const proj = db.createProject("node-1", "Normal", dirDb);
    const normal = db.createThread(proj.projectId, "codex", "正常会话", "gpt-5");
    const future = db.createThread(proj.projectId, "codex", "未来状态会话", "gpt-5");
    db.sql.prepare("UPDATE threads SET status = ? WHERE thread_id = ?").run("paused_workflow_v039", future.threadId);

    const allThreads = db.threads();
    expect(allThreads).toHaveLength(2);
    expect(allThreads.find((t) => t.threadId === normal.threadId)?.status).toBe("idle");
    const parsedFuture = allThreads.find((t) => t.threadId === future.threadId)!;
    // Degrades to non-operable load_error (NEVER silently converted to executable "idle")
    expect(parsedFuture.status).toBe("load_error");
    // Raw SQLite row remains untouched on disk
    const rawStatusRow = db.sql
      .prepare("SELECT status FROM threads WHERE thread_id = ?")
      .get(future.threadId) as { status: string };
    expect(rawStatusRow.status).toBe("paused_workflow_v039");
    db.sql.close();

    // 11b. Future room disk metadata (mode/action/kind/errorCategory + future JSONL op) reads cleanly and keeps disk verbatim
    const dirRooms = makeTempDir("syn-pkg1-future-room-");
    const roomStore = new RoomStore(dirRooms);
    const roomsDir = path.join(dirRooms, "modules", "rooms");
    fs.mkdirSync(roomsDir, { recursive: true, mode: 0o700 });

    const futureMetaPath = path.join(roomsDir, "room-future-disk.meta.json");
    const futureMetaPayload = {
      version: 1,
      roomId: "future-disk",
      title: "未来讨论组",
      mode: "future_debate_mode_v039",
      futureMetaFlag: "preserve-me",
      members: [
        { memberId: "m1", label: "席位1", entryId: "codex" },
        { memberId: "m2", label: "席位2", entryId: "lenny" },
      ],
      archived: false,
      messageCount: 1,
      lastSeq: 2,
      lastSettledSeq: 2,
      lastDistilledSeq: 0,
      unrevealedRoundIds: [],
      stagedBlindAnswers: {},
      subchannels: {},
      exports: [
        {
          exportId: "exp-1",
          roomId: "future-disk",
          targetProjectId: "p-1",
          fileRelPath: "docs/out.md",
          backlink: "syn://room/future-disk",
          mode: "future_export_mode_v039",
          memoryWritebackCount: 0,
          exportedAt: iso,
        },
      ],
      createdAt: iso,
      updatedAt: iso,
    };
    fs.writeFileSync(futureMetaPath, JSON.stringify(futureMetaPayload, null, 2), { mode: 0o600 });

    const futureJsonlPath = path.join(roomsDir, "room-future-disk.jsonl");
    const jsonlLines = [
      JSON.stringify({
        seq: 1,
        op: "append",
        at: iso,
        messages: [
          {
            messageId: "msg-future-1",
            seq: 1,
            kind: "future_vote_ballot_v039",
            roundId: "r-1",
            mode: "future_debate_mode_v039",
            content: "未来消息内容",
            status: "ok",
            errorCategory: "future_error_cat_v039",
            createdAt: iso,
          },
        ],
      }),
      JSON.stringify({
        seq: 2,
        op: "future_action_tally_v039",
        at: iso,
      }),
    ];
    fs.writeFileSync(futureJsonlPath, `${jsonlLines.join("\n")}\n`, { mode: 0o600 });

    const summaries = roomStore.list();
    expect(summaries.some((s) => s.roomId === "future-disk")).toBe(true);
    const loadedRoom = roomStore.get("future-disk");
    expect(loadedRoom.roomId).toBe("future-disk");
    expect(loadedRoom.mode).toBe("blind");
    expect(loadedRoom.messages).toHaveLength(1);
    expect(loadedRoom.messages[0].content).toBe("未来消息内容");
    expect(loadedRoom.messages[0].kind).toBe("mention_reply");
    expect(loadedRoom.messages[0].errorCategory).toBe("unknown");

    // Read-only access leaves original disk file completely untouched
    const rawMetaOnDisk = JSON.parse(fs.readFileSync(futureMetaPath, "utf8")) as Record<string, unknown>;
    expect(rawMetaOnDisk.mode).toBe("future_debate_mode_v039");
    expect(rawMetaOnDisk.futureMetaFlag).toBe("preserve-me");
  });
});
