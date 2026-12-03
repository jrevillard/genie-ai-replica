# Agentic acceptance E2E — the operator's window runbook

Turnkey procedure for the acceptance end-to-end the operator deferred to a
dedicated window (2026-12-02). Target wall clock with everything staged:
**30–40 minutes of operator time**; the staging steps below are the
agent's to run BEFORE the window opens.

This is the product-level acceptance (a human drives the product through
its real surfaces), distinct from #2239's coexistence comparison
(recorded 2026-12-02, `w3-w2-campaign-2026-12-01/coexistence.report.json`,
verdict pass) and from the CI E2E suite (which has no CI resources and
runs locally per `.claude/rules/TESTING.md`).

## 0. The venue and the isolation contract

- The **forge k3s** stack (shared) — never the laptop minikube for this:
  the acceptance must run where the real model endpoint and the real
  chart live.
- **A dedicated ephemeral namespace** (the shared stack is never repointed
  for this): `<agent>-acceptance` in the genie-ai-deploy overlay pattern,
  its own release name, its own Keycloak realm import, its own demo data.
  The node budget check BEFORE anything:
  `kubectl top nodes` — the deployment needs ~10 Gi allocatable
  (backend + postgres + arangodb single + keycloak + the agent-service +
  the dataprep tier at replicas the chart defaults to). If the headroom
  is short, the window waits — a serial slot booked through the
  orchestrator is the fallback, never a squeeze.
- **CLEANUP IS PART OF THE RUN**: the namespace and everything in it is
  deleted and verified gone at the end (`kubectl get ... -n
  <ns>` returns nothing of ours). The shared baseline is not touched.

## 1. Staging (the agent, before the window)

1. Branch state: the acceptance runs the **`feat/agentic-foundations/prd`
   head** (or `main` after the GO — whichever the operator names when
   opening the window).
2. The ephemeral namespace wired per the deploy-repo overlay pattern
   (the Kustomize values ConfigMap + the SealedSecrets sealed against
   THE FORGE cluster's key — the laptop's sealed secrets do not decrypt
   there).
3. `helm` render gates A/B run before the install (`.claude/rules/
   K8s-WORKFLOW.md`); the release name prefixed for the namespace.
4. **Demo-seed staged but NOT run**: `deploy/demo-seed/` with
   `--dry-run` output archived into the window notes. The seed is
   DESTRUCTIVE — on a fresh ephemeral install it destroys nothing of
   value (its phase-1 delete lands on the fresh hierarchy), but the
   dry-run is still reviewed before the real pass.
5. The edge access staged: the Envoy Service's https nodePort relayed
   (`scripts/laptop-edge-relay.py` pattern, or the port-forward for a
   pilot without E2E churn — the window drives by hand, port-forward is
   fine). The origin stays `https://genieai.local:4443` (the realm's
   redirectUris and the baked issuer are pinned to it).

## 2. The window (the operator drives, the agent observes and records)

| # | Step | What the operator does | What counts as pass |
|---|---|---|---|
| 1 | Login | Browser at the relayed origin, Keycloak login (genie theme visible on the login page) | theme + register link + session lands |
| 2 | Demo-seed | The staged seed run (real pass, one shot, `--dry-run` reviewed) | the hierarchy + corpus + quickHelp land; the seed's own report clean |
| 3 | Agentic chat, French | Ask a question with UI lang `fr`, streaming on | streamed FRENCH tokens, no English-then-flip; `agent_activity` frames visible in devtools |
| 4 | The governed surface | Ask for a document operation that trips an approval | the pause card renders (kind/label from the real record), approve, the run resumes, exactly-once holds (one write in the doc) |
| 5 | Citations | Ask whose answer is in the seeded corpus | answer cites `source_documents` naming the seeded file |
| 6 | Telemetry | Grafana via `/grafana/` — the trace waterfall of steps 3–5 | the W3C-propagated chain frontend→Kong→backend→agent-service→retrieval, PII-redacted log lines |
| 7 | Substep visibility | A question that triggers a delegation or substep (if the deployment declares one) | `agent_activity` carries the substep owner/depth rows |
| 8 | Failure honesty | Kill the model endpoint mid-stream (a pod scale-to-0 for 10 s) | the client surfaces the failure honestly (no fabricated answer), the stream latches, no ghost terminal |

The agent records each row's evidence (screenshots to `/tmp/`, devtools
HAR for the stream rows, the Grafana panels) into the window notes; a
failed row = the finding, not a re-run-until-green.

## 3. The wrap-up

1. Cleanup: the namespace deleted, VERIFIED gone; the relay killed; the
   secrets touched (the live-read VLLM key) never persisted.
2. The evidence bundle (the window notes + artifacts) committed to
   `_bmad-output/implementation-artifacts/agentic-acceptance-<date>/` and
   linked from the completion plan's S4 table as the acceptance row.
3. Findings, if any, filed as issues with `prd::agentic-foundations`.

## The pre-window checklist (the agent ticks ALL before calling the window)

- [ ] namespace deployed, all pods Ready, `/api/health` 200 through the edge
- [ ] node headroom confirmed at staging time (not assumed)
- [ ] demo-seed `--dry-run` reviewed, output archived
- [ ] the relay/port-forward staged and reachable from the operator's browser
- [ ] Grafana reachable via `/grafana/` with the Keycloak SSO
- [ ] the telemetry stack enabled on THIS install (`ENABLE_OBSERVABILITY=1`
      profile or the chart's observability values)
- [ ] rollback path named in one line: `helm -n <ns> uninstall <release>`
      (the shared stack untouched — nothing to roll back on it)
