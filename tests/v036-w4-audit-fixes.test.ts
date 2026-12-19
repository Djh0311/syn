// @vitest-environment happy-dom
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { evaluateOperationalGavel, evaluateOpsServiceGavel } from "../src/infra/gateway/gavelGate";
import { saveJson } from "../src/kernel/config";
import { MarkdownStore } from "../src/kernel/memory/index";
import { isCenterVaultOrigin, isDefaultCenterRemote, normalizeRemoteUrl } from "../src/kernel/memory/kbGitSync";
import { opsContext, opsView, scanFleetMachines } from "../src/kernel/modules/machinesOpsRead";
import { quoteRemoteArg, runRemoteOpsCommand, runRemoteOpsCommandWithInput } from "../src/kernel/ops/io";
import { executeIntelRadarQuery } from "../src/kernel/ops/serviceActions";
import { redactPreSerializedBuffer } from "../src/kernel/server";
import { runMacDetachedSwitch, type MacFsOps } from "../src/kernel/upgrade/macUpdater";
import { runWslDetachedSwitch } from "../src/kernel/upgrade/wslUpdater";
import { collectAllowedOpsHosts, collectDefaultScanTargets } from "../src/kernel/userEnvConfig";
import { OpsComputePanels } from "../src/renderer/features/ops/OpsComputePanels";
import { OpsDeviceDrawer } from "../src/renderer/features/ops/OpsDeviceDrawer";
import * as roomsClient from "../src/renderer/store/roomsClient";
import {
  applyWsEvent,
  refreshNodeRooms,
  resetRoomsStoreForTests,
  useNodeRoomSummaries,
} from "../src/renderer/store/roomsStore";
import * as workbenchStore from "../src/renderer/store/workbenchStore";
import type { DiscussionRoomSummary } from "../src/shared/contracts/rooms";
import type { CapabilityCatalogResponse, FleetDeviceDetail } from "../src/shared/protocol";
import { createRedactionExit } from "../src/shared/redaction";
import type { RemoteKernelClient } from "../src/shared/remoteClient";
import { fixture } from "./kernelFixture";
import { ensureTestStorage } from "./testStorage";

function makeTempDir(prefix = "syn-v036-w4-audit-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function rawHttpRequest(opts: {
  port: number;
  method: string;
  path: string;
  headers?: Record<string, string>;
}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: opts.port,
        method: opts.method,
        path: opts.path,
        headers: opts.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function makeRoomSummary(roomId: string, title = `讨论组 ${roomId}`): DiscussionRoomSummary {
  const now = "2026-12-11T00:00:00.000Z";
  return {
    roomId,
    title,
    topic: title,
    mode: "blind",
    members: [],
    archived: false,
    messageCount: 0,
    trimmedCount: 0,
    createdAt: now,
    updatedAt: now,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  resetRoomsStoreForTests();
});

describe("v0.36 Wave 4 Carbon local audit fix regressions", () => {
  it("[P1-1] rejects oauth/callback URL-parser differentials while allowing exact OAuth callback endpoints", async () => {
    const f = await fixture();
    const port = Number(new URL(f.url).port);

    const hashSpoof = await rawHttpRequest({
      port,
      method: "GET",
      path: "/api/health#/oauth/callback",
      headers: {
        host: `127.0.0.1:${port}`,
        origin: "https://evil.example.test",
        "sec-fetch-site": "cross-site",
      },
    });
    expect(hashSpoof.status).toBe(403);

    const nestedRouteSpoof = await rawHttpRequest({
      port,
      method: "GET",
      path: "/api/threads/oauth/callback",
      headers: {
        host: `127.0.0.1:${port}`,
        origin: "https://evil.example.test",
        "sec-fetch-site": "cross-site",
      },
    });
    expect(nestedRouteSpoof.status).toBe(403);

    const rootCallback = await rawHttpRequest({
      port,
      method: "GET",
      path: "/oauth/callback?code=1",
      headers: {
        host: `127.0.0.1:${port}`,
        origin: "https://idp.example.test",
        "sec-fetch-site": "cross-site",
      },
    });
    expect(rootCallback.status).not.toBe(403);

    const mcpCallback = await rawHttpRequest({
      port,
      method: "GET",
      path: "/api/mcp/oauth/callback?code=1",
      headers: {
        host: `127.0.0.1:${port}`,
        origin: "https://idp.example.test",
        "sec-fetch-site": "cross-site",
      },
    });
    expect(mcpCallback.status).not.toBe(403);
  });

  it("[P1-2] redacts JSON-escaped cog_* and new1_* tokens in businessJson and redactPreSerializedBuffer without false positives", () => {
    const exit = createRedactionExit("kernel");
    const cogToken = "cog_1234567890abcdefghij";
    const new1Token = "new1_1234567890abcdefghij";
    const identifierToken = "mycog_1234567890abcdefghij";
    const escapedBackslashLiteral = `\\ncog_1234567890abcdefghij`;

    const res1 = JSON.parse(exit.businessJson({ text: `line1\n${cogToken}` })) as { text: string };
    expect(res1.text).toBe("line1\n[REDACTED]");
    expect(res1.text).not.toContain(cogToken);

    const res2 = JSON.parse(exit.businessJson({ text: `a\t${new1Token}` })) as { text: string };
    expect(res2.text).toBe("a\t[REDACTED]");
    expect(res2.text).not.toContain(new1Token);

    const resSafe = JSON.parse(
      exit.businessJson({ ident: identifierToken, literal: escapedBackslashLiteral }),
    ) as { ident: string; literal: string };
    expect(resSafe.ident).toBe(identifierToken);
    expect(resSafe.literal).toBe(escapedBackslashLiteral);

    const preSerialized = Buffer.from(
      JSON.stringify({
        escapedNewline: `line1\n${cogToken}`,
        escapedTab: `a\t${new1Token}`,
        safeIdent: identifierToken,
        safeLiteral: escapedBackslashLiteral,
      }),
      "utf8",
    );
    const parsedBuf = JSON.parse(redactPreSerializedBuffer(preSerialized).toString("utf8")) as Record<string, string>;
    expect(parsedBuf.escapedNewline).toBe("line1\n[REDACTED]");
    expect(parsedBuf.escapedTab).toBe("a\t[REDACTED]");
    expect(parsedBuf.safeIdent).toBe(identifierToken);
    expect(parsedBuf.safeLiteral).toBe(escapedBackslashLiteral);

    const rawUnicodeEscapedBuf = Buffer.from(`{"escapedUnicode":"a\\u000a${cogToken}"}`, "utf8");
    const parsedUnicodeBuf = JSON.parse(redactPreSerializedBuffer(rawUnicodeEscapedBuf).toString("utf8")) as {
      escapedUnicode: string;
    };
    expect(parsedUnicodeBuf.escapedUnicode).toBe("a\n[REDACTED]");
  });

  it("[P2-6] preserves nested Error fields in businessJson fast-path and redacts secrets inside error.message", () => {
    const exit = createRedactionExit("kernel");
    const err = new Error("disk full");
    const parsed = JSON.parse(exit.businessJson({ error: err })) as {
      error: { name: string; message: string; stack?: string };
    };
    expect(parsed.error.name).toBe("Error");
    expect(parsed.error.message).toBe("disk full");
    expect(parsed.error.stack).toContain("disk full");

    const secretErr = new Error("failed with cog_1234567890abcdefghij");
    const parsedSecret = JSON.parse(exit.businessJson({ items: [{ err: secretErr }] })) as {
      items: Array<{ err: { name: string; message: string; stack?: string } }>;
    };
    expect(parsedSecret.items[0]?.err.name).toBe("Error");
    expect(parsedSecret.items[0]?.err.message).toBe("failed with [REDACTED]");
    expect(parsedSecret.items[0]?.err.stack).not.toContain("cog_1234567890abcdefghij");
  });

  it("[P1-3] preserves POSIX ~/ expansion in quoteRemoteArg and remote SSH command builders while quoting unsafe payloads", async () => {
    expect(quoteRemoteArg("~")).toBe("~");
    expect(quoteRemoteArg("~/syn-kb/kb_write.py")).toBe("~/syn-kb/kb_write.py");
    expect(quoteRemoteArg("~/dir with space/a.py")).toBe("~/'dir with space/a.py'");
    expect(quoteRemoteArg("~/$(whoami)")).toBe("~/'$(whoami)'");
    expect(() => quoteRemoteArg("bad\0arg")).toThrow();

    const dir = makeTempDir();
    saveJson(path.join(dir, "settings.json"), {
      ops: { remoteMachines: [{ id: "srv-ssh", host: "srv-ssh" }] },
    });

    const recordedCmds: string[] = [];
    await runRemoteOpsCommand(
      "srv-ssh",
      ["python3", "~/syn-kb/kb_write.py", "~/dir with space/a.py", "~/$(whoami)"],
      {
        dataDir: dir,
        detailedRunner: async (_file, args) => {
          recordedCmds.push(args.at(-1) ?? "");
          return { ok: true, code: 0, stdout: "ok", stderr: "" };
        },
      },
    );
    expect(recordedCmds[0]).toBe("python3 ~/syn-kb/kb_write.py ~/'dir with space/a.py' ~/'$(whoami)'");

    const recordedInputCmds: string[] = [];
    await runRemoteOpsCommandWithInput(
      "srv-ssh",
      ["python3", "~/syn-kb/kb_write.py", "v1", "~/$(whoami)"],
      "payload",
      {
        dataDir: dir,
        inputRunner: async (_file, args) => {
          recordedInputCmds.push(args.at(-1) ?? "");
          return { ok: true, code: 0, stdout: "ok", stderr: "", timedOut: false };
        },
      },
    );
    expect(recordedInputCmds[0]).toBe("python3 ~/syn-kb/kb_write.py v1 ~/'$(whoami)'");
  });

  it("[P2-4] splits collectDefaultScanTargets from collectAllowedOpsHosts, excluding -ts fallbacks and HTTP-only nodes", async () => {
    const dir = makeTempDir();
    saveJson(path.join(dir, "settings.json"), {
      ops: {
        remoteMachines: [
          { id: "node-http-only", name: "HTTP Paired" },
          { id: "srv-primary", host: "srv-primary", fallbackHost: "srv-primary-ts" },
        ],
        sshFallbackHosts: {
          "srv-primary": "srv-primary-ts",
        },
      },
    });
    saveJson(path.join(dir, "nodes.json"), [
      { nodeId: "paired-http-node", label: "Paired", baseUrl: "http://100.64.1.2:18940", isLocal: false },
    ]);

    const targets = collectDefaultScanTargets(dir, "wsl");
    expect(targets).toEqual(["win-wsl", "windows-tasks", "srv-primary"]);
    expect(collectDefaultScanTargets(dir, "mac")).toEqual(["mac", "srv-primary"]);
    expect(targets).not.toContain("srv-primary-ts");
    expect(targets).not.toContain("node-http-only");
    expect(targets).not.toContain("paired-http-node");

    const allowed = collectAllowedOpsHosts(dir);
    expect(allowed.has("srv-primary")).toBe(true);
    expect(allowed.has("srv-primary-ts")).toBe(true);
    expect(allowed.has("node-http-only")).toBe(true);

    const kbDir = path.join(dir, "kb");
    fs.mkdirSync(kbDir, { recursive: true });
    const attemptedHosts: string[] = [];
    const ctx = {
      dir,
      machine: { machineId: "m-local", displayName: "Local", hostname: "local", osKind: "linux" as const },
      memory: { kbDir },
      opsDeps: {
        now: () => new Date("2026-12-11T00:00:00.000Z"),
        exec: async (_file: string, args: string[]) => {
          const sshHost = args.find((a) => !a.startsWith("-") && a !== "ssh");
          if (sshHost) attemptedHosts.push(sshHost);
          return "";
        },
      },
      db: { projects: () => [] },
    } as never;

    const result = await scanFleetMachines(ctx, opsView(opsContext(ctx)));
    expect(result.scanned).toEqual(["srv-primary"]);
    expect(result.failed).toEqual([]);
    expect(attemptedHosts).not.toContain("srv-primary-ts");
    expect(attemptedHosts).not.toContain("node-http-only");
    expect(attemptedHosts).not.toContain("paired-http-node");
  });

  it("[F-A03] detects center vault only via explicit marker or config and keeps private SSH git repos writable local", () => {
    const scpCenter = "gituser@primary.example.test:/srv/kb.git";
    expect(isDefaultCenterRemote(scpCenter, scpCenter)).toBe(true);
    expect(isDefaultCenterRemote(normalizeRemoteUrl(scpCenter), "GITUSER@PRIMARY.EXAMPLE.TEST:/srv/kb.git/")).toBe(true);
    expect(isDefaultCenterRemote(scpCenter)).toBe(false);
    expect(isDefaultCenterRemote("git@nas:/srv/personal-notes.git")).toBe(false);
    expect(isDefaultCenterRemote("git@github.com:org/repo.git", scpCenter)).toBe(false);

    const initGitOrigin = (dir: string, origin: string) => {
      fs.mkdirSync(dir, { recursive: true });
      execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
      fs.writeFileSync(path.join(dir, "工作流.md"), "# 工作流\n\n基线\n");
      execFileSync("git", ["add", "工作流.md"], { cwd: dir, stdio: "ignore" });
      execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-m", "seed"], {
        cwd: dir,
        stdio: "ignore",
      });
      execFileSync("git", ["remote", "add", "origin", origin], { cwd: dir, stdio: "ignore" });
    };

    // 1. Ordinary private SSH git repos without syn.centerVault or kbPrimary stay writable local mode.
    for (const privateRemote of [
      "git@nas:/srv/personal-notes.git",
      "ssh://git@git.company.internal/team/notes.git",
    ]) {
      const kbDir = makeTempDir("syn-v036-private-ssh-kb-");
      const dataDir = makeTempDir("syn-v036-private-ssh-data-");
      initGitOrigin(kbDir, privateRemote);
      expect(isCenterVaultOrigin(kbDir, dataDir)).toBe(false);
      const store = new MarkdownStore(dataDir, kbDir);
      expect(store.getStorageMode()).toBe("local");
      const change = store.writeDoc("工作流.md", "# 工作流\n\n普通私有 SSH 笔记可写\n", {
        by: "f-a03",
        summary: "local write",
      });
      expect(change.paths).toContain("工作流.md");
    }

    // 2. Explicit [syn] centerVault = true marker triggers center vault detection even without dataDir.
    const markedKb = makeTempDir("syn-v036-marked-kb-");
    initGitOrigin(markedKb, scpCenter);
    execFileSync("git", ["config", "syn.centerVault", "true"], { cwd: markedKb, stdio: "ignore" });
    expect(isCenterVaultOrigin(markedKb)).toBe(true);

    // 3. Explicit .vault-index/sync-status.json marker triggers center vault detection.
    const statusMarkedKb = makeTempDir("syn-v036-syncstatus-kb-");
    initGitOrigin(statusMarkedKb, "git@nas:/srv/notes.git");
    fs.mkdirSync(path.join(statusMarkedKb, ".vault-index"), { recursive: true });
    fs.writeFileSync(path.join(statusMarkedKb, ".vault-index", "sync-status.json"), '{"state":"up_to_date"}\n');
    expect(isCenterVaultOrigin(statusMarkedKb)).toBe(true);

    // 4. Configured kbPrimary (even enabled: false) and kbPublishRemote match originUrl when dataDir is provided.
    const cfgKb = makeTempDir("syn-v036-cfg-kb-");
    const cfgData = makeTempDir("syn-v036-cfg-data-");
    initGitOrigin(cfgKb, scpCenter);
    saveJson(path.join(cfgData, "settings.json"), {
      kbPrimary: { host: "primary.example.test", enabled: false },
    });
    expect(isCenterVaultOrigin(cfgKb, cfgData)).toBe(true);
    expect(new MarkdownStore(cfgData, cfgKb).getStorageMode()).toBe("fail-safe");

    const pubData = makeTempDir("syn-v036-pub-data-");
    saveJson(path.join(pubData, "settings.json"), { kbPublishRemote: scpCenter });
    expect(isCenterVaultOrigin(cfgKb, pubData)).toBe(true);
  });

  it("[Boss Golden Rule #1 Race] preserves WS room-updated(created) and deleted mutations during in-flight refreshNodeRooms", async () => {
    ensureTestStorage();
    resetRoomsStoreForTests();

    let resolveSlowList!: (items: DiscussionRoomSummary[]) => void;
    const slowListPromise = new Promise<DiscussionRoomSummary[]>((resolve) => {
      resolveSlowList = resolve;
    });
    vi.spyOn(roomsClient, "listRooms").mockReturnValueOnce(slowListPromise);

    let container = document.createElement("div");
    let root: Root = createRoot(container);
    let latestSummaries: Record<string, ReturnType<typeof useNodeRoomSummaries>[string]> = {};
    function Probe() {
      latestSummaries = useNodeRoomSummaries();
      return h("div");
    }
    await act(async () => {
      root.render(h(Probe));
    });

    const nodeId = "n-local";
    let refreshPromise!: Promise<void>;
    await act(async () => {
      refreshPromise = refreshNodeRooms(nodeId, { force: true });
      await Promise.resolve();
    });

    const createdSummary = makeRoomSummary("mcp-new", "MCP 新建讨论组");
    await act(async () => {
      applyWsEvent(nodeId, {
        type: "room-updated",
        roomId: "mcp-new",
        action: "created",
        summary: createdSummary,
      });
    });
    expect(latestSummaries[nodeId]?.items.map((r) => r.roomId)).toEqual(["mcp-new"]);

    await act(async () => {
      resolveSlowList([]);
      await refreshPromise;
    });

    expect(latestSummaries[nodeId]?.items.map((r) => r.roomId)).toEqual(["mcp-new"]);
    expect(latestSummaries[nodeId]?.items[0]?.title).toBe("MCP 新建讨论组");

    // Also verify WS deletion during an in-flight refresh prevents deleted room from reappearing.
    let resolveSecondList!: (items: DiscussionRoomSummary[]) => void;
    const secondListPromise = new Promise<DiscussionRoomSummary[]>((resolve) => {
      resolveSecondList = resolve;
    });
    vi.spyOn(roomsClient, "listRooms").mockReturnValueOnce(secondListPromise);

    await act(async () => {
      refreshPromise = refreshNodeRooms(nodeId, { force: true });
      await Promise.resolve();
    });
    await act(async () => {
      applyWsEvent(nodeId, {
        type: "room-updated",
        roomId: "old-room",
        action: "deleted",
      });
    });
    await act(async () => {
      resolveSecondList([makeRoomSummary("old-room", "已删除旧组"), createdSummary]);
      await refreshPromise;
    });
    expect(latestSummaries[nodeId]?.items.map((r) => r.roomId)).toEqual(["mcp-new"]);

    await act(async () => {
      root.unmount();
    });
  });

  it("[F-A02] enforces ops.protectedPaths and ops.protectedServices inside runMacDetachedSwitch and runWslDetachedSwitch before mutation", async () => {
    const macDataDir = makeTempDir("syn-v036-mac-prot-");
    saveJson(path.join(macDataDir, "settings.json"), {
      ops: {
        protectedPaths: ["/opt/protected-apps"],
        protectedServices: ["syn.kernel"],
      },
    });
    const macExec = vi.fn();
    const macRename = vi.fn();
    const macRm = vi.fn();
    const macFs: MacFsOps = {
      existsSync: () => true,
      isDirectory: () => true,
      isSymlink: () => false,
      renameSync: macRename,
      rmSync: macRm,
      readdirNames: () => [],
      readTextIfExists: () => "",
    };
    await expect(
      runMacDetachedSwitch({
        dataDir: macDataDir,
        sourceAppPath: "/tmp/staged/syn-v2.app",
        targetAppPath: "/opt/protected-apps/syn-v2.app",
        targetVersion: "0.3.6",
        fsImpl: macFs,
        execImpl: macExec,
      }),
    ).rejects.toThrow(/受保护路径/);
    await expect(
      runMacDetachedSwitch({
        dataDir: macDataDir,
        sourceAppPath: "/tmp/staged/syn-v2.app",
        targetAppPath: "/Applications/syn-v2.app",
        targetVersion: "0.3.6",
        launchAgentLabels: ["syn.kernel"],
        fsImpl: macFs,
        execImpl: macExec,
      }),
    ).rejects.toThrow(/禁止操作/);
    expect(macExec).not.toHaveBeenCalled();
    expect(macRename).not.toHaveBeenCalled();
    expect(macRm).not.toHaveBeenCalled();

    const wslPathDir = makeTempDir("syn-v036-wsl-prot-path-");
    saveJson(path.join(wslPathDir, "settings.json"), {
      ops: {
        protectedPaths: ["/srv/protected-candidate"],
      },
    });
    const wslExec = vi.fn();
    const wslApply = vi.fn();
    await expect(
      runWslDetachedSwitch({
        dataDir: wslPathDir,
        targetVersion: "0.3.6",
        candidateDir: "/srv/protected-candidate/build",
        execFileImpl: wslExec,
        applyVersionImpl: wslApply,
      }),
    ).rejects.toThrow(/受保护/);

    const wslSvcDir = makeTempDir("syn-v036-wsl-prot-svc-");
    saveJson(path.join(wslSvcDir, "settings.json"), {
      ops: {
        protectedServices: ["syn-kernel.service"],
      },
    });
    await expect(
      runWslDetachedSwitch({
        dataDir: wslSvcDir,
        targetVersion: "0.3.6",
        services: ["syn-kernel.service"],
        execFileImpl: wslExec,
        applyVersionImpl: wslApply,
      }),
    ).rejects.toThrow(/禁止操作/);
    expect(wslExec).not.toHaveBeenCalled();
    expect(wslApply).not.toHaveBeenCalled();
  });

  it("[F-A04] passes custom timers to systemctl list-timers for intelRadar status and timers actions", async () => {
    const dataDir = makeTempDir("syn-v036-radar-timers-");
    saveJson(path.join(dataDir, "settings.json"), {
      ops: {
        remoteMachines: [{ id: "radar-box", host: "radar.internal" }],
        remoteServices: {
          intelRadar: {
            machine: "radar-box",
            timers: ["my-radar-a.timer", "my-radar-b.timer"],
          },
        },
      },
    });
    const cmds: string[] = [];
    const runner = vi.fn(async (_file: string, args: string[]) => {
      cmds.push(args.at(-1) ?? "");
      return "NEXT LEFT\n";
    });
    const statusRes = await executeIntelRadarQuery({ action: "status" }, { dataDir, runner });
    const timersRes = await executeIntelRadarQuery({ action: "timers" }, { dataDir, runner });
    expect(statusRes.ok).toBe(true);
    expect(timersRes.ok).toBe(true);
    expect(cmds).toEqual([
      "systemctl list-timers --all --no-pager my-radar-a.timer my-radar-b.timer",
      "systemctl list-timers --all --no-pager my-radar-a.timer my-radar-b.timer",
    ]);
  });

  it("[F-B02] renders per-device services cleanly inside OpsDeviceDrawer without duplicating service rows and enforces gpu-gateway-v2 428 gavel", async () => {
    const at = "2026-12-11T00:00:00.000Z";
    const devices: FleetDeviceDetail[] = [
      {
        id: "node-a",
        name: "Alpha Host",
        scanFile: null,
        scannedAt: at,
        ageMs: 0,
        freshness: "fresh",
        status: "ok",
        uptime: "1d",
        issues: [],
        services: {
          core: ["clip-hub.service", "intel-radar-collect.service", "gpu-gateway-v2.service", "custom-worker.service"],
        },
        timers: [],
        crons: [],
        ports: [],
        unclaimedPorts: [],
        diff: { prevScanDate: null, added: [], removed: [] },
        source: "raw_scan",
      },
      {
        id: "node-b",
        name: "Beta Host",
        scanFile: null,
        scannedAt: at,
        ageMs: 0,
        freshness: "fresh",
        status: "ok",
        uptime: "1d",
        issues: [],
        services: {
          core: ["clip-hub.service", "intel-radar-collect.service", "gpu-gateway-v2.service"],
        },
        timers: [],
        crons: [],
        ports: [],
        unclaimedPorts: [],
        diff: { prevScanDate: null, added: [], removed: [] },
        source: "raw_scan",
      },
    ];
    const api = {
      opsDevices: vi.fn(async () => ({ devices, missedJobs: [] })),
      opsDeviceDetail: vi.fn(async (id: string) => devices.find((d) => d.id === id)!),
    };
    vi.spyOn(workbenchStore, "governanceClient").mockReturnValue(api as unknown as RemoteKernelClient);

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    await act(async () => {
      root.render(
        h(OpsDeviceDrawer, {
          id: "local-1",
          device: "node-b",
          close: vi.fn(),
          now: Date.parse(at),
          onOpenServiceLog: vi.fn(),
        }),
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const drawerText = document.body.textContent ?? "";
    expect(drawerText).toContain("Beta Host");
    expect(drawerText.match(/intel-radar-collect\.service/g)).toHaveLength(1);
    expect(drawerText.match(/gpu-gateway-v2\.service/g)).toHaveLength(1);
    expect(drawerText.match(/clip-hub\.service/g)).toHaveLength(1);
    expect(drawerText).not.toContain("custom-worker.service");

    await act(async () => {
      root.unmount();
    });
    container.remove();

    // Backend gavel enforcement for gpu-gateway-v2 remains active.
    expect(
      evaluateOpsServiceGavel({
        host: "node-b",
        source: "systemd-system",
        target: "gpu-gateway-v2.service",
        action: "restart",
      }),
    ).toMatchObject({ category: "architecture_or_service_switch" });
    expect(
      evaluateOperationalGavel({ mutating: true, command: "systemctl restart gpu-gateway-v2.service" }),
    ).toMatchObject({ category: "architecture_or_service_switch" });
  });

  it("[Carbon-R3-P1] renders unconfigured compute panels honestly without phantom remote cards or private hardcoding", async () => {
    const api = {
      request: vi.fn(async () => ({
        g4: { configured: false, online: false, nodeCount: 0, balanceUsd: null, hourlyRateUsd: null, vramUsedGb: null, vramTotalGb: null, note: null },
        simular: { configured: false, online: false, activeSandboxes: 0, queuedJobs: 0, note: null },
        instabox: { configured: false, online: false, runningBoxes: 0, imageCount: 0, note: null },
        updatedAt: "2026-12-11T00:00:00.000Z",
      })),
    };
    vi.spyOn(workbenchStore, "governanceClient").mockReturnValue(api as unknown as RemoteKernelClient);

    const container = document.createElement("div");
    const root: Root = createRoot(container);
    await act(async () => {
      root.render(h(OpsComputePanels, { id: "local-1" }));
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const text = container.textContent ?? "";
    expect(text).toContain("G4 GPU 算力集群");
    expect(text).toContain("Simular Box");
    expect(text).toContain("InstaBox");
    expect(text).toContain("未配置");
    expect(container.querySelector('[title="remote"]')).toBeNull();
    await act(async () => {
      root.unmount();
    });
  });
});
