const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

/**
 * B1: Installs the external Safe Mode Boot Shim (`resources/app/{package.json,boot.cjs}`)
 * OUTSIDE `resources/app.asar` on all platforms BEFORE macOS code signing, so even a
 * header-corrupted or 0-byte `app.asar` reliably opens the Safe Mode Recovery Window.
 */
function installExternalBootShim({ electronPlatformName, appOutDir, packager }) {
  const repoRoot = path.resolve(__dirname, "..");
  const bootBundle = path.join(repoRoot, "dist", "main", "boot.cjs");
  if (!fs.existsSync(bootBundle)) {
    throw new Error(`Missing external boot shim bundle: ${bootBundle} (run pnpm run build:main first)`);
  }
  const rootPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  const resourcesDir =
    electronPlatformName === "darwin"
      ? path.join(appOutDir, `${packager.appInfo.productFilename}.app`, "Contents", "Resources")
      : path.join(appOutDir, "resources");

  const bootAppDir = path.join(resourcesDir, "app");
  fs.mkdirSync(bootAppDir, { recursive: true });
  fs.copyFileSync(bootBundle, path.join(bootAppDir, "boot.cjs"));
  fs.writeFileSync(
    path.join(bootAppDir, "package.json"),
    JSON.stringify(
      {
        name: "syn-v2",
        version: rootPkg.version || "0.2.6",
        private: true,
        main: "boot.cjs",
      },
      null,
      2,
    ) + "\n",
  );
}

module.exports = function afterPack(context) {
  installExternalBootShim(context);

  const { electronPlatformName, appOutDir, packager } = context;
  if (electronPlatformName !== "darwin") return;
  const appPath = path.join(appOutDir, packager.appInfo.productFilename + ".app");
  try {
    execFileSync("codesign", ["--force", "--deep", "--sign", "-", appPath], { stdio: "inherit" });
    execFileSync("codesign", ["--verify", "--deep", "--strict", appPath], { stdio: "inherit" });
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    console.warn("codesign unavailable; the app has no verified ad-hoc signature.");
  }
};
