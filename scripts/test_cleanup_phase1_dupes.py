"""Tests for scripts/cleanup_phase1_dupes.py (P0 hotfix, D-169). Fake data only."""

import sys
import uuid
from datetime import UTC, datetime, timedelta
from pathlib import Path

_SCRIPTS_DIR = Path(__file__).resolve().parent
if str(_SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(_SCRIPTS_DIR))

import cleanup_phase1_dupes as cleanup  # noqa: E402
from sqlalchemy import create_engine, select  # noqa: E402
from sqlalchemy.orm import sessionmaker  # noqa: E402

from app.db import Base  # noqa: E402
from app.models import (  # noqa: E402
    DataVersion,
    IngestEvent,
    Label,
    OwnerCategory,
    ParseResult,
    RawMessage,
    Transaction,
    TransactionSource,
    TxnLabel,
)
from app.pipeline.dedupe import legacy_ref_key, utr_key  # noqa: E402

OWNER = uuid.UUID("00000000-0000-4000-8000-000000000001")
T0 = datetime(2026, 11, 22, 9, 0, 0, tzinfo=UTC)


def _add_raw_txn(
    s,
    *,
    dedupe_key: str,
    bank: str = "HDFC",
    direction: str = "debit",
    amount_paise: int = 10000,
    counterparty: str = "TEST MERCHANT",
    reference: str | None = None,
    utr_norm: str | None = None,
    when: datetime = T0,
    account_last4: str = "0001",
    raw_tag: str = "r1",
) -> Transaction:
    raw = RawMessage(
        owner_id=OWNER,
        source="live_sms",
        sender_raw=f"VM-{bank}BK-S",
        sender_core=f"{bank}BK",
        body=f"FAKE SMS {raw_tag}",
        received_at=when,
        content_hash=f"{raw_tag:<64}".replace(" ", "0"),
    )
    s.add(raw)
    s.flush()
    pr = ParseResult(
        raw_message_id=raw.id,
        parser_version="hdfc-1.1.0",
        status="parsed",
        is_current=True,
        bank=bank,
        template_id="H01",
        type=direction,
        direction=direction,
        amount_paise=amount_paise,
        currency="INR",
        account_last4=account_last4,
        channel="upi",
        counterparty_raw=counterparty,
        reference=reference,
        txn_time_utc=when,
        time_inferred=True,
        hints=[],
    )
    s.add(pr)
    s.flush()
    t = Transaction(
        owner_id=OWNER,
        dedupe_key=dedupe_key,
        type=direction,
        direction=direction,
        amount_paise=amount_paise,
        currency="INR",
        account_last4=account_last4,
        channel="upi",
        counterparty_raw=counterparty,
        reference=reference,
        utr_norm=utr_norm,
        txn_time_utc=when,
        time_inferred=True,
        bank=bank,
        hints=[],
        status="active",
    )
    s.add(t)
    s.flush()
    s.add(TransactionSource(transaction_id=t.id, raw_message_id=raw.id, parse_result_id=pr.id))
    return t


def _add_ingest_txn(
    s,
    *,
    dedupe_key: str,
    event_hash: str,
    bank: str = "HDFC",
    direction: str = "debit",
    amount_paise: int = 10000,
    counterparty: str = "TEST MERCHANT",
    reference: str | None = None,
    utr_norm: str | None = None,
    when: datetime = T0,
    account_last4: str = "0001",
) -> Transaction:
    t = Transaction(
        owner_id=OWNER,
        dedupe_key=dedupe_key,
        type=direction,
        direction=direction,
        amount_paise=amount_paise,
        currency="INR",
        account_last4=account_last4,
        channel="upi",
        counterparty_raw=counterparty,
        reference=reference,
        utr_norm=utr_norm,
        txn_time_utc=when,
        time_inferred=True,
        bank=bank,
        hints=[],
        status="active",
    )
    s.add(t)
    s.flush()
    s.add(
        IngestEvent(
            owner_id=OWNER,
            client_event_hash=event_hash,
            source="sms",
            origin="inbox",
            parser_version="hdfc-1.3.0",
            received_at=when,
            transaction_id=t.id,
        )
    )
    return t


def test_cleanup_dry_run_and_apply_preserves_original_and_repeated_legit_txns(
    tmp_path: Path,
) -> None:
    url = f"sqlite:///{(tmp_path / 'dupes.db').as_posix()}"
    engine = create_engine(url)
    Base.metadata.create_all(engine)

    with sessionmaker(engine)() as s:
        # 1. Pass A: Pre-Phase-1 UTR row (old `ref` key, utr_norm=None) + Phase-1 duplicate
        orig_utr = _add_raw_txn(
            s,
            dedupe_key=legacy_ref_key("HDFC", "debit", 200000, "612300000111"),
            amount_paise=200000,
            counterparty="test.person@okaxis",
            reference="612300000111",
            utr_norm=None,
            raw_tag="r_utr",
        )
        # User set a one-off category and label on the original row
        lab = Label(owner_id=OWNER, name="Test Label", source="app")
        s.add(lab)
        s.flush()
        s.add(
            OwnerCategory(
                transaction_id=orig_utr.id,
                owner_id=OWNER,
                category="shopping",
                decided_at=T0,
                source="app",
            )
        )
        s.add(
            TxnLabel(
                transaction_id=orig_utr.id,
                owner_id=OWNER,
                label_id=lab.id,
                source="app",
            )
        )
        dup_utr = _add_ingest_txn(
            s,
            dedupe_key=utr_key("debit", 200000, "612300000111"),
            event_hash="a" * 64,
            amount_paise=200000,
            counterparty="test.person@okaxis",
            reference="612300000111",
            utr_norm="612300000111",
        )

        # 2. Pass B: Ref-less card/AutoPay SMS duplicated by rescan (Google Rs.442.78)
        orig_card = _add_raw_txn(
            s,
            dedupe_key="old_raw_google_1",
            amount_paise=44278,
            counterparty="GOOGLE",
            reference=None,
            when=T0 + timedelta(hours=1),
            raw_tag="r_card",
        )
        dup_card = _add_ingest_txn(
            s,
            dedupe_key="new_evt_google_1",
            event_hash="b" * 64,
            amount_paise=44278,
            counterparty="GOOGLE",
            reference=None,
            when=T0 + timedelta(hours=1, seconds=10),
        )

        # 3. Pass B 1-to-1 safety: TWO genuine Rs.1 payments doubled to 4 -> must shrink to 2!
        orig_1a = _add_raw_txn(
            s,
            dedupe_key="old_raw_1a",
            amount_paise=100,
            counterparty="test.person@okaxis",
            when=T0 + timedelta(hours=2),
            raw_tag="r_1a",
        )
        orig_1b = _add_raw_txn(
            s,
            dedupe_key="old_raw_1b",
            amount_paise=100,
            counterparty="test.person@okaxis",
            when=T0 + timedelta(hours=2, minutes=1),
            raw_tag="r_1b",
        )
        _add_ingest_txn(
            s,
            dedupe_key="new_evt_1a",
            event_hash="c" * 64,
            amount_paise=100,
            counterparty="test.person@okaxis",
            when=T0 + timedelta(hours=2, seconds=2),
        )
        _add_ingest_txn(
            s,
            dedupe_key="new_evt_1b",
            event_hash="d" * 64,
            amount_paise=100,
            counterparty="test.person@okaxis",
            when=T0 + timedelta(hours=2, minutes=1, seconds=2),
        )
        s.commit()
        orig_ids = {orig_utr.id, orig_card.id, orig_1a.id, orig_1b.id}
        dup_ids = {dup_utr.id, dup_card.id}

    # Dry-run MUST NOT mutate any rows
    assert cleanup.main(["--dry-run", "--database-url", url]) == 0
    with sessionmaker(engine)() as s:
        assert len(s.scalars(select(Transaction)).all()) == 8

    # Apply MUST remove 4 duplicates, keeping all 4 originals + owner metadata + ingest_events
    assert cleanup.main(["--apply", "--database-url", url]) == 0
    with sessionmaker(engine)() as s:
        remaining = s.scalars(select(Transaction).order_by(Transaction.id)).all()
        assert {t.id for t in remaining} == orig_ids
        assert not (dup_ids & {t.id for t in remaining})
        kept_utr = s.get(Transaction, orig_utr.id)
        assert kept_utr.utr_norm == "612300000111"
        assert s.get(OwnerCategory, orig_utr.id).category == "shopping"
        assert s.get(TxnLabel, orig_utr.id) is not None
        # All 4 ingest_events were repointed to kept original rows (none orphaned)
        events = s.scalars(select(IngestEvent)).all()
        assert len(events) == 4 and {e.transaction_id for e in events} == orig_ids
        # DataVersion bumped so snapshot ETag invalidates
        dv = s.scalar(select(DataVersion))
        assert dv is not None and dv.version >= 1
    engine.dispose()
