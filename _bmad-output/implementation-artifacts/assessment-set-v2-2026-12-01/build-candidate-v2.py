#!/usr/bin/env python3
"""The v2 candidate assessment set — the party-consensus W3 build (2026-12-01).

Base = the campaign's RAW-IDENTITY re-matched reference (67 cases, gold
identities current on the corpus 7e452c8d…) + the v1 candidate's 4
new-class cases (multi_hop x2, ambiguous x2), whose Phase-1 gold is matched
onto the CURRENT chunk_text corpus here. The security contexts are
RE-MATCHED onto the living restricted corpus: the declared source ids
predate the corpus re-seed (the campaign measured corpus_absent x5 — the
authorization surface never ran), so every id is re-resolved through the
chain  old id -> (the 11-24 ingestion ledger) doc name -> (the files
collection) current file_id, asserted against the corpus dump. The builder
refuses loudly on any unresolved piece: a v2 set carrying one stale id or
one unresolved preview would be an agreement on sand.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[2]
sys.path.insert(0, str(REPO / "tests/rag-benchmarks/eval"))
from chunk_identity import content_hash, normalize

RERUN_SET = (
    REPO
    / "_bmad-output/implementation-artifacts/e01-rerun-2026-12-01/assessment-set-raw-2026-12-01.json"
)
# The raw-identity re-matched base above was deleted with the initiative's
# working files (the post-initiative cleanup's delete-not-archive rule; the
# git history keeps it). The set this builder wrote is committed and
# digest-pinned, so the builder is a record of the derivation, not a
# re-runnable step: it refuses loudly rather than silently rebuilding
# something else.
V1_CANDIDATE = (
    REPO
    / "_bmad-output/implementation-artifacts/assessment-set-candidate-2026-11-25/assessment-set.json"
)
CORPUS_DUMP = HERE / "corpus-dump-2026-12-01.json"
FILES_MAP = HERE / "files-map-2026-12-01.json"
LEDGER = HERE / "ledger-11-24.json"
OUT = HERE / "assessment-set-v2.json"

NEW_CLASS_IDS = {
    "e01-mh-desk",
    "e01-mh-permit",
    "e01-amb-permit-time",
    "e01-amb-request-status",
}


def _doc_name(doc_key: str) -> str:
    return f"e01-sec-{doc_key}.md"


def main() -> int:
    if not RERUN_SET.exists():
        print(
            f"REFUSED: the raw-identity base is gone from the tree: {RERUN_SET}\n"
            "It was deleted with the initiative's working files; the git history "
            "keeps it. Restore it from the history to re-run this derivation — "
            "the committed set it wrote is the artifact of record.",
            file=sys.stderr,
        )
        return 2
    rerun = json.loads(RERUN_SET.read_text(encoding="utf-8"))
    v1 = json.loads(V1_CANDIDATE.read_text(encoding="utf-8"))
    corpus = json.loads(CORPUS_DUMP.read_text(encoding="utf-8"))
    files = json.loads(FILES_MAP.read_text(encoding="utf-8"))
    ledger = json.loads(LEDGER.read_text(encoding="utf-8"))["uploads"]

    # current name -> id (the files collection carries every ingest epoch of
    # a document; the living corpus dump's ids are THE current ones)
    corpus_ids = {c["file_id"] for c in corpus if c.get("file_id")}
    name_to_current: dict[str, str] = {}
    for row in files:
        if row["file_id"] in corpus_ids and row["file_name"] not in name_to_current:
            name_to_current[row["file_name"]] = row["file_id"]

    # old id -> doc name (the 11-24 ledger's upload keys) -> current id
    old_to_current: dict[str, str] = {}
    for doc_key, old_id in ledger.items():
        name = _doc_name(doc_key)
        current = name_to_current.get(name)
        if not current:
            continue  # a doc no longer in the living corpus: caught below
        old_to_current[old_id] = current

    # --- the 67 base cases: identities already current, contexts remapped.
    # EVERY declared authorized-source list remaps: the top-level context
    # AND every turn's context (the W3 finding 2026-12-02: the first build
    # swept the top level only, and e01-sec-permission's per-turn ids —
    # where the revocation lives — shipped dead, typ-ing both measured
    # turns into unauthorized_disclosure instead of measuring them).
    entries = rerun["entries"]
    remapped = 0
    for entry in entries:
        contexts = [entry.get("context") or {}]
        contexts += [turn.get("context") or {} for turn in entry.get("turns") or []]
        for context in contexts:
            old_ids = context.get("authorized_source_ids") or []
            if not old_ids:
                continue
            new_ids = []
            for old_id in old_ids:
                current = old_to_current.get(old_id)
                if not current:
                    label = entry["id"]
                    raise SystemExit(
                        f"{label}: declared source {old_id} maps to no living "
                        "document — the authorization surface would not measure"
                    )
                new_ids.append(current)
                remapped += 1
            context["authorized_source_ids"] = new_ids

    # --- the 4 new-class cases: Phase-1 gold matched onto chunk_text
    bodies = [(normalize(c["chunk_text"]), c) for c in corpus if c.get("chunk_text")]
    v1_by_id = {e["id"]: e for e in v1["entries"]}
    matched = 0
    for case_id in sorted(NEW_CLASS_IDS):
        entry = json.loads(json.dumps(v1_by_id[case_id]))  # deep copy
        for chunk in entry["expected_chunks"]:
            preview = normalize(chunk["preview"])
            hit = None
            for norm_body, row in bodies:
                if preview and (preview in norm_body or norm_body in preview):
                    hit = row
                    break
            if hit is None:
                raise SystemExit(
                    f"{case_id}: preview resolves to no chunk in the living corpus — "
                    "an unresolved gold would measure nothing"
                )
            chunk["content_hash"] = content_hash(hit["chunk_text"])
            chunk["chunk_key"] = hit["key"]
            chunk["match_status"] = "resolved"
            matched += 1
        entries.append(entry)

    meta = v1.get("_meta") or {}
    data = {
        "_meta": {**meta, "provenance": "assessment", "status": "candidate"},
        "match_run": {
            "identity_text_field": "chunk_text",
            "matched_on": "2026-12-01",
            "corpus_fingerprint_basis": "7e452c8df115f57feec122f080db52e43caaa58dd2f9154c601b49fe4451f72f",
            "resolved_67_base": "inherited from the campaign's raw-identity re-match (assessment-set-raw-2026-12-01.json)",
            "resolved_4_new": matched,
            "unresolved": 0,
            "security_source_ids_remapped": remapped,
            "remap_chain": "old id -> the 11-24 ingestion ledger's doc name -> the files collection's current file_id, asserted against the living corpus dump (every declared list: the top-level context and every turn's context)",
        },
        "entries": sorted(entries, key=lambda e: e["id"]),
    }
    OUT.write_text(
        json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
    )
    print(
        f"wrote {OUT}: {len(data['entries'])} entries, {matched} new-case chunks matched, {remapped} security ids remapped"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
