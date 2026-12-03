#!/usr/bin/env python3
"""The runtime variant locks — the invariants the compile cannot enforce.

Each variant lock (``requirements-<variant>.txt``, one per harness the
registry serves) must be the base tree plus that harness's own dependency,
and the base image's weight must stay exactly what it is (the operator
ruling of 2026-12-03: a harness's dependency does NOT enter the base
``requirements.txt``). A compile resolves what it is given; nothing in it
says the result must still BE the base tree. Five things can go wrong, and
each is checked here, per variant:

1. **The base tree grows a harness dependency.** The base image would then
   carry the harness, and the fail-closed contract (a base image asked for
   a runtime it does not carry refuses, naming the package) would be
   untestable.
2. **A base pin drifts in the variant lock.** The variant image would then
   serve a version the base image does not — two images of the same service
   running different code.
3. **The compile input and the lock disagree.** A dependency added to the
   compile input and never compiled into the lock is a dependency the
   runtime imports and the image does not have.
4. **The variant lock carries pins the base tree does not, unaccounted.**
   A hand-added lock line (or an undeclared extra) would ship in the
   variant image while the success line claims the lock is "the base tree
   plus the runtime".
5. **The two declarations of the pin drift.** The pin lives in the compile
   input AND in the pyproject extra (the pip extra a local install uses);
   two declarations of one version drift unless something checks them.

The check is OFFLINE: it reads the committed files and never resolves
anything. What it cannot see — whether the locked versions still exist on
PyPI — is the network check's job (``uv pip sync --dry-run`` in the CI
lane), the house lock-freshness idiom.

Usage: scripts/ci/verify-agent-service-lock.py [COMPONENT_DIR]
"""

import re
import sys
from dataclasses import dataclass
from pathlib import Path

import tomllib

RUNTIME_DISTRIBUTION = "pydantic-ai-slim"
DEEP_AGENTS_DISTRIBUTION = "deepagents"


@dataclass(frozen=True)
class Variant:
    """One runtime variant's lock contract: the files it spans and the
    transitive tree the checker accounts for."""

    extra: str  # the pyproject extra that carries the pin
    distribution: str  # the harness's own distribution
    lock: str  # the compiled per-variant lock
    compile_input: str  # the lock's source
    known_tree: frozenset  # the accounted transitives (see the constants below)


# pydantic-ai-slim 2.78.0's transitive tree, as the variant lock resolves
# it: the pins that are neither base pins nor the declared runtime pin. A
# bump of the runtime pin that changes this tree updates THIS constant in
# the same commit — the gate refusing until it does is the accounting
# being done, not a bug.
PYDANTIC_KNOWN_TREE = frozenset(
    {"genai-prices", "griffelib", "logfire-api", "pydantic-graph"}
)
# deepagents 0.7.44's transitive tree, same contract: langchain +
# langgraph + the model-provider SDKs the harness's default model
# resolution drags (anthropic, google-genai) and their own trees.
DEEP_AGENTS_KNOWN_TREE = frozenset(
    {
        "anthropic",
        "bracex",
        "distro",
        "docstring-parser",
        "filetype",
        "google-auth",
        "google-genai",
        "jiter",
        "jsonpatch",
        "jsonpointer",
        "langchain",
        "langchain-anthropic",
        "langchain-core",
        "langchain-google-genai",
        "langchain-protocol",
        "langgraph",
        "langgraph-checkpoint",
        "langgraph-prebuilt",
        "langgraph-sdk",
        "langsmith",
        "orjson",
        "ormsgpack",
        "pyasn1",
        "pyasn1-modules",
        "pyyaml",
        "sniffio",
        "tenacity",
        "uuid-utils",
        "wcmatch",
        "websockets",
        "xxhash",
        "zstandard",
    }
)

VARIANTS = (
    Variant(
        extra="runtime-pydantic-ai",
        distribution=RUNTIME_DISTRIBUTION,
        lock="requirements-pydantic.txt",
        compile_input="requirements-pydantic.in",
        known_tree=PYDANTIC_KNOWN_TREE,
    ),
    Variant(
        extra="runtime-deep-agents",
        distribution=DEEP_AGENTS_DISTRIBUTION,
        lock="requirements-deep-agents.txt",
        compile_input="requirements-deep-agents.in",
        known_tree=DEEP_AGENTS_KNOWN_TREE,
    ),
)

# The distributions the base image must carry NONE of (check 1): each
# variant's own, DERIVED — a new Variant carries its weight contract with
# it. The registry's RUNTIME_DEPENDENCIES map names MODULES (pydantic_ai),
# this names DISTRIBUTIONS (pydantic-ai-slim) — they coincide only for
# single-word names, so the two lists are kept in step BY HAND, one row per
# harness, and a third harness updates both in the same commit.
HARNESS_DISTRIBUTIONS = tuple(variant.distribution for variant in VARIANTS)

# A pin is `name==version` optionally followed by an environment marker or
# a trailing comment — `pkg==1.0 ; python_version<'3.12'` or
# `pkg==1.0  # kept for X`. The version group stops at the first character
# that cannot be part of a version, so the marker or comment is not eaten,
# and the pin still enters the compared maps (a pin the regex cannot read
# is a pin checks 2 and 3 silently stop covering).
PIN = re.compile(r"^\s*([A-Za-z0-9._-]+)\s*==\s*([A-Za-z0-9._+!-]+)\s*(?:[;#].*)?$")


def pins(path: Path) -> dict[str, str]:
    """The exact pins a requirements file declares, by package name
    (normalised). The lines that INCLUDE another file (``-r``) are not pins
    of their own — the tree they include carries those. A line that looks
    like a pin but does not match (a malformed pin, an editable path) is a
    FAILURE, not a silent skip: a pin the checker cannot read is a pin it
    does not compare."""
    found: dict[str, str] = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith(("#", "-")):
            continue
        match = PIN.match(stripped)
        if match:
            found[match.group(1).lower().replace("_", "-")] = match.group(2)
        else:
            # Any requirement line that is not a pin (`foo>=1.0`, `foo~=1`,
            # a malformed `foo==`) is a refusal, not a silent skip: a range
            # is not an exact pin, and a line the checker cannot read is a
            # pin checks 2 and 3 silently stop covering.
            raise SystemExit(
                f"FAIL: {path}: the line {stripped!r} is not an exact pin this checker can compare "
                "(a pin it cannot compare is a pin it does not)"
            )
    return found


def extra_pin(optional_dependencies: dict, extra: str, distribution: str) -> str | None:
    """The version the pyproject's extra declares, or None when the extra or
    the declaration is missing. The optional-dependencies table is parsed
    ONCE by the caller (tomllib — the checker's runtime is 3.11+):
    format-proof — quoting style and pin-list layout cannot turn a correct
    declaration into a false miss."""
    pins = optional_dependencies.get(extra, [])
    for pin in pins:
        name, _, version = pin.partition("==")
        if name.strip().lower().replace("_", "-") == distribution:
            return version.strip()
    return None


def check_variant(
    variant: Variant,
    base: dict[str, str],
    optional_dependencies: dict,
    service: Path,
    failures: list[str],
) -> tuple[set[str], str | None]:
    """One variant's lock against the shared base tree — checks 2 through 5.
    The failures carry the variant's file names, so a multi-variant run
    names WHICH lock broke. Returns (accounted extras, the declared input
    version) for the success line."""
    variant_path = service / variant.lock
    input_path = service / variant.compile_input
    for path in (variant_path, input_path):
        if not path.exists():
            failures.append(
                f"{path.name} is missing — the {variant.extra} lock's inputs are not all there"
            )
            return set(), None

    lock = pins(variant_path)
    declared = pins(input_path)

    # 2. Every base pin rides unchanged in the variant lock.
    for name, version in sorted(base.items()):
        if name not in lock:
            failures.append(
                f"{name} is pinned by the base tree but absent from {variant.lock}"
            )
        elif lock[name] != version:
            failures.append(
                f"{name} is pinned {version} by the base tree but {lock[name]} by {variant.lock} "
                "— the variant image would serve a version the base image does not"
            )

    # 3. Every pin the compile input declares is in the lock.
    for name, version in sorted(declared.items()):
        if lock.get(name) != version:
            failures.append(
                f"{variant.compile_input} declares {name}=={version} but {variant.lock} carries "
                f"{lock.get(name) or 'nothing'} — re-compile the lock"
            )

    # 4. Every variant pin beyond the base tree is ACCOUNTED for: it is
    #    either the runtime's own distribution or a pin of its known
    #    transitive tree. A hand-added lock line (or an undeclared extra)
    #    would otherwise ship in the variant image while the success line
    #    claims the lock is "the base tree plus the runtime".
    extras = set(lock) - set(base) - {variant.distribution}
    unknown = extras - variant.known_tree
    missing = variant.known_tree - extras
    if unknown:
        failures.append(
            f"{variant.lock} carries pin(s) the base tree does not and this checker cannot account for: "
            + ", ".join(sorted(unknown))
            + " — a variant pin must be the runtime's declared dependency or one of its known transitives"
        )
    if missing:
        failures.append(
            f"the runtime's known transitive tree is incomplete in {variant.lock}: "
            + ", ".join(sorted(missing))
            + " — re-compile the lock, or update the variant's known tree if the runtime's own tree changed"
        )

    # 5. The two declarations of the runtime's pin agree.
    input_version = declared.get(variant.distribution)
    extra_version = extra_pin(
        optional_dependencies, variant.extra, variant.distribution
    )
    if input_version is None:
        failures.append(
            f"{variant.compile_input} declares no {variant.distribution} pin"
        )
    if extra_version is None:
        failures.append(
            f"pyproject.toml declares no [{variant.extra}] extra pinning {variant.distribution}"
        )
    if input_version and extra_version and input_version != extra_version:
        failures.append(
            f"{variant.extra}'s pin is declared twice and the declarations differ: {variant.compile_input} says "
            f"{input_version}, the pyproject extra says {extra_version}"
        )
    return extras, input_version


def main(argv=None) -> int:
    argv = sys.argv if argv is None else argv
    SERVICE = Path(argv[1] if len(argv) > 1 else "components/agent-service").resolve()
    BASE_REQUIREMENTS = SERVICE / "requirements.txt"
    PROJECT = SERVICE / "pyproject.toml"

    failures: list[str] = []
    summaries: list[str] = []

    for path in (BASE_REQUIREMENTS, PROJECT):
        if not path.exists():
            print(
                f"FAIL: {path} is missing — the variant locks' shared inputs are not all there"
            )
            return 1

    base = pins(BASE_REQUIREMENTS)
    optional_dependencies = (
        tomllib.loads(PROJECT.read_text(encoding="utf-8"))
        .get("project", {})
        .get("optional-dependencies", {})
    )

    # 1. The base tree carries no HARNESS distribution — the packages the
    #    registry's RUNTIME_DEPENDENCIES map names (and the runtimes' own
    #    distributions).
    for name in HARNESS_DISTRIBUTIONS:
        if name in base:
            failures.append(
                f"the base tree pins {name} — the base image's weight must stay untouched "
                "(the runtime's dependency belongs to the variant lock)"
            )

    for variant in VARIANTS:
        extras, input_version = check_variant(
            variant, base, optional_dependencies, SERVICE, failures
        )
        if input_version is not None:
            summaries.append(
                f"{variant.extra}: the variant lock is the base tree ({len(base)} pins) plus the "
                f"runtime's dependency ({variant.distribution}=={input_version}) and its "
                f"accounted tree ({len(extras)}: " + ", ".join(sorted(extras)) + ")"
            )

    if failures:
        for failure in failures:
            print(f"FAIL: {failure}")
        print(
            f"\n{len(failures)} lock failure(s) — a variant lock is not the base tree plus its runtime"
        )
        return 1

    for line in summaries:
        print(line)
    return 0


if __name__ == "__main__":
    sys.exit(main())
