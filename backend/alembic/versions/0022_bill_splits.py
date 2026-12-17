"""Bill splitting tables and owner_settings.upi_vpa (UpgradePhase 3, D-173)

- owner_settings.upi_vpa: nullable owner UPI ID used for bill-split settlement links.
- splits: one single-player bill split per debit transaction (equal or itemized, integer paise).
- split_shares: per-friend owed share, optional party link, settlement status, and optional
  linked incoming payback transaction.
- RLS enabled on Postgres on both new tables; deleted with account via owner_id.

Revision ID: 0022
Revises: 0021
Create Date: 2026-12-17 23:45:00

"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0022"
down_revision: str | Sequence[str] | None = "0021"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("owner_settings", sa.Column("upi_vpa", sa.String(length=120), nullable=True))

    big_id = sa.BigInteger().with_variant(sa.Integer(), "sqlite")

    op.create_table(
        "splits",
        sa.Column("id", big_id, nullable=False),
        sa.Column("owner_id", sa.Uuid(), nullable=False),
        sa.Column(
            "transaction_id",
            big_id,
            sa.ForeignKey("transactions.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("mode", sa.String(length=16), nullable=False),
        sa.Column("total_paise", sa.BigInteger(), nullable=False),
        sa.Column("owner_share_paise", sa.BigInteger(), nullable=False),
        sa.Column("note", sa.String(length=120), nullable=True),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("owner_id", "transaction_id", name="uq_split_owner_txn"),
        sa.CheckConstraint("mode IN ('equal', 'itemized')", name="ck_split_mode"),
        sa.CheckConstraint("total_paise > 0 AND owner_share_paise >= 0", name="ck_split_amounts"),
    )
    op.create_index("ix_splits_owner_id", "splits", ["owner_id"])
    op.create_index("ix_splits_transaction_id", "splits", ["transaction_id"])

    op.create_table(
        "split_shares",
        sa.Column("id", big_id, nullable=False),
        sa.Column("owner_id", sa.Uuid(), nullable=False),
        sa.Column(
            "split_id",
            big_id,
            sa.ForeignKey("splits.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column(
            "party_id",
            big_id,
            sa.ForeignKey("parties.id", ondelete="SET NULL"),
            nullable=True,
        ),
        sa.Column("participant_name", sa.String(length=80), nullable=False),
        sa.Column("share_paise", sa.BigInteger(), nullable=False),
        sa.Column(
            "settled_paise",
            sa.BigInteger(),
            server_default=sa.text("0"),
            nullable=False,
        ),
        sa.Column(
            "settled_txn_id",
            big_id,
            sa.ForeignKey("transactions.id", ondelete="SET NULL"),
            nullable=True,
        ),
        sa.Column(
            "status",
            sa.String(length=16),
            server_default="pending",
            nullable=False,
        ),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        sa.PrimaryKeyConstraint("id"),
        sa.CheckConstraint(
            "status IN ('pending', 'partial', 'settled')", name="ck_split_share_status"
        ),
        sa.CheckConstraint(
            "share_paise > 0 AND settled_paise >= 0 AND settled_paise <= share_paise",
            name="ck_split_share_amounts",
        ),
    )
    op.create_index("ix_split_shares_owner_id", "split_shares", ["owner_id"])
    op.create_index("ix_split_shares_split_id", "split_shares", ["split_id"])
    op.create_index("ix_split_shares_party_id", "split_shares", ["party_id"])

    if op.get_bind().dialect.name == "postgresql":
        op.execute("ALTER TABLE splits ENABLE ROW LEVEL SECURITY")
        op.execute("ALTER TABLE split_shares ENABLE ROW LEVEL SECURITY")


def downgrade() -> None:
    op.drop_index("ix_split_shares_party_id", table_name="split_shares")
    op.drop_index("ix_split_shares_split_id", table_name="split_shares")
    op.drop_index("ix_split_shares_owner_id", table_name="split_shares")
    op.drop_table("split_shares")
    op.drop_index("ix_splits_transaction_id", table_name="splits")
    op.drop_index("ix_splits_owner_id", table_name="splits")
    op.drop_table("splits")
    with op.batch_alter_table("owner_settings") as batch:
        batch.drop_column("upi_vpa")
