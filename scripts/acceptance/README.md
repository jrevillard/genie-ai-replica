# Acceptance probes — the venue row battery

The instruments behind the agentic acceptance campaign's harness-comparison
rows. The two Python probes are venue-generic — they only need a reachable
Keycloak (127.0.0.1:18080) and backend (127.0.0.1:13000) plus the venue's
own secrets. The shell drivers (`run_rows.sh`, `rotate_pass.sh`) are
kubectl-bound: they drive a Kubernetes venue (namespace and deployment
overridable through `VENUE_NAMESPACE` / `DEPLOY_NAME`) and cannot run
against a compose stack. They run from a host whose port-forwards are armed.

## The instruments

| Script | What it measures |
|---|---|
| `probe_agent_turn.py <question> <out-prefix> [lang]` | ONE agentic chat turn: mints a realm token (temp ROPC on genie-app, reverted immediately), streams the SSE, writes the report JSON + the raw SSE next to it |
| `probe_capacity_burst.py <n> <question>` | N concurrent turns on the admission lane: the 429s + `Retry-After` are the capacity CONTRACT, not a defect |
| `run_rows.sh <pass-number>` | the row battery for one harness pass (chat EN, French streaming, approval/pause, burst, corpus census) |
| `rotate_pass.sh <base\|pydantic-ai\|deep-agents>` | swaps the agent-server Deployment's image tag + `AGENT_RUNTIME_ID` and waits for the rollout |
| `_venue.py` / `_sse.py` | the shared mint (the demo-seed's temp-ROPC dance, imported — not copied) and the shared SSE frame reader |

## The contracts these files encode

**The request language travels at `context.language`** —
`normalizeRequestedLanguage(queryData?.context?.language)` in the backend's
query routes. A `language` key at the body's top level is IGNORED: the run
resolves no target language and the answer streams untranslated. This is the
contract the probe encodes; the earlier symptom (a French question answered
in English with status 200) was a probe bug, not a product one.

**The probes write their own report; stdout goes to a log.** Both writers
(the `print` and the `json.dump`) target the same path — a shell redirect of
stdout onto the report path puts two offsets on one inode and corrupts the
report with a trailing fragment. Redirect crashes to `<prefix>.log`.

**The mint is imported, never copied.** Both probes take their realm token
from the demo-seed's `mint_token()` — the one home of the temp-ROPC dance
(retry-once revert, loud failure if the revert still fails, realm-role claim
check). Importing the seed module runs its env gate: `KC_ADMIN_USER`,
`KC_ADMIN_PASS` and `DEMO_ADMIN_PASS` (or a fresh `GENIE_TOKEN`) must be
set. A copy of a revert dance drifts, and a drifted revert leaves password
grants enabled on the web client.

**Credentials come from the cluster's secrets, extracted at run time** —
`keycloak-admin-credentials/password` (the Keycloak admin) and
`keycloak-convergence-credentials/GENIE_ADMIN_PASSWORD` (the genie-admin
realm user). Never inherited from the launching shell: that environment dies
with sessions and the measurement silently stops.

**The corpus is a controlled constant across passes.** The battery never
re-seeds between harness passes: the chunk labels are minted by the
dataprep, not by the agent, so every pass measures the same corpus and the
differences between the passes are attributable to the harness.

**The rotation's mechanism retires itself.** `rotate_pass.sh` mutates the
Deployment directly — a mechanism that only holds while the campaign's
HelmRelease is SUSPENDED (a suspended HR never writes deployments; a
reconciling one owns the image tags and would revert the rotation). The
script reads `spec.suspend` and refuses when it is not true: once the HR
resumes on a fixed chart, the script stops working loudly instead of
rotating into a revert.

**Pass artifacts are ephemeral by default.** They land in
`${PASS_OUTPUT_DIR:-/tmp}` — set `PASS_OUTPUT_DIR` when a cross-day
comparison must survive the host's `/tmp`.

## Usage

```bash
kubectl -n genieai port-forward svc/keycloak-service 18080:8080 &
kubectl -n genieai port-forward svc/backend 13000:80 &

AGENT_IMAGE_SHA=<short sha> scripts/acceptance/rotate_pass.sh pydantic-ai
scripts/acceptance/run_rows.sh 2                    # artifacts in /tmp/pass2-*
```
