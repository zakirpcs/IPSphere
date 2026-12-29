# IPSphere – IP inventory & service dependency map

Self-hosted IP address management for internal networks. IPSphere scans your
IPv4 ranges, keeps an inventory of every host with its owner, MAC address and
open services, maps which servers depend on which (NTP, DNS, databases, LDAP,
…), and alerts you when something on the network changes. It runs with Docker
Compose: FastAPI and PostgreSQL behind an nginx frontend served over HTTPS.

**Features**

* **Network scanning**: ping, TCP and UDP (DNS/NTP) scans of ranges and blocks,
  on demand or on a schedule, with MAC addresses from the server's ARP table
* **Inventory**: hosts with owner, role, environment, OS and MAC; CSV import
  and export, bulk edit, saved filters and global search (Ctrl K)
* **IP blocks**: used and free addresses per subnet and VLAN
* **Dependency map**: who uses which server, collected over SSH or entered by
  hand, drawn as a topology and per-host flow diagram
* **Change alerts**: new devices, hosts going down or coming back, ports
  opening or closing, with optional webhook notifications
* **Users and roles**: admin, operator and viewer, with a full activity log
* **Backups**: database backups from the web UI, on demand or scheduled
* **HTTPS** with your own certificate from the `certs` folder, or a
  self-signed one made automatically

Each server gets a flow diagram:

```
            web01  (uses this server)
              │
          App-Server
        ┌─────┼─────────┐
       NTP   DNS     DATABASE
        │     │         │
   10.0.0.1 10.0.0.53  db01
```

## Structure

```
IPSphere/
├── docker-compose.yml
├── .env.example
├── db/                 PostgreSQL 16 + schema (db/init/01_schema.sql)
├── backend/            FastAPI (Python 3.12): scanner, SSH collector, REST API
│   └── app/
│       ├── main.py       REST endpoints (/api/...)
│       ├── scanner.py    async ping + TCP + UDP(DNS/NTP) range scanner
│       ├── collector.py  SSH discovery of NTP/DNS/DB/connections
│       ├── subnets.py    IP blocks, per-IP state, scan recording
│       ├── auth.py       sign-in, sessions, roles, user management
│       ├── audit.py      activity log
│       ├── services.py   port → service/category map
│       ├── schemas.py    request models
│       └── database.py   connection pool
└── frontend/           Nginx: static UI (src/) + reverse proxy for /api
```

## Run

```bash
cp .env.example .env        # optional; change POSTGRES_PASSWORD / APP_PORT
docker compose up -d --build
```

Open https://localhost:8443 (or the `APP_PORT` you set). It's HTTPS only;
`http://` to the same port is redirected. Until you add your own certificate
the browser warns about the self-signed one (see [HTTPS](#https)).
API docs (Swagger, sign-in required): https://localhost:8443/api/docs

Sign in as `admin` with the `ADMIN_PASSWORD` from `.env`. If it's empty, a
temporary password is written to `docker compose logs backend`. You're asked to
choose a new one at first sign-in. `ADMIN_PASSWORD` is only read when there are
no users yet, so empty it in `.env` once you've signed in.

### HTTPS

The frontend serves HTTPS on `APP_PORT` (TLS 1.2 and 1.3, HTTP/2). Plain
`http://` sent to that port is redirected to `https://`, and sign-in cookies are
`Secure` (`COOKIE_SECURE=true`).

The certificate and key are ordinary files on the host, in the `certs` folder,
named in `.env`:

```ini
CERTS_DIR=./certs                 # folder on the host, mounted into the frontend
SSL_CERTIFICATE=ipsphere.crt      # PEM; intermediate CA certificates after it
SSL_CERTIFICATE_KEY=ipsphere.key  # PEM, unencrypted, chmod 600
SELF_SIGNED=true                  # make a self-signed pair if neither file exists
CERT_NAMES=ipsphere.example.com,10.0.0.5   # names/addresses for the self-signed one
```

* **Your own certificate** (recommended, e.g. from your internal CA): copy it
  and its key into `certs/`, point `SSL_CERTIFICATE` and `SSL_CERTIFICATE_KEY`
  at them, and run `docker compose up -d frontend`. No rebuild is needed. If the
  key doesn't match the certificate, or one file is missing, the frontend
  stops with a clear message in `docker compose logs frontend`; an expired or
  soon-to-expire certificate is logged as a warning.
* **Self-signed** (when neither file exists and `SELF_SIGNED=true`): written to
  `certs/` for `CERT_NAMES` plus `localhost`, valid 825 days, with a
  `.ipsphere-self-signed` marker. Only a certificate with that marker is
  renewed automatically (when `CERT_NAMES` changes or within 30 days of
  expiry); your own files are never written to. Browsers warn until you trust
  it: copy `certs/ipsphere.crt` (never the key) to clients and import it.
* `SELF_SIGNED=false` refuses to start without your own certificate. With your
  own certificate you can also make the mount read-only (add `:ro` to the
  `certs` volume line in `docker-compose.yml`).
* `HSTS=true` makes browsers refuse plain HTTP for a year. Turn it on only with
  a certificate the browsers trust, or users can't click past the warning.

`docker compose logs frontend` says which certificate is in use and until when.

## How to use

1. **Scan**: enter targets such as `192.168.1.0/24`, `10.0.0.10-10.0.0.40`,
   `10.0.0.10-40` or single IPs, separated by commas. A host counts as active if
   it answers ping, accepts or refuses a TCP connection, or answers a DNS/NTP UDP
   probe. Open ports are mapped to services (PostgreSQL, MySQL, DNS, LDAP…).
2. **Save**: tick the IPs you want, optionally set Owner / Role / Environment,
   and click **Save selected to inventory**. Saving again updates `last_seen`
   without overwriting names you've edited.
3. **Inventory**: search, filter by IP block or service type, page through the
   list (25, 50 or 100 rows), edit hostname/owner/role/env/description,
   and export to CSV (the export includes every host matching the current
   search and filters, on all pages). Each row shows up to 10 ports, blue for TCP and orange
   for UDP; click **…** to see the rest on the host's **Open ports** tab.
4. **Dependencies** (open a host → Dependencies):
   * **Manual**: "this server uses NTP on 10.0.0.1".
   * **Auto-discover** (credentials are used once and never stored):
     * **Linux, over SSH**: reads resolv.conf, chrony/ntp/timesyncd config,
       and live `ss`/`netstat` connections.
     * **Windows, over WinRM (default) or OpenSSH**: runs one PowerShell
       script that reads the DNS client settings, the W32Time source and
       registry config, the domain controller (`nltest /dsgetdc`, recorded as
       an AUTH dependency), and live TCP connections (`Get-NetTCPConnection`,
       or `netstat` on older systems).
     * On both: outbound connections to well-known ports (DB, LDAP, SMTP,
       Redis…) become dependencies. Inbound clients of this server are
       recorded as "client uses this server" if the client is already in the
       inventory.
     * The form pre-selects Windows when the host's OS or scanned ports
       (135/445/3389/5985) suggest it.
5. **Flow diagram** (per host) and **Topology** (whole estate, filterable by
   service type). Click a node to jump to that server.

## Service types

**Service types** in the left menu lists the types ports and dependencies are
grouped by (NTP, DNS, WEB, …) and the ports that identify each one. Operators
and admins can add, edit and delete them; viewers can look.

* **Ports**: an open port on a type's list is labelled with that type, and scans
  check every TCP port listed (UDP is probed only for DNS 53 and NTP 123). A
  port can belong to one type only.
* **Changes apply to saved data**: renaming a type relabels its open ports and
  dependencies; removing a port from a type files hosts' open port under
  OTHER; deleting a type moves its records to OTHER.
* **OTHER** is built in: it holds ports no type claims and can't be renamed or
  deleted.
* Changes are recorded in the Activity log (*Service types*).

## Light and dark theme

Click **Light theme** / **Dark theme** at the bottom of the left menu. The
choice is saved in this browser (dark is the default). Charts, the address map
and the diagrams switch with it.

## Users and sign-in

Everything except the sign-in request and `/api/health` requires a session,
including the API docs and CSV exports. New endpoints are protected by default.

| Role | Can do |
|---|---|
| Viewer | Read everything, export CSV |
| Operator | Also run scans, discovery, and edit inventory, blocks and dependencies |
| Admin | Also manage users |

* **Users page** (admins): add, edit, deactivate and delete users, reset
  passwords, unlock accounts, and sign a user out everywhere. You can't demote,
  deactivate or delete yourself, and the last active admin can't be removed.
* **Passwords**: at least 10 characters and must not contain the username.
  Stored with scrypt. Changing yours signs out your other devices. A temporary
  password can require a new one at next sign-in.
* **Sessions**: an HttpOnly, SameSite=Strict cookie that lasts 8 hours from last
  use (`SESSION_HOURS`), or 30 days with *Keep me signed in*
  (`SESSION_REMEMBER_DAYS`). However active, a session ends 24 hours after
  sign-in (`SESSION_MAX_HOURS`), or after `SESSION_REMEMBER_DAYS` with *Keep me
  signed in*. Sessions are stored server-side, so deactivating a
  user, changing their role or resetting their password takes effect at once.
* **Lockout**: 5 failed attempts for a username, or 20 from one address, block
  further attempts for 15 minutes. An admin can unlock a user early.
* **Locked out of every admin account?** Run this on the server. It prints a
  temporary password, and also reactivates and unlocks the account:
  ```bash
  docker compose exec backend python -m app.auth reset admin
  ```

## Backup & export

Admins have a **Backup** page in the menu:

* **Create backup** saves a full copy of the database (a gzipped `pg_dump`) on
  the server, in the `backups` Docker volume. Older ones beyond the keep count are deleted when a new one is
  made.
* **Scheduled backups**: daily or weekly at a time and time zone you choose
  (the browser's zone is suggested). The backend makes them even when nobody
  is signed in, and a run missed while it was down happens once when it starts
  again. Their files end in `-auto`. The page shows the next run and the last
  result; failures are also in the Activity log, as user `system`.
* **Keep newest** (on the same page) sets how many backups are kept, manual
  and scheduled together. `BACKUP_KEEP` is only the starting value.
* Each backup can be **downloaded** or **deleted**. Keep a downloaded copy
  somewhere other than this server: a backup on the same disk doesn't survive
  losing that disk.
* **Export data** links to the inventory and activity log CSV exports.
* Creating, downloading and deleting backups are recorded in the activity log.

A backup contains user accounts with their password hashes and saved SSH host
keys, so keep the files as safe as the server. Live sessions and lockout
counters are left out.

Restoring is done on the server, not in the web UI, because it replaces every
record, users included. Everyone signs in again afterwards. From the IPSphere
folder:

```bash
gunzip -c ipsphere-YYYYMMDD-HHMMSS.sql.gz | docker compose exec -T db \
  sh -c 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"'
```

To copy a backup off the Docker volume without the web UI:

```bash
docker compose cp backend:/app/backups ./backups
```

## Activity log

The **Activity** page (admins only) shows who did what, when, from which
address, and whether it worked. Search, filter by type, result or date, and
export the filtered view as CSV.

* **Recorded**: sign-ins, sign-outs and failed attempts, user changes, scans
  started, stopped and finished, inventory, block and dependency changes (edits
  show `owner: a → b`), discovery runs, CSV exports, and anything a role wasn't
  allowed to do. New write endpoints are logged automatically.
* **Not recorded**: page views and other reads, passwords, discovery
  credentials, and request bodies. Changes made by a scan itself, such as
  refreshed open ports, are summarised in its *Scan finished* entry.
* **Sign-in failures**: repeat attempts during a lockout aren't logged, so they
  can't be used to fill the log. A failed sign-in names the account only if it
  exists; anything else is stored as `(unknown user)`, because people sometimes
  type a password into the username box.
* **Retention**: entries are kept for 365 days (`ACTIVITY_RETENTION_DAYS`, 0
  keeps them forever). They can't be edited or deleted through the app, but
  anyone with direct database access could change them. For stronger guarantees,
  export regularly to a system those people can't write to.

## Dashboard

The **Dashboard** (the start page) summarises everything in one view, from one
`GET /api/dashboard` request:

* **Headline figures**: hosts, IP utilization, free IPs, unknown devices,
  assigned IPs not responding, and dependencies.
* **IP utilization by block**, **Needs attention** (unknown devices, nearly full
  blocks, stale or missing scans, hosts without an owner), hosts by environment,
  role and owner, services offered, dependencies by type, OS mix, most
  depended-on servers, inventory completeness, and lists of unknown and
  silent devices.
* Click a bar or row to drill in (filtered inventory, the block, the host).
  Every chart has a hover tooltip and a **Table** view.
* OS is taken from the recorded OS where present; otherwise it is inferred from
  open ports (RDP/SMB/WinRM → Windows, SSH → Linux/Unix), and the card says how
  many were inferred.

## IP blocks (used / free IPs)

The **IP blocks** page tracks your address plan: block name, network, mask,
gateway and VLAN. For each block it shows how many IPs are used, free and
reserved, plus an address map and a per-IP list of who uses each address.

* **Adding blocks**: enter them as in your IP plan, e.g. network `10.0.10.X` with
  mask `255.255.255.192` (or `/26`). Overlapping blocks are rejected. The largest
  supported block is /20.
* **How each usable IP is classified** (first match wins):
  | State | Rule | Counted as |
  |---|---|---|
  | Gateway | the block's gateway address | Reserved |
  | Reserved | in inventory with status `reserved` | Reserved |
  | Used | in inventory (any status except `decommissioned`) | Used |
  | Not in inventory | answered the latest scan but isn't saved | Used |
  | Free | everything else | Free |

  Assigned IPs stay *Used* even when they stop answering, because they're
  allocated to someone. They're flagged **Not responding** so stale entries stand out.
* **Scans keep the numbers current**: every scan, from any page, records which
  IPs answered and refreshes `last_seen` on inventory hosts. It also updates each
  answering inventory host's **Open ports** list: newly open ports are added and
  probed ports that are no longer open are removed (ports the scan didn't probe,
  and hosts that didn't answer, are left unchanged). No save is needed. Use **Scan block**
  to scan a whole block, or **Scan all blocks** to scan every block one after
  another in the background (with a confirmation, live progress and a Stop button).
* **Scheduled scans** (**Schedule** on the IP blocks page; admins and
  operators): every 1–12 hours, daily or weekly, at a time and time zone you
  choose, for every block (including ones added later) or only chosen blocks.
  The backend runs them even when nobody is signed in, as a normal *Scan all
  blocks* run, so the same progress card and Stop button apply. If a scan of
  blocks is still running when the next one is due, that run is skipped; a run
  missed while the backend was down happens once when it starts again. The
  page shows the next run and the last result, and every run is in the
  Activity log as user `system`. Deleting a block removes it from the schedule.
* **Assign** a free IP (or **Add to inventory** for an unknown device) to record
  its owner, role and status. **Copy free IPs** and **Export CSV** are on each
  block's page.

## Global search

**Search** at the top of the menu (or **Ctrl+K** / **⌘K**, or **/** when not
typing) opens one search box for everything. Use ↑ ↓ and Enter, or click.

| Type | Finds |
|---|---|
| A full IP, e.g. `10.0.10.99` | Its block and state (free, used, reserved, network…) and its host, if any |
| Part of an IP, e.g. `10.0.10.` | Hosts with addresses starting that way, and the block it falls in |
| Hostname, owner, role, environment, OS or description text | Matching inventory hosts |
| A MAC in any notation, or part of one | The host with that MAC |
| A block name, network, `vlan 20` | IP blocks |
| `22`, `port 22`, `5432/tcp`, `ssh`, `postgres` | Hosts with that open port or service |
| A page name, e.g. `backup` | That page (only pages your role can open) |

Picking a host opens its details (on the Open ports tab for a port result),
picking a block opens the block. When more hosts match than fit, the last
entry opens the Inventory with that search. Every role can search.

## MAC addresses

Each inventory host can have a MAC address: shown in its own column, editable
in the host's dialog and details panel, searchable (any notation: `00-1A-2B`,
`001a.2b3c` or `001a2b`), and included in CSV export and import. Any common
notation is accepted and stored as `00:1a:2b:3c:4d:5e`.

Scans fill it in by themselves where they can: as each host answers, the
server looks it up in its ARP table and records the MAC. Only devices on **the
server's own subnets** are in that table (routers hide the MACs of devices
further away), so blocks behind a router get no MACs; enter or import those.

* Docker: the backend has its own network, so `docker-compose.yml` mounts the
  server's ARP table into it read-only (`/proc/1/net/arp`, with `ARP_TABLE`
  pointing at it). Remove those two lines to turn this off.
* MACs show on the Network scan page and are kept when results are saved. The
  MAC of a device not in the inventory is remembered too, so it's filled in
  when the address is assigned or added later, and it's in *New device* alerts.
* A MAC typed in or imported is never replaced by a scan; one a scan found is
  kept current. The details panel says which it is.

## Bulk edit

On the Inventory page, admins and operators tick hosts (the header box ticks the
whole page; the selection is kept while paging), or use **Select all N
matching hosts** to take every host that matches the search and filters. **Edit
N hosts** then sets or clears owner, role, environment, OS, status and
description on all of them at once; fields left as they are aren't touched.
Hostname and MAC stay per host. Only hosts that really change are updated, and
the Activity log records what was set and on how many. Up to 10,000 hosts per
edit; changing the search or filters clears the selection.

## Saved filters

The Inventory, Alerts and Activity pages have a **Saved filters** menu. Set a
search and filters, choose **Save current filter…** and name it; picking it
later puts the same search and filters back. The button shows the filter's
name while it's applied, and **Clear filters** resets the page.

* Saved per user on the server, so they follow you to any browser.
* **Operators and admins** can share a filter with everyone; it's listed under
  *Shared by others*. Only its owner, or an admin, can change or delete it.
  Viewers save filters for themselves.
* Saving a name you already use asks before replacing it. If a filter points at
  an IP block that was deleted since, that part is skipped and you're told.
* Up to 100 per user; deleting a user deletes their filters. Saving, changing
  and deleting are in the Activity log (type *Saved filters*).

## Importing hosts from CSV

**Import CSV** on the Inventory page (admins and operators) adds hosts from a
spreadsheet or brings back an IPSphere export. Choose or drop a file and it's
checked first: you see how many hosts would be added or updated, a preview of
the changes, and every row with a problem (by line number). Nothing is saved
until you press **Import**; rows with problems are left out, the rest import.

* Only an `ip` column (IPv4) is required. Also read: `hostname`, `mac`,
  `owner`, `role`, `environment`, `os`, `status` (active, inactive, reserved,
  decommissioned), `description`, `services` (`SSH/22 HTTPS/443`, `22/tcp` or
  `22`) and `uses` (`NTP->10.0.0.1 DNS->10.0.0.2`). Common names such as
  *IP Address*, *Name*, *Team* or *Env* work too; other columns are ignored.
  **Download a template** in the dialog shows the format.
* The inventory export imports straight back, so it doubles as a bulk editor:
  export, change cells in a spreadsheet, import.
* For addresses already in the inventory, choose **Update** (the file's values
  replace the current ones) or **Leave unchanged**. An empty cell never clears
  a value, and services and dependencies are only ever added.
* Comma, semicolon or tab separated, UTF-8 (Excel's "CSV UTF-8"), up to 2 MB
  and 8,192 rows per file. Checks and imports are in the Activity log.

## Change alerts

Every scan (manual, *Scan all blocks* or scheduled) is compared with the scans
before it, address by address. What changed shows up on the **Alerts** page,
with the number still open next to it in the menu:

| Alert | When |
|---|---|
| **New device** | An address that was silent at its previous scan answers, and it isn't in the inventory (or is decommissioned). |
| **Stopped responding** | An *active* inventory host that has answered before misses N scans in a row (N is 2 by default, 1–10). Raised once. |
| **Responding again** | That host answers again. |
| **Ports opened** | An inventory host that has answered before has open ports it didn't have. |
| **Ports closed** | Ports the scan probed that were open aren't any more. Off by default, as a busy port can miss one probe. |

An address scanned for the first time only sets the baseline, so the first scan
of a new block raises nothing. Ports seen for the first time because a scan
used a custom port list count as opened.

* Everyone can see alerts; **admins and operators** acknowledge them (one,
  selected, or all). Acknowledged alerts stay listed under *Acknowledged*.
* **Admins** choose which changes raise alerts, N, and an optional **webhook**.
  After each scan with new alerts it receives one JSON POST with `text` (Slack,
  Mattermost, Google Chat), `content` (Discord) and an `alerts` list for your own
  scripts. **Send test** checks it; failed deliveries are shown on the page and
  in the Activity log. The webhook address is never written to the log, as it
  often holds a token.
* Alerts older than `ALERT_RETENTION_DAYS` (180) are deleted; 0 keeps them.
* After upgrading, addresses that were already silent count as long silent, so
  they aren't all reported as newly down at the next scan.

## Notes & limits

* **Replace the self-signed certificate** with a trusted one before wide use:
  people who learn to click past certificate warnings can't spot a real
  interception. If you put another TLS proxy in front instead, pass the
  original `Host` header (the backend compares it with `Origin`).
* The scanner runs in the backend container on Docker's bridge network, so it
  reaches whatever the Docker host can route to. MAC addresses / ARP data are
  not collected. For L2 visibility, set `network_mode: host` on `backend` (then
  set `DATABASE_URL` to `localhost` and publish the db port).
* Scans are capped at `SCAN_MAX_HOSTS` (default 4096, i.e. a /20) per request,
  1024 custom ports, and `SCAN_MAX_RUNNING` (default 4) scans at once.
  A /24 takes ~5–10 s.
* Scan results are held in memory until saved; restarting the backend drops
  unsaved scans.
* NTP/DNS servers are detected from the *client's* config, which is the only
  reliable way. Scanning can only tell you that a host *offers* NTP/DNS.
* **SSH host keys** are trusted on first use: the first discovery of an
  address saves the server's key (shown as *SSH host key* in the result), and
  later discoveries must present the same key. If it changes, the connection is
  stopped before your password or key is sent, and you're shown both
  fingerprints. Trust the new key only after checking it on the server
  (`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`).
* **Windows prerequisites**:
  * WinRM: `Enable-PSRemoting` on the target, TCP 5985 (HTTP) or 5986 (HTTPS)
    reachable from the Docker host, and an account in the target's local
    Administrators group (`CORP\user` or `user@corp.local`).
  * Authentication is NTLM, which encrypts the session even over HTTP.
    Kerberos/CredSSP aren't configured. The HTTPS certificate isn't verified
    by default, since WinRM listeners usually have self-signed ones; set
    `WINRM_VERIFY_CERT=true` in `.env` when yours are signed by a CA the
    backend trusts.
  * Windows Server 2012 / Windows 8 or later (PowerShell 3+).
  * The OpenSSH option needs the Windows OpenSSH Server feature.
* Windows dynamic RPC ports (49152–65535) are ignored when recording inbound
  clients, to avoid noise.
* Only scan networks you are authorised to scan.
* The diagram library (vis-network 9.1.9) is served from `frontend/src/vendor/`,
  checked against the npm registry's published hash. The fonts (Inter and
  JetBrains Mono, SIL Open Font License) are served from
  `frontend/src/vendor/fonts/`, so the UI makes no requests to other sites
  and works on networks without internet.

## Security hardening

* Every API route needs a session (deny by default) and the role is checked
  server-side; write requests from another origin are refused.
* All SQL is parameterised; every request field has a type, range or length
  limit; CSV exports neutralise cells that a spreadsheet would run as formulas
  (hostnames from reverse DNS are set by whoever controls the PTR record).
* nginx sends a Content-Security-Policy (scripts only from this server),
  `X-Frame-Options`, `nosniff`, `Referrer-Policy`, `Permissions-Policy`, and
  `Cache-Control: no-store` on API responses. Version banners are off.
* The backend runs as a non-root user with every Linux capability dropped and
  `no-new-privileges`. The database is only reachable inside Docker.
* `POSTGRES_PASSWORD` must be set in `.env`; there is no default.
* Dependencies are pinned. To check them for known vulnerabilities:
  ```bash
  docker run --rm --user root --entrypoint sh ipsphere-backend -c 'pip install -q pip-audit && pip-audit -l'
  ```
