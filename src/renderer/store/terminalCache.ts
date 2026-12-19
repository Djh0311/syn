import type { Terminal } from "@xterm/xterm";

export interface TerminalSession {
  term: Terminal;
  container: HTMLDivElement;
  onSearch?: () => void;
  fit: () => void;
  dispose: () => void;
}

const sessions = new Map<string, Map<string, TerminalSession>>();
const recency = new Map<TerminalSession, [string, string]>();
const choices = new Map<string, Map<string, string>>();

export function terminalSession(nodeId: string, id: string, create: () => TerminalSession, limit = 6) {
  let node = sessions.get(nodeId);
  if (!node) node = new Map();
  let session = node.get(id);
  if (!session) {
    const capacity = Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : 6;
    while (recency.size >= capacity) {
      const candidate = [...recency].find(([value]) => !value.container.isConnected);
      if (!candidate) throw new Error("当前挂载的终端已达缓存上限");
      releaseTerminal(...candidate[1]);
    }
    // Eviction may have removed the empty node map.
    sessions.set(nodeId, node);
    node.set(id, (session = create()));
  }
  recency.delete(session);
  recency.set(session, [nodeId, id]);
  for (const [candidate, [nodeKey, terminalId]] of recency) {
    if (recency.size <= Math.max(1, limit)) break;
    if (candidate !== session && !candidate.container.isConnected) releaseTerminal(nodeKey, terminalId);
  }
  return session;
}

export function rememberTerminal(nodeId: string, context: string, id: string) {
  let node = choices.get(nodeId);
  if (!node) choices.set(nodeId, (node = new Map()));
  node.set(context, id);
}
export function rememberedTerminal(nodeId: string, context: string) {
  return choices.get(nodeId)?.get(context);
}

export function releaseTerminal(nodeId: string, id: string) {
  const node = sessions.get(nodeId);
  const session = node?.get(id);
  if (session) { recency.delete(session); session.dispose(); }
  node?.delete(id);
  if (!node?.size) sessions.delete(nodeId);
  const selected = choices.get(nodeId);
  for (const [context, value] of selected ?? []) if (value === id) selected!.delete(context);
  if (!selected?.size) choices.delete(nodeId);
}

// A reconnect snapshot can reveal a close whose WebSocket event was missed.
export function reconcileTerminals(nodeId: string, ids: ReadonlySet<string>) {
  for (const id of sessions.get(nodeId)?.keys() ?? [])
    if (!ids.has(id)) releaseTerminal(nodeId, id);
}

export function terminalCacheSize() { return recency.size; }

export function releaseIdleTerminals() {
  let released = 0;
  for (const [session, [node, id]] of recency) if (!session.container.isConnected) {
    releaseTerminal(node, id); released++;
  }
  return released;
}
