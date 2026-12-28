import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GavelGate, digestArgs } from "../src/kernel/gavelGate";
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  LONG_POLL_TIMEOUT_MS,
  isLongRunningRequest,
  resolveRequestTimeoutMs,
} from "../src/shared/remoteClientTimeout";
import { DEFAULT_PROXY_TIMEOUT_MS, proxyTimeoutMs } from "../src/main/proxyTimeout";
import { fixture } from "./kernelFixture";

afterEach(() => {
  vi.unstubAllEnvs();
});

function startMockGatewayMcpServer(opts: { status?: number; body?: string } = {}) {
  const deleteCalls: Array<{
    path: string;
    confirmHeader: string | string[] | undefined;
    storageIdHeader: string | string[] | undefined;
  }> = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/api/mcp/connections") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ connections: [], cachedTools: [] }));
      return;
    }
    if (req.method === "DELETE" && url.pathname.startsWith("/api/mcp/services/")) {
      deleteCalls.push({
        path: url.pathname,
        confirmHeader: req.headers["x-syn-mcp-confirm"],
        storageIdHeader: req.headers["x-syn-storage-id"],
      });
      const status = opts.status ?? 200;
      res.writeHead(status, { "content-type": "application/json" });
      res.end(opts.body ?? JSON.stringify({ ok: status >= 200 && status < 300 }));
      return;
    }
    res.writeHead(404).end();
  });
  return new Promise<{
    origin: string;
    deleteCalls: typeof deleteCalls;
    close: () => Promise<void>;
  }>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") return reject(new Error("Invalid server address"));
      resolve({
        origin: `http://127.0.0.1:${addr.port}`,
        deleteCalls,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

function issueGatewayMcpDeleteTicket(dataDir: string, serviceId: string) {
  const gate = new GavelGate(dataDir);
  return gate.requestTicket({
    capabilityId: "gateway_mcp_service_delete",
    category: "destructive_delete",
    caller: "mcp",
    summary: `删除 MCP 服务 ${serviceId}`,
    args: { serviceId },
    frozenInvocation: {
      kind: "http",
      capabilityId: "gateway_mcp_service_delete",
      args: { serviceId },
      argsDigest: digestArgs({ serviceId }),
      originalCaller: "mcp",
      originalTokenId: "mcp",
      method: "DELETE",
      urlPath: `/api/mcp/${encodeURIComponent(serviceId)}`,
      body: {},
    },
  });
}

describe("v0.3.13 Round 2 Package C: C4 gateway-only MCP deletion & C1 gavel confirm timeout", () => {
  it("C4: gateway_mcp_service_delete targets gateway DELETE and never deletes a local MCP with the same ID", async () => {
    const mockGw = await startMockGatewayMcpServer();
    try {
      vi.stubEnv("SYN_OWN_MCP_URL", mockGw.origin);
      const f = await fixture();
      const storageId = randomUUID();
      const gwDir = path.join(f.dataDir, "account-gateway");
      fs.mkdirSync(gwDir, { recursive: true });
      fs.writeFileSync(path.join(gwDir, "storage-id.json"), JSON.stringify({ storageId }), { mode: 0o600 });

      const localConn = await f.client.createMcpConnection({
        name: "shared-local-mcp",
        transport: { type: "stdio", command: process.execPath, args: ["-e", "0"] },
        enabled: false,
      });
      const sharedId = localConn.id;

      const ticket = issueGatewayMcpDeleteTicket(f.dataDir, sharedId);
      const confirmed = await f.client.confirmGavelTicket(ticket.id, { sync: true });

      expect(confirmed.status).toBe("consumed");
      expect(confirmed.execution?.status).toBe("succeeded");
      expect(mockGw.deleteCalls).toHaveLength(1);
      expect(mockGw.deleteCalls[0]).toEqual({
        path: `/api/mcp/services/${encodeURIComponent(sharedId)}`,
        confirmHeader: "1",
        storageIdHeader: storageId,
      });

      const localAfter = await f.client.listMcpConnectionRecords();
      expect(localAfter.some((c) => c.managedBy === "syn" && c.id === sharedId)).toBe(true);
    } finally {
      await mockGw.close();
    }
  });

  it("C4: gateway_mcp_service_delete fails explicitly when gateway is unreachable or non-2xx and preserves local MCP", async () => {
    // 1. Unreachable gateway
    vi.stubEnv("SYN_OWN_MCP_URL", "http://127.0.0.1:1");
    const fDown = await fixture();
    const localConn1 = await fDown.client.createMcpConnection({
      name: "local-preserved-on-down",
      transport: { type: "stdio", command: process.execPath, args: ["-e", "0"] },
      enabled: false,
    });
    const tDown = issueGatewayMcpDeleteTicket(fDown.dataDir, localConn1.id);
    const resDown = await fDown.client.confirmGavelTicket(tDown.id, { sync: true });

    expect(resDown.status).toBe("consumed");
    expect(resDown.execution?.status).toBe("failed");
    expect(resDown.execution?.error).toBeTruthy();
    const afterDown = await fDown.client.listMcpConnectionRecords();
    expect(afterDown.some((c) => c.managedBy === "syn" && c.id === localConn1.id)).toBe(true);

    // 2. Non-2xx response from gateway
    const mockErrGw = await startMockGatewayMcpServer({ status: 500, body: "gateway storage error" });
    try {
      vi.stubEnv("SYN_OWN_MCP_URL", mockErrGw.origin);
      const fErr = await fixture();
      const localConn2 = await fErr.client.createMcpConnection({
        name: "local-preserved-on-500",
        transport: { type: "stdio", command: process.execPath, args: ["-e", "0"] },
        enabled: false,
      });
      const tErr = issueGatewayMcpDeleteTicket(fErr.dataDir, localConn2.id);
      const resErr = await fErr.client.confirmGavelTicket(tErr.id, { sync: true });

      expect(resErr.status).toBe("consumed");
      expect(resErr.execution?.status).toBe("failed");
      expect(resErr.execution?.error).toContain("gateway storage error");
      expect(mockErrGw.deleteCalls).toHaveLength(1);
      const afterErr = await fErr.client.listMcpConnectionRecords();
      expect(afterErr.some((c) => c.managedBy === "syn" && c.id === localConn2.id)).toBe(true);
    } finally {
      await mockErrGw.close();
    }
  });

  it("C1-Timeout: POST /api/gavel/:id/confirm (auto-execute) uses long-operation timeout >= 660s", () => {
    expect(LONG_POLL_TIMEOUT_MS).toBeGreaterThanOrEqual(660_000);
    expect(resolveRequestTimeoutMs("/api/gavel/t1/confirm", undefined)).toBeGreaterThanOrEqual(660_000);
    expect(resolveRequestTimeoutMs("/api/gavel/t1/confirm", "{}")).toBeGreaterThanOrEqual(660_000);
    expect(
      resolveRequestTimeoutMs("/api/gavel/t1/confirm", JSON.stringify({ autoExecute: true })),
    ).toBeGreaterThanOrEqual(660_000);
    expect(isLongRunningRequest("/api/gavel/t1/confirm", undefined)).toBe(true);
    expect(
      proxyTimeoutMs("POST", "/api/gavel/t1/confirm", JSON.stringify({ autoExecute: true })),
    ).toBeGreaterThanOrEqual(660_000);

    // Explicit autoExecute: false confirm and reject stay on standard timeout
    expect(
      resolveRequestTimeoutMs("/api/gavel/t1/confirm", JSON.stringify({ autoExecute: false })),
    ).toBe(DEFAULT_REQUEST_TIMEOUT_MS);
    expect(isLongRunningRequest("/api/gavel/t1/confirm", JSON.stringify({ autoExecute: false }))).toBe(false);
    expect(
      proxyTimeoutMs("POST", "/api/gavel/t1/confirm", JSON.stringify({ autoExecute: false })),
    ).toBe(DEFAULT_PROXY_TIMEOUT_MS);
    expect(resolveRequestTimeoutMs("/api/gavel/t1/reject", "{}")).toBe(DEFAULT_REQUEST_TIMEOUT_MS);
  });
});
