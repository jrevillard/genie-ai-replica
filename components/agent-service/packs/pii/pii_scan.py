# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The pack's port for the redaction service — what the pack needs from it.

A port is the pack's own: the kernel's capabilities declare their ports,
and a capability that ships as a pack declares its own the same way.
"""

from typing import Protocol


class PiiScanPort(Protocol):
    """The redaction service's scan: the redacted form of the texts.

    The port names the datum, not the wire: the adapter owns the service's
    own shape, and the tool source owns the contract the kernel sees.
    """

    async def scan(self, texts: list[str]) -> list[str]:
        """The redacted texts, in the order they were handed over."""
        ...
