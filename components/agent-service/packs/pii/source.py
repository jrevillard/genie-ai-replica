# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The pack's tool source — the one tool the redaction service serves.

The source declares what it is (its id, the tool it serves, the egress
class it implements) and hands the kernel its pairs. The declaration
travels with the pack: the host reads it off this class, exactly as it
reads the kernel's own sources.
"""

from pathlib import Path
from typing import Annotated

from pydantic import StringConstraints, TypeAdapter

from agent.kernel_contracts import (
    EGRESS_INTERNAL,
    CallerContext,
    OperationBudget,
    ToolDefinition,
    ToolExecutor,
    ToolSourceContext,
)

from .pii_service import PiiServiceAdapter

# The text the tool takes: a non-empty string. The service analyses
# English only — the tool's description says so, so a model that reads it
# hands the service a text it can read.
_REDACT_TEXT = TypeAdapter(Annotated[str, StringConstraints(strip_whitespace=True, min_length=1)])

REDACT_TEXT_DEFINITION = ToolDefinition(
    name="redact_text",
    description=(
        "Redact the personal data in a text (names, contact details, identifiers) and return the "
        "redacted form. The text must be in English: the redaction service analyses English only."
    ),
    parameters={
        "type": "object",
        "properties": {
            "text": {"type": "string", "description": "The English text to redact."},
        },
        "required": ["text"],
    },
    kind="fact",
    # Where the result's scannable text lives: the redacted text itself.
    text_fields=("redacted_text",),
)


class PiiToolSource:
    """The redaction service, as a source of tools.

    The pack's own declarations: the id the catalog names it by, the tool
    it serves, the egress class it implements (the call stays inside the
    deployment), and the catalog document its entries travel in.
    """

    source_id = "pii"
    served_tool_names = frozenset({"redact_text"})
    egress_classes = frozenset({EGRESS_INTERNAL})
    # No server-scoped discovery (the tool's name is declared) and no
    # approval fact (the service redacts; it writes nothing).
    server_scoped = False
    approval_capable = False
    # The pack ships its own catalog entries: the document travels WITH
    # the pack, so adding a pack touches nothing outside it.
    catalog_path = Path(__file__).resolve().parent / "catalog.json"

    def __init__(self, adapter: PiiServiceAdapter, operation_budget: OperationBudget, *, budgets=None) -> None:
        self._adapter = adapter
        self._operation_budget = operation_budget
        self._budgets = budgets or {}

    @classmethod
    def from_bundle(
        cls,
        base_url: str,
        bundle: ToolSourceContext,
        *,
        budgets: dict[str, OperationBudget] | None = None,
    ) -> "PiiToolSource":
        """The siblings' one construction home: the host's row binds the
        service's URL, the bundle carries the run's ceiling, and the
        catalog's per-tool budget map rides the keyword."""
        budget = (budgets or {}).get("redact_text", bundle.operation_budget)
        adapter = PiiServiceAdapter(base_url, timeout_s=budget.timeout_ms / 1000)
        return cls(adapter, budget, budgets=budgets)

    def _budget_for(self, name: str) -> OperationBudget:
        """One tool's bound: the catalog's override when it declares one,
        the deployment's ceiling otherwise."""
        return self._budgets.get(name, self._operation_budget)

    def tools(self, context: CallerContext, bearer: str | None) -> list[tuple[ToolDefinition, ToolExecutor]]:
        """The pair the kernel registers: the definition the model is told
        and the executor that runs it."""
        return [(REDACT_TEXT_DEFINITION, self._executor("redact_text"))]

    def _executor(self, name: str) -> ToolExecutor:
        """One tool's execution: the service's redacted text, or the
        structured refusal the dispatcher turns into data."""

        async def execute(arguments: dict) -> dict:
            text = _REDACT_TEXT.validate_python(arguments.get("text"))
            redacted = await self._adapter.scan([text])
            return {"redacted_text": redacted[0]}

        return execute
