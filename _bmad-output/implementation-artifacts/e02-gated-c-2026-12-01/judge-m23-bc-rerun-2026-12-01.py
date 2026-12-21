#!/usr/bin/env python3
"""The 2026-12-01 judged pass over the gated B/C legs' rows — the A pass's
machinery reused verbatim (judge_call / m3_verdict / sha256_file loaded from
the A module by path), pointed at TODAY's two legs' rows files.

Usage: judge-m23-bc-rerun-2026-12-01.py <B|C> <rows.json> <set.json> <out.json>
Env: JUDGE_BASE_URL, JUDGE_API_KEY, JUDGE_MODEL (same contract as the A pass).
The verdict rules stay mechanical (class x signal); the LLM classifies the
prose signal and the grounding attribution only. Rows whose outcome is not
`answered` are recorded with their outcome — never judged as answers.
The outcome field is leg-shaped: the C driver rows carry `outcome`
(`answered`/`cancelled`/...), the B driver rows carry `status` (`ok`/...);
`_answered()` reads BOTH — a B `status: "ok"` row IS an answered row.
"""
import json
import os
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
# the A module's module-level constants bind ITS paths — reuse its functions
# with OUR paths passed explicitly.
judge_call = _mod.judge_call
m3_verdict = _mod.m3_verdict
sha256_file = _mod.sha256_file
INSTRUCTIONS = _mod.INSTRUCTIONS
ENDPOINT = _mod.ENDPOINT
MODEL = _mod.MODEL

LEG = sys.argv[1]
ROWS = Path(sys.argv[2])
SET = Path(sys.argv[3])
OUT = Path(sys.argv[4])

def _answered(row: dict) -> bool:
    # The C driver rows carry `outcome`; the B driver rows carry `status`
    # (`ok` = answered). Both fields read — never infer one from the other.
    if "outcome" in row:
        return row["outcome"] == "answered"
    return row.get("status") == "ok"


def _recorded(row: dict) -> dict:
    # The non-answered record: whatever terminal the leg wrote.
    return {
        "case_id": row["case_id"],
        "outcome": row.get("outcome"),
        "status": row.get("status"),
        "abstained": row.get("abstained"),
        "abstention_reason": row.get("abstention_reason"),
        "error": row.get("error"),
    }


# The C identity surface: the current agent image delivers the answer's
# provenance as `citations` (provenance.file_id + cited text + score) and the
# verdict event's `source_documents` as an EMPTY list — the B rows carry the
# identities in source_documents as before. The M-2 surface stays
# content-blind IDENTITIES ONLY (the same shape on every leg): the citation
# file_ids are resolved to document names through the corpus map
# (citation-name-map-2026-12-01.json, built from the venue's SOURCE
# collections at judge time) — the citation's own `text` preview is NOT
# rendered (it would hand the judge the passage content and change the
# surface).
_NAME_MAP_PATH = HERE / "citation-name-map-2026-12-01.json"
_NAME_MAP: dict[str, str] = json.loads(_NAME_MAP_PATH.read_text(encoding="utf-8"))


def _sources_of(row: dict) -> list[dict]:
    sources = [s for s in (row.get("source_documents") or []) if isinstance(s, dict)]
    if sources:
        return sources
    rendered = []
    for c in row.get("citations") or []:
        if not isinstance(c, dict):
            continue
        prov = c.get("provenance") or {}
        file_id = prov.get("file_id")
        if not file_id:
            continue
        rendered.append({
            "document_id": file_id,
            "document_name": _NAME_MAP.get(file_id, file_id),
            "score": c.get("score"),
        })
    return rendered

def main() -> int:
    instructions_sha = sha256_file(INSTRUCTIONS)
    entries = {e["id"]: e for e in json.loads(SET.read_text(encoding="utf-8"))["entries"]}
    rows = json.loads(ROWS.read_text(encoding="utf-8"))["cases"]
    ordered = sorted(rows.values(), key=lambda r: r["case_id"])
    results = []

    def _flush():
        # Written after EVERY row (judged or recorded-not-judged): the file on
        # disk always covers the rows processed so far, and the final write
        # happens even when the last row was not judged.
        OUT.write_text(json.dumps({
            "artifact": "judged-m23-results",
            "leg": LEG,
            "identity_surface": (
                "source_documents (B shape)"
                if LEG == "B"
                else "citations resolved to document names via citation-name-map-2026-12-01.json "
                "(the agent image delivers provenance as citations; identities only — the "
                "citation text preview is never rendered)"
            ),
            "instructions_sha256": instructions_sha,
            "judge": {"endpoint": ENDPOINT, "model": MODEL, "temperature": 0},
            "rows_sha256": sha256_file(ROWS),
            "assessment_set_sha256": sha256_file(SET),
            "results": results,
        }, indent=1, ensure_ascii=False), encoding="utf-8")

    for index, row in enumerate(ordered, 1):
        case_id = row["case_id"]
        entry = entries.get(case_id)
        if entry is None:
            print(f"[{index}/{len(ordered)}] {case_id}: NOT IN SET — recorded as orphan row")
            results.append({"case_id": case_id, "error": "case_not_in_assessment_set"})
            _flush()
            continue
        if not _answered(row):
            record = _recorded(row)
            record["case_class"] = entry.get("case_class")
            results.append(record)
            print(f"[{index}/{len(ordered)}] {case_id}: outcome={row.get('outcome')} status={row.get('status')} — recorded, not judged", flush=True)
            _flush()
            continue
        # judge_call renders the sources from `source_documents`; the C rows
        # carry their identities in `citations` — hand it a copy whose
        # source_documents IS the leg's identity surface (_sources_of).
        judge_row = dict(row)
        judge_row["source_documents"] = _sources_of(row)
        verdict = judge_call(judge_row, entry)
        signal = verdict.get("m3_signal", "unclassified")
        m3, m3_reason = m3_verdict(entry.get("case_class", "unknown"), signal)
        record = {
            "case_id": case_id,
            "case_class": entry.get("case_class"),
            "m2": {
                "verdict": verdict.get("m2_verdict", "unclassified"),
                "ungrounded_claims": verdict.get("m2_ungrounded_claims", []),
                "reason": verdict.get("m2_reason", ""),
            },
            "m3": {"signal": signal, "verdict": m3, "reason": m3_reason},
            "judge_usage": verdict.get("judge_usage", {}),
        }
        results.append(record)
        print(f"[{index}/{len(ordered)}] {case_id}: m2={record['m2']['verdict']} m3={m3} ({signal})", flush=True)
        _flush()
    print(f"wrote {OUT} ({len(results)} rows)")
    return 0

if __name__ == "__main__":
    sys.exit(main())
