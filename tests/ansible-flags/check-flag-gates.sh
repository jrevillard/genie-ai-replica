#!/usr/bin/env bash
# check-flag-gates.sh — the coercion gate for the deployment's profile/flag
# gates. The playbook and the .env template compare their flags against a
# STRING literal ("0"/"1"), so an operator who writes the value UNQUOTED in
# group_vars (okf_enabled: 1) hands the gate an INTEGER — and Jinja does
# not coerce an int to a string for equality (`1 == '1'` is False). The gate
# then takes the wrong branch SILENTLY: the observability profile is
# dropped, the opea/letsencrypt profiles come ON when they should be off,
# and the agent's unservable-search-mode refusal never fires.
#
# This script closes that class the way check-command-render.sh closes the
# probe/heal command class: it EXTRACTS the gate expressions from deploy.yml
# and env.j2 (never copies them — a copy would drift exactly the way the
# original bug did), renders them through a real ansible run, and asserts
# that a quoted, an unquoted and a boolean value gate IDENTICALLY. It also
# renders the compose-profile list and runs the validation play that refuses
# a value the gates cannot interpret.
#
# The flag set is DERIVED from the extracted expressions, not hardcoded: a
# gate on a new flag is picked up by the probe, and the validation play's
# domain table must cover exactly the flags the deployment gates on (plus
# the rendered-only flags — a flag the template renders but no playbook
# gate reads — pinned in EXPECTED_RENDERED_ONLY below).
#
# Scope: the playbook's plays (pre_tasks, tasks, post_tasks, handlers, play
# vars), the task files its imports/includes reach under deploy/ansible/
# (string-form and dict-form `{file: ...}`, FQCN or short module name), and
# the tasks of the roles it invokes. KNOWN BLIND SPOTS: a templated import
# target and an include_role/import_role target are not walked — a gate
# behind either is invisible to this gate. A gate that compares a variable
# against 0/1 but is not a deployment flag (an rc check, a counter) is
# listed in NOT_A_FLAG below — adding one there is a reviewed decision,
# because it removes that comparison from the coverage check. A gate that
# reads a NORMALISED flag against an UNQUOTED integer literal (`== 1`) is
# dead in every spelling and fails the run outright.
#
# The agent secrets' vault assert is proven here too (section 7): its two
# conditions are extracted from the task and rendered for a null, an empty,
# a blank and two usable values. That predicate's meaning lives in the
# templating engine — env.j2 renders a null as an EMPTY row, while inside an
# expression `None | trim` is the text "None" — so a predicate that reads
# correctly can pass a null secret. It is rendered, never read.

set -euo pipefail
cd "$(dirname "$0")/../.." # repo root

DEPLOY=deploy/ansible/deploy.yml
ENVJ2=deploy/ansible/templates/env.j2
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

fail() { echo "FAIL: $*" >&2; exit 1; }

# The number of gate expressions the shipped playbook and template carry,
# and how many of them read each flag (an expression reading two flags
# counts for both). PINNED: adding, dropping or retargeting a gate changes
# these numbers, and the script fails until they are updated — a silent
# narrowing of the coverage is the defect this gate exists to close.
EXPECTED_EXPRESSIONS=25
EXPECTED_PER_FLAG='{"agent_web_search_enabled": 4, "certbot_replicas": 3, "certbot_staging": 1, "chat_streaming_enabled": 2, "deploy_opea": 4, "email_secure": 1, "enable_observability": 4, "okf_enabled": 3, "okf_topic_link_enabled": 1, "rocm_pooling": 2, "translation_cache": 1}'

# The flags whose domain ACCEPTS the boolean spelling — every one of its
# four forms: the capitalised form a YAML boolean takes and the lowercase
# form a quoted one takes, in both polarities. The probe derives the set
# from the deployment's own patterns, so a pattern that stopped accepting
# them (a dropped `(?i)`, a narrowed pattern) would drop its flag OUT of
# the boolean probe: the third spelling would no longer be probed for that
# flag, and the script would stay green while the play refused the
# operator's YAML boolean. The set is PINNED for the same reason
# EXPECTED_EXPRESSIONS is: a flag that leaves the boolean probe is a
# reviewed decision, not a derivation.
#
# The pin is TWO-SIDED: a pinned flag must keep accepting every boolean
# spelling (the removal direction), and no other flag may accept even one
# of them (the addition direction — a COUNT whose domain accepts a boolean
# reads "false" as not-zero, i.e. ON).
EXPECTED_SWITCHES='["agent_web_search_enabled", "certbot_staging", "chat_streaming_enabled", "email_secure", "enable_observability", "okf_enabled", "okf_topic_link_enabled", "rocm_pooling", "translation_cache"]'

# The flags whose domain accepts a WORD form (`yes`, `no`, `on`, `off`).
# A raw literal gate misreads every one of them the same way it misreads
# a boolean: a COUNT gate reads any word form as not-zero, i.e. ON
# (`deploy_opea: no` would raise the OPEA tier the operator meant off).
# The shipped count domains match none of them; a domain that matches one
# must be a word-vocabulary switch whose row maps the words canonically
# (`translation_cache` reads on/off, `email_secure` reads the
# true/false pair), and the set is PINNED both ways like the switches:
# a pinned flag must keep accepting its word forms, and no other flag
# may start accepting one (#3388).
EXPECTED_WORD_ACCEPTORS='["email_secure", "translation_cache"]'

# The flag -> variable rows this script renders, and how many cases each
# table carries (row renders, validation-table verdicts). PINNED for the
# same reason: a coupling that is deleted, or a table row that is dropped,
# narrows the coverage SILENTLY — the gate would stay green over a defect
# it no longer probes.
#
# The third element is a digest of each table's CONTENT: sha256 over the
# `value|row|table` triples of its cases, in file order (the labels are
# prose and are excluded). The size pin alone cannot see a SAME-COUNT
# substitution — swapping a capital-`True` case for a lowercase one keeps
# the row and verdict counts and the gate green while the table no longer
# exercises the capital spelling (#3388); the digest turns any value, row
# or table verdict change into a mismatch.
EXPECTED_COUPLINGS='{"certbot_staging->CERTBOT_STAGING": [9, 10, "37f815fec91f8d0cbc6df882698fd2facc00735d1c1f038cc9bc543ab718ef63"], "chat_streaming_enabled->CHAT_STREAMING_ENABLED": [13, 12, "3d2d991eab9a212c370452d2e4cb925934d5f856251ddfbd63cf47a0a0e73218"], "okf_enabled->OKF_ENABLED": [12, 12, "7ddafcc25e2c35b9b71ef6c1e43586513f8100292c0ac923bb657855dafee91b"], "enable_observability->ENABLE_OBSERVABILITY": [12, 12, "7ddafcc25e2c35b9b71ef6c1e43586513f8100292c0ac923bb657855dafee91b"], "agent_web_search_enabled->AGENT_WEB_SEARCH_ENABLED": [12, 12, "7ddafcc25e2c35b9b71ef6c1e43586513f8100292c0ac923bb657855dafee91b"], "okf_enabled->PII_SERVICE_ENABLED": [12, 12, "7ddafcc25e2c35b9b71ef6c1e43586513f8100292c0ac923bb657855dafee91b"], "agent_web_search_enabled->PII_SERVICE_ENABLED": [12, 12, "7ddafcc25e2c35b9b71ef6c1e43586513f8100292c0ac923bb657855dafee91b"], "okf_topic_link_enabled->OKF_TOPIC_LINK_ENABLED": [14, 14, "1f6de67fefe7e561396534ffcbe8ae3c3b59a3765fd0bf900eff1ae2d3d26c5c"], "translation_cache->TRANSLATION_CACHE": [17, 16, "9be2dc9b1cd1c0f4152567aef0522a10e6b9003972b518c2943ad7c2bfb47498"], "email_secure->EMAIL_SECURE": [17, 16, "7a5d44fa5f44a4a534fdba9b2720dc9ffd988fdd5eb7057c73fad87c787963cb"]}'

# The flags the template RENDERS and the validation play validates, but no
# playbook gate reads — a .env-only flag (#3408). Its spelling contract is
# the domain row plus the row checks below; the gate census does not apply
# to it. PINNED both ways like the switch set: an ungated domain entry must
# be listed here (a rendered-only flag, or the domain row is dead weight to
# remove), and a flag listed here must never gain a gate — then it joins
# EXPECTED_PER_FLAG and leaves this list. email_secure left this list when
# its env.j2 row gained the canonical-vocabulary expression (#3390), which
# is exactly the move this list's own contract names. flag01(...) calls in
# env.j2 (including OKF_TOPIC_LINK_ENABLED) have their flag arguments
# extracted directly into the gate census (#3411), so they stay in
# EXPECTED_PER_FLAG and EXPECTED_SWITCHES rather than moving here.
EXPECTED_RENDERED_ONLY='[]'

# The accepted-value PATTERNS are pinned verbatim (#3409): the pattern IS
# the accepted-value vocabulary the play enforces, and the probe never
# writes a widened spelling — a pattern that grew to admit one ("off",
# which the off-list gates read as ON) or shrank to refuse an accepted one
# moves the contract in silence. Update EXPECTED_PATTERNS with the change.
EXPECTED_PATTERNS='{"agent_web_search_enabled": "(?i)^(true|false|1|0)$", "certbot_replicas": "^[0-9]+$", "certbot_staging": "(?i)^(true|false|1|0)$", "chat_streaming_enabled": "(?i)^(true|false|1|0)$", "deploy_opea": "^[0-9]+$", "email_secure": "(?i)^(true|false|1|0|yes|no|on|off)$", "enable_observability": "(?i)^(true|false|1|0)$", "okf_enabled": "(?i)^(true|false|1|0)$", "okf_topic_link_enabled": "(?i)^(true|false|1|0)$", "rocm_pooling": "(?i)^(true|false|1|0)$", "translation_cache": "(?i)^(true|false|1|0|yes|no|on|off)$"}'

# ---------------------------------------------------------------------------
# 1. Extract the gate expressions from the playbook and the .env template.
#    The playbook is read as YAML; the template as text. A comparison
#    against 0/1 whose subject is a bare variable that is neither a declared
#    flag nor listed in NOT_A_FLAG fails the coverage check.
# ---------------------------------------------------------------------------
python3 - "$DEPLOY" "$ENVJ2" "$TMP" <<'PYEOF'
import json, os, re, sys

try:
    import yaml
except ImportError:
    sys.exit("PyYAML is required to read the playbook (pip install pyyaml)")

deploy, envj2, tmp = sys.argv[1], sys.argv[2], sys.argv[3]
ANSIBLE_DIR = os.path.dirname(deploy)

# Jinja/Ansible words that are not variables. flag01 is the env.j2 switch
# macro's NAME (a callable, #3411), not a variable: flag_subjects() reads the
# first argument of each flag01(<arg>, ...) call as the gated flag subject.
STOP = {"and", "or", "not", "in", "if", "else", "is", "defined", "default", "string",
        "trim", "length", "bool", "int", "match", "item", "key", "value", "pattern",
        "accepted", "hostvars", "inventory_hostname", "search", "regex_search", "none",
        "true", "false", "vars", "results", "stat", "exists", "count", "flag01", "lookup"}

# Variables a gate may compare against 0/1 without being a deployment flag.
NOT_A_FLAG = set()

OP_RE = re.compile(r"==|!=|\bnot\s+in\b")
# a comparison against the deployment's flag values: 0 or 1, quoted or not
VALUE_RE = re.compile(r"(?<![\w.])['\"]?(0|1)['\"]?(?![0-9])")
IDENT_RE = re.compile(r"\b([a-z_][a-z0-9_]*)\b")
# a trailing filter chain: | default('0') | string | trim
CHAIN_RE = re.compile(r"(?:\s*\|\s*[a-z_][a-z0-9_]*(?:\([^()]*\))?)+$")

found = []
flags = set()


def subject_of(left):
    """The variable a comparison reads, or None when it reads no variable
    (an attribute read like `cmd.rc` is not a deployment flag)."""
    left = left.rstrip()
    if left.endswith(")"):
        left = left[:-1].rstrip()
    chain = CHAIN_RE.search(left)
    if chain:
        head = left[:chain.start()]
        last = None
        for m in IDENT_RE.finditer(head):
            last = m
        if last is None:
            return None
        if last.start() > 0 and head[last.start() - 1] == ".":
            return None
        return last.group(1)
    for m in IDENT_RE.finditer(left):
        if left[m.end():m.end() + 1] == ".":
            # an attribute chain (item.rc, cmd.rc): not a bare variable
            return None
        if m.group(1) in STOP:
            continue
        return m.group(1)
    return None


def operand_of(expr, op_end):
    """The comparison operand: the text after the operator, cut at the next
    comparison and at the Jinja keywords that end the clause — so a quoted
    literal belonging to a LATER leg of the same expression is never read
    as this comparison's operand."""
    tail = expr[op_end:]
    cut = re.search(r"==|!=|\bnot\s+in\b|\b(?:if|else|or|and)\b", tail)
    return tail[:cut.start()] if cut else tail


# A call to env.j2's canonical 1/0 switch macro: flag01(<arg>[, empty_default=...]).
# Extracting <arg> directly keeps every macro-backed row in section 2's
# cross-spelling probe and in the switch/word-acceptor censuses (#3411).
FLAG01_CALL_RE = re.compile(r"\bflag01\(")
_FILTER_NAME_RE = re.compile(r"\|\s*([a-z_][a-z0-9_]*)")
_FILTER_STEP_RE = r"(?:\|\s*[a-z_][a-z0-9_]*(?:\([^()]*\))?)"
_CMP_OR_TEST_CORE_RE = r"(?:==|!=|<=|>=|<|>|\bis\s+not\b|\bnot\s+in\b|\bis\b|\bin\b)"
_CMP_OR_TEST_OP_RE = re.compile(_CMP_OR_TEST_CORE_RE)
_CMP_OR_TEST_START_RE = re.compile(r"^\s*" + _CMP_OR_TEST_CORE_RE)
# A filter chain (allowing parentheses around any sub-chain) followed by a
# comparison/test, OR a standalone filter chain. Boolean combinators
# (`and`/`or`) and string-preserving filters (`| trim`, `| string`) are NOT
# live on their own: `'0'` is truthy in Jinja.
FLAG01_FOLLOW_CHAIN_CMP_RE = re.compile(
    r"^\s*\)*\s*(?:" + _FILTER_STEP_RE + r"\s*\)*\s*)*" + _CMP_OR_TEST_CORE_RE
)
FLAG01_FOLLOW_FILTER_CHAIN_RE = re.compile(
    r"^\s*\)*\s*(?:" + _FILTER_STEP_RE + r"\s*\)*\s*)+"
)
_FILTER_STEP_FWD_RE = re.compile(r"\|\s*[a-z_][a-z0-9_]*(?:\([^()]*\))?")
_FILTER_STEP_BWD_RE = re.compile(r"(?:\|\s*[a-z_][a-z0-9_]*(?:\([^()]*\))?)$")
_CLAUSE_STOP_BWD_RE = re.compile(r"(?:\b(?:and|or|if|else)\b|[,~+*/-])$")
_CLAUSE_STOP_FWD_RE = re.compile(r"^(?:\b(?:and|or|if|else)\b|[,~+*/-])")
_QUOTED_STR_RE = re.compile(r"'(?:\\.|[^'\\])*'|\"(?:\\.|[^\"\\])*\"")
_IF_KW_RE = re.compile(r"\bif\b")
_ELSE_KW_RE = re.compile(r"\belse\b")
FLAG01_DEAD_INT_CMP_RE = re.compile(
    r"^\s*(?:==|!=)\s*(['\"]?)\s*([01])\s*\1(?![0-9])"
)
FLAG01_TAIL_INT_RE = re.compile(
    r"^\s*(['\"]?)\s*([01])\s*\1(?![0-9])"
)


def _strip_quotes(text):
    """Replace quoted string contents with spaces in O(N), preserving exact
    1-to-1 indices and quote delimiters so keyword searches (`if`, `else`)
    never match inside string literals and paren scanning stays aligned."""
    return _QUOTED_STR_RE.sub(
        lambda mq: mq.group(0)[0] + " " * (len(mq.group(0)) - 2) + mq.group(0)[0],
        text,
    )


def _skip_parens_fwd(text, idx):
    """Given text[idx] == '(', return index after matching ')' or len(text)."""
    depth = 0
    quote = None
    i = idx
    while i < len(text):
        ch = text[i]
        if quote is not None:
            if ch == "\\" and i + 1 < len(text):
                i += 2
                continue
            if ch == quote:
                quote = None
        elif ch in ("'", '"'):
            quote = ch
        elif ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
            if depth == 0:
                return i + 1
        i += 1
    return len(text)


def _in_direct_comparison(unquoted_expr, start, end):
    """True when the call at unquoted_expr[start:end] directly participates in
    a comparison/membership test within its OWN clause — walking outward past
    whitespace, enclosing parens, and filter steps on 1-to-1 quote-stripped
    text, and stopping immediately at clause boundaries (`and`/`or`/`if`/`else`,
    `,`, `~`, arithmetic ops, or unmatched closing parens)."""
    # Walk LEFT from start
    i = start
    while i > 0:
        while i > 0 and unquoted_expr[i - 1].isspace():
            i -= 1
        if i == 0:
            break
        prefix = unquoted_expr[:i]
        if _CMP_OR_TEST_OP_RE.search(prefix[-8:]) and _CMP_OR_TEST_OP_RE.search(prefix):
            m_op = re.search(r"(?:==|!=|<=|>=|<|>|\bis\s+not\b|\bnot\s+in\b|\bis\b|\bin\b)$", prefix)
            if m_op:
                return True
        if _CLAUSE_STOP_BWD_RE.search(prefix):
            break
        m_filt = _FILTER_STEP_BWD_RE.search(prefix)
        if m_filt:
            # Jump past the filter (and any parenthesized argument list)
            i = m_filt.start()
            continue
        ch = unquoted_expr[i - 1]
        if ch in ("(", ")"):
            break
        i -= 1

    # Walk RIGHT from end
    i = end
    n = len(unquoted_expr)
    while i < n:
        while i < n and unquoted_expr[i].isspace():
            i += 1
        if i >= n:
            break
        rest = unquoted_expr[i:]
        if _CMP_OR_TEST_START_RE.match(rest):
            return True
        if _CLAUSE_STOP_FWD_RE.match(rest):
            break
        m_filt = _FILTER_STEP_FWD_RE.match(rest)
        if m_filt:
            i += m_filt.end()
            continue
        ch = unquoted_expr[i]
        if ch == ")":
            break
        if ch == "(":
            i = _skip_parens_fwd(unquoted_expr, i)
            continue
        i += 1
    return False


def _scan_parens(text, open_idx):
    """Return (close_idx, first_comma_idx) for text[open_idx] == '(',
    respecting quotes and nested parentheses. Either index is -1 if absent."""
    depth = 0
    quote = None
    first_comma = -1
    i = open_idx
    while i < len(text):
        ch = text[i]
        if quote is not None:
            if ch == "\\" and i + 1 < len(text):
                i += 2
                continue
            if ch == quote:
                quote = None
        elif ch in ("'", '"'):
            quote = ch
        elif ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
            if depth == 0:
                return i, first_comma
        elif ch == "," and depth == 1 and first_comma == -1:
            first_comma = i
        i += 1
    return -1, first_comma


def flag_subjects(expr, boolean_ctx=False):
    """The flag variables this expression gates on, and any of them used in
    a dead comparison (against an UNQUOTED integer literal or bare truthiness
    on flag01(...), which always returns the non-empty string '0' or '1')."""
    out = []
    dead = []
    handled_spans = []
    unquoted_expr = _strip_quotes(expr)
    for m in FLAG01_CALL_RE.finditer(expr):
        open_idx = m.end() - 1
        close_idx, comma_idx = _scan_parens(expr, open_idx)
        if close_idx == -1:
            continue
        arg_end = comma_idx if comma_idx != -1 else close_idx
        arg = expr[open_idx + 1:arg_end].strip()
        subject = subject_of(arg)
        if subject is None or subject in STOP or subject in NOT_A_FLAG:
            continue
        out.append(subject)
        after = expr[close_idx + 1:]
        unquoted_before = unquoted_expr[:m.start()]
        # 1. Direct unquoted integer comparison: flag01(x) == 1 / != 0 -> DEAD;
        #    quoted '1'/'0' -> LIVE.
        m_int = FLAG01_DEAD_INT_CMP_RE.match(after)
        if m_int:
            handled_spans.append((open_idx, close_idx + 1 + m_int.end()))
            if m_int.group(1) == "":
                dead.append(subject)
            continue
        # 2. Filter chain + comparison/test: live unless comparing an integer
        #    cast to a quoted string (`| int == '1'`) or a string-preserving
        #    chain to an unquoted integer (`| trim == 1`, `| int | string == 1`).
        m_chain = FLAG01_FOLLOW_CHAIN_CMP_RE.match(after)
        if m_chain:
            handled_spans.append((open_idx, close_idx + 1 + m_chain.end()))
            chain_text = m_chain.group(0)
            filter_names = [n.lower() for n in _FILTER_NAME_RE.findall(chain_text)]
            is_int_cast = bool(filter_names) and filter_names[-1] == "int"
            tail_cmp = after[m_chain.end():]
            m_tail_int = FLAG01_TAIL_INT_RE.match(tail_cmp)
            if m_tail_int:
                handled_spans[-1] = (open_idx, close_idx + 1 + m_chain.end() + m_tail_int.end())
                cmp_op = _CMP_OR_TEST_OP_RE.search(chain_text).group(0)
                is_quoted = m_tail_int.group(1) != ""
                if cmp_op in ("==", "!=") and ((not is_quoted and not is_int_cast) or (is_quoted and is_int_cast)):
                    dead.append(subject)
            continue
        # 3. Filter chain whose TERMINAL filter converts the string '0'/'1'
        #    into a non-string (`| int`, `| bool`, `| float`): Jinja evaluates
        #    filters left-to-right, so `flag01(x) | int | string` converts back
        #    to truthy `'0'` and must fall through to Check 4 (DEAD).
        m_filters = FLAG01_FOLLOW_FILTER_CHAIN_RE.match(after)
        if m_filters:
            filter_names = [n.lower() for n in _FILTER_NAME_RE.findall(m_filters.group(0))]
            if filter_names and filter_names[-1] in ("int", "bool", "float"):
                span_end = close_idx + 1 + m_filters.end()
                tail_after_cast = after[m_filters.end():]
                m_cast_cmp = _CMP_OR_TEST_START_RE.match(tail_after_cast)
                if m_cast_cmp:
                    span_end += m_cast_cmp.end()
                    tail_val = tail_after_cast[m_cast_cmp.end():]
                    m_cast_lit = FLAG01_TAIL_INT_RE.match(tail_val)
                    if m_cast_lit:
                        span_end += m_cast_lit.end()
                    if (
                        filter_names[-1] == "int"
                        and m_cast_cmp.group(0).strip() in ("==", "!=")
                        and m_cast_lit
                        and m_cast_lit.group(1) != ""
                    ):
                        dead.append(subject)
                handled_spans.append((open_idx, span_end))
                continue
        # 4. No comparison/test or terminal value-cast follows flag01(...):
        #    - If a comparison/test encloses this call within its OWN clause
        #      (e.g. `'1' == flag01(x)`, `flag01(x) == flag01(y)`,
        #      `(flag01(x) | trim) == '1'`), the string value is compared -> LIVE.
        #    - Otherwise the truthy string `'0'`/`'1'` is tested as a boolean:
        #      DEAD in boolean_ctx ({% if %}, when, assert) OR inside an O(N)
        #      quote-stripped ternary condition (`if ...` with no later `else`).
        if _in_direct_comparison(unquoted_expr, m.start(), close_idx + 1):
            continue
        if boolean_ctx:
            dead.append(subject)
            continue
        last_if = None
        for mi in _IF_KW_RE.finditer(unquoted_before):
            last_if = mi
        last_else = None
        for me in _ELSE_KW_RE.finditer(unquoted_before):
            last_else = me
        if last_if is not None and (last_else is None or last_if.start() > last_else.start()):
            dead.append(subject)
    for m in OP_RE.finditer(expr):
        if any(lo <= m.start() < hi for lo, hi in handled_spans):
            continue
        left = expr[:m.start()]
        operand = operand_of(expr, m.end())
        if not VALUE_RE.search(operand[:32]):
            continue
        chain = CHAIN_RE.search(left.rstrip().rstrip(")").rstrip())
        if chain and re.search(r"\|\s*(length|count)\b", chain.group(0)):
            continue  # a length check, not a flag gate
        subject = subject_of(left)
        if subject is None:
            continue
        if subject in STOP or subject in NOT_A_FLAG:
            continue
        out.append(subject)
        if not re.search(r"(?<![\w.])['\"][01]['\"]", operand[:32]):
            dead.append(subject)
    return list(dict.fromkeys(out)), list(dict.fromkeys(dead))


def take(source, expr, boolean_ctx=False):
    if not isinstance(expr, str):
        return
    expr = expr.strip()
    subjects, dead = flag_subjects(expr, boolean_ctx=boolean_ctx)
    if subjects:
        found.append({"source": source, "expr": expr,
                      "flags": sorted(set(subjects)),
                      "dead_literal": sorted(set(dead))})
        flags.update(subjects)


def take_jinja(source, value):
    """A vars entry holding a Jinja expression: {{ ... }} or {% if/elif ... %}."""
    if not isinstance(value, str):
        return
    # Match up to `}}` (not single `}`), so nested calls like
    # `{{ 'yes' if flag01(x) else 'no' }}` are not truncated at `flag01(x)`'s `}`.
    for m in re.finditer(r"\{\{(.*?)\}\}", value, re.S):
        take(source, m.group(1), boolean_ctx=False)
    for m in re.finditer(r"\{%-?\s*(?:if|elif)\s+(.+?)\s*-?%\}", value, re.S):
        take(source, m.group(1), boolean_ctx=True)


def load_tasks(path, visited):
    path = os.path.normpath(os.path.join(ANSIBLE_DIR, path))
    if path in visited or not os.path.exists(path):
        return []
    visited.add(path)
    try:
        return yaml.safe_load(open(path)) or []
    except yaml.composer.ComposerError:
        sys.exit("task file %s carries more than one YAML document — this gate "
                 "reads a single document; split the file or select the "
                 "document explicitly" % path)


def walk(tasks, visited):
    for task in tasks or []:
        if not isinstance(task, dict):
            continue
        when = task.get("when")
        for cond in ([when] if isinstance(when, str) else (when or [])):
            take(deploy, cond, boolean_ctx=True)
        until = task.get("until")
        if isinstance(until, str):
            take(deploy, until, boolean_ctx=True)
        for key in ("block", "rescue", "always"):
            walk(task.get(key), visited)
        for name, params in task.items():
            # the import itself is the module: string-form
            # (`- ansible.builtin.import_tasks: tasks/x.yml`) or dict-form.
            # The module name may carry the FQCN — match the suffix.
            if (isinstance(params, str)
                    and name.split(".")[-1] in ("import_tasks", "include_tasks")
                    and "{{" not in params):
                walk(load_tasks(params, visited), visited)
                continue
            if not isinstance(params, dict):
                continue
            if name.endswith("assert"):
                for cond in params.get("that") or []:
                    take(deploy, cond, boolean_ctx=True)
            if name.endswith("set_fact"):
                for key_name, value in params.items():
                    if key_name == "_compose_profiles":
                        globals()["profile_block"] = value
                    take_jinja(deploy, value)
            if name.split(".")[-1] in ("import_tasks", "include_tasks"):
                target = params.get("file")
                if isinstance(target, str) and "{{" not in target:
                    walk(load_tasks(target, visited), visited)
        for key_name, value in (task.get("vars") or {}).items():
            take_jinja(deploy, value)


doc = yaml.safe_load(open(deploy))
profile_block = None
validation_domains = None
validation_play = None
visited = set()

for play in doc:
    name = play.get("name") or ""
    if "Validate the deployment profile flags" in name:
        validation_domains = ((play.get("vars") or {}).get("profile_flag_domains") or {})
        validation_play = play
    for key in ("pre_tasks", "tasks", "post_tasks", "handlers"):
        walk(play.get(key), visited)
    for key_name, value in (play.get("vars") or {}).items():
        take_jinja(deploy, value)
    for entry in play.get("roles") or []:
        role = entry.get("role") if isinstance(entry, dict) else entry
        if not isinstance(role, str):
            continue
        role_tasks = os.path.join("roles", role, "tasks")
        if os.path.isdir(os.path.join(ANSIBLE_DIR, role_tasks)):
            for fname in sorted(os.listdir(os.path.join(ANSIBLE_DIR, role_tasks))):
                if fname.endswith(".yml") or fname.endswith(".yaml"):
                    walk(load_tasks(os.path.join(role_tasks, fname), visited), visited)

if profile_block is None:
    sys.exit("could not extract the _compose_profiles block from %s" % deploy)
if not validation_domains:
    sys.exit("could not extract the profile_flag_domains table from %s" % deploy)
if validation_play is None:
    sys.exit("could not extract the validation play from %s" % deploy)

# --- env.j2, as text -------------------------------------------------------
for line in open(envj2).read().split("\n"):
    stripped = line.strip()
    if stripped.startswith("#"):
        continue
    for m in re.finditer(r"\{%-?\s*(?:if|elif)\s+(.+?)\s*-?%\}", line):
        take(envj2, m.group(1), boolean_ctx=True)
    m = re.match(r"^(?:\{%[^%]*%\}\s*)*([A-Z][A-Z0-9_]+)=(\{\{.*)$", stripped)
    if m:
        for em in re.finditer(r"\{\{(.*?)\}\}", m.group(2)):
            take(envj2, em.group(1), boolean_ctx=False)

# A gate that reads a NORMALISED flag against an unquoted integer literal
# (or tests flag01(...) for bare truthiness — '0' is truthy in Jinja!) is
# dead in every spelling — the gate takes the wrong branch whatever the
# operator wrote. That is the silent-wrong-branch class itself.
dead = []
for entry in found:
    for subject in entry["dead_literal"]:
        if subject in validation_domains:
            dead.append("%s (%s)" % (subject, entry["expr"][:80]))
if dead:
    sys.exit("a gate compares a NORMALISED flag against an unquoted integer literal "
             "or tests flag01(...) for bare truthiness — dead/broken in every "
             "spelling: %s. Quote the literal (e.g. == '1') or cast explicitly "
             "with `| int` / `| bool`." % "; ".join(dead))

with open(tmp + "/expressions.json", "w") as fh:
    json.dump(found, fh, indent=1)
with open(tmp + "/flags.json", "w") as fh:
    json.dump(sorted(flags), fh)
with open(tmp + "/domains.json", "w") as fh:
    json.dump(validation_domains, fh)
with open(tmp + "/profiles.j2", "w") as fh:
    fh.write(profile_block if profile_block.endswith("\n") else profile_block + "\n")
with open(tmp + "/validate.yml", "w") as fh:
    yaml.safe_dump([validation_play], fh, default_flow_style=False, sort_keys=False)
print("extracted %d gate expressions over %d flags" % (len(found), len(flags)))
PYEOF

EXPR_COUNT=$(python3 -c "import json,sys; print(len(json.load(open('$TMP/expressions.json'))))")
[ "$EXPR_COUNT" -eq "$EXPECTED_EXPRESSIONS" ] ||
  fail "$EXPR_COUNT gate expressions extracted (expected exactly $EXPECTED_EXPRESSIONS) — a gate was added, dropped or stopped being covered; update EXPECTED_EXPRESSIONS in this header with the change"

python3 - "$TMP/expressions.json" "$EXPECTED_PER_FLAG" <<'PYEOF'
import json, sys
from collections import Counter
found = json.load(open(sys.argv[1]))
expected = json.loads(sys.argv[2])
counts = Counter()
for entry in found:
    for flag in entry["flags"]:
        counts[flag] += 1
diffs = []
for flag in sorted(set(expected) | set(counts)):
    want, got = expected.get(flag), counts.get(flag, 0)
    if want != got:
        diffs.append("%s reads %d gates (pinned %s)" % (flag, got, want))
if diffs:
    print("FAIL: the gate census drifted — %s. Update EXPECTED_PER_FLAG in this "
          "header with the change." % "; ".join(diffs), file=sys.stderr)
    sys.exit(1)
PYEOF

# The loud refusal must cover EXACTLY the flags the deployment gates on: a
# gate on a flag the validation play does not know would take the wrong
# branch in silence — the defect this script exists to close. The domain
# table may additionally carry the RENDERED-ONLY flags (#3408): a flag the
# template renders but no gate reads, each one pinned in
# EXPECTED_RENDERED_ONLY — a domain entry without a gate that is not listed
# there is refused, and so is a pinned rendered-only flag that gained a
# gate or lost its domain row.
python3 - "$TMP/flags.json" "$TMP/domains.json" "$EXPECTED_RENDERED_ONLY" <<'PYEOF'
import json, sys
flags = set(json.load(open(sys.argv[1])))
domains = set(json.load(open(sys.argv[2])))
rendered_only = set(json.loads(sys.argv[3]))
missing = flags - domains
extra = domains - flags
if missing:
    print("FAIL: the deployment gates on %s but the validation play does not validate them — "
          "add the flag to profile_flag_domains, or (if the comparison is not a deployment "
          "flag) list it in NOT_A_FLAG in tests/ansible-flags/check-flag-gates.sh"
          % sorted(missing), file=sys.stderr)
    sys.exit(1)
if extra != rendered_only:
    unaccounted = sorted(extra - rendered_only)
    unpinned = sorted(rendered_only - extra)
    if unaccounted:
        print("FAIL: the validation play validates %s but no gate reads them — a domain "
              "entry without a gate must be a flag the template renders, pinned in "
              "EXPECTED_RENDERED_ONLY in tests/ansible-flags/check-flag-gates.sh (its "
              "spelling contract is the play plus the row checks); remove the domain "
              "row if nothing renders it" % unaccounted, file=sys.stderr)
    if unpinned:
        print("FAIL: %s is pinned as rendered-only but is no longer an ungated domain "
              "entry — it gained a gate (move it to the census EXPECTED_PER_FLAG) or "
              "lost its domain row (remove it from EXPECTED_RENDERED_ONLY)" % unpinned,
              file=sys.stderr)
    sys.exit(1)
PYEOF

# The accepted-value patterns are pinned verbatim (EXPECTED_PATTERNS): the
# pattern is the vocabulary the play enforces, and no probe writes a
# widened spelling, so a pattern that grew or shrank moves the contract in
# silence (#3409).
python3 - "$TMP/domains.json" "$EXPECTED_PATTERNS" <<'PYEOF'
import json, sys
domains = json.load(open(sys.argv[1]))
expected = json.loads(sys.argv[2])
diffs = []
for flag in sorted(set(expected) | set(domains)):
    want, got = expected.get(flag), (domains.get(flag) or {}).get("pattern")
    if want != got:
        diffs.append("%s pattern %s (pinned %s)" % (flag, got, want))
if diffs:
    print("FAIL: the accepted-value patterns drifted — %s. Update EXPECTED_PATTERNS "
          "in this header with the change." % "; ".join(diffs), file=sys.stderr)
    sys.exit(1)
PYEOF

# The README's accepted-value table hand-copies the domain contract — the
# one copy in this branch the extraction doctrine does not cover — so pin
# it: every flag the validation play validates must be listed there.
python3 - "$TMP/domains.json" <<'PYEOF'
import json, sys
domains = json.load(open(sys.argv[1]))
readme = open("deploy/ansible/README.md").read()
missing = [f for f in domains if "`%s`" % f not in readme]
if missing:
    print("FAIL: the README's Flag values table does not list %s — the accepted-value "
          "contract lives in deploy.yml's profile_flag_domains and in the README, and "
          "one of them drifted" % missing, file=sys.stderr)
    sys.exit(1)
PYEOF

# ---------------------------------------------------------------------------
# 1b. The shared gate library: the spelling vocabulary is defined ONCE
#     (#3414) — the case-matrix generator binds from it, the bash run loop,
#     the two result blocks and the compose-profile matrix all read it, so
#     a spelling added or dropped moves one table instead of five
#     hand-held tuples. Generation and assertion stay separate per the
#     gate's own mutation-gate doctrine: bind writes the case values,
#     real/expect judge them, and the implementations are deliberately
#     distinct lambdas so a corrupted bind cannot confirm itself.
# ---------------------------------------------------------------------------
cat > "$TMP/gate_common.py" <<'PYEOF'
"""Shared library for check-flag-gates.sh's python blocks.

The spelling vocabulary (#3414): SPELLING_NAMES is the ONE list of probe
spellings; VOCAB names, per spelling and per flag class, what a real
binding of that spelling looks like and what a correct one carries.
"""

import re
import textwrap

# The capitalised form a YAML boolean takes and the lowercase form a quoted
# one takes, in both polarities.
BOOLEAN_SPELLINGS = ("True", "False", "true", "false")
# The word forms — the other vocabulary a raw literal gate misreads the
# same way it misreads a boolean: as not-zero, i.e. ON (#3388).
WORD_SPELLINGS = ("yes", "no", "on", "off")

# The probe spellings, in run order. `quoted` is the REFERENCE the others
# are compared against.
SPELLING_NAMES = ("quoted", "unquoted", "boolean", "quoted-word")
REFERENCE_SPELLING = "quoted"
# The compose-profile matrix runs the subset whose values bind directly
# into the profile render (no word forms there).
PROFILE_SPELLINGS = ("quoted", "unquoted", "boolean")

# A switch is a flag whose domain accepts every boolean spelling; a COUNT
# accepts none — the boolean spelling is not a count, and a count read
# through `!= '0'` reads "false" as ON.
SWITCH = "switch"
COUNT = "count"


def flags_matching(flags, domains, spellings, quantifier=all):
    """Flags whose domain pattern matches spellings under quantifier (all/any)."""
    missing = [f for f in flags if f not in domains]
    if missing:
        sys.exit("FAIL: flags_matching received flag(s) absent from profile_flag_domains: %s"
                 % ", ".join(sorted(missing)))
    return {f for f in flags
            if quantifier(re.match(domains[f]["pattern"], s) for s in spellings)}


# Per spelling —
#   bind(cls, on): what the GENERATOR writes for a case
#   real(cls, v):  the ASSERTER's own predicate for "this is really spelling S"
#                  (enforces exact Python type: str vs int-not-bool vs bool)
#   pair(cls):     the independent (off, on) expected values
#   real_desc:     the failure-message description of a real binding
# bind and real/pair are separate definitions ON PURPOSE (mutation-gate
# doctrine): a bind that drifts stops matching the independent assertion.
def _is_int(v):
    return type(v) is int


def _is_bool(v):
    return type(v) is bool


def _is_str(v):
    return type(v) is str


VOCAB = {
    "quoted": {
        "bind": lambda cls, on: "1" if on else "0",
        "real": lambda cls, v: _is_str(v) and v in ("0", "1"),
        "pair": lambda cls: ("0", "1"),
        "real_desc": "a string ('0' or '1')",
    },
    "unquoted": {
        "bind": lambda cls, on: 1 if on else 0,
        "real": lambda cls, v: _is_int(v) and v in (0, 1),
        "pair": lambda cls: (0, 1),
        "real_desc": "an integer (0 or 1, not a boolean)",
    },
    "boolean": {
        "bind": lambda cls, on: (True if on else False) if cls == SWITCH else (1 if on else 0),
        "real": lambda cls, v: _is_bool(v) if cls == SWITCH else (_is_int(v) and v in (0, 1)),
        "pair": lambda cls: (False, True) if cls == SWITCH else (0, 1),
        "real_desc": "a boolean for a switch, an integer (0 or 1, not a boolean) for a count",
    },
    "quoted-word": {
        "bind": lambda cls, on: ("True" if on else "False") if cls == SWITCH else ("1" if on else "0"),
        "real": lambda cls, v: (_is_str(v) and v in ("True", "False")) if cls == SWITCH else (_is_str(v) and v in ("0", "1")),
        "pair": lambda cls: ("False", "True") if cls == SWITCH else ("0", "1"),
        "real_desc": "the quoted capital words ('True'/'False') for a switch, the quoted integers ('0'/'1') for a count",
    },
}

# The env.j2 macro definitions, verbatim and in file order (#3411): the
# probe and the row checks render row fragments STANDALONE, and a row that
# calls a template macro needs the macro carried with it — a fragment
# without its macro does not render. Strip Jinja comments `{# ... #}` first
# so a commented example macro is never extracted, and dedent each block so
# embedding in probe.yml never breaks YAML indentation.
COMMENT_RE = re.compile(r"\{#.*?#\}", re.S)
MACRO_RE = re.compile(r"\{%-?\s*macro\s.*?\{%-?\s*endmacro\s*-?%\}", re.S)


def macros_of(envj2_text):
    uncommented = COMMENT_RE.sub("", envj2_text)
    return [textwrap.dedent(m.group(0)) for m in MACRO_RE.finditer(uncommented)]
PYEOF

# ---------------------------------------------------------------------------
# 2. The probe: one ansible run renders EVERY extracted expression under
#    EVERY case — the whole flag set at 1, the whole set at 0, and each
#    flag alone at 1 (the rest at 0). One flag at a time is what an OR-ed
#    expression needs: with every flag at 1, one leg of
#    `okf_enabled or agent_web_search_enabled` always masks the other.
#    The probe runs once per spelling in gate_common.SPELLING_NAMES (quoted,
#    unquoted, boolean, quoted-word) and every spelling must render EXACTLY
#    the same as the reference spelling.
# ---------------------------------------------------------------------------
# The probe playbook is GENERATED: each extracted expression is embedded in
# the template SOURCE (an expression handed to a loop as an ITEM would be
# rendered as its source text, and every spelling would then compare equal no
# matter what the gate decided), and the per-case values bind the DERIVED flag
# set — a gate on a new flag must be probed like the others.
python3 - "$TMP" "$ENVJ2" "$EXPECTED_SWITCHES" "$EXPECTED_WORD_ACCEPTORS" <<'PYEOF'
import json, os, sys

sys.path.insert(0, sys.argv[1])
import gate_common as gc

tmp = sys.argv[1]
expressions = json.load(open(tmp + "/expressions.json"))
flags = json.load(open(tmp + "/flags.json"))

# the probe playbook: each extracted expression is embedded in the template
# SOURCE (an expression handed to a loop as an ITEM would be rendered as its
# source text, and every spelling would then compare equal no matter what the
# gate decided), and the per-case values bind the DERIVED flag set — a gate on
# a new flag must be probed like the others. The template's macro definitions
# are carried verbatim ahead of the expressions: a row may call one (#3411),
# and a fragment without its macro does not render.
lines = [
    "- name: GENIE.AI profile-gate probe",
    "  hosts: localhost",
    "  connection: local",
    "  gather_facts: false",
    "  vars:",
    "    deploy_dir: /opt/genieai",
    "  tasks:",
    "    - name: Render the extracted gate expressions under each case",
    "      ansible.builtin.set_fact:",
    '        _probe: "{{ _probe | default([]) + [rendered] }}"',
    "      vars:",
    "        rendered: |",
]
macros = gc.macros_of(open(sys.argv[2]).read())
if not macros:
    sys.exit("FAIL: no Jinja macro definitions extracted from %s — expected flag01" % sys.argv[2])
for macro in macros:
    lines.extend("          " + macro_line for macro_line in macro.split("\n"))
lines += ["          {{ %s }}" % e["expr"] for e in expressions]
lines += ['        %s: "{{ item.%s }}"' % (f, f) for f in flags]
lines += [
    '      loop: "{{ cases }}"',
    "    - name: Persist the rendered results",
    "      ansible.builtin.copy:",
    '        content: "{{ _probe | to_json }}\\n"',
    '        dest: "{{ probe_out }}"',
]
with open(os.path.join(tmp, "probe.yml"), "w") as fh:
    fh.write("\n".join(lines) + "\n")

# the case matrix: the whole flag set at 1, the whole set at 0, and each
# flag alone at 1 (the rest at 0) — one flag at a time is what an OR-ed
# expression needs, or one leg always masks the other.
# The BOOLEAN spelling is the YAML-idiomatic one the operator writes unquoted
# (`okf_enabled: true`): the validation play accepts it for the switches
# (#3362), so every gate has to read it the way it reads the 1/0 pair. A
# COUNT is not a switch — the boolean spelling is not a count and the
# validation play refuses it there — so the count flags keep their integer
# spelling in that case.
domains = json.load(open(os.path.join(tmp, "domains.json")))
# A switch is a flag whose domain pattern accepts the BOOLEAN spelling — the
# capitalised form a YAML boolean takes and the lowercase form a quoted one
# takes, in BOTH polarities: a domain that accepts one and refuses the
# other refuses the operator's YAML boolean just as surely. The validation
# play stringifies the value before matching it, so the pattern is tested
# against exactly those forms. A flag that stopped accepting them (a
# dropped `(?i)`, a narrowed pattern) would otherwise drop OUT of the
# boolean probe — the third spelling would no longer be probed for that
# flag, and the script would stay green while the play refused the
# operator's YAML boolean. The set is therefore PINNED: it must equal the
# census, and a flag that leaves it fails the gate loudly.
switches = gc.flags_matching(flags, domains, gc.BOOLEAN_SPELLINGS, all)
# A flag whose domain accepts EVERY boolean spelling is a switch. A flag
# whose domain accepts even ONE of them can already be written as a boolean
# by the operator, so a COUNT that accepts one is the hazard the added
# direction names: its gate reads "false" as not-zero, i.e. ON. The two
# sets answer different questions and must not be collapsed into one.
switches_any = gc.flags_matching(flags, domains, gc.BOOLEAN_SPELLINGS, any)
expected_switches = set(json.loads(sys.argv[3]))
def fail_drift(census, removed, added, removed_msg, added_msg):
    """The shared two-way set-drift skeleton: a pin must hold in BOTH
    directions, and each direction names its own reviewed remedy."""
    problems = []
    if removed:
        problems.append(removed_msg % ", ".join(removed))
    if added:
        problems.append(added_msg % ", ".join(added))
    if problems:
        sys.exit("FAIL: the %s drifted: " % census + "; ".join(problems))


if switches != expected_switches or switches_any != expected_switches:
    fail_drift(
        "switch set",
        sorted(expected_switches - switches),
        sorted(switches_any - expected_switches),
        "%s no longer accepts EVERY boolean spelling (the capitalised form "
        "a YAML boolean takes and the lowercase form a quoted one takes, in "
        "both polarities) — the deployment refuses at least one spelling "
        "the operator can write (the quoted lowercase form and/or the "
        "operator's YAML boolean), and this census alone would not notice: "
        "restore the domain's acceptance of every spelling, or, if the "
        "flag's domain accepts NO boolean spelling any more, remove it "
        "from EXPECTED_SWITCHES as a reviewed decision",
        "%s accepts the boolean spelling now — if it is a switch, add it to "
        "EXPECTED_SWITCHES; if it is a count, narrow the domain back, a "
        "boolean is not a count (a count read through `!= '0'` reads "
        "\"false\" as ON)")
# The word forms are the OTHER vocabulary a raw literal gate misreads the
# way it misreads a boolean: a COUNT gate reads any word form as
# not-zero, i.e. ON (#3388) — `deploy_opea: no` would raise the OPEA tier
# the operator meant off, with nothing failing. A domain that matches a
# word form must be a word-vocabulary switch whose row maps the words
# canonically, and that set is PINNED both ways: a pinned flag must keep
# accepting its word forms, and no other flag may start accepting one.
word_acceptors = gc.flags_matching(flags, domains, gc.WORD_SPELLINGS, any)
expected_word_acceptors = set(json.loads(sys.argv[4]))
if word_acceptors != expected_word_acceptors:
    fail_drift(
        "word-form acceptor set",
        sorted(expected_word_acceptors - word_acceptors),
        sorted(word_acceptors - expected_word_acceptors),
        "%s no longer accepts its word forms (yes / no / on / off) — the "
        "row's vocabulary contract narrowed without a reviewed census "
        "change: restore the domain's acceptance, or remove the flag "
        "from EXPECTED_WORD_ACCEPTORS as a reviewed decision",
        "%s accepts a word form now — a COUNT that accepts a word form "
        "reads it as not-zero, i.e. ON; narrow the domain back, or, if "
        "the flag is a word-vocabulary switch whose row maps the words "
        "canonically, add it to EXPECTED_WORD_ACCEPTORS as a reviewed "
        "decision")
for spelling in gc.SPELLING_NAMES:
    def value(flag, on):
        cls = gc.SWITCH if flag in switches else gc.COUNT
        return gc.VOCAB[spelling]["bind"](cls, on)
    cases = []
    for on_all in (True, False):
        cases.append({f: value(f, on_all) for f in flags})
    for flag in flags:
        cases.append({f: value(f, f == flag) for f in flags})
    # The spelling must be REAL — the matrix binds the spelling it claims,
    # never a copy of another one (the copy classes are spelled out in the
    # gate_common vocabulary).
    for case in cases:
        for f in flags:
            cls = gc.SWITCH if f in switches else gc.COUNT
            if not gc.VOCAB[spelling]["real"](cls, case[f]):
                sys.exit("the %s case matrix binds %r for %s — a real %s binding "
                         "is %s; the spelling is a copy of another"
                         % (spelling, case[f], f, cls,
                            gc.VOCAB[spelling]["real_desc"]))
    # Size pin (#3405): every spelling's matrix holds 2 + len(flags) cases
    # (all-on, all-off, and each flag alone).
    if len(cases) != 2 + len(flags):
        sys.exit("the %s case matrix holds %d cases (expected %d = 2 + "
                 "the flag set: all-on, all-off, and each flag alone) — the "
                 "matrix size drifted" % (spelling, len(cases), 2 + len(flags)))
    # Per-case polarity + type pin for EVERY spelling: checks both the value
    # against VOCAB[spelling]["pair"](cls) and strict Python type equality
    # (catching e.g. True vs 1 or inverted True/False in quoted-word).
    for index, case in enumerate(cases):
        for f in flags:
            cls = gc.SWITCH if f in switches else gc.COUNT
            off_v, on_v = gc.VOCAB[spelling]["pair"](cls)
            if index == 0:
                want = on_v
            elif index == 1:
                want = off_v
            else:
                want = on_v if f == flags[index - 2] else off_v
            if type(case[f]) is not type(want) or case[f] != want:
                sys.exit("the %s case matrix binds %r (%s) for %s in case %d "
                         "(expected %r (%s)) — the spelling matrix has drifted"
                         % (spelling, case[f], type(case[f]).__name__, f,
                            index + 1, want, type(want).__name__))
    with open(os.path.join(tmp, "cases-%s.json" % spelling), "w") as fh:
        json.dump({"cases": cases,
                   "probe_out": os.path.join(tmp, "out-%s.txt" % spelling)}, fh)
with open(os.path.join(tmp, "spellings.txt"), "w") as fh:
    fh.write("\n".join(gc.SPELLING_NAMES) + "\n")
PYEOF

# The spelling list comes from the shared vocabulary (#3414) — written by
# the generator above so this run loop and the combined verifier below read
# ONE table without an extra python launch.
while IFS= read -r spelling; do
  ansible-playbook -i localhost, "$TMP/probe.yml" -e "@$TMP/cases-$spelling.json" \
    > "$TMP/probe-$spelling.log" 2>&1 ||
    { tail -20 "$TMP/probe-$spelling.log" >&2; fail "probe run ($spelling) failed"; }
done < "$TMP/spellings.txt"

# Combined probe verifier (one python process, one file read per spelling):
# 1. Vacuity: cases must render DIFFERENT results, and each flag-alone case
#    must differ from the all-zero case.
# 2. Cross-spelling equivalence: every non-reference spelling in
#    gc.SPELLING_NAMES must render identically to the reference spelling.
if ! python3 - "$TMP" <<'PYEOF'
import itertools, json, os, sys

sys.path.insert(0, sys.argv[1])
import gate_common as gc

tmp = sys.argv[1]
flags = json.load(open(os.path.join(tmp, "flags.json")))
spellings = {}
for name in gc.SPELLING_NAMES:
    spellings[name] = json.loads(open(os.path.join(tmp, "out-%s.txt" % name)).read())

for name, cases in spellings.items():
    if len(cases) != 2 + len(flags):
        print("FAIL: the %s probe matrix holds %d cases (expected %d) — the per-case "
              "flag values do not reach the expressions" % (name, len(cases), 2 + len(flags)),
              file=sys.stderr)
        sys.exit(1)
    if len(set(cases)) < 2:
        print("FAIL: every %s probe case rendered the same result — the per-case flag "
              "values do not reach the expressions" % name, file=sys.stderr)
        sys.exit(1)
    for i, flag in enumerate(flags):
        alone = cases[2 + i]
        zero = cases[1]
        if alone == zero:
            print("FAIL: setting %s alone does not change any gate result (%s) — the flag "
                  "never reaches the expressions that gate on it" % (flag, name), file=sys.stderr)
            sys.exit(1)

ref_name = gc.REFERENCE_SPELLING
quoted = spellings[ref_name]
diff_found = False
for name, other in spellings.items():
    if name == ref_name or quoted == other:
        continue
    diff_found = True
    print("--- the gate results differ between the %s and the %s spelling ---" % (ref_name, name),
          file=sys.stderr)
    if len(quoted) != len(other):
        print("  case counts differ: %d vs %d" % (len(quoted), len(other)), file=sys.stderr)
    for index, (a, b) in enumerate(zip(quoted, other)):
        if a == b:
            continue
        print("  case %d:" % (index + 1), file=sys.stderr)
        a_lines, b_lines = a.splitlines(), b.splitlines()
        if len(a_lines) != len(b_lines):
            print("    expression count differs: %d vs %d" % (len(a_lines), len(b_lines)), file=sys.stderr)
        for line, (x, y) in enumerate(
            itertools.zip_longest(a_lines, b_lines, fillvalue="<missing>"), 1
        ):
            if x != y:
                print("    expression %d: %s %r vs %s %r" % (line, ref_name, x, name, y), file=sys.stderr)
sys.exit(1 if diff_found else 0)
PYEOF
then
  fail "probe verification failed (vacuity or cross-spelling equivalence — see diagnostics above)"
fi

# ---------------------------------------------------------------------------
# 3. The compose-profile list: the okf profile must follow okf_enabled
#    (in every spelling, #2465), the agent profile must follow
#    agent_web_search_enabled (the optional searxng / pii-service pair),
#    the opea profile must be absent when deploy_opea is 0 (in BOTH
#    spellings — the unquoted 0 used to leave the profile ON), and the
#    retired legacy-query profile must never render (the legacy family is
#    deleted, #3142).
#    The switch flags are probed in a THIRD spelling — the YAML boolean the
#    operator writes unquoted (`okf_enabled: true`), which the validation
#    play accepts for the switches (#3362): the profile must follow the flag
#    whichever spelling the operator wrote.
# ---------------------------------------------------------------------------
cat > "$TMP/profile.yml" <<YAML
- name: GENIE.AI compose-profile render
  hosts: localhost
  connection: local
  gather_facts: false
  vars:
    certbot_replicas: "0"
    enable_observability: "0"
  tasks:
    - name: Render the extracted profile list under each case
      ansible.builtin.template:
        src: $TMP/profiles.j2
        dest: "{{ profile_out }}"
      vars:
        okf_enabled: "{{ item.okf_enabled }}"
        deploy_opea: "{{ item.deploy_opea }}"
        agent_web_search_enabled: "{{ item.agent_web_search_enabled | default('0') }}"
        profile_out: "{{ item.profile_out }}"
      loop: "{{ cases }}"
YAML

python3 - "$TMP" <<'PYEOF'
import json, os, sys

sys.path.insert(0, sys.argv[1])
import gate_common as gc

tmp = sys.argv[1]
# Which of the profile flags is a switch comes from the SAME derivation the
# probe uses — the domains table, not a name-keyed branch (#3414): a second
# count flag joins the matrix without touching this block.
profile_flags = ("okf_enabled", "deploy_opea", "agent_web_search_enabled")
domains = json.load(open(os.path.join(tmp, "domains.json")))
switches = gc.flags_matching(profile_flags, domains, gc.BOOLEAN_SPELLINGS, all)
cases = []
for spelling in gc.PROFILE_SPELLINGS:
    for name, (okf_on, opea_on, websearch_on) in (("okf-on", (True, True, False)),
                                                   ("okf-off", (False, True, False)),
                                                   ("opea-off", (False, False, False)),
                                                   ("websearch-on", (False, True, True))):
        intents = {"okf_enabled": okf_on, "deploy_opea": opea_on,
                   "agent_web_search_enabled": websearch_on}
        case = {"name": name + ("" if spelling == gc.REFERENCE_SPELLING else "-" + spelling),
                "profile_out": os.path.join(tmp, "profile-%s-%s.txt" % (name, spelling))}
        for flag, on in intents.items():
            cls = gc.SWITCH if flag in switches else gc.COUNT
            case[flag] = gc.VOCAB[spelling]["bind"](cls, on)
        # The bindings are PINNED like the probe matrix's (#3409): a binding
        # that drifted to another spelling renders exactly like the quoted
        # one, and the profile checks lose their third spelling in silence.
        # The real/pair predicates come from the shared vocabulary, not
        # from the generator that wrote the binding.
        for flag, on in intents.items():
            cls = gc.SWITCH if flag in switches else gc.COUNT
            vocab = gc.VOCAB[spelling]
            bound = case[flag]
            want = vocab["pair"](cls)[1 if on else 0]
            if not vocab["real"](cls, bound) or type(bound) is not type(want) or bound != want:
                sys.exit("the profile case matrix binds %r for %s in %s-%s — a "
                         "real %s binding is %s carrying %r; the spelling is a "
                         "copy of another"
                         % (bound, flag, name, spelling, cls, vocab["real_desc"],
                            want))
        cases.append(case)
if gc.REFERENCE_SPELLING not in gc.PROFILE_SPELLINGS:
    sys.exit("FAIL: REFERENCE_SPELLING %r not in PROFILE_SPELLINGS %r"
             % (gc.REFERENCE_SPELLING, gc.PROFILE_SPELLINGS))
with open(os.path.join(tmp, "profile-cases.json"), "w") as fh:
    json.dump({"cases": cases}, fh)
with open(os.path.join(tmp, "profile-spellings.txt"), "w") as fh:
    fh.write("\n".join(gc.PROFILE_SPELLINGS) + "\n")
PYEOF

ansible-playbook -i localhost, "$TMP/profile.yml" -e "@$TMP/profile-cases.json" \
  > "$TMP/profile.log" 2>&1 ||
  { tail -20 "$TMP/profile.log" >&2; fail "profile render failed"; }

# Drive every profile assertion loop from gc.PROFILE_SPELLINGS (#3414) so
# adding or renaming a profile spelling is asserted automatically.
while IFS= read -r spelling; do
  for name in okf-on okf-off opea-off websearch-on; do
    file="$TMP/profile-$name-$spelling.txt"
    [ -f "$file" ] || fail "profile render output missing ($name-$spelling)"
  done
  grep -q -- "--profile okf" "$TMP/profile-okf-on-$spelling.txt" ||
    fail "the okf profile is missing with okf_enabled=1 (okf-on-$spelling)"
  grep -q -- "--profile okf" "$TMP/profile-okf-off-$spelling.txt" &&
    fail "the okf profile is present with okf_enabled=0 (okf-off-$spelling)"
  grep -q -- "--profile opea" "$TMP/profile-opea-off-$spelling.txt" &&
    fail "the opea profile is present with deploy_opea=0 (opea-off-$spelling)"
  grep -q -- "--profile agent" "$TMP/profile-websearch-on-$spelling.txt" ||
    fail "the agent profile is missing with agent_web_search_enabled=1 (websearch-on-$spelling)"
  for name in okf-on okf-off opea-off websearch-on; do
    file="$TMP/profile-$name-$spelling.txt"
    if [ "$name" != "websearch-on" ]; then
      grep -q -- "--profile agent" "$file" &&
        fail "the agent profile is present with agent_web_search_enabled=0 ($name-$spelling)"
    fi
    grep -q -- "--profile legacy-query" "$file" &&
      fail "the retired legacy-query profile is present in $name-$spelling"
  done
done < "$TMP/profile-spellings.txt"

# ---------------------------------------------------------------------------
# 4. The loud refusal: the validation play must ACCEPT the unquoted
#    integer (the value is interpretable), accept an UNSET flag, and REFUSE
#    a value no gate can interpret — naming the flag, not just failing.
# ---------------------------------------------------------------------------
RC=0; ansible-playbook -i localhost, "$TMP/validate.yml" -e '{"okf_enabled": "yes"}' \
  > "$TMP/garbage.log" 2>&1 || RC=$?
[ "$RC" -ne 0 ] || fail "the validation play accepted a value no gate can interpret"
grep -q "okf_enabled" "$TMP/garbage.log" ||
  { tail -20 "$TMP/garbage.log" >&2; fail "the refusal does not name the offending flag"; }

# An EMPTY value is a value no gate can read either: the two gate families
# would disagree about it (the count gates read it as "on", the .env rows
# as "absent"), so it is refused like any other unreadable value.
RC=0; ansible-playbook -i localhost, "$TMP/validate.yml" -e '{"okf_enabled": ""}' \
  > "$TMP/empty.log" 2>&1 || RC=$?
[ "$RC" -ne 0 ] || fail "the validation play accepted an EMPTY flag value"

ansible-playbook -i localhost, "$TMP/validate.yml" -e '{"okf_enabled": 1, "deploy_opea": 1}' \
  > "$TMP/unquoted.log" 2>&1 ||
  { tail -20 "$TMP/unquoted.log" >&2; fail "the validation play refused an interpretable unquoted integer"; }

ansible-playbook -i localhost, "$TMP/validate.yml" \
  > "$TMP/unset.log" 2>&1 ||
  { tail -20 "$TMP/unset.log" >&2; fail "the validation play refused an UNSET flag"; }

# ---------------------------------------------------------------------------
# 5. The canonical .env row (#2480): a value the operator wrote UNQUOTED
#    (certbot_staging: true) is a BOOLEAN, and Jinja renders it as "True".
#    The certbot entrypoint compares the variable against the lowercase
#    "true", so a rendered "True" means PRODUCTION certificates — silently,
#    on a deployment that asked for staging. The row must render the
#    CANONICAL value whatever the spelling of the flag.
#    The row is EXTRACTED from env.j2 (never copied — a copy would drift
#    exactly the way the original bug did) and rendered through a real
#    ansible run under every accepted spelling, the boolean ones included.
#    The check is shared with section 6.
#
# check_env_row <flag> <variable> <why the canonical spelling matters>
#
#   The block of env.j2 that gates <variable> is extracted and rendered
#   through ONE ansible run: a task per case, the flag written as a YAML
#   literal, so the template sees the type written (a boolean stays a
#   boolean). stdin carries the cases, one per line:
#
#       label | value | row | table
#
#     value  the YAML literal the flag is given, or `unset`
#     row    the value the row must render, `absent` for no row, `-` for a
#            case that is not rendered
#     table  what the validation play must do with the same value:
#            `accept`, `refuse`, or `-` to leave it unjudged
#
#   The validation play and the row must agree: the table refuses what the
#   row cannot interpret, and accepts what the row renders canonically. The
#   two are written in two places (the row's comparison and the table's
#   pattern), so judging both from ONE table pins them together — a future
#   edit to one of them alone is caught here instead of at a deployment.
# ---------------------------------------------------------------------------
judge_verdicts() {
  # The validation-table verdicts, BATCHED (#3413): the extracted play
  # validates every SET flag against its own domain row — hosts do not
  # read each other and one host's refusal never blocks another host — so
  # ONE multi-host ansible-playbook launch judges EVERY case index across
  # every coupling at once: host case_k binds every flag's k-th judged
  # case as local hostvars (JSON inventory preserves YAML types — int,
  # bool, str — verbatim).
  #   host case_k with empty expected refuses  -> PLAY RECAP ok=1 (the single
  #                                               assert task succeeded),
  #                                               skipped=0, failed=0,
  #                                               unreachable=0, no failed items
  #   host case_k with expected refuses [a, b] -> PLAY RECAP ok=0 (the single
  #                                               assert task failed),
  #                                               skipped=0, failed=1 (one
  #                                               failed task), unreachable=0,
  #                                               AND the failed items for
  #                                               [case_k] must be exactly {a, b}
  # A wrong refusal mismatches the item set; a swallowed refusal shows up
  # as failed=0 against a non-empty expected set; a skipped task or
  # unreachable/infra failure shows up as skipped!=0, ok!=expected,
  # unreachable>0, failed!=1, or item-count drift. The 128 raw (86
  # deduplicated) per-case verdicts collapse to ONE ansible-playbook launch.
  # Isolate the launch from any operator ansible.cfg or inherited ANSIBLE_*
  # environment variables (callbacks, check mode, diff, color, stderr routing):
  # strip every inherited ANSIBLE_* var, point ANSIBLE_CONFIG at a minimal
  # temp ansible.cfg, and pin the default plain callback.
  python3 - "$TMP/all-verdicts.txt" "$TMP/validate.yml" "$TMP" <<'PYEOF'
import json, os, re, subprocess, sys

rows, playbook, tmp = sys.argv[1], sys.argv[2], sys.argv[3]
per_flag = {}
for lineno, raw_line in enumerate(open(rows), 1):
    line = raw_line.rstrip("\r\n")
    if not line:
        continue
    parts = line.split("|")
    if len(parts) != 3:
        sys.exit("FAIL: malformed row in %s:%d (expected flag|extra|verdict): %r"
                 % (rows, lineno, line))
    flag, extra, verdict = parts
    if verdict not in ("accept", "refuse"):
        sys.exit("FAIL: unknown validation verdict %r for %s (%s) — expected 'accept' or 'refuse'"
                 % (verdict, flag, extra))
    per_flag.setdefault(flag, [])
    # one coupling's table may repeat a pair another coupling already
    # carries for the same flag (the shared SWITCH_CASES body): judge each
    # distinct (value, verdict) pair once — the coupling census still
    # counts every coupling's own table. Dedupe on canonical JSON text
    # (sort_keys=True): immune to whitespace/key-order drift while never
    # using Python value equality (where `True == 1` would silently drop
    # the integer spelling from the judged launches).
    canonical = json.dumps(json.loads(extra), sort_keys=True)
    if not any(e == canonical and v == verdict for e, v in per_flag[flag]):
        per_flag[flag].append((canonical, verdict))

if not per_flag:
    sys.exit("FAIL: no validation-table verdicts collected — check_env_row tables carry no judged cases")

hosts = {}
expected_refuses = {}
count = max(len(seq) for seq in per_flag.values())
for k in range(count):
    host = "case_%d" % k
    hvars = {"ansible_connection": "local"}
    refuses = []
    for flag, seq in per_flag.items():
        if k >= len(seq):
            continue  # a shorter table leaves the flag unset: the play skips it
        extra, verdict = seq[k]
        parsed = json.loads(extra)
        collisions = set(parsed) & set(hvars)
        if collisions:
            sys.exit("FAIL: hostvar collision on %s for key(s) %s (flag %s) — "
                     "verdict payloads must carry disjoint keys"
                     % (host, sorted(collisions), flag))
        hvars.update(parsed)
        if verdict == "refuse":
            refuses.append(flag)
    hosts[host] = hvars
    expected_refuses[host] = sorted(refuses)

inv_path = os.path.join(tmp, "verdict-hosts.json")
cfg_path = os.path.join(tmp, "ansible.cfg")
log_path = os.path.join(tmp, "verdict-batch.log")
with open(inv_path, "w") as fh:
    json.dump({"all": {"hosts": hosts}}, fh)
with open(cfg_path, "w") as fh:
    fh.write("[defaults]\n")

# Strip every inherited ANSIBLE_* env var (callbacks, check mode, diff, color,
# stderr routing) so operator shell settings cannot alter output or behavior.
env = {k: v for k, v in os.environ.items() if not k.startswith("ANSIBLE_")}
env.update(
    ANSIBLE_CONFIG=cfg_path,
    ANSIBLE_STDOUT_CALLBACK="default",
    ANSIBLE_FORCE_COLOR="0",
    ANSIBLE_NOCOLOR="1",
)
try:
    proc = subprocess.run(
        ["ansible-playbook", "-i", inv_path, playbook],
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
        text=True, env=env, timeout=180,
    )
except subprocess.TimeoutExpired as exc:
    captured = exc.output or ""
    if isinstance(captured, bytes):
        captured = captured.decode("utf-8", "replace")
    sys.exit("FAIL: batched verdict launch timed out after 180s\n%s"
             % "\n".join(captured.splitlines()[-20:]))
with open(log_path, "w") as fh:
    fh.write(proc.stdout)

lines = [ln.rstrip("\r") for ln in proc.stdout.splitlines()]

# Parse per-host PLAY RECAP strictly after the PLAY RECAP banner by counter
# name (including underscore counters like failed_items, plus rescued/ignored)
# and per-item failures from normalized lines.
recap_start = None
for idx, ln in enumerate(lines):
    if re.match(r"^PLAY RECAP\s+\*+", ln):
        recap_start = idx + 1
if recap_start is None:
    sys.exit("FAIL: batched verdict launch produced no PLAY RECAP banner "
             "(rc %s) — debug the launch, not the verdict tables\n%s"
             % (proc.returncode, "\n".join(lines[-20:])))

recap = {}
for ln in lines[recap_start:]:
    m = re.match(r"^(case_\d+)\s+:\s+(.*)$", ln)
    if not m:
        continue
    counters = dict(re.findall(r"([a-z_]+)=(\d+)", m.group(2)))
    recap[m.group(1)] = {
        key: int(counters.get(key, 0))
        for key in ("ok", "skipped", "unreachable", "failed", "rescued", "ignored")
    }

failed_items = {}
for ln in lines:
    m = re.match(r"^failed:\s+\[(case_\d+)\]\s+\(item=([^)]+)\)", ln)
    if m:
        failed_items.setdefault(m.group(1), []).append(m.group(2).strip())

def host_tail(host):
    scoped = [ln for ln in lines if host in ln]
    return "\n".join((scoped or lines)[-20:])

# Empty recap is always a launch failure, regardless of return code.
if not recap:
    sys.exit("FAIL: batched verdict launch produced no play recap entries "
             "(rc %s) — debug the launch, not the verdict tables\n%s"
             % (proc.returncode, "\n".join(lines[-20:])))

for host in sorted(hosts):
    refuses = expected_refuses[host]
    if host not in recap:
        sys.exit("FAIL: verdict %s missing from PLAY RECAP (rc %s) — debug "
                 "the launch, not the verdict tables\n%s"
                 % (host, proc.returncode, host_tail(host)))
    c = recap[host]
    ok_cnt, skip_cnt, unr_cnt, fail_cnt = c["ok"], c["skipped"], c["unreachable"], c["failed"]
    rescued_cnt, ignored_cnt = c["rescued"], c["ignored"]
    if unr_cnt != 0:
        sys.exit("FAIL: verdict %s unreachable (unreachable=%d, rc=%s) — debug "
                 "the launch, not the verdict tables\n%s"
                 % (host, unr_cnt, proc.returncode, host_tail(host)))
    if skip_cnt != 0 or rescued_cnt != 0 or ignored_cnt != 0:
        sys.exit("FAIL: verdict %s unexpected counters (skipped=%d, rescued=%d, "
                 "ignored=%d, ok=%d, failed=%d, rc=%s) — the validation assert "
                 "did not run cleanly\n%s"
                 % (host, skip_cnt, rescued_cnt, ignored_cnt, ok_cnt, fail_cnt,
                    proc.returncode, host_tail(host)))
    raw_failed = failed_items.get(host, [])
    named = sorted(set(raw_failed))
    if not refuses:
        if fail_cnt != 0 or ok_cnt != 1 or named:
            sys.exit("FAIL: verdict %s expected every flag to validate but the play "
                     "failed (rc=%s, ok=%d, failed=%d, named %s) — the table and "
                     "the play disagree\n%s"
                     % (host, proc.returncode, ok_cnt, fail_cnt, named, host_tail(host)))
    else:
        if fail_cnt == 0:
            sys.exit("FAIL: verdict %s expected the play to refuse %s but it "
                     "validated every value (ok=%d, failed=0) — the table and the "
                     "play disagree" % (host, refuses, ok_cnt))
        if ok_cnt != 0 or fail_cnt != 1 or len(raw_failed) != len(refuses):
            sys.exit("FAIL: verdict %s unexpected task counts (ok=%d, failed=%d, "
                     "failed_items=%d, expected refuses %s) — a task failed "
                     "outside the expected assertions\n%s"
                     % (host, ok_cnt, fail_cnt, len(raw_failed), refuses,
                        host_tail(host)))
        if named != refuses:
            sys.exit("FAIL: verdict %s refusal attribution drifted — expected %s, "
                     "the play named %s" % (host, refuses, named))

any_expected_refuse = any(expected_refuses.values())
if any_expected_refuse and proc.returncode == 0:
    sys.exit("FAIL: batched verdict launch exited 0 despite expected refusals — "
             "debug the launch")
if not any_expected_refuse and proc.returncode != 0:
    sys.exit("FAIL: batched verdict launch exited %d despite every host expecting "
             "zero refusals — debug the launch\n%s"
             % (proc.returncode, "\n".join(lines[-20:])))

print("  validation-table verdicts: 1 batched multi-host launch (%d case hosts) over the judged case tables" % count)
PYEOF
}

# Explicit fresh collector files before the check_env_row calls append to them.
: > "$TMP/all-verdicts.txt"
: > "$TMP/couplings.txt"

check_env_row() { # $1 = flag, $2 = variable, $3 = why the canonical spelling matters
  local flag="$1" variable="$2" why="$3" rendered=0 judged=0
  # The cases are read into a file BEFORE the generator runs: the generator
  # reads its own program from stdin, so it cannot also read the cases there.
  cat > "$TMP/env-row-cases.txt"
  python3 - "$ENVJ2" "$TMP" "$flag" "$variable" "$TMP/env-row-cases.txt" <<'PYEOF' > "$TMP/env-row-cases.psv"
import hashlib, json, os, re, sys, yaml

envj2, tmp, flag, variable, cases_file = sys.argv[1:6]
sys.path.insert(0, tmp)
import gate_common as gc

text = open(envj2).read()
lines = text.split("\n")
start = None
# The row is the line that EMITS the variable and reads the flag. It may
# open a block (`{% if ... %}KEY=...` — the whole block is rendered) or be
# a single inline row (`KEY={{ ... }}` — rendered on its own).
for i, line in enumerate(lines):
    stripped = line.strip()
    if stripped.startswith("#"):
        continue
    m = re.match(r"^(?:\{%[^%]*%\}\s*)*([A-Z][A-Z0-9_]+)=", stripped)
    if m and m.group(1) == variable and flag in stripped:
        start = i
        break
if start is None:
    sys.exit("could not find the %s row in %s" % (flag, envj2))
block = []
IF_RE = re.compile(r"\{%-?\s*if\s")
ENDIF_RE = re.compile(r"\{%-?\s*endif\s")
if "{% if" in lines[start]:
    # The block is followed (on the template's shared lines) by the NEXT
    # row's own conditional: the chains run `{% endif %}{% if next ...`,
    # so the closing endif and the next opener can sit on ONE line. Walk
    # the if/endif balance and cut the line that closes the block at the
    # closing endif — everything after it is another row's template, and
    # carrying it would render a variable this gate does not bind.
    # The same chain shape puts the PREVIOUS row's `{% endif %}` BEFORE
    # the row's own opener on the START line: the walk begins at the
    # row's own `{% if` and everything before it is dropped, or the
    # leading endif would drive the balance negative and the block would
    # swallow the rest of the template.
    balance = 0
    for number, line in enumerate(lines[start:], start):
        piece = line
        begin = 0
        position = 0
        if number == start:
            own = IF_RE.search(piece)
            if own is None:
                sys.exit("the %s row in %s opens no conditional" % (flag, envj2))
            begin = own.start()
            position = own.end()
            balance = 1
        cut = None
        while True:
            next_if = IF_RE.search(piece, position)
            next_endif = ENDIF_RE.search(piece, position)
            if next_endif is not None and (next_if is None or next_endif.start() < next_if.start()):
                balance -= 1
                if balance == 0:
                    # the endif tag runs to its own closing %} — a tag
                    # that never closes is a malformed template, and the
                    # diagnostic must name it, not raise a traceback
                    close = piece.find("%}", next_endif.end())
                    if close == -1:
                        sys.exit("the %s row in %s carries a malformed endif tag" % (flag, envj2))
                    cut = close + 2
                    break
                position = next_endif.end()
            elif next_if is not None:
                balance += 1
                position = next_if.end()
            else:
                break
        if cut is not None:
            block.append(piece[begin:cut])
            break
        block.append(piece[begin:])
        # balance reaches 0 only where cut is set above, so a line that
        # leaves the walk open always carries the block to the next line;
        # the loop exhausting without a cut IS the no-closing-endif case.
    else:
        sys.exit("the %s row in %s has no closing endif" % (flag, envj2))
else:
    block = [lines[start]]
row = os.path.join(tmp, flag + "_row.j2")
# The row fragment renders STANDALONE: a row that calls a template macro
# (#3411) needs the macro carried with it, or the render fails on an
# unknown callable.
macros = gc.macros_of(text)
if not macros:
    sys.exit("FAIL: no Jinja macro definitions extracted from %s — expected flag01" % envj2)
with open(row, "w") as fh:
    fh.write("\n".join(macros) + "\n" + "\n".join(block) + "\n")

# One render task per rendered case, the flag written as a YAML literal.
tasks = []
judged = 0
triples = []
for index, line in enumerate(open(cases_file).read().splitlines()):
    if not line.strip() or line.startswith("#"):
        continue
    label, value, expected, verdict = line.split("|")
    out, extra = "-", "-"
    judged += verdict != "-"
    triples.append("|".join((value, expected, verdict)))
    if expected != "-":
        out = os.path.join(tmp, "%s-row-%d.txt" % (flag, index))
        task = {"name": "Render the row: " + label,
                "ansible.builtin.template": {"src": row, "dest": out}}
        if value != "unset":
            task["vars"] = {flag: yaml.safe_load(value)}
        tasks.append(task)
    if verdict != "-":
        extra = json.dumps({flag: yaml.safe_load(value)})
    print("|".join((label, out, expected, extra, verdict)))
play = [{"name": "GENIE.AI %s row render" % flag, "hosts": "localhost",
         "connection": "local", "gather_facts": False, "tasks": tasks}]
with open(os.path.join(tmp, flag + "-row.yml"), "w") as fh:
    yaml.safe_dump(play, fh, default_flow_style=False, sort_keys=False)
# An empty table would leave nothing to assert, and the check would pass.
if not tasks or not judged:
    sys.exit("the %s case table renders nothing or judges nothing — the gate would assert nothing" % flag)
# The coupling census pins each table's SIZE and this digest pins its
# CONTENT — the value|row|table triples of the exact rows this generator
# judged, in file order (the labels are prose, excluded). One filter, one
# place: the digest comes from the rows the generator read, never from a
# second pass over the raw file (#3388).
with open(os.path.join(tmp, flag + "-digest.txt"), "w") as fh:
    fh.write(hashlib.sha256(("\n".join(triples) + "\n").encode()).hexdigest() + "\n")
PYEOF
  ansible-playbook -i localhost, "$TMP/$flag-row.yml" > "$TMP/env-row.log" 2>&1 ||
    { tail -20 "$TMP/env-row.log" >&2; fail "the $flag row render failed"; }

  while IFS='|' read -r label out expected extra verdict; do
    if [ "$out" != "-" ]; then
      rendered=$((rendered + 1))
      got=$(grep -c "^${variable}=" "$out" || true)
      if [ "$expected" = "absent" ]; then
        [ "$got" = "0" ] ||
          fail "the $flag row rendered a value for $label (expected absent)"
      else
        [ "$got" = "1" ] ||
          fail "the $flag row rendered $got $variable lines (expected 1) for $label"
        value=$(sed -n "s/^${variable}=//p" "$out")
        [ "$value" = "$expected" ] ||
          fail "the $flag row rendered $variable=$value for $label (expected $expected) — $why"
      fi
    fi
    if [ "$verdict" != "-" ]; then
      # The verdict itself is judged by the BATCHED pass over every
      # coupling's collected cases (#3413) — collect the row, keep counting.
      printf '%s|%s|%s\n' "$flag" "$extra" "$verdict" >> "$TMP/all-verdicts.txt"
      judged=$((judged + 1))
    fi
  done < "$TMP/env-row-cases.psv"
  # The coupling census pins each table's SIZE; the digest pins its
  # CONTENT (written by the generator python above, from the exact rows
  # it judged). A same-count substitution changes the digest, not the
  # size (#3388).
  local digest
  digest=$(cat "$TMP/$flag-digest.txt")
  echo "  $flag -> $variable: $rendered row renders and $judged validation-table verdicts asserted"
  echo "$flag->$variable $rendered $judged $digest" >> "$TMP/couplings.txt"
}

# The accepted spellings, the boolean ones FIRST: they are the ones the old
# row rendered as "True" and handed the entrypoint as PRODUCTION.
check_env_row certbot_staging CERTBOT_STAGING \
  "the consumer compares against the lowercase spelling, so anything else changes what the deployment does" <<'CASES'
an unquoted boolean true|true|true|accept
a quoted true|"true"|true|accept
an unquoted integer 1|1|true|accept
a quoted 1|"1"|true|accept
an unquoted boolean false|false|false|accept
a quoted false|"false"|false|accept
an unquoted integer 0|0|false|accept
a quoted 0|"0"|false|accept
# An unset flag renders no row.
an unset flag|unset|absent|-
# The table refuses what the row is never asked to render.
an unreadable word|"yes"|-|refuse
an empty string|""|-|refuse
CASES

# ---------------------------------------------------------------------------
# 6. The canonical CHAT_STREAMING_ENABLED row (#3142): the backend disables
#    SSE streaming only when the variable is the lowercase literal "false".
#    Ansible renders a YAML boolean `false` as "False", so the row must emit
#    the canonical lowercase spelling whatever the operator wrote (the
#    certbot_staging bug class above). The row is extracted from env.j2 and
#    rendered through a real ansible run.
# ---------------------------------------------------------------------------
check_env_row chat_streaming_enabled CHAT_STREAMING_ENABLED \
  "the backend compares against the lowercase literal, so anything else changes what the deployment does" <<'CASES'
an unset flag|unset|absent|-
an unquoted boolean true|true|true|accept
a quoted true|"true"|true|accept
an unquoted integer 1|1|true|accept
a quoted 1|"1"|true|accept
an unquoted boolean false|false|false|accept
a quoted false|"false"|false|accept
an unquoted integer 0|0|false|accept
a quoted 0|"0"|false|accept
# An empty or an unknown value must not disable streaming silently: the row
# keeps the default on, and the table refuses the value outright.
an empty string|""|absent|refuse
whitespace only|"   "|absent|refuse
# A YAML null is DEFINED: the pre-macro row read it as 'none' (in no
# off-list) and rendered true; the flag01 macro's is not none guard maps
# null to empty_default=none, so neither branch fires and the row stays
# absent — the backend's default (enabled). The play refuses the value
# either way (#3411): the render contract for the null shape is pinned HERE.
a null value|null|absent|refuse
an unknown value|"maybe"|true|refuse
CASES

# ---------------------------------------------------------------------------
# 6b. The canonical 0/1 rows (#3362): okf_enabled, enable_observability and
#     agent_web_search_enabled are SWITCHES the compose side reads as a
#     replica count and the services read as `=== '1'`. A YAML boolean the
#     operator wrote unquoted (`okf_enabled: true`) reaches the template as
#     a BOOLEAN, and Jinja rendered it "True" — a spelling no consumer reads
#     as on. The rows must emit the canonical 1/0 whatever the operator
#     wrote. The five couplings below pin that domain against different
#     flag->variable rows from ONE shared case body: they test the SAME
#     spellings, so a domain change is a one-place edit instead of five
#     copies that drift (a missed copy would silently narrow one coupling's
#     tested domain while no pin moves).
# ---------------------------------------------------------------------------
SWITCH_CASES=$(cat <<'CASESDEF'
an unquoted boolean true|true|1|accept
a quoted true|"true"|1|accept
an unquoted integer 1|1|1|accept
a quoted 1|"1"|1|accept
an unquoted boolean false|false|0|accept
a quoted false|"false"|0|accept
an unquoted integer 0|0|0|accept
a quoted 0|"0"|0|accept
a quoted capital True|"True"|1|accept
a quoted capital False|"False"|0|accept
an unset flag|unset|0|-
# The table refuses what the row is never asked to render.
an unreadable word|"yes"|-|refuse
an empty string|""|0|refuse
CASESDEF
)

check_env_row okf_enabled OKF_ENABLED \
  "the compose replica count and the backend's strict '1' read the canonical spelling, so anything else changes what the deployment does" <<CASES
$SWITCH_CASES
CASES

check_env_row enable_observability ENABLE_OBSERVABILITY \
  "the observability SDKs compare against '1', so anything else changes what the deployment does" <<CASES
$SWITCH_CASES
CASES

check_env_row agent_web_search_enabled AGENT_WEB_SEARCH_ENABLED \
  "the compose replica count reads the canonical spelling, so anything else changes what the deployment does" <<CASES
$SWITCH_CASES
CASES

# The DERIVED row: the pii-service runs when EITHER consumer needs it, so
# the derivation must read the SAME canonical spelling the rows it derives
# from emit — a flag and its derivation that disagree park the sidecar
# while the tier is up (#3362). The helper binds ONE flag (the other
# consumer stays off), which is exactly the agreement to pin.
check_env_row okf_enabled PII_SERVICE_ENABLED \
  "the derivation must follow the flag it derives from, or the sidecar is parked while the tier is up" <<CASES
$SWITCH_CASES
CASES

# The SAME derivation, read from its OTHER leg: the helper binds one flag
# at a time, so the coupling above pins the okf leg's spelling and this
# one pins the agent leg's. A derivation that reads one leg canonically
# and the other raw parks the sidecar while the tier is up — and the raw
# leg is the one a mutation hides, because the other leg's cases still
# pass.
check_env_row agent_web_search_enabled PII_SERVICE_ENABLED \
  "the derivation must follow the flag it derives from, or the sidecar is parked while the tier is up" <<CASES
$SWITCH_CASES
CASES

# The topic-link switch (#3364): the consumer reads "off" only on the exact
# `0` (it defaults ON — every other spelling switches the LLM-cost pass
# back on), so the row must render the canonical 1/0 whatever the operator
# wrote. Unlike the switches above, the row is CONDITIONAL: an unset flag
# renders NO row at all (the consumer's default-on takes over), which the
# `absent` row pins.
check_env_row okf_topic_link_enabled OKF_TOPIC_LINK_ENABLED \
  "the consumer reads off only on the exact 0, so a rendered True would run the pass the operator asked to skip" <<'CASES'
an unquoted boolean true|true|1|accept
a quoted true|"true"|1|accept
an unquoted integer 1|1|1|accept
a quoted 1|"1"|1|accept
an unquoted boolean false|false|0|accept
a quoted false|"false"|0|accept
an unquoted integer 0|0|0|accept
a quoted 0|"0"|0|accept
a quoted capital True|"True"|1|accept
a quoted capital False|"False"|0|accept
an unset flag|unset|absent|-
an unreadable word|"yes"|-|refuse
an empty string|""|1|refuse
whitespace only|"   "|1|refuse
a null value|null|1|refuse
CASES

# ---------------------------------------------------------------------------
# 6c. The canonical TRANSLATION_CACHE and EMAIL_SECURE rows (#3389, #3390):
#     the same class as the switches above, on rows flag never covered. The
#     translation row rendered the group var raw: a YAML boolean `false`
#     fell through the row's own default and rendered ON where the operator
#     wrote off, while `true` rendered "True", a spelling the backend's
#     `=== 'on'` reads as OFF. The email row rendered whatever the operator
#     wrote lower-cased, and its two consumers (the realm's `ssl:` and the
#     compose SMTP pin) disagree on every spelling but the literal
#     `true`/`false`. The rows now render the vocabulary their consumers
#     read — the word forms map by their YAML-1.1 reading — and the
#     validation play refuses every other spelling (both flags are in
#     profile_flag_domains). email_secure came here FROM the rendered-only
#     list (#3408): this table IS the wider mapping that table's comment
#     deferred to, so the 1 / 0 / quoted-word spellings it refused now
#     render the canonical pair and the flag reads them through the gate
#     census.
# ---------------------------------------------------------------------------
check_env_row translation_cache TRANSLATION_CACHE \
  "the backend compares against the fixed on/off vocabulary, so anything else changes what the deployment does" <<'CASES'
an unquoted boolean true|true|on|accept
a quoted true|"true"|on|accept
an unquoted integer 1|1|on|accept
a quoted 1|"1"|on|accept
an unquoted boolean false|false|off|accept
a quoted false|"false"|off|accept
an unquoted integer 0|0|off|accept
a quoted 0|"0"|off|accept
a quoted capital True|"True"|on|accept
a quoted capital False|"False"|off|accept
a quoted yes|"yes"|on|accept
a quoted no|"no"|off|accept
a quoted on|"on"|on|accept
a quoted off|"off"|off|accept
# An unset flag renders the documented default (on), like an emptied one.
an unset flag|unset|on|-
# The table refuses what the row is never asked to interpret.
an unreadable value|"maybe"|on|refuse
an empty string|""|on|refuse
CASES

check_env_row email_secure EMAIL_SECURE \
  "the realm's ssl: and the compose SMTP pin share only the true/false pair, so anything else makes the two consumers disagree" <<'CASES'
an unset flag|unset|false|-
an unquoted boolean true|true|true|accept
a quoted true|"true"|true|accept
an unquoted integer 1|1|true|accept
a quoted 1|"1"|true|accept
an unquoted boolean false|false|false|accept
a quoted false|"false"|false|accept
an unquoted integer 0|0|false|accept
a quoted 0|"0"|false|accept
a quoted capital True|"True"|true|accept
a quoted capital False|"False"|false|accept
a quoted yes|"yes"|true|accept
a quoted no|"no"|false|accept
a quoted on|"on"|true|accept
a quoted off|"off"|false|accept
an unreadable value|"maybe"|true|refuse
an empty string|""|false|refuse
CASES

# The verdict side runs ONCE over every coupling's collected cases (#3413),
# before the census that pins them.
judge_verdicts

# The COUPLINGS are pinned like the expressions: the flag -> variable rows
# this script renders, and the size of each table. Deleting a coupling, or
# dropping the rows that pin a spelling, narrows the coverage in silence —
# the gate stays green over a defect it no longer probes.
python3 - "$TMP/couplings.txt" "$EXPECTED_COUPLINGS" "$EXPECTED_RENDERED_ONLY" <<'PYEOF'
import json, sys
seen = {}
for line in open(sys.argv[1]):
    name, rendered, judged, digest = line.split()
    seen[name] = [int(rendered), int(judged), digest]
expected = json.loads(sys.argv[2])
# A pinned rendered-only flag must carry a row check: a domain entry whose
# value nothing renders is dead enforcement, and a check_env_row coupling
# is what proves the template row exists (the check refuses a missing row).
missing_rows = [f for f in json.loads(sys.argv[3])
                if not any(name.startswith(f + "->") for name in expected)]
if missing_rows:
    print("FAIL: %s is pinned as rendered-only but no row check pins its "
          "spelling — add a check_env_row coupling for it (the row itself "
          "must exist in env.j2, or the check refuses)" % missing_rows,
          file=sys.stderr)
    sys.exit(1)
diffs = []
for name in sorted(set(expected) | set(seen)):
    want, got = expected.get(name), seen.get(name)
    if want == got:
        continue
    if want is None:
        diffs.append("%s is not pinned (it rendered %d rows / %d verdicts)"
                     % (name, got[0], got[1]))
    elif got is None:
        diffs.append("%s is absent (pinned %d rows / %d verdicts)"
                     % (name, want[0], want[1]))
    elif (want[0], want[1]) != (got[0], got[1]):
        diffs.append("%s renders %d rows / %d verdicts (pinned %d / %d)"
                     % (name, got[0], got[1], want[0], want[1]))
    else:
        diffs.append("%s renders the pinned %d rows / %d verdicts over a DIFFERENT "
                     "case set — the same-count substitution the size pin cannot "
                     "see: digest %s (pinned %s)"
                     % (name, got[0], got[1], got[2], want[2]))
if diffs:
    print("FAIL: the coupling census drifted — %s. Update EXPECTED_COUPLINGS in "
          "this header with the change." % "; ".join(diffs), file=sys.stderr)
    sys.exit(1)
PYEOF

# ---------------------------------------------------------------------------
# 7. The agent secrets' vault assert. The agent tier is always on and its
#    services refuse an empty audit key or store password at runtime, so
#    deploy.yml's vault assert must refuse a null and a blank value. env.j2
#    renders a null as an EMPTY row, while inside an expression `None |
#    trim` is the text "None" and `None | default('')` stays None: a
#    predicate that reads correctly PASSES a null secret. The two conditions
#    are therefore EXTRACTED from the task (the first task of that name is
#    the one read) and rendered through a real ansible run for every input
#    class, an unset variable included.
# ---------------------------------------------------------------------------
python3 - "$DEPLOY" "$TMP" <<'PYEOF'
import sys, yaml
deploy, tmp = sys.argv[1], sys.argv[2]
doc = yaml.safe_load(open(deploy))
task = None
def walk(steps):
    global task
    for step in steps or []:
        if not isinstance(step, dict):
            continue
        if task is None and step.get("name") == "Validate required vault variables":
            task = step
        for key in ("block", "rescue", "always"):
            walk(step.get(key))
for play in doc:
    for key in ("pre_tasks", "tasks", "post_tasks"):
        walk(play.get(key))
if task is None:
    sys.exit("could not find the 'Validate required vault variables' task in %s" % deploy)
that = (task.get("ansible.builtin.assert") or task.get("assert") or {}).get("that") or []
# the valued inputs, in the order the verdicts are read back
cases = (("null", "null"), ('""', "empty"), ('"   "', "blank"),
         ('" abc "', "spaced"), ('"abc"', "plain"))
lines = ["- name: GENIE.AI agent-secret vault-assert render", "  hosts: localhost",
         "  connection: local", "  gather_facts: false", "  tasks:"]
for secret in ("agent_audit_key", "agent_arango_password"):
    hits = [c for c in that if c.split(" ")[0] == secret]
    if len(hits) != 1:
        sys.exit("expected exactly one vault-assert condition on %s in %s, found %d"
                 % (secret, deploy, len(hits)))
    for value, label in cases:
        lines += ["    - name: %s %s" % (secret, label),
                  "      ansible.builtin.set_fact:",
                  '        _verdicts: "{{ _verdicts | default([]) + [%s] }}"' % hits[0],
                  "      vars:",
                  "        %s: %s" % (secret, value)]
    # A task without `vars:` leaves the secret undefined in the play.
    lines += ["    - name: %s unset" % secret,
              "      ansible.builtin.set_fact:",
              '        _verdicts: "{{ _verdicts | default([]) + [%s] }}"' % hits[0]]
lines += ["    - name: Persist the verdicts",
          "      ansible.builtin.copy:",
          '        content: "{{ _verdicts | to_json }}\\n"',
          '        dest: "{{ verdict_out }}"']
with open(tmp + "/vault.yml", "w") as fh:
    fh.write("\n".join(lines) + "\n")
PYEOF

ansible-playbook -i localhost, "$TMP/vault.yml" -e "verdict_out=$TMP/vault-verdicts.txt" \
  > "$TMP/vault.log" 2>&1 ||
  { tail -20 "$TMP/vault.log" >&2; fail "the agent-secret vault-assert render failed"; }

python3 - "$TMP/vault-verdicts.txt" <<'PYEOF'
import json, sys
verdicts = json.loads(open(sys.argv[1]).read())
# per secret: null, empty, blank and unset are REFUSED; a spaced and a plain value are accepted
expected = [False, False, False, True, True, False] * 2
if verdicts != expected:
    sys.exit("FAIL: the vault assert does not judge the agent secrets by what env.j2 renders — "
             "verdicts %s, expected %s (per secret, in this order: null, empty, blank, spaced, "
             "plain, unset). A null secret renders an EMPTY row: the assert must refuse it "
             "explicitly, never by reading its type or trusting `| default('')`." % (verdicts, expected))
PYEOF

echo "OK: $EXPR_COUNT gate expressions gate identically in the quoted, the unquoted, the boolean and the quoted-word spelling (every flag alone and in bulk);"
echo "OK: the accepted-value patterns match the pinned census, the rendered-only flag set is exactly the pinned one, and the email_secure row renders the lowercase spelling the realm reads;"
echo "OK: the compose-profile list renders the okf profile iff okf_enabled=1 (every spelling);"
echo "OK: the validation play refuses an uninterpretable or empty value, naming the flag, and accepts the unquoted integer and the unset flag;"
echo "OK: the certbot_staging row renders the canonical value under every accepted spelling (booleans included);"
echo "OK: the validation table and the certbot_staging row accept and refuse the same spellings;"
echo "OK: the chat_streaming_enabled row renders the canonical lowercase value under every spelling (booleans included), and the validation table agrees with it;"
echo "OK: the translation_cache row renders the on/off vocabulary the backend reads under every accepted spelling (booleans, word forms and capitals included), and the validation table agrees with it;"
echo "OK: the email_secure row renders the true/false pair both SMTP consumers share under every accepted spelling (word forms included), and the validation table agrees with it;"
echo "OK: the agent-secret vault assert refuses an unset, a null, an empty and a blank secret and accepts a usable one (rendered through ansible)."
