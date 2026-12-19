import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FileProjectionCache, readFileTail } from "./fileProjectionCache";

const tempDirs: string[] = [];
function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-fpc-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("FileProjectionCache & readFileTail", () => {
  it("caches projections by (ino, size, mtimeMs), returns frozen objects in <0.05ms on hit, and invalidates on write", () => {
    const dir = makeTempDir();
    const file = path.join(dir, "big.json");
    const bigPayload: Record<string, string> = {};
    for (let i = 0; i < 60_000; i++) {
      bigPayload[`session-${i}`] = `user-${i % 5}@example.invalid`;
    }
    const rawText = JSON.stringify({ session_accounts: bigPayload, last_selected_email: "fallback@example.invalid" });
    expect(Buffer.byteLength(rawText)).toBeGreaterThan(2_000_000);
    fs.writeFileSync(file, rawText);

    let parseCalls = 0;
    const cache = new FileProjectionCache<{ count: number; target: string }>();
    const projector = (bytes: Buffer) => {
      parseCalls++;
      const parsed = JSON.parse(bytes.toString("utf8")) as { session_accounts: Record<string, string> };
      return {
        count: Object.keys(parsed.session_accounts).length,
        target: parsed.session_accounts["session-1234"],
      };
    };

    const first = cache.getOrProject(file, projector);
    expect(first).toEqual({ count: 60_000, target: "user-4@example.invalid" });
    expect(Object.isFrozen(first)).toBe(true);
    expect(parseCalls).toBe(1);

    for (let i = 0; i < 20; i++) cache.getOrProject(file, projector);
    const t0 = performance.now();
    for (let i = 0; i < 1000; i++) {
      const hit = cache.getOrProject(file, projector);
      if (hit !== first) throw new Error("Expected cached hit");
    }
    const avgMs = (performance.now() - t0) / 1000;
    expect(parseCalls).toBe(1);
    expect(avgMs).toBeLessThan(0.05);

    // Mutate file -> invalidates automatically
    bigPayload["session-1234"] = "updated@example.invalid";
    fs.writeFileSync(file, JSON.stringify({ session_accounts: bigPayload }));
    const updated = cache.getOrProject(file, projector);
    expect(updated?.target).toBe("updated@example.invalid");
    expect(parseCalls).toBe(2);
  });

  it("enforces bounded LRU eviction at maxEntries (default 32)", () => {
    const dir = makeTempDir();
    const cache = new FileProjectionCache<{ name: string }>();
    const files: string[] = [];
    for (let i = 0; i < 33; i++) {
      const file = path.join(dir, `f-${i}.json`);
      fs.writeFileSync(file, JSON.stringify({ name: `item-${i}` }));
      files.push(file);
    }

    let reads = 0;
    const project = (b: Buffer) => {
      reads++;
      return JSON.parse(b.toString("utf8")) as { name: string };
    };

    for (let i = 0; i < 32; i++) cache.getOrProject(files[i], project);
    expect(cache.size).toBe(32);
    expect(reads).toBe(32);

    // Touch f-0 so f-1 becomes LRU
    cache.getOrProject(files[0], project);
    expect(reads).toBe(32);

    // Adding f-32 evicts f-1, keeping f-0
    cache.getOrProject(files[32], project);
    expect(cache.size).toBe(32);
    expect(reads).toBe(33);

    cache.getOrProject(files[0], project);
    expect(reads).toBe(33);

    cache.getOrProject(files[1], project);
    expect(reads).toBe(34);
  });

  it("rejects symlinks and reads bounded file tails accurately", () => {
    const dir = makeTempDir();
    const real = path.join(dir, "events.jsonl");
    const link = path.join(dir, "events-link.jsonl");
    const lines = Array.from({ length: 100 }, (_, i) => `{"seq":${i},"msg":"line-${i}"}`).join("\n") + "\n";
    fs.writeFileSync(real, lines);
    fs.symlinkSync(real, link);

    const cache = new FileProjectionCache<string>();
    expect(cache.getOrProject(link, (b) => b.toString("utf8"))).toBeUndefined();
    expect(readFileTail(link, 128)).toBeUndefined();

    const tail = readFileTail(real, 120, { skipFirstPartialLine: true });
    expect(tail).toBeDefined();
    expect(tail!.endsWith('{"seq":99,"msg":"line-99"}\n')).toBe(true);
    const parsedLines = tail!.trim().split("\n").map((l) => JSON.parse(l));
    expect(parsedLines.length).toBeGreaterThan(0);
    expect(parsedLines.at(-1)).toEqual({ seq: 99, msg: "line-99" });
  });
});
