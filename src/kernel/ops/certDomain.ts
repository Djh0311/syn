import tls from "node:tls";
import type { RenewalStore } from "../memory/renewals";
import type { CertDomainSyncResult, DomainExpiry, TlsExpiry } from "./types";
import { assertPublishable, assertSafeTarget, checkSecrets, redactSecrets } from "./opsSanitizeGuard";
const registries: Record<string, string> = {
  vip: "rdap.nic.vip",
  com: "rdap.verisign.com/com/v1",
  net: "rdap.verisign.com/net/v1",
  org: "rdap.publicinterestregistry.org/rdap",
  io: "rdap.nic.io",
  ai: "rdap.nic.ai",
  dev: "pubapi.registry.google/rdap",
  app: "pubapi.registry.google/rdap",
  me: "rdap.nic.me",
  co: "rdap.nic.co",
  xyz: "rdap.centralnic.com/xyz",
  top: "rdap.zdnsgtld.com/top",
  cc: "tld-rdap.verisign.com/cc/v1",
  cn: "rdap.cnnic.cn/rdap",
};
const hostname = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
function validate(domain: string) {
  assertSafeTarget(domain);
  assertPublishable(domain);
  if (domain.length > 253 || !hostname.test(domain)) throw Error("域名无效");
}
const iso = (s: unknown) =>
  typeof s === "string" && Number.isFinite(Date.parse(s)) ? new Date(s).toISOString() : null;
const days = (s: string | null, now: Date) =>
  s ? Math.floor((Date.parse(s) - now.valueOf()) / 86400000) : null;
function tlsError(): TlsExpiry {
  return {
    subjectCN: null,
    issuer: null,
    validFrom: null,
    validTo: null,
    daysRemaining: null,
    error: "TLS 证书读取失败",
  };
}
function domainError(): DomainExpiry {
  return { expiresAt: null, daysRemaining: null, error: "RDAP 未返回有效到期日" };
}
export function parsePeerCertificate(cert: tls.PeerCertificate, now = new Date()): TlsExpiry {
  const validTo = iso(cert.valid_to);
  return {
    subjectCN: cert.subject?.CN ? redactSecrets(String(cert.subject.CN)) : null,
    issuer: cert.issuer?.CN ? redactSecrets(String(cert.issuer.CN)) : null,
    validFrom: iso(cert.valid_from),
    validTo,
    daysRemaining: days(validTo, now),
    error: validTo ? null : "证书无到期日",
  };
}
export async function probeTls(domain: string, now = new Date()): Promise<TlsExpiry> {
  validate(domain);
  return new Promise((resolve) => {
    const socket = tls.connect({ host: domain, servername: domain, port: 443, rejectUnauthorized: false });
    const finish = (result: TlsExpiry) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => finish(tlsError()), 7000);
    socket.once("secureConnect", () => {
      const peer = socket.getPeerCertificate(),
        result = parsePeerCertificate(peer, now);
      if (tls.checkServerIdentity(domain, peer)) result.error = "证书与域名不匹配";
      finish(result);
    });
    socket.once("error", () => finish(tlsError()));
    socket.once("close", () => finish(tlsError()));
  });
}
function registrationDomain(domain: string) {
  const labels = domain.toLowerCase().split(".");
  const suffix = labels.at(-1)!.length === 2 && /^(com|net|org|gov|edu|co|ac)$/.test(labels.at(-2) ?? "");
  return labels.slice(suffix ? -3 : -2).join(".");
}
export async function probeDomain(domain: string, now = new Date(), fetcher = fetch): Promise<DomainExpiry> {
  validate(domain);
  domain = registrationDomain(domain);
  const tld = domain.split(".").at(-1)!.toLowerCase(),
    seen = new Set<string>();
  const get = async (url: string) => {
    const r = await fetcher(url, { method: "GET", signal: AbortSignal.timeout(7000) });
    if (!r.ok) throw Error();
    return r.json();
  };
  const query = async (base: string) => {
    if (!base.startsWith("https://") || seen.has(base)) return null;
    seen.add(base);
    try {
      const data = await get(base.replace(/\/$/, "") + "/domain/" + domain);
      for (const event of data.events ?? []) {
        const expiresAt = event.eventAction === "expiration" ? iso(event.eventDate) : null;
        if (expiresAt) return { expiresAt, daysRemaining: days(expiresAt, now), error: null };
      }
    } catch {
      /* try next registry */
    }
    return null;
  };
  if (Object.hasOwn(registries, tld)) {
    const result = await query("https://" + registries[tld]);
    if (result) return result;
  }
  try {
    const bootstrap = await get("https://data.iana.org/rdap/dns.json");
    for (const [names, urls] of bootstrap.services)
      if (names.includes(tld))
        for (const url of urls) {
          const result = await query(url);
          if (result) return result;
        }
  } catch {
    /* referral unavailable */
  }
  return (await query("https://rdap.org")) ?? domainError();
}
const discover = (text: string) =>
  [...text.toLowerCase().matchAll(/\b(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}\b/g)].map((m) => m[0]);
interface ProbeOptions {
  domains?: string[];
  now?: Date;
  probeTls?: typeof probeTls;
  probeDomain?: (domain: string, now: Date) => Promise<DomainExpiry>;
}
export async function checkCertDomains(
  opts: ProbeOptions,
  rows: { category: string; name: string; notes: string }[],
) {
  const now = opts.now ?? new Date();
  const domains = new Set((opts.domains ?? []).map((d) => d.trim().toLowerCase()));
  for (const row of rows.filter((r) => r.category === "域名证书"))
    for (const name of discover(row.name + " " + row.notes)) domains.add(name);
  const report: CertDomainSyncResult = { created: 0, updated: 0, results: [] };
  const registrations = new Map<string, Promise<DomainExpiry>>();
  for (const domain of domains) {
    try {
      validate(domain);
    } catch {
      const error = "域名不允许探测";
      report.results.push({
        domain: redactSecrets(domain),
        error,
        tls: { ...tlsError(), error },
        registration: { ...domainError(), error },
      });
      continue;
    }
    const root = registrationDomain(domain);
    if (!registrations.has(root))
      registrations.set(root, (opts.probeDomain ?? probeDomain)(root, now).catch(domainError));
    const [tls, registration] = await Promise.all([
      (opts.probeTls ?? probeTls)(domain, now).catch(tlsError),
      registrations.get(root)!,
    ]);
    report.results.push({ domain, tls, registration });
  }
  return report;
}
/**
 * Read-only certificate & domain expiry check (v0.2.7 F-011).
 * Never mutates `续费与成本台账.md`.
 */
export async function syncCertsAndDomainsToRenewals(
  opts: ProbeOptions & { renewalStore: Pick<RenewalStore, "list" | "syncBatch"> },
): Promise<CertDomainSyncResult & { readOnly: true }> {
  const { renewalStore } = opts;
  const report = await checkCertDomains(opts, renewalStore.list().items);
  return {
    created: 0,
    updated: 0,
    results: report.results,
    readOnly: true,
  };
}
