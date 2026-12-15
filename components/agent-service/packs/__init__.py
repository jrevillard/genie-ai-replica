# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The pack layer: the capabilities that ship outside the kernel.

A pack carries its own port, its own adapter, its own tool source and its
own catalog entries. It imports the kernel through ONE module — the seam
(``agent.kernel_contracts``) — and the host declares it with one row.
"""
