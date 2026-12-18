"""Bills, return-window & warranty vault tests (UpgradePhase 4, D-179). FAKE data only."""

import base64
import uuid

from app.api import storage
from app.models import ATTACHMENT_MAX_BYTES
from tests.apiclient import bearer, get, token


def _hdr() -> dict[str, str]:
    return bearer(token()) | {"Idempotency-Key": str(uuid.uuid4())}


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


def test_attachment_metadata_crud_and_snapshot(client) -> None:
    """Metadata-only bill/warranty works offline-safe without cloud storage configured."""
    txn_id = _make_debit(client)

    r_create = client.post(
        f"/api/v1/transactions/{txn_id}/attachments",
        headers=_hdr(),
        json={
            "label": "Warranty card",
            "merchant_note": "Test Headphones 1yr warranty",
            "return_until_date": "2026-12-25",
            "warranty_until_date": "2027-12-18",
        },
    )
    assert r_create.status_code == 201, r_create.text
    att = r_create.json()["attachment"]
    assert att["transaction_id"] == txn_id
    assert att["label"] == "Warranty card"
    assert att["return_until_date"] == "2026-12-25"
    assert att["warranty_until_date"] == "2027-12-18"
    assert att["has_file"] is False

    # Appears in GET /attachments AND GET /sync/snapshot
    listed = get(client, "/api/v1/attachments").json()["attachments"]
    assert any(a["id"] == att["id"] for a in listed)
    snap = get(client, "/api/v1/sync/snapshot").json()
    assert any(a["id"] == att["id"] for a in snap["attachments"])

    # Patch return/warranty dates
    r_patch = client.patch(
        f"/api/v1/attachments/{att['id']}",
        headers=_hdr(),
        json={"return_until_date": "2026-12-28", "merchant_note": "Extended return"},
    )
    assert r_patch.status_code == 200, r_patch.text
    patched = r_patch.json()["attachment"]
    assert patched["return_until_date"] == "2026-12-28"
    assert patched["merchant_note"] == "Extended return"
    assert patched["warranty_until_date"] == "2027-12-18"

    # No file stored -> /url returns 404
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


def test_attachment_file_upload_signed_url_validation_and_cleanup(client, monkeypatch) -> None:
    """Validates MIME + <=5MB cap, stores under owner-prefixed path, and cleans up on delete."""
    txn_id = _make_debit(client)
    uploaded: list[tuple[str, bytes, str]] = []
    deleted: list[str] = []

    monkeypatch.setattr(storage, "is_configured", lambda: True)
    monkeypatch.setattr(
        storage,
        "upload_object",
        lambda path, content, mime: uploaded.append((path, content, mime)),
    )
    monkeypatch.setattr(
        storage,
        "create_signed_url",
        lambda path, expires_in=300: f"https://storage.invalid/signed/{path}?exp={expires_in}",
    )
    monkeypatch.setattr(storage, "delete_objects", lambda paths: deleted.extend(paths))

    # Reject unsupported MIME
    bad_mime = client.post(
        f"/api/v1/transactions/{txn_id}/attachments",
        headers=_hdr(),
        json={
            "label": "Bad",
            "file_base64": base64.b64encode(b"hello").decode(),
            "mime_type": "text/plain",
        },
    )
    assert bad_mime.status_code == 422

    # Reject > 5 MB file
    oversize = base64.b64encode(b"x" * (ATTACHMENT_MAX_BYTES + 1)).decode()
    bad_size = client.post(
        f"/api/v1/transactions/{txn_id}/attachments",
        headers=_hdr(),
        json={
            "label": "TooBig",
            "file_base64": oversize,
            "mime_type": "image/jpeg",
        },
    )
    assert bad_size.status_code == 422

    # Valid JPEG upload
    fake_jpg = b"\xff\xd8\xff\xe0TEST_FAKE_RECEIPT_BYTES"
    r_ok = client.post(
        f"/api/v1/transactions/{txn_id}/attachments",
        headers=_hdr(),
        json={
            "label": "Invoice",
            "merchant_note": "Fake Cafe Bill",
            "return_until_date": "2026-12-22",
            "file_base64": base64.b64encode(fake_jpg).decode(),
            "mime_type": "image/jpeg",
        },
    )
    assert r_ok.status_code == 201, r_ok.text
    att = r_ok.json()["attachment"]
    assert att["has_file"] is True
    assert att["mime_type"] == "image/jpeg"
    assert att["size_bytes"] == len(fake_jpg)
    assert len(uploaded) == 1
    stored_path = uploaded[0][0]
    assert f"/{txn_id}/" in stored_path and stored_path.endswith(".jpg")

    # Mint 5-min signed URL
    r_url = get(client, f"/api/v1/attachments/{att['id']}/url")
    assert r_url.status_code == 200
    assert stored_path in r_url.json()["url"]
    assert r_url.json()["expires_in"] == 300

    # Deleting attachment deletes the private storage object too
    assert client.delete(f"/api/v1/attachments/{att['id']}", headers=_hdr()).status_code == 200
    assert deleted == [stored_path]
