"""Reconcile: exactly one role for every transaction, and the links between them.

Design: docs/design/phase-3-backbone.md (D-059 to D-067). derive() gives each
transaction a role, the rule code that decided it and its basis ("engine": the
transaction's own wording; "owner": the rule read owner data), plus the links:
pairs of transactions that are, or may be, one event. Pure: no database, clock,
network or randomness; the same input in any order gives the same output.

Roles from one transaction. The first match decides, every match is kept:
  OWNER_role          an owner role decision
  FD_channel          channel fd                                  fd_move
  FD_own_text         text of an own FD                           fd_move
  CB_hint             credit with hint card_bill_payment          card_bill_excluded
  CB_own_text         debit to an own credit card                 card_bill_excluded when that
                      card's purchases are tracked, else card_bill_counted
  ST_own_text         text of an own bank account or wallet       self_transfer
  RF_type             type refund                                 refund
  ST_masked           credit from a masked UPI ID that fits an own UPI ID    uncertain
  PT_self             any payment of an owner party of kind self ("It's me")  self_transfer
  PT_investment       any payment of an owner party of kind investment         investment
Only when none of these matched:
  SM_credit           a credit read from the bank statement (hint statement): never lowers
                      Net until the owner decides that transaction             uncertain
  SM_ask              a statement debit to the owner's own name or an investment (hint
                      statement_ask): not spending until the owner answers     uncertain
  CR_income_party     credit from an owner party marked as income           income
  CR_person_party     credit from an owner party of kind person             payback
                      (a party of kind unsure gives no opinion: the rules below apply)
  CR_person_signal    credit, engine says person on a strong signal, and the owner paid
                      that person (same party, else same merchant key; 1.7.1: or the one
                      payee whose full UPI ID fits the credit's masked one) at most 90 days
                      before (reconcile-1.7.0)                              payback
  CR_no_debit         the same, with no such payment: a person who never got money from
                      the owner is no payback guess (pocket money, a gift, a sale)  uncertain
  CR_name_only, CR_business, CR_unsure, CR_no_text, CR_own_account          uncertain
  DB_no_counterparty  debit with no payee text (not an ATM)                 spend
  DB_spend            any other debit                                       spend

Links (kind: rule). A rule links a pair only when each side has exactly one
compatible partner for that rule; otherwise every pair is a candidate. A
candidate changes no role and no total.
  duplicate: DUP_autopay_card   AutoPay success + card spend, same bank, card and amount.
                                Unique inside 10 minutes: linked. Up to 24 hours: candidate
             DUP_same_amount    same bank, account, direction and amount inside 10 minutes,
                                not two different references: always a candidate
             DUP_legacy         a pair recorded at import that no rule found: candidate
  self_transfer: ST_reference   debit on one own account, credit on another, same amount
                                and the same 12-digit UPI/IMPS reference, 24 hours. Unique:
                                linked (the shared reference proves it, D-115). Else candidate
                 ST_pair        debit on one own account, credit on another, same amount, no
                                shared reference. One leg names the other's account (owner
                                text), 24 hours, unique: linked. Else, within 30 minutes:
                                a candidate the owner answers ("Moved between your accounts?")
  refund: RF_same_amount        refund and an earlier purchase on the same card or account,
                                same amount, 30 days. Unique and same merchant: linked
          RF_partial            larger purchase, same merchant: always a candidate
  fd: FD_pair                   an unexplained credit equal to an FD closure, same bank,
                                3 days: always a candidate
  any kind: OWNER_link          the owner said "same". "different" removes a pair for good

In a linked duplicate group the earliest transaction keeps its role; the others
get role duplicate. A guess never lowers Net: an unexplained debit is spend, an
unexplained credit is uncertain. Error messages never hold a value from the data.
"""

import re
from collections import Counter, defaultdict
from collections.abc import Callable, Iterable, Iterator, Mapping
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta, timezone

from app.engine.merchant import MERCHANT_VERSION, Merchant, channel_for, normalise_merchant, parts

RECONCILE_VERSION = "reconcile-1.8.0"
VERSIONS = {"merchant": MERCHANT_VERSION, "reconcile": RECONCILE_VERSION}

ROLES = (
    "spend",
    "card_bill_counted",
    "refund",
    "payback",
    "income",
    "self_transfer",
    "card_bill_excluded",
    "fd_move",
    "investment",
    "duplicate",
    "ignored",
    "uncertain",
)
DEBIT_ONLY = frozenset({"spend", "card_bill_counted"})
CREDIT_ONLY = frozenset({"refund", "payback", "income", "uncertain"})
# role -> (total, sign). Every other role is in no total.
COUNTED = {
    "spend": ("spent", 1),
    "card_bill_counted": ("spent", 1),
    "refund": ("spent", -1),
    "payback": ("paid_back", 1),
    "income": ("income", 1),
}
# Rule codes that can decide a role.
RULES = (
    "OWNER_role",
    "OWNER_link",
    "DUP_autopay_card",
    "ST_reference",
    "ST_pair",
    "FD_channel",
    "FD_own_text",
    "CB_hint",
    "CB_own_text",
    "ST_own_text",
    "RF_type",
    "ST_masked",
    "PT_self",
    "PT_investment",
    "SM_credit",
    "SM_ask",
    "CR_income_party",
    "CR_person_party",
    "CR_person_signal",
    "CR_no_debit",
    "CR_name_only",
    "CR_business",
    "CR_unsure",
    "CR_no_text",
    "CR_own_account",
    "CR_reversal_unmatched",
    "RF_same_utr",
    "RF_same_amount",
    "DB_no_counterparty",
    "DB_spend",
)
LINK_KINDS = ("duplicate", "self_transfer", "refund", "fd")
LINK_RULES = (
    "DUP_autopay_card",
    "DUP_same_amount",
    "DUP_legacy",
    "ST_reference",
    "ST_pair",
    "RF_same_utr",
    "RF_same_amount",
    "RF_partial",
    "FD_pair",
    "OWNER_link",
)
LINK_REASONS = (
    "unique_10min",  # DUP_autopay_card, linked
    "within_24h",  # DUP_autopay_card, more than 10 minutes apart
    "same_amount",  # DUP_same_amount
    "recorded_at_import",  # DUP_legacy
    "different_references",  # DUP_legacy, the two sides carry different references
    "same_reference",  # ST_reference, linked
    "names_partner_account",  # ST_pair, linked
    "no_own_text",  # ST_pair, neither leg names the other's account
    "same_utr_same_account",  # RF_same_utr, auto-reversal/refund on the same account
    "same_merchant",  # RF_same_amount, linked
    "different_merchant",  # RF_same_amount
    "partial",  # RF_partial
    "second_credit",  # FD_pair
    "several_partners",  # any rule that could link: a side has more than one partner
    "owner_same",  # an owner link decision
)
VERDICTS = ("same", "different")
ACCOUNT_KINDS = ("bank_account", "credit_card", "wallet", "fd")
PARTY_KINDS = ("person", "business", "unsure", "self", "investment")
CARD_CHANNELS = ("debit_card", "credit_card")
# Engine reason codes that are enough to call a credit a payback (D-061).
PAYBACK_SIGNALS = frozenset({"R5_honorific", "R5_mobile_vpa", "R5_consumer_vpa"})
# ... and only for a person the owner paid in the 90 days before (reconcile-1.7.0, D-134).
# The same window links a payback to the payment it pays back (credits.payback_links).
PAYBACK_WINDOW = timedelta(days=90)
# A card's purchases are tracked when one is in the data this long before the bill payment.
TRACKED_WINDOW = timedelta(days=60)
# Windows compare txn_time_utc; both ends count ("at most this far apart").
DUP_LINK_WINDOW = timedelta(minutes=10)
DUP_CANDIDATE_WINDOW = timedelta(hours=24)
TRANSFER_WINDOW = timedelta(hours=24)
# Two own accounts, same amount, no shared reference and no owner text: only this close is
# a transfer the owner is asked about (D-115).
TRANSFER_CANDIDATE_WINDOW = timedelta(minutes=30)
# Channels whose last 4 is a bank account (not a card): money can arrive there.
ACCOUNT_CHANNELS = frozenset({"upi", "netbanking", "neft", "imps", "nach", "emi", "cash"})
# Banks whose every money template with a last 4 is about a bank account, also without a
# channel ("Your A/C X1234 has a credit…"): SBI has no card template (D-108, D-115).
ACCOUNT_ONLY_BANKS = frozenset({"SBI"})
_REF12 = re.compile(r"(?<!\d)\d{12}(?!\d)")
FD_WINDOW = timedelta(days=3)
REFUND_WINDOW = timedelta(days=30)

Match = tuple[str, str, str]  # role, rule code, basis
Pair = tuple[int, int]  # two transaction ids, lower first


@dataclass(frozen=True)
class Txn:
    """The fields of one active transaction that Reconcile reads."""

    id: int
    bank: str
    type: str  # debit, credit or refund
    direction: str  # debit or credit
    amount_paise: int
    account_last4: str | None
    channel: str | None
    counterparty_raw: str | None
    txn_time_utc: datetime
    hints: tuple[str, ...] = ()
    reference: str | None = None

    def __post_init__(self) -> None:
        if type(self.amount_paise) is not int:
            raise ValueError("amount must be an integer number of paise")
        if self.direction not in ("debit", "credit"):
            raise ValueError("direction must be debit or credit")
        if self.txn_time_utc.tzinfo is None:
            raise ValueError("transaction time must carry a time zone")


@dataclass(frozen=True)
class OwnAccount:
    """One of the owner's accounts: its last 4 digits and the texts it shows up as."""

    kind: str  # bank_account, credit_card, wallet or fd
    bank: str | None = None
    last4: tuple[str, ...] = ()
    texts: tuple[str, ...] = ()

    def __post_init__(self) -> None:
        if self.kind not in ACCOUNT_KINDS:
            raise ValueError("own account: kind is not one of " + ", ".join(ACCOUNT_KINDS))


@dataclass(frozen=True)
class Party:
    """A person or business the owner named, by the texts it shows up as."""

    # person, business; unsure: the owner named or joined it, no role answer; self: "It's
    # me" (D-117); investment: a broker or fund (D-118)
    kind: str
    income: bool = False  # an income source: pocket money, stipend, salary
    texts: tuple[str, ...] = ()
    category: str | None = None  # the owner's default category for this party (a slug)
    category_rule_since_utc: datetime | None = None  # None: all history; else >= this UTC time

    def __post_init__(self) -> None:
        if self.kind not in PARTY_KINDS:
            raise ValueError("party: kind is not one of " + ", ".join(PARTY_KINDS))


@dataclass(frozen=True)
class OwnerData:
    """What the owner told the app. Empty is valid. Never written by the engine."""

    accounts: tuple[OwnAccount, ...] = ()
    parties: tuple[Party, ...] = ()
    roles: Mapping[int, str] = field(default_factory=dict)  # transaction id -> role decision
    # (kind, lower id, higher id) -> "same" or "different"
    links: Mapping[tuple[str, int, int], str] = field(default_factory=dict)
    categories: Mapping[int, str] = field(default_factory=dict)  # transaction id -> slug


@dataclass(frozen=True)
class Derived:
    transaction_id: int
    role: str
    rule: str  # the rule code that decided the role
    basis: str  # engine or owner
    reasons: tuple[str, ...]  # every rule code that matched, deciding rule first
    duplicate_of: int | None = None  # the primary of its group, only for role duplicate
    # The owner entry whose text this transaction matches, as a position in
    # OwnerData.accounts or OwnerData.parties. Set whatever rule decided the role.
    own_account: int | None = None
    party: int | None = None


@dataclass(frozen=True)
class Link:
    """Two transactions that are (linked) or may be (candidate) one event."""

    kind: str  # duplicate, self_transfer, refund or fd
    txn_a: int  # the lower id
    txn_b: int
    status: str  # linked or candidate
    rule: str
    reason: str
    decided_by: str  # engine or owner


@dataclass(frozen=True)
class Result:
    roles: dict[int, Derived]  # one per transaction, ordered by id
    links: tuple[Link, ...]  # ordered by kind and ids
    merchants: dict[int, Merchant] = field(default_factory=dict)  # the engine's merchant


@dataclass(frozen=True)
class Totals:
    spent_paise: int = 0
    paid_back_paise: int = 0  # owner-confirmed paybacks only (D-076)
    income_paise: int = 0
    to_confirm_paise: int = 0  # paybacks the engine guessed: shown, never subtracted
    # Money the owner confirmed as invested (role investment, debits; D-136). Outside Spent
    # unless the owner's setting counts investments in Spent.
    invested_paise: int = 0

    @property
    def net_paise(self) -> int:
        return self.spent_paise - self.paid_back_paise


@dataclass
class _Run:
    """Working state of one derive() call."""

    by_id: dict[int, Txn]
    merchants: dict[int, Merchant]
    matches: dict[int, list[Match]]  # deciding match first
    same: dict[str, set[Pair]]  # owner link decisions, by kind
    different: dict[str, set[Pair]]
    fixed: frozenset[int]  # transactions whose role the owner decided
    links: dict[tuple[str, int, int], Link] = field(default_factory=dict)
    duplicate_of: dict[int, int] = field(default_factory=dict)

    def role(self, i: int) -> str:
        return self.matches[i][0][0]

    def unexplained(self, i: int) -> bool:
        """The role is the engine's default guess, so a link may still explain it."""
        _, rule, basis = self.matches[i][0]
        return rule == "ST_masked" or (basis == "engine" and rule.startswith(("CR_", "DB_", "SM_")))

    def put(self, i: int, match: Match) -> None:
        """A link sets a role, unless the owner decided that transaction's role."""
        if i not in self.fixed and self.matches[i][0] != match:
            self.matches[i].insert(0, match)

    def linked(self, kind: str) -> list[Link]:
        return [x for x in self.links.values() if x.kind == kind and x.status == "linked"]


def derive(
    txns: Iterable[Txn], owner: OwnerData | None = None, legacy_pairs: Iterable[Pair] = ()
) -> Result:
    """Roles and links. `legacy_pairs`: the pairs recorded in duplicate_candidates at import."""
    owner = owner or OwnerData()
    rows = sorted(txns, key=lambda t: t.id)
    by_id = {t.id: t for t in rows}
    if len(by_id) != len(rows):
        raise ValueError("two transactions share one id")
    entries: list[OwnAccount | Party] = [*owner.accounts, *owner.parties]
    index = _text_index(entries)
    own_upi = [v for a in owner.accounts for text in a.texts if (v := _vpa(text)) and "*" not in v]
    card_spends = [t for t in rows if t.direction == "debit" and t.channel == "credit_card"]

    same, different = _link_decisions(owner, by_id)
    run = _Run(by_id, {}, {}, same, different, frozenset(i for i in owner.roles if i in by_id))
    points_at: dict[int, int] = {}  # transaction -> the own account its text names
    matched: dict[int, int] = {}  # transaction -> position in entries of its owner text
    for t in rows:
        merchant = normalise_merchant(t.counterparty_raw, channel_for(t.channel, t.hints))
        position = index.get(merchant.merchant_key or "")
        if position is not None:
            matched[t.id] = position
        if position is not None and isinstance(entries[position], OwnAccount):
            points_at[t.id] = position
        run.merchants[t.id] = merchant
    # Who each transaction is with: one party (a joined person, D-096), else one merchant key.
    who = {
        t.id: ("party", matched[t.id])
        if t.id in matched and isinstance(entries[matched[t.id]], Party)
        else ("key", run.merchants[t.id].merchant_key) if run.merchants[t.id].merchant_key
        else None
        for t in rows
    }  # fmt: skip
    paid: dict[tuple, list[datetime]] = defaultdict(list)  # a person -> times the owner paid
    payees: list[tuple[tuple, datetime, str]] = []  # (person, time, UPI ID) of each payment
    for t in rows:
        if t.direction == "debit" and who[t.id] is not None:
            paid[who[t.id]].append(t.txn_time_utc)
            if vpa := _vpa(t.counterparty_raw):
                payees.append((who[t.id], t.txn_time_utc, vpa))
    for t in rows:
        position = matched.get(t.id)
        own = None if position is None else entries[position]
        paid_before = any(
            when <= t.txn_time_utc <= when + PAYBACK_WINDOW for when in paid.get(who[t.id], ())
        ) or (t.direction == "credit" and _masked_payee(t, payees) is not None)
        run.matches[t.id] = list(_own_evidence(t, own, own_upi, card_spends)) or [
            _default(t, run.merchants[t.id], own, paid_before)
        ]
        if t.id in run.fixed:
            _check_decision(t, owner.roles[t.id])
            run.matches[t.id].insert(0, (owner.roles[t.id], "OWNER_role", "owner"))

    _duplicates(run, rows, legacy_pairs)
    _transfers(run, rows, owner.accounts, points_at)
    _fd_pairs(run, rows)
    _refunds(run, rows)

    roles = {}
    for t in rows:
        role, rule, basis = run.matches[t.id][0]
        reasons = tuple(dict.fromkeys(code for _, code, _ in run.matches[t.id]))
        primary = run.duplicate_of.get(t.id) if role == "duplicate" else None
        entry, accounts = matched.get(t.id), len(owner.accounts)
        roles[t.id] = Derived(
            t.id,
            role,
            rule,
            basis,
            reasons,
            primary,
            own_account=entry if entry is not None and entry < accounts else None,
            party=entry - accounts if entry is not None and entry >= accounts else None,
        )
    return Result(roles, tuple(run.links[key] for key in sorted(run.links)), run.merchants)


IST = timezone(timedelta(hours=5, minutes=30))  # fixed offset, no zoneinfo (D-002)
_MONTH = re.compile(r"(\d{4})-(\d{2})")


def ist_month(month: str) -> tuple[datetime, datetime]:
    """ "YYYY-MM" -> (start, end) in UTC of that IST calendar month, for totals()."""
    m = _MONTH.fullmatch(month)
    if not m or not 1 <= int(m.group(2)) <= 12:
        raise ValueError("month must look like 2026-01")
    year, number = int(m.group(1)), int(m.group(2))
    start = datetime(year, number, 1, tzinfo=IST)
    end = datetime(year + number // 12, number % 12 + 1, 1, tzinfo=IST)
    return start.astimezone(UTC), end.astimezone(UTC)


def counted(role: str, direction: str, invest: bool = False) -> tuple[str, int] | None:
    """(total, sign) a role adds to, else None. `invest`: the owner's setting "Count
    investments in Spent" (D-136): an investment debit then counts in Spent too. A role is
    investment only by the owner's answer (PT_investment, OWNER_role), never a guess."""
    if invest and role == "investment" and direction == "debit":
        return "spent", 1
    return COUNTED.get(role)


def totals(
    txns: Iterable[Txn],
    roles: Mapping[int, Derived],
    start: datetime,
    end: datetime,
    invest: bool = False,
) -> Totals:
    """Spent, Paid back, Net and Income as sums over roles, for start <= txn_time_utc < end.

    Only an owner-confirmed payback lowers Net; one the engine guessed is To confirm.
    Invested holds the investment debits whatever `invest` says (see counted()).
    """
    sums = {"spent": 0, "paid_back": 0, "income": 0, "to_confirm": 0, "invested": 0}
    for t in txns:
        d = roles[t.id]
        if not start <= t.txn_time_utc < end:
            continue
        if d.role == "investment" and t.direction == "debit":
            sums["invested"] += t.amount_paise
        if found := counted(d.role, t.direction, invest):
            total, sign = found
            if total == "paid_back" and d.basis != "owner":
                total = "to_confirm"
            sums[total] += sign * t.amount_paise
    return Totals(
        sums["spent"], sums["paid_back"], sums["income"], sums["to_confirm"], sums["invested"]
    )


# --- owner data ---------------------------------------------------------------


def _text_index(entries: list[OwnAccount | Party]) -> dict[str, int]:
    """Merchant key of every owner text -> position of the account or party it belongs to."""
    index: dict[str, int] = {}
    for position, entry in enumerate(entries):
        for text in entry.texts:
            key = normalise_merchant(text, "other").merchant_key
            if key is None:
                raise ValueError("an owner text has no letters or digits")
            if index.setdefault(key, position) != position:
                raise ValueError("one owner text is listed in two places")
    return index


def _account_index(accounts: tuple[OwnAccount, ...]) -> dict[tuple[str | None, str], int]:
    """(bank, last 4) -> position of the own bank account or wallet it belongs to."""
    index: dict[tuple[str | None, str], int] = {}
    for position, account in enumerate(accounts):
        for last4 in account.last4 if account.kind in ("bank_account", "wallet") else ():
            if index.setdefault((account.bank, last4), position) != position:
                raise ValueError("one account number is listed under two own accounts")
    return index


def _link_decisions(
    owner: OwnerData, by_id: dict[int, Txn]
) -> tuple[dict[str, set[Pair]], dict[str, set[Pair]]]:
    """Owner link decisions by verdict and kind. One about a missing transaction is ignored."""
    same: dict[str, set[Pair]] = {kind: set() for kind in LINK_KINDS}
    different: dict[str, set[Pair]] = {kind: set() for kind in LINK_KINDS}
    for (kind, a, b), verdict in owner.links.items():
        if kind not in LINK_KINDS or verdict not in VERDICTS or not a < b:
            raise ValueError("owner link decision: unknown kind or verdict, or ids out of order")
        if a not in by_id or b not in by_id:
            continue
        if verdict == "same" and not _fits(kind, by_id[a], by_id[b]):
            raise ValueError("owner link decision: the pair does not fit the kind")
        (same if verdict == "same" else different)[kind].add((a, b))
    return same, different


def _fits(kind: str, a: Txn, b: Txn) -> bool:
    """The least a pair must satisfy before the owner can call it one event of this kind."""
    if kind == "duplicate":
        return (a.bank, a.direction, a.amount_paise) == (b.bank, b.direction, b.amount_paise)
    if kind == "fd":
        return a.amount_paise == b.amount_paise
    if a.direction == b.direction:
        return False
    debit, credit = (a, b) if a.direction == "debit" else (b, a)
    if kind == "self_transfer":
        return debit.amount_paise == credit.amount_paise
    return credit.amount_paise <= debit.amount_paise  # refund: never more than the purchase


def _check_decision(t: Txn, role: str) -> None:
    if role not in ROLES or role == "duplicate":  # a duplicate is decided as a link
        raise ValueError("owner role decision: not a role the owner can set")
    wrong_side = (role in DEBIT_ONLY and t.direction != "debit") or (
        role in CREDIT_ONLY and t.direction != "credit"
    )
    if wrong_side:
        raise ValueError("owner role decision: the role does not fit the direction")


# --- roles from one transaction -------------------------------------------------


def _vpa(text: str | None) -> str | None:
    p = parts(text)
    return p.vpa if p else None


def masked_fits(masked: str, full: str) -> bool:
    """A masked UPI ID ("*ahad@oksbi", as HDFC writes the sender of a credit) fits a full one
    ("rahad@oksbi", as a payment names the payee): the same handle, and the full local part
    ends with the visible end of the masked one. A mask with nothing visible fits nothing
    (reconcile-1.7.1, D-145)."""
    m_local, _, m_handle = masked.casefold().partition("@")
    f_local, _, f_handle = full.casefold().partition("@")
    visible = m_local.rpartition("*")[2]
    return (
        "*" in m_local
        and "*" not in f_local
        and bool(visible)
        and m_handle == f_handle
        and f_local.endswith(visible)
    )


def _masked_payee(t: Txn, payees: list[tuple[tuple, datetime, str]]) -> tuple | None:
    """The one person the owner paid in the PAYBACK_WINDOW before this credit whose UPI ID
    fits the credit's masked one; None when there is no such person, or more than one."""
    vpa = _vpa(t.counterparty_raw)
    if not vpa or "*" not in vpa:
        return None
    found = {
        person
        for person, when, full in payees
        if when <= t.txn_time_utc <= when + PAYBACK_WINDOW and masked_fits(vpa, full)
    }
    return found.pop() if len(found) == 1 else None


def _fits_own_upi(counterparty: str | None, own_upi: list[str]) -> bool:
    """A masked UPI ID whose handle and visible end match one of the owner's UPI IDs.

    A mask with nothing visible fits every ID on that handle.
    """
    vpa = _vpa(counterparty)
    if not vpa or "*" not in vpa:
        return False
    local, _, handle = vpa.partition("@")
    visible = local.rpartition("*")[2]
    return any(
        own.partition("@")[2] == handle and own.partition("@")[0].endswith(visible)
        for own in own_upi
    )


def _tracked(card: OwnAccount, payment: Txn, card_spends: list[Txn]) -> bool:
    """D-059: a credit card purchase on this card in the 60 days up to the payment."""
    return any(
        s.bank == card.bank
        and s.account_last4 in card.last4
        and payment.txn_time_utc - TRACKED_WINDOW <= s.txn_time_utc <= payment.txn_time_utc
        for s in card_spends
    )


def _own_evidence(
    t: Txn, own: OwnAccount | Party | None, own_upi: list[str], card_spends: list[Txn]
) -> Iterator[Match]:
    """Design B7 step 3, rows 1 to 5: evidence the transaction carries itself."""
    account = own if isinstance(own, OwnAccount) else None
    if t.channel == "fd":
        yield "fd_move", "FD_channel", "engine"
    if account and account.kind == "fd":
        yield "fd_move", "FD_own_text", "owner"
    if t.direction == "credit" and "card_bill_payment" in t.hints:
        yield "card_bill_excluded", "CB_hint", "engine"
    if t.direction == "debit" and account and account.kind == "credit_card":
        tracked = _tracked(account, t, card_spends)
        yield "card_bill_excluded" if tracked else "card_bill_counted", "CB_own_text", "owner"
    if account and account.kind in ("bank_account", "wallet"):
        yield "self_transfer", "ST_own_text", "owner"
    if t.type == "refund" and t.direction == "credit":
        yield "refund", "RF_type", "engine"
    if t.direction == "credit" and _fits_own_upi(t.counterparty_raw, own_upi):
        yield "uncertain", "ST_masked", "owner"
    if isinstance(own, Party) and own.kind == "self":
        yield "self_transfer", "PT_self", "owner"
    if isinstance(own, Party) and own.kind == "investment":
        yield "investment", "PT_investment", "owner"


def _default(
    t: Txn, merchant: Merchant, own: OwnAccount | Party | None, paid_before: bool = False
) -> Match:
    """Design B7 step 3, rows 6 and 7: the credit rules (B6), else spend.

    `paid_before`: the owner paid the same person in the PAYBACK_WINDOW before this credit."""
    if "statement" in t.hints:  # read from the bank statement (D-120)
        if t.direction == "credit":
            return "uncertain", "SM_credit", "engine"
        if "statement_ask" in t.hints:
            return "uncertain", "SM_ask", "engine"
    if t.direction == "debit":
        no_payee = "R0_no_text" in merchant.reasons  # an ATM withdrawal is R0_atm
        return "spend", "DB_no_counterparty" if no_payee else "DB_spend", "engine"
    if "reversal" in t.hints:
        # Card/payment reversal (e.g. HDFC H10): never lowers Spent until reconciled to an
        # earlier debit in _refunds() or confirmed by the owner.
        return "uncertain", "CR_reversal_unmatched", "engine"
    if isinstance(own, Party) and own.kind == "unsure" and not own.income:
        own = None  # named or joined by the owner, no role answer: the merchant decides
    if isinstance(own, Party):
        if own.income:
            return "income", "CR_income_party", "owner"
        if own.kind == "person":
            return "payback", "CR_person_party", "owner"
        return "uncertain", "CR_business", "owner"
    if own is not None:  # a credit from an own credit card or FD text that no rule explains
        return "uncertain", "CR_own_account", "owner"
    if merchant.kind == "person":
        if PAYBACK_SIGNALS & set(merchant.reasons):
            if paid_before:
                return "payback", "CR_person_signal", "engine"
            return "uncertain", "CR_no_debit", "engine"
        return "uncertain", "CR_name_only", "engine"
    rule = {"business": "CR_business", "unsure": "CR_unsure"}.get(merchant.kind, "CR_no_text")
    return "uncertain", rule, "engine"


# --- links ----------------------------------------------------------------------


def _pair(a: Txn, b: Txn) -> Pair:
    return (a.id, b.id) if a.id < b.id else (b.id, a.id)


def _close_pairs(
    left: list[Txn], right: list[Txn], key: Callable[[Txn], object], window: timedelta
) -> Iterator[tuple[Txn, Txn]]:
    """Every (l, r) with the same key and times at most `window` apart."""
    buckets: dict[object, list[Txn]] = defaultdict(list)
    for r in right:
        buckets[key(r)].append(r)
    # ponytail: quadratic inside one bucket; sort each bucket by time and sweep if one grows large
    for one in left:
        for r in buckets.get(key(one), ()):
            if one.id != r.id and abs(one.txn_time_utc - r.txn_time_utc) <= window:
                yield one, r


def _emit(run: _Run, kind: str, rule: str, compatible: dict[Pair, tuple[str, str]]) -> None:
    """Turn one rule's compatible pairs into links.

    `compatible` maps a pair to the (status, reason) it gets when it is unique. A pair the
    owner called different is dropped. A pair that could link, but where a side has another
    partner (for this rule, or by an owner "same"), is a candidate: nothing is greedy.
    """
    live = {p: v for p, v in compatible.items() if p not in run.different[kind]}
    partners = Counter(i for p in {*live, *run.same[kind]} for i in p)
    for (a, b), (status, reason) in live.items():
        if (a, b) in run.same[kind]:
            link = Link(kind, a, b, "linked", rule, "owner_same", "owner")
        elif status == "linked" and (partners[a] > 1 or partners[b] > 1):
            link = Link(kind, a, b, "candidate", rule, "several_partners", "engine")
        else:
            link = Link(kind, a, b, status, rule, reason, "engine")
        run.links[kind, a, b] = link


def _owner_only(run: _Run, kind: str) -> None:
    """Pairs the owner called the same that no rule proposed."""
    for a, b in run.same[kind]:
        if (kind, a, b) not in run.links:
            run.links[kind, a, b] = Link(kind, a, b, "linked", "OWNER_link", "owner_same", "owner")


def reference_kind(reference: str | None, hints: Iterable[str]) -> str | None:
    """mandate (repeats every month, D-046), payment, or None for no reference."""
    if not reference:
        return None
    return "mandate" if "mandate_reference" in hints else "payment"


def _two_payments(a: Txn, b: Txn) -> bool:
    """Two references of the same kind that differ: two payments (D-069, D-072).

    A mandate ID and a payment reference are different kinds and say nothing.
    """
    kind = reference_kind(a.reference, a.hints)
    same_kind = kind is not None and kind == reference_kind(b.reference, b.hints)
    return same_kind and a.reference != b.reference


def _duplicates(run: _Run, rows: list[Txn], legacy_pairs: Iterable[Pair]) -> None:
    """Design B1. References never make a match; two different ones rule a pair out."""
    debits = [t for t in rows if t.direction == "debit" and t.account_last4]
    autopay = [t for t in debits if t.channel == "e_mandate"]
    cards = [t for t in debits if t.channel in CARD_CHANNELS]
    d1: dict[Pair, tuple[str, str]] = {}
    for a, c in _close_pairs(
        autopay, cards, lambda t: (t.bank, t.account_last4, t.amount_paise), DUP_CANDIDATE_WINDOW
    ):
        brands = {run.merchants[a.id].brand_id, run.merchants[c.id].brand_id}
        if None in brands or len(brands) == 1:  # two different brands are two merchants
            near = abs(a.txn_time_utc - c.txn_time_utc) <= DUP_LINK_WINDOW
            d1[_pair(a, c)] = ("linked", "unique_10min") if near else ("candidate", "within_24h")
    _emit(run, "duplicate", "DUP_autopay_card", d1)

    d2: dict[Pair, tuple[str, str]] = {}
    for a, b in _close_pairs(
        rows,
        rows,
        lambda t: (t.bank, t.account_last4, t.direction, t.amount_paise),
        DUP_LINK_WINDOW,
    ):
        if _pair(a, b) not in d1 and not _two_payments(a, b):
            d2[_pair(a, b)] = ("candidate", "same_amount")
    _emit(run, "duplicate", "DUP_same_amount", d2)
    _owner_only(run, "duplicate")

    for a, b in {(min(p), max(p)) for p in legacy_pairs}:  # none may be lost (D-062)
        known = ("duplicate", a, b) in run.links or (a, b) in run.different["duplicate"]
        if a != b and a in run.by_id and b in run.by_id and not known:
            two = _two_payments(run.by_id[a], run.by_id[b])
            reason = "different_references" if two else "recorded_at_import"
            run.links["duplicate", a, b] = Link(
                "duplicate", a, b, "candidate", "DUP_legacy", reason, "engine"
            )

    # Groups. A rule links a pair only when neither side has another partner, so a group a
    # rule built has two members; a larger group is the owner's.
    group_of: dict[int, set[int]] = {}
    by_owner: set[int] = set()
    for link in run.linked("duplicate"):
        merged = group_of.get(link.txn_a, {link.txn_a}) | group_of.get(link.txn_b, {link.txn_b})
        group_of.update(dict.fromkeys(merged, merged))
        if link.decided_by == "owner":
            by_owner |= merged
    if any(b in group_of.get(a, ()) for a, b in run.different["duplicate"]):
        raise ValueError("owner link decisions contradict each other")
    for i, group in group_of.items():
        primary = min(group, key=lambda m: (run.by_id[m].txn_time_utc, m))
        if i != primary and i not in run.fixed:
            run.duplicate_of[i] = primary
            rule, basis = (
                ("OWNER_link", "owner") if i in by_owner else ("DUP_autopay_card", "engine")
            )
            run.put(i, ("duplicate", rule, basis))


def _transfers(
    run: _Run, rows: list[Txn], accounts: tuple[OwnAccount, ...], points_at: dict[int, int]
) -> None:
    """Design B2 S2: the second leg of a transfer between two own accounts.

    Own accounts are the owner's list plus the inferred ones (D-077): every bank account
    the messages themselves are about. A shared 12-digit reference links (ST_reference); a
    leg that names the other leg's account (owner text) links (ST_pair); any other pair
    within 30 minutes is a candidate. Two different references are two payments.
    """
    account_of = _account_index(accounts)
    inferred = inferred_accounts(rows)
    on: dict[int, tuple] = {}  # transaction -> the own account it is on
    for t in rows:
        position = account_of.get((t.bank, t.account_last4 or ""))
        if position is not None:
            account = ("owner", position)
        elif (t.bank, t.account_last4) in inferred:
            account = ("inferred", t.bank, t.account_last4)
        else:
            continue
        open_role = run.unexplained(t.id) or run.matches[t.id][0][1] == "ST_own_text"
        if open_role and t.id not in run.duplicate_of:
            on[t.id] = account
    legs = [t for t in rows if t.id in on]
    by_reference: dict[Pair, tuple[str, str]] = {}
    compatible: dict[Pair, tuple[str, str]] = {}
    for d, c in _close_pairs(
        [t for t in legs if t.direction == "debit"],
        [t for t in legs if t.direction == "credit"],
        lambda t: t.amount_paise,
        TRANSFER_WINDOW,
    ):
        if on[d.id] == on[c.id]:
            continue
        ref_d, ref_c = upi_reference(d.reference), upi_reference(c.reference)
        if ref_d and ref_d == ref_c:
            by_reference[_pair(d, c)] = ("linked", "same_reference")
            continue
        if ref_d and ref_c:  # two different references: two payments
            continue
        named = ("owner", points_at.get(d.id)) == on[c.id] or (
            "owner",
            points_at.get(c.id),
        ) == on[d.id]
        if named:
            compatible[_pair(d, c)] = ("linked", "names_partner_account")
        elif abs(d.txn_time_utc - c.txn_time_utc) <= TRANSFER_CANDIDATE_WINDOW:
            compatible[_pair(d, c)] = ("candidate", "no_own_text")
    _emit(run, "self_transfer", "ST_reference", by_reference)
    proven = {i for pair in by_reference for i in pair}  # a leg with a shared reference
    _emit(
        run,
        "self_transfer",
        "ST_pair",
        {p: v for p, v in compatible.items() if not set(p) & proven},
    )
    _owner_only(run, "self_transfer")
    for link in run.linked("self_transfer"):
        if link.decided_by == "owner":
            match = ("self_transfer", "OWNER_link", "owner")
        elif link.rule == "ST_reference":
            match = ("self_transfer", "ST_reference", "engine")
        else:
            match = ("self_transfer", "ST_pair", "owner")
        for i in (link.txn_a, link.txn_b):
            if run.role(i) != "self_transfer":
                run.put(i, match)


def upi_reference(reference: str | None) -> str | None:
    """The 12-digit UPI or IMPS reference in a reference text, when it holds exactly one."""
    found = _REF12.findall(reference or "")
    return found[0] if len(found) == 1 else None


def inferred_accounts(txns: Iterable[Txn]) -> frozenset[tuple[str, str]]:
    """(bank, last 4) of every bank account a message is about: the owner's own (D-077).

    A bank SMS reports a movement on the owner's account, so its last 4 is the owner's.
    Card channels are left out: a card cannot receive a transfer. For SBI every money
    template with a last 4 is about the account, also those without a channel (D-115).
    """
    return frozenset(
        (t.bank, t.account_last4)
        for t in txns
        if t.account_last4
        and (t.channel in ACCOUNT_CHANNELS or (t.channel is None and t.bank in ACCOUNT_ONLY_BANKS))
    )


def _fd_pairs(run: _Run, rows: list[Txn]) -> None:
    """Design B5: a second credit for an FD closure is only ever a candidate."""
    credits = [t for t in rows if t.direction == "credit" and t.id not in run.duplicate_of]
    compatible = {
        _pair(closure, other): ("candidate", "second_credit")
        for closure, other in _close_pairs(
            [t for t in credits if run.matches[t.id][0][1] == "FD_channel"],
            [t for t in credits if run.unexplained(t.id)],
            lambda t: (t.bank, t.amount_paise),
            FD_WINDOW,
        )
    }
    _emit(run, "fd", "FD_pair", compatible)
    _owner_only(run, "fd")
    for link in run.linked("fd"):
        for i in (link.txn_a, link.txn_b):
            if run.role(i) != "fd_move":
                run.put(i, ("fd_move", "OWNER_link", "owner"))


def _refunds(run: _Run, rows: list[Txn]) -> None:
    """Design B4 + reconcile-1.8.0:
    - RF_same_utr: credit & earlier debit on the SAME (bank, account_last4) sharing the same
      canonical 12-digit UTR within 24 h (same amount) -> auto-linked refund (distinct from
      ST_reference, which links two DIFFERENT own accounts).
    - RF_same_amount: explicit refunds and reversal credits ("reversal" hint, e.g. HDFC H10)
      matched to an earlier purchase on the same card/account within 30 days. An unmatched
      reversal stays uncertain so it never blindly subtracts from Spent.
    """
    live = [t for t in rows if t.id not in run.duplicate_of and t.account_last4]
    purchases = [t for t in live if t.direction == "debit" and run.role(t.id) in DEBIT_ONLY]
    credits = [
        t
        for t in live
        if t.direction == "credit" and (run.role(t.id) == "refund" or run.unexplained(t.id))
    ]
    by_utr: dict[Pair, tuple[str, str]] = {}
    for c, p in _close_pairs(
        credits, purchases, lambda t: (t.bank, t.account_last4, t.amount_paise), TRANSFER_WINDOW
    ):
        if p.txn_time_utc > c.txn_time_utc:
            continue
        ref_c, ref_p = upi_reference(c.reference), upi_reference(p.reference)
        if ref_c and ref_c == ref_p:
            by_utr[_pair(c, p)] = ("linked", "same_utr_same_account")
    _emit(run, "refund", "RF_same_utr", by_utr)
    utr_placed = {i for pair in by_utr for i in pair}

    refunds = [
        t
        for t in live
        if t.direction == "credit"
        and t.id not in utr_placed
        and (run.role(t.id) == "refund" or ("reversal" in t.hints and run.unexplained(t.id)))
    ]
    full: dict[Pair, tuple[str, str]] = {}
    partial: dict[Pair, tuple[str, str]] = {}
    for r, p in _close_pairs(
        refunds, purchases, lambda t: (t.bank, t.account_last4), REFUND_WINDOW
    ):
        if p.txn_time_utc > r.txn_time_utc or p.id in utr_placed:
            continue
        key = run.merchants[r.id].merchant_key
        same_merchant = key is not None and key == run.merchants[p.id].merchant_key
        if p.amount_paise == r.amount_paise:
            full[_pair(r, p)] = (
                ("linked", "same_merchant")
                if same_merchant
                else ("candidate", "different_merchant")
            )
        elif p.amount_paise > r.amount_paise and same_merchant:
            partial[_pair(r, p)] = ("candidate", "partial")
    _emit(run, "refund", "RF_same_amount", full)
    # A partial match is proposed only for a refund with no full-amount pair and no owner link.
    placed = {i for kind, a, b in run.links if kind == "refund" for i in (a, b)}
    placed |= {i for pair in run.same["refund"] for i in pair}
    refund_ids = {t.id for t in refunds}
    _emit(
        run,
        "refund",
        "RF_partial",
        {p: v for p, v in partial.items() if not (set(p) & refund_ids & placed)},
    )
    _owner_only(run, "refund")

    # A unique full-amount link equals its purchase, so only owner links can add up to more.
    refunded: Counter[int] = Counter()
    for link in run.linked("refund"):
        a, b = run.by_id[link.txn_a], run.by_id[link.txn_b]
        purchase, refund = (a, b) if a.direction == "debit" else (b, a)
        refunded[purchase.id] += refund.amount_paise
        if refunded[purchase.id] > purchase.amount_paise:
            raise ValueError("owner link decisions: refunds add up to more than the purchase")
        if run.role(refund.id) != "refund":  # reversal/same-UTR/owner-linked credit -> refund
            rule = "OWNER_link" if link.decided_by == "owner" else link.rule
            run.put(refund.id, ("refund", rule, link.decided_by))
