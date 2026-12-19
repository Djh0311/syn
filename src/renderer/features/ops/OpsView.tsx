import { useCallback, useEffect, useRef, useState } from "react";
import { Plus, Server } from "lucide-react";
import type { OpsRemoteMachine } from "../../../shared/protocol";
import { usePageNode, useWorkbench, governanceClient, WorkbenchInputError } from "../../store/workbenchStore";
import { Btn, EmptyState, Modal, PageHeader, PageShell, PageSubBar, Seg, SelectMenu, useUiPersistedState } from "../../ui";
import { MachineModal } from "../../widgets/MachineModal";
import { RemoteServerModal } from "./RemoteServerModal";
import { UpgradesPanel } from "./UpgradesPanel";
import {
  Action,
  extractSelectedInboxAlertKey,
  isBackupOpsAlertKey,
  isOpsTab,
  normalizeOpsTab,
  opsTabs,
  runTone,
  serverTone,
  type OpenServiceLogFn,
  type OpsLogPreset,
  type OpsTab,
} from "./opsShared";
import { Hosts } from "./OpsHostsTab";
import { MonitorsAndAlerts } from "./OpsMonitorsAlertsTab";
import { Backup, MemoryBill } from "./OpsSchedulesLogsTab";

export {
  extractSelectedInboxAlertKey,
  isBackupOpsAlertKey,
  MemoryBill,
  opsTabs,
  runTone,
  serverTone,
  type OpsLogPreset,
};

const tabs = opsTabs;
const isOptionalDevice = (v: unknown): v is string | undefined => v === undefined || (typeof v === "string" && v.length > 0);

export function OpsView({
  initialDevice,
  initialTab,
}: {
  initialDevice?: string;
  initialTab?: OpsTab | string;
}) {
  const page = usePageNode();
  const id = page.nodeId;
  const pendingOpsTab = useWorkbench((s) => s.pendingOpsTab);
  const [tab, setTab] = useUiPersistedState<OpsTab>("syn-ui:ops-tab", "机器与算力", isOpsTab);
  const [device, choose] = useUiPersistedState<string | undefined>(
    "syn-ui:ops-selected-device",
    initialDevice,
    isOptionalDevice,
  );

  useEffect(() => {
    if (initialDevice) choose(initialDevice);
  }, [initialDevice, choose]);

  useEffect(() => {
    if (pendingOpsTab) {
      const mapped = normalizeOpsTab(pendingOpsTab);
      if (mapped) setTab(mapped);
      useWorkbench.setState({ pendingOpsTab: undefined });
      return;
    }
    if (initialTab) {
      const mapped = normalizeOpsTab(initialTab);
      if (mapped) setTab(mapped);
    }
  }, [pendingOpsTab, initialTab, setTab]);

  const [logPreset, setLogPreset] = useState<OpsLogPreset | undefined>(undefined);
  const presetSeqRef = useRef(0);
  const openServiceLog = useCallback<OpenServiceLogFn>(
    (preset) => {
      presetSeqRef.current += 1;
      setLogPreset({ ...preset, seq: presetSeqRef.current });
      setTab("备份与维护");
    },
    [setTab],
  );

  const handleTabChange = useCallback(
    (nextTab: OpsTab) => {
      if (nextTab !== "备份与维护") {
        setLogPreset(undefined);
      }
      setTab(nextTab);
    },
    [setTab],
  );

  const refreshOps = useCallback(() => {
    useWorkbench.setState((s) => ({ opsVersion: s.opsVersion + 1 }));
  }, []);

  /** `edit` set = open straight into editing that machine; empty object = the add / manage list. */
  const [machineDialog, setMachineDialog] = useState<{ edit?: string }>();
  const [serverDialog, setServerDialog] = useState<{ initial?: OpsRemoteMachine }>();
  const [upgradeId, setUpgradeId] = useState<string>();
  const upgradeLabel = useWorkbench((s) => (upgradeId ? s.nodes[upgradeId]?.config.label : undefined));

  const header = (
    <PageHeader
      title="设备"
      sub={
        page.online.length > 0
          ? `${page.online.length} 台 Syn 节点在线`
          : "未连接节点"
      }
    />
  );

  const subBar = (
    <PageSubBar
      left={
        <Seg
          className="max-w-full flex-wrap"
          value={tab}
          onChange={handleTabChange}
          options={tabs.map((v) => ({ v, l: v }))}
        />
      }
      right={
        <>
          {tab === tabs[0] && (
            <>
              <Btn variant="outline" disabled={!id} onClick={() => setServerDialog({})}>
                <Plus size={13} aria-hidden />
                添加服务器
              </Btn>
              <Btn variant="solid" onClick={() => setMachineDialog({})}>
                <Plus size={13} aria-hidden />
                添加机器
              </Btn>
              <Action
                disabled={!id}
                title="只读取服务器上的服务、容器和端口信息，不会做任何改动"
                done="扫描完成"
                run={async () => {
                  const result = await governanceClient(id).opsScanRun();
                  if (result.failed.length) {
                    throw new WorkbenchInputError("这些服务器没扫描成功：" + result.failed.join("、"));
                  }
                  refreshOps();
                }}
              >
                立即扫描
              </Action>
            </>
          )}
          {page.online.length > 1 && (
            <SelectMenu
              ariaLabel="机器"
              value={id}
              onChange={page.choose}
              options={page.online.map((n) => ({
                value: n.config.nodeId,
                label: n.config.label,
              }))}
            />
          )}
        </>
      }
    />
  );

  return (
    <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden text-[13px]">
      <PageShell header={header} subBar={subBar}>
        <div key={id} className="w-full space-y-4" data-ops-tab={tab}>
          {tab === tabs[0] ? (
            <Hosts
              id={id}
              device={device}
              choose={choose}
              editMachine={(edit) => setMachineDialog({ edit })}
              upgradeMachine={setUpgradeId}
              addServer={() => setServerDialog({})}
              editServer={(initial) => setServerDialog({ initial })}
              onOpenServiceLog={openServiceLog}
              onActionDone={refreshOps}
            />
          ) : !id ? (
            <EmptyState
              icon={<Server size={22} />}
              title="还没有在线的机器"
              hint="连上一台机器后，这里会显示它管理的服务器与监控数据。"
              action={
                <Btn variant="outline" onClick={() => setMachineDialog({})}>
                  <Plus size={13} aria-hidden />
                  添加机器
                </Btn>
              }
            />
          ) : tab === tabs[1] ? (
            <MonitorsAndAlerts
              id={id}
              onSelectDevice={(devId) => {
                choose(devId);
                setTab("机器与算力");
              }}
            />
          ) : (
            <Backup id={id} logPreset={logPreset} />
          )}
        </div>
      </PageShell>

      {machineDialog && (
        <MachineModal kind="machine" editNodeId={machineDialog.edit} close={() => setMachineDialog(undefined)} />
      )}
      {serverDialog && id && (
        <RemoteServerModal
          nodeId={id}
          initial={serverDialog.initial}
          onClose={() => setServerDialog(undefined)}
          onSaved={refreshOps}
        />
      )}
      {upgradeId && (
        <Modal open wide title={(upgradeLabel ?? "机器") + " · 版本升级"} onClose={() => setUpgradeId(undefined)}>
          <UpgradesPanel nodeId={upgradeId} />
        </Modal>
      )}
    </main>
  );
}
