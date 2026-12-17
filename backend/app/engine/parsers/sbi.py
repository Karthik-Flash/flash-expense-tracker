"""SBI parser (D-108): templates loaded from shared/templates_v1.json (shared with Kotlin).

sbi-1.1.0: Known SBI non-transaction notices (holds, TDR/STDR deposit notices, OTPs,
promotions, credit-limit notices, failed/mandate/bill-due/scheduled) are rejected cleanly;
any unmatched message that looks like a transaction (including SBI debit/credit card SMS)
falls back to generic.parse() and carries hint "generic" so To-do asks the owner to verify.
"""

import re
from datetime import datetime

from app.engine.models import ParsedMessage, Unknown
from app.engine.money import AmountError, to_paise
from app.engine.parsers import generic
from app.engine.parsers.base import BankParser, Template, load_bank_config, normalise
from app.engine.timeparse import as_utc

BANK = "SBI"
VERSION, TEMPLATES, _FOREIGN, REFUSE_PATTERNS, _INFO_FALLBACK = load_bank_config(BANK)


class SbiParser(BankParser):
    """Dedicated SBI templates first; explicit SBI notices refused; else generic fallback."""

    def parse(self, body: str, received_at: datetime) -> ParsedMessage | Unknown:
        as_utc(received_at)
        text = normalise(body)
        if generic.FOREIGN.search(text):
            return Unknown("foreign_currency_deferred", BANK)
        matches = self.matching(body)
        if len(matches) > 1:
            return Unknown("ambiguous", BANK, "templates " + ",".join(t.id for t, _ in matches))
        if matches:
            template, m = matches[0]
            try:
                return self._read(template, m, text, received_at)
            except (AmountError, ValueError) as e:
                return Unknown("ambiguous", BANK, f"{template.id}: {e}")
        cleaned = generic._clean(body)
        for reason, pattern in REFUSE_PATTERNS:
            if pattern.search(cleaned):
                return Unknown("not_a_transaction", BANK, reason)
        return generic.parse(BANK, body, received_at)

    def _read(self, t: Template, m: re.Match[str], text: str, received_at: datetime):
        g = {k: v for k, v in m.groupdict().items() if v is not None}
        when, inferred = generic._event_time(text, received_at)
        party = g.get("party", "").strip(" .,-")
        return ParsedMessage(
            bank=BANK,
            template_id=t.id,
            parser_version=self.version,
            type=t.type,
            direction=t.type,
            amount_paise=to_paise(g["amount"]),
            currency="INR",
            account_last4=g.get("last4"),
            channel=t.channel,
            counterparty_raw=party or None,
            reference=g.get("ref"),
            balance_paise=to_paise(g["bal"]) if "bal" in g else None,
            txn_time_utc=when,
            time_inferred=inferred,
            hints=t.hints,
        )


PARSER = SbiParser(bank=BANK, version=VERSION, templates=TEMPLATES)
