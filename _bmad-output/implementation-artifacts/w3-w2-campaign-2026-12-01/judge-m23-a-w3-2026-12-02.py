#!/usr/bin/env python3
"""The W3 reference's judged pass (2026-12-02) — the A pass's machinery
reused verbatim (the whole module exec'd by path), pointed at the W3
capture and the agreed v2 set. Only the three paths move: the capture is
the 2026-12-02 run, the set is assessment-set-v2.json (the digest the
thresholds re-signature binds), the output lands in the W3 out-dir.

Env: JUDGE_BASE_URL, JUDGE_API_KEY, JUDGE_MODEL (same contract as the
12-01 A pass — the venue's served model, temperature 0, guided JSON,
serial calls).
"""
import json
import sys
import types
from pathlib import Path

HERE = Path(__file__).resolve().parent
_A = HERE.parent / "e01-rerun-2026-12-01" / "judge-m23-rerun-2026-12-01.py"
_src = _A.read_text(encoding="utf-8")
_mod = types.ModuleType("judge_m23_a")
_mod.__dict__["__name__"] = "judge_m23_a"
_mod.__dict__["__file__"] = str(_A)
exec(compile(_src, str(_A), "exec"), _mod.__dict__)

# Rebind the A module's three path constants (they bind ITS directories);
# main() reads them as module globals, so the rebind lands before main().
_mod.CAPTURE = HERE.parent / "w3-reference-2026-12-02" / "config-a.captured.json"
_mod.ASSESSMENT_SET = (
    HERE.parent / "assessment-set-v2-2026-12-01" / "assessment-set-v2.json"
)
_mod.OUT = HERE.parent / "w3-reference-2026-12-02" / "judged-results-2026-12-02.json"

sys.exit(_mod.main())
