"""Pipelines — core code above the runtime port (ADR agentic-006).

A pipeline is ordered, typed steps that pass serializable state. The
runner emits the seam's step events; the kinds themselves live in
:mod:`agent.events`. The pause pair and its resume machinery are slice
S6 — nothing of them lives here.
"""
