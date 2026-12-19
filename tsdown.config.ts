import { defineConfig, type UserConfig } from "tsdown";
import { TSDOWN_MAIN_ENTRIES } from "./build/release-artifacts.mjs";

const common: UserConfig = {
  outDir: "dist/main",
  platform: "node", format: "cjs", target: "node24", dts: false,
  deps: { onlyBundle: ["zod"], alwaysBundle: ["zod"], neverBundle: ["electron"] },
};

// External Node runs the unpacked executables without access to ASAR chunks.
const executable: UserConfig = { ...common, deps: { onlyBundle: ["zod"], alwaysBundle: ["zod"] },
  define: { "import.meta.vitest": "undefined" }, outputOptions: { codeSplitting: false } };

export default defineConfig([
  {
    ...common,
    entry: {
      main: TSDOWN_MAIN_ENTRIES.main.source,
      preload: TSDOWN_MAIN_ENTRIES.preload.source,
    },
  },
  { ...common, outputOptions: { codeSplitting: false }, entry: { boot: TSDOWN_MAIN_ENTRIES.boot.source } },
  {
    ...executable,
    deps: { onlyBundle: ["ws", "zod"], alwaysBundle: ["ws", "zod"] },
    entry: { kernel: TSDOWN_MAIN_ENTRIES.kernel.source },
  },
  { ...executable, deps: { onlyBundle: [] }, entry: { bridge: TSDOWN_MAIN_ENTRIES.bridge.source } },
  { ...executable, entry: { syn: TSDOWN_MAIN_ENTRIES.syn.source } },
  { ...executable, entry: { "account-gateway": TSDOWN_MAIN_ENTRIES["account-gateway"].source } },
  { ...executable, entry: { "syn-mcp": TSDOWN_MAIN_ENTRIES["syn-mcp"].source } },
  { ...executable, entry: { updater: TSDOWN_MAIN_ENTRIES.updater.source } },
  {
    ...executable,
    format: TSDOWN_MAIN_ENTRIES["codemode-worker"].format,
    fixedExtension: true,
    deps: {
      onlyBundle: ["@opencode/codemode", "psychoscript", "effect", "acorn", "zod"],
      alwaysBundle: ["@opencode/codemode", "psychoscript", "effect", "acorn", "zod"],
    },
    entry: { "codemode-worker": TSDOWN_MAIN_ENTRIES["codemode-worker"].source },
  },
]);
