# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
# GENIE.AI agent service — internal-only FastAPI service.
# The image carries the service and its pinned dependency tree, nothing else:
# no model, no GPU stack, no build toolchain.

FROM python:3.11-slim AS runtime

# Security: non-root user (NFR-S6)
RUN useradd --create-home --uid 10001 agentsvc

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

# The capability layer: the port implementation and its adapters
# are carried into the image beside the service modules. The preparation
# module rides beside them: the loop-side query preparation and
# its vendored language registry. The agent package rides beside both:
# the runtime seam, the knob surface and the lane's port. The measurement
# package rides beside them too: the probe, the harnesses, and config B —
# the fixed single-pass pipeline. (The host-side flock lane.py is GONE —
# the admission lane is the store adapter inside capabilities/adapters/,
# carried by the capabilities/ COPY; ADR-017 D7.)
COPY app.py auth.py tracing.py assembly.py tool_catalog.py skills_catalog.py pipeline_registry.py ./
COPY capabilities/ ./capabilities/
# The pack layer: the capabilities that ship outside the kernel.
COPY packs/ ./packs/
COPY preparation/ ./preparation/
COPY agent/ ./agent/
COPY pipelines/ ./pipelines/
COPY measurement/ ./measurement/

USER agentsvc
EXPOSE 8010

HEALTHCHECK --interval=30s --timeout=10s --start-period=10s --retries=3 \
    CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8010/ready', timeout=8)"

# One worker: the service is a thin internal surface, and a worker process
# would load its own copy of the tracing SDK.
CMD ["sh", "-c", "uvicorn app:app --host 0.0.0.0 --port 8010"]

# The pydantic-ai runtime's VARIANT image — the second build target of this
# one Dockerfile. It is the base runtime PLUS the runtime's own dependency:
# the base image's weight stays untouched (the operator ruling of 2026-12-03
# — pydantic-ai does not enter the base requirements.txt), and a base image
# asked for the pydantic-ai runtime refuses at startup, naming the package
# it does not carry.
#
# The stage inherits the base stage whole (the OS layer, the capability
# layer, the non-root user); only the dependency differs. The base tree's
# pins are already installed and the variant's lock carries them at the SAME
# versions, so the install below resolves the runtime's own dependency alone.
FROM runtime AS runtime-pydantic-ai
USER root
COPY requirements-pydantic.txt .
RUN pip install --no-cache-dir -r requirements-pydantic.txt
USER agentsvc

# The deep-agents runtime's VARIANT image — the third build target, the
# same shape as the pydantic-ai one above: the base stage inherited whole,
# only the dependency differs, the base image's weight stays untouched (a
# base image asked for the deep-agents runtime refuses at startup, naming
# the package it does not carry). deepagents drags the langchain family
# and the model-provider SDKs its default model resolution names — the
# per-variant lock carries them, never the base.
FROM runtime AS runtime-deep-agents
USER root
COPY requirements-deep-agents.txt .
RUN pip install --no-cache-dir -r requirements-deep-agents.txt
USER agentsvc
