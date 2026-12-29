#!/usr/bin/env bash
# check-galaxy-trigger-shapes.sh — regression gate for the docs:validate
# galaxy-failure trigger (#3270).
#
# The trigger decides when the canonical collection install falls back to
# the git-pinned manifest by matching the MESSAGE SHAPES ansible-core
# raises for the galaxy endpoint. It is the one place in the job where a
# widened pattern turns a failure into a silent pass: an earlier version
# matched the bare hostname galaxy.ansible.com, and ansible-core prints
# the download URL on its routine "Downloading <url> to ..." progress
# line — so a corrupted artifact or a sha256 mismatch turned the job
# green instead of failing it. A hash mismatch means galaxy served bytes
# that do not match its own published digest: a corruption or tamper
# signal, the opposite of an outage.
#
# This gate pins the pattern↔shape contract both ways: every endpoint
# failure shape ansible-core 2.19.15 raises MUST match (a partial outage
# must engage the fallback), and every shape that must stay loud MUST
# NOT match (a corrupted artifact, a missing collection, an artifact 404
# or 429 fail the job instead of being masked). The fixture lines are the
# REAL renderings: the endpoint contexts come from ansible/galaxy/api.py,
# the artifact branches from ansible/galaxy/collection/concrete_artifact_manager.py
# (`except URLError` renders `Failed to download collection tar from
# '<api>': <err>`, `except Exception` renders `... due to the following
# unforeseen error: <err>` — the transport errs there are TimeoutError
# (`timed out`), http.client.IncompleteRead (`N bytes read, M more
# expected`), ConnectionResetError (`[Errno 104] Connection reset by
# peer`) and BrokenPipeError (`[Errno 32] Broken pipe`); the SAME branch
# renders the sha256 mismatch, which is why the guard names the
# TRANSPORT, not the branch).
#
# The pattern is READ from the job, never copied: a copy would drift
# exactly the way the original defect did, protecting a stale contract.

set -euo pipefail
cd "$(dirname "$0")/../.." # repo root

CIFILE=.gitlab-ci.yml

fail() { echo "FAIL: $*" >&2; exit 1; }

# --- the pattern, read from the job -----------------------------------------

PATTERN=$(sed -n 's|^.*elif grep -qE "\(.*\)" /tmp/collection-install\.log; then$|\1|p' "$CIFILE")
[ -n "$PATTERN" ] ||
  fail "could not extract the galaxy trigger pattern from $CIFILE - the docs:validate install block moved or changed shape, so this gate can no longer read its contract"

# --- the canonical install is bounded, and the bound is routed --------------

# A hanging endpoint (SYN-ACK, no data) raises NOTHING to match: the
# canonical attempt has a time bound and its exit status (124) routes
# into the fallback branch, the way an erroring endpoint does (#3270).
grep -q 'timeout 900 ansible-galaxy collection install -r deploy/ansible/requirements.yml' "$CIFILE" ||
  fail "the canonical install in $CIFILE carries no 'timeout 900' bound - a hanging galaxy endpoint raises nothing to match and the job would die at the project timeout with no fallback installed"
grep -q '\[ "$RC" -eq 124 \]' "$CIFILE" ||
  fail "the timeout exit status (124) is not routed into the fallback branch in $CIFILE - a hung endpoint would fail the job instead of engaging the fallback"

# --- the twin's controller pin matches the gate's ----------------------------

# docs:validate and its verify lane each carry the pinned controller as a
# literal; the pytest twin validates the collection floors against a
# controller docs:validate never runs the day one literal moves alone
# (a floor the twin's controller satisfies but the job's does not — or
# the reverse — would desync the two verdicts). The pin must be ONE
# literal across the file.
PINS=$(grep -o 'ansible-core==[0-9.]*' "$CIFILE" | sort -u || true)
[ -n "$PINS" ] ||
  fail "no ansible-core pin literal found in $CIFILE - the controller pin vanished (docs:validate and its verify twin both carry one)"
[ "$(printf '%s\n' "$PINS" | grep -c .)" -eq 1 ] ||
  fail "the ansible-core pin is carried as more than one distinct literal in $CIFILE ($(printf '%s' "$PINS" | tr '\n' ' ')) - docs:validate and its verify twin must not drift"

# The fixtures below are ansible-core 2.19.15's renderings, read from the
# pinned controller's own source (galaxy/api.py,
# galaxy/collection/concrete_artifact_manager.py, galaxy_api_proxy.py). A
# controller bump changes what ansible-core actually prints, so the bump
# must pass through here and re-derive the fixture set — the tripwire
# keeps the fixtures from validating a stale contract.
grep -q 'ansible-core==2.19.15' "$CIFILE" ||
  fail "the fixtures this gate pins were derived from ansible-core 2.19.15, but $CIFILE carries a different pin ($(printf '%s' "$PINS" | tr '\n' ' ')) - re-derive the MUST_MATCH/MUST_NOT_MATCH fixtures from the new controller's source, then update this tripwire"

# The fallback install body exists ONCE (both failure branches call the
# same function): a flag edit cannot land in one branch and miss the other.
[ "$(grep -c -- '--offline --force -r deploy/ansible/requirements-git.yml' "$CIFILE")" -eq 1 ] ||
  fail "the fallback install body is carried more than once in $CIFILE - the RC-124 branch and the endpoint-shape branch must call the same fallback_install function, or the two copies drift"

# --- the fixture set ---------------------------------------------------------

MUST_MATCH=(
  # the api-versions endpoint answering an error (galaxy/api.py)
  "ERROR! Error when finding available api versions from galaxy (#603 galaxy.ansible.com/api) (HTTP Code: 503, Message: Service Unavailable Code: Unknown)"
  # the collection-info endpoint answering 429 (galaxy/api.py)
  "ERROR! Error when getting the collection info for community.general from galaxy (#603 galaxy.ansible.com/api) (HTTP Code: 429, Message: Too Many Requests Code: Unknown)"
  # the collection-versions endpoint answering 502 (galaxy/api.py)
  "ERROR! Error when getting available collection versions for community.general from galaxy (#603 galaxy.ansible.com/api) (HTTP Code: 502, Message: Bad Gateway Code: Unknown)"
  # the version-metadata endpoint answering an error (galaxy/api.py)
  "ERROR! Error when getting collection version metadata for community.general:14.1.0 from galaxy (#603 galaxy.ansible.com/api) (HTTP Code: 503, Message: Service Unavailable Code: Unknown)"
  # a call Galaxy cannot complete (galaxy/api.py _call_galaxy)
  "ERROR! Unknown error when attempting to call Galaxy at 'https://galaxy.ansible.com/api/v3/plugin/ansible/content/pulp/collections/index/'."
  # a response that is not JSON (galaxy/api.py _call_galaxy)
  "ERROR! Failed to parse Galaxy response from 'https://galaxy.ansible.com/api/v3/' as JSON: <html><body>503 Service Unavailable</body></html>"
  # a server skipped after an unexpected error (galaxy_api_proxy.py)
  "[WARNING]: Skipping Galaxy server https://galaxy.ansible.com/. Got an unexpected error when getting available versions of collection 'community.general': timed out"
  # the artifact download failing at the connection layer (URLError branch)
  "ERROR! Failed to download collection tar from 'default': urlopen error [Errno -3] Temporary failure in name resolution"
  # the artifact download failing with an HTTP 5xx (URLError branch)
  "ERROR! Failed to download collection tar from 'default': HTTP Error 503: Service Unavailable"
  # the artifact BODY TRANSFER timing out (the except Exception branch:
  # a read timeout raised outside urllib's error wrapping)
  "ERROR! Failed to download collection tar from 'default' due to the following unforeseen error: timed out"
  # the artifact transfer truncated (http.client.IncompleteRead)
  "ERROR! Failed to download collection tar from 'default' due to the following unforeseen error: 0 bytes read, 1024 more expected"
  # the connection reset mid-transfer (ConnectionResetError)
  "ERROR! Failed to download collection tar from 'default' due to the following unforeseen error: [Errno 104] Connection reset by peer"
  # the connection broken mid-transfer (BrokenPipeError)
  "ERROR! Failed to download collection tar from 'default' due to the following unforeseen error: [Errno 32] Broken pipe"
)

MUST_NOT_MATCH=(
  # the routine progress line that carries the download URL: the original
  # defect matched the bare hostname and turned a corruption green
  "Downloading https://galaxy.ansible.com/download/community-general-14.1.0.tar.gz to /tmp/tmpabc123/community-general-14.1.0-abcdef"
  # the benign first line of every install
  "Starting galaxy collection install process"
  # an artifact 404 is NOT an outage: the trigger names the 5xx codes
  "ERROR! Failed to download collection tar from 'default': HTTP Error 404: Not Found"
  # an artifact 429 is NOT an outage either
  "ERROR! Failed to download collection tar from 'default': HTTP Error 429: Too Many Requests"
  # the sha256 mismatch renders in the SAME branch as the transport
  # failures: galaxy served bytes that do not match its own published
  # digest is a corruption/tamper signal, the opposite of an outage
  "ERROR! Failed to download collection tar from 'default' due to the following unforeseen error: Mismatch artifact hash with downloaded file"
  # a collection galaxy does not carry fails naming no server: a broken
  # canonical manifest must fail the job, not be masked
  "ERROR! Failed to resolve the requested dependencies map. Could not satisfy the following requirements: - community.doesnotexist: direct request"
)

for line in "${MUST_MATCH[@]}"; do
  printf '%s\n' "$line" | grep -qE "$PATTERN" ||
    fail "endpoint-failure shape does NOT match the trigger (a partial outage would fail the job instead of falling back): $line"
done
for line in "${MUST_NOT_MATCH[@]}"; do
  if printf '%s\n' "$line" | grep -qE "$PATTERN"; then
    fail "loud shape MATCHES the trigger (a failure would be swallowed into a green job): $line"
  fi
done

echo "OK: ${#MUST_MATCH[@]} endpoint-failure shapes match the trigger and ${#MUST_NOT_MATCH[@]} loud shapes stay loud;"
echo "OK: the pattern is read from .gitlab-ci.yml (a restructured job fails this gate loudly, not silently);"
echo "OK: the canonical install is bounded by 'timeout 900' and its exit 124 routes into the fallback branch;"
echo "OK: the ansible-core pin is one literal across docs:validate and its verify twin, and it is the version the fixtures were derived from;"
echo "OK: the fallback install body exists once (the two failure branches call the same function)."
