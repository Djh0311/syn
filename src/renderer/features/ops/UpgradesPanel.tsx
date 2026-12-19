import { upgradeActionLabel } from "../../store/gatewayLabels";
import { Suspense, lazy, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import type { GatewayStatusResponse, GatewayUpgradesResponse } from "../../../shared/protocol";
import * as api from "../../store/workbenchStore";
import { isResourceFresh, readResource, useModuleInvalidation, writeResource } from "../../store/resourceStore";
import { MachineSelector } from "../../widgets/AccountCard/RoutingPanel";
import { SelectMenu, Btn, Card, Dot, EmptyState, Seg, Tag, formatTime } from "../../ui";
import { AlertBanner } from "../../ui/AlertBanner";
import { FleetUpgradeCard } from "./FleetUpgradeCard";
const AgentAutoUpgradeCard = lazy(() =>
  import("./AgentAutoUpgradeCard").then((m) => ({ default: m.AgentAutoUpgradeCard })),
);
function DeferredAgentAutoUpgradeCard({ nodeId }: { nodeId: string }) {
  const [ready, setReady] = useState(false);
  useEffect(() => { const t = window.setTimeout(() => setReady(true), 120); return () => window.clearTimeout(t); }, [nodeId]);
  return ready ? <Suspense fallback={null}><AgentAutoUpgradeCard nodeId={nodeId} /></Suspense> : null;
}
/** Without `nodeId` it picks a machine itself (用量 page); with `nodeId` it shows only that machine (运维 → 机器卡片 → 版本升级). */
export function UpgradesPanel({nodeId}: {nodeId?: string} = {}) {
  if (nodeId) return <div className="space-y-4"><MachineUpgrades key={nodeId} id={nodeId}/></div>;
  return <PickedUpgrades/>;
}
function PickedUpgrades() {
  const nodes=api.useWorkbench(s=>s.nodes);
  const [id,setId]=useState(()=>Object.values(nodes).find(n=>n.status==="online" && n.config.isLocal)?.config.nodeId ?? Object.values(nodes).find(n=>n.status==="online")?.config.nodeId ?? "");
  useEffect(()=>{
    if (id && nodes[id]) return;
    const online = Object.values(nodes).find(n=>n.status==="online" && n.config.isLocal) ?? Object.values(nodes).find(n=>n.status==="online");
    if (online) setId(online.config.nodeId);
  },[nodes,id]);
  // One machine: nothing to choose, so no selector (the machine is implied).
  const multi = Object.keys(nodes).length > 1;
  return <div className="mx-auto max-w-[1200px] space-y-4 p-5">
    {(multi || !id) && <MachineSelector value={id} onChange={setId}/>}
    {id ? <MachineUpgrades key={id} id={id}/> : <EmptyState title="没有在线的机器" hint="机器连上后，这里会显示账号网关、Claude Team 和各组件的版本状态。"/>}
  </div>;
}
type UpgradesCache = {status?:GatewayStatusResponse;up?:GatewayUpgradesResponse};
const categories = [
  ["official-cli","官方命令行工具"],["acp-adapter","智能体连接组件"],["subscription-plugin","订阅插件"],["gateway-engine","网关引擎"],
] as const;
function MachineUpgrades({id}:{id:string}) {
  const invalidationTick = useModuleInvalidation(id, "upgrades");
  const revision = api.useWorkbench((s) => s.gatewayRevision);
  const resourceRev = `${revision}#${invalidationTick}`;
  const cachedInit = readResource<UpgradesCache>(id, "upgrades", resourceRev)?.data;
  const [status,setStatus]=useState<GatewayStatusResponse|undefined>(cachedInit?.status),[up,setUp]=useState<GatewayUpgradesResponse|undefined>(cachedInit?.up);
  const [desktopUpgrade,setDesktopUpgrade]=useState<{
    state:{activeVersion:string|null;previousVersion:string|null;installDir?:string|null;lastGoodBackupId:string|null;recoveryCommand:string};
    lockReport:{locked:boolean;blockers:{detail:string}[]}|null;
  }|null>(null);
  const [desktopVersion,setDesktopVersion]=useState(""),[desktopPackageDir,setDesktopPackageDir]=useState(""),[desktopInstallDir,setDesktopInstallDir]=useState("");
  const [versions,setVersions]=useState<Record<string,string>>({}),[busy,setBusy]=useState<string>(),[error,setError]=useState(""),[loading,setLoading]=useState(false);
  const lock=useRef(false),alive=useRef(true),abortRef=useRef<AbortController|null>(null);
  const node=api.useWorkbench(s=>s.nodes[id]);
  const online=node?.status==="online";
  const isLocalNode=node?.config.isLocal===true;
  async function loadDesktopInfo(signal?: AbortSignal) {
    try {
      const res = await api.loadDesktopUpgradeStatus(id, desktopInstallDir.trim() || undefined, signal);
      if (!alive.current || signal?.aborted) return;
      setDesktopUpgrade(res);
      if (!desktopInstallDir && res.state.installDir) setDesktopInstallDir(res.state.installDir);
      return;
    } catch {
      // Optional on older remote kernels; only fall back to local Electron IPC when viewing the local node.
    }
    if (isLocalNode && typeof window.synDesktop?.desktopUpgradeStatus === "function") {
      try {
        const res = await window.synDesktop.desktopUpgradeStatus(desktopInstallDir.trim() || undefined);
        if (!alive.current || signal?.aborted || !res?.state) return;
        setDesktopUpgrade(res);
        if (!desktopInstallDir && res.state.installDir) setDesktopInstallDir(res.state.installDir);
      } catch (e) {
        console.warn("[upgrades] desktopUpgradeStatus failed:", e);
      }
    } else if (alive.current && !signal?.aborted) {
      setDesktopUpgrade(null);
    }
  }
  async function refresh() {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    const results=await Promise.allSettled([api.loadGatewayStatus(id,controller.signal),api.loadGatewayUpgrades(id,controller.signal)]);
    if(!alive.current || controller.signal.aborted)return;
    void loadDesktopInfo(controller.signal);
    setLoading(false);
    const nextStatus = results[0].status==="fulfilled" ? results[0].value : undefined;
    const nextUp = results[1].status==="fulfilled" ? results[1].value : undefined;
    if(nextStatus)setStatus(nextStatus);
    if(nextUp)setUp(nextUp);
    const hasErr = results.some(r=>r.status==="rejected");
    if(!hasErr && (nextStatus || nextUp)) writeResource(id, "upgrades", resourceRev, {status:nextStatus ?? status,up:nextUp ?? up});
    setError(hasErr?"有部分信息暂时没读到，可点「刷新」重试":"");
  }
  useEffect(()=>{alive.current=true;setDesktopUpgrade(null);const c=readResource<UpgradesCache>(id, "upgrades", resourceRev);if(!c || !isResourceFresh(c)) void refresh(); else void loadDesktopInfo();
    return()=>{alive.current=false;abortRef.current?.abort();};},[id,isLocalNode,resourceRev]);
  /** `key` names the button that started the action so only that button shows a spinner. */
  async function act(key:string, fn:()=>Promise<unknown>, done="已完成") {if(lock.current)return;lock.current=true;setBusy(key);try{await fn();await refresh();toast.success(done);}catch(e){toast.error(api.errorLabel(e));}finally{lock.current=false;setBusy(undefined);}}
  const disabled=!!busy || !online;
  const components = up?.components ?? [];
  const history = [...(up?.history ?? [])].sort((a,b)=>b.at.localeCompare(a.at)).slice(0,10);
  return <>
    <div className="flex flex-wrap items-center gap-2">
      <p className="text-xs text-muted-foreground">账号网关、Claude Team 官方直连和各组件的运行与版本状态</p>
      <Btn className="ml-auto" loading={loading || busy==="refresh"} onClick={()=>act("refresh",refresh,"已刷新")}>刷新</Btn>
    </div>
    {error && <AlertBanner variant="warning">{error}</AlertBanner>}
    <FleetUpgradeCard nodeId={id} />
    <DeferredAgentAutoUpgradeCard nodeId={id} />
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
    <Card className="space-y-2 p-4 text-xs"><h3 className="text-[13px] font-medium">账号网关</h3>{status ? <>
      {status.magpie.unobserved ? <p className="text-muted-foreground">尚未检测（切换到网关模式后才会检测运行状态）</p> : <div className="flex flex-wrap items-center gap-2"><span className="inline-flex items-center gap-1.5"><Dot c={status.magpie.running?"bg-ok":"bg-muted-foreground"}/> {status.magpie.running?"运行中":"未运行"}</span><Tag>{{external:"使用已在运行的网关 · 退出 Syn 不会关闭它",managed:"由 Syn 启动和管理",none:"未启动"}[status.magpie.ownership]}</Tag></div>}
      <p className="text-muted-foreground">版本 {status.magpie.version ?? "未知"} · 端口 {status.magpie.gatewayPort} / {status.magpie.webPort}</p>
      {status.detail && <p className="text-muted-foreground">{status.detail}</p>}{status.magpie.error && <p className="text-warn">{status.magpie.error}</p>}
    </>:<p className="text-muted-foreground">{loading ? "正在读取…" : "暂时读不到状态"}</p>}</Card>
    <Card className="space-y-2 p-4 text-xs"><h3 className="text-[13px] font-medium">Claude Team 官方直连</h3>{status ? <>
      <p>官方命令行 {status.claude.installed ? status.claude.version ?? "已安装" : "未安装"} · {status.claude.loggedIn?"已登录"+(status.claude.subscriptionType ? "（"+status.claude.subscriptionType+"）" : ""):"未登录，需要本人在官方页面登录"}</p>
      <p className="text-muted-foreground">走官方直连，不参与账号网关的分流</p>
      <div className="flex flex-wrap items-center gap-2"><span className="text-muted-foreground">显示方式</span><fieldset disabled={disabled}><Seg value={status.claude.mode} options={[{v:"structured",l:"对话气泡"},{v:"terminal",l:"终端模式"}]} onChange={mode=>act("mode",async()=>{
        await api.setClaudeMode(id,{mode});
        if(mode==="terminal") {
          const state=api.useWorkbench.getState(), snapshot=state.nodes[id]?.snapshot;
          const thread=state.selected?.nodeId===id?snapshot?.threads.find(t=>t.threadId===state.selected?.threadId && t.entryId==="claude"):undefined;
          const projectId=thread?.projectId ?? snapshot?.projects.find(p=>!p.isSystem)?.projectId;
          if(projectId) await api.openClaudeTerminalResume(id,{projectId,threadId:thread?.threadId,sessionId:thread?.acpSessionId ?? undefined});
          else toast.info("已切到终端模式。先添加一个项目，才能打开 Claude 终端");
        }
      },mode==="terminal"?"已切到终端模式":"已切到对话气泡")}/></fieldset>
      <Btn variant="outline" className="ml-auto" loading={busy==="login"} disabled={disabled || !status.claude.installed} title={status.claude.installed ? undefined : "这台机器还没装 Claude 官方命令行"} onClick={()=>act("login",()=>api.openClaudeLoginTerminal(id,{}),"已打开登录终端")}>在终端里登录</Btn></div>
      {status.claude.error && <p className="text-warn">{status.claude.error}</p>}</> : <p className="text-muted-foreground">{loading ? "正在读取…" : "暂时读不到状态"}</p>}</Card></div>
    <Card className="space-y-3 p-4"><div className="flex flex-wrap items-center justify-between gap-2"><div><h3 className="text-[13px] font-medium">组件版本</h3><p className="text-[11px] text-muted-foreground">只能切换到这台机器已下载好的版本；切换前会先自检，不会中断进行中的对话；每台机器分别升级</p></div><Btn variant="outline" loading={busy==="check"} disabled={disabled} onClick={()=>act("check",()=>api.checkGatewayUpgrades(id),"已检查版本")}>检查新版本</Btn></div>
    {!components.length ? <p className="text-xs text-muted-foreground">{loading ? "正在读取组件版本…" : "还没有读到组件信息，可以点「检查新版本」。"}</p> : categories.filter(([category])=>components.some(c=>c.category===category)).map(([category,label])=><section key={category}><h4 className="py-2 text-xs text-muted-foreground">{label}</h4>{components.filter(c=>c.category===category).map(c=>{
      const options=[...new Set([c.latestVersion,...c.availableVersions])].filter(Boolean);
      const target=versions[c.componentId] ?? c.latestVersion;
      return <div key={c.componentId} className="space-y-2 border-t py-3 text-xs"><div className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 flex-1 font-medium">{c.name} <span className="font-normal text-muted-foreground">当前 {c.currentVersion}</span></span>
        {options.length > 1 ? <SelectMenu size="xs" ariaLabel={c.name+"目标版本"} value={target} onChange={v=>setVersions(old=>({...old,[c.componentId]:v}))} options={options.map(v=>({value:v,label:v}))}/> : options[0] && options[0] !== c.currentVersion ? <span className="text-muted-foreground">可切换到 {options[0]}</span> : null}
        <Btn size="xs" variant="outline" loading={busy==="switch:"+c.componentId} disabled={disabled || !c.canSwitch} title={c.canSwitch ? "先自检新版本，通过后再切换（执行前会请你确认）" : "目前没有可切换的版本"} onClick={()=>act("switch:"+c.componentId,()=>api.stageVerifyUpgrade(id,{componentId:c.componentId,targetVersion:target}),"自检完成，结果见下方")}>自检并切换</Btn>
        <span className="mx-1 h-4 w-px bg-border" aria-hidden/>
        <Btn size="xs" variant="warn" loading={busy==="rollback:"+c.componentId} disabled={disabled || !c.canRollback} title={c.canRollback ? "退回到上一个版本，执行前会请你确认" : "没有可退回的上一版"} onClick={()=>act("rollback:"+c.componentId,()=>api.rollbackUpgrade(id,{componentId:c.componentId}),"已退回上一版")}>退回上版</Btn>
      </div>
      <div className="flex flex-wrap gap-2">{(["launch","models","tool_call"] as const).map((step,i)=>{const check=c.lastVerification?.steps.find(s=>s.step===step);return <Tag key={step} className={check ? check.ok ? "text-ok" : "text-destructive" : undefined}>{["能否启动","能否读取模型","能否调用工具"][i]} · {check ? check.ok?"通过":"失败":"未自检"}</Tag>;})}</div>
      {(c.lastVerification?.summary ?? c.note) && <p className="text-muted-foreground">{c.lastVerification?.summary ?? c.note}</p>}</div>;})}</section>)}
    {!!history.length && <details className="text-xs"><summary className="cursor-pointer text-muted-foreground">最近 {history.length} 次版本变更</summary>{history.map((h,i)=><p key={i} className="py-1">{formatTime(h.at)} · {components.find(c=>c.componentId===h.componentId)?.name ?? h.componentId} · {upgradeActionLabel(h.action)} · {h.fromVersion} → {h.toVersion} · <span className={h.ok ? "text-ok" : "text-destructive"}>{h.ok?"成功":"失败"}</span>{h.summary ? " · "+h.summary : ""}</p>)}</details>}
    </Card>
    {desktopUpgrade && <Card className="space-y-3 p-4 text-xs" data-testid="desktop-self-upgrade-card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-[13px] font-medium">桌面端无痕自升级与安全恢复</h3>
        <span data-testid="desktop-lock-status"><Tag className={desktopUpgrade.lockReport?.locked ? "text-warn" : "text-ok"}>{desktopUpgrade.lockReport?.locked ? "D2 检测到文件占用" : "D2 占用检测就绪"}</Tag></span>
      </div>
      <p className="text-muted-foreground">当前记录版本 {desktopUpgrade.state.activeVersion ?? "未记录"} · 上一可回退版本 {desktopUpgrade.state.previousVersion ?? "暂无"} · 经内核落槌确认与审计，强制成对替换（exe + app.asar），坏包自动弹 Safe Mode 恢复窗</p>
      {desktopUpgrade.lockReport?.locked && desktopUpgrade.lockReport.blockers.length > 0 && (
        <div className="space-y-1 rounded-md bg-warn/10 px-2.5 py-2 text-warn" data-testid="desktop-lock-blockers">
          <p>{desktopUpgrade.lockReport.blockers.map(b=>b.detail).join("；")}</p>
          <p className="text-[11px] text-muted-foreground">若目标为当前运行中的桌面端，请先正常关闭 Syn 窗口，再在终端执行：<code className="select-all text-foreground">syn upgrade desktop-apply --version &lt;版本号&gt; --from &lt;成对包目录&gt; --install-dir &lt;安装目录&gt;</code></p>
        </div>
      )}
      <div className="grid grid-cols-1 gap-2 md:grid-cols-3">
        <label className="space-y-1">
          <span className="text-[11px] text-muted-foreground">目标版本号</span>
          <input className="w-full rounded-md border bg-background px-2.5 py-1.5 text-xs" data-testid="desktop-upgrade-version" placeholder="例如 0.2.6" value={desktopVersion} onChange={e=>setDesktopVersion(e.target.value)}/>
        </label>
        <label className="space-y-1">
          <span className="text-[11px] text-muted-foreground">候选成对升级包目录</span>
          <div className="flex gap-1">
            <input className="min-w-0 flex-1 rounded-md border bg-background px-2.5 py-1.5 text-xs" data-testid="desktop-upgrade-package-dir" placeholder="含 exe 与 resources/app.asar" value={desktopPackageDir} onChange={e=>setDesktopPackageDir(e.target.value)}/>
            {isLocalNode && typeof window.synDesktop?.selectDirectory === "function" && (
              <Btn size="xs" variant="outline" onClick={async()=>{const picked=await window.synDesktop!.selectDirectory(desktopPackageDir || undefined); if(picked) setDesktopPackageDir(picked);}}>选择</Btn>
            )}
          </div>
        </label>
        <label className="space-y-1">
          <span className="text-[11px] text-muted-foreground">桌面安装目录（非源码目录）</span>
          <div className="flex gap-1">
            <input className="min-w-0 flex-1 rounded-md border bg-background px-2.5 py-1.5 text-xs" data-testid="desktop-upgrade-install-dir" placeholder="桌面端安装目录" value={desktopInstallDir} onChange={e=>setDesktopInstallDir(e.target.value)}/>
            {isLocalNode && typeof window.synDesktop?.selectDirectory === "function" && (
              <Btn size="xs" variant="outline" onClick={async()=>{const picked=await window.synDesktop!.selectDirectory(desktopInstallDir || undefined); if(picked) setDesktopInstallDir(picked);}}>选择</Btn>
            )}
          </div>
        </label>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Btn size="xs" variant="solid" data-testid="desktop-upgrade-apply-btn" loading={busy==="desktop-apply"} disabled={disabled || !desktopVersion.trim() || !desktopPackageDir.trim() || !desktopInstallDir.trim() || desktopUpgrade.lockReport?.locked} title={desktopUpgrade.lockReport?.locked ? "检测到桌面文件正被占用，请先关闭目标桌面进程" : "通过 D2 占用检测与 D3 事务成对替换（执行前需落槌确认）"} onClick={()=>act("desktop-apply", async()=>{
          await api.applyDesktopUpgrade(id, {
            version: desktopVersion.trim(),
            packageDir: desktopPackageDir.trim(),
            installDir: desktopInstallDir.trim(),
          });
        },"桌面端已完成成对安全升级")}>一键成对自升级</Btn>
        {desktopUpgrade.state.lastGoodBackupId && (
          <Btn size="xs" variant="warn" data-testid="desktop-upgrade-rollback-btn" loading={busy==="desktop-rollback"} disabled={disabled || desktopUpgrade.lockReport?.locked} title="通过内核落槌确认与成对校验退回到上一正常版本" onClick={()=>act("desktop-rollback", async()=>{
            await api.rollbackDesktopUpgrade(id, {
              ...(desktopInstallDir.trim() ? { installDir: desktopInstallDir.trim() } : {}),
            });
          },"桌面端已成对回退到上一正常版本")}>退回桌面上一版</Btn>
        )}
      </div>
    </Card>}
  </>;
}
