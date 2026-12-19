import { Suspense, lazy, type ReactNode } from "react";
import type { ApiKeyProviderPublic } from "../../../shared/contracts/apiKeyProviders";
import { EmptyState } from "../../ui";
import { PURE_LABOR_CHANNEL_ID } from "./usageHelpers";
import { VendorLightweightModelGrid } from "./VendorLightweightModelGrid";

const OpenCodeAccountCard = lazy(() =>
  import("../../widgets/AccountCard/OpenCodeAccountCard").then((m) => ({ default: m.OpenCodeAccountCard })),
);
const OmpAccountCard = lazy(() =>
  import("../../widgets/AccountCard/OmpAccountCard").then(m => ({ default: m.OmpAccountCard })),
);
const ApiKeyProvidersSection = lazy(() =>
  import("../../widgets/VendorModelList/ApiKeyProvidersSection").then((m) => ({ default: m.ApiKeyProvidersSection })),
);

export function UsageVendorStage({
  activeChannel,
  activeVendorLabel,
  activeNodeId,
  isOnlineActiveNode,
  refreshTick,
  nodeSwitcher,
  renderAccountManager,
  onOpenAllModels,
  onApiKeyProvidersChange,
}: {
  activeChannel: string;
  activeVendorLabel: string;
  activeNodeId?: string;
  isOnlineActiveNode: boolean;
  refreshTick: number;
  nodeSwitcher?: ReactNode;
  renderAccountManager: (focusSource?: string) => ReactNode;
  onOpenAllModels: () => void;
  onApiKeyProvidersChange?: (providers: ApiKeyProviderPublic[] | null) => void;
}) {
  return (
    <div className="space-y-4" data-testid={`usage-vendor-stage-${activeChannel}`}>
      {activeChannel === "opencode" || activeChannel === "omp" ? (
        <div className="space-y-3" data-testid={`usage-${activeChannel}-stage`}>
          {!isOnlineActiveNode || !activeNodeId ? (
            <>
              {nodeSwitcher && <div className="flex justify-end">{nodeSwitcher}</div>}
              <EmptyState title="没有在线的机器" hint={`机器连上后，可在这里管理 ${activeVendorLabel} 独立直连。`} />
            </>
          ) : (
            <Suspense fallback={<p className="text-xs text-muted-foreground">正在加载 {activeVendorLabel}…</p>}>
              {activeChannel === "omp"
                ? <OmpAccountCard key={activeNodeId} nodeId={activeNodeId} nodeSwitcher={nodeSwitcher} />
                : <OpenCodeAccountCard key={activeNodeId} nodeId={activeNodeId} nodeSwitcher={nodeSwitcher} />}
            </Suspense>
          )}
        </div>
      ) : activeChannel === "apikey" ? (
        <div className="space-y-3" data-testid="usage-apikey-stage">
          {!isOnlineActiveNode || !activeNodeId ? (
            <>
              {nodeSwitcher && <div className="flex justify-end">{nodeSwitcher}</div>}
              <EmptyState title="没有在线的机器" hint="机器连上后，可在这里管理纯 API Key 通用网关渠道。" />
            </>
          ) : (
            <Suspense fallback={<p className="text-xs text-muted-foreground">正在加载纯 API Key 渠道…</p>}>
              <ApiKeyProvidersSection
                key={`${activeNodeId}:standard`}
                nodeId={activeNodeId}
                groupFilter="standard"
                nodeSwitcher={nodeSwitcher}
                onProvidersChange={onApiKeyProvidersChange}
              />
            </Suspense>
          )}
        </div>
      ) : activeChannel === PURE_LABOR_CHANNEL_ID ? (
        <div className="space-y-3" data-testid="usage-pure-labor-stage">
          {!isOnlineActiveNode || !activeNodeId ? (
            <>
              {nodeSwitcher && <div className="flex justify-end">{nodeSwitcher}</div>}
              <EmptyState title="没有在线的机器" hint="机器连上后，可在这里管理纯苦力池高危轮换渠道。" />
            </>
          ) : (
            <Suspense fallback={<p className="text-xs text-muted-foreground">正在加载纯苦力池…</p>}>
              <ApiKeyProvidersSection
                key={`${activeNodeId}:pure_labor`}
                nodeId={activeNodeId}
                groupFilter="pure_labor"
                nodeSwitcher={nodeSwitcher}
                onProvidersChange={onApiKeyProvidersChange}
              />
            </Suspense>
          )}
        </div>
      ) : (
        renderAccountManager(activeChannel)
      )}

      {activeChannel !== "apikey" && activeChannel !== PURE_LABOR_CHANNEL_ID && isOnlineActiveNode && activeNodeId && (
        <VendorLightweightModelGrid
          nodeId={activeNodeId}
          vendorId={activeChannel}
          vendorLabel={activeVendorLabel}
          refreshKey={refreshTick}
          onOpenAllModels={onOpenAllModels}
        />
      )}
    </div>
  );
}
