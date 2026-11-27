# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The extended-research pipeline: name and spec shell.

The pipeline's steps land with their own change; this module carries
ONLY the declared name so the plan registry can resolve it.
"""

from .base import PipelineSpec

EXTENDED_RESEARCH = PipelineSpec(name="extended_research", steps=())
