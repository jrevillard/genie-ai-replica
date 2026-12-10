# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The measurement surfaces: the probe, the harnesses and the config-B pipeline.

They assemble their own runtime — the port, the client, the transport — to
measure what a deployment serves. They are not core: the core may not
import them, and they may reach the adapters and the host.

Config B — the fixed no-agent pipeline (``measurement/noagent/``) — belongs here for the
same reason: it has no serving caller. The benchmark drives it, the core
never imports it (ADR agentic-018, T17).
"""
