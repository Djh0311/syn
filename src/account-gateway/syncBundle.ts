import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { join } from "node:path";
import { GatewaySyncBundle, isDeprecatedLennySource } from "../shared/gatewayVaultProtocol";
import { isSingleMachineResidentProvider } from "../shared/providerProfiles";
import { protectedDirectory, readProtectedFile } from "../infra/secretStore";
import { atomicWriteSync, withSyncLock } from "./mcpVault";
import { z } from "zod";
import { containsSyncCredential, isSensitiveKey } from "../shared/redaction";
import { FORBIDDEN_OAUTH_QUERY_KEY_RE } from "../shared/urlPolicy";
import { AGY_CODEX_STRATEGIES } from "../infra/gateway/ssot";
import { fail } from "../infra/gateway/storage";
import { readSelector, updateSelector } from "../infra/gateway/selector";
import { assertNotClaudeTeamSource, guardAccount } from "../infra/gateway/redlineGate";
import { maskAccountSecrets, publicText, rosterRow } from "./accountVault";
import type { McpHub } from "./mcpHub";
import { safeMcpUrl } from "./mcpOAuth";
import { AccountsEngine, prefs, groupRow, safeGroup } from "./accountsEngine";

function assertMutableLennyProvider(provider: unknown) {
  if (typeof provider === "string" && isDeprecatedLennySource(provider)) {
    const error = new Error(`Retired Lenny source ${provider} is read-only and cannot be synced or mutated`);
    (error as Error & { code?: string; statusCode?: number }).code = "retired_source";
    (error as Error & { code?: string; statusCode?: number }).statusCode = 403;
    throw error;
  }
}

// Encode each hash nibble as a letter so account handles cannot resemble card numbers.
const handle = (engine: string, id: string) =>
  createHash("sha256")
    .update(engine + "\0" + id.trim().toLowerCase())
    .digest("hex")
    .replace(/[0-9a-f]/g, (c) => String.fromCharCode(97 + parseInt(c, 16)));
export const mcpService = z.strictObject({
  id: z.string().regex(/^[a-z\d][\w.-]{0,100}$/i).refine(id => !id.includes("__")), enabled: z.boolean(),
  name: publicText.optional(), description: publicText.optional(), transport: z.enum(["stdio", "http", "sse", "bridge", "custom"]).optional(),
  url: publicText.optional().refine(value => {
    if (value === undefined) return true;
    try {
      const u = safeMcpUrl(value);
      const hasForbiddenQueryParam = [...u.searchParams.keys()].some((k) => FORBIDDEN_OAUTH_QUERY_KEY_RE.test(k));
      const decoded = decodeURIComponent(u.href);
      return !u.hash && !hasForbiddenQueryParam && !containsSyncCredential(decoded) && maskAccountSecrets(decoded) === decoded;
    }
    catch { return false; }
  }),
});
export function checkedBundle(input: unknown) {
  function checkText(value: unknown): void {
    if (
      typeof value === "string" &&
      (containsSyncCredential(value) ||
        maskAccountSecrets(value) !== value ||
        /^(?:sk|rk|pk)-[A-Za-z0-9_-]{20,}$/.test(value) ||
        /(?:^|[\s;,])(?:cookie|authorization)\s*=/i.test(value))
    ) {
      fail("Sensitive sync data");
    }
    if (Array.isArray(value)) value.forEach(checkText);
    else if (value && typeof value === "object") for (const [key, child] of Object.entries(value)) {
      if (child === undefined) continue;
      if (isSensitiveKey(key) || /^(?:headers|env|access|refresh|key|renewal[-_]?ownership)$/i.test(key)) {
        // Catalog's established 'key' names a model, not a credential.
        if (key !== "key" || typeof child !== "string") fail("Sensitive sync data");
      }
      if (key === "provider" || key === "source" || key === "subscriptionType" || key === "plan") {
        assertMutableLennyProvider(child);
        assertNotClaudeTeamSource({ provider: child });
      }
      checkText(key); checkText(child);
    }
  }
  checkText(input);
  const b = GatewaySyncBundle.parse(input);
  if (b.schemaVersion === 2) {
    for (const part of [b.selectorOverrides.order, b.selectorOverrides.excluded]) {
      for (const [provider, ids] of Object.entries(part)) {
        assertMutableLennyProvider(provider);
        guardAccount(provider);
        if (new Set(ids.map(id => id.toLowerCase())).size !== ids.length) fail("Duplicate selector account");
        for (const id of ids) guardAccount(provider, id);
      }
    }
    b.groups.forEach(safeGroup);
    b.accountRoster.forEach(a => { assertMutableLennyProvider(a.provider); guardAccount(a.provider, a.accountId, a); });
    for (const ids of [b.groups.map(g => g.id), b.mcpServices.map(m => m.id), b.accountRoster.map(a => a.provider + "/" + a.accountId.toLowerCase())]) {
      if (new Set(ids).size !== ids.length) fail("Duplicate sync entry");
    }
  }
  if (
    b.catalogMeta.modelCount !== b.catalogMeta.models.length ||
    new Set(b.catalogMeta.models.map((m) => m.id)).size !==
      b.catalogMeta.models.length
  )
    fail("Invalid catalog");
  for (const engine of ["agy", "codex"] as const)
    if (
      !(AGY_CODEX_STRATEGIES as readonly string[]).includes(
        b.routingStrategies[engine] ?? "",
      )
    )
      fail("Invalid strategy");
  return b;
}
export function exportBundle(e: AccountsEngine, hub?: McpHub) {
  const { routing: r, models } = e.explain();
  const catalog = models.map((m) => ({
    id: m.id,
    name: m.name,
    key: m.key,
    vendor: m.vendor,
    context: m.context,
    output: m.output,
    levels: m.levels,
    defaultEffort: m.defaultEffort,
    sources: m.sources.filter((o) =>
      r.lenny.sources.some((s) => s.id === o.provider),
    ),
  }));
  const { order, excluded } = readSelector(e.dataDir);
  const selectorHandles = (values: Record<string, string[]>) =>
    Object.fromEntries(
      Object.entries(values)
        .filter(([provider]) => !isSingleMachineResidentProvider(provider))
        .map(([provider, ids]) => [provider, ids.map(id => handle(provider, id))]),
    );
  return checkedBundle({
    schemaVersion: 2,
    selectorOverrides: { order: selectorHandles(order), excluded: selectorHandles(excluded) },
    groups: e.readGroups(),
    mcpServices: (hub?.connections() ?? []).flatMap(c => {
      const fields = { id: c.id, enabled: c.enabled, name: c.name || undefined, description: c.description || undefined, transport: c.transport };
      const url = mcpService.safeParse({ ...fields, url: c.url });
      if (url.success) return [url.data];
      const noUrl = mcpService.safeParse(fields);
      if (noUrl.success) return [noUrl.data];
      const minimal = mcpService.safeParse({ id: c.id, enabled: c.enabled });
      return minimal.success ? [minimal.data] : [];
    }),
    accountRoster: e.syncRoster().filter(a => !isSingleMachineResidentProvider(a.provider)),
    exportedAt: new Date().toISOString(),
    routingStrategies: {
      lenny: r.lenny.routing,
      agy: r.agy.strategy,
      codex: r.codex.strategy,
    },
    affinities: { lenny: r.lenny.affinity },
    accountOrders: Object.fromEntries(
      (["agy", "codex"] as const).map((k) => [
        k,
        r[k].accounts
          .toSorted((a, b) => a.pos - b.pos)
          .map((a) => handle(k, a.user)),
      ]),
    ),
    disabledModels: Object.fromEntries(
      r.lenny.sources
        .filter(
          (s) =>
            s.enabled ||
            e.state.disabledModels[s.id as keyof typeof e.state.disabledModels],
        )
        .map((s) => [
          s.id,
          e.state.disabledModels[s.id as keyof typeof e.state.disabledModels] ??
            r.models
              .filter((m) =>
                m.offers.some((o) => o.source === s.id && !o.enabled),
              )
              .map((m) => m.id),
        ]),
    ),
    catalogMeta: { modelCount: catalog.length, models: catalog },
  });
}
export function applyBundle(e: AccountsEngine, input: unknown, hub?: McpHub) {
  const b = checkedBundle(input),
    next = structuredClone(e.state),
    r = e.explain().routing;
  for (const engine of ["agy", "codex"] as const) {
    const ids = b.accountOrders[engine] ?? [];
    const known = new Map(
      r[engine].accounts.map((a) => [handle(engine, a.user), a.user]),
    );
    if (new Set(ids).size !== ids.length) fail("Duplicate account");
    next.accountOrder[engine] = ids.flatMap((id) => known.get(id) ?? []);
  }
  if (b.schemaVersion === 2) {
    const resolveSelector = (values: Record<string, string[]>) =>
      Object.fromEntries(
        Object.entries(values)
          .filter(([provider]) => !isSingleMachineResidentProvider(provider))
          .map(([provider, ids]) => {
            const known = new Map(
              e.explain().knownAccounts
                .filter(a => a.provider === provider)
                .map(a => [handle(provider, a.accountId), a.accountId]),
            );
            return [provider, ids.flatMap(id => known.get(id) ?? [])];
          }),
      );
    const order = resolveSelector(b.selectorOverrides.order);
    const excluded = resolveSelector(b.selectorOverrides.excluded);
    updateSelector(e.dataDir, selector => {
      const nextOrder: Record<string, string[]> = {};
      for (const [provider, ids] of Object.entries(selector.order)) {
        if (isSingleMachineResidentProvider(provider)) nextOrder[provider] = ids;
      }
      for (const [provider, ids] of Object.entries(order)) {
        if (!isSingleMachineResidentProvider(provider)) nextOrder[provider] = ids;
      }
      selector.order = nextOrder;
      // Preserve target machine's local selector.excluded decisions; only merge non-resident incoming exclusions.
      for (const [provider, incoming] of Object.entries(excluded)) {
        if (isSingleMachineResidentProvider(provider) || !incoming.length) continue;
        const existing = selector.excluded[provider] ?? [];
        const seen = new Set(existing.map(id => id.toLowerCase()));
        const merged = [...existing];
        for (const id of incoming) {
          if (!seen.has(id.toLowerCase())) {
            seen.add(id.toLowerCase());
            merged.push(id);
          }
        }
        selector.excluded[provider] = merged;
      }
    });
    for (const accountId of excluded.antigravity ?? []) {
      e.deactivateExcludedAgyAccount(accountId, "跨机同步已移出号池");
    }
    e.replaceGroups(b.groups);
    e.replacePortableRoster(b.accountRoster.filter(a => !isSingleMachineResidentProvider(a.provider)));
    if (hub) {
      const known = new Set(hub.connections().map(c => c.id));
      for (const service of b.mcpServices) {
        // Apply enablement to existing services without moving credentials to
        // a different endpoint. Never install executable commands from sync.
        if (known.has(service.id)) hub.setServiceEnabled(service.id, service.enabled);
        else if (service.url && (service.transport === "http" || service.transport === "sse")) {
          hub.upsertService({ ...service, transport: service.transport });
        }
      }
    }
  }
  e.replace({
    ...next,
    catalog: b.catalogMeta.models,
    routing: b.routingStrategies,
    affinity: b.affinities.lenny,
    affinityConfigured: true,
    disabledModels: b.disabledModels,
  });
  return { ok: true, revision: e.state.revision };
}

// Keep only metadata in the daemon's undo journal. The audit record carries a
// handle, not a copy of the bundle or any local account/MCP credentials.
const enabledServices = z.object({ id: z.string(), enabled: z.boolean(), metadataHash: z.string().length(64) }).array();
const preimage = z.object({
  state: prefs, order: z.record(z.string(), z.string().array()), excluded: z.record(z.string(), z.string().array()),
  groups: groupRow.array(), roster: rosterRow.array(), vault: rosterRow.array(), services: enabledServices,
});
const journal = z.object({ before: preimage, expected: z.string().length(64) });
export class SyncUndoJournal {
  private dir: string;
  constructor(private engine: AccountsEngine, private hub: McpHub) {
    this.dir = join(engine.paths.stateDir, "sync-undo");
  }
  private snapshot() {
    const { order, excluded, updatedAt: _updatedAt } = readSelector(this.engine.dataDir);
    return preimage.parse({ state: this.engine.state, order, excluded, groups: this.engine.readGroups(),
      roster: this.engine.portableRoster(), vault: this.engine.vault.list(),
      services: this.hub.connections().map(({id, enabled, name, description, transport, url}) => ({id, enabled,
        metadataHash: createHash("sha256").update(JSON.stringify([name, description, transport, url])).digest("hex")})) });
  }
  private fingerprint(value: z.infer<typeof preimage>) {
    return createHash("sha256").update(JSON.stringify(value)).digest("hex");
  }
  private restore(before: z.infer<typeof preimage>) {
    this.hub.restoreSyncServices(before.services);
    const priorExcluded = new Set(readSelector(this.engine.dataDir).excluded.antigravity ?? []);
    updateSelector(this.engine.dataDir, s => { s.order = before.order; s.excluded = before.excluded; });
    // Failure recovery and undo share the same transition cleanup as forward
    // apply. If restoring metadata makes an AGY account excluded again, retire
    // only its statefully proven managed home before the roster is restored.
    for (const accountId of before.excluded.antigravity ?? []) {
      if (!priorExcluded.has(accountId)) this.engine.deactivateExcludedAgyAccount(accountId, "同步恢复已移出号池");
    }
    this.engine.replaceGroups(before.groups);
    this.engine.replacePortableRoster(before.roster, before.vault);
    this.engine.replace(before.state);
  }
  apply(input: unknown) {
    const bundle = checkedBundle(input);
    protectedDirectory(this.dir);
    return withSyncLock(join(this.dir, "sync.lock"), () => {
      const undoId = randomUUID();
      const before = this.snapshot();
      try {
        const result = applyBundle(this.engine, bundle, this.hub);
        const expected = this.fingerprint(this.snapshot());
        atomicWriteSync(join(this.dir, undoId + ".json"), JSON.stringify({ before, expected }));
        return { ...result, undoId };
      } catch (error) {
        if (this.fingerprint(this.snapshot()) !== this.fingerprint(before)) this.restore(before);
        throw error;
      }
    });
  }
  undo(undoId: string) {
    protectedDirectory(this.dir);
    const file = join(this.dir, z.uuid().parse(undoId) + ".json");
    return withSyncLock(join(this.dir, "sync.lock"), () => {
      const raw = readProtectedFile(file);
      if (!raw) return fail("Unknown sync undo point", 404);
      const { before, expected } = journal.parse(JSON.parse(raw.toString()));
      if (expected !== this.fingerprint(this.snapshot())) fail("Synced metadata has since changed", 409);
      this.restore(before);
      fs.unlinkSync(file);
      return { ok: true, revision: this.engine.state.revision };
    });
  }
}