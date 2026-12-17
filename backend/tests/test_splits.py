"""Single-player bill splitting (UpgradePhase 3, D-173): exact paise math, settings.upi_vpa,
CRUD, settlement with linked payback credit, snapshot integration, and account deletion."""

import uuid

from sqlalchemy import select
from sqlalchemy.orm import sessionmaker

from app.models import Split, SplitShare
from app.pipeline.splits import clean_vpa, equal_split_paise
from tests.apiclient import bearer, token


def _key() -> dict:
    return {"Idempotency-Key": str(uuid.uuid4())}


def _add_manual(client, body: dict) -> int:
    res = client.post(
        "/api/v1/transactions",
        headers=bearer(token()) | _key(),
        json=body,
    )
    assert res.status_code == 201, res.text
    return res.json()["result"]["id"]


def test_equal_split_paise_exact_remainder_distribution() -> None:
    # Rs.100.00 across 3 people: 3334 + 3333 + 3333 == 10000 (exact integer paise)
    assert equal_split_paise(10_000, 3) == [3334, 3333, 3333]
    assert sum(equal_split_paise(10_000, 3)) == 10_000
    # Rs.1,000.00 across 5 people: 5 x 20000
    assert equal_split_paise(100_000, 5) == [20_000] * 5
    # Rs.10.01 across 3 people: 334 + 334 + 333 == 1001
    assert equal_split_paise(1_001, 3) == [334, 334, 333]
    assert clean_vpa(" Test.Owner@OKHDFCBANK ") == "test.owner@okhdfcbank"
    assert clean_vpa("   ") is None


def test_upi_vpa_setting_preserves_investments_toggle_and_validates(client, data) -> None:
    h = bearer(token())
    # Set upi_vpa without touching count_investments_in_spent
    r1 = client.put("/api/v1/profile/settings", headers=h | _key(), json={"upi_vpa": "Test@okaxis"})
    assert r1.status_code == 200, r1.text
    assert r1.json()["settings"] == {
        "count_investments_in_spent": True,
        "upi_vpa": "test@okaxis",
    }

    # Toggle investments without clobbering upi_vpa
    r2 = client.put(
        "/api/v1/profile/settings",
        headers=h | _key(),
        json={"count_investments_in_spent": False},
    )
    assert r2.status_code == 200
    assert r2.json()["settings"] == {
        "count_investments_in_spent": False,
        "upi_vpa": "test@okaxis",
    }

    # Invalid VPA rejected with 422
    bad = client.put("/api/v1/profile/settings", headers=h | _key(), json={"upi_vpa": "not-a-vpa"})
    assert bad.status_code == 422

    # Clear VPA with empty string
    r3 = client.put("/api/v1/profile/settings", headers=h | _key(), json={"upi_vpa": ""})
    assert r3.status_code == 200 and r3.json()["settings"]["upi_vpa"] is None


def test_split_lifecycle_accounting_and_linked_payback_settlement(client, db_engine, data) -> None:
    """Rs.1,000 dinner split 5 ways -> Spent stays Rs.1,000; settling friend #1 with a Rs.200
    incoming credit marks that credit as payback so Paid back = Rs.200, Net = Rs.800."""
    h = bearer(token())
    debit_id = _add_manual(
        client,
        {
            "direction": "debit",
            "amount_paise": 100_000,
            "counterparty": "TEST BISTRO",
            "txn_time_utc": "2026-09-10T14:00:00Z",
            "category": "food_drinks",
        },
    )
    credit_id = _add_manual(
        client,
        {
            "direction": "credit",
            "amount_paise": 20_000,
            "counterparty": "TEST FRIEND ONE",
            "txn_time_utc": "2026-09-10T15:00:00Z",
        },
    )

    # Cannot split a credit transaction
    bad_dir = client.put(
        f"/api/v1/transactions/{credit_id}/split",
        headers=h | _key(),
        json={
            "mode": "equal",
            "owner_share_paise": 10_000,
            "shares": [{"participant_name": "Friend A", "share_paise": 10_000}],
        },
    )
    assert bad_dir.status_code == 422

    # Sum mismatch rejected
    bad_sum = client.put(
        f"/api/v1/transactions/{debit_id}/split",
        headers=h | _key(),
        json={
            "mode": "equal",
            "owner_share_paise": 20_000,
            "shares": [{"participant_name": "Friend A", "share_paise": 20_000}],
        },
    )
    assert bad_sum.status_code == 422

    # Create valid 5-way equal split (owner Rs.200 + 4 friends x Rs.200 = Rs.1,000)
    res = client.put(
        f"/api/v1/transactions/{debit_id}/split",
        headers=h | _key(),
        json={
            "mode": "equal",
            "owner_share_paise": 20_000,
            "note": "Team dinner",
            "shares": [
                {"participant_name": "Friend One", "share_paise": 20_000},
                {"participant_name": "Friend Two", "share_paise": 20_000},
                {"participant_name": "Friend Three", "share_paise": 20_000},
                {"participant_name": "Friend Four", "share_paise": 20_000},
            ],
        },
    )
    assert res.status_code == 200, res.text
    sp = res.json()["split"]
    assert sp["total_paise"] == 100_000
    assert sp["owed_total_paise"] == 80_000
    assert sp["pending_paise"] == 80_000
    assert len(sp["shares"]) == 4

    # Accounting check: Spent in 2026-09 is still Rs.1,000, Paid back Rs.0, Net Rs.1,000
    snap1 = client.get("/api/v1/sync/snapshot", headers=h).json()
    sep1 = next(m["summary"] for m in snap1["months"] if m["summary"]["month"] == "2026-09")
    assert sep1["spent_paise"] == 100_000
    assert sep1["paid_back_paise"] == 0
    assert sep1["net_paise"] == 100_000
    assert any(s["id"] == sp["id"] for s in snap1["splits"])

    # Settle Friend One with linked Rs.200 credit -> marks credit as payback automatically
    sh1 = sp["shares"][0]
    set1 = client.put(
        f"/api/v1/splits/{sp['id']}/shares/{sh1['id']}/settle",
        headers=h | _key(),
        json={"settled_txn_id": credit_id},
    )
    assert set1.status_code == 200, set1.text
    updated_sp = set1.json()["result"]["split"]
    assert updated_sp["settled_total_paise"] == 20_000
    assert updated_sp["pending_paise"] == 60_000
    assert updated_sp["shares"][0]["status"] == "settled"
    assert updated_sp["shares"][0]["settled_txn_id"] == credit_id

    snap2 = client.get("/api/v1/sync/snapshot", headers=h).json()
    sep2 = next(m["summary"] for m in snap2["months"] if m["summary"]["month"] == "2026-09")
    assert sep2["spent_paise"] == 100_000
    assert sep2["paid_back_paise"] == 20_000
    assert sep2["net_paise"] == 80_000

    # Partial cash settle Friend Two (Rs.100 of Rs.200), then undo
    sh2 = sp["shares"][1]
    part = client.put(
        f"/api/v1/splits/{sp['id']}/shares/{sh2['id']}/settle",
        headers=h | _key(),
        json={"settled_paise": 10_000},
    )
    assert part.status_code == 200
    assert part.json()["split"]["shares"][1]["status"] == "partial"

    undo = client.delete(
        f"/api/v1/splits/{sp['id']}/shares/{sh2['id']}/settle",
        headers=h | _key(),
    )
    assert undo.status_code == 200
    assert undo.json()["split"]["shares"][1]["status"] == "pending"

    # Delete split cleans up both splits & split_shares
    rm = client.delete(f"/api/v1/transactions/{debit_id}/split", headers=h | _key())
    assert rm.status_code == 200
    with sessionmaker(db_engine)() as s:
        assert s.scalar(select(Split).where(Split.id == sp["id"])) is None
        assert s.scalar(select(SplitShare).where(SplitShare.split_id == sp["id"])) is None
