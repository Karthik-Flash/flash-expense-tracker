"""Bills, return-window & warranty attachment domain service (UpgradePhase 4, D-179).

Stores lightweight metadata (`return_until_date`, `warranty_until_date`, `label`, `merchant_note`)
and optional compressed image/PDF files in private Supabase Storage under strict owner-prefixed
paths (`{owner_id}/{transaction_id}/{uuid}.{ext}`, capped at 5 MB).
"""

from __future__ import annotations

import base64
import binascii
import uuid
from datetime import UTC, date, datetime

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api import storage
from app.models import ATTACHMENT_MAX_BYTES, Attachment, Transaction
from app.pipeline.owner_actions import ActionError

MIME_EXT = {
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/webp": "webp",
    "application/pdf": "pdf",
}
MAX_LABEL = 60
MAX_NOTE = 160


def _iso(dt: datetime | None) -> str | None:
    return dt.astimezone(UTC).isoformat().replace("+00:00", "Z") if dt is not None else None


def _iso_date(d: date | None) -> str | None:
    return d.isoformat() if d is not None else None


def _clean_text(raw: str | None, max_len: int) -> str | None:
    if raw is None:
        return None
    s = " ".join(raw.split())[:max_len]
    return s or None


def serialize_attachment(row: Attachment) -> dict:
    return {
        "id": row.id,
        "transaction_id": row.transaction_id,
        "label": row.label,
        "merchant_note": row.merchant_note,
        "return_until_date": _iso_date(row.return_until_date),
        "warranty_until_date": _iso_date(row.warranty_until_date),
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
    file_base64: str | None = None,
    mime_type: str | None = None,
) -> dict:
    _owned_txn(session, owner_id, txn_id)
    clean_label = _clean_text(label, MAX_LABEL) or "Receipt"
    clean_note = _clean_text(merchant_note, MAX_NOTE)

    storage_path: str | None = None
    stored_mime: str | None = None
    size_bytes: int | None = None

    if file_base64 is not None:
        if mime_type not in MIME_EXT:
            raise ActionError("invalid", "file must be JPEG, PNG, WebP, or PDF")
        raw_b64 = file_base64.split(",", 1)[-1].strip()
        try:
            content = base64.b64decode(raw_b64, validate=True)
        except (binascii.Error, ValueError):
            raise ActionError("invalid", "invalid base64 file payload") from None
        if not content or len(content) > ATTACHMENT_MAX_BYTES:
            raise ActionError("invalid", "attachment must be between 1 byte and 5 MB")
        ext = MIME_EXT[mime_type]
        candidate_path = f"{owner_id}/{txn_id}/{uuid.uuid4().hex}.{ext}"
        if storage.is_configured():
            try:
                storage.upload_object(candidate_path, content, mime_type)
            except storage.StorageError as exc:
                raise ActionError("invalid", f"could not store attachment ({exc.code})") from None
            storage_path = candidate_path
            stored_mime = mime_type
            size_bytes = len(content)
        else:
            # Graceful local-dev fallback: record metadata without failing when storage env is unset
            stored_mime = mime_type
            size_bytes = len(content)

    now = datetime.now(UTC)
    row = Attachment(
        owner_id=owner_id,
        transaction_id=txn_id,
        storage_path=storage_path,
        mime_type=stored_mime,
        size_bytes=size_bytes,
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
    row.updated_at = datetime.now(UTC)
    session.flush()
    return serialize_attachment(row)


def signed_url_for(
    session: Session, owner_id: uuid.UUID, attachment_id: int, expires_in: int = 300
) -> dict:
    row = _owned_attachment(session, owner_id, attachment_id)
    if not row.storage_path:
        raise ActionError("not_found", "no file stored for this attachment")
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
