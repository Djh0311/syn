// Single source of truth for Syn release build & packaging artifacts across
// tsdown, electron-builder, Windows delta packing, release verification, and self-upgrade.
// Pure zero-dependency ESM so both Node .mjs scripts and TypeScript/tsdown consume it directly.

/** Core backend CJS bundles required in every version directory (including legacy <=0.3.7 rollbacks). */
export const BACKEND_CORE_BUNDLES = Object.freeze([
  "kernel.cjs",
  "syn.cjs",
  "syn-mcp.cjs",
  "account-gateway.cjs",
  "bridge.cjs",
]);

/** Optional/modern backend worker bundles required for >=0.3.8 candidates and tolerated absent on legacy rollbacks. */
export const BACKEND_OPTIONAL_BUNDLES = Object.freeze([
  "codemode-worker.mjs",
]);

/** Complete backend version directory bundle set for modern releases (>=0.3.8). */
export const BACKEND_VERSION_BUNDLES = Object.freeze([
  ...BACKEND_CORE_BUNDLES,
  ...BACKEND_OPTIONAL_BUNDLES,
]);

/** Standalone detached updater executable bundled alongside desktop & WSL release packages. */
export const UPDATER_BUNDLES = Object.freeze([
  "updater.cjs",
]);

/** Desktop Electron main & preload entry bundles inside app.asar. */
export const DESKTOP_SHELL_BUNDLES = Object.freeze([
  "main.cjs",
  "preload.cjs",
]);

/** External safe-mode boot shim placed outside app.asar (resources/app/boot.cjs). */
export const DESKTOP_BOOT_BUNDLES = Object.freeze([
  "boot.cjs",
]);

/** Basenames unpacked out of app.asar into app.asar.unpacked/dist/main/. */
export const DESKTOP_ASAR_UNPACK_BUNDLES = Object.freeze([
  ...BACKEND_CORE_BUNDLES,
  ...UPDATER_BUNDLES,
  ...BACKEND_OPTIONAL_BUNDLES,
]);

/** Repo-relative paths unpacked from app.asar (consumed by electron-builder & pack-win-delta). */
export const DESKTOP_ASAR_UNPACK_ARTIFACTS = Object.freeze(
  DESKTOP_ASAR_UNPACK_BUNDLES.map((name) => `dist/main/${name}`),
);

/** Static desktop icon and tray assets included in desktop packaging & win-delta staging. */
export const DESKTOP_BUILD_ASSETS = Object.freeze([
  "build/icon.png",
  "build/icon.ico",
  "build/tray.ico",
  "build/trayTemplate.png",
  "build/trayTemplate@2x.png",
]);

/** Core compiled artifacts required to build a Windows delta update package. */
export const WIN_DELTA_CORE_ARTIFACTS = Object.freeze([
  ...DESKTOP_SHELL_BUNDLES.map((name) => `dist/main/${name}`),
  ...DESKTOP_BOOT_BUNDLES.map((name) => `dist/main/${name}`),
  "dist/renderer/index.html",
]);

/** Compiled build artifacts verified by real smoke-test harnesses before booting the stack. */
export const SMOKE_REAL_REQUIRED_ARTIFACTS = Object.freeze([
  "dist/main/kernel.cjs",
  "dist/main/account-gateway.cjs",
  "dist/main/codemode-worker.mjs",
  ...DESKTOP_SHELL_BUNDLES.map((name) => `dist/main/${name}`),
  "dist/renderer/index.html",
]);

/** Authoritative tsdown entry map for dist/main/* compilation. */
export const TSDOWN_MAIN_ENTRIES = Object.freeze({
  main: Object.freeze({ file: "main.cjs", source: "src/main/main.ts", format: "cjs" }),
  preload: Object.freeze({ file: "preload.cjs", source: "src/main/preload.ts", format: "cjs" }),
  boot: Object.freeze({ file: "boot.cjs", source: "src/main/bootShim.ts", format: "cjs" }),
  kernel: Object.freeze({ file: "kernel.cjs", source: "src/kernel/cli.ts", format: "cjs" }),
  bridge: Object.freeze({ file: "bridge.cjs", source: "src/bridge/winWslBridge.ts", format: "cjs" }),
  syn: Object.freeze({ file: "syn.cjs", source: "src/cli/synCli.ts", format: "cjs" }),
  "account-gateway": Object.freeze({ file: "account-gateway.cjs", source: "src/account-gateway/cli.ts", format: "cjs" }),
  "syn-mcp": Object.freeze({ file: "syn-mcp.cjs", source: "src/mcp/synMcpServer.ts", format: "cjs" }),
  updater: Object.freeze({ file: "updater.cjs", source: "src/kernel/upgrade/updaterRunner.ts", format: "cjs" }),
  "codemode-worker": Object.freeze({ file: "codemode-worker.mjs", source: "src/account-gateway/codemodeWorker.ts", format: "esm" }),
});

/** Target-indexed release artifact inventory consumed across build, release, and updater code. */
export const RELEASE_ARTIFACTS_BY_TARGET = Object.freeze({
  wslBackend: Object.freeze({
    required: BACKEND_CORE_BUNDLES,
    optional: BACKEND_OPTIONAL_BUNDLES,
    all: BACKEND_VERSION_BUNDLES,
    updater: UPDATER_BUNDLES,
  }),
  macApp: Object.freeze({
    shell: DESKTOP_SHELL_BUNDLES,
    boot: DESKTOP_BOOT_BUNDLES,
    asarUnpack: DESKTOP_ASAR_UNPACK_ARTIFACTS,
    backendRequired: BACKEND_CORE_BUNDLES,
    backendOptional: BACKEND_OPTIONAL_BUNDLES,
    backendAll: BACKEND_VERSION_BUNDLES,
  }),
  winDelta: Object.freeze({
    coreRequired: WIN_DELTA_CORE_ARTIFACTS,
    asarUnpack: DESKTOP_ASAR_UNPACK_ARTIFACTS,
    optionalAssets: DESKTOP_BUILD_ASSETS,
  }),
  smokeReal: Object.freeze({
    required: SMOKE_REAL_REQUIRED_ARTIFACTS,
  }),
});
