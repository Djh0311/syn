import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished } from "vitest";
import {readSelector, selectorPath, updateSelector} from "../../infra/gateway/selector";

it("retains excluded identities on a damaged read and refuses to overwrite the file",()=>{
  const root = fs.mkdtempSync(path.join(os.tmpdir(),"selector-"));
  onTestFinished(()=>fs.rmSync(root,{recursive:true,force:true}));
  updateSelector(root,s=>{s.excluded.codex=["removed"];});
  fs.writeFileSync(selectorPath(root),"{broken");
  expect(readSelector(root).excluded.codex).toEqual(["removed"]);
  expect(()=>updateSelector(root,s=>{s.order.codex=[];})).toThrow();
  expect(fs.readFileSync(selectorPath(root),"utf8")).toBe("{broken");
  const cold = path.join(root, "cold");
  fs.mkdirSync(path.dirname(selectorPath(cold)), {recursive:true});
  fs.cpSync(path.join(root,"gateway"), path.join(cold,"gateway"), {recursive:true});
  expect(readSelector(cold).excluded.codex).toEqual(["removed"]);
  expect(()=>updateSelector(cold, s=>{s.order.codex=[];})).toThrow();
  const other = root + "/new";
  fs.mkdirSync(path.dirname(selectorPath(other)),{recursive:true});
  fs.writeFileSync(selectorPath(other),"{broken");
  expect(()=>readSelector(other)).toThrow();
});

it("A3 merges cross-process exclusions and keeps the newest ordering on recovery", async () => {
  const {removed} = await import("../../infra/gateway/selector");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),"selector-peer-"));
  onTestFinished(() => fs.rmSync(dir,{recursive:true,force:true}));
  updateSelector(dir, s => { s.order.codex = ["before"]; s.excluded.codex = ["A","old"]; });
  const old = readSelector(dir);
  const backup = path.join(dir,"gateway/backups/latest-selector.json");
  const peer = {...old, updatedAt:new Date(Date.parse(old.updatedAt)+1).toISOString(),
    order:{codex:["after"]}, excluded:{codex:["a","X"],cursor:["other"]}};
  fs.writeFileSync(selectorPath(dir), JSON.stringify(peer));
  fs.writeFileSync(backup, JSON.stringify(peer));
  fs.writeFileSync(selectorPath(dir), "{");
  const recovered = readSelector(dir);
  expect(recovered.order).toEqual(peer.order);
  expect(recovered.excluded).toEqual({codex:["a","X","old"],cursor:["other"]});
  expect(removed(recovered,"codex","x")).toBe(true);
  fs.rmSync(path.dirname(backup),{recursive:true});
  expect(readSelector(dir)).toEqual(old);
  const cold = path.join(dir,"cold");
  fs.mkdirSync(path.dirname(selectorPath(cold)),{recursive:true});
  fs.writeFileSync(selectorPath(cold), "{");
  expect(() => readSelector(cold)).toThrow();
  expect(() => updateSelector(cold, () => {})).toThrow();
});
