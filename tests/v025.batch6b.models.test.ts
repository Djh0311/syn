import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { AccountsEngine } from "../src/account-gateway/accountsEngine";
import { candidateSlotKey } from "../src/account-gateway/router";
import { resolveOffersForChatRequest } from "../src/account-gateway/capabilityCatalog";
import type { CapabilityOffer } from "../src/shared/protocol";

function tmpdir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-b6b-models-"));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function writeJson(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}
function offer(source: "cursor" | "warp", accountKey: string, id: string): CapabilityOffer {
  const now = Date.now();
  return {
    source,
    accountKey,
    displayId: id,
    modelId: id,
    routeAliases: [],
    displayName: id,
    vendor: null,
    inputModalities: null,
    entitlement: "allowed",
    evidence: { kind: "account_probe", observedAt: new Date(now).toISOString(), expiresAt: new Date(now + 60_000).toISOString() },
    efforts: null,
    serviceTiers: null,
    contextLength: null,
    maxOutputTokens: null,
  };
}
function inject(engine: AccountsEngine, source: "cursor" | "warp", accountKey: string, ids: string[]) {
  const catalog = (engine as unknown as { capabilityCatalog: {
    cachedOffers: Map<string, CapabilityOffer[]>;
    discoveryStates: Map<string, { state: string }>;
  } }).capabilityCatalog;
  catalog.cachedOffers.set(candidateSlotKey(source, accountKey), ids.map((id) => offer(source, accountKey, id)));
  catalog.discoveryStates.set(candidateSlotKey(source, accountKey), { state: "success" });
  engine.invalidate();
}

test("F-06 providers picked/noModels semantics feed effective disabled projection and first-edit seeds", () => {
  const root = tmpdir();
  writeJson(path.join(root, "providers.json"), { providers: [
    { id: "cursor", models: ["A", "B"] },
    { id: "warp", noModels: true },
    { id: "factory" }, { id: "devin" },
  ] });
  writeJson(path.join(root, "unified-catalog.json"), { models: [] });
  writeJson(path.join(root, "logins.json"), [
    { provider: "cursor", accountId: "cursor-acct", on: true },
    { provider: "warp", accountId: "warp-acct", on: true },
  ]);
  const engine = new AccountsEngine({ configHome: root, lennyHome: root, stateDir: path.join(root, "own") });
  engine.setExternalAccountsProvider((source) => source === "cursor" ? ["cursor-acct"] : source === "warp" ? ["warp-acct"] : []);
  inject(engine, "cursor", "cursor-acct", ["A", "B", "C", "D", "E", "F"]);
  inject(engine, "warp", "warp-acct", ["W1"]);
  const first = engine.explain();
  expect(first.effectiveDisabledModels.cursor).toEqual(["C", "D", "E", "F"]);
  expect(first.effectiveDisabledModels.warp).toEqual(["W1"]);
  expect(first.catalogModels.map((m) => m.modelId)).toContain("lenny/A");
  expect(first.catalogModels.map((m) => m.modelId)).not.toContain("lenny/C");
  expect(first.catalogModels.map((m) => m.modelId)).not.toContain("lenny/W1");
  expect(first.openAiModels.map((m) => m.id)).toContain("lenny/A");
  expect(first.openAiModels.map((m) => m.id)).not.toContain("lenny/C");
  expect(first.openAiModels.map((m) => m.id)).not.toContain("lenny/W1");
  const resolve = (model: string) => resolveOffersForChatRequest({
    snapshot: first.capabilitySnapshot,
    requestedModel: model,
    eligibleSlotKeys: first.eligibleSlotKeys,
    disabledModels: first.effectiveDisabledModels,
  });
  expect(resolve("A").ok).toBe(true);
  expect(resolve("D").ok).toBe(false);
  expect(resolve("W1").ok).toBe(false);
  const revision = first.routing.lenny.sources.find((s) => s.id === "cursor")?.revision;
  engine.write("/api/routing/models", {
    revision: first.routing.revision,
    sources: [{ source: "cursor", revision, changes: [{ id: "C", enabled: true }] }],
  });
  const next = engine.explain();
  expect(next.effectiveDisabledModels.cursor).toEqual(["D", "E", "F"]);
  expect((engine.state.disabledModels.cursor ?? []).sort()).toEqual(["D", "E", "F"]);
});

test("F-17/F-06 live offers merge into same-name static management rows and remain individually switchable", () => {
  const root = tmpdir();
  writeJson(path.join(root, "providers.json"), { providers: [{ id: "cursor" }, { id: "warp" }, { id: "factory" }, { id: "devin" }] });
  writeJson(path.join(root, "unified-catalog.json"), { models: [{ id: "lenny:model/X", name: "X", sources: [{ provider: "cursor", id: "cursor-x" }] }] });
  writeJson(path.join(root, "logins.json"), [
    { provider: "cursor", accountId: "cursor-acct", on: true },
    { provider: "warp", accountId: "warp-acct", on: true },
  ]);
  const engine = new AccountsEngine({ configHome: root, lennyHome: root, stateDir: path.join(root, "own") });
  engine.setExternalAccountsProvider((source) => source === "cursor" ? ["cursor-acct"] : source === "warp" ? ["warp-acct"] : []);
  inject(engine, "warp", "warp-acct", ["X"]);
  const view = engine.explain().routing.models.find((m) => m.id === "lenny:model/X");
  expect(view?.offers.map((o) => o.source).sort()).toEqual(["cursor", "warp"]);
  const first = engine.explain();
  expect(first.openAiModels.map((m) => m.id)).toContain("lenny/X");
  const revision = first.routing.lenny.sources.find((s) => s.id === "warp")?.revision;
  expect(() => engine.write("/api/routing/models", {
    revision: first.routing.revision,
    sources: [{ source: "warp", revision, changes: [{ id: "lenny:model/X", enabled: false }] }],
  })).not.toThrow();
  const after = engine.explain();
  expect(after.effectiveDisabledModels.warp).toContain("X");
  expect(after.routing.models.find((m) => m.id === "lenny:model/X")?.offers.find((o) => o.source === "warp")?.enabled).toBe(false);
  expect(after.openAiModels.map((m) => m.id)).not.toContain("lenny/X");
});
