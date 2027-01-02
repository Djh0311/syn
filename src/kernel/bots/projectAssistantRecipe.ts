import type { ProjectRecord } from "../../shared/protocol";

export const PROJECT_ASSISTANT_RECIPE_MARKER = "[syn-role:project-assistant]";
export const PROJECT_ASSISTANT_MANAGED_BEGIN = "<!-- SYN-ASSISTANT-MANAGED:BEGIN (v4) -->";
export const PROJECT_ASSISTANT_MANAGED_END = "<!-- SYN-ASSISTANT-MANAGED:END -->";

export type ProjectAssistantRecipeSyncMode =
  | "managed_block"
  | "legacy_template_upgraded"
  | "unchanged"
  | "preserved_unrecognized";

export interface ProjectAssistantRecipeSyncPreview {
  changed: boolean;
  mode: ProjectAssistantRecipeSyncMode;
  beforeSection: string | null;
  afterSection: string | null;
  mergedContent: string;
  customPreserved?: boolean;
}

const MANAGED_BEGIN_RE = /<!--\s*SYN-ASSISTANT-MANAGED:BEGIN(?:\s*\([^)]*\))?\s*-->/;
const MANAGED_END_RE = /<!--\s*SYN-ASSISTANT-MANAGED:END\s*-->/;

const ROLE_MARKER_LINE = `- 角色标识：\`${PROJECT_ASSISTANT_RECIPE_MARKER}\``;
const BIND_PROJECT_LINE_RE = /^- 绑定项目：[^`\n]+（`[a-zA-Z0-9_.:-]+`）$/;
const PROJECT_CWD_LINE_RE = /^- 项目根目录：`[^`\n]+`$/;
const V2_PLAN_TOOL_LINE_RE =
  /^2\. \*\*按需读对项目计划与待办\*\*：涉及当前计划、总纲定位、待办清单或最近交接时，按需调用只读工具 `get_project_harness_plan\(\{ projectId: "[a-zA-Z0-9_.:-]+" \}\)`，严禁凭旧记忆猜进度。$/;

const STANDARD_V1_EXACT_LINES: ReadonlyMap<number, string> = new Map([
  [0, ROLE_MARKER_LINE],
  [3, "- 唤醒原则：仅在每日晨报取材或用户本人主动发消息时工作；不主动打扰。"],
  [4, "- 记忆与交接：沿用现有 8 KiB 薄记忆本、自动压缩与 2 小时空闲自动交接能力（仅整理自身会话）。"],
  [5, ""],
  [6, "## 严守边界（红线）"],
  [7, "1. **禁止主动派工（不主动派工）**：不得替用户向其他机器人、线程或远端节点下达开发/执行任务。"],
  [8, "2. **禁止代写正式决定**：不得擅自修改《总览.md》《项目卡-*.md》《最近动态.md》中的正式拍板/授权结论。"],
  [
    9,
    "3. **调查与证据纪律**：必须区分“普通对话 / 已归档对话 / 文件与测试实态 / 失败教训与被否决方案”；超过 500 字的用户消息必须按 `itemId` 调 `read_thread` 读完整原话与后续改口，严禁臆测。",
  ],
]);

const STANDARD_V2_EXACT_LINES: ReadonlyMap<number, string> = new Map([
  [0, ROLE_MARKER_LINE],
  [3, "- 唤醒原则：仅在每日晨报取材、讨论组正式拍板派发或用户本人主动发消息时工作；不主动打扰。"],
  [4, "- 记忆与交接：沿用现有 8 KiB 薄记忆本、自动压缩与 2 小时空闲自动交接能力（仅整理自身会话）。"],
  [5, ""],
  [6, "## 严守边界与协作纪律"],
  [
    7,
    "1. **禁止主动派工（不准擅自开新任务） vs 授权内可以分工**：严禁未经用户/老板授权擅自开启新任务或向外部节点/其他项目下达未授权工作；但在用户已明确拍板或当面授权的范围内，允许合理拆解并分工给子代理执行（子代理权限严格不超过当前主管）。",
  ],
  [
    9,
    "3. **读全本人原话与执行「以最新想法为准」**：涉及历史要求、临时改口或超过 500 字的用户消息，必须按 `threadId` / `itemId` 调用 `read_thread({ threadId, userOnly: true })` 回跳读取完整本人原话；同一议题前后变化时一律执行「以最新想法为准」。",
  ],
  [
    10,
    "4. **讨论组派发边界与禁止代写正式决定**：收到讨论组派发（`[讨论组拍板派发]`）时，仅执行已拍板且明确交办的部分；方向认可、待拍板与仅建议条目严格只读参考，严禁越界开工；不得擅自修改《总览.md》《项目卡-*.md》《最近动态.md》中的正式拍板/授权结论。",
  ],
  [
    11,
    "5. **调查与证据纪律**：必须区分“普通对话 / 已归档对话 / 文件与测试实态 / 失败教训与被否决方案”，所有结论与完成汇报以真实运行与文件证据为准。",
  ],
]);

const DELEGATION_BOUNDARY = "1. **未授权禁止主动派工，授权内可以分工**。严禁未经用户/老板授权擅自开启新任务。子代理权限严格不超过当前主管，继承项目敏感限制、只读范围和待确认事项。";
const PROJECT_ASSISTANT_DELEGATION_LINES = [
  "6. 你负责统筹与记账。在轻量记忆本记录目标、阶段、决定、进度、卡点与下一步，交接只留结论和证据位置。",
  "7. 已授权的大范围调查、排障、开发、测试要主动派子代理。先定分工和验收条件，开发和测试分开，收回结论、证据、风险与未验证项后自行裁决。晨报取材只派只读调查，不能借机开工。",
] as const;

// Only the model labels varied between these two legacy delegation templates.
const V2_FALLBACK_PATTERNS = [
  /^8\. 非敏感调查、施工、测试优先经 spawn_subagent 使用纯苦力池，勿误用原生 AGY 子代理消耗自有额度。主管在任务书中直接写明目标、范围、红线与验收条件，通过 wait_threads 等待并用 read_thread 回收证据。苦力耗尽交回主管核对进度后，依次改派自有 [A-Za-z0-9. -]{1,64}、自有 Codex 订阅。敏感项目或材料只用自有订阅，不用苦力。无授权不得转按量付费。$/,
  /^8\. 非敏感子任务用网关「苦力按序」xHigh。耗尽就把进度交回主管，核对已执行操作后再由主管依次改派自有 [A-Za-z0-9. -]{1,64}、[A-Za-z0-9. -]{1,64}。敏感项目或材料只用自有订阅，不用苦力。无授权不得转按量付费。$/,
];

function trimBlankEdgeLines(lines: readonly string[]): string[] {
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start]!.trim() === "") start++;
  while (end > start && lines[end - 1]!.trim() === "") end--;
  return lines.slice(start, end);
}

function isStandardLegacyV1Lines(rawLines: readonly string[]): boolean {
  const lines = trimBlankEdgeLines(rawLines).map((line) => line.trim());
  if (lines.length !== 10) return false;
  if (!BIND_PROJECT_LINE_RE.test(lines[1]!)) return false;
  if (!PROJECT_CWD_LINE_RE.test(lines[2]!)) return false;
  for (const [idx, expected] of STANDARD_V1_EXACT_LINES) {
    if (lines[idx] !== expected) return false;
  }
  return true;
}

function isStandardManagedV2Lines(rawLines: readonly string[]): boolean {
  const lines = trimBlankEdgeLines(rawLines).map((line) => line.trim());
  const current = lines.length === 15 &&
    PROJECT_ASSISTANT_DELEGATION_LINES.every((line, i) => lines[12 + i] === line) &&
    V2_FALLBACK_PATTERNS.some(pattern => pattern.test(lines[14]!));
  if (!current && lines.length !== 12) return false;
  if (!BIND_PROJECT_LINE_RE.test(lines[1]!)) return false;
  if (!PROJECT_CWD_LINE_RE.test(lines[2]!)) return false;
  if (!V2_PLAN_TOOL_LINE_RE.test(lines[8]!)) return false;
  for (const [idx, expected] of STANDARD_V2_EXACT_LINES) {
    if (lines[idx] !== (current && idx === 7 ? DELEGATION_BOUNDARY : expected)) return false;
  }
  return true;
}

const V3_WAKE_LINE =
  "- 唤醒原则：仅在每日晨报取材、晨报拍板承接、讨论组正式拍板派发或用户本人主动发消息时工作；不主动打扰。";
const V3_MEMORY_LINE =
  "- 记忆与交接：沿用 8 KiB 薄记忆本、自动压缩与 2 小时空闲自动交接（仅整理自身会话），只留结论、卡点与证据路径。";
const V3_PLAN_LINE_RE =
  /^2\. \*\*按需读项目计划与待办\*\*：涉及当前计划、待办或最近交接时调用 `get_project_harness_plan\(\{ projectId: "[a-zA-Z0-9_.:-]+" \}\)`，不凭旧记忆猜进度。$/;
const v3PlanLine = (projectId: string) =>
  `2. **按需读项目计划与原话证据**：涉及当前计划、待办或最近交接时调用 \`get_project_harness_plan({ projectId: "${projectId}" })\`，核查本人原话或长消息按 \`itemId\` 回读，不凭旧记忆猜进度。`;
const V3_BOUNDARY_LINE =
  "3. **派发边界与禁止代写正式决定**：收到晨报拍板承接或讨论组派发（`[讨论组拍板派发]`）时，仅执行已拍板交办项；禁止代写正式决定（不代写知识库《总览.md》《项目卡-*.md》《最近动态.md》中的正式拍板结论）。";
const V3_CAPABILITY_LINE =
  "4. 经 `invoke_capability` 按需调用 `propose_ai_idea`（仅极高价值、有硬证据且直击主业痛点，严禁自嗨）与 `kb_recall_cite`（定稿/成品真实采用主动召回的外部剪藏时回记一次引用，防 30 天误停推）。";
const V3_EXACT_LINES: ReadonlyMap<number, string> = new Map([
  [0, ROLE_MARKER_LINE],
  [3, V3_WAKE_LINE],
  [4, V3_MEMORY_LINE],
  [5, ""],
  [6, "## 项目助手专属职责"],
  [7, "1. **未授权禁止主动派工，授权内可以分工**：严禁未经用户/老板授权擅自开启新任务；授权内可拆解分工给子代理（子代理权限严格不超过当前主管）。"],
  [9, "3. **派发与正式文档边界**：收到晨报拍板承接或讨论组派发（`[讨论组拍板派发]`）时，仅执行已拍板交办项；不代写知识库《总览.md》《项目卡-*.md》《最近动态.md》中的正式拍板结论。"],
]);

function isStandardManagedV3Lines(rawLines: readonly string[]): boolean {
  const lines = trimBlankEdgeLines(rawLines).map((line) => line.trim());
  if (lines.length !== 10 && !(lines.length === 11 && lines[10] === V3_CAPABILITY_LINE)) return false;
  if (!BIND_PROJECT_LINE_RE.test(lines[1]!)) return false;
  if (!PROJECT_CWD_LINE_RE.test(lines[2]!)) return false;
  const projectId = /（`([a-zA-Z0-9_.:-]+)`）$/.exec(lines[1]!)?.[1];
  const current = projectId && lines[8] === v3PlanLine(projectId) && lines[9] === V3_BOUNDARY_LINE;
  if (!current && !V3_PLAN_LINE_RE.test(lines[8]!)) return false;
  for (const [idx, expected] of V3_EXACT_LINES) {
    if (idx === 9 && current) continue;
    if (lines[idx] !== expected) return false;
  }
  return true;
}

const V4_WAKE_LINE =
  "- 唤醒原则：在每日晨报取材、晨报拍板承接、讨论组正式拍板派发、子代理完工自动回传收口或用户本人主动发消息时工作；未授权不擅自开启新任务。";
const V4_MEMORY_LINE =
  "- 记忆与交接：沿用 8 KiB 薄记忆本（通过 `update_bot_memory` 绑定自身 `botId` 仅记录带日期与来源的长期事实，建议 4–6 KiB）、真实压缩次数驱动自动换窗交接与 `done.md` 完工单（临时在跑进度进交接单，已完流水归 `done.md`）。";
const V4_DELEGATION_LINE =
  "1. **未授权禁止主动派工，授权内可以分工**：严禁未经用户/老板授权擅自开启新任务；授权内按实际任务类型灵活拆解并分工给子代理（无固定比例要求，子代理权限严格不超过当前主管）；需长期专项跟进时可提议新建常驻专家子代理，经老板确认后启用。";
const V4_CROSS_PROJECT_LINE =
  "5. **跨项目主动沟通与核对**：涉及其他关联项目时，主动使用现有跨项目查询、读取对方项目计划/对话/知识库，或必要时经现有助手入口向对方项目助手了解进展与接口现状、核清后再回复老板（只了解与核对情况，未获授权严禁替老板向其他项目派活开工）。";

const V4_EXACT_LINES: ReadonlyMap<number, string> = new Map([
  [0, ROLE_MARKER_LINE],
  [3, V4_WAKE_LINE],
  [4, V4_MEMORY_LINE],
  [5, ""],
  [6, "## 项目助手专属职责"],
  [7, V4_DELEGATION_LINE],
  [9, V3_BOUNDARY_LINE],
  [10, V3_CAPABILITY_LINE],
]);

function isStandardManagedV4Lines(rawLines: readonly string[]): boolean {
  const lines = trimBlankEdgeLines(rawLines).map((line) => line.trim());
  const isLegacyV4 = lines.length === 11;
  const isCurrentV4 = lines.length === 12 && lines[11] === V4_CROSS_PROJECT_LINE;
  if (!isLegacyV4 && !isCurrentV4) return false;
  if (!BIND_PROJECT_LINE_RE.test(lines[1]!)) return false;
  if (!PROJECT_CWD_LINE_RE.test(lines[2]!)) return false;
  const projectId = /（`([a-zA-Z0-9_.:-]+)`）$/.exec(lines[1]!)?.[1];
  if (!projectId || lines[8] !== v3PlanLine(projectId)) return false;
  for (const [idx, expected] of V4_EXACT_LINES) {
    if (lines[idx] !== expected) return false;
  }
  return true;
}

function isKnownStandardManagedBody(innerBody: string): boolean {
  const lines = innerBody.replace(/\r\n/g, "\n").split("\n");
  return (
    isStandardLegacyV1Lines(lines) ||
    isStandardManagedV2Lines(lines) ||
    isStandardManagedV3Lines(lines) ||
    isStandardManagedV4Lines(lines)
  );
}

function findStrictLegacyV1Range(normalizedExisting: string): { startOffset: number; endOffset: number } | null {
  const lines = normalizedExisting.split("\n");
  const starts: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]!.trim() === ROLE_MARKER_LINE) starts.push(i);
  }
  if (starts.length !== 1) return null;
  const startIdx = starts[0]!;
  if (startIdx + 10 > lines.length) return null;
  const candidate = lines.slice(startIdx, startIdx + 10);
  if (!isStandardLegacyV1Lines(candidate)) return null;

  // Reject if the user appended extra numbered rule items directly into ## 严守边界（红线）.
  for (let j = startIdx + 10; j < lines.length; j++) {
    const trimmed = lines[j]!.trim();
    if (!trimmed) continue;
    if (/^\d+\.\s/.test(trimmed)) return null;
    break;
  }

  let startOffset = 0;
  for (let i = 0; i < startIdx; i++) {
    startOffset += lines[i]!.length + 1;
  }
  let endOffset = startOffset;
  for (let i = startIdx; i < startIdx + 10; i++) {
    endOffset += lines[i]!.length + (i < startIdx + 9 ? 1 : 0);
  }
  return { startOffset, endOffset };
}

function normalizeManagedBlock(nextManaged: string): string {
  const normalized = nextManaged.replace(/\r\n/g, "\n").trim();
  const beginMatch = MANAGED_BEGIN_RE.exec(normalized);
  const endMatch = MANAGED_END_RE.exec(normalized);
  if (beginMatch && endMatch && beginMatch.index < endMatch.index) {
    return normalized.slice(beginMatch.index, endMatch.index + endMatch[0].length);
  }
  return [PROJECT_ASSISTANT_MANAGED_BEGIN, normalized, PROJECT_ASSISTANT_MANAGED_END].join("\n");
}

/**
 * Build the lean Layer-4 managed section for a project assistant recipe (v4).
 * Global baseline rules & workflow procedures live in Layer 2/3 and are NOT duplicated here.
 */
export function buildProjectAssistantManagedSection(
  project: Pick<ProjectRecord, "projectId" | "name" | "cwd">,
): string {
  return [
    PROJECT_ASSISTANT_MANAGED_BEGIN,
    ROLE_MARKER_LINE,
    `- 绑定项目：${project.name}（\`${project.projectId}\`）`,
    `- 项目根目录：\`${project.cwd}\``,
    V4_WAKE_LINE,
    V4_MEMORY_LINE,
    "",
    "## 项目助手专属职责",
    V4_DELEGATION_LINE,
    v3PlanLine(project.projectId),
    V3_BOUNDARY_LINE,
    V3_CAPABILITY_LINE,
    V4_CROSS_PROJECT_LINE,
    PROJECT_ASSISTANT_MANAGED_END,
  ].join("\n");
}

/** Build the standard persistent recipe for a project assistant. */
export function buildProjectAssistantRecipe(project: Pick<ProjectRecord, "projectId" | "name" | "cwd">): string {
  return [`# 项目助手固定配方 · ${project.name}`, "", buildProjectAssistantManagedSection(project)].join("\n");
}

/**
 * Pure diff/preview helper comparing an existing project assistant recipe against the latest
 * managed generic section while strictly preserving all user-authored custom content outside anchors.
 * Unrecognized legacy/custom layouts without anchors are preserved verbatim.
 */
export function previewProjectAssistantRecipeSync(
  existing: string,
  nextManaged: string,
): ProjectAssistantRecipeSyncPreview {
  const normalizedExisting = existing.replace(/\r\n/g, "\n");
  const targetBlock = normalizeManagedBlock(nextManaged);

  const beginMatch = MANAGED_BEGIN_RE.exec(normalizedExisting);
  const endMatch = MANAGED_END_RE.exec(normalizedExisting);
  if (beginMatch || endMatch) {
    if (!beginMatch || !endMatch || beginMatch.index >= endMatch.index) {
      return {
        changed: false,
        mode: "preserved_unrecognized",
        beforeSection: null,
        afterSection: null,
        mergedContent: existing,
        customPreserved: true,
      };
    }
    const afterBegin = normalizedExisting.slice(beginMatch.index + beginMatch[0].length);
    const afterEnd = normalizedExisting.slice(endMatch.index + endMatch[0].length);
    if (MANAGED_BEGIN_RE.test(afterBegin) || MANAGED_END_RE.test(afterEnd)) {
      return {
        changed: false,
        mode: "preserved_unrecognized",
        beforeSection: null,
        afterSection: null,
        mergedContent: existing,
        customPreserved: true,
      };
    }
    const beforeSection = normalizedExisting.slice(beginMatch.index, endMatch.index + endMatch[0].length);
    if (beforeSection === targetBlock) {
      return {
        changed: false,
        mode: "unchanged",
        beforeSection,
        afterSection: targetBlock,
        mergedContent: existing,
      };
    }
    const innerBody = normalizedExisting.slice(beginMatch.index + beginMatch[0].length, endMatch.index);
    if (!isKnownStandardManagedBody(innerBody)) {
      return {
        changed: false,
        mode: "preserved_unrecognized",
        beforeSection,
        afterSection: null,
        mergedContent: existing,
        customPreserved: true,
      };
    }
    const mergedContent =
      normalizedExisting.slice(0, beginMatch.index) +
      targetBlock +
      normalizedExisting.slice(endMatch.index + endMatch[0].length);
    return {
      changed: true,
      mode: "managed_block",
      beforeSection,
      afterSection: targetBlock,
      mergedContent,
    };
  }

  const legacyRange = findStrictLegacyV1Range(normalizedExisting);
  if (legacyRange) {
    const beforeSection = normalizedExisting.slice(legacyRange.startOffset, legacyRange.endOffset);
    const mergedContent =
      normalizedExisting.slice(0, legacyRange.startOffset) +
      targetBlock +
      normalizedExisting.slice(legacyRange.endOffset);
    return {
      changed: mergedContent !== normalizedExisting,
      mode: "legacy_template_upgraded",
      beforeSection,
      afterSection: targetBlock,
      mergedContent,
    };
  }

  return {
    changed: false,
    mode: "preserved_unrecognized",
    beforeSection: null,
    afterSection: null,
    mergedContent: existing,
    customPreserved: true,
  };
}

/** Pure merge helper returning the synced recipe content while preserving all user customizations. */
export function mergeProjectAssistantRecipe(existing: string, nextManaged: string): string {
  return previewProjectAssistantRecipeSync(existing, nextManaged).mergedContent;
}

/**
 * Gently sync the managed section of an existing dedicated project assistant recipe,
 * verifying the recipe still carries `PROJECT_ASSISTANT_RECIPE_MARKER` and was not concurrently modified.
 */
export function syncProjectAssistantRecipeIfNeeded(params: {
  project: Pick<ProjectRecord, "projectId" | "name" | "cwd">;
  botId: string;
  getRecipe?: (botId: string) => { content: string };
  saveRecipe?: (botId: string, content: string) => unknown;
}): { updated: boolean; mode: ProjectAssistantRecipeSyncMode } {
  const { project, botId, getRecipe, saveRecipe } = params;
  if (!getRecipe || !saveRecipe) return { updated: false, mode: "unchanged" };
  let beforeContent: string;
  try {
    beforeContent = getRecipe(botId).content;
  } catch (err) {
    console.warn("[projectAssistantRecipe] read existing assistant recipe failed:", botId, err);
    return { updated: false, mode: "preserved_unrecognized" };
  }
  if (!beforeContent.includes(PROJECT_ASSISTANT_RECIPE_MARKER)) {
    return { updated: false, mode: "preserved_unrecognized" };
  }
  const preview = previewProjectAssistantRecipeSync(beforeContent, buildProjectAssistantRecipe(project));
  if (!preview.changed) {
    return { updated: false, mode: preview.mode };
  }
  try {
    const latestContent = getRecipe(botId).content;
    if (latestContent !== beforeContent) {
      return { updated: false, mode: "preserved_unrecognized" };
    }
    saveRecipe(botId, preview.mergedContent);
    return { updated: true, mode: preview.mode };
  } catch (err) {
    console.warn("[projectAssistantRecipe] gentle recipe sync skipped:", botId, err);
    return { updated: false, mode: "preserved_unrecognized" };
  }
}

/**
 * Async variant of `syncProjectAssistantRecipeIfNeeded` so both local and remote project assistant
 * reuse paths enforce identical marker, strict template-match, and concurrent-modification checks.
 */
export async function syncProjectAssistantRecipeIfNeededAsync(params: {
  project: Pick<ProjectRecord, "projectId" | "name" | "cwd">;
  botId: string;
  getRecipe?: (botId: string) => { content: string } | Promise<{ content: string }>;
  saveRecipe?: (botId: string, content: string) => unknown | Promise<unknown>;
}): Promise<{ updated: boolean; mode: ProjectAssistantRecipeSyncMode }> {
  const { project, botId, getRecipe, saveRecipe } = params;
  if (!getRecipe || !saveRecipe) return { updated: false, mode: "unchanged" };
  let beforeContent: string;
  try {
    beforeContent = (await getRecipe(botId)).content;
  } catch (err) {
    console.warn("[projectAssistantRecipe] read existing assistant recipe failed:", botId, err);
    return { updated: false, mode: "preserved_unrecognized" };
  }
  if (!beforeContent.includes(PROJECT_ASSISTANT_RECIPE_MARKER)) {
    return { updated: false, mode: "preserved_unrecognized" };
  }
  const preview = previewProjectAssistantRecipeSync(beforeContent, buildProjectAssistantRecipe(project));
  if (!preview.changed) {
    return { updated: false, mode: preview.mode };
  }
  try {
    const latestContent = (await getRecipe(botId)).content;
    if (latestContent !== beforeContent) {
      return { updated: false, mode: "preserved_unrecognized" };
    }
    await saveRecipe(botId, preview.mergedContent);
    return { updated: true, mode: preview.mode };
  } catch (err) {
    console.warn("[projectAssistantRecipe] gentle recipe sync skipped:", botId, err);
    return { updated: false, mode: "preserved_unrecognized" };
  }
}
