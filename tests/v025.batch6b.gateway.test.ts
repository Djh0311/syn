import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { startGateway } from "../src/account-gateway/server";
import { setAccountRenewalOwner } from "../src/shared/renewalOwnership";

function tmpdir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-b6b-gw-"));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function writeJson(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}

test("F-05 gateway forwards tool turns verbatim and passes through upstream payload rejections", async () => {
  const root = tmpdir();
  const stateDir = path.join(root, "own");
  fs.mkdirSync(path.join(root, "scripts"), { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(root, "scripts/account_strategy.py"), "# Syn selector overrides v1\n");
  writeJson(path.join(root, "providers.json"), { providers: [{ id: "warp" }] });
  writeJson(path.join(root, "unified-catalog.json"), {
    models: [{ id: "passthrough-model", name: "Passthrough", sources: [{ provider: "warp", id: "warp-passthrough-model" }] }],
  });
  setAccountRenewalOwner(root, { provider: "warp", accountId: "passthrough-acct", owner: "syn-gateway" });
  const upstreamBodies: Array<{ messages?: unknown }> = [];
  const gw = await startGateway({
    stateDir,
    dataDir: root,
    configHome: root,
    lennyHome: root,
    port: 0,
    mcpPort: 0,
    getAuth: async () => ({ accountId: "passthrough-acct" }),
    plugins: {
      warp: async () => ({
        auth: {
          loader: async () => ({
            fetch: async (_url: unknown, init?: RequestInit) => {
              const upstreamBody = JSON.parse(String(init?.body ?? "{}"));
              upstreamBodies.push(upstreamBody);
              const rejected =
                upstreamBody.messages === "not-an-array" ||
                (Array.isArray(upstreamBody.messages) && upstreamBody.messages.some((message: { role?: unknown; content?: unknown; tool_calls?: unknown; function_call?: unknown }) =>
                  message?.content === null && !(message?.role === "assistant" && (Array.isArray(message?.tool_calls) || message?.function_call)),
                ));
              if (rejected) {
                return Response.json(
                  { error: { code: "upstream_invalid_payload", message: "UPSTREAM_REJECTED_RAW" } },
                  { status: 422 },
                );
              }
              return Response.json({
                id: "chatcmpl-test",
                object: "chat.completion",
                created: 0,
                model: "warp-passthrough-model",
                choices: [{ index: 0, message: { role: "assistant", content: "done" }, finish_reason: "stop" }],
                usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
              });
            },
          }),
        },
      }),
    },
  });
  onTestFinished(async () => gw.close());
  const post = (messages: unknown[]) => fetch(`http://127.0.0.1:${gw.port}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "passthrough-model", messages }),
  });

  const assistantToolCall = {
    role: "assistant",
    content: null,
    tool_calls: [{ id: "call_1", type: "function", function: { name: "lookup", arguments: "{\"q\":\"x\"}" } }],
  };
  const toolTurnMessages = [
    { role: "user", content: "please use the tool" },
    assistantToolCall,
    { role: "tool", tool_call_id: "call_1", content: "tool result" },
  ];
  const toolTurnRes = await post(toolTurnMessages);
  expect(toolTurnRes.status).toBe(200);
  await toolTurnRes.text();
  expect(upstreamBodies).toHaveLength(1);
  expect(upstreamBodies[0]?.messages).toEqual(toolTurnMessages);

  upstreamBodies.length = 0;
  const assistantFunctionCall = {
    role: "assistant",
    content: null,
    function_call: { name: "lookup", arguments: "{\"q\":\"x\"}" },
  };
  const functionCallMessages = [
    { role: "user", content: "please use the function" },
    assistantFunctionCall,
  ];
  const functionCallRes = await post(functionCallMessages);
  expect(functionCallRes.status).toBe(200);
  await functionCallRes.text();
  expect(upstreamBodies).toHaveLength(1);
  expect(upstreamBodies[0]?.messages).toEqual(functionCallMessages);

  upstreamBodies.length = 0;
  for (const rejectedMessages of [
    [{ role: "user", content: null }],
    [{ role: "assistant", content: null }],
  ]) {
    const rejectedRes = await post(rejectedMessages);
    expect(rejectedRes.status).toBe(422);
    const rejectedPayload = await rejectedRes.json();
    expect(JSON.stringify(rejectedPayload)).toContain("UPSTREAM_REJECTED_RAW");
    expect(JSON.stringify(rejectedPayload)).toContain("upstream");
  }
  expect(upstreamBodies).toHaveLength(2);

  upstreamBodies.length = 0;
  const weirdRes = await fetch(`http://127.0.0.1:${gw.port}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "passthrough-model", messages: "not-an-array", stream: "yes", temperature: "hot" }),
  });
  expect(weirdRes.status).toBe(422);
  expect(JSON.stringify(await weirdRes.json())).toContain("UPSTREAM_REJECTED_RAW");
  expect(upstreamBodies).toHaveLength(1);
  expect(upstreamBodies[0]?.messages).toBe("not-an-array");

  upstreamBodies.length = 0;
  const missingModelRes = await fetch(`http://127.0.0.1:${gw.port}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ messages: [{ role: "user", content: "missing model" }] }),
  });
  expect(missingModelRes.status).toBe(404);
  await missingModelRes.text();
  expect(upstreamBodies).toHaveLength(0);

  for (const oddBody of [
    { model: "passthrough-model", messages: null, stream: 1, max_tokens: "many" },
    { model: "passthrough-model", messages: { role: "user" }, max_completion_tokens: -1 },
  ]) {
    const oddRes = await fetch(`http://127.0.0.1:${gw.port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(oddBody),
    });
    expect([200, 422]).toContain(oddRes.status);
    await oddRes.text();
  }
});
