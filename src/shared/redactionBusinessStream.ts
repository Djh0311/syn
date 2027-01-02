/** Stateful buffering only. All credential rules are supplied by redaction.ts. */
export function createBusinessStreamBuffer(config: {
  secrets: () => readonly string[];
  sanitize: (text: string) => string;
  triggerHeads: readonly string[];
  activeTail: RegExp;
  pemHeader: RegExp;
  pemFooter: RegExp;
}) {
  let buffer = "";
  let inPem = false;

  function longestHeldBusinessSuffix(text: string, secrets: readonly string[]): number {
    let held = 0;
    for (const val of secrets) {
      const max = Math.min(val.length - 1, text.length);
      for (let n = max; n > held; n--) {
        if (text.endsWith(val.slice(0, n))) {
          held = n;
          break;
        }
      }
    }
    const lower = text.toLowerCase();
    for (const head of config.triggerHeads) {
      const max = Math.min(head.length - 1, lower.length);
      for (let n = max; n > held; n--) {
        if (lower.endsWith(head.slice(0, n))) {
          held = n;
          break;
        }
      }
    }
    const activeMatch = config.activeTail.exec(text);
    if (activeMatch && activeMatch[0].length > held) {
      held = activeMatch[0].length;
    }
    return held;
  }

  function clampBeforeCompleteSecrets(limit: number, secrets: readonly string[]): number {
    let clamped = limit;
    let adjusted = true;
    while (adjusted && clamped > 0) {
      adjusted = false;
      for (const val of secrets) {
        let idx = buffer.lastIndexOf(val, clamped - 1);
        while (idx !== -1 && idx + val.length > clamped) {
          clamped = idx;
          adjusted = true;
          if (clamped === 0) break;
          idx = buffer.lastIndexOf(val, clamped - 1);
        }
        if (clamped === 0) break;
      }
    }
    return clamped;
  }

  function drain(finalFlush: boolean): string {
    const secrets = config.secrets();
    let out = "";
    for (;;) {
      if (inPem) {
        const endMatch = config.pemFooter.exec(buffer);
        if (endMatch) {
          buffer = buffer.slice(endMatch.index + endMatch[0].length);
          inPem = false;
          continue;
        }
        if (finalFlush) {
          buffer = "";
          inPem = false;
        } else if (buffer.length > 256) {
          buffer = buffer.slice(-128);
        }
        break;
      }

      const beginMatch = config.pemHeader.exec(buffer);
      if (beginMatch) {
        const prefix = buffer.slice(0, beginMatch.index);
        if (prefix) out += config.sanitize(prefix);
        out += "[REDACTED]";
        buffer = buffer.slice(beginMatch.index + beginMatch[0].length);
        inPem = true;
        continue;
      }

      if (finalFlush) {
        if (buffer) {
          out += config.sanitize(buffer);
          buffer = "";
        }
        break;
      }

      const held = longestHeldBusinessSuffix(buffer, secrets);
      const emitLen = clampBeforeCompleteSecrets(buffer.length - held, secrets);
      if (emitLen > 0) {
        out += config.sanitize(buffer.slice(0, emitLen));
        buffer = buffer.slice(emitLen);
        continue;
      }
      const lookbackKeep = Math.min(2048, Math.max(128, (secrets[0]?.length ?? 0) + 16));
      if (buffer.length > 4096) {
        const clampedOverflow = clampBeforeCompleteSecrets(buffer.length - lookbackKeep, secrets);
        const emit = clampedOverflow > 0 ? clampedOverflow : buffer.length - lookbackKeep;
        out += config.sanitize(buffer.slice(0, emit));
        buffer = buffer.slice(emit);
      }
      break;
    }
    return out;
  }

  return {
    push(chunk: string): string {
      if (!chunk) return "";
      buffer += chunk;
      return drain(false);
    },
    flush(): string {
      const out = drain(true);
      inPem = false;
      return out;
    },
  };
}
