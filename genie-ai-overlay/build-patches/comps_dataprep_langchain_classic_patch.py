# Copyright (c) 2024-2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
#
# OVERRIDE build-patches.comps_dataprep_langchain_classic_patch | disposition: still-needed | reason: the dataprep SLIM lock moved to the langchain 1.x line (#3170, wave W-A222), which split the legacy chain/splitter modules out of the `langchain` package into langchain-classic / langchain-text-splitters — upstream comps v1.5 still imports them from the pre-split paths (`from langchain import LLMChain, PromptTemplate` at utils.py:39, `from langchain.text_splitter import RecursiveCharacterTextSplitter` at utils.py and integrations/arangodb.py), and the repo imports both modules at boot (`from comps.dataprep.src.utils import document_loader`, `from comps.dataprep.src.integrations.arangodb import OpeaArangoDataprep`), so the vendored imports would ImportError at service start on the 1.x locks; the patcher rewrites the three sites onto the 1.x import paths at image build time, gated on langchain 1.x presence (probed via langchain_classic) and since #3155 it applies on BOTH locks (the fat lock regenerated onto the 1.x family too — langchain 1.7.1 + langchain-classic 1.1.0 — so the probe passes everywhere; the gate remains as fail-loud armor for a future 0.3.x lock) | test: tests/test_comps_dataprep_langchain_classic_patch.py  # noqa: E501

"""comps_dataprep_langchain_classic_patch.py — rewrite the vendored comps
langchain legacy imports onto the langchain 1.x paths.

THE DEFECT (#3170)
------------------
The dataprep SLIM lock moved to the langchain 1.x line (issue
#3170, wave W-A222) because four CVE advisories are fixed only there
(langchain-core >= 1.2.22, langchain-openai >= 1.1.14,
langchain-text-splitters >= 1.1.2) and the 0.3.x line caps
langchain-core < 0.4.0. On the 1.x line the `langchain` package no
longer ships the legacy chain and splitter modules: they moved to the
separate `langchain-classic` distribution (imported as
``langchain_classic``) and to ``langchain_text_splitters`` —
https://python.langchain.com/docs/releases/langchain-v1/ documents the
split and the `from langchain.chains import ...` ->
`from langchain_classic.chains import ...` mapping.

Upstream comps v1.5 predates the split and still imports the legacy
paths; the dataprep image copies the whole upstream tree
(``COPY --from=opea_base /src/comps/ /app/comps/``) and the repo imports
both vendored modules at boot:

    from comps.dataprep.src.utils import document_loader            # genieai_dataprep_utils.py
    from comps.dataprep.src.integrations.arangodb import OpeaArangoDataprep   # genieai_dataprep_arangodb.py

so the vendored imports run on every service start and would raise
ModuleNotFoundError on the 1.x locks. The vendored files are not in this
repository, so the rewrite happens at image build time, like the sibling
comps patchers.

THE SITES (comps v1.5, content-anchored)
----------------------------------------
- comps/dataprep/src/utils.py:39 (module level — boot path)
      ``from langchain import LLMChain, PromptTemplate``
      -> ``from langchain_classic.chains import LLMChain``
      +  ``from langchain_core.prompts import PromptTemplate``
      PromptTemplate has always lived in langchain_core.prompts; only
      LLMChain needed the classic module.
- comps/dataprep/src/utils.py:714 (inside load_html_content — lazy)
      ``from langchain.text_splitter import RecursiveCharacterTextSplitter``
      -> ``from langchain_text_splitters import RecursiveCharacterTextSplitter``
- comps/dataprep/src/integrations/arangodb.py:11 (module level — boot path)
      same text_splitter rewrite.

The class API is unchanged by the move (LLMChain on 1.x classic keeps
its 0.3 constructor; RecursiveCharacterTextSplitter is the same class),
so only the import lines move.

THREE OUTCOMES, NEVER A SILENT NO-OP
------------------------------------
1. unpatched       -> rewrite all three sites, compile-check, verify
2. already patched -> idempotent no-op, exit 0 (an upstream bump re-ships
   the file unpatched; the next build re-applies)
3. anything else   -> ``SystemExit`` so the IMAGE BUILD FAILS LOUDLY
   rather than shipping an image that ImportErrors at boot (same
   contract as the sibling comps patchers). The post-patch sweep also
   aborts if ANY other ``from langchain ...`` / ``import langchain.x``
   legacy import survives in the two patched files — one the table does
   not know about would crash the boot the same way.

VARIANT GATE. The patch runs ONLY where the langchain 1.x line is
actually installed — probed via ``langchain_classic`` (the distribution
the rewrite targets). Since #3155 BOTH locks carry the 1.x family (the
fat lock regenerated onto langchain 1.7.1 + langchain-classic 1.1.0),
so the gate passes and the patch applies on every built image today;
it remains as fail-loud armor for a future lock that ships 0.3.x: where
classic is absent AND the bare ``langchain`` package is present, the
vendored legacy imports are still valid on the installed 0.3.x line and
the patcher skips itself with a printed reason (never silently). Where
NEITHER is importable, nothing can satisfy the vendored imports and the
build fails loudly.
"""

import importlib.util
import re
from pathlib import Path

UTILS_TARGET = Path("/app/comps/dataprep/src/utils.py")
ARANGODB_TARGET = Path("/app/comps/dataprep/src/integrations/arangodb.py")

# (exact legacy line, its replacement lines). Content-matched, so the
# surrounding indentation of the lazy site is captured and reapplied, and
# the re-emitted line ending preserves CRLF files byte-for-byte (see the
# sibling patchers' newline contract).
SITES: dict[Path, list[tuple[str, str]]] = {
    UTILS_TARGET: [
        (
            "from langchain import LLMChain, PromptTemplate",
            "from langchain_classic.chains import LLMChain\nfrom langchain_core.prompts import PromptTemplate",
        ),
        (
            "from langchain.text_splitter import RecursiveCharacterTextSplitter",
            "from langchain_text_splitters import RecursiveCharacterTextSplitter",
        ),
    ],
    ARANGODB_TARGET: [
        (
            "from langchain.text_splitter import RecursiveCharacterTextSplitter",
            "from langchain_text_splitters import RecursiveCharacterTextSplitter",
        ),
    ],
}

# A `from langchain import x` / `from langchain.<sub> import x` line — the
# legacy import shapes, at ANY indent (the known lazy site sits inside a
# function) — plus the dotted `import langchain.<sub>` shape.
# `from langchain_core...`, `from langchain_community...` etc. carry an
# underscore right after `langchain` and do NOT match; a bare
# `import langchain` stays legal on the 1.x line and does NOT match.
LEGACY_IMPORT = re.compile(
    r"^[ \t]*(?:from\s+langchain(?:\.[A-Za-z_][A-Za-z0-9_.]*)?\s+import\s|import\s+langchain\.[A-Za-z_][A-Za-z0-9_.]*)",
    re.MULTILINE,
)


def _read(path: Path) -> str:
    """Read WITHOUT newline translation (see the sibling patchers)."""
    with path.open("r", encoding="utf-8", newline="") as handle:
        return handle.read()


def _write(path: Path, text: str) -> None:
    with path.open("w", encoding="utf-8", newline="") as handle:
        handle.write(text)


def _rewrite(text: str, path: Path, sites: list[tuple[str, str]]) -> str:
    """Apply one target file's site table, or fail loudly on drift.

    Returns the rewritten text unchanged when the file already carries the
    patched shape.
    """
    for legacy, replacement in sites:
        if legacy not in text and replacement in text:
            # already-patched shape for this site.
            continue
        # The site is matched with its own leading indent and trailing EOL so
        # a re-indent (upstream moving the import into a function) or a CRLF
        # line ending survives the rewrite unchanged. The replacement lines
        # are joined with a newline so the multi-site replacement emits
        # two separate physical lines; the file's own EOL convention rides
        # the captured `eol` group on every emitted line. One compiled
        # pattern serves the count AND the rewrite (the sibling patchers'
        # subn idiom) — two independently-built patterns could drift.
        pattern = re.compile(
            r"^(?P<indent>[ \t]*)" + re.escape(legacy) + r"(?P<eol>[ \t\r]*)$",
            re.MULTILINE,
        )
        text, found = pattern.subn(
            lambda m, rep=replacement: "\n".join(
                f"{m.group('indent')}{line}{m.group('eol')}" for line in rep.split("\n")
            ),
            text,
        )
        if found != 1:
            raise SystemExit(
                f"ASSERT-ON-PATCH GUARD FAILED: expected exactly one `{legacy}` in {path}, found {found}. "
                f"Upstream restructured the langchain imports — re-derive the site table for the new comps "
                f"version and update genie-ai-overlay/OVERRIDES.yaml."
            )
    return text


def apply_patch(path: Path, sites: list[tuple[str, str]]) -> str:
    """Patch, verify idempotently, or fail loudly. Returns a short outcome label."""
    if not path.is_file():
        raise SystemExit(f"ASSERT-ON-PATCH GUARD FAILED: {path} does not exist")
    original = _read(path)
    text = _rewrite(original, path, sites)
    if text != original:
        # Compile the edited source BEFORE writing it, so a botched edit can
        # never reach disk (same contract as the sibling patchers).
        compile(text, str(path), "exec")
        _write(path, text)
    else:
        # Nothing rewritten: the file must already carry the patched shape —
        # prove it, never accept a file that simply stopped matching (a
        # restructured upstream would otherwise pass through untouched).
        for _, replacement in sites:
            if replacement not in text:
                raise SystemExit(
                    f"ASSERT-ON-PATCH GUARD FAILED: {path} matches no known legacy site and does not carry "
                    f"the patched shape — upstream restructured the file; re-derive the site table and "
                    f"update genie-ai-overlay/OVERRIDES.yaml."
                )
    # The post-patch sweep: NO legacy-shape langchain import may survive —
    # one the table does not know crashes the boot the same way the known
    # ones would. Content check on `text`, not a write verification: after
    # the write, `text` IS the disk content (newline="" on both sides), and
    # in the already-patched branch nothing was written.
    leftover = LEGACY_IMPORT.search(text)
    if leftover:
        raise SystemExit(
            f"ASSERT-ON-PATCH GUARD FAILED: a legacy langchain import (`from langchain ...` or dotted "
            f"`import langchain.x`) survives in {path} "
            f"after patching — upstream grew one the site table does not know; add it to the site table "
            f"and update genie-ai-overlay/OVERRIDES.yaml."
        )
    return "already-patched" if text == original else "patched"


def _langchain_1x_installed() -> bool:
    """True when the langchain 1.x line (the classic distribution the
    rewrite targets) is importable in THIS build stage's environment."""
    return importlib.util.find_spec("langchain_classic") is not None


def main() -> int:
    if not _langchain_1x_installed():
        # VARIANT GATE (see docstring): both locks carry langchain 1.x since
        # #3155, so this branch is armor for a future 0.3.x lock — where
        # classic is absent and bare langchain is present, the vendored
        # legacy imports stay valid and patching them onto langchain_classic
        # would ModuleNotFoundError the boot. Skip with a printed reason,
        # never silently. Neither package importable = no line can satisfy
        # the vendored imports.
        if importlib.util.find_spec("langchain") is None:
            raise SystemExit(
                "ASSERT-ON-PATCH GUARD FAILED: neither langchain_classic nor langchain is importable in the "
                "build environment — no langchain line can satisfy the vendored comps imports."
            )
        print(
            "comps_dataprep_langchain_classic_patch: skipped (langchain 1.x not installed on this lock — "
            "the vendored legacy imports stay valid on the installed 0.3.x line)"
        )
        return 0
    outcomes = [f"{path.name}: {apply_patch(path, sites)}" for path, sites in SITES.items()]
    print(f"comps_dataprep_langchain_classic_patch: {', '.join(outcomes)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
