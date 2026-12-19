"""Phones that upload bank transactions (D-122) and the device-scoped ingest routes.

- POST/GET/DELETE /api/v1/devices take the user login token. POST makes a random 256-bit
  device token, stores only its SHA-256 and returns it once.
- POST /api/v1/ingest/transactions (UpgradePhase 1): takes ONLY the device token; accepts
  strictly structured on-device parsed events (ZERO raw SMS text), applies 3-tier dedup,
  and optionally applies an atomic quick_action ("payback_yes" / "payback_no").
- POST /api/v1/ingest/actions (UpgradePhase 1.1): takes ONLY the device token +
  Idempotency-Key; applies a one-tap notification action ("payback_yes" / "payback_no")
  by client_event_hash, strictly scoped to device.owner_id.
- POST /api/v1/ingest/sms: kept backward-compatible for older installed APKs until retired.
"""

import hashlib
import secrets
import uuid
from datetime import UTC, datetime
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Header, HTTPException
from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, field_validator, model_validator
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app import __version__
from app.api import ops
from app.api.auth import current_owner
from app.api.v1 import engine_name
from app.config import settings
from app.db import get_session
from app.engine.categorise import CATEGORIES
from app.engine.filters import is_otp, is_promotional
from app.engine.models import ParsedMessage
from app.engine.senders import is_bank, parse_sender
from app.models import (
    DEVICE_NAME_MAX,
    AppUser,
    Device,
    ImportBatch,
    IngestEvent,
    RawMessage,
    Transaction,
    TxnDerived,
)
from app.pipeline import owner_actions, version
from app.pipeline.dedupe import content_hash
from app.pipeline.owner_actions import ActionError
from app.pipeline.recompute import owner_lock, recompute
from app.pipeline.store import Counts, ingest, ingest_event, parser_versions

router = APIRouter(prefix="/api/v1")
Owner = Annotated[uuid.UUID, Depends(current_owner)]
Db = Annotated[Session, Depends(get_session)]
SOURCE = "live_sms"
MAX_BATCH = 500
MAX_BODY_BYTES = 2048
SMS_SOURCES = ("sms_backup", SOURCE)  # where the newest SMS the server has comes from
Status = Literal["stored", "duplicate", "refused_not_bank", "refused_filtered"]
EventStatus = Literal["stored", "merged", "duplicate"]
QuickAction = Literal["payback_yes", "payback_no", "income", "set_category", "ignore"]
QuickScope = Literal["merchant", "txn", "transaction"]
QUICK_TO_CREDIT = {"payback_yes": "paid_back", "payback_no": "not_paid_back", "income": "income"}


def token_hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def _iso(moment: datetime | None) -> str | None:
    return moment.astimezone(UTC).isoformat().replace("+00:00", "Z") if moment else None


def device_item(d: Device) -> dict:
    """What the app sees of a device: never the token or its hash."""
    return {
        "device_id": str(d.device_id),
        "name": d.name,
        "created_utc": _iso(d.created_at),
        "last_seen_utc": _iso(d.last_seen_at),
        "revoked_utc": _iso(d.revoked_at),
    }


def devices_of(session: Session, owner: uuid.UUID) -> list[dict]:
    rows = session.scalars(select(Device).where(Device.owner_id == owner).order_by(Device.id))
    return [device_item(d) for d in rows]


def newest_sms(session: Session, owner: uuid.UUID) -> str | None:
    """When the newest SMS the server has for this owner arrived (UTC), from raw or structured."""
    raw_max = session.scalar(
        select(func.max(RawMessage.received_at)).where(
            RawMessage.owner_id == owner, RawMessage.source.in_(SMS_SOURCES)
        )
    )
    ev_max = session.scalar(
        select(func.max(IngestEvent.received_at)).where(
            IngestEvent.owner_id == owner, IngestEvent.source == "sms"
        )
    )
    times = [t for t in (raw_max, ev_max) if t is not None]
    return _iso(max(times)) if times else None


class NewDevice(BaseModel):
    model_config = ConfigDict(extra="forbid")

    device_id: uuid.UUID
    name: str = Field(max_length=200)


@router.post("/devices", status_code=201)
def register(owner: Owner, session: Db, body: NewDevice) -> dict:
    """This phone, with a new device token (shown only in this answer)."""
    name = " ".join(body.name.split())[:DEVICE_NAME_MAX]
    if not name:
        raise HTTPException(422, "a device name has 1 to 60 characters")
    token = secrets.token_urlsafe(32)  # 256 random bits
    row = session.scalar(
        select(Device).where(Device.owner_id == owner, Device.device_id == body.device_id)
    )
    if row is None:
        row = Device(owner_id=owner, device_id=body.device_id)
        session.add(row)
    row.name, row.token_hash, row.revoked_at = name, token_hash(token), None
    version.bump(session, owner)  # the phones list (D-140)
    session.commit()
    return {"device": device_item(row), "token": token}


@router.get("/devices")
def list_devices(owner: Owner, session: Db) -> dict:
    return {"devices": devices_of(session, owner)}


@router.delete("/devices/{device_id}")
def revoke(owner: Owner, session: Db, op: ops.OpDep, device_id: uuid.UUID):
    """Its token stops working at once. Revoking twice is the same answer (an outbox write)."""

    def action() -> dict:
        row = session.scalar(
            select(Device).where(Device.owner_id == owner, Device.device_id == device_id)
        )
        if row is None:
            raise ActionError("not_found", "no such device")
        row.revoked_at = row.revoked_at or datetime.now(UTC)
        session.flush()
        return device_item(row)

    return ops.write(session, owner, op, action, recomputes=False)


# --- device auth ---------------------------------------------------------------------------


def current_device(session: Db, authorization: Annotated[str | None, Header()] = None) -> Device:
    """The device whose token this is. 401 for no token, an unknown one or a revoked device."""
    scheme, _, token = (authorization or "").partition(" ")
    if scheme.lower() != "bearer" or not token.strip():
        raise HTTPException(401, "missing device token", headers={"WWW-Authenticate": "Bearer"})
    row = session.scalar(select(Device).where(Device.token_hash == token_hash(token.strip())))
    if row is None:
        raise HTTPException(401, "invalid device token", headers={"WWW-Authenticate": "Bearer"})
    if row.revoked_at is not None or not is_user(session, row.owner_id):
        raise HTTPException(401, "device_revoked", headers={"WWW-Authenticate": "Bearer"})
    return row


def is_user(session: Session, owner: uuid.UUID) -> bool:
    """The owner still has a login: an app_users row, or an AUTH_USERS entry (the fallback)."""
    found = session.scalar(select(AppUser.auth_uid).where(AppUser.owner_id == owner))
    return found is not None or owner in (settings.auth_user_map or {}).values()


# --- structured on-device ingest (UpgradePhase 1 & 1.1) ------------------------------------


class StructuredEvent(BaseModel):
    model_config = ConfigDict(extra="forbid")

    client_event_hash: str = Field(min_length=16, max_length=64)
    source: Literal["sms", "notification", "manual"] = "sms"
    origin: Literal["inbox", "live"] | None = "inbox"
    bank: str = Field(min_length=1, max_length=20)
    template_id: str = Field(min_length=1, max_length=20)
    parser_version: str = Field(min_length=1, max_length=32)
    type: Literal["debit", "credit", "refund"]
    direction: Literal["debit", "credit"]
    amount_paise: int = Field(gt=0, le=10**14)
    currency: Literal["INR"] = "INR"
    account_last4: str | None = Field(default=None, max_length=4)
    channel: str | None = Field(default=None, max_length=20)
    counterparty_raw: str | None = Field(default=None, max_length=200)
    reference: str | None = Field(default=None, max_length=64)
    utr_norm: str | None = Field(default=None, max_length=32)
    balance_paise: int | None = Field(default=None, ge=0, le=10**14)
    txn_time_utc: AwareDatetime
    time_inferred: bool = True
    received_at_utc: AwareDatetime
    hints: list[str] = Field(default_factory=list, max_length=10)
    quick_action: QuickAction | None = None
    quick_category: str | None = Field(default=None, max_length=40)
    quick_scope: QuickScope | None = None

    @model_validator(mode="after")
    def validate_quick_category(self) -> "StructuredEvent":
        if self.quick_action == "set_category" and (
            not self.quick_category or self.quick_category not in CATEGORIES
        ):
            raise ValueError("quick_category must be a known category slug")
        return self


class EventBatch(BaseModel):
    model_config = ConfigDict(extra="forbid")

    events: list[StructuredEvent] = Field(min_length=1, max_length=MAX_BATCH)


class QuickActionBody(BaseModel):
    model_config = ConfigDict(extra="forbid")

    client_event_hash: str = Field(min_length=16, max_length=64)
    action: QuickAction
    category: str | None = Field(default=None, max_length=40)
    scope: QuickScope | None = None

    @model_validator(mode="after")
    def validate_category(self) -> "QuickActionBody":
        if self.action == "set_category" and (not self.category or self.category not in CATEGORIES):
            raise ValueError("category must be a known category slug")
        return self


def _apply_quick_action(
    session: Session,
    owner: uuid.UUID,
    txn_id: int,
    action: QuickAction,
    category: str | None,
    scope: QuickScope | None,
) -> None:
    if action in QUICK_TO_CREDIT:
        txn = session.get(Transaction, txn_id)
        if txn is not None and txn.direction == "credit":
            owner_actions.answer_credit(session, owner, txn_id, QUICK_TO_CREDIT[action], "app")
        return
    if action == "ignore":
        owner_actions.ignore_transaction(session, owner, txn_id, "app")
        return
    if action == "set_category":
        if not category or category not in CATEGORIES:
            raise ActionError("invalid", "unknown category")
        target_scope = "merchant" if scope == "merchant" else "transaction"
        if target_scope == "merchant":
            if session.get(TxnDerived, txn_id) is None:
                recompute(session, owner, trigger="import")
            derived = session.get(TxnDerived, txn_id)
            txn = session.get(Transaction, txn_id)
            if derived is None or not derived.merchant_key or not (txn and txn.counterparty_raw):
                target_scope = "transaction"
        owner_actions.set_category(session, owner, txn_id, category, target_scope, "app")


@router.post("/ingest/transactions")
def ingest_transactions(
    batch: EventBatch, session: Db, device: Annotated[Device, Depends(current_device)]
) -> dict:
    """Ingest strictly structured on-device parsed transactions (zero raw SMS text)."""
    owner, now = device.owner_id, datetime.now(UTC)
    counts = Counts()
    results: list[dict] = []
    created: dict[int, str] = {}
    any_change = False

    with owner_lock(session, owner):
        hashes = sorted(e.client_event_hash for e in batch.events)
        run = ImportBatch(
            owner_id=owner,
            source="structured",
            started_at=now,
            status="running",
            input_fingerprint=hashlib.sha256("".join(hashes).encode()).hexdigest(),
            app_version=__version__,
            parser_versions=parser_versions(),
            counts={},
        )
        session.add(run)
        session.flush()

        for e in batch.events:
            parsed = ParsedMessage(
                bank=e.bank,
                template_id=e.template_id,
                parser_version=e.parser_version,
                type=e.type,
                direction=e.direction,
                amount_paise=e.amount_paise,
                currency=e.currency,
                account_last4=e.account_last4,
                channel=e.channel,
                counterparty_raw=e.counterparty_raw,
                reference=e.reference or e.utr_norm,
                balance_paise=e.balance_paise,
                txn_time_utc=e.txn_time_utc.astimezone(UTC),
                time_inferred=e.time_inferred,
                hints=tuple(e.hints),
            )
            made_before = len(counts.new_ids)
            status, txn_id = ingest_event(
                session,
                owner,
                e.client_event_hash,
                e.source,
                e.origin,
                parsed,
                e.received_at_utc.astimezone(UTC),
                counts,
            )
            if status in ("stored", "merged"):
                any_change = True
            created |= dict.fromkeys(counts.new_ids[made_before:], e.client_event_hash)
            if e.quick_action and txn_id is not None:
                _apply_quick_action(
                    session, owner, txn_id, e.quick_action, e.quick_category, e.quick_scope
                )
                any_change = True
            counts.read += 1
            results.append({"client_event_hash": e.client_event_hash, "status": status})

        if any_change:
            ops.mark(session, owner)
        device.last_seen_at = now
        run.status, run.finished_at = "done", datetime.now(UTC)
        run.counts = counts.as_dict()
        version.bump(session, owner)
        session.commit()

    tally = {s: 0 for s in EventStatus.__args__}
    for r in results:
        tally[r["status"]] += 1
    return {
        "results": results,
        "counts": tally,
        "new_transactions": new_items(session, owner, created, include_hash=True),
    }


@router.post("/ingest/actions")
def ingest_actions(
    body: QuickActionBody,
    session: Db,
    op: ops.OpDep,
    device: Annotated[Device, Depends(current_device)],
):
    """Apply a one-tap notification action by client_event_hash using the device token."""
    owner = device.owner_id
    # Verify the event exists BEFORE ops.write() so a transient out-of-order 404 never poisons
    # client_ops under this Idempotency-Key (D-177).
    existing_ev = session.scalar(
        select(IngestEvent).where(
            IngestEvent.owner_id == owner,
            IngestEvent.client_event_hash == body.client_event_hash,
        )
    )
    if existing_ev is None or existing_ev.transaction_id is None:
        raise HTTPException(404, "no such event")

    def action() -> dict:
        ev = session.scalar(
            select(IngestEvent).where(
                IngestEvent.owner_id == owner,
                IngestEvent.client_event_hash == body.client_event_hash,
            )
        )
        if ev is None or ev.transaction_id is None:
            raise ActionError("not_found", "no such event")
        _apply_quick_action(
            session, owner, ev.transaction_id, body.action, body.category, body.scope
        )
        device.last_seen_at = datetime.now(UTC)
        return {"transaction_id": ev.transaction_id, "action": body.action}

    return ops.write(session, owner, op, action, body.model_dump())


# --- legacy raw SMS ingest (kept backward-compatible until new APK is verified) ------------


class Sms(BaseModel):
    model_config = ConfigDict(extra="forbid")

    sender: str = Field(min_length=1, max_length=64)
    body: str = Field(min_length=1, max_length=MAX_BODY_BYTES)
    received_at_utc: AwareDatetime
    device_msg_id: str = Field(min_length=1, max_length=64)
    origin: Literal["inbox", "live"] = "inbox"

    @field_validator("body")
    @classmethod
    def at_most_2_kb(cls, body: str) -> str:
        if len(body.encode("utf-8")) > MAX_BODY_BYTES:
            raise ValueError(f"a body has at most {MAX_BODY_BYTES} bytes")
        return body


class SmsBatch(BaseModel):
    model_config = ConfigDict(extra="forbid")

    messages: list[Sms] = Field(min_length=1, max_length=MAX_BATCH)


def refusal(sender: str, body: str) -> Status | None:
    """Why the server will not store this message, as import-sms would skip it."""
    core, suffix = parse_sender(sender)
    if not is_bank(core):
        return "refused_not_bank"
    if is_promotional(suffix) or is_otp(body):
        return "refused_filtered"
    return None


@router.post("/ingest/sms")
def ingest_sms(
    batch: SmsBatch, session: Db, device: Annotated[Device, Depends(current_device)]
) -> dict:
    owner, now = device.owner_id, datetime.now(UTC)
    counts = Counts()
    results: list[dict] = []
    with owner_lock(session, owner):
        hashes = sorted(
            content_hash(parse_sender(m.sender)[0], m.body, m.received_at_utc)
            for m in batch.messages
        )
        run = ImportBatch(
            owner_id=owner, source=SOURCE, started_at=now, status="running",
            input_fingerprint=hashlib.sha256("".join(hashes).encode()).hexdigest(),
            app_version=__version__, parser_versions=parser_versions(), counts={},
        )  # fmt: skip
        session.add(run)
        session.flush()
        created: dict[int, str] = {}
        for m in batch.messages:
            status = refusal(m.sender, m.body)
            if status is None:
                before, made = counts.raw_new, len(counts.new_ids)
                received = m.received_at_utc.astimezone(UTC)
                core = parse_sender(m.sender)[0]
                ingest(session, owner, run.id, SOURCE, m.sender, core, m.body, received,
                       counts, origin=m.origin)  # fmt: skip
                status = "stored" if counts.raw_new > before else "duplicate"
                created |= dict.fromkeys(counts.new_ids[made:], m.device_msg_id)
            else:
                counts.skipped[status] += 1
            counts.read += 1
            results.append({"device_msg_id": m.device_msg_id, "status": status})
        if counts.raw_new:
            ops.mark(session, owner)
        device.last_seen_at = now
        run.status, run.finished_at = "done", datetime.now(UTC)
        run.counts = counts.as_dict()
        version.bump(session, owner)
        session.commit()
    tally = {s: 0 for s in Status.__args__}
    for r in results:
        tally[r["status"]] += 1
    return {
        "results": results,
        "counts": tally,
        "new_transactions": new_items(session, owner, created),
    }


def new_items(
    session: Session, owner: uuid.UUID, created: dict[int, str], include_hash: bool = False
) -> list[dict]:
    """The transactions this request created, for the phone's notification."""
    if not created:
        return []
    ops.ensure_fresh(session, owner)
    rows = session.execute(
        select(Transaction, TxnDerived)
        .outerjoin(TxnDerived, TxnDerived.transaction_id == Transaction.id)
        .where(Transaction.owner_id == owner, Transaction.id.in_(created))
        .order_by(Transaction.txn_time_utc, Transaction.id)
    ).all()
    out = []
    for t, d in rows:
        person_credit = t.direction == "credit" and d is not None and d.merchant_kind == "person"
        waiting = d is not None and (
            d.role == "uncertain" or (d.role, d.role_basis) == ("payback", "engine")
        )
        item = {
            "device_msg_id": created[t.id],
            "id": t.id,
            "direction": t.direction,
            "amount_paise": t.amount_paise,
            "time_utc": _iso(t.txn_time_utc),
            "display_name": d.display_name if d else engine_name(t),
            "category": d.category if d else None,
            "category_name": CATEGORIES.get(d.category) if d else None,
            "role": d.role if d else None,
            "paid_back_question": person_credit and waiting,
        }
        if include_hash:
            item["client_event_hash"] = created[t.id]
        out.append(item)
    return out
