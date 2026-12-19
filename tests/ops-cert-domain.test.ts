import { it, expect, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import tls, { type PeerCertificate } from "node:tls";
import { EventEmitter } from "node:events";
import { MarkdownStore } from "../src/kernel/memory/markdownStore";
import { RenewalStore, docPath, parseRenewalTable } from "../src/kernel/memory/renewals";
import {
  parsePeerCertificate,
  probeTls,
  probeDomain,
  syncCertsAndDomainsToRenewals,
} from "../src/kernel/ops";
const now = new Date("2026-11-24T00:00:00Z");
const cert = parsePeerCertificate(
  {
    subject: { CN: "example.vip" },
    issuer: { CN: "test CA" },
    valid_from: "Nov  1 00:00:00 2026 GMT",
    valid_to: "Nov 30 00:00:00 2026 GMT",
  } as PeerCertificate,
  now,
);
it("从 TLS 和 RDAP 解析时间及到期日", async () => {
  expect(cert).toMatchObject({
    daysRemaining: 6,
    issuer: "test CA",
    subjectCN: "example.vip",
    validFrom: "2026-11-01T00:00:00.000Z",
  });
  const fetcher = vi.fn(async () =>
    Response.json({
      events: [
        { eventAction: "registration", eventDate: "2024-01-01" },
        { eventAction: "expiration", eventDate: "2027-01-01" },
      ],
    }),
  );
  expect(await probeDomain("example.vip", now, fetcher)).toMatchObject({
    expiresAt: "2027-01-01T00:00:00.000Z",
    error: null,
  });
  expect(fetcher.mock.calls.flat()).toContain("https://rdap.nic.vip/domain/example.vip");
});
it("注册局无数据时查询 IANA 和兜底，失败保留未知", async () => {
  const f = vi
    .fn()
    .mockResolvedValueOnce(Response.json({}))
    .mockResolvedValueOnce(Response.json({ services: [[["vip"], ["https://registry.example/"]]] }))
    .mockResolvedValueOnce(Response.json({}))
    .mockResolvedValueOnce(Response.json({}));
  expect(await probeDomain("example.vip", now, f)).toMatchObject({ expiresAt: null, daysRemaining: null });
  expect(f.mock.calls.map((c) => c[0])).toContain("https://rdap.org/domain/example.vip");
});
it("通过九列台账写入，保留备注，失败不落日期，重复探测无新历史", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ops-cert-"));
  try {
    const store = new MarkdownStore(dir, path.join(dir, "kb")),
      renewalStore = new RenewalStore(store);
    renewalStore.create({
      category: "域名证书",
      name: "example.vip",
      purpose: "",
      cycle: "年付",
      costRaw: "10",
      nextDueDate: "待补",
      method: "手动续费",
      risk: "P1",
      notes: "原备注 | 保留",
    });
    renewalStore.create({
      category: "服务器VPS",
      name: "主机",
      notes: "host.example.net",
      purpose: "",
      costRaw: "10",
      cycle: "年付",
      method: "手动续费",
      risk: "P1",
      nextDueDate: "2030-01-01",
    });
    const opts = {
      renewalStore,
      now,
      domains: ["second.vip", "fail.vip"],
      probeTls: async (d: string) => {
        if (d === "fail.vip") throw Error();
        return cert;
      },
      probeDomain: async (d: string) => {
        if (d === "fail.vip") throw Error();
        return { expiresAt: "2027-01-01", error: null, daysRemaining: 38 };
      },
    };
    const beforeSync = store.listHistory().length;
    const beforeDoc = store.readOptional(docPath);
    // F-011: cert/domain check is strictly read-only and never auto-writes 续费与成本台账.md
    const syncRes = await syncCertsAndDomainsToRenewals(opts);
    expect(syncRes).toMatchObject({ created: 0, updated: 0 });
    expect(syncRes.results.find((r) => r.domain === "second.vip")).toMatchObject({
      tls: { validTo: "2026-11-30T00:00:00.000Z" },
      registration: { expiresAt: "2027-01-01" },
    });
    expect(store.listHistory()).toHaveLength(beforeSync);
    expect(store.readOptional(docPath)).toBe(beforeDoc);
    const invalid = await syncCertsAndDomainsToRenewals({
      ...opts,
      domains: ["sk-" + "x".repeat(28) + ".vip", "new.vip"],
    });
    expect(invalid.results).toContainEqual(expect.objectContaining({ error: "域名不允许探测" }));
    expect(invalid.results.some((r) => r.domain === "host.example.net")).toBe(false);
    expect(invalid.created).toBe(0);
    expect(invalid.results.find((r) => r.domain === "new.vip")).toMatchObject({
      tls: { validTo: "2026-11-30T00:00:00.000Z" },
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("同一可注册域只查一次 RDAP，分别探测每个 TLS 端点", async () => {
  const { checkCertDomains } = await import("../src/kernel/ops/certDomain");
  const rdap = vi.fn(async () => ({ expiresAt: null, daysRemaining: null, error: null }));
  const probes = vi.fn(async () => cert);
  await checkCertDomains(
    { domains: ["a.example.co.uk", "b.example.co.uk"], probeTls: probes, probeDomain: rdap },
    [],
  );
  expect(probes).toHaveBeenCalledTimes(2);
  expect(rdap).toHaveBeenCalledTimes(1);
  expect(rdap).toHaveBeenCalledWith("example.co.uk", expect.any(Date));
});

it("不匹配的证书可显示到期日，回填忽略该证书", async () => {
  const socket = Object.assign(new EventEmitter(), {
    getPeerCertificate: () => ({ subject: { CN: "other.example" }, valid_to: "Nov 30 00:00:00 2026 GMT" }),
    destroy: vi.fn(),
  });
  const connect = vi.spyOn(tls, "connect").mockImplementation(() => {
    queueMicrotask(() => socket.emit("secureConnect"));
    return socket as unknown as tls.TLSSocket;
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ops-cert-mismatch-"));
  try {
    const renewalStore = new RenewalStore(new MarkdownStore(dir, path.join(dir, "kb")));
    const result = await syncCertsAndDomainsToRenewals({
      domains: ["service.example"],
      now,
      probeTls,
      probeDomain: async () => ({ error: "fixture", daysRemaining: null, expiresAt: null }),
      renewalStore,
    });
    expect(result.results[0].tls).toMatchObject({
      error: "证书与域名不匹配",
      validTo: "2026-11-30T00:00:00.000Z",
    });
    expect(renewalStore.list().items).toHaveLength(0);
  } finally {
    connect.mockRestore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
