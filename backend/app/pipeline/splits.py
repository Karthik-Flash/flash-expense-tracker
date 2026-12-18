"""Single-player bill splitting domain logic (UpgradePhase 3, D-173).

Every amount is exact integer paise: `owner_share_paise + sum(share_paise) == total_paise`.
Creating a split NEVER alters the underlying debit's Spent amount; settling a friend's share
with a linked incoming credit marks that credit as an owner-confirmed payback (`scope='one'`)
so Spent, Paid back, and Net reconcile cleanly.
"""

from __future__ import annotations

import re
import uuid
from collections import defaultdict
from datetime import UTC, datetime

from sqlalchemy import delete, select
from sqlalchemy.orm import Session

from app.models import SPLIT_MODES, OwnerRole, Party, Split, SplitShare, Transaction
from app.pipeline.owner_actions import ONE, ActionError

MAX_PARTICIPANTS = 20
MAX_NAME = 80
MAX_NOTE = 120
_VPA_RE = re.compile(r"^[A-Za-z0-9._-]{2,64}@[A-Za-z0-9.-]{2,32}$")


def clean_vpa(raw: str | None) -> str | None:
    """Validate and normalize a UPI VPA (`name@handle`). Blank/None clears it."""
    if raw is None:
        return None
    trimmed = raw.strip().lower()
    if not trimmed:
        return None
    if not _VPA_RE.fullmatch(trimmed):
        raise ActionError("invalid", "enter a valid UPI ID like name@bank")
    return trimmed


def equal_split_paise(total_paise: int, count: int) -> list[int]:
    """Divide `total_paise` across `count` people in exact integer paise (owner is index 0).

    Any remainder paise is distributed deterministically (+1 paise each from index 0 upward)
    so `sum(parts) == total_paise` holds for every positive integer amount and headcount.
    """
    if total_paise <= 0 or count < 2 or count > MAX_PARTICIPANTS + 1:
        raise ActionError("invalid", "equal split needs a positive amount and 2 to 21 people")
    base, rem = divmod(total_paise, count)
    return [base + (1 if i < rem else 0) for i in range(count)]


def _iso(dt: datetime | None) -> str | None:
    return dt.astimezone(UTC).isoformat().replace("+00:00", "Z") if dt is not None else None


def _share_status(share_paise: int, settled_paise: int) -> str:
    if settled_paise >= share_paise:
        return "settled"
    if settled_paise > 0:
        return "partial"
    return "pending"


def serialize_split(split: Split, shares: list[SplitShare]) -> dict:
    ordered = sorted(shares, key=lambda s: s.id)
    owed = sum(s.share_paise for s in ordered)
    settled_total = sum(s.settled_paise for s in ordered)
    return {
        "id": split.id,
        "transaction_id": split.transaction_id,
        "mode": split.mode,
        "total_paise": split.total_paise,
        "owner_share_paise": split.owner_share_paise,
        "owed_total_paise": owed,
        "settled_total_paise": settled_total,
        "pending_paise": owed - settled_total,
        "note": split.note,
        "created_at": _iso(split.created_at),
        "updated_at": _iso(split.updated_at),
        "shares": [
            {
                "id": sh.id,
                "party_id": sh.party_id,
                "person_id": f"p_{sh.party_id}" if sh.party_id is not None else None,
                "participant_name": sh.participant_name,
                "share_paise": sh.share_paise,
                "settled_paise": sh.settled_paise,
                "pending_paise": sh.share_paise - sh.settled_paise,
                "settled_txn_id": sh.settled_txn_id,
                "status": sh.status,
            }
            for sh in ordered
        ],
    }


def splits_of(session: Session, owner_id: uuid.UUID) -> list[dict]:
    """Every split on an active transaction of `owner_id`, newest first, with participant shares."""
    splits = session.scalars(
        select(Split)
        .join(Transaction, Transaction.id == Split.transaction_id)
        .where(Split.owner_id == owner_id, Transaction.status == "active")
        .order_by(Split.id.desc())
    ).all()
    if not splits:
        return []
    split_ids = [sp.id for sp in splits]
    shares = session.scalars(
        select(SplitShare)
        .where(SplitShare.owner_id == owner_id, SplitShare.split_id.in_(split_ids))
        .order_by(SplitShare.id)
    ).all()
    by_split: dict[int, list[SplitShare]] = defaultdict(list)
    for sh in shares:
        by_split[sh.split_id].append(sh)
    return [serialize_split(sp, by_split[sp.id]) for sp in splits]


def _parse_party_id(
    session: Session, owner_id: uuid.UUID, raw_party_id: int | None, person_id: str | None
) -> int | None:
    pid = raw_party_id
    if pid is None and person_id and person_id.startswith("p_") and person_id[2:].isdigit():
        pid = int(person_id[2:])
    if pid is None:
        return None
    party = session.scalar(select(Party).where(Party.id == pid, Party.owner_id == owner_id))
    if party is None:
        raise ActionError("not_found", "person not found")
    return party.id


def upsert_split(
    session: Session,
    owner_id: uuid.UUID,
    txn_id: int,
    *,
    mode: str,
    owner_share_paise: int,
    shares_in: list[dict],
    note: str | None = None,
) -> dict:
    """Create or update a bill split on an active debit transaction of `owner_id`."""
    if mode not in SPLIT_MODES:
        raise ActionError("invalid", "mode must be equal or itemized")
    txn = session.scalar(
        select(Transaction).where(
            Transaction.id == txn_id,
            Transaction.owner_id == owner_id,
            Transaction.status == "active",
        )
    )
    if txn is None:
        raise ActionError("not_found", "transaction not found")
    if txn.direction != "debit":
        raise ActionError("invalid", "only debit payments can be split")
    if not 1 <= len(shares_in) <= MAX_PARTICIPANTS:
        raise ActionError("invalid", f"a split needs 1 to {MAX_PARTICIPANTS} friends")
    if owner_share_paise < 0:
        raise ActionError("invalid", "your share cannot be negative")

    clean_note = " ".join((note or "").split())[:MAX_NOTE] or None
    parsed_shares: list[dict] = []
    friends_sum = 0
    for row in shares_in:
        name = " ".join((row.get("participant_name") or "").split())
        if not 1 <= len(name) <= MAX_NAME:
            raise ActionError("invalid", f"participant name must be 1 to {MAX_NAME} characters")
        amt = int(row.get("share_paise") or 0)
        if amt <= 0:
            raise ActionError("invalid", "every friend's share must be greater than zero")
        pid = _parse_party_id(session, owner_id, row.get("party_id"), row.get("person_id"))
        friends_sum += amt
        parsed_shares.append(
            {
                "party_id": pid,
                "participant_name": name,
                "share_paise": amt,
            }
        )

    if owner_share_paise + friends_sum != txn.amount_paise:
        raise ActionError(
            "invalid",
            "shares plus your share must equal the exact transaction amount in paise",
        )

    now = datetime.now(UTC)
    existing = session.scalar(
        select(Split).where(Split.owner_id == owner_id, Split.transaction_id == txn.id)
    )
    prior_settlements: dict[tuple[int | None, str], tuple[int, int | None]] = {}
    if existing is not None:
        old_shares = session.scalars(
            select(SplitShare).where(SplitShare.split_id == existing.id)
        ).all()
        for old in old_shares:
            if old.settled_paise > 0:
                prior_settlements[(old.party_id, old.participant_name.casefold())] = (
                    old.settled_paise,
                    old.settled_txn_id,
                )
        existing.mode = mode
        existing.total_paise = txn.amount_paise
        existing.owner_share_paise = owner_share_paise
        existing.note = clean_note
        existing.updated_at = now
        session.execute(delete(SplitShare).where(SplitShare.split_id == existing.id))
        split = existing
    else:
        split = Split(
            owner_id=owner_id,
            transaction_id=txn.id,
            mode=mode,
            total_paise=txn.amount_paise,
            owner_share_paise=owner_share_paise,
            note=clean_note,
            created_at=now,
            updated_at=now,
        )
        session.add(split)
        session.flush()

    created_shares: list[SplitShare] = []
    for item in parsed_shares:
        key = (item["party_id"], item["participant_name"].casefold())
        prev_settled, prev_txn = prior_settlements.pop(key, (0, None))
        settled_amt = min(prev_settled, item["share_paise"])
        sh = SplitShare(
            owner_id=owner_id,
            split_id=split.id,
            party_id=item["party_id"],
            participant_name=item["participant_name"],
            share_paise=item["share_paise"],
            settled_paise=settled_amt,
            settled_txn_id=prev_txn if settled_amt > 0 else None,
            status=_share_status(item["share_paise"], settled_amt),
            created_at=now,
            updated_at=now,
        )
        session.add(sh)
        created_shares.append(sh)
    session.flush()
    return serialize_split(split, created_shares)


def delete_split(session: Session, owner_id: uuid.UUID, txn_id: int) -> None:
    split = session.scalar(
        select(Split).where(Split.owner_id == owner_id, Split.transaction_id == txn_id)
    )
    if split is None:
        raise ActionError("not_found", "split not found")
    session.execute(delete(SplitShare).where(SplitShare.split_id == split.id))
    session.delete(split)
    session.flush()


def settle_share(
    session: Session,
    owner_id: uuid.UUID,
    split_id: int,
    share_id: int,
    *,
    settled_paise: int | None = None,
    settled_txn_id: int | None = None,
    source: str = "app",
) -> tuple[dict, bool]:
    """Mark a split share settled (full or partial), optionally linking an incoming credit.

    Returns `(serialized_split, marked_payback_role)`. When `settled_txn_id` is linked and that
    credit has no owner role yet, writes `OwnerRole(role='payback', scope='one')` so Paid back
    and Net reflect the payback automatically without double-counting Spent.
    """
    split = session.scalar(select(Split).where(Split.id == split_id, Split.owner_id == owner_id))
    if split is None:
        raise ActionError("not_found", "split not found")
    share = session.scalar(
        select(SplitShare).where(
            SplitShare.id == share_id,
            SplitShare.split_id == split.id,
            SplitShare.owner_id == owner_id,
        )
    )
    if share is None:
        raise ActionError("not_found", "split share not found")

    amount = share.share_paise if settled_paise is None else int(settled_paise)
    if not 1 <= amount <= share.share_paise:
        raise ActionError("invalid", "settled amount must be between 1 paise and the share amount")

    marked_payback = False
    now = datetime.now(UTC)
    if settled_txn_id is not None:
        credit = session.scalar(
            select(Transaction).where(
                Transaction.id == settled_txn_id,
                Transaction.owner_id == owner_id,
                Transaction.status == "active",
            )
        )
        if credit is None:
            raise ActionError("not_found", "credit transaction not found")
        if credit.direction != "credit":
            raise ActionError("invalid", "linked settlement transaction must be a credit")
        existing_role = session.get(OwnerRole, credit.id)
        if existing_role is None:
            session.add(
                OwnerRole(
                    transaction_id=credit.id,
                    owner_id=owner_id,
                    role="payback",
                    decided_at=now,
                    source=source,
                    scope=ONE,
                )
            )
            marked_payback = True
        share.settled_txn_id = credit.id
    else:
        share.settled_txn_id = None

    share.settled_paise = amount
    share.status = _share_status(share.share_paise, amount)
    share.updated_at = now
    split.updated_at = now
    session.flush()
    all_shares = session.scalars(select(SplitShare).where(SplitShare.split_id == split.id)).all()
    return serialize_split(split, list(all_shares)), marked_payback


def unsettle_share(session: Session, owner_id: uuid.UUID, split_id: int, share_id: int) -> dict:
    split = session.scalar(select(Split).where(Split.id == split_id, Split.owner_id == owner_id))
    if split is None:
        raise ActionError("not_found", "split not found")
    share = session.scalar(
        select(SplitShare).where(
            SplitShare.id == share_id,
            SplitShare.split_id == split.id,
            SplitShare.owner_id == owner_id,
        )
    )
    if share is None:
        raise ActionError("not_found", "split share not found")
    now = datetime.now(UTC)
    share.settled_paise = 0
    share.settled_txn_id = None
    share.status = "pending"
    share.updated_at = now
    split.updated_at = now
    session.flush()
    all_shares = session.scalars(select(SplitShare).where(SplitShare.split_id == split.id)).all()
    return serialize_split(split, list(all_shares))
