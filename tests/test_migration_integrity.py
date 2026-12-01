import asyncio
import os
from pathlib import Path
import subprocess
import sys
from uuid import uuid4

import pytest
from alembic.config import Config
from alembic.script import ScriptDirectory
from sqlalchemy.engine import make_url
from sqlalchemy.ext.asyncio import create_async_engine
from sqlalchemy.pool import NullPool
from sqlalchemy import inspect, text

from app.core.config import get_settings
from app.models import InterviewAnswer, InterviewEvaluation, InterviewReport, InterviewSession, Resume, StudentProfile


BACKEND_DIR = Path(__file__).resolve().parents[1] / "backend"
STUDIO_AND_RESUME_MODELS = (
    InterviewSession,
    InterviewEvaluation,
    InterviewAnswer,
    InterviewReport,
    Resume,
    StudentProfile,
)


def test_alembic_revisions_fit_version_column_and_have_one_head() -> None:
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    script = ScriptDirectory.from_config(config)
    revisions = list(script.walk_revisions())

    assert revisions
    assert all(len(revision.revision) <= 32 for revision in revisions)
    assert len(script.get_heads()) == 1


def test_postgresql_schema_matches_models() -> None:
    database_url = (
        os.getenv("TEST_POSTGRES_URL")
        or os.getenv("DATABASE_URL")
        or get_settings().database_url
    )
    if make_url(database_url).get_backend_name() != "postgresql":
        pytest.skip("PostgreSQL schema comparison runs against the CI PostgreSQL service.")

    engine = create_async_engine(database_url, poolclass=NullPool)

    async def check_connection() -> None:
        async with engine.connect():
            pass

    try:
        asyncio.run(asyncio.wait_for(check_connection(), timeout=2))
    except Exception as exc:
        asyncio.run(engine.dispose())
        parsed_url = make_url(database_url)
        pytest.skip(
            f"PostgreSQL schema check skipped because "
            f"{parsed_url.host}:{parsed_url.port or 5432} is unreachable "
            f"within 2 seconds ({type(exc).__name__}: {exc})."
        )
    else:
        asyncio.run(engine.dispose())

    environment = os.environ.copy()
    environment["DATABASE_URL"] = database_url
    environment["PYTHONPATH"] = "."
    result = subprocess.run(
        [
            sys.executable,
            "-m",
            "alembic",
            "-c",
            str(BACKEND_DIR / "alembic.ini"),
            "check",
        ],
        cwd=BACKEND_DIR,
        env=environment,
        capture_output=True,
        text=True,
        check=False,
    )

    assert result.returncode == 0, (
        f"alembic check failed:\n{result.stdout}\n{result.stderr}"
    )


def _run_postgres_migrations_and_compare_columns(start_revision: str | None) -> None:
    database_url = os.getenv("TEST_POSTGRES_URL")
    if not database_url:
        pytest.skip("Set TEST_POSTGRES_URL to a disposable PostgreSQL database.")
    if make_url(database_url).get_backend_name() != "postgresql":
        pytest.fail("TEST_POSTGRES_URL must point to PostgreSQL.")

    schema = f"alembic_test_{uuid4().hex}"
    engine = create_async_engine(database_url, poolclass=NullPool)

    async def create_schema() -> None:
        async with engine.begin() as connection:
            await connection.execute(text(f'CREATE SCHEMA "{schema}"'))

    async def drop_schema() -> None:
        async with engine.begin() as connection:
            await connection.execute(text(f'DROP SCHEMA IF EXISTS "{schema}" CASCADE'))

    asyncio.run(create_schema())
    environment = os.environ.copy()
    environment["DATABASE_URL"] = database_url
    environment["ALEMBIC_TEST_SCHEMA"] = schema
    environment["PYTHONPATH"] = str(BACKEND_DIR)
    try:
        if start_revision is not None:
            result = subprocess.run(
                [
                    sys.executable,
                    "-m",
                    "alembic",
                    "-c",
                    str(BACKEND_DIR / "alembic.ini"),
                    "upgrade",
                    start_revision,
                ],
                cwd=BACKEND_DIR,
                env=environment,
                capture_output=True,
                text=True,
                check=False,
            )
            assert result.returncode == 0, "Alembic upgrade to the starting revision failed."
        result = subprocess.run(
            [
                sys.executable,
                "-m",
                "alembic",
                "-c",
                str(BACKEND_DIR / "alembic.ini"),
                "upgrade",
                "head",
            ],
            cwd=BACKEND_DIR,
            env=environment,
            capture_output=True,
            text=True,
            check=False,
        )
        assert result.returncode == 0, "Alembic upgrade to head failed."

        async def compare_columns() -> None:
            async with engine.connect() as connection:
                await connection.execute(
                    text(f'SET search_path TO "{schema}", public')
                )

                def check(sync_connection) -> None:
                    inspector = inspect(sync_connection)
                    for model in STUDIO_AND_RESUME_MODELS:
                        expected = set(model.__table__.columns.keys())
                        actual = {
                            column["name"]
                            for column in inspector.get_columns(model.__tablename__)
                        }
                        assert expected <= actual, (
                            f"{model.__tablename__} missing model columns: "
                            f"{sorted(expected - actual)}"
                        )

                await connection.run_sync(check)

        asyncio.run(compare_columns())
    finally:
        asyncio.run(drop_schema())
        asyncio.run(engine.dispose())


def test_real_alembic_migrations_match_models_on_fresh_postgresql() -> None:
    _run_postgres_migrations_and_compare_columns(None)


def test_real_alembic_migrations_match_models_when_upgrading_from_0057() -> None:
    _run_postgres_migrations_and_compare_columns("0057_interview_attempt_report")
