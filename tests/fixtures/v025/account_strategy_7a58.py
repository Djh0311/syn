"""Magpie's account routing strategies, applied once per new session.

AGY and Codex do not go through Magpie's gateway: their entries pick an account
when a new session or thread starts, and an existing one never moves. The
strategy and the account order are Magpie's own settings for the subscription
(providers.json: ``routing`` and ``accountOrder``), so the panel, Magpie's own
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


def rank(cands, routing, current_pos=None, size=None):
    """Order the eligible candidates for one new session, best first.

    ``cands``: dicts with ``pos`` (place in Magpie's order), ``left`` (percent
    left in the quota this session draws on, None when unknown) and ``pace``
    (left divided by hours to the furthest reset, None when unknown).
    ``current_pos``: the place of the account the last new session took, for
    用完再换 and 轮流, even when that account can't take this one.
    ``size``: how many accounts the order has (for going round it).
    Returns [(cand, why)]; ``why`` is a short code the panel puts in words.
    """
    strategy = effective(routing)
    by_pos = sorted(cands, key=lambda c: c['pos'])
    if not by_pos:
        return []
    size = max(size or 0, by_pos[-1]['pos'] + 1)
    most_left = sorted(by_pos, key=lambda c: (c['left'] is None, -(c['left'] or 0), c['pos']))

    def round_from(start):
        # Going round the order from the place after ``start``.
        return sorted(by_pos, key=lambda c: (c['pos'] - start - 1) % size)

    if strategy == 'order':
        return [(c, 'order') for c in by_pos]
    if strategy == 'usage':
        return [(c, 'most_left') for c in most_left]
    if strategy == 'pace':
        def key(c):
            full = c['left'] is not None and c['left'] <= 100 - PACE_FULL
            return (full, c['pace'] is None, -(c['pace'] or 0), c['pos'])
        return [(c, 'pace') for c in sorted(by_pos, key=key)]
    if strategy == 'drain':
        if current_pos is None:
            return [(c, 'order') for c in by_pos]
        here = next((c for c in by_pos if c['pos'] == current_pos), None)
        rest = [c for c in round_from(current_pos) if c is not here]
        return ([(here, 'current')] if here else []) + [(c, 'next') for c in rest]
    if strategy == 'rotate':
        if current_pos is None:
            return [(c, 'order') for c in by_pos]
        return [(c, 'next') for c in round_from(current_pos)]
    # 智能: the first that can take sessions keeps them while it has quota to
    # spare; when it runs low, the one with the most left takes over.
    head = by_pos[0]
    if head['left'] is None or head['left'] >= SMART_LOW:
        return [(head, 'first')] + [(c, 'most_left') for c in most_left if c is not head]
    return [(c, 'most_left') for c in most_left]


def rank_modern(cands, routing, current_pos=None, size=None, explicit_order=False, bootstrap_carbon=False):
    """Order modern-capable AGY candidates for a new session."""
    if not cands:
        return []
    eff = effective(routing)
    has_modern_first = any((c.get('account') or {}).get('first') is True for c in cands)
    if eff != '' or explicit_order or has_modern_first or len(cands) == 1:
        return rank(cands, routing, current_pos=current_pos, size=size)
    by_pos = sorted(cands, key=lambda c: c['pos'])
    known_lefts = [c['left'] for c in by_pos if c['left'] is not None]
    best_left = max(known_lefts) if known_lefts else None
    if bootstrap_carbon:
        carbon_ok = [
            c for c in by_pos
            if c.get('cap', 0) >= 2
            and (c['left'] is None or (c['left'] >= SMART_LOW and (best_left is None or best_left - c['left'] <= CARBON_HEADROOM_GAP)))
        ]
        if carbon_ok:
            carbon_best = sorted(carbon_ok, key=lambda c: (c['left'] is None, -(c['left'] or 0), c['pos']))[0]
            why_head = 'first' if len(carbon_ok) == 1 else 'most_left'
            rest = sorted(
                [c for c in by_pos if c is not carbon_best],
                key=lambda c: (c['left'] is None, -(c['left'] or 0), c.get('cap', 0), c['pos']),
            )
            return [(carbon_best, why_head)] + [(c, 'most_left') for c in rest]
    ranked = sorted(
        by_pos,
        key=lambda c: (c['left'] is None, -(c['left'] or 0), c.get('cap', 0), c['pos']),
    )
    return [(c, 'most_left') for c in ranked]
