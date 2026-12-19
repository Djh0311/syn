import { useState } from "react";
import { governanceClient,errorLabel } from "../../store/workbenchStore";
import { Btn } from "../../ui";

export function SelectorDiagnostic({nodeId}:{nodeId:string}) {
  const [result,setResult] = useState("");
  const [busy,setBusy] = useState(false);
  async function inspect() {
    setBusy(true);
    try {
      const check = (await governanceClient(nodeId).doctor()).checks.find(c=>c.id==="selector_strategy");
      setResult(check ? [check.summary,check.suggestion].filter(Boolean).join("。") : "该节点未提供选号诊断");
    } catch (error) {setResult(errorLabel(error));}
    finally {setBusy(false);}
  }
  return <div><Btn variant="outline" disabled={busy} onClick={()=>void inspect()}>检查目标节点选号策略</Btn>
    {result && <p role="status" className="mt-2 text-xs">{result}</p>}</div>;
}
