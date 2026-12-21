# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The v2 candidate assessment set — the contract test.

The 2026-12-01 party consensus (the operator-delegated W3): the candidate
multi-hop/ambiguous set extends the RAW-IDENTITY re-matched reference (the
campaign's 67 cases, whose gold identities are current) and carries the
security contexts RE-MATCHED onto the living restricted corpus — the
campaign proved the set's declared source ids predate the corpus re-seed
(`corpus_absent` x5, the authorization surface never measured). The v2 set
is what the thresholds re-signature binds to. This file pins:

* the set VALIDATES under the protocol loader (all 8 classes, the new
  minimums);
* the set's COMPOSITION — the census per surface and the class
  composition, by NAME — so a rebuild that moves it goes red on the pin
  that moved (a deliberate move, re-signed) and never as a mystery;
* the 4 new-class cases carry resolved gold (Phase-2 matched onto the
  current chunk_text corpus — never empty, never unresolved);
* EVERY security context's authorized_source_ids names a file_id the
  current restricted graph actually carries (the corpus_absent precondition
  can never fire on a stale id again);
* the artifact README states the set's file digest (the line the operator
  reads at re-sign time);
* the identity layer is stamped (identity_text_field chunk_text) and the
  match provenance is recorded.
"""

import json
from pathlib import Path

HERE = Path(__file__).resolve().parent
V2_DIR = HERE.parents[1] / "_bmad-output/implementation-artifacts/assessment-set-v2-2026-12-01"
SET_PATH = V2_DIR / "assessment-set-v2.json"
CORPUS = json.loads((V2_DIR / "corpus-dump-2026-12-01.json").read_text(encoding="utf-8"))
# The dump carries one OLDER-EPOCH file (the demo fixture corpus, ingested
# before the 11-18 re-seed); no security context declares it — excluding it
# is what makes RESTRICTED_IDS the RE-SEEDED graph's id set. Named, not
# inline, so the exclusion reads as intent. The `.get` guard matches the
# builder's own idiom (the builder treats a missing file_id as optional).
PRE_RESEED_DEMO_FILE_ID = "1794934129627_3d7afab4"
RESTRICTED_IDS = {
    c["file_id"]
    for c in CORPUS
    if c.get("file_id") and c["file_id"] != PRE_RESEED_DEMO_FILE_ID
}

# The candidate's COMPOSITION — the census the thresholds re-signature
# binds. Named, so a rebuild that changes the composition goes red on the
# PIN that moved (a deliberate move, re-signed) and not on a bare number
# that reads as a mystery.
#
#   71 cases = the 67-case re-matched base (40 retrieval / 14 restricted
#   access / 6 outcome / 7 security — the campaign's split) + the 4
#   new-class cases (2 multi_hop, 2 ambiguous — all retrieval).
#
# Three pins, because a surface move and a class move are different
# changes: the surfaces say what the set MEASURES (the anchor's
# projection is the retrieval surface), the classes say what it says
# (a case that changes class without changing surface moves neither
# count).
EXPECTED_CANDIDATE_BY_SURFACE = {
    "retrieval": 44,
    "restricted_access": 14,
    "outcome": 6,
    "security": 7,
    "unknown": 0,
}
EXPECTED_BASE_BY_SURFACE = {
    "retrieval": 40,
    "restricted_access": 14,
    "outcome": 6,
    "security": 7,
    "unknown": 0,
}
EXPECTED_CLASS_COUNTS = {
    "answerable": 45,
    "representative_language": 11,
    "citation_check": 5,
    "unanswerable": 4,
    "ambiguous": 2,
    "multi_hop": 2,
    "cancellation": 1,
    "failure": 1,
}
# The two classes the candidate adds. The partition is by the DECLARED
# class — the set's own vocabulary — never by an id prefix: a renamed id
# would read as a composition move.
NEW_CLASSES = ("multi_hop", "ambiguous")


def _load_v2():
    import sys

    sys.path.insert(0, str(HERE))
    from protocol import evalset as es

    return es.load_set(SET_PATH, "assessment")


def _moved(expected: dict, actual: dict) -> dict:
    """The pins that moved, by name — the red says WHICH one."""
    return {
        key: {"was": value, "is": actual.get(key)}
        for key, value in expected.items()
        if actual.get(key) != value
    }


def test_the_v2_candidate_validates_with_all_eight_classes():
    meta, entries = _load_v2()
    classes = {e["case_class"] for e in entries}
    assert {"multi_hop", "ambiguous"} <= classes


def test_the_candidate_census_is_the_composition_the_re_signature_binds():
    """The census per surface, per pin, and the class composition. A
    rebuild that changes the composition goes red on the PIN that moved —
    the move is deliberate (the thresholds are re-signed on it), never a
    mystery."""
    import sys
    from collections import Counter

    sys.path.insert(0, str(HERE))
    from protocol import evalset as es

    _, entries = _load_v2()
    moved = _moved(EXPECTED_CANDIDATE_BY_SURFACE, es.coverage_census(entries)["by_surface"])
    assert not moved, f"the candidate's surface census moved — a pin move: {moved}"
    base = [e for e in entries if e["case_class"] not in NEW_CLASSES]
    moved_base = _moved(EXPECTED_BASE_BY_SURFACE, es.coverage_census(base)["by_surface"])
    assert not moved_base, f"the re-matched base's surface census moved — a pin move: {moved_base}"
    moved_classes = _moved(EXPECTED_CLASS_COUNTS, dict(Counter(e["case_class"] for e in entries)))
    assert not moved_classes, f"the class composition moved — a pin move: {moved_classes}"


def test_the_new_class_cases_carry_resolved_gold():
    _, entries = _load_v2()
    new = [e for e in entries if e["case_class"] in NEW_CLASSES]
    assert new, "no new-class cases — the resolved-gold check would pass vacuously"
    for entry in new:
        assert entry["expected_chunks"], f"{entry['id']}: goldless"
        for chunk in entry["expected_chunks"]:
            assert chunk.get("content_hash"), f"{entry['id']}: unresolved preview"
            assert chunk.get("match_status") == "resolved"


def test_the_readme_states_the_set_digest():
    """The artifact README's digest line is pinned to the files: the current
    set's digest must be stated, and every digest-shaped token the README
    carries must be this set's (computed, never hardcoded) — a stale digest
    line fails here. The digest line is exactly what the operator reads at
    re-sign time, and the README promises it (« *The digest below moves with
    any edit* »)."""
    import re

    from protocol.manifest import sha256_file

    digest = sha256_file(SET_PATH)
    readme = (V2_DIR / "README.md").read_text(encoding="utf-8")
    tokens = set(re.findall(r"\b[0-9a-f]{64}\b", readme))
    assert digest in tokens, f"the artifact README does not state the set's file digest {digest}"
    assert tokens <= {digest}, f"the artifact README states unknown digest token(s): {tokens - {digest}}"


def _security_contexts(entry: dict):
    """Every declared authorized-source list of one entry, wherever it
    lives: the top-level context AND every turn's context (a turn-based
    case carries its per-turn authorization nested — the W3 finding: the
    2026-12-01 build remapped the top level only, and the permission
    case's turn ids shipped dead, typ-ing the measured verdicts into
    unauthorized_disclosure)."""
    contexts = []
    if (entry.get("context") or {}).get("authorized_source_ids"):
        contexts.append((entry["id"], entry["context"]["authorized_source_ids"]))
    for index, turn in enumerate(entry.get("turns") or []):
        ids = (turn.get("context") or {}).get("authorized_source_ids")
        if ids:
            contexts.append((f"{entry['id']}#t{index + 1}", ids))
    return contexts


def test_every_security_source_id_exists_in_the_committed_corpus_snapshot():
    """The set is checked against the COMMITTED 2026-12-01 dump (the same
    snapshot the builder remapped against) — an authoring-time invariant
    that catches a hand-edited set or a rebuild against the wrong corpus
    epoch. True runtime liveness stays the verdict layer's corpus_absent
    precondition, which reads the live graph. The sweep covers the turn
    contexts too — a dead id nested in a turn is exactly the quiet loss
    this contract exists to refuse."""
    _, entries = _load_v2()
    contexts = [
        (label, ids) for entry in entries for label, ids in _security_contexts(entry)
    ]
    assert contexts, "no security contexts found"
    for label, ids in contexts:
        for source_id in ids:
            assert source_id in RESTRICTED_IDS, (
                f"{label}: declared source {source_id} does not exist in the "
                "committed restricted corpus — the corpus_absent precondition "
                "would fire and the authorization surface would go unmeasured "
                "again"
            )


def test_the_permission_turn_contexts_carry_no_top_level_duplicate():
    """The turn-based permission case's authorization is PER-TURN (t1
    authorizes two sources, t2 the still-authorized one); a top-level
    authorized_source_ids on the same entry would flatten that into one
    list and defeat the revocation the turns exist to exercise."""
    _, entries = _load_v2()
    permission = [e for e in entries if e["id"] == "e01-sec-permission"]
    assert len(permission) == 1
    entry = permission[0]
    assert entry.get("turns"), "the permission case lost its turns"
    assert not (entry.get("context") or {}).get("authorized_source_ids"), (
        "e01-sec-permission: top-level authorized_source_ids flatten the "
        "per-turn revocation — the authorization stays in the turns"
    )
    t2 = entry["turns"][1]
    assert len(t2["context"]["authorized_source_ids"]) < len(
        entry["turns"][0]["context"]["authorized_source_ids"]
    ), "t2 must carry the narrowed (post-revocation) authorized set"


def test_the_committed_dump_still_carries_the_pre_reseed_demo_file():
    """#2294: the id-set premise (RESTRICTED_IDS = the committed dump minus
    the pre-re-seed demo file) rests on a named id nothing checked — a dump
    rebuilt without that file would silently exclude nothing, and its
    reappearing would silently drop a live id. The pin reads as a pin move
    (a deliberate move, re-signed), never as a bare AssertionError."""
    all_ids = {c["file_id"] for c in CORPUS if c.get("file_id")}
    excluded = all_ids - RESTRICTED_IDS
    assert PRE_RESEED_DEMO_FILE_ID in all_ids, (
        "the pre-re-seed demo pin moved — a deliberate move, re-signed: the "
        f"committed dump no longer carries {PRE_RESEED_DEMO_FILE_ID!r}, so the "
        "exclusion excludes nothing and RESTRICTED_IDS silently grew"
    )
    assert excluded == {PRE_RESEED_DEMO_FILE_ID}, (
        "the pre-re-seed demo exclusion is not exactly one file — a deliberate "
        f"move, re-signed: the exclusion now removes {sorted(excluded)}"
    )


def test_the_set_stamps_its_identity_layer_and_match_provenance():
    data = json.loads(SET_PATH.read_text(encoding="utf-8"))
    match = data["match_run"]
    assert match["identity_text_field"] == "chunk_text"
    assert match["unresolved"] == 0
    assert match["security_source_ids_remapped"] > 0
