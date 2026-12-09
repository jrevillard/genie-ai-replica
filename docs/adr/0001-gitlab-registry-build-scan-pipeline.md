# ADR 0001: GitLab Container Registry build + scan + promote pipeline

- **Status**: Accepted
- **Date**: 2026-06-22
- **Decision owners**: Jerome Revillard (architect), BMAD party-mode review (Winston / Amelia / Murat)

## Context

GENIE.AI ships 15 custom Docker images (frontend, backend, db-migrations,
document-repository, nginx, kong-config, 6 OPEA AI/ML services, postgres-init,
keycloak, keycloak-config, tempo-proxy). Until this change, those images were
built and pushed only to a **local Swarm registry** (`localhost:5000`) by Ansible
during deploy (`deploy/ansible/deploy.yml:501-538`). GitLab CI built the
frontend image ephemerally for E2E tests (`.gitlab-ci.yml:131`) but never
published anything.

The project's GitLab instance at the time (self-hosted, **17.5.2-ee**,
project ID 90) had the Container Registry feature enabled (it was empty
before this change). The project has since moved to GitLab.com
(`international-telecommunications-union/genie-ai`). We want every
MR / `main` commit / tag to publish all 15 images, scanned, to the GitLab
registry — and progressively retire the local Swarm registry.

### Constraints

- **CI runner is non-privileged**, hardened with a docker-socket-proxy (API
  filtering) on a tcp endpoint. E2E jobs run only on merge trains, and only
  when the project variable `E2E_ENABLED=1` is set (suspended since
  2026-11-03 — no e2e runner capacity; see §3).
- **Self-hosted GitLab at the time** (the project has since moved to
  GitLab.com) — the instance was not a trusted OIDC issuer for public
  Sigstore Fulcio.
- **Sovereign public-sector project** — roots of trust should be self-owned.

### The userns-remap × buildkit conflict (architectural finding)

The runner originally enabled `userns-remap` on the daemon for UID isolation.
Systematic debugging proved this is **fundamentally incompatible with every
container-based BuildKit mode**:

| BuildKit mode | Blocked by |
|---------------|-----------|
| docker-container driver (buildx default) | privileged container ↔ userns-remap ("privileged mode is incompatible with user namespaces") |
| rootless (standalone) | rootlesskit's nested userns (`newuidmap: write to uid_map failed`) |
| docker driver (in-daemon) | buildx refuses the docker driver on non-local (tcp) endpoints — only unix sockets qualify |

Every avenue was tested empirically (see git history: rootless, security_opt,
docker-container driver-opt, explicit docker context). The triangle
**userns-remap × socket-proxy-tcp × BuildKit features** is impossible — one
constraint must give. The decision (option 1) was to **disable userns-remap**:
it was the only constraint blocking modern BuildKit, and its marginal security
value is low given the socket proxy (API filtering) + dedicated runner VM
already provide isolation.

## Decision

Implement a 3-stage pipeline — `build` → `scan` → `promote` — using 2026
supply-chain best practices. Signing is deferred to phase 2.

### 1. Builder: docker buildx (docker-container BuildKit driver), native

With userns-remap disabled (see above), the buildx **docker-container driver**
runs its privileged BuildKit container without conflict. `build:image` uses
`docker buildx build --push` with the **registry cache backend**
(`--cache-to/--cache-from type=registry,mode=max`) — the modern path: supports
all BuildKit syntax (`--chmod`, `--mount`), multi-platform ready, efficient
layer caching. No `DOCKER_BUILDKIT` env manipulation (the daemon manages
BuildKit, on by default in Docker 23+; runner pinned to 28.x).

### 2. Flow: tmp/ quarantine namespace → scan → promote (digest)

```
build:image  → tmp/<image>:pending-<sha> (main/tag) | tmp/<image>:mr-<iid>-<sha> (MR)
     ↓
scan:image   → Syft SBOM + Trivy gate on tmp/<image>:<candidat>
     ↓
[e2e:integration on merge trains — pulls tmp/ candidate, runs --no-build]
     ↓
promote:image → cross-repo copy tmp/<image>@DIGEST → <image>:main / :main-<sha> / :vX.Y.Z / :latest
              → delete tmp/<image>:<candidat>
```

- Candidates live in a **separate `tmp/` namespace** (`registry.../genie-ai/tmp/<image>`).
  The real namespace (`genie-ai/<image>`) never holds orphan candidates — it
  holds the deployable tags plus the branch tags of past pipelines, which the
  registry cleanup policy reaps after 7 days (see the cleanup section below).
- Promotion is a **cross-repo copy by immutable digest** (blob-mount, no
  re-upload). The exact bytes scanned are the bytes deployed.
- E2E pulls the candidate from `tmp/` (`docker compose pull` + `up --no-build`)
  instead of rebuilding locally — tests validate the exact artifact promoted.
- Orphan `tmp/` tags (failed pipelines, abandoned MRs) are reaped by GitLab's
  native cleanup policy — see the last section of this ADR.

### 3. Promote ordering and the merge-train design

`promote` runs only on `main` and tags. E2E jobs run only on merge trains, so
promote on `main`/tag is gated by `scan` (stage ordering) and, when E2E is
enabled, by the **merge-train e2e having already validated the merged
content** — the standard GitLab merge-train guarantee.

**Suspended since 2026-11-03**: the train e2e jobs additionally require the
project CI/CD variable `E2E_ENABLED` to equal `"1"` (exact string — `true`
does not match). It is unset because there is no runner capacity for the
compose + Playwright stack, so **today code can reach `main` without any e2e
signal**; the remaining merge gate is lint + tests + build + scan + contract.
Restore the guarantee by setting `E2E_ENABLED=1` (no YAML change) once an
e2e runner lane exists.

### 4. SBOM: CycloneDX (from the GitLab template)

The GitLab Container Scanning template (`gtcs scan`) produces a CycloneDX SBOM
(`gl-sbom-*.cdx.json`) per image. On a tag pipeline, `release:create` archives
every image's SBOM with its container-scanning report, publishes the archive
as a generic package (`genie-ai-sbom/<tag>/`) and links it from the GitLab
Release: the copy of record for the EU CRA audit horizon, independent of the
pipeline artifacts' expiry. Phase 2 attaches the SBOM to the image itself via
`cosign attest`.

### 5. Signing: deferred to phase 2

Cosign signing is **not** in this MR. Rationale: a signature nobody verifies is
ceremony. Signing lands together with `cosign verify` at deploy time (Ansible),
in phase 2, so the signature is enforced — not decorative.

When phase 2 lands, the choice is **cosign key-based** (not keyless):
- Self-hosted GitLab is not a trusted OIDC issuer for public Sigstore Fulcio →
  keyless requires a self-hosted Sigstore stack (Fulcio + Rekor + CT log + TUF),
  a separate infrastructure initiative.
- Key-based achieves **SLSA L2** (signed provenance) with zero infrastructure.
- The private key lives in GitLab CI as a protected+masked variable; the public
  key is committed at `configs/cosign/cosign.pub` for deploy-time verification.
- Transparency log upload disabled (`--tlog-upload=false`) for sovereignty.

### 6. Scanning: GitLab official template + MR approval rule (blocking)

Scanning uses GitLab's **official Container Scanning template**
(`Jobs/Container-Scanning.gitlab-ci.yml`, analyzer `gtcs scan`) over each
candidate. The template produces the correct-schema report (GitLab security
dashboard + MR widget) + CycloneDX SBOM, and is **advisory** by default
(`allow_failure: true`).

**Blocking** on HIGH/CRITICAL is enforced by a **Merge Request approval rule**
(project setting) tied to the security report — the GitLab-native gate. Accepted
risks go into `vulnerability-allowlist.yml` (GitLab format), each entry governed
by a ticket + review date. This replaces the earlier custom `trivy --exit-code`
gate, which produced raw JSON that GitLab could not ingest (wrong schema).

## Alternatives considered

| Alternative | Status |
|-------------|--------|
| Keep userns-remap + find a working buildkit mode | **Impossible** — proven exhaustively (see conflict table above). |
| Disable userns-remap (chosen) | **Selected** — unblocks docker-container BuildKit; isolation retained via socket proxy + dedicated VM. |
| Disable socket proxy (unix socket direct) | Rejected — loses API filtering; would enable docker-driver BuildKit but weakens security. |
| Legacy builder (`DOCKER_BUILDKIT=0`) + Dockerfile rewrites | Rejected — deprecated builder (debt) + couples app code to infra limits. |
| BuildKit rootless | Rejected — needs nested userns, blocked by userns-remap (now moot since userns disabled, but docker-container is simpler). |
| External BuildKit service (remote driver) | Rejected — extra infra for a configurable limit. |
| Build → push → scan (no quarantine) | Rejected — anti-pattern: unscanned images under deployable tags. |
| Cosign keyless now | Deferred — requires self-hosted Sigstore stack, separate infra initiative. |

## Consequences

- **Positive**: 15 images published per pipeline; vulnerable images quarantined;
  SBOM artifacts for audit; deployable tags always point at scanned digests;
  local Swarm registry can be retired in phase 3.
- **Negative**: pipeline adds 3 stages of wall-clock time (build + scan +
  promote) per MR; BuildKit rootless adds a learning curve vs classic docker
  build; `needs:matrix` requires GitLab ≥15.9 (verified: 17.5.2-ee).
- **Mitigations**: BuildKit registry cache reduces rebuild cost after warm-up;
  matrix parallelizes the 15 images; interruptible: true on build/scan lets
  newer pipelines cancel stale ones.

## Phasing

- **This MR (phase 1)**: build + scan + SBOM + e2e-against-candidate + promote.
- **Phase 2a**: cosign sign stage (between e2e and promote) + SBOM attestation +
  `cosign verify` in promote before retag.
- **Phase 2b**: Ansible pulls from GitLab registry + `cosign verify` before
  `docker pull` at deploy.
- **Phase 3**: retire the local Swarm registry.
- **Phase 4 (sovereignty upgrade)**: self-hosted Sigstore for keyless
  identity-based signing (SLSA L3).

## References

- GitLab BuildKit docs: https://docs.gitlab.com/ci/docker/using_buildkit/
- GitLab Docker layer caching: https://docs.gitlab.com/ci/docker/docker_layer_caching/
- SBOM + Container Signing on GitLab CI (2026): https://www.bitslovers.com/sbom-supply-chain-security-gitlab-ci/
- SLSA framework: https://slsa.dev/
- Plan file: `/home/jerome/.claude/plans/snuggly-noodling-flamingo.md`

## Container Registry cleanup policy (replaces a CI purge job)

Candidate images build into a `tmp/` quarantine namespace
(`registry.../genie-ai/tmp/<image>:<candidat>`); promote copies them to the
real namespace. Orphan candidate tags (failed pipelines, abandoned MRs) are
reaped by GitLab's native **Container Registry cleanup policy** — server-side,
no CI job, no token. Applied on project 90 via the UI
(Settings → CI/CD → Container Registry → Cleanup policies):

- `enabled`: true
- `cadence`: `1d` (runs daily)
- `keep_n`: 5 (the 5 most recent deletion candidates are always kept, per repository)
- `name_regex` (delete): `.*` (every tag is a deletion candidate)
- `name_regex_keep`: `latest|v.*|release.*`
- `older_than`: `7d`

**Regex anchoring**: GitLab wraps keep/remove patterns with `\A...\Z`, so each
must match the **full** tag name. `release.*` catches `release-el-salvador` +
`release-el-salvador-<sha>` (NOT `release-*`, which in regex means `release` +
zero-or-more hyphens — a trap). `v.*` catches `vX.Y.Z` and `vX.Y-<sha>`.
`cache` is intentionally NOT kept: the build cache tag is rewritten on every
build, so active images keep fresh cache automatically; cache for an image not
built in 7d is stale and safe to reap (self-healing on next build).

**What survives** (per repository): `latest` (GitLab excludes it before the
rules apply, even without the regex), the `v*` release tags, the `release*`
branch tags, and — via `keep_n` — the 5 most recent deletion candidates.

**What is purged** (older than 7d and not among those 5): every branch tag —
`main`, `main-<sha>`, `dev-el-salvador` and its `-<sha>` variants,
`docs-*`, `feat-*`, `bmad-loop-*`, `ci-test-*` — plus the candidate tags
(`pending-*`, `mr-*`) and the stale `:cache` tags. **The rolling branch tags
`main` and `dev-el-salvador` are meant to be purged**: they are re-created by
the next pipeline on that branch, so a deployment must use a tag that exists at
deploy time.

**Deploy consequence**: `genie_ai_global_tag` defaults to `main`
(`deploy/ansible/tasks/deploy-shared-facts.yml`) → deploying from `main`
requires a main pipeline in the last 7 days. The release branch is covered
indefinitely by `release.*`; for a reproducible deploy, use the SHA-pinned
`release-el-salvador-<sha>` (also kept by `release.*`).

**How GitLab applies the rules** (docs order, worth knowing when a tag
survives a run): collect the repository's tags → exclude `latest` → keep only
the tags matching `name_regex` → exclude `name_regex_keep` → exclude tags
without a manifest → order by creation date → exclude the `keep_n` most recent
→ exclude tags younger than `older_than` → exclude protected and immutable
tags → delete what is left. A run may leave tags behind (the execution is
time-limited on GitLab.com); the next run picks them up.

---

## Addendum 2026-07-31 — Promote-stage scan report rewrite (MR !259)

**Context**: CVE remediation (MR !258) revealed 3,339 orphaned container
scanning findings from deleted tmp/ image digests.

**Change**: Scan outputs `gl-scan-tmp.json` (not ingested). Promote downloads
this file, rewrites image names from `tmp/<image>:<candidate>` →
`<image>:<primary-tag>`, and publishes `gl-container-scanning-report.json` with
`artifacts:reports:container_scanning`. Primary tag derived from `FINAL_TAGS`
(e.g. `main-<sha>`, `v2.1.0`, `vX.Y-<sha>`).

**Gate mechanism**: the blocking gate is the security approval policy
(`.gitlab/security-policies/policy.yml` in the security policy project
`international-telecommunications-union/genie-ai-security-policy-project`, `scan_finding` / `container_scanning`),
not `trivy --exit-code 1`. Scan jobs are `allow_failure: true`.

One `scan_finding` rule covers the four scanners (`sast`, `dependency_scanning`,
`secret_detection`, `container_scanning`) with `vulnerabilities_allowed: 0` on
newly-detected HIGH/CRITICAL — zero tolerance, not a budget. The policy declares
`fallback_behavior: {fail: open}`: container scanning only runs for the images a
merge request touches, so when the source pipeline has no container scan to
compare against the target, the policy is **skipped** (no approval demanded)
instead of blocking the merge request. A real violation — a newly-detected
HIGH/CRITICAL finding — still fails the policy and demands a maintainer
approval.

**Regex**:
```bash
PRIMARY_TAG="${FINAL_TAGS%% *}"
sed "s|tmp/${IMAGE_NAME}:[^\"() ]*|${IMAGE_NAME}:${PRIMARY_TAG}|g" \
  gl-scan-tmp.json > gl-container-scanning-report.json
```

