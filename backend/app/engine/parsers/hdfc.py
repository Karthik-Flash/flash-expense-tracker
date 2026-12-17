"""HDFC Bank templates (senders HDFCBK, HDFCBN, HDFCCC).

Loaded from shared/templates_v1.json (single source of truth shared with Android's
ParserEngine.kt). H01-H15 were observed in the redacted sample, H16-H21 in the full-data
coverage run; N-templates are catalogued forms.

hdfc-1.3.0: H10 card reversal is type "credit" with hint "reversal" so Reconcile links it
to an earlier debit before subtracting from Spent; unmatched non-notice messages fall back
to generic.parse() in engine.parse_message().
"""

from app.engine.parsers.base import BankParser, load_bank_config

PARSER_VERSION, TEMPLATES, FOREIGN_CURRENCY, _REFUSE, _INFO_FALLBACK = load_bank_config("HDFC")

PARSER = BankParser(
    "HDFC",
    PARSER_VERSION,
    TEMPLATES,
    FOREIGN_CURRENCY,
    info_fallback=_INFO_FALLBACK,
)
