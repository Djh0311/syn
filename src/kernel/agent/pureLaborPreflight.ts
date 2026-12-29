import { getUnifiedConfigCacheStamp, readCommittedUnifiedConfig } from "../../infra/config/unifiedConfigStore";
import { resolveBillingPolicyHotConfig, type ResolvedBillingPolicyHotConfig } from "../../shared/contracts/unifiedConfig";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  readApiKeyProviderMetadataUnlocked,
  resolveCredentialStorePaths,
} from "../../infra/gateway/credentialBundleOwner";
import {
  PURE_LABOR_ERROR_CODES,
  PURE_LABOR_POOL_PROVIDER_ID,
  isApiKeyModelEnabled,
  type PureLaborFailureCategory,
} from "../../shared/contracts/apiKeyProviders";
import {
  isEligibleAutoPureLaborProvider,
  isExcludedWelfareProvider,
} from "../../shared/contracts/paidBillingPolicy";
import { evaluateProjectSensitivity } from "../../shared/projectSensitivity";
import { httpError } from "../db";
import { probePureLaborSandbox } from "./pureLaborIsolation";

export type PureLaborErrorCode =
  (typeof PURE_LABOR_ERROR_CODES)[keyof typeof PURE_LABOR_ERROR_CODES];

export interface PureLaborPreflightOptions {
  projectDir: string;
  projectName?: string | null;
  dataDir?: string;
  kbDir?: string | null;
  checkSandbox?:
    | boolean
    | (() => Promise<{ ok: boolean; image: string; summary: string; suggestion?: string }>);
  checkProviderPool?:
    | boolean
    | (() => Promise<{ ok: boolean; message?: string; suggestion?: string }>);
  targetProviderId?: string;
  targetModelId?: string;
  isManualTarget?: boolean;
}

export interface PureLaborPreflightResult {
  ok: boolean;
  category?: PureLaborFailureCategory;
  code?: PureLaborErrorCode;
  status?: number;
  retryable?: boolean;
  message?: string;
  suggestion?: string;
  repoRoot?: string;
  head?: string;
  sandboxImage?: string;
}

export interface PureLaborFailureClassification {
  category: PureLaborFailureCategory;
  code: PureLaborErrorCode;
  status: number;
  retryable: boolean;
  message: string;
  suggestion?: string;
}

function freezePreflightBillingPolicy(policy: ResolvedBillingPolicyHotConfig): ResolvedBillingPolicyHotConfig {
  Object.freeze(policy.knownMeteredHosts);
  Object.freeze(policy.extraMeteredHosts);
  Object.freeze(policy.trustedFreeWelfareHosts);
  Object.freeze(policy.blockedWelfareHosts);
  Object.freeze(policy.fakeFreePatterns);
  return Object.freeze(policy);
}

const CONSERVATIVE_PREFLIGHT_BILLING_POLICY = freezePreflightBillingPolicy({
  ...resolveBillingPolicyHotConfig(),
  allowUnpricedPureLaborAuto: false,
});
const MAX_PREFLIGHT_BILLING_CACHE = 32;
const preflightBillingCache = new Map<string, { stamp: string; value: ResolvedBillingPolicyHotConfig }>();

function readPreflightBillingPolicy(dataDir: string): ResolvedBillingPolicyHotConfig {
  const key = path.resolve(dataDir);
  try {
    const stamp = getUnifiedConfigCacheStamp(dataDir);
    const prev = preflightBillingCache.get(key);
    if (prev && prev.stamp === stamp) return prev.value;
    const value = freezePreflightBillingPolicy(
      resolveBillingPolicyHotConfig(readCommittedUnifiedConfig(dataDir).domains.permissions),
    );
    if (preflightBillingCache.has(key)) preflightBillingCache.delete(key);
    preflightBillingCache.set(key, { stamp, value });
    while (preflightBillingCache.size > MAX_PREFLIGHT_BILLING_CACHE) {
      const oldest = preflightBillingCache.keys().next().value;
      if (oldest !== undefined) preflightBillingCache.delete(oldest);
    }
    return value;
  } catch (err) {
    const prev = preflightBillingCache.get(key);
    if (prev) {
      console.warn(
        "[pureLaborPreflight] 读取统一配置失败，沿用上次成功缓存:",
        err instanceof Error ? err.message : String(err),
      );
      return prev.value;
    }
    console.warn(
      "[pureLaborPreflight] 首次读取统一配置失败且无历史缓存，回落保守默认（allowUnpricedPureLaborAuto=false）:",
      err instanceof Error ? err.message : String(err),
    );
    return CONSERVATIVE_PREFLIGHT_BILLING_POLICY;
  }
}

function gitProbe(cwd: string, args: string[]): Promise<{ ok: true; stdout: string } | { ok: false }> {
  const device = process.platform === "win32" ? "NUL" : "/dev/null";
  return new Promise((resolve) => {
    const child = spawn("git", ["-c", "core.autocrlf=false", "-c", "core.attributesFile=" + device, ...args], {
      cwd,
      timeout: 10_000,
      windowsHide: true,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        LANG: "C",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: device,
        GIT_OPTIONAL_LOCKS: "0",
      },
      stdio: ["ignore", "pipe", "ignore"],
    });
    const chunks: Buffer[] = [];
    let size = 0;
    const limit = 65_536;
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= limit) chunks.push(chunk);
      else child.kill();
    });
    child.once("error", () => resolve({ ok: false }));
    child.once("close", (status) => {
      if (status !== 0 || size > limit) {
        resolve({ ok: false });
        return;
      }
      resolve({ ok: true, stdout: Buffer.concat(chunks, size).toString("utf8").trim() });
    });
  });
}

function resolvePhysical(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

function isPathInside(boundary: string, target: string): boolean {
  const foldCase = process.platform !== "linux" || target.startsWith("/mnt/");
  const norm = (value: string) => (foldCase ? value.normalize("NFC").toLowerCase() : value);
  const rel = path.relative(norm(boundary), norm(target));
  return !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep);
}

function projectIneligible(message: string, suggestion?: string): PureLaborPreflightResult {
  return {
    ok: false,
    category: "project_ineligible",
    code: PURE_LABOR_ERROR_CODES.PROJECT_INELIGIBLE,
    status: 409,
    retryable: false,
    message,
    ...(suggestion ? { suggestion } : {}),
  };
}

export async function preflightPureLaborEligibility(
  opts: PureLaborPreflightOptions,
): Promise<PureLaborPreflightResult> {
  const rawDir = opts.projectDir?.trim();
  if (!rawDir) {
    return projectIneligible(
      "未提供项目目录，无法使用纯苦力隔离沙箱，请指定有效 Git 项目目录或改用普通订阅入口",
    );
  }

  let repo: string;
  try {
    repo = fs.realpathSync(rawDir);
    if (!fs.statSync(repo).isDirectory()) {
      return projectIneligible(
        "当前项目路径不是目录，无法使用纯苦力隔离沙箱，请检查项目目录或改用普通订阅入口",
      );
    }
  } catch {
    return projectIneligible(
      "当前项目目录不存在或无法访问，无法使用纯苦力隔离沙箱，请检查项目路径或改用普通订阅入口",
    );
  }

  const kbDir = opts.kbDir?.trim() || undefined;
  const physicalKbDir = kbDir ? resolvePhysical(kbDir) : undefined;
  if (kbDir && (isPathInside(path.resolve(kbDir), repo) || (physicalKbDir && isPathInside(physicalKbDir, repo)))) {
    return projectIneligible(
      "当前项目目录位于知识库范围内，无法使用纯苦力隔离沙箱，请直接改用普通订阅入口",
    );
  }

  const candidatePaths = new Set([path.resolve(rawDir), repo]);
  for (const projectCwd of candidatePaths) {
    const sensitivity = evaluateProjectSensitivity({
      dataDir: opts.dataDir,
      projectName: opts.projectName ?? undefined,
      projectCwd,
      kbDir: physicalKbDir,
    });
    if (sensitivity.sensitive) {
      return projectIneligible(
        "当前项目命中敏感或知识库排除策略，无法使用纯苦力隔离沙箱，请直接改用普通订阅入口",
      );
    }
  }

  const top = await gitProbe(repo, ["rev-parse", "--show-toplevel"]);
  if (!top.ok || !top.stdout) {
    return projectIneligible(
      "当前项目不是 Git 仓库（或无提交记录），无法使用纯苦力隔离沙箱，请直接改用普通订阅入口或先初始化 Git 仓库",
      "在项目目录执行 git init 并创建首次提交，或切换至普通订阅入口",
    );
  }

  let topReal: string;
  try {
    topReal = fs.realpathSync(top.stdout);
  } catch {
    return projectIneligible(
      "无法解析当前项目的 Git 根目录，无法使用纯苦力隔离沙箱，请检查仓库目录或改用普通订阅入口",
    );
  }
  if (topReal !== repo) {
    return projectIneligible(
      "当前目录不是 Git 仓库根目录，无法使用纯苦力隔离沙箱，请切换到 Git 根目录或直接改用普通订阅入口",
      `请将项目目录切换至 Git 根目录：${topReal}`,
    );
  }

  const head = await gitProbe(repo, ["rev-parse", "--verify", "HEAD^{commit}"]);
  if (!head.ok || !head.stdout) {
    return projectIneligible(
      "当前 Git 仓库还没有提交记录（无有效 HEAD 提交），无法使用纯苦力隔离沙箱，请先初始化首次提交或改用普通订阅入口",
      "在仓库中提交至少一次基线提交（git add && git commit），或改用普通订阅入口",
    );
  }

  let sandboxImage: string | undefined;
  if (opts.checkSandbox !== false) {
    const probe =
      typeof opts.checkSandbox === "function"
        ? await opts.checkSandbox()
        : await probePureLaborSandbox();
    if (!probe.ok) {
      const detail = probe.suggestion ? `${probe.summary}。建议：${probe.suggestion}` : probe.summary;
      return {
        ok: false,
        category: "sandbox_unavailable",
        code: PURE_LABOR_ERROR_CODES.SANDBOX_UNAVAILABLE,
        status: 503,
        retryable: false,
        message: detail,
        ...(probe.suggestion ? { suggestion: probe.suggestion } : {}),
        sandboxImage: probe.image,
      };
    }
    sandboxImage = probe.image;
  }

  if (typeof opts.checkProviderPool === "function") {
    const pool = await opts.checkProviderPool();
    if (!pool.ok) {
      return {
        ok: false,
        category: "provider_unavailable",
        code: PURE_LABOR_ERROR_CODES.PROVIDER_UNAVAILABLE,
        status: 503,
        retryable: true,
        message: pool.message || "纯苦力公益供应商池当前不可用或已全部耗尽，请稍后重试或改用普通订阅入口",
        ...(pool.suggestion ? { suggestion: pool.suggestion } : {}),
      };
    }
  } else if (opts.checkProviderPool === true && opts.dataDir) {
    const { apiMetaFile } = resolveCredentialStorePaths(opts.dataDir);
    if (fs.existsSync(apiMetaFile)) {
      const providers = readApiKeyProviderMetadataUnlocked(opts.dataDir);
      const billingPolicy = readPreflightBillingPolicy(opts.dataDir);
      const normTargetProviderId = opts.targetProviderId?.trim().toLowerCase();
      if (
        opts.isManualTarget === true &&
        normTargetProviderId &&
        normTargetProviderId !== PURE_LABOR_POOL_PROVIDER_ID
      ) {
        const target = providers.find((p) => p.providerId === normTargetProviderId);
        if (!target) {
          return {
            ok: false,
            category: "provider_unavailable",
            code: PURE_LABOR_ERROR_CODES.PROVIDER_UNAVAILABLE,
            status: 503,
            retryable: false,
            message: `未找到所选纯苦力渠道：${normTargetProviderId}`,
          };
        }
        if (!target.enabled || isExcludedWelfareProvider(target, billingPolicy)) {
          return {
            ok: false,
            category: "provider_unavailable",
            code: PURE_LABOR_ERROR_CODES.PROVIDER_UNAVAILABLE,
            status: 503,
            retryable: false,
            message: `所选渠道「${target.displayName}」已停用或被跳过`,
          };
        }
        const hasActiveKey = !target.keys?.length || target.keys.some((k) => k.enabled && !k.skipReason);
        if (!hasActiveKey) {
          return {
            ok: false,
            category: "provider_unavailable",
            code: PURE_LABOR_ERROR_CODES.PROVIDER_UNAVAILABLE,
            status: 503,
            retryable: false,
            message: `所选渠道「${target.displayName}」当前没有可用的启用密钥`,
          };
        }
        const wantedModel = opts.targetModelId?.trim();
        if (wantedModel) {
          const matchedModel =
            target.models.find((m) => m.id === wantedModel) ??
            target.models.find((m) => m.id.toLowerCase() === wantedModel.toLowerCase());
          if (matchedModel && !isApiKeyModelEnabled(matchedModel)) {
            return {
              ok: false,
              category: "provider_unavailable",
              code: PURE_LABOR_ERROR_CODES.PROVIDER_UNAVAILABLE,
              status: 403,
              retryable: false,
              message: `模型「${matchedModel.displayName?.trim() || wantedModel}」已在渠道「${target.displayName}」中停用`,
            };
          }
        }
      } else {
        const hasUsable = providers.some(p => isEligibleAutoPureLaborProvider(p, billingPolicy));
        if (!hasUsable) {
          return {
            ok: false,
            category: "provider_unavailable",
            code: PURE_LABOR_ERROR_CODES.PROVIDER_UNAVAILABLE,
            status: 503,
            retryable: true,
            message: "当前没有可用的纯苦力公益供应商渠道，请检查公益池配置或改用普通订阅入口",
          };
        }
      }
    }
  }

  return {
    ok: true,
    repoRoot: repo,
    head: head.stdout,
    ...(sandboxImage ? { sandboxImage } : {}),
  };
}

export async function runPureLaborPreflightForProject(
  opts: PureLaborPreflightOptions,
): Promise<PureLaborPreflightResult> {
  const result = await preflightPureLaborEligibility(opts);
  if (!result.ok) {
    throw httpError(result.status ?? 409, result.message ?? "纯苦力资格预检未通过", {
      code: result.code,
      category: result.category,
      retryable: result.retryable,
      ...(result.suggestion ? { suggestion: result.suggestion } : {}),
    });
  }
  return result;
}

export function classifyPureLaborFailure(error: unknown): PureLaborFailureClassification {
  const obj = error && typeof error === "object" ? (error as Record<string, unknown>) : {};
  const envelope =
    obj.errorEnvelope && typeof obj.errorEnvelope === "object"
      ? (obj.errorEnvelope as Record<string, unknown>)
      : undefined;
  const code =
    typeof obj.code === "string"
      ? obj.code
      : typeof envelope?.code === "string"
        ? envelope.code
        : undefined;
  const category = typeof obj.category === "string" ? obj.category : undefined;
  const rawStatus =
    typeof obj.status === "number"
      ? obj.status
      : typeof obj.statusCode === "number"
        ? obj.statusCode
        : typeof envelope?.status === "number"
          ? envelope.status
          : undefined;
  const message =
    (typeof obj.detail === "string" && obj.detail.trim()) ||
    (error instanceof Error && error.message.trim()) ||
    (typeof obj.message === "string" && obj.message.trim()) ||
    String(error ?? "纯苦力执行失败");
  const suggestion = typeof obj.suggestion === "string" ? obj.suggestion : undefined;

  if (
    code === PURE_LABOR_ERROR_CODES.PROJECT_INELIGIBLE ||
    category === "project_ineligible" ||
    /不是\s*Git\s*仓库|Git\s*项目的?根目录|不是\s*Git\s*仓库根目录|无有效\s*HEAD|还没有提交记录|位于知识库范围|敏感(?:或知识库)?排除|未授权苦力|项目目录不存在|项目路径不是目录/i.test(
      message,
    )
  ) {
    return {
      category: "project_ineligible",
      code: PURE_LABOR_ERROR_CODES.PROJECT_INELIGIBLE,
      status: rawStatus === 403 ? 403 : 409,
      retryable: false,
      message,
      ...(suggestion ? { suggestion } : {}),
    };
  }

  if (
    code === PURE_LABOR_ERROR_CODES.SANDBOX_UNAVAILABLE ||
    category === "sandbox_unavailable" ||
    /Docker|隔离环境|隔离沙箱|预装镜像|镜像缺失|苦力镜像|沙箱路径|桥接已退出|未能确认苦力\s*Codex\s*沙箱/i.test(
      message,
    )
  ) {
    return {
      category: "sandbox_unavailable",
      code: PURE_LABOR_ERROR_CODES.SANDBOX_UNAVAILABLE,
      status: 503,
      retryable: false,
      message,
      ...(suggestion ? { suggestion } : {}),
    };
  }

  return {
    category: "provider_unavailable",
    code: PURE_LABOR_ERROR_CODES.PROVIDER_UNAVAILABLE,
    status: rawStatus && rawStatus >= 400 && rawStatus < 600 ? rawStatus : 503,
    retryable: true,
    message,
    ...(suggestion ? { suggestion } : {}),
  };
}
