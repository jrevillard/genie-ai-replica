# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The retrieval-service package: core, ports, adapters.

ADR agentic-018 T5: the in-house retrieval service, a hexagon of its own.
It carries no ``comps``, no ``OpeaComponent``, no OPEA protocol, and imports
nothing from ``genie-ai-overlay`` — the architecture test
(``tests/test_architecture.py``) refuses both.
"""
