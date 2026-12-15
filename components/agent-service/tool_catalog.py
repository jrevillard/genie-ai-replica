# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The tool catalog — the deployment file that decides what a run may call.

The catalog is STATIC and DEPLOYMENT-OWNED: a JSON file under the
repository's ``configs/`` home, read by the HOST at assembly. The core
never learns what a catalog is — the host loads it, validates it, and
offers the run only the pairs the catalog allows.

The rules (the design's §4.4):

* a tool absent from the catalog is neither listed to the model nor
  dispatchable — the host does not offer the pair, so the registry never
  carries it;
* a duplicate exposed name WITHIN one document is a startup error (a
  pack's document and the deployment's are separate documents: the
  deployment's declaration decides a name both declare);
* a catalogued tool a source does not serve is a startup warning and an
  absent tool;
* a server-scoped entry that declares no kind, and a static entry that
  declares one, are per-entry refusals (the kind rules below);
* a server-scoped entry that declares no ``text_fields``, and a static
  entry that declares one, are per-entry refusals (the text-field rules
  below) — the same discipline the kind rules carry, for the same
  reason: only the deployment knows where a DISCOVERED tool's scannable
  text lives, and a static tool's field set is its definition's.

Everything the catalog declares that this deployment cannot HONOUR is
refused at startup rather than ignored: a required scope (the
enforcement lands with the identity slice), a write without an approval
(the approval pause is the only write path — ADR agentic-006 §3), an
approval entry on a source that does not DECLARE the approval fact (the
route exists only on the sources that declare it — an entry elsewhere
would register unmarked and dispatch unapproved), an egress class the
entry's source does not DECLARE (a source declares the classes it
implements — an entry asking for a class nobody implements is an egress
nobody honours), and
an open-web egress whose source does not DECLARE the PII egress path
(the query must pass the pii-service or the call fails closed — a
source that declares no such path cannot honour it). A catalog that
declared one of those and was silently unenforced would be a lie the
deployment believes.

The ``external`` egress class is refused OUTRIGHT: no pack declares it
yet (ADR agentic-018 T7), so an entry naming it costs the entry — and
an external entry that names no destination is refused the same way,
because an external exit nobody named is an exit nobody can police.
"""

import json
import logging
import re
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, ValidationError

from agent.registry import ToolDefinition, ToolExecutor, ToolKind
from agent.sources import (
    EGRESS_EXTERNAL,
    EGRESS_INTERNAL,
    EGRESS_OPEN_WEB,
    ToolSource,
    ToolSourceContext,
)
from capabilities.contract import OperationBudget

logger = logging.getLogger(__name__)

RISK_READ = "read"
RISK_WRITE = "write"


class CatalogError(ValueError):
    """The catalog is unusable — the deployment cannot serve a run.

    A ``ValueError`` on purpose: the run surface maps an assembly
    ``ValueError`` to the honest 503 (``run_surface_unconfigured``) that
    names what is missing, so a broken catalog is refused with the same
    shape as a missing knob — never a registry that quietly serves the
    wrong tools.
    """


# One budget model, not two: the entry's ``budget`` field is
# ``OperationBudget`` itself — the contract's own type, already imported
# here — so the same three fields carry the same validation in one home,
# and ``_budget_overrides`` hands the value through without a conversion
# that could drift. A second model with identical fields would be the
# "a copy that drifts" pattern this plan warns about elsewhere.


MAX_CATALOG_ENTRIES = 16
"""The entry bound of ONE catalog document (spec §13.3). Sixteen is
generous for the tools a run surface declares today (two); the point is
the CEILING's existence, not the number — a slice that adds tools raises
it in the same commit that measures the budget impact. The bound is
per DOCUMENT: a pack ships its own document beside the deployment's, and
the deployment's ceiling does not shrink when a pack ships. The merged
list is therefore bounded by MAX_CATALOG_ENTRIES times the number of
documents, and the number of documents is the host's declared rows — a
reviewed code change, never a deployment's catalog."""


ENV_SAFE_SERVER_NAME = re.compile(r"[A-Za-z0-9_]+")
"""The charset a server-scoped entry's ``server`` field must stay inside:
the URL knob is DERIVED from the name (``AGENT_MCP_SERVER_<SERVER>_URL``,
the assembly's ``mcp_server_url_knob``), and a name the derivation cannot
express — a dash, a dot — would silently read an unset knob at discovery
time and cost every entry that named it. An env-safe name is refused at
the loader instead, where the loud ERROR names the constraint."""


class CatalogEntry(BaseModel):
    """One entry: the shape the deployment file carries.

    ``kind`` is the tool's DECLARED kind — ``retrieval``, ``fact`` or
    ``scratch`` (see :data:`ToolKind`) — and it is the DEPLOYMENT's
    declaration for a DISCOVERED tool: only the
    deployment knows what an MCP tool means (a scheduler's
    ``get_appointment`` settles a fact; a knowledge server's
    ``search_documents`` retrieves). A static tool's kind is intrinsic to
    its source (the definition constant declares it) and is NOT restated
    here — a second declaration is a copy that can drift. A server-scoped
    entry that declares no kind is refused (the loader's rule below): the
    tool is absent rather than served with a kind nobody said.

    ``egress`` is where the tool's call LEAVES the deployment, and it has
    NO default: an entry that declares none is refused (the loader's rule
    below). The three classes are ``internal``, ``open_web`` and
    ``external``; the class an entry may declare is the one its SOURCE
    declares it implements — a source declares the classes it implements,
    and an entry asking for a class nobody implements is an egress nobody
    honours. ``external`` is refused outright until a pack declares it,
    and an external entry names its ``destination`` — the peer the call
    leaves for — because an external exit nobody named is an exit nobody
    can police.

    ``text_fields`` names where the tool's result carries its scannable
    text — the deployment's declaration for a DISCOVERED tool (only the
    deployment knows the shape of a server's answer). A static tool's
    field set is its DEFINITION's and is not restated here (the same
    discipline the kind carries). A server-scoped entry that declares
    none is refused: an empty list is the honest declaration ("this tool
    yields no scannable text"), and silence is not.
    """

    model_config = ConfigDict(extra="forbid", frozen=True)

    name: str = Field(min_length=1)
    source: str = Field(min_length=1)
    server: str | None = None
    tool: str | None = None
    allow: bool = True
    risk: Literal["read", "write"] = RISK_READ
    requires_approval: bool = False
    egress: Literal[EGRESS_INTERNAL, EGRESS_OPEN_WEB, EGRESS_EXTERNAL] | None = None
    destination: str | None = None
    scopes: tuple[str, ...] = ()
    budget: OperationBudget | None = None
    kind: ToolKind | None = None
    text_fields: tuple[str, ...] | None = None


class CatalogDocument(BaseModel):
    """The file's shape: a version and the entries.

    BOUNDED (spec §13.3: "count them in the budget tests; bound the
    catalog"): an entry is one tool the model is TOLD about, and every
    told tool costs prompt space on every model call. A file declaring
    more than :data:`MAX_CATALOG_ENTRIES` is refused whole — an
    unbounded catalog is a deployment file that can silently grow the
    prompt budget past what the run budget reserved.
    """

    tools: tuple[CatalogEntry, ...] = Field(max_length=MAX_CATALOG_ENTRIES)

    model_config = ConfigDict(extra="forbid", frozen=True)

    version: Literal[2] = 2
    """The document version (2 since ADR agentic-018 step 1b): the entry's
    ``egress`` is required and three-class, and the entry may carry
    ``text_fields`` and a ``destination``. A file that declares version 1
    is REFUSED whole — its shape is not this loader's shape, and a file
    whose entries omit ``egress`` would load as a catalog of tools whose
    egress nobody declared."""


@dataclass(frozen=True)
class SourceDeclaration:
    """What a source DECLARES about itself — the facts the loader reads.

    The three facts a source owns: the egress classes it implements
    (an entry is carried only when the source it names declares that
    class), whether it DECLARES server-scoped discovery (the MCP
    source's served names ARE its startup discovery), and whether it
    carries the approval fact (the route an approval entry's decision
    rides).

    The source CLASS owns them; the host reads them off the class and
    hands the loader one declaration per source — the loader no longer
    receives three host-level sets it could not trace back to a source.
    """

    egress_classes: frozenset[str] = frozenset()
    server_scoped: bool = False
    approval_capable: bool = False


@dataclass(frozen=True)
class DeclaredSource:
    """One source a deployment runs, as the HOST declares it.

    The port (``agent.sources.ToolSource``) carries ONE method — the
    design's §4.3 protocol — and the deployment's facts about a source
    live HERE: the id the catalog's ``source`` field names it by, and the
    tools it serves. A DECLARED set (the document source's two tools) and
    a DISCOVERED one (the MCP source's startup discovery — §4.4) reach
    the catalog the same way.

    ``build`` is the per-request builder, called ``build(bundle,
    budgets=<the catalog's map>)`` — the map rides the KEYWORD. The
    factory hands it to EVERY declared source MECHANICALLY — a source
    cannot forget the override map, because the signature carries it.
    The source is built per request because the budget, the preparation
    leg and the sinks are the run's.

    The three facts below are the source's own DECLARATIONS, read off
    its class: the egress classes it implements, whether it declares
    server-scoped discovery, and whether it carries the approval fact.
    They ride the row the way the served names do — the source CLASS
    owns the fact, the row is the host's record of it.
    """

    source_id: str
    served_tool_names: frozenset[str]
    # The callable's SHAPE is in the docstring above, not in this
    # annotation: the budgets ride a KEYWORD (``budgets=``), and a
    # positional annotation would describe a call the source's keyword-only
    # signature refuses.
    build: Callable[..., ToolSource]
    egress_classes: frozenset[str] = frozenset()
    server_scoped: bool = False
    approval_capable: bool = False
    catalog_path: Path | None = None
    """The catalog document the source's OWN entries travel in — a pack's
    document, read by the loader beside the deployment's own. ``None`` (the
    kernel's sources): the deployment's file carries the entries."""


def declarations_of(sources: Sequence[DeclaredSource]) -> dict[str, SourceDeclaration]:
    """One declaration per declared source, read off its row.

    The host's own reader: the loader takes the declarations, never a
    set the host assembled on the side.
    """

    return {
        source.source_id: SourceDeclaration(
            egress_classes=source.egress_classes,
            server_scoped=source.server_scoped,
            approval_capable=source.approval_capable,
        )
        for source in sources
    }


class ToolCatalog:
    """The validated catalog: what a run may call."""

    def __init__(self, entries: tuple[CatalogEntry, ...]) -> None:
        self._entries = entries
        self._by_name = {entry.name: entry for entry in entries}

    @property
    def entries(self) -> tuple[CatalogEntry, ...]:
        return self._entries

    def entry(self, name: str) -> CatalogEntry | None:
        """The entry the catalog carries for ``name``, or ``None``."""
        return self._by_name.get(name)


def read_catalog_json(path) -> dict:
    """The catalog file's parsed JSON — the ONE read home. ``FileNotFoundError``
    propagates distinct (the loader phrases the missing case specially); every
    other read failure rides the caller's tuple. The discovery ordering
    (``app._raw_catalog_tools``) consumes THIS, never a second parser of the
    same file (the drift proved itself: the decode-error fix had to land in
    two copies before this extraction)."""
    location = Path(path)
    return json.loads(location.read_text(encoding="utf-8"))


def load_catalog(
    path: str | Path,
    *,
    served_names: Mapping[str, frozenset[str]],
    ceiling: OperationBudget,
    declarations: Mapping[str, SourceDeclaration] | None = None,
    extra_documents: Sequence[tuple[str, str | Path]] = (),
) -> ToolCatalog:
    """The catalog at ``path``, validated against the declared sources.

    ``served_names`` maps every declared source's id to the names it
    serves — the host's declaration. ``ceiling`` is the deployment's
    budget ceiling: an entry's budget may TIGHTEN it, never widen it.
    ``declarations`` carries ONE declaration per declared source: the
    egress classes it DECLARES it implements (an entry naming a class its
    source does not declare is refused — the egress nobody implements is
    an egress nobody honours), whether it DECLARES server-scoped
    discovery (the MCP source, whose served names ARE its startup
    discovery), and whether it carries the approval fact (the route a
    requires_approval entry's decision rides — today the MCP source's
    bindings): an approval entry on any other source is refused, because
    the host's approval map derives from those bindings alone and the
    entry would register UNMARKED and dispatch UNAPPROVED. The empty
    default declares NOTHING on any source: a caller that forgets the
    declaration cannot serve an entry at all, which is the honest reading
    of "egress is required and has no default".

    ``extra_documents`` are the catalog documents a PACK ships with itself,
    each paired with the source id of the row it belongs to: they are read
    beside the deployment's own file and merged into ONE list - one
    refusal pass, one entry bound per document. A pack ships the entries
    of its OWN tool: an entry naming another source is REFUSED (a pack
    document declaring a kernel source the deployment's catalog omitted
    would bypass the deployment's door). The DEPLOYMENT's document is
    read first and DECIDES a name: a pack's entry for a name the
    deployment already declares is overridden by the deployment's (the
    door still decides - a deployment switches ONE pack tool off with
    ``allow: false``), never a startup error.

    Raises :class:`CatalogError` for the defects that fail the whole
    file: a duplicate exposed name WITHIN one document (the model would
    see an ambiguity) and a file that is missing, unreadable or not the
    declared shape.

    EVERY per-entry defect costs the ENTRY, not the catalog: an
    undeclared source, a pack's entry naming another source, a
    server-scoped tool on a source that declares no discovery, a
    server-scoped tool startup discovery did not serve, a server-scoped
    entry that declares no kind, a static entry that declares one, a
    server-scoped entry that declares no text field, a static entry that
    declares one, a required scope, a write without an approval, an
    approval entry on a source that carries no approval fact, an entry
    that declares no egress class, an egress class its source does not
    declare, an ``external`` entry (refused outright until a pack
    declares it) and an external entry that names no destination, an
    open-web egress whose source declares no PII egress path, and a
    budget that would WIDEN the ceiling — a loud startup ERROR names
    each and the tool is absent. The catalog still loads, and the
    deployment's other tools keep working.

    A catalogued tool a declared source does not serve is a WARNING and
    an absent tool.
    """
    location = Path(path)
    documents: list[tuple[Path, CatalogDocument, str | None]] = [(location, _read_document(location), None)]
    # A pack ships its own catalog entries, in a document that travels
    # WITH the pack: the deployment's own file stays the door for the
    # kernel's tools, and the pack's entries ride the row that declares
    # the pack. The row's source id is the document's OWNER: a pack
    # ships the entries of its own tool, never another source's.
    for owner, extra in extra_documents:
        extra_location = Path(extra)
        documents.append((extra_location, _read_document(extra_location), owner))
    # The DEPLOYMENT's document is read FIRST: its declaration of a name
    # DECIDES that name. A pack's document may declare the same name —
    # the pack ships its own entries — and the deployment's entry wins
    # (the door still decides: a deployment switches ONE pack tool off
    # with ``allow: false``, and the pack's entry never takes it back).
    # A REFUSED declaration still claims its name (the deployment's word
    # is final: a mis-declared entry costs the tool a loud ERROR and its
    # absence, never a pack's entry serving it in its place). A name
    # declared TWICE IN ONE document is the startup error it always was:
    # a duplicate exposed name is an ambiguity the model would see.
    seen: dict[str, Path] = {}
    usable: list[CatalogEntry] = []
    declared = declarations if declarations is not None else {}
    for entry_location, document, owner in documents:
        doc_seen: set[str] = set()
        for entry in document.tools:
            if entry.name in doc_seen:
                # The name twice in ONE document: an ambiguity the model
                # would see.
                raise CatalogError(
                    f"the tool catalog {entry_location} declares {entry.name!r} twice: "
                    f"a duplicate exposed name is a startup error"
                )
            doc_seen.add(entry.name)
            if entry.name in seen:
                # The name is already declared: the declaration read
                # FIRST decides it (the deployment's document is read
                # first). The later entry is overridden, never an error:
                # one mis-declared entry costs the ENTRY, not the
                # deployment.
                logger.warning(
                    "the tool catalog %s declares %r, which %s already declares: "
                    "the first declaration decides the name",
                    entry_location,
                    entry.name,
                    seen[entry.name],
                )
                continue
            seen[entry.name] = entry_location
            if owner is not None and entry.source != owner:
                refusal = (
                    f"the entry names source {entry.source!r} and the pack's document belongs to {owner!r}: "
                    "a pack ships the entries of its own tool only"
                )
            else:
                refusal = _refusal(entry, served_names, declared)
            if refusal is None and entry.budget is not None:
                refusal = _check_budget(entry, ceiling)
            if refusal is not None:
                # The ENTRY is refused, not the catalog: the tool is absent
                # (never listed, never dispatchable), and the rest of the
                # deployment's tools keep working. One mis-declared entry does
                # not take the whole run surface down — a budget that would
                # widen the ceiling included (the Decision's one rule; the
                # whole-file failure stays the DUPLICATE's alone).
                logger.error(
                    "the tool catalog %s declares %r: %s — the entry is refused and the tool is absent",
                    entry_location,
                    entry.name,
                    refusal,
                )
                continue
            usable.append(entry)
            if entry.name not in served_names[entry.source]:
                logger.warning(
                    "the tool catalog %s declares %r, which the source %r does not serve: the tool is absent",
                    entry_location,
                    entry.name,
                    entry.source,
                )
    return ToolCatalog(tuple(usable))


def _read_document(location: Path) -> CatalogDocument:
    """One catalog document, read and validated — the ONE read home.

    A missing file, an unreadable file and a file that does not carry the
    declared shape each fail the whole deployment: the run surface cannot
    serve a tool it cannot read.
    """
    try:
        raw = read_catalog_json(location)
    except FileNotFoundError as missing:
        raise CatalogError(
            f"the tool catalog {location} is missing: the run surface declares no tool without it"
        ) from missing
    except (OSError, json.JSONDecodeError, UnicodeDecodeError) as broken:
        raise CatalogError(f"the tool catalog {location} is not readable JSON: {broken}") from broken
    try:
        return CatalogDocument.model_validate(raw)
    except ValidationError as invalid:
        raise CatalogError(f"the tool catalog {location} does not carry the declared shape: {invalid}") from invalid


def _refusal(
    entry: CatalogEntry,
    served_names: Mapping[str, frozenset[str]],
    declarations: Mapping[str, SourceDeclaration],
) -> str | None:
    """Why this entry cannot be served HERE, or ``None`` when it can.

    Every reason is a fact — the entry's OWN SHAPE (what it declares and
    what it lacks: the server/tool pair, the kind rules below) or THIS
    deployment's capabilities: an entry that names a source this deployment does
    not declare, a server-scoped tool on a source that declares no
    discovery, a server-scoped entry that names only one of its
    server/tool pair (the discovery binds the pair, not either half), a
    server-scoped tool the startup discovery did not serve,
    a required scope (the enforcement lands with the identity slice), a
    write without an approval (the approval pause is the only write
    path — ADR agentic-006 §3), a server-scoped entry that declares no
    kind (a discovered tool's kind is the deployment's declaration — an
    unclassified tool settles no fact), a static entry that declares one
    (a static tool's kind is its definition's declaration — a second
    declaration is a copy that can drift), a server-scoped entry that
    declares no text field (a discovered tool's scannable text is the
    deployment's declaration — an unscanned tool is a silent pass), a
    static entry that declares one (a static tool's text fields are its
    definition's declaration — the same copy that can drift), an approval
    entry on a source that declares no approval fact (the route exists
    only on the sources that declare it — elsewhere the entry would
    register UNMARKED), an entry that declares no egress class (egress is
    required and has no default), an egress class the entry's source does
    not declare (a source declares the classes it implements), an
    ``external`` entry (no pack declares that class yet) and an external
    entry that names no destination, and
    an open-web egress whose source does not DECLARE the PII egress path. The tool is ABSENT
    rather than served unenforced. A server-scoped entry is honoured only
    on a source that declares the discovery AND only for a tool that
    discovery SERVED; an open_web entry is honoured only when its source
    declares that path (the adapter carries the Server-Side Tools rule);
    a source that declares none is refused here, and an UNDECLARED source
    takes the undeclared-source refusal above.
    """
    if entry.source not in served_names:
        return (
            f"it names the source {entry.source!r}, which this deployment does not declare "
            f"(declared: {', '.join(sorted(served_names))})"
        )
    source_declaration = declarations.get(entry.source, SourceDeclaration())
    if entry.server is not None or entry.tool is not None:
        # The refusals key on the entry's OWN SHAPE (#2290): what it
        # declares and what it lacks — never on ``entry.server`` alone,
        # which a malformed entry may carry wrongly.
        if entry.server is None or entry.tool is None:
            return (
                f"it names only one of the pair a discovered tool is addressed by "
                f"(server={entry.server!r}, tool={entry.tool!r}): a server-scoped entry declares "
                "its server AND its tool — the discovery binds the pair, not either half"
            )
        if not source_declaration.server_scoped:
            return "it is a server-scoped tool: no MCP source is deployed yet"
        if ENV_SAFE_SERVER_NAME.fullmatch(entry.server) is None:
            return (
                f"its server name {entry.server!r} carries characters outside [A-Za-z0-9_]: the URL knob "
                "derivation AGENT_MCP_SERVER_<SERVER>_URL cannot express it"
            )
        if entry.name not in served_names[entry.source]:
            return (
                f"it names server {entry.server!r} / tool {entry.tool!r}, which the source's startup "
                "discovery did not serve"
            )
        if entry.kind is None:
            return (
                "it declares no kind: a discovered tool's kind is the deployment's declaration "
                "('retrieval', 'fact' or 'scratch'), and a tool nobody classified settles no fact"
            )
        if entry.text_fields is None:
            return (
                "it declares no text field: a discovered tool's scannable text is the deployment's "
                "declaration (an empty list says it yields none), and a tool nobody read is a silent pass"
            )
    else:
        if entry.kind is not None:
            return (
                "it declares a kind: a static tool's kind is its definition's declaration, and a "
                "second declaration is a copy that can drift"
            )
        if entry.text_fields is not None:
            return (
                "it declares text fields: a static tool's scannable text is its definition's "
                "declaration, and a second declaration is a copy that can drift"
            )
    if entry.scopes:
        return (
            f"it requires scopes ({', '.join(entry.scopes)}): the identity slice that enforces them "
            "has not landed, and a scope that reads as enforced would be a lie"
        )
    if entry.risk == RISK_WRITE and not entry.requires_approval:
        return "it is a write without an approval: no write reaches a tool outside the approval pause"
    if entry.requires_approval and not source_declaration.approval_capable:
        return (
            f"its source {entry.source!r} does not carry the approval fact: the approval route exists "
            "only on the sources that declare it, and an approval entry elsewhere would register "
            "unmarked and dispatch unapproved"
        )
    egress_refusal = _egress_refusal(entry, declarations)
    if egress_refusal is not None:
        return egress_refusal
    return None


def _egress_refusal(entry: CatalogEntry, declarations: Mapping[str, SourceDeclaration]) -> str | None:
    """The egress rules: where this entry's call may leave, and whether
    this deployment can HONOUR that.

    Three rules, in the order their specificity deserves:

    * the class is REQUIRED and has NO default — an entry that declares
      none is refused (there is no "internal unless said otherwise": an
      undeclared egress is an egress nobody policed);
    * an ``external`` entry names its destination, and the class is
      refused OUTRIGHT until a pack declares it (no pack does today, and
      none is built for one — ADR agentic-018 T7). The destination rule
      comes FIRST so the more specific refusal is the one that names the
      defect;
    * the class the entry declares is one its SOURCE declares — a source
      declares the classes it implements, and an entry asking for a class
      nobody implements is an egress nobody honours.

    The open-web class keeps its own wording: an ``open_web`` source's
    query passes the pii-service before it leaves (the Server-Side Tools
    rule), so a source that declares no such path cannot honour it.
    """
    if entry.egress is None:
        return (
            "it declares no egress class: egress is required (internal | open_web | external) and has "
            "no default — an undeclared egress is an egress nobody policed"
        )
    if entry.egress == EGRESS_EXTERNAL:
        if not entry.destination or not entry.destination.strip():
            return (
                "it declares the external egress class and names no destination: an external entry "
                "must say where it reaches, or the exit is one nobody can police"
            )
        return "it declares the external egress class: no pack declares that class yet, so the deployment refuses it"
    declared = declarations.get(entry.source, SourceDeclaration()).egress_classes
    if entry.egress not in declared:
        if entry.egress == EGRESS_OPEN_WEB:
            return (
                "it has an open-web egress and its source declares no PII egress path: "
                "the deployment cannot honour the Server-Side Tools rule for it"
            )
        return (
            f"it declares the {entry.egress} egress class and its source {entry.source!r} declares "
            f"({', '.join(sorted(declared)) or 'none'}): a source declares the classes it implements, "
            "and an egress nobody implements is an egress nobody honours"
        )
    return None


def _check_budget(entry: CatalogEntry, ceiling: OperationBudget) -> str | None:
    """The catalog may TIGHTEN the deployment's budget, never widen it.

    The refusal is the ENTRY's (the Decision's one rule): a tool whose
    budget would widen the ceiling is a tool this deployment must not
    serve — it is refused with the loud startup ERROR and stays absent,
    like every other per-entry refusal. The whole-file failure stays the
    DUPLICATE's alone: two tools behind one name is the file's own
    defect; a too-wide budget names one entry.
    """
    declared = entry.budget
    for dimension, value, limit in (
        ("timeout_ms", declared.timeout_ms, ceiling.timeout_ms),
        ("max_results", declared.max_results, ceiling.max_results),
        ("max_result_bytes", declared.max_result_bytes, ceiling.max_result_bytes),
    ):
        if value > limit:
            return (
                f"its budget declares {dimension}={value}, above the deployment's ceiling "
                f"{limit}: the catalog may tighten a budget, never widen it"
            )
    return None


def _budget_overrides(catalog: ToolCatalog) -> dict[str, OperationBudget]:
    """The per-tool budgets the catalog declares — each one already
    validated against the deployment's ceiling.

    PRIVATE: the only reader is this module's own source factory, which
    hands the map to every declared source's builder. One reader, so the
    budgets cannot be read differently on the way to a source. The entry's
    ``budget`` IS an ``OperationBudget`` (one model, no conversion), so
    the value hands through untouched.
    """
    return {entry.name: entry.budget for entry in catalog.entries if entry.budget is not None}


def build_tool_source_factory(
    *,
    catalog: ToolCatalog,
    declared_sources: Sequence[DeclaredSource],
) -> Callable[[ToolSourceContext], tuple[tuple[ToolDefinition, ToolExecutor], ...]]:
    """The host's per-request factory: the declared sources, filtered by the catalog.

    The DECLARATION lives with the host — it names the sources a
    deployment runs, and how each is built. The core asks this factory,
    per request, for the pairs to register.

    The catalog filters what the sources offer: a tool the catalog does
    not name, does not allow, or names on another source is not offered
    at all — so the registry never carries it, the model never sees it,
    and the dispatcher refuses it by name.

    The MECHANICAL budget hand-off: the catalog's per-tool bounds are read
    ONCE here (``_budget_overrides``) and handed to every ``build`` with the
    bundle. A declared source that ignores the argument still RECEIVES it;
    a factory path that bypasses ``DeclaredSource`` entirely (the suites'
    direct ``tool_source_factory`` helpers) never sees the map — that is
    the forgetting path this signature closed, and the suites keep one
    deliberate demonstration of it.
    """

    catalog_budgets = _budget_overrides(catalog)

    def factory(bundle: ToolSourceContext) -> tuple[tuple[ToolDefinition, ToolExecutor], ...]:
        offered: list[tuple[ToolDefinition, ToolExecutor]] = []
        for declared in declared_sources:
            source = declared.build(bundle, budgets=catalog_budgets)
            for definition, executor in source.tools(bundle.context, bundle.bearer):
                entry = catalog.entry(definition.name)
                if entry is None or not entry.allow:
                    continue
                if entry.source != declared.source_id:
                    continue
                offered.append((definition, executor))
        return tuple(offered)

    return factory
