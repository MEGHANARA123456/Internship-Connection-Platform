"""Add feature and model metadata to provider usage events."""

from alembic import op
import sqlalchemy as sa


revision = "0061_ai_usage_metadata"
down_revision = "0060_studio_schema_repair"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "interview_studio_usage_events",
        sa.Column(
            "feature_name",
            sa.String(length=20),
            nullable=False,
            server_default="interview",
        ),
    )
    op.add_column(
        "interview_studio_usage_events",
        sa.Column("model_name", sa.String(length=120), nullable=True),
    )
    op.alter_column(
        "interview_studio_usage_events",
        "feature_name",
        server_default=None,
    )


def downgrade() -> None:
    op.drop_column("interview_studio_usage_events", "model_name")
    op.drop_column("interview_studio_usage_events", "feature_name")
