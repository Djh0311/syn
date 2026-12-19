export interface OpeningDocsDefaults {
  whoamiEnabled: boolean;
  agentsMdEnabled: boolean;
}

export interface OpeningDocsDefaultsInput {
  whoamiEnabled?: boolean;
  agentsMdEnabled?: boolean;
}

export const DEFAULT_OPENING_DOCS: Readonly<OpeningDocsDefaults> = Object.freeze({
  whoamiEnabled: false,
  agentsMdEnabled: false,
});

export function resolveDefaultOpeningDocs(
  input?: OpeningDocsDefaultsInput | null,
): OpeningDocsDefaults {
  return {
    whoamiEnabled:
      typeof input?.whoamiEnabled === "boolean"
        ? input.whoamiEnabled
        : DEFAULT_OPENING_DOCS.whoamiEnabled,
    agentsMdEnabled:
      typeof input?.agentsMdEnabled === "boolean"
        ? input.agentsMdEnabled
        : DEFAULT_OPENING_DOCS.agentsMdEnabled,
  };
}
