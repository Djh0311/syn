import { nativeRefreshState } from "./fixtures/v025/agyNativeRefreshFixture";
import { RenewalAccountEntry } from "../src/shared/renewalOwnership";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { inflateSync } from "node:zlib";
import { expect, it } from "vitest";
import { TranscriptItem } from "../src/shared/protocol";
import { bothMarkers, drifted, overridesV1, unpatched } from "./fixtures/v025/accountStrategyFixtures";
import { catalogMismatch } from "./fixtures/v025/catalogMismatchFixtures";
import { faults, fakeSecret } from "./fixtures/v025/errorFixtures";
import { imageCases, pngBytes, droppedPdf } from "./fixtures/v025/imageFixtures";
import { accounts, fakeUpstream, nova } from "./fixtures/v025/lennyAccountFixtures";
import { deferredImage, historyPage, makeTranscript } from "./fixtures/v025/transcriptFixture";

it("A0-P09 reproduces the baseline rejection on WSL wrapper and nested original", () => {
  expect(overridesV1.split("\n").flatMap((s,i) => s.trim() === "return routing, order" ? [i+1] : [])).toEqual([68,84]);
  expect(unpatched).not.toContain("# Syn selector overrides v1");
  for (const s of [bothMarkers, drifted]) expect(s).toContain("# Syn selector strategy v1");
  expect(drifted).not.toBe(bothMarkers);
  const root = mkdtempSync(path.join(tmpdir(), "v025-selector-"));
  const file = path.join(root, "account_strategy.py");
  writeFileSync(file, overridesV1);
  // Freeze the executable under test so A1a can fix the current script.
  const patch = path.join(root, "baseline.mjs");
  writeFileSync(patch, execFileSync("git", ["show", "0da3290:scripts/patch-account-strategy.mjs"]));
  const result = spawnSync(process.execPath, [patch, file], { encoding: "utf8", env: {
    HOME: root, SYN_V2_KB_DIR: path.join(root,"kb"), SYN_V2_RADAR_DIR: path.join(root,"radar"), SYN_V2_DATA_DIR: path.join(root,"data"), LENNY_HOME: path.join(root,"lenny"),
    SYN_SELECTOR_OVERRIDES: path.join(root,"selector.json"), SYN_GATEWAY_BACKEND: "own",
    SYN_OWN_GATEWAY_URL: "http://127.0.0.1:9", SYN_OWN_MCP_URL: "http://127.0.0.1:9",
    SYN_V2_DISABLE_AUTO_MAGPIE: "1", SYN_V2_DISABLE_AUTO_PROBE: "1", SYN_V2_DISABLE_DEFAULT_MCP: "1",
  } });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("Error: 不支持的选号策略补丁版本");
  expect(readFileSync(file,"utf8")).toBe(overridesV1);
  expect(readdirSync(root).sort()).toEqual(["account_strategy.py","baseline.mjs"]);
});

it("A0-HISTORY reconstructs every stable ID and invalidates a stale cursor", async () => {
  const rows = makeTranscript();
  expect(rows).toHaveLength(2000);
  rows.forEach(row => TranscriptItem.parse(row));
  expect(new Set(rows.map(r => r.itemId)).size).toBe(2000);
  expect(new Set(rows.map(r => r.type)).size).toBe(5);
  const seen: string[] = [];
  let page = historyPage(rows,"g1");
  while (page.status === 200) {
    seen.unshift(...page.items.map(r => r.itemId));
    if (!page.next) break;
    expect(historyPage(rows,"g2",page.next).status).toBe(409);
    page = historyPage(rows,"g1",page.next);
  }
  expect(seen).toEqual(rows.map(r => r.itemId));
  expect(rows.some(r => r.type === "user" && r.attachments?.length)).toBe(true);
  const image = deferredImage(pngBytes());
  expect(await Promise.race([image.response, Promise.resolve("pending")])).toBe("pending");
  image.release();
  expect(await image.response).toEqual(pngBytes());
});

it("A0-IMAGE exposes seven inline inputs, one remote placeholder and four negative cases", () => {
  const cases = imageCases(path.resolve("fixture-project"));
  expect(new Set(cases.local).size).toBe(5);
  expect(cases.native.map(blocks => blocks.map(b => b.type))).toEqual([["text","image","text"],["image"]]);
  expect(cases.remote).toContain("https://fixture.invalid/");
  expect(cases.rejected.map(r => r.reason)).toEqual(["outside","ambiguous","missing","unsafe"]);
  const png = pngBytes();
  expect(png.subarray(0,8).toString("hex")).toBe("89504e470d0a1a0a");
  expect(inflateSync(png.subarray(41,41+png.readUInt32BE(33)))).toEqual(Buffer.from([0,255,0,0,255]));
});

it("A0-ERROR separates identical HTTP statuses, local failures and misleading text", () => {
  expect(new Set(faults.map(f => f.expected.category)).size).toBe(12);
  expect(faults.filter(f => f.input.status === 429).map(f => f.expected.category)).toEqual(["overloaded","quota_exhausted"]);
  expect(faults.find(f => f.expected.category === "unknown")?.input.message).toContain("拒绝");
  expect(faults.find(f => f.expected.category === "local_error")?.input.message.split("\n")[1]).toContain(fakeSecret);
  expect(faults.at(-1)).toHaveProperty("attempts.1.code","insufficient_quota");
});

it("A0-ACCOUNT validates the actual credential, model and source-specific effort on the wire", () => {
  const [a,b,c] = accounts;
  const transport = fakeUpstream();
  const request = { source:b.source, authorization:b.auth, model:b.modelId, params:b.effort };
  expect(transport.send({...request,authorization:a.auth}).status).toBe(404);
  expect(transport.send({...request,model:a.modelId}).status).toBe(404);
  expect(transport.send(request)).toEqual({ status:200, accountKey:b.accountKey });
  const retry = { source:c.source, authorization:c.auth, model:c.modelId, params:b.effort };
  expect(transport.send(retry).status).toBe(422);
  expect(transport.send({...retry,params:c.effort}).status).toBe(200);
  expect(transport.received[2]).toEqual(request);
  expect([b.displayId,c.displayId]).toEqual([nova,nova]);
  expect([b.contextLength,b.maxOutputTokens,c.contextLength,c.maxOutputTokens]).toEqual([128000,32000,null,null]);
});

it("A0-CATALOG detects an extra 47 IDs and an equal-sized membership swap", () => {
  const {gateway,enabled,swapped} = catalogMismatch();
  expect([gateway.length,enabled.length,swapped.length]).toEqual([89,42,42]);
  expect(gateway.filter(id => !enabled.includes(id))).toHaveLength(47);
  expect(enabled.filter(id => !swapped.includes(id))).toEqual([gateway[41]]);
  expect(swapped.filter(id => !enabled.includes(id))).toEqual([gateway[42]]);
});

it("N-1 preserves the v0.2.4 owner reader and segregates native flags", () => {
  const owner = {provider:"agy", accountId:"slot-a", owner:"syn-gateway", updatedAt:"fixture"};
  expect(RenewalAccountEntry.safeParse(owner).success).toBe(true);
  expect(RenewalAccountEntry.safeParse({...owner, nativeRefresh:true}).success).toBe(false);
  const account = {
    accountId:"slot-a", nativeRefresh:true, authEpoch:1, grantFingerprint:null, managedHome:null,
    invalidGrantReclaimedEpoch:null, needsReauth:false, updatedAt:"2026-01-01T00:00:00.000Z", statusNote:"fixture",
  };
  const file = {version:1, enabled:true, updatedAt:"2026-01-01T00:00:00.000Z", accounts:[account]};
  expect(nativeRefreshState.safeParse(file).success).toBe(true);
  expect(nativeRefreshState.safeParse({...file, accounts:[{...account, refresh_token:"fixture"}]}).success).toBe(false);
  expect(nativeRefreshState.safeParse({...file, accounts:[{...account, accountKey:"slot-a", generation:"g1"}]}).success).toBe(false);
});

it("N-13 keeps a dropped PDF in attachment metadata and preserves the typed text", () => {
  const row = TranscriptItem.parse(droppedPdf);
  expect(row.type === "user" && row.attachments?.[0].mimeType).toBe("application/pdf");
  expect(row.type === "user" && row.text).toBe("请读 report.pdf");
  expect(row.type === "user" && row.text).not.toContain("@.syn/attachments/");
});
