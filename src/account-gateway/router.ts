import { assertNotClaudeTeamSource } from "../infra/gateway/redlineGate";
import type { AffinityId, RoutingStrategyId } from "../shared/protocol";

export interface Candidate {
  source: string;
  accountKey?: string;
  model: string;
  effort?: string;
  available?: boolean;
  left?: number;
  hoursToReset?: number;
  free?: boolean;
  cost?: number;
  latency?: number;
}
export function candidateSlotKey(source: string, accountKey?: string): string {
  return accountKey ? JSON.stringify([source, accountKey]) : source;
}
type Context = { session?: string; turn?: string };
export class Router {
  private pins = new Map<string, string>();
  private latency = new Map<string, number>();
  private last = new Map<string, string>();
  private key(group: string, affinity: AffinityId, ctx: Context) {
    const mode = affinity || (ctx.session ? "session" : "turn");
    const id =
      mode === "session" ? ctx.session : mode === "turn" ? ctx.turn : undefined;
    return id && JSON.stringify([group, mode, ctx.session, id]);
  }
  rank<T extends Candidate>(
    group: string,
    offers: T[],
    strategy: RoutingStrategyId,
    affinity: AffinityId,
    ctx: Context,
  ) {
    for (const offer of offers) assertNotClaudeTeamSource({ source: offer.source });
    const active = offers.filter((o) => (o.available ?? o.left !== 0));
    const slotOf = (o: Candidate) => candidateSlotKey(o.source, o.accountKey);
    const lastSlot = this.last.get(group);
    const lastIndex = active.findIndex(
      (o) => slotOf(o) === lastSlot,
    );
    const score = (o: Candidate, i: number) => {
      switch (strategy) {
        case "order":
          return -i;
        case "rotate":
          return -((i - lastIndex - 1 + active.length) % active.length);
        case "drain":
          return Number(lastSlot === slotOf(o));
        case "usage":
          return o.left ?? -1;
        case "pace":
          return (o.left ?? 0) <= 10
            ? -Infinity
            : (o.left ?? 0) / Math.max(1 / 60, o.hoursToReset ?? Infinity);
        case "free":
          return Number(o.free || o.cost === 0);
        case "fast":
          return -(this.latency.get(slotOf(o)) ?? this.latency.get(o.source) ?? o.latency ?? -Infinity);
        case "cheap":
          return -(o.cost ?? Infinity);
        default:
          return o === offers[0] && (o.left ?? 0) >= 20
            ? Infinity
            : (o.left ?? -1);
      }
    };
    const key = this.key(group, affinity, ctx);
    const pin = key && this.pins.get(key);
    return active
      .map((o, i) => ({ o, score: score(o, i) }))
      .sort(
        (a, b) =>
          Number(slotOf(b.o) === pin) - Number(slotOf(a.o) === pin) ||
          b.score - a.score,
      )
      .map((v) => v.o);
  }
  selected(
    group: string,
    source: string,
    affinity: AffinityId,
    ctx: Context,
    ms: number,
    accountKey?: string,
  ) {
    const slot = candidateSlotKey(source, accountKey);
    this.last.delete(group);
    this.last.set(group, slot);
    this.latency.delete(slot);
    this.latency.set(slot, ms);
    while (this.last.size > 4096) this.last.delete(this.last.keys().next().value!);
    while (this.latency.size > 4096) this.latency.delete(this.latency.keys().next().value!);
    const key = this.key(group, affinity, ctx);
    if (key) {
      this.pins.delete(key);
      this.pins.set(key, slot);
      if (this.pins.size > 8192)
        this.pins.delete(this.pins.keys().next().value!);
    }
  }
}
