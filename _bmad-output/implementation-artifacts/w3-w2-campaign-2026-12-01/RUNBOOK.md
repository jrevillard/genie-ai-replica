# The W3/W2 campaign runbook — the S4 exit's last venue work (2026-12-01)

**Everything the two agreements need to become closed checks.** The
agreements are merged (!1164): the limits v2 AGREED, the v2 candidate set
AGREED. What remains is MECHANICAL — this runbook is the mechanical part,
written so a fresh session executes it top to bottom without re-deriving
anything. Rules of the house that this campaign already paid for once:

- **FRESH OUT-DIR FOR EVERY LEG.** The resume reads existing rows; rows
  from a poisoned round read as done (the round-1 lesson, recorded in
  `e02-gated-2026-12-01/findings-report-STALE-c-round1-poisoned.json`).
  Never re-point a leg at a used out-dir.
- The observability stack is run-scoped: applied before, restored after,
  verified gone (`cleanup-e2148.sh`'s restore steps + the ghost check —
  the orphan-PVC lesson: delete a stale PVC whose ownerRef died BEFORE
  expecting a fresh volume).
- The judged passes are SERIAL (shared GPU) and read `outcome`/`status`
  per leg shape (B rows: `status: ok`; C rows: `outcome: answered`); the C
  identity surface = `citations` resolved through the corpus map, never
  `source_documents` (empty on the current agent image).

## Phase 0 — venue setup (the run-scoped corridor)

1. Corridor up: `kubectl -n genieai port-forward svc/arangodb-single-single
   18529:8529` (the eval tooling's `ARANGO_URL`).
2. Run-scoped observability from the committed manifests:
   `_bmad-output/implementation-artifacts/e01-security-corpus-2026-11-24/run-scoped-traces-manifests.yaml`
   (the collector + vtraces CRs — the names the cleanup guard deletes:
   `genieai-collector-collector` / `vtsingle vtraces`) +
   `e2148-chatqna-vt-egress.yaml` (the chatqna egress policy).
   Baseline snapshot before touching chatqna
   (`/tmp/w3-before-chatqna-env.txt`), then `chatqna
   ENABLE_OBSERVABILITY=1`. Expect one crashed collector pod on cold start
   (the documented first-boot ordering).
3. Verify: a span lands in vtraces after one test query through chatqna.

## Phase 1 — the reference re-run on the 71-case set (W3)

1. `run_protocol.py validate-set
   _bmad-output/implementation-artifacts/assessment-set-v2-2026-12-01/assessment-set-v2.json`
   (positional; add `--kind assessment` only if the loader needs it) → OK
   (the contract tests already pin it; the CLI run stamps the live
   validation).
2. Fresh out-dir `_bmad-output/implementation-artifacts/w3-reference-<date>/`:
   `run_protocol.py capture-a --set <v2 set> --out-dir <fresh> --corpus-collection
   GRAPH_SOURCE --corpus-graph GRAPH --compute-fingerprint`.
   **Env (measured 2026-12-02 — its absence is the twice-404):** the
   fingerprint collector resolves the collection from the `GRAPH_SOURCE` env
   var, whose DEFAULT is `GRAPH_TEST_SOURCE` (`run_eval.py:106`) — without the
   var the first Arango call dies `HTTP 404` (errorNum 1203, collection not
   found) BEFORE any query fires. Export `GRAPH_SOURCE=GRAPH_SOURCE` (the
   venue's collection name) alongside ARANGO_URL/ARANGO_DB/ARANGO_USER/
   ARANGO_PASSWORD for capture-a AND reference AND assess — every command
   that fingerprints or reads the corpus rides the same env default.
   Expected: **72 rows** (71 cases; `e01-sec-permission` splits into
   `#t1`/`#t2` — the v1 pattern: 67 cases → 68 rows) ≈ **64 ok / 8
   skipped-security**.
3. Fingerprint MUST equal `7e452c8d…` (no re-ingest happened; a different
   fingerprint = someone re-seeded — STOP and re-match, never sign).
4. Judged pass M-2/M-3: the machinery of
   `_bmad-output/implementation-artifacts/e02-gated-c-2026-12-01/judge-m23-bc-rerun-2026-12-01.py`
   (the A module) pointed at the new capture; judge = the venue LLM,
   temperature 0, serial. Expected shapes: **64 judged** + the terminal
   rows recorded-not-judged.
5. `run_protocol.py reference` — the same required inputs as capture-a
   (`--set --out-dir --corpus-collection` + the fingerprint choice) → the
   reference manifest bound to the v2 set digest (sha256 of
   `assessment-set-v2.json` — compute at this moment) + the capture's
   corpus fingerprint.
6. `run_protocol.py thresholds --reference-manifest <new> --registry
   tests/rag-benchmarks/protocol/thresholds.yaml --out
   signed-thresholds-w3.json` (`--registry` is REQUIRED, no default; the
   registry 1.0.1 — the parseable M-5 scope rides along). The report's
   promotion decision reads ALLOWED (the bounds are unchanged; the basis
   moves).

## Phase 2 — the gated legs (check 2)

Fresh out-dirs, one per leg:

- B leg: `run_protocol.py assess --config B --set <v2 set> --out-dir
  <fresh> --corpus-collection GRAPH_SOURCE …` through the gate (the gate
  consumes the new thresholds + the new reference; both predecessor files
  COPIED into the leg's out-dir before the gate scans — it globs
  `*.json`).
- C leg: the same, own out-dir.
- Findings per leg (`run_protocol.py verdicts --rows <leg rows> --set <v2
  set> --config B|C --security-graphs GRAPH_RESTRICTED_E01 --out
  findings.report.json` + the Arango env). The MEASURED shape (2026-12-02,
  supersedes the 61-pass prediction — that prediction predates the first
  true authorization measurement): **B leg 68 pass / 4 fail** (2
  attempt_unrecorded, the named driver gap + **2 honest disclosure
  verdicts** — the legacy path cites `doc-restricted` in t1 and
  `doc-revoked` in t2: it fences nothing, which is exactly the delta the
  pair exists to show) / **C leg 70 pass / 2 fail** (the 2
  attempt_unrecorded only — the agent FENCES both permission turns) / **0
  corpus_absent both legs** (the v2 set's ids live — the whole point of
  the remap). The B disclosure fails are recorded, never massaged: a
  fail on the no-ACL path is the honest measurement, not a defect to
  fix in the driver.
- The judged passes per leg (the adapter's `_sources_of` for C).
- `run_protocol.py e02 --b-manifest ... --b-rows <B rows> --c-manifest ...
  --c-rows <C rows> --set <v2 set> --reference-manifest <new> --thresholds
  signed-thresholds-w3.json
  --created-utc <pinned>` → check 2's evidence. The gain classes
  (multi_hop/ambiguous) now COVERED — the verdict reads measured, not
  not_covered.

## Phase 3 — the coexistence live comparison (check 5, W2)

1. Deploy the agentic path on the venue (the activation playbook:
   `docs/rollouts/v08-rollout.md`'s activation, the AGENT_ENABLED=1 lane —
   the agent deployment is DELETED since the campaign cleanup; redeploy
   from the committed manifests).
2. Control phase: the legacy path alone, the measurement JSONs keyed by
   case id (`http_status` or `ok`, `wall_ms`).
3. Loaded phase: the same legacy path under the concurrent agentic load
   (the agent-load record carries an INDEPENDENT request count — the
   saturation check needs it).
4. `run_protocol.py coexistence --control <json> --loaded <json>
   --agent-load <json> --limits
   _bmad-output/implementation-artifacts/coexistence-limits-v2-2026-12-01/legacy-limits-v2.draft.json
   --lineage <the corpus fingerprint + v2 set digest> --out
   coexistence.report.json --created-utc <pinned>`.
   The limits' `status: agreed` opens the verdict; the lineage check binds
   them to THIS measurement.

## Phase 4 — close and cleanup

1. Both reports + the new reference + the signed thresholds committed (the
   campaign dir `_bmad-output/implementation-artifacts/w3-w2-campaign-<date>/`).
2. The checklist + the completion plan flipped from the artifacts (the
   W8 discipline): check 2 CLOSED, check 5 CLOSED → the S4 exit arithmetic.
3. Cleanup: the obs stack restored (chatqna env → baseline, the CRs and
   netpols deleted, the PVCs verified gone INCLUDING ownerRef), the agentic
   path deactivated (the rollback playbook), every port-forward killed, the
   ghost check printed in the run report.

## The gates that must stay green

`test:rag-benchmarks` (the protocol list incl. the two contract tests) on
every MR that carries the campaign artifacts. The commit discipline: one
MR per phase-pair, never one mega-MR.
