import type { KernelModule } from "../moduleHost";
import { resolveHttpStatusFromError } from "../../shared/errorEnvelope";
import type { KernelContext, DomainRequest } from "./context";

export class OperationFailure {
  constructor(readonly error: Error) {}
}
export function defineDomain(
  id: string,
  sections: string[],
  handle: (ctx: KernelContext, request: DomainRequest) => Promise<unknown>,
  init?: (ctx: KernelContext) => void,
): KernelModule<KernelContext> & { sections: string[] } {
  return {
    id,
    name: id,
    sections,
    init,
    capabilities: (ctx) => ctx.definitions.filter((d) => d.moduleId === id),
    routes: (ctx) =>
      sections.flatMap((section) =>
        ["GET", "POST", "DELETE", "PUT", "PATCH"].map((method) => ({
          method,
          path: "/api/" + section,
          async handler({ body }) {
            try {
              return await handle(ctx, body as DomainRequest);
            } catch (error) {
              // Preserve structured HTTP error codes and legacy conflict/not-found errors.
              const e = error as Error & { code?: string; status?: number; statusCode?: number };
              const resolved = resolveHttpStatusFromError(e, 500);
              if (resolved !== 500 && !e.statusCode && !e.status) e.statusCode = resolved;
              const CODE_STATUS: Record<string, number> = {
                GAVEL_INVALID: 409,
                IDEMPOTENCY_CONFLICT: 409,
                STALE_BASELINE: 409,
                VAULT_LOCK_BUSY: 409,
                CONFLICT: 409,
                ALREADY_EXISTS: 409,
                PRECONDITION_FAILED: 409,
                LOCK_BUSY: 409,
                ROUTE_RETIRED: 410,
                ENOENT: 404,
                NOT_FOUND: 404,
                UNAUTHORIZED: 401,
                FORBIDDEN: 403,
                BAD_REQUEST: 400,
                VALIDATION_ERROR: 400,
              };
              const mappedByCode = e.code ? CODE_STATUS[e.code] : undefined;
              if (mappedByCode !== undefined) {
                e.statusCode = mappedByCode;
              } else if (!e.statusCode && !e.status) {
                if (
                  /^(Item is not |Dispatch mismatch|Expected a pending idea|Proposal already resolved|Profile changed since proposal)/.test(
                    e.message,
                  ) ||
                  /不可重复恢|不可重复撤销|回收项已过期/.test(e.message)
                ) {
                  e.statusCode = 409;
                } else if (/^(Unknown ledger item|Unknown change|Unknown proposal)/.test(e.message)) {
                  e.statusCode = 404;
                }
              }
              throw e;
            }
          },
        })),
      ),
  };
}
