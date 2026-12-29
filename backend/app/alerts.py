"""Change alerts: what a scan found different from the scans before it.

Kinds, compared per address on every finished scan (manual or scheduled):
  new_device   - answered now, isn't in the inventory, and was silent at the
                 previous scan of that address. An address scanned for the
                 first time is the baseline, so a first scan raises nothing.
  host_down    - an active inventory host has missed `missed_scans` scans in a
                 row after having answered at some point (raised once).
  host_up      - that host answers again after a host_down.
  port_opened  - an inventory host that has answered before has new open ports.
  port_closed  - ports this scan probed that were open and aren't any more.

Alerts stay open until someone acknowledges them. A webhook (Slack, Mattermost,
Discord, or anything that takes a JSON POST) can be told about new ones.
"""

import json
import logging
import os
import re
import threading
import urllib.error
import urllib.request
from datetime import datetime, timezone
from typing import Literal
from urllib.parse import urlsplit

from fastapi import APIRouter, HTTPException, Query, Request
from pydantic import BaseModel, Field, field_validator

from . import audit
from .database import pool

log = logging.getLogger("ipsphere.alerts")

router = APIRouter(prefix="/api/alerts", tags=["Alerts"])

KINDS = {
    "new_device": "New device",
    "host_down": "Stopped responding",
    "host_up": "Responding again",
    "port_opened": "Ports opened",
    "port_closed": "Ports closed",
}
DEFAULT_KINDS = ["new_device", "host_down", "host_up", "port_opened"]
RETENTION_DAYS = int(os.getenv("ALERT_RETENTION_DAYS", "180"))
MISSED_CAP = 100          # scan_observations.missed stops counting here
WEBHOOK_TIMEOUT = 10      # seconds
WEBHOOK_LIST = 20         # alerts spelled out in one webhook message

MIGRATIONS = """
CREATE TABLE IF NOT EXISTS alerts (
    id               BIGSERIAL PRIMARY KEY,
    at               TIMESTAMPTZ NOT NULL DEFAULT now(),
    kind             TEXT NOT NULL,
    ip               INET NOT NULL,
    host_id          INT REFERENCES hosts(id) ON DELETE SET NULL,
    name             TEXT,           -- hostname at the time, from the inventory or reverse DNS
    detail           TEXT,
    scan             TEXT,           -- what the scan covered
    acknowledged_at  TIMESTAMPTZ,
    acknowledged_by  TEXT
);
CREATE INDEX IF NOT EXISTS alerts_at_idx ON alerts (at DESC);
CREATE INDEX IF NOT EXISTS alerts_open_idx ON alerts (at DESC) WHERE acknowledged_at IS NULL;

CREATE TABLE IF NOT EXISTS alert_settings (
    id                  INT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    kinds               TEXT[] NOT NULL,
    missed_scans        INT NOT NULL DEFAULT 2 CHECK (missed_scans BETWEEN 1 AND 10),
    webhook_url         TEXT,
    webhook_last_at     TIMESTAMPTZ,
    webhook_last_error  TEXT,
    updated_by          TEXT,
    updated_at          TIMESTAMPTZ
);
"""


def migrate() -> None:
    with pool.connection() as conn:
        conn.execute(MIGRATIONS)
        conn.execute("INSERT INTO alert_settings (id, kinds) VALUES (1, %s) ON CONFLICT DO NOTHING", (DEFAULT_KINDS,))
        has_missed = conn.execute(
            """SELECT 1 FROM information_schema.columns
               WHERE table_schema = current_schema() AND table_name = 'scan_observations' AND column_name = 'missed'""").fetchone()
        if not has_missed:
            # Addresses already silent count as long silent, so the first scan
            # after the upgrade doesn't report every one of them at once.
            conn.execute("ALTER TABLE scan_observations ADD COLUMN missed INT NOT NULL DEFAULT 0")
            conn.execute("UPDATE scan_observations SET missed = %s WHERE NOT alive", (MISSED_CAP,))


def settings(conn) -> dict:
    return conn.execute("SELECT * FROM alert_settings WHERE id = 1").fetchone()


# ---------------------------------------------------------------- detection

def snapshot(conn, ips: list[str]) -> dict:
    """What we knew about these addresses before the scan is recorded."""
    obs = {r["ip"]: r for r in conn.execute(
        """SELECT host(ip) AS ip, alive, missed, last_alive FROM scan_observations
           WHERE ip = ANY(%s::inet[])""", (ips,)).fetchall()}
    hosts = {r["ip"]: r for r in conn.execute(
        "SELECT id, host(ip) AS ip, hostname, status FROM hosts WHERE ip = ANY(%s::inet[])", (ips,)).fetchall()}
    ports: dict[int, set] = {}
    if hosts:
        for r in conn.execute("SELECT host_id, port, protocol FROM host_services WHERE host_id = ANY(%s)",
                              ([h["id"] for h in hosts.values()],)).fetchall():
            ports.setdefault(r["host_id"], set()).add((r["port"], r["protocol"]))
    return {"obs": obs, "hosts": hosts, "ports": ports}


def _port_text(items) -> str:
    return ", ".join(f"{p}/{proto}" for p, proto in sorted(items, key=lambda x: (x[1], x[0])))


def detect(conn, job, alive: dict, before: dict, probed: set) -> list[dict]:
    """Compare a finished scan with `before` and save the alerts it raises.

    `alive` maps each answering IP to its scan result; `probed` is the set of
    (port, protocol) pairs this scan tried. Returns the alerts saved.
    """
    s = settings(conn)
    kinds, need = set(s["kinds"]), s["missed_scans"]
    found = []

    def add(kind, ip, host, name, detail):
        if kind in kinds:
            found.append({"kind": kind, "ip": ip, "host_id": host["id"] if host else None,
                          "name": name, "detail": detail})

    for ip in job.checked:
        prev, host, now = before["obs"].get(ip), before["hosts"].get(ip), alive.get(ip)
        managed = host is not None and host["status"] != "decommissioned"
        watched = host is not None and host["status"] == "active"
        name = (host or {}).get("hostname") or (now or {}).get("hostname") or (prev or {}).get("hostname")

        if now and not managed and prev is not None and not prev["alive"]:
            ports = _port_text((x["port"], x["protocol"]) for x in now.get("services") or [])
            add("new_device", ip, host, name, "Not in the inventory"
                + (f" · MAC {now['mac']}" if now.get("mac") else "") + (f" · open ports: {ports}" if ports else ""))

        if watched and not now and prev is not None and prev["last_alive"] is not None:
            missed = (0 if prev["alive"] else prev["missed"]) + 1
            if missed == need:
                add("host_down", ip, host, name, f"No answer in {need} scan{'s' if need > 1 else ''} in a row")

        if watched and now and prev is not None and not prev["alive"] and prev["missed"] >= need \
                and prev["last_alive"] is not None:
            add("host_up", ip, host, name, "Answering again after a long silence" if prev["missed"] >= MISSED_CAP
                else f"Answering again after {prev['missed']} missed scans")

        # Compared with the ports stored when it last answered, so changes made
        # while a host was down are still reported when it comes back.
        if managed and now and prev is not None and prev["last_alive"] is not None:
            old = before["ports"].get(host["id"], set())
            new = {(x["port"], x["protocol"]) for x in now.get("services") or []}
            if new - old:
                add("port_opened", ip, host, name, _port_text(new - old))
            if (old & probed) - new:
                add("port_closed", ip, host, name, _port_text((old & probed) - new))

    if found:
        with conn.cursor() as cur:
            cur.executemany(
                "INSERT INTO alerts (kind, ip, host_id, name, detail, scan) VALUES (%s, %s, %s, %s, %s, %s)",
                [(a["kind"], a["ip"], a["host_id"], a["name"], a["detail"], job.targets_spec) for a in found])
    if RETENTION_DAYS > 0:
        conn.execute("DELETE FROM alerts WHERE at < now() - make_interval(days => %s)", (RETENTION_DAYS,))
    if found and s["webhook_url"]:
        threading.Thread(target=_deliver, args=(s["webhook_url"], found, job.targets_spec), daemon=True).start()
    return found


# ---------------------------------------------------------------- webhook

def _message(found: list[dict], scan: str | None) -> str:
    lines = [f"IPSphere: {len(found)} change{'s' if len(found) != 1 else ''} found by the scan of {scan}" if scan
             else "IPSphere test message: new alerts will be sent like this"]
    for a in found[:WEBHOOK_LIST]:
        who = f"{a['ip']} ({a['name']})" if a.get("name") else a["ip"]
        lines.append(f"• {KINDS[a['kind']]}: {who}" + (f" - {a['detail']}" if a.get("detail") else ""))
    if len(found) > WEBHOOK_LIST:
        lines.append(f"…and {len(found) - WEBHOOK_LIST} more on the Alerts page")
    text = "\n".join(lines)
    return text if len(text) <= 1900 else text[:1897] + "…"   # Discord's limit is 2,000


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """A webhook must answer itself: a redirect could point the request (and the
    alert data) at another host or an internal address, so it counts as a failure."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise urllib.error.HTTPError(req.full_url, code, f"redirect to {newurl} refused", headers, fp)


_opener = urllib.request.build_opener(_NoRedirect)


def _post(url: str, found: list[dict], scan: str | None) -> None:
    text = _message(found, scan)
    # "text" for Slack / Mattermost / Google Chat, "content" for Discord, "alerts" for scripts.
    body = json.dumps({"text": text, "content": text, "source": "IPSphere",
                       "alerts": [{**a, "kind_label": KINDS[a["kind"]]} for a in found]}).encode()
    req = urllib.request.Request(url, data=body, method="POST",
                                 headers={"Content-Type": "application/json", "User-Agent": "IPSphere"})
    with _opener.open(req, timeout=WEBHOOK_TIMEOUT) as res:
        res.read(1024)


def _deliver(url: str, found: list[dict], scan: str | None, log_failure: bool = True) -> str | None:
    """Send, record the outcome, and return the error (None when it worked)."""
    error = None
    try:
        _post(url, found, scan)
    except urllib.error.HTTPError as e:
        error = (f"The webhook redirected (HTTP {e.code}); use the final address instead"
                 if 300 <= e.code < 400 else f"The webhook answered HTTP {e.code}")
    except (urllib.error.URLError, OSError, ValueError) as e:
        error = f"Couldn't reach the webhook: {getattr(e, 'reason', e)}"
    with pool.connection() as conn:
        conn.execute("UPDATE alert_settings SET webhook_last_at = now(), webhook_last_error = %s WHERE id = 1",
                     (error,))
    if error and log_failure:   # a test from the page is logged with its request instead
        log.warning("Alert webhook failed: %s", error)
        audit.record(audit.SYSTEM, "alerts", "Sent alerts to webhook", scan, error, "failed")
    return error


# ---------------------------------------------------------------- API

ALERT_COLUMNS = """id, at, kind, host(ip) AS ip, host_id, name, detail, scan, acknowledged_at, acknowledged_by"""


def _filters(state: str, kind: str | None, q: str | None) -> tuple[str, list]:
    where, args = [], []
    if state == "open":
        where.append("acknowledged_at IS NULL")
    elif state == "acknowledged":
        where.append("acknowledged_at IS NOT NULL")
    if kind:
        where.append("kind = %s")
        args.append(kind)
    if q and q.strip():
        like = "%" + re.sub(r"([%_\\])", r"\\\1", q.strip()) + "%"
        where.append("(host(ip) ILIKE %s OR name ILIKE %s OR detail ILIKE %s OR scan ILIKE %s)")
        args += [like] * 4
    return ("WHERE " + " AND ".join(where)) if where else "", args


@router.get("")
def list_alerts(state: Literal["open", "acknowledged", "all"] = "open",
                kind: Literal["new_device", "host_down", "host_up", "port_opened", "port_closed"] | None = None,
                q: str | None = Query(None, max_length=200),
                limit: int = Query(50, ge=1, le=500), offset: int = Query(0, ge=0)):
    where, args = _filters(state, kind, q)
    with pool.connection() as conn:
        total = conn.execute(f"SELECT count(*) AS n FROM alerts {where}", args).fetchone()["n"]
        items = conn.execute(f"SELECT {ALERT_COLUMNS} FROM alerts {where} ORDER BY at DESC, id DESC LIMIT %s OFFSET %s",
                             [*args, limit, offset]).fetchall()
        open_count = conn.execute("SELECT count(*) AS n FROM alerts WHERE acknowledged_at IS NULL").fetchone()["n"]
    return {"items": items, "total": total, "open": open_count, "kinds": KINDS}


@router.get("/count")
def open_count():
    with pool.connection() as conn:
        return {"open": conn.execute("SELECT count(*) AS n FROM alerts WHERE acknowledged_at IS NULL").fetchone()["n"]}


class AcknowledgeIn(BaseModel):
    ids: list[int] | None = Field(None, max_length=1000)
    all: bool = False        # every open alert, ids ignored


@router.post("/acknowledge")
def acknowledge(req: AcknowledgeIn, request: Request):
    if not req.all and not req.ids:
        raise HTTPException(400, "Choose the alerts to acknowledge")
    user = request.state.user["username"]
    with pool.connection() as conn:
        if req.all:
            n = conn.execute("""UPDATE alerts SET acknowledged_at = now(), acknowledged_by = %s
                                WHERE acknowledged_at IS NULL""", (user,)).rowcount
        else:
            n = conn.execute("""UPDATE alerts SET acknowledged_at = now(), acknowledged_by = %s
                                WHERE acknowledged_at IS NULL AND id = ANY(%s)""", (user, req.ids)).rowcount
    audit.note(target="All open alerts" if req.all else f"{n} alert{'s' if n != 1 else ''}")
    return {"acknowledged": n}


# ---- settings (admins: the webhook address can carry a secret token)

class SettingsIn(BaseModel):
    kinds: list[Literal["new_device", "host_down", "host_up", "port_opened", "port_closed"]] = Field(..., max_length=5)
    missed_scans: int = Field(..., ge=1, le=10)
    webhook_url: str | None = Field(None, max_length=2000)

    @field_validator("webhook_url")
    @classmethod
    def check_url(cls, v):
        v = (v or "").strip()
        if not v:
            return None
        parts = urlsplit(v)
        if parts.scheme not in ("http", "https") or not parts.netloc:
            raise ValueError("The webhook must be an http:// or https:// address")
        return v


def _settings_out(s: dict) -> dict:
    return {k: s[k] for k in ("kinds", "missed_scans", "webhook_url", "webhook_last_at",
                              "webhook_last_error", "updated_by", "updated_at")} | {"all_kinds": KINDS}


@router.get("/settings")
def get_settings():
    with pool.connection() as conn:
        return _settings_out(settings(conn))


@router.put("/settings")
def put_settings(req: SettingsIn, request: Request):
    kinds = [k for k in KINDS if k in req.kinds]   # stable order, no duplicates
    with pool.connection() as conn:
        old = settings(conn)
        new_url = req.webhook_url != old["webhook_url"]
        s = conn.execute(
            """UPDATE alert_settings SET kinds = %s, missed_scans = %s, webhook_url = %s,
                       webhook_last_at = CASE WHEN %s THEN NULL ELSE webhook_last_at END,
                       webhook_last_error = CASE WHEN %s THEN NULL ELSE webhook_last_error END,
                       updated_by = %s, updated_at = now()
                WHERE id = 1 RETURNING *""",
            (kinds, req.missed_scans, req.webhook_url, new_url, new_url, request.state.user["username"])).fetchone()
    changes = []
    if kinds != old["kinds"]:
        changes.append("alerts: " + (", ".join(KINDS[k] for k in kinds) or "none"))
    if req.missed_scans != old["missed_scans"]:
        changes.append(f"missed scans: {old['missed_scans']} → {req.missed_scans}")
    if new_url:  # never the address itself: it may hold a token
        changes.append("webhook " + ("removed" if not req.webhook_url else "set" if not old["webhook_url"] else "changed"))
    audit.note(detail=", ".join(changes) or "No changes")
    return _settings_out(s)


@router.post("/settings/test")
def test_webhook():
    with pool.connection() as conn:
        url = settings(conn)["webhook_url"]
    if not url:
        raise HTTPException(400, "Save a webhook address first")
    sample = [{"kind": "new_device", "ip": "192.0.2.10", "host_id": None, "name": "test.example",
               "detail": "Example only: nothing was found"}]
    error = _deliver(url, sample, None, log_failure=False)
    if error:
        audit.note(detail=error)
        raise HTTPException(502, error)
    return {"ok": True}
