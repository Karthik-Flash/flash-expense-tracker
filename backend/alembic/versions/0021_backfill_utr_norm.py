"""Backfill transactions.utr_norm for pre-Phase-1 rows (P0 dedupe hotfix, D-169)

Populates `transactions.utr_norm` for every existing row where `utr_norm IS NULL` and
`reference IS NOT NULL` using the exact `canonical_utr()` rule (12-digit UPI/IMPS RRN or
16-22 char NEFT/RTGS UTR with >=6 digits; never mandate IDs or short card auth codes).

Safe on databases that already contain duplicate rows (no new unique constraint added).
Downgrade is a safe no-op; rolling back to 0019 via 0020 drops `utr_norm`.

Revision ID: 0021
Revises: 0020
Create Date: 2026-12-17 22:10:00

"""

import json
import re
from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0021"
down_revision: str | Sequence[str] | None = "0020"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_REF12 = re.compile(r"(?<!\d)\d{12}(?!\d)")
_NEFT_UTR = re.compile(r"^[A-Za-z0-9]{16,22}$")


def _canonical_utr(reference: str | None, hints: object) -> str | None:
    if not reference:
        return None
    if isinstance(hints, str):
        try:
            parsed_hints = json.loads(hints)
        except ValueError:
            parsed_hints = ()
    elif isinstance(hints, (list, tuple, set)):
        parsed_hints = hints
    else:
        parsed_hints = ()
    if "mandate_reference" in parsed_hints:
        return None
    trimmed = reference.strip()
    found12 = _REF12.findall(trimmed)
    if len(found12) == 1:
        return found12[0]
    if _NEFT_UTR.fullmatch(trimmed) and sum(c.isdigit() for c in trimmed) >= 6:
        return trimmed.upper()
    return None


def upgrade() -> None:
    conn = op.get_bind()
    txns = sa.table(
        "transactions",
        sa.column("id", sa.BigInteger),
        sa.column("reference", sa.Text),
        sa.column("hints", sa.JSON),
        sa.column("utr_norm", sa.String),
    )
    rows = conn.execute(
        sa.select(txns.c.id, txns.c.reference, txns.c.hints).where(
            txns.c.utr_norm.is_(None), txns.c.reference.is_not(None)
        )
    ).all()
    updates: list[dict[str, object]] = []
    for txn_id, ref, hints in rows:
        utr = _canonical_utr(ref, hints)
        if utr is not None:
            updates.append({"txn_id": txn_id, "utr": utr})
    if updates:
        stmt = (
            txns.update()
            .where(txns.c.id == sa.bindparam("txn_id"))
            .values(utr_norm=sa.bindparam("utr"))
        )
        conn.execute(stmt, updates)


def downgrade() -> None:
    # Pure data backfill on nullable transactions.utr_norm; 0020's downgrade drops the column.
    pass
