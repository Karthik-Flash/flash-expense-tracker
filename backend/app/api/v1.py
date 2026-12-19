"""Data API under /api/v1 (docs/api.md). Every route needs a login; every query and write
is scoped to the token's owner. Money is integer paise; times are UTC ISO strings.
No response holds raw message text or a reference.

Writes use source "app", are idempotent, and end with one recompute in the same database
transaction: the answer and the derived rows are saved together, or nothing is. With an
Idempotency-Key a repeat writes nothing and gets the first answer (app/api/ops.py). Every
read first runs a recompute a deferred write left (D-094).
"""

import uuid
from collections import defaultdict
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from types import SimpleNamespace
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Path, Query
from pydantic import (
    AwareDatetime,
    BaseModel,
    ConfigDict,
    Field,
    StrictBool,
    StrictInt,
    model_validator,
)
from sqlalchemy import and_, func, or_, select
from sqlalchemy.orm import Session

from app.api import ops
from app.api.auth import current_owner
from app.db import get_session
from app.engine import suggest
from app.engine.categorise import (
    CATEGORIES,
    GUESS_RULES,
    SPENDING_ROLES,
    UNCATEGORISED,
    breakdown,
    label_view,
)
from app.engine.credits import credit_senders, sender_id
from app.engine.merchant import channel_for, normalise_merchant
from app.engine.parsers.generic import HINT as GENERIC
from app.engine.reconcile import IST, ist_month, totals
from app.models import (
    Label,
    ParseResult,
    Party,
    PartyText,
    RawMessage,
    Transaction,
    TxnCheck,
    TxnDerived,
    TxnLabel,
)
from app.pipeline import attachments, owner_actions, splits
from app.pipeline.owner_actions import ActionError
from app.pipeline.recompute import OwnerDataError, last_run_time, plan, stale_reason

router = APIRouter(prefix="/api/v1", dependencies=[Depends(current_owner)])
Owner = Annotated[uuid.UUID, Depends(current_owner)]
Db = Annotated[Session, Depends(get_session)]
Month = Annotated[str, Query(pattern=r"^\d{4}-\d{2}$", description="IST month, YYYY-MM")]
MAX_ID = 2**63 - 1  # a BIGINT: a larger id is a 422, not a database error (D-150)
Id = Annotated[int, Path(ge=1, le=MAX_ID)]
Fresh = [Depends(ops.fresh_reads)]  # every read: a deferred recompute runs first
NOT_COUNTED = ("foreign_currency_deferred", "no_parser_for_bank", "generic_unsure")


class Body(BaseModel):
    model_config = ConfigDict(extra="forbid")


class SenderAnswer(Body):
    answer: Literal["friend", "income", "ignore"]
    label: str | None = Field(None, max_length=200)  # the rules: owner_actions.clean_name


class CategoryAnswer(Body):
    category: str = Field(max_length=40)
    scope: Literal["merchant", "transaction", "txn", "future"]


class CreditAnswer(Body):
    """Paid back, Not paid back or Income for this one credit (D-149, D-156)."""

    answer: Literal["paid_back", "not_paid_back", "income"]


class LeaveAnswer(Body):
    """ "Leave as is" (D-156): which To-do question stops for this payment's payee."""

    question: Literal["category", "sender"]


class NewLabel(Body):
    name: str = Field(max_length=200)  # the rules: owner_actions.clean_name


class PersonName(Body):
    name: str = Field(max_length=200)  # the rules: owner_actions.clean_name


class OwnerNames(Body):
    names: list[Annotated[str, Field(max_length=200)]] = Field(
        max_length=6
    )  # the rules: owner_actions.set_owner_names


class PartyKind(Body):
    kind: Literal["self", "investment"]


class PersonJoin(Body):
    """Same as: `into` is a transaction of the person to join; `role` the answer the person
    keeps when the two have different ones (D-096)."""

    into: int = Field(ge=1, le=MAX_ID)
    role: Literal["friend", "income", "ignore", "none"] | None = None


class LabelAnswer(Body):
    """An existing label, or a new one made and attached in the same write (4B-2)."""

    label_id: int | None = Field(None, ge=1, le=MAX_ID)
    new_label: str | None = Field(None, max_length=200)

    @model_validator(mode="after")
    def one_of(self) -> "LabelAnswer":
        if (self.label_id is None) == (self.new_label is None):
            raise ValueError("send label_id or new_label")
        return self


def _now() -> datetime:
    return datetime.now(UTC)


def _month(month: str) -> tuple[datetime, datetime]:
    try:
        return ist_month(month)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from None


def _iso(moment: datetime | None) -> str | None:
    return moment.astimezone(UTC).isoformat().replace("+00:00", "Z") if moment else None


def _stored(session: Session, owner: uuid.UUID, *where) -> list:
    """Stored derived rows with their transaction, for one owner."""
    query = (
        select(Transaction, TxnDerived)
        .join(TxnDerived, TxnDerived.transaction_id == Transaction.id)
        .where(Transaction.owner_id == owner, Transaction.status == "active", *where)
    )
    return list(session.execute(query))


def _engine_view(rows: list) -> tuple[list, dict, dict]:
    """Stored rows as the engine's inputs for totals(), breakdown() and label_view()."""
    txns = [
        SimpleNamespace(
            id=t.id, amount_paise=t.amount_paise, txn_time_utc=t.txn_time_utc, direction=t.direction
        )
        for t, _ in rows
    ]
    roles = {t.id: SimpleNamespace(role=d.role, basis=d.role_basis) for t, d in rows}
    categories = {t.id: SimpleNamespace(category=d.category) for t, d in rows}
    return txns, roles, categories


@dataclass(frozen=True)
class Investments:
    """How investments show (D-136): the owner's setting, and the payments an open "Is this an
    investment?" question is about (they stay in Spent until the owner answers)."""

    in_spent: bool = False
    suggested: frozenset[int] = frozenset()


NO_INVESTMENTS = Investments()


def investments(session: Session, owner: uuid.UUID, found: dict | None = None) -> Investments:
    found = _suggestions(session, owner, ()) if found is None else found
    suggested = frozenset(
        i for (kind, _), entry in found.items() if kind == "investment" for i in entry["txn_ids"]
    )
    in_spent = owner_actions.owner_settings(session, owner)["count_investments_in_spent"]
    return Investments(in_spent, suggested)


def investment_of(d: TxnDerived, t: Transaction, inv: Investments) -> str | None:
    """confirmed (the owner said Investments), suggested (asked, not answered), or None."""
    if d.role == "investment":
        return "confirmed"
    if t.id in inv.suggested and d.role not in ("ignored", "duplicate", "self_transfer"):
        return "suggested"
    return None


def _categories(parts: dict[str, int]) -> list[dict]:
    return [{"slug": s, "name": CATEGORIES[s], "amount_paise": v} for s, v in parts.items()]


def _person(owner: uuid.UUID, t: Transaction, d: TxnDerived) -> str | None:
    """Who the money went to or came from: the owner party its text matches (p_), else the
    sender id of its text (s_, as in /senders). One person under a name and a UPI ID is one
    only once the owner lists both texts on one party."""
    if d.party_id is not None:
        return f"p_{d.party_id}"
    return sender_id(str(owner), d.merchant_key, t.id) if d.merchant_key else None


def engine_name(t: Transaction) -> str | None:
    """The merchant engine's name for a transaction's text: the identifier as the bank wrote
    it, cleaned (a name, or a UPI ID such as a masked one)."""
    return normalise_merchant(t.counterparty_raw, channel_for(t.channel, t.hints)).display_name


def _identifier(t: Transaction, d: TxnDerived) -> str | None:
    """Under a person's name, the identifier this row came from; None when they agree."""
    if d.party_id is None:
        return None
    name = engine_name(t)
    return name if name != d.display_name else None


def _item(
    owner: uuid.UUID,
    t: Transaction,
    d: TxnDerived,
    lab: Label | None,
    checked: int | None,
    inv: Investments = NO_INVESTMENTS,
) -> dict:
    hints = t.hints or ()
    generic = GENERIC in hints  # read by the generic parser (D-101)
    statement = "statement" in hints  # read from the bank statement (D-120)
    asks = generic or "statement_check" in hints
    return {
        "id": t.id,
        "time_utc": _iso(t.txn_time_utc),
        "time_inferred": bool(t.time_inferred),
        "amount_paise": t.amount_paise,
        "direction": t.direction,
        "display_name": d.display_name,
        "identifier": _identifier(t, d),
        "person_id": _person(owner, t, d),
        "role": d.role,
        "role_basis": d.role_basis,
        "category": d.category,
        "category_name": CATEGORIES.get(d.category, d.category),
        "category_basis": d.category_basis,
        # A guess from the name (D-119): "Guessed from the name" in the sheet.
        "category_guessed": d.category_rule in GUESS_RULES,
        "label": {"id": lab.id, "name": lab.name} if lab else None,
        "generic": generic,
        "statement": statement,
        "manual": "manual" in hints,
        # Asks the owner "Looks right?" until answered, or until it is not a payment.
        "check": asks and checked is None and d.role not in ("ignored", "duplicate"),
        # The "Investment" tag (D-136): confirmed, suggested (to confirm) or null.
        "investment": investment_of(d, t, inv),
    }


def _items(owner: uuid.UUID):
    return (
        select(Transaction, TxnDerived, Label, TxnCheck.transaction_id)
        .join(TxnDerived, TxnDerived.transaction_id == Transaction.id)
        .outerjoin(TxnLabel, TxnLabel.transaction_id == Transaction.id)
        .outerjoin(Label, Label.id == TxnLabel.label_id)
        .outerjoin(TxnCheck, TxnCheck.transaction_id == Transaction.id)
        .where(Transaction.owner_id == owner, Transaction.status == "active")
    )


@dataclass(frozen=True)
class Preload:
    """The snapshot's rows read once (D-150), so each month's summary costs no query:
    stored rows, credits with a sender role, and the times of messages not counted yet."""

    rows: list
    credits: list
    not_counted: list
    sender_left: frozenset[int] = frozenset()  # D-156: parties left as is

    def between(self, items: list, start: datetime, end: datetime, time) -> list:
        return [x for x in items if start <= time(x) < end]


def preload(session: Session, owner: uuid.UUID) -> Preload:
    times = session.scalars(
        select(RawMessage.received_at)
        .join(ParseResult, ParseResult.raw_message_id == RawMessage.id)
        .where(
            RawMessage.owner_id == owner,
            ParseResult.is_current,
            ParseResult.unknown_reason.in_(NOT_COUNTED),
        )
    )
    return Preload(
        _stored(session, owner),
        owner_actions.stored_credit_rows(session, owner),
        list(times),
        frozenset(owner_actions.left_parties(session, owner)[1]),
    )


def _rows(session: Session, owner: uuid.UUID, start, end, pre: Preload | None) -> list:
    if pre is not None:
        return pre.between(pre.rows, start, end, lambda r: r[0].txn_time_utc)
    return _stored(
        session, owner, Transaction.txn_time_utc >= start, Transaction.txn_time_utc < end
    )


def _previous(
    session: Session,
    owner: uuid.UUID,
    month: str,
    in_spent: bool = False,
    pre: Preload | None = None,
) -> dict:
    """The month before, to compare with: up to the same IST day when `month` is the current
    IST month, else the whole month. Same rules as Spent."""
    year, number = map(int, month.split("-"))
    before = f"{year - (number == 1)}-{(number - 2) % 12 + 1:02d}"
    start, end = _month(before)
    today = _now().astimezone(IST)
    whole = today.strftime("%Y-%m") != month
    if not whole:
        end = min(end, start + timedelta(days=today.day))
    rows = _rows(session, owner, start, end, pre)
    txns, roles, categories = _engine_view(rows)
    return {
        "month": before,
        "whole": whole,
        "spent_paise": totals(txns, roles, start, end, in_spent).spent_paise,
        "categories": _categories(breakdown(txns, roles, categories, start, end, in_spent)),
    }


def _label_totals(rows: list, in_spent: bool = False) -> dict:
    txns, roles, cats = _engine_view(rows)
    t, parts = label_view(txns, roles, cats, [x.id for x in txns], in_spent)
    return {
        "transactions": len(rows),
        "spent_paise": t.spent_paise,
        "paid_back_paise": t.paid_back_paise,
        "to_confirm_paise": t.to_confirm_paise,
        "net_paise": t.net_paise,
        "categories": _categories(parts),
    }


def freshness(session: Session, owner: uuid.UUID) -> tuple[bool, str | None]:
    """(stale, last recompute time) of the owner's stored rows."""
    try:
        p = plan(session, owner)
    except OwnerDataError as exc:
        raise HTTPException(409, str(exc)) from None
    return stale_reason(p) is not None, _iso(last_run_time(session, owner))


@router.get("/summary", dependencies=Fresh)
def summary(owner: Owner, session: Db, month: Month) -> dict:
    return month_summary(session, owner, month, *freshness(session, owner))


def month_summary(
    session: Session,
    owner: uuid.UUID,
    month: str,
    stale: bool,
    last_recompute: str | None,
    inv: Investments | None = None,
    pre: Preload | None = None,
) -> dict:
    """The /summary answer for one IST month; the snapshot reuses it (D-088), with its rows
    read once (`pre`, D-150)."""
    inv = investments(session, owner) if inv is None else inv
    start, end = _month(month)
    rows = _rows(session, owner, start, end, pre)
    txns, roles, categories = _engine_view(rows)
    t = totals(txns, roles, start, end, inv.in_spent)
    parts = breakdown(txns, roles, categories, start, end, inv.in_spent)
    # Asked "Is this an investment?", not answered: still in Spent (D-136).
    to_confirm_invested = sum(
        x.amount_paise
        for x, d in rows
        if x.id in inv.suggested and x.direction == "debit" and d.role in SPENDING_ROLES
    )
    if pre is not None:
        credits = pre.between(pre.credits, start, end, lambda c: c.txn_time_utc)
        everyone = owner_actions.mark_left(credit_senders(credits, str(owner)), pre.sender_left)
    else:
        everyone = owner_actions.senders(session, owner, start, end)
    open_senders = [s for s in everyone if s.status == "to_confirm"]
    not_counted = (
        len(pre.between(pre.not_counted, start, end, lambda t: t))
        if pre
        else session.scalar(
            select(func.count())
            .select_from(ParseResult)
            .join(RawMessage, RawMessage.id == ParseResult.raw_message_id)
            .where(
                RawMessage.owner_id == owner,
                ParseResult.is_current,
                ParseResult.unknown_reason.in_(NOT_COUNTED),
                RawMessage.received_at >= start,
                RawMessage.received_at < end,
            )
        )
    )
    return {
        "month": month,
        "spent_paise": t.spent_paise,
        "paid_back_paise": t.paid_back_paise,
        "to_confirm": {"amount_paise": t.to_confirm_paise, "senders": len(open_senders)},
        "net_paise": t.net_paise,
        "income_paise": t.income_paise,
        # Investments (D-136): confirmed ones are outside Spent unless the setting counts
        # them; ones still to confirm are in Spent.
        "invested_paise": t.invested_paise,
        "invested_to_confirm_paise": to_confirm_invested,
        "investments_in_spent": inv.in_spent,
        "categories": _categories(parts),
        "counts": {
            "uncategorised_spend": sum(
                d.role in SPENDING_ROLES and d.category == UNCATEGORISED for _, d in rows
            ),
            "senders_to_confirm": len(open_senders),
            "not_counted_yet": not_counted,
        },
        "stale": stale,
        "last_recompute_utc": last_recompute,
        "previous": _previous(session, owner, month, inv.in_spent, pre),
    }


@router.get("/transactions", dependencies=Fresh)
def transactions(
    owner: Owner,
    session: Db,
    month: Annotated[str | None, Query(pattern=r"^\d{4}-\d{2}$")] = None,
    category: str | None = None,
    label: Annotated[int | None, Query(ge=1, le=MAX_ID)] = None,
    cursor: Annotated[str | None, Query(pattern=r"^\d+_\d+$")] = None,
    limit: Annotated[int, Query(ge=1, le=200)] = 50,
) -> dict:
    if category is not None and category not in CATEGORIES:
        raise HTTPException(422, "not a category of the list")
    query = _items(owner)
    if month:
        start, end = _month(month)
        query = query.where(Transaction.txn_time_utc >= start, Transaction.txn_time_utc < end)
    if category:
        query = query.where(TxnDerived.category == category)
    if label is not None:
        query = query.where(TxnLabel.label_id == label)
    if cursor:
        ms, last_id = map(int, cursor.split("_"))
        moment = datetime.fromtimestamp(ms / 1000, UTC)
        query = query.where(
            or_(
                Transaction.txn_time_utc < moment,
                and_(Transaction.txn_time_utc == moment, Transaction.id < last_id),
            )
        )
    query = query.order_by(Transaction.txn_time_utc.desc(), Transaction.id.desc()).limit(limit + 1)
    rows = list(session.execute(query))
    inv = investments(session, owner)
    items = [_item(owner, *row, inv) for row in rows[:limit]]
    next_cursor = None
    if len(rows) > limit:
        last = rows[limit - 1][0]
        next_cursor = f"{int(last.txn_time_utc.timestamp() * 1000)}_{last.id}"
    return {"items": items, "next_cursor": next_cursor}


@router.get("/transactions/{txn_id}", dependencies=Fresh)
def transaction(owner: Owner, session: Db, txn_id: Id) -> dict:
    row = session.execute(_items(owner).where(Transaction.id == txn_id)).first()
    if row is None:
        raise HTTPException(404, "no such transaction")
    return _item(owner, *row, investments(session, owner))


@router.get("/categories")
def categories(owner: Owner) -> list[dict]:
    return [{"slug": slug, "name": name} for slug, name in CATEGORIES.items()]


def label_details(
    owner: uuid.UUID, session: Session, *, in_spent: bool | None = None
) -> list[dict]:
    """Every label with its totals and category breakdown in two queries (used by snapshot)."""
    rows: dict[int, list] = defaultdict(list)
    query = (
        select(Transaction, TxnDerived, TxnLabel.label_id)
        .join(TxnDerived, TxnDerived.transaction_id == Transaction.id)
        .join(TxnLabel, TxnLabel.transaction_id == Transaction.id)
        .where(Transaction.owner_id == owner, Transaction.status == "active")
    )
    for t, d, label_id in session.execute(query):
        rows[label_id].append((t, d))
    found = session.scalars(select(Label).where(Label.owner_id == owner).order_by(Label.name))
    if in_spent is None:
        in_spent = owner_actions.owner_settings(session, owner)["count_investments_in_spent"]
    return [{"id": x.id, "name": x.name, **_label_totals(rows[x.id], in_spent)} for x in found]


@router.get("/labels", dependencies=Fresh)
def labels(owner: Owner, session: Db) -> list[dict]:
    """Every label with its totals across all dates (no breakdown: see /labels/{id})."""
    out = label_details(owner, session)
    for view in out:
        del view["categories"]
    return out


@router.get("/labels/{label_id}", dependencies=Fresh)
def label_detail(owner: Owner, session: Db, label_id: Id) -> dict:
    found = session.get(Label, label_id)
    if found is None or found.owner_id != owner:
        raise HTTPException(404, "no such label")
    rows = _stored(session, owner, Transaction.id.in_(
        select(TxnLabel.transaction_id).where(TxnLabel.label_id == label_id)
    ))  # fmt: skip
    in_spent = owner_actions.owner_settings(session, owner)["count_investments_in_spent"]
    return {"id": found.id, "name": found.name, **_label_totals(rows, in_spent)}


@router.get("/senders", dependencies=Fresh)
def senders(
    owner: Owner,
    session: Db,
    status: Literal["to_confirm", "confirmed", "ignored", "all"] = "to_confirm",
) -> list[dict]:
    income = dict(
        session.execute(
            select(Party.id, Party.income_label).where(
                Party.owner_id == owner, Party.income_label.is_not(None)
            )
        ).all()
    )
    return [
        {
            "id": s.id,
            "display_name": s.display_name,
            "total_paise": s.total_paise,
            "count": s.count,
            "role": s.role,
            "basis": s.basis,
            "status": s.status,
            "last_time_utc": _iso(s.last_time_utc),
            "income_label": income.get(s.party_id) if s.role == "income" else None,
            # The person on the People ledger and in the people list, and a transaction to
            # name or join them by (D-096).
            "person_id": f"p_{s.party_id}"
            if s.party_id is not None
            else (s.id if s.merchant_key else None),
            "txn_id": s.txn_ids[-1],
        }
        for s in newest_first(owner_actions.senders(session, owner))
        if status in ("all", s.status)
    ]


def newest_first(senders: list) -> list:
    """A question queue's order (5B-1): the newest transaction first, then the higher id."""
    return sorted(senders, key=lambda s: (s.last_time_utc, s.txn_ids[-1]), reverse=True)


@router.put("/senders/{sender_id}")
def answer_sender(owner: Owner, session: Db, op: ops.OpDep, sender_id: str, body: SenderAnswer):
    def action() -> dict:
        s = owner_actions.answer_sender(session, owner, sender_id, body.answer, body.label, "app")
        return {"id": s.id, "credits": s.count}

    return ops.write(session, owner, op, action, body.model_dump())


@router.delete("/senders/{sender_id}")
def reset_sender(owner: Owner, session: Db, op: ops.OpDep, sender_id: str):
    def action() -> dict:
        s = owner_actions.reset_sender(session, owner, sender_id)
        return {"id": s.id, "credits": s.count}

    return ops.write(session, owner, op, action)


@router.put("/transactions/{txn_id}/category")
def set_category(owner: Owner, session: Db, op: ops.OpDep, txn_id: Id, body: CategoryAnswer):
    def action() -> dict:
        owner_actions.set_category(session, owner, txn_id, body.category, body.scope, "app")
        return {"id": txn_id, "category": body.category, "scope": body.scope}

    return ops.write(session, owner, op, action, body.model_dump())


@router.put("/transactions/{txn_id}/payback")
def answer_credit(owner: Owner, session: Db, op: ops.OpDep, txn_id: Id, body: CreditAnswer):
    """Just this one (D-149): beats the person-level answer; Net moves only on this answer."""

    def action() -> dict:
        owner_actions.answer_credit(session, owner, txn_id, body.answer, "app")
        return {"id": txn_id, "answer": body.answer}

    return ops.write(session, owner, op, action, body.model_dump())


@router.delete("/transactions/{txn_id}/payback")
def forget_credit_answer(owner: Owner, session: Db, op: ops.OpDep, txn_id: Id):
    """Undo a per-credit answer: the person-level answer or the engine decides again."""

    def action() -> dict:
        owner_actions.answer_credit(session, owner, txn_id, None, "app")
        return {"id": txn_id, "answer": None}

    return ops.write(session, owner, op, action)


@router.put("/transactions/{txn_id}/leave")
def leave_question(owner: Owner, session: Db, op: ops.OpDep, txn_id: Id, body: LeaveAnswer):
    """Leave as is (D-156): To-do stops asking; no amount, role or category moves."""

    def action() -> dict:
        owner_actions.leave_question(session, owner, txn_id, body.question, "app")
        return {"id": txn_id, "question": body.question}

    return ops.write(session, owner, op, action, body.model_dump())


@router.delete("/transactions/{txn_id}/leave")
def ask_again(owner: Owner, session: Db, op: ops.OpDep, txn_id: Id):
    """Undo Leave as is: To-do asks about this payee again."""

    def action() -> dict:
        owner_actions.ask_again(session, owner, txn_id)
        return {"id": txn_id, "question": None}

    return ops.write(session, owner, op, action)


@router.delete("/rules/{party_id}")
def undo_rule(owner: Owner, session: Db, op: ops.OpDep, party_id: Id):
    """Undo "All payments to <name>" (D-149): the engine's category again."""

    def action() -> dict:
        owner_actions.undo_rule(session, owner, party_id)
        return {"party_id": party_id}

    return ops.write(session, owner, op, action)


@router.put("/transactions/{txn_id}/check")
def looks_right(owner: Owner, session: Db, op: ops.OpDep, txn_id: Id):
    """Looks right: clears the check flag of a payment read automatically (D-101)."""

    def action() -> dict:
        owner_actions.looks_right(session, owner, txn_id, "app")
        return {"id": txn_id, "check": False}

    return ops.write(session, owner, op, action, recomputes=False)


class TransferAnswer(Body):
    verdict: Literal["same", "different"]


@router.put("/transfers/{txn_a}/{txn_b}")
def answer_transfer(
    owner: Owner, session: Db, op: ops.OpDep, txn_a: Id, txn_b: Id, body: TransferAnswer
):
    """Moved between your accounts? same: both legs self_transfer; different: not (D-115)."""

    def action() -> dict:
        a, b = owner_actions.answer_transfer(session, owner, txn_a, txn_b, body.verdict, "app")
        return {"txn_a": a, "txn_b": b, "verdict": body.verdict}

    return ops.write(session, owner, op, action, body.model_dump())


@router.put("/transactions/{txn_id}/ignore")
def not_a_payment(owner: Owner, session: Db, op: ops.OpDep, txn_id: Id):
    """Not a payment: the owner role ignored, in no total (D-103)."""

    def action() -> dict:
        owner_actions.not_a_payment(session, owner, txn_id, "app")
        return {"id": txn_id, "ignored": True}

    return ops.write(session, owner, op, action)


@router.delete("/transactions/{txn_id}/ignore")
def count_again(owner: Owner, session: Db, op: ops.OpDep, txn_id: Id):
    """Count it again: undoes Not a payment (D-103)."""

    def action() -> dict:
        owner_actions.count_again(session, owner, txn_id)
        return {"id": txn_id, "ignored": False}

    return ops.write(session, owner, op, action)


@router.post("/labels", status_code=201)
def create_label(owner: Owner, session: Db, op: ops.OpDep, body: NewLabel):
    """A new label: 201. A name the owner already has, in any case: 409."""

    def action() -> dict:
        made = owner_actions.create_label(session, owner, body.name, "app")
        return {"id": made.id, "name": made.name}

    return ops.write(session, owner, op, action, body.model_dump(), recomputes=False, status=201)


@router.put("/transactions/{txn_id}/label")
def set_label(owner: Owner, session: Db, op: ops.OpDep, txn_id: Id, body: LabelAnswer):
    def action() -> dict:
        label_id = body.label_id
        if body.new_label is not None:
            owner_actions.transaction_of(session, owner, txn_id)  # a missing one: 404 first
            # A label made offline and picked again before it synced (D-110): the same name
            # finds the label the earlier action made.
            label_id = owner_actions.label_named(session, owner, body.new_label, "app").id
        owner_actions.set_label(session, owner, txn_id, label_id, "app")
        return {"id": txn_id, "label_id": label_id}

    return ops.write(session, owner, op, action, body.model_dump())


@router.delete("/transactions/{txn_id}/label")
def clear_label(owner: Owner, session: Db, op: ops.OpDep, txn_id: Id):
    def action() -> dict:
        owner_actions.clear_label(session, owner, txn_id)
        return {"id": txn_id, "label_id": None}

    return ops.write(session, owner, op, action)


def people_directory(session: Session, owner: uuid.UUID) -> list[dict]:
    """Everyone the owner can name or join (D-096): each person (a party, else one merchant
    key) that sent money, got money as a person, is a person by the merchant engine, or was
    named, joined or answered by the owner. Per person its identifiers (newest first), each
    with a transaction to act on, and its answer. No money: the ledger has the sums."""
    parties = {p.id: p for p in session.scalars(select(Party).where(Party.owner_id == owner))}
    texts: dict[int, dict[str, str]] = defaultdict(dict)  # party -> merchant key -> source
    for row in session.scalars(
        select(PartyText).where(PartyText.owner_id == owner, PartyText.ended_at.is_(None))
    ):
        texts[row.party_id][owner_actions.text_key(row.text)] = row.source
    everyone = owner_actions.senders(session, owner)
    by_txn = {i: s for s in everyone for i in s.txn_ids}
    out: dict[str, dict] = {}
    rows = _stored(session, owner, TxnDerived.merchant_key.is_not(None))
    for t, d in sorted(rows, key=lambda r: (r[0].txn_time_utc, r[0].id), reverse=True):
        party = parties.get(d.party_id)
        engine = normalise_merchant(t.counterparty_raw, channel_for(t.channel, t.hints))
        person = out.setdefault(_person(owner, t, d), {
            "key": _person(owner, t, d), "name": d.display_name, "named": bool(
                party and party.display_name
            ), "txn_id": t.id, "role": None, "identifiers": {}, "counts": False,
            # It's me or Investments (D-117, D-118), else null
            "kind": party.kind if party and party.kind in ("self", "investment") else None,
        })  # fmt: skip
        person["identifiers"].setdefault(d.merchant_key, {
            "name": engine.display_name, "txn_id": t.id,
            "from_file": texts.get(d.party_id, {}).get(d.merchant_key) == "file",
        })  # fmt: skip
        sender = by_txn.get(t.id)
        if sender is not None and person["role"] is None:
            person["role"] = owner_actions.person_role(sender)
        person["counts"] = person["counts"] or bool(
            sender is not None
            or engine.kind == "person"
            or d.category == "people"
            or (
                party
                and (
                    party.kind in ("person", "self", "investment")
                    or party.income_label
                    or party.display_name
                )
            )
            or len(texts.get(d.party_id, {})) > 1
        )
    return sorted(
        (
            {k: v for k, v in p.items() if k != "counts"}
            | {"identifiers": list(p["identifiers"].values())}
            for p in out.values()
            if p["counts"]
        ),
        key=lambda p: ((p["name"] or "").casefold(), p["key"]),
    )


@router.put("/profile/names")
def set_owner_names(owner: Owner, session: Db, op: ops.OpDep, body: OwnerNames):
    """ "Your name as banks show it" (D-117): the whole list. Only suggestions read it."""

    def action() -> dict:
        return {"names": owner_actions.set_owner_names(session, owner, body.names, "app")}

    return ops.write(session, owner, op, action, body.model_dump(), recomputes=False)


@router.put("/people/{txn_id}/kind")
def set_party_kind(owner: Owner, session: Db, op: ops.OpDep, txn_id: Id, body: PartyKind):
    """It's me (self) or Investments (D-117, D-118): every payment of the person, both ways,
    is a transfer between the owner's accounts, or an investment. In no total."""

    def action() -> dict:
        party = owner_actions.set_party_kind(session, owner, txn_id, body.kind, "app")
        return {"id": txn_id, "kind": party.kind}

    return ops.write(session, owner, op, action, body.model_dump())


@router.delete("/people/{txn_id}/kind")
def clear_party_kind(owner: Owner, session: Db, op: ops.OpDep, txn_id: Id):
    """Undo It's me or Investments: the kind the person had before comes back."""

    def action() -> dict:
        party = owner_actions.clear_party_kind(session, owner, txn_id)
        return {"id": txn_id, "kind": party.kind}

    return ops.write(session, owner, op, action)


@router.put("/people/{txn_id}/suggestion")
def dismiss_suggestion(owner: Owner, session: Db, op: ops.OpDep, txn_id: Id, body: PartyKind):
    """No to "Is this you?" or "Is this an investment?": not asked again. No total moves."""

    def action() -> dict:
        owner_actions.dismiss_suggestion(session, owner, txn_id, body.kind, "app")
        return {"id": txn_id, "dismissed": body.kind}

    return ops.write(session, owner, op, action, body.model_dump())  # may make a party


def suggestions(
    session: Session, owner: uuid.UUID, names: tuple[str, ...], found: dict | None = None
) -> list[dict]:
    """To-do (D-117, D-118): "Is this you?" for a person whose text matches the owner's name
    variants; "Is this an investment?" for a broker, clearing corporation, fund or SIP. Only
    suggestions: nothing changes until the owner answers. Never for a person the owner
    answered (Friend, Family, It's me, Investments) or said No to. Newest first (5B-1)."""
    found = _suggestions(session, owner, names) if found is None else found
    # _suggestions makes each entry at its newest transaction, walking newest first: in order.
    return [{k: v for k, v in x.items() if k != "txn_ids"} for x in found.values()]


def _suggestions(session: Session, owner: uuid.UUID, names: tuple[str, ...]) -> dict:
    """(kind, person) -> the suggestion, with every transaction it is about (txn_ids)."""
    parties = {p.id: p for p in session.scalars(select(Party).where(Party.owner_id == owner))}
    found: dict[tuple[str, str], dict] = {}
    rows = _stored(session, owner, TxnDerived.merchant_key.is_not(None))
    for t, d in sorted(rows, key=lambda r: (r[0].txn_time_utc, r[0].id), reverse=True):
        party = parties.get(d.party_id)
        if party and (party.kind in ("self", "investment") or party.income_label):
            continue
        texts = (t.counterparty_raw, d.display_name)
        kinds = []
        if (
            names
            and not (party and party.answered_at)
            and any(suggest.is_owner_name(x, names) for x in texts)
        ):
            kinds.append("self")
        if any(suggest.is_investment(x) for x in texts):
            kinds.append("investment")
        key = _person(owner, t, d)
        for kind in kinds:
            if party and kind in (party.dismissed or []):
                continue
            entry = found.setdefault(
                (kind, key),
                {
                    "kind": kind,
                    "key": key,
                    "txn_id": t.id,
                    "name": d.display_name,
                    "count": 0,
                    "last_time_utc": _iso(t.txn_time_utc),
                    "txn_ids": [],
                },
            )  # fmt: skip  (rows are newest first: txn_id and the time are the newest)
            entry["count"] += 1
            entry["txn_ids"].append(t.id)
    return found


class Settings(Body):
    count_investments_in_spent: StrictBool | None = None
    upi_vpa: str | None = None


@router.put("/profile/settings")
def set_settings(owner: Owner, session: Db, op: ops.OpDep, body: Settings):
    """The owner's settings (D-136, D-173): "Count investments in Spent" and/or `upi_vpa`."""
    if not body.model_fields_set:
        raise HTTPException(422, "provide at least one setting to update")

    def action() -> dict:
        kwargs: dict = {}
        if "upi_vpa" in body.model_fields_set:
            kwargs["upi_vpa"] = body.upi_vpa
        changed = owner_actions.set_owner_settings(
            session,
            owner,
            count_investments_in_spent=body.count_investments_in_spent,
            source="app",
            **kwargs,
        )
        return {"settings": changed}

    return ops.write(
        session,
        owner,
        op,
        action,
        body.model_dump(exclude_unset=True),
        recomputes=False,
    )


@router.put("/people/{txn_id}/name")
def name_person(owner: Owner, session: Db, op: ops.OpDep, txn_id: Id, body: PersonName):
    """Name the person of this transaction (D-096)."""

    def action() -> dict:
        party = owner_actions.name_person(session, owner, txn_id, body.name, "app")
        return {"id": txn_id, "name": party.display_name}

    return ops.write(session, owner, op, action, body.model_dump())


@router.delete("/people/{txn_id}/name")
def clear_person_name(owner: Owner, session: Db, op: ops.OpDep, txn_id: Id):
    def action() -> dict:
        owner_actions.clear_name(session, owner, txn_id)
        return {"id": txn_id, "name": None}

    return ops.write(session, owner, op, action)


@router.put("/people/{txn_id}/join")
def join_person(owner: Owner, session: Db, op: ops.OpDep, txn_id: Id, body: PersonJoin):
    """Same as: this transaction's person joins the person of `into`. Different answers
    without `role`: 409, nothing written."""

    def action() -> dict:
        owner_actions.join_person(session, owner, txn_id, body.into, body.role, "app")
        return {"id": txn_id, "into": body.into}

    return ops.write(session, owner, op, action, body.model_dump())


@router.delete("/people/{txn_id}/join")
def separate_person(owner: Owner, session: Db, op: ops.OpDep, txn_id: Id):
    """Separate: this transaction's identifier leaves its person (the row keeps its end)."""

    def action() -> dict:
        owner_actions.separate_person(session, owner, txn_id)
        return {"id": txn_id, "into": None}

    return ops.write(session, owner, op, action)


# --- Manual transactions & in-app own accounts (UpgradePhase 2) ---------------------------


class AttachmentLineItem(Body):
    name: str = Field(min_length=1, max_length=64)
    qty: int = Field(default=1, ge=1, le=99)
    amount_paise: int = Field(gt=0, le=10**14)


class InlineAttachmentCreate(Body):
    label: str | None = Field(default="Receipt", max_length=60)
    merchant_note: str | None = Field(default=None, max_length=160)
    return_until_date: date | None = None
    warranty_until_date: date | None = None
    local_ref_key: str | None = Field(default=None, max_length=80)
    line_items: list[AttachmentLineItem] | None = Field(default=None, max_length=60)
    mime_type: str | None = Field(default=None, max_length=40)


class ManualTxnCreate(Body):
    direction: Literal["debit", "credit"]
    amount_paise: int = Field(gt=0, le=10**14)
    counterparty: str | None = Field(default=None, max_length=120)
    txn_time_utc: AwareDatetime | None = None
    category: str | None = Field(default=None, max_length=40)
    label_id: int | None = Field(default=None, ge=1, le=MAX_ID)
    channel: Literal["cash", "upi", "card", "bank_transfer", "other"] = "cash"
    attachment: InlineAttachmentCreate | None = None


class ManualTxnUpdate(Body):
    direction: Literal["debit", "credit"] | None = None
    amount_paise: int | None = Field(default=None, gt=0, le=10**14)
    counterparty: str | None = Field(default=None, max_length=120)
    txn_time_utc: AwareDatetime | None = None
    category: str | None = Field(default=None, max_length=40)
    channel: Literal["cash", "upi", "card", "bank_transfer", "other"] | None = None


class OwnAccountUpsert(Body):
    id: int | None = Field(default=None, ge=1, le=MAX_ID)
    label: str = Field(min_length=1, max_length=80)
    bank: str = Field(min_length=2, max_length=20)
    kind: Literal["bank", "bank_account", "credit_card", "wallet", "fd"] = "bank"
    last4: str = Field(pattern=r"^\d{4}$")


@router.post("/transactions", status_code=201)
def create_manual_transaction(owner: Owner, session: Db, op: ops.OpDep, body: ManualTxnCreate):
    """Add a manual cash/UPI/card transaction via the outbox (UpgradePhase 2)."""

    def action() -> dict:
        made = owner_actions.create_manual_transaction(
            session,
            owner,
            direction=body.direction,
            amount_paise=body.amount_paise,
            counterparty=body.counterparty,
            txn_time_utc=body.txn_time_utc,
            category=body.category,
            label_id=body.label_id,
            channel=body.channel,
            op_key=op.key,
            source="app",
        )
        out: dict = {"id": made.id, "manual": True}
        if body.attachment is not None:
            out["attachment"] = attachments.create_attachment(
                session,
                owner,
                made.id,
                label=body.attachment.label,
                merchant_note=body.attachment.merchant_note or body.counterparty,
                return_until_date=body.attachment.return_until_date,
                warranty_until_date=body.attachment.warranty_until_date,
                local_ref_key=body.attachment.local_ref_key,
                line_items=[i.model_dump() for i in body.attachment.line_items]
                if body.attachment.line_items
                else None,
                mime_type=body.attachment.mime_type,
            )
        return out

    return ops.write(session, owner, op, action, body.model_dump(mode="json"), status=201)


@router.patch("/transactions/{txn_id}")
def update_manual_transaction(
    owner: Owner, session: Db, op: ops.OpDep, txn_id: Id, body: ManualTxnUpdate
):
    """Edit a manual transaction (SMS/notification transactions remain immutable)."""

    def action() -> dict:
        updated = owner_actions.update_manual_transaction(
            session,
            owner,
            txn_id,
            direction=body.direction,
            amount_paise=body.amount_paise,
            counterparty=body.counterparty,
            counterparty_set="counterparty" in body.model_fields_set,
            txn_time_utc=body.txn_time_utc,
            category=body.category,
            channel=body.channel,
            source="app",
        )
        return {"id": updated.id, "manual": True}

    return ops.write(session, owner, op, action, body.model_dump(mode="json", exclude_unset=True))


@router.delete("/transactions/{txn_id}")
def delete_manual_transaction(owner: Owner, session: Db, op: ops.OpDep, txn_id: Id):
    """Remove a manual transaction (marks superseded; recompute updates totals)."""

    def action() -> dict:
        owner_actions.delete_manual_transaction(session, owner, txn_id)
        return {"id": txn_id, "deleted": True}

    return ops.write(session, owner, op, action)


@router.get("/profile/accounts", dependencies=Fresh)
def get_own_accounts(owner: Owner, session: Db) -> dict:
    """The owner's bank accounts and credit cards for self-transfer & card-bill detection."""
    return {"accounts": owner_actions.own_accounts(session, owner)}


@router.put("/profile/accounts")
def upsert_own_account(owner: Owner, session: Db, op: ops.OpDep, body: OwnAccountUpsert):
    """Create or update an in-app own bank account or credit card."""

    def action() -> dict:
        acct = owner_actions.upsert_own_account(
            session,
            owner,
            account_id=body.id,
            label=body.label,
            bank=body.bank,
            kind=body.kind,
            last4=body.last4,
            source="app",
        )
        return {"account": acct}

    return ops.write(session, owner, op, action, body.model_dump())


@router.delete("/profile/accounts/{account_id}")
def delete_own_account(owner: Owner, session: Db, op: ops.OpDep, account_id: Id):
    """Delete an in-app own bank account or credit card."""

    def action() -> dict:
        owner_actions.delete_own_account(session, owner, account_id)
        return {"id": account_id, "deleted": True}

    return ops.write(session, owner, op, action)


# --- Single-player bill splitting (UpgradePhase 3, D-173) --------------------------------


class SplitShareInput(Body):
    participant_name: str
    share_paise: StrictInt
    party_id: StrictInt | None = None
    person_id: str | None = None


class SplitUpsert(Body):
    mode: Literal["equal", "itemized"]
    owner_share_paise: StrictInt
    shares: list[SplitShareInput]
    note: str | None = None


class SplitSettle(Body):
    settled_paise: StrictInt | None = None
    settled_txn_id: StrictInt | None = None


@router.put("/transactions/{txn_id}/split")
def upsert_split(owner: Owner, session: Db, op: ops.OpDep, txn_id: Id, body: SplitUpsert):
    """Create or update a bill split on a debit transaction (D-173). Does not change Spent."""

    def action() -> dict:
        sp = splits.upsert_split(
            session,
            owner,
            txn_id,
            mode=body.mode,
            owner_share_paise=body.owner_share_paise,
            shares_in=[s.model_dump() for s in body.shares],
            note=body.note,
        )
        return {"split": sp}

    return ops.write(session, owner, op, action, body.model_dump(), recomputes=False)


@router.delete("/transactions/{txn_id}/split")
def delete_split(owner: Owner, session: Db, op: ops.OpDep, txn_id: Id):
    """Remove a bill split from a transaction (D-173)."""

    def action() -> dict:
        splits.delete_split(session, owner, txn_id)
        return {"transaction_id": txn_id, "deleted": True}

    return ops.write(session, owner, op, action, recomputes=False)


@router.put("/splits/{split_id}/shares/{share_id}/settle")
def settle_split_share(
    owner: Owner,
    session: Db,
    op: ops.OpDep,
    split_id: Id,
    share_id: Id,
    body: SplitSettle | None = None,
):
    """Mark a friend's split share settled (cash or linked incoming credit payback, D-173)."""
    payload = body or SplitSettle()
    recompute_needed = payload.settled_txn_id is not None

    def action() -> dict:
        sp, _ = splits.settle_share(
            session,
            owner,
            split_id,
            share_id,
            settled_paise=payload.settled_paise,
            settled_txn_id=payload.settled_txn_id,
            source="app",
        )
        return {"split": sp}

    return ops.write(
        session,
        owner,
        op,
        action,
        payload.model_dump(),
        recomputes=recompute_needed,
    )


@router.delete("/splits/{split_id}/shares/{share_id}/settle")
def unsettle_split_share(
    owner: Owner,
    session: Db,
    op: ops.OpDep,
    split_id: Id,
    share_id: Id,
):
    """Undo settlement on a split share (D-173)."""

    def action() -> dict:
        sp = splits.unsettle_share(session, owner, split_id, share_id)
        return {"split": sp}

    return ops.write(session, owner, op, action, recomputes=False)


# --- Bills, Return-Window & Warranty Vault (UpgradePhase 4, D-179) ------------


class AttachmentCreate(Body):
    label: str | None = Field(default="Receipt", max_length=60)
    merchant_note: str | None = Field(default=None, max_length=160)
    return_until_date: date | None = None
    warranty_until_date: date | None = None
    local_ref_key: str | None = Field(default=None, max_length=80)
    line_items: list[AttachmentLineItem] | None = Field(default=None, max_length=60)
    file_base64: str | None = None  # accepted & ignored for older APKs (D-183)
    mime_type: str | None = Field(default=None, max_length=40)


class AttachmentPatch(Body):
    label: str | None = Field(default=None, max_length=60)
    merchant_note: str | None = Field(default=None, max_length=160)
    return_until_date: date | None = None
    warranty_until_date: date | None = None
    line_items: list[AttachmentLineItem] | None = Field(default=None, max_length=60)


@router.get("/attachments")
def list_attachments(owner: Owner, session: Db) -> dict:
    """List all bills, return windows, and warranties owned by the caller (D-179)."""
    return {"attachments": attachments.attachments_of(session, owner)}


@router.post("/transactions/{txn_id}/attachments", status_code=201)
def create_attachment(owner: Owner, session: Db, op: ops.OpDep, txn_id: Id, body: AttachmentCreate):
    """Attach bill metadata and optional compressed image/PDF (<=5 MB) to a transaction."""
    digest_body = body.model_dump(mode="json", exclude={"file_base64"})
    if body.file_base64 is not None:
        digest_body["file_len"] = len(body.file_base64)

    def action() -> dict:
        item = attachments.create_attachment(
            session,
            owner,
            txn_id,
            label=body.label,
            merchant_note=body.merchant_note,
            return_until_date=body.return_until_date,
            warranty_until_date=body.warranty_until_date,
            local_ref_key=body.local_ref_key,
            line_items=[i.model_dump() for i in body.line_items] if body.line_items else None,
            mime_type=body.mime_type,
        )
        return {"attachment": item}

    return ops.write(session, owner, op, action, digest_body, recomputes=False, status=201)


@router.patch("/attachments/{attachment_id}")
def patch_attachment(
    owner: Owner, session: Db, op: ops.OpDep, attachment_id: Id, body: AttachmentPatch
):
    """Update return window, warranty expiry, label, or note on an owned attachment."""
    if not body.model_fields_set:
        raise HTTPException(422, "provide at least one field to update")

    def action() -> dict:
        item = attachments.update_attachment(
            session,
            owner,
            attachment_id,
            fields_set=set(body.model_fields_set),
            label=body.label,
            merchant_note=body.merchant_note,
            return_until_date=body.return_until_date,
            warranty_until_date=body.warranty_until_date,
            line_items=[i.model_dump() for i in body.line_items]
            if body.line_items is not None
            else None,
        )
        return {"attachment": item}

    return ops.write(session, owner, op, action, body.model_dump(mode="json"), recomputes=False)


@router.get("/attachments/{attachment_id}/url")
def get_attachment_url(owner: Owner, session: Db, attachment_id: Id) -> dict:
    """Mint a short-lived signed URL (5 min) for an owned attachment file."""
    try:
        return attachments.signed_url_for(session, owner, attachment_id)
    except ActionError as exc:
        code = 404 if exc.kind == "not_found" else 503
        raise HTTPException(code, str(exc)) from None


@router.delete("/attachments/{attachment_id}")
def delete_attachment(owner: Owner, session: Db, op: ops.OpDep, attachment_id: Id):
    """Delete an attachment row and best-effort remove its private storage object."""

    def action() -> dict:
        return attachments.delete_attachment(session, owner, attachment_id)

    return ops.write(session, owner, op, action, recomputes=False)
