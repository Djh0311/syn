import { create } from "zustand";

export type QuoteItem = { text: string; threadId?: string; itemId?: string };
export type QuoteSelection = QuoteItem | string;

export const useQuoteSelection = create<{ quotes: Record<string, QuoteSelection[]> }>(() => ({ quotes: {} }));
export function addQuote(key: string, quote: QuoteSelection) {
  useQuoteSelection.setState(s => ({ quotes: { ...s.quotes, [key]: [...(s.quotes[key] ?? []), quote] } }));
}
export function removeQuote(key: string, index: number) {
  useQuoteSelection.setState(s => ({ quotes: { ...s.quotes, [key]: (s.quotes[key] ?? []).filter((_, i) => i !== index) } }));
}
function sameQuote(a: QuoteSelection, b: QuoteSelection): boolean {
  if (a === b) return true;
  const qa = typeof a === "string" ? { text: a } : a;
  const qb = typeof b === "string" ? { text: b } : b;
  return qa.text === qb.text && qa.threadId === qb.threadId && qa.itemId === qb.itemId;
}
export function clearSentQuotes(key: string, sent: readonly QuoteSelection[]) {
  useQuoteSelection.setState((s) => {
    const remaining = [...(s.quotes[key] ?? [])];
    for (const item of sent) {
      const idx = remaining.findIndex((cur) => sameQuote(cur, item));
      if (idx >= 0) remaining.splice(idx, 1);
    }
    return { quotes: { ...s.quotes, [key]: remaining } };
  });
}
export function composeQuoteMessage(text: string, quotes: readonly QuoteSelection[]) {
  return [...quotes.map(value => {
    const q = typeof value === "string" ? { text: value } : value;
    const body = q.text.split(/\r?\n/).map(line => "> " + line).join("\n");
    const location = [q.threadId && `thread=${encodeURIComponent(q.threadId)}`, q.itemId && `item=${encodeURIComponent(q.itemId)}`].filter(Boolean).join(" ");
    return location ? `${body}\n> （来源定位：${location}；如上下文不清且有权限，可按需用 read_thread 回看该消息及邻近 2 条）` : body;
  }), text.trim()].filter(Boolean).join("\n\n");
}
export function assistantSelection(root: HTMLElement, selection: Selection | null): QuoteItem | null {
  if (!selection?.rangeCount || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  const element = (n: Node) => n.nodeType === 1 ? n as Element : n.parentElement;
  const start = element(range.startContainer)?.closest('[data-chat-role="assistant"]');
  const end = element(range.endContainer)?.closest('[data-chat-role="assistant"]');
  if (!start || start !== end || !root.contains(start)) return null;
  const text = selection.toString().trim();
  const itemId = start.getAttribute("data-item-id") || start.getAttribute("data-transcript-item-id") || undefined;
  return text ? { text, itemId } : null;
}
