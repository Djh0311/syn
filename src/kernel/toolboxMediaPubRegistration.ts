import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateToolRequest, type ToolRecord, type UpdateToolRequest } from "../shared/protocol";
import { reviewToolInstall } from "../shared/externalInstallReview";
import { httpError } from "./db";
import { resolveAndValidateToolAction } from "./toolboxActionRunner";

export const MEDIA_PUB_PREFLIGHT_ORIGIN_KEY = "builtin:media-pub-preflight" as const;
export const MEDIA_PUB_PREFLIGHT_NAME = "发片只读预检 · media-pub preflight";
export const MEDIA_PUB_PREFLIGHT_PURPOSE =
  "多平台发片只读预检（media-pub preflight）：按单号与平台核查素材 SHA-256 指纹、账号及抖音/小红书发布边界，只读不上传、不开浏览器、不存稿";
export const MEDIA_PUB_PREFLIGHT_ALIASES = [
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
] as const;

export const MEDIA_PUB_JOB_ID_PATTERN = "^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$";
export const MEDIA_PUB_PLATFORMS = ["douyin", "xiaohongshu"] as const;

export interface MediaPubPreflightToolStore {
  list(): ToolRecord[] | Promise<ToolRecord[]>;
  create(req: CreateToolRequest): ToolRecord | Promise<ToolRecord>;
  update(toolId: string, req: UpdateToolRequest): ToolRecord | Promise<ToolRecord>;
}

export interface EnsureMediaPubPreflightOptions {
  mediaPubBin?: string;
  homeDir?: string;
  cwd?: string;
  /** Optional explicit sharedFactId; omitted by default so unified config is never mutated unexpectedly. */
  sharedFactId?: string | null;
  dryRun?: boolean;
}

export interface EnsureMediaPubPreflightResult {
  status: "created" | "updated" | "unchanged" | "skipped_missing_binary" | "would_create" | "would_update";
  originKey: typeof MEDIA_PUB_PREFLIGHT_ORIGIN_KEY;
  binaryPath: string;
  resolvedBinaryPath?: string;
  tool?: ToolRecord;
  plannedSpec?: CreateToolRequest;
  preservedLegacyCount: number;
}

function expandHomePath(raw: string, homeDir: string): string {
  if (raw === "~") return homeDir;
  if (raw.startsWith("~/")) return path.join(homeDir, raw.slice(2));
  return raw;
}

function resolveDefaultCwd(resolvedBinaryPath: string, explicitCwd?: string, homeDir?: string): string {
  if (explicitCwd?.trim()) {
    return path.resolve(expandHomePath(explicitCwd.trim(), homeDir ?? os.homedir()));
  }
  const parent = path.dirname(resolvedBinaryPath);
  if (path.basename(parent) === "bin") {
    const repoRoot = path.dirname(parent);
    if (fs.statSync(repoRoot, { throwIfNoEntry: false })?.isDirectory()) {
      return repoRoot;
    }
  }
  return parent;
}

function countLegacyMediaPubTools(tools: readonly ToolRecord[]): number {
  return tools.filter(
    (t) =>
      t.originKey !== MEDIA_PUB_PREFLIGHT_ORIGIN_KEY &&
      (t.command.includes("media-pub") ||
        t.name.includes("media-pub") ||
        (t.aliases ?? []).some((a) => a.toLowerCase().includes("media-pub"))),
  ).length;
}

export function buildMediaPubPreflightToolSpec(params: {
  binaryPath: string;
  cwd: string;
  sharedFactId?: string | null;
}): CreateToolRequest {
  const program = path.resolve(params.binaryPath);
  const cwd = path.resolve(params.cwd);
  return CreateToolRequest.parse({
    name: MEDIA_PUB_PREFLIGHT_NAME,
    purpose: MEDIA_PUB_PREFLIGHT_PURPOSE,
    kind: "oneshot",
    command: program,
    cwd,
    projectId: null,
    originKey: MEDIA_PUB_PREFLIGHT_ORIGIN_KEY,
    aliases: [...MEDIA_PUB_PREFLIGHT_ALIASES],
    ...(params.sharedFactId?.trim() ? { sharedFactId: params.sharedFactId.trim() } : {}),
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
              pattern: MEDIA_PUB_JOB_ID_PATTERN,
              maxLength: 80,
              order: 1,
            },
            platform: {
              type: "enum",
              required: true,
              description: "目标发布平台（douyin 或 xiaohongshu）",
              enumValues: [...MEDIA_PUB_PLATFORMS],
              order: 2,
            },
          },
        },
      },
    },
  });
}

function isSameSpec(existing: ToolRecord, planned: CreateToolRequest): boolean {
  const existingShared = existing.sharedFactId?.trim() || null;
  const plannedShared = planned.sharedFactId?.trim() || null;
  const sharedMatches = planned.sharedFactId === undefined ? true : existingShared === plannedShared;
  return (
    existing.name === planned.name &&
    (existing.purpose ?? "") === (planned.purpose ?? "") &&
    existing.kind === planned.kind &&
    existing.command === planned.command &&
    existing.cwd === planned.cwd &&
    (existing.projectId ?? null) === (planned.projectId ?? null) &&
    (existing.originKey ?? null) === (planned.originKey ?? null) &&
    JSON.stringify(existing.aliases ?? []) === JSON.stringify(planned.aliases ?? []) &&
    JSON.stringify(existing.actionSchema ?? null) === JSON.stringify(planned.actionSchema ?? null) &&
    sharedMatches
  );
}

/**
 * Idempotently registers the canonical read-only `media-pub` preflight tool on an owning machine.
 *
 * Invariants:
 * - Preserves all existing legacy tools (including legacy `media-pub` doctor/queue/open-login tools) untouched.
 * - Matches exclusively by `originKey: "builtin:media-pub-preflight"` so repeated upgrades never create duplicates.
 * - Enforces install review and declarative `actionSchema` validation (fixed argv array, zero shell interpolation).
 * - Never mutates unified config unless the caller explicitly provides `sharedFactId`.
 */
export async function ensureMediaPubPreflightTool(
  store: MediaPubPreflightToolStore,
  options: EnsureMediaPubPreflightOptions = {},
): Promise<EnsureMediaPubPreflightResult> {
  const homeDir = options.homeDir ?? os.homedir();
  const rawBin = options.mediaPubBin?.trim() || path.join(homeDir, ".local", "bin", "media-pub");
  const binaryPath = path.resolve(expandHomePath(rawBin, homeDir));
  const existingTools = await store.list();
  const preservedLegacyCount = countLegacyMediaPubTools(existingTools);

  let resolvedBinaryPath: string;
  try {
    resolvedBinaryPath = fs.realpathSync(binaryPath);
    if (!fs.statSync(resolvedBinaryPath).isFile()) {
      return {
        status: "skipped_missing_binary",
        originKey: MEDIA_PUB_PREFLIGHT_ORIGIN_KEY,
        binaryPath,
        preservedLegacyCount,
      };
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") {
      return {
        status: "skipped_missing_binary",
        originKey: MEDIA_PUB_PREFLIGHT_ORIGIN_KEY,
        binaryPath,
        preservedLegacyCount,
      };
    }
    throw err;
  }

  const cwd = resolveDefaultCwd(resolvedBinaryPath, options.cwd, homeDir);
  if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
    throw httpError(400, `media-pub 工作目录不存在或不是目录：${cwd}`);
  }

  const plannedSpec = buildMediaPubPreflightToolSpec({
    binaryPath,
    cwd,
    sharedFactId: options.sharedFactId,
  });

  // Reuse standard install security review & actionSchema validation before touching the store.
  const installReview = reviewToolInstall({ command: plannedSpec.command, cwd: plannedSpec.cwd, source: "script" });
  if (installReview.blockers.length > 0) {
    throw httpError(403, installReview.blockers.join("；"));
  }
  const probeTool: ToolRecord = {
    toolId: "probe-media-pub-preflight",
    name: plannedSpec.name,
    purpose: plannedSpec.purpose ?? "",
    kind: plannedSpec.kind,
    command: plannedSpec.command,
    cwd: plannedSpec.cwd,
    projectId: null,
    originKey: plannedSpec.originKey,
    aliases: plannedSpec.aliases,
    actionSchema: plannedSpec.actionSchema,
    status: "stopped",
    createdAt: "2027-01-01T00:00:00.000Z",
    updatedAt: "2027-01-01T00:00:00.000Z",
  };
  resolveAndValidateToolAction(probeTool, {
    action: "preflight",
    args: { job_id: "028", platform: "douyin" },
  });

  const existing = existingTools.find((t) => t.originKey === MEDIA_PUB_PREFLIGHT_ORIGIN_KEY);
  if (existing) {
    if (isSameSpec(existing, plannedSpec)) {
      return {
        status: "unchanged",
        originKey: MEDIA_PUB_PREFLIGHT_ORIGIN_KEY,
        binaryPath,
        resolvedBinaryPath,
        tool: existing,
        plannedSpec,
        preservedLegacyCount,
      };
    }
    if (options.dryRun) {
      return {
        status: "would_update",
        originKey: MEDIA_PUB_PREFLIGHT_ORIGIN_KEY,
        binaryPath,
        resolvedBinaryPath,
        tool: existing,
        plannedSpec,
        preservedLegacyCount,
      };
    }
    const updated = await store.update(existing.toolId, plannedSpec);
    return {
      status: "updated",
      originKey: MEDIA_PUB_PREFLIGHT_ORIGIN_KEY,
      binaryPath,
      resolvedBinaryPath,
      tool: updated,
      plannedSpec,
      preservedLegacyCount,
    };
  }

  if (options.dryRun) {
    return {
      status: "would_create",
      originKey: MEDIA_PUB_PREFLIGHT_ORIGIN_KEY,
      binaryPath,
      resolvedBinaryPath,
      plannedSpec,
      preservedLegacyCount,
    };
  }

  const created = await store.create(plannedSpec);
  return {
    status: "created",
    originKey: MEDIA_PUB_PREFLIGHT_ORIGIN_KEY,
    binaryPath,
    resolvedBinaryPath,
    tool: created,
    plannedSpec,
    preservedLegacyCount,
  };
}
