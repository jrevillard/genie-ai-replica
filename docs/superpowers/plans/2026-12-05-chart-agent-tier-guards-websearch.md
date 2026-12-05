# Chart agent tier: mandatory-knob guard (#2348) + web_search tier (#2349) — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Close #2348 (render-time enforcement of the eleven mandatory agent knobs once `agent.enabled`) and #2349 (an opt-in `agent.webSearch` tier: catalog entry + searxng/pii pair + egress rows, fail-closed), completing the chart-side scope of #2277 (tier itself already adopted, 0.2.190–0.2.201).

**Architecture:** Both features live in the chart's agent tier template (`charts/genieai-umbrella/templates/services/agent-service.yaml`), which already renders the whole tier (Deployment, Service, tool-catalog ConfigMap, NetworkPolicy). The guard fires before any manifest renders; the web-search sub-tier reuses the same file, the `serviceDeployment` factory, the assets-chart cargo pattern (drift-checked copies), and the backend's port-scoped external-web egress precedent. The pii-service deployment + NetworkPolicy gates widen from `okf.enabled` / `opea.enabled` to the union with `agent.webSearch.enabled` — the chart mirror of the ansible `PII_SERVICE_ENABLED` derivation (`okf_enabled OR agent_web_search_enabled`).

**Tech Stack:** Helm 3+ templates (sprig), `values.schema.json` (helm validates values at install), Python CI gate scripts (render-guards-check.sh, chart-agent-tier-check.py, networkpolicy-crosscheck.py, config-parity-check.py, values-surface-check.py, values-schema-bools-check.py), jest (tests/config-validator).

**Spec:** GitLab issues #2277, #2348, #2349 (project 89865120) + this plan's evidence notes. The web_search catalog entry shape is pinned by `configs/README.md` ("Enabling the agent's `web_search` tool"). The mandatory knob set is pinned by `components/agent-service/agent/orchestrator.py` (ten `required_positive_*` reads) + `components/agent-service/measurement/probe.py` (`AGENT_AUTHORIZED_GRAPHS`).

## Global Constraints

- Target branch: `feat/agentic-foundations/prd`. NEVER main, never release/*.
- Every chart-touching commit bumps `charts/genieai-umbrella/Chart.yaml` `version` AND `appVersion` (gate: `scripts/ci/chart-version-check.py`). Two commits planned: guard → 0.2.202, web-search tier → 0.2.203.
- Every offline render uses `--kube-version $(cat charts/ci/kube-version)`, `-n genieai`, and the `charts/ci/render-base-flags` fixture, with `--api-versions opentelemetry.io/v1beta1/OpenTelemetryCollector` (inside render-base-flags).
- `helm lint --strict` downgrades `fail()` to INFO — the render-guards-check.sh cases are the only guard coverage; every new operator-reachable guard gets a case there.
- `values.schema.json` has `additionalProperties: false` on `agent` — every new values key needs a schema entry.
- `values-surface-check.py`: every template-read values key must be declared in values.yaml.
- The tier-OFF rendered output must stay byte-stable for the agent-service (chart-agent-tier-check asserts tier-off renders nothing; parity compares the base render).
- English only (commits, comments, MR text). No epic numbers in comments; comments describe current code.
- `Closes #2277`, `Closes #2348`, `Closes #2349` — exactly these three in the MR description. No merge, no auto-merge: worker ends at final report + un-draft.
- Deploy overlay bump (genie-ai-deploy, project 89859230) is a SEPARATE MR: 0.2.195 → 0.2.203, documented as mergeable only AFTER the operator lands prd→main (branch-tip publish: overlay must never name a version main does not carry).

## Review Focus

1. **Tier-off byte stability** — the dark agent tier must render exactly what it rendered before (rows `""`, no searxng/pii/catalog change). Test: render base fixture tier-off, diff agent-service documents against pre-change render (task 1 step).
2. **Guard false positive** — a valid tier-on deployment (all 11 knobs under `agent.server.env`) must render. Test: render-guards-check `expect_ok` case.
3. **Guard ordering** — the knob guard must see operator rows (`agent.server.env` overrides), not just the template literals; a partial set names ONLY the missing ones. Test: expect_fail with 10 of 11 set names exactly the missing one.
4. **NP symmetry for the web tier** — agent egress → searxng/pii and their ingress rows render together or not at all; the cross-check must pass on a web-search-on render. Test: networkpolicy-crosscheck on the full render with `agent.webSearch.enabled=true`.
5. **Dark compose deployments keep a clean catalog** — the shipped `configs/agent/tool-catalog.json` must NOT gain the web_search entry (an undeclared-source entry is refused at load, per-run, on every dark deployment). Test: cmp drift check + a catalog JSON assertion.

---

### Task 1: #2348 — the mandatory-knob render guard (chart 0.2.202)

**Files:**
- Modify: `charts/genieai-umbrella/templates/services/agent-service.yaml` (guard after the replicas guard; `$existingRows` hoisted)
- Modify: `scripts/ci/render-guards-check.sh` (three cases)
- Modify: `.gitlab-ci.yml` (chart gates job: the tier-on renders carry the 11 knobs)
- Modify: `charts/genieai-umbrella/Chart.yaml` (version + appVersion → 0.2.202)

**Interfaces:**
- Produces: render-time `fail` naming every missing knob; the knob list `AGENT_RUN_MAX_STEPS, AGENT_RUN_MAX_MODEL_CALLS, AGENT_RUN_MAX_TOOL_CALLS, AGENT_RUN_MAX_TOTAL_TOKENS, AGENT_RUN_MAX_EVIDENCE_BYTES, AGENT_RUN_MAX_WALL_CLOCK_SECONDS, AGENT_TOOL_TIMEOUT_MS, AGENT_TOOL_MAX_RESULTS, AGENT_TOOL_MAX_RESULT_BYTES, AGENT_VERDICT_JUDGE_TIMEOUT_MS, AGENT_AUTHORIZED_GRAPHS`. Task 2 and the CI renders consume the `--set agent.server.env.<KNOB>=<value>` spelling.

- [ ] **Step 1: Build vendored deps + baseline renders**

```bash
cd /home/jerome/git_projects/ITU/genie-ai/.claude/worktrees/issue-2277
helm dependency update charts/genieai-umbrella
rtk proxy helm template test charts/genieai-umbrella -n genieai --kube-version "$(cat charts/ci/kube-version)" $(cat charts/ci/render-base-flags) > /tmp/pre-base.yaml
rtk proxy helm template test charts/genieai-umbrella -n genieai --kube-version "$(cat charts/ci/kube-version)" $(cat charts/ci/render-base-flags) --set agent.enabled=true --set opea.gpu.nodeHost=https://gpu.ci-render.local:444 > /tmp/pre-full-noknobs.yaml
```

Expected: both succeed (the guard does not exist yet). Save the tier-off agent documents for the byte-stability diff.

- [ ] **Step 2: Write the failing guard cases** (in `scripts/ci/render-guards-check.sh`, following the existing `expect_fail`/`expect_ok` case style — exact flag lines to be written against the script's current case block):

  - case "agent tier without the mandatory budget knobs": `valid_flags` + `--set agent.enabled=true` + `--set opea.gpu.nodeHost=...` → expect fail, fragment `mandatory agent knobs are not set`.
  - case "partial knob set names only the missing one": the above + 10 knobs set → expect fail fragment `AGENT_AUTHORIZED_GRAPHS` and NOT `AGENT_RUN_MAX_STEPS` (assert the partial message with a second `expect_fail` whose fragment is the single missing knob, plus an `expect_render_contains`-style negative — follow how the script's existing cases assert absence, or grep the captured output).
  - case "complete knob set renders": the above + all 11 → `expect_ok`.
- [ ] **Step 3: Run the script — the new cases must FAIL** (`bash scripts/ci/render-guards-check.sh charts/genieai-umbrella` → the three new cases report FAIL because no guard exists).
- [ ] **Step 4: Implement the guard** in `agent-service.yaml`: hoist `{{- $existingRows := include "genieai-umbrella.envMapRows" ($agentServer.env | default dict) | fromJsonArray -}}` above the single-replica guard, delete the later duplicate; after the replicas guard add the operator-rows dict build + the 11-knob missing loop + the `fail` (message lists all missing, names `agent.server.env` as the surface, states the two runtime contracts: run knobs fail-closed at run time; `AGENT_AUTHORIZED_GRAPHS` names the probe leg's graphs).
- [ ] **Step 5: Run the script — all cases green.**
- [ ] **Step 6: Update the CI tier-on renders** (rendered-full, rendered-incluster, rendered-tag-global/-variant/-pinned/-mutable) to carry the 11 `--set agent.server.env.*` rows — reuse one knob spelling everywhere.
- [ ] **Step 7: Byte-stability check** — render base fixture tier-off, diff the agent-service-related documents against `/tmp/pre-base.yaml` (empty diff expected).
- [ ] **Step 8: Bump Chart.yaml 0.2.201 → 0.2.202** (version + appVersion). Commit (the branch's first chart-touching commit):

```bash
git add charts/genieai-umbrella scripts/ci/render-guards-check.sh .gitlab-ci.yml
git commit -m "fix(charts): the agent tier's mandatory knobs fail the render (0.2.202)"
```

### Task 2: #2349 — the agent.webSearch tier (chart 0.2.203)

**Files:**
- Modify: `charts/genieai-umbrella/values.yaml` (`agent.webSearch` block)
- Modify: `charts/genieai-umbrella/values.schema.json` (webSearch block)
- Modify: `charts/genieai-umbrella/templates/services/agent-service.yaml` (guards, env rows, catalog merge, searxng Deployment+Service+ConfigMap+NP, agent egress rows)
- Create: `charts/genieai-assets/files/searxng-settings.yml` (copy of `configs/agent/searxng-settings.yml`)
- Modify: `.gitlab-ci.yml` (drift cmp for the settings copy; full render `--set agent.webSearch.enabled=true`)
- Modify: `charts/genieai-umbrella/templates/opea/pii-service.yaml` (gate: okf OR webSearch)
- Modify: `charts/genieai-umbrella/templates/opea/networkpolicies.yaml` (pii NP document hoisted out of the opea-only gate with a union gate; agent ingress row)
- Modify: `scripts/ci/config-parity-allowlist.json` (searxng unpaired → paired)
- Modify: `scripts/ci/render-guards-check.sh` (webSearch-without-agent case)
- Modify: `charts/genieai-umbrella/Chart.yaml` (0.2.203)

**Interfaces:**
- Consumes: the guard shape from Task 1; the factory `serviceDeployment`; the assets `Files.Get` pattern; the backend's port-scoped external-web ipBlock egress precedent.
- Produces: `agent.webSearch.enabled` (default false); searxng Service `http://searxng:8080`; pii Service `http://pii-service:8000`; the agent's three rows (`AGENT_WEB_SEARCH_ENABLED=1`, `AGENT_SEARXNG_URL`, `PII_SERVICE_URL`) rendered only when the sub-tier is on.

- [ ] **Step 1: Failing cases first** — render-guards-check: webSearch without agent.enabled → expect fail; webSearch on with agent + knobs → expect ok and the render contains the searxng Deployment + the catalog entry fragment (`"name": "web_search"`). Run: new cases fail.
- [ ] **Step 2: values.yaml + schema** — `agent.webSearch` block (enabled false; server: image repository `searxng/searxng` tag `2026.11.23-a7163d091` pinned — same pin the compose block and `agent-service.test.js` assert; replicas 1; securityContext runAsNonRoot 977 + drop ALL; resources; env {}) + schema entries (`additionalProperties: false` blocks). Port is the IMAGE's (8080), pinned in the template like the agent's 8010.
- [ ] **Step 3: Template work** in `agent-service.yaml` —
  - guards: webSearch on + agent off → fail; settings asset missing → fail (the tool-catalog guard's shape);
  - `AGENT_WEB_SEARCH_ENABLED`/`AGENT_SEARXNG_URL`/`PII_SERVICE_URL` move from the `""` tuning literals to a conditional list (off: identical `""` rows — byte-stable; on: `1` + the two in-cluster Service URLs);
  - tool-catalog ConfigMap: tier off → the raw assets bytes (unchanged); tier on → `fromJson` + append the documented entry (`configs/README.md` shape) + `toJson | indent 4`;
  - searxng Deployment (factory, component `searxng`, settings ConfigMap mounted `/etc/searxng/settings.yml` ro, `SEARXNG_SECRET` env with the compose static default, `/healthz` probes) + Service 8080 + NP (ingress from agent; egress DNS + port-scoped 80/443 ipBlock with `agent.webSearch.externalCIDRs` following the backend's `externalApiCIDRs` shape — declared in values + schema);
  - agent NP egress: searxng 8080 + pii-service 8000 podSelector rows, gated on webSearch.
- [ ] **Step 4: pii gate widening** — `opea/pii-service.yaml` gate `okf.enabled` → `okf.enabled OR agent.webSearch.enabled`; hoist the pii NP document out of the `opea.enabled` region with the union gate (`opea.enabled OR okf.enabled OR webSearch`) + the agent ingress row gated on webSearch.
- [ ] **Step 5: Assets copy + drift check** — `cp configs/agent/searxng-settings.yml charts/genieai-assets/files/searxng-settings.yml`; CI drift `cmp` line beside the tool-catalog one.
- [ ] **Step 6: Parity allowlist** — searxng from `unpaired` to a `services` pair (compose env `SEARXNG_SECRET` static default = chart's → compares equal).
- [ ] **Step 7: CI full render** gets `--set agent.webSearch.enabled=true` (kubeconform + crosscheck + tier-check exercise the new surface); run the whole local gate suite (lint, strict-yaml, kubeconform, crosscheck, tier-check, surface-check, schema-bools, parity `--min-compared=404`, image-tag-check, render-guards, version-check).
- [ ] **Step 8: tests/config-validator jest suite** — `npm ci` then `npm test`; fix any static assertion the change invalidates (none expected: compose untouched).
- [ ] **Step 9: Bump Chart.yaml → 0.2.203.** Commit:

```bash
git add charts scripts/ci .gitlab-ci.yml
git commit -m "feat(charts): the agent tier's web_search tier (0.2.203)"
```

### Task 3: MR + overlay prep

- [ ] Push branch, open DRAFT MR → `feat/agentic-foundations/prd`, description with the three Closes, the #2277 stale-premise note, the promotion requirement (prd→main stays operator-reserved; overlay MR dependency), and the reviewed SHA range.
- [ ] Deploy overlay prep: branch in genie-ai-deploy (project 89859230), bump `spec.chart.spec.version` 0.2.195 → 0.2.203 in the laptop overlay(s), DRAFT MR documenting the prd→main ordering constraint.

## Validation (whole change, before the review chain)

```bash
helm dependency update charts/genieai-umbrella
helm lint --strict charts/genieai-umbrella
bash scripts/ci/render-guards-check.sh charts/genieai-umbrella
# the CI render suite replicated locally (base / full / incluster / prod / okf-incluster / tag renders)
# + scripts/ci/{strict-yaml,values-surface-check,values-schema-bools-check,networkpolicy-crosscheck,chart-agent-tier-check,config-parity-check,image-tag-check,chart-version-check}.py
cd tests/config-validator && npm ci && npm test
```
