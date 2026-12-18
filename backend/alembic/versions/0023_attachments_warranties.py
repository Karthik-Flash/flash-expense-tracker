"""Bills, return-window & warranty attachments table (UpgradePhase 4, D-179)

- attachments: receipt/invoice/warranty metadata + optional private Supabase Storage object path
  (`{owner_id}/{transaction_id}/{uuid}.{ext}`, <= 5 MB, JPEG/PNG/WebP/PDF), return_until_date,
  warranty_until_date.
- RLS enabled on Postgres; deleted automatically with account via owner_id (+ best-effort
  Supabase Storage object cleanup).

Revision ID: 0023
Revises: 0022
Create Date: 2026-12-18 13:15:00

"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0023"
down_revision: str | Sequence[str] | None = "0022"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    big_id = sa.BigInteger().with_variant(sa.Integer(), "sqlite")

    op.create_table(
        "attachments",
        sa.Column("id", big_id, nullable=False),
        sa.Column("owner_id", sa.Uuid(), nullable=False),
        sa.Column(
            "transaction_id",
            big_id,
            sa.ForeignKey("transactions.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("storage_path", sa.String(length=255), nullable=True),
        sa.Column("mime_type", sa.String(length=40), nullable=True),
        sa.Column("size_bytes", sa.Integer(), nullable=True),
        sa.Column("label", sa.String(length=60), server_default="Receipt", nullable=False),
        sa.Column("merchant_note", sa.String(length=160), nullable=True),
        sa.Column("return_until_date", sa.Date(), nullable=True),
        sa.Column("warranty_until_date", sa.Date(), nullable=True),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        sa.PrimaryKeyConstraint("id"),
        sa.CheckConstraint(
            "mime_type IS NULL OR mime_type IN "
            "('image/jpeg', 'image/png', 'image/webp', 'application/pdf')",
            name="ck_attachment_mime",
        ),
        sa.CheckConstraint(
            "size_bytes IS NULL OR (size_bytes > 0 AND size_bytes <= 5242880)",
            name="ck_attachment_size",
        ),
    )
    op.create_index("ix_attachments_owner_id", "attachments", ["owner_id"])
    op.create_index("ix_attachments_transaction_id", "attachments", ["transaction_id"])

    if op.get_bind().dialect.name == "postgresql":
        op.execute("ALTER TABLE attachments ENABLE ROW LEVEL SECURITY")


def downgrade() -> None:
    op.drop_index("ix_attachments_transaction_id", table_name="attachments")
    op.drop_index("ix_attachments_owner_id", table_name="attachments")
    op.drop_table("attachments")
