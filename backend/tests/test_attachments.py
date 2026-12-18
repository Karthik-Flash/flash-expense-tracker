"""Bills, return-window & warranty vault tests (Phase 4–4.2, D-179, D-183). FAKE data only."""

import base64
import uuid

from app.api import storage
from tests.apiclient import bearer, get, token


def _hdr(key: str | None = None) -> dict[str, str]:
    return bearer(token()) | {"Idempotency-Key": key or str(uuid.uuid4())}


def _make_debit(client) -> int:
    r = client.post(
        "/api/v1/transactions",
        headers=_hdr(),
        json={
            "direction": "debit",
            "amount_paise": 249_900,
            "counterparty": "TEST ELECTRONICS STORE",
            "channel": "upi",
            "category": "shopping",
        },
    )
    assert r.status_code == 201, r.text
    return r.json()["result"]["id"]


def test_attachment_metadata_local_ref_line_items_and_snapshot(client) -> None:
    """Metadata + local Gallery ref + line items persist cleanly without cloud uploads."""
    txn_id = _make_debit(client)
    local_key = str(uuid.uuid4())
    dishes = [
        {"name": "Masala Dosa", "qty": 2, "amount_paise": 18_000},
        {"name": "Filter Coffee", "qty": 3, "amount_paise": 12_000},
    ]

    r_create = client.post(
        f"/api/v1/transactions/{txn_id}/attachments",
        headers=_hdr(),
        json={
            "label": "Warranty card",
            "merchant_note": "Test Headphones 1yr warranty",
            "return_until_date": "2026-12-25",
            "warranty_until_date": "2027-12-18",
            "local_ref_key": local_key,
            "line_items": dishes,
            "mime_type": "image/jpeg",
        },
    )
    assert r_create.status_code == 201, r_create.text
    att = r_create.json()["attachment"]
    assert att["transaction_id"] == txn_id
    assert att["label"] == "Warranty card"
    assert att["local_ref_key"] == local_key
    assert att["has_local_file"] is True
    assert att["has_file"] is False
    assert att["line_items"] == dishes
    assert att["return_until_date"] == "2026-12-25"
    assert att["warranty_until_date"] == "2027-12-18"

    # Appears in GET /attachments AND GET /sync/snapshot
    listed = get(client, "/api/v1/attachments").json()["attachments"]
    assert any(a["id"] == att["id"] and a["local_ref_key"] == local_key for a in listed)
    snap = get(client, "/api/v1/sync/snapshot").json()
    snap_att = next(a for a in snap["attachments"] if a["id"] == att["id"])
    assert snap_att["line_items"] == dishes

    # Patch dates and line items
    updated_dishes = [{"name": "Masala Dosa", "qty": 2, "amount_paise": 18_000}]
    r_patch = client.patch(
        f"/api/v1/attachments/{att['id']}",
        headers=_hdr(),
        json={
            "return_until_date": "2026-12-28",
            "merchant_note": "Extended return",
            "line_items": updated_dishes,
        },
    )
    assert r_patch.status_code == 200, r_patch.text
    patched = r_patch.json()["attachment"]
    assert patched["return_until_date"] == "2026-12-28"
    assert patched["merchant_note"] == "Extended return"
    assert patched["line_items"] == updated_dishes

    # Local-only bill has no cloud signed URL -> /url returns 404
    assert get(client, f"/api/v1/attachments/{att['id']}/url").status_code == 404

    # Delete removes row cleanly
    r_del = client.delete(f"/api/v1/attachments/{att['id']}", headers=_hdr())
    assert r_del.status_code == 200 and r_del.json()["deleted"] is True
    assert get(client, "/api/v1/attachments").json()["attachments"] == []

    # Deleting a manual transaction hides its attachments immediately from /attachments & snapshot
    r_att2 = client.post(
        f"/api/v1/transactions/{txn_id}/attachments",
        headers=_hdr(),
        json={"label": "Invoice", "return_until_date": "2026-12-25"},
    )
    assert r_att2.status_code == 201
    assert client.delete(f"/api/v1/transactions/{txn_id}", headers=_hdr()).status_code == 200
    assert get(client, "/api/v1/attachments").json()["attachments"] == []
    assert get(client, "/api/v1/sync/snapshot").json()["attachments"] == []


def test_attachment_never_uploads_binary_to_cloud_storage(client, monkeypatch) -> None:
    """Attachments succeed with zero cloud binary calls even when cloud storage would refuse."""
    txn_id = _make_debit(client)

    def _boom(*_args, **_kwargs):
        raise storage.StorageError("refused")

    monkeypatch.setattr(storage, "is_configured", lambda: True)
    monkeypatch.setattr(storage, "upload_object", _boom)

    fake_jpg = b"\xff\xd8\xff\xe0TEST_FAKE_RECEIPT_BYTES"
    r_ok = client.post(
        f"/api/v1/transactions/{txn_id}/attachments",
        headers=_hdr(),
        json={
            "label": "Invoice",
            "merchant_note": "Fake Cafe Bill",
            "local_ref_key": "local-ref-1234",
            "file_base64": base64.b64encode(fake_jpg).decode(),
            "mime_type": "image/jpeg",
        },
    )
    assert r_ok.status_code == 201, r_ok.text
    att = r_ok.json()["attachment"]
    assert att["has_file"] is False
    assert att["has_local_file"] is True
    assert att["local_ref_key"] == "local-ref-1234"
    assert att["size_bytes"] is None


def test_manual_transaction_atomic_inline_attachment_and_idempotency(client) -> None:
    """POST /transactions with inline attachment creates both txn and bill in one atomic op."""
    op_key = str(uuid.uuid4())
    local_key = str(uuid.uuid4())
    payload = {
        "direction": "debit",
        "amount_paise": 69_300,
        "counterparty": "Udupi Darshini Cafe",
        "channel": "upi",
        "category": "food_drinks",
        "attachment": {
            "label": "Receipt",
            "merchant_note": "Udupi Darshini Cafe",
            "local_ref_key": local_key,
            "mime_type": "image/jpeg",
            "line_items": [
                {"name": "Masala Dosa", "qty": 2, "amount_paise": 18_000},
                {"name": "Paneer Biryani", "qty": 1, "amount_paise": 26_000},
                {"name": "Filter Coffee", "qty": 3, "amount_paise": 12_000},
                {"name": "Fresh Lime Soda", "qty": 2, "amount_paise": 10_000},
            ],
        },
    }
    r1 = client.post("/api/v1/transactions", headers=_hdr(op_key), json=payload)
    assert r1.status_code == 201, r1.text
    res1 = r1.json()["result"]
    assert res1["manual"] is True
    assert res1["attachment"]["transaction_id"] == res1["id"]
    assert res1["attachment"]["local_ref_key"] == local_key
    assert len(res1["attachment"]["line_items"]) == 4

    # Idempotent replay creates zero duplicates
    r2 = client.post("/api/v1/transactions", headers=_hdr(op_key), json=payload)
    assert r2.status_code in (200, 201), r2.text
    listed = get(client, "/api/v1/attachments").json()["attachments"]
    assert len(listed) == 1
    assert listed[0]["transaction_id"] == res1["id"]


def test_attachment_rejects_invalid_local_ref_key(client) -> None:
    txn_id = _make_debit(client)
    r = client.post(
        f"/api/v1/transactions/{txn_id}/attachments",
        headers=_hdr(),
        json={"label": "Bad", "local_ref_key": "../etc/passwd"},
    )
    assert r.status_code == 422
