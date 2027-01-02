import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { describe, expect, it, onTestFinished } from "vitest";
import { classifyToolForCodeMode } from "../src/shared/contracts/synHubCodeMode";
import { authorizeToolCall } from "../src/shared/contracts/synHubAuthz";
import { RemoteKernelClient } from "../src/shared/remoteClient";
import { computeActionSchemaDigest } from "../src/kernel/toolboxActionRunner";
import { resolveToolboxRemoteNode } from "../src/kernel/toolboxRemoteForward";
import { resolveDoctorTarget } from "../src/cli/workbench";
import { fetchRemoteNodeCatalog } from "../src/kernel/capabilityCatalogRemote";
import { buildCapabilityCatalog } from "../src/kernel/capabilityCatalog";
import { executeMcpHubRpc, type McpHubRpcHost } from "../src/account-gateway/mcpHubRpc";
import { SynHubLocalBridge } from "../src/account-gateway/synHubLocalBridge";
import { SynHubUsageStore } from "../src/account-gateway/synHubUsageStore";
import { resolveSynHubCodeModeLimits } from "../src/shared/contracts/synHubCodeMode";
import { commitUnifiedConfig, readCommittedUnifiedConfig } from "../src/infra/config/unifiedConfigStore";
import { createDefaultUnifiedConfigDomains } from "../src/shared/contracts/unifiedConfig";
import { fixture } from "./kernelFixture";

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function startHttpServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, bodyText: string) => void | Promise<void>,
) {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      void Promise.resolve(handler(req, res, Buffer.concat(chunks).toString("utf8")));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const close = () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); });
  onTestFinished(close);
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close };
}

describe("v0.3.28 W3 R1 Astra Max blocking regressions (B1-B7)", () => {
  it("B1+B2: 428 gavel freezes parameter order/argv, rejects swapped positional params, and marks failed execution as failed (never succeeded)", async () => {
    const dir = tempDir("w3-r1-b1b2-");
    const script = path.join(dir, "ordered.mjs");
    const runLog = path.join(dir, "runs.txt");
    fs.writeFileSync(
      script,
      `#!/usr/bin/env node\nimport fs from "node:fs";\nfs.appendFileSync(${JSON.stringify(runLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");\nif (process.argv.includes("--fail")) { process.stdout.write(JSON.stringify({ ok: false, status: "DRAFT_CLICKED_UNVERIFIED" }) + "\\n"); process.exit(31); }\nprocess.stdout.write(JSON.stringify({ ok: true, argv: process.argv.slice(2) }) + "\\n");\n`,
      { mode: 0o755 },
    );
    fs.chmodSync(script, 0o755);

    const schemaAB = {
      version: 1 as const,
      program: script,
      actions: {
        copy: {
          permission: "gavel" as const,
          gavelCategory: "architecture_or_service_switch" as const,
          params: {
            src: { type: "string" as const, required: true, positional: true },
            dst: { type: "string" as const, required: true, positional: true },
          },
        },
        failDraft: {
          permission: "gavel" as const,
          gavelCategory: "architecture_or_service_switch" as const,
          fixedArgs: ["--fail"],
        },
      },
    };
    const schemaBA = {
      ...schemaAB,
      actions: {
        ...schemaAB.actions,
        copy: {
          ...schemaAB.actions.copy,
          params: {
            dst: { type: "string" as const, required: true, positional: true },
            src: { type: "string" as const, required: true, positional: true },
          },
        },
      },
    };
    expect(computeActionSchemaDigest(schemaAB)).not.toBe(computeActionSchemaDigest(schemaBA));

    const f = await fixture();
    const tool = await f.client.createTool({
      name: "ordered-copy",
      kind: "oneshot",
      command: `${script}`,
      cwd: dir,
      actionSchema: schemaAB,
    });

    // Request gavel ticket under [src, dst] order, then swap param declaration order -> confirm must fail with GAVEL_PAYLOAD_TAMPERED and 0 executions
    let ticketId = "";
    try {
      await f.client.invokeCapability("run_tool", { toolId: tool.toolId, action: "copy", args: { src: "A", dst: "B" } });
    } catch (err: any) {
      expect(err.status).toBe(428);
      ticketId = err.ticket.id;
    }
    expect(ticketId).toBeTruthy();
    await f.client.updateTool(tool.toolId, { actionSchema: schemaBA });
    const tampered = await f.client.confirmGavelTicket(ticketId, { autoExecute: true, sync: true }, { desktopUiAuthorized: true });
    expect(tampered.execution?.status).toBe("failed");
    expect(tampered.execution?.errorCode).toBe("GAVEL_PAYLOAD_TAMPERED");
    expect(fs.existsSync(runLog)).toBe(false);

    // B2: Non-zero exit (31) / execution.ok=false MUST be recorded as failed in gavel execution receipt
    let failTicketId = "";
    try {
      await f.client.invokeCapability("run_tool", { toolId: tool.toolId, action: "failDraft" });
    } catch (err: any) {
      expect(err.status).toBe(428);
      failTicketId = err.ticket.id;
    }
    const failConfirm = await f.client.confirmGavelTicket(failTicketId, { autoExecute: true, sync: true }, { desktopUiAuthorized: true });
    expect(failConfirm.execution?.status).toBe("failed");
    expect(failConfirm.execution?.error).toContain("DRAFT_CLICKED_UNVERIFIED");
  });

  it("B2+B5: Hub preserves 428 ticket metadata, enforces authorizeToolCall on dynamic toolbox cards, and hard-blocks run_tool from execute_code even with write exceptions", async () => {
    const dir = tempDir("w3-r1-b2b5-");
    const script = path.join(dir, "ok.mjs");
    fs.writeFileSync(script, "#!/usr/bin/env node\nconsole.log(JSON.stringify({ok:true}));\n", { mode: 0o755 });
    fs.chmodSync(script, 0o755);

    const f = await fixture();
    const tool = await f.client.createTool({
      name: "发片 · media-pub",
      kind: "oneshot",
      command: script,
      cwd: dir,
      aliases: ["media-pub"],
      actionSchema: {
        version: 1,
        program: script,
        actions: {
          draft: {
            permission: "gavel",
            gavelCategory: "architecture_or_service_switch",
            params: { job: { type: "string", required: true, flag: "--job" } },
          },
        },
      },
    });

    // B5: Even with codeModeWriteExceptions, run_tool / start_tool / toolbox.run / toolbox.start are single-step only
    for (const bare of ["run_tool", "start_tool", "toolbox.run", "toolbox.start"]) {
      const cm = classifyToolForCodeMode({ serviceId: "syn-local", bareToolName: bare, serviceAllowWrite: true, mutating: true });
      expect(cm.admitted).toBe(false);
      const exDecision = authorizeToolCall(
        {
          caller: { role: "main" },
          serviceAllowWrite: true,
          toolInfo: { annotations: { readOnlyHint: false }, mutating: true },
          codeModeWriteExceptions: ["syn-local", `syn-local__${bare}`],
        },
        "syn-local",
        bare,
        "execute_code",
      );
      expect(exDecision.allowed).toBe(false);
      expect(exDecision.code).toBe("CODEMODE_WRITE_NOT_ALLOWED");
    }

    const bridge = new SynHubLocalBridge({ kernelBaseUrl: f.url, kernelAuthToken: f.client["token"] });
    const hubHost: McpHubRpcHost = {
      entries: new Map(),
      vault: { redact: (s: string) => s } as any,
      listBudgetMs: 1500,
      temporaryGuards: new Map(),
      listing: new Map(),
      usageStore: new SynHubUsageStore(),
      localBridge: bridge,
      codeModeClient: { execute: async () => ({ ok: false, reason: "unused", message: "unused" }) } as any,
      isClosed: () => false,
      isProbing: () => false,
      setProbing: () => {},
      getListRevision: () => 1,
      getListCache: () => undefined,
      setListCache: () => {},
      invalidate: () => {},
      buildGuard: () => {},
      needsAuth: () => false,
      connections: () => [],
      getCodeModeLimits: () => resolveSynHubCodeModeLimits(),
      ensureServiceReadyForCall: async () => {},
    };

    // Room caller MUST see allowed=false on mutating dynamic toolbox card (not entry.available=true)
    const findRoom = await executeMcpHubRpc(
      hubHost,
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "find_tools", arguments: { query: "media-pub" } } },
      { role: "room" },
    );
    const roomPayload = JSON.parse((findRoom as any).result.content[0].text);
    const tbCard = roomPayload.tools.find((t: any) => t.entryType === "toolbox" && t.toolId === tool.toolId);
    expect(tbCard).toBeDefined();
    expect(tbCard.allowed).toBe(false);
    expect(tbCard.parameters?.actions?.draft?.required).toEqual(["job"]);

    // Hub single-step call_tool on 428 preserves ticket.id + status=428 + targetNode
    const call428 = await executeMcpHubRpc(
      hubHost,
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "call_tool", arguments: { name: "syn-local__run_tool", arguments: { toolId: tool.toolId, action: "draft", args: { job: "028" } } } } },
      { role: "main" },
    );
    expect((call428 as any).result.isError).toBe(true);
    const errObj = JSON.parse((call428 as any).result.content[0].text);
    expect(errObj.status).toBe(428);
    expect(errObj.ticket?.id).toBeTruthy();

    // B5 (R2): Owning kernel rejects mutating run_tool when forwarded caller/origin is room even without x-syn-caller-role header
    const roomRes = await fetch(`${f.url}/api/capabilities/run_tool/invoke`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${f.client["token"]}`,
        "x-syn-forwarded-caller": "room",
      },
      body: JSON.stringify({ input: { toolId: tool.toolId, action: "draft", args: { job: "028" } } }),
    });
    expect(roomRes.status).toBe(403);
    expect(await roomRes.text()).toContain("只读讨论组");
  });

  it("B3+B4+B6: actionSchema install review blocks dangerous program on update, peer nodeId wins over local label collision, RemoteKernelClient rejects legacy peer args, and remote sub-query forwards skipExternalMcp=true", async () => {
    const dir = tempDir("w3-r1-b3b4b6-");
    const f = await fixture();
    const safe = await f.client.createTool({ name: "safe", kind: "oneshot", command: "echo ok", cwd: dir });
    // B3: Updating actionSchema to dangerous command without changing command/cwd MUST re-run install review and reject 403
    await expect(
      f.client.updateTool(safe.toolId, {
        actionSchema: { version: 1, program: "rm", actions: { nuke: { fixedArgs: ["-rf", "/"] } } },
      }),
    ).rejects.toMatchObject({ status: 403 });

    // B4: Remote nodeId matching local displayName must still resolve to the remote node, NEVER local
    const resolved = resolveToolboxRemoteNode(
      {
        machine: { machineId: "mach-local", displayName: "mac-studio", hostname: "mac-studio", osKind: "mac" },
        nodeConfigs: () => [
          { nodeId: "local-1", label: "mac-studio", baseUrl: "http://127.0.0.1:18940", token: "t1", isLocal: true },
          { nodeId: "mac-studio", label: "Remote Studio", baseUrl: "http://10.0.0.2:18940", token: "t2", isLocal: false },
        ],
        nodeStatus: async () => ({ localNodeId: "local-1", source: "live", cachedAt: undefined, nodes: [] }),
        lastNodeStatus: [],
      },
      { targetNode: "mac-studio" },
    );
    expect(resolved?.nodeId).toBe("mac-studio");
    expect(resolved?.isLocal).toBe(false);

    // B4 (R2): CLI resolveDoctorTarget prioritizes exact remote nodeId over local display label collision (live /api/nodes/configs)
    const cliDir = tempDir("w3-r2-cli-nodes-");
    const liveNodesServer = await startHttpServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/nodes/configs") {
        res.end(
          JSON.stringify([
            { nodeId: "local-wsl", label: "mac-studio", baseUrl: "http://127.0.0.1:18940", token: "", isLocal: true },
            { nodeId: "mac-studio", label: "Remote Studio", baseUrl: "http://10.0.0.2:18940", token: "rem-tok", isLocal: false },
          ]),
        );
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: "not found" }));
    });
    const cliTarget = await resolveDoctorTarget({ dataDir: cliDir, url: liveNodesServer.baseUrl }, "mac-studio");
    expect(cliTarget.local).toBe(false);
    expect(cliTarget.nodeId).toBe("mac-studio");
    expect(cliTarget.url).toBe("http://10.0.0.2:18940");

    // B4+B6: RemoteKernelClient.runTool / invokeCapability / invokeCommand reject legacy peer args before POST
    const seenUrls: string[] = [];
    const fHealth = await f.client.health();
    const peer = await startHttpServer((req, res) => {
      seenUrls.push(req.url ?? "");
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/health") {
        res.end(JSON.stringify({ ...fHealth, version: "0.3.26", machine: { ...fHealth.machine, machineId: "peer-old", hostname: "old", displayName: "old" } }));
        return;
      }
      if (req.url === "/api/capabilities") {
        res.end(JSON.stringify([{ id: "run_tool", moduleId: "toolbox", title: "run_tool", description: "old", inputSchema: { type: "object", properties: { toolId: { type: "string" } } }, permission: "normal", mutating: true }]));
        return;
      }
      if (req.url?.startsWith("/api/capabilities/catalog")) {
        res.end(JSON.stringify({ generatedAt: new Date().toISOString(), localNodeId: "p1", localMachine: "old", items: [], summary: { total: 0, availableCount: 0, mutatingCount: 0, byKind: {}, byMachine: {} } }));
        return;
      }
      res.statusCode = 500;
      res.end(JSON.stringify({ error: "must not POST /run on legacy peer" }));
    });
    const peerClient = new RemoteKernelClient(peer.baseUrl, { token: "tok" });
    await expect(peerClient.runTool("t1", { action: "preflight", args: { job: "028" } })).rejects.toMatchObject({
      status: 409,
      code: "REMOTE_TOOL_ARGS_UNSUPPORTED",
    });
    await expect(peerClient.invokeCapability("run_tool", { toolId: "t1", action: "preflight", args: { job: "028" } })).rejects.toMatchObject({
      status: 409,
      code: "REMOTE_TOOL_ARGS_UNSUPPORTED",
    });
    await expect(peerClient.invokeCommand({ commandId: "toolbox.run", input: { toolId: "t1", action: "preflight", args: { job: "028" } } })).rejects.toMatchObject({
      status: 409,
      code: "REMOTE_TOOL_ARGS_UNSUPPORTED",
    });
    expect(seenUrls.some((u) => u.includes("/tools/t1/run") || u.includes("/invoke"))).toBe(false);

    await fetchRemoteNodeCatalog({
      nodeId: "p1",
      fallbackMachine: "old",
      localMachineId: "mach-local",
      skipExternalMcp: true,
      client: peerClient,
      signal: AbortSignal.timeout(5000),
    });
    const catalogUrl = seenUrls.find((u) => u.startsWith("/api/capabilities/catalog")) ?? "";
    expect(catalogUrl).toContain("includeRemoteNodes=false");
    expect(catalogUrl).toContain("skipExternalMcp=true");

    // NB3 (R2): Global skill scan failure keeps incomplete=true even after merging a healthy remote peer
    const cat = await buildCapabilityCatalog(
      {
        localNodeId: "l1",
        localMachine: "wsl",
        nodes: [{ nodeId: "p1", label: "mac", online: true, reachable: true }],
        listCapabilities: () => [],
        listGlobalSkills: () => { throw new Error("disk unreadable"); },
        fetchRemoteCatalog: async () => ({
          status: { nodeId: "p1", complete: true },
          items: [],
          warnings: [],
        }),
      },
      { includeRemoteNodes: true },
    );
    expect(cat.incomplete).toBe(true);
    expect(cat.warnings?.some((w) => w.includes("Skill"))).toBe(true);
  });

  it("B7: ordinary aliased tool without sharedFactId does NOT mutate unified config; explicit sharedFactId syncs cleanly", async () => {
    const f = await fixture();
    const projDir = tempDir("w3-r1-b7-proj-");
    fs.mkdirSync(path.join(projDir, "docs/harness"), { recursive: true });
    const planPath = path.join(projDir, "docs/harness/plan.md");
    fs.writeFileSync(planPath, "# Plan\n<!-- syn-deps: shared-pub -->\nHandwritten note.\n", "utf8");
    await f.client.createProject({ name: "DepProj", cwd: projDir });

    const machineId = (await f.client.health()).machine.machineId;
    commitUnifiedConfig(f.dataDir, {
      machineId,
      primaryWriterMachineId: machineId,
      primaryWriterOnline: true,
      callerRole: "main",
      input: { baseRev: 0, domains: createDefaultUnifiedConfigDomains(), summary: "init" },
    });
    const revBefore = readCommittedUnifiedConfig(f.dataDir).current!.currentRev;

    // Ordinary tool with aliases only -> must NOT bump unified config rev
    await f.client.createTool({ name: "ordinary-helper", kind: "oneshot", command: "echo hi", cwd: projDir, aliases: ["helper"] });
    expect(readCommittedUnifiedConfig(f.dataDir).current!.currentRev).toBe(revBefore);

    // Explicitly approved shared tool with sharedFactId -> bumps rev and syncs dependent project
    const shared = await f.client.createTool({
      name: "shared-pub-v1",
      kind: "oneshot",
      command: "echo pub",
      cwd: projDir,
      sharedFactId: "shared-pub",
      aliases: ["pub"],
    });
    expect(shared.sharedFactSync?.synced).toBe(true);
    expect(readCommittedUnifiedConfig(f.dataDir).current!.currentRev).toBeGreaterThan(revBefore);
    expect(fs.readFileSync(planPath, "utf8")).toContain("shared-pub-v1");
    expect(fs.readFileSync(planPath, "utf8")).toContain("Handwritten note.");

    // B7 (R2): Clearing sharedFactId (null) triggers remove sync (instead of silently restoring old sharedFactId)
    const cleared = await f.client.updateTool(shared.toolId, { sharedFactId: null });
    expect(cleared.sharedFactId ?? null).toBeNull();
    expect(cleared.sharedFactSync?.synced).toBe(true);
    expect(readCommittedUnifiedConfig(f.dataDir).domains["runtime-and-automation"].sharedFacts.some((sf) => sf.id === "shared-pub")).toBe(false);
    expect(fs.readFileSync(planPath, "utf8")).not.toContain("shared-pub-v1");
    expect(fs.readFileSync(planPath, "utf8")).toContain("Handwritten note.");

    // B7 (R2): Offline primary writer surfaces sharedFactSync.synced=false + reason instead of silent swallow
    const currentFile = path.join(f.dataDir, "modules", "config", "CURRENT.json");
    const currentMeta = JSON.parse(fs.readFileSync(currentFile, "utf8"));
    currentMeta.primaryWriterMachineId = "remote-offline-primary";
    fs.writeFileSync(currentFile, JSON.stringify(currentMeta, null, 2), "utf8");
    const offlineCreated = await f.client.createTool({
      name: "shared-offline-test",
      kind: "oneshot",
      command: "echo off",
      cwd: projDir,
      sharedFactId: "shared-offline",
    });
    expect(offlineCreated.sharedFactSync?.synced).toBe(false);
    expect(offlineCreated.sharedFactSync?.reason).toContain("primary_writer_offline");
    await f.client.deleteTool(shared.toolId);
    await f.client.deleteTool(offlineCreated.toolId);
  });
});
