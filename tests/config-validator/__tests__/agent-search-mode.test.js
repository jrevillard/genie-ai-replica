// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// #2425 — the compose surface's static refusal of the one combination the
// agent lane cannot serve. The chart refuses a non-vector
// RETRIEVER_ARANGO_SEARCH_MODE on an enabled agent tier at render (the
// agent template's sweep); compose has no render step, so the same
// deployment error otherwise surfaces as an adapter ValueError at boot —
// a crash loop the operator meets only after the stack is up. This gate
// refuses the combination the way the chart does, from the values the
// compose surface actually resolves: an active row in the env template
// wins, otherwise the compose `${VAR:-default}` default decides. A
// commented-out row is documentation (!1073), not config — it never
// triggers.

const fs = require('fs');
const path = require('path');
const { withTree } = require('../validators/temp-tree');
const { validateAgentSearchMode, REPO_ROOT } = require('../validators/validate-agent-search-mode');

const COMPOSE_FILE = 'docker-compose.yaml';
const ENV_FILE = 'env';

const compose = () => fs.readFileSync(path.join(REPO_ROOT, COMPOSE_FILE), 'utf8');

describe('#2425 — the compose surface refuses hybrid search mode with the agent tier on', () => {
  test('the repository as shipped is clean (agent off by default, mode defaults to vector)', () => {
    const result = validateAgentSearchMode({
      envTemplateFile: path.join(REPO_ROOT, ENV_FILE),
      composeFile: path.join(REPO_ROOT, COMPOSE_FILE)
    });
    expect(result.errors).toEqual([]);
  });

  test('an active hybrid row beside an enabled agent is refused, naming the knob and the remedy', () => {
    withTree(
      'agent-search-mode-',
      {
        [COMPOSE_FILE]: compose(),
        [ENV_FILE]: ['AGENT_ENABLED=1', 'RETRIEVER_ARANGO_SEARCH_MODE=hybrid', ''].join('\n')
      },
      (root) => {
        const result = validateAgentSearchMode({
          envTemplateFile: path.join(root, ENV_FILE),
          composeFile: path.join(root, COMPOSE_FILE)
        });
        expect(result.errors).toHaveLength(1);
        expect(result.errors[0]).toContain('RETRIEVER_ARANGO_SEARCH_MODE');
        expect(result.errors[0]).toContain('hybrid');
        expect(result.errors[0]).toContain('vector');
        expect(result.errors[0]).toContain('AGENT_ENABLED');
      }
    );
  });

  test('commented-out rows are documentation, not config — they never trigger', () => {
    withTree(
      'agent-search-mode-',
      {
        [COMPOSE_FILE]: compose(),
        [ENV_FILE]: ['# AGENT_ENABLED=1', '# RETRIEVER_ARANGO_SEARCH_MODE=hybrid', ''].join('\n')
      },
      (root) => {
        const result = validateAgentSearchMode({
          envTemplateFile: path.join(root, ENV_FILE),
          composeFile: path.join(root, COMPOSE_FILE)
        });
        expect(result.errors).toEqual([]);
      }
    );
  });

  test('a hybrid row with the agent tier off is the legacy lane alone — clean', () => {
    withTree(
      'agent-search-mode-',
      {
        [COMPOSE_FILE]: compose(),
        [ENV_FILE]: ['RETRIEVER_ARANGO_SEARCH_MODE=hybrid', ''].join('\n')
      },
      (root) => {
        const result = validateAgentSearchMode({
          envTemplateFile: path.join(root, ENV_FILE),
          composeFile: path.join(root, COMPOSE_FILE)
        });
        expect(result.errors).toEqual([]);
      }
    );
  });

  test('the agent tier on with no mode row rides the compose default (vector) — clean', () => {
    withTree(
      'agent-search-mode-',
      {
        [COMPOSE_FILE]: compose(),
        [ENV_FILE]: ['AGENT_ENABLED=1', ''].join('\n')
      },
      (root) => {
        const result = validateAgentSearchMode({
          envTemplateFile: path.join(root, ENV_FILE),
          composeFile: path.join(root, COMPOSE_FILE)
        });
        expect(result.errors).toEqual([]);
      }
    );
  });

  test('a drifted compose default (hybrid) with the agent on is refused with no env row at all', () => {
    withTree(
      'agent-search-mode-',
      {
        [COMPOSE_FILE]: compose().replace(
          'RETRIEVER_ARANGO_SEARCH_MODE=${RETRIEVER_ARANGO_SEARCH_MODE:-vector}',
          'RETRIEVER_ARANGO_SEARCH_MODE=${RETRIEVER_ARANGO_SEARCH_MODE:-hybrid}'
        ),
        [ENV_FILE]: ['AGENT_ENABLED=1', ''].join('\n')
      },
      (root) => {
        const result = validateAgentSearchMode({
          envTemplateFile: path.join(root, ENV_FILE),
          composeFile: path.join(root, COMPOSE_FILE)
        });
        expect(result.errors).toHaveLength(1);
        expect(result.errors[0]).toContain('RETRIEVER_ARANGO_SEARCH_MODE');
      }
    );
  });
});
