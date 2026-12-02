# GENIE.AI agentic runtime — architecture diagram

`agentic-runtime-architecture.html` — a standalone, explorable diagram of the agentic runtime
(pan/zoom, dark/light, Semantic Passport per node, SVG/PNG/WebM export), built with Archify from
`components/agent-service/` and `tests/rag-benchmarks/protocol/` at revision `8556437b`.

**Shown.** The governed config C seam (client → BFF → `POST /v1/runs` SSE → orchestrator →
`governed_run` → `AgentLoop` → `ToolDispatcher` → `ToolRegistry` → `AuthorizedExecutor` → the
capability adapters → ArangoDB / document-repository / okf-server / TEI+vLLM / MCP), the host
wiring (`app.py`, `assembly.py`, `lane.py`, the deployment tool catalog), the legacy config B
in-container no-agent lane, the config A OPEA anchor, the coexistence phase's concurrent agentic
load, and all six trust boundaries (TB-1…TB-6). Every node cites the file:line it comes from
(53 references, verified against the pinned revision); the detail lives in the eight cards below
the diagram.

**Not shown.** The dataprep ingestion path, the OKF publishing path and the OPEA service internals
(the agent-side call sites only); the frontend, the OKF Studio and the mobile app beyond one card
each; the agent pipelines (`pipelines/`) beyond the `plan` field on the seam; and every measurement
number — the diagram carries structure, not the campaign's results.

## Reproducing it

The diagram is a build product of the `archify` skill; the source candidate is kept at
`.archify/architecture-agentic-runtime-2026-12-02/candidate.json` and the build's own reports
(`*.delivery.json`, `*.finalize.json`, `*.browser-check.json`) sit beside the HTML.

**Environment notes (this host, 2026-12-02).** Two things the skill needs, both now durable:

- `~/.claude/skills/archify/explainer/vendor/pele/core.js` was MISSING — the skill's CLI could not
  load at all. Restored from the npm tarball `pele@1.3.0` (sha256 `8c55d4f2…`, the hash the
  vendor README pins) and **tracked in the claude-code-sync payload** (the payload's `.gitignore`
  ignored `core.*` — a glob written for the core dumps of a crashed process — which also matched
  this real source file, so every sync pruned it and re-broke the skill; the glob is now anchored
  on the dump names).
- Chrome needs `ARCHIFY_CHROME=/opt/playwright-browsers/chromium-1255/chrome-linux64/chrome` and
  `ARCHIFY_CHROME_NO_SANDBOX=1` on this host (no usable user-namespace sandbox).

Archify 3.3.2 is installed; 3.3.4 is available upstream and not installed.
