"""Import inventory hosts from a CSV file.

Reads the inventory export's own columns, so an exported file imports straight
back, plus common spreadsheet names ("IP Address", "Name", "Env"…). Only `ip` is
required (IPv4 only); unknown columns are ignored and reported.

Two steps: /check parses and reports what would happen without writing, and
the import itself applies it in one transaction. Rows with problems are listed
by line number and left out; the rest still import.

Existing addresses are updated (mode "update") or left alone ("skip"). An empty
cell never clears a value: an import only adds or replaces information.
MAC addresses may use any common notation.
Services ("SSH/22 HTTPS/443", "22/tcp" or "22") and dependencies
("NTP->10.0.0.1") are added; nothing already recorded is removed.
"""

import csv
import io
import ipaddress
import re
from typing import Literal

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from . import audit, services
from .database import pool
from .schemas import MAX_BULK_HOSTS, normalize_mac

router = APIRouter(prefix="/api/hosts/import", tags=["Inventory"])

MAX_BYTES = 2 * 1024 * 1024        # nginx accepts 2 MB bodies
MAX_ROWS = MAX_BULK_HOSTS * 2      # 8,192
PREVIEW_ROWS = 200
MAX_ERRORS = 200
STATUSES = ("active", "inactive", "reserved", "decommissioned")
TEXT_FIELDS = ("hostname", "mac", "owner", "role", "environment", "os", "description", "status")
LIMITS = {"description": 2000}     # everything else: 255

# Header (lower-cased, spaces/dashes/underscores removed) -> field.
ALIASES = {
    "ip": "ip", "ipaddress": "ip", "address": "ip", "ipv4": "ip", "ipv4address": "ip", "host_ip": "ip", "hostip": "ip",
    "hostname": "hostname", "name": "hostname", "host": "hostname", "hostnamefqdn": "hostname", "fqdn": "hostname",
    "dnsname": "hostname", "servername": "hostname", "server": "hostname",
    "mac": "mac", "macaddress": "mac", "hwaddress": "mac", "hardwareaddress": "mac", "physicaladdress": "mac",
    "ethernet": "mac", "ethernetaddress": "mac",
    "owner": "owner", "team": "owner", "contact": "owner", "responsible": "owner",
    "role": "role", "function": "role", "type": "role",
    "environment": "environment", "env": "environment",
    "os": "os", "operatingsystem": "os", "platform": "os",
    "status": "status", "state": "status",
    "description": "description", "notes": "description", "note": "description", "comment": "description",
    "comments": "description",
    "services": "services", "ports": "services", "openports": "services",
    "uses": "uses", "dependencies": "uses", "dependson": "uses",
}
# Export-only columns that are expected and silently skipped.
EXPORT_ONLY = {"firstseen", "lastseen"}


class ImportIn(BaseModel):
    csv: str = Field(..., max_length=MAX_BYTES)
    mode: Literal["update", "skip"] = "update"


def _key(header: str) -> str:
    return re.sub(r"[\s_\-./]+", "", header.strip().lower())


def _cell(value: str | None) -> str:
    """Trim, and undo the export's formula guard (a leading ' before = + - @)."""
    v = (value or "").strip()
    if len(v) > 1 and v[0] == "'" and v[1] in "=+-@\t\r":
        v = v[1:]
    return v


def _reader(text: str) -> csv.reader:
    text = text.lstrip("\ufeff")               # Excel's UTF-8 marker
    first = text.split("\n", 1)[0]
    try:
        dialect = csv.Sniffer().sniff(first, delimiters=",;\t")
    except csv.Error:
        dialect = csv.excel
    return csv.reader(io.StringIO(text), delimiter=dialect.delimiter, quotechar='"', doublequote=True)


def _parse_services(text: str) -> tuple[list[tuple], list[str]]:
    """'SSH/22 HTTPS/443', '22/tcp, 53/udp' or '22 80' -> (port, proto, name, category)."""
    out, bad = [], []
    for tok in re.split(r"[\s,;]+", text):
        if not tok:
            continue
        m = re.fullmatch(r"(\d{1,5})(?:/(tcp|udp))?", tok, re.I) or None
        if m:
            port, proto = int(m.group(1)), (m.group(2) or "").lower()
        else:
            m = re.fullmatch(r"(.+)/(\d{1,5})", tok)
            if not m:
                bad.append(tok)
                continue
            port, proto = int(m.group(2)), ""
        if not 1 <= port <= 65535:
            bad.append(tok)
            continue
        if not proto:  # the export doesn't say: prefer whichever the catalogue knows
            known_tcp = services.lookup(port, "tcp")[0] != f"tcp/{port}"
            known_udp = services.lookup(port, "udp")[0] != f"udp/{port}"
            proto = "udp" if known_udp and not known_tcp else "tcp"
        name, category = services.lookup(port, proto)
        out.append((port, proto, name, category))
    return out, bad


def _parse_uses(text: str) -> tuple[list[tuple], list[str]]:
    """'NTP->10.0.0.1 DNS->dns1' -> (category, target)."""
    out, bad = [], []
    for tok in re.split(r"[\s,;]+", text):
        if not tok:
            continue
        cat, sep, target = tok.partition("->")
        if not sep or not cat.strip() or not target.strip() or len(cat) > 32 or len(target) > 64:
            bad.append(tok)
            continue
        out.append((cat.strip().upper(), target.strip()))
    return out, bad


def _plan(req: ImportIn) -> dict:
    """Parse and compare with the database. Writes nothing."""
    if not req.csv.strip():
        raise HTTPException(400, "The file is empty")
    rows = _reader(req.csv)
    try:
        header = next(rows)
    except (StopIteration, csv.Error):
        raise HTTPException(400, "The file has no header row")
    fields, ignored = {}, []
    for i, h in enumerate(header):
        f = ALIASES.get(_key(h))
        if f and f not in fields.values():
            fields[i] = f
        elif _key(h) and _key(h) not in EXPORT_ONLY:
            ignored.append(h.strip())
    if "ip" not in fields.values():
        raise HTTPException(400, "No IP address column found. Name one column \"ip\" (or \"IP Address\").")

    errors, parsed, seen = [], [], {}
    total = 0

    def error(line, ip, msg):
        if len(errors) < MAX_ERRORS:
            errors.append({"line": line, "ip": ip, "message": msg})

    try:
        for row in rows:
            line = rows.line_num
            if not any(c.strip() for c in row):
                continue
            total += 1
            if total > MAX_ROWS:
                raise HTTPException(400, f"Too many rows: the limit is {MAX_ROWS:,} per file")
            rec = {f: _cell(row[i]) if i < len(row) else "" for i, f in fields.items()}
            raw_ip = rec.pop("ip")
            try:
                ip = str(ipaddress.IPv4Address(raw_ip))
            except ValueError:
                error(line, raw_ip, "Not a valid IPv4 address" if raw_ip else "The IP address is empty")
                continue
            if ip in seen:
                error(line, ip, f"Same address as line {seen[ip]}")
                continue
            problems = []
            if rec.get("status"):
                rec["status"] = rec["status"].lower()
                if rec["status"] not in STATUSES:
                    problems.append(f"Status must be one of: {', '.join(STATUSES)}")
            if rec.get("mac"):
                try:
                    rec["mac"] = normalize_mac(rec["mac"])
                except ValueError as e:
                    problems.append(str(e))
            for f in TEXT_FIELDS:
                if len(rec.get(f) or "") > LIMITS.get(f, 255):
                    problems.append(f"{f.capitalize()} is longer than {LIMITS.get(f, 255)} characters")
            svc, bad_svc = _parse_services(rec.pop("services", ""))
            uses, bad_uses = _parse_uses(rec.pop("uses", ""))
            if bad_svc:
                problems.append(f"Can't read services: {', '.join(bad_svc[:5])} (use SSH/22, 22/tcp or 22)")
            if bad_uses:
                problems.append(f"Can't read dependencies: {', '.join(bad_uses[:5])} (use NTP->10.0.0.1)")
            if problems:
                error(line, ip, "; ".join(problems))
                continue
            seen[ip] = line
            parsed.append({"line": line, "ip": ip, "values": {k: v for k, v in rec.items() if v},
                           "services": svc, "uses": uses})
    except csv.Error as e:
        raise HTTPException(400, f"Can't read the file at line {rows.line_num}: {e}")

    with pool.connection() as conn:
        existing = {r["ip"]: r for r in conn.execute(
            f"SELECT id, host(ip) AS ip, {', '.join(f'{f}::text AS {f}' for f in TEXT_FIELDS)} FROM hosts "
            "WHERE ip = ANY(%s::inet[])",
            ([p["ip"] for p in parsed],)).fetchall()}
        ids = [h["id"] for h in existing.values()]
        have_svc = {(r["host_id"], r["port"], r["protocol"]) for r in conn.execute(
            "SELECT host_id, port, protocol FROM host_services WHERE host_id = ANY(%s)", (ids,)).fetchall()}
        have_dep = {(r["source_host_id"], r["category"], r["target_address"]) for r in conn.execute(
            "SELECT source_host_id, category, target_address FROM dependencies WHERE source_host_id = ANY(%s)",
            (ids,)).fetchall()}

    for p in parsed:
        cur = existing.get(p["ip"])
        if not cur:
            p["action"], p["changes"] = "add", p["values"]
            continue
        p["host_id"] = cur["id"]
        p["changes"] = {k: v for k, v in p["values"].items() if v != (cur[k] or "")}
        p["services"] = [s for s in p["services"] if (cur["id"], s[0], s[1]) not in have_svc]
        p["uses"] = [u for u in p["uses"] if (cur["id"], u[0], u[1]) not in have_dep]
        if req.mode == "skip":
            p["action"] = "skip"
        elif p["changes"] or p["services"] or p["uses"]:
            p["action"] = "update"
        else:
            p["action"] = "unchanged"

    count = lambda a: sum(1 for p in parsed if p["action"] == a)
    return {
        "rows": total, "add": count("add"), "update": count("update"), "unchanged": count("unchanged"),
        "skip": count("skip"), "invalid": total - len(parsed), "errors": errors,
        "columns": sorted(set(fields.values()), key=list(ALIASES.values()).index), "ignored": ignored,
        "items": parsed,
    }


def _public(plan: dict) -> dict:
    preview = [{"line": p["line"], "ip": p["ip"], "action": p["action"], "changes": p["changes"],
                "services": [f"{s[2]}/{s[0]}" for s in p["services"]],
                "uses": [f"{u[0]}->{u[1]}" for u in p["uses"]]}
               for p in plan["items"] if p["action"] in ("add", "update")][:PREVIEW_ROWS]
    return {k: v for k, v in plan.items() if k != "items"} | {"preview": preview}


@router.post("/check")
def check(req: ImportIn):
    plan = _plan(req)
    audit.note(detail=_summary(plan) + " (nothing saved)")
    return _public(plan)


@router.post("")
def run_import(req: ImportIn):
    plan = _plan(req)
    todo = [p for p in plan["items"] if p["action"] in ("add", "update")]
    with pool.connection() as conn:
        for p in todo:
            v = p["changes"]
            if p["action"] == "add":
                p["host_id"] = conn.execute(
                    f"""INSERT INTO hosts (ip, mac_source, {', '.join(TEXT_FIELDS)})
                        VALUES (%s, %s, {', '.join(['%s'] * len(TEXT_FIELDS))})
                        ON CONFLICT (ip) DO NOTHING RETURNING id""",
                    [p["ip"], "manual" if v.get("mac") else None]
                    + [v.get(f) or ("active" if f == "status" else None) for f in TEXT_FIELDS],
                ).fetchone()
                if p["host_id"] is None:   # added by someone else since the check: leave it be
                    p["action"] = "unchanged"
                    continue
                p["host_id"] = p["host_id"]["id"]
            elif v:
                sets = ", ".join(f"{k} = %s" for k in v) + (", mac_source = 'manual'" if "mac" in v else "")
                conn.execute(f"UPDATE hosts SET {sets}, updated_at = now() WHERE id = %s",
                             [*v.values(), p["host_id"]])
            with conn.cursor() as cur:
                cur.executemany(
                    """INSERT INTO host_services (host_id, port, protocol, service, category) VALUES (%s, %s, %s, %s, %s)
                       ON CONFLICT (host_id, port, protocol) DO NOTHING""",
                    [(p["host_id"], *s) for s in p["services"]])
                cur.executemany(
                    """INSERT INTO dependencies (source_host_id, target_address, category, port, discovered_by, notes)
                       VALUES (%s, %s, %s, 0, 'manual', 'Imported from CSV')
                       ON CONFLICT (source_host_id, target_address, category, port) DO NOTHING""",
                    [(p["host_id"], u[1], u[0]) for u in p["uses"]])
    plan["add"] = sum(1 for p in todo if p["action"] == "add")
    plan["update"] = sum(1 for p in todo if p["action"] == "update")
    n = plan["add"] + plan["update"]
    audit.note(target=f"{n} host{'s' if n != 1 else ''}", detail=_summary(plan))
    return _public(plan)


def _summary(plan: dict) -> str:
    parts = [f"{plan['rows']} rows", f"{plan['add']} added", f"{plan['update']} updated"]
    if plan["unchanged"]:
        parts.append(f"{plan['unchanged']} unchanged")
    if plan["skip"]:
        parts.append(f"{plan['skip']} existing skipped")
    if plan["invalid"]:
        parts.append(f"{plan['invalid']} with errors")
    return ", ".join(parts)
