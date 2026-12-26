'use strict';

// The agent-service endpoint helper. The agent is the only answering path for
// both query entries (the streaming one and the non-streaming JSON one): there
// is no deployment switch behind it.

// The compose service name + the port the agent-service binds (the healthcheck
// probes 127.0.0.1:8010). The code default matches the compose entry, so an
// operator override is optional, never required.
const DEFAULT_AGENT_SERVICE_URL = 'http://agent-service:8010';

// The run surface the agent service serves: its app exposes exactly three
// routes (`/health`, `/ready` and this one), so a POST to the bare base URL
// is a 404 on every agentic turn. The path is JOINED HERE, in the one place
// that owns the agent endpoint — the operator configures the BASE
// (host:port) and the BFF appends the surface the agent serves. A
// deployment that already names the full path (the V08 rehearsal did) must
// not get the path twice.
const AGENT_RUN_PATH = '/v1/runs';

/**
 * The agent-service BASE url — the operator's AGENT_SERVICE_URL override, or
 * the compose default.
 *
 * Read per call (a constant, not a knob an operator flips at runtime — but a
 * function keeps the test surface honest about where the value comes from).
 *
 * The configured value is the BASE (host:port); the run surface the agent
 * serves is appended here, so the wire contract is joined in ONE place. A
 * deployment that already names the full path (the V08 rehearsal configured
 * `AGENT_SERVICE_URL=…/v1/runs`) must not get the path twice.
 *
 * @returns {string} The URL a run is POSTed to.
 */
function agentServiceUrl() {
  const configured = (process.env.AGENT_SERVICE_URL ?? '').trim();
  return configured || DEFAULT_AGENT_SERVICE_URL;
}

/**
 * The agent-service RUN endpoint the BFF POSTs to — the base url with the
 * run surface named.
 *
 * The path is appended HERE, once, so every consumer of the agent seam dials
 * the same url and the shipped default works without an operator override.
 * A configured url that ALREADY names the run surface is used as it stands:
 * a deployment that pinned the full path (`…:8010/v1/runs`) keeps working,
 * and the two spellings cannot disagree about where the seam lives.
 *
 * @returns {string} The absolute url of POST /v1/runs.
 */
function agentRunUrl() {
  const base = agentServiceUrl().replace(/\/+$/, '');
  return base.endsWith(AGENT_RUN_PATH) ? base : `${base}${AGENT_RUN_PATH}`;
}

module.exports = { agentServiceUrl, agentRunUrl };
