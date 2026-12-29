"""Service types: the categories ports and dependencies are grouped by (NTP,
DNS, WEB, ...), and which ports identify each one.

Scans probe every TCP port that some type claims and label what answers with
that type; discovery and the dependency forms use the same list. Changing a
type updates the records already saved, so the inventory never shows a type
that no longer exists.
"""

import re
from typing import Annotated, Literal

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from . import audit, services
from .database import pool

router = APIRouter(prefix="/api/service-types", tags=["Service types"])

NAME_RE = re.compile(r"[A-Z0-9][A-Z0-9_-]{1,23}")

MIGRATIONS = """
CREATE TABLE IF NOT EXISTS service_types (
    name        TEXT PRIMARY KEY,
    description TEXT,
    color       TEXT NOT NULL,
    position    INT NOT NULL DEFAULT 1000,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS service_ports (
    port     INT NOT NULL CHECK (port BETWEEN 1 AND 65535),
    protocol TEXT NOT NULL CHECK (protocol IN ('tcp', 'udp')),
    service  TEXT NOT NULL,
    type     TEXT NOT NULL REFERENCES service_types(name) ON UPDATE CASCADE ON DELETE CASCADE,
    PRIMARY KEY (port, protocol)
);
"""


def migrate() -> None:
    with pool.connection() as conn:
        conn.execute(MIGRATIONS)
        if not conn.execute("SELECT 1 FROM service_types LIMIT 1").fetchone():
            for i, (name, color, desc) in enumerate(services.SEED_TYPES):
                conn.execute("INSERT INTO service_types (name, description, color, position) VALUES (%s, %s, %s, %s)",
                             (name, desc, color, i))
            for (port, proto), (svc, typ) in services.SERVICES.items():
                conn.execute("INSERT INTO service_ports (port, protocol, service, type) VALUES (%s, %s, %s, %s)",
                             (port, proto, svc, typ))
        services.reload(conn)


# ---------------------------------------------------------------- models

class PortIn(BaseModel):
    port: int = Field(..., ge=1, le=65535)
    protocol: Literal["tcp", "udp"] = "tcp"
    service: str = Field(..., min_length=1, max_length=40)


Color = Literal[tuple(services.COLORS)]  # type: ignore[valid-type]


class TypeIn(BaseModel):
    name: str = Field(..., max_length=24)
    description: str | None = Field(None, max_length=200)
    color: Color = "cyan"
    ports: Annotated[list[PortIn], Field(max_length=200)] = []


class TypeUpdate(BaseModel):
    name: str | None = Field(None, max_length=24)
    description: str | None = Field(None, max_length=200)
    color: Color | None = None
    ports: Annotated[list[PortIn], Field(max_length=200)] | None = None


# ---------------------------------------------------------------- helpers

def _name(value: str) -> str:
    name = value.strip().upper().replace(" ", "-")
    if not NAME_RE.fullmatch(name):
        raise HTTPException(400, "Name must be 2-24 characters: letters, digits, dash or underscore")
    return name


def _clean_ports(ports: list[PortIn]) -> list[tuple[int, str, str]]:
    seen, out = set(), []
    for p in ports:
        key = (p.port, p.protocol)
        if key in seen:
            raise HTTPException(400, f"Port {p.port}/{p.protocol} is listed twice")
        seen.add(key)
        out.append((p.port, p.protocol, p.service.strip()))
    return out


def _check_port_owners(conn, ports: list[tuple[int, str, str]], own: str | None) -> None:
    """A port can identify only one type: say which one has it already."""
    if not ports:
        return
    taken = conn.execute(
        """SELECT port, protocol, type FROM service_ports
           WHERE (port, protocol) IN (SELECT * FROM unnest(%s::int[], %s::text[])) AND type IS DISTINCT FROM %s
           ORDER BY port""",
        ([p[0] for p in ports], [p[1] for p in ports], own),
    ).fetchall()
    if taken:
        listed = ", ".join(f"{t['port']}/{t['protocol']} ({t['type']})" for t in taken[:5])
        raise HTTPException(409, f"Already used by another service type: {listed}. Remove it there first.")


def _move_dependencies(conn, src: str, dst: str) -> None:
    """Re-label dependencies; where the target label already exists for the same
    server, target and port, the duplicate is dropped instead."""
    conn.execute(
        """DELETE FROM dependencies d WHERE d.category = %s AND EXISTS (
               SELECT 1 FROM dependencies o WHERE o.source_host_id = d.source_host_id
               AND o.target_address = d.target_address AND o.port = d.port AND o.category = %s)""",
        (src, dst),
    )
    conn.execute("UPDATE dependencies SET category = %s WHERE category = %s", (dst, src))


def _apply_ports(conn, name: str, ports: list[tuple[int, str, str]]) -> None:
    """Replace a type's ports and relabel open ports already recorded on hosts."""
    old = conn.execute("SELECT port, protocol FROM service_ports WHERE type = %s", (name,)).fetchall()
    new_keys = {(p, proto) for p, proto, _ in ports}
    dropped = [(o["port"], o["protocol"]) for o in old if (o["port"], o["protocol"]) not in new_keys]
    conn.execute("DELETE FROM service_ports WHERE type = %s", (name,))
    for port, proto, svc in ports:
        conn.execute("INSERT INTO service_ports (port, protocol, service, type) VALUES (%s, %s, %s, %s)",
                     (port, proto, svc, name))
        conn.execute("UPDATE host_services SET service = %s, category = %s WHERE port = %s AND protocol = %s",
                     (svc, name, port, proto))
    for port, proto in dropped:  # no type claims these any more
        conn.execute(
            "UPDATE host_services SET service = %s, category = %s WHERE port = %s AND protocol = %s AND category = %s",
            (f"{proto}/{port}", services.OTHER, port, proto, name),
        )


def _usage(conn) -> dict[str, dict]:
    rows = conn.execute(
        """SELECT t.name,
                  (SELECT count(DISTINCT host_id) FROM host_services s WHERE s.category = t.name) AS hosts,
                  (SELECT count(*) FROM host_services s WHERE s.category = t.name) AS open_ports,
                  (SELECT count(*) FROM dependencies d WHERE d.category = t.name) AS dependencies
           FROM service_types t"""
    ).fetchall()
    return {r["name"]: r for r in rows}


def _load(conn, name: str | None = None) -> list[dict]:
    types = conn.execute(
        f"""SELECT name, description, color, updated_at FROM service_types
            {"WHERE name = %s" if name else ""} ORDER BY position, name""",
        (name,) if name else (),
    ).fetchall()
    ports = conn.execute("SELECT port, protocol, service, type FROM service_ports ORDER BY port, protocol").fetchall()
    usage = _usage(conn)
    for t in types:
        t["system"] = t["name"] == services.OTHER
        t["ports"] = [{k: p[k] for k in ("port", "protocol", "service")} for p in ports if p["type"] == t["name"]]
        u = usage.get(t["name"], {})
        t.update(hosts=u.get("hosts", 0), open_ports=u.get("open_ports", 0), dependencies=u.get("dependencies", 0))
    return types


def _get(conn, name: str) -> dict:
    found = _load(conn, name.upper())
    if not found:
        raise HTTPException(404, "Service type not found")
    return found[0]


def _summary_ports(ports) -> str:
    return ", ".join(f"{p[0]}/{p[1]}" for p in ports) if ports else "no ports"


# ---------------------------------------------------------------- routes

@router.get("")
def list_types():
    with pool.connection() as conn:
        return _load(conn)


@router.post("", status_code=201)
def create_type(req: TypeIn):
    name = _name(req.name)
    ports = _clean_ports(req.ports)
    audit.note(target=name, detail=_summary_ports(ports))
    with pool.connection() as conn:
        if conn.execute("SELECT 1 FROM service_types WHERE name = %s", (name,)).fetchone():
            raise HTTPException(409, f"Service type {name} already exists")
        _check_port_owners(conn, ports, None)
        conn.execute(
            "INSERT INTO service_types (name, description, color, position) VALUES (%s, %s, %s, "
            "(SELECT COALESCE(max(position), 0) + 1 FROM service_types WHERE name <> %s))",
            (name, (req.description or "").strip() or None, req.color, services.OTHER),
        )
        # Keep OTHER last.
        conn.execute("UPDATE service_types SET position = 100000 WHERE name = %s", (services.OTHER,))
        _apply_ports(conn, name, ports)
        services.reload(conn)
        return _get(conn, name)


@router.put("/{name}")
def update_type(name: str, req: TypeUpdate):
    fields = req.model_dump(exclude_unset=True)
    with pool.connection() as conn:
        before = _get(conn, name)
        name = before["name"]
        audit.note(target=name)
        changes = {}
        new_name = _name(fields["name"]) if fields.get("name") else name
        if new_name != name:
            if before["system"]:
                raise HTTPException(400, f"{services.OTHER} can't be renamed: unmatched ports are filed there")
            if conn.execute("SELECT 1 FROM service_types WHERE name = %s", (new_name,)).fetchone():
                raise HTTPException(409, f"Service type {new_name} already exists")
            changes["name"] = new_name
        if "description" in fields:
            changes["description"] = (fields["description"] or "").strip() or None
        if fields.get("color"):
            changes["color"] = fields["color"]
        ports = _clean_ports(req.ports) if req.ports is not None else None
        if ports is not None:
            _check_port_owners(conn, ports, name)

        detail = audit.changes(before, {k: v for k, v in changes.items()})
        if ports is not None:
            old = {(p["port"], p["protocol"]) for p in before["ports"]}
            new = {(p, proto) for p, proto, _ in ports}
            added, removed = sorted(new - old), sorted(old - new)
            port_note = ", ".join(x for x in (
                f"added {_summary_ports(added)}" if added else "",
                f"removed {_summary_ports(removed)}" if removed else "") if x)
            detail = ", ".join(x for x in (detail if detail != "No changes" else "", port_note) if x) or "No changes"
        audit.note(target=name if new_name == name else f"{name} → {new_name}", detail=detail)

        if changes:
            sets = ", ".join(f"{k} = %s" for k in changes)
            conn.execute(f"UPDATE service_types SET {sets}, updated_at = now() WHERE name = %s", (*changes.values(), name))
        if new_name != name:  # service_ports follows through ON UPDATE CASCADE
            conn.execute("UPDATE host_services SET category = %s WHERE category = %s", (new_name, name))
            _move_dependencies(conn, name, new_name)
        if ports is not None:
            _apply_ports(conn, new_name, ports)
        services.reload(conn)
        return _get(conn, new_name)


@router.delete("/{name}", status_code=204)
def delete_type(name: str):
    with pool.connection() as conn:
        t = _get(conn, name)
        if t["system"]:
            raise HTTPException(400, f"{services.OTHER} can't be deleted: unmatched ports are filed there")
        audit.note(target=t["name"], detail=f"{t['open_ports']} open ports and {t['dependencies']} dependencies moved to {services.OTHER}")
        conn.execute("UPDATE host_services SET category = %s WHERE category = %s", (services.OTHER, t["name"]))
        _move_dependencies(conn, t["name"], services.OTHER)
        conn.execute("DELETE FROM service_types WHERE name = %s", (t["name"],))
        services.reload(conn)
