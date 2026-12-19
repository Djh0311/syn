// @vitest-environment happy-dom
import { act, createElement as h, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TranscriptItem, UserPromptSummary } from "../src/shared/protocol";
import type { RemoteKernelClient, RemoteSocketCoordinator } from "../src/shared/remoteClient";
import { connections, setState, useWorkbench } from "../src/renderer/store/nodeConnectionStore";
import { dropNodeThreadCache, ensureThreadItemLoaded, transcriptState } from "../src/renderer/store/transcriptHistoryStore";
import { ChatTranscript } from "../src/renderer/widgets/ChatCore/ChatTranscript";
import { TurnScrubber } from "../src/renderer/widgets/ChatCore/TurnScrubber";
import { useTranscriptScroll } from "../src/renderer/widgets/ChatCore/useTranscriptScroll";

const at = "2026-12-09T00:00:00.000Z";

function makeItems(startTurn: number, endTurnExclusive: number): TranscriptItem[] {
  const items: TranscriptItem[] = [];
  for (let t = startTurn; t < endTurnExclusive; t++) {
    items.push({
      type: "user",
      itemId: `u-${t}`,
      threadId: "t-jump",
      text: `Question ${t}`,
      createdAt: at,
    });
    items.push({
      type: "assistant",
      itemId: `a-${t}`,
      threadId: "t-jump",
      text: `Answer ${t}`,
      createdAt: at,
    });
  }
  return items;
}

function makeAllPrompts(turnCount: number): UserPromptSummary[] {
  return Array.from({ length: turnCount }, (_, t) => ({
    itemId: `u-${t}`,
    text: `Question ${t}`,
    createdAt: at,
  }));
}

let hosts: HTMLElement[] = [];
let roots: Root[] = [];

afterEach(async () => {
  for (const r of roots) {
    await act(async () => {
      r.unmount();
    });
  }
  roots = [];
  for (const el of hosts) el.remove();
  hosts = [];
});

beforeEach(() => {
  vi.restoreAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

function installLayoutGeometry(
  scrollEl: HTMLElement,
  itemHeight = 120,
  viewportHeight = 480,
) {
  let currentScrollTop = 0;
  const rows = () => Array.from(scrollEl.querySelectorAll<HTMLElement>("[data-transcript-item-id]"));
  const totalHeight = () => Math.max(viewportHeight, rows().length * itemHeight);

  Object.defineProperty(scrollEl, "clientHeight", { configurable: true, get: () => viewportHeight });
  Object.defineProperty(scrollEl, "clientTop", { configurable: true, get: () => 0 });
  Object.defineProperty(scrollEl, "scrollHeight", { configurable: true, get: () => totalHeight() });
  Object.defineProperty(scrollEl, "scrollTop", {
    configurable: true,
    get: () => currentScrollTop,
    set: (v: number) => {
      const max = Math.max(0, totalHeight() - viewportHeight);
      currentScrollTop = Math.max(0, Math.min(max, Number(v) || 0));
    },
  });

  scrollEl.getBoundingClientRect = () =>
    ({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 600,
      bottom: viewportHeight,
      width: 600,
      height: viewportHeight,
      toJSON: () => ({}),
    }) as DOMRect;

  scrollEl.scrollTo = ((opts?: ScrollToOptions | number, y?: number) => {
    if (typeof opts === "number") {
      scrollEl.scrollTop = y ?? opts;
    } else if (opts && typeof opts.top === "number") {
      scrollEl.scrollTop = opts.top;
    }
    scrollEl.dispatchEvent(new Event("scroll"));
  }) as typeof scrollEl.scrollTo;

  const origGetRect = HTMLElement.prototype.getBoundingClientRect;
  const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this === scrollEl) {
      return {
        x: 0,
        y: 0,
        left: 0,
        top: 0,
        right: 600,
        bottom: viewportHeight,
        width: 600,
        height: viewportHeight,
        toJSON: () => ({}),
      } as DOMRect;
    }
    const tid = this.dataset?.transcriptItemId;
    if (tid && scrollEl.contains(this)) {
      const idx = rows().indexOf(this);
      const top = idx * itemHeight - currentScrollTop;
      return {
        x: 0,
        y: top,
        left: 0,
        top,
        right: 560,
        bottom: top + itemHeight,
        width: 560,
        height: itemHeight,
        toJSON: () => ({}),
      } as DOMRect;
    }
    return origGetRect.call(this);
  });

  const scrollIntoViewSpy = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(function (
    this: HTMLElement,
  ) {
    const tid = this.dataset?.transcriptItemId;
    if (tid && scrollEl.contains(this)) {
      const idx = rows().indexOf(this);
      if (idx >= 0) {
        scrollEl.scrollTop = idx * itemHeight;
        scrollEl.dispatchEvent(new Event("scroll"));
      }
    }
  });

  return {
    getScrollTop: () => currentScrollTop,
    restore: () => {
      rectSpy.mockRestore();
      scrollIntoViewSpy.mockRestore();
    },
  };
}

describe("TurnScrubber quick-jump integration with useTranscriptScroll & ChatTranscript", () => {
  it("detaches from following mode and jumps cleanly to mounted, tail-windowed, and paginated older user messages", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    hosts.push(host);
    const root: Root = createRoot(host);
    roots.push(root);

    let setItemsExternal!: (next: TranscriptItem[]) => void;
    let setCursorExternal!: (next: string | undefined) => void;
    let latestDetached = false;
    let triggerToBottom!: () => void;

    const allPrompts = makeAllPrompts(40);
    const onJumpMissing = vi.fn(async (targetId: string) => {
      if (targetId === "u-0") {
        // Simulate fetching earlier page (turns 0..19) asynchronously
        await Promise.resolve();
        setItemsExternal(makeItems(0, 40));
        setCursorExternal(undefined);
        return true;
      }
      return true;
    });

    function Harness() {
      const [items, setItems] = useState<TranscriptItem[]>(() => makeItems(20, 40));
      const [cursor, setCursor] = useState<string | undefined>("cursor-p1");
      const [revealId, setRevealId] = useState<string | undefined>();
      setItemsExternal = setItems;
      setCursorExternal = setCursor;

      const { scroll, content, sentinel, detached, toBottom, scrollProps } = useTranscriptScroll(
        "n1",
        "t-jump",
        items,
        cursor,
        false,
        false,
      );
      latestDetached = detached;
      triggerToBottom = () => toBottom({ smooth: false });

      return h(
        "div",
        null,
        h(TurnScrubber, {
          items,
          allPrompts,
          onJumpMissing,
          onRevealItem: (id) => setRevealId(id),
          scroll,
        }),
        h(
          "div",
          {
            ref: scroll,
            "data-chat-scroll": true,
            ...scrollProps,
          },
          h(
            "div",
            { ref: content },
            h("div", { ref: sentinel }),
            h(ChatTranscript, {
              threadId: "t-jump",
              nodeId: "n1",
              projectId: "p1",
              items,
              revealItemId: revealId,
            }),
          ),
        ),
      );
    }

    await act(async () => {
      root.render(h(Harness));
    });

    const scrollEl = host.querySelector<HTMLElement>("[data-chat-scroll]")!;
    const geo = installLayoutGeometry(scrollEl, 150, 300);

    try {
      // Simulate initial following-at-bottom state
      await act(async () => {
        scrollEl.scrollTop = scrollEl.scrollHeight - scrollEl.clientHeight;
        // Re-append one streaming item while in following mode so scroll locks to bottom
        setItemsExternal([...makeItems(20, 40)]);
      });
      expect(latestDetached).toBe(false);
      expect(geo.getScrollTop()).toBeGreaterThan(0);

      // 1. Click a mounted message (e.g. turn 38, mounted in tail window)
      const ticks = () => Array.from(host.querySelectorAll<HTMLButtonElement>('nav[aria-label="用户消息刻度"] button'));
      const tick38 = ticks()[38];
      expect(tick38).toBeTruthy();

      await act(async () => {
        tick38.click();
      });

      await vi.waitFor(() => {
        expect(latestDetached).toBe(true);
        const u38 = host.querySelector<HTMLElement>('[data-item-id="u-38"]');
        expect(u38).toBeTruthy();
        expect(Math.abs(u38!.getBoundingClientRect().top)).toBeLessThanOrEqual(2);
      });

      // Even if a live streaming update arrives right after jump, it must NOT snap back to bottom!
      const posAfterJump38 = geo.getScrollTop();
      await act(async () => {
        setItemsExternal([...makeItems(20, 40)]);
      });
      expect(geo.getScrollTop()).toBe(posAfterJump38);

      // 2. Click an already-loaded but tail-windowed early message (turn 22, unmounted initially)
      expect(host.querySelector('[data-item-id="u-22"]')).toBeNull();
      await act(async () => {
        ticks()[22].click();
      });

      await vi.waitFor(() => {
        const u22 = host.querySelector<HTMLElement>('[data-item-id="u-22"]');
        expect(u22).toBeTruthy();
        expect(Math.abs(u22!.getBoundingClientRect().top)).toBeLessThanOrEqual(2);
      });
      expect(latestDetached).toBe(true);

      // 3. Click turn 0 (requires async onJumpMissing pagination load!)
      expect(host.querySelector('[data-item-id="u-0"]')).toBeNull();
      await act(async () => {
        ticks()[0].click();
      });

      await vi.waitFor(() => {
        expect(onJumpMissing).toHaveBeenCalledWith("u-0");
        const u0 = host.querySelector<HTMLElement>('[data-item-id="u-0"]');
        expect(u0).toBeTruthy();
        expect(Math.abs(u0!.getBoundingClientRect().top)).toBeLessThanOrEqual(2);
      });
      expect(latestDetached).toBe(true);

      // 4. Clicking "回到底部" (toBottom) restores following mode cleanly
      await act(async () => {
        triggerToBottom();
      });
      expect(latestDetached).toBe(false);
      expect(geo.getScrollTop()).toBe(scrollEl.scrollHeight - scrollEl.clientHeight);
    } finally {
      geo.restore();
    }
  });

  it("awaits in-flight pagination and lands precisely on the second unloaded tick when two unloaded ticks are clicked rapidly", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    hosts.push(host);
    const root: Root = createRoot(host);
    roots.push(root);

    const nodeId = "n-rapid-jump";
    const threadId = "t-rapid-jump";
    let resolvePage1!: () => void;
    const requestedCursors: Array<string | undefined> = [];

    const mockClient = {
      getThreadDetail: vi.fn(async (_tid: string, _sig?: AbortSignal, opts?: { beforeItemId?: string }) => {
        requestedCursors.push(opts?.beforeItemId);
        if (opts?.beforeItemId === "u-26") {
          await new Promise<void>((resolve) => {
            resolvePage1 = resolve;
          });
          return {
            threadId,
            epoch: "ep-rapid",
            seq: 2,
            items: makeItems(13, 26),
            hasMoreBefore: true,
            oldestItemId: "u-13",
          };
        }
        if (opts?.beforeItemId === "u-13") {
          return {
            threadId,
            epoch: "ep-rapid",
            seq: 3,
            items: makeItems(0, 13),
            hasMoreBefore: false,
            oldestItemId: "u-0",
          };
        }
        return {
          threadId,
          epoch: "ep-rapid",
          seq: 1,
          items: makeItems(26, 40),
          hasMoreBefore: true,
          oldestItemId: "u-26",
        };
      }),
    } as unknown as RemoteKernelClient;

    connections.set(nodeId, {
      client: mockClient,
      socket: {} as RemoteSocketCoordinator,
    });
    transcriptState.detailWatermark = { epoch: "ep-rapid", seq: 1 };
    transcriptState.reading = undefined;
    transcriptState.selectedItemSeq = new Map();
    setState({
      selected: { nodeId, threadId },
      items: makeItems(26, 40),
      oldestPageCursor: "u-26",
      loading: false,
      detailError: false,
      rebuildError: false,
    });

    const allPrompts = makeAllPrompts(40);
    const settledIds: string[] = [];

    function StoreHarness() {
      const items = useWorkbench((s) => s.items);
      const oldestPageCursor = useWorkbench((s) => s.oldestPageCursor);
      const [revealId, setRevealId] = useState<string | undefined>();

      const { scroll, content, sentinel, scrollProps } = useTranscriptScroll(
        nodeId,
        threadId,
        items,
        oldestPageCursor,
        false,
        false,
      );

      return h(
        "div",
        null,
        h(TurnScrubber, {
          items,
          allPrompts,
          onJumpMissing: ensureThreadItemLoaded,
          onRevealItem: (id) => setRevealId(id),
          scroll,
        }),
        h(
          "div",
          {
            ref: scroll,
            "data-chat-scroll": true,
            ...scrollProps,
          },
          h(
            "div",
            { ref: content },
            h("div", { ref: sentinel }),
            h(ChatTranscript, {
              threadId,
              nodeId,
              projectId: "p1",
              items,
              revealItemId: revealId,
            }),
          ),
        ),
      );
    }

    await act(async () => {
      root.render(h(StoreHarness));
    });

    const scrollEl = host.querySelector<HTMLElement>("[data-chat-scroll]")!;
    scrollEl.addEventListener("syn:transcript-jump-settled", (e) => {
      const detail = (e as CustomEvent<{ itemId?: string }>).detail;
      if (detail?.itemId) settledIds.push(detail.itemId);
    });
    const geo = installLayoutGeometry(scrollEl, 150, 300);

    try {
      const tickFor = (idx: number) =>
        host.querySelector<HTMLButtonElement>(`nav[aria-label="用户消息刻度"] button[aria-label="跳转提问 ${idx + 1}"]`)!;
      // Verify both target ticks are unloaded (not in DOM)
      expect(host.querySelector('[data-item-id="u-15"]')).toBeNull();
      expect(host.querySelector('[data-item-id="u-3"]')).toBeNull();

      // Click first unloaded tick (u-15, in page 1) -> starts in-flight page load
      await act(async () => {
        tickFor(15).click();
      });
      await vi.waitFor(() => {
        expect(requestedCursors).toEqual(["u-26"]);
      });

      // While page 1 is still in-flight, immediately click second unloaded tick (u-3, in page 2)
      await act(async () => {
        tickFor(3).click();
      });

      // Resolve page 1; ensureThreadItemLoaded must NOT swallow the 2nd click and must continue to page 2
      await act(async () => {
        resolvePage1();
      });

      await vi.waitFor(() => {
        expect(requestedCursors).toEqual(["u-26", "u-13"]);
        const u3 = host.querySelector<HTMLElement>('[data-item-id="u-3"]');
        expect(u3).toBeTruthy();
        expect(Math.abs(u3!.getBoundingClientRect().top)).toBeLessThanOrEqual(2);
      });
      expect(settledIds).toContain("u-3");
      expect(settledIds).not.toContain("u-15");
    } finally {
      geo.restore();
      dropNodeThreadCache(nodeId, false);
      connections.delete(nodeId);
      setState({ selected: undefined, items: [], oldestPageCursor: undefined });
      transcriptState.detailWatermark = null;
      transcriptState.reading = undefined;
    }
  });
});
