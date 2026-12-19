import fs from "node:fs";
import path from "node:path";
import { patchNativePythonV024 } from "../../../scripts/switch-lenny-native-patches.mjs";

// Clean, sanitized, runnable AGY launcher fixtures matching Lenny's real anchor structure.
// Contains ZERO real user emails, tokens, secrets, or live paths.
export const sanitizedAgyUpstreamFiles: Readonly<Record<string, string>> = {
  "scripts/runtime.py": `import json, os
from pathlib import Path
BASE = Path(__file__).resolve().parents[1]
CONFIG = Path(os.environ.get('MAGPIE_CONFIG_DIR') or (BASE / 'xdg-config/magpie'))
HOME_DIR = Path(os.environ.get('SYN_TEST_USER_HOME') or (BASE / 'user-home'))
LIVE = False

def read(file_path, default=None):
    p = Path(file_path)
    return json.loads(p.read_text(encoding='utf-8')) if p.exists() else default

def save(file_path, value):
    p = Path(file_path)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(value), encoding='utf-8')

def environment():
    return dict(os.environ)

def client_mcp_environment():
    return {}
`,
  "scripts/start_agy.py": `#!/usr/bin/env python3
import os
import subprocess
import sys
from pathlib import Path
from runtime import BASE, CONFIG, HOME_DIR, LIVE, environment, save, read, client_mcp_environment

def main():
    env = environment()
    env.update(client_mcp_environment())
    env['PATH'] = os.environ.get('PATH', '')
    native = read(BASE / 'platform.json', {}).get('agy', {})
    use_cli = native.get('acpMode') == 'cli'
    real = os.environ.get('AGY_ACP_REAL_BIN') or native.get('acp', '')
    root = Path(native.get('stateDir', CONFIG / 'official-agy'))
    homes = Path(native.get('homesDir', root / 'homes'))
    env.update(
        MAGPIE_CONFIG_DIR=str(CONFIG),
        AGY_ACP_REAL_BIN=str(real),
        AGY_PORACODE_DIR=str(root),
        AGY_HOMES_DIR=str(homes),
        AGY_REAL_GEMINI_HOME=str(HOME_DIR / '.gemini'),
        AGY_ROUTER_STATE_PATH=str(root / 'router_state.json'),
        AGY_ROUTER_CONFIG_PATH=str(root / 'router_config.json'),
        AGY_ROUTER_EVENTS_PATH=str(root / 'router_events.jsonl'),
        AGY_ROUTER_FORBID_COCKPIT='1',
        AGY_ROUTER_DISABLE_GLOBAL_SYNC='1',
        AGY_ROUTER_MODULE_DIR=str(BASE / 'adapters/agy'),
        AGY_RUNTIME_KIND='cli' if use_cli else 'registry',
    )
    return env

if __name__ == '__main__':
    print(main().get('SYN_GATEWAY_URL', ''))
`,
  "adapters/agy/magpie_accounts.py": `import datetime
import hashlib
import json
import os
import time
import urllib.request
from pathlib import Path

def read(path, default):
    try:
        return json.loads(Path(path).read_text(encoding='utf-8'))
    except FileNotFoundError:
        return default

def _kept_quotas(config):
    paths=read(Path(__file__).resolve().parents[2]/'platform.json',{}).get('paths',{})
    if paths.get('magpieConfig') != str(config):
        return []
    return []

POOL_NAMES = {'gemini': 'Gemini', 'claude': 'Claude & GPT'}

def install(router):
    config = Path(os.environ['MAGPIE_CONFIG_DIR'])

    def accounts(include_off=False,remember=True):
        return read(config / 'logins.json', [])

    def choose(accs, state, model, now, config=None, exclude_emails=(), burned=None):
        exclude = {e.lower() for e in (exclude_emails or ())}
        eligible = [a for a in accs if not a.get('disabled') and a.get('email', '').lower() not in exclude]
        eligible.sort(key=lambda a: (0 if a.get('first') else 1, a.get('email', '')))
        return {'email': eligible[0]['email'] if eligible else None, 'pool': 'gemini', 'reason': 'selected'}

    original_prepare = router['prepare_account_gemini_home']
    def prepare(a):
        path = original_prepare(a)
        token_path = Path(path) / 'antigravity-acp/acp_token.json'
        token = read(token_path, {})
        token['project_id'] = a.get('project', 'aicode-consumers')
        router['_atomic_write_json'](str(token_path), token)
        return path

    router['load_cockpit_accounts'] = accounts
    router['choose_account'] = choose
    router['prepare_account_gemini_home'] = prepare
    router['_global_sync_enabled'] = lambda: False
    router['_magpie_catalog'] = lambda: [
        {'modelId': m['ID'], 'name': m.get('Name') or m['ID']}
        for a in accounts() for m in a.get('catalog',[])]
`,
  "adapters/agy/agy_account_router.py": `import datetime
import fcntl
import hashlib
import json
import os
import sys
import tempfile
import time
import urllib.parse
import urllib.request
from pathlib import Path

OAUTH_CLIENT_ID = (
    "synthetic-agy-client-id.apps.googleusercontent.com"
)
OAUTH_CLIENT_SECRET = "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ure00"
OAUTH_TOKEN_URI = "https://oauth2.googleapis.com/token"
OAUTH_SCOPES = [
    "https://www.googleapis.com/auth/cloud-platform",
    "https://www.googleapis.com/auth/userinfo.email",
    "https://www.googleapis.com/auth/aicode",
]
DEFAULT_PROJECT_ID = "aicode-consumers"

def _paths() -> dict:
    root = os.environ.get("AGY_PORACODE_DIR") or "/tmp/syn-agy-router-test"
    homes = os.environ.get("AGY_HOMES_DIR") or os.path.join(root, "homes")
    real_gemini = os.environ.get("AGY_REAL_GEMINI_HOME") or os.path.join(root, "real-gemini")
    return {
        "homes": homes,
        "real_gemini": real_gemini,
        "state": os.environ.get("AGY_ROUTER_STATE_PATH") or os.path.join(root, "router_state.json"),
        "config": os.environ.get("AGY_ROUTER_CONFIG_PATH") or os.path.join(root, "router_config.json"),
        "events": os.environ.get("AGY_ROUTER_EVENTS_PATH") or os.path.join(root, "router_events.jsonl"),
    }

def _live_write_blocked(path: str) -> bool:
    return False

def _atomic_write_json(path: str, data: dict, mode: int = 0o600) -> None:
    parent = os.path.dirname(path)
    os.makedirs(parent, exist_ok=True, mode=0o700)
    fd, tmp_path = tempfile.mkstemp(dir=parent, prefix=".tmp_", suffix=".json")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
        os.chmod(tmp_path, mode)
        os.replace(tmp_path, path)
    except Exception:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise

def _account_home_dir(email: str) -> str:
    safe_name = email.replace("@", "_at_").replace("/", "_")
    return os.path.join(_paths()["homes"], safe_name)

def load_router_state() -> dict:
    p = _paths()["state"]
    if os.path.exists(p):
        try:
            return json.loads(Path(p).read_text(encoding="utf-8"))
        except Exception:
            pass
    return {"session_accounts": {}, "account_models": {}, "ineligible_emails": {}}

def update_router_state(mutator):
    state = load_router_state()
    res = mutator(state)
    _atomic_write_json(_paths()["state"], state, mode=0o600)
    return res

def account_blocked(acc: dict, state: dict) -> bool:
    email = acc.get("email") or ""
    if not email or acc.get("disabled"):
        return True
    if email in (state.get("ineligible_emails") or {}):
        return True
    return False

def _read_token_json(path: str) -> dict:
    try:
        with open(path, encoding="utf-8") as handle:
            blob = json.load(handle)
        return blob if isinstance(blob, dict) else {}
    except (OSError, ValueError):
        return {}

def _token_expiry_timestamp(value):
    try:
        dt = datetime.datetime.fromisoformat(value.replace("Z", "+00:00"))
        return int(dt.timestamp()) if dt.tzinfo is not None else None
    except (AttributeError, TypeError, ValueError, OverflowError):
        return None

def _cli_sign_in(home: str, email: str) -> dict:
    blob = _read_token_json(os.path.join(home, "antigravity-cli", "antigravity-oauth-token"))
    token = blob.get("token")
    if (not isinstance(token, dict)
            or str(blob.get("id_token_email") or "").strip().lower() != email.strip().lower()
            or blob.get("auth_method") != "consumer"
            or not token.get("refresh_token") or not isinstance(token.get("access_token"), str)
            or _token_expiry_timestamp(token.get("expiry")) is None):
        return {}
    return blob

def validate_cli_sign_in(home: str, email: str) -> None:
    if not _cli_sign_in(home, email):
        raise RuntimeError("The managed CLI sign-in is missing or has the wrong account")

def _seed_cli_sign_in(home: str, acc: dict) -> None:
    target = os.path.join(home, "antigravity-cli", "antigravity-oauth-token")
    os.makedirs(os.path.dirname(target), exist_ok=True, mode=0o700)
    with open(target + ".lock", "a", encoding="utf-8") as lock_file:
        os.chmod(target + ".lock", 0o600)
        fcntl.flock(lock_file.fileno(), fcntl.LOCK_EX)
        existing = _cli_sign_in(home, acc["email"])
        if existing and existing["token"].get("refresh_token") == acc["token"].get("refresh_token"):
            return
        _atomic_write_json(target, _format_cli_token_blob(acc, include_email=True), mode=0o600)

def ensure_fresh_token(acc: dict, state: dict) -> dict:
    tok = dict(acc.get("token") or {})
    now = int(time.time())
    return dict(acc, token=tok)

def _format_acp_token_blob(acc: dict) -> dict:
    tok = acc["token"]
    expiry_ts = int(tok.get("expiry_timestamp") or 0)
    expiry_iso = datetime.datetime.fromtimestamp(expiry_ts, tz=datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    return {
        "token": tok["access_token"],
        "expiry": expiry_iso,
        "client_id": OAUTH_CLIENT_ID,
        "client_secret": OAUTH_CLIENT_SECRET,
        "refresh_token": tok["refresh_token"],
        "token_uri": OAUTH_TOKEN_URI,
        "scopes": OAUTH_SCOPES,
        "project_id": acc.get("project") or DEFAULT_PROJECT_ID,
    }

def _format_cli_token_blob(acc: dict, include_email: bool = False) -> dict:
    tok = acc["token"]
    expiry_ts = int(tok.get("expiry_timestamp") or 0)
    expiry_iso = datetime.datetime.fromtimestamp(expiry_ts, tz=datetime.timezone.utc).isoformat()
    blob = {
        "token": {
            "access_token": tok["access_token"],
            "token_type": "Bearer",
            "refresh_token": tok["refresh_token"],
            "expiry": expiry_iso,
            "expires_in": int(tok.get("expires_in") or 3599),
        },
        "auth_method": "consumer",
    }
    if include_email:
        blob["id_token_email"] = acc["email"]
    return blob

def prepare_account_gemini_home(acc: dict) -> str:
    email = acc["email"]
    home_dir = _account_home_dir(email)
    os.makedirs(os.path.join(home_dir, "antigravity-acp"), exist_ok=True, mode=0o700)
    os.makedirs(os.path.join(home_dir, "antigravity-cli"), exist_ok=True, mode=0o700)
    acp_token_path = os.path.join(home_dir, "antigravity-acp", "acp_token.json")
    _atomic_write_json(acp_token_path, _format_acp_token_blob(acc), mode=0o600)
    _seed_cli_sign_in(home_dir, acc)
    return home_dir

def _apply_grant_choice(acc: dict, state: dict, now: float):
    cockpit_rt = ((acc.get("token") or {}).get("refresh_token")) or ""
    return None

def _prepare_home(acc: dict, state: dict) -> str:
    _apply_grant_choice(acc, state, time.time())
    fresh = ensure_fresh_token(acc, state)
    home = prepare_account_gemini_home(fresh)
    acc.clear()
    acc.update(fresh)
    return home

def load_cockpit_accounts() -> list:
    return []

def choose_account(accounts, state, model, now, **kw):
    eligible = [a for a in accounts if not account_blocked(a, state)]
    return {"email": eligible[0]["email"] if eligible else None, "pool": "gemini", "reason": "selected"}

def select_and_prepare_account(requested_model=None, session_id=None, purpose="place", persist=True, **kw):
    state = load_router_state()
    accounts = load_cockpit_accounts()
    decision = choose_account(accounts, state, requested_model, time.time())
    chosen = next((a for a in accounts if a.get("email") == decision.get("email")), None)
    if not chosen:
        return None, ""
    home = _prepare_home(chosen, state)
    return chosen, home

def prepare_failover_account(
    email: str,
    session_id=None,
    now=None,
    model=None,
):
    state = load_router_state()
    accounts = load_cockpit_accounts()
    chosen = next((a for a in accounts if a.get("email") == email), None)
    if not chosen or account_blocked(chosen, state):
        return None, ""
    home = _prepare_home(chosen, state)
    return chosen, home

from magpie_accounts import install as _install_magpie
_install_magpie(globals())
`,
  "adapters/agy/acp_bridge.py": `import json
import os
import subprocess
import sys
import threading
import time
import agy_account_router

REAL_BIN = os.environ.get("AGY_ACP_REAL_BIN") or "/bin/true"
HARNESS_BIN = os.environ.get("ANTIGRAVITY_HARNESS_PATH") or "/nonexistent/harness"

class MigrationError(Exception):
    pass

class Bridge:
    def __init__(self):
        self.runtime_kind = os.environ.get("AGY_RUNTIME_KIND") or "cli"
        self.active_email = None
        self.gemini_home = None
        self.session_id = None
        self.proc = None
        self.in_turn = False
        self.pending_server_ids = set()
        self.waiters = {}
        self.router_lock = threading.RLock()
        self.state_lock = threading.RLock()
        self.io_lock = threading.RLock()
        self._migration_email = None

    def _popen(self, gemini_home: str, block_browser: bool, passthrough: bool = False):
        if (passthrough or not isinstance(gemini_home, str)
                or not os.path.isabs(gemini_home) or not os.path.isdir(gemini_home)):
            raise MigrationError("Managed AGY requires an explicit account HOME")
        env = os.environ.copy()
        real = REAL_BIN
        args = list(sys.argv[1:])
        if self.runtime_kind == 'cli' and env.get('AGY_CLI_ACP_BIN'):
            real = env['AGY_CLI_ACP_BIN']
        if self.runtime_kind == 'registry' and env.get('AGY_LEGACY_ACP_BIN'):
            real = env['AGY_LEGACY_ACP_BIN']
            if env.get('AGY_LEGACY_HARNESS'):
                env['ANTIGRAVITY_HARNESS_PATH'] = env['AGY_LEGACY_HARNESS']
            if sys.platform.startswith('linux') and not any(a.startswith('--uid') for a in args):
                args.insert(0, '--uid=')
        if os.path.exists(HARNESS_BIN):
            env.setdefault("ANTIGRAVITY_HARNESS_PATH", HARNESS_BIN)
        env["AGY_ACP_FORCE_FILE_STORAGE"] = "1"
        env["GEMINI_HOME"] = gemini_home
        if block_browser:
            env["BROWSER"] = "/usr/bin/true"
        cmd = [real] + args
        if real.endswith(".py"):
            cmd = [sys.executable, real] + args
        return subprocess.Popen(
            cmd,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=env,
            bufsize=0,
        )

    def _adopt_identity(self, email: str, home: str, allow_rebind: bool = False) -> None:
        self.active_email = email
        self.gemini_home = home

    def _session_account(self, sid, purpose: str, state: dict):
        saved = (state.get("session_accounts") or {}).get(sid) if sid else None
        return self.active_email or saved

    def _switch_to(self, email: str, home: str):
        self._adopt_identity(email, home)
        if self.proc is not None and self.proc.poll() is None:
            self.proc.terminate()
            self.proc.wait(timeout=2)
        self.proc = self._popen(home, block_browser=True)

    def _handle_line(self, proc, raw: bytes) -> None:
        msg = json.loads(raw.decode("utf-8"))
        mid = msg.get("id")
        if mid is not None and msg.get("method"):
            self.write_client(msg)
            return
        if self._migration_email:
            self.write_client(msg)
            return

    def ensure_backend(self, model: str, session_id, purpose: str, req_id, prompt_sid=None) -> bool:
        with self.router_lock:
            acc, home = agy_account_router.select_and_prepare_account(
                requested_model=model, session_id=session_id, purpose=purpose, persist=True
            )
            if not isinstance(acc, dict) or not acc.get("email"):
                return False
            if True:
                self._adopt_identity(acc.get("email"), home)
        self.proc = self._popen(home, block_browser=False)
        return True

    def begin_turn(self, req_id, raw_line, allow_failover=False):
        self.in_turn = True

    def _refuse_prompt(self, req_id, sid, message):
        self.last_refused = message

    def _write_proc(self, raw_line):
        pass

    def write_client(self, msg):
        pass

def handle_client_line(bridge, raw_line):
    msg = json.loads(raw_line)
    req_id = msg.get("id")
    prompt_sid = (msg.get("params") or {}).get("sessionId") or bridge.session_id
    try:
        if msg.get("method") == "session/prompt":
            if True:
                bridge.begin_turn(req_id, raw_line, allow_failover=False)
    except MigrationError as exc:
        bridge._refuse_prompt(req_id, prompt_sid, str(exc))
        return
    bridge._write_proc(raw_line)
`,
};

export function writeAgyLauncherTree(
  lennyRoot: string,
  variant: "unpatched" | "v024",
  modes?: Partial<Record<string, number>>,
): void {
  for (const [rel, raw] of Object.entries(sanitizedAgyUpstreamFiles)) {
    const content =
      variant === "v024" && rel !== "scripts/runtime.py"
        ? patchNativePythonV024(rel, raw)
        : raw;
    const full = path.join(lennyRoot, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true, mode: 0o755 });
    const mode = modes?.[rel] ?? (rel.startsWith("scripts/start_") ? 0o755 : 0o644);
    fs.writeFileSync(full, content, { mode });
    fs.chmodSync(full, mode);
  }
}
