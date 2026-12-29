# nginx stable branch. Rebuild with --pull now and then for security fixes.
FROM nginx:1.30-alpine
# Security updates released since the base image, and openssl for the
# self-signed certificate made when none is supplied.
RUN apk upgrade --no-cache && apk add --no-cache openssl && mkdir -p /etc/nginx/tls /etc/nginx/certs
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY security-headers.conf /etc/nginx/security-headers.conf
COPY --chmod=755 40-ipsphere-tls.sh /docker-entrypoint.d/40-ipsphere-tls.sh
COPY src/ /usr/share/nginx/html/
