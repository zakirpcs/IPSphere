"""Scheduled scans of IP blocks.

Operators and admins set a schedule on the IP blocks page: every few hours,
daily or weekly, for every block or a chosen few. A run is a normal "scan all
blocks" batch, so it shows the same progress card and can be stopped the same
way; its results update used/free counts, last-seen times and open ports.

`scheduler()` runs in the backend (one worker) and checks every 30 seconds.
If a scan of blocks is still running when the next run is due, that run is
skipped rather than queued. A run missed while the backend was down happens
once when it starts again.
"""

import asyncio
import logging
from datetime import datetime, time, timezone
from typing import Literal

from fastapi import APIRouter, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, Field, field_validator, model_validator

from . import audit, schedules, subnets
from .database import pool
from .schedules import next_run

log = logging.getLogger("ipsphere.scan_schedule")

router = APIRouter(prefix="/api/scan-schedule", tags=["Scheduled scans"])

TICK = 30  # seconds

MIGRATIONS = """
CREATE TABLE IF NOT EXISTS scan_schedule (
    id          INT PRIMARY KEY DEFAULT 1 CHECK (id = 1),   -- one row
    frequency   TEXT NOT NULL DEFAULT 'off' CHECK (frequency IN ('off', 'hourly', 'daily', 'weekly')),
    every_hours INT NOT NULL DEFAULT 6 CHECK (every_hours IN (1, 2, 3, 4, 6, 8, 12)),
    weekday     INT NOT NULL DEFAULT 0 CHECK (weekday BETWEEN 0 AND 6),   -- 0 = Monday
    at_time     TIME NOT NULL DEFAULT '01:00',
    tz          TEXT NOT NULL DEFAULT 'UTC',
    block_ids   INT[],                                   -- NULL: every block
    next_run    TIMESTAMPTZ,
    last_run    TIMESTAMPTZ,
    last_status TEXT,      -- running, completed, cancelled, failed, skipped
    last_detail TEXT,
    updated_by  TEXT,
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO scan_schedule (id) VALUES (1) ON CONFLICT DO NOTHING;
"""


def migrate() -> None:
    with pool.connection() as conn:
        conn.execute(MIGRATIONS)


def _get() -> dict:
    with pool.connection() as conn:
        return conn.execute("SELECT * FROM scan_schedule WHERE id = 1").fetchone()


def _set_result(status: str, detail: str | None, **extra) -> None:
    sets = ", ".join(["last_status = %s", "last_detail = %s"] + [f"{k} = %s" for k in extra])
    with pool.connection() as conn:
        conn.execute(f"UPDATE scan_schedule SET {sets} WHERE id = 1", (status, detail, *extra.values()))


def _claim_due() -> dict | None:
    """If a run is due, move next_run on (so it fires once) and return the schedule."""
    now = datetime.now(timezone.utc)
    with pool.connection() as conn:
        sched = conn.execute("SELECT * FROM scan_schedule WHERE id = 1 FOR UPDATE").fetchone()
        if sched["frequency"] == "off" or not sched["next_run"] or sched["next_run"] > now:
            return None
        conn.execute("UPDATE scan_schedule SET next_run = %s, last_run = %s WHERE id = 1",
                     (next_run(sched, now), now))
    return sched


def _load(block_ids: list[int] | None) -> list[dict]:
    """The blocks to scan. Chosen blocks deleted since are left out."""
    return subnets._load_blocks(block_ids)


async def _watch(batch: dict) -> None:
    """Record how the scheduled batch ended."""
    try:
        await batch["task"]
    except Exception:
        pass
    blocks = batch["blocks"]
    detail = (f"{sum(1 for b in blocks if b['status'] == 'completed')} of {len(blocks)} blocks · "
              f"{sum(b['scanned'] for b in blocks):,} addresses checked · {sum(b['active'] for b in blocks)} active")
    if batch.get("error"):
        detail += f" · {batch['error']}"
    await run_in_threadpool(_set_result, batch["status"], detail)
    await run_in_threadpool(audit.record, audit.SYSTEM, "scans", "Scheduled scan finished",
                            ", ".join(b["name"] for b in blocks), detail,
                            "failed" if batch["status"] == "failed" else "success")


async def run_due() -> None:
    sched = await run_in_threadpool(_claim_due)
    if not sched:
        return
    if subnets.batch_running():
        detail = "Skipped: a scan of IP blocks was still running"
        await run_in_threadpool(_set_result, "skipped", detail)
        await run_in_threadpool(audit.record, audit.SYSTEM, "scans", "Scheduled scan skipped", None, detail, "failed")
        return
    blocks = await run_in_threadpool(_load, sched["block_ids"])
    if not blocks:
        detail = "No IP blocks to scan" if sched["block_ids"] is None else "The chosen IP blocks no longer exist"
        await run_in_threadpool(_set_result, "failed", detail)
        await run_in_threadpool(audit.record, audit.SYSTEM, "scans", "Scheduled scan", None, detail, "failed")
        return
    batch = subnets.start_batch(blocks, scheduled=True)
    names = ", ".join(b["name"] for b in blocks)
    await run_in_threadpool(_set_result, "running", f"Scanning {len(blocks)} block{'s' if len(blocks) != 1 else ''}")
    await run_in_threadpool(audit.record, audit.SYSTEM, "scans", "Started scheduled scan", names,
                            schedules.describe(sched))
    asyncio.create_task(_watch(batch))


async def scheduler() -> None:
    """Started in the app lifespan; cancelled at shutdown."""
    # A run left "running" by a restart can't finish any more.
    await run_in_threadpool(_clear_interrupted)
    while True:
        try:
            await run_due()
        except asyncio.CancelledError:
            raise
        except Exception:
            log.exception("Scan scheduler check failed")
        await asyncio.sleep(TICK)


def _clear_interrupted() -> None:
    with pool.connection() as conn:
        conn.execute("""UPDATE scan_schedule SET last_status = 'cancelled',
                               last_detail = 'Stopped: the backend restarted during the scan'
                        WHERE id = 1 AND last_status = 'running'""")


# ---------------------------------------------------------------- API

class ScanScheduleIn(BaseModel):
    frequency: Literal["off", "hourly", "daily", "weekly"]
    every_hours: int = 6
    weekday: int = Field(0, ge=0, le=6)
    at_time: time
    tz: str = Field("UTC", max_length=64)
    block_ids: list[int] | None = Field(None, max_length=1000)   # None: every block

    @field_validator("tz")
    @classmethod
    def known_zone(cls, v: str) -> str:
        return schedules.check_zone(v)

    @field_validator("at_time")
    @classmethod
    def whole_minutes(cls, v: time) -> time:
        return v.replace(second=0, microsecond=0, tzinfo=None)

    @field_validator("every_hours")
    @classmethod
    def divides_day(cls, v: int) -> int:
        if v not in schedules.EVERY_HOURS:
            raise ValueError(f"Choose one of {', '.join(map(str, schedules.EVERY_HOURS))} hours")
        return v

    @model_validator(mode="after")
    def some_blocks(self):
        if self.block_ids is not None:
            self.block_ids = sorted(set(self.block_ids))
            if not self.block_ids:
                raise ValueError("Choose at least one IP block, or scan every block")
        return self


def _out(s: dict) -> dict:
    return {k: s[k] for k in ("frequency", "every_hours", "weekday", "tz", "block_ids", "next_run", "last_run",
                              "last_status", "last_detail", "updated_by", "updated_at")} \
        | {"at_time": s["at_time"].strftime("%H:%M")}


def _text(s: dict, names: dict[int, str]) -> str:
    which = "every block" if s["block_ids"] is None else ", ".join(names.get(i, f"#{i}") for i in s["block_ids"])
    return f"{schedules.describe(s)}; {which}"


@router.get("")
def get_schedule():
    return _out(_get())


@router.put("")
def update_schedule(req: ScanScheduleIn, request: Request):
    new = req.model_dump()
    with pool.connection() as conn:
        names = {r["id"]: r["name"] for r in conn.execute("SELECT id, name FROM subnets").fetchall()}
        if new["block_ids"] is not None and not set(new["block_ids"]) <= set(names):
            raise HTTPException(404, "One or more chosen IP blocks do not exist")
        before = conn.execute("SELECT * FROM scan_schedule WHERE id = 1 FOR UPDATE").fetchone()
        sched = conn.execute(
            """UPDATE scan_schedule SET frequency = %s, every_hours = %s, weekday = %s, at_time = %s, tz = %s,
                      block_ids = %s, next_run = %s, updated_by = %s, updated_at = now()
               WHERE id = 1 RETURNING *""",
            (new["frequency"], new["every_hours"], new["weekday"], new["at_time"], new["tz"], new["block_ids"],
             next_run(new, datetime.now(timezone.utc)), request.state.user["username"]),
        ).fetchone()
    audit.note(target="Scan schedule", detail=f"{_text(before, names)} → {_text(sched, names)}")
    return _out(sched)
