# Acceptance probes — the venue row battery

The instruments behind the agentic acceptance campaign's harness-comparison
rows. Venue-generic: they only need a reachable Keycloak (127.0.0.1:18080) and
backend (127.0.0.1:13000) plus the venue's own secrets — the same battery
runs on a k8s venue or a compose stack. Not wired to CI; they measure a LIVE
deployment, so they run from a host whose port-forwards are armed.

## The instruments

| Script | What it measures |
|---|---|
| `probe_agent_turn.py <question> <out-prefix> [lang]` | ONE agentic chat turn: mints a realm token (temp ROPC on genie-app, reverted immediately), streams the SSE, writes the report JSON + the raw SSE next to it |
| `probe_capacity_burst.py <n> <question>` | N concurrent turns on the admission lane: the 429s + `Retry-After` are the capacity CONTRACT, not a defect |
| `run_rows.sh <pass-number>` | the row battery for one harness pass (chat EN, French streaming, approval/pause, burst, corpus census) |
| `rotate_pass.sh <base\|pydantic-ai\|deep-agents>` | swaps the agent-server image tag + `AGENT_RUNTIME_ID` and waits for the rollout |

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

**Credentials come from the cluster's secrets, extracted at run time** —
`keycloak-admin-credentials/password` (the Keycloak admin) and
`keycloak-convergence-credentials/GENIE_ADMIN_PASSWORD` (the genie-admin
realm user). Never inherited from the launching shell: that environment dies
with sessions and the measurement silently stops.

**Rotation during a campaign whose HelmRelease is suspended.** The HR
upgrade fails while the source chart renders `extraArgs` twice
(`observability/logs/extraArgs` set in values + the template's two blocks —
the defect chart 0.2.200 fixes); a suspended HR means the patch is not the
rotation path. The deployment-level rotation (`kubectl set image` +
`set env`) holds because the failing controller never writes deployments.
Once the fixed chart lands and the HR reconciles, the overlay owns the image
tags again and this script's patch step must go back through the HR.

**The corpus is a controlled constant.** `run_rows.sh` never re-seeds between
passes: the chunk labels are minted by the dataprep, not by the agent, so
every pass measures the same corpus and the differences are attributable to
the harness.

## Usage

```bash
kubectl -n genieai port-forward svc/keycloak-service 18080:8080 &
kubectl -n genieai port-forward svc/backend 13000:80 &

scripts/acceptance/rotate_pass.sh pydantic-ai     # wait for the rollout
scripts/acceptance/run_rows.sh 2                  # artifacts in /tmp/pass2-*
```
