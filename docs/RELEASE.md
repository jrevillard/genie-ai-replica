# Release Process

This document describes how to release a new version of GENIE.AI.

- [1. Versioning](#1-versioning)
- [2. Branching Model](#2-branching-model)
- [3. Changelog](#3-changelog)
- [4. Release Workflow](#4-release-workflow)
- [5. Pre-releases](#5-pre-releases)
- [6. PATCH Releases](#6-patch-releases)
- [7. Checklist](#7-checklist)
- [8. References](#8-references)

## 1. Versioning

GENIE.AI follows [Semantic Versioning 2.0.0](https://semver.org/spec/v2.0.0.html).

### Tag Format

All releases are created by pushing a Git tag. Tags use a `v` prefix:

```
v<MAJOR>.<MINOR>.<PATCH>
```

Examples: `v2.0.0`, `v2.1.0`, `v2.1.1`

The `v` prefix is **mandatory** — the GitLab Container Registry cleanup policy preserves
tags matching `v.*`. Tags without the prefix may be deleted.

### When to Bump Each Number

| Bump | When |
|------|------|
| **MAJOR** | Breaking changes: API incompatibility, removed endpoints, schema changes requiring re-ingestion |
| **MINOR** | New features, new services, new configuration options — fully backward-compatible |
| **PATCH** | Bug fixes, security patches, dependency bumps — no new features, no breaking changes |

### Pre-release Tags

Pre-release versions use a hyphenated suffix:

```
v<MAJOR>.<MINOR>.<PATCH>-<label>.<N>
```

Labels: `alpha`, `beta`, `rc` (release candidate).

Examples: `v2.0.0-alpha.1`, `v2.0.0-beta.2`, `v2.0.0-rc.1`

The CI pipeline detects pre-release tags and does **not** update the `latest` Docker tag.
See [Section 5 — Pre-releases](#5-pre-releases).

### What Gets Versioned

The deliverables are the set of Docker images and the SBOM bundle. Each Git
tag produces 18 Docker images tagged with the version number in the
[GitLab Container Registry](https://gitlab.com/international-telecommunications-union/genie-ai/container_registry). The same tag also publishes the SBOM bundle
(`genie-ai-sbom-vX.Y.Z.tar.gz` and its `.sha256`) as a generic package that
does not expire, linked from the GitLab Release.

Component-level versions in `package.json`, `pyproject.toml`, and `pubspec.yaml` are
**informational only** — nothing is published to npm, PyPI, or pub.dev.

## 2. Branching Model

GENIE.AI uses [Trunk-Based Development](https://trunkbaseddevelopment.com/).

```
main (trunk)         ← all development, always deployable
  │
  ├── feature/foo    ← short-lived, merged via MR
  ├── fix/bar        ← short-lived, merged via MR
  │
  └── release/2.1    ← one branch per MAJOR/MINOR series
       │
       ├── v2.1.0    ← initial tag
       ├── v2.1.1    ← PATCH via cherry-pick from main
       └── v2.1.2    ← next PATCH, same branch
```

### `main` — The Trunk

- Single source of truth. All development merges here through Merge Requests.
- Always in a deployable state — CI runs on every commit: lint → test → config → build → scan → promote.
- Tags are **never** created on `main` once a `release/X.Y` branch exists for that series.

### `release/X.Y` — Version Release Branches (STRICT naming)

- **Naming is strict: `release/<MAJOR>.<MINOR>` with digits only.** Example: `release/2.1`.
  Any `release/` branch that does NOT match `release/[0-9]+.[0-9]+` is a deployment
  branch (e.g. `release/el-salvador`), not a version release branch, and follows
  different rules (see §2.1).
- **One branch per MAJOR/MINOR version.** Created from `main` at the start of the
  release process.
- **Never commit directly to a release branch.** Fixes land on `main` first,
  then are cherry-picked.
- Tags: `v2.1.0`, `v2.1.1`, `v2.1.2`... all on `release/2.1`.
- CI promotes images as `vX.Y-<sha>` and `vX.Y` (moving tags), plus `latest` for stable releases.
- Abandoned when the next MINOR release replaces it (no merge back to `main`).

### `release/<name>` — Deployment Branches

- Branches matching `release/*` but NOT `release/[0-9]+.[0-9]+` (e.g. `release/el-salvador`,
  `release/staging`).
- **Not version branches** — no `v` prefix in Docker tags, no `latest` tag update.
- CI promotes images as `release-<name>-<sha>` and `release-<name>` (the branch name
  with `/` replaced by `-`).
- Follow the same rebase-on-main workflow as version branches.

### Feature Branches

- Named `feature/<description>` or `fix/<description>`.
- Short-lived: merged to `main` within a few days, never linger.
- Use [git worktrees](https://git-scm.com/docs/git-worktree) for isolation.

### Never Commit Directly to `main`

All changes go through Merge Requests. Direct pushes to `main` and `release/*` are
blocked by branch protection rules.

## 3. Changelog

GENIE.AI maintains a `CHANGELOG.md` at the repository root, following
[Keep a Changelog 2.0.0](https://keepachangelog.com/en/2.0.0/).

### Format

Every release has a version entry with the release date in ISO 8601 format:

```markdown
## [2.0.0] - 2026-07-27
```

Changes are grouped under one of six types:

| Section | Purpose |
|---------|---------|
| `### Added` | New features |
| `### Changed` | Changes in existing functionality |
| `### Deprecated` | Features that will be removed in a future version |
| `### Removed` | Features removed in this version |
| `### Fixed` | Bug fixes |
| `### Security` | Vulnerability fixes |

### Breaking Changes

Mark breaking changes with a `**Breaking:**` prefix inside the entry:

```markdown
### Changed

- **Breaking:** The `/api/chat` endpoint now requires an `Accept-Language` header.
```

For each release containing breaking changes, update `docs/UPGRADE.md`
with migration steps between versions (see [UPGRADE.md](UPGRADE.md)).

Do not collect breaking changes in a separate section — keep them with their type.

### The `[Unreleased]` Section

Keep an `[Unreleased]` section at the top of the changelog. All changes merged to
`main` go here. When cutting a release, rename `[Unreleased]` to the new version,
then add a fresh empty `[Unreleased]` section.

### Reference Links

At the bottom of the file, resolve each version heading as a reference link:

```markdown
[Unreleased]: https://gitlab.com/international-telecommunications-union/genie-ai/-/compare/v2.0.0...main
[2.0.0]: https://gitlab.com/international-telecommunications-union/genie-ai/-/compare/v1.0.0...v2.0.0
[1.0.0]: https://gitlab.com/international-telecommunications-union/genie-ai/-/tags/v1.0.0
```

### Guiding Principles

- Changelogs are for **humans**, not machines.
- Every version gets an entry. No exceptions.
- List the latest version first.
- Describe changes from the **user's or deployer's perspective** — what do they
  need to know or do? Omit internal refactoring, CI pipeline changes, linting,
  test additions, and tooling tweaks. "Added Mailpit for CI testing" is noise;
  "File size limit reduced to 50 MB" matters.
- **Curate aggressively.** 684 commits since the last release ≠ 684 changelog
  entries. Merge related changes, drop internal-only items.
- Group changes under `Added`, `Changed`, `Deprecated`, `Removed`, `Fixed`,
  or `Security`.
- Write for non-native English speakers: clear, short sentences.
- Do **not** include branch names, issue tracker IDs in section headers, or
  internal implementation details in the changelog text.
- **MR references:** include MR/issue numbers only in `Security` and `Fixed`
  sections, where each entry maps to a specific, traceable fix. Do not add
  MR numbers to `Added` or `Changed` — features span multiple MRs and linking
  just one is misleading. Example: `(#422)` is correct for a security fix;
  no reference for "Keycloak OIDC authentication" (20+ MRs).

## 4. Release Workflow

A release requires a few manual actions — everything else is automated by CI:

1. **Gather and write changelog** (review MRs/commits, write Keep a Changelog entries)
2. **Create the release branch** (`release/X.Y`)
3. **Tag and push** (`git tag vX.Y.Z && git push`) ← triggers full CI pipeline

### 4.1 Create the Release Branch

1. **Ensure CI is green on `main`.** Check the
   [latest pipeline](https://gitlab.com/international-telecommunications-union/genie-ai/-/pipelines?ref=main).

2. **Gather changes since the last release.** Do not rely on `[Unreleased]`
   alone — it may be empty or incomplete. Review merged MRs and commits since
   the last tag:

   The source depends on the release type:

   **MAJOR/MINOR (from `main`):** all changes on `main` since the last release
   branch was created. Tags live on `release/*` branches, not on `main`, so use
   the merge-base between `main` and the most recent release branch:
   ```bash
   LAST_REL=$(git for-each-ref --sort=-creatordate --format='%(refname:short)' refs/remotes/origin/release/ | head -1)
   BASE=$(git merge-base main "${LAST_REL:-main}")
   git log ${BASE}..main --oneline --no-merges
   ```

   **PATCH (from `release/X.Y`):** only changes on that branch since its last tag:
   ```bash
   LAST_TAG=$(git describe --tags --abbrev=0 release/X.Y 2>/dev/null)
   git log ${LAST_TAG}..release/X.Y --oneline --no-merges
   ```

   For MR-level context on GitLab:
   ```bash
   glab api "projects/:id/merge_requests?state=merged&updated_after=$(git log -1 --format=%aI $BASE)&per_page=50"
   ```

3. **Write the changelog entries.** Keep a Changelog format: describe what
   changed, for whom, and why — not a list of commit messages. Group under
   `Added`, `Changed`, `Deprecated`, `Removed`, `Fixed`, `Security`. Mark
   breaking changes with `**Breaking:**`.
   See `CHANGELOG.md` for the current format and recent examples.

4. **Decide the version number.** Use the rules in [Section 1](#1-versioning).
   Breaking changes → MAJOR, new features → MINOR, only fixes → PATCH.

5. **Update the changelog on `main`.** Rename `[Unreleased]` to the new version,
   add the date, and update the reference links at the bottom:

   ```markdown
   ## [2.1.0] - 2026-07-28
   ```

   Then add a fresh `[Unreleased]` section at the top. Merge this via MR.

   **Open the release section with a summary**, before the first `###`
   subsection: one short paragraph saying what the release introduces, and one
   naming the breaking changes with a link to the upgrade guide **pinned to the
   tag**. The GitLab Release notes are extracted verbatim from this section by
   the `release:create` job, so the summary is what a deployer reads first — a
   section of 200+ entries without a digest is not a release note. The extractor
   cuts at the first line that starts with `[`, so never wrap the text in a way
   that puts a markdown link at the start of a line.

6. **Create the release branch from `main`:**

   ```bash
   git checkout main
   git pull origin main
   git checkout -b release/2.1
   git push origin release/2.1
   ```

   This branch will hold the entire 2.1.x series. All PATCH releases
   (`v2.1.1`, `v2.1.2`, ...) will be tagged from this branch.

### 4.2 Tag and Push

**This is the only manual step.** Creating and pushing the Git tag triggers
everything else — CI builds, scans, promotes Docker images, and creates the
GitLab Release. You do not need to touch Docker, the Container Registry, or
the GitLab Releases UI.

From the release branch:

```bash
git checkout release/2.1
git pull origin release/2.1
git tag v2.1.0
git push origin v2.1.0
```

Pushing the tag triggers the full CI pipeline:

```
git tag push
  → lint + test + config (includes changelog validation)
  → build (18 images, tmp/ namespace)
  → scan (Trivy + Syft SBOM)
  → e2e (skipped for tag pipelines)
  → promote (tmp/ → stable namespace, tags: v2.1.0 + latest)
  → release (GitLab Release created from changelog; SBOM bundle published and linked)
```

Docker tag summary:

| Git tag | Docker tags |
|---------|-------------|
| `v2.1.0` | `v2.1.0`, `latest` |
| `v2.1.1` | `v2.1.1`, `latest` (updated) |
| `v2.1.0-rc.1` | `v2.1.0-rc.1` only (pre-release, no `latest` update) |
| Branch push (`release/2.1`) | `v2.1-{sha}`, `v2.1` (moving) |

### 4.3 Verify the Release

1. **Check the pipeline** at
   [CI/CD → Pipelines](https://gitlab.com/international-telecommunications-union/genie-ai/-/pipelines).

2. **Verify Docker images** in the
   [Container Registry](https://gitlab.com/international-telecommunications-union/genie-ai/container_registry).
   All 18 images should have the `v2.1.0` tag — and the dataprep-arango,
   retriever-arango and reranker repositories additionally `v2.1.0-slim`
   (different digest): 21 image variants per release.

3. **Verify the GitLab Release** at
   [Deploy → Releases](https://gitlab.com/international-telecommunications-union/genie-ai/-/releases).
   It links the SBOM bundle (`genie-ai-sbom-v2.1.0.tar.gz`: the CycloneDX SBOM
   and the container-scanning report of every released image, with checksums).

4. **Verify `latest` tag** (stable releases only):
   ```bash
   docker pull registry.gitlab.com/international-telecommunications-union/genie-ai/genie-ai-frontend:latest
   docker inspect registry.gitlab.com/international-telecommunications-union/genie-ai/genie-ai-frontend:latest | jq '.[0].RepoDigests'
   ```
   The `latest` digest should match the `v2.1.0` digest.

### 4.4 Deploy

Deployment is handled separately via Ansible. See `deploy/ansible/README.md` for
the full deployment documentation.

To deploy a specific version:

```yaml
# In group_vars/<environment>/vars.yml
genie_ai_image_tag: "v2.0.0"
```

Or override per-service images as needed.

## 5. Pre-releases

Pre-releases let you test a version before declaring it stable. Use them for
major releases with significant changes, new infrastructure, or when multiple
teams need to coordinate testing.

### Pre-release Lifecycle

```
alpha → beta → rc → stable
```

| Stage | Purpose | Example |
|-------|---------|---------|
| **alpha** | Internal testing, known issues expected | `v2.0.0-alpha.1` |
| **beta** | Broader testing, feature-complete | `v2.0.0-beta.1` |
| **rc** | Release candidate, production validation | `v2.0.0-rc.1` |

### Tagging a Pre-release

```bash
git tag v2.0.0-alpha.1
git push origin v2.0.0-alpha.1
```

### CI Behavior for Pre-releases

The CI promote job detects the `-alpha`, `-beta`, or `-rc` suffix and:

- Tags the images with the exact version: `v2.0.0-alpha.1`
- Does **NOT** update the `latest` Docker tag

This ensures `latest` always points to the most recent **stable** release.

Add a `## [X.Y.Z-alpha.N]` entry in `CHANGELOG.md` before tagging. The CI pipeline
(`config:changelog` job) validates its presence for every version tag including
pre-releases.

### Deploying a Pre-release

Never use `latest` for pre-releases. Pin the exact tag:

```yaml
genie_ai_image_tag: "v2.0.0-rc.1"
```

### Promoting to Stable

When the pre-release cycle is complete and the version is ready:

```bash
# Tag the same commit as the last pre-release
git checkout v2.0.0-rc.1
# Verify you are on the right commit:
git log -1 --format="%H %s" v2.0.0-rc.1
git tag v2.0.0
git push origin v2.0.0
```

The stable tag triggers a new promote that updates `latest`.

## 6. PATCH Releases

A PATCH release (`v2.1.0` → `v2.1.1`) ships bug fixes to the current release
without pulling in new features from `main`.

### Cherry-Pick Flow

Development always happens on `main`. The release branch only receives cherry-picks.

```
main (trunk)                     release/2.1
    │                                 │
    ├── feature/new-stuff             ├── v2.1.0 (initial tag)
    ├── fix/bug-123 (MR)              │
    │   └── cherry-pick ──────────→   ├── v2.1.1 (PATCH)
    ├── feature/other                 │
    ├── fix/bug-456 (MR)              │
    │   └── cherry-pick ──────────→   ├── v2.1.2 (PATCH)
    └── ...                           └── ...
```

### Step-by-Step

> Fixes are developed and merged on `main` through the normal MR workflow.
> This runbook starts when the fixes are already on `main` and a PATCH release
> needs to be cut from them.

1. **Identify the commits on `main` since the last tag.** Decide at each release
   which commits to cherry-pick — it is not a fixed rule. Review the commits and
   pick what belongs in the PATCH (bug fixes, security, deployer-visible changes).
   Drop internal-only changes (CI tooling, linting, refactoring) and unrelated
   features.

   ```bash
   LAST_TAG=$(git describe --tags --abbrev=0 release/2.1 2>/dev/null)
   git log ${LAST_TAG}..main --oneline --no-merges
   ```

2. **Prepare the changelog in a dedicated MR on `main` (first).** As for any
   release, the changelog is written in a dedicated MR on `main`, before any
   cherry-pick. This is the same mechanism as §4.1 step 5: rename `[Unreleased]`
   to the new PATCH version, add the entries, add a fresh `[Unreleased]`, merge
   via MR.

   ```markdown
   ## [2.1.1] - 2026-07-28

   ### Fixed

   - Fix description cherry-picked from main.
   ```

3. **Cherry-pick to the release branch.** Work on a dedicated branch (e.g.
   `prepare-2.1.1`) for easy revert, then cherry-pick the selected commits:

   ```bash
   git worktree add /tmp/release-prep -b prepare-2.1.1 release/2.1
   git cherry-pick <commit-sha-from-main>...
   ```

   Cherry-pick commits in chronological order so they apply cleanly. Resolve
   conflicts by analyzing. If a cherry-pick touches `CHANGELOG.md` (e.g., `main`
   has entries not present on the release branch), resolve manually: keep the
   release branch's changelog intact and re-apply only the fix's changelog line.

4. **Finalize the changelog on the release branch.** The changelog cherry-pick
   brings the `[2.1.1]` section already renamed (copy of `main`). Verify it is
   coherent on the release branch:

   ```markdown
   ## [2.1.1] - 2026-07-28

   ### Fixed

   - Fix description cherry-picked from main.
   ```

   Remove the same entry from the `[Unreleased]` section on the release branch
   to avoid duplication. Update the reference links at the bottom.

5. **Merge and tag from the release branch.** First merge the preparation branch
   into `release/2.1` (via MR), then tag:

   ```bash
   git checkout release/2.1 && git pull origin release/2.1
   git merge prepare-2.1.1        # or merge via MR
   git tag v2.1.1
   git push origin release/2.1 v2.1.1
   ```

   Note: `git push origin <branch> <tag>` pushes both the cherry-pick commit and
   the tag. Section 4.2 only pushes the tag because the branch commit already existed
   on the remote from step 4.1.

6. **Deploy** with the new PATCH tag.

   The tag triggers the same CI pipeline as the initial release: build → scan → promote.
   The promote job tags Docker images as `v2.1.1` and updates the `latest` Docker tag
   to point to this release (it's a stable tag, not a pre-release).

### Urgent Hotfixes

Follow the same flow. The only difference is speed: skip non-essential CI steps
if the pipeline allows it, and coordinate with deployers to fast-track the rollout.

### Why Cherry-Pick From Main?

Cherry-picking from `main` (instead of branching from the tag) keeps `main` as
the single source of truth. The fix lives on `main` forever — the cherry-pick
on the release branch is a deployment artifact, not the canonical change.
This avoids merge conflicts and divergence when the release branch is eventually
abandoned.

## 7. Checklist

Copy this checklist into the release MR or issue.

### Preparation

- [ ] CI pipeline green on `main` before creating the release branch
- [ ] `CHANGELOG.md` updated: `[Unreleased]` renamed to `[X.Y.Z]` with date
- [ ] Release section opens with a summary and the upgrade-guide link (pinned to the tag)
- [ ] Breaking changes marked with `**Breaking:**` in changelog
- [ ] `docs/UPGRADE.md` updated with migration steps for each breaking change
- [ ] Fresh `[Unreleased]` section added
- [ ] Reference links at bottom of changelog updated
- [ ] Version number follows SemVer rules

### Tagging

- [ ] Git tag created with `v` prefix: `vX.Y.Z`
- [ ] Tag pushed: `git push origin vX.Y.Z`
- [ ] For pre-release: tag includes `-alpha.N`, `-beta.N`, or `-rc.N`

### Verification

- [ ] CI pipeline passed (lint → test → config → build → scan → promote → release)
- [ ] All 18 Docker images tagged with the new version in Container Registry
      (plus the 3 `-slim` variants on dataprep-arango, retriever-arango and
      reranker)
- [ ] GitLab Release created with changelog content and the SBOM bundle link
- [ ] `latest` Docker tag updated (stable releases only — skip for pre-releases)
- [ ] Dry-run deployment with the new tag succeeds

### Communication

- [ ] Release announced in the project channel
- [ ] Release notes shared with deployers (if separate from changelog)
- [ ] Documentation site updated if release includes user-facing changes

## 8. References

- [Semantic Versioning 2.0.0](https://semver.org/spec/v2.0.0.html)
- [Keep a Changelog 2.0.0](https://keepachangelog.com/en/2.0.0/)
- [Trunk-Based Development](https://trunkbaseddevelopment.com/)
- [GitLab Container Registry](https://gitlab.com/international-telecommunications-union/genie-ai/container_registry)
- [GitLab CI Pipeline](https://gitlab.com/international-telecommunications-union/genie-ai/-/pipelines)
- [Ansible Deployment](../deploy/ansible/README.md)
- [CI Build/Scan/Promote ADR](adr/0001-gitlab-registry-build-scan-pipeline.md)
