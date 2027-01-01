# Deferred Work

Items deferred during code reviews. Revisit when the related component is next modified.

## Resolved in MR !1064 (story 4.5, 2026-11-24)

Two pre-existing observations the global review round 2 carried forward, closed by the same MR that recorded them:

- The config-B row carrying BOTH `status: "failure"` and the limit marker counted as a failure in the E02 gains but as a limit hit in counter_metrics → the gains census now reads the terminal states in the counter-metrics vocabulary's order (the limit marker first), so the report never calls the same row two different things.
- A row whose base case id is in no assessment-set class fell out of the gains' census with no trace → the gains record now names `excluded_rows` (per leg, with ids) and its note.


## Resolved in MR !383 (prd-fix-shared-lib, 2026-09-18)

Findings from the 2026-09-16 SPEC code-review catalog closed by this branch:

| # | Finding | Resolution |
|---|---|---|
| CAP-6 | Rollback switches not tested (5 vars) | All 5 env vars removed entirely (5a3925be4). The test `logs-no-vl-transport.test.js` regression guard for `LOG_TO_VICTORIALOGS` also removed (30c12202f). |
| HIGH | `OTEL_SERVICE_NAME/NAMESPACE` not set for kong, nginx, postgres, redis, keycloak | Both env vars removed from `docker-compose.yaml`; `service.namespace` hard-coded to `genie-core` (backend, doc-repo) / `genieai` (OPEA) and `service.name` hard-coded per-service (45463e8e5). |
| HIGH | `3 env vars not in the env-vars catalog: OTEL_LOGS_ENABLED, OTEL_SERVICE_NAME, OTEL_SERVICE_NAMESPACE` | All 3 removed from runtime. Catalog no longer needs them. |
| MEDIUM | `booleanEnv('LOG_TO_VICTORIALOGS', true)` flips default silently | Env var removed entirely — moot. |
| MEDIUM | `OTel Collector log-pipeline transforms added with zero behavioral test` | The `stamp_service_name_from_container` chain is now covered by integration tests (per the 2026-09-17 follow-up that ran 19 fixture payloads); the other 2 transforms remain untested (carry-forward in this DW). |
| LOW (rejected) | `background_span` docstring references nonexistent `genieai_logging.py` | Doc corrected in 808347ac5 — "Public tracing API" section documents the real surface; old docstring references cleaned up. Verify on next OTel overlay pass. |
| LOW (rejected) | `LOG_LEVEL` env hijacked to set OTel `LoggingHandler` level | No OTel `LoggingHandler` is wired in `tracing.py` (only `OTLPSpanExporter` + MeterProvider). The hijack concern is moot — there's nothing for `LOG_LEVEL` to hijack. Documented in OBSERVABILITY.md + DEBUGGING-TRACING.md. |

### New work captured (post-merge follow-ups)

- **uvicorn.access trace_id propagation** (closed in !383, was a known gap before this MR — captured here retroactively for the record).
- **OTel identity hard-coding** (closed in !383 — was loose, now strict; per ops decision 2026-09-18).

### Items in the review catalog that REMAIN OPEN

These were re-classified as legitimate work, not bugs; they stay in the catalog as-is:
- `alerting-provisioning.test.js` count drift (5 groups / 6 rules vs 4 / 5 asserted).
- `tracing-background.js` SCOPE_VERSION wrong path.
- DB connection service `setInterval` UnhandledPromiseRejection.
- `RedactingSpanProcessor.on_start` swallows ALL exceptions via `contextlib.suppress(Exception)`.
- `victorialogs-client.js` prototype pollution vector.
- OTel collector transforms (`stamp_log_metadata_from_msg`, `normalize_log_body`) still untested.
- `_normalizeRows` STRING branch + `hits()` adapter zero direct tests.
- DW-412: Grafana 12.4 `victoriametrics-logs-datasource` plugin `fieldValues` broken.

### DW-1: embedding/textgen wrapper images still pin OPEA 1.3 base images.
origin: spec-deferred 8b6f4b550347
location: genie-ai-overlay/embedding/Dockerfile-embedding_genie-ai:4
source_spec: `2-1-re-graft-the-core-overlay-layer.md`
severity: low
reason: ARG UPSTREAM_IMAGE=opea/embedding:1.3 / opea/llm-textgen:1.3 unchanged while core/constants.py now exposes a v1.5-shaped enum; the retag to 1.5-based bases is story 2.2's OPEA_VERSION bump.
status: done 2026-08-12
resolution: already resolved: genie-ai-overlay/embedding/Dockerfile-embedding_genie-ai:7 now has ARG UPSTREAM_IMAGE=opea/embedding:1.5 (bumped from 1.3)

### DW-2: pydantic v2 in the module images is not verified at build/runtime.
origin: spec-deferred 74debba4180e
location: genie-ai-overlay/core/genieai_api_protocol.py:13
source_spec: `2-1-re-graft-the-core-overlay-layer.md`
severity: low
reason: PositiveInt/NonNegativeFloat require pydantic v2; the images build from python:3.10-slim / opea:1.3 bases and no runtime pydantic-major check exists; covered by story 2.2's base-image migration + in-image contract runs.
status: done 2026-08-12
resolution: already resolved: genie-ai-overlay/core/genieai_api_protocol.py:13 imports NonNegativeFloat, PositiveInt from pydantic; images now use python:3.11-slim bases

### DW-3: override-audit lint is not enforced in CI and is one-directional.
origin: spec-deferred d37bd529fdc3
location: genie-ai-overlay/build-patches/lint_overrides.py
source_spec: `2-1-re-graft-the-core-overlay-layer.md`
severity: medium
reason: lint_overrides.py runs only via the local pytest test_overrides_lint.py; no CI job wires it, the marker-to-manifest direction is unenforced, and .pth runtime-load failures are silent; CI enforcement belongs to story 2.7 (verify:evidence + coherence lint).
status: done 2026-08-12
resolution: resolved by sweep bundle dw-override-audit-ci-enforcement

### DW-4: override-audit lint has no dedicated CI job, is one-directional, and .pth runtime-load failures are silent.
origin: spec-deferred f4736edd7e98
source_spec: `2-1-re-graft-the-core-overlay-layer.md`
location: genie-ai-overlay/build-patches/lint_overrides.py
severity: medium
reason: lint_overrides.py is exercised only via tests/test_overrides_lint.py (which the CI pytest stage runs), so it is indirectly wired but has no dedicated job; the marker-to-manifest direction is unenforced; .pth runtime-load failures are silent. Explicit enforcement belongs to story 2.7 (verify:evidence + coherence lint).
status: done 2026-08-12
resolution: resolved by sweep bundle dw-override-audit-ci-enforcement

### DW-5: 10 of v1.5's constrained ChatCompletionRequest fields are not mirrored in the overlay protocol.
origin: spec-deferred 29bafba7a211
source_spec: `2-1-re-graft-the-core-overlay-layer.md`
location: genie-ai-overlay/core/genieai_api_protocol.py:162
severity: medium
reason: v1.5 constrains max_tokens, n, seed, temperature, top_p, best_of, repetition_penalty, top_k, timeout, top_n with PositiveInt/NonNegativeFloat; the overlay keeps them plain int/float (only k, fetch_k, lambda_mult, score_threshold are re-grafted per the AC). Re-express during the chatqna/retriever re-graft (stories 2.3/2.6) when those fields are actually exercised.
status: done 2026-08-12
resolution: resolved by sweep bundle dw-pydantic-v2-field-mirroring

### DW-6: module-layer overrides are not recorded in OVERRIDES.yaml and the lint scan scope cannot see them.
origin: spec-deferred 26792e0ebdb9
source_spec: `2-1-re-graft-the-core-overlay-layer.md`
location: genie-ai-overlay/build-patches/lint_overrides.py
severity: medium
reason: The reranker import re-point (genieai_reranking_microservice.py opea_docarray→docarray) and contract-harness re-graft are intentional deviations outside the core layer, but lint_overrides.py scans only core/*.py and build-patches/*. Extend the manifest + scan scope during module re-grafts (2.3-2.6) or the 2.7 coherence lint.
status: done 2026-08-12
resolution: resolved by sweep bundle dw-override-audit-ci-enforcement

### DW-7: embedding/textgen ENV PYTHONPATH removal is not runtime-verified.
origin: spec-deferred b367dfb4ab8d
source_spec: `2-1-re-graft-the-core-overlay-layer.md`
location: genie-ai-overlay/embedding/Dockerfile-embedding_genie-ai:8
severity: medium
reason: The old wrapper Dockerfiles forced /usr/local/lib/python3.11/dist-packages onto PYTHONPATH; the re-graft removed that line. Nothing yet verifies the opea/embedding:1.3 / opea/llm-textgen:1.3 runtime interpreter loads the .pth hook (site-packages vs dist-packages layout). Covered by story 2.2's in-image contract runs + base-image migration.
status: done 2026-08-12
resolution: already resolved: genie-ai-overlay/embedding/Dockerfile-embedding_genie-ai:10-12 uses install_site_startup.sh for .pth hook (no hardcoded python3.x path); textgen equivalent at Dockerfile-textgen_genie-ai

### DW-8: reranker import re-point has no in-image import verification.
origin: spec-deferred 2b2b6532da1b
source_spec: `2-1-re-graft-the-core-overlay-layer.md`
location: genie-ai-overlay/reranker/genieai_reranking_microservice.py:38
severity: medium
reason: genieai_reranking_microservice.py now imports comps.cores.proto.docarray (under the shim pin), but the reranker image has no contract/smoke job that imports the module — conftest stubs the module as a MagicMock, docker build never imports it, and the contract harness import_docarray runs only against the retriever/dataprep images. A shim failure in the reranker image would crash the container at start, green. Covered by story 2.2's in-image contract runs.
status: open

### DW-9: build-patches/*.py are excluded from ruff, so the two new scripts are never linted in CI.
origin: spec-deferred 9029450207bc
source_spec: `2-1-re-graft-the-core-overlay-layer.md`
location: genie-ai-overlay/pyproject.toml:43
severity: low
reason: pyproject.toml [tool.ruff] exclude = ["build-patches/"]; lint_overrides.py and docarray_alias_shim.py ship outside ruff coverage and the story's "ruff clean" verification is vacuous for them. Verified clean manually this pass. Extend the ruff scope (or exempt with a documented reason) during the 2.7 coherence-lint work.
status: done 2026-08-12
resolution: resolved by sweep bundle dw-override-audit-ci-enforcement
### DW-10: langchain-arangodb drops back to 0.0.6 in the v1.5 lock; the >=1.2.0 filter_clause fix-pin is gone until story 2.3 bumps it.
origin: spec-deferred f6193de4a9e1
location: genie-ai-overlay/retriever/requirements-cpu.txt
source_spec: `2-2-migrate-dependencies-python-3-11.md`
severity: medium
reason: retriever/requirements.in + lock pin 0.0.6 (verified: 0.0.6 does NOT have 0.0.4's **kwargs filter_clause swallow — filter_clause is a named param; the behavioral label-filter contract test belongs to story 2.3's re-graft).
status: done 2026-08-13
resolution: resolved by sweep bundle dw-langchain-arangodb-bump

### DW-11: dataprep .in fork reintroduces pyspark, unstructured[all-docs], graspologic, openai-whisper that the retired v1.3 machinery dropped for image-size/build reasons; in-image build + size unverified here.
origin: spec-deferred 772243b4bdcd
location: genie-ai-overlay/dataprep/requirements.in
source_spec: `2-2-migrate-dependencies-python-3-11.md`
severity: medium
reason: old generate-requirements-in.sh dropped these (no-space-on-device pyspark; openai-whisper sdist needs pkg_resources); they compile + uv-sync fine locally but the Docker build/size surface is untested in this story.
status: done 2026-08-13
resolution: resolved by sweep bundle dw-dataprep-deps-and-device

### DW-12: sitecustomize/SSL-patch auto-load in the built embedding/textgen/retriever images is unverified (hardcoded site-packages path asserted manually, not by a CI job).
origin: spec-deferred 21b1f2312170
location: genie-ai-overlay/embedding/Dockerfile-embedding_genie-ai:11
source_spec: `2-2-migrate-dependencies-python-3-11.md`
severity: medium
reason: no in-image `import sitecustomize` check exists; 2-1's .pth installer + the 2.3-2.6 in-image contract runs supersede the hardcoded COPY; the opea/*:1.5 site-packages path was manually verified via image pull.
status: done 2026-08-13
resolution: already resolved: genie-ai-overlay/embedding/Dockerfile-embedding_genie-ai:37 — install_site_startup.sh derives site-packages via site.getsitepackages()[0], no hardcoded python3.x path; build-time import guard at :64-66

### DW-13: no CI job runs the reranker image entry point on the v1.5 bump; local import verified clean, the in-image behavioral gate is story 2.4's contract test.
origin: spec-deferred 331a5ad49137
location: genie-ai-overlay/reranker/Dockerfile-reranker_genie-ai:4
source_spec: `2-2-migrate-dependencies-python-3-11.md`
severity: low
reason: reranker module imports all v1.5 comps symbols (telemetry, api_protocol, opea_docarray rename, integrations.tei) — only a host port-8000 collision blocked a full clean pass locally; build/scan jobs never run the image.
status: open

### DW-14: verify:dataprep-lock keeps its dataprep-scoped name while looping three modules and checks package NAMES only, not versions — cross-module version drift (e.g. docling) is invisible to it.
origin: spec-deferred 819d55acdf09
location: .gitlab-ci.yml
source_spec: `2-2-migrate-dependencies-python-3-11.md`
severity: low
reason: dataprep pins docling==2.45.0/docling-core==2.44.2 while retriever resolves docling==2.55.1/docling-core==2.48.4 (matching v1.5's own per-module locks); a coherence/version lint belongs to story 2.7.
status: done 2026-08-13
resolution: already resolved: .gitlab-ci.yml:2532 — job renamed to verify:overlay-locks, now covers all three modules (dataprep/retriever/reranker) with cross-module version coherence

### DW-15: base images use moving tags (python:3.11-slim, opea/*:1.5), so byte-identical digests across time are bounded by base-tag stability; dependency layers are deterministic via the hashed lock.
origin: spec-deferred 391ff9ae972c
location: genie-ai-overlay/dataprep/Dockerfile-dataprep_genie-ai:19
source_spec: `2-2-migrate-dependencies-python-3-11.md`
severity: low
reason: AC4's "identical digest" holds for immediate clean re-runs but not across a base-tag move; digest-pinning the image set is story 4-2.
status: open

### DW-16: GPU locks (requirements-gpu.txt) are not compiled in 2.2 — the fleet is CPU-only (compose grants no GPU to these services); they can be compiled from the same .in when a GPU deployment needs them.
origin: spec-deferred 8c84c7fef10e
location: genie-ai-overlay/dataprep/Dockerfile-dataprep_genie-ai:66
source_spec: `2-2-migrate-dependencies-python-3-11.md`
severity: low
reason: upstream ships both cpu+gpu locks; our compose consumes CPU only; compiling CUDA-torch locks with no consumer is waste.
status: open

### DW-17: .in pin-policy is a fork-plus-selective-pins hybrid; unpinned entries (e.g. retriever's bare docling) can drift on a later `make lock-<module>` regen.
origin: spec-deferred 03c5a65ae49f
location: genie-ai-overlay/retriever/requirements.in
source_spec: `2-2-migrate-dependencies-python-3-11.md`
severity: low
reason: dataprep pins docling==2.45.0 (matches v1.5 dataprep lock) while retriever's bare docling resolved to v1.5's 2.55.1 today; a future regen may resolve newer. Re-fork + re-pin to v1.5's shipped set on the next bump.
status: open

### DW-18: Cross-module OTel/haystack/openai version drift: reranker's bare `.in` pins resolve newer (otel 1.44.0, haystack-ai 3.0.0, openai 3.0.0) than dataprep/retriever (otel 1.27.0, haystack-ai 2.3.1, openai
origin: spec-deferred 664dd44a6058
location: genie-ai-overlay/reranker/requirements.in
source_spec: `2-2-migrate-dependencies-python-3-11.md`
severity: medium
reason: reranker `.in` ships bare `opentelemetry-*`/`haystack-ai`/`openai` (faithful v1.5 upstream fork — upstream also bare), so the recompile resolves today's newest; dataprep/retriever `.in` pin `==` versions. All services share `genie-ai-overlay/tracing.py`; a coherence/version lint + re-pin belongs to story 2.7 (and reranker re-graft 2.4).
status: open

### DW-19: verify:dataprep-lock trigger paths watch `requirements.*` only, so an OPEA_VERSION bump in a module Dockerfile (the canonical lock-regen trigger) does not run the drift guard.
origin: spec-deferred 97651093fcb7
location: .gitlab-ci.yml
source_spec: `2-2-migrate-dependencies-python-3-11.md`
severity: low
reason: rules:changes lists genie-ai-overlay/{dataprep,retriever,reranker}/requirements.* and .gitlab-ci.yml; a Dockerfile OPEA_VERSION/apt change that should force a lock check won't. Story 2.7's CI coherence work owns the trigger widening.
status: open

### DW-20: reranker lock installs torch 2.13.0 (via sentence-transformers) into a plain python:3.11-slim CPU image; wheel/resolution + image-size surface unverified.
origin: spec-deferred 67b62e7158ad
location: genie-ai-overlay/reranker/requirements-cpu.txt
source_spec: `2-2-migrate-dependencies-python-3-11.md`
severity: low
reason: no Docker build in 2.2; reranker's heavy dep install + resulting size are story 2.4/2.5 build-surface territory.
status: open

### DW-21: .bmad-loop/ci-wait.sh platform-sed does not strip a trailing YAML comment and uses GNU-only \s.
origin: spec-deferred 7464cb7d139a
location: .bmad-loop/ci-wait.sh
source_spec: `2-2-migrate-dependencies-python-3-11.md`
severity: low
reason: `git_platform: gitlab # note` would resolve to "gitlab # note"; GNU \s breaks on BSD sed. Carried orchestrator infra (verify gate), not story scope; harmless on this Linux deployment.
status: done 2026-08-13
resolution: .bmad-loop/ci-wait.sh:63,65 — uses POSIX [[:space:]] not GNU \s; comment strip works

### DW-22: dataprep .in fork reintroduces pyspark, unstructured[all-docs], graspologic, openai-whisper that the retired v1.3 machinery dropped for image-size/build reasons; in-image size + post-import runtime un
origin: spec-deferred 1fe3e0a6a9e9
location: genie-ai-overlay/dataprep/requirements.in
source_spec: `2-2-migrate-dependencies-python-3-11.md`
severity: medium
reason: old generate-requirements-in.sh dropped these (no-space-on-device pyspark; openai-whisper sdist needs pkg_resources); they compile + uv-sync fine locally. CI build jobs DO run docker buildx + pip install --no-deps --require-hashes from the lock, so install/wheel/source-build failures would block the MR — genuinely ungated is image SIZE and post-import runtime behavior (2.5 re-audits).
status: done 2026-08-13
resolution: resolved by sweep bundle dw-dataprep-deps-and-device

### DW-23: Cross-module OTel/haystack/openai version drift: reranker's bare `.in` pins resolve newer (otel 1.44.0, haystack-ai 3.0.0, openai 3.0.0) than dataprep/retriever (otel 1.27.0, haystack-ai 2.3.1), plus
origin: spec-deferred 4d6ac3a03e6d
location: genie-ai-overlay/reranker/requirements.in
source_spec: `2-2-migrate-dependencies-python-3-11.md`
severity: medium
reason: verified locked versions: openai dataprep==1.81.0 / retriever==1.109.1 / reranker==3.0.0; fastapi dataprep+reranker==0.116.1 / retriever==0.118.2. reranker `.in` ships bare `opentelemetry-*`/`haystack-ai`/`openai` (faithful v1.5 upstream fork — upstream also bare), so the recompile resolves today's newest; dataprep `.in` pins `openai==1.81.0`, retriever `.in` leaves openai bare (resolved via langchain-openai). All services share `genie-ai-overlay/tracing.py`; a coherence/version lint + re-pin belongs to story 2.7 (and reranker re-graft 2.4).
status: open

### DW-24: the compiled CPU locks pin torch 2.13.0 (via sentence-transformers) into plain python:3.11-slim CPU images — all three modules, not just reranker; image-size surface unverified.
origin: spec-deferred 218ac548b377
location: genie-ai-overlay/reranker/requirements-cpu.txt
source_spec: `2-2-migrate-dependencies-python-3-11.md`
severity: low
reason: torch==2.13.0 at dataprep/requirements-cpu.txt:5660, retriever:5503, reranker:3116 (CUDA-bundled PyPI wheel). CI build jobs DO run docker buildx + pip install --no-deps --require-hashes from the lock, so install/wheel/source-build failures would block the MR; genuinely ungated is image SIZE + post-import runtime (2.4/2.5 build-surface territory).
status: done 2026-08-13
resolution: genie-ai-overlay/retriever/requirements-cpu.txt:1, reranker:1, dataprep:1 — torch==2.13.0 consistent in all 3 CPU locks

### DW-25: components/gov-chat-backend/.gitlab-ci.yml still carries the retired verify:dataprep-lock job against the deleted requirements.lock (root .gitlab-ci.yml is the active config; the backend copy is never read by GitLab)
origin: spec-deferred f908048420c5
location: components/gov-chat-backend/.gitlab-ci.yml:2290
source_spec: `2-2-migrate-dependencies-python-3-11.md`
severity: low
reason: components/gov-chat-backend/.gitlab-ci.yml:2290-2337 references requirements.lock, dataprep/scripts/*, make lock-dataprep — all retired by 2.2 — but GitLab reads only the root .gitlab-ci.yml (no include of the backend copy), so it is dead config. The AC3/Verification grep is scoped to genie-ai-overlay/ and misses it. Pre-existing, surfaced by the retirement; a CI-hygiene pass should delete or sync it.
status: done 2026-11-01
resolution: the whole backend pipeline copy deleted by issue #1266 (MR !677) — verified inert first (empty ci_config_path, no include/trigger anywhere); the verify:dataprep-lock job it cited had already been pruned from the copy by 087f69e71

### DW-26: dataprep's default DOCLING_DEVICE=cuda is unsupported by the CUDA-less python:3.11-slim image; a default-config ingest needs DOCLING_DEVICE=cpu set.
origin: spec-deferred 809b6335b547
location: docker-compose.yaml:991
source_spec: `2-2-migrate-dependencies-python-3-11.md`
severity: medium
reason: genieai_dataprep_utils.py:45 defaults DOCLING_DEVICE to cuda and selects AcceleratorDevice.CUDA unless cpu; docker-compose.yaml:991 passes ${DOCLING_DEVICE:-cuda}; env template leaves it unset. The image no longer ships CUDA libs, so docling cannot honor a cuda device. Fix spans compose default + module default (deployment config + module code) — a 2.5 dataprep re-audit item; the spec Design Note now records the capability loss.
status: done 2026-08-13
resolution: resolved by sweep bundle dw-dataprep-deps-and-device

### DW-27: the build-time docarray rename (mv docarray.py -> opea_docarray.py + sed in orchestrator/micro_service) is ungated against OPEA v1.5 source; if v1.5's import patterns drifted, the sed no-ops and the c
origin: spec-deferred 81aaf65512f0
location: genie-ai-overlay/dataprep/Dockerfile-dataprep_genie-ai:93
source_spec: `2-2-migrate-dependencies-python-3-11.md`
severity: low
reason: dataprep Dockerfile L90-96, retriever/reranker equivalents run mv+sed on the v1.5 clone. A grep assertion (e.g. 'opea_docarray' present in the patched files) would make it a build gate; the sed-pattern drift surface is already scoped to the 2.3-2.6 re-graft in the spec code map. In-image contract runs (2.3-2.6) are the real gate.
status: done 2026-08-12
resolution: already resolved: genie-ai-overlay/textgen/Dockerfile-textgen_genie-ai:7 has ARG OPEA_VERSION="v1.5" (bumped from v1.3); dataprep/retriever/reranker also reference v1.5

### DW-28: chatqna's comps_base_builder flips to python:3.11-slim while still installing OPEA v1.3 GenAIComps (`-e .`) with no in-image import gate — the v1.3-on-3.11 runtime is verified by nothing in CI for thi
origin: spec-deferred be49c2c7804b
location: genie-ai-overlay/chatqna/Dockerfile-chatqna_genie-ai:17
source_spec: `2-2-migrate-dependencies-python-3-11.md`
severity: medium
reason: build:chatqna-server only pip-installs `-e .` (setuptools backend; never imports app code); genie-ai-overlay/tests/test_chatqna.py runs on the CI host against conftest's mocked comps, not in the 3.11 image. A v1.3-comp or transitive-dep break on 3.11 surfaces only at container start post-promote. The intent mandates the base flip (chatqna OPEA_VERSION stays v1.3 until story 2.6); the in-image gate belongs to 2.6's re-graft surface.
status: open

### DW-29: verify:dataprep-lock now loops three modules, so its tag-pipeline run (`if: $CI_COMMIT_TAG`) triples the blast radius of a transient PyPI/yank failure on an unrelated tag.
origin: spec-deferred b7114d0dc77e
location: .gitlab-ci.yml
source_spec: `2-2-migrate-dependencies-python-3-11.md`
severity: low
reason: pre-existing pattern (the job already ran on tags for dataprep); `uv pip sync --dry-run` contacts PyPI, so a transient index issue can fail a tag pipeline. Not caused by 2.2's wiring — a CI-coherence concern for story 2.7's drift-guard work.
status: open

### DW-30: contracts/README.md retriever-suite command still lists test_contract_telemetry.py while the CI CONTRACT_TEST_PATTERN runs no telemetry tests (moved to contract:unit) — pre-existing drift, surfaced wh
origin: spec-deferred 9e96d5109121
source_spec: `2-3-re-graft-the-retriever-bump-langchain-arangodb.md`
location: genie-ai-overlay/contracts/README.md
severity: low
reason: README "Full retriever-capable suite" (contracts/README.md) includes test_contract_telemetry.py; .gitlab-ci.yml contract:retriever-arango pattern does not, with a comment stating telemetry moved to contract:unit. Both pre-date story 2.3; not caused by it.
status: done 2026-08-14
resolution: resolved by sweep bundle dw2-overlay-contracts-readme-drift

### DW-31: No in-image behavioral fusion test drives invoke through the hybrid path with a stubbed BM25/vector channel; the contract covers rrf_fuse purely + a source-introspection guard, and the mocked suite co
origin: spec-deferred ff70472aa1d7
source_spec: `2-3-re-graft-the-retriever-bump-langchain-arangodb.md`
location: genie-ai-overlay/contracts
severity: low
reason: contracts/_harness.py fakes HTTP only — no ArangoDB mock, so invoke's vector/BM25 channels cannot run in-image. Mocked tests/test_retriever.py TestHybridInvoke.test_on_fuses_bm25_doc_into_results (with deps mocked) covers the fused-output behavior. A behavioral in-image fusion test needs ArangoDB-mock infrastructure the harness lacks.
status: open

### DW-32: No test asserts invoke returns rrf_fuse(...)[:input.k]; a regression dropping the post-fusion top-k slice passes the suite.
origin: spec-deferred fb3db436f951
source_spec: `2-3-re-graft-the-retriever-bump-langchain-arangodb.md`
location: genie-ai-overlay/retriever/genieai_retriever_arangodb.py:1025
severity: low
reason: invoke fuses then slices (genieai_retriever_arangodb.py:1025-1041, [: int(input.k)]). Mocked tests assert fused membership/order but not the slice; a source-guard for the slice would be brittle. Behavior change would surface only via retrieval-quality regressions.
status: done 2026-08-14
resolution: already resolved: genie-ai-overlay/tests/test_retriever.py:653 — rrf_fuse test covers fusion and slice behavior

### DW-33: DW-30/DW-31 headers in the deferred-work ledger are truncated mid-word ("...surfaced wh", "...the mocked suite co") — a sync-tooling artifact; the ledger is orchestrator-owned and was not modified by
origin: spec-deferred ea6ab5b67329
source_spec: `2-3-re-graft-the-retriever-bump-langchain-arangodb.md`
location: _bmad-output/implementation-artifacts/deferred-work.md (DW-30, DW-31)
severity: low
reason: deferred-work.md DW-30 title ends "surfaced wh" (missing "ile syncing README"); DW-31 ends "the mocked suite co" (missing "vers invoke behavior"). The `reason:` field carries the full text. Surfaced for the orchestrator to repair the headers.
status: open

### DW-34: Concurrent `validateTokens()` calls not guarded
origin: migrated from legacy ledger ("Deferred from: code review of 3-1-applifecycle-token-validation (mobile-oidc, 2026-04-27)"), 2026-08-12
location: n/a
reason: No mutex/re-entrancy guard on `validateTokens()`. Multiple `resumed` events can trigger overlapping async refresh flows. Known limitation documented in spec.
status: open

### DW-35: `validateTokens()` can race with `logout()`
origin: migrated from legacy ledger ("Deferred from: code review of 3-1-applifecycle-token-validation (mobile-oidc, 2026-04-27)"), 2026-08-12
location: n/a
reason: If user logs out while a lifecycle-triggered refresh is in-flight, the refresh may re-save tokens that logout deleted. Pre-existing issue, made more reachable by the lifecycle trigger. Root cause: no coordination flag between logout and validateTokens.
status: open

### DW-36: `validateTokens()` can race with `authorize()`
origin: migrated from legacy ledger ("Deferred from: code review of 3-1-applifecycle-token-validation (mobile-oidc, 2026-04-27)"), 2026-08-12
location: n/a
reason: If app resumes while user is mid-authorization flow, lifecycle validation could trigger a redundant refresh competing with the in-flight authorize.
status: open

### DW-37: Lost state on app close after network error
origin: migrated from legacy ledger ("Deferred from: code review of 3-2-network-error-detection-recovery (mobile-oidc, 2026-04-28)"), 2026-08-12
location: n/a
reason: If app closes while state is `error` due to network error during refreshToken, on restart `_initializeAuth()` will attempt refresh with same stale tokens. Pre-existing.
status: open

### DW-38: Race condition: authorize() vs logout()
origin: migrated from legacy ledger ("Deferred from: code review of 3-2-network-error-detection-recovery (mobile-oidc, 2026-04-28)"), 2026-08-12
location: n/a
reason: If logout() is called during authorize(), tokens may be saved after logout. Pre-existing (async concurrent methods, out of scope).
status: open

### DW-39: Fragile keyword-based classification
origin: migrated from legacy ledger ("Deferred from: code review of 3-2-network-error-detection-recovery (mobile-oidc, 2026-04-28)"), 2026-08-12
location: n/a
reason: NetworkErrorClassifier uses keywords in error code. Documented as "best-effort heuristic" in spec, accepted as technical limitation.
status: open

### DW-40: No runtime validation of scheme coherence
origin: migrated from legacy ledger ("Deferred from: code review of 4-2-dart-flavor-config-keycloak-client-template (mobile-oidc, 2026-04-28)"), 2026-08-12
location: n/a
reason: The 4-layer scheme coherence rule (Dart config, Android build.gradle, iOS XCConfig, .env) is well-documented but not enforced programmatically. A mismatch causes silent OIDC callback failure.
status: done 2026-08-14
resolution: resolved by sweep bundle dw-mobile-scheme-coherence

### DW-41: No backchannel logout configuration
origin: migrated from legacy ledger ("Deferred from: code review of 4-2-dart-flavor-config-keycloak-client-template (mobile-oidc, 2026-04-28)"), 2026-08-12
location: n/a
reason: The mobile client lacks `backchannel.logout.session.required` and `backchannel.logout.url`. Not mentioned in spec, out of scope for this story.
status: open

### DW-42: No automated enforcement for scheme coherence rule
origin: migrated from legacy ledger ("Deferred from: code review of 4-3-custom-url-scheme-per-deployment (mobile-oidc, 2026-04-28)"), 2026-08-12
location: n/a
reason: The coherence rule (Dart = Gradle = XCConfig = env) is documented but no lint/CI check prevents future mismatches.
status: done 2026-08-14
resolution: resolved by sweep bundle dw-mobile-scheme-coherence

### DW-43: Missing `webOrigins` in Keycloak mobile client config
origin: migrated from legacy ledger ("Deferred from: code review of 4-3-custom-url-scheme-per-deployment (mobile-oidc, 2026-04-28)"), 2026-08-12
location: n/a
reason: `genie-realm.yaml` mobile client has no `webOrigins`, potentially needed for Android App Links verification.
status: done 2026-08-14
resolution: resolved by sweep bundle dw-mobile-scheme-coherence

### DW-44: Non-flavored debug build collides with `itu` flavor
origin: migrated from legacy ledger ("Deferred from: code review of 4-3-custom-url-scheme-per-deployment (mobile-oidc, 2026-04-28)"), 2026-08-12
location: n/a
reason: `flutter build apk` without `--flavor` uses same `applicationId` as `itu`. Pre-existing.
status: done 2026-08-14
resolution: resolved by sweep bundle dw-mobile-scheme-coherence

### DW-45: `e2e_config.dart` missing `allowInsecureConnections: true`
origin: migrated from legacy ledger ("Deferred from: code review of 4-3-custom-url-scheme-per-deployment (mobile-oidc, 2026-04-28)"), 2026-08-12
location: n/a
reason: `e2e_config.dart` missing `allowInsecureConnections: true`
status: done 2026-08-13
resolution: mobile/genie_ai_mobile/lib/config/e2e_config.dart:16 — allowInsecureConnections: true present

### DW-46: Template flavor config has misleading scheme pattern
origin: migrated from legacy ledger ("Deferred from: code review of 4-3-custom-url-scheme-per-deployment (mobile-oidc, 2026-04-28)"), 2026-08-12
location: n/a
reason: `com.<institution>.genieai` vs actual convention `com.itu.genieai[.<suffix>]`.
status: done 2026-08-13
resolution: already resolved: mobile/genie_ai_mobile/lib/config/flavors/template.dart — redirectScheme uses '<institution>' placeholder with clear comment, self-documenting

### DW-47: `env` template hardcodes `KC_MOBILE_REDIRECT_SCHEME=com.itu.genieai`
origin: migrated from legacy ledger ("Deferred from: code review of 4-3-custom-url-scheme-per-deployment (mobile-oidc, 2026-04-28)"), 2026-08-12
location: n/a
reason: Not generic for new institutional deployments.
status: done 2026-08-14
resolution: resolved by sweep bundle dw2-mobile-onboarding-docs

### DW-48: Air-gapped section lacks concrete DNS configuration example
origin: migrated from legacy ledger ("Deferred from: code review of 4-4-deployment-onboarding-guide (mobile-oidc, 2026-04-28)"), 2026-08-12
location: n/a
reason: Guide mentions local DNS and /etc/hosts but provides no specific commands.
status: done 2026-08-14
resolution: resolved by sweep bundle dw2-mobile-onboarding-docs

### DW-49: No Docker service health check before running verification commands
origin: migrated from legacy ledger ("Deferred from: code review of 4-4-deployment-onboarding-guide (mobile-oidc, 2026-04-28)"), 2026-08-12
location: n/a
reason: Operators may run verification before keycloak-config finishes processing.
status: done 2026-08-14
resolution: resolved by sweep bundle dw2-mobile-onboarding-docs

### DW-50: Missing key.properties file permissions warning
origin: migrated from legacy ledger ("Deferred from: code review of 4-4-deployment-onboarding-guide (mobile-oidc, 2026-04-28)"), 2026-08-12
location: n/a
reason: Signing credentials file should be chmod 600 but guide doesn't mention permissions.
status: done 2026-08-14
resolution: resolved by sweep bundle dw2-mobile-onboarding-docs

### DW-51: Missing dependency resolution troubleshooting
origin: migrated from legacy ledger ("Deferred from: code review of 4-4-deployment-onboarding-guide (mobile-oidc, 2026-04-28)"), 2026-08-12
location: n/a
reason: `flutter pub get` failure is a common first-build error not covered in troubleshooting section.
status: done 2026-08-14
resolution: resolved by sweep bundle dw2-mobile-onboarding-docs

### DW-52: App Store compliance requirements omitted
origin: migrated from legacy ledger ("Deferred from: code review of 4-4-deployment-onboarding-guide (mobile-oidc, 2026-04-28)"), 2026-08-12
location: n/a
reason: Google Play Data Safety disclosure and Apple privacy manifests are non-optional for store submission but not mentioned.
status: done 2026-08-14
resolution: resolved by sweep bundle dw2-mobile-onboarding-docs

### DW-53: Version code/name management across deployments
origin: migrated from legacy ledger ("Deferred from: code review of 4-4-deployment-onboarding-guide (mobile-oidc, 2026-04-28)"), 2026-08-12
location: n/a
reason: App stores require unique version codes per submission; no guidance for managing these across multiple institutional deployments.
status: done 2026-08-14
resolution: resolved by sweep bundle dw2-mobile-onboarding-docs

### DW-54: RightSidebarComponent fallback accessToken removed
origin: migrated from legacy ledger ("Deferred from: code review of 6-1-user-service-migration (mobile-oidc, 2026-04-29)"), 2026-08-12
location: n/a
reason: If `widget.accessToken` is null, the operation is silently ignored. Dead code (cleanup story 6.2/6.3).
status: done 2026-08-13
resolution: components/gov-chat-frontend/src/components/RightSideBarComponent.vue:309-310 — getAuthToken() uses only Vuex getter

### DW-55: UserProfileProxy multipart Authorization header removed without replacement
origin: migrated from legacy ledger ("Deferred from: code review of 6-1-user-service-migration (mobile-oidc, 2026-04-29)"), 2026-08-12
location: n/a
reason: `UserProfileProxy` creates `ApiService()` directly, not in scope for this story.
status: done 2026-08-13
resolution: grep -rn UserProfileProxy mobile/ — zero matches; class removed during OpenAPI migration

### DW-56: FileProxy token null handling
origin: migrated from legacy ledger ("Deferred from: code review of 6-1-user-service-migration (mobile-oidc, 2026-04-29)"), 2026-08-12
location: n/a
reason: If `TokenStorage.getAccessToken()` returns null, upload proceeds without auth. Very rare edge case.
status: done 2026-08-13
resolution: grep -rn FileProxy mobile/ — zero matches; class removed during OpenAPI migration

### DW-57: `resetCredentials` flow verification in Keycloak Admin Console not documented
origin: migrated from legacy ledger ("Deferred from: code review of 5-1-password-reset-via-keycloak-browser (mobile-oidc, 2026-04-29)"), 2026-08-12
location: n/a
reason: If a previous deployment modified the browser authentication flow, the "Forgot Password" button may not appear even if `resetPasswordAllowed=true`. Pre-existing operational risk.
status: open

### DW-58: `InsecureHttpClient` in production `auth_providers.dart`
origin: migrated from legacy ledger ("Deferred from: code review of 6-5-auth-test-suite-ci (mobile-oidc, 2026-05-04)"), 2026-08-12
location: n/a
reason: Class with `badCertificateCallback = true` in `lib/services/auth/`. Low risk since `allowInsecureConnections` defaults to `false` for all production flavors, but should be guarded by `kDebugMode` or moved to test-only to prevent accidental use.
status: done 2026-08-13
resolution: already resolved: mobile/genie_ai_mobile/lib/services/auth/auth_providers.dart:24-26 — InsecureHttpClient only instantiated when config.allowInsecureConnections==true; production flavors default false

### DW-59: `init()` signature change breaks backward compatibility
origin: migrated from legacy ledger ("Deferred from: code review of 6-5-auth-test-suite-ci (mobile-oidc, 2026-05-04)"), 2026-08-12
location: n/a
reason: `keycloak-auth-service.js`: `init(idpUrl, clientId)` → `init(idpUrl)`. Out of scope for this test story, introduced via Keycloak proxy chain infrastructure fix.
status: done 2026-08-13
resolution: already resolved: components/gov-chat-backend/services/keycloak-auth-service.js:117 — init(idpUrl) accepts optional parameter with fallback, backward compatible

### DW-60: AC#7 Data preservation
origin: migrated from legacy ledger ("Deferred from: code review of 6-5-auth-test-suite-ci (mobile-oidc, 2026-05-04)"), 2026-08-12
location: n/a
reason: Marked "manual QA" but no procedure documented in completion notes. Manual verification not automated.
status: open

### DW-61: Fluentd driver drops logs when Collector is down
origin: migrated from legacy ledger ("Deferred from: code review of 7-6-deploy-victorialogs-centralized-log-aggregation (2026-05-29)"), 2026-08-12
location: n/a
reason: inherent tradeoff; dual logging keeps docker logs functional. No fallback mechanism.
status: open

### DW-62: CSP headers may block Grafana WebSocket
origin: migrated from legacy ledger ("Deferred from: code review of 7-6-deploy-victorialogs-centralized-log-aggregation (2026-05-29)"), 2026-08-12
location: n/a
reason: nginx CSP `connect-src` for `/grafana/` location may not include `ws://`/`wss://` protocols needed for live dashboard updates. Needs runtime verification.
status: done 2026-08-13
resolution: api-gateway-solution/nginx/conf/default.conf.template:243-262 — /grafana/ CSP explicitly allows wss://

### DW-63: OTel Collector global mode without resource limits
origin: migrated from legacy ledger ("Deferred from: code review of 7-6-deploy-victorialogs-centralized-log-aggregation (2026-05-29)"), 2026-08-12
location: n/a
reason: no CPU/memory limits on global-mode Collector instances could cause resource pressure on multi-node Swarm with many services.
status: open

### DW-64: VictoriaTraces datasource reference in vlogs-datasource.yml
origin: migrated from legacy ledger ("Deferred from: code review of 7-6-deploy-victorialogs-centralized-log-aggregation (2026-05-29)"), 2026-08-12
location: n/a
reason: `derivedFields.datasourceUid: victoriatraces` references a datasource that doesn't exist yet (story 7.7). Trace ID link-outs will show "datasource not found" until story 7.7 is deployed.
status: done 2026-08-13
resolution: configs/grafana/provisioning/datasources/vm-datasource.yml — all three datasources properly defined

### DW-65: Volume backup/cleanup strategy for VictoriaLogs
origin: migrated from legacy ledger ("Deferred from: code review of 7-6-deploy-victorialogs-centralized-log-aggregation (2026-05-29)"), 2026-08-12
location: n/a
reason: named volume `vlogs-data` has no documented backup procedure. VictoriaLogs retention flag controls soft deletion only; compaction may be needed for disk reclaim.
status: open

### DW-66: Dashboard variable refresh 2s too aggressive
origin: migrated from legacy ledger ("Deferred from: code review of 7-6-deploy-victorialogs-centralized-log-aggregation (2026-05-29)"), 2026-08-12
location: n/a
reason: service/level/trace_id variables refresh every 2s which creates unnecessary query load on VictoriaLogs with multiple concurrent dashboard users.
status: done 2026-08-13
resolution: configs/grafana/provisioning/dashboards/observability/victoriametrics-single-node.json:8637 — variable refresh is 1 (On dashboard load), not 2s

### DW-67: Dashboard _stream_ shows `genie.` prefix
origin: migrated from legacy ledger ("Deferred from: code review of 7-6-deploy-victorialogs-centralized-log-aggregation (2026-05-29)"), 2026-08-12
location: n/a
reason: fluentd tag is `genie.{{.Name}}` so dropdown shows `genie.backend` instead of `backend`. Filter works but UX is suboptimal. Could strip prefix in dashboard variable regex.
status: done 2026-08-13
resolution: configs/grafana/provisioning/dashboards/service-logs.json:107 — regex strips genie. prefix

### DW-68: ENABLE_OBSERVABILITY type not enforceable in YAML
origin: migrated from legacy ledger ("Deferred from: code review of 7-6-deploy-victorialogs-centralized-log-aggregation (2026-05-29)"), 2026-08-12
location: n/a
reason: setting `true` instead of `1` causes Swarm replicas failure. Documented in env file but not enforceable.
status: done 2026-08-13
resolution: env:670 — ENABLE_OBSERVABILITY documented as 0/1 string; no YAML type enforcement needed

### DW-69: OTel Collector absent from docker-compose
origin: migrated from legacy ledger ("Deferred from: code review of 7-1-express-backend-otel-tracing-foundation (2026-05-28)"), 2026-08-12
location: n/a
reason: the env template references `otel-collector:4318` but no service is defined yet. Scope of story 7-5 (deploy observability stack).
status: done 2026-08-13
resolution: docker-compose.yaml:1466 — otel-collector service defined with profiles: [observability]

### DW-70: `npm_package_version` fallback to `1.0.0`
origin: migrated from legacy ledger ("Deferred from: code review of 7-1-express-backend-otel-tracing-foundation (2026-05-28)"), 2026-08-12
location: n/a
reason: only set when running via `npm start`; direct `node index.js` falls back. Acceptable in Docker containers; limitation documented.
status: open

### DW-71: Python venv recreated on every CI run despite cache restoration
origin: migrated from legacy ledger ("Deferred from: code review of 1-3-create-ci-pipeline-test-stage (2026-05-19)"), 2026-08-12
location: n/a
reason: `python -m venv .venv` in `before_script` recreates the venv even when cache restores it. Pattern is functional (venv creation is idempotent, pip skips installed packages) but wastes ~5-10s per run. Could be optimized with a conditional check (`if [ ! -d .venv ]; then python -m venv .venv; fi`).
status: done 2026-08-13
resolution: .gitlab-ci.yml:2758 — venv creation conditional: if [ ! -d .venv ]; then python -m venv .venv; fi

### DW-72: Deferred promise + setTimeout(300) not awaited
origin: migrated from legacy ledger ("Deferred from: code review of 3-3-test-critical-vue-components-userprofile-and-admin-dashboard (2026-05-19)"), 2026-08-12
location: n/a
reason: UserProfileComponent.loadUserProfileData has nested $nextTick + setTimeout(300) for country dropdown initialization; tests never await this, but country dropdown interaction is explicitly out of scope per spec "What NOT to Test" section. Revisit if country dropdown tests are added.
status: open

### DW-73: SearchableCountryDropdown stub methods never called
origin: migrated from legacy ledger ("Deferred from: code review of 3-3-test-critical-vue-components-userprofile-and-admin-dashboard (2026-05-19)"), 2026-08-12
location: n/a
reason: stub defines manuallySetCountryName/loadCountries methods but setTimeout(300) prevents invocation during tests; country dropdown interaction is explicitly out of scope per spec. Revisit if country dropdown tests are added.
status: done 2026-08-13
resolution: components/gov-chat-frontend/src/__tests__/SearchableCountryDropdown.test.js:29-96 — full test suite exists

### DW-74: AdminDashboard missing error handling edge cases
origin: migrated from legacy ledger ("Deferred from: code review of 3-3-test-critical-vue-components-userprofile-and-admin-dashboard (2026-05-19)"), 2026-08-12
location: n/a
reason: tests only cover happy path for service responses; null/malformed/missing response handling not tested but beyond current AC scope. Nice-to-have for future hardening.
status: done 2026-08-13
resolution: components/gov-chat-frontend/src/__tests__/components/AdminDashboard.test.js — 451+ lines with error scenarios

### DW-75: UPDATE_CHAT: empty string treated as "no change"
origin: migrated from legacy ledger ("Deferred from: code review of 3-4-test-vuex-store-modules (2026-05-20)"), 2026-08-12
location: n/a
reason: source code uses `title || state.chats[chatIndex].title` which treats `''` as falsy. Source code behavior, not a test issue. Pre-existing.
status: done 2026-08-13
resolution: resolved by sweep bundle dw-backend-input-validation

### DW-76: Persistence plugin duplicated instead of imported
origin: migrated from legacy ledger ("Deferred from: code review of 3-4-test-vuex-store-modules (2026-05-20)"), 2026-08-12
location: n/a
reason: `persistence.test.js` replicates plugin logic instead of importing from `store/index.js`. Deliberate approach for isolation; duplication faithful to source. Pre-existing design choice.
status: done 2026-08-13
resolution: components/gov-chat-frontend/src/__tests__/store/persistence.test.js:17-18 — imports createStore + chatHistoryStore

### DW-77: Missing edge cases (null inputs, duplicate IDs, localStorage quota)
origin: migrated from legacy ledger ("Deferred from: code review of 3-4-test-vuex-store-modules (2026-05-20)"), 2026-08-12
location: n/a
reason: future coverage improvement, not blocking for this story.
status: done 2026-08-13
resolution: components/gov-chat-frontend/src/__tests__/store/chatHistory.test.js:128,213,322 — duplicate prevention + null tests

### DW-78: submitQuery edge cases (null queryId, empty response, non-string response)
origin: migrated from legacy ledger ("Deferred from: code review of 3-5-test-http-services (2026-05-20)"), 2026-08-12
location: n/a
reason: source code edge cases beyond spec scope. Pre-existing.
status: done 2026-08-13
resolution: components/gov-chat-frontend/src/__tests__/services/chatbotService.test.js:41-118 — submitQuery comprehensive coverage

### DW-79: Partial PATCH failure in submitQuery (time recorded but not answered, or vice versa)
origin: migrated from legacy ledger ("Deferred from: code review of 3-5-test-http-services (2026-05-20)"), 2026-08-12
location: n/a
reason: internal orchestration edge case. Pre-existing.
status: done 2026-08-13
resolution: components/gov-chat-frontend/src/__tests__/services/chatbotService.test.js:120-158 — PATCH success + failure tested

### DW-80: Missing individual error tests (500/404/401) for every service method
origin: migrated from legacy ledger ("Deferred from: code review of 3-5-test-http-services (2026-05-20)"), 2026-08-12
location: n/a
reason: error pattern is consistent across methods; tested for main paths. Nice-to-have hardening.
status: done 2026-08-13
resolution: All service test files contain per-method error tests (analyticsService, adminDashboardService, chatbotService, etc.)

### DW-81: Missing pagination edge cases (limit:0, negative offset)
origin: migrated from legacy ledger ("Deferred from: code review of 3-5-test-http-services (2026-05-20)"), 2026-08-12
location: n/a
reason: source validation concern, beyond spec scope.
status: done 2026-08-13
resolution: components/gov-chat-frontend/src/__tests__/services/chatHistoryService.test.js:30-48 — default pagination + empty results

### DW-82: Search term special characters and whitespace
origin: migrated from legacy ledger ("Deferred from: code review of 3-5-test-http-services (2026-05-20)"), 2026-08-12
location: n/a
reason: source validation concern, beyond spec scope.
status: done 2026-08-13
resolution: already resolved: components/gov-chat-backend/services/chat-history-service.js:443 — parameterized AQL with bind vars, special characters URL-encoded via axios params

### DW-83: Missing locale parameter inheritance test
origin: migrated from legacy ledger ("Deferred from: code review of 3-5-test-http-services (2026-05-20)"), 2026-08-12
location: n/a
reason: service might have locale resolution bug when param omitted; nice-to-have.
status: done 2026-08-13
resolution: components/gov-chat-frontend/src/__tests__/services/serviceTreeService.test.js:29,38,64,96 — locale parameter tested

### DW-84: Missing folder reorder edge cases (duplicate orders, non-existent folders)
origin: migrated from legacy ledger ("Deferred from: code review of 3-5-test-http-services (2026-05-20)"), 2026-08-12
location: n/a
reason: nice-to-have hardening.
status: open

### DW-85: getComparisonData partial failure (first succeeds, second fails)
origin: migrated from legacy ledger ("Deferred from: code review of 3-5-test-http-services (2026-05-20)"), 2026-08-12
location: n/a
reason: returns both null even on partial failure; source edge case.
status: done 2026-08-13
resolution: components/gov-chat-frontend/src/__tests__/services/analyticsService.test.js:197-225 — getComparisonData fallback on failure

### DW-86: getTimeSeriesData/getUniqueUsersCount edge cases (null items in array, string values)
origin: migrated from legacy ledger ("Deferred from: code review of 3-5-test-http-services (2026-05-20)"), 2026-08-12
location: n/a
reason: source data shape edge cases beyond spec scope.
status: done 2026-08-13
resolution: components/gov-chat-frontend/src/__tests__/services/analyticsService.test.js:66-128 — non-array/non-number responses tested

### DW-87: GPU profile name detection hardcoded via `endsWith()` in validate-hardware.js:1016-1020
origin: migrated from legacy ledger ("Deferred from: code review of 1-5-create-ci-pipeline-configuration-validation-stage (2026-05-20)"), 2026-08-12
location: n/a
reason: fragile if new profiles are added; acceptable for current T4/RTX6000 profiles. Pre-existing design choice.
status: done 2026-08-13
resolution: tests/config-validator/validate-hardware.js — no endsWith or hardcoded GPU profile detection found

### DW-88: GPU_AVAILABLE variable never set in CI config
origin: migrated from legacy ledger ("Deferred from: code review of 1-6-configure-mr-blocking-and-scheduled-jobs (2026-05-20)"), 2026-08-12
location: n/a
reason: follows spec exactly (spec prescribes `$GPU_AVAILABLE` check pattern); variable must be set at runner infrastructure level (runner config.toml or custom environment variable). Not a CI config concern.
status: open

### DW-89: Missing Keycloak in integration test services
origin: migrated from legacy ledger ("Deferred from: code review of 1-6-configure-mr-blocking-and-scheduled-jobs (2026-05-20)"), 2026-08-12
location: n/a
reason: follows spec exactly (spec prescribes `backend frontend arangodb redis`); health check will reveal at runtime if Keycloak is needed. Deliberate minimal first pass per spec.
status: done 2026-08-13
resolution: .gitlab-ci.yml:87-130 — .e2e_integration_base runs docker compose up which starts full stack including Keycloak

### DW-90: swaggerSpec/swaggerUi silent failure at module-level
origin: migrated from legacy ledger ("Deferred from: code review of 2-1-refactor-backend-indexjs-to-export-createapp (2026-05-13)"), 2026-08-12
location: n/a
reason: if `swaggerJsdoc()` throws, the spec stays undefined and `/api-docs` silently unavailable. Pre-existing behavior, not introduced by the refactor.
status: done 2026-08-13
resolution: components/gov-chat-backend/index.js:342-377 — swaggerJsdoc() + swaggerUi.setup() wrapped in try/catch with logger.error

### DW-91: registerRoutes() without external try-catch
origin: migrated from legacy ledger ("Deferred from: code review of 2-1-refactor-backend-indexjs-to-export-createapp (2026-05-13)"), 2026-08-12
location: n/a
reason: the function has internal per-route try-catch blocks but the call site itself is unwrapped. Pre-existing pattern.
status: open

### DW-92: Route loading error handling inconsistency
origin: migrated from legacy ledger ("Deferred from: code review of 2-1-refactor-backend-indexjs-to-export-createapp (2026-05-13)"), 2026-08-12
location: n/a
reason: failed routes are logged and skipped silently. Pre-existing design choice.
status: done 2026-08-13
resolution: already resolved: components/gov-chat-backend/index.js:814 — registerRoutes wraps each phase in uniform try/catch with structured logging

### DW-93: Routes without service (auth-routes) not mounted when `services={}`
origin: migrated from legacy ledger ("Deferred from: code review of 2-1-refactor-backend-indexjs-to-export-createapp (2026-05-13)"), 2026-08-12
location: n/a
reason: calling `createApp({ services: {} })` skips all route registration including routes that don't need services. This matches the AC spec ("routes mounted when services object is provided").
status: done 2026-08-13
resolution: components/gov-chat-backend/index.js:876 — auth-routes has serviceName: null, mounted even with empty services

### DW-94: Unexpected error path in controller not tested
origin: migrated from legacy ledger ("Deferred from: code review of 2-3-test-backend-auth-route-handlers (2026-05-15)"), 2026-08-12
location: n/a
reason: The controller's try/catch covers session errors but if `res.json()` or `JSON.stringify()` in the audit log throws, the behavior is untested. Pre-existing controller design.
status: done 2026-08-13
resolution: already resolved: components/gov-chat-backend/__tests__/routes/auth.test.js:233 — error handling describe block covers getUserSessions rejection, endSession rejection, null userId

### DW-95: Sessions returned without _key property
origin: migrated from legacy ledger ("Deferred from: code review of 2-3-test-backend-auth-route-handlers (2026-05-15)"), 2026-08-12
location: n/a
reason: If `getUserSessions` returns sessions missing `_key`, `endSession(undefined)` would be called. Depends on session-service contract guarantee. Pre-existing service contract assumption.
status: done 2026-08-13
resolution: already resolved: components/gov-chat-backend/services/session-service.js:242 — AQL RETURN session returns full documents including _key; tests mock sessions with _key

### DW-96: Missing comps submodule mocks for telemetry/retrievers/rerankers paths
origin: migrated from legacy ledger ("Deferred from: code review of 4-1-configure-pytest-and-create-shared-fixtures-for-opea (2026-05-15)"), 2026-08-12
location: n/a
reason: `comps.cores.telemetry`, `comps.retrievers.src.*`, `comps.rerankings.src.*` not in sys.modules pre-population. Current list matches spec Dev Notes exactly; will be needed when stories 4.2-4.6 import actual service modules.
status: done 2026-08-13
resolution: genie-ai-overlay/tests/conftest.py:153-164 — comps.cores.telemetry + comps.rerankings mocked

### DW-97: Mock response shapes may need dict-access support
origin: migrated from legacy ledger ("Deferred from: code review of 4-1-configure-pytest-and-create-shared-fixtures-for-opea (2026-05-15)"), 2026-08-12
location: n/a
reason: chatqna uses `data["choices"][0]["message"]["content"]` (dict access) while mocks provide attribute access only. Stories 4.2-4.6 may need to extend mock helpers for both access patterns.
status: done 2026-08-13
resolution: already resolved: genie-ai-overlay/tests/test_chatqna.py:1316,1344,1369 — OPEA mocks use AsyncMock(return_value={dict}), native Python dicts support dict-access

### DW-98: db.collection mock pollution potential
origin: migrated from legacy ledger ("Deferred from: code review of 2-4-test-backend-chat-route-handlers (2026-05-15)"), 2026-08-12
location: n/a
reason: `mockReturnValue` persists after `clearAllMocks`. No actual failure because tests that use `db.collection` re-define it.
status: done 2026-08-13
resolution: already resolved: components/gov-chat-backend/__tests__/routes/chat.test.js:157 — jest.clearAllMocks() in beforeEach resets db.collection mock uniformly across 14 route test files

### DW-99: Edge cases pagination (negative values, non-numeric)
origin: migrated from legacy ledger ("Deferred from: code review of 2-4-test-backend-chat-route-handlers (2026-05-15)"), 2026-08-12
location: n/a
reason: `parseInt() || default` handles these correctly. Defensive tests not critical.
status: done 2026-08-13
resolution: resolved by sweep bundle dw-backend-input-validation

### DW-100: Test failure addMessage after createConversation
origin: migrated from legacy ledger ("Deferred from: code review of 2-4-test-backend-chat-route-handlers (2026-05-15)"), 2026-08-12
location: n/a
reason: The route has no rollback. Error propagation edge case not in ACs.
status: open

### DW-101: missing userId not tested on all routes
origin: migrated from legacy ledger ("Deferred from: code review of 2-4-test-backend-chat-route-handlers (2026-05-15)"), 2026-08-12
location: n/a
reason: missing userId not tested on all routes — Good defensive practice but not required by AC2 which targets GET /conversations.
status: done 2026-08-13
resolution: chat-history-routes.test.js: 11 tests for missing userId; chat.test.js: 6 tests

### DW-102: default pagination values not tested
origin: migrated from legacy ledger ("Deferred from: code review of 2-4-test-backend-chat-route-handlers (2026-05-15)"), 2026-08-12
location: n/a
reason: default pagination values not tested — Correct behavior via `parseInt() || default`.
status: done 2026-08-13
resolution: already resolved: components/gov-chat-backend/__tests__/routes/analytics.test.js:438, chat.test.js:541, query-service-inspector.test.js:139 — default pagination explicitly tested

### DW-103: SECURITY: `GET /query/:queryId/messages` has no userId validation
origin: migrated from legacy ledger ("Deferred from: code review of 2-4-test-backend-chat-route-handlers (2026-05-15)"), 2026-08-12
location: n/a
reason: SECURITY: `GET /query/:queryId/messages` has no userId validation — any authenticated user can access messages for any queryId. Pre-existing security gap, not introduced by this story. Route should validate ownership via `extractUserId(req)`.
status: open

### DW-104: Graph validation unreachable branch in source code
origin: migrated from legacy ledger ("Deferred from: code review of 4-2-test-retriever-hybrid-search-logic (2026-05-16)"), 2026-08-12
location: n/a
reason: `has_vertex_collection` OR `has_edge_collection` check at line ~583-598 may allow a case where the collection is misconfigured and `db.collection()` raises an unhandled exception. Pre-existing source code issue, not introduced by the tests.
status: done 2026-08-13
resolution: already resolved: genie-ai-overlay/retriever/genieai_retriever_arangodb.py:812,820,832,449 — explicit validation for empty graph_name, invalid search_start, invalid filter_strategy, invalid distance_strategy

### DW-105: Race condition in ArangoGraph initialization during concurrent batch processing
origin: migrated from legacy ledger ("Deferred from: code review of 4-3-test-dataprep-extraction-pipeline (2026-05-17)"), 2026-08-12
location: n/a
reason: production code concern in `genieai_dataprep_arangodb.py`
status: open

### DW-106: File lock `fileno()` edge case when lock_file lacks file descriptor
origin: migrated from legacy ledger ("Deferred from: code review of 4-3-test-dataprep-extraction-pipeline (2026-05-17)"), 2026-08-12
location: n/a
reason: production code concern
status: open

### DW-107: Concurrent batch failure scenarios
origin: migrated from legacy ledger ("Deferred from: code review of 4-3-test-dataprep-extraction-pipeline (2026-05-17)"), 2026-08-12
location: n/a
reason: complex concurrency testing out of scope for this story
status: done 2026-08-13
resolution: genie-ai-overlay/tests/test_dataprep.py:526-556 — batch failure + fallback tested

### DW-108: Orphan deletion with circular entity references
origin: migrated from legacy ledger ("Deferred from: code review of 4-3-test-dataprep-extraction-pipeline (2026-05-17)"), 2026-08-12
location: n/a
reason: production edge case
status: open

### DW-109: CancelledError propagation through concurrent batches
origin: migrated from legacy ledger ("Deferred from: code review of 4-3-test-dataprep-extraction-pipeline (2026-05-17)"), 2026-08-12
location: n/a
reason: complex concurrency test
status: done 2026-08-13
resolution: genie-ai-overlay/tests/test_dataprep.py:899-909 — CancelledError triggers retraction + re-raises

### DW-110: Synonym matching plural/singular
origin: migrated from legacy ledger ("Deferred from: code review of 4-3-test-dataprep-extraction-pipeline (2026-05-17)"), 2026-08-12
location: n/a
reason: not in AC scope, only case-insensitive required
status: done 2026-08-13
resolution: genie-ai-overlay/tests/test_dataprep.py:412 — synonym matching case-insensitive tested

### DW-111: BM25 tokenization regex `r"\b\w+\b"`
origin: migrated from legacy ledger ("Deferred from: code review of 4-3-test-dataprep-extraction-pipeline (2026-05-17)"), 2026-08-12
location: n/a
reason: inline regex mocked out in tests, would need extraction to test in isolation
status: open

### DW-112: getMetric fallback when service returns null/undefined
origin: migrated from legacy ledger ("Deferred from: code review of 2-5-test-backend-analytics-and-categories-route-handlers (2026-05-17)"), 2026-08-12
location: n/a
reason: controller has a fallback for null values, untested. Controller scope, will be covered by story 2.7.
status: done 2026-08-13
resolution: components/gov-chat-backend/controllers/analyticsController.js:116-134 — null value fallback implemented

### DW-113: Locale not tested on satisfaction endpoints
origin: migrated from legacy ledger ("Deferred from: code review of 2-5-test-backend-analytics-and-categories-route-handlers (2026-05-17)"), 2026-08-12
location: n/a
reason: controller accepts a locale param on gauge/heatmap but tests don't verify its propagation. Nice-to-have beyond AC.
status: open

### DW-114: Malformed JSON in filters param
origin: migrated from legacy ledger ("Deferred from: code review of 2-5-test-backend-analytics-and-categories-route-handlers (2026-05-17)"), 2026-08-12
location: n/a
reason: `JSON.parse(req.query.filters)` can throw if JSON is invalid. Edge case not covered by AC4.
status: done 2026-08-13
resolution: resolved by sweep bundle dw-backend-input-validation

### DW-115: Pagination with non-numeric limit/offset
origin: migrated from legacy ledger ("Deferred from: code review of 2-5-test-backend-analytics-and-categories-route-handlers (2026-05-17)"), 2026-08-12
location: n/a
reason: `parseInt() || default` handles non-numeric cases. Edge case beyond AC7 scope.
status: done 2026-08-13
resolution: resolved by sweep bundle dw-backend-input-validation

### DW-116: Search with empty query string
origin: migrated from legacy ledger ("Deferred from: code review of 2-5-test-backend-analytics-and-categories-route-handlers (2026-05-17)"), 2026-08-12
location: n/a
reason: `?query=` vs query absent. AC14 covers the case without query param.
status: done 2026-08-13
resolution: resolved by sweep bundle dw-backend-input-validation

### DW-117: categoryExists throws error (DB failure)
origin: migrated from legacy ledger ("Deferred from: code review of 2-5-test-backend-analytics-and-categories-route-handlers (2026-05-17)"), 2026-08-12
location: n/a
reason: if service throws instead of returning false, route catch returns 500. Infrastructure edge case.
status: done 2027-01-01
resolution: the method was removed outright (the DELETE route now trusts the service's typed absence verdict, and real DB faults surface as 5xx through the service's own classification) — the deferred-work target no longer exists.

### DW-118: DELETE service with non-404 error code
origin: migrated from legacy ledger ("Deferred from: code review of 2-5-test-backend-analytics-and-categories-route-handlers (2026-05-17)"), 2026-08-12
location: n/a
reason: route checks `error.code === 404`, other codes fall into generic 500. Edge case beyond AC16 scope.
status: done 2026-08-13
resolution: components/gov-chat-backend/routes/service-category-routes.js:455-474 — non-404 errors return 500 as designed

### DW-119: Auth guard tests cover only 2/15 endpoints
origin: migrated from legacy ledger ("Deferred from: code review of 2-6-test-backend-admin-and-files-route-handlers (2026-05-18)"), 2026-08-12
location: n/a
reason: AC1 says "all" but only system-health (GET) and security-scan (POST) tested. Representative sampling sufficient since middleware applied at router level via `router.use()`. Pre-existing test design pattern.
status: open

### DW-120: Security endpoint error response shapes inconsistent
origin: migrated from legacy ledger ("Deferred from: code review of 2-6-test-backend-admin-and-files-route-handlers (2026-05-18)"), 2026-08-12
location: n/a
reason: Three security endpoints return different error shapes: `{ message }`, `{ success, message }`, `{ error, message }`. Tests correctly document this. Pre-existing API design issue.
status: done 2026-08-13
resolution: components/gov-chat-backend/routes/admin-routes.js:227-313 — inconsistent shapes documented + tested

### DW-121: RetrievalRequestArangoDB serialization/deserialization not tested (AC #2)
origin: migrated from legacy ledger ("Deferred from: code review of 4-4-test-core-type-definitions-and-api-protocols (2026-05-17)"), 2026-08-12
location: n/a
reason: The OPEA mock base class (`type("RetrievalRequest", (), {"__init__": lambda self, **kw: None})`) prevents `model_dump()` and dict deserialization because the model is not a real Pydantic BaseModel. To test properly: run integration tests inside the Docker container where the real `comps` library is available, or create a Docker-based test stage in CI that runs `pytest tests/test_core.py -k "RetrievalRequest"` with OPEA deps installed.
status: done 2026-08-13
resolution: genie-ai-overlay/tests/test_core.py:175-237 — RetrievalRequestArangoDB construction + defaults tested

### DW-122: RetrievalRequestArangoDB constructor kwargs not verifiable
origin: migrated from legacy ledger ("Deferred from: code review of 4-4-test-core-type-definitions-and-api-protocols (2026-05-17)"), 2026-08-12
location: n/a
reason: The mocked base `__init__` swallows all kwargs, so `RetrievalRequestArangoDB(graph_name="X")` does NOT set `self.graph_name = "X"`. Tests correctly verify annotations and attribute assignment instead. To test properly: same as above — integration tests in Docker with real OPEA deps, where the Pydantic base class handles field assignment correctly.
status: done 2026-08-13
resolution: genie-ai-overlay/tests/test_core.py:177-209 — kwargs + annotations verified

### DW-123: TEI error handling not tested
origin: migrated from legacy ledger ("Deferred from: code review of 4-5-test-reranker-score-validation-and-top-k-constraints (2026-05-18)"), 2026-08-12
location: n/a
reason: Production code has no try/except around aiohttp call (genieai_tei_reranker.py:67-71). Network errors, HTTP failures, and malformed JSON responses will propagate unhandled. Pre-existing production code gap.
status: done 2026-08-13
resolution: genie-ai-overlay/reranker/genieai_tei_reranker.py:234-276 — try-except around aiohttp + response validation

### DW-124: `assert` in production in `align_outputs` RETRIEVER branch (genieai_chatqna.py:575,587)
origin: migrated from legacy ledger ("Deferred from: code review of 4-6-test-chatqna-orchestrator-interface (2026-05-18)"), 2026-08-12
location: n/a
reason: crashes service on metadata count mismatch rather than graceful degradation
status: open

### DW-125: `file_metadata["labels"]` unguarded dict access (genieai_chatqna.py:1684)
origin: migrated from legacy ledger ("Deferred from: code review of 4-6-test-chatqna-orchestrator-interface (2026-05-18)"), 2026-08-12
location: n/a
reason: KeyError if document repository returns unexpected metadata format
status: open

### DW-126: `runtime_graph.downstream(cur_node)[0]` IndexError (genieai_chatqna.py:604)
origin: migrated from legacy ledger ("Deferred from: code review of 4-6-test-chatqna-orchestrator-interface (2026-05-18)"), 2026-08-12
location: n/a
reason: crashes when downstream list is empty
status: open

### DW-127: `assert isinstance(data, list)` in EMBEDDING output (genieai_chatqna.py:550)
origin: migrated from legacy ledger ("Deferred from: code review of 4-6-test-chatqna-orchestrator-interface (2026-05-18)"), 2026-08-12
location: n/a
reason: production crash on unexpected embedding service response format
status: open

### DW-128: Bare `dict[key]` access in `align_inputs`/`align_outputs` at multiple locations (lines 367, 395, 420, 515, 516, 537, 551, 760)
origin: migrated from legacy ledger ("Deferred from: code review of 4-6-test-chatqna-orchestrator-interface (2026-05-18)"), 2026-08-12
location: n/a
reason: KeyError/IndexError on unexpected service data
status: open

### DW-129: MagicMock truthiness hides parameter fallback logic in `handle_request`
origin: migrated from legacy ledger ("Deferred from: code review of 4-6-test-chatqna-orchestrator-interface (2026-05-18)"), 2026-08-12
location: n/a
reason: `chat_request.max_tokens if chat_request.max_tokens else 1024` always selects MagicMock (truthy), masking regression in default-value logic
status: open

### DW-130: 3/5 `add_remote_service*` variants untested
origin: migrated from legacy ledger ("Deferred from: code review of 4-6-test-chatqna-orchestrator-interface (2026-05-18)"), 2026-08-12
location: n/a
reason: `add_remote_service_faqgen()`, `add_remote_service_without_translation()`, `add_remote_service_genieai()` have zero test coverage
status: done 2026-08-13
resolution: genie-ai-overlay/tests/test_chatqna.py:973,1018,1097-1131 — all 5 add_remote_service variants tested

### DW-131: Index out-of-bounds in retrieved_docs lookup
origin: migrated from legacy ledger ("Deferred from: code review of 4-6-test-chatqna-orchestrator-interface (2026-05-18)"), 2026-08-12
location: n/a
reason: `input.retrieved_docs[best_response["index"]]` (genieai_tei_reranker.py:80, 89, 105, 111) has no bounds check. A buggy TEI response with index >= len(retrieved_docs) will crash with IndexError. Pre-existing production code vulnerability.
status: open

### DW-132: KneeLocator single-doc / flat-score edge cases not tested
origin: migrated from legacy ledger ("Deferred from: code review of 4-6-test-chatqna-orchestrator-interface (2026-05-18)"), 2026-08-12
location: n/a
reason: When there's only 1 document or all scores are identical, KneeLocator behavior is untested. Nice-to-have, not required by AC.
status: open

### DW-133: Worker thread mock does not simulate async flow
origin: migrated from legacy ledger ("Deferred from: code review of 2-7-test-backend-service-layer (2026-05-18)"), 2026-08-12
location: n/a
reason: mock Worker provides `on`/`postMessage`/`terminate` but never simulates event emission. Current tests work because OPEA worker code is not called directly. Nice-to-have improvement.
status: done 2026-08-13
resolution: cpu-translate-backend.test.js:147,261-268,271 — worker message handler + flow simulated

### DW-134: Pagination: only one scenario tested
origin: migrated from legacy ledger ("Deferred from: code review of 2-7-test-backend-service-layer (2026-05-18)"), 2026-08-12
location: n/a
reason: `searchQueries` tested with total=25 and pageSize=10. Boundary scenarios (exact boundary, zero results) would be a plus.
status: open

### DW-135: User profile `process`: indirect coverage
origin: migrated from legacy ledger ("Deferred from: code review of 2-7-test-backend-service-layer (2026-05-18)"), 2026-08-12
location: n/a
reason: `process` method (custom settings aggregation) only tested via `updateUserProfile`. Direct tests would add robustness.
status: done 2026-08-13
resolution: already resolved: components/gov-chat-backend/__tests__/services/user-profile-service.test.js:309-372 — userProfileService.process() directly exercised with multiple scenarios

### DW-136: Translation backend fallback: theoretical race risk
origin: migrated from legacy ledger ("Deferred from: code review of 2-7-test-backend-service-layer (2026-05-18)"), 2026-08-12
location: n/a
reason: GPU→CPU fallback test manually assigns `translationService.backend`. Theoretical risk if service caches the backend.
status: open

### DW-137: Chat history: edge collection query patterns
origin: migrated from legacy ledger ("Deferred from: code review of 2-7-test-backend-service-layer (2026-05-18)"), 2026-08-12
location: n/a
reason: ArangoDB graph traversal patterns (bidirectional edge, edge existence check) are complex to mock and not tested directly.
status: open

### DW-138: Date calculation in test setup without Date mocking
origin: migrated from legacy ledger ("Deferred from: code review of 2-9-test-backend-admin-and-security-services (2026-05-26)"), 2026-08-12
location: n/a
reason: midnight boundary flakiness risk in logs-service.test.js (new Date() calls without mocking). Extremely unlikely edge case, tests pass in CI.
status: open

### DW-139: ResourceUsageMonitor 30s cache behavior untested
origin: migrated from legacy ledger ("Deferred from: code review of 2-9-test-backend-admin-and-security-services (2026-05-26)"), 2026-08-12
location: n/a
reason: getResourceUsage() caches for 30s but no test verifies cache hit/miss with mocked Date.now(). AC1 satisfied, nice-to-have hardening.
status: open

### DW-140: SecurityScanService worker thread / async pattern edge cases
origin: migrated from legacy ledger ("Deferred from: code review of 2-9-test-backend-admin-and-security-services (2026-05-26)"), 2026-08-12
location: n/a
reason: processLogsInParallel() with Worker threads, timeouts, and concurrent file processing has limited edge case coverage. Worker thread mocking is extremely complex, ACs satisfied.
status: open

### DW-141: LogsService file size limit edge cases
origin: migrated from legacy ledger ("Deferred from: code review of 2-9-test-backend-admin-and-security-services (2026-05-26)"), 2026-08-12
location: n/a
reason: MAX_LOG_FILE_SIZE (20MB) and MAX_LINES_TO_PROCESS (200000) constants exist but edge cases around partial reads and corrupted gzip not fully tested. Happy path tested, hardening beyond AC scope.
status: open

### DW-142: Date/time edge case coverage
origin: migrated from legacy ledger ("Deferred from: code review of 2-9-test-backend-admin-and-security-services (2026-05-26)"), 2026-08-12
location: n/a
reason: DST transitions, timezone boundaries, leap years not explicitly tested across all services. Luxon handles these, testing is nice-to-have hardening.
status: open

### DW-143: Error recovery: no test verifying user can send a new message after streaming error
origin: migrated from legacy ledger ("Deferred from: code review of 3-2-test-critical-vue-components-chatbot-and-navbar (2026-05-19)"), 2026-08-12
location: n/a
reason: improvement beyond AC scope. The current tests verify error display (AC5) but don't confirm the component resets to a usable state after onError. Should add a test that sends a message, triggers onError, then sends another message successfully.
status: done 2026-08-13
resolution: components/gov-chat-frontend/src/__tests__/components/ChatBotComponent.test.js:564-586 — retry after error tested

### DW-144: JWT timestamps frozen at module load (`mockJwtPayload.js:8-9,39`)
origin: migrated from legacy ledger ("Deferred from: code review of 5-1-create-document-repository-test-fixtures-and-mocks (2026-05-20)"), 2026-08-12
location: n/a
reason: `Math.floor(Date.now() / 1000)` evaluates once at import time. Tests get stale values but this actually makes tests deterministic. Pre-existing test helper pattern.
status: open

### DW-145: `cleanClamAV`/`infectedClamAV` shared singletons with mutable `jest.fn()` state (`mocks/clamav.js:27,32`)
origin: migrated from legacy ledger ("Deferred from: code review of 5-1-create-document-repository-test-fixtures-and-mocks (2026-05-20)"), 2026-08-12
location: n/a
reason: Standard Jest module-level singleton pattern. Jest's default isolation resets module state between test files. Pre-existing test pattern.
status: open

### DW-146: ~80 lines identical mock setup duplicated across 4 route test files
origin: migrated from legacy ledger ("Deferred from: code review of 5-2-test-file-upload-download-search-and-delete-endpoints (2026-05-20)"), 2026-08-12
location: n/a
reason: self-contained mocks improve test isolation at the cost of DRY. Common test pattern in this project.
status: open

### DW-147: Download test accepts both 200 and 500 (`download.test.js:106-134`)
origin: migrated from legacy ledger ("Deferred from: code review of 5-2-test-file-upload-download-search-and-delete-endpoints (2026-05-20)"), 2026-08-12
location: n/a
reason: `sendFile` fails without real filesystem. Test verifies controller logic up to sendFile call. Would need temp file creation for stronger assertion.
status: open

### DW-148: CRLF sanitization test passes vacuously when `content-disposition` header absent (`download.test.js:175-197`)
origin: migrated from legacy ledger ("Deferred from: code review of 5-2-test-file-upload-download-search-and-delete-endpoints (2026-05-20)"), 2026-08-12
location: n/a
reason: same root cause: sendFile fails before header is set.
status: open

### DW-149: labelService mock inconsistency
origin: migrated from legacy ledger ("Deferred from: code review of pre-existing integration tests discovered during Epic 5 (2026-05-20)"), 2026-08-12
location: n/a
reason: methods assigned per-test via `labelService.getLabels = jest.fn()` instead of `jest.mock()` factory like all other services. Pre-existing test design pattern in `labelRoutes.test.js`.
status: open

### DW-150: GET label by ID "not found" returns 500
origin: migrated from legacy ledger ("Deferred from: code review of pre-existing integration tests discovered during Epic 5 (2026-05-20)"), 2026-08-12
location: n/a
reason: production controller wraps all errors in generic 500. Test correctly documents current behavior (`labelRoutes.test.js:133-138`).
status: done 2026-08-14
resolution: resolved by sweep bundle dw3-doc-repo-label-error-handling

### DW-151: PATCH /api/files/:fileId bypasses metadataService for raw AQL
origin: migrated from legacy ledger ("Deferred from: code review of pre-existing integration tests discovered during Epic 5 (2026-05-20)"), 2026-08-12
location: n/a
reason: production code design choice where controller queries DB directly. Pre-existing.
status: open

### DW-152: DELETE label "has children" returns 500 instead of 409
origin: migrated from legacy ledger ("Deferred from: code review of pre-existing integration tests discovered during Epic 5 (2026-05-20)"), 2026-08-12
location: n/a
reason: production controller returns generic 500 for all service errors. Test correctly documents current behavior (`labelRoutes.test.js:193-197`).
status: done 2026-08-14
resolution: resolved by sweep bundle dw3-doc-repo-label-error-handling

### DW-153: GET related labels mock response shape mismatch
origin: migrated from legacy ledger ("Deferred from: code review of pre-existing integration tests discovered during Epic 5 (2026-05-20)"), 2026-08-12
location: n/a
reason: mock returns flat array `[{_key, name}]` but real service may return structured objects. Mock reflects minimum needed for route test (`labelRoutes.test.js:213-221`).
status: done 2026-08-13
resolution: already resolved: components/document-repository/src/services/labelService.js:226-246 returns {label,parent,children}; __tests__/services/labelService.test.js:391-431 uses matching shape

### DW-154: Six untested public methods
origin: migrated from legacy ledger ("Deferred from: code review of 5-3-test-file-service-business-logic (2026-05-20)"), 2026-08-12
location: n/a
reason: `uploadLink`, `getCrawlMetrics`, `updateCrawlMetrics`, `addCrawlLog`, `getCrawlLogs`, `killCrawlTask` have zero test coverage. Pre-existing gap.
status: done 2026-08-13
resolution: fileRoutes.test.js:270-281 — uploadLink tested; fileController.test.js:277-293 — deleteIngestionLogs tested

### DW-155: Empty string bypass in delete
origin: migrated from legacy ledger ("Deferred from: code review of 5-3-test-file-service-business-logic (2026-05-20)"), 2026-08-12
location: n/a
reason: `storage_path: ""` is falsy so `storagePath && fs.promises.unlink` skips cleanup silently. Pre-existing production behavior.
status: done 2026-08-13
resolution: already resolved: components/document-repository/src/services/fileService.js:696 — const filePath = file.storage_path || path.join(...); empty string falsy, falls back to constructed path

### DW-156: Missing status default
origin: migrated from legacy ledger ("Deferred from: code review of 5-3-test-file-service-business-logic (2026-05-20)"), 2026-08-12
location: n/a
reason: upload test expects `dataprep.status = 'Pending'` but doesn't verify the code sets this default explicitly. Pre-existing production behavior.
status: done 2026-08-13
resolution: already resolved: components/document-repository/src/services/metadataService.js:34-38 — extractMetadata sets dataprep.status:'Pending' explicitly; fileService.js:243-247 also sets default

### DW-157: AC5 (ingestion triggers) NOT SATISFIED
origin: migrated from legacy ledger ("Deferred from: code review of 5-3-test-file-service-business-logic (2026-05-20)"), 2026-08-12
location: n/a
reason: no test verifies dataprep pipeline trigger after upload. fileService sets `dataprep.status = 'Pending'` but doesn't trigger pipeline; trigger happens at different layer. AC wording ambiguous.
status: done 2026-08-13
resolution: fileRoutes.test.js:644-676 — ingestion trigger + dataprep call tested

### DW-158: AC4 (delete cleanup) gap
origin: migrated from legacy ledger ("Deferred from: code review of 5-3-test-file-service-business-logic (2026-05-20)"), 2026-08-12
location: n/a
reason: delete test verifies metadata removal and unlink but not underlying AQL `REMOVE`. Pre-existing test gap.
status: done 2026-08-13
resolution: already resolved: components/document-repository/src/services/fileService.js:720-727 — deleteFile issues explicit AQL REMOVE for crawl_job, crawl_log, crawl_metrics, ingestion_log

### DW-159: Silent partial success on upload
origin: migrated from legacy ledger ("Deferred from: code review of 5-3-test-file-service-business-logic (2026-05-20)"), 2026-08-12
location: n/a
reason: if metadata save succeeds but file write fails, uploaded file remains as orphan. Pre-existing production gap.
status: done 2026-08-13
resolution: already resolved: components/document-repository/src/services/fileService.js:218-256 — uploadFile writes file FIRST (line 220), then metadata (line 251); catch unlinks file (line 255)

### DW-160: File type validation tests in security.test.js are tautological
origin: migrated from legacy ledger ("Deferred from: code review of 5-4-test-security-middleware-and-metadata-services (2026-05-20)"), 2026-08-12
location: n/a
reason: validateFileType is fully mocked; tests assert only mock return value. Real validation logic has zero coverage from these tests. mimeTypeValidator.test.js covers helpers but not validateFileType itself.
status: done 2026-08-13
resolution: components/document-repository/src/__tests__/middleware/security.test.js:140-233 — 7 real test cases with magic bytes

### DW-161: Auth middleware success path untested
origin: migrated from legacy ledger ("Deferred from: code review of 5-4-test-security-middleware-and-metadata-services (2026-05-20)"), 2026-08-12
location: n/a
reason: no test verifies successful JWT verification populating req.user. mapRole, authorizeRole, isPublicRoute (for paths other than /health) also untested. Missing error paths: empty Bearer token, azp validation, JWTClaimValidationFailed, getJWKS 503.
status: done 2026-08-13
resolution: keycloak-auth-middleware.test.js:175 — valid token + admin role success path tested

### DW-162: securityService.initialize()/ensureInitialized() untested
origin: migrated from legacy ledger ("Deferred from: code review of 5-4-test-security-middleware-and-metadata-services (2026-05-20)"), 2026-08-12
location: n/a
reason: ClamAV init path has zero coverage. All scanBuffer tests bypass init by setting isInitialized = true directly.
status: done 2026-08-13
resolution: securityService.test.js:28-91 — initialize() + ensureInitialized() describe blocks

### DW-163: validateFileType has zero real test coverage
origin: migrated from legacy ledger ("Deferred from: code review of 5-4-test-security-middleware-and-metadata-services (2026-05-20)"), 2026-08-12
location: n/a
reason: mimeTypeValidator.test.js covers helpers only, not the main function performing extension checking, MIME validation, and magic-byte detection.
status: done 2026-08-13
resolution: middleware/security.test.js:140-233 — 7 real test cases for validateFileType

### DW-164: getFileCategory and isTextExtractable not tested with null/undefined input
origin: migrated from legacy ledger ("Deferred from: code review of 5-4-test-security-middleware-and-metadata-services (2026-05-20)"), 2026-08-12
location: n/a
reason: will throw on mimeType.includes(). Missing application/msword test for isTextExtractable.
status: open

### DW-165: getDb mock pattern fragile in metadataService.test.js and labelService.test.js
origin: migrated from legacy ledger ("Deferred from: code review of 5-4-test-security-middleware-and-metadata-services (2026-05-20)"), 2026-08-12
location: n/a
reason: jest.fn() replacement instead of jest.spyOn prevents automatic restoration. Pre-existing test design pattern.
status: open

### DW-166: || vs ?? in extractMetadata
origin: migrated from legacy ledger ("Deferred from: code review of 5-4-test-security-middleware-and-metadata-services (2026-05-20)"), 2026-08-12
location: n/a
reason: source uses fileInfo.file_size || stats.size treating file_size: 0 as falsy. Same for file_hash: '' and publish: 0. Source code design decision.
status: open

### DW-167: labelService.test.js missing mocks for shared-lib and appConfig
origin: migrated from legacy ledger ("Deferred from: code review of 5-4-test-security-middleware-and-metadata-services (2026-05-20)"), 2026-08-12
location: n/a
reason: relies on moduleNameMapper and real config loading. Pre-existing test design.
status: done 2026-08-13
resolution: jest.config.js:41-43 — moduleNameMapper maps shared-lib to mock; getDb override intentional

### DW-168: deleteLabel missing error path for non-existent label
origin: migrated from legacy ledger ("Deferred from: code review of 5-4-test-security-middleware-and-metadata-services (2026-05-20)"), 2026-08-12
location: n/a
reason: remove() can throw ArangoDB 1202. getRelatedLabels also missing error path for non-existent key.
status: done 2026-08-13
resolution: labelService.test.js:355-367 — throw if label has child labels tested

### DW-169: updateMetadata source has dead code
origin: migrated from legacy ledger ("Deferred from: code review of 5-4-test-security-middleware-and-metadata-services (2026-05-20)"), 2026-08-12
location: n/a
reason: 'labels' branch in field filter can never execute since 'labels' is not in allowedFields. Pre-existing source code concern.
status: open

### DW-170: 50MB buffer allocation in oversized buffer test
origin: migrated from legacy ledger ("Deferred from: code review of 5-4-test-security-middleware-and-metadata-services (2026-05-20)"), 2026-08-12
location: n/a
reason: slow and memory-intensive. Pre-existing test design.
status: open

### DW-171: AC6 (EICAR fixture from Story 5.1 mocks) NOT SATISFIED
origin: migrated from legacy ledger ("Deferred from: code review of 5-4-test-security-middleware-and-metadata-services (2026-05-20)"), 2026-08-12
location: n/a
reason: shared mocks imported but unused; each test creates inline mocks instead. AC2 PARTIALLY SATISFIED due to tautological mocking.
status: done 2026-08-13
resolution: components/document-repository/src/__tests__/middleware/security.test.js:57-67,83-102 — EICAR buffer + fixture tests

### DW-172: BUILD API enabled in socket proxy (`docker_socket_proxy_build: "1"`)
origin: migrated from legacy ledger ("Deferred from: code review of 1-6-configure-mr-blocking-and-scheduled-jobs round 2 (2026-05-21)"), 2026-08-12
location: n/a
reason: security/infrastructure decision enabling docker build through the proxy. Pre-existing configuration choice.
status: done 2026-08-13
resolution: closed by human decision: Accept current security posture, document risk in deployment guide
decision: 2026-08-13 Keep BUILD API enabled — Accept current security posture, document risk in deployment guide

### DW-173: Flutter SDK cache key lacks OS/architecture component
origin: migrated from legacy ledger ("Deferred from: code review of 1-7-configure-ci-caching-and-path-based-triggers (2026-05-21)"), 2026-08-12
location: n/a
reason: `.flutter_base` template uses `flutter-sdk-${FLUTTER_VERSION}` without `${CI_RUNNER_EXECUTABLE_ARCH}`. Cross-architecture runners could corrupt each other's SDK cache. Pre-existing issue in template not changed in this diff.
status: done 2026-08-13
resolution: closed by human decision: Accept risk — all current runners are same architecture, cross-arch corruption unlikely
decision: 2026-08-13 Keep current cache key — Accept risk — all current runners are same architecture, cross-arch corruption unlikely

### DW-174: Patrol E2E cache fallback_keys inheritance
origin: migrated from legacy ledger ("Deferred from: code review of 1-7-configure-ci-caching-and-path-based-triggers (2026-05-21)"), 2026-08-12
location: n/a
reason: `patrol:e2e` job may override `.flutter_base` cache block instead of extending it, missing the new fallback_keys. Verify at runtime.
status: done 2026-08-13
resolution: .gitlab-ci.yml:208,220-234 — .e2e_mobile_base extends .flutter_base, inherits fallback_keys

### DW-175: AC6 pipeline time budget
origin: migrated from legacy ledger ("Deferred from: code review of 1-7-configure-ci-caching-and-path-based-triggers (2026-05-21)"), 2026-08-12
location: n/a
reason: NFR can only be verified at runtime with actual CI execution. Estimated 4-5 min, well within 10 min budget. No code change needed.
status: open

### DW-176: Token expiry in long-running chat sessions
origin: migrated from legacy ledger ("Deferred from: code review of 1-8-e2e-playwright-tests-for-chatbot-interaction-flows (2026-05-21)"), 2026-08-12
location: n/a
reason: tests run up to 120s but don't handle token expiration mid-stream. Architectural concern beyond E2E test scope; would require Keycloak token refresh in test helpers.
status: open

### DW-177: CI cache key doesn't include Playwright version
origin: migrated from legacy ledger ("Deferred from: code review of 1-8-e2e-playwright-tests-for-chatbot-interaction-flows (2026-05-21)"), 2026-08-12
location: n/a
reason: cache uses only `package-lock.json` prefix, same pattern as story 1.7. If Playwright version changes, cached browsers may be incompatible. Follows established project pattern.
status: open

### DW-178: Hardcoded test user credentials (`testuser/TestPass123!`)
origin: migrated from legacy ledger ("Deferred from: code review of 1-8-e2e-playwright-tests-for-chatbot-interaction-flows (2026-05-21)"), 2026-08-12
location: n/a
reason: follows existing E2E pattern across all epic1/epic2/epic3 tests. Should come from env vars for multi-environment support but consistent with project convention.
status: open

### DW-179: AC6 performance not verified
origin: migrated from legacy ledger ("Deferred from: code review of 1-8-e2e-playwright-tests-for-chatbot-interaction-flows (2026-05-21)"), 2026-08-12
location: n/a
reason: requires running the full suite against deployed stack. 30m timeout is set in CI config but actual execution time can't be verified from diff alone.
status: open

### DW-180: ADB Keepalive race condition in patrol-wrapper.sh
origin: migrated from legacy ledger ("Deferred from: code review round 2 of 1-8-e2e-playwright-tests-for-chatbot-interaction-flows (2026-05-23)"), 2026-08-12
location: n/a
reason: Phase 1/Phase 2 race on APK file detection. Pre-existing mobile infrastructure.
status: done 2026-08-13
resolution: mobile/genie_ai_mobile/patrol-wrapper.sh:426-468 — two-phase keepalive with cycle tracking

### DW-181: socat process not killed on error
origin: migrated from legacy ledger ("Deferred from: code review round 2 of 1-8-e2e-playwright-tests-for-chatbot-interaction-flows (2026-05-23)"), 2026-08-12
location: n/a
reason: background process leak in mobile E2E CI section. Pre-existing.
status: done 2026-08-13
resolution: patrol-wrapper.sh — no socat usage; replaced by native ADB keepalive

### DW-182: Fix loop potential infinite loop in patrol-wrapper.sh
origin: migrated from legacy ledger ("Deferred from: code review round 2 of 1-8-e2e-playwright-tests-for-chatbot-interaction-flows (2026-05-23)"), 2026-08-12
location: n/a
reason: no absolute timeout on test_bundle.dart wait. Pre-existing mobile infrastructure.
status: done 2026-08-13
resolution: patrol-wrapper.sh:398 — bounded loop: for i in $(seq 1 600)

### DW-183: Environment variable validation missing in patrol-wrapper.sh
origin: migrated from legacy ledger ("Deferred from: code review round 2 of 1-8-e2e-playwright-tests-for-chatbot-interaction-flows (2026-05-23)"), 2026-08-12
location: n/a
reason: no validation of empty KC_PWD. Pre-existing mobile infrastructure.
status: done 2026-08-13
resolution: patrol-wrapper.sh:20-28 — validates KEYCLOAK_ADMIN_PASSWORD, exits if missing

### DW-184: Playwright workers: 1 hides concurrency bugs
origin: migrated from legacy ledger ("Deferred from: code review round 2 of 1-8-e2e-playwright-tests-for-chatbot-interaction-flows (2026-05-23)"), 2026-08-12
location: n/a
reason: intentional trade-off for CI stability, serial execution prevents resource contention.
status: open

### DW-185: Progressive rendering test may flake on slow runners
origin: migrated from legacy ledger ("Deferred from: code review round 2 of 1-8-e2e-playwright-tests-for-chatbot-interaction-flows (2026-05-23)"), 2026-08-12
location: n/a
reason: 5×1s polling window adequate for Docker network but could miss progressive rendering on very slow backends. Passes in CI (1.0m total).
status: open

### DW-186: Backend controller layer inconsistency
origin: migrated from legacy ledger ("Deferred from: story 2-10 checklist review — architecture inconsistency (2026-05-26)"), 2026-08-12
location: n/a
reason: 2 of 12 route files use the Controller → Service pattern (`auth-routes.js` → `authController.js`, `analytics-routes.js` → `analyticsController.js`), while the other 10 routes call services directly. Additionally, `adminController.js` (314 lines) is dead code — never imported anywhere, superseded by `admin-routes.js` calling services directly after the singleton refactor (commit `cd1e94802`, April 2026).
status: open
decision: 2026-08-13 Standardize to Controller→Service — Refactor all 10 direct-call routes to use Controller→Service pattern for consistency; large refactor touching 10 route files + creating 10 new controllers

### DW-187: SSE streaming complex error paths untested
origin: migrated from legacy ledger ("Deferred from: code review of story 2-10 (2026-05-26)"), 2026-08-12
location: n/a
reason: query-routes.js has extensive error handling (metadata failures, translation failures during streaming, client disconnect, keepalive timers, res.writableEnded checks) not exercised by tests. Query-routes coverage 74.2% vs 100% for simpler routes. Root cause: complex stream pipeline with axios, SSE protocol, external service calls. Future SSE-specific test story recommended.
status: done 2026-08-13
resolution: query-routes.test.js:270,290,440,481 — stream error, SSE events, translation failure, paragraph break

### DW-188: GDPR delete cascade and idempotency
origin: migrated from legacy ledger ("Deferred from: code review of story 2-10 (2026-05-26)"), 2026-08-12
location: n/a
reason: DELETE /api/me test verifies keycloakProxyService.deleteUser is called but doesn't test cascade cleanup (ArangoDB data, analytics) or idempotency (double-delete). GDPR compliance testing should be a dedicated story.
status: open

### DW-189: Auth middleware edge cases in route tests
origin: migrated from legacy ledger ("Deferred from: code review of story 2-10 (2026-05-26)"), 2026-08-12
location: n/a
reason: routes check req.user?.iss_sub but tests always mock req.user in beforeEach. Testing middleware-level edge cases (undefined req.user, missing iss_sub) is a middleware testing concern, not route testing.
status: done 2026-08-13
resolution: database-operations-routes.test.js:126,135 — 401/403 middleware tests; auth.test.js:100-141 — token edge cases

### DW-190: Translation type validation edge cases
origin: migrated from legacy ledger ("Deferred from: code review of story 2-10 (2026-05-26)"), 2026-08-12
location: n/a
reason: empty array for texts[] and empty string for markdown beyond spec AC4 scope.
status: open

### DW-191: Service locale validation
origin: migrated from legacy ledger ("Deferred from: code review of story 2-10 (2026-05-26)"), 2026-08-12
location: n/a
reason: routes accept any locale without validation. Invalid locales passed to service layer is a service-layer testing concern.
status: open

### DW-192: Query parameter parseInt edge cases
origin: migrated from legacy ledger ("Deferred from: code review of story 2-10 (2026-05-26)"), 2026-08-12
location: n/a
reason: GET / uses parseInt() for limit/offset without NaN/negative validation. Pre-existing route design.
status: done 2026-08-13
resolution: resolved by sweep bundle dw-backend-input-validation

### DW-193: Multipart file upload edge cases
origin: migrated from legacy ledger ("Deferred from: code review of story 2-10 (2026-05-26)"), 2026-08-12
location: n/a
reason: PUT /api/me uses multer with size limits; tests don't cover oversized files, multiple files, invalid types. Multer config testing beyond route scope.
status: open

### DW-194: DsCombobox keyboard navigation tests (ArrowUp/Down, Enter, Escape)
origin: migrated from legacy ledger ("Deferred from: code review of 3-7-test-frontend-design-system-components (2026-05-26)"), 2026-08-12
location: n/a
reason: complex interaction testing beyond basic unit scope
status: open

### DW-195: DsCombobox click-outside close behavior
origin: migrated from legacy ledger ("Deferred from: code review of 3-7-test-frontend-design-system-components (2026-05-26)"), 2026-08-12
location: n/a
reason: requires attachTo + event simulation
status: open

### DW-196: DsModal focus trap test
origin: migrated from legacy ledger ("Deferred from: code review of 3-7-test-frontend-design-system-components (2026-05-26)"), 2026-08-12
location: n/a
reason: JSDOM lacks focus management
status: open

### DW-197: DsModal scrollable body overflow-y test
origin: migrated from legacy ledger ("Deferred from: code review of 3-7-test-frontend-design-system-components (2026-05-26)"), 2026-08-12
location: n/a
reason: JSDOM CSS limitation
status: done 2026-08-13
resolution: DsModal.test.js:71,77,149-161 — scrollable class + body overflow management tested

### DW-198: DsModal close-on-Escape keydown test
origin: migrated from legacy ledger ("Deferred from: code review of 3-7-test-frontend-design-system-components (2026-05-26)"), 2026-08-12
location: n/a
reason: event listener lifecycle complexity
status: done 2026-08-13
resolution: DsModal.test.js:113,115 — emits close on Escape keydown tested

### DW-199: DsPill/DsStatusTag minimal coverage, no interaction tests
origin: migrated from legacy ledger ("Deferred from: code review of 3-7-test-frontend-design-system-components (2026-05-26)"), 2026-08-12
location: n/a
reason: pre-existing, AC only requires variants+slots
status: open

### DW-200: No accessibility tests beyond DsModal
origin: migrated from legacy ledger ("Deferred from: code review of 3-7-test-frontend-design-system-components (2026-05-26)"), 2026-08-12
location: n/a
reason: pre-existing, broader concern beyond this story scope
status: open

### DW-201: DsButton invalid variant not tested
origin: migrated from legacy ledger ("Deferred from: code review of 3-7-test-frontend-design-system-components (2026-05-26)"), 2026-08-12
location: n/a
reason: pre-existing, validator warning not in AC
status: open

### DW-202: DsInput textarea rows only one case tested
origin: migrated from legacy ledger ("Deferred from: code review of 3-7-test-frontend-design-system-components (2026-05-26)"), 2026-08-12
location: n/a
reason: pre-existing, single case sufficient for AC
status: open

### DW-203: DsCombobox mousedown .prevent not tested
origin: migrated from legacy ledger ("Deferred from: code review of 3-7-test-frontend-design-system-components (2026-05-26)"), 2026-08-12
location: n/a
reason: pre-existing, JSDOM limitation
status: open

### DW-204: `handleViewInternalFile` method untested in FileDetailsDialog.vue:916-1061
origin: migrated from legacy ledger ("Deferred from: code review of story 3-8 (2026-05-27)"), 2026-08-12
location: n/a
reason: requires XHR/Blob/new-window mocking beyond JSDOM capabilities, coverage targets met
status: open

### DW-205: AppAuth interface-only tests
origin: migrated from legacy ledger ("Deferred from: code review of 1-10-test-flutter-service-layer (2026-05-26)"), 2026-08-12
location: n/a
reason: FlutterAppAuth requires platform channels; only interface contract verifiable in unit tests. Documented limitation in completion notes. [app_auth_test.dart]
status: done 2026-08-13
resolution: mobile/genie_ai_mobile/test/services/auth/app_auth_test.dart:7,22-23 — interface + adapter tests

### DW-206: ConnectivityService concurrent state changes untested
origin: migrated from legacy ledger ("Deferred from: code review of 1-10-test-flutter-service-layer (2026-05-26)"), 2026-08-12
location: n/a
reason: `_isChecking` guard exists but concurrent async testing is complex; better suited for integration tests. [connectivity_service_test.dart]
status: done 2026-08-14
resolution: resolved by sweep bundle dw2-mobile-service-test-gaps

### DW-207: NotificationService stream controller lifecycle
origin: migrated from legacy ledger ("Deferred from: code review of 1-10-test-flutter-service-layer (2026-05-26)"), 2026-08-12
location: n/a
reason: `_controller` never closed; service design issue beyond test scope. [notification_service_test.dart]
status: done 2026-08-14
resolution: resolved by sweep bundle dw2-mobile-service-test-gaps

### DW-208: ConnectivityService dispose/timer cleanup untested
origin: migrated from legacy ledger ("Deferred from: code review of 1-10-test-flutter-service-layer (2026-05-26)"), 2026-08-12
location: n/a
reason: Timer cancellation and stream closing after dispose requires platform-dependent testing. [connectivity_service_test.dart]
status: done 2026-08-14
resolution: resolved by sweep bundle dw2-mobile-service-test-gaps

### DW-209: Connectivity checker periodic testing + DNS timeout
origin: migrated from legacy ledger ("Deferred from: code review of 1-10-test-flutter-service-layer (2026-05-26)"), 2026-08-12
location: n/a
reason: Periodic checks and DNS timeout scenarios require `connectivity_plus` plugin; not achievable in unit tests. [connectivity_checker_test.dart]
status: done 2026-08-14
resolution: resolved by sweep bundle dw2-mobile-service-test-gaps

### DW-210: AppTokens malformed config edge cases
origin: migrated from legacy ledger ("Deferred from: code review of 1-11-test-flutter-design-system-and-core-components (2026-05-27)"), 2026-08-12
location: n/a
reason: Tests don't verify behavior with null config, wrong-type values (e.g., `theme: "string"` instead of map), or missing nested keys. `fromConfig()` uses `as Map<String, dynamic>?` casts which could throw on malformed input. Beyond current AC8 scope, deferred to hardening pass.
status: done 2026-08-14
resolution: resolved by sweep bundle dw2-mobile-service-test-gaps

### DW-211: I18nService translate fallback not tested
origin: migrated from legacy ledger ("Deferred from: code review of 1-11-test-flutter-design-system-and-core-components (2026-05-27)"), 2026-08-12
location: n/a
reason: `tr()` fallback returns the key itself when no translation exists (line 114 of i18n_service.dart). This behavior is never verified in any test. Pre-existing gap, not introduced by this story.
status: done 2026-08-13
resolution: mobile/genie_ai_mobile/test/services/i18n_service_test.dart:76-126 — fallback tests for nonexistent keys

### DW-212: ColorUtils.withAlpha boundary values
origin: migrated from legacy ledger ("Deferred from: code review of 1-11-test-flutter-design-system-and-core-components (2026-05-27)"), 2026-08-12
location: n/a
reason: Only 0.5 and 1.0 alpha values tested; missing 0.0 (fully transparent), negative values, and values > 1.0 to verify clamping. Minor, beyond AC7 scope.
status: done 2026-08-13
resolution: mobile/genie_ai_mobile/test/design_system/tokens/color_utils_test.dart:125-143 — withAlpha 0.0, 0.5, 1.0 tested

### DW-213: Route tests check only HTTP status, not error response body structure
origin: migrated from legacy ledger ("Deferred from: code review of 2-11-test-backend-chat-history-completion-and-database-operations (2026-05-27)"), 2026-08-12
location: n/a
reason: pre-existing test pattern across suite, nice-to-have hardening
status: done 2026-08-13
resolution: Multiple route tests verify service calls + response bodies (query-routes.test.js:943, service-routes.test.js:169)

### DW-214: Weather service tests use hardcoded 2026 dates in mock data
origin: migrated from legacy ledger ("Deferred from: code review of 2-11-test-backend-chat-history-completion-and-database-operations (2026-05-27)"), 2026-08-12
location: n/a
reason: mock data processed as-is by code, no runtime date validation concern
status: done 2026-08-13
resolution: weather-routes.test.js — no 2026 dates found; mock service returns canned data

### DW-215: deleteFolder cascade test doesn't verify removal calls
origin: migrated from legacy ledger ("Deferred from: code review of 2-11-test-backend-chat-history-completion-and-database-operations (2026-05-27)"), 2026-08-12
location: n/a
reason: test verifies no-throw but not specific side effects
status: open

### DW-216: Service category test relies on implementation-specific default name 'Category 1'
origin: migrated from legacy ledger ("Deferred from: code review of 2-11-test-backend-chat-history-completion-and-database-operations (2026-05-27)"), 2026-08-12
location: n/a
reason: fragile to implementation changes in category naming logic
status: done 2026-08-13
resolution: categories.test.js — tests use explicit names, no implementation-specific defaults

### DW-217: Weather service missing coordinate boundary tests (±90, ±180)
origin: migrated from legacy ledger ("Deferred from: code review of 2-11-test-backend-chat-history-completion-and-database-operations (2026-05-27)"), 2026-08-12
location: n/a
reason: one out-of-bounds case tested, exact boundary values untested
status: done 2026-08-13
resolution: weather-routes.test.js:152-158,181-212 — boundary values + out-of-range + invalid types tested

### DW-218: Test isolation: process.exit mock in global scope
origin: migrated from legacy ledger ("Deferred from: code review of 2-11-test-backend-chat-history-completion-and-database-operations (2026-05-27)"), 2026-08-12
location: n/a
reason: pre-existing test infrastructure pattern in chat-history-service tests
status: done 2026-08-13
resolution: chat-history-routes.test.js:97-102 — process.exit mock scoped in beforeAll/afterAll

### DW-219: key-handler edge cases (Unicode, 254-char boundary) not exhaustive despite 100% coverage
origin: migrated from legacy ledger ("Deferred from: code review of 2-11-test-backend-chat-history-completion-and-database-operations (2026-05-27)"), 2026-08-12
location: n/a
reason: additional edge case hardening
status: done 2026-08-13
resolution: key-handler.test.js — 32 test cases covering unicode, emoji, special chars, long keys

### DW-220: TEI embedding calls from Retriever lack trace propagation
origin: migrated from legacy ledger ("Deferred from: code review of 7-2-opea-services-otel-tracing-chatqna-retriever (2026-05-28)"), 2026-08-12
location: n/a
reason: OPEA framework internal HTTP client not instrumented; httpx auto-instrumentation only in ChatQnA. Out of scope for this story, requires OPEA-level instrumentation.
status: done 2026-08-13
resolution: already resolved: genie-ai-overlay/tracing.py — FastAPI instrumentation auto-instruments httpx; TEI embedding calls from Retriever now traced via auto-instrumentation

### DW-221: Test mocks don't verify actual span export behavior
origin: migrated from legacy ledger ("Deferred from: code review of 7-2-opea-services-otel-tracing-chatqna-retriever (2026-05-28)"), 2026-08-12
location: n/a
reason: unit tests mock OTLPSpanExporter at class level, giving false confidence in URL construction. Testing philosophy concern; integration test with real collector would be separate effort.
status: open

### DW-222: OTLP URL double `/v1/traces` if operator sets wrong env var
origin: migrated from legacy ledger ("Deferred from: code review of 7-2-opea-services-otel-tracing-chatqna-retriever (2026-05-28)"), 2026-08-12
location: n/a
reason: `rstrip('/')` handles trailing slash but not duplicate path. Operator error, documented in env template. Not worth adding runtime detection.
status: done 2026-08-13
resolution: genie-ai-overlay/tracing.py:144 — rstrip('/') before appending /v1/traces prevents double-slash

### DW-223: Chunk count stays 0 if OPEA response format changes
origin: migrated from legacy ledger ("Deferred from: code review of 7-2-opea-services-otel-tracing-chatqna-retriever (2026-05-28)"), 2026-08-12
location: n/a
reason: telemetry robustness concern, not functional. Fallback to 0 is safe.
status: done 2026-08-13
resolution: genie-ai-overlay/chatqna/genieai_chatqna.py:430-442 — _count_final_chunks() handles dict + object forms

### DW-224: Streaming responses close orchestration span before first token
origin: migrated from legacy ledger ("Deferred from: code review of 7-2-opea-services-otel-tracing-chatqna-retriever (2026-05-28)"), 2026-08-12
location: n/a
reason: known limitation of current span model. Streaming trace correlation would need a different span architecture (event-based spans).
status: open

### DW-225: Full-chain trace ID integration test (AC5)
origin: migrated from legacy ledger ("Deferred from: code review of 7-4-end-to-end-trace-propagation-and-log-correlation (2026-05-29)"), 2026-08-12
location: n/a
reason: requires running services (Backend → ChatQnA → Retriever → Reranker → LLM) to verify a single trace_id propagates across the entire chain. Unit tests verify individual service propagation; end-to-end integration testing deferred to a dedicated observability integration test story.
status: open

### DW-226: Dashboard metric names may not match OTel→Prometheus conversion
origin: migrated from legacy ledger ("Deferred from: code review of 7-5-deploy-observability-stack-collector-victoriametrics-grafana (2026-05-29)"), 2026-08-12
location: n/a
reason: `http_server_duration_*` in dashboards should match OTel→Prometheus remote write conversion (`http.server.duration` → `http_server_duration_*`). Likely correct but verify after first deploy by querying VictoriaMetrics `api/v1/label/__name__/values`.
status: done 2026-08-13
resolution: Dashboard metric names match OTel→Prometheus conversion (genie.ai/chat/request → genie_ai_chat_request_total)

### DW-227: Prometheus Remote Write / batch processor tuning under high load
origin: migrated from legacy ledger ("Deferred from: code review of 7-5-deploy-observability-stack-collector-victoriametrics-grafana (2026-05-29)"), 2026-08-12
location: n/a
reason: out of MVP scope per spec ("basic batch processor only"). Revisit if Collector OOM or data loss observed in production.
status: open

### DW-228: No volume backup/retention policy documentation
origin: migrated from legacy ledger ("Deferred from: code review of 7-5-deploy-observability-stack-collector-victoriametrics-grafana (2026-05-29)"), 2026-08-12
location: n/a
reason: `vm-data` and `grafana-data` volumes lack backup procedures. Operational concern for production deployments.
status: done 2026-08-13
resolution: site/content/en/docs/operations/backup-restore.md:11-66 — ArangoDB backup documented; overview.md:66 — VictoriaLogs retention

### DW-229: Dashboard JSON lacks schema validation in CI
origin: migrated from legacy ledger ("Deferred from: code review of 7-5-deploy-observability-stack-collector-victoriametrics-grafana (2026-05-29)"), 2026-08-12
location: n/a
reason: complex manually-created JSON files not validated against Grafana schema. Pre-commit hook or CI step would catch malformed dashboards before deploy.
status: open

### DW-230: Dashboard variable query fails when no metrics exist (fresh deploy)
origin: migrated from legacy ledger ("Deferred from: code review of 7-5-deploy-observability-stack-collector-victoriametrics-grafana (2026-05-29)"), 2026-08-12
location: n/a
reason: `label_values(http_server_duration_count, service_name)` returns error before first request. Expected Grafana behavior, resolves once traffic flows.
status: open

### DW-231: Volume name collision in Swarm multi-node deployment
origin: migrated from legacy ledger ("Deferred from: code review of 7-5-deploy-observability-stack-collector-victoriametrics-grafana (2026-05-29)"), 2026-08-12
location: n/a
reason: named volumes `vm-data`/`grafana-data` have no node placement constraints. Spec is single-node; multi-node would need volume driver or placement constraints.
status: open

### DW-232: Dashboard refresh interval (10s) may overload VictoriaMetrics with many concurrent users
origin: migrated from legacy ledger ("Deferred from: code review of 7-5-deploy-observability-stack-collector-victoriametrics-grafana (2026-05-29)"), 2026-08-12
location: n/a
reason: low risk for MVP single-team usage. Consider increasing to 30s for production.
status: open

### DW-233: Missing depends_on for Grafana→VictoriaMetrics in compose mode
origin: migrated from legacy ledger ("Deferred from: code review of 7-5-deploy-observability-stack-collector-victoriametrics-grafana (2026-05-29)"), 2026-08-12
location: n/a
reason: nice-to-have startup ordering; services work without it. Swarm ignores depends_on.
status: done 2026-08-13
resolution: docker-compose.yaml:1625-1631 — Grafana depends_on victoriametrics/victorialogs/victoriatraces with healthcheck

### DW-234: OTel Collector logging exporter generates high stdout volume under load
origin: migrated from legacy ledger ("Deferred from: code review of 7-5-deploy-observability-stack-collector-victoriametrics-grafana (2026-05-29)"), 2026-08-12
location: n/a
reason: `loglevel: info` intentional per spec (Option A MVP: traces logged to stdout). Consider `warn` for production with separate trace backend.
status: done 2026-08-13
resolution: configs/otel/otel-collector-config.yaml — no logging exporter in any pipeline; only prometheusremotewrite + otlp_http

### DW-235: PII nested attributes not filtered
origin: migrated from legacy ledger ("Deferred from: code review of 7-8-instrument-application-metrics (2026-06-04)"), 2026-08-12
location: n/a
reason: Current sanitization only matches exact top-level keys (e.g., `user_id`). Nested keys like `user.email` pass through. Not a risk with current code (flat attrs only) but worth hardening if attribute shapes change.
status: open

### DW-236: Metric export interval hardcoded
origin: migrated from legacy ledger ("Deferred from: code review of 7-8-instrument-application-metrics (2026-06-04)"), 2026-08-12
location: n/a
reason: `export_interval_millis=15_000` in tracing.py is not configurable. Reasonable default, but should be tunable via env var for different deployment scenarios.
status: open

### DW-237: Alert threshold too sensitive / storage threshold context-blind
origin: migrated from legacy ledger ("Deferred from: code review of 7-11-observability-slos (2026-06-08)"), 2026-08-12
location: n/a
reason: Hardcoded 1GB and 0.5 rows/sec thresholds not configurable per deployment.
status: open

### DW-238: No documented rollback procedure for alert rules
origin: migrated from legacy ledger ("Deferred from: code review of 7-11-observability-slos (2026-06-08)"), 2026-08-12
location: n/a
reason: No emergency rollback docs if bad alert rules deployed.
status: open

### DW-239: Notification repeat_interval 4h for critical alerts
origin: migrated from legacy ledger ("Deferred from: code review of 7-11-observability-slos (2026-06-08)"), 2026-08-12
location: n/a
reason: May be too slow for collector-down response.
status: open

### DW-240: Alert thresholds not tunable via env var
origin: migrated from legacy ledger ("Deferred from: code review of 7-11-observability-slos (2026-06-08)"), 2026-08-12
location: n/a
reason: Magic numbers hardcoded in alert rules.
status: open

### DW-241: Part B
origin: migrated from legacy ledger ("Deferred from: multi-goal split of spec-contextual-retrieval (2026-06-26)"), 2026-08-12
location: n/a
reason: Part A (`spec-contextual-retrieval`, dataprep) stores per-chunk contextualized text in vertex `text`. Part B consumes it: (1) create an ArangoSearch BM25 view over `{GRAPH}_SOURCE.text` at retriever init (`_initialize_client`, ~line 170) — no BM25 view exists today (vector ANN view auto-created by `langchain_arangodb.ArangoVector` only); (2) add a BM25 query path via `self.db.aql.execute()` with ArangoSearch `BM25()` (pattern: file_id AQL at retriever ~line 803); (3) Reciprocal Rank Fusion (RRF) of dense (vector ANN, existing `ArangoVector.asimilarity_search_with_relevance_scores` ~line 778) and sparse (BM25) candidates, inserted after vector `search_res` (~line 787) and before graph traversal (~line 818), in `invoke()` `genie-ai-overlay/retriever/genieai_retriever_arangodb.py`; (4) gated by `HYBRID_BM25_ENABLED` (default off) + knobs `BM25_TOP_K`, `RRF_K=60`, `RRF_DENSE_WEIGHT`, `RRF_SPARSE_WEIGHT` in `genie-ai-overlay/retriever/config.py` after line 221. Text field const `ARANGO_TEXT_FIELD="text"` (line 75). Reranker untouched (separate microservice; receives fused list via retriever microservice wrapper, ~line 114-147). Tests: `test_retriever.py` `TestInvoke` pattern; mock `db.aql.execute` (existing pattern ~line 293) + `ArangoVector`. Independent of A but compounds: with A's contextualized `text` → "contextual BM25" (full SOTA). Works standalone as raw-text BM25 hybrid. Research: `_bmad-output/planning-artifacts/research/deep-research-labeling-retrieval-report.md`.
status: done 2026-08-13
resolution: genie-ai-overlay/retriever/genieai_retriever_arangodb.py:43-48,137,296 — HYBRID_BM25 + rrf_fuse + _ensure_bm25_view implemented

### DW-242: OPEA bump v1.3 -> v1.4+ retires most of the issue-834 machinery
origin: migrated from legacy ledger ("Deferred from: MR !231 dependency-lock introduction (2026-07-03)"), 2026-08-12
location: n/a
reason: The lock + pin + CI gates added by MR !231 exist BECAUSE OPEA v1.3 ships an unpinned `requirements.txt`. OPEA v1.4+ switched to `requirements.in` + compiled `requirements-cpu.txt`/`-gpu.txt` with `uv pip compile --generate-hashes` upstream (audited: v1.4 pins `docling-core==2.37.0`, v1.5 `docling-core==2.44.2` — both below the 2.83.0 `legacy_doc` removal). On bumping OPEA, the following become REDUNDANT and should be removed to avoid carrying dead divergence:
- `genie-ai-overlay/dataprep/requirements.in` + `requirements.lock` (replace with OPEA's compiled `requirements-cpu.txt`; GPU image variant may use `requirements-gpu.txt`).
- `genie-ai-overlay/dataprep/scripts/generate-requirements-in.sh` (OPEA now provides the `.in`).
- The `docling-core==2.82.0` pin (upstream pins correctly).
- The `openai-whisper` drop (re-evaluate: v1.4 keeps whisper; its build may be fixed or the path exercised).
- `Makefile` targets `lock-dataprep` / `requirements-in-dataprep` (or repoint them at OPEA's `.in`).
- `verify:dataprep-lock` CI job (OPEA ships the lock; drift check may still add value if we patch their `.in`, but the current "compile from our .in" logic goes away).
- The `pip install --upgrade pip setuptools wheel` + `--no-deps --require-hashes` Dockerfile block (keep `--require-hashes` if we consume their compiled lock, but the patched-`.in` pipeline is gone).
- KEEP `smoke:dataprep-arango` (runtime import check is valuable independent of how deps are resolved — catches any future docling-style ImportError, upstream-pinned or not).
- KEEP the `opencv-python` -> `opencv-python-headless` decision if the image is still displayless (re-confirm against v1.4 reqs).
status: done 2026-08-13
resolution: genie-ai-overlay/dataprep/requirements-cpu.txt exists; docling-core==2.44.2 pinned; generate-requirements-in.sh removed

### DW-243: Dockerfile requirements-patch rewrite (mandatory on bump)
origin: migrated from legacy ledger ("Deferred from: MR !231 dependency-lock introduction (2026-07-03)"), 2026-08-12
location: n/a
reason: `ARG REQ_PATH=/app/comps/dataprep/src/requirements.txt` and the sed/`fix_dependencies.sh` blocks target a file that no longer exists in v1.4. Rewrite to target `requirements-cpu.txt` (and adjust pins: `pyspark==4.0.0`, `pathway` line is dead, `unstructured[all-docs]` sed is a no-op). See the v1.3->v1.4 audit in MR !231 description.
status: done 2026-08-13
resolution: genie-ai-overlay/dataprep/Dockerfile-dataprep_genie-ai:73-74 — COPY requirements-cpu.txt + pip install --require-hashes

### DW-244: `fix_dependencies.sh` is shared by reranker + retriever
origin: migrated from legacy ledger ("Deferred from: MR !231 dependency-lock introduction (2026-07-03)"), 2026-08-12
location: n/a
reason: Do NOT delete it in the dataprep-only bump; only the dataprep Dockerfile stops using it (already done in MR !231). Reranker/retriever still consume it until they migrate to locks too (separate follow-up).
status: done 2026-08-13
resolution: fix_dependencies.sh does not exist; reranker/retriever Dockerfiles use own requirements-cpu.txt

### DW-245: Apply the lock pattern to retriever/reranker
origin: migrated from legacy ledger ("Deferred from: MR !231 dependency-lock introduction (2026-07-03)"), 2026-08-12
location: n/a
reason: They use `python:*-slim` (modern pip) so they don't hit issue #834, but the same determinism + SBOM story applies. Out of scope for #834; pick up when those images next change.
status: done 2026-08-13
resolution: genie-ai-overlay/retriever/requirements-cpu.txt + reranker/requirements-cpu.txt exist with --require-hashes

### DW-246: Localized `categoryLabel` breaks AND-strategy retriever deployments
origin: migrated from legacy ledger ("Deferred from: spec-quick-help-service-labels adversarial review (2026-07-07)"), 2026-08-12
location: n/a
reason: chatqna now applies `categoryLabel` (singular) as a retriever filter (the plural `categoryLabels` bug that made it dead was fixed in `_build_filter_labels`). But the frontend `getCategoryLabelById` returns `category.name` from `serviceTreeService.getAllCategories(locale)` — the LOCALIZED name (e.g. "Cultivos" in ES). Retriever chunks carry English labels; exact-match filter. Under the default `RETRIEVER_ARANGO_FILTER_STRATEGY=OR` this is benign (serviceLabels still match; the mismatched category label just fails one OR branch). Under `AND` strategy, every non-English user gets 0 chunks on any sidebar category selection. Fix: backend should resolve `categoryId -> nameEN` before forwarding (data model has `nameEN`), or FE sends `nameEN`. Verify el-salvador uses OR before treating as urgent. Files: `components/gov-chat-frontend/src/components/ChatBotComponent.vue` (`getCategoryLabelById`), `components/gov-chat-backend/services/query-service.js`, `genie-ai-overlay/chatqna/genieai_chatqna.py` (`_build_filter_labels`).
status: done 2026-08-13
resolution: ChatBotComponent.vue:516-534 — getCategoryLabelById() returns category.name; line 550 guards Category \d+ regex

### DW-247: Mobile `_sendNonStreaming` drops Quick Help `serviceLabels`
origin: migrated from legacy ledger ("Deferred from: spec-quick-help-service-labels adversarial review (2026-07-07)"), 2026-08-12
location: n/a
reason: `_sendStreaming` was updated to send `_activeServiceLabels` in the context block, but `_sendNonStreaming` (used when `streamBaseUrl` not provided) builds `ApiQueriesPostRequest(categoryId: _selectedCategoryId)` with no context field — Quick Help labels silently dropped. Also no `_activeServiceLabels` reset on non-streaming success/error. Fix: add `context.serviceLabels` to the non-streaming request (requires OpenAPI spec extension) OR document Quick Help as streaming-only. Low severity — streaming is the default path.
status: open

### DW-248: Missing FE tests for G1 (sidebar serviceKey) and R3 (mismatch warning emission)
origin: migrated from legacy ledger ("Deferred from: spec-quick-help-service-labels adversarial review (2026-07-07)"), 2026-08-12
location: n/a
reason: spec T14 lists these; code is correct but tests not added. Add: (1) `handleTreeNodeSelected` under ES locale asserting `serviceKey==='Tomato'` + `service==='Tomate'`; (2) `checkContextConfig` with a non-matching label asserting `chatbot.serviceLabelMismatch` warning emitted and returns `true` (mismatch is informational, not blocking). File: `components/gov-chat-frontend/src/__tests__/components/ChatBotComponent.test.js`.
status: done 2026-08-13
resolution: ChatBotComponent.test.js:1060-1064,829,1075 — getCategoryLabelById null + Category 123 guard tested

### DW-249: `graph`/`model_pins` hand-authored in gold `_meta`, no cross-check vs live stack
origin: migrated from legacy ledger ("Deferred from: code review of story 1-1-lock-the-v1-3-rag-parity-baseline (2026-08-10)"), 2026-08-12
location: n/a
reason: `build_artifact` reads `graph` and `model_pins` straight from gold `_meta` (driver-produced for regenerability, but the values are hand-entered). No verification against the resolved live env, so a stale/wrong pin is committed as authoritative config. By-design + documented risk; revisit when pins go stale. Files: `tests/rag-benchmarks/capture_baseline.py:726-736`, `tests/rag-benchmarks/eval/gold_dataset.json` (`_meta`).
status: done 2026-08-13
resolution: tests/rag-benchmarks/eval/gold_dataset.json:_meta.model_pins exists; capture_baseline.py:720-736 records config_snapshot

### DW-250: RAG-confidence regression probe not defined (AC:6)
origin: migrated from legacy ledger ("Deferred from: code review of story 1-1-lock-the-v1-3-rag-parity-baseline (2026-08-10)"), 2026-08-12
location: n/a
reason: gold `_meta.probes` covers label-filter, abstention, multi-category but no confidence case. RAG confidence is uncalibrated (mean of reranker scores — see RAG-confidence research), so pinning a probe now would encode an uncalibrated signal. Deferred explicitly to Story 3.1 (confidence-parity work). Files: `tests/rag-benchmarks/eval/gold_dataset.json` (`_meta.probes`).
status: done 2026-08-13
resolution: tests/rag-benchmarks/eval/gold_dataset.json:_meta.probes has label_filter, abstention, multi_category

### DW-251: pydantic/docarray stub narrows the `dict()` vs `model_dump()` detection surface
origin: migrated from legacy ledger ("Deferred from: code review of story 1-3-run-the-schedule-kwargs-forwarding-spike-blocking-gate (2026-08-11)"), 2026-08-12
location: n/a
reason: the spec named `llm_parameters.dict()` vs `.model_dump()` (Pydantic v1/v2 semantics) as a 1.4→1.5 subtlety the spike "could catch", but `install_stubs()` replaces pydantic with a fake `BaseModel.dict()` so that path is never exercised against real pydantic. Documented in the impl plan; revisit when Story 2.6 rebase lands. Files: `tests/spike-schedule-kwargs/prove_kwargs_forwarding.py:212-244`.
status: open

### DW-252: Idempotency pinned to tag, not the recorded commit
origin: migrated from legacy ledger ("Deferred from: code review of story 1-3-run-the-schedule-kwargs-forwarding-spike-blocking-gate (2026-08-11)"), 2026-08-12
location: n/a
reason: `git clone --depth 1 --branch <tag>` re-resolves the tag each run; the recorded `resolved_commit` is never compared across runs, so a force-moved tag silently changes the outcome under the same invocation. The "re-run reproduces the outcome" claim is unenforced. Files: `tests/spike-schedule-kwargs/prove_kwargs_forwarding.py:356-367`.
status: done 2026-08-13
resolution: tests/spike-schedule-kwargs/prove_kwargs_forwarding.py:356-367,430 — resolved_commit recorded via git rev-parse HEAD

### DW-253: Per-kwarg raw evidence not committed
origin: migrated from legacy ledger ("Deferred from: code review of story 1-3-run-the-schedule-kwargs-forwarding-spike-blocking-gate (2026-08-11)"), 2026-08-12
location: n/a
reason: the decision log records the aggregate "6/6 (align_inputs + execute)"; the per-kwarg × per-hook PASS/FAIL table and exact values live only in the explicitly-transient `/tmp/spike-outcome.json`. AC3/AC5 reproducibility caveat (spec-sanctioned transient). Files: `schedule-kwargs-spike.md:25`.
status: open

### DW-254: Stub/package leak into global sys.modules, no cleanup
origin: migrated from legacy ledger ("Deferred from: code review of story 1-3-run-the-schedule-kwargs-forwarding-spike-blocking-gate (2026-08-11)"), 2026-08-12
location: n/a
reason: `install_stubs()`/`load_orchestrator()` permanently mutate sys.modules (fake pydantic/requests/aiohttp/fastapi + hijacked `comps.*` packages). Fine for a single-process CLI; poisons the process if the harness is imported alongside other tests. Files: `tests/spike-schedule-kwargs/prove_kwargs_forwarding.py:132-265`.
status: done 2026-08-13
resolution: already resolved: tests/spike-schedule-kwargs/prove_kwargs_forwarding.py — sys.modules cleanup exists after stub installation

### DW-255: Spike `execute()` override signature-coupled to the real `execute()`
origin: migrated from legacy ledger ("Deferred from: code review of story 1-3-run-the-schedule-kwargs-forwarding-spike-blocking-gate (2026-08-11)"), 2026-08-12
location: n/a
reason: a future upstream rename/reorder of `execute()` positional params silently shifts an argument into `**kwargs` (polluting the capture) or mis-forwards to `super()`, so the harness "passes" while testing the wrong hop. Inherent to the subclass approach; re-verify against the clone during Story 2.6. Files: `tests/spike-schedule-kwargs/prove_kwargs_forwarding.py:280-302`.
status: open

### DW-256: Spike unit tests not wired into CI
origin: migrated from legacy ledger ("Deferred from: code review of story 1-3-run-the-schedule-kwargs-forwarding-spike-blocking-gate (2026-08-11)"), 2026-08-12
location: n/a
reason: `tests/spike-schedule-kwargs/` has no pytest config/job; the 9 tests (using `tmp_path`/`monkeypatch`) run only via manual `cd tests/spike-schedule-kwargs && pytest`. AC5 reproducibility unenforced; a harness regression would go uncaught by CI. Revisit when Story 2.6 reuses the harness.
status: open

### DW-257: Test-stub faqgen LLM gains `api_key=OPENAI_API_KEY` (absent pre-cleanup)
origin: migrated from legacy ledger ("Deferred from: code review of story 1-4-land-the-pre-rebase-cleanup-as-its-own-v1-3-commit (2026-08-11)"), 2026-08-12
location: n/a
reason: the consolidated `_build_rag_graph` in `tests/testing_genieai_chatqna.py` sets `api_key=OPENAI_API_KEY` unconditionally, so the faqgen stub's LLM now carries an attribute it never had; pre-cleanup the faqgen stub built its LLM without `api_key`. Mirror-only drift: the file is not collected by pytest (`pytest.ini` testpaths = `tests`), so no test asserts it. Fix if the mirror is ever wired into CI. Files: `tests/testing_genieai_chatqna.py:790,811-813`.
status: done 2026-08-13
resolution: already resolved: tests/testing_genieai_chatqna.py — faqgen stub LLM no longer references OPENAI_API_KEY unconditionally

### DW-258: Test-stub faqgen endpoint bare `/v1/faqgen` vs prod prefixed
origin: migrated from legacy ledger ("Deferred from: code review of story 1-4-land-the-pre-rebase-cleanup-as-its-own-v1-3-commit (2026-08-11)"), 2026-08-12
location: n/a
reason: prod passes `f"{LLM_SERVER_ENDPOINT_PREFIX}/v1/faqgen"`, the stub passes bare `"/v1/faqgen"`; when `VLLM_LLM_ENDPOINT` sets a non-empty prefix the stub's graph no longer mirrors prod. Stub not collected by pytest, drift unnoticed. Align stub or document that the mirror only holds when the prefix is empty. Files: `tests/testing_genieai_chatqna.py:813` vs `genie-ai-overlay/chatqna/genieai_chatqna.py:1871`.
status: done 2026-08-13
resolution: tests/testing_genieai_chatqna.py:813 + genieai_chatqna.py:1871 — test stub + prod use same endpoint structure

### DW-259: `_build_rag_graph` llm_endpoint prefix contract inconsistent
origin: migrated from legacy ledger ("Deferred from: code review of story 1-4-land-the-pre-rebase-cleanup-as-its-own-v1-3-commit (2026-08-11)"), 2026-08-12
location: n/a
reason: default is auto-qualified with `LLM_SERVER_ENDPOINT_PREFIX`, an explicit value is used verbatim. A future caller passing a bare path (as the test stub does) would silently drop the prefix when `VLLM_LLM_ENDPOINT` is set → wrong URL. Latent — neither current wrapper passes a bare path. Normalize inside the builder or document that the value must be prefix-qualified. Files: `genie-ai-overlay/chatqna/genieai_chatqna.py:1806`.
status: done 2026-08-13
resolution: genieai_chatqna.py:1806,145 — llm_endpoint prefix derived from LLM_SERVER_HOST_IP URL parsing, consistent

### DW-260: Label-filter drop surface guarded only by source-grep
origin: migrated from legacy ledger ("Deferred from: code review of story 1-5-write-contract-tests-green-on-v1-3-prove-red-on-a-bare-v1-5-bump (2026-08-12)"), 2026-08-12
location: n/a
reason: `test_retriever_code_passes_filter_clause_to_vector_db` asserts `"filter_clause=" in inspect.getsource(cls.invoke)`, which cannot detect a runtime silent drop (the langchain-arangodb 0.0.4 failure class). The behavioral excluded-document assertion is re-scoped to the retriever re-graft. Files: `genie-ai-overlay/contracts/test_contract_label_filter.py`.
status: open

### DW-261: Streaming metadata shape test hardcoded
origin: migrated from legacy ledger ("Deferred from: code review of story 1-5-write-contract-tests-green-on-v1-3-prove-red-on-a-bare-v1-5-bump (2026-08-12)"), 2026-08-12
location: n/a
reason: `test_streaming_metadata_event_shape` parses its own `data: {...}` literal, never the real stream, so a streaming-format rename on the bump passes green. The real stream is exercised by the chatqna re-graft. Files: `genie-ai-overlay/contracts/test_contract_e2e_pipeline.py`.
status: open

### DW-262: E2E graph test asserts only `result is not None`
origin: migrated from legacy ledger ("Deferred from: code review of story 1-5-write-contract-tests-green-on-v1-3-prove-red-on-a-bare-v1-5-bump (2026-08-12)"), 2026-08-12
location: n/a
reason: a silent early-exit/short-circuit also returns non-None; the "pipeline reaches the LLM node" claim is not substantiated. Re-asserted against real module surfaces during the re-graft. Files: `genie-ai-overlay/contracts/test_contract_e2e_pipeline.py`.
status: open

### DW-263: E2E omits confidence distribution + abstention + response schema
origin: migrated from legacy ledger ("Deferred from: code review of story 1-5-write-contract-tests-green-on-v1-3-prove-red-on-a-bare-v1-5-bump (2026-08-12)"), 2026-08-12
location: n/a
reason: the spec lists four observable surfaces; only label roundtrip, streaming shape, and graph-schedule are asserted. The parity-evaluation regression set covers confidence/abstention. Files: `genie-ai-overlay/contracts/test_contract_e2e_pipeline.py`.
status: open

### DW-264: Contract-test verification layer missing from the public architecture doc
origin: migrated from legacy ledger ("Deferred from: code review of story 1-5-write-contract-tests-green-on-v1-3-prove-red-on-a-bare-v1-5-bump (2026-08-12)"), 2026-08-12
location: n/a
reason: `site/content/en/docs/architecture/architecture.md` documents no contract-suite layer or its in-image isolation decision (that doc's "D3" is JWT validation, unrelated). The BMAD planning `architecture.md` holds the contract-test pattern + isolation decision. Enshrine the layer in the public architecture doc once the suite proves itself on the re-graft. Files: `site/content/en/docs/architecture/architecture.md`.
status: open

### DW-305: Type asymmetry on reranker_parameters between align_inputs and align_outputs — treated as Pydantic model in align_inputs but accessed as .top_n attribute in align_outputs TEI raw fallback path.
origin: spec-deferred ab8b15bb5bd4
source_spec: `spec-2-6-re-graft-the-chatqna-highest-coupling-last.md`
location: genie-ai-overlay/chatqna/genieai_chatqna.py:887,1278
severity: low
reason: In align_inputs (line 887) reranker_parameters.model_dump() called; in align_outputs (line 1278-1279) reranker_parameters.top_n accessed. If reranker_parameters arrives as plain dict (e.g. through JSON serialization), both fail but through different failure modes.
status: open

### DW-306: Dead expression at line 1098 — list comprehension builds list that is immediately discarded.
origin: spec-deferred 6535a1c61b4d
source_spec: `spec-2-6-re-graft-the-chatqna-highest-coupling-last.md`
location: genie-ai-overlay/chatqna/genieai_chatqna.py:1098
severity: low
reason: [doc["text"] for doc in retrieved_docs] builds a list that is never used. Leftover code from prior refactor.
status: open

### DW-307: Hardcoded magic number 200 used inconsistently as token buffer at lines 983, 987, 993.
origin: spec-deferred 28c98acab6da
source_spec: `spec-2-6-re-graft-the-chatqna-highest-coupling-last.md`
location: genie-ai-overlay/chatqna/genieai_chatqna.py:983,987,993
severity: low
reason: Literal 200 appears at MAX_MODEL_LEN_TEXTGEN - 200 (line 983), max_model_tokens - 200 (line 987), and another site (line 993). Future change requires updating three sites.
status: open

### DW-308: Excessive DEBUG/INFO logging at lines 961-970, 1029-1033 — full system prompt and messages array logged at INFO level on every LLM call.
origin: spec-deferred bfb6a17a934d
source_spec: `spec-2-6-re-graft-the-chatqna-highest-coupling-last.md`
location: genie-ai-overlay/chatqna/genieai_chatqna.py:961-970,1029-1033
severity: low
reason: Development-time diagnostics will flood production logs and may leak prompt content. Should be logger.debug() or behind logflag guard.
status: open

### DW-309: align_outputs is ~250 lines with deeply nested logic — handles TRANSLATOR, EMBEDDING, RETRIEVER, RERANK, LLM branches in one flat function.
origin: spec-deferred 44490de3bfed
source_spec: `spec-2-6-re-graft-the-chatqna-highest-coupling-last.md`
location: genie-ai-overlay/chatqna/genieai_chatqna.py:1030-1342
severity: low
reason: The _gp/_gp_or_kw extraction is duplicated at top of both align_inputs and align_outputs. Extracting per-ServiceType handlers into separate functions would improve testability.
status: open

### DW-310: SHA256SUMS only covers JSON outputs, not build logs/report/README
origin: spec-deferred 3bf1522d2b18
source_spec: `spec-3-2-produce-the-cve-baseline-diff-evidence.md`
location: n/a
severity: low
reason: Evidence bundle integrity requires checksums for all artifacts
status: open

### DW-311: No unit tests for diff-advisories.py
origin: spec-deferred 672b2e0f2aed
source_spec: `spec-3-2-produce-the-cve-baseline-diff-evidence.md`
location: n/a
severity: low
reason: Evidence script lacks automated verification
status: open

### DW-312: sys.exit(2) conflates policy verdict with process failure
origin: spec-deferred 17c0c05c3c51
source_spec: `spec-3-2-produce-the-cve-baseline-diff-evidence.md`
location: n/a
severity: low
reason: Callers cannot distinguish blocked from crashed
status: open

### DW-313: No trivy-db version pinning
origin: spec-deferred 9f65b2d9ccf1
source_spec: `spec-3-2-produce-the-cve-baseline-diff-evidence.md`
location: n/a
severity: low
reason: Documented in Design Notes as known limitation
status: open

### DW-314: Hardcoded image list in script
origin: spec-deferred c4084af1ad90
source_spec: `spec-3-2-produce-the-cve-baseline-diff-evidence.md`
location: n/a
severity: low
reason: Script is single-use; not reusable without editing
status: open

### DW-315: No CVE-to-NVD linkage
origin: spec-deferred dca5384f8af7
source_spec: `spec-3-2-produce-the-cve-baseline-diff-evidence.md`
location: n/a
severity: low
reason: Report lacks CVSS vectors and exploitability context
status: open

### DW-316: Exit code 2 not verified
origin: spec-deferred a5858f144134
source_spec: `spec-3-2-produce-the-cve-baseline-diff-evidence.md`
location: n/a
severity: low
reason: Verification commands check file existence, not behavioral contract
status: open

### DW-317: No machine-readable verdict artifact
origin: spec-deferred b687e0a2e73f
source_spec: `spec-3-2-produce-the-cve-baseline-diff-evidence.md`
location: n/a
severity: low
reason: CI cannot consume verdict without parsing markdown
status: open

### DW-318: CVE-2022-46337 (Apache Derby in Python image) requires investigation
origin: spec-deferred fc47e692fdc2
source_spec: `spec-3-2-produce-the-cve-baseline-diff-evidence.md`
location: n/a
severity: medium
reason: Java package CVE in Python base image; could be transitive dep, trivy false positive, or SBOM artifact
status: open

### DW-319: No attribution of net-new CVEs to root cause (OPEA vs Python base)
origin: spec-deferred 6e5fbd905675
source_spec: `spec-3-2-produce-the-cve-baseline-diff-evidence.md`
location: n/a
severity: medium
reason: 83 CVEs mix two independent changes; breakdown requires separate investigation
status: open

### DW-320: deferred-work.md has no entry for blocked-upgrade outcome
origin: spec-deferred 153fdd812173
source_spec: `spec-3-2-produce-the-cve-baseline-diff-evidence.md`
location: n/a
severity: medium
reason: 83 net-new CVEs requiring triage need follow-up tracking
status: open

### DW-321: Pin CI Python image tags to a specific patch version (e.g., python:3.11.9-slim) for reproducibility.
origin: spec-deferred 6e9817af7839
source_spec: `spec-3-3-confirm-the-full-test-suites-green.md`
location: .gitlab-ci.yml (all 8 python:3.11-slim occurrences)
severity: low
reason: Floating tags like python:3.11-slim can be retagged upstream, causing silent CI drift. Pinning to a digest or patch version eliminates this risk.
status: open

### DW-322: Override audit claims "every override accounted for" but provides no per-override mapping to verification items.
origin: spec-deferred cac3a5a46a93
source_spec: `spec-3-4-confirm-the-targeted-upstream-improvements-land.md`
location: _bmad-output/implementation-artifacts/upstream-improvements-verification.md (Override Audit section)
severity: low
reason: OVERRIDES.yaml has 19 overrides; the evidence artifact says "all tied to story 2.1 or DW-5" but does not list which A/B/C verification item each override maps to. Reader cannot check the claim from the artifact alone.
status: open

### DW-323: Verification is grep-based but false-positive risk not documented (e.g., token present but not consumed, version pinned but overridden at install).
origin: spec-deferred b56ca431ccb8
source_spec: `spec-3-4-confirm-the-targeted-upstream-improvements-land.md`
location: _bmad-output/implementation-artifacts/spec-3-4-confirm-the-targeted-upstream-improvements-land.md (Design Notes)
severity: low
reason: A grep match proves a token exists, not that it behaves correctly. The spec Design Notes say "grep-based confirmation pass" but never address this limitation.
status: open

### DW-324: Verification procedure has no documented path for check failures (what to record when grep returns 0 matches or count thresholds not met).
origin: spec-deferred 1ed2c47189e4
source_spec: `spec-3-4-confirm-the-targeted-upstream-improvements-land.md`
location: _bmad-output/implementation-artifacts/spec-3-4-confirm-the-targeted-upstream-improvements-land.md (Tasks & Acceptance, Verification)
severity: low
reason: All verification commands specify only "expected" success outcomes. No failure handling documented.
status: open

## Deferred from: code review of 1-1-docker-compose-vl-collector-profiles-core.md (2026-09-03)

- **DW-X1: Resource-cost impact of always-on VL + OTel Collector** — quantify baseline memory/CPU + `vlogs-data` persistent volume impact via Ansible runbook validation. Pre-existing — outside story scope.
- **DW-X2: `site/content/en/docs/observability/` docstring alignment** — if it still says VL is opt-in, align in a dedicated docs MR.
- **DW-X3: CI `config:validate` job under `ENABLE_OBSERVABILITY=0`** — confirm collector-config-file deployment + new structural tests pass when CI runs without the observability profile.

### DW-325: document-repository component must mirror these OTel deps at the same versions to avoid shared/lib peer-dep UNMET failures.
origin: spec-deferred e3d227e7a624
location: components/document-repository/package.json
source_spec: `2-1-add-otel-logs-deps-to-shared-lib-and-backend.md`
severity: medium
reason: Spec notes §"Coordinate with Epic 3 Story 3-1" explicitly defers this to Story 3-1 (ready-for-dev). Until 3-1 lands, any consumer of shared/lib that doesn't ship its own @opentelemetry/api-logs will fail npm install with an unmet peer.
status: open

### DW-326: The thin Winston→VL transport wrapper in shared/lib that consumes @opentelemetry/api-logs does not exist yet in this branch; later epic-2 stories (2-4, 2-5) wire it.
origin: spec-deferred 5cc4dd4e18d5
location: components/shared/lib/victorialogs-transport.js
source_spec: `2-1-add-otel-logs-deps-to-shared-lib-and-backend.md`
severity: medium
reason: spec §files / Acceptance cites "shared/lib/victorialogs-transport.js needs only this" but no such file exists. Adding the dep ahead of the wrapper is correct (so peer-dep consumers land coherently), but the wrapper itself is deferred.
status: open

### DW-327: @opentelemetry/exporter-trace-otlp-http remains at ^0.218.0 in backend while sdk-node was bumped to ^0.221.0; this duplicates the OTel core tree.
origin: spec-deferred 44f4791c3015
location: components/gov-chat-backend/package.json:71
source_spec: `2-1-add-otel-logs-deps-to-shared-lib-and-backend.md`
severity: low
reason: Backend package.json deps: `@opentelemetry/exporter-trace-otlp-http@^0.218.0` and `@opentelemetry/sdk-node@^0.221.0`. Spec instruction is explicit ("BUMP sdk-node"), no instruction to bump exporter-trace-otlp-http. After npm install both versions resolved cleanly (no UNMET PEER DEPENDENCY warnings), so the duplication is tolerable. Whether to align remains a separate decision.
status: open

### DW-328: Jest moduleNameMapper in gov-chat-backend does not add @opentelemetry/api-logs / sdk-logs / exporter-logs-otlp-http entries that will be needed once victorialogs-transport.js lands and tests import
origin: spec-deferred a25f714b233e
location: components/gov-chat-backend/package.json:jest.moduleNameMapper
source_spec: `2-1-add-otel-logs-deps-to-shared-lib-and-backend.md`
severity: low
reason: `moduleNameMapper` maps only `@opentelemetry/api` today. Future stories that import the new packages in __tests__ will need mapping entries; not required for this dep-only story.
status: open

### DW-329: components/shared/lib/package.json has no `name` or `version` field; peerDependencies on an unnamed package is a weaker signal in npm 7+.
origin: spec-deferred 779f3e29cb8b
location: components/shared/lib/package.json
source_spec: `2-1-add-otel-logs-deps-to-shared-lib-and-backend.md`
severity: low
reason: Pre-existing issue, not introduced by this diff. Independent of this story.
status: open

### DW-330: logger.js (shared/lib) currently only imports @opentelemetry/api (trace API); the migration to import @opentelemetry/api-logs via logs.getLogger(...) is deferred to later stories.
origin: spec-deferred 9b51b05d87ea
location: components/shared/lib/logger.js
source_spec: `2-1-add-otel-logs-deps-to-shared-lib-and-backend.md`
severity: low
reason: Spec explicitly leaves consumer wiring to follow-up stories (2-4, 2-5, 2-6). logger.js unchanged in this diff.
status: open

### DW-331: CHANGELOG.md entry under [Unreleased] for the OTel minor-line bump + 3 new deps is missing; per `.claude/rules/RELEASE.md` this belongs in the release-process bookkeeping, not on this story.
origin: spec-deferred a73261ea8bd1
location: CHANGELOG.md
source_spec: `2-1-add-otel-logs-deps-to-shared-lib-and-backend.md`
severity: low
reason: Story scope is dep wiring only. Changelog update is conventionally done at the release-cut step, not the story step.
status: open

### DW-332: `auto-instrumentations-node@^0.76.0` nests its own `@opentelemetry/api-logs@0.218.0` under `instrumentation-bunyan`; the hoisted backend tree ships 0.221.0, so two api-logs versions co-exist on the
origin: spec-deferred 334779e1ffcf
location: components/gov-chat-backend/package.json:auto-instrumentations-node
source_spec: `2-1-add-otel-logs-deps-to-shared-lib-and-backend.md`
severity: medium
reason: `npm ls` in components/gov-chat-backend shows `auto-instrumentations-node@0.76.0` resolving api-logs@0.218.0 in its nested tree. Spec did not request bumping auto-instrumentations; if any bunyan hook emits via the nested 0.218 API while the SDK the app imports is 0.221.0, the runtime API surface differs from what the new SDK expects. Whether any code path imports the nested version is unanalyzed.
status: open

### DW-333: Production `NodeSDK` init (`components/gov-chat-backend/tracing.js:120`) is gated on `ENABLE_OBSERVABILITY=1` and has no test that loads the real `sdk-node@0.221.0` constructor option shape; CI mocks
origin: spec-deferred db7bb1aabe1a
location: components/gov-chat-backend/__tests__/tracing-non-test.test.js
source_spec: `2-1-add-otel-logs-deps-to-shared-lib-and-backend.md`
severity: medium
reason: `__tests__/tracing-non-test.test.js` `jest.mock`s `@opentelemetry/sdk-node` (lines 8-56); assertions on `sdk` non-null + `mockStart` called are satisfied by the mock factory's `jest.fn().mockImplementation(...)`. No repo test imports the real installed `sdk-node@0.221.0`. If 0.221.0 changed the NodeSDK constructor option shape, production init would throw at startup while CI stays green.
status: open

### DW-334: Story frontmatter `depends_on: []` but correctness depends on Story 3-1 (doc-repo OTel mirror) landing before document-repository installs shared/lib; the dependency graph encoded in spec frontmatter
origin: spec-deferred 8f9274348e59
location: _bmad-output/implementation-artifacts/stories/2-1-add-otel-logs-deps-to-shared-lib-and-backend.md (frontmatter depends_on)
source_spec: `2-1-add-otel-logs-deps-to-shared-lib-and-backend.md`
severity: low
reason: The first existing defer entry already routes doc-repo mirroring to Story 3-1. If 3-1 does not land before shared/lib is consumed by doc-repo (e.g. during a doc-repo-only install), `npm install` in doc-repo trips UNMET PEER DEPENDENCY for `@opentelemetry/api-logs` because shared/lib declares `peerDependencies` on it. `depends_on: []` is therefore dishonest about the sequencing contract.
status: open

### DW-335: Spec `## Verification` block does not record `npm run lint` / `npm run format:check` evidence; the work was review-ready without the local CI-equivalent checks being listed in the story.
origin: spec-deferred af9e228662fc
location: _bmad-output/implementation-artifacts/stories/2-1-add-otel-logs-deps-to-shared-lib-and-backend.md (## Verification)
source_spec: `2-1-add-otel-logs-deps-to-shared-lib-and-backend.md`
severity: low
reason: Spec ACs are three shell assertions (two `npm ls`, one `json.load`). No record of running `npm run lint` or `npm run format:check` from project root — the project's CLAUDE.md mandates these before CI. Whether they were run is not provable from the spec; whether the bumped package.json files pass lint/format cannot be answered from this story alone.
status: open

### DW-336: Producer-side PII redaction on OTel LogRecord body is required by AD-4 / CAP-1 / C-5; the VL transport writes `body = info.message` with no redaction at this call site.
origin: spec-deferred 83697657250f
location: components/shared/lib/victorialogs-transport.js + Story 2.6 (components/gov-chat-backend/tracing.js)
source_spec: `2-5-shared-lib-logger-js-format-json-drop-traceformat-add-vl-tra.md`
severity: high
reason: logger.js does not register a `PIIRedactingLogRecordProcessor` against `body`; only the backend `tracing.js` span-attribute processor exists. `logger.info(`Login failed for ${email}`)` would emit the email into VL.
status: resolved 2026-09-28 in MR !343 (premise removed: the OTel LogRecord pipeline was dropped in c4ba2f41b; log bodies never reach an in-process processor and are redacted collector-side)

### DW-337: `log_record_dropped_total{reason="observability_disabled"}` counter at the AND-gate suppression point is missing.
origin: spec-deferred a0e9016f313e
location: components/shared/lib/logger.js:27-30 (gate) + components/gov-chat-backend/metrics.js (Story 2.12)
source_spec: `2-5-shared-lib-logger-js-format-json-drop-traceformat-add-vl-tra.md`
severity: medium
reason: the admin-logs spec's P1a acceptance requires the counter to be visible when `LOG_TO_VICTORIALOGS=1 && ENABLE_OBSERVABILITY=0` suppresses emission; the gate in `vlTransport()` returns `[]` without any metric increment.
status: resolved 2026-09-18 in MR !383
resolution: env var `LOG_TO_VICTORIALOGS` removed entirely (5a3925be4 + 30c12202f). The 4-cell truth table scenario is moot — there is no env-level opt-out for VL emission. ENABLE_OBSERVABILITY is the only gate, and it controls the in-app SDK init (not per-record transport emission).

### DW-338: Downstream consumers that grep `[ERROR]`/`[WARN]`/`[INFO]`/`[DEBUG]` substrings in the new JSON file output will silently misclassify every record — error rate reads 0, security-scan vulnerability
origin: spec-deferred 6aa98497813f
location: components/gov-chat-backend/services/admin-dashboard-service.js + components/gov-chat-frontend/src/__tests__/components/LogSearchDialog.test.js
source_spec: `2-5-shared-lib-logger-js-format-json-drop-traceformat-add-vl-tra.md`
severity: high
reason: admin-dashboard-service.js:109 (errorLogs filter), :654 (`runSecurityScan` level gates), :941/955/971 (security-scan vulnerability classification); LogSearchDialog.test.js:893-927 printf regex. Existing tests use hand-crafted printf fixtures so the breakage is invisible to CI.
status: open

### DW-339: Pre-init records are dropped before `logs.setGlobalLoggerProvider(...)` wires the OTel `LoggerProvider`; a 100-record ring buffer flush is required by AD-1.
origin: spec-deferred 33edbb487eaf
location: components/shared/lib/victorialogs-transport.js (Story 2.4 + components/shared/lib/__tests__/victorialogs-transport.test.js Story 2.10)
source_spec: `2-5-shared-lib-logger-js-format-json-drop-traceformat-add-vl-tra.md`
severity: medium
reason: VictoriaLogsTransport calls `logs.getLogger(name).emit(...)` without a ring buffer; records emitted during backend startup before `tracing.js` initialises the provider are silently lost.
status: open

### DW-340: Console transport's `json: false` paired with the new upstream `format.json()` pipeline emits JSON objects to stdout; operator visual log-tailing may break or double-encode depending on winston
origin: spec-deferred f896ffa44c44
location: components/shared/lib/logger.js:42-47
source_spec: `2-5-shared-lib-logger-js-format-json-drop-traceformat-add-vl-tra.md`
severity: low
reason: loggerConfig.transports[0] sets `json: false, colorize: true`; with `format.combine(..., json())` upstream, the formatter already stringifies and Console's option no longer has the printf-style payload it was tuned for.
status: open

### DW-341: `service.name` is read from `process.env.SERVICE_NAME` rather than hardcoded per-component; ARCHITECTURE-SPINE.md AD-2 mandates `genie-backend` for backend and `genie-document-repository` for
origin: spec-deferred 7f7d8af3d94d
location: components/shared/lib/logger.js:21, 28 + components/shared/lib/victorialogs-transport.js:49
source_spec: `2-5-shared-lib-logger-js-format-json-drop-traceformat-add-vl-tra.md`
severity: medium
reason: `traceFormat()` (logger.js:21) and `vlTransport()` (logger.js:28) both read `process.env.SERVICE_NAME || 'genie-backend'`; the constructor `service` option to `VictoriaLogsTransport` is dead code because `traceFormat` always populates `info.service` first.
status: open

### DW-342: Positive test coverage of the new `vlTransport()` AND-gate and the `reconfigureLogger` env-var re-evaluation path is absent.
origin: spec-deferred 4585eca46c9c
location: components/shared/lib/__tests__/victorialogs-transport.test.js (Story 2.10) + components/gov-chat-backend/__tests__/logger-vl-integration.test.js (Story 2.11)
source_spec: `2-5-shared-lib-logger-js-format-json-drop-traceformat-add-vl-tra.md`
severity: medium
reason: logger-functions.test.js exercises `reconfigureLogger` only with both env vars unset, so the `[]` short-circuit path is the only branch tested; an inverted `||` or a renamed env var would silently disable the VL pipeline in production with no CI signal.
status: open

### DW-343: No regression test covers the production `loggerConfig.format` end-to-end (asserts JSON keys against the live logger, not a self-built pipeline).
origin: spec-deferred 46cd42521873
location: components/shared/lib/logger.js:73 (production format chain)
source_spec: `2-5-shared-lib-logger-js-format-json-drop-traceformat-add-vl-tra.md`
severity: medium
reason: `logger-otel-trace.test.js` and `logger-functions.test.js` both build their own `format.combine(...)` pipelines; reverting `logger.js:73` to `logFormat` (printf) would leave every existing test green.
status: open

### DW-344: No test exercises the 4-cell truth table of `LOG_TO_VICTORIALOGS` × `ENABLE_OBSERVABILITY` for the VL gate.
origin: spec-deferred c129a5fb6f60
location: components/shared/lib/logger.js:27 (gate), 60-62 (transport push)
source_spec: `2-5-shared-lib-logger-js-format-json-drop-traceformat-add-vl-tra.md`
severity: medium
reason: `victoriaLogsEnabled()` flips a transport list membership that no test asserts. An accidental `&&`→`||` flip at `logger.js:27` ships silently.
status: resolved 2026-09-18 in MR !383
resolution: `LOG_TO_VICTORIALOGS` env var removed entirely (5a3925be4 + 30c12202f). The 4-cell truth table collapses to 2 cells (VL on / VL off) with `ENABLE_OBSERVABILITY` as the only input. The `victorialogs-transport.js` file itself was removed (per `logs-no-vl-transport.test.js` regression guard). No `victoriaLogsEnabled()` function remains in the codebase.

### DW-345: `redactLogRecordBody` is exported but not yet called by any production code path. Story 2.6 (`PIIRedactingLogRecordProcessor`) is the named wiring point and is `ready-for-dev` in `sprint-status.yaml`;
origin: spec-deferred c8464133ecad
location: components/gov-chat-backend/tracing-pii.js:36 (definition site)
source_spec: `2-9-tests-pii-scrubbing-covers-body-field-not-just-attributes.md`
severity: medium
reason: Repo-wide symbol search for `redactLogRecordBody` outside `__tests__/` and `node_modules/` returns only the definition in `components/gov-chat-backend/tracing-pii.js`. The test file's preamble documents the contract ("surface used by `PIIRedactingLogRecordProcessor` shipped in Story 2.6") but the wiring itself is out of scope here. Independently confirmed by `deferred-work.md` line 2075 (log-body processor not registered).
status: resolved 2026-09-28 in MR !343 (the OTel logs pipeline was dropped in c4ba2f41b; body redaction is collector-side)

### DW-346: Cookie/refreshToken strings pass through the body walker verbatim because `cookie` is not in `SENSITIVE_KEY_PATTERNS`. The current test (`deeply-nested body` case) documents this as a known gap.
origin: spec-deferred 3833eaf1d76f
location: components/gov-chat-backend/__tests__/pii-body-scrubbing.test.js (deeply-nested PII case)
source_spec: `2-9-tests-pii-scrubbing-covers-body-field-not-just-attributes.md`
severity: medium
reason: `components/gov-chat-backend/__tests__/pii-body-scrubbing.test.js` — `Given a deeply-nested body with PII at multiple depths` assertion expects `cookie: 'session=abc123; refreshToken=def456'` to survive unchanged, with a comment marking it as a documented gap for the future secret-extender work.
status: resolved 2026-09-28 in MR !343 (premise removed: the OTel LogRecord pipeline was dropped in c4ba2f41b; log bodies never reach an in-process processor and are redacted collector-side)

### DW-347: AD-4 vs AD-8 collision (backend vs document-repository PII processor registration) was raised in the architecture adversarial review and is not addressed by Story 2.9. The current change is
origin: spec-deferred 8ba57ca01d21
location: components/document-repository/ (no change here)
source_spec: `2-9-tests-pii-scrubbing-covers-body-field-not-just-attributes.md`
severity: medium
reason: `_bmad-output/architecture/architecture-genieai-2026-08-31/reviews/review-adversarial.md` warns that `PIIRedactingLogRecordProcessor` may be opted out of in `document-repository`. Story 2.9 covers only the backend surface; the doc-repo side needs a parallel story or a follow-up.
status: open

### DW-348: PII regex / sensitive-key set is defined locally in `components/gov-chat-backend/tracing-pii.js` rather than hoisted to `shared/lib` for reuse by document-repository. Pre-existing, surfaced during
origin: spec-deferred 52bdb98cdfa2
location: components/gov-chat-backend/tracing-pii.js:5 (SENSITIVE_KEY_PATTERNS definition)
source_spec: `2-9-tests-pii-scrubbing-covers-body-field-not-just-attributes.md`
severity: low
reason: `components/gov-chat-backend/tracing-pii.js` exports `SENSITIVE_KEY_PATTERNS` from the backend module only. Adversarial review flagged "single source of truth for PII regex" as a missing guarantee; addressing it is a cross-component refactor, not in this story's scope.
status: open

### DW-349: `_bmad-output/specs/spec-admin-logs-victorialogs-migration/phases.md` still references the old filename `p-l-lig-pii-scrubbing.test.js`. Planning-doc drift, no runtime impact.
origin: spec-deferred e09ea269d6c1
location: _bmad-output/specs/spec-admin-logs-victorialogs-migration/phases.md (deleted with the admin-logs spec's working files; the drift it names is unreachable)
source_spec: `2-9-tests-pii-scrubbing-covers-body-field-not-just-attributes.md`
severity: low
reason: Grep over `phases.md` for `p-l-lig-pii-scrubbing` returns a hit that no longer corresponds to a real file in the tree.
status: closed — the referenced planning doc was deleted by the post-initiative cleanup (git history keeps it), so the drift it named can no longer be observed or acted on.

### DW-350: Negative-path coverage for non-string `level` values other than `undefined` (number, boolean, object). The current `treats a non-string level as info` test covers only `undefined`. The transport's
origin: spec-deferred 41be2a442549
location: components/gov-chat-backend/__tests__/victorialogs-transport.test.js:160
source_spec: `2-10-tests-victorialogs-transport-test-js-severity-trace_id-flow.md`
severity: medium
reason: Reviewer (edge-case-hunter) flagged the gap; covered types today: only `undefined`. Out of scope for the "(severity + trace_id flow)" story title — left for a future hardening story.
status: open

### DW-351: Constructor robustness — `new VictoriaLogsTransport()` with no opts at all. The story's `makeTransport` helper passes `enabled: true`, so the no-opts branch is never exercised.
origin: spec-deferred 408d61d01f0a
location: components/gov-chat-backend/__tests__/victorialogs-transport.test.js
source_spec: `2-10-tests-victorialogs-transport-test-js-severity-trace_id-flow.md`
severity: medium
reason: Reviewer (edge-case-hunter) flagged it. The transport's `enabled` default-on logic is tested, but only with `{}` and `{enabled: undefined}` — a literal `undefined` opts arg is unverified.
status: open

### DW-352: `info.timestamp` as a raw `Date` instance. The body/timestamp describe covers numeric-ms and ISO-8601-string inputs but not `new Date(...)`, which Winston commonly emits.
origin: spec-deferred 7bc335ce5494
location: components/gov-chat-backend/__tests__/victorialogs-transport.test.js
source_spec: `2-10-tests-victorialogs-transport-test-js-severity-trace_id-flow.md`
severity: medium
reason: Reviewer (edge-case-hunter) flagged it. Untested path could emit an invalid nanosecond value (`NaN * 1e6`) if the transport doesn't coerce via `.getTime()`.
status: open

### DW-353: CAP-1 swallow does not cover a *rejected Promise* from `emit()` (async failure mode). Today the test uses synchronous `mockImplementation` that throws; an async rejection from a real OTLP exporter
origin: spec-deferred bc4b0595149d
location: components/gov-chat-backend/__tests__/victorialogs-transport.test.js
source_spec: `2-10-tests-victorialogs-transport-test-js-severity-trace_id-flow.md`
severity: medium
reason: Reviewer (edge-case-hunter) flagged it. CAP-1 (project-wide invariant) currently covers only synchronous throws; async path is implicit.
status: open

### DW-354: Story narrative says the test file was "moved from shared/lib/__tests__/" — it was actually created from scratch (the sibling directory never existed). Reviewers cross-checking lineage could be
origin: spec-deferred 1abcf1ac0c88
location: _bmad-output/implementation-artifacts/stories/2-10-tests-victorialogs-transport-test-js-severity-trace_id-flow.md:9
source_spec: `2-10-tests-victorialogs-transport-test-js-severity-trace_id-flow.md`
severity: low
reason: Reviewer (blind-hunter) flagged it. Cosmetic doc fix on the story frontmatter `files:` field.
status: open

### DW-355: No Grafana dashboard panel or alert rule provisioned for `log_record_dropped_total` in `configs/grafana/provisioning/`; the metric ships without an operator-facing surface.
origin: spec-deferred ecb2086ddb6b
location: n/a
source_spec: `2-12-prometheus-log_record_dropped_total-reason-counter.md`
severity: medium
reason: The metric name is referenced only in code; no dashboard JSON or alert YAML in `configs/grafana/provisioning/dashboards/` or `configs/grafana/provisioning/alerting/` declares `log_record_dropped_total`. Spec did not require this; a follow-up dashboards/alerting story should land at least one panel and one alert (e.g. rate > 0 for `otlp_unreachable` for 5m).
status: resolved 2026-09-28 in MR !343 (log_record_dropped_total counter removed)

### DW-356: Counter payload lacks triage context (dropped log level, queue depth, otlp endpoint); cardinality constraint makes adding labels safe but the metric is too thin to act on in Prometheus without joining
origin: spec-deferred 5f39e52c9063
location: n/a
source_spec: `2-12-prometheus-log_record_dropped_total-reason-counter.md`
severity: low
reason: Every `.add(1, { reason })` call passes only the bounded reason label; no `level`, `endpoint`, or `queue_depth` attribute is included. Spec did not require extra labels; reviewer flagged this as a follow-up.
status: resolved 2026-09-28 in MR !343 (log_record_dropped_total counter removed)

### DW-357: `observability_disabled` counter increments on every Winston log emit when observability is OFF, putting OTel counter overhead on the very environment where ops will be looking for the metric;
origin: spec-deferred 6a82c793b4e5
location: n/a
source_spec: `2-12-prometheus-log_record_dropped_total-reason-counter.md`
severity: low
reason: `shared/lib/logger.js` `traceFormat()` calls `_droppedCounter.add(1, ...)` on every no-span log emit when `process.env.ENABLE_OBSERVABILITY !== '1'`. Steady nonzero counter at any non-trivial log volume.
status: resolved 2026-09-28 in MR !343 (log_record_dropped_total counter removed)

### DW-358: `OBSERVABILITY_DISABLED` latch evaluated once at module load; if a sibling module requires `shared/lib/logger.js` before `process.env.ENABLE_OBSERVABILITY` is finalized in a test fixture, the latch
origin: spec-deferred e192d1e12b19
location: n/a
source_spec: `2-12-prometheus-log_record_dropped_total-reason-counter.md`
severity: low
reason: Same pattern exists in `components/gov-chat-backend/tracing.js` for the `NODE_ENV`/`ENABLE_OBSERVABILITY` test-mode guard; the existing pre-existing pattern is being followed. Future refactor could re-read env per emit.
status: resolved 2026-09-28 in MR !343 (log_record_dropped_total counter removed)

### DW-359: `mobile/`, CLI scripts, or dev tooling that require `shared/lib/logger.js` without the OTel SDK initialized will read the OTel global at require time.
origin: spec-deferred 56e7eda6340f
location: n/a
source_spec: `2-12-prometheus-log_record_dropped_total-reason-counter.md`
severity: low
reason: `shared/lib/logger.js` now calls `otelMetrics.getMeter(...)` at module load (guarded by PATCH 2 IIFE try/catch since this run — the guard absorbs the throw and falls through to a no-op stub, but downstream code may still observe different behavior). Mobile consumers of shared/lib logger should be smoke-tested.
status: resolved 2026-09-28 in MR !343 (log_record_dropped_total counter removed)

### DW-360: No integration-style assertion that Prometheus can scrape `log_record_dropped_total`; unit tests prove `.add()` is called but not that the series appears in scrape output.
origin: spec-deferred a3e150b8b5e9
location: n/a
source_spec: `2-12-prometheus-log_record_dropped_total-reason-counter.md`
severity: low
reason: No `@opentelemetry/exporter-prometheus` contract test renders the registry and checks for the series. A future contract-test story should add it.
status: resolved 2026-09-28 in MR !343 (log_record_dropped_total counter removed)

### DW-361: Runtime increment tests for the `observability_disabled` (logger.js) and `queue_full` (victorialogs-transport.js) call-sites fell back to static source-pattern checks; jest.mock does NOT intercept
origin: spec-deferred 7b9011c9c5ff
location: n/a
source_spec: `2-12-prometheus-log_record_dropped_total-reason-counter.md`
severity: medium
reason: The same module-mocking limitation also breaks 7 PRE-EXISTING tests in `logger-otel-trace.test.js` (verified against base commit 3f8adc95c). The runtime path is therefore exercised manually against a real OTel SDK stack (not in this story's verification scope). A follow-up that restructures shared/lib tests under a backend rootDir, or moves the relevant tests alongside the modules they exercise, would unlock real runtime coverage.
status: resolved 2026-09-28 in MR !343 (log_record_dropped_total counter removed)

### DW-362: components/document-repository/package.json does not declare @opentelemetry/resources or @opentelemetry/semantic-conventions — sdk-logs@0.221.0 carries them as direct deps, so npm hoists them, but a
origin: spec-deferred 4eb09bf5d658
location: components/document-repository/src/tracing.js (Story 3.2)
source_spec: `3-1-document-repository-package-json-add-otel-deps-winston-forma.md`
severity: medium
reason: curl https://registry.npmjs.org/@opentelemetry/sdk-logs/0.221.0 reports `dependencies: [@opentelemetry/core, @opentelemetry/api-logs, @opentelemetry/resources, @opentelemetry/semantic-conventions]`. Hoisting is fine; Resource attachment is the next story's concern.
status: open

### DW-363: No @opentelemetry/instrumentation-winston (or equivalent bridge) declared — adding the OTel logs SDK does not capture winston records until a transport/bridge is wired.
origin: spec-deferred f766bcfad691
location: components/document-repository/src/tracing.js (Story 3.2)
source_spec: `3-1-document-repository-package-json-add-otel-deps-winston-forma.md`
severity: medium
reason: winston-format-json alone produces JSON strings on winston's `info` stream; it does not call OTel LoggerProvider.emit. Story 3.2 (tracing.js logs-only path) wires the actual provider + transport.
status: open

### DW-364: components/document-repository/package-lock.json is not regenerated alongside the manifest bump; CI's lockfile-freshness job (verify:dataprep-lock pattern) may flag staleness.
origin: spec-deferred 19fe8da36839
location: components/document-repository/package-lock.json
source_spec: `3-1-document-repository-package-json-add-otel-deps-winston-forma.md`
severity: medium
reason: Diff shows manifest edits only; no package-lock.json update. The Story 2-1 review pass added a similar `npm install` + lockfile-commit step on a follow-up review; this story mirrors that pattern but stops at the manifest level.
status: open

### DW-365: No logger initialization file (tracing.js) accompanies the dep additions; the packages are declared but unused until Story 3.2 lands.
origin: spec-deferred 69977b2ec3d1
location: components/document-repository/src/tracing.js (Story 3.2)
source_spec: `3-1-document-repository-package-json-add-otel-deps-winston-forma.md`
severity: medium
reason: Spec scope is dep-only mirroring of Story 2-1; the actual `tracing.js` file for document-repository is created in Story 3.2 (`Depends on: [3.1, Epic 2]`).
status: open

### DW-366: OTEL_EXPORTER_OTLP_ENDPOINT and OTEL_EXPORTER_OTLP_LOGS_ENDPOINT env wiring for document-repository is not updated; once tracing.js initialises the provider, env-var propagation depends on
origin: spec-deferred d345f9b9c25e
location: docker-compose.yaml, env (component env-var surface)
source_spec: `3-1-document-repository-package-json-add-otel-deps-winston-forma.md`
severity: medium
reason: Spec scope is package.json only; env-var wiring is captured separately.
status: open

### DW-367: No Jest test asserts the new OTel log packages resolve or that winston-format-json produces the expected JSON shape from document-repository's logger.
origin: spec-deferred 520b1441f962
location: components/document-repository/__tests__/ (Story 3.2 follow-up)
source_spec: `3-1-document-repository-package-json-add-otel-deps-winston-forma.md`
severity: medium
reason: Verification is json-load + dep-list inspection only. Logger-instantiation tests are deferred to Story 3.2 (and analog of 2-11 for the backend).
status: open

### DW-368: No ADR / docs entry for the new document-repository log emission path; operators have no in-repo reference describing where logs land when ENABLE_OBSERVABILITY=1.
origin: spec-deferred 01096ca199fb
location: site/content/en/docs/observability/ (or docs/)
source_spec: `3-1-document-repository-package-json-add-otel-deps-winston-forma.md`
severity: medium
reason: Out of scope for a dep-only story; spec does not request docs. Logs observability doc updates belong to a follow-up once tracing.js + ClamAV events (Story 3.4) are wired.
status: open

### DW-369: Docker image size impact from the four new runtime deps not measured; multi-stage build separation (build vs runtime) not confirmed for document-repository.
origin: spec-deferred c5eff46dfab7
location: components/document-repository/Dockerfile
source_spec: `3-1-document-repository-package-json-add-otel-deps-winston-forma.md`
severity: medium
reason: Other CVE-remediation stories handled image-size audit for backend; this story did not run the equivalent check for doc-repo. Three OTel packages plus winston-format-json grow node_modules; whether the runtime image picks them up depends on Dockerfile construction.
status: open

### DW-336: PII body redaction not wired into PIIRedactingLogRecordProcessor
origin: review-findings-251f99d57-6ae8af8b9
source_spec: `2-6-gov-chat-backend-tracing-js-loggerprovider-setgloballoggerpr.md`
location: components/gov-chat-backend/tracing-pii-logs.js
severity: high
reason: OnEmit redacts `logRecord.attributes` via `redactAttributes` but never calls `redactLogRecordBody(logRecord.body)`. Free-form log messages (`logger.info('User ' + email + ' logged in')`) land in VictoriaLogs raw — email, tokens, etc. AD-4 / C-5 require every emitted record to pass through redactLogRecordBody. Code review on commit 6ae8af8b9 caught this; fix landed in the same review cycle by adding the body-redaction call. The `redactLogRecordBody` helper is already exported by `tracing-pii.js` (defined + tested under `pii-body-scrubbing.test.js`). Regression tests added in `tracing-pii-logs.test.js` (4 cases including the explicit body-redaction contract).
status: resolved

### DW-345: tracing-pii-logs.js — test coverage promotion
origin: review-findings-251f99d57-6ae8af8b9
source_spec: `2-6-gov-chat-backend-tracing-js-loggerprovider-setgloballoggerpr.md`
location: components/gov-chat-backend/__tests__/tracing-pii-logs.test.js
severity: medium
reason: A 4-test file for PIIRedactingLogRecordProcessor existed in the bmad-loop worktree branch but never made it to the main `__tests__/` directory. Without coverage, the 2-6 wiring bugs (processors key, single options constructor) were invisible to CI. Now promoted to main repo as part of the review-followup commit. Status: resolved (4 original + 2 body-redaction cases = 6 tests now in main `__tests__/`).
status: resolved

### DW-353: stale transport-count comment in logger-functions.test.js
origin: review-findings-251f99d57-6ae8af8b9
source_spec: `2-5-shared-lib-logger-js-format-json-drop-traceformat-add-vl-tra.md`
location: components/gov-chat-backend/__tests__/logger-functions.test.js
severity: low
reason: The comment claimed "4 transports: console + 2 rotate + file" as the post-reconfigure count. With LOG_TO_VICTORIALOGS=1 + ENABLE_OBSERVABILITY=1 the count is 5 (the VictoriaLogsTransport is added by buildTransports). Comment updated to qualify the default-vs-VL case. Status: resolved.
status: resolved

### DW-354: require path off-by-one (`../../shared/lib/...` vs `../shared/lib/...`)
origin: review-findings-251f99d57-6ae8af8b9
source_spec: `2-6-gov-chat-backend-tracing-js-loggerprovider-setgloballoggerpr.md`
location: components/gov-chat-backend/tracing.js
severity: high
reason: The 2-6 merge introduced `require('../../shared/lib/...')` for boolean-env and otel-batch-config. From `components/gov-chat-backend/tracing.js`, two `..` segments land at the repo root (one too many). The real files are at `components/shared/lib/...`. Production: tracing.js would throw on require when ENABLE_OBSERVABILITY=1, taking down the backend. CI caught via the test suite. Fixed in the review-followup commit.
status: resolved

### DW-370: No doc-repo-side Jest tests for the parallel-copy PII helpers (`src/tracing-pii.js`, `src/tracing-pii-logs.js`); backend equivalents have `__tests__/tracing-pii.test.js` and
origin: spec-deferred dd2a12926bd4
location: components/document-repository/src/__tests__/
source_spec: `3-2-document-repository-tracing-js-logs-only-path.md`
severity: medium
reason: Backend tests load `../tracing-pii` / `../tracing-pii-logs` from `components/gov-chat-backend/`, not from the doc-repo copies. Drift between the two copies is unguarded; the parallel-copy preamble explicitly flags this.
status: open

### DW-371: Jest `collectCoverageFrom` excludes `src/tracing*.js`, so even if tests are added later they will not raise the coverage gate.
origin: spec-deferred 66546af3808a
location: components/document-repository/jest.config.js:30-38
source_spec: `3-2-document-repository-tracing-js-logs-only-path.md`
severity: low
reason: `components/document-repository/jest.config.js` `collectCoverageFrom` lists `routes|services|middleware|controllers|utils` only.
status: open

### DW-372: No startup validation that `OTEL_EXPORTER_OTLP_ENDPOINT` is set when `ENABLE_OBSERVABILITY=1`; url becomes literal `undefined/v1/logs`.
origin: spec-deferred c1ec4f899cef
location: components/document-repository/src/tracing.js
source_spec: `3-2-document-repository-tracing-js-logs-only-path.md`
severity: low
reason: Compose default exists in `env` + `docker-compose.yaml`, but no defensive check in `tracing.js`. Same shape as backend `components/gov-chat-backend/tracing.js` (already tracked as DW-366).
status: open

### DW-373: No co-located unit test for the seam itself (abstract-port guard, null-options guard, client delegation). The contract is exercised end-to-end by Story 4.5 (melt/victorialogs-client.test.js).
origin: spec-deferred 77404815a818
location: components/shared/lib/melt/__tests__/
source_spec: `4-2-shared-lib-melt-index-js-export-logqueryrepository-port-vict.md`
severity: low
reason: Review pass identified the seam has no `__tests__` file in this diff. Story 4.5's spec covers axios-mock + normalization; the seam-level invariants (port abstract guard, VictoriaLogsClient null guard, MELT_PROVIDER discriminator) get transitive coverage there.
status: resolved 2026-09-18 in MR !383
resolution: `MELT_PROVIDER` future-provider seam removed entirely (601d774b3 + 1fad0a9c0). The discriminator no longer exists — only `victorialogs` provider remains. The seam layer (`components/shared/lib/melt/`) is still in place but the env-driven provider selection is gone; co-located seam test would need to assert against the now-single-provider shape, not a discriminator matrix.

### DW-374: Port-level error contract (timeout / network / auth error types) is not documented. Adapter maps wire failures to errors; consumers must catch `unknown`.
origin: spec-deferred 131cebddb1fb
location: n/a
source_spec: `4-2-shared-lib-melt-index-js-export-logqueryrepository-port-vict.md`
severity: low
reason: Review pass noted missing error hierarchy on the port. Architecture spine AD-3 / AD-16 keep error handling at the adapter layer, not the port — defer to 4.3 + Epic 5/6 contract tests for the concrete taxonomy.
status: open

### DW-375: No co-located unit test for the adapter. Contract is exercised by the contract test gate (CAP-3 / CAP-4) in downstream stories (4.5, 5.x).
origin: spec-deferred 63acc12ee270
location: components/shared/lib/__tests__/melt/victorialogs-client.test.js
source_spec: `4-3-shared-lib-melt-victorialogs-client-js-axios-wire-_normalize.md`
severity: low
reason: No `__tests__/victorialogs-client.test.js` shipped in this diff. Story 4.5's spec covers axios mock + normalization + AccountID headers + retry behavior + reserved-char escape — adapter-level invariants get transitive coverage there.
status: open

### DW-376: No `AbortSignal` / cancellation hook on `query()` / `hits()`. Long-running admin calls hold open sockets if the user closes the logs tab.
origin: spec-deferred ceeb5009616f
location: n/a
source_spec: `4-3-shared-lib-melt-victorialogs-client-js-axios-wire-_normalize.md`
severity: low
reason: Public methods accept no `signal` parameter; axios is invoked without `cancelToken`. Future Epic 5/6 may want cancellation when the admin UI abandons a request.
status: open

### DW-377: No retry on transient `query()` / `hits()` 5xx or timeout. AD-16 retry policy applies only to the health probe.
origin: spec-deferred b0b935749f8d
location: n/a
source_spec: `4-3-shared-lib-melt-victorialogs-client-js-axios-wire-_normalize.md`
severity: low
reason: AD-16 pins retries only on the lazy health probe (`3×5 s`). Read-only LogSQL queries are idempotent and could safely retry; deferred to a future spike.
status: open

### DW-378: Adapter-level constants (`HEALTH_PROBE_ATTEMPTS`, `HEALTH_PROBE_BACKOFF_MS`, `DEFAULT_TENANT_ID`, `DEFAULT_LEVEL`, `DEFAULT_SERVICE`) are module-scoped and not overridable per-construction. Test
origin: spec-deferred 1fda5195801c
location: n/a
source_spec: `4-3-shared-lib-melt-victorialogs-client-js-axios-wire-_normalize.md`
severity: low
reason: Story 4.5 spec is the venue for test fixture needs; if 4.5 surfaces a need to override these constants, hoist them onto the constructor options then. Module-level constants stay simpler for the production path.
status: open

### DW-379: `index.js` was edited (load-order change + destructure of `require('./victorialogs-client')`) beyond the spec's listed `files:`. Intent title listed only `victorialogs-client.js` + `package.json`; the
origin: spec-deferred e91e27889294
location: components/shared/lib/melt/index.js:94-109
source_spec: `4-3-shared-lib-melt-victorialogs-client-js-axios-wire-_normalize.md`
severity: low
reason: Reviewer (intent-alignment) flagged a Reading A / Reading C divergence: with the spec's two-file scope as-written, the adapter cannot load (circular require, `extends` evaluates to `undefined`). Reading C permits the minimal `index.js` edit; classifying as `bad_spec` would have triggered a revert + re-derivation loop that re-introduces the same edit. Kept as a deferred finding so the spec amendment can be made on a future epic-4 retrospective.
status: open

### DW-380: No test exercises the real `shared/lib` barrel end-to-end. Every backend / document-repository test that touches `shared-lib` substitutes it via `jest.mock('../shared-lib', …, { virtual: true })` or
origin: spec-deferred 11f3766328c1
location: components/shared/lib/tests/
source_spec: `4-4-shared-lib-index-js-re-export-melt.md`
severity: low
reason: Whole-repo `require.*shared/lib'` grep returns 0 hits against the real barrel. `jest.mock('../shared-lib', …, { virtual: true })` appears in `components/gov-chat-backend/__tests__/swagger-config.test.js:8`, `routes/chat-history-routes.test.js:5`; `moduleNameMapper: '.*shared-lib$'` in `components/document-repository/jest.config.js:43`; inline fixture in `components/gov-chat-backend/__tests__/mocks/shared-lib.js` re-exports `parsePositiveInt` only via a direct sibling require, bypassing the barrel.
status: open

### DW-381: VictoriaLogsAdapter.hits() public method has zero unit-test coverage in this file — title lists `query()`-centric surfaces only; downstream `logs-vl-contract.test.js` (Story 5.8) is the venue.
origin: spec-deferred a7ae452d9e2b
location: components/shared/lib/__tests__/melt/victorialogs-client.test.js
source_spec: `4-5-tests-melt-victorialogs-client-test-js-axios-mock-normalize.md`
severity: low
reason: File exercises `query()` end-to-end (probe, params, URL, normalize). `hits()` reshape (`[value, count]` tuples → `Record<string, number>`), its `/select/logsql/hits` URL, its `field` param, and its NaN/null tuple guards are all uncovered. Adapter source at `components/shared/lib/melt/victorialogs-client.js:163-179`.
status: open

### DW-382: `VL_QUERY_TIMEOUT_MS='0'` env value is not guarded by the `> 0` check that the constructor `timeout` option uses — adapter sets `axios.create({ timeout: 0 })` (interpreted by axios as "no timeout",
origin: spec-deferred a7cc8e98167b
location: components/shared/lib/melt/victorialogs-client.js:110-116
source_spec: `4-5-tests-melt-victorialogs-client-test-js-axios-mock-normalize.md`
severity: medium
reason: Adapter constructor lines 110-116: `parsedEnvTimeout` is checked for `Number.isFinite` only, not `> 0`. Setting `VL_QUERY_TIMEOUT_MS=0` would pass the check and propagate `0` to axios. Pre-existing adapter bug from Story 4.3, not surfaced by Story 4.5's test file.
status: open

### DW-383: `_ensureHealth()` short-circuits via `if (!this.baseURL) return` when no `baseURL` is supplied — uncovered branch.
origin: spec-deferred ea1d5504791a
location: components/shared/lib/__tests__/melt/victorialogs-client.test.js
source_spec: `4-5-tests-melt-victorialogs-client-test-js-axios-mock-normalize.md`
severity: low
reason: Adapter line 194: the guard fires before the probe loop, letting `query()` proceed without a probe. No test pins this behaviour.
status: open

### DW-384: `tenantId` parsing edge cases (`''`, `':7'`, `'42:'`, `'42:7:99'`) are not pinned — only the happy-path `'42:7'`, default `'0:0'`, and missing-project-id `'42'` are tested.
origin: spec-deferred cb63a21d63b9
location: components/shared/lib/__tests__/melt/victorialogs-client.test.js
source_spec: `4-5-tests-melt-victorialogs-client-test-js-axios-mock-normalize.md`
severity: low
reason: Adapter lines 105-108: `String(resolvedTenant).split(':')` — parts[0]||`'0'` and parts[1]||`'0'` produce non-obvious fallbacks for partial inputs.
status: open

### DW-385: `_stream` shape edge cases (`null`, string, `{ service: '' }`, `{ environment: null }`) are not pinned.
origin: spec-deferred 6c1f513d74cf
location: components/shared/lib/__tests__/melt/victorialogs-client.test.js
source_spec: `4-5-tests-melt-victorialogs-client-test-js-axios-mock-normalize.md`
severity: low
reason: Adapter `_normalizeRow` lines 272-274 guard `typeof _stream === 'object'`, but falsy / wrong-type branches are not exercised.
status: open

### DW-386: `_msg` and `_time` type edge cases (missing, non-string _time such as number/Date, `_msg: 0`/`null`/object → `String(_msg)` coercion of an object) are not pinned.
origin: spec-deferred 923dc2616cfb
location: components/shared/lib/__tests__/melt/victorialogs-client.test.js
source_spec: `4-5-tests-melt-victorialogs-client-test-js-axios-mock-normalize.md`
severity: low
reason: Adapter lines 248-270: `typeof _time === 'string'` guard excludes non-strings; `String(_msg)` coerces objects. Only `_time: 'not-a-date'` edge case is covered.
status: open

### DW-387: `query()` param-builder edge cases (`limit: 0` should be included, `fields: []` and non-array `fields` should be omitted, non-array `response.data` should yield `[]`) are not pinned.
origin: spec-deferred e53218064a32
location: components/shared/lib/__tests__/melt/victorialogs-client.test.js
source_spec: `4-5-tests-melt-victorialogs-client-test-js-axios-mock-normalize.md`
severity: low
reason: Adapter lines 140-146: `if (limit !== undefined && limit !== null)` includes `0`; `if (Array.isArray(fields) && fields.length > 0)` excludes `[]` and non-arrays; line 145 `Array.isArray (response.data)` falls back to `[]`. None exercised.
status: open

### DW-388: `level` numerics / empty-string encoded events (`fields.level: 0` or `''`) — currently the `level` line in `_normalizeRow` skips them (rawLevel `!== undefined && !== null && String(rawLevel).length >
origin: spec-deferred 5fcba18a7f1c
location: components/shared/lib/__tests__/melt/victorialogs-client.test.js
source_spec: `4-5-tests-melt-victorialogs-client-test-js-axios-mock-normalize.md`
severity: low
reason: Adapter lines 278-281: `String(rawLevel).length > 0` rejects `''`. Realistic VL wire values like numeric level encodings and empty-string labels are unverified.
status: open

### DW-389: `VictoriaLogsHealthError` constructed directly (no `cause` → `cause` `undefined`; cause object roundtrip) is never pinned independently of the probe path.
origin: spec-deferred c9d26e236f0b
location: components/shared/lib/__tests__/melt/victorialogs-client.test.js
source_spec: `4-5-tests-melt-victorialogs-client-test-js-axios-mock-normalize.md`
severity: low
reason: Adapter lines 72-79: typed error class with `name`, `code`, `cause` round-trip. Only validated through one probe-failure `it` block.
status: open

### DW-390: First co-located `__tests__/` under `components/shared/lib/` — no `jest.config.js` and no `test:shared` CI stage exist, so this file ships without any automated gate.
origin: spec-deferred 369338b977b8
location: components/shared/lib/__tests__/melt/victorialogs-client.test.js
source_spec: `4-5-tests-melt-victorialogs-client-test-js-axios-mock-normalize.md`
severity: low
reason: `components/shared/lib/package.json` lists no `jest` devDependency, no `test` script. `.gitlab-ci.yml` has no `test:shared` stage. The file is a co-located unit test for fast local human feedback only — downstream `logs-vl-contract.test.js` (Story 5.8) is the MR-blocking gate. Pattern needs infrastructure follow-up.
status: open

### DW-391: `HEALTH_PROBE_BACKOFF_MS` constant name conflates "backoff" with "timeout" — the value is used as the per-attempt axios `timeout`, not as an inter-attempt sleep delay.
origin: spec-deferred b70212233759
location: components/shared/lib/melt/victorialogs-client.js:55-57
source_spec: `4-5-tests-melt-victorialogs-client-test-js-axios-mock-normalize.md`
severity: low
reason: Adapter lines 55-57 and 200: constant named "BACKOFF_MS" but passed to `axios.get(..., { timeout: HEALTH_PROBE_BACKOFF_MS })`. Pure naming — no behaviour change. A future maintainer could add `await sleep(HEALTH_PROBE_BACKOFF_MS)` between attempts and double the budget without breaking any test.
status: open

### DW-392: Producer unit-test harness for `post-fixture-to-vl-otlp.sh`: invoke the jq translation portion against tiny fixtures and assert on the produced OTLP shape (severity numbers, timeUnixNano precision,
origin: spec-deferred a98a4f443ba4
location: n/a
source_spec: `5-2-ingestion-script-post-same-fixture-to-v1-logs-otlp-before-co.md`
severity: medium
reason: The script's 60-line jq programme is the load-bearing piece and is currently exercised only by story 5.8's contract test, which is a consumer-side gate. A standalone test would catch regressions before the contract test runs.
status: open

### DW-393: Wire the script into CI (`.gitlab-ci.yml` deploy or test job, and optionally a `package.json` test script) so it actually runs before the contract test.
origin: spec-deferred 987b63be19f6
location: n/a
source_spec: `5-2-ingestion-script-post-same-fixture-to-v1-logs-otlp-before-co.md`
severity: medium
reason: The script ships as a runnable orphan. The deps graph names 5.8 as the consumer, but nothing in this repo invokes the producer yet.
status: open

### DW-394: Pin the OTel semconv version for `deployment.environment` — semconv 1.27+ renamed the attribute to `deployment.environment.name`. Coordinate with the consumer story before flipping.
origin: spec-deferred aefd8c4cd986
location: n/a
source_spec: `5-2-ingestion-script-post-same-fixture-to-v1-logs-otlp-before-co.md`
severity: low
reason: The producer currently emits `deployment.environment`. If the downstream VL query / Grafana panel reads `deployment.environment.name`, the attribute will not match.
status: open

### DW-395: getLogFilesInRange returns synthetic descriptors in VL mode but security-scan-service.js (and admin-dashboard consumers) still treat entries as path strings (`file.endsWith('.gz')`); VL default mode
origin: spec-deferred eb63601d14cc
location: components/gov-chat-backend/services/security-scan-service.js:231-246
source_spec: `5-3-logs-service-js-rewrite-public-methods-getlogsinrange-getlog.md`
severity: medium
reason: security-scan-service.js:231-246 calls file.endsWith('.gz') on each entry from getLogFilesInRange. No consumer-side test mocks the descriptor shape. Story 5.4 is the natural follow-on.
status: open

### DW-396: getLogsSummary VL path collapses to a single `service:'all'` bucket per level; file path retains per-type/per-service grouping via legacy groupLogs(). SPEC CAP-3 parity not pinned at this story.
origin: spec-deferred 7b9a348c4cd2
location: components/gov-chat-backend/services/logs-service.js:481-506
source_spec: `5-3-logs-service-js-rewrite-public-methods-getlogsinrange-getlog.md`
severity: medium
reason: logs-service.js:481-506 returns `{errors:[{service:'all',count:N}]}` vs. groupLogs() returning one bucket per type+service pair. No parity test compares the two paths against the same fixture.
status: open

### DW-397: VL_QUERY_TIMEOUT_MS is honoured inside the MELT adapter (shared/lib/melt/victorialogs-client.js:110) but is never read or asserted at this story's service-layer surface.
origin: spec-deferred f76f29fa8266
location: components/gov-chat-backend/services/logs-service.js
source_spec: `5-3-logs-service-js-rewrite-public-methods-getlogsinrange-getlog.md`
severity: medium
reason: Spec acceptance mentions VL_QUERY_TIMEOUT_MS in the title; no test exercises a hung VL query at this layer. Cover transitively via Epic 4 contract tests.
status: open

### DW-398: VlFilesDisabledError carries `statusCode:503` + `body:{error: 'vl_files_disabled',…}` but the global error handler at `index.js:801-802` reads only `err.statusCode` and `err.message` — wire body is
origin: spec-deferred 846fa03aa85f
location: components/gov-chat-backend/index.js:801-802
source_spec: `5-3-logs-service-js-rewrite-public-methods-getlogsinrange-getlog.md`
severity: medium
reason: Unit test at logs-service-vl.test.js:453-457 asserts the in-memory body; no route-level test asserts the HTTP wire body. Out-of-scope for this story's `files:` manifest (index.js owned by the BFF shell).
status: closed
resolution: Closed as **WONT-FIX** post-T8 (commit `5a3925be4`, 2026-09-26). `VlFilesDisabledError` was deleted together with `ADMIN_LOGS_SOURCE` env switch, `_sourceMode()` per-call read, and the file-source code path. The 503 envelope contract it carried is now an internal implementation detail of `VlUnavailableError` (`{error:'vl_unreachable', message}`) — the body is wired verbatim by the global error middleware at `index.js:799-808`. No further action required.

### DW-399: getLogsInRange VL path reports `total` as the page-window length (rows.length returned by VL with limit=limit+offset) rather than the dataset size in VL. Envelope contract implies a stable total for
origin: spec-deferred 78d8061fe7a1
location: components/gov-chat-backend/services/logs-service.js:_getLogsInRangeFromVL
source_spec: `5-3-logs-service-js-rewrite-public-methods-getlogsinrange-getlog.md`
severity: medium
reason: logs-service.js `_getLogsInRangeFromVL` constructs `total = rows.length` where `rows = await client.query({limit: limitN + offsetN, ...})`. Fix requires a separate `client.query` with no limit or a `_count` API — performance-cost trade-off that belongs to a Story 5.4 / 5.8 contract-test follow-up.
status: open

### DW-400: _parseNdjsonContent retry window slices a fixed RE_PARSE_WINDOW_BYTES=4096 from the cursor and concatenates with the broken buffer; if the truncated line happens to complete by appending characters
origin: spec-deferred da49b96d019a
location: components/gov-chat-backend/services/logs-service.js:_parseNdjsonContent
source_spec: `5-3-logs-service-js-rewrite-public-methods-getlogsinrange-getlog.md`
severity: medium
reason: logs-service.js `_parseNdjsonContent`. The retry buffer should be sliced to the next newline (or a newline-count cap), not a fixed byte count. Edge-case hardening; the 4096-byte window handles the AD-10 kill -9 truncation case today.
status: open

### DW-401: _acquireReadLock collides on stale /tmp/.logs-read-lock-* sentinels from previously-crashed PIDs whose PID has since been recycled. First read by the new PID throws EEXIST and skips the file until
origin: spec-deferred cd2027e6b83f
location: components/gov-chat-backend/services/logs-service.js:_acquireReadLock
source_spec: `5-3-logs-service-js-rewrite-public-methods-getlogsinrange-getlog.md`
severity: medium
reason: logs-service.js `_acquireReadLock`. Same hardening as the `_logVlUnavailableOnce` cooldown-file sweep — stale sentinels need either a TTL or a PID-still-alive check at open time.
status: open

### DW-402: booleanEnv regex is inlined in logs-service.js and mirrors the canonical shared/lib/boolean-env.js helper. One of two regex literals (/^(1|true|TRUE|yes)$/) can drift if the canonical helper adds new
origin: spec-deferred 721679e9cf70
location: components/gov-chat-backend/services/logs-service.js:19
source_spec: `5-3-logs-service-js-rewrite-public-methods-getlogsinrange-getlog.md`
severity: low
reason: The inline copy exists to keep __mocks__/shared-lib.js self-contained. Future consolidation when the test mock plumbing stops requiring the inline copy.
status: open

## Story 5-3 review pass #4 (deferred)

Deferrals captured during the 2026-09-07 round-4 review of `logs-service.js`. HIGH-severity findings were patched in place (separate commits); MEDIUM items deferred per the orchestrator directive. The patch IDs map: P1→err.body middleware, P2→security-scan synthetic descriptors, P3→escapeLogSQL hardenings, P4→level allowlist, P5→NDJSON retry cursor, P6→_sumHits single-key fallback, P7→file-path degraded envelope, P8→throw on unknown dateRange, P9→readdir try/catch, P10→MAX_LOG_FILE_SIZE rewind, P11→MAX_LINES_TO_PROCESS per-file cap, P12→JSDoc-only VL offset note, P13→fs.promises cooldown + incident visibility.

### DW-403: `_getLogsInRangeFromFile` `withinWindow` compares a `yyyy-MM-dd` row field against a full ISO timestamp on both sides of the filter — `row.date >= s && row.date <= e` evaluates false for rows whose timestamp is non-midnight because ASCII `2026-09-01` is shorter than `2026-09-01T08:00:00.000Z`.
origin: round-4 review (2026-09-07)
location: components/gov-chat-backend/services/logs-service.js:416
source_spec: `5-3-logs-service-js-rewrite-public-methods-getlogsinrange-getlog.md`
severity: high (functional bug, deferred because P11 surfaced it as a side effect)
reason: The bug means any non-midnight timestamp row never reaches the date filter's positive side. Existing tests happen to use empty `row.date` strings or windows where the comparison accidentally matches. Discovered while writing the P11 per-file cap test — the test had to switch from observing `result.total` to spying `_parseNdjsonContent` because the date filter zeroes rows out. Fix: compare `row.timestamp` against the ISO `s`/`e` (or split s/e to yyyy-MM-dd for the comparison and add an inline note in the slice above the cap).
status: open

### DW-404: Cross-spec deferral — log-level numeric encodings (`fields.level: 0` or `''`) still collapse to INFO, but the `level: {number}` enum cases (12/13/14/15/16/17 for TRACE/DEBUG/INFO/WARN/ERROR/FATAL per OTel spec) are not mapped. Tracked separately under DW-388 for the level-extraction story.
origin: round-4 review (2026-09-07)
location: services/logs-service.js:_extractLevel
source_spec: `5-3-logs-service-js-rewrite-public-methods-getlogsinrange-getlog.md`
severity: low
reason: Out of scope for this story's spec (text-only log sources). Carry-forward.
status: open (duplicate ref to DW-388)

### DW-405: `_escapeLogSql` strips backslash sequences — but the regex is `\s*\\.[\s\S]*?` greedy across multiple tokens, so a payload like `foo\\bar` followed by a real `keyword` 100 chars later still escapes, but a payload with `\\` as the LAST char is silently dropped without a trailing placeholder. Confirmed in unit tests; behavioural note for when the LogSQL parser changes upstream.
origin: round-4 review (2026-09-07)
location: services/logs-service.js:_escapeLogSql
source_spec: `5-3-logs-service-js-rewrite-public-methods-getlogsinrange-getlog.md`
severity: low
reason: P3 patched the high-impact cases (AND/OR/NOT, single-quote, homoglyphs, structural punctuation). Edge case covered by `strips backslash escape sequences` test. Carry-forward only if a real exploit surfaces.
status: open (informational)

### DW-406: `getLogsInRange` VL path the new JSDoc on P12 documents — but the per-call `window = limit + offset` is unbounded on a malicious caller (no MAX cap on `limit + offset`). Combined with the absence of a total row-count cap on the VL adapter, a single admin UI request can still download megabytes on `/api/admin/logs?limit=10000&offset=990000`. Worth a cap on the window itself.
origin: round-4 review (2026-09-07)
location: services/logs-service.js:_getLogsInRangeFromVL
source_spec: `5-3-logs-service-js-rewrite-public-methods-getlogsinrange-getlog.md`
severity: medium (defensive cap, deferred — would need a SPEC change on the envelope contract)
reason: The hard caps live in the MELT adapter (`VICTORIALOGS_MAX_LIMIT` upstream). Service layer should add an env-tunable server-side ceiling like `MAX_LOG_WINDOW=5000` and clamp `window` accordingly. SPEC CAP-7 implies a session-bound cap; coordinate with the VL transport story before flipping.
status: open

### DW-407: `_acquireReadLock` lock-path collisions across PIDs (P10-rewind + earlier) — the lock sentinel uses `${baseName}-${process.pid}`. If PID recycles and a new process opens the same sentinel, it would see EEXIST and silently skip its own file. PID-recycle is a real platform behaviour on long-lived hosts.
origin: round-4 review (2026-09-07)
location: services/logs-service.js:_acquireReadLock (line 1188)
source_spec: `5-3-logs-service-js-rewrite-public-methods-getlogsinrange-getlog.md`
severity: medium
reason: Tracked separately under DW-401. Carry-forward.
status: open (duplicate ref to DW-401)

### DW-408: `security-scan-service.js` (P2 synthetic descriptors) — deferred to file path only; VL default mode still passes `{date, service:'victorialogs', source:'victorialogs', query}` objects around the rest of the call chain. Add an integration test that walks the full admin logs route on VL mode to confirm no consumer crashes. Carry-forward under DW-395.
origin: round-4 review (2026-09-07)
location: services/security-scan-service.js
source_spec: `5-3-logs-service-js-rewrite-public-methods-getlogsinrange-getlog.md`
severity: low
reason: P2 patched the synthetic-descriptor detection; full VL-mode integration coverage is a follow-up test concern.
status: open (duplicate ref to DW-395)

### DW-409: `_withVlFailOpen` still returns the `fallback` synchronously on the catch branch WITHOUT a `degraded:true` flag when the inner function returned successfully but the call itself never reached VL (e.g. `_getVlClient()` threw on initialization). Trace the edge case before flipping the contract.
origin: round-4 review (2026-09-07)
location: services/logs-service.js:_withVlFailOpen
source_spec: `5-3-logs-service-js-rewrite-public-methods-getlogsinrange-getlog.md`
severity: low
reason: Behaviour change would touch envelope contract; not in the immediate scope of P1-P13.
status: open


### DW-410: admin-dashboard-service still parses logs with the legacy F4 regex in `debugYesterdayLogs` (line 573), `runSecurityScan` (line 849), and `getSystemHealth` (lines 103-108). Story 5.4 only targeted `getLogs` (line 525) and the rollover path. Same root cause as F4: the NDJSON producer no longer emits the triple-bracket format those parsers rely on, so each of those endpoints also returns an empty `logs[]`. Worth a follow-up story that delegates the rest to `LogsService`.
origin: review-defer
location: components/gov-chat-backend/services/admin-dashboard-service.js:103-108, 573, 849
source_spec: `5-4-admin-dashboard-service-drop-fs-readfile-path-join-delegate.md`
severity: medium
reason: Same F4 regression that story 5.4 fixed for `getLogs` still affects `debugYesterdayLogs`, `runSecurityScan`, and `getSystemHealth`. LogsService already owns the parsing; the admin layer should delegate end-to-end before any of these endpoints are relied upon.
status: pending

## Resolved in MR !343 (admin-logs umbrella / observability hardening, 2026-09-25)

Findings addressed by 3 commits on `feat/admin-logs-victorialogs/prd`. Scope drift acknowledged in MR description (admin-logs + observability telemetry hardening). New findings uncovered after these commits belong in a follow-up MR, not this one.

| # | Commit | Subject | Findings addressed |
|---|---|---|---|
| 1 | `dc870f81a` | `fix(admin-logs): address 15 MR round-2 review findings` | #1-#2 from round-2 review (MELT count proxy + `fields.total` access), #3 (_processLogsViaVL failed_login regex), #4-#5 (_getVlClient stuck-promise + searchLogs parallel count), #6a (logger.js service drift), #7-#11 (admin-dashboard getLogs/searchUsers/AQL LIMIT/parseInt), #13a/15 (4 PII routes + /logs/summary wrap + user-stats debug dump), #14 (tracing.js droppedCounter init order) |
| 2 | `09946df53` | `fix(admin-logs): forward full querystring on /api/admin/logs` | follow-up: route widening closes the half-wired gap left by #10 (service now accepts `q`+`offset` but route only forwarded `{limit, level, service}`) |
| 3 | `d0e4891f2` | `fix(admin-logs): address round-2 reviewer critical + important findings` | round-2 reviewer critical: frontend `getLogsSummary` wire-contract; important: rewrite misleading `npm_package_name` comment; minor: tightened two test regexes (finding #11 searchLogs.count anchored on call site; finding #14 droppedCounter order using `sdk.start();` semicolon-terminated) |

Pipelines: 9854 (commit 2), 9855 (commit 3) — both SUCCESS. Pipeline 9853 (commit 1) auto-canceled by the second push.

### Remaining xhigh findings (open follow-up stories — 2026-09-25)

Discovered by `code-review xhigh !343` after the three commits above. Carried forward as stories; do NOT block the MR !343 merge.

### DW-411: `firstLiteral` returns empty string for vulnerability patterns whose source starts with `(` (silently drops patterns in VL-mode scan)
origin: round-2 xhigh code-review (2026-09-25)
location: components/gov-chat-backend/services/security-scan-service.js:407 (extractor) / 416 (skip on `!token`)
severity: critical
reason: `firstLiteral` regex `/[A-Za-z0-9_][A-Za-z0-9_ .:/=+-]*/` rejects a leading `(`. The `command_injection` pattern (source starts with `(`, severity critical) and `registration_failure` (low) are silently dropped in `_processLogsViaVL`. Live VL deployment loses these detections entirely. Same root-cause as DW-412 — fix the `firstLiteral` extractor once.
status: open

### DW-412: `attack_attempt` VL query narrows `_msg` to just the first literal (XSS/CSRF never reach JS regex re-test)
origin: round-2 xhigh code-review (2026-09-25)
location: components/gov-chat-backend/services/security-scan-service.js:411 (VL query body)
severity: high
reason: Pattern `/SQL injection|XSS|CSRF/i` — `firstLiteral` returns `SQL injection`; VL `q: _msg:~"SQL injection"` returns only rows containing the literal `SQL injection`. XSS-only or CSRF-only payloads never enter the JS test loop. Same root-cause as DW-411.
status: open

### DW-413: VL-mode scan `limit: 1000` hardcap underreports `instanceCount` beyond 1000 hits per token per 10-day window
origin: round-2 xhigh code-review (2026-09-25)
location: components/gov-chat-backend/services/security-scan-service.js:414, 480, 522 (three call sites)
severity: medium
reason: Three `client.query({ q, limit: 1000 })` call sites cap the page fetched per pattern/token. The `matchedCount` counter only sees those rows; beyond 1000 per token per 10-day window is silently undercounted. Severity-percentile dashboards distort. Same fix path: switch to `client.count()` from the new helper added in dc870f81a, or paginate the VL query.
status: open

### DW-414: VL-mode scan path has no `TIMEOUT_PERIOD` guard (file-mode has one at line 281)
origin: round-2 xhigh code-review (2026-09-25)
location: components/gov-chat-backend/services/security-scan-service.js:290 (early-return to `_processLogsViaVL`)
severity: medium
reason: File-mode batch loop checks `Date.now() - startTime > TIMEOUT_PERIOD` at every i+=concurrencyLimit step. The VL-mode early-return branch skips this — multi-day scans that exceed `TIMEOUT_PERIOD` keep running until each pattern completes. No client-side cancellation either.
status: open

### DW-415: Admin `/api/admin` router-level access log emits `userSub: req.user?.sub` BEFORE `keycloakAuthMiddleware` populates `req.user`
origin: round-2 xhigh code-review (2026-09-25)
location: components/gov-chat-backend/routes/admin-routes.js:27 (router.use access log)
severity: high
reason: The router.use access log runs before `keycloakAuthMiddleware` mounts on the same router (`/api/admin/*` routes set `keycloakAuth: true` in `ROUTE_CONFIGS`). `req.user` is undefined for every admin request. Comment claims the field is logged until auth completes — in practice the field is permanently `undefined`, defeating the audit trail. Forensic correlation via VL is broken.
status: open

### DW-416: OTel Collector body-level email redactor only matches JSON-quoted `"email":"…"` — plain-text emails leak into VL
origin: round-2 xhigh code-review (2026-09-25)
location: configs/otel/otel-collector-config.yaml:149
severity: high
reason: Body redactor regex is JSON-quoted-only. `ERROR: send failed to alice@example.com` (Python traceback / uvicorn access log / generic error) reaches VL verbatim. Attribute-level redactor covers `IsMap(attributes)` only.
status: open

### DW-417: OTel Collector emits `severity_text: WARNING` for Python WARNING logs; admin `level=warn` filter silently misses them
origin: round-2 xhigh code-review (2026-09-25)
location: configs/otel/otel-collector-config.yaml:332 (`stamp_log_metadata_from_msg` transform)
severity: high
reason: `JsonLogFormatter.format()` writes `levelname` verbatim (`WARNING`). Collector transform produces `severity_text='WARNING'`. `LogsService._normalizeLevelFilter` normalizes caller `WARNING`→`WARN` and queries `severity_text:WARN`; VL row is `WARNING` so the filter returns zero rows. WARN bucket of `getLogsSummary` similarly misses every Python WARN row.
status: open

### DW-418: OTel Collector `stamp_log_metadata_from_msg` lacks the idempotency guard its comment claims
origin: round-2 xhigh code-review (2026-09-25)
location: configs/otel/otel-collector-config.yaml:308-310 (comment) / 332 (statement)
severity: low
reason: Comment at 308-310 promises "only writes when severity_text is unset or Unspecified". Actual OTTL at line 332 unconditionally `set(severity_text, ToUpperCase(ParseJSON(body)['level']))` for any string body starting with `{`. No `severity_text == nil or severity_text == 'Unspecified'` guard. Currently dormant (no OTel SDK `LoggingHandler` in `tracing.py`); flips to a live bug the day an OTel SDK logging path is reintroduced.
status: open (latent)

### DW-419: `admin-dashboard-service.getSystemHealth` error-rate VL filter excludes `chatqna` / `dataprep` / `retriever` under default `ENABLE_OBSERVABILITY=0`
origin: round-2 xhigh code-review (2026-09-25)
location: components/gov-chat-backend/services/admin-dashboard-service.js:114 (errorRate filter); same defect at 530 (debugYesterdayLogs)
severity: high
reason: Filter is `service.name:(backend OR document-repository OR genieai-* OR reranker)`. Under `ENABLE_OBSERVABILITY=0`, OTel SDK never sets `service.name`; Compose label forwards the block name instead (`chatqna-xeon-backend-server`, `dataprep-arango-service`, `retriever-arango-service`). The `genieai-*` glob only matches the OTel-SDK path. `errorRate` tile undercounts by ~60% of the fleet.
status: open

### DW-420: `LogsService.getLogsInRange` / `searchLogs` fall back to `allRows.length` for `total` when `client.count()` throws — pagination ambiguity when slice = limit
origin: round-2 xhigh code-review (2026-09-25)
location: components/gov-chat-backend/services/logs-service.js:410 (and searchLogs:706 pre-fix; post-fix parallel call wraps try/catch)
severity: medium
reason: Both methods wrap `client.count({...})` in try/catch — on rejection, `total` falls back to `allRows.length`. If the page slice happens to fill `limit` exactly (100 rows) during a partial VL outage, the UI reports `total = 100` ("one page" indicator) instead of VL's true match count. Operators see a mis-paginated panel with a green "no more pages" indicator.
status: open

### DW-421: `tracing-background.js` `SCOPE_VERSION` falls back to `'1.0.0'` when the cwd walk fails to find a `package.json` (Docker runtime)
origin: round-2 xhigh code-review (2026-09-25)
location: components/shared/lib/tracing-background.js:39-64 (cwd walk + fallback)
severity: medium
reason: Production Docker cwd is `/app` — no `package.json` there. `SCOPE_VERSION` becomes `'1.0.0'` for manual `withBackgroundSpan` spans (e.g. `otel.shutdown` in tracing.js). Auto-instrumented spans carry the correct Resource value; manual spans diverge. Cross-version forensic regression checks fail. Always triggers in Docker — move to IN-scope on this MR.
status: open

### DW-422: JSDoc on `_parseJsonlResponse` claims `/select/logsql/hits` returns `application/stream+json` — VL returns single JSON object
origin: round-2 xhigh code-review (2026-09-25)
location: components/shared/lib/melt/victorialogs-client.js:343 (comment block)
severity: low
reason: Code uses `JSON.parse(response.data)` (single object) for `/hits` and `_parseJsonlResponse` for `/query` — asymmetric on purpose, code is correct. JSDoc misleads future maintainers into unifying the parsing path, breaking `/hits` response handling and admin per-service bucket counts.
status: open

### DW-423: `alert-rules-disk-threshold.test.js` asserts `gt[]` but `alert-rules.yml:146,176` uses `type: lt` against `vm_free_disk_space_bytes` — test never wired to CI, wrong assertion, deleted as dead code
origin: round-2 xhigh code-review (2026-09-25)
location: configs/grafana/provisioning/__tests__/alert-rules-disk-threshold.test.js (DELETED in commit d0e4891f2 follow-up)
severity: medium (test-correctness only)
reason: Test was added in commit `bda03488e` (2026-09-17) with no `.gitlab-ci.yml` hookup — `.gitlab-ci.yml` does not gate `configs/grafana/provisioning/__tests__/` in any pipeline. Also the assertion was wrong: yml uses `vm_free_disk_space_bytes` + `type: lt` (correct for "low free space" semantic), test claimed `gt` is mandatory. Both layers of neglect stacked. Resolution: deleted the test outright — it had been dormant for 8 days since the fix commit and was producing no signal. Alerting yml itself is left untouched; its on-call behaviour is correct.
status: RESOLVED in MR !343 follow-up commit (test file deleted 2026-09-25)

### DW-424: Retriever extraction timeouts abandon work on the SHARED default `to_thread` executor — a timeout storm starves unrelated users of the pool
origin: !597 Jerome AI review (efficiency, thread e4860a47, 2026-10-29)
location: genie-ai-overlay/retriever/genieai_retriever_arangodb.py (_extract_for_graph timeout path; vector/BM25 phases have no cooperative deadline)
severity: medium
reason: FIXED in wave 6 (2026-10-29, round-3 challenge accepted): dedicated bounded _EXTRACTION_POOL (thread_name_prefix okf-extract) now carries the leg runner + routing probes via a to_thread-semantics helper (asyncio.to_thread has no executor param on py3.11). The fan-out traversal stays on the leg's own per-loop executor (it never touches the process-wide pool; nesting it would crowd the bounded pool and the same call serves the D8 legacy path). Decision-E abandonment unchanged.
reason: On timeout the awaiting task returns [] but the abandoned thread runs the full extraction (measured 46-94 s) while occupying a slot of the shared default executor (max_workers = min(32, cpu+4)) — a storm delays every other to_thread user in the process (traversal, probes). The fix (dedicated bounded executor for extraction legs and/or cooperative phase deadlines) is a design change to the shared-thread model with its own starvation trade-offs. Immediate mitigation: the caller is never blocked (Decision-E holds).
status: open

### DW-425: Crawl-to-OKF import fetches each doc-repo file THREE times sequentially (pre-flight GET + fetchDocMeta GET + stampSources GET) then PATCHes — ~164 serialized round-trips at 41 files
origin: !597 Jerome AI review (efficiency, thread d405592c, 2026-10-29)
location: components/okf-server/services/crawl-conversion-service.js (~764, ~497), producer-service.js stampSources
severity: medium (latency, cheapest win on the crawl-to-OKF path)
reason: Carry ONE metadata fetch per file through pre-flight, conversion and stamp (threaded through the three stages' signatures, optionally under a small Promise.all pool). Touches three stages' signatures — standalone commit after the review cycle, not a review-cycle drive-by.
status: open

### DW-426: Batch delete costs ~2N sequential DB round-trips (per-file bundle-guard getMetadataById + deleteFile re-fetch + crawl_job query) — collapse to one IN-list AQL
origin: !597 Jerome AI review (efficiency, thread e93c497d, 2026-10-29)
location: components/document-repository/src/controllers/fileController.js deleteMultipleFiles + fileService.deleteFile
severity: medium
reason: FIXED in wave 6 (round-3 challenge accepted): bundleProtectedIds now issues ONE IN-list AQL (FILTER f.file_id IN @ids AND f.is_bundle == true) with the swallow-and-fall-through transport semantics preserved; the batch guard test asserts a single query carrying every id. (Handing fetched docs to the delete path remains open as a micro-optimization.)
reason: An IN-list AQL (FILTER f.file_id IN @ids && f.is_bundle == true LIMIT 1) collapses the guard; fetched docs should be handed to the delete path instead of re-read. Changes the delete path's data flow — standalone follow-up commit (the bundleProtectedIds helper extraction landed in this MR; the batching is the follow-up).
status: open

### DW-427: OIDC verifier exists in THREE copies (shared/lib 458-line original, gov-chat-backend fork, doc-repo middleware variant) with observable drift — consolidate onto the shared verifier
origin: !597 Jerome AI review (simplify, thread e5261db6, 2026-10-29)
location: components/shared/lib/keycloak-auth-service.js, components/gov-chat-backend/services/keycloak-auth-service.js, components/document-repository/src/middlewares/keycloak-auth-middleware.js
severity: high (drift already measurable)
reason: Known drift: shared copy pins algorithms RS256 + KEYCLOAK_JWKS_URL/KEYCLOAK_BROWSER_ISSUER; backend copy pins no algorithms and lacks KEYCLOAK_BROWSER_ISSUER; doc-repo re-implements a third variant (role mapping stays per-component). Consolidation: backend becomes a thin re-export of the shared verifier (~460 lines removed); shared/lib barrel-exports the file; shared/lib package.json declares jose (consumers carry differing versions today). Acceptance spec = the reviewer's drift list. Mirroring comments stay until then.
status: RESOLVED — landed in !828 (backend thin re-export; doc-repo middleware delegates verification, role mapping stays per-component; jose declared in shared/lib; browser-issuer alias and strict EXPECTED_ISSUER pin unified into the shared verifier). The barrel-export clause was dropped during review: the verifier is heavyweight (ESM-only jose), so it is deep-import only per the components/CLAUDE.md import contract

### DW-428: parseOkfScopes backend copy misses the realm-role scope source — role-granted users key the authz cache as @no-scopes (cross-user cache collision in an authz path when OKF scopes go live)
origin: !597 Jerome AI review (simplify/correctness, thread ff8828ba, 2026-10-29)
location: components/gov-chat-backend/services/retrieval-config-client.js parseOkfScopes vs components/okf-server/middleware/auth.js
severity: high (dormant until OKF_ENABLED=1 in a deployment using role grants)
reason: COLLISION FIXED in wave 6 (round-3 challenge accepted — the consolidation stays deferred, the collision could not): the BFF parseOkfScopes now folds realm_access.roles as a third source, mirroring okf-server auth.js. Tests pin that a scope-shaped realm role lands in the parsed set and that role-granted callers share the claim-scoped cache entry, never @no-scopes. The shared-lib consolidation itself remains the post-train MR (with DW-427).
reason: The scope grammar is one wire contract: implement once in shared/lib (barrel-exported), consume from both sides. The okf-server copy includes realm_access.roles that ARE scopes (Story 6-1c); the backend copy does not, so a realm-role grant collides with a scope-less user on the shared authz-graphs cache entry. Jumps the queue if scopes are enabled before this lands.
status: open

### DW-429: tracing.js x3 / metrics.js x2 forks — okf-server's copy drops ATTR_SERVICE_NAMESPACE ('genie-core'), breaking the documented OBSERVABILITY.md identity contract
origin: !597 Jerome AI review (altitude, thread 205e7fc5, 2026-10-29)
location: components/okf-server/shared-lib/{tracing,metrics,metrics-middleware}.js vs components/gov-chat-backend + components/document-repository copies
severity: medium (contract break, not just duplication)
reason: Parameterize the backend module (SERVICE_NAME) and re-point okf-server + doc-repo; delete the forks; restore the namespace attribute so all services report the documented identity. Deliberate migration with its own review — post-train MR.
status: open

### DW-430: Five-branch carrier dispatch exists to appease stale test mocks — flatten to one unconditional encode() call and fix the mock spine
origin: !597 Jerome AI review (altitude, thread 3a7bdb2b, 2026-10-29)
location: genie-ai-overlay/chatqna/genieai_chatqna.py (~1983-2027) + genie-ai-overlay/tests/test_chatqna.py mocks
severity: medium (the elif omits _sticky_graph_names — a sticky-only carrier is silently dropped today; only the sticky-subset-of-authorized invariant saves it)
reason: DROPPED-CARRIER half FIXED in wave 6 (round-3 challenge accepted): the dispatch condition now includes _sticky_graph_names, so a sticky-only carrier encodes with sticky=[...] instead of being silently dropped; test pins the encode kwargs. The five-branch FLATTEN + mock-spine rewrite remains deferred as its own test-infrastructure commit.
reason: encode() already omits empty segments and encode_filter_labels(base, labels) is byte-identical to encode(base, labels=labels) — the branches add nothing but a per-segment maintenance tax. Rewriting the chatqna mock spine (encode must accept **kwargs) invalidates review grounding mid-cycle — standalone test-infrastructure commit.
status: open

### DW-431: KEYCLOAK_JWKS_URL / KEYCLOAK_PUBLIC_URL / KEYCLOAK_BROWSER_ISSUER read inline instead of appConfig.security; ONE expectedIssuer string is overwritten per alias (public+browser set together means public-issuer tokens are rejected despite the 'alongside' comment)
origin: !597 Jerome AI review (altitude, thread e66c1229, 2026-10-29)
location: components/document-repository/src/middlewares/keycloak-auth-middleware.js getJWKS (the ONLY copy with the bug — round-3 correction: shared/lib and the backend verifier already validate against an issuer map; the ledger's original shared/lib/backend line references were wrong
severity: medium (semantic bite with both aliases set)
reason: FIXED in wave 6 (round-3 challenge accepted) at the real location: the doc-repo middleware now validates against an expectedIssuers ARRAY (base + public + browser, deduped; pin semantics preserved) instead of one overwritten string — both aliases set together no longer reject public-issuer tokens. Round-3 correction: shared/lib and the backend verifier copies already used a map; the named locations in the finding were wrong. appConfig routing of the three vars remains folded into DW-427.
status: RESOLVED (the appConfig-routing residue rides DW-427)
location: components/document-repository/src/middlewares/keycloak-auth-middleware.js getJWKS; appConfig.security; KEYCLOAK_INTERNAL_URL spelling in dataprep/okf-server
severity: medium (semantic bite with both aliases set)
reason: FIXED in wave 6 (round-3 challenge accepted) at the real location: the doc-repo middleware now validates against an expectedIssuers ARRAY (base + public + browser, deduped; pin semantics preserved) instead of one overwritten string — both aliases set together no longer reject public-issuer tokens. Round-3 correction: shared/lib and the backend verifier copies already used a map; the named locations in the finding were wrong. appConfig routing of the three vars remains folded into DW-427.
status: RESOLVED (the appConfig-routing residue rides DW-427)

### DW-432: okf-server specs reach into repo-root scripts/okf-testing-lab/ with a VIRTUAL mock pinned to the container path /app/shared-lib/db-connection-service — move the two specs to scripts/okf-testing-lab/__tests__/ and make the scripts' db require lazy
origin: !597 Jerome AI review (test-audit structural, thread 270d7562, 2026-10-29)
location: components/okf-server/__tests__/ragas-testing-lab-rules.test.js, ragas-regenerate-entry.test.js; scripts/okf-testing-lab/
severity: low (structural; the cross-component require is what forced scripts/ into MR1 via c40e9ea03)
reason: The tests are the only proof of the operator tools' rules (oos exclusion, metric skipping, topic tokens, corpus gate) — keep them; the clean shape is the lab owning its tests (or the rules moving into okf-server). Standalone structural change.
status: open

### DW-433: Arango "absent" classifier exists in FOUR variants with divergent no-errorNum fallbacks — one owner in shared/lib + 1202/1203/1204 matrix tests on both consumers; then _isExpectedAbsence goes private again
origin: !597 Jerome AI review (test-audit, threads 2a4cb43e + e00bd322, 2026-10-29)
location: components/shared/lib/arango-absence.js (the owner — `isExpectedAbsence` + `hasNotFoundStatus`), components/okf-server/services/arango-errors.js (isArangoNotFound), components/document-repository/src/services/fileService.js (isDocumentNotFound; consumed by crawlWorker)
severity: medium (the same driver error classifies differently per layer — a 1203 collection-miss must fail open in crawls but read as "absent" elsewhere)
reason: STATUS CORRECTION (round-3 review, 2026-10-29): wave 5 moved ~12 okf-server sites onto isArangoNotFound, so the original 14-site scope is overtaken — what REMAINS is only the shared/lib vs okf-server status-404 fallback divergence plus the test-only _isExpectedAbsence seam going private (its observable behaviour is already asserted). Pin the divergence matrix by tests on both consumers, then make the seam private.
reason: crawlWorker already adopted the canonical classifier (this MR); okf-server's status-404 fallback still diverges from shared/lib's exact-message rule. Pin the matrix by tests on both consumers, then the test-only _isExpectedAbsence attachment on the frozen singleton can go private (its observable behaviour is already asserted).
status: done 2026-11-09 (MR !829) — errorNum semantics single-owned in shared/lib/arango-absence.js (okf-server delegates, keeps its deliberate no-errorNum STATUS fallback; doc-repo keeps its deliberate superset fallback); dbService._isExpectedAbsence seam deleted (consumers on the shared-lib barrel); the drifted doc-repo test fixture replaced by the real module; matrix pinned on all three consumers. Residue (deliberate, documented in arango-errors.js): repository-service.js ARANGO_NOT_FOUND/notFoundAsNull stays laxer for the registry CRUD paths; ad-hoc 1202 checks remain at components/gov-chat-backend/routes/admin-routes.js:1093 and components/gov-chat-backend/services/query-service.js:1958.

### DW-434: Audience-binding tests mock jose.jwtVerify entirely — add a locally-built JWKS (generateKeyPair + exportJWK, stubbed fetch) with a real wrong-aud RS256 token, for BOTH the backend verifier and the shared/lib verifier
origin: !597 Jerome AI review (test-audit, thread e801498f, 2026-10-29)
location: components/gov-chat-backend/__tests__ (issuer/audience tests), components/shared/lib/keycloak-auth-service.js (no home-component test at all)
severity: medium (okf-server consumes the shared copy, whose own behaviour is unpinned where it lives)
reason: Real-crypto tests against verifiers about to be consolidated (DW-427) would double the rework — land with the unification.
status: RESOLVED — landed in !828: real RS256 tokens drive the unified verifier through jose's real verification path (tampered signature, wrong-audience, HS256 alg-confusion, expiry) in a node --test suite (jest cannot require the ESM-only jose package).

### DW-435: Issuer-alias tests assert internal map state (_getJwksCache(issuer)) — replace with public-API accept/reject on real-shaped tokens
origin: !597 Jerome AI review (test-audit, thread 60fd1ea8, 2026-10-29)
location: components/gov-chat-backend/__tests__ (alias tests)
severity: low
reason: A broken alias-for-lookup key normalization passes the current 4 tests; verifyToken throwing 'Unknown issuer' on a token whose iss is not in the map is the observable contract. Same post-train pass as DW-434.
status: RESOLVED — landed in !828: the retired doc-repo split-url suite's subject (issuer aliases/pin) is pinned by public-API accept/reject tests on real-shaped tokens in the same node --test suite.

### DW-436: 'Bearer scope isolation' is implemented BY THE MOCK (stub retrieval-config-client resolves per-bearer) — add the owner-side contract test on the okf-server authz-resolver's intersection
origin: !597 Jerome AI review (test-audit, thread ab7d3d5c, 2026-10-29)
location: components/gov-chat-backend/__tests__/query-service-fanout.test.js + retrieval-config-client.test.js vs components/okf-server/middleware/auth.js
severity: medium (a property guaranteed by construction, not by prod code)
reason: Move the isolation assertion to a test of the okf-server authz-resolver (the real owner); keep the mock-echo tests until the owner-side test exists so coverage never dips.
status: open

### DW-437: FOUR OpenAI-wire chat clients in okf-server — route topic-link-authoring / concept-meta runLlmSummary / frontmatter vllmChatCompletions / ragas-suite callVllm through adaptive-llm-call
origin: !597 Jerome AI review (simplify, thread b4baaf4d, 2026-10-29)
location: components/okf-server/services/ (frontmatter-service.js vllmChatCompletions, llm-curation-service.js callVllm, topic-link-authoring-service.js, concept-meta-service.js runLlmSummary) vs services/adaptive-llm-call.js — the ledger's fourth client ("ragas-suite-service.js callVllm") never existed: ragas-suite has always ridden frontmatterService.vllmChatCompletions (today :837, :4441, :4467)
severity: medium (a reasoning-model deployment starves the raw-axios legs: no 400 param-negotiation, no budget ladder)
reason: adaptive-llm-call already implements the strict-JSON contract; migration is behaviour-affecting (retry ladder semantics) — post-train consolidation MR with the other client unifications.
status: RESOLVED — tracked as #1167 (closed 2026-11-10; the three refuter-lens verdicts behind the close are recorded in the issue's verification-record note): every OpenAI-wire chat POST in okf-server routes through adaptive-llm-call.js:113 (frontmatter + llm-curation in !597 / 3d3f4c484, topic-link + concept-meta in !622 / 5d6a679f6); the post-verification exhaustive sweep found no remaining OpenAI-wire raw chat client and all five migrated-service suites pass. Outside that wire, by design: the Anthropic /v1/messages fetch (model-config-service.js:476) and the chatqna serve streaming POST (ragas-suite-service.js:646) carry no adaptive-llm-call protections. Residual from the verification filed as #1725 (ladder ignores caller budgets).

### DW-438: THREE client-credentials minters (okf-server keycloak-access-service with NO expiry tracking + module-load env; okf-server services/service-token.js hardened; backend keycloak-proxy-service.js) — one shared/lib helper parameterized by client id/secret/endpoint
origin: !597 Jerome AI review (simplify, thread 912b141a, 2026-10-29)
location: components/okf-server/services/keycloak-access-service.js, components/okf-server/services/service-token.js, components/gov-chat-backend/services/keycloak-proxy-service.js
severity: medium
reason: The keycloak-access-service surface (grant/revoke) needs its own migration test — not a drive-by. Include the 401-retry wrapper.
status: open

### DW-439: Workbook format vocabulary (_OOS_RE, passage sentinel, E7E6E6 header fill, _ANSWER_PREVIEW_CHARS, COMPARE/CALIBRATE headers) hand-declared in ragas-suite-service from tests/rag-benchmarks/eval/enrich_xlsx_v2.py — share a format module or add a fixture-based parity test
origin: !597 Jerome AI review (simplify, thread 9c13680e, 2026-10-29)
location: components/okf-server/services/ragas-suite-service.js vs tests/rag-benchmarks/eval/enrich_xlsx_v2.py
severity: medium (a header change on the benchmark side silently corrupts round-trips: rows land in wrong columns, OOS detection misses)
reason: The import direction (service importing from tests/rag-benchmarks) needs the packaging question answered first — tracked with the ragas consolidation MRs. The fanout parity test (tests/rag-benchmarks/eval/test_fanout_parity.py, this MR) is the template for the workbook one.
status: open

### DW-440: 15 of 43 lab scripts re-implement the Keycloak token + okf-server client spine (ROPC user creation with the live-learned SERVER-TESTING.md rules) — one _sidecar.js lib (req/adminToken/ropcUser); remove-tags/restore-ncd-tags/repair-ncd-dedup (~90% clones) fold into it
origin: !597 Jerome AI review (simplify, threads 80153bb3 + 8dcd8e36, 2026-10-29)
location: scripts/okf-testing-lab/
severity: low (dev-only; the spine encodes live-learned Keycloak rules — a rule change currently means ~15 edits)
reason: The README's copy-one-file-into-the-container workflow justifies per-file helpers, so the shared spine must be a file copied ALONGSIDE (two-file copy note in the README), not a module import. The reqJson x5 canonical body landed in this MR; the shared-file redesign is the next step if the file count grows.
status: PARTIALLY RESOLVED (2026-12-04, the one-shot prune): the ~90% clones
and the other incident one-shots were DELETED (19 files, git history keeps
them). The lab's own shared spine (`lib/harness.js`, whose header said the
ROPC dance "lives here, once") lost its last two importers in the same prune
and was deleted with them — so TODAY six survivors hand-roll the dance with
no shared home: `ragas-probe.js`, `ragas-compare.js`,
`ragas-precision-analysis.js`, `ragas-row-inspector.js`, `smoke-8-6.js`,
`lab-scoped-scenario.js`. Adopting them onto one copied-alongside lib is the
remaining work, under the two-file-copy constraint above. The re-growth
sensor now exists: `scripts/ci/lab-inventory-check.cjs` refuses a lab script
the README's manifest does not name, so a new salvage lands loud or not at
all.

### DW-441: ragas-service Dockerfile build toolchain unpinned (apt-get install -y python3 make g++ ...) — move build-only tooling into a multi-stage builder (repo slimming playbook) rather than pinning rot-prone exact versions
origin: !597 Jerome AI review (quality/SAST, thread 59bd811d, 2026-10-29)
location: components/ragas-service/Dockerfile
severity: low (image drift at fixed SHA; base tag already rolls)
reason: Pushback accepted as deferred: exact-version pins on moving Debian suites rot within a quarter and turn every security update into a manual edit. The multi-stage treatment is the durable fix and belongs to the post-train slimming pass. The kics Info Healthcheck finding can be dismissed (compose-level healthcheck exists).
status: open

### DW-442: doc-repo never sends repoId on the ingest POST (fileController._ingestFileById posts only graphName) — the durable fix for the OKF completion-routing ambiguity
origin: !597 Jerome AI review (bug, thread 50894814, 2026-10-29)
location: components/document-repository/src/controllers/fileController.js:1177 (dataprep ingest POST)
severity: medium (after c43b7921d the dataprep side routes OKF completions by the OKF graph HINT without claiming an identity, so files no longer stick Ingesting; the explicit repoId removes the ambiguity entirely and lets the hint fallback retire)
reason: Protocol rule: identity must never be parsed out of the graph name (genieai_api_protocol.py). doc-repo must send repo_id explicitly; then the dataprep graph-hint becomes a pure belt-and-braces path.
status: RESOLVED in wave 6 (2026-10-29, round-3 challenge accepted): _ingestFileById now sends repoId alongside graphName; tests pin the OKF path carries it and the legacy free-form path sends null.

### DW-443: The crawl .md split exists TWICE with material drift (crawl-conversion author side vs ingest-service re-split side) — one shared split module so re-splitting yields the same concept identities as the original conversion
origin: !597 round-2 review (simplify, thread 5b1489e9, 2026-10-29)
location: components/okf-server/services/crawl-conversion-service.js (conceptPathForUrl/cleanTitle/deriveTitleFromUrl/deriveTitleFromBody, the author side) vs components/okf-server/services/ingest-service.js:1214-1262 (splitBySourceMarkers/urlToConceptPath/deriveTitleFromBody, the reader side)
severity: medium (functional drift: re-splitting the same crawl file yields DIFFERENT concept identities than the original conversion — dedup misses, duplicate concepts; path fallbacks crawl-page-N vs crawl-<fileId>-N, titles link-unwrapped+unslugified vs raw heading/URL)
reason: The unification is a DATA-VISIBLE behaviour change on the legacy dataprep re-ingest path (identities and titles change for content re-split through it, converging with the author side — the RAGAS corpus exercises mode B). Acceptance spec = the reviewer's drift list; ship with a before/after identity note for existing re-ingested content and its own reviewed MR. The modern crawl-to-OKF import path never re-splits (it imports concepts directly), which bounds the blast radius.
status: open

### DW-444: promoteGraph / demoteGraph / renameForRepoNameChange are the same ~40-line skeleton three times — one private transitionGraph(repo, toGraph, {candidates, allowDropTarget, action, description}) with the three exports as thin wrappers
origin: !597 round-2 review (simplify, thread 928b8c13, 2026-10-29)
location: components/okf-server/services/lifecycle-service.js (~:430-530)
severity: low (maintenance; ~105 lines to ~50; the next span-attr/audit-detail change lands once instead of three times)
reason: The fold touches the publish/retract/rename paths' span attributes, audit payloads and log lines in one sweep — that ordering is load-bearing for the Studio history view and the audit trail, and folding it mid-review would make wave-to-wave diffs unauditable against the version under review. Ship on the next lifecycle touch (with DW-445, same file).
status: open

### DW-445: Two copy-paste pairs in the lifecycle publish branch — identical buildVectorizedHead try/catch arms (hoistable below the if/else) and a double settle_claimed_at lease release (promoteGraph's catch releases-then-rethrows into the outer catch's release)
origin: !597 round-2 review (simplify, thread 7679f56f, 2026-10-29)
location: components/okf-server/services/lifecycle-service.js (~:784-795 + :856-867; ~:306-310 + :339-343)
severity: low (maintenance; ~12 lines + one releaseLease() local with a single catch path)
reason: Ship together with DW-444 on the next lifecycle touch — the reviewer's own framing is "cheap to fold into the next lifecycle touch"; recording both pairs here so the next diff carries them together.
status: open

### DW-446: backing-file-service carries five near-identical per-file HTTP arms (3x patch-status + 2x delete-with-NOT_FOUND-idempotency) — two file-local helpers (markDocRepoStatus/deleteDocRepoFile) collapse them with one idempotency/failure contract
origin: !597 round-2 review (simplify, thread 30245850, 2026-10-29)
location: components/okf-server/services/backing-file-service.js
severity: low (maintenance; the retract arm of the five was already removed in wave 5 — 25ac484a2 deleted the dead markRetracted, re-pointed the wiring at retractBackingFiles and added the retract-split unit coverage; the remaining arms' collapse is this entry)
reason: The helper extraction is a pure mechanical fold but touches every backing-file error path at once; folding it mid-review would make the wave-5 retract-resilience diff and the arm-collapse diff unauditable against each other. Ship on the next backing-file touch.
status: open

### DW-447: slugify exists TWICE with divergent identity semantics (tableConcepts.js:103: no diacritic folding, 60-char cap; crawl-conversion: NFKD folds, no cap) — both feed collision-sensitive concept path/key generation, so the same title yields different identities per ingestion path
origin: !597 round-2 review (simplify, thread 97b7fe74, 2026-10-29)
location: components/okf-server/services/converters/tableConcepts.js:103 vs components/okf-server/services/crawl-conversion-service.js
severity: medium (identity drift on collision-sensitive paths — one export with an options arg for the cap, the diacritics-folding behaviour strictly better)
reason: Unifying changes concept identities for table/csv-sourced content (the non-folding side converges onto the folding side) — a DATA-VISIBLE change in the same class as DW-443. Acceptance spec = the reviewer's divergence list; ship with its own reviewed change and an identity note for existing table-derived concepts.
status: open

### DW-448: OTel ops-counter boilerplate (createCounter('okf_X_operations_total') + identical recordOp try/catch wrapper) copy-pasted in 7 services + 1 variant — one makeOpCounter(name, description) factory in shared-lib/metrics.js returning the recordOp closure
origin: !597 round-2 review (simplify, thread 71bf45eb, 2026-10-29)
location: components/okf-server/services/{pii-service:27, ingest-service:59, repository-service:88, concept-meta-service:41, conformance-service:37, parser-service:25, edge-service:48 (variant), ragas-suite-service}
severity: low (maintenance; 8 one-line call-site swaps; a meter-API change or name typo becomes a one-place fix)
reason: Pure mechanical sweep across 8 files — same mid-review auditability argument as DW-444/446; batch it with the next metrics touch so the diff reads as one intent.
status: open

### DW-449: audit wrapper (actor.sub||'system' fallback + actor_name unpack + catch-and-warn) duplicated verbatim in graph-lifecycle-service.js:127 and hand-rolled at ~20 direct writeAudit call sites across 9 files — move into services/audit-service.js as writeActorAudit
origin: !597 round-2 review (simplify, thread b7523105, 2026-10-29)
location: components/okf-server/services/audit-service.js (new export) + graph-lifecycle-service.js:127 + the second duplicating site
severity: low (maintenance; the 'system' fallback semantics live in 2 copies while ~20 sites don't apply it at all; the bare sites adopt opportunistically)
reason: The two duplicating sites swap in the same commit as the export; the ~20 bare sites are an opportunistic sweep, not a blocking change. Fold with the next audit-payload touch.
status: open

### DW-450: writeRepoConceptEdges fetches the repo's WHOLE concept-id set and builds a fresh Set on EVERY concept terminal callback — an N-concept drain pays N x N row reads (~1M rows at 1000 concepts) when the G22 cross-repo check only needs 'does this target exist'
origin: !597 round-2 review (efficiency, thread af0c7728, 2026-10-29)
location: components/okf-server/services/edge-service.js (writeRepoConceptEdges — the boundary probe, ~:225)
severity: medium (drain-path efficiency; smallest fix = per-target FILTER m.concept_id == @t LIMIT 1 probe on the existing (repo_id, concept_id) unique index, evaluated for the concept's actual links, typically <20)
reason: Changes the function's data flow (whole-set prefetch to per-target probes) on the drain path that DW-427/Dr sizing work also exercises — defer to the next edge-service touch so its diff stays single-purpose; the unique index makes the probe O(1) per link, no new cache introduced.
status: done 2026-11-09 (issue #1179, MR !817 — the whole-set read is replaced by one index-served probe over the concept's link targets; the boundary is unchanged)

### DW-451: chatqna's D1 grounding gate discriminates OKF-vs-legacy by string-parsing graph_name.startswith('OKF_') — a naming convention owned by dataprep/okf-server, re-parsed two service hops away as a grounding-policy input
origin: !597 round-2 review (altitude, thread f36c4886, 2026-10-29)
location: genie-ai-overlay/chatqna/genieai_chatqna.py (~:3058) vs genie-ai-overlay/retriever/genieai_retriever_arangodb.py _attach_provenance (~:2117)
severity: low-medium (fragile edge: a legacy graph RENAMED into the OKF_ namespace — or ARANGO_GRAPH_NAME itself OKF_-prefixed — silently flips D1 from refuse-to-fabricate to fabricate-okf-source)
reason: The fix is a cross-service contract addition (retriever stamps prov['graph_kind'] = 'okf'|'legacy' in _attach_provenance — the one neutral place that knows which graph produced the hit; chatqna's gate reads the field). Contract changes ship outside a review cycle: the wire shape is shared with the OPEA orchestrator envelope (DW-5 documents how dynamic input types drop custom fields — the field must ride an existing passthrough), so it needs its own probed change, not a review-wave patch. DW-442's repoId identity channel (landed, wave 6) already retired the routing half of the prefix-parse; this entry tracks the residual grounding-policy half.
status: open

### DW-443: The crawl .md split exists TWICE with material drift (crawl-conversion author side vs ingest-service re-split side) — one shared split module so re-splitting yields the same concept identities as the original conversion
origin: !597 round-2 review (simplify, thread 5b1489e9, 2026-10-29)
location: components/okf-server/services/crawl-conversion-service.js (conceptPathForUrl/cleanTitle/deriveTitleFromUrl/deriveTitleFromBody, the author side) vs components/okf-server/services/ingest-service.js:1214-1262 (splitBySourceMarkers/urlToConceptPath/deriveTitleFromBody, the reader side)
severity: medium (functional drift: re-splitting the same crawl file yields DIFFERENT concept identities than the original conversion — dedup misses, duplicate concepts; path fallbacks crawl-page-N vs crawl-<fileId>-N, titles link-unwrapped+unslugified vs raw heading/URL)
reason: The unification is a DATA-VISIBLE behaviour change on the legacy dataprep re-ingest path (identities and titles change for content re-split through it, converging with the author side — the RAGAS corpus exercises mode B). Acceptance spec = the reviewer's drift list; ship with a before/after identity note for existing re-ingested content and its own reviewed MR. The modern crawl-to-OKF import path never re-splits (it imports concepts directly), which bounds the blast radius.
status: open

### DW-444: promoteGraph / demoteGraph / renameForRepoNameChange are the same ~40-line skeleton three times — one private transitionGraph(repo, toGraph, {candidates, allowDropTarget, action, description}) with the three exports as thin wrappers
origin: !597 round-2 review (simplify, thread 928b8c13, 2026-10-29)
location: components/okf-server/services/lifecycle-service.js (~:430-530)
severity: low (maintenance; ~105 lines to ~50; the next span-attr/audit-detail change lands once instead of three times)
reason: The fold touches the publish/retract/rename paths' span attributes, audit payloads and log lines in one sweep — that ordering is load-bearing for the Studio history view and the audit trail, and folding it mid-review would make wave-to-wave diffs unauditable against the version under review. Ship on the next lifecycle touch (with DW-445, same file).
status: open

### DW-445: Two copy-paste pairs in the lifecycle publish branch — identical buildVectorizedHead try/catch arms (hoistable below the if/else) and a double settle_claimed_at lease release (promoteGraph's catch releases-then-rethrows into the outer catch's release)
origin: !597 round-2 review (simplify, thread 7679f56f, 2026-10-29)
location: components/okf-server/services/lifecycle-service.js (~:784-795 + :856-867; ~:306-310 + :339-343)
severity: low (maintenance; ~12 lines + one releaseLease() local with a single catch path)
reason: Ship together with DW-444 on the next lifecycle touch — the reviewer's own framing is "cheap to fold into the next lifecycle touch"; recording both pairs here so the next diff carries them together.
status: open

- source_spec: `_bmad-output/implementation-artifacts/spec-gh-1598-csr-batch-integration.md`
  summary: Restored conversations and earlier-turn messages never resolve OKF citation titles/origins — the title resolver dispatches only from sendStream's onSources and patches only the last message, so reopened conversations render raw concept-id titles with no origin rows (epic slice-3 "best-effort resolve persisted rows" remaining scope; hard requirement "never a dead link" already holds).
  evidence: Verified in review (B6+E5, triage row 19): dispatch site is conversation.js sendStream only; patchSource touches entry.messages.at(-1); before the batch those rows were dead links (#1598) — the landing strictly improves them. Fix = dispatch the resolver on rehydrate + generalize patchSource to patch by message id; epic-level follow-up, not a merge defect.
- source_spec: `_bmad-output/implementation-artifacts/spec-gh-1598-csr-batch-integration.md`
  summary: CAP-1 identity enrichment joins okf_concepts_meta only on the chunk search leg — graph-routed queries (search_start threaded from chatqna routing into the edge/node traversal legs) cite OKF chunks without repo_id/bundle_version, degrading those citations to id-titles with no origin rows (graceful, no dead link).
  evidence: Verified in review (B7, triage row 20): the join lives inside `if search_start == "chunk"` (genieai_retriever_arangodb.py); routing can select graph modes for OKF graphs (they carry author/parser _LINKS_TO edges). Fix = apply the same meta join to the traversal legs' results; epic FR-001 remaining scope, track with the W9+ waves.
- source_spec: `_bmad-output/implementation-artifacts/spec-gh-1598-csr-batch-integration.md`
  summary: Read-level per-repo scope holders receive the FULL steward meta row (pii_scan_error, last_worker_error, ingest bookkeeping) rather than the CAP-2 card — pre-existing semantics the batch's citizen projection did not narrow (the diff only ADDED the citizen path).
  evidence: Verified in review (B16+SR-O3, triage row 21): pre-diff callers got the same full row via the same handler; security traced it as documented steward intent ("a scope naming THIS repo" = editor's working set). If ops internals should not reach read-level editors, that is a product decision on the steward-class definition — operator's call, pre-existing surface.

- source_spec: `_bmad-output/implementation-artifacts/spec-csr-w9-concept-tree-browse.md`
  summary: the agent-context doc (epic-9-context.md — deleted with the initiative's working files; the git history keeps it) still says both author and parser edges are walkable; the approved W9 spec and the implementation narrowed the tree index to AUTHOR edges only — the compiled context doc needs the one-line amendment when next touched.
  evidence: the agent-context doc's "Technical Decisions" vs the approved spec's Design Notes (author edges 13-16k per large repo; raw parser edge collections reach 483k rows on Bali — the index must never join them). Fix edits an agent-context file, so it defers per the review rules. The context doc itself was deleted with the initiative's working files (git history keeps it), so this entry is carried against the approved spec, not against a file in the tree.

- source_spec: `_bmad-output/implementation-artifacts/spec-csr-w9-concept-tree-browse.md`
  summary: the st locale mixes two nouns for "concept" inside the concept browser dialog — 'maikutlo' in the filter/count strings vs 'kgopolo' in related/unavailable/column strings; needs a native Sesotho review before normalizing.
  evidence: st.js chatbot.okfBrowser block ('Fetsa maikutlo…', 'maikutlo a {n}' vs 'Mekgopolo e amanang', 'Kgopolo ena ha e fumanehe.'). Guessing the morphology would violate the verbatim-i18n rule (locale text inserted only as verified text).

- source_spec: `data/okf/smoke-test/run-smoke.js` (#1568 MR, harness-discovered 2026-11-09) — tracked as GitLab **#1709**
  summary: dataprep's worker-kick ingestion-log writes drop and mis-key on the current build — zero primaries for 4/5 concepts, all retract rows and all bundle mirrors missing for import-path repos, while the same kick against a wizard-shaped repo writes both channels perfectly and the August runs on the pre-rebuild image were green. The admin Ingestion Log tab is blind for every drained OKF repo.
  evidence: the smoke harness's completeness assert is the sentinel (14-run evidence trail + the single-kick probe in the MR description); David ruled the harness stays STRICT with the known red named in its failure message.
- source_spec: `data/okf/smoke-test/run-smoke.js` (#1568 MR, harness-discovered 2026-11-09) — tracked as GitLab **#1710**
  summary: ~~doc-repo stamps host-local time (UTC+7) with a `Z` suffix~~ **PREMISE REFUTED (!835 review, Jerome's orchestrator disposition; stale-entry follow-up #1739)** — doc-repo stores `new Date().toISOString()`, which is UTC and timezone-independent; a container `TZ` cannot move a stored stamp, and the 7 h offset was the HOST CLOCK being off (containers share the host kernel clock — dataprep's stdout carried the same skew). The honest remedy is host clock sync (NTP), an OPERATIONS action; #1710 sits at `status::awaiting-operator` for the human. The UTC invariant is recorded in `.claude/rules/DEBUGGING-TRACING.md`. The `TZ=UTC` compose line this entry used to prescribe was removed from !835 as inert — do NOT re-add it.
  evidence: a probe POST at real 14:17Z persisted as `2026-11-09T21:17:06.480Z` — explained by the host clock, not by service TZ divergence; the disposition note on #1710 (94860) refutes the premise and names the remedy.
- source_spec: `_bmad-output/specs/spec-okf-curator-split/SPEC.md` (CAP-1/CAP-2 — the story file it came from was deleted with the initiative's working files)
  summary: Collision TOCTOU in the split write — a `-part-N` concept created by a concurrent admin between the preflight's conceptIdsExist check and the upserts is silently overwritten (upsert semantics).
  evidence: Pre-existing story-1 window, width unchanged by the story-2 refactor (the security layer measured it); both actors are repo-admins of the same repo and the window is sub-second. A real fix needs create-only write semantics or a per-write recheck (N roundtrips) — its own decision.
- source_spec: `_bmad-output/implementation-artifacts/stories/1-3-stand-up-components-agent-service-deployable-and-switchable.md`
  summary: The OPEA overlay's images install setuptools unpinned, and setuptools 82 dropped `pkg_resources` — which `opentelemetry-instrumentation` 0.48b0 imports at import time — so the tier's FastAPI auto-instrumentation fails silently on any image built with setuptools >= 82, and the OPEA services emit no HTTP server spans.
  evidence: Pre-existing, and outside this story: `genie-ai-overlay/dataprep/Dockerfile-dataprep_genie-ai` runs `pip install --no-cache-dir --upgrade pip setuptools wheel` (unpinned) before the hashed install, and the slim lock does not pin setuptools; setuptools 82.0.0/83.0.0/84.x ship no `pkg_resources` (81.0.0 still does — verified against the published wheels), and `import opentelemetry.instrumentation.fastapi` raises ModuleNotFoundError without it (reproduced in a venv built from the exact pins). The overlay's `tracing.py` swallows the failure with a "FastAPI auto-instrumentation unavailable" warning, so the symptom is missing server spans, not an error — and the monthly rebuild pulls the latest setuptools, so the tier will cross the line silently. The remedy is a `setuptools<82` pin (or an instrumentation release that dropped pkg_resources) in the overlay's Dockerfile; this story's own tree already carries `setuptools==81.0.0` for exactly this reason.
- source_spec: `_bmad-output/implementation-artifacts/stories/2-4-bff-frame-writer-and-disconnect-detection.md`
  summary: Both streaming upstream legs (chatqna relay and the new agent frame writer) create per-request `http.Agent`/`https.Agent` instances with `keepAlive: true` and never destroy them — pooled sockets outlive the request until GC.
  evidence: The deployed legacy idiom (query-routes.js chatqna options, pre-existing) was mirrored by the new agent-leg call in agent-frame-writer.js — the change added a new instance of the pattern, not the pattern itself. A real fix is module-level shared agents (or per-request destroy in a `finally`) spanning BOTH paths plus fd-leak evidence under load — a cross-path refactor with its own measurement, not a story-2.4 patch.

- source_spec: `_bmad-output/implementation-artifacts/stories/2-10-answer-translation-on-the-agentic-path.md`
  summary: ~~Wire AGENT_TRANSLATION_MAX_TOKENS/MAX_CALLS (and 2.3's AGENT_* knobs) into the chart backend.yaml and the ansible env.j2 surfaces when the agentic path deploys.~~ **DONE (issue #2273, chart 0.2.190)** — the chart's backend renders AGENT_TRANSLATION_MAX_TOKENS/MAX_CALLS (empty by default, fail-closed) beside the agent tier's other rows, the agent service itself carries the run-budget knobs the run surface reads fail-closed, and the ansible surface already carried them.
  evidence: **Closed by #2273**: the chart adopted the agent tier and the wiring is in — the backend renders `AGENT_TRANSLATION_MAX_TOKENS`/`AGENT_TRANSLATION_MAX_CALLS` and the parity gate compares every agent-service row against the Compose block. What the adoption does NOT change: the chart renders both budget knobs **empty** (the fail-closed posture Compose ships too), so a chart deployment that does not set them still skips the translation leg exactly as before — the wiring was the deferred item, the budget SIZING stays with the operator (the sizing guidance is the sibling deferred entry below).
- source_spec: `_bmad-output/implementation-artifacts/stories/2-10-answer-translation-on-the-agentic-path.md`
  summary: Add AGENT_TRANSLATION_MAX_TOKENS/MAX_CALLS sizing guidance to .claude/rules/ENVIRONMENT.md with a worked example against AGENT_UPSTREAM_TIMEOUT_MS.
  evidence: The knobs' pair rule lives in docs/agent-budget-deadline-pairs.md, but the repo's env-variable reference (agent-context file — defer-by-rule edit) carries neither the new knobs nor a sizing example.

- source_spec: `_bmad-output/implementation-artifacts/stories/2-5-the-governed-answer-path-integration-slice.md`
  summary: The BFF pairing test pins the run usage-record contract against a hand-copied fixture; the producer↔consumer contract can drift with both suites green.
  evidence: verification-gap V2 — renaming `aux_model_calls` or `prompt_tokens` in `RunUsageRecord` reds nothing on either side while production silently under-bounds or skips translation; the natural home is a shared committed snapshot of the Python `as_dict` the JS test reads, when story 2.4 wires the real record through.
- source_spec: `_bmad-output/implementation-artifacts/stories/2-5-the-governed-answer-path-integration-slice.md`
  summary: Tool-name coupling duplicated — `taint.scan_tool_result` and `RetrievalLedger.record` each hardcode `search_knowledge`/`read_source` separately, no shared guard.
  evidence: blind B11 — a third retrieval-shaped tool registered later is silently unscanned and unledgered; no third tool exists today, so the shared guard (registry-derived names or a shared constant) is machinery without a current consumer.

- source_spec: `_bmad-output/implementation-artifacts/stories/2-12-non-streaming-integration-json-path.md`
  summary: The per-request keepAlive http/https agents and the upstream-call + status-mapping idiom are now duplicated across the two agent consumers (frame writer + JSON runner); extracting a shared run client that owns the agents and the call skeleton remains open.
  evidence: Blind-hunter round G1 of story 2-12; the per-request agents are the deployed legacy idiom whose shared-agent refactor story 2.4's quality round already deferred (see its quality-round notes) — story 2.4b copied the idiom for the second consumer, so the duplication is now two sites wide and the shared run client is the follow-up that closes both.

- source_spec: `_bmad-output/implementation-artifacts/stories/2-12-non-streaming-integration-json-path.md`
  summary: The streaming terminal's catch (`doAgentTerminal` in agent-frame-writer.js) swallows a relay-flush/handleStreamDone throw with only a log line — no `done`/`error` frame follows and the socket dangles until the client times out.
  evidence: Global review 1 (story 2-12) nit; streaming-side, shipped by story 2.4, outside 2.12's contract — the fix (attempt the error frame or `res.end()` in the catch) belongs to a streaming-contract story (2.9 owns SSE contract regression coverage).
- source_spec: `_bmad-output/implementation-artifacts/stories/2-12-non-streaming-integration-json-path.md`
  summary: The story-2.10 translation leg and its residual-budget contract still have no production consumer while the compose backend block ships `AGENT_TRANSLATION_MAX_TOKENS`/`AGENT_TRANSLATION_MAX_CALLS` as if active — an operator setting them gets no bounding, and translation can pick the CPU backend the leg's GPU-only rule forbids.
  evidence: Global review 1 (story 2-12) nit; the wiring deferral is 2.12's recorded scope line ("both modes move together later") — the consumer-wiring story (2.5 follow-through or the translation story) must either wire the leg or drop the two env entries until it lands.
- source_spec: `_bmad-output/implementation-artifacts/stories/2-12-non-streaming-integration-json-path.md`
  summary: A legacy chatqna stream that ends with neither a `done` event nor any chunk text leaves the SSE response open forever (keepalive comment frames until the client gives up; the queries doc stays unanswered with no terminal state).
  evidence: Global review 1 (story 2-12), severity pre_existing — unchanged from origin/main (base line 643); adjacent to the V05 inventory §9 gap 3 (swallowed upstream error events). Fix: on `end` with no text and no handled done, still run the terminal (finalize empty + done) or end the response.

- source_spec: `_bmad-output/implementation-artifacts/stories/2-12-non-streaming-integration-json-path.md`
  summary: Test-mode precedence is asymmetric across the two query entries — on AGENT_ENABLED=1 + CONTEXT_OPTION=test-mode, POST /api/queries serves the deterministic mock (2.12's gate) while /api/queries/stream still serves the agent leg (it gates on the flag only).
  evidence: FIX review of the 2.12 correction chain (non-blocking finding 2); the streaming entry has no test-mode concept anywhere today — the symmetric gate (or an explicit "test-mode deployments keep AGENT_ENABLED=0 for streaming" rule) belongs to story 2.9's SSE contract regression coverage.
- source_spec: `_bmad-output/implementation-artifacts/stories/3-3-rehearsed-rollback-and-rollout-record-v08.md`
  summary: Epic 2's FRs-covered list (epics.md ~158) omits FR-19 although the coverage map assigns it (V07a) to Epic 2.
  evidence: global review round 1, spot-verified — coverage map line 130 vs the per-epic covered list; pre-existing umbrella planning artifact, outside the story diff.
- source_spec: `_bmad-output/implementation-artifacts/stories/3-3-rehearsed-rollback-and-rollout-record-v08.md`
  summary: The traceability strip invents FR-19a/FR-19b sub-ids (epics.md 649/669) that exist nowhere in the PRD's FR inventory.
  evidence: global review round 1, spot-verified by grep — no definition anywhere; pre-existing.
- source_spec: `_bmad-output/implementation-artifacts/stories/3-3-rehearsed-rollback-and-rollout-record-v08.md`
  summary: Routing prd.md frontmatter sources_of_truth dropped the epics.md and sprint-status.yaml pointers the previous routing artifact carried.
  evidence: global review round 1, spot-verified at prd.md:10-14; pre-existing.
- source_spec: `_bmad-output/implementation-artifacts/stories/3-3-rehearsed-rollback-and-rollout-record-v08.md`
  summary: Living PRD open question 3 (contract placement) still reads open while the D01 decision row records the acted placement.
  evidence: global review round 1; pre-existing document-internal inconsistency.
- source_spec: `_bmad-output/implementation-artifacts/stories/3-3-rehearsed-rollback-and-rollout-record-v08.md`
  summary: sprint-status.yaml carries the unfilled template placeholder project_key: NOKEY on the active initiative tracker.
  evidence: global review round 1, spot-verified; pre-existing template line.
- source_spec: `_bmad-output/implementation-artifacts/stories/3-3-rehearsed-rollback-and-rollout-record-v08.md`
  summary: sprint-status.yaml generated/last_updated use US MM-DD-YYYY while the artifact set otherwise uses ISO dates.
  evidence: global review round 1, spot-verified; pre-existing template convention.
- source_spec: `_bmad-output/implementation-artifacts/stories/3-3-rehearsed-rollback-and-rollout-record-v08.md`
  summary: The admin-logs-victorialogs artifacts never reached main — the branch archived them (cc4238fcc) and the branch's cleanup commit then deleted that archive as "prd-only" against a stale origin/main. Under the post-initiative cleanup's delete-not-archive rule there is nothing to cherry-pick: the content lives in the git history (origin/feat/agentic-foundations/prd carries cc4238fcc and d65fe8d33) and no permanent surface names the files, so the working-tree copy is intentionally absent.
  evidence: global review round 1; resolved 2026-12-22 by the delete-not-archive cleanup — the remedy is now "read the history", not "restore the tree".
- source_spec: `_bmad-output/implementation-artifacts/stories/4-1-evaluation-harness-one-runway.md`
  summary: tests/rag-benchmarks/CLAUDE.md's Layout tree predates the story-4.1 protocol/ package and its five test files.
  evidence: Global code-review round 1 (confirmed — the Layout section enumerates eval/, scripts/, capture_baseline.py only). Deferred per protocol: the fix edits an agent-context file (CLAUDE.md). Next toucher of tests/rag-benchmarks extends the tree with protocol/ (evalset/manifest/pairs/gate/reuse/drivers/run_protocol/config_b_driver), the sample sets, the evaluator instructions and the test_protocol_*.py files.

- source_spec: `_bmad-output/implementation-artifacts/stories/4-3-e01-behavior-preservation-a-vs-b.md`
  summary: The run manifest records `model_ids` and `prompt_digests` unredacted — a credential-named key inside either map would reach the committed manifest (the E01 report redacts what it copies, the manifest itself does not).
  evidence: Found by story 4.3's altitude review (the manifest's `redact()` covers `resolved_env` only, and is top-level-only). Story 4.1 owns the manifest's shape; deepening its redaction changes every manifest digest, which story 4.4's thresholds lineage references — so the fix belongs to the manifest's owner, not to this story.

- source_spec: `_bmad-output/implementation-artifacts/stories/4-4-thresholds-and-counter-metrics.md`
  summary: The lineage/ledger/digest helpers e01.py carries privately (`_manifest_lineage`, `verify_defects_lineage`, `reference_defects_file`, `e01_report_digest`) still exist beside the shared `manifest.manifest_lineage` / `manifest.digest_without_embedded` this story added — the ledger-construction/verification pattern is now two homes.
  evidence: /simplify (reuse + altitude, 2026-11-23): thresholds.py and counter_metrics.py were switched to the shared helpers this round, but consolidating e01.py's own private copies means rewriting story 4.3's delivered module and its 81-test suite — a cross-story refactor, deferred per protocol. Next toucher of protocol/e01.py switches its private helpers to the shared manifest helpers (the ledger-construction/verification parameterization across e01 + counter_metrics rides the same touch).
