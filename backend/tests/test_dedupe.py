"""Dedupe rules (pure functions). Fake values only."""

import dataclasses
from datetime import UTC, datetime, timedelta, timezone
from types import SimpleNamespace

import pytest

from app.engine import ParsedMessage
from app.pipeline.dedupe import (
    canonical_utr,
    content_hash,
    epoch_ms,
    event_key,
    is_candidate,
    merge_counterparty,
    payees_compatible,
    transaction_key,
)

T = datetime(2026, 1, 5, 6, 30, 0, 123000, tzinfo=UTC)
IST = timezone(timedelta(hours=5, minutes=30))
MONEY = ParsedMessage(
    bank="HDFC",
    template_id="H01",
    parser_version="hdfc-1.1.0",
    type="debit",
    direction="debit",
    amount_paise=3300,
    currency="INR",
    account_last4="0001",
    channel="upi",
    counterparty_raw="TEST STORE",
    reference="000000000001",
    balance_paise=None,
    txn_time_utc=T,
    time_inferred=True,
)


def test_epoch_ms_is_exact_and_needs_a_time_zone() -> None:
    assert epoch_ms(T) == 1767594600123
    assert epoch_ms(T.astimezone(IST)) == epoch_ms(T)
    with pytest.raises(ValueError):
        epoch_ms(datetime(2026, 1, 5))


def test_content_hash_depends_on_core_body_and_millisecond() -> None:
    base = content_hash("HDFCBK", "body", T)
    assert base == content_hash("HDFCBK", "body", T.astimezone(IST))
    assert base != content_hash("HDFCBN", "body", T)
    assert base != content_hash("HDFCBK", "body ", T)
    assert base != content_hash("HDFCBK", "body", T + timedelta(milliseconds=1))
    assert len(base) == 64


def test_reference_key_ignores_account_and_raw_message() -> None:
    other_account = dataclasses.replace(MONEY, account_last4="0009", channel=None)
    assert transaction_key(MONEY, "h1") == transaction_key(other_account, "h2")


@pytest.mark.parametrize(
    "change",
    [{"direction": "credit", "type": "credit"}, {"amount_paise": 3301}, {"reference": "x2"}],
)
def test_reference_key_changes_with_direction_amount_reference(change: dict) -> None:
    assert transaction_key(MONEY, "h") != transaction_key(dataclasses.replace(MONEY, **change), "h")


def test_without_reference_the_key_is_the_raw_message() -> None:
    no_ref = dataclasses.replace(MONEY, reference=None)
    assert transaction_key(no_ref, "h1") == transaction_key(no_ref, "h1")
    assert transaction_key(no_ref, "h1") != transaction_key(no_ref, "h2")  # never fuzzy


def test_non_money_and_zero_amounts_make_no_transaction() -> None:
    mandate = dataclasses.replace(MONEY, type="mandate", direction=None, txn_time_utc=None)
    assert transaction_key(mandate, "h") is None
    assert transaction_key(dataclasses.replace(MONEY, amount_paise=0), "h") is None


def txn(**change) -> SimpleNamespace:
    base = {
        "owner_id": 1,
        "bank": "HDFC",
        "account_last4": "0002",
        "direction": "debit",
        "amount_paise": 3300,
        "reference": None,
        "txn_time_utc": T,
        "hints": [],
    }
    return SimpleNamespace(**(base | change))


@pytest.mark.parametrize(
    ("change", "expected"),
    [
        ({"txn_time_utc": T + timedelta(minutes=10)}, True),
        ({"txn_time_utc": T - timedelta(minutes=9), "reference": "r1"}, True),
        ({"txn_time_utc": T + timedelta(minutes=10, seconds=1)}, False),
        ({"direction": "credit"}, False),  # self-transfer halves never match
        ({"amount_paise": 3301}, False),
        ({"account_last4": "0003"}, False),
        ({"bank": "SBI"}, False),
        ({"owner_id": 2}, False),
    ],
)
def test_candidate_rule(change: dict, expected: bool) -> None:
    assert is_candidate(txn(), txn(**change)) is expected


def test_two_references_are_not_a_candidate() -> None:
    assert not is_candidate(txn(reference="r1"), txn(reference="r1"))  # shared
    assert not is_candidate(txn(reference="r1"), txn(reference="r2"))  # two payments
    assert is_candidate(txn(reference="r1"), txn())  # one side has none
    mandate = txn(reference="m1", hints=["mandate_reference"])
    assert is_candidate(mandate, txn(reference="r2"))  # two kinds of reference (D-072)
    assert not is_candidate(mandate, txn(reference="m2", hints=["mandate_reference"]))


def test_mandate_reference_never_merges_monthly_charges() -> None:
    """AutoPay SMS carry the mandate ID: same every month, so it is not a payment key."""
    charge = dataclasses.replace(MONEY, reference="TESTMANDATE1", hints=("mandate_reference",))
    assert transaction_key(charge, "jan") != transaction_key(charge, "feb")
    assert transaction_key(charge, "jan") == transaction_key(
        dataclasses.replace(charge, reference=None), "jan"
    )


def test_canonical_utr_and_bank_agnostic_tier1_key() -> None:
    assert canonical_utr("612300000001") == "612300000001"
    assert canonical_utr("UPI/612300000001/P2M") == "612300000001"
    assert canonical_utr("hdfcn520260105123456") == "HDFCN520260105123456"
    assert canonical_utr("123456") is None  # short card auth code: never Tier 1 UTR
    assert canonical_utr("612300000001", ("mandate_reference",)) is None

    # Same canonical UTR across different bank codes (SMS "HDFC" vs notification "GPAY") merges
    # with no time-window cap (even hours/days later).
    sms_txn = dataclasses.replace(
        MONEY, bank="HDFC", reference="612300000001", txn_time_utc=T + timedelta(hours=5)
    )
    notif_txn = dataclasses.replace(MONEY, bank="GPAY", reference="612300000001", txn_time_utc=T)
    assert event_key(sms_txn, "sms", "h1") == event_key(notif_txn, "notification", "h2")
    assert transaction_key(sms_txn, "r1") == event_key(notif_txn, "notification", "h2")

    # Opposite direction with same UTR stays separate (for ST_reference / RF_same_utr).
    credit_same_utr = dataclasses.replace(sms_txn, type="credit", direction="credit")
    assert event_key(sms_txn, "sms", "h1") != event_key(credit_same_utr, "sms", "h2")


def test_two_refless_50_rupee_payments_same_minute_stay_distinct() -> None:
    p = dataclasses.replace(
        MONEY,
        amount_paise=5000,
        reference=None,
        hints=("generic",),
        time_inferred=True,
    )
    assert event_key(p, "sms", "occ-0-hash") != event_key(p, "sms", "occ-1-hash")
    assert transaction_key(p, "raw-1") != transaction_key(p, "raw-2")


def test_payees_compatible_for_cross_source_matching() -> None:
    assert payees_compatible("TEST CAFE", "Test Cafe")
    assert payees_compatible("TEST CAFE", None)
    assert payees_compatible("SWIGGY", "swiggy.food@okicici")
    assert not payees_compatible("TEST CAFE", "METRO PHARMACY")
    assert not payees_compatible("swiggy.food@okicici", "ZOMATO")
    # Real-world HDFC masked VPA <-> GPay human name compatibility (D-164)
    assert payees_compatible("*0008@ybl", "TEST PERSON ALPHA")
    assert payees_compatible("TEST PERSON ALPHA", "*0008@ybl")
    assert not payees_compatible("alice@okaxis", "bob@okicici")


def test_merge_counterparty_keeps_human_name_and_vpa_metadata() -> None:
    from app.engine.merchant import normalise_merchant

    combined1 = merge_counterparty("TEST PERSON ALPHA", "*0008@ybl", incoming_is_sms=True)
    combined2 = merge_counterparty("*0008@ybl", "TEST PERSON ALPHA", incoming_is_sms=False)
    assert combined1 == "TEST PERSON ALPHA *0008@ybl"
    assert combined2 == "TEST PERSON ALPHA *0008@ybl"
    m = normalise_merchant(combined1, "upi")
    assert m.display_name == "Test Person Alpha"
    assert m.merchant_key == "vpa:*0008@ybl"
