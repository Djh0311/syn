import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

const root = path.resolve(import.meta.dirname, "..");

const { values } = parseArgs({
  options: {
    "base-image": { type: "string", default: "node:22-bookworm-slim" },
    image: { type: "string", default: "syn-pure-labor:local" },
    "codex-dir": { type: "string" },
    "codex-bin-dir": { type: "string" },
    "codex-acp-bin": { type: "string" },
    "acp-node-modules": { type: "string" },
    "git-bin": { type: "string" },
    "git-loader": { type: "string" },
    "git-library": { type: "string", multiple: true },
    "rg-bin": { type: "string" },
    "docker-host": { type: "string" },
  },
});

const imageRef = /^[a-z0-9][a-z0-9._/-]*(?::[a-zA-Z0-9._-]+|@sha256:[0-9a-f]{64})?$/;
function fail(message) {
  throw Error(message);
}

function localDockerHost() {
  if (process.platform === "win32") return "npipe:////./pipe/docker_engine";
  const macSocket = path.join(os.homedir(), ".docker", "run", "docker.sock");
  return "unix://" + (process.platform === "darwin" && fs.existsSync(macSocket) ? macSocket : "/var/run/docker.sock");
}

function localExecutable(input, label) {
  const source = fs.realpathSync(input);
  if (!fs.statSync(source).isFile()) fail(label + " 必须是可信的 Linux ELF 文件");
  const fd = fs.openSync(source, "r");
  try {
    const magic = Buffer.alloc(4);
    fs.readSync(fd, magic, 0, magic.length, 0);
    if (!magic.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) fail(label + " 必须是可信的 Linux ELF 文件");
  } finally {
    fs.closeSync(fd);
  }
  return source;
}

function copyLinuxExecutable(input, target, label) {
  fs.copyFileSync(localExecutable(input, label), target);
  fs.chmodSync(target, 0o755);
}

function pathExecutable(name) {
  for (const dir of (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, name);
    try { if (fs.statSync(candidate).isFile()) return candidate; } catch { /* Continue PATH search. */ }
  }
  return undefined;
}

function versionedVendorFiles(vendorName, relativeFile) {
  const vendorRoot = path.join(os.homedir(), ".local", "share", "lenny", "vendor", vendorName);
  let versions = [];
  try { versions = fs.readdirSync(vendorRoot, { withFileTypes: true }).filter(item => item.isDirectory()).map(item => item.name); }
  catch { return []; }
  return versions.sort((a, b) => b.localeCompare(a, "en", { numeric: true }))
    .map(version => path.join(vendorRoot, version, relativeFile));
}

function detectCodexDirectory() {
  const codexCmd = pathExecutable(process.platform === "win32" ? "codex.exe" : "codex");
  const npmVendorBins = [];
  if (codexCmd) {
    try {
      const realCmd = fs.realpathSync(codexCmd);
      const pkgDir = path.resolve(path.dirname(realCmd), "..");
      npmVendorBins.push(
        path.join(pkgDir, "node_modules", "@openai", "codex-linux-x64", "vendor", "x86_64-unknown-linux-musl", "bin", "codex"),
        path.join(pkgDir, "vendor", "x86_64-unknown-linux-musl", "bin", "codex"),
      );
    } catch { /* Ignore non-realpath wrapper lookup errors. */ }
  }
  const candidates = [
    ...versionedVendorFiles("official-codex-cli", "bin/codex"),
    ...versionedVendorFiles("official-codex-cli", "codex"),
    ...npmVendorBins,
    codexCmd,
  ].filter(Boolean);
  for (const candidate of candidates) {
    try { localExecutable(candidate, "codex"); return path.dirname(fs.realpathSync(candidate)); } catch { /* Skip wrappers and non-Linux binaries. */ }
  }
  return undefined;
}

function detectRgBinary(codexBinDir) {
  const candidates = [
    ...(codexBinDir ? [path.resolve(codexBinDir, "..", "codex-path", "rg")] : []),
    pathExecutable(process.platform === "win32" ? "rg.exe" : "rg"),
  ].filter(Boolean);
  for (const candidate of candidates) {
    try { localExecutable(candidate, "rg"); return candidate; } catch { /* Skip incompatible rg candidates. */ }
  }
  return undefined;
}

function detectAcpNodeModules() {
  const candidates = [path.join(root, "node_modules"), ...versionedVendorFiles("codex-acp", "node_modules")];
  return candidates.find(candidate => fs.existsSync(path.join(candidate, "@agentclientprotocol", "codex-acp", "dist", "index.js")));
}

function copyGitRuntime(context, bin, gitBin) {
  if (!values["git-loader"]) return;
  if (!gitBin || !values["git-library"]?.length) fail("指定 --git-loader 时需要 --git-bin 和受信的 --git-library 运行库");
  const runtime = path.join(context, "git-runtime");
  fs.mkdirSync(runtime, { recursive: true });
  copyLinuxExecutable(gitBin, path.join(runtime, "git"), "git");
  copyLinuxExecutable(values["git-loader"], path.join(runtime, "loader"), "Git Linux loader");
  for (const input of values["git-library"]) {
    const name = path.basename(input);
    if (!/^lib[\w.-]+\.so(?:[.\d]+)?$/.test(name)) fail("Git 运行库文件名无效");
    copyLinuxExecutable(input, path.join(runtime, name), name);
  }
  fs.writeFileSync(path.join(bin, "git"), '#!/bin/sh\nexec /opt/syn-git/loader --library-path /opt/syn-git /opt/syn-git/git "$@"\n', { mode: 0o755 });
}

function main() {
  const codexBinDir = values["codex-bin-dir"] ?? values["codex-dir"] ?? detectCodexDirectory();
  const acpNodeModules = values["acp-node-modules"] ?? detectAcpNodeModules();
  const gitBin = values["git-bin"] ?? pathExecutable(process.platform === "win32" ? "git.exe" : "git");
  const rgBin = values["rg-bin"] ?? detectRgBinary(codexBinDir);
  if (!codexBinDir || !acpNodeModules || !gitBin || !rgBin) {
    fail("未能自动定位 Codex、Codex ACP、git 或 rg。可显式传入 --codex-dir/--codex-bin-dir、--acp-node-modules、--git-bin 和 --rg-bin。");
  }
  if (!imageRef.test(values["base-image"]) || !imageRef.test(values.image)) fail("基础镜像或输出镜像名称无效");
  const host = values["docker-host"] ?? localDockerHost();
  if (!/^unix:\/\/\/[^\r\n]+$|^npipe:\/\/\/\/\.\/pipe\/[\w.-]+$/.test(host)) fail("Docker 必须通过本机 socket 或命名管道访问");
  const env = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
    HOME: os.homedir(), USERPROFILE: process.env.USERPROFILE, DOCKER_BUILDKIT: "0",
  };
  const docker = (args, stdio = "inherit") => spawnSync("docker", ["--host", host, ...args], { env, stdio, windowsHide: true });
  if (docker(["image", "inspect", values["base-image"]], "ignore").status !== 0) fail("基础镜像未预装在本机 Docker 中");
  if (docker(["image", "inspect", values.image], "ignore").status === 0) fail("输出镜像名称已存在，请指定新的本地标签");

  const modules = fs.realpathSync(acpNodeModules);
  const acpEntry = path.join(modules, "@agentclientprotocol", "codex-acp", "dist", "index.js");
  if (!fs.existsSync(acpEntry)) fail("缺少已安装的 @agentclientprotocol/codex-acp 入口");
  const binaries = new Map([
    ["codex", path.join(codexBinDir, "codex")],
    ...(["codex-code-mode-host", "codex-exec-server"]
      .map(name => [name, path.join(codexBinDir, name)])
      .filter(([, file]) => fs.existsSync(file))),
    ...(!values["git-loader"] ? [["git", gitBin]] : []),
    ["rg", rgBin],
  ]);

  const context = fs.mkdtempSync(path.join(os.tmpdir(), "syn-labor-image-"));
  try {
    const bin = path.join(context, "bin");
    const acp = path.join(context, "acp");
    fs.mkdirSync(bin);
    fs.mkdirSync(acp);
    fs.mkdirSync(path.join(context, "git-runtime"), { recursive: true });
    for (const [name, input] of binaries) {
      copyLinuxExecutable(input, path.join(bin, name), name);
    }
    if (values["codex-acp-bin"]) {
      fs.copyFileSync(fs.realpathSync(values["codex-acp-bin"]), path.join(bin, "codex-acp"));
      fs.chmodSync(path.join(bin, "codex-acp"), 0o755);
    } else {
      fs.writeFileSync(path.join(bin, "codex-acp"), '#!/bin/sh\nexec /usr/local/bin/node /opt/codex-acp/node_modules/@agentclientprotocol/codex-acp/dist/index.js "$@"\n', { mode: 0o755 });
    }
    copyGitRuntime(context, bin, gitBin);
    fs.cpSync(modules, path.join(acp, "node_modules"), {
      recursive: true,
      filter: source => !/^(?:\.npmrc|\.env(?:\..*)?|\.git|\.ssh|\.codex|auth\.json|credentials\.json)$/i.test(path.basename(source)),
      verbatimSymlinks: true,
    });
    const dockerfile = path.join(root, "build", "pure-labor", "Dockerfile");
    const built = docker(["build", "--network=none", "--pull=false", "--build-arg",
      "BASE_IMAGE=" + values["base-image"], "-f", dockerfile, "-t", values.image, context]);
    if (built.error || built.status !== 0) fail("离线构建失败，请确认预装镜像及 ELF 依赖与容器架构匹配");
    console.log("SYN_PURE_LABOR_IMAGE=" + values.image);
  } finally {
    fs.rmSync(context, { recursive: true, force: true });
  }
}
main();
