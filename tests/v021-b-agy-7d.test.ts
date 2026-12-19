import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { agyUsage, NativeAdapters, parseOfficialAgyUsage } from "../src/account-gateway/nativeAdapters";
import type { AccountVault } from "../src/account-gateway/accountVault";
import { displayQuotaWindows } from "../src/renderer/store/quotaDisplay";
import { QuotaMeter } from "../src/renderer/widgets/AccountCard/QuotaMeter";

const envelope = { status: "SUCCESS", num_turns: 0, usage: { total_tokens: 0 }, command: { name: "usage", data: { groups: [
  { name: "ignored", buckets: ["gemini-5h", "gemini-weekly", "3p-5h", "3p-weekly"].map((id, i) =>
    ({ id, remaining_fraction: (i + 1) / 4, reset_time: "2030-01-01T00:00:00Z" })) },
  { name: "Other", buckets: [{ id: "x", window: "weekly", remaining_fraction: 0.5 },
    { id: "short", window: "5h", remaining_fraction: 0 },
    { id: "bad", window: "5h", remaining_fraction: true }] },
] } } };

it("accepts only successful zero-token official usage envelopes and numeric quota buckets", () => {
  expect(agyUsage(envelope).windows.map(w => [w.pool, w.name, w.remainingPct])).toEqual([
    ["Gemini", "5 hours", 25], ["Gemini", "7 days", 50], ["Claude & GPT", "5 hours", 75],
    ["Claude & GPT", "7 days", 100], ["Other", "7 days", 50], ["Other", "5 hours", 0],
  ]);
  expect(parseOfficialAgyUsage({...envelope,num_turns:1})).toEqual(parseOfficialAgyUsage(envelope));
  for (const change of [{ status: "ERROR" }, { usage: { total_tokens: "0" } }, { command: { ...envelope.command, name: "chat" } }])
    expect(parseOfficialAgyUsage({ ...envelope, ...change })).toEqual([]);
});

it.each(["weekly", "short", "offline"])("uses private CLI storage and falls back to current-window Cloud quota (%s)", async mode => {
  const dataDir = fs.mkdtempSync(join(tmpdir(), "syn-weekly-test-"));
  let home = "";
  const runner = vi.fn(async (binary: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) => {
    home = cwd;
    expect(binary).toBe("fixture-cli");
    expect(args).toEqual(["-p", "/usage", "--output-format", "json", "--print-timeout", "30s"]);
    expect(env).toMatchObject({ HOME: cwd, USERPROFILE: cwd, GEMINI_HOME: join(cwd, ".gemini"),
      AGY_ACP_FORCE_FILE_STORAGE: "1", AGY_CLI_DISABLE_AUTO_UPDATE: "true", BROWSER: "/usr/bin/true" });
    expect(env.UNRELATED_SECRET).toBeUndefined();
    const dir = join(cwd, ".gemini", "antigravity-cli"), token = join(dir, "antigravity-oauth-token");
    expect([cwd, dir, token].map(p => fs.statSync(p).mode & 0o777)).toEqual([0o700, 0o700, 0o600]);
    expect(JSON.parse(fs.readFileSync(token, "utf8")).token.access_token).toBe("fixture-lease");
    if (mode === "offline") throw Error("private OAuth failure");
    if (mode === "weekly") return JSON.stringify(envelope);
    return JSON.stringify({ ...envelope, command: { name: "usage", data: { groups: [
      { buckets: [{ id: "gemini-5h", remaining_fraction: 0.6 }] },
    ] } } });
  });
  const cloud = vi.fn(async () => Response.json({ models: { "gemini-pro": { quotaInfo: {
    remainingFraction: 0.4, resetTime: "2099-01-01T00:00:00Z",
  } } } }));
  const vault = {
    paths: { dataDir },
    issueLease: async () => ({
      access: "fixture-lease",
      accountId: "fixture",
      expiryTimestamp: Math.floor(Date.now() / 1000) + 3600,
    }),
    revokeLease: vi.fn(),
  };
  try {
    const adapters = new NativeAdapters(vault as unknown as AccountVault, { lennyHome: dataDir, agyBinary: "fixture-cli",
      agyRunner: runner, fetch: cloud, env: { UNRELATED_SECRET: "private" } });
    const { windows } = await adapters.collect("antigravity", "fixture");
    expect(runner).toHaveBeenCalledOnce();
    expect(fs.existsSync(home)).toBe(false);
    expect(cloud).toHaveBeenCalledOnce();
    expect(windows.some(w => w.name === "7 days")).toBe(mode === "weekly");
    expect(windows.find(w => w.pool === "Gemini" && w.name === "5 hours")?.remainingPct)
      .toBe(mode === "offline" ? 40 : mode === "short" ? 60 : 25);
  } finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
});

it.each([true, false])("renders missing weekly meters in muted text without a fabricated percentage (compact=%s)", compact => {
  const ws = displayQuotaWindows("agy", [{ id: "Gemini · 7 days", label: "Gemini · 7 天", leftPct: null }]);
  expect(ws).toHaveLength(1);
  for (const w of ws) {
    const html = renderToStaticMarkup(createElement(QuotaMeter, { label: w.label, pct: w.leftPct, compact }));
    expect(html).toMatch(/text-muted-foreground[^>]*>未读到/);
    expect(html).toContain("7 天额度暂不可读");
    expect(html).not.toContain("100%");
  }
});

it.each(["both", "short", "cloud-only", "cli-only", "short-only"])("merges first-read quota and model metadata by family and period (%s)", async mode => {
  const dataDir = fs.mkdtempSync(join(tmpdir(), "syn-first-quota-"));
  const runner = async () => {
    if (mode === "cloud-only") throw Error("private CLI failure");
    const buckets = [{ id: "gemini-5h", remaining_fraction: 0.25 }];
    if (mode !== "short" && mode !== "short-only") buckets.push({ id: "gemini-weekly", remaining_fraction: 0.75 });
    return JSON.stringify({ ...envelope, command: { name: "usage", data: { groups: [{ buckets }] } } });
  };
  const cloud = vi.fn(async () => {
    if (mode === "cli-only" || mode === "short-only") throw Error("private Cloud failure");
    return Response.json({ planType: "pro", models: { "gemini-pro": { quotaInfo: { remainingFraction: 0.4 } },
      "claude-sonnet": { quotaInfo: { windows: [{ windowSeconds: 604800, remainingFraction: 0.65 }] } } } });
  });
  const vault = {
    paths: { dataDir },
    issueLease: async () => ({
      access: "synthetic-lease",
      accountId: "fixture",
      expiryTimestamp: Math.floor(Date.now() / 1000) + 3600,
    }),
    revokeLease: vi.fn(),
  };
  try {
    const adapters = new NativeAdapters(vault as unknown as AccountVault, { lennyHome: dataDir, agyRunner: runner, fetch: cloud });
    const quota = await adapters.collect("antigravity", "fixture");
    expect(cloud).toHaveBeenCalledOnce();
    const actual = quota.windows.map(w => [w.pool, w.name, w.remainingPct]);
    expect(actual).toContainEqual(["Gemini", "5 hours", mode === "cloud-only" ? 40 : 25]);
    if (mode === "both" || mode === "cli-only") expect(actual).toContainEqual(["Gemini", "7 days", 75]);
    else expect(actual.some(([pool, name]) => pool === "Gemini" && name === "7 days")).toBe(false);
    if (mode === "cli-only" || mode === "short-only") expect(quota.models).toBeUndefined();
    else {
      expect(quota).toMatchObject({ plan: "pro", models: ["claude-sonnet", "gemini-pro"] });
      expect(actual).toContainEqual(["Claude & GPT", "7 days", 65]);
    }
  } finally { fs.rmSync(dataDir, { recursive: true }); }
});

it("keeps an unlabeled secondary reading short without fabricating missing weekly slots in displayQuotaWindows", () => {
  const { windows } = agyUsage({ models: { "gemini-pro": { quotaInfo: { secondary: { remainingFraction: 1 } } } } });
  expect(windows.map(w => [w.name, w.remainingPct])).toEqual([["5 hours", 100]]);
  const shown = displayQuotaWindows("agy", windows.map(w => ({ id: w.pool + w.name, label: w.pool + " " + w.name, leftPct: w.remainingPct ?? null })));
  expect(shown).toHaveLength(1);
  expect(shown[0]?.leftPct).toBe(100);
  const html = renderToStaticMarkup(createElement(QuotaMeter, { windowId: "Gemini7 days", label: "额度", pct: null }));
  expect(html).toContain("未读到");
  expect(html).toContain("7 天额度暂不可读");
  expect(html).not.toContain("100%");
});

it("discovers the executable in .local/bin when the platform record is invalid and PATH has no wrapper", async () => {
  const dataDir = fs.mkdtempSync(join(tmpdir(), "syn-agy-discovery-"));
  const dir = join(dataDir, ".local/bin"), executable = join(dir, "agy-bin");
  const vault = {
    paths: { dataDir },
    issueLease: async () => ({
      access: "synthetic",
      accountId: "fixture",
      expiryTimestamp: Math.floor(Date.now() / 1000) + 3600,
    }),
    revokeLease: vi.fn(),
  };
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(executable, "fixture only", { mode: 0o700 });
    fs.writeFileSync(join(dataDir, "platform.json"), "{");
    const runner = vi.fn(async () => JSON.stringify(envelope));
    const adapters = new NativeAdapters(vault as unknown as AccountVault, { lennyHome: dataDir,
      env: { HOME: dataDir, PATH: dataDir }, agyRunner: runner, fetch: async () => Response.json({}) });
    await adapters.collect("antigravity", "fixture");
    expect(runner).toHaveBeenCalledWith(executable, expect.any(Array), expect.not.stringMatching(/^$/),
      expect.objectContaining({ HOME: expect.not.stringMatching(/syn-agy-discovery/) }));
  } finally { fs.rmSync(dataDir, { recursive: true }); }
});
