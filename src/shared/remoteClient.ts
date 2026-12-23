import { buildTraceHeaders, extractTraceHeaders, type TraceContext } from "./contracts/trace";
import { type WsEventPayload } from "./protocol";
import { RemoteKernelKnowledgeClient } from "./remoteClient/knowledgeAndAlerts";
import {
  doctorOrigin,
  RemoteHttpError,
  type RemoteKernelTransport,
  RemoteSocketCoordinator,
  type RemoteSocketHandlers,
  type SocketConnectionState,
} from "./remoteClient/transport";
import { maxBytes, readJson } from "./remoteClientHelpers";

export {
  doctorOrigin,
  RemoteHttpError,
  type RemoteKernelTransport,
  type SocketConnectionState,
  type RemoteSocketHandlers,
  RemoteSocketCoordinator,
};

export class RemoteKernelClient extends RemoteKernelKnowledgeClient {
  withTrace(ctx?: Partial<TraceContext> | null) {
    const nextTrace = ctx ? { ...this.trace, ...extractTraceHeaders(buildTraceHeaders(ctx)) } : this.trace;
    return new RemoteKernelClient(this.origin, {
      alternateUrls: this.alternateBaseUrls,
      token: this.token,
      WebSocket: this.Socket,
      fetch: this.fetcher,
      trace: nextTrace,
      defaultTimeoutMs: this.defaultTimeoutMs,
    });
  }

  withGavelTicket(ticketId: string) {
    return new RemoteKernelClient(this.origin, {
      alternateUrls: this.alternateBaseUrls,
      token: this.token,
      WebSocket: this.Socket,
      trace: this.trace,
      defaultTimeoutMs: this.defaultTimeoutMs,
      fetch: (url, init) => {
        const headers = new Headers(init?.headers);
        headers.set("X-Gavel-Ticket", ticketId);
        return this.fetcher(url, { ...init, headers });
      },
    });
  }
}

// In-source tests exercise the wire boundary without starting an Electron host.
if (import.meta.vitest) {
  const { it, expect, vi } = import.meta.vitest;
  it("rejects a response above the streaming limit and cancels the body", async () => {
    const cancel = vi.fn();
    const response = new Response(new ReadableStream({ cancel }), {
      headers: { "content-length": String(maxBytes + 1) },
    });
    await expect(readJson(response)).rejects.toThrow("64 MiB");
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("replays once, snapshots across epochs, then stops on revocation", async () => {
    vi.useFakeTimers();
    const snapshots: string[] = [];
    const events: WsEventPayload[] = [];
    let epoch = "a";
    let seq = 5;
    const sockets: FakeSocket[] = [];
    class FakeSocket {
      readyState = 1;
      onopen?: () => void;
      onmessage?: (ev: { data: string }) => void;
      onclose?: (ev: { code: number; reason: string }) => void;
      constructor(readonly url: URL) {
        sockets.push(this);
      }
      frame(message: unknown) {
        this.onmessage?.({ data: JSON.stringify(message) });
      }
      close() {}
    }
    const client = new RemoteKernelClient("http://localhost", {
      token: "secret-test-token",
      WebSocket: FakeSocket as unknown as typeof WebSocket,
      fetch: async (url, init) => {
        const headers = new Headers(init?.headers);
        expect(headers.get("authorization")).toBe("Bearer secret-test-token");
        return Response.json(
          String(url).endsWith("/api/ws-ticket")
            ? { ticket: "test" }
            : {
                epoch,
                seq,
                machine: {
                  machineId: "test",
                  hostname: "test",
                  displayName: "Test",
                  osKind: "linux",
                },
                entries: [],
                projects: [],
                threads: [],
                pendingApprovals: [],
                touchedFilesByThread: {},
              },
        );
      },
    });
    const resyncs: Array<{ epoch: string; seq: number }> = [];
    const coordinator = new RemoteSocketCoordinator(client, {
      onSnapshot: (snapshot) => {
        snapshots.push(snapshot.epoch);
      },
      onEvent: (event) => {
        events.push(event);
      },
      onResyncRequired: (info) => {
        resyncs.push(info);
      },
    });
    try {
      coordinator.start();
      await vi.advanceTimersByTimeAsync(0);
      sockets[0].onopen?.();
      const event = {
        type: "event",
        epoch,
        seq: 6,
        event: {
          type: "assistant-delta",
          itemId: "i",
          threadId: "t",
          delta: "x",
        },
      };
      sockets[0].frame(event);
      sockets[0].frame(event);
      expect(events).toHaveLength(1);
      sockets[0].frame({ ...event, seq: 7, event: { type: "future-event" } });
      sockets[0].frame({ ...event, seq: 8 });
      expect(coordinator.lastSeenSeq).toBe(8);
      expect(events).toHaveLength(2);
      sockets[0].onclose?.({ code: 1006, reason: "" });
      await vi.advanceTimersByTimeAsync(1000);
      expect(sockets[1].url.searchParams.get("lastSeenSeq")).toBe("8");
      epoch = "b";
      seq = 1;
      sockets[1].frame({ type: "resync-required", epoch, seq });
      await vi.advanceTimersByTimeAsync(2000);
      expect(resyncs).toEqual([{ epoch: "b", seq: 1 }]);
      expect(snapshots).toEqual(["a", "b"]);
      expect(sockets[2].url.searchParams.get("epoch")).toBe("b");
      expect(coordinator.lastSeenSeq).toBe(1);
      sockets[2].onclose?.({ code: 1008, reason: "" });
      await vi.advanceTimersByTimeAsync(30000);
      expect(sockets).toHaveLength(3);
    } finally {
      coordinator.dispose();
      vi.useRealTimers();
    }
  });
}
