# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
# Scheduler mock MCP server — MCPServer over Streamable HTTP (port 8090).
# The demo upstream the agent service consumes through its MCP tool source.

FROM python:3.11-slim AS runtime

# Security: non-root user (the compose no-root contract —
# tests/compose-non-root/check-runtime.sh inspects this image's processes).
RUN useradd --create-home --uid 10001 mockuser

WORKDIR /app

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY server.py .

USER mockuser
EXPOSE 8090

# No HEALTHCHECK: the MCPServer serves /mcp as a JSON-RPC endpoint (a plain
# GET without a session does not return a pollable 200), so there is no
# honest single-URL liveness probe to run from inside the image. Compose
# wiring decides service health by its own means.
CMD ["python", "server.py", "--host", "0.0.0.0", "--port", "8090"]
