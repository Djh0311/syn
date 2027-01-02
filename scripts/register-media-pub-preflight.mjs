#!/usr/bin/env node
/**
 * Idempotently register the canonical read-only `media-pub` preflight tool on a running Syn Kernel
 * via the official HTTP `/api/tools` API (never directly mutates kernel.sqlite or unified config).
 *
 * Usage:
 *   node scripts/register-media-pub-preflight.mjs [--url URL] [--data-dir DIR] [--token TOKEN]
 *     [--media-pub-bin PATH] [--cwd DIR] [--dry-run] [--json]
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

const ORIGIN_KEY = "builtin:media-pub-preflight";
const TOOL_NAME = "发片只读预检 · media-pub preflight";
const TOOL_PURPOSE =
  "多平台发片只读预检（media-pub preflight）：按单号与平台核查素材 SHA-256 指纹、账号及抖音/小红书发布边界，只读不上传、不开浏览器、不存稿";
const TOOL_ALIASES = [
  "media-pub",
  "media-pub-preflight",
  "preflight",
  "发片",
  "发片预检",
  "预检",
  "抖音",
  "小红书",
  "douyin",
  "xiaohongshu",
];
const JOB_ID_PATTERN = "^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$";
const PLATFORMS = ["douyin", "xiaohongshu"];

function expandHome(rawPath, homeDir) {
  if (rawPath === "~") return homeDir;
  if (rawPath.startsWith("~/")) return path.join(homeDir, rawPath.slice(2));
  return rawPath;
}

function readLocalCliToken(dataDir) {
  const candidates = [
    path.join(dataDir, "caller-tokens", "cli.token"),
    path.join(dataDir, "auth.json"),
  ];
  for (const file of candidates) {
    try {
      const raw = fs.readFileSync(file, "utf8").trim();
      if (!raw) continue;
      if (file.endsWith(".json")) {
        const parsed = JSON.parse(raw);
        const token =
          parsed?.callerTokens?.cli ||
          parsed?.tokens?.cli ||
          (Array.isArray(parsed?.activeTokens) ? parsed.activeTokens[0] : undefined);
        if (typeof token === "string" && token.trim()) return token.trim();
      } else {
        return raw;
      }
    } catch (err) {
      if (err?.code !== "ENOENT") {
        // Ignore unreadable optional token candidates and try next source.
      }
    }
  }
  return undefined;
}

function buildSpec(binaryPath, cwd) {
  const program = path.resolve(binaryPath);
  const resolvedCwd = path.resolve(cwd);
  return {
    name: TOOL_NAME,
    purpose: TOOL_PURPOSE,
    kind: "oneshot",
    command: program,
    cwd: resolvedCwd,
    projectId: null,
    originKey: ORIGIN_KEY,
    aliases: [...TOOL_ALIASES],
    actionSchema: {
      version: 1,
      program,
      defaultAction: "preflight",
      actions: {
        preflight: {
          description: "按单号与平台执行 media-pub 只读预检（严格限制单号格式与平台枚举，不上传不存稿）",
          fixedArgs: ["preflight", "--job", "{{job_id}}", "--platform", "{{platform}}", "--json"],
          readOnly: true,
          permission: "normal",
          resultMode: "json_stdout",
          timeoutMs: 30_000,
          params: {
            job_id: {
              type: "string",
              required: true,
              description: "发片单号或任务标识（如 028），仅允许字母/数字/下划线/短横线",
              pattern: JOB_ID_PATTERN,
              maxLength: 80,
              order: 1,
            },
            platform: {
              type: "enum",
              required: true,
              description: "目标发布平台（douyin 或 xiaohongshu）",
              enumValues: [...PLATFORMS],
              order: 2,
            },
          },
        },
      },
    },
  };
}

function isSameSpec(existing, planned) {
  return (
    existing.name === planned.name &&
    (existing.purpose ?? "") === (planned.purpose ?? "") &&
    existing.kind === planned.kind &&
    existing.command === planned.command &&
    existing.cwd === planned.cwd &&
    (existing.projectId ?? null) === (planned.projectId ?? null) &&
    (existing.originKey ?? null) === (planned.originKey ?? null) &&
    JSON.stringify(existing.aliases ?? []) === JSON.stringify(planned.aliases ?? []) &&
    JSON.stringify(existing.actionSchema ?? null) === JSON.stringify(planned.actionSchema ?? null)
  );
}

async function kernelRequest(baseUrl, reqPath, token, init = {}) {
  const headers = new Headers(init.headers);
  if (token) headers.set("authorization", `Bearer ${token}`);
  if (init.body !== undefined && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  const url = new URL(reqPath, baseUrl);
  const res = await fetch(url, { ...init, headers, redirect: "error", signal: AbortSignal.timeout(10_000) });
  const text = await res.text();
  let parsed;
  try {
    parsed = text ? JSON.parse(text) : undefined;
  } catch {
    parsed = undefined;
  }
  if (!res.ok) {
    const detail = typeof parsed?.error === "string" ? parsed.error : text.slice(0, 300);
    throw new Error(`Kernel HTTP ${res.status} (${reqPath}): ${detail}`);
  }
  return parsed;
}

export async function runRegisterMediaPubPreflight(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    options: {
      url: { type: "string" },
      "data-dir": { type: "string" },
      token: { type: "string" },
      "media-pub-bin": { type: "string" },
      cwd: { type: "string" },
      "dry-run": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    allowPositionals: false,
  });

  if (values.help) {
    const usage = [
      "Usage: node scripts/register-media-pub-preflight.mjs [options]",
      "  --url URL              Target Syn Kernel URL (default: $SYN_V2_URL or http://127.0.0.1:18940)",
      "  --data-dir DIR         Syn data dir used only to read local CLI token when --token is omitted",
      "  --token TOKEN          Bearer auth token (default: $SYN_V2_AUTH_TOKEN or local CLI token)",
      "  --media-pub-bin PATH   Path to media-pub binary (default: ~/.local/bin/media-pub)",
      "  --cwd DIR              Working directory override",
      "  --dry-run              Preview without creating or updating tools",
      "  --json                 Output structured JSON",
    ].join("\n");
    return { exitCode: 0, output: usage, rawText: true };
  }

  const homeDir = os.homedir();
  const baseUrl = (values.url || process.env.SYN_V2_URL || `http://127.0.0.1:${process.env.SYN_V2_PORT || 18940}`).replace(/\/+$/, "");
  const dataDir = path.resolve(expandHome(values["data-dir"] || process.env.SYN_V2_DATA_DIR || path.join(homeDir, ".syn-v2"), homeDir));
  const token = values.token || process.env.SYN_V2_AUTH_TOKEN || readLocalCliToken(dataDir);
  const binaryPath = path.resolve(expandHome(values["media-pub-bin"] || path.join(homeDir, ".local", "bin", "media-pub"), homeDir));

  let resolvedBinaryPath;
  try {
    resolvedBinaryPath = fs.realpathSync(binaryPath);
    if (!fs.statSync(resolvedBinaryPath).isFile()) {
      return {
        exitCode: 0,
        json: values.json,
        result: { status: "skipped_missing_binary", originKey: ORIGIN_KEY, binaryPath },
      };
    }
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR" || err?.code === "ELOOP") {
      return {
        exitCode: 0,
        json: values.json,
        result: { status: "skipped_missing_binary", originKey: ORIGIN_KEY, binaryPath },
      };
    }
    throw err;
  }

  let cwd;
  if (values.cwd) {
    cwd = path.resolve(expandHome(values.cwd, homeDir));
  } else {
    const binDir = path.dirname(resolvedBinaryPath);
    const candidate = path.basename(binDir) === "bin" ? path.dirname(binDir) : binDir;
    cwd = fs.statSync(candidate, { throwIfNoEntry: false })?.isDirectory() ? candidate : binDir;
  }
  if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`Invalid media-pub cwd: ${cwd}`);
  }

  const spec = buildSpec(binaryPath, cwd);
  const tools = await kernelRequest(baseUrl, "/api/tools", token, { method: "GET" });
  const existingTools = Array.isArray(tools) ? tools : [];
  const preservedLegacyCount = existingTools.filter(
    (t) =>
      t.originKey !== ORIGIN_KEY &&
      (String(t.command || "").includes("media-pub") ||
        String(t.name || "").includes("media-pub") ||
        (Array.isArray(t.aliases) && t.aliases.some((a) => String(a).toLowerCase().includes("media-pub")))),
  ).length;
  const existing = existingTools.find((t) => t.originKey === ORIGIN_KEY);

  if (existing) {
    if (isSameSpec(existing, spec)) {
      return {
        exitCode: 0,
        json: values.json,
        result: {
          status: "unchanged",
          originKey: ORIGIN_KEY,
          binaryPath,
          resolvedBinaryPath,
          toolId: existing.toolId,
          preservedLegacyCount,
        },
      };
    }
    if (values["dry-run"]) {
      return {
        exitCode: 0,
        json: values.json,
        result: {
          status: "would_update",
          originKey: ORIGIN_KEY,
          binaryPath,
          resolvedBinaryPath,
          toolId: existing.toolId,
          preservedLegacyCount,
        },
      };
    }
    const updated = await kernelRequest(baseUrl, `/api/tools/${encodeURIComponent(existing.toolId)}`, token, {
      method: "PATCH",
      body: JSON.stringify(spec),
    });
    return {
      exitCode: 0,
      json: values.json,
      result: {
        status: "updated",
        originKey: ORIGIN_KEY,
        binaryPath,
        resolvedBinaryPath,
        toolId: updated.toolId,
        preservedLegacyCount,
      },
    };
  }

  if (values["dry-run"]) {
    return {
      exitCode: 0,
      json: values.json,
      result: {
        status: "would_create",
        originKey: ORIGIN_KEY,
        binaryPath,
        resolvedBinaryPath,
        preservedLegacyCount,
      },
    };
  }

  const created = await kernelRequest(baseUrl, "/api/tools", token, {
    method: "POST",
    body: JSON.stringify(spec),
  });
  return {
    exitCode: 0,
    json: values.json,
    result: {
      status: "created",
      originKey: ORIGIN_KEY,
      binaryPath,
      resolvedBinaryPath,
      toolId: created.toolId,
      preservedLegacyCount,
    },
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isMain) {
  runRegisterMediaPubPreflight()
    .then((outcome) => {
      if (outcome.rawText) {
        console.log(outcome.output);
      } else {
        console.log(JSON.stringify(outcome.result, null, outcome.json ? undefined : 2));
      }
      process.exitCode = outcome.exitCode;
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    });
}
