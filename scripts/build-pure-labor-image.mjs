import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    "base-image": { type: "string", default: "node:22-bookworm-slim" },
    image: { type: "string", default: "syn-pure-labor:local" },
    "codex-bin-dir": { type: "string" },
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

function copyGitRuntime(context, bin) {
  if (!values["git-loader"]) return;
  if (!values["git-bin"] || !values["git-library"]?.length) fail("指定 --git-loader 时需要 --git-bin 和受信的 --git-library 运行库");
  const runtime = path.join(context, "git-runtime");
  fs.mkdirSync(runtime);
  copyLinuxExecutable(values["git-bin"], path.join(runtime, "git"), "git");
  copyLinuxExecutable(values["git-loader"], path.join(runtime, "loader"), "Git Linux loader");
  for (const input of values["git-library"]) {
    const name = path.basename(input);
    if (!/^lib[\w.-]+\.so(?:[.\d]+)?$/.test(name)) fail("Git 运行库文件名无效");
    copyLinuxExecutable(input, path.join(runtime, name), name);
  }
  fs.writeFileSync(path.join(bin, "git"), '#!/bin/sh\nexec /opt/syn-git/loader --library-path /opt/syn-git /opt/syn-git/git "$@"\n', { mode: 0o755 });
}

function main() {
  if (!values["codex-bin-dir"] || !values["acp-node-modules"]) {
    fail("指定 --codex-bin-dir <Linux Codex 二进制目录> 和 --acp-node-modules <已安装 Codex ACP 的 node_modules>。基础镜像缺 git 或 rg 时指定 --git-bin 和 --rg-bin。");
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

  const modules = fs.realpathSync(values["acp-node-modules"]);
  const acpEntry = path.join(modules, "@agentclientprotocol", "codex-acp", "dist", "index.js");
  if (!fs.existsSync(acpEntry)) fail("缺少已安装的 @agentclientprotocol/codex-acp 入口");
  const binaries = new Map([
    ["codex", path.join(values["codex-bin-dir"], "codex")],
    ["codex-code-mode-host", path.join(values["codex-bin-dir"], "codex-code-mode-host")],
    ["codex-exec-server", path.join(values["codex-bin-dir"], "codex-exec-server")],
    ...(values["git-bin"] && !values["git-loader"] ? [["git", values["git-bin"]]] : []),
    ...(values["rg-bin"] ? [["rg", values["rg-bin"]]] : []),
  ]);

  const context = fs.mkdtempSync(path.join(os.tmpdir(), "syn-labor-image-"));
  try {
    const bin = path.join(context, "bin");
    const acp = path.join(context, "acp");
    fs.mkdirSync(bin);
    fs.mkdirSync(acp);
    for (const [name, input] of binaries) {
      copyLinuxExecutable(input, path.join(bin, name), name);
    }
    copyGitRuntime(context, bin);
    fs.cpSync(modules, path.join(acp, "node_modules"), {
      recursive: true,
      filter: source => !/^(?:\.npmrc|\.env(?:\..*)?|\.git|\.ssh|\.codex|auth\.json|credentials\.json)$/i.test(path.basename(source)),
      verbatimSymlinks: true,
    });
    const commands = [
      `FROM ${values["base-image"]}`,
      "COPY bin/ /usr/local/bin/",
      "COPY acp/ /opt/codex-acp/",
      ...(values["git-loader"] ? ["COPY git-runtime/ /opt/syn-git/"] : []),
      'RUN ["sh", "-ec", "node --version; git --version; git hash-object /dev/null; rg --version; printf fixture | rg -q fixture; codex --version; node --check /opt/codex-acp/node_modules/@agentclientprotocol/codex-acp/dist/index.js"]',
      "",
    ];
    fs.writeFileSync(path.join(context, "Dockerfile"), commands.join("\n"));
    const built = docker(["build", "--network=none", "--pull=false", "-t", values.image, context]);
    if (built.error || built.status !== 0) fail("离线构建失败，请确认预装镜像及 ELF 依赖与容器架构匹配");
    console.log("SYN_PURE_LABOR_IMAGE=" + values.image);
  } finally {
    fs.rmSync(context, { recursive: true, force: true });
  }
}
main();
