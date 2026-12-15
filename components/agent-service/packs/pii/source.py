# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The pack's tool source — the one tool the redaction service serves.

The source declares what it is (its id, the tool it serves, the egress
class it implements) and hands the kernel its pairs. The declaration
travels with the pack: the host reads it off this class, exactly as it
reads the kernel's own sources.
"""

import json
from pathlib import Path
from typing import Annotated

from pydantic import AfterValidator, TypeAdapter

from agent.kernel_contracts import (
    EGRESS_INTERNAL,
    CallerContext,
    OperationBudget,
    ToolDefinition,
    ToolExecutor,
    ToolSourceContext,
    byte_truncate,
)

from .pii_scan import PiiScanPort
from .pii_service import PiiServiceAdapter


def _not_blank(value: str) -> str:
    """A blank text is nothing to redact; any other text travels UNTOUCHED.

    The input's own whitespace is part of the text the model handed over:
    the redacted form keeps it, so the validator checks emptiness without
    rewriting the string.
    """

    if not value.strip():
        raise ValueError("the text to redact must not be blank")
    return value


# The text the tool takes: a non-blank string. The service analyses
# English only — the tool's description says so, so a model that reads it
# hands the service a text it can read.
_REDACT_TEXT = TypeAdapter(Annotated[str, AfterValidator(_not_blank)])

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
    # SCRATCH: the tool works the RUN'S OWN state — the text the model
    # hands it, transformed. It settles nothing about the corpus and
    # cites nothing: a fact would discharge the run's insufficiency
    # reason on the strength of a transformation of the model's own
    # words, and a declared text field would turn those words into a
    # citation candidate. The redacted text is not evidence.
    kind="scratch",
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

    def __init__(self, adapter: PiiScanPort, budget: OperationBudget) -> None:
        self._adapter = adapter
        self._budget = budget

    @classmethod
    def from_bundle(
        cls,
        base_url: str,
        bundle: ToolSourceContext,
        *,
        budgets: dict[str, OperationBudget] | None = None,
        verify: bool = True,
    ) -> "PiiToolSource":
        """The siblings' one construction home: the host's row binds the
        service's URL, the bundle carries the run's ceiling, and the
        catalog's per-tool budget map rides the keyword. The call's bound
        is the tool's: the catalog's override when it declares one, the
        deployment's ceiling otherwise. The TLS knob rides the keyword
        too — the deployment's one outbound-call setting governs the
        pack's call like every other."""
        budget = (budgets or {}).get(REDACT_TEXT_DEFINITION.name, bundle.operation_budget)
        adapter = PiiServiceAdapter(base_url, timeout_s=budget.timeout_ms / 1000, verify=verify)
        return cls(adapter, budget)

    def tools(self, context: CallerContext, bearer: str | None) -> list[tuple[ToolDefinition, ToolExecutor]]:
        """The pair the kernel registers: the definition the model is told
        and the executor that runs it."""
        return [(REDACT_TEXT_DEFINITION, self._executor())]

    def _executor(self) -> ToolExecutor:
        """One tool's execution: the service's redacted text, or the
        structured refusal the dispatcher turns into data.

        The RESULT is clamped to the tool's budget like every sibling
        executor's — the loop puts the serialized result into the model
        message verbatim, so an unclamped payload would ride past the
        evidence budget the run reserved.
        """

        async def execute(arguments: dict) -> dict:
            text = _REDACT_TEXT.validate_python(arguments.get("text"))
            redacted = await self._adapter.scan([text])
            result = {"redacted_text": redacted[0]}
            encoded = json.dumps(result, ensure_ascii=False)
            if len(encoded.encode("utf-8")) > self._budget.max_result_bytes:
                # The MCP executor's exact clamp shape — one truncation
                # envelope across the sources, never a second one.
                return {"payload": byte_truncate(encoded, self._budget.max_result_bytes), "truncated": True}
            return result

        return execute
