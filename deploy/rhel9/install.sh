#!/usr/bin/env bash
# Install or update IPSphere on RHEL 9 (also Rocky/Alma 9): nginx in front,
# the backend as a systemd service, PostgreSQL 16 on the same host.
#
#   sudo ./deploy/rhel9/install.sh            # run from the project folder
#
# Works without internet: OS packages come from your dnf repositories (local
# mirror, Satellite or the RHEL DVD), or are skipped when already installed,
# and the Python libraries come from the wheels/ folder of the offline bundle.
# Nothing is downloaded from the internet.
#
# Safe to run again for updates: it replaces the code and the web UI and
# restarts the backend. It never overwrites /etc/ipsphere/ipsphere.env, the
# TLS certificate or the database.
set -euo pipefail

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
APP=/opt/ipsphere
WEB=/usr/share/nginx/ipsphere
ETC=/etc/ipsphere
CRT=/etc/pki/tls/certs/ipsphere.crt
KEY=/etc/pki/tls/private/ipsphere.key
PY=python3.12
PGDATA=/var/lib/pgsql/data

say() { printf '\n==> %s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

[[ $EUID -eq 0 ]] || die "run as root (sudo $0)"
[[ -f $SRC/backend/app/main.py && -d $SRC/frontend/src ]] || die "project files not found under $SRC"
grep -qE '^VERSION_ID="?9' /etc/os-release || die "this script is for RHEL 9"

say "Packages"
PKGS=(nginx "$PY" "$PY-pip" postgresql-server postgresql iputils openssl
      policycoreutils policycoreutils-python-utils)
missing=()
for p in "${PKGS[@]}"; do rpm -q "$p" >/dev/null 2>&1 || missing+=("$p"); done
# RHEL 9 ships curl-minimal; any package that provides the command is fine.
command -v curl >/dev/null || missing+=(curl-minimal)
if (( ${#missing[@]} )); then
    echo "installing from your dnf repositories: ${missing[*]}"
    if [[ " ${missing[*]} " == *" postgresql-server "* ]]; then
        dnf -y module reset postgresql
        dnf -y module enable postgresql:16
    fi
    dnf -y install "${missing[@]}" \
        || die "dnf could not install: ${missing[*]} (install them from your local repository, then run this again)"
else
    echo "all packages already installed"
fi
pgver=$(rpm -q --qf '%{VERSION}' postgresql-server | cut -d. -f1)
(( pgver >= 16 )) || echo "note: PostgreSQL $pgver is installed; IPSphere is tested with 16 (dnf module enable postgresql:16)"

say "Service user"
id ipsphere >/dev/null 2>&1 || useradd --system --home-dir "$APP" --no-create-home \
    --shell /sbin/nologin ipsphere

say "Backend code in $APP"
install -d -m 0755 "$APP"
rm -rf "$APP/backend.new"
install -d -m 0755 "$APP/backend.new" "$APP/db" "$APP/deploy"
cp -r "$SRC/backend/app" "$SRC/backend/requirements.txt" "$APP/backend.new/"
find "$APP/backend.new" -name __pycache__ -prune -exec rm -rf {} +
rm -rf "$APP/backend" && mv "$APP/backend.new" "$APP/backend"
cp -r "$SRC/db/init" "$APP/db/"
rm -rf "$APP/deploy/rhel9" && cp -r "$SRC/deploy/rhel9" "$APP/deploy/"
[[ -x $APP/venv/bin/python ]] || "$PY" -m venv "$APP/venv"
# Python libraries come only from the wheels/ folder shipped with the
# project: pip never contacts PyPI or any other server.
[[ -d $SRC/wheels ]] || die "no wheels/ folder next to deploy/: use the offline bundle (ipsphere-offline-*.tgz)"
PIP_CONFIG_FILE=/dev/null "$APP/venv/bin/pip" install --quiet --no-index --find-links "$SRC/wheels" \
    --disable-pip-version-check -r "$APP/backend/requirements.txt"
# The service sees /opt read-only, so compile the bytecode now.
"$APP/venv/bin/python" -m compileall -q "$APP/backend/app" >/dev/null
chown -R root:root "$APP"
chmod -R u=rwX,go=rX "$APP"

say "Web UI in $WEB"
rm -rf "$WEB.new" && install -d -m 0755 "$WEB.new"
cp -r "$SRC/frontend/src/." "$WEB.new/"
rm -rf "$WEB" && mv "$WEB.new" "$WEB"
chmod -R u=rwX,go=rX "$WEB"
restorecon -R "$WEB" 2>/dev/null || true

say "Configuration in $ETC"
install -d -m 0750 -o root -g ipsphere "$ETC"
if [[ ! -f $ETC/ipsphere.env ]]; then
    install -m 0640 -o root -g ipsphere "$SRC/deploy/rhel9/ipsphere.env.example" "$ETC/ipsphere.env"
    echo "created $ETC/ipsphere.env (review it)"
fi

say "PostgreSQL"
if [[ ! -f $PGDATA/PG_VERSION ]]; then
    postgresql-setup --initdb
fi
systemctl enable --now postgresql
for _ in {1..30}; do runuser -u postgres -- pg_isready -q && break; sleep 1; done
runuser -u postgres -- psql -qtAc "SELECT 1 FROM pg_roles WHERE rolname='ipsphere'" | grep -q 1 \
    || runuser -u postgres -- psql -qc "CREATE ROLE ipsphere LOGIN"
runuser -u postgres -- psql -qtAc "SELECT 1 FROM pg_database WHERE datname='ipsphere'" | grep -q 1 \
    || runuser -u postgres -- psql -qc "CREATE DATABASE ipsphere OWNER ipsphere"
# Every statement is CREATE ... IF NOT EXISTS, so this is safe on an existing database.
# Read from stdin: the ipsphere user can't read the project folder.
runuser -u ipsphere -- psql -q -v ON_ERROR_STOP=1 -h /run/postgresql -d ipsphere \
    < "$APP/db/init/01_schema.sql"

say "Ping without privileges"
gid=$(id -g ipsphere)
read -r lo hi < /proc/sys/net/ipv4/ping_group_range
if (( gid < lo || gid > hi )); then
    (( gid < lo )) && lo=$gid
    (( gid > hi )) && hi=$gid
    echo "net.ipv4.ping_group_range = $lo $hi" > /etc/sysctl.d/90-ipsphere-ping.conf
    sysctl -q -p /etc/sysctl.d/90-ipsphere-ping.conf
    echo "widened net.ipv4.ping_group_range to $lo-$hi"
else
    echo "ok: gid $gid is inside net.ipv4.ping_group_range ($lo-$hi)"
fi

say "TLS certificate"
if [[ ! -f $CRT || ! -f $KEY ]]; then
    fqdn=$(hostname -f 2>/dev/null || hostname)
    san="DNS:$fqdn,DNS:localhost"
    for ip in $(hostname -I 2>/dev/null); do san="$san,IP:$ip"; done
    openssl req -x509 -newkey rsa:3072 -sha256 -days 825 -nodes \
        -subj "/CN=$fqdn" -addext "subjectAltName=$san" \
        -keyout "$KEY" -out "$CRT" 2>/dev/null
    chmod 0600 "$KEY"; chmod 0644 "$CRT"
    restorecon "$KEY" "$CRT" 2>/dev/null || true
    echo "created a self-signed certificate for $san"
    echo "replace $CRT and $KEY with a CA-signed pair when you have one"
fi

say "nginx"
install -d -m 0755 /etc/nginx/ipsphere
install -m 0644 "$SRC/frontend/security-headers.conf" /etc/nginx/ipsphere/security-headers.conf
[[ -f /etc/nginx/ipsphere/hsts.conf ]] || install -m 0644 "$SRC/deploy/rhel9/hsts.conf" /etc/nginx/ipsphere/hsts.conf
install -m 0644 "$SRC/deploy/rhel9/nginx-ipsphere.conf" /etc/nginx/conf.d/ipsphere.conf
# The stock nginx.conf has its own default server on port 80 (the welcome
# page). Comment it out once, keeping a backup, so IPSphere gets every request.
if grep -qE '^    server \{' /etc/nginx/nginx.conf; then
    cp -p /etc/nginx/nginx.conf /etc/nginx/nginx.conf.ipsphere-bak
    awk '/^    server \{/ {skip=1} skip {print "#" $0; if ($0 ~ /^    \}/) skip=0; next} {print}' \
        /etc/nginx/nginx.conf.ipsphere-bak > /etc/nginx/nginx.conf
    echo "commented out the default server in /etc/nginx/nginx.conf (backup: nginx.conf.ipsphere-bak)"
fi
restorecon -R /etc/nginx 2>/dev/null || true
nginx -t

if selinuxenabled 2>/dev/null; then
    say "SELinux: let nginx connect to the backend"
    setsebool -P httpd_can_network_connect 1
fi

if systemctl is-active -q firewalld; then
    say "firewalld: open HTTP and HTTPS"
    firewall-cmd -q --permanent --add-service=http --add-service=https
    firewall-cmd -q --reload
fi

say "Services"
install -m 0644 "$SRC/deploy/rhel9/ipsphere-backend.service" /etc/systemd/system/ipsphere-backend.service
systemctl daemon-reload
systemctl enable -q ipsphere-backend nginx
systemctl restart ipsphere-backend
systemctl reload-or-restart nginx

for _ in {1..30}; do
    curl -fsk -o /dev/null https://127.0.0.1/api/health && break
    sleep 1
done
if curl -fsk -o /dev/null https://127.0.0.1/api/health; then
    say "IPSphere is running: https://$(hostname -f 2>/dev/null || hostname)/"
    echo "First sign-in: if ADMIN_PASSWORD was empty, the temporary password is in"
    echo "  journalctl -u ipsphere-backend | grep -i password"
else
    die "the backend did not answer; see: journalctl -u ipsphere-backend -n 50"
fi
