import path from "node:path";
import { vi } from "vitest";
import { startGateway } from "../../src/account-gateway/server";

// Inbox reconciliation reads passive account state even when a test supplies its own quota source.
// Use the real local gateway with the test's storage, never the desktop's shared ports.
export async function startIsolatedInboxGateway(dataDir: string) {
  const gateway = await startGateway({
    dataDir,
    stateDir: path.join(dataDir, "account-gateway"),
    configHome: dataDir,
    lennyHome: dataDir,
    port: 0,
    mcpPort: 0,
    onLog() {},
  });
  vi.stubEnv("SYN_OWN_GATEWAY_URL", `http://127.0.0.1:${gateway.port}`);
  vi.stubEnv("SYN_OWN_MCP_URL", `http://127.0.0.1:${gateway.mcpPort}`);
  return () => gateway.close();
}
