#!/usr/bin/env python3
"""The pydantic-ai runtime's lock — the invariants the compile cannot enforce.

The variant lock (``components/agent-service/requirements-pydantic.txt``) is
the base tree plus the pydantic-ai runtime's own dependency, and the base
image's weight must stay exactly what it was (the operator ruling of
2026-12-03: pydantic-ai does NOT enter the base ``requirements.txt``). A
compile resolves what it is given; nothing in it says the result must still
BE the base tree. Four things can go wrong, and each is checked here:

1. **The base tree grows the runtime's dependency.** The base image would
   then carry the harness, and the fail-closed contract (a base image asked
   for the pydantic-ai runtime refuses, naming the package it does not
   carry) would be untestable.
2. **A base pin drifts in the variant lock.** The variant image would then
   serve a version the base image does not — two images of the same service
   running different code.
3. **The compile input and the lock disagree.** A dependency added to the
   compile input and never compiled into the lock is a dependency the
   runtime imports and the image does not have.
4. **The two declarations of the pin drift.** The pin lives in the compile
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
from pathlib import Path

# The runtime's dependency — the package the pydantic-ai runtime imports and
# the distribution that carries it.
RUNTIME_PACKAGE = "pydantic_ai"
RUNTIME_DISTRIBUTION = "pydantic-ai-slim"
# The packages the registry's RUNTIME_DEPENDENCIES map names, plus the
# runtime's own distribution — the base image must carry none of them
# (check 1), and everything the variant lock carries BEYOND the base tree
# and this set must be the runtime's own transitive tree (check 5).
HARNESS_DISTRIBUTIONS = ("pydantic-ai-slim", "deepagents")
# pydantic-ai-slim 2.78.0's transitive tree, as the variant lock resolves
# it: the pins that are neither base pins nor the declared runtime pin. A
# bump of the runtime pin that changes this tree updates THIS constant in
# the same commit — the gate refusing until it does is the accounting
# being done, not a bug.
KNOWN_RUNTIME_TREE = frozenset({"genai-prices", "griffelib", "logfire-api", "pydantic-graph"})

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


def extra_pin(path: Path, extra: str) -> str | None:
    """The version the pyproject's extra declares, or None when the extra or
    the declaration is missing. Parsed with tomllib (the checker's runtime
    is 3.11+): format-proof — quoting style and pin-list layout cannot turn
    a correct declaration into a false miss."""
    import tomllib

    data = tomllib.loads(path.read_text(encoding="utf-8"))
    pins = data.get("project", {}).get("optional-dependencies", {}).get(extra, [])
    for pin in pins:
        name, _, version = pin.partition("==")
        if name.strip().lower().replace("_", "-") == RUNTIME_DISTRIBUTION:
            return version.strip()
    return None


def main(argv=None) -> int:
    argv = sys.argv if argv is None else argv
    SERVICE = Path(argv[1] if len(argv) > 1 else "components/agent-service").resolve()
    BASE_REQUIREMENTS = SERVICE / "requirements.txt"
    VARIANT_REQUIREMENTS = SERVICE / "requirements-pydantic.txt"
    COMPILE_INPUT = SERVICE / "requirements-pydantic.in"
    PROJECT = SERVICE / "pyproject.toml"

    failures: list[str] = []

    for path in (BASE_REQUIREMENTS, VARIANT_REQUIREMENTS, COMPILE_INPUT, PROJECT):
        if not path.exists():
            print(f"FAIL: {path} is missing — the variant lock's inputs are not all there")
            return 1

    base = pins(BASE_REQUIREMENTS)
    variant = pins(VARIANT_REQUIREMENTS)
    declared = pins(COMPILE_INPUT)

    # 1. The base tree carries no HARNESS distribution — the packages the
    #    registry's RUNTIME_DEPENDENCIES map names (and the runtime's own
    #    distribution). Keep this list in step with that map when a harness
    #    lands: the fail-closed weight contract is only as wide as it.
    for name in HARNESS_DISTRIBUTIONS:
        if name in base:
            failures.append(
                f"the base tree pins {name} — the base image's weight must stay untouched "
                "(the runtime's dependency belongs to the variant lock)"
            )

    # 2. Every base pin rides unchanged in the variant lock.
    for name, version in sorted(base.items()):
        if name not in variant:
            failures.append(f"{name} is pinned by the base tree but absent from the variant lock")
        elif variant[name] != version:
            failures.append(
                f"{name} is pinned {version} by the base tree but {variant[name]} by the variant lock "
                "— the variant image would serve a version the base image does not"
            )

    # 3. Every pin the compile input declares is in the lock.
    for name, version in sorted(declared.items()):
        if variant.get(name) != version:
            failures.append(
                f"the compile input declares {name}=={version} but the variant lock carries "
                f"{variant.get(name) or 'nothing'} — re-compile the lock"
            )

    # 5. Every variant pin beyond the base tree is ACCOUNTED for: it is
    #    either the runtime's own distribution or a pin of its known
    #    transitive tree. A hand-added lock line (or an undeclared extra)
    #    would otherwise ship in the variant image while the success line
    #    claims the lock is "the base tree plus the runtime".
    extras = set(variant) - set(base) - {RUNTIME_DISTRIBUTION}
    unknown = extras - KNOWN_RUNTIME_TREE
    missing = KNOWN_RUNTIME_TREE - extras
    if unknown:
        failures.append(
            "the variant lock carries pin(s) the base tree does not and this checker cannot account for: "
            + ", ".join(sorted(unknown))
            + " — a variant pin must be the runtime's declared dependency or one of its known transitives"
        )
    if missing:
        failures.append(
            "the runtime's known transitive tree is incomplete in the variant lock: "
            + ", ".join(sorted(missing))
            + " — re-compile the lock, or update KNOWN_RUNTIME_TREE if the runtime's own tree changed"
        )

    # 4. The two declarations of the runtime's pin agree.
    input_version = declared.get(RUNTIME_DISTRIBUTION)
    extra_version = extra_pin(PROJECT, "runtime-pydantic-ai")
    if input_version is None:
        failures.append(f"the compile input declares no {RUNTIME_DISTRIBUTION} pin")
    if extra_version is None:
        failures.append(f"pyproject.toml declares no [runtime-pydantic-ai] extra pinning {RUNTIME_DISTRIBUTION}")
    if input_version and extra_version and input_version != extra_version:
        failures.append(
            f"the runtime's pin is declared twice and the declarations differ: the compile input says "
            f"{input_version}, the pyproject extra says {extra_version}"
        )

    if failures:
        for failure in failures:
            print(f"FAIL: {failure}")
        print(f"\n{len(failures)} lock failure(s) — the variant lock is not the base tree plus the runtime")
        return 1

    print(
        f"the variant lock is the base tree ({len(base)} pins) plus the runtime's dependency "
        f"({RUNTIME_DISTRIBUTION}=={input_version}) and its accounted tree ({len(extras)}: "
        + ", ".join(sorted(extras))
        + ")"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
