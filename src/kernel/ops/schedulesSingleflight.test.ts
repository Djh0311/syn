import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearDoctorCaches, runDoctorChecks } from "../doctor";
import { IndexDb } from "../db";
import { getAppVersion } from "../../shared/serviceUnit";
import { getUnifiedSchedules, invalidateUnifiedSchedulesCache } from "./schedulesTable";

const tempDirs: string[] = [];

function makeTempDir(prefix: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  clearDoctorCaches();
  invalidateUnifiedSchedulesCache();
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("RC-13: Singleflight coalescing and fast paths", () => {
  it("coalesces 10-way concurrent getUnifiedSchedules calls to <= 1 crontab execution", async () => {
    const dir = makeTempDir("syn-sf-sched-");
    let crontabSpawns = 0;
    const runner = vi.fn(async (file: string, args: string[]) => {
      if (file === "crontab" && args[0] === "-l") {
        crontabSpawns++;
        await new Promise((r) => setTimeout(r, 25));
        return "0 * * * * /usr/local/bin/check.sh\n";
      }
      return "";
    });

    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        getUnifiedSchedules({
          platform: "linux",
          windowsLocal: false,
          dataDir: dir,
          osKind: "linux",
          cache: true,
          runner,
          timerNames: async () => [],
        }),
      ),
    );

    expect(crontabSpawns).toBe(1);
    expect(results).toHaveLength(10);
    for (const rows of results) {
      expect(rows).toHaveLength(1);
      expect(rows[0].name).toBe("/usr/local/bin/check.sh");
    }
  });

  it("doctor fast path caches remote node probes and runs < 180ms without blocking", async () => {
    const dir = makeTempDir("syn-doc-fast-");
    const db = new IndexDb(dir);
    db.sql.close();
    fs.mkdirSync(path.join(dir, "logs"), { recursive: true });
    fs.mkdirSync(path.join(dir, "versions"), { recursive: true });

    let remoteHits = 0;
    const remoteServer = http.createServer((req, res) => {
      remoteHits++;
      setTimeout(() => {
        if (req.url === "/api/health") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              machine: {
                machineId: "mac-remote",
                displayName: "Mac",
                hostname: "mac",
                osKind: "mac",
              },
              version: "0.2.6",
              epoch: "ep-1",
              seq: 1,
              uptimeMs: 10,
              protocolVersion: 1,
            }),
          );
          return;
        }
        res.writeHead(404).end();
      }, 220);
    });
    await new Promise<void>((resolve) => remoteServer.listen(0, "127.0.0.1", resolve));
    const port = (remoteServer.address() as { port: number }).port;
    const remoteUrl = `http://127.0.0.1:${port}`;

    try {
      const deps = {
        dataDir: dir,
        home: dir,
        kernelUrl: "http://127.0.0.1:9",
        gatewayUrl: "http://127.0.0.1:9",
        mcpUrl: "http://127.0.0.1:9",
        bridgeEndpoints: [{ label: "Mac", baseUrl: remoteUrl }],
        inspectBridge: () => ({ version: getAppVersion(), logonType: "S4U" }),
        entries: [],
        fast: true,
      };

      // Warm cache once (remote server intentionally delays 220ms)
      await runDoctorChecks(deps);
      expect(remoteHits).toBe(1);

      // Subsequent fast-path doctor checks complete well under 180ms with 0 extra remote probes
      const started = performance.now();
      const fastReport = await runDoctorChecks(deps);
      const elapsedMs = performance.now() - started;

      expect(elapsedMs).toBeLessThan(180);
      expect(remoteHits).toBe(1);
      expect(fastReport.checks.find((c) => c.id === "bridge_e2e")?.status).toBe("ok");

      // Explicit force: true bypasses cache and probes live again
      await runDoctorChecks({ ...deps, force: true, fast: false });
      expect(remoteHits).toBe(2);
    } finally {
      await new Promise<void>((resolve) => {
        remoteServer.close(() => resolve());
        remoteServer.closeAllConnections();
      });
    }
  });
});
