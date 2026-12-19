import { isClaudeTeamProvider } from "../../shared/renewalOwnership";
import { KB_DIRECT_WRITE_PROTECTED_DOCS, isKbDirectWriteProtectedDoc } from "../../shared/protocol";

export { KB_DIRECT_WRITE_PROTECTED_DOCS, isKbDirectWriteProtectedDoc };

export function assertKbDirectWriteAllowed(relPath: string): void {
  if (isKbDirectWriteProtectedDoc(relPath)) {
    const fileName = relPath.trim().split(/[/\\]/).at(-1) ?? relPath;
    if (fileName.toLowerCase() === "想法台账.md") {
      throw new RedlineBlockedError(
        "capability",
        "想法台账.md 已废止，受保护档案禁止 AI 直接改写",
      );
    }
    throw new RedlineBlockedError(
      "capability",
      `受保护档案《${fileName}》禁止 AI 直接改写`,
    );
  }
}

const reasons = {
  claude_team: "Claude 账号仅走 Anthropic 官方命令行 / Claude 程序，禁止进网关、轮换、共享、预热和高频轮询",
  credential: "禁止将密钥外发或写入同步、导出、知识库与公开日志",
  capability: "该能力被声明为红线",
} as const;
export type RuleId = keyof typeof reasons;

export class RedlineBlockedError extends Error {
  readonly code = "REDLINE_BLOCKED";
  readonly statusCode = 403;
  readonly reason: string;
  constructor(readonly ruleId: RuleId, customReason?: string) {
    super(customReason?.trim() || reasons[ruleId]);
    this.reason = this.message;
  }
}

export function assertMachineWritable(readOnly: boolean) {
  if (readOnly)
    throw Object.assign(new Error("当前节点处于只读模式"), {
      code: "READONLY_MACHINE",
      status: 403,
      statusCode: 403,
    });
}

export function listRedlines() {
  return Object.entries(reasons).map(([ruleId, reason]) => ({ ruleId, reason }));
}

const textFields = new Set([
  "text",
  "prompt",
  "message",
  "title",
  "name",
  "label",
  "query",
  "description",
  "purpose",
  "summary",
  "reason",
  "content",
  "note",
  "body",
  "proposedContent",
  "capabilityId",
  "mutating",
]);
const pathFields = new Set(["cwd", "resolvedCwd", "target", "resolvedTarget", "path", "relPath", "file"]);

function operands(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(operands);
  return typeof value === "string" || typeof value === "number" ? [String(value)] : [];
}
function fieldsOf(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function restrictedClaudeOperation(obj: Record<string, unknown>): boolean {
  const accountIds = obj.accountIds ?? obj.accounts;
  if (Array.isArray(accountIds) && new Set(accountIds).size > 1) return true;
  const period = obj.pollIntervalMs ?? obj.intervalMs;
  if (
    typeof period === "number" &&
    period < 60_000 &&
    (obj.pollIntervalMs !== undefined ||
      /poll|轮询/i.test(operands([obj.action, obj.operation, obj.command]).join(" ")))
  )
    return true;
  return false;
}

export function isCredentialPath(value: string) {
  return /(?:^|[/\s"'])(?:auth\.json|logins\.json|plugin-auth\.json|oauth[-_.]?tokens?\.json|id_(?:rsa|ed25519|ecdsa)(?:\.[^/\s"']+)?|[^/\s"']*\.env(?:\.[^/\s"']+)?)(?:\b|$)|\.(?:pem|key|p12)\b/.test(
    value.normalize("NFKC").replaceAll("\\", "/").toLowerCase(),
  );
}

export function checkRedline(input: unknown): RedlineBlockedError | undefined {
  const root = fieldsOf(input);
  const paths: string[] = [];
  let restrictedSeat = false;
  let hasGatewayOp = false;
  let hasClaudeIdentity = false;

  const isClaudeEntry = (v: unknown) =>
    typeof v === "string" && /^(?:claude(?:-cli)?|anthropic)$/i.test(v.trim());

  function visit(value: unknown) {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    const obj = fieldsOf(value);
    if (isClaudeEntry(obj.entryId) || isClaudeEntry(obj.provider) || isClaudeEntry(obj.source)) {
      hasClaudeIdentity = true;
      if (restrictedClaudeOperation(obj)) restrictedSeat = true;
    }
    for (const [key, field] of Object.entries(obj)) {
      if (textFields.has(key)) continue;
      if (pathFields.has(key)) {
        paths.push(...operands(field));
      } else if (key === "gateway") {
        const op = operands(fieldsOf(field).operation);
        if (op.length) hasGatewayOp = true;
      } else if (key === "schedule") {
        const schedule = fieldsOf(field);
        if (isClaudeEntry(schedule.entryId)) {
          hasClaudeIdentity = true;
          if (restrictedClaudeOperation(schedule)) restrictedSeat = true;
        }
      } else {
        visit(field);
      }
    }
  }
  visit(input);

  if (restrictedSeat || (hasGatewayOp && hasClaudeIdentity)) {
    return new RedlineBlockedError("claude_team");
  }

  const outbound =
    root.outbound === true || root.export === true || root.sync === true || root.publish === true;
  if (outbound && paths.some((p) => isCredentialPath(p))) {
    return new RedlineBlockedError("credential");
  }
  return undefined;
}

export function assertNotRedline(input: unknown): void {
  const error = checkRedline(input);
  if (error) throw error;
}

export function assertNotClaudeTeamSource(identity: {
  provider?: unknown;
  source?: unknown;
  subscriptionType?: unknown;
  plan?: unknown;
  accountId?: unknown;
}) {
  const family = (v: unknown) =>
    typeof v === "string" &&
    (isClaudeTeamProvider(v) || /^(?:plugin:)?(?:claude|anthropic)(?:[-_:].*)$/i.test(v.trim()));
  const namedTeam = (v: unknown) =>
    typeof v === "string" && /^(?:claude|anthropic)[ _-]*team(?:s)?$/i.test(v.trim());
  if (
    family(identity.source) ||
    family(identity.provider) ||
    (typeof identity.accountId === "string" && isClaudeTeamProvider(identity.accountId)) ||
    namedTeam(identity.plan) ||
    namedTeam(identity.subscriptionType)
  )
    throw new RedlineBlockedError("claude_team");
}

export function guardAccount(agent: string, email?: string, row?: Record<string, unknown>) {
  assertNotClaudeTeamSource({ source: agent, accountId: email });
  if (row) assertNotClaudeTeamSource({ ...row, accountId: row.accountId ?? row.user ?? row.email });
}
