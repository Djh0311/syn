import * as M3 from "./protocol";

export const maxBytes = 64 * 1024 * 1024;

export function recoverPartialThreadRuntimeInfo(raw: unknown): M3.ThreadRuntimeInfo | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (typeof obj.currentModeId === "string" && obj.currentModeId) out.currentModeId = obj.currentModeId;
  if (typeof obj.model === "string" && obj.model) out.model = obj.model;
  if (typeof obj.cliVersion === "string" && obj.cliVersion) out.cliVersion = obj.cliVersion;
  if (typeof obj.configCatalogComplete === "boolean") out.configCatalogComplete = obj.configCatalogComplete;
  if (typeof obj.configCatalogNote === "string") out.configCatalogNote = obj.configCatalogNote;
  if (typeof obj.revision === "number" && Number.isInteger(obj.revision) && obj.revision >= 0) out.revision = obj.revision;
  if (typeof obj.updatedAt === "string") {
    const ts = M3.ThreadRuntimeInfo.shape.updatedAt.safeParse(obj.updatedAt);
    if (ts.success) out.updatedAt = ts.data;
  }
  if (typeof obj.compactedAt === "string") {
    const ts = M3.ThreadRuntimeInfo.shape.compactedAt.safeParse(obj.compactedAt);
    if (ts.success) out.compactedAt = ts.data;
  }
  if (Array.isArray(obj.configOptions)) {
    const validOpts = obj.configOptions
      .map((item) => M3.AcpConfigOption.safeParse(item))
      .filter((r) => r.success)
      .map((r) => r.data);
    if (validOpts.length > 0) out.configOptions = validOpts.slice(0, 100);
  }
  if (Array.isArray(obj.availableModes)) {
    const validModes = obj.availableModes
      .map((item) => M3.AgentModeInfo.safeParse(item))
      .filter((r) => r.success)
      .map((r) => r.data);
    if (validModes.length > 0) out.availableModes = validModes;
  }
  if (Array.isArray(obj.availableCommands)) {
    const validCmds = obj.availableCommands
      .map((item) => M3.AgentSlashCommand.safeParse(item))
      .filter((r) => r.success)
      .map((r) => r.data);
    if (validCmds.length > 0) out.availableCommands = validCmds;
  }
  return Object.keys(out).length > 0 ? (out as M3.ThreadRuntimeInfo) : undefined;
}

export async function readStreamBytes(response: Response): Promise<Uint8Array> {
  if (!response.body) throw new Error("Empty kernel response");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    const contentLength = Number(response.headers.get("content-length"));
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      throw new RangeError("Response exceeds 64 MiB");
    }
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > maxBytes) throw new RangeError("Response exceeds 64 MiB");
      chunks.push(chunk.value);
    }
    const merged = new Uint8Array(bytes);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return merged;
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

export async function readJson(response: Response): Promise<unknown> {
  const bytes = await readStreamBytes(response);
  return JSON.parse(new TextDecoder().decode(bytes));
}

export function resolveKbRequestOptions(
  signalOrOptions?: AbortSignal | { signal?: AbortSignal; fresh?: boolean },
  options?: { fresh?: boolean },
): { signal?: AbortSignal; freshSuffix: string } {
  const isSignal =
    signalOrOptions instanceof AbortSignal ||
    (typeof signalOrOptions === "object" && signalOrOptions !== null && "aborted" in signalOrOptions);
  const signal = isSignal ? (signalOrOptions as AbortSignal) : signalOrOptions?.signal;
  const fresh = isSignal ? options?.fresh : (options?.fresh ?? signalOrOptions?.fresh);
  const freshSuffix = fresh !== undefined ? `&fresh=${fresh ? "true" : "false"}` : "";
  return { signal, freshSuffix };
}

export function doctorOrigin(raw: string) {
  const url = new URL(raw);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    ["3425", "3430", "3446"].includes(url.port) ||
    url.search ||
    url.hash
  ) {
    throw Error("自检地址无效或端口受保护");
  }
  return url.origin;
}
