"""5B-2 ingest (D-139, D-141): the inbox copy and the live copy of one SMS are one payment; two
real payments stay two; the answer lists only the transactions this upload created. FAKE."""

import json
from datetime import timedelta
from pathlib import Path

import pytest
from sqlalchemy import func, select
from sqlalchemy.orm import sessionmaker

from app.models import RawMessage, Transaction
from app.pipeline.dedupe import normal_body
from tests.test_devices import UPI_SENT, WHEN, register, sms, upload

# A card spend: no reference, so only the twin rule can join its two copies.
CARD = (
    "Spent Rs.33.00 From HDFC Bank Card x0002 At TEST KIOSK On 2026-03-10:11:30:00 "
    "Bal Rs.24000 Not You? Call 18000000001/SMS BLOCK DC 0002 to 9000000001"
)
CASES = json.loads(
    (Path(__file__).parent / "fixtures" / "body_normalise.json").read_text(encoding="utf-8")
)


@pytest.fixture
def token(client) -> str:
    """A registered phone's device token (owner A)."""
    return register(client).json()["token"]


def counts(db_engine) -> tuple[int, int]:
    with sessionmaker(db_engine)() as s:
        raw = s.scalar(select(func.count()).select_from(RawMessage))
        return raw, s.scalar(select(func.count()).select_from(Transaction))


def test_the_shared_normal_body_cases() -> None:
    """The phone's Wire.normalBody passes the same file (WireTest.kt)."""
    assert len(CASES) >= 6
    for case in CASES:
        assert normal_body(case["in"]) == case["out"], case["name"]


def live(body: str, when, n: int) -> dict:
    return sms(body, when=when, n=n) | {"origin": "live"}


def test_live_and_inbox_copies_of_one_sms_are_one_payment(client, db_engine, token) -> None:
    inbox = sms(CARD, n=1)
    copy = live(
        CARD.replace(" Bal", "\nBal").replace("On ", "On  "), WHEN + timedelta(seconds=4), 2
    )
    for first, second in ((inbox, copy), (copy, inbox)):  # either may come first
        client_rows = upload(client, token, first).json()
        assert client_rows["results"][0]["status"] in ("stored", "duplicate")
        assert upload(client, token, second).json()["results"][0]["status"] == "duplicate"
        assert counts(db_engine) == (1, 1)


def test_two_real_payments_of_one_amount_to_one_payee_stay_two(client, db_engine, token) -> None:
    """The owner paid Rs 1 twice to one payee within minutes: two references, two payments;
    each also arrives both ways, and the second real one is never swallowed."""
    one = UPI_SENT.replace("Rs.250.00", "Rs.1.00")
    two = one.replace("612300000002", "612300000003")
    later = WHEN + timedelta(minutes=2)
    for m in (sms(one, n=1), live(one, WHEN, 2), live(two, later, 3), sms(two, when=later, n=4)):
        assert upload(client, token, m).status_code == 200
    assert counts(db_engine) == (2, 2)
    # No reference at all, the same text twice in ten minutes, both ways in: still two.
    spend = CARD.replace("Rs.33.00", "Rs.44.00")
    again = WHEN + timedelta(minutes=5)
    for m in (
        live(spend, WHEN, 5),
        live(spend, again, 6),
        sms(spend, n=7),
        sms(spend, when=again, n=8),
    ):
        upload(client, token, m)
    assert counts(db_engine) == (4, 4)


def test_a_laptop_import_after_the_live_copy_adds_nothing(
    client, db_engine, run, tmp_path, token
) -> None:
    from tests.smsdata import write_backup

    upload(client, token, live(CARD, WHEN + timedelta(seconds=3), 1))
    run(
        "import-sms",
        "--input",
        str(write_backup(tmp_path / "x.xml", [("VM-HDFCBK-S", CARD, WHEN)])),
    )
    assert counts(db_engine) == (1, 1)


def test_the_answer_lists_new_payments_only(client, db_engine, token) -> None:
    first = upload(client, token, sms(CARD, n=1)).json()
    (item,) = first["new_transactions"]
    assert set(item) == {
        "device_msg_id", "id", "direction", "amount_paise", "time_utc", "display_name",
        "category", "category_name", "role", "paid_back_question",
    }  # fmt: skip
    assert item["time_utc"].endswith("Z")  # 5G-A: the sheet opens from the notification
    assert (item["device_msg_id"], item["direction"], item["amount_paise"]) == ("1", "debit", 3300)
    assert item["role"] == "spend" and item["display_name"] == "Test Kiosk"
    assert item["paid_back_question"] is False
    again = upload(
        client, token, sms(CARD, n=1), sms("Your A/C XX0001 was updated. TEST notice", n=2)
    )
    assert again.json()["new_transactions"] == []  # a duplicate and a notice: nothing new


def test_a_person_credit_asks_paid_back(client, token) -> None:
    credit = ("Credit Alert!\nRs.75.00 credited to HDFC Bank A/c XX0001 on 10-03-26 from VPA "
              "test.friend7@okaxis (UPI 612300000099)\n")  # fmt: skip
    (item,) = upload(client, token, sms(credit, n=1)).json()["new_transactions"]
    assert (item["direction"], item["role"], item["paid_back_question"]) == (
        "credit",
        "uncertain",
        True,
    )


def test_a_device_token_never_gets_another_owners_payment(client, db_engine, token) -> None:
    """B's phone uploads the same SMS as A's: B gets B's own new payment, never A's."""
    a, b = token, register(client, "user-b").json()["token"]
    mine = upload(client, a, sms(CARD, n=1)).json()["new_transactions"]
    theirs = upload(client, b, sms(CARD, n=1)).json()["new_transactions"]
    assert len(mine) == len(theirs) == 1 and mine[0]["id"] != theirs[0]["id"]
    with sessionmaker(db_engine)() as s:
        owners = {t.id: t.owner_id for t in s.scalars(select(Transaction))}
    assert owners[mine[0]["id"]] != owners[theirs[0]["id"]]
    assert upload(client, b, sms(CARD, n=1)).json()["new_transactions"] == []


def test_recompute_and_reparse_never_join_stored_payments(run, db_engine, tmp_path) -> None:
    """Premium A.3 (b): the live/inbox join runs only when a message is stored
    (store.ingest). Payments stored before it, here two same-amount card spends to one payee
    five minutes apart and two Rs 1 UPI payments, stay four through recompute and reparse,
    and none gets role duplicate (DUP_same_amount is only ever a candidate)."""
    from app.models import TxnDerived
    from tests.smsdata import write_backup

    one = UPI_SENT.replace("Rs.250.00", "Rs.1.00")
    rows = [
        ("VM-HDFCBK-S", CARD, WHEN),
        ("VM-HDFCBK-S", CARD, WHEN + timedelta(minutes=5)),
        ("VM-HDFCBK-S", one, WHEN + timedelta(hours=2)),
        ("VM-HDFCBK-S", one.replace("612300000002", "612300000003"), WHEN + timedelta(hours=3)),
    ]
    run("import-sms", "--input", str(write_backup(tmp_path / "x.xml", rows)))
    for argv in (("recompute",), ("reparse",), ("recompute",)):
        run(*argv)
        with sessionmaker(db_engine)() as s:
            active = s.scalar(
                select(func.count()).select_from(Transaction).where(Transaction.status == "active")
            )
            roles = s.scalars(select(TxnDerived.role)).all()
        assert active == 4 and len(roles) == 4 and "duplicate" not in roles, argv


def test_an_emoji_written_as_two_replacement_characters_is_one_sms(
    client, db_engine, run, tmp_path, token
) -> None:
    """Open item 5c (D-150): the phone sends the emoji; SMS Backup & Restore writes it as two
    U+FFFD. The laptop import afterwards adds nothing; a different text is still stored."""
    from tests.smsdata import write_backup

    phone = CARD.replace("TEST KIOSK", "TEST KIOSK \U0001f6a8")
    laptop = CARD.replace("TEST KIOSK", "TEST KIOSK ��")
    upload(client, token, sms(phone, n=1))
    assert counts(db_engine) == (1, 1)
    backup = write_backup(tmp_path / "x.xml", [("VM-HDFCBK-S", laptop, WHEN)])
    run("import-sms", "--input", str(backup))
    assert counts(db_engine) == (1, 1)
    other = laptop.replace("Rs.33.00", "Rs.34.00")
    run(
        "import-sms",
        "--input",
        str(write_backup(tmp_path / "y.xml", [("VM-HDFCBK-S", other, WHEN)])),
    )
    assert counts(db_engine) == (2, 2)


# --- UpgradePhase 1 & 1.1: structured ingest, 3-tier dedup, and quick actions --------------


def _event(
    event_hash: str,
    *,
    source: str = "sms",
    origin: str = "live",
    bank: str = "HDFC",
    direction: str = "debit",
    amount_paise: int = 25000,
    account_last4: str | None = "0001",
    counterparty: str | None = "TEST CAFE",
    reference: str | None = "612300000001",
    utr_norm: str | None = "612300000001",
    when=WHEN,
    received_at=None,
    time_inferred: bool = True,
    quick_action: str | None = None,
) -> dict:
    iso = when.isoformat().replace("+00:00", "Z")
    rec_iso = (received_at or when).isoformat().replace("+00:00", "Z")
    return {
        "client_event_hash": event_hash,
        "source": source,
        "origin": origin,
        "bank": bank,
        "template_id": "H01" if direction == "debit" else "H02",
        "parser_version": "hdfc-1.3.0",
        "type": direction,
        "direction": direction,
        "amount_paise": amount_paise,
        "currency": "INR",
        "account_last4": account_last4,
        "channel": "upi",
        "counterparty_raw": counterparty,
        "reference": reference,
        "utr_norm": utr_norm,
        "balance_paise": None,
        "txn_time_utc": iso,
        "time_inferred": time_inferred,
        "received_at_utc": rec_iso,
        "hints": [],
        "quick_action": quick_action,
    }


def _upload_events(client, token: str, *events: dict):
    return client.post(
        "/api/v1/ingest/transactions",
        headers={"Authorization": f"Bearer {token}"},
        json={"events": list(events)},
    )


def test_structured_ingest_rejects_raw_body_and_stores_zero_raw_messages(
    client, db_engine, token
) -> None:
    bad = _event("a" * 64) | {"body": "Sent Rs.250 raw sms"}
    assert _upload_events(client, token, bad).status_code == 422

    ok = _upload_events(client, token, _event("a" * 64))
    assert ok.status_code == 200
    assert ok.json()["counts"] == {"stored": 1, "merged": 0, "duplicate": 0}
    assert counts(db_engine) == (0, 1)  # ZERO RawMessage rows, 1 Transaction

    # Replay is idempotent duplicate
    again = _upload_events(client, token, _event("a" * 64))
    assert again.status_code == 200
    assert again.json()["counts"] == {"stored": 0, "merged": 0, "duplicate": 1}
    assert counts(db_engine) == (0, 1)


def test_tier1_and_tier3_cross_source_dedup_and_same_minute_50_rupee_safety(
    client, db_engine, token
) -> None:
    from app.models import DuplicateCandidate

    # Tier 1: GPAY notification + HDFC SMS with same 12-digit UTR -> 1 txn upgraded to HDFC
    notif = _event("1" * 64, source="notification", bank="GPAY", account_last4=None)
    sms_ev = _event("2" * 64, source="sms", bank="HDFC", account_last4="0001")
    assert _upload_events(client, token, notif).json()["counts"]["stored"] == 1
    res = _upload_events(client, token, sms_ev).json()
    assert res["counts"]["merged"] == 1 and res["new_transactions"] == []
    with sessionmaker(db_engine)() as s:
        txns = s.scalars(select(Transaction)).all()
        assert len(txns) == 1 and txns[0].bank == "HDFC" and txns[0].account_last4 == "0001"

    # Tier 3: ref-less notification + UTR-bearing SMS within 3 min -> 1 txn upgraded with UTR
    t2 = WHEN + timedelta(hours=1)
    n_noref = _event(
        "3" * 64,
        source="notification",
        bank="GPAY",
        amount_paise=12000,
        account_last4=None,
        counterparty="Test Bakery",
        reference=None,
        utr_norm=None,
        when=t2,
    )
    s_ref = _event(
        "4" * 64,
        source="sms",
        bank="HDFC",
        amount_paise=12000,
        account_last4="0001",
        counterparty="TEST BAKERY",
        reference="612300000777",
        utr_norm="612300000777",
        when=t2 + timedelta(seconds=35),
    )
    assert _upload_events(client, token, n_noref).json()["counts"]["stored"] == 1
    assert _upload_events(client, token, s_ref).json()["counts"]["merged"] == 1
    with sessionmaker(db_engine)() as s:
        bakery = s.scalar(select(Transaction).where(Transaction.amount_paise == 12000))
        assert bakery.bank == "HDFC" and bakery.utr_norm == "612300000777"

    # Two legitimate identical ₹50 ref-less payments in the exact same minute -> 2 transactions
    t3 = WHEN + timedelta(hours=2)
    p1 = _event(
        "5" * 64,
        source="sms",
        amount_paise=5000,
        counterparty="TEA STALL",
        reference=None,
        utr_norm=None,
        when=t3,
    )
    p2 = _event(
        "6" * 64,
        source="sms",
        amount_paise=5000,
        counterparty="TEA STALL",
        reference=None,
        utr_norm=None,
        when=t3 + timedelta(seconds=20),
    )
    assert _upload_events(client, token, p1, p2).json()["counts"]["stored"] == 2

    # Ambiguous Tier 3 (>1 notification match in 3 min) -> creates DuplicateCandidate, no auto-merge
    t4 = WHEN + timedelta(hours=3)
    n_a = _event(
        "7" * 64,
        source="notification",
        bank="GPAY",
        amount_paise=7500,
        account_last4=None,
        counterparty="SNACK SHOP",
        reference=None,
        utr_norm=None,
        when=t4,
    )
    n_b = _event(
        "8" * 64,
        source="notification",
        bank="GPAY",
        amount_paise=7500,
        account_last4=None,
        counterparty="SNACK SHOP",
        reference=None,
        utr_norm=None,
        when=t4 + timedelta(seconds=30),
    )
    s_amb = _event(
        "9" * 64,
        source="sms",
        bank="HDFC",
        amount_paise=7500,
        account_last4="0001",
        counterparty="SNACK SHOP",
        reference="612300000888",
        utr_norm="612300000888",
        when=t4 + timedelta(seconds=45),
    )
    assert _upload_events(client, token, n_a, n_b).json()["counts"]["stored"] == 2
    assert _upload_events(client, token, s_amb).json()["counts"]["stored"] == 1
    with sessionmaker(db_engine)() as s:
        cands = s.scalars(
            select(DuplicateCandidate).where(DuplicateCandidate.rule == "cross_source_2h")
        ).all()
        assert len(cands) == 2


def test_delayed_bank_sms_dedup_tier1_and_tier3_scenarios(client, db_engine, token) -> None:
    """Real-world 1-hour+ delayed Indian bank SMS scenarios (D-163)."""
    from app.models import DuplicateCandidate

    # 0. Tier 1 UTR has NO time-window cap: notification at T+0 + SMS at T+5h merges cleanly.
    t0 = WHEN
    notif_utr = _event(
        "e0" + "0" * 62,
        source="notification",
        bank="GPAY",
        amount_paise=42000,
        account_last4=None,
        counterparty="Test Mart",
        reference="612300000501",
        utr_norm="612300000501",
        when=t0,
        time_inferred=False,
    )
    sms_utr_5h = _event(
        "e0" + "1" * 62,
        source="sms",
        bank="HDFC",
        amount_paise=42000,
        account_last4="0001",
        counterparty="TEST MART",
        reference="612300000501",
        utr_norm="612300000501",
        when=t0 + timedelta(hours=5),
        received_at=t0 + timedelta(hours=5),
        time_inferred=True,
    )
    assert _upload_events(client, token, notif_utr).json()["counts"]["stored"] == 1
    assert _upload_events(client, token, sms_utr_5h).json()["counts"]["merged"] == 1

    # 1. Notification at T+0 (no UTR) + Bank SMS at T+75 min (with UTR, body time = T+0) -> 1 txn
    t1 = WHEN + timedelta(days=1)
    n1 = _event(
        "e1" + "0" * 62,
        source="notification",
        bank="GPAY",
        amount_paise=18500,
        account_last4=None,
        counterparty="Test Roasters",
        reference=None,
        utr_norm=None,
        when=t1,
        time_inferred=False,
    )
    s1 = _event(
        "e1" + "1" * 62,
        source="sms",
        bank="HDFC",
        amount_paise=18500,
        account_last4="0001",
        counterparty="TEST ROASTERS",
        reference="612300000502",
        utr_norm="612300000502",
        when=t1,  # in-body timestamp = T+0
        received_at=t1 + timedelta(minutes=75),
        time_inferred=False,
    )
    assert _upload_events(client, token, n1).json()["counts"]["stored"] == 1
    assert _upload_events(client, token, s1).json()["counts"]["merged"] == 1
    with sessionmaker(db_engine)() as s:
        roasters = s.scalars(select(Transaction).where(Transaction.amount_paise == 18500)).all()
        assert len(roasters) == 1
        assert roasters[0].bank == "HDFC" and roasters[0].utr_norm == "612300000502"

    # 2. Notification at T+0 (no UTR) + Date-only Bank SMS at T+75 min (and T+4h same IST day,
    #    time_inferred=True, compatible payee) -> merges into 1 txn keeping T+0 timestamp.
    t2 = WHEN + timedelta(days=2)  # 04:30 UTC = 10:00 IST
    n2 = _event(
        "e2" + "0" * 62,
        source="notification",
        bank="PHONEPE",
        amount_paise=29900,
        account_last4=None,
        counterparty="Metro Pharmacy",
        reference=None,
        utr_norm=None,
        when=t2,
        time_inferred=False,
    )
    s2 = _event(
        "e2" + "1" * 62,
        source="sms",
        bank="HDFC",
        amount_paise=29900,
        account_last4="0001",
        counterparty="METRO PHARMACY",
        reference="612300000503",
        utr_norm="612300000503",
        when=t2 + timedelta(minutes=75),  # inferred from delayed received_at
        received_at=t2 + timedelta(minutes=75),
        time_inferred=True,
    )
    assert _upload_events(client, token, n2).json()["counts"]["stored"] == 1
    assert _upload_events(client, token, s2).json()["counts"]["merged"] == 1
    with sessionmaker(db_engine)() as s:
        pharm = s.scalars(select(Transaction).where(Transaction.amount_paise == 29900)).all()
        assert len(pharm) == 1
        assert pharm[0].bank == "HDFC" and pharm[0].utr_norm == "612300000503"
        assert pharm[0].txn_time_utc == t2 and pharm[0].time_inferred is False

    # Same IST day date-only SMS even 4 hours later still merges cleanly when unique.
    t2b = WHEN + timedelta(days=3)
    n2b = _event(
        "e2" + "2" * 62,
        source="notification",
        bank="GPAY",
        amount_paise=31500,
        account_last4=None,
        counterparty="Book Corner",
        reference=None,
        utr_norm=None,
        when=t2b,
        time_inferred=False,
    )
    s2b = _event(
        "e2" + "3" * 62,
        source="sms",
        bank="SBI",
        amount_paise=31500,
        account_last4="0009",
        counterparty="BOOK CORNER",
        reference=None,
        utr_norm=None,
        when=t2b + timedelta(hours=4),
        received_at=t2b + timedelta(hours=4),
        time_inferred=True,
    )
    assert _upload_events(client, token, n2b).json()["counts"]["stored"] == 1
    assert _upload_events(client, token, s2b).json()["counts"]["merged"] == 1

    # Explicit timestamps >2h apart on the same IST day must NOT auto-merge.
    t2c = WHEN + timedelta(days=4)
    n2c = _event(
        "e2" + "4" * 62,
        source="notification",
        bank="GPAY",
        amount_paise=11000,
        account_last4=None,
        counterparty="Tea House",
        reference=None,
        utr_norm=None,
        when=t2c,
        time_inferred=False,
    )
    s2c = _event(
        "e2" + "5" * 62,
        source="sms",
        bank="HDFC",
        amount_paise=11000,
        account_last4="0001",
        counterparty="TEA HOUSE",
        reference=None,
        utr_norm=None,
        when=t2c + timedelta(hours=3),
        received_at=t2c + timedelta(hours=3),
        time_inferred=False,
    )
    assert _upload_events(client, token, n2c).json()["counts"]["stored"] == 1
    assert _upload_events(client, token, s2c).json()["counts"]["stored"] == 1

    # 3. Two genuine ₹50 ref-less transactions 5 min apart + 1 delayed SMS at T+75 min ->
    #    must NOT silently drop either transaction (flags safe DuplicateCandidate rows).
    t3 = WHEN + timedelta(days=5)
    p50_a = _event(
        "e3" + "0" * 62,
        source="notification",
        bank="GPAY",
        amount_paise=5000,
        account_last4=None,
        counterparty="Chai Point",
        reference=None,
        utr_norm=None,
        when=t3,
        time_inferred=False,
    )
    p50_b = _event(
        "e3" + "1" * 62,
        source="notification",
        bank="GPAY",
        amount_paise=5000,
        account_last4=None,
        counterparty="Chai Point",
        reference=None,
        utr_norm=None,
        when=t3 + timedelta(minutes=5),
        time_inferred=False,
    )
    sms_50_delayed = _event(
        "e3" + "2" * 62,
        source="sms",
        bank="HDFC",
        amount_paise=5000,
        account_last4="0001",
        counterparty="CHAI POINT",
        reference="612300000504",
        utr_norm="612300000504",
        when=t3 + timedelta(minutes=75),
        received_at=t3 + timedelta(minutes=75),
        time_inferred=True,
    )
    assert _upload_events(client, token, p50_a, p50_b).json()["counts"]["stored"] == 2
    assert _upload_events(client, token, sms_50_delayed).json()["counts"]["stored"] == 1
    with sessionmaker(db_engine)() as s:
        fifty_txns = s.scalars(select(Transaction).where(Transaction.amount_paise == 5000)).all()
        assert len(fifty_txns) == 3  # zero silent drops
        cands = s.scalars(
            select(DuplicateCandidate).where(DuplicateCandidate.rule == "cross_source_2h")
        ).all()
        assert len(cands) == 2


def test_cross_source_notification_and_sms_enriches_human_name_both_orders(
    client, db_engine, token
) -> None:
    """GPay human name + HDFC masked VPA SMS merge in either order keeping name + VPA + UTR."""
    from app.models import TxnDerived

    # Order A: GPay notification arrives first, HDFC SMS arrives 2s later.
    t_a = WHEN + timedelta(days=6)
    gpay_a = _event(
        "f1" + "0" * 62,
        source="notification",
        bank="GPAY",
        direction="credit",
        amount_paise=100,
        account_last4=None,
        counterparty="TEST PERSON ALPHA",
        reference=None,
        utr_norm=None,
        when=t_a,
        time_inferred=False,
    )
    hdfc_a = _event(
        "f1" + "1" * 62,
        source="sms",
        bank="HDFC",
        direction="credit",
        amount_paise=100,
        account_last4="0001",
        counterparty="*0008@ybl",
        reference="612300000911",
        utr_norm="612300000911",
        when=t_a + timedelta(seconds=2),
        time_inferred=True,
    )
    assert _upload_events(client, token, gpay_a).json()["counts"]["stored"] == 1
    assert _upload_events(client, token, hdfc_a).json()["counts"]["merged"] == 1

    # Order B: HDFC SMS arrives first, GPay notification arrives 2s later.
    t_b = WHEN + timedelta(days=7)
    hdfc_b = _event(
        "f2" + "0" * 62,
        source="sms",
        bank="HDFC",
        direction="credit",
        amount_paise=200,
        account_last4="0001",
        counterparty="*0009@ybl",
        reference="612300000912",
        utr_norm="612300000912",
        when=t_b,
        time_inferred=True,
    )
    gpay_b = _event(
        "f2" + "1" * 62,
        source="notification",
        bank="GPAY",
        direction="credit",
        amount_paise=200,
        account_last4=None,
        counterparty="TEST PERSON BETA",
        reference=None,
        utr_norm=None,
        when=t_b + timedelta(seconds=2),
        time_inferred=False,
    )
    assert _upload_events(client, token, hdfc_b).json()["counts"]["stored"] == 1
    assert _upload_events(client, token, gpay_b).json()["counts"]["merged"] == 1

    with sessionmaker(db_engine)() as s:
        from app.api import ops

        txn_a = s.scalar(select(Transaction).where(Transaction.amount_paise == 100))
        txn_b = s.scalar(select(Transaction).where(Transaction.amount_paise == 200))
        assert txn_a.bank == "HDFC" and txn_a.account_last4 == "0001"
        assert txn_a.utr_norm == "612300000911"
        assert txn_a.counterparty_raw == "TEST PERSON ALPHA *0008@ybl"
        assert txn_b.bank == "HDFC" and txn_b.utr_norm == "612300000912"
        assert txn_b.counterparty_raw == "TEST PERSON BETA *0009@ybl"

        ops.ensure_fresh(s, txn_a.owner_id)
        d_a = s.get(TxnDerived, txn_a.id)
        d_b = s.get(TxnDerived, txn_b.id)
        assert d_a.display_name == "Test Person Alpha" and d_a.merchant_key == "vpa:*0008@ybl"
        assert d_b.display_name == "Test Person Beta" and d_b.merchant_key == "vpa:*0009@ybl"


def test_quick_categorise_and_ignore_via_ingest_and_actions_with_isolation(
    client, db_engine, token
) -> None:
    """Milestone 2: debit quick_action set_category (merchant & txn) + ignore + isolation."""
    import uuid

    from app.models import Party, TxnDerived

    # 1. Invalid category slug is rejected with 422 on both endpoints
    bad_ev = _event("c1" + "0" * 62, quick_action="set_category") | {
        "quick_category": "not_a_real_slug",
        "quick_scope": "merchant",
    }
    assert _upload_events(client, token, bad_ev).status_code == 422

    # 2. Attached set_category with scope="merchant" sets Party.category + TxnDerived.category
    ev_cat = _event(
        "c1" + "1" * 62,
        direction="debit",
        amount_paise=14500,
        counterparty="LOCAL BAKERY SHOP",
        reference="612300000951",
        utr_norm="612300000951",
        when=WHEN + timedelta(days=8),
        quick_action="set_category",
    ) | {"quick_category": "food_drinks", "quick_scope": "merchant"}
    ans = _upload_events(client, token, ev_cat).json()
    (created,) = ans["new_transactions"]
    assert created["category"] == "food_drinks"
    with sessionmaker(db_engine)() as s:
        parties = s.scalars(select(Party).where(Party.category == "food_drinks")).all()
        assert len(parties) == 1

    # 3. Post-upload POST /api/v1/ingest/actions: set_category (txn) + ignore + Idempotency-Key
    ev_post = _event(
        "c1" + "2" * 62,
        direction="debit",
        amount_paise=8900,
        counterparty="QUICK MART",
        reference="612300000952",
        utr_norm="612300000952",
        when=WHEN + timedelta(days=8, minutes=5),
    )
    post_txn_id = _upload_events(client, token, ev_post).json()["new_transactions"][0]["id"]

    # Bad category slug -> 422
    assert (
        client.post(
            "/api/v1/ingest/actions",
            headers={"Authorization": f"Bearer {token}", "Idempotency-Key": str(uuid.uuid4())},
            json={
                "client_event_hash": "c1" + "2" * 62,
                "action": "set_category",
                "category": "bogus",
                "scope": "txn",
            },
        ).status_code
        == 422
    )

    op1 = str(uuid.uuid4())
    r1 = client.post(
        "/api/v1/ingest/actions",
        headers={"Authorization": f"Bearer {token}", "Idempotency-Key": op1},
        json={
            "client_event_hash": "c1" + "2" * 62,
            "action": "set_category",
            "category": "groceries",
            "scope": "txn",
        },
    )
    r1_dup = client.post(
        "/api/v1/ingest/actions",
        headers={"Authorization": f"Bearer {token}", "Idempotency-Key": op1},
        json={
            "client_event_hash": "c1" + "2" * 62,
            "action": "set_category",
            "category": "groceries",
            "scope": "txn",
        },
    )
    assert r1.status_code == r1_dup.status_code == 200 and r1.json() == r1_dup.json()

    # Another user's device token cannot categorise or ignore User A's transaction
    token_b = register(client, "user-b").json()["token"]
    assert (
        client.post(
            "/api/v1/ingest/actions",
            headers={"Authorization": f"Bearer {token_b}", "Idempotency-Key": str(uuid.uuid4())},
            json={
                "client_event_hash": "c1" + "2" * 62,
                "action": "ignore",
            },
        ).status_code
        == 404
    )

    # User A ignores the transaction
    r_ign = client.post(
        "/api/v1/ingest/actions",
        headers={"Authorization": f"Bearer {token}", "Idempotency-Key": str(uuid.uuid4())},
        json={"client_event_hash": "c1" + "2" * 62, "action": "ignore"},
    )
    assert r_ign.status_code == 200
    with sessionmaker(db_engine)() as s:
        from app.api import ops

        owner_a = s.scalar(select(Transaction.owner_id).where(Transaction.id == post_txn_id))
        ops.ensure_fresh(s, owner_a)
        d = s.get(TxnDerived, post_txn_id)
        assert d.role == "ignored" and d.role_basis == "owner"


def test_dual_bank_identical_1_rupee_credits_and_delayed_sms_scenarios(
    client, db_engine, token
) -> None:
    """D-167: Two identical ₹1 credits 1 min apart (SBI GPay + HDFC GPay & SMS) stay 2 txns."""
    from app.models import DuplicateCandidate, TxnDerived

    # Scenario A (Real-time Galaxy A55 bug):
    # 20:49 GPay #1 (SBI, no SMS) + 20:50 GPay #2 (HDFC) + 20:50:02 HDFC date-only SMS
    # -> MUST yield exactly 2 transactions (1 HDFC with UTR + human name, 1 GPay/SBI).
    t_2049 = WHEN + timedelta(days=10)
    t_2050 = t_2049 + timedelta(minutes=1)
    gpay_sbi = _event(
        "d1" + "0" * 62,
        source="notification",
        bank="GPAY",
        direction="credit",
        amount_paise=100,
        account_last4=None,
        counterparty="TEST PERSON ALPHA",
        reference=None,
        utr_norm=None,
        when=t_2049,
        time_inferred=False,
    )
    gpay_hdfc = _event(
        "d1" + "1" * 62,
        source="notification",
        bank="GPAY",
        direction="credit",
        amount_paise=100,
        account_last4=None,
        counterparty="TEST PERSON ALPHA",
        reference=None,
        utr_norm=None,
        when=t_2050,
        time_inferred=False,
    )
    hdfc_sms = _event(
        "d1" + "2" * 62,
        source="sms",
        bank="HDFC",
        direction="credit",
        amount_paise=100,
        account_last4="0001",
        counterparty="*0008@ybl",
        reference="612300000991",
        utr_norm="612300000991",
        when=t_2050 + timedelta(seconds=2),
        received_at=t_2050 + timedelta(seconds=2),
        time_inferred=True,
    )
    assert _upload_events(client, token, gpay_sbi).json()["counts"]["stored"] == 1
    assert _upload_events(client, token, gpay_hdfc).json()["counts"]["stored"] == 1
    assert _upload_events(client, token, hdfc_sms).json()["counts"]["merged"] == 1
    with sessionmaker(db_engine)() as s:
        from app.api import ops

        txns = s.scalars(
            select(Transaction)
            .where(Transaction.amount_paise == 100)
            .order_by(Transaction.txn_time_utc)
        ).all()
        assert len(txns) == 2
        assert txns[0].bank == "GPAY" and txns[0].utr_norm is None
        assert txns[1].bank == "HDFC" and txns[1].utr_norm == "612300000991"
        assert txns[1].counterparty_raw == "TEST PERSON ALPHA *0008@ybl"
        ops.ensure_fresh(s, txns[0].owner_id)
        assert s.get(TxnDerived, txns[1].id).display_name == "Test Person Alpha"

    # Scenario B (75-min delayed HDFC SMS with explicit in-body time = 20:50:00):
    # Still merges cleanly into 20:50 GPay #2 -> exactly 2 transactions, zero dupes.
    t2_49 = WHEN + timedelta(days=11)
    t2_50 = t2_49 + timedelta(minutes=1)
    assert (
        _upload_events(
            client,
            token,
            _event(
                "d2" + "0" * 62,
                source="notification",
                bank="GPAY",
                direction="credit",
                amount_paise=200,
                account_last4=None,
                counterparty="TEST PERSON ALPHA",
                reference=None,
                utr_norm=None,
                when=t2_49,
                time_inferred=False,
            ),
            _event(
                "d2" + "1" * 62,
                source="notification",
                bank="GPAY",
                direction="credit",
                amount_paise=200,
                account_last4=None,
                counterparty="TEST PERSON ALPHA",
                reference=None,
                utr_norm=None,
                when=t2_50,
                time_inferred=False,
            ),
        ).json()["counts"]["stored"]
        == 2
    )
    delayed_explicit_sms = _event(
        "d2" + "2" * 62,
        source="sms",
        bank="HDFC",
        direction="credit",
        amount_paise=200,
        account_last4="0001",
        counterparty="*0008@ybl",
        reference="612300000992",
        utr_norm="612300000992",
        when=t2_50,  # explicit in-body time = 20:50:00
        received_at=t2_50 + timedelta(minutes=75),  # arrived 75 min late at 22:05
        time_inferred=False,
    )
    assert _upload_events(client, token, delayed_explicit_sms).json()["counts"]["merged"] == 1
    with sessionmaker(db_engine)() as s:
        txns2 = s.scalars(
            select(Transaction)
            .where(Transaction.amount_paise == 200)
            .order_by(Transaction.txn_time_utc)
        ).all()
        assert len(txns2) == 2
        assert txns2[0].bank == "GPAY"
        assert txns2[1].bank == "HDFC" and txns2[1].utr_norm == "612300000992"

    # Scenario C (75-min delayed date-only HDFC SMS, no clock time):
    # Cannot tell 20:49 vs 20:50 apart -> zero lost payments, flags safe DuplicateCandidates.
    t3_49 = WHEN + timedelta(days=12)
    t3_50 = t3_49 + timedelta(minutes=1)
    assert (
        _upload_events(
            client,
            token,
            _event(
                "d3" + "0" * 62,
                source="notification",
                bank="GPAY",
                direction="credit",
                amount_paise=300,
                account_last4=None,
                counterparty="TEST PERSON ALPHA",
                reference=None,
                utr_norm=None,
                when=t3_49,
                time_inferred=False,
            ),
            _event(
                "d3" + "1" * 62,
                source="notification",
                bank="GPAY",
                direction="credit",
                amount_paise=300,
                account_last4=None,
                counterparty="TEST PERSON ALPHA",
                reference=None,
                utr_norm=None,
                when=t3_50,
                time_inferred=False,
            ),
        ).json()["counts"]["stored"]
        == 2
    )
    delayed_date_only_sms = _event(
        "d3" + "2" * 62,
        source="sms",
        bank="HDFC",
        direction="credit",
        amount_paise=300,
        account_last4="0001",
        counterparty="*0008@ybl",
        reference="612300000993",
        utr_norm="612300000993",
        when=t3_50 + timedelta(minutes=75),
        received_at=t3_50 + timedelta(minutes=75),
        time_inferred=True,
    )
    assert _upload_events(client, token, delayed_date_only_sms).json()["counts"]["stored"] == 1
    with sessionmaker(db_engine)() as s:
        txns3 = s.scalars(select(Transaction).where(Transaction.amount_paise == 300)).all()
        assert len(txns3) == 3  # zero lost payments
        cands = s.scalars(
            select(DuplicateCandidate).where(DuplicateCandidate.rule == "cross_source_2h")
        ).all()
        assert len(cands) >= 2


def test_legacy_pre_phase1_rescan_never_duplicates_utr_or_refless_sms(
    client, db_engine, token
) -> None:
    """P0 regression (D-169): rescanning SMS via /ingest/transactions merges onto pre-Phase-1
    legacy `raw_messages`-backed rows (both old `ref` keys with utr_norm=None AND ref-less SMS),
    while mapping repeated genuine Rs.1 payments 1-to-1 without losing or doubling any row."""
    from datetime import datetime

    from app.models import IngestEvent, ParseResult, RawMessage, TransactionSource
    from app.pipeline.dedupe import legacy_ref_key

    # Seed an owner via one quick upload so we know the device's owner_id
    seed_t = WHEN + timedelta(days=14)
    assert _upload_events(client, token, _event("99" + "0" * 62, when=seed_t)).status_code == 200
    with sessionmaker(db_engine)() as s:
        owner = s.scalar(select(Transaction.owner_id))

        def add_legacy(
            dedupe_key: str,
            *,
            amount_paise: int,
            counterparty: str,
            reference: str | None,
            when: datetime,
            tag: str,
        ) -> int:
            raw = RawMessage(
                owner_id=owner,
                source="live_sms",
                sender_raw="VM-HDFCBK-S",
                sender_core="HDFCBK",
                body=f"FAKE LEGACY {tag}",
                received_at=when,
                content_hash=f"{tag:<64}".replace(" ", "0"),
            )
            s.add(raw)
            s.flush()
            pr = ParseResult(
                raw_message_id=raw.id,
                parser_version="hdfc-1.1.0",
                status="parsed",
                is_current=True,
                bank="HDFC",
                template_id="H01",
                type="debit",
                direction="debit",
                amount_paise=amount_paise,
                currency="INR",
                account_last4="0001",
                channel="upi",
                counterparty_raw=counterparty,
                reference=reference,
                txn_time_utc=when,
                time_inferred=True,
                hints=[],
            )
            s.add(pr)
            s.flush()
            txn = Transaction(
                owner_id=owner,
                dedupe_key=dedupe_key,
                type="debit",
                direction="debit",
                amount_paise=amount_paise,
                currency="INR",
                account_last4="0001",
                channel="upi",
                counterparty_raw=counterparty,
                reference=reference,
                utr_norm=None,  # simulates pre-Phase-1 DB before 0021 backfill
                txn_time_utc=when,
                time_inferred=True,
                bank="HDFC",
                hints=[],
                status="active",
            )
            s.add(txn)
            s.flush()
            s.add(
                TransactionSource(
                    transaction_id=txn.id, raw_message_id=raw.id, parse_result_id=pr.id
                )
            )
            return txn.id

        t_leg = WHEN + timedelta(days=15)
        # 1. Pre-Phase-1 UTR row (old `ref` dedupe_key, utr_norm=None)
        id_utr = add_legacy(
            legacy_ref_key("HDFC", "debit", 200000, "612300000801"),
            amount_paise=200000,
            counterparty="test.person@okaxis",
            reference="612300000801",
            when=t_leg,
            tag="leg_utr",
        )
        # 2. Pre-Phase-1 ref-less card row (Google Rs.442.78)
        id_card = add_legacy(
            "legacy_raw_hash_google_44278",
            amount_paise=44278,
            counterparty="GOOGLE",
            reference=None,
            when=t_leg + timedelta(hours=1),
            tag="leg_card",
        )
        # 3. TWO genuine pre-Phase-1 ref-less Rs.1 payments on the same day
        id_1a = add_legacy(
            "legacy_raw_hash_1a",
            amount_paise=100,
            counterparty="test.person@okaxis",
            reference=None,
            when=t_leg + timedelta(hours=2),
            tag="leg_1a",
        )
        id_1b = add_legacy(
            "legacy_raw_hash_1b",
            amount_paise=100,
            counterparty="test.person@okaxis",
            reference=None,
            when=t_leg + timedelta(hours=2, minutes=1),
            tag="leg_1b",
        )
        s.commit()

    # Now the new APK rescans those 4 historical SMS via /api/v1/ingest/transactions!
    res = _upload_events(
        client,
        token,
        _event(
            "a1" + "0" * 62,
            amount_paise=200000,
            counterparty="test.person@okaxis",
            reference="612300000801",
            utr_norm="612300000801",
            when=t_leg,
        ),
        _event(
            "a2" + "0" * 62,
            amount_paise=44278,
            counterparty="GOOGLE",
            reference=None,
            utr_norm=None,
            when=t_leg + timedelta(hours=1, seconds=5),
        ),
        _event(
            "a3" + "0" * 62,
            amount_paise=100,
            counterparty="test.person@okaxis",
            reference=None,
            utr_norm=None,
            when=t_leg + timedelta(hours=2, seconds=2),
        ),
        _event(
            "a4" + "0" * 62,
            amount_paise=100,
            counterparty="test.person@okaxis",
            reference=None,
            utr_norm=None,
            when=t_leg + timedelta(hours=2, minutes=1, seconds=2),
        ),
    ).json()
    assert res["counts"] == {"stored": 0, "merged": 4, "duplicate": 0}
    with sessionmaker(db_engine)() as s:
        assert (
            len(s.scalars(select(Transaction).where(Transaction.amount_paise == 200000)).all()) == 1
        )
        assert (
            len(s.scalars(select(Transaction).where(Transaction.amount_paise == 44278)).all()) == 1
        )
        assert len(s.scalars(select(Transaction).where(Transaction.amount_paise == 100)).all()) == 2
        assert s.get(Transaction, id_utr).utr_norm == "612300000801"
        assert {
            e.transaction_id
            for e in s.scalars(
                select(IngestEvent).where(
                    IngestEvent.client_event_hash.in_(
                        ["a1" + "0" * 62, "a2" + "0" * 62, "a3" + "0" * 62, "a4" + "0" * 62]
                    )
                )
            )
        } == {id_utr, id_card, id_1a, id_1b}


def test_quick_actions_atomic_and_device_endpoint_with_isolation(client, db_engine, token) -> None:
    import uuid

    from app.models import TxnDerived

    # 1. Attached quick_action on upload marks credit as owner-confirmed payback immediately
    ev_yes = _event(
        "c" * 64,
        direction="credit",
        amount_paise=15000,
        counterparty="test.friend@okaxis",
        reference="612300000901",
        utr_norm="612300000901",
        quick_action="payback_yes",
    )
    ans = _upload_events(client, token, ev_yes).json()
    (item,) = ans["new_transactions"]
    assert item["role"] == "payback" and item["paid_back_question"] is False

    # 2. Separate POST /api/v1/ingest/actions for already-uploaded credit + Idempotency-Key
    ev_later = _event(
        "d" * 64,
        direction="credit",
        amount_paise=20000,
        counterparty="test.friend2@okaxis",
        reference="612300000902",
        utr_norm="612300000902",
        when=WHEN + timedelta(minutes=5),
    )
    created = _upload_events(client, token, ev_later).json()["new_transactions"][0]
    assert created["paid_back_question"] is True

    op_key = str(uuid.uuid4())
    r1 = client.post(
        "/api/v1/ingest/actions",
        headers={"Authorization": f"Bearer {token}", "Idempotency-Key": op_key},
        json={"client_event_hash": "d" * 64, "action": "payback_no"},
    )
    r2 = client.post(
        "/api/v1/ingest/actions",
        headers={"Authorization": f"Bearer {token}", "Idempotency-Key": op_key},
        json={"client_event_hash": "d" * 64, "action": "payback_no"},
    )
    assert r1.status_code == r2.status_code == 200 and r1.json() == r2.json()

    # Cross-user device isolation: Device B cannot act on User A's client_event_hash!
    token_b = register(client, "user-b").json()["token"]
    r_b = client.post(
        "/api/v1/ingest/actions",
        headers={"Authorization": f"Bearer {token_b}", "Idempotency-Key": str(uuid.uuid4())},
        json={"client_event_hash": "d" * 64, "action": "payback_yes"},
    )
    assert r_b.status_code == 404

    # Trigger recompute via snapshot read and verify role became ignored (not_paid_back)
    with sessionmaker(db_engine)() as s:
        from app.api import ops

        owner_a = s.scalar(select(Transaction.owner_id).where(Transaction.id == created["id"]))
        ops.ensure_fresh(s, owner_a)
        derived = s.get(TxnDerived, created["id"])
        assert derived.role == "ignored" and derived.role_basis == "owner"


def test_simultaneous_two_second_gpay_payments_plus_hdfc_sms_yield_two_enriched_txns(
    client, db_engine, token
) -> None:
    """P1 regression (D-170): Two identical ₹1 GPay notifications 2s apart (SBI + HDFC) plus
    1 HDFC SMS MUST produce exactly 2 transactions (1 enriched HDFC with human name + UTR,
    1 SBI/GPay with human name) in BOTH (G1, G2, S) and (S, G1, G2) arrival orders."""
    from app.models import DuplicateCandidate, TxnDerived

    # Order 1: GPay #1 (t0) -> GPay #2 (t0+2s) -> HDFC SMS (t0+4s, date-only with masked VPA)
    t0 = WHEN + timedelta(days=20)
    g1 = _event(
        "f1" + "0" * 62,
        source="notification",
        bank="GPAY",
        direction="credit",
        amount_paise=100,
        account_last4=None,
        counterparty="TEST PERSON BETA",
        reference=None,
        utr_norm=None,
        when=t0,
        time_inferred=False,
    )
    g2 = _event(
        "f1" + "1" * 62,
        source="notification",
        bank="GPAY",
        direction="credit",
        amount_paise=100,
        account_last4=None,
        counterparty="TEST PERSON BETA",
        reference=None,
        utr_norm=None,
        when=t0 + timedelta(seconds=2),
        time_inferred=False,
    )
    sms = _event(
        "f1" + "2" * 62,
        source="sms",
        bank="HDFC",
        direction="credit",
        amount_paise=100,
        account_last4="0001",
        counterparty="*0008@ybl",
        reference="612300009001",
        utr_norm="612300009001",
        when=t0 + timedelta(seconds=4),
        received_at=t0 + timedelta(seconds=4),
        time_inferred=True,
    )
    assert _upload_events(client, token, g1).json()["counts"]["stored"] == 1
    assert _upload_events(client, token, g2).json()["counts"]["stored"] == 1
    assert _upload_events(client, token, sms).json()["counts"]["merged"] == 1

    with sessionmaker(db_engine)() as s:
        from app.api import ops

        txns = s.scalars(
            select(Transaction)
            .where(
                Transaction.amount_paise == 100, Transaction.txn_time_utc >= t0 - timedelta(days=1)
            )
            .order_by(Transaction.txn_time_utc, Transaction.id)
        ).all()
        assert len(txns) == 2
        assert {t.bank for t in txns} == {"GPAY", "HDFC"}
        hdfc_t = next(t for t in txns if t.bank == "HDFC")
        gpay_t = next(t for t in txns if t.bank == "GPAY")
        assert hdfc_t.utr_norm == "612300009001"
        assert hdfc_t.counterparty_raw == "TEST PERSON BETA *0008@ybl"
        assert gpay_t.counterparty_raw == "TEST PERSON BETA"
        ops.ensure_fresh(s, hdfc_t.owner_id)
        assert s.get(TxnDerived, hdfc_t.id).display_name == "Test Person Beta"
        assert s.get(TxnDerived, gpay_t.id).display_name == "Test Person Beta"
        assert (
            s.scalar(
                select(DuplicateCandidate).where(
                    DuplicateCandidate.txn_a.in_([hdfc_t.id, gpay_t.id]),
                    DuplicateCandidate.rule == "cross_source_ambiguous",
                    DuplicateCandidate.status == "open",
                )
            )
            is None
        )

    # Order 2: HDFC SMS arrives FIRST (t1), then GPay #1 (t1+1s), then GPay #2 (t1+3s)
    t1 = WHEN + timedelta(days=21)
    sms_b = _event(
        "f2" + "0" * 62,
        source="sms",
        bank="HDFC",
        direction="credit",
        amount_paise=300,
        account_last4="0001",
        counterparty="*0008@ybl",
        reference="612300009002",
        utr_norm="612300009002",
        when=t1,
        received_at=t1,
        time_inferred=True,
    )
    g1_b = _event(
        "f2" + "1" * 62,
        source="notification",
        bank="GPAY",
        direction="credit",
        amount_paise=300,
        account_last4=None,
        counterparty="TEST PERSON BETA",
        reference=None,
        utr_norm=None,
        when=t1 + timedelta(seconds=1),
        time_inferred=False,
    )
    g2_b = _event(
        "f2" + "2" * 62,
        source="notification",
        bank="GPAY",
        direction="credit",
        amount_paise=300,
        account_last4=None,
        counterparty="TEST PERSON BETA",
        reference=None,
        utr_norm=None,
        when=t1 + timedelta(seconds=3),
        time_inferred=False,
    )
    assert _upload_events(client, token, sms_b).json()["counts"]["stored"] == 1
    assert _upload_events(client, token, g1_b).json()["counts"]["merged"] == 1
    assert _upload_events(client, token, g2_b).json()["counts"]["stored"] == 1
    with sessionmaker(db_engine)() as s:
        txns_b = s.scalars(select(Transaction).where(Transaction.amount_paise == 300)).all()
        assert len(txns_b) == 2
        assert {t.bank for t in txns_b} == {"GPAY", "HDFC"}
        hdfc_b = next(t for t in txns_b if t.bank == "HDFC")
        assert hdfc_b.counterparty_raw == "TEST PERSON BETA *0008@ybl"
        assert hdfc_b.utr_norm == "612300009002"


def test_stage2_asymmetry_blocks_live_notification_matching_older_sms(
    client, db_engine, token
) -> None:
    """D-171: 21:46 date-only HDFC SMS + 22:52 SBI notif + 22:52 HDFC SMS + 22:53 HDFC notif
    MUST produce 3 distinct transactions (never attaching 22:52 notif onto 21:46 SMS)."""
    from datetime import UTC, datetime

    # Date-only HDFC SMS parses as IST midnight (2026-03-25 00:00 IST = 2026-03-24 18:30Z)
    day_midnight = datetime(2026, 3, 24, 18, 30, 0, tzinfo=UTC)
    t_2146 = datetime(2026, 3, 25, 16, 16, 0, tzinfo=UTC)  # 21:46 IST
    t_2252 = datetime(2026, 3, 25, 17, 22, 41, tzinfo=UTC)  # 22:52:41 IST (66m later)
    t_2252_sms = datetime(2026, 3, 25, 17, 22, 50, tzinfo=UTC)
    t_2253_notif = datetime(2026, 3, 25, 17, 23, 2, tzinfo=UTC)

    sms_2146 = _event(
        "e1" + "0" * 62,
        source="sms",
        bank="HDFC",
        direction="credit",
        amount_paise=100,
        account_last4="0001",
        counterparty="*0008@ybl",
        reference="612300009101",
        utr_norm="612300009101",
        when=day_midnight,
        received_at=t_2146,
        time_inferred=True,
    )
    notif_2252_sbi = _event(
        "e1" + "1" * 62,
        source="notification",
        bank="GPAY",
        direction="credit",
        amount_paise=100,
        account_last4=None,
        counterparty="TEST PERSON GAMMA",
        reference=None,
        utr_norm=None,
        when=t_2252,
        received_at=t_2252,
        time_inferred=False,
    )
    sms_2252_hdfc = _event(
        "e1" + "2" * 62,
        source="sms",
        bank="HDFC",
        direction="credit",
        amount_paise=100,
        account_last4="0001",
        counterparty="*0008@ybl",
        reference="612300009102",
        utr_norm="612300009102",
        when=day_midnight,
        received_at=t_2252_sms,
        time_inferred=True,
    )
    notif_2253_hdfc = _event(
        "e1" + "3" * 62,
        source="notification",
        bank="GPAY",
        direction="credit",
        amount_paise=100,
        account_last4=None,
        counterparty="TEST PERSON GAMMA",
        reference=None,
        utr_norm=None,
        when=t_2253_notif,
        received_at=t_2253_notif,
        time_inferred=False,
    )

    # 1. 21:46 HDFC SMS -> stored (#1)
    assert _upload_events(client, token, sms_2146).json()["counts"]["stored"] == 1
    # 2. 22:52 SBI GPay notif -> MUST store (#2), NOT attach onto 21:46 HDFC SMS!
    assert _upload_events(client, token, notif_2252_sbi).json()["counts"]["stored"] == 1
    # 3. 22:52 HDFC SMS -> pairs cleanly with 22:52 notification OR stores cleanly, and
    #    after 22:53 HDFC notif arrives, total MUST be exactly 3 distinct transactions.
    _upload_events(client, token, sms_2252_hdfc)
    _upload_events(client, token, notif_2253_hdfc)

    with sessionmaker(db_engine)() as s:
        txns = s.scalars(
            select(Transaction).where(Transaction.amount_paise == 100).order_by(Transaction.id)
        ).all()
        assert len(txns) == 3
        # Txn #1 (21:46 HDFC) must stay untouched with only its own UTR and SMS
        assert txns[0].utr_norm == "612300009101"
        assert txns[0].counterparty_raw == "*0008@ybl"
        # One of the 22:52/22:53 transactions is enriched HDFC (UTR 612300009102 + human name)
        # and the other is the SBI GPay notification (human name, no UTR)
        later = txns[1:]
        hdfc_later = next(t for t in later if t.bank == "HDFC")
        gpay_later = next(t for t in later if t.bank == "GPAY")
        assert hdfc_later.utr_norm == "612300009102"
        assert hdfc_later.counterparty_raw == "TEST PERSON GAMMA *0008@ybl"
        assert gpay_later.utr_norm is None
        assert gpay_later.counterparty_raw == "TEST PERSON GAMMA"


def test_paid_back_quick_action_persists_across_recompute_and_merges(
    client, db_engine, token
) -> None:
    """D-177 P0: One-tap Paid back via /ingest/actions, inline /ingest/transactions, and
    cross-source merged hashes MUST persist as role='payback' across full recompute() and in
    GET /api/v1/sync/snapshot — even when the sender is marked as income or has no prior debit."""
    import uuid

    from app.models import Party, PartyText, TxnDerived
    from app.pipeline.recompute import recompute
    from tests.apiclient import get

    # Pre-mark TEST INCOME SENDER as an income party to prove per-credit payback_yes beats it.
    h1 = "f1" + "0" * 62
    t1 = WHEN + timedelta(days=20)
    ev1 = _event(
        h1,
        source="notification",
        bank="GPAY",
        direction="credit",
        amount_paise=50000,
        account_last4=None,
        counterparty="TEST INCOME SENDER",
        reference=None,
        utr_norm=None,
        when=t1,
        received_at=t1,
        time_inferred=False,
    )
    # 0) Out-of-order /ingest/actions BEFORE event arrives returns 404 without poisoning op_id!
    op_retry = str(uuid.uuid4())
    early = client.post(
        "/api/v1/ingest/actions",
        headers={"Authorization": f"Bearer {token}", "Idempotency-Key": op_retry},
        json={"client_event_hash": h1, "action": "payback_yes"},
    )
    assert early.status_code == 404

    # 1) Notification ingested, sender marked as income party, then payback_yes sent via
    #    /ingest/actions using the SAME op_retry key -> MUST succeed 200 and beat income!
    r_up1 = _upload_events(client, token, ev1)
    assert r_up1.status_code == 200 and r_up1.json()["counts"]["stored"] == 1
    txn1_id = r_up1.json()["new_transactions"][0]["id"]

    with sessionmaker(db_engine)() as s:
        owner_id = s.scalar(select(Transaction.owner_id).where(Transaction.id == txn1_id))
        party = Party(
            owner_id=owner_id,
            label="Test Income Sender",
            kind="unsure",
            income_label="Allowance",
            source="app",
        )
        s.add(party)
        s.flush()
        s.add(
            PartyText(owner_id=owner_id, party_id=party.id, text="TEST INCOME SENDER", source="app")
        )
        s.commit()
        recompute(s, owner_id, trigger="owner")
        assert s.get(TxnDerived, txn1_id).role == "income"

    r_act1 = client.post(
        "/api/v1/ingest/actions",
        headers={"Authorization": f"Bearer {token}", "Idempotency-Key": op_retry},
        json={"client_event_hash": h1, "action": "payback_yes"},
    )
    assert r_act1.status_code == 200

    with sessionmaker(db_engine)() as s:
        recompute(s, owner_id, trigger="owner")
        d1 = s.get(TxnDerived, txn1_id)
        assert d1.role == "payback" and d1.role_basis == "owner"

    # 2) Inline quick_action="payback_yes" on /ingest/transactions + full recompute()
    h2 = "f2" + "0" * 62
    t2 = t1 + timedelta(hours=1)
    ev2 = _event(
        h2,
        source="notification",
        bank="GPAY",
        direction="credit",
        amount_paise=75000,
        account_last4=None,
        counterparty="TEST FRIEND INLINE",
        reference=None,
        utr_norm=None,
        when=t2,
        received_at=t2,
        time_inferred=False,
        quick_action="payback_yes",
    )
    r_up2 = _upload_events(client, token, ev2)
    assert r_up2.status_code == 200 and r_up2.json()["counts"]["stored"] == 1
    txn2_id = r_up2.json()["new_transactions"][0]["id"]

    with sessionmaker(db_engine)() as s:
        recompute(s, owner_id, trigger="owner")
        d2 = s.get(TxnDerived, txn2_id)
        assert d2.role == "payback" and d2.role_basis == "owner"

    # 3) Notification updated in-place by SMS merge (Tier 3) + payback_yes on EITHER hash
    h3_notif = "f3" + "0" * 62
    h3_sms = "f3" + "1" * 62
    t3 = t1 + timedelta(hours=2)
    ev3_notif = _event(
        h3_notif,
        source="notification",
        bank="GPAY",
        direction="credit",
        amount_paise=99000,
        account_last4=None,
        counterparty="TEST PERSON MERGED",
        reference=None,
        utr_norm=None,
        when=t3,
        received_at=t3,
        time_inferred=False,
    )
    ev3_sms = _event(
        h3_sms,
        source="sms",
        bank="HDFC",
        direction="credit",
        amount_paise=99000,
        account_last4="0001",
        counterparty="*0019@ybl",
        reference="612300009911",
        utr_norm="612300009911",
        when=t3 + timedelta(seconds=3),
        received_at=t3 + timedelta(seconds=3),
        time_inferred=False,
    )
    r_up3n = _upload_events(client, token, ev3_notif)
    r_up3s = _upload_events(client, token, ev3_sms)
    assert r_up3n.json()["counts"]["stored"] == 1
    assert r_up3s.json()["counts"]["merged"] == 1
    txn3_id = r_up3n.json()["new_transactions"][0]["id"]

    # Action using the notification hash (activeHash when SMS updated alert in-place)
    r_act3 = client.post(
        "/api/v1/ingest/actions",
        headers={"Authorization": f"Bearer {token}", "Idempotency-Key": str(uuid.uuid4())},
        json={"client_event_hash": h3_notif, "action": "payback_yes"},
    )
    assert r_act3.status_code == 200 and r_act3.json()["result"]["transaction_id"] == txn3_id

    # Verify snapshot reflects role="payback" for all 3 transactions after recompute
    snap = get(client, "/api/v1/sync/snapshot").json()
    by_id = {t["id"]: t for t in snap["transactions"]}
    for tid in (txn1_id, txn2_id, txn3_id):
        assert by_id[tid]["role"] == "payback", tid
        assert by_id[tid]["role_basis"] == "owner", tid
        assert snap["profile"]["credit_answers"].get(str(tid)) == "paid_back"


def test_income_quick_action_persists_across_recompute_and_counts_in_income_only(
    client, db_engine, token
) -> None:
    """D-192: quick_action='income' (inline & /ingest/actions) keeps role='income' across
    recompute, counts in summary.income_paise, and never alters Spent or Paid back."""
    import uuid

    from tests.apiclient import get

    t_base = WHEN + timedelta(days=38)
    month = t_base.strftime("%Y-%m")
    h1 = "21" + "a" * 62
    h2 = "22" + "b" * 62

    ev1 = _event(
        h1,
        source="notification",
        bank="GPAY",
        direction="credit",
        amount_paise=250_000,
        account_last4=None,
        counterparty="TEST EMPLOYER INC",
        reference=None,
        utr_norm=None,
        when=t_base,
        received_at=t_base,
        time_inferred=False,
    )
    r1 = _upload_events(client, token, ev1)
    assert r1.status_code == 200
    tid1 = r1.json()["new_transactions"][0]["id"]

    act = client.post(
        "/api/v1/ingest/actions",
        headers={"Authorization": f"Bearer {token}", "Idempotency-Key": str(uuid.uuid4())},
        json={"client_event_hash": h1, "action": "income"},
    )
    assert act.status_code == 200, act.text

    ev2 = _event(
        h2,
        source="sms",
        bank="HDFC",
        direction="credit",
        amount_paise=150_000,
        account_last4="0001",
        counterparty="TEST FAMILY SENDER",
        reference="612300008811",
        utr_norm="612300008811",
        when=t_base + timedelta(minutes=2),
        received_at=t_base + timedelta(minutes=2),
        time_inferred=False,
        quick_action="income",
    )
    r2 = _upload_events(client, token, ev2)
    assert r2.status_code == 200
    tid2 = r2.json()["new_transactions"][0]["id"]

    # Force a full recompute directly and confirm income persists cleanly.
    with sessionmaker(db_engine)() as s:
        from app.pipeline.recompute import recompute

        owner_a = s.scalar(select(Transaction.owner_id).where(Transaction.id == tid1))
        recompute(s, owner_a, trigger="manual")

    snap = get(client, "/api/v1/sync/snapshot").json()
    by_id = {t["id"]: t for t in snap["transactions"]}
    for tid in (tid1, tid2):
        assert by_id[tid]["role"] == "income"
        assert by_id[tid]["role_basis"] == "owner"
        assert snap["profile"]["credit_answers"].get(str(tid)) == "income"

    m = next(x for x in snap["months"] if x["month"] == month)
    assert m["summary"]["income_paise"] == 400_000
    assert m["summary"]["spent_paise"] == 0
    assert m["summary"]["paid_back_paise"] == 0
