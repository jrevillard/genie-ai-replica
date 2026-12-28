# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
# Scheduler mock MCP server — MCPServer over Streamable HTTP (port 8090).
# The demo upstream the agent service consumes through its MCP tool source.

FROM python:3.11-slim AS runtime

# Security: non-root user (the compose no-root contract —
# tests/compose-non-root/check-runtime.sh inspects this image's processes).
RUN useradd --create-home --uid 10001 mockuser

WORKDIR /app

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# The OS packages are refreshed by a separate, bustable layer: the monthly
# rebuild passes --build-arg CACHE_BUST=<timestamp>, and a layer that takes
# that argument is the only one whose cache key changes. Without this layer
# the image carries the Debian package build the base tag shipped, FOREVER:
# the monthly rebuild only busts a layer that exists, so an image without one
# never moves (the 2026-12-24 census counted this image among the OS
# findings that no rebuild could reach). Position: AFTER the dependency
# install in this file (the pip install is the expensive layer and stays
# cached across a monthly bust: a layer's cache key chains through its
# parents), still root (the USER drop comes after), and before anything
# that writes to a package-owned path.
ARG CACHE_BUST=0
RUN CACHE_BUST=$CACHE_BUST apt-get update -y -o Acquire::Retries=5 && \
    CACHE_BUST=$CACHE_BUST DEBIAN_FRONTEND=noninteractive apt-get upgrade -y --with-new-pkgs --fix-missing \
    -o Acquire::Retries=5 -o Dpkg::Options::=--force-confold && \
    apt-get clean && rm -rf /var/lib/apt/lists/* && \
    (dpkg-query -W -f='${Package} ${Version}\n' libsqlite3-0 libssl3t64 openssl openssl-provider-legacy libc6 libc-bin || echo "WARNING: dpkg-query reported a package this image does not carry (see the names above) - the build log does not prove what ships for it")

COPY server.py .

USER mockuser
EXPOSE 8090

# No HEALTHCHECK: the MCPServer serves /mcp as a JSON-RPC endpoint (a plain
# GET without a session does not return a pollable 200), so there is no
# honest single-URL liveness probe to run from inside the image. Compose
# wiring decides service health by its own means.
CMD ["python", "server.py", "--host", "0.0.0.0", "--port", "8090"]
