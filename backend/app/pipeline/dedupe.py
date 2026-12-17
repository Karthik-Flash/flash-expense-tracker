"""Dedupe rules as pure functions (3-tier dedup: D-046, UpgradePhase 1).

- Raw level (legacy SMS backup / /ingest/sms): content_hash of sender core, body and
  received_at (epoch ms).
- Tier 1 (Transaction level, bank-agnostic canonical UTR): for any globally unique payment
  reference (12-digit UPI/IMPS RRN or 16-22 char NEFT/RTGS UTR, never mandate IDs or short
  card auth codes), key is ("utr", direction, amount_paise, utr_norm). Keeping `direction`
  keeps self-transfer legs and same-account reversals separate for Reconcile while merging
  SMS + push notification alerts for the same payment even when bank codes differ.
- Tier 2 (Event-scoped key for ref-less transactions): structured on-device events use
  ("evt", source, client_event_hash), eliminating same-minute ₹50 false merges.
- Tier 3 (±2 h / same IST calendar day for date-only SMS cross-source notification <-> SMS
  upgrade window): handled in store.py when exactly one compatible opposite-source
  transaction exists; >1 records DuplicateCandidate.
"""

import hashlib
import re
import unicodedata
from collections.abc import Iterable
from datetime import UTC, datetime, timedelta
from typing import Protocol

from app.engine import ParsedMessage
from app.engine.merchant import normalise_merchant
from app.engine.merchant import parts as merchant_parts
from app.engine.parsers.generic import HINT as GENERIC

SEP = "\x1f"  # unit separator: cannot occur in sender IDs, never ambiguous
EPOCH = datetime(1970, 1, 1, tzinfo=UTC)
CANDIDATE_WINDOW = timedelta(minutes=10)
CROSS_SOURCE_TIGHT_WINDOW = timedelta(minutes=2)
CROSS_SOURCE_EXACT_GAP = timedelta(seconds=10)
CROSS_SOURCE_MIN_SEPARATION = timedelta(seconds=45)
CROSS_SOURCE_WINDOW = timedelta(hours=2)
CANDIDATE_RULE = "same_amount_10min"
CROSS_SOURCE_CANDIDATE_RULE = "cross_source_2h"
# Engine hint: the reference identifies a mandate, not one payment (it repeats
# every month), so it must not merge charges.
MANDATE_REFERENCE = "mandate_reference"

_REF12 = re.compile(r"(?<!\d)\d{12}(?!\d)")
_NEFT_UTR = re.compile(r"^[A-Za-z0-9]{16,22}$")
_TOKEN = re.compile(r"[a-z0-9]{3,}")
_PAYEE_STOP = frozenset({"bank", "upi", "imps", "neft", "india", "pvt", "ltd", "the", "and"})


def _sha(*parts: object) -> str:
    return hashlib.sha256(SEP.join(str(p) for p in parts).encode("utf-8")).hexdigest()


def epoch_ms(moment: datetime) -> int:
    """Exact integer milliseconds since 1970 (UTC). Rejects naive datetimes."""
    if moment.tzinfo is None:
        raise ValueError("naive datetime: times must be timezone-aware")
    return (moment - EPOCH) // timedelta(milliseconds=1)


def content_hash(sender_core: str, body: str, received_at: datetime) -> str:
    return _sha(sender_core, body, epoch_ms(received_at))


# Whitespace as Python's str.isspace() knows it, written out so the phone's copy of this rule
# (Wire.kt) is the same character for character (5B-2, D-139; tests/fixtures/body_normalise.json).
WHITESPACE = " \t\n\r\x0b\x0c\x1c\x1d\x1e\x1f\x85\xa0                　"
_RUNS = re.compile(f"[{re.escape(WHITESPACE)}]+")


def normal_body(body: str) -> str:
    """A body for comparing two copies of one SMS (the inbox row and the live broadcast): NFC,
    every run of whitespace one space, no space at the ends. Never what is stored or hashed."""
    return _RUNS.sub(" ", unicodedata.normalize("NFC", body)).strip(" ")


def canonical_utr(reference: str | None, hints: Iterable[str] = ()) -> str | None:
    """Globally unique canonical payment ref: 12-digit UPI/IMPS RRN or 16-22 char NEFT/RTGS UTR.
    Returns None for mandate IDs and short bank/card auth codes."""
    if not reference or MANDATE_REFERENCE in hints:
        return None
    trimmed = reference.strip()
    found12 = _REF12.findall(trimmed)
    if len(found12) == 1:
        return found12[0]
    if _NEFT_UTR.fullmatch(trimmed) and sum(c.isdigit() for c in trimmed) >= 6:
        return trimmed.upper()
    return None


def utr_key(direction: str, amount_paise: int, utr_norm: str) -> str:
    """Tier 1 bank-agnostic UTR key."""
    return _sha("utr", direction, amount_paise, utr_norm)


def legacy_ref_key(bank: str, direction: str, amount_paise: int, reference: str) -> str:
    """Pre-Phase-1 reference key (kept for backward-compatible matching against legacy rows)."""
    return _sha("ref", bank, direction, amount_paise, reference)


def event_key(parsed: ParsedMessage, source: str, client_event_hash: str) -> str | None:
    """Dedupe key for an on-device parsed structured event (Tier 1 UTR, else Tier 2 evt)."""
    if not parsed.is_money or not parsed.amount_paise or parsed.amount_paise <= 0:
        return None
    if utr := canonical_utr(parsed.reference, parsed.hints):
        return utr_key(parsed.direction, parsed.amount_paise, utr)
    return _sha("evt", source, client_event_hash)


def transaction_key(parsed: ParsedMessage, raw_hash: str) -> str | None:
    """Dedupe key for raw SMS / statement ingestion, or None when not money."""
    if not parsed.is_money or not parsed.amount_paise or parsed.amount_paise <= 0:
        return None
    if utr := canonical_utr(parsed.reference, parsed.hints):
        return utr_key(parsed.direction, parsed.amount_paise, utr)
    if parsed.reference and MANDATE_REFERENCE not in parsed.hints:
        return _sha("ref", parsed.bank, parsed.direction, parsed.amount_paise, parsed.reference)
    if GENERIC in parsed.hints and not parsed.time_inferred:
        minute = epoch_ms(parsed.txn_time_utc) // 60_000
        return _sha(
            "gen", parsed.bank, parsed.direction, parsed.amount_paise, parsed.account_last4, minute
        )
    return _sha("raw", raw_hash)


def payees_compatible(a: str | None, b: str | None) -> bool:
    """Tier 3 compatibility check for cross-source (SMS <-> notification) matching.

    Also allows a VPA-only counterparty (e.g. HDFC SMS `*0008@ybl`) to match a human/merchant
    name-only counterparty (e.g. GPay `TEST PERSON ALPHA`) unless they resolve to two different
    known brands.
    """
    a_clean, b_clean = (a or "").strip(), (b or "").strip()
    if not a_clean or not b_clean:
        return True
    ma = normalise_merchant(a_clean, "upi")
    mb = normalise_merchant(b_clean, "upi")
    if ma.brand_id and mb.brand_id:
        return ma.brand_id == mb.brand_id
    if ma.merchant_key and ma.merchant_key == mb.merchant_key:
        return True
    pa = merchant_parts(a_clean)
    pb = merchant_parts(b_clean)
    if pa and pb:
        a_vpa_only = bool(pa.vpa and not pa.tokens)
        b_vpa_only = bool(pb.vpa and not pb.tokens)
        a_name_only = bool(pa.tokens and not pa.vpa)
        b_name_only = bool(pb.tokens and not pb.vpa)
        if (a_vpa_only and b_name_only) or (b_vpa_only and a_name_only):
            return True
    ta = set(_TOKEN.findall(a_clean.casefold())) - _PAYEE_STOP
    tb = set(_TOKEN.findall(b_clean.casefold())) - _PAYEE_STOP
    return bool(ta and tb and (ta & tb))


def merge_counterparty(
    existing: str | None, incoming: str | None, *, incoming_is_sms: bool
) -> str | None:
    """Combine cross-source (SMS <-> notification) counterparty strings cleanly.

    When one side carries a human/merchant name and the other carries a masked/raw VPA
    (e.g. GPay `TEST PERSON ALPHA` + HDFC SMS `*0008@ybl`), preserves BOTH as
    `"<Name> <vpa>"` so `merchant.normalise_merchant()` renders the clean human display name
    while keeping `vpa:<vpa>` as `merchant_key` for `PartyText` rule matching (D-068, D-164).
    """
    a = (existing or "").strip()
    b = (incoming or "").strip()
    if not a:
        return b or None
    if not b:
        return a
    pa = merchant_parts(a)
    pb = merchant_parts(b)
    if pa and pb:
        if pa.vpa and not pa.tokens and pb.tokens and not pb.vpa:
            return f"{b} {pa.vpa}"
        if pb.vpa and not pb.tokens and pa.tokens and not pa.vpa:
            return f"{a} {pb.vpa}"
        if pa.vpa and pa.tokens and not (pb.vpa and pb.tokens):
            return a
        if pb.vpa and pb.tokens and not (pa.vpa and pa.tokens):
            return b
        if incoming_is_sms:
            # SMS wins unless SMS is masked/placeholder and notification has a clean name.
            if "*" in b and "*" not in a:
                return a
            return b
        # Notification arriving after SMS: enrich if SMS had masked text and notif is clean.
        if "*" in a and "*" not in b:
            return b
        return a
    return b if incoming_is_sms else a


class TxnLike(Protocol):
    owner_id: object
    bank: str
    account_last4: str | None
    direction: str
    amount_paise: int
    reference: str | None
    txn_time_utc: datetime
    hints: list[str]


def is_candidate(a: TxnLike, b: TxnLike) -> bool:
    """Same owner, bank, account, direction and amount within 10 minutes.

    Two references of the same kind rule a pair out: equal ones are one mandate (or
    one transaction already), different ones are two payments (D-069). A mandate ID
    and a payment reference are different kinds and rule nothing out (D-072).

    Different directions never match: a self-transfer is a debit and a credit
    for Reconcile to pair.
    """
    return (
        a.owner_id == b.owner_id
        and a.bank == b.bank
        and a.account_last4 == b.account_last4
        and a.direction == b.direction
        and a.amount_paise == b.amount_paise
        and abs(a.txn_time_utc - b.txn_time_utc) <= CANDIDATE_WINDOW
        and not (
            a.reference
            and b.reference
            and (MANDATE_REFERENCE in a.hints) == (MANDATE_REFERENCE in b.hints)
        )
    )
