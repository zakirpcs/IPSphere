"""Database backups, made and downloaded from the web UI (admins only).

A backup is a plain-SQL `pg_dump`, gzipped, kept in BACKUP_DIR on the server.
The newest BACKUP_KEEP are kept; older ones are deleted when a new one is made.
It is written with --clean --if-exists, so restoring it replaces what is in
the database with the backup's contents:

  gunzip -c ipsphere-....sql.gz | docker compose exec -T db \\
      sh -c 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"'

Sessions and sign-in lockouts are left out (their tables are, their rows
aren't): after a restore everyone signs in again. User accounts, password
hashes and saved SSH host keys are included, so treat a backup file like the
database itself.

Restoring is deliberately not offered in the UI: one click would replace
every record, including the user accounts.

Scheduled backups: admins set daily or weekly, a time and a time zone on the
Backup page. `scheduler()` runs in the backend (one worker, see the systemd
unit) and checks every 30 seconds. A run missed while the backend was down
happens once when it starts again. Scheduled files end in -auto.
"""

import asyncio
import gzip
import logging
import os
import re
import shutil
import subprocess
import threading
from datetime import datetime, time, timezone
from pathlib import Path
from typing import Literal

from fastapi import APIRouter, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse
from psycopg.conninfo import conninfo_to_dict
from pydantic import BaseModel, Field, field_validator

from . import audit, schedules
from .database import DATABASE_URL, pool
from .schedules import next_run

log = logging.getLogger("ipsphere.backup")

router = APIRouter(prefix="/api/backups", tags=["Backups"])

# Docker: a volume at /app/backups. systemd (RHEL 9): StateDirectory=ipsphere.
BACKUP_DIR = Path(os.getenv("BACKUP_DIR") or (
    os.path.join(os.environ["STATE_DIRECTORY"], "backups") if os.getenv("STATE_DIRECTORY") else "/app/backups"))
DEFAULT_KEEP = max(1, int(os.getenv("BACKUP_KEEP", "14")))  # until set on the Backup page
TIMEOUT = 600  # seconds
TICK = 30      # seconds between schedule checks
NAME_RE = re.compile(r"ipsphere-\d{8}-\d{6}(-auto)?\.sql\.gz")
PREFIX = "ipsphere-"
# Rows not worth restoring: live sessions and lockout counters.
SKIP_DATA = ("sessions", "login_attempts")
# pg_dump 17 writes this setting, which a PostgreSQL 16 server rejects.
NEWER_ONLY_SETTINGS = (b"SET transaction_timeout = ",)

MIGRATIONS = f"""
CREATE TABLE IF NOT EXISTS backup_schedule (
    id          INT PRIMARY KEY DEFAULT 1 CHECK (id = 1),   -- one row
    frequency   TEXT NOT NULL DEFAULT 'off' CHECK (frequency IN ('off', 'daily', 'weekly')),
    weekday     INT NOT NULL DEFAULT 0 CHECK (weekday BETWEEN 0 AND 6),   -- 0 = Monday
    at_time     TIME NOT NULL DEFAULT '02:00',
    tz          TEXT NOT NULL DEFAULT 'UTC',
    keep        INT NOT NULL DEFAULT {DEFAULT_KEEP} CHECK (keep BETWEEN 1 AND 365),
    next_run    TIMESTAMPTZ,
    last_run    TIMESTAMPTZ,
    last_status TEXT,
    last_error  TEXT,
    updated_by  TEXT,
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO backup_schedule (id) VALUES (1) ON CONFLICT DO NOTHING;
"""

_lock = threading.Lock()


def migrate() -> None:
    with pool.connection() as conn:
        conn.execute(MIGRATIONS)


def _schedule() -> dict:
    with pool.connection() as conn:
        return conn.execute("SELECT * FROM backup_schedule WHERE id = 1").fetchone()


def _info(path: Path) -> dict:
    st = path.stat()
    return {"name": path.name, "size": st.st_size, "scheduled": path.name.endswith("-auto.sql.gz"),
            "created": datetime.fromtimestamp(st.st_mtime, timezone.utc).isoformat()}


def _backups() -> list[Path]:
    """Newest first. Ordered by name, which starts with the UTC time it was made."""
    if not BACKUP_DIR.is_dir():
        return []
    return sorted((p for p in BACKUP_DIR.iterdir() if NAME_RE.fullmatch(p.name)), key=lambda p: p.name[:24], reverse=True)


def _path(name: str) -> Path:
    # Only names this module makes: nothing else on disk can be read or deleted.
    if not NAME_RE.fullmatch(name):
        raise HTTPException(404, "Backup not found")
    path = BACKUP_DIR / name
    if not path.is_file():
        raise HTTPException(404, "Backup not found")
    return path


def _pg_env() -> dict:
    """Connection settings as libpq variables, so the password isn't on a command line."""
    params = conninfo_to_dict(DATABASE_URL)
    env = {k: v for k, v in os.environ.items() if not k.startswith("PG")}
    names = {"host": "PGHOST", "port": "PGPORT", "user": "PGUSER", "password": "PGPASSWORD",
             "dbname": "PGDATABASE", "sslmode": "PGSSLMODE"}
    env.update({var: str(params[key]) for key, var in names.items() if params.get(key)})
    return env


def _dump(target: Path) -> None:
    pg_dump = shutil.which("pg_dump")
    if not pg_dump:
        raise HTTPException(500, "pg_dump is not installed on the server")
    cmd = [pg_dump, "--format=plain", "--clean", "--if-exists", "--no-owner", "--no-privileges",
           *(f"--exclude-table-data={t}" for t in SKIP_DATA)]
    partial = target.with_name(target.name + ".partial")
    try:
        with subprocess.Popen(cmd, env=_pg_env(), stdout=subprocess.PIPE, stderr=subprocess.PIPE) as proc, \
                gzip.open(partial, "wb", compresslevel=6) as out:
            timer = threading.Timer(TIMEOUT, proc.kill)
            timer.start()
            try:
                for line in proc.stdout:
                    if not line.startswith(NEWER_ONLY_SETTINGS):
                        out.write(line)
                err = proc.stderr.read().decode(errors="replace").strip()
                code = proc.wait()
            finally:
                timer.cancel()
        if code != 0:
            raise HTTPException(500, f"pg_dump failed: {err[-300:] or f'exit code {code}'}")
        partial.rename(target)
    finally:
        partial.unlink(missing_ok=True)


def _prune(keep: int) -> int:
    old = _backups()[keep:]
    for path in old:
        path.unlink(missing_ok=True)
    return len(old)


def make_backup(scheduled: bool = False) -> tuple[dict, int]:
    """Write a new backup and prune old ones. Returns (info, number removed)."""
    if not _lock.acquire(blocking=False):
        raise HTTPException(409, "A backup is already being made. Try again in a moment.")
    try:
        try:
            BACKUP_DIR.mkdir(parents=True, exist_ok=True)
        except OSError as e:
            raise HTTPException(500, f"Backup folder {BACKUP_DIR} can't be created: {e.strerror}")
        name = f"{PREFIX}{datetime.now(timezone.utc):%Y%m%d-%H%M%S}{'-auto' if scheduled else ''}.sql.gz"
        target = BACKUP_DIR / name
        if target.exists():
            raise HTTPException(409, "A backup was made this second. Try again in a moment.")
        _dump(target)
        removed = _prune(_schedule()["keep"])
        return _info(target), removed
    finally:
        _lock.release()


def _describe(info: dict, removed: int) -> str:
    return f"{info['size']:,} bytes" + (f", {removed} older removed" if removed else "")


# ---------------------------------------------------------------- schedule

def _run_scheduled() -> None:
    try:
        info, removed = make_backup(scheduled=True)
    except HTTPException as e:
        if e.status_code == 409:   # a manual backup is running: try again on the next tick
            return
        error = e.detail
        log.error("Scheduled backup failed: %s", error)
        status, name, detail = "failed", None, str(error)[:1000]
    except Exception as e:
        error = e.detail if isinstance(e, HTTPException) else str(e) or type(e).__name__
        log.error("Scheduled backup failed: %s", error)
        status, name, detail = "failed", None, str(error)[:1000]
    else:
        status, name, detail = "success", info["name"], _describe(info, removed)
    now = datetime.now(timezone.utc)
    with pool.connection() as conn:
        sched = conn.execute("SELECT * FROM backup_schedule WHERE id = 1 FOR UPDATE").fetchone()
        conn.execute(
            """UPDATE backup_schedule SET last_run = %s, last_status = %s, last_error = %s, next_run = %s
               WHERE id = 1""",
            (now, status, None if status == "success" else detail, next_run(sched, now)),
        )
    audit.record(audit.SYSTEM, "backups", "Scheduled backup", name, detail, "success" if status == "success" else "failed")


def _due() -> bool:
    sched = _schedule()
    return bool(sched["frequency"] != "off" and sched["next_run"] and sched["next_run"] <= datetime.now(timezone.utc))


async def scheduler() -> None:
    """Started in the app lifespan; cancelled at shutdown."""
    while True:
        try:
            if await run_in_threadpool(_due):
                await run_in_threadpool(_run_scheduled)
        except asyncio.CancelledError:
            raise
        except Exception:
            log.exception("Backup scheduler check failed")
        await asyncio.sleep(TICK)


class ScheduleIn(BaseModel):
    frequency: Literal["off", "daily", "weekly"]
    weekday: int = Field(0, ge=0, le=6)
    at_time: time
    tz: str = Field("UTC", max_length=64)
    keep: int = Field(..., ge=1, le=365)

    @field_validator("tz")
    @classmethod
    def known_zone(cls, v: str) -> str:
        return schedules.check_zone(v)

    @field_validator("at_time")
    @classmethod
    def whole_minutes(cls, v: time) -> time:
        return v.replace(second=0, microsecond=0, tzinfo=None)


def _schedule_out(sched: dict) -> dict:
    return {k: sched[k] for k in ("frequency", "weekday", "tz", "keep", "next_run", "last_run",
                                  "last_status", "last_error", "updated_by", "updated_at")} \
        | {"at_time": sched["at_time"].strftime("%H:%M")}


def _schedule_text(s: dict) -> str:
    return f"{schedules.describe(s)}, keep {s['keep']}"


# ---------------------------------------------------------------- endpoints

@router.get("")
def list_backups():
    return {"backups": [_info(p) for p in _backups()], "schedule": _schedule_out(_schedule()),
            "directory": str(BACKUP_DIR)}


@router.post("", status_code=201)
def create_backup():
    info, removed = make_backup()
    audit.note(target=info["name"], detail=_describe(info, removed))
    return info


@router.put("/schedule")
def update_schedule(req: ScheduleIn, request: Request):
    new = req.model_dump()
    with pool.connection() as conn:
        before = conn.execute("SELECT * FROM backup_schedule WHERE id = 1 FOR UPDATE").fetchone()
        nxt = next_run(new, datetime.now(timezone.utc))
        sched = conn.execute(
            """UPDATE backup_schedule SET frequency = %s, weekday = %s, at_time = %s, tz = %s, keep = %s,
                      next_run = %s, updated_by = %s, updated_at = now()
               WHERE id = 1 RETURNING *""",
            (new["frequency"], new["weekday"], new["at_time"], new["tz"], new["keep"], nxt,
             request.state.user["username"]),
        ).fetchone()
    removed = _prune(sched["keep"]) if sched["keep"] < before["keep"] else 0
    audit.note(target="Backup schedule",
               detail=f"{_schedule_text(before)} → {_schedule_text(sched)}" + (f"; {removed} older backups removed" if removed else ""))
    return _schedule_out(sched)


@router.get("/{name}")
def download_backup(name: str):
    path = _path(name)
    audit.note(target=name)
    return FileResponse(path, media_type="application/gzip", filename=name)


@router.delete("/{name}", status_code=204)
def delete_backup(name: str):
    _path(name).unlink(missing_ok=True)
    audit.note(target=name)
