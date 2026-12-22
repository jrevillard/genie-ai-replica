# The v2 candidate assessment set — the W3 groundwork (2026-12-01)

**Status: CANDIDATE — a proposal artifact for the re-signature.** Built by
the party consensus of 2026-12-01 (the operator-delegated W3: "obtient un
consensus, tu es autonome"). The digest below moves with any edit until the
re-signature binds it.
- **Digest** (sha256 of `assessment-set-v2.json`):
  `a37d165960d3bda8f34deea1109ffb2449cb44b7048093fe5972a99ecc99d5bd`. The set's
  composition is pinned by name in the contract test
  (`tests/rag-benchmarks/test_assessment_candidate_v2.py`): 71 cases — the
  re-matched base's census (40 retrieval / 14 restricted access / 6 outcome /
  7 security) plus the 4 new-class cases (2 multi_hop, 2 ambiguous, all
  retrieval). A rebuild that moves any of those is a PIN MOVE, not a mystery.

- `assessment-set-v2.json` — 71 cases: the campaign's RAW-IDENTITY
  re-matched reference (67, gold identities current on the corpus
  `7e452c8d…`) + the 4 new-class cases (2 multi_hop, 2 ambiguous) whose
  Phase-1 gold is matched onto the CURRENT chunk_text corpus (9 gold
  slots all `resolved`, collapsing to 6 distinct chunks — the 500-char
  chunking merged some Phase-1 passages; the ambiguous cases'
  discrimination surface is the corpus's own granularity). The 17
  security contexts' `authorized_source_ids` are
  REMAPPED onto the living restricted corpus (the campaign proved the v1
  ids predate the re-seed: `corpus_absent` ×5, the authorization surface
  never measured).
- `build-candidate-v2.py` — the derivation (the only writer; its inputs
  are read-only): the remap chain = old id → the 11-24 ingestion ledger's
  doc name → the files collection's current file_id, asserted against the
  living corpus dump. The builder refuses on any unresolved piece. Its
  raw-identity base was deleted with the initiative's working files (the
  git history keeps it): the builder refuses to re-run without it — the
  committed set below is the artifact of record.
- `corpus-dump-2026-12-01.json`, `files-map-2026-12-01.json`,
  `ledger-11-24.json` — the remap's inputs, committed for reproducibility.
- The contract test: `tests/rag-benchmarks/test_assessment_candidate_v2.py`
  (validation, resolved gold, every declared id alive in the restricted
  corpus, the identity stamp) — wired into the CI protocol list.

**What follows the agreement:** the thresholds derivation binds to THIS
file's digest (sha256 computed at derivation time), the reference re-runs
on the 71-case set, the gated legs re-run — the W3 campaign. The earlier
"the candidate set is extended by addition only" rule is carried: the 67
base cases differ from the signed set ONLY in what the raw-identity
re-match already changed (gold identities) and what the corpus re-seed
forced (the security ids) — recorded per-case in `match_run`.
