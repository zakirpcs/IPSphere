#!/usr/bin/env bash
# Build an offline install bundle for a RHEL 9 host without internet.
#
# Run this on a machine that HAS internet and Docker or Podman:
#
#   ./tools/build-offline-bundle.sh
#
# It downloads the Python libraries from requirements.txt as wheels for
# RHEL 9 / Python 3.12 / x86_64, inside a Red Hat UBI 9 container, and checks
# they install with no network. Then it packs them with the project into
#   dist/ipsphere-offline-YYYYMMDD.tgz
# Copy that file to the server, unpack it and run: sudo ./deploy/rhel9/install.sh
# Your .env file is never included.
set -euo pipefail

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
IMAGE=registry.access.redhat.com/ubi9/ubi:latest
ENGINE=$(command -v podman || command -v docker || true)
[[ -n $ENGINE ]] || { echo "error: needs podman or docker" >&2; exit 1; }

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/wheels" "$SRC/dist"
cp "$SRC/backend/requirements.txt" "$work/"

echo "==> Downloading wheels for RHEL 9 / Python 3.12 (in $IMAGE)"
"$ENGINE" run --rm -v "$work:/w:Z" "$IMAGE" bash -euc '
    dnf -y -q install python3.12 python3.12-pip >/dev/null
    python3.12 -m pip download --quiet --only-binary=:all: -r /w/requirements.txt -d /w/wheels
    echo "==> Checking the wheels install with no network"
    python3.12 -m venv /tmp/v
    /tmp/v/bin/pip install --quiet --no-index --find-links /w/wheels -r /w/requirements.txt
    /tmp/v/bin/python -c "import fastapi, uvicorn, psycopg, psycopg_pool, paramiko, winrm; print(\"ok: all imports work\")"
    chown -R '"$(id -u):$(id -g)"' /w/wheels
'

echo "==> Packing"
stage="$work/stage/IPSphere"
mkdir -p "$stage"
tar -C "$SRC" --exclude=./.env --exclude=./dist --exclude=./tools --exclude=__pycache__ -cf - . | tar -C "$stage" -xf -
cp -r "$work/wheels" "$stage/wheels"
(cd "$stage/wheels" && sha256sum *.whl > SHA256SUMS)
out="$SRC/dist/ipsphere-offline-$(date +%Y%m%d).tgz"
tar -C "$work/stage" -czf "$out" IPSphere
echo "==> $out ($(du -h "$out" | cut -f1), $(ls "$stage/wheels"/*.whl | wc -l) wheels)"
