import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import type { UnifiedScheduleEntry } from "../../shared/protocol";

export const PORACODE_DIR_NAME = ".poracode";
export const PORACODE_STATE_DB_NAME = "state.sqlite";
export const PORACODE_PROTECTED_PROCESSES = [
  "Poracode.exe",
  "watchdog",
  "winWslBridge",
  "syn-v2.exe",
] as const;

export function resolvePoracodeDataDir(userHome = os.homedir()): string {
  return path.join(userHome, PORACODE_DIR_NAME);
}

export function resolvePoracodeStateDbPath(userHome = os.homedir()): string {
  return path.join(resolvePoracodeDataDir(userHome), PORACODE_STATE_DB_NAME);
}

export function readPoracodeSchedules(userHome = os.homedir()): UnifiedScheduleEntry[] {
  const file = resolvePoracodeStateDbPath(userHome);
  if (!fs.existsSync(file)) return [];
  const db = new DatabaseSync(pathToFileURL(file).href + "?immutable=1", { readOnly: true });
  try {
    return db
      .prepare("SELECT id,name,recurrence,enabled,next_run_at,last_run_at,last_status FROM scheduled_tasks")
      .all()
      .map((row) => {
        const date = (v: unknown) => {
          const d = new Date(typeof v === "number" ? v : String(v));
          return v != null && Number.isFinite(d.valueOf()) ? d.toISOString() : null;
        };
        return {
          id: "poracode:" + row.id,
          name: String(row.name),
          machine: "local",
          source: "poracode",
          schedule: String(row.recurrence),
          enabled: !!row.enabled,
          nextRunAt: date(row.next_run_at),
          lastRunAt: date(row.last_run_at),
          lastStatus: row.last_status == null ? null : String(row.last_status),
          detail: "Poracode",
        };
      });
  } finally {
    db.close();
  }
}
