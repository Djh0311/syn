import { DatabaseSync } from "node:sqlite";
import { isRecognizedAgyStepModel } from "../../shared/modelRules";

// Decode length-delimited fields and skip scalar values. Unknown wire types invalidate the step.
function fields(bytes: Uint8Array) {
  const result = new Map<number, Uint8Array | null>();
  let pos = 0;
  function varint() {
    let value = 0;
    for (let shift = 0; shift < 70 && pos < bytes.length; shift += 7) {
      const b = bytes[pos++];
      value += (b & 127) * 2 ** shift;
      if (b < 128) return value;
    }
    throw Error("invalid varint");
  }
  while (pos < bytes.length) {
    const key = varint(),
      num = Math.floor(key / 8),
      type = key % 8;
    if (!Number.isSafeInteger(num) || num <= 0) throw Error("invalid field");
    let value = null;
    if (type === 0) varint();
    else {
      const size = type === 1 ? 8 : type === 5 ? 4 : type === 2 ? varint() : -1;
      if (size < 0 || size > bytes.length - pos) throw Error("invalid length");
      if (type === 2) value = bytes.subarray(pos, pos + size);
      pos += size;
    }
    result.set(num, value);
  }
  return result;
}
function model(bytes: Uint8Array) {
  const outer = fields(bytes).get(24);
  if (!outer) return;
  const config = fields(outer);
  let selected: string | undefined;
  for (const key of [8, 20]) {
    if (!config.has(key)) continue;
    const raw = config.get(key);
    if (!raw) return;
    const name = new TextDecoder("utf-8", { fatal: true }).decode(raw);
    if (
      !isRecognizedAgyStepModel(name) ||
      (selected && selected !== name)
    )
      return;
    selected = name;
  }
  return selected;
}
export function readStepModels(path: string) {
  const models = new Map<number, string>();
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    for (const { idx, metadata } of db
      .prepare("SELECT idx,metadata FROM steps WHERE metadata IS NOT NULL")
      .iterate()) {
      if (typeof idx !== "number" || !(metadata instanceof Uint8Array)) continue;
      try {
        const name = model(metadata);
        if (name) models.set(idx, name);
      } catch {
        /* Incompatible protobuf for this step. */
      }
    }
  } catch {
    /* Transcript-level model is the fallback. */
  } finally {
    db?.close();
  }
  return models;
}
