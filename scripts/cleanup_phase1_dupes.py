"""Dry-run-first cleanup script for Phase 1/2 historical SMS rescan duplicates (D-169).

Finds duplicate pairs where a newer `ingest_events`-backed active transaction duplicates an
older pre-Phase-1 (`raw_messages`-backed) or earlier active transaction:
  - Pass A: Exact same `(owner_id, direction, amount_paise, canonical_utr)`.
  - Pass B: Ref-less SMS duplicates with identical `(owner_id, bank, direction, amount_paise)`
    + compatible `account_last4` + same IST calendar day / ±30 min window + compatible payee,
    matched 1-to-1 so genuine repeated payments (e.g. two ₹1 payments on the same day doubled
    to 4) shrink cleanly back to 2 and NEVER collapse to 1.

Safety:
  - Defaults to `--dry-run` (read-only). Never modifies the DB unless `--apply` is passed.
  - Always preserves the OLDER / original transaction (keeping all user categories, labels,
    payback roles, and party links), repoints `ingest_events.transaction_id` to the kept row,
    backfills `utr_norm`, deletes only the duplicate row, bumps `data_versions`, and recomputes.

Usage (from repo root, after running `scripts\\backup_db.ps1`):
  backend\\.venv\\Scripts\\python.exe scripts\\cleanup_phase1_dupes.py --dry-run
  backend\\.venv\\Scripts\\python.exe scripts\\cleanup_phase1_dupes.py --apply
"""

from __future__ import annotations

import argparse
import sys
import uuid
from collections import defaultdict
from dataclasses import dataclass
from datetime import timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT / "backend") not in sys.path:
    sys.path.insert(0, str(ROOT / "backend"))

from sqlalchemy import create_engine, delete, or_, select  # noqa: E402
from sqlalchemy.orm import Session, sessionmaker  # noqa: E402

from app.api import ops  # noqa: E402
from app.config import settings  # noqa: E402
from app.engine.reconcile import IST  # noqa: E402
from app.models import (  # noqa: E402
    DuplicateCandidate,
    IngestEvent,
    OwnerCategory,
    OwnerLinkDecision,
    OwnerRole,
    Transaction,
    TransactionSource,
    TxnCheck,
    TxnDerived,
    TxnLabel,
    TxnLink,
)
from app.pipeline import version  # noqa: E402
from app.pipeline.dedupe import canonical_utr, payees_compatible  # noqa: E402
from app.pipeline.recompute import recompute  # noqa: E402

REFLESS_WINDOW = timedelta(minutes=30)


@dataclass(frozen=True)
class DupePair:
    owner_id: uuid.UUID
    kept_id: int
    dup_id: int
    match_pass: str  # "A_utr" | "B_refless_sms"
    date_ist: str
    direction: str
    amount_paise: int
    bank: str
    utr_norm: str | None


def find_duplicates(session: Session) -> list[DupePair]:
    """Identify all Phase 1/2 duplicate pairs without mutating the database."""
    txns = list(
        session.scalars(
            select(Transaction)
            .where(Transaction.status == "active")
            .order_by(Transaction.txn_time_utc, Transaction.id)
        )
    )
    raw_backed_ids = set(session.scalars(select(TransactionSource.transaction_id).distinct()))
    ingest_rows = list(session.execute(select(IngestEvent.transaction_id, IngestEvent.source)))
    ingest_sources: dict[int, set[str]] = defaultdict(set)
    for txn_id, src in ingest_rows:
        if txn_id is not None:
            ingest_sources[txn_id].add(src)

    pairs: list[DupePair] = []
    marked_dup: set[int] = set()

    # Pass A: exact same (owner_id, direction, amount_paise, canonical_utr)
    by_utr: dict[tuple[uuid.UUID, str, int, str], list[Transaction]] = defaultdict(list)
    for t in txns:
        utr = t.utr_norm or canonical_utr(t.reference, t.hints or ())
        if utr:
            by_utr[(t.owner_id, t.direction, t.amount_paise, utr)].append(t)

    for (owner_id, direction, amount_paise, utr), group in by_utr.items():
        if len(group) < 2:
            continue
        # Prefer pre-Phase-1 raw_messages-backed row, then earliest id
        ordered = sorted(group, key=lambda r: (0 if r.id in raw_backed_ids else 1, r.id))
        kept = ordered[0]
        for dup in ordered[1:]:
            # Only remove rows that came from ingest_events (not two legacy raw_messages rows)
            if dup.id not in ingest_sources and dup.id in raw_backed_ids:
                continue
            marked_dup.add(dup.id)
            pairs.append(
                DupePair(
                    owner_id=owner_id,
                    kept_id=kept.id,
                    dup_id=dup.id,
                    match_pass="A_utr",
                    date_ist=kept.txn_time_utc.astimezone(IST).strftime("%Y-%m-%d"),
                    direction=direction,
                    amount_paise=amount_paise,
                    bank=kept.bank,
                    utr_norm=utr,
                )
            )

    # Pass B: ref-less SMS duplicates (ingest_events source='sms' duplicating legacy raw_messages)
    # Matched 1-to-1 per legacy row so repeated genuine payments (e.g. 2 -> 4) shrink back to 2!
    legacy_pool: dict[tuple[uuid.UUID, str, str, int], list[Transaction]] = defaultdict(list)
    new_sms_refless: list[Transaction] = []
    for t in txns:
        if t.id in marked_dup:
            continue
        utr = t.utr_norm or canonical_utr(t.reference, t.hints or ())
        if utr is not None:
            continue
        if t.id in raw_backed_ids:
            legacy_pool[(t.owner_id, t.bank, t.direction, t.amount_paise)].append(t)
        elif "sms" in ingest_sources.get(t.id, ()):
            new_sms_refless.append(t)

    claimed_legacy: set[int] = set()
    for dup in new_sms_refless:
        candidates = legacy_pool.get((dup.owner_id, dup.bank, dup.direction, dup.amount_paise), [])
        dup_day = dup.txn_time_utc.astimezone(IST).date()
        best: Transaction | None = None
        best_gap: timedelta | None = None
        for orig in candidates:
            if orig.id in claimed_legacy:
                continue
            if dup.account_last4 and orig.account_last4 and dup.account_last4 != orig.account_last4:
                continue
            gap = abs(dup.txn_time_utc - orig.txn_time_utc)
            same_day = orig.txn_time_utc.astimezone(IST).date() == dup_day
            if not (
                gap <= REFLESS_WINDOW or (same_day and (dup.time_inferred or orig.time_inferred))
            ):
                continue
            if not payees_compatible(orig.counterparty_raw, dup.counterparty_raw):
                continue
            if best_gap is None or gap < best_gap:
                best = orig
                best_gap = gap
        if best is not None:
            claimed_legacy.add(best.id)
            marked_dup.add(dup.id)
            pairs.append(
                DupePair(
                    owner_id=dup.owner_id,
                    kept_id=best.id,
                    dup_id=dup.id,
                    match_pass="B_refless_sms",
                    date_ist=best.txn_time_utc.astimezone(IST).strftime("%Y-%m-%d"),
                    direction=dup.direction,
                    amount_paise=dup.amount_paise,
                    bank=best.bank,
                    utr_norm=None,
                )
            )

    return pairs


def apply_cleanup(session: Session, pairs: list[DupePair]) -> dict[str, int]:
    """Merge and delete duplicate rows inside the caller's transaction, then recompute."""
    if not pairs:
        return {"removed": 0, "owners": 0}
    owners: set[uuid.UUID] = set()
    for p in pairs:
        owners.add(p.owner_id)
        kept = session.get(Transaction, p.kept_id)
        dup = session.get(Transaction, p.dup_id)
        if kept is None or dup is None:
            continue
        if p.utr_norm and kept.utr_norm is None:
            kept.utr_norm = p.utr_norm

        # Repoint all ingest_events from dup -> kept so future rescans stay deduplicated.
        for ev in session.scalars(select(IngestEvent).where(IngestEvent.transaction_id == dup.id)):
            ev.transaction_id = kept.id

        # Preserve any owner metadata set on dup only if kept lacks it; delete dup's row either way.
        for model in (OwnerCategory, OwnerRole, TxnLabel, TxnCheck):
            dup_meta = session.get(model, dup.id)
            if dup_meta is not None:
                if session.get(model, kept.id) is None:
                    session.execute(
                        model.__table__.update()
                        .where(model.transaction_id == dup.id)
                        .values(transaction_id=kept.id)
                    )
                else:
                    session.delete(dup_meta)

        # Clean up FK children pointing to dup.id before deleting dup.
        session.execute(delete(TransactionSource).where(TransactionSource.transaction_id == dup.id))
        session.execute(delete(TxnDerived).where(TxnDerived.transaction_id == dup.id))
        session.execute(
            delete(DuplicateCandidate).where(
                or_(DuplicateCandidate.txn_a == dup.id, DuplicateCandidate.txn_b == dup.id)
            )
        )
        session.execute(
            delete(TxnLink).where(or_(TxnLink.txn_a == dup.id, TxnLink.txn_b == dup.id))
        )
        session.execute(
            delete(OwnerLinkDecision).where(
                or_(OwnerLinkDecision.txn_a == dup.id, OwnerLinkDecision.txn_b == dup.id)
            )
        )
        session.execute(
            TxnDerived.__table__.update()
            .where(TxnDerived.duplicate_of == dup.id)
            .values(duplicate_of=None)
        )
        session.flush()
        session.delete(dup)

    session.flush()
    for owner_id in sorted(owners):
        ops.mark(session, owner_id)
        recompute(session, owner_id, trigger="manual")
        version.bump(session, owner_id)
    session.flush()
    return {"removed": len(pairs), "owners": len(owners)}


def _format_paise(paise: int) -> str:
    return f"Rs.{paise // 100:,}.{paise % 100:02d}"


def _print_report(session: Session, pairs: list[DupePair], applied: bool) -> None:
    pass_a = sum(1 for p in pairs if p.match_pass == "A_utr")
    pass_b = sum(1 for p in pairs if p.match_pass == "B_refless_sms")
    active_count = len(
        list(session.scalars(select(Transaction.id).where(Transaction.status == "active")))
    )
    mode = "APPLIED" if applied else "DRY-RUN (read-only, no rows modified)"
    print(f"=== Phase 1/2 Duplicate Cleanup [{mode}] ===")
    print(f"Active transactions now : {active_count}")
    print(
        f"Duplicate pairs found   : {len(pairs)} "
        f"(Pass A UTR: {pass_a}, Pass B ref-less SMS: {pass_b})"
    )
    if not applied:
        print(f"Active txns after apply : {active_count - len(pairs)}")
    if pairs:
        print("\nPairs (kept_id <- dup_id | pass | date_ist | bank | dir | amount_inr):")
        for p in pairs:
            print(
                f"  {p.kept_id:>6} <- {p.dup_id:<6} | {p.match_pass:<13} | {p.date_ist} | "
                f"{p.bank:<6} | {p.direction:<6} | {_format_paise(p.amount_paise)}"
            )
    if not applied and pairs:
        print(
            "\nReview the list above. Back up first (`scripts\\backup_db.ps1`), "
            "then re-run with --apply."
        )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Clean up Phase 1/2 historical SMS duplicates.")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument(
        "--dry-run", action="store_true", help="Report duplicates without writing (default)."
    )
    mode.add_argument(
        "--apply", action="store_true", help="Merge & remove duplicates transactionally."
    )
    parser.add_argument("--database-url", default=None, help="Override DATABASE_URL.")
    args = parser.parse_args(argv)

    url = args.database_url or settings.database_url
    engine = create_engine(url)
    try:
        with sessionmaker(engine)() as session:
            pairs = find_duplicates(session)
            if args.apply:
                apply_cleanup(session, pairs)
                session.commit()
                _print_report(session, pairs, applied=True)
            else:
                _print_report(session, pairs, applied=False)
    finally:
        engine.dispose()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
