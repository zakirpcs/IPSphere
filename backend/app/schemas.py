"""Request bodies. Every field has a type, range or length limit, so oversized
or malformed input is refused with 422 before a handler runs."""

from typing import Annotated, Literal

import re

from pydantic import BaseModel, Field, field_validator

Port = Annotated[int, Field(ge=1, le=65535)]
Protocol = Literal["tcp", "udp"]
Short = Annotated[str, Field(max_length=255)]
Long = Annotated[str, Field(max_length=2000)]
HostStatus = Literal["active", "inactive", "reserved", "decommissioned"]

MAX_SCAN_PORTS = 1024
MAX_BULK_HOSTS = 4096


class ScanRequest(BaseModel):
    targets: str = Field(..., max_length=4000, examples=["192.168.1.0/24, 10.0.0.10-10.0.0.40"])
    ports: list[Port] | None = Field(None, max_length=MAX_SCAN_PORTS)


class ServiceIn(BaseModel):
    port: Port
    protocol: Protocol = "tcp"
    service: str = Field(..., max_length=64)
    category: str = Field(..., max_length=32)


class HostSave(BaseModel):
    ip: str = Field(..., max_length=64)
    hostname: Short | None = None
    mac: str | None = Field(None, max_length=32)   # as found by the scan
    latency_ms: float | None = Field(None, ge=0, le=600_000)
    services: list[ServiceIn] = Field([], max_length=2 * MAX_SCAN_PORTS)


    @field_validator("mac")
    @classmethod
    def check_mac(cls, v):
        return normalize_mac(v)


class BulkSave(BaseModel):
    hosts: list[HostSave] = Field(..., max_length=MAX_BULK_HOSTS)
    owner: Short | None = None
    role: Short | None = None
    environment: Short | None = None


def normalize_mac(value: str | None) -> str | None:
    """'00-1A-2B-3C-4D-5E', '001a.2b3c.4d5e' or '001A2B3C4D5E' -> '00:1a:2b:3c:4d:5e'.
    Empty means none. Raises ValueError for anything else."""
    v = re.sub(r"[\s:.\-]", "", value or "").lower()
    if not v:
        return None
    if not re.fullmatch(r"[0-9a-f]{12}", v):
        raise ValueError("A MAC address has 12 hex digits, like 00:1a:2b:3c:4d:5e")
    return ":".join(v[i:i + 2] for i in range(0, 12, 2))


class HostUpdate(BaseModel):
    hostname: Short | None = None
    mac: str | None = Field(None, max_length=32)
    owner: Short | None = None
    role: Short | None = None
    environment: Short | None = None
    os: Short | None = None
    description: Long | None = None
    status: HostStatus | None = None

    @field_validator("mac")
    @classmethod
    def check_mac(cls, v):
        return normalize_mac(v) or ""   # "" clears it, like the other fields


BULK_EDIT_FIELDS = ("owner", "role", "environment", "os", "status", "description")
MAX_BULK_EDIT = 10_000


class BulkEdit(BaseModel):
    """Set or clear the same fields on many hosts. Fields not named are left alone."""
    ids: list[int] = Field(..., min_length=1, max_length=MAX_BULK_EDIT)
    set: dict[Literal["owner", "role", "environment", "os", "status", "description"], str] = {}
    clear: list[Literal["owner", "role", "environment", "os", "description"]] = []   # status can't be empty

    @field_validator("set")
    @classmethod
    def check_set(cls, v):
        out = {}
        for k, val in v.items():
            val = val.strip()
            if not val:
                raise ValueError(f"Give a value for {k}, or choose Clear")
            if len(val) > (2000 if k == "description" else 255):
                raise ValueError(f"{k.capitalize()} is too long")
            if k == "status" and val not in ("active", "inactive", "reserved", "decommissioned"):
                raise ValueError("Status must be active, inactive, reserved or decommissioned")
            out[k] = val
        return out


class DependencyIn(BaseModel):
    target_address: str = Field(..., max_length=64)
    category: str = Field(..., max_length=32)
    port: int = Field(0, ge=0, le=65535)
    protocol: Protocol = "tcp"
    target_name: Short | None = None
    notes: Long | None = None


class DependencyUpdate(BaseModel):
    target_address: str | None = Field(None, max_length=64)
    category: str | None = Field(None, max_length=32)
    port: int | None = Field(None, ge=0, le=65535)
    protocol: Protocol | None = None
    target_name: Short | None = None
    notes: Long | None = None


class DiscoverRequest(BaseModel):
    platform: Literal["linux", "windows"] = "linux"
    method: Literal["ssh", "winrm"] = "ssh"   # winrm: Windows only
    username: str = Field(..., min_length=1, max_length=256)   # Windows: DOMAIN\\user or user@domain
    password: str | None = Field(None, max_length=1024)
    private_key: str | None = Field(None, max_length=16_384)   # SSH only
    key_passphrase: str | None = Field(None, max_length=1024)
    port: Port | None = None                  # default 22 (ssh) / 5985 (winrm); 5986 = WinRM over HTTPS
    # Set after the user confirms a changed SSH host key (server rebuilt, not an attack).
    accept_new_host_key: bool = False
