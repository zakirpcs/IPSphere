"""Activity log: who did what, when, from where, and whether it worked.

`track` wraps every request in the auth middleware, so any new write endpoint is
logged without touching it. Handlers add a readable target and details with
`note()`. Request bodies are never read here, so passwords and discovery
credentials can't reach the log: only what a handler passes to `note()` is kept.

The API has no way to edit or delete entries. Old ones are pruned after
ACTIVITY_RETENTION_DAYS (0 keeps them forever). Someone with direct database
access can still change them, so this is accountability, not tamper-proofing.
"""

import csv
import io
import logging
import os
import re
import time
from contextvars import ContextVar
from datetime import datetime
from typing import Literal, NamedTuple

from fastapi import APIRouter, Query, Request, Response
from fastapi.concurrency import run_in_threadpool

from .database import pool

log = logging.getLogger("ipsphere.audit")

router = APIRouter(prefix="/api/activity", tags=["Activity log"])

RETENTION_DAYS = int(os.getenv("ACTIVITY_RETENTION_DAYS", "365"))
PRUNE_EVERY = 86400  # seconds
EXPORT_LIMIT = 100_000
SYSTEM = "system"
UNKNOWN = "(unknown)"
UNKNOWN_USER = "(unknown user)"

Outcome = Literal["success", "failed", "denied"]

MIGRATIONS = """
CREATE TABLE IF NOT EXISTS activity_log (
    id       BIGSERIAL PRIMARY KEY,
    at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    username TEXT NOT NULL,          -- text, not a key: entries outlive the user
    ip       TEXT,
    category TEXT NOT NULL,
    action   TEXT NOT NULL,
    target   TEXT,
    detail   TEXT,
    outcome  TEXT NOT NULL CHECK (outcome IN ('success', 'failed', 'denied'))
);
CREATE INDEX IF NOT EXISTS activity_log_at_idx ON activity_log (at DESC);
"""


class Entry(NamedTuple):
    method: str
    pattern: re.Pattern
    category: str
    action: str


def _entry(method: str, path: str, category: str, action: str) -> Entry:
    return Entry(method, re.compile(re.sub(r"{id}", "[^/]+", path) + "$"), category, action)


ENTRIES = [
    _entry("POST", "/api/auth/login", "auth", "Sign-in"),
    _entry("POST", "/api/auth/logout", "auth", "Signed out"),
    _entry("POST", "/api/auth/password", "auth", "Changed own password"),
    _entry("POST", "/api/users", "users", "Added user"),
    _entry("PUT", "/api/users/{id}", "users", "Edited user"),
    _entry("DELETE", "/api/users/{id}", "users", "Deleted user"),
    _entry("POST", "/api/users/{id}/reset-password", "users", "Reset password"),
    _entry("POST", "/api/users/{id}/unlock", "users", "Unlocked user"),
    _entry("POST", "/api/users/{id}/sign-out", "users", "Signed user out"),
    _entry("POST", "/api/scans", "scans", "Started scan"),
    _entry("POST", "/api/scans/{id}/cancel", "scans", "Stopped scan"),
    _entry("POST", "/api/subnets/scan-all", "scans", "Started scan of all blocks"),
    _entry("POST", "/api/subnets/scan-all/cancel", "scans", "Stopped scan of all blocks"),
    _entry("PUT", "/api/scan-schedule", "scans", "Changed scan schedule"),
    _entry("POST", "/api/alerts/acknowledge", "alerts", "Acknowledged alerts"),
    _entry("PUT", "/api/alerts/settings", "alerts", "Changed alert settings"),
    _entry("POST", "/api/alerts/settings/test", "alerts", "Sent test alert"),
    _entry("POST", "/api/subnets", "blocks", "Added IP block"),
    _entry("PUT", "/api/subnets/{id}", "blocks", "Edited IP block"),
    _entry("DELETE", "/api/subnets/{id}", "blocks", "Deleted IP block"),
    _entry("POST", "/api/service-types", "service-types", "Added service type"),
    _entry("PUT", "/api/service-types/{id}", "service-types", "Edited service type"),
    _entry("DELETE", "/api/service-types/{id}", "service-types", "Deleted service type"),
    _entry("POST", "/api/hosts/bulk", "inventory", "Saved hosts"),
    _entry("POST", "/api/hosts/bulk-edit", "inventory", "Bulk edited hosts"),
    _entry("POST", "/api/hosts/import/check", "inventory", "Checked hosts import"),
    _entry("POST", "/api/hosts/import", "inventory", "Imported hosts"),
    _entry("PUT", "/api/hosts/{id}", "inventory", "Edited host"),
    _entry("DELETE", "/api/hosts/{id}", "inventory", "Deleted host"),
    _entry("POST", "/api/hosts/{id}/dependencies", "dependencies", "Added dependency"),
    _entry("PUT", "/api/dependencies/{id}", "dependencies", "Edited dependency"),
    _entry("DELETE", "/api/dependencies/{id}", "dependencies", "Deleted dependency"),
    _entry("POST", "/api/hosts/{id}/discover", "dependencies", "Ran discovery"),
    _entry("GET", "/api/hosts/export.csv", "exports", "Exported inventory"),
    _entry("GET", "/api/subnets/{id}/ips.csv", "exports", "Exported IP block"),
    _entry("GET", "/api/activity/export.csv", "exports", "Exported activity log"),
    _entry("POST", "/api/saved-filters", "filters", "Saved filter"),
    _entry("PUT", "/api/saved-filters/{id}", "filters", "Changed saved filter"),
    _entry("DELETE", "/api/saved-filters/{id}", "filters", "Deleted saved filter"),
    _entry("POST", "/api/backups", "backups", "Created backup"),
    _entry("PUT", "/api/backups/schedule", "backups", "Changed backup schedule"),
    _entry("GET", "/api/backups/{id}", "backups", "Downloaded backup"),
    _entry("DELETE", "/api/backups/{id}", "backups", "Deleted backup"),
]
LOGIN_PATH = "/api/auth/login"
SAFE_METHODS = {"GET", "HEAD", "OPTIONS"}


def classify(method: str, path: str) -> Entry | None:
    """The log entry for a request. Unlisted writes still get a generic one."""
    for entry in ENTRIES:
        if entry.method == method and entry.pattern.match(path):
            return entry
    return None if method in SAFE_METHODS else Entry(method, re.compile(""), "other", f"{method} {path[:200]}")


# ---------------------------------------------------------------- writing

_note: ContextVar[dict | None] = ContextVar("audit_note", default=None)
_last_prune = 0.0


def note(**fields) -> None:
    """Add target=, detail= or actor= to the entry for the current request.

    Works from sync handlers: threads get a copy of the context, but the dict
    inside it is the same object the middleware reads afterwards.
    """
    current = _note.get()
    if current is not None:
        current.update(fields)


def _show(value) -> str:
    text = "empty" if value in (None, "") else str(value)
    return text if len(text) <= 80 else text[:77] + "…"


def changes(before: dict, after: dict) -> str:
    """'owner: a → b, role: empty → App' for the fields that really changed."""
    diffs = [f"{k}: {_show(before.get(k))} → {_show(v)}" for k, v in after.items()
             if (before.get(k) or None) != (v or None) and str(before.get(k)) != str(v)]
    return ", ".join(diffs) or "No changes"


def client_ip(request: Request) -> str:
    # The backend isn't published: only nginx reaches it, and nginx sets this.
    return request.headers.get("x-real-ip") or (request.client.host if request.client else "unknown")


def record(username: str, category: str, action: str, target: str | None = None,
           detail: str | None = None, outcome: Outcome = "success", ip: str | None = None) -> None:
    """Never raises: a logging problem must not fail the user's action."""
    global _last_prune
    try:
        with pool.connection() as conn:
            conn.execute(
                """INSERT INTO activity_log (username, ip, category, action, target, detail, outcome)
                   VALUES (%s, %s, %s, %s, %s, %s, %s)""",
                (username, ip, category, action, target and target[:256], detail and detail[:1000], outcome),
            )
            if RETENTION_DAYS and time.monotonic() - _last_prune > PRUNE_EVERY:
                _last_prune = time.monotonic()
                conn.execute("DELETE FROM activity_log WHERE at < now() - make_interval(days => %s)", (RETENTION_DAYS,))
    except Exception:
        log.exception("Could not record activity: %s %s", username, action)


async def track(request: Request, call_next, user: dict | None):
    """Run the request and log it, with the outcome taken from the response."""
    method, path = request.method, request.scope["path"]
    entry = classify(method, path)
    if entry is None:
        return await call_next(request)

    noted: dict = {}
    token = _note.set(noted)

    def write(status: int) -> None:
        # Login logs itself only once it knows who it's about. Malformed requests
        # and repeats during a lockout would let anyone fill the log for free.
        if path == LOGIN_PATH and "actor" not in noted:
            return
        record(noted.get("actor") or (user and user["username"]) or UNKNOWN, entry.category, entry.action,
               noted.get("target"), noted.get("detail") or (f"HTTP {status}" if status >= 400 else None),
               "success" if status < 400 else "failed", client_ip(request))

    try:
        response = await call_next(request)
    except Exception:
        await run_in_threadpool(write, 500)
        raise
    finally:
        _note.reset(token)
    await run_in_threadpool(write, response.status_code)
    return response


async def denied(request: Request, user: dict, reason: str) -> None:
    """Log a refused request. Unlike `track`, this covers reads as well."""
    method, path = request.method, request.scope["path"]
    entry = classify(method, path)
    await run_in_threadpool(
        record, user["username"], entry.category if entry else "other", entry.action if entry else "Opened page",
        path[:256], reason, "denied", client_ip(request),
    )


# ---------------------------------------------------------------- reading (admin)

def _where(q, category, outcome, since, until) -> tuple[str, list]:
    where, params = [], []
    if q and q.strip():
        like = "%" + re.sub(r"([%_\\])", r"\\\1", q.strip()) + "%"
        where.append("(username ILIKE %s OR action ILIKE %s OR target ILIKE %s OR detail ILIKE %s OR ip ILIKE %s)")
        params += [like] * 5
    for clause, value in (("category = %s", category), ("outcome = %s", outcome), ("at >= %s", since), ("at < %s", until)):
        if value:
            where.append(clause)
            params.append(value)
    return (" WHERE " + " AND ".join(where) if where else ""), params


COLUMNS = "id, at, username, ip, category, action, target, detail, outcome"


@router.get("")
def list_activity(q: str | None = None, category: str | None = None, outcome: Outcome | None = None,
                  since: datetime | None = None, until: datetime | None = None,
                  limit: int = Query(50, ge=1, le=200), offset: int = Query(0, ge=0)):
    where, params = _where(q, category, outcome, since, until)
    with pool.connection() as conn:
        total = conn.execute(f"SELECT count(*) AS n FROM activity_log{where}", params).fetchone()["n"]
        items = conn.execute(
            f"SELECT {COLUMNS} FROM activity_log{where} ORDER BY at DESC, id DESC LIMIT %s OFFSET %s",
            [*params, limit, offset],
        ).fetchall()
    return {"total": total, "limit": limit, "offset": offset, "items": items}


def csv_cell(value) -> str:
    """Stop spreadsheets running a logged value as a formula: targets and details
    can hold text anyone typed into a form."""
    text = "" if value is None else str(value)
    return "'" + text if text[:1] in ("=", "+", "-", "@", "\t", "\r") else text


@router.get("/export.csv")
def export_activity(q: str | None = None, category: str | None = None, outcome: Outcome | None = None,
                    since: datetime | None = None, until: datetime | None = None):
    where, params = _where(q, category, outcome, since, until)
    with pool.connection() as conn:
        rows = conn.execute(
            f"SELECT at, username, ip, category, action, target, detail, outcome FROM activity_log{where} "
            "ORDER BY at DESC, id DESC LIMIT %s", [*params, EXPORT_LIMIT],
        ).fetchall()
    out = io.StringIO()
    writer = csv.writer(out)
    writer.writerow(["time_utc", "user", "address", "category", "action", "target", "details", "result"])
    for r in rows:
        writer.writerow([r["at"].isoformat(), *(csv_cell(r[k]) for k in
                         ("username", "ip", "category", "action", "target", "detail", "outcome"))])
    return Response(out.getvalue(), media_type="text/csv",
                    headers={"Content-Disposition": 'attachment; filename="ipsphere-activity.csv"'})


def migrate() -> None:
    with pool.connection() as conn:
        conn.execute(MIGRATIONS)
