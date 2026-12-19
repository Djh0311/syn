import { toast } from "sonner";
import type { GavelTicket, KernelSnapshot, WsEventPayload } from "../../shared/protocol";
import { RemoteHttpError, type RemoteKernelClient } from "../../shared/remoteClient";
import {
  client,
  connections,
  errorLabel,
  getState,
  setState,
  WorkbenchInputError,
} from "./nodeConnectionStore";

export type GavelDecision = Exclude<GavelTicket["status"], "pending"> | "interrupted" | "unverified";
type Waiters = { finish: Set<(status: GavelDecision) => void>; timer: ReturnType<typeof setTimeout> };

const waiting = new Map<string, Waiters>();
const verifying = new WeakMap<RemoteKernelClient, Map<string, Promise<void>>>();

const gavelKey = (nodeId: string, ticketId: string) => JSON.stringify([nodeId, ticketId]);

let dispatchEvent: ((nodeId: string, event: WsEventPayload) => void) | undefined;

export function registerGavelEventDispatcher(fn: (nodeId: string, event: WsEventPayload) => void): void {
  dispatchEvent = fn;
}

function clearGavelFocus(key: string) {
  const focus = getState().focusedGavel;
  if (focus && gavelKey(focus.nodeId, focus.ticketId) === key) setState({ focusedGavel: undefined });
}

export function settleGavel(key: string, status: GavelDecision) {
  const group = waiting.get(key);
  if (!group) return;
  waiting.delete(key);
  clearTimeout(group.timer);
  for (const finish of group.finish) finish(status);
  const { focusedGavel, gavelOutcomes } = getState();
  if (
    status === "interrupted" ||
    status === "unverified" ||
    (status === "expired" && focusedGavel && !gavelOutcomes[focusedGavel.nodeId + ":" + focusedGavel.ticketId])
  ) {
    clearGavelFocus(key);
  }
}

export function cancelNodeWaits(id: string) {
  for (const key of waiting.keys()) {
    if (JSON.parse(key)[0] === id) settleGavel(key, "interrupted");
  }
}

export function awaitingGavel(nodeId: string, ticketId: string) {
  return waiting.has(gavelKey(nodeId, ticketId));
}

export function focusGavel(nodeId: string, ticketId: string) {
  setState({ focusedGavel: { nodeId, ticketId } });
}

export async function handleGavelRequired(
  id: string,
  ticket: GavelTicket,
  signal: AbortSignal | undefined,
  isClientCurrent: () => boolean,
): Promise<void> {
  const key = gavelKey(id, ticket.id);
  await new Promise<void>((resolve, reject) => {
    const group =
      waiting.get(key) ??
      {
        finish: new Set<(status: GavelDecision) => void>(),
        timer: setTimeout(() => {
          const finishGroup = (status: GavelDecision) => {
            if (waiting.get(key) === group) settleGavel(key, status);
          };
          void reconcileGavel(id, ticket.id).then(
            () => finishGroup("expired"),
            () => finishGroup("unverified"),
          );
        }, Math.max(0, ticket.expiresAt - Date.now())),
      };
    const finish = (status: GavelDecision) => {
      group.finish.delete(finish);
      if (!group.finish.size && waiting.get(key) === group) {
        waiting.delete(key);
        clearTimeout(group.timer);
        if (status === "interrupted") clearGavelFocus(key);
      }
      signal?.removeEventListener("abort", abort);
      if (status === "confirmed") resolve();
      else {
        reject(
          new WorkbenchInputError(
            {
              rejected: "已拒绝，本次操作已取消",
              expired: "确认已超时，操作没有执行",
              consumed: "这项确认已被使用过",
              interrupted: "操作已中断",
              unverified: "暂时无法核对确认状态，为安全起见没有自动重试",
            }[status],
          ),
        );
      }
    };
    const abort = () => finish("interrupted");
    waiting.set(key, group);
    group.finish.add(finish);
    if (signal?.aborted) return abort();
    const observed = getState().gavelOutcomes[id + ":" + ticket.id];
    if (observed) return finish(observed);
    signal?.addEventListener("abort", abort, { once: true });
    if (!isClientCurrent()) return finish("interrupted");
    dispatchEvent?.(id, { type: "gavel-requested", ticket });
    focusGavel(id, ticket.id);
  });
}

export async function reconcileGavel(nodeId: string, ticketId: string) {
  const remote = client(nodeId);
  const requests = verifying.get(remote) ?? new Map<string, Promise<void>>();
  verifying.set(remote, requests);
  if (requests.has(ticketId)) return requests.get(ticketId);
  // Also bound the wait when a desktop proxy fails to honor abort promptly.
  let timeout: ReturnType<typeof setTimeout>;
  const timedOut = new Promise<never>((_, reject) => {
    timeout = setTimeout(() => reject(new WorkbenchInputError("核对确认状态超时，请稍后再试")), 5000);
  });
  const request = Promise.race([remote.getGavelTicket(ticketId), timedOut])
    .then((ticket) => {
      if (connections.get(nodeId)?.client !== remote) return;
      if (ticket.id !== ticketId) throw new WorkbenchInputError("核对结果与这项操作不一致，请重新操作");
      if (ticket.status === "pending" && getState().gavelOutcomes[nodeId + ":" + ticketId]) return;
      dispatchEvent?.(nodeId, {
        type: ticket.status === "pending" ? "gavel-requested" : "gavel-resolved",
        ticket,
      });
    })
    .catch((error) => {
      if (connections.get(nodeId)?.client === remote) settleGavel(gavelKey(nodeId, ticketId), "unverified");
      throw error;
    })
    .finally(() => {
      clearTimeout(timeout);
      requests.delete(ticketId);
    });
  requests.set(ticketId, request);
  return request;
}

export function verifyOpenTickets(nodeId: string, snapshot?: KernelSnapshot) {
  const ids = new Set<string>();
  const focus = getState().focusedGavel;
  if (focus?.nodeId === nodeId) ids.add(focus.ticketId);
  for (const key of waiting.keys()) {
    const [owner, id] = JSON.parse(key);
    if (owner === nodeId) ids.add(id);
  }
  for (const id of ids) {
    if (!snapshot?.pendingGavels?.some((t) => t.id === id)) {
      void reconcileGavel(nodeId, id).catch((e) => toast.error(errorLabel(e)));
    }
  }
}

async function decideGavel(nodeId: string, id: string, confirm: boolean) {
  const remote = client(nodeId);
  const local = waiting.has(gavelKey(nodeId, id));
  let ticket: GavelTicket;
  try {
    ticket = confirm ? await remote.confirmGavelTicket(id) : await remote.rejectGavelTicket(id);
  } catch (error) {
    if (error instanceof RemoteHttpError && error.code === "GAVEL_INVALID") await reconcileGavel(nodeId, id);
    else if (connections.get(nodeId)?.client === remote) settleGavel(gavelKey(nodeId, id), "unverified");
    throw error;
  }
  if (connections.get(nodeId)?.client !== remote) return;
  dispatchEvent?.(nodeId, { type: "gavel-resolved", ticket });
  if (!confirm) toast.success("已拒绝，本次操作已取消");
  else if (!local) toast.success("已确认，调用方可继续执行");
}

export const confirmGavelTicket = (nodeId: string, id: string) => decideGavel(nodeId, id, true);
export const rejectGavelTicket = (nodeId: string, id: string) => decideGavel(nodeId, id, false);

export function settleGavelFromEvent(nodeId: string, ticket: GavelTicket): void {
  if (ticket.status === "pending") return;
  const key = nodeId + ":" + ticket.id;
  const status = getState().gavelOutcomes[key] === "consumed" ? "consumed" : ticket.status;
  setState((s) => ({ gavelOutcomes: { ...s.gavelOutcomes, [key]: status } }));
  settleGavel(gavelKey(nodeId, ticket.id), status);
}
