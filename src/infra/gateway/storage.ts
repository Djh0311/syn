import fs from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { MachineDescriptor } from "../../shared/protocol";

export interface Locations {
  dataDir: string;
  machine: MachineDescriptor;
  userHome?: string;
  magpieConfigDir?: string;
  lennyDir?: string;
  magpieBin?: string;
}

export type Row = Record<string, any>;
export const isRow = (v: unknown): v is Row => !!v && typeof v === "object" && !Array.isArray(v);
export const rowsOf = (v: unknown): Row[] => (Array.isArray(v) ? v.filter(isRow) : []);
export const nonempty = (v: unknown): v is string => typeof v === "string" && !!v;

export type Run = (
  bin: string,
  args: string[],
  options: { timeout: number; maxBuffer: number; env?: NodeJS.ProcessEnv },
) => Promise<{ stdout: string | Buffer; stderr?: string | Buffer }>;

export const run: Run = promisify(execFile);

export class GatewayStorageReadError extends Error {
  readonly status = 500;
  readonly statusCode = 500;
  constructor(
    readonly code: "STORAGE_CORRUPT_JSON" | "STORAGE_READ_ERROR",
    readonly file: string,
    message: string,
    cause?: unknown,
  ) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = "GatewayStorageReadError";
  }
}

export interface ReadJsonOptions {
  allowCorruptFallback?: boolean;
  onError?: (err: GatewayStorageReadError) => void;
}

export function readJsonWithStatus<T>(
  file: string,
  fallback: T,
): { ok: true; missing: boolean; data: T } | { ok: false; missing: false; data: T; error: GatewayStorageReadError } {
  let rawText: string;
  try {
    rawText = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { ok: true, missing: true, data: fallback };
    }
    return {
      ok: false,
      missing: false,
      data: fallback,
      error: new GatewayStorageReadError(
        "STORAGE_READ_ERROR",
        file,
        `读取文件失败 (${file}): ${err instanceof Error ? err.message : String(err)}`,
        err,
      ),
    };
  }
  try {
    return { ok: true, missing: false, data: JSON.parse(rawText) as T };
  } catch (err) {
    return {
      ok: false,
      missing: false,
      data: fallback,
      error: new GatewayStorageReadError(
        "STORAGE_CORRUPT_JSON",
        file,
        `JSON 语法损坏 (${file}): ${err instanceof Error ? err.message : String(err)}`,
        err,
      ),
    };
  }
}

export function read<T>(file: string, fallback: T, opts?: ReadJsonOptions): T {
  const res = readJsonWithStatus(file, fallback);
  if (res.ok) return res.data;
  opts?.onError?.(res.error);
  if (opts?.allowCorruptFallback) return res.data;
  throw res.error;
}

export function lines(
  file: string,
  opts?: { strict?: boolean; onCorruptLine?: (info: { line: number; error: unknown }) => void },
): Row[] {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new GatewayStorageReadError(
      "STORAGE_READ_ERROR",
      file,
      `读取 JSONL 文件失败 (${file}): ${err instanceof Error ? err.message : String(err)}`,
      err,
    );
  }
  const rows: Row[] = [];
  const rawLines = raw.split("\n");
  for (let idx = 0; idx < rawLines.length; idx++) {
    const line = rawLines[idx];
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (row && typeof row === "object") rows.push(row);
    } catch (err) {
      opts?.onCorruptLine?.({ line: idx + 1, error: err });
      if (opts?.strict) {
        throw new GatewayStorageReadError(
          "STORAGE_CORRUPT_JSON",
          file,
          `JSONL 第 ${idx + 1} 行语法损坏 (${file})`,
          err,
        );
      }
    }
  }
  return rows;
}

export function directory(dir: string) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

export function atomic(file: string, body: string, mode = 0o600) {
  directory(dirname(file));
  const temp = file + "." + randomUUID();
  fs.writeFileSync(temp, body, { mode, flag: "wx" });
  try {
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

export function fail(message: string, status = 400): never {
  throw Object.assign(new Error(message), { status, statusCode: status });
}

const pending = new Map<string, Promise<unknown>>();
export async function serialize<T>(key: string, work: () => Promise<T>) {
  const task = (pending.get(key) ?? Promise.resolve()).catch(() => {}).then(work);
  pending.set(key, task);
  try {
    return await task;
  } finally {
    if (pending.get(key) === task) pending.delete(key);
  }
}
