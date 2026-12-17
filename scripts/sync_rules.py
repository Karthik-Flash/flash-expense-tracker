"""Sync single-source-of-truth rules from shared/rules/ to backend and Android assets.

Usage:
  python scripts/sync_rules.py          # copy shared/rules/*.json to both destinations
  python scripts/sync_rules.py --check  # exit 1 if any copy is missing or out of sync
"""

import argparse
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "shared" / "rules"
DESTS = (
    ROOT / "backend" / "app" / "engine" / "shared",
    ROOT / "mobile" / "android" / "app" / "src" / "main" / "assets" / "rules",
)


def rule_files() -> list[Path]:
    return sorted(p for p in SRC.glob("*.json") if p.is_file())


def sync(check: bool = False) -> int:
    files = rule_files()
    if not files:
        print(f"error: no rule files found in {SRC}", file=sys.stderr)
        return 1
    drift: list[str] = []
    for dest in DESTS:
        if not check:
            dest.mkdir(parents=True, exist_ok=True)
        for src in files:
            target = dest / src.name
            if check:
                if not target.exists() or target.read_bytes() != src.read_bytes():
                    drift.append(str(target.relative_to(ROOT)))
            else:
                shutil.copy2(src, target)
    if check:
        if drift:
            print("rules out of sync (run `python scripts/sync_rules.py`):", file=sys.stderr)
            for path in drift:
                print(f"  - {path}", file=sys.stderr)
            return 1
        print(f"ok: {len(files)} rule files in sync across {len(DESTS)} targets")
    else:
        print(f"synced {len(files)} rule files to {len(DESTS)} targets")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="verify copies match without writing")
    args = parser.parse_args(argv)
    return sync(check=args.check)


if __name__ == "__main__":
    raise SystemExit(main())
