"""Idempotently ensure Studio and resume parser columns exist."""

from alembic import op
import sqlalchemy as sa


revision = "0060_studio_schema_repair"
down_revision = "0059_resume_profile_parser"
branch_labels = None
depends_on = None


_COLUMNS = {
    "interview_sessions": (
        sa.Column("practice_context", sa.JSON(), nullable=True),
    ),
    "interview_evaluations": (
        sa.Column("dimension_scores", sa.JSON(), nullable=True),
        sa.Column("interviewer_response", sa.Text(), nullable=True),
    ),
    "interview_answers": (
        sa.Column("long_pause_count", sa.Integer(), nullable=True),
    ),
    "interview_reports": (
        sa.Column("practice_details", sa.JSON(), nullable=True),
        sa.Column("evaluating_at", sa.DateTime(timezone=True), nullable=True),
    ),
    "resumes": (
        sa.Column("parse_preview", sa.JSON(), nullable=True),
    ),
    "student_profiles": (
        sa.Column("resume_details", sa.JSON(), nullable=True),
    ),
}


def upgrade() -> None:
    bind = op.get_bind()
    if bind.dialect.name == "postgresql":
        for table_name, columns in _COLUMNS.items():
            for column in columns:
                column_type = column.type.compile(dialect=bind.dialect)
                op.execute(
                    sa.text(
                        f'ALTER TABLE "{table_name}" ADD COLUMN IF NOT EXISTS '
                        f'"{column.name}" {column_type} NULL'
                    )
                )
        return

    inspector = sa.inspect(bind)
    for table_name, columns in _COLUMNS.items():
        existing = {item["name"] for item in inspector.get_columns(table_name)}
        for column in columns:
            if column.name not in existing:
                op.add_column(table_name, column.copy())


def downgrade() -> None:
    # This repair migration may only have recorded columns that already existed.
    # Retaining nullable columns avoids deleting live Studio or resume data.
    pass
