import type { AcpConfigOption } from "./protocol";

/** Only the observed, two-way speed controls. Ultra, planning and effort are different settings. */
export function resolveFastMode(options?: readonly AcpConfigOption[]) {
  const choices = options?.filter(opt => opt.id === "fast-mode" || opt.id === "speed");
  const opt = choices?.length === 1 && choices[0];
  if (!opt || !opt.interactive || (opt.category && opt.category !== "model_config")) return;
  const values = opt.options.flatMap(group => "options" in group ? group.options.map(x => x.value) : [group.value]);
  const [off, on] = opt.id === "fast-mode" ? ["off", "on"] : ["standard", "fast"];
  if (values.length !== 2 || !values.includes(off) || !values.includes(on) || !values.includes(opt.currentValue)) return;
  return { configId: opt.id, off, on, enabled: opt.currentValue === on };
}
