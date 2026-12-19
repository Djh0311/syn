import { createCipheriv, createHmac, randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { readLocalCallerToken } from "../infra/localCallerToken";
import { invoke } from "./workbench";

const execFileAsync = promisify(execFile);

const cleanupDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("v0.2.7 S1-A CLI boundary, verbatim JSON, and cached staleness", () => {
  it("clears prohibited L4->L3 imports in workbench.ts and synCli.ts", () => {
    const workbenchSrc = fs.readFileSync(path.resolve("src/cli/workbench.ts"), "utf8");
    const synCliSrc = fs.readFileSync(path.resolve("src/cli/synCli.ts"), "utf8");

    expect(workbenchSrc).not.toMatch(/\.\.\/kernel\//);
    expect(synCliSrc).not.toMatch(/\.\.\/account-gateway\/syncBundle/);
    expect(synCliSrc).not.toMatch(/\.\.\/kernel\/db["']/);
    expect(synCliSrc).not.toMatch(/\.\.\/kernel\/config["']/);
    expect(synCliSrc).not.toMatch(/\.\.\/kernel\/redlineGate["']/);
    expect(synCliSrc).not.toContain("new IndexDb");
  });

  it("reads sealed CLI caller token from auth.json without kernel imports", () => {
    const dir = makeTempDir("syn-s1a-cli-tok-");
    const machineId = "machine-cli-test";
    const sealBytes = randomBytes(32);
    fs.writeFileSync(path.join(dir, "machine.json"), JSON.stringify({ machineId }));
    fs.writeFileSync(path.join(dir, "auth.seal"), sealBytes);

    const rawToken = "syn_cli_local_token_abc123";
    const salt = randomBytes(16).toString("hex");
    const hash = createHmac("sha256", Buffer.from(salt, "hex")).update(rawToken).digest("hex");
    const key = createHmac("sha256", sealBytes).update(machineId).digest();
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from("cli"));
    const ciphertext = Buffer.concat([cipher.update(rawToken, "utf8"), cipher.final()]).toString("base64");
    const tag = cipher.getAuthTag().toString("base64");

    fs.writeFileSync(
      path.join(dir, "auth.json"),
      JSON.stringify({
        version: 2,
        tokens: [
          {
            id: "cli-1",
            caller: "cli",
            label: "cli",
            prefix: rawToken.slice(0, 8),
            salt,
            hash,
            createdAt: new Date().toISOString(),
          },
        ],
        localSealed: {
          cli: {
            alg: "aes-256-gcm",
            iv: iv.toString("base64"),
            tag,
            ciphertext,
          },
        },
      }),
    );

    expect(readLocalCallerToken(dir, "cli")).toBe(rawToken);
  });

  it("F-001: preserves presigned URLs (?sig=, ?token=, uploadUrl) 100% verbatim in CLI --json output", async () => {
    const dir = makeTempDir("syn-s1a-cli-json-");
    const expectedUploadUrl = "https://uploads.example.com/pkg.tgz?sig=ExactSignature98765&token=PresignedBearerValue&Expires=1893456000";
    const expectedDownloadUrl = "https://cdn.example.com/item?X-Amz-Signature=deadbeef1234&sig=keep-me";
    const kernel = http.createServer((req, res) => {
      if (req.url === "/api/capabilities/ops_backup_card/invoke") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            idempotentReplay: false,
            result: {
              ok: true,
              uploadUrl: expectedUploadUrl,
              artifacts: [{ name: "bundle", downloadUrl: expectedDownloadUrl }],
            },
          }),
        );
        return;
      }
      res.writeHead(404).end(JSON.stringify({ error: "not found" }));
    });
    await new Promise<void>((resolve) => kernel.listen(0, "127.0.0.1", () => resolve()));
    const port = (kernel.address() as { port: number }).port;

    try {
      const res = await execFileAsync(
        process.execPath,
        ["dist/main/syn.cjs", "ops", "backup-card", "--url", `http://127.0.0.1:${port}`, "--data-dir", dir, "--json"],
        {
          encoding: "utf8",
          env: { HOME: dir, TMPDIR: dir, PATH: process.env.PATH, SYN_V2_AUTH_TOKEN: "test-tok", NODE_NO_WARNINGS: "1" },
          timeout: 15000,
        },
      );
      const parsed = JSON.parse(res.stdout) as { uploadUrl: string; artifacts: Array<{ downloadUrl: string }> };
      expect(parsed.uploadUrl).toBe(expectedUploadUrl);
      expect(parsed.artifacts[0]?.downloadUrl).toBe(expectedDownloadUrl);
    } finally {
      await new Promise<void>((resolve) => kernel.close(() => resolve()));
    }
  });

  it("F-048: workbench list_nodes marks offline probe-cache fallback with source=cached, observedAt, and staleness", async () => {
    const dir = makeTempDir("syn-s1a-wb-");
    const freshAt = new Date().toISOString();
    const staleAt = new Date(Date.now() - 90 * 60_000).toISOString();
    fs.writeFileSync(
      path.join(dir, "nodes.json"),
      JSON.stringify([
        { nodeId: "node-fresh", label: "Mac Fresh", baseUrl: "http://100.64.0.10:3210", token: "", isLocal: true },
        { nodeId: "node-stale", label: "Mac Stale", baseUrl: "http://100.64.0.11:3210", token: "", isLocal: false },
      ]),
    );
    // Grab an unused ephemeral port so remote HTTP call fails immediately and triggers local cached fallback
    const probe = http.createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", () => resolve()));
    const deadPort = (probe.address() as { port: number }).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));

    fs.mkdirSync(path.join(dir, "modules/machines"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "modules/machines/probe-cache.json"),
      JSON.stringify([
        {
          nodeId: "node-fresh",
          label: "Mac Fresh",
          baseUrl: `http://127.0.0.1:${deadPort}`,
          isLocal: true,
          online: true,
          version: "0.2.7",
          lastProbedAt: freshAt,
          authorized: true,
        },
        {
          nodeId: "node-stale",
          label: "Mac Stale",
          baseUrl: "http://100.64.0.11:3210",
          isLocal: false,
          online: true,
          version: "0.2.7",
          lastProbedAt: staleAt,
          authorized: true,
        },
      ]),
    );

    const list = (await invoke("list_nodes", {}, "cli", {
      dataDir: dir,
      url: `http://127.0.0.1:${deadPort}`,
    })) as Array<{ nodeId: string; source: string; observedAt: string | null; stale: boolean; authorized: boolean | null }>;

    expect(list).toHaveLength(2);
    const fresh = list.find((n) => n.nodeId === "node-fresh")!;
    const stale = list.find((n) => n.nodeId === "node-stale")!;
    expect(fresh.source).toBe("cached");
    expect(fresh.observedAt).toBe(freshAt);
    expect(fresh.stale).toBe(false);
    expect(stale.source).toBe("cached");
    expect(stale.observedAt).toBe(staleAt);
    expect(stale.stale).toBe(true);
  });

  it("F-018: fails closed when remote --url kernel rejects backup write without silent local fallback", async () => {
    const dir = makeTempDir("syn-s1a-backup-fail-");
    const kernel = http.createServer((req, res) => {
      if (req.url === "/api/capabilities/ops_backup_run/invoke") {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "remote kernel refused backup write", code: "backup_remote_failed" }));
        return;
      }
      res.writeHead(404).end(JSON.stringify({ error: "not found" }));
    });
    await new Promise<void>((resolve) => kernel.listen(0, "127.0.0.1", () => resolve()));
    const port = (kernel.address() as { port: number }).port;

    try {
      const failure = await execFileAsync(
        process.execPath,
        ["dist/main/syn.cjs", "backup", "run", "--url", `http://127.0.0.1:${port}`, "--data-dir", dir, "--json"],
        {
          encoding: "utf8",
          env: { HOME: dir, TMPDIR: dir, PATH: process.env.PATH, SYN_V2_AUTH_TOKEN: "test-tok", NODE_NO_WARNINGS: "1" },
          timeout: 15000,
        },
      ).then(
        () => {
          throw new Error("Expected CLI backup run to fail closed");
        },
        (err: { code?: number; stderr?: string; stdout?: string }) => err,
      );
      expect(failure.code).toBe(1);
      const errJson = JSON.parse(failure.stderr || failure.stdout || "{}") as { error: string; code?: string };
      expect(errJson.error).toContain("remote kernel refused backup write");
      expect(fs.readdirSync(dir)).toEqual([]);
    } finally {
      await new Promise<void>((resolve) => kernel.close(() => resolve()));
    }
  });
});
