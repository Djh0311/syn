/**
 * Pure L0 helper identifying sensitive projects/directories (such as ERP / production business systems,
 * configured Knowledge Base / vault directories, or local secret stores) where external
 * high-risk welfare API-key pools ("pure_labor") must be disabled by default.
 */

export interface ProjectSensitivityInput {
  projectName?: string | null;
  projectCwd?: string | null;
  kbDir?: string | null;
  customSensitivePatterns?: readonly string[] | null;
}

export interface ProjectSensitivityResult {
  sensitive: boolean;
  reason: string | null;
}

const GENERIC_PROD_ERP_TOKEN_RE =
  /(?:^|[/\\_\s.-])(?:[a-z]{0,4}erp|prod(?:uction)?|billing|payroll)(?:$|[/\\_\s.-])/i;
const KB_PATH_TOKEN_RE = /(?:^|[/\\])(?:obsidian-vault|01-精华层|second-brain)(?:$|[/\\])/i;
const SECRET_PATH_TOKEN_RE =
  /(?:^|[/\\])(?:\.syn-v2[/\\](?:secrets|keystore)|\.codex-jarvis|password-store|\.ssh|\.gnupg)(?:$|[/\\])/i;

function normalizePathForPrefixCheck(raw: string): string {
  const trimmed = raw.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  if (/^[A-Za-z]:/.test(trimmed) || trimmed.startsWith("/mnt/")) {
    return trimmed.toLowerCase();
  }
  return trimmed;
}

function isSameOrSubPath(candidateRaw: string, baseRaw: string): boolean {
  const candidate = normalizePathForPrefixCheck(candidateRaw);
  const base = normalizePathForPrefixCheck(baseRaw);
  if (!candidate || !base) return false;
  return candidate === base || candidate.startsWith(`${base}/`);
}

export function evaluateProjectSensitivity(input: ProjectSensitivityInput): ProjectSensitivityResult {
  const name = (input.projectName ?? "").trim();
  const cwd = (input.projectCwd ?? "").trim();
  const kbDir = (input.kbDir ?? "").trim();

  if (Array.isArray(input.customSensitivePatterns)) {
    const lowerName = name.toLowerCase();
    const lowerCwd = cwd.toLowerCase();
    for (const rawPattern of input.customSensitivePatterns) {
      const token = rawPattern.trim().toLowerCase();
      if (!token) continue;
      if ((lowerName && lowerName.includes(token)) || (lowerCwd && lowerCwd.includes(token))) {
        return {
          sensitive: true,
          reason: "敏感项目默认禁用外部高危「纯苦力」公益站模型，防止核心代码与业务数据外泄",
        };
      }
    }
  }

  if ((name && GENERIC_PROD_ERP_TOKEN_RE.test(name)) || (cwd && GENERIC_PROD_ERP_TOKEN_RE.test(cwd))) {
    return {
      sensitive: true,
      reason: "生产与业务系统项目默认禁用外部高危「纯苦力」公益站模型，防止业务代码与订单数据外泄",
    };
  }

  if ((kbDir && cwd && isSameOrSubPath(cwd, kbDir)) || (cwd && KB_PATH_TOKEN_RE.test(cwd))) {
    return {
      sensitive: true,
      reason: "个人知识库目录默认禁用外部高危「纯苦力」公益站模型，防止私密笔记与台账外泄",
    };
  }

  if (name && /^(?:obsidian-vault|知识库|第二大脑)$/i.test(name)) {
    return {
      sensitive: true,
      reason: "个人知识库项目默认禁用外部高危「纯苦力」公益站模型，防止私密笔记与台账外泄",
    };
  }

  if (cwd && SECRET_PATH_TOKEN_RE.test(cwd)) {
    return {
      sensitive: true,
      reason: "密钥与凭据目录默认禁用外部高危「纯苦力」公益站模型",
    };
  }

  return { sensitive: false, reason: null };
}
