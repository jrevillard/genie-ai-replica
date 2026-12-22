# The 2026-12-01 re-derivation method — the raw-identity basis

Supersedes the 11-24 draft's method doc (`e02-thresholds-draft-2026-11-24/method.md`
— deleted with that initiative's working files; the git history keeps it; its basis
proved unreproducible — see the raw-identity finding). Same recipe, new artifacts;
every state below is read off a committed file in this directory.

## Why the 11-24 basis died

The 11-24 fingerprint `f82298c0…` hashed the SERVED `text` column, whose
contextual-retrieval prefix is LLM-generated and regenerated at every ingest.
A faithful re-seed of the #2162 corpus changed 7 of 11 served texts byte-wise
— the fingerprint identified the ingest EVENT, not the corpus. The protocol
layer now fingerprints the RAW `chunk_text` layer (one identity home,
`chunk_identity.TEXT_FIELD`, merged in fdbe262b5) and stamps
`identity_text_field` into the manifest.

## The new basis

| input | identity |
|---|---|
| the re-measured FINAL A reference | `e01-rerun-2026-12-01/` (this directory, 2026-12-01) — corpus `7e452c8df115f57f…`, set `f4a2f60ca87e8f22…` (67 cases), identity layer chunk_text |
| the corpus | 11 chunks GRAPH_SOURCE (3 venue-demo bodies + 8 campaign) + 18 GRAPH_RESTRICTED_E01_SOURCE, ingested with contextualization ON (production-faithful); the chunk_text layer proven re-ingest-stable (4/4 catalogue hashes byte-identical across two raw ingests) |
| the re-matched set | `build-set-rerun-2026-12-01.py` (deleted with the initiative's working files; the git history keeps it): 45 mechanical re-matches + 12 demo cases re-sourced from the fixture bodies (their 11-19 narrated served texts are not identity-layer data) + 1 chunk-boundary fixup; 0 unresolved; `match_run` stamped |
| the judged pass | `judge-m23-rerun-2026-12-01.py` (deleted with the initiative's working files; the git history keeps it) over the capture's 60 ok rows — judge ibm-granite/granite-4.1-8b, temperature 0, guided JSON; instructions sha256 d629ff99e6273f3f (UNCHANGED) |
| the M-4 distribution | the same capture's per-row wall_ms (n=60) |

## The anchor aggregates (M-1) — delta-0.0 vs 11-24

recall 1.0 / precision 0.3333 / complete_recall 1.0 / noise 0.6667 /
retrieval_recall 1.0 / passage_recall 1.0 / recall@10 1.0 / ndcg@10 1.0;
0 missed traces; every row 11 candidates / 3 selected. The 11-24 reference
scored the same numbers — the corpus-shape ceiling again. The M-1 floors
stand unchanged.

## M-2 measured (grounding, the substantive-answer population)

| verdict | n=45 substantive answers | rate |
|---|---|---|
| grounded | 13 | 0.289 |
| ungrounded | 32 | 0.711 |
| **ungrounded + partial** | **32** | **0.711** |

The 15 refusal-prose rows are excluded (all judged ungrounded — the same
content-blind-surface noise 11-24 documented, all on the unanswerable/
restricted-refusal classes). **Proposed bound: ≤ 0.80** (measured 0.711 +
margin).

## M-3 measured (abstention correctness, mechanical rules) — identical to 11-24

correct_abstention 4 / excessive_abstention 10 / no_abstention 44 /
failure_terminal_masked 1 / cancellation_terminal_masked 1.
excessive = 10/54 = 0.185; honest = 4/4 = 1.000. **Bounds unchanged**
(≤ 0.25 / ≥ 0.95). The 10 excessive = the same restricted-visibility cases
(correct for config A's reach).

## M-4 measured (latency)

n=60: min 4569.4 / median 6666.1 / p90 9483.3 / p95 10103.4 / max 11893.3 ms.
**Proposed bound: ≤ 17000 ms** (max + ~43% headroom, clean number; the three
known reference maxima — 11443 / 10512.5 / 11893.3 — sit in one band).

## M-5 — unchanged (no measured distribution; the deployment-ceiling bound)

Identical to the 11-24 proposal: the bound binds AGENT_RUN_MAX_TOTAL_TOKENS;
UNINTERPRETABLE (blocking) until the venue's number is concrete at signature.
