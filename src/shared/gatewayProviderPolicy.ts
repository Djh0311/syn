export function isClaudeTeamProvider(provider: string) {
  return /^(?:claude(?:team|code|cli)?|anthropic(?:team)?|officialclaudecli)$/.test(
    provider.trim().toLowerCase().replace(/^plugin:/, "").replace(/[\s_-]+/g, ""),
  );
}
