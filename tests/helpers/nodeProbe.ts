import type { RemoteKernelClient } from "../../src/shared/remoteClient";

// UI fixtures without a socket server still load their own snapshot.
export async function probeFixture(this: Pick<RemoteKernelClient, "snapshot">) {
  return { ok: true, elapsedMs: 1, steps: [], snapshot: await this.snapshot() };
}
