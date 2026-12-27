import { evaluateCandidateEligibility, type LennyModelMeta, type LennyModelSourceOffer, type LennyProtocolKind } from "../../shared/contracts/lenny";
import type { AcpModelDescriptor, CapabilityOffer, CapabilitySnapshot, QuotaSource } from "../../shared/protocol";
import type { LennyCircuitBreaker } from "./circuitBreaker";
import { inferLennyModelProtocol, resolveAccountModelQuota } from "./nativeProtocol";

function stripLenny(id: string): string {
  return id.trim().replace(/^lenny(?::model)?\//i, "");
}

function stripVariantSuffix(slug: string): { base: string; is1m: boolean; isFast: boolean } {
  let working = slug.trim();
  let is1m = false;
  let isFast = false;
  for (let i = 0; i < 2; i++) {
    if (/(?:-|@)1m$/i.test(working)) {
      is1m = true;
      working = working.replace(/(?:-|@)1m$/i, "");
      continue;
    }
    if (/-fast$/i.test(working)) {
      isFast = true;
      working = working.replace(/-fast$/i, "");
      continue;
    }
  }
  return { base: working, is1m, isFast };
}

export function enrichLennyCatalogAndOpenAiModels(params: {
  catalogModels: AcpModelDescriptor[];
  openAiModels: Array<Record<string, unknown>>;
  capabilitySnapshot: CapabilitySnapshot;
  quotaSources: readonly QuotaSource[];
  circuitBreaker: LennyCircuitBreaker;
  pausedSources?: readonly string[];
  nowMs?: number;
}): {
  catalogModels: AcpModelDescriptor[];
  openAiModels: Array<Record<string, unknown>>;
} {
  const nowMs = params.nowMs ?? Date.now();
  const pausedSet = new Set((params.pausedSources ?? []).map((s) => s.toLowerCase()));
  const offersByDisplay = new Map<string, CapabilityOffer[]>();
  for (const o of params.capabilitySnapshot.offers) {
    const k = o.displayId.toLowerCase();
    const list = offersByDisplay.get(k) ?? [];
    list.push(o);
    offersByDisplay.set(k, list);
  }
  const allSlugs = new Set(params.catalogModels.map((m) => stripLenny(m.modelId)));
  const findVariantId = (baseSlug: string, want1m: boolean, wantFast: boolean): string | undefined => {
    const candidates = want1m && wantFast
      ? [`${baseSlug}-1m-fast`, `${baseSlug}-fast-1m`, `${baseSlug}-fast@1m`]
      : want1m
        ? [`${baseSlug}-1m`, `${baseSlug}@1m`]
        : [`${baseSlug}-fast`];
    for (const c of candidates) {
      if (allSlugs.has(c)) return `lenny/${c}`;
    }
    return undefined;
  };

  const evaluateOffer = (o: CapabilityOffer) => {
    const qSrc = params.quotaSources.find((s) => s.id === o.source);
    const acct = qSrc?.accounts.find((a) => a.id.toLowerCase() === o.accountKey.toLowerCase());
    const cb = params.circuitBreaker.getCooldownState({ source: o.source, accountId: o.accountKey, modelId: o.modelId, nowMs });
    const coolingUntil = cb.cooldownUntilMs && !cb.probeAllowed ? new Date(cb.cooldownUntilMs).toISOString() : null;
    const quota = resolveAccountModelQuota({ source: o.source, account: acct, sourceRemainingPct: qSrc?.remainingPct, modelId: o.modelId });
    const authState = acct?.needsReauth && !acct?.authState ? "expired" : acct?.authState;
    const elig = evaluateCandidateEligibility({
      source: o.source,
      accountId: o.accountKey,
      modelId: o.modelId,
      nowMs,
      pausedSource: pausedSet.has(o.source.toLowerCase()),
      cooldownUntilMs: cb.cooldownUntilMs,
      probeAllowed: cb.probeAllowed,
      authState,
      accountState: quota.kind === "unlimited" && acct?.state === "exhausted" ? undefined : acct?.state,
      remainingPct: quota.remainingPct,
      quotaCollectionTimedOut: acct?.lastErrorCode === "timeout",
      negativeEntitled: o.entitlement === "denied",
    });
    return { qSrc, coolingUntil, avail: elig.eligible };
  };

  const sourceVariantOffers = (source: string, modelId?: string) => {
    if (!modelId) return [];
    const key = stripLenny(modelId).toLowerCase();
    return (offersByDisplay.get(key) ?? []).filter((vo) => vo.source === source && vo.entitlement !== "denied");
  };

  const metaBySlug = new Map<string, LennyModelMeta>();
  const catalogModels = params.catalogModels.map((desc) => {
    const slug = stripLenny(desc.modelId);
    const offers = offersByDisplay.get(slug.toLowerCase()) ?? [];
    const { base, is1m: self1m, isFast: selfFast } = stripVariantSuffix(slug);
    const variant1mModelId = findVariantId(base, true, false);
    const variantFastModelId = findVariantId(base, false, true);
    const variant1mFastModelId = findVariantId(base, true, true);
    const sourcesMap = new Map<string, LennyModelSourceOffer>();
    const combined1mFastSources = new Set<string>();
    const evaluatedOffers: Array<{ offer: CapabilityOffer; avail: boolean }> = [];

    for (const o of offers) {
      const { qSrc, coolingUntil, avail } = evaluateOffer(o);
      evaluatedOffers.push({ offer: o, avail });
      const var1mOffers = sourceVariantOffers(o.source, variant1mModelId);
      const varFastOffers = sourceVariantOffers(o.source, variantFastModelId);
      const var1mFastOffers = sourceVariantOffers(o.source, variant1mFastModelId);
      const source1mModelId = var1mOffers.length ? variant1mModelId : undefined;
      const sourceFastModelId = varFastOffers.length ? variantFastModelId : undefined;
      const source1mFastModelId = var1mFastOffers.length ? variant1mFastModelId : undefined;
      const offer1m = (typeof o.contextLength === "number" && o.contextLength >= 900_000) || self1m;
      const offerFast = Boolean(o.serviceTiers?.includes("fast") || selfFast);
      const supports1m = Boolean(offer1m || source1mModelId || source1mFastModelId);
      const supportsFast = Boolean(offerFast || sourceFastModelId || source1mFastModelId);
      const offerCanCombine =
        avail &&
        ((offer1m && offerFast) ||
          var1mFastOffers.some((vo) => evaluateOffer(vo).avail) ||
          var1mOffers.some((vo) => Boolean(vo.serviceTiers?.includes("fast")) && evaluateOffer(vo).avail) ||
          varFastOffers.some((vo) => typeof vo.contextLength === "number" && vo.contextLength >= 900_000 && evaluateOffer(vo).avail));
      if (offerCanCombine) combined1mFastSources.add(o.source);
      const prev = sourcesMap.get(o.source);
      const next1mId = source1mModelId ?? prev?.variant1mModelId;
      const nextFastId = sourceFastModelId ?? prev?.variantFastModelId;
      const next1mFastId = source1mFastModelId ?? prev?.variant1mFastModelId;
      const sourceProtocol: LennyProtocolKind =
        (avail ? o.protocol : undefined) ??
        (prev?.available ? prev.protocol : undefined) ??
        o.protocol ??
        prev?.protocol ??
        inferLennyModelProtocol(slug, desc.protocol);
      sourcesMap.set(o.source, {
        source: o.source,
        available: Boolean(prev?.available || avail),
        remainingPct: qSrc?.remainingPct ?? prev?.remainingPct ?? null,
        coolingUntil: prev?.available ? null : (coolingUntil ?? prev?.coolingUntil ?? null),
        paused: pausedSet.has(o.source.toLowerCase()),
        supports1m: Boolean(prev?.supports1m || supports1m),
        supportsFast: Boolean(prev?.supportsFast || supportsFast),
        contextLength: o.contextLength ?? desc.contextWindow ?? prev?.contextLength ?? null,
        ...(next1mId ? { variant1mModelId: next1mId } : {}),
        ...(nextFastId ? { variantFastModelId: nextFastId } : {}),
        ...(next1mFastId ? { variant1mFastModelId: next1mFastId } : {}),
        protocol: sourceProtocol,
      });
    }

    const sourceList = [...sourcesMap.values()];
    const supports1m =
      (typeof desc.contextWindow === "number" && desc.contextWindow >= 900_000) ||
      self1m ||
      Boolean(variant1mModelId) ||
      sourceList.some((s) => s.supports1m);
    const supportsFast =
      Boolean(desc.serviceTiers?.includes("fast")) ||
      selfFast ||
      Boolean(variantFastModelId) ||
      sourceList.some((s) => s.supportsFast);
    const supports1mFast = offers.length
      ? combined1mFastSources.size > 0 ||
        Boolean(variant1mFastModelId && (offersByDisplay.get(stripLenny(variant1mFastModelId).toLowerCase()) ?? []).some((vo) => evaluateOffer(vo).avail))
      : Boolean(variant1mFastModelId || ((typeof desc.contextWindow === "number" && desc.contextWindow >= 900_000) && desc.serviceTiers?.includes("fast")));
    const firstAvailableOffer = evaluatedOffers.find((e) => e.avail)?.offer;
    const offerProtocol =
      firstAvailableOffer?.protocol ??
      evaluatedOffers.find((e) => e.avail && e.offer.protocol)?.offer.protocol ??
      evaluatedOffers.find((e) => e.offer.protocol)?.offer.protocol;
    const protocol = inferLennyModelProtocol(slug, offerProtocol ?? desc.protocol);
    const lennyMeta: LennyModelMeta = {
      baseModelId: `lenny/${base}`,
      supports1m,
      supportsFast,
      supports1mFast,
      ...(variant1mModelId ? { variant1mModelId } : {}),
      ...(variantFastModelId ? { variantFastModelId } : {}),
      ...(variant1mFastModelId ? { variant1mFastModelId } : {}),
      protocol,
      ...(sourceList.length ? { sources: sourceList } : {}),
    };
    metaBySlug.set(slug.toLowerCase(), lennyMeta);
    return { ...desc, protocol, lennyMeta };
  });

  const openAiModels = params.openAiModels.map((row) => {
    const rawId = typeof row.id === "string" ? row.id : "";
    const slug = stripLenny(rawId).toLowerCase();
    const meta = metaBySlug.get(slug);
    return {
      ...row,
      protocol: meta?.protocol ?? inferLennyModelProtocol(rawId),
    };
  });

  return { catalogModels, openAiModels };
}
