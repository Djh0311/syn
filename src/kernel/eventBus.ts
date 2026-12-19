import { randomUUID } from "node:crypto";
import { createBusinessStreamSanitizer, redactBusinessValue } from "../shared/redaction";
import type { WsServerMessage, WsEventPayload } from "../shared/protocol";

type Frame = Extract<WsServerMessage, { type: "event" }>;
type BusinessStreamSanitizer = ReturnType<typeof createBusinessStreamSanitizer>;

const MAX_STREAM_SANITIZERS = 256;

export interface EventBusOptions {
  prepare?: (event: WsEventPayload) => WsEventPayload;
  shouldPublishWs?: (event: WsEventPayload) => boolean;
  onInternalEvent?: (event: WsEventPayload) => void;
}

export class EventBus {
  readonly epoch = randomUUID();
  seq = 0;
  private ring: Frame[] = [];
  private streams = new Map<string, BusinessStreamSanitizer>();
  private publishedStreams = new Map<string, string>();

  publishedStreamText(kind: "assistant" | "thought", threadId: string, itemId: string): string | undefined {
    return this.publishedStreams.get(`${kind}:${threadId}:${itemId}`);
  }

  constructor(
    private broadcast: (frame: Frame) => void,
    private capacity = Number(process.env.SYN_V2_EVENT_RING_SIZE || 2048),
    private options?: EventBusOptions,
  ) {
    if (!Number.isSafeInteger(capacity) || capacity < 0) throw Error("Invalid ring size");
  }

  private getStream(key: string): BusinessStreamSanitizer {
    const existing = this.streams.get(key);
    if (existing) {
      this.streams.delete(key);
      this.streams.set(key, existing);
      return existing;
    }
    if (this.streams.size >= MAX_STREAM_SANITIZERS) {
      const oldest = this.streams.keys().next().value;
      if (oldest !== undefined) {
        this.streams.delete(oldest);
        this.publishedStreams.delete(oldest);
      }
    }
    const created = createBusinessStreamSanitizer();
    this.streams.set(key, created);
    return created;
  }

  private flushKey(key: string, emitTail?: (tail: string) => void): void {
    const stream = this.streams.get(key);
    if (!stream) return;
    this.streams.delete(key);
    this.publishedStreams.delete(key);
    const tail = stream.flush();
    if (tail && emitTail) emitTail(tail);
  }

  private flushPrefix(prefix: string, emitTail?: (key: string, tail: string) => void): void {
    for (const key of Array.from(this.streams.keys())) {
      if (!key.startsWith(prefix)) continue;
      this.flushKey(key, emitTail ? (tail) => emitTail(key, tail) : undefined);
    }
  }

  private pushFrame(event: WsEventPayload): void {
    this.options?.onInternalEvent?.(event);
    if (this.options?.shouldPublishWs && !this.options.shouldPublishWs(event)) {
      return;
    }
    const frame: Frame = { type: "event", epoch: this.epoch, seq: ++this.seq, event };
    this.ring.push(frame);
    if (this.ring.length > this.capacity) this.ring.shift();
    this.broadcast(frame);
  }

  private flushThreadStreams(threadId: string): void {
    this.flushPrefix(`assistant:${threadId}:`, (key, tail) => {
      const itemId = key.slice(`assistant:${threadId}:`.length);
      this.pushFrame({ type: "assistant-delta", threadId, itemId, delta: tail });
    });
    this.flushPrefix(`thought:${threadId}:`, (key, tail) => {
      const itemId = key.slice(`thought:${threadId}:`.length);
      this.pushFrame({ type: "thought-delta", threadId, itemId, delta: tail });
    });
  }

  emit(rawEvent: WsEventPayload) {
    const event = this.options?.prepare ? this.options.prepare(rawEvent) : rawEvent;

    if (event.type === "assistant-delta" || event.type === "thought-delta") {
      const prefix = event.type === "assistant-delta" ? "assistant" : "thought";
      const key = `${prefix}:${event.threadId}:${event.itemId}`;
      if (!this.publishedStreams.has(key)) this.publishedStreams.set(key, "");
      const cleanDelta = this.getStream(key).push(event.delta);
      if (cleanDelta) {
        this.publishedStreams.set(key, (this.publishedStreams.get(key) ?? "") + cleanDelta);
        this.pushFrame({ type: event.type, threadId: event.threadId, itemId: event.itemId, delta: cleanDelta });
      }
      return;
    }

    if (event.type === "terminal-output") {
      const cleanData = this.getStream(`term:${event.terminalId}`).push(event.data);
      if (cleanData) {
        this.pushFrame({ type: "terminal-output", terminalId: event.terminalId, data: cleanData });
      }
      return;
    }

    if (event.type === "room-stream") {
      const key = `room:${event.roomId}:${event.roundId}:${event.memberId}`;
      if (event.phase === "delta") {
        const { delta = "", ...rest } = event;
        const cleanDelta = this.getStream(key).push(delta);
        this.pushFrame({ ...redactBusinessValue(rest), delta: cleanDelta });
        return;
      }
      this.flushKey(key);
      this.pushFrame(redactBusinessValue(event));
      return;
    }

    if (event.type === "transcript-item") {
      if (event.item.type === "thought") {
        this.flushKey(`thought:${event.item.threadId}:${event.item.itemId}`, (tail) => {
          this.pushFrame({ type: "thought-delta", threadId: event.item.threadId, itemId: event.item.itemId, delta: tail });
        });
      } else if (event.item.type === "assistant" && event.item.status !== "streaming") {
        this.flushKey(`assistant:${event.item.threadId}:${event.item.itemId}`, (tail) => {
          this.pushFrame({ type: "assistant-delta", threadId: event.item.threadId, itemId: event.item.itemId, delta: tail });
        });
      }
    } else if (event.type === "thread-updated" && event.thread.status !== "running") {
      this.flushThreadStreams(event.thread.threadId);
    } else if (event.type === "thread-deleted") {
      this.flushThreadStreams(event.threadId);
    } else if (event.type === "room-updated" && (event.action === "round-settled" || event.action === "deleted")) {
      const prefix = event.roundId ? `room:${event.roomId}:${event.roundId}:` : `room:${event.roomId}:`;
      this.flushPrefix(prefix);
    } else if (event.type === "terminal-updated" && event.terminal.status !== "running") {
      this.flushKey(`term:${event.terminal.terminalId}`, (tail) => {
        this.pushFrame({ type: "terminal-output", terminalId: event.terminal.terminalId, data: tail });
      });
    } else if (event.type === "terminal-deleted") {
      this.flushKey(`term:${event.terminalId}`, (tail) => {
        this.pushFrame({ type: "terminal-output", terminalId: event.terminalId, data: tail });
      });
    }

    this.pushFrame(redactBusinessValue(event));
  }

  replay(epoch: string | null, last: number, send: (frame: WsServerMessage) => void) {
    if (
      (epoch && epoch !== this.epoch) ||
      !Number.isSafeInteger(last) ||
      last > this.seq ||
      last < (this.ring[0] ? this.ring[0].seq - 1 : this.seq)
    )
      send({ type: "resync-required", epoch: this.epoch, seq: this.seq });
    else for (const frame of this.ring) if (frame.seq > last) send(frame);
  }
}
