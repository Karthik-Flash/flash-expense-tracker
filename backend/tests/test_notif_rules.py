"""Parity tests for shared/rules/notif_rules_v1.json (Phase 4.3, D-187). FAKE data only."""

from __future__ import annotations

import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SHARED = ROOT / "shared" / "rules" / "notif_rules_v1.json"
BACKEND_COPY = ROOT / "backend" / "app" / "engine" / "shared" / "notif_rules_v1.json"


def _to_py_regex(java_pattern: str) -> re.Pattern[str]:
    py = re.sub(r"\(\?<([A-Za-z_][A-Za-z0-9_]*)>", r"(?P<\1>", java_pattern)
    return re.compile(py, re.IGNORECASE)


def _norm(raw: str | None) -> str | None:
    if not raw or not raw.strip():
        return None
    for ch in ("\u00a0", "\u202f", "\u2009", "\u2007"):
        raw = raw.replace(ch, " ")
    raw = raw.replace("\u200b", "").replace("\ufeff", "")
    s = " ".join(raw.split())
    return s or None


def _match(
    rules: dict, app: str, title: str | None, text: str | None
) -> tuple[str, str, str | None] | None:
    t = _norm(title)
    b = _norm(text)
    parts = [p for p in (t, b) if p]
    if not parts:
        return None
    combined = " | ".join(dict.fromkeys(parts))
    for rej in rules["reject_patterns"]:
        if _to_py_regex(rej).search(combined):
            return None
    candidates = list(dict.fromkeys([*parts, combined]))
    for tpl in rules["templates"]:
        if app not in tpl["apps"]:
            continue
        pat = _to_py_regex(tpl["regex"])
        for cand in candidates:
            m = pat.search(cand)
            if m:
                gd = m.groupdict()
                return (tpl["id"], tpl["direction"], gd.get("payee"))
    return None


def test_notif_rules_synced_and_compile() -> None:
    assert SHARED.read_bytes() == BACKEND_COPY.read_bytes()
    rules = json.loads(SHARED.read_text(encoding="utf-8"))
    assert rules["version"] == "notif-1.1.0"
    assert len(rules["templates"]) >= 11
    for rej in rules["reject_patterns"]:
        _to_py_regex(rej)
    for tpl in rules["templates"]:
        pat = _to_py_regex(tpl["regex"])
        assert "amount" in pat.groupindex


def test_notif_rules_gpay_debit_shapes_and_rejects() -> None:
    rules = json.loads(SHARED.read_text(encoding="utf-8"))
    debit_cases = [
        ("GPAY", "You paid Test Chai ₹30", "Paid via HDFC"),
        ("GPAY", "Test Chai", "Paid ₹30"),
        ("GPAY", "Test Chai", "You paid ₹30.00"),
        ("GPAY", "Test Chai", "₹\u00a030 paid"),
        ("GPAY", "Test Chai", "Sent ₹30.00 via SBI"),
        ("GPAY", "You sent ₹30 to Test Chai", "Completed"),
        ("GPAY", "Paid ₹30 to Test Chai", None),
        ("PAYTM", "Test Chai", "Payment of ₹30 successful"),
        ("PHONEPE", "You paid ₹30.00 to Test Chai", "Debited"),
    ]
    for app, title, text in debit_cases:
        hit = _match(rules, app, title, text)
        assert hit is not None, f"missed: {app} | {title!r} | {text!r}"
        _, direction, payee = hit
        assert direction == "debit", f"expected debit for {title!r} | {text!r}, got {hit}"
        assert payee is not None and "Test Chai" in payee

    # Incoming credit still works cleanly
    cred = _match(rules, "GPAY", "TEST PERSON ALPHA paid you ₹1.00", "Payment from PhonePe")
    assert cred is not None and cred[1] == "credit"

    # Rejects stay rejected
    rejects = [
        ("GPAY", "Test Chai", "You requested ₹30"),
        ("GPAY", "Test Chai requested ₹30", "Tap to pay"),
        ("GPAY", "Test Chai", "Get up to ₹50 cashback offer"),
        ("GPAY", "Test Chai", "Payment of ₹30 pending"),
        ("GPAY", "Test Chai", "Payment of ₹30 failed"),
    ]
    for app, title, text in rejects:
        assert _match(rules, app, title, text) is None
