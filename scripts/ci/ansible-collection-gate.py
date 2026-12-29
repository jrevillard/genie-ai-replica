#!/usr/bin/env python3
# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The docs:validate collection gate — eight invariants of the collection
install, asserted rather than assumed (#3263; moved out of the job's
heredoc into scripts/ci/ by #3283, per the repo's gate convention).

The index is one line each; the rationale lives once, at the decision
point that enforces the invariant.

1. declared == installed (for the manifest that was used).
2. the fallback declares every collection the canonical one does.
3. the pins are the release commits their tags point at (github-gated).
4. the controller supports every PINNED collection.
5. a GALAXY entry whose floor the controller does not meet is
   REPORTED, not asserted.
6. the FALLBACK installs, on an ordinary day, into its own path.
7. the fallback's pins versus the release galaxy resolves TODAY are
   compared, and a difference is named.
8. on an ordinary day the two install paths' INSTALLED sets are
   compared, and a difference is REPORTED (#3282).

The job's before_script selects the manifest (canonical, falling back to
the git-pinned one on a galaxy endpoint failure) and writes its path to
/tmp/collections-manifest; this gate reads that pointer and proves the
install. The pytest twin is scripts/ci/test_ansible_collection_gate.py.
"""

import os
import pathlib
import re
import subprocess
import time

import yaml
from packaging.specifiers import SpecifierSet
from packaging.version import Version

from ansible.constants import COLLECTIONS_PATHS
from ansible.release import __version__ as ANSIBLE_VERSION

# The gate's inputs are the job's fixed contracts: the two manifests,
# the fallback's own collections path, and the pointer file the
# before_script writes. The pytest twin overrides these names.


CANONICAL_PATH = pathlib.Path("deploy/ansible/requirements.yml")
FALLBACK_PATH = pathlib.Path("deploy/ansible/requirements-git.yml")
# The fallback's own collections live in their OWN path: the
# manifest's install must not be disturbed by the verification
# below, and the verification must not be able to pass because of
# what the manifest's install left behind.
FALLBACK_ROOT = pathlib.Path("/tmp/fallback-collections")
COLLECTIONS_MANIFEST_PATH = pathlib.Path("/tmp/collections-manifest")

def run_with_retry(cmd, retry_timeout_expired, **run_kwargs):
    """Run `cmd`, retrying ONCE on a transport failure (#3281).

    The docs:validate probe decides github.com is reachable ONCE, and
    the calls that follow a PASSED probe are where a partial transient
    is treated as a manifest defect: a TLS reset or a dropped connection
    on one ls-remote renders as `the pinned repository is unreachable`,
    reds the MR with a message about a pin that is not implicated, and
    a manual rerun is the only repair. One retry bounds the cost at one
    extra attempt and keeps the verification coverage.

    A transport failure is OSError (the OS or git layer),
    CalledProcessError (git exited nonzero) and — only when
    `retry_timeout_expired` — subprocess.TimeoutExpired. The probe
    itself is NOT retried: its failure is the announced skip path,
    correct by design. A real defect found in the RESULT (the
    AssertionError release_commit raises on the tag comparison) is not
    a transport failure and is never retried.

    The verification install passes retry_timeout_expired=False: a hung
    clone already burned its 900 s bound, a retry doubles the stall for
    a failure mode a retry rarely repairs, and the TimeoutExpired
    message already names the failure mode.
    """
    attempts = 2
    for attempt in range(1, attempts + 1):
        try:
            return subprocess.run(cmd, **run_kwargs)
        except subprocess.TimeoutExpired as exc:
            if not retry_timeout_expired or attempt == attempts:
                raise
            notice = exc
        except (subprocess.CalledProcessError, OSError) as exc:
            if attempt == attempts:
                raise
            notice = exc
        print(
            f"transient transport failure on attempt {attempt} of "
            f"{attempts}: {type(notice).__name__}: {notice} - retrying "
            f"once in 5 s"
        )
        time.sleep(5)

def entries_of(manifest):
    """A manifest's entries: one reader for the format."""
    return {
        entry["name"]: entry
        for entry in yaml.safe_load(manifest.read_text())["collections"]
    }

def pins_of(text):
    """The pin of a git entry is `version: <sha> # <tag>`.

    This is a SECOND, text-level reader of the manifest on purpose:
    the release tag exists only in the YAML comment, which
    yaml.safe_load drops, and deriving it from MANIFEST.json would
    make the version==tag comparison tautological — the tag would
    be DEFINED as the installed version. The release-commit check
    would survive that: the upstream tag still has to point at the
    pinned sha.
    """
    pins = {}
    for block in re.split(r"(?m)^\s*-\s+name:\s*", text)[1:]:
        pin = re.search(r"version:\s*([0-9a-f]{40})\s*#\s*(\S+)", block)
        if pin:
            # The same key space as entries_of: the YAML name
            # without its quotes.
            pins[block.split()[0].strip("\"'")] = (
                pin.group(1),
                pin.group(2),
            )
    return pins

def release_commit(fqcn, entry, sha, tag):
    """The commit the release tag points at, or a named failure.

    The peeled ref (`^{}`) is that commit; the plain ref names the
    TAG OBJECT of an annotated tag, whose hash is never the release
    commit — so the plain ref is only a fallback for lightweight
    tags, and comparing against it would fail every annotated-tag
    pin (or accept a pin equal to the tag-object hash, on the wrong
    object).
    """
    source = entry.get("source")
    assert source, f"{fqcn} has no source"
    try:
        remote = run_with_retry(
            [
                "git",
                "ls-remote",
                "--tags",
                source,
                f"refs/tags/{tag}*",
            ],
            # A 60 s bound is cheap to retry even on a slow read.
            retry_timeout_expired=True,
            capture_output=True,
            text=True,
            check=True,
            timeout=60,
        ).stdout
    except (
        subprocess.CalledProcessError,
        subprocess.TimeoutExpired,
        OSError,
    ) as exc:
        detail = getattr(exc, "stderr", "") or ""
        if isinstance(detail, bytes):
            detail = detail.decode(errors="replace")
        detail = detail.strip()
        raise AssertionError(
            f"{fqcn}: could not read the {tag} tag from {source} "
            f"({detail or exc}) — the pinned repository is unreachable"
        ) from exc
    refs = {}
    for line in remote.splitlines():
        commit, _, ref = line.partition("\t")
        refs[ref] = commit
    tagged = refs.get(
        f"refs/tags/{tag}^{{}}", refs.get(f"refs/tags/{tag}")
    )
    assert tagged == sha, (
        f"{fqcn} is pinned at {sha} but the {tag} release commit is "
        f"{tagged} — the pin must be the commit the tag points at, "
        f"the one galaxy serves for that release"
    )

def installed_version(base, fqcn):
    """The version an installed collection's MANIFEST.json declares.

    `base` is the ansible_collections directory the install went to
    (the same convention as `root` below).
    """
    namespace, _, name = fqcn.partition(".")
    return yaml.safe_load(
        (base / namespace / name / "MANIFEST.json").read_text()
    )["collection_info"]["version"]

def requires_ansible_spec(base, fqcn):
    """A collection's (spec TEXT, SpecifierSet), or None.

    None means the collection declares no floor (no meta/runtime.yml,
    or no requires_ansible in it). An UNREADABLE spec is a named
    failure, not a skip. The text rides along because the messages
    interpolate it verbatim, the way the collection declares it.
    `base` is the ansible_collections directory, as in `root`.
    """
    namespace, _, name = fqcn.partition(".")
    runtime = base / namespace / name / "meta" / "runtime.yml"
    if not runtime.exists():
        return None
    spec = yaml.safe_load(runtime.read_text()).get("requires_ansible")
    if not spec:
        return None
    if isinstance(spec, list):
        spec = ",".join(spec)
    try:
        return spec, SpecifierSet(spec)
    except Exception as exc:
        raise AssertionError(
            f"{fqcn} declares an unreadable requires_ansible "
            f"({spec!r}): {exc}"
        ) from exc

def github_reachable():
    """Can this runner reach github.com? One cheap probe.

    The fallback installs from git, so both its verification and
    its release-commit check need github. They are SKIPPED when it
    is unreachable — a job built to survive one upstream outage must
    not become hostage to a second one — and the skip is announced.

    The probe asks for a repository the fallback does NOT use, so
    a renamed upstream (a real defect, which the install below must
    catch) is not mistaken for an outage of github itself.
    """
    try:
        subprocess.run(
            [
                "git",
                "ls-remote",
                "--exit-code",
                "-q",
                "https://github.com/ansible/ansible.git",
                "HEAD",
            ],
            capture_output=True,
            text=True,
            check=True,
            timeout=60,
        )
    except Exception:
        return False
    return True


def main():
    canonical = CANONICAL_PATH
    fallback = FALLBACK_PATH
    fallback_root = FALLBACK_ROOT

    canonical_entries = entries_of(canonical)
    fallback_text = fallback.read_text()
    fallback_entries = entries_of(fallback)

    # Invariant 2: the fallback declares every collection the canonical
    # one does. The fallback stands in for the canonical manifest, so a
    # collection added to the canonical and forgotten here would leave
    # the fallback installing a strictly smaller set — and the deploy
    # would break during the outage, in exactly the way the fallback's
    # own dependency comment warns about.
    undeclared = set(canonical_entries) - set(fallback_entries)
    assert not undeclared, (
        f"{canonical} declares {sorted(canonical_entries)} but {fallback} "
        f"is missing {sorted(undeclared)} — the fallback must declare "
        f"every collection the canonical one does"
    )
    for name, entry in fallback_entries.items():
        assert entry.get("type") == "git" and entry.get("source"), (
            f"{fallback} entry {name} is not a git source — the fallback "
            f"is installed with --offline, which never reaches galaxy"
        )

    # The fallback's pins are verified on every pipeline, not only when
    # the fallback was the manifest installed.
    fallback_pins = pins_of(fallback_text)
    # Coverage is asserted, not inferred: a pin the regex cannot parse
    # (a truncated sha, a tag instead of a sha, a missing release
    # comment) would otherwise be skipped in silence, and the tag lives
    # ONLY in that comment - so an unpinned entry is an unverified one.
    unpinned = set(fallback_entries) - set(fallback_pins)
    assert not unpinned, (
        f"{fallback} entries {sorted(unpinned)} have no "
        f"`version: <sha> # <tag>` pin - the release tag lives only in "
        f"that comment, so an entry without one cannot be verified"
    )
    # The OTHER direction of the same key space: a pin whose entry the
    # YAML reader never saw. Reachable when the manifest carries a
    # block scalar whose text contains a `- name:` line - the text
    # reader cannot tell whether that line is a comment. Without this
    # assert the phantom pin escapes every check in SILENCE: the loops
    # below walk the ENTRIES and look pins up, so nothing reads the
    # phantom again, and on an outage day invariant 7 is skipped too -
    # the gate would pass green with an unverified pin in the file.
    phantom = set(fallback_pins) - set(fallback_entries)
    assert not phantom, (
        f"{fallback} has pins for {sorted(phantom)} but declares no such "
        f"collection - the pins and the entries must name the same set"
    )

    manifest = pathlib.Path(
        COLLECTIONS_MANIFEST_PATH.read_text().strip()
    )
    manifest_text = manifest.read_text()
    entries = entries_of(manifest)
    declared = set(entries)
    pins = pins_of(manifest_text)
    # The canonical manifest ran when galaxy answered; the fallback ran
    # when it did not. Which one ran decides what still needs proving.
    canonical_used = manifest == canonical

    root = pathlib.Path(COLLECTIONS_PATHS[0]) / "ansible_collections"
    installed = {
        f"{entry.parent.name}.{entry.name}"
        for entry in root.glob("*/*")
        if entry.is_dir()
    }
    # Invariant 1: declared == installed. For a git source
    # ansible-galaxy takes the collection's NAME from the repo's own
    # metadata, not from the `name:` line in the manifest, so a wrong
    # name there installs something else silently — and the `cartesian`
    # probe in `script:` only proves community.general is present, so
    # nothing else would catch it.
    missing = declared - installed
    assert not missing, (
        f"{manifest} declares {sorted(declared)} but "
        f"{sorted(missing)} are not installed"
    )

    # Invariant 3 and 6: the pins are the release commits their tags
    # point at, and the fallback really installs.
    #
    # Both need github.com. When it is reachable they run on EVERY
    # pipeline - the pins because a mistyped SHA must not sit undetected
    # until the outage that uses it, and the install because the
    # fallback is exercised only while galaxy is down, so nothing else
    # would notice that it stopped installing (an unlisted dependency, a
    # mistyped source URL, a renamed upstream repo). When github is
    # unreachable both are SKIPPED, and the skip is announced: a job
    # built to survive one upstream outage must not become hostage to a
    # second one.
    #
    # The fallback is verified in its OWN path, so the manifest's own
    # collections are not disturbed by the check that stands in for the
    # outage they would be installed through. The check runs on EVERY
    # pipeline github is reachable from - not only when the canonical
    # manifest ran: on an outage day the before_script has already
    # installed the fallback into the DEFAULT path, where the resolver
    # can satisfy a missing dependency from what the canonical attempt
    # left behind, so an incomplete fallback manifest would install
    # green exactly when the fallback is the thing being relied on.
    github = github_reachable()
    if github:
        try:
            # The install's own output is a wall of git noise on
            # success, so it is captured and printed only when it
            # fails - then the failure is named, because "the
            # fallback does not install" is the one thing this
            # whole check exists to catch.
            run_with_retry(
                [
                    "ansible-galaxy",
                    "collection",
                    "install",
                    "--offline",
                    "--force",
                    "-p",
                    str(fallback_root),
                    "-r",
                    str(fallback),
                ],
                # A hung clone already burned its 900 s bound: the timeout
                # is not retried (see run_with_retry), the transport
                # failures are.
                retry_timeout_expired=False,
                check=True,
                capture_output=True,
                text=True,
                # The collections path is the fallback's own, so
                # the resolver cannot satisfy a missing dependency
                # from a collection the manifest's own install left
                # behind: the check has to fail on an INCOMPLETE
                # fallback manifest, and a leftover install would
                # hide exactly that.
                env={
                    **os.environ,
                    "ANSIBLE_COLLECTIONS_PATH": str(fallback_root),
                },
                # The install clones three upstream repositories, so
                # it is bounded: a hung clone must not stall the lint
                # stage until the job timeout.
                timeout=900,
            )
        except subprocess.TimeoutExpired as exc:
            # A timeout carries the partial output too: print it, so a
            # 900 s diagnosis does not start blind on WHICH clone hung.
            # On POSIX the exception attaches the streams as BYTES even
            # under text=True (the decode happens on the success path
            # only), so they are decoded here, the way release_commit
            # decodes its own stderr.
            for stream in (exc.stdout, exc.stderr):
                if isinstance(stream, bytes):
                    print(stream.decode(errors="replace"))
                else:
                    print(stream or "")
            raise AssertionError(
                f"the fallback install from {fallback} timed out after "
                f"{exc.timeout} s - a hung clone is not a verified fallback"
            ) from exc
        except subprocess.CalledProcessError as exc:
            print(exc.stdout or "")
            print(exc.stderr or "")
            raise AssertionError(
                f"the fallback install from {fallback} FAILED - the "
                f"fallback is the mechanism this job exists for, and "
                f"it must install"
            ) from exc
        verified = {
            f"{entry.parent.name}.{entry.name}"
            for entry in (fallback_root / "ansible_collections").glob("*/*")
            if entry.is_dir()
        }
        assert verified == set(fallback_entries), (
            f"the fallback install produced {sorted(verified)} but "
            f"{fallback} declares {sorted(fallback_entries)}"
        )
        # The reverse direction of invariant 2, on the INSTALLED sets
        # (#3282): on an ordinary day the verification install must
        # deliver the SAME collection set the canonical install did.
        # Invariant 2 covers a collection ADDED to the canonical manifest
        # and forgotten in the fallback; this names the reviewer's
        # scenario — a collection REMOVED from the canonical manifest but
        # left in the fallback — which would leave the outage-day path
        # installing a collection nobody declares any more. The declared
        # sets are deliberately different (the fallback names
        # community.library_inventory_filtering_v1, which galaxy provides
        # transitively), so the comparison uses the installed sets: both
        # are known only on an ordinary day (the canonical install does
        # not exist on an outage day), which is exactly when the
        # divergence would otherwise go unnoticed.
        #
        # It is REPORTED, not asserted, like invariants 5 and 7: the
        # canonical ranges resolve galaxy's NEWEST release, so the
        # difference can move from the galaxy side alone — a release that
        # gains or drops a runtime dependency — with no repo edit, and
        # hard-asserting it would red every unrelated merge request the
        # day upstream moves. A repo-side drift (the reviewer's scenario)
        # is still named on every pipeline until it is fixed.
        if canonical_used:
            extra = sorted(installed - verified)
            missing = sorted(verified - installed)
            if extra or missing:
                print(
                    f"::warning::the two install paths deliver DIFFERENT "
                    f"collection sets on this ordinary day: the canonical "
                    f"install produced {sorted(installed)} while the "
                    f"fallback verification produced {sorted(verified)} - "
                    f"a collection removed from one manifest but kept in "
                    f"the other, or a runtime dependency galaxy's newest "
                    f"release gained or dropped, drifts between the "
                    f"ordinary-day and the outage-day deploy"
                )
        # Invariant 4 for the PINNED collections, on every pipeline.
        # A pinned version does not move, so its floor is a stable
        # constraint; ansible-core only started EXCLUDING an
        # incompatible collection at install time in 2.21, and before
        # that the check was a load-time warning — so a controller below
        # the floor fails at run time on the deploy host, and here it
        # fails in the job instead. The declared loop below asserts the
        # floor only when the fallback was the manifest installed, so
        # without this a pin bumped to a release whose floor outruns the
        # controller would sit undetected until the outage day it
        # finally fires. The version and floor checks run here, over the
        # verification install, before the network loop: a local defect
        # fails before any ls-remote traffic.
        for fqcn, entry in sorted(fallback_entries.items()):
            tag = fallback_pins[fqcn][1]
            version = installed_version(fallback_root / "ansible_collections", fqcn)
            assert version == tag, (
                f"the fallback installed {fqcn} at version {version}, "
                f"but its pin names {tag}"
            )
            parsed = requires_ansible_spec(fallback_root / "ansible_collections", fqcn)
            assert parsed is None or parsed[1].contains(
                Version(ANSIBLE_VERSION).base_version
            ), (
                f"{fqcn} requires ansible{parsed[0]} but this job runs "
                f"ansible-core {ANSIBLE_VERSION}"
            )
        for fqcn, entry in sorted(fallback_entries.items()):
            sha, tag = fallback_pins[fqcn]
            release_commit(fqcn, entry, sha, tag)
    else:
        print(
            "::warning::github.com is unreachable - the fallback's "
            "release-commit pins and its own install were NOT verified in "
            "this pipeline. A job built to survive one upstream outage "
            "must not become hostage to a second one."
        )

    for fqcn in sorted(declared):
        namespace, _, name = fqcn.partition(".")
        path = root / namespace / name

        if entries[fqcn].get("type") == "git":
            assert fqcn in pins, (
                f"{fqcn} has no `version: <sha> # <tag>` pin in {manifest}"
            )
            tag = pins[fqcn][1]
            version = installed_version(root, fqcn)
            assert version == tag, (
                f"{fqcn} installed at version {version}, but its pin names "
                f"{tag}"
            )

        parsed = requires_ansible_spec(root, fqcn)
        if parsed is None:
            continue
        spec, supported = parsed
        if entries[fqcn].get("type") == "git":
            assert supported.contains(Version(ANSIBLE_VERSION).base_version), (
                f"{fqcn} requires ansible{spec} but this job runs "
                f"ansible-core {ANSIBLE_VERSION}"
            )
        elif not supported.contains(Version(ANSIBLE_VERSION).base_version):
            # Invariant 5: a GALAXY entry whose floor the controller
            # does not meet is REPORTED, not asserted — its version
            # moves with galaxy, so its floor moves too, and asserting
            # it would turn every unrelated merge request red the day
            # galaxy's newest release outruns this job's controller. A
            # GitLab annotation, not a bare print: it surfaces in the
            # merge request's pipeline view, where a line in a green
            # log does not. It does NOT reach the deploy hosts: the
            # operator's own install resolves the same newest release,
            # and below ansible-core 2.21 the floor is a load-time
            # warning there — the annotation names the drift where the
            # merge request is read, it does not prevent the deploy.
            print(
                f"::warning::{fqcn} requires ansible{spec} but this job runs "
                f"ansible-core {ANSIBLE_VERSION} - the collection does not "
                f"support this controller. ansible-core only excludes such a "
                f"collection at install time from 2.21; below that it is a "
                f"load-time warning, and the deploy host may be older still."
            )

    # Invariant 7: the fallback pins a DATE. The canonical range
    # resolves to galaxy's NEWEST release, so the two paths can serve
    # different releases of the same collection - the fallback is
    # usually BEHIND (a newer release shipped), but it can be AHEAD
    # (a pin bumped during the outage for a release galaxy has not
    # published again). The message states both versions and does not
    # say which one is newer; bumping the fallback's SHA stays a
    # deliberate edit. A pin the canonical install did not place is
    # NAMED too - a silent skip would be an unchecked drift.
    if canonical_used:
        for fqcn, (sha, tag) in sorted(fallback_pins.items()):
            namespace, _, name = fqcn.partition(".")
            path = root / namespace / name
            if not path.exists():
                print(
                    f"::warning::{fqcn} is pinned in the fallback at {tag} "
                    f"but the canonical install did not place it - the "
                    f"drift between the two install paths cannot be "
                    f"checked for it"
                )
                continue
            resolved = installed_version(root, fqcn)
            if resolved != tag:
                print(
                    f"::warning::galaxy resolved {fqcn} to {resolved} while "
                    f"the fallback pins {tag} - the two install paths serve "
                    f"different releases of this collection"
                )

    print(f"OK {sorted(declared)} from {manifest} on ansible-core {ANSIBLE_VERSION}")


if __name__ == "__main__":
    main()
