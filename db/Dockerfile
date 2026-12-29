FROM postgres:16-alpine
# Scripts in this folder run once, on first start with an empty data volume.
COPY init/ /docker-entrypoint-initdb.d/
