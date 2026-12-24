import { isPathInsideRoot, isSensitiveLexicalPath, normalizeSlashPath } from "./sensitivePaths";
/**
 * Pure L0 helper identifying sensitive projects/directories (such as ERP / production business systems,
 * configured Knowledge Base / vault directories, or local secret stores) where external
 * high-risk welfare API-key pools ("pure_labor") must be disabled by default.
 */

export interface ProjectSensitivityInput {
  projectName?: string | null;
  projectCwd?: string | null;
  kbDir?: string | null;
  dataDir?: string | null;
}

export interface ProjectSensitivityResult {
  sensitive: boolean;
  reason: string | null;
}

const GENERIC_PROD_ERP_TOKEN_RE =
  /(?:^|[/\\_\s.-])(?:[a-z]{0,4}erp|prod(?:uction)?|billing|payroll)(?:$|[/\\_\s.-])/i;
const KB_PATH_TOKEN_RE = /(?:^|[/\\])(?:obsidian-vault|01-精华层|second-brain)(?:$|[/\\])/i;
export function evaluateProjectSensitivity(input: ProjectSensitivityInput): ProjectSensitivityResult {
  const name = (input.projectName ?? "").trim();
  const cwd = (input.projectCwd ?? "").trim();
  const kbDir = (input.kbDir ?? "").trim();
  const normalized = normalizeSlashPath(cwd);
  const defaultWorktree = /^(.*)\/\.syn-v2\/modules\/conversations\/worktrees\/[^/]+\/[^/]+(?:\/|$)/i.exec(normalized);
  const dataDir = normalizeSlashPath(input.dataDir ?? "") ||
    (defaultWorktree && !isSensitiveLexicalPath(defaultWorktree[1], { includeCredentialDirNames: true })
      ? defaultWorktree[1] + "/.syn-v2" : undefined);

  if ((name && GENERIC_PROD_ERP_TOKEN_RE.test(name)) || (cwd && GENERIC_PROD_ERP_TOKEN_RE.test(cwd))) {
    return {
      sensitive: true,
      reason: "生产与业务系统项目默认禁用外部高危「纯苦力」公益站模型，防止业务代码与订单数据外泄",
    };
  }

  if ((kbDir && cwd && isPathInsideRoot(kbDir, cwd)) || (cwd && KB_PATH_TOKEN_RE.test(cwd)) ||
      (dataDir && isPathInsideRoot(dataDir + "/kb", cwd))) {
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

  if (cwd && (normalized.split("/").includes("..") || isSensitiveLexicalPath(cwd, {
    dataRoots: dataDir ? [dataDir] : [],
    includeCredentialDirNames: true,
  }))) {
    return {
      sensitive: true,
      reason: "密钥与凭据目录默认禁用外部高危「纯苦力」公益站模型",
    };
  }

  return { sensitive: false, reason: null };
}
