"""Add practice context and private interviewer evaluation details."""

from alembic import op
import sqlalchemy as sa


revision = "0058_interview_ai_interviewer"
down_revision = "0057_interview_attempt_report"
branch_labels = None
depends_on = None


def upgrade() -> None:
    with op.batch_alter_table("interview_sessions") as batch:
        batch.add_column(sa.Column("practice_context", sa.JSON(), nullable=True))

    with op.batch_alter_table("interview_evaluations") as batch:
        batch.add_column(sa.Column("dimension_scores", sa.JSON(), nullable=True))
        batch.add_column(sa.Column("interviewer_response", sa.Text(), nullable=True))

    with op.batch_alter_table("interview_answers") as batch:
        batch.add_column(sa.Column("long_pause_count", sa.Integer(), nullable=True))

    with op.batch_alter_table("interview_reports") as batch:
        batch.add_column(sa.Column("practice_details", sa.JSON(), nullable=True))
        batch.add_column(
            sa.Column("evaluating_at", sa.DateTime(timezone=True), nullable=True)
        )


def downgrade() -> None:
    with op.batch_alter_table("interview_reports") as batch:
        batch.drop_column("evaluating_at")
        batch.drop_column("practice_details")

    with op.batch_alter_table("interview_evaluations") as batch:
        batch.drop_column("interviewer_response")
        batch.drop_column("dimension_scores")

    with op.batch_alter_table("interview_answers") as batch:
        batch.drop_column("long_pause_count")

    with op.batch_alter_table("interview_sessions") as batch:
        batch.drop_column("practice_context")
