# PostgreSQL 16: patch releases only, so existing data stays compatible.
# Rebuild with --pull now and then for security fixes.
FROM postgres:16-alpine
# The image's gosu (switches to the postgres user at start) is built with an
# old Go toolchain; su-exec does the same job and gets Alpine security updates.
RUN apk upgrade --no-cache \
    && apk add --no-cache su-exec \
    && ln -sf /sbin/su-exec /usr/local/bin/gosu
# Scripts in this folder run once, on first start with an empty data volume.
COPY init/ /docker-entrypoint-initdb.d/
