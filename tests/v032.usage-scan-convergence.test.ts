import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as parsers from "../src/kernel/usage/parsers";
import {
  MAX_SCAN_CACHE_ENTRIES,
  USAGE_SCAN_RETENTION_MS,
  UsageScanner,
  type LogRoots,
} from "../src/kernel/usage/scan";
import { UsageService } from "../src/kernel/usage/usageService";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NOW = Date.parse("2026-10-21T12:00:00Z");

let root: string;
let logRoots: LogRoots;

function claudeRow(id: string, tsMs: number, inputTokens: number, outputTokens: number) {
  return {
    type: "assistant",
    timestamp: new Date(tsMs).toISOString(),
    sessionId: `session-${id}`,
    requestId: `req-${id}`,
    cwd: "/work",
    message: {
      id,
      model: "claude-sonnet",
      usage: {
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
    },
  };
}

function codexRows(id: string, tsMs: number, inputTokens: number, outputTokens: number) {
  const ts = new Date(tsMs).toISOString();
  return [
    { type: "session_meta", timestamp: ts, payload: { id: `codex-${id}`, cwd: "/work" } },
    { type: "turn_context", timestamp: ts, payload: { model: "gpt-5" } },
    {
      type: "token_usage_record",
      timestamp: ts,
      payload: {
        response_id: `resp-${id}`,
        usage: { input_tokens: inputTokens, output_tokens: outputTokens },
      },
    },
  ];
}

async function writeTranscript(relPath: string, rows: unknown[], ageMs: number): Promise<string> {
  const fullPath = join(root, relPath);
  await mkdir(dirname(fullPath), { recursive: true });
  await writeFile(fullPath, rows.map((row) => JSON.stringify(row)).join("\n"));
  const mtimeSec = (NOW - ageMs) / 1000;
  await utimes(fullPath, mtimeSec, mtimeSec);
  return fullPath;
}

async function settleSnapshot(scanner: UsageScanner, now: number, maxPolls = 100) {
  let snap = await scanner.snapshot(now);
  for (let i = 0; i < maxPolls && snap.partial; i++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    snap = await scanner.snapshot(now);
  }
  return snap;
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "v032-usage-convergence-"));
  logRoots = {
    claude: join(root, "claude"),
    codex: join(root, "codex"),
    lenny: join(root, "pi"),
    agy: join(root, "brain"),
    agyHomes: join(root, "homes"),
  };
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

describe("v0.3.2 usage scanner convergence & 90d retention", () => {
  it("exports aligned 90-day retention and raised cache capacity constants", () => {
    expect(USAGE_SCAN_RETENTION_MS).toBe(90 * DAY);
    expect(MAX_SCAN_CACHE_ENTRIES).toBeGreaterThanOrEqual(10_000);
  });

  it("excludes >90d files from discovery/pendingFiles and prunes stale >90d cache entries without rewriting on steady-state reads", async () => {
    const expired91d = await writeTranscript(
      "claude/expired-91d.jsonl",
      [claudeRow("exp-91", NOW - 91 * DAY, 500, 500)],
      91 * DAY,
    );
    const expired120d = await writeTranscript(
      "claude/expired-120d.jsonl",
      [claudeRow("exp-120", NOW - 120 * DAY, 500, 500)],
      120 * DAY,
    );
    const active60d = await writeTranscript(
      "claude/active-60d.jsonl",
      [claudeRow("act-60", NOW - 60 * DAY, 40, 10)],
      60 * DAY,
    );
    const active2h = await writeTranscript(
      "claude/active-2h.jsonl",
      [claudeRow("act-2h", NOW - 2 * HOUR, 20, 5)],
      2 * HOUR,
    );

    // Pre-seed cache with a stale >90d entry so we verify one-time pruning.
    const cachePath = join(root, "data", "usage-cache.json");
    await mkdir(dirname(cachePath), { recursive: true });
    await writeFile(
      cachePath,
      JSON.stringify({
        version: 1,
        files: [
          [
            expired120d,
            {
              mtimeMs: NOW - 120 * DAY,
              size: 123,
              records: [
                {
                  provider: "claude",
                  model: "claude-sonnet",
                  sessionId: "stale",
                  cwd: "/work",
                  ts: NOW - 120 * DAY,
                  uncachedInputTokens: 999,
                  cachedInputTokens: 0,
                  cacheCreationTokens: 0,
                  outputTokens: 1,
                  reasoningTokens: 0,
                  reportedCostUsd: 0,
                },
              ],
            },
          ],
        ],
      }),
    );

    const parseSpy = vi.spyOn(parsers, "parseTranscript");
    const scanner = new UsageScanner(cachePath, logRoots, { maxCacheEntries: 50, batchSize: 10 });

    const first = await settleSnapshot(scanner, NOW);
    expect(first.partial).toBe(false);
    expect(first.pendingFiles).toBe(0);
    expect(first.rows).toHaveLength(2);

    const parsedFiles = parseSpy.mock.calls.map(([transcript]) => transcript.path);
    expect(parsedFiles).not.toContain(expired91d);
    expect(parsedFiles).not.toContain(expired120d);
    expect(parsedFiles.sort()).toEqual([active2h, active60d].sort());

    const cacheAfterFirst = await stat(cachePath);
    parseSpy.mockClear();
    await new Promise((resolve) => setTimeout(resolve, 25));

    const second = await scanner.snapshot(NOW);
    expect(second.partial).toBe(false);
    expect(second.pendingFiles).toBe(0);
    expect(second.filesScanned).toBe(0);
    expect(second.cachedFiles).toBe(2);
    expect(parseSpy).not.toHaveBeenCalled();

    const cacheAfterSecond = await stat(cachePath);
    expect(cacheAfterSecond.ino).toBe(cacheAfterFirst.ino);
    expect(cacheAfterSecond.mtimeMs).toBe(cacheAfterFirst.mtimeMs);
  });

  it("converges in bounded iterations when active files exceed maxCacheEntries without eviction churn or cache rewrites", async () => {
    // 50 active files across two providers + 15 expired (>90d) files, with cap = 20 and batchSize = 6.
    const activeFiles: { path: string; ageMs: number }[] = [];
    for (let i = 0; i < 50; i++) {
      const ageMs = (i + 1) * DAY; // 1d .. 50d
      const isClaude = i % 2 === 0;
      const p = isClaude
        ? await writeTranscript(`claude/active-${i}.jsonl`, [claudeRow(`c-${i}`, NOW - ageMs, 10, 5)], ageMs)
        : await writeTranscript(`codex/active-${i}.jsonl`, codexRows(`x-${i}`, NOW - ageMs, 10, 5), ageMs);
      activeFiles.push({ path: p, ageMs });
    }
    for (let i = 0; i < 15; i++) {
      const ageMs = (91 + i) * DAY;
      await writeTranscript(`claude/old-${i}.jsonl`, [claudeRow(`old-${i}`, NOW - ageMs, 100, 100)], ageMs);
    }

    const cachePath = join(root, "data", "capped-cache.json");
    const parseSpy = vi.spyOn(parsers, "parseTranscript");
    const scanner = new UsageScanner(cachePath, logRoots, { maxCacheEntries: 20, batchSize: 6 });

    const first = await settleSnapshot(scanner, NOW);
    expect(first.partial).toBe(false);
    expect(first.pendingFiles).toBe(0);
    expect(first.rows).toHaveLength(20);

    // Exactly the 20 newest files should have been parsed once each (zero eviction-rescan churn).
    const expectedTop20 = activeFiles.slice(0, 20).map((f) => f.path).sort();
    const parsedPaths = parseSpy.mock.calls.map(([t]) => t.path).sort();
    expect(parsedPaths).toEqual(expectedTop20);

    const cacheStat1 = await stat(cachePath);
    parseSpy.mockClear();
    await new Promise((resolve) => setTimeout(resolve, 25));

    // Second snapshot on same instance: 0 parses, 0 cache rewrites.
    const second = await scanner.snapshot(NOW);
    expect(second.partial).toBe(false);
    expect(second.pendingFiles).toBe(0);
    expect(second.filesScanned).toBe(0);
    expect(second.cachedFiles).toBe(20);
    expect(parseSpy).not.toHaveBeenCalled();

    const cacheStat2 = await stat(cachePath);
    expect(cacheStat2.ino).toBe(cacheStat1.ino);
    expect(cacheStat2.mtimeMs).toBe(cacheStat1.mtimeMs);

    // Fresh scanner instance loading persisted cache: still 0 parses and 0 cache rewrites.
    const restarted = new UsageScanner(cachePath, logRoots, { maxCacheEntries: 20, batchSize: 6 });
    const third = await settleSnapshot(restarted, NOW);
    expect(third.partial).toBe(false);
    expect(third.pendingFiles).toBe(0);
    expect(third.filesScanned).toBe(0);
    expect(third.cachedFiles).toBe(20);
    expect(parseSpy).not.toHaveBeenCalled();

    const cacheStat3 = await stat(cachePath);
    expect(cacheStat3.ino).toBe(cacheStat1.ino);
    expect(cacheStat3.mtimeMs).toBe(cacheStat1.mtimeMs);
  });

  it("converges cleanly above the legacy 2000-file cap and preserves 90d >= 30d >= 7d >= 24h monotonicity", async () => {
    // 2,040 active files (> legacy 2000 limit) distributed across 2h, 3d, 20d, 60d + 80 expired (>90d) files.
    const buckets = [
      { label: "2h", count: 40, ageMs: 2 * HOUR, tokensPerFile: 10 },
      { label: "3d", count: 200, ageMs: 3 * DAY, tokensPerFile: 10 },
      { label: "20d", count: 800, ageMs: 20 * DAY, tokensPerFile: 10 },
      { label: "60d", count: 1000, ageMs: 60 * DAY, tokensPerFile: 10 },
      { label: "100d", count: 80, ageMs: 100 * DAY, tokensPerFile: 500 },
    ] as const;

    await mkdir(join(root, "claude"), { recursive: true });
    const allTasks: Array<() => Promise<void>> = [];
    for (const bucket of buckets) {
      for (let i = 0; i < bucket.count; i++) {
        const id = `${bucket.label}-${i}`;
        const filePath = join(root, "claude", `${id}.jsonl`);
        const payload = JSON.stringify(claudeRow(id, NOW - bucket.ageMs, bucket.tokensPerFile, 0));
        const mtimeSec = (NOW - bucket.ageMs) / 1000;
        allTasks.push(async () => {
          await writeFile(filePath, payload);
          await utimes(filePath, mtimeSec, mtimeSec);
        });
      }
    }
    for (let i = 0; i < allTasks.length; i += 100) {
      await Promise.all(allTasks.slice(i, i + 100).map((fn) => fn()));
    }

    const service = new UsageService({
      dataDir: join(root, "service-data"),
      machine: { machineId: "m-v032", displayName: "WSL", hostname: "wsl", osKind: "linux" },
      priceCachePath: join(root, "prices.json"),
      logRoots,
      now: () => NOW,
    });

    // Wait for background scan to converge completely.
    let summary90d = await service.getSummary("90d");
    for (let i = 0; i < 150 && summary90d.scanMeta.partial; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      summary90d = await service.getSummary("90d");
    }

    expect(summary90d.scanMeta.partial).toBe(false);
    expect(summary90d.scanMeta.pendingFiles).toBe(0);
    expect(summary90d.scanMeta.cachedFiles + summary90d.scanMeta.filesScanned).toBe(2040);

    const summary30d = await service.getSummary("30d");
    const summary7d = await service.getSummary("7d");
    const summary24h = await service.getSummary("24h");

    const t90 = summary90d.overview.totals.totalTokens;
    const t30 = summary30d.overview.totals.totalTokens;
    const t7 = summary7d.overview.totals.totalTokens;
    const t24 = summary24h.overview.totals.totalTokens;

    expect(t24).toBe(40 * 10);
    expect(t7).toBe((40 + 200) * 10);
    expect(t30).toBe((40 + 200 + 800) * 10);
    expect(t90).toBe((40 + 200 + 800 + 1000) * 10);
    expect(t90).toBeGreaterThanOrEqual(t30);
    expect(t30).toBeGreaterThanOrEqual(t7);
    expect(t7).toBeGreaterThanOrEqual(t24);

    // Steady-state check: no further parses or cache rewrites.
    const cachePath = join(root, "service-data", "usage-cache.json");
    const cacheBefore = await stat(cachePath);
    const parseSpy = vi.spyOn(parsers, "parseTranscript");
    await new Promise((resolve) => setTimeout(resolve, 25));

    const steady = await service.getSummary("90d");
    expect(steady.scanMeta.partial).toBe(false);
    expect(steady.scanMeta.pendingFiles).toBe(0);
    expect(steady.scanMeta.filesScanned).toBe(0);
    expect(parseSpy).not.toHaveBeenCalled();

    const cacheAfter = await stat(cachePath);
    expect(cacheAfter.ino).toBe(cacheBefore.ino);
    expect(cacheAfter.mtimeMs).toBe(cacheBefore.mtimeMs);
  }, 30_000);

  it("exits immediately via convergence guard if parseTranscript fails without making progress", async () => {
    for (let i = 0; i < 12; i++) {
      await writeTranscript(`claude/broken-${i}.jsonl`, [claudeRow(`b-${i}`, NOW - HOUR, 1, 1)], HOUR);
    }
    const parseSpy = vi.spyOn(parsers, "parseTranscript").mockRejectedValue(new Error("simulated I/O failure"));
    const scanner = new UsageScanner(join(root, "data", "broken-cache.json"), logRoots, {
      maxCacheEntries: 20,
      batchSize: 4,
    });

    const snap = await scanner.snapshot(NOW);
    // Should execute exactly 1 batch (4 parse attempts) and stop immediately since parsed === 0.
    expect(parseSpy).toHaveBeenCalledTimes(4);
    expect(snap.filesScanned).toBe(0);
    expect(snap.rows).toHaveLength(0);
  });
});
