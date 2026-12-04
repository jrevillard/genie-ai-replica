#!/usr/bin/env bash
# Run the acceptance row battery for ONE harness pass against a live venue.
#
#   run_rows.sh <pass-number>
#
# Rows: agentic chat (EN) · French streaming · governed approval/pause/resume ·
# capacity burst · corpus census. Every artifact lands in /tmp/pass<N>-*.
#
# The probe credentials are extracted from the venue's own secrets HERE —
# never inherited from the launching shell (that env dies with sessions and
# the chain stops before measuring). The probes need the Keycloak edge on
# 127.0.0.1:18080 and the backend on 127.0.0.1:13000 (port-forwards; the
# forward for a SERVICE resolves one pod, so re-arm it after any pod restart).
#
# The probes write their own report JSON; their stdout goes to a LOG file.
# Pointing the shell redirect at the report path makes two writers on one
# inode (the print + the json.dump at different offsets) and corrupts the
# report with a trailing fragment the JSON reader refuses.
#
# The rotation between harnesses is rotate_pass.sh (same directory): the
# corpus is deliberately NOT re-seeded between passes — the labels are
# minted by the dataprep, not by the agent, so the corpus stays a controlled
# constant and the pass differences are attributable to the harness.
set -uo pipefail

PASS="${1:?usage: run_rows.sh <pass-number>}"
HERE="$(cd "$(dirname "$0")" && pwd)"
SCRIPTS="$(dirname "$HERE")"
export KC_ADMIN_USER="${KC_ADMIN_USER:-admin}"
export KC_ADMIN_PASS="${KC_ADMIN_PASS:-$(kubectl -n genieai get secret keycloak-admin-credentials -o jsonpath='{.data.password}' | base64 -d)}"
export DEMO_ADMIN_PASS="${DEMO_ADMIN_PASS:-$(kubectl -n genieai get secret keycloak-convergence-credentials -o jsonpath='{.data.GENIE_ADMIN_PASSWORD}' | base64 -d)}"
if [ -z "$KC_ADMIN_PASS" ] || [ -z "$DEMO_ADMIN_PASS" ]; then
  echo "the probe credentials are missing from the cluster secrets" >&2; exit 4
fi
OUT="/tmp/pass${PASS}"
mkdir -p "$OUT"

echo "### pass $PASS — the harness actually live:"
kubectl -n genieai exec deploy/genieai-genieai-umbrella-agentservice -- printenv AGENT_RUNTIME_ID 2>/dev/null | sed 's/^/    runtime=/'
kubectl -n genieai get deploy genieai-genieai-umbrella-agentservice -o jsonpath='{.spec.template.spec.containers[0].image}' | sed 's/.*:/    image=/'

echo
echo "### row 4 — agentic chat (EN)"
python3 -Iu "$HERE/probe_agent_turn.py" "What is the RAG pipeline in this system?" "$OUT-probe-en" en > "$OUT-probe-en.log" 2>&1
python3 - "$OUT-probe-en.json" <<'PY'
import json, sys
try:
    d = json.load(open(sys.argv[1]))
except Exception:
    print("    FAILED (no report)"); raise SystemExit
print("    status=%s ttfb=%ss total=%ss frames=%s" % (d["status"], d["time_to_first_byte_s"], d["total_s"], d["frames"]))
print("    answer[:180]:", d["answer"][:180].replace("\n", " "))
PY

echo
echo "### row 5 — French streaming"
python3 -Iu "$HERE/probe_agent_turn.py" "Comment le systeme gere-t-il les documents ?" "$OUT-probe-fr" fr > "$OUT-probe-fr.log" 2>&1
python3 - "$OUT-probe-fr.json" <<'PY'
import json, sys
try:
    d = json.load(open(sys.argv[1]))
except Exception:
    print("    FAILED (no report)"); raise SystemExit
print("    status=%s ttfb=%ss total=%ss frames=%s" % (d["status"], d["time_to_first_byte_s"], d["total_s"], d["frames"]))
print("    answer[:180]:", d["answer"][:180].replace("\n", " "))
PY

echo
echo "### row 6 — governed approval / pause / resume"
python3 -Iu "$HERE/probe_agent_turn.py" "Book the first available appointment slot on 2026-12-01 for Jane Doe. Use the scheduler tools." "$OUT-probe-pause" en > "$OUT-probe-pause.log" 2>&1
python3 - "$OUT-probe-pause.sse" <<'PY'
import json, sys, re
raw = open(sys.argv[1]).read()
frames = re.findall(r'"type":"(\w+)"', raw)
print("    frames:", {f: frames.count(f) for f in sorted(set(frames))})
m = re.search(r'"pauseId":"([a-f0-9]+)"', raw)
q = re.search(r'"type":"done","queryId":"(\d+)"', raw)
print("    pauseId:", m.group(1) if m else "NONE", "| queryId:", q.group(1) if q else "NONE")
PY

echo
echo "### row 11 — capacity (a burst of 3 on a 1-slot lane)"
python3 -Iu "$HERE/probe_capacity_burst.py" 3 "What is the knowledge base?" > "$OUT-burst.json" 2>"$OUT-burst.log"
python3 - "$OUT-burst.json" <<'PY'
import json, sys
try:
    rows = json.load(open(sys.argv[1]))
except Exception:
    print("    FAILED (no report)"); raise SystemExit
for r in rows:
    print("    i=%s status=%s ttfb=%s total=%s retry_after=%s" % (r["i"], r["status"], r["ttfb_s"], r["total_s"], r.get("retry_after")))
PY

echo
echo "### the corpus census"
cd "$SCRIPTS/../deploy/demo-seed" && python3 -I -c "
import importlib.util
from collections import Counter
spec = importlib.util.spec_from_file_location('seed','genie-demo-seed.py')
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
rows = m.files_via_arango()
c = Counter((r.get('dataprep') or {}).get('status') for r in rows)
print('   ', dict(c))
" 2>&1 | tail -2
