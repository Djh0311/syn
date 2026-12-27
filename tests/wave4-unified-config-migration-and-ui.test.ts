// @vitest-environment happy-dom
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { act, createElement as h, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { ensureUnifiedConfigMigrated } from "../src/infra/config/unifiedConfigMigration";
import {
  commitUnifiedConfig,
  isUnifiedConfigInitialized,
  readCommittedUnifiedConfig,
  readUnifiedConfigLocal,
  updateUnifiedConfigLocal,
} from "../src/infra/config/unifiedConfigStore";
import { loadGatewayRuntimeSettingsWithStatus } from "../src/infra/gateway/runtimeSettings";
import { clearProtectedKeyCacheForTests } from "../src/infra/secretStore";
import { automationAllowed } from "../src/kernel/bots/botMaintenance";
import { loadRuntimeSettings, resolveKbWriteMode } from "../src/kernel/config";
import { ConversationMeta } from "../src/kernel/conversationMeta";
import { IndexDb } from "../src/kernel/db";
import { EventBus } from "../src/kernel/eventBus";
import { GatewayService } from "../src/kernel/gateway/gatewayService";
import { resolveStaleInventoryDays } from "../src/kernel/memory/morningOrchestratorHelpers";
import {
  resolveDefaultPrimaryWriterMachineId,
  resolveUnifiedConfigWriterState,
  type UnifiedConfigWriterContext,
} from "../src/kernel/modules/unifiedConfigRoutes";
import { saveProjectToolsConfig } from "../src/kernel/harness/projectHarnessTools";
import { Scheduler } from "../src/kernel/scheduler";
import { resolveUserEnvConfig } from "../src/kernel/userEnvConfig";
import { UNIFIED_CONFIG_LOCAL_SETTINGS_KEYS } from "../src/shared/contracts/unifiedConfig";
import { KernelSnapshot, type GatewayMcpConnection } from "../src/shared/protocol";
import * as store from "../src/renderer/store/workbenchStore";
import { SettingsPanel } from "../src/renderer/features/settings/SettingsPanel";
import { UnifiedConfigSettingsSection } from "../src/renderer/features/settings/UnifiedConfigSettingsSection";
import { fixture } from "./kernelFixture";
import { ensureTestStorage } from "./testStorage";

const tempDirs: string[] = [];

function makeTempDir(prefix = "syn-w4-cfg-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** Creates a temp dir cleaned up AFTER `fixture()`'s `onTestFinished` hook (LIFO order). */
function makeFixtureTempDir(prefix = "syn-w4-fx-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function walkFiles(root: string): string[] {
  if (!fs.existsSync(root)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

/** Real loopback TCP HTTP helper to talk to real Kernel HTTP server inside happy-dom environment. */
function kernelHttpJson(
  baseUrl: string,
  pathname: string,
  opts: { method?: string; token: string; body?: unknown; headers?: Record<string, string> },
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const target = new URL(pathname, baseUrl);
    const payload = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
    const req = http.request(
      target,
      {
        method: opts.method ?? "GET",
        headers: {
          authorization: `Bearer ${opts.token}`,
          accept: "application/json",
          ...(payload !== undefined
            ? { "content-type": "application/json", "content-length": String(Buffer.byteLength(payload)) }
            : {}),
          ...(opts.headers ?? {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          let json: Record<string, unknown> = {};
          if (raw.trim()) {
            try {
              const parsed = JSON.parse(raw) as unknown;
              json =
                parsed && typeof parsed === "object" && !Array.isArray(parsed)
                  ? (parsed as Record<string, unknown>)
                  : { data: parsed };
            } catch {
              json = { raw };
            }
          }
          resolve({ status: res.statusCode ?? 0, json });
        });
      },
    );
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

/** Real Node TCP loopback fetch so happy-dom's browser CORS preflight does not block two-Kernel loopback HTTP in Vitest. */
function nodeLoopbackFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  return new Promise((resolve, reject) => {
    const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const target = new URL(urlStr);
    const headers: Record<string, string> = {};
    if (init?.headers) {
      if (init.headers instanceof Headers) {
        init.headers.forEach((v, k) => {
          headers[k] = v;
        });
      } else if (Array.isArray(init.headers)) {
        for (const [k, v] of init.headers) headers[k] = v;
      } else {
        Object.assign(headers, init.headers as Record<string, string>);
      }
    }
    const bodyBuf =
      typeof init?.body === "string"
        ? Buffer.from(init.body, "utf8")
        : init?.body instanceof Uint8Array
          ? Buffer.from(init.body)
          : undefined;
    if (bodyBuf && !headers["content-length"] && !headers["Content-Length"]) {
      headers["content-length"] = String(bodyBuf.byteLength);
    }
    const req = http.request(
      target,
      { method: init?.method ?? "GET", headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on("end", () => {
          const buf = Buffer.concat(chunks);
          const status = res.statusCode ?? 200;
          const respHeaders = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (typeof v === "string") respHeaders.set(k, v);
            else if (Array.isArray(v)) respHeaders.set(k, v.join(", "));
          }
          resolve(
            new Response(status === 204 || status === 304 ? null : buf, {
              status,
              statusText: res.statusMessage ?? "",
              headers: respHeaders,
            }),
          );
        });
      },
    );
    if (init?.signal) {
      if (init.signal.aborted) {
        req.destroy(new Error("aborted"));
      } else {
        init.signal.addEventListener("abort", () => req.destroy(new Error("aborted")), { once: true });
      }
    }
    req.on("error", reject);
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
  descriptor?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

async function flushUi(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

describe("Wave 4C + 4D: Unified Config One-Way Migration, Single-Writer 0 Dual-Write Proxy & Settings UI", () => {
  const prevSecretStore = process.env.SYN_SECRET_STORE;

  beforeEach(() => {
    process.env.SYN_SECRET_STORE = "file";
    clearProtectedKeyCacheForTests();
  });

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
    if (prevSecretStore === undefined) delete process.env.SYN_SECRET_STORE;
    else process.env.SYN_SECRET_STORE = prevSecretStore;
    clearProtectedKeyCacheForTests();
  });

  it("1. ensureUnifiedConfigMigrated enforces readOnly/secondary skipping, 3-class boundary (4 shared + 14 local, 0 ops/secrets, 0 legacy edits), and idempotency", async () => {
    const dataDir = makeTempDir("syn-w4-mig-");
    const fakeKbDir = path.join(dataDir, "kb-workspace");
    fs.mkdirSync(fakeKbDir, { recursive: true });

    const smuggledSecret = "sk-ant-api03-SECRETLEAK1234567890abcdef";
    const legacySettings = {
      // Shared SafeSettings items
      defaultAgent: "claude",
      defaultModel: "claude-sonnet-4-6",
      defaultScheduleEntryId: "codex",
      defaultScheduleModelId: "gpt-5.4",
      defaultPermissionMode: "auto",
      projectDefaultAgents: { "proj-alpha": "codex" },
      autoArchiveOnSuccess: false,
      claudeThrottle: { minIntervalMs: 20000, maxPerMinute: 2, maxPerHour: 15 },
      lennyAutoResume: { enabled: true, maxSwitchesPerTurn: 4, allowWaitForReset: true },
      synHubCodeMode: { timeoutMs: 45_000, maxToolCalls: 25, maxOutputBytes: 98_304, maxConcurrentCalls: 5 },
      // Shared RuntimeSettings fields
      releaseFeed: {
        host: "release.example.internal",
        fallbackHost: "release-fb.example.internal",
        remoteDir: "/srv/syn-releases",
        localFeedDir: path.join(dataDir, "local-feed"),
      },
      morningDecisionHeading: "## 老板今日待拍板",
      morningOrchestratorNode: "wsl-primary",
      renewalSyncNode: "wsl-primary",
      // All 14 machine-local items
      kbDir: fakeKbDir,
      kbWriteMode: "sync-publish",
      kbPublishRemote: "origin",
      theme: "dark",
      locale: "zh-CN",
      spotlightShortcut: "Alt+Space",
      spotlightEnabled: true,
      audioChimes: false,
      preventSleepWhileWorking: true,
      notifications: { desktop: true, onComplete: true, onApproval: true, onError: false },
      claudeOfficialStopped: true,
      gatewayPrimaryUrl: "http://127.0.0.1:3460",
      gatewayRole: "primary",
      gatewayFallbackTimeoutMs: 4500,
      // Forbidden: ops & plaintext secrets must NEVER enter modules/config/
      ops: {
        machineIds: { primary: "wsl-primary" },
        sshFallbackHosts: { "host-a": "10.0.0.2" },
        feishuWebhookUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/secret-hook",
      },
      api_key: smuggledSecret,
    };

    const settingsPath = path.join(dataDir, "settings.json");
    fs.writeFileSync(settingsPath, JSON.stringify(legacySettings, null, 2) + "\n", "utf8");

    const projectToolsPath = path.join(dataDir, "modules", "project-tools", "config.json");
    fs.mkdirSync(path.dirname(projectToolsPath), { recursive: true });
    fs.writeFileSync(
      projectToolsPath,
      JSON.stringify(
        {
          "proj-alpha": {
            docRelPath: "docs/TOOLS.md",
            roots: ["scripts", "tools"],
            include: ["*.mjs"],
            exclude: ["node_modules/**"],
          },
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );

    const overridesPath = path.join(dataDir, "account-gateway", "mcp", "overrides.json");
    fs.mkdirSync(path.dirname(overridesPath), { recursive: true });
    fs.writeFileSync(
      overridesPath,
      JSON.stringify(
        {
          enabled: { notion: true, github: true },
          allowWrite: { notion: true, github: false },
          fields: {},
          services: [
            {
              id: "custom-mcp",
              name: "Custom MCP",
              transport: "http",
              url: "https://mcp.custom.example.test/mcp",
              enabled: true,
              allowWrite: true,
            },
          ],
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );

    const beforeSettingsRaw = fs.readFileSync(settingsPath, "utf8");
    const beforeProjectToolsRaw = fs.readFileSync(projectToolsPath, "utf8");
    const beforeOverridesRaw = fs.readFileSync(overridesPath, "utf8");

    // 1) Read-only machine skips without creating rev=1
    const roRes = await ensureUnifiedConfigMigrated(dataDir, {
      machineId: "wsl-primary",
      primaryWriterMachineId: "wsl-primary",
      readOnly: true,
    });
    expect(roRes).toEqual({ migrated: false, skippedReason: "read-only" });
    expect(isUnifiedConfigInitialized(dataDir)).toBe(false);

    // 2) Secondary machine skips without creating rev=1
    const secRes = await ensureUnifiedConfigMigrated(dataDir, {
      machineId: "mac-secondary",
      primaryWriterMachineId: "wsl-primary",
      readOnly: false,
    });
    expect(secRes).toEqual({ migrated: false, skippedReason: "not-primary-writer" });
    expect(isUnifiedConfigInitialized(dataDir)).toBe(false);

    // 3) Primary writer runs one-way migration -> rev=1 + local/wsl-primary.json
    const first = await ensureUnifiedConfigMigrated(dataDir, {
      machineId: "wsl-primary",
      primaryWriterMachineId: "wsl-primary",
      readOnly: false,
    });
    expect(first.migrated).toBe(true);
    expect(first.rev).toBe(1);
    expect(first.sources).toEqual(
      expect.arrayContaining([
        "settings.json",
        "modules/project-tools/config.json",
        "account-gateway/mcp/overrides.json",
      ]),
    );
    expect(isUnifiedConfigInitialized(dataDir)).toBe(true);

    // Verify all 4 shared domains migrated accurately
    const committed = readCommittedUnifiedConfig(dataDir);
    expect(committed.current?.currentRev).toBe(1);
    expect(committed.domains["entries-and-connections"].releaseFeed).toEqual(legacySettings.releaseFeed);
    expect(committed.domains["roles-and-preferences"]).toMatchObject({
      primaryWriterMachineId: "wsl-primary",
      defaultEntryId: "claude",
      defaultModelId: "claude-sonnet-4-6",
      defaultScheduleEntryId: "codex",
      defaultScheduleModelId: "gpt-5.4",
      defaultPermissionMode: "auto",
      projectDefaultAgents: { "proj-alpha": "codex" },
    });
    expect(committed.domains["roles-and-preferences"].preferences).toMatchObject({
      morningDecisionHeading: "## 老板今日待拍板",
      autoArchiveOnSuccess: false,
    });
    expect(committed.domains.permissions.allowWrite).toEqual({
      notion: true,
      github: false,
      "custom-mcp": true,
    });
    expect(committed.domains["runtime-and-automation"].projectTools["proj-alpha"]).toMatchObject({
      docRelPath: "docs/TOOLS.md",
      roots: ["scripts", "tools"],
    });
    expect(committed.domains["runtime-and-automation"]).toMatchObject({
      claudeThrottle: legacySettings.claudeThrottle,
      lennyAutoResume: legacySettings.lennyAutoResume,
      synHubCodeMode: legacySettings.synHubCodeMode,
    });
    expect(committed.domains["runtime-and-automation"].automation).toMatchObject({
      morningOrchestratorNode: "wsl-primary",
      renewalSyncNode: "wsl-primary",
    });

    // Verify ALL 14 machine-local items migrated to local/wsl-primary.json
    const localCfg = readUnifiedConfigLocal(dataDir, "wsl-primary");
    expect(localCfg).toBeTruthy();
    expect(UNIFIED_CONFIG_LOCAL_SETTINGS_KEYS).toHaveLength(14);
    for (const key of UNIFIED_CONFIG_LOCAL_SETTINGS_KEYS) {
      expect(localCfg![key], `local.${key} must match migrated value`).toEqual(
        (legacySettings as Record<string, unknown>)[key],
      );
    }

    // Verify ZERO ops & ZERO plaintext secrets anywhere under modules/config/
    const configFiles = walkFiles(path.join(dataDir, "modules", "config"));
    expect(configFiles.length).toBeGreaterThan(0);
    for (const file of configFiles) {
      const text = fs.readFileSync(file, "utf8");
      expect(text).not.toContain(smuggledSecret);
      expect(text).not.toContain("api_key");
      expect(text).not.toContain("feishuWebhookUrl");
      expect(text).not.toContain("sshFallbackHosts");
    }

    // Verify ALL 3 legacy files remain 100% untouched byte-for-byte
    expect(fs.readFileSync(settingsPath, "utf8")).toBe(beforeSettingsRaw);
    expect(fs.readFileSync(projectToolsPath, "utf8")).toBe(beforeProjectToolsRaw);
    expect(fs.readFileSync(overridesPath, "utf8")).toBe(beforeOverridesRaw);

    // 4) Second run is strictly idempotent
    const second = await ensureUnifiedConfigMigrated(dataDir, {
      machineId: "wsl-primary",
      primaryWriterMachineId: "wsl-primary",
      readOnly: false,
    });
    expect(second).toEqual({ migrated: false, alreadyInitialized: true });
    expect(readCommittedUnifiedConfig(dataDir).current?.currentRev).toBe(1);
  });

  it("2. enforces single-writer proxy & 0 dual-write across /api/settings, offline secondary 503, projectToolsConfig, /api/mcp/gateway/:id, memory protectedKbDocs, and userEnvConfig", async () => {
    const authToken = "w4-unified-http-token";
    const root = makeFixtureTempDir("syn-w4-proxy-");
    const dataDir = path.join(root, "data");
    const kbDir = path.join(root, "kb");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(kbDir, { recursive: true });

    const machineId = "wsl-primary-node";
    fs.writeFileSync(
      path.join(dataDir, "machine.json"),
      JSON.stringify({ machineId, displayName: "Primary WSL", hostname: "primary-wsl", osKind: "wsl" }, null, 2),
      "utf8",
    );

    // Pre-seed legacy settings.json, project-tools/config.json, and mcp overrides.json
    const settingsPath = path.join(dataDir, "settings.json");
    fs.writeFileSync(
      settingsPath,
      JSON.stringify(
        {
          defaultAgent: "mock",
          defaultPermissionMode: "ask",
          theme: "light",
          audioChimes: true,
          kbDir,
          kbWriteMode: "sync-publish",
          releaseFeed: {
            host: "legacy-release.example.test",
            fallbackHost: "legacy-fb.example.test",
            remoteDir: "/legacy/releases",
            localFeedDir: "/legacy/local-feed",
          },
          morningDecisionHeading: "## 旧版待拍板",
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );

    const projectToolsPath = path.join(dataDir, "modules", "project-tools", "config.json");
    fs.mkdirSync(path.dirname(projectToolsPath), { recursive: true });
    fs.writeFileSync(
      projectToolsPath,
      JSON.stringify({ "legacy-proj": { docRelPath: "TOOLS.md", roots: ["scripts"] } }, null, 2) + "\n",
      "utf8",
    );

    const overridesPath = path.join(dataDir, "account-gateway", "mcp", "overrides.json");
    fs.mkdirSync(path.dirname(overridesPath), { recursive: true });
    fs.writeFileSync(
      overridesPath,
      JSON.stringify(
        {
          enabled: { notion: true },
          allowWrite: { notion: true },
          fields: {},
          services: [],
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );

    const beforeSettingsRaw = fs.readFileSync(settingsPath, "utf8");
    const beforeProjectToolsRaw = fs.readFileSync(projectToolsPath, "utf8");
    const beforeOverridesRaw = fs.readFileSync(overridesPath, "utf8");

    // Stub gatewayService.listMcpConnections so PATCH /api/mcp/gateway/notion { allowWrite } runs through real HTTP seam
    const gatewayService = new GatewayService({
      dataDir,
      magpieConfigDir: root,
      lennyDir: root,
      ownGatewayUrl: "http://127.0.0.1:1",
      ownMcpUrl: "http://127.0.0.1:1",
      machine: { machineId, displayName: "Primary WSL", hostname: "primary-wsl", osKind: "wsl" },
      execFileImpl: async () => {
        throw new Error("No external gateway process");
      },
      claudeStatusProvider: () => ({ loggedIn: false }),
    });
    gatewayService.modelCatalog = async () => null;
    const mockNotionConnection: GatewayMcpConnection = {
      id: "notion",
      name: "Notion",
      transport: "http",
      enabled: true,
      allowWrite: true,
      url: "https://mcp.notion.example.test/mcp",
      status: "connected",
      authenticated: true,
      toolCount: 3,
    };
    (gatewayService as unknown as { listMcpConnections: () => Promise<GatewayMcpConnection[]> }).listMcpConnections =
      async () => [mockNotionConnection];

    const fx = await fixture({ authToken, dataDir, kbDir, gatewayService });
    const req = (pathname: string, method = "GET", body?: unknown) =>
      kernelHttpJson(fx.url, pathname, { method, token: authToken, body });

    // Boot auto-migrated legacy files to rev=1
    expect(isUnifiedConfigInitialized(dataDir)).toBe(true);
    expect(readCommittedUnifiedConfig(dataDir).current?.currentRev).toBe(1);

    // (a) PATCH /api/settings writes shared -> new rev, local -> local/<machineId>.json, 0 dual-write to settings.json
    const patchSettings = await req("/api/settings", "PATCH", {
      defaultPermissionMode: "auto",
      autoArchiveOnSuccess: false,
      theme: "dark",
      audioChimes: false,
    });
    expect(patchSettings.status).toBe(200);
    expect(readCommittedUnifiedConfig(dataDir).current?.currentRev).toBe(2);
    expect(readCommittedUnifiedConfig(dataDir).domains["roles-and-preferences"].defaultPermissionMode).toBe("auto");
    expect(readCommittedUnifiedConfig(dataDir).domains["roles-and-preferences"].preferences.autoArchiveOnSuccess).toBe(
      false,
    );
    expect(readUnifiedConfigLocal(dataDir, machineId)).toMatchObject({
      theme: "dark",
      audioChimes: false,
    });
    expect(fs.readFileSync(settingsPath, "utf8")).toBe(beforeSettingsRaw);

    const getSettings = await req("/api/settings");
    expect(getSettings.status).toBe(200);
    expect(getSettings.json).toMatchObject({
      defaultPermissionMode: "auto",
      autoArchiveOnSuccess: false,
      theme: "dark",
      audioChimes: false,
    });

    // (b) saveProjectToolsConfig single-writes to unified config, 0 modification to modules/project-tools/config.json
    saveProjectToolsConfig(
      dataDir,
      "proj-new",
      { docRelPath: "docs/TOOLS.md", roots: ["tools"], include: ["*.ts"], exclude: ["dist/**"] },
      { machineId },
    );
    expect(readCommittedUnifiedConfig(dataDir).current?.currentRev).toBe(3);
    expect(readCommittedUnifiedConfig(dataDir).domains["runtime-and-automation"].projectTools["proj-new"]).toMatchObject({
      docRelPath: "docs/TOOLS.md",
      roots: ["tools"],
    });
    expect(fs.readFileSync(projectToolsPath, "utf8")).toBe(beforeProjectToolsRaw);

    // (c) PATCH /api/mcp/gateway/notion { allowWrite: false } single-writes permissions.allowWrite, 0 dual-write to overrides.json
    const patchMcp = await req("/api/mcp/gateway/notion", "PATCH", { allowWrite: false });
    expect(patchMcp.status).toBe(200);
    expect(patchMcp.json.allowWrite).toBe(false);
    expect(readCommittedUnifiedConfig(dataDir).current?.currentRev).toBe(4);
    expect(readCommittedUnifiedConfig(dataDir).domains.permissions.allowWrite.notion).toBe(false);
    expect(fs.readFileSync(overridesPath, "utf8")).toBe(beforeOverridesRaw);

    // (d) memory.ts respects unified config permissions.protectedKbDocs
    const curForKb = readCommittedUnifiedConfig(dataDir);
    commitUnifiedConfig(dataDir, {
      machineId,
      primaryWriterMachineId: machineId,
      primaryWriterOnline: true,
      callerRole: "main",
      input: {
        baseRev: curForKb.current!.currentRev,
        domains: {
          permissions: {
            ...curForKb.domains.permissions,
            protectedKbDocs: ["自定义红线档案.md"],
          },
          "entries-and-connections": {
            ...curForKb.domains["entries-and-connections"],
            releaseFeed: {
              host: "unified-release.example.test",
              fallbackHost: "unified-fb.example.test",
              remoteDir: "/unified/releases",
              localFeedDir: "/unified/local-feed",
            },
          },
          "roles-and-preferences": {
            ...curForKb.domains["roles-and-preferences"],
            preferences: {
              ...curForKb.domains["roles-and-preferences"].preferences,
              morningDecisionHeading: "## 统一配置今日待拍板",
            },
          },
        },
        summary: "Set custom protectedKbDocs + unified releaseFeed & morningDecisionHeading",
      },
    });

    const blockedKbRes = await req("/api/kb/doc", "POST", {
      relPath: "自定义红线档案.md",
      content: "# Attempted overwrite\n",
    });
    expect(blockedKbRes.status).toBe(403);
    expect(String(blockedKbRes.json.error ?? "")).toContain("自定义红线档案.md");

    const allowedKbRes = await req("/api/kb/doc", "POST", {
      relPath: "普通工作笔记.md",
      content: "# Allowed note\n",
    });
    expect(allowedKbRes.status).toBe(200);
    expect(fs.readFileSync(path.join(kbDir, "普通工作笔记.md"), "utf8")).toContain("# Allowed note");

    // (e) userEnvConfig.ts prefers unified config releaseFeed & morningDecisionHeading over legacy settings.json
    const envCfg = resolveUserEnvConfig(dataDir);
    expect(envCfg.releaseFeed).toEqual({
      host: "unified-release.example.test",
      fallbackHost: "unified-fb.example.test",
      remoteDir: "/unified/releases",
      localFeedDir: "/unified/local-feed",
    });
    expect(envCfg.morningDecisionHeading).toBe("## 统一配置今日待拍板");

    // (f) Secondary machine with offline primary writer: shared PATCH returns 503 PRIMARY_WRITER_OFFLINE, local PATCH succeeds
    const secRoot = makeFixtureTempDir("syn-w4-sec-offline-");
    const secDataDir = path.join(secRoot, "data");
    fs.mkdirSync(secDataDir, { recursive: true });
    fs.writeFileSync(
      path.join(secDataDir, "machine.json"),
      JSON.stringify({ machineId: "mac-secondary", displayName: "Mac Secondary", hostname: "mac-sec", osKind: "mac" }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(secDataDir, "nodes.json"),
      JSON.stringify([
        {
          nodeId: "wsl-offline-primary",
          label: "Offline Primary",
          baseUrl: "http://127.0.0.1:1",
          isLocal: false,
          token: "unused",
        },
      ]),
      "utf8",
    );
    // Initialize unified config on secondary cache pointing to wsl-offline-primary
    commitUnifiedConfig(secDataDir, {
      machineId: "wsl-offline-primary",
      primaryWriterMachineId: "wsl-offline-primary",
      primaryWriterOnline: true,
      callerRole: "main",
      input: { baseRev: 0, summary: "Mirrored rev 1" },
    });

    const secToken = "w4-sec-token";
    const secFx = await fixture({ authToken: secToken, dataDir: secDataDir });
    const secReq = (pathname: string, method = "GET", body?: unknown) =>
      kernelHttpJson(secFx.url, pathname, { method, token: secToken, body });

    const sharedFail = await secReq("/api/settings", "PATCH", { defaultPermissionMode: "bypass" });
    expect(sharedFail.status).toBe(503);
    expect(sharedFail.json.code).toBe("PRIMARY_WRITER_OFFLINE");

    const localOk = await secReq("/api/settings", "PATCH", { theme: "dark", locale: "en-US" });
    expect(localOk.status).toBe(200);
    expect(readUnifiedConfigLocal(secDataDir, "mac-secondary")).toMatchObject({
      theme: "dark",
      locale: "en-US",
    });
  }, 30000);

  describe("3. W4-D UnifiedConfigSettingsSection & SettingsPanel UI regressions", () => {
    let host: HTMLDivElement;
    let root: Root;
    let prevNodes: ReturnType<typeof store.useWorkbench.getState>["nodes"];

    const nowIso = new Date().toISOString();

    const makeUnifiedPayload = (overrides: Record<string, unknown> = {}) => ({
      initialized: true,
      current: {
        schemaVersion: 1,
        currentRev: 3,
        updatedAt: nowIso,
        updatedByMachineId: "wsl-primary",
        primaryWriterMachineId: "wsl-primary",
        summary: "Update permissions & tools",
      },
      domains: {
        "entries-and-connections": {
          entries: { claude: { id: "claude", enabled: true }, codex: { id: "codex", enabled: true } },
          mcpConnections: { notion: { id: "notion", enabled: true, transport: "http" } },
          credentialRefs: {
            "ref-notion": {
              refId: "ref-notion",
              serviceId: "notion",
              secretScope: "mcp-vault:notion",
              allowedOrigins: ["https://mcp.notion.example.test"],
            },
          },
        },
        "roles-and-preferences": {
          primaryWriterMachineId: "wsl-primary",
          defaultEntryId: "claude",
          defaultModelId: "claude-sonnet-4-6",
          defaultPermissionMode: "auto",
          roles: {},
          preferences: {},
        },
        permissions: {
          allowWrite: { notion: true, github: false },
          codeModeWriteExceptions: ["notion__create_page"],
          globalConfigWriteRoles: ["main"],
          rolePolicies: {},
          protectedKbDocs: ["总览.md", "想法台账.md", "自定义红线.md"],
        },
        "runtime-and-automation": {
          projectTools: { "proj-1": { docRelPath: "TOOLS.md", roots: ["scripts"] } },
          automation: { morningOrchestratorNode: "wsl-primary", renewalSyncNode: "wsl-primary" },
          backup: { retentionDays: 14 },
        },
      },
      globalRulesMd: "# Global Base Rules\n- Always verify with real evidence.\n",
      local: {
        schemaVersion: 1,
        machineId: "wsl-primary",
        updatedAt: nowIso,
        cliPaths: { claude: "/usr/local/bin/claude" },
        localEndpoints: {},
        projectPaths: {},
        credentialBindings: {},
        notes: {},
      },
      revisions: [
        {
          schemaVersion: 1,
          rev: 3,
          parentRev: 2,
          updatedAt: nowIso,
          updatedByMachineId: "wsl-primary",
          primaryWriterMachineId: "wsl-primary",
          summary: "Rev 3 latest",
          changedDomains: ["permissions"],
          globalRulesUpdated: false,
        },
        {
          schemaVersion: 1,
          rev: 1,
          parentRev: 0,
          updatedAt: nowIso,
          updatedByMachineId: "wsl-primary",
          primaryWriterMachineId: "wsl-primary",
          summary: "Rev 1 baseline",
          changedDomains: ["roles-and-preferences"],
          globalRulesUpdated: true,
        },
      ],
      machineId: "wsl-primary",
      machineHomeDir: "/tmp/mock-home",
      isPrimaryWriter: true,
      primaryWriterMachineId: "wsl-primary",
      primaryWriterOnline: true,
      ...overrides,
    });

    const renderEl = async (el: ReactNode) => {
      await act(async () => {
        root.render(el);
      });
      await flushUi();
    };

    beforeEach(() => {
      ensureTestStorage();
      localStorage.clear();
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      host = document.createElement("div");
      document.body.appendChild(host);
      root = createRoot(host);
      prevNodes = store.useWorkbench.getState().nodes;
      store.useWorkbench.setState({
        nodes: {
          n1: {
            config: { nodeId: "n1", label: "主写机 WSL", baseUrl: "http://127.0.0.1:9", isLocal: true, token: "t" },
            status: "online",
            snapshot: KernelSnapshot.parse({
              epoch: "e1",
              seq: 1,
              machine: { machineId: "wsl-primary", displayName: "Primary WSL", hostname: "wsl", osKind: "wsl" },
              entries: [],
              projects: [],
              pendingApprovals: [],
              touchedFilesByThread: {},
              threads: [],
              bots: [],
              schedules: [],
            }),
          },
        },
      });
    });

    afterEach(async () => {
      await act(async () => {
        root.unmount();
      });
      host.remove();
      await act(async () => {
        store.useWorkbench.setState({ nodes: prevNodes });
      });
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    });

    it("3a. renders rev, role/offline banners, 4-domain counts, and triggers one-click rollback generating rev+1 via SettingsPanel", async () => {
      let currentPayload = makeUnifiedPayload();
      const getUnifiedConfig = vi.fn(async () => currentPayload);
      const rollbackUnifiedConfig = vi.fn(async (input: { baseRev: number; targetRev: number; summary?: string }) => {
        const nextRev = input.baseRev + 1;
        currentPayload = makeUnifiedPayload({
          current: {
            ...currentPayload.current,
            currentRev: nextRev,
            rollbackFromRev: input.targetRev,
            summary: input.summary,
          },
          revisions: [
            {
              schemaVersion: 1,
              rev: nextRev,
              parentRev: input.baseRev,
              updatedAt: nowIso,
              updatedByMachineId: "wsl-primary",
              primaryWriterMachineId: "wsl-primary",
              rollbackFromRev: input.targetRev,
              summary: input.summary,
              changedDomains: ["permissions"],
              globalRulesUpdated: false,
            },
            ...currentPayload.revisions,
          ],
        });
        return { ok: true, current: currentPayload.current };
      });

      vi.spyOn(store, "governanceClient").mockReturnValue({
        getUnifiedConfig,
        rollbackUnifiedConfig,
        updateUnifiedConfigLocal: vi.fn(async () => ({})),
        distributeGlobalRules: vi.fn(async () => ({})),
      } as unknown as ReturnType<typeof store.governanceClient>);

      await renderEl(h(SettingsPanel, { nodeId: "n1", section: "统一配置与规则", nodeOnline: true }));

      // [旧预期：statusCard/domainsCard/revisions 显示 "rev #3"/"角色与偏好"/"权限治理"/"运行与自动化"/"rev #4"/"回滚自 #1" → 新预期：UnifiedConfigSettingsSection 全面人话化，显示 "第 3 版"/"默认模型与偏好"/"权限边界"/"自动化与定时"/"第 4 版"/"恢复自第 1 版" → 依据：第 1 批纠偏重构（UnifiedConfigSettingsSection.tsx）]
      const statusCard = host.querySelector('[data-testid="unified-config-status"]')!;
      expect(statusCard.textContent).toContain("第 3 版");
      expect(statusCard.textContent).toContain("主写机");

      const domainsCard = host.querySelector('[data-testid="unified-config-domains"]')!;
      expect(domainsCard.textContent).toContain("入口与连接");
      expect(domainsCard.textContent).toContain("默认模型与偏好");
      expect(domainsCard.textContent).toContain("权限边界");
      expect(domainsCard.textContent).toContain("自动化与定时");
      expect(domainsCard.textContent).toContain("2"); // entries count
      expect(domainsCard.textContent).toContain("1 项"); // projectTools count
      // [旧预期：设置页权限边界显示「(1开)」 → 新预期：改为更清晰的「1 / 2」（已允许写入 1 / 2） → 依据：Astra R1 P2-07（UnifiedConfigSettingsSection.tsx）]
      expect(domainsCard.textContent).toContain("1 / 2"); // allowWrite enabled count

      // Click rollback to rev #1 -> calls rollbackUnifiedConfig({ baseRev: 3, targetRev: 1 }) -> refreshes to 第 4 版
      const rollbackBtn = host.querySelector('[data-testid="unified-config-rollback-1"]') as HTMLButtonElement;
      expect(rollbackBtn).toBeTruthy();
      expect(rollbackBtn.disabled).toBe(false);
      await act(async () => {
        rollbackBtn.click();
      });
      await flushUi();

      expect(rollbackUnifiedConfig).toHaveBeenCalledWith(
        expect.objectContaining({ baseRev: 3, targetRev: 1 }),
      );
      expect(host.querySelector('[data-testid="unified-config-status"]')?.textContent).toContain("第 4 版");
      expect(host.querySelector('[data-testid="unified-config-rev-4"]')?.textContent).toContain("恢复自第 1 版");
    });

    it("3b. displays secondary/offline status banners and keeps local cliPaths add/edit/delete working even when primary writer is offline", async () => {
      let localCliPaths: Record<string, string> = { claude: "/usr/local/bin/claude" };
      const getUnifiedConfig = vi.fn(async () =>
        makeUnifiedPayload({
          machineId: "mac-secondary",
          isPrimaryWriter: false,
          primaryWriterMachineId: "wsl-primary",
          primaryWriterOnline: false,
          local: {
            schemaVersion: 1,
            machineId: "mac-secondary",
            updatedAt: nowIso,
            cliPaths: { ...localCliPaths },
            localEndpoints: {},
            projectPaths: {},
            credentialBindings: {},
            notes: {},
          },
        }),
      );
      const updateUnifiedConfigLocal = vi.fn(async (patch: { cliPaths?: Record<string, string | null> }) => {
        for (const [k, v] of Object.entries(patch.cliPaths ?? {})) {
          if (v === null) delete localCliPaths[k];
          else localCliPaths[k] = v;
        }
        return { ok: true, local: { cliPaths: { ...localCliPaths } } };
      });

      vi.spyOn(store, "governanceClient").mockReturnValue({
        getUnifiedConfig,
        rollbackUnifiedConfig: vi.fn(async () => ({})),
        updateUnifiedConfigLocal,
        distributeGlobalRules: vi.fn(async () => ({})),
      } as unknown as ReturnType<typeof store.governanceClient>);

      await renderEl(h(UnifiedConfigSettingsSection, { nodeId: "n1", nodeOnline: true }));

      // Offline secondary badge + warning banner + disabled rollback
      const statusText = host.querySelector('[data-testid="unified-config-status"]')?.textContent ?? "";
      expect(statusText).toContain("副机（主写机离线）");
      expect(statusText).toContain("主写机离线，当前仅本机配置项可修改");
      const disabledRollback = host.querySelector('[data-testid="unified-config-rollback-1"]') as HTMLButtonElement;
      expect(disabledRollback.disabled).toBe(true);

      // 1) Add new CLI path ("codex") while primary writer is offline
      const keyInput = host.querySelector('[data-testid="unified-config-cli-key-input"]') as HTMLInputElement;
      const pathInput = host.querySelector('[data-testid="unified-config-cli-path-input"]') as HTMLInputElement;
      const addBtn = host.querySelector('[data-testid="unified-config-cli-add-btn"]') as HTMLButtonElement;
      await act(async () => {
        setInputValue(keyInput, "codex");
        setInputValue(pathInput, "/opt/homebrew/bin/codex");
      });
      expect(addBtn.disabled).toBe(false);
      await act(async () => {
        addBtn.click();
      });
      await flushUi();
      expect(updateUnifiedConfigLocal).toHaveBeenCalledWith({
        cliPaths: { codex: "/opt/homebrew/bin/codex" },
      });
      expect(host.querySelector('[data-testid="unified-config-cli-row-codex"]')).toBeTruthy();

      // 2) Edit existing CLI path ("claude")
      const claudeRow = host.querySelector('[data-testid="unified-config-cli-row-claude"]')!;
      const claudeInput = claudeRow.querySelector('input[aria-label="claude 可执行文件路径"]') as HTMLInputElement;
      await act(async () => {
        setInputValue(claudeInput, "/opt/bin/claude-v2");
      });
      const saveClaudeBtn = [...claudeRow.querySelectorAll("button")].find((b) =>
        b.textContent?.includes("保存"),
      ) as HTMLButtonElement;
      expect(saveClaudeBtn.disabled).toBe(false);
      await act(async () => {
        saveClaudeBtn.click();
      });
      await flushUi();
      expect(updateUnifiedConfigLocal).toHaveBeenCalledWith({
        cliPaths: { claude: "/opt/bin/claude-v2" },
      });

      // 3) Delete existing CLI path ("claude")
      const delClaudeBtn = host.querySelector('[data-testid="unified-config-cli-delete-claude"]') as HTMLButtonElement;
      await act(async () => {
        delClaudeBtn.click();
      });
      await flushUi();
      expect(updateUnifiedConfigLocal).toHaveBeenCalledWith({
        cliPaths: { claude: null },
      });
      expect(host.querySelector('[data-testid="unified-config-cli-row-claude"]')).toBeNull();
    });

    it("3c. enforces two-step global rules distribution (disabled apply before dryRun preview, AGY symlink dedup display, then apply)", async () => {
      const distributeGlobalRules = vi.fn(async (input: { dryRun: boolean; homeDir?: string }) => ({
        ok: true,
        result: {
          dryRun: input.dryRun,
          totalTargets: 3,
          uniqueCanonicalTargets: 2,
          written: input.dryRun
            ? [
                {
                  canonicalPath: "/tmp/mock-home/.claude/CLAUDE.md",
                  created: false,
                  targetIds: ["claude-global"],
                },
                {
                  canonicalPath: "/tmp/mock-home/.gemini/GEMINI.md",
                  created: true,
                  targetIds: ["agy-primary"],
                },
              ]
            : [
                {
                  canonicalPath: "/tmp/mock-home/.claude/CLAUDE.md",
                  created: false,
                  targetIds: ["claude-global"],
                },
                {
                  canonicalPath: "/tmp/mock-home/.gemini/GEMINI.md",
                  created: false,
                  targetIds: ["agy-primary"],
                },
              ],
          skippedUnchanged: [],
          deduplicatedSymlinks: [
            {
              canonicalPath: "/tmp/mock-home/.gemini/GEMINI.md",
              targetPath: "/tmp/mock-home/.local/state/lenny/agy-cli-homes/user/.gemini/GEMINI.md",
              targetId: "agy-symlink-home",
              cli: "agy",
              symlinkTarget: "/tmp/mock-home/.gemini/GEMINI.md",
            },
          ],
          errors: [],
        },
        retiredAudit: {
          matchedLines: 0,
          autoStripLines: 0,
          manualReviewLines: 0,
          activeCodeRetentionCount: 4,
        },
      }));

      vi.spyOn(store, "governanceClient").mockReturnValue({
        getUnifiedConfig: vi.fn(async () => makeUnifiedPayload()),
        rollbackUnifiedConfig: vi.fn(async () => ({})),
        updateUnifiedConfigLocal: vi.fn(async () => ({})),
        distributeGlobalRules,
      } as unknown as ReturnType<typeof store.governanceClient>);

      await renderEl(h(UnifiedConfigSettingsSection, { nodeId: "n1", nodeOnline: true }));

      const previewBtn = host.querySelector('[data-testid="unified-config-rules-preview-btn"]') as HTMLButtonElement;
      const applyBtn = host.querySelector('[data-testid="unified-config-rules-apply-btn"]') as HTMLButtonElement;

      // Before preview: Apply button MUST be disabled
      expect(previewBtn.disabled).toBe(false);
      expect(applyBtn.disabled).toBe(true);

      // Step 1: Click Preview -> sends { dryRun: true, homeDir: "/tmp/mock-home" }
      await act(async () => {
        previewBtn.click();
      });
      await flushUi();

      expect(distributeGlobalRules).toHaveBeenNthCalledWith(1, {
        dryRun: true,
        homeDir: "/tmp/mock-home",
      });

      // [旧预期：预览区显示 "规范目标 2 个"/"软链去重保护 1 个"/"已去重 1 条软链" → 新预期：人话化改为 "规则文件 2 个"/"软链接保护去重 1 条"/"已自动去重 1 条软链" → 依据：第 1 批纠偏重构（UnifiedConfigSettingsSection.tsx）]
      const previewBox = host.querySelector('[data-testid="unified-config-rules-preview-result"]')!;
      expect(previewBox.textContent).toContain("规则文件 2 个");
      expect(previewBox.textContent).toContain("软链接保护去重 1 条");
      expect(previewBox.textContent).toContain("/tmp/mock-home/.claude/CLAUDE.md");
      expect(previewBox.textContent).toContain("/tmp/mock-home/.gemini/GEMINI.md");
      expect(previewBox.textContent).toContain("AGY 软链保护");
      expect(previewBox.textContent).toContain("已自动去重 1 条软链");

      // Step 2: Apply button is now unlocked -> click sends { dryRun: false, homeDir: "/tmp/mock-home" }
      expect(applyBtn.disabled).toBe(false);
      await act(async () => {
        applyBtn.click();
      });
      await flushUi();

      expect(distributeGlobalRules).toHaveBeenNthCalledWith(2, {
        dryRun: false,
        homeDir: "/tmp/mock-home",
      });
    });

    it("3d. P2-02: preview returning errors keeps Apply button disabled and displays error summary", async () => {
      const distributeGlobalRules = vi.fn(async () => ({
        ok: false,
        result: {
          dryRun: true,
          totalTargets: 1,
          uniqueCanonicalTargets: 1,
          written: [],
          skippedUnchanged: [],
          deduplicatedSymlinks: [],
          errors: [
            {
              canonicalPath: "/tmp/mock-home/.claude/CLAUDE.md",
              targetIds: ["claude-global"],
              code: "EACCES",
              error: "目标文件无写入权限",
            },
          ],
        },
      }));

      vi.spyOn(store, "governanceClient").mockReturnValue({
        getUnifiedConfig: vi.fn(async () => makeUnifiedPayload()),
        rollbackUnifiedConfig: vi.fn(async () => ({})),
        updateUnifiedConfigLocal: vi.fn(async () => ({})),
        distributeGlobalRules,
      } as unknown as ReturnType<typeof store.governanceClient>);

      await renderEl(h(UnifiedConfigSettingsSection, { nodeId: "n1", nodeOnline: true }));

      const previewBtn = host.querySelector('[data-testid="unified-config-rules-preview-btn"]') as HTMLButtonElement;
      const applyBtn = host.querySelector('[data-testid="unified-config-rules-apply-btn"]') as HTMLButtonElement;
      expect(applyBtn.disabled).toBe(true);

      await act(async () => {
        previewBtn.click();
      });
      await flushUi();

      expect(distributeGlobalRules).toHaveBeenCalledTimes(1);
      expect(applyBtn.disabled).toBe(true);
      expect(host.textContent).toContain("预览存在错误，未解锁应用分发");
      expect(host.textContent).toContain("目标文件无写入权限");
    });
  });

  it("4. P0-01: dual-machine cold start (Mac + WSL, no machineRole, no probe cache) prevents Mac split-brain rev=1 while backfilling Mac local 14 keys and electing WSL as sole primary writer", async () => {
    const macRoot = makeFixtureTempDir("syn-w4-p001-mac-");
    const macDataDir = path.join(macRoot, "data");
    const macKbDir = path.join(macRoot, "kb");
    fs.mkdirSync(macDataDir, { recursive: true });
    fs.mkdirSync(macKbDir, { recursive: true });

    const macMachine = {
      machineId: "mac-cold-1",
      displayName: "Mac Cold",
      hostname: "mac-cold",
      osKind: "mac" as const,
    };
    const pairedNodes = [
      {
        nodeId: "wsl-peer-1",
        label: "WSL Peer",
        baseUrl: "http://127.0.0.1:1",
        isLocal: false,
        token: "peer-token",
      },
    ];
    fs.writeFileSync(path.join(macDataDir, "machine.json"), JSON.stringify(macMachine, null, 2), "utf8");
    fs.writeFileSync(path.join(macDataDir, "nodes.json"), JSON.stringify(pairedNodes, null, 2), "utf8");

    const macLegacySettings = {
      defaultPermissionMode: "bypass",
      kbDir: macKbDir,
      kbWriteMode: "sync-publish",
      kbPublishRemote: "origin",
      theme: "dark",
      locale: "zh-CN",
      spotlightShortcut: "Alt+Space",
      spotlightEnabled: true,
      audioChimes: false,
      preventSleepWhileWorking: true,
      notifications: { desktop: true, onComplete: true, onApproval: false, onError: true },
      claudeOfficialStopped: false,
      gatewayPrimaryUrl: "http://127.0.0.1:3460",
      gatewayRole: "secondary",
      gatewayFallbackTimeoutMs: 3200,
    };
    fs.writeFileSync(path.join(macDataDir, "settings.json"), JSON.stringify(macLegacySettings, null, 2), "utf8");

    // [旧预期：无 machineRole 且无探活缓存时已配对非 WSL 节点回退本机 mac-cold-1 并初始化共享域 → 新预期：冷启动恢复返回 null 暂缓共享域初始化（仅迁移本机 14 项，isUnifiedConfigInitialized 为 false），保护 WSL 单主写机定位 → 依据：Astra R1 P1-07（unifiedConfigRoutes.ts）]
    expect(resolveDefaultPrimaryWriterMachineId(macDataDir, macMachine, pairedNodes, [])).toBeNull();
    expect(
      resolveDefaultPrimaryWriterMachineId(macDataDir, macMachine, pairedNodes, [
        {
          nodeId: "wsl-peer-1",
          label: "WSL Peer",
          baseUrl: "http://127.0.0.1:1",
          isLocal: false,
          online: true,
          version: "0.3.17",
          machineId: "wsl-peer-1",
          osKind: "wsl",
        },
      ]),
    ).toBe("wsl-peer-1");

    // Boot real Mac Kernel -> defers shared-domain init while backfilling local 14 keys cleanly
    await fixture({ authToken: "p001-mac-token", dataDir: macDataDir, kbDir: macKbDir });
    expect(isUnifiedConfigInitialized(macDataDir)).toBe(false);
    expect(readCommittedUnifiedConfig(macDataDir).current).toBeNull();

    const macLocal = readUnifiedConfigLocal(macDataDir, "mac-cold-1");
    expect(macLocal).toBeTruthy();
    for (const key of UNIFIED_CONFIG_LOCAL_SETTINGS_KEYS) {
      expect(macLocal![key], `Mac cold-start local.${key}`).toEqual(
        (macLegacySettings as Record<string, unknown>)[key],
      );
    }

    // Contrast: WSL machine paired with Mac (also no machineRole, no probe cache) is elected sole primary writer and creates rev=1
    const wslRoot = makeFixtureTempDir("syn-w4-p001-wsl-");
    const wslDataDir = path.join(wslRoot, "data");
    fs.mkdirSync(wslDataDir, { recursive: true });
    const wslMachine = {
      machineId: "wsl-peer-1",
      displayName: "WSL Peer",
      hostname: "wsl-peer",
      osKind: "wsl" as const,
    };
    const wslNodes = [
      {
        nodeId: "mac-cold-1",
        label: "Mac Cold",
        baseUrl: "http://127.0.0.1:1",
        isLocal: false,
        token: "peer-token",
      },
    ];
    fs.writeFileSync(path.join(wslDataDir, "machine.json"), JSON.stringify(wslMachine, null, 2), "utf8");
    fs.writeFileSync(path.join(wslDataDir, "nodes.json"), JSON.stringify(wslNodes, null, 2), "utf8");
    fs.writeFileSync(
      path.join(wslDataDir, "settings.json"),
      JSON.stringify({ defaultPermissionMode: "auto", theme: "light" }, null, 2),
      "utf8",
    );

    expect(resolveDefaultPrimaryWriterMachineId(wslDataDir, wslMachine, wslNodes, [])).toBe("wsl-peer-1");
    await fixture({ authToken: "p001-wsl-token", dataDir: wslDataDir });
    expect(isUnifiedConfigInitialized(wslDataDir)).toBe(true);
    expect(readCommittedUnifiedConfig(wslDataDir).current?.currentRev).toBe(1);
    expect(readCommittedUnifiedConfig(wslDataDir).current?.primaryWriterMachineId).toBe("wsl-peer-1");
  }, 25000);

  it("5. P0-02: ConversationMeta.safeSettings() cache stays consistent across /api/settings update and audit snapshot rollback", async () => {
    const root = makeFixtureTempDir("syn-w4-p002-");
    const dataDir = path.join(root, "data");
    const projCwd = path.join(root, "proj");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(projCwd, { recursive: true });

    fs.writeFileSync(
      path.join(dataDir, "machine.json"),
      JSON.stringify({ machineId: "wsl-p002", displayName: "WSL", hostname: "wsl", osKind: "wsl" }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(dataDir, "settings.json"),
      JSON.stringify({ defaultPermissionMode: "bypass", theme: "light" }, null, 2),
      "utf8",
    );

    const token = "w4-p002-token";
    const fx = await fixture({ authToken: token, dataDir });
    const req = (pathname: string, method = "GET", body?: unknown) =>
      kernelHttpJson(fx.url, pathname, { method, token, body });

    const projRes = await req("/api/projects", "POST", { name: "CacheProj", cwd: projCwd });
    expect(projRes.status).toBe(200);
    const projectId = String(projRes.json.projectId);

    const threadRes = await req("/api/threads", "POST", { projectId, entryId: "mock", title: "权限继承对话" });
    expect(threadRes.status).toBe(200);
    const threadId = String(threadRes.json.threadId);

    // Warm BOTH kernel ConversationMeta (via /api/snapshot) AND standalone ConversationMeta instance cache
    const meta = new ConversationMeta(dataDir);
    expect(meta.safeSettings().defaultPermissionMode).toBe("bypass");

    const snapBefore = await req("/api/snapshot");
    expect((snapBefore.json.settings as { defaultPermissionMode?: string }).defaultPermissionMode).toBe("bypass");
    const threadBefore = (snapBefore.json.threads as Array<{ threadId: string; effectivePermissionMode?: string }>).find(
      (t) => t.threadId === threadId,
    );
    expect(threadBefore?.effectivePermissionMode).toBe("bypass");

    // Update global defaultPermissionMode to "ask" via /api/settings
    const patchRes = await req("/api/settings", "PATCH", { defaultPermissionMode: "ask" });
    expect(patchRes.status).toBe(200);
    const auditId = (patchRes.json.receipt as { auditId?: string } | undefined)?.auditId;
    expect(auditId).toBeTruthy();

    // Verify /api/settings, ConversationMeta.safeSettings(), /api/snapshot, and thread effectivePermissionMode all reflect "ask" immediately
    expect((await req("/api/settings")).json.defaultPermissionMode).toBe("ask");
    expect(meta.safeSettings().defaultPermissionMode).toBe("ask");
    const snapAfter = await req("/api/snapshot");
    expect((snapAfter.json.settings as { defaultPermissionMode?: string }).defaultPermissionMode).toBe("ask");
    const threadAfter = (snapAfter.json.threads as Array<{ threadId: string; effectivePermissionMode?: string }>).find(
      (t) => t.threadId === threadId,
    );
    expect(threadAfter?.effectivePermissionMode).toBe("ask");

    // Roll back via audit undo -> all 4 views revert immediately to "bypass" with zero stale cache
    const undoRes = await req(`/api/audit/${encodeURIComponent(auditId!)}/undo`, "POST", {});
    expect(undoRes.status).toBe(200);

    expect((await req("/api/settings")).json.defaultPermissionMode).toBe("bypass");
    expect(meta.safeSettings().defaultPermissionMode).toBe("bypass");
    const snapReverted = await req("/api/snapshot");
    expect((snapReverted.json.settings as { defaultPermissionMode?: string }).defaultPermissionMode).toBe("bypass");
    const threadReverted = (
      snapReverted.json.threads as Array<{ threadId: string; effectivePermissionMode?: string }>
    ).find((t) => t.threadId === threadId);
    expect(threadReverted?.effectivePermissionMode).toBe("bypass");
  }, 25000);

  it("6. P0-03, P1-04 & P2-03: real runtime consumers honor unified kbWriteMode/kbDir, synHubCodeMode, missedRunWindowMinutes, morningStaleDays, channelAutomation (incl. warp), and empty protectedKbDocs: []", async () => {
    const root = makeFixtureTempDir("syn-w4-p003-");
    const dataDir = path.join(root, "data");
    const kbDirA = path.join(root, "kb-a");
    const kbDirB = path.join(root, "kb-b");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(kbDirA, { recursive: true });
    fs.mkdirSync(kbDirB, { recursive: true });

    const machineId = "wsl-p003";
    fs.writeFileSync(
      path.join(dataDir, "machine.json"),
      JSON.stringify({ machineId, displayName: "WSL P003", hostname: "wsl-p003", osKind: "wsl" }),
      "utf8",
    );
    const settingsPath = path.join(dataDir, "settings.json");
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({ kbDir: kbDirA, kbWriteMode: "sync-publish", defaultPermissionMode: "ask" }, null, 2),
      "utf8",
    );
    const beforeSettingsRaw = fs.readFileSync(settingsPath, "utf8");

    const token = "w4-p003-token";
    const fx = await fixture({ authToken: token, dataDir, kbDir: kbDirA });
    const req = (pathname: string, method = "GET", body?: unknown) =>
      kernelHttpJson(fx.url, pathname, { method, token, body });

    expect(loadRuntimeSettings(dataDir).kbWriteMode).toBe("sync-publish");
    expect(resolveKbWriteMode(dataDir)).toBe("sync-publish");

    // (a) Switch kbWriteMode -> "read-only" and kbDir -> kbDirB via /api/settings (unified local, 0 dual-write)
    const roPatch = await req("/api/settings", "PATCH", { kbWriteMode: "read-only", kbDir: kbDirB });
    expect(roPatch.status).toBe(200);
    expect(fs.readFileSync(settingsPath, "utf8")).toBe(beforeSettingsRaw);
    expect(loadRuntimeSettings(dataDir).kbWriteMode).toBe("read-only");
    expect(resolveKbWriteMode(dataDir)).toBe("read-only");
    expect(loadRuntimeSettings(dataDir).kbDir).toBe(kbDirB);

    // KB write endpoint must reject writes when unified kbWriteMode === "read-only"
    const roWrite = await req("/api/kb/doc", "POST", {
      relPath: "只读拦截测试.md",
      content: "# Should fail\n",
    });
    expect(roWrite.status).toBe(403);

    // (b) Commit unified runtime settings: synHubCodeMode, missedRunWindowMinutes, morningStaleDays, channelAutomation, protectedKbDocs: []
    const cur = readCommittedUnifiedConfig(dataDir);
    commitUnifiedConfig(dataDir, {
      machineId,
      primaryWriterMachineId: machineId,
      primaryWriterOnline: true,
      callerRole: "main",
      input: {
        baseRev: cur.current!.currentRev,
        domains: {
          "roles-and-preferences": {
            ...cur.domains["roles-and-preferences"],
            preferences: {
              ...cur.domains["roles-and-preferences"].preferences,
              morningStaleDays: 9,
            },
          },
          permissions: {
            ...cur.domains.permissions,
            protectedKbDocs: [],
            channelAutomation: {
              warp: { automationAllowed: false, note: "explicitly disabled" },
              codex: { automationAllowed: false },
              devin: { automationAllowed: true, note: "explicitly enabled via unified policy" },
            },
          },
          "runtime-and-automation": {
            ...cur.domains["runtime-and-automation"],
            synHubCodeMode: {
              timeoutMs: 75_000,
              maxToolCalls: 40,
              maxOutputBytes: 131_072,
              maxConcurrentCalls: 6,
            },
            automation: {
              ...cur.domains["runtime-and-automation"].automation,
              missedRunWindowMinutes: 25,
            },
          },
        },
        summary: "Configure P1-04 & P2-03 runtime consumers",
      },
    });

    // synHubCodeMode consumed by loadGatewayRuntimeSettingsWithStatus
    const gwSettings = loadGatewayRuntimeSettingsWithStatus(dataDir);
    expect(gwSettings.ok).toBe(true);
    expect(gwSettings.settings.synHubCodeMode).toEqual({
      timeoutMs: 75_000,
      maxToolCalls: 40,
      maxOutputBytes: 131_072,
      maxConcurrentCalls: 6,
    });

    // morningStaleDays consumed by resolveStaleInventoryDays
    expect(resolveStaleInventoryDays(undefined, dataDir)).toBe(9);

    // channelAutomation consumed by automationAllowed (warp & devin treated uniformly by policy table)
    const entryStub = (id: string) => ({
      id,
      label: id,
      command: id,
      installed: true,
      automationAllowed: true,
      models: [],
      capabilities: { nativeCompact: false, mcp: false, loadSession: true, cancel: true },
    });
    expect(automationAllowed(entryStub("warp"), dataDir)).toBe(false);
    expect(automationAllowed(entryStub("codex"), dataDir)).toBe(false);
    expect(automationAllowed(entryStub("devin"), dataDir)).toBe(true);

    // Scheduler honors both channelAutomation (rejects warp, permits devin) and missedRunWindowMinutes=25
    const schedDir = makeTempDir("syn-w4-sched-");
    commitUnifiedConfig(schedDir, {
      machineId,
      primaryWriterMachineId: machineId,
      primaryWriterOnline: true,
      callerRole: "main",
      input: {
        baseRev: 0,
        domains: {
          permissions: {
            allowWrite: {},
            codeModeWriteExceptions: [],
            globalConfigWriteRoles: ["main"],
            rolePolicies: {},
            channelAutomation: {
              warp: { automationAllowed: false },
              devin: { automationAllowed: true },
            },
          },
          "runtime-and-automation": {
            projectTools: {},
            automation: { missedRunWindowMinutes: 25 },
            backup: {},
          },
        },
        summary: "Scheduler unified policy",
      },
    });
    const schedDb = new IndexDb(schedDir);
    onTestFinished(() => schedDb.sql.close());
    const schedProj = schedDb.createProject(machineId, "SchedProj", schedDir, false);
    const missedNotifications: Array<{ title: string; message: string }> = [];
    const enqueuedSlots: string[] = [];
    const scheduler = new Scheduler(schedDb, new EventBus(() => {}), {
      dataDir: schedDir,
      machineId,
      timezone: "UTC",
      lookupEntry: (id) => ({ automationAllowed: id !== "devin" }),
      enqueueSlot: (_s, slot) => enqueuedSlots.push(slot),
      startScheduledThread: async () => {
        throw new Error("should not execute");
      },
      isThreadActive: () => false,
      archiveThread: () => {},
      notify: (n) => missedNotifications.push({ title: n.title, message: n.message }),
    });
    onTestFinished(() => scheduler.dispose());

    expect(() =>
      scheduler.create({
        name: "Warp拒绝任务",
        projectId: schedProj.projectId,
        entryId: "warp",
        cron: "*/5 * * * *",
        prompt: "ping",
        enabled: true,
      }),
    ).toThrow(/未开放后台定时自动化/);

    const devinSched = scheduler.create({
      name: "Devin放行任务",
      projectId: schedProj.projectId,
      entryId: "devin",
      cron: "0 * * * *",
      prompt: "hourly check",
      enabled: true,
    });
    expect(devinSched.entryId).toBe("devin");

    // Seed last-scan at 10:00 UTC -> tick at 10:15 UTC (15m gap <= 25m window => NO missed_window)
    await scheduler.tick(new Date("2026-12-26T10:00:00.000Z"));
    missedNotifications.length = 0;
    await scheduler.tick(new Date("2026-12-26T10:15:00.000Z"));
    expect(missedNotifications).toHaveLength(0);

    // Tick at 11:30 UTC (75m gap > 25m window, spans 11:00 slot outside [11:05..11:30]) => missed_window_gt_25m
    await scheduler.tick(new Date("2026-12-26T11:30:00.000Z"));
    expect(missedNotifications.some((n) => n.message.includes("超出 25 分钟补跑窗口"))).toBe(true);

    // P2-03: Empty protectedKbDocs: [] explicitly permits direct write to "总览.md" (never falls back to default 2 docs)
    const rwPatch = await req("/api/settings", "PATCH", { kbWriteMode: "sync-publish", kbDir: kbDirA });
    expect(rwPatch.status).toBe(200);
    const directOverviewRes = await req("/api/kb/doc", "POST", {
      relPath: "总览.md",
      content: "# P2-03 空保护列表允许直写总览\n",
    });
    expect(directOverviewRes.status).toBe(200);
    expect(fs.readFileSync(path.join(kbDirA, "总览.md"), "utf8")).toContain("P2-03 空保护列表允许直写总览");
  }, 25000);

  it("7. P1-01/P1-02/P1-05/P1-06/P1-07: uninitialized offline secondary 503 + 0 legacy writes, local backfill preserving cliPaths, non-main 403 on /api/settings, MCP 404/failure zero-residue, and online secondary restoreAsync undo", async () => {
    // --- P1-01: Uninitialized dir (no CURRENT.json) on offline secondary rejects shared write with 503 & 0 legacy file modifications ---
    const uninitRoot = makeFixtureTempDir("syn-w4-p101-");
    const uninitDir = path.join(uninitRoot, "data");
    fs.mkdirSync(uninitDir, { recursive: true });
    fs.writeFileSync(
      path.join(uninitDir, "machine.json"),
      JSON.stringify({ machineId: "mac-uninit", displayName: "Mac Uninit", hostname: "mac-uninit", osKind: "mac" }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(uninitDir, "nodes.json"),
      JSON.stringify([
        { nodeId: "wsl-down", label: "WSL Down", baseUrl: "http://127.0.0.1:1", isLocal: false, token: "tok" },
      ]),
      "utf8",
    );
    const uninitSettingsPath = path.join(uninitDir, "settings.json");
    const uninitToolsPath = path.join(uninitDir, "modules", "project-tools", "config.json");
    const uninitOverridesPath = path.join(uninitDir, "account-gateway", "mcp", "overrides.json");
    fs.mkdirSync(path.dirname(uninitToolsPath), { recursive: true });
    fs.mkdirSync(path.dirname(uninitOverridesPath), { recursive: true });
    fs.writeFileSync(
      uninitSettingsPath,
      JSON.stringify({ machineRole: "secondary", defaultPermissionMode: "ask", theme: "light" }, null, 2),
      "utf8",
    );
    fs.writeFileSync(uninitToolsPath, JSON.stringify({ p1: { docRelPath: "TOOLS.md", roots: ["scripts"] } }), "utf8");
    fs.writeFileSync(uninitOverridesPath, JSON.stringify({ enabled: {}, allowWrite: {}, fields: {}, services: [] }), "utf8");

    const uninitToken = "p101-token";
    const uninitFx = await fixture({ authToken: uninitToken, dataDir: uninitDir });
    expect(isUnifiedConfigInitialized(uninitDir)).toBe(false);

    // Snapshot all 3 legacy files right before the rejected PATCH /api/settings (after kernel boot ops.remoteMachines sync)
    const snapUninitSettings = fs.readFileSync(uninitSettingsPath, "utf8");
    const snapUninitTools = fs.readFileSync(uninitToolsPath, "utf8");
    const snapUninitOverrides = fs.readFileSync(uninitOverridesPath, "utf8");

    const uninitSharedFail = await kernelHttpJson(uninitFx.url, "/api/settings", {
      method: "PATCH",
      token: uninitToken,
      body: { defaultPermissionMode: "bypass" },
    });
    expect(uninitSharedFail.status).toBe(503);
    expect(uninitSharedFail.json.code).toBe("PRIMARY_WRITER_OFFLINE");
    expect(isUnifiedConfigInitialized(uninitDir)).toBe(false);
    expect(fs.readFileSync(uninitSettingsPath, "utf8")).toBe(snapUninitSettings);
    expect(fs.readFileSync(uninitToolsPath, "utf8")).toBe(snapUninitTools);
    expect(fs.readFileSync(uninitOverridesPath, "utf8")).toBe(snapUninitOverrides);

    // --- P1-02: Secondary migrates local 14 keys; primary with existing cliPaths preserves cliPaths & existing values while backfilling missing keys ---
    const p102Dir = makeTempDir("syn-w4-p102-");
    const p102Kb = path.join(p102Dir, "kb");
    fs.mkdirSync(p102Kb, { recursive: true });
    fs.writeFileSync(
      path.join(p102Dir, "settings.json"),
      JSON.stringify({
        kbDir: p102Kb,
        kbWriteMode: "sync-publish",
        kbPublishRemote: "origin",
        theme: "dark",
        locale: "ja-JP",
        spotlightShortcut: "Ctrl+Space",
        spotlightEnabled: true,
        audioChimes: false,
        preventSleepWhileWorking: true,
        notifications: { desktop: true, onComplete: false, onApproval: true, onError: true },
        claudeOfficialStopped: true,
        gatewayPrimaryUrl: "http://127.0.0.1:3460",
        gatewayRole: "primary",
        gatewayFallbackTimeoutMs: 5000,
      }),
      "utf8",
    );
    // Secondary run skips shared rev=1, backfills all 14 local items for mac-sec
    const p102Sec = await ensureUnifiedConfigMigrated(p102Dir, {
      machineId: "mac-sec",
      primaryWriterMachineId: "wsl-main",
    });
    expect(p102Sec).toEqual({ migrated: false, skippedReason: "not-primary-writer" });
    expect(isUnifiedConfigInitialized(p102Dir)).toBe(false);
    const p102SecLocal = readUnifiedConfigLocal(p102Dir, "mac-sec");
    expect(p102SecLocal).toBeTruthy();
    for (const key of UNIFIED_CONFIG_LOCAL_SETTINGS_KEYS) {
      expect(p102SecLocal![key], `secondary backfilled local.${key}`).toBeDefined();
    }

    // Primary already has CURRENT.json + existing cliPaths + theme="light" -> backfill preserves both & fills missing locale/audioChimes
    commitUnifiedConfig(p102Dir, {
      machineId: "wsl-main",
      primaryWriterMachineId: "wsl-main",
      primaryWriterOnline: true,
      callerRole: "main",
      input: { baseRev: 0, summary: "Pre-existing rev 1" },
    });
    updateUnifiedConfigLocal(p102Dir, "wsl-main", {
      cliPaths: { claude: "/custom/bin/claude" },
      theme: "light",
    });
    const p102Primary = await ensureUnifiedConfigMigrated(p102Dir, {
      machineId: "wsl-main",
      primaryWriterMachineId: "wsl-main",
    });
    expect(p102Primary).toEqual({ migrated: false, alreadyInitialized: true });
    const p102PrimaryLocal = readUnifiedConfigLocal(p102Dir, "wsl-main")!;
    expect(p102PrimaryLocal.cliPaths).toEqual({ claude: "/custom/bin/claude" });
    expect(p102PrimaryLocal.theme).toBe("light");
    expect(p102PrimaryLocal.locale).toBe("ja-JP");
    expect(p102PrimaryLocal.audioChimes).toBe(false);

    // --- P1-05, P1-06 & P1-07: Real online Primary + Secondary Kernel pair ---
    // Restore real Node loopback HTTP for server-to-server fetch inside happy-dom test environment
    vi.stubGlobal("fetch", nodeLoopbackFetch);
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const primaryRoot = makeFixtureTempDir("syn-w4-p107-primary-");
    const primaryDir = path.join(primaryRoot, "data");
    fs.mkdirSync(primaryDir, { recursive: true });
    const primaryMachine = {
      machineId: "wsl-online-primary",
      displayName: "Primary WSL",
      hostname: "wsl-primary",
      osKind: "wsl" as const,
    };
    fs.writeFileSync(path.join(primaryDir, "machine.json"), JSON.stringify(primaryMachine), "utf8");
    fs.writeFileSync(
      path.join(primaryDir, "settings.json"),
      JSON.stringify({ defaultPermissionMode: "ask", theme: "light" }, null, 2),
      "utf8",
    );

    const primaryGateway = new GatewayService({
      dataDir: primaryDir,
      magpieConfigDir: primaryRoot,
      lennyDir: primaryRoot,
      ownGatewayUrl: "http://127.0.0.1:1",
      ownMcpUrl: "http://127.0.0.1:1",
      machine: primaryMachine,
      execFileImpl: async () => {
        throw new Error("no gateway process");
      },
      claudeStatusProvider: () => ({ loggedIn: false }),
    });
    primaryGateway.modelCatalog = async () => null;
    const mockNotion: GatewayMcpConnection = {
      id: "notion",
      name: "Notion",
      transport: "http",
      enabled: true,
      allowWrite: true,
      url: "https://mcp.notion.example.test/mcp",
      status: "connected",
      authenticated: true,
      toolCount: 2,
    };
    (primaryGateway as unknown as { listMcpConnections: () => Promise<GatewayMcpConnection[]> }).listMcpConnections =
      async () => [mockNotion];
    (primaryGateway as unknown as { updateMcpService: () => Promise<never> }).updateMcpService = async () => {
      throw Object.assign(new Error("Simulated gateway updateMcpService failure"), { status: 502 });
    };

    const primaryToken = "p107-primary-token";
    const primaryFx = await fixture({ authToken: primaryToken, dataDir: primaryDir, gatewayService: primaryGateway });

    // P1-05: Non-main roles (subagent/schedule/room) rejected 403 on legacy PATCH /api/settings
    for (const forbiddenRole of ["subagent", "schedule", "room"] as const) {
      const forbiddenRes = await kernelHttpJson(primaryFx.url, "/api/settings", {
        method: "PATCH",
        token: primaryToken,
        headers: { "x-syn-caller-role": forbiddenRole },
        body: { defaultPermissionMode: "bypass" },
      });
      expect(forbiddenRes.status, `PATCH /api/settings must 403 for ${forbiddenRole}`).toBe(403);
      expect(forbiddenRes.json.code).toBe("CONFIG_WRITE_ROLE_FORBIDDEN");
    }

    // P1-06: PATCH /api/mcp/gateway/:serviceId with non-existent service (404) & failing mixed update -> zero rev/allowWrite residue
    const revBeforeMcp = readCommittedUnifiedConfig(primaryDir).current!.currentRev;
    const missingSvcRes = await kernelHttpJson(primaryFx.url, "/api/mcp/gateway/nonexistent-svc", {
      method: "PATCH",
      token: primaryToken,
      body: { allowWrite: true },
    });
    expect(missingSvcRes.status).toBe(404);
    expect(readCommittedUnifiedConfig(primaryDir).current?.currentRev).toBe(revBeforeMcp);
    expect(readCommittedUnifiedConfig(primaryDir).domains.permissions.allowWrite["nonexistent-svc"]).toBeUndefined();

    // Seed notion allowWrite: true first, then trigger failing mixed patch { allowWrite: false, enabled: false }
    const seedNotion = await kernelHttpJson(primaryFx.url, "/api/mcp/gateway/notion", {
      method: "PATCH",
      token: primaryToken,
      body: { allowWrite: true },
    });
    expect(seedNotion.status).toBe(200);
    const revAfterSeed = readCommittedUnifiedConfig(primaryDir).current!.currentRev;

    const mixedFailRes = await kernelHttpJson(primaryFx.url, "/api/mcp/gateway/notion", {
      method: "PATCH",
      token: primaryToken,
      body: { allowWrite: false, enabled: false },
    });
    expect(mixedFailRes.status).toBeGreaterThanOrEqual(500);
    expect(readCommittedUnifiedConfig(primaryDir).current?.currentRev).toBe(revAfterSeed);
    expect(readCommittedUnifiedConfig(primaryDir).domains.permissions.allowWrite.notion).toBe(true);

    // P1-07: Online secondary modifies shared setting via /api/settings, then undoes via /api/audit/:id/undo (restoreAsync)
    const secRoot = makeFixtureTempDir("syn-w4-p107-sec-");
    const secDir = path.join(secRoot, "data");
    fs.mkdirSync(secDir, { recursive: true });
    fs.writeFileSync(
      path.join(secDir, "machine.json"),
      JSON.stringify({ machineId: "mac-online-sec", displayName: "Online Mac", hostname: "mac-sec", osKind: "mac" }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(secDir, "settings.json"),
      JSON.stringify({ machineRole: "secondary", theme: "light" }, null, 2),
      "utf8",
    );
    const secToken = "p107-sec-token";
    fs.writeFileSync(
      path.join(secDir, "nodes.json"),
      JSON.stringify([
        {
          nodeId: "local",
          label: "Online Mac",
          baseUrl: "http://127.0.0.1:18940",
          isLocal: true,
          token: secToken,
        },
        {
          nodeId: "wsl-online-primary",
          label: "Primary WSL",
          baseUrl: primaryFx.url,
          isLocal: false,
          token: primaryToken,
        },
      ]),
      "utf8",
    );

    const secFx = await fixture({ authToken: secToken, dataDir: secDir });
    fs.writeFileSync(
      path.join(secDir, "nodes.json"),
      JSON.stringify([
        {
          nodeId: "local",
          label: "Online Mac",
          baseUrl: secFx.url,
          isLocal: true,
          token: secToken,
        },
        {
          nodeId: "wsl-online-primary",
          label: "Primary WSL",
          baseUrl: primaryFx.url,
          isLocal: false,
          token: primaryToken,
        },
      ]),
      "utf8",
    );

    // Pull initial primary snapshot onto secondary by querying unified-config, then mutate shared setting from secondary
    const secPull = await kernelHttpJson(secFx.url, "/api/settings/unified-config", { token: secToken });
    expect(secPull.status).toBe(200);
    expect(secPull.json.primaryWriterOnline).toBe(true);

    const secPatch = await kernelHttpJson(secFx.url, "/api/settings", {
      method: "PATCH",
      token: secToken,
      body: { defaultPermissionMode: "auto" },
    });
    expect(secPatch.status).toBe(200);
    const secAuditId = (secPatch.json.receipt as { auditId?: string } | undefined)?.auditId;
    expect(secAuditId).toBeTruthy();
    expect(readCommittedUnifiedConfig(primaryDir).domains["roles-and-preferences"].defaultPermissionMode).toBe("auto");
    expect(readCommittedUnifiedConfig(secDir).domains["roles-and-preferences"].defaultPermissionMode).toBe("auto");

    // Audit undo on online secondary triggers restoreAsync -> forwards rollback to primary & restores both to "ask"
    const secUndo = await kernelHttpJson(secFx.url, `/api/audit/${encodeURIComponent(secAuditId!)}/undo`, {
      method: "POST",
      token: secToken,
      body: {},
    });
    expect(secUndo.status).toBe(200);
    expect(readCommittedUnifiedConfig(primaryDir).domains["roles-and-preferences"].defaultPermissionMode).toBe("ask");
    expect(readCommittedUnifiedConfig(secDir).domains["roles-and-preferences"].defaultPermissionMode).toBe("ask");
    expect((await kernelHttpJson(secFx.url, "/api/settings", { token: secToken })).json.defaultPermissionMode).toBe("ask");
  }, 30000);

  it("8. R2 P0-01 & P0-02: unmirrored secondary local config takes immediate effect across all 3 readers, and dual online non-WSL nodes deterministically elect the single lexicographically smallest primary writer", async () => {
    // --- R2 P0-01: Offline secondary with NO CURRENT.json writes local/<machineId>.json ---
    const secRoot = makeTempDir("syn-w4-r2-p001-");
    const legacyKb = path.join(secRoot, "kb-legacy");
    const localKb = path.join(secRoot, "kb-local-override");
    fs.mkdirSync(legacyKb, { recursive: true });
    fs.mkdirSync(localKb, { recursive: true });

    const secMachineId = "mac-unmirrored-sec";
    fs.writeFileSync(
      path.join(secRoot, "machine.json"),
      JSON.stringify({ machineId: secMachineId, displayName: "Mac Unmirrored", hostname: "mac-unmirrored", osKind: "mac" }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(secRoot, "settings.json"),
      JSON.stringify({ kbDir: legacyKb, kbWriteMode: "sync-publish", theme: "light", locale: "zh-CN" }, null, 2),
      "utf8",
    );

    // Warm ConversationMeta cache BEFORE writing local/<machineId>.json
    const meta = new ConversationMeta(secRoot);
    expect(meta.safeSettings()).toMatchObject({
      kbDir: legacyKb,
      kbWriteMode: "sync-publish",
      theme: "light",
    });

    // Write local override while CURRENT.json STILL does not exist
    updateUnifiedConfigLocal(secRoot, secMachineId, {
      kbWriteMode: "read-only",
      kbDir: localKb,
      theme: "dark",
    });
    expect(isUnifiedConfigInitialized(secRoot)).toBe(false);

    // All 3 runtime readers must immediately observe local/<machineId>.json rather than stale settings.json
    expect(loadRuntimeSettings(secRoot)).toMatchObject({
      kbWriteMode: "read-only",
      kbDir: localKb,
    });
    expect(resolveKbWriteMode(secRoot)).toBe("read-only");
    const gwRes = loadGatewayRuntimeSettingsWithStatus(secRoot);
    expect(gwRes.ok).toBe(true);
    expect(gwRes.settings).toMatchObject({
      kbWriteMode: "read-only",
      kbDir: localKb,
    });
    expect(meta.safeSettings()).toMatchObject({
      kbWriteMode: "read-only",
      kbDir: localKb,
      theme: "dark",
    });

    // --- R2 P0-02: Dual online non-WSL nodes (mac-node-a vs linux-node-b) with NO machineRole ---
    const macDir = makeTempDir("syn-w4-r2-p002-mac-");
    const linuxDir = makeTempDir("syn-w4-r2-p002-linux-");
    const uninitCommitted = readCommittedUnifiedConfig(macDir);
    expect(uninitCommitted.initialized).toBe(false);

    const macCtx = {
      dir: macDir,
      machine: {
        machineId: "mac-node-a",
        displayName: "Mac Node A",
        hostname: "mac-a",
        osKind: "macos" as unknown as "mac",
      },
      nodeConfigs: () => [
        { nodeId: "local", label: "Mac Node A", baseUrl: "http://127.0.0.1:3001", isLocal: true, token: "t-a" },
        { nodeId: "linux-node-b", label: "Linux Node B", baseUrl: "http://127.0.0.1:3002", isLocal: false, token: "t-b" },
      ],
      nodeStatus: async () => ({
        localNodeId: "local",
        source: "probe",
        cachedAt: undefined,
        nodes: [
          {
            nodeId: "local",
            label: "Mac Node A",
            baseUrl: "http://127.0.0.1:3001",
            isLocal: true,
            online: true,
            version: "0.3.17",
            machineId: "mac-node-a",
            osKind: "macos" as unknown as "mac",
            cachedAt: undefined,
          },
          {
            nodeId: "linux-node-b",
            label: "Linux Node B",
            baseUrl: "http://127.0.0.1:3002",
            isLocal: false,
            online: true,
            version: "0.3.17",
            machineId: "linux-node-b",
            osKind: "linux" as const,
            cachedAt: undefined,
          },
        ],
      }),
      lastNodeStatus: [],
    };

    const linuxCtx = {
      dir: linuxDir,
      machine: {
        machineId: "linux-node-b",
        displayName: "Linux Node B",
        hostname: "linux-b",
        osKind: "linux" as const,
      },
      nodeConfigs: () => [
        { nodeId: "local", label: "Linux Node B", baseUrl: "http://127.0.0.1:3002", isLocal: true, token: "t-b" },
        { nodeId: "mac-node-a", label: "Mac Node A", baseUrl: "http://127.0.0.1:3001", isLocal: false, token: "t-a" },
      ],
      nodeStatus: async () => ({
        localNodeId: "local",
        source: "probe",
        cachedAt: undefined,
        nodes: [
          {
            nodeId: "local",
            label: "Linux Node B",
            baseUrl: "http://127.0.0.1:3002",
            isLocal: true,
            online: true,
            version: "0.3.17",
            machineId: "linux-node-b",
            osKind: "linux" as const,
            cachedAt: undefined,
          },
          {
            nodeId: "mac-node-a",
            label: "Mac Node A",
            baseUrl: "http://127.0.0.1:3001",
            isLocal: false,
            online: true,
            version: "0.3.17",
            machineId: "mac-node-a",
            osKind: "macos" as unknown as "mac",
            cachedAt: undefined,
          },
        ],
      }),
      lastNodeStatus: [],
    };

    const macState = await resolveUnifiedConfigWriterState(
      macCtx as unknown as UnifiedConfigWriterContext,
      uninitCommitted,
      true,
    );
    const linuxState = await resolveUnifiedConfigWriterState(
      linuxCtx as unknown as UnifiedConfigWriterContext,
      uninitCommitted,
      true,
    );

    // [旧预期：多非 WSL 在线节点按字典序裂脑选主统一选 linux-node-b → 新预期：已拆掉多非 WSL 裂脑选主重壳，无 WSL 对端且无 machineRole/显式主写机时各自回退本机；若对端存在 WSL 节点则仍统一指向 WSL → 依据：第 1 批纠偏重构（unifiedConfigRoutes.ts）]
    expect(macState.primaryWriterMachineId).toBe("mac-node-a");
    expect(macState.isPrimaryWriter).toBe(true);
    expect(macState.primaryWriterOnline).toBe(true);

    expect(linuxState.primaryWriterMachineId).toBe("linux-node-b");
    expect(linuxState.isPrimaryWriter).toBe(true);
    expect(linuxState.primaryWriterOnline).toBe(true);
  });

  it("9. R2 P1-01, P1-02 & P1-03: MCP mixed PATCH preflights role/offline before gateway mutation (0 calls), uninitialized MCP enabled/url/description syncs into Domain 1, and config-restore undo enforces real callerRole", async () => {
    const makeSpyGateway = (
      root: string,
      dataDir: string,
      machine: { machineId: string; displayName: string; hostname: string; osKind: "wsl" | "mac" },
    ) => {
      const gw = new GatewayService({
        dataDir,
        magpieConfigDir: root,
        lennyDir: root,
        ownGatewayUrl: "http://127.0.0.1:1",
        ownMcpUrl: "http://127.0.0.1:1",
        machine,
        execFileImpl: async () => {
          throw new Error("no gateway process");
        },
        claudeStatusProvider: () => ({ loggedIn: false }),
      });
      gw.modelCatalog = async () => null;
      const baseNotion: GatewayMcpConnection = {
        id: "notion",
        name: "Notion",
        description: "Initial Notion",
        transport: "http",
        enabled: true,
        allowWrite: true,
        url: "https://mcp.example.com/v1",
        status: "connected",
        authenticated: true,
        toolCount: 4,
      };
      const updateSpy = vi.fn(async (_serviceId: string, patch: Record<string, unknown>) => ({
        ...baseNotion,
        ...(typeof patch.enabled === "boolean" ? { enabled: patch.enabled } : {}),
        ...(typeof patch.url === "string" ? { url: patch.url } : {}),
        ...(typeof patch.description === "string" ? { description: patch.description } : {}),
      }));
      (gw as unknown as { listMcpConnections: () => Promise<GatewayMcpConnection[]> }).listMcpConnections = async () => [
        baseNotion,
      ];
      (gw as unknown as { updateMcpService: typeof updateSpy }).updateMcpService = updateSpy;
      return { gw, updateSpy };
    };

    // --- R2 P1-01a: Offline secondary mixed PATCH { enabled: false, allowWrite: true } -> 503 & updateMcpService called 0 times ---
    const offRoot = makeFixtureTempDir("syn-w4-r2-p101-off-");
    const offDir = path.join(offRoot, "data");
    fs.mkdirSync(offDir, { recursive: true });
    const offMachine = { machineId: "mac-off-p101", displayName: "Mac Off", hostname: "mac-off", osKind: "mac" as const };
    fs.writeFileSync(path.join(offDir, "machine.json"), JSON.stringify(offMachine), "utf8");
    fs.writeFileSync(path.join(offDir, "settings.json"), JSON.stringify({ machineRole: "secondary" }), "utf8");
    fs.writeFileSync(
      path.join(offDir, "nodes.json"),
      JSON.stringify([
        { nodeId: "wsl-down", label: "WSL Down", baseUrl: "http://127.0.0.1:1", isLocal: false, token: "tok" },
      ]),
      "utf8",
    );
    const { gw: offGw, updateSpy: offSpy } = makeSpyGateway(offRoot, offDir, offMachine);
    const offToken = "r2-p101-off-token";
    const offFx = await fixture({ authToken: offToken, dataDir: offDir, gatewayService: offGw });

    const offMixedRes = await kernelHttpJson(offFx.url, "/api/mcp/gateway/notion", {
      method: "PATCH",
      token: offToken,
      body: { enabled: false, allowWrite: true },
    });
    expect(offMixedRes.status).toBe(503);
    expect(offMixedRes.json.code).toBe("PRIMARY_WRITER_OFFLINE");
    expect(offSpy).toHaveBeenCalledTimes(0);

    // --- R2 P1-01b & P1-02 & P1-03: Primary Kernel starting with NO CURRENT.json ---
    const priRoot = makeFixtureTempDir("syn-w4-r2-p102-pri-");
    const priDir = path.join(priRoot, "data");
    fs.mkdirSync(priDir, { recursive: true });
    const priMachine = { machineId: "wsl-pri-r2", displayName: "WSL Pri", hostname: "wsl-pri", osKind: "wsl" as const };
    fs.writeFileSync(path.join(priDir, "machine.json"), JSON.stringify(priMachine), "utf8");
    const { gw: priGw, updateSpy: priSpy } = makeSpyGateway(priRoot, priDir, priMachine);
    const priToken = "r2-pri-token";
    const priFx = await fixture({ authToken: priToken, dataDir: priDir, gatewayService: priGw });

    // Confirm brand-new primary starts WITHOUT CURRENT.json
    expect(isUnifiedConfigInitialized(priDir)).toBe(false);

    // R2 P1-01b: Non-main caller ("subagent") mixed PATCH -> 403 & updateMcpService called 0 times
    const roleMixedRes = await kernelHttpJson(priFx.url, "/api/mcp/gateway/notion", {
      method: "PATCH",
      token: priToken,
      headers: { "x-syn-caller-role": "subagent" },
      body: { enabled: false, allowWrite: true },
    });
    expect(roleMixedRes).toMatchObject({
      status: 403,
      json: { code: "CONFIG_WRITE_ROLE_FORBIDDEN" },
    });
    expect(priSpy).toHaveBeenCalledTimes(0);
    expect(isUnifiedConfigInitialized(priDir)).toBe(false);

    // R2 P1-02: Without CURRENT.json, PATCH { enabled: false, url, description } (NO allowWrite) syncs all 3 into Domain 1
    const dom1SyncRes = await kernelHttpJson(priFx.url, "/api/mcp/gateway/notion", {
      method: "PATCH",
      token: priToken,
      body: {
        enabled: false,
        url: "https://mcp.example.com/v2",
        description: "Updated MCP",
      },
    });
    expect(dom1SyncRes.status).toBe(200);
    expect(priSpy).toHaveBeenCalledTimes(1);
    expect(isUnifiedConfigInitialized(priDir)).toBe(true);
    expect(readCommittedUnifiedConfig(priDir).domains["entries-and-connections"].mcpConnections.notion).toMatchObject({
      id: "notion",
      enabled: false,
      transport: "http",
      url: "https://mcp.example.com/v2",
      description: "Updated MCP",
    });

    // R2 P1-03: config-restore audit undo enforces real callerRole (subagent -> 403 CONFIG_WRITE_ROLE_FORBIDDEN; main -> 200)
    const setPatch = await kernelHttpJson(priFx.url, "/api/settings", {
      method: "PATCH",
      token: priToken,
      body: { defaultPermissionMode: "bypass" },
    });
    expect(setPatch.status).toBe(200);
    const auditId = (setPatch.json.receipt as { auditId?: string } | undefined)?.auditId;
    expect(auditId).toBeTruthy();
    expect(readCommittedUnifiedConfig(priDir).domains["roles-and-preferences"].defaultPermissionMode).toBe("bypass");

    const subagentUndo = await kernelHttpJson(priFx.url, `/api/audit/${encodeURIComponent(auditId!)}/undo`, {
      method: "POST",
      token: priToken,
      headers: { "x-syn-caller-role": "subagent" },
      body: {},
    });
    expect(subagentUndo.status).toBe(403);
    expect(subagentUndo.json.code).toBe("CONFIG_WRITE_ROLE_FORBIDDEN");
    expect(readCommittedUnifiedConfig(priDir).domains["roles-and-preferences"].defaultPermissionMode).toBe("bypass");

    const mainUndo = await kernelHttpJson(priFx.url, `/api/audit/${encodeURIComponent(auditId!)}/undo`, {
      method: "POST",
      token: priToken,
      headers: { "x-syn-caller-role": "main" },
      body: {},
    });
    expect(mainUndo.status).toBe(200);
    expect(readCommittedUnifiedConfig(priDir).domains["roles-and-preferences"].defaultPermissionMode).not.toBe("bypass");
  }, 30000);
});
