#!/usr/bin/env bash
# Self-contained local runner for the run-event trace's consumer-side gate
# (ADR-018 R2, the #2409 ratchet): a run-event envelope pushed through the
# production collector config must land in VictoriaLogs with its
# `run_id` (and `seq`) as ATTRIBUTES — the collector keeps only the inner
# `message` in `_msg`, so a row whose run_id survived only in the body
# payload is the failure this gate exists to catch.
#
#   ./tests/otel-collector/run-run-event-smoke.sh
#
# Like run-pii-smoke.sh it reproduces the real end-to-end path: OTLP/HTTP
# :4318 -> collector (the log transforms) -> otlp_http -> VictoriaLogs
# /insert/opentelemetry -> LogSQL query back. Nothing is mocked, and the
# assertion reads the row back by its unique marker.
#
# The script carries its own PLANTED VIOLATION: after the green run it
# strips the extraction statements from a COPY of the config under test,
# pushes the same envelope again, and requires the attribute to be
# ABSENT — proving the check can go red on the exact breakage it guards
# (a statement dropped or renamed by a refactor). A gate that cannot go
# red proves nothing.
#
# WHEN TO RUN IT (manual gate, no CI job):
#   - any edit to the run-event extraction statements (compose config or
#     the chart's shared otelLogTransformProcessors helper)
#   - any change to the agent's run-event envelope shape (agent/trace.py)
#
# PII_SMOKE_CONFIG=<file> points the script at a chart-rendered collector
# config instead of the compose production config (the chart:contract
# extraction shape — the placeholder rewrite applies, as in the PII
# smoke).
#
# Container names and images mirror docker-compose.yaml:
#   collector  otel/opentelemetry-collector-contrib:0.152.0
#   VL         victoriametrics/victoria-logs:v1.50.0

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
COLLECTOR_IMAGE="otel/opentelemetry-collector-contrib:0.152.0"
VL_IMAGE="victoriametrics/victoria-logs:v1.50.0"
RUN_ID="$$"
NETWORK="genie-ai-run-event-smoke-$RUN_ID"
VL_CONTAINER="genie-run-event-vl-$RUN_ID"
COLLECTOR_CONTAINER="genie-run-event-collector-$RUN_ID"
QUEUE_VOLUME="genie-run-event-vt-$RUN_ID"
STATE_DIR="${TMPDIR:-/tmp}/genie-ai-run-event-smoke-$RUN_ID"

cleanup() {
  local rc=$?
  docker rm -f "$COLLECTOR_CONTAINER" >/dev/null 2>&1 || true
  docker rm -f "$VL_CONTAINER" >/dev/null 2>&1 || true
  docker volume rm "$QUEUE_VOLUME" >/dev/null 2>&1 || true
  docker network rm "$NETWORK" >/dev/null 2>&1 || true
  if [ "$rc" -eq 0 ]; then rm -rf "$STATE_DIR"; else echo "artifacts kept: $STATE_DIR" >&2; fi
  echo "exit=$rc" >&2
  exit "$rc"
}
trap cleanup EXIT
mkdir -p "$STATE_DIR"

if ! docker version >/dev/null 2>&1; then
  echo "FAIL: docker is not reachable." >&2
  exit 1
fi

docker network create "$NETWORK" >/dev/null

docker run -d --name "$VL_CONTAINER" --network "$NETWORK" \
  "$VL_IMAGE" -storageDataPath=/vlogs >/dev/null

CONFIG_FILE="${PII_SMOKE_CONFIG:-${ROOT}/configs/otel/otel-collector-config.yaml}"
if [ "${PII_SMOKE_CONFIG:-}" ]; then
  if grep -q "genie-pii-vl-HOSTPLACEHOLDER" "$CONFIG_FILE"; then
    sed "s/genie-pii-vl-HOSTPLACEHOLDER/${VL_CONTAINER}/g" "$CONFIG_FILE" > "${STATE_DIR}/config.yaml"
    CONFIG_FILE="${STATE_DIR}/config.yaml"
  else
    echo "ERROR: PII_SMOKE_CONFIG=$CONFIG_FILE carries no genie-pii-vl-HOSTPLACEHOLDER marker (see run-pii-smoke.sh's note on chart-rendered configs)" >&2
    exit 1
  fi
fi

start_collector() {
  local config_file="$1"
  export RUN_EVENT_SMOKE_COLLECTOR_CONFIG="$(cat "$config_file")"
  docker rm -f "$COLLECTOR_CONTAINER" >/dev/null 2>&1 || true
  docker run -d --name "$COLLECTOR_CONTAINER" --network "$NETWORK" \
    -e RUN_EVENT_SMOKE_COLLECTOR_CONFIG \
    -e VICTORIALOGS_URL="http://${VL_CONTAINER}:9428" \
    -e VICTORIALOGS_URL_HOST="${VL_CONTAINER}" \
    -v "${QUEUE_VOLUME}:/var/lib/otelcol/file_storage/victoriatraces" \
    --user 0:0 \
    "$COLLECTOR_IMAGE" --config=env:RUN_EVENT_SMOKE_COLLECTOR_CONFIG >/dev/null
  sleep 6
  if [ "$(docker inspect -f '{{.State.Running}}' "$COLLECTOR_CONTAINER" 2>/dev/null)" != "true" ]; then
    echo "FAIL: collector exited during startup — config rejected." >&2
    docker logs --tail 40 "$COLLECTOR_CONTAINER" 2>&1 || true
    exit 1
  fi
  if docker logs "$COLLECTOR_CONTAINER" 2>&1 | grep -q "invalid syntax"; then
    echo "FAIL: OTTL statement has invalid syntax." >&2
    docker logs --tail 40 "$COLLECTOR_CONTAINER" 2>&1 || true
    exit 1
  fi
}

# push_and_query MARKER — one envelope through the collector; echoes the
# VL rows back for the marker (or nothing when the row never landed).
push_and_query() {
  local marker="$1"
  local time_ns
  time_ns="$(date +%s%N)"
  local tmp="$STATE_DIR"
  cat > "$tmp/payload-$marker.json" <<EOF
{"resourceLogs":[{"resource":{"attributes":[{"key":"service.name","value":{"stringValue":"run-event-smoke"}}]},"scopeLogs":[{"scope":{"name":"run-event-smoke","version":"1"},"logRecords":[{"timeUnixNano":"${time_ns}","severityNumber":9,"severityText":"INFO","body":{"stringValue":"{\\\"message\\\":\\\"agent run event tool_call_started ${marker}\\\",\\\"run_id\\\":\\\"run-${marker}\\\",\\\"seq\\\":7,\\\"kind\\\":\\\"tool_call_started\\\",\\\"call_id\\\":\\\"call-${marker}\\\",\\\"tool\\\":\\\"book_slot\\\"}"},"attributes":[{"key":"smoke.marker","value":{"stringValue":"${marker}}"}]}]}]}]}]}
EOF
  docker exec "${VL_CONTAINER}" sh -c "rm -f /tmp/payload-$marker.json"
  tar -C "$tmp" -cf - "payload-$marker.json" | docker exec -i "${VL_CONTAINER}" sh -c 'tar -xC /tmp'
  local http_line
  http_line=$(docker exec "${VL_CONTAINER}" \
    wget -S --post-file="/tmp/payload-$marker.json" \
         --header 'Content-Type: application/json' \
         -O /dev/null \
         "http://${COLLECTOR_CONTAINER}:4318/v1/logs" 2>&1 | grep -o 'HTTP/1.[01] [0-9]*' | head -1) || {
    echo "FAIL: OTLP HTTP POST to collector failed (wget exit)" >&2
    docker logs --tail 50 "${COLLECTOR_CONTAINER}" 2>&1 || true
    exit 1
  }
  docker exec "${VL_CONTAINER}" rm -f "/tmp/payload-$marker.json"
  if [ "${http_line}" != "HTTP/1.1 200" ] && [ "${http_line}" != "HTTP/1.0 200" ]; then
    echo "FAIL: OTLP HTTP POST returned '${http_line}' (expected 200)" >&2
    docker logs --tail 50 "${COLLECTOR_CONTAINER}" 2>&1 || true
    exit 1
  fi
  sleep 8
  docker exec "${VL_CONTAINER}" \
    wget -qO- "http://127.0.0.1:9428/select/logsql/query?query=_msg:${marker}&limit=5" \
    > "$tmp/rows-$marker.json"
  cat "$tmp/rows-$marker.json"
}

# --- The green gate: the attribute lands -------------------------------------
start_collector "$CONFIG_FILE"
MARKER="mark$(date +%s)"
ROWS="$(push_and_query "$MARKER")"
if ! printf '%s' "$ROWS" | grep -q '"_msg"'; then
  echo "FAIL: no VL row found for marker=${MARKER} (the envelope never landed)" >&2
  docker logs --tail 50 "${COLLECTOR_CONTAINER}" 2>&1 || true
  exit 1
fi
if ! printf '%s' "$ROWS" | grep -q "run-${MARKER}"; then
  echo "FAIL: the run-event row landed but carries no run_id attribute (the collector kept only the message — the extraction statements are missing or broken)." >&2
  printf '%s\n' "$ROWS" | head -3 >&2
  docker logs --tail 50 "${COLLECTOR_CONTAINER}" 2>&1 || true
  exit 1
fi
if ! printf '%s' "$ROWS" | grep -q '"seq"'; then
  echo "FAIL: the run_id attribute landed but seq did not — the extraction statements are partial." >&2
  exit 1
fi
echo "PASS(green): the run-event row carries its run_id and seq as attributes." >&2

# --- The planted violation: the gate must go red ------------------------------
# The extraction statements are the ONLY place run_id can become an
# attribute (the body rewrite keeps only .message). A config copy without
# them must lose the attribute — the exact refactor damage this gate
# guards.
STRIPPED="${STATE_DIR}/config-stripped.yaml"
grep -v 'ParseJSON(body)\["run_id"\]' "$CONFIG_FILE" \
  | grep -v 'ParseJSON(body)\["seq"\]' > "$STRIPPED"
if cmp -s "$CONFIG_FILE" "$STRIPPED"; then
  echo "FAIL: the strip found nothing to remove — the extraction statements are not in the config under test." >&2
  exit 1
fi
VIOLATION_MARKER="vio$(date +%s)"
start_collector "$STRIPPED"
VROWS="$(push_and_query "$VIOLATION_MARKER")"
if ! printf '%s' "$VROWS" | grep -q '"_msg"'; then
  echo "FAIL: stripped-config run lost the row entirely (the strip broke more than the extraction)." >&2
  exit 1
fi
if printf '%s' "$VROWS" | grep -q "run-${VIOLATION_MARKER}"; then
  echo "FAIL: the attribute SURVIVED the stripped config — the grep-based strip missed the statements, so this red half proves nothing. Fix the strip." >&2
  exit 1
fi
echo "PASS(red): without the extraction statements the attribute is gone — the gate can fail." >&2

echo "run-event smoke: PASS" >&2
