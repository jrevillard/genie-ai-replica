#!/usr/bin/env bash
# check-galaxy-trigger-shapes.sh — regression gate for the docs:validate
# collection-install policy (#3270, #3429).
#
# During the galaxy.ansible.com supply-chain incident (#3429), the git-pinned
# offline manifest (deploy/ansible/requirements-git.yml with --offline --force)
# is the DEFAULT and ONLY install path in docs:validate — CI must never contact
# galaxy.ansible.com unless ANSIBLE_GALAXY_SOURCE=galaxy is explicitly set
# after the incident is cleared.
#
# This gate verifies BOTH halves of that contract directly from .gitlab-ci.yml:
# 1. Default offline posture (#3429):
#    - Unset, empty, or "git" ANSIBLE_GALAXY_SOURCE runs ONLY
#      `ansible-galaxy collection install --offline --force -r deploy/ansible/requirements-git.yml`
#      (bounded by timeout 900) and never touches requirements.yml or galaxy.
#    - A failure in the git-pinned install fails the job loudly (no fallback).
#    - Any unrecognized ANSIBLE_GALAXY_SOURCE value fails loudly without
#      calling ansible-galaxy.
#    - Neither global variables nor docs:validate sets ANSIBLE_GALAXY_SOURCE
#      to "galaxy".
# 2. Re-enabled online branch (#3270, ANSIBLE_GALAXY_SOURCE=galaxy):
#    - The online install carries `timeout 900` and routes exit 124 plus the
#      extracted endpoint-failure regex pattern into a single fallback_install
#      function (`--offline --force -r deploy/ansible/requirements-git.yml`).
#    - Every endpoint-failure shape ansible-core 2.19.15 raises MUST match the
#      pattern, and every loud shape (Downloading URL line, artifact 404/429,
#      sha256 mismatch, missing collection) MUST NOT match.
#    - The ansible-core pin stays a single literal across docs:validate and its
#      verify:ansible-collection-gate twin.
#
# Everything is READ from .gitlab-ci.yml (never copied) and exercised
# behaviorally with a stubbed ansible-galaxy binary so a restructured job fails
# this gate loudly rather than silently.

set -euo pipefail
cd "$(dirname "$0")/../.." # repo root

CIFILE=.gitlab-ci.yml

fail() { echo "FAIL: $*" >&2; exit 1; }

# --- extract the docs:validate install block from .gitlab-ci.yml ------------

INSTALL_BLOCK=$(awk '
  /^docs:validate:/ { in_job = 1; next }
  in_job && /^[^ #]/ { exit }
  in_job && /^    - \|$/ { in_block = 1; next }
  in_block && !/^      / { exit }
  in_block { sub(/^      /, ""); print }
' "$CIFILE")

[ -n "$INSTALL_BLOCK" ] ||
  fail "could not extract the docs:validate install block from $CIFILE - the job moved or changed shape, so this gate can no longer read its contract"

# --- default offline posture and explicit switch (#3429) --------------------

printf '%s\n' "$INSTALL_BLOCK" | grep -qxF 'if [ "${ANSIBLE_GALAXY_SOURCE:-git}" = "git" ]; then' ||
  fail "docs:validate install block does not default ANSIBLE_GALAXY_SOURCE to 'git' (#3429)"

GIT_BRANCH=$(printf '%s\n' "$INSTALL_BLOCK" | awk '
  $0 == "if [ \"${ANSIBLE_GALAXY_SOURCE:-git}\" = \"git\" ]; then" { in_git = 1; next }
  in_git && /^(elif([[:space:]]|$)|else([[:space:]]|$)|fi([[:space:]]|$))/ { exit }
  in_git { print }
')

[ -n "$GIT_BRANCH" ] ||
  fail "could not isolate the default git branch in $CIFILE"

printf '%s\n' "$GIT_BRANCH" | grep -qxF '  timeout 900 ansible-galaxy collection install --offline --force -r deploy/ansible/requirements-git.yml || exit $?' ||
  fail "the default git branch in $CIFILE does not run 'timeout 900 ansible-galaxy collection install --offline --force -r deploy/ansible/requirements-git.yml || exit \$?'"

if printf '%s\n' "$GIT_BRANCH" | grep -v '^[[:space:]]*#' | grep -qE 'requirements\.yml|fallback_install'; then
  fail "the default git branch in $CIFILE references requirements.yml or fallback_install - during the galaxy incident (#3429), the git-pinned offline manifest must be the ONLY install path"
fi

# Guard against re-enabling galaxy by default in .gitlab-ci.yml variables
# (either global or on docs:validate itself).
GLOBAL_VARS=$(awk '
  /^variables:/ { in_vars = 1; next }
  in_vars && /^[^ #]/ { exit }
  in_vars { print }
' "$CIFILE")
if printf '%s\n' "$GLOBAL_VARS" | grep -v '^[[:space:]]*#' | grep -qE 'ANSIBLE_GALAXY_SOURCE'; then
  fail "global variables in $CIFILE sets ANSIBLE_GALAXY_SOURCE - the default must remain the offline git-pinned manifest until the incident is cleared"
fi

DOCS_VALIDATE_JOB=$(awk '
  /^docs:validate:/ { in_job = 1; next }
  in_job && /^[^ #]/ { exit }
  in_job { print }
' "$CIFILE")
if printf '%s\n' "$DOCS_VALIDATE_JOB" | grep -v '^[[:space:]]*#' | grep -qE '^\s+ANSIBLE_GALAXY_SOURCE:'; then
  fail "docs:validate in $CIFILE sets ANSIBLE_GALAXY_SOURCE in job variables - the default must remain the offline git-pinned manifest until the incident is cleared"
fi

# --- the pattern, read from the online branch of the install block ----------

PATTERN=$(printf '%s\n' "$INSTALL_BLOCK" | sed -n 's|^[[:space:]]*elif grep -qE "\(.*\)" /tmp/collection-install\.log; then$|\1|p')
[ -n "$PATTERN" ] ||
  fail "could not extract the galaxy trigger pattern from $CIFILE - the online branch moved or changed shape, so this gate can no longer read its contract"

# --- the online install is bounded, and the bound is routed -----------------

# A hanging endpoint (SYN-ACK, no data) raises NOTHING to match: the
# online attempt has a time bound and its exit status (124) routes
# into the fallback branch, the way an erroring endpoint does (#3270).
printf '%s\n' "$INSTALL_BLOCK" | grep -q 'timeout 900 ansible-galaxy collection install -r deploy/ansible/requirements.yml' ||
  fail "the online galaxy install in $CIFILE carries no 'timeout 900' bound - a hanging galaxy endpoint raises nothing to match and the job would die at the project timeout with no fallback installed"
printf '%s\n' "$INSTALL_BLOCK" | grep -qF '[ "$RC" -eq 124 ]' ||
  fail "the timeout exit status (124) is not routed into the fallback branch in $CIFILE - a hung endpoint would fail the job instead of engaging the fallback"

# --- the twin's controller pin matches the gate's ---------------------------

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

# Inside fallback_install(), the fallback install body exists ONCE: both
# failure branches (RC-124 and endpoint shapes) call the same function, so a
# flag edit cannot land in one branch and miss the other.
FALLBACK_FN=$(printf '%s\n' "$INSTALL_BLOCK" | awk '
  /^[[:space:]]*fallback_install\(\) \{$/ { in_fn = 1 }
  in_fn { print }
  in_fn && /^[[:space:]]*\}$/ { exit }
')
[ -n "$FALLBACK_FN" ] ||
  fail "fallback_install() function not found in the online galaxy branch of $CIFILE"
[ "$(printf '%s\n' "$FALLBACK_FN" | grep -c -- '--offline --force -r deploy/ansible/requirements-git.yml')" -eq 1 ] ||
  fail "fallback_install() in $CIFILE must carry '--offline --force -r deploy/ansible/requirements-git.yml' exactly once"

# --- behavioral execution of the extracted install block --------------------

TMPDIR=$(mktemp -d)

# Rewrite only the two /tmp paths in the sandbox copy so running this gate
# never collides with or leaves artifacts in the host's /tmp.
printf '%s\n' "$INSTALL_BLOCK" | grep -q '/tmp/collection-install.log' ||
  fail "install block no longer writes /tmp/collection-install.log"
printf '%s\n' "$INSTALL_BLOCK" | grep -q '/tmp/collections-manifest' ||
  fail "install block no longer writes /tmp/collections-manifest"

RAW_BLOCK="$TMPDIR/install-block.raw.sh"
printf '%s\n' "$INSTALL_BLOCK" > "$RAW_BLOCK"

STUB_BIN="$TMPDIR/bin"
mkdir -p "$STUB_BIN"

cat > "$STUB_BIN/timeout" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
if [ "${1:-}" = "900" ]; then
  shift
  printf '%s\n' "$*" >> "$STUB_TIMEOUT_CALLS"
  if [ "${STUB_TIMEOUT:-0}" = "1" ]; then
    if [ "$*" = "ansible-galaxy collection install -r deploy/ansible/requirements.yml" ] ||
       [ "$*" = "ansible-galaxy collection install --offline --force -r deploy/ansible/requirements-git.yml" ]; then
      if [ ! -f "$STUB_TIMEOUT_FIRED" ]; then
        : > "$STUB_TIMEOUT_FIRED"
        exit 124
      fi
    fi
  fi
fi
exec "$@"
EOF
chmod +x "$STUB_BIN/timeout"

cat > "$STUB_BIN/ansible-galaxy" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >> "$STUB_CALLS"
if [ "$*" = "collection install --offline --force -r deploy/ansible/requirements-git.yml" ]; then
  if [ "${STUB_GIT_RC:-0}" -ne 0 ]; then
    echo "${STUB_GIT_ERR:-simulated git install failure}" >&2
    exit "$STUB_GIT_RC"
  fi
  echo "OK git-pinned offline install"
  exit 0
fi
if [ "$*" = "collection install -r deploy/ansible/requirements.yml" ]; then
  if [ -n "${STUB_GALAXY_ERR:-}" ]; then
    printf '%s\n' "$STUB_GALAXY_ERR" >&2
  fi
  exit "${STUB_GALAXY_RC:-0}"
fi
echo "unexpected ansible-galaxy invocation: $*" >&2
exit 99
EOF
chmod +x "$STUB_BIN/ansible-galaxy"

CASE_DIR=""
CASE_RC=0

run_install_block() {
  local mode="$1"
  local source_val="$2"
  local git_rc="$3"
  local git_err="$4"
  local stub_timeout="$5"
  local galaxy_rc="$6"
  local galaxy_err="$7"

  CASE_DIR=$(mktemp -d "$TMPDIR/case.XXXXXX")
  : > "$CASE_DIR/calls"
  : > "$CASE_DIR/timeout-calls"
  CASE_RC=0
  local sandbox_block="$CASE_DIR/install-block.sh"
  sed \
    -e "s|/tmp/collection-install.log|$CASE_DIR/collection-install.log|g" \
    -e "s|/tmp/collections-manifest|$CASE_DIR/collections-manifest|g" \
    "$RAW_BLOCK" > "$sandbox_block"
  case "$mode" in
    unset)
      (
        unset ANSIBLE_GALAXY_SOURCE
        export PATH="$STUB_BIN:$PATH"
        export STUB_CALLS="$CASE_DIR/calls"
        export STUB_TIMEOUT_CALLS="$CASE_DIR/timeout-calls"
        export STUB_TIMEOUT_FIRED="$CASE_DIR/timeout-fired"
        export STUB_GIT_RC="$git_rc"
        export STUB_GIT_ERR="$git_err"
        export STUB_TIMEOUT="$stub_timeout"
        export STUB_GALAXY_RC="$galaxy_rc"
        export STUB_GALAXY_ERR="$galaxy_err"
        bash "$sandbox_block"
      ) > "$CASE_DIR/stdout" 2> "$CASE_DIR/stderr" || CASE_RC=$?
      ;;
    set)
      (
        export PATH="$STUB_BIN:$PATH"
        export ANSIBLE_GALAXY_SOURCE="$source_val"
        export STUB_CALLS="$CASE_DIR/calls"
        export STUB_TIMEOUT_CALLS="$CASE_DIR/timeout-calls"
        export STUB_TIMEOUT_FIRED="$CASE_DIR/timeout-fired"
        export STUB_GIT_RC="$git_rc"
        export STUB_GIT_ERR="$git_err"
        export STUB_TIMEOUT="$stub_timeout"
        export STUB_GALAXY_RC="$galaxy_rc"
        export STUB_GALAXY_ERR="$galaxy_err"
        bash "$sandbox_block"
      ) > "$CASE_DIR/stdout" 2> "$CASE_DIR/stderr" || CASE_RC=$?
      ;;
    *)
      fail "internal test harness error: unknown mode $mode"
      ;;
  esac
}

assert_manifest() {
  local expected="$1"
  local context="$2"
  [ -f "$CASE_DIR/collections-manifest" ] ||
    fail "$context: collections-manifest was not written"
  [ "$(cat "$CASE_DIR/collections-manifest")" = "$expected" ] ||
    fail "$context: expected manifest '$expected', got '$(cat "$CASE_DIR/collections-manifest")'"
}

# 1. Default (unset ANSIBLE_GALAXY_SOURCE) runs ONLY offline git-pinned manifest.
run_install_block unset "" 0 "" 0 0 ""
[ "$CASE_RC" -eq 0 ] ||
  fail "default install (unset ANSIBLE_GALAXY_SOURCE) unexpectedly failed: $(cat "$CASE_DIR/stderr")"
[ "$(cat "$CASE_DIR/calls")" = "collection install --offline --force -r deploy/ansible/requirements-git.yml" ] ||
  fail "default install (unset) made unexpected ansible-galaxy calls: $(cat "$CASE_DIR/calls")"
assert_manifest "deploy/ansible/requirements-git.yml" "default unset"

# 2. Empty ANSIBLE_GALAXY_SOURCE="" also runs ONLY offline git-pinned manifest.
run_install_block set "" 0 "" 0 0 ""
[ "$CASE_RC" -eq 0 ] ||
  fail "default install (empty ANSIBLE_GALAXY_SOURCE) unexpectedly failed: $(cat "$CASE_DIR/stderr")"
[ "$(cat "$CASE_DIR/calls")" = "collection install --offline --force -r deploy/ansible/requirements-git.yml" ] ||
  fail "default install (empty) made unexpected ansible-galaxy calls: $(cat "$CASE_DIR/calls")"
assert_manifest "deploy/ansible/requirements-git.yml" "default empty"

# 3. Explicit ANSIBLE_GALAXY_SOURCE=git runs ONLY offline git-pinned manifest.
run_install_block set "git" 0 "" 0 0 ""
[ "$CASE_RC" -eq 0 ] ||
  fail "explicit ANSIBLE_GALAXY_SOURCE=git unexpectedly failed: $(cat "$CASE_DIR/stderr")"
[ "$(cat "$CASE_DIR/calls")" = "collection install --offline --force -r deploy/ansible/requirements-git.yml" ] ||
  fail "explicit git mode made unexpected ansible-galaxy calls: $(cat "$CASE_DIR/calls")"
assert_manifest "deploy/ansible/requirements-git.yml" "explicit git"

# 4. Git-pinned failure stays loud (no online fallback).
run_install_block set "git" 1 "fatal: repository not found" 0 0 ""
[ "$CASE_RC" -ne 0 ] ||
  fail "git-pinned install failure did not fail the job loudly"
[ "$(wc -l < "$CASE_DIR/calls")" -eq 1 ] ||
  fail "git-pinned install failure triggered a second ansible-galaxy call: $(cat "$CASE_DIR/calls")"
grep -q "requirements.yml" "$CASE_DIR/calls" &&
  fail "git-pinned install failure fell back to galaxy requirements.yml"

# 5. Git-pinned timeout stays loud (no online fallback).
run_install_block set "git" 0 "" 1 0 ""
[ "$CASE_RC" -ne 0 ] ||
  fail "git-pinned install timeout (exit 124) did not fail the job loudly"
[ ! -s "$CASE_DIR/calls" ] ||
  fail "git-pinned install timeout made unexpected ansible-galaxy calls: $(cat "$CASE_DIR/calls")"

# 6. Re-enabled online branch: galaxy succeeds.
run_install_block set "galaxy" 0 "" 0 0 ""
[ "$CASE_RC" -eq 0 ] ||
  fail "ANSIBLE_GALAXY_SOURCE=galaxy success path unexpectedly failed: $(cat "$CASE_DIR/stderr")"
[ "$(cat "$CASE_DIR/calls")" = "collection install -r deploy/ansible/requirements.yml" ] ||
  fail "galaxy success path made unexpected ansible-galaxy calls: $(cat "$CASE_DIR/calls")"
assert_manifest "deploy/ansible/requirements.yml" "galaxy success"

# 7. Re-enabled online branch: galaxy timeout (exit 124) engages fallback.
run_install_block set "galaxy" 0 "" 1 0 ""
[ "$CASE_RC" -eq 0 ] ||
  fail "ANSIBLE_GALAXY_SOURCE=galaxy timeout fallback unexpectedly failed: $(cat "$CASE_DIR/stderr")"
[ "$(cat "$CASE_DIR/timeout-calls")" = "ansible-galaxy collection install -r deploy/ansible/requirements.yml" ] ||
  fail "galaxy timeout fallback made unexpected timeout calls: $(cat "$CASE_DIR/timeout-calls")"
[ "$(cat "$CASE_DIR/calls")" = "collection install --offline --force -r deploy/ansible/requirements-git.yml" ] ||
  fail "galaxy timeout fallback made unexpected ansible-galaxy calls: $(cat "$CASE_DIR/calls")"
assert_manifest "deploy/ansible/requirements-git.yml" "galaxy timeout fallback"

# 8. Re-enabled online branch: galaxy 503 engages fallback.
run_install_block set "galaxy" 0 "" 0 1 \
  "ERROR! Error when finding available api versions from galaxy (#603 galaxy.ansible.com/api) (HTTP Code: 503, Message: Service Unavailable Code: Unknown)"
[ "$CASE_RC" -eq 0 ] ||
  fail "ANSIBLE_GALAXY_SOURCE=galaxy 503 fallback unexpectedly failed: $(cat "$CASE_DIR/stderr")"
[ "$(cat "$CASE_DIR/calls")" = "$(printf 'collection install -r deploy/ansible/requirements.yml\ncollection install --offline --force -r deploy/ansible/requirements-git.yml')" ] ||
  fail "galaxy 503 fallback made unexpected ansible-galaxy calls: $(cat "$CASE_DIR/calls")"
assert_manifest "deploy/ansible/requirements-git.yml" "galaxy 503 fallback"

# 9. Re-enabled online branch: loud failure (sha256 mismatch) fails without fallback.
run_install_block set "galaxy" 0 "" 0 1 \
  "ERROR! Failed to download collection tar from 'default' due to the following unforeseen error: Mismatch artifact hash with downloaded file"
[ "$CASE_RC" -ne 0 ] ||
  fail "ANSIBLE_GALAXY_SOURCE=galaxy sha256 mismatch was swallowed instead of failing loudly"
[ "$(cat "$CASE_DIR/calls")" = "collection install -r deploy/ansible/requirements.yml" ] ||
  fail "galaxy sha256 mismatch unexpectedly triggered fallback: $(cat "$CASE_DIR/calls")"

# 10. Invalid ANSIBLE_GALAXY_SOURCE fails loudly without calling ansible-galaxy.
run_install_block set "galxy" 0 "" 0 0 ""
[ "$CASE_RC" -ne 0 ] ||
  fail "invalid ANSIBLE_GALAXY_SOURCE='galxy' did not fail loudly"
[ ! -s "$CASE_DIR/calls" ] ||
  fail "invalid ANSIBLE_GALAXY_SOURCE still invoked ansible-galaxy: $(cat "$CASE_DIR/calls")"
grep -q "ANSIBLE_GALAXY_SOURCE" "$CASE_DIR/stderr" ||
  fail "invalid ANSIBLE_GALAXY_SOURCE error message does not name the variable: $(cat "$CASE_DIR/stderr")"

# --- the fixture set --------------------------------------------------------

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

echo "OK: default docs:validate install uses deploy/ansible/requirements-git.yml with --offline --force only (never contacts galaxy.ansible.com) and fails loudly on error/timeout;"
echo "OK: ANSIBLE_GALAXY_SOURCE defaults to git (unset/empty/git), rejects unknown values loudly without invoking ansible-galaxy, and neither global nor job variables flip it to galaxy;"
echo "OK: re-enabled ANSIBLE_GALAXY_SOURCE=galaxy path runs timeout-bounded requirements.yml, falls back via fallback_install on timeout/endpoint errors, and fails loudly on sha256 mismatch;"
echo "OK: ${#MUST_MATCH[@]} endpoint-failure shapes match the trigger and ${#MUST_NOT_MATCH[@]} loud shapes stay loud;"
echo "OK: the pattern and install block are read from .gitlab-ci.yml (a restructured job fails this gate loudly, not silently);"
echo "OK: the ansible-core pin is one literal across docs:validate and its verify twin, and it is the version the fixtures were derived from;"
echo "OK: fallback_install() carries '--offline --force -r deploy/ansible/requirements-git.yml' exactly once."
