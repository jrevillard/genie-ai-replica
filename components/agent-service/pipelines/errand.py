# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The errand pipeline (spec §5.6's appointment errand): find the slots,
pause for the caller's choice, execute the recorded booking, confirm by
reading the appointment back.

find (agent, the scheduler's read + the knowledge search) → book (the
declared input pause over ``book_slot``) → execute (the resume step: the
pending call the pause recorded, dispatched through the run's dispatcher
with the CARRIED idempotency key — the resumed segment's first step IS
the pending dispatch) → confirm (direct, no model: ``get_appointment``
reads the booked appointment back — the read-after-write that settles an
unknown write outcome).

The write happens exactly once: the pause records the pending call, the
resume decision fills the slot, and the execute step dispatches through
the run's dispatcher — the carried key rides the executor binding (the
resume's ``ToolSourceContext`` wiring), never the arguments. No step
calls a write tool by itself.

Each step's ``tools`` declaration rides the wiring's build-time refusal
(``build_executors`` scopes per step): a deployment whose declared
sources lack one of these names fails the build, before any step runs —
even though the direct dispatches go through the run's dispatcher, whose
registry carries the whole run's toolset.

The wall-clock shares sum to 0.75 — the same reserve the
extended-research pipeline leaves for the envelope's verification leg,
outside any step.
"""

import json

from agent.dispatcher import dispatch_measured
from capabilities.model import ToolCallRequest

from .base import (
    PAUSE_SLOT_MARKER,
    PAUSE_STEP_KIND,
    RESUME_PENDING_CALLS,
    PauseSpec,
    PipelineSpec,
    PipelineStepError,
    StepBudget,
    StepSpec,
)
from .parsing import parse_string_list_output
from .steps import run_agent_step

# The demo patient: book_slot's real argument shape carries patient_name
# (components/mock-scheduler/server.py — copied verbatim into the pause
# template), and the pipeline cannot know a caller's name at build time.
# The errand is the DEMO pipeline — ONE fixed name is acceptable and is
# declared here as such; a real errand would pause for the patient as a
# second decision. The slot marker stays the ONE value the decision fills.
ERRAND_PATIENT_NAME = "Demo Patient"

FIND_INSTRUCTION = (
    "You find available appointment slots. Call list_slots for the dates "
    "you need, then reply with ONLY a JSON array of the open slots' ids "
    '(e.g. ["s1", "s2"]), no prose, no code fence.'
)

# NO response_format on the find step: the step's loop CALLS TOOLS
# (list_slots) before it answers, and a format's grammar applies to the
# whole completion — with tools and a schema on one request the
# tool-call start token can never be emitted, the model answers the
# schema instead of calling the tool, and the step fabricates slot ids
# from nothing (no 400, no error anywhere). The shaped-output remedy for
# a tool-carrying step is a SPLIT: the tool loop, then a toolless step
# carrying the schema. run_agent_step refuses the combination by name.

SLOT_ID_MAX_CHARS = 64
"""The per-item bound the find step's parse applies: slot ids are short
server identifiers, 64 chars sits far above any real one, and the bound
caps a runaway model reply instead of storing it whole as a pause option."""

UNSETTLED_BOOKING = (
    "the booking's outcome is unsettled (no appointment_id in the execute step's result); confirm refuses to guess"
)


def parse_slot_ids(raw: str) -> list[str]:
    """find's output → the slot ids. Unparseable or empty output is a step
    FAILURE (the runner's contract — the pause step is required): a pause
    with no options is a decision nobody could make, never a silent
    fallback."""
    return parse_string_list_output(raw, step_label="find", item_max=SLOT_ID_MAX_CHARS)


def _slot_options(prior_outputs: dict) -> tuple[str, ...]:
    """The pause's options callable, evaluated ONCE at pause time against
    the prior steps' outputs: the find step's stored output — already
    parsed and re-serialized by the find executor, so this re-reads clean
    JSON — → the option tuple."""
    return tuple(parse_slot_ids(prior_outputs.get("find") or ""))


def bind_executors(base_inputs, model_client, verifier, scoped) -> dict:
    """THIS pipeline's executor binding (the extended-research precedent):
    the instruction and the dispatch shapes live HERE, beside the
    declaration — the driver stays kind-generic, and no other pipeline can
    collide with these step names. The direct dispatches go through the
    run's dispatcher (``base_inputs.dispatcher``) — the ONE path to a
    tool: the budget checks, the tool pair, the evidence feed are the
    dispatcher's, exactly as for a model-issued call."""

    async def run_find(spec, step_input):
        raw = await run_agent_step(
            base_inputs,
            spec,
            scoped[spec.name],
            model_client,
            verifier,
            instruction=FIND_INSTRUCTION,
            question=step_input["question"],
        )
        # The ids are parsed and re-serialized NOW: the stored output is
        # clean JSON, and the pause's options callable re-reads exactly it.
        return json.dumps(parse_slot_ids(raw))

    async def run_execute(spec, step_input):
        # The resume facts the orchestrator seeded under RESUME_PENDING_CALLS:
        # per pending call the tool, the arguments with the decision's option
        # already filled, the CARRIED idempotency key, and whether the
        # decision executes the call. This step never builds a call of its
        # own — it dispatches the recorded one, and the carried key rides
        # the executor binding.
        pending = step_input["prior_state"].get(RESUME_PENDING_CALLS) or ()
        if not pending:
            raise PipelineStepError(f"pipeline step {spec.name!r} found no resume facts to dispatch")
        entries = []
        for index, call in enumerate(pending):
            if not call["executes"]:
                # A refused call dispatches nothing and is recorded as
                # data — the confirm step refuses to settle what never
                # booked, and the honest contract names the chain.
                entries.append({"tool": call["tool"], "executed": False})
                continue
            request = ToolCallRequest(
                call_id=f"{spec.name}-{index}",
                name=call["tool"],
                arguments=dict(call["arguments"]),
            )
            result_json = await dispatch_measured(base_inputs.dispatcher, base_inputs.monitor, request)
            entries.append({"tool": call["tool"], "executed": True, "result": json.loads(result_json)})
        return json.dumps(entries)

    async def run_confirm(spec, step_input):
        # The read-after-write (§8.4): the write's outcome is settled by
        # reading the booked appointment back. The id comes from the
        # execute step's record — a booking whose result carried none is
        # an UNSETTLED write, and this required step refuses honestly
        # (never a confirm of a guessed id). An entry recorded as NOT
        # executed is a SETTLED refusal (the decision declined the
        # booking): the honest answer says the booking was not placed,
        # and NO read-back dispatches — there is no appointment to read.
        executed = json.loads(step_input["prior_state"].get("execute") or "[]")
        booked = next(
            (entry for entry in executed if entry.get("tool") == "book_slot" and entry.get("executed")),
            None,
        )
        if booked is None:
            if any(entry.get("tool") == "book_slot" and entry.get("executed") is False for entry in executed):
                return json.dumps({"booked": False, "reason": "the booking was not placed: the decision declined it"})
            raise RuntimeError(UNSETTLED_BOOKING)
        booking = booked.get("result") or {}
        appointment_id = (booking.get("result") or {}).get("appointment_id")
        if not appointment_id:
            raise RuntimeError(UNSETTLED_BOOKING)
        request = ToolCallRequest(
            call_id=f"{spec.name}-0",
            name="get_appointment",
            arguments={"appointment_id": appointment_id},
        )
        read_json = await dispatch_measured(base_inputs.dispatcher, base_inputs.monitor, request)
        # The verdict through the step output: the settled fact rides to
        # the driver's draft — the delivery the envelope verifies.
        return json.dumps({"booked": True, "appointment_id": appointment_id, "appointment": json.loads(read_json)})

    return {"agent": run_find, "resume": run_execute, "direct": run_confirm}


ERRAND = PipelineSpec(
    name="errand",
    binder=bind_executors,
    steps=(
        StepSpec(
            name="find",
            kind="agent",
            tools=("list_slots", "search_knowledge"),
            required=True,
            # One loop run: the tool-call turn(s) for the dates plus the
            # final JSON array.
            budget=StepBudget(max_model_calls=3, wall_clock_share=0.30, max_tool_calls=2),
        ),
        StepSpec(
            name="book",
            kind=PAUSE_STEP_KIND,
            tools=(),
            required=True,
            budget=StepBudget(max_model_calls=0, wall_clock_share=0.05),
            pause=PauseSpec(
                # The template's argument shape is book_slot's REAL one
                # (components/mock-scheduler/server.py): slot_id + patient_name
                # — the date belongs to list_slots. The ONE {slot} marker
                # marks slot_id as the argument the decision fills.
                tool="book_slot",
                template={"slot_id": PAUSE_SLOT_MARKER, "patient_name": ERRAND_PATIENT_NAME},
                options=_slot_options,
                label="book the appointment slot",
            ),
        ),
        StepSpec(
            name="execute",
            kind="resume",
            tools=("book_slot",),
            required=True,
            budget=StepBudget(max_model_calls=0, wall_clock_share=0.20, max_tool_calls=1),
        ),
        StepSpec(
            name="confirm",
            kind="direct",
            tools=("get_appointment",),
            required=True,
            budget=StepBudget(max_model_calls=0, wall_clock_share=0.20, max_tool_calls=1),
        ),
    ),
)
