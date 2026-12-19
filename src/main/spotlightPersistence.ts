import type { SpotlightConfigureReceipt, SpotlightStatus } from "./spotlightWindow";

export interface SpotlightShortcutControllerLike {
  status(): SpotlightStatus;
  configure(enabled: boolean, accelerator?: string): SpotlightStatus;
}

export function createSpotlightSettingsPersister(deps: {
  origin: string;
  fetchFn: typeof fetch;
  getToken: () => Promise<string | undefined>;
}) {
  return async (patch: { spotlightEnabled: boolean; spotlightShortcut: string }) => {
    const token = await deps.getToken();
    const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json" };
    if (token) headers.authorization = `Bearer ${token}`;
    const response = await deps.fetchFn(deps.origin + "/api/settings", {
      method: "PATCH",
      headers,
      body: JSON.stringify(patch),
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new Error(text.trim() || `内核配置保存失败 (HTTP ${response.status})`);
    }
  };
}

const controllerQueues = new WeakMap<object, Promise<unknown>>();

async function runConfigureSpotlightWithPersistence(
  controller: SpotlightShortcutControllerLike,
  enabled: boolean,
  accelerator: string,
  persist: (patch: { spotlightEnabled: boolean; spotlightShortcut: string }) => Promise<void>,
  onDisabled?: () => void,
): Promise<SpotlightConfigureReceipt> {
  const prev = controller.status();
  const next = controller.configure(enabled, accelerator);
  if (next.conflict) {
    const restored = controller.configure(prev.enabled, prev.accelerator);
    return {
      enabled: restored.enabled,
      registered: restored.registered,
      accelerator: restored.accelerator,
      conflict: true,
      ok: false,
      persisted: false,
      rolledBack: true,
      error: `快捷键 ${next.accelerator} 已被系统或其他软件占用`,
    };
  }
  try {
    await persist({ spotlightEnabled: next.enabled, spotlightShortcut: next.accelerator });
    if (!next.enabled) onDisabled?.();
    return { ...next, ok: true, persisted: true, rolledBack: false };
  } catch (err) {
    const restored = controller.configure(prev.enabled, prev.accelerator);
    const error = err instanceof Error && err.message.trim() ? err.message.trim() : "快捷键保存失败";
    return {
      ...restored,
      ok: false,
      persisted: false,
      rolledBack: true,
      error,
    };
  }
}

export function configureSpotlightWithPersistence(
  controller: SpotlightShortcutControllerLike,
  enabled: boolean,
  accelerator: string,
  persist: (patch: { spotlightEnabled: boolean; spotlightShortcut: string }) => Promise<void>,
  onDisabled?: () => void,
): Promise<SpotlightConfigureReceipt> {
  const previous = controllerQueues.get(controller) ?? Promise.resolve();
  const task = previous
    .catch(() => undefined)
    .then(() =>
      runConfigureSpotlightWithPersistence(controller, enabled, accelerator, persist, onDisabled),
    );
  const settled = task.then(
    () => undefined,
    () => undefined,
  );
  controllerQueues.set(controller, settled);
  return task;
}
