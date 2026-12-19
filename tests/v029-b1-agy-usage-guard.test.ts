import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AccountVault } from "../src/account-gateway/accountVault";
import { NativeAdapters, runAgyProbe } from "../src/account-gateway/nativeAdapters";

const officialEnvelope = {
  status: "SUCCESS",
  num_turns: 0,
  usage: { total_tokens: 0 },
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini",
          buckets: [
            { id: "gemini-5h", remaining_fraction: 0.85 },
            { id: "gemini-weekly", remaining_fraction: 0.9 },
          ],
        },
      ],
    },
  },
};

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("v0.2.9-b1 AGY officialUsage expiry guard and OAuth abort", () => {
  it.each([
    { label: "4m59s remaining (299s)", offsetSec: 299 },
    { label: "missing expiryTimestamp (undefined)", offsetSec: undefined },
    { label: "zero expiryTimestamp (0)", offsetSec: 0 },
  ])("skips agy-bin CLI and uses HTTP fetchAvailableModels fallback when $label", async ({ offsetSec }) => {
    const dataDir = makeTempDir("syn-agy-guard-skip-");
    const runner = vi.fn(async () => JSON.stringify(officialEnvelope));
    const cloud = vi.fn(async () =>
      Response.json({
        planType: "pro",
        models: {
          "gemini-pro": { quotaInfo: { remainingFraction: 0.42, resetTime: "2099-01-01T00:00:00Z" } },
        },
      }),
    );
    const expiryTimestamp =
      offsetSec === undefined ? undefined : offsetSec === 0 ? 0 : Math.floor(Date.now() / 1000) + offsetSec;
    const vault = {
      paths: { dataDir },
      issueLease: async () => ({
        access: "fixture-short-access",
        accountId: "fixture@example.com",
        ...(expiryTimestamp !== undefined ? { expiryTimestamp } : {}),
      }),
      revokeLease: vi.fn(),
    };

    const adapters = new NativeAdapters(vault as unknown as AccountVault, {
      lennyHome: dataDir,
      agyBinary: "fixture-cli",
      agyRunner: runner,
      fetch: cloud,
    });

    const quota = await adapters.collect("antigravity", "fixture@example.com");
    expect(runner).toHaveBeenCalledTimes(0);
    expect(cloud).toHaveBeenCalledTimes(1);
    expect(quota.lastError).toBeUndefined();
    expect(quota.windows).toEqual(
      expect.arrayContaining([expect.objectContaining({ pool: "Gemini", name: "5 hours", remainingPct: 42 })]),
    );
  });

  it.each([361, 600])("invokes agyRunner normally when remaining lifetime >= 6 min (%ss)", async (offsetSec) => {
    const dataDir = makeTempDir("syn-agy-guard-allow-");
    const runner = vi.fn(async () => JSON.stringify(officialEnvelope));
    const cloud = vi.fn(async () =>
      Response.json({
        planType: "pro",
        models: {
          "gemini-pro": { quotaInfo: { remainingFraction: 0.4 } },
        },
      }),
    );
    const vault = {
      paths: { dataDir },
      issueLease: async () => ({
        access: "fixture-fresh-access",
        accountId: "fixture@example.com",
        expiryTimestamp: Math.floor(Date.now() / 1000) + offsetSec,
      }),
      revokeLease: vi.fn(),
    };

    const adapters = new NativeAdapters(vault as unknown as AccountVault, {
      lennyHome: dataDir,
      agyBinary: "fixture-cli",
      agyRunner: runner,
      fetch: cloud,
    });

    const quota = await adapters.collect("antigravity", "fixture@example.com");
    expect(runner).toHaveBeenCalledTimes(1);
    expect(cloud).toHaveBeenCalledTimes(1);
    expect(quota.windows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ pool: "Gemini", name: "5 hours", remainingPct: 85 }),
        expect.objectContaining({ pool: "Gemini", name: "7 days", remainingPct: 90 }),
      ]),
    );
  });

  it.each([
    {
      name: "stderr Google OAuth URL (real agy-bin format)",
      stream: "stderr",
      chunks: [
        "Authentication required. Please visit the URL to log in:\n",
        "  https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=test\n",
      ],
    },
    {
      name: "stdout split chunks with Opening browser / Sign in with Google",
      stream: "stdout",
      chunks: ["Preparing auth... Opening bro", "wser for Sign in with Google\n"],
    },
    {
      name: "stderr Please open the following URL",
      stream: "stderr",
      chunks: ["Please open the following URL in your browser: https://example.test/oauth2/auth?x=1\n"],
    },
  ])("runAgyProbe aborts immediately without waiting 30s on $name", async ({ stream, chunks }) => {
    const cwd = makeTempDir("syn-agy-probe-abort-");
    const script = join(cwd, "fake-agy.mjs");
    fs.writeFileSync(
      script,
      [
        "const chunks = JSON.parse(process.argv[2]);",
        "const target = process.argv[3] === 'stderr' ? process.stderr : process.stdout;",
        "for (const c of chunks) target.write(c);",
        "setTimeout(() => {}, 30000);",
      ].join("\n"),
    );

    const started = Date.now();
    await expect(runAgyProbe(process.execPath, [script, JSON.stringify(chunks), stream], cwd, { ...process.env })).rejects.toThrow(
      /OAuth login required/,
    );
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("NativeAdapters.collect kills OAuth-hanging child immediately and still returns HTTP fallback quota", async () => {
    const dataDir = makeTempDir("syn-agy-probe-e2e-");
    const fakeBin = join(dataDir, "fake-agy.sh");
    fs.writeFileSync(
      fakeBin,
      [
        "#!/bin/sh",
        "echo 'Authentication required. Please visit the URL to log in:' >&2",
        "echo '  https://accounts.google.com/o/oauth2/auth?client_id=mock' >&2",
        "sleep 30",
      ].join("\n"),
      { mode: 0o755 },
    );
    const cloud = vi.fn(async () =>
      Response.json({
        models: {
          "gemini-pro": { quotaInfo: { remainingFraction: 0.67 } },
        },
      }),
    );
    const vault = {
      paths: { dataDir },
      issueLease: async () => ({
        access: "fixture-valid-access",
        accountId: "fixture@example.com",
        expiryTimestamp: Math.floor(Date.now() / 1000) + 600,
      }),
      revokeLease: vi.fn(),
    };
    const adapters = new NativeAdapters(vault as unknown as AccountVault, {
      lennyHome: dataDir,
      agyBinary: fakeBin,
      fetch: cloud,
    });

    const started = Date.now();
    const quota = await adapters.collect("antigravity", "fixture@example.com");
    expect(Date.now() - started).toBeLessThan(2000);
    expect(quota.windows).toEqual(
      expect.arrayContaining([expect.objectContaining({ pool: "Gemini", name: "5 hours", remainingPct: 67 })]),
    );
    expect(quota.lastError).toContain("OAuth login required");
  });
});
