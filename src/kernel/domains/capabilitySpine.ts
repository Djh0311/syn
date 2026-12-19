import { randomUUID } from "node:crypto";
import type {
  CapabilityActionEnvelope,
  ChannelKind,
  ChannelScope,
} from "../../shared/contracts/domains";
import { httpError } from "../db";
import type { ReadModelIndex } from "./readModelIndex";

export interface CapabilityDispatchResult<TResult = unknown> {
  readonly ok: boolean;
  readonly envelope: CapabilityActionEnvelope;
  readonly result: TResult;
}

const VALID_CHANNELS = new Set<ChannelKind>([
  "desktop",
  "local",
  "remote",
  "mcp",
  "cli",
  "schedule",
  "bot",
  "system",
]);

export function validateChannelScope(scope: ChannelScope): ChannelScope {
  if (!scope || typeof scope !== "object") {
    throw httpError(400, "能力调用缺少作用域 (ChannelScope)");
  }
  if (!VALID_CHANNELS.has(scope.channel)) {
    throw httpError(400, `无效的调用通道：${String(scope.channel)}`);
  }
  return scope;
}

export function buildCapabilityEnvelope<TPayload = unknown>(input: {
  domain: string;
  operation: string;
  scope: ChannelScope;
  payload: TPayload;
  actionId?: string;
  idempotencyKey?: string;
  expectedRevision?: string | number;
}): CapabilityActionEnvelope<TPayload> {
  const scope = validateChannelScope(input.scope);
  return {
    actionId: input.actionId ?? randomUUID(),
    domain: input.domain,
    operation: input.operation,
    scope,
    ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
    ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
    createdAt: new Date().toISOString(),
    payload: input.payload,
  };
}

/**
 * Unified write-action dispatch gate with scope validation, fault boundary,
 * and ReadModelIndex revision invalidation.
 */
export class CapabilitySpine {
  private readonly readModelIndex?: ReadModelIndex;

  constructor(opts?: {
    readModelIndex?: ReadModelIndex;
  }) {
    this.readModelIndex = opts?.readModelIndex;
  }

  async dispatch<TPayload, TResult>(
    envelope: CapabilityActionEnvelope<TPayload>,
    handler: (env: CapabilityActionEnvelope<TPayload>) => Promise<TResult> | TResult,
    opts?: {
      invalidateDomains?: readonly string[];
      readOnly?: boolean;
    },
  ): Promise<CapabilityDispatchResult<TResult>> {
    validateChannelScope(envelope.scope);
    if (!envelope.domain || !envelope.operation) {
      throw httpError(400, "能力调用信封缺少 domain 或 operation");
    }

    if (envelope.expectedRevision !== undefined && this.readModelIndex) {
      // Optional optimistic check when callers supply an expected numeric domain revision.
      if (typeof envelope.expectedRevision === "number") {
        const current = this.readModelIndex.getRevision(envelope.domain);
        if (current !== envelope.expectedRevision) {
          throw Object.assign(httpError(409, "领域状态版本已变化，请刷新后重试"), {
            code: "REVISION_CONFLICT",
          });
        }
      }
    }

    const result = await handler(envelope);
    if (!opts?.readOnly) {
      const domainsToInvalidate = opts?.invalidateDomains?.length
        ? opts.invalidateDomains
        : [envelope.domain];
      for (const domain of domainsToInvalidate) {
        this.readModelIndex?.invalidate(domain, envelope.scope.machineId);
      }
      if (envelope.domain !== "snapshot") {
        this.readModelIndex?.invalidate("snapshot", envelope.scope.machineId);
      }
    }
    return { ok: true, envelope, result };
  }
}
