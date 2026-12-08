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

  it('passes the profile list to BOTH compose invocations', () => {
    // The list is only worth building if the commands use it: a refactor
    // that computes the fact and stops interpolating it would leave the
    // agent tier dropped, with the contract above still green.
    const uses = [...code.matchAll(/\{\{ _compose_profiles \}\}/g)].length;
    expect(uses).toBeGreaterThanOrEqual(2);
  });

  it('exempts the agent run-store one-shot from the post-deploy replica gate', () => {
    // The one-shot completes and sits at 0/1 forever. The gate reads a
    // 0/N replica count as unhealthy and would never converge.
    expect(code).toContain("reject('search', 'agent-run-store-migrations')");
  });

  it('checks the one-shot COMPLETED, so a failed provisioning cannot pass the deploy', () => {
    // The name-based exemption above cannot tell a completed one-shot
    // from a failed one (both read 0/1). The completion is checked on the
    // task's own state, so a failed provisioning stops the deploy instead
    // of leaving an unprovisioned store behind a green deployment. The
    // check anchors to the NEWEST task (head -n 1): `docker service ps`
    // keeps task history, so a previously-completed attempt must not
    // vouch for a newer running or failed one. The expected string is the
    // one Docker actually prints: the swarm task state is `complete`
    // (moby api/types/swarm/task.go) and the CLI's CurrentState renders
    // it capitalize-first — "Complete 30 seconds ago". There is no
    // "Completed" spelling in any task state; matching one would never
    // terminate and fail every agent-enabled deploy.
    const tasks = code.split(/^ {4}- name:/m).slice(1);
    const completion = tasks.find((task) => task.includes('agent-run-store-migrations') && task.includes('service ps'));
    expect(completion).toBeDefined();
    expect(completion).toMatch(/is search\('Complete'\)/);
    expect(completion).toMatch(/head -n 1/);
  });

  it('refuses the retrieval knobs the agent lane cannot serve, naming each knob', () => {
    const assertTasks = code.split(/^ {4}- name:/m).slice(1);
    const refusal = assertTasks.find((task) => task.includes('retriever_arango_search_mode'));
    expect(refusal).toBeDefined();
    expect(refusal).toMatch(/agent_enabled/);
    for (const knob of [
      'retriever_arango_search_mode',
      'retriever_arango_search_start',
      'retriever_arango_distance_strategy',
      'retriever_arango_filter_strategy'
    ]) {
      expect(refusal).toContain(knob);
    }
    expect(refusal).toContain('RETRIEVER_ARANGO_SEARCH_MODE');
  });
});
