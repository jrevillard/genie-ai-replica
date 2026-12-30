FROM node:22-trixie AS builder

RUN apt-get update && \
    apt-get install -y --no-install-recommends \
        python3 \
        make \
        build-essential \
        curl \
        unzip \
        && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY gov-chat-backend/package*.json ./
COPY shared/lib ./shared-lib

# --omit=dev (#3249): the runtime stage copies this node_modules verbatim, so
# every devDependency installed here (jest, eslint, nodemon, prettier,
# supertest, ...) would ship in the final image. Nothing at runtime requires
# one: the test, lint and format tooling runs on the host (the image carries
# no tests at all — see the image-surface gate), and the shared library's
# runtime dependencies are all declared in this component's `dependencies`.
# NODE_ENV=production below does not prune an existing install; the omission
# has to happen at install time.
RUN npm config set registry https://registry.npmjs.org/ && \
    npm ci --omit=dev --verbose --fetch-timeout 600000
RUN rm -rf /app/node_modules/shared-lib
RUN mkdir -p /app/Uploads

# Pull the offline reverse-geocoding dataset at build time so every image
# ships a fresh copy of the GeoNames cities500 export (CC-BY 4.0). Bundling
# in git would mean stale data between manual updates; downloading here
# gives every rebuild the latest cities without bumping the source tree.
# Downloaded into a scratch path so nothing else in /app collides with it.
# The file is ~39MB; runtime only reads it.
#
# curl retry flags handle transient network drops. GeoNames does NOT publish
# checksums (404 on .md5 / .sha256), so we cannot verify integrity against
# a known-good hash; the wc -l guard below catches silent truncation
# (HTTP 200 + partial body) which curl's --fail cannot detect on its own.
RUN mkdir -p /tmp/geonames && \
    curl -fsSL --retry 3 --retry-delay 5 --max-time 120 \
        -o /tmp/geonames/cities500.zip \
        https://download.geonames.org/export/dump/cities500.zip && \
    unzip -p /tmp/geonames/cities500.zip cities500.txt > /tmp/geonames/cities500.txt && \
    rm /tmp/geonames/cities500.zip && \
    line_count=$(wc -l < /tmp/geonames/cities500.txt) && \
    echo "GeoNames cities500.txt: ${line_count} lines" && \
    [ "${line_count}" -gt 200000 ] || \
        (echo "ERROR: cities500.txt has ${line_count} lines, expected > 200000 (download likely truncated, refusing to ship bad data)" && exit 1)

FROM node:22-trixie-slim AS runtime

# Security-patch the runtime base and keep the shipped image at current Debian
# point-releases. The slim base drops the build toolchain (build-essential,
# python3, make) that the full node:22 image ships but the runtime never needs —
# removing the linux-libc-dev kernel-headers CVE surface from the scan.
RUN apt-get update && \
    apt-get install -y --no-install-recommends \
        wget \
        ca-certificates && \
    rm -rf /var/lib/apt/lists/*
# wget: docker-entrypoint.sh waits for ArangoDB with a wget probe, and the
# compose healthcheck (docker-compose.yaml backend service) uses wget --spider.
# The full node:22 image shipped it; node:22-slim does not.

WORKDIR /app

COPY --from=builder /app/package*.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/shared-lib ./shared-lib
COPY --from=builder /app/Uploads ./Uploads
# GeoNames cities500 (CC-BY 4.0, docs/DATA-LICENSES.md). Path
# /app/geo-data/ — /app/data/ is volume-mounted in compose.
COPY --from=builder /tmp/geonames/cities500.txt /app/geo-data/cities500.txt

# Copy only what the backend serves. The backend tree also carries operator
# tooling and tests (scripts/, __tests__/, tests/, test-fixtures/, design/),
# and a whole-tree COPY would bake any file sitting there into a layer — a
# secret under a name no ignore glob knows included. scripts/migrations and
# its siblings are consumed by the separate migrations image
# (Dockerfile.migrations), not by this one. src/ and services/ are copied
# here rather than carried over from the builder: the shared-lib import
# contract (components/shared/lib/__tests__/shared-lib-import-contract.test.js)
# derives the image layout from these two lines.
COPY gov-chat-backend/src ./src
COPY gov-chat-backend/services ./services

EXPOSE 3000

ENV PORT=3000
ENV NODE_ENV=production
ENV UPLOAD_DIR=./Uploads
ENV MAX_FILE_SIZE=5242880
ENV SESSION_EXPIRATION_TIME=1800000

COPY gov-chat-backend/docker-entrypoint.sh /docker-entrypoint.sh
RUN chmod +x /docker-entrypoint.sh

# The app runs as the unprivileged `node` user, so every directory it writes to
# must be writable by uid 1000. transformers.js downloads its translation model
# into a cache directory INSIDE node_modules (copied from the root-owned builder
# stage), and the winston logger opens ./logs relative to WORKDIR — pre-create
# and chown both, or the CPU translation fallback crashes with EACCES the first
# time it engages (e.g. GPU endpoint unreachable). Uploads and data get the same
# treatment because named volumes inherit the ownership of the image directory
# they are first mounted on.
RUN mkdir -p /app/node_modules/@xenova/transformers/.cache /app/logs /app/Uploads /app/data /app/geo-data && \
    chown -R node:node /app/node_modules/@xenova/transformers/.cache /app/logs /app/Uploads /app/data /app/geo-data

ENTRYPOINT ["/docker-entrypoint.sh"]
CMD ["node", "src/host/main.js"]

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

USER node
