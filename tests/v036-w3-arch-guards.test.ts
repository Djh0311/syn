import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error verify-arch.mjs is an untyped ESM script
import { runVerifyArch } from "../scripts/verify-arch.mjs";

const tempDirs: string[] = [];

function makeFixtureRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-v036-w3-arch-"));
  tempDirs.push(dir);
  for (const sub of [
    "src/shared",
    "src/shared/protocol",
    "src/shared/contracts",
    "src/infra",
    "src/kernel/modules",
    "src/kernel/rooms",
    "src/kernel/memory",
    "src/account-gateway",
    "src/cli",
    "src/mcp",
    "src/renderer/store",
    "src/renderer/components",
    "scripts",
  ]) {
    fs.mkdirSync(path.join(dir, sub), { recursive: true });
  }
  fs.writeFileSync(path.join(dir, "src/shared/protocol.ts"), "export const PROTOCOL_VERSION = 1;\n");
  fs.copyFileSync(
    path.resolve(process.cwd(), "src/shared/renewalOwnership.ts"),
    path.join(dir, "src/shared/renewalOwnership.ts"),
  );
  fs.writeFileSync(
    path.join(dir, "src/kernel/db.ts"),
    [
      "export const CURRENT_DB_SCHEMA_VERSION = 1;",
      ...Array.from({ length: 8 }, (_, i) => `CREATE TABLE IF NOT EXISTS t${i}(id TEXT);`),
    ].join("\n") + "\n",
  );
  return dir;
}

function makeLines(count: number): string {
  return Array.from({ length: count }, (_, i) => `export const line_${i} = ${i};`).join("\n") + "\n";
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("v0.3.6-W3 arch guards: zero large-file exemptions & single-writer boundaries", () => {
  it("file-size-ratchet: removes all >1200 legacy exemptions and hard-locks every business file to <=1200 lines", () => {
    const repo = makeFixtureRepo();
    const formerlyGrandfathered = [
      "src/shared/protocol.ts",
      "src/shared/desktopUpgrade.ts",
      "src/shared/remoteClient.ts",
      "src/renderer/components/OpsView.tsx",
      "src/renderer/components/AccountManagerPanel.tsx",
      "src/renderer/App.tsx",
      "src/account-gateway/mcpHub.ts",
      "src/account-gateway/pluginHost.ts",
      "src/kernel/modules/machines.ts",
      "src/kernel/memory/markdownStore.ts",
    ];

    for (const rel of formerlyGrandfathered) {
      const target = path.join(repo, rel);
      const isProtocol = rel === "src/shared/protocol.ts";
      const header = isProtocol ? "export const PROTOCOL_VERSION = 1;\n" : "";

      // RED: 1201 lines must fail even for previously grandfathered filenames.
      fs.writeFileSync(target, header + makeLines(isProtocol ? 1200 : 1201));
      const red = runVerifyArch(repo, ["--only=file-size-ratchet"]);
      expect(red.ok, `${rel} at 1201 lines must fail`).toBe(false);
      expect(red.violations[0].rule).toBe("file-size-ratchet");

      // GREEN: 1200 lines passes.
      fs.writeFileSync(target, header + makeLines(isProtocol ? 1199 : 1200));
      const green = runVerifyArch(repo, ["--only=file-size-ratchet"]);
      expect(green.ok, `${rel} at 1200 lines must pass`).toBe(true);

      if (!isProtocol) fs.rmSync(target);
      else fs.writeFileSync(target, header);
    }

    // Core split ceilings (<1200) remain intact.
    const serverFile = path.join(repo, "src/account-gateway/server.ts");
    fs.writeFileSync(serverFile, makeLines(801));
    expect(runVerifyArch(repo, ["--only=file-size-ratchet"]).ok).toBe(false);
    fs.writeFileSync(serverFile, makeLines(800));
    expect(runVerifyArch(repo, ["--only=file-size-ratchet"]).ok).toBe(true);
  });

  it("l0 purity: blocks fs/node:fs imports inside src/shared/protocol/* and src/shared/contracts/*", () => {
    const repo = makeFixtureRepo();
    const targets = [
      path.join(repo, "src/shared/protocol/core.ts"),
      path.join(repo, "src/shared/contracts/rooms.ts"),
    ];
    for (const target of targets) {
      fs.writeFileSync(target, 'import fs from "node:fs";\nexport const bad = fs.existsSync;\n');
      const red = runVerifyArch(repo, ["--only=l0"]);
      expect(red.ok, `${target} importing node:fs must fail l0`).toBe(false);
      expect(red.violations.some((v: { rule: string }) => v.rule === "l0")).toBe(true);

      fs.writeFileSync(target, "export const ok = true;\n");
      const green = runVerifyArch(repo, ["--only=l0"]);
      expect(green.ok, `${target} pure module must pass l0`).toBe(true);
    }
  });

  it("single-writer-boundaries (a): blocks sync/kernel direct writes to gateway/vault files and allows comments + owner calls", () => {
    const repo = makeFixtureRepo();
    const syncFile = path.join(repo, "src/kernel/credentialSync.ts");
    const gwModule = path.join(repo, "src/kernel/modules/gateway.ts");

    // RED 1: referencing forbidden gateway/vault filenames directly in kernel
    for (const filename of ["mcp-vault.json", "api-key-providers.json", "account-vault.json"]) {
      fs.writeFileSync(
        syncFile,
        `import path from "node:path";\nexport const p = (d: string) => path.join(d, "${filename}");\n`,
      );
      const red = runVerifyArch(repo, ["--only=single-writer-boundaries"]);
      expect(red.ok, `${filename} in kernel must fail`).toBe(false);
      expect(red.violations.some((v: { rule: string }) => v.rule === "single-writer-boundaries")).toBe(true);
    }

    // RED 2: direct fs.writeFileSync / fs.promises.writeFile / renameSync to gateway/vault path (direct or via local var)
    fs.writeFileSync(
      syncFile,
      [
        'import fs from "node:fs";',
        'import path from "node:path";',
        'export function bypass(dir: string) {',
        '  const target = path.join(dir, "account-gateway", "mcp", "vault.json");',
        '  fs.writeFileSync(target, "{}");',
        "}",
      ].join("\n") + "\n",
    );
    expect(runVerifyArch(repo, ["--only=single-writer-boundaries"]).ok).toBe(false);

    fs.writeFileSync(
      syncFile,
      [
        'import fs from "node:fs";',
        'import path from "node:path";',
        'export function bypassDirect(dir: string) {',
        '  fs.renameSync(path.join(dir, "tmp.json"), path.join(dir, "account-gateway", "accounts", "vault.json"));',
        "}",
      ].join("\n") + "\n",
    );
    expect(runVerifyArch(repo, ["--only=single-writer-boundaries"]).ok).toBe(false);

    // RED 2b: multiline Prettier-style direct fs.writeFileSync to gateway/vault path & multiline variable binding
    fs.writeFileSync(
      syncFile,
      [
        'import fs from "node:fs";',
        'import path from "node:path";',
        "export function bypassMultiline(dir: string) {",
        "  fs.writeFileSync(",
        '    path.join(dir, "account-gateway", "mcp", "vault.json"),',
        '    "{}",',
        "  );",
        "}",
      ].join("\n") + "\n",
    );
    expect(runVerifyArch(repo, ["--only=single-writer-boundaries"]).ok).toBe(false);

    fs.writeFileSync(
      syncFile,
      [
        'import fs from "node:fs";',
        'import path from "node:path";',
        "export function bypassMultilineVar(dir: string) {",
        "  const rosterFile = path.join(",
        "    dir,",
        '    "account-gateway",',
        '    "accounts",',
        '    "roster.json",',
        "  );",
        '  fs.writeFileSync(rosterFile, "{}");',
        "}",
      ].join("\n") + "\n",
    );
    expect(runVerifyArch(repo, ["--only=single-writer-boundaries"]).ok).toBe(false);

    // RED 3: sync file directly instantiating gateway store classes or calling gateway write helpers
    fs.writeFileSync(
      syncFile,
      "export function bypassOwner(dir: string) { return new McpVault(dir); }\n",
    );
    expect(runVerifyArch(repo, ["--only=single-writer-boundaries"]).ok).toBe(false);

    fs.writeFileSync(
      syncFile,
      "export function bypassApiKeyHelper() { return upsertApiKeyProvider({} as never); }\n",
    );
    expect(runVerifyArch(repo, ["--only=single-writer-boundaries"]).ok).toBe(false);

    // GREEN: comments, read-only stat usage, non-vault log writes mentioning "account-gateway" in payload, and legitimate owner calls
    fs.writeFileSync(
      syncFile,
      [
        "// Never write mcp-vault.json, api-key-providers.json, or account-vault.json directly here.",
        'import fs from "node:fs";',
        'import { applyMcpVaultSyncBundle } from "../infra/gateway/credentialBundleOwner";',
        'export async function deliver(dir: string, logPath: string, bundle: unknown) {',
        '  fs.writeFileSync(logPath, "account-gateway sync log ok");',
        '  const endpoint = "/api/api-key-providers/sync-apply";',
        "  return { endpoint, res: applyMcpVaultSyncBundle(dir, bundle) };",
        "}",
      ].join("\n") + "\n",
    );
    fs.writeFileSync(
      gwModule,
      [
        'import path from "node:path";',
        "function usageFileStamp(p: string) { return p; }",
        'export function stamp(dir: string) { return usageFileStamp(path.join(dir, "account-gateway", "accounts", "vault.json")); }',
      ].join("\n") + "\n",
    );
    expect(runVerifyArch(repo, ["--only=single-writer-boundaries"]).ok).toBe(true);
  });

  it("single-writer-boundaries (b): blocks bypassing RoomService via direct RoomStore instantiation or create/delete calls", () => {
    const repo = makeFixtureRepo();
    const roomService = path.join(repo, "src/kernel/rooms/roomService.ts");
    const roomStore = path.join(repo, "src/kernel/rooms/roomStore.ts");
    const roomsModule = path.join(repo, "src/kernel/modules/rooms.ts");
    const roomRunner = path.join(repo, "src/kernel/rooms/roomRunner.ts");
    const rogue = path.join(repo, "src/kernel/modules/rogueRooms.ts");

    fs.writeFileSync(roomStore, "export class RoomStore { constructor(public dir: string) {} create(x: unknown) { return x; } delete(_id: string) {} get(_id: string) { return {}; } }\n");
    fs.writeFileSync(
      roomService,
      'import { RoomStore } from "./roomStore";\nexport class RoomService { readonly store: RoomStore; constructor(dir: string) { this.store = new RoomStore(dir); } createRoom(x: unknown) { return this.store.create(x); } deleteRoom(id: string) { this.store.delete(id); } }\n',
    );

    // RED 1: rogue module instantiating RoomStore directly
    fs.writeFileSync(
      rogue,
      'import { RoomStore } from "../rooms/roomStore";\nexport function make(dir: string) { return new RoomStore(dir); }\n',
    );
    expect(runVerifyArch(repo, ["--only=single-writer-boundaries"]).ok).toBe(false);
    fs.rmSync(rogue);

    // RED 2: modules/rooms.ts calling store.create() or store.delete() directly instead of RoomService
    fs.writeFileSync(
      roomsModule,
      'import { RoomStore } from "../rooms/roomStore";\nexport function bad(dir: string) { const store = new RoomStore(dir); return store.create({}); }\n',
    );
    expect(runVerifyArch(repo, ["--only=single-writer-boundaries"]).ok).toBe(false);

    // RED 3: roomRunner calling this.deps.store.delete() or store.archive()
    fs.writeFileSync(
      roomsModule,
      'import { RoomStore } from "../rooms/roomStore";\nexport function ok(dir: string) { const store = new RoomStore(dir); return store; }\n',
    );
    fs.writeFileSync(
      roomRunner,
      'import type { RoomStore } from "./roomStore";\nexport class RoomRunner { constructor(private deps: { store: RoomStore }) {} bad(id: string) { this.deps.store.delete(id); } }\n',
    );
    expect(runVerifyArch(repo, ["--only=single-writer-boundaries"]).ok).toBe(false);

    fs.writeFileSync(
      roomRunner,
      'import type { RoomStore } from "./roomStore";\nexport class RoomRunner { constructor(private deps: { store: RoomStore }) {} badArchive(id: string) { this.deps.store.archive(id); } }\n',
    );
    expect(runVerifyArch(repo, ["--only=single-writer-boundaries"]).ok).toBe(false);

    // RED 4: bypassing via roomService.store.create / svc.store.delete without importing roomStore
    const rogueCaller = path.join(repo, "src/kernel/modules/rogueCaller.ts");
    fs.writeFileSync(
      rogueCaller,
      'import type { RoomService } from "../rooms/roomService";\nexport function sneak(svc: RoomService) { return (svc as unknown as { store: { create: (x: unknown) => unknown } }).store.create({}); }\n',
    );
    expect(runVerifyArch(repo, ["--only=single-writer-boundaries"]).ok).toBe(false);
    fs.writeFileSync(
      rogueCaller,
      "export function sneakName(roomService: { store: { delete: (id: string) => void } }) { roomService.store.delete('r1'); }\n",
    );
    expect(runVerifyArch(repo, ["--only=single-writer-boundaries"]).ok).toBe(false);
    fs.rmSync(rogueCaller);

    // GREEN: RoomService owns create/delete/archive; unrelated Map store.delete() in renderer must NOT false-positive
    const unrelatedCache = path.join(repo, "src/renderer/unrelatedCache.ts");
    fs.writeFileSync(
      unrelatedCache,
      "export class UnrelatedCache { private store = new Map<string, number>(); evict(k: string) { this.store.delete(k); } }\n",
    );
    fs.writeFileSync(
      roomRunner,
      [
        "// Never call roomStore.create() or store.delete() here.",
        'import type { RoomStore } from "./roomStore";',
        "export class RoomRunner {",
        "  constructor(private deps: { store: RoomStore }) {}",
        "  load(id: string) { return this.deps.store.get(id); }",
        "}",
      ].join("\n") + "\n",
    );
    expect(runVerifyArch(repo, ["--only=single-writer-boundaries"]).ok).toBe(true);
  });

  it("single-writer-boundaries (c): blocks duplicate capability catalogs in cli/mcp or missing shared/capabilitySpecs link", () => {
    const repo = makeFixtureRepo();
    const sharedSpecs = path.join(repo, "src/shared/capabilitySpecs.ts");
    const cliCatalog = path.join(repo, "src/cli/cliCatalog.ts");
    const kernelCatalog = path.join(repo, "src/kernel/capabilityCatalog.ts");
    const cliWorkbench = path.join(repo, "src/cli/workbench.ts");
    const mcpServer = path.join(repo, "src/mcp/synMcpServer.ts");

    fs.writeFileSync(
      sharedSpecs,
      "export const SHARED_CAPABILITY_SPECS = [] as const;\nexport const SHARED_GATEWAY_CONTROL_TOOLS = [] as const;\n",
    );
    fs.writeFileSync(
      cliCatalog,
      'import { SHARED_CAPABILITY_SPECS, SHARED_GATEWAY_CONTROL_TOOLS } from "../shared/capabilitySpecs";\nexport const capabilityTools = new Map();\nexport const gatewayControlTools = SHARED_GATEWAY_CONTROL_TOOLS;\nexport { SHARED_CAPABILITY_SPECS };\n',
    );
    fs.writeFileSync(
      kernelCatalog,
      'import { SHARED_GATEWAY_CONTROL_TOOLS } from "../shared/capabilitySpecs";\nexport async function buildCapabilityCatalog() { return SHARED_GATEWAY_CONTROL_TOOLS; }\n',
    );
    expect(runVerifyArch(repo, ["--only=single-writer-boundaries"]).ok).toBe(true);

    // RED 1: cliCatalog.ts detaches from shared/capabilitySpecs
    fs.writeFileSync(cliCatalog, "export const capabilityTools = new Map();\n");
    expect(runVerifyArch(repo, ["--only=single-writer-boundaries"]).ok).toBe(false);
    fs.writeFileSync(
      cliCatalog,
      'import { SHARED_CAPABILITY_SPECS, SHARED_GATEWAY_CONTROL_TOOLS } from "../shared/capabilitySpecs";\nexport const capabilityTools = new Map();\nexport const gatewayControlTools = SHARED_GATEWAY_CONTROL_TOOLS;\nexport { SHARED_CAPABILITY_SPECS };\n',
    );

    // RED 2: kernel/capabilityCatalog.ts detaches from shared/capabilitySpecs
    fs.writeFileSync(kernelCatalog, "export async function buildCapabilityCatalog() { return []; }\n");
    expect(runVerifyArch(repo, ["--only=single-writer-boundaries"]).ok).toBe(false);
    fs.writeFileSync(
      kernelCatalog,
      'import { SHARED_GATEWAY_CONTROL_TOOLS } from "../shared/capabilitySpecs";\nexport async function buildCapabilityCatalog() { return SHARED_GATEWAY_CONTROL_TOOLS; }\n',
    );

    // RED 3: src/cli/workbench.ts re-declares local capabilityTools or toolCatalog.set
    fs.writeFileSync(cliWorkbench, "export const capabilityTools = new Map();\n");
    expect(runVerifyArch(repo, ["--only=single-writer-boundaries"]).ok).toBe(false);

    // RED 4: src/mcp/synMcpServer.ts re-declares SHARED_CAPABILITY_SPECS or buildCapabilityCatalog or hardcoded specs array
    fs.writeFileSync(mcpServer, 'export const SHARED_CAPABILITY_SPECS = [{ id: "dup", schema: {} }];\n');
    expect(runVerifyArch(repo, ["--only=single-writer-boundaries"]).ok).toBe(false);

    fs.writeFileSync(mcpServer, "export function buildCapabilityCatalog() { return []; }\n");
    expect(runVerifyArch(repo, ["--only=single-writer-boundaries"]).ok).toBe(false);

    fs.writeFileSync(mcpServer, 'const localSpecs = [{ id: "doctor", description: "dup", schema: {} }];\nexport { localSpecs };\n');
    expect(runVerifyArch(repo, ["--only=single-writer-boundaries"]).ok).toBe(false);

    // Reversed property order ({ schema, id }) must also be caught
    fs.writeFileSync(mcpServer, 'const localSpecs2 = [{ schema: {}, id: "doctor" }];\nexport { localSpecs2 };\n');
    expect(runVerifyArch(repo, ["--only=single-writer-boundaries"]).ok).toBe(false);

    // GREEN: cli/workbench re-exports from ./cliCatalog; mcp consumes ../cli/workbench; comments do not false-positive
    fs.writeFileSync(
      cliWorkbench,
      'import { capabilityTools, gatewayControlTools } from "./cliCatalog";\nexport { capabilityTools, gatewayControlTools };\n',
    );
    fs.writeFileSync(
      mcpServer,
      [
        "// Do not redeclare SHARED_CAPABILITY_SPECS or buildCapabilityCatalog here.",
        'import { capabilityTools as tools, gatewayControlTools } from "../cli/workbench";',
        "export const list = [...tools, ...gatewayControlTools];",
      ].join("\n") + "\n",
    );
    expect(runVerifyArch(repo, ["--only=single-writer-boundaries"]).ok).toBe(true);
  });
});
