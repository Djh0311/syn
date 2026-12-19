import { expect, it, vi } from "vitest";
import { followTerminalHistory } from "../src/renderer/store/terminalHistory";
import * as store from "../src/renderer/store/workbenchStore";
it("appends identical lines beyond a full ring and replaces the screen on truncation or reset", async () => {
  const end = 262144,
    ring = "x\n".repeat(end / 2);
  const responses = [
    { output: ring, startByte: 0, endByte: end },
    { output: "x\n", startByte: end, endByte: end + 2 },
    { output: ring, startByte: 10, endByte: end + 10, truncated: true },
    { output: "new", startByte: 0, endByte: 3, reset: true },
  ];
  let tick: Parameters<typeof store.subscribeTerminalOutput>[1];
  vi.spyOn(store, "subscribeTerminalOutput").mockImplementation((_id, cb) => {
    tick = cb;
    return () => {};
  });
  const read = vi
    .spyOn(store, "readTerminalOutput")
    .mockImplementation(async () => {
      return {
        epoch: "e",
        seq: read.mock.calls.length,
        ...responses[read.mock.calls.length - 1],
      } as Awaited<ReturnType<typeof store.readTerminalOutput>>;
    });
  const write = vi.fn(),
    stop = followTerminalHistory("n", "term", write, vi.fn());
  try {
    for (let i = 0; i < responses.length; i++) {
      if (i) tick!("", { epoch: "e", seq: i + 1 }, "n");
      await vi.waitFor(() =>
        expect(write).toHaveBeenLastCalledWith(responses[i].output),
      );
      expect(read.mock.calls[i][5]).toBe(responses[i - 1]?.endByte);
    }
    expect(write.mock.calls.map((c) => c[0])).toEqual([
      ring,
      "x\n",
      "\x1bc",
      ring,
      "\x1bc",
      "new",
    ]);
  } finally {
    stop();
    vi.restoreAllMocks();
  }
});
