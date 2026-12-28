import { execFile as execFileCb, spawn } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import {
  AccountVault,
  InvalidGrantError,
  StaleAuthWriteError,
  TransientRenewalError,
} from "../src/account-gateway/accountVault";
import {
  AGY_NATIVE_REFRESH_NOTE,
  AgyNativeRefreshFileSchema,
  agyNativeRefreshPath,
  computeAgyGrantFingerprint,
  readAgyNativeRefreshState,
  prepareManagedAgyHome,
  reclaimAgyInvalidGrantOnce,
  safeAgyHomeSegment,
  setAgyNativeRefreshGlobalEnabled,
} from "../src/account-gateway/agyNativeRefresh";
import { NativeAdapters } from "../src/account-gateway/nativeAdapters";
import { startGateway } from "../src/account-gateway/server";
import { runIncrementalBackup } from "../src/kernel/backup";
import { runDoctorChecks } from "../src/kernel/doctor";
import { OwnGatewayBackend } from "../src/kernel/gateway/ownGatewayBackend";
import { updateSelector } from "../src/infra/gateway/selector";
import { accountHealth } from "../src/renderer/features/usage/AccountManagerPanel";
import type { MigrationContext } from "../src/shared/migrations";
import { prepareAgyMigration, finishAgyMigration, preflightAgyMigration, detectAgyMigration } from "../scripts/switch-lenny-native-patches.mjs";
import {
  loadRenewalOwnershipPolicy,
  RenewalOwnershipPolicy,
  setAccountRenewalOwner,
} from "../src/shared/renewalOwnership";
import { AGY_MIGRATION_FILES } from "../scripts/switch-lenny-native-patches.mjs";
import { writeAgyLauncherTree } from "./fixtures/v025/agyLauncherFixtures";

const execFileAsync = promisify(execFileCb);
async function runPython(args: string[], env: NodeJS.ProcessEnv) {
  try {
    const { stdout, stderr } = await execFileAsync("python3", args, { env, encoding: "utf8", timeout: 15_000 });
    return { status: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string; message?: string };
    return { status: typeof e.code === "number" ? e.code : 1, stdout: e.stdout ?? "", stderr: e.stderr ?? e.message ?? "" };
  }
}

function controlledChildEnv(root: string, overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const home = path.join(root, "child-home");
  for (const dir of [
    home,
    path.join(root, "xdg-config"),
    path.join(root, "xdg-cache"),
    path.join(root, "xdg-data"),
    path.join(root, "xdg-state"),
    path.join(root, "python-cache"),
  ]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Child processes receive an explicit whitelist rather than ...process.env.
  // In particular every AGY/Lenny/router/backup path is pinned inside `root`,
  // so a polluted developer shell can never redirect writes to the host.
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    HOME: home,
    XDG_CONFIG_HOME: path.join(root, "xdg-config"),
    XDG_CACHE_HOME: path.join(root, "xdg-cache"),
    XDG_DATA_HOME: path.join(root, "xdg-data"),
    XDG_STATE_HOME: path.join(root, "xdg-state"),
    PYTHONDONTWRITEBYTECODE: "1",
    PYTHONNOUSERSITE: "1",
    PYTHONPYCACHEPREFIX: path.join(root, "python-cache"),
    AGY_PORACODE_DIR: path.join(root, "agy-poracode"),
    AGY_HOMES_DIR: path.join(root, "agy-homes"),
    AGY_ROUTER_STATE_PATH: path.join(root, "agy-router-state.json"),
    AGY_ROUTER_CONFIG_PATH: path.join(root, "agy-router-config.json"),
    AGY_ROUTER_EVENTS_PATH: path.join(root, "agy-router-events.jsonl"),
    LENNY_HOME: path.join(root, "lenny-home"),
    SYN_LENNY_HOME: path.join(root, "lenny-home"),
    SYN_BACKUP_DIR: path.join(root, "backup"),
    ...overrides,
  };
}

const sha256File = (file: string) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const jwt = (expSec: number) =>
  "e30." + Buffer.from(JSON.stringify({ exp: expSec })).toString("base64url") + ".synthetic-sig";

function collectAllFiles(dir: string): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectAllFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function initMinimalKernelDb(dataDir: string) {
  const db = new DatabaseSync(path.join(dataDir, "kernel.sqlite"));
  try {
    db.exec("PRAGMA user_version = 1;");
    for (const table of [
      "projects",
      "threads",
      "idempotency_requests",
      "touched_files",
      "schedules",
      "toolbox_items",
      "bots",
      "notifications",
    ]) {
      db.exec(`CREATE TABLE IF NOT EXISTS ${table} (id TEXT PRIMARY KEY);`);
    }
  } finally {
    db.close();
  }
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("v0.2.5 A3 (WP-3 + K-1 + N-1 + N-5 + N-6 + N-7 + D-3)", () => {
  it("Constraint 1 & 2: preserves Codex short read-only leases, enforces AGY D-3 disable/hold/pool/delete/applyRoster without killing in-flight turns, and leaks 0 refresh_token sentinels", async () => {
    vi.stubEnv("SYN_SECRET_STORE", "file");
    const root = fs.mkdtempSync(path.join(tmpdir(), "syn-v025-a3-c12-"));
    onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));

    const dataDir = path.join(root, "data");
    const stateDir = path.join(dataDir, "account-gateway");
    const configHome = path.join(root, "config");
    const lennyHome = path.join(root, "lenny");
    const agyHomesDir = path.join(configHome, "official-agy", "homes");
    const backupDest = path.join(root, "syn-backup");
    const lennyBackupRoot = path.join(root, "lenny-backup");
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(dataDir, "logs"), { recursive: true, mode: 0o700 });
    fs.mkdirSync(configHome, { recursive: true, mode: 0o700 });
    fs.mkdirSync(lennyHome, { recursive: true, mode: 0o700 });
    initMinimalKernelDb(dataDir);

    writeAgyLauncherTree(lennyHome, "v024");
    const migCtx: MigrationContext = {
      home: path.join(root, "user-home"),
      lennyRoot: lennyHome,
      dataDir,
      backupRoot: lennyBackupRoot,
      platform: process.platform,
    };
    const migReceipts = await prepareAgyMigration(migCtx.lennyRoot, migCtx.backupRoot);
    await finishAgyMigration(migCtx.lennyRoot, migCtx.backupRoot, migReceipts, false);

    // Distinct synthetic sentinels — must NEVER appear outside encrypted vault.json and managed AGY home token files!
    const agyAlphaRefresh = "SYN_SENTINEL_RT_AGY_ALPHA_9f8e7d6c5b4a3210";
    const agyAlphaAccess = "SYN_SENTINEL_AT_AGY_ALPHA_0123456789abcdef";
    const agyBetaRefresh = "SYN_SENTINEL_RT_AGY_BETA_1a2b3c4d5e6f7788";
    const agyBetaAccess = "SYN_SENTINEL_AT_AGY_BETA_fedcba9876543210";
    const codexRefresh = "SYN_SENTINEL_RT_CODEX_7c8d9e0f1a2b3344";
    const codexExp = Math.floor(Date.now() / 1000) + 3600;
    const codexAccess = jwt(codexExp);

    const alphaEmail = "agy-alpha@example.test";
    const betaEmail = "agy-beta@example.test";
    const codexEmail = "codex-one@example.test";

    const probeCapturedTokens: string[] = [];
    const probeBin = path.join(root, "mock-agy-probe.py");
    fs.writeFileSync(
      probeBin,
      `#!/usr/bin/env python3
import json, os
from pathlib import Path
tok_file = Path(os.environ['HOME']) / '.gemini/antigravity-cli/antigravity-oauth-token'
if tok_file.exists():
    Path(${JSON.stringify(path.join(root, "probe-seen.txt"))}).write_text(tok_file.read_text(encoding='utf-8'), encoding='utf-8')
print(json.dumps({
    "status": "SUCCESS",
    "usage": {"total_tokens": 0},
    "command": {"name": "usage", "data": {"groups": [{"name": "Gemini", "buckets": [{"id": "gemini-5h", "window": "5h", "remaining_fraction": 0.8}]}]}}
}))
`,
      { mode: 0o755 },
    );

    const logLines: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("wham/usage")) {
        return Response.json({
          plan_type: "pro",
          rate_limit: { primary_window: { limit_window_seconds: 18000, used_percent: 20 } },
        });
      }
      if (url.includes("fetchAvailableModels")) {
        return Response.json({
          planType: "pro",
          models: { "models/gemini-4-carbon": { quotaInfo: { remainingFraction: 0.85 } } },
        });
      }
      return new Response("unexpected upstream call: " + url, { status: 500 });
    };

    const seedVault = new AccountVault({ dataDir, stateDir });
    const futureMs = Date.now() + 3600_000;
    seedVault.upsert(
      { provider: "antigravity", accountId: alphaEmail, on: true, preferred: true, plan: "pro" },
      { access: agyAlphaAccess, refresh: agyAlphaRefresh, expires: futureMs, project: "proj-alpha" },
    );
    seedVault.upsert(
      { provider: "antigravity", accountId: betaEmail, on: true, plan: "pro" },
      { access: agyBetaAccess, refresh: agyBetaRefresh, expires: futureMs, project: "proj-beta" },
    );
    seedVault.upsert(
      { provider: "codex", accountId: codexEmail, on: true, preferred: true, plan: "pro" },
      {
        tokens: {
          access_token: codexAccess,
          refresh_token: codexRefresh,
          id_token: "synthetic-codex-id-token",
          account_id: "org-codex-synthetic",
        },
        expires: codexExp * 1000,
        last_refresh: new Date().toISOString(),
      },
    );
    for (const [provider, accountId] of [
      ["antigravity", alphaEmail],
      ["antigravity", betaEmail],
      ["codex", codexEmail],
    ] as const) {
      setAccountRenewalOwner(dataDir, { provider, accountId, owner: "syn-gateway" });
    }

    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      mcpPort: 0,
      dataDir,
      stateDir,
      configHome,
      lennyHome,
      refreshMs: 0,
      fetch: mockFetch,
      redeemAccountDelete: async () => ({ ok: true }),
      onLog: (level, msg) => logLines.push(`${level}:${msg}`),
      nativeEnv: {
        AGY_HOMES_DIR: agyHomesDir,
        SYN_AGY_CLI_BIN: probeBin,
        SYN_AGY_OAUTH_CLIENT_ID: "synthetic-client-id",
        SYN_AGY_OAUTH_CLIENT_SECRET: "GOCSPX-syntheticClientSecret00",
        SYN_CODEX_USAGE_URL: "http://127.0.0.1/wham/usage",
        SYN_AGY_QUOTA_URL: "http://127.0.0.1/v1internal:fetchAvailableModels",
      },
    });
    onTestFinished(() => gw.close());
    const baseUrl = `http://127.0.0.1:${gw.port}`;

    // 1. Codex strictly keeps unilateral gateway rotation + short read-only lease (<=900s, 0 refresh_token)
    const codexLongLease = await fetch(`${baseUrl}/api/leases`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "codex", accountId: codexEmail, requester: "codex-cli", ttlSec: 3600 }),
    });
    expect(codexLongLease.status).toBe(400);

    const codexPrepareAttempt = await fetch(`${baseUrl}/api/native/agy/prepare-home`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "codex", accountId: codexEmail }),
    });
    expect(codexPrepareAttempt.status).toBe(403);

    // Reject browser-originated requests on /api/native/agy/prepare-home
    const csrfAttempt = await fetch(`${baseUrl}/api/native/agy/prepare-home`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Origin: `http://127.0.0.1:${gw.port}`,
      },
      body: JSON.stringify({ provider: "antigravity", accountId: alphaEmail }),
    });
    expect(csrfAttempt.status).toBe(403);

    const codexLeaseRes = await fetch(`${baseUrl}/api/leases`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "codex", accountId: codexEmail, requester: "codex-cli", ttlSec: 900 }),
    });
    expect(codexLeaseRes.status).toBe(201);
    const codexLeaseText = await codexLeaseRes.text();
    expect(codexLeaseText).not.toContain(codexRefresh);
    expect(JSON.parse(codexLeaseText)).toMatchObject({
      provider: "codex",
      accountId: codexEmail,
      ttlSec: 900,
      renewable: false,
      access: codexAccess,
    });

    // 2. Initialize both AGY managed homes via loopback POST /api/native/agy/prepare-home
    const prepAlphaRes = await fetch(`${baseUrl}/api/native/agy/prepare-home`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "antigravity", accountId: alphaEmail }),
    });
    expect(prepAlphaRes.status).toBe(200);
    const prepAlphaRaw = await prepAlphaRes.text();
    // Zero refresh_token AND zero access_token in HTTP response!
    expect(prepAlphaRaw).not.toContain(agyAlphaRefresh);
    expect(prepAlphaRaw).not.toContain(agyAlphaAccess);
    const prepAlpha = JSON.parse(prepAlphaRaw);
    expect(prepAlpha).toMatchObject({
      ok: true,
      provider: "antigravity",
      accountId: alphaEmail,
      mode: "native-refresh",
      project: "proj-alpha",
    });

    const prepBetaRes = await fetch(`${baseUrl}/api/native/agy/prepare-home`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "antigravity", accountId: betaEmail }),
    });
    expect(prepBetaRes.status).toBe(200);
    const prepBetaRaw = await prepBetaRes.text();
    expect(prepBetaRaw).not.toContain(agyBetaRefresh);
    expect(prepBetaRaw).not.toContain(agyBetaAccess);
    const prepBeta = JSON.parse(prepBetaRaw);

    const alphaCliTokenPath = path.join(prepAlpha.homeDir, "antigravity-cli", "antigravity-oauth-token");
    const alphaAcpTokenPath = path.join(prepAlpha.homeDir, "antigravity-acp", "acp_token.json");
    const betaCliTokenPath = path.join(prepBeta.homeDir, "antigravity-cli", "antigravity-oauth-token");
    expect(fs.existsSync(alphaCliTokenPath)).toBe(true);
    expect(fs.existsSync(alphaAcpTokenPath)).toBe(true);
    expect(fs.statSync(alphaCliTokenPath).mode & 0o777).toBe(0o600);
    expect(fs.statSync(alphaAcpTokenPath).mode & 0o777).toBe(0o600);
    expect(fs.statSync(prepAlpha.homeDir).mode & 0o777).toBe(0o700);
    expect(JSON.parse(fs.readFileSync(alphaCliTokenPath, "utf8")).token.refresh_token).toBe(agyAlphaRefresh);

    // Collect quotas + export sync bundle + run Syn backup for sentinel scan (Constraint 2)
    const collectRes = await fetch(`${baseUrl}/api/plugins/usage/collect`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sources: ["antigravity", "codex"] }),
    });
    const collectBodyText = await collectRes.text();
    expect(collectRes.status, collectBodyText).toBe(200);
    if (fs.existsSync(path.join(root, "probe-seen.txt"))) {
      probeCapturedTokens.push(fs.readFileSync(path.join(root, "probe-seen.txt"), "utf8"));
    }

    const accountsRes = await fetch(`${baseUrl}/api/accounts`);
    expect(accountsRes.headers.get("x-syn-agy-native-refresh")).toBe("1");
    const accountsBodyText = await accountsRes.text();
    const leasesListText = await (await fetch(`${baseUrl}/api/leases`)).text();
    const syncExportText = await (await fetch(`${baseUrl}/api/sync/export`)).text();
    const nativeStatusText = await (await fetch(`${baseUrl}/api/native/agy/status`)).text();
    const statusBodyText = await (await fetch(`${baseUrl}/status`)).text();

    const backupReport = runIncrementalBackup({ dataDir, destDir: backupDest });
    expect(backupReport.copiedCount).toBeGreaterThan(0);

    const allRefreshSentinels = [agyAlphaRefresh, agyBetaRefresh, codexRefresh];
    const textSurfaces = [
      codexLeaseText,
      prepAlphaRaw,
      prepBetaRaw,
      collectBodyText,
      accountsBodyText,
      leasesListText,
      syncExportText,
      nativeStatusText,
      statusBodyText,
      logLines.join("\n"),
      ...probeCapturedTokens,
    ];
    for (const surface of textSurfaces) {
      for (const sentinel of allRefreshSentinels) {
        expect(surface).not.toContain(sentinel);
      }
    }

    // Scan Syn backup, Lenny backup dir, agy-native-refresh.json, and non-vault files in dataDir
    const filesToScan = [
      ...collectAllFiles(backupDest),
      ...collectAllFiles(lennyBackupRoot),
      agyNativeRefreshPath(dataDir),
      ...collectAllFiles(dataDir).filter((f) => !f.endsWith("vault.json") && !f.includes("keystore")),
    ];
    for (const file of filesToScan) {
      if (!fs.existsSync(file)) continue;
      const content = fs.readFileSync(file, "utf8");
      for (const sentinel of allRefreshSentinels) {
        expect(content, `Sentinel leaked into ${file}`).not.toContain(sentinel);
      }
    }
    // Also verify zero leftover .tmp files in managed homes or dataDir
    expect(collectAllFiles(agyHomesDir).filter((f) => f.endsWith(".tmp"))).toEqual([]);

    // 3. Spawn simulated in-flight AGY turn processes for alpha & beta to prove D-3 NEVER kills processes!
    const inFlightAlpha = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    const inFlightBeta = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    onTestFinished(() => {
      inFlightAlpha.kill("SIGKILL");
      inFlightBeta.kill("SIGKILL");
    });
    expect(inFlightAlpha.pid).toBeGreaterThan(0);
    expect(inFlightBeta.pid).toBeGreaterThan(0);

    const statusInfo = await (await fetch(`${baseUrl}/status`)).json();
    const storageId = statusInfo.storageId as string;

    // 3a. Disable alpha via PATCH { on: false } -> deletes managed home tokens, rejects prepare-home & lease, blocks late write, keeps process & beta alive!
    const disableRes = await fetch(`${baseUrl}/api/accounts/antigravity/${encodeURIComponent(alphaEmail)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", "X-Syn-Storage-Id": storageId },
      body: JSON.stringify({ on: false }),
    });
    expect(disableRes.status).toBe(200);
    expect(fs.existsSync(alphaCliTokenPath)).toBe(false);
    expect(fs.existsSync(alphaAcpTokenPath)).toBe(false);
    // Repeat disable is idempotent
    expect(
      (
        await fetch(`${baseUrl}/api/accounts/antigravity/${encodeURIComponent(alphaEmail)}`, {
          method: "PATCH",
          headers: { "content-type": "application/json", "X-Syn-Storage-Id": storageId },
          body: JSON.stringify({ on: false }),
        })
      ).status,
    ).toBe(200);

    // Rejects new prepare-home and new lease immediately
    expect(
      (
        await fetch(`${baseUrl}/api/native/agy/prepare-home`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ provider: "antigravity", accountId: alphaEmail }),
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await fetch(`${baseUrl}/api/leases`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ provider: "antigravity", accountId: alphaEmail, requester: "test" }),
        })
      ).status,
    ).toBe(409);

    // Late write carrying pre-disable authEpoch MUST fail with 409 and MUST NOT resurrect deleted token files!
    const lateSyncAfterDisable = await fetch(`${baseUrl}/api/native/agy/sync-access`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        provider: "antigravity",
        accountId: alphaEmail,
        authEpoch: prepAlpha.authEpoch,
        grantFingerprint: prepAlpha.grantFingerprint,
        access: "late-stale-access-token",
        expiryTimestamp: Math.floor(Date.now() / 1000) + 7200,
      }),
    });
    expect(lateSyncAfterDisable.status).toBe(409);
    expect(fs.existsSync(alphaCliTokenPath)).toBe(false);
    expect(fs.existsSync(alphaAcpTokenPath)).toBe(false);

    // Migrated Python router also immediately excludes disabled alpha while keeping beta eligible
    const routerCheck = await runPython(
      [
        "-c",
        `import json, sys; sys.path[:0] = [${JSON.stringify(path.join(lennyHome, "scripts"))}, ${JSON.stringify(path.join(lennyHome, "adapters/agy"))}]; import magpie_accounts as m; print(json.dumps([a['email'] for a in m._syn_agy_accounts(False, False)]))`,
      ],
      controlledChildEnv(root, { SYN_GATEWAY_URL: baseUrl, MAGPIE_CONFIG_DIR: configHome }),
    );
    expect(routerCheck.status, routerCheck.stderr).toBe(0);
    expect(JSON.parse(routerCheck.stdout.trim())).toEqual([betaEmail]);

    // In-flight processes for BOTH alpha and beta are untouched, and beta's token file is untouched!
    expect(() => process.kill(inFlightAlpha.pid!, 0)).not.toThrow();
    expect(() => process.kill(inFlightBeta.pid!, 0)).not.toThrow();
    expect(fs.existsSync(betaCliTokenPath)).toBe(true);

    // 3b. Re-enable alpha, re-prepare, then test held: true, applyBundle/applyRoster, re-login epoch protection, and DELETE
    await fetch(`${baseUrl}/api/accounts/antigravity/${encodeURIComponent(alphaEmail)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", "X-Syn-Storage-Id": storageId },
      body: JSON.stringify({ on: true, restoreSelector: true }),
    });
    const prepAlpha2 = await (
      await fetch(`${baseUrl}/api/native/agy/prepare-home`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "antigravity", accountId: alphaEmail }),
      })
    ).json();
    expect(prepAlpha2.authEpoch).toBeGreaterThan(prepAlpha.authEpoch);
    expect(fs.existsSync(alphaCliTokenPath)).toBe(true);

    // Hold -> deletes token files & advances epoch
    await fetch(`${baseUrl}/api/accounts/antigravity/${encodeURIComponent(alphaEmail)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", "X-Syn-Storage-Id": storageId },
      body: JSON.stringify({ held: true }),
    });
    expect(fs.existsSync(alphaCliTokenPath)).toBe(false);

    // Unhold + re-prepare, then test cross-machine applyBundle (applyRoster with on: false)
    await fetch(`${baseUrl}/api/accounts/antigravity/${encodeURIComponent(alphaEmail)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", "X-Syn-Storage-Id": storageId },
      body: JSON.stringify({ held: false }),
    });
    const prepAlpha3 = await (
      await fetch(`${baseUrl}/api/native/agy/prepare-home`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "antigravity", accountId: alphaEmail }),
      })
    ).json();
    expect(fs.existsSync(alphaCliTokenPath)).toBe(true);

    const exportedBundle = JSON.parse(await (await fetch(`${baseUrl}/api/sync/export`)).text());
    exportedBundle.accountRoster = exportedBundle.accountRoster.map((r: { provider: string; accountId: string }) =>
      r.provider === "antigravity" && r.accountId === alphaEmail ? { ...r, on: false } : r,
    );
    const applyRes = await fetch(`${baseUrl}/api/sync/apply`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ bundle: exportedBundle, storageId }),
    });
    expect(applyRes.status).toBe(200);
    // F-031: cross-machine accountRoster on:false MUST NOT disable/deactivate target machine's local account.
    expect(fs.existsSync(alphaCliTokenPath)).toBe(true);
    // Only explicit selectorOverrides.excluded removes and deactivates the account from target pool.
    const { createHash } = await import("node:crypto");
    const alphaHandle = createHash("sha256")
      .update("antigravity\0" + alphaEmail.toLowerCase())
      .digest("hex")
      .replace(/[0-9a-f]/g, (c) => String.fromCharCode(97 + parseInt(c, 16)));
    exportedBundle.selectorOverrides.excluded.antigravity = [alphaHandle];
    const applyExcludedRes = await fetch(`${baseUrl}/api/sync/apply`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ bundle: exportedBundle, storageId }),
    });
    expect(applyExcludedRes.status).toBe(200);
    expect(fs.existsSync(alphaCliTokenPath)).toBe(false);
    expect(
      (
        await fetch(`${baseUrl}/api/native/agy/sync-access`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            provider: "antigravity",
            accountId: alphaEmail,
            authEpoch: prepAlpha3.authEpoch,
            grantFingerprint: prepAlpha3.grantFingerprint,
            access: "late-after-roster-sync",
            expiryTimestamp: Math.floor(Date.now() / 1000) + 7200,
          }),
        })
      ).status,
    ).toBe(409);

    // Re-login protection (P-11): same email, new grant -> old epoch/grant sync-access MUST be rejected!
    // Clear excluded override first so the re-enabled account is back in the active pool.
    await fetch(`${baseUrl}/api/accounts/antigravity/${encodeURIComponent(alphaEmail)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", "X-Syn-Storage-Id": storageId },
      body: JSON.stringify({ on: true, restoreSelector: true }),
    });
    const liveVault = new AccountVault({ dataDir, stateDir });
    liveVault.upsert(
      { provider: "antigravity", accountId: alphaEmail, on: true, held: false, plan: "pro" },
      {
        access: "SYN_NEW_RELOGIN_ACCESS_999",
        refresh: "SYN_SENTINEL_RT_AGY_ALPHA_RELOGIN_NEW_5566",
        expires: Date.now() + 3600_000,
        project: "proj-alpha",
      },
    );
    const prepAlphaRelogin = await (
      await fetch(`${baseUrl}/api/native/agy/prepare-home`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "antigravity", accountId: alphaEmail }),
      })
    ).json();
    expect(prepAlphaRelogin.grantFingerprint).not.toBe(prepAlpha3.grantFingerprint);
    const staleEmailMatchSync = await fetch(`${baseUrl}/api/native/agy/sync-access`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        provider: "antigravity",
        accountId: alphaEmail, // exact same email!
        authEpoch: prepAlpha3.authEpoch, // stale epoch!
        grantFingerprint: prepAlpha3.grantFingerprint, // stale grant!
        access: "stale-epoch-access-attempt",
        expiryTimestamp: Math.floor(Date.now() / 1000) + 9999,
      }),
    });
    expect(staleEmailMatchSync.status).toBe(409);

    // Valid current epoch + grantFingerprint sync-access succeeds
    const validSync = await fetch(`${baseUrl}/api/native/agy/sync-access`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        provider: "antigravity",
        accountId: alphaEmail,
        authEpoch: prepAlphaRelogin.authEpoch,
        grantFingerprint: prepAlphaRelogin.grantFingerprint,
        access: "fresh-current-epoch-access",
        expiryTimestamp: Math.floor(Date.now() / 1000) + 7200,
      }),
    });
    expect(validSync.status).toBe(200);
    // Caller-supplied access is ignored. Because no newer token exists in the
    // bound managed home yet, the trigger is a well-formed no-op rather than a
    // write of the arbitrary HTTP payload.
    expect(await validSync.json()).toMatchObject({ ok: true, updated: false });
    const reloginSnap = liveVault.getAccountAuthWithEpoch("antigravity", alphaEmail)!;
    const reloginRefresh = "SYN_SENTINEL_RT_AGY_ALPHA_RELOGIN_NEW_5566";
    const diskAccess = "fresh-current-epoch-access";
    const diskExpiry = new Date(Date.now() + 7200_000).toISOString();
    fs.writeFileSync(
      alphaCliTokenPath,
      JSON.stringify({
        auth_method: "consumer",
        id_token_email: alphaEmail,
        token: { access_token: diskAccess, refresh_token: reloginRefresh, token_type: "Bearer", expiry: diskExpiry },
      }),
      { mode: 0o600 },
    );
    const diskSync = await fetch(`${baseUrl}/api/native/agy/sync-access`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        provider: "antigravity",
        accountId: alphaEmail,
        authEpoch: reloginSnap.authEpoch,
        grantFingerprint: prepAlphaRelogin.grantFingerprint,
        access: "attacker-controlled-http-access",
        expiryTimestamp: Math.floor(Date.now() / 1000) + 9999,
      }),
    });
    expect(diskSync.status).toBe(200);
    expect(await diskSync.json()).toMatchObject({ ok: true, updated: true });
    expect(liveVault.getAccountAuthWithEpoch("antigravity", alphaEmail)?.auth.access).toBe(diskAccess);

    // Disable then DELETE alpha -> deletes token files, rejects prepare-home with 404, keeps beta & processes untouched!
    await fetch(`${baseUrl}/api/accounts/antigravity/${encodeURIComponent(alphaEmail)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", "X-Syn-Storage-Id": storageId },
      body: JSON.stringify({ on: false }),
    });
    const delRes = await fetch(`${baseUrl}/api/accounts/antigravity/${encodeURIComponent(alphaEmail)}`, {
      method: "DELETE",
      headers: { "content-type": "application/json", "X-Syn-Storage-Id": storageId },
      body: JSON.stringify({
        ticketId: crypto.randomUUID(),
        input: { agent: "antigravity", email: alphaEmail },
        target: `${baseUrl} · storageId=${storageId}`,
      }),
    });
    expect(delRes.status).toBe(200);
    expect(fs.existsSync(alphaCliTokenPath)).toBe(false);
    expect(
      (
        await fetch(`${baseUrl}/api/native/agy/prepare-home`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ provider: "antigravity", accountId: alphaEmail }),
        })
      ).status,
    ).toBe(404);
    expect(() => process.kill(inFlightAlpha.pid!, 0)).not.toThrow();
    expect(() => process.kill(inFlightBeta.pid!, 0)).not.toThrow();
    expect(fs.existsSync(betaCliTokenPath)).toBe(true);
  }, 35_000);

  it("Constraint 3 (N-1) & K-1 fallback: keeps renewal-ownership.json v0.2.4-strict, skips background AGY pre-emptive renew while collecting quota, and hardens K-1 lease fallback", async () => {
    vi.stubEnv("SYN_SECRET_STORE", "file");
    const root = fs.mkdtempSync(path.join(tmpdir(), "syn-v025-a3-c3-"));
    onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));

    const dataDir = path.join(root, "data");
    const stateDir = path.join(dataDir, "account-gateway");
    const configHome = path.join(root, "config");
    const lennyHome = path.join(root, "lenny");
    const agyHomesDir = path.join(configHome, "official-agy", "homes");
    fs.mkdirSync(path.join(dataDir, "logs"), { recursive: true, mode: 0o700 });
    fs.mkdirSync(configHome, { recursive: true, mode: 0o700 });
    fs.mkdirSync(lennyHome, { recursive: true, mode: 0o700 });
    initMinimalKernelDb(dataDir);

    const agyEmail = "agy-n1@example.test";
    const codexEmail = "codex-n1@example.test";
    const seedVault = new AccountVault({ dataDir, stateDir });
    // Expiry is +5 minutes (inside the 10-minute NATIVE_LEAD_MS window!), so if native refresh did NOT skip background renew, timer would call Google OAuth!
    const fiveMinMs = Date.now() + 5 * 60_000;
    seedVault.upsert(
      { provider: "antigravity", accountId: agyEmail, on: true, preferred: true },
      { access: "agy-five-min-access", refresh: "agy-n1-refresh-grant", expires: fiveMinMs, project: "proj-n1" },
    );
    seedVault.upsert(
      { provider: "codex", accountId: codexEmail, on: true, preferred: true },
      {
        tokens: {
          access_token: jwt(Math.floor(fiveMinMs / 1000)),
          refresh_token: "codex-n1-refresh-grant",
          id_token: "codex-id",
          account_id: "org-n1",
        },
        expires: fiveMinMs,
      },
    );
    setAccountRenewalOwner(dataDir, { provider: "antigravity", accountId: agyEmail, owner: "syn-gateway" });
    setAccountRenewalOwner(dataDir, { provider: "codex", accountId: codexEmail, owner: "syn-gateway" });

    let agyOAuthCalls = 0;
    let codexOAuthCalls = 0;
    let agyQuotaCalls = 0;

    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      mcpPort: 0,
      dataDir,
      stateDir,
      configHome,
      lennyHome,
      refreshMs: 35,
      fetch: async (input) => {
        const url = String(input);
        if (url.includes("mock-google-oauth")) {
          agyOAuthCalls++;
          return Response.json({ access_token: "agy-gateway-rotated", expires_in: 3600 });
        }
        if (url.includes("mock-openai-oauth")) {
          codexOAuthCalls++;
          const nextExp = Math.floor(Date.now() / 1000) + 3600;
          return Response.json({ access_token: jwt(nextExp), expires_in: 3600, id_token: "codex-id-2" });
        }
        if (url.includes("mock-agy-quota")) {
          agyQuotaCalls++;
          return Response.json({
            planType: "ultra",
            models: { "models/gemini-4-carbon": { quotaInfo: { remainingFraction: 0.9 } } },
          });
        }
        if (url.includes("mock-codex-usage")) {
          return Response.json({
            plan_type: "pro",
            rate_limit: { primary_window: { limit_window_seconds: 18000, used_percent: 15 } },
          });
        }
        return new Response("unexpected", { status: 500 });
      },
      nativeEnv: {
        AGY_HOMES_DIR: agyHomesDir,
        SYN_AGY_OAUTH_CLIENT_ID: "cid",
        SYN_AGY_OAUTH_CLIENT_SECRET: "GOCSPX-csec",
        SYN_AGY_OAUTH_URL: "http://127.0.0.1/mock-google-oauth",
        SYN_CODEX_OAUTH_URL: "http://127.0.0.1/mock-openai-oauth",
        SYN_AGY_QUOTA_URL: "http://127.0.0.1/mock-agy-quota",
        SYN_CODEX_USAGE_URL: "http://127.0.0.1/mock-codex-usage",
      },
    });
    onTestFinished(() => gw.close());
    const baseUrl = `http://127.0.0.1:${gw.port}`;
    const mcpUrl = `http://127.0.0.1:${gw.mcpPort}`;

    // Activate AGY native refresh immediately before timer completes 3 rounds
    const prep = await fetch(`${baseUrl}/api/native/agy/prepare-home`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "antigravity", accountId: agyEmail }),
    });
    expect(prep.status).toBe(200);

    // Wait enough ticks for 3 timer rounds (collectQuota runs every 3rd round)
    const deadline = Date.now() + 2500;
    while (agyQuotaCalls < 1 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(agyQuotaCalls).toBeGreaterThanOrEqual(1);
    expect(codexOAuthCalls).toBeGreaterThanOrEqual(1);
    // AGY background pre-emptive renew MUST be skipped (0 calls)!
    expect(agyOAuthCalls).toBe(0);

    // Verify raw disk renewal-ownership.json strictly passes frozen v0.2.4 schema with zero new fields!
    const ownershipPath = path.join(dataDir, "modules", "account-gateway", "renewal-ownership.json");
    const rawOwnershipJson = JSON.parse(fs.readFileSync(ownershipPath, "utf8"));
    const FrozenV024RenewalPolicy = z.strictObject({
      version: z.literal(1),
      defaultOwner: z.enum(["magpie", "external"]),
      accounts: z.array(
        z.strictObject({
          provider: z.string(),
          accountId: z.string(),
          label: z.string().optional(),
          owner: z.enum(["magpie", "syn-gateway", "claude-cli", "external"]),
          updatedAt: z.string(),
          note: z.string().optional(),
        }),
      ),
      updatedAt: z.string(),
    });
    expect(FrozenV024RenewalPolicy.safeParse(rawOwnershipJson).success).toBe(true);
    expect(RenewalOwnershipPolicy.safeParse(rawOwnershipJson).success).toBe(true);
    const agyOwnershipRow = rawOwnershipJson.accounts.find((a: { provider: string }) => a.provider === "antigravity");
    expect(agyOwnershipRow.owner).toBe("syn-gateway");
    expect(Object.keys(agyOwnershipRow).sort()).toEqual(["accountId", "owner", "provider", "updatedAt"]);

    // Verify independent agy-native-refresh.json permissions, strict schema, UI label, and doctor check
    const nativeRefreshFile = agyNativeRefreshPath(dataDir);
    expect(fs.statSync(nativeRefreshFile).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(nativeRefreshFile)).mode & 0o777).toBe(0o700);
    const parsedState = AgyNativeRefreshFileSchema.parse(JSON.parse(fs.readFileSync(nativeRefreshFile, "utf8")));
    expect(parsedState.accounts[0]).toMatchObject({
      accountId: agyEmail,
      nativeRefresh: true,
      needsReauth: false,
      statusNote: AGY_NATIVE_REFRESH_NOTE,
    });

    const backend = new OwnGatewayBackend(baseUrl, mcpUrl, false, dataDir);
    const listed = await backend.listAccounts();
    const agyUiRow = listed.accounts.find((a) => a.agent === "antigravity" && a.email === agyEmail);
    expect(agyUiRow).toMatchObject({
      renewalOwner: "syn-gateway",
      nativeRefresh: true,
      renewalNote: "网关持有授权，原生客户端换访问令牌",
    });

    // Simulate rollback to v0.2.4: loadRenewalOwnershipPolicy succeeds cleanly
    expect(loadRenewalOwnershipPolicy(dataDir).accounts).toHaveLength(2);

    const doctor = await runDoctorChecks({
      dataDir,
      kernelUrl: baseUrl,
      gatewayUrl: baseUrl,
      mcpUrl,
      entries: [],
    });
    const ownershipCheck = doctor.checks.find((c) => c.id === "renewal_ownership");
    expect(ownershipCheck?.status).toBe("ok");
    expect(ownershipCheck?.summary).toContain("网关持有授权，原生客户端换访问令牌");

    // K-1 Fallback Lease Path: disable native refresh flag -> lease mode allows ttlSec: 3600 & renews within <1800s!
    setAgyNativeRefreshGlobalEnabled(dataDir, false);
    const fallbackLeaseRes = await fetch(`${baseUrl}/api/leases`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        provider: "antigravity",
        accountId: agyEmail,
        requester: "managed-agy",
        ttlSec: 3600,
      }),
    });
    expect(fallbackLeaseRes.status).toBe(201);
    const fallbackLease = await fallbackLeaseRes.json();
    expect(fallbackLease.ttlSec).toBe(3600);
    expect(fallbackLease.access).toBe("agy-gateway-rotated");
    expect(agyOAuthCalls).toBe(1);

    // Verify acp_bridge.py K-1 <1800s pre-turn lease reopen window AND v0.2.4 Gateway rollback compatibility!
    writeAgyLauncherTree(lennyHome, "v024");
    const migCtx: MigrationContext = {
      home: path.join(root, "home"),
      lennyRoot: lennyHome,
      dataDir,
      backupRoot: path.join(root, "lenny-bk"),
      platform: process.platform,
    };
    finishAgyMigration(migCtx.lennyRoot, migCtx.backupRoot, prepareAgyMigration(migCtx.lennyRoot, migCtx.backupRoot), false);

    let v024LeaseReqs: Record<string, unknown>[] = [];
    const mockV024Server = http.createServer(async (req, res) => {
      if (req.url?.startsWith("/api/accounts")) {
        // Simulated v0.2.4 Gateway: NO X-Syn-Agy-Native-Refresh header!
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            accounts: [
              {
                provider: "antigravity",
                accountId: agyEmail,
                storage: "vault",
                renewalOwner: "syn-gateway",
                on: true,
                held: false,
                poolRemoved: false,
              },
            ],
          }),
        );
        return;
      }
      if (req.url === "/v1/magpie/quotas?kept=1") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [] }));
        return;
      }
      if (req.url === "/api/leases" && req.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        v024LeaseReqs.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        const expSec = Math.floor(Date.now() / 1000) + 2400;
        res.writeHead(201, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            leaseId: "00000000-0000-4000-8000-000000000001",
            provider: "antigravity",
            accountId: agyEmail,
            requester: "managed-agy",
            ttlSec: 900,
            renewable: false,
            expiresAt: expSec * 1000,
            expiryTimestamp: expSec,
            access: "v024-compat-access-token",
            project: "proj-n1",
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    mockV024Server.listen(0, "127.0.0.1");
    await once(mockV024Server, "listening");
    onTestFinished(() => {
      mockV024Server.close();
    });
    const v024Url = `http://127.0.0.1:${(mockV024Server.address() as AddressInfo).port}`;

    const pyRollbackCheck = await runPython(
      [
        "-c",
        `import json, os, sys, time
sys.path[:0] = [${JSON.stringify(path.join(lennyHome, "scripts"))}, ${JSON.stringify(path.join(lennyHome, "adapters/agy"))}]
import acp_bridge, agy_account_router
accs = agy_account_router.load_cockpit_accounts()
assert len(accs) == 1 and accs[0]["_syn_mode"] == "lease-v024", accs
b = acp_bridge.Bridge()
b.active_email = ${JSON.stringify(agyEmail)}
b.session_id = "sid-k1"
b._syn_agy_mode = "lease-v024"
b._syn_lease_email = ${JSON.stringify(agyEmail)}
b._syn_lease_access = "old-access"
reopened = []
b._switch_to = lambda e, h: reopened.append((e, h))
agy_account_router.update_router_state(lambda s: s.setdefault("session_accounts", {}).__setitem__("sid-k1", ${JSON.stringify(agyEmail)}))
# 2100s (> 1800s) remaining -> does NOT reopen
b._syn_lease_deadline = time.time() + 2100
b._syn_reopen_lease("sid-k1")
assert len(reopened) == 0
# 1500s (< 1800s, though > old 300s!) -> DOES reopen under K-1 window!
b._syn_lease_deadline = time.time() + 1500
b._syn_reopen_lease("sid-k1")
assert len(reopened) == 1
print("ok")
`,
      ],
      controlledChildEnv(root, {
        SYN_GATEWAY_URL: v024Url,
        MAGPIE_CONFIG_DIR: configHome,
        AGY_HOMES_DIR: agyHomesDir,
        AGY_PORACODE_DIR: path.join(configHome, "official-agy"),
      }),
    );
    expect(pyRollbackCheck.status, pyRollbackCheck.stderr).toBe(0);
    expect(v024LeaseReqs.length).toBeGreaterThanOrEqual(1);
    expect(v024LeaseReqs[0]).toMatchObject({ provider: "antigravity", accountId: agyEmail, ttlSec: 900 });
  });

  it("Constraint 4 (N-5): runs Migration #2 through single C4 registry (detect -> preflight -> prepare/upgrade -> idempotency -> drift refusal -> byte+mode exact restore)", async () => {
    const root = fs.mkdtempSync(path.join(tmpdir(), "syn-v025-a3-c4-"));
    onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));


    // 1. not-applicable on absent lennyRoot
    const emptyCtx: MigrationContext = {
      home: path.join(root, "home"),
      lennyRoot: path.join(root, "missing-lenny"),
      dataDir: path.join(root, "data"),
      backupRoot: path.join(root, "backups-empty"),
      platform: process.platform,
    };
    expect(await detectAgyMigration(emptyCtx.lennyRoot)).toEqual({ state: "not-applicable", reason: "未安装 AGY 启动器组件" });
    expect(await prepareAgyMigration(emptyCtx.lennyRoot, emptyCtx.backupRoot)).toEqual([]);

    // 2. blocked on relative path or symlinked target file
    expect(detectAgyMigration("relative/lenny")).toMatchObject({ state: "blocked" });
    const symlinkLenny = path.join(root, "lenny-symlink");
    writeAgyLauncherTree(symlinkLenny, "v024");
    const realStart = path.join(symlinkLenny, "scripts/start_agy.py");
    const movedStart = path.join(root, "external_start_agy.py");
    fs.renameSync(realStart, movedStart);
    fs.symlinkSync(movedStart, realStart);
    expect(detectAgyMigration(symlinkLenny)).toMatchObject({ state: "blocked" });

    // 3. Test full lifecycle on BOTH unpatched upstream AND v0.2.4-patched launcher copies with custom permission bits!
    const customModes: Record<string, number> = {
      "scripts/start_agy.py": 0o750,
      "adapters/agy/magpie_accounts.py": 0o640,
      "adapters/agy/agy_account_router.py": 0o644,
      "adapters/agy/acp_bridge.py": 0o600,
    };

    for (const [variant, expectedReason] of [
      ["unpatched", "unpatched-upstream"],
      ["v024", "v0.2.4-lease-patch"],
    ] as const) {
      const lennyDir = path.join(root, `lenny-${variant}`);
      const backupRoot = path.join(root, `backup-${variant}`);
      writeAgyLauncherTree(lennyDir, variant, customModes);

      const beforeHashes = new Map<string, string>();
      const beforeModes = new Map<string, number>();
      for (const rel of AGY_MIGRATION_FILES) {
        const f = path.join(lennyDir, rel);
        beforeHashes.set(rel, sha256File(f));
        beforeModes.set(rel, fs.statSync(f).mode & 0o7777);
      }

      const ctx: MigrationContext = {
        home: path.join(root, "home"),
        lennyRoot: lennyDir,
        dataDir: path.join(root, "data"),
        backupRoot,
        platform: process.platform,
      };

      expect(await detectAgyMigration(ctx.lennyRoot)).toEqual({ state: "pending", reason: expectedReason });
      expect(await preflightAgyMigration(ctx.lennyRoot, ctx.backupRoot)).toEqual({ state: "pending", reason: expectedReason });

      const prepared = await prepareAgyMigration(ctx.lennyRoot, ctx.backupRoot);
      expect(prepared.length).toBe(4);
      expect(prepared.every((r) => r.migration === 2 && r.status === "prepared")).toBe(true);
      const backupCountAfterPrepare = fs.readdirSync(backupRoot).length;
      expect(backupCountAfterPrepare).toBe(4);

      // A post-validation external edit is never overwritten or folded into
      // the batch. Restore the exact preimage before the real upgrade.
      const raceTarget = path.join(lennyDir, "scripts/start_agy.py");
      const raceBefore = fs.readFileSync(raceTarget, "utf8");
      fs.writeFileSync(raceTarget, raceBefore + "\n# external post-prepare edit\n");
      expect(() => finishAgyMigration(ctx.lennyRoot, ctx.backupRoot, prepared, false)).toThrow(/外部变更|并发修改/);
      expect(fs.readFileSync(raceTarget, "utf8")).toBe(raceBefore + "\n# external post-prepare edit\n");
      fs.writeFileSync(raceTarget, raceBefore, { mode: beforeModes.get("scripts/start_agy.py") });

      const applied = await finishAgyMigration(ctx.lennyRoot, ctx.backupRoot, prepared, false);
      expect(applied.every((r) => r.status === "applied")).toBe(true);
      expect(await detectAgyMigration(ctx.lennyRoot)).toEqual({ state: "matched", reason: "v0.2.5-native-refresh" });

      // Verify N-7 in upgraded acp_bridge.py & mode preservation across all 4 files
      const upgradedBridge = fs.readFileSync(path.join(lennyDir, "adapters/agy/acp_bridge.py"), "utf8");
      expect(upgradedBridge).toContain('env["AGY_ACP_FORCE_FILE_STORAGE"] = "1"');
      expect(upgradedBridge).toContain('env["AGY_CLI_FORCE_FILE_TOKEN_STORAGE"] = "true"');
      for (const rel of AGY_MIGRATION_FILES) {
        expect(fs.statSync(path.join(lennyDir, rel)).mode & 0o7777).toBe(beforeModes.get(rel));
      }

      // Idempotent re-run: returns [] and creates ZERO new backup files
      expect(await prepareAgyMigration(ctx.lennyRoot, ctx.backupRoot)).toEqual([]);
      expect(fs.readdirSync(backupRoot).length).toBe(backupCountAfterPrepare);
      const reApplied = await finishAgyMigration(ctx.lennyRoot, ctx.backupRoot, prepared, false);
      expect(reApplied.every((r) => r.status === "applied")).toBe(true);
      expect(fs.readdirSync(backupRoot).length).toBe(backupCountAfterPrepare);

      // Restore: exact byte-for-byte SHA-256 and permission bits restored!
      const restored = await finishAgyMigration(ctx.lennyRoot, ctx.backupRoot, applied, true);
      expect(restored.every((r) => r.status === "restored")).toBe(true);
      for (const rel of AGY_MIGRATION_FILES) {
        const f = path.join(lennyDir, rel);
        expect(sha256File(f)).toBe(beforeHashes.get(rel));
        expect(fs.statSync(f).mode & 0o7777).toBe(beforeModes.get(rel));
      }
      expect(await detectAgyMigration(ctx.lennyRoot)).toEqual({ state: "pending", reason: expectedReason });
    }

    // 4. External drift refusal (both pre-detect drift AND mid-flight drift between prepare and upgrade)
    const driftedLenny = path.join(root, "lenny-drifted");
    const driftedBackup = path.join(root, "backup-drifted");
    writeAgyLauncherTree(driftedLenny, "v024", customModes);
    const routerFile = path.join(driftedLenny, "adapters/agy/agy_account_router.py");
    fs.writeFileSync(
      routerFile,
      fs.readFileSync(routerFile, "utf8").replace("No valid Syn AGY access lease", "TAMPERED_EXTERNAL_DRIFT"),
    );
    fs.chmodSync(routerFile, customModes["adapters/agy/agy_account_router.py"]);
    const driftedBefore = new Map(AGY_MIGRATION_FILES.map((rel) => [rel, sha256File(path.join(driftedLenny, rel))]));
    const driftedCtx: MigrationContext = {
      home: path.join(root, "home"),
      lennyRoot: driftedLenny,
      dataDir: path.join(root, "data"),
      backupRoot: driftedBackup,
      platform: process.platform,
    };
    expect((await detectAgyMigration(driftedCtx.lennyRoot)).state).toBe("drifted");
    expect(() => prepareAgyMigration(driftedCtx.lennyRoot, driftedCtx.backupRoot)).toThrow(/漂移/);
    for (const rel of AGY_MIGRATION_FILES) {
      expect(sha256File(path.join(driftedLenny, rel))).toBe(driftedBefore.get(rel));
      expect(fs.statSync(path.join(driftedLenny, rel)).mode & 0o7777).toBe(customModes[rel]);
    }

    // Mid-flight drift after prepare: ALL 4 files must remain untouched!
    const midDriftLenny = path.join(root, "lenny-middrift");
    const midDriftBackup = path.join(root, "backup-middrift");
    writeAgyLauncherTree(midDriftLenny, "v024", customModes);
    const midCtx: MigrationContext = {
      home: path.join(root, "home"),
      lennyRoot: midDriftLenny,
      dataDir: path.join(root, "data"),
      backupRoot: midDriftBackup,
      platform: process.platform,
    };
    const midReceipts = await prepareAgyMigration(midCtx.lennyRoot, midCtx.backupRoot);
    const bridgeTarget = path.join(midDriftLenny, "adapters/agy/acp_bridge.py");
    fs.appendFileSync(bridgeTarget, "\n# external edit after prepare\n");
    const midHashesBeforeUpgrade = new Map(
      AGY_MIGRATION_FILES.map((rel) => [rel, sha256File(path.join(midDriftLenny, rel))]),
    );
    expect(() => finishAgyMigration(midCtx.lennyRoot, midCtx.backupRoot, midReceipts, false)).toThrow(/外部变更/);
    for (const rel of AGY_MIGRATION_FILES) {
      expect(sha256File(path.join(midDriftLenny, rel))).toBe(midHashesBeforeUpgrade.get(rel));
      expect(fs.statSync(path.join(midDriftLenny, rel)).mode & 0o7777).toBe(customModes[rel]);
    }
  });

  it("Constraint 5 & 6 (N-6 + N-7 + K-1 E2E): verifies CLI+registry file-storage env flags, symlink escape rejection, invalid_grant single-reclaim separation, and 2s-TTL mock OAuth multi-turn native refresh", async () => {
    vi.stubEnv("SYN_SECRET_STORE", "file");
    const root = fs.mkdtempSync(path.join(tmpdir(), "syn-v025-a3-c56-"));
    onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));

    // --- Part A: N-6 InvalidGrantError separation & max-once reclaim per authEpoch ---
    const n6DataDir = path.join(root, "n6-data");
    const n6StateDir = path.join(n6DataDir, "state");
    const n6Lenny = path.join(root, "n6-lenny");
    const n6Homes = path.join(n6DataDir, "agy-homes");
    fs.mkdirSync(n6Homes, { recursive: true, mode: 0o700 });
    fs.mkdirSync(n6Lenny, { recursive: true, mode: 0o700 });

    const n6Email = "n6-agy@example.test";
    let oauthMode: "503" | "400-other" | "400-invalid-grant" | "200" = "503";
    let n6OAuthHits = 0;

    const n6Vault = new AccountVault({ dataDir: n6DataDir, stateDir: n6StateDir });
    n6Vault.setAllowedAgyHomeRoots([n6Homes]);
    const n6Adapters = new NativeAdapters(n6Vault, {
      lennyHome: n6Lenny,
      env: {
        AGY_HOMES_DIR: n6Homes,
        SYN_AGY_OAUTH_CLIENT_ID: "n6-cid",
        SYN_AGY_OAUTH_CLIENT_SECRET: "GOCSPX-n6-secret",
        SYN_AGY_OAUTH_URL: "http://127.0.0.1/n6-oauth",
      },
      fetch: async () => {
        n6OAuthHits++;
        if (oauthMode === "503") {
          return new Response(JSON.stringify({ error: "temporarily_unavailable" }), { status: 503 });
        }
        if (oauthMode === "400-other") {
          return new Response(JSON.stringify({ error: "invalid_request" }), { status: 400 });
        }
        if (oauthMode === "400-invalid-grant") {
          return new Response(
            JSON.stringify({ error: "invalid_grant", error_description: "Token has been expired or revoked." }),
            { status: 400 },
          );
        }
        return Response.json({ access_token: "n6-fresh-access", expires_in: 3600 });
      },
    });

    n6Vault.upsert(
      { provider: "antigravity", accountId: n6Email, on: true },
      { access: "n6-expired-access", refresh: "n6-refresh-1", expires: Date.now() - 5000 },
    );
    setAccountRenewalOwner(n6DataDir, { provider: "antigravity", accountId: n6Email, owner: "syn-gateway" });

    // Seed a statefully bound managed home through prepare; unmanaged same-name
    // files must never be destructively reclaimed by design.
    const n6Snap = n6Vault.getAccountAuthWithEpoch("antigravity", n6Email)!;
    prepareManagedAgyHome({
      dataDir: n6DataDir,
      accountId: n6Email,
      allowedRoots: [n6Homes],
      verifyLiveAccount: () => ({
        accountId: n6Email,
        authEpoch: n6Snap.authEpoch,
        access: "n6-expired-access",
        refresh: "n6-refresh-1",
        expiresMs: Date.now() + 60_000,
        project: "n6-project",
      }),
    });
    const n6AccountHome = path.join(n6Homes, safeAgyHomeSegment(n6Email));
    const n6TokenFile = path.join(n6AccountHome, "antigravity-cli", "antigravity-oauth-token");
    const unmanagedHome = path.join(n6Homes, safeAgyHomeSegment("unmanaged@example.test"));
    fs.mkdirSync(path.join(unmanagedHome, "antigravity-cli"), { recursive: true, mode: 0o700 });
    const unmanagedFile = path.join(unmanagedHome, "antigravity-cli", "antigravity-oauth-token");
    fs.writeFileSync(unmanagedFile, JSON.stringify({ token: { refresh_token: "unmanaged-refresh" } }), { mode: 0o600 });

    // 503 -> TransientRenewalError (statusCode 502), token file NOT deleted, needsReauth NOT set
    await expect(n6Adapters.renew("antigravity", n6Email, Infinity)).rejects.toBeInstanceOf(TransientRenewalError);
    expect(fs.existsSync(n6TokenFile)).toBe(true);

    // 400 invalid_request -> generic 502 (separated from InvalidGrantError!), token file NOT deleted
    oauthMode = "400-other";
    await expect(n6Adapters.renew("antigravity", n6Email, Infinity)).rejects.toMatchObject({ statusCode: 502 });
    expect(fs.existsSync(n6TokenFile)).toBe(true);

    // 400 invalid_grant -> InvalidGrantError (statusCode 401, code "invalid_grant"), reclaims token file ONCE!
    oauthMode = "400-invalid-grant";
    const hitsBeforeInvalidGrant = n6OAuthHits;
    await expect(n6Adapters.renew("antigravity", n6Email, Infinity)).rejects.toBeInstanceOf(InvalidGrantError);
    expect(n6OAuthHits).toBe(hitsBeforeInvalidGrant + 1);
    expect(fs.existsSync(n6TokenFile)).toBe(false);
    expect(fs.existsSync(unmanagedFile)).toBe(true);

    const reclaimedState = readAgyNativeRefreshState(n6DataDir).state.accounts[0];
    expect(reclaimedState.needsReauth).toBe(true);
    expect(reclaimedState.invalidGrantReclaimedEpoch).toBe(reclaimedState.authEpoch);
    expect(accountHealth({ poolRemoved: false, needsReauth: true })).toMatchObject({
      label: "需重新连接",
      issue: true,
    });

    // A delayed invalid_grant from the old generation must be a no-op after a
    // newer generation has been prepared: no unlink, no state rewind.
    const newer = n6Vault.getAccountAuthWithEpoch("antigravity", n6Email)!;
    const newerFp = computeAgyGrantFingerprint(n6Email, "n6-refresh-1");
    prepareManagedAgyHome({
      dataDir: n6DataDir,
      accountId: n6Email,
      allowedRoots: [n6Homes],
      verifyLiveAccount: () => ({
        accountId: n6Email,
        authEpoch: newer.authEpoch + 1,
        access: "n6-newer-access",
        refresh: "n6-refresh-1",
        expiresMs: Date.now() + 3600_000,
        project: "n6-project",
      }),
    });
    fs.writeFileSync(n6TokenFile, JSON.stringify({ token: { refresh_token: "n6-refresh-1" } }), { mode: 0o600 });
    const stale = reclaimAgyInvalidGrantOnce({
      dataDir: n6DataDir,
      accountId: n6Email,
      authEpoch: reclaimedState.authEpoch,
      grantFingerprint: newerFp,
      allowedRoots: [n6Homes],
    });
    expect(stale.reclaimed).toBe(false);
    expect(fs.existsSync(n6TokenFile)).toBe(true);

    // Repeat renew on same authEpoch -> blocked IMMEDIATELY with 0 additional OAuth HTTP calls (anti-relogin-loop)!
    await expect(n6Adapters.renew("antigravity", n6Email, Infinity)).rejects.toBeInstanceOf(InvalidGrantError);
    await expect(n6Adapters.renew("antigravity", n6Email, Infinity)).rejects.toBeInstanceOf(InvalidGrantError);
    expect(n6OAuthHits).toBe(hitsBeforeInvalidGrant + 1);

    // Manual re-login (new authEpoch) clears needsReauth and resumes renewal cleanly
    oauthMode = "200";
    n6Vault.upsert(
      { provider: "antigravity", accountId: n6Email, on: true },
      { access: "n6-expired-2", refresh: "n6-refresh-2", expires: Date.now() - 5000 },
    );
    await n6Adapters.renew("antigravity", n6Email, Infinity);
    expect(n6Vault.getAuth("antigravity", n6Email)?.access).toBe("n6-fresh-access");

    // --- Part B: Real loopback mock OAuth server (2s TTL) + migrated AGY launcher + N-7 + symlink guards + multi-turn K-1 E2E ---
    let issuedCounter = 0;
    const validTokens = new Map<string, number>();
    const validRefreshGrant = "SYN_K1_LIVE_REFRESH_GRANT_2S_TTL";

    const oauthServer = http.createServer(async (req, res) => {
      if (req.url === "/token" && req.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const params = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
        if (params.get("grant_type") !== "refresh_token" || params.get("refresh_token") !== validRefreshGrant) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_grant" }));
          return;
        }
        const tok = `agy-short-access-${++issuedCounter}`;
        // Short 2-second TTL!
        validTokens.set(tok, Date.now() + 2000);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ access_token: tok, expires_in: 2, token_type: "Bearer" }));
        return;
      }
      if (req.url === "/v1/turn" && req.method === "POST") {
        const authHdr = req.headers.authorization ?? "";
        const bearer = authHdr.startsWith("Bearer ") ? authHdr.slice(7) : "";
        const exp = validTokens.get(bearer);
        if (!exp || exp <= Date.now()) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "oauth2: token expired" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, usedToken: bearer }));
        return;
      }
      res.writeHead(404).end();
    });
    oauthServer.listen(0, "127.0.0.1");
    await once(oauthServer, "listening");
    onTestFinished(() => {
      oauthServer.close();
    });
    const oauthPort = (oauthServer.address() as AddressInfo).port;
    const oauthBase = `http://127.0.0.1:${oauthPort}`;

    const e2eDataDir = path.join(root, "e2e-data");
    const e2eStateDir = path.join(e2eDataDir, "account-gateway");
    const e2eConfig = path.join(root, "e2e-config");
    const e2eLenny = path.join(root, "e2e-lenny");
    const e2eHomes = path.join(e2eConfig, "official-agy", "homes");
    const e2eRunHomes = path.join(root, "agy-cli-homes");
    fs.mkdirSync(e2eConfig, { recursive: true, mode: 0o700 });
    fs.mkdirSync(e2eRunHomes, { recursive: true, mode: 0o700 });

    writeAgyLauncherTree(e2eLenny, "v024");
    const e2eMigCtx: MigrationContext = {
      home: path.join(root, "user-home"),
      lennyRoot: e2eLenny,
      dataDir: e2eDataDir,
      backupRoot: path.join(root, "e2e-lenny-backup"),
      platform: process.platform,
    };
    const e2eReceipts = await prepareAgyMigration(e2eMigCtx.lennyRoot, e2eMigCtx.backupRoot);
    await finishAgyMigration(e2eMigCtx.lennyRoot, e2eMigCtx.backupRoot, e2eReceipts, false);

    const k1Email = "k1-multi@example.test";
    const initialAccess = "agy-short-access-0";
    validTokens.set(initialAccess, Date.now() + 2000);

    const e2eVault = new AccountVault({ dataDir: e2eDataDir, stateDir: e2eStateDir });
    e2eVault.upsert(
      { provider: "antigravity", accountId: k1Email, on: true, preferred: true },
      { access: initialAccess, refresh: validRefreshGrant, expires: Date.now() + 2000, project: "proj-k1" },
    );
    setAccountRenewalOwner(e2eDataDir, { provider: "antigravity", accountId: k1Email, owner: "syn-gateway" });

    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      mcpPort: 0,
      dataDir: e2eDataDir,
      stateDir: e2eStateDir,
      configHome: e2eConfig,
      lennyHome: e2eLenny,
      refreshMs: 0,
      nativeEnv: {
        AGY_HOMES_DIR: e2eHomes,
        SYN_AGY_OAUTH_CLIENT_ID: "k1-cid",
        SYN_AGY_OAUTH_CLIENT_SECRET: "GOCSPX-k1-csec",
        SYN_AGY_OAUTH_URL: `${oauthBase}/token`,
      },
    });
    onTestFinished(() => gw.close());
    const gwUrl = `http://127.0.0.1:${gw.port}`;

    // Symlink escape / traversal / wrong-account checks on POST /api/native/agy/prepare-home
    const seg = safeAgyHomeSegment(k1Email);
    const outsideDir = path.join(root, "outside-escape", seg);
    fs.mkdirSync(outsideDir, { recursive: true, mode: 0o700 });
    expect(
      (
        await fetch(`${gwUrl}/api/native/agy/prepare-home`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ provider: "antigravity", accountId: k1Email, homeDir: outsideDir }),
        })
      ).status,
    ).toBe(403);

    expect(
      (
        await fetch(`${gwUrl}/api/native/agy/prepare-home`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            provider: "antigravity",
            accountId: k1Email,
            homeDir: path.join(e2eHomes, "..", seg),
          }),
        })
      ).status,
    ).toBe(403);

    // Valid runHomeDir with .gemini symlink pointing to managedHome succeeds, while escaping .gemini symlink fails!
    const badRunHome = path.join(e2eRunHomes, seg);
    fs.mkdirSync(badRunHome, { recursive: true, mode: 0o700 });
    fs.symlinkSync(outsideDir, path.join(badRunHome, ".gemini"));
    expect(
      (
        await fetch(`${gwUrl}/api/native/agy/prepare-home`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ provider: "antigravity", accountId: k1Email, runHomeDir: badRunHome }),
        })
      ).status,
    ).toBe(403);

    fs.unlinkSync(path.join(badRunHome, ".gemini"));
    const managedHome = path.join(e2eHomes, seg);
    fs.symlinkSync(managedHome, path.join(badRunHome, ".gemini"));
    const validRunHomePrep = await fetch(`${gwUrl}/api/native/agy/prepare-home`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "antigravity", accountId: k1Email, runHomeDir: badRunHome }),
    });
    expect(validRunHomePrep.status).toBe(200);

    // Verify N-7: BOTH runtime_kind='cli' AND runtime_kind='registry' in migrated acp_bridge.py _popen carry BOTH file storage env flags!
    const envRecorderPy = path.join(root, "record_env.py");
    fs.writeFileSync(
      envRecorderPy,
      `import json, os, sys
print(json.dumps({
    "AGY_ACP_FORCE_FILE_STORAGE": os.environ.get("AGY_ACP_FORCE_FILE_STORAGE"),
    "AGY_CLI_FORCE_FILE_TOKEN_STORAGE": os.environ.get("AGY_CLI_FORCE_FILE_TOKEN_STORAGE"),
    "GEMINI_HOME": os.environ.get("GEMINI_HOME"),
    "args": sys.argv[1:],
}))
`,
      { mode: 0o755 },
    );

    for (const runtimeKind of ["cli", "registry"] as const) {
      const popenCheck = await runPython(
        [
          "-c",
          `import json, os, sys
sys.path[:0] = [${JSON.stringify(path.join(e2eLenny, "scripts"))}, ${JSON.stringify(path.join(e2eLenny, "adapters/agy"))}]
import acp_bridge
b = acp_bridge.Bridge()
b.runtime_kind = ${JSON.stringify(runtimeKind)}
ok = b.ensure_backend("gemini-4-carbon", None, "place", 1)
assert ok, "ensure_backend failed"
out = b.proc.stdout.read().decode("utf-8").strip()
b.proc.wait(timeout=5)
print(out)
`,
        ],
        controlledChildEnv(root, {
          SYN_GATEWAY_URL: gwUrl,
          MAGPIE_CONFIG_DIR: e2eConfig,
          AGY_HOMES_DIR: e2eHomes,
          AGY_PORACODE_DIR: path.join(e2eConfig, "official-agy"),
          AGY_CLI_ACP_BIN: envRecorderPy,
          AGY_LEGACY_ACP_BIN: envRecorderPy,
        }),
      );
      expect(popenCheck.status, popenCheck.stderr).toBe(0);
      const captured = JSON.parse(popenCheck.stdout.trim());
      expect(captured).toMatchObject({
        AGY_ACP_FORCE_FILE_STORAGE: "1",
        AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "true",
        GEMINI_HOME: managedHome,
      });
    }

    // K-1 Multi-turn native refresh across 2s TTL expiry using synthetic mock-agy-bin!
    const mockAgyBin = path.join(root, "mock-agy-bin.py");
    fs.writeFileSync(
      mockAgyBin,
      `#!/usr/bin/env python3
import datetime, json, os, sys, tempfile, time, urllib.parse, urllib.request
from pathlib import Path

assert os.environ.get("AGY_CLI_FORCE_FILE_TOKEN_STORAGE") == "true", "missing AGY_CLI_FORCE_FILE_TOKEN_STORAGE"
tok_path = Path(os.environ["HOME"]) / ".gemini/antigravity-cli/antigravity-oauth-token"
blob = json.loads(tok_path.read_text(encoding="utf-8"))
tok = blob["token"]
exp = datetime.datetime.fromisoformat(tok["expiry"].replace("Z", "+00:00")).timestamp()

if exp <= time.time() + 0.2:
    rt = tok.get("refresh_token") or ""
    if not rt:
        sys.stderr.write("oauth2: token expired and refresh token is not set\\n")
        sys.exit(1)
    form = urllib.parse.urlencode({"grant_type": "refresh_token", "refresh_token": rt}).encode("utf-8")
    req = urllib.request.Request(os.environ["MOCK_OAUTH_TOKEN_URL"], data=form, method="POST")
    with urllib.request.urlopen(req, timeout=5) as resp:
        refreshed = json.loads(resp.read().decode("utf-8"))
    new_exp = datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(seconds=int(refreshed["expires_in"]))
    tok["access_token"] = refreshed["access_token"]
    tok["expiry"] = new_exp.isoformat()
    fd, tmp = tempfile.mkstemp(dir=str(tok_path.parent), prefix=".agy-cli-")
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(blob, f)
    os.chmod(tmp, 0o600)
    os.replace(tmp, str(tok_path))

turn_req = urllib.request.Request(
    os.environ["MOCK_UPSTREAM_TURN_URL"],
    data=b"{}",
    headers={"Authorization": "Bearer " + tok["access_token"]},
    method="POST",
)
with urllib.request.urlopen(turn_req, timeout=5) as resp:
    print(resp.read().decode("utf-8").strip())
`,
      { mode: 0o755 },
    );

    const runTurn = () =>
      runPython([mockAgyBin], controlledChildEnv(root, {
        HOME: badRunHome,
        AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "true",
        AGY_ACP_FORCE_FILE_STORAGE: "1",
        MOCK_OAUTH_TOKEN_URL: `${oauthBase}/token`,
        MOCK_UPSTREAM_TURN_URL: `${oauthBase}/v1/turn`,
      }));

    // Turn 1 (uses initial or refreshed token)
    const turn1 = await runTurn();
    expect(turn1.status, turn1.stderr).toBe(0);
    expect(turn1.stderr).not.toContain("oauth2: token expired and refresh token is not set");

    // Wait 2.2s so the 2s-TTL access_token genuinely expires!
    await new Promise((r) => setTimeout(r, 2200));

    // Turn 2: access_token is expired, mock-agy-bin natively refreshes via refresh_token!
    const turn2 = await runTurn();
    expect(turn2.status, turn2.stderr).toBe(0);
    expect(turn2.stderr).not.toContain("oauth2: token expired and refresh token is not set");
    const turn2Data = JSON.parse(turn2.stdout);
    expect(turn2Data.ok).toBe(true);
    expect(turn2Data.usedToken).not.toBe(initialAccess);

    // Wait another 2.2s and run Turn 3 to prove repeated cross-expiry stability!
    await new Promise((r) => setTimeout(r, 2200));
    const turn3 = await runTurn();
    expect(turn3.status, turn3.stderr).toBe(0);
    expect(turn3.stderr).not.toContain("oauth2: token expired and refresh token is not set");
    const turn3Data = JSON.parse(turn3.stdout);
    expect(turn3Data.ok).toBe(true);
    expect(turn3Data.usedToken).not.toBe(turn2Data.usedToken);
    expect(issuedCounter).toBeGreaterThanOrEqual(2);

    // Verify local disk read-back syncs the latest refreshed access token into AccountVault (matching epoch + grantFingerprint)
    const syncReader = new AccountVault({ dataDir: e2eDataDir, stateDir: e2eStateDir });
    syncReader.setAllowedAgyHomeRoots([e2eHomes]);
    expect(syncReader.syncAgyFromManagedHome(k1Email)).toBe(true);
    expect(syncReader.getAuth("antigravity", k1Email)?.access).toBe(turn3Data.usedToken);
    expect(
      computeAgyGrantFingerprint(k1Email, String(syncReader.getAuth("antigravity", k1Email)?.refresh)),
    ).toHaveLength(32);
  }, 20_000);
});
