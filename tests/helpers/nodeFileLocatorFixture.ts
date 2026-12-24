import path from "node:path";
import type { KernelContext } from "../../src/kernel/modules/context";

/**
 * Minimal real KernelContext stub for unit-testing `resolveLocalNodeFileCandidates`.
 * Intentionally uses asymmetric machineId / nodeId and an isolated non-existent dataDir
 * so temp project fixtures never collide with kernel dataDir rules.
 */
export function makeLocalLocatorCtx(options: {
  dataDir?: string;
  kbDir?: string;
  machineId?: string;
} = {}): KernelContext {
  const dir = options.dataDir ?? path.join("/nonexistent-syn-test-data", "data");
  const machineId = options.machineId ?? "mach-local-unit-0001";
  return {
    dir,
    machine: {
      machineId,
      displayName: "Local Unit Node",
      hostname: "host-unit-local",
      osKind: "linux",
    },
    memory: options.kbDir ? { kbDir: options.kbDir } : undefined,
    db: {
      projects: () => [],
      threads: () => [],
    },
    engine: {
      meta: {
        read: () => ({ threads: {} }),
      },
    },
    nodeConfigs: () => [],
    lastNodeStatus: [],
  } as unknown as KernelContext;
}
