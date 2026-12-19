import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";

let fixtureDir: string, entry: string;
beforeAll(() => {
  fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-cli-bundle-test-"));
  entry = path.join(fixtureDir, "syn.cjs");
  fs.copyFileSync(path.resolve("dist/main/syn.cjs"), entry);
});
afterAll(() => { if (fixtureDir) fs.rmSync(fixtureDir, { recursive: true, force: true }); });
let home: string, url: string, server: http.Server;
let requests: { route: string; input: unknown }[];
beforeEach(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "syn-cli-stdin-test-"));
  requests = [];
  server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ route: req.url!, input: JSON.parse(Buffer.concat(chunks).toString()).input });
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ result: { ok: true }, idempotentReplay: false }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  url = "http://127.0.0.1:" + (server.address() as { port: number }).port;
});
afterEach(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
  fs.rmSync(home, { recursive: true, force: true });
});
function cli(args: string[], input = "", tty = false) {
  return new Promise<{ code: number | null; out: string; err: string }>((resolve, reject) => {
    const preload = path.join(home, "mock-tty.cjs");
    if (tty) fs.writeFileSync(preload, 'Object.defineProperty(process.stdin, "isTTY", { value: true });');
    const nodeArgs = tty ? ["--require", preload] : [];
    const child = spawn(process.execPath, [...nodeArgs, entry, "--url", url, "--data-dir", home, ...args], {
      cwd: home, env: { HOME: home, USERPROFILE: home, SYN_V2_DATA_DIR: home, SystemRoot: process.env.SystemRoot },
    });
    let out = "", err = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { out += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { err += chunk; });
    child.stdin.on("error", () => {}); // A rejected argument can close stdin before it is read.
    if (!tty) child.stdin.end(input);
    // For the TTY test leave stdin open: a CLI that waits for input times out.
    const timer = setTimeout(() => { child.kill(); reject(Error("CLI did not exit")); }, 5000);
    child.once("error", reject).once("close", code => { clearTimeout(timer); resolve({ code, out, err }); });
  });
}
const fixtureValue = "synthetic-stdin-value";
const httpTransport = { type: "http", url: "http://127.0.0.1:1/mcp" };

it.each(["feishu-webhook-url", "feishu-signing-secret", "sentry-token"])("blocks argv --%s, including duplicate flags", async flag => {
  const { code, out, err } = await cli(["ops", "config-update", "--" + flag, fixtureValue, "--" + flag, "-"]);
  expect(code).toBe(1);
  expect(err).toContain("--secrets-stdin");
  expect(out + err).not.toContain(fixtureValue);
  expect(requests).toHaveLength(0);
});

it("reads known ops JSON keys, applies public flags, and supports one raw value", async () => {
  expect((await cli(["ops", "config-update", "--secrets-stdin", "--feishu-enabled", "true"],
    JSON.stringify({ feishuSigningSecret: fixtureValue, feishuWebhookUrl: null }))).code).toBe(0);
  expect((await cli(["ops", "config-update", "--sentry-token", "-"], fixtureValue + "\r\n")).code).toBe(0);
  expect(requests).toEqual([
    { route: "/api/capabilities/ops_config_update/invoke", input: { feishuEnabled: true, feishuSigningSecret: fixtureValue, feishuWebhookUrl: null } },
    { route: "/api/capabilities/ops_config_update/invoke", input: { sentryToken: fixtureValue } },
  ]);
});

it.each(["create", "update", "probe"])("mcp %s rejects argv credentials and accepts an stdin patch", async action => {
  const args = ["mcp", action, ...(action === "update" ? ["fixture-id"] : ["--name", "fixture"])];
  const denied = await cli([...args, "--transport", JSON.stringify({ ...httpTransport, headers: { Authorization: fixtureValue } })]);
  expect(denied).toMatchObject({ code: 1, err: expect.stringContaining("--credentials-stdin") });
  expect(denied.err).not.toContain(fixtureValue);
  expect(requests).toHaveLength(0);
  const transport = action === "probe" ? { type: "stdio", command: "fixture", env: { PUBLIC: "" } }
    : { ...httpTransport, headers: { Empty: "" } };
  const patch = action === "probe" ? { env: { ENV_VALUE: fixtureValue } } : { headers: { Authorization: fixtureValue } };
  expect((await cli([...args, "--transport", JSON.stringify(transport), "--credentials-stdin"], JSON.stringify(patch))).code).toBe(0);
  expect(requests[0]).toMatchObject({ route: "/api/capabilities/" + action + "_mcp_connection/invoke",
    input: { transport: action === "probe" ? { ...transport, env: { PUBLIC: "", ENV_VALUE: fixtureValue } }
      : { ...httpTransport, headers: { Empty: "", Authorization: fixtureValue } } },
  });
});

it("preserves gateway-update's stdin-only patch", async () => {
  const args = ["mcp", "gateway-update", "fixture"];
  expect((await cli([...args, "--headers", JSON.stringify({ Authorization: fixtureValue })])).err).toContain("--credentials-stdin");
  expect((await cli([...args, "--credentials-stdin"], JSON.stringify({ headers: { Authorization: fixtureValue } }))).code).toBe(0);
  expect(requests).toEqual([{ route: "/api/capabilities/gateway_mcp_update/invoke",
    input: { serviceId: "fixture", headers: { Authorization: fixtureValue } } }]);
});

it("rejects interactive secret stdin without waiting for input", async () => {
  const result = await cli(["ops", "config-update", "--secrets-stdin"], "", true);
  expect(result).toMatchObject({ code: 1, err: expect.stringContaining("请用管道或重定向传入秘密") });
  expect(requests).toHaveLength(0);
});

it("requires an explicit stdin marker for raw revoke tokens and preserves ID revocation", async () => {
  const denied = await cli(["tokens", "revoke", "--token", fixtureValue]);
  expect(denied).toMatchObject({ code: 1, err: expect.stringContaining("--token -") });
  expect(denied.err).not.toContain(fixtureValue);
  expect((await cli(["tokens", "revoke", "--token", "-"], fixtureValue + "\n")).code).toBe(0);
  expect((await cli(["tokens", "revoke", "--token-id", "fixture-id"])).code).toBe(0);
  expect(requests.map(r => r.input)).toEqual([{ token: fixtureValue }, { tokenId: "fixture-id" }]);
});

it.each([
  ["ops", "config-update", "--secrets-stdin"],
  ["ops", "config-update", "--sentry-token", "-"],
  ["mcp", "probe", "--transport", JSON.stringify(httpTransport), "--credentials-stdin"],
  ["tokens", "revoke", "--token", "-"],
])("rejects inputs larger than 1 MiB (%j %j)", async (...args) => {
  const result = await cli(args, "界".repeat(350000));
  expect(result).toMatchObject({ code: 1, err: expect.stringContaining("1 MiB") });
  expect(requests).toHaveLength(0);
});

it("rejects malformed or unknown secret JSON, ambiguous stdin, and generic secret argv", async () => {
  for (const input of ["{" + fixtureValue, JSON.stringify({ unexpected: fixtureValue })]) {
    const result = await cli(["ops", "config-update", "--secrets-stdin"], input);
    expect(result).toMatchObject({ code: 1, err: expect.stringContaining("unsupported fields") });
    expect(result.err).not.toContain(fixtureValue);
  }
  expect((await cli(["ops", "config-update", "--secrets-stdin", "--sentry-token", "-"])).err).toContain("not both");
  expect((await cli(["cap", "invoke", "revoke_token", "--input", JSON.stringify({ token: fixtureValue })])).err).toContain("stdin");
  expect((await cli(["cmd", "invoke", "invoke_capability", "--input", JSON.stringify({ id: "revoke_token", input: { token: fixtureValue } })])).err).toContain("stdin");
  expect(requests).toHaveLength(0);
});
