#!/usr/bin/env node
/**
 * Controlled offline maintenance & recovery launcher for Syn v2 (`kernel.sqlite`).
 *
 * Delegates to the compiled `dist/main/kernel.cjs --maintenance-recover` entrypoint so all
 * recovery rules stay single-sourced with the kernel.
 *
 * Usage:
 *   node scripts/syn-maintenance-recover.mjs --dry-run [--data-dir DIR] [--json]
 *   node scripts/syn-maintenance-recover.mjs --apply [--data-dir DIR] [--prune-empty-bots] [--stale-lenny-days 2]
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..");
const KERNEL_BUNDLE = path.join(REPO_ROOT, "dist", "main", "kernel.cjs");

const rawArgs = process.argv.slice(2);
if (rawArgs.includes("--help") || rawArgs.includes("-h")) {
  console.log([
    "Syn v2 离线维护与现网复原入口",
    "",
    "用法:",
    "  node scripts/syn-maintenance-recover.mjs --dry-run [--data-dir DIR] [--stale-lenny-days 2] [--prune-empty-bots] [--json]",
    "  node scripts/syn-maintenance-recover.mjs --apply   [--data-dir DIR] [--stale-lenny-days 2] [--prune-empty-bots] [--prune-bot-ids ID1,ID2] [--json]",
    "",
    "说明:",
    "  - 默认未传 --apply 时走只读预览 (--dry-run)，绝不写入目标数据库。",
    "  - --apply 会先校验内核未运行并自动备份 kernel.sqlite 到 <data-dir>/db-snapshots/，再执行幂等复原与收口。",
  ].join("\n"));
  process.exit(0);
}

if (!fs.existsSync(KERNEL_BUNDLE)) {
  console.error(`未找到已构建的内核产物：${KERNEL_BUNDLE}\n请先运行 pnpm run build:main 后再试。`);
  process.exit(1);
}

const forwarded = ["--maintenance-recover", ...rawArgs];
if (!rawArgs.includes("--apply") && !rawArgs.includes("--dry-run")) {
  forwarded.push("--dry-run");
}

const res = spawnSync(process.execPath, [KERNEL_BUNDLE, ...forwarded], {
  stdio: "inherit",
});
process.exit(res.status ?? 1);
