# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The confidence-time score calibration, as the recorded query path measured it.

``RERANKER_SCORE_CALIBRATION`` maps a raw reranker score for CONFIDENCE use
only - never for selection comparisons or ordering, which the retrieval
service owns. ``none`` (the deployed default) keeps the raw score;
``sigmoid`` maps it through ``1/(1+exp(-score/temperature))`` with overflow
saturation.

The retrieval-service deliberately does not carry this: no consumer in that
component computes a confidence. The agent is the consumer (config B's
source_documents scores and the retrieval confidence aggregate), so the
contract lives here, in the agent's own core.
"""

import math
import os


class ScoreCalibrator:
    """A calibrated view of one score, built once per assembly from the env."""

    def __init__(self, calibration: str = "none", temperature: float = 1.0):
        self._calibration = (calibration or "none").strip().lower()
        self._temperature = temperature or 1.0

    @classmethod
    def from_env(cls, env=None) -> "ScoreCalibrator":
        source = os.environ if env is None else env
        return cls(
            calibration=str(source.get("RERANKER_SCORE_CALIBRATION", "none")),
            temperature=float(source.get("RERANKER_SCORE_TEMPERATURE", "1.0") or "1.0"),
        )

    def __call__(self, score: float) -> float:
        try:
            score = float(score)
        except (TypeError, ValueError):
            return 0.0
        if self._calibration != "sigmoid":
            return score
        try:
            return 1.0 / (1.0 + math.exp(-score / self._temperature))
        except OverflowError:
            return 0.0 if score < 0 else 1.0
