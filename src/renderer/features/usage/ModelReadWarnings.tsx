import { AlertBanner, Btn } from "../../ui";
import { withParts, type ManagedModel } from "./managedModels";
import type { useModelManagement } from "./useModelManagement";

export function ModelReadWarnings({ management, models }: {
  management: ReturnType<typeof useModelManagement>;
  models: ManagedModel[];
}) {
  const { routingError, providersError, visibilityError, loadRouting, loadProviders, loadEntryVisibility,
    online, mutating, failure, save, blocked } = management;
  const retries = failure?.rows.flatMap(old => {
    const current = models.find(m => m.sourceKey === old.sourceKey && m.key === old.key);
    if (!current) return [];
    const parts = current.parts.filter(p => old.parts.some(o => p.id === o.id && p.source === o.source));
    return parts.length === old.parts.length ? [withParts(current, parts)] : [];
  });
  return <>
    {routingError && <AlertBanner variant="warning" className="shrink-0" action={<Btn disabled={!online || mutating} size="xs" onClick={() => void loadRouting()}>重试</Btn>}>聚合渠道模型目录读取失败，{routingError}</AlertBanner>}
    {providersError && <AlertBanner variant="warning" className="shrink-0" action={<Btn disabled={!online || mutating} size="xs" onClick={() => void loadProviders()}>重试</Btn>}>纯 API Key 渠道读取失败，{providersError}</AlertBanner>}
    {visibilityError && <AlertBanner variant="warning" className="shrink-0" action={<Btn disabled={!online || mutating} size="xs" onClick={() => void loadEntryVisibility()}>重试</Btn>}>未读到直连开关，{visibilityError}</AlertBanner>}
    {failure && retries && <AlertBanner variant="error" role="alert" className="shrink-0" action={
      <Btn size="xs" data-testid="model-retry" disabled={retries.length !== failure.rows.length || retries.some(blocked)}
        onClick={() => void save(retries, failure.change)}>仅重试失败项</Btn>
    }>{failure.message}{retries.length !== failure.rows.length && " · 目录已变化，请重新选择"}</AlertBanner>}
  </>;
}
