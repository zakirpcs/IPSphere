-- IPSphere schema: inventory of hosts, the services they expose,
-- and the dependencies between them (who uses whose NTP/DNS/DB...).

CREATE TABLE IF NOT EXISTS hosts (
    id           SERIAL PRIMARY KEY,
    ip           INET NOT NULL UNIQUE,
    hostname     TEXT,
    owner        TEXT,                       -- team / person responsible
    role         TEXT,                       -- e.g. App-Server, DB-Server
    environment  TEXT,                       -- e.g. prod, uat, dev
    os           TEXT,
    description  TEXT,
    status       TEXT NOT NULL DEFAULT 'active',
    latency_ms   REAL,
    first_seen   TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_seen    TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Services detected as listening on a host (from the scan).
CREATE TABLE IF NOT EXISTS host_services (
    id         SERIAL PRIMARY KEY,
    host_id    INT  NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
    port       INT  NOT NULL,
    protocol   TEXT NOT NULL DEFAULT 'tcp',
    service    TEXT NOT NULL,
    category   TEXT NOT NULL,
    last_seen  TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (host_id, port, protocol)
);

-- "source host uses <category> on target_address".
-- target_address is usually an IP; it is matched against hosts.ip at query
-- time so targets that are added to the inventory later link up automatically.
CREATE TABLE IF NOT EXISTS dependencies (
    id              SERIAL PRIMARY KEY,
    source_host_id  INT  NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
    target_address  TEXT NOT NULL,
    target_name     TEXT,
    category        TEXT NOT NULL,           -- NTP, DNS, DATABASE, AUTH, ...
    port            INT  NOT NULL DEFAULT 0,
    protocol        TEXT NOT NULL DEFAULT 'tcp',
    discovered_by   TEXT NOT NULL DEFAULT 'manual',   -- manual | ssh | winrm
    notes           TEXT,
    first_seen      TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_seen       TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (source_host_id, target_address, category, port)
);

CREATE INDEX IF NOT EXISTS idx_dependencies_target ON dependencies (target_address);

-- IP blocks and per-IP scan results. The backend also creates these on startup
-- (CREATE ... IF NOT EXISTS), so databases created before this feature get them too.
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

CREATE TABLE IF NOT EXISTS scan_observations (
    ip           INET PRIMARY KEY,
    alive        BOOLEAN NOT NULL,
    hostname     TEXT,
    last_checked TIMESTAMPTZ NOT NULL,
    last_alive   TIMESTAMPTZ
);
