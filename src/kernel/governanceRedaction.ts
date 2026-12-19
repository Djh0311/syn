import { redactSecrets } from "../shared/blackbox";

// Serialize first so Error messages and custom JSON representations also pass through the scrubber.
export function redactGovernanceJson(value: unknown): unknown {
  const json = JSON.stringify(value, (_key, field) => (field instanceof Error ? field.message : field));
  return JSON.parse(json, (key, field) => {
    if (
      field !== null &&
      field !== "" &&
      /token|password|passwd|secret|api[-_ ]?key|private[-_ ]?key|access[-_ ]?key|authorization|cookie|credential|密钥|密码|口令/i.test(
        key,
      )
    ) {
      return "[REDACTED]";
    }
    if (typeof field === "string") return redactSecrets(field);
    if (Array.isArray(field)) {
      return field.map((arg, i) =>
        typeof field[i - 1] === "string" &&
        /^--?(?:auth[-_]token|access[-_]token|token|password|api[-_]key|secret)$/i.test(field[i - 1])
          ? "[REDACTED]"
          : arg,
      );
    }
    if (field && typeof field === "object" && !Array.isArray(field)) {
      return Object.fromEntries(Object.entries(field).map(([name, val]) => [redactSecrets(name), val]));
    }
    return field;
  });
}
