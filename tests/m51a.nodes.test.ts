import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { expect, test, vi } from "vitest";
import { fixture } from "./kernelFixture";
import { KernelNodesResponse } from "../src/shared/protocol";
import { invoke } from "../src/cli/workbench";
import { getAppVersion } from "../src/shared/serviceUnit";

test("authenticated machine table tracks two kernels, tool output and remote removal", async () => {
  const token = randomUUID(), paired = randomUUID();
  const local = await fixture({ authToken: token }), remote = await fixture({ authToken: paired });
  await remote.restart(() => fs.writeFileSync(path.join(remote.dataDir, "machine.json"), JSON.stringify({
    machineId: "mac", hostname: "test-mac", displayName: "Mac", osKind: "mac",
  })));
  const node = { nodeId: "remote/mac", label: "Mac", isLocal: false, baseUrl: remote.url, token: paired };
  const get = (route: string) => fetch(local.url + route, { headers: { authorization: "Bearer " + token } });
  for (const route of ["/api/nodes", "/api/nodes/configs"])
    expect((await fetch(local.url + route)).status).toBe(401);
  const [self] = await local.client.listNodeConfigs();
  const saved = await local.client.saveNodes([{ ...self, token }, node]);
  const raw = await (await get("/api/nodes")).json();
  const tool = await invoke("list_nodes", {}, "mcp", { dataDir: local.dataDir, url: local.url });
  for (const list of [raw.nodes, saved.nodes, tool]) {
    expect(list).toMatchObject([
      { nodeId: self.nodeId, online: true, version: getAppVersion(), checkedAt: expect.any(String) },
      { nodeId: node.nodeId, online: true, version: getAppVersion(), osKind: "mac", hostname: "test-mac", checkedAt: expect.any(String) },
    ]);
  }
  for (const result of [raw, saved, tool]) {
    const json = JSON.stringify(result);
    expect(!json.includes(token) && !json.includes(paired) && !json.includes('"token"')).toBe(true);
  }
  const file = path.join(local.dataDir, "nodes.json");
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  expect(fs.readFileSync(file, "utf8").includes(token)).toBe(false);
  const configs = await local.client.listNodeConfigs();
  expect(configs[0].token === "" && configs[1].token === paired).toBe(true);
  await remote.dispose();
  expect((await local.client.listNodes()).nodes[1]).toMatchObject({ online: false, version: null });
  await expect(local.client.deleteNode(self.nodeId)).rejects.toMatchObject({ status: 400 });
  expect((await local.client.deleteNode(node.nodeId)).nodes.map(n => n.nodeId)).toEqual([self.nodeId]);
  await expect(local.client.saveNodes([node], { initializeOnly: true })).rejects.toMatchObject({ status: 412 });
});

test("legacy pairings migrate once and invalid URLs cannot replace the table", async () => {
  const local = await fixture(), remote = await fixture();
  const node = { nodeId: "old", label: "Old", token: randomUUID(), baseUrl: remote.url, isLocal: false };
  await local.restart(() => fs.writeFileSync(path.join(local.dataDir, "desktop-nodes.json"), JSON.stringify([node])));
  expect((await local.client.listNodes()).nodes[1]).toMatchObject({ nodeId: "old", online: true });
  const file = path.join(local.dataDir, "nodes.json");
  const saved = fs.readFileSync(file);
  for (const baseUrl of ["file:///invalid", "http://user:password@localhost"]) {
    await expect(local.client.request("/api/nodes", KernelNodesResponse,
      { method: "PUT", body: JSON.stringify({ nodes: [{ ...node, baseUrl }] }) })).rejects.toMatchObject({ status: 400 });
    expect(fs.readFileSync(file).equals(saved)).toBe(true);
  }
  await local.client.deleteNode(node.nodeId);
  await local.restart();
  expect((await local.client.listNodes()).nodes).toHaveLength(1);
});

test("CLI resolves a remote by live label and falls back to sanitized files without a local token", async () => {
  const token = randomUUID(), paired = randomUUID();
  const local = await fixture({ authToken: token }), remote = await fixture({ authToken: paired });
  const node = { nodeId: "remote", label: "Mac", baseUrl: remote.url, token: paired, isLocal: false };
  await local.client.saveNodes([node]);
  const dataDir = path.join(local.root, "cli");
  fs.mkdirSync(dataDir);
  const options = { dataDir, url: local.url };
  const project = await remote.project();
  try {
    vi.stubEnv("SYN_V2_AUTH_TOKEN", token);
    expect(await invoke("get_project", { node: node.label, projectId: project.projectId }, "cli", options))
      .toMatchObject({ projectId: project.projectId });
    vi.stubEnv("SYN_V2_AUTH_TOKEN", "");
    fs.writeFileSync(path.join(dataDir, "desktop-nodes.json"), JSON.stringify([{ ...node, label: "legacy" }]));
    fs.writeFileSync(path.join(dataDir, "nodes.json"), JSON.stringify([node]));
    await expect(invoke("list_nodes", {}, "cli", options)).rejects.toMatchObject({status:401});
    await local.dispose();
    const list = await invoke("list_nodes", {}, "cli", options);
    expect(list).toMatchObject([{ isLocal: true }, { nodeId: node.nodeId, label: node.label }]);
    expect(JSON.stringify(list).includes(paired) || JSON.stringify(list).includes('"token"')).toBe(false);
  } finally { vi.unstubAllEnvs(); }
});

test("desktop has no WSL machine table mirror", () => {
  const source = fs.readFileSync("src/main/main.ts", "utf8");
  expect(source).not.toMatch(/mirrorWslNodes|mirrorQueue|WSL_MIRROR|wsl\.localhost/);
});
