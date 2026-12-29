# Deploying IPSphere on RHEL 9

This runs IPSphere straight on a RHEL 9.x host (Rocky or Alma 9 work too), without Docker:

```
browser ──HTTPS 443──▶ nginx ──▶ /            web UI files in /usr/share/nginx/ipsphere
                         └────▶ /api/  ──▶ 127.0.0.1:8000  ipsphere-backend.service (uvicorn)
                                                └──▶ PostgreSQL 16 (Unix socket, peer auth)
```

- **nginx is the only way in.** The backend listens on loopback only, and port 80 just redirects to HTTPS.
- **The backend runs under systemd** as the unprivileged `ipsphere` user. It has no Linux capabilities, a read-only view of the system and no access to home folders. `systemd-analyze security` rates it 3.1 (OK).
- **The database needs no password.** The `ipsphere` system user signs in to the `ipsphere` database role over the local socket, using peer authentication.

## What comes from where

| Part | Source on the server |
|---|---|
| Python 3.12, PostgreSQL 16, nginx | your **local dnf repository** |
| Python libraries (FastAPI, uvicorn, psycopg, paramiko, pywinrm and their dependencies) | the **`wheels/` folder** in the IPSphere bundle |
| IPSphere code, web UI, fonts | the IPSphere bundle |

The Python libraries aren't in the RHEL repositories, so they ship ready-made in `wheels/`. These are 38 wheel files built for RHEL 9, Python 3.12 and x86_64. pip installs them with `--no-index`, which means it never contacts the internet. **Nothing on the server needs internet, Podman or Docker.**

The bundle is a single file, `ipsphere-offline-YYYYMMDD.tgz`. Copy it to the server and unpack it:

```bash
tar -xzf ipsphere-offline-YYYYMMDD.tgz && cd IPSphere
(cd wheels && sha256sum -c --quiet SHA256SUMS)     # optional integrity check
```

## Step 1: Install the OS packages from your local repository

```bash
sudo dnf module enable postgresql:16
sudo dnf install python3.12 python3.12-pip postgresql-server postgresql nginx \
    iputils openssl policycoreutils-python-utils
```

`curl` is also used for the checks below. RHEL 9 already has it, as `curl-minimal`.

## Step 2: Configure everything

Run these from the unpacked `IPSphere` folder. Steps 2.1 to 2.8 can also be done by `sudo ./deploy/rhel9/install.sh` (see [The installer](#the-installer)), which runs the same steps.

### 2.1 Service user and Python backend

```bash
sudo useradd --system --home-dir /opt/ipsphere --no-create-home --shell /sbin/nologin ipsphere

sudo mkdir -p /opt/ipsphere/backend /opt/ipsphere/db
sudo cp -r backend/app backend/requirements.txt /opt/ipsphere/backend/
sudo cp -r db/init /opt/ipsphere/db/

sudo python3.12 -m venv /opt/ipsphere/venv
sudo /opt/ipsphere/venv/bin/pip install --no-index --find-links wheels \
    -r /opt/ipsphere/backend/requirements.txt
sudo /opt/ipsphere/venv/bin/python -m compileall -q /opt/ipsphere/backend/app
```

`python3.12 -m venv` uses Python from dnf. `--no-index --find-links wheels` makes pip install only from the bundled folder.

### 2.2 Settings

```bash
sudo install -d -m 750 -g ipsphere /etc/ipsphere
sudo install -m 640 -g ipsphere deploy/rhel9/ipsphere.env.example /etc/ipsphere/ipsphere.env
```

Review `/etc/ipsphere/ipsphere.env`. The default `DATABASE_URL` uses the local PostgreSQL over its socket with no password (see 2.3).

### 2.3 Database

```bash
sudo postgresql-setup --initdb
sudo systemctl enable --now postgresql
sudo -u postgres psql -c "CREATE ROLE ipsphere LOGIN"
sudo -u postgres psql -c "CREATE DATABASE ipsphere OWNER ipsphere"
sudo -u ipsphere psql -h /run/postgresql -d ipsphere < db/init/01_schema.sql
```

RHEL's default `pg_hba.conf` already allows `local all all peer`, so the `ipsphere` OS user signs in as the `ipsphere` role without a password. The backend creates its remaining tables on first start.

### 2.4 Backend service

```bash
sudo cp deploy/rhel9/ipsphere-backend.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now ipsphere-backend
sleep 3; curl -s http://127.0.0.1:8000/api/health   # {"status":"ok"}
```

The service runs uvicorn on **127.0.0.1:8000** as the `ipsphere` user, with one worker. Ping needs no extra rights on a default RHEL 9: `sysctl net.ipv4.ping_group_range` should show `0 2147483647`.

### 2.5 Web UI files

```bash
sudo mkdir -p /usr/share/nginx/ipsphere
sudo cp -r frontend/src/. /usr/share/nginx/ipsphere/
sudo restorecon -R /usr/share/nginx/ipsphere
```

### 2.6 TLS certificate

Put your certificate and key in place:

```bash
sudo cp ipsphere.crt /etc/pki/tls/certs/ipsphere.crt          # server certificate + intermediates
sudo cp ipsphere.key /etc/pki/tls/private/ipsphere.key
sudo chmod 600 /etc/pki/tls/private/ipsphere.key
sudo restorecon /etc/pki/tls/certs/ipsphere.crt /etc/pki/tls/private/ipsphere.key
```

Or make a self-signed one for a first test (browsers will warn):

```bash
IP=$(hostname -I | awk '{print $1}')
sudo openssl req -x509 -newkey rsa:3072 -sha256 -days 825 -nodes -subj "/CN=$(hostname -f)" \
  -addext "subjectAltName=DNS:$(hostname -f)${IP:+,IP:$IP}" \
  -keyout /etc/pki/tls/private/ipsphere.key -out /etc/pki/tls/certs/ipsphere.crt
```

### 2.7 nginx in front of the backend

```bash
sudo mkdir -p /etc/nginx/ipsphere
sudo cp frontend/security-headers.conf deploy/rhel9/hsts.conf /etc/nginx/ipsphere/
sudo cp deploy/rhel9/nginx-ipsphere.conf /etc/nginx/conf.d/ipsphere.conf
```

Then edit `/etc/nginx/nginx.conf` and comment out its built-in `server { listen 80 default_server; ... }` block. IPSphere's site is now the default server.

```bash
sudo nginx -t
sudo setsebool -P httpd_can_network_connect 1     # SELinux: let nginx reach 127.0.0.1:8000
sudo systemctl enable --now nginx
```

The site (`nginx-ipsphere.conf`) does three things:
- Redirects port 80 to HTTPS.
- Serves the web UI from `/usr/share/nginx/ipsphere`.
- Passes `/api/` to `http://127.0.0.1:8000` with the `Host` and `X-Real-IP` headers. The backend needs these for its cross-origin check and the activity log.

### 2.8 Firewall

```bash
sudo firewall-cmd --permanent --add-service=http --add-service=https
sudo firewall-cmd --reload
```

### 2.9 First sign-in

```bash
sudo journalctl -u ipsphere-backend | grep -i password
```

Open `https://<server>/` and sign in as `admin` with that temporary password; IPSphere asks you to choose a new one. To set the first password yourself instead, put it in `ADMIN_PASSWORD` in `/etc/ipsphere/ipsphere.env` before the first start. It is used only while there are no users, so remove it afterwards.

## The installer

`sudo ./deploy/rhel9/install.sh` runs steps 2.1 to 2.8 in one go, and is safe to run again for updates.

- **Offline only.** It installs Python libraries only from `wheels/` and stops with an error if that folder is missing. It never uses PyPI, Podman or Docker.
- **dnf only for missing packages.** It calls dnf only for packages from step 1 that aren't installed yet, using your configured repositories. With everything installed, it skips dnf.
- **Self-signed certificate if none.** It creates one only if `/etc/pki/tls/certs/ipsphere.crt` doesn't exist.
- **Backup of nginx.conf.** It comments out the stock default server for you, keeping a backup as `/etc/nginx/nginx.conf.ipsphere-bak`.
- **Keeps your data.** It never overwrites `/etc/ipsphere/ipsphere.env`, the certificate, `hsts.conf` or the database.

## Updating

Copy the new bundle to the server, unpack it, and either:
- run `sudo ./deploy/rhel9/install.sh`, or
- repeat 2.1 (copy code, `pip install --no-index --find-links wheels ...`) and 2.5, then run `sudo systemctl restart ipsphere-backend`.

## Moving your existing data from Docker

On the current Docker host:

```bash
cd /container/IPSphere
docker compose exec -T db pg_dump -U ipsphere -Fc ipsphere > ipsphere.dump
```

Copy `ipsphere.dump` to the server. Then, after step 2:

```bash
sudo systemctl stop ipsphere-backend
sudo -u postgres dropdb ipsphere
sudo -u postgres createdb -O ipsphere ipsphere
sudo -u postgres pg_restore --no-owner --role=ipsphere -d ipsphere < ipsphere.dump
sudo systemctl start ipsphere-backend
```

Your users, hosts, IP blocks, service types, SSH host keys and activity log all come across. Sign in with your existing accounts.

## HSTS

Once browsers trust your certificate, you can switch on HSTS by uncommenting the line in `/etc/nginx/ipsphere/hsts.conf` and reloading nginx. Don't turn it on with a self-signed certificate: browsers would then refuse the site with no way to click through.

## Settings

Settings live in `/etc/ipsphere/ipsphere.env`. They are the same variables as `.env` for Docker; `COOKIE_SECURE=true` is already set because the site is served over HTTPS. After editing:

```bash
sudo systemctl restart ipsphere-backend
```

Keep the backend at **one worker**: running scans and the service-type cache are held in memory.

## Day-to-day

| Task | Command |
|---|---|
| Status | `systemctl status ipsphere-backend nginx postgresql` |
| Backend log | `journalctl -u ipsphere-backend -f` |
| nginx logs | `/var/log/nginx/access.log`, `/var/log/nginx/error.log` |
| Backup | `sudo -u postgres pg_dump -Fc ipsphere > ipsphere-$(date +%F).dump` |
| SELinux denials | `sudo ausearch -m avc -ts recent` |

## Troubleshooting

- **pip says "No matching distribution found".** pip couldn't find a matching wheel in `wheels/`. Check that you ran it from the unpacked `IPSphere` folder, that the venv uses `python3.12`, and that the server is x86_64. A bundle for another CPU has to be built separately.
- **502 Bad Gateway.** Either the backend is down (`journalctl -u ipsphere-backend -n 50`), or SELinux blocked nginx. Check with `getsebool httpd_can_network_connect`, which should be `on`.
- **`nginx -t` says "a duplicate default server".** The stock server block in `/etc/nginx/nginx.conf` is still active; comment it out.
- **No latency for any host, and hosts that only answer ping show as down.** Ping can't open an ICMP socket. Run `sysctl net.ipv4.ping_group_range`: the range must include the gid from `id -g ipsphere`.
- **Sign-in works, but saving anything says "Cross-origin request refused".** A proxy or load balancer in front of nginx is changing the `Host` header. Make it pass the original `Host` through.

## Building the bundle (not on the server)

The bundle is built on a machine **with** internet and Docker or Podman, never on the server. Run this from the project folder:

```bash
./tools/build-offline-bundle.sh
```

It downloads the wheels inside a Red Hat UBI 9 container with Python 3.12, checks that they install with `--no-index`, and writes `dist/ipsphere-offline-YYYYMMDD.tgz`. `tools/` itself and `.env` are left out of the bundle.
