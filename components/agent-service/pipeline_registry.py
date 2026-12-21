# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""Host infrastructure: the deployment's declared pipelines.

The plan -> pipeline mapping is the HOST's declaration. The core resolves
a plan through the mapping it is handed and names no plan of its own, so
a capability that ships a pipeline adds a ROW here — never a kernel edit.
"""

from collections.abc import Mapping

from pipelines.base import PipelineSpec
from pipelines.errand import ERRAND
from pipelines.extended_research import EXTENDED_RESEARCH

DECLARED_PIPELINES: Mapping[str, PipelineSpec] = {
    EXTENDED_RESEARCH.name: EXTENDED_RESEARCH,
    ERRAND.name: ERRAND,
}
