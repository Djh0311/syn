import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";

// Build surgical patches in memory. A missing or ambiguous anchor aborts the
// entire switch before the caller publishes a backup or writes any entry.
const marker = name => ['# >>> SYN_GATEWAY_'+name+'_BEGIN >>>', '# <<< SYN_GATEWAY_'+name+'_END <<<'];

function insert(file, source, anchor, code, name, {before = false, indent = 0} = {}) {
  const index = source.indexOf(anchor);
  if (index < 0 || (index && source[index-1] !== '\n') || source.indexOf(anchor, index+1) >= 0)
    throw Error('Missing or ambiguous patch anchor: '+file+' ('+anchor.split('\n')[0].trim()+')');
  const [begin, end] = marker(name);
  const block = [begin, ...code.trimEnd().split('\n'), end].map(line => line ? ' '.repeat(indent)+line : '').join('\n')+'\n';
  const at = before ? index : index+anchor.length;
  return source.slice(0,at)+block+source.slice(at);
}

// Refuse proxies, redirects (including bearer replies), and reserved ports.
const httpV024 = String.raw`
import urllib.error as _syn_error
import urllib.parse as _syn_parse
import urllib.request as _syn_request

class _SynNoRedirect(_syn_request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None

def _syn_json(route, body=None):
    try:
        url = _syn_parse.urlsplit(os.environ['SYN_GATEWAY_URL'])
        if (url.scheme != 'http' or url.hostname not in ('127.0.0.1', 'localhost', '::1')
                or not url.port or url.port in (3425, 3430, 3446) or url.username is not None
                or url.password is not None or url.path not in ('', '/') or url.query or url.fragment):
            raise ValueError('invalid origin')
        req = _syn_request.Request('http://' + url.netloc + route,
            data=None if body is None else json.dumps(body).encode('utf-8'),
            headers={'Content-Type': 'application/json'} if body is not None else {})
        opener = _syn_request.build_opener(_syn_request.ProxyHandler({}), _SynNoRedirect())
        with opener.open(req, timeout=25) as response:
            raw = response.read(4 * 1024 * 1024 + 1)
            if len(raw) > 4 * 1024 * 1024:
                raise ValueError('oversized response')
            data = json.loads(raw)
            if not isinstance(data, dict):
                raise ValueError('invalid response')
            return data
    except _syn_error.HTTPError as error:
        error.close()
        raise RuntimeError('Syn Gateway request failed (HTTP %d)' % error.code) from None
    except (KeyError, OSError, ValueError, TypeError):
        raise RuntimeError('Syn Gateway unavailable or returned invalid data') from None

def _syn_rows(provider):
    return [a for a in _syn_json('/api/accounts?provider=' + provider).get('accounts', [])
            if isinstance(a, dict) and a.get('provider') == provider and a.get('accountId')]

def _syn_kept():
    try:
        return _syn_json('/v1/magpie/quotas?kept=1').get('data', [])
    except RuntimeError as _syn_err:
        import sys as _syn_sys
        _syn_sys.stderr.write('[syn-gateway] _syn_kept failed: %s\n' % _syn_err)
        return []  # Unknown, never silently use the legacy cache or listener.

def _syn_lease(provider, account, requester):
    lease = _syn_json('/api/leases', {'provider': provider, 'accountId': account,
        'requester': requester, 'ttlSec': 900})
    if (lease.get('provider') != provider or str(lease.get('accountId', '')).lower() != account.lower()
            or lease.get('renewable') is not False or not isinstance(lease.get('access'), str)
            or not lease['access'] or any(k in lease for k in ('refresh', 'refresh_token', 'refreshToken'))):
        raise RuntimeError('Syn Gateway returned an invalid access lease')
    return lease
`;

const agyAccountsV024 = String.raw`
# Cache only in this router process, never in persisted router state.
_syn_agy_grants = {}

def _syn_agy_borrow(email, project=None):
    lease = _syn_lease('antigravity', email, 'managed-agy')
    expiry = lease.get('expiryTimestamp')
    deadline = lease.get('expiresAt')
    if type(expiry) is not int or type(deadline) is not int or min(expiry, deadline / 1000) <= time.time() + 60:
        raise RuntimeError('Syn AGY lease is too close to expiry')
    grant = (min(expiry, deadline / 1000), {
        'access_token': lease['access'], 'refresh_token': '', 'expiry_timestamp': expiry},
        lease.get('project') or project or 'aicode-consumers')
    _syn_agy_grants[email.lower()] = grant
    return grant

def _syn_agy_accounts(include_off, borrow):
    logins = _syn_rows('antigravity')
    quotas = {q['user'].lower(): q for q in _syn_kept() if q.get('provider') == 'antigravity' and q.get('user')}
    records = []
    now = time.time()
    eligible = {a['accountId'].lower() for a in logins if a.get('storage') == 'vault'
                and a.get('renewalOwner') == 'syn-gateway' and a.get('on') is not False
                and not a.get('poolRemoved') and not a.get('held')}
    for email in list(_syn_agy_grants):
        if email not in eligible or _syn_agy_grants[email][0] <= now + 60:
            del _syn_agy_grants[email]
    for login in logins:
        email = login['accountId']; key = email.lower()
        on = login.get('on') is not False and not login.get('poolRemoved')
        disabled = key not in eligible
        if not include_off and disabled:
            continue
        q = quotas.get(key, {})
        token = {'access_token': '', 'refresh_token': '', 'expiry_timestamp': 0}
        project = login.get('project') or 'aicode-consumers'
        if borrow and not disabled:
            try:
                grant = _syn_agy_grants.get(key)
                if grant is None:
                    grant = _syn_agy_borrow(email, project)
                _, token, project = grant
            except RuntimeError as _syn_err:
                import sys as _syn_sys
                _syn_sys.stderr.write('[syn-gateway] _syn_agy_borrow failed (%s): %s\n' % (email, _syn_err))
                disabled = True
        records.append({'email': email, 'disabled': disabled, 'on': on, 'first': login.get('first') is True,
            'token': dict(token), 'project': project,
            '_syn_lease_deadline': grant[0] if borrow and not disabled else 0,
            'quota': {'subscription_tier': q.get('plan') or login.get('plan', ''), 'last_updated': q.get('readAt')},
            'catalog': [{'ID': mid, 'Name': mid} for mid in login.get('models', []) if isinstance(mid, str)],
            'quota_windows': q.get('windows', [])})
    return records
`;

const agyBridgeV024 = String.raw`
    _syn_lease_deadline = 0
    _syn_lease_email = None
    _syn_lease_access = None

    def _syn_reopen_lease(self, sid):
        if not self.active_email or not sid or sid != self.session_id:
            raise MigrationError('Syn AGY lease: no matching bound session')
        if self._syn_lease_email == self.active_email and self._syn_lease_deadline >= time.time() + 300:
            return
        if self.in_turn or self.pending_server_ids or self.waiters:
            raise MigrationError('Syn AGY lease: wait for the current turn to finish')
        email = self.active_email
        try:
            with self.router_lock:
                state = agy_account_router.load_router_state()
                if self._session_account(sid, 'resume', state) != email:
                    raise MigrationError('AGY lease account mismatch')
                acc, home = agy_account_router._syn_prepare_lease(email)
                access = acc['token']['access_token']
                if self._syn_lease_email == email and (access == self._syn_lease_access or acc['_syn_lease_deadline'] <= self._syn_lease_deadline):
                    self._syn_lease_deadline = acc['_syn_lease_deadline']
                    return
                self._adopt_identity(email, home)
            self._switch_to(email, home)
            self._syn_lease_access = access
            self._syn_lease_deadline = acc['_syn_lease_deadline']
            self._syn_lease_email = email
        except Exception:
            raise MigrationError('Syn AGY lease renewal or session/resume failed; original account and session preserved') from None

`;

const agyTokenV024 = String.raw`
def _syn_agy_access(token, expiry):
    return (bool(os.environ.get('SYN_GATEWAY_URL')) and isinstance(token, dict)
            and not token.get('refresh_token') and isinstance(token.get('access_token'), str)
            and bool(token['access_token']) and type(expiry) is int and expiry > time.time() + 60)
`;

// v0.2.5 AGY native self-refresh + loopback prepare-home + K-1 lease fallback (<1800s / ttlSec<=3600) + v0.2.4 rollback safety.
const httpV025 = String.raw`
# SYN_AGY_NATIVE_REFRESH_V025
import urllib.error as _syn_error
import urllib.parse as _syn_parse
import urllib.request as _syn_request

class _SynNoRedirect(_syn_request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None

def _syn_request_raw(route, body=None):
    try:
        url = _syn_parse.urlsplit(os.environ['SYN_GATEWAY_URL'])
        if (url.scheme != 'http' or url.hostname not in ('127.0.0.1', 'localhost', '::1')
                or not url.port or url.port in (3425, 3430, 3446) or url.username is not None
                or url.password is not None or url.path not in ('', '/') or url.query or url.fragment):
            raise ValueError('invalid origin')
        req = _syn_request.Request('http://' + url.netloc + route,
            data=None if body is None else json.dumps(body).encode('utf-8'),
            headers={'Content-Type': 'application/json'} if body is not None else {})
        opener = _syn_request.build_opener(_syn_request.ProxyHandler({}), _SynNoRedirect())
        with opener.open(req, timeout=25) as response:
            raw = response.read(4 * 1024 * 1024 + 1)
            if len(raw) > 4 * 1024 * 1024:
                raise ValueError('oversized response')
            data = json.loads(raw)
            if not isinstance(data, dict):
                raise ValueError('invalid response')
            hdrs = getattr(response, 'headers', None)
            mode_hdr = hdrs.get('X-Syn-Agy-Native-Refresh') if hdrs is not None else None
            return data, mode_hdr
    except _syn_error.HTTPError as error:
        error.close()
        raise RuntimeError('Syn Gateway request failed (HTTP %d)' % error.code) from None
    except (KeyError, OSError, ValueError, TypeError):
        raise RuntimeError('Syn Gateway unavailable or returned invalid data') from None

def _syn_json(route, body=None):
    data, _ = _syn_request_raw(route, body)
    return data

def _syn_rows(provider):
    return [a for a in _syn_json('/api/accounts?provider=' + provider).get('accounts', [])
            if isinstance(a, dict) and a.get('provider') == provider and a.get('accountId')]

def _syn_agy_mode_and_rows():
    data, hdr = _syn_request_raw('/api/accounts?provider=antigravity')
    rows = [a for a in data.get('accounts', [])
            if isinstance(a, dict) and a.get('provider') == 'antigravity' and a.get('accountId')]
    mode = 'native-refresh' if hdr == '1' else ('lease-v025' if hdr == '0' else 'lease-v024')
    return mode, rows

def _syn_kept():
    try:
        return _syn_json('/v1/magpie/quotas?kept=1').get('data', [])
    except RuntimeError as _syn_err:
        import sys as _syn_sys
        _syn_sys.stderr.write('[syn-gateway] _syn_kept failed: %s\n' % _syn_err)
        return []  # Unknown, never silently use the legacy cache or listener.

def _syn_lease(provider, account, requester, ttl_sec=900):
    lease = _syn_json('/api/leases', {'provider': provider, 'accountId': account,
        'requester': requester, 'ttlSec': ttl_sec})
    if (lease.get('provider') != provider or str(lease.get('accountId', '')).lower() != account.lower()
            or lease.get('renewable') is not False or not isinstance(lease.get('access'), str)
            or not lease['access'] or any(k in lease for k in ('refresh', 'refresh_token', 'refreshToken'))):
        raise RuntimeError('Syn Gateway returned an invalid access lease')
    return lease

def _syn_agy_prepare_home(email, home_dir, run_home_dir=None):
    payload = {'provider': 'antigravity', 'accountId': email, 'homeDir': str(home_dir), 'requester': 'managed-agy'}
    if run_home_dir:
        payload['runHomeDir'] = str(run_home_dir)
    res = _syn_json('/api/native/agy/prepare-home', payload)
    if (res.get('ok') is not True or res.get('mode') != 'native-refresh'
            or str(res.get('accountId', '')).lower() != email.lower()
            or any(k in res for k in ('refresh', 'refresh_token', 'refreshToken', 'access', 'access_token', 'accessToken'))):
        raise RuntimeError('Syn Gateway returned an invalid AGY prepare-home response')
    return res

def _syn_agy_sync_access(email, auth_epoch, grant_fp, access_token, expiry_timestamp):
    if not email or not isinstance(auth_epoch, int) or not grant_fp or not access_token or not isinstance(expiry_timestamp, int):
        return False
    try:
        res = _syn_json('/api/native/agy/sync-access', {
            'provider': 'antigravity', 'accountId': email, 'authEpoch': auth_epoch,
            'grantFingerprint': grant_fp, 'access': access_token, 'expiryTimestamp': expiry_timestamp})
        return bool(res.get('ok'))
    except RuntimeError as _syn_err:
        import sys as _syn_sys
        _syn_sys.stderr.write('[syn-gateway] _syn_agy_sync_access failed: %s\n' % _syn_err)
        return False
`;

const agyAccountsV025 = String.raw`
# Cache only in this router process, never in persisted router state.
_syn_agy_grants = {}

def _syn_agy_borrow(email, project=None, ttl_sec=900):
    lease = _syn_lease('antigravity', email, 'managed-agy', ttl_sec=ttl_sec)
    expiry = lease.get('expiryTimestamp')
    deadline = lease.get('expiresAt')
    if type(expiry) is not int or type(deadline) is not int or min(expiry, deadline / 1000) <= time.time() + 60:
        raise RuntimeError('Syn AGY lease is too close to expiry')
    grant = (min(expiry, deadline / 1000), {
        'access_token': lease['access'], 'refresh_token': '', 'expiry_timestamp': expiry},
        lease.get('project') or project or 'aicode-consumers')
    _syn_agy_grants[email.lower()] = grant
    return grant

def _syn_agy_accounts(include_off, borrow):
    mode, logins = _syn_agy_mode_and_rows()
    quotas = {q['user'].lower(): q for q in _syn_kept() if q.get('provider') == 'antigravity' and q.get('user')}
    records = []
    now = time.time()
    eligible = {a['accountId'].lower() for a in logins if a.get('storage') == 'vault'
                and a.get('renewalOwner') == 'syn-gateway' and a.get('on') is not False
                and not a.get('poolRemoved') and not a.get('held') and not a.get('needsReauth')}
    for email in list(_syn_agy_grants):
        if email not in eligible or _syn_agy_grants[email][0] <= now + 60:
            del _syn_agy_grants[email]
    ttl_sec = 3600 if mode == 'lease-v025' else 900
    for login in logins:
        email = login['accountId']; key = email.lower()
        on = login.get('on') is not False and not login.get('poolRemoved')
        disabled = key not in eligible
        if not include_off and disabled:
            continue
        q = quotas.get(key, {})
        token = {'access_token': '', 'refresh_token': '', 'expiry_timestamp': 0}
        project = login.get('project') or 'aicode-consumers'
        deadline = 0
        if mode != 'native-refresh' and borrow and not disabled:
            try:
                grant = _syn_agy_grants.get(key)
                if grant is None:
                    grant = _syn_agy_borrow(email, project, ttl_sec=ttl_sec)
                deadline, token, project = grant
            except RuntimeError as _syn_err:
                import sys as _syn_sys
                _syn_sys.stderr.write('[syn-gateway] _syn_agy_borrow failed (%s): %s\n' % (email, _syn_err))
                disabled = True
        records.append({'email': email, 'disabled': disabled, 'on': on, 'first': login.get('first') is True,
            'token': dict(token), 'project': project,
            '_syn_mode': mode,
            '_syn_lease_deadline': deadline if mode != 'native-refresh' and borrow and not disabled else 0,
            'quota': {'subscription_tier': q.get('plan') or login.get('plan', ''), 'last_updated': q.get('readAt')},
            'catalog': [{'ID': mid, 'Name': mid} for mid in login.get('models', []) if isinstance(mid, str)],
            'quota_windows': q.get('windows', [])})
    return records
`;

const agyBridgeV025 = String.raw`
    # SYN_AGY_NATIVE_REFRESH_V025
    _syn_agy_mode = None
    _syn_lease_deadline = 0
    _syn_lease_email = None
    _syn_lease_access = None

    def _syn_reopen_lease(self, sid):
        if self._syn_agy_mode == 'native-refresh':
            return
        if not self.active_email or not sid or sid != self.session_id:
            raise MigrationError('Syn AGY lease: no matching bound session')
        if self._syn_lease_email == self.active_email and self._syn_lease_deadline >= time.time() + 1800:
            return
        if self.in_turn or self.pending_server_ids or self.waiters:
            raise MigrationError('Syn AGY lease: wait for the current turn to finish')
        email = self.active_email
        try:
            with self.router_lock:
                state = agy_account_router.load_router_state()
                if self._session_account(sid, 'resume', state) != email:
                    raise MigrationError('AGY lease account mismatch')
                acc, home = agy_account_router._syn_prepare_lease(email)
                if acc.get('_syn_mode') == 'native-refresh':
                    self._syn_agy_mode = 'native-refresh'
                    self._syn_lease_deadline = 0
                    return
                access = acc['token']['access_token']
                if self._syn_lease_email == email and (access == self._syn_lease_access or acc['_syn_lease_deadline'] <= self._syn_lease_deadline):
                    self._syn_lease_deadline = acc['_syn_lease_deadline']
                    return
                self._adopt_identity(email, home)
            self._switch_to(email, home)
            self._syn_lease_access = access
            self._syn_lease_deadline = acc['_syn_lease_deadline']
            self._syn_lease_email = email
        except Exception:
            raise MigrationError('Syn AGY lease renewal or session/resume failed; original account and session preserved') from None

`;

const agyTokenV025 = String.raw`
# SYN_AGY_NATIVE_REFRESH_V025
def _syn_agy_native_sign_in(token, expiry):
    return (bool(os.environ.get('SYN_GATEWAY_URL')) and isinstance(token, dict)
            and isinstance(token.get('refresh_token'), str) and bool(token['refresh_token'])
            and isinstance(token.get('access_token'), str) and type(expiry) is int)

def _syn_agy_access(token, expiry):
    return (bool(os.environ.get('SYN_GATEWAY_URL')) and isinstance(token, dict)
            and not token.get('refresh_token') and isinstance(token.get('access_token'), str)
            and bool(token['access_token']) and type(expiry) is int and expiry > time.time() + 60)
`;

const codex = String.raw`
def _syn_codex_payload():
    payload = _syn_json('/api/accounts?provider=codex')
    rows = [a for a in payload.get('accounts', [])
            if isinstance(a, dict) and a.get('provider') == 'codex' and a.get('accountId')]
    rec = [str(u).lower() for u in payload.get('recommendedOrder', []) if isinstance(u, str) and u.strip()]
    return rows, rec

def _syn_codex_accounts():
    rows, rec = _syn_codex_payload()
    rank = {u: idx for idx, u in enumerate(rec)}
    if rank:
        rows = sorted(rows, key=lambda a: rank.get(str(a['accountId']).lower(), len(rank)))
    accounts = []
    ids = set()
    for a in rows:
        user = a['accountId']
        managed = a.get('storage') == 'vault' and a.get('renewalOwner') == 'syn-gateway'
        aid = a.get('routingId') or user.lower()
        on = managed and a.get('on') is not False and not a.get('poolRemoved')
        if on and aid in ids:
            raise RuntimeError('Ambiguous Syn Codex routing identity')
        if on:
            ids.add(aid)
        accounts.append({'agent': 'codex', 'id': aid, 'user': user, 'on': on, 'lapsed': False,
                         'held': bool(a.get('held')), 'first': a.get('first') is True,
                         'plan': a.get('plan'), 'home': a.get('routingHome') if managed else None,
                         '_syn_rank': rank.get(user.lower(), len(rank)) if rank else None})
    return accounts

def _syn_codex_pick_new_thread(accounts, current=None):
    usable = [a for a in accounts if a.get('on') and not a.get('held')]
    ranked_usable = [a for a in usable if a.get('_syn_rank') is not None]
    if ranked_usable:
        quotas = _syn_codex_quotas()
        non_exhausted = [
            a for a in sorted(ranked_usable, key=lambda x: x['_syn_rank'])
            if not any(
                (w.get('used') is not None and w['used'] >= 100)
                for w in quota_entry(a, quotas).get('quota', {}).get('windows', [])
            )
        ]
        if non_exhausted:
            return non_exhausted[0]
    return pick(accounts, current)

def _syn_codex_quotas():
    return {'codex/' + q['user'].lower(): {'at': q.get('readAt') or q.get('asOf'), 'quota': q}
            for q in _syn_kept() if q.get('provider') == 'codex' and q.get('user')}

def _syn_codex_home(account, lease=None):
    import tempfile
    lease = _syn_codex_borrow(account) if lease is None else lease
    if not all(isinstance(lease.get(k), str) and lease[k] for k in ('idToken', 'chatgptAccountId')):
        raise RuntimeError('Syn Codex lease is missing account claims')
    refreshed = parse_time(lease.get('lastRefresh'))
    # Give the lease copy an older stamp than the source grant. On rollback the
    # original launcher can reseed this same home with renewable auth even if
    # there has been no intervening OAuth rotation.
    last_refresh = (refreshed - datetime.timedelta(seconds=1)).isoformat() if refreshed else "1970-01-01T00:00:00+00:00"
    home = Path(account['home']) if account.get('home') else STATE/'homes'/hashlib.sha256(account['id'].encode()).hexdigest()[:16]
    if not home.is_absolute() or home.resolve() != home:
        raise RuntimeError('Invalid managed Codex home')
    home.mkdir(parents=True, exist_ok=True, mode=0o700)
    existing = read(home/'auth.json', {})
    old_tokens = existing.get('tokens') if isinstance(existing, dict) else None
    if isinstance(old_tokens, dict) and old_tokens.get('refresh_token'):
        old_stamp = parse_time(existing.get('last_refresh'))
        # Node's Date.toISOString() truncates microsecond timestamps to milliseconds,
        # so allow up to 1 ms of sub-millisecond rounding before rejecting as newer.
        if old_stamp and (refreshed is None or (old_stamp - refreshed) > datetime.timedelta(milliseconds=1)):
            raise RuntimeError('Codex Home has a newer renewable grant; re-run migration')
    # Codex 0.172+ requires auth_mode="chatgpt" and a string refresh_token field
    # to deserialize ChatGPT file auth; keep refresh_token empty so the child can
    # never rotate credentials independently of Syn Gateway.
    blob = {'OPENAI_API_KEY': None, 'auth_mode': 'chatgpt', 'tokens': {'access_token': lease['access'],
            'id_token': lease['idToken'], 'account_id': lease['chatgptAccountId'], 'refresh_token': ''}, 'last_refresh': last_refresh}
    # Private from creation (not chmod after writing); rename replaces only auth.json.
    with tempfile.NamedTemporaryFile(mode='w', encoding='utf-8', dir=home, prefix='.syn-auth-', delete=False) as temp:
        try:
            json.dump(blob, temp)
            temp.flush()
            temp.close()
            os.replace(temp.name, home/'auth.json')
        finally:
            if os.path.exists(temp.name):
                os.unlink(temp.name)
    if os.environ.get('SYN_CODEX_SKIP_GLOBAL_AGENTS_MD') == '1':
        import shutil as _syn_shutil, stat as _syn_stat
        iso = home.parent / (home.name + '.syn-no-global-agents')
        if iso.is_symlink():
            raise RuntimeError('Invalid isolated Codex home: symlink not allowed')
        iso.mkdir(parents=True, exist_ok=True, mode=0o700)
        if iso.resolve() == home.resolve():
            raise RuntimeError('Invalid isolated Codex home: resolves to account home')
        for existing_entry in list(iso.iterdir()):
            if existing_entry.name.lower() in ('agents.md', 'agents.override.md'):
                if existing_entry.is_dir() and not existing_entry.is_symlink():
                    _syn_shutil.rmtree(existing_entry)
                else:
                    existing_entry.unlink()
        for entry in home.iterdir():
            if entry.name.lower() in ('agents.md', 'agents.override.md') or entry.name.startswith('.syn-auth-'):
                continue
            dst = iso / entry.name
            if dst.exists() or dst.is_symlink():
                if dst.is_symlink() and os.readlink(dst) == str(entry):
                    continue
                if dst.is_dir() and not dst.is_symlink():
                    continue
                dst.unlink()
            os.symlink(str(entry), str(dst))
        managed_file = os.environ.get('SYN_CODEX_MANAGED_GLOBAL_RULES_FILE', '').strip()
        if managed_file:
            mp = Path(managed_file)
            try:
                mst = os.lstat(mp)
            except OSError:
                mst = None
            if mst is not None and not _syn_stat.S_ISLNK(mst.st_mode) and _syn_stat.S_ISREG(mst.st_mode):
                raw_bytes = None
                try:
                    fd = os.open(mp, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0))
                    try:
                        rf = os.fdopen(fd, 'rb')
                    except Exception:
                        os.close(fd)
                        raise
                    with rf:
                        raw_bytes = rf.read()
                except OSError:
                    raw_bytes = None
                if (
                    raw_bytes is not None
                    and b'<!-- SYN-GLOBAL-RULES:BEGIN -->' in raw_bytes
                    and b'<!-- SYN-GLOBAL-RULES:END -->' in raw_bytes
                    and raw_bytes.find(b'<!-- SYN-GLOBAL-RULES:BEGIN -->') < raw_bytes.find(b'<!-- SYN-GLOBAL-RULES:END -->')
                ):
                    target_agents = iso / 'AGENTS.md'
                    if target_agents.exists() or target_agents.is_symlink():
                        if target_agents.is_dir() and not target_agents.is_symlink():
                            _syn_shutil.rmtree(target_agents)
                        else:
                            target_agents.unlink()
                    with tempfile.NamedTemporaryFile(mode='wb', dir=iso, prefix='.syn-agents-', delete=False) as tf:
                        try:
                            tf.write(raw_bytes)
                            tf.flush()
                            tf.close()
                            os.chmod(tf.name, 0o600)
                            os.replace(tf.name, target_agents)
                        finally:
                            if os.path.exists(tf.name):
                                os.unlink(tf.name)
        return iso
    return home

def _syn_codex_borrow(account):
    import time
    lease = _syn_lease('codex', account['user'], 'managed-codex')
    expiry = lease.get('expiryTimestamp')
    if type(expiry) is not int or expiry <= time.time() + 60:
        raise RuntimeError('Syn Codex lease is missing a usable access expiry')
    return lease


def _syn_codex_due(child):
    import time
    return child.get('syn_expiry', 0) < time.time() + 600
`;

const codexRouter = String.raw`
    async def _syn_resume_thread(self, aid, child, tid):
        if tid in child['syn_threads']:
            return
        result = await self.request(aid, 'thread/resume', {'threadId': tid})
        if not isinstance(result, dict) or (result.get('thread') or {}).get('id') != tid:
            raise RuntimeError('Syn Codex did not resume the bound thread')
        child['syn_threads'].add(tid)

    async def _syn_reuse(self, account, method):
        aid = account['id']
        child = self.children.get(aid)
        if child is None or (child['proc'].returncode is None and not _syn_codex_due(child)):
            return await self.backend(account)
        if (child.get('syn_active') or any(owner == aid for owner, _ in self.pending)
                or any(owner == aid for owner, _ in self.server_requests.values())):
            if method in ('turn/start', 'thread/start'):
                raise RuntimeError('Syn Codex lease: wait for the current turn to finish')
            return child  # Never interrupt pending work, even if access has expired.
        lease = await asyncio.to_thread(_syn_codex_borrow, account)
        await self._stop_child(child)
        await child['syn_listener']  # Drain EOF before publishing a replacement for this id.
        self.children.pop(aid, None)
        return await self.backend(account, syn_lease=lease)
`;

export function patchNativePythonV024(file, source) {
  const name = 'AGY';
  const add = (anchor, code, options) => { source = insert(file, source, anchor, code, name, options); };
  if (file === 'scripts/start_agy.py') {
    const envAnchor = source.includes('    env.update(client_mcp_environment())\n')
      ? '    env.update(client_mcp_environment())\n'
      : '    env=environment()\n    env.update(client_mcp_environment())\n';
    add(envAnchor, [
      "for _syn_k in ('SYN_GATEWAY_URL', 'SYN_SELECTOR_OVERRIDES', 'SYN_GATEWAY_BACKEND', 'SYN_V2_DATA_DIR'):",
      "    if os.environ.get(_syn_k):",
      "        env[_syn_k] = os.environ[_syn_k]",
    ].join("\n"), {indent:4});
  } else if (file === 'adapters/agy/magpie_accounts.py') {
    add('def _kept_quotas(config):\n', httpV024+agyAccountsV024+'\n\n', {before:true});
    add("    paths=read(Path(__file__).resolve().parents[2]/'platform.json',{}).get('paths',{})\n", "if os.environ.get('SYN_GATEWAY_URL'):\n    return _syn_kept()", {before:true,indent:4});
    add('    def accounts(include_off=False,remember=True):\n', String.raw`
if os.environ.get('SYN_GATEWAY_URL'):
    records = _syn_agy_accounts(include_off, borrow=remember)
    if remember:
        def keep(state):
            for a in records:
                if a['catalog']:
                    state.setdefault('account_models', {})[a['email']] = {
                        'models': [m['ID'] for m in a['catalog']], 'at': time.time()}
        router['update_router_state'](keep)
    return records`.trimStart(), {indent:8});
    add("        for a in accounts() for m in a.get('catalog',[])]\n", String.raw`
if os.environ.get('SYN_GATEWAY_URL'):
    router['_magpie_catalog'] = lambda: [
        {'modelId': m['ID'], 'name': m.get('Name') or m['ID']}
        for a in _syn_agy_accounts(False, borrow=False) for m in a['catalog']]
`.trimStart(), {indent:4});
  } else if (file === 'adapters/agy/agy_account_router.py') {
    add('def _cli_sign_in(home: str, email: str) -> dict:\n', agyTokenV024+'\n\n', {before:true});
    add('    token = blob.get("token")\n', String.raw`
if os.environ.get('SYN_GATEWAY_URL'):
    return blob if (str(blob.get('id_token_email') or '').strip().lower() == email.strip().lower()
                    and blob.get('auth_method') == 'consumer'
                    and _syn_agy_access(token, _token_expiry_timestamp(token.get('expiry')) if isinstance(token, dict) else None)) else {}
`.trimStart(), {indent:4});
    add('        existing = _cli_sign_in(home, acc["email"])\n', String.raw`
if os.environ.get('SYN_GATEWAY_URL'):
    token = acc.get('token')
    expiry = token.get('expiry_timestamp') if isinstance(token, dict) else None
    if not _syn_agy_access(token, expiry):
        raise RuntimeError('No valid Syn AGY access lease')
    if existing:
        old = existing['token']
        old_expiry = _token_expiry_timestamp(old['expiry']) or 0
        if old_expiry > expiry or (old_expiry == expiry and old['access_token'] == token['access_token']):
            return
    blob = _format_cli_token_blob(dict(acc, token=dict(token, refresh_token='')), include_email=True)
    blob['token'].pop('refresh_token', None)
    _atomic_write_json(target, blob, mode=0o600)
    return
`.trimStart(), {indent:8});
    add('    tok = dict(acc.get("token") or {})\n    now = int(time.time())\n', String.raw`
if os.environ.get('SYN_GATEWAY_URL'):
    if not _syn_agy_access(tok, tok.get('expiry_timestamp')):
        raise RuntimeError('No valid Syn AGY access lease')
    return dict(acc, token=tok)
`.trimStart(), {indent:4});
    add('    cockpit_rt = ((acc.get("token") or {}).get("refresh_token")) or ""\n', "if os.environ.get('SYN_GATEWAY_URL'):\n    return None", {indent:4});
    add('    _atomic_write_json(acp_token_path, _format_acp_token_blob(acc), mode=0o600)\n', String.raw`
if os.environ.get('SYN_GATEWAY_URL'):
    _seed_cli_sign_in(home_dir, acc)
    tok = acc['token']
    expiry = datetime.datetime.fromtimestamp(tok['expiry_timestamp'], datetime.timezone.utc)
    _atomic_write_json(acp_token_path, {'token': tok['access_token'], 'expiry': expiry.strftime('%Y-%m-%dT%H:%M:%SZ'),
        'project_id': acc.get('project') or 'aicode-consumers'}, mode=0o600)
    return home_dir
`.trimStart(), {before:true,indent:4});
    add('def prepare_failover_account(\n', String.raw`
def _syn_prepare_lease(email):
    from magpie_accounts import _syn_agy_accounts, _syn_agy_borrow
    state = load_router_state()
    account = next((a for a in _syn_agy_accounts(False, borrow=False) if a['email'] == email), None)
    if account is None or account_blocked(account, state):
        raise RuntimeError('Syn AGY bound account is unavailable')
    deadline, token, project = _syn_agy_borrow(email, account.get('project'))
    account.update(token=dict(token), project=project, _syn_lease_deadline=deadline)
    return account, _prepare_home(account, state)

`.trimStart()+'\n', {before:true});
  } else if (file === 'adapters/agy/acp_bridge.py') {
    add('    def ensure_backend(self, model: str, session_id, purpose: str, req_id, prompt_sid=None) -> bool:\n', agyBridgeV024+'\n', {before:true});
    add('                self._adopt_identity(acc.get("email"), home)\n', "if os.environ.get('SYN_GATEWAY_URL'):\n    self._syn_lease_deadline = acc['_syn_lease_deadline']\n    self._syn_lease_email = acc['email']\n    self._syn_lease_access = acc['token']['access_token']", {indent:16});
    add('                bridge.begin_turn(req_id, raw_line, allow_failover=False)\n',
        "if os.environ.get('SYN_GATEWAY_URL'):\n    bridge._syn_reopen_lease(prompt_sid)", {before:true,indent:16});
    add('        if self._migration_email:\n', String.raw`
if self._migration_email and mid is None and msg.get('method') == 'session/update':
    params = msg.get('params') or {}
    if params.get('sessionId') == self.session_id and (params.get('update') or {}).get('sessionUpdate') not in (
            'available_commands_update', 'current_mode_update', 'config_option_update', 'session_info_update'):
        return
`.trimStart(), {before:true, indent:8});
  } else throw Error('Unknown v0.2.4 AGY patch: '+file);
  return source;
}

const V0325_ACP_BRIDGE_MARKERS = [
  "SYN_AGY_SYNC_ERR_DETAIL_V0325",
  "SYN_AGY_REPLAY_SYNC_V0325",
  "SYN_AGY_REWRITE_REPLAY_V0325",
  "SYN_AGY_RECONCILE_EMPTY_V0325",
  "SYN_AGY_RESUME_SPLIT_V0325",
];

function countExact(text, needle) {
  let count = 0;
  let pos = 0;
  while ((pos = text.indexOf(needle, pos)) !== -1) {
    count++;
    pos += needle.length;
  }
  return count;
}

function hasV0325BridgeCapability(source) {
  return (
    source.includes("def _replay_config_sync(") ||
    source.includes("def _reconcile_config(") ||
    source.includes("def _rewrite_and_write(") ||
    source.includes("def _sync_call(") ||
    source.includes("get_session_thinking(") ||
    V0325_ACP_BRIDGE_MARKERS.some((m) => source.includes(m))
  );
}

const agyConfigHelpersV0325 = String.raw`
# SYN_AGY_CONFIG_HELPERS_V0325
def _syn_normalize_config_map(self, mapping):
    out = dict(mapping or {})
    model_val = out.get("model")
    if isinstance(model_val, str) and model_val:
        base, effort = self._split_model(model_val)
        out["model"] = base
        if effort and not out.get("thinking_level"):
            out["thinking_level"] = effort
    return out

def _syn_apply_config_reply(self, reply, target_values, cid, send_val, remember=False):
    res = reply.get("result") if isinstance(reply, dict) and isinstance(reply.get("result"), dict) else {}
    before = dict(target_values) if remember else None
    self._observe_options(res)
    self._reconcile_config(res, target_values, (cid, send_val))
    if (
        isinstance(reply, dict)
        and "error" not in reply
        and not res.get("configOptions")
        and not ((res.get("models") or {}).get("currentModelId"))
    ):
        if cid == "model" and isinstance(send_val, str) and send_val:
            _base, _effort = self._split_model(send_val)
            target_values["model"] = _base
            if _effort and not target_values.get("thinking_level"):
                target_values["thinking_level"] = _effort
        elif cid and send_val is not None:
            target_values[cid] = send_val
    if remember and before is not None and hasattr(self, "remember_config"):
        for _k, _v in target_values.items():
            if before.get(_k) != _v:
                self.remember_config(_k, _v)
    return res

def _syn_verify_joint_selection(self, values, expected_model=None, expected_thinking=None):
    exp_m = expected_model
    exp_t = expected_thinking
    if isinstance(exp_m, str) and exp_m:
        exp_m, split_t = self._split_model(exp_m)
        if split_t and not exp_t:
            exp_t = split_t
    if exp_m:
        self._require_selection(values, "model", exp_m)
    if exp_t and self.thinking_supported:
        self._require_selection(values, "thinking_level", exp_t)

def _syn_set_transient_config_error(self, cid, value, err_text):
    if cid not in ("model", "thinking_level"):
        return
    store = getattr(self, "_syn_transient_config_errors", None)
    if not isinstance(store, dict):
        store = {}
        setattr(self, "_syn_transient_config_errors", store)
    store[cid] = (value, str(err_text))

def _syn_clear_transient_config_error(self, cid):
    store = getattr(self, "_syn_transient_config_errors", None)
    if isinstance(store, dict):
        store.pop(cid, None)

def _syn_is_selection_unsupported(self, exc, cid, value):
    exc_text = str(exc)
    exc_lower = exc_text.lower()
    check_lower = exc_lower
    if exc_lower.startswith("rpc error (") and "): " in exc_lower:
        check_lower = exc_lower.split("): ", 1)[1]
    elif exc_lower.startswith("rpc error"):
        return False
    for token in (
        "backend",
        "not available",
        "unavailable",
        "timeout",
        "eof",
        "rpc",
        "connection",
        "process",
        "transport",
        "broken pipe",
        "closed",
        "disconnected",
        "not ready",
        "busy",
        "overloaded",
        "rate limit",
        "quota",
    ):
        if token in check_lower:
            return False
    avail_bases = {
        self._split_model(m.get("modelId"))[0]
        for m in (self.available_models or [])
        if isinstance(m, dict) and isinstance(m.get("modelId"), str) and m.get("modelId")
    }
    target_base = self._split_model(value)[0] if cid == "model" else None
    if cid != "model":
        return False
    if avail_bases and target_base in avail_bases:
        return False
    if "AGY 未确认所选" in exc_text:
        return bool(avail_bases and target_base not in avail_bases)
    return any(
        marker in check_lower
        for marker in ("model not supported", "unsupported model", "invalid model", "unknown model id")
    )

def _syn_handle_explicit_config_error(self, msg, msg_id, req_cid, req_val):
    effort = self.model_effort_reqs.pop(msg_id, None) if hasattr(self, "model_effort_reqs") else None
    if req_cid == "model" and isinstance(req_val, str) and req_val:
        _base, _split_effort = self._split_model(req_val)
        req_val = _base
        if _split_effort and not effort:
            effort = _split_effort
    err = msg.get("error")
    if isinstance(err, dict):
        raw_msg = err.get("message")
        err_text = (
            raw_msg.strip()
            if isinstance(raw_msg, str) and raw_msg.strip()
            else ("rpc error (session/set_config_option, code %s)" % err.get("code"))
        )
    else:
        err_text = str(err)
    if req_cid in ("model", "thinking_level") and self._syn_is_selection_unsupported(err_text, req_cid, req_val):
        self.selection_errors[req_cid] = req_val
        self._syn_clear_transient_config_error(req_cid)
    else:
        if req_cid in ("model", "thinking_level"):
            self.selection_errors.pop(req_cid, None)
            self._syn_set_transient_config_error(req_cid, req_val, err_text)
        if req_cid == "model" and effort:
            self.selection_errors.pop("thinking_level", None)
            self._syn_set_transient_config_error("thinking_level", effort, err_text)
    return msg

def _syn_check_prompt_selection(self):
    if self.is_probe:
        return
    if self.set_config_reqs:
        raise MigrationError('AGY 选模尚未确认；请稍后重试，或请切回该账号支持的模型或新建会话。')
    _syn_norm = self._syn_normalize_config_map(self.desired_config)
    self.desired_config.clear()
    self.desired_config.update(_syn_norm)
    _syn_trans = getattr(self, "_syn_transient_config_errors", None)
    for cid, wanted in list(self.desired_config.items()):
        if cid == 'thinking_level' and not self.thinking_supported:
            continue
        if cid in self.selection_errors and self.selection_errors.get(cid) == wanted:
            raise MigrationError(self._selection_error(cid, wanted))
        try:
            self._require_selection(self.config_values, cid, wanted)
            self._syn_clear_transient_config_error(cid)
        except MigrationError as exc:
            _t_entry = _syn_trans.get(cid) if isinstance(_syn_trans, dict) else None
            if _t_entry and _t_entry[0] == wanted:
                raise MigrationError(_t_entry[1])
            if self.active_email and self._syn_is_selection_unsupported(exc, cid, wanted):
                raise MigrationError(self._selection_error(cid, wanted))
            raise

def _syn_handle_explicit_config_reply(self, msg, msg_id, req_cid, req_val, proc):
    effort = self.model_effort_reqs.pop(msg_id, None) if hasattr(self, "model_effort_reqs") else None
    if req_cid == "model" and isinstance(req_val, str) and req_val:
        _base, _split_effort = self._split_model(req_val)
        req_val = _base
        if _split_effort and not effort:
            effort = _split_effort
        self.desired_config["model"] = _base
        if effort and not self.desired_config.get("thinking_level"):
            self.desired_config["thinking_level"] = effort
    self._syn_apply_config_reply(msg, self.config_values, req_cid, req_val, remember=True)
    if req_cid in ("model", "thinking_level"):
        _syn_err_cid, _syn_err_val = req_cid, req_val
        try:
            self._require_selection(self.config_values, req_cid, req_val)
            self._syn_clear_transient_config_error(req_cid)
            if req_cid == "model" and effort and self.thinking_supported:
                if self.config_values.get("thinking_level") != effort:
                    _syn_err_cid, _syn_err_val = "thinking_level", effort
                    reply = self._sync_call(
                        "session/set_config_option",
                        self._config_params("thinking_level", effort),
                        proc=proc,
                    )
                    _syn_t_res = self._syn_apply_config_reply(
                        reply, self.config_values, "thinking_level", effort, remember=True
                    )
                    if _syn_t_res:
                        msg["result"] = _syn_t_res
                self.selection_errors.pop("thinking_level", None)
                self._syn_clear_transient_config_error("thinking_level")
            _syn_err_cid, _syn_err_val = req_cid, req_val
            exp_model = req_val if req_cid == "model" else self.desired_config.get("model")
            exp_thinking = (
                effort
                if req_cid == "model"
                else (req_val if req_cid == "thinking_level" else self.desired_config.get("thinking_level"))
            )
            self._syn_verify_joint_selection(self.config_values, exp_model, exp_thinking)
            self.selection_errors.pop(req_cid, None)
            self._syn_clear_transient_config_error(req_cid)
            if req_cid == "model" and effort:
                self.selection_errors.pop("thinking_level", None)
                self._syn_clear_transient_config_error("thinking_level")
        except MigrationError as exc:
            if self._syn_is_selection_unsupported(exc, _syn_err_cid, _syn_err_val):
                self.selection_errors[_syn_err_cid] = _syn_err_val
                self._syn_clear_transient_config_error(_syn_err_cid)
                err_msg = self._selection_error(_syn_err_cid, _syn_err_val)
            else:
                self.selection_errors.pop(_syn_err_cid, None)
                err_msg = str(exc)
                self._syn_set_transient_config_error(_syn_err_cid, _syn_err_val, err_msg)
            msg = {"jsonrpc": "2.0", "id": msg_id, "error": {"code": -32001, "message": err_msg}}
    return msg
`.trimStart();

export function patchNativePython(file, source, options = {}) {
  const requirePopenAnchor = options.requirePopenAnchor === true;
  const includeNoHold = options.includeNoHold !== false;
  const includeV0325 = options.includeV0325 !== false;
  const name = file.startsWith('scripts/start_codex') ? 'CODEX' : 'AGY';
  const add = (anchor, code, opts) => { source = insert(file, source, anchor, code, name, opts); };
  const replace = (old, next) => {
    if (!source.includes(old) || source.indexOf(old) !== source.lastIndexOf(old)) throw Error('Missing or ambiguous patch anchor: '+file+' ('+old.trim()+')');
    source = source.replace(old, () => next);
  };
  if (file === 'scripts/start_agy.py') {
    // runtime.environment() deliberately allowlists child variables.
    if (!source.includes('SYN_ACP_NO_HOLD_END_TURN')) {
      add('    env.update(client_mcp_environment())\n', [
        "# SYN_AGY_NATIVE_REFRESH_V025",
        "for _syn_k in ('SYN_GATEWAY_URL', 'SYN_SELECTOR_OVERRIDES', 'SYN_GATEWAY_BACKEND', 'SYN_V2_DATA_DIR'):",
        "    if os.environ.get(_syn_k):",
        "        env[_syn_k] = os.environ[_syn_k]",
        "for _syn_k in ('SYN_ACP_NO_HOLD_END_TURN',):",
        "    if os.environ.get(_syn_k):",
        "        env[_syn_k] = os.environ[_syn_k]",
      ].join("\n"), {indent:4});
    }
  } else if (file === 'adapters/agy/magpie_accounts.py') {
    add('def _kept_quotas(config):\n', httpV025+agyAccountsV025+'\n\n', {before:true});
    add("    paths=read(Path(__file__).resolve().parents[2]/'platform.json',{}).get('paths',{})\n", "if os.environ.get('SYN_GATEWAY_URL'):\n    return _syn_kept()", {before:true,indent:4});
    add('    def accounts(include_off=False,remember=True):\n', String.raw`
if os.environ.get('SYN_GATEWAY_URL'):
    records = _syn_agy_accounts(include_off, borrow=remember)
    if remember:
        def keep(state):
            for a in records:
                if a['catalog']:
                    state.setdefault('account_models', {})[a['email']] = {
                        'models': [m['ID'] for m in a['catalog']], 'at': time.time()}
        router['update_router_state'](keep)
    return records`.trimStart(), {indent:8});
    add("        for a in accounts() for m in a.get('catalog',[])]\n", String.raw`
if os.environ.get('SYN_GATEWAY_URL'):
    router['_magpie_catalog'] = lambda: [
        {'modelId': m['ID'], 'name': m.get('Name') or m['ID']}
        for a in _syn_agy_accounts(False, borrow=False) for m in a['catalog']]
`.trimStart(), {indent:4});
  } else if (file === 'adapters/agy/agy_account_router.py') {
    add('def _cli_sign_in(home: str, email: str) -> dict:\n', agyTokenV025+'\n\n', {before:true});
    add('    token = blob.get("token")\n', String.raw`
if os.environ.get('SYN_GATEWAY_URL'):
    expiry = _token_expiry_timestamp(token.get('expiry')) if isinstance(token, dict) else None
    return blob if (str(blob.get('id_token_email') or '').strip().lower() == email.strip().lower()
                    and blob.get('auth_method') == 'consumer'
                    and (_syn_agy_native_sign_in(token, expiry) or _syn_agy_access(token, expiry))) else {}
`.trimStart(), {indent:4});
    add('        existing = _cli_sign_in(home, acc["email"])\n', String.raw`
if os.environ.get('SYN_GATEWAY_URL'):
    if acc.get('_syn_mode') == 'native-refresh':
        if not existing or not _syn_agy_native_sign_in(existing.get('token'), _token_expiry_timestamp(existing['token'].get('expiry'))):
            from magpie_accounts import _syn_agy_prepare_home
            _syn_agy_prepare_home(acc['email'], home)
        return
    token = acc.get('token')
    expiry = token.get('expiry_timestamp') if isinstance(token, dict) else None
    if not _syn_agy_access(token, expiry):
        raise RuntimeError('No valid Syn AGY access lease')
    if existing:
        old = existing['token']
        old_expiry = _token_expiry_timestamp(old['expiry']) or 0
        if old_expiry > expiry or (old_expiry == expiry and old['access_token'] == token['access_token']):
            return
    blob = _format_cli_token_blob(dict(acc, token=dict(token, refresh_token='')), include_email=True)
    blob['token'].pop('refresh_token', None)
    _atomic_write_json(target, blob, mode=0o600)
    return
`.trimStart(), {indent:8});
    add('    tok = dict(acc.get("token") or {})\n    now = int(time.time())\n', String.raw`
if os.environ.get('SYN_GATEWAY_URL'):
    if acc.get('_syn_mode') == 'native-refresh':
        return dict(acc, token=tok)
    if not _syn_agy_access(tok, tok.get('expiry_timestamp')):
        raise RuntimeError('No valid Syn AGY access lease')
    return dict(acc, token=tok)
`.trimStart(), {indent:4});
    add('    cockpit_rt = ((acc.get("token") or {}).get("refresh_token")) or ""\n', "if os.environ.get('SYN_GATEWAY_URL'):\n    return None", {indent:4});
    add('    _atomic_write_json(acp_token_path, _format_acp_token_blob(acc), mode=0o600)\n', String.raw`
if os.environ.get('SYN_GATEWAY_URL'):
    if acc.get('_syn_mode') == 'native-refresh':
        from magpie_accounts import _syn_agy_prepare_home
        meta = _syn_agy_prepare_home(acc['email'], home_dir)
        acc['project'] = meta.get('project') or acc.get('project') or 'aicode-consumers'
        acc['_syn_auth_epoch'] = meta.get('authEpoch')
        acc['_syn_grant_fp'] = meta.get('grantFingerprint')
        acc['_syn_lease_deadline'] = 0
        if not _cli_sign_in(home_dir, acc['email']):
            raise RuntimeError('Syn AGY native sign-in preparation failed validation')
        return home_dir
    _seed_cli_sign_in(home_dir, acc)
    tok = acc['token']
    expiry = datetime.datetime.fromtimestamp(tok['expiry_timestamp'], datetime.timezone.utc)
    _atomic_write_json(acp_token_path, {'token': tok['access_token'], 'expiry': expiry.strftime('%Y-%m-%dT%H:%M:%SZ'),
        'project_id': acc.get('project') or 'aicode-consumers'}, mode=0o600)
    return home_dir
`.trimStart(), {before:true,indent:4});
    add('def prepare_failover_account(\n', String.raw`
def _syn_prepare_lease(email):
    from magpie_accounts import _syn_agy_accounts, _syn_agy_borrow
    state = load_router_state()
    account = next((a for a in _syn_agy_accounts(False, borrow=False) if a['email'] == email), None)
    if account is None or account_blocked(account, state):
        raise RuntimeError('Syn AGY bound account is unavailable')
    mode = account.get('_syn_mode') or 'lease-v024'
    if mode == 'native-refresh':
        return account, _prepare_home(account, state)
    ttl_sec = 3600 if mode == 'lease-v025' else 900
    deadline, token, project = _syn_agy_borrow(email, account.get('project'), ttl_sec=ttl_sec)
    account.update(token=dict(token), project=project, _syn_lease_deadline=deadline)
    return account, _prepare_home(account, state)

`.trimStart()+'\n', {before:true});
  } else if (file === 'adapters/agy/acp_bridge.py') {
    const alreadyPatchedBase = source.includes('# SYN_AGY_NATIVE_REFRESH_V025');
    if (!alreadyPatchedBase) {
      const popenAnchor = '        env["AGY_ACP_FORCE_FILE_STORAGE"] = "1"\n';
      if (requirePopenAnchor || source.includes(popenAnchor)) {
        add(popenAnchor, '# SYN_AGY_NATIVE_REFRESH_V025\nenv["AGY_CLI_FORCE_FILE_TOKEN_STORAGE"] = "true"', {indent:8});
      }
      add('    def ensure_backend(self, model: str, session_id, purpose: str, req_id, prompt_sid=None) -> bool:\n', agyBridgeV025+'\n', {before:true});
      add('                self._adopt_identity(acc.get("email"), home)\n', "if os.environ.get('SYN_GATEWAY_URL'):\n    self._syn_agy_mode = acc.get('_syn_mode')\n    self._syn_lease_deadline = acc.get('_syn_lease_deadline', 0)\n    self._syn_lease_email = acc['email']\n    self._syn_lease_access = (acc.get('token') or {}).get('access_token')", {indent:16});
      add('                bridge.begin_turn(req_id, raw_line, allow_failover=False)\n',
          "if os.environ.get('SYN_GATEWAY_URL'):\n    bridge._syn_reopen_lease(prompt_sid)", {before:true,indent:16});
      add('        if self._migration_email:\n', String.raw`
if self._migration_email and mid is None and msg.get('method') == 'session/update':
    params = msg.get('params') or {}
    if params.get('sessionId') == self.session_id and (params.get('update') or {}).get('sessionUpdate') not in (
            'available_commands_update', 'current_mode_update', 'config_option_update', 'session_info_update'):
        return
`.trimStart(), {before:true, indent:8});
    }
    if (includeNoHold) {
      const noHoldEndTurnAnchor = '            if confirmed_end and not (self.saw_official_quota and self.held_quota is not None):\n';
      if (source.includes(noHoldEndTurnAnchor) && !source.includes('SYN_ACP_NO_HOLD_END_TURN')) {
        add(noHoldEndTurnAnchor, [
          'if os.environ.get("SYN_ACP_NO_HOLD_END_TURN") == "1":',
          '    with self.state_lock:',
          '        self.held_end_turn = None',
          '        self.bg_waiting = False',
          '        self.bg_wakeup_seen = False',
          '        self.bg_last_kind = None',
          '        self.bg_open_tools.clear()',
          '        self.in_turn = False',
          '    self._record_terminal_usage(msg)',
          '    self._forward_msg(msg)',
          '    return',
        ].join('\n'), {indent:16});
      }
      const bgHoldLoopAnchor = '                if release is not None:\n                    self.held_end_turn = None\n';
      if (source.includes(bgHoldLoopAnchor) && !source.includes('if release is None and not self.pending_server_ids and idle >= wait_max:')) {
        add(bgHoldLoopAnchor, [
          'if release is None and not self.pending_server_ids and idle >= wait_max:',
          '    release = self.held_end_turn',
        ].join('\n'), {before:true, indent:16});
      }
    }
    if (includeV0325 && hasV0325BridgeCapability(source)) {
      const applyUniqueV0325 = (markerName, applyFn, anchors) => {
        const markerCount = countExact(source, markerName);
        if (markerCount > 1) {
          throw Error(`AGY 桥接器补丁标记重复漂移: ${file} (${markerName})`);
        }
        if (markerCount === 0) {
          for (const a of anchors) {
            if (countExact(source, a) !== 1) {
              throw Error(
                `AGY 桥接器 v0.3.25 锚点缺失或不唯一漂移: ${file} (${markerName}: ${a.split('\n')[0].trim()})`,
              );
            }
          }
          applyFn();
        }
        if (countExact(source, markerName) !== 1) {
          throw Error(`AGY 桥接器补丁标记校验失败漂移: ${file} (${markerName})`);
        }
      };

      const syncErrAnchor = '                raise MigrationError("rpc error (%s, code %s)" % (method, reply[\'error\'].get(\'code\')))\n';
      applyUniqueV0325(
        "SYN_AGY_SYNC_ERR_DETAIL_V0325",
        () => {
          add(syncErrAnchor, [
            '# SYN_AGY_SYNC_ERR_DETAIL_V0325',
            '_syn_err = reply.get("error") if isinstance(reply.get("error"), dict) else {}',
            '_syn_err_msg = _syn_err.get("message")',
            'if isinstance(_syn_err_msg, str) and _syn_err_msg.strip():',
            '    raise MigrationError("rpc error (%s, code %s): %s" % (method, _syn_err.get("code"), _syn_err_msg.strip()))',
          ].join('\n'), { before: true, indent: 16 });
        },
        [syncErrAnchor],
      );

      const replaySyncAnchor =
        '    def _replay_config_sync(self, stage: dict, wanted: dict, skip_ids=None) -> None:\n' +
        '        skip = set(skip_ids or ())\n' +
        '        if not self.session_id:\n' +
        '            return\n';
      applyUniqueV0325(
        "SYN_AGY_REPLAY_SYNC_V0325",
        () => {
          if (countExact(source, "SYN_AGY_CONFIG_HELPERS_V0325") !== 0) {
            throw Error(`AGY 桥接器补丁标记漂移: ${file} (SYN_AGY_CONFIG_HELPERS_V0325)`);
          }
          add(replaySyncAnchor, agyConfigHelpersV0325, { before: true, indent: 4 });
          add(replaySyncAnchor, [
            '# SYN_AGY_REPLAY_SYNC_V0325',
            '_syn_dm = self._syn_normalize_config_map(self.desired_config)',
            'self.desired_config.clear()',
            'self.desired_config.update(_syn_dm)',
            '_syn_wanted = self._syn_normalize_config_map(wanted)',
            '_syn_order = [k for k in ("model", "thinking_level") if k in _syn_wanted] + [',
            '    k for k in _syn_wanted if k not in ("model", "thinking_level")',
            ']',
            'for cid in _syn_order:',
            '    if cid in skip:',
            '        continue',
            "    if cid == 'thinking_level' and not self.thinking_supported:",
            '        continue',
            '    send_val = _syn_wanted[cid]',
            '    reply = self._sync_call(',
            '        "session/set_config_option",',
            '        self._config_params(cid, send_val),',
            '    )',
            '    self._syn_apply_config_reply(reply, stage, cid, send_val)',
            '    if cid in ("model", "thinking_level"):',
            '        self._require_selection(stage, cid, send_val)',
            '_syn_exp_model = None if "model" in skip else (_syn_wanted.get("model") or self.desired_config.get("model"))',
            '_syn_exp_thinking = None if "thinking_level" in skip else (_syn_wanted.get("thinking_level") or self.desired_config.get("thinking_level"))',
            'self._syn_verify_joint_selection(stage, _syn_exp_model, _syn_exp_thinking)',
            'return',
          ].join('\n'), { indent: 8 });
        },
        [replaySyncAnchor],
      );

      const rewriteReplayedAnchor = '                replayed = set()\n';
      const rewriteLoopAnchor = '                for cid, value in list(self.desired_config.items()):\n';
      applyUniqueV0325(
        "SYN_AGY_REWRITE_REPLAY_V0325",
        () => {
          add(rewriteReplayedAnchor, [
            '# SYN_AGY_REWRITE_REPLAY_V0325',
            '_syn_norm = self._syn_normalize_config_map(self.desired_config)',
            'self.desired_config.clear()',
            'self.desired_config.update(_syn_norm)',
            '_syn_order = [k for k in ("model", "thinking_level") if k in self.desired_config] + [',
            '    k for k in self.desired_config if k not in ("model", "thinking_level")',
            ']',
            '_syn_cur_cid = "model"',
            '_syn_cur_val = self.desired_config.get("model")',
            'try:',
            '    for cid in _syn_order:',
            '        if cid not in self.desired_config:',
            '            continue',
            '        value = self.desired_config[cid]',
            "        if cid == 'thinking_level' and not self.thinking_supported:",
            '            continue',
            '        if self.config_values.get(cid) == value:',
            '            continue',
            '        _syn_cur_cid, _syn_cur_val = cid, value',
            '        reply = self._sync_call("session/set_config_option",',
            '            self._config_params(cid, value), proc=proc)',
            '        self._syn_apply_config_reply(reply, self.config_values, cid, value)',
            '        if cid in ("model", "thinking_level"):',
            '            self._require_selection(self.config_values, cid, value)',
            '        replayed.add(cid)',
            '    _syn_cur_cid = "model"',
            '    _syn_cur_val = self.desired_config.get("model")',
            '    self._syn_verify_joint_selection(',
            '        self.config_values,',
            '        self.desired_config.get("model"),',
            '        self.desired_config.get("thinking_level"),',
            '    )',
            '    self._syn_clear_transient_config_error("model")',
            '    self._syn_clear_transient_config_error("thinking_level")',
            'except MigrationError as exc:',
            '    if self._syn_is_selection_unsupported(exc, _syn_cur_cid, _syn_cur_val):',
            '        self.selection_errors[_syn_cur_cid] = _syn_cur_val',
            '        self._syn_clear_transient_config_error(_syn_cur_cid)',
            '        _syn_err_msg = self._selection_error(_syn_cur_cid, _syn_cur_val)',
            '    else:',
            '        self.selection_errors.pop(_syn_cur_cid, None)',
            '        _syn_err_msg = str(exc)',
            '        self._syn_set_transient_config_error(_syn_cur_cid, _syn_cur_val, _syn_err_msg)',
            '    self.opening_replacement = False',
            '    self.pending_forced_notice = None',
            '    self._backend_eof(proc)',
            '    self.write_client({"jsonrpc": "2.0", "id": msg_id, "error": {',
            '        "code": -32001, "message": _syn_err_msg}})',
            '    return',
          ].join('\n'), { indent: 16 });
          add(rewriteLoopAnchor, 'break', { indent: 20 });
        },
        [rewriteReplayedAnchor, rewriteLoopAnchor],
      );

      const reconcileEmptyAnchor =
        "        ids = {o.get('category') or o.get('id') for o in result.get('configOptions') or [] if isinstance(o, dict)}\n" +
        "        if 'model' in ids and 'mode' in ids and not ids & {'thinking_level', 'thought_level'}:\n" +
        "            values.pop('thinking_level', None)\n";
      applyUniqueV0325(
        "SYN_AGY_RECONCILE_EMPTY_V0325",
        () => {
          add(reconcileEmptyAnchor, [
            '# SYN_AGY_RECONCILE_EMPTY_V0325',
            'if (isinstance(accepted, tuple) and len(accepted) == 2',
            '        and not result.get("configOptions")',
            '        and not ((result.get("models") or {}).get("currentModelId"))):',
            '    _syn_acc_cid, _syn_acc_val = accepted',
            '    if _syn_acc_cid == "model" and isinstance(_syn_acc_val, str) and _syn_acc_val:',
            '        _syn_acc_base, _syn_acc_effort = Bridge._split_model(_syn_acc_val)',
            '        values["model"] = _syn_acc_base',
            '        if _syn_acc_effort and not values.get("thinking_level"):',
            '            values["thinking_level"] = _syn_acc_effort',
            '    elif _syn_acc_cid and _syn_acc_val is not None:',
            '        values[_syn_acc_cid] = _syn_acc_val',
          ].join('\n'), { indent: 8 });
        },
        [reconcileEmptyAnchor],
      );

      const resumeSplitAnchor =
        '                    thinking = agy_account_router.get_session_thinking(sid)\n' +
        '                    if thinking:\n' +
        '                        bridge.desired_config["thinking_level"] = thinking\n';
      applyUniqueV0325(
        "SYN_AGY_RESUME_SPLIT_V0325",
        () => {
          add(resumeSplitAnchor, [
            '# SYN_AGY_RESUME_SPLIT_V0325',
            'if saved:',
            '    _syn_base_model, _syn_split_thinking = bridge._split_model(saved)',
            '    model = _syn_base_model',
            '    bridge.desired_config["model"] = _syn_base_model',
            '    if not thinking and _syn_split_thinking:',
            '        bridge.desired_config["thinking_level"] = _syn_split_thinking',
          ].join('\n'), { indent: 20 });
        },
        [resumeSplitAnchor],
      );

      if (source.includes('elif msg_id in self.set_config_reqs') || source.includes('SYN_AGY_EXPLICIT_SWITCH_V0325')) {
        const explicitSwitchAnchor =
          '        elif msg_id in self.set_config_reqs and isinstance(msg.get("result"), dict):\n' +
          '            req_cid, req_val = self.set_config_reqs.pop(msg_id)\n' +
          '            if forced_config:\n' +
          '                req_cid, req_val = forced_config\n';
        applyUniqueV0325(
          "SYN_AGY_EXPLICIT_SWITCH_V0325",
          () => {
            if (countExact(source, "SYN_AGY_EXPLICIT_ERROR_V0325") !== 0) {
              throw Error(`AGY 桥接器补丁标记漂移: ${file} (SYN_AGY_EXPLICIT_ERROR_V0325)`);
            }
            add(explicitSwitchAnchor, [
              '# SYN_AGY_EXPLICIT_ERROR_V0325',
              'elif msg_id in self.set_config_reqs and "error" in msg:',
              '    req_cid, req_val = self.set_config_reqs.pop(msg_id)',
              '    if forced_config:',
              '        req_cid, req_val = forced_config',
              '    msg = self._syn_handle_explicit_config_error(msg, msg_id, req_cid, req_val)',
              '    if hasattr(self, "session_init_ids"):',
              '        self.session_init_ids.discard(msg_id)',
              '    self.write_client(msg)',
              '    return',
            ].join('\n'), { before: true, indent: 8 });
            add(explicitSwitchAnchor, [
              '# SYN_AGY_EXPLICIT_SWITCH_V0325',
              'msg = self._syn_handle_explicit_config_reply(msg, msg_id, req_cid, req_val, proc)',
              'if (isinstance(msg.get("result"), dict)',
              '        and ("models" in msg["result"] or "configOptions" in msg["result"])',
              '        and hasattr(self, "_expand_unprompted_picker")):',
              '    self._expand_unprompted_picker(msg["result"])',
              'self.write_client(msg)',
              'if self.pending_forced_notice and isinstance(msg.get("result"), dict) and msg["result"].get("sessionId"):',
              '    self.emit_notice(self.pending_forced_notice)',
              '    self.pending_forced_notice = None',
              'return',
            ].join('\n'), { indent: 12 });
          },
          [explicitSwitchAnchor],
        );
        if (countExact(source, "SYN_AGY_EXPLICIT_ERROR_V0325") !== 1) {
          throw Error(`AGY 桥接器补丁标记校验失败漂移: ${file} (SYN_AGY_EXPLICIT_ERROR_V0325)`);
        }
      }

      if (
        source.includes('    def check_prompt_selection(self):\n') ||
        source.includes('SYN_AGY_CHECK_PROMPT_SELECTION_V0325')
      ) {
        const checkPromptSelectionAnchor = '    def check_prompt_selection(self):\n';
        applyUniqueV0325(
          "SYN_AGY_CHECK_PROMPT_SELECTION_V0325",
          () => {
            add(checkPromptSelectionAnchor, [
              '# SYN_AGY_CHECK_PROMPT_SELECTION_V0325',
              'return self._syn_check_prompt_selection()',
            ].join('\n'), { indent: 8 });
          },
          [checkPromptSelectionAnchor],
        );
      }

      if (
        source.includes('def _model_unavailable(msg: dict):\n') ||
        source.includes('SYN_AGY_MODEL_UNAVAILABLE_GUARD_V0325')
      ) {
        const modelUnavailableAnchor = '    message = err.get("message") or ""\n';
        applyUniqueV0325(
          "SYN_AGY_MODEL_UNAVAILABLE_GUARD_V0325",
          () => {
            add(modelUnavailableAnchor, [
              '# SYN_AGY_MODEL_UNAVAILABLE_GUARD_V0325',
              '_syn_mu_low = message.lower()',
              'if any(_syn_tok in _syn_mu_low for _syn_tok in ("backend", "timeout", "eof", "connection", "transport", "process", "broken pipe", "not ready")):',
              '    return None',
            ].join('\n'), { indent: 4 });
          },
          [modelUnavailableAnchor],
        );
      }

      if (
        source.includes("elif method in ('session/set_config_option', 'session/set_model'):") ||
        source.includes('SYN_AGY_SET_CONFIG_SPLIT_V0325')
      ) {
        const setConfigSplitAnchor =
          '                if req_id is not None:\n' +
          '                    bridge.set_config_reqs[req_id] = (cid, val)\n';
        applyUniqueV0325(
          "SYN_AGY_SET_CONFIG_SPLIT_V0325",
          () => {
            add(setConfigSplitAnchor, [
              '# SYN_AGY_SET_CONFIG_SPLIT_V0325',
              'if cid == "model" and isinstance(val, str) and val:',
              '    _syn_split_base, _syn_split_effort = bridge._split_model(val)',
              '    if _syn_split_base != val or _syn_split_effort:',
              '        val = _syn_split_base',
              '        params["value"] = _syn_split_base',
              '        msg["params"] = params',
              '        raw_line = (json.dumps(msg, ensure_ascii=False) + "\\n").encode("utf-8")',
              '        if _syn_split_effort:',
              '            if req_id is not None:',
              '                bridge.model_effort_reqs[req_id] = _syn_split_effort',
              '            bridge.desired_config["thinking_level"] = _syn_split_effort',
            ].join('\n'), { before: true, indent: 16 });
          },
          [setConfigSplitAnchor],
        );
      }

      for (const markerName of V0325_ACP_BRIDGE_MARKERS) {
        if (countExact(source, markerName) !== 1) {
          throw Error(`AGY 桥接器 v0.3.25 补丁不完整漂移: ${file} (${markerName})`);
        }
      }
    }
  } else if (file === 'scripts/start_codex.py') {
    add('    async def backend(self,account):\n', codexRouter+'\n', {before:true});
    replace('    async def backend(self,account):\n','    async def backend(self,account,syn_lease=None): # SYN_GATEWAY_CODEX: internal lease\n');
    replace('        home=account_home(account)\n', String.raw`
        # >>> SYN_GATEWAY_CODEX_BEGIN >>>
        if os.environ.get('SYN_GATEWAY_URL'):
            syn_lease = syn_lease or await asyncio.to_thread(_syn_codex_borrow, account)
            home = await asyncio.to_thread(_syn_codex_home, account, syn_lease)
        else:
            home=account_home(account)
        # <<< SYN_GATEWAY_CODEX_END <<<
`.slice(1));
    add("        task=asyncio.create_task(self.listen(aid,child));self.tasks.add(task);task.add_done_callback(self.tasks.discard)\n",
        "if syn_lease is not None:\n    child.update(syn_expiry=syn_lease['expiryTimestamp'], syn_listener=task, syn_active=set(), syn_threads=set())", {indent:8});
    add("        future=asyncio.get_running_loop().create_future();self.pending[(aid,ident)]=(future,method)\n", String.raw`
if os.environ.get('SYN_GATEWAY_URL') and method == 'thread/resume':
    self.resume_requests[(aid,ident)] = (dict(params), 0)
`.trimStart(), {indent:8});
    add('            self.pending.pop((aid,ident),None)\n            raise\n',
        "if os.environ.get('SYN_GATEWAY_URL'):\n    self.resume_requests.pop((aid,ident),None)", {before:true,indent:12});
    add("                method=msg.get('method');params=msg.get('params') or {}\n", String.raw`
if 'syn_active' in child:
    turn = params.get('turn') if isinstance(params.get('turn'), dict) else {}
    if method == 'turn/started' and turn.get('id'):
        child['syn_active'].add(turn['id'])
    if method == 'turn/completed':
        child['syn_active'].discard(turn.get('id'))
`.trimStart(), {indent:16});
    add("                        original,method=pending\n", String.raw`
if method == 'turn/start' and 'syn_active' in child:
    turn = (msg.get('result') or {}).get('turn') or {}
    if turn.get('id') and turn.get('status') not in ('completed', 'failed', 'interrupted', 'cancelled'):
        child['syn_active'].add(turn['id'])
`.trimStart(), {indent:24});
    add("                            tid=(msg.get('result',{}).get('thread') or {}).get('id')\n", "if tid and 'syn_threads' in child:\n    child['syn_threads'].add(tid)", {indent:28});
    const newThreadPickAnchor = "            account=pick(accounts,self.routes.get('current'))\n";
    if (source.includes(newThreadPickAnchor)) {
      replace(newThreadPickAnchor,
        "            # >>> SYN_GATEWAY_CODEX_BEGIN >>>\n" +
        "            if os.environ.get('SYN_GATEWAY_URL'):\n" +
        "                account = _syn_codex_pick_new_thread(accounts, self.routes.get('current'))\n" +
        "            else:\n" +
        "                account=pick(accounts,self.routes.get('current'))\n" +
        "            # <<< SYN_GATEWAY_CODEX_END <<<\n");
    } else {
      add("            self.routes=change_routes(lambda r:r.__setitem__('current',account['id']))\n",
        "if os.environ.get('SYN_GATEWAY_URL'):\n    account = _syn_codex_pick_new_thread(accounts, self.routes.get('current'))",
        {before:true, indent:12});
    }
    for (const [line, head, bound] of [["            account=by_id[aid];await self.backend(account)\n", '            account=by_id[aid]\n', true],
        ["            account=pick(accounts,self.routes.get('current'),metadata=True);await self.backend(account)\n", "            account=pick(accounts,self.routes.get('current'),metadata=True)\n"],
        ["            self.routes=change_routes(lambda r:r.__setitem__('current',account['id']))\n            await self.backend(account)\n", "            self.routes=change_routes(lambda r:r.__setitem__('current',account['id']))\n"]]) {
      replace(line, head+'            # >>> SYN_GATEWAY_CODEX_BEGIN >>>\n'+
        "            if os.environ.get('SYN_GATEWAY_URL'):\n                child = await self._syn_reuse(account, method)\n"+
        (bound ? "                if method == 'turn/start':\n                    await self._syn_resume_thread(aid, child, tid)\n" : '')+
        '            else:\n                await self.backend(account)\n            # <<< SYN_GATEWAY_CODEX_END <<<\n');
    }
    add('def enabled_accounts():\n', httpV024+codex+'\n\n', {before:true});
    add('def enabled_accounts():\n', "if os.environ.get('SYN_GATEWAY_URL'):\n    return [a for a in _syn_codex_accounts() if a['on'] and not a['held']]", {indent:4});
    add('    import fcntl  # macOS / WSL: use the same flock files as original Magpie.\n', "if os.environ.get('SYN_GATEWAY_URL'):\n    return _syn_codex_home(account)", {before:true,indent:4});
    add('def quota_entry(account,quotas=None):\n', "if os.environ.get('SYN_GATEWAY_URL') and quotas is None:\n    quotas = _syn_codex_quotas()", {indent:4});
    const quotaLine = "    quotas=read(CONFIG/'quotas.json',{});exhausted=read(STATE/'exhausted.json',{})\n";
    const explainReads = "    logins=[a for a in read(CONFIG/'logins.json',[]) if a.get('agent')=='codex']\n"+quotaLine;
    const branch = (block, anchor, lines) => {
      const original = block+anchor;
      const [begin, end] = marker(name);
      const legacy = anchor.trimEnd().split('\n').map(line => '    '+line).join('\n');
      const cutover = lines.map(line => '        '+line).join('\n');
      const replacement = block+'    '+begin+"\n    if os.environ.get('SYN_GATEWAY_URL'):\n"+cutover+
        '\n    else:\n'+legacy+'\n    '+end+'\n';
      if (!source.includes(original) || source.indexOf(original) !== source.lastIndexOf(original))
        throw Error('Missing or ambiguous quota anchor: '+file);
      source = source.replace(original, () => replacement);
    };
    branch("    now=now or utcnow()\n", explainReads,
      ['logins = _syn_codex_accounts()', "quotas = _syn_codex_quotas();exhausted=read(STATE/'exhausted.json',{})"]);
    branch("    now=now or utcnow()\n", quotaLine,
      ["quotas = _syn_codex_quotas();exhausted=read(STATE/'exhausted.json',{})"]);
  } else throw Error('Unknown native patch: '+file);
  return source;
}

// ============================================================================
// Migration #2 (C4): AGY Native Self-Refresh Launcher Migration
// ============================================================================

function pyCompileCheck(file) {
  // `python -m py_compile` intentionally writes __pycache__; ast.parse with -I -B
  // is a strictly read-only syntax check and never creates bytecode.
  const res = spawnSync("python3", ["-I", "-B", "-c", "import sys,ast; ast.parse(open(sys.argv[1],'rb').read())", path.resolve(file)], {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", PYTHONDONTWRITEBYTECODE: "1" },
    timeout: 5000,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    const detail = (res.stderr || res.stdout || `python3 exited ${res.status}`).trim();
    const err = new Error(detail);
    err.syntaxError = /SyntaxError|IndentationError/.test(detail);
    throw err;
  }
}

export const AGY_MIGRATION_FILES = [
  "scripts/start_agy.py",
  "adapters/agy/magpie_accounts.py",
  "adapters/agy/agy_account_router.py",
  "adapters/agy/acp_bridge.py",
];

const hash = bytes => createHash("sha256").update(bytes).digest("hex");

function stripAgyBlocks(text) {
  const lines = text.split("\n");
  const out = [];
  let inBlock = false;
  let blockCount = 0;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === "# >>> SYN_GATEWAY_AGY_BEGIN >>>") {
      if (inBlock) throw Error("AGY 补丁标记嵌套漂移");
      inBlock = true;
      blockCount++;
      continue;
    }
    if (trimmed === "# <<< SYN_GATEWAY_AGY_END <<<") {
      if (!inBlock) throw Error("AGY 补丁结束标记不匹配漂移");
      inBlock = false;
      continue;
    }
    if (!inBlock) out.push(line);
  }
  if (inBlock) throw Error("AGY 补丁标记未闭合漂移");
  const stripped = out.join("\n");
  if (/SYN_GATEWAY_AGY|SYN_AGY_NATIVE_REFRESH_V025|SYN_AGY_[A-Z0-9_]+_V0325/.test(stripped)) {
    throw Error("AGY 启动器存在未知残留标记漂移");
  }
  return { stripped, blockCount };
}

function isLegacyAgyPatchMatch(relFile, normalized, v024Text, v025Text, stripped) {
  if (normalized === v024Text) return true;
  if (relFile === "scripts/start_agy.py") {
    const fourVar =
      "    for _syn_k in ('SYN_GATEWAY_URL', 'SYN_SELECTOR_OVERRIDES', 'SYN_GATEWAY_BACKEND', 'SYN_V2_DATA_DIR'):\n" +
      "        if os.environ.get(_syn_k):\n" +
      "            env[_syn_k] = os.environ[_syn_k]";
    const noHoldBlock =
      "\n    for _syn_k in ('SYN_ACP_NO_HOLD_END_TURN',):\n" +
      "        if os.environ.get(_syn_k):\n" +
      "            env[_syn_k] = os.environ[_syn_k]";
    const oneVar =
      "    if os.environ.get('SYN_GATEWAY_URL'):\n" +
      "        env['SYN_GATEWAY_URL'] = os.environ['SYN_GATEWAY_URL']";
    const v025Prev = v025Text.replace(noHoldBlock, () => "");
    if (v025Prev !== v025Text && normalized === v025Prev) return true;
    if (v024Text.includes(fourVar) && normalized === v024Text.replace(fourVar, () => oneVar)) return true;
    if (v025Prev.includes(fourVar) && normalized === v025Prev.replace(fourVar, () => oneVar)) return true;
  }
  if (relFile === "adapters/agy/acp_bridge.py") {
    if (typeof stripped === "string") {
      const v025PrevV0324 = patchNativePython(relFile, stripped, { requirePopenAnchor: true, includeV0325: false });
      if (v025PrevV0324 !== v025Text && normalized === v025PrevV0324) return true;
      const v025PrevBase = patchNativePython(relFile, stripped, { requirePopenAnchor: true, includeNoHold: false, includeV0325: false });
      if (v025PrevBase !== v025Text && normalized === v025PrevBase) return true;
    }
    const noHoldBlock = [
      '                # >>> SYN_GATEWAY_AGY_BEGIN >>>',
      '                if os.environ.get("SYN_ACP_NO_HOLD_END_TURN") == "1":',
      '                    with self.state_lock:',
      '                        self.held_end_turn = None',
      '                        self.bg_waiting = False',
      '                        self.bg_wakeup_seen = False',
      '                        self.bg_last_kind = None',
      '                        self.bg_open_tools.clear()',
      '                        self.in_turn = False',
      '                    self._record_terminal_usage(msg)',
      '                    self._forward_msg(msg)',
      '                    return',
      '                # <<< SYN_GATEWAY_AGY_END <<<',
      '',
    ].join('\n');
    const bgHoldBlock = [
      '                # >>> SYN_GATEWAY_AGY_BEGIN >>>',
      '                if release is None and not self.pending_server_ids and idle >= wait_max:',
      '                    release = self.held_end_turn',
      '                # <<< SYN_GATEWAY_AGY_END <<<',
      '',
    ].join('\n');
    const v025Prev = v025Text.replace(noHoldBlock, () => '').replace(bgHoldBlock, () => '');
    if (v025Prev !== v025Text && normalized === v025Prev) return true;
  }
  if (relFile === "adapters/agy/magpie_accounts.py") {
    const v024LegacyExcept = v024Text
      .replace(
        "    except RuntimeError as _syn_err:\n        import sys as _syn_sys\n        _syn_sys.stderr.write('[syn-gateway] _syn_kept failed: %s\\n' % _syn_err)\n",
        "    except RuntimeError:\n",
      )
      .replace(
        "            except RuntimeError as _syn_err:\n                import sys as _syn_sys\n                _syn_sys.stderr.write('[syn-gateway] _syn_agy_borrow failed (%s): %s\\n' % (email, _syn_err))\n",
        "            except RuntimeError:\n",
      );
    if (normalized === v024LegacyExcept) return true;
  }
  return false;
}

function candidateAgyFile(relFile, raw) {
  const hasCrlf = raw.includes("\r\n");
  const hasBareLf = /(?:^|[^\r])\n/.test(raw);
  if (hasCrlf && hasBareLf) throw Error("AGY 启动器混合行尾漂移: " + relFile);
  const normalized = hasCrlf ? raw.replaceAll("\r\n", "\n") : raw;

  if (relFile === "adapters/agy/agy_account_router.py" && !normalized.includes("def validate_cli_sign_in(")) {
    throw Error("AGY 路由器缺少 validate_cli_sign_in 锚点漂移");
  }
  if (relFile === "adapters/agy/acp_bridge.py" && !normalized.includes('        env["AGY_ACP_FORCE_FILE_STORAGE"] = "1"\n')) {
    throw Error("AGY 桥接器缺少 _popen 文件存储锚点漂移");
  }

  const { stripped, blockCount } = stripAgyBlocks(normalized);
  let v024Text;
  let v025Text;
  try {
    v024Text = patchNativePythonV024(relFile, stripped);
    v025Text = patchNativePython(relFile, stripped, { requirePopenAnchor: true });
  } catch (err) {
    throw Error("AGY 启动器锚点漂移: " + relFile + " (" + err.message + ")");
  }

  if (relFile === "adapters/agy/acp_bridge.py" && hasV0325BridgeCapability(stripped)) {
    for (const markerName of V0325_ACP_BRIDGE_MARKERS) {
      if (countExact(v025Text, markerName) !== 1) {
        throw Error("AGY 桥接器 v0.3.25 补丁标记校验失败漂移: " + markerName);
      }
    }
  }

  let version;
  if (blockCount === 0) {
    version = "unpatched-upstream";
  } else if (normalized === v025Text) {
    if (relFile === "adapters/agy/acp_bridge.py" && hasV0325BridgeCapability(stripped)) {
      const requiredMarkers = [...V0325_ACP_BRIDGE_MARKERS];
      if (stripped.includes("elif msg_id in self.set_config_reqs")) {
        requiredMarkers.push("SYN_AGY_EXPLICIT_SWITCH_V0325");
        requiredMarkers.push("SYN_AGY_EXPLICIT_ERROR_V0325");
      }
      if (stripped.includes("    def check_prompt_selection(self):\n")) {
        requiredMarkers.push("SYN_AGY_CHECK_PROMPT_SELECTION_V0325");
      }
      if (stripped.includes("def _model_unavailable(msg: dict):\n")) {
        requiredMarkers.push("SYN_AGY_MODEL_UNAVAILABLE_GUARD_V0325");
      }
      if (stripped.includes("elif method in ('session/set_config_option', 'session/set_model'):")) {
        requiredMarkers.push("SYN_AGY_SET_CONFIG_SPLIT_V0325");
      }
      for (const markerName of requiredMarkers) {
        if (countExact(normalized, markerName) !== 1) {
          throw Error("AGY 启动器补丁块内容漂移: " + relFile + " (缺少 " + markerName + ")");
        }
      }
    }
    version = "v0.2.5-native-refresh";
  } else if (isLegacyAgyPatchMatch(relFile, normalized, v024Text, v025Text, stripped)) {
    version = "v0.2.4-lease-patch";
  } else {
    throw Error("AGY 启动器补丁块内容漂移: " + relFile);
  }

  return {
    version,
    stripped,
    text: hasCrlf ? v025Text.replaceAll("\n", "\r\n") : v025Text,
  };
}

export function candidateAgyPatchedFile(relFile, source) {
  return candidateAgyFile(relFile, source);
}

function assertDirectAncestors(targetPath, stopRoot) {
  const resolvedStop = path.resolve(stopRoot);
  const chain = [];
  let cur = path.resolve(targetPath);
  for (;;) {
    chain.unshift(cur);
    if (cur === resolvedStop) break;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  const rootStat = fs.lstatSync(resolvedStop, { throwIfNoEntry: false });
  if (rootStat?.isSymbolicLink()) throw Error("需要直接目录而非符号链接");
  for (const item of chain.slice(0, -1)) {
    const st = fs.lstatSync(item, { throwIfNoEntry: false });
    if (st && (st.isSymbolicLink() || !st.isDirectory())) throw Error("目录路径包含符号链接或非目录项");
  }
}

function inspectAgyFile(lennyRoot, relFile) {
  const root = path.resolve(lennyRoot);
  const target = path.resolve(root, relFile);
  assertDirectAncestors(target, root);
  const stat = fs.lstatSync(target);
  if (stat.isSymbolicLink() || !stat.isFile() || fs.realpathSync(target) !== target) {
    throw Error("需要普通文件及直接路径: " + relFile);
  }
  if (!(stat.mode & 0o444)) throw Error("AGY 启动器脚本不可读: " + relFile);
  const original = fs.readFileSync(target);
  const plan = candidateAgyFile(relFile, original.toString("utf8"));
  return {
    relFile,
    target,
    original,
    mode: stat.mode & 0o7777,
    dev: stat.dev,
    ino: stat.ino,
    ...plan,
  };
}

function normalizedAtomicExchangeArch(arch) {
  const key = String(arch ?? process.arch).toLowerCase();
  if (["x64", "x86_64", "amd64"].includes(key)) return "x64";
  if (["arm64", "aarch64"].includes(key)) return "arm64";
  return key || "unknown";
}

export function atomicExchangeSupport(options = {}) {
  const platform = options.platform ?? process.platform;
  const rawArch = String(options.arch ?? process.arch).toLowerCase();
  const arch = normalizedAtomicExchangeArch(options.arch);
  if ((platform === "linux" || platform === "darwin") && ["x64", "arm64"].includes(arch)) {
    return { ok: true, platform, arch };
  }
  return {
    ok: false,
    platform,
    arch,
    reason: `当前平台/架构不支持原子交换迁移提交 (${platform}/${rawArch || "unknown"})`,
  };
}

function gateAgyDetectionForAtomicSupport(detection, options) {
  if (detection.state !== "pending") return detection;
  const support = atomicExchangeSupport(options);
  return support.ok ? detection : { state: "blocked", reason: support.reason };
}

export function detectAgyMigration(lennyRoot, options = {}) {
  if (typeof lennyRoot !== "string" || !path.isAbsolute(lennyRoot)) {
    return { state: "blocked", reason: "迁移需要显式绝对路径" };
  }
  const root = path.resolve(lennyRoot);
  const rootStat = fs.lstatSync(root, { throwIfNoEntry: false });
  if (!rootStat) return { state: "not-applicable", reason: "未安装 AGY 启动器组件" };
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return { state: "blocked", reason: "lennyRoot 不是直接普通目录" };
  }
  const existence = AGY_MIGRATION_FILES.map(rel => fs.lstatSync(path.join(root, rel), { throwIfNoEntry: false }));
  if (existence.every(st => !st)) {
    return { state: "not-applicable", reason: "未安装 AGY 启动器组件" };
  }
  if (existence.some(st => !st)) {
    return { state: "blocked", reason: "AGY 启动器组件文件缺失不完整" };
  }
  try {
    const plans = AGY_MIGRATION_FILES.map(rel => inspectAgyFile(root, rel));
    if (plans.every(p => p.original.equals(Buffer.from(p.text)))) {
      return { state: "matched", reason: "v0.2.5-native-refresh" };
    }
    const hasV024 = plans.some(p => p.version === "v0.2.4-lease-patch");
    const hasV025 = plans.some(p => p.version === "v0.2.5-native-refresh");
    const hasUnpatched = plans.some(p => p.version === "unpatched-upstream");
    if (hasV025 && (hasUnpatched || hasV024)) {
      return gateAgyDetectionForAtomicSupport({ state: "pending", reason: "partial-v0.2.5-native-patches" }, options);
    }
    if (hasV024 && hasUnpatched) {
      return { state: "drifted", reason: "AGY 启动器部分文件未打补丁、部分为旧补丁，状态不一致漂移" };
    }
    return gateAgyDetectionForAtomicSupport({
      state: "pending",
      reason: hasV024 ? "v0.2.4-lease-patch" : "unpatched-upstream",
    }, options);
  } catch (e) {
    const msg = e?.message ?? String(e);
    const drift = /漂移/.test(msg);
    return { state: drift ? "drifted" : "blocked", reason: msg };
  }
}

export function preflightAgyMigration(lennyRoot, backupRoot, options = {}) {
  if (typeof backupRoot !== "string" || !path.isAbsolute(backupRoot)) {
    return { state: "blocked", reason: "备份目录需要显式绝对路径" };
  }
  const detection = detectAgyMigration(lennyRoot, options);
  if (detection.state !== "pending") return detection;
  const support = atomicExchangeSupport(options);
  if (!support.ok) return { state: "blocked", reason: support.reason };
  try {
    const root = path.resolve(lennyRoot);
    const dirsToCheck = new Set([
      ...AGY_MIGRATION_FILES.map(rel => path.dirname(path.resolve(root, rel))),
      path.resolve(backupRoot),
    ]);
    for (let dir of dirsToCheck) {
      while (!fs.existsSync(dir)) dir = path.dirname(path.resolve(dir));
      const st = fs.lstatSync(dir);
      if (st.isSymbolicLink() || !st.isDirectory() || fs.realpathSync(dir) !== path.resolve(dir)) {
        throw Error("需要直接可写目录");
      }
      fs.accessSync(dir, fs.constants.W_OK | fs.constants.X_OK);
    }
    const exec = options.execFileSync ?? execFileSync;
    exec("python3", ["--version"], { stdio: "ignore" });
    // Verify current files also compile cleanly as valid Python before accepting as pending.
    for (const rel of AGY_MIGRATION_FILES) {
      pyCompileCheck(path.resolve(root, rel));
    }
    return detection;
  } catch (e) {
    const msg = e?.message ?? String(e);
    if (e?.syntaxError === true) {
      return { state: "drifted", reason: "AGY 启动器原文件 Python 语法校验失败漂移" };
    }
    return { state: "blocked", reason: msg };
  }
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function acquireMigrationLockDir({
  lockDir,
  lockLabel = "迁移锁",
  metadata = {},
  hooks = {},
  strictOwnerRequired = false,
  validateOwner,
  validateBeforeReclaim,
}) {
  const ownerFile = path.join(lockDir, "owner.json");
  const reclaimGuardDir = lockDir + ".reclaim";
  const token = randomUUID();
  const writeOwner = () => {
    const tmp = path.join(lockDir, `.owner-${token}.tmp`);
    const meta = {
      pid: process.pid,
      token,
      startedAt: Date.now(),
      ...metadata,
    };
    fs.writeFileSync(tmp, JSON.stringify(meta), { flag: "wx", mode: 0o600 });
    fs.renameSync(tmp, ownerFile);
  };
  const readOwner = () => {
    try {
      return JSON.parse(fs.readFileSync(ownerFile, "utf8"));
    } catch {
      return null;
    }
  };

  try {
    fs.mkdirSync(lockDir, { mode: 0o700 });
    hooks.afterLockDirCreated?.();
    writeOwner();
  } catch (err) {
    if (err?.code !== "EEXIST") throw err;
    const owner = readOwner();
    if (!owner) {
      if (strictOwnerRequired) {
        throw Error(`${lockLabel}持有者未就绪或损坏，拒绝自动清理`);
      }
      const lockStat = fs.lstatSync(lockDir, { throwIfNoEntry: false });
      if (!lockStat || Date.now() - lockStat.mtimeMs < 5000) {
        throw Error(`${lockLabel}正在由另一进程初始化，已停止并发写入`);
      }
    }
    if (owner && isProcessAlive(owner.pid)) {
      throw Error(`${lockLabel}由活动进程 ${owner.pid} 持有，绝不强删活动锁`);
    }
    validateOwner?.(owner);
    validateBeforeReclaim?.(owner);
    hooks.beforeReclaimLock?.();
    try {
      fs.mkdirSync(reclaimGuardDir, { mode: 0o700 });
    } catch (reclaimErr) {
      if (reclaimErr?.code === "EEXIST") {
        throw Error(`${lockLabel}正在由另一恢复进程接管，已停止并发抢占`);
      }
      throw reclaimErr;
    }
    try {
      const latestOwner = readOwner();
      if (latestOwner && ((owner && latestOwner.token !== owner.token) || isProcessAlive(latestOwner.pid))) {
        throw Error(`${lockLabel}已由活动进程 ${latestOwner.pid} 接管，已停止并发抢占`);
      }
      const trashDir = lockDir + ".stale-" + token;
      fs.renameSync(lockDir, trashDir);
      try {
        fs.mkdirSync(lockDir, { mode: 0o700 });
        writeOwner();
      } finally {
        fs.rmSync(trashDir, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(reclaimGuardDir, { recursive: true, force: true });
    }
  }

  return () => {
    try {
      const cur = JSON.parse(fs.readFileSync(ownerFile, "utf8"));
      if (cur?.token === token) fs.rmSync(lockDir, { recursive: true, force: true });
    } catch {
      /* already cleaned */
    }
  };
}

function acquireAgyMigrationLock(lennyRoot, receipts) {
  const root = path.resolve(lennyRoot);
  return acquireMigrationLockDir({
    lockDir: path.join(root, ".syn-agy-migration.lock"),
    lockLabel: "AGY 迁移锁",
    metadata: {
      lennyRoot: root,
      targets: receipts.map(r => ({ target: r.target, beforeSha256: r.beforeSha256, afterSha256: r.afterSha256 })),
    },
    validateBeforeReclaim: () => {
      for (const r of receipts) {
        const st = fs.lstatSync(r.target, { throwIfNoEntry: false });
        if (!st || st.isSymbolicLink() || !st.isFile()) {
          throw Error("AGY 迁移遗留锁恢复失败：目标文件异常");
        }
        const curHash = hash(fs.readFileSync(r.target));
        if (curHash !== r.beforeSha256 && curHash !== r.afterSha256) {
          throw Error("AGY 迁移遗留锁恢复失败：目标文件内容与回执不符");
        }
      }
    },
  });
}

export function renameExchangeSync(first, second, options = {}) {
  // Linux renameat2(RENAME_EXCHANGE) and macOS renamex_np(RENAME_SWAP)
  // atomically swap the replacement with the victim. Capturing the victim is
  // what lets the migration detect and preserve an external write that won the
  // final check/replace race. Other platforms fail closed rather than silently
  // claim compare-and-replace semantics.
  const support = atomicExchangeSupport(options);
  if (!support.ok) throw Error(support.reason);
  const exec = options.execFileSync ?? execFileSync;
  if (support.platform === "darwin") {
    exec("python3", [
      "-I", "-B", "-c",
      "import ctypes,os,sys;"+
      "libc=ctypes.CDLL(None,use_errno=True);"+
      "libc.renamex_np.argtypes=[ctypes.c_char_p,ctypes.c_char_p,ctypes.c_uint];"+
      "libc.renamex_np.restype=ctypes.c_int;"+
      "rc=libc.renamex_np(os.fsencode(sys.argv[1]),os.fsencode(sys.argv[2]),2);"+
      "e=ctypes.get_errno();"+
      "raise SystemExit(0 if rc==0 else (print(os.strerror(e),file=sys.stderr) or 1))",
      first,
      second,
    ], { stdio: "pipe", env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" } });
    return;
  }
  exec("python3", [
    "-I", "-B", "-c",
    "import ctypes,os,platform,sys;"+
    "mach=platform.machine().lower();"+
    "nr=316 if mach in ('x86_64','amd64','x64') else 276 if mach in ('aarch64','arm64') else 0;"+
    "assert nr, 'unsupported architecture';"+
    "libc=ctypes.CDLL(None,use_errno=True);"+
    "rc=libc.syscall(nr,-100,os.fsencode(sys.argv[1]),-100,os.fsencode(sys.argv[2]),2);"+
    "e=ctypes.get_errno();"+
    "raise SystemExit(0 if rc==0 else (print(os.strerror(e),file=sys.stderr) or 1))",
    first,
    second,
  ], { stdio: "pipe", env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" } });
}

function victimMatches(path, stat, expected) {
  return stat.dev === expected.dev && stat.ino === expected.ino &&
    (stat.mode & 0o7777) === expected.mode && hash(fs.readFileSync(path)) === expected.sha256;
}

function exchangeReplacePreservingVictim(stageFile, targetFile, expected, relFile, options = {}) {
  const before = fs.lstatSync(targetFile);
  if (
    before.isSymbolicLink() || !before.isFile() || fs.realpathSync(targetFile) !== targetFile ||
    !victimMatches(targetFile, before, expected)
  ) {
    throw Error("并发修改，已停止写入: " + relFile);
  }
  renameExchangeSync(stageFile, targetFile, options);
  const victimStat = fs.lstatSync(stageFile, { throwIfNoEntry: false });
  if (!victimStat) throw Error("迁移提交后未能取证被替换对象: " + relFile);
  if (!victimMatches(stageFile, victimStat, expected)) {
    const conflictFile = targetFile + ".syn-external-conflict-" + randomUUID();
    fs.renameSync(stageFile, conflictFile);
    const error = Error("外部并发修改已保留，迁移批中止: " + relFile);
    error.conflictFile = conflictFile;
    throw error;
  }
  fs.unlinkSync(stageFile);
}

function stageCompiledPython(targetFile, bytes, mode) {
  const dir = fs.mkdtempSync(path.join(path.dirname(targetFile), ".syn-agy-stage-"));
  try {
    const staged = path.join(dir, path.basename(targetFile));
    fs.writeFileSync(staged, bytes, { flag: "wx", mode: 0o600 });
    pyCompileCheck(staged);
    // Strip __pycache__ created inside dir before cleanup so only staged file remains.
    fs.chmodSync(staged, mode);
    return {
      dir,
      staged,
      cleanup() {
        fs.rmSync(dir, { recursive: true, force: true });
      },
    };
  } catch (err) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

function safeBackupPrefix(relFile) {
  return relFile.replaceAll("/", "__") + ".bak.";
}

export function prepareAgyMigration(lennyRoot, backupRoot, options = {}) {
  const check = preflightAgyMigration(lennyRoot, backupRoot, options);
  if (["matched", "not-applicable"].includes(check.state)) return [];
  if (check.state !== "pending") throw Error(check.reason);

  const root = path.resolve(lennyRoot);
  const backups = path.resolve(backupRoot);
  const plans = AGY_MIGRATION_FILES.map(rel => inspectAgyFile(root, rel)).filter(
    p => !p.original.equals(Buffer.from(p.text)),
  );
  if (!plans.length) return [];

  // Pre-compile every candidate in isolated stage directories BEFORE writing any backup.
  for (const plan of plans) {
    const s = stageCompiledPython(plan.target, plan.text, plan.mode);
    s.cleanup();
  }

  fs.mkdirSync(backups, { recursive: true, mode: 0o700 });
  fs.chmodSync(backups, 0o700);

  const writtenBackups = [];
  try {
    const receipts = [];
    for (const plan of plans) {
      const backupId = safeBackupPrefix(plan.relFile) + randomUUID();
      const backupFile = path.join(backups, backupId);
      fs.writeFileSync(backupFile, plan.original, { mode: 0o600, flag: "wx" });
      writtenBackups.push(backupFile);
      receipts.push({
        version: 0,
        migration: 2,
        target: plan.target,
        beforeVersion: plan.version,
        beforeSha256: hash(plan.original),
        beforeMode: plan.mode,
        backupId,
        afterSha256: hash(plan.text),
        status: "prepared",
      });
    }
    return receipts;
  } catch (err) {
    for (const f of writtenBackups) fs.rmSync(f, { force: true });
    throw err;
  }
}

export function finishAgyMigration(lennyRoot, backupRoot, receipts, restore, hooks = {}, options = {}) {
  if (!receipts.length) return [];
  const root = path.resolve(lennyRoot);
  const backups = path.resolve(backupRoot);
  const allowedByTarget = new Map(AGY_MIGRATION_FILES.map(rel => [path.resolve(root, rel), rel]));

  if (new Set(receipts.map(r => r.target)).size !== receipts.length) {
    throw Error("重复的 AGY 迁移回执目标");
  }

  const verified = receipts.map(r => {
    const relFile = allowedByTarget.get(r.target);
    const prefix = relFile ? safeBackupPrefix(relFile) : "";
    if (
      !relFile ||
      r.version !== 0 ||
      r.migration !== 2 ||
      typeof r.backupId !== "string" ||
      !r.backupId.startsWith(prefix) ||
      !/^[\da-f-]{36}$/.test(r.backupId.slice(prefix.length)) ||
      !Number.isInteger(r.beforeMode) ||
      r.beforeMode < 0 ||
      r.beforeMode > 0o7777
    ) {
      throw Error("无效的 AGY 迁移回执");
    }
    const backupFile = path.resolve(backups, r.backupId);
    const bst = fs.lstatSync(backupFile, { throwIfNoEntry: false });
    if (!bst || bst.isSymbolicLink() || !bst.isFile() || fs.realpathSync(backupFile) !== backupFile) {
      throw Error("AGY 迁移备份不是原始普通文件");
    }
    const backupBytes = fs.readFileSync(backupFile);
    const afterText = candidateAgyFile(relFile, backupBytes.toString("utf8")).text;
    if (hash(backupBytes) !== r.beforeSha256 || hash(afterText) !== r.afterSha256) {
      throw Error("AGY 迁移内容与回执不符");
    }
    return { r, relFile, backupBytes, afterBytes: Buffer.from(afterText, "utf8") };
  });

  const releaseLock = acquireAgyMigrationLock(root, receipts);
  const stages = [];
  const appliedUndo = [];
  try {
    // Phase 1: Verify ALL files have zero external drift and stage+py_compile ALL replacements before touching any target.
    const ops = [];
    for (const item of verified) {
      const current = inspectAgyFile(root, item.relFile);
      const actualHash = hash(current.original);
      if (current.mode !== item.r.beforeMode || (actualHash !== item.r.beforeSha256 && actualHash !== item.r.afterSha256)) {
        throw Error("外部变更，已停止写入: " + item.relFile);
      }
      const desiredHash = restore ? item.r.beforeSha256 : item.r.afterSha256;
      const desiredBytes = restore ? item.backupBytes : item.afterBytes;
      if (actualHash !== desiredHash) {
        const stage = stageCompiledPython(current.target, desiredBytes, item.r.beforeMode);
        stages.push(stage);
        ops.push({ ...item, current, actualHash, desiredHash, stage });
      }
    }

    hooks.beforeReplace?.();

    // Re-check all targets once more immediately before atomic rename batch.
    for (const op of ops) {
      const latest = fs.lstatSync(op.current.target);
      if (
        latest.isSymbolicLink() ||
        !latest.isFile() ||
        fs.realpathSync(op.current.target) !== op.current.target ||
        latest.dev !== op.current.dev ||
        latest.ino !== op.current.ino ||
        (latest.mode & 0o7777) !== op.r.beforeMode ||
        hash(fs.readFileSync(op.current.target)) !== op.actualHash
      ) {
        throw Error("并发修改，已停止写入: " + op.relFile);
      }
    }

    // Phase 2: Atomic rename preserving original mode bits, with rollback if any rename fails.
    try {
      for (const op of ops) {
        exchangeReplacePreservingVictim(op.stage.staged, op.current.target, {
          dev: op.current.dev,
          ino: op.current.ino,
          mode: op.r.beforeMode,
          sha256: op.actualHash,
        }, op.relFile, options);
        op.appliedStat = fs.lstatSync(op.current.target);
        appliedUndo.push(op);
      }
    } catch (err) {
      for (const done of appliedUndo.reverse()) {
        try {
          const rb = stageCompiledPython(done.current.target, done.current.original, done.r.beforeMode);
          try {
            exchangeReplacePreservingVictim(rb.staged, done.current.target, {
              dev: done.appliedStat?.dev,
              ino: done.appliedStat?.ino,
              mode: done.r.beforeMode,
              sha256: done.desiredHash,
            }, done.relFile, options);
          } finally {
            rb.cleanup();
          }
        } catch {
          /* preserve primary failure */
        }
      }
      throw err;
    }

    return receipts.map(r => ({ ...r, status: restore ? "restored" : "applied" }));
  } finally {
    for (const s of stages) s.cleanup();
    releaseLock();
  }
}
