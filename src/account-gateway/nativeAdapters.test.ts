import fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { setAccountRenewalOwner } from "../shared/renewalOwnership";
import { AccountVault, maskAccountSecrets, type NativeProvider } from "./accountVault";
import { detectNativeProtocolEndpoint, extractNativeProtocolMeta } from "./lenny/nativeProtocol";
import { NativeAdapters } from "./nativeAdapters";

const ids: Record<NativeProvider, string> = {
  codex: "test-codex",
  antigravity: "test-agy",
  devin: "test-devin",
  factory: "test-factory",
  cursor: "test-cursor",
};
const endpoints = { SYN_CODEX_OAUTH_URL: "http://localhost/mock/openai", SYN_CODEX_USAGE_URL: "http://localhost/mock/wham",
  SYN_AGY_OAUTH_URL: "http://localhost/mock/google", SYN_AGY_QUOTA_URL: "http://localhost/mock/quota" };
const jwt = (exp: number) => "e30." + Buffer.from(JSON.stringify({ exp })).toString("base64url") + ".fake-signature";
function fixture(fetch: typeof globalThis.fetch, overrides: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}) {
  vi.stubEnv("SYN_SECRET_STORE", "file");
  const dataDir = fs.mkdtempSync(join(tmpdir(), "syn-native-")), stateDir = join(dataDir, "state"), lennyHome = join(dataDir, "lenny");
  onTestFinished(() => fs.rmSync(dataDir, { force: true, recursive: true }));
  const vault = new AccountVault({ dataDir, stateDir }, (...args) => adapters.renew(...args));
  const adapters: NativeAdapters = new NativeAdapters(vault, { lennyHome, fetch, ...overrides, env: { ...endpoints, ...overrides.env } });
  const add = (provider: NativeProvider, auth: Record<string, unknown>, owner = "syn-gateway" as "syn-gateway" | "magpie") => {
    vault.upsert({ provider, accountId: ids[provider] }, auth);
    setAccountRenewalOwner(dataDir, { provider, accountId: ids[provider], owner });
  };
  return { vault, adapters, add, stateDir, lennyHome };
}
afterEach(() => vi.unstubAllEnvs());

it("rotates Codex credentials once across lease and timer callers (F14), deriving expiry from JWT and collecting wham usage", async () => {
  const exp = Math.floor(Date.now() / 1000) + 7200, access = jwt(exp);
  const reset = exp + 18000;
  const refresh = "synthetic-codex-before-rotation", rotated = "synthetic-codex-after-rotation";
  const request = vi.fn<typeof fetch>(async (url, init) => {
    if (url === endpoints.SYN_CODEX_OAUTH_URL) {
      expect(init?.method).toBe("POST");
      expect(init?.redirect).toBe("error");
      expect(Object.fromEntries(init?.body as URLSearchParams)).toEqual({ grant_type: "refresh_token", client_id: "app_EMoamEEZ73f0CkXaXp7hrann",
        refresh_token: refresh, scope: "openid profile email" });
      return Response.json({ access_token: access, expires_in: 10800, id_token: "fixture-new-id-claim", refresh_token: rotated });
    }
    expect(url).toBe(endpoints.SYN_CODEX_USAGE_URL);
    expect(init?.method).toBe("GET");
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer " + access);
    expect(new Headers(init?.headers).get("ChatGPT-Account-Id")).toBe("workspace-fixture");
    return Response.json({ plan_type: "plus", rate_limit: { primary_window: { used_percent: 10, reset_at: reset },
      secondary_window: { used_percent: 55, reset_at: String(reset + 600000) } } });
  });
  const f = fixture(request), identity = { provider: "codex", accountId: ids.codex };
  f.add("codex", { tokens: { access_token: "fixture-old-access", refresh_token: refresh, id_token: "fixture-old-id-claim", account_id: "workspace-fixture" } });
  const old = f.vault.beginAuthOp("codex", ids.codex);
  f.vault.cancelAuthOp(old.opId);
  const req = { ...identity, requester: "consumer", ttlSec: 60 };
  const [a, b] = await Promise.all([f.vault.issueLease(req), f.vault.issueLease(req), f.adapters.renew("codex", ids.codex)]);
  expect(request).toHaveBeenCalledTimes(1);
  for (const lease of [a, b]) expect(lease).toMatchObject({ access, idToken: "fixture-new-id-claim", chatgptAccountId: "workspace-fixture",
    renewable: false, lastRefresh: expect.any(String), expiryTimestamp: exp });
  expect(f.vault.getAuth("codex", ids.codex)).toMatchObject({ expires: exp * 1000, refresh: rotated });
  const after = f.vault.beginAuthOp("codex", ids.codex);
  expect(after.authEpoch).toBe(old.authEpoch + 1);
  expect(() => f.vault.commitAuthOp("codex", ids.codex, after.opId, old.authEpoch, { refresh })).toThrow(/Stale auth write/);
  f.vault.cancelAuthOp(after.opId);
  expect(maskAccountSecrets(access + " " + rotated)).toBe("[REDACTED] [REDACTED]");
  expect(await f.adapters.collect("codex", ids.codex)).toMatchObject({ ...identity, plan: "plus", windows: [
    { name: "5 hours", remainingPct: 90, resetsAt: new Date(reset * 1000).toISOString() },
    { name: "7 days", remainingPct: 45, resetsAt: new Date((reset + 600000) * 1000).toISOString() },
  ] });
});

it("reads Antigravity client configuration in env, private file, then installed-app source order, retaining refresh and project", async () => {
  const secret = "synthetic-client-config-from-environment", fromFile = "synthetic-client-config-from-file", fromSource = "synthetic-client-config-from-source";
  const env: NodeJS.ProcessEnv = { SYN_AGY_OAUTH_CLIENT_ID: "installed-env", SYN_AGY_OAUTH_CLIENT_SECRET: secret };
  const forms: Record<string, string>[] = [];
  const f = fixture(async (url, init) => {
    expect(url).toBe(endpoints.SYN_AGY_OAUTH_URL);
    expect(init?.method).toBe("POST");
    forms.push(Object.fromEntries(init?.body as URLSearchParams));
    return Response.json({ access_token: "synthetic-google-access", expires_in: 3600, id_token: "synthetic-google-id-claim" });
  }, { env });
  const source = join(f.lennyHome, "adapters/agy/agy_account_router.py"), config = join(f.stateDir, "agy-oauth-client.json");
  fs.mkdirSync(dirname(source), { recursive: true });
  fs.writeFileSync(source, ['OAUTH_CLIENT_ID = (', '    "installed-source"', ')', 'OAUTH_CLIENT_SECRET = "' + fromSource + '"', 'raise RuntimeError()', ''].join("\n"));
  f.add("antigravity", { refresh: "synthetic-google-refresh|fixture-project" });
  fs.writeFileSync(config, JSON.stringify({ client_id: "installed-file", client_secret: fromFile }), { mode: 0o600 });
  // The options object is merged into the adapter env; use new adapters for alternate configurations.
  await f.adapters.renew("antigravity", ids.antigravity);
  const withoutEnv = (fetcher: typeof fetch) => new NativeAdapters(f.vault, { lennyHome: f.lennyHome, env: endpoints, fetch: fetcher });
  const alt = withoutEnv(async (_url, init) => {
    forms.push(Object.fromEntries(init?.body as URLSearchParams));
    return Response.json({ access_token: "synthetic-google-access", expires_in: 3600,
      refresh_token: forms.length === 3 ? "synthetic-google-rotated-refresh" : undefined });
  });
  await alt.renew("antigravity", ids.antigravity, Infinity);
  fs.chmodSync(config, 0o644);
  await expect(alt.renew("antigravity", ids.antigravity, Infinity)).rejects.toMatchObject({ statusCode: 409 });
  fs.unlinkSync(config);
  await alt.renew("antigravity", ids.antigravity, Infinity);
  expect(forms).toEqual([["installed-env", secret], ["installed-file", fromFile], ["installed-source", fromSource]].map(([client_id, client_secret]) => ({
    client_id, client_secret, refresh_token: "synthetic-google-refresh", grant_type: "refresh_token",
  })));
  expect(f.vault.getAuth("antigravity", ids.antigravity)).toMatchObject({ access: "synthetic-google-access", idToken: "synthetic-google-id-claim",
    project: "fixture-project", refresh: "synthetic-google-rotated-refresh", expires: expect.any(Number) });
  expect(maskAccountSecrets([secret, fromFile, fromSource].join(" "))).toBe("[REDACTED] [REDACTED] [REDACTED]");
});

it("normalizes Cloud Code Assist model and pool quota conservatively, without inventing windows or forwarding secrets", async () => {
  const resetTime = "2030-03-05T05:00:00.000Z";
  const f = fixture(async (url, init) => {
    expect(url).toBe(endpoints.SYN_AGY_QUOTA_URL);
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer fixture-quota-access");
    expect(new Headers(init?.headers).get("User-Agent")).toBe("antigravity");
    expect(JSON.parse(String(init?.body))).toEqual({ project: "aicode-consumers" });
    return Response.json({ planType: "pro", models: {
      "gemini-pro": { quotaInfo: { remainingFraction: 0.75, resetTime } },
      "gemini-flash": { quotaInfo: { remainingFraction: 0.5, resetTime } },
      "claude-sonnet": { quotaInfo: { windows: { primary: { remainingFraction: 0.25, resetTime }, secondary: { remainingFraction: 0.45, resetTime } } } },
      "gpt-oss": { quotaInfo: { remainingFraction: 0.55, resetTime } },
      "fixture-quota-access": {},
    }, buckets: [{ modelId: "gemini-pro", remainingFraction: 0.65, windowSeconds: 604800, resetTime }], id_token: "synthetic-quota-secret" });
  });
  f.add("antigravity", { access: "fixture-quota-access", refresh: "fixture-quota-refresh", expires: Date.now() + 7200000 }, "magpie");
  const result = await f.adapters.collect("antigravity", ids.antigravity);
  expect(result).toMatchObject({ plan: "pro", models: ["claude-sonnet", "gemini-flash", "gemini-pro", "gpt-oss"], windows: [
    { pool: "Gemini", name: "5 hours", remainingPct: 50, resetsAt: resetTime },
    { pool: "Claude & GPT", name: "5 hours", remainingPct: 25 },
    // O2.1 / P1-09: secondary without explicit period does not invent 7 days
    { pool: "Gemini", name: "7 days", remainingPct: 65 },
  ] });
  expect(JSON.stringify(result)).not.toContain("synthetic-quota-secret");
});

it("D3: renews despite future explicit expiry when the JWT is expired, then bounds the lease by expires_in", async () => {
  const now = Math.floor(Date.now() / 1000);
  const access = jwt(now + 7200);
  const request = vi.fn<typeof fetch>(async () => Response.json({ access_token: access, expires_in: 3600 }));
  const f = fixture(request);
  f.add("codex", { access: jwt(now - 1), expires: now + 7200, refresh: "synthetic-expiry-fixture-refresh" });
  expect(f.vault.getAuth("codex", ids.codex)?.expires).toBe((now - 1) * 1000);
  const lease = await f.vault.issueLease({ provider: "codex", accountId: ids.codex, requester: "fixture", ttlSec: 90 });
  expect(request).toHaveBeenCalledTimes(1);
  expect(lease).toMatchObject({ access, expiryTimestamp: Math.floor(f.vault.getAuth("codex", ids.codex)?.expires / 1000) });
  expect(lease.expiryTimestamp).toBeLessThan(now + 7200);
  expect(lease.expiryTimestamp).toBeGreaterThanOrEqual(now + 3600);
});

it("D6: accepts spaced window names in Cloud Code Assist", async () => {
  const f = fixture(async () => Response.json({ pools: { gemini: { windows: [
    { period: "5 hours", remainingFraction: 0.5 }, { period: "7 days", remainingFraction: 0.75 },
  ] } } }));
  f.add("antigravity", { access: "fixture-space-window-token", expires: Date.now() + 7200000 });
  expect((await f.adapters.collect("antigravity", ids.antigravity)).windows).toMatchObject([
    { pool: "Gemini", name: "5 hours", remainingPct: 50 }, { pool: "Gemini", name: "7 days", remainingPct: 75 },
  ]);
});

it("D6: strips the models/ resource prefix from discovered model IDs", async () => {
  const f = fixture(async () => Response.json({ models: { "models/gemini-4-pro": { quotaInfo: { remainingFraction: 0.75 } } } }));
  f.add("antigravity", { access: "fixture-prefixed-model-token", expires: Date.now() + 7200000 });
  expect(await f.adapters.collect("antigravity", ids.antigravity)).toMatchObject({ models: ["gemini-4-pro"], windows: [{ pool: "Gemini" }] });
});

it("D6: Codex window duration overrides position and unknown positive durations are display-only", async () => {
  const data = { rate_limit: {
    primary_window: { limit_window_seconds: 604800, used_percent: 25 },
    secondary_window: { limit_window_seconds: 18000, used_percent: 50 },
  } };
  const f = fixture(async () => Response.json(data));
  f.add("codex", { access: "fixture-window-codex-access", chatgptAccountId: "fixture-window-org", expires: Date.now() + 7200000 });
  expect((await f.adapters.collect("codex", ids.codex)).windows).toMatchObject([
    { name: "7 days", remainingPct: 75 }, { name: "5 hours", remainingPct: 50 },
  ]);
  data.rate_limit.primary_window.limit_window_seconds = 86400;
  const dayWindows = (await f.adapters.collect("codex", ids.codex)).windows;
  expect(dayWindows).toMatchObject([{ name: "24 hours", remainingPct: 75 }, { name: "5 hours", remainingPct: 50 }]);
  data.rate_limit.primary_window.limit_window_seconds = 60;
  const windows = (await f.adapters.collect("codex", ids.codex)).windows;
  expect(windows).toMatchObject([{name:"60 seconds",remainingPct:75},{name:"5 hours",remainingPct:50}]);
  const {modelWindows} = await import("../infra/gateway/ssot");
  expect(modelWindows("codex",windows.map(w=>({id:w.name,label:w.name,remainingPct:w.remainingPct!,resetsAt:null})))).toHaveLength(1);
});

it("enforces a hard deadline through body parsing and blocks Claude Team without a network call", async () => {
  let signal: AbortSignal | null | undefined;
  const request = vi.fn<typeof fetch>(async (_url, init) => {
    signal = init?.signal;
    return new Response(new ReadableStream({ start() {} }));
  });
  const f = fixture(request, { timeoutMs: 20 });
  await expect(f.adapters.renew("plugin:claude-team", "fixture")).rejects.toMatchObject({ statusCode: 403 });
  await expect(f.adapters.collect("Claude Team", "fixture")).rejects.toMatchObject({ statusCode: 403 });
  expect(request).not.toHaveBeenCalled();
  f.add("codex", { refresh: "synthetic-timeout-refresh" });
  await expect(f.adapters.renew("codex", ids.codex)).rejects.toMatchObject({ statusCode: 504 });
  expect(signal?.aborted).toBe(true);
  expect(f.vault.hasAccountAuthOp("codex", ids.codex)).toBe(false);
});

it("retains a rotated refresh token even if a success response lacks a usable access expiry", async () => {
  const f = fixture(async () => Response.json({ access_token: "fixture-unusable-access", refresh_token: "fixture-recovered-rotation" }));
  f.add("codex", { refresh: "fixture-replaced-rotation" });
  await expect(f.adapters.renew("codex", ids.codex)).rejects.toMatchObject({ statusCode: 502 });
  expect(f.vault.getAuth("codex", ids.codex)?.refresh).toBe("fixture-recovered-rotation");
});

it("sends { credit_id } (never card_id) when consuming a Codex reset credit and surfaces redacted non-2xx error details", async () => {
  const consumeCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const f = fixture(async (url, init) => {
    const u = String(url);
    if (u.includes("/consume")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      consumeCalls.push({ url: u, body });
      if (body.credit_id === "bad-credit") {
        return Response.json(
          { error: { message: "credit_id already redeemed with Bearer sk-secret-token-1234567890" } },
          { status: 400 },
        );
      }
      return Response.json({ ok: true });
    }
    return Response.json({ plan_type: "plus", rate_limit: { primary_window: { used_percent: 5 } } });
  }, {
    env: {
      SYN_CODEX_RESET_CONSUME_URL: "http://localhost/mock/reset/consume",
    },
  });
  f.add("codex", { access: "fixture-codex-reset-access", chatgptAccountId: "workspace-reset", expires: Date.now() + 7200_000 });

  await f.adapters.consumeResetCredit(ids.codex, { cardId: "cred-123", confirmed: true });
  expect(consumeCalls).toHaveLength(1);
  expect(consumeCalls[0].body).toEqual({ credit_id: "cred-123" });
  expect(consumeCalls[0].body).not.toHaveProperty("card_id");

  await expect(f.adapters.consumeResetCredit(ids.codex, { cardId: "bad-credit", confirmed: true })).rejects.toSatisfy((err: Error & { statusCode?: number }) => {
    expect(err.statusCode).toBe(400);
    expect(err.message).toContain("HTTP 400");
    expect(err.message).toContain("credit_id already redeemed");
    expect(err.message).not.toContain("sk-secret-token-1234567890");
    return true;
  });
});

it("P2-1: extractNativeProtocolMeta does not treat non-image inlineData/inline_data (PDF/audio) as requiresImage", () => {
  const match = detectNativeProtocolEndpoint("/v1beta/models/gemini-2.5-pro:generateContent")!;
  expect(
    extractNativeProtocolMeta(match, {
      contents: [{ role: "user", parts: [{ inlineData: { mimeType: "application/pdf", data: "JVBERi0=" } }] }],
    }).requiresImage,
  ).toBe(false);
  expect(
    extractNativeProtocolMeta(match, {
      contents: [{ role: "user", parts: [{ inline_data: { mime_type: "audio/mp3", data: "SUQz" } }] }],
    }).requiresImage,
  ).toBe(false);
  expect(
    extractNativeProtocolMeta(match, {
      contents: [{ role: "user", parts: [{ inlineData: { mimeType: "image/png", data: "iVBORw0KGgo=" } }] }],
    }).requiresImage,
  ).toBe(true);
});
