import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Full 8,628-byte zero-credential Mac/WSL preimage (SHA-256 7a58ceee42647ef3a07aed2cfb16bb25ef853bbbd96dafcb86c557c8205ea92c).
const fixtureDir = path.dirname(fileURLToPath(import.meta.url));
export const fullPreimage7a58 = fs.readFileSync(path.join(fixtureDir, "account_strategy_7a58.py"), "utf8");

// Frozen 4,666-byte selector-only excerpt (SHA-256 7682c041a560ebc5d4ff10c4d23e697f1064a14205743eb735f3f9cdb5359b3b).
export const overridesV1 = `"""Magpie's account routing strategies, applied once per new session.

AGY and Codex do not go through Magpie's gateway: their entries pick an account
when a new session or thread starts, and an existing one never moves. The
strategy and the account order are Magpie's own settings for the subscription
(providers.json: routing and accountOrder), so the panel, Magpie's own
pages and the entries all show and act on one setting. The names and wording
follow Magpie's own (its Routing page); 智能 is Magpie's default, an empty value.

Only the strategies that mean something for one pick per new session run here.
Another value Magpie may hold (by weight, free or speed first, a plugin's) runs
as 智能 and is reported as such.
"""
import json
from pathlib import Path

NAMES = {
    '': '智能',
    'order': '按顺序',
    'drain': '用完再换',
    'rotate': '轮流',
    'usage': '用量少的优先',
    'pace': '到期前用完',
}
# Magpie's own one-line descriptions, in plain Chinese.
DESCRIPTIONS = {
    '': '额度充足时都给第一个；快用完（剩不到 20%）时由剩余最多的接手。',
    'order': '先用第一个；它用完、被限流或出错时，由下一个接手。',
    'drain': '一直用同一个直到用完，再换下一个并留在那里，前面的恢复了也不切回去。',
    'rotate': '每个新会话轮流交给下一个，均摊负载。',
    'usage': '每次给已用比例最低的那个。',
    'pace': '优先用“剩余额度 ÷ 距重置小时数”最高的，少浪费重置时作废的额度；用到 90% 以上的最后才用。',
}
# Strategies whose account order matters (the panel shows the order only then).
ORDERED = ('', 'order', 'drain')
# 智能: the first in order keeps new sessions while it has at least this much left.
SMART_LOW = 20
# 智能（未显式排现代号时）: 新建 Gemini 未定模会话若 Carbon 账号健康且与最高现代账号差距不超过该值，优先选用以免切 Carbon 重启。
CARBON_HEADROOM_GAP = 10
# 到期前用完: one used this much or more goes last, as Magpie's pace does.
PACE_FULL = 90


# Syn selector overrides v1
class _SynOrder(list):
    pass

def _syn_settings():
    import os
    try:
        file = Path(os.environ.get("SYN_SELECTOR_OVERRIDES") or Path.home() / ".syn-v2/modules/account-gateway/selector-overrides.json")
        data = json.loads(file.read_text())
        for key in ("order", "excluded"):
            for users in data.get(key, {}).values():
                if not isinstance(users, list) or not all(isinstance(u, str) for u in users):
                    return {}
        return data
    except Exception:
        return {}

def excluded_accounts(provider_id):
    return {u.lower() for u in _syn_settings().get("excluded", {}).get(provider_id, [])}

def provider_setting(config_dir, provider_id):
    routing, original = _magpie_provider_setting(config_dir, provider_id)
    order = _SynOrder(u.lower() for u in _syn_settings().get("order", {}).get(provider_id, original))
    order.excluded = excluded_accounts(provider_id)
    return routing, order

def _magpie_provider_setting(config_dir, provider_id):
    """(routing, [user, lowercased, in Magpie's order]) for one subscription.

    A missing or unreadable providers.json, or a provider without settings,
    is Magpie's default: 智能 and no explicit order.
    """
    try:
        data = json.loads((Path(config_dir) / 'providers.json').read_text())
    except (OSError, ValueError):
        return '', []
    for p in (data.get('providers') or []) if isinstance(data, dict) else []:
        if isinstance(p, dict) and p.get('id') == provider_id:
            routing = p.get('routing') if isinstance(p.get('routing'), str) else ''
            order = [str(u).strip().lower() for u in (p.get('accountOrder') or []) if isinstance(u, str) and u.strip()]
            return routing, order
    return '', []


def effective(routing):
    """The strategy actually run for a new-session pick."""
    return routing if routing in NAMES else ''


def ordered(items, order, user, first):
    """Accounts in Magpie's order: accountOrder when set (others after, as
    recorded), else the account marked first, then the recorded order."""
    excluded = getattr(order, "excluded", set())
    indexed = [(i, item) for i, item in enumerate(items) if user(item).lower() not in excluded]
    if order:
        place = {u: i for i, u in enumerate(order)}
        indexed.sort(key=lambda p: (place.get(user(p[1]), len(order)), p[0]))
    else:
        indexed.sort(key=lambda p: (0 if first(p[1]) else 1, p[0]))
    return [item for _, item in indexed]

`;

export const unpatched = overridesV1
  .replace(/# Syn selector overrides v1[\s\S]*?def _magpie_provider_setting/, "def provider_setting")
  .replace(/    excluded = getattr[^\n]*\n    indexed = [^\n]*/, "    indexed = list(enumerate(items))");

export const unpatchedFull7a58 = fullPreimage7a58
  .replace(/# Syn selector overrides v1[\s\S]*?def _magpie_provider_setting/, "def provider_setting")
  .replace(/    excluded = getattr[^\n]*\n    indexed = [^\n]*/, "    indexed = list(enumerate(items))");

export const bothMarkers = fullPreimage7a58
  .replace(
    `def provider_setting(config_dir, provider_id):
    routing, original = _magpie_provider_setting(config_dir, provider_id)
    order = _SynOrder(u.lower() for u in _syn_settings().get("order", {}).get(provider_id, original))
    order.excluded = excluded_accounts(provider_id)
    return routing, order`,
    `def provider_setting(config_dir, provider_id):
    routing, original = _magpie_provider_setting(config_dir, provider_id)
    snap = _syn_settings()
    order = _SynOrder(u.lower() for u in snap.get("order", {}).get(provider_id, original))
    order.excluded = {u.lower() for u in snap.get("excluded", {}).get(provider_id, [])}
    locked_map = snap.get("locked")
    locked_id = locked_map.get(provider_id) if isinstance(locked_map, dict) else None
    order.locked = locked_id.strip().lower() if isinstance(locked_id, str) and locked_id.strip() else None
    # Read strategy only when the kernel and the launcher use the own backend.
    import os
    mode = os.environ.get("SYN_GATEWAY_BACKEND")
    if not mode:
        try:
            data_dir = Path(os.environ.get("SYN_V2_DATA_DIR") or Path.home() / ".syn-v2")
            overrides = Path(os.environ.get("SYN_SELECTOR_OVERRIDES") or data_dir / "modules/account-gateway/selector-overrides.json")
            mode = json.loads((overrides.parents[2] / "settings.json").read_text()).get("gatewayBackend")
        except (OSError, ValueError, IndexError, AttributeError):
            pass
    if mode == "own" and provider_id in ("antigravity", "codex"):
        strategies = snap.get("strategy")
        value = strategies.get(provider_id) if isinstance(strategies, dict) else None
        if value in ("", "order", "drain", "rotate", "usage", "pace"):
            routing = value
    order.strategy = routing
    return routing, order
# Syn selector strategy v1`,
  )
  .replace(
    /def _syn_settings\(\):[\s\S]*?(?=\ndef excluded_accounts\()/,
    `def _syn_settings():
    import os
    data_dir = Path(os.environ.get("SYN_V2_DATA_DIR") or Path.home() / ".syn-v2")
    file = Path(os.environ.get("SYN_SELECTOR_OVERRIDES") or data_dir / "modules/account-gateway/selector-overrides.json")
    backups = []
    if file.parent.name == "account-gateway" and file.parent.parent.name == "modules":
        directory = file.parents[2] / "gateway" / "backups"
        backups = [directory / "latest-selector.json", *sorted(directory.glob("[0-9]*-*.json"), reverse=True)]
    damaged = False
    for candidate in [file, *backups]:
        try:
            data = json.loads(candidate.read_text())
            if not isinstance(data, dict):
                raise ValueError()
            for key in ("order", "excluded"):
                if not isinstance(data.get(key), dict) or any(
                    not isinstance(users, list) or not all(isinstance(u, str) for u in users)
                    for users in data[key].values()
                ):
                    raise ValueError()
            if "strategy" in data:
                st = data["strategy"]
                if not isinstance(st, dict) or any(
                    k not in ("antigravity", "codex") or not isinstance(v, str) or v not in ("", "order", "drain", "rotate", "usage", "pace")
                    for k, v in st.items()
                ):
                    raise ValueError()
            if "locked" in data:
                lk = data["locked"]
                if not isinstance(lk, dict) or any(
                    not isinstance(k, str) or not isinstance(v, str)
                    for k, v in lk.items()
                ):
                    raise ValueError()
            return data
        except FileNotFoundError:
            continue
        except (OSError, ValueError, TypeError, AttributeError):
            if candidate == file or candidate.name == "latest-selector.json":
                damaged = True
    if damaged:
        raise RuntimeError("选号配置损坏，暂停借号") from None
    return {}
`,
  )
  .replace(
    '    excluded = getattr(order, "excluded", set())\n    indexed = [(i, item) for i, item in enumerate(items) if user(item).lower() not in excluded]',
    '    excluded = getattr(order, "excluded", set())\n    locked = getattr(order, "locked", None)\n    indexed = [(i, item) for i, item in enumerate(items) if user(item).lower() not in excluded and (not locked or user(item).lower() == locked)]',
  );

export const drifted = bothMarkers.replace('if mode == "own"', 'if mode == "unexpected"');
