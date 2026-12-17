"""Write one message or structured on-device event through the pipeline.

Every step for one item happens in the caller's transaction, so a commit always holds
complete rows: a crash loses only uncommitted items, and a re-run picks them up as new.
"""

import re
import uuid
from collections import Counter
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta

from sqlalchemy import exists, select
from sqlalchemy.orm import Session

from app.engine import ParsedMessage, Unknown, parse_message
from app.engine.parsers import PARSERS, generic, parser_version
from app.engine.reconcile import IST
from app.models import (
    DuplicateCandidate,
    IngestEvent,
    ParseResult,
    RawMessage,
    Transaction,
    TransactionSource,
)
from app.pipeline.dedupe import (
    CANDIDATE_RULE,
    CANDIDATE_WINDOW,
    CROSS_SOURCE_CANDIDATE_RULE,
    CROSS_SOURCE_EXACT_GAP,
    CROSS_SOURCE_MIN_SEPARATION,
    CROSS_SOURCE_TIGHT_WINDOW,
    CROSS_SOURCE_WINDOW,
    canonical_utr,
    content_hash,
    event_key,
    is_candidate,
    legacy_ref_key,
    merge_counterparty,
    normal_body,
    payees_compatible,
    transaction_key,
)

NO_PARSER = "none"  # parser_version for banks without a parser yet


@dataclass
class Counts:
    """Counts only: never bodies, names, amounts, references or account digits."""

    read: int = 0
    skipped: Counter = field(default_factory=Counter)
    raw_new: int = 0
    raw_duplicate: int = 0
    reparsed: int = 0
    parsed: int = 0
    unknown: Counter = field(default_factory=Counter)
    is_money: int = 0
    transactions: Counter = field(default_factory=Counter)  # new, merged, updated, ...
    candidates: int = 0
    # Ids of the transactions this run created (5B-2: the ingest answer, D-141). Not printed.
    new_ids: list = field(default_factory=list)

    def as_dict(self) -> dict:
        return {
            "read": self.read,
            "skipped": dict(sorted(self.skipped.items())),
            "raw": {"new": self.raw_new, "duplicate": self.raw_duplicate},
            "reparsed": self.reparsed,
            "parsed": self.parsed,
            "unknown": dict(sorted(self.unknown.items())),
            "is_money": self.is_money,
            "transactions": dict(sorted(self.transactions.items())),
            "candidates": self.candidates,
        }


def parser_versions() -> dict[str, str]:
    versions = {bank: p.version for bank, p in sorted(PARSERS.items())}
    return versions | {"other banks": generic.GENERIC_VERSION}


def current_version(bank: str | None) -> str:
    return parser_version(bank) or NO_PARSER


def parse_raw(raw: RawMessage) -> ParsedMessage | Unknown:
    return parse_message(raw.sender_raw, raw.body, raw.received_at)


def result_row(raw: RawMessage, result: ParsedMessage | Unknown, counts: Counts) -> ParseResult:
    """A current parse_results row for this result (not yet added to the session)."""
    if isinstance(result, Unknown):
        counts.unknown[result.reason] += 1
        return ParseResult(
            raw_message_id=raw.id,
            parser_version=current_version(result.bank),
            status="unknown",
            unknown_reason=result.reason,
            unknown_detail=result.detail,
            is_current=True,
            bank=result.bank,
            hints=[],
        )
    counts.parsed += 1
    counts.is_money += result.is_money
    return ParseResult(
        raw_message_id=raw.id,
        parser_version=result.parser_version,
        status="parsed",
        is_current=True,
        **_fields(result),
    )


def _fields(p: ParsedMessage) -> dict:
    return {
        "bank": p.bank,
        "template_id": p.template_id,
        "type": p.type,
        "direction": p.direction,
        "amount_paise": p.amount_paise,
        "currency": p.currency,
        "account_last4": p.account_last4,
        "channel": p.channel,
        "counterparty_raw": p.counterparty_raw,
        "reference": p.reference,
        "balance_paise": p.balance_paise,
        "txn_time_utc": p.txn_time_utc,
        "time_inferred": p.time_inferred,
        "hints": list(p.hints),
    }


def txn_fields(p: ParsedMessage) -> dict:
    fields = _fields(p)
    del fields["template_id"]
    fields["utr_norm"] = canonical_utr(p.reference, p.hints)
    return fields


def ingest(
    session: Session,
    owner_id: uuid.UUID,
    batch_id: int | None,
    source: str,
    sender_raw: str,
    sender_core: str,
    body: str,
    received_at: datetime,
    counts: Counts,
    origin: str | None = None,
) -> None:
    """Raw insert (skip if duplicate) -> parse -> parse result -> transaction -> candidates.

    `origin`: for a phone upload, "inbox" or "live" (D-139); stored on the raw message."""
    raw_hash = content_hash(sender_core, body, received_at)
    exists = select(RawMessage.id).where(
        RawMessage.owner_id == owner_id, RawMessage.content_hash == raw_hash
    )
    if session.scalar(exists) is not None:
        counts.raw_duplicate += 1
        return
    if source in TWIN_SOURCES and twin(session, owner_id, sender_core, body, received_at, origin):
        counts.raw_duplicate += 1  # the other copy of this SMS is stored (D-139)
        return
    if source in TWIN_SOURCES and emoji_twin(session, owner_id, sender_core, body, received_at):
        counts.raw_duplicate += 1  # the same SMS with its emoji written another way (D-150)
        return
    raw = RawMessage(
        owner_id=owner_id,
        source=source,
        sender_raw=sender_raw,
        sender_core=sender_core,
        body=body,
        received_at=received_at,
        content_hash=raw_hash,
        first_batch_id=batch_id,
        origin=origin,
    )
    session.add(raw)
    session.flush()
    counts.raw_new += 1
    result = parse_raw(raw)
    row = result_row(raw, result, counts)
    session.add(row)
    session.flush()
    if isinstance(result, ParsedMessage):
        link_new(session, owner_id, raw, row, result, counts)


TWIN_SOURCES = ("sms_backup", "live_sms")  # SMS: a phone's two ways in, and a laptop export
TWIN_WINDOW = timedelta(minutes=10)


def twin(
    session: Session,
    owner_id: uuid.UUID,
    core: str,
    body: str,
    received_at: datetime,
    origin: str | None,
) -> bool:
    """The other copy of this SMS is already stored (5B-2, D-139)."""
    mine = origin or "inbox"
    rows = session.execute(
        select(RawMessage.body, RawMessage.origin).where(
            RawMessage.owner_id == owner_id,
            RawMessage.sender_core == core,
            RawMessage.source.in_(TWIN_SOURCES),
            RawMessage.received_at.between(received_at - TWIN_WINDOW, received_at + TWIN_WINDOW),
        )
    ).all()
    want = normal_body(body)
    ways = [(o or "inbox") == mine for b, o in rows if normal_body(b) == want]
    same = sum(ways)
    return len(ways) - same > same


_ASTRAL = re.compile("[\U00010000-\U0010ffff]")


def folded(body: str) -> str:
    """normal_body() with each character outside the basic plane (an emoji) as two U+FFFD,
    the way SMS Backup & Restore writes one."""
    return _ASTRAL.sub("\ufffd\ufffd", normal_body(body))


def emoji_twin(
    session: Session, owner_id: uuid.UUID, core: str, body: str, received_at: datetime
) -> bool:
    """Open item 5c (D-150): a laptop export writes an emoji as two U+FFFD, the phone sends
    the emoji, so one SMS got two hashes."""
    if "\ufffd" not in body and not _ASTRAL.search(body):
        return False
    rows = session.scalars(
        select(RawMessage.body).where(
            RawMessage.owner_id == owner_id,
            RawMessage.sender_core == core,
            RawMessage.source.in_(TWIN_SOURCES),
            RawMessage.received_at == received_at,
        )
    )
    want = folded(body)
    return any(b != body and folded(b) == want for b in rows)


def find_by_key(session: Session, owner_id: uuid.UUID, key: str) -> Transaction | None:
    return session.scalar(
        select(Transaction).where(Transaction.owner_id == owner_id, Transaction.dedupe_key == key)
    )


def link_new(
    session: Session,
    owner_id: uuid.UUID,
    raw: RawMessage,
    row: ParseResult,
    parsed: ParsedMessage,
    counts: Counts,
) -> None:
    """Link a raw message with no transaction yet: merge on the key, or create one."""
    key = transaction_key(parsed, raw.content_hash)
    if key is None:
        if parsed.is_money:
            counts.transactions["zero_amount"] += 1
        return
    txn = find_by_key(session, owner_id, key) or statement_twin(session, owner_id, parsed, raw)
    if txn is not None:
        txn.status = "active"  # a superseded transaction with a live source is live again
        if STATEMENT in (txn.hints or ()) and raw.source != "statement":
            # The SMS for a row first read from the statement (D-120): its own words win.
            for name, value in txn_fields(parsed).items():
                setattr(txn, name, value)
            counts.transactions["statement_row_replaced"] += 1
        counts.transactions["merged"] += 1
    else:
        txn = Transaction(owner_id=owner_id, dedupe_key=key, status="active", **txn_fields(parsed))
        session.add(txn)
        session.flush()
        counts.transactions["new"] += 1
        counts.new_ids.append(txn.id)
        counts.candidates += record_candidates(session, txn)
    session.add(
        TransactionSource(transaction_id=txn.id, raw_message_id=raw.id, parse_result_id=row.id)
    )
    session.flush()


STATEMENT = "statement"  # the hint of a transaction read from the bank statement (D-120)


def statement_twin(
    session: Session, owner_id: uuid.UUID, parsed: ParsedMessage, raw: RawMessage
) -> Transaction | None:
    """An SMS with no key match: the one active statement transaction of the same bank,
    direction and amount within a day, if exactly one (D-120)."""
    if raw.source == STATEMENT or not parsed.is_money or parsed.txn_time_utc is None:
        return None
    near = [
        t
        for t in session.scalars(
            select(Transaction).where(
                Transaction.owner_id == owner_id,
                Transaction.status == "active",
                Transaction.bank == parsed.bank,
                Transaction.direction == parsed.direction,
                Transaction.amount_paise == parsed.amount_paise,
            )
        )
        if STATEMENT in (t.hints or ())
        and abs(t.txn_time_utc - parsed.txn_time_utc) <= timedelta(days=1)
    ]
    return near[0] if len(near) == 1 else None


# --- UpgradePhase 1: structured on-device ingestion & 3-tier deduplication -----------------


def _only_notification_sources(session: Session, txn_id: int) -> bool:
    sources = set(
        session.scalars(select(IngestEvent.source).where(IngestEvent.transaction_id == txn_id))
    )
    return bool(sources) and sources == {"notification"}


NOTIF_AFTER_SMS_MAX = timedelta(minutes=5)


def _cross_source_matches(
    session: Session,
    owner_id: uuid.UUID,
    parsed: ParsedMessage,
    utr: str | None,
    source: str,
    received_at: datetime | None = None,
) -> list[Transaction]:
    """Tier 3 two-stage cross-source matcher (`notification` <-> `sms`, never same-source; D-171).

    Stage 1 (Tight real-time / explicit-time match, ±2 min):
      Compares each side's real clock anchor (`txn_time_utc` when explicit, else `received_at` for
      date-only SMS). Never lets a transaction absorb two notifications or two SMS events.
      - Exactly 1 unlinked opposite-source match in ±2 min -> returns `[match]` (auto-upgrades).
      - >1 match in ±2 min where closest is <=10 s and separated from runner-up by >=45 s, OR
        all tight matches are symmetric simultaneous twins (<=10 s apart, same app & payee) ->
        returns `[closest]`.
      - Otherwise returns all tight matches (>1) so callers create safe `DuplicateCandidate` rows.

    Stage 2 (Delayed SMS fallback ONLY, ±2 h or same IST calendar day when `time_inferred`, D-171):
      Asymmetric by design: a delayed `sms` may match an earlier `notification`
      (`sms_received >= notif_received - 5 min`), NEVER the reverse. A live `notification` arriving
      >5 min after an older `sms` cannot retroactively attach to that older `sms`.
    """
    if source not in ("sms", "notification") or parsed.txn_time_utc is None:
        return []
    opposite = "notification" if source == "sms" else "sms"
    incoming_received = received_at.astimezone(UTC) if received_at is not None else None
    anchor = (
        parsed.txn_time_utc
        if (not parsed.time_inferred or incoming_received is None)
        else incoming_received
    )
    parsed_ist = parsed.txn_time_utc.astimezone(IST)
    day_start = datetime(parsed_ist.year, parsed_ist.month, parsed_ist.day, tzinfo=IST).astimezone(
        UTC
    )
    day_end = day_start + timedelta(days=1) - timedelta(microseconds=1)
    lo = min(parsed.txn_time_utc - CROSS_SOURCE_WINDOW, anchor - CROSS_SOURCE_WINDOW, day_start)
    hi = max(parsed.txn_time_utc + CROSS_SOURCE_WINDOW, anchor + CROSS_SOURCE_WINDOW, day_end)
    nearby = session.scalars(
        select(Transaction).where(
            Transaction.owner_id == owner_id,
            Transaction.status == "active",
            Transaction.direction == parsed.direction,
            Transaction.amount_paise == parsed.amount_paise,
            Transaction.txn_time_utc.between(lo, hi),
        )
    ).all()

    eligible: list[tuple[Transaction, datetime, datetime | None]] = []
    for t in nearby:
        within_window = abs(t.txn_time_utc - parsed.txn_time_utc) <= CROSS_SOURCE_WINDOW
        same_ist_day = (parsed.time_inferred or t.time_inferred) and (
            t.txn_time_utc.astimezone(IST).date() == parsed_ist.date()
        )
        if not (within_window or same_ist_day):
            continue
        if utr and t.utr_norm and utr != t.utr_norm:
            continue
        if not payees_compatible(t.counterparty_raw, parsed.counterparty_raw):
            continue
        ev_rows = session.execute(
            select(IngestEvent.source, IngestEvent.received_at).where(
                IngestEvent.transaction_id == t.id
            )
        ).all()
        linked_sources = {src for src, _ in ev_rows}
        if opposite not in linked_sources or source in linked_sources:
            continue
        opp_times = [rec.astimezone(UTC) for src, rec in ev_rows if src == opposite and rec]
        opp_received = min(opp_times) if opp_times else None
        # Live notifications are real-time: never attach to an older SMS received >5 min earlier.
        if (
            source == "notification"
            and incoming_received is not None
            and opp_received is not None
            and (incoming_received - opp_received) > NOTIF_AFTER_SMS_MAX
        ):
            continue
        t_anchor = t.txn_time_utc if (not t.time_inferred or opp_received is None) else opp_received
        eligible.append((t, t_anchor, opp_received))

    if not eligible:
        return []

    # Stage 1: tight real-time / explicit-time match (±2 min around real clock anchors).
    tight = sorted(
        ((t, ta) for t, ta, _ in eligible if abs(ta - anchor) <= CROSS_SOURCE_TIGHT_WINDOW),
        key=lambda pair: abs(pair[1] - anchor),
    )
    if len(tight) == 1:
        return [tight[0][0]]
    if len(tight) > 1:
        best_gap = abs(tight[0][1] - anchor)
        second_gap = abs(tight[1][1] - anchor)
        tight_txns = [t for t, _ in tight]
        if (
            best_gap <= CROSS_SOURCE_EXACT_GAP
            and (second_gap - best_gap) >= CROSS_SOURCE_MIN_SEPARATION
        ):
            return [tight_txns[0]]
        if _same_simultaneous_twins(tight_txns):
            return [tight_txns[0]]
        return tight_txns

    # Stage 2 (D-171): delayed SMS -> earlier notification ONLY (never notification -> older SMS).
    if source != "sms":
        return []
    delayed = [
        t
        for t, ta, opp_rec in eligible
        if (
            incoming_received is None
            or opp_rec is None
            or incoming_received >= opp_rec - NOTIF_AFTER_SMS_MAX
        )
        and (
            parsed.time_inferred or abs(t.txn_time_utc - parsed.txn_time_utc) <= CROSS_SOURCE_WINDOW
        )
    ]
    return delayed


def _same_simultaneous_twins(txns: list[Transaction]) -> bool:
    """True when >=2 unlinked tight matches are symmetric simultaneous twins from the same app
    and payee arriving within <=10s of each other (e.g. two ₹1 GPay credits 2s apart to SBI + HDFC).
    Pairing an incoming bank SMS with the closest twin enriches it cleanly and preserves the other
    twin as a separate transaction instead of inserting a 3rd unenriched row (D-170)."""
    if len(txns) < 2:
        return False
    times = [t.txn_time_utc for t in txns]
    if max(times) - min(times) > CROSS_SOURCE_EXACT_GAP:
        return False
    payees = {(t.counterparty_raw or "").strip().lower() for t in txns}
    banks = {t.bank for t in txns}
    return len(payees) == 1 and len(banks) == 1


def _upgrade_from_sms(
    session: Session, owner_id: uuid.UUID, txn: Transaction, parsed: ParsedMessage, key: str
) -> None:
    """SMS fields outrank notification fields when cross-source merging, while preserving
    a cleaner human/merchant name from the notification alongside SMS VPA metadata."""
    fields = txn_fields(parsed)
    for name in ("bank", "account_last4", "channel", "reference", "utr_norm", "balance_paise"):
        if fields.get(name) is not None:
            setattr(txn, name, fields[name])
    merged_payee = merge_counterparty(
        txn.counterparty_raw, fields.get("counterparty_raw"), incoming_is_sms=True
    )
    if merged_payee:
        txn.counterparty_raw = merged_payee
    if fields.get("txn_time_utc") and not parsed.time_inferred:
        txn.txn_time_utc = fields["txn_time_utc"]
        txn.time_inferred = False
    if txn.dedupe_key != key and find_by_key(session, owner_id, key) is None:
        txn.dedupe_key = key


def _enrich_from_notification(txn: Transaction, parsed: ParsedMessage) -> None:
    """When a push notification arrives after an SMS for the same transaction, enrich a
    masked/VPA-only counterparty with the notification's clean human/merchant name."""
    merged_payee = merge_counterparty(
        txn.counterparty_raw, parsed.counterparty_raw, incoming_is_sms=False
    )
    if merged_payee:
        txn.counterparty_raw = merged_payee


def _add_candidate(session: Session, id_a: int, id_b: int, rule: str) -> int:
    a, b = sorted((id_a, id_b))
    pair = select(DuplicateCandidate.id).where(
        DuplicateCandidate.txn_a == a, DuplicateCandidate.txn_b == b
    )
    if session.scalar(pair) is None:
        session.add(DuplicateCandidate(txn_a=a, txn_b=b, rule=rule, status="open"))
        return 1
    return 0


LEGACY_SMS_WINDOW = timedelta(minutes=10)


def _find_legacy_or_utr_match(
    session: Session,
    owner_id: uuid.UUID,
    parsed: ParsedMessage,
    utr: str | None,
    key: str,
    source: str,
) -> Transaction | None:
    """Legacy-safe match before inserting a structured event (P0 hotfix, D-169):
    (a) exact new `dedupe_key`,
    (b) canonical `utr_norm` + `direction` + `amount_paise` (catches all pre-Phase-1 `ref`-keyed
        rows regardless of old `dedupe_key` format, even if `utr_norm` was not yet backfilled),
    (c) legacy `sha256("ref", bank, direction, amount_paise, reference)` key,
    (d) for ref-less SMS (`source == "sms"` and `utr is None`): oldest active `raw_messages`-backed
        (`TransactionSource`) row for `(owner_id, bank, direction, amount_paise, account_last4)`
        within ±10 min (or same IST day when `time_inferred`) and compatible payee that has NOT
        yet been linked to an `IngestEvent(source="sms")` (1-to-1 mapping preserves repeated
        identical ₹1/₹50 payments!).
    """
    txn = find_by_key(session, owner_id, key)
    if txn is not None:
        return txn

    if utr is not None:
        by_utr = session.scalar(
            select(Transaction)
            .where(
                Transaction.owner_id == owner_id,
                Transaction.status == "active",
                Transaction.direction == parsed.direction,
                Transaction.amount_paise == parsed.amount_paise,
                Transaction.utr_norm == utr,
            )
            .order_by(Transaction.id)
        )
        if by_utr is not None:
            return by_utr
        # Fallback for any pre-Phase-1 row whose utr_norm has not yet been backfilled.
        unfilled = session.scalars(
            select(Transaction)
            .where(
                Transaction.owner_id == owner_id,
                Transaction.status == "active",
                Transaction.direction == parsed.direction,
                Transaction.amount_paise == parsed.amount_paise,
                Transaction.utr_norm.is_(None),
                Transaction.reference.is_not(None),
            )
            .order_by(Transaction.id)
        ).all()
        for cand in unfilled:
            if canonical_utr(cand.reference, cand.hints or ()) == utr:
                cand.utr_norm = utr
                return cand

    if parsed.reference and "mandate_reference" not in (parsed.hints or ()):
        by_legacy = find_by_key(
            session,
            owner_id,
            legacy_ref_key(parsed.bank, parsed.direction, parsed.amount_paise, parsed.reference),
        )
        if by_legacy is not None:
            if utr and by_legacy.utr_norm is None:
                by_legacy.utr_norm = utr
            return by_legacy

    if source == "sms" and utr is None and parsed.txn_time_utc is not None:
        parsed_ist = parsed.txn_time_utc.astimezone(IST)
        day_start = datetime(
            parsed_ist.year, parsed_ist.month, parsed_ist.day, tzinfo=IST
        ).astimezone(UTC)
        day_end = day_start + timedelta(days=1) - timedelta(microseconds=1)
        lo = min(parsed.txn_time_utc - LEGACY_SMS_WINDOW, day_start)
        hi = max(parsed.txn_time_utc + LEGACY_SMS_WINDOW, day_end)
        legacy_rows = session.scalars(
            select(Transaction)
            .where(
                Transaction.owner_id == owner_id,
                Transaction.status == "active",
                Transaction.bank == parsed.bank,
                Transaction.direction == parsed.direction,
                Transaction.amount_paise == parsed.amount_paise,
                Transaction.utr_norm.is_(None),
                Transaction.txn_time_utc.between(lo, hi),
                exists(select(1).where(TransactionSource.transaction_id == Transaction.id)),
            )
            .order_by(Transaction.txn_time_utc, Transaction.id)
        ).all()
        for t in legacy_rows:
            if parsed.account_last4 and t.account_last4 and t.account_last4 != parsed.account_last4:
                continue
            within_10m = abs(t.txn_time_utc - parsed.txn_time_utc) <= LEGACY_SMS_WINDOW
            same_day = (parsed.time_inferred or t.time_inferred) and (
                t.txn_time_utc.astimezone(IST).date() == parsed_ist.date()
            )
            if not (within_10m or same_day):
                continue
            if not payees_compatible(t.counterparty_raw, parsed.counterparty_raw):
                continue
            has_sms_event = session.scalar(
                select(IngestEvent.id).where(
                    IngestEvent.transaction_id == t.id, IngestEvent.source == "sms"
                )
            )
            if has_sms_event is None:
                return t
    return None


def ingest_event(
    session: Session,
    owner_id: uuid.UUID,
    client_event_hash: str,
    source: str,
    origin: str | None,
    parsed: ParsedMessage,
    received_at: datetime,
    counts: Counts,
) -> tuple[str, int | None]:
    """Ingest one structured on-device parsed event (zero raw SMS body stored).

    Returns (status, transaction_id) where status is 'stored', 'merged', or 'duplicate'.
    """
    existing = session.scalar(
        select(IngestEvent).where(
            IngestEvent.owner_id == owner_id,
            IngestEvent.client_event_hash == client_event_hash,
        )
    )
    if existing is not None:
        counts.raw_duplicate += 1
        return "duplicate", existing.transaction_id

    key = event_key(parsed, source, client_event_hash)
    if key is None:
        counts.transactions["zero_amount"] += 1
        return "duplicate", None

    utr = canonical_utr(parsed.reference, parsed.hints)
    txn = _find_legacy_or_utr_match(session, owner_id, parsed, utr, key, source)
    cross_ambiguous: list[Transaction] = []

    if txn is not None:
        txn.status = "active"
        if source == "sms" and (
            _only_notification_sources(session, txn.id) or STATEMENT in (txn.hints or ())
        ):
            _upgrade_from_sms(session, owner_id, txn, parsed, key)
        elif source == "notification":
            _enrich_from_notification(txn, parsed)
        counts.transactions["merged"] += 1
        status = "merged"
    else:
        matches = _cross_source_matches(session, owner_id, parsed, utr, source, received_at)
        if len(matches) == 1:
            txn = matches[0]
            txn.status = "active"
            if source == "sms":
                _upgrade_from_sms(session, owner_id, txn, parsed, key)
            elif source == "notification":
                _enrich_from_notification(txn, parsed)
            counts.transactions["merged"] += 1
            status = "merged"
        else:
            cross_ambiguous = matches
            txn = Transaction(
                owner_id=owner_id, dedupe_key=key, status="active", **txn_fields(parsed)
            )
            session.add(txn)
            session.flush()
            counts.transactions["new"] += 1
            counts.new_ids.append(txn.id)
            counts.candidates += record_candidates(session, txn)
            for other in cross_ambiguous:
                counts.candidates += _add_candidate(
                    session, txn.id, other.id, CROSS_SOURCE_CANDIDATE_RULE
                )
            status = "stored"

    ev = IngestEvent(
        owner_id=owner_id,
        client_event_hash=client_event_hash,
        source=source,
        origin=origin,
        parser_version=parsed.parser_version,
        received_at=received_at,
        transaction_id=txn.id,
    )
    session.add(ev)
    session.flush()
    counts.raw_new += 1
    return status, txn.id


def record_candidates(session: Session, txn: Transaction) -> int:
    """Add duplicate_candidates rows for txn (never merges). Returns how many were new."""
    nearby = session.scalars(
        select(Transaction).where(
            Transaction.owner_id == txn.owner_id,
            Transaction.bank == txn.bank,
            Transaction.direction == txn.direction,
            Transaction.amount_paise == txn.amount_paise,
            Transaction.status == "active",
            Transaction.id != txn.id,
            Transaction.txn_time_utc.between(
                txn.txn_time_utc - CANDIDATE_WINDOW, txn.txn_time_utc + CANDIDATE_WINDOW
            ),
        )
    )
    added = 0
    for other in nearby:
        if not is_candidate(txn, other):
            continue
        added += _add_candidate(session, txn.id, other.id, CANDIDATE_RULE)
    session.flush()
    return added
