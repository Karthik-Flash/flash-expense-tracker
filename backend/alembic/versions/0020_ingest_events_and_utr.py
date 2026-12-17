"""ingest_events table and transactions.utr_norm (UpgradePhase 1)

- ingest_events: stores structured on-device parsed event metadata (source IN ('sms',
  'notification', 'manual'), client_event_hash, parser_version, received_at, transaction_id)
  with ZERO raw SMS body column. RLS enabled on Postgres; deleted with the account via owner_id.
- transactions.utr_norm + ix_txn_owner_utr: canonical globally unique UTR/RRN for bank-agnostic
  Tier 1 deduplication and cross-source (SMS <-> notification) upgrades.

Additive: existing tables keep their rows; downgrade drops the new column, indexes and table.

Revision ID: 0020
Revises: 0019
Create Date: 2026-12-17 13:15:00

"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0020"
down_revision: str | Sequence[str] | None = "0019"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("transactions", sa.Column("utr_norm", sa.String(length=32), nullable=True))
    op.create_index("ix_txn_owner_utr", "transactions", ["owner_id", "utr_norm"])

    op.create_table(
        "ingest_events",
        sa.Column("id", sa.BigInteger().with_variant(sa.Integer(), "sqlite"), nullable=False),
        sa.Column("owner_id", sa.Uuid(), nullable=False),
        sa.Column("client_event_hash", sa.String(length=64), nullable=False),
        sa.Column("source", sa.String(length=20), nullable=False),
        sa.Column("origin", sa.String(length=10), nullable=True),
        sa.Column("parser_version", sa.String(length=32), nullable=False),
        sa.Column("received_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column(
            "transaction_id",
            sa.BigInteger().with_variant(sa.Integer(), "sqlite"),
            sa.ForeignKey("transactions.id"),
            nullable=True,
        ),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("owner_id", "client_event_hash", name="uq_ingest_event_owner_hash"),
        sa.CheckConstraint(
            "source IN ('sms', 'notification', 'manual')", name="ck_ingest_event_source"
        ),
    )
    op.create_index("ix_ingest_events_owner_id", "ingest_events", ["owner_id"])
    op.create_index("ix_ingest_events_transaction_id", "ingest_events", ["transaction_id"])
    if op.get_bind().dialect.name == "postgresql":
        op.execute("ALTER TABLE ingest_events ENABLE ROW LEVEL SECURITY")


def downgrade() -> None:
    op.drop_index("ix_ingest_events_transaction_id", table_name="ingest_events")
    op.drop_index("ix_ingest_events_owner_id", table_name="ingest_events")
    op.drop_table("ingest_events")
    op.drop_index("ix_txn_owner_utr", table_name="transactions")
    with op.batch_alter_table("transactions") as batch:
        batch.drop_column("utr_norm")
