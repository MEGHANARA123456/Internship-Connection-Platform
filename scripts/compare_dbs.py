"""Read-only comparison of the primary Docker and secondary local databases."""

import argparse
import asyncio
from datetime import date, datetime, time, timezone
import os
from pathlib import Path
import sys

from dotenv import dotenv_values
from sqlalchemy.engine import make_url


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "backend"))

NATURAL_KEYS = {
    "users": ("email",),
    "student_profiles": ("user_id",),
    "company_profiles": ("user_id",),
    "resumes": ("student_id",),
    "company_documents": ("stored_filename",),
    "internships": ("company_id", "title", "deadline"),
    "applications": ("student_id", "internship_id"),
    "saved_internships": ("student_id", "internship_id"),
    "application_status_events": (
        "application_id",
        "from_status",
        "to_status",
        "changed_at",
        "changed_by_user_id",
    ),
    "application_events": ("application_id", "event_type", "actor_id", "created_at"),
    "application_notes": ("application_id", "author_user_id", "body", "created_at"),
    "interviews": ("application_id", "scheduled_at", "interview_type"),
    "notifications": ("user_id", "application_id", "notification_type", "created_at"),
    "company_reviews": ("student_id", "internship_id"),
}

SAFE_NATURAL_KEY_COLUMNS = {
    "users": ("email",),
    "student_profiles": ("user_id",),
    "company_profiles": ("user_id",),
    "resumes": ("student_id",),
    "company_documents": ("stored_filename",),
    "internships": ("company_id", "title", "deadline"),
    "applications": ("student_id", "internship_id"),
    "saved_internships": ("student_id", "internship_id"),
    "application_status_events": (
        "application_id",
        "from_status",
        "to_status",
        "changed_at",
        "changed_by_user_id",
    ),
    "application_events": ("application_id", "event_type", "actor_id", "created_at"),
    "application_notes": ("application_id", "author_user_id", "body", "created_at"),
    "interviews": ("application_id", "scheduled_at", "interview_type"),
    "notifications": ("user_id", "application_id", "notification_type", "created_at"),
    "company_reviews": ("student_id", "internship_id"),
}


def _read_url(name: str, fallback: Path, default_host: str, default_port: int) -> str:
    value = os.environ.get(name, "").strip()
    if not value:
        value = str(dotenv_values(fallback).get("DATABASE_URL") or "").strip()
    if not value:
        raise RuntimeError(f"{name} is missing; configure it in the appropriate .env file.")
    url = make_url(value)
    if url.drivername not in {"postgres", "postgresql", "postgresql+asyncpg"}:
        raise RuntimeError(f"{name} must be a PostgreSQL connection URL.")
    prefix = "PRIMARY" if name.startswith("PRIMARY") else "SECONDARY"
    return url.set(
        drivername="postgresql+asyncpg",
        host=os.environ.get(f"{prefix}_HOST", default_host),
        port=int(os.environ.get(f"{prefix}_PORT", str(default_port))),
    ).render_as_string(hide_password=False)


def _quote(identifier: str) -> str:
    return '"' + identifier.replace('"', '""') + '"'


async def _connect(url: str):
    import asyncpg

    parsed = make_url(url)
    return await asyncpg.connect(
        host=parsed.host,
        port=parsed.port,
        user=parsed.username,
        password=parsed.password,
        database=parsed.database,
        timeout=10,
    )


async def _table_metadata(connection) -> dict[str, dict[str, object]]:
    tables = await connection.fetch(
        """
        SELECT table_name
        FROM information_schema.tables
        WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
        ORDER BY table_name
        """
    )
    metadata: dict[str, dict[str, object]] = {}
    for row in tables:
        table = row["table_name"]
        columns = await connection.fetch(
            """
            SELECT column_name, data_type, udt_name
            FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = $1
            ORDER BY ordinal_position
            """,
            table,
        )
        primary_keys = await connection.fetch(
            """
            SELECT kcu.column_name
            FROM information_schema.table_constraints tc
            JOIN information_schema.key_column_usage kcu
              ON tc.constraint_name = kcu.constraint_name
             AND tc.table_schema = kcu.table_schema
             AND tc.table_name = kcu.table_name
            WHERE tc.table_schema = 'public'
              AND tc.table_name = $1
              AND tc.constraint_type = 'PRIMARY KEY'
            ORDER BY kcu.ordinal_position
            """,
            table,
        )
        metadata[table] = {
            "columns": {column["column_name"]: column for column in columns},
            "primary_key": tuple(item["column_name"] for item in primary_keys),
        }
    return metadata


async def _table_snapshot(connection, table: str, meta: dict[str, object]):
    columns = meta["columns"]
    qtable = _quote(table)
    count = await connection.fetchval(f"SELECT count(*) FROM public.{qtable}")
    timestamps = [
        name
        for name, info in columns.items()
        if info["data_type"] in {"timestamp with time zone", "timestamp without time zone"}
    ]
    newest = None
    newest_column = None
    if timestamps:
        maxima = []
        for column in timestamps:
            value = await connection.fetchval(
                f"SELECT max({_quote(column)}) FROM public.{qtable}"
            )
            if value is not None:
                maxima.append((value, column))
        if maxima:
            newest, newest_column = max(maxima, key=lambda item: _time_rank(item[0]))

    pk = meta["primary_key"]
    natural = tuple(
        name for name in NATURAL_KEYS.get(table, ())
        if name in columns and name not in pk
    )
    selected = tuple(dict.fromkeys((*pk, *natural)))
    rows = []
    if selected:
        rows = await connection.fetch(
            f"SELECT {', '.join(_quote(name) for name in selected)} "
            f"FROM public.{qtable}"
        )
    return {
        "count": count,
        "newest": newest.isoformat() if newest is not None else None,
        "newest_column": newest_column,
        "primary_key": pk,
        "natural_key": natural,
        "columns": columns,
        "rows": [dict(row) for row in rows],
    }


def _key(row: dict, columns: tuple[str, ...]) -> tuple | None:
    if not columns:
        return None
    values = tuple(row.get(column) for column in columns)
    return None if any(value is None for value in values) else values


def _display_value(value: object) -> str:
    if hasattr(value, "isoformat"):
        return value.isoformat()
    return str(value)


def _time_rank(value: date | datetime) -> float:
    if isinstance(value, datetime):
        normalized = value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value
    else:
        normalized = datetime.combine(value, time.min, tzinfo=timezone.utc)
    return normalized.timestamp()


def _same_database(first: str, second: str) -> bool:
    left = make_url(first)
    right = make_url(second)
    return (
        (left.host or "").casefold(),
        left.port,
        left.database,
    ) == (
        (right.host or "").casefold(),
        right.port,
        right.database,
    )


async def compare(primary_url: str, secondary_url: str) -> int:
    print("Connecting to primary database (credentials redacted)...", flush=True)
    primary = await _connect(primary_url)
    print("Primary connection established.", flush=True)
    print("Connecting to secondary database (credentials redacted)...", flush=True)
    secondary = await _connect(secondary_url)
    print("Secondary connection established.", flush=True)
    try:
        async with primary.transaction(readonly=True):
            async with secondary.transaction(readonly=True):
                primary_meta = await _table_metadata(primary)
                secondary_meta = await _table_metadata(secondary)
                tables = sorted(set(primary_meta) | set(secondary_meta))
                print("READ-ONLY DATABASE COMPARISON")
                print("Table | Primary rows | Primary newest | Secondary rows | Secondary newest")
                print("-" * 112)
                snapshots = {}
                for table in tables:
                    try:
                        p = await _table_snapshot(primary, table, primary_meta[table]) if table in primary_meta else None
                        s = await _table_snapshot(secondary, table, secondary_meta[table]) if table in secondary_meta else None
                    except Exception as error:
                        print(
                            f"Comparison stopped while reading table {table} "
                            f"({type(error).__name__}); no writes were issued.",
                            file=sys.stderr,
                        )
                        return 1
                    snapshots[table] = (p, s)
                    primary_newest = (
                        f"{p['newest']} ({p['newest_column']})"
                        if p and p["newest_column"]
                        else (p["newest"] if p else "-")
                    )
                    secondary_newest = (
                        f"{s['newest']} ({s['newest_column']})"
                        if s and s["newest_column"]
                        else (s["newest"] if s else "-")
                    )
                    print(
                        f"{table} | {p['count'] if p else 'TABLE MISSING'} | "
                        f"{primary_newest or '-'} | "
                        f"{s['count'] if s else 'TABLE MISSING'} | "
                        f"{secondary_newest or '-'}"
                    )

                print("\nSECONDARY ROWS NOT MATCHED IN PRIMARY")
                total_missing = 0
                total_natural_matches = 0
                for table, (p, s) in snapshots.items():
                    if not s:
                        continue
                    if not p:
                        missing = s["rows"]
                        natural_matches = []
                    else:
                        primary_pk = {
                            _key(row, p["primary_key"])
                            for row in p["rows"]
                        }
                        natural_columns = s["natural_key"]
                        primary_natural = {
                            _key(row, natural_columns)
                            for row in p["rows"]
                        } if natural_columns and set(natural_columns).issubset(p["columns"]) else set()
                        missing = []
                        natural_matches = []
                        for row in s["rows"]:
                            if _key(row, s["primary_key"]) in primary_pk:
                                continue
                            natural_key = _key(row, natural_columns)
                            if natural_key is not None and natural_key in primary_natural:
                                natural_matches.append(row)
                            else:
                                missing.append(row)
                    total_missing += len(missing)
                    total_natural_matches += len(natural_matches)
                    if not missing and not natural_matches:
                        continue
                    print(f"\n{table}: {len(missing)} secondary-only; {len(natural_matches)} natural-key match(es)")
                    for row in natural_matches:
                        pk_value = {name: _display_value(row[name]) for name in s["primary_key"]}
                        nk_value = {
                            name: _display_value(row[name])
                            for name in s["natural_key"]
                        }
                        print(f"  NATURAL-KEY MATCH pk={pk_value} natural={nk_value}")
                    for row in missing:
                        pk_value = {name: _display_value(row[name]) for name in s["primary_key"]}
                        nk_columns = SAFE_NATURAL_KEY_COLUMNS.get(table, ())
                        nk_value = {
                            name: _display_value(row[name])
                            for name in nk_columns
                            if name in row
                        }
                        print(f"  SECONDARY-ONLY pk={pk_value} natural={nk_value}")
                print(
                    f"\nSummary: {total_missing} secondary-only row identity/identities; "
                    f"{total_natural_matches} rows match a primary natural key under a different primary key."
                )
                print("No database writes were issued.")
                return 0
    finally:
        await primary.close()
        await secondary.close()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--primary-host", default=None)
    parser.add_argument("--primary-port", type=int, default=None)
    parser.add_argument("--secondary-host", default=None)
    parser.add_argument("--secondary-port", type=int, default=None)
    args = parser.parse_args()
    if args.primary_host:
        os.environ["PRIMARY_HOST"] = args.primary_host
    if args.primary_port:
        os.environ["PRIMARY_PORT"] = str(args.primary_port)
    if args.secondary_host:
        os.environ["SECONDARY_HOST"] = args.secondary_host
    if args.secondary_port:
        os.environ["SECONDARY_PORT"] = str(args.secondary_port)
    primary_url = _read_url("PRIMARY_DATABASE_URL", ROOT / ".env", "127.0.0.1", 55432)
    secondary_url = _read_url(
        "SECONDARY_DATABASE_URL",
        ROOT / "backend" / ".env",
        "127.0.0.1",
        5432,
    )
    if _same_database(primary_url, secondary_url):
        parser.error(
            "Primary and secondary resolve to the same database. Set SECONDARY_DATABASE_URL "
            "to the secondary database before running the comparison."
        )
    try:
        raise SystemExit(asyncio.run(compare(primary_url, secondary_url)))
    except Exception as error:
        print(
            f"Comparison failed ({type(error).__name__}). Check database connectivity and URL configuration.",
            file=sys.stderr,
        )
        raise SystemExit(1) from None


if __name__ == "__main__":
    main()
