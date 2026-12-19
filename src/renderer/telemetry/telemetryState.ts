import { useSyncExternalStore } from "react";
import { DEFAULT_TELEMETRY_CONFIG, TelemetryConfigSchema, type TelemetryConfig, type UxSensorEvent } from "../../shared/uxSensorSchema";

type Patch = Partial<TelemetryConfig>;
type SaveResult = { config: TelemetryConfig; persisted: boolean };
interface TelemetryBridge {
  getTelemetryConfig?(): Promise<unknown>;
  setTelemetryConfig?(patch: Patch): Promise<SaveResult>;
  flushUxSensor?(events: UxSensorEvent[]): Promise<unknown>;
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
export async function setTelemetryConfig(patch: Patch): Promise<SaveResult> {
  const next = TelemetryConfigSchema.parse({ ...config, ...patch });
  revision++;
  const bridge = telemetryBridge();
  const revoke = Object.fromEntries(Object.entries(patch).filter(([, value]) => value === false || value === ""));
  const withdrawing = Object.keys(revoke).length > 0;
  // Import on demand: the sensor singleton reads this store when it initializes.
  const prepare = async () => {
    let flush: unknown;
    if (patch.sensorEnabled === false || patch.recordingMode === false) {
      const { uxSensor } = await import("./uxSensor");
      try { flush = uxSensor.flushNow({ force: true }); } catch { /* Still revoke. */ }
    }
    if (withdrawing) publish({ ...config, ...revoke });
    try { await flush; } catch { /* A failed final batch must never block withdrawal. */ }
  };
  if (!bridge?.setTelemetryConfig) {
    if (withdrawing) await prepare();
    publish(next);
    return { config: next, persisted: true };
  }
  pending.add(revoke);
  const ready = prepare();
  const save = async () => {
    await ready;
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
