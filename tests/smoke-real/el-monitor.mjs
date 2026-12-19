import fs from "node:fs";
import { monitorEventLoopDelay } from "node:perf_hooks";

const outFile = process.env.SYN_SMOKE_EL_MONITOR_FILE;
if (outFile) {
  const h = monitorEventLoopDelay({ resolution: 10 });
  h.enable();
  const flush = () => {
    try {
      const payload = {
        at: new Date().toISOString(),
        minMs: Number((h.min / 1e6).toFixed(3)),
        meanMs: Number((h.mean / 1e6).toFixed(3)),
        p50Ms: Number((h.percentile(50) / 1e6).toFixed(3)),
        p95Ms: Number((h.percentile(95) / 1e6).toFixed(3)),
        p99Ms: Number((h.percentile(99) / 1e6).toFixed(3)),
        maxMs: Number((h.max / 1e6).toFixed(3)),
        exceeds: h.exceeds,
      };
      fs.writeFileSync(outFile, JSON.stringify(payload));
    } catch {
      // ignore transient shutdown write errors
    }
  };
  const timer = setInterval(flush, 250);
  timer.unref();
  process.on("SIGUSR2", () => {
    h.reset();
    flush();
  });
  process.once("exit", () => {
    flush();
    h.disable();
  });
}
