"""IP blocks (subnets): who uses each address and which addresses are free.

Per-IP state, in priority order:
  gateway    - the block's gateway address                      -> reserved
  reserved   - in inventory with status 'reserved'              -> reserved
  used       - in inventory (any other status but decommissioned) -> used
  unmanaged  - answered the latest scan but isn't in inventory  -> used
  free       - everything else in the usable range              -> free
'responding' comes from the latest scan of that IP (None = never scanned), so
an assigned host that stopped answering stays "used" but is flagged.
"""

import asyncio
import csv
import io
import ipaddress
from datetime import datetime, timezone

import logging

import psycopg
from fastapi import APIRouter, HTTPException, Response
from pydantic import BaseModel, Field

from . import alerts, audit, scanner
from .database import pool

router = APIRouter(prefix="/api/subnets", tags=["IP blocks"])
log = logging.getLogger("ipsphere.subnets")

MIN_PREFIX = 20  # largest block: /20 (4,094 usable), the same as the scan limit

MIGRATIONS = """
CREATE TABLE IF NOT EXISTS subnets (
    id          SERIAL PRIMARY KEY,
    name        TEXT NOT NULL UNIQUE,
    cidr        CIDR NOT NULL UNIQUE,
    gateway     INET,
    vlan        INT,
    description TEXT,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Latest scan result for every probed IP, saved or not.
CREATE TABLE IF NOT EXISTS scan_observations (
    ip           INET PRIMARY KEY,
    alive        BOOLEAN NOT NULL,
    hostname     TEXT,
    last_checked TIMESTAMPTZ NOT NULL,
    last_alive   TIMESTAMPTZ
);
-- Last MAC seen for the address (from the server's ARP table), saved or not.
ALTER TABLE scan_observations ADD COLUMN IF NOT EXISTS mac MACADDR;
"""


def migrate() -> None:
    with pool.connection() as conn:
        conn.execute(MIGRATIONS)


# ---------------------------------------------------------------- scan hook

def record_scan(job) -> None:
    """Persist which probed IPs answered, and refresh last_seen in inventory."""
    if not job.checked:
        return
    alive = {r["ip"]: r for r in job.results}
    # MACs read as each host answered, plus any still in the table for ones that had none then.
    macs = {ip: r["mac"] for ip, r in alive.items() if r.get("mac")}
    macs.update(scanner.arp_macs([ip for ip in alive if ip not in macs]))
    rows = [(ip, ip in alive, (alive.get(ip) or {}).get("hostname"), ip in alive, 0 if ip in alive else 1,
             macs.get(ip)) for ip in job.checked]
    found = []
    with pool.connection() as conn:
        before = alerts.snapshot(conn, job.checked)
        with conn.cursor() as cur:
            cur.executemany(
                """INSERT INTO scan_observations (ip, alive, hostname, last_checked, last_alive, missed, mac)
                   VALUES (%s, %s, %s, now(), CASE WHEN %s THEN now() END, %s, %s::macaddr)
                   ON CONFLICT (ip) DO UPDATE SET
                       alive        = EXCLUDED.alive,
                       hostname     = COALESCE(EXCLUDED.hostname, scan_observations.hostname),
                       last_checked = EXCLUDED.last_checked,
                       last_alive   = COALESCE(EXCLUDED.last_alive, scan_observations.last_alive),
                       mac          = COALESCE(EXCLUDED.mac, scan_observations.mac),
                       missed       = CASE WHEN EXCLUDED.alive THEN 0
                                           ELSE LEAST(scan_observations.missed + 1, %s) END""",
                [(*r, alerts.MISSED_CAP) for r in rows],
            )
        if alive:
            conn.execute("UPDATE hosts SET last_seen = now() WHERE ip = ANY(%s::inet[])", (list(alive),))
            _sync_open_ports(conn, job, alive)
            if macs:   # fill in, or keep current a MAC a scan found; never replace a typed one
                with conn.cursor() as cur:
                    cur.executemany(
                        """UPDATE hosts SET mac = %s::macaddr, mac_source = 'scan', updated_at = now()
                           WHERE ip = %s::inet AND (mac IS NULL OR (mac_source = 'scan' AND mac <> %s::macaddr))""",
                        [(m, ip, m) for ip, m in macs.items()])
        probed = {(p, "tcp") for p in job.tcp_ports} | {(p, "udp") for p in scanner.UDP_PROBES}
        try:
            with conn.transaction():   # a savepoint: an alert problem never loses the scan itself
                found = alerts.detect(conn, job, alive, before, probed)
        except Exception:
            log.exception("Checking scan %s for changes failed", job.id)
    stopped = "Stopped early: " if job.status == "cancelled" else ""
    changes = f" · {len(found)} change{'s' if len(found) != 1 else ''} raised as alerts" if found else ""
    audit.record(audit.SYSTEM, "scans", "Scan finished", job.targets_spec,
                 f"{stopped}{len(alive)} active of {len(job.checked)} addresses checked{changes}")


def _sync_open_ports(conn, job, alive: dict) -> None:
    """Make each answering inventory host's open-port list match this scan.

    Ports found open are added or refreshed (last_seen). Ports this scan probed
    that are no longer open are removed. Ports the scan did not probe (e.g. from
    an earlier scan with a custom port list) are left alone, and hosts that did
    not answer keep their list untouched.
    """
    hosts = conn.execute(
        "SELECT id, host(ip) AS ip FROM hosts WHERE ip = ANY(%s::inet[])", (list(alive),)
    ).fetchall()
    probed_tcp = list(job.tcp_ports)
    probed_udp = list(scanner.UDP_PROBES)
    with conn.cursor() as cur:
        for h in hosts:
            services = alive[h["ip"]].get("services") or []
            if services:
                cur.executemany(
                    """INSERT INTO host_services (host_id, port, protocol, service, category)
                       VALUES (%s, %s, %s, %s, %s)
                       ON CONFLICT (host_id, port, protocol) DO UPDATE SET
                           service = EXCLUDED.service, category = EXCLUDED.category, last_seen = now()""",
                    [(h["id"], s["port"], s["protocol"], s["service"], s["category"]) for s in services],
                )
            open_tcp = [s["port"] for s in services if s["protocol"] == "tcp"]
            open_udp = [s["port"] for s in services if s["protocol"] == "udp"]
            cur.execute(
                """DELETE FROM host_services WHERE host_id = %s AND (
                       (protocol = 'tcp' AND port = ANY(%s) AND NOT port = ANY(%s)) OR
                       (protocol = 'udp' AND port = ANY(%s) AND NOT port = ANY(%s)))""",
                (h["id"], probed_tcp, open_tcp, probed_udp, open_udp),
            )


# ---------------------------------------------------------------- models / parsing

class SubnetIn(BaseModel):
    name: str = Field(..., min_length=1, max_length=64)
    network: str = Field(..., max_length=64, examples=["10.0.10.0", "10.0.10.X", "10.0.10.0/26"])
    mask: str | None = Field(None, max_length=32, examples=["255.255.255.192", "/26", "26"])
    gateway: str | None = Field(None, max_length=64)
    vlan: int | None = Field(None, ge=1, le=4094)
    description: str | None = Field(None, max_length=2000)


class SubnetUpdate(BaseModel):
    name: str | None = Field(None, min_length=1, max_length=64)
    network: str | None = Field(None, max_length=64)
    mask: str | None = Field(None, max_length=32)
    gateway: str | None = Field(None, max_length=64)
    vlan: int | None = Field(None, ge=1, le=4094)
    description: str | None = Field(None, max_length=2000)


def parse_network(network: str, mask: str | None) -> ipaddress.IPv4Network:
    net = network.strip().upper().replace("X", "0")
    if mask and mask.strip():
        if "/" in net:
            raise HTTPException(400, "Give the prefix in either the network or the mask, not both")
        net = f"{net}/{mask.strip().lstrip('/')}"
    elif "/" not in net:
        raise HTTPException(400, "A subnet mask is required (e.g. 255.255.255.0 or /24)")
    try:
        parsed = ipaddress.IPv4Network(net, strict=False)
    except ValueError as e:
        raise HTTPException(400, f"Invalid network or mask: {e}")
    if parsed.prefixlen < MIN_PREFIX:
        raise HTTPException(400, f"Blocks larger than /{MIN_PREFIX} are not supported")
    return parsed


def usable(net: ipaddress.IPv4Network) -> list[ipaddress.IPv4Address]:
    if net.num_addresses <= 2:  # /31, /32
        return list(net)
    return list(net.hosts())


def parse_gateway(gateway: str | None, net: ipaddress.IPv4Network) -> str | None:
    if not gateway or not gateway.strip():
        return None
    try:
        gw = ipaddress.IPv4Address(gateway.strip())
    except ValueError:
        raise HTTPException(400, f"Invalid gateway address: {gateway}")
    if gw not in usable(net):
        raise HTTPException(400, f"Gateway {gw} is not a usable address in {net}")
    return str(gw)


# ---------------------------------------------------------------- state computation

SUBNET_COLUMNS = "id, name, cidr::text AS cidr, host(gateway) AS gateway, vlan, description, created_at, updated_at"


def _classify(ip: str, gateway: str | None, h: dict | None, o: dict | None) -> str:
    if ip == gateway:
        return "gateway"
    if h and h["status"] == "reserved":
        return "reserved"
    if h and h["status"] != "decommissioned":
        return "used"
    if o and o["alive"]:
        return "unmanaged"
    return "free"


def _ip_rows(conn, sub: dict) -> list[dict]:
    net = ipaddress.IPv4Network(sub["cidr"])
    hosts = {r["ip"]: r for r in conn.execute(
        """SELECT id, host(ip) AS ip, hostname, owner, role, environment, status, last_seen
           FROM hosts WHERE ip <<= %s::cidr""", (sub["cidr"],)).fetchall()}
    obs = {r["ip"]: r for r in conn.execute(
        """SELECT host(ip) AS ip, alive, hostname, last_checked, last_alive
           FROM scan_observations WHERE ip <<= %s::cidr""", (sub["cidr"],)).fetchall()}
    rows = []
    for addr in usable(net):
        ip = str(addr)
        h, o = hosts.get(ip), obs.get(ip)
        state = _classify(ip, sub["gateway"], h, o)
        rows.append({
            "ip": ip,
            "state": state,
            "responding": o["alive"] if o else None,
            "last_checked": o["last_checked"] if o else None,
            "last_alive": o["last_alive"] if o else None,
            "scan_hostname": o["hostname"] if o else None,
            "host_id": h["id"] if h else None,
            "hostname": h["hostname"] if h else None,
            "owner": h["owner"] if h else None,
            "role": h["role"] if h else None,
            "environment": h["environment"] if h else None,
            "status": h["status"] if h else None,
        })
    return rows


def _summary(sub: dict, rows: list[dict]) -> dict:
    net = ipaddress.IPv4Network(sub["cidr"])
    u = usable(net)
    count = lambda *states: sum(1 for r in rows if r["state"] in states)
    checked = [r["last_checked"] for r in rows if r["last_checked"]]
    total = len(rows)
    used = count("used", "unmanaged")
    reserved = count("gateway", "reserved")
    return {
        **sub,
        "mask": str(net.netmask),
        "prefix": net.prefixlen,
        "first_usable": str(u[0]),
        "last_usable": str(u[-1]),
        "usable": total,
        "used": used,
        "reserved": reserved,
        "free": total - used - reserved,
        "unmanaged": count("unmanaged"),
        "not_responding": sum(1 for r in rows if r["state"] == "used" and r["responding"] is False),
        "utilization": round(100 * (used + reserved) / total, 1) if total else 0,
        "last_scanned": max(checked) if checked else None,
        "scanned_ips": len(checked),
    }


def _get(conn, subnet_id: int) -> dict:
    sub = conn.execute(f"SELECT {SUBNET_COLUMNS} FROM subnets WHERE id = %s", (subnet_id,)).fetchone()
    if not sub:
        raise HTTPException(404, "IP block not found")
    return sub


def _check_overlap(conn, cidr: str, exclude_id: int | None = None) -> None:
    clash = conn.execute(
        "SELECT name, cidr::text AS cidr FROM subnets WHERE cidr && %s::cidr AND id IS DISTINCT FROM %s",
        (cidr, exclude_id),
    ).fetchone()
    if clash:
        raise HTTPException(409, f"Overlaps existing block {clash['name']} ({clash['cidr']})")


def _save_error(e: psycopg.errors.UniqueViolation):
    detail = "name" if "name" in str(e) else "network"
    raise HTTPException(409, f"Another block already uses this {detail}")


# ---------------------------------------------------------------- endpoints

@router.get("")
def list_subnets():
    with pool.connection() as conn:
        subs = conn.execute(f"SELECT {SUBNET_COLUMNS} FROM subnets ORDER BY cidr").fetchall()
        return [_summary(s, _ip_rows(conn, s)) for s in subs]


@router.post("", status_code=201)
def create_subnet(req: SubnetIn):
    net = parse_network(req.network, req.mask)
    gw = parse_gateway(req.gateway, net)
    audit.note(target=f"{req.name.strip()} ({net})", detail=f"VLAN {req.vlan}" if req.vlan else None)
    with pool.connection() as conn:
        _check_overlap(conn, str(net))
        try:
            sid = conn.execute(
                """INSERT INTO subnets (name, cidr, gateway, vlan, description)
                   VALUES (%s, %s, %s, %s, %s) RETURNING id""",
                (req.name.strip(), str(net), gw, req.vlan, (req.description or "").strip() or None),
            ).fetchone()["id"]
        except psycopg.errors.UniqueViolation as e:
            _save_error(e)
        sub = _get(conn, sid)
        return _summary(sub, _ip_rows(conn, sub))


# ---------------------------------------------------------------- scan all blocks
# One batch at a time; blocks are scanned one after another so a large plan
# never exceeds the per-scan address limit. Kept in memory like scan jobs.

class ScanAllRequest(BaseModel):
    ids: list[int] | None = Field(None, max_length=1000)  # default: every block


BATCH: dict | None = None


def _batch_summary() -> dict:
    if not BATCH:
        return {"status": "idle"}
    blocks = []
    for b in BATCH["blocks"]:
        item = dict(b)
        job = scanner.JOBS.get(b["scan_id"]) if b["scan_id"] else None
        if job and b["status"] == "running":  # live progress of the current block
            item.update(scanned=job.scanned, active=len(job.results))
        blocks.append(item)
    total = sum(b["total"] for b in blocks)
    scanned = sum(b["scanned"] for b in blocks)
    return {
        "id": BATCH["id"], "status": BATCH["status"], "scheduled": BATCH.get("scheduled", False),
        "started_at": BATCH["started_at"], "finished_at": BATCH["finished_at"],
        "total": total, "scanned": scanned, "active": sum(b["active"] for b in blocks),
        "done": sum(1 for b in blocks if b["status"] not in ("queued", "running")),
        "current": next((b["name"] for b in blocks if b["status"] == "running"), None),
        "blocks": blocks,
    }


async def _run_batch(batch: dict) -> None:
    try:
        for item in batch["blocks"]:
            if batch["status"] != "running":
                item["status"] = "skipped"
                continue
            job = scanner.start_job(item["cidr"], scanner.parse_targets(item["cidr"]), None)
            item.update(scan_id=job.id, status="running")
            await job.task
            item.update(status=job.status, scanned=job.scanned, active=len(job.results))
        if batch["status"] == "running":
            batch["status"] = "completed"
    except Exception as e:  # keep the batch inspectable instead of stuck "running"
        batch["status"] = "failed"
        batch["error"] = str(e)
    finally:
        batch["finished_at"] = datetime.now(timezone.utc)


def _load_blocks(ids: list[int] | None) -> list[dict]:
    with pool.connection() as conn:
        if ids is not None:
            return conn.execute(f"SELECT {SUBNET_COLUMNS} FROM subnets WHERE id = ANY(%s) ORDER BY cidr", (ids,)).fetchall()
        return conn.execute(f"SELECT {SUBNET_COLUMNS} FROM subnets ORDER BY cidr").fetchall()


@router.post("/scan-all", status_code=202)
async def scan_all(req: ScanAllRequest | None = None):
    if batch_running():
        raise HTTPException(409, "A scan of all blocks is already running")
    ids = req.ids if req else None
    # An explicit but empty list means "nothing", never "everything".
    if ids is not None and not ids:
        raise HTTPException(400, "No IP blocks selected")
    subs = await asyncio.to_thread(_load_blocks, ids)
    if ids is not None and len(subs) != len(set(ids)):
        raise HTTPException(404, "One or more selected IP blocks do not exist")
    if not subs:
        raise HTTPException(400, "There are no IP blocks to scan")
    audit.note(target=", ".join(s["name"] for s in subs))
    start_batch(subs)
    return _batch_summary()


def batch_running() -> bool:
    return bool(BATCH and BATCH["status"] == "running")


def start_batch(subs: list[dict], scheduled: bool = False) -> dict:
    """Scan these blocks one after another. Call from the event loop."""
    global BATCH
    BATCH = {
        "id": scanner.uuid.uuid4().hex, "status": "running", "error": None, "scheduled": scheduled,
        "started_at": datetime.now(timezone.utc), "finished_at": None,
        "blocks": [{"id": s["id"], "name": s["name"], "cidr": s["cidr"], "status": "queued", "scan_id": None,
                    "total": len(scanner.parse_targets(s["cidr"])), "scanned": 0, "active": 0} for s in subs],
    }
    BATCH["task"] = asyncio.create_task(_run_batch(BATCH))
    return BATCH


@router.get("/scan-all")
def scan_all_status():
    return _batch_summary()


@router.post("/scan-all/cancel")
def scan_all_cancel():
    if BATCH and BATCH["status"] == "running":
        BATCH["status"] = "cancelled"
        for b in BATCH["blocks"]:
            job = scanner.JOBS.get(b["scan_id"]) if b["scan_id"] else None
            if job and job.status == "running":
                job.status = "cancelled"  # the current block stops; the rest are skipped
            if b["status"] == "running":
                b.update(status="cancelled", scanned=job.scanned if job else b["scanned"],
                         active=len(job.results) if job else b["active"])
            elif b["status"] == "queued":
                b["status"] = "skipped"
    return _batch_summary()


@router.get("/{subnet_id}")
def get_subnet(subnet_id: int):
    with pool.connection() as conn:
        sub = _get(conn, subnet_id)
        rows = _ip_rows(conn, sub)
        return {**_summary(sub, rows), "ips": rows}


@router.put("/{subnet_id}")
def update_subnet(subnet_id: int, req: SubnetUpdate):
    fields = req.model_dump(exclude_unset=True)
    with pool.connection() as conn:
        cur = _get(conn, subnet_id)
        audit.note(target=f"{cur['name']} ({cur['cidr']})")
        net = ipaddress.IPv4Network(cur["cidr"])
        updates: dict = {}
        if "network" in fields or "mask" in fields:
            new_net = (fields.get("network") or str(net.network_address)).strip()
            # "10.0.10.0/26" carries its own prefix; otherwise fall back to the current one
            new_mask = None if "/" in new_net else (fields.get("mask") or str(net.prefixlen))
            net = parse_network(new_net, new_mask)
            _check_overlap(conn, str(net), exclude_id=subnet_id)
            updates["cidr"] = str(net)
        if "gateway" in fields or "cidr" in updates:
            updates["gateway"] = parse_gateway(fields.get("gateway", cur["gateway"]), net)
        if fields.get("name"):
            updates["name"] = fields["name"].strip()
        if "vlan" in fields:
            updates["vlan"] = fields["vlan"]
        if "description" in fields:
            updates["description"] = (fields["description"] or "").strip() or None
        audit.note(detail=audit.changes(cur, updates))
        if updates:
            sets = ", ".join(f"{k} = %s" for k in updates)
            try:
                conn.execute(f"UPDATE subnets SET {sets}, updated_at = now() WHERE id = %s",
                             [*updates.values(), subnet_id])
            except psycopg.errors.UniqueViolation as e:
                _save_error(e)
        sub = _get(conn, subnet_id)
        return _summary(sub, _ip_rows(conn, sub))


@router.delete("/{subnet_id}", status_code=204)
def delete_subnet(subnet_id: int):
    with pool.connection() as conn:
        sub = conn.execute("DELETE FROM subnets WHERE id = %s RETURNING name, cidr::text AS cidr", (subnet_id,)).fetchone()
        if not sub:
            raise HTTPException(404, "IP block not found")
        # A schedule naming only deleted blocks is reported as such, never widened to every block.
        conn.execute("UPDATE scan_schedule SET block_ids = array_remove(block_ids, %s) WHERE block_ids IS NOT NULL",
                     (subnet_id,))
        audit.note(target=f"{sub['name']} ({sub['cidr']})")


@router.get("/{subnet_id}/free")
def free_ips(subnet_id: int):
    """Free addresses in a block, lowest first (for "next free IP" pickers)."""
    with pool.connection() as conn:
        sub = _get(conn, subnet_id)
        return {"id": sub["id"], "name": sub["name"], "cidr": sub["cidr"],
                "free": [r["ip"] for r in _ip_rows(conn, sub) if r["state"] == "free"]}


# ---------------------------------------------------------------- single-IP lookup

ips_router = APIRouter(prefix="/api/ips", tags=["IP blocks"])


@ips_router.get("/{ip}")
def lookup_ip(ip: str):
    """Which block an IP is in, its state, and whether it can be assigned."""
    try:
        addr = ipaddress.IPv4Address(ip.strip())
    except ValueError:
        raise HTTPException(400, f"Invalid IPv4 address: {ip}")
    ip = str(addr)
    with pool.connection() as conn:
        sub = conn.execute(f"SELECT {SUBNET_COLUMNS} FROM subnets WHERE cidr >>= %s::inet", (ip,)).fetchone()
        host = conn.execute(
            "SELECT id, hostname, owner, role, environment, status FROM hosts WHERE ip = %s::inet", (ip,)).fetchone()
        obs = conn.execute(
            "SELECT alive, hostname, last_checked FROM scan_observations WHERE ip = %s::inet", (ip,)).fetchone()
    block = None
    if sub:
        net = ipaddress.IPv4Network(sub["cidr"])
        block = {k: sub[k] for k in ("id", "name", "cidr", "vlan", "gateway")}
        if net.num_addresses > 2 and addr in (net.network_address, net.broadcast_address):
            kind = "network" if addr == net.network_address else "broadcast"
            return {"ip": ip, "block": block, "state": kind, "assignable": False,
                    "reason": f"{ip} is the {kind} address of {sub['name']} ({sub['cidr']}) and can't be assigned",
                    "host": None, "responding": None, "scan_hostname": None}
    state = _classify(ip, sub["gateway"] if sub else None, host, obs)
    taken = bool(host and host["status"] != "decommissioned")
    return {
        "ip": ip, "block": block, "state": state, "assignable": not taken,
        "reason": f"{ip} is already in the inventory" if taken else None,
        "host": host, "responding": obs["alive"] if obs else None,
        "scan_hostname": obs["hostname"] if obs else None,
    }


STATE_LABELS = {
    "gateway": "Gateway", "reserved": "Reserved", "used": "Used",
    "unmanaged": "In use - not in inventory", "free": "Free",
}


@router.get("/{subnet_id}/ips.csv")
def export_subnet(subnet_id: int):
    with pool.connection() as conn:
        sub = _get(conn, subnet_id)
        audit.note(target=f"{sub['name']} ({sub['cidr']})")
        rows = _ip_rows(conn, sub)
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow(["block", "vlan", "ip", "state", "responding", "hostname", "owner", "role",
                "environment", "last_checked", "last_alive"])
    for r in rows:
        # Reverse-DNS names are set by whoever controls the PTR record: neutralise formulas.
        w.writerow([audit.csv_cell(v) for v in (
            sub["name"], sub["vlan"] or "", r["ip"], STATE_LABELS[r["state"]],
            "" if r["responding"] is None else ("yes" if r["responding"] else "no"),
            r["hostname"] or r["scan_hostname"] or "", r["owner"] or "", r["role"] or "",
            r["environment"] or "", r["last_checked"] or "", r["last_alive"] or "")])
    safe = "".join(c if c.isalnum() or c in "-_" else "_" for c in sub["name"])
    return Response(buf.getvalue(), media_type="text/csv",
                    headers={"Content-Disposition": f"attachment; filename=ipsphere-{safe}.csv"})
