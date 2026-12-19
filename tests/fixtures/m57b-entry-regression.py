"""Run patched entry code in an isolated program tree; all data is synthetic."""
import asyncio
import json
import os
from pathlib import Path
import sys
import threading
import time

root = Path.cwd()
sys.path[:0] = [str(root/'scripts'), str(root/'adapters/agy')]
mode = sys.argv[1]

if mode == 'codex-newer':
    import start_codex as codex
    home = Path(os.environ['TEST_CODEX_HOME'])
    account = {'user': os.environ['TEST_ACCOUNT'], 'id':'fixture', 'home':str(home)}
    stamp = (codex.utcnow() + codex.datetime.timedelta(days=1)).isoformat()
    original = json.dumps({'tokens':{'refresh_token':'synthetic-newer-grant'},'last_refresh':stamp}).encode()
    home.mkdir(parents=True, exist_ok=True)
    (home/'auth.json').write_bytes(original)
    try: codex.account_home(account)
    except RuntimeError as exc:
        assert str(exc) == 'Codex Home has a newer renewable grant; re-run migration'
    else: raise AssertionError('newer Home grant was overwritten')
    assert (home/'auth.json').read_bytes() == original

elif mode == 'agy-health':
    import magpie_accounts as agy
    dto = json.load(sys.stdin)
    now = time.time()
    router = {'select_and_prepare_account':lambda *a:None, 'prepare_account_gemini_home':lambda a:None,
        'load_router_state':lambda:{}, 'update_router_state':lambda *a:None,
        'model_base_id':lambda m:m, 'pool_for_model':lambda _: 'gemini',
        'account_blocked':lambda a,s:a['disabled'], 'model_is_servable':lambda *a:True,
        'pool_in_cooldown':lambda *a:False,
        '_parse_iso_timestamp':lambda stamp: agy.datetime.datetime.fromisoformat(stamp.replace('Z','+00:00')).timestamp()}
    agy.install(router)
    for pool, display, values in [('gemini','Gemini',[75,55]),('claude','Claude & GPT',[64,43])]:
        name = os.environ['TEST_ACCOUNT']
        windows = next(q['windows'] for q in dto['data'] if q['user']==name)
        account = {'email':name,'disabled':False,'quota_windows':windows}
        summary = [w for w in windows if w['pool']==display]
        assert {w['name'] for w in summary} == {'5 hours','7 days','expired'}
        assert all(w['family'] is None for w in summary)
        health = router['_magpie_health']
        assert health(account,None,now,pool) == min(values)
        for window, expected in zip(('5 hours','7 days'),values):
            assert health(dict(account,quota_windows=[w for w in summary if w['name']==window]),None,now,pool)==expected
        assert health(dict(account,quota_windows=[w for w in summary if w['name']=='expired']),None,now,pool) is None
        spent = next(q for q in dto['data'] if q['user']=='spent@example.test')
        exhausted = dict(account,email=spent['user'],quota_windows=spent['windows'])
        assert router['pool_exhausted'](exhausted,pool,now)
        explain = router.get('_magpie_explain')
        rank = next((c.cell_contents for c in explain.__closure__ if getattr(c.cell_contents,'__name__','')=='rank_pool'),None)
        if rank:
            _,_,picks,skipped = rank([exhausted,account],{},None,now,pool=pool,check_model=False)
            assert skipped[exhausted['email']]=='exhausted' and picks[0][0]['key']==name

elif mode == 'codex-reopen':
    import start_codex as codex
    email=os.environ['TEST_ACCOUNT']; home=Path(os.environ['TEST_CODEX_HOME'])
    tid='thread-fixture'; aid='route-fixture'
    account={'user':email,'id':aid,'home':str(home)}
    events=[]; procs=[]
    class Proc:
        def __init__(self):
            self.returncode=None; self.stdin=self.stdout=self;self.queue=asyncio.Queue()
        def write(self,raw): self.queue.put_nowait(json.loads(raw))
        async def drain(self): pass
        def close(self):
            self.returncode=0; self.queue.put_nowait(None)
        async def wait(self): return self.returncode
        async def readline(self):
            msg=await self.queue.get()
            if msg is None: return b''
            method=msg['method']; ident=msg.get('id'); params=msg.get('params') or {}
            if ident is None: return await self.readline()
            if method in ('thread/resume','turn/start'):
                events.append((method,params['threadId'],len(procs)))
                assert params['threadId']==tid
            if method=='thread/resume' and sum(event[0]=='thread/resume' for event in events)==1:
                reply={'id':ident,'error':{'code':-32600,'message':'no rollout found for thread id '+tid}}
            else:
                reply={'id':ident,'result':{'thread':{'id':tid}} if method=='thread/resume' else {}}
            return json.dumps(reply).encode()+b'\n'
    async def spawn(*args,**kw):
        assert kw['env']['CODEX_HOME']==str(home)
        events.append(('spawn',email))
        proc=Proc();procs.append(proc);return proc
    async def run():
        asyncio.create_subprocess_exec=spawn
        codex.enabled_accounts=lambda:[account,{'user':'other@example.test','id':'other'}]
        codex.official_bin=lambda _: 'synthetic-codex'
        codex.environment=lambda:{}
        codex.client_mcp_environment=lambda:{}
        codex.log_route=lambda *a:None
        def retry(params,error,bound_home,attempt,experimental):
            assert params=={'threadId':tid} and bound_home==home and attempt==0 and error['code']==-32600
            return dict(params)
        codex.retry_resume=retry
        router=codex.Router(['app-server'])
        router.routes={'threads':{tid:aid},'current':aid}
        router.bind=lambda thread,owner: (thread,owner)==(tid,aid) or (_ for _ in ()).throw(AssertionError('changed binding'))
        router.emit=lambda msg:None
        first=await router.backend(account)
        assert 60 < first['syn_expiry']-time.time() < 600
        first['syn_threads'].add(tid)
        try:
            first['syn_active'].add('running')
            raw={'id':1,'method':'turn/start','params':{'threadId':tid}}
            try: await router.handle(raw)
            except RuntimeError as exc: assert 'current turn' in str(exc)
            else: raise AssertionError('restarted active Codex backend')
            first['syn_active'].clear()
            await router.handle(raw)
            child=router.children[aid]
            for _ in range(20):
                if ('turn/start',tid,2) in events: break
                await asyncio.sleep(.01)
            assert events==[('spawn',email),('spawn',email),('thread/resume',tid,2),('thread/resume',tid,2),('turn/start',tid,2)],events
            assert first['proc'].returncode==0 and child['account']['user']==email and tid in child['syn_threads']
            blob=json.loads((home/'auth.json').read_text())['tokens']
            assert blob['access_token']=='synthetic-new-access' and 'refresh_token' not in blob
        finally:
            for c in router.children.values():
                await router._stop_child(c);await c['syn_listener']
    asyncio.run(run())

elif mode == 'agy-reopen':
    import acp_bridge as bridge
    import agy_account_router as router
    import magpie_accounts as accounts
    email = os.environ['TEST_ACCOUNT']
    sid = 'session-fixture'
    home = Path(os.environ['AGY_HOMES_DIR'])/'account'
    router._account_home_dir = lambda _:str(home)
    # Keep file operations real, but bind the fixture's synthetic live-write
    # guard to the temporary home; it is not the installed production tree.
    router._live_write_blocked = lambda p: not Path(p).is_relative_to(home)
    router.load_router_state = lambda:{'session_accounts':{sid:email}}
    router.commit_session_ready = lambda *a,**kw:None
    if os.environ.get('SYN_TEST_SYNTHETIC'):
        for surface in ('antigravity-cli','antigravity-acp'): (home/surface).mkdir(parents=True)
        router._prepare_home = lambda acc,state:router.prepare_account_gemini_home(dict(acc,home=str(home)))
    deadline, _, _ = accounts._syn_agy_borrow(email)
    assert 60 < deadline-time.time() < 300
    b = bridge.Bridge()
    b.active_email=email; b.session_id=sid; b.gemini_home=str(home)
    b._syn_lease_deadline=deadline; b._syn_lease_email=email
    b.open_params={'cwd':str(root),'mcpServers':[],'sessionId':sid}
    b.had_session=True; b.in_turn=False; b.is_probe=True
    b.pending_server_ids=set(); b.waiters={}; b.router_lock=threading.RLock(); b.state_lock=threading.RLock(); b.io_lock=threading.RLock()
    events=[]
    class Proc:
        def poll(self): return None
    b.proc=Proc(); original=b.proc
    def retire():
        events.append(('retire',b.proc is original)); b.proc=None
    def popen(h,block_browser):
        assert h==str(home)
        events.append(('spawn',b.active_email))
        return Proc()
    b._retire_locked=retire; b._popen=popen
    b._start_reader=b._start_stderr=lambda *a:None
    b._adopt_identity=lambda candidate,h,**kw: (candidate==email and h==str(home)) or (_ for _ in ()).throw(AssertionError('swapped account'))
    b._session_account=lambda *a:email
    b._resume_params=lambda:dict(b.open_params)
    b._observe_options=b._reconcile_config=b._replay_config_sync=lambda *a,**kw:None
    b.check_prompt_selection=lambda:None
    b.begin_turn=lambda *a,**kw:events.append(('begin',b.session_id))
    b._write_proc=lambda raw:events.append(('prompt',json.loads(raw)['params']['sessionId']))
    b._refuse_prompt=lambda *a:events.append(('refused',a[-1]))
    if not os.environ.get('SYN_TEST_SYNTHETIC'):
        def observe_error(**kw):
            value=sys.exc_info()[1]
            if value is not None and value.__context__ is not None:
                print(type(value.__context__).__name__,file=sys.stderr)
        bridge.traceback.print_exc=observe_error
    forwarded = []
    b.write_client = lambda msg: forwarded.append(msg)
    b._forward_msg = b.write_client
    def rpc(method,params,**kw):
        if method == 'session/resume':
            for update in ('user_message_chunk','agent_message_chunk','agent_thought_chunk','tool_call','tool_call_update','plan','usage_update'):
                b._handle_line(b.proc,json.dumps({'method':'session/update','params':{'sessionId':sid,'update':{'sessionUpdate':update}}}).encode())
            permission = {'id':42,'method':'session/request_permission','params':{'sessionId':sid}}
            b._handle_line(b.proc,json.dumps(permission).encode())
            assert forwarded == [permission], forwarded
            b.pending_server_ids.discard(42)
        events.append((method,params.get('sessionId')))
        return {'result':{'sessionId':sid}}
    b._sync_call=rpc
    raw=json.dumps({'id':1,'method':'session/prompt','params':{'sessionId':sid}}).encode()
    if os.environ.get('SYN_TEST_SYNTHETIC'):
        # The fallback transport mirrors the native retire/spawn boundary.
        switch=b._switch_to
        def replacement(e,h):
            retire(); b.proc=popen(h,True); switch(e,h)
        b._switch_to=replacement
    bridge.handle_client_line(b,raw)
    assert events==[('retire',True),('spawn',email),('session/resume',sid),('begin',sid),('prompt',sid)], events
    assert b.proc is not original and b.session_id==sid and b.active_email==email
    assert b._syn_lease_deadline>time.time()+300
    cli=json.loads((home/'antigravity-cli/antigravity-oauth-token').read_text())['token']
    acp=json.loads((home/'antigravity-acp/acp_token.json').read_text())
    assert cli['access_token']==acp['token'] and 'refresh_token' not in cli and 'refresh_token' not in acp
    events.clear()
    b._syn_lease_deadline=time.time()+240
    bridge.handle_client_line(b,raw)
    assert events == [('begin',sid),('prompt',sid)], events
    events.clear()
    b._syn_lease_deadline=time.time()+240
    saved=router._syn_prepare_lease
    def unavailable(_): raise RuntimeError('fixture denied')
    router._syn_prepare_lease=unavailable
    bridge.handle_client_line(b,raw)
    assert len(events)==1 and events[0][0]=='refused' and 'original account and session preserved' in events[0][1]
    router._syn_prepare_lease=saved
else:
    raise AssertionError('unexpected regression mode')
print('ok')
