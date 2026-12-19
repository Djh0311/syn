import { describe, expect, it, vi } from "vitest";
import { ModuleHost } from "../src/kernel/moduleHost";
import { OperationFailure } from "../src/kernel/modules/domain";
import settingsMcp from "../src/kernel/modules/settingsMcp";
import { httpError } from "../src/kernel/db";
import { McpOAuthManager, matchesProtectedResource } from "../src/account-gateway/mcpOAuth";
import { McpVault } from "../src/account-gateway/mcpVault";

describe("v0.3.2 Bug 1: MCP per-service fault isolation & RFC 9728 resource matching", () => {
  it("isolates repeated external MCP 500/502/503/504/timeout/network failures without tripping settingsMcp to degraded", async () => {
    const host = new ModuleHost<any>({});
    let brokenError: unknown = Object.assign(new Error("Gateway request failed"), {
      status: 500,
      statusCode: 500,
    });
    const ctx: any = {
      definitions: [],
      bus: { emit: vi.fn() },
      publishGatewayMcp: vi.fn(),
      settings: {
        read: () => ({ theme: "dark" }),
      },
      listGatewayConnections: async () => [
        { id: "healthy-svc", name: "Healthy", transport: "http", url: "https://healthy.example/mcp", enabled: true },
      ],
      mcp: {
        list: () => [],
        probeMcpConnection: async (candidate: { name?: string }) => {
          if (candidate.name === "broken-probe") {
            throw Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:9"), { code: "ECONNREFUSED" });
          }
          if (candidate.name === "bad-url") {
            throw httpError(400, "Invalid MCP URL");
          }
          return { ok: true, reachable: true };
        },
      },
      control: {
        getMcpHubUrl: () => "http://127.0.0.1:3450/mcp/hub",
        startMcpOAuth: async (serviceId: string) => {
          if (serviceId === "broken-svc") throw brokenError;
          return {
            serviceId,
            state: "st-1",
            authUrl: "https://auth.healthy.example/authorize?client_id=c1",
            redirectUri: "http://127.0.0.1:3450/oauth/callback",
            expiresAt: Date.now() + 60_000,
          };
        },
        probeMcpService: async (serviceId: string) => {
          if (serviceId === "broken-svc") throw brokenError;
          return { id: serviceId, status: "connected", toolCount: 4 };
        },
        getMcpOAuthStatus: async (serviceId: string) => {
          if (serviceId === "broken-svc") throw brokenError;
          return { id: serviceId, authenticated: true };
        },
      },
    };

    host.register(settingsMcp);
    await host.initAll(ctx);

    const stateOf = () => host.listModuleStates().find((m) => m.id === "settingsMcp");
    const callRoute = (method: string, section: string, body: Record<string, unknown>) =>
      host.dispatchRoute({
        method,
        path: "/api/" + section,
        body: { section, method, data: {}, ...body },
      });

    const timeoutErr = Object.assign(new Error("The operation was aborted due to timeout"), {
      name: "TimeoutError",
    });
    const fetchFailedErr = Object.assign(new TypeError("fetch failed"), {
      cause: { code: "ECONNREFUSED" },
    });

    const failureCases: Array<{ label: string; err: unknown; expectedStatus: number; expectedMsg: string }> = [
      {
        label: "gateway 500 (real Mac incident)",
        err: Object.assign(new Error("Gateway request failed"), { status: 500, statusCode: 500 }),
        expectedStatus: 500,
        expectedMsg: "Gateway request failed",
      },
      {
        label: "gateway 502 bad gateway",
        err: Object.assign(new Error("Upstream MCP returned 502"), { status: 502, statusCode: 502 }),
        expectedStatus: 502,
        expectedMsg: "Upstream MCP returned 502",
      },
      {
        label: "gateway 503 service unavailable #1",
        err: Object.assign(new Error("Upstream 503"), { status: 503, statusCode: 503 }),
        expectedStatus: 503,
        expectedMsg: "Upstream 503",
      },
      {
        label: "gateway 503 service unavailable #2",
        err: Object.assign(new Error("Upstream 503"), { status: 503, statusCode: 503 }),
        expectedStatus: 503,
        expectedMsg: "Upstream 503",
      },
      {
        label: "gateway 503 service unavailable #3",
        err: Object.assign(new Error("Upstream 503"), { status: 503, statusCode: 503 }),
        expectedStatus: 503,
        expectedMsg: "Upstream 503",
      },
      {
        label: "gateway 503 service unavailable #4",
        err: Object.assign(new Error("Upstream 503"), { status: 503, statusCode: 503 }),
        expectedStatus: 503,
        expectedMsg: "Upstream 503",
      },
      {
        label: "gateway 504 timeout",
        err: Object.assign(new Error("Upstream 504"), { status: 504, statusCode: 504 }),
        expectedStatus: 504,
        expectedMsg: "Upstream 504",
      },
      {
        label: "AbortSignal TimeoutError",
        err: timeoutErr,
        expectedStatus: 504,
        expectedMsg: "timeout",
      },
      {
        label: "unclassified fetch failed",
        err: fetchFailedErr,
        expectedStatus: 502,
        expectedMsg: "fetch failed",
      },
      {
        label: "bare Error('Gateway request failed') without status",
        err: new Error("Gateway request failed"),
        expectedStatus: 502,
        expectedMsg: "Gateway request failed",
      },
    ];

    for (const c of failureCases) {
      brokenError = c.err;
      const res = await callRoute("POST", "mcp", {
        id: "gateway",
        action: "broken-svc",
        sub: "oauth-start",
        data: {},
      });
      expect(res, c.label).toBeInstanceOf(OperationFailure);
      const inner = (res as OperationFailure).error as Error & { status?: number; statusCode?: number };
      expect(inner.statusCode ?? inner.status, c.label).toBe(c.expectedStatus);
      expect(inner.message, c.label).toContain(c.expectedMsg);
      expect(stateOf(), c.label).toMatchObject({ status: "healthy", faultCount: 0 });
    }

    // Probe route failure on a single external MCP connection is also isolated; 400 remains 400
    const probeFail = await callRoute("POST", "mcp", {
      id: "connections",
      action: "probe",
      data: { name: "broken-probe" },
    });
    expect(probeFail).toBeInstanceOf(OperationFailure);
    const probeErr = (probeFail as OperationFailure).error as Error & { status?: number; statusCode?: number };
    expect(probeErr.statusCode ?? probeErr.status).toBe(502);
    expect(stateOf()).toMatchObject({ status: "healthy", faultCount: 0 });

    await expect(
      callRoute("POST", "mcp", {
        id: "connections",
        action: "probe",
        data: { name: "bad-url" },
      }),
    ).rejects.toMatchObject({ status: 400 });
    expect(stateOf()).toMatchObject({ status: "healthy", faultCount: 0 });

    // Other healthy MCP services and settings continue working without interruption
    const healthyOAuth = await callRoute("POST", "mcp", {
      id: "gateway",
      action: "healthy-svc",
      sub: "oauth-start",
      data: {},
    });
    expect(healthyOAuth).toMatchObject({
      serviceId: "healthy-svc",
      authUrl: "https://auth.healthy.example/authorize?client_id=c1",
    });

    const healthyProbe = await callRoute("POST", "mcp", {
      id: "gateway",
      action: "healthy-svc",
      sub: "probe",
      data: {},
    });
    expect(healthyProbe).toMatchObject({ id: "healthy-svc", status: "connected", toolCount: 4 });

    const connections = await callRoute("GET", "mcp", { id: "connections" });
    expect(Array.isArray(connections)).toBe(true);
    expect(connections).toHaveLength(1);

    const settings = await callRoute("GET", "settings", {});
    expect(settings).toEqual({ theme: "dark" });
    expect(stateOf()).toMatchObject({ status: "healthy", faultCount: 0 });
  });

  it("ModuleHost isolates 502/504/isolateFault errors while preserving circuit breaking for internal module crashes", async () => {
    const host = new ModuleHost<void>({});
    host.register({ id: "proxy", name: "proxy", init() {} });
    host.register({ id: "internal", name: "internal", init() {} });
    await host.initAll();

    // Repeated 502/504 and isolateFault errors never trip the module
    for (let i = 0; i < 5; i++) {
      await expect(
        host.runGuarded("proxy", () => {
          throw httpError(502, "upstream 502");
        }),
      ).rejects.toMatchObject({ status: 502, message: "upstream 502" });
      await expect(
        host.runGuarded("proxy", () => {
          throw httpError(504, "upstream 504");
        }),
      ).rejects.toMatchObject({ status: 504, message: "upstream 504" });
      await expect(
        host.runGuarded("proxy", () => {
          throw Object.assign(httpError(500, "isolated upstream 500"), { isolateFault: true });
        }),
      ).rejects.toMatchObject({ status: 500, message: "isolated upstream 500" });
    }
    expect(host.listModuleStates().find((m) => m.id === "proxy")).toMatchObject({
      status: "healthy",
      faultCount: 0,
    });

    // Genuine internal crash still trips module to degraded
    await expect(
      host.runGuarded("internal", () => {
        throw new Error("internal kernel crash");
      }),
    ).rejects.toMatchObject({ statusCode: 503, message: "Module degraded" });
    expect(host.listModuleStates().find((m) => m.id === "internal")).toMatchObject({
      status: "degraded",
      faultCount: 1,
    });
  });

  it("matchesProtectedResource follows RFC 9728 exact + same-origin parent prefix with strict segment boundary checks", () => {
    // Exact matches (with trailing slash / default port / host casing)
    expect(matchesProtectedResource("https://mcp.textexpander.com/mcp", "https://mcp.textexpander.com/mcp")).toBe(true);
    expect(matchesProtectedResource("https://mcp.textexpander.com/mcp/", "https://mcp.textexpander.com/mcp")).toBe(true);
    expect(matchesProtectedResource("https://MCP.TEXTEXPANDER.COM:443/mcp", "https://mcp.textexpander.com/mcp")).toBe(true);

    // TextExpander root resource matches /mcp and deeper subpaths
    expect(matchesProtectedResource("https://mcp.textexpander.com", "https://mcp.textexpander.com/mcp")).toBe(true);
    expect(matchesProtectedResource("https://mcp.textexpander.com/", "https://mcp.textexpander.com/mcp")).toBe(true);
    expect(matchesProtectedResource("https://mcp.textexpander.com", "https://mcp.textexpander.com/v1/mcp")).toBe(true);

    // Nested parent path prefix with segment boundary
    expect(matchesProtectedResource("https://mcp.example.com/api", "https://mcp.example.com/api/mcp")).toBe(true);
    expect(matchesProtectedResource("https://mcp.example.com/api/", "https://mcp.example.com/api/v1/mcp")).toBe(true);

    // Reject segment boundary bypasses
    expect(matchesProtectedResource("https://mcp.example.com/api", "https://mcp.example.com/apiv2")).toBe(false);
    expect(matchesProtectedResource("https://mcp.example.com/api", "https://mcp.example.com/api-v2/mcp")).toBe(false);

    // Reject sibling paths and more-specific child resource
    expect(matchesProtectedResource("https://mcp.textexpander.com/other", "https://mcp.textexpander.com/mcp")).toBe(false);
    expect(matchesProtectedResource("https://mcp.textexpander.com/mcp/v2", "https://mcp.textexpander.com/mcp")).toBe(false);

    // Reject cross-origin, scheme mismatch, port mismatch, and mismatched query
    expect(matchesProtectedResource("https://evil.com", "https://mcp.textexpander.com/mcp")).toBe(false);
    expect(matchesProtectedResource("https://evil.com/mcp", "https://mcp.textexpander.com/mcp")).toBe(false);
    expect(matchesProtectedResource("http://127.0.0.1:8080", "https://127.0.0.1:8080/mcp")).toBe(false);
    expect(matchesProtectedResource("https://mcp.textexpander.com:8443", "https://mcp.textexpander.com/mcp")).toBe(false);
    expect(matchesProtectedResource("https://mcp.textexpander.com?x=1", "https://mcp.textexpander.com/mcp")).toBe(false);
  });

  it("McpOAuthManager discovery accepts TextExpander root resource and nested prefix while rejecting boundary/sibling/cross-origin mismatches", async () => {
    function makeFetcher(metaResource: string, issuer = "https://auth.textexpander.com") {
      return vi.fn<typeof fetch>(async (input, init) => {
        const url = String(input);
        if (url.endsWith("/.well-known/oauth-protected-resource")) {
          return Response.json({
            resource: metaResource,
            authorization_servers: [issuer],
            scopes_supported: ["mcp:read"],
          });
        }
        if (url === `${issuer}/.well-known/oauth-authorization-server`) {
          return Response.json({
            issuer,
            authorization_endpoint: `${issuer}/authorize`,
            token_endpoint: `${issuer}/token`,
            registration_endpoint: `${issuer}/register`,
            token_endpoint_auth_methods_supported: ["none"],
          });
        }
        if (url === `${issuer}/register` && init?.method === "POST") {
          return Response.json({ client_id: "te-client-1" }, { status: 201 });
        }
        return new Response(null, { status: 404 });
      });
    }

    // 1. TextExpander: root resource "https://mcp.textexpander.com" covers "https://mcp.textexpander.com/mcp"
    const teOAuth = new McpOAuthManager(new McpVault(), makeFetcher("https://mcp.textexpander.com"));
    try {
      const started = await teOAuth.startAuthorization(
        "textexpander",
        "https://mcp.textexpander.com/mcp",
        "http://127.0.0.1:3450/oauth/callback",
      );
      expect(started.authUrl).toContain("https://auth.textexpander.com/authorize?");
      expect(new URL(started.authUrl).searchParams.get("client_id")).toBe("te-client-1");
    } finally {
      teOAuth.close();
    }

    // 2. Nested prefix: "/api" covers "/api/mcp"
    const nestedOAuth = new McpOAuthManager(
      new McpVault(),
      makeFetcher("https://mcp.example.com/api", "https://auth.example.com"),
    );
    try {
      const started = await nestedOAuth.startAuthorization(
        "nested",
        "https://mcp.example.com/api/mcp",
        "http://127.0.0.1:3450/oauth/callback",
      );
      expect(started.authUrl).toContain("https://auth.example.com/authorize?");
    } finally {
      nestedOAuth.close();
    }

    // 3. Reject boundary bypass (/api vs /apiv2), sibling (/other vs /mcp), and cross-origin (evil.com)
    for (const [metaResource, serviceUrl] of [
      ["https://mcp.example.com/api", "https://mcp.example.com/apiv2"],
      ["https://mcp.textexpander.com/other", "https://mcp.textexpander.com/mcp"],
      ["https://evil.com", "https://mcp.textexpander.com/mcp"],
    ] as const) {
      const oauth = new McpOAuthManager(new McpVault(), makeFetcher(metaResource));
      try {
        await expect(
          oauth.startAuthorization("bad", serviceUrl, "http://127.0.0.1:3450/oauth/callback"),
        ).rejects.toThrow("MCP authorization failed");
      } finally {
        oauth.close();
      }
    }
  });
});
