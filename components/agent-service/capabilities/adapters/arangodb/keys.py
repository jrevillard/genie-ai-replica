# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The agent store adapters' shared key derivation (ADR-017 D2): one
sha256-based recipe, domain-parameterized, so a KDF change lands once and
the at-rest domains stay distinct by construction."""

import base64
import hashlib


def derived_key(secret: str, *, domain: bytes = b"") -> bytes:
    """32 bytes of key material from the deployment's secret, pinned to a
    derivation DOMAIN: two adapters (or two purposes in one) that pass
    different domains never share key material, whatever the secret."""
    return hashlib.sha256(domain + secret.encode("utf-8")).digest()


def fernet_key(secret: str, *, domain: bytes = b"") -> str:
    """The urlsafe-encoded Fernet key form of :func:`derived_key`."""
    return base64.urlsafe_b64encode(derived_key(secret, domain=domain)).decode("ascii")
