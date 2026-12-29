"""One aggregated read for the dashboard page.

Reuses the IP-block state logic from subnets.py so the dashboard and the
IP blocks page can never disagree about used / free / reserved counts.
"""

from collections import Counter
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter

from . import subnets
from .database import pool

router = APIRouter(prefix="/api/dashboard", tags=["Dashboard"])

NOT_SET = "Not set"
STALE_AFTER = timedelta(days=7)
UTIL_WARN, UTIL_SERIOUS = 80, 90
WINDOWS_PORTS = {135, 445, 3389, 5985}
LINUX_HINTS = ("linux", "ubuntu", "debian", "centos", "red hat", "rhel", "rocky", "alma", "suse", "alpine", "fedora")


def _ranked(counter: Counter, top: int = 8) -> list[dict]:
    """Largest first; the tail past `top` folds into "Other"."""
    items = counter.most_common()
    head, tail = items[:top], items[top:]
    out = [{"label": k, "value": v} for k, v in head]
    if tail:
        out.append({"label": "Other", "value": sum(v for _, v in tail), "other": True})
    return out


def _os_family(os_name: str | None, ports: set[int]) -> tuple[str, bool]:
    """(family, inferred) - inferred=True when guessed from open ports."""
    name = (os_name or "").lower()
    if "windows" in name:
        return "Windows", False
    if any(h in name for h in LINUX_HINTS):
        return "Linux / Unix", False
    if name:
        return "Other", False
    if ports & WINDOWS_PORTS:
        return "Windows", True
    if 22 in ports:
        return "Linux / Unix", True
    return "Unknown", True


@router.get("")
def dashboard():
    now = datetime.now(timezone.utc)
    with pool.connection() as conn:
        subs = conn.execute(f"SELECT {subnets.SUBNET_COLUMNS} FROM subnets ORDER BY cidr").fetchall()
        blocks = [subnets._summary(s, subnets._ip_rows(conn, s)) for s in subs]

        hosts = conn.execute(
            """SELECT h.id, host(h.ip) AS ip, h.hostname, h.owner, h.role, h.environment, h.os, h.status,
                      h.first_seen, h.last_seen,
                      COALESCE(array_agg(s.port) FILTER (WHERE s.port IS NOT NULL), '{}') AS ports,
                      EXISTS (SELECT 1 FROM subnets b WHERE h.ip <<= b.cidr) AS in_block,
                      EXISTS (SELECT 1 FROM dependencies d
                              WHERE d.source_host_id = h.id OR d.target_address = host(h.ip)) AS has_deps
               FROM hosts h LEFT JOIN host_services s ON s.host_id = h.id
               GROUP BY h.id"""
        ).fetchall()

        service_cats = conn.execute(
            """SELECT category, count(DISTINCT host_id) AS hosts, count(*) AS ports
               FROM host_services GROUP BY category ORDER BY hosts DESC, category"""
        ).fetchall()
        top_ports = conn.execute(
            """SELECT port, protocol, service, category, count(*) AS hosts FROM host_services
               GROUP BY port, protocol, service, category ORDER BY hosts DESC, port LIMIT 10"""
        ).fetchall()

        dep_cats = conn.execute(
            "SELECT category, count(*) AS n FROM dependencies GROUP BY category ORDER BY n DESC, category"
        ).fetchall()
        dep_sources = conn.execute(
            "SELECT discovered_by AS source, count(*) AS n FROM dependencies GROUP BY discovered_by ORDER BY n DESC"
        ).fetchall()
        # Servers the most other servers depend on: the ones whose outage hurts most.
        critical = conn.execute(
            """SELECT d.target_address AS ip, t.id AS host_id, t.hostname, t.role, t.owner,
                      count(DISTINCT d.source_host_id) AS consumers,
                      array_agg(DISTINCT d.category ORDER BY d.category) AS categories
               FROM dependencies d LEFT JOIN hosts t ON host(t.ip) = d.target_address
               GROUP BY d.target_address, t.id, t.hostname, t.role, t.owner
               ORDER BY consumers DESC, d.target_address LIMIT 8"""
        ).fetchall()

        not_responding = conn.execute(
            """SELECT h.id, host(h.ip) AS ip, h.hostname, h.owner, o.last_checked, o.last_alive
               FROM hosts h JOIN scan_observations o ON o.ip = h.ip
               WHERE NOT o.alive AND h.status <> 'decommissioned'
               ORDER BY h.ip"""
        ).fetchall()
        unknown = conn.execute(
            """SELECT host(o.ip) AS ip, o.hostname, o.last_alive,
                      (SELECT b.name FROM subnets b WHERE o.ip <<= b.cidr LIMIT 1) AS block,
                      (SELECT b.id FROM subnets b WHERE o.ip <<= b.cidr LIMIT 1) AS block_id
               FROM scan_observations o
               WHERE o.alive AND NOT EXISTS (SELECT 1 FROM hosts h WHERE h.ip = o.ip)
               ORDER BY o.ip"""
        ).fetchall()
        last_scan = conn.execute("SELECT max(last_checked) AS t FROM scan_observations").fetchone()["t"]

    live = [h for h in hosts if h["status"] != "decommissioned"]
    count = lambda key: Counter((h[key] or NOT_SET) for h in live)

    os_counter, os_inferred = Counter(), 0
    for h in live:
        fam, inferred = _os_family(h["os"], set(h["ports"]))
        os_counter[fam] += 1
        os_inferred += inferred

    n = len(live) or 1
    pct = lambda k: round(100 * sum(1 for h in live if h[k]) / n, 1) if live else 0
    quality = [
        {"key": "owner", "label": "Owner recorded", "pct": pct("owner"), "missing": sum(1 for h in live if not h["owner"])},
        {"key": "hostname", "label": "Hostname recorded", "pct": pct("hostname"), "missing": sum(1 for h in live if not h["hostname"])},
        {"key": "role", "label": "Role recorded", "pct": pct("role"), "missing": sum(1 for h in live if not h["role"])},
        {"key": "environment", "label": "Environment recorded", "pct": pct("environment"), "missing": sum(1 for h in live if not h["environment"])},
        {"key": "deps", "label": "Dependencies mapped", "pct": pct("has_deps"), "missing": sum(1 for h in live if not h["has_deps"])},
    ]

    for b in blocks:
        b["stale"] = b["last_scanned"] is None or now - b["last_scanned"] > STALE_AFTER

    totals = {
        "hosts": len(live),
        "decommissioned": len(hosts) - len(live),
        "added_7d": sum(1 for h in hosts if now - h["first_seen"] <= timedelta(days=7)),
        "outside_blocks": sum(1 for h in live if not h["in_block"]),
        "blocks": len(blocks),
        **{k: sum(b[k] for b in blocks) for k in ("usable", "used", "reserved", "free", "unmanaged", "not_responding")},
        "open_ports": sum(c["ports"] for c in service_cats),
        "dependencies": sum(c["n"] for c in dep_cats),
        "unknown_devices": len(unknown),
        "not_responding_hosts": len(not_responding),
        "last_scan": last_scan,
    }
    totals["utilization"] = round(100 * (totals["used"] + totals["reserved"]) / totals["usable"], 1) if totals["usable"] else 0

    # Ordered most to least urgent; each carries a status level for icon + label.
    attention = []
    if unknown:
        attention.append({"level": "critical", "title": f"{len(unknown)} unknown device{'s' if len(unknown) != 1 else ''}",
                          "detail": "Answering scans but not in the inventory.", "link": "#blocks"})
    for b in sorted(blocks, key=lambda x: -x["utilization"]):
        if b["utilization"] >= UTIL_WARN:
            attention.append({"level": "serious" if b["utilization"] >= UTIL_SERIOUS else "warning",
                              "title": f"{b['name']} is {b['utilization']}% full",
                              "detail": f"{b['free']} free of {b['usable']} in {b['cidr']}.", "link": f"#blocks/{b['id']}"})
    if not_responding:
        attention.append({"level": "warning", "title": f"{len(not_responding)} assigned IP{'s' if len(not_responding) != 1 else ''} not responding",
                          "detail": "In the inventory but didn't answer the last scan.", "link": "#inventory"})
    never = [b for b in blocks if b["last_scanned"] is None]
    stale = [b for b in blocks if b["stale"] and b["last_scanned"] is not None]
    if never:
        attention.append({"level": "warning", "title": f"{len(never)} block{'s' if len(never) != 1 else ''} never scanned",
                          "detail": ", ".join(b["name"] for b in never) + " — used counts come from the inventory only.", "link": "#blocks"})
    if stale:
        attention.append({"level": "warning", "title": f"{len(stale)} block{'s' if len(stale) != 1 else ''} not scanned for 7+ days",
                          "detail": ", ".join(b["name"] for b in stale), "link": "#blocks"})
    missing_owner = quality[0]["missing"]
    if missing_owner:
        attention.append({"level": "info", "title": f"{missing_owner} host{'s' if missing_owner != 1 else ''} without an owner",
                          "detail": "Record who uses each IP from the inventory.", "link": "#inventory"})
    if totals["outside_blocks"]:
        attention.append({"level": "info", "title": f"{totals['outside_blocks']} host{'s' if totals['outside_blocks'] != 1 else ''} outside every IP block",
                          "detail": "Add the missing block to track their addresses.", "link": "#blocks"})

    return {
        "generated_at": now,
        "totals": totals,
        "blocks": [{k: b[k] for k in ("id", "name", "cidr", "vlan", "usable", "used", "reserved", "free", "unmanaged",
                                      "not_responding", "utilization", "last_scanned", "stale")} for b in blocks],
        "environments": _ranked(count("environment")),
        "roles": _ranked(count("role")),
        "owners": _ranked(count("owner")),
        "statuses": _ranked(Counter(h["status"] for h in hosts)),
        "os": {"items": _ranked(os_counter, top=5), "inferred": os_inferred},
        "service_categories": service_cats,
        "top_ports": top_ports,
        "dependency_categories": dep_cats,
        "dependency_sources": dep_sources,
        "critical_servers": critical,
        "quality": quality,
        "unknown_devices": unknown[:10],
        "not_responding": not_responding[:10],
        "attention": attention,
    }
