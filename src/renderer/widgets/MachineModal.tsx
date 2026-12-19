import { projectSubmitKey } from "../store/keyboardFlow";
import { PermissionPicker } from "./ChatCore/PermissionPicker";
import type { PermissionMode } from "../../shared/protocol";
import { NodeProbeDetails } from "./NodeProbeDetails";
import { useCallback, useEffect, useRef, useState } from "react";
import { probeStageLabels, probeFailureStage } from "../connectionProbe";
import { ArrowUp, Folder, FolderOpen, FolderPlus, HardDrive, Home, Search } from "lucide-react";
import { toast } from "sonner";
import type { PublicTokenRecord, DirectoryListingResponse } from "../../shared/protocol";
import { client, governanceClient, issueToken, listTokens, revokeToken, useNodeRead, addNode, createNodeDir, createProject, createThread, errorLabel, listNodeDirs, refreshOverviewAsync, removeNode, statusColor, statusLabel, useWorkbench, type NodeView } from "../store/workbenchStore";
import { SelectMenu, Btn, Dot, Modal, useConfirm, formatTime } from "../ui";
import { AlertBanner } from "../ui";
import { Switch } from "../ui/Switch";
import type { DialogName } from "./AppShell/Sidebar";
import { ProjectHarnessSetupSection, type ProjectHarnessSetupSelection } from "./ProjectHarnessSetupSection";

export function wslPath(path: string) {
  const slash = path.replaceAll("\\", "/");
  if (/^\/\/(wsl\.localhost|wsl\$)\//i.test(slash)) return slash.replace(/^\/\/[^/]+\/[^/]+/, "") || "/";
  const drive = /^([a-z]):(\/.*)$/i.exec(slash);
  return drive ? "/mnt/" + drive[1].toLowerCase() + drive[2] : slash;
}

export function wslDefaultBrowsePath(node?: NodeView, currentPath?: string): string | undefined {
  if (window.synDesktop?.platform !== "win32" || node?.snapshot?.machine.osKind !== "wsl") return undefined;
  const distro = node.snapshot.machine.wslDistro;
  if (!distro || !/^[\w.-]+$/.test(distro)) return undefined;
  const trimmed = currentPath?.trim();
  if (trimmed) {
    if (/^\\\\(?:wsl\.localhost|wsl\$)\\/i.test(trimmed)) return trimmed;
    const mntDrive = /^\/mnt\/([a-z])(?:\/(.*))?$/i.exec(trimmed);
    if (mntDrive) {
      const rest = (mntDrive[2] ?? "").replaceAll("/", "\\");
      return rest ? `${mntDrive[1].toUpperCase()}:\\${rest}` : `${mntDrive[1].toUpperCase()}:\\`;
    }
    if (trimmed.startsWith("/")) {
      const winRel = trimmed.replace(/\/+$/, "").replaceAll("/", "\\");
      return winRel ? `\\\\wsl.localhost\\${distro}${winRel}` : `\\\\wsl.localhost\\${distro}\\`;
    }
  }
  const user = node.snapshot.machine.wslUser;
  if (user && /^[A-Za-z0-9._-]+$/.test(user)) return `\\\\wsl.localhost\\${distro}\\home\\${user}`;
  return `\\\\wsl.localhost\\${distro}\\home`;
}

export function NodeDirBrowser({
  node,
  initialPath,
  onSelect,
  onNativePick,
  onClose,
}: {
  node: NodeView;
  initialPath?: string;
  onSelect: (dirPath: string) => void;
  onNativePick?: (currentPath?: string) => void;
  onClose: () => void;
}) {
  const [listing, setListing] = useState<DirectoryListingResponse | null>(null);
  const [target, setTarget] = useState<string | undefined>(initialPath?.trim() || undefined);
  const [filter, setFilter] = useState("");
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const [creatingDir, setCreatingDir] = useState(false);
  const [newDirName, setNewDirName] = useState("");
  const [creating, setCreating] = useState(false);
  const [mkdirErr, setMkdirErr] = useState("");

  useEffect(() => {
    const abort = new AbortController();
    setLoading(true);
    setErr("");
    void listNodeDirs(node.config.nodeId, target, abort.signal)
      .then((res) => {
        if (!abort.signal.aborted) {
          setListing(res);
          setLoading(false);
        }
      })
      .catch((e) => {
        if (abort.signal.aborted) return;
        // If user typed a non-existent path, fall back once to node's default workspace/home.
        if (target) {
          setTarget(undefined);
        } else {
          setErr(errorLabel(e));
          setLoading(false);
        }
      });
    return () => abort.abort();
  }, [node.config.nodeId, target]);

  async function submitCreateDir() {
    const parent = listing?.path;
    const trimmed = newDirName.trim();
    if (!parent || !trimmed || creating) return;
    if (trimmed === "." || trimmed === ".." || /[\\/\0]/.test(trimmed) || trimmed.includes("..")) {
      setMkdirErr("文件夹名称不合法（不能包含 /、\\、.. 或空字符）");
      return;
    }
    setMkdirErr("");
    setCreating(true);
    try {
      const created = await createNodeDir(node.config.nodeId, parent, trimmed);
      setCreatingDir(false);
      setNewDirName("");
      setFilter("");
      setTarget(created.path);
      toast.success(`已创建文件夹「${created.name}」`);
    } catch (e) {
      setMkdirErr(errorLabel(e));
    } finally {
      setCreating(false);
    }
  }

  function navigateTo(nextPath: string) {
    setFilter("");
    setMkdirErr("");
    setCreatingDir(false);
    setTarget(nextPath);
  }

  const q = filter.trim().toLowerCase();
  const visible = (listing?.entries ?? []).filter((e) => !q || e.name.toLowerCase().includes(q));

  return (
    <Modal
      open
      title={`浏览 ${node.config.label} 目录`}
      onClose={onClose}
      wide
      footer={
        <>
          <Btn onClick={onClose}>取消</Btn>
          <Btn
            variant="solid"
            disabled={!listing?.path}
            onClick={() => listing?.path && onSelect(listing.path)}
          >
            选择当前目录
          </Btn>
        </>
      }
    >
      <div className="flex max-h-[min(58vh,480px)] min-h-0 flex-col gap-2.5 text-xs">
        <div data-testid="dir-browser-toolbar" className="flex shrink-0 flex-wrap items-center gap-1.5">
          {listing?.workspace && (
            <Btn size="xs" variant="outline" onClick={() => navigateTo(listing.workspace!)}>
              <HardDrive size={12} />
              工作区
            </Btn>
          )}
          {listing?.home && (
            <Btn size="xs" variant="outline" onClick={() => navigateTo(listing.home)}>
              <Home size={12} />
              主目录
            </Btn>
          )}
          {listing?.parent && (
            <Btn size="xs" variant="outline" onClick={() => navigateTo(listing.parent!)}>
              <ArrowUp size={12} />
              上级目录
            </Btn>
          )}
          <Btn
            size="xs"
            variant="outline"
            pressed={creatingDir}
            disabled={!listing?.path || creating}
            onClick={() => {
              setCreatingDir((v) => !v);
              setNewDirName("");
              setMkdirErr("");
            }}
          >
            <FolderPlus size={12} />
            + 新建文件夹
          </Btn>
          {onNativePick && (
            <Btn size="xs" className="ml-auto" onClick={() => onNativePick(listing?.path ?? target)}>
              <FolderOpen size={12} />
              用系统窗口选择
            </Btn>
          )}
        </div>

        {creatingDir && (
          <div data-testid="dir-browser-mkdir-bar" className="shrink-0 space-y-1.5 rounded-lg hairline bg-background/70 p-2">
            <div className="flex items-center gap-1.5">
              <input
                aria-label="新文件夹名称"
                autoFocus
                className="field min-w-0 flex-1 py-1 text-xs"
                placeholder="输入新文件夹名称…"
                value={newDirName}
                disabled={creating}
                onChange={(e) => { setNewDirName(e.target.value); if (mkdirErr) setMkdirErr(""); }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void submitCreateDir();
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    e.stopPropagation();
                    setCreatingDir(false);
                    setNewDirName("");
                    setMkdirErr("");
                  }
                }}
              />
              <Btn size="xs" variant="solid" loading={creating} disabled={!newDirName.trim() || !listing?.path} onClick={() => void submitCreateDir()}>
                创建
              </Btn>
              <Btn size="xs" disabled={creating} onClick={() => { setCreatingDir(false); setNewDirName(""); setMkdirErr(""); }}>
                取消
              </Btn>
            </div>
            {mkdirErr && <AlertBanner variant="warning" compact>{mkdirErr}</AlertBanner>}
          </div>
        )}

        <div className="shrink-0 rounded-lg hairline bg-background/60 px-2.5 py-1.5 font-mono text-[11px] text-muted-foreground break-all">
          {listing?.path ?? target ?? "正在读取目录…"}
        </div>

        <div className="flex shrink-0 items-center gap-1.5 rounded-lg hairline bg-background px-2.5 py-1.5">
          <Search size={12} className="shrink-0 text-muted-foreground" />
          <input
            aria-label="筛选子目录"
            className="min-w-0 flex-1 bg-transparent text-xs outline-none placeholder:text-muted-foreground"
            placeholder="输入关键字筛选文件夹…"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
        </div>

        {err && <div className="shrink-0"><AlertBanner variant="warning" compact>{err}</AlertBanner></div>}

        <div data-testid="dir-browser-list" className="min-h-0 flex-1 space-y-0.5 overflow-y-auto rounded-lg hairline bg-background/40 p-1.5">
          {loading ? (
            <p className="px-2 py-4 text-center text-muted-foreground">正在读取 {node.config.label} 目录…</p>
          ) : visible.length === 0 ? (
            <p className="px-2 py-4 text-center text-muted-foreground">
              {q ? "没有匹配的子目录" : "当前目录下没有子文件夹，可直接选择当前目录"}
            </p>
          ) : (
            visible.map((entry) => (
              <div
                key={entry.path}
                className="group flex items-center gap-1.5 rounded-md px-2 py-1.5 hover:bg-accent"
              >
                <button
                  type="button"
                  onClick={() => navigateTo(entry.path)}
                  className="flex min-w-0 flex-1 items-center gap-2 text-left"
                >
                  <Folder size={13} className="shrink-0 text-muted-foreground" />
                  <span className="truncate text-foreground">{entry.name}</span>
                </button>
                <Btn
                  size="xs"
                  variant="outline"
                  className="opacity-80 group-hover:opacity-100"
                  onClick={() => onSelect(entry.path)}
                >
                  选这个
                </Btn>
              </div>
            ))
          )}
        </div>
      </div>
    </Modal>
  );
}

/** `editNodeId` (machine dialog only) opens straight into editing that machine's connection. */
export function MachineModal({ kind, close, editNodeId }: { kind: DialogName; close: () => void; editNodeId?: string }) {
  const nodes = useWorkbench(s => s.nodes);
  const selected = useWorkbench(s => s.selected);
  const defaultNodeId =
    selected?.nodeId ??
    Object.values(nodes).find(n => n.status === "online" && n.config.isLocal)?.config.nodeId ??
    Object.values(nodes).find(n => n.status === "online")?.config.nodeId ??
    Object.keys(nodes)[0] ??
    "";
  const [id, setId] = useState(defaultNodeId);
  const node = nodes[id];
  const [more,setMore]=useState(false);
  const [emoji,setEmoji]=useState(false);
  const [mode,setMode] = useState<PermissionMode | null>(null);
  const editTarget = kind === "machine" && editNodeId ? nodes[editNodeId] : undefined;
  const [name, setName] = useState(editTarget?.config.label ?? "");
  const [editingId,setEditingId]=useState<string | undefined>(editTarget?.config.nodeId);
  const [address, setAddress] = useState(editTarget?.config.baseUrl ?? "");
  const [token, setToken] = useState("");
  const [path, setPath] = useState("");
  const [tokenNode, setTokenNode] = useState("");
  const [browsing, setBrowsing] = useState(false);
  const [project, setProject] = useState("");
  const [entry, setEntry] = useState("");
  const [enableProjectAssistant, setEnableProjectAssistant] = useState(true);
  const [harnessSetup, setHarnessSetup] = useState<ProjectHarnessSetupSelection>({ mode: "none", ready: true });
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState("");
  const [probeReports, setProbeReports] = useState<Record<string, string>>({});
  const probeAbort = useRef<AbortController | null>(null);
  useEffect(() => () => {
    probeAbort.current?.abort();
    probeAbort.current = null;
  }, []);
  const projects = node?.snapshot?.projects.filter(p => !p.isSystem) ?? [];
  const entries = node?.snapshot?.entries.filter(x => x.installed) ?? [];
  const projectId = projects.find(p => p.projectId === project)?.projectId ?? projects[0]?.projectId;
  const entryId = entries.find(x => x.id === entry)?.id ?? entries[0]?.id;
  const nodeList = Object.values(nodes);
  const title = { machine: "管理机器", project: "添加项目", thread: "新建对话" }[kind];
  function clearProbeReport(nodeId: string) {
    if (testing === nodeId) {
      probeAbort.current?.abort();
      probeAbort.current = null;
      setTesting("");
    }
    setProbeReports(previous => {
      const next = { ...previous };
      delete next[nodeId];
      return next;
    });
  }
  function resetEdit() { setEditingId(undefined); setName(""); setAddress(""); setToken(""); setError(""); }
  async function save() {
    if (busy || blocked) return;
    setError("");
    let url: URL | undefined;
    if (kind === "machine") {
      try { url = new URL(address.trim()); } catch { /* reported below */ }
      if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) { setError("请输入以 http:// 或 https:// 开头的连接地址，例如 http://192.168.1.8:18940"); return; }
    }
    setBusy(true);
    try {
      if (kind === "machine" && url) {
        await addNode({ nodeId: editingId ?? crypto.randomUUID(), label: name.trim(), baseUrl: url.origin, token: token.trim(),
          isLocal: ["127.0.0.1","localhost","[::1]"].includes(url.hostname) },editingId);
        toast.success(editingId ? "已保存机器连接" : "已添加机器「" + name.trim() + "」");
        if (editingId) { clearProbeReport(editingId); resetEdit(); return; }
      } else if (kind === "project") {
        const created = await createProject(id, {
          name: name.trim(),
          cwd: path.trim(),
          defaultPermissionMode: mode,
          enableProjectAssistant,
        });
        if (created && harnessSetup.templateId && harnessSetup.mode !== "none") {
          try {
            const selection = { templateId: harnessSetup.templateId, version: harnessSetup.version };
            if (harnessSetup.mode === "bind") {
              await client(id).bindProjectHarnessTemplate(created.projectId, selection);
            } else {
              await client(id).applyProjectHarnessTemplate(created.projectId, {
                ...selection, confirmAddOnly: true, expectedCreateRelPaths: harnessSetup.expectedCreateRelPaths ?? [],
              });
            }
            refreshOverviewAsync(id);
          } catch (e) { toast.error("项目已创建，但规范处理失败：" + errorLabel(e)); }
        }
        if(entry && created) {
          try {
            const settings=await governanceClient(id).getSettings();
            const previous=settings.projectDefaultAgents;
            await governanceClient(id).updateSettings({projectDefaultAgents:{...(previous && typeof previous==="object" && !Array.isArray(previous)?previous:{}),[created.projectId]:entry}});
            window.dispatchEvent(new Event("syn:ux-settings"));
          } catch { toast.error("项目已创建，但默认智能体未保存"); }
        }
        toast.success("已添加项目「" + name.trim() + "」");
        if(more){setName("");setPath("");return;}
      }
      else if (projectId && entryId) await createThread(id, { title: name.trim() || undefined, projectId, entryId });
      close();
    } catch (e) { setError(errorLabel(e)); }
    finally { setBusy(false); }
  }
  async function test(n: NodeView) {
    if (probeAbort.current) return;
    const abort = new AbortController();
    probeAbort.current = abort;
    setTesting(n.config.nodeId);
    const report = (text: string) => {
      if (probeAbort.current === abort) setProbeReports(rows => ({ ...rows, [n.config.nodeId]: text }));
    };
    try {
      const result = await governanceClient(n.config.nodeId).probeConnection(abort.signal,
        stage => report(`正在验证${probeStageLabels[stage]}…`));
      if (abort.signal.aborted) return;
      const timings = result.steps.map(step => `${probeStageLabels[step.stage]} ${step.elapsedMs} ms`).join("，");
      const failedStage = probeFailureStage(result);
      const text = result.ok
        ? `连接正常，总耗时 ${result.elapsedMs} ms；${timings}`
        : `${failedStage}失败，总耗时 ${result.elapsedMs} ms；${timings}。${result.error ?? "连接未完成"}`;
      report(text);
      if (result.ok) toast.success(`「${n.config.label}」${text}`);
      else toast.error(`「${n.config.label}」${text}`);
    } catch (e) {
      if (abort.signal.aborted) report("测试已取消");
      else { report(errorLabel(e)); toast.error(errorLabel(e)); }
    } finally {
      if (probeAbort.current === abort) { probeAbort.current = null; setTesting(""); }
    }
  }
  async function remove(n: NodeView) {
    setBusy(true);
    try { await removeNode(n.config.nodeId); clearProbeReport(n.config.nodeId); toast.success("已移除「" + n.config.label + "」，可在「历史与撤销 → 回收站」恢复"); if (editingId === n.config.nodeId) resetEdit(); }
    catch(e) { setError(errorLabel(e)); }
    finally { setBusy(false); }
  }
  function applyPickedDir(picked: string) {
    setPath(picked);
    if (!name.trim()) {
      const base = picked.replace(/[\\/]+$/, "").split(/[\\/]/).pop();
      if (base) setName(base);
    }
    setBrowsing(false);
  }
  async function pickNative(currentPath?: string) {
    try {
      const defaultPath = wslDefaultBrowsePath(node, currentPath ?? path);
      const value = await window.synDesktop?.selectDirectory(defaultPath);
      if (value) {
        const resolved = window.synDesktop?.platform === "win32" && node?.snapshot?.machine.osKind === "wsl" ? wslPath(value) : value;
        applyPickedDir(resolved);
      }
    } catch { setError("无法打开文件夹选择窗口，请直接输入路径"); }
  }
  const harnessBlocked = kind === "project" && harnessSetup.mode !== "none" && (
    !harnessSetup.ready || harnessSetup.nodeId !== id || harnessSetup.cwd !== path.trim()
  );
  const blocked = (kind !== "machine" && node?.status !== "online") || harnessBlocked;
  return <Modal open title={title} wide={kind === "project"} className={kind === "project" ? "!max-w-[810px] w-[min(92vw,810px)] min-h-[min(600px,80vh)] max-h-[88vh] flex flex-col" : undefined} onClose={() => { if (!busy) close(); }}>
    <form data-testid={kind === "project" ? "new-project-modal" : undefined} className={kind==="project"?"grid min-h-0 min-w-0 grid-cols-2 gap-3 overflow-x-hidden overflow-y-auto pr-1 text-xs [&>label]:col-span-2 [&>label]:min-w-0 [&>div]:col-span-2":"space-y-3 text-xs"} onKeyDown={e=>{if(kind==="project" && projectSubmitKey(e.nativeEvent)){e.preventDefault();if(!busy && !blocked)e.currentTarget.requestSubmit();}}} onSubmit={e => { e.preventDefault(); if (!busy && !blocked) void save(); }}>
      {kind === "machine" && <>
        {nodeList.length === 0 && <p className="text-muted-foreground">还没有连接任何机器。在下面填写机器上 Syn 显示的连接地址和口令即可添加。</p>}
        {nodeList.map(n => <div className="flex flex-wrap items-center gap-1.5 border-b pb-2" key={n.config.nodeId}>
          <span className="min-w-0 flex-1 basis-48">
            <span className="flex items-center gap-1.5 text-sm"><Dot c={statusColor[n.status]}/>{n.config.label}
              <span className="text-xs text-muted-foreground">{statusLabel[n.status]}{n.status === "online" && n.snapshot?.version && " · v" + n.snapshot.version}</span></span>
            <NodeProbeDetails probe={n.probe}/>
            {probeReports[n.config.nodeId] && <span role="status" className="mt-1 block break-words text-xs text-muted-foreground">{probeReports[n.config.nodeId]}</span>}
          </span>
          <Btn size="xs" loading={testing === n.config.nodeId} disabled={busy || !!testing} onClick={() => void test(n)}>测试连接</Btn>
          {testing === n.config.nodeId && <Btn size="xs" onClick={() => probeAbort.current?.abort()}>取消测试</Btn>}
          <Btn size="xs" pressed={editingId === n.config.nodeId} disabled={busy} onClick={()=>{ if (editingId === n.config.nodeId) { resetEdit(); return; } setEditingId(n.config.nodeId);setName(n.config.label);setAddress(n.config.baseUrl);setToken("");setError("");}}>编辑</Btn>
          <Btn size="xs" disabled={n.status !== "online"} title={n.status === "online" ? "给命令行、外部工具、机器人等程序单独发放的访问口令" : "机器在线时才能管理访问口令"} onClick={() => setTokenNode(n.config.nodeId)}>访问口令</Btn>
          {!n.config.isLocal && <Btn size="xs" variant="danger" className="ml-2" disabled={busy} onClick={() => void remove(n)}>移除</Btn>}
        </div>)}
        <h3 className="pt-1 text-sm font-medium">{editingId ? "编辑「" + (nodes[editingId]?.config.label ?? "") + "」" : "添加机器"}</h3>
      </>}
      {kind !== "machine" && nodeList.length > 1 && <label className={kind === "project" ? "grid gap-1.5 sm:!col-[2] sm:row-start-1" : "grid gap-1.5"}>运行机器<SelectMenu ariaLabel="机器" value={id} onChange={v => { setId(v); setPath(""); }} placeholder="请先添加机器" options={nodeList.map(n=>({value:n.config.nodeId,label:n.config.label,description:statusLabel[n.status],disabled:n.status !== "online" && n.config.nodeId !== id}))}/></label>}
      {blocked && <AlertBanner variant="warning">{node ? "「" + node.config.label + "」现在" + statusLabel[node.status] + "，连上后才能继续。" : "还没有可用的机器，请先到「运维 → 主机与机器」点「+ 添加机器」连接一台。"}</AlertBanner>}
      <label className="grid gap-1.5">{{ machine:"机器名称",project:"项目名称",thread:"对话标题（可选）" }[kind]}
        <div className="relative"><input className="field pr-10" autoFocus required={kind !== "thread"} value={name} onChange={e => setName(e.target.value)} placeholder={kind === "machine" ? "例如：家里台式机" : kind === "project" ? "选好目录会自动填入" : "不填会根据第一条消息自动命名"}/>
        {kind==="project" && <><button type="button" className="absolute right-2 top-2" aria-label="选择 Emoji" onClick={()=>setEmoji(v=>!v)}>☺</button>
        {emoji && <div className="flex gap-2 py-1">{["🌱","🚀","📚","🛠","🎨"].map(icon=><button type="button" key={icon} onClick={()=>{setName(icon+" "+name);setEmoji(false);}}>{icon}</button>)}</div>}</>}</div></label>
      {kind === "machine" && <><label className="grid gap-1.5">连接地址<input className="field" type="url" disabled={!!editingId && nodes[editingId]?.config.isLocal} required value={address} onChange={e => setAddress(e.target.value)} placeholder="http://100.64.0.10:18940"/></label>
        <label className="grid gap-1.5">{editingId?"重新填写连接口令":"连接口令"}<input type="password" className="field" autoComplete="off" required value={token} onChange={e => setToken(e.target.value)}/>
          <span className="text-muted-foreground">地址和口令由那台机器上的 Syn 提供，只需填一次，之后会自动重连。</span></label></>}
      {kind === "project" && <label className={nodeList.length > 1 ? "grid gap-1.5 sm:!col-[1] sm:row-start-1" : "grid gap-1.5 sm:row-start-1"}>项目目录<div className="flex min-w-0 items-center gap-2"><input className="field min-w-0 flex-1" required value={path} onChange={e => setPath(e.target.value)} placeholder={node?.snapshot?.machine.osKind === "wsl" ? "~/workspace/..." : "这台机器上的完整路径"}/>
        {node?.status === "online" && <Btn className="shrink-0" variant="outline" title={`浏览 ${node.config.label} 上的文件夹`} onClick={() => setBrowsing(true)}><FolderOpen size={14}/>浏览</Btn>}</div></label>}
      {kind === "project" && <><label className="grid gap-1.5 sm:!col-span-1">默认智能体（可选）<SelectMenu ariaLabel="默认智能体" value={entry} onChange={setEntry} options={[{value:"",label:"跟随机器默认"},...entries.map(x=>({value:x.id,label:x.label}))]}/></label><label className="grid gap-1.5 sm:!col-span-1">默认权限模式<PermissionPicker project value={mode} change={setMode}/></label>
        <div className="flex items-start justify-between gap-3 rounded-lg hairline bg-background/50 px-3 py-2.5">
          <div className="min-w-0 space-y-0.5">
            <div className="font-medium text-foreground">启用项目助手</div>
            <p className="text-[11px] leading-4 text-muted-foreground">
              建立 Gemini 4 Neon（AGY）项目助手，仅在每日晨报取材与你主动联系时唤醒
            </p>
          </div>
          <Switch
            data-testid="enable-project-assistant-switch"
            aria-label="启用项目助手"
            checked={enableProjectAssistant}
            onCheckedChange={setEnableProjectAssistant}
          />
        </div>
        <ProjectHarnessSetupSection key={id} nodeId={id} path={path} onSelectionChange={setHarnessSetup} />
      </>}
      {kind === "thread" && <><label className="grid gap-1.5">项目<SelectMenu searchable ariaLabel="项目" value={projectId ?? ""} placeholder="请先添加项目" onChange={setProject} options={projects.map(p=>({value:p.projectId,label:p.name}))}/></label>
        {entries.length > 1 && <label className="grid gap-1.5">智能体<SelectMenu ariaLabel="智能体" value={entryId ?? ""} placeholder="没有可用的智能体" onChange={setEntry} options={entries.map(x=>({value:x.id,label:x.label,description:x.capabilities.mcp?undefined:"不能调用 Syn 内置工具"}))}/></label>}
        {entries.length === 0 && <AlertBanner variant="warning">这台机器上还没有安装可用的智能体（如 Claude Code、Codex）。</AlertBanner>}</>}
      {error && <AlertBanner variant="warning">{error}</AlertBanner>}
      <div className="flex justify-end gap-2 pt-2">
        {kind==="project" && <label className="mr-auto flex items-center gap-1"><input type="checkbox" checked={more} onChange={e=>setMore(e.target.checked)}/>连续创建更多</label>}
        {editingId && <Btn variant="outline" disabled={busy} onClick={resetEdit}>取消编辑</Btn>}
        <Btn type="submit" variant="solid" loading={busy} disabled={blocked || (kind === "thread" && !(entryId && projectId))}>{kind === "machine" ? editingId?"测试并保存":"测试并添加" : kind==="project"?title+" "+(window.synDesktop?.platform==="darwin"?"⌘↵":"Ctrl+↵"):title}</Btn>
      </div>
    </form>
    {nodes[tokenNode] && <TokenPanel key={tokenNode} node={nodes[tokenNode]} close={() => setTokenNode("")}/>}
    {browsing && node && (
      <NodeDirBrowser
        node={node}
        initialPath={path}
        onSelect={applyPickedDir}
        onNativePick={node.config.isLocal && window.synDesktop ? (currentPath?: string) => void pickNative(currentPath) : undefined}
        onClose={() => setBrowsing(false)}
      />
    )}
  </Modal>;
}

const callers = ["remote","cli","mcp","bot","feishu"] as const;
const callerNames: Record<string,string> = {remote:"远程工作台", cli:"命令行", mcp:"外部工具（MCP）", bot:"机器人", feishu:"飞书", desktop:"桌面端", legacy:"旧版口令"};
function TokenPanel({node, close}: {node: NodeView; close: () => void}) {
  const id = node.config.nodeId;
  const [label,setLabel] = useState("");
  const [caller,setCaller] = useState<PublicTokenRecord["caller"]>("remote");
  const [secret,setSecret] = useState("");
  const [busy,setBusy] = useState(false);
  const [revision,refresh] = useState(0);
  const [confirmUi, confirm] = useConfirm();
  const version = useWorkbench(s => s.auditVersion);
  const list = useNodeRead(id, version + revision, useCallback(() => listTokens(id), [id]));
  async function change(tokenId?: string) {
    setBusy(true);
    try {
      if (tokenId) {
        const {revoked, rotated} = await revokeToken(id,tokenId);
        if (revoked === false) toast.info("该口令已吊销或不存在");
        else if (revoked) toast.success(rotated ? "旧口令已吊销，并已为本机重新生成新口令" : "已吊销该口令");
        else toast.info("没有收到吊销结果，请核对下面的口令列表");
      } else {
        const issued = await issueToken(id,{caller,label:label.trim()});
        setSecret(issued.token);
        setLabel("");
      }
      refresh(v => v+1);
    } catch (e) { toast.error(errorLabel(e)); }
    finally { setBusy(false); }
  }
  async function revoke(row: PublicTokenRecord) {
    if (await confirm({
      title: "吊销口令「" + row.label + "」？",
      consequence: "正在使用这把口令的程序会立刻断开，吊销后无法恢复；之后需要的话可以再签发一把新口令。",
      confirmLabel: "吊销口令",
    })) await change(row.id);
  }
  return <Modal open title={node.config.label+" · 访问口令"} onClose={() => {if (!busy) close();}}>
    <div className="space-y-3 text-xs">
      <p className="text-muted-foreground">给命令行、外部工具、机器人等程序各发一把单独的钥匙，哪把不用了就吊销它，不影响其他程序。</p>
      <form className="grid gap-2" onSubmit={e => { e.preventDefault(); if (!busy && label.trim()) void change(); }}>
        <label className="grid gap-1.5">口令名称<input required className="field" placeholder="例如：办公室笔记本" value={label} onChange={e => setLabel(e.target.value)}/></label>
        <label className="grid gap-1.5">给谁用<SelectMenu ariaLabel="给谁用" value={caller} options={callers.map(value => ({value,label:callerNames[value]}))} onChange={value => setCaller(callers.find(c => c === value) ?? "remote")}/></label>
        <Btn type="submit" variant="solid" loading={busy} disabled={!label.trim() || node.status !== "online"}>签发新口令</Btn>
      </form>
      {list?.error ? <AlertBanner variant="error" action={<Btn size="xs" onClick={() => refresh(v => v+1)}>重试</Btn>}>{list.error}</AlertBanner> : !list?.data ? <p className="text-muted-foreground">正在读取…</p> : !list.data.length && <p className="text-muted-foreground">还没有签发过口令。</p>}
      {list?.data?.map(row => <div key={row.id} className={"flex items-start gap-2 border-t pt-2" + (row.revokedAt ? " opacity-60" : "")}>
        <div className="min-w-0 flex-1 space-y-1">
          <div><strong>{row.label}</strong> · {callerNames[row.caller] ?? row.caller} · 开头 <code>{row.prefix}</code> · {row.revokedAt ? "已吊销" : "有效"}</div>
          <p className="text-muted-foreground">创建于 {formatTime(row.createdAt)} · 最近使用 {row.lastUsedAt ? formatTime(row.lastUsedAt) : "尚未使用"}</p>
        </div>
        {!row.revokedAt && <Btn size="xs" variant="danger" disabled={busy || node.status !== "online"} onClick={() => void revoke(row)}>吊销</Btn>}
      </div>)}
    </div>
    {secret && <Modal open title="新口令只显示这一次" onClose={() => setSecret("")} footer={<>
      <Btn variant="outline" onClick={async () => {
        try { await navigator.clipboard.writeText(secret); toast.success("已复制口令"); }
        catch { toast.error("无法访问剪贴板，请手动复制"); }
      }}>复制口令</Btn><Btn variant="solid" onClick={() => setSecret("")}>完成</Btn></>}>
      <p className="mb-2 text-xs text-muted-foreground">关闭后就再也看不到了，请现在复制保存到要使用它的程序里。</p>
      <code className="block select-all break-all rounded-md bg-background p-2">{secret}</code>
    </Modal>}
    {confirmUi}
  </Modal>;
}
