export {
  BACKEND_CORE_BUNDLES,
  BACKEND_OPTIONAL_BUNDLES,
  BACKEND_VERSION_BUNDLES,
  DESKTOP_ASAR_UNPACK_ARTIFACTS,
  DESKTOP_ASAR_UNPACK_BUNDLES,
  DESKTOP_BOOT_BUNDLES,
  DESKTOP_BUILD_ASSETS,
  DESKTOP_SHELL_BUNDLES,
  RELEASE_ARTIFACTS_BY_TARGET,
  SMOKE_REAL_REQUIRED_ARTIFACTS,
  TSDOWN_MAIN_ENTRIES,
  UPDATER_BUNDLES,
  WIN_DELTA_CORE_ARTIFACTS,
  type TsdownEntrySpec,
} from "../../build/release-artifacts.mjs";

import type {
  BACKEND_CORE_BUNDLES,
  BACKEND_OPTIONAL_BUNDLES,
  BACKEND_VERSION_BUNDLES,
  DESKTOP_ASAR_UNPACK_ARTIFACTS,
  RELEASE_ARTIFACTS_BY_TARGET,
} from "../../build/release-artifacts.mjs";

export type BackendCoreBundleFile = (typeof BACKEND_CORE_BUNDLES)[number];
export type BackendOptionalBundleFile = (typeof BACKEND_OPTIONAL_BUNDLES)[number];
export type BackendVersionBundleFile = (typeof BACKEND_VERSION_BUNDLES)[number];
export type DesktopAsarUnpackArtifact = (typeof DESKTOP_ASAR_UNPACK_ARTIFACTS)[number];
export type ReleaseTargetKey = keyof typeof RELEASE_ARTIFACTS_BY_TARGET;
