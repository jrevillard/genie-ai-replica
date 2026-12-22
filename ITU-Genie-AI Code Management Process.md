# ITU-GENIE.AI Code Management Process

**Project:** GENIE.AI
**Maintained by:** International Telecommunication Union (ITU)
**Repository:** `https://gitlab.com/international-telecommunications-union/genie-ai`
**Documentation site:** `https://international-telecommunications-union.gitlab.io/genie-ai/`
**Document Version:** 3.0
**Last Updated:** 2026-12-09

## Overview

This document defines how developers interact with the GENIE.AI repository: ITU maintainers, ITU developers, long-term third-party partners, and time-bound programme teams. It covers repository access, the branch model, protected branches, the merge-request process, releases, and the standards every contribution must meet.

The repository is hosted in the ITU GitLab.com group:

| Item | Value |
|---|---|
| GitLab host | `gitlab.com` |
| Group / project | `international-telecommunications-union/genie-ai` |
| Clone (HTTPS) | `https://gitlab.com/international-telecommunications-union/genie-ai.git` |
| Container registry | `registry.gitlab.com/international-telecommunications-union/genie-ai` |
| Documentation site | `https://international-telecommunications-union.gitlab.io/genie-ai/` |

Two collaboration models are supported:

1. **Long-term third-party partnerships** for sustained co-development.
2. **Time-bound programme teams** (challenge and pilot cohorts) working in isolated, protected branches for the duration of their programme.

Both models use the same protected-branch structure: every external party works in its own protected branch, can read everything, and can only reach `main` through a merge request approved by an ITU maintainer.

## Objectives

- **Code quality** — reviews, tests and documentation enforced before merge.
- **Repository integrity** — `main` is protected and only ITU maintainers can write to it.
- **Isolation without secrecy** — each external team writes only to its own branch, but can read all branches (open-source principle).
- **Scalability** — multiple teams work simultaneously without stepping on each other.
- **Upgradability** — third-party dependencies (OPEA, vLLM, TEI, ArangoDB) stay current and disclosed.

## Repository Structure

```
genie-ai/
├── api-gateway-solution/     # nginx + Kong gateway configuration
├── charts/                  # Helm charts (Kubernetes deployment)
├── components/              # Core applications
│   ├── gov-chat-backend/     # Node.js backend (BFF)
│   ├── gov-chat-frontend/    # Vue 3 frontend
│   ├── document-repository/ # Document service
│   ├── okf-server/          # Open Knowledge Format server
│   └── shared/              # Shared libraries (lib/)
├── configs/                 # Keycloak, Grafana, OTel configuration
├── deploy/                  # Ansible deployment automation
├── docs/                    # Internal engineering documentation
├── genie-ai-overlay/        # OPEA extensions (chatqna, dataprep, retriever, ...)
├── mobile/                  # Flutter mobile application
├── site/                    # Documentation site source (Hugo)
├── tests/                   # E2E, contract and config validation tests
├── CLA.md                   # Contributor License Agreement
├── CONTRIBUTING.md          # Contribution guidelines
├── STANDARDS.md             # Coding standards
├── THIRD_PARTY.md           # Third-party software disclosure
├── ITU-Genie-AI Code Management Process.md   # This document
├── docker-compose.yaml      # Single stack definition (Compose and Swarm)
├── env                      # Environment template (copy to .env)
└── package.json             # Root tooling dependencies
```

## Roles and Responsibilities

### ITU Maintainers (`main` owners)
- Own the `main` branch, `release/*` branches and release tags.
- Review and approve merge requests from all branches.
- Configure branch protection, project members and CI/CD.
- Create and protect third-party branches.
- Resolve conflicts and provide architectural guidance.
- Communicate significant changes to all third parties.

Maintainer seats are held by named ITU personnel (for example David Forden and Jerome Revillard). `main` remains locked down to this group.

### ITU Developers
- Work on feature branches in the same repository, opened from `main`.
- Submit merge requests to `main` for maintainer review.

### Long-Term Third-Party Partners
- Work on a dedicated protected branch (for example `noor-al-tafsir`).
- Contribute features, fixes and improvements within their branch.
- Cherry-pick relevant `main` changes into their branch.
- Submit merge requests for ITU maintainer review.

### Programme Teams (challenge / pilot cohorts)
- Work on an assigned protected team branch, for the duration of their programme.
- Contribute sector-focused solutions.
- May read all code from other teams.
- Submit merge requests to `main` for ITU maintainer review.

## Access Control and Protected Branches

The model is **deny-by-default with allow-by-exception**, implemented with GitLab protected branches.

### Requesting access

**All repository access requests are routed to the ITU team through GitLab.com.** Open an issue in the project (or contact the ITU team on GitLab) stating your organisation, the branch you need, and the GitLab.com handle of every person who needs access. The ITU team provisions the account, the group membership and the branch protection.

### Protection matrix

| Branch | Allowed to push | Allowed to merge |
|---|---|---|
| `main` | ITU Maintainers only | ITU Maintainers only |
| `release/*` | ITU Maintainers only | ITU Maintainers only |
| Third-party integration branch (`<party>`, `<sector>-<team>-branch`) | ITU Maintainers + that party's group | ITU Maintainers + that party's group |
| `*` (wildcard, deny-by-default) | ITU Maintainers only | ITU Maintainers only |
| Feature branches (`feature/*`, `fix/*`) | Their author | Their author |

| Access level | `main` | Own team branch | Other team branches |
|---|---|---|---|
| **ITU Maintainer** | Read, Write, Merge | Read, Write, Merge | Read, Write, Merge |
| **Team developer** | Read only | Read, Write | Read only |
| **Community contributor** | Fork + MR | Fork + MR | Fork + MR |

### Configuring it (GitLab.com)

1. **Create the groups** — one subgroup per external party or team under the project's parent, e.g. `Agriculture-AgriConnect-group`.
2. **Invite the groups** to the project with the **Developer** role (Project information > Members > Invite a group).
3. **Protect `main`** (Settings > Repository > Protected branches): allowed to push = **Maintainers only**, allowed to merge = **Maintainers only**.
4. **Protect the wildcard `*`**: same settings. Developers can then read everything but push nowhere by default.
5. **Protect each team branch** (`<sector>-<team>-branch`): allowed to push/merge = Maintainers **plus** that team's group.
6. **Protect integration branches for long-term partners** the same way (`noor-al-tafsir` and equivalents).

### Principles

- All Developer-role users can read every branch; team branches are not hidden.
- No direct push to `main` or `release/*` by anyone, including ITU developers.
- Force-pushing a shared branch is prohibited; `main`'s history is never rewritten.
- CI/CD variables and cloud environments are scoped per team where they are team-specific.

## Branching Model

GENIE.AI uses **trunk-based development with release branches** (see `docs/RELEASE.md`):

```
main (trunk)          ← integration, always releasable
  │
  ├── feature/<desc>  ← short-lived, MR to main
  ├── fix/<desc>      ← short-lived, MR to main
  ├── docs/<desc>     ← short-lived, MR to main
  ├── <party>         ← long-term third-party integration branch (protected)
  ├── <sector>-<team>-branch  ← programme team branch (protected)
  │
  └── release/X.Y     ← one per MAJOR.MINOR series
       ├── vX.Y.0     ← initial tag
       ├── vX.Y.1     ← PATCH, cherry-picked from main
       └── vX.Y.2     ← next PATCH, same branch
```

### Naming conventions

| Kind | Pattern | Example |
|---|---|---|
| Feature | `feature/<description>` | `feature/document-api` |
| Bug fix | `fix/<description>` | `fix/backend-auth` |
| Documentation | `docs/<description>` | `docs/repo-migration` |
| Third-party work | `<party>/<description>` | `noor-al-tafsir/add-search` |
| Third-party integration | `<party>` | `noor-al-tafsir` |
| Programme team | `<sector>-<team>-branch` | `agriculture-agriconnect-branch` |
| Release | `release/<MAJOR>.<MINOR>` | `release/2.1` |

## Development Workflow

### 1. Start from an issue

Create or claim a GitLab issue and classify it with the project label axes:

- `type::*` — `bug`, `enhancement`, `chore`, `task`
- `area::*` — the component (`backend`, `frontend`, `okf`, `deploy`, …)
- the work item's **native status** — the lifecycle state (`Backlog`,
  `Ready for dev`, `In progress`, `In review`, `Done`, `Won't do`,
  `Duplicate`, `Awaiting operator`, `Deferred`, `Optional`); one at a time.
  It is a FIELD, not a label, and it doubles as the open/closed state. The
  `status::*` labels are its retired predecessor — see
  [`.claude/rules/ISSUE-LABELS.md`](.claude/rules/ISSUE-LABELS.md).

### 2. Create the branch

ITU developers:

```bash
git checkout main
git pull origin main
git checkout -b feature/<description>
```

Long-term partners:

```bash
git checkout noor-al-tafsir
git pull origin noor-al-tafsir
git checkout -b noor-al-tafsir/<description>
```

Programme teams work directly on their protected team branch.

### 3. Stay current with `main`

Partners cherry-pick rather than merge:

```bash
git fetch origin
git log <party-branch>..origin/main --oneline
git cherry-pick <commit-hash>
# resolve conflicts, then:
git add <files>
git cherry-pick --continue
```

### 4. Commit

- One logical change per commit; reference the issue (`Refs #123`).
- Conventional prefixes are encouraged: `feat:`, `fix:`, `docs:`, `chore:`, `test:`.
- Never put a closing keyword (`Closes #123`) in a commit message. GitLab folds commit-message keywords into the squash close list and bypasses body-based gates. The closing keyword belongs in the **merge request description**.
- Ensure the CLA is accepted before pushing.

### 5. Test locally

Follow `STANDARDS.md` and `CONTRIBUTING.md` for per-component test commands, then push:

```bash
git push origin <branch>
```

## Merge Requests

### Creating an MR

```bash
glab mr create --target-branch main \
  --title "feat(component): short description" \
  --description "Closes #123"
```

Requirements:

- Target branch: `main` (or the team's integration branch for intra-team work).
- Description includes **`Closes #<iid>`** for the issue it resolves.
- Template sections completed: *What & why*, *How to test*.
- Pipeline green on the MR head.
- Branch rebased on the current `main` before review.

### Pipeline stages

`lint` → `test` → `config` → `build` → `scan` → (e2e, when runner capacity exists) → `promote`.

All stages are mandatory on `main`-bound MRs; JUnit reports are kept as artifacts.

### Review

ITU maintainers review typically within 2–3 business days, checking:

- Code quality against `STANDARDS.md`
- Functionality against the issue
- Test coverage and reliability
- Documentation updates
- Third-party disclosure in `THIRD_PARTY.md`
- CLA acceptance

Address feedback by pushing further commits and re-requesting review.

### Merge

- Only ITU maintainers merge to `main`.
- Merges to `main` are **squash merges**, keeping a linear history.
- The issue closes automatically when the MR body carries `Closes #<iid>`.
- The source branch is deleted after merge.

## Releases

See `docs/RELEASE.md` for the full procedure. Summary:

1. **MAJOR/MINOR** releases are cut from `main` into a new `release/X.Y` branch, then tagged `vX.Y.Z` (tag pipeline publishes the images).
2. **PATCH** releases are fixed on `main` first, then cherry-picked to `release/X.Y` and tagged there.
3. Every tag requires a `CHANGELOG.md` entry; CI validates it (`config:changelog`).
4. Breaking changes also require an entry in `docs/UPGRADE.md`.
5. Pre-release tags (`-alpha.N`, `-beta.N`, `-rc.N`) do not update the `latest` image tag.
6. Third parties may pull tagged releases into their branches.

Only ITU maintainers create tags and release branches.

## Third-Party Project Management

### Onboarding

Every new contributor must review and accept:

- `CLA.md` — mandatory before committing code
- `THIRD_PARTY.md` — dependency disclosure and licence rules
- `STANDARDS.md` — coding standards
- `CONTRIBUTING.md` — contribution guidelines
- This document

### Provisioning a partner

1. The ITU team creates the integration branch from `main`:

   ```bash
   git checkout main
   git checkout -b <party>
   git push origin <party>
   ```

2. The party's group is invited with the Developer role.
3. The branch is protected for that group (see *Access Control* above).
4. The party confirms everyone has signed the CLA.

### Provisioning a programme team

1. Create the team subgroup.
2. Invite it to the project with the Developer role.
3. Protect `main` and the wildcard `*` first, then the team branch for that group only.
4. Confirm CLA acceptance for every member.

### Ongoing communication

- Sync meetings (bi-weekly by default) for progress and integration.
- GitLab issues for tasks, with `type::*` / `area::*` labels.
- ITU maintainers document changes affecting third parties in the repository's root documentation.

## Conflict Resolution

Third parties attempt resolution first:

```bash
git fetch origin
git rebase origin/main
# resolve in the editor
git add <files>
git rebase --continue
```

For complex conflicts, schedule a joint debugging session with the ITU team. Architectural disagreements escalate to the technical leads and are documented in the issue.

## Quality Standards

- `STANDARDS.md` for code style, per language.
- Unit tests for every new behaviour; no reduction in coverage.
- Documentation updated in the same MR as the code.
- No secrets in the repository; `.env` is local and gitignored.
- Third-party dependencies declared in `THIRD_PARTY.md` before merge.

## Tools and Resources

- **Repository:** `https://gitlab.com/international-telecommunications-union/genie-ai`
- **Issue tracker:** `https://gitlab.com/international-telecommunications-union/genie-ai/-/issues`
- **Merge requests:** `https://gitlab.com/international-telecommunications-union/genie-ai/-/merge_requests`
- **Documentation site:** `https://international-telecommunications-union.gitlab.io/genie-ai/`
- **CLI:** `glab` authenticated against `gitlab.com`
- **Contact:** the ITU GENIE.AI team, via GitLab issues on the project

## Review and Updates

This process is reviewed quarterly or when the branch model changes. Proposed changes are discussed in sync meetings and recorded in GitLab issues. Updates are published in this document.
