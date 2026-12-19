export declare const BACKEND_CORE_BUNDLES: readonly [
  "kernel.cjs",
  "syn.cjs",
  "syn-mcp.cjs",
  "account-gateway.cjs",
  "bridge.cjs",
];

export declare const BACKEND_OPTIONAL_BUNDLES: readonly ["codemode-worker.mjs"];

export declare const BACKEND_VERSION_BUNDLES: readonly [
  "kernel.cjs",
  "syn.cjs",
  "syn-mcp.cjs",
  "account-gateway.cjs",
  "bridge.cjs",
  "codemode-worker.mjs",
];

export declare const UPDATER_BUNDLES: readonly ["updater.cjs"];

export declare const DESKTOP_SHELL_BUNDLES: readonly ["main.cjs", "preload.cjs"];

export declare const DESKTOP_BOOT_BUNDLES: readonly ["boot.cjs"];

export declare const DESKTOP_ASAR_UNPACK_BUNDLES: readonly [
  "kernel.cjs",
  "syn.cjs",
  "syn-mcp.cjs",
  "account-gateway.cjs",
  "bridge.cjs",
  "updater.cjs",
  "codemode-worker.mjs",
];

export declare const DESKTOP_ASAR_UNPACK_ARTIFACTS: readonly [
  "dist/main/kernel.cjs",
  "dist/main/syn.cjs",
  "dist/main/syn-mcp.cjs",
  "dist/main/account-gateway.cjs",
  "dist/main/bridge.cjs",
  "dist/main/updater.cjs",
  "dist/main/codemode-worker.mjs",
];

export declare const DESKTOP_BUILD_ASSETS: readonly [
  "build/icon.png",
  "build/icon.ico",
  "build/tray.ico",
  "build/trayTemplate.png",
  "build/trayTemplate@2x.png",
];

export declare const WIN_DELTA_CORE_ARTIFACTS: readonly [
  "dist/main/main.cjs",
  "dist/main/preload.cjs",
  "dist/main/boot.cjs",
  "dist/renderer/index.html",
];

export declare const SMOKE_REAL_REQUIRED_ARTIFACTS: readonly [
  "dist/main/kernel.cjs",
  "dist/main/account-gateway.cjs",
  "dist/main/codemode-worker.mjs",
  "dist/main/main.cjs",
  "dist/main/preload.cjs",
  "dist/renderer/index.html",
];

export interface TsdownEntrySpec {
  readonly file: string;
  readonly source: string;
  readonly format: "cjs" | "esm";
}

export declare const TSDOWN_MAIN_ENTRIES: Readonly<{
  main: TsdownEntrySpec;
  preload: TsdownEntrySpec;
  boot: TsdownEntrySpec;
  kernel: TsdownEntrySpec;
  bridge: TsdownEntrySpec;
  syn: TsdownEntrySpec;
  "account-gateway": TsdownEntrySpec;
  "syn-mcp": TsdownEntrySpec;
  updater: TsdownEntrySpec;
  "codemode-worker": TsdownEntrySpec;
}>;

export declare const RELEASE_ARTIFACTS_BY_TARGET: Readonly<{
  wslBackend: Readonly<{
    required: typeof BACKEND_CORE_BUNDLES;
    optional: typeof BACKEND_OPTIONAL_BUNDLES;
    all: typeof BACKEND_VERSION_BUNDLES;
    updater: typeof UPDATER_BUNDLES;
  }>;
  macApp: Readonly<{
    shell: typeof DESKTOP_SHELL_BUNDLES;
    boot: typeof DESKTOP_BOOT_BUNDLES;
    asarUnpack: typeof DESKTOP_ASAR_UNPACK_ARTIFACTS;
    backendRequired: typeof BACKEND_CORE_BUNDLES;
    backendOptional: typeof BACKEND_OPTIONAL_BUNDLES;
    backendAll: typeof BACKEND_VERSION_BUNDLES;
  }>;
  winDelta: Readonly<{
    coreRequired: typeof WIN_DELTA_CORE_ARTIFACTS;
    asarUnpack: typeof DESKTOP_ASAR_UNPACK_ARTIFACTS;
    optionalAssets: typeof DESKTOP_BUILD_ASSETS;
  }>;
  smokeReal: Readonly<{
    required: typeof SMOKE_REAL_REQUIRED_ARTIFACTS;
  }>;
}>;
