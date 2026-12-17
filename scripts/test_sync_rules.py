"""Verify shared/rules/*.json stay in sync across backend and Android assets."""

from scripts import sync_rules


def test_rules_are_in_sync() -> None:
    assert sync_rules.sync(check=True) == 0
    names = {p.name for p in sync_rules.rule_files()}
    assert {"bank_senders.json", "templates_v1.json"} <= names
