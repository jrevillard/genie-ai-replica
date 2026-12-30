# Copyright (c) 2024-2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
#
# OVERRIDE build-patches.comps_dataprep_utils_logging_patch | disposition: still-needed | reason: upstream comps/dataprep/src/utils.py (v1.5) ships 15 print() calls that reach the container console on the standard-loader path (.doc/.ppt and the crawl/download helpers) — route them through the module's existing CustomLogger, extending the #514 print ban to the vendored half (issue #1662) | test: tests/test_comps_dataprep_utils_logging_patch.py  # noqa: E501

"""comps_dataprep_utils_logging_patch.py — route the vendored comps
``dataprep/src/utils.py`` prints through the module's own ``CustomLogger``.

THE DEFECT (issue #1662)
------------------------
The dataprep image copies the whole upstream OPEA tree
(``COPY --from=opea_base /src/comps/ /app/comps/``) and overwrites only the
files this repository owns. Upstream ``comps/dataprep/src/utils.py`` (v1.5)
ships with 15 bare ``print()`` calls, and the repo's
``genieai_dataprep_utils.py`` imports its ``document_loader`` at runtime:

    from comps.dataprep.src.utils import document_loader as origin_document_loader

The path is production-reachable: a ``.doc``/``.ppt`` upload (absent from
DOCLING_SUPPORTED_EXTENSIONS) is routed to the standard loader, whose
``load_doc``/``load_ppt`` print conversion progress raw to the container
console — and the module's crawl/download helpers print fetch failures and
debug dumps the same way. A ``print()`` bypasses the whole structured log
path (python logging -> stdout -> fluentd driver -> OTel collector ->
VictoriaLogs): no level, no logger name, no severity in the admin logs UI,
and the repository-wide AST guard cannot ever catch it because the vendored
file is not in the repo. Issue #514 removed the prints from the repository's
own dataprep code; this patch does the same for the vendored half.

THE FIX
-------
Each of the 15 calls becomes ``logger.<level>(...)`` on the module's
existing ``CustomLogger("prepare_doc_util")`` (utils.py:50). Levels follow
the message semantics: progress -> info, fetch/download/write failures ->
warning, raw debug dumps -> info (the comps CustomLogger pins its logger at
INFO with propagate=False, so a debug call would never emit — see
comps/cores/mega/logger.py).

ARGS ARE PRE-FORMATTED, NOT CARRIED OVER. The comps CustomLogger methods are
``functools.partial(self.log_message, level)`` with
``log_message(self, log_level, msg)`` — no ``*args`` — so a printf-style
call (``logger.warning("fail to fetch %s", url)``) would raise TypeError at
call time. The multi-argument print sites are therefore rewritten to
f-strings that format at the call site (under ``print()`` those extra
positional args were space-joined and the placeholders never substituted,
so the messages were broken before the patch too).

WIRING. The repo's ``genieai_dataprep_utils.py`` wires the logger name
"prepare_doc_util" into the trace + JSON envelope (setup_trace_logging /
setup_json_logging) — without that, these records would reach VictoriaLogs
in the OPEA bracket format with severity Unspecified, the same admin-logs
defect this patch exists to remove.

THREE OUTCOMES, NEVER A SILENT NO-OP
------------------------------------
1. unpatched      -> rewrite all 15 sites, compile-check, re-read and verify
2. already patched -> idempotent no-op, exit 0 (upstream bump re-ships the
   file unpatched; the next build re-applies)
3. anything else  -> ``SystemExit`` so the IMAGE BUILD FAILS LOUDLY rather
   than shipping an image that still prints (a drifted or grown upstream
   file needs the table re-derived — the same fail-loud contract the
   retired ``unstructured_html_pi_patch.py`` ran under (deleted at #3155:
   both locks pin unstructured 0.27.37, where the fix is native)
"""

import ast
import re
import sys
from pathlib import Path

DEFAULT_TARGET = Path("/app/comps/dataprep/src/utils.py")

# (print-call arguments between `print(` and `)`, level, replacement
# arguments or None to keep verbatim). Content-matched so indentation is
# captured and reapplied, and reflow-tolerant the way the retired
# unstructured_html_pi_patch.py was. Multi-argument sites carry an f-string
# replacement: the comps CustomLogger's log_message(self, log_level, msg)
# takes no extra args (see the docstring), and under print() those extra
# positional args were space-joined with the placeholders never substituted.
# The two raw dumps log at info: the CustomLogger pins its logger at INFO,
# so debug would never emit.
SITES = [
    (r'f"{name} started ..."', "info", None),
    (r"""f'{"  " * Timer.level}{self.name} took {timeit.default_timer() - self.start} sec'""", "info", None),
    (r'"Converting doc file to docx file..."', "info", None),
    (r'"Converted doc file to docx file."', "info", None),
    (r'"Converting ppt file to pptx file..."', "info", None),
    (r'"Converted ppt file to pptx file."', "info", None),
    (
        r'"fail to fetch %s, response status code: %s", url, response.status_code',
        "warning",
        r'f"fail to fetch {url}, response status code: {response.status_code}"',
    ),
    (r'"fail to fetch %s, caused by %s", url, e', "warning", r'f"fail to fetch {url}, caused by {e}"'),
    (r'"current depth %s...", depth', "info", r'f"current depth {depth}..."'),
    (r'"download %s into %s...", url, file_name', "info", r'f"download {url} into {file_name}..."'),
    (r'"fail to download %s, caused by %s", url, e', "warning", r'f"fail to download {url}, caused by {e}"'),
    (r'"The given link/str {} cannot be parsed.".format(link)', "warning", None),
    (r'"response", response', "info", r'f"response {response}"'),
    (r'f"Write file failed. Exception: {e}"', "warning", None),
    (r'f"except patterns: {except_patterns}"', "info", None),
]


# Any bare print CALL left in the file — the guard for upstream lines the
# table does not know about. AST-based, not a text regex, for the same
# reason the repository's own print ban is (tests/test_dataprep_logging.py):
# a `print(` that is not a call — a usage example in a docstring whose
# continuation line begins with it, prose in a comment — is not a logging
# call and must not abort the build as a phantom upstream print. A file
# that does not parse cannot be patched safely either: the SyntaxError
# becomes the same fail-loud guard message as any other drift.
def _parse(source: str, path: Path) -> ast.Module:
    """Parse *source*, turning a SyntaxError into the fail-loud guard convention."""
    try:
        return ast.parse(source)
    except SyntaxError as exc:
        raise SystemExit(
            f"ASSERT-ON-PATCH GUARD FAILED: {path} does not parse (line {exc.lineno}): {exc.msg} — "
            f"upstream shipped a file the patcher cannot safely rewrite."
        ) from exc


def _print_call_lines(tree: ast.Module) -> list[int]:
    """Line numbers of the `print(...)` / `builtins.print(...)` calls in *tree*."""

    def _is_print_reference(func: ast.expr) -> bool:
        if isinstance(func, ast.Name):
            return func.id == "print"
        return (
            isinstance(func, ast.Attribute)
            and func.attr == "print"
            and isinstance(func.value, ast.Name)
            and func.value.id == "builtins"
        )

    return [node.lineno for node in ast.walk(tree) if isinstance(node, ast.Call) and _is_print_reference(node.func)]


def target_path() -> Path:
    """The vendored utils.py in the image; argv[1] overrides it for a manual run
    against a different target (the tests call apply_patch() with explicit paths)."""
    if len(sys.argv) > 1:
        return Path(sys.argv[1])
    return DEFAULT_TARGET


def _read(path: Path) -> str:
    """Read WITHOUT newline translation (the retired unstructured_html_pi_patch.py did the same)."""
    with path.open("r", encoding="utf-8", newline="") as handle:
        return handle.read()


def _write(path: Path, text: str) -> None:
    with path.open("w", encoding="utf-8", newline="") as handle:
        handle.write(text)


def apply_patch(path: Path) -> str:
    """Patch, verify idempotently, or fail loudly. Returns a short outcome label."""
    if not path.is_file():
        raise SystemExit(f"ASSERT-ON-PATCH GUARD FAILED: {path} does not exist")

    text = _read(path)
    tree = _parse(text, path)
    # The rewrite targets the module's `logger` name AND the wiring contract:
    # the repo's genieai_dataprep_utils.py wires the logger NAME
    # "prepare_doc_util" into the trace + JSON envelope, so an upstream
    # rename of either the symbol or the name string would silently rebuild
    # the defect this patch removes — a renamed symbol NameErrors at the
    # first rewritten call; a renamed name string leaves the rewritten
    # records wired to nothing (severity Unspecified again), with every
    # site still matching and the build passing. Anchor the rewrite on the
    # actual module-level statement (utils.py:50), checked on the AST body —
    # a column-0 text match could also be satisfied by the same line sitting
    # inside a docstring, while the rewritten call sites (module-level
    # functions) would NameError on the real assignment being gone.
    has_wired_assignment = any(
        isinstance(node, ast.Assign)
        and isinstance(node.targets[0], ast.Name)
        and node.targets[0].id == "logger"
        and isinstance(node.value, ast.Call)
        and isinstance(node.value.func, ast.Name)
        and node.value.func.id == "CustomLogger"
        and node.value.args
        and isinstance(node.value.args[0], ast.Constant)
        and node.value.args[0].value == "prepare_doc_util"
        for node in tree.body
    )
    if not has_wired_assignment:
        raise SystemExit(
            f'ASSERT-ON-PATCH GUARD FAILED: no module-level `logger = CustomLogger("prepare_doc_util")` found '
            f"in {path} — "
            f"the rewrite targets that instance and the repo wires it by that name. Upstream renamed the "
            f"symbol, the logger name string, or moved the assignment out of module scope: re-derive the "
            f"site table, update the wiring in "
            f"genieai_dataprep_utils.py, and update genie-ai-overlay/OVERRIDES.yaml."
        )
    patched_call_counts = 0
    for args, level, override in SITES:
        effective_args = override if override is not None else args
        patched_call = f"logger.{level}({effective_args})"
        if re.search(r"^[ \t]*" + re.escape(patched_call) + r"[ \t\r]*$", text, re.MULTILINE):
            patched_call_counts += 1
            continue
        pattern = re.compile(
            r"^(?P<indent>[ \t]*)print\(" + re.escape(args) + r"\)(?P<eol>[ \t\r]*)$",
            re.MULTILINE,
        )
        found = len(pattern.findall(text))
        if found != 1:
            raise SystemExit(
                f"ASSERT-ON-PATCH GUARD FAILED: expected exactly one `print({args})` in {path}, found {found}. "
                f"Upstream restructured comps/dataprep/src/utils.py — re-derive the site table for the new "
                f"version and update genie-ai-overlay/OVERRIDES.yaml."
            )
        # Re-emit the matched indent AND the matched line ending: dropping
        # the trailing CR would silently rewrite a CRLF file's line terminator.
        text = pattern.sub(lambda m, call=patched_call: f"{m.group('indent')}{call}{m.group('eol')}", text)

    if patched_call_counts == len(SITES):
        leftovers = _print_call_lines(tree)
        if leftovers:
            raise SystemExit(
                f"ASSERT-ON-PATCH GUARD FAILED: all known sites are logger calls but unexpected `print(` "
                f"call(s) survive at {path}:{','.join(map(str, leftovers))} — upstream grew a new print; "
                f"add it to the site table."
            )
        return "already-patched"

    # Compile the edited source BEFORE writing it, so a syntactically botched
    # edit can never reach disk.
    compile(text, str(path), "exec")
    _write(path, text)
    # Re-read: the file on disk is the artefact that ships, so verify THAT —
    # this scan also catches a print call the table does not know (same
    # failure as the already-patched branch's self-check, which returns
    # before any write and must therefore test itself). A failed build
    # discards the Docker layer, so this message is the operator's only
    # diagnostic: name the surviving print and the remedy, like every other
    # guard here.
    post = _read(path)
    leftovers = _print_call_lines(_parse(post, path))
    if leftovers:
        raise SystemExit(
            f"ASSERT-ON-PATCH GUARD FAILED: an unexpected `print(` call survives at "
            f"{path}:{','.join(map(str, leftovers))} after patching — upstream grew a print the table "
            f"does not know; add it to the site table."
        )
    return "patched"


def main() -> int:
    path = target_path()
    outcome = apply_patch(path)
    print(f"comps_dataprep_utils_logging_patch: {outcome} {path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
