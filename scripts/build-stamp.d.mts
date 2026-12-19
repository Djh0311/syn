export function computeSourceTreeSha256(repoRoot: string): string;
export function currentGitHead(repoRoot: string): string | null;
export function buildStampPath(repoRoot: string): string;
export function writeBuildStamp(repoRoot: string): { schemaVersion: number; gitHead: string | null; sourceTreeSha256: string };
export function readBuildStamp(repoRoot: string): { schemaVersion: number; gitHead: string | null; sourceTreeSha256: string } | null;
