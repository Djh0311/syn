import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { UiMetaStore } from "../src/kernel/uiMetaStore";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});


describe("Stage F2 unified acceptance gate", () => {
  it(
    "runs F2-A (Spotlight), F2-B (Kanban/Sidebar/ui-meta), and F2-C (Queue/Session MCP) in isolated workers",
    async () => {
      const result = await promisify(execFile)(
        "pnpm",
        [
          "exec",
          "vitest",
          "run",
          "tests/ux-final-f2a.test.ts",
          "tests/ux-final-f2b.test.ts",
          "tests/ux-final-f2c.test.ts",
          "--maxWorkers=2",
        ],
        { cwd: process.cwd(), timeout: 180_000, maxBuffer: 4 * 1024 * 1024 },
      ).catch((error) => {
        throw new Error((error.stdout ?? "") + (error.stderr ?? ""));
      });
      expect(result.stdout).toContain("3 passed");
    },
    200_000,
  );

  it("verifies ui-meta.json lives under modules/conversations with mode 0600 and Spotlight frontend has zero 3450 hardcoding", () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-f2-gate-"));
    tempDirs.push(dataDir);
    const store = new UiMetaStore(dataDir);
    store.patch({ threadId: "thread-gate-1", patch: { pinned: true, unread: true, kanbanColumn: "done" } });
    const metaPath = path.join(dataDir, "modules", "conversations", "ui-meta.json");
    // U2 已按用户要求移除侧栏置顶和未读标记，持久化数据仍可供看板读取。
    expect(new UiMetaStore(dataDir).read()["thread-gate-1"]).toMatchObject({ pinned: true, unread: true, kanbanColumn: "done" });
    expect(fs.existsSync(metaPath)).toBe(true);
    expect(fs.statSync(metaPath).mode & 0o777).toBe(0o600);

    const spotlightCode = fs.readFileSync(
      path.resolve(process.cwd(), "src/renderer/SpotlightApp.tsx"),
      "utf8",
    );
    expect(spotlightCode).not.toContain("3450");
  });
});
