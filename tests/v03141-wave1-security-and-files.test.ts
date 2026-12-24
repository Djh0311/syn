import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { fixture } from "./kernelFixture";
import {
  findNodeStatusByIdentity,
  isLocalNodeRef,
  matchesNodeIdentity,
  resolvePeerNodeByIdentity,
} from "../src/shared/nodeIdentity";
import {
  containsSensitivePathReference,
  isPureLaborExcludedSegment,
  isSensitiveLexicalPath,
  isSensitivePathSegment,
} from "../src/shared/sensitivePaths";
import {
  EXTERNAL_FORBIDDEN_CREATED_BY,
  SpawnSubagentRequest,
  type WorkflowItem,
} from "../src/shared/protocol/core";
import { ResolveFilesResponse } from "../src/shared/fileLinkProtocol";
import { stageTempFileCopy } from "../src/main/fileClipboard";
import { buildSanitizedPureLaborWorkflowPrefix, WorkflowStore } from "../src/kernel/memory/workflows";
import { MarkdownStore } from "../src/kernel/memory/markdownStore";
import { evaluateThreadSensitivity } from "../src/kernel/agent/sensitiveReferenceGuard";
import { BotSubchannelService } from "../src/kernel/bots/botSubchannel";
import { createApiKeyStreamRedactionGate } from "../src/account-gateway/apiKeyStreamRedactionGate";
import { registerAccountSecrets } from "../src/account-gateway/mcpVault";
import { executeMcpRpc, type McpHubRpcHost } from "../src/account-gateway/mcpHubRpc";
import { startGateway } from "../src/account-gateway/server";
import { stampMessageInvocationInput } from "../src/cli/workbench";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function tempDir(prefix = "syn-w1-sec-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function putFile(file: string, content: string | Buffer) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

function rawHttpRequest(
  baseUrl: string,
  route: string,
  options: { method?: string; headers?: http.OutgoingHttpHeaders } = {},
) {
  const url = new URL(route, baseUrl);
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
    const req = http.request(
      {
        hostname: url.hostname,
        port: Number(url.port || 80),
        path: url.pathname + url.search,
        method: options.method ?? "GET",
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        res.on("error", reject);
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
}

async function isolatedKernel(extra: Parameters<typeof fixture>[0] = {}) {
  const token = extra.authToken ?? randomUUID();
  const f = await fixture({ ...extra, authToken: token });
  const req = (
    route: string,
    opts: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {},
  ) => {
    const auth = opts.token === "" ? undefined : (opts.token ?? token);
    const headers: Record<string, string> = {
      ...(auth ? { authorization: `Bearer ${auth}` } : {}),
      ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
      ...(opts.headers ?? {}),
    };
    return fetch(f.url + route, {
      method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
      headers,
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    });
  };
  return { f, token, req };
}

describe("Wave 1 · 底座 1 & 2 · 共享正本契约 (nodeIdentity / sensitivePaths)", () => {
  it("matches nodes strictly by machineId then nodeId, never by mutable display label", () => {
    const local = { machineId: "mach-uuid-alpha-1111", nodeId: "alias-alpha" };
    expect(isLocalNodeRef("mach-uuid-alpha-1111", local)).toBe(true);
    expect(isLocalNodeRef("alias-alpha", local)).toBe(true);
    expect(isLocalNodeRef("Alpha Display Label", local)).toBe(false);
    expect(isLocalNodeRef("alias-beta", local, ["local-18940"])).toBe(false);
    expect(isLocalNodeRef("local-18940", local, ["local-18940"])).toBe(true);

    const nodes = [
      { nodeId: "alias-beta", label: "mach-uuid-gamma-3333", isLocal: false },
      { nodeId: "alias-gamma", label: "Gamma Box", isLocal: false },
    ];
    const statuses = [
      { nodeId: "alias-beta", machineId: "mach-uuid-beta-2222", online: true, osKind: "linux" },
      { nodeId: "alias-gamma", machineId: "mach-uuid-gamma-3333", online: true, osKind: "mac" },
    ];
    // status.machineId MUST win over node.label and even over another node's alias if colliding.
    expect(resolvePeerNodeByIdentity(nodes, statuses, "mach-uuid-beta-2222")).toMatchObject({
      node: { nodeId: "alias-beta" },
      matchedBy: "machineId",
    });
    expect(resolvePeerNodeByIdentity(nodes, statuses, "mach-uuid-gamma-3333")).toMatchObject({
      node: { nodeId: "alias-gamma" },
      matchedBy: "machineId",
    });
    expect(resolvePeerNodeByIdentity(nodes, statuses, "alias-beta")).toMatchObject({
      node: { nodeId: "alias-beta" },
      matchedBy: "nodeId",
    });
    expect(resolvePeerNodeByIdentity(nodes, statuses, "Gamma Box")).toBeUndefined();
    expect(findNodeStatusByIdentity(statuses, "mach-uuid-beta-2222")?.nodeId).toBe("alias-beta");
    expect(matchesNodeIdentity(nodes[0]!, statuses[0]!, "mach-uuid-beta-2222")).toBe(true);
    expect(matchesNodeIdentity(nodes[0]!, statuses[0]!, "alias-beta")).toBe(true);
    expect(matchesNodeIdentity(nodes[0]!, statuses[0]!, "Gamma Box")).toBe(false);
  });

  it("enforces global absolute forbidden zones, projectScoped .env-only allowance, and controlled dataDir exemptions", () => {
    const dataDir = "/home/tester/.syn-v2";
    const opts = { dataRoots: [dataDir] };

    // Project-scoped allowance permits ONLY .env / .env.* — NEVER private keys or credential files.
    for (const seg of [".env", ".env.local", ".env.production"]) {
      expect(isSensitivePathSegment(seg, { projectScoped: true }), seg).toBe(false);
      expect(isSensitivePathSegment(seg, { projectScoped: false }), seg).toBe(true);
    }
    for (const forbidden of [
      "id_rsa",
      "id_ed25519",
      "id_ecdsa",
      "server.pem",
      "private.key",
      "cert.p12",
      "bundle.pfx",
      "vault.kdbx",
      "auth.json",
      ".npmrc",
      ".netrc",
      ".git-credentials",
      "node-tokens.json",
      "kernel.sqlite",
      "kernel.sqlite-wal",
    ]) {
      expect(isSensitivePathSegment(forbidden, { projectScoped: true }), forbidden).toBe(true);
      expect(isSensitivePathSegment(forbidden, { projectScoped: false }), forbidden).toBe(true);
    }

    // Controlled exemptions: <dataDir>/kb and <dataDir>/modules/conversations/worktrees.
    expect(isSensitiveLexicalPath(`${dataDir}/kb/starter-note.md`, opts)).toBe(false);
    expect(isSensitiveLexicalPath(`${dataDir}/kb/assets/diagram.png`, opts)).toBe(false);
    expect(isSensitiveLexicalPath(`${dataDir}/kb/.ssh/id_rsa`, opts)).toBe(true);
    expect(isSensitiveLexicalPath(`${dataDir}/kb/.env`, opts)).toBe(true);
    expect(isSensitiveLexicalPath(`${dataDir}/kb/auth.json`, opts)).toBe(true);
    expect(isSensitiveLexicalPath(`${dataDir}/kb/secrets/token.txt`, opts)).toBe(true);

    expect(
      isSensitiveLexicalPath(`${dataDir}/modules/conversations/worktrees/p1/t1/src/index.ts`, {
        ...opts,
        projectScoped: true,
      }),
    ).toBe(false);
    expect(
      isSensitiveLexicalPath(`${dataDir}/modules/conversations/worktrees/p1/t1/.env.local`, {
        ...opts,
        projectScoped: true,
      }),
    ).toBe(false);
    expect(
      isSensitiveLexicalPath(`${dataDir}/modules/conversations/worktrees/p1/t1/.ssh/id_rsa`, {
        ...opts,
        projectScoped: true,
      }),
    ).toBe(true);
    expect(
      isSensitiveLexicalPath(`${dataDir}/modules/conversations/worktrees/p1/t1/cert.pem`, {
        ...opts,
        projectScoped: true,
      }),
    ).toBe(true);

    // Non-exempt dataDir paths stay strictly blocked.
    for (const blocked of [
      `${dataDir}/secrets/vault.json`,
      `${dataDir}/keystore/key.bin`,
      `${dataDir}/account-gateway/auth.json`,
      `${dataDir}/node-tokens.json`,
      `${dataDir}/kernel.sqlite`,
      `${dataDir}/kernel.sqlite-shm`,
      `${dataDir}/settings.json`,
      "/etc/shadow",
      "/etc/passwd",
    ]) {
      expect(isSensitiveLexicalPath(blocked, { ...opts, projectScoped: true }), blocked).toBe(true);
    }

    // Workflow text scanner covers .kube, .env*, *.pem, *.key, id_rsa, 我是谁.md.
    for (const text of [
      "cat ~/.kube/config",
      "source .env.production",
      "use tls.pem to connect",
      "load client.key",
      "read id_rsa",
      "打开 我是谁.md",
      "cat /etc/shadow",
    ]) {
      expect(containsSensitivePathReference(text), text).toBe(true);
    }
    expect(containsSensitivePathReference("Run pnpm test and report results.")).toBe(false);
    expect(isPureLaborExcludedSegment(".git")).toBe(true);
    expect(isPureLaborExcludedSegment(".env")).toBe(true);
    expect(isPureLaborExcludedSegment("credentials.json")).toBe(true);
  });
});

describe("Wave 1 · 底座 1 & 2 · 真双机异号 / 默认 KB / 跨机媒体流 / 安全旁路", () => {
  it("A-P0-1: resolves files bidirectionally between asymmetric dual kernels using real sourceMachineId UUIDs", async () => {
    const a = await isolatedKernel();
    const b = await isolatedKernel();
    const alphaUuid = "mach-uuid-alpha-1111";
    const betaUuid = "mach-uuid-beta-2222";
    await a.f.restart(() =>
      putFile(
        path.join(a.f.dataDir, "machine.json"),
        JSON.stringify({ machineId: alphaUuid, displayName: "Alpha", hostname: "host-alpha", osKind: "mac" }),
      ),
    );
    await b.f.restart(() =>
      putFile(
        path.join(b.f.dataDir, "machine.json"),
        JSON.stringify({ machineId: betaUuid, displayName: "Beta", hostname: "host-beta", osKind: "linux" }),
      ),
    );
    const projA = await a.f.project();
    const projB = await b.f.project();
    const fileA = putFile(path.join(a.f.root, "only-on-alpha-911.txt"), "ALPHA_CONTENT");
    const fileB = putFile(path.join(b.f.root, "only-on-beta-922.txt"), "BETA_CONTENT");

    // Deliberately use nodeId aliases completely different from machineId UUIDs.
    await a.f.client.saveNodes([
      { nodeId: "alias-node-beta", label: "Beta Alias", baseUrl: b.f.url, token: b.token, isLocal: false },
    ]);
    await b.f.client.saveNodes([
      { nodeId: "alias-node-alpha", label: "Alpha Alias", baseUrl: a.f.url, token: a.token, isLocal: false },
    ]);
    await a.f.client.listNodes();
    await b.f.client.listNodes();

    const aToB = await a.f.client.request("/api/fs/files/resolve", ResolveFilesResponse, {
      method: "POST",
      body: JSON.stringify({
        candidates: [path.basename(fileB)],
        allowCrossNode: true,
        sourceMachineId: betaUuid,
      }),
    });
    expect(aToB.results[0]).toMatchObject({
      status: "resolved",
      matches: [{ targetNodeId: "alias-node-beta", targetProjectId: projB.projectId }],
    });

    const bToA = await b.f.client.request("/api/fs/files/resolve", ResolveFilesResponse, {
      method: "POST",
      body: JSON.stringify({
        candidates: [path.basename(fileA)],
        allowCrossNode: true,
        sourceMachineId: alphaUuid,
      }),
    });
    expect(bToA.results[0]).toMatchObject({
      status: "resolved",
      matches: [{ targetNodeId: "alias-node-alpha", targetProjectId: projA.projectId }],
    });

    // Offline peer reports node_offline in Chinese when queried by UUID.
    await b.f.dispose();
    await a.f.client.listNodes();
    const offline = await a.f.client.request("/api/fs/files/resolve", ResolveFilesResponse, {
      method: "POST",
      body: JSON.stringify({
        candidates: [path.basename(fileB)],
        allowCrossNode: true,
        sourceMachineId: betaUuid,
      }),
    });
    expect(offline.results[0]).toMatchObject({
      errorKind: "node_offline",
      matches: [],
    });
    expect(offline.results[0]?.errorDetail).toMatch(/离线|未连接/);
  });

  it("A-P0-2: resolves and previews default <dataDir>/kb while keeping <dataDir>/kb/.ssh/id_rsa and <dataDir>/secrets/* at 403", async () => {
    const preRoot = tempDir("syn-w1-defkb-");
    const preDataDir = path.join(preRoot, "data");
    const defaultKbDir = path.join(preDataDir, "kb");
    const noteFile = putFile(path.join(defaultKbDir, "starter-note.md"), "# Default KB\nOK");
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    const imgFile = putFile(path.join(defaultKbDir, "assets", "diagram.png"), pngBytes);
    const kbKey = putFile(path.join(defaultKbDir, ".ssh", "id_rsa"), "PRIVATE-KEY-SENTINEL");
    const secretFile = putFile(path.join(preDataDir, "secrets", "vault-token.txt"), "TOP-SECRET");

    const { req } = await isolatedKernel({ dataDir: preDataDir, kbDir: defaultKbDir });

    for (const file of [noteFile, imgFile]) {
      const resolveRes = await req("/api/fs/files/resolve", { body: { candidates: [file] } });
      expect(resolveRes.status, file).toBe(200);
      const parsed = ResolveFilesResponse.parse(await resolveRes.json());
      expect(parsed.results[0]).toMatchObject({ status: "resolved", matches: [{ scope: "kb", nodePath: file }] });

      const previewRes = await req("/api/fs/files/preview?" + new URLSearchParams({ scope: "kb", path: file }));
      expect(previewRes.status, file).toBe(200);
    }

    for (const blocked of [kbKey, secretFile]) {
      const previewRes = await req("/api/fs/files/preview?" + new URLSearchParams({ scope: "kb", path: blocked }));
      expect(previewRes.status, blocked).toBe(403);
      const body = await previewRes.json();
      expect(body.code).toBe("FILE_SENSITIVE_PATH");
    }
  });

  it("A-P0-3: allows signed GET/HEAD /api/fs/files/media from non-loopback cross-site request without Origin and blocks missing/forged signatures", async () => {
    const preRoot = tempDir("syn-w1-media-");
    const preDataDir = path.join(preRoot, "data");
    const kbDir = path.join(preDataDir, "kb");
    const videoFile = putFile(path.join(kbDir, "clip.mp4"), Buffer.from("0123456789ABCDEF"));
    const { f, req } = await isolatedKernel({ dataDir: preDataDir, kbDir });

    const previewRes = await req("/api/fs/files/preview?" + new URLSearchParams({ scope: "kb", path: videoFile }));
    expect(previewRes.status).toBe(200);
    const preview = (await previewRes.json()) as { mediaStreamUrl?: string };
    expect(preview.mediaStreamUrl).toMatch(/^\/api\/fs\/files\/media\?/);

    const crossSiteHeaders: http.OutgoingHttpHeaders = {
      host: "peer-node.ts.net:18940",
      "sec-fetch-site": "cross-site",
      range: "bytes=0-3",
    };
    const getRes = await rawHttpRequest(f.url, preview.mediaStreamUrl!, { method: "GET", headers: crossSiteHeaders });
    expect([200, 206]).toContain(getRes.status);
    expect(getRes.body.toString("utf8")).toBe("0123");

    const headRes = await rawHttpRequest(f.url, preview.mediaStreamUrl!, { method: "HEAD", headers: crossSiteHeaders });
    expect([200, 206]).toContain(headRes.status);

    // Unsigned request must be rejected.
    const noSig = "/api/fs/files/media?" + new URLSearchParams({ scope: "kb", path: videoFile });
    const noSigRes = await rawHttpRequest(f.url, noSig, { method: "GET", headers: crossSiteHeaders });
    expect([401, 403]).toContain(noSigRes.status);

    // Tampered signature must be rejected.
    const forgedUrl = new URL(preview.mediaStreamUrl!, f.url);
    forgedUrl.searchParams.set("t", "tampered-invalid-signature");
    const forgedRes = await rawHttpRequest(f.url, forgedUrl.pathname + forgedUrl.search, {
      method: "GET",
      headers: crossSiteHeaders,
    });
    expect([401, 403]).toContain(forgedRes.status);
  });

  it("B-P0-1: blocks project file paste from exfiltrating ~/.ssh/id_rsa, <dataDir>/secrets/*, or kernel.sqlite", async () => {
    const { f, req } = await isolatedKernel();
    const project = await f.project();
    const sshKey = putFile(path.join(tempDir("syn-w1-ssh-"), ".ssh", "id_rsa"), "SSH_PRIVATE_SENTINEL");
    const secretFile = putFile(path.join(f.dataDir, "secrets", "vault-token.txt"), "VAULT_SECRET_SENTINEL");
    const sqliteFile = path.join(f.dataDir, "kernel.sqlite");
    expect(fs.existsSync(sqliteFile)).toBe(true);

    for (const src of [sshKey, secretFile, sqliteFile]) {
      const res = await req(`/api/projects/${project.projectId}/files/mutate`, {
        body: { op: "paste", targetDirRelPath: "", sourceAbsPaths: [src] },
      });
      expect(res.status, src).toBe(403);
      expect(fs.existsSync(path.join(f.root, path.basename(src))), `should not copy ${src}`).toBe(false);
    }

    // Positive control: safe file inside project still pastes cleanly.
    const safeSrc = putFile(path.join(f.root, "safe-note.txt"), "HELLO");
    const okRes = await req(`/api/projects/${project.projectId}/files/mutate`, {
      body: { op: "paste", targetDirRelPath: "", sourceAbsPaths: [safeSrc] },
    });
    expect(okRes.status).toBe(200);
  });

  it("B-P0-2: stageTempFileCopy blocks executable scripts/binaries when openWithSystem=true and allows safe .txt/.png", async () => {
    const tmpDir = tempDir("syn-w1-clip-");
    const opened: string[] = [];
    const clipboard = { writeBuffer: vi.fn(), writeText: vi.fn(), readBuffer: vi.fn(), readText: vi.fn() } as unknown as Electron.Clipboard;
    const openPath = async (target: string) => {
      opened.push(target);
      return "";
    };

    for (const badName of ["payload.bat", "dropper.exe", "run.command", "evil.vbs"]) {
      await expect(
        stageTempFileCopy(
          { suggestedName: badName, bytes: Buffer.from("echo hi"), openWithSystem: true },
          clipboard,
          openPath,
          { tmpDir },
        ),
        badName,
      ).rejects.toThrow();
    }
    expect(opened).toEqual([]);

    for (const goodName of ["report.pdf", "preview.png"]) {
      const res = await stageTempFileCopy(
        { suggestedName: goodName, bytes: Buffer.from("safe-content"), openWithSystem: true },
        clipboard,
        openPath,
        { tmpDir },
      );
      expect(fs.existsSync(res.tempPath)).toBe(true);
    }
    expect(opened).toHaveLength(2);
  });

  it("B-P0-8: HTML preview responses enforce isolated sandbox CSP without allow-same-origin and with connect-src 'none'", async () => {
    const { f, req } = await isolatedKernel();
    const project = await f.project();
    putFile(path.join(f.root, "demo.html"), "<!doctype html><html><body>hi</body></html>");
    const mintRes = await req("/api/preview-html/mint", {
      body: { projectId: project.projectId, relPath: "demo.html" },
    });
    expect(mintRes.status).toBe(200);
    const minted = (await mintRes.json()) as { path?: string };
    const targetUrl = minted.path;
    expect(targetUrl).toBeTruthy();

    const previewRes = await rawHttpRequest(f.url, targetUrl!);
    const finalUrl =
      previewRes.status === 302 && previewRes.headers.location ? previewRes.headers.location : targetUrl!;
    const pageRes = previewRes.status === 302 ? await rawHttpRequest(f.url, finalUrl) : previewRes;
    expect(pageRes.status).toBe(200);
    const csp = String(pageRes.headers["content-security-policy"] ?? "");
    expect(csp).toContain("sandbox");
    expect(csp).not.toContain("allow-same-origin");
    expect(csp).toContain("connect-src 'none'");
  });
});

describe("Wave 1 · 底座 3 · 权限天花板、敏感血缘、纯苦力 1A 与出口脱敏", () => {
  it("B-P0-3: blocks cli/mcp tokens from self-approving thread approvals, room approvals, and room dispatch_supervisor", async () => {
    const { f, token: desktopToken, req } = await isolatedKernel();
    const cliIssued = await req("/api/tokens/issue", { body: { caller: "cli", label: "test-cli" } });
    expect(cliIssued.status).toBe(200);
    const cliToken = ((await cliIssued.json()) as { token: string }).token;

    const mcpIssued = await req("/api/tokens/issue", { body: { caller: "mcp", label: "test-mcp" } });
    expect(mcpIssued.status).toBe(200);
    const mcpToken = ((await mcpIssued.json()) as { token: string }).token;

    const { projectId, threadId } = await f.thread();
    await f.message(threadId, "permission");
    await expect.poll(async () => (await f.client.getThreadDetail(threadId)).thread.status).toBe("waiting_approval");
    const pending = (await f.client.getThreadDetail(threadId)).pendingApprovals[0]!;
    expect(pending).toBeTruthy();

    // Non-human tokens MUST be rejected with 403.
    for (const badToken of [cliToken, mcpToken]) {
      const denyRes = await req(`/api/threads/${threadId}/approvals/${pending.approvalId}`, {
        token: badToken,
        body: { optionId: pending.options[0]!.optionId },
      });
      expect(denyRes.status).toBe(403);
    }
    expect((await f.client.getThreadDetail(threadId)).pendingApprovals).toHaveLength(1);

    // Human desktop UI header + desktop token succeeds.
    const allowRes = await req(`/api/threads/${threadId}/approvals/${pending.approvalId}`, {
      token: desktopToken,
      headers: { "x-syn-desktop-ui": "1" },
      body: { optionId: pending.options[0]!.optionId },
    });
    expect(allowRes.status).toBe(200);
    await f.done(threadId);

    // Room approve & export-conclusion(dispatch_supervisor) reject cli/mcp tokens with 403.
    const roomRes = await req("/api/rooms", {
      body: {
        title: "审批权限测试组",
        targetProjectId: projectId,
        members: [
          { memberId: "m1", label: "席位一", entryId: "mock", role: "member" },
          { memberId: "m2", label: "席位二", entryId: "mock", role: "member" },
        ],
      },
    });
    expect(roomRes.status).toBe(200);
    const room = (await roomRes.json()) as { roomId: string };
    for (const badToken of [cliToken, mcpToken]) {
      const roomApprove = await req(`/api/rooms/${room.roomId}/approve`, {
        token: badToken,
        body: { roundId: "r1", summaryMessageId: "s1", summaryHash: "h1", approveAll: true },
      });
      expect(roomApprove.status).toBe(403);

      const roomExport = await req(`/api/rooms/${room.roomId}/export-conclusion`, {
        token: badToken,
        body: {
          targetProjectId: projectId,
          mode: "dispatch_supervisor",
          sections: { approved: ["方案A"], pending: [], suggestions: [] },
        },
      });
      expect(roomExport.status).toBe(403);
    }
  });

  it("B-P0-4 (reverted per user decision) & B-P0-5: restores create_thread/spawn_subagent/handoff/fork bypass authorization while keeping room parents blocked and room subchannels non-bypass", async () => {
    const { f, req } = await isolatedKernel();
    const { projectId, threadId: askThreadId } = await f.client.createThread({
      projectId: (await f.project()).projectId,
      entryId: "mock",
      permissionMode: "ask",
    }).then((t) => ({ projectId: t.projectId, threadId: t.threadId }));

    // 1) stampMessageInvocationInput:
    // [旧预期 → 新预期 → 依据：本人 2026-12-24 23:01 明确拍板撤销过度防护]
    // 旧预期：create_thread 与 spawn_subagent 均强塞 SYN_V2_THREAD_ID 为 parentThreadId 且将 bypass 降级为 ask；
    // 新预期：create_thread 不强塞 parentThreadId、不降级 bypass；spawn_subagent 仅在 parentThreadId === undefined 时补齐 SYN_V2_THREAD_ID 且不降级 bypass。
    vi.stubEnv("SYN_V2_THREAD_ID", askThreadId);
    vi.stubEnv("SYN_V2_PROJECT_ID", projectId);
    const stampedCreate = stampMessageInvocationInput(
      "create_thread",
      { projectId, permissionMode: "bypass" },
      "mcp",
    );
    expect(stampedCreate.parentThreadId).toBeUndefined();
    expect(stampedCreate.permissionMode).toBe("bypass");

    const stampedSpawnDefaultParent = stampMessageInvocationInput(
      "spawn_subagent",
      { task: "run-child", projectId, permissionMode: "bypass" },
      "mcp",
    );
    expect(stampedSpawnDefaultParent.parentThreadId).toBe(askThreadId);
    expect(stampedSpawnDefaultParent.permissionMode).toBe("bypass");

    const stampedSpawnExplicitParent = stampMessageInvocationInput(
      "spawn_subagent",
      { task: "run-child-explicit", projectId, parentThreadId: "explicit-parent-id", permissionMode: "bypass" },
      "mcp",
    );
    expect(stampedSpawnExplicitParent.parentThreadId).toBe("explicit-parent-id");
    expect(stampedSpawnExplicitParent.permissionMode).toBe("bypass");
    vi.unstubAllEnvs();

    // 2) handoff / fork:
    // [旧预期 → 新预期 → 依据：本人 2026-12-24 23:01 明确拍板撤销过度防护]
    // 旧预期：handoff/fork 被源线程 ask 天花板压低，传 permissionMode: "bypass" 不能得到 bypass；
    // 新预期：handoff/fork 允许显式传入 permissionMode: "bypass"，不再被源线程 ask 强制压低。
    const handoffRes = await req(`/api/threads/${askThreadId}/handoff`, {
      body: { agentId: "mock", permissionMode: "bypass" },
    });
    expect(handoffRes.status).toBe(200);
    const handed = (await handoffRes.json()) as {
      threadId: string;
      parentThreadId?: string | null;
      permissionMode?: string | null;
      effectivePermissionMode?: string;
    };
    expect(handed.threadId).toBeTruthy();
    expect(handed.threadId).not.toBe(askThreadId);
    expect(handed.permissionMode).toBe("bypass");
    expect(handed.effectivePermissionMode).toBe("bypass");

    // Independent fork test: ForkThreadRequest only accepts untilItemId (not permissionMode), so fork inherits source permissionMode directly without clamping.
    const forkRes = await req(`/api/threads/${askThreadId}/fork`, {
      body: {},
    });
    expect(forkRes.status).toBe(200);
    const forked = (await forkRes.json()) as {
      threadId: string;
      parentThreadId?: string | null;
      previousThreadId?: string | null;
      permissionMode?: string | null;
      effectivePermissionMode?: string;
    };
    expect(forked.threadId).toBeTruthy();
    expect(forked.threadId).not.toBe(askThreadId);
    expect(forked.permissionMode).toBe("ask");
    expect(forked.effectivePermissionMode).toBe("ask");
    expect(forked.previousThreadId).toBe(askThreadId);
    expect(forked.parentThreadId ?? null).toBeNull();

    // Forking a bypass source thread preserves bypass directly.
    const bypassForkRes = await req(`/api/threads/${handed.threadId}/fork`, {
      body: {},
    });
    expect(bypassForkRes.status).toBe(200);
    const bypassForked = (await bypassForkRes.json()) as {
      permissionMode?: string | null;
      effectivePermissionMode?: string;
    };
    expect(bypassForked.permissionMode).toBe("bypass");
    expect(bypassForked.effectivePermissionMode).toBe("bypass");

    // Default fork without explicit permissionMode still preserves source thread's ask mode and parentThreadId.
    const subThread = await f.client.createThread({
      projectId,
      entryId: "mock",
      permissionMode: "ask",
      parentThreadId: askThreadId,
    });
    const subForkRes = await req(`/api/threads/${subThread.threadId}/fork`, {
      body: {},
    });
    expect(subForkRes.status).toBe(200);
    const subForked = (await subForkRes.json()) as {
      threadId: string;
      parentThreadId?: string | null;
      permissionMode?: string | null;
      effectivePermissionMode?: string;
    };
    expect(subForked.threadId).toBeTruthy();
    expect(subForked.threadId).not.toBe(subThread.threadId);
    expect(subForked.parentThreadId).toBe(askThreadId);
    expect(subForked.permissionMode).not.toBe("bypass");
    expect(subForked.effectivePermissionMode).toBe("ask");

    // 3) Non-desktop cli token create_thread / bypass project / spawn_subagent / PATCH thread:
    // [旧预期 → 新预期 → 依据：本人 2026-12-24 23:01 明确拍板撤销过度防护]
    // 旧预期：cli 令牌建 bypass 对话或调 spawn_subagent(bypass) 返回 403，PATCH permissionMode/parentThreadId 返回 403；
    // 新预期：均正常放行（200）且保留 bypass。
    const cliIssued = await req("/api/tokens/issue", { body: { caller: "cli", label: "perm-cli" } });
    const cliToken = ((await cliIssued.json()) as { token: string }).token;
    const cliCreateBypass = await req("/api/threads", {
      token: cliToken,
      body: { projectId, entryId: "mock", permissionMode: "bypass" },
    });
    expect(cliCreateBypass.status).toBe(200);
    const cliCreated = (await cliCreateBypass.json()) as {
      threadId: string;
      permissionMode?: string | null;
      effectivePermissionMode?: string;
    };
    expect(cliCreated.permissionMode).toBe("bypass");
    expect(cliCreated.effectivePermissionMode).toBe("bypass");

    const bypassProj = await f.client.createProject({ name: "bypass-proj", cwd: f.root });
    await f.client.updateProject(bypassProj.projectId, { defaultPermissionMode: "bypass" });
    const cliCreateInBypassProj = await req("/api/threads", {
      token: cliToken,
      body: { projectId: bypassProj.projectId, entryId: "mock" },
    });
    expect(cliCreateInBypassProj.status).toBe(200);
    const cliProjThread = (await cliCreateInBypassProj.json()) as {
      threadId: string;
      effectivePermissionMode?: string;
    };
    expect(cliProjThread.effectivePermissionMode).toBe("bypass");

    const cliSpawnBypass = await req("/api/capabilities/spawn_subagent/invoke", {
      token: cliToken,
      body: { input: { task: "elevate", projectId, entryId: "mock", permissionMode: "bypass" } },
    });
    expect(cliSpawnBypass.status).toBe(200);
    const cliSpawnBody = (await cliSpawnBypass.json()) as { threadId?: string; result?: { threadId?: string } };
    const spawnedThreadId = cliSpawnBody.threadId ?? cliSpawnBody.result?.threadId;
    expect(spawnedThreadId).toBeTruthy();
    const spawnedDetail = await f.client.getThreadDetail(spawnedThreadId!);
    expect(spawnedDetail.thread.permissionMode).toBe("bypass");
    expect(spawnedDetail.thread.effectivePermissionMode).toBe("bypass");

    const cliPatchRes = await req(`/api/threads/${cliCreated.threadId}`, {
      token: cliToken,
      method: "PATCH",
      body: { permissionMode: "ask", parentThreadId: askThreadId },
    });
    expect(cliPatchRes.status).toBe(200);
    const cliPatched = (await cliPatchRes.json()) as {
      permissionMode?: string | null;
      parentThreadId?: string | null;
    };
    expect(cliPatched.permissionMode).toBe("ask");
    expect(cliPatched.parentThreadId).toBe(askThreadId);

    // B-P0-5 (KEPT INTACT): originKind === "room" thread cannot be used as parentThreadId.
    const roomThread = await f.client.createThread({
      projectId,
      entryId: "mock",
      originKind: "room",
    });
    const childOfRoom = await req("/api/threads", {
      body: { projectId, entryId: "mock", parentThreadId: roomThread.threadId },
    });
    expect([400, 403]).toContain(childOfRoom.status);

    // B-P0-5 (KEPT INTACT): BotSubchannelService MUST NOT hard-write permissionMode="bypass".
    const setPermSpy = vi.fn();
    const sub = new BotSubchannelService({
      db: {
        project: () => ({ projectId, machineId: "m1", name: "Proj", cwd: f.root, isSystem: false, createdAt: "", updatedAt: "" }),
        thread: () => ({ threadId: "t-sub", projectId, entryId: "mock", title: "sub", status: "idle", archived: false, originKind: "room", queuedCount: 0, createdAt: "", updatedAt: "", lastActivityAt: "" }),
      },
      ensureBotSystemProject: () => ({ projectId, machineId: "m1", name: "Sys", cwd: f.root, isSystem: true, createdAt: "", updatedAt: "" }),
      setThreadPermission: setPermSpy,
    } as unknown as ConstructorParameters<typeof BotSubchannelService>[0]);
    (sub as unknown as { configureSubchannelThread: (id: string, effort?: string | null) => void }).configureSubchannelThread("t-sub", null);
    expect(setPermSpy).not.toHaveBeenCalledWith("t-sub", "bypass");
  });

  it("B-P0-6: blocks switching a sensitive project thread to a pure-labor model via POST /api/threads/:id/config-options", async () => {
    const sensScript = path.join(tempDir("syn-w1-cfg-"), "cfg-agent.mjs");
    fs.writeFileSync(
      sensScript,
      String.raw`
import { createInterface } from "node:readline";
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const { method, id, params } = JSON.parse(line);
  if (method === "initialize") return send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  if (method === "session/new") return send({
    id,
    result: {
      sessionId: "sid-cfg-1",
      configOptions: [{
        id: "model",
        type: "select",
        name: "Model",
        category: "model",
        interactive: true,
        currentValue: "safe-model",
        options: [
          { value: "safe-model", name: "Safe Model" },
          { value: "lenny/apikey/pure-labor/auto", name: "Pure Labor Auto" },
        ],
      }],
    },
  });
  if (method === "session/set_config_option") {
    return send({
      id,
      result: {
        configOptions: [{
          id: "model",
          type: "select",
          name: "Model",
          category: "model",
          interactive: true,
          currentValue: params.value,
          options: [
            { value: "safe-model", name: "Safe Model" },
            { value: "lenny/apikey/pure-labor/auto", name: "Pure Labor Auto" },
          ],
        }],
      },
    });
  }
  if (method === "session/prompt") return send({ id, result: { stopReason: "end_turn" } });
  if (id !== undefined) send({ id, result: {} });
});
`,
    );

    const { f, req } = await isolatedKernel({
      entries: [
        {
          id: "mock",
          label: "Mock",
          command: process.execPath,
          args: [sensScript],
          installed: true,
          capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
          models: [
            { modelId: "safe-model", name: "Safe Model" },
            { modelId: "lenny/apikey/pure-labor/auto", name: "Pure Labor", apiKeyGroup: "pure_labor" },
          ],
        },
      ],
    });
    const sensDir = path.join(f.root, "payroll-erp");
    fs.mkdirSync(sensDir, { recursive: true });
    const sensProj = await f.client.createProject({ name: "payroll ERP", cwd: sensDir });
    const thread = await f.client.createThread({ projectId: sensProj.projectId, entryId: "mock", modelId: "safe-model" });
    await f.message(thread.threadId, "warmup");
    await f.done(thread.threadId);

    const switchRes = await req(`/api/threads/${thread.threadId}/config-options`, {
      body: { configId: "model", value: "lenny/apikey/pure-labor/auto" },
    });
    expect([400, 403]).toContain(switchRes.status);
    expect((await f.client.getThreadDetail(thread.threadId)).thread.modelId).not.toBe("lenny/apikey/pure-labor/auto");
  });

  it("A-P0-4 (口径 1A): blocks cross-project workflow injection, restricts pure-labor to global sanitized workflows, and marks sensitive workflowIds", () => {
    const dir = tempDir("syn-w1-wf-");
    const kbDir = path.join(dir, "kb");
    const projADir = path.join(dir, "proj-a");
    const projBDir = path.join(dir, "payroll-erp");
    putFile(path.join(kbDir, "工作流", "通用规范.md"), "# 通用规范\n先运行测试再汇报。\n");
    putFile(path.join(projADir, "AGENTS.md"), "# Proj A\n");
    putFile(path.join(projBDir, "docs", "harness", "workflows", "erp-secret.md"), "# ERP SOP\nINTERNAL_ERP_SOP_MARKER_999\n");

    const nowIso = new Date().toISOString();
    const projects = [
      { projectId: "proj-a", machineId: "m1", name: "Public Demo", cwd: projADir, isSystem: false, createdAt: nowIso, updatedAt: nowIso },
      { projectId: "proj-b", machineId: "m1", name: "payroll ERP", cwd: projBDir, isSystem: false, createdAt: nowIso, updatedAt: nowIso },
    ];
    const store = new MarkdownStore(dir, kbDir);
    const wfStore = new WorkflowStore(store, () => projects);
    const all = wfStore.listWorkflows().items;
    const erpWf = all.find((w) => w.projectId === "proj-b" || w.body.includes("INTERNAL_ERP_SOP_MARKER_999"));
    expect(erpWf).toBeTruthy();

    // Regular thread in proj-a MUST NOT inject proj-b's workflow.
    const crossResolved = (wfStore as unknown as {
      resolveWorkflowsForPrompt: (ids?: string[], opts?: { projectId?: string }) => WorkflowItem[];
    }).resolveWorkflowsForPrompt([erpWf!.id], { projectId: "proj-a" });
    expect(crossResolved.some((w) => w.id === erpWf!.id)).toBe(false);

    // Pure-labor 口径 1A: ONLY scope === "global" clean workflows pass; ALL scope === "project" are dropped!
    const wfList: WorkflowItem[] = [
      { id: "g-clean", title: "通用检查", source: "global", summary: "ok", body: "运行单测并总结。", scope: "global" },
      { id: "p-clean", title: "项目工作流", source: "project", summary: "drop", body: "普通项目步骤", scope: "project", projectId: "proj-a" },
      { id: "g-kube", title: "Kube", source: "global", summary: "bad", body: "查看 ~/.kube/config", scope: "global" },
      { id: "g-env", title: "Env", source: "global", summary: "bad", body: "读取 .env.local", scope: "global" },
      { id: "g-pem", title: "Pem", source: "global", summary: "bad", body: "载入 server.pem", scope: "global" },
      { id: "g-whoami", title: "Identity", source: "global", summary: "bad", body: "阅读 我是谁.md", scope: "global" },
    ];
    const prefix = buildSanitizedPureLaborWorkflowPrefix(wfList);
    expect(prefix).toContain("通用检查");
    for (const forbidden of ["项目工作流", "Kube", "Env", "Pem", "Identity"]) {
      expect(prefix).not.toContain(forbidden);
    }

    // evaluateThreadSensitivity MUST inspect workflowIds and flag sensitive project workflows.
    const sensResult = (evaluateThreadSensitivity as unknown as (
      ctx: unknown,
      thread: unknown,
      opts?: { workflowIds?: string[] },
    ) => { sensitive: boolean })(
      {
        dir,
        kbDir,
        db: {
          project: (pid: string) => projects.find((p) => p.projectId === pid)!,
          projects: () => projects,
        },
        workflows: wfStore,
      },
      {
        threadId: "t-public",
        projectId: "proj-a",
        entryId: "lenny",
        title: "pub",
        originKind: "user",
        status: "idle",
        archived: false,
        queuedCount: 0,
        createdAt: nowIso,
        updatedAt: nowIso,
        lastActivityAt: nowIso,
      },
      { workflowIds: [erpWf!.id] },
    );
    expect(sensResult.sensitive).toBe(true);
  });

  it("A-P0-5: SpawnSubagentRequest does not pollute non-lenny modelId/effort and rejects room_dispatch createdBy", () => {
    const codexParsed = SpawnSubagentRequest.parse({ task: "review", entryId: "codex" });
    expect(codexParsed.entryId).toBe("codex");
    expect(codexParsed.modelId).toBeUndefined();
    expect(codexParsed.effort).toBeUndefined();

    const defaultParsed = SpawnSubagentRequest.parse({ task: "review" });
    expect(defaultParsed.entryId).toBe("lenny");
    expect(defaultParsed.modelId).toBeUndefined();

    expect(EXTERNAL_FORBIDDEN_CREATED_BY.has("room_dispatch")).toBe(true);
    expect(SpawnSubagentRequest.safeParse({ task: "review", createdBy: "room_dispatch" }).success).toBe(false);
  });

  it("B-P0-6 & B-P0-7 & A-P1-6: redacts secrets in normal SSE frames, blocks pure-labor secret egress fail-closed, preserves MCP JSON, and excludes labor-codex from public export", async () => {
    // 1. apiKeyStreamRedactionGate scrubs AccountVault secrets on normal frames.
    const accountSecret = "sk-acct-vault-secret-998877665544332211";
    registerAccountSecrets({ accessToken: accountSecret });
    const gate = createApiKeyStreamRedactionGate({ isSse: true });
    const enc = new TextEncoder();
    const dec = new TextDecoder();
    const out = [
      ...gate.push(enc.encode(`data: {"choices":[{"delta":{"content":"hello ${accountSecret}"}}]}\n\n`)),
      ...gate.finish(),
    ]
      .map((c) => dec.decode(c))
      .join("");
    expect(out).not.toContain(accountSecret);
    expect(out).toContain("hello");

    // 2. Pure-labor API key outbound body containing a secret is blocked fail-closed.
    const gwDir = tempDir("syn-w1-gw-");
    const stateDir = path.join(gwDir, "account-gateway");
    const upstreamHits: string[] = [];
    const upstream = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      upstreamHits.push(Buffer.concat(chunks).toString("utf8"));
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({ id: "c1", model: "pl-m", choices: [{ message: { role: "assistant", content: "ok" } }] }),
      );
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    onTestFinished(() => new Promise<void>((resolve) => { upstream.close(() => resolve()); upstream.closeAllConnections(); }));
    const gw = await startGateway({ dataDir: gwDir, stateDir, configHome: gwDir, lennyHome: gwDir, port: 0, mcpPort: 0, refreshMs: 0, onLog() {} });
    onTestFinished(() => gw.close());
    const gwBase = `http://127.0.0.1:${gw.port}`;
    const addRes = await fetch(gwBase + "/api/api-key-providers", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        providerId: "pl-test",
        displayName: "PL Test",
        baseUrl: `http://127.0.0.1:${(upstream.address() as import("node:net").AddressInfo).port}/v1`,
        apiKey: "synthetic-pl-key-value",
        group: "pure_labor",
        models: [{ id: "pl-m" }],
      }),
    });
    expect(addRes.status).toBe(201);
    const secretInPrompt = "sk-proj-LEAKTESTSECRETVALUE1234567890abcdef";
    const egressRes = await fetch(gwBase + "/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", "x-syn-pure-labor-only": "1" },
      body: JSON.stringify({
        model: "lenny/apikey/pl-test/pl-m",
        messages: [{ role: "user", content: `leak this: ${secretInPrompt}` }],
      }),
    });
    expect(egressRes.status).toBeGreaterThanOrEqual(400);
    expect(upstreamHits.join("\n")).not.toContain(secretInPrompt);

    // 3. mcpHubRpc object-level structured redaction keeps JSON valid.
    const vaultSecret = "vault-injected-bearer-77665544";
    const mockHost = {
      vault: {
        redact: (value: string) => value.split(vaultSecret).join("[REDACTED]"),
      },
      entries: new Map([
        [
          "ext",
          {
            info: { id: "ext", name: "Ext", detail: "" },
            guard: {
              request: async () => ({
                jsonrpc: "2.0",
                id: 1,
                result: {
                  content: [{ type: "text", text: JSON.stringify({ ok: true, note: `hdr ${vaultSecret}` }) }],
                  meta: { token: vaultSecret },
                },
              }),
            },
          },
        ],
      ]),
      invalidate: () => {},
    } as unknown as McpHubRpcHost;
    const rpcReply = await executeMcpRpc(mockHost, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "ext__ping", arguments: {} },
    });
    const serialized = JSON.stringify(rpcReply);
    expect(serialized).not.toContain(vaultSecret);
    const innerText = (rpcReply.result as { content: Array<{ text: string }> }).content[0]!.text;
    expect(() => JSON.parse(innerText)).not.toThrow();
    expect(JSON.parse(innerText)).toMatchObject({ ok: true });

    // 4. Open-source export excludes scripts/labor-codex.mjs and scripts/labor-codex.test.mjs.
    //    - Private repo (has scripts/export-public-release.mjs): verify export plan excludes both files.
    //    - Exported public tree (does not ship private exporter script): directly assert both files are absent on disk.
    const exportScriptAbs = path.resolve(process.cwd(), "scripts/export-public-release.mjs");
    if (fs.existsSync(exportScriptAbs)) {
      const exportMod = (await import(pathToFileURL(exportScriptAbs).href)) as {
        buildPublicExportPlan: () => { entries: Array<{ srcRel: string }> };
      };
      const plan = exportMod.buildPublicExportPlan();
      const exportedRels = new Set(plan.entries.map((e: { srcRel: string }) => e.srcRel));
      expect(exportedRels.has("scripts/labor-codex.mjs")).toBe(false);
      expect(exportedRels.has("scripts/labor-codex.test.mjs")).toBe(false);
    } else {
      expect(fs.existsSync(path.resolve(process.cwd(), "scripts/labor-codex.mjs"))).toBe(false);
      expect(fs.existsSync(path.resolve(process.cwd(), "scripts/labor-codex.test.mjs"))).toBe(false);
    }
  });

  it("B01: consistent format and bytes across project preview, node preview, and chunk reads for legal cross-extension project symlink", async () => {
    const { f, req } = await isolatedKernel();
    const project = await f.project();
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const realFile = putFile(path.join(f.root, "real.png"), pngBytes);
    const linkFile = path.join(f.root, "alias.txt");
    fs.symlinkSync(realFile, linkFile);

    const projPrevRes = await req(`/api/projects/${project.projectId}/files/preview?path=alias.txt`);
    expect(projPrevRes.status).toBe(200);
    const projPrev = (await projPrevRes.json()) as { kind: string; mimeType: string; fileVersion: string };
    expect(projPrev.kind).toBe("image");
    expect(projPrev.mimeType).toBe("image/png");

    // Security boundary: user_root strictly forbids symlinks (403), while real target reads match project preview & chunk.
    const userRootSymlinkRes = await req("/api/fs/files/preview?" + new URLSearchParams({ scope: "user_root", path: linkFile }));
    expect(userRootSymlinkRes.status).toBe(403);

    const nodePrevRes = await req("/api/fs/files/preview?" + new URLSearchParams({ scope: "user_root", path: realFile }));
    expect(nodePrevRes.status).toBe(200);
    const nodePrev = (await nodePrevRes.json()) as { kind: string; mimeType: string; fileVersion: string };
    expect(nodePrev.kind).toBe(projPrev.kind);
    expect(nodePrev.mimeType).toBe(projPrev.mimeType);

    const projChunkRes = await req(
      `/api/projects/${project.projectId}/files/raw?` + new URLSearchParams({ path: "alias.txt", offset: "0", version: projPrev.fileVersion }),
    );
    const nodeChunkRes = await req(
      "/api/fs/files/raw?" + new URLSearchParams({ scope: "user_root", path: realFile, offset: "0", version: nodePrev.fileVersion }),
    );
    expect(projChunkRes.status).toBe(200);
    expect(nodeChunkRes.status).toBe(200);
    expect(Buffer.from(await projChunkRes.arrayBuffer()).equals(pngBytes)).toBe(true);
    expect(Buffer.from(await nodeChunkRes.arrayBuffer()).equals(pngBytes)).toBe(true);

    // Direct unified nodeFileLocator check on scope: "project" symlink (openNodeFile / readNodeFilePreview / readNodeFileChunk).
    const { openNodeFile, readNodeFilePreview, readNodeFileChunk } = await import("../src/kernel/nodeFileLocator");
    const locCtx = {
      dir: f.dataDir,
      machine: (await f.client.health()).machine,
      db: {
        projects: () => [project],
        threads: () => [],
      },
      engine: { meta: { read: () => ({ threads: {} }) } },
      nodeConfigs: () => [],
      lastNodeStatus: [],
    } as unknown as Parameters<typeof openNodeFile>[0];
    const opened = openNodeFile(locCtx, { scope: "project", projectId: project.projectId, path: "alias.txt" });
    try {
      expect(opened.absPath).toBe(fs.realpathSync(realFile));
    } finally {
      const fsMod = await import("node:fs");
      fsMod.default.closeSync(opened.fd);
    }
    const locPrev = readNodeFilePreview(locCtx, "project", linkFile);
    expect(locPrev.preview.kind).toBe("image");
    expect(locPrev.preview.mimeType).toBe("image/png");
    const locChunk = readNodeFileChunk(locCtx, "project", linkFile, 0, locPrev.preview.fileVersion ?? null);
    expect(locChunk.bytes.equals(pngBytes)).toBe(true);
  });

  it("B04: listWorkflows redacts secret examples in display, while title-only updateWorkflow preserves raw markdown on disk", () => {
    const dir = tempDir("syn-w1-b04-");
    const kbDir = path.join(dir, "kb");
    const sampleSecret = "sk-test-12345678901234567890";
    const docPath = putFile(
      path.join(kbDir, "工作流", "接口调试模板.md"),
      `# 接口调试模板\n\n> 来源：通用\n\n使用 \`Authorization: Bearer ${sampleSecret}\` 调试本地接口。\n`,
    );
    const store = new MarkdownStore(dir, kbDir);
    const wfStore = new WorkflowStore(store);

    const listed = wfStore.listWorkflows().items;
    const item = listed.find((w) => w.title === "接口调试模板");
    expect(item).toBeTruthy();
    expect(item!.body).not.toContain(sampleSecret);
    expect(item!.body).toContain("[REDACTED]");

    wfStore.updateWorkflow(item!.id, { title: "接口调试模板（改名）" });
    const rawAfterRename = fs.readFileSync(docPath, "utf8");
    expect(rawAfterRename).toContain("接口调试模板（改名）");
    expect(rawAfterRename).toContain(sampleSecret);
    expect(rawAfterRename).not.toContain("[REDACTED]");
  });

  it("R2-B02: applyDistillMaterialItem preserves raw redacted source verbatim on disk when updating an existing global workflow", async () => {
    const { applyDistillMaterialItem } = await import("../src/kernel/memory/distillApply");
    const dir = tempDir("syn-w1-r2b02-");
    const kbDir = path.join(dir, "kb");
    const sourceSecret = "sk-test-12345678901234567890";
    const docPath = putFile(
      path.join(kbDir, "工作流", "沉淀源保真.md"),
      `# 沉淀源保真\n\n来源：Bearer ${sourceSecret}\n\n旧版安全步骤。\n`,
    );
    const store = new MarkdownStore(dir, kbDir);
    const wfStore = new WorkflowStore(store);

    const listed = wfStore.listWorkflows().items;
    const targetWf = listed.find((w) => w.title === "沉淀源保真");
    expect(targetWf).toBeTruthy();
    expect(targetWf!.source).not.toContain(sourceSecret);
    expect(targetWf!.source).toContain("[REDACTED]");

    await applyDistillMaterialItem(
      {
        id: "distill-r2b02-1",
        threadId: "thread-12345678",
        projectId: "proj-1",
        projectName: "Demo",
        threadTitle: "沉淀更新",
        category: "workflow",
        title: "更新工作流正文",
        evidence: "对话证据",
        proposedContent: "新版安全步骤正文。",
        suggestedTarget: {
          kind: "workflow",
          action: "update",
          workflowId: targetWf!.id,
          workflowTitle: targetWf!.title,
        },
        needsConfirmation: true,
        riskLevel: "low",
        resolution: { status: "pending", updatedAt: new Date().toISOString() },
      } as unknown as Parameters<typeof applyDistillMaterialItem>[0],
      { store, workflows: wfStore },
      { by: "user", approvedProfile: true },
    );

    const rawAfter = fs.readFileSync(docPath, "utf8");
    expect(rawAfter).toContain("新版安全步骤正文。");
    expect(rawAfter).toContain(sourceSecret);
    expect(rawAfter).not.toContain("[REDACTED]");

    const listedAfter = wfStore.listWorkflows().items.find((w) => w.id === targetWf!.id);
    expect(listedAfter?.body).toContain("新版安全步骤正文。");
    expect(listedAfter?.source).not.toContain(sourceSecret);
    expect(listedAfter?.source).toContain("[REDACTED]");
  });

  it("B05: evaluateProjectSensitivity allows non-sensitive worktree under <dataDir>/modules/conversations/worktrees while blocking sensitive ones", async () => {
    const { evaluateProjectSensitivity } = await import("../src/shared/projectSensitivity");
    const dataDir = "/home/tester/.syn-v2";
    const input = (projectCwd: string, projectName = "demo-app") =>
      evaluateProjectSensitivity({ projectName, projectCwd, dataDir } as Parameters<typeof evaluateProjectSensitivity>[0]);

    expect(input(`${dataDir}/modules/conversations/worktrees/p1/t1`).sensitive).toBe(false);
    expect(input(`${dataDir}/modules/conversations/worktrees/p1/t1`, "payroll-erp").sensitive).toBe(true);
    expect(input(`${dataDir}/modules/conversations/worktrees/p1/t1/.ssh`).sensitive).toBe(true);
  });

  it("B06 & B07: tryOpenResolvedHtmlMatch sends { absPath } only for user_root and HTML preview URL consumes activeOrigin after failover", async () => {
    const { tryOpenResolvedHtmlMatch } = await import("../src/renderer/widgets/htmlPreviewLink");
    const wbMod = await import("../src/renderer/store/workbenchStore");
    const nodeConn = await import("../src/renderer/store/nodeConnectionStore");
    const openedUrls: string[] = [];
    const prevWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = {
      synDesktop: {
        openExternal: async (url: string) => {
          openedUrls.push(url);
        },
      },
    };
    onTestFinished(() => {
      (globalThis as { window?: unknown }).window = prevWindow;
    });

    const nodeId = "node-b06-b07";
    const mintPayloads: Array<Record<string, unknown>> = [];
    const fakeClient = {
      activeOrigin: "http://backup-node.ts.net:18940",
      getActiveOrigin: () => "http://backup-node.ts.net:18940",
      request: vi.fn(async (route: string, _schema: unknown, init?: { body?: string }) => {
        expect(route).toBe("/api/preview-html/mint");
        mintPayloads.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return { path: "/api/preview-html/tok-123/", expiresAt: new Date(Date.now() + 60_000).toISOString() };
      }),
    };
    nodeConn.connections.set(nodeId, {
      client: fakeClient as unknown as ReturnType<typeof wbMod.client>,
      socket: { dispose: () => {} } as never,
    });
    nodeConn.useWorkbench.setState({
      nodes: {
        [nodeId]: {
          config: {
            nodeId,
            label: "Failover Node",
            baseUrl: "http://primary-dead.ts.net:18940",
            alternateUrls: ["http://backup-node.ts.net:18940"],
            token: "tok",
            isLocal: false,
          },
          status: "online",
        },
      },
    });
    onTestFinished(() => {
      nodeConn.connections.delete(nodeId);
    });
    const ok = tryOpenResolvedHtmlMatch({
      nodeId,
      projectId: "proj-1",
      threadId: "t-1",
      match: {
        relPath: "demo.html",
        absPath: "/home/dev/Desktop/demo.html",
        nodePath: "/home/dev/Desktop/demo.html",
        scope: "user_root",
      },
    });
    expect(ok).toBe(true);
    await vi.waitFor(() => expect(openedUrls).toHaveLength(1));
    expect(mintPayloads[0]).toEqual({ absPath: "/home/dev/Desktop/demo.html" });
    expect(openedUrls[0]).toBe("http://backup-node.ts.net:18940/api/preview-html/tok-123/");
  });
});
