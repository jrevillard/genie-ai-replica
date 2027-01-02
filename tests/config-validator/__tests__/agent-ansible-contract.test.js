// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// #2437 / #2425 — the Ansible/Swarm deployment path and the agent tier.
//
// Two static contracts, both read off deploy/ansible/deploy.yml:
//
//   1. the compose profile list carries no retired `agent` or `legacy-query`
//      profile (the agent tier is always-on since #3127 Phase 1 / #3142) and
//      the `okf` profile, gated on `okf_enabled` (#2465).
//      `docker compose config` DROPS a profile-gated service
//      unless the profile is active, so the okf profile must stay gated;
//   2. the post-deploy replica gate exempts the agent's run-store one-shot —
//      a one-shot that completed sits at 0/1 forever, which the gate reads
//      as an unhealthy service and never converges.
//
// And one refusal (#2425): the deploy play refuses the retrieval knobs the
// agent lane cannot serve, the way the chart refuses them at render — the
// compose surface has no render step, so this is where an Ansible
// deployment learns about the combination. The assert's accepted values
// are pinned against the ADAPTER's own source (the same parse the
// retrieval-knob gate derives its sets from), so the deploy's copy of the
// rule cannot drift from the code that enforces it.
//
// Static checks, not a play run: the play targets a real Swarm manager.

'use strict';

const fs = require('fs');
const path = require('path');
const yaml = require('yaml');
const { stripCommentLines } = require('../validators/parse-env-template');
const { parseAdapterSurface, ENV_CONFIG_FILE, REFUSED_KNOBS } = require('../validators/validate-agent-retrieval-knobs');

const ROOT = path.resolve(__dirname, '../../..');
const PLAYBOOK = path.join(ROOT, 'deploy', 'ansible', 'deploy.yml');

describe('the Ansible agent-tier contract', () => {
  let playbook;
  let code;
  let surface;
  let composeProfilesBlock;

  beforeAll(() => {
    // The playbook must be VALID YAML before any text-level contract is
    // read off it: these gates grep the file's text, and a structural
    // break (a key at the wrong indent) passes every grep while the play
    // itself fails the pipeline's syntax check. Parsing here is the
    // cheapest local guard for that class.
    playbook = yaml.parse(fs.readFileSync(PLAYBOOK, 'utf8'));
    code = stripCommentLines(fs.readFileSync(PLAYBOOK, 'utf8'));
    surface = parseAdapterSurface(fs.readFileSync(path.join(ROOT, ENV_CONFIG_FILE), 'utf8')).surface;
    // The profile-list fact, sliced once: both gates below read it, and a
    // slice per test silently drifts if one re-anchors.
    const factStart = code.indexOf('_compose_profiles:');
    expect(factStart).toBeGreaterThan(-1);
    composeProfilesBlock = code.slice(factStart, code.indexOf('- name:', factStart + 1));
  });

  it('the playbook parses as YAML (a text gate cannot see a structural break)', () => {
    // Proven in the negative: the break this guards (a task key placed
    // between `that:` and its list, at the list's own indent) passes every
    // grep in this file while ansible-playbook rejects the file.
    expect(Array.isArray(playbook)).toBe(true);
    const refusalPlay = playbook.find((play) => (play.name || '').includes('Generate .env and deploy stack'));
    expect(refusalPlay).toBeDefined();
    const names = refusalPlay.tasks.map((task) => task.name || '');
    expect(names.some((name) => name.includes('Refuse the retrieval knobs'))).toBe(true);
  });

  it('builds the compose profile list with the optional agent profile gated on agent_web_search_enabled', () => {
    // The core agent stack is always-on (#3142); the optional web-search
    // pair (searxng, pii-service) keeps the `agent` profile and must be
    // activated when agent_web_search_enabled=1. The retired legacy-query
    // profile must never render.
    expect(composeProfilesBlock).toContain('--profile agent');
    expect(composeProfilesBlock).toMatch(
      /agent_web_search_enabled\s*\|\s*default\('0',\s*true\)\s*\|\s*string\s*\|\s*trim\s*\|\s*lower\)\s*not\s+in\s+\['',\s*'false',\s*'0'\]\s*%\}--profile agent/
    );
    expect(composeProfilesBlock).not.toContain('--profile legacy-query');
    expect(composeProfilesBlock).not.toMatch(/agent_enabled/);
  });

  it('builds the compose profile list with the okf profile gated on okf_enabled (#2465)', () => {
    // Same defect class as the agent profile: `docker compose config`
    // drops okf-server and ragas-service unless the okf profile is
    // active, so a venue with okf_enabled=1 deployed every OKF surface
    // except the containers themselves.
    expect(composeProfilesBlock).toContain('--profile okf');
    expect(composeProfilesBlock).toMatch(
      /okf_enabled\s*\|\s*default\('0',\s*true\)\s*\|\s*string\s*\|\s*trim\s*\|\s*lower\)\s*not\s+in\s+\['',\s*'false',\s*'0'\s*\]/
    );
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

  it('keeps comment text out of the replica gate until expression', () => {
    // YAML has no comments inside a block scalar: a comment line inside
    // `until: >` becomes EXPRESSION TEXT, and a bare '#' in a Jinja
    // conditional is a TemplateSyntaxError at run time - the file still
    // parses, the syntax check still passes, and only a real deploy
    // reaches the break (proven in the negative on this MR: the exact
    // break CI's parse gate could not see). The parsed until value must
    // therefore carry no '#' at all.
    const healthTask = playbook
      .flatMap((play) => play.tasks || [])
      .find((task) => (task.name || '').startsWith('Verify all running services are healthy'));
    expect(healthTask).toBeDefined();
    expect({ untilHasHash: (healthTask.until || '').includes('#') }).toEqual({ untilHasHash: false });
  });

  it('checks the one-shot COMPLETED, so a failed provisioning cannot pass the deploy', () => {
    // The name-based exemption above cannot tell a completed one-shot
    // from a failed one (both read 0/1); the completion is checked on the
    // newest task's own state, so a failed provisioning stops the deploy.
    // The load-bearing facts (why head -n 1, why the exact spelling
    // 'Complete') live in the playbook task's own comment.
    const tasks = code.split(/^ {4}- name:/m).slice(1);
    const completion = tasks.find((task) => task.includes('agent-run-store-migrations') && task.includes('service ps'));
    expect(completion).toBeDefined();
    expect(completion).toMatch(/is search\('Complete'\)/);
    expect(completion).toMatch(/head -n 1/);
  });

  it('refuses the retrieval knobs the agent lane cannot serve, at the values the ADAPTER serves', () => {
    const assertTasks = code.split(/^ {4}- name:/m).slice(1);
    const refusal = assertTasks.find((task) => task.includes('retriever_arango_search_mode'));
    expect(refusal).toBeDefined();
    // The refusal is unconditional: the agent lane is always part of the
    // deployment, so no `when:` switch gates the assert.
    expect(refusal).not.toMatch(/^\s*when:/m);
    const conditions = refusal.split('\n').filter((line) => line.trim().startsWith('- '));
    for (const knob of REFUSED_KNOBS) {
      const parsed = surface.get(knob.name);
      expect(parsed).toBeDefined();
      const ansibleVar = knob.name.toLowerCase();
      // The knob's OWN condition line carries its accepted values: a
      // task-level value check could pass with two conditions cross-wired
      // (the var on one line, another knob's values on it).
      const condition = conditions.find((line) => line.includes(ansibleVar));
      expect({ knob: knob.name, conditionPresent: condition !== undefined }).toEqual({
        knob: knob.name,
        conditionPresent: true
      });
      // Every accepted value the adapter serves must be accepted there —
      // spelled as the Jinja literal the condition compares against.
      for (const value of parsed.accepted) {
        expect(condition.toUpperCase()).toContain(`'${value.toUpperCase()}'`);
      }
      // The unset knob resolves to the recorded default, and the condition
      // carries it with the empty-is-unset `default(..., true)` form.
      // The fallback is adapter-parsed text: escape it before it becomes
      // a regex, so a future default carrying a metachar cannot throw or
      // silently mismatch here.
      const fallbackEscaped = parsed.fallback.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      expect(condition).toMatch(new RegExp(`${ansibleVar} \\| default\\('${fallbackEscaped}', true\\)`));
      // The condition must mirror the adapter's own normalization: a knob
      // the adapter case-folds (the filter strategy) is trimmed and
      // uppercased by the condition too, or a served lowercase/whitespace
      // spelling would be falsely refused at deploy time.
      if (knob.caseInsensitive) {
        expect(condition).toMatch(new RegExp(`${ansibleVar} \\| default\\('[^']*', true\\) \\| trim \\| upper in`));
      }
    }
    expect(refusal).toContain('RETRIEVER_ARANGO_SEARCH_MODE');
  });
});
