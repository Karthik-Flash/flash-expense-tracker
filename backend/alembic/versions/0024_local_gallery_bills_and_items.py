"""Local phone-Gallery bill references & OCR line items on attachments (Phase 4.2, D-183)

- Adds `local_ref_key` (nullable String(80), on-device UUID mapped to MediaStore Gallery or
  app-private `filesDir/bills/` in Android `local_bill_refs`) so bill photos stay 100% on-device.
- Adds `line_items_json` (nullable Text, JSON array of `{name, qty, amount_paise}`) for
  dish-by-dish splitting directly from scanned restaurant bills.
- Uses batch_alter_table for SQLite compatibility and nullable TEXT for Postgres-safe SQL.

Revision ID: 0024
Revises: 0023
Create Date: 2026-12-18 14:55:00

"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0024"
down_revision: str | Sequence[str] | None = "0023"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    with op.batch_alter_table("attachments") as batch:
        batch.add_column(sa.Column("local_ref_key", sa.String(length=80), nullable=True))
        batch.add_column(sa.Column("line_items_json", sa.Text(), nullable=True))


def downgrade() -> None:
    with op.batch_alter_table("attachments") as batch:
        batch.drop_column("line_items_json")
        batch.drop_column("local_ref_key")
