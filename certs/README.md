# TLS certificate

The frontend serves HTTPS with the certificate and key in this folder. Their
file names are set in `.env`:

    SSL_CERTIFICATE=ipsphere.crt
    SSL_CERTIFICATE_KEY=ipsphere.key

(Another folder can be used with `CERTS_DIR`.)

To use your own certificate (e.g. from your internal CA):

1. Copy the certificate (PEM; intermediate CA certificates after it) and its
   unencrypted private key here, and `chmod 600` the key.
2. Point `SSL_CERTIFICATE` / `SSL_CERTIFICATE_KEY` at them, or name them
   `ipsphere.crt` / `ipsphere.key` (replacing the self-signed pair).
3. `docker compose up -d frontend` (picks up .env changes; no rebuild needed).

`docker compose logs frontend` shows which certificate is used, and stops with
a clear message if the key doesn't match the certificate.

If neither file exists, a self-signed pair is written here for `CERT_NAMES`,
with a `.ipsphere-self-signed` marker. Only a certificate with that marker is
ever replaced automatically; your own files are never written to.

Keep the `.key` private: never copy it to clients or into version control.
