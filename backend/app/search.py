"""Global search: one box for hosts, IP blocks, services and addresses.

Readable by every role. Each group is capped so the answer stays small; the
palette in the UI opens whatever is picked.

  address  - q is an IPv4 address: which block it's in, its state, and
             whether it's free (reuses the single-IP lookup)
  hosts    - IP (prefix), hostname, MAC (any notation), owner, role,
             environment, OS, description
  blocks   - name, network, description, VLAN ("vlan 20" or "20"), and the
             block holding a typed address or partial address ("10.0.10.")
  services - hosts with a matching port ("22", "22/tcp", "port 22") or
             service name ("ssh", "postgres")
"""

import ipaddress
import re

from fastapi import APIRouter, HTTPException, Query

from . import subnets
from .database import pool

router = APIRouter(prefix="/api/search", tags=["Search"])

LIMIT = 8


def _like(text: str) -> str:
    return "%" + re.sub(r"([%_\\])", r"\\\1", text) + "%"


@router.get("")
def search(q: str = Query(..., min_length=1, max_length=100), limit: int = Query(LIMIT, ge=1, le=25)):
    q = q.strip()
    if not q:
        raise HTTPException(400, "Type something to search for")
    like, prefix = _like(q), re.sub(r"([%_\\])", r"\\\1", q) + "%"
    bare = re.sub(r"[:.\-\s]", "", q).lower()
    mac_like = f"%{bare}%" if len(bare) >= 4 and re.fullmatch(r"[0-9a-f]+", bare) else None

    address = None
    try:
        address = subnets.lookup_ip(str(ipaddress.IPv4Address(q)))
    except (ValueError, HTTPException):
        pass

    m = re.fullmatch(r"(?:port\s*)?(\d{1,5})(?:\s*/\s*(tcp|udp))?", q, re.I)
    port, proto = (int(m.group(1)), (m.group(2) or "").lower() or None) if m and int(m.group(1)) <= 65535 else (None, None)
    vm = re.fullmatch(r"(?:vlan\s*)?(\d{1,4})", q, re.I)
    vlan = int(vm.group(1)) if vm and 1 <= int(vm.group(1)) <= 4094 else None
    # A complete address, or the start of one, finds the block it falls in.
    pm = re.fullmatch(r"(\d{1,3})(?:\.(\d{1,3})){0,3}\.?", q)
    probe = None
    if pm and q.count(".") >= 1:
        octets = [o for o in q.rstrip(".").split(".")]
        if all(0 <= int(o) <= 255 for o in octets):
            probe = ".".join(octets + ["0"] * (4 - len(octets)))

    with pool.connection() as conn:
        hosts = conn.execute(
            """SELECT h.id, host(h.ip) AS ip, h.hostname, h.mac::text AS mac, h.owner, h.role, h.environment, h.status,
                      CASE WHEN host(h.ip) = %(q)s THEN 0
                           WHEN host(h.ip) LIKE %(prefix)s THEN 1
                           WHEN h.hostname ILIKE %(prefix)s THEN 2
                           WHEN h.hostname ILIKE %(like)s THEN 3
                           ELSE 4 END AS rank,
                      CASE WHEN host(h.ip) LIKE %(prefix)s OR h.hostname ILIKE %(like)s THEN NULL
                           WHEN %(mac)s::text IS NOT NULL AND replace(h.mac::text, ':', '') LIKE %(mac)s THEN 'mac'
                           WHEN h.owner ILIKE %(like)s THEN 'owner'
                           WHEN h.role ILIKE %(like)s THEN 'role'
                           WHEN h.environment ILIKE %(like)s THEN 'environment'
                           WHEN h.os ILIKE %(like)s THEN 'os'
                           ELSE 'description' END AS matched
               FROM hosts h
               WHERE host(h.ip) LIKE %(prefix)s OR h.hostname ILIKE %(like)s OR h.owner ILIKE %(like)s
                  OR h.role ILIKE %(like)s OR h.environment ILIKE %(like)s OR h.os ILIKE %(like)s
                  OR h.description ILIKE %(like)s
                  OR (%(mac)s::text IS NOT NULL AND replace(h.mac::text, ':', '') LIKE %(mac)s)
               ORDER BY rank, h.ip LIMIT %(limit)s""",
            {"q": q, "like": like, "prefix": prefix, "mac": mac_like, "limit": limit + 1}).fetchall()

        blocks = conn.execute(
            """SELECT id, name, cidr::text AS cidr, vlan, description,
                      CASE WHEN %(probe)s::inet IS NOT NULL AND cidr >>= %(probe)s::inet THEN 0
                           WHEN name ILIKE %(prefix)s THEN 1 ELSE 2 END AS rank
               FROM subnets
               WHERE name ILIKE %(like)s OR cidr::text LIKE %(prefix)s OR description ILIKE %(like)s
                  OR vlan = %(vlan)s
                  OR (%(probe)s::inet IS NOT NULL AND cidr >>= %(probe)s::inet)
               ORDER BY rank, cidr LIMIT %(limit)s""",
            {"like": like, "prefix": prefix, "vlan": vlan, "probe": probe, "limit": limit + 1}).fetchall()

        svc = []
        if port is not None or (len(q) >= 2 and not q[0].isdigit()):
            svc = conn.execute(
                """SELECT s.port, s.protocol, s.service, s.category, h.id AS host_id, host(h.ip) AS ip, h.hostname
                   FROM host_services s JOIN hosts h ON h.id = s.host_id
                   WHERE (%(port)s::int IS NOT NULL AND s.port = %(port)s
                          AND (%(proto)s::text IS NULL OR s.protocol = %(proto)s))
                      OR (%(port)s::int IS NULL AND (s.service ILIKE %(like)s OR s.category ILIKE %(q)s))
                   ORDER BY s.port, h.ip LIMIT %(limit)s""",
                {"port": port, "proto": proto, "like": like, "q": q, "limit": limit + 1}).fetchall()
        svc_total = len(svc)
        if len(svc) > limit:
            svc_total = conn.execute(
                """SELECT count(*) AS n FROM host_services s
                   WHERE (%(port)s::int IS NOT NULL AND s.port = %(port)s
                          AND (%(proto)s::text IS NULL OR s.protocol = %(proto)s))
                      OR (%(port)s::int IS NULL AND (s.service ILIKE %(like)s OR s.category ILIKE %(q)s))""",
                {"port": port, "proto": proto, "like": like, "q": q}).fetchone()["n"]

    for h in hosts:
        h.pop("rank")
    for b in blocks:
        b.pop("rank")
    return {
        "q": q, "address": address,
        "hosts": hosts[:limit], "more_hosts": len(hosts) > limit,
        "blocks": blocks[:limit], "more_blocks": len(blocks) > limit,
        "services": svc[:limit], "services_total": svc_total,
    }
