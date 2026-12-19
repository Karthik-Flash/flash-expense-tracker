"""Add category_rule_since_utc to parties for 'This + upcoming payments' scope (Phase 4.5, D-193)

- Adds nullable `category_rule_since_utc` (DateTime(timezone=True)) to `parties`.
- Existing rules have NULL meaning all non-overridden history + future (100% backward-compatible).
- Uses batch_alter_table for SQLite + Postgres compatibility.

Revision ID: 0025
Revises: 0024
Create Date: 2026-12-19 16:25:00

"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0025"
down_revision: str | Sequence[str] | None = "0024"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    with op.batch_alter_table("parties") as batch:
        batch.add_column(
            sa.Column("category_rule_since_utc", sa.DateTime(timezone=True), nullable=True)
        )


def downgrade() -> None:
    with op.batch_alter_table("parties") as batch:
        batch.drop_column("category_rule_since_utc")
