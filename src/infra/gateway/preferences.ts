import { z } from "zod";
import { LENNY_AFFINITIES, LENNY_STRATEGIES } from "../../shared/contracts/ssot";
import { isDeprecatedLennySource, LENNY_SOURCES } from "../../shared/gatewayVaultProtocol";
import { containsSyncCredential } from "../../shared/redaction";
import { assertNotClaudeTeamSource } from "./redlineGate";
import { isRow, type Row } from "./storage";

const publicId = z.string().min(1).max(300);
const publicText = publicId.refine((s) => !containsSyncCredential(s));

const filterDeprecatedSourcesList = (raw: unknown) => {
  if (!Array.isArray(raw)) return raw;
  return raw.filter((item) => !(isRow(item) && isDeprecatedLennySource(item.provider)));
};

const filterDeprecatedDisabledMap = (raw: unknown) => {
  if (!isRow(raw)) return raw;
  return Object.fromEntries(Object.entries(raw).filter(([k]) => !isDeprecatedLennySource(k)));
};

export const catalogModel = z.strictObject({
  id: publicId,
  name: publicId,
  key: publicId.optional(),
  vendor: publicId.optional(),
  levels: z.array(publicId).optional(),
  defaultEffort: publicId.optional(),
  context: z.number().nonnegative().optional(),
  output: z.number().nonnegative().optional(),
  sources: z.preprocess(
    filterDeprecatedSourcesList,
    z.array(
      z.strictObject({
        provider: z.preprocess((provider) => {
          assertNotClaudeTeamSource({ provider });
          return provider;
        }, z.enum(LENNY_SOURCES)),
        id: publicId,
        levels: z.array(publicId).optional(),
        free: z.boolean().optional(),
        cost: z.number().nonnegative().optional(),
      }),
    ),
  ),
});

export const prefs = z.object({
  catalog: z.array(catalogModel).optional(),
  accountOrder: z.partialRecord(z.enum(["agy", "codex"]), z.array(z.string())),
  routing: z.partialRecord(
    z.enum(["agy", "codex", "lenny"]),
    z.enum(LENNY_STRATEGIES),
  ),
  affinity: z.enum(LENNY_AFFINITIES),
  affinityConfigured: z.boolean().optional(),
  disabledModels: z.preprocess(filterDeprecatedDisabledMap, z.partialRecord(z.enum(LENNY_SOURCES), z.array(z.string()))),
  lennyChannelOrder: z.array(z.string()).optional(),
  lennyPausedSources: z.array(z.string()).optional(),
  revision: z.int().nonnegative(),
});

export const gatewayPreferences = prefs;
export type State = z.infer<typeof prefs>;

export const groupRow = z.strictObject({
  id: publicText,
  family: publicText.optional(),
  members: z.array(publicText).optional(),
  routing: z.enum(LENNY_STRATEGIES).optional(),
  strategy: z.enum(LENNY_STRATEGIES).optional(),
  affinity: z.enum(LENNY_AFFINITIES).optional(),
});

export function safeGroup(row: Row) {
  const parsed = groupRow.safeParse(row);
  if (!parsed.success) return [];
  const members: string[] = [];
  for (const member of parsed.data.members ?? []) {
    const provider = member.split("/")[0];
    assertNotClaudeTeamSource({ provider });
    if (isDeprecatedLennySource(provider)) continue;
    members.push(member);
  }
  return [{ ...parsed.data, ...(parsed.data.members ? { members } : {}) }];
}
