"""Pan-India Zero-ML Auto-Categorisation Engine (categorise-2.0.0, D-176).

Reads the single-source-of-truth `shared/categorise_v2.json` rulebook (mirrored verbatim by
Android Kotlin `CategoryEngine.kt`) and executes a deterministic 6-layer scoring pipeline:
  Layer 0: User's saved overrides (handled by caller: OWNER_txn / OWNER_party / merchant_cache).
  Layer 1: Normalize & de-noise counterparty/VPA text; detect Business QR vs Consumer VPA handles.
  Layer 2: Pan-India Brand Registry (1,100+ brands, longest match + concatenated token matching).
  Layer 3: Weighted Commerce & Regional Indian Stem Scorer (requires threshold + clear margin).
  Layer 4: Structural/channel signals, Business QR guard (never People), Consumer P2P & weak words.
  Layer 5: Structured confidence (`high` | `medium` | `low`) + optional top `suggested` category.
"""

from __future__ import annotations

import json
import re
from collections import defaultdict
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path

RULES_PATH = Path(__file__).resolve().parent / "shared" / "categorise_v2.json"

_VPA_RE = re.compile(r"[a-z0-9._*-]+@[a-z0-9.-]+", re.IGNORECASE)
_ALNUM_RE = re.compile(r"[a-z0-9]+")
_ALPHA_RE = re.compile(r"[a-z]+")
_PHONEPE_QR_RE = re.compile(r"^q\d{4,}$")
_MOBILE_LOCAL_RE = re.compile(r"^(?:91)?[6-9]\d{9}$")
_PERSONAL_LOCAL_RE = re.compile(r"^(?=.*[a-z])[a-z0-9._-]{3,}$")
_TRAILING_STORE_RE = re.compile(r"(?:^|\s)(?:store|branch|unit|no|#)?\s*\d{1,5}$")
_GATEWAY_SEP_RE = re.compile(
    r"^(?:(?:rzp|paytmqr|bharatpe|bqr)(?:[\s*_/-]+|(?=[a-z0-9]))|"
    r"(?:razorpay|pinelabs|cashfree|juspay|billdesk|ccavenue|payu|"
    r"pos|ecom|instamojo|easebuzz|mswipe|ezetap|phonepe|gpay|yespay|fbpe|bil|pyu)[\s*_/-]+)",
    re.IGNORECASE,
)


@dataclass(frozen=True)
class ScoreResult:
    category: str
    rule: str
    confidence: str  # "high" | "medium" | "low"
    suggested: str | None = None


@dataclass(frozen=True)
class RulesV2:
    version: str
    score_threshold: int
    margin_threshold: int
    gateway_prefixes: frozenset[str]
    stop_words: frozenset[str]
    business_qr_prefixes: tuple[str, ...]
    business_qr_handle_substrings: tuple[str, ...]
    consumer_handles: frozenset[str]
    honorifics: frozenset[str]
    not_person_words: frozenset[str]
    channel_rules: dict[str, str]
    hint_rules: dict[str, str]
    structural_signals: tuple[tuple[str, str], ...]
    brand_entries: tuple[tuple[str, str, str], ...]  # (spaced_phrase, compact, slug)
    stems: dict[str, dict[str, int]]  # word -> {slug: weight}
    weak_words: dict[str, str]  # word -> slug
    prefix_stems: tuple[tuple[str, str], ...]  # (prefix, slug)


@lru_cache(maxsize=1)
def load_rules(path: Path = RULES_PATH) -> RulesV2:
    raw = json.loads(path.read_text(encoding="utf-8"))
    brand_entries: list[tuple[str, str, str]] = []
    for slug, names in raw["brands"].items():
        for name in names:
            phrase = " ".join(_ALNUM_RE.findall(name.casefold()))
            compact = phrase.replace(" ", "")
            if phrase and compact:
                brand_entries.append((phrase, compact, slug))

    stem_map: dict[str, dict[str, int]] = defaultdict(dict)
    for slug, words in raw["stems"].items():
        for word, weight in words.items():
            w = word.casefold().strip()
            if w:
                stem_map[w][slug] = int(weight)

    weak_words: dict[str, str] = {}
    for slug, words in raw.get("weak_words", {}).items():
        for word in words:
            weak_words[word.casefold().strip()] = slug

    structural = sorted(
        ((k.casefold().strip(), v) for k, v in raw.get("structural_signals", {}).items()),
        key=lambda kv: -len(kv[0]),
    )
    prefix_stems = tuple(
        sorted(
            ((k.casefold().strip(), v) for k, v in raw.get("prefix_stems", {}).items()),
            key=lambda kv: -len(kv[0]),
        )
    )
    return RulesV2(
        version=raw["version"],
        score_threshold=int(raw.get("score_threshold", 3)),
        margin_threshold=int(raw.get("margin_threshold", 2)),
        gateway_prefixes=frozenset(w.casefold() for w in raw.get("gateway_prefixes", [])),
        stop_words=frozenset(w.casefold() for w in raw.get("stop_words", [])),
        business_qr_prefixes=tuple(w.casefold() for w in raw.get("business_qr_prefixes", [])),
        business_qr_handle_substrings=tuple(
            w.casefold() for w in raw.get("business_qr_handle_substrings", [])
        ),
        consumer_handles=frozenset(w.casefold() for w in raw.get("consumer_handles", [])),
        honorifics=frozenset(w.casefold() for w in raw.get("honorifics", [])),
        not_person_words=frozenset(w.casefold() for w in raw.get("not_person_words", [])),
        channel_rules={k.casefold(): v for k, v in raw.get("channel_rules", {}).items()},
        hint_rules={k.casefold(): v for k, v in raw.get("hint_rules", {}).items()},
        structural_signals=tuple(structural),
        brand_entries=tuple(brand_entries),
        stems=dict(stem_map),
        weak_words=weak_words,
        prefix_stems=prefix_stems,
    )


def _strip_gateway_prefix(text: str) -> str:
    s = text.strip()
    for _ in range(3):
        nxt = _GATEWAY_SEP_RE.sub("", s, count=1).strip()
        if nxt == s:
            break
        s = nxt
    return s


def _is_business_qr_vpa(vpa_local: str, vpa_handle: str, rules: RulesV2) -> bool:
    if not vpa_handle:
        return False
    if any(sub in vpa_handle for sub in rules.business_qr_handle_substrings):
        return True
    if _PHONEPE_QR_RE.fullmatch(vpa_local):
        return True
    return any(vpa_local.startswith(pref) for pref in rules.business_qr_prefixes)


def _is_consumer_personal_vpa(vpa_local: str, vpa_handle: str, rules: RulesV2) -> bool:
    if not vpa_local or not vpa_handle or "*" in vpa_local:
        return False
    if _is_business_qr_vpa(vpa_local, vpa_handle, rules):
        return False
    if vpa_handle not in rules.consumer_handles:
        return False
    return bool(_MOBILE_LOCAL_RE.fullmatch(vpa_local) or _PERSONAL_LOCAL_RE.fullmatch(vpa_local))


def _match_brand(
    name_phrase: str,
    name_tokens: list[str],
    vpa_words: list[str],
    name_compact: str,
    vpa_compact: str,
    rules: RulesV2,
) -> str | None:
    padded = f" {name_phrase} "
    exact_set = set(name_tokens) | set(vpa_words)
    if name_compact:
        exact_set.add(name_compact)
    if vpa_compact:
        exact_set.add(vpa_compact)
    compacts = [c for c in (name_compact, vpa_compact) if c]
    all_words = name_tokens + vpa_words

    best: dict[int, set[str]] = defaultdict(set)
    for phrase, compact, slug in rules.brand_entries:
        hit = f" {phrase} " in padded or compact in exact_set
        if not hit and len(compact) >= 6:
            hit = any(w.startswith(compact) for w in all_words + compacts) or (
                len(compact) >= 7 and any(compact in w for w in all_words)
            )
        elif not hit and len(compact) == 5:
            hit = any(c.startswith(compact) for c in compacts)
        if hit:
            best[len(compact)].add(slug)

    if not best:
        return None
    top_slugs = best[max(best)]
    return next(iter(top_slugs)) if len(top_slugs) == 1 else None


def score_v2(
    counterparty_raw: str | None,
    *,
    channel: str | None = None,
    hints: tuple[str, ...] | list[str] = (),
    direction: str = "debit",
    named_kind: str | None = None,
    extra_business: bool = False,
    rules: RulesV2 | None = None,
) -> ScoreResult:
    """Run the 6-layer deterministic Pan-India categoriser (Layers 1..5)."""
    r = rules or load_rules()
    ch = (channel or "").casefold().strip()
    hint_set = {h.casefold() for h in hints}

    # Channel & explicit hint rules (highest-certainty structural signals).
    if direction == "debit":
        if ch in r.channel_rules:
            slug = r.channel_rules[ch]
            return ScoreResult(slug, f"CH_{ch}", "high", slug)
        for h_key, slug in r.hint_rules.items():
            if h_key in hint_set:
                rule_name = "HINT_fee" if h_key == "bank_charge" else "ROLE_card_bill"
                return ScoreResult(slug, rule_name, "high", slug)

    raw = (counterparty_raw or "").strip()
    if not raw:
        return ScoreResult("uncategorised", "NONE", "low", None)

    lower = raw.casefold()

    # Layer 1: Extract VPA, strip gateway prefixes & trailing store numbers, tokenize.
    vpa_match = _VPA_RE.search(lower)
    vpa = vpa_match.group(0) if vpa_match else ""
    vpa_local, _, vpa_handle = vpa.partition("@")
    name_part = _VPA_RE.sub(" ", lower).strip()
    name_no_gw = _strip_gateway_prefix(name_part)
    # Keep raw name tokens for digit detection before stripping trailing store numbers.
    raw_name_tokens = _ALNUM_RE.findall(name_no_gw)
    has_digits_in_name = any(any(c.isdigit() for c in tok) for tok in raw_name_tokens)
    cleaned_name = _TRAILING_STORE_RE.sub("", name_no_gw).strip() or name_no_gw
    name_tokens = _ALNUM_RE.findall(cleaned_name)
    name_phrase = " ".join(name_tokens)
    name_compact = "".join(name_tokens)

    # Strip gateway prefixes from VPA local part before reading words
    vpa_local_clean = _strip_gateway_prefix(vpa_local)
    vpa_words = [w for w in _ALPHA_RE.findall(vpa_local_clean) if len(w) > 1]
    vpa_compact = "".join(_ALNUM_RE.findall(vpa_local_clean))
    is_business_qr = _is_business_qr_vpa(vpa_local, vpa_handle, r)

    # Structural text signals (FASTag, BBPS, ATM WDL, CC bill, NACH EMI, etc.).
    full_signal_text = f" {name_phrase} {vpa_local.replace('.', ' ').replace('-', ' ')} "
    for sig, slug in r.structural_signals:
        if f" {sig} " in full_signal_text or (len(sig) >= 5 and sig in full_signal_text):
            return ScoreResult(slug, "KNOWN", "high", slug)

    # Layer 2: Pan-India Brand Registry (1,100+ brands).
    brand_hit = _match_brand(name_phrase, name_tokens, vpa_words, name_compact, vpa_compact, r)
    if brand_hit is not None:
        return ScoreResult(brand_hit, "KNOWN", "high", brand_hit)

    # Layer 3: Weighted Commerce & Regional Indian Stem Scorer.
    scores: dict[str, int] = defaultdict(int)
    candidate_words = list(dict.fromkeys(name_tokens + vpa_words))
    matched_stem_words: set[str] = set()
    for word in candidate_words:
        if word in r.stop_words or word in r.weak_words:
            continue
        if word in r.stems:
            for slug, weight in r.stems[word].items():
                scores[slug] += weight
            matched_stem_words.add(word)
            continue
        for pref, slug in r.prefix_stems:
            if len(word) > len(pref) and word.startswith(pref):
                scores[slug] += 4
                matched_stem_words.add(word)
                break

    if ("autopay" in hint_set or "mandate" in hint_set or ch == "autopay") and scores:
        for boost_slug in ("subscriptions", "bills_recharges"):
            if scores.get(boost_slug, 0) > 0:
                scores[boost_slug] += 1

    weak_found = [w for w in candidate_words if w in r.weak_words]
    weak_cats = {r.weak_words[w] for w in weak_found}
    if len(weak_found) >= 2 and len(weak_cats) == 1:
        only = next(iter(weak_cats))
        scores[only] += 4

    ranked = sorted(scores.items(), key=lambda kv: (-kv[1], kv[0]))
    top_slug, top_score = ranked[0] if ranked else (None, 0)
    second_score = ranked[1][1] if len(ranked) > 1 else 0

    if (
        top_slug is not None
        and top_score >= r.score_threshold
        and (top_score - second_score) >= r.margin_threshold
    ):
        conf = "high" if top_score >= 4 else "medium"
        return ScoreResult(top_slug, "KEYWORD", conf, top_slug)

    is_conflict = (
        top_slug is not None
        and second_score > 0
        and (top_score - second_score < r.margin_threshold)
    )
    if is_conflict:
        return ScoreResult("uncategorised", "KW_conflict", "low", top_slug)

    low_suggestion = (
        top_slug if top_score > 0 else (next(iter(weak_cats)) if len(weak_cats) == 1 else None)
    )

    # Layer 4: Owner Person Kind, Business QR Guard, Consumer P2P & Weak Words.
    if direction == "debit" and named_kind == "person":
        return ScoreResult("people", "PERSON", "high", "people")

    all_non_weak = (set(name_tokens) | set(vpa_words)) - set(r.weak_words)
    is_business = (
        extra_business
        or is_business_qr
        or named_kind == "business"
        or ch in ("card", "credit_card", "debit_card", "autopay", "nach")
        or has_digits_in_name
        or bool(all_non_weak & r.not_person_words)
        or top_score > 0
        or "*" in raw
    )

    if direction == "debit" and named_kind is None and not is_business:
        named_tokens = [w for w in name_tokens if w not in r.honorifics]
        all_alpha = bool(named_tokens) and all(w.isalpha() for w in named_tokens)
        if named_tokens:
            has_honorific = name_tokens[0] in r.honorifics and len(named_tokens) <= 4
            shaped_person = 2 <= len(named_tokens) <= 4 and any(len(w) >= 3 for w in named_tokens)
            if all_alpha and (has_honorific or shaped_person):
                return ScoreResult("people", "PERSON_name", "medium", "people")
            if (
                all_alpha
                and len(named_tokens) == 1
                and _is_consumer_personal_vpa(vpa_local, vpa_handle, r)
            ):
                return ScoreResult("people", "PERSON_vpa", "medium", "people")
        elif _is_consumer_personal_vpa(vpa_local, vpa_handle, r):
            return ScoreResult("people", "PERSON_vpa", "medium", "people")

    if len(weak_cats) == 1:
        only = next(iter(weak_cats))
        return ScoreResult(only, "KEYWORD_weak", "medium", only)
    if len(weak_cats) > 1:
        return ScoreResult("uncategorised", "KW_conflict", "low", None)

    return ScoreResult("uncategorised", "NONE", "low", low_suggestion)
