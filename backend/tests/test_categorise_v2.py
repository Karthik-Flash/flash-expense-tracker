"""Pan-India Zero-ML Auto-Categorisation Engine (categorise-2.0.0, D-176) golden parity tests.

Runs the exact same 125-case fixture (`fixtures/categorise_v2.json`) that Android Kotlin
`CategoryEngineTest` executes, verifying 100% deterministic parity, Business QR vs P2P guard,
generic business abstention, confidence output, and Layer 0 owner override protection. FAKE data."""

import json
from datetime import UTC, datetime
from pathlib import Path

from app.engine import categorise_v2
from app.engine.categorise import CATEGORIES, CATEGORISE_VERSION, categorise
from app.engine.reconcile import OwnerData, Party, Txn, derive

FIXTURE = json.loads(
    (Path(__file__).parent / "fixtures" / "categorise_v2.json").read_text(encoding="utf-8")
)
T = datetime(2026, 12, 18, 6, 0, tzinfo=UTC)


def test_categorise_v2_rulebook_shape_and_coverage() -> None:
    rules = categorise_v2.load_rules()
    assert rules.version == CATEGORISE_VERSION == "categorise-2.0.0"
    assert len(rules.brand_entries) >= 400
    assert len(rules.stems) >= 700
    for _, _, slug in rules.brand_entries:
        assert slug in CATEGORIES
    for weights in rules.stems.values():
        assert set(weights) <= set(CATEGORIES)


def test_categorise_v2_shared_golden_corpus_125_cases() -> None:
    cases = FIXTURE["cases"]
    assert len(cases) >= 120
    failures = []
    for c in cases:
        res = categorise_v2.score_v2(
            c["counterparty"],
            channel=c.get("channel"),
            hints=tuple(c.get("hints", ())),
            direction=c.get("direction", "debit"),
        )
        if res.category != c["want"] or res.confidence != c["confidence"]:
            failures.append((c["id"], c["counterparty"], c["want"], res))
    assert failures == []


def test_categorise_v2_never_overwrites_owner_party_or_txn_overrides() -> None:
    txns = [
        Txn(1, "HDFC", "debit", "debit", 50_000, "0001", "upi", "SWIGGYINSTAMART", T),
        Txn(2, "HDFC", "debit", "debit", 25_000, "0001", "upi", "SLV DARSHINI", T),
    ]
    owner = OwnerData(
        parties=(Party("business", texts=("SLV DARSHINI",), category="gifts_donations"),),
        categories={1: "shopping"},
    )
    got = categorise(txns, owner, derive(txns, owner))
    assert (got[1].category, got[1].rule, got[1].basis) == ("shopping", "OWNER_txn", "owner")
    assert (got[2].category, got[2].rule, got[2].basis) == (
        "gifts_donations",
        "OWNER_party",
        "owner",
    )


def test_categorise_v2_low_confidence_suggestion_without_forcing_category() -> None:
    # A weak single signal (weight 2, below threshold 3) stays uncategorised while offering
    # a top suggested category for UI chip pre-highlighting.
    res = categorise_v2.score_v2("ACME SPORTS POINT", channel="upi")
    assert res.category == "uncategorised"
    assert res.confidence == "low"
    assert res.suggested == "shopping"
