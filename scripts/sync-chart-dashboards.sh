#!/usr/bin/env sh
# Sync the chart's vendored Grafana assets from configs/grafana/provisioning/
# — the single source, shared with the compose/Ansible path.
#
# The chart inlines the dashboards into GrafanaDashboard CRs and the alert
# rules into a GrafanaAlertRule CR, so a copy is unavoidable. A copy with
# no guard drifts silently: the compose deployment serves the source tree
# and the Kubernetes deployment serves the copy, and the two dashboards
# answer the same question differently. The same hole let the realm file
# drift before chart:lint started comparing it.
#
# Two things are checked:
#   1. the vendored copy matches the source (the dashboards are vendored
#      as .json.gz — stable-per-build gzip, checked by DECOMPRESSING,
#      since raw JSON on the rendered manifest breached the helm release
#      snapshot's 1 MiB Secret cap — issue #3051);
#   2. the template's dashboard list matches the files on disk — a copied
#      file the template does not list is never rendered, and a listed
#      file that is missing fails the RENDER (the template's `required`
#      guard turns the empty gzipJson into a render-time error naming
#      this script).
#
# Usage: scripts/sync-chart-dashboards.sh [--check]
#   (no flag)  write the copy into the chart
#   --check    verify only; exit 1 on any drift (used by CI)
set -eu

repo_root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
src="${repo_root}/configs/grafana/provisioning"
# The files live in the genieai-assets cargo chart (outside the release
# snapshot — see that chart's Chart.yaml); the dashboard LIST that must
# match them lives in the umbrella's grafana-dashboards template.
chart="${repo_root}/charts/genieai-assets"
out="${chart}/files/observability"
tmpl="${repo_root}/charts/genieai-umbrella/templates/observability/grafana-dashboards.yaml"

mode=write
[ "${1:-}" = "--check" ] && mode=check

[ -d "${src}/dashboards" ] || {
  echo "missing ${src}/dashboards — run from a full checkout" >&2
  exit 1
}

# The chart vendors the application dashboards, the observability folder
# and the alert rules. The provisioning INDEX (dashboards.yml) and the
# contact points stay in the source tree: the chart's Grafana CRs do not
# carry them.
if [ "${mode}" = "write" ]; then
  mkdir -p "${out}/dashboards/observability" "${out}/alerting"
  for pair in "dashboards" "dashboards/observability"; do
    # Prune the destination FIRST: a renamed or deleted source file
    # left its copy behind, and the copy was not a copy of anything —
    # the check then reported drift, and re-running this script
    # reproduced the identical state, so the documented remedy did not
    # fix it and the CI message named the wrong cause. The chart
    # carries .json.gz only since #3051: plain-.json copies (the old
    # vendoring layout) are always pruned.
    for stale in "${out}/${pair}"/*.json; do
      [ -f "$stale" ] || continue
      rm -f "$stale"
      echo "pruned stale $(basename "$stale") (the chart carries .json.gz only)"
    done
    for stale in "${out}/${pair}"/*.json.gz; do
      [ -f "$stale" ] || continue
      if [ ! -f "${src}/${pair}/$(basename "$stale" .gz)" ]; then
        rm -f "$stale"
        echo "pruned stale $(basename "$stale")"
      fi
    done
    # -n zeroes the header name and timestamp: re-running on the same
    # host produces the same bytes (the same convention
    # regen-keycloak-theme.sh uses for the theme tarball). Deflate
    # output still differs across zlib builds — compare_gz DECOMPRESSES,
    # so drift in the compressed bytes is harmless.
    for f in "${src}/${pair}"/*.json; do
      [ -f "$f" ] || continue
      gzip -9n -c "$f" > "${out}/${pair}/$(basename "$f").gz"
    done
  done
  cp "${src}/alerting/alert-rules.yml" "${out}/alerting/alert-rules.yml"
  echo "synced ${src} -> ${out}"
  echo "commit it alongside any configs/grafana/provisioning change."
  exit 0
fi

# --- check mode -------------------------------------------------------
rc=0

compare_gz() {
  # $1 = source dir, $2 = destination dir. The chart carries
  # <name>.json.gz copies; they are checked by DECOMPRESSING — the gzip
  # bytes themselves are never compared, they differ across gzip builds.
  for f in "${src}/$1"/*.json; do
    [ -f "$f" ] || continue
    base=$(basename "$f")
    gz="${out}/$2/${base}.gz"
    if [ ! -f "$gz" ]; then
      echo "DRIFT: $gz is missing (source $f)" >&2
      rc=1
      continue
    fi
    # Decompress with the STREAM validated, not just the content: gzip
    # CLIs disagree on trailing garbage (GNU warns and exits 2, busybox
    # — the chart:lint image's gzip — ignores it silently and exits 0,
    # so a pipeline or status capture over the CLI misses it exactly
    # where CI runs) and the vendored copy renders into spec.gzipJson
    # verbatim — the operator's Gunzip fails on garbage at reconcile.
    # python3's zlib reports the unused tail and the stream end
    # explicitly, identically on every flavor.
    tmp="${TMPDIR:-/tmp}/sync-dash.$$"
    if ! gunzip_verify "$gz" "$tmp"; then
      rc=1
    elif ! diff -q "$f" "$tmp" >/dev/null 2>&1; then
      echo "DRIFT: $gz does not decompress to $f" >&2
      rc=1
    fi
    rm -f "$tmp"
  done
  for gz in "${out}/$2"/*.json.gz; do
    [ -f "$gz" ] || continue
    base=$(basename "$gz" .gz)
    if [ ! -f "${src}/$1/${base}" ]; then
      echo "DRIFT: $gz has no source in ${src}/$1" >&2
      rc=1
    fi
  done
  # The chart carries .json.gz only since #3051: a plain-.json copy in
  # the vendored dirs is stale by definition, whatever its source says.
  for stale in "${out}/$2"/*.json; do
    [ -f "$stale" ] || continue
    echo "DRIFT: $(basename "$stale") is a plain-.json copy (the chart carries .json.gz only) — run 'make chart-dashboards'" >&2
    rc=1
  done
}

# Decompress one vendored .json.gz, validating the whole gzip STREAM:
# fails on trailing garbage (unused bytes after the stream end) and on
# truncation (no proper stream end), which gzip CLIs disagree about.
# $1 = the .gz, $2 = the output path. A failure prints the reason to
# stderr and exits nonzero.
gunzip_verify() {
  python3 - "$1" "$2" <<'PY'
import sys, zlib
src, dst = sys.argv[1], sys.argv[2]
d = zlib.decompressobj(31)
try:
    out = d.decompress(open(src, "rb").read()) + d.flush()
except zlib.error as exc:
    sys.exit(f"{src}: corrupt gzip stream: {exc}")
if d.unused_data:
    sys.exit(f"{src}: trailing garbage after the gzip stream "
             f"({len(d.unused_data)} bytes)")
if not d.eof:
    sys.exit(f"{src}: truncated gzip stream")
open(dst, "wb").write(out)
PY
}

compare_gz dashboards dashboards
compare_gz dashboards/observability dashboards/observability

# The chart vendors the alert rules only — the contact points and the
# notification policies are not part of the CR set.
if ! diff -q "${src}/alerting/alert-rules.yml" "${out}/alerting/alert-rules.yml" >/dev/null 2>&1; then
  echo "DRIFT: ${out}/alerting/alert-rules.yml differs from ${src}/alerting/alert-rules.yml" >&2
  rc=1
fi

# The template's list must match the files on disk.
python3 - "$tmpl" "$out" <<'PY' || rc=1
import os
import re
import sys

tmpl, out = sys.argv[1], sys.argv[2]
text = open(tmpl).read()

def group(var):
    m = re.search(r"\$%s := list(.*?)\)\s*-}}" % var, text, re.S)
    if not m:
        raise SystemExit("could not find $%s in %s" % (var, tmpl))
    return set(re.findall(r'"file"\s+"([^"]+)"', m.group(1)))

general = group("dashboardsGeneral")
observability = group("dashboardsObservability")

on_disk_general = {
    f[:-3] for f in os.listdir(os.path.join(out, "dashboards"))
    if f.endswith(".json.gz")
}
on_disk_observability = {
    f[:-3] for f in os.listdir(os.path.join(out, "dashboards", "observability"))
    if f.endswith(".json.gz")
}

problems = []
if general != on_disk_general:
    problems.append(
        "General list vs files/observability/dashboards: template-only %s, files-only %s"
        % (sorted(general - on_disk_general), sorted(on_disk_general - general)))
if observability != on_disk_observability:
    problems.append(
        "Observability list vs files/observability/dashboards/observability: "
        "template-only %s, files-only %s"
        % (sorted(observability - on_disk_observability),
           sorted(on_disk_observability - observability)))
if general & observability:
    problems.append("a dashboard is listed in both groups: %s"
                    % sorted(general & observability))

for p in problems:
    print("DRIFT: %s" % p)
sys.exit(1 if problems else 0)
PY

if [ "${rc}" = "0" ]; then
  echo "chart dashboards and alert rules match configs/grafana/provisioning"
fi
exit "${rc}"
