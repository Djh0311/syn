import { modelNodeHint } from "./modelNodeHint";
import { useMemo } from "react";
import { ArrowRight } from "lucide-react";
import { sortModelsForDisplay } from "../../../shared/modelSorting";
import { normalizeBrandId } from "../../../shared/brandCatalog";
import * as api from "../../store/workbenchStore";
import { Btn, Card, Tag } from "../../ui";
import { ManagedModelRow } from "./ManagedModelRow";
import { aggregateModelRows, entryModelRows } from "./managedModels";
import { useModelManagement } from "./useModelManagement";
import { ModelReadWarnings } from "./ModelReadWarnings";

/**
 * Lightweight per-vendor model switch grid rendered under account cards when a single vendor is active.
 */
type VendorGridProps = {
  nodeId: string;
  vendorId: string;
  vendorLabel: string;
  refreshKey?: number;
  onOpenAllModels?: () => void;
};

export function VendorLightweightModelGrid(props: VendorGridProps) {
  const node = api.useWorkbench((state) => state.nodes[props.nodeId]);
  const unavailable = modelNodeHint(node);
  if (unavailable) return <Card>{unavailable}</Card>;
  return <NodeModelGrid key={JSON.stringify([props.nodeId, node.connectionGeneration, node.snapshot?.epoch, props.vendorId])} {...props} />;
}

function NodeModelGrid({
  nodeId,
  vendorId,
  vendorLabel,
  refreshKey = 0,
  onOpenAllModels,
}: VendorGridProps) {
  const management = useModelManagement(nodeId, refreshKey, vendorId, false);
  const { machine, online, snapshotEntries, entryOverrides, routingData, blocked, save } = management;
  const canonicalVendor = normalizeBrandId(vendorId);
  const models = useMemo(() => {
    const entries = snapshotEntries.filter(e => normalizeBrandId(e.id) === canonicalVendor && e.id !== "lenny");
    const rows = [
      ...entries.flatMap(e => entryModelRows(e, entryOverrides[e.id])),
      ...aggregateModelRows(routingData, canonicalVendor),
    ];
    return sortModelsForDisplay(rows, row => ({ id: row.id, name: row.name, vendor: vendorLabel }));
  }, [vendorLabel, snapshotEntries, entryOverrides, routingData, canonicalVendor]);

  const enabledCount = models.filter((m) => m.enabled).length;

  return (
    <Card className="space-y-3 p-3.5" data-testid="vendor-lightweight-model-grid">
      {!online && <p>正在重新连接，显示上次的模型目录，暂不可修改</p>}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h3 className="text-xs font-semibold text-foreground">{vendorLabel} 模型开关</h3>
          {models.length > 0 && (
            <Tag className="num">
              {enabledCount} / {models.length} 开启
            </Tag>
          )}
        </div>
        {onOpenAllModels && (
          <Btn size="xs" variant="ghost" onClick={onOpenAllModels}>
            全部模型总表 <ArrowRight size={11} aria-hidden />
          </Btn>
        )}
      </div>

      <ModelReadWarnings management={management} models={models} />
      {models.length === 0 ? (
        <p className="py-3 text-xs text-muted-foreground">
          {vendorLabel} 暂未发现可独立开关的模型目录；可在右上角「全部模型」查看全站模型。
        </p>
      ) : (
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
          {models.map(m => (
            <ManagedModelRow key={m.key} row={m} machine={machine} compact disabled={blocked(m)}
              onChange={(row, next) => void save([row], next)} />
          ))}
        </div>
      )}
    </Card>
  );
}
