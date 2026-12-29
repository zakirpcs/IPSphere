"""Async IP range scanner.

A host counts as active if it answers ICMP ping, accepts or actively refuses
a TCP connection (RST means something is there), or answers a UDP DNS/NTP
probe. No root needed apart from the ping binary.
"""

import asyncio
import ipaddress
import logging
import os
import re
import socket
import struct
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timezone

from . import services
from .services import lookup

log = logging.getLogger(__name__)

MAX_HOSTS = int(os.getenv("SCAN_MAX_HOSTS", "4096"))
HOST_CONCURRENCY = int(os.getenv("SCAN_CONCURRENCY", "64"))
TCP_TIMEOUT = float(os.getenv("SCAN_TCP_TIMEOUT", "1.0"))
UDP_TIMEOUT = float(os.getenv("SCAN_UDP_TIMEOUT", "1.0"))
MAX_JOBS_KEPT = 20
# Each scan opens up to HOST_CONCURRENCY sockets at once; cap how many run together.
MAX_RUNNING = int(os.getenv("SCAN_MAX_RUNNING", "4"))

# ARP tables to read MACs from. In Docker the backend has its own network
# namespace, so docker-compose mounts the server's table (read-only) at
# ARP_TABLE; the container's own one only lists the Docker network.
ARP_TABLES = [p for p in dict.fromkeys([os.getenv("ARP_TABLE", ""), "/proc/net/arp"]) if p]

# Minimal DNS query: root NS, recursion desired.
DNS_PROBE = struct.pack(">HHHHHH", 0x1234, 0x0100, 1, 0, 0, 0) + b"\x00" + struct.pack(">HH", 2, 1)
# NTP v3 client request.
NTP_PROBE = b"\x1b" + 47 * b"\x00"
UDP_PROBES = {53: DNS_PROBE, 123: NTP_PROBE}


def parse_targets(spec: str) -> list[str]:
    """Accepts CIDR (10.0.0.0/24), ranges (10.0.0.1-10.0.0.50 or 10.0.0.1-50)
    and single IPs, separated by commas or whitespace."""
    seen: set[str] = set()
    out: list[str] = []

    def add_range(start: int, end: int) -> None:
        if end - start + 1 + len(out) > MAX_HOSTS:
            raise ValueError(f"Too many addresses (limit is {MAX_HOSTS})")
        for i in range(start, end + 1):
            ip = str(ipaddress.IPv4Address(i))
            if ip not in seen:
                seen.add(ip)
                out.append(ip)

    for part in re.split(r"[,\s]+", spec.strip()):
        if not part:
            continue
        try:
            if "/" in part:
                net = ipaddress.IPv4Network(part, strict=False)
                if net.num_addresses <= 2:  # /31 and /32: every address is usable
                    add_range(int(net.network_address), int(net.broadcast_address))
                else:
                    add_range(int(net.network_address) + 1, int(net.broadcast_address) - 1)
            elif "-" in part:
                start_s, end_s = part.split("-", 1)
                start = ipaddress.IPv4Address(start_s)
                if "." not in end_s:
                    end_s = f"{start_s.rsplit('.', 1)[0]}.{end_s}"
                end = ipaddress.IPv4Address(end_s)
                if end < start:
                    raise ValueError(f"Range end is before start: {part}")
                add_range(int(start), int(end))
            else:
                add_range(int(ipaddress.IPv4Address(part)), int(ipaddress.IPv4Address(part)))
        except ipaddress.AddressValueError as e:
            raise ValueError(f"Invalid address or range '{part}': {e}") from e
        except ipaddress.NetmaskValueError as e:
            raise ValueError(f"Invalid network '{part}': {e}") from e
    return out


def arp_macs(ips=None) -> dict[str, str]:
    """IP -> MAC from the kernel's ARP tables (complete entries only). Only
    devices on the server's own network segments are ever in them."""
    wanted = set(ips) if ips is not None else None
    found: dict[str, str] = {}
    for path in ARP_TABLES:
        try:
            with open(path) as f:
                next(f, None)                                   # header
                for line in f:
                    parts = line.split()
                    if len(parts) < 4 or (wanted is not None and parts[0] not in wanted):
                        continue
                    mac = parts[3].lower()
                    if int(parts[2], 16) & 0x2 and mac != "00:00:00:00:00:00":   # 0x2: complete
                        found.setdefault(parts[0], mac)
        except (OSError, ValueError, StopIteration):
            continue
    return found


async def ping(ip: str) -> float | None:
    """Returns round-trip time in ms, or None if no reply."""
    try:
        proc = await asyncio.create_subprocess_exec(
            "ping", "-c", "1", "-W", "1", "-n", ip,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
        )
        out, _ = await proc.communicate()
    except OSError:
        return None
    if proc.returncode != 0:
        return None
    m = re.search(rb"time[=<]([\d.]+)", out)
    return float(m.group(1)) if m else 0.0


async def tcp_probe(ip: str, port: int) -> str:
    """'open', 'closed' (RST - host is up) or 'filtered'."""
    try:
        _, writer = await asyncio.wait_for(asyncio.open_connection(ip, port), TCP_TIMEOUT)
    except ConnectionRefusedError:
        return "closed"
    except (OSError, asyncio.TimeoutError):
        return "filtered"
    writer.close()
    try:
        await writer.wait_closed()
    except OSError:
        pass
    return "open"


class _UDPProbe(asyncio.DatagramProtocol):
    def __init__(self) -> None:
        self.reply: asyncio.Future = asyncio.get_running_loop().create_future()

    def datagram_received(self, data, addr) -> None:
        if not self.reply.done():
            self.reply.set_result(data)

    def error_received(self, exc) -> None:
        if not self.reply.done():
            self.reply.set_exception(exc)


async def udp_probe(ip: str, port: int, payload: bytes) -> bool:
    loop = asyncio.get_running_loop()
    try:
        transport, proto = await loop.create_datagram_endpoint(_UDPProbe, remote_addr=(ip, port))
    except OSError:
        return False
    try:
        transport.sendto(payload)
        await asyncio.wait_for(proto.reply, UDP_TIMEOUT)
        return True
    except (OSError, asyncio.TimeoutError):
        return False
    finally:
        transport.close()


async def reverse_dns(ip: str) -> str | None:
    try:
        name, _ = await asyncio.get_running_loop().getnameinfo((ip, 0), socket.NI_NAMEREQD)
        return name
    except (socket.gaierror, OSError):
        return None


async def scan_host(ip: str, tcp_ports: list[int]) -> dict | None:
    ping_task = asyncio.create_task(ping(ip))
    tcp_results = await asyncio.gather(*(tcp_probe(ip, p) for p in tcp_ports))
    udp_results = await asyncio.gather(*(udp_probe(ip, p, payload) for p, payload in UDP_PROBES.items()))
    latency = await ping_task

    services = []
    for port, state in zip(tcp_ports, tcp_results):
        if state == "open":
            name, category = lookup(port, "tcp")
            services.append({"port": port, "protocol": "tcp", "service": name, "category": category})
    for port, ok in zip(UDP_PROBES, udp_results):
        if ok:
            name, category = lookup(port, "udp")
            services.append({"port": port, "protocol": "udp", "service": name, "category": category})

    alive = latency is not None or services or "closed" in tcp_results
    if not alive:
        return None
    return {
        "ip": ip,
        # Read now: the kernel forgets ARP entries a while after the last packet.
        "mac": arp_macs([ip]).get(ip),
        "hostname": await reverse_dns(ip),
        "latency_ms": latency,
        "icmp": latency is not None,
        "services": services,
    }


@dataclass
class ScanJob:
    targets_spec: str
    targets: list[str]
    tcp_ports: list[int]
    id: str = field(default_factory=lambda: uuid.uuid4().hex)
    status: str = "running"
    scanned: int = 0
    results: list[dict] = field(default_factory=list)
    checked: list[str] = field(default_factory=list)   # every IP actually probed
    error: str | None = None
    started_at: datetime = field(default_factory=lambda: datetime.now(timezone.utc))
    finished_at: datetime | None = None
    task: asyncio.Task | None = None

    def summary(self) -> dict:
        return {
            "id": self.id,
            "targets": self.targets_spec,
            "status": self.status,
            "total": len(self.targets),
            "scanned": self.scanned,
            "active": len(self.results),
            "error": self.error,
            "started_at": self.started_at,
            "finished_at": self.finished_at,
        }


JOBS: dict[str, ScanJob] = {}

# Set by the API layer: persists what a finished scan saw (runs in a thread).
ON_COMPLETE = None


async def _run(job: ScanJob) -> None:
    sem = asyncio.Semaphore(HOST_CONCURRENCY)

    async def one(ip: str) -> None:
        async with sem:
            if job.status == "cancelled":
                return
            result = await scan_host(ip, job.tcp_ports)
            job.scanned += 1
            job.checked.append(ip)
            if result:
                job.results.append(result)

    try:
        await asyncio.gather(*(one(ip) for ip in job.targets))
        # Record before reporting "completed" so counts are fresh when the UI looks.
        if ON_COMPLETE:
            try:
                await asyncio.to_thread(ON_COMPLETE, job)
            except Exception:
                log.exception("Recording scan %s failed", job.id)
        if job.status == "running":
            job.status = "completed"
    except Exception as e:  # surface unexpected failures to the UI
        job.status = "failed"
        job.error = str(e)
    finally:
        job.finished_at = datetime.now(timezone.utc)


def running_jobs() -> int:
    return sum(1 for j in JOBS.values() if j.status == "running")


def start_job(spec: str, targets: list[str], tcp_ports: list[int] | None) -> ScanJob:
    job = ScanJob(spec, targets, sorted(set(tcp_ports or services.default_tcp_ports())))
    JOBS[job.id] = job
    while len(JOBS) > MAX_JOBS_KEPT:
        JOBS.pop(next(iter(JOBS)))
    job.task = asyncio.create_task(_run(job))
    return job
