#!/usr/bin/env python3
# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""Unit tests for the docs:validate collection gate (#3283).

The gate proves the collection install's invariants; this twin
exercises its readers, its helpers and its verdicts OFFLINE — the way
its siblings (test_chart_version_check.py, test_values_schema_bools_check.py)
do — instead of mutation-testing-by-hand against a live 503 galaxy.

The gate's inputs are module-level path constants the tests override
(CANONICAL_PATH, FALLBACK_PATH, FALLBACK_ROOT, COLLECTIONS_MANIFEST_PATH,
COLLECTIONS_PATHS, ANSIBLE_VERSION); the flow verdicts monkeypatch
github_reachable and the verification install's subprocess call, so no
test touches github.com, galaxy or ansible-galaxy.
"""

import importlib.util
import json
import subprocess
from pathlib import Path

import pytest

SCRIPT = Path(__file__).with_name("ansible-collection-gate.py")
REPO_ROOT = Path(__file__).resolve().parents[2]


@pytest.fixture()
def gate():
    spec = importlib.util.spec_from_file_location("ansible_collection_gate", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


# --- the readers -----------------------------------------------------------

def test_entries_of_parses_the_shipped_manifests(gate):
    canonical = gate.entries_of(REPO_ROOT / "deploy/ansible/requirements.yml")
    fallback = gate.entries_of(REPO_ROOT / "deploy/ansible/requirements-git.yml")
    assert set(canonical) == {"community.docker", "community.general"}
    assert set(fallback) == {
        "community.docker",
        "community.general",
        "community.library_inventory_filtering_v1",
    }


def test_pins_of_reads_the_release_pins(gate):
    pins = gate.pins_of((REPO_ROOT / "deploy/ansible/requirements-git.yml").read_text())
    assert set(pins) == {
        "community.docker",
        "community.general",
        "community.library_inventory_filtering_v1",
    }
    for sha, tag in pins.values():
        assert len(sha) == 40 and all(c in "0123456789abcdef" for c in sha)
        assert tag and tag not in (sha,)


def test_pins_of_skips_a_pin_it_cannot_parse(gate):
    # A truncated sha (or a tag instead of a sha) is NOT a pin: the
    # coverage assert must catch the unpinned entry, not silently verify
    # a regex that matched nothing.
    text = """
collections:
  - name: community.docker
    source: https://github.com/ansible-collections/community.docker.git
    version: abc123 # 5.4.2
    type: git
"""
    assert set(gate.pins_of(text)) == set()


def test_pins_of_catches_a_phantom_pin(gate):
    # A block scalar carrying a `- name:` line is invisible to the YAML
    # reader but not to the text reader: pins_of must surface it so the
    # phantom assert can fire.
    text = """
collections:
  - name: community.docker
    source: https://github.com/ansible-collections/community.docker.git
    version: 1a2b3c4d5e6f708192a3b4c5d6e7f8a9b0c1d2e3 # 5.4.2
    type: git
    note: |
      - name: community.ghost
        version: 9f8e7d6c5b4a39281706f5e4d3c2b1a0987654f1 # 1.0.0
"""
    assert set(gate.pins_of(text)) == {"community.docker", "community.ghost"}


# --- the install-tree helpers ----------------------------------------------

def _build_collection(base, fqcn, version):
    namespace, _, name = fqcn.partition(".")
    manifest = base / namespace / name / "MANIFEST.json"
    manifest.parent.mkdir(parents=True, exist_ok=True)
    manifest.write_text(json.dumps({"collection_info": {"version": version}}))


def test_installed_version_reads_the_installed_manifest(gate, tmp_path):
    _build_collection(tmp_path, "community.docker", "5.4.2")
    assert gate.installed_version(tmp_path, "community.docker") == "5.4.2"


def test_requires_ansible_spec_is_none_without_a_floor(gate, tmp_path):
    _build_collection(tmp_path, "community.docker", "5.4.2")
    assert gate.requires_ansible_spec(tmp_path, "community.docker") is None


def test_requires_ansible_spec_reads_the_declared_floor(gate, tmp_path):
    namespace, _, name = "community.general".partition(".")
    runtime = tmp_path / namespace / name / "meta" / "runtime.yml"
    runtime.parent.mkdir(parents=True)
    runtime.write_text("requires_ansible: '>=2.16.0'\n")
    spec, supported = gate.requires_ansible_spec(tmp_path, "community.general")
    assert spec == ">=2.16.0"
    assert supported.contains("2.19.15")


def test_requires_ansible_spec_names_an_unreadable_spec(gate, tmp_path):
    namespace, _, name = "community.general".partition(".")
    runtime = tmp_path / namespace / name / "meta" / "runtime.yml"
    runtime.parent.mkdir(parents=True)
    runtime.write_text("requires_ansible: ['>=2.16.0', 'not a specifier!']\n")
    with pytest.raises(AssertionError, match="unreadable requires_ansible"):
        gate.requires_ansible_spec(tmp_path, "community.general")


# --- the flow verdicts ------------------------------------------------------

CANONICAL_TEXT = """\
collections:
  - name: community.docker
    version: ">=4.0.0"
  - name: community.general
    version: ">=4.0.0"
"""

FALLBACK_TEXT = """\
collections:
  - name: community.docker
    source: https://github.com/ansible-collections/community.docker.git
    version: 1a2b3c4d5e6f708192a3b4c5d6e7f8a9b0c1d2e3 # 5.4.2
    type: git
  - name: community.general
    source: https://github.com/ansible-collections/community.general.git
    version: 9f8e7d6c5b4a39281706f5e4d3c2b1a0987654fe # 14.1.0
    type: git
  - name: community.library_inventory_filtering_v1
    source: https://github.com/ansible-collections/community.library_inventory_filtering.git
    version: 0f1e2d3c4b5a69788796a5b4c3d2e1f00918f7e6 # 1.1.5
    type: git
"""

FALLBACK_PINS = {
    "community.docker": ("1a2b3c4d5e6f708192a3b4c5d6e7f8a9b0c1d2e3", "5.4.2"),
    "community.general": ("9f8e7d6c5b4a39281706f5e4d3c2b1a0987654fe", "14.1.0"),
    "community.library_inventory_filtering_v1": ("0f1e2d3c4b5a69788796a5b4c3d2e1f00918f7e6", "1.1.5"),
}

# The tags alone, for the install simulations: what galaxy's canonical
# install left behind (transitive dependency included) is keyed by the
# collection and carries the version the fallback's pin names.
PIN_TAGS = {fqcn: tag for fqcn, (_, tag) in FALLBACK_PINS.items()}


class GateEnv:
    """The gate's fixed inputs, rebuilt per test under tmp_path."""

    def __init__(self, tmp_path):
        self.root = tmp_path / "collections"
        self.fallback_root = tmp_path / "fallback-collections"
        self.canonical = tmp_path / "requirements.yml"
        self.fallback = tmp_path / "requirements-git.yml"
        self.pointer = tmp_path / "collections-manifest"

    def write_manifests(self, canonical_text=CANONICAL_TEXT, fallback_text=FALLBACK_TEXT):
        self.canonical.write_text(canonical_text)
        self.fallback.write_text(fallback_text)

    def install_canonical(self, fqcns):
        """What a galaxy install left in the default path (transitive deps included)."""
        for fqcn, fqcns_version in fqcns.items():
            _build_collection(self.root / "ansible_collections", fqcn, fqcns_version)

    def monkeypatch(self, monkeypatch, gate, pointer_manifest, github):
        monkeypatch.setattr(gate, "CANONICAL_PATH", self.canonical)
        monkeypatch.setattr(gate, "FALLBACK_PATH", self.fallback)
        monkeypatch.setattr(gate, "FALLBACK_ROOT", self.fallback_root)
        monkeypatch.setattr(gate, "COLLECTIONS_MANIFEST_PATH", self.pointer)
        self.pointer.write_text(str(pointer_manifest) + "\n")
        monkeypatch.setattr(gate, "COLLECTIONS_PATHS", [str(self.root)])
        monkeypatch.setattr(gate, "ANSIBLE_VERSION", "2.19.15")
        monkeypatch.setattr(gate, "github_reachable", lambda: github)

    def fake_verification_install(self, monkeypatch, gate):
        """The verification install and the release-commit ls-remotes, both
        offline: the install lands the fallback manifest's entries into the
        fallback's own path, and every ls-remote answers the PEELED tag ref
        pointing at the pinned sha (the shape the pins contract requires)."""

        tag_to_sha = {tag: sha for sha, tag in FALLBACK_PINS.values()}

        def run(cmd, **kwargs):
            if "install" in cmd and "--offline" in cmd:
                for fqcn, (sha, tag) in FALLBACK_PINS.items():
                    _build_collection(self.fallback_root / "ansible_collections", fqcn, tag)
                return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")
            if cmd[0] == "git":
                tag = next(
                    ref[len("refs/tags/"):].rstrip("*")
                    for ref in cmd
                    if ref.startswith("refs/tags/")
                )
                stdout = f"{tag_to_sha[tag]}\trefs/tags/{tag}^{{}}\n"
                return subprocess.CompletedProcess(cmd, 0, stdout=stdout, stderr="")
            raise AssertionError(f"the flow tests must not run {cmd[0]}")

        monkeypatch.setattr(gate.subprocess, "run", run)


def test_ordinary_day_ok(gate, tmp_path, monkeypatch, capsys):
    env = GateEnv(tmp_path)
    env.write_manifests()
    # galaxy installed the declared two PLUS the transitive dependency.
    env.install_canonical(PIN_TAGS)
    env.monkeypatch(monkeypatch, gate, env.canonical, github=True)
    env.fake_verification_install(monkeypatch, gate)

    gate.main()

    out = capsys.readouterr().out
    assert "OK ['community.docker', 'community.general'" in out


def test_outage_day_ok(gate, tmp_path, monkeypatch, capsys):
    env = GateEnv(tmp_path)
    env.write_manifests()
    # The fallback WAS the manifest installed: the default path carries its
    # entries (pins resolved to their tags).
    env.install_canonical(PIN_TAGS)
    env.monkeypatch(monkeypatch, gate, env.fallback, github=True)
    env.fake_verification_install(monkeypatch, gate)

    gate.main()

    out = capsys.readouterr().out
    assert "OK ['community.docker', 'community.general'" in out


def test_invariant_1_missing_install_fails_named(gate, tmp_path, monkeypatch):
    env = GateEnv(tmp_path)
    env.write_manifests()
    env.install_canonical({"community.docker": "5.4.2"})  # community.general NOT installed
    env.monkeypatch(monkeypatch, gate, env.canonical, github=True)
    env.fake_verification_install(monkeypatch, gate)

    with pytest.raises(AssertionError, match="are not installed"):
        gate.main()


def test_github_unreachable_skips_with_warning(gate, tmp_path, monkeypatch, capsys):
    env = GateEnv(tmp_path)
    env.write_manifests()
    env.install_canonical(PIN_TAGS)
    env.monkeypatch(monkeypatch, gate, env.canonical, github=False)

    calls = []
    monkeypatch.setattr(gate.subprocess, "run", lambda cmd, **kw: calls.append(cmd))

    gate.main()

    out = capsys.readouterr().out
    assert "::warning::github.com is unreachable" in out
    assert not calls  # no verification install was attempted


# --- the one retry on transport failures (#3281) ----------------------------

@pytest.mark.parametrize(
    "exc_factory",
    [
        lambda cmd: subprocess.CalledProcessError(
            128, cmd, output="", stderr="fatal: could not read from remote repository"),
        lambda cmd: subprocess.TimeoutExpired(cmd, 60),
    ],
    ids=["called_process_error", "read_timeout_expired"],
)
def test_retry_once_then_success(gate, monkeypatch, capsys, exc_factory):
    """One transport failure, then success: exactly one extra attempt, the
    5 s sleep between them, and the notice on the log. Both transient
    classes #3281 exists to absorb are covered: a TLS-reset-shaped
    CalledProcessError and the release-commit 60 s read-timeout."""
    sleeps = []
    monkeypatch.setattr(gate.time, "sleep", sleeps.append)
    calls = []

    def run(cmd, **kwargs):
        calls.append(cmd)
        if len(calls) == 1:
            raise exc_factory(cmd)
        return subprocess.CompletedProcess(cmd, 0, stdout=f"abc\trefs/tags/5.4.2\n", stderr="")

    monkeypatch.setattr(gate.subprocess, "run", run)

    proc = gate.run_with_retry(["git", "ls-remote", "--tags", "https://x.git", "refs/tags/5.4.2*"],
                               retry_timeout_expired=True,
                               capture_output=True, text=True, check=True, timeout=60)

    assert len(calls) == 2 and sleeps == [5]
    assert proc.stdout == "abc\trefs/tags/5.4.2\n"
    assert "retrying once" in capsys.readouterr().out


def test_retry_exhausted_reraises(gate, monkeypatch, capsys):
    """Both attempts fail: the second failure propagates — the retry
    absorbs a TRANSIENT, it does not mask a persistent one."""
    monkeypatch.setattr(gate.time, "sleep", lambda _s: None)
    calls = []

    def run(cmd, **kwargs):
        calls.append(cmd)
        raise OSError("[Errno 101] Network is unreachable")

    monkeypatch.setattr(gate.subprocess, "run", run)

    with pytest.raises(OSError, match="Network is unreachable"):
        gate.run_with_retry(["git", "ls-remote", "https://x.git", "HEAD"],
                            retry_timeout_expired=True)
    assert len(calls) == 2


def test_retry_timeout_expired_is_not_retried_when_disabled(gate, monkeypatch):
    """A hung 900 s clone retried doubles the stall for a failure mode a
    retry rarely repairs; with retry_timeout_expired=False the timeout
    propagates on the first attempt."""
    monkeypatch.setattr(gate.time, "sleep", lambda _s: None)
    calls = []

    def run(cmd, **kwargs):
        calls.append(cmd)
        raise subprocess.TimeoutExpired(cmd, 900)

    monkeypatch.setattr(gate.subprocess, "run", run)

    with pytest.raises(subprocess.TimeoutExpired):
        gate.run_with_retry(["ansible-galaxy", "collection", "install", "--offline"],
                            retry_timeout_expired=False, timeout=900)
    assert len(calls) == 1


def test_retry_timeout_expired_then_success(gate, monkeypatch, capsys):
    """The ENABLED TimeoutExpired retry: the release-commit 60 s
    ls-remote read-timeout case — the one transient class #3281 exists to
    absorb. First attempt times out, second succeeds."""
    sleeps = []
    monkeypatch.setattr(gate.time, "sleep", sleeps.append)
    calls = []

    def run(cmd, **kwargs):
        calls.append(cmd)
        if len(calls) == 1:
            raise subprocess.TimeoutExpired(cmd, 60)
        return subprocess.CompletedProcess(cmd, 0, stdout="abc\trefs/tags/5.4.2\n", stderr="")

    monkeypatch.setattr(gate.subprocess, "run", run)

    proc = gate.run_with_retry(["git", "ls-remote", "--tags", "https://x.git", "refs/tags/5.4.2*"],
                               retry_timeout_expired=True,
                               capture_output=True, text=True, check=True, timeout=60)

    assert len(calls) == 2 and sleeps == [5]
    assert proc.stdout == "abc\trefs/tags/5.4.2\n"
    assert "retrying once" in capsys.readouterr().out


def test_release_commit_retries_a_transient_ls_remote(gate, tmp_path, monkeypatch):
    """release_commit's git call is probe-guarded: a transient after the
    probe passed is retried once, and the pin still verifies off the
    second attempt."""
    entry = {"source": "https://github.com/ansible-collections/community.docker.git"}
    sha, tag = "1a2b3c4d5e6f708192a3b4c5d6e7f8a9b0c1d2e3", "5.4.2"
    sleeps = []
    monkeypatch.setattr(gate.time, "sleep", sleeps.append)
    calls = []

    def run(cmd, **kwargs):
        calls.append(cmd)
        if len(calls) == 1:
            raise subprocess.CalledProcessError(128, cmd, output="", stderr="fatal: the remote end hung up unexpectedly")
        return subprocess.CompletedProcess(
            cmd, 0, stdout=f"{sha}\trefs/tags/{tag}^{{}}\n", stderr="")

    monkeypatch.setattr(gate.subprocess, "run", run)

    gate.release_commit("community.docker", entry, sha, tag)  # no raise
    assert len(calls) == 2 and sleeps == [5]


def test_release_commit_pin_mismatch_is_never_retried(gate, tmp_path, monkeypatch):
    """A pin that does not match the release commit is a REAL defect: the
    AssertionError must surface on the first attempt, not after a retry."""
    entry = {"source": "https://github.com/ansible-collections/community.docker.git"}
    sleeps = []
    monkeypatch.setattr(gate.time, "sleep", sleeps.append)
    calls = []

    def run(cmd, **kwargs):
        calls.append(cmd)
        return subprocess.CompletedProcess(cmd, 0, stdout=f"deadbeef\trefs/tags/5.4.2^{{}}\n", stderr="")

    monkeypatch.setattr(gate.subprocess, "run", run)

    with pytest.raises(AssertionError, match="is pinned at"):
        gate.release_commit("community.docker", entry,
                            "1a2b3c4d5e6f708192a3b4c5d6e7f8a9b0c1d2e3", "5.4.2")
    assert len(calls) == 1 and sleeps == []


# --- the ordinary-day installed-set equivalence (#3282) ---------------------

def test_drift_canonical_drops_collection_fallback_keeps_warns(gate, tmp_path, monkeypatch, capsys):
    """The reviewer's scenario: community.docker dropped from the canonical
    manifest but forgotten in the fallback. The INSTALLED sets are compared
    and the drift is NAMED on every pipeline (::warning::, like invariants
    5 and 7) — reported, not asserted, because the same difference can
    move from the galaxy side alone (a newest release that gains or drops
    a runtime dependency) with no repo edit, and a hard assert would red
    every unrelated merge request the day upstream moves."""
    env = GateEnv(tmp_path)
    env.write_manifests(
        canonical_text="""\
collections:
  - name: community.general
    version: ">=4.0.0"
""")
    # galaxy installed community.general PLUS its transitive dependency,
    # but NOT community.docker — the canonical manifest no longer asks for it.
    env.install_canonical({
        "community.general": "14.1.0",
        "community.library_inventory_filtering_v1": "1.1.5",
    })
    env.monkeypatch(monkeypatch, gate, env.canonical, github=True)
    env.fake_verification_install(monkeypatch, gate)  # the fallback still delivers docker

    gate.main()  # no raise: the drift is reported, not fatal

    out = capsys.readouterr().out
    assert "::warning::the two install paths deliver DIFFERENT collection sets" in out
    assert "'community.docker'" in out  # the dropped collection is named


def test_galaxy_side_dependency_drift_warns_without_repo_edit(gate, tmp_path, monkeypatch, capsys):
    """The false-positive class a hard assert would red on: galaxy's newest
    release gains a runtime dependency the pinned fallback does not
    declare. No repo edit happened; the difference is galaxy-side, so the
    gate must complete (green) and still name the divergence."""
    env = GateEnv(tmp_path)
    env.write_manifests()
    env.install_canonical({
        "community.docker": "5.4.2",
        "community.general": "14.1.0",
        "community.library_inventory_filtering_v1": "1.1.5",
        "community.newdep": "2.0.0",  # a dependency the newest release gained
    })
    env.monkeypatch(monkeypatch, gate, env.canonical, github=True)
    env.fake_verification_install(monkeypatch, gate)

    gate.main()  # no raise

    out = capsys.readouterr().out
    assert "::warning::the two install paths deliver DIFFERENT collection sets" in out
    assert "'community.newdep'" in out


def test_fallback_only_declared_collection_does_not_fail(gate, tmp_path, monkeypatch, capsys):
    """The SHIPPED shape: the fallback declares one collection the canonical
    manifest does not (the transitive dependency), but both installs deliver
    the same three collections. The deliberate declared-set difference must
    NOT fail the gate — that is the wrong proposed assert #3282 warns about."""
    env = GateEnv(tmp_path)
    env.write_manifests()
    env.install_canonical(PIN_TAGS)
    env.monkeypatch(monkeypatch, gate, env.canonical, github=True)
    env.fake_verification_install(monkeypatch, gate)

    gate.main()  # no raise

    out = capsys.readouterr().out
    assert "OK ['community.docker', 'community.general'" in out
    assert "DIFFERENT collection sets" not in out  # the sets match: no drift named
