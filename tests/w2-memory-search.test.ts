import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {expect,it,onTestFinished,vi} from "vitest";
import {MarkdownStore} from "../src/kernel/memory/markdownStore";

it("reads changed documents once, indexes Chinese and English, and searches when the sidecar is unavailable",()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"memory-search-")), kb=path.join(root,"kb");
  onTestFinished(()=>fs.rmSync(root,{recursive:true,force:true}));
  const store=new MarkdownStore(root,kb,{extraReadOnlyShelves:[]});
  fs.writeFileSync(path.join(kb,"测试.md"),"# 缴费流程\nRenewal checklist");
  const read=vi.spyOn(store,"readDoc");
  expect(store.searchKb("怎么处理缴费").map(hit=>hit.relPath)).toContain("测试.md");
  expect(read.mock.calls.filter(([rel])=>rel === "测试.md")).toHaveLength(1);
  read.mockClear();
  expect(store.searchKb("CHECKLIST")[0].relPath).toBe("测试.md");
  expect(read).not.toHaveBeenCalled();
  function checkQueries() {
    for (const query of ["缴费","Syn 如何办理缴费","Syn如何办理缴费","CHECKLIST"])
      expect(store.searchKb(query).map(hit=>hit.relPath), query).toContain("测试.md");
  }
  checkQueries();
  fs.writeFileSync(path.join(kb,"测试.md"),"# 新文章\nreplacement");
  expect(store.searchKb("checklist")).toEqual([]);
  const indexDir=path.join(root,"modules","kb-search");
  fs.renameSync(indexDir,indexDir+".saved");
  fs.writeFileSync(indexDir,"unavailable");
  read.mockClear();
  expect(store.searchKb("新文")[0].relPath).toBe("测试.md");
  expect(read.mock.calls.filter(([rel])=>rel === "测试.md")).toHaveLength(1);
  fs.writeFileSync(path.join(kb,"测试.md"),"# 缴费流程\nRenewal checklist");
  checkQueries();
  fs.writeFileSync(path.join(kb,"我是谁.md"),"## 更细的去哪看\n查看完整文档\n"+"很".repeat(4000)+"末尾");
  expect(store.getStartupContext().content).toBe("## 更细的去哪看\n查看完整文档");
});
