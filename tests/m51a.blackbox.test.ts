import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { once } from "node:events";
import { expect, it, onTestFinished } from "vitest";
import { createBlackboxLogger, pipeStreamToBlackbox, redactSecrets } from "../src/shared/blackbox";
import { McpHub } from "../src/account-gateway/mcpHub";

function temp() {
  const root = fs.mkdtempSync(path.join(tmpdir(), "syn-blackbox-"));
  onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
it("keeps the latest three bounded private files in order", () => {
  const logsDir = path.join(temp(), "logs");
  const logger = createBlackboxLogger({ name: "kernel", logsDir, maxBytes: 80, maxFiles: 3 });
  for (let i = 0; i < 10; i++) logger.write("info", "record number " + i);
  const files = fs.readdirSync(logsDir).sort();
  expect(files).toEqual(["kernel.log", "kernel.log.1", "kernel.log.2"]);
  files.forEach((name, index) => {
    const file = path.join(logsDir, name);
    expect(fs.readFileSync(file, "utf8").trim()).toMatch(new RegExp("record number " + (9 - index) + "$"));
    if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });
  if (process.platform !== "win32") expect(fs.statSync(logsDir).mode & 0o777).toBe(0o700);
});

it("masks headers, URL credentials, structured and provider secrets", () => {
  for (const value of [
    "Authorization: Bearer privateValue", "Bearer privateValue", "Cookie: a=privateValue; b=privateValue",
    "Set-Cookie: s=privateValue; HttpOnly", "https://someuser:privateValue@example.test",
    '{"refresh_token":"privateValue","access_token":"privateValue","activeTokens":["privateValue",{"a":"privateValue"}]}',
    'activeTokens: [\n"privateValue", {"nested": ["privateValue"]}\n]', "client-secret=privateValue", "token=Bearer privateValue",
    'apiKey="privateValue with spaces"', "SYN_V2_AUTH_TOKEN=privateValue", "密码提示：privateValue",
    "password=prefix|privateValue",
    "sk-privateValue1234567890123456", "ghp_privateValue1234567890123456",
    "eyJprivateValue.abcdefghijklmnopqrst.abcdef", "https://open.feishu.cn/open-apis/bot/v2/hook/privateValue",
  ]) {
    const safe = redactSecrets("operation failed " + value + "\nnext request completed");
    expect(safe).toContain("[REDACTED]");
    expect(safe.includes("privateValue")).toBe(false);
    expect(safe).toContain("operation failed");
    expect(safe).toContain("next request completed");
  }
  // F-005: 16-digit numeric sequences (e.g. order/task IDs) must NOT be heuristically redacted as card numbers.
  expect(redactSecrets("operation failed 4242 4242 4242 4242")).toBe("operation failed 4242 4242 4242 4242");
});
it("records a redacted crash stack and exits unsuccessfully", () => {
  const logsDir = temp();
  const module = new URL("../src/shared/blackbox.ts", import.meta.url).href;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { createBlackboxLogger, installCrashHandlers } from ${JSON.stringify(module)};
    const logger = createBlackboxLogger({ name: "test-component", logsDir: process.argv[1] });
    installCrashHandlers(logger, { component: "test-component" });
    installCrashHandlers(logger, { component: "test-component" });
    setImmediate(function crashFixture() { throw Error("Bearer synthetic-token-value"); });
  `, logsDir], { env: { ...process.env, HOME: logsDir, SYN_V2_DATA_DIR: logsDir } });
  expect(result.status).toBe(1);
  const crash = fs.readFileSync(path.join(logsDir, "crashes.log"), "utf8");
  expect(crash).toContain("at Immediate.crashFixture");
  expect(crash).toMatch(/component=test-component pid=\d+ Error: Bearer \[REDACTED\]/);
  expect(crash.includes("synthetic-token-value")).toBe(false);
  expect(fs.readFileSync(path.join(logsDir, "test-component.log"), "utf8").match(/uncaughtException/g)).toHaveLength(1);
});
it("discards oversized lines and joins split credentials before logging", async () => {
  const logsDir = temp();
  const stream = new PassThrough();
  const logger = createBlackboxLogger({ name: "stream", logsDir });
  pipeStreamToBlackbox(stream, logger, "child");
  const ended = once(stream, "end");
  stream.write('activeTokens: ["' + "X".repeat(90000) + '",\n"privateValue"]');
  stream.write("\nBea");
  stream.end('rer privateValue\n"activeTokens": [\n"privateValue",\n"privateValue"]\nfinal status');
  await ended;
  const log = fs.readFileSync(path.join(logsDir, "stream.log"), "utf8");
  expect(log).toContain("oversized line omitted");
  expect(log).toContain("Bearer [REDACTED]");
  expect(log).toContain("final status");
  expect(log.includes("privateValue")).toBe(false);
});
it("redacts real MCP stderr before the callback and preserves protocol stdout", async () => {
  const root = temp();
  const dir = path.join(root, "mcp/services");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "sample.json"), JSON.stringify({
    command: process.execPath, args: ["-e", `
      console.error("failure sk-secret123456789012345678");
      require("readline").createInterface({ input: process.stdin }).on("line", line => {
        const frame = JSON.parse(line);
        if (frame.id != null) console.log(JSON.stringify({jsonrpc:"2.0", id:frame.id, result:{}}));
      });
    `],
  }));
  const logger = createBlackboxLogger({ name: "mcp", dataDir: root });
  const messages: string[] = [];
  const hub = new McpHub(root, 5000, 5000, undefined, (level, message) => {
    messages.push(message);
    logger.write(level, message);
  });
  try {
    expect(await hub.rpc({ serviceId: "sample", jsonrpc: "2.0", method: "initialize", id: 5 })).toMatchObject({ id: 5, result: {} });
    await expect.poll(() => messages).toContain("sample stderr failure [REDACTED]");
    expect(fs.readFileSync(path.join(logger.logsDir, "mcp.log"), "utf8")).toContain("failure [REDACTED]");
  } finally { hub.close(); }
});

it("mirrors CLI writes and flushes partial stderr at exit", () => {
  const logsDir = temp();
  const module = new URL("../src/shared/blackbox.ts", import.meta.url).href;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { createBlackboxLogger, mirrorProcessOutput } from ${JSON.stringify(module)};
    mirrorProcessOutput(createBlackboxLogger({ name: "cli", logsDir: process.argv[1] }));
    process.stdout.write('{"ready":true}\\n', () => process.stderr.write("Bearer privateValue"));
  `, logsDir], { encoding: "utf8", env: { ...process.env, HOME: logsDir, SYN_V2_DATA_DIR: logsDir } });
  expect(result.status).toBe(0);
  expect(result.stdout).toBe('{"ready":true}\n');
  expect(result.stderr).toBe("Bearer privateValue");
  const log = fs.readFileSync(path.join(logsDir, "cli.log"), "utf8");
  expect(log).toContain('[stdout] {"ready":true}');
  expect(log).toContain("[stderr] Bearer [REDACTED]");
  expect(log.includes("privateValue")).toBe(false);
});

it.each([
  ["authentication headers", 'Authorization: Basic marker123\n"Proxy-Authorization": "Digest marker123"'],
  ["JSON cookies", '{"Cookie":"id=marker123","Set-Cookie":"s=marker123"}'],
  ["CLI arguments", "--token marker123 --api-key marker123"],
  ["environment assignments", "AWS_SECRET_ACCESS_KEY=marker123 SERVICE_SECRET=marker123"],
  ["PEM block", "-----BEGIN RSA PRIVATE KEY-----\nmarker123\nmarker123\n-----END RSA PRIVATE KEY-----"],
])("redacts %s in strings and across stream chunks", async (_, sample) => {
  const input = sample + "\nnext operation";
  const messages: string[] = [];
  const stream = new PassThrough();
  pipeStreamToBlackbox(stream, {write: (_tag, text) => messages.push(text)}, "test");
  const ended = once(stream, "end");
  for (const ch of input) stream.write(ch);
  stream.end();
  await ended;
  for (const output of [redactSecrets(input), messages.join("\n")]) {
    expect(output).not.toContain("marker123");
    expect(output).toContain("[REDACTED]");
    expect(output).toContain("next operation");
  }
});

it.each([true, false])("records unhandled rejection with service exit enabled=%s", exit => {
  const logsDir = temp();
  const module = new URL("../src/shared/blackbox.ts", import.meta.url).href;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { createBlackboxLogger, installCrashHandlers } from ${JSON.stringify(module)};
    const logger = createBlackboxLogger({ name: "fixture", logsDir: process.argv[1] });
    installCrashHandlers(logger, {component:"fixture", ${exit ? "" : "exitOnUnhandledRejection:false"}});
    Promise.reject(Error("rejection fixture"));
  `, logsDir], {env:{...process.env,HOME:logsDir,SYN_V2_DATA_DIR:logsDir}});
  expect(result.status).toBe(exit ? 1 : 0);
  expect(fs.readFileSync(path.join(logsDir,"crashes.log"),"utf8")).toContain("[unhandledRejection] component=fixture");
});
