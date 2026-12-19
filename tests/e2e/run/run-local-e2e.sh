#!/usr/bin/env bash
#
# The local e2e run — the executed set of the Playwright suite.
#
# The suite has no CI door (operator decision, 2026-11-10: this suite gets no
# CI resources — it runs LOCALLY, regularly). This script IS that run: one
# command, against a deployed stack, over the WHOLE tests/e2e/ tree.
#
# Usage:
#   BASE_URL=https://genieai-forge.local:4443 tests/e2e/run/run-local-e2e.sh
#
# Environment:
#   BASE_URL                 the venue edge. Default: the shared k8s stack
#                            (namespace genieai, chart genieai-umbrella).
#   KEYCLOAK_ADMIN_PASSWORD  the master-realm admin password. When unset, the
#                            script reads it from the shared stack's
#                            keycloak-admin-credentials secret.
#   ADMIN_TOKEN              a master-realm admin token, instead of the password.
#   E2E_VENUE_IP             the address of the venue edge, for a runner that
#                            cannot resolve the venue NAME (see
#                            tests/e2e/helpers/venue-launch-args.js).
#   E2E_NAMESPACE            the namespace the Keycloak admin secret is read
#                            from when the credentials are auto-read
#                            (default: genieai).
#   E2E_MOCK_SCHEDULER_URL   the ORIGIN of the venue's mock-scheduler reset
#                            door — unauthenticated, never routed at the edge
#                            (agent-pause-roundtrip.spec.js, item 6). When
#                            unset on the DEFAULT venue, the runner
#                            port-forwards the operator-deployed Service
#                            `mock-scheduler` (namespace E2E_NAMESPACE; its
#                            port is read from the cluster) on a free
#                            loopback port and exports that origin. The
#                            auto-forward needs kubectl: without it the run
#                            continues, with ONE warning, the variable stays
#                            unset, and the pause specs red at setup over
#                            that. A venue with no such Service leaves the
#                            variable unset too — a venue without the agentic
#                            tier legitimately skips those specs. Any OTHER
#                            kubectl failure, and a forward that never
#                            accepts, ABORT THE WHOLE RUN (exit 2) rather
#                            than red those specs at setup. An
#                            operator-provided value is never overridden.
#   E2E_MOCK_SCHEDULER_READY_TIMEOUT
#                            seconds one forward attempt has to accept a
#                            connection (default: 15). A diagnostic and test
#                            knob — leave it alone in a real run.
#   ROPC_POSTURE_REALMS      the realms the post-run posture gate sweeps,
#                            comma-separated (default: genie). The gate
#                            checks EVERY client of each swept realm, so a
#                            script's non-default pair needs no mirror here
#                            (#1846).
#
# The run ends with the failure path: the run's outcome — counts, skipped
# specs with their reasons, failures — and the CONTEXT of a red (the build
# the venue serves, this checkout, the handles the specs waited for) are
# printed whether the suite is green or red (tests/e2e/run/
# file-failure-issues.js). The suite is launched ON DEMAND, so whoever
# launched it sees the red and writes the issue by hand. After the suite
# the post-run ROPC posture gate records its verdict, and a widened venue
# is the run's exit (5) — the gate's word is the LAST word, whatever the
# specs said.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
cd "$REPO_ROOT"

# The venue the run points at. The DEFAULT venue is the shared k8s stack,
# and the stack's Keycloak admin secret lives in this cluster - the
# credential auto-read below is tied to THAT venue, because the password it
# reads belongs to it. Point BASE_URL anywhere else and the run asks for
# credentials instead of guessing.
DEFAULT_VENUE="https://genieai-forge.local:4443"
# The venue address is NORMALIZED once, by the SAME function the specs
# read (helpers/base-url.js): https://x:4443, https://x:4443/ and
# https://x:4443// are the same venue. Before this normalization the lock
# key stripped the slashes itself while the credential auto-read compared
# the RAW address against the default venue — so a trailing slash made
# the auto-read miss the shared stack's secret and ask for credentials
# the run already had. One spelling now feeds both, and the rule is unit
# tested where it lives.
if ! command -v node >/dev/null 2>&1; then
  echo "ERROR: 'node' is not installed - the venue address cannot be normalized." >&2
  exit 2
fi
# The default goes into the ENVIRONMENT first, and the module's own
# exported address is read back: the module stays the one place that
# normalizes an address, and the shell stops quoting a JS source string
# with a value of its own.
export BASE_URL="${BASE_URL:-$DEFAULT_VENUE}"
BASE_URL="$(node -p "require('${REPO_ROOT}/tests/e2e/helpers/base-url').BASE_URL")"
export BASE_URL
NAMESPACE="${E2E_NAMESPACE:-genieai}"

echo "=== local e2e run ==="
echo "venue: $BASE_URL"

# --- the serial slot ----------------------------------------------------------
# Two locks, both PER MACHINE: one per checkout (the report path) and one
# per venue (the shared stack). They stop two runs on this machine from
# resetting the venue fixtures' passwords under each other's logins and from
# racing for the same report file.
#
# They do NOT book the venue across machines: a laptop and this pod each
# take their own lock. The shared stack's slot is booked with the
# orchestrator (the coordination board) — that booking, not this lock, is
# what keeps two machines off the same stack.
for tool in flock md5sum; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "ERROR: '$tool' is not installed - the run's serial-slot locks cannot be taken." >&2
    case "$tool" in
      flock) echo "       Install it (util-linux provides flock) and run again." >&2 ;;
      md5sum) echo "       Install it (coreutils provides md5sum; absent on stock macOS) and run again." >&2 ;;
    esac
    exit 2
  fi
done
CHECKOUT_LOCK="${E2E_RUN_LOCK:-$REPO_ROOT/.e2e-run.lock}"
# The venue key is the NORMALIZED address (normalized above): one venue, one
# lock.
VENUE_KEY="$(printf '%s' "$BASE_URL" | md5sum | cut -c1-12)"
VENUE_LOCK="${E2E_VENUE_LOCK:-/tmp/genieai-e2e-$VENUE_KEY.lock}"

exec 9>"$CHECKOUT_LOCK"
if ! flock -n 9; then
  echo "ERROR: another local e2e run is using this checkout (lock: $CHECKOUT_LOCK)." >&2
  echo "       One checkout, one run at a time - wait for it to end." >&2
  exit 3
fi
exec 8>"$VENUE_LOCK"
if ! flock -n 8; then
  echo "ERROR: another local e2e run on this machine holds this venue (lock: $VENUE_LOCK)." >&2
  echo "       Wait for it to end. The slot across machines is booked with the orchestrator." >&2
  exit 3
fi
echo "slot: acquired (checkout $CHECKOUT_LOCK, venue $VENUE_LOCK)"

# --- the Keycloak admin credentials -----------------------------------------
# The fixture provisioning and the venue-profile probes both need the
# master-realm admin. Prefer what the caller supplied; otherwise read the
# shared stack's secret (the password lives in the cluster, never in the
# repository — see .claude/rules/DEMO-SEEDING.md for the same convention).
if [ -z "${ADMIN_TOKEN:-}" ] && [ -z "${KEYCLOAK_ADMIN_PASSWORD:-}" ]; then
  if [ "$BASE_URL" = "$DEFAULT_VENUE" ] && command -v kubectl >/dev/null 2>&1; then
    # The read's stderr is INHERITED: when kubectl fails, its own error
    # lands in the run output verbatim, and the else arm names it as the
    # cause. Before #1883 the probe discarded that error and every broken
    # cluster, missing namespace and denied RBAC was misattributed to
    # "no Keycloak admin credentials".
    if KEYCLOAK_ADMIN_PASSWORD="$(kubectl -n "$NAMESPACE" get secret keycloak-admin-credentials \
      -o go-template='{{ index .data "password" | base64decode }}')"; then
      if [ -z "$KEYCLOAK_ADMIN_PASSWORD" ] || [ "$KEYCLOAK_ADMIN_PASSWORD" = "<no value>" ]; then
        echo "ERROR: the keycloak-admin-credentials secret in namespace $NAMESPACE carries no 'password' key." >&2
        echo "       The auto-read exported no usable credential - set KEYCLOAK_ADMIN_PASSWORD explicitly." >&2
        exit 2
      fi
      export KEYCLOAK_ADMIN_PASSWORD
      echo "admin credentials: the shared stack's keycloak-admin-credentials secret (namespace $NAMESPACE)"
    else
      echo "ERROR: the kubectl read of namespace $NAMESPACE's keycloak-admin-credentials secret failed" >&2
      echo "       (see kubectl's error above - cluster reachability, namespace or RBAC)." >&2
      echo "       Set KEYCLOAK_ADMIN_PASSWORD (or ADMIN_TOKEN) to bypass the secret auto-read." >&2
      exit 2
    fi
  else
    echo "ERROR: no Keycloak admin credentials for $BASE_URL." >&2
    echo "       Set KEYCLOAK_ADMIN_PASSWORD (or ADMIN_TOKEN). The secret auto-read only serves" >&2
    echo "       the default venue ($DEFAULT_VENUE): its password belongs to that stack." >&2
    exit 2
  fi
fi

# --- the venue name, for a runner that cannot resolve it ---------------------
# The shared stack advertises its edge under a name the cluster DNS does not
# serve. Node and Chromium resolve it separately, so the mapping has to reach
# both — the preload patches Node's resolver, the launch arguments carry it
# into the browser.
if [ -n "${E2E_VENUE_IP:-}" ]; then
  # One owner of the "which host is the venue" rule: the mapping module.
  # It is read through the SAFE reader: a mapping that cannot be read is
  # the pre-flight's finding to NAME, and a raw stack trace here would
  # replace that diagnosis with a wall of frames.
  E2E_VENUE_HOST="${E2E_VENUE_HOST:-$(node -p "require('$REPO_ROOT/tests/e2e/helpers/venue-launch-args').safeVenueMapping().mapping?.host || ''")}"
  export E2E_VENUE_HOST
  export NODE_OPTIONS="--require $REPO_ROOT/tests/e2e/run/venue-dns.js${NODE_OPTIONS:+ $NODE_OPTIONS}"
  echo "venue mapping: $E2E_VENUE_HOST -> $E2E_VENUE_IP"
fi

# --- the mock scheduler's reset door ----------------------------------------
# The pause specs reset the venue's mock-scheduler calendar through an
# UNAUTHENTICATED ops door the runner has to NAME
# (agent-pause-roundtrip.spec.js, item 6): E2E_MOCK_SCHEDULER_URL, an
# http(s) ORIGIN, never routed at the edge. An operator-provided value is
# never overridden.
#
# Otherwise, on the DEFAULT venue only — that stack is the one whose
# Service this run may forward — the runner forwards the operator-deployed
# Service itself (the chart ships no mock-scheduler), reading the Service's
# port from the cluster: the contract names the SERVICE port, and the
# component's default (8090) is not every venue's. kubectl is REQUIRED for
# the auto-forward — a machine without it gets NO auto-forward and NO abort:
# the runner warns once, the variable stays unset, and the pause specs red at
# setup over that.
#
# ONLY a NotFound Service means "this venue has no agentic tier": the
# variable then stays unset, and those specs skip on the venue profile,
# which is what they legitimately do. EVERY OTHER kubectl failure — a wrong
# context, an unreachable API server, denied RBAC, a missing kubeconfig —
# is loud, and so is a forward that never accepts: the run aborts with
# exit 2 rather than red the pause specs at setup with the real cause
# printed nowhere.
#
# The local port is picked at RUN TIME (a fixed number may already be
# taken) and the forward is CONFIRMED by a TCP connect, bounded.
MOCK_SCHEDULER_FORWARD_PID=""
MOCK_SCHEDULER_PORT=""
MOCK_SCHEDULER_LOG=""
MOCK_SCHEDULER_PROBE_ERR=""
# How long ONE attempt has to accept a connection, and how many attempts a
# forward that dies at once gets: a port picked free can be taken under us
# before kubectl binds it, and that lost race must not abort the run.
MOCK_SCHEDULER_READY_TIMEOUT="${E2E_MOCK_SCHEDULER_READY_TIMEOUT:-15}"
MOCK_SCHEDULER_ATTEMPTS=3
# Every process and every scratch file the block creates is owned HERE, so
# no exit path can leave one behind — not the pre-flight's EXIT trap, and
# not an abort in the middle of the Service probe.
stop_mock_scheduler_forward() {
  if [ -n "$MOCK_SCHEDULER_FORWARD_PID" ]; then
    kill "$MOCK_SCHEDULER_FORWARD_PID" 2>/dev/null || true
    # NO `wait` on the pid: a forwarder that ignored the kill would hang this
    # run's exit forever, and an exit path must never hang. But the kill is
    # not ASSUMED either — a surviving forwarder leaves a loopback port
    # bound and a cluster connection open. The reap is polled briefly, and a
    # survivor is REPORTED: a cleanup that could not remove something names
    # exactly what it could not remove (tests/e2e/CLAUDE.md).
    MOCK_SCHEDULER_REAP_TRIES=0
    while [ "$MOCK_SCHEDULER_REAP_TRIES" -lt 10 ]; do
      kill -0 "$MOCK_SCHEDULER_FORWARD_PID" 2>/dev/null || break
      sleep 0.05
      MOCK_SCHEDULER_REAP_TRIES=$((MOCK_SCHEDULER_REAP_TRIES + 1))
    done
    if kill -0 "$MOCK_SCHEDULER_FORWARD_PID" 2>/dev/null; then
      echo "WARNING: cleanup could not stop the mock-scheduler port-forward (pid $MOCK_SCHEDULER_FORWARD_PID) - 127.0.0.1:$MOCK_SCHEDULER_PORT may stay bound and the cluster connection stays open." >&2
    fi
    MOCK_SCHEDULER_FORWARD_PID=""
  fi
  if [ -n "$MOCK_SCHEDULER_PROBE_ERR" ]; then
    rm -f "$MOCK_SCHEDULER_PROBE_ERR"
    MOCK_SCHEDULER_PROBE_ERR=""
  fi
  if [ -n "$MOCK_SCHEDULER_LOG" ]; then
    rm -f "$MOCK_SCHEDULER_LOG"
    MOCK_SCHEDULER_LOG=""
  fi
}
# The EXIT trap is the ONLY trap, and it is what kills the forwarder on
# every exit path — after the last command, and on a fatal TERM or HUP
# bash does not trap itself. An INT or TERM trap would make the runner
# UNSTOPPABLE while the suite runs: bash defers a trapped signal until the
# foreground command returns, so a TERM on timeout would be ignored for the
# whole run and a SIGKILL escalation would leak the forward. Ctrl-C reaches
# the foreground child too, so the exit is not held up either. The
# pre-flight section below extends this trap with its own scratch file.
trap stop_mock_scheduler_forward EXIT

if [ -z "${E2E_MOCK_SCHEDULER_URL:-}" ] && [ "$BASE_URL" = "$DEFAULT_VENUE" ]; then
  if ! command -v kubectl >/dev/null 2>&1; then
    # No kubectl, no auto-forward — and deliberately NOT an abort: a machine
    # without kubectl can still run this suite against the default venue,
    # and the operator may name the reset door with E2E_MOCK_SCHEDULER_URL.
    # It is not silent either: the pause specs red at setup over the unset
    # variable, so the cause is named here, once, on stderr.
    echo "WARNING: kubectl is not installed - no auto-forward of svc/mock-scheduler in namespace $NAMESPACE. E2E_MOCK_SCHEDULER_URL stays unset, and the agent-pause specs will red at setup for that reason (set it yourself to name the reset door)." >&2
  else
    # The Service's port is READ, never assumed. The probe's stderr is
    # captured: ONLY NotFound is a legitimate "no such Service" — any other
    # kubectl failure is printed and aborts the run, or it reads as a venue
    # without the agentic tier and the pause specs red at setup with the
    # real cause printed nowhere (the credential auto-read's convention).
    MOCK_SCHEDULER_PROBE_ERR="$(mktemp)"
    MOCK_SCHEDULER_STATUS=0
    MOCK_SCHEDULER_SERVICE_PORT="$(kubectl -n "$NAMESPACE" get svc mock-scheduler \
      -o jsonpath='{.spec.ports[0].port}' 2>"$MOCK_SCHEDULER_PROBE_ERR")" || MOCK_SCHEDULER_STATUS=$?
    if [ "$MOCK_SCHEDULER_STATUS" -ne 0 ] && grep -q 'NotFound' "$MOCK_SCHEDULER_PROBE_ERR"; then
      stop_mock_scheduler_forward
      echo "mock scheduler: no svc/mock-scheduler in namespace $NAMESPACE - E2E_MOCK_SCHEDULER_URL stays unset"
    elif [ "$MOCK_SCHEDULER_STATUS" -ne 0 ]; then
      echo "ERROR: the kubectl read of svc/mock-scheduler in namespace $NAMESPACE failed (exit $MOCK_SCHEDULER_STATUS):" >&2
      sed 's/^/       /' "$MOCK_SCHEDULER_PROBE_ERR" >&2
      stop_mock_scheduler_forward
      exit 2
    else
      stop_mock_scheduler_forward
      case "$MOCK_SCHEDULER_SERVICE_PORT" in
        '' | *[!0-9]*)
          echo "ERROR: svc/mock-scheduler in namespace $NAMESPACE exposes no port to forward -" >&2
          echo "       kubectl answered '$MOCK_SCHEDULER_SERVICE_PORT' for .spec.ports[0].port." >&2
          exit 2
          ;;
      esac
      case "$MOCK_SCHEDULER_READY_TIMEOUT" in
        '' | *[!0-9]*)
          echo "ERROR: E2E_MOCK_SCHEDULER_READY_TIMEOUT must be a whole number of seconds, got '$MOCK_SCHEDULER_READY_TIMEOUT'." >&2
          exit 2
          ;;
      esac
      MOCK_SCHEDULER_ATTEMPT=1
      while :; do
        # A free loopback port, chosen by the OS (node is a hard requirement
        # of this script — it normalizes the venue address above).
        MOCK_SCHEDULER_PORT="$(node -e '
const net = require("net");
const server = net.createServer();
server.listen(0, "127.0.0.1", () => {
  const { port } = server.address();
  server.close(() => process.stdout.write(String(port)));
});
')"
        MOCK_SCHEDULER_LOG="$(mktemp)"
        # kubectl's stderr goes to a SCRATCH FILE, never to the caller's
        # stderr: an inherited pipe would stay open until the forwarder dies.
        # The file is printed when the forward fails and removed on exit.
        kubectl -n "$NAMESPACE" port-forward svc/mock-scheduler \
          "$MOCK_SCHEDULER_PORT:$MOCK_SCHEDULER_SERVICE_PORT" >/dev/null 2>"$MOCK_SCHEDULER_LOG" &
        MOCK_SCHEDULER_FORWARD_PID=$!
        MOCK_SCHEDULER_DEADLINE=$((SECONDS + MOCK_SCHEDULER_READY_TIMEOUT))
        MOCK_SCHEDULER_STATE="ready"
        until (exec 3<>"/dev/tcp/127.0.0.1/$MOCK_SCHEDULER_PORT") 2>/dev/null; do
          if ! kill -0 "$MOCK_SCHEDULER_FORWARD_PID" 2>/dev/null; then
            MOCK_SCHEDULER_STATE="died"
            break
          fi
          if [ "$SECONDS" -ge "$MOCK_SCHEDULER_DEADLINE" ]; then
            MOCK_SCHEDULER_STATE="timeout"
            break
          fi
          sleep 0.2
        done
        [ "$MOCK_SCHEDULER_STATE" = "ready" ] && break
        # A forward that DIED at once is a lost port race, or a refused
        # forward: the pick is retried, bounded. A TIMEOUT is not a lost race
        # — the forward is slow, and retrying it would only move the wait.
        if [ "$MOCK_SCHEDULER_STATE" = "died" ] && [ "$MOCK_SCHEDULER_ATTEMPT" -lt "$MOCK_SCHEDULER_ATTEMPTS" ]; then
          echo "mock scheduler: forward attempt $MOCK_SCHEDULER_ATTEMPT died at once on port $MOCK_SCHEDULER_PORT - retrying. kubectl said:" >&2
          sed 's/^/       /' "$MOCK_SCHEDULER_LOG" >&2
          stop_mock_scheduler_forward
          MOCK_SCHEDULER_ATTEMPT=$((MOCK_SCHEDULER_ATTEMPT + 1))
          continue
        fi
        if [ "$MOCK_SCHEDULER_STATE" = "died" ]; then
          echo "ERROR: the port-forward of svc/mock-scheduler in namespace $NAMESPACE (port $MOCK_SCHEDULER_SERVICE_PORT) exited before" >&2
          echo "       127.0.0.1:$MOCK_SCHEDULER_PORT accepted a connection. kubectl said:" >&2
        else
          echo "ERROR: the port-forward of svc/mock-scheduler in namespace $NAMESPACE (port $MOCK_SCHEDULER_SERVICE_PORT) never accepted a" >&2
          echo "       connection on 127.0.0.1:$MOCK_SCHEDULER_PORT within ${MOCK_SCHEDULER_READY_TIMEOUT}s - the reset door is unreachable. kubectl said:" >&2
        fi
        sed 's/^/       /' "$MOCK_SCHEDULER_LOG" >&2
        stop_mock_scheduler_forward
        exit 2
      done
      export E2E_MOCK_SCHEDULER_URL="http://127.0.0.1:$MOCK_SCHEDULER_PORT"
      echo "mock scheduler: svc/mock-scheduler (namespace $NAMESPACE, port $MOCK_SCHEDULER_SERVICE_PORT) forwarded on 127.0.0.1:$MOCK_SCHEDULER_PORT"
    fi
  fi
fi
# --- end of the mock scheduler's reset door ---------------------------------

# --- the runner's pre-flight -------------------------------------------------
# Can this machine drive a browser against the venue at all? A broken runner
# and a broken product look the same in a report, and only one of them is a
# finding. The pre-flight stops the run before it touches the venue.
#
# The venue build marker (#1851): the pre-flight reads /build-info.json and
# hands the served build's git sha over through a scratch file (an env var
# cannot cross back out of a child process). The failure path reads the
# exported value and prints it with the outcome — a stale venue's red is
# named with the build it served, so a reader can tell a stale venue from
# a defect of the product.
echo "pre-flight"
E2E_VENUE_BUILD_FILE="$(mktemp)"
# The preflight may exit nonzero (an unreachable venue, a BROKEN marker) and
# set -e aborts here — the scratch file must not ghost in /tmp (scoped review
# of #1851).
trap 'rm -f "$E2E_VENUE_BUILD_FILE"; stop_mock_scheduler_forward' EXIT
E2E_VENUE_BUILD_FILE="$E2E_VENUE_BUILD_FILE" node tests/e2e/run/preflight.js
E2E_VENUE_BUILD_GIT_SHA="$(cat "$E2E_VENUE_BUILD_FILE" 2>/dev/null || true)"
rm -f "$E2E_VENUE_BUILD_FILE"
export E2E_VENUE_BUILD_GIT_SHA

# --- the venue fixtures ------------------------------------------------------
echo "provisioning the venue fixtures"
node tests/e2e/provision-e2e-fixtures.js

# --- the suite ---------------------------------------------------------------
# The fixed report path is cleared FIRST: it holds whatever the last
# Playwright invocation in this checkout wrote, and a suite that dies before
# its reporter writes must not leave that stale file to be REPORTED as
# THIS run's outcome.
rm -f reports/playwright-report.json
echo "running the whole tests/e2e/ tree"
set +e
npx playwright test tests/e2e/ --project=chromium
PLAYWRIGHT_STATUS=$?
set -e

# --- the outcome, and the failure path ---------------------------------------
# The report moves to a per-run name BEFORE anything else reads or fails:
# any later Playwright invocation in this checkout (`--list`, a single
# spec) writes the fixed path again, and every consumer — the failure
# path and the gate's own recipe — must work from the report of THIS
# run. A posture-violating run exits 5 after the failure path has
# reported what it could; the per-run file (not the fixed path the next
# run would clear) is what everything names.
RUN_REPORT="reports/playwright-report-run-$(date -u +%Y%m%dT%H%M%SZ).json"
if [ -f reports/playwright-report.json ]; then
  mv reports/playwright-report.json "$RUN_REPORT"
  echo "report: $RUN_REPORT"
else
  # NO fallback to the fixed path: it holds whatever the last Playwright
  # invocation in this checkout wrote (a developer's single spec, a --list
  # run) - reporting from it would report ANOTHER run's failures, and a
  # run that never wrote a report is a broken run, not a green one.
  echo "ERROR: the suite wrote no report (playwright exit $PLAYWRIGHT_STATUS) -" >&2
  echo "       this run's outcome cannot be read." >&2
  exit 4
fi

# --- the post-run ROPC posture gate (#1727) ---------------------------------
# The venue's auth posture is part of this run's outcome: a run that leaves
# genie (or whatever ROPC_POSTURE_REALMS names) accepting password grants
# fails the RUN even when every
# spec was green. The gate RECORDS its verdict here; the failure path runs
# next (the red is reported whatever the posture said); the gate's
# exit 5 is the exit's last word. One exception sits ABOVE it: a run
# crashed too hard to write a report exits 4 before the gate — its venue
# state persists, so the NEXT run's gate catches any leftover.
# The assertion is the helper's own (single home); the gate is this run's
# obligation because this run books the venue. Exit 5 is this gate's own
# code — 3 is venue-lock contention, and a posture violation must not read
# as a transient contention retry.
echo "post-run ROPC posture gate"
GATE_STATUS=0
if ! node "$REPO_ROOT/tests/e2e/run/check-ropc-posture.js"; then
  GATE_STATUS=5
fi

# The failure path runs BEFORE the gate's verdict becomes the exit: a red
# run is REPORTED whatever the posture said — two obligations, and
# neither drops the other (the gate's verdict is the LAST word: its exit
# code wins below).
set +e
node tests/e2e/run/file-failure-issues.js --report "$RUN_REPORT" --venue "$BASE_URL"
REPORT_STATUS=$?
set -e

if [ "$GATE_STATUS" -ne 0 ]; then
  echo
  echo "ERROR: the post-run ROPC posture gate FAILED — its own output above names the real cause" >&2
  echo "       (a widened auth surface is one of them; a broken gate or venue is another)." >&2
  if [ "$PLAYWRIGHT_STATUS" -ne 0 ]; then
    # REPORT_STATUS=0 means the failure path PROCESSED the report: the
    # outcome and the context of the red are printed, and the issue is
    # written by hand from them.
    if [ "$REPORT_STATUS" -eq 0 ]; then
      echo "       this run is ALSO RED (playwright exit $PLAYWRIGHT_STATUS); its outcome and the context of the red are printed above — write the issue by hand" >&2
    else
      echo "       this run is ALSO RED (playwright exit $PLAYWRIGHT_STATUS); its evidence is preserved at $RUN_REPORT — read it, then write the issue by hand" >&2
    fi
  fi
  exit 5
fi

if [ "$PLAYWRIGHT_STATUS" -ne 0 ] && [ "$REPORT_STATUS" -ne 0 ]; then
  echo
  echo "the run is RED (playwright exit $PLAYWRIGHT_STATUS) AND the failure path failed (exit $REPORT_STATUS)"
  echo "- the failure path could not read the report; the run's outcome is not trustworthy"
  exit "$REPORT_STATUS"
elif [ "$PLAYWRIGHT_STATUS" -ne 0 ]; then
  echo
  echo "the run is RED (playwright exit $PLAYWRIGHT_STATUS)"
elif [ "$REPORT_STATUS" -ne 0 ]; then
  echo
  echo "the suite is green but the failure path failed (exit $REPORT_STATUS) - the run's outcome is not trustworthy"
  exit "$REPORT_STATUS"
fi

exit "$PLAYWRIGHT_STATUS"
