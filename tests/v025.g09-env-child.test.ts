import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { fixture } from "./kernelFixture";
import { MarkdownStore } from "../src/kernel/memory/index";

it("G-09 T2-03 child: host SYN_V2/Feishu/Sentry injection is erased and KB writes stay sandboxed", async () => {
  for (const key of ["SYN_V2_DATA_DIR", "SYN_V2_KB_DIR", "SYN_V2_KB_PUBLISH_REMOTE", "SYN_V2_KB_ALLOW_DEFAULT_CENTER", "SYN_V2_KB_WRITE_MODE", "SYN_V2_READONLY_MACHINE", "SYN_FEISHU_WEBHOOK", "SYN_SENTRY_DSN", "SYN_V2_KB_PRIMARY", "SYN_V2_KB_PRIMARY_HOST", "SYN_V2_KB_PRIMARY_FORCE_OFFLINE", "SYN_V2_RESTIC_REPO"]) {
    expect(process.env[key], key).toBeUndefined();
  }
  for (const key of Object.keys(process.env)) {
    expect(key.startsWith("SYN_V2_KB_PRIMARY"), key).toBe(false);
    expect(key.startsWith("SYN_V2_RESTIC_"), key).toBe(false);
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "v025-g09-env-child-"));
  const kbDir = path.join(root, "kb-sandbox");
  const dataDir = path.join(root, "data");
  const f = await fixture({ dataDir, kbDir });
  const store = new MarkdownStore(dataDir, kbDir);
  store.writeDoc("工作流.md", "# 工作流\n\n隔离写入\n", { by: "g09", summary: "隔离写入" });
  expect(fs.readFileSync(path.join(kbDir, "工作流.md"), "utf8")).toContain("隔离写入");
  expect(fs.existsSync("/nonexistent-real-kb")).toBe(false);
  expect(fs.existsSync("/nonexistent-real-data")).toBe(false);
    expect(fs.existsSync("/nonexistent-remote.git")).toBe(false);
  await f.dispose();
  fs.rmSync(root, { recursive: true, force: true });
});
