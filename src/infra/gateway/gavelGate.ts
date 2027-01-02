import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { redactSecrets, redactValue } from "../../shared/blackbox";
import {
  projectGavelTwoColumnStatus,
  type GavelConfirmationStatus,
  type GavelExecutionStatus,
} from "../../shared/gavelStatus";
import { NATIVE_RENEWABLE_PROVIDERS } from "../../shared/gatewayVaultProtocol";
import { createModuleStorage, withBoundedFileLock, type SyncOnlyResult } from "./moduleStorage";

const category = z.enum(["spend_or_billing", "architecture_or_service_switch", "destructive_delete", "identity_or_rules", "archive_item"]);
export type GavelCategory = z.infer<typeof category>;

export const gavelExecutionReceiptSchema = z.object({
  status: z.enum(["running", "succeeded", "failed", "skipped_legacy"]),
  summary: z.string().optional(),
  error: z.string().optional(),
  errorCode: z.string().optional(),
  auditId: z.string().optional(),
  durationMs: z.number().int().nonnegative().optional(),
  startedAt: z.string().optional(),
  executedAt: z.string(),
});
export type GavelExecutionReceipt = z.infer<typeof gavelExecutionReceiptSchema>;

const frozenInvocationSchema = z.object({
  kind: z.enum(["capability", "http"]),
  capabilityId: z.string(),
  args: z.unknown(),
  rawInput: z.unknown().optional(),
  argsDigest: z.string(),
  frozenIntegrityDigest: z.string().optional(),
  secretsRedacted: z.literal(true).optional(),
  originalCaller: z.string(),
  originalTokenId: z.string(),
  originalDesktopUiAuthorized: z.boolean().optional(),
  originalDirectRoute: z.boolean().optional(),
  originalOwnerActionDenied: z.boolean().optional(),
  ticketSummary: z.string().optional(),
  ticketCategory: category.optional(),
  targetNode: z.string().optional(),
  accountTarget: z.string().optional(),
  originThreadId: z.string().optional(),
  originNodeId: z.string().optional(),
  originProjectId: z.string().optional(),
  method: z.string().optional(),
  urlPath: z.string().optional(),
  body: z.unknown().optional(),
});
export type FrozenGavelInvocation = z.infer<typeof frozenInvocationSchema>;

function normalizeFrozenJson(value: unknown): unknown {
  return value === undefined ? null : JSON.parse(JSON.stringify(value));
}

export function digestFrozenInvocation(frozen: Omit<FrozenGavelInvocation, "frozenIntegrityDigest">): string {
  return digestArgs({
    kind: frozen.kind,
    capabilityId: frozen.capabilityId,
    args: normalizeFrozenJson(frozen.args),
    rawInput: normalizeFrozenJson(frozen.rawInput),
    argsDigest: frozen.argsDigest,
    originalCaller: frozen.originalCaller,
    originalTokenId: frozen.originalTokenId,
    ...(frozen.originThreadId ? { originThreadId: frozen.originThreadId } : {}),
    ...(frozen.originNodeId ? { originNodeId: frozen.originNodeId } : {}),
    ...(frozen.originProjectId ? { originProjectId: frozen.originProjectId } : {}),
    targetNode: frozen.targetNode ?? null,
    accountTarget: frozen.accountTarget ?? null,
    method: frozen.method ?? null,
    urlPath: frozen.urlPath ?? null,
    body: normalizeFrozenJson(frozen.body),
    ...(frozen.secretsRedacted ? { secretsRedacted: true } : {}),
    ...(frozen.originalDesktopUiAuthorized !== undefined ? { originalDesktopUiAuthorized: frozen.originalDesktopUiAuthorized } : {}),
    ...(frozen.originalDirectRoute !== undefined ? { originalDirectRoute: frozen.originalDirectRoute } : {}),
    ...(frozen.originalOwnerActionDenied !== undefined ? { originalOwnerActionDenied: frozen.originalOwnerActionDenied } : {}),
    ...(frozen.ticketSummary !== undefined ? { ticketSummary: frozen.ticketSummary } : {}),
    ...(frozen.ticketCategory !== undefined ? { ticketCategory: frozen.ticketCategory } : {}),
  });
}

const GAVEL_SECRET_KEY_RE =
  /(?:^|[_-])(?:api[_-]?key|apikey|signing[_-]?secret|client[_-]?secret|webhook[_-]?secret|encrypt[_-]?key|private[_-]?key|secret|password|passwd|authorization|cookie)$|^(?:access|refresh|id|auth|session|bearer|oauth|api|client|bot|verification|sentry)[_-]?token$|^token$|[a-z](?:Secret|ApiKey|Password|Passwd|PrivateKey|SigningSecret|AuthToken|AccessToken|RefreshToken|IdToken|BotToken)$/;

/** Recursively sanitize sensitive secret fields before persisting gavel tickets to `gavel.json`. */
export function sanitizeGavelPayload<T>(value: T): T {
  const redactionPass = redactValue(value);
  const seen = new WeakSet<object>();
  const walk = (item: unknown): unknown => {
    if (typeof item === "string") return redactSecrets(item);
    if (item === null || typeof item !== "object") return item;
    if (seen.has(item)) return "[Circular]";
    seen.add(item);
    try {
      if (Array.isArray(item)) return item.map(walk);
      const out: Record<string, unknown> = {};
      for (const [key, val] of Object.entries(item as Record<string, unknown>)) {
        if (GAVEL_SECRET_KEY_RE.test(key) && val !== undefined && val !== null) {
          out[key] = typeof val === "string" ? (val ? "[REDACTED]" : "") : "[REDACTED]";
        } else if ((key === "headers" || key === "env") && val && typeof val === "object" && !Array.isArray(val)) {
          out[key] = Object.fromEntries(
            Object.entries(val as Record<string, unknown>).map(([hk, hv]) => [
              hk,
              typeof hv === "string" ? (hv ? "[REDACTED]" : "") : walk(hv),
            ]),
          );
        } else {
          out[key] = walk(val);
        }
      }
      return out;
    } finally {
      seen.delete(item);
    }
  };
  return walk(redactionPass) as T;
}

const storedTicketSchema = z.object({
  id: z.string(),
  capabilityId: z.string(),
  caller: z.string(),
  category,
  argsDigest: z.string(),
  summary: z.string(),
  argsPreview: z.string(),
  createdAt: z.number(),
  expiresAt: z.number(),
  status: z.enum(["pending", "confirmed", "rejected", "consumed", "expired"]),
  actor: z.string().optional(),
  reason: z.string().optional(),
  originThreadId: z.string().optional(),
  originNodeId: z.string().optional(),
  originProjectId: z.string().optional(),
  accountDeleteRedeemed: z.literal(true).optional(),
  frozenInvocation: frozenInvocationSchema.optional(),
  execution: gavelExecutionReceiptSchema.optional(),
});
type StoredGavelTicket = z.infer<typeof storedTicketSchema>;
export type GavelTicket = Omit<StoredGavelTicket, "frozenInvocation"> & {
  hasFrozenCommand: boolean;
  confirmationStatus: GavelConfirmationStatus;
  executionStatus: GavelExecutionStatus;
};

export function toPublicGavelTicket(row: StoredGavelTicket): GavelTicket {
  const { frozenInvocation, ...ticket } = row;
  const projected = projectGavelTwoColumnStatus(ticket);
  return {
    ...ticket,
    hasFrozenCommand: Boolean(frozenInvocation),
    confirmationStatus: projected.confirmationStatus,
    executionStatus: projected.executionStatus,
    ...(ticket.execution ? {
      execution: {
        ...ticket.execution,
        ...(ticket.execution.summary ? { summary: redactSecrets(ticket.execution.summary) } : {}),
        ...(ticket.execution.error ? { error: redactSecrets(ticket.execution.error) } : {}),
        ...(ticket.execution.errorCode ? { errorCode: redactSecrets(ticket.execution.errorCode) } : {}),
        ...(ticket.execution.auditId ? { auditId: redactSecrets(ticket.execution.auditId) } : {}),
      },
    } : {}),
  };
}

export const GAVEL_ACCOUNT_DELETE_REDEEM_PATH = "/api/gavel/internal/redeem-account-delete";
export const GavelAccountDeleteRedeemRequest = z.strictObject({
  ticketId: z.string().min(1),
  input: z.unknown(),
  target: z.string().min(1),
  poolRemoved: z.boolean().optional(),
  verifyOnly: z.boolean().optional(),
});
export type GavelAccountDeleteRedeemRequest = z.infer<typeof GavelAccountDeleteRedeemRequest>;
export const GavelAccountDeleteRedeemResponse = z.object({
  ok: z.literal(true),
  ticketId: z.string().min(1),
  redeemedAt: z.string().min(1),
  verified: z.boolean().optional(),
});
export type GavelAccountDeleteRedeemResponse = z.infer<typeof GavelAccountDeleteRedeemResponse>;

export const defaultGovernanceDataDir = () => process.env.SYN_V2_DATA_DIR || path.join(homedir(), ".syn-v2");

export function digestArgs(args: unknown) {
  z.json().parse(args);
  const stable = JSON.stringify(args, (_, v) =>
    v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]])) : v,
  );
  return createHash("sha256").update(stable).digest("hex");
}

export function accountCutoverSummary(capability: string, provider: unknown, description: string) {
  return capability === "gateway_accounts_migrate_rollback" && (NATIVE_RENEWABLE_PROVIDERS as readonly unknown[]).includes(provider)
    ? description + "：原生账号回滚前须先停 Magpie"
    : description;
}

/** Atomic rename protects readers and bounded PID-checked lock serializes across processes. */
export function withGovernanceLock<T>(storage: ReturnType<typeof createModuleStorage>, file: string, fn: () => SyncOnlyResult<T>): T {
  storage.ensure();
  return withBoundedFileLock(storage.resolve(file + ".lock"), fn, { maxWaitMs: 5000 });
}

export class GavelRequiredError extends Error {
  readonly code = "GAVEL_REQUIRED";
  constructor(readonly ticket: GavelTicket) { super("需要落槌确认：" + ticket.summary); }
}

/** Single-writer HTTP contract for account-gateway to redeem a consumed gavel ticket via the kernel (which owns `gavel.json`). */
export async function redeemConsumedAccountDeleteViaKernel(opts: {
  kernelBaseUrl: string;
  token?: string;
  ticketId: string;
  input: unknown;
  target: string;
  poolRemoved?: boolean;
  verifyOnly?: boolean;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<GavelAccountDeleteRedeemResponse> {
  const fetcher = opts.fetchImpl ?? globalThis.fetch;
  const headers = new Headers({ "content-type": "application/json" });
  if (opts.token?.trim()) headers.set("authorization", `Bearer ${opts.token.trim()}`);
  const body = JSON.stringify({
    ticketId: opts.ticketId,
    input: opts.input,
    target: opts.target,
    ...(opts.poolRemoved !== undefined ? { poolRemoved: opts.poolRemoved } : {}),
    ...(opts.verifyOnly !== undefined ? { verifyOnly: opts.verifyOnly } : {}),
  } satisfies GavelAccountDeleteRedeemRequest);
  const response = await fetcher(new URL(GAVEL_ACCOUNT_DELETE_REDEEM_PATH, opts.kernelBaseUrl), {
    method: "POST", headers, body, redirect: "error", signal: AbortSignal.timeout(opts.timeoutMs ?? 5000),
  });
  const text = await response.text();
  let parsedBody: unknown;
  try { parsedBody = text ? JSON.parse(text) : undefined; } catch { parsedBody = undefined; }
  if (!response.ok) {
    const rec = (parsedBody && typeof parsedBody === "object" ? parsedBody : {}) as { error?: unknown; code?: unknown };
    const msg = typeof rec.error === "string" && rec.error.trim() ? rec.error : `Kernel gavel redeem failed (${response.status})`;
    throw Object.assign(new Error(msg), { status: response.status, statusCode: response.status, code: typeof rec.code === "string" ? rec.code : "GAVEL_TICKET_INVALID" });
  }
  return GavelAccountDeleteRedeemResponse.parse(parsedBody);
}

const DEFAULT_EXPIRED_TICKET_RETENTION_MS = 24 * 60 * 60_000;

type TicketOrigin = Pick<FrozenGavelInvocation, "originThreadId" | "originNodeId" | "originProjectId">;

export class GavelGate {
  resolveOrigin?: () => TicketOrigin;
  private storage;
  private readOnly: boolean;
  private expiredRetentionMs: number;
  private startupInterruptedTickets: GavelTicket[];
  constructor(
    dataDir = defaultGovernanceDataDir(),
    private ttlMs = 600_000,
    opts?: { readOnly?: boolean; expiredRetentionMs?: number; reconcileInterrupted?: boolean },
  ) {
    if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) throw Error("Invalid ticket TTL");
    const retention = opts?.expiredRetentionMs ?? DEFAULT_EXPIRED_TICKET_RETENTION_MS;
    if (!Number.isSafeInteger(retention) || retention < 0) throw Error("Invalid expired ticket retention");
    this.storage = createModuleStorage(dataDir, "governance");
    this.readOnly = opts?.readOnly === true;
    this.expiredRetentionMs = retention;
    this.startupInterruptedTickets = opts?.reconcileInterrupted === true ? this.reconcileInterruptedExecutions() : [];
  }
  reconcileInterruptedExecutions(): GavelTicket[] {
    if (this.readOnly) return [];
    return this.transaction((rows) => {
      const interrupted: GavelTicket[] = [];
      for (const ticket of rows) {
        if (ticket.execution?.status !== "running") continue;
        ticket.execution = {
          status: "failed", startedAt: ticket.execution.startedAt, executedAt: new Date().toISOString(),
          errorCode: "KERNEL_RESTART_INTERRUPTED",
          error: "内核重启导致后台执行中断，结果未知，请核对实际状态后按需重试",
        };
        interrupted.push(toPublicGavelTicket(ticket));
      }
      return interrupted;
    });
  }
  drainStartupInterruptedTickets(): GavelTicket[] {
    return this.startupInterruptedTickets.splice(0);
  }
  private transaction<T>(fn: (rows: StoredGavelTicket[]) => SyncOnlyResult<T>): T {
    return withGovernanceLock(this.storage, "gavel.json", () => {
      const now = Date.now();
      const rawRows = this.storage.readJson("gavel.json", storedTicketSchema.array()) ?? [];
      const before = JSON.stringify(rawRows);
      for (const t of rawRows) {
        if ((t.status === "pending" || t.status === "confirmed") && t.expiresAt <= now) t.status = "expired";
      }
      const rows = rawRows.filter((t) => !(t.status === "expired" && now - t.expiresAt > this.expiredRetentionMs));
      try { return fn(rows); } finally { if (before !== JSON.stringify(rows)) this.storage.writeJson("gavel.json", rows); }
    });
  }
  requestTicket(input: TicketOrigin & { capabilityId: string; category: GavelCategory; caller: string; summary: string; args: unknown; frozenInvocation?: FrozenGavelInvocation }) {
    const parsedFrozen = input.frozenInvocation ? frozenInvocationSchema.parse(structuredClone(input.frozenInvocation)) : undefined;
    const current = this.resolveOrigin?.();
    const origin = {
      originThreadId: input.originThreadId ?? parsedFrozen?.originThreadId ?? current?.originThreadId,
      originProjectId: input.originProjectId ?? parsedFrozen?.originProjectId ?? current?.originProjectId,
      originNodeId: input.originNodeId ?? parsedFrozen?.originNodeId ?? current?.originNodeId,
    };
    const createdAt = Date.now();
    const argsDigest = digestArgs(input.args);
    const sanitizedArgs = sanitizeGavelPayload(input.args);
    const inputHadSecrets = digestArgs(sanitizedArgs) !== argsDigest;
    let frozenInvocation: FrozenGavelInvocation | undefined;
    if (parsedFrozen) {
      const sanitizedFrozenArgs = sanitizeGavelPayload(parsedFrozen.args);
      const sanitizedRawInput = parsedFrozen.rawInput !== undefined ? sanitizeGavelPayload(parsedFrozen.rawInput) : undefined;
      const sanitizedBody = parsedFrozen.body !== undefined ? sanitizeGavelPayload(parsedFrozen.body) : undefined;
      const hasSecretRedaction =
        inputHadSecrets ||
        digestArgs(sanitizedFrozenArgs) !== digestArgs(parsedFrozen.args) ||
        (parsedFrozen.rawInput !== undefined && digestArgs(sanitizedRawInput) !== digestArgs(parsedFrozen.rawInput)) ||
        (parsedFrozen.body !== undefined && digestArgs(sanitizedBody) !== digestArgs(parsedFrozen.body));
      if (parsedFrozen.argsDigest !== argsDigest || (!hasSecretRedaction && digestArgs(parsedFrozen.args) !== argsDigest)) {
        throw Error("冻结确认命令摘要不匹配");
      }
      const sanitizedFrozen: Omit<FrozenGavelInvocation, "frozenIntegrityDigest"> = {
        ...parsedFrozen,
        ...origin,
        args: sanitizedFrozenArgs,
        ...(sanitizedRawInput !== undefined ? { rawInput: sanitizedRawInput } : {}),
        ...(sanitizedBody !== undefined ? { body: sanitizedBody } : {}),
        ticketSummary: redactSecrets(parsedFrozen.ticketSummary ?? input.summary),
        ticketCategory: parsedFrozen.ticketCategory ?? input.category,
        ...(hasSecretRedaction ? { secretsRedacted: true as const } : {}),
      };
      frozenInvocation = { ...sanitizedFrozen, frozenIntegrityDigest: digestFrozenInvocation(sanitizedFrozen) };
    }
    const ticket = storedTicketSchema.parse({
      capabilityId: input.capabilityId, category: input.category, caller: input.caller,
      ...origin, frozenInvocation, id: randomUUID(), argsDigest,
      argsPreview: redactSecrets(JSON.stringify(sanitizedArgs)).slice(0, 2048),
      summary: redactSecrets(input.summary), createdAt, expiresAt: createdAt + this.ttlMs, status: "pending",
    });
    return this.transaction((rows) => {
      const pending = rows.find((t) => t.status === "pending" && t.caller === ticket.caller && t.capabilityId === ticket.capabilityId && t.category === ticket.category && t.argsDigest === ticket.argsDigest &&
        t.summary === ticket.summary &&
        t.frozenInvocation?.frozenIntegrityDigest === ticket.frozenInvocation?.frozenIntegrityDigest &&
        t.originThreadId === ticket.originThreadId && t.originProjectId === ticket.originProjectId && t.originNodeId === ticket.originNodeId);
      if (pending) return toPublicGavelTicket(pending);
      rows.push(ticket);
      return toPublicGavelTicket(ticket);
    });
  }
  listTickets({ status }: { status?: GavelTicket["status"] } = {}) {
    const now = Date.now();
    const raw = this.storage.readJson("gavel.json", storedTicketSchema.array()) ?? [];
    const needsMutation =
      !this.readOnly &&
      raw.some(
        (t) =>
          ((t.status === "pending" || t.status === "confirmed") && t.expiresAt <= now) ||
          (t.status === "expired" && now - t.expiresAt > this.expiredRetentionMs),
      );
    if (needsMutation) {
      return this.transaction((rows) => rows.filter((t) => !status || t.status === status).map(toPublicGavelTicket));
    }
    const rows = raw
      .map((t) =>
        (t.status === "pending" || t.status === "confirmed") && t.expiresAt <= now
          ? { ...t, status: "expired" as const }
          : t,
      )
      .filter((t) => !(t.status === "expired" && now - t.expiresAt > this.expiredRetentionMs));
    return rows.filter((t) => !status || t.status === status).map(toPublicGavelTicket);
  }
  redeemConsumedAccountDelete(id: string, input: unknown, target: string, opts?: { verifyOnly?: boolean }) {
    const digest = digestArgs({ input, bind: { poolRemoved: true, target } });
    const unpooledDigest = digestArgs({ input, bind: { target } });
    this.transaction((rows) => {
      const ticket = rows.find((t) => t.id === id);
      if (
        !ticket || ticket.status !== "consumed" || ticket.expiresAt <= Date.now() ||
        ticket.capabilityId !== "gateway_account_delete" || ticket.category !== "destructive_delete" ||
        (ticket.argsDigest !== digest && ticket.argsDigest !== unpooledDigest) || ticket.accountDeleteRedeemed
      ) {
        throw Object.assign(Error("缺少与当前账号、网关实例绑定的已消费落槌票据"), { status: 409, statusCode: 409, code: "GAVEL_TICKET_INVALID" });
      }
      if (!opts?.verifyOnly) ticket.accountDeleteRedeemed = true;
    });
  }
  getTicket(id: string) { return this.transaction((rows) => { const ticket = rows.find((t) => t.id === id); return ticket && toPublicGavelTicket(ticket); }); }
  private transition(id: string, from: GavelTicket["status"], update: (t: StoredGavelTicket) => void) {
    return this.transaction((rows) => {
      const t = rows.find((row) => row.id === id);
      if (!t || t.status !== from) throw Object.assign(Error("确认单无效：" + (t?.status ?? "unknown")), { status: 409, statusCode: 409, code: "GAVEL_INVALID" });
      update(t);
      return toPublicGavelTicket(t);
    });
  }
  private verifyTicketFrozenIntegrity(ticket: StoredGavelTicket): void {
    const frozen = ticket.frozenInvocation;
    if (!frozen) return;
    let payloadMatches = false;
    try {
      const digest = digestArgs(frozen.args);
      const integrityMatches =
        typeof frozen.frozenIntegrityDigest === "string" &&
        frozen.frozenIntegrityDigest === digestFrozenInvocation(frozen);
      let httpBindingMatches = true;
      if (frozen.kind === "http") {
        httpBindingMatches =
          typeof frozen.method === "string" &&
          frozen.method.trim().length > 0 &&
          typeof frozen.urlPath === "string" &&
          frozen.urlPath.startsWith("/");
        if (httpBindingMatches && frozen.args && typeof frozen.args === "object" && !Array.isArray(frozen.args)) {
          const argsObj = frozen.args as Record<string, unknown>;
          const parsedUrl = new URL(frozen.urlPath!, "http://localhost");
          if (typeof argsObj.path === "string" && parsedUrl.pathname !== argsObj.path) {
            httpBindingMatches = false;
          }
          if (httpBindingMatches && Object.hasOwn(argsObj, "data")) {
            httpBindingMatches = digestArgs(argsObj.data) === digestArgs(normalizeFrozenJson(frozen.body ?? {}));
          }
        }
      }
      const summaryMatches = frozen.ticketSummary === undefined || ticket.summary === frozen.ticketSummary;
      const categoryMatches = frozen.ticketCategory === undefined || ticket.category === frozen.ticketCategory;
      payloadMatches =
        (frozen.secretsRedacted === true || digest === ticket.argsDigest) &&
        (frozen.secretsRedacted === true || digest === frozen.argsDigest) &&
        frozen.capabilityId === ticket.capabilityId &&
        frozen.originalTokenId === ticket.caller &&
        frozen.originThreadId === ticket.originThreadId &&
        frozen.originProjectId === ticket.originProjectId &&
        frozen.originNodeId === ticket.originNodeId &&
        integrityMatches &&
        httpBindingMatches &&
        summaryMatches &&
        categoryMatches;
    } catch {
      payloadMatches = false;
    }
    if (!payloadMatches) {
      throw Object.assign(Error("确认单冻结命令校验失败"), { status: 409, statusCode: 409, code: "GAVEL_PAYLOAD_TAMPERED" });
    }
  }
  confirmTicket(
    id: string,
    actor?: string,
    validate?: (frozen: FrozenGavelInvocation | undefined, ticket: GavelTicket) => void,
  ) {
    return this.transition(id, "pending", (t) => {
      this.verifyTicketFrozenIntegrity(t);
      validate?.(t.frozenInvocation, toPublicGavelTicket(t));
      Object.assign(t, { status: "confirmed", actor });
    });
  }
  rejectTicket(id: string, actor?: string, reason?: string) {
    return this.transition(id, "pending", (t) => Object.assign(t, { status: "rejected", actor, reason: reason && redactSecrets(reason) }));
  }
  consumeConfirmedTicket(id: string, binding: { capabilityId: string; argsDigest: string; caller?: string; category?: GavelCategory }): GavelTicket {
    return this.transition(id, "confirmed", (t) => {
      if (
        t.capabilityId !== binding.capabilityId || t.argsDigest !== binding.argsDigest ||
        (binding.caller !== undefined && binding.caller !== t.caller) ||
        (binding.category !== undefined && binding.category !== t.category)
      ) throw Object.assign(Error("确认单与当前调用不匹配"), { status: 409, statusCode: 409, code: "GAVEL_INVALID" });
      this.verifyTicketFrozenIntegrity(t);
      t.status = "consumed";
    });
  }
  claimPendingForExecution(id: string, actor?: string):
    | { mode: "legacy"; ticket: GavelTicket }
    | { mode: "execute"; ticket: GavelTicket; frozen: FrozenGavelInvocation } {
    return this.transaction((rows) => {
      const ticket = rows.find((row) => row.id === id);
      if (!ticket || ticket.status !== "pending")
        throw Object.assign(Error("确认单无效：" + (ticket?.status ?? "unknown")), { status: 409, statusCode: 409, code: "GAVEL_INVALID" });
      if (!ticket.frozenInvocation) {
        ticket.status = "confirmed";
        ticket.actor = actor;
        ticket.execution = {
          status: "skipped_legacy",
          summary: "旧版确认单未保存冻结命令，已标记确认，请由原发起方重新执行",
          executedAt: new Date().toISOString(),
        };
        return { mode: "legacy", ticket: toPublicGavelTicket(ticket) };
      }
      this.verifyTicketFrozenIntegrity(ticket);
      const frozen = ticket.frozenInvocation;
      if (frozen.secretsRedacted) {
        ticket.status = "confirmed";
        ticket.actor = actor;
        ticket.execution = {
          status: "skipped_legacy",
          summary: "确认单包含敏感凭据已脱敏，已标记确认，请由原发起方重新执行",
          executedAt: new Date().toISOString(),
        };
        return { mode: "legacy", ticket: toPublicGavelTicket(ticket) };
      }
      ticket.status = "consumed";
      ticket.actor = actor;
      const nowIso = new Date().toISOString();
      ticket.execution = { status: "running", summary: "后台执行中…", startedAt: nowIso, executedAt: nowIso };
      return { mode: "execute", ticket: toPublicGavelTicket(ticket), frozen: structuredClone(frozen) };
    });
  }
  recordExecutionResult(id: string, execution: GavelExecutionReceipt) {
    const safe = gavelExecutionReceiptSchema.parse({
      ...execution,
      ...(execution.summary ? { summary: redactSecrets(execution.summary) } : {}),
      ...(execution.error ? { error: redactSecrets(execution.error) } : {}),
      ...(execution.errorCode ? { errorCode: redactSecrets(execution.errorCode) } : {}),
      ...(execution.auditId ? { auditId: redactSecrets(execution.auditId) } : {}),
    });
    return this.transaction((rows) => {
      const ticket = rows.find((row) => row.id === id);
      if (!ticket || ticket.status !== "consumed")
        throw Object.assign(Error("确认单未被消费，无法记录执行结果"), { status: 409, statusCode: 409, code: "GAVEL_INVALID" });
      ticket.execution = { ...safe, startedAt: ticket.execution?.startedAt ?? safe.startedAt };
      return toPublicGavelTicket(ticket);
    });
  }
}

export interface OperationalGavelInput {
  mutating?: boolean;
  capabilityId?: string;
  command?: string;
  args?: readonly string[];
  cwd?: string;
  target?: string;
  resolvedCwd?: string;
  resolvedTarget?: string;
  transport?: unknown;
  input?: unknown;
  protectedServices?: readonly string[];
  protectedPaths?: readonly string[];
  businessContainerPatterns?: readonly string[];
}
export interface OperationalGavelMatch { category: GavelCategory; summary: string; bind?: Record<string, unknown>; }

export const PROTECTED_PROD_RE = /(?!)/;
export const PROTECTED_TEST_SHADOW_RE = /(?!)/;
export const PROTECTED_ASSET_RE = /(?!)/;
export const OPS_PROTECTED_PROD_RE = PROTECTED_PROD_RE;
export const OPS_PROTECTED_TEST_SHADOW_RE = PROTECTED_TEST_SHADOW_RE;
export const OPS_NETWORK_PROXY_RE =
  /\b(?:clash(?:-[a-z0-9_-]+)?|mihomo|xray|tailscale[d]?|cloudflared|adguard(?:home)?|derper|nginx|systemd-resolved|networking|networkmanager|systemd-networkd)\b/i;
export const OPS_CORE_INFRA_RE =
  /\b(?:gpu-gateway-v2|syn-kernel|syn\.kernel|syn-account-gateway|syn\.account-gateway|docker|dockerd|containerd)\b/i;
export const OPS_POWER_CONTROL_RE =
  /\b(?:wsl(?:service|host|\.exe)?|reboot|shutdown|poweroff|halt|ctrl-alt-del\.target|kexec\.target|suspend\.target|hibernate\.target)\b/i;
export const HIGH_RISK_SERVICE_RE = new RegExp(`${OPS_NETWORK_PROXY_RE.source}|${OPS_CORE_INFRA_RE.source}`, "i");

function compileUserPatternList(patterns?: readonly string[]): RegExp | null {
  const escaped = (patterns ?? [])
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return escaped.length > 0 ? new RegExp(`(?:${escaped.join("|")})`, "i") : null;
}

const READ_ONLY_PATTERNS = [
  /^sqlite3\s+-readonly\s+[^\s]+\s+["']?select\s+[\w.*(),=\s]+["']?$/,
  /^(?:cat|ls|stat|head|tail|pwd|ps|wc|readlink|realpath|type|less|more|grep|rg|find|which|whereis|ss|lsof|netstat|dig|nslookup|host|ping|traceroute|uname|uptime|df|free|id|whoami|get-content|get-process|get-item)\b/,
  /^curl\s+(?:-[siIlL]+\s+)*-I\b/,
  /^(?:systemctl\s+(?:--user\s+)?(?:show|status|is-active|is-enabled|list-units|list-unit-files|list-timers)|journalctl|docker\s+(?:inspect|logs|ps|images|stats|top|version|info)|git\s+(?:status|log|show|diff|rev-parse))\b/,
  /^(?:tailscale\s+(?:status|ip|ping|netcheck|version|whois|debug)|(?:clash|mihomo|xray|cloudflared|adguard(?:home)?|derper|nginx)\s+(?:status|version|-v|--version|-h|--help|test|check|-t|-T|tunnel\s+(?:list|info))|ip\s+(?:-[46]\s+)?(?:addr|a|link|l|route\s+(?:show|get|list)|r\s+(?:show|get|list)|rule\s+(?:show|list)|neigh)|route\s+(?:print|show)|ipconfig(?:\s+\/all)?|resolvectl\s+(?:status|query|statistics)|networksetup\s+-get\w+|(?:iptables|nftables|nft)\s+(?:-l|--list|-s|list))\b/,
  /^launchctl\s+(?:list|print)(?:\s|$)/,
  /^wsl(?:\.exe)?\s+(?:-l|--list|--status|--version)(?:\s|$)/,
];

const MUTATING_FIND_FLAG_RE = /\s-(?:delete|exec|execdir|ok|okdir|fls|fprint|fprintf)\b/;
const MUTATING_CURL_FLAG_RE =
  /(?:^|\s)(?:-o|--output|-O|--remote-name|-X|--request|-d|--data(?:-[a-z]+)?|-F|--form|-T|--upload-file|-K|--config|-D|--dump-header)(?:\s|=|$)/;

export function isReadOnlyCommand(command: string): boolean {
  if (/[;&|`$<>\r\n]/.test(command)) return false;
  const cmd = command.trim().toLowerCase();
  if (!cmd) return false;
  if (/^find\b/.test(cmd) && MUTATING_FIND_FLAG_RE.test(cmd)) return false;
  if (/^curl\b/.test(cmd) && MUTATING_CURL_FLAG_RE.test(cmd)) return false;
  if (/^git\s+diff\b/.test(cmd) && /\s--output(?:=|\s)/.test(cmd)) return false;
  if (READ_ONLY_PATTERNS.some((re) => re.test(cmd))) return true;
  const wslExec = /^wsl(?:\.exe)?\s+(?:-d|--distribution)\s+[\w.-]+(?:\s+--)?\s+(.+)$/.exec(cmd);
  if (wslExec) return isReadOnlyCommand(wslExec[1]);
  const remote = /^(?:ssh\s+[\w.@-]+|docker\s+exec\s+[\w.-]+)\s+(.+)$/.exec(cmd);
  return remote ? isReadOnlyCommand(remote[1]) : false;
}

export function isKillingPoracodeHost(command: string): boolean {
  // Check both path-preserving normalization (C:\Windows\System32\taskkill.exe) and escape-stripped form (t\askkill, P^o^r^a^c^o^d^e).
  const base = command.normalize("NFKC").replace(/\\\r?\n/g, "").replace(/['"`]/g, "").toLowerCase();
  const variants = [base.replace(/[\\/]+/g, "/").replace(/\^/g, ""), base.replace(/\\(?=[a-z])/gi, "").replace(/\^/g, "")];
  const hasKill = (s: string) =>
    /\b(?:taskkill(?:\.exe)?|tskill(?:\.exe)?|pkill|killall|kill|stop-process|spps)\b/i.test(s) ||
    /\bwmic(?:\.exe)?\b[\s\S]*\b(?:delete|terminate)\b/i.test(s) ||
    /\binvoke-cimmethod\b[\s\S]*\bterminate\b/i.test(s);
  const hasTarget = (s: string) => /\b(?:poracode(?:\.exe)?|winwslbridge(?:\.exe)?|watchdog(?:\.exe)?)\b/i.test(s);
  return variants.some(hasKill) && variants.some(hasTarget);
}

export function assertNotKillingPoracodeHost(command: unknown): void {
  if (typeof command === "string" && isKillingPoracodeHost(command)) {
    throw Object.assign(new Error("禁止强杀 Poracode 宿主进程"), { code: "HOST_PROTECTED", status: 403, statusCode: 403 });
  }
}

const opPathFields = new Set(["cwd", "resolvedCwd", "target", "resolvedTarget", "path", "relPath", "file"]);
const opCommandFields = new Set(["command", "cmd", "executable", "script"]);
const opOperands = (value: unknown): string[] =>
  Array.isArray(value) ? value.flatMap(opOperands) : typeof value === "string" || typeof value === "number" ? [String(value)] : [];

function collectOperationalSignals(input: OperationalGavelInput) {
  const commands: string[] = [];
  const rawPaths: string[] = [];
  const addPath = (value: string, baseCwd: string) => {
    const normalized = path.posix.normalize(value.replaceAll("\\", "/"));
    rawPaths.push(value, normalized, baseCwd ? path.posix.resolve(baseCwd.replaceAll("\\", "/"), normalized) : normalized);
  };
  const inspectObj = (obj: Record<string, unknown>, inheritedCwd: string) => {
    const cwd = typeof obj.cwd === "string" ? obj.cwd : inheritedCwd;
    const args = [...opOperands(obj.args), ...opOperands(obj.argv)];
    const binaries = Object.entries(obj).filter(([key]) => opCommandFields.has(key));
    for (const [, binary] of binaries) {
      const cmd = [...opOperands(binary), ...args].join(" ").trim();
      if (cmd) commands.push(cmd);
    }
    if (!binaries.length && args.length) commands.push(args.join(" "));
    for (const [key, field] of Object.entries(obj)) {
      if (opPathFields.has(key)) for (const operand of opOperands(field)) addPath(operand, cwd);
      else if (key === "transport" && field && typeof field === "object" && (field as Record<string, unknown>).type === "stdio") {
        inspectObj(field as Record<string, unknown>, cwd);
      }
    }
    for (const operand of [...binaries.flatMap(([, b]) => opOperands(b)), ...args]) {
      for (const part of operand.split(/[\s"';&|<>]+/)) if (part.includes("/") || part.includes("\\")) addPath(part, cwd);
    }
  };
  inspectObj(input as unknown as Record<string, unknown>, "");
  if (input.input && typeof input.input === "object" && !Array.isArray(input.input)) {
    inspectObj(input.input as Record<string, unknown>, typeof input.cwd === "string" ? input.cwd : "");
  }
  return { commands, rawPaths };
}

const SERVICE_CTL_RE =
  "(?:systemctl(?:\\s+-[a-z0-9_-]+|\\s+--[a-z0-9_-]+(?:=[^\\s]+)?)*\\s+(?:start|stop|restart|reload|enable|disable|mask|unmask|kill)|service|docker(?:\\s+compose|-compose)?(?:\\s+-[a-z0-9_-]+|\\s+--[a-z0-9_-]+(?:=[^\\s]+)?)*\\s+(?:start|stop|restart|kill|rm|down|pause|unpause)|launchctl\\s+(?:bootout|kickstart|unload|stop|start|kill))";
const OP_NETWORK_SVC_RE =
  "(?:^|[^a-z0-9])(?:clash(?:[-_][a-z0-9_-]+)?|mihomo|xray|tailscale[d]?|cloudflared|adguard(?:home)?|derper|nginx|systemd[-_.]resolved|networking|networkmanager|systemd[-_.]networkd)(?:$|[^a-z0-9])";
const OP_CORE_SVC_RE =
  "(?:^|[^a-z0-9])(?:gpu[-_.]gateway[-_.]v2|syn[-_.]kernel|syn[-_.]account[-_.]gateway)(?:$|[^a-z0-9])";
const OP_CONTAINER_RUNTIME_RE = "(?:^|[^a-z0-9])(?:docker|dockerd|containerd)(?:$|[^a-z0-9])";

export function evaluateOperationalGavel(input: OperationalGavelInput): OperationalGavelMatch | undefined {
  if (input.mutating !== true) return undefined;
  const { commands, rawPaths } = collectOperationalSignals(input);
  if (commands.length > 0 && commands.every(isReadOnlyCommand)) return undefined;
  const nfkcCmd = commands.join(" ").normalize("NFKC");
  const cmdNorm = nfkcCmd.replaceAll("\\", "/").toLowerCase();
  const cmdPlain = nfkcCmd.replace(/['"`]/g, "").replace(/\\(?=[a-zA-Z])/g, "").replaceAll("\\", "/").toLowerCase();
  const cmdNorms = cmdPlain === cmdNorm ? [cmdNorm] : [cmdNorm, cmdPlain];
  const pathNorm = rawPaths.join(" ").normalize("NFKC").replaceAll("\\", "/").toLowerCase();
  const combined = `${cmdNorm} ${cmdPlain === cmdNorm ? "" : cmdPlain + " "}${pathNorm}`.trim();
  if (!combined) return undefined;

  const isDelete = commands.some((c) => /\b(?:rm|unlink|remove-item|del)\s|\bdocker\s+(?:rm|rmi|volume\s+rm)\b/i.test(c));
  const categoryFor = (): GavelCategory => (isDelete ? "destructive_delete" : "architecture_or_service_switch");
  const anyCmd = (re: RegExp) => cmdNorms.some((c) => re.test(c));

  if (
    anyCmd(/\bwsl(?:\.exe)?\s+--shutdown\b/) ||
    anyCmd(/\bsystemctl(?:\s+-[a-z0-9_-]+|\s+--[a-z0-9_-]+(?:=[^\s]+)?)*\s+(?:stop|restart|kill|disable)\s+(?:[^\n]*\s+)?syn[-_.]kernel\b/) ||
    anyCmd(/\blaunchctl\s+bootout(?:\s|$)/) ||
    anyCmd(/\bdocker\s+stop(?:\s|$)/)
  ) {
    return { category: "architecture_or_service_switch", summary: "停止或关停系统服务、容器或 WSL 实例，会导致当前运行任务中断，请确认" };
  }
  if (
    anyCmd(/\bwsl(?:service|host|\.exe)?\b/) &&
      anyCmd(/--(?:shutdown|terminate|unregister)\b|(?:\s|^)-t(?:\s|$)|\b(?:shutdown|terminate|unregister)\b/) ||
    anyCmd(/\b(?:shutdown|poweroff|reboot|ctrl-alt-del\.target|kexec\.target|suspend\.target|hibernate\.target)\b|\b(?:tel)?init\s+[06]\b|\bsystemctl\s+(?:poweroff|reboot|halt)\b/)
  ) {
    return { category: "architecture_or_service_switch", summary: "关停、重启或注销 WSL / 服务器实例，会导致当前运行任务中断，请确认" };
  }
  if (/(?:^|[/\s~"'])\.poracode(?:[/\s"']|$)|(?:^|[/\s"'])poracode(?:\/[^\s"']*)*\/state\.sqlite(?:-wal|-shm|-journal)?\b/.test(combined)) {
    return { category: categoryFor(), summary: "修改 Poracode 自身配置或 state.sqlite 数据文件，请确认" };
  }
  const businessRe = compileUserPatternList(input.businessContainerPatterns);
  if (businessRe && businessRe.test(combined)) {
    return { category: categoryFor(), summary: "改动受保护业务生产栈或运营后台服务，请确认是否继续" };
  }
  if (
    /(?:^|\/)(?:etc\/)?(?:clash|mihomo|xray|adguard(?:home)?|derper|iproute2|netplan)\b|(?:^|\/)etc\/nginx(?:\/|$|\s)/.test(combined) ||
    anyCmd(/\btailscale\s+(?:up|down|set|logout|login|switch)\b/) ||
    anyCmd(/\bcloudflared\s+(?:service|tunnel\s+(?:create|delete|route|cleanup|run))\b/) ||
    anyCmd(/\b(?:iptables|nftables|nft|netplan|resolvectl|networksetup)\b/) ||
    anyCmd(/\bip\s+(?:-[46]\s+)?(?:route|r)\s+(?:add|del|delete|replace|change|flush)\b|\bip\s+(?:-[46]\s+)?rule\s+(?:add|del|delete|flush)\b|\broute\s+(?:add|del|delete|change|flush)\b/) ||
    anyCmd(new RegExp(`\\b${SERVICE_CTL_RE}(?=\\s)[^\\n]*${OP_NETWORK_SVC_RE}`))
  ) {
    return { category: categoryFor(), summary: "修改代理、网络路由或 DNS 配置，可能导致断连或直连暴露，请确认" };
  }
  const protectedSvcRe = compileUserPatternList(input.protectedServices);
  if (
    anyCmd(new RegExp(`\\b${SERVICE_CTL_RE}(?=\\s)[^\\n]*${OP_CORE_SVC_RE}`)) ||
    anyCmd(
      /\b(?:systemctl(?:\s+-[a-z0-9_-]+|\s+--[a-z0-9_-]+(?:=[^\s]+)?)*\s+(?:start|stop|restart|reload|enable|disable|mask|unmask|kill)|service|launchctl\s+(?:bootout|kickstart|unload|stop|start|kill))(?=\s)[^\n]*(?:^|[^a-z0-9])(?:docker|dockerd|containerd)(?:$|[^a-z0-9])/,
    ) ||
    (protectedSvcRe && anyCmd(new RegExp(`\\b${SERVICE_CTL_RE}\\b`)) && anyCmd(protectedSvcRe))
  ) {
    return { category: categoryFor(), summary: "改动核心底座服务（密码库 / 算力网关 / 监控 / Syn 内核），请确认是否继续" };
  }
  const rawCombined = [...commands, ...rawPaths].join(" ").replaceAll("\\", "/");
  for (const rawProtectedPath of input.protectedPaths ?? []) {
    const normalizedProtected = rawProtectedPath.trim().replaceAll("\\", "/").replace(/\/+$/, "");
    if (!normalizedProtected) continue;
    const escaped = normalizedProtected.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`${escaped}(?:$|[\\s/'"])`).test(rawCombined)) {
      return { category: categoryFor(), summary: `修改受保护仓库或路径（${normalizedProtected}），请确认` };
    }
  }
  return undefined;
}

/** Evaluate gavel requirement for direct ops service lifecycle actions. Read-only `status`/`logs` return null; Poracode host mutations throw 403. */
export function evaluateOpsServiceGavel(input: {
  host: string;
  source: string;
  target: string;
  action: string;
  protectedServices?: readonly string[];
  businessContainerPatterns?: readonly string[];
}): { category: GavelCategory; summary: string; detail: string } | null {
  const action = input.action.trim().toLowerCase();
  if (action === "status" || action === "logs") return null;
  const target = input.target.normalize("NFKC").trim();
  const targetLower = target.toLowerCase();
  if (/\b(?:poracode|winwslbridge)(?:\.exe)?\b/i.test(targetLower) || targetLower.includes("poracode") || targetLower.includes("winwslbridge")) {
    assertNotKillingPoracodeHost("kill " + targetLower);
  }
  const actionLabel = action === "restart" ? "重启" : action === "start" ? "启动" : action === "stop" ? "停止" : input.action;
  if (OPS_POWER_CONTROL_RE.test(targetLower) || /^(?:reboot|shutdown|poweroff|halt)$/.test(action)) {
    return {
      category: "architecture_or_service_switch",
      summary: `即将在 ${input.host} 执行系统/WSL 电源或实例控制（${actionLabel} ${target}），会导致运行中任务中断，请确认`,
      detail: `命中受保护的 WSL 或服务器关停/重启目标（host=${input.host}, target=${target}, action=${input.action}）。`,
    };
  }
  if (input.source.trim().toLowerCase() === "docker" && /^(?:sha256:)?[0-9a-f]{6,64}$/i.test(target)) {
    return {
      category: "architecture_or_service_switch",
      summary: `即将在 ${input.host} ${actionLabel}未解析名称的 Docker 容器 ${target}，为防止误停核心服务请确认`,
      detail: `容器标识 ${target} 为十六进制 ID 或摘要，需人工落槌确认（source=${input.source}）。`,
    };
  }
  const businessRe = compileUserPatternList(input.businessContainerPatterns);
  if (businessRe && businessRe.test(targetLower)) {
    return {
      category: "architecture_or_service_switch",
      summary: `即将在 ${input.host} ${actionLabel}受保护业务生产服务 ${target}，可能影响线上业务，请确认`,
      detail: `服务 ${target} 属于受保护业务生产栈（source=${input.source}）。`,
    };
  }
  if (OPS_NETWORK_PROXY_RE.test(targetLower) || new RegExp(OP_NETWORK_SVC_RE, "i").test(targetLower)) {
    return {
      category: "architecture_or_service_switch",
      summary: `即将在 ${input.host} ${actionLabel}代理/网络/DNS 组件 ${target}，可能导致断连，请确认`,
      detail: `服务 ${target} 属于代理、隧道或 DNS 网络核心组件（source=${input.source}）。`,
    };
  }
  const protectedSvcRe = compileUserPatternList(input.protectedServices);
  if (
    OPS_CORE_INFRA_RE.test(targetLower) ||
    new RegExp(OP_CORE_SVC_RE, "i").test(targetLower) ||
    new RegExp(OP_CONTAINER_RUNTIME_RE, "i").test(targetLower) ||
    (protectedSvcRe && protectedSvcRe.test(targetLower))
  ) {
    return {
      category: "architecture_or_service_switch",
      summary: `即将在 ${input.host} ${actionLabel}核心底座服务 ${target}，请确认`,
      detail: `服务 ${target} 属于受保护的核心底座服务（source=${input.source}）。`,
    };
  }
  return null;
}
