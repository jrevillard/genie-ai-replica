# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
# OKF PII sidecar — FastAPI + Presidio + spaCy model BAKED IN (ADR-okf-004 rev).
# The model downloads at BUILD time only → runtime is air-gap sovereign (NFR-S1).

FROM python:3.11-slim AS runtime

# Security: non-root user (NFR-S6)
RUN useradd --create-home --uid 10001 piiuser

WORKDIR /app

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt \
    # Bake the NER model into the image (build-time egress only; runtime
    # offline). The model wheel resolves its own compatible spaCy — do NOT
    # pin spaCy separately (a second pin conflicts with the model wheel).
    && python -m spacy download en_core_web_md

# The OS packages are refreshed by a separate, bustable layer: the monthly
# rebuild passes --build-arg CACHE_BUST=<timestamp>, and a layer that takes
# that argument is the only one whose cache key changes. This image installs
# no OS package, but the BASE carries them (zlib1g — CVE-2026-85091, whose
# fix lives in the trixie security pocket: 1:1.3.dfsg+really1.3.1-1+deb13u1),
# and the base tag only moves when upstream rebuilds it. This layer is what
# pulls that fix on the monthly cycle.
#
# Position: BELOW the dependency install (the pip install and the model
# download are the expensive layers, and a layer's cache key includes its
# parent — so they stay cached across a monthly bust), still root (the USER
# drop comes after), and above nothing that writes to a package-owned path.
ARG CACHE_BUST=0
RUN CACHE_BUST=$CACHE_BUST apt-get update -y -o Acquire::Retries=5 && \
    CACHE_BUST=$CACHE_BUST apt-get upgrade -y --with-new-pkgs --fix-missing -o Acquire::Retries=5 && \
    apt-get clean && rm -rf /var/lib/apt/lists/*

COPY app.py supervisor.py ./

USER piiuser
EXPOSE 8000

HEALTHCHECK --interval=30s --timeout=10s --start-period=120s --retries=3 \
    CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/ready', timeout=8)"

# PII_WEB_CONCURRENCY: uvicorn WORKER PROCESSES (live-fixed 2026-09-03). The
# scan endpoint is sync + presidio/spaCy NER is GIL-bound, so a single worker
# serializes EVERY scan — one 90 KB crawl page saturates the process (client
# 10 s timeouts, even /ready starves → docker marks the service unhealthy).
# Processes parallelize where threads cannot; each loads its own model copy.
#
# Default 4 (was 2, chosen when the sidecar ran 2 workers) — !1080. It is ONE
# HALF OF A PAIR: set it equal to OKF_IMPORT_CONCURRENCY, because import lanes
# above the sidecar's worker count queue rather than adding throughput. Measured
# on a 24-core host with the pair at 4/4: the sidecar ran 443% CPU while
# okf-server sat at 0.5% — so 4 is a FLOOR for a machine that size, and already
# too high on a 4-core VPS. Sizing rule: min(16, cores / 2).
#
# MEMORY, not just CPU: each worker holds its own ~390 MB spaCy copy, so this is
# also the sidecar's memory knob.
#
# WHY THERE IS NO `--max-requests` HERE (measured 2026-10-13). Recycling a
# worker on a request schedule was considered and REJECTED on evidence:
#
#   1. It does not exist in the pinned uvicorn. `--max-requests` /
#      `--max-requests-jitter` are absent from 0.30.6 (only the unrelated
#      `--limit-max-requests` concurrency cap is present), so adding the flag
#      would abort the container at startup with "No such option".
#   2. The worker death is NOT driven by request count. 600 sequential 24 KB
#      scans produced ZERO deaths with FLAT worker RSS (~447/453 MB from
#      request 60 to 540) — no leak, no cumulative growth to recycle away.
#   3. It is driven by the length of ONE analyze() call. A single 850 KB scan
#      killed the worker 8/8 times. See app.py: the text is analyzed in
#      regions so no single call starves uvicorn's supervisor, which SIGKILLs
#      a child that fails its 5 s liveness ping (Multiprocess.
#      keep_subprocess_alive -> Process.ping). After the fix: 0 deaths in 10/10
#      850 KB scans.
#
# MALLOC_ARENA_MAX was also tested: it flattens worker memory under concurrent
# load but does NOT prevent a death (6/6 deaths with the cap), so it is not
# set here.
#
# AC7 (config-validator) pins this default against compose and env.j2 — a change
# here that is not mirrored in both surfaces fails the pipeline, which is how the
# original 2-vs-4 drift was caught.
#
# The entrypoint is supervisor.py, not the bare `uvicorn` CLI: same CLI surface,
# but `Multiprocess.keep_subprocess_alive` is wrapped so each `Child process
# [N] died` line (which uvicorn emits for ANY child exit) is followed by a
# structured attribution line — exit code / signal, kernel-OOM delta, elapsed
# time — plus the container memory limit at startup (#1728).
CMD ["sh", "-c", "python supervisor.py app:app --host 0.0.0.0 --port 8000 --workers ${PII_WEB_CONCURRENCY:-4}"]
