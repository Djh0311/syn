import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {it,expect,onTestFinished} from "vitest";
import {AuthStore,acceptsReadOnlyToken} from "./authStore";

it("isolates future restrictions on a token and preserves them through unrelated writes",()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"auth-store-"));
  onTestFinished(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const writer=new AuthStore(dir,"m");
  const restricted=writer.issueToken({caller:"remote",label:"future"});
  const good=writer.issueToken({caller:"cli",label:"allowed"});
  const data=JSON.parse(fs.readFileSync(writer.authFile,"utf8"));
  const row=data.tokens.find((r:{id:string})=>r.id===restricted.record.id);
  row.readOnly=true;
  fs.writeFileSync(writer.authFile,JSON.stringify(data));
  const reopened=new AuthStore(dir,"m",restricted.token);
  expect(reopened.accepts(restricted.token)).toBe(false);
  expect(acceptsReadOnlyToken(dir,restricted.token,restricted.token)).toBe(false);
  expect(reopened.accepts(good.token)).toBe(true);
  reopened.issueToken({caller:"bot",label:"another"});
  expect(JSON.parse(fs.readFileSync(writer.authFile,"utf8")).tokens).toContainEqual(row);
});
