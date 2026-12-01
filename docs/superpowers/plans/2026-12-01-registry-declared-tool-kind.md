# Registry-declared tool kind — implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the ledger's closed-world name list with a declared tool kind, so a retrieval-shaped MCP tool can never be counted as a settled fact (and never discharge the `no_successful_retrieval` insufficiency reason).

**Architecture:** The kind is a **declared fact** that rides the tool's definition (the one carrier every tool already has), is copied at registration beside the `approval` and `risk` facts, and is read back through the registry (`registry.kind_of(name)`) by the verification ledger's classifier. A static tool's kind is intrinsic to its source (the definition constant); a **discovered** (MCP) tool's kind is declared by the deployment in the catalog entry — the only party that knows what a discovered tool means — and the loader **refuses** a server-scoped entry without one.

**Tech Stack:** Python 3.12 (agent-service, `uv` venv), pytest, pydantic v2 (the catalog's model), JSON catalog file.

**Spec:** `docs/adr/agentic-005-tool-sources-and-mcp-consumption.md` (§3 the catalog; §5 MCP consumption) + the deferred finding recorded in the iteration-2 memory: *"registry-declared tool kind — the classifier is an open-world negation: every successful MCP dispatch settles a fact; correct until an MCP tool is retrieval-shaped."*

## Global Constraints

- The **retrieval extraction** (`retrieved_texts`) stays **name-based** on purpose: it reads payload *shapes* (`search_knowledge` hits, `read_source` provenance+content) that a kind cannot describe. The kind governs the **fact** side only.
- **Fail-closed**: an undeclared kind is NOT a settled fact. A declared kind that is neither `retrieval` nor `fact` is refused at load time, never defaulted.
- **One carrier**: the kind rides the definition; there is no second map that could drift from it.
- The classification contract lives on `_is_settled_fact` (docstring + module docstring) — the contract paragraph must state the new rule, not the old list.
- The F4 behaviour must not regress: the resumed write's successful dispatch still settles a fact and still discharges the insufficiency reason.
- Tests are **mutation-gated**: each new pin must fail when its production line is broken (the house rule).
- No production change without a RED test seen first.

---

### Task 1 — The registration carries the kind, and the registry reads it

**Files:**
- Modify: `components/agent-service/agent/registry.py` (`_RegisteredTool`, `ToolRegistry.register`, `ToolRegistry.kind_of`, `build_registry`'s definition copy)
- Test: `components/agent-service/tests/test_registry_contract.py` (or the existing registry test file)

**Interfaces:**
- Consumes: nothing new.
- Produces: `ToolRegistry.kind_of(name: str) -> str | None` (the declared kind, `None` when the name is not carried or carries none) and a `kind` keyword on `ToolRegistry.register(..., kind: str | None = None)`.

- [ ] **Step 1: Write the failing test**

```python
def test_the_registry_reads_back_the_declared_kind():
    registry = ToolRegistry()
    registry.register(
        ToolDefinition(name="book_slot", description="d", parameters={}),
        _noop_executor,
        kind="fact",
    )
    assert registry.kind_of("book_slot") == "fact"
    assert registry.kind_of("unknown_tool") is None


def test_a_registered_tool_without_a_declared_kind_declares_none():
    registry = ToolRegistry()
    registry.register(ToolDefinition(name="x", description="d", parameters={}), _noop_executor)
    assert registry.kind_of("x") is None
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd components/agent-service && .venv/bin/python -m pytest tests/test_registry_contract.py -k kind -x`
Expected: FAIL — `ToolRegistry.register()` got an unexpected keyword argument `kind`.

- [ ] **Step 3: Write minimal implementation to pass**

In `_RegisteredTool`: `kind: str | None = None`. In `register(..., *, approval: bool = False, risk: str | None = None, kind: str | None = None)`: store it. Add:

```python
    def kind_of(self, name: str) -> str | None:
        """The DECLARED kind this name's registration carries.

        The kind rides the registration beside the approval and the risk
        facts — a scoped view shares the registrations whole, so scoping
        carries it mechanically. ``None`` means the name declares no
        kind: an undeclared tool is NOT a settled fact (the classifier
        fails closed), and a name the registry does not carry answers
        ``None`` too — the dispatch refusal already speaks for those.
        """
        tool = self._tools.get(name)
        return tool.kind if tool is not None else None
```

In `build_registry`, the definition copy must carry the kind (the copy is where the per-run fact lands):

```python
        copied = ToolDefinition(
            name=definition.name,
            description=definition.description,
            parameters=copy.deepcopy(definition.parameters),
            kind=definition.kind,
        )
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `cd components/agent-service && .venv/bin/python -m pytest tests/test_registry_contract.py -x`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add components/agent-service/agent/registry.py components/agent-service/tests/
git commit -m "feat(agent-service): the registration carries the tool's declared kind"
```

---

### Task 2 — The definition carries the kind (the one carrier)

**Files:**
- Modify: `components/agent-service/agent/registry.py` (`ToolDefinition`)
- Modify: `components/agent-service/agent/sources.py` (`SEARCH_KNOWLEDGE_DEFINITION`, `READ_SOURCE_DEFINITION`, `WEB_SEARCH_DEFINITION`, `McpToolBinding`)
- Test: `components/agent-service/tests/test_registry_contract.py`

**Interfaces:**
- Consumes: Task 1's `kind_of`.
- Produces: `ToolDefinition.kind: str | None` — `None` by default; `retrieval` for the three document/web-search definitions; the MCP binding's definition carries the kind the deployment declared.

- [ ] **Step 1: Write the failing test**

```python
def test_the_static_document_tools_declare_the_retrieval_kind():
    assert SEARCH_KNOWLEDGE_DEFINITION.kind == "retrieval"
    assert READ_SOURCE_DEFINITION.kind == "retrieval"
```

- [ ] **Step 2: Run the test to verify it fails**

Expected: FAIL — `ToolDefinition` has no `kind` attribute.

- [ ] **Step 3: Write minimal implementation to pass**

```python
@dataclass(frozen=True)
class ToolDefinition:
    """One tool's model-facing contract: name, description, parameters.

    ``kind`` is the tool's DECLARED kind — ``retrieval`` or ``fact`` —
    and it is NOT part of the model-facing shape (``definitions()`` spells
    the OpenAI shape field by field, so the kind never reaches the
    model). A static tool's kind is intrinsic to its source; a discovered
    tool's kind is declared by the deployment in the catalog entry. An
    undeclared kind (``None``) is not a settled fact — the classifier
    fails closed.
    """

    name: str
    description: str
    parameters: dict[str, Any]
    kind: str | None = None
```

- [ ] **Step 4: Run the test to verify it passes**

- [ ] **Step 5: Commit**

```bash
git commit -m "feat(agent-service): the definition carries the declared kind"
```

---

### Task 3 — The deployment declares a discovered tool's kind, and the loader refuses an entry without one

**Files:**
- Modify: `components/agent-service/tool_catalog.py` (`CatalogEntry`, the loader's per-entry validation)
- Modify: `components/agent-service/app.py` (`_mcp_bindings` — the definition it builds from the discovery carries the entry's kind)
- Modify: `configs/agent/tool-catalog.json` (the three MCP entries declare their kind)
- Test: `components/agent-service/tests/test_tool_catalog.py`

**Interfaces:**
- Consumes: Task 2's `ToolDefinition.kind`.
- Produces: `CatalogEntry.kind: Literal["retrieval", "fact"] | None`; a **server-scoped** entry without a kind is a loader refusal naming the entry; a static entry's kind is ignored (its source's intrinsic kind stands).

- [ ] **Step 1: Write the failing test**

```python
def test_a_server_scoped_entry_without_a_kind_is_refused():
    catalog = _catalog_with({"name": "list_slots", "source": "mcp", "server": "scheduler", "tool": "list_slots"})
    with pytest.raises(CatalogError, match="kind"):
        load_catalog_from(catalog)


def test_a_server_scoped_entry_declares_its_kind():
    catalog = _catalog_with({"name": "list_slots", "source": "mcp", "server": "scheduler",
                              "tool": "list_slots", "kind": "fact"})
    assert load_catalog_from(catalog).entries[0].kind == "fact"
```

- [ ] **Step 2: Run the test to verify it fails**

Expected: FAIL — `CatalogEntry` ignores the unknown `kind` field (or the loader accepts the entry).

- [ ] **Step 3: Write minimal implementation to pass**

`CatalogEntry` gains `kind: Literal["retrieval", "fact"] | None = None`. The loader's per-entry check gains, for server-scoped entries only:

```python
    if entry.server is not None and entry.kind is None:
        return "it declares no kind: a discovered tool's kind is the deployment's declaration"
```

and the refused-entry message must name the field (`kind`).

- [ ] **Step 4: Run the test to verify it passes**

- [ ] **Step 5: Update the deployed catalog**

`configs/agent/tool-catalog.json`: the three MCP entries declare `"kind": "fact"` (`list_slots`, `get_appointment`, `book_slot` — none of them retrieves citable content; they settle facts).

- [ ] **Step 6: Commit**

```bash
git commit -m "feat(agent-service): the deployment declares a discovered tool's kind"
```

---

### Task 4 — The classifier reads the declaration, not a name list

**Files:**
- Modify: `components/agent-service/agent/verification.py` (`_is_settled_fact`, `RetrievalLedger.record`, the module's contract paragraph, the removal of `_HIT_TOOLS`/`_RETRIEVAL_TOOLS` from the fact path)
- Test: `components/agent-service/tests/test_agent_verification.py` (the ledger's own pins)

**Interfaces:**
- Consumes: Task 1's `kind_of`, Task 2's declared kinds.
- Produces: `RetrievalLedger(kind_of=callable | None = None)`; a tool whose declared kind is `fact` settles a fact on a clean success; a tool declared `retrieval`, or declaring nothing, settles nothing.

- [ ] **Step 1: Write the failing tests**

```python
def test_a_declared_fact_tool_settles_a_fact():
    ledger = RetrievalLedger(kind_of=lambda name: "fact")
    ledger.record("book_slot", {"result": {"outcome": "ok"}})
    assert ledger.settled_facts == 1


def test_a_declared_retrieval_tool_settles_nothing():
    ledger = RetrievalLedger(kind_of=lambda name: "retrieval")
    ledger.record("mcp_search_docs", {"result": {"outcome": "ok", "hits": []}})
    assert ledger.settled_facts == 0


def test_an_undeclared_tool_settles_nothing():
    ledger = RetrievalLedger(kind_of=lambda name: None)
    ledger.record("mcp_anything", {"result": {"outcome": "ok"}})
    assert ledger.settled_facts == 0
```

- [ ] **Step 2: Run the tests to verify they fail**

Expected: FAIL — `RetrievalLedger` takes no `kind_of`, and the counter moves on any non-listed name.

- [ ] **Step 3: Write minimal implementation to pass**

```python
def _is_settled_fact(name: str, payload: dict, kind_of: Callable[[str], str | None]) -> bool:
    """Whether one dispatched result is a SETTLED TOOL FACT.

    A settled fact is a tool the deployment DECLARED as a fact (``kind``
    ``fact``) whose result envelope is a success that is not the
    degradation outcome. A tool declared ``retrieval`` settles nothing —
    it is the ledger's own currency, and its emptiness is exactly what
    the no_successful_retrieval reason reads. A tool that declares NO
    kind settles nothing either: the classifier fails closed, so a
    discovered tool nobody classified can never discharge the reason.
    """
    if kind_of(name) != "fact":
        return False
    result = payload.get("result")
    return isinstance(result, dict) and "error" not in payload and result.get("outcome") != "degraded_availability"
```

`RetrievalLedger.__init__` takes `kind_of: Callable[[str], str | None] | None = None` and stores `self._kind_of = kind_of or (lambda _name: None)` — **no default that presumes a fact**.

- [ ] **Step 4: Run the tests to verify they pass**, then the whole ledger suite (the F4 pins must stay green):

Run: `cd components/agent-service && .venv/bin/python -m pytest tests/test_agent_verification.py -x`

- [ ] **Step 5: Mutation-gate the three new pins**

Break each production line in turn and watch the matching pin go red:
- `kind_of(name) != "fact"` → `!= "retrieval"` (the retrieval pin must fail);
- the default resolver → `lambda _name: "fact"` (the undeclared pin must fail);
- the ledger's `self._settled_facts += 1` → removed (the fact pin must fail).

- [ ] **Step 6: Commit**

```bash
git commit -m "fix(agent): the settled-fact classifier reads the declared kind, not a name list"
```

---

### Task 5 — The run's registry reaches the ledger

**Files:**
- Modify: `components/agent-service/agent/verification.py` (`VerificationPipeline.__init__` takes `kind_of` and hands it to the ledger)
- Modify: `components/agent-service/agent/orchestrator.py` (the one place that builds the registry and the verifier side by side)
- Test: `components/agent-service/tests/test_agent_governed_flow.py` (the run-level pin)

**Interfaces:**
- Consumes: Task 4's `RetrievalLedger(kind_of=...)`.
- Produces: `VerificationPipeline(..., kind_of=registry.kind_of)` — the run's registry is the only authority on what a tool is.

- [ ] **Step 1: Write the failing test**

```python
async def test_a_run_with_a_declared_fact_tool_settles_the_fact():
    # a registry whose tool declares kind="fact", a dispatcher that
    # dispatches it successfully, a verifier over the SAME registry
    assert verifier.ledger.settled_facts == 1
```

- [ ] **Step 2: Run the test to verify it fails**

Expected: FAIL — the ledger counts the fact through the old name list only for the names it knows.

- [ ] **Step 3: Write minimal implementation to pass**

In `VerificationPipeline.__init__`: `kind_of: Callable[[str], str | None] | None = None` → `self.ledger = RetrievalLedger(kind_of=kind_of)`.

In `orchestrator.py`, where the registry and the verifier are built side by side:

```python
            verifier = VerificationPipeline(
                ...,
                kind_of=registry.kind_of,
            )
```

- [ ] **Step 4: Run the test to verify it passes**, then the whole agent-service suite.

- [ ] **Step 5: Commit**

```bash
git commit -m "feat(agent-service): the run's registry is the ledger's kind authority"
```

---

### Task 6 — The contract text, the gates, the review

**Files:**
- Modify: the contract paragraphs in `components/agent-service/agent/verification.py` (module docstring + `RetrievalLedger`'s class docstring) and in `components/agent-service/agent/registry.py`
- Modify: `docs/adr/agentic-005-tool-sources-and-mcp-consumption.md` (the catalog's §3 gains the kind declaration; the amendment records the fail-closed rule)

**Interfaces:**
- Consumes: everything above.
- Produces: the contract that the code now implements.

- [ ] **Step 1: Rewrite the contract paragraphs** — the fact rule reads the declaration; the name list is gone from the fact path; the retrieval extraction stays shape-based. No comment describes a rule the code does not implement.

- [ ] **Step 2: Run the full gates**

```bash
cd components/agent-service && .venv/bin/python -m pytest tests/ -x
cd components/agent-service && .venv/bin/ruff check . && .venv/bin/ruff format --check .
cd components/agent-service && .venv/bin/python -m pytest tests/test_architecture.py -x
```

- [ ] **Step 3: Run the review cycle** (the house process): r1/r2 reviews over the whole diff → `/simplify` (4 angles) → `/test-audit` → re-review if the SHA changed.

- [ ] **Step 4: Commit + open the MR** (target `feat/agentic-foundations/prd`, `Closes #<issue>`), monitor the pipeline, merge with `-f squash=true`.

---

## The self-review (this plan, checked against its own spec)

- **Spec coverage:** the finding is one behaviour (a retrieval-shaped discovered tool must not settle a fact) → Tasks 1–5 deliver it; Task 6 delivers the contract. The catalog's refusal (Task 3) is the fail-closed half — without it, an MCP entry could ship undeclared and silently behave as "not a fact", which is the safe side but leaves the deployment unable to express a fact tool. With it, the deployment must say what each discovered tool means.
- **Placeholder scan:** no TBD, no "similar to Task N", every step names its command and its expected result.
- **Type consistency:** `kind: str | None` on the definition and the registration; `kind_of(name) -> str | None` on the registry; `RetrievalLedger(kind_of=...)`; `CatalogEntry.kind: Literal["retrieval", "fact"] | None`. Task 1's `kind_of` returns the registration's kind; Task 2's definition copy carries it; the two agree because `build_registry` copies the definition's kind onto the registration.
