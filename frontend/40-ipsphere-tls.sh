#!/bin/sh
# Chooses the TLS certificate before nginx starts (run by the nginx image's entrypoint).
#
# Certificates live on the host in the certs folder (CERTS_DIR, default ./certs),
# mounted at /etc/nginx/certs. SSL_CERTIFICATE and SSL_CERTIFICATE_KEY name the
# files in it (defaults ipsphere.crt and ipsphere.key).
#
#  * Both files there: they're used. A key that doesn't match the certificate
#    stops the frontend with a clear message instead of serving something wrong.
#  * Neither there and SELF_SIGNED=true (default): a self-signed certificate is
#    written to those files for CERT_NAMES. A marker file records that it is
#    self-signed, and only such a certificate is ever replaced (when CERT_NAMES
#    changes or it is within 30 days of expiry). Your own files are never written.
#  * HSTS=true adds Strict-Transport-Security: only with a certificate browsers trust.
set -eu
DIR=/etc/nginx/certs
MARKER=$DIR/.ipsphere-self-signed
say() { echo "ipsphere-tls: $*"; }
die() { echo "ipsphere-tls: ERROR: $*" >&2; exit 1; }

name_ok() {
    case $1 in ""|/*|*..*) die "$2 must be a file name inside the certs folder, got '$1'";; esac
}
CRT_NAME=${SSL_CERTIFICATE:-ipsphere.crt}
KEY_NAME=${SSL_CERTIFICATE_KEY:-ipsphere.key}
name_ok "$CRT_NAME" SSL_CERTIFICATE
name_ok "$KEY_NAME" SSL_CERTIFICATE_KEY
CRT=$DIR/$CRT_NAME
KEY=$DIR/$KEY_NAME

fingerprint() { openssl x509 -noout -fingerprint -sha256 -in "$1" 2>/dev/null | cut -d= -f2; }

wanted_san() {
    san=""
    for n in $(echo "${CERT_NAMES:-localhost}" | tr -d ' ' | tr ',' ' '); do
        case $n in
            *[!0-9.]*) entry="DNS:$n" ;;     # anything but digits and dots is a name
            *) entry="IP:$n" ;;
        esac
        san="${san:+$san,}$entry"
    done
    echo "${san:+$san,}DNS:localhost,IP:127.0.0.1"
}

make_self_signed() {
    san=$(wanted_san)
    cn=$(echo "${CERT_NAMES:-localhost}" | tr -d ' ' | cut -d, -f1)
    mkdir -p "$(dirname "$CRT")" "$(dirname "$KEY")"
    umask 077
    openssl req -x509 -newkey rsa:3072 -sha256 -days 825 -nodes \
        -subj "/CN=${cn:-localhost}/O=IPSphere self-signed" \
        -addext "subjectAltName=$san" -addext "extendedKeyUsage=serverAuth" \
        -keyout "$KEY" -out "$CRT" 2>/dev/null || die "could not write $CRT_NAME and $KEY_NAME in the certs folder (is it mounted read-only?)"
    chmod 600 "$KEY"; chmod 644 "$CRT"
    printf '%s\n%s\n' "$(fingerprint "$CRT")" "$san" > "$MARKER"
    say "$1 a self-signed certificate for $san in certs/$CRT_NAME"
}

if [ -f "$CRT" ] && [ -f "$KEY" ]; then
    if [ -f "$MARKER" ] && [ "$(sed -n 1p "$MARKER")" = "$(fingerprint "$CRT")" ]; then
        # One we made: renew it if the names changed or it expires soon.
        if [ "${SELF_SIGNED:-true}" = "true" ] && { [ "$(sed -n 2p "$MARKER")" != "$(wanted_san)" ] \
            || ! openssl x509 -checkend 2592000 -noout -in "$CRT" >/dev/null 2>&1; }; then
            make_self_signed "renewed"
        else
            say "using the self-signed certificate certs/$CRT_NAME for $(sed -n 2p "$MARKER")"
        fi
    else
        rm -f "$MARKER" 2>/dev/null || true
        openssl x509 -noout -in "$CRT" >/dev/null 2>&1 || die "certs/$CRT_NAME is not a PEM certificate"
        [ "$(openssl x509 -noout -pubkey -in "$CRT" 2>/dev/null)" = "$(openssl pkey -pubout -in "$KEY" 2>/dev/null)" ] \
            || die "certs/$KEY_NAME is not the private key of certs/$CRT_NAME (or it is encrypted: nginx needs it unencrypted)"
        if ! openssl x509 -checkend 0 -noout -in "$CRT" >/dev/null 2>&1; then
            say "WARNING: certs/$CRT_NAME has EXPIRED"
        elif ! openssl x509 -checkend 2592000 -noout -in "$CRT" >/dev/null 2>&1; then
            say "WARNING: certs/$CRT_NAME expires within 30 days"
        fi
        say "using your certificate certs/$CRT_NAME ($(openssl x509 -noout -subject -enddate -in "$CRT" | tr '\n' ' '))"
    fi
elif [ -f "$CRT" ] || [ -f "$KEY" ]; then
    die "found only one of certs/$CRT_NAME and certs/$KEY_NAME: both are needed"
elif [ "${SELF_SIGNED:-true}" = "true" ]; then
    make_self_signed "created"
else
    die "certs/$CRT_NAME and certs/$KEY_NAME not found, and SELF_SIGNED=false"
fi

mkdir -p /etc/nginx/tls
printf 'ssl_certificate     %s;\nssl_certificate_key %s;\n' "$CRT" "$KEY" > /etc/nginx/tls/active.conf
if [ "${HSTS:-false}" = "true" ]; then
    echo 'add_header Strict-Transport-Security "max-age=31536000" always;' > /etc/nginx/tls/hsts.conf
else
    : > /etc/nginx/tls/hsts.conf
fi
