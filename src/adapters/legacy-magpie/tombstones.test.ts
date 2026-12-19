import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  addTombstone,
  filterTombstoned,
  hasTombstone,
  readTombstones,
  removeTombstone,
  resolveSelectorOverridesPath,
  writeTombstones,
} from "./tombstones";

const tempDirs: string[] = [];
function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-tombstone-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("legacy-magpie tombstones", () => {
  it("adds, reads, filters, and removes tombstones while preserving existing selector-overrides.json fields", () => {
    const dataDir = makeTempDir();
    const file = resolveSelectorOverridesPath(dataDir);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify({
        order: { antigravity: ["a@example.invalid", "sh@example.invalid"] },
        excluded: {},
        locked: { antigravity: "a@example.invalid" },
        updatedAt: "2026-01-01T00:00:00.000Z",
      }),
    );

    expect(readTombstones(dataDir)).toEqual({});

    addTombstone(dataDir, "agy", "SH@example.invalid");
    addTombstone(dataDir, "antigravity", "sh@example.invalid"); // case-insensitive dedup
    addTombstone(dataDir, "devin", "29@example.invalid");

    const map = readTombstones(dataDir);
    expect(map).toEqual({
      antigravity: ["SH@example.invalid"],
      devin: ["29@example.invalid"],
    });
    expect(hasTombstone(map, "antigravity", "sh@example.invalid")).toBe(true);
    expect(hasTombstone(map, "agy", "sh@example.invalid")).toBe(true);
    expect(hasTombstone(map, "devin", "29@example.invalid")).toBe(true);

    // Existing selector fields must remain intact
    const rawDoc = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(rawDoc.order).toEqual({ antigravity: ["a@example.invalid", "sh@example.invalid"] });
    expect(rawDoc.locked).toEqual({ antigravity: "a@example.invalid" });

    // Filter only storage=magpie when onlyStorage is specified
    const accounts = [
      { provider: "antigravity", accountId: "sh@example.invalid", storage: "magpie" },
      { provider: "antigravity", accountId: "sh@example.invalid", storage: "vault" },
      { provider: "antigravity", accountId: "a@example.invalid", storage: "magpie" },
      { provider: "devin", accountId: "29@example.invalid", storage: "magpie" },
    ];
    expect(
      filterTombstoned(map, accounts, (a) => a, { onlyStorage: "magpie" }),
    ).toEqual([
      { provider: "antigravity", accountId: "sh@example.invalid", storage: "vault" },
      { provider: "antigravity", accountId: "a@example.invalid", storage: "magpie" },
    ]);

    removeTombstone(dataDir, "antigravity", "sh@example.invalid");
    expect(readTombstones(dataDir)).toEqual({ devin: ["29@example.invalid"] });

    writeTombstones(dataDir, { cursor: ["c1", "c1"] });
    expect(readTombstones(dataDir)).toEqual({ cursor: ["c1"] });
  });
});
