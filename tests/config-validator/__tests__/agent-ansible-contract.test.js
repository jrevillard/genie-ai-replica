// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// #2437 / #2425 — the Ansible/Swarm deployment path and the agent tier.
//
// Two static contracts, both read off deploy/ansible/deploy.yml:
//
//   1. the compose profile list carries the `agent` profile, gated on the
//      deployment's own `agent_enabled` (default "0" — today's behavior is
//      unchanged). `docker compose config` DROPS a profile-gated service
//      unless the profile is active, so without the flag the whole agent
//      tier (agent-service, its run-store one-shot, searxng, pii-service)
//      silently never reaches the resolved compose file the stack deploys;
//   2. the post-deploy replica gate exempts the agent's run-store one-shot —
//      a one-shot that completed sits at 0/1 forever, which the gate reads
//      as an unhealthy service and never converges.
//
// And one refusal (#2425): the deploy play refuses the search mode the
// agent lane cannot serve, the way the chart refuses it at render — the
// compose surface has no render step, so this is where an Ansible
// deployment learns about the combination.
//
// Static checks, not a play run: the play targets a real Swarm manager.

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../../..');
const PLAYBOOK = path.join(ROOT, 'deploy', 'ansible', 'deploy.yml');

const read = (p) => fs.readFileSync(p, 'utf8');

/** The playbook's code, comments stripped: a gate must never be satisfied
 * by a comment that mentions the thing. */
const codeOf = (text) =>
  text
    .split('\n')
    .filter((line) => !line.trim().startsWith('#'))
    .join('\n');

describe('the Ansible agent-tier contract', () => {
  let play;
  let code;

  beforeAll(() => {
    play = read(PLAYBOOK);
    code = codeOf(play);
  });

  it('builds the compose profile list with the agent profile gated on agent_enabled', () => {
    const factStart = code.indexOf('_compose_profiles:');
    expect(factStart).toBeGreaterThan(-1);
    const block = code.slice(factStart, code.indexOf('- name:', factStart + 1));
    expect(block).toContain('--profile agent');
    // The gate is the deployment's own var, defaulted off: a deployment
    // that never opts in keeps today's service list.
    expect(block).toMatch(/agent_enabled\s*\|\s*default\('0'\)\s*==\s*'1'/);
  });

  it('exempts the agent run-store one-shot from the post-deploy replica gate', () => {
    // The one-shot completes and sits at 0/1 forever. The gate reads a
    // 0/N replica count as unhealthy and would never converge.
    expect(code).toContain("reject('search', 'agent-run-store-migrations')");
  });

  it('refuses a search mode the agent lane cannot serve, naming the knob', () => {
    const assertTasks = code.split(/^ {4}- name:/m).slice(1);
    const refusal = assertTasks.find((task) => task.includes('retriever_arango_search_mode'));
    expect(refusal).toBeDefined();
    expect(refusal).toMatch(/agent_enabled/);
    expect(refusal).toMatch(/vector/);
    expect(refusal).toContain('RETRIEVER_ARANGO_SEARCH_MODE');
  });
});
