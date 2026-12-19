import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { readSelector, updateSelector } from "../infra/gateway/selector";
import { renewalOwnershipPath, setAccountRenewalOwner } from "../shared/renewalOwnership";
import { AccountsEngine } from "./accountsEngine";
import { applyBundle, checkedBundle, exportBundle, mcpService } from "./syncBundle";
import { McpHub } from "./mcpHub";

const id = { provider: "factory", accountId: "mock-user@example.test" };
const residentId = { provider: "cursor", accountId: "resident-user@example.test" };
function setup() {
  vi.stubEnv("SYN_SECRET_STORE", "file");
  const root = fs.mkdtempSync(join(tmpdir(), "syn-sync-test-"));
  onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
  const engine = new AccountsEngine({ stateDir: root, configHome: root, lennyHome: root });
  const hub = new McpHub(root, undefined, undefined, undefined, () => {}, { stateDir: root });
  onTestFinished(() => hub.close());
  return { engine, root, hub };
}
afterEach(() => vi.unstubAllEnvs());
it("round-trips v2 non-secret metadata without changing the target renewal owner or auth", () => {
  const a = setup(), b = setup();
  const targetGrant = "portable-test-target-grant", sourceGrant = "portable-test-source-grant";
  a.engine.vault.upsert({ ...id, alias: "Primary", preferred: true, on: true }, { access: sourceGrant });
  a.engine.vault.upsert({ ...residentId, alias: "SourceResident", preferred: true, on: true }, { access: sourceGrant });
  b.engine.vault.upsert(id, { access: targetGrant });
  b.engine.vault.upsert({ ...residentId, alias: "TargetResident", preferred: false, on: true }, { access: targetGrant });
  a.engine.replaceGroups([{ id: "primary", family: "lenny", members: ["factory/fixture"], routing: "order" }]);
  updateSelector(a.root, s => {
    s.order.factory = [id.accountId];
    s.order.cursor = [residentId.accountId];
    s.excluded.cursor = [residentId.accountId];
  });
  updateSelector(b.root, s => {
    s.excluded.factory = ["local-excluded@example.test"];
    s.order.cursor = ["target-local-cursor@example.test"];
  });
  a.hub.upsertService({ id: "demo", transport: "http", url: "https://example.test/mcp?workspace=team1", enabled: false });
  a.hub.setServiceSecrets("demo", { headers: { Authorization: "Bearer synthetic-mcp-fixture-value" } });
  setAccountRenewalOwner(a.root, { ...id, owner: "syn-gateway" });
  setAccountRenewalOwner(b.root, { ...id, owner: "external" });
  const before = fs.readFileSync(renewalOwnershipPath(b.root));
  const bundle = exportBundle(a.engine, a.hub);
  expect(bundle).toMatchObject({
    schemaVersion: 2,
    accountRoster: [{ ...id, alias: "Primary" }],
    mcpServices: [{ id: "demo", enabled: false, url: "https://example.test/mcp" }],
  });
  expect(
    mcpService.safeParse({ id: "demo", enabled: false, url: "https://example.test/mcp?workspace=team1" }).success,
  ).toBe(true);
  const serialized = JSON.stringify(bundle);
  for (const forbidden of [sourceGrant, targetGrant, "headers", "synthetic-mcp-fixture-value", "renewal-ownership"]) expect(serialized).not.toContain(forbidden);
  expect(applyBundle(b.engine, bundle, b.hub)).toMatchObject({ ok: true });
  expect(fs.readFileSync(renewalOwnershipPath(b.root))).toEqual(before);
  expect(b.engine.vault.getAuth(id.provider, id.accountId)?.access).toBe(targetGrant);
  expect(b.engine.vault.list()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ ...id, alias: "Primary", preferred: true }),
      expect.objectContaining({ ...residentId, alias: "TargetResident", preferred: false }),
    ]),
  );
  expect(readSelector(b.root)).toMatchObject({
    order: { factory: [id.accountId], cursor: ["target-local-cursor@example.test"] },
    excluded: { factory: ["local-excluded@example.test"] },
  });
  expect(b.engine.readGroups()).toEqual(a.engine.readGroups());
  expect(b.hub.connections()).toMatchObject([{ id: "demo", enabled: false, hasHeaders: false }]);
});
it("accepts strict v1 and rejects credential keys or embedded secrets in v2", () => {
  const { engine } = setup(), bundle = exportBundle(engine);
  if (bundle.schemaVersion !== 2) throw Error("Expected v2");
  const { selectorOverrides, groups, mcpServices, accountRoster, ...common } = bundle;
  expect(applyBundle(engine, { ...common, schemaVersion: 1 })).toMatchObject({ ok: true });
  for (const payload of [
    { ...bundle, "renewal-ownership": {} },
    { ...bundle, accountRoster: [{ ...id, refresh_token: "x" }] },
    { ...bundle, mcpServices: [{ id: "test", enabled: true, env: {} }] },
    { ...bundle, mcpServices: [{ id: "test", enabled: true, url: "https://example.test/?token=x" }] },
    { ...bundle, groups: [{ id: "test", members: ["Cookie=x"] }] },
    { ...bundle, groups: [{ id: "test", members: ["claude-team/synthetic"] }] },
    { ...bundle, accountRoster: [{ ...id, subscriptionType: "Claude Team" }] },
  ]) expect(() => checkedBundle(payload)).toThrow();
});
