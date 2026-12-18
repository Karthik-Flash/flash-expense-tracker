"""Bills, return-window & warranty attachment domain service (UpgradePhase 4–4.2, D-179, D-183).

Stores lightweight metadata (`return_until_date`, `warranty_until_date`, `label`, `merchant_note`,
`local_ref_key`, `line_items_json`) directly in Postgres. Bill photos stay strictly on-device in
the phone's Gallery or app-private storage — zero cloud binary uploads (eliminating storage
refusals and keeping free-tier egress near zero).
"""

from __future__ import annotations

import json
import uuid
from datetime import UTC, date, datetime

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api import storage
from app.models import Attachment, Transaction
from app.pipeline.owner_actions import ActionError

MIME_EXT = {
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/webp": "webp",
    "application/pdf": "pdf",
}
MAX_LABEL = 60
MAX_NOTE = 160
MAX_LOCAL_REF = 80
MAX_LINE_ITEMS = 60
MAX_ITEM_NAME = 64


def _iso(dt: datetime | None) -> str | None:
    return dt.astimezone(UTC).isoformat().replace("+00:00", "Z") if dt is not None else None


def _iso_date(d: date | None) -> str | None:
    return d.isoformat() if d is not None else None


def _clean_text(raw: str | None, max_len: int) -> str | None:
    if raw is None:
        return None
    s = " ".join(raw.split())[:max_len]
    return s or None


def _clean_local_ref(raw: str | None) -> str | None:
    if raw is None:
        return None
    s = raw.strip()[:MAX_LOCAL_REF]
    if not s:
        return None
    if not all(c.isalnum() or c in "-_" for c in s):
        raise ActionError("invalid", "invalid local_ref_key")
    return s


def _dump_line_items(items: list[dict] | None) -> str | None:
    if not items:
        return None
    cleaned: list[dict] = []
    for raw in items[:MAX_LINE_ITEMS]:
        name = _clean_text(str(raw.get("name", "")), MAX_ITEM_NAME)
        if not name:
            continue
        try:
            qty = max(1, min(99, int(raw.get("qty", 1))))
            amount_paise = int(raw["amount_paise"])
        except (KeyError, TypeError, ValueError):
            continue
        if amount_paise <= 0 or amount_paise > 10**14:
            continue
        cleaned.append({"name": name, "qty": qty, "amount_paise": amount_paise})
    return json.dumps(cleaned, separators=(",", ":"), ensure_ascii=False) if cleaned else None


def _load_line_items(raw: str | None) -> list[dict]:
    if not raw:
        return []
    try:
        parsed = json.loads(raw)
        return parsed if isinstance(parsed, list) else []
    except (TypeError, ValueError):
        return []


def serialize_attachment(row: Attachment) -> dict:
    return {
        "id": row.id,
        "transaction_id": row.transaction_id,
        "label": row.label,
        "merchant_note": row.merchant_note,
        "return_until_date": _iso_date(row.return_until_date),
        "warranty_until_date": _iso_date(row.warranty_until_date),
        "local_ref_key": row.local_ref_key,
        "has_local_file": bool(row.local_ref_key),
        "line_items": _load_line_items(row.line_items_json),
        "has_file": bool(row.storage_path),
        "mime_type": row.mime_type,
        "size_bytes": row.size_bytes,
        "created_at": _iso(row.created_at),
        "updated_at": _iso(row.updated_at),
    }


def attachments_of(session: Session, owner_id: uuid.UUID) -> list[dict]:
    """Every attachment on an active transaction of `owner_id`, newest first."""
    rows = session.scalars(
        select(Attachment)
        .join(Transaction, Transaction.id == Attachment.transaction_id)
        .where(Attachment.owner_id == owner_id, Transaction.status == "active")
        .order_by(Attachment.id.desc())
    ).all()
    return [serialize_attachment(r) for r in rows]


def _owned_txn(session: Session, owner_id: uuid.UUID, txn_id: int) -> Transaction:
    txn = session.get(Transaction, txn_id)
    if txn is None or txn.owner_id != owner_id or txn.status != "active":
        raise ActionError("not_found", "no such transaction")
    return txn


def _owned_attachment(session: Session, owner_id: uuid.UUID, attachment_id: int) -> Attachment:
    row = session.get(Attachment, attachment_id)
    if row is None or row.owner_id != owner_id:
        raise ActionError("not_found", "no such attachment")
    return row


def create_attachment(
    session: Session,
    owner_id: uuid.UUID,
    txn_id: int,
    *,
    label: str | None = None,
    merchant_note: str | None = None,
    return_until_date: date | None = None,
    warranty_until_date: date | None = None,
    local_ref_key: str | None = None,
    line_items: list[dict] | None = None,
    file_base64: str | None = None,  # ignored (Phase 4.2, D-183: zero cloud photo uploads)
    mime_type: str | None = None,
) -> dict:
    del file_base64
    _owned_txn(session, owner_id, txn_id)
    clean_label = _clean_text(label, MAX_LABEL) or "Receipt"
    clean_note = _clean_text(merchant_note, MAX_NOTE)
    clean_ref = _clean_local_ref(local_ref_key)
    items_json = _dump_line_items(line_items)
    stored_mime = mime_type if mime_type in MIME_EXT else None

    now = datetime.now(UTC)
    row = Attachment(
        owner_id=owner_id,
        transaction_id=txn_id,
        storage_path=None,
        local_ref_key=clean_ref,
        line_items_json=items_json,
        mime_type=stored_mime,
        size_bytes=None,
        label=clean_label,
        merchant_note=clean_note,
        return_until_date=return_until_date,
        warranty_until_date=warranty_until_date,
        created_at=now,
        updated_at=now,
    )
    session.add(row)
    session.flush()
    return serialize_attachment(row)


def update_attachment(
    session: Session,
    owner_id: uuid.UUID,
    attachment_id: int,
    *,
    fields_set: set[str],
    label: str | None = None,
    merchant_note: str | None = None,
    return_until_date: date | None = None,
    warranty_until_date: date | None = None,
    line_items: list[dict] | None = None,
) -> dict:
    row = _owned_attachment(session, owner_id, attachment_id)
    if "label" in fields_set:
        row.label = _clean_text(label, MAX_LABEL) or "Receipt"
    if "merchant_note" in fields_set:
        row.merchant_note = _clean_text(merchant_note, MAX_NOTE)
    if "return_until_date" in fields_set:
        row.return_until_date = return_until_date
    if "warranty_until_date" in fields_set:
        row.warranty_until_date = warranty_until_date
    if "line_items" in fields_set:
        row.line_items_json = _dump_line_items(line_items)
    row.updated_at = datetime.now(UTC)
    session.flush()
    return serialize_attachment(row)


def signed_url_for(
    session: Session, owner_id: uuid.UUID, attachment_id: int, expires_in: int = 300
) -> dict:
    """Mint a signed URL only for legacy rows that still have a `storage_path`."""
    row = _owned_attachment(session, owner_id, attachment_id)
    if not row.storage_path:
        raise ActionError("not_found", "no cloud file stored for this attachment")
    try:
        url = storage.create_signed_url(row.storage_path, expires_in=expires_in)
    except storage.StorageError as exc:
        raise ActionError("invalid", f"storage unavailable ({exc.code})") from None
    return {"id": row.id, "url": url, "expires_in": expires_in, "mime_type": row.mime_type}


def delete_attachment(session: Session, owner_id: uuid.UUID, attachment_id: int) -> dict:
    row = _owned_attachment(session, owner_id, attachment_id)
    path = row.storage_path
    session.delete(row)
    session.flush()
    if path:
        storage.delete_objects([path])
    return {"id": attachment_id, "deleted": True}
