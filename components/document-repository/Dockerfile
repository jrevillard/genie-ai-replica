# document-repository — multi-stage build
# Stage 1 (builder, full node:22) compiles native npm modules with the full
# toolchain. Stage 2 (node:22-slim runtime) ships no build toolchain: the slim
# base drops build-essential/python3/make and their linux-libc-dev kernel-header
# dependency chain, removing that CVE surface from the scan. An apt upgrade
# pulls current Debian security updates so the image never lags point-releases.
FROM node:22 AS builder

WORKDIR /app

# 1. Copy files needed for 'npm install'
COPY document-repository/package*.json ./
COPY shared/lib ./shared-lib

# 2. Run 'npm ci --omit=dev' (root + shared-lib) — uses pinned package-lock.json.
# --omit=dev (#3294, the #3249 defect class): the runtime stage copies both
# node_modules trees verbatim, so every devDependency installed here (jest,
# jest-junit, eslint, prettier, supertest, nodemon, ...) would ship in the
# final image. Nothing at runtime requires one: the test, lint and format
# tooling runs on the host (see the developer quickstart), and the shared
# library's runtime dependencies stay in its own nested node_modules —
# only its `dependencies` are installed there now. NODE_ENV=production in
# the runtime stage does not prune an existing install; the omission has
# to happen at install time.
RUN npm config set registry https://registry.npmjs.org/ && \
    npm ci --omit=dev --verbose --fetch-timeout 600000
WORKDIR /app/shared-lib
RUN npm ci --omit=dev
WORKDIR /app
RUN rm -rf /app/node_modules/shared-lib

# ======== Runtime ========
FROM node:22-slim

# System dependencies: ClamAV for upload scanning (+ current security updates).
# clamdscan is a Recommends of clamav-daemon but the app's scanner preference
# and clamav-node.sh's readiness loop both invoke it explicitly. curl backs the
# compose healthcheck (docker-compose.yaml doc-repo service).
#
# This image stays on the BOOKWORM base on purpose (measured 2026-11-18): the
# trixie base ships clamav 1.4.3 and trixie-security carries NO clamav at
# all, while bookworm-security carries the fixed 1.4.6 — so the trixie swap
# traded the zlib1g finding (1 Critical) for 65 clamav findings (35 HIGH,
# 30 MEDIUM) on the very image that scans untrusted uploads. The zlib1g
# bookworm exposure stays accepted-risk here until trixie-security ships
# clamav 1.4.6; the bustable upgrade layer picks it up the day it does.
RUN apt-get update && \
    apt-get install -y --no-install-recommends clamav clamav-daemon clamdscan curl && \
    apt-get clean && \
    rm -rf /var/lib/apt/lists/*

# Create app directory
WORKDIR /app

# Application: node_modules from the builder stage + source.
# shared-lib ships as a real directory (sources + its own nested node_modules
# from the builder's `cd shared-lib && npm ci`) — ~12 src files require() it
# via relative paths (e.g. require('../shared-lib')), so it must exist on disk.
COPY --from=builder /app/package*.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/shared-lib ./shared-lib
COPY document-repository/src/ ./src/
COPY document-repository/scripts/clamav-node.sh ./
RUN chmod +x clamav-node.sh

# Non-root runtime (#1227): the entrypoint (clamav-node.sh) runs freshclam,
# clamd and the node server all as uid 1000, so every path they write —
# signature database, logs, runtime dir, uploads — is chowned to node here.
# The clamd `User clamav` self-drop is disabled above: as non-root the daemon
# keeps the invoking uid, and mixing the clamav package user (104) with the
# node user (1000) over the same directories would fight over ownership.
# Expose ports
EXPOSE 3001 3310

# Set environment variables
ENV NODE_ENV=production
ENV PORT=3001
ENV ARANGO_URL=http://arango-vector-db:8529
ENV ARANGO_USER=root
ENV UPLOAD_DIR=./uploads
ENV MAX_FILE_SIZE=52428800
ENV MAX_FILES_UPLOAD=10

# The OS packages are refreshed by a separate, bustable layer: the monthly
# rebuild passes --build-arg CACHE_BUST=<timestamp>, and a layer that takes
# that argument is the only one whose cache key changes.
#
# Position: after the expensive layers (what sits above it stays cached — a
# layer's cache key includes its parent), before the writes to package-owned
# paths (a package that moves would restore its own files over ours), and
# still root.
ARG CACHE_BUST=0
RUN CACHE_BUST=$CACHE_BUST apt-get update -y -o Acquire::Retries=5 && \
    apt-get upgrade -y --with-new-pkgs --fix-missing -o Acquire::Retries=5 && \
    apt-get clean && rm -rf /var/lib/apt/lists/*

# The clamav directories belong to the clamav package: a package that moves
# resets their ownership, so the chown comes AFTER the upgrade layer — our
# ownership then always wins.
RUN mkdir -p uploads /var/lib/clamav /var/log/clamav /run/clamav \
    && chown -R node:node uploads /var/lib/clamav /var/log/clamav /run/clamav

# Configure freshclam
RUN sed -i 's/^NotifyClamd/#NotifyClamd/' /etc/clamav/freshclam.conf

# Configure clamd — AFTER the upgrade layer on purpose: these files belong to
# the clamav package, and a package that moves restores its own conffiles
# over ours. Writing them after the upgrade means our version always wins.
RUN sed -i 's/^LocalSocket /#LocalSocket /' /etc/clamav/clamd.conf \
    && sed -i 's/^FixStaleSocket /#FixStaleSocket /' /etc/clamav/clamd.conf \
    && sed -i 's/^LocalSocketGroup /#LocalSocketGroup /' /etc/clamav/clamd.conf \
    && sed -i 's/^LocalSocketMode /#LocalSocketMode /' /etc/clamav/clamd.conf \
    && echo 'TCPSocket 3310' >> /etc/clamav/clamd.conf \
    && echo 'TCPAddr 0.0.0.0' >> /etc/clamav/clamd.conf \
    && sed -i 's/^User /#User /' /etc/clamav/clamd.conf

# Non-root (#1227): node (uid 1000) owns everything this container writes.
USER node

# Start the application
CMD ["bash", "/app/clamav-node.sh"]
