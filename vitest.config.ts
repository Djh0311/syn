import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  test: {
    env: { SYN_V2_RADAR_DIR: process.env.SYN_V2_RADAR_DIR ?? "/nonexistent/syn-test-radar" },
    maxWorkers: 4,
    testTimeout: 15000,
    include: ["src/**/*.test.ts", "tests/**/*.test.{ts,tsx}"],
    includeSource: ["src/shared/remoteClient.ts"],
    setupFiles: ["tests/v025Isolation.setup.ts"],
  },
});
