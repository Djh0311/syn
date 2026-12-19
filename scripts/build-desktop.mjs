import { parseArgs } from "node:util";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import builder from "electron-builder";
import config from "../build/electron-builder.config.mjs";

const { values } = parseArgs({ options: {
  platform: { type: "string" }, arch: { type: "string" }, "skip-build": { type: "boolean" },
} });
const platform = values.platform;
if (!["mac", "win"].includes(platform)) throw new Error("--platform requires mac or win");
const arch = values.arch ?? (platform === "mac" ? "arm64" : "x64");
if (!["arm64", "x64"].includes(arch)) throw new Error("--arch requires arm64 or x64");
process.chdir(fileURLToPath(new URL("../", import.meta.url)));
process.env.CSC_IDENTITY_AUTO_DISCOVERY = "false";
if (!values["skip-build"]) {
  // pnpm run supplies its JS entrypoint on Windows as well as macOS.
  const cli = process.env.npm_execpath;
  const build = cli && /\.[cm]?js$/i.test(cli)
    ? spawnSync(process.execPath, [cli, "run", "build"], { stdio: "inherit" })
    : spawnSync(cli || "pnpm", ["run", "build"], { stdio: "inherit", shell: process.platform === "win32" });
  if (build.error) throw build.error;
  if (build.status !== 0) process.exit(build.status ?? 1);
}
const target = platform === "mac" ? builder.Platform.MAC : builder.Platform.WINDOWS;
await builder.build({
  targets: target.createTarget(config[platform].target.map(({ target }) => target), builder.Arch[arch]),
  config: { ...config, directories: { output: "release/" + platform } },
  publish: "never",
});
