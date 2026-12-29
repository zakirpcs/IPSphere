FROM nginx:1.27-alpine
# openssl makes the self-signed certificate when none is supplied.
RUN apk add --no-cache openssl && mkdir -p /etc/nginx/tls /etc/nginx/certs
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY security-headers.conf /etc/nginx/security-headers.conf
COPY --chmod=755 40-ipsphere-tls.sh /docker-entrypoint.d/40-ipsphere-tls.sh
COPY src/ /usr/share/nginx/html/
