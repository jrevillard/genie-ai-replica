#!/usr/bin/env bash
# check-flag-gates.sh — the coercion gate for the deployment's profile/flag
# gates. The playbook and the .env template compare their flags against a
# STRING literal ("0"/"1"), so an operator who writes the value UNQUOTED in
# group_vars (agent_enabled: 1) hands the gate an INTEGER — and Jinja does
# not coerce an int to a string for equality (`1 == '1'` is False). The gate
# then takes the wrong branch SILENTLY: the agent profile is dropped (the
# deployment runs green and serves no agent tier), the observability profile
# with it, the opea/legacy-query profiles come ON when they should be off,
# and the agent's unservable-search-mode refusal never fires.
#
# This script closes that class the way check-command-render.sh closes the
# #1227 class: it EXTRACTS the gate expressions from deploy.yml and env.j2
# (never copies them — a copy would drift exactly the way the original bug
# did), renders them through a real ansible run, and asserts that a quoted
# value and an unquoted value gate IDENTICALLY. It also renders the
# compose-profile list and runs the validation play that refuses a value the
# gates cannot interpret.
#
# The flag set is DERIVED from the extracted expressions, not hardcoded: a
# gate on a new flag is picked up, and the validation play's domain table
# must cover exactly the flags the deployment gates on.

set -euo pipefail
cd "$(dirname "$0")/../.." # repo root

DEPLOY=deploy/ansible/deploy.yml
ENVJ2=deploy/ansible/templates/env.j2
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

fail() { echo "FAIL: $*" >&2; exit 1; }

# ---------------------------------------------------------------------------
# 1. Extract the gate expressions from the playbook and the .env template.
#    The rules are structural (a `when:`, a `that:` item, a `vars:` entry
#    holding a Jinja expression, a `{% if %}` guard, an emitted
#    `KEY={{ ... }}` row) and every hit must COMPARE a variable against the
#    deployment's flag values ("0"/"1"). A marker that disappears yields an
#    empty extraction — a loud failure below, never a silent pass.
# ---------------------------------------------------------------------------
python3 - "$DEPLOY" "$ENVJ2" "$TMP" <<'PYEOF'
import json, re, sys

deploy, envj2, tmp = sys.argv[1], sys.argv[2], sys.argv[3]

# Jinja/Ansible words that are not variables.
STOP = {"and", "or", "not", "in", "if", "else", "is", "defined", "default", "string",
        "trim", "length", "bool", "int", "match", "item", "key", "value", "pattern",
        "accepted", "hostvars", "inventory_hostname", "search", "regex_search", "none",
        "true", "false", "vars", "results", "stat", "exists"}

# A flag gate compares a variable against "0"/"1" — the deployment's flag
# values. Other comparisons (a credential's length, a registry token, a
# file's existence) are not flag gates and must not enter the probe.
OP_RE = re.compile(r"==|!=|\bnot\s+in\b")
IDENT_RE = re.compile(r"\b([a-z_][a-z0-9_]*)\b")
# a trailing filter chain: | default('0') | string | trim
CHAIN_RE = re.compile(r"(?:\s*\|\s*[a-z_][a-z0-9_]*(?:\([^()]*\))?)+$")


def subject_of(left):
    """The variable a comparison reads: the one the filter chain hangs off."""
    left = left.rstrip()
    if left.endswith(")"):
        left = left[:-1].rstrip()
    chain = CHAIN_RE.search(left)
    if chain:
        head = left[:chain.start()]
        ids = IDENT_RE.findall(head)
        return ids[-1] if ids else None
    ids = [i for i in IDENT_RE.findall(left) if i not in STOP]
    return ids[0] if ids else None


def flag_subjects(expr):
    """The flag variables this expression gates on."""
    out = []
    for m in OP_RE.finditer(expr):
        left, right = expr[:m.start()], expr[m.end():]
        # the right-hand side must carry a flag value
        if not re.search(r"['\"]0['\"]|['\"]1['\"]", right[:24]):
            continue
        subject = subject_of(left)
        if subject and subject not in STOP:
            out.append(subject)
    return out


found = []
flags = set()


def take(source, lineno, expr):
    expr = expr.strip()
    subjects = flag_subjects(expr)
    if subjects:
        found.append({"source": source, "line": lineno, "expr": expr,
                      "flags": sorted(set(subjects))})
        flags.update(subjects)


def scan(text, source, list_blocks=("that:", "when:")):
    """Structural scan: `when:` (inline and as a list), `that:` items,
    `vars:` entries holding Jinja, `{% if %}` guards, emitted KEY={{ ... }}."""
    lines = text.split("\n")
    block_indent = None
    for i, line in enumerate(lines, 1):
        stripped = line.strip()
        if stripped.startswith("#"):
            continue
        m = re.match(r"^(\s*)when:\s*(\S.*)$", line)
        if m:
            block_indent = None
            take(source, i, m.group(2))
            continue
        m = re.match(r"^(\s*)(that:|when:)\s*$", line)
        if m:
            block_indent = len(m.group(1))
            continue
        if block_indent is not None:
            indent = len(line) - len(line.lstrip())
            if stripped.startswith("- ") and indent > block_indent:
                take(source, i, stripped[2:])
                continue
            if stripped and indent <= block_indent:
                block_indent = None
        # a vars entry holding a Jinja expression: _deploy_files_agent: "{{ ... }}"
        m = re.match(r'^\s*[\w-]+:\s*"\{\{(.*)\}\}"\s*$', line)
        if m:
            take(source, i, m.group(1))
        # a {% if <cond> %} guard
        m = re.search(r"\{%\s*if\s+(.+?)\s*%\}", line)
        if m:
            take(source, i, m.group(1))
        # an emitted row: KEY={{ <expr> }}
        m = re.match(r"^(?:\{%[^%]*%\}\s*)*([A-Z][A-Z0-9_]+)=\{\{(.*)\}\}\s*$", stripped)
        if m:
            take(source, i, m.group(2))


deploy_text = open(deploy).read()
envj2_text = open(envj2).read()
lines = deploy_text.split("\n")

# the compose-profile list — the agent-profile guarantee. Its own guards are
# gates too (the legacy-query profile is gated nowhere else).
profile_block = []
capture = False
for i, line in enumerate(lines, 1):
    if re.match(r"^\s*_compose_profiles:\s*>-\s*$", line):
        capture = True
        continue
    if capture:
        if line.strip() and not line.startswith("          "):
            break
        profile_block.append(line)
if not profile_block:
    sys.exit("could not extract the _compose_profiles block from %s" % deploy)

# the validation play — the loud refusal.
play = []
capture = False
for line in lines:
    if line.startswith("- name: GENIE.AI - Validate the deployment profile flags"):
        capture = True
    if capture:
        if line.startswith("- name: GENIE.AI - ") and not line.startswith(
                "- name: GENIE.AI - Validate the deployment profile flags"):
            break
        play.append(line)
if not play:
    sys.exit("could not extract the validation play from %s" % deploy)

# the validation play's domain table: every flag the deployment gates on must
# carry an entry, or the refusal covers exactly the flags that are gated.
domains = []
capture = False
for line in play:
    if re.match(r"^\s*profile_flag_domains:\s*$", line):
        capture = True
        continue
    if capture:
        m = re.match(r"^      (\w+):\s*$", line)
        if m:
            domains.append(m.group(1))
        elif line.strip() and (len(line) - len(line.lstrip())) <= 4:
            break
if not domains:
    sys.exit("could not extract the profile_flag_domains table from %s" % deploy)

scan(deploy_text, deploy)
scan(envj2_text, envj2)

with open(tmp + "/expressions.json", "w") as fh:
    json.dump(found, fh, indent=1)
with open(tmp + "/flags.json", "w") as fh:
    json.dump(sorted(flags), fh)
with open(tmp + "/domains.json", "w") as fh:
    json.dump(sorted(domains), fh)
with open(tmp + "/profiles.j2", "w") as fh:
    fh.write("\n".join(profile_block) + "\n")
with open(tmp + "/validate.yml", "w") as fh:
    fh.write("\n".join(play) + "\n")
print("extracted %d gate expressions over %d flags" % (len(found), len(flags)))
PYEOF

EXPR_COUNT=$(python3 -c "import json,sys; print(len(json.load(open('$TMP/expressions.json'))))")
[ "$EXPR_COUNT" -ge 10 ] ||
  fail "only $EXPR_COUNT gate expressions extracted — the extraction anchors drifted"

# The loud refusal must cover EXACTLY the flags the deployment gates on: a
# gate on a flag the validation play does not know would take the wrong
# branch in silence — the defect this script exists to close.
python3 - "$TMP/flags.json" "$TMP/domains.json" <<'PYEOF'
import json, sys
flags = set(json.load(open(sys.argv[1])))
domains = set(json.load(open(sys.argv[2])))
missing = flags - domains
extra = domains - flags
if missing:
    print("FAIL: the deployment gates on %s but the validation play does not validate them"
          % sorted(missing), file=sys.stderr)
    sys.exit(1)
if extra:
    print("FAIL: the validation play validates %s but no gate reads them" % sorted(extra),
          file=sys.stderr)
    sys.exit(1)
if len(domains) < 7:
    print("FAIL: only %d flags carry a domain — the extraction anchors drifted" % len(domains),
          file=sys.stderr)
    sys.exit(1)
PYEOF

# ---------------------------------------------------------------------------
# 2. The probe: one ansible run evaluates EVERY extracted gate expression and
#    persists the rendered results. The probe runs four times — the same
#    flags at 1 and at 0, each in the quoted and the unquoted spelling —
#    and the quoted run must render EXACTLY what the unquoted run renders.
#    A gate that reads the raw value turns the two apart.
# ---------------------------------------------------------------------------
cat > "$TMP/probe.yml" <<YAML
- name: GENIE.AI profile-gate probe
  hosts: localhost
  connection: local
  gather_facts: false
  vars:
    deploy_dir: /opt/genieai
  tasks:
    - name: Render the extracted gate expressions
      ansible.builtin.copy:
        content: |
YAML
# Each expression is EMBEDDED in the template, one per line: an expression
# handed to a loop as an ITEM is rendered as its SOURCE TEXT, so the two
# spellings would compare equal no matter what the gate decided.
python3 - "$TMP" <<'PYEOF'
import json, os, sys
tmp = sys.argv[1]
exprs = [e["expr"] for e in json.load(open(tmp + "/expressions.json"))]
with open(os.path.join(tmp, "probe.yml"), "a") as fh:
    for expr in exprs:
        fh.write("          {{ %s }}\n" % expr)
    fh.write('        dest: "{{ probe_out }}"\n')
PYEOF

python3 - "$TMP" <<'PYEOF'
import json, os, sys
tmp = sys.argv[1]
flags = json.load(open(tmp + "/flags.json"))
for value in ("1", "0"):
    for spelling in ("quoted", "unquoted"):
        vars = {f: (value if spelling == "quoted" else int(value)) for f in flags}
        vars["probe_out"] = os.path.join(tmp, "out-%s-%s.txt" % (value, spelling))
        with open(os.path.join(tmp, "vars-%s-%s.json" % (value, spelling)), "w") as fh:
            json.dump(vars, fh)
PYEOF

for value in 1 0; do
  for spelling in quoted unquoted; do
    ansible-playbook -i localhost, "$TMP/probe.yml" -e "@$TMP/vars-$value-$spelling.json" \
      > "$TMP/probe-$value-$spelling.log" 2>&1 ||
      { tail -20 "$TMP/probe-$value-$spelling.log" >&2; fail "probe run ($value/$spelling) failed"; }
  done
  if ! python3 - "$TMP/out-$value-quoted.txt" "$TMP/out-$value-unquoted.txt" <<'PYEOF'
import sys
quoted = open(sys.argv[1]).read().splitlines()
unquoted = open(sys.argv[2]).read().splitlines()
if quoted == unquoted:
    sys.exit(0)
print("--- the gate results differ between the quoted and the unquoted spelling ---",
      file=sys.stderr)
for i, (a, b) in enumerate(zip(quoted, unquoted)):
    if a != b:
        print("  line %d: quoted %r vs unquoted %r" % (i + 1, a, b), file=sys.stderr)
if len(quoted) != len(unquoted):
    print("  line counts differ: %d vs %d" % (len(quoted), len(unquoted)), file=sys.stderr)
sys.exit(1)
PYEOF
  then
    fail "a gate reads the flag's raw type — the quoted and the unquoted value do not gate identically"
  fi
done

# ---------------------------------------------------------------------------
# 3. The compose-profile list: the agent profile must be present when
#    agent_enabled is 1 (in BOTH spellings) and absent when it is 0, and
#    the opea profile must be absent when deploy_opea is 0 (in BOTH
#    spellings — the unquoted 0 used to leave the profile ON).
# ---------------------------------------------------------------------------
cat > "$TMP/profile.yml" <<YAML
- name: GENIE.AI compose-profile render
  hosts: localhost
  connection: local
  gather_facts: false
  vars:
    deploy_legacy_query: "0"
    certbot_replicas: "0"
    enable_observability: "0"
  tasks:
    - name: Render the extracted profile list
      ansible.builtin.template:
        src: $TMP/profiles.j2
        dest: "{{ profile_out }}"
YAML

python3 - "$TMP" <<'PYEOF'
import json, os, sys
tmp = sys.argv[1]
cases = {
    "agent-on": {"agent_enabled": "1", "deploy_opea": "1"},
    "agent-on-unquoted": {"agent_enabled": 1, "deploy_opea": 1},
    "agent-off": {"agent_enabled": "0", "deploy_opea": "1"},
    "agent-off-unquoted": {"agent_enabled": 0, "deploy_opea": 1},
    "opea-off": {"agent_enabled": "0", "deploy_opea": "0"},
    "opea-off-unquoted": {"agent_enabled": 0, "deploy_opea": 0},
}
for name, vars in cases.items():
    vars["profile_out"] = os.path.join(tmp, "profile-%s.txt" % name)
    with open(os.path.join(tmp, "profilevars-%s.json" % name), "w") as fh:
        json.dump(vars, fh)
PYEOF

for case in agent-on agent-on-unquoted agent-off agent-off-unquoted opea-off opea-off-unquoted; do
  ansible-playbook -i localhost, "$TMP/profile.yml" -e "@$TMP/profilevars-$case.json" \
    > "$TMP/profile-$case.log" 2>&1 ||
    { tail -20 "$TMP/profile-$case.log" >&2; fail "profile render ($case) failed"; }
done

for case in agent-on agent-on-unquoted; do
  grep -q -- "--profile agent" "$TMP/profile-$case.txt" ||
    fail "the agent profile is missing with agent_enabled=1 ($case)"
done
for case in agent-off agent-off-unquoted; do
  grep -q -- "--profile agent" "$TMP/profile-$case.txt" &&
    fail "the agent profile is present with agent_enabled=0 ($case)"
done
for case in opea-off opea-off-unquoted; do
  grep -q -- "--profile opea" "$TMP/profile-$case.txt" &&
    fail "the opea profile is present with deploy_opea=0 ($case)"
done

# ---------------------------------------------------------------------------
# 4. The loud refusal: the validation play must ACCEPT the unquoted
#    integer (the value is interpretable) and REFUSE a value no gate can
#    interpret — naming the flag, not just failing.
# ---------------------------------------------------------------------------
RC=0; ansible-playbook -i localhost, "$TMP/validate.yml" -e '{"agent_enabled": "yes"}' \
  > "$TMP/garbage.log" 2>&1 || RC=$?
[ "$RC" -ne 0 ] || fail "the validation play accepted a value no gate can interpret"
grep -q "agent_enabled" "$TMP/garbage.log" ||
  { tail -20 "$TMP/garbage.log" >&2; fail "the refusal does not name the offending flag"; }

ansible-playbook -i localhost, "$TMP/validate.yml" -e '{"agent_enabled": 1, "deploy_opea": 1}' \
  > "$TMP/unquoted.log" 2>&1 ||
  { tail -20 "$TMP/unquoted.log" >&2; fail "the validation play refused an interpretable unquoted integer"; }

echo "OK: $EXPR_COUNT gate expressions gate identically in the quoted and the unquoted spelling (1 and 0);"
echo "OK: the compose-profile list renders the agent profile iff agent_enabled=1 (both spellings);"
echo "OK: the validation play refuses an uninterpretable value, naming the flag, and accepts the unquoted integer."
