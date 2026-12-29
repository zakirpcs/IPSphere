"""Agentless dependency discovery for Linux and Windows hosts.

Credentials are supplied per request and never stored.

Linux (SSH):
  * DNS resolvers   - resolv.conf (systemd-resolved upstream file first)
  * NTP sources     - chronyc / ntpq / chrony.conf / ntp.conf / timesyncd
Windows (WinRM or OpenSSH, via one PowerShell script):
  * DNS resolvers   - Win32_NetworkAdapterConfiguration
  * NTP sources     - w32tm /query /source and the W32Time registry settings
  * Domain controller (AUTH) - nltest /dsgetdc
Both:
  * Live TCP flows  - outbound connections to well-known ports (DB, LDAP,
                      SMTP, ...) and inbound clients of services this host
                      listens on.
"""

import base64
import hashlib
import io
import ipaddress
import json
import os
import re
import shlex

import paramiko
import winrm

from .services import lookup

CONNECT_TIMEOUT = 10
# WinRM over HTTPS (port 5986): check the server's certificate against the
# system CAs. Off by default, as WinRM listeners usually have self-signed ones.
WINRM_VERIFY_CERT = os.getenv("WINRM_VERIFY_CERT", "false").lower() == "true"
# Windows' dynamic port range: RPC endpoints there are noise, not services.
WINDOWS_DYNAMIC_PORTS = range(49152, 65536)
# Names we are willing to pass back to the remote host for resolution.
SAFE_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")


class CollectError(Exception):
    pass


class HostKeyChanged(CollectError):
    """The server presented a different SSH host key from the one saved earlier."""

    def __init__(self, ip: str, port: int, expected: str, got: str):
        super().__init__(
            f"The SSH host key of {ip}:{port} has changed since the last discovery "
            f"(saved {expected}, now {got}). Either the server was reinstalled or "
            "someone is intercepting the connection, so the credentials were not sent."
        )
        self.expected, self.got = expected, got


def fingerprint(key: paramiko.PKey) -> str:
    """OpenSSH-style SHA256 fingerprint, as `ssh-keygen -lf` prints it."""
    return "SHA256:" + base64.b64encode(hashlib.sha256(key.asbytes()).digest()).decode().rstrip("=")


class _RecordNewKey(paramiko.MissingHostKeyPolicy):
    """First contact (trust on first use): accept the key and remember it so the
    caller can save it. Later connections must present the same key."""

    def missing_host_key(self, client, hostname, key):
        self.key = key


# ---------------------------------------------------------------- helpers

def _is_ip(value: str) -> bool:
    try:
        ipaddress.ip_address(value)
        return True
    except ValueError:
        return False


def _is_loopback(value: str) -> bool:
    try:
        return ipaddress.ip_address(value).is_loopback
    except ValueError:
        return False


def _endpoints(line: str) -> list[tuple[str, int | None]]:
    """Pull addr:port tokens out of an ss/netstat line, in column order."""
    eps = []
    for tok in line.split():
        if ":" not in tok or tok.startswith("users:"):
            continue
        addr, _, port = tok.rpartition(":")
        addr = addr.strip("[]").split("%")[0]
        if addr.startswith("::ffff:"):
            addr = addr[7:]
        if port.isdigit():
            eps.append((addr, int(port)))
        elif port == "*":
            eps.append((addr, None))
    return eps


def _analyze_connections(text: str, skip_inbound_ports: set[int], windows: bool) -> dict:
    """Split a socket table (ss / netstat / Get-NetTCPConnection lines) into
    listening ports, inbound clients and outbound dependencies."""
    listen_ports: set[int] = set()
    established = []
    for line in text.splitlines():
        state = line.upper()
        eps = _endpoints(line)
        if not eps or eps[0][1] is None:
            continue
        if "LISTEN" in state:
            listen_ports.add(eps[0][1])
        elif "ESTAB" in state and len(eps) >= 2 and eps[1][1] is not None:
            established.append((eps[0][1], eps[1][0], eps[1][1]))

    outbound: dict[tuple, dict] = {}
    inbound: dict[tuple, dict] = {}
    for lport, raddr, rport in established:
        if _is_loopback(raddr) or raddr in ("0.0.0.0", "::"):
            continue
        if lport in listen_ports:
            if lport in skip_inbound_ports:  # our own management session
                continue
            name, category = lookup(lport, "tcp")
            if windows and category == "OTHER" and lport in WINDOWS_DYNAMIC_PORTS:
                continue
            inbound[(raddr, lport)] = {"address": raddr, "port": lport, "service": name, "category": category}
        else:
            name, category = lookup(rport, "tcp")
            if category != "OTHER":  # ignore ephemeral / unknown ports
                outbound[(raddr, rport)] = {"address": raddr, "port": rport, "service": name, "category": category}
    return {
        "listening_ports": sorted(listen_ports),
        "inbound": list(inbound.values()),
        "outbound": list(outbound.values()),
    }


def _dedupe(entries: list[dict]) -> list[dict]:
    seen, out = set(), []
    for e in entries:
        if e["address"] not in seen:
            seen.add(e["address"])
            out.append(e)
    return out


# ---------------------------------------------------------------- transports

def _load_key(text: str, passphrase: str | None) -> paramiko.PKey:
    for cls in (paramiko.Ed25519Key, paramiko.ECDSAKey, paramiko.RSAKey):
        try:
            return cls.from_private_key(io.StringIO(text), password=passphrase)
        except paramiko.SSHException:
            continue
    raise CollectError("Unsupported or invalid private key")


class _SSH:
    def __init__(self, ip, port, username, password, private_key, key_passphrase, known_key=None):
        """known_key: (key_type, base64) saved from an earlier discovery, or None."""
        self.client = paramiko.SSHClient()
        policy = _RecordNewKey()
        self.client.set_missing_host_key_policy(policy)
        name = ip if port == 22 else f"[{ip}]:{port}"
        if known_key:
            key_type, blob = known_key
            # Also makes paramiko ask the server for this key type first.
            self.client.get_host_keys().add(name, key_type, paramiko.PKey.from_type_string(key_type, base64.b64decode(blob)))
        pkey = _load_key(private_key, key_passphrase) if private_key else None
        try:
            # The host key is checked before authentication, so on a mismatch the
            # password or key never leaves this server.
            self.client.connect(
                hostname=ip, port=port, username=username, password=password, pkey=pkey,
                timeout=CONNECT_TIMEOUT, auth_timeout=CONNECT_TIMEOUT, banner_timeout=CONNECT_TIMEOUT,
                look_for_keys=False, allow_agent=False,
            )
        except paramiko.BadHostKeyException as e:
            raise HostKeyChanged(ip, port, fingerprint(e.expected_key), fingerprint(e.key)) from e
        except (paramiko.SSHException, OSError) as e:
            raise CollectError(f"SSH connection to {ip}:{port} failed: {e}") from e
        key = self.client.get_transport().get_remote_server_key()
        self.host_key = {"type": key.get_name(), "key": base64.b64encode(key.asbytes()).decode(),
                         "fingerprint": fingerprint(key), "new": hasattr(policy, "key")}

    def run(self, cmd: str) -> str:
        _, stdout, _ = self.client.exec_command(cmd, timeout=30)
        return stdout.read().decode(errors="replace")

    def ps(self, script: str) -> str:
        # Works whether the Windows OpenSSH default shell is cmd or PowerShell.
        encoded = base64.b64encode(script.encode("utf-16-le")).decode()
        return self.run(f"powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand {encoded}")

    def close(self):
        self.client.close()


class _WinRM:
    def __init__(self, ip, port, username, password):
        if not password:
            raise CollectError("WinRM needs a password")
        scheme = "https" if port == 5986 else "http"
        self.target = f"{scheme}://{ip}:{port}/wsman"
        # NTLM encrypts the payload even over HTTP, which default WinRM requires.
        self.session = winrm.Session(
            self.target, auth=(username, password), transport="ntlm",
            server_cert_validation="validate" if WINRM_VERIFY_CERT else "ignore",
            read_timeout_sec=60, operation_timeout_sec=50,
        )

    def ps(self, script: str) -> str:
        try:
            r = self.session.run_ps(script)
        except winrm.exceptions.InvalidCredentialsError as e:
            raise CollectError(f"WinRM authentication to {self.target} failed: {e}") from e
        except Exception as e:  # requests/ntlm raise a variety of connection errors
            raise CollectError(f"WinRM connection to {self.target} failed: {e}") from e
        out = r.std_out.decode(errors="replace")
        if r.status_code != 0 and not out.strip():
            raise CollectError(f"PowerShell failed on {self.target}: {r.std_err.decode(errors='replace')[:500]}")
        return out

    def close(self):
        pass


# ---------------------------------------------------------------- Linux

def _parse_resolv_conf(text: str) -> list[str]:
    servers = []
    for line in text.splitlines():
        parts = line.split()
        if len(parts) >= 2 and parts[0] == "nameserver" and not _is_loopback(parts[1]):
            servers.append(parts[1])
    return servers


def _parse_linux_ntp(chronyc: str, ntpq: str, config: str) -> list[str]:
    names: list[str] = []
    for line in chronyc.splitlines():  # "^* 10.0.0.1  2  6  377 ..."
        parts = line.split()
        if len(parts) >= 2 and parts[0][:1] in "^=":
            names.append(parts[1])
    for line in ntpq.splitlines():  # "*10.0.0.1  .GPS.  1 u ..."
        parts = line.split()
        if parts and not line.startswith(("remote", "=")):
            cand = parts[0].lstrip("*+-#xo.")
            if _is_ip(cand):
                names.append(cand)
    if not names:  # daemon not running / no CLI - fall back to config files
        for line in config.splitlines():
            line = line.strip()
            if line.startswith(("NTP=", "FallbackNTP=")):
                names += line.split("=", 1)[1].split()
            elif line.split()[:1] and line.split()[0] in ("server", "pool", "peer"):
                parts = line.split()
                if len(parts) >= 2:
                    names.append(parts[1])
            elif line and " " not in line and not line.startswith("#"):
                names += line.split()  # timedatectl ServerAddress output
    return [n for n in dict.fromkeys(names) if not _is_loopback(n) and not n.startswith("127.127.")]


def _collect_linux(ssh: _SSH, mgmt_port: int) -> dict:
    def resolve(name: str) -> str:
        if _is_ip(name):
            return name
        out = ssh.run(f"getent ahostsv4 {shlex.quote(name)} | awk 'NR==1{{print $1}}'").strip()
        return out or name

    hostname = ssh.run("hostname").strip() or None
    os_name = ssh.run(". /etc/os-release 2>/dev/null && echo \"$PRETTY_NAME\" || uname -sr").strip() or None

    resolv = ssh.run("cat /run/systemd/resolve/resolv.conf 2>/dev/null || cat /etc/resolv.conf")
    dns = [{"address": a, "name": None} for a in _parse_resolv_conf(resolv)]

    ntp_names = _parse_linux_ntp(
        ssh.run("chronyc -n sources 2>/dev/null"),
        ssh.run("ntpq -pn 2>/dev/null"),
        ssh.run(
            "grep -hE '^\\s*(server|pool|peer)\\s' /etc/chrony.conf /etc/chrony/chrony.conf "
            "/etc/ntp.conf /etc/ntpsec/ntp.conf 2>/dev/null; "
            "grep -hE '^\\s*(NTP|FallbackNTP)=' /etc/systemd/timesyncd.conf 2>/dev/null; "
            "timedatectl show-timesync -p ServerAddress --value 2>/dev/null"
        ),
    )
    ntp = []
    for name in ntp_names:
        addr = resolve(name)
        ntp.append({"address": addr, "name": None if addr == name else name})

    sockets = ssh.run(
        "(ss -tlnH 2>/dev/null || netstat -tln 2>/dev/null); (ss -tnH 2>/dev/null || netstat -tn 2>/dev/null)"
    )
    return {
        "platform": "linux", "hostname": hostname, "os": os_name, "domain": None,
        "dns": _dedupe(dns), "ntp": _dedupe(ntp), "auth": [],
        **_analyze_connections(sockets, {mgmt_port}, windows=False),
    }


# ---------------------------------------------------------------- Windows

# Kept compact: WinRM's run_ps passes it as -EncodedCommand on a command line.
WINDOWS_SCRIPT = r"""
$ErrorActionPreference = 'SilentlyContinue'
# Each probe is isolated: a missing or blocked tool must not lose the rest.
function Try-Get([scriptblock]$b) { try { & $b } catch { $null } }
$os = Try-Get { Get-CimInstance Win32_OperatingSystem }
$cs = Try-Get { Get-CimInstance Win32_ComputerSystem }
$dns = @(Try-Get { Get-CimInstance Win32_NetworkAdapterConfiguration -Filter 'IPEnabled=TRUE' | ForEach-Object { $_.DNSServerSearchOrder } } | Where-Object { $_ })
$w32 = Try-Get { Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Services\W32Time\Parameters' }
$src = Try-Get { w32tm /query /source 2>&1 | Out-String }
$domain = $null; $dc = $null
if ($cs.PartOfDomain) { $domain = $cs.Domain; $dc = Try-Get { nltest "/dsgetdc:$domain" 2>&1 | Out-String } }
$tcp = Try-Get { Get-NetTCPConnection -ErrorAction Stop | ForEach-Object { '{0} {1}:{2} {3}:{4}' -f $_.State, $_.LocalAddress, $_.LocalPort, $_.RemoteAddress, $_.RemotePort } | Out-String }
if (-not $tcp) { $tcp = Try-Get { netstat -ano -p TCP | Out-String } }
[pscustomobject]@{
  hostname = $env:COMPUTERNAME; os = $os.Caption; domain = $domain; dns = $dns
  ntp_type = $w32.Type; ntp_server = $w32.NtpServer; ntp_source = $src; dc = $dc; tcp = $tcp
} | ConvertTo-Json -Compress
"""

LOCAL_CLOCKS = ("local cmos clock", "free-running system clock", "vm ic time synchronization provider")
NTP_NAME = re.compile(r"^([A-Za-z0-9][A-Za-z0-9._-]*)(,0x[0-9a-fA-F]+)?$")


def _parse_json_output(text: str) -> dict:
    start, end = text.find("{"), text.rfind("}")
    if start < 0 or end < start:
        raise CollectError(f"Unexpected PowerShell output: {text[:300]!r}")
    try:
        return json.loads(text[start:end + 1])
    except json.JSONDecodeError as e:
        raise CollectError(f"Could not parse PowerShell output: {e}") from e


def _parse_nltest(text: str) -> dict | None:
    """nltest /dsgetdc output -> {"name": "DC01.corp.local", "address": "10.0.0.10"}."""
    name = re.search(r"DC:\s*\\\\(\S+)", text or "")
    addr = re.search(r"Address:\s*\\\\(\S+)", text or "")
    if not name and not addr:
        return None
    return {"name": name.group(1) if name else None, "address": addr.group(1) if addr else None}


def _parse_windows_ntp(source: str, ntp_type: str | None, ntp_server: str | None, dc: dict | None) -> list[str]:
    names = []
    src = (source or "").strip()
    m = NTP_NAME.match(src)
    if m and src.lower() not in LOCAL_CLOCKS:
        names.append(m.group(1))  # the source w32time is actually syncing from
    ntp_type = (ntp_type or "").upper()
    if ntp_type in ("NTP", "ALLSYNC"):
        for entry in (ntp_server or "").split():
            m = NTP_NAME.match(entry)
            if m:
                names.append(m.group(1))
    if not names and ntp_type in ("NT5DS", "ALLSYNC") and dc and (dc["address"] or dc["name"]):
        names.append(dc["address"] or dc["name"])  # domain members sync from a DC
    return [n for n in dict.fromkeys(names) if not _is_loopback(n)]


def _collect_windows(runner, mgmt_port: int) -> dict:
    data = _parse_json_output(runner.ps(WINDOWS_SCRIPT))
    dc = _parse_nltest(data.get("dc"))
    ntp_names = _parse_windows_ntp(data.get("ntp_source"), data.get("ntp_type"), data.get("ntp_server"), dc)

    # Resolve names on the host itself, in one round trip.
    to_resolve = [n for n in ntp_names + ([dc["name"]] if dc and dc["name"] and not dc["address"] else [])
                  if not _is_ip(n) and SAFE_NAME.fullmatch(n)]
    resolved: dict[str, str] = {}
    if to_resolve:
        names = ",".join(f"'{n}'" for n in to_resolve)
        out = runner.ps(
            f"foreach ($n in @({names})) {{ $a = [System.Net.Dns]::GetHostAddresses($n) | "
            "Where-Object { $_.AddressFamily -eq 'InterNetwork' } | Select-Object -First 1; "
            "'{0}={1}' -f $n, $a }"
        )
        for line in out.splitlines():
            name, _, addr = line.strip().partition("=")
            if addr and _is_ip(addr):
                resolved[name] = addr

    ntp = [{"address": resolved.get(n, n), "name": n if n in resolved else None} for n in ntp_names]
    dns_list = data.get("dns") or []
    if isinstance(dns_list, str):
        dns_list = [dns_list]
    dns = [{"address": a, "name": None} for a in dns_list if not _is_loopback(a)]
    auth = []
    if dc:
        addr = dc["address"] or resolved.get(dc["name"]) or dc["name"]
        if addr:
            auth.append({"address": addr, "name": dc["name"]})

    return {
        "platform": "windows",
        "hostname": data.get("hostname"),
        "os": data.get("os"),
        "domain": data.get("domain"),
        "dns": _dedupe(dns), "ntp": _dedupe(ntp), "auth": _dedupe(auth),
        **_analyze_connections(data.get("tcp") or "", {mgmt_port}, windows=True),
    }


# ---------------------------------------------------------------- entry point

DEFAULT_PORTS = {"ssh": 22, "winrm": 5985}


def collect(
    ip: str,
    username: str,
    password: str | None = None,
    private_key: str | None = None,
    key_passphrase: str | None = None,
    port: int | None = None,
    platform: str = "linux",
    method: str = "ssh",
    known_key: tuple[str, str] | None = None,
) -> dict:
    if platform == "linux" and method != "ssh":
        raise CollectError("Linux hosts are discovered over SSH")
    port = port or DEFAULT_PORTS[method]
    runner = _WinRM(ip, port, username, password) if method == "winrm" else \
        _SSH(ip, port, username, password, private_key, key_passphrase, known_key)
    try:
        found = _collect_windows(runner, port) if platform == "windows" else _collect_linux(runner, port)
    finally:
        runner.close()
    found["host_key"] = getattr(runner, "host_key", None)
    found["port"] = port
    return found
