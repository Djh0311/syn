// @vitest-environment happy-dom
import fs from "node:fs";
import path from "node:path";
import { act, useRef } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, test } from "vitest";
import { ChatTranscript } from "../src/renderer/widgets/ChatCore/ChatTranscript";
import { TurnScrubber } from "../src/renderer/widgets/ChatCore/TurnScrubber";
import type { TranscriptItem } from "../src/shared/protocol";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function buildLongTranscript(turnCount: number): TranscriptItem[] {
  const items: TranscriptItem[] = [];
  for (let i = 0; i < turnCount; i++) {
    const t = new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString();
    items.push({
      itemId: `u-${i}`,
      threadId: "t-long",
      type: "user",
      text: `第 ${i + 1} 轮提问：请检查 src/kernel/module_${i}.ts 的边界条件并给出优化方案。`,
      createdAt: t,
    });
    items.push({
      itemId: `tool-${i}`,
      threadId: "t-long",
      type: "tool_call",
      callId: `call-${i}`,
      title: `read_file src/kernel/module_${i}.ts`,
      status: "completed",
      rawOutput: { stdout: `export const mod_${i} = ${i};\n`.repeat(12) },
      createdAt: t,
    } as unknown as TranscriptItem);
    items.push({
      itemId: `a-${i}`,
      threadId: "t-long",
      type: "assistant",
      text:
        `<think>分析第 ${i + 1} 轮模块依赖与缓存边界</think>\n` +
        `第 ${i + 1} 轮分析结论：建议对 \`module_${i}.ts\` 增加局部记忆化并避免循环重算。\n\n` +
        `\`\`\`ts\nexport function compute_${i}(n: number) {\n  return n * ${i + 1};\n}\n\`\`\`\n`,
      status: "completed",
      createdAt: t,
    } as TranscriptItem);
  }
  return items;
}

function Harness({ items, tick }: { items: TranscriptItem[]; tick: number }) {
  const scroll = useRef<HTMLDivElement>(null);
  return (
    <div data-tick={tick}>
      <div ref={scroll} style={{ height: 600, overflow: "auto" }}>
        <ChatTranscript
          items={items}
          pending={[]}
          online
          nodeId="local"
          projectId="proj-1"
          threadId="t-long"
        />
      </div>
      <TurnScrubber items={items} scroll={scroll} />
    </div>
  );
}

describe("W-1 Long-conversation performance benchmark", () => {
  test("measures 240-message mount, 30 streaming deltas, 30 unrelated parent re-renders, and IntersectionObserver churn", () => {
    let observerCreates = 0;
    const OrigIO = globalThis.IntersectionObserver;
    class CountingIO {
      constructor() {
        observerCreates++;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
      root = null;
      rootMargin = "";
      thresholds = [];
    }
    (globalThis as unknown as { IntersectionObserver: typeof IntersectionObserver }).IntersectionObserver =
      CountingIO as unknown as typeof IntersectionObserver;

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      const baseItems = buildLongTranscript(80); // 80 turns = 240 TranscriptItems (80 user + 80 tool + 80 assistant)
      expect(baseItems.length).toBe(240);

      // 1. Initial mount
      const t0 = performance.now();
      act(() => {
        root.render(<Harness items={baseItems} tick={0} />);
      });
      const mountMs = performance.now() - t0;

      // 2. 30 streaming token deltas on the last assistant message
      observerCreates = 0;
      let curItems = [...baseItems];
      const lastIdx = curItems.length - 1;
      const t1 = performance.now();
      for (let d = 1; d <= 30; d++) {
        const last = curItems[lastIdx] as Extract<TranscriptItem, { type: "assistant" }>;
        curItems = [
          ...curItems.slice(0, lastIdx),
          { ...last, status: "streaming", text: last.text + ` token_${d}` },
        ];
        act(() => {
          root.render(<Harness items={curItems} tick={d} />);
        });
      }
      const streaming30TotalMs = performance.now() - t1;
      const streamingObserverChurn = observerCreates;

      // 3. 30 unrelated parent re-renders (simulating composer keystrokes with same items ref)
      const t2 = performance.now();
      for (let k = 1; k <= 30; k++) {
        act(() => {
          root.render(<Harness items={curItems} tick={100 + k} />);
        });
      }
      const keystroke30TotalMs = performance.now() - t2;

      const report = {
        phase: process.env.W1_BENCH_PHASE || "test",
        itemCount: baseItems.length,
        mountMs: Number(mountMs.toFixed(2)),
        streaming30TotalMs: Number(streaming30TotalMs.toFixed(2)),
        streamingAvgPerDeltaMs: Number((streaming30TotalMs / 30).toFixed(2)),
        streamingObserverChurn,
        keystroke30TotalMs: Number(keystroke30TotalMs.toFixed(2)),
        keystrokeAvgPerRenderMs: Number((keystroke30TotalMs / 30).toFixed(2)),
        recordedAt: new Date().toISOString(),
      };

      const outPath = process.env.W1_BENCH_OUT;
      if (outPath) {
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, JSON.stringify(report, null, 2) + "\n", "utf8");
      }
      console.log("W1_BENCH_RESULT=" + JSON.stringify(report));
      expect(report.itemCount).toBe(240);
      // W-1 regression guardrails: zero IntersectionObserver churn during streaming deltas
      // and memoized Transcript/Scrubber keeps unrelated composer re-renders ultra-fast.
      expect(report.streamingObserverChurn).toBe(0);
      expect(report.keystrokeAvgPerRenderMs).toBeLessThan(20);
    } finally {
      act(() => root.unmount());
      container.remove();
      (globalThis as unknown as { IntersectionObserver: typeof IntersectionObserver }).IntersectionObserver = OrigIO;
    }
  });
});
