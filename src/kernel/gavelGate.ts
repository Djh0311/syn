import { AsyncLocalStorage } from "node:async_hooks";
import {
  GavelGate as InfraGavelGate,
  digestArgs,
  type GavelCategory,
  type GavelTicket,
} from "../infra/gateway/gavelGate";

export * from "../infra/gateway/gavelGate";

// Only the gate can mint a grant. The gateway adapter redeems it at the side effect.
const accountTarget = new AsyncLocalStorage<string>();

export function atAccountTarget<T>(target: string, run: () => T): T {
  return accountTarget.run(target, run);
}

export function approvedAccountTarget() {
  return accountTarget.getStore();
}

export function assertAccountTarget(target: string) {
  const expected = accountTarget.getStore();
  if (expected !== undefined && expected !== target) {
    throw Object.assign(Error("账号网关实例已切换"), { status: 409, statusCode: 409 });
  }
}

const accountDeletionGrants = new Map<string, { argsDigest: string; expiresAt: number }>();

export function authorizeAccountForget(id: string | undefined, input: unknown, poolRemoved: true) {
  const grant = id && accountDeletionGrants.get(id);
  const target = accountTarget.getStore();
  if (
    !target ||
    !grant ||
    grant.expiresAt <= Date.now() ||
    grant.argsDigest !== digestArgs({ input, bind: { poolRemoved, target } })
  ) {
    throw Object.assign(Error("真正删除账号需要一次性桌面确认单"), { statusCode: 428 });
  }
  accountDeletionGrants.delete(id!);
}

export class GavelGate extends InfraGavelGate {
  override claimPendingForExecution(id: string, actor?: string) {
    const claim = super.claimPendingForExecution(id, actor);
    if (claim.mode === "execute" && claim.ticket.capabilityId === "gateway_account_delete" && claim.ticket.category === "destructive_delete") {
      for (const [key, grant] of accountDeletionGrants) {
        if (grant.expiresAt <= Date.now()) accountDeletionGrants.delete(key);
      }
      accountDeletionGrants.set(claim.ticket.id, { argsDigest: claim.ticket.argsDigest, expiresAt: claim.ticket.expiresAt });
    }
    return claim;
  }
  override consumeConfirmedTicket(
    id: string,
    binding: { capabilityId: string; argsDigest: string; caller?: string; category?: GavelCategory },
  ): GavelTicket {
    const ticket = super.consumeConfirmedTicket(id, binding);
    if (ticket.capabilityId === "gateway_account_delete" && ticket.category === "destructive_delete") {
      for (const [key, grant] of accountDeletionGrants) {
        if (grant.expiresAt <= Date.now()) accountDeletionGrants.delete(key);
      }
      accountDeletionGrants.set(ticket.id, { argsDigest: ticket.argsDigest, expiresAt: ticket.expiresAt });
    }
    return ticket;
  }
}
