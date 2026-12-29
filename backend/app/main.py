import asyncio
import csv
import io
import ipaddress
import re
from contextlib import asynccontextmanager

import psycopg
from fastapi import FastAPI, HTTPException, Query, Response

from . import alerts, audit, auth, backup, collector, dashboard, importer, saved_filters, search, scan_schedule, scanner, service_types, services, subnets
from .database import pool
from .schemas import BULK_EDIT_FIELDS, MAX_BULK_EDIT, BulkEdit, BulkSave, DependencyIn, DependencyUpdate, DiscoverRequest, HostUpdate, ScanRequest


# SSH host keys seen by discovery, pinned on first use (keyed by address, so a
# host deleted and re-added keeps its key).
HOST_KEY_MIGRATION = """
CREATE TABLE IF NOT EXISTS ssh_host_keys (
    ip          INET NOT NULL,
    port        INT NOT NULL,
    key_type    TEXT NOT NULL,
    key_data    TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    first_seen  TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (ip, port)
);
"""


# MAC address of each host: typed in, imported, or read from the server's ARP
# table after a scan (only for devices on the same network segment).
# mac_source is 'manual' or 'scan'; scans never replace a manual one.
HOST_MAC_MIGRATION = """
ALTER TABLE hosts ADD COLUMN IF NOT EXISTS mac MACADDR;
ALTER TABLE hosts ADD COLUMN IF NOT EXISTS mac_source TEXT;
"""


@asynccontextmanager
async def lifespan(_app: FastAPI):
    pool.open(wait=True, timeout=60)
    subnets.migrate()                         # idempotent: existing databases get new tables
    service_types.migrate()                   # also loads the port catalogue into memory
    with pool.connection() as conn:
        conn.execute(HOST_KEY_MIGRATION)
        conn.execute(HOST_MAC_MIGRATION)
    audit.migrate()
    auth.migrate()
    auth.bootstrap()
    backup.migrate()
    scan_schedule.migrate()
    saved_filters.migrate()
    alerts.migrate()                          # after subnets: adds scan_observations.missed
    scanner.ON_COMPLETE = subnets.record_scan
    tasks = [asyncio.create_task(backup.scheduler()), asyncio.create_task(scan_schedule.scheduler())]
    yield
    for task in tasks:
        task.cancel()
    pool.close()


app = FastAPI(title="IPSphere API", lifespan=lifespan, docs_url="/api/docs", redoc_url=None, openapi_url="/api/openapi.json")
app.middleware("http")(auth.enforce)          # deny by default: see auth.py
app.include_router(auth.router)
app.include_router(auth.users_router)
app.include_router(audit.router)
app.include_router(subnets.router)
app.include_router(subnets.ips_router)
app.include_router(dashboard.router)
app.include_router(service_types.router)
app.include_router(backup.router)
app.include_router(scan_schedule.router)
app.include_router(alerts.router)
app.include_router(importer.router)
app.include_router(search.router)
app.include_router(saved_filters.router)

HOST_COLUMNS = """
    h.id, host(h.ip) AS ip, h.hostname, h.mac::text AS mac, h.mac_source, h.owner, h.role, h.environment, h.os,
    h.description, h.status, h.latency_ms, h.first_seen, h.last_seen, h.updated_at
"""

UPSERT_DEPENDENCY = """
    INSERT INTO dependencies
        (source_host_id, target_address, target_name, category, port, protocol, discovered_by, notes)
    VALUES (%s, %s, %s, %s, %s, %s, %s, %s)
    ON CONFLICT (source_host_id, target_address, category, port) DO UPDATE SET
        last_seen   = now(),
        target_name = COALESCE(EXCLUDED.target_name, dependencies.target_name),
        notes       = COALESCE(EXCLUDED.notes, dependencies.notes)
    RETURNING id
"""


def _get_host(conn, host_id: int) -> dict:
    host = conn.execute(f"SELECT {HOST_COLUMNS} FROM hosts h WHERE h.id = %s", (host_id,)).fetchone()
    if not host:
        raise HTTPException(404, "Host not found")
    return host


def _validate_ip(value: str) -> str:
    try:
        return str(ipaddress.ip_address(value.strip()))
    except ValueError:
        raise HTTPException(400, f"Invalid IP address: {value}")


# ---------------------------------------------------------------- meta

@app.get("/api/health")
def health():
    with pool.connection() as conn:
        conn.execute("SELECT 1")
    return {"status": "ok"}


@app.get("/api/meta")
def meta():
    with pool.connection() as conn:
        types = conn.execute("SELECT name, color FROM service_types ORDER BY position, name").fetchall()
    return {"categories": [t["name"] for t in types], "colors": {t["name"]: t["color"] for t in types},
            "default_ports": services.default_tcp_ports(), "max_hosts": scanner.MAX_HOSTS}


@app.get("/api/stats")
def stats():
    with pool.connection() as conn:
        totals = conn.execute(
            """SELECT (SELECT count(*) FROM hosts) AS hosts,
                      (SELECT count(*) FROM host_services) AS services,
                      (SELECT count(*) FROM dependencies) AS dependencies"""
        ).fetchone()
        by_category = conn.execute(
            "SELECT category, count(DISTINCT host_id) AS hosts FROM host_services GROUP BY category ORDER BY 2 DESC"
        ).fetchall()
    return {**totals, "service_categories": by_category}


# ---------------------------------------------------------------- scans

@app.post("/api/scans", status_code=202)
async def start_scan(req: ScanRequest):
    audit.note(target=req.targets, detail=f"Ports: {', '.join(map(str, req.ports))}" if req.ports else None)
    try:
        targets = scanner.parse_targets(req.targets)
    except ValueError as e:
        raise HTTPException(400, str(e))
    if not targets:
        raise HTTPException(400, "No targets given")
    if scanner.running_jobs() >= scanner.MAX_RUNNING:
        raise HTTPException(429, f"{scanner.MAX_RUNNING} scans are already running. Wait for one to finish or stop one.")
    return scanner.start_job(req.targets, targets, req.ports).summary()


@app.get("/api/scans")
def list_scans():
    return [job.summary() for job in reversed(scanner.JOBS.values())]


@app.get("/api/scans/{scan_id}")
def get_scan(scan_id: str):
    job = scanner.JOBS.get(scan_id)
    if not job:
        raise HTTPException(404, "Scan not found (results are kept in memory until saved)")
    results = sorted(list(job.results), key=lambda r: ipaddress.ip_address(r["ip"]))
    known = {}
    if results:
        with pool.connection() as conn:
            rows = conn.execute(
                "SELECT host(ip) AS ip, id FROM hosts WHERE ip = ANY(%s::inet[])",
                ([r["ip"] for r in results],),
            ).fetchall()
        known = {r["ip"]: r["id"] for r in rows}
    for r in results:
        r["host_id"] = known.get(r["ip"])
    return {**job.summary(), "results": results}


@app.post("/api/scans/{scan_id}/cancel")
def cancel_scan(scan_id: str):
    job = scanner.JOBS.get(scan_id)
    if not job:
        raise HTTPException(404, "Scan not found")
    audit.note(target=job.targets_spec)
    if job.status == "running":
        job.status = "cancelled"
    return job.summary()


# ---------------------------------------------------------------- hosts

@app.post("/api/hosts/bulk")
def save_hosts(req: BulkSave):
    ips = [h.ip for h in req.hosts]
    labels = {"owner": req.owner, "role": req.role, "environment": req.environment}
    audit.note(target=ips[0] if len(ips) == 1 else f"{len(ips)} hosts",
               detail=", ".join(f"{k}: {v}" for k, v in labels.items() if v) or None)
    ids = []
    with pool.connection() as conn:
        for h in req.hosts:
            ip = _validate_ip(h.ip)
            host_id = conn.execute(
                # The MAC the scan saw (sent along, or remembered from the last scan of
                # the address). Never replaces one typed in or imported.
                """WITH m AS (SELECT COALESCE(%s::macaddr, (SELECT mac FROM scan_observations WHERE ip = %s::inet)) AS mac)
                   INSERT INTO hosts (ip, hostname, latency_ms, owner, role, environment, mac, mac_source)
                   SELECT %s, %s, %s, %s, %s, %s, m.mac, CASE WHEN m.mac IS NOT NULL THEN 'scan' END FROM m
                   ON CONFLICT (ip) DO UPDATE SET
                       mac         = CASE WHEN hosts.mac IS NULL OR hosts.mac_source = 'scan'
                                          THEN COALESCE(EXCLUDED.mac, hosts.mac) ELSE hosts.mac END,
                       mac_source  = CASE WHEN (hosts.mac IS NULL OR hosts.mac_source = 'scan') AND EXCLUDED.mac IS NOT NULL
                                          THEN 'scan' ELSE hosts.mac_source END,
                       hostname    = COALESCE(hosts.hostname, EXCLUDED.hostname),
                       latency_ms  = EXCLUDED.latency_ms,
                       owner       = COALESCE(EXCLUDED.owner, hosts.owner),
                       role        = COALESCE(EXCLUDED.role, hosts.role),
                       environment = COALESCE(EXCLUDED.environment, hosts.environment),
                       status      = 'active',
                       last_seen   = now(),
                       updated_at  = now()
                   RETURNING id""",
                (h.mac, ip, ip, h.hostname, h.latency_ms, req.owner or None, req.role or None, req.environment or None),
            ).fetchone()["id"]
            for s in h.services:
                conn.execute(
                    """INSERT INTO host_services (host_id, port, protocol, service, category)
                       VALUES (%s, %s, %s, %s, %s)
                       ON CONFLICT (host_id, port, protocol) DO UPDATE SET
                           service = EXCLUDED.service, category = EXCLUDED.category, last_seen = now()""",
                    (host_id, s.port, s.protocol, s.service, s.category),
                )
            ids.append(host_id)
    return {"saved": len(ids), "ids": ids}


def _host_filters(q: str | None, category: str | None, subnet_id: int | None) -> tuple[str, list]:
    """WHERE clause shared by the inventory list and its CSV export."""
    where, params = [], []
    if q:
        where.append(
            "(host(h.ip) ILIKE %s OR h.hostname ILIKE %s OR h.owner ILIKE %s "
            "OR h.role ILIKE %s OR h.environment ILIKE %s)"
        )
        params += [f"%{q}%"] * 5
        bare = re.sub(r"[:.\-]", "", q).lower()
        if len(bare) >= 4 and re.fullmatch(r"[0-9a-f]+", bare):   # part of a MAC, any notation
            where[-1] = where[-1][:-1] + " OR replace(h.mac::text, ':', '') LIKE %s)"
            params.append(f"%{bare}%")
    if category:
        where.append("EXISTS (SELECT 1 FROM host_services s WHERE s.host_id = h.id AND s.category = %s)")
        params.append(category)
    if subnet_id is not None:
        where.append("h.ip <<= (SELECT cidr FROM subnets WHERE id = %s)")
        params.append(subnet_id)
    return (f"WHERE {' AND '.join(where)}" if where else ""), params


@app.get("/api/hosts")
def list_hosts(q: str | None = None, category: str | None = None, subnet_id: int | None = None,
               limit: int = Query(25, ge=1, le=200), offset: int = Query(0, ge=0)):
    clause, params = _host_filters(q, category, subnet_id)
    sql = f"""
        SELECT {HOST_COLUMNS},
            COALESCE((SELECT json_agg(json_build_object(
                        'port', s.port, 'protocol', s.protocol, 'service', s.service, 'category', s.category)
                        ORDER BY s.port)
                      FROM host_services s WHERE s.host_id = h.id), '[]') AS services,
            (SELECT count(*) FROM dependencies d WHERE d.source_host_id = h.id) AS uses_count,
            (SELECT count(*) FROM dependencies d WHERE d.target_address = host(h.ip)) AS used_by_count
        FROM hosts h
        {clause}
        ORDER BY h.ip
        LIMIT %s OFFSET %s
    """
    with pool.connection() as conn:
        total = conn.execute(f"SELECT count(*) AS n FROM hosts h {clause}", params).fetchone()["n"]
        items = conn.execute(sql, [*params, limit, offset]).fetchall()
    return {"total": total, "limit": limit, "offset": offset, "items": items}


@app.get("/api/hosts/addresses")
def host_addresses():
    """Every inventory address, for the dependency target autocomplete."""
    with pool.connection() as conn:
        return conn.execute("SELECT host(ip) AS ip, hostname FROM hosts ORDER BY ip").fetchall()


@app.get("/api/hosts/ids")
def host_ids(q: str | None = None, category: str | None = None, subnet_id: int | None = None):
    """Every host id matching the inventory filters, for "select all matching"."""
    clause, params = _host_filters(q, category, subnet_id)
    with pool.connection() as conn:
        ids = [r["id"] for r in conn.execute(
            f"SELECT h.id FROM hosts h {clause} ORDER BY h.ip LIMIT %s", [*params, MAX_BULK_EDIT + 1]).fetchall()]
    return {"ids": ids[:MAX_BULK_EDIT], "truncated": len(ids) > MAX_BULK_EDIT}


@app.post("/api/hosts/bulk-edit")
def bulk_edit(req: BulkEdit):
    both = set(req.set) & set(req.clear)
    if both:
        raise HTTPException(400, f"Choose either a value or Clear for {', '.join(sorted(both))}")
    if not req.set and not req.clear:
        raise HTTPException(400, "Choose at least one field to change")
    values = {**req.set, **{k: None for k in req.clear}}
    fields = [k for k in BULK_EDIT_FIELDS if k in values]
    ids = list(set(req.ids))
    with pool.connection() as conn:
        found = conn.execute("SELECT count(*) AS n FROM hosts WHERE id = ANY(%s)", (ids,)).fetchone()["n"]
        if found != len(ids):
            raise HTTPException(404, f"{len(ids) - found} of the selected hosts no longer exist. Refresh and try again.")
        # Only rows that really change, so updated_at and the count stay honest.
        rows = conn.execute(
            f"""UPDATE hosts SET {', '.join(f'{k} = %s' for k in fields)}, updated_at = now()
                WHERE id = ANY(%s) AND ({' OR '.join(f'{k} IS DISTINCT FROM %s' for k in fields)})
                RETURNING host(ip) AS ip""",
            [*(values[k] for k in fields), ids, *(values[k] for k in fields)]).fetchall()
    shown = lambda v: "empty" if v is None else (v if len(v) <= 60 else v[:57] + "…")
    changes = ", ".join(f"{k} → {shown(values[k])}" for k in fields)
    target = rows[0]["ip"] if len(rows) == 1 else f"{len(rows)} hosts"
    audit.note(target=target, detail=f"{changes} ({len(rows)} of {len(ids)} changed)")
    return {"selected": len(ids), "updated": len(rows), "unchanged": len(ids) - len(rows)}


@app.get("/api/hosts/export.csv")
def export_hosts(q: str | None = None, category: str | None = None, subnet_id: int | None = None):
    clause, params = _host_filters(q, category, subnet_id)
    with pool.connection() as conn:
        rows = conn.execute(
            f"""SELECT {HOST_COLUMNS},
                  (SELECT string_agg(s.service || '/' || s.port, ' ' ORDER BY s.port)
                     FROM host_services s WHERE s.host_id = h.id) AS services,
                  (SELECT string_agg(d.category || '->' || d.target_address, ' ' ORDER BY d.category)
                     FROM dependencies d WHERE d.source_host_id = h.id) AS uses
                FROM hosts h {clause} ORDER BY h.ip""",
            params,
        ).fetchall()
    audit.note(detail=f"{len(rows)} hosts" + (" (filtered)" if clause else ""))
    buf = io.StringIO()
    cols = ["ip", "hostname", "mac", "owner", "role", "environment", "os", "status",
            "services", "uses", "description", "first_seen", "last_seen"]
    writer = csv.writer(buf)
    writer.writerow(cols)
    # Hostnames can come from reverse DNS, which anyone controlling a PTR record sets.
    writer.writerows([audit.csv_cell(r[c]) for c in cols] for r in rows)
    return Response(
        buf.getvalue(), media_type="text/csv",
        headers={"Content-Disposition": "attachment; filename=ipsphere-inventory.csv"},
    )


@app.get("/api/hosts/{host_id}")
def get_host(host_id: int):
    with pool.connection() as conn:
        host = _get_host(conn, host_id)
        host["services"] = conn.execute(
            "SELECT port, protocol, service, category, last_seen FROM host_services WHERE host_id = %s ORDER BY port",
            (host_id,),
        ).fetchall()
        # What this host uses
        host["uses"] = conn.execute(
            """SELECT d.id, d.target_address, d.target_name, d.category, d.port, d.protocol,
                      d.discovered_by, d.notes, d.last_seen,
                      t.id AS target_host_id, t.hostname AS target_hostname, t.role AS target_role
               FROM dependencies d
               LEFT JOIN hosts t ON host(t.ip) = d.target_address
               WHERE d.source_host_id = %s
               ORDER BY d.category, d.target_address""",
            (host_id,),
        ).fetchall()
        # Who uses this host
        host["used_by"] = conn.execute(
            """SELECT d.id, d.category, d.port, d.protocol, d.discovered_by, d.notes, d.last_seen,
                      s.id AS source_host_id, host(s.ip) AS source_ip,
                      s.hostname AS source_hostname, s.role AS source_role
               FROM dependencies d
               JOIN hosts s ON s.id = d.source_host_id
               WHERE d.target_address = %s
               ORDER BY d.category, s.ip""",
            (host["ip"],),
        ).fetchall()
    return host


@app.put("/api/hosts/{host_id}")
def update_host(host_id: int, req: HostUpdate):
    fields = req.model_dump(exclude_unset=True)
    with pool.connection() as conn:
        before = _get_host(conn, host_id)
        if "mac" in fields and (fields["mac"] or None) == before["mac"]:
            del fields["mac"]   # unchanged: keep where it came from
        audit.note(target=before["ip"], detail=audit.changes(before, fields))
        if fields:
            sets = ", ".join(f"{k} = %s" for k in fields)
            if "mac" in fields:
                sets += ", mac_source = " + ("'manual'" if fields["mac"] else "NULL")
            conn.execute(
                f"UPDATE hosts SET {sets}, updated_at = now() WHERE id = %s",
                [v if v != "" else None for v in fields.values()] + [host_id],
            )
        return _get_host(conn, host_id)


@app.delete("/api/hosts/{host_id}", status_code=204)
def delete_host(host_id: int):
    with pool.connection() as conn:
        host = conn.execute("DELETE FROM hosts WHERE id = %s RETURNING host(ip) AS ip, hostname", (host_id,)).fetchone()
        if not host:
            raise HTTPException(404, "Host not found")
        audit.note(target=host["ip"], detail=host["hostname"])


# ---------------------------------------------------------------- dependencies

@app.post("/api/hosts/{host_id}/dependencies", status_code=201)
def add_dependency(host_id: int, req: DependencyIn):
    category = req.category.upper()
    if category not in services.categories():
        raise HTTPException(400, f"Unknown service type {req.category}")
    target = _validate_ip(req.target_address)
    audit.note(target=target, detail=f"{category}{f' on port {req.port}' if req.port else ''}")
    with pool.connection() as conn:
        host = _get_host(conn, host_id)
        if host["ip"] == target:
            raise HTTPException(400, "A host cannot depend on itself")
        dep_id = conn.execute(
            UPSERT_DEPENDENCY,
            (host_id, target, req.target_name or None, category, req.port, req.protocol, "manual", req.notes or None),
        ).fetchone()["id"]
    return {"id": dep_id}


@app.put("/api/dependencies/{dep_id}")
def update_dependency(dep_id: int, req: DependencyUpdate):
    fields = req.model_dump(exclude_unset=True)
    with pool.connection() as conn:
        dep = conn.execute(
            """SELECT d.*, host(s.ip) AS source_ip FROM dependencies d
               JOIN hosts s ON s.id = d.source_host_id WHERE d.id = %s""",
            (dep_id,),
        ).fetchone()
        if not dep:
            raise HTTPException(404, "Dependency not found")
        audit.note(target=f"{dep['source_ip']} → {dep['target_address']}")
        if "category" in fields:
            fields["category"] = (fields["category"] or "").upper()
            if fields["category"] not in services.categories():
                raise HTTPException(400, f"Unknown service type {req.category}")
        if "target_address" in fields:
            fields["target_address"] = _validate_ip(fields["target_address"] or "")
            if fields["target_address"] == dep["source_ip"]:
                raise HTTPException(400, "A host cannot depend on itself")
        for k in ("notes", "target_name"):
            if k in fields:
                fields[k] = (fields[k] or "").strip() or None
        fields = {k: v for k, v in fields.items() if v is not None or k in ("notes", "target_name")}
        # An edited target/category/port no longer reflects what discovery saw.
        if any(k in fields and fields[k] != dep[k] for k in ("target_address", "category", "port")):
            fields["discovered_by"] = "manual"
            if "target_name" not in fields and fields.get("target_address", dep["target_address"]) != dep["target_address"]:
                fields["target_name"] = None  # the old name belonged to the old target
        audit.note(detail=audit.changes(dep, {k: v for k, v in fields.items() if k != "discovered_by"}))
        if fields:
            sets = ", ".join(f"{k} = %s" for k in fields)
            try:
                conn.execute(
                    f"UPDATE dependencies SET {sets}, last_seen = now() WHERE id = %s",
                    [*fields.values(), dep_id],
                )
            except psycopg.errors.UniqueViolation:
                raise HTTPException(409, "This host already has a dependency with the same service, target and port")
        return conn.execute("SELECT * FROM dependencies WHERE id = %s", (dep_id,)).fetchone()


@app.delete("/api/dependencies/{dep_id}", status_code=204)
def delete_dependency(dep_id: int):
    with pool.connection() as conn:
        dep = conn.execute(
            """DELETE FROM dependencies d USING hosts s WHERE d.id = %s AND s.id = d.source_host_id
               RETURNING host(s.ip) AS source_ip, d.target_address, d.category""",
            (dep_id,),
        ).fetchone()
        if not dep:
            raise HTTPException(404, "Dependency not found")
        audit.note(target=f"{dep['source_ip']} → {dep['target_address']}", detail=dep["category"])


@app.post("/api/hosts/{host_id}/discover")
def discover(host_id: int, req: DiscoverRequest):
    if not req.password and not req.private_key:
        raise HTTPException(400, "Provide a password or a private key")
    if req.method == "winrm" and req.platform != "windows":
        raise HTTPException(400, "WinRM is only for Windows hosts")
    if req.method == "winrm" and req.private_key:
        raise HTTPException(400, "WinRM uses a password, not a private key")
    ssh_port = req.port or 22
    with pool.connection() as conn:
        host = _get_host(conn, host_id)
        saved = None if req.method != "ssh" else conn.execute(
            "SELECT key_type, key_data, fingerprint FROM ssh_host_keys WHERE ip = %s AND port = %s",
            (host["ip"], ssh_port),
        ).fetchone()
    detail = f"{req.platform} via {req.method} as {req.username}"
    if saved and req.accept_new_host_key:
        detail += f"; trusted a new SSH host key (was {saved['fingerprint']})"
    audit.note(target=host["ip"], detail=detail)
    known = (saved["key_type"], saved["key_data"]) if saved and not req.accept_new_host_key else None
    try:
        found = collector.collect(
            host["ip"], req.username, req.password, req.private_key, req.key_passphrase,
            req.port, req.platform, req.method, known_key=known,
        )
    except collector.HostKeyChanged as e:
        audit.note(detail=f"{detail}; refused: SSH host key changed to {e.got}")
        raise HTTPException(409, {"code": "host_key_changed", "message": str(e),
                                  "expected": e.expected, "got": e.got})
    except collector.CollectError as e:
        raise HTTPException(502, str(e))

    key = found["host_key"]
    if key and (key["new"] or req.accept_new_host_key):
        with pool.connection() as conn:
            conn.execute(
                """INSERT INTO ssh_host_keys (ip, port, key_type, key_data, fingerprint) VALUES (%s, %s, %s, %s, %s)
                   ON CONFLICT (ip, port) DO UPDATE SET key_type = EXCLUDED.key_type, key_data = EXCLUDED.key_data,
                       fingerprint = EXCLUDED.fingerprint, first_seen = now()""",
                (host["ip"], found["port"], key["type"], key["key"], key["fingerprint"]),
            )

    edges = (
        [(d["address"], d["name"], "DNS", 53, "udp") for d in found["dns"]]
        + [(n["address"], n["name"], "NTP", 123, "udp") for n in found["ntp"]]
        + [(a["address"], a["name"], "AUTH", 389, "tcp") for a in found["auth"]]
        + [(o["address"], None, o["category"], o["port"], "tcp") for o in found["outbound"]]
    )
    unknown_clients = []
    with pool.connection() as conn:
        conn.execute(
            """UPDATE hosts SET hostname = COALESCE(hostname, %s), os = COALESCE(os, %s),
                   last_seen = now(), updated_at = now() WHERE id = %s""",
            (found["hostname"], found["os"], host_id),
        )
        for addr, name, category, port, proto in edges:
            if addr != host["ip"]:
                conn.execute(UPSERT_DEPENDENCY, (host_id, addr, name, category, port, proto, req.method, None))
        # Inbound clients become "client uses this host" when the client is in the inventory.
        for c in found["inbound"]:
            client = conn.execute("SELECT id FROM hosts WHERE ip = %s::inet", (c["address"],)).fetchone()
            if client:
                conn.execute(
                    UPSERT_DEPENDENCY,
                    (client["id"], host["ip"], None, c["category"], c["port"], "tcp", req.method, c["service"]),
                )
            else:
                unknown_clients.append(c)

    return {
        "platform": found["platform"],
        "hostname": found["hostname"],
        "os": found["os"],
        "domain": found["domain"],
        "dns": found["dns"],
        "ntp": found["ntp"],
        "auth": found["auth"],
        "outbound": found["outbound"],
        "inbound": found["inbound"],
        "unknown_clients": unknown_clients,
        "listening_ports": found["listening_ports"],
        "ssh_host_key": {"fingerprint": key["fingerprint"], "type": key["type"], "new": key["new"]} if key else None,
        "dependencies_recorded": len(edges) + len(found["inbound"]) - len(unknown_clients),
    }


# ---------------------------------------------------------------- graph

def _label(ip: str, hostname: str | None, role: str | None = None) -> str:
    return "\n".join(x for x in (hostname, ip, f"[{role}]" if role else None) if x)


@app.get("/api/graph")
def graph(host_id: int | None = None, category: str | None = None):
    """vis-network data. With host_id: a flow tree for one server
    (consumers -> server -> service categories -> providers).
    Without: the full dependency topology."""
    if host_id is not None:
        h = get_host(host_id)
        center = f"h:{h['id']}"
        nodes = [{"id": center, "label": _label(h["ip"], h["hostname"], h["role"]),
                  "group": "center", "host_id": h["id"], "level": 2}]
        edges = []
        for d in h["uses"]:
            if category and d["category"] != category:
                continue
            cat_node = f"c:{d['category']}"
            if not any(n["id"] == cat_node for n in nodes):
                nodes.append({"id": cat_node, "label": d["category"], "group": "category", "level": 3})
                edges.append({"from": center, "to": cat_node})
            target = f"t:{d['category']}:{d['target_address']}"
            if not any(n["id"] == target for n in nodes):
                nodes.append({
                    "id": target,
                    "label": _label(d["target_address"], d["target_hostname"] or d["target_name"], d["target_role"]),
                    "group": d["category"] if d["target_host_id"] else "external",
                    "host_id": d["target_host_id"], "level": 4,
                })
            edges.append({"from": cat_node, "to": target, "label": str(d["port"]) if d["port"] else ""})
        for d in h["used_by"]:
            if category and d["category"] != category:
                continue
            consumer = f"u:{d['source_host_id']}"
            if not any(n["id"] == consumer for n in nodes):
                nodes.append({"id": consumer,
                              "label": _label(d["source_ip"], d["source_hostname"], d["source_role"]),
                              "group": "consumer", "host_id": d["source_host_id"], "level": 1})
            edges.append({"from": consumer, "to": center, "label": d["category"], "dashes": True})
        return {"nodes": nodes, "edges": edges}

    with pool.connection() as conn:
        params = [category] if category else []
        deps = conn.execute(
            f"""SELECT d.category, d.port, d.target_address, d.target_name,
                       s.id AS source_id, host(s.ip) AS source_ip, s.hostname AS source_hostname, s.role AS source_role,
                       t.id AS target_id, t.hostname AS target_hostname, t.role AS target_role
                FROM dependencies d
                JOIN hosts s ON s.id = d.source_host_id
                LEFT JOIN hosts t ON host(t.ip) = d.target_address
                {"WHERE d.category = %s" if category else ""}""",
            params,
        ).fetchall()
    nodes: dict[str, dict] = {}
    edges = []
    for d in deps:
        nodes.setdefault(d["source_ip"], {
            "id": d["source_ip"], "label": _label(d["source_ip"], d["source_hostname"], d["source_role"]),
            "group": "host", "host_id": d["source_id"],
        })
        tgt = nodes.setdefault(d["target_address"], {
            "id": d["target_address"],
            "label": _label(d["target_address"], d["target_hostname"] or d["target_name"], d["target_role"]),
            "group": "host" if d["target_id"] else "external", "host_id": d["target_id"],
        })
        if tgt["group"] == "host" and d["target_id"]:
            tgt["group"] = d["category"]  # colour providers by what they provide
        edges.append({"from": d["source_ip"], "to": d["target_address"],
                      "label": d["category"], "category": d["category"]})
    return {"nodes": list(nodes.values()), "edges": edges}
