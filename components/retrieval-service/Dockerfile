# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
# GENIE.AI retrieval-service — internal-only FastAPI service on :7010.
# The image carries the service and its pinned dependency tree, nothing else:
# no model, no GPU stack, no build toolchain.

FROM python:3.11-slim AS runtime

# Security: non-root user (NFR-S6)
RUN useradd --create-home --uid 10002 rtsvc

WORKDIR /app

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# The OS packages are refreshed by a separate, bustable layer: the monthly
# rebuild passes --build-arg CACHE_BUST=<timestamp>, and a layer that takes
# that argument is the only one whose cache key changes. Position: BELOW the
# dependency install (the pip install is the expensive layer, and a layer's
# cache key includes its parent — so it stays cached across a monthly bust),
# still root (the USER drop comes after), and above nothing that writes to a
# package-owned path.
ARG CACHE_BUST=0
RUN CACHE_BUST=$CACHE_BUST apt-get update -y -o Acquire::Retries=5 && \
    CACHE_BUST=$CACHE_BUST apt-get upgrade -y --with-new-pkgs --fix-missing -o Acquire::Retries=5 && \
    apt-get clean && rm -rf /var/lib/apt/lists/*

# The hexagon: the host modules and the package (core, ports, adapters).
COPY app.py assembly.py tracing.py ./
COPY retrieval_service/ ./retrieval_service/

USER rtsvc
EXPOSE 7010

HEALTHCHECK --interval=30s --timeout=10s --start-period=10s --retries=3 \
    CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:7010/ready', timeout=8)"

# One worker: the service is a thin internal surface, and a worker process
# would load its own copy of the tracing SDK.
CMD ["sh", "-c", "uvicorn app:app --host 0.0.0.0 --port 7010"]
