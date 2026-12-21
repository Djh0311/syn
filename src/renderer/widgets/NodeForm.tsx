import { createContext, useCallback, useContext, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { DEFAULT_RECOMMENDED_SCHEDULE_ENTRY, DEFAULT_RECOMMENDED_SCHEDULE_MODEL, type AcpEntryDescriptor } from "../../shared/protocol";
import { splitHyphenEffortSuffix, splitLegacyModelEffort } from "../../shared/modelIdentity";
import { errorLabel, useWorkbench, type NodeView } from "../store/workbenchStore";
import { ModelPicker } from "./ChatCore/ModelPicker";
import { SelectMenu, Btn, Modal } from "../ui";
import { AlertBanner } from "../ui";

const NodeFormValidationContext = createContext<((msg: string | null) => void) | null>(null);

export function useNodeFormValidation(error: string | null) {
  const reportValidation = useContext(NodeFormValidationContext);
  useEffect(() => {
    reportValidation?.(error);
    return () => reportValidation?.(null);
  }, [error, reportValidation]);
}

function checkEntryModelBlocked(
  entry: AcpEntryDescriptor | undefined,
  modelId: string,
  effort?: string,
  automationOnly?: boolean,
): string | null {
  if (automationOnly && entry?.automationAllowed === false) {
    return "这个智能体禁止自动化运行，请换一个";
  }
  const trimmed = modelId.trim();
  if (!trimmed || !entry) return null;
  const models = entry.models ?? [];
  const baseOf = (m: string) => splitLegacyModelEffort(m).modelId.trim();
  const hyphenBaseOf = (m: string) => splitHyphenEffortSuffix(m)?.baseId.trim() ?? m.trim();
  const stripLenny = (m: string) => m.replace(/^lenny(?::model)?\//i, "").trim().toLowerCase();
  const targetLower = trimmed.toLowerCase();
  const targetBaseLower = baseOf(trimmed).toLowerCase();
  const targetHyphenLower = hyphenBaseOf(baseOf(trimmed)).toLowerCase();
  const targetBareLower = entry.id === "lenny" ? stripLenny(trimmed) : targetLower;
  const targetBaseBareLower = entry.id === "lenny" ? stripLenny(targetBaseLower) : targetBaseLower;

  const isEnabledRow = (m: AcpEntryDescriptor["models"][number]) => m.enabled !== false;
  const exact = models.find((m) => {
    const ml = m.modelId.trim().toLowerCase();
    return ml === targetLower || (entry.id === "lenny" && stripLenny(m.modelId) === targetBareLower);
  });
  if (exact) {
    return isEnabledRow(exact) ? null : "这个模型已关闭，请重新选一个可用的模型";
  }

  const baseMatched = models.find((m) => {
    const ml = m.modelId.trim().toLowerCase();
    return (
      ml === targetBaseLower ||
      ml === targetHyphenLower ||
      (entry.id === "lenny" && stripLenny(m.modelId) === targetBaseBareLower)
    );
  });
  if (baseMatched) {
    return isEnabledRow(baseMatched) ? null : "这个模型已关闭，请重新选一个可用的模型";
  }

  const familyMatches = models.filter((m) => {
    const fam = m.familyId?.trim().toLowerCase();
    const mBase = hyphenBaseOf(baseOf(m.modelId)).toLowerCase();
    return (fam && (fam === targetBaseLower || fam === targetHyphenLower)) || mBase === targetBaseLower || mBase === targetHyphenLower;
  });
  if (familyMatches.length > 0) {
    const cleanEffort = effort?.trim().toLowerCase() || splitLegacyModelEffort(trimmed).effort?.toLowerCase();
    if (cleanEffort) {
      const varMatch = familyMatches.find((m) => m.variantEffort?.trim().toLowerCase() === cleanEffort);
      if (varMatch) return isEnabledRow(varMatch) ? null : "这个模型已关闭，请重新选一个可用的模型";
    }
    return familyMatches.some(isEnabledRow) ? null : "这个模型已关闭，请重新选一个可用的模型";
  }

  if (entry.managedCatalog || entry.probeSucceeded === true || models.length > 0) {
    return "这个模型已关闭，请重新选一个可用的模型";
  }
  return null;
}

export function Field({label,children}:{label:string;children:ReactNode}) {
  return <label className="grid gap-1.5 text-xs">{label}{children}</label>;
}
export function EntryFields({node,entryId,modelId,effort:effortProp,automationOnly}:{automationOnly?:boolean;node:NodeView;entryId?:string;modelId?:string|null;effort?:string|null}) {
  const entries = node.snapshot!.entries.filter(e => e.id === entryId || (e.installed && (!automationOnly || e.automationAllowed !== false)));
  const settings = node.snapshot?.settings;
  const preferredEntry = automationOnly
    ? settings?.defaultScheduleEntryId && entries.some(e => e.id === settings.defaultScheduleEntryId)
      ? settings.defaultScheduleEntryId
      : entries.some(e => e.id === DEFAULT_RECOMMENDED_SCHEDULE_ENTRY)
        ? DEFAULT_RECOMMENDED_SCHEDULE_ENTRY
        : undefined
    : undefined;
  const initialEntry = entryId ?? preferredEntry ?? entries[0]?.id ?? "";
  const initialEntryRecord = entries.find(e => e.id === initialEntry);
  const preferredModel = automationOnly
    ? settings?.defaultScheduleModelId && initialEntryRecord?.models.some(m => m.modelId === settings.defaultScheduleModelId && m.enabled !== false)
      ? settings.defaultScheduleModelId
      : initialEntryRecord?.models.some(m => m.modelId === DEFAULT_RECOMMENDED_SCHEDULE_MODEL && m.enabled !== false)
        ? DEFAULT_RECOMMENDED_SCHEDULE_MODEL
        : ""
    : "";
  const [choice,setChoice] = useState(initialEntry);
  const [model,setModel]=useState(modelId ?? preferredModel);
  const [effort, setEffort] = useState(() => effortProp ?? splitLegacyModelEffort(modelId ?? preferredModel).effort ?? "");
  const entry = entries.find(e => e.id === choice);
  const blockedMessage = checkEntryModelBlocked(entry, model, effort, automationOnly);
  const reportValidation = useContext(NodeFormValidationContext);
  useEffect(() => {
    reportValidation?.(blockedMessage);
    return () => reportValidation?.(null);
  }, [blockedMessage, reportValidation]);
  const pickerEntries = entries.filter(e => !automationOnly || e.automationAllowed !== false);
  return <>
    {blockedMessage && <AlertBanner variant="error" compact dismissible={false} data-entry-error>{blockedMessage}</AlertBanner>}
    {automationOnly && entry?.id === "claude" && entry.automationAllowed && <p className="text-xs text-muted-foreground">官方 Claude CLI 使用本人账号和新加坡专线，可用于体检、复核。</p>}
    <input type="hidden" name="entryId" value={choice} data-required-label="智能体" data-automation-only={automationOnly ? "1" : undefined} />
    <input type="hidden" name="modelId" value={model} />
    <input type="hidden" name="effort" value={effort} />
    <div className="grid gap-1.5 text-xs">
      <span>智能体与模型</span>
      <ModelPicker
        entries={pickerEntries}
        entryId={choice}
        modelId={model}
        effort={effort}
        onSelect={(nextEntryId, nextModelId, nextEffort) => {
          setChoice(nextEntryId);
          setModel(nextModelId);
          setEffort(nextEffort ?? "");
        }}
        className="w-full justify-between"
      />
    </div>
  </>;
}
export function ProjectField({node,value,optional}:{node:NodeView;value?:string|null;optional?:boolean}) {
  const projects=node.snapshot!.projects.filter(p=>!p.isSystem);
  const [project,setProject]=useState(value ?? (optional?"":projects[0]?.projectId) ?? "");
  return <Field label="项目"><SelectMenu searchable required={!optional} ariaLabel="项目" name="projectId" value={project} onChange={setProject} options={[...(optional?[{value:"",label:"不关联项目"}]:[]),...projects.map(p=>({value:p.projectId,label:p.name}))]}/></Field>;
}
export const field = (data:FormData,key:string) => String(data.get(key) ?? "").trim();
export function NodeForm({title,nodeId,children,save,close,disabled=false,wide=false}:{title:string;nodeId?:string;children:(node:NodeView)=>ReactNode;
  save:(id:string,data:FormData,initial:FormData)=>Promise<unknown>;close:()=>void;disabled?:boolean;wide?:boolean}) {
  const nodes = Object.values(useWorkbench(s => s.nodes)).filter(n => n.status === "online" && n.snapshot);
  const [id,setId] = useState(nodeId ?? nodes[0]?.config.nodeId);
  const node = nodes.find(n => n.config.nodeId === id);
  const initial = useRef<FormData | null>(null);
  const captureInitial = useCallback((fieldset: HTMLFieldSetElement | null) => {
    // Capture what the controls actually display, including normalized cron and text values.
    initial.current = fieldset?.form ? new FormData(fieldset.form) : null;
  }, []);
  const lock = useRef(false);
  const [busy,setBusy] = useState(false), [error,setError] = useState("");
  const [entryError, setEntryError] = useState<string | null>(null);
  const formId = useId();
  return <Modal open wide={wide} title={title} onClose={() => {if (!lock.current) close();}} footer={<><Btn variant="outline" disabled={busy} onClick={close}>取消</Btn><Btn type="submit" form={formId} variant="solid" loading={busy} disabled={disabled || !node || Boolean(entryError)}>保存</Btn></>}>
    <form id={formId} className="space-y-3" onSubmit={async e => {
      e.preventDefault(); if (!id || !node || !initial.current || disabled || lock.current) return;
      if (e.currentTarget.querySelector("[data-entry-error]") || entryError) {
        if (entryError) setError(entryError);
        return;
      }
      const formData = new FormData(e.currentTarget);
      const entryInput = e.currentTarget.querySelector<HTMLInputElement>('input[name="entryId"]');
      if (entryInput) {
        const submittedEntryId = String(formData.get("entryId") ?? "").trim();
        const submittedModelId = String(formData.get("modelId") ?? "").trim();
        const submittedEffort = String(formData.get("effort") ?? "").trim();
        const targetEntry = node.snapshot?.entries.find((en) => en.id === submittedEntryId);
        const blocked = checkEntryModelBlocked(targetEntry, submittedModelId, submittedEffort, entryInput.dataset.automationOnly === "1");
        if (blocked) {
          setError(blocked);
          return;
        }
      }
      const missing=[...e.currentTarget.querySelectorAll<HTMLInputElement>("input[data-required-label]")].find(input=>!input.value);
      if(missing){setError("请选择"+missing.dataset.requiredLabel);missing.closest("label")?.querySelector("button")?.focus();return;}
      lock.current = true; setBusy(true); setError("");
      try { await save(id,formData,initial.current); close(); }
      catch (err) { setError(errorLabel(err)); }
      finally {lock.current = false; setBusy(false);}
    }}>
      {/* The machine is fixed when editing, and there is nothing to choose with a single machine. */}
      {!nodeId && nodes.length > 1 && <Field label="机器"><SelectMenu ariaLabel="机器" value={id ?? ""} disabled={busy} onChange={setId} options={nodes.map(n=>({value:n.config.nodeId,label:n.config.label}))}/></Field>}
      {!node && <AlertBanner variant="warning" compact>没有在线的机器，暂时无法保存。</AlertBanner>}
      {node && <NodeFormValidationContext.Provider value={setEntryError}><fieldset key={id} ref={captureInitial} disabled={busy} className="space-y-3">{children(node)}</fieldset></NodeFormValidationContext.Provider>}
      {error && <AlertBanner variant="error" compact>{error}</AlertBanner>}
    </form></Modal>;
}
