# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""Config B — the fixed no-agent pipeline. A MEASUREMENT surface.

One single-pass call: preparation → retrieval/reranking/selection (the
``search_knowledge`` capability) → context/prompt construction → one fixed
generation stage → checking/verdict/result assembly, admitted through the
flock slot-pool lane. No agent loop, no tool calls, no multi-step reasoning:
E01 compares this pipeline against config A (the deployed path), which has
no executor and no loop either.

The pipeline has NO serving caller: it is the comparison baseline the
benchmark drives, not a request path. It therefore lives in the measurement
layer — a surface that reaches the core and the host, never the reverse
(ADR agentic-018, T17). The core may not import anything here.

Modules:

* :mod:`generation` — the fixed generation client (recorded payload, discovery).
* :mod:`prompt`   — the ported prompt surface (system default, user template,
  document rendering, abstention injection, history truncation).
* :mod:`pipeline` — the single-pass entry :func:`NoAgentPipeline.run`.

Two modules the pipeline uses live in the CORE, not here: the frozen
env-knob surface (:mod:`agent.config`) and the admission lane's port
(:mod:`agent.lane`) — the serving path reads the same model, window and lane
knobs through the same class, so those knobs have one reader (the bearer,
TLS, translation and probe knobs are read elsewhere too, see that module's
docstring), and the lane has ONE port.

The pipeline calls the capability DIRECTLY — never the executor: config A
has no executor, and the capability's own authorized-set check already
guards the call (the recorded decision).
"""
