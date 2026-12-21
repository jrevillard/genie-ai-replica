# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The TEI adapters' shared HTTP header policy: the endpoint-auth contract
both model calls encode (one home, never two drifting copies)."""


def auth_headers(bearer: str | None) -> dict:
    """The Authorization headers one direct model-endpoint call carries.

    The bearer per call, never on a session (deployed: same server, same
    auth). No key, no header.
    """
    return {"Authorization": f"Bearer {bearer}"} if bearer else {}
