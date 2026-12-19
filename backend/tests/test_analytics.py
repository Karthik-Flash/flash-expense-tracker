"""Analytics (premium B, D-148): every month's bars equal /summary; the ETag; FAKE data."""

import uuid

from app.api.analytics import month_list, share
from tests.apiclient import bearer, get, token

PATH = "/api/v1/analytics"


def fetch(client, start: str, end: str, sub: str = "user-a", **headers):
    return client.get(
        PATH, headers=bearer(token(sub)) | headers, params={"start": start, "end": end}
    )


def test_every_months_bars_equal_its_summary(client, data) -> None:
    answer = fetch(client, "2025-12", "2026-04")
    assert answer.status_code == 200, answer.text
    a = answer.json()
    assert [m["month"] for m in a["months"]] == month_list("2025-12", "2026-04")
    for n, bar in enumerate(a["months"]):
        s = get(client, "/api/v1/summary", month=bar["month"]).json()
        assert bar["spent_paise"] == s["spent_paise"], bar["month"]
        assert bar["invested_paise"] == s["invested_paise"]
        assert bar["paid_back_paise"] == s["paid_back_paise"]
        assert bar["net_paise"] == s["net_paise"]
        assert bar["income_paise"] == s["income_paise"]
        assert bar["to_confirm_paise"] == s["to_confirm"]["amount_paise"]
        cats = {c["slug"]: c["amount_paise"] for c in s["categories"]}
        mine = {c["slug"]: c["months"][n] for c in a["categories"] if c["months"][n]}
        assert mine == {k: v for k, v in cats.items() if v}, bar["month"]
    spent = sum(m["spent_paise"] for m in a["months"])
    assert sum(c["total_paise"] for c in a["categories"]) == spent
    assert a["stats"]["payments"] > 0 and a["stats"]["per_day_paise"] > 0
    assert sum(a["stats"]["ways_bp"].values()) in (0, 9999, 10000, 10001)
    assert a["moves"]["from"] == "2026-03" and a["moves"]["to"] == "2026-04"
    assert all(x["change_paise"] > 0 for x in a["moves"]["up"])
    assert all(x["change_paise"] < 0 for x in a["moves"]["down"])
    assert all(m["total_paise"] > 0 for m in a["merchants"])


def test_an_unchanged_answer_is_a_304_and_a_write_moves_it(client, data) -> None:
    first = fetch(client, "2026-01", "2026-01")
    etag = first.headers["etag"]
    assert fetch(client, "2026-01", "2026-01", **{"If-None-Match": etag}).status_code == 304
    assert fetch(client, "2026-01", "2026-02").headers["etag"] != etag  # another range
    body = {"names": ["TEST OWNER"]}
    headers = bearer(token()) | {"Idempotency-Key": str(uuid.uuid4())}
    answer = client.put("/api/v1/profile/names", headers=headers, json=body)
    assert answer.status_code == 200, answer.text
    assert fetch(client, "2026-01", "2026-01", **{"If-None-Match": etag}).status_code == 200


def test_bad_ranges() -> None:
    assert month_list("2026-01", "2026-01") == ["2026-01"]
    assert month_list("2025-11", "2026-02") == ["2025-11", "2025-12", "2026-01", "2026-02"]
    assert share(1, 3) == 3333 and share(2, 3) == 6667 and share(5, 0) == 0


def test_bad_ranges_are_422(client, data) -> None:
    assert fetch(client, "2026-03", "2026-01").status_code == 422
    assert fetch(client, "2023-01", "2026-01").status_code == 422  # more than 24 months
    assert fetch(client, "2026-13", "2026-14").status_code == 422


def test_uncategorised_share_is_paise_weighted_and_excludes_ignored_and_credits(
    client, data
) -> None:
    """P0 regression: Uncategorised % is strictly paise-weighted over spending roles only."""

    def add_manual(body: dict) -> int:
        res = client.post(
            "/api/v1/transactions",
            headers=bearer(token()) | {"Idempotency-Key": str(uuid.uuid4())},
            json=body,
        )
        assert res.status_code == 201, res.text
        return res.json()["result"]["id"]

    # 2026-08: ₹1000 food_drinks, ₹10 + ₹15 uncategorised, ₹5000 ignored debit, ₹5000 credit.
    add_manual(
        {
            "direction": "debit",
            "amount_paise": 100_000,
            "counterparty": "TEST CAFE",
            "txn_time_utc": "2026-08-10T10:00:00Z",
            "category": "food_drinks",
        }
    )
    add_manual(
        {
            "direction": "debit",
            "amount_paise": 1_000,
            "counterparty": "UNKNOWN SHOP A",
            "txn_time_utc": "2026-08-11T10:00:00Z",
        }
    )
    add_manual(
        {
            "direction": "debit",
            "amount_paise": 1_500,
            "counterparty": "UNKNOWN SHOP B",
            "txn_time_utc": "2026-08-12T10:00:00Z",
        }
    )
    ignored_id = add_manual(
        {
            "direction": "debit",
            "amount_paise": 500_000,
            "counterparty": "IGNORED VENDOR",
            "txn_time_utc": "2026-08-13T10:00:00Z",
        }
    )
    ign = client.put(
        f"/api/v1/transactions/{ignored_id}/ignore",
        headers=bearer(token()) | {"Idempotency-Key": str(uuid.uuid4())},
    )
    assert ign.status_code == 200, ign.text
    add_manual(
        {
            "direction": "credit",
            "amount_paise": 500_000,
            "counterparty": "TEST PAYER",
            "txn_time_utc": "2026-08-14T10:00:00Z",
        }
    )
    # 2026-07: ₹500 uncategorised debit to verify multi-month range vs single-month.
    add_manual(
        {
            "direction": "debit",
            "amount_paise": 50_000,
            "counterparty": "OLDER SHOP 99",
            "txn_time_utc": "2026-07-15T10:00:00Z",
        }
    )

    aug = fetch(client, "2026-08", "2026-08").json()
    aug_cats = {c["slug"]: c for c in aug["categories"]}
    assert aug["months"][0]["spent_paise"] == 102_500
    assert aug_cats["uncategorised"]["total_paise"] == 2_500
    assert aug_cats["uncategorised"]["share_bp"] == share(2_500, 102_500)

    two = fetch(client, "2026-07", "2026-08").json()
    two_cats = {c["slug"]: c for c in two["categories"]}
    assert two_cats["uncategorised"]["months"] == [50_000, 2_500]
    assert two_cats["uncategorised"]["total_paise"] == 52_500
    assert two_cats["uncategorised"]["share_bp"] == share(52_500, 152_500)


def test_income_credits_counted_in_income_without_corrupting_spent_or_paybacks(
    client, db_engine
) -> None:
    """D-192: marking a credit as 'income' counts it cleanly in Summary & Analytics income_paise
    without touching Spent or Paid back, and persists across recompute."""
    from sqlalchemy import select
    from sqlalchemy.orm import sessionmaker

    from app.models import Transaction
    from app.pipeline.recompute import recompute

    def add_manual(payload: dict) -> int:
        res = client.post(
            "/api/v1/transactions",
            headers=bearer(token()) | {"Idempotency-Key": str(uuid.uuid4())},
            json=payload,
        )
        assert res.status_code == 201, res.text
        return res.json()["result"]["id"]

    add_manual(
        {
            "direction": "debit",
            "amount_paise": 100_000,
            "counterparty": "TEST GROCER",
            "txn_time_utc": "2026-09-05T10:00:00Z",
            "category": "groceries",
        }
    )
    inc_id = add_manual(
        {
            "direction": "credit",
            "amount_paise": 350_000,
            "counterparty": "TEST STIPEND",
            "txn_time_utc": "2026-09-06T10:00:00Z",
        }
    )
    pb_id = add_manual(
        {
            "direction": "credit",
            "amount_paise": 20_000,
            "counterparty": "TEST FRIEND A",
            "txn_time_utc": "2026-09-07T10:00:00Z",
        }
    )
    ign_id = add_manual(
        {
            "direction": "credit",
            "amount_paise": 90_000,
            "counterparty": "TEST OWN MOVE",
            "txn_time_utc": "2026-09-08T10:00:00Z",
        }
    )

    for tid, ans in ((inc_id, "income"), (pb_id, "paid_back"), (ign_id, "not_paid_back")):
        r = client.put(
            f"/api/v1/transactions/{tid}/payback",
            headers=bearer(token()) | {"Idempotency-Key": str(uuid.uuid4())},
            json={"answer": ans},
        )
        assert r.status_code == 200, r.text

    with sessionmaker(db_engine)() as s:
        owner_a = s.scalar(select(Transaction.owner_id).where(Transaction.id == inc_id))
        recompute(s, owner_a, trigger="manual")

    an = fetch(client, "2026-09", "2026-09").json()
    m = an["months"][0]
    assert m["spent_paise"] == 100_000
    assert m["paid_back_paise"] == 20_000
    assert m["net_paise"] == 80_000
    assert m["income_paise"] == 350_000

    summary = get(client, "/api/v1/summary", month="2026-09").json()
    assert summary["spent_paise"] == 100_000
    assert summary["paid_back_paise"] == 20_000
    assert summary["net_paise"] == 80_000
    assert summary["income_paise"] == 350_000
