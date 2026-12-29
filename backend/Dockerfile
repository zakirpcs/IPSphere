FROM python:3.12-slim

# iputils-ping is used for the ICMP sweep. It runs unprivileged through ICMP
# datagram sockets (Docker allows them by default), so no extra capability.
# postgresql-client provides pg_dump for backups made from the web UI.
RUN apt-get update \
    && apt-get upgrade -y \
    && apt-get install -y --no-install-recommends iputils-ping postgresql-client \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --uid 10001 --no-create-home --shell /usr/sbin/nologin ipsphere \
    && install -d -m 0700 -o ipsphere -g ipsphere /app/backups

WORKDIR /app
COPY requirements.txt .
# pip and setuptools are only needed to install the libraries, not to run the
# app: removed afterwards, so the image can't install anything and carries none
# of their advisories.
RUN pip install --no-cache-dir -r requirements.txt \
    && pip uninstall -y setuptools \
    && rm -f /usr/local/lib/python3.12/site-packages/distutils-precedence.pth \
    && python -m pip uninstall -y pip
COPY app ./app

USER ipsphere
EXPOSE 8000
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000", "--no-server-header"]
