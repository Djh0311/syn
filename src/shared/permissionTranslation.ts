import type { AcpConfigOption, PermissionMode } from "./protocol";

export interface PermissionOptionChoice {
  value: string;
  name: string;
  description?: string;
}

const PERMISSION_OPTION_ID_RE = /^(?:mode|session[_-]?mode|permission(?:[_-]?mode)?|approval(?:[_-]?mode|[_-]?policy)?|autonomy(?:[_-]?(?:mode|level))?|sandbox(?:[_-]?mode)?)$/i;

const PERMISSION_TOKEN_SET = new Set([
  "default",
  "normal",
  "spec",
  "ask",
  "manual",
  "prompt",
  "accept-edits",
  "acceptedits",
  "auto",
  "auto-low",
  "auto-medium",
  "auto-high",
  "auto-edit",
  "auto-approve",
  "smart",
  "bypass",
  "bypass-permissions",
  "bypasspermissions",
  "dangerously-skip-permissions",
  "dont-ask",
  "dontask",
  "full-access",
  "agent-full-access",
  "full-auto",
  "yolo",
  "read-only",
  "readonly",
  "workspace-write",
  "danger-full-access",
  "on-request",
  "untrusted",
  "never",
]);

function normalizeToken(raw: string): string {
  return raw.trim().toLowerCase().replace(/[\s_]+/g, "-");
}

export function flattenPermissionOptionChoices(
  opt: Extract<AcpConfigOption, { interactive: true }>,
): PermissionOptionChoice[] {
  const out: PermissionOptionChoice[] = [];
  for (const item of opt.options) {
    if ("options" in item) {
      for (const choice of item.options) {
        out.push({
          value: choice.value,
          name: choice.name || choice.value,
          description: choice.description,
        });
      }
    } else {
      out.push({
        value: item.value,
        name: item.name || item.value,
        description: item.description,
      });
    }
  }
  return out;
}

/**
 * Identifies an interactive ACP configOption that controls agent permission / approval / autonomy level
 * (such as AGY's `mode` = default/accept-edits/auto/plan or Devin's `mode` = accept-edits/smart/ask/plan/bypass),
 * so Syn's own PermissionPicker remains the single source of truth without duplicate conflicting dropdowns.
 */
export function isPermissionConfigOption(
  opt: AcpConfigOption,
): opt is Extract<AcpConfigOption, { interactive: true }> {
  if (!opt.interactive || /^(?:collaboration[-_]mode|fast-mode|speed)$/i.test(opt.id)) return false;
  const idMatch =
    opt.category === "mode" ||
    PERMISSION_OPTION_ID_RE.test(opt.id) ||
    /permission|approval|autonomy/i.test(opt.id) ||
    /permission|approval|autonomy/i.test(opt.name);
  if (!idMatch) return false;
  const choices = flattenPermissionOptionChoices(opt);
  if (!choices.length) return false;
  if (choices.some(c => c.value === "build") && choices.some(c => c.value === "plan")
    && !choices.some(c => ["accept-edits", "bypass", "auto"].includes(c.value))) return false;
  return choices.some((c) => {
    const val = normalizeToken(c.value);
    const name = normalizeToken(c.name);
    return (
      PERMISSION_TOKEN_SET.has(val) ||
      PERMISSION_TOKEN_SET.has(name) ||
      /bypass|accept-edits|auto-approve|full-access|danger/i.test(val) ||
      /bypass|accept-edits|auto-approve|full-access/i.test(name)
    );
  });
}

export function findPermissionConfigOption(
  configOptions?: readonly AcpConfigOption[],
): Extract<AcpConfigOption, { interactive: true }> | undefined {
  return configOptions?.find(isPermissionConfigOption);
}

/**
 * Translates Syn's authoritative PermissionMode (`ask` | `auto` | `bypass`) into the closest
 * matching option value exposed by an ACP agent's permission/mode configOption.
 */
export function translateSynPermissionToAgentValue(
  synMode: PermissionMode,
  opt: Extract<AcpConfigOption, { interactive: true }>,
): { configId: string; value: string } | null {
  const choices = flattenPermissionOptionChoices(opt);
  if (!choices.length) return null;

  const byNorm = new Map<string, PermissionOptionChoice>();
  for (const c of choices) {
    const normVal = normalizeToken(c.value);
    if (!byNorm.has(normVal)) byNorm.set(normVal, c);
  }

  const askChoice = byNorm.get("ask");
  // Devin CLI's "ask" mode is strictly Q&A without code changes; under Syn's "ask" (每步都问),
  // prefer a coding mode where Syn's session/request_permission gate prompts per action instead of disabling coding.
  const askIsReadOnly = Boolean(
    askChoice &&
      /without\s+code\s+changes|read[\s-]?only|no\s+(?:code\s+)?edits|answer\s+questions/i.test(
        `${askChoice.name} ${askChoice.description ?? ""}`,
      ),
  );

  const preferenceOrder: Record<PermissionMode, string[]> = {
    bypass: [
      "bypass",
      "bypass-permissions",
      "bypasspermissions",
      "dangerously-skip-permissions",
      "danger-full-access",
      "agent-full-access",
      "full-access",
      "auto-high",
      "yolo",
      "dont-ask",
      "dontask",
      "never",
      "full-auto",
      "auto",
      "auto-medium",
      "smart",
      "accept-edits",
      "acceptedits",
      "workspace-write",
      "code",
      "default",
    ],
    auto: [
      "accept-edits",
      "acceptedits",
      "auto-medium",
      "auto-low",
      "auto-edit",
      "auto",
      "smart",
      "workspace-write",
      "on-request",
      "code",
      "default",
    ],
    ask: askIsReadOnly
      ? ["default", "normal", "manual", "prompt", "on-request", "untrusted", "accept-edits", "acceptedits", "ask"]
      : ["default", "normal", "ask", "manual", "prompt", "on-request", "untrusted", "accept-edits", "acceptedits", "read-only", "readonly"],
  };

  for (const candidate of preferenceOrder[synMode]) {
    const hit = byNorm.get(candidate);
    if (hit) return { configId: opt.id, value: hit.value };
  }
  return null;
}

export function isFullPermissionValue(value?: string) {
  return ["agent-full-access", "danger-full-access", "full-access", "bypass", "bypass-permissions",
    "bypasspermissions", "dangerously-skip-permissions", "auto-high", "yolo"].includes(normalizeToken(value ?? ""));
}

export function nativePermissionHint(mode: PermissionMode, options?: readonly AcpConfigOption[]) {
  const opt = findPermissionConfigOption(options);
  if (!opt) return;
  const target = translateSynPermissionToAgentValue(mode, opt);
  const choices = flattenPermissionOptionChoices(opt);
  const hasFullPermissionOption = choices.some((c) => isFullPermissionValue(c.value));
  if (
    target?.value === opt.currentValue &&
    (mode !== "bypass" || !hasFullPermissionOption || isFullPermissionValue(opt.currentValue))
  ) {
    return;
  }
  const label = choices.find(c => c.value === opt.currentValue)?.name ?? opt.currentValue;
  return `智能体当前为 ${label}，未确认${mode === "bypass" ? "完全访问" : "所选权限"}`;
}
