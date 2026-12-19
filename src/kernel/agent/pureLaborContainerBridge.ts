// This program runs inside the disconnected container. Model traffic is framed
// over the attached process streams, with no network interface on the host.
export const pureLaborContainerBridge = String.raw`
const {createServer} = require("node:http");
const fs = require("node:fs");
const {createInterface} = require("node:readline");
const home = "/state/codex";
fs.mkdirSync("/state/home", {mode: 0o700});
const model = process.env.SYN_LABOR_CODEX_MODEL;
const effort = process.env.SYN_LABOR_CODEX_EFFORT;
fs.mkdirSync(home, {mode: 0o700});
fs.writeFileSync(home + "/config.toml", [
  "model = " + JSON.stringify(model),
  ...(effort ? ["model_reasoning_effort = " + JSON.stringify(effort)] : []),
  'model_provider = "syn"',
  'approval_policy = "never"',
  'sandbox_mode = "danger-full-access"',
  'web_search = "disabled"',
  '[features]',
  'incremental_tools = false',
  'incremental_tools_legacy = false',
  'incremental_tools_legacy_gcp = false',
  '[model_providers.syn]',
  'name = "Syn"',
  'base_url = "http://127.0.0.1:9471/v1"',
  'env_key = "SYN_LABOR_CODEX_LOCAL"',
  'wire_api = "responses"',
  'supports_websockets = false',
  'request_max_retries = 0',
  'stream_max_retries = 0',
  '',
].join("\n"));
const pending = new Map();
const write = value => process.stdout.write(JSON.stringify(value) + "\n");
let nextId = 0;
const server = createServer(async (req, res) => {
  if (req.method !== "POST" || req.url !== "/v1/responses") {
    res.writeHead(404).end();
    return;
  }
  if (pending.size >= 4) {
    res.writeHead(429).end();
    return;
  }
  try {
    let size = 0;
    const chunks = [];
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 16777216) {
        res.writeHead(413).end();
        return;
      }
      chunks.push(chunk);
    }
    const id = ++nextId;
    pending.set(id, res);
    res.on("close", () => {
      if (pending.delete(id)) write({id, cancel: true});
    });
    write({id, body: Buffer.concat(chunks).toString("utf8")});
  } catch {
    if (!res.destroyed) res.writeHead(400).end();
  }
});
const lines = createInterface({input: process.stdin});
lines.on("line", line => {
  const message = JSON.parse(line);
  const res = pending.get(message.id);
  if (!res) return;
  if (message.status) res.writeHead(message.status, message.headers);
  if (message.chunk) res.write(Buffer.from(message.chunk, "base64"));
  if (message.end) {
    pending.delete(message.id);
    res.end();
  }
  if (message.abort) {
    pending.delete(message.id);
    res.destroy();
  }
});
lines.on("close", () => process.exit(0));
server.on("error", () => process.exit(1));
server.listen(9471, "127.0.0.1", () => write({ready: true}));
`;
