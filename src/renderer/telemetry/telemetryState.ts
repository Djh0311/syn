import { useSyncExternalStore } from "react";
import { DEFAULT_TELEMETRY_CONFIG, TelemetryConfigPatchSchema, TelemetryConfigSchema, type TelemetryConfig } from "../../shared/telemetrySchema";

type Patch = Partial<TelemetryConfig>;
type SaveResult = { config: TelemetryConfig; persisted: boolean };
interface TelemetryBridge {
  getTelemetryConfig?(): Promise<unknown>;
  setTelemetryConfig?(patch: Patch): Promise<SaveResult>;
}
export const telemetryBridge = () => (globalThis.window as { synDesktop?: TelemetryBridge } | undefined)?.synDesktop;
let config = DEFAULT_TELEMETRY_CONFIG;
const subscribers = new Set<(next: TelemetryConfig) => void>();
function publish(next: TelemetryConfig) {
  config = next;
  for (const fn of subscribers) fn(next);
}
export const getTelemetryConfig = () => config;
export function subscribeTelemetryConfig(fn: (next: TelemetryConfig) => void) {
  subscribers.add(fn);
  return () => { subscribers.delete(fn); };
}
// Keep pending withdrawals over older IPC acknowledgements until their own write completes.
const pending = new Set<Patch>();
let writes = Promise.resolve();
let revision = 0;
function publishConfirmed(next: TelemetryConfig) {
  publish(Object.assign({}, next, ...pending));
}
export async function setTelemetryConfig(input: Patch): Promise<SaveResult> {
  const patch = TelemetryConfigPatchSchema.parse(input);
  const next = TelemetryConfigSchema.parse({ ...config, ...patch });
  revision++;
  const bridge = telemetryBridge();
  const revoke = Object.fromEntries(Object.entries(patch).filter(([, value]) => value === false || value === ""));
  const withdrawing = Object.keys(revoke).length > 0;
  if (withdrawing) publish({ ...config, ...revoke });
  if (!bridge?.setTelemetryConfig) {
    publish(next);
    return { config: next, persisted: true };
  }
  pending.add(revoke);

  const save = async () => {
    try {
      const result = await bridge.setTelemetryConfig!(patch);
      if (!result.persisted && !withdrawing) throw Error("无法保存遥测配置");
      revision++;
      pending.delete(revoke);
      publishConfirmed(TelemetryConfigSchema.parse(result.config));
      return { config, persisted: result.persisted };
    } catch (error) {
      revision++;
      pending.delete(revoke);
      if (!withdrawing) throw error;
      return { config, persisted: false };
    }
  };
  const result = writes.then(save);
  writes = result.then(() => {}, () => {});
  return result;
}
export async function hydrateTelemetryConfig() {
  const before = revision;
  const result = TelemetryConfigSchema.safeParse(await telemetryBridge()?.getTelemetryConfig?.());
  if (before === revision && !pending.size && result.success) publish(result.data);
  return config;
}
export function useTelemetryConfig() {
  return useSyncExternalStore(subscribeTelemetryConfig, getTelemetryConfig, getTelemetryConfig);
}
