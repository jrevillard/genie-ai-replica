# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The pack's adapter: the redaction service over HTTP.

The adapter brings its own client: the kernel's transport seam is a leaf
adapter, and a pack imports the kernel only through the seam module — so
the pack carries the transport it needs. The deployment's TLS-verify knob
rides the client's construction, so one setting governs every outbound
call of the deployment.
"""

import httpx

from agent.kernel_contracts import TransientError

# The scan request's language: the sidecar's only supported one. A
# constant, so the pin and the payload cannot drift apart.
PII_SCAN_LANGUAGE = "en"


class PiiServiceAdapter:
    """The redaction service over HTTP: one POST per call, the redacted
    texts back.

    Every failure is transient: the service either answered with the
    redacted texts or it did not answer, and a call that reached no
    redacted text has no result to report.
    """

    def __init__(
        self,
        base_url: str,
        *,
        timeout_s: float = 10.0,
        transport: httpx.AsyncBaseTransport | None = None,
        verify: bool = True,
    ) -> None:
        self._url = base_url.rstrip("/") + "/v1/pii/scan"
        self._timeout_s = timeout_s
        self._transport = transport
        # The deployment's TLS knob: the pack brings its own client, but
        # the setting that governs every outbound call of the
        # deployment governs this one too.
        self._verify = verify

    async def scan(self, texts: list[str]) -> list[str]:
        """The redacted texts, in the order they were handed over."""
        payload = {
            "texts": [
                {"id": f"text-{index}", "text": text, "language": PII_SCAN_LANGUAGE} for index, text in enumerate(texts)
            ]
        }
        try:
            async with httpx.AsyncClient(
                timeout=self._timeout_s, transport=self._transport, verify=self._verify
            ) as client:
                response = await client.post(self._url, json=payload)
                response.raise_for_status()
                body = response.json()
        except Exception as failure:  # noqa: BLE001 — every scan failure is transient
            raise TransientError(f"the pii scan failed: {type(failure).__name__}: {str(failure)[:200]}") from failure
        results = body.get("results") if isinstance(body, dict) else None
        if not isinstance(results, list) or len(results) != len(texts):
            raise TransientError("the pii scan carried no usable result per text")
        redacted: list[str] = []
        for index, result in enumerate(results):
            # The answer is read by the id it echoes (the service keys its
            # results on the request's ids), and a blank redaction of a
            # non-blank text is the sibling adapter's refusal too: a
            # service that answered nothing usable has not answered.
            if not isinstance(result, dict) or result.get("id") != f"text-{index}":
                raise TransientError("the pii scan carried a result for another text")
            text = result.get("redacted_text")
            if not isinstance(text, str) or not text.strip():
                raise TransientError("the pii scan carried no usable redacted_text")
            redacted.append(text)
        return redacted
