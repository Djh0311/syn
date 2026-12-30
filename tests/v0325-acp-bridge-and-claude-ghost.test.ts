import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import {
  candidateAgyPatchedFile,
  detectAgyMigration,
  patchNativePython,
} from "../scripts/switch-lenny-native-patches.mjs";
import { claudeQuota } from "../src/infra/gateway/quotas";
import type { GatewayBackend } from "../src/kernel/gateway/backend";
import { GatewayService, localClaudeQuota } from "../src/kernel/gateway/gatewayService";
import type { AcpEntryDescriptor } from "../src/shared/protocol";
import { sanitizedAgyUpstreamFiles } from "./fixtures/v025/agyLauncherFixtures";

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * Full synthetic upstream acp_bridge.py containing all v0.2.5 + no-hold + v0.3.25 anchors
 * (including explicit session/set_config_option split & reply anchors) so we can test
 * patch idempotency, strict 5-anchor validation, and real Python runtime behavior.
 */
const SYNTHETIC_UPSTREAM_ACP_BRIDGE = `import json
import os
import subprocess
import sys
import threading
import time
import agy_account_router

REAL_BIN = os.environ.get("AGY_ACP_REAL_BIN") or "/bin/true"
HARNESS_BIN = os.environ.get("ANTIGRAVITY_HARNESS_PATH") or "/nonexistent/harness"
EFFORT_SUFFIXES = ("xhigh", "high", "medium", "low")

class MigrationError(Exception):
    pass

class Bridge:
    def __init__(self):
        self.runtime_kind = os.environ.get("AGY_RUNTIME_KIND") or "cli"
        self.active_email = None
        self.gemini_home = None
        self.session_id = "sid-demo-1"
        self.proc = None
        self.in_turn = False
        self.pending_server_ids = set()
        self.waiters = {}
        self.router_lock = threading.RLock()
        self.state_lock = threading.RLock()
        self.io_lock = threading.RLock()
        self._migration_email = None
        self.saw_official_quota = False
        self.held_quota = None
        self.held_end_turn = None
        self.bg_waiting = False
        self.bg_wakeup_seen = False
        self.bg_last_kind = None
        self.bg_open_tools = set()
        self.desired_config = {}
        self.config_values = {}
        self.available_models = []
        self.selection_errors = {}
        self.set_config_reqs = {}
        self.model_effort_reqs = {}
        self.thinking_supported = True
        self.is_probe = False
        self.opening_replacement = False
        self.pending_forced_notice = None
        self.client_messages = []
        self.sync_calls = []
        self.eof_procs = []
        self.proc_writes = []
        self.remembered = []

    @staticmethod
    def _split_model(model_id):
        if not isinstance(model_id, str):
            return model_id, None
        for suffix in EFFORT_SUFFIXES:
            dash = "-" + suffix
            if model_id.endswith(dash) and len(model_id) > len(dash):
                return model_id[:-len(dash)], suffix
        return model_id, None

    def _config_params(self, cid, value):
        return {"sessionId": self.session_id, "configId": cid, "value": value}

    def remember_config(self, cid, val):
        self.remembered.append((cid, val))

    def emit_notice(self, text):
        self.client_messages.append({"notice": text})

    def _observe_options(self, result):
        if not isinstance(result, dict):
            return
        models = (result.get("models") or {}).get("availableModels")
        if isinstance(models, list) and models:
            self.available_models = models

    def _reconcile_config(self, result, values, accepted=None):
        if not isinstance(result, dict):
            return
        ids = {o.get('category') or o.get('id') for o in result.get('configOptions') or [] if isinstance(o, dict)}
        if 'model' in ids and 'mode' in ids and not ids & {'thinking_level', 'thought_level'}:
            values.pop('thinking_level', None)
        for opt in result.get("configOptions") or []:
            if isinstance(opt, dict):
                cid = opt.get("category") or opt.get("id")
                if cid and opt.get("currentValue") is not None:
                    values[cid] = opt.get("currentValue")
        cur_model = (result.get("models") or {}).get("currentModelId")
        if cur_model:
            values["model"] = cur_model

    def _require_selection(self, values, cid, expected):
        if values.get(cid) != expected:
            raise MigrationError("AGY 未确认所选 %s: %s" % (cid, expected))

    def _selection_error(self, cid, value):
        return "AGY 账号不支持所选 %s: %s" % (cid, value)

    def check_prompt_selection(self):
        for cid, wanted in list(self.desired_config.items()):
            if cid in self.selection_errors and self.selection_errors.get(cid) == wanted:
                raise MigrationError(self._selection_error(cid, wanted))
            self._require_selection(self.config_values, cid, wanted)

    def _sync_call(self, method, params, proc=None):
        self.sync_calls.append((method, dict(params)))
        reply = self._fake_rpc(method, params, proc=proc)
        if isinstance(reply, dict) and "error" in reply:
            unavailable = None
            err_msg = str((reply.get("error") or {}).get("message") or "")
            if "not available" in err_msg.lower() or "unavailable" in err_msg.lower():
                unavailable = err_msg
            if True:
                raise MigrationError("rpc error (%s, code %s)" % (method, reply['error'].get('code')))
        return reply

    def _fake_rpc(self, method, params, proc=None):
        return {"jsonrpc": "2.0", "result": {}}

    def _replay_config_sync(self, stage: dict, wanted: dict, skip_ids=None) -> None:
        skip = set(skip_ids or ())
        if not self.session_id:
            return
        for cid, send_val in wanted.items():
            if cid in skip:
                continue
            reply = self._sync_call("session/set_config_option", self._config_params(cid, send_val))
            self._reconcile_config(reply.get("result") or {}, stage, (cid, send_val))

    def _rewrite_and_write(self, msg_id, proc=None):
        if True:
            if True:
                replayed = set()
                for cid, value in list(self.desired_config.items()):
                    replayed.add(cid)
        return replayed

    def _backend_eof(self, proc):
        self.eof_procs.append(proc)

    def _record_terminal_usage(self, msg):
        pass

    def _forward_msg(self, msg):
        self.client_messages.append(msg)

    def _handle_end_turn(self, msg, confirmed_end=True):
        if True:
            if confirmed_end and not (self.saw_official_quota and self.held_quota is not None):
                self._forward_msg(msg)

    def _bg_hold_tick(self, release, idle, wait_max):
        if True:
            if True:
                if release is not None:
                    self.held_end_turn = None

    def _popen(self, gemini_home: str, block_browser: bool, passthrough: bool = False):
        if (passthrough or not isinstance(gemini_home, str)
                or not os.path.isabs(gemini_home) or not os.path.isdir(gemini_home)):
            raise MigrationError("Managed AGY requires an explicit account HOME")
        env = os.environ.copy()
        env["AGY_ACP_FORCE_FILE_STORAGE"] = "1"
        env["GEMINI_HOME"] = gemini_home
        return subprocess.Popen([REAL_BIN], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env)

    def _adopt_identity(self, email: str, home: str, allow_rebind: bool = False) -> None:
        self.active_email = email
        self.gemini_home = home

    def _session_account(self, sid, purpose: str, state: dict):
        saved = (state.get("session_accounts") or {}).get(sid) if sid else None
        return self.active_email or saved

    def _switch_to(self, email: str, home: str):
        self._adopt_identity(email, home)

    def _handle_line(self, proc, raw: bytes) -> None:
        msg = json.loads(raw.decode("utf-8"))
        mid = msg.get("id")
        msg_id = mid
        forced_config = None
        if mid is not None and msg.get("method"):
            self.write_client(msg)
            return
        if self._migration_email:
            self.write_client(msg)
            return
        if False:
            pass
        elif msg_id in self.set_config_reqs and isinstance(msg.get("result"), dict):
            req_cid, req_val = self.set_config_reqs.pop(msg_id)
            if forced_config:
                req_cid, req_val = forced_config
            self._reconcile_config(msg.get("result") or {}, self.config_values, (req_cid, req_val))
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
        return True

    def begin_turn(self, req_id, raw_line, allow_failover=False):
        self.in_turn = True

    def _refuse_prompt(self, req_id, sid, message):
        self.last_refused = message

    def _write_proc(self, raw_line):
        self.proc_writes.append(raw_line)

    def write_client(self, msg):
        self.client_messages.append(msg)

def resume_session(bridge, sid):
    model = None
    if True:
        if True:
            if True:
                if True:
                    saved = agy_account_router.get_session_model(sid)
                    if saved:
                        model = saved
                        bridge.desired_config["model"] = saved
                    thinking = agy_account_router.get_session_thinking(sid)
                    if thinking:
                        bridge.desired_config["thinking_level"] = thinking
    return model

def handle_client_line(bridge, raw_line):
    msg = json.loads(raw_line)
    req_id = msg.get("id")
    method = msg.get("method")
    params = msg.get("params") or {}
    prompt_sid = params.get("sessionId") or bridge.session_id
    try:
        if method == "session/prompt":
            if True:
                bridge.begin_turn(req_id, raw_line, allow_failover=False)
        elif method in ('session/set_config_option', 'session/set_model'):
            cid = 'model' if method == 'session/set_model' else params.get('configId')
            val = params.get('modelId') if method == 'session/set_model' else params.get('value')
            if cid and val is not None:
                if req_id is not None:
                    bridge.set_config_reqs[req_id] = (cid, val)
                bridge.desired_config[cid] = val
    except MigrationError as exc:
        bridge._refuse_prompt(req_id, prompt_sid, str(exc))
        return
    bridge._write_proc(raw_line)
`;

function pyCompileFile(filePath: string) {
  const res = spawnSync("python3", ["-I", "-B", "-m", "py_compile", filePath], {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", PYTHONDONTWRITEBYTECODE: "1" },
  });
  expect(res.error).toBeUndefined();
  expect(res.status, res.stderr || res.stdout).toBe(0);
}

describe("V4 acp_bridge.py v0.3.25 补丁幂等性、5 锚点严格校验与真实 Python 运行时行为", () => {
  it("上游未打补丁与 v0.2.5/v0.3.24 旧补丁样本执行 patchNativePython 1 次与 2 次字节级一致且过 py_compile，detectAgyMigration 识别旧补丁为 pending", () => {
    const dir = makeTempDir("syn-v0325-acp-patch-");

    const onceFromUpstream = patchNativePython("adapters/agy/acp_bridge.py", SYNTHETIC_UPSTREAM_ACP_BRIDGE, {
      requirePopenAnchor: true,
    });
    const twiceFromUpstream = patchNativePython("adapters/agy/acp_bridge.py", onceFromUpstream, {
      requirePopenAnchor: true,
    });
    expect(twiceFromUpstream).toBe(onceFromUpstream);
    expect(onceFromUpstream).toContain("SYN_AGY_SYNC_ERR_DETAIL_V0325");
    expect(onceFromUpstream).toContain("SYN_AGY_REPLAY_SYNC_V0325");
    expect(onceFromUpstream).toContain("SYN_AGY_REWRITE_REPLAY_V0325");
    expect(onceFromUpstream).toContain("SYN_AGY_RECONCILE_EMPTY_V0325");
    expect(onceFromUpstream).toContain("SYN_AGY_RESUME_SPLIT_V0325");
    expect(onceFromUpstream).toContain("SYN_AGY_EXPLICIT_SWITCH_V0325");
    expect(onceFromUpstream).toContain("SYN_AGY_EXPLICIT_ERROR_V0325");
    expect(onceFromUpstream).toContain("SYN_AGY_CHECK_PROMPT_SELECTION_V0325");
    expect(onceFromUpstream).toContain("SYN_AGY_SET_CONFIG_SPLIT_V0325");

    const pyUpstreamPatched = path.join(dir, "acp_bridge_upstream.py");
    fs.writeFileSync(pyUpstreamPatched, onceFromUpstream, "utf8");
    pyCompileFile(pyUpstreamPatched);

    const patchWithOpts = patchNativePython as (
      file: string,
      source: string,
      options?: { requirePopenAnchor?: boolean; includeNoHold?: boolean; includeV0325?: boolean },
    ) => string;
    const v0324Sample = patchWithOpts("adapters/agy/acp_bridge.py", SYNTHETIC_UPSTREAM_ACP_BRIDGE, {
      requirePopenAnchor: true,
      includeV0325: false,
    });
    const v025BaseSample = patchWithOpts("adapters/agy/acp_bridge.py", SYNTHETIC_UPSTREAM_ACP_BRIDGE, {
      requirePopenAnchor: true,
      includeNoHold: false,
      includeV0325: false,
    });
    expect(v0324Sample).not.toContain("SYN_AGY_REPLAY_SYNC_V0325");

    for (const legacySample of [v0324Sample, v025BaseSample]) {
      const onceFromLegacy = patchNativePython("adapters/agy/acp_bridge.py", legacySample, {
        requirePopenAnchor: true,
      });
      const twiceFromLegacy = patchNativePython("adapters/agy/acp_bridge.py", onceFromLegacy, {
        requirePopenAnchor: true,
      });
      expect(twiceFromLegacy).toBe(onceFromLegacy);
      const pyLegacy = path.join(dir, "acp_bridge_legacy.py");
      fs.writeFileSync(pyLegacy, onceFromLegacy, "utf8");
      pyCompileFile(pyLegacy);

      const candidate = candidateAgyPatchedFile("adapters/agy/acp_bridge.py", legacySample);
      expect(candidate.version).toBe("v0.2.4-lease-patch");
      expect(candidate.text).toBe(onceFromUpstream);
    }

    const lennyRoot = path.join(dir, "lenny-v0324");
    for (const [rel, raw] of Object.entries(sanitizedAgyUpstreamFiles)) {
      if (rel === "scripts/runtime.py") continue;
      const content =
        rel === "adapters/agy/acp_bridge.py"
          ? v0324Sample
          : patchNativePython(rel, raw, { requirePopenAnchor: true });
      const target = path.join(lennyRoot, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content, { mode: rel.startsWith("scripts/") ? 0o755 : 0o644 });
    }
    const detection = detectAgyMigration(lennyRoot);
    expect(detection.state).toBe("pending");
    expect(detection.state).not.toBe("drifted");
  });

  it("P2-5 严格 5 锚点校验：缺失 5 处锚点中任意 1 处（仅命中 4 处）均抛出漂移错误，detectAgyMigration 绝不判为 matched", () => {
    const dir = makeTempDir("syn-v0325-acp-5anchors-");
    const anchorMutations: Array<{ name: string; target: string; replacement: string }> = [
      {
        name: "missing-sync-err-anchor",
        target: `raise MigrationError("rpc error (%s, code %s)" % (method, reply['error'].get('code')))`,
        replacement: `raise MigrationError("other rpc error %s" % method)`,
      },
      {
        name: "missing-replay-sync-anchor",
        target: `def _replay_config_sync(self, stage: dict, wanted: dict, skip_ids=None) -> None:`,
        replacement: `def _replay_config_sync_v2(self, stage: dict, wanted: dict) -> None:`,
      },
      {
        name: "missing-rewrite-replay-anchor",
        target: `                replayed = set()\n`,
        replacement: `                replayed_ids = set()\n`,
      },
      {
        name: "missing-reconcile-empty-anchor",
        target: `        if 'model' in ids and 'mode' in ids and not ids & {'thinking_level', 'thought_level'}:\n`,
        replacement: `        if 'model' in ids and 'mode' in ids and False:\n`,
      },
      {
        name: "missing-resume-split-anchor",
        target: `                    thinking = agy_account_router.get_session_thinking(sid)\n`,
        replacement: `                    thinking = None\n`,
      },
    ];

    for (const mut of anchorMutations) {
      expect(SYNTHETIC_UPSTREAM_ACP_BRIDGE).toContain(mut.target);
      const brokenUpstream = SYNTHETIC_UPSTREAM_ACP_BRIDGE.replace(mut.target, mut.replacement);
      expect(() =>
        patchNativePython("adapters/agy/acp_bridge.py", brokenUpstream, { requirePopenAnchor: true }),
      ).toThrow();
      expect(() => candidateAgyPatchedFile("adapters/agy/acp_bridge.py", brokenUpstream)).toThrow();

      // 放入完整 lennyRoot 检测：绝不得判为 matched
      const lennyRoot = path.join(dir, mut.name);
      for (const [rel, raw] of Object.entries(sanitizedAgyUpstreamFiles)) {
        if (rel === "scripts/runtime.py") continue;
        const content =
          rel === "adapters/agy/acp_bridge.py"
            ? brokenUpstream
            : patchNativePython(rel, raw, { requirePopenAnchor: true });
        const target = path.join(lennyRoot, rel);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content, { mode: rel.startsWith("scripts/") ? 0o755 : 0o644 });
      }
      const det = detectAgyMigration(lennyRoot);
      expect(det.state).toBe("drifted");
      expect(det.state).not.toBe("matched");
    }
  });

  it("P1-09A 真实 Python 执行：真实 RPC 错误转换不误报模型不支持、思考档偷偷切走 model 时联合校验失败、显式切带后缀模型且思考档空 {} 成功不返 -32001", () => {
    const dir = makeTempDir("syn-v0325-acp-runtime-");
    const patchedBridge = patchNativePython("adapters/agy/acp_bridge.py", SYNTHETIC_UPSTREAM_ACP_BRIDGE, {
      requirePopenAnchor: true,
    });

    fs.writeFileSync(
      path.join(dir, "agy_account_router.py"),
      `SAVED_MODELS = {}
SAVED_THINKING = {}
def get_session_model(sid):
    return SAVED_MODELS.get(sid)
def get_session_thinking(sid):
    return SAVED_THINKING.get(sid)
def load_router_state():
    return {}
def select_and_prepare_account(**kw):
    return None, ""
`,
      "utf8",
    );
    fs.writeFileSync(path.join(dir, "acp_bridge.py"), patchedBridge, "utf8");

    const runnerScript = `
import json, sys
sys.path.insert(0, sys.argv[1])
import agy_account_router
import acp_bridge

out = {}

# 1a. resume 拆分旧模型后缀 gemini-4-neon-xhigh -> model="gemini-4-neon", thinking_level="xhigh"
agy_account_router.SAVED_MODELS["sid-1"] = "gemini-4-neon-xhigh"
agy_account_router.SAVED_THINKING["sid-1"] = None
b1 = acp_bridge.Bridge()
res_model_1 = acp_bridge.resume_session(b1, "sid-1")
out["resume_split"] = {
    "returned_model": res_model_1,
    "desired_config": dict(b1.desired_config),
}

# 1b. resume 已有显式 saved thinking 时不覆盖
agy_account_router.SAVED_MODELS["sid-2"] = "gemini-4-neon-xhigh"
agy_account_router.SAVED_THINKING["sid-2"] = "low"
b2 = acp_bridge.Bridge()
res_model_2 = acp_bridge.resume_session(b2, "sid-2")
out["resume_preserve_explicit_thinking"] = {
    "returned_model": res_model_2,
    "desired_config": dict(b2.desired_config),
}

# 2. _replay_config_sync 先 model 后 thinking_level，且空 {} 返回时不误报 -32001
b3 = acp_bridge.Bridge()
b3._fake_rpc = lambda method, params, proc=None: {"jsonrpc": "2.0", "result": {}}
stage = {}
wanted = {"thinking_level": "high", "model": "gemini-4-neon-xhigh"}
b3._replay_config_sync(stage, wanted)
out["replay_sync"] = {
    "call_order": [c[1]["configId"] for c in b3.sync_calls],
    "call_values": [c[1]["value"] for c in b3.sync_calls],
    "stage": dict(stage),
}

# 3. 真实 RPC 错误转换（经过真实 _sync_call）：上游返回 "backend is not available" 绝不误报模型不支持
brpc = acp_bridge.Bridge()
brpc.desired_config = {"model": "gemini-4-neon", "thinking_level": "high"}
brpc.available_models = [{"modelId": "gemini-4-neon"}, {"modelId": "gemini-4-flash"}]
brpc._fake_rpc = lambda method, params, proc=None: {
    "jsonrpc": "2.0",
    "error": {"code": -32000, "message": "backend is not available"},
}
brpc._rewrite_and_write("req-backend-not-available", proc="fake-proc")
out["rpc_backend_not_available"] = {
    "client_messages": brpc.client_messages,
    "selection_errors": dict(brpc.selection_errors),
}

# 4. 回放设完 model 再设 thinking_level 时，上游偷偷把 model 切走 -> 联合校验检出失败，不伪造恢复成功
bswitch_replay = acp_bridge.Bridge()
bswitch_replay.available_models = [{"modelId": "gemini-4-neon"}, {"modelId": "gemini-4-flash"}]
def _sneaky_switch_rpc(method, params, proc=None):
    cid = params.get("configId")
    if cid == "model":
        return {"jsonrpc": "2.0", "result": {"models": {"currentModelId": "gemini-4-neon"}}}
    if cid == "thinking_level":
        # 上游偷偷把 model 切回了 gemini-4-flash！
        return {
            "jsonrpc": "2.0",
            "result": {
                "models": {"currentModelId": "gemini-4-flash"},
                "configOptions": [{"id": "thinking_level", "currentValue": "high"}],
            },
        }
    return {"jsonrpc": "2.0", "result": {}}

bswitch_replay._fake_rpc = _sneaky_switch_rpc
replay_stage = {}
replay_err = None
try:
    bswitch_replay._replay_config_sync(replay_stage, {"model": "gemini-4-neon", "thinking_level": "high"})
except acp_bridge.MigrationError as exc:
    replay_err = str(exc)

bswitch_rewrite = acp_bridge.Bridge()
bswitch_rewrite.desired_config = {"model": "gemini-4-neon", "thinking_level": "high"}
bswitch_rewrite.available_models = [{"modelId": "gemini-4-neon"}, {"modelId": "gemini-4-flash"}]
bswitch_rewrite._fake_rpc = _sneaky_switch_rpc
bswitch_rewrite._rewrite_and_write("req-joint-drift", proc="fake-proc")
out["joint_drift_check"] = {
    "replay_err": replay_err,
    "rewrite_client_messages": bswitch_rewrite.client_messages,
    "rewrite_eof_procs": bswitch_rewrite.eof_procs,
}

# 5. 显式 session/set_config_option 切带后缀旧模型且思考档返回空 {} -> 成功不返 -32001
bexp = acp_bridge.Bridge()
bexp.available_models = [{"modelId": "gemini-4-neon"}]
bexp._fake_rpc = lambda method, params, proc=None: {"jsonrpc": "2.0", "result": {}}
req_payload = json.dumps({
    "jsonrpc": "2.0",
    "id": "req-explicit-1",
    "method": "session/set_config_option",
    "params": {"sessionId": "sid-demo-1", "configId": "model", "value": "gemini-4-neon-xhigh"},
})
acp_bridge.handle_client_line(bexp, req_payload)
# 模拟上游回复 model 切换结果（思考档将由 _syn_handle_explicit_config_reply 发出并收到空 {}）
model_reply = json.dumps({
    "jsonrpc": "2.0",
    "id": "req-explicit-1",
    "result": {"models": {"currentModelId": "gemini-4-neon"}},
}).encode("utf-8")
bexp._handle_line("fake-proc", model_reply)
out["explicit_switch"] = {
    "sent_to_proc": [json.loads(w.decode("utf-8") if isinstance(w, bytes) else w) for w in bexp.proc_writes],
    "sync_calls": bexp.sync_calls,
    "client_messages": bexp.client_messages,
    "config_values": dict(bexp.config_values),
    "selection_errors": dict(bexp.selection_errors),
}

# 6. 真实不支持模型（available_models 非空且目标不在列表）仍返回 _selection_error 并记录 selection_errors
bu = acp_bridge.Bridge()
bu.desired_config = {"model": "unknown-model-v9"}
bu.available_models = [{"modelId": "gemini-4-neon"}, {"modelId": "gemini-4-flash"}]
bu._fake_rpc = lambda method, params, proc=None: {
    "jsonrpc": "2.0",
    "result": {"models": {"currentModelId": "gemini-4-neon", "availableModels": bu.available_models}},
}
bu._rewrite_and_write("req-unsupported", proc="fake-proc")
out["unsupported_model"] = {
    "client_messages": bu.client_messages,
    "selection_errors": dict(bu.selection_errors),
}

# 7. P1-09A R2 回归：显式 session/set_config_option 首次直接返回 backend is not available 后，下一次提问绝不误报模型不支持（selection_errors 未被污染）
bexp_err = acp_bridge.Bridge()
bexp_err.active_email = "demo@example.invalid"
bexp_err.available_models = [{"modelId": "gemini-4-neon"}, {"modelId": "gemini-4-flash"}]
err_req = json.dumps({
    "jsonrpc": "2.0",
    "id": "req-explicit-err-1",
    "method": "session/set_config_option",
    "params": {"sessionId": "sid-demo-1", "configId": "model", "value": "gemini-4-neon-xhigh"},
})
acp_bridge.handle_client_line(bexp_err, err_req)
err_reply = json.dumps({
    "jsonrpc": "2.0",
    "id": "req-explicit-err-1",
    "error": {"code": -32000, "message": "backend is not available"},
}).encode("utf-8")
bexp_err._handle_line("fake-proc", err_reply)
next_prompt_err = None
try:
    bexp_err.check_prompt_selection()
except acp_bridge.MigrationError as exc:
    next_prompt_err = str(exc)
out["explicit_backend_not_available"] = {
    "client_messages": bexp_err.client_messages,
    "selection_errors": dict(bexp_err.selection_errors),
    "next_prompt_err": next_prompt_err,
}

print(json.dumps(out, ensure_ascii=False))
`;

    const res = spawnSync("python3", ["-I", "-B", "-c", runnerScript, dir], {
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "", PYTHONDONTWRITEBYTECODE: "1" },
    });
    expect(res.error).toBeUndefined();
    expect(res.status, res.stderr || res.stdout).toBe(0);

    const parsed = JSON.parse(res.stdout);

    // 1a/1b: resume split
    expect(parsed.resume_split.returned_model).toBe("gemini-4-neon");
    expect(parsed.resume_split.desired_config).toEqual({
      model: "gemini-4-neon",
      thinking_level: "xhigh",
    });
    expect(parsed.resume_preserve_explicit_thinking.returned_model).toBe("gemini-4-neon");
    expect(parsed.resume_preserve_explicit_thinking.desired_config).toEqual({
      model: "gemini-4-neon",
      thinking_level: "low",
    });

    // 2: replay order & empty {}
    expect(parsed.replay_sync.call_order).toEqual(["model", "thinking_level"]);
    expect(parsed.replay_sync.call_values).toEqual(["gemini-4-neon", "high"]);
    expect(parsed.replay_sync.stage).toEqual({
      model: "gemini-4-neon",
      thinking_level: "high",
    });

    // 3: real RPC error "backend is not available" never misreported as unsupported model
    expect(parsed.rpc_backend_not_available.selection_errors).toEqual({});
    expect(parsed.rpc_backend_not_available.client_messages).toHaveLength(1);
    const rpcErrMsg: string = parsed.rpc_backend_not_available.client_messages[0].error.message;
    expect(rpcErrMsg).toContain("backend is not available");
    expect(rpcErrMsg).not.toContain("不支持所选");

    // 4: sneaky model switch during thinking_level caught by joint verification
    expect(parsed.joint_drift_check.replay_err).toContain("AGY 未确认所选 model: gemini-4-neon");
    expect(parsed.joint_drift_check.rewrite_client_messages).toHaveLength(1);
    expect(parsed.joint_drift_check.rewrite_client_messages[0].error.code).toBe(-32001);
    expect(parsed.joint_drift_check.rewrite_client_messages[0].error.message).toContain("gemini-4-neon");
    expect(parsed.joint_drift_check.rewrite_eof_procs).toEqual(["fake-proc"]);

    // 5: explicit set_config_option with suffixed model + empty {} thinking_level succeeds without -32001
    expect(parsed.explicit_switch.sent_to_proc[0].params.value).toBe("gemini-4-neon");
    expect(parsed.explicit_switch.sync_calls).toEqual([
      ["session/set_config_option", { sessionId: "sid-demo-1", configId: "thinking_level", value: "xhigh" }],
    ]);
    expect(parsed.explicit_switch.client_messages).toHaveLength(1);
    expect(parsed.explicit_switch.client_messages[0].error).toBeUndefined();
    expect(parsed.explicit_switch.client_messages[0].id).toBe("req-explicit-1");
    expect(parsed.explicit_switch.config_values).toEqual({
      model: "gemini-4-neon",
      thinking_level: "xhigh",
    });
    expect(parsed.explicit_switch.selection_errors).toEqual({});

    // 6: genuine unsupported model still triggers _selection_error
    expect(parsed.unsupported_model.selection_errors).toEqual({ model: "unknown-model-v9" });
    expect(parsed.unsupported_model.client_messages).toHaveLength(1);
    expect(parsed.unsupported_model.client_messages[0].error.code).toBe(-32001);
    expect(parsed.unsupported_model.client_messages[0].error.message).toContain("不支持所选 model");
    expect(parsed.unsupported_model.client_messages[0].error.message).toContain("unknown-model-v9");

    // 7: P1-09A R2 — explicit set_config_option returns "backend is not available" -> selection_errors stays clean, next prompt never misreports unsupported model
    expect(parsed.explicit_backend_not_available.selection_errors).toEqual({});
    expect(parsed.explicit_backend_not_available.client_messages).toHaveLength(1);
    expect(parsed.explicit_backend_not_available.client_messages[0].error.message).toContain("backend is not available");
    expect(parsed.explicit_backend_not_available.next_prompt_err).toContain("backend is not available");
    expect(parsed.explicit_backend_not_available.next_prompt_err).not.toContain("不支持所选");
  });
});

describe("V5 假 Claude Team 92% 幽灵清理与 P1-09B 四态交叉矩阵", () => {
  function makeFresh92Record() {
    const readAt = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    return {
      readAt,
      rate_limits: {
        limits: [
          { kind: "session", percent: 8, resets_at: new Date(Date.now() + 4 * 60 * 60 * 1000).toISOString() },
          { kind: "weekly_all", percent: 8, resets_at: new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString() },
        ],
      },
    };
  }

  function makeExpired36hRecord() {
    const readAt = new Date(Date.now() - 36 * 60 * 60 * 1000).toISOString();
    return {
      readAt,
      rate_limits: {
        limits: [
          { kind: "session", percent: 8, resets_at: new Date(Date.now() - 30 * 60 * 60 * 1000).toISOString() },
          { kind: "weekly_all", percent: 8, resets_at: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString() },
        ],
      },
    };
  }

  function makeClaudeEntry(authState?: "ready" | "logged_out"): AcpEntryDescriptor {
    return {
      id: "claude",
      label: "Claude",
      command: "claude",
      installed: true,
      ...(authState ? { authState } : {}),
      models: [{ modelId: "claude-sonnet", name: "Claude Sonnet", enabled: true }],
      capabilities: { nativeCompact: false, mcp: false, loadSession: true, cancel: true },
    };
  }

  function makeGatewayFixture(
    rateLimitRecord: Record<string, unknown> | null,
    loggedIn = false,
  ) {
    const dir = makeTempDir("syn-v0325-claude-ghost-");
    if (rateLimitRecord !== null) {
      const file = path.join(dir, "gateway", "claude-rate-limit.json");
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(rateLimitRecord), "utf8");
    }
    const machine = {
      machineId: "mach-test-claude",
      displayName: "Test Machine",
      hostname: "test-host",
      osKind: "linux" as const,
    };
    const stubBackend: GatewayBackend = {
      kind: "own",
      probeStatus: async () => ({ running: true, port: 3460 }),
      ensureRunning: async () => ({ running: true, port: 3460 }),
      getQuotas: async () => ({
        asOf: new Date().toISOString(),
        machine,
        sources: [],
      }),
      getRouting: async () => ({
        asOf: new Date().toISOString(),
        machine,
        models: [],
        auxiliaryAlerts: [],
      }),
      getEnabledLennyModels: () => null,
      listMcpConnections: async () => [],
      dispose: async () => {},
    } as unknown as GatewayBackend;

    const options = {
      dataDir: dir,
      magpieConfigDir: dir,
      lennyDir: dir,
      machine,
      backend: stubBackend,
      claudeStatusProvider: () => ({ loggedIn }),
    };
    return { dir, options, service: new GatewayService(options) };
  }

  it("P1-09B 四态交叉矩阵（新鲜/36h 过期 × 已登录/已退出）+ 认证未知一致性验证", async () => {
    const fresh92 = makeFresh92Record();
    const expired36h = makeExpired36hRecord();

    // 态 1：新鲜 + 已登录 → health:"ok", remainingPct:92, availableAccounts:1, entries.claude.available:true
    {
      const direct = claudeQuota({ loggedIn: true, subscriptionType: "pro" }, fresh92);
      expect(direct.health).toBe("ok");
      expect(direct.remainingPct).toBe(92);
      expect(direct.accounts.filter((a) => a.available)).toHaveLength(1);

      const { service } = makeGatewayFixture(fresh92, true);
      const state = await service.getRealtimeState([makeClaudeEntry("ready")]);
      const src = state.sources.find((s) => s.source === "claude");
      const entry = state.entries.find((e) => e.id === "claude");
      expect(src?.health).toBe("ok");
      expect(src?.remainingPct).toBe(92);
      expect(src?.availableAccounts).toBe(1);
      expect(entry?.available).toBe(true);
    }

    // 态 2：新鲜 + 已退出 → sources.claude 非 ok / remainingPct:null / availableAccounts:0, entries.claude.available:false（消灭假绿灯！）
    {
      const direct = claudeQuota({ loggedIn: false, subscriptionType: "team" }, fresh92);
      expect(direct.health).not.toBe("ok");
      expect(direct.remainingPct).toBeNull();
      expect(direct.accounts.filter((a) => a.available)).toHaveLength(0);

      const { service, options } = makeGatewayFixture(fresh92, false);
      const passiveLoggedOut = await localClaudeQuota(options, true, "logged_out");
      expect(passiveLoggedOut.health).not.toBe("ok");
      expect(passiveLoggedOut.remainingPct).toBeNull();
      expect(passiveLoggedOut.accounts.filter((a) => a.available)).toHaveLength(0);

      const state = await service.getRealtimeState([makeClaudeEntry("logged_out")]);
      const src = state.sources.find((s) => s.source === "claude");
      const entry = state.entries.find((e) => e.id === "claude");
      expect(src?.health).not.toBe("ok");
      expect(src?.remainingPct).toBeNull();
      expect(src?.availableAccounts).toBe(0);
      expect(entry?.available).toBe(false);
    }

    // 态 3：36h 过期 + 已登录 → accounts[0].available === true 与汇总 availableAccounts === 1 完全一致，entries.claude.available:true
    {
      const direct = claudeQuota({ loggedIn: true, subscriptionType: "team" }, expired36h);
      expect(direct.health).not.toBe("ok");
      expect(direct.health).toBe("unknown");
      expect(direct.stale).toBe(true);
      expect(direct.remainingPct).toBeNull();
      expect(direct.bottleneckPct).toBeNull();
      expect(direct.accounts).toHaveLength(1);
      expect(direct.accounts[0]?.available).toBe(true);

      const { service } = makeGatewayFixture(expired36h, true);
      const state = await service.getRealtimeState([makeClaudeEntry("ready")]);
      const src = state.sources.find((s) => s.source === "claude");
      const entry = state.entries.find((e) => e.id === "claude");
      expect(src?.health).not.toBe("ok");
      expect(src?.stale).toBe(true);
      expect(src?.remainingPct).toBeNull();
      expect(src?.availableAccounts).toBe(1);
      expect(entry?.available).toBe(true);
    }

    // 态 4：36h 过期 + 已退出 → sources.claude 非 ok / remainingPct:null / availableAccounts:0, entries.claude.available:false
    {
      const direct = claudeQuota({ loggedIn: false, subscriptionType: "team" }, expired36h);
      expect(direct.health).not.toBe("ok");
      expect(direct.stale).toBe(true);
      expect(direct.remainingPct).toBeNull();
      expect(direct.accounts.filter((a) => a.available)).toHaveLength(0);

      const { service } = makeGatewayFixture(expired36h, false);
      const state = await service.getRealtimeState([makeClaudeEntry("logged_out")]);
      const src = state.sources.find((s) => s.source === "claude");
      const entry = state.entries.find((e) => e.id === "claude");
      expect(src?.health).not.toBe("ok");
      expect(src?.remainingPct).toBeNull();
      expect(src?.availableAccounts).toBe(0);
      expect(entry?.available).toBe(false);
    }

    // 附加态：认证未知（entry 缺 authState）+ 36h 过期 → sources.claude unknown / stale:true / remainingPct:null / availableAccounts:0, entries.claude.available:false
    {
      const directUnknown = claudeQuota({ loggedIn: false, authUnknown: true }, expired36h);
      expect(directUnknown.health).toBe("unknown");
      expect(directUnknown.stale).toBe(true);
      expect(directUnknown.remainingPct).toBeNull();
      expect(directUnknown.accounts).toHaveLength(0);

      const { service, options } = makeGatewayFixture(expired36h, false);
      const passiveUnknown = await localClaudeQuota(options, true, "unknown");
      expect(passiveUnknown.health).toBe("unknown");
      expect(passiveUnknown.stale).toBe(true);
      expect(passiveUnknown.remainingPct).toBeNull();
      expect(passiveUnknown.accounts).toHaveLength(0);

      const state = await service.getRealtimeState([makeClaudeEntry(undefined)]);
      const src = state.sources.find((s) => s.source === "claude");
      const entry = state.entries.find((e) => e.id === "claude");
      expect(src?.health).not.toBe("ok");
      expect(src?.stale).toBe(true);
      expect(src?.remainingPct).toBeNull();
      expect(src?.availableAccounts).toBe(0);
      expect(entry?.available).toBe(false);
    }

    // 附加态 2（P1-09B R2）：新鲜快照 + 认证未知（authState 未确认）→ health:"unknown", remainingPct:null, availableAccounts:0, entries.claude.available:false
    {
      const directFreshUnknown = claudeQuota({ loggedIn: false, authUnknown: true }, fresh92);
      expect(directFreshUnknown.health).toBe("unknown");
      expect(directFreshUnknown.remainingPct).toBeNull();
      expect(directFreshUnknown.accounts).toHaveLength(0);

      const { service, options } = makeGatewayFixture(fresh92, false);
      const passiveFreshUnknown = await localClaudeQuota(options, true, "unknown");
      expect(passiveFreshUnknown.health).toBe("unknown");
      expect(passiveFreshUnknown.remainingPct).toBeNull();
      expect(passiveFreshUnknown.accounts).toHaveLength(0);

      const state = await service.getRealtimeState([makeClaudeEntry(undefined)]);
      const src = state.sources.find((s) => s.source === "claude");
      const entry = state.entries.find((e) => e.id === "claude");
      expect(src?.health).toBe("unknown");
      expect(src?.remainingPct).toBeNull();
      expect(src?.availableAccounts).toBe(0);
      expect(entry?.available).toBe(false);
    }

    // 附加态 3（P1-09B R2）：新鲜快照 + remainingPct === 0（耗尽）→ entries.claude.available === false
    {
      const freshExhausted = {
        readAt: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
        rate_limits: {
          limits: [
            { kind: "session", percent: 100, resets_at: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString() },
            { kind: "weekly_all", percent: 100, resets_at: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString() },
          ],
        },
      };
      const directExhausted = claudeQuota({ loggedIn: true, subscriptionType: "pro" }, freshExhausted);
      expect(directExhausted.health).toBe("exhausted");
      expect(directExhausted.remainingPct).toBe(0);
      expect(directExhausted.accounts).toHaveLength(1);
      expect(directExhausted.accounts[0]?.available).toBe(false);

      const { service } = makeGatewayFixture(freshExhausted, true);
      const state = await service.getRealtimeState([makeClaudeEntry("ready")]);
      const src = state.sources.find((s) => s.source === "claude");
      const entry = state.entries.find((e) => e.id === "claude");
      expect(src?.health).toBe("exhausted");
      expect(src?.remainingPct).toBe(0);
      expect(src?.availableAccounts).toBe(0);
      expect(entry?.available).toBe(false);
    }
  });
});
