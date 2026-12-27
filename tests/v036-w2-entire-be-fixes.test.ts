import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  candidatePiFile,
  detectPiGatewayMigration,
  finishPiGatewayMigration,
  patchPiAdapter,
  patchPiLauncher,
  preparePiGatewayMigration,
} from "../scripts/switch-lenny-entries.mjs";
import { AccountsEngine } from "../src/account-gateway/accountsEngine";
import { LennyCircuitBreaker } from "../src/account-gateway/lenny/circuitBreaker";
import { enrichLennyCatalogAndOpenAiModels } from "../src/account-gateway/lenny/modelMetadata";
import { detectNativeProtocolEndpoint, extractNativeProtocolMeta } from "../src/account-gateway/lenny/nativeProtocol";
import { McpVault } from "../src/account-gateway/mcpVault";
import { startGateway } from "../src/account-gateway/server";
import { applyMcpVaultSyncBundle } from "../src/infra/gateway/credentialBundleOwner";
import {
  deliverCredentialSyncEnvelopeViaOwner,
  exportCredentialSyncEnvelope,
  type CredentialSyncContext,
} from "../src/kernel/credentialSync";
import { hashContent } from "../src/kernel/memory/markdownStore";
import {
  mergeFleetJobTarget,
  readFleetJobStore,
  upsertFleetJob,
} from "../src/kernel/upgrade/fleetJobStore";
import { registerFleetUpgradeCapabilities } from "../src/kernel/upgrade/fleetOrchestrator";
import type { CapabilityDefinition } from "../src/kernel/capabilityRegistry";
import { readLocalCallerToken } from "../src/kernel/authStore";
import { canCombine1mAndFast } from "../src/shared/contracts/lenny";
import { createInitialFleetStages, type FleetUpgradeJob } from "../src/shared/contracts/upgradeFleet";
import { applyDesktopPair } from "../src/shared/desktopUpgrade";
import {
  createRedactionExit,
  redactBusinessText,
  redactDiagnosticText,
  registerRedactionSecrets,
} from "../src/shared/redaction";
import { LONG_POLL_TIMEOUT_MS, resolveRequestTimeoutMs } from "../src/shared/remoteClientTimeout";
import { fixture } from "./kernelFixture";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix = "syn-v036-w2-be-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256(text: string): string {
  return createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
}

function buildValidAsarBuffer(payloadText: string): Buffer {
  const body = Buffer.from(payloadText, "utf8");
  const headerJson = Buffer.from(
    JSON.stringify({
      files: {
        "package.json": { size: body.length, offset: "0" },
      },
    }),
    "utf8",
  );
  const alignedHeaderLen = (headerJson.length + 3) & ~3;
  const headerBuf = Buffer.alloc(16 + alignedHeaderLen, 0);
  headerBuf.writeUInt32LE(4, 0);
  headerBuf.writeUInt32LE(8 + alignedHeaderLen, 4);
  headerBuf.writeUInt32LE(4 + alignedHeaderLen, 8);
  headerBuf.writeUInt32LE(headerJson.length, 12);
  headerJson.copy(headerBuf, 16);
  return Buffer.concat([headerBuf, body]);
}

function writeDesktopPackage(dir: string, version: string) {
  fs.mkdirSync(path.join(dir, "resources"), { recursive: true });
  fs.writeFileSync(path.join(dir, "syn-v2.exe"), `exe-${version}`);
  fs.writeFileSync(path.join(dir, "resources", "app.asar"), buildValidAsarBuffer(`{"version":"${version}"}`));
}

const UPSTREAM_PI_LAUNCHER = "#!/bin/sh\nexec node index.mjs \"$@\"\n";
const UPSTREAM_PI_ADAPTER = fs.readFileSync(path.resolve("tests/fixtures/v025/lenny-magpie.fixture.mjs"), "utf8");

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  while (cleanups.length) {
    await cleanups.pop()!();
  }
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Syn v0.3.6 Wave 2 Entire + Cross-Model Adjudication BE Fixes", () => {
  it("E-01 & E-15: V3->V4 Pi upgrade issues 2-file receipts even when launcher is unchanged, and restore=true verifies historical V3 receipts", () => {
    const root = makeTempDir("syn-pi-e01-");
    const lennyRoot = path.join(root, "lenny-pi");
    const backupRoot = path.join(root, "backups");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(path.join(lennyRoot, "bin"), { recursive: true });
    fs.mkdirSync(path.join(lennyRoot, "adapters", "pi"), { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    const v3Launcher = patchPiLauncher(UPSTREAM_PI_LAUNCHER).text;
    const v3Adapter = candidatePiFile("adapters/pi/lenny-magpie.mjs", UPSTREAM_PI_ADAPTER, undefined, "V3").text;
    const launcherPath = path.join(lennyRoot, "bin", "lenny-pi-acp");
    const adapterPath = path.join(lennyRoot, "adapters", "pi", "lenny-magpie.mjs");
    fs.writeFileSync(launcherPath, v3Launcher, { mode: 0o755 });
    fs.writeFileSync(adapterPath, v3Adapter, { mode: 0o644 });

    expect(detectPiGatewayMigration(lennyRoot, dataDir).state).toBe("pending");
    const receipts = preparePiGatewayMigration(lennyRoot, backupRoot, dataDir);
    expect(receipts).toHaveLength(2);
    const launcherReceipt = receipts.find((r) => r.target === launcherPath);
    expect(launcherReceipt?.beforeSha256).toBe(launcherReceipt?.afterSha256);

    const applied = finishPiGatewayMigration(lennyRoot, backupRoot, receipts, false, dataDir);
    expect(applied.every((r) => r.status === "applied")).toBe(true);
    expect(patchPiAdapter(fs.readFileSync(adapterPath, "utf8")).version).toBe("v0.3.6-pi-adapter-v4");

    // E-15: Historical V3 receipt (backup = unpatched upstream, installed = V3, afterSha256 = V3 hash)
    const v3RestoreRoot = makeTempDir("syn-pi-e15-");
    const v3Lenny = path.join(v3RestoreRoot, "lenny-pi");
    const v3Backups = path.join(v3RestoreRoot, "backups");
    fs.mkdirSync(path.join(v3Lenny, "bin"), { recursive: true });
    fs.mkdirSync(path.join(v3Lenny, "adapters", "pi"), { recursive: true });
    fs.mkdirSync(v3Backups, { recursive: true, mode: 0o700 });
    const lTarget = path.join(v3Lenny, "bin", "lenny-pi-acp");
    const aTarget = path.join(v3Lenny, "adapters", "pi", "lenny-magpie.mjs");
    fs.writeFileSync(lTarget, v3Launcher, { mode: 0o755 });
    fs.writeFileSync(aTarget, v3Adapter, { mode: 0o644 });

    const lBakId = `pi__bin__lenny-pi-acp.bak.${randomUUID()}`;
    const aBakId = `pi__adapters__pi__lenny-magpie.mjs.bak.${randomUUID()}`;
    fs.writeFileSync(path.join(v3Backups, lBakId), UPSTREAM_PI_LAUNCHER, { mode: 0o600 });
    fs.writeFileSync(path.join(v3Backups, aBakId), UPSTREAM_PI_ADAPTER, { mode: 0o600 });

    const v3Receipts = [
      {
        version: 0 as const,
        migration: 3 as const,
        target: lTarget,
        beforeVersion: "unpatched-upstream",
        beforeSha256: sha256(UPSTREAM_PI_LAUNCHER),
        beforeMode: 0o755,
        backupId: lBakId,
        afterSha256: sha256(v3Launcher),
        status: "applied" as const,
      },
      {
        version: 0 as const,
        migration: 3 as const,
        target: aTarget,
        beforeVersion: "unpatched-upstream",
        beforeSha256: sha256(UPSTREAM_PI_ADAPTER),
        beforeMode: 0o644,
        backupId: aBakId,
        afterSha256: sha256(v3Adapter),
        status: "applied" as const,
      },
    ];
    // restore=false rejects V3 receipt because forward target is V4
    expect(() => finishPiGatewayMigration(v3Lenny, v3Backups, v3Receipts, false, dataDir)).toThrow(/回执不符/);
    // restore=true accepts V3 receipt and restores original upstream files
    const restored = finishPiGatewayMigration(v3Lenny, v3Backups, v3Receipts, true, dataDir);
    expect(restored.every((r) => r.status === "restored")).toBe(true);
    expect(fs.readFileSync(aTarget, "utf8")).toBe(UPSTREAM_PI_ADAPTER);
    expect(fs.readFileSync(lTarget, "utf8")).toBe(UPSTREAM_PI_LAUNCHER);
  });

  it("E-02 & E-30: preserves oversized untouched local MCP entries on bundle sync and keeps non-secret env values like MODEL out of global redaction", () => {
    vi.stubEnv("SYN_SECRET_STORE", "file");
    const root = makeTempDir("syn-mcp-e02-e30-");
    const dataDir = path.join(root, "data");
    const stateDir = path.join(dataDir, "account-gateway");
    fs.mkdirSync(stateDir, { recursive: true });

    const vault = new McpVault(stateDir);
    const bigEnvValue = "v".repeat(20_000);
    vault.update("local-oversized", {
      env: { BIG_LOCAL_BLOB: bigEnvValue, MODEL: "claude-opus-4-6" },
      headers: { "X-Custom-Tag": "custom-public-tag-value" },
    });
    // Also inject a local extension field directly into sealed store to verify preservation
    vault.update("svc-secrets", {
      env: { MODEL: "claude-opus-4-6", SERVICE_API_KEY: "mcp_secret_api_key_998877" },
      headers: { Authorization: "Bearer mcp_bearer_tok_112233" },
    });

    const syncRes = applyMcpVaultSyncBundle(dataDir, {
      version: 1,
      items: [
        {
          serviceId: "remote-synced-svc",
          updatedAt: "2026-12-10T10:00:00.000Z",
          secretPayload: {
            headers: { "X-Model": "claude-sonnet-4-5", "X-Api-Secret": "bundle_api_secret_445566" },
          },
        },
      ],
    });
    expect(syncRes.applied).toBe(1);

    const reopened = new McpVault(stateDir);
    expect(reopened.get("local-oversized")?.env?.BIG_LOCAL_BLOB).toBe(bigEnvValue);
    expect(reopened.get("remote-synced-svc")?.headers?.["X-Model"]).toBe("claude-sonnet-4-5");

    // E-30: Model names and non-sensitive env values are NOT globally redacted, while real secrets ARE
    const biz = createRedactionExit("gateway");
    expect(biz.businessText("model=claude-opus-4-6 other=claude-sonnet-4-5 tag=custom-public-tag-value")).toBe(
      "model=claude-opus-4-6 other=claude-sonnet-4-5 tag=custom-public-tag-value",
    );
    expect(biz.businessText("s1=mcp_secret_api_key_998877 s2=mcp_bearer_tok_112233 s3=bundle_api_secret_445566")).toBe(
      "s1=[REDACTED] s2=[REDACTED] s3=[REDACTED]",
    );
    expect(redactDiagnosticText("model=claude-opus-4-6 key=mcp_secret_api_key_998877")).toBe(
      "model=claude-opus-4-6 key=[REDACTED]",
    );
  });

  it("E-06: applyDesktopPair keeps committed state and backup dir when post-commit recovery mirror fails", () => {
    const root = makeTempDir("syn-desktop-e06-");
    const dataDir = path.join(root, "data");
    const installDir = path.join(root, "install");
    const pkgDir = path.join(root, "pkg-v2");
    writeDesktopPackage(installDir, "0.3.5");
    writeDesktopPackage(pkgDir, "0.3.6");
    // [旧预期: regular file at .syn-recovery → 新预期: regular file at .syn-recovery/backups → 依据: V-B06 统一锁文件落盘于 <installDir>/.syn-recovery/desktop-upgrade.lock，故阻塞 backups 子路径以精准触发 post-commit syncInstallRecoveryMirror 失败]
    fs.mkdirSync(path.join(installDir, ".syn-recovery"), { recursive: true });
    fs.writeFileSync(path.join(installDir, ".syn-recovery", "backups"), "mirror-blocker");

    const res = applyDesktopPair({ dataDir, installDir, packageDir: pkgDir, version: "0.3.6" });
    expect(res.ok).toBe(true);
    expect(res.version).toBe("0.3.6");
    expect(res.backupId).toBeTruthy();
    const backupDir = path.join(dataDir, "upgrade", "desktop-backups", res.backupId!);
    expect(fs.existsSync(backupDir)).toBe(true);
    expect(res.state.lastGoodBackupId).toBe(res.backupId);
  });

  it("E-08 & E-18: circuitBreaker retains untripped failure counters via lastFailureMs and AccountsEngine clamps cache TTL to breaker expiry", () => {
    const cb = new LennyCircuitBreaker();
    const t0 = 1_700_000_000_000;

    // 502 threshold = 2: 1st failure does not trip, 2nd trips
    cb.recordFailure({ source: "factory", accountId: "acc-1", modelId: "claude-opus-4-6", status: 502, nowMs: t0 });
    expect(cb.getCooldownState({ source: "factory", accountId: "acc-1", modelId: "claude-opus-4-6", nowMs: t0 + 1000 }).cooldownUntilMs).toBeNull();
    cb.recordFailure({ source: "factory", accountId: "acc-1", modelId: "claude-opus-4-6", status: 502, nowMs: t0 + 2000 });
    const tripped502 = cb.getCooldownState({ source: "factory", accountId: "acc-1", modelId: "claude-opus-4-6", nowMs: t0 + 2001 });
    expect(tripped502.cooldownUntilMs).toBeGreaterThan(t0 + 2000);

    // 429 threshold = 3: 1st and 2nd do not trip, 3rd trips
    cb.recordFailure({ source: "cursor", accountId: "acc-2", modelId: "gpt-5", status: 429, nowMs: t0 });
    cb.recordFailure({ source: "cursor", accountId: "acc-2", modelId: "gpt-5", status: 429, nowMs: t0 + 1000 });
    expect(cb.getCooldownState({ source: "cursor", accountId: "acc-2", modelId: "gpt-5", nowMs: t0 + 1500 }).cooldownUntilMs).toBeNull();
    cb.recordFailure({ source: "cursor", accountId: "acc-2", modelId: "gpt-5", status: 429, nowMs: t0 + 2000 });
    expect(cb.getCooldownState({ source: "cursor", accountId: "acc-2", modelId: "gpt-5", nowMs: t0 + 2001 }).cooldownUntilMs).toBeGreaterThan(t0 + 2000);

    // E-18: AccountsEngine cache clamps to 15s cooldown expiry instead of caching empty slots for 60s
    // [旧预期: cursor 插件 slot → 新预期: warp 插件 slot → 依据: Batch 3 交付4 仅保留 warp 插件]
    vi.useFakeTimers();
    vi.setSystemTime(t0);
    vi.stubEnv("SYN_SECRET_STORE", "file");
    const root = makeTempDir("syn-ae-e18-");
    const dataDir = path.join(root, "data");
    const stateDir = path.join(dataDir, "account-gateway");
    const configHome = path.join(root, "config");
    const lennyHome = path.join(root, "lenny");
    for (const d of [dataDir, stateDir, configHome, lennyHome]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(configHome, "providers.json"), JSON.stringify({ providers: [{ id: "warp", routing: "order" }], groups: [] }));

    const engine = new AccountsEngine({
      dataDir,
      stateDir,
      configHome,
      lennyHome,
    });
    engine.vault.upsert({ provider: "warp", accountId: "acc-short@example.com" }, { access: "tok-short" });
    engine.circuitBreaker.reportCooldown({ source: "warp", accountId: "acc-short@example.com", tier: "transient_502", reason: "502", durationMs: 15_000 }, t0);
    const snap1 = engine.explain();
    expect([...snap1.eligibleSlotKeys]).toEqual([]);

    // Advance 16s (< 60s default cache TTL): cache must have expired at 15s so half-open probe slot is eligible again
    vi.setSystemTime(t0 + 16_000);
    const snap2 = engine.explain();
    expect([...snap2.eligibleSlotKeys]).toContain(JSON.stringify(["warp", "acc-short@example.com"]));
  });

  it("E-10, E-11, E-16: inline images do not inflate token estimate, anthropic headers forward, and readUsage extracts /v1/responses + Gemini usage", async () => {
    const bigB64 = "A".repeat(1_048_576);
    const openaiMeta = extractNativeProtocolMeta(detectNativeProtocolEndpoint("/v1/chat/completions")!, {
      model: "lenny/claude-opus-4-6",
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }, { type: "image_url", image_url: { url: `data:image/png;base64,${bigB64}` } }] }],
    });
    expect(openaiMeta.requiresImage).toBe(true);
    expect(openaiMeta.requiresContextLength!).toBeLessThan(5_000);

    const anthropicMeta = extractNativeProtocolMeta(detectNativeProtocolEndpoint("/v1/messages")!, {
      model: "lenny/claude-opus-4-6",
      messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: bigB64 } }] }],
    });
    expect(anthropicMeta.requiresImage).toBe(true);
    expect(anthropicMeta.requiresContextLength!).toBeLessThan(5_000);

    const geminiMeta = extractNativeProtocolMeta(detectNativeProtocolEndpoint("/v1beta/models/gemini-2.5-pro:generateContent")!, {
      contents: [{ role: "user", parts: [{ inlineData: { mimeType: "image/png", data: bigB64 } }] }],
    });
    expect(geminiMeta.requiresImage).toBe(true);
    expect(geminiMeta.requiresContextLength!).toBeLessThan(5_000);

    // Live gateway checks for E-11 & E-16
    // [旧预期: mock factory 插件 → 新预期: mock warp 插件 → 依据: Batch 3 交付4 仅保留 warp 插件]
    vi.stubEnv("SYN_SECRET_STORE", "file");
    const root = makeTempDir("syn-gw-e11-e16-");
    const dataDir = path.join(root, "data");
    const stateDir = path.join(dataDir, "account-gateway");
    const configHome = path.join(root, "config");
    const lennyHome = path.join(root, "lenny");
    for (const d of [dataDir, stateDir, configHome, lennyHome]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(configHome, "providers.json"), JSON.stringify({ providers: [{ id: "warp", routing: "order" }], groups: [] }));

    const capturedHeaders: Record<string, string>[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const hdrObj: Record<string, string> = {};
      new Headers(init?.headers).forEach((v, k) => {
        hdrObj[k] = v;
      });
      capturedHeaders.push(hdrObj);
      if (url.endsWith("/messages")) {
        return Response.json({ id: "msg_1", type: "message", content: [{ type: "text", text: "ok" }], usage: { input_tokens: 12, output_tokens: 8 } });
      }
      if (url.endsWith("/responses")) {
        const sse = [
          'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_1","usage":{"input_tokens":100,"output_tokens":25,"input_tokens_details":{"cached_tokens":20},"total_tokens":125}}}\n\n',
        ].join("");
        return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      if (url.includes(":streamGenerateContent")) {
        const sse = [
          'data: {"candidates":[{"content":{"parts":[{"text":"hi"}]}}],"usageMetadata":{"promptTokenCount":40,"candidatesTokenCount":15,"thoughtsTokenCount":5,"cachedContentTokenCount":10,"totalTokenCount":60}}\n\n',
        ].join("");
        return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      return Response.json({ ok: true });
    };

    const gw = await startGateway({
      dataDir,
      stateDir,
      configHome,
      lennyHome,
      port: 0,
      mcpPort: 0,
      refreshMs: 0,
      isolate: false,
      fetch: mockFetch,
      plugins: {
        warp: async () => ({
          provider: {
            models: async () => ({
              "claude-opus-4-6": { id: "claude-opus-4-6", name: "Claude Opus 4.6", context_length: 200_000, max_output_tokens: 16_000, modalities: { input: ["text", "image"] } },
              "gpt-5": { id: "gpt-5", name: "GPT-5", context_length: 200_000, max_output_tokens: 16_000 },
              "gemini-2.5-pro": { id: "gemini-2.5-pro", name: "Gemini 2.5 Pro", context_length: 1_000_000, max_output_tokens: 16_000 },
            }),
          },
          auth: {
            loader: async () => ({
              baseURL: "https://mock-warp.invalid/v1",
              apiKey: "warp-key",
              headers: { "anthropic-beta": "oauth-2025-04-20" },
              fetch: mockFetch,
            }),
          },
        }),
      },
    });
    cleanups.push(() => gw.close());
    fs.writeFileSync(
      path.join(configHome, "plugin-auth.json"),
      JSON.stringify({ "warp#warp-1": { accountId: "warp-1", access: "warp-tok", expires: Date.now() + 3600_000 } }),
    );

    // E-11: Anthropic headers forwarded + beta merged with plugin header
    const antRes = await fetch(`http://127.0.0.1:${gw.port}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "interleaved-thinking-2025-05-14",
      },
      body: JSON.stringify({ model: "lenny/claude-opus-4-6", max_tokens: 128, messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: bigB64 } }] }] }),
    });
    expect(antRes.status).toBe(200);
    const antReqHeaders = capturedHeaders.find((h) => h["anthropic-version"] === "2023-06-01");
    expect(antReqHeaders).toBeDefined();
    expect(antReqHeaders!["anthropic-beta"]).toContain("oauth-2025-04-20");
    expect(antReqHeaders!["anthropic-beta"]).toContain("interleaved-thinking-2025-05-14");

    // E-16: /v1/responses and Gemini usageMetadata parsed into usage ledger
    const respRes = await fetch(`http://127.0.0.1:${gw.port}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "lenny/gpt-5", stream: true, input: "hello" }),
    });
    await respRes.text();
    expect(respRes.status).toBe(200);

    const gemRes = await fetch(`http://127.0.0.1:${gw.port}/v1beta/models/gemini-2.5-pro:streamGenerateContent`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hello" }] }] }),
    });
    await gemRes.text();
    expect(gemRes.status).toBe(200);

    const usageFile = path.join(stateDir, "usage.jsonl");
    for (let i = 0; i < 40; i++) {
      if (fs.existsSync(usageFile) && fs.readFileSync(usageFile, "utf8").trim().split("\n").length >= 3) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    const usageLines = fs.readFileSync(usageFile, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, any>);
    const respUsage = usageLines.find((u) => String(u.model).includes("gpt-5"))?.usage;
    expect(respUsage).toEqual({ inputTokens: 100, outputTokens: 25, cachedTokens: 20, totalTokens: 125 });
    const gemUsage = usageLines.find((u) => String(u.model).includes("gemini-2.5-pro"))?.usage;
    expect(gemUsage).toEqual({ inputTokens: 40, outputTokens: 15, cachedTokens: 10, reasoningTokens: 5, totalTokens: 60 });
  });

  it("E-12 & E-13: business stream never splits complete registered secrets ending in trigger chars and holds syn_*/sk-proj- prefixes across chunk boundaries", () => {
    const secretEndingH = "opaque_registered_key_ending_in_h";
    const unreg = registerRedactionSecrets([secretEndingH]);
    cleanups.push(unreg);

    const exit = createRedactionExit("kernel");
    // E-12: split right before trailing 'h' (or push whole secret then ' ok')
    const s1 = exit.createBusinessStream();
    let out1 = s1.push(`prefix ${secretEndingH}`);
    out1 += s1.push(" suffix");
    out1 += s1.flush();
    expect(out1).toBe("prefix [REDACTED] suffix");

    const s2 = exit.createBusinessStream();
    let out2 = s2.push(`only=${secretEndingH}`);
    out2 += s2.flush();
    expect(out2).toBe("only=[REDACTED]");

    // E-13: split immediately after 'syn_' or 'sk-proj-' prefix
    const synToken = "syn_cli_unregistered_token_987654";
    const skProjToken = "sk-proj-unregisteredSecretToken1234567890abcdef";
    const s3 = exit.createBusinessStream();
    let out3 = s3.push("tok=syn_");
    out3 += s3.push("cli_unregistered_token_987654 ");
    out3 += s3.push("proj=sk-proj");
    out3 += s3.push("-unregisteredSecretToken1234567890abcdef done");
    out3 += s3.flush();
    expect(out3).not.toContain(synToken);
    expect(out3).not.toContain(skProjToken);
    expect(out3).toBe("tok=[REDACTED] proj=[REDACTED] done");
  });

  it("E-23 & E-24: per-source modelMetadata derives 1M/fast solely from each source's own offers and aligns availability with quota/auth eligibility", () => {
    const cb = new LennyCircuitBreaker();
    const evidence = { kind: "account_probe" as const, observedAt: "2026-12-10T00:00:00.000Z", expiresAt: "2026-12-10T01:00:00.000Z" };
    const res = enrichLennyCatalogAndOpenAiModels({
      catalogModels: [
        { modelId: "lenny/claude-opus-4-6", name: "Claude Opus 4.6", vendor: "anthropic", efforts: ["high"], defaultEffort: "high" },
        { modelId: "lenny/claude-opus-4-6-1m", name: "Claude Opus 4.6 1M", vendor: "anthropic", efforts: ["high"], defaultEffort: "high" },
        { modelId: "lenny/claude-opus-4-6-fast", name: "Claude Opus 4.6 Fast", vendor: "anthropic", efforts: ["high"], defaultEffort: "high" },
      ],
      openAiModels: [],
      capabilitySnapshot: {
        schemaVersion: 1,
        snapshotVersion: "snap-1",
        generatedAt: "2026-12-10T00:00:00.000Z",
        offers: [
          {
            source: "factory",
            accountKey: "fac-1",
            modelId: "claude-opus-4-6",
            displayId: "claude-opus-4-6",
            displayName: "Claude Opus 4.6",
            vendor: "anthropic",
            routeAliases: [],
            efforts: [{ id: "high", nativeParams: {} }],
            evidence,
            contextLength: 1_000_000,
            maxOutputTokens: 16_000,
            inputModalities: ["text"],
            serviceTiers: ["standard"],
            entitlement: "allowed",
          },
          {
            source: "factory",
            accountKey: "fac-1",
            modelId: "claude-opus-4-6-1m",
            displayId: "claude-opus-4-6-1m",
            displayName: "Claude Opus 4.6 1M",
            vendor: "anthropic",
            routeAliases: [],
            efforts: [{ id: "high", nativeParams: {} }],
            evidence,
            contextLength: 1_000_000,
            maxOutputTokens: 16_000,
            inputModalities: ["text"],
            serviceTiers: ["standard"],
            entitlement: "allowed",
          },
          {
            source: "cursor",
            accountKey: "cur-1",
            modelId: "claude-opus-4-6",
            displayId: "claude-opus-4-6",
            displayName: "Claude Opus 4.6",
            vendor: "anthropic",
            routeAliases: [],
            efforts: [{ id: "high", nativeParams: {} }],
            evidence,
            contextLength: 200_000,
            maxOutputTokens: 16_000,
            inputModalities: ["text"],
            serviceTiers: ["fast"],
            entitlement: "allowed",
          },
          {
            source: "cursor",
            accountKey: "cur-1",
            modelId: "claude-opus-4-6-fast",
            displayId: "claude-opus-4-6-fast",
            displayName: "Claude Opus 4.6 Fast",
            vendor: "anthropic",
            routeAliases: [],
            efforts: [{ id: "high", nativeParams: {} }],
            evidence,
            contextLength: 200_000,
            maxOutputTokens: 16_000,
            inputModalities: ["text"],
            serviceTiers: ["fast"],
            entitlement: "allowed",
          },
        ],
      },
      quotaSources: [
        {
          id: "factory",
          name: "Factory",
          kind: "lenny",
          health: "exhausted",
          remainingPct: 0,
          accounts: [{ id: "fac-1", label: "fac-1", available: false, state: "exhausted", windows: [{ id: "5h", label: "5h", remainingPct: 0 }] }],
          pools: [],
        },
        {
          id: "cursor",
          name: "Cursor",
          kind: "lenny",
          health: "attention",
          remainingPct: 50,
          accounts: [{ id: "cur-1", label: "cur-1", available: false, state: "needsLogin", authState: "expired", windows: [{ id: "5h", label: "5h", remainingPct: 50 }] }],
          pools: [],
        },
      ],
      circuitBreaker: cb,
    });

    const base = res.catalogModels.find((m) => m.modelId === "lenny/claude-opus-4-6")!;
    expect(base.lennyMeta?.supports1mFast).toBe(false);
    expect(canCombine1mAndFast(base.lennyMeta)).toBe(false);
    const fac = base.lennyMeta?.sources?.find((s) => s.source === "factory")!;
    const cur = base.lennyMeta?.sources?.find((s) => s.source === "cursor")!;
    expect(fac.supports1m).toBe(true);
    expect(fac.supportsFast).toBe(false);
    expect(fac.variantFastModelId).toBeUndefined();
    expect(fac.available).toBe(false);
    expect(cur.supports1m).toBe(false);
    expect(cur.supportsFast).toBe(true);
    expect(cur.variant1mModelId).toBeUndefined();
    expect(cur.available).toBe(false);
  });

  it("E-31 & E-32: remoteClientTimeout grants 660s LONG_POLL_TIMEOUT_MS to dev-state/clean and MCP probe endpoints & capabilities", () => {
    expect(resolveRequestTimeoutMs("/api/ops/dev-state/clean", undefined)).toBe(LONG_POLL_TIMEOUT_MS);
    expect(resolveRequestTimeoutMs("/api/mcp/connections/probe", undefined)).toBe(LONG_POLL_TIMEOUT_MS);
    expect(resolveRequestTimeoutMs("/api/mcp/gateway/probe-all", undefined)).toBe(LONG_POLL_TIMEOUT_MS);
    expect(resolveRequestTimeoutMs("/api/gateway/mcp/probe-all", undefined)).toBe(LONG_POLL_TIMEOUT_MS);
    expect(resolveRequestTimeoutMs("/api/mcp/gateway/my-svc/probe", undefined)).toBe(LONG_POLL_TIMEOUT_MS);
    expect(resolveRequestTimeoutMs("/api/gateway/mcp/services/my-svc/probe", undefined)).toBe(LONG_POLL_TIMEOUT_MS);
    expect(resolveRequestTimeoutMs("/api/capabilities/probe_mcp_connection/invoke", "{}")).toBe(LONG_POLL_TIMEOUT_MS);
    expect(resolveRequestTimeoutMs("/api/capabilities/gateway_mcp_service_probe/invoke", "{}")).toBe(LONG_POLL_TIMEOUT_MS);
    expect(resolveRequestTimeoutMs("/api/capabilities/gateway_mcp_probe_all/invoke", "{}")).toBe(LONG_POLL_TIMEOUT_MS);
    expect(resolveRequestTimeoutMs("/api/commands/invoke", JSON.stringify({ id: "gateway_mcp_probe" }))).toBe(LONG_POLL_TIMEOUT_MS);
  });

  it("K-01 (P2-7): GET /api/kb/doc returns raw SHA-256 fileHash while redacting content, aligning optimistic lock with Oracle primary", async () => {
    const f = await fixture();
    const token = readLocalCallerToken(f.dataDir, "desktop")!;
    const kbDir = path.join(f.dataDir, "memory");

    // R1-B01 契约升级：旧预期 PUT /api/kb/doc 写 我是谁.md 无需落槌 → 新预期先触发 428 identity_or_rules，
    // 确认落槌票据后继续验证 K-01 fileHash 与脱敏对齐。
    const putKbWithGavel = async (bodyObj: Record<string, unknown>) => {
      const bodyStr = JSON.stringify(bodyObj);
      const blocked = await fetch(`${f.url}/api/kb/doc`, {
        method: "PUT",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: bodyStr,
      });
      expect(blocked.status).toBe(428);
      const blockedJson = (await blocked.json()) as { ticket?: { id?: string; category?: string } };
      expect(blockedJson.ticket?.category).toBe("identity_or_rules");
      // v0.3.13 explicit two-step mode for X-Gavel-Ticket retry
      await f.client.confirmGavelTicket(blockedJson.ticket!.id!, { autoExecute: false });
      return fetch(`${f.url}/api/kb/doc`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "x-gavel-ticket": blockedJson.ticket!.id!,
        },
        body: bodyStr,
      });
    };

    const cleanRel = "我是谁.md";
    const cleanText = "# Clean Doc\nNo secrets here.\n";
    const putInit = await putKbWithGavel({ relPath: cleanRel, content: cleanText });
    expect(putInit.status).toBe(200);

    const getClean = await fetch(`${f.url}/api/kb/doc?path=${encodeURIComponent(cleanRel)}&fresh=0`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(getClean.status).toBe(200);
    const cleanJson = (await getClean.json()) as { content: string; fileHash: string };
    expect(cleanJson.fileHash).toBe(hashContent(cleanText));

    const putClean = await putKbWithGavel({
      relPath: cleanRel,
      content: `${cleanText}Updated line.\n`,
      expectedFileHash: cleanJson.fileHash,
    });
    expect(putClean.status).toBe(200);
    const putCleanJson = (await putClean.json()) as { fileHash: string };

    // Secret-bearing doc: server redacts output content, returns raw SHA-256 fileHash matching local & Oracle expectSha256
    const secretRel = cleanRel;
    const realSecret = "kb_registered_secret_sentinel_998877";
    const rawSecretDoc = `# Secret Doc\nval=${realSecret}\nline2=ok\n`;
    const putSecret = await putKbWithGavel({
      relPath: secretRel,
      content: rawSecretDoc,
      expectedFileHash: putCleanJson.fileHash,
    });
    expect(putSecret.status).toBe(200);
    const unreg = registerRedactionSecrets([realSecret]);
    cleanups.push(unreg);

    const getSecret = await fetch(`${f.url}/api/kb/doc?path=${encodeURIComponent(secretRel)}&fresh=0`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(getSecret.status).toBe(200);
    const secretJson = (await getSecret.json()) as { content: string; fileHash: string };
    expect(secretJson.content).not.toContain(realSecret);
    expect(secretJson.content).toContain("[REDACTED]");
    expect(secretJson.fileHash).toBe(hashContent(rawSecretDoc));
    expect(secretJson.fileHash).not.toBe(hashContent(redactBusinessText(rawSecretDoc)));

    // Stale hash still gets 409; matching raw SHA-256 hash succeeds 200
    const putStale = await putKbWithGavel({
      relPath: secretRel,
      content: `${rawSecretDoc}stale edit\n`,
      expectedFileHash: putCleanJson.fileHash,
    });
    expect(putStale.status).toBe(409);

    const updatedSecretDoc = `${rawSecretDoc}line3=updated\n`;
    const putValid = await putKbWithGavel({
      relPath: secretRel,
      content: updatedSecretDoc,
      expectedFileHash: secretJson.fileHash,
    });
    expect(putValid.status).toBe(200);
    const putValidJson = (await putValid.json()) as { fileHash: string };
    expect(putValidJson.fileHash).toBe(hashContent(updatedSecretDoc));
    unreg();
    const verifyRes = await fetch(`${f.url}/api/kb/doc?path=${encodeURIComponent(secretRel)}&fresh=0`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(((await verifyRes.json()) as { content: string }).content).toBe(updatedSecretDoc);
    void kbDir;
  });

  it("K-02: deliverCredentialSyncEnvelopeViaOwner serializes concurrent deliveries per dataDir so stale upserts cannot resurrect deleted credentials", async () => {
    vi.stubEnv("SYN_SECRET_STORE", "file");
    const root = makeTempDir("syn-csync-k02-");
    const dirSrc = path.join(root, "src");
    const dirDst = path.join(root, "dst");
    fs.mkdirSync(path.join(dirSrc, "account-gateway"), { recursive: true });
    fs.mkdirSync(path.join(dirDst, "account-gateway"), { recursive: true });

    const vaultSrc = new McpVault(path.join(dirSrc, "account-gateway"));
    vaultSrc.update("notion", { accessToken: "notion_tok_v1" });
    const envV1 = exportCredentialSyncEnvelope(dirSrc, "node-src");
    const envDel = {
      ...envV1,
      exportedAt: new Date(Date.now() + 10_000).toISOString(),
      mcpSecrets: [{ serviceId: "notion", updatedAt: new Date(Date.now() + 10_000).toISOString(), deleted: true }],
    };

    // Fake a running local owner endpoint with slow response on first delivery
    const storageId = randomUUID();
    const gwDirDst = path.join(dirDst, "account-gateway");
    fs.chmodSync(gwDirDst, 0o700);
    fs.writeFileSync(path.join(gwDirDst, "storage-id.json"), JSON.stringify({ storageId }), { mode: 0o600 });
    const ctx: Pick<CredentialSyncContext, "dir" | "control"> = {
      dir: dirDst,
      control: { accountGateway: { mcpUrl: "http://127.0.0.1:49999", storageId } } as any,
    };
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });
    const deliveryOrder: string[] = [];
    const fetchImpl: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { items?: Array<{ serviceId: string; deleted?: boolean }> };
      const isDelete = body.items?.some((i) => i.deleted === true);
      deliveryOrder.push(isDelete ? "delete-start" : "upsert-start");
      if (!isDelete) await firstGate;
      const res = applyMcpVaultSyncBundle(dirDst, body);
      deliveryOrder.push(isDelete ? "delete-end" : "upsert-end");
      return Response.json(res);
    };

    const pUpsert = deliverCredentialSyncEnvelopeViaOwner(ctx, envV1, { fetchImpl });
    const pDelete = deliverCredentialSyncEnvelopeViaOwner(ctx, envDel, { fetchImpl });
    // Yield a macrotask so the serialized first delivery enters fetchImpl and blocks on firstGate
    await new Promise((r) => setTimeout(r, 10));
    expect(deliveryOrder).toEqual(["upsert-start"]);
    releaseFirst();
    await Promise.all([pUpsert, pDelete]);
    expect(deliveryOrder).toEqual(["upsert-start", "upsert-end", "delete-start", "delete-end"]);
    expect(new McpVault(path.join(dirDst, "account-gateway")).get("notion")).toBeUndefined();
  });

  it("K-03: reconcileActiveJobStatus merges inside lock without clobbering concurrent mergeFleetJobTarget terminal state", async () => {
    const dataDir = makeTempDir("syn-fleet-k03-");
    const job: FleetUpgradeJob = {
      jobId: "job-k03",
      planDigest: "a".repeat(64),
      targetVersion: "0.3.6",
      previousVersion: "0.3.5",
      status: "running",
      currentStage: "desktop",
      startedAt: "2026-12-10T00:00:00.000Z",
      updatedAt: "2026-12-10T00:00:00.000Z",
      stages: createInitialFleetStages(),
      targets: [
        { nodeId: "wsl-1", label: "WSL", platform: "wsl", strategy: "wsl-systemd-detached", status: "running", previousVersion: "0.3.5", activeVersion: "0.3.5", rolledBack: false },
        { nodeId: "mac-1", label: "Mac", platform: "darwin", strategy: "mac-app-atomic", status: "running", previousVersion: "0.3.5", activeVersion: "0.3.5", rolledBack: false },
      ],
    };
    upsertFleetJob(dataDir, job);

    let releaseProbe!: () => void;
    const probeBarrier = new Promise<void>((r) => {
      releaseProbe = r;
    });
    const definitions: CapabilityDefinition[] = [];
    registerFleetUpgradeCapabilities({
      dir: dataDir,
      machine: { machineId: "wsl-1", label: "WSL", osKind: "wsl", isLocal: true } as any,
      definitions,
      nodeConfigs: () => [],
      getBaseUrl: () => "http://127.0.0.1:18940",
      nodeStatus: async () => {
        await probeBarrier;
        return {
          localNodeId: "wsl-1",
          nodes: [
            { nodeId: "wsl-1", label: "WSL", baseUrl: "http://127.0.0.1:18940", isLocal: true, online: true, version: "0.3.6", osKind: "wsl" },
            { nodeId: "mac-1", label: "Mac", baseUrl: "http://100.64.0.2:18940", isLocal: false, online: false, version: "0.3.5", osKind: "mac" },
          ],
        };
      },
    });
    const statusCap = definitions.find((d) => d.id === "fleet_upgrade_status")!;
    const statusPromise = statusCap.handler({}, {} as any);

    // Concurrent failure lands via mergeFleetJobTarget while nodeStatus probe is awaiting
    await Promise.resolve();
    mergeFleetJobTarget(dataDir, "job-k03", "mac-1", { status: "failed", detail: "mac updater failed" }, { error: "mac updater failed" });

    releaseProbe();
    const statusRes = (await statusPromise) as { activeJob: FleetUpgradeJob | null; history: FleetUpgradeJob[] };
    const finalJob = readFleetJobStore(dataDir).activeJob!;
    expect(statusRes.activeJob?.status).toBe("failed");
    expect(finalJob.status).toBe("failed");
    expect(finalJob.error).toBe("mac updater failed");
    expect(finalJob.targets.find((t) => t.nodeId === "mac-1")?.status).toBe("failed");
    expect(finalJob.targets.find((t) => t.nodeId === "wsl-1")?.status).toBe("succeeded");
  });
});
