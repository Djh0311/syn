import {useState} from "react";
import {toast} from "sonner";
import type {ProjectRecord, UpdateProjectRequest} from "../../shared/protocol";
import {deleteProject,updateProject,errorLabel,useWorkbench} from "../store/workbenchStore";
import {PermissionPicker} from "./ChatCore/PermissionPicker";
import {Modal, Btn} from "../ui";
import {AlertBanner} from "../ui";

export function ProjectSettingsModal({nodeId,project,close}:{nodeId:string;project:ProjectRecord;close:()=>void}) {
  const [original] = useState(project);
  const [name,setName]=useState(project.name);
  const [mode,setMode]=useState(project.defaultPermissionMode);
  const globalMode=useWorkbench(s=>s.nodes[nodeId]?.snapshot?.settings?.defaultPermissionMode);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const patch: UpdateProjectRequest = {};
  if (name.trim() !== original.name.trim()) patch.name = name.trim();
  if ((mode ?? null) !== (original.defaultPermissionMode ?? null)) patch.defaultPermissionMode = mode ?? null;
  const canSave = !busy && !!name.trim() && Object.keys(patch).length > 0;
  async function save() {
    if (!canSave) return;
    setBusy(true);
    try { await updateProject(nodeId,project.projectId,patch); toast.success("项目设置已保存"); close(); }
    catch(e){setError(errorLabel(e));}
    finally {setBusy(false);}
  }
  async function manage(action:"archive"|"delete") {
    setBusy(true);
    try {
      if (action === "archive") {
        const archiving = !project.archived;
        await updateProject(nodeId,project.projectId,{archived:archiving});
        toast.success(archiving ? `已归档项目「${project.name}」` : `已恢复项目「${project.name}」`, {
          description: archiving ? "可在「已归档」页随时恢复" : "已重新出现在对话列表",
        });
      } else {
        await deleteProject(nodeId,project.projectId);
        toast.success(`已将项目「${project.name}」移入回收站`, {
          description: "30 天内可在「历史与撤销 → 回收站」恢复，磁盘目录保留",
        });
      }
      close();
    } catch(e) { setError(errorLabel(e)); } finally { setBusy(false); }
  }
  return (
    <Modal open title="项目设置" onClose={()=>{if(!busy) close();}} footer={<>
    <Btn variant="outline" disabled={busy} onClick={close}>取消</Btn>
    <Btn variant="solid" loading={busy} disabled={!canSave} onClick={save}>保存项目设置</Btn>
  </>}>
    <div className="grid gap-3 text-xs">
      <label className="grid gap-1.5">项目名称<input className="field" value={name} onChange={e=>setName(e.target.value)}/></label>
      <label className="grid gap-1.5">默认权限模式 <PermissionPicker project value={mode} inherited={globalMode} change={setMode}/>
        <span className="text-muted-foreground">新对话默认用它，单个对话可另改</span></label>
      <p className="break-all text-muted-foreground">目录：{project.cwd}</p>
      {!project.isSystem && <div className="flex gap-2">
        <Btn disabled={busy} onClick={() => void manage("archive")}>{project.archived ? "恢复项目" : "归档项目"}</Btn>
        <Btn disabled={busy} onClick={() => void manage("delete")}>移入回收站</Btn>
      </div>}
      {error && <AlertBanner variant="error">{error}</AlertBanner>}
    </div>
    </Modal>
  );
}
