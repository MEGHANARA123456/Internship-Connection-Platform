"""Dry-run or apply an idempotent, non-destructive secondary-to-primary merge."""

import argparse
import asyncio
from datetime import date, datetime, time, timezone
import os
from pathlib import Path
import sys

from dotenv import dotenv_values
from sqlalchemy.engine import make_url


ROOT = Path(__file__).resolve().parents[1]

# Ordered by foreign-key dependencies. Interview Studio tables are intentionally
# excluded: the primary is authoritative for that feature.
TABLES = (
    "users",
    "student_profiles",
    "company_profiles",
    "internships",
    "applications",
    "resumes",
    "company_documents",
    "saved_internships",
    "interviews",
    "application_status_events",
    "application_events",
    "application_notes",
    "notifications",
    "email_messages",
    "audit_logs",
    "reports",
    "company_reviews",
    "conversations",
    "messages",
    "skill_attempts",
    "skill_badges",
    "student_learning_preferences",
    "student_bookmarks",
    "student_resource_progress",
)

NATURAL_KEYS = {
    "users": ("email",),
    "student_profiles": ("user_id",),
    "company_profiles": ("user_id",),
    "internships": ("company_id", "title", "deadline"),
    "applications": ("student_id", "internship_id"),
    "resumes": ("student_id",),
    "company_documents": ("stored_filename",),
    "saved_internships": ("student_id", "internship_id"),
    "company_reviews": ("student_id", "internship_id"),
    "student_learning_preferences": ("student_id",),
    "student_bookmarks": ("student_id", "resource_id"),
    "student_resource_progress": ("student_id", "resource_id"),
}

# Historical/event rows have no guaranteed unique natural key. Match their full
# content (after FK remapping) so reruns are idempotent without conflating events.
CONTENT_KEY_TABLES = {
    "interviews",
    "application_status_events",
    "application_events",
    "application_notes",
    "notifications",
    "email_messages",
    "audit_logs",
    "reports",
    "conversations",
    "messages",
    "skill_attempts",
    "skill_badges",
}

FOREIGN_KEYS = {
    "student_profiles": {"user_id": "users"},
    "company_profiles": {"user_id": "users"},
    "internships": {"company_id": "users"},
    "applications": {"student_id": "users", "internship_id": "internships"},
    "resumes": {"student_id": "users"},
    "company_documents": {"company_id": "users"},
    "saved_internships": {"student_id": "users", "internship_id": "internships"},
    "interviews": {"application_id": "applications", "scheduled_by": "users"},
    "application_status_events": {
        "application_id": "applications",
        "changed_by_user_id": "users",
    },
    "application_events": {"application_id": "applications", "actor_id": "users"},
    "application_notes": {
        "application_id": "applications",
        "author_user_id": "users",
    },
    "notifications": {"user_id": "users", "application_id": "applications"},
    "email_messages": {"user_id": "users", "application_id": "applications"},
    "audit_logs": {"actor_id": "users"},
    "reports": {
        "reporter_id": "users",
        "reported_user_id": "users",
        "internship_id": "internships",
    },
    "company_reviews": {
        "company_id": "users",
        "student_id": "users",
        "internship_id": "internships",
    },
    "conversations": {"student_id": "users", "company_id": "users"},
    "messages": {"conversation_id": "conversations", "sender_id": "users"},
    "skill_attempts": {"student_id": "users"},
    "skill_badges": {"student_id": "users", "attempt_id": "skill_attempts"},
    "student_learning_preferences": {"student_id": "users"},
    "student_bookmarks": {"student_id": "users"},
    "student_resource_progress": {"student_id": "users"},
}

USER_ONE_TIME_FIELDS = {
    "verification_token",
    "verification_token_expires_at",
    "reset_token",
    "reset_token_expires_at",
    "mfa_otp",
    "mfa_otp_expires_at",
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


def _quote(name: str) -> str:
    return '"' + name.replace('"', '""') + '"'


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


async def _metadata(connection, table: str) -> tuple[list[str], tuple[str, ...]]:
    columns = await connection.fetch(
        """
        SELECT column_name FROM information_schema.columns
        WHERE table_schema='public' AND table_name=$1 ORDER BY ordinal_position
        """,
        table,
    )
    primary = await connection.fetch(
        """
        SELECT kcu.column_name
        FROM information_schema.table_constraints tc
        JOIN information_schema.key_column_usage kcu
          ON tc.constraint_name=kcu.constraint_name
         AND tc.table_schema=kcu.table_schema
         AND tc.table_name=kcu.table_name
        WHERE tc.table_schema='public' AND tc.table_name=$1
          AND tc.constraint_type='PRIMARY KEY'
        ORDER BY kcu.ordinal_position
        """,
        table,
    )
    return [row["column_name"] for row in columns], tuple(row["column_name"] for row in primary)


def _freeze(value):
    if isinstance(value, dict):
        return tuple(sorted((key, _freeze(item)) for key, item in value.items()))
    if isinstance(value, (list, tuple)):
        return tuple(_freeze(item) for item in value)
    if isinstance(value, (datetime, date)):
        return value.isoformat()
    return value


def _signature(row: dict, columns: tuple[str, ...]) -> tuple | None:
    if not columns or any(column not in row or row[column] is None for column in columns):
        return None
    return tuple(_freeze(row[column]) for column in columns)


def _content_signature(row: dict, columns: list[str]) -> tuple:
    return tuple(
        (column, _freeze(row[column]))
        for column in columns
        if column != "id" and column in row
    )


def _transform(table: str, source: dict, maps: dict[str, dict[object, object]]) -> dict:
    result = dict(source)
    for column, parent in FOREIGN_KEYS.get(table, {}).items():
        value = result.get(column)
        if value is not None:
            mapped = maps.get(parent, {}).get(value)
            if mapped is None:
                raise ValueError(f"{table} references a secondary row with no primary mapping")
            result[column] = mapped
    if table == "audit_logs":
        target_type = str(result.get("target_type") or "").casefold()
        parent = {
            "user": "users",
            "internship": "internships",
            "application": "applications",
        }.get(target_type)
        if parent and result.get("target_id") is not None:
            try:
                target_id = int(result["target_id"])
            except (TypeError, ValueError):
                target_id = None
            if target_id is not None:
                mapped_id = maps.get(parent, {}).get(target_id)
                if mapped_id is not None:
                    result["target_id"] = str(mapped_id) if isinstance(result["target_id"], str) else mapped_id
    if table == "users":
        for field in USER_ONE_TIME_FIELDS:
            if field in result:
                result[field] = None
    return result


def _prospective_next_id(rows: list[dict], column: str = "id") -> int:
    return max((int(row[column]) for row in rows if row.get(column) is not None), default=0) + 1


async def _insert(connection, table: str, row: dict, *, generated_id: bool):
    values = dict(row)
    if generated_id:
        values.pop("id", None)
    names = list(values)
    qnames = ", ".join(_quote(name) for name in names)
    placeholders = ", ".join(f"${index}" for index in range(1, len(names) + 1))
    returning = " RETURNING id" if "id" in row else ""
    query = (
        f"INSERT INTO public.{_quote(table)} ({qnames}) "
        f"VALUES ({placeholders}){returning}"
    )
    args = [values[name] for name in names]
    if returning:
        return await connection.fetchval(query, *args)
    await connection.execute(query, *args)
    return None


async def _reset_sequence(connection, table: str, columns: list[str]) -> None:
    if "id" not in columns:
        return
    sequence = await connection.fetchval(
        "SELECT pg_get_serial_sequence($1, 'id')",
        f"public.{table}",
    )
    if not sequence:
        return
    qtable = _quote(table)
    await connection.execute(
        "SELECT setval($1::regclass, "
        f"COALESCE((SELECT max(id) FROM public.{qtable}), 1), "
        f"(SELECT count(*) > 0 FROM public.{qtable}))",
        sequence,
    )


async def _merge(primary, secondary, *, apply: bool) -> dict[str, object]:
    maps: dict[str, dict[object, object]] = {}
    reports: list[dict[str, object]] = []
    primary_rows: dict[str, list[dict]] = {}
    source_rows: dict[str, list[dict]] = {}
    primary_columns: dict[str, list[str]] = {}
    secondary_columns: dict[str, list[str]] = {}

    for table in TABLES:
        pcols, _ = await _metadata(primary, table)
        scols, _ = await _metadata(secondary, table)
        primary_columns[table] = pcols
        secondary_columns[table] = scols
        if not pcols or not scols:
            reports.append({"table": table, "copy": 0, "skip": 0, "reason": "table missing"})
            continue
        common = [column for column in scols if column in pcols]
        source_rows[table] = [
            dict(row)
            for row in await secondary.fetch(
                f"SELECT {', '.join(_quote(column) for column in common)} "
                f"FROM public.{_quote(table)} ORDER BY "
                f"{', '.join(_quote(key) for key in (await _metadata(secondary, table))[1]) or '1'}"
            )
        ]
        primary_rows[table] = [
            dict(row)
            for row in await primary.fetch(
                f"SELECT {', '.join(_quote(column) for column in common)} "
                f"FROM public.{_quote(table)}"
            )
        ]

    next_ids = {
        table: _prospective_next_id(primary_rows.get(table, []))
        for table in TABLES
    }

    for table in TABLES:
        if table not in source_rows:
            continue
        pcols = primary_columns[table]
        scols = secondary_columns[table]
        source = source_rows[table]
        existing = primary_rows[table]
        pk = (await _metadata(secondary, table))[1]
        natural = tuple(key for key in NATURAL_KEYS.get(table, ()) if key in pcols and key in scols)
        if not natural and table not in CONTENT_KEY_TABLES:
            natural = pk
        key_for = (
            (lambda row: _content_signature(row, [column for column in scols if column in pcols]))
            if table in CONTENT_KEY_TABLES
            else (lambda row: _signature(row, natural))
        )
        existing_by_natural = {}
        for row in existing:
            key = key_for(row)
            if key is not None:
                existing_by_natural[key] = row
        existing_by_pk = {
            _signature(row, pk): row
            for row in existing
            if _signature(row, pk) is not None
        }
        id_map: dict[object, object] = {}
        maps[table] = id_map
        copied = skipped = email_conflicts = pk_conflicts = 0
        staged_keys: set[tuple] = set()

        for original in source:
            transformed = _transform(table, original, maps)
            signature = key_for(transformed)
            source_pk = _signature(original, pk)
            existing_match = existing_by_natural.get(signature) if signature is not None else None
            if existing_match is not None:
                if "id" in original and "id" in existing_match:
                    id_map[original["id"]] = existing_match["id"]
                skipped += 1
                if table == "users" and original.get("email"):
                    if original.get("id") != existing_match.get("id"):
                        email_conflicts += 1
                continue
            primary_key_collision = source_pk in existing_by_pk and source_pk is not None
            if primary_key_collision:
                pk_conflicts += 1
            if signature is not None and signature in staged_keys:
                skipped += 1
                continue

            if "id" in transformed:
                generated_id = primary_key_collision or table in {
                    "users",
                    "student_profiles",
                    "company_profiles",
                    "internships",
                    "applications",
                    "conversations",
                    "skill_attempts",
                }
            else:
                generated_id = False
            if generated_id:
                if apply:
                    inserted_id = await _insert(primary, table, transformed, generated_id=True)
                else:
                    inserted_id = next_ids[table]
                    next_ids[table] += 1
                if "id" in original:
                    id_map[original["id"]] = inserted_id
                transformed["id"] = inserted_id
            elif "id" in transformed:
                if apply:
                    try:
                        await _insert(primary, table, transformed, generated_id=False)
                    except Exception:
                        # Do not silently downgrade FK integrity failures into skips.
                        raise
                id_map[original["id"]] = transformed["id"]
            else:
                if apply:
                    await _insert(primary, table, transformed, generated_id=False)
            if signature is not None:
                staged_keys.add(signature)
                existing_by_natural[signature] = transformed
            if "id" in transformed:
                existing_by_pk[_signature(transformed, pk)] = transformed
            copied += 1

        reports.append(
            {
                "table": table,
                "source_rows": len(source),
                "copy": copied,
                "skip": skipped,
                "email_conflicts": email_conflicts,
                "primary_key_remaps": pk_conflicts,
                "reason": None,
            }
        )
        if apply and copied:
            await _reset_sequence(primary, table, pcols)

    return {
        "tables": reports,
        "maps": maps,
    }


async def run(primary_url: str, secondary_url: str, *, apply: bool) -> int:
    primary = await _connect(primary_url)
    secondary = await _connect(secondary_url)
    try:
        async with secondary.transaction(readonly=True):
            if apply:
                async with primary.transaction():
                    result = await _merge(primary, secondary, apply=True)
            else:
                async with primary.transaction(readonly=True):
                    result = await _merge(primary, secondary, apply=False)
        print("APPLY REPORT" if apply else "DRY-RUN REPORT (no writes)")
        print("Table | Source rows | Rows copied | Skipped | Email conflicts | PK remaps")
        for row in result["tables"]:
            print(
                f"{row['table']} | {row.get('source_rows', 0)} | "
                f"{row['copy']} | {row['skip']} | {row['email_conflicts']} | "
                f"{row.get('primary_key_remaps', 0)}"
                + (f" | {row['reason']}" if row["reason"] else "")
            )
        copied = sum(row["copy"] for row in result["tables"])
        skipped = sum(row["skip"] for row in result["tables"])
        email_conflicts = sum(row["email_conflicts"] for row in result["tables"])
        pk_remaps = sum(row.get("primary_key_remaps", 0) for row in result["tables"])
        print(
            f"Totals: {copied} row(s) copied, {skipped} existing row(s) skipped, "
            f"{email_conflicts} email conflict(s) mapped, {pk_remaps} primary-key remap(s)."
        )
        if not apply:
            print("No database writes were issued.")
        print(
            "Asset contents are not transferred by this database merge; "
            "resume/document/avatar objects must already exist in the primary storage backend."
        )
        return 0
    finally:
        await primary.close()
        await secondary.close()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true", help="Execute the merge; default is dry-run.")
    parser.add_argument(
        "--backup-confirmed",
        action="store_true",
        help="Confirm verified backups exist for both databases before applying.",
    )
    parser.add_argument("--primary-host", default=None)
    parser.add_argument("--primary-port", type=int, default=None)
    parser.add_argument("--secondary-host", default=None)
    parser.add_argument("--secondary-port", type=int, default=None)
    args = parser.parse_args()
    if args.apply and not args.backup_confirmed:
        parser.error("--apply requires --backup-confirmed.")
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
            "to the secondary database before running the merge."
        )
    try:
        raise SystemExit(asyncio.run(run(primary_url, secondary_url, apply=args.apply)))
    except Exception as error:
        print(
            f"Merge {'apply' if args.apply else 'dry-run'} failed "
            f"({type(error).__name__}); transaction was rolled back if applying.",
            file=sys.stderr,
        )
        raise SystemExit(1) from None


if __name__ == "__main__":
    main()
