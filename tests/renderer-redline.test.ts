import { it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
it("renderer source contains zero forbidden rendering constructs",()=>{
  function scan(dir:string): string[] { return readdirSync(dir,{withFileTypes:true}).flatMap(e=>e.isDirectory()?scan(path.join(dir,e.name)):/\.(ts|tsx|html)$/.test(e.name)?[path.join(dir,e.name)]:[]); }
  const violations=scan("src/renderer").flatMap(file=>[...readFileSync(file,"utf8").matchAll(/<select|<datalist|innerHTML|dangerouslySetInnerHTML/g)].map(m=>({file,token:m[0]})));
  expect(violations).toEqual([]);
});
