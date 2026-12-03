# Pre-adoption dependency checklist

Every dependency a story introduces is cleared through this checklist BEFORE
it is accepted. It exists because a licence question discovered after a
deployment is a public-sector procurement problem, not a code problem.

The checklist is reusable: a later story that introduces a dependency runs the
same four gates and records its evidence in the same shape.

**This is a HUMAN procedure** (issue #2182). The offline gate that used to
enforce it — `scripts/dependencies/verify-dependency-licenses.py` and its CI
lane — was retired: the licence questions the gate answered are answered by
GitLab License Compliance, which reads the licences the dependency scan
reports and acts on them through the DPG deny-list rule. What the gate could
do and the surviving layer cannot — the per-package DEFAULTS audit (gate 2)
and the product-licence compatibility judgement (gate 4) — is what this
document now carries, and it carries it as a review, not as a script.

## When it applies

A story introduces a dependency when it adds a package to a requirements file,
a lock file, a package manifest, or an image. Bumping a version of a package
already in the tree re-runs the licence check (the licence can change between
versions) but not the defaults audit unless the new version changes the
package's behaviour.

## The four gates

1. **Exact-version licence verification (V07a).** Every pinned
   `name==version` must have a licence identified FOR THAT EXACT VERSION,
   with the source of the identification recorded. An unidentified licence
   (`NOASSERTION`, `UNKNOWN`, empty) counts as UNVERIFIED and BLOCKS. The
   two accepted sources, in order of preference:
   - the SPDX expression the publisher declares for that version;
   - the licence file read out of the artifact of that exact version (the
     sha256 of that file is the record).
   A coarse classifier ("BSD License", which does not say which variant) is
   not an identification: the package stays unverified until somebody reads
   the artifact.

2. **Defaults audit (NFR-2).** For every package: does it send telemetry by
   default, and does it export data to a cloud service by default? A package
   that does either by default cannot be adopted silently - the answer names
   the knob that turns it off, or the story states why the default is
   acceptable in a sovereign deployment.

3. **Release channel.** The release channel of the exact version is recorded.
   Anything that is not a stable release (a `0.x` line, a beta, a
   pre-release) carries an explicit operational-risk acceptance: what the
   risk is, why it is accepted, and what would make it revisited.

4. **Compatibility with the licence the product ships under.** The
   dependencies this product ships must be compatible with the licence the
   product itself ships under. A copyleft dependency in a product that
   claims a permissive licence is a redistribution question - it needs a
   decision, not a note.

## Where each gate is answered now

| Gate | Who answers it | Where |
|---|---|---|
| 1 — exact-version licence | GitLab License Compliance: the dependency scan reports each package's licence, and the DPG deny-list rule refuses a strong-copyleft or non-OSI licence at the merge request. | the project's dependency-scanning report; the per-lock scan lanes (`.gitlab-ci.yml`) |
| 2 — defaults audit | A HUMAN, per package, recorded in the disclosure record the story updates. | `docs/dependencies/<component>-dependency-evidence.json` |
| 3 — release channel | A HUMAN, same record: the release channel of the exact version, and an explicit risk acceptance for anything that is not a stable release. | same file |
| 4 — compatibility with the product licence | A HUMAN, at adoption: a copyleft dependency in a product that claims a permissive licence is a redistribution question. | the story, and the disclosure record |

The disclosure record survives the retirement of the gate: it is what
`THIRD_PARTY.md` points at for the exact-version licence of each package, and
a licence that was never read is not a disclosure. It is no longer enforced
by a script — the record is kept by the review below.

### Resolving a licence for a new pin

The exact-version licence and its source come from the publisher's own
metadata for that exact version:

```bash
# The SPDX expression the publisher declares for that exact version.
curl -s "https://pypi.org/pypi/<package>/<version>/json" \
  | python3 -c "import sys,json; d=json.load(sys.stdin)['info']; print(d.get('license_expression') or d.get('license'))"
```

When the publisher declares no expression, the licence file inside the
published artifact is the source — and the record carries the sha256 of that
file, because the proof is about a file of a given artifact, not about a
project page.

**The CI lanes must install the audited tree, not a floating pin list.** A
lane that names its own versions (a `pip install` line with a version
argument) introduces dependencies the record does not cover — the scan then
reports the runtime tree while the test surface is invisible.

## How a story uses it

1. Pin the tree (fully, so the audit covers what ships).
2. Resolve the licence of every new exact version and write the row into the
   disclosure record (`docs/dependencies/<component>-dependency-evidence.json`):
   the licence, its source, the release channel, and the defaults verdicts.
3. Check the tree is in the scanned surface: a pinned lock that no scan lane
   names is a tree whose licences nobody sees. The lane is one job per lock
   (`.gemnasium-agent-lock-base` and its siblings).
4. Disclose the dependencies in `THIRD_PARTY.md`.
5. Run the review: the defaults verdict of every new package is a human
   judgement, and the release channel of a non-stable version needs an
   explicit risk acceptance.

A story that introduces a dependency and skips this checklist has not met the
acceptance criteria of the epic it belongs to.
