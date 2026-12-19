export function catalogMismatch() {
  const gateway = Array.from({ length: 89 }, (_, i) => "lenny/model-" + (i + 1));
  const enabled = gateway.slice(0, 42);
  const swapped = [...enabled.slice(0, -1), gateway[42]];
  return { gateway, enabled, swapped };
}
