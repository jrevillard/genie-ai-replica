# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The confidence-time score calibration, asserted against the recorded contract.

``RERANKER_SCORE_CALIBRATION`` maps a raw reranker score for CONFIDENCE use
only - never for selection or ordering. ``none`` (the deployed default)
keeps the raw score; ``sigmoid`` maps it through
``1/(1+exp(-score/temperature))`` with overflow saturation.
"""

import math

import pytest

from capabilities.score_calibration import ScoreCalibrator


def test_none_calibration_returns_the_raw_score():
    calibrate = ScoreCalibrator.from_env({"RERANKER_SCORE_CALIBRATION": "none"})
    assert calibrate(0.674801) == 0.674801


def test_sigmoid_calibration_maps_for_confidence():
    calibrate = ScoreCalibrator.from_env(
        {"RERANKER_SCORE_CALIBRATION": "sigmoid", "RERANKER_SCORE_TEMPERATURE": "1.0"}
    )
    assert calibrate(0.0) == pytest.approx(0.5)
    assert calibrate(-10000.0) == pytest.approx(0.0)
    assert calibrate(10000.0) == pytest.approx(1.0)


def test_temperature_scales_the_sigmoid():
    warm = ScoreCalibrator.from_env(
        {"RERANKER_SCORE_CALIBRATION": "sigmoid", "RERANKER_SCORE_TEMPERATURE": "2.0"}
    )
    assert warm(1.0) == pytest.approx(1 / (1 + math.exp(-0.5)))


def test_unset_env_is_the_deployed_default():
    calibrate = ScoreCalibrator.from_env({})
    assert calibrate(0.42) == 0.42
