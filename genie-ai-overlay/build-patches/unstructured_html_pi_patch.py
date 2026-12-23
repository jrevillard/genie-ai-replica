# Copyright (c) 2024-2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
#
# OVERRIDE build-patches.unstructured_html_pi_patch | disposition: still-needed | reason: XML processing instructions crash unstructured 0.18.32 - 0.27.6 (remove_pis native from 0.27.8; re-verified live 2026-12-23 on 0.24.0 + lock-pinned lxml 5.4.0 with the constructor reverted). Slim pin is 0.27.37 since #3154 (first release with filelock >= 4.2.1 AND the recognized constructor line — the line survives through 0.27.39, 0.27.40 renames it): remove_pis native there, the patcher's exact-line case-2 verdict no-ops gracefully (verified live); the patch stays needed for the FAT lock's 0.18.32 | test: tests/test_unstructured_pi_patch.py  # noqa: E501

"""unstructured_html_pi_patch.py — stop XML processing instructions from
crashing ``unstructured.partition.html`` on the markdown ingestion path.

THE DEFECT (measured 2026-10-13 on the running local stack)
--------------------------------------------------------
A single concept failed ingestion with:

    Ingestion Error: 'lxml.etree._ProcessingInstruction' object has no
    attribute 'is_phrasing'

``unstructured/partition/html/parser.py:929`` builds the package's only
``etree.HTMLParser(remove_comments=True)``. Immediately after, at line 933, an
``ElementNamespaceClassLookup(fallback)`` registers GENIE's ``Flow``/``Phrasing``
classes for ``_Element`` SUBCLASSES only. An XML processing-instruction node —
an ``_Element`` that is not an ``ElementBase`` — therefore falls through to
lxml's bare class, which has no ``is_phrasing``. Three traversal sites share
that wrong assumption: lines 423, 628 and 750.

On our path this is reachable from ordinary content: ``partition_md`` renders
markdown to an HTML STRING (``md.py:76``) and hands it to ``partition_html``
(``md.py:78``). Python-Markdown passes a literal ``<?xml ... ?>`` line through
unescaped, so any source document that *teaches XML declarations* crashes the
documenter. ``PDS4_DPH_1.26.0.pdf`` does exactly that across 13 of its 155
pages, and its two affected concepts (438 and 231,890 chars) silently never
reach RAG.

WHY NOT A DOWNGRADE OR A SITE GUARD
-----------------------------------
* lxml 4.9.4 and 5.4.0 emit the identical PI node and fail identically —
  measured side by side, so version arithmetic cannot fix this.
* Guarding line 423 alone leaves 5 of 13 PI-bearing documents still crashing at
  lines 628/750, and a break-style guard merely relocates the failure to the
  ``assert not q[0].is_phrasing`` at line 360.
* Sanitising ``<?``/``<!--`` in OUR boundary deletes legitimate content: inside
  a fenced code block a comment is literal TEXT, not an HTML node, so a
  balance-checked DELETE branch strips document content that never crashed.

THE FIX
-------
This is upstream's own repair. ``unstructured`` added ``remove_pis=True`` to
that same constructor in **0.27.8** (absent in 0.18.32 - 0.27.6, present from
0.27.8), with a commit note naming this exact AttributeError as upstream issue
**#4358**. The slim pin moved to 0.27.37 with #3154 (see STATUS BY PIN
below — remove_pis is native there, so the slim build no longer applies
this argument); the single constructor argument is applied for the FAT
lock's 0.18.32, whose parser.py:929 carries the bare constructor, and
for any pin in 0.18.32 - 0.27.6 the two variants could share.

STATUS BY PIN (all measured 2026-12-23, live, on the lock-pinned lxml
5.4.0): the crash IS present on 0.18.32 and on every pin below 0.27.8
(remove_pis lands upstream in 0.27.8, ending the crash there) — with
the argument reverted in memory on
0.24.0, ``partition_html`` on a PI-bearing document fails with the
identical ``'lxml.etree._ProcessingInstruction' object has no attribute
'is_phrasing'``. The 0.19-0.24 span reworked ``partition/html`` into a
package, but the vulnerable traversal sites survived it (10
``is_phrasing`` sites remain in 0.24.0's parser.py). The slim pin is
**0.27.37** since #3154 — the FIRST release satisfying both criteria:
it relaxes filelock to >= 4.2.1 (every release that DECLARES the
filelock constraint caps it <4 — verified 0.23.0-0.27.36; 0.18.32
declares none — and that cap forced the slim lock into CVE-2026-112940's
vulnerable range and re-gated the MR under the security policy), and it
still keeps the exact constructor line this patcher recognizes. 0.27.8+
carries ``remove_pis`` natively, so on the slim side this patch's
exact-line verdict no-ops gracefully (case 2, verified live on the
installed 0.27.37). The patch stays REQUIRED for the FAT lock's
0.18.32, which builds from this same Dockerfile. The recognized line
survives through 0.27.39; 0.27.40 renames the constructor (``parser =
etree.HTMLParser(..., huge_tree=...)``), which lands in case 3 (loud
build failure) — re-derive the patch before any pin move past 0.27.39.
(Measurement trap, recorded so it is not repeated: on a floating
lxml >= 6 the HTML parser no longer constructs PI nodes at all, so an
unpatched parser partitions "cleanly" and the crash looks absent —
validate on the lock-pinned lxml, which is what the image installs.)

Patching the CONSTRUCTION SITE rather than any traversal site makes the module
correct by construction: ``partition.py:17`` binds the name by import and both
``etree.fromstring`` call sites inherit it. There is no next unguarded
attribute for a crash to relocate into.

Measured: 13/13 PI cases pass, and 0 changed outputs across a 138-document
corpus of previously-parsing input.

THREE OUTCOMES, NEVER A SILENT NO-OP
------------------------------------
1. unpatched  -> patch, then RE-READ and verify the on-disk post-state
2. carries the EXACT patched constructor -> idempotent no-op, exit 0 (graceful
   once the pin crosses 0.27.8 and this becomes obsolete-remove)
3. anything else -> ``SystemExit`` so the IMAGE BUILD FAILS LOUDLY rather than
   shipping an image with the crash still present. A file that merely MENTIONS
   remove_pis (a prose citation) without the constructor line is case 3, not
   case 2.
"""

import importlib.metadata
import re
import site
import sys
from pathlib import Path

# The exact line upstream rewrote, matched on CONTENT with the indentation
# captured and reapplied.
#
# WHY NOT A LITERAL WITH HARDCODED INDENT: verified against the installed file
# in the running dataprep image (2026-10-13), line 929 sits at COLUMN 0 —
#     html_parser = etree.HTMLParser(remove_comments=True)
# A literal carrying 4 spaces of assumed indent would never match, the guard
# would fire, and the IMAGE BUILD WOULD FAIL. Matching on content while
# preserving the file's own indentation is both correct and reflow-tolerant.
UNPATCHED_RE = re.compile(
    r"^(?P<indent>[ \t]*)html_parser = etree\.HTMLParser\(remove_comments=True\)(?P<eol>[ \t\r]*)$",
    re.MULTILINE,
)
PATCHED_RE = re.compile(
    r"^(?P<indent>[ \t]*)html_parser = etree\.HTMLParser\(remove_comments=True, remove_pis=True\)(?P<eol>[ \t\r]*)$",
    re.MULTILINE,
)


def parser_path() -> Path:
    """Resolve the installed parser.py via the running interpreter.

    site.getsitepackages() keeps this correct across python3.x layouts instead
    of hardcoding a versioned directory. argv[1] overrides it for tests.
    """
    if len(sys.argv) > 1:
        return Path(sys.argv[1])
    return Path(site.getsitepackages()[0]) / "unstructured" / "partition" / "html" / "parser.py"


def installed_version() -> str:
    """Version banner without importing the package (no side effects, no network)."""
    try:
        return importlib.metadata.version("unstructured")
    except importlib.metadata.PackageNotFoundError:
        return "unknown"


def _read(path: Path) -> str:
    """Read WITHOUT newline translation.

    ``open()`` defaults to newline=None, which translates CRLF on read and
    rewrites LF as os.linesep on write. On Windows that silently converted all
    1018 lines of the real parser.py to CRLF during a dry run, making a
    one-line patch look like a whole-file rewrite. newline="" passes line
    endings through untouched, so the patch is byte-identical apart from the
    constructor — on any host.
    """
    with path.open("r", encoding="utf-8", newline="") as handle:
        return handle.read()


def _write(path: Path, text: str) -> None:
    with path.open("w", encoding="utf-8", newline="") as handle:
        handle.write(text)


def apply_patch(path: Path) -> str:
    """Patch, verify idempotently, or fail loudly. Returns a short outcome label."""
    if not path.is_file():
        raise SystemExit(f"ASSERT-ON-PATCH GUARD FAILED: {path} does not exist")

    original = _read(path)

    matches = list(UNPATCHED_RE.finditer(original))
    if matches:
        if len(matches) != 1:
            raise SystemExit(
                f"ASSERT-ON-PATCH GUARD FAILED: expected exactly one unpatched constructor in {path}, "
                f"found {len(matches)}"
            )
        # Re-emit the matched indent AND the matched line ending: dropping the
        # trailing CR would silently rewrite a CRLF file's line terminator.
        patched = UNPATCHED_RE.sub(
            lambda m: (
                f"{m.group('indent')}html_parser = "
                f"etree.HTMLParser(remove_comments=True, remove_pis=True){m.group('eol')}"
            ),
            original,
            count=1,
        )
        # Compile the edited source BEFORE writing it, so a botched edit can
        # never reach disk.
        compile(patched, str(path), "exec")
        _write(path, patched)
        # Re-read: the file on disk is the artefact that ships, so verify THAT.
        post = _read(path)
        if not PATCHED_RE.search(post) or UNPATCHED_RE.search(post):
            raise SystemExit(f"ASSERT-ON-PATCH GUARD FAILED: post-write verification failed for {path}")
        return "patched"

    # The graceful verdict keys on the EXACT patched constructor line, not on
    # any mention of remove_pis anywhere in the file: a restructured parser.py
    # that cites remove_pis in prose (upstream's own #4358 commit-note style)
    # while keeping a differently-shaped constructor must FAIL the build, not
    # sail through as a silent no-op.
    if PATCHED_RE.search(original):
        return "already-patched"

    raise SystemExit(
        f"ASSERT-ON-PATCH GUARD FAILED: upstream restructured partition/html/parser.py in "
        f"unstructured {installed_version()}. Expected either\n"
        f"  html_parser = etree.HTMLParser(remove_comments=True)\n"
        f"or the exact already-patched constructor\n"
        f"  html_parser = etree.HTMLParser(remove_comments=True, remove_pis=True)\n"
        f"(a file that merely mentions remove_pis without that constructor line does NOT "
        f"count) — re-derive the patch "
        f"for {installed_version()} and update genie-ai-overlay/OVERRIDES.yaml."
    )


def main() -> int:
    path = parser_path()
    outcome = apply_patch(path)
    print(f"unstructured_html_pi_patch: {outcome} {path} (unstructured {installed_version()})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
