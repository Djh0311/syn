import { isDeepStrictEqual } from "node:util";

// Synthetic plugin answers. The transport records the credential actually presented.
export const nova = "gpt-6.5-nova-high";
export const accounts = [
  { source: "cursor", accountKey: "slot-a", auth: "fixture-auth-a", displayId: "fixture-basic", modelId: "basic-v1", effort: { level: "off" }, contextLength: null, maxOutputTokens: null },
  { source: "cursor", accountKey: "slot-b", auth: "fixture-auth-b", displayId: nova, modelId: nova, effort: { reasoning_effort: "high" }, contextLength: 128000, maxOutputTokens: 32000 },
  { source: "factory", accountKey: "slot-a", auth: "fixture-auth-c", displayId: nova, modelId: "fixture-nova", effort: { thinking: { budget_tokens: 8192 } }, contextLength: null, maxOutputTokens: null },
] as const;

export type FixtureRequest = { source: string; authorization: string; model: string; params: unknown };
export function fakeUpstream() {
  const received: FixtureRequest[] = [];
  return { received, send(request: FixtureRequest) {
    received.push(structuredClone(request));
    const slot = accounts.find(a => a.source === request.source && a.auth === request.authorization);
    if (!slot) return { status: 401 };
    if (slot.modelId !== request.model) return { status: 404 };
    if (!isDeepStrictEqual(slot.effort, request.params)) return { status: 422 };
    return { status: 200, accountKey: slot.accountKey };
  } };
}
