// Synthetic adapter/gateway replies and their expected public classifications. No live endpoints.
type Source = "upstream" | "gateway" | "kernel" | "local";
function fault(category: string, source: Source, action: string, code: string, message: string, status?: number) {
  return { expected: { category, source, action }, input: { code, message, status } };
}
export const fakeSecret = "sk-fixtureONLY0123456789abcdef";

/**
 * Distinct synthetic sentinels (never sk-shaped where non-Bearer rules are under test)
 * so every redaction rule & public ErrorEnvelope field scrub is verified independently.
 */
export const syntheticSentinels = {
  bearer: "synthBearer_Alpha9876543210UniqueVal",
  cookie: "synthCookie_Bravo9876543210UniqueVal",
  queryToken: "synthQuery_Charlie9876543210UniqueVal",
  callId: "callId?access_token=synthCallId_Delta9876543210",
  turnId: "turnId?api_key=synthTurnId_Echo9876543210",
  errorCode: "errCode=Bearer synthCode_Foxtrot9876543210",
  attemptSource: "src?token=synthAttemptSrc_Golf9876543210",
  attemptAccountKey: "acct?secret=synthAttemptAcct_Hotel9876543210",
  attemptCauseCode: "causeCode?key=synthAttemptCause_India9876543210",
  legacyErrorMessage: "legacySecret_Juliet9876543210UniqueVal",
} as const;

export const faults = [
  fault("model_missing", "upstream", "choose_model", "model_not_found", "model fixture-unlisted does not exist", 404),
  fault("overloaded", "upstream", "retry", "rate_limit", "model server busy", 429),
  fault("quota_exhausted", "upstream", "switch_account", "insufficient_quota", "quota exhausted", 429),
  fault("login_expired", "upstream", "reauthenticate", "invalid_token", "login expired", 401),
  fault("upstream_refusal", "upstream", "revise_request", "content_policy", "request denied by provider policy", 403),
  fault("timeout", "kernel", "retry", "timeout", "session/prompt timed out"),
  fault("process_exit", "local", "restart_agent", "process-exit", "agent exited 17"),
  fault("unknown", "upstream", "inspect", "provider_custom_err", "model 拒绝 count=0"),
  fault("unsupported_effort", "upstream", "choose_effort", "invalid_effort", "unsupported effort", 422),
  fault("unsupported_image", "upstream", "remove_image", "unsupported_modality", "images unavailable", 400),
  fault(
    "local_error",
    "local",
    "inspect",
    "ENOENT",
    `read failed\nAuthorization: Bearer ${fakeSecret}\nCookie: session=${syntheticSentinels.cookie}\nhttps://api.invalid/v1?access_token=${syntheticSentinels.queryToken}\ntrace fixture-42`,
  ),
  {
    ...fault("all_candidates_failed", "gateway", "inspect", "exhausted", "all candidates failed"),
    attempts: [
      { accountKey: "slot-a", code: "invalid_token" },
      { accountKey: "slot-b", code: "insufficient_quota" },
    ],
  },
] as const;
