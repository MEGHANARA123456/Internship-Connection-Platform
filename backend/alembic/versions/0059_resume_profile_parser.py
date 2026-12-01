"""Add profile resume parsing preview and structured details."""

from alembic import op
import sqlalchemy as sa

revision = "0059_resume_profile_parser"
down_revision = "0058_interview_ai_interviewer"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "resumes",
        sa.Column("parse_preview", sa.JSON(), nullable=True),
    )
    op.add_column(
        "student_profiles",
        sa.Column("resume_details", sa.JSON(), nullable=True),
    )


def downgrade() -> None:
    op.drop_column("student_profiles", "resume_details")
    op.drop_column("resumes", "parse_preview")
