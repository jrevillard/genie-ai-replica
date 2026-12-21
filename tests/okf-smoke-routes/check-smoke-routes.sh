#!/usr/bin/env bash
# check-smoke-routes.sh — the route-citation gate for the OKF smoke harness.
#
# The run-smoke-* family under data/okf/smoke-test/ is manual (docker cp into
# the okf-server container, then node), so no CI job executes it and nothing
# fails when okf-server renames a route — the harness keeps calling the old
# path until a human runs it, if ever. That happened twice before this gate
# existed (#2506, #2540): the building-gate harness cited the retired
# POST /api/okf/repos/:id/ingest from the day it was written.
#
# This script closes the class the way check-flag-gates.sh closes the flag
# class: it EXTRACTS the route table from okf-server's own route files (never
# a copy — a copy would drift exactly the way the original bug did) and the
# okf-server route citations from the harness sources, then fails when a
# citation is not a LIVE route. A citation that matches only a RETIRED route
# fails naming the route; a citation matching nothing fails as not-live. A
# route is RETIRED when its registration statement wraps its handler in
# `retired(...)` (components/okf-server/lib/retired-route.js) — the ONE
# declarative signal, read at the registration itself, so retirement is
# never inferred from a handler's name or from where its 410 body lives.
# The document-repo and Keycloak surfaces the same harnesses call are a
# DIFFERENT service's route table — out of scope here by design (#2540's
# note).
#
# KNOWN BLIND SPOTS: strip_comments has no regex-literal awareness, so
# a regex literal holding //, /* or a quote in a scanned file could corrupt
# the parse (a corrupted registration then fails loudly as not-live — never
# silently; tests/config-validator/validators/js-files.js stripJsComments
# already solved that class with the JSLint heuristic — port it if the
# shape ever appears); and the fetch-verb inference reads the options
# object's depth-1 strings verbatim, so a top-level string VALUE whose text
# contains method: "X" would set the verb (no harness carries that shape).
# None of these exist in the scanned files today; if one appears, teach the
# scanner or fix the file.
#
# Pinned expectations (the ansible-flags doctrine): the citation census and
# the retired-route count are PINNED below. Adding or removing a citation,
# or retiring / un-retiring a route, changes the numbers and fails the run
# until the pins are updated — a silent NARROWING of the extraction (a call
# form the regex stops matching, so an existing citation stops being read)
# is exactly the defect this gate exists to close, and the census is what
# makes it loud. The census does NOT catch NET-NEW calls written in a shape
# the extractor cannot read (the count simply never moves); new harness
# code should keep to the extraction forms below, and a reviewer of a new
# harness checks its citations against the table deliberately.
#
# Extraction forms (all verified in the shipped harnesses): template literals
# and quoted strings carrying the full /api/okf path; concatenation on a base
# variable; and the bare-suffix form where the harness's own call() helper
# prepends an okf base (fetch(BASE + url) inside the helper — BASE's value
# must literally end in /api/okf for the suffix form to count).
#
# The gate carries its own mutation gate (a gate with no proof it can fail is
# decoration): fixture harnesses citing the retired route and a nonexistent
# route must FAIL naming both, and a live-only fixture must PASS, against the
# real extracted table; a second pair runs against a SYNTHETIC okf source to
# prove the retired(...) marker and the literal-segment matches (and that a
# bare 410 answer, with no marker, is NOT retired).

set -euo pipefail
cd "$(dirname "$0")/../.." # repo root

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

fail() { echo "FAIL: $*" >&2; exit 1; }

OKF_SRC="${2:-components/okf-server}"

# --- pinned expectations -----------------------------------------------------
# Census of okf-server route citations across data/okf/smoke-test (the count
# the extractor must find — a new harness, a deleted citation or an
# extraction regression moves it), how many files carry citations, and how
# many RETIRED routes the table currently carries.
EXPECTED_OKF_CITATIONS=175
EXPECTED_CITATION_FILES=10
EXPECTED_RETIRED_ROUTES=1

run_gate() { # $1 = harness dir, $2 = report file, $3 = okf src (default the real one)
  python3 - "$1" "${3:-$OKF_SRC}" "$2" <<'PYEOF'
import json, os, re, sys

harness_dir, okf_src, report_out = sys.argv[1], sys.argv[2], sys.argv[3]
# The okf-server layout has two spellings across this repository's history:
# the flat legacy tree (index.js + routes/) and the hexagon
# (src/host/main.js + src/host/http/routers/). Read whichever is present.
if os.path.exists(os.path.join(okf_src, "src", "host", "main.js")):
    INDEX_FILE = os.path.join(okf_src, "src", "host", "main.js")
    ROUTES_DIR = os.path.join(okf_src, "src", "host", "http", "routers")
else:
    INDEX_FILE = os.path.join(okf_src, "index.js")
    ROUTES_DIR = os.path.join(okf_src, "routes")

VERBS = ("get", "post", "put", "patch", "delete", "head", "options")
VERB_RE = r"\.(%s)\(\s*['\"](/[^'\"]*)['\"]" % "|".join(VERBS)
PASSTHROUGH = {"url", "path", "endpoint", "uri"}


def skip_string(text, i):
    """Index just past the string literal opening at `i` (a quote); escape
    sequences are consumed with their backslash. One scanner, shared by the
    three passes that must agree on where strings end."""
    q = text[i]
    i += 1
    while i < len(text):
        if text[i] == "\\":
            i += 2
            continue
        i += 1
        if text[i - 1] == q:
            break
    return i


def strip_comments(text):
    """Blank out // and /* */ comments while preserving every newline and
    every remaining character position (line numbers stay exact)."""
    out = []
    i, n = 0, len(text)
    while i < n:
        c = text[i]
        nxt = text[i + 1] if i + 1 < n else ""
        if c == "/" and nxt == "*":
            j = text.find("*/", i + 2)
            j = n if j == -1 else j + 2
            out.append("".join(ch if ch == "\n" else " " for ch in text[i:j]))
            i = j
        elif c == "/" and nxt == "/":
            j = text.find("\n", i)
            j = n if j == -1 else j
            out.append(" " * (j - i))
            i = j
        elif c in "\"'`":
            end = skip_string(text, i)
            out.append(text[i:end])
            i = end
        else:
            out.append(c)
            i += 1
    return "".join(out)


# --- the route table, extracted from okf-server -------------------------------
index_src = strip_comments(open(INDEX_FILE).read())
file_of_var = dict(re.findall(
    r"const\s+(\w+)\s*=\s*require\('\./(?:http/routers|routes)/([\w-]+)(?:\.js)?'\)", index_src))
mounts = {}  # route-file basename -> [prefix, ...]
for prefix, var in re.findall(r"app\.use\('([^']+)',\s*(\w+)\)", index_src):
    base = file_of_var.get(var)
    if base:
        mounts.setdefault(base, []).append(prefix)
if not mounts:
    sys.exit("FAIL: no route mounts extracted from %s — the "
             "extraction is broken or the mount shape changed" % INDEX_FILE)

routes = []  # {method, raw, segments, file, retired}
seen_files = set()


def walk(basename, prefixes):
    if basename in seen_files:
        return
    seen_files.add(basename)
    path = os.path.join(ROUTES_DIR, basename + ".js")
    if not os.path.exists(path):
        sys.exit("FAIL: mounted route file %s.js does not exist" % basename)
    src = strip_comments(open(path).read())
    regs = list(re.finditer(VERB_RE, src))
    for i, m in enumerate(regs):
        verb, p = m.group(1), m.group(2)
        nxt = regs[i + 1].start() if i + 1 < len(regs) else len(src)
        # the statement after the path, up to the next registration — the
        # retired detection reads exactly this span for the ONE declarative
        # marker: the `retired(...)` wrapper around the handler
        # (components/okf-server/lib/retired-route.js). A handler's name and
        # a 410 answered inside a controller body are NOT signals: the
        # marker is stated at the registration or the route is not retired.
        stmt = src[m.start():nxt]
        retired = bool(re.search(r"\bretired\s*\(", stmt))
        for pfx in prefixes:
            full = pfx.rstrip("/") + p
            # Citations are compared after their /api/okf prefix is stripped,
            # so the table is stored the same way. Routes outside that mount
            # (the health surface) keep their full path and simply never match.
            if full == "/api/okf" or full.startswith("/api/okf/"):
                full = full[len("/api/okf"):] or "/"
            routes.append({
                "method": verb.upper(),
                "raw": full,
                "segments": [(":" if s.startswith(":") else "", s.lstrip(":"))
                             for s in full.split("/") if s],
                "file": basename,
                "retired": retired,
            })
    for child_prefix, child in re.findall(
            r"router\.use\('([^']+)',\s*require\('\./([\w-]+)'\)\)", src):
        walk(child, [pfx.rstrip("/") + child_prefix for pfx in prefixes])


for base, prefixes in sorted(mounts.items()):
    walk(base, prefixes)
if not routes:
    sys.exit("FAIL: no routes extracted from %s/routes — the extraction is "
             "broken or the registration shape changed" % ROUTES_DIR)

live = [r for r in routes if not r["retired"]]
retired = [r for r in routes if r["retired"]]


def matches(r, method, segs):
    """A route matches a citation when the verbs agree, the segment counts
    agree, and every LITERAL route segment is matched by the same literal —
    a route param accepts anything (a {P} interpolation or a literal), while
    a citation {P} NEVER matches a literal route segment: an interpolated
    value cannot be trusted to be that literal, so such a citation fails as
    not-live rather than passing on a guess."""
    if r["method"] != method or len(r["segments"]) != len(segs):
        return False
    for i, (c_kind, c_val) in enumerate(segs):
        r_kind, r_val = r["segments"][i]
        if r_kind == ":":
            continue
        if c_kind == ":" or c_val != r_val:
            return False
    return True


# --- the harness citations -----------------------------------------------------
def base_vars(src):
    """const NAME = ...;  ->  the URL path part of its last string literal
    (the deployment fallback is the last literal in the initializer)."""
    out = {}
    for m in re.finditer(r"const\s+(\w+)\s*=\s*([^;]+);", src):
        lits = re.findall(r"['\"](https?://[^'\"]+)['\"]", m.group(2))
        if not lits:
            continue
        mm = re.match(r"https?://[^/]+(/.*)?$", lits[-1])
        out[m.group(1)] = mm.group(1) if mm and mm.group(1) else "/"
    return out


def first_arg_end(text, start):
    """End index of the argument starting at `start` (the top-level `,` or
    closing `)` that ends it — strings and nesting are skipped)."""
    i, depth = start, 0
    while i < len(text):
        c = text[i]
        if c in "\"'`":
            i = skip_string(text, i)
            continue
        if c in "([{":
            depth += 1
        elif c in ")]}":
            if depth == 0:
                return i
            depth -= 1
        elif c == "," and depth == 0:
            return i
        i += 1
    return len(text)


def options_top_level(span):
    """The options object's top-level text: from the first `{`, keeping only
    depth-1 characters. Nested braces (a body payload's own object) are
    skipped, so a `method:` key inside a body is never mistaken for the
    fetch's verb; depth-1 strings are kept verbatim (the verb's own value
    lives inside one)."""
    i = span.find("{")
    if i == -1:
        return ""
    out, depth = [], 0
    while i < len(span):
        ch = span[i]
        if ch in "\"'`":
            j = skip_string(span, i)
            if depth == 1:
                out.append(span[i:j])
            i = j
            continue
        if ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                break
        elif depth == 1:
            out.append(ch)
        i += 1
    return "".join(out)


def tokenize(expr, bases):
    """A URL expression -> (joined path text, leading identifier or None).
    Template interpolations, member expressions (r.repo_id), function calls
    (encodeURIComponent(x)) and non-base identifiers become {P} (a path
    parameter); a known base variable contributes its path part; the
    call-helper's passthrough parameter contributes nothing."""
    out, leading = [], None
    for m in re.finditer(
            r"`(?:[^`\\]|\\.)*`"
            r"|'(?:[^'\\]|\\.)*'"
            r'|"(?:[^"\\]|\\.)*"'
            # a dotted member chain, optionally called: ONE token, so
            # r.repo_id and encodeURIComponent(x) are one parameter each
            # (a dot split would fabricate two adjacent params and let a
            # mangled literal masquerade as a match)
            r"|[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*"
            r"(?:\s*\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\))?",
            expr):
        tok = m.group(0)
        c = tok[0]
        if c in "\"'":
            out.append(tok[1:-1])
        elif c == "`":
            out.append(re.sub(r"\$\{[^}]*\}", "{P}", tok[1:-1]))
        else:
            if leading is None:
                leading = tok.split("(")[0].strip().split(".")[0]
            if "(" in tok:
                out.append("{P}")
            elif tok in bases:
                out.append(bases[tok])
            elif tok not in PASSTHROUGH:
                out.append("{P}")
    return "".join(out), leading


def citations_in(path):
    src = strip_comments(open(path).read())
    bases = base_vars(src)
    m = re.search(r"fetch\((\w+)\s*\+\s*(?:%s)\b" % "|".join(PASSTHROUGH), src)
    call_base = m.group(1) if m else None
    found = []
    for m in re.finditer(r"(?<![\w.])(call|fetch)\s*\(", src):
        kind = m.group(1)
        arg_start = m.end()
        arg1_end = first_arg_end(src, arg_start)
        arg1 = src[arg_start:arg1_end].strip()
        if kind == "call":
            mm = re.match(r"['\"](\w+)['\"]$", arg1)
            if not mm:
                continue  # the helper's own definition or an internal retry
            method = mm.group(1).upper()
            nxt = first_arg_end(src, arg1_end + 1)
            expr = src[arg1_end + 1:nxt].strip()
        else:
            expr = arg1
            # bound the verb search to THIS call's own arguments: when arg1
            # ended on ')' the call already closed (no options — the JS
            # default GET applies); when it ended on ',', the options span
            # runs to the call's own closing paren. A fixed char window
            # would reach into LATER statements' options.
            if arg1_end < len(src) and src[arg1_end] == ")":
                opts = ""
            else:
                opts = src[arg1_end:first_arg_end(src, arg1_end + 1)]
            mm = re.search(r"method:\s*['\"](\w+)['\"]", options_top_level(opts))
            method = (mm.group(1) if mm else "GET").upper()
        joined, leading = tokenize(expr, bases)
        idx = joined.find("/api/okf")
        if idx >= 0:
            p = joined[idx + len("/api/okf"):]
        elif leading in bases and bases[leading].rstrip("/").endswith("/api/okf"):
            p = joined  # fetch(BASE + '/repos/...') on an okf base
        elif kind == "call" and call_base in bases \
                and bases[call_base].rstrip("/").endswith("/api/okf"):
            p = joined  # call('POST', '/repos/...') through an okf call helper
        else:
            continue  # a different service's surface (doc-repo, Keycloak)
        p = p.split("?")[0].strip("/")
        segs = [(":", "P") if s == "{P}" else ("", s)
                for s in p.split("/") if s]
        if not segs or any(v == "" for _, v in segs):
            continue  # the call-helper's own passthrough line, or empty
        found.append({
            "file": os.path.basename(path),
            "line": src[:m.start()].count("\n") + 1,
            "method": method,
            "segments": segs,
        })
    return found


citations = []
files_with = []
if os.path.isdir(harness_dir):
    for name in sorted(os.listdir(harness_dir)):
        if name.endswith((".js", ".mjs")):
            cs = citations_in(os.path.join(harness_dir, name))
            if cs:
                files_with.append(name)
                citations.extend(cs)

# --- match ---------------------------------------------------------------------
failures = []
for c in citations:
    hits = [r for r in routes if matches(r, c["method"], c["segments"])]
    shown = "/" + "/".join(("{" + v + "}") if k == ":" else v
                           for k, v in c["segments"])
    if not hits:
        failures.append("%s:%d %s /api/okf%s — NOT a live okf-server route"
                        % (c["file"], c["line"], c["method"], shown))
    elif all(h["retired"] for h in hits):
        failures.append(
            "%s:%d %s /api/okf%s — RETIRED route (410 stub: %s)"
            % (c["file"], c["line"], c["method"], shown,
               ", ".join(sorted({h["raw"] for h in hits}))))

report = {
    "routes": len(routes), "retired": len(retired),
    "retired_routes": sorted({r["method"] + " " + r["raw"] for r in retired}),
    "all_routes": sorted({r["method"] + " " + r["raw"] for r in routes}),
    "citations": len(citations), "files": len(files_with),
    "failures": failures,
}
if report_out != "none":  # the self-test runs read the log, not the report
    with open(report_out, "w") as fh:
        json.dump(report, fh, indent=1)

if failures:
    print("FAIL: %d okf route citation(s) do not resolve to a live okf-server route:"
          % len(failures), file=sys.stderr)
    for f in failures:
        print("  " + f, file=sys.stderr)
    sys.exit(1)
print("OK: %d okf route citations across %d harness files resolve to live "
      "okf-server routes (%d routes in the table, %d retired)"
      % (len(citations), len(files_with), len(routes), len(retired)))
PYEOF
}

# --- self-test: the mutation gate ----------------------------------------------
# A fixture citing the retired ingest route and a nonexistent route must FAIL
# naming both; a live-only fixture must PASS. Both run against the REAL
# extracted table.
python3 - "$TMP" <<'PYEOF'
import os, sys
tmp = sys.argv[1]
bad, good = os.path.join(tmp, "fixture-bad"), os.path.join(tmp, "fixture-good")
os.makedirs(bad)
os.makedirs(good)
open(os.path.join(bad, "run-smoke-fixture.js"), "w").write(
    "const BASE = process.env.OKF_SMOKE_BASE_URL || 'http://localhost:3002/api/okf';\n"
    "async function call(method, url) { return fetch(BASE + url); }\n"
    "// the two defects the gate exists to catch:\n"
    "await call('POST', `/repos/${ID}/ingest`, {});      // retired 410 stub\n"
    "await call('POST', `/repos/${ID}/frobnicate`, {});  // never existed\n"
    "await call('GET', '/repos');                        // live\n")
open(os.path.join(good, "run-smoke-fixture.js"), "w").write(
    "const BASE = process.env.OKF_SMOKE_BASE_URL || 'http://localhost:3002/api/okf';\n"
    "async function call(method, url) { return fetch(BASE + url); }\n"
    "await call('GET', '/repos');   // live\n"
    "await call('POST', '/repos/' + ID + '/import', {});  // live, suffix form\n")
PYEOF

expect_gate_fail() { # $1 = harness dir, $2 = okf src ("" = the real one); the
  # caller greps $TMP/gate.log afterwards
  local rc=0
  run_gate "$1" none "$2" > "$TMP/gate.log" 2>&1 || rc=$?
  [ "$rc" -ne 0 ] ||
    fail "self-test: the gate PASSED a harness it must fail ($1): $(tail -3 "$TMP/gate.log")"
}
expect_gate_pass() { # $1 = harness dir, $2 = okf src ("" = the real one)
  local rc=0
  run_gate "$1" none "$2" > "$TMP/gate.log" 2>&1 || rc=$?
  [ "$rc" -eq 0 ] ||
    fail "self-test: the gate FAILED a harness citing only live routes: $(tail -3 "$TMP/gate.log")"
}

expect_gate_fail "$TMP/fixture-bad" ""
grep -q "RETIRED route" "$TMP/gate.log" ||
  fail "self-test: the refusal does not name the retired route as retired"
grep -q "/repos/{P}/ingest" "$TMP/gate.log" ||
  fail "self-test: the refusal does not name /ingest"
grep -q "/repos/{P}/frobnicate" "$TMP/gate.log" ||
  fail "self-test: the refusal does not name the nonexistent route"
! grep -q "GET /api/okf/repos" "$TMP/gate.log" ||
  fail "self-test: the refusal flags a citation that is live"

expect_gate_pass "$TMP/fixture-good" ""

# The retired(...) marker and the literal-segment match, against a
# SYNTHETIC okf source. The fixture pins the two sides that matter: a
# handler wrapped in retired(...) IS retired, and a 410 answered by an
# UNWRAPPED handler is NOT (the blind spot #2729 closed: retirement is the
# registration's declaration, not the body's behaviour).
mkdir -p "$TMP/src-okf/routes" "$TMP/fixture-410"
cat > "$TMP/src-okf/index.js" <<'EOF'
const okfRoutes = require('./routes/okf-routes');
module.exports = function buildApp(app) { app.use('/api/okf', okfRoutes); };
EOF
cat > "$TMP/src-okf/routes/okf-routes.js" <<'EOF'
const router = require('express').Router();
function retired(handler) { return handler; } // the fixture needs the call SHAPE, not the behaviour
router.get('/things', (req, res) => res.json({ ok: true }));
router.post('/things/:id', retired((req, res) => res.status(410).json({ error: 'gone' })));
router.delete('/things/:id', (req, res) => res.status(410).json({ error: 'gone, but undeclared' }));
router.get('/things/live', (req, res) => res.status(200).json({ ok: true }));
module.exports = router;
EOF
cat > "$TMP/fixture-410/run-smoke-fixture.js" <<'EOF'
const BASE = process.env.OKF_SMOKE_BASE_URL || 'http://localhost:3002/api/okf';
async function call(method, url) { return fetch(BASE + url); }
await call('GET', '/things/live');        // live, literal segment
await call('POST', '/things/' + ID, {});  // retired: declared at the registration
await call('DELETE', '/things/' + ID);    // answers 410 but is NOT declared retired
await call('GET', '/things/missing');     // never existed
EOF

expect_gate_fail "$TMP/fixture-410" "$TMP/src-okf"
grep -q "POST /api/okf/things/{P} — RETIRED route" "$TMP/gate.log" ||
  fail "self-test: the retired(...) route is not named as retired: $(tail -3 "$TMP/gate.log")"
! grep -q "DELETE /api/okf/things/{P} — RETIRED" "$TMP/gate.log" ||
  fail "self-test: an undeclared 410 handler was guessed retired from its body"
grep -q "GET /api/okf/things/missing — NOT a live" "$TMP/gate.log" ||
  fail "self-test: the nonexistent route is not named as not-live"
! grep -q "GET /api/okf/things/live" "$TMP/gate.log" ||
  fail "self-test: the refusal flags the live literal-segment citation"

# --- the real check --------------------------------------------------------------
HARNESS_DIR="${1:-data/okf/smoke-test}"
run_gate "$HARNESS_DIR" "$TMP/real.json" || fail "the smoke harness cites routes that are not live (see the list above)"

# Vacuity + the presence pins + the census pins, read from the real report:
# the extraction must have found something, it must have seen the live
# import route the harness re-anchored to (#2506) and the retired ingest
# route the issue cites (#2540), and the censuses must match the pins above.
python3 - "$TMP/real.json" "$EXPECTED_OKF_CITATIONS" \
  "$EXPECTED_CITATION_FILES" "$EXPECTED_RETIRED_ROUTES" <<'PYEOF'
import json, sys
r = json.load(open(sys.argv[1]))
exp_cit, exp_files, exp_retired = int(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4])
if r["citations"] == 0:
    sys.exit("FAIL: vacuous run — 0 citations extracted across %d files; an "
             "empty harness directory or a broken extraction is a broken "
             "gate, never a pass" % r["files"])
if "POST /repos/:repo_id/import" not in r["all_routes"]:
    sys.exit("FAIL: the live import route (POST /api/okf/repos/:repo_id/"
             "import, the #2506 re-anchor target) is not in the extracted "
             "table — the extraction broke")
if "POST /repos/:repo_id/ingest" not in r["retired_routes"]:
    sys.exit("FAIL: the retired ingest route (POST /api/okf/repos/:repo_id/"
             "ingest, the #2540 defect) is not detected as retired — the "
             "retired detection broke")
if r["retired"] != exp_retired:
    sys.exit("FAIL: %d retired routes in the table (pinned: %d) — the retired "
             "set moved; update EXPECTED_RETIRED_ROUTES consciously"
             % (r["retired"], exp_retired))
if r["citations"] != exp_cit or r["files"] != exp_files:
    sys.exit("FAIL: %d okf citations across %d files extracted (pinned: %d "
             "across %d) — the citation census moved; update "
             "EXPECTED_OKF_CITATIONS / EXPECTED_CITATION_FILES consciously"
             % (r["citations"], r["files"], exp_cit, exp_files))
PYEOF

echo "OK: the route-citation gate holds (retired set and citation census pinned)."
