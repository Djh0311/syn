import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { AccountsEngine } from "../src/account-gateway/accountsEngine";
import { syntheticLenny } from "./fixtures/m57b-synthetic-lenny";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it, onTestFinished } from "vitest";

const exec=promisify(execFile), rel="bin/lenny-pi-acp";
const original=syntheticLenny[rel];
function fixture() {
  const home=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),"syn-switch-test-"));
  const root=path.join(home,"fixture"), file=path.join(root,rel), config=path.join(home,"config");
  const stub=path.join(home,"pgrep");
  fs.writeFileSync(stub,'#!/bin/sh\n[ "$1" = -f ] && [ "${2#*start_codex}" != "$2" ] || exit 2\nexit "${TEST_PGREP_STATUS:-1}"\n');
  fs.chmodSync(stub,0o700);
  for (const dir of ["official-codex","official-agy","plugins"]) fs.mkdirSync(path.join(config,dir),{recursive:true});
  fs.writeFileSync(path.join(config,"providers.json"),"{}");
  fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.writeFileSync(file,original,{mode:0o600});
  fs.chmodSync(file,0o751); // Other suites may run under a restrictive umask.
  onTestFinished(()=>fs.rmSync(home,{recursive:true,force:true}));
  const run=(mode:string,opts:string[]=[],dir=root,selection:string|null="pi", env:NodeJS.ProcessEnv={})=>exec(process.execPath,["scripts/switch-lenny-entries.mjs","--mode",mode,"--lenny-home",dir,
    "--gateway-url","http://127.0.0.1:14660","--config-home",config,...(selection ? ["--entries",selection] : []),...opts],{env:{...process.env,HOME:home,USERPROFILE:home,PATH:home+path.delimiter+process.env.PATH,...env}}).then(r=>JSON.parse(r.stdout));
  return {home,root,file,config,run,lock:path.join(root,".syn-entry-switch.lock")};
}
it("only injects the two Pi environment variables and restores exact bytes and mode",async()=>{
  const f=fixture();
  expect(await f.run("syn",["--dry-run"])).toMatchObject({mode:"magpie",dryRun:true});
  expect(fs.readdirSync(f.root)).toEqual(["bin"]);
  expect(await f.run("syn")).toMatchObject({mode:"syn",entries:{[rel]:"syn"}});
  const switched=fs.readFileSync(f.file,"utf8");
  expect(switched).toContain('SYN_GATEWAY_URL="http://127.0.0.1:14660" LENNY_GATEWAY="http://127.0.0.1:14660/v1"');
  const {stdout}=await exec(f.file,[process.execPath,"-e","console.log(JSON.stringify([process.env.SYN_GATEWAY_URL,process.env.LENNY_GATEWAY]))"],{timeout:8000});
  expect(JSON.parse(stdout)).toEqual(["http://127.0.0.1:14660","http://127.0.0.1:14660/v1"]);
  expect(await f.run("syn")).toMatchObject({mode:"syn"});
  expect(await f.run("status")).toMatchObject({mode:"syn",entries:{[rel]:"syn"}});
  expect(fs.readFileSync(f.file,"utf8")).toBe(switched);
  await f.run("magpie"); await f.run("magpie");
  expect(await f.run("status")).toMatchObject({mode:"magpie",entries:{[rel]:"magpie"}});
  expect(fs.readFileSync(f.file,"utf8")).toBe(original);
  expect(fs.statSync(f.file).mode&0o777).toBe(0o751);
});
it("D8/D14: refuses active entry processes and missing preserved config before a write",async()=>{
  const f=fixture();
  for (const opts of [[],["--dry-run"]])
    await expect(f.run("syn",opts,f.root,"pi",{TEST_PGREP_STATUS:"0"})).rejects.toMatchObject({stderr:expect.stringContaining("先退出所有 AGY/Codex 线程")});
  fs.rmdirSync(path.join(f.config,"official-codex"));
  await expect(f.run("syn",["--dry-run"])).rejects.toMatchObject({stderr:expect.stringContaining("official-codex")});
  await expect(f.run("status")).rejects.toMatchObject({stderr:expect.stringContaining("official-codex")});
  expect(fs.readdirSync(f.root)).toEqual(["bin"]);
  fs.mkdirSync(path.join(f.config,"official-codex"));
  fs.writeFileSync(path.join(f.root,"platform.json"),JSON.stringify({paths:{magpieConfig:f.config}}));
  const result=await exec(process.execPath,["scripts/switch-lenny-entries.mjs","--entries","pi","--lenny-home",f.root,"--mode","status"],
    {env:{...process.env,HOME:f.home,USERPROFILE:f.home}});
  expect(JSON.parse(result.stdout).preserve).toEqual(["official-codex","plugins","providers.json","official-agy"].map(p=>path.join(f.config,p)));
  await expect(f.run("syn",["--dry-run"])).resolves.toMatchObject({dryRun:true});
});
it("breaks dead PID JSON locks but never breaks a live owner even after 30s",async()=>{
  const f=fixture(), child=spawn(process.execPath,["-e",""]);
  const dead=child.pid; await once(child,"close");
  const hold=(pid:number,createdAt:number)=>fs.writeFileSync(f.lock,JSON.stringify({pid,createdAt}),{mode:0o600});
  hold(process.pid,Date.now());
  await expect(f.run("syn")).rejects.toMatchObject({stderr:expect.stringContaining("already locked")});
  expect(JSON.parse(fs.readFileSync(f.lock,"utf8")).pid).toBe(process.pid);
  // Live owner >30s old must NEVER be unlinked (F-037)
  hold(process.pid,Date.now()-31_000);
  await expect(f.run("syn")).rejects.toMatchObject({stderr:expect.stringContaining("already locked")});
  expect(JSON.parse(fs.readFileSync(f.lock,"utf8")).pid).toBe(process.pid);
  // Dead PID lock IS cleanly recovered
  hold(dead!,Date.now()-31_000);
  expect(await f.run("syn")).toMatchObject({mode:"syn"});
  expect(fs.existsSync(f.lock)).toBe(false);
});
it("requires a write-mode confirmation for a protected Lenny home, and rejects changed or linked Pi launchers",async()=>{
  const f=fixture(), real=path.join(f.home,".local/share/lenny"), realBin=path.join(real,rel);
  fs.mkdirSync(path.dirname(realBin),{recursive:true});fs.writeFileSync(realBin,original,{mode:0o751});
  await expect(f.run("syn",[],real)).rejects.toMatchObject({stderr:expect.stringContaining("protected directory")});
  await expect(f.run("status",["--confirm-real-lenny-home"],real)).rejects.toMatchObject({stderr:expect.stringContaining("only valid")});
  // The process' detected home is a synthetic temp directory, not a real install.
  expect(await f.run("syn",["--confirm-real-lenny-home"],real)).toMatchObject({mode:"syn"});
  expect(await f.run("magpie",["--confirm-real-lenny-home"],real)).toMatchObject({mode:"magpie"});
  fs.renameSync(f.file,f.file+".old");fs.symlinkSync(f.file+".old",f.file);
  await expect(f.run("syn")).rejects.toBeDefined();
  fs.unlinkSync(f.file);fs.renameSync(f.file+".old",f.file);
  await f.run("syn");fs.appendFileSync(f.file,"\n# local edit\n");
  await expect(f.run("magpie")).rejects.toMatchObject({stderr:expect.stringContaining(rel)});
  expect(fs.readFileSync(f.file,"utf8")).toContain("# local edit");
});

const groups = {
  pi: [rel],
  agy: ["bin/agy-acp", "scripts/start_agy.py", "adapters/agy/magpie_accounts.py", "adapters/agy/agy_account_router.py", "adapters/agy/acp_bridge.py"],
  codex: ["bin/codex-acp", "bin/codex", "scripts/start_codex.py"],
};
const paths = Object.keys(syntheticLenny);
function programFixture() {
  const f=fixture();
  for (const p of paths) {
    const to=path.join(f.root,p);
    fs.mkdirSync(path.dirname(to),{recursive:true});
    fs.writeFileSync(to,syntheticLenny[p],{mode:p.startsWith("bin/")?0o751:0o640});
  }
  const snapshot=()=>Object.fromEntries(paths.map(p=>{
    const file=path.join(f.root,p);
    return [p,{sha:createHash("sha256").update(fs.readFileSync(file)).digest("hex"),mode:fs.statSync(file).mode&0o777}];
  }));
  const run=(mode:string,group?:string,opts:string[]=[])=>f.run(mode,opts,f.root,group??null);
  return {...f,run,snapshot};
}

it.each(["pi","agy","codex","all"] as const)("switches only %s and restores bytes and modes",async group=>{
  const f=programFixture(), before=f.snapshot();
  const selected=group==="all" ? Object.values(groups).flat() : groups[group];
  const flag=group==="all" ? undefined : group; // Exercise the default all path.
  const report=Object.fromEntries(selected.map(p=>[p,"syn"]));
  await expect(f.run("syn",flag,["--dry-run"])).resolves.toMatchObject({mode:"magpie",dryRun:true});
  expect(f.snapshot()).toEqual(before);
  await expect(f.run("syn",flag)).resolves.toMatchObject({mode:"syn",entries:report});
  const switched=f.snapshot();
  for (const p of paths) expect(switched[p].sha===before[p].sha).toBe(!selected.includes(p));
  await expect(f.run("status",flag)).resolves.toMatchObject({mode:"syn",entries:report});
  await expect(f.run("syn",flag)).resolves.toMatchObject({mode:"syn"});
  expect(f.snapshot()).toEqual(switched);
  await f.run("magpie",flag); await f.run("magpie",flag);
  await expect(f.run("status",flag)).resolves.toMatchObject({mode:"magpie"});
  expect(f.snapshot()).toEqual(before);
});

it("extends a Pi-only v2 backup across groups, without restoring unrelated entries",async()=>{
  const f=programFixture(), before=f.snapshot();
  await f.run("syn","pi");
  const backup=path.join(f.root,".syn-entry-backup-v2"), piOriginal=fs.readFileSync(path.join(backup,"0"));
  expect(JSON.parse(fs.readFileSync(path.join(backup,"manifest.json"),"utf8"))).toMatchObject({version:2,entries:[{file:rel}]});
  await expect(f.run("status","all")).resolves.toMatchObject({mode:"mixed",entries:{[rel]:"syn","bin/agy-acp":"magpie"}});
  await f.run("syn","all");
  expect(fs.readFileSync(path.join(backup,"0"))).toEqual(piOriginal);
  await f.run("magpie","codex");
  await expect(f.run("status","agy")).resolves.toMatchObject({mode:"syn"});
  await f.run("syn","all"); await f.run("magpie","all");
  expect(f.snapshot()).toEqual(before);
});

it("preflights every Python anchor and refuses modified patched files",async()=>{
  const f=programFixture(), file=path.join(f.root,"scripts/start_codex.py"), original=fs.readFileSync(file);
  fs.writeFileSync(file,original.toString().replace("def enabled_accounts():","def changed_enabled_accounts():"));
  const broken=f.snapshot();
  await expect(f.run("syn","all")).rejects.toMatchObject({stderr:expect.stringContaining("patch anchor")});
  expect(f.snapshot()).toEqual(broken);
  expect(fs.existsSync(path.join(f.root,".syn-entry-backup-v2"))).toBe(false);
  fs.writeFileSync(file,original);await f.run("syn","all");
  fs.appendFileSync(file,"\n# a local edit\n");
  const modified=f.snapshot();
  await expect(f.run("magpie","all")).rejects.toMatchObject({stderr:expect.stringContaining("scripts/start_codex.py")});
  expect(f.snapshot()).toEqual(modified);
  await expect(f.run("magpie","agy")).resolves.toMatchObject({mode:"magpie"});
});

it("exercises the patched Python entry flows with no legacy logins", async ()=>{
  const f=programFixture();
  const now=Date.now(), expiry=Math.floor(now/1000)+3600;
  const roster=(provider:string)=>["spent","healthy","removed","legacy"].map(user=>({provider,accountId:user+"@example.test",
    on:true, held:false, first:user==="spent", poolRemoved:user==="removed", storage:user==="legacy"?"magpie":"vault",
    renewalOwner:user==="legacy"?"magpie":"syn-gateway", ...(provider==="antigravity"?{project:"fixture-project",models:["gemini-test"]}:
      {routingId:"route-"+user, ...(user==="healthy"&&{routingHome:path.join(f.home,"existing-codex")})})}));
  const leases: unknown[]=[];
  let wrongRequest=false;
  const server=createServer(async(req,res)=>{
    const send=(body:unknown,status=200)=>{res.writeHead(status,{"Content-Type":"application/json"});res.end(JSON.stringify(body));};
    if(req.method==="GET" && req.url?.startsWith("/api/accounts?provider=")) {
      return send({accounts:roster(req.url.split("=")[1])});
    }
    if(req.method==="GET" && req.url==="/v1/magpie/quotas?kept=1") {
      return send({data:["antigravity","codex"].flatMap(provider=>["spent","healthy"].map(user=>({provider,user:user+"@example.test",
        plan:"plus",readAt:new Date(now).toISOString(),windows:[{name:"5 hours",pool:provider==="antigravity"?"Gemini":null,
          resetsAt:new Date(expiry*1000).toISOString(),used:user==="spent"?100:22}]})))});
    }
    if (req.method==="POST" && req.url==="/api/leases") {
      let raw="";for await(const chunk of req) raw+=chunk;
      const body=JSON.parse(raw);leases.push(body);
      if(!["codex","antigravity"].includes(body.provider) || !roster(body.provider).slice(0,2).some(a=>a.accountId===body.accountId)) {
        wrongRequest=true;return send({},409);
      }
      return send({provider:body.provider,accountId:body.accountId,access:"synthetic-access",renewable:false,
        expiryTimestamp:expiry,expiresAt:now+900000,project:"fixture-project",idToken:"synthetic-id-claim",chatgptAccountId:"fixture-openai-org",
        lastRefresh:new Date(now).toISOString()},201);
    }
    wrongRequest=true;send({},404);
  });
  server.listen(0,"127.0.0.1"); await once(server,"listening");
  onTestFinished(async()=>{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));});
  const addr=server.address();if(!addr || typeof addr==="string") throw Error("Mock did not bind");
  const endpoint="http://127.0.0.1:"+addr.port;
  await f.run("syn","all",["--gateway-url",endpoint]);
  const cfg=path.join(f.root,"xdg-config/magpie"), agyHome=path.join(f.home,"agy-homes"), codeHome=path.join(f.home,"existing-codex");
  fs.mkdirSync(cfg,{recursive:true}); fs.mkdirSync(codeHome);
  fs.writeFileSync(path.join(codeHome,"session-rollout.fixture"),"unchanged");
  const program=`
import copy, json, os, pathlib, sys, time
root=pathlib.Path.cwd(); sys.path[:0]=[str(root/'scripts'),str(root/'adapters/agy')]
blocked={'logins.json','plugin-auth.json','quotas.json'}
def audit(event, args):
    if event=='open' and isinstance(args[0], (str, bytes)) and pathlib.Path(os.fsdecode(args[0])).name in blocked:
        raise AssertionError('legacy account or quota file access')
sys.addaudithook(audit)
import magpie_accounts as agy
import agy_account_router as agy_router
import start_codex as codex
from runtime import CONFIG
assert CONFIG == pathlib.Path(os.environ['MAGPIE_CONFIG_DIR'])
assert agy._kept_quotas(CONFIG)
state={}
# Keep the real install/rank closures, replacing only state and selection side effects.
router=dict(vars(agy_router), update_router_state=lambda f:f(state), load_router_state=lambda:state,
    select_and_prepare_account=lambda *a, **kw:None, prepare_account_gemini_home=lambda a:None,
    account_blocked=lambda a,s:a['disabled'], model_base_id=lambda m:m, pool_for_model=lambda m:'gemini',
    model_is_servable=lambda *a:True, pool_in_cooldown=lambda *a:False,
    _parse_iso_timestamp=lambda x:agy.datetime.datetime.fromisoformat(x).timestamp())
agy.install(router)
assert router['_magpie_explain']()['pools']['gemini']['next']=='healthy@example.test'
rows=router['load_cockpit_accounts']()
assert len(rows)==2
pick=next(a for a in rows if a['email']=='healthy@example.test')
assert pick['token']['access_token']=='synthetic-access' and not pick['token']['refresh_token']
assert pick['project']=='fixture-project'
rank=router['choose_account']
_,_,ranked,skip=rank(rows,state,None,time.time(),pool='gemini',check_model=False)
assert ranked[0][0]['key']==pick['email'] and ranked[0][0]['left']==78 and skip['spent@example.test']=='exhausted'
assert agy_router.ensure_fresh_token(pick,{})==pick and agy_router._apply_grant_choice(pick,{},time.time()) is None
home=pathlib.Path(os.environ['AGY_HOMES_DIR'])/'token-test'
for name in ('antigravity-cli','antigravity-acp'): (home/name).mkdir(parents=True)
agy_router._seed_cli_sign_in(str(home),pick)
assert not agy_router._cli_sign_in(str(home),'wrong@example.test')
fresh=copy.deepcopy(pick);fresh['token'].update(access_token='synthetic-new-access',expiry_timestamp=pick['token']['expiry_timestamp']+300)
agy_router._seed_cli_sign_in(str(home),fresh)
blob=agy_router._cli_sign_in(str(home),pick['email'])
assert blob['token']['access_token']=='synthetic-new-access' and 'refresh_token' not in blob['token']
agy_router._seed_cli_sign_in(str(home),pick)
assert agy_router._cli_sign_in(str(home),pick['email'])==blob
prepared=pathlib.Path(agy_router.prepare_account_gemini_home(dict(fresh, home=str(home))))
acp=json.loads((prepared/'antigravity-acp/acp_token.json').read_text())
assert acp['token']=='synthetic-new-access' and acp['project_id']=='fixture-project' and 'refresh_token' not in acp
bad=copy.deepcopy(pick);bad['token']['expiry_timestamp']=int(time.time())+30
try: agy_router.ensure_fresh_token(bad,{})
except RuntimeError: pass
else: raise AssertionError('near-expiry grant accepted')
accounts=codex.enabled_accounts()
assert {a['id'] for a in accounts}=={'route-spent','route-healthy'}
assert codex.ranked(accounts)[2][0][0]['key']=='route-healthy'
assert codex.explain()['next']=='route-healthy'
account=next(a for a in accounts if a['id']=='route-healthy')
assert codex.quota_entry(account)['quota']['windows'][0]['used']==22
home=codex.account_home(account)
assert (home/'session-rollout.fixture').read_text()=='unchanged'
auth=home/'auth.json'
assert auth.stat().st_mode & 0o777 == 0o600
blob=json.loads(auth.read_text())
assert blob['auth_mode']=='chatgpt'
assert blob['tokens']=={'access_token':'synthetic-access','id_token':'synthetic-id-claim','account_id':'fixture-openai-org','refresh_token':''}
assert not (CONFIG/'logins.json').exists() and not (CONFIG/'plugin-auth.json').exists()
assert hasattr(codex,'Router') and callable(codex.retry_resume) and callable(codex.direct_backend_args)
import start_agy
assert start_agy.main()['SYN_GATEWAY_URL']==os.environ['SYN_GATEWAY_URL']
print('ok')
`;
  const {stdout}=await exec("python3",["-B","-c",program],{cwd:f.root,timeout:15000,env:{PATH:process.env.PATH,HOME:f.home,
    SYN_GATEWAY_URL:endpoint, MAGPIE_CONFIG_DIR:cfg,XDG_CACHE_HOME:path.join(f.home,"cache"),AGY_HOMES_DIR:agyHome,
    AGY_PORACODE_DIR:f.home,AGY_REAL_GEMINI_HOME:path.join(f.home,"gemini"),AGY_ROUTER_STATE_PATH:path.join(f.home,"router-state.json"),
    AGY_ROUTER_FORBID_COCKPIT:"1"}});
  expect(stdout.trim()).toBe("ok");expect(wrongRequest).toBe(false);
  expect(leases).toEqual([
    ...["spent","healthy"].map(user=>({provider:"antigravity",accountId:user+"@example.test",requester:"managed-agy",ttlSec:900})),
    {provider:"codex",accountId:"healthy@example.test",requester:"managed-codex",ttlSec:900},
  ]);
});

const regression = path.resolve("tests/fixtures/m57b-entry-regression.py");
function pythonEnv(f:ReturnType<typeof programFixture>) {
  return {PATH:process.env.PATH,HOME:f.home,MAGPIE_CONFIG_DIR:f.config,XDG_CACHE_HOME:path.join(f.home,"cache"),
    AGY_HOMES_DIR:path.join(f.home,"homes"),AGY_PORACODE_DIR:f.home,AGY_REAL_GEMINI_HOME:path.join(f.home,"gemini"),
    AGY_ROUTER_STATE_PATH:path.join(f.home,"router.json"), AGY_ROUTER_FORBID_COCKPIT:"1",
    TEST_ACCOUNT:"healthy@example.test",TEST_CODEX_HOME:path.join(f.home,"codex"),SYN_TEST_SYNTHETIC:"1"};
}
it("D5: uses real AccountsEngine Magpie DTO for both AGY pools and periods",async()=>{
  const f=programFixture(), stateDir=path.join(f.home,"state");fs.mkdirSync(stateDir);
  const engine=new AccountsEngine({stateDir,dataDir:f.home,lennyHome:f.root,configHome:f.config});
  const readAt=new Date().toISOString(), future=new Date(Date.now()+3600000).toISOString(), past=new Date(Date.now()-3600000).toISOString();
  engine.quotaCache.update(["healthy","spent"].map(user=>({provider:"antigravity",accountId:user+"@example.test",readAt,
    windows:[["Gemini",75,55],["Claude & GPT",64,43]].flatMap(([pool,five,week])=>[
      {name:"5 hours",pool:String(pool),family:String(pool),remainingPct:user==="spent"?0:Number(five),resetsAt:future},
      {name:"7 days",pool:String(pool),family:String(pool),remainingPct:Number(week),resetsAt:future},
      {name:"expired",pool:String(pool),family:String(pool),remainingPct:0,resetsAt:past},
    ])})));
  const child=spawn("python3",["-B",regression,"agy-health"],{cwd:f.root,env:pythonEnv(f),stdio:["pipe","pipe","pipe"]});
  let error=""; child.stderr.on("data",c=>error+=c);child.stdout.resume();
  child.stdin.end(JSON.stringify(engine.magpieQuotas(true)));
  const [code]=await once(child,"close");expect(code,error).toBe(0);
});

it("D8/D17: protects a newer Codex Home and reopens AGY on the same account after a 10s lease",async()=>{
  const f=programFixture(), leases: {provider:string;accountId:string}[]=[];
  let agyLeases=0, codexLeases=0;
  const server=createServer(async(req,res)=>{
    const send=(obj:unknown)=>{res.setHeader("Content-Type","application/json");res.end(JSON.stringify(obj));};
    if (req.url?.startsWith("/api/accounts")) return send({accounts:[{provider:"antigravity",accountId:"healthy@example.test",storage:"vault",renewalOwner:"syn-gateway"}]});
    if (req.url?.startsWith("/v1/")) return send({data:[]});
    let raw="";for await(const chunk of req) raw+=chunk;const input=JSON.parse(raw);leases.push(input);
    const isAgy=input.provider==="antigravity", first=isAgy ? ++agyLeases===1 : ++codexLeases===2;
    if (isAgy && agyLeases===2) await new Promise(resolve=>setTimeout(resolve,10000));
    const now=Date.now();send({...input,renewable:false,expiryTimestamp:Math.floor(now/1000)+(first?240:3600),expiresAt:now+900000,
      access:first?"synthetic-old-access":"synthetic-new-access", idToken:"synthetic-id-claim",chatgptAccountId:"fixture-workspace",lastRefresh:new Date(now).toISOString()});
  });
  server.listen(0,"127.0.0.1");await once(server,"listening");
  onTestFinished(async()=>{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));});
  const addr=server.address();if(!addr || typeof addr==="string") throw Error("Mock did not bind");
  const endpoint="http://127.0.0.1:"+addr.port;
  await f.run("syn","all",["--gateway-url",endpoint]);
  for (const mode of ["codex-newer","agy-reopen"]) {
    const env={...pythonEnv(f),SYN_GATEWAY_URL:endpoint};
    await exec("python3",["-B",regression,mode],{cwd:f.root,env,timeout:29000});
  }
  // Drive the patched bound-thread handler with an expiring child and an in-memory transport.
  await exec("python3",["-B","-c",`
import asyncio, json, os, sys
from pathlib import Path
from types import SimpleNamespace
sys.path.insert(0, 'scripts')
import start_codex as codex
async def run():
    home=Path(os.environ['TEST_CODEX_HOME'])
    account={'id':'fixture','user':os.environ['TEST_ACCOUNT'],'home':str(home)}
    codex.enabled_accounts=lambda:[account]
    router=codex.Router()
    router.children={}; router.tasks=set(); router.pending={}; router.server_requests={}
    router.routes={'threads':{'thread-fixture':'fixture'}}
    retired=asyncio.Event()
    async def listen(aid,child): await retired.wait()
    async def stop(child):
        assert child is first
        retired.set()
    resumed=[]
    async def request(aid,method,params):
        resumed.append((aid,method,params))
        return {'thread':{'id':params['threadId']}}
    router.listen=listen; router._stop_child=stop; router.request=request
    first=await router.backend(account)
    first['proc']=SimpleNamespace(returncode=None)
    turn={'method':'turn/start','params':{'threadId':'thread-fixture'}}
    first['syn_active'].add('turn')
    try: await router.handle(turn)
    except RuntimeError as exc: assert 'current turn' in str(exc)
    else: raise AssertionError('retired an active Codex child')
    first['syn_active'].clear()
    await router.handle(turn)
    replacement=router.children['fixture']
    assert replacement is not first and replacement['account']==account
    assert replacement['syn_threads']=={'thread-fixture'}
    assert retired.is_set() and resumed==[('fixture','thread/resume',{'threadId':'thread-fixture'})]
    auth=json.loads((home/'auth.json').read_text())
    assert auth['auth_mode']=='chatgpt' and auth['tokens']['refresh_token']==''
    assert auth['tokens']['access_token']=='synthetic-new-access'
asyncio.run(run())
`],{cwd:f.root,env:{...pythonEnv(f),SYN_GATEWAY_URL:endpoint,TEST_CODEX_HOME:path.join(f.home,"codex-reopen")}});
  expect(leases.map(({provider,accountId})=>[provider,accountId])).toEqual([
    ["codex","healthy@example.test"],["antigravity","healthy@example.test"],["antigravity","healthy@example.test"],["antigravity","healthy@example.test"],
    ["codex","healthy@example.test"],["codex","healthy@example.test"],
  ]);
},35000);
