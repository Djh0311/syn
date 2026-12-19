import { readTerminalOutput, subscribeTerminalOutput } from "./workbenchStore";

// The kernel masks complete and partial lines before slicing its history ring.
// Treat HTTP history as authoritative for all displayed text.
export function followTerminalHistory(
  nodeId: string,
  id: string,
  write: (text: string) => void,
  fail: (e: unknown) => void,
) {
  const abort = new AbortController();
  let afterByte: number | undefined;
  let previous = "",
    epoch = "",
    reading = false,
    dirty = true,
    readSeq = -1;
  // Buffer one bounded batch to recover cursor movement for interactive CLIs.
  // Only the controls are trusted after comparing printable text with the masked read.
  let frames: { seq: number; epoch: string; text: string }[] = [];
  let buffered = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function schedule() {
    if (!reading && !timer && !abort.signal.aborted)
      timer = setTimeout(() => {
        timer = undefined;
        void read();
      }, 40);
  }
  async function read() {
    reading = true;
    dirty = false;
    try {
      let next = await readTerminalOutput(nodeId, id, 262144, false, abort.signal, afterByte);
      const epochChanged = !!epoch && next.epoch !== epoch;
      if (epochChanged && afterByte !== undefined && !next.reset && !abort.signal.aborted)
        next = await readTerminalOutput(nodeId, id, 262144, false, abort.signal);
      if (abort.signal.aborted) return;
      if (epoch && next.epoch !== epoch) previous = "";
      const replace = afterByte !== undefined && (epochChanged || next.reset || next.truncated || next.startByte !== afterByte);
      const delta = next.endByte === undefined ? historyDelta(previous, next.output) : next.output;
      if (replace) write("\x1bc");
      afterByte = next.endByte;
      const batch = frames.filter((f) => f.epoch === next.epoch && f.seq <= (next.seq ?? -1));
      frames = frames.filter((f) => f.epoch === next.epoch && f.seq > (next.seq ?? -1));
      buffered = frames.reduce((n, f) => n + f.text.length, 0);
      write(
        !replace && epoch === next.epoch && batch.length
          ? verifiedDisplay(batch.map((f) => f.text).join(""), delta)
          : delta,
      );
      previous = next.output;
      epoch = next.epoch ?? "";
      readSeq = next.seq ?? -1;
    } catch (e) {
      if (!abort.signal.aborted) fail(e);
    } finally {
      reading = false;
      if (dirty) schedule();
    }
  }
  const off = subscribeTerminalOutput(id, (text, cursor, source) => {
    if (source !== nodeId || (cursor.epoch === epoch && cursor.seq <= readSeq)) return;
    if (buffered + text.length <= 65536) {
      frames.push({ ...cursor, text });
      buffered += text.length;
    } else {
      frames = [];
      buffered = 65537;
    }
    dirty = true;
    schedule();
  });
  void read();
  return () => {
    off();
    abort.abort();
    clearTimeout(timer);
  };
}

export function verifiedDisplay(frame: string, masked: string) {
  // Only screen formatting, cursor movement and terminal mode changes can be replayed.
  // OSC, DCS and other control strings always fall back to the masked snapshot.
  const display = /\x1b\[[?0-9;:]*[ABCDEFGHJKLMPSTXdfhlmrsu]/g;
  const visible = frame.replace(display, "");
  if (/[\x1b\x80-\x9f]/.test(visible) || visible !== masked.replace(display, "")) return masked;
  return frame;
}

export function historyDelta(previous: string, next: string) {
  if (next.startsWith(previous)) return next.slice(previous.length);
  // The ring can roll forward, while re-masking can replace its unfinished line.
  const lineEnd = previous.lastIndexOf("\n") + 1;
  const complete = previous.slice(0, lineEnd);
  const tail = previous.slice(lineEnd);
  let offset = complete.length;
  if (!next.startsWith(complete)) {
    // Longest prefix of the new ring that is also a suffix of the old history.
    // KMP handles repeated prompts and logs in linear time.
    const prefix = new Uint32Array(next.length);
    for (let i = 1, k = 0; i < next.length; i++) {
      while (k > 0 && next[i] !== next[k]) k = prefix[k - 1];
      if (next[i] === next[k]) k++;
      prefix[i] = k;
    }
    offset = 0;
    for (let i = Math.max(0, complete.length - next.length); i < complete.length; i++) {
      while (offset > 0 && complete[i] !== next[offset]) offset = prefix[offset - 1];
      if (complete[i] === next[offset]) offset++;
    }
    if (!offset) return "\r\n" + next;
  }
  const rest = next.slice(offset);
  if (rest.startsWith(tail)) return rest.slice(tail.length);
  return "\r\x1b[2K" + rest;
}
