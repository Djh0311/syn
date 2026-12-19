// Synthetic Lenny fixtures: hand-written program anchors, never copied credentials or live state.
export const syntheticLenny: Record<string, string> = {
  "bin/lenny-pi-acp": `#!/bin/sh
LENNY_GATEWAY="legacy-value"
exec "$@"
`,
  "bin/agy-acp": `#!/bin/sh
exec python3 scripts/start_agy.py "$@"
`,
  "bin/codex-acp": `#!/bin/sh
exec sh bin/codex "$@"
`,
  "bin/codex": `#!/bin/sh
exec python3 scripts/start_codex.py "$@"
`,
  "scripts/start_agy.py": `import os
from runtime import environment, client_mcp_environment

def main():
    env = environment()
    env.update(client_mcp_environment())
    return env
`,
  "scripts/runtime.py": `import json, os
from pathlib import Path
BASE = Path(__file__).resolve().parents[1]
CONFIG = BASE / 'xdg-config/magpie'
LIVE = False
def read(path, default=None):
    return json.loads(path.read_text()) if path.exists() else default
def save(path, value):
    path.write_text(json.dumps(value))
def environment(): return {}
def client_mcp_environment(): return {}
def official_bin(name): raise AssertionError('never run')
`,
  "scripts/account_strategy.py": `def provider_setting(config, provider): return '', []
def effective(routing): return routing
def ordered(items, order, user, first): return sorted(items, key=lambda a: not first(a))
def rank(cands, routing, *args): return [(c, 'order') for c in sorted(cands,key=lambda c:c['pos'])]
`,
  "scripts/codex_resume.py": `def retry_resume(*args): return None
`,
  "adapters/agy/magpie_accounts.py": `import datetime, json, os, time, urllib.request
from pathlib import Path

def read(file, default):
    return json.loads(file.read_text()) if file.exists() else default

def _kept_quotas(config):
    paths=read(Path(__file__).resolve().parents[2]/'platform.json',{}).get('paths',{})
    return paths.get('quotas', [])

def install(router):
    config = Path(os.environ['MAGPIE_CONFIG_DIR'])
    def accounts(include_off=False,remember=True):
        return read(config/'logins.json', [])

    def health(a,model,now,pool):
        display={'gemini':'Gemini','claude':'Claude & GPT'}[pool]
        return min((100-w['used'] for w in a['quota_windows'] if w['pool']==display and not w.get('family') and
                    (not w.get('resetsAt') or router['_parse_iso_timestamp'](w['resetsAt'])>now)), default=None)

    def rank_pool(accs,state,requested_model,now,excluded=(),require_known=False,pool=None,check_model=True,config=None):
        skipped={}; ranked=[]
        for a in accs:
            left=health(a,requested_model,now,pool or 'gemini')
            if a['disabled']: skipped[a['email']]='blocked'
            elif left == 0: skipped[a['email']]='exhausted'
            else: ranked.append(({'key':a['email'],'left':left,'account':a},'order'))
        return pool or 'gemini','',ranked,skipped

    router['load_cockpit_accounts']=accounts
    router['choose_account']=lambda *a, **kw: rank_pool(*a,**kw)
    router['_magpie_health']=health
    router['pool_exhausted']=lambda a,p,n:health(a,None,n,p)==0
    router['_magpie_explain']=lambda: {'pools':{'gemini':{'next':rank_pool(accounts(True,False),{},None,time.time())[2][0][0]['key']}}}
    router['_magpie_catalog']=lambda: [
        {'modelId':m['ID'],'name':m.get('Name') or m['ID']}
        for a in accounts() for m in a.get('catalog',[])]
`,
  "adapters/agy/agy_account_router.py": `import datetime, fcntl, json, os, time
from pathlib import Path
from magpie_accounts import install

def _read_token_json(path):
    return json.loads(Path(path).read_text()) if Path(path).exists() else {}

def _token_expiry_timestamp(value):
    return int(datetime.datetime.fromisoformat(value).timestamp()) if value else None

def _live_write_blocked(target): return False

def _atomic_write_json(path, blob, mode=0o600):
    fd=os.open(path+'.tmp',os.O_CREAT|os.O_WRONLY|os.O_TRUNC,mode)
    with os.fdopen(fd,'w') as f: json.dump(blob,f)
    os.replace(path+'.tmp',path)

def _cli_sign_in(home: str, email: str) -> dict:
    blob = _read_token_json(os.path.join(home, 'antigravity-cli', 'antigravity-oauth-token'))
    token = blob.get("token")
    if not token or not token.get('refresh_token'): return {}
    return blob

def _seed_cli_sign_in(home: str, acc: dict) -> None:
    target=os.path.join(home,'antigravity-cli','antigravity-oauth-token')
    with open(target+'.lock','a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX)
        existing = _cli_sign_in(home, acc["email"])
        if not existing: _atomic_write_json(target,_format_cli_token_blob(acc,True))

def ensure_fresh_token(acc: dict, state: dict) -> dict:
    tok = dict(acc.get("token") or {})
    now = int(time.time())
    raise AssertionError('Legacy refresh must not run')

def _format_cli_token_blob(acc, include_email=False):
    token=dict(acc['token'],expiry=datetime.datetime.fromtimestamp(acc['token']['expiry_timestamp'],datetime.timezone.utc).isoformat())
    return {'auth_method':'consumer','id_token_email':acc['email'],'token':token}

def _format_acp_token_blob(acc): return dict(acc['token'])

def prepare_account_gemini_home(acc):
    home_dir=acc['home']
    acp_token_path=os.path.join(home_dir,'antigravity-acp','acp_token.json')
    _atomic_write_json(acp_token_path, _format_acp_token_blob(acc), mode=0o600)
    return home_dir

def _apply_grant_choice(acc,state,now):
    cockpit_rt = ((acc.get("token") or {}).get("refresh_token")) or ""
    raise AssertionError('Legacy grant must not run')

def choose_account(*a,**kw): raise AssertionError('Legacy selection must not run')
def update_router_state(fn): fn({})
def load_router_state(): return {}
def account_blocked(a,state): return a['disabled']
def _prepare_home(a,state): return a['home']
def prepare_failover_account(
    email, sid):
    return None, ''
install(globals())
`,
  "adapters/agy/acp_bridge.py": `import os, time, json
import agy_account_router
class MigrationError(Exception): pass
class Bridge:
    _migration_email = None
    def _handle_line(self,proc,raw):
        msg = json.loads(raw)
        mid = msg.get('id')
        if mid is not None and msg.get('method'):
            self.write_client(msg)
            return
        if self._migration_email:
            self.write_client(msg)
            return
    def _switch_to(self,email,home):
        self._migration_email = email
        if self.session_id:
                resume_reply = self._sync_call('session/resume', self._resume_params())
        self._migration_email = None
    def ensure_backend(self, model: str, session_id, purpose: str, req_id, prompt_sid=None) -> bool:
        if True:
            if True:
                acc,home = self.prepared
                self._adopt_identity(acc.get("email"), home)
        return True

def handle_client_line(bridge, raw_line):
    msg = json.loads(raw_line)
    req_id = msg['id']; prompt_sid=msg['params']['sessionId']
    try:
        if True:
            if True:
                bridge.begin_turn(req_id, raw_line, allow_failover=False)
    except MigrationError as exc:
        bridge._refuse_prompt(req_id,prompt_sid,str(exc)); return
    bridge._write_proc(raw_line)
`,
  "scripts/start_codex.py": `import asyncio, datetime, hashlib, json, os
from pathlib import Path
from runtime import CONFIG, read
from codex_resume import retry_resume
STATE=CONFIG/'official-codex'

def enabled_accounts():
    return read(CONFIG/'logins.json',[])

def account_home(account):
    import fcntl  # macOS / WSL: use the same flock files as original Magpie.
    raise AssertionError('Legacy auth must not run')

def utcnow(): return datetime.datetime.now(datetime.timezone.utc)
def parse_time(value): return datetime.datetime.fromisoformat(value.replace('Z','+00:00')) if value else None

def quota_entry(account,quotas=None):
    quotas=read(CONFIG/'quotas.json',{}) if quotas is None else quotas
    return quotas.get('codex/'+str(account.get('user') or '').lower(),{})

def magpie_setting(): return '',[]

def ranked(accounts,current=None,now=None):
    now=now or utcnow()
    quotas=read(CONFIG/'quotas.json',{});exhausted=read(STATE/'exhausted.json',{})
    routing,order=magpie_setting()
    rows=[({'key': a['id'],'account':a},'order') for a in accounts if not a['held'] and not any(
        w['used'] >= 100 for w in quota_entry(a,quotas).get('quota',{}).get('windows',[]))]
    return routing,accounts,rows

def explain(now=None):
    now=now or utcnow()
    logins=[a for a in read(CONFIG/'logins.json',[]) if a.get('agent')=='codex']
    quotas=read(CONFIG/'quotas.json',{});exhausted=read(STATE/'exhausted.json',{})
    _,_,picks=ranked(logins,now=now)
    return {'accounts':[{'id':a['id'],'state':'available' if any(c['key']==a['id'] for c,_ in picks) else 'exhausted'} for a in logins],
            'next':picks[0][0]['key'] if picks else None}

class Router:
    async def backend(self,account):
        aid=account['id']
        if aid in self.children:return self.children[aid]
        home=account_home(account)
        child={'home':home,'account':account}
        self.children[aid]=child
        task=asyncio.create_task(self.listen(aid,child));self.tasks.add(task);task.add_done_callback(self.tasks.discard)
        return child
    async def request(self,aid,method,params):
        ident='internal'
        future=asyncio.get_running_loop().create_future();self.pending[(aid,ident)]=(future,method)
        try: return await future
        except BaseException:
            self.pending.pop((aid,ident),None)
            raise
    async def listen(self,aid,child):
        if True:
            while False:
                msg={}
                method=msg.get('method');params=msg.get('params') or {}
                if method:
                    if True:
                        original,method=pending
                        if True:
                            tid=(msg.get('result',{}).get('thread') or {}).get('id')
    async def handle(self,msg):
        method=msg.get('method');tid=(msg.get('params') or {}).get('threadId')
        accounts=enabled_accounts();by_id={a['id']:a for a in accounts};aid=self.routes['threads'].get(tid)
        if method=='thread/start':
            account=pick(accounts,self.routes.get('current'))
            self.routes=change_routes(lambda r:r.__setitem__('current',account['id']))
            await self.backend(account)
        elif tid:
            account=by_id[aid];await self.backend(account)
        else:
            account=pick(accounts,self.routes.get('current'),metadata=True);await self.backend(account)
def direct_backend_args(args): return args
def pick(accounts): return ranked(accounts)[2][0][0]['account']
`
};
