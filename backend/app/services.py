"""Well-known ports and the dependency category each one belongs to."""

# (port, protocol) -> (service name, category)
SERVICES: dict[tuple[int, str], tuple[str, str]] = {
    (21, "tcp"): ("FTP", "FILE"),
    (22, "tcp"): ("SSH", "MGMT"),
    (23, "tcp"): ("Telnet", "MGMT"),
    (25, "tcp"): ("SMTP", "MAIL"),
    (53, "tcp"): ("DNS", "DNS"),
    (53, "udp"): ("DNS", "DNS"),
    (80, "tcp"): ("HTTP", "WEB"),
    (88, "tcp"): ("Kerberos", "AUTH"),
    (110, "tcp"): ("POP3", "MAIL"),
    (123, "udp"): ("NTP", "NTP"),
    (135, "tcp"): ("MS-RPC", "MGMT"),
    (139, "tcp"): ("NetBIOS", "FILE"),
    (143, "tcp"): ("IMAP", "MAIL"),
    (389, "tcp"): ("LDAP", "AUTH"),
    (443, "tcp"): ("HTTPS", "WEB"),
    (445, "tcp"): ("SMB", "FILE"),
    (465, "tcp"): ("SMTPS", "MAIL"),
    (587, "tcp"): ("SMTP-Submission", "MAIL"),
    (636, "tcp"): ("LDAPS", "AUTH"),
    (993, "tcp"): ("IMAPS", "MAIL"),
    (1433, "tcp"): ("MSSQL", "DATABASE"),
    (1521, "tcp"): ("Oracle", "DATABASE"),
    (2049, "tcp"): ("NFS", "FILE"),
    (3268, "tcp"): ("AD-GlobalCatalog", "AUTH"),
    (3306, "tcp"): ("MySQL/MariaDB", "DATABASE"),
    (3389, "tcp"): ("RDP", "MGMT"),
    (5380, "tcp"): ("DNS-Web-Console", "WEB"),
    (5432, "tcp"): ("PostgreSQL", "DATABASE"),
    (5672, "tcp"): ("RabbitMQ", "QUEUE"),
    (5900, "tcp"): ("VNC", "MGMT"),
    (5985, "tcp"): ("WinRM", "MGMT"),
    (6379, "tcp"): ("Redis", "CACHE"),
    (8080, "tcp"): ("HTTP-Alt", "WEB"),
    (8443, "tcp"): ("HTTPS-Alt", "WEB"),
    (9092, "tcp"): ("Kafka", "QUEUE"),
    (9200, "tcp"): ("Elasticsearch", "DATABASE"),
    (11211, "tcp"): ("Memcached", "CACHE"),
    (27017, "tcp"): ("MongoDB", "DATABASE"),
}

# Starting list of service types, used once to fill an empty database. After
# that, people manage types and their ports on the Service types page, and the
# copies below in memory are refreshed from the database (see reload()).
SEED_TYPES = [
    ("NTP", "violet", "Time synchronisation"),
    ("DNS", "emerald", "Name resolution"),
    ("DATABASE", "pink", "Database servers"),
    ("AUTH", "amber", "Directory and authentication (LDAP, Kerberos)"),
    ("MAIL", "orange", "Email"),
    ("WEB", "blue", "Web servers and HTTP APIs"),
    ("CACHE", "red", "In-memory caches"),
    ("QUEUE", "purple", "Message brokers"),
    ("FILE", "slate", "File sharing"),
    ("MGMT", "gray", "Remote management (SSH, RDP, WinRM)"),
    ("OTHER", "stone", "Anything no other type claims"),
]
OTHER = "OTHER"   # always exists: unmatched ports and orphaned records land here

# Colour names the UI knows (each has a dark- and a white-theme shade).
COLORS = ["violet", "emerald", "pink", "amber", "orange", "blue", "red", "purple", "slate", "gray",
          "stone", "cyan", "lime", "teal", "indigo", "rose", "sky", "yellow"]

_ports: dict[tuple[int, str], tuple[str, str]] = dict(SERVICES)
_types: list[str] = [t[0] for t in SEED_TYPES]


def reload(conn) -> None:
    """Refresh the in-memory catalogue after a change (one backend process)."""
    global _ports, _types
    _types = [r["name"] for r in conn.execute("SELECT name FROM service_types ORDER BY position, name")]
    _ports = {(r["port"], r["protocol"]): (r["service"], r["type"])
              for r in conn.execute("SELECT port, protocol, service, type FROM service_ports")}


def categories() -> list[str]:
    return list(_types)


def default_tcp_ports() -> list[int]:
    """Every TCP port some service type claims: what a scan probes by default."""
    return sorted(p for p, proto in _ports if proto == "tcp")


def lookup(port: int, protocol: str = "tcp") -> tuple[str, str]:
    return _ports.get((port, protocol), (f"{protocol}/{port}", OTHER))
