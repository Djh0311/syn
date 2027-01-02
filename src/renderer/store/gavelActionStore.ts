import { projectGavelReceipt } from "./projection";
import { toast } from "sonner";
import type { GavelConfirmResponse, GavelTicket, KernelSnapshot, WsEventPayload } from "../../shared/protocol";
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
export type GavelWaitResult = { autoExecuted?: true; ticket?: GavelTicket; executionData?: unknown };
type Waiters = {
  finish: Set<(status: GavelDecision, ticket?: GavelTicket, executionData?: unknown) => void>;
  timer: ReturnType<typeof setTimeout>;
};

const waiting = new Map<string, Waiters>();
const inflightConfirms = new Set<string>();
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

export function settleGavel(key: string, status: GavelDecision, ticket?: GavelTicket, executionData?: unknown) {
  const group = waiting.get(key);
  if (!group) return;
  waiting.delete(key);
  clearTimeout(group.timer);
  for (const finish of group.finish) finish(status, ticket, executionData);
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
  for (const key of inflightConfirms) {
    if (JSON.parse(key)[0] === id) inflightConfirms.delete(key);
  }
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
): Promise<GavelWaitResult> {
  const key = gavelKey(id, ticket.id);
  return new Promise<GavelWaitResult>((resolve, reject) => {
    const group =
      waiting.get(key) ??
      {
        finish: new Set<(status: GavelDecision, ticket?: GavelTicket, executionData?: unknown) => void>(),
        timer: setTimeout(() => {
          if (inflightConfirms.has(key)) return;
          const finishGroup = (status: GavelDecision) => {
            if (waiting.get(key) === group && !inflightConfirms.has(key)) settleGavel(key, status);
          };
          void reconcileGavel(id, ticket.id).then(
            () => { if (getState().gavelReceipts[id + ":" + ticket.id]?.execution?.status !== "running") finishGroup("expired"); },
            () => finishGroup("unverified"),
          );
        }, Math.max(0, ticket.expiresAt - Date.now())),
      };
    const finish = (status: GavelDecision, resolvedTicket?: GavelTicket, executionData?: unknown) => {
      group.finish.delete(finish);
      if (!group.finish.size && waiting.get(key) === group) {
        waiting.delete(key);
        clearTimeout(group.timer);
        if (status === "interrupted") clearGavelFocus(key);
      }
      signal?.removeEventListener("abort", abort);
      if (status === "confirmed") resolve({});
      else if (status === "consumed" && resolvedTicket?.execution) {
        resolve({ autoExecuted: true, ticket: resolvedTicket, executionData });
      } else {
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
    const observedKey = id + ":" + ticket.id;
    const observed = getState().gavelOutcomes[observedKey];
    if (observed && getState().gavelReceipts[observedKey]?.execution?.status !== "running") return finish(observed, getState().gavelReceipts[observedKey]);
    signal?.addEventListener("abort", abort, { once: true });
    if (!isClientCurrent()) return finish("interrupted");
    if (observed) return;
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

export function verifyRunningGavels() {
  const { nodes, gavelReceipts } = getState();
  for (const [key, ticket] of Object.entries(gavelReceipts)) {
    if (ticket.execution?.status !== "running") continue;
    const nodeId = key.slice(0, -ticket.id.length - 1);
    if (nodes[nodeId]?.status === "online") {
      void reconcileGavel(nodeId, ticket.id).catch(error => toast.error(errorLabel(error)));
    }
  }
}

export function verifyOpenTickets(nodeId: string, snapshot?: KernelSnapshot) {
  const ids = new Set<string>();
  const focus = getState().focusedGavel;
  if (focus?.nodeId === nodeId) ids.add(focus.ticketId);
  for (const key of waiting.keys()) {
    const [owner, id] = JSON.parse(key);
    if (owner === nodeId) ids.add(id);
  }
  for (const [key, ticket] of Object.entries(getState().gavelReceipts)) {
    if (key === nodeId + ":" + ticket.id && ticket.execution?.status === "running") ids.add(ticket.id);
  }
  for (const id of ids) {
    if (!snapshot?.pendingGavels?.some((t) => t.id === id)) {
      void reconcileGavel(nodeId, id).catch((e) => toast.error(errorLabel(e)));
    }
  }
}

async function decideGavel(nodeId: string, id: string, confirm: boolean, opts?: { autoExecute?: boolean }) {
  const remote = client(nodeId);
  const wKey = gavelKey(nodeId, id);
  const local = waiting.has(wKey);
  const autoExecute = opts?.autoExecute ?? true;
  if (confirm && autoExecute) inflightConfirms.add(wKey);
  let rawResponse: GavelConfirmResponse;
  try {
    rawResponse = confirm
      ? await remote.confirmGavelTicket(id, { autoExecute })
      : await remote.rejectGavelTicket(id);
  } catch (error) {
    inflightConfirms.delete(wKey);
    if (error instanceof RemoteHttpError && error.code === "GAVEL_INVALID") await reconcileGavel(nodeId, id);
    else if (connections.get(nodeId)?.client === remote) settleGavel(wKey, "unverified");
    throw error;
  }
  inflightConfirms.delete(wKey);
  const executionData = confirm && "executionData" in rawResponse ? rawResponse.executionData : undefined;
  const ticket: GavelTicket =
    confirm && "executionData" in rawResponse
      ? (() => {
          const { executionData: _transient, ...rest } = rawResponse;
          return rest;
        })()
      : rawResponse;
  if (connections.get(nodeId)?.client !== remote) return ticket;
  const key = nodeId + ":" + id;
  const observed = projectGavelReceipt(getState().gavelReceipts[key], ticket);
  if (ticket.execution?.status === "running" && observed !== ticket) {
    settleGavelFromEvent(nodeId, observed);
    return observed;
  }
  if (confirm && ticket.status === "consumed" && ticket.execution && ticket.execution.status !== "running") {
    settleGavel(wKey, ticket.status, ticket, executionData);
  }
  dispatchEvent?.(nodeId, { type: "gavel-resolved", ticket });
  if (!confirm) toast.success("确认状态：已拒 · 执行结果：未执行");
  else if (ticket.execution?.status === "running") toast("确认状态：已批 · 执行结果：执行中（可继续处理其他事项）");
  else if (ticket.execution?.status === "skipped_legacy") toast.success(ticket.execution.summary ?? "确认状态：已批 · 执行结果：未执行（旧版确认单需原发起方重试）");
  else if (!ticket.execution && !local) toast.success(ticket.status === "consumed" ? "确认状态：已批 · 执行结果：未知" : "确认状态：已批 · 执行结果：未执行（调用方可继续执行）");
  return ticket;
}

export const listGavelTickets = (nodeId: string) => client(nodeId).listGavelTickets();
export const confirmGavelTicket = async (nodeId: string, id: string, opts?: { autoExecute?: boolean }): Promise<void> => {
  await decideGavel(nodeId, id, true, opts);
};
export const confirmGavelTicketWithReceipt = (nodeId: string, id: string, opts?: { autoExecute?: boolean }) =>
  decideGavel(nodeId, id, true, opts);
export const rejectGavelTicket = async (nodeId: string, id: string): Promise<void> => {
  await decideGavel(nodeId, id, false);
};

export function settleGavelFromEvent(nodeId: string, ticket: GavelTicket): void {
  if (ticket.status === "pending") return;
  const key = nodeId + ":" + ticket.id;
  const prior = getState().gavelReceipts[key];
  if (projectGavelReceipt(prior, ticket) !== ticket) return;
  const previous = prior?.execution;
  const execution = ticket.execution;
  if (execution && execution.status !== previous?.status) {
    if (execution.status === "succeeded") toast.success(ticket.summary + " · 已执行成功");
    if (execution.status === "failed") toast.error("确认后执行失败：" + (execution.error ?? "请查看执行回执"));
  }
  const status = getState().gavelOutcomes[key] === "consumed" ? "consumed" : ticket.status;
  setState((s) => ({
    gavelOutcomes: { ...s.gavelOutcomes, [key]: status },
    gavelReceipts: { ...s.gavelReceipts, [key]: ticket },
  }));
  const wKey = gavelKey(nodeId, ticket.id);
  if (execution?.status === "running" || (status === "consumed" && inflightConfirms.has(wKey))) return;
  const remote = connections.get(nodeId)?.client;
  if (waiting.has(wKey) && remote?.getGavelExecution && execution?.status === "succeeded" && execution.startedAt) {
    inflightConfirms.add(wKey);
    const complete = (data?: unknown) => {
      inflightConfirms.delete(wKey);
      if (connections.get(nodeId)?.client === remote) settleGavel(wKey, status, ticket, data);
    };
    remote.getGavelExecution(ticket.id).then(result => complete(result.executionData), () => complete());
    return;
  }
  settleGavel(wKey, status, ticket);
}
