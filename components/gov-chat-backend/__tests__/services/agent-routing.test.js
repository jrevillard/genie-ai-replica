'use strict';

require('../setup-env');

// The agent-service endpoint helper. The agent is the only answering path:
// there is no AGENT_ENABLED switch anywhere in the component (the source scan
// below pins that it stays deleted).

const fs = require('fs');
const path = require('path');

function requireRouting() {
  let mod;
  jest.isolateModules(() => {
    mod = require('../../services/agent-routing');
  });
  return mod;
}

describe('agentRunUrl', () => {
  const originalValue = process.env.AGENT_SERVICE_URL;

  afterEach(() => {
    if (originalValue === undefined) {
      delete process.env.AGENT_SERVICE_URL;
    } else {
      process.env.AGENT_SERVICE_URL = originalValue;
    }
  });

  it('names the run surface on the shipped default (the base alone answered 404 live)', () => {
    delete process.env.AGENT_SERVICE_URL;
    expect(requireRouting().agentRunUrl()).toBe('http://agent-service:8010/v1/runs');
  });

  it('names the run surface on an overridden base', () => {
    process.env.AGENT_SERVICE_URL = 'http://agent-svc:9999';
    expect(requireRouting().agentRunUrl()).toBe('http://agent-svc:9999/v1/runs');
  });

  it('falls back to the default on an empty/blank override', () => {
    process.env.AGENT_SERVICE_URL = '   ';
    expect(requireRouting().agentRunUrl()).toBe('http://agent-service:8010/v1/runs');
  });

  it('uses an override that already names the run surface as it stands', () => {
    process.env.AGENT_SERVICE_URL = 'http://agent-svc:9999/v1/runs';
    expect(requireRouting().agentRunUrl()).toBe('http://agent-svc:9999/v1/runs');
  });

  it('tolerates a trailing slash on the base (one run surface, never two)', () => {
    process.env.AGENT_SERVICE_URL = 'http://agent-svc:9999/';
    expect(requireRouting().agentRunUrl()).toBe('http://agent-svc:9999/v1/runs');
  });

  it('tolerates a trailing slash on an override that already names the surface', () => {
    process.env.AGENT_SERVICE_URL = 'http://agent-svc:9999/v1/runs/';
    expect(requireRouting().agentRunUrl()).toBe('http://agent-svc:9999/v1/runs');
  });

  it('exports no activation switch — the agent is the only answering path', () => {
    const mod = requireRouting();
    expect(mod.isAgentPathEnabled).toBeUndefined();
  });
});

describe('the no-flag invariant (there is no AGENT_ENABLED switch)', () => {
  const COMPONENT_ROOT = path.join(__dirname, '..', '..', '..');

  function componentSources(dir) {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (
          entry.name === 'node_modules' ||
          entry.name === '__tests__' ||
          entry.name === 'uploads' ||
          entry.name === 'logs'
        ) {
          continue;
        }
        out.push(...componentSources(full));
      } else if (entry.name.endsWith('.js')) {
        out.push(full);
      }
    }
    return out;
  }

  it('no shipped JS component source reads process.env.AGENT_ENABLED', () => {
    const offenders = componentSources(COMPONENT_ROOT)
      .filter((file) => !file.endsWith('.py') && fs.readFileSync(file, 'utf8').includes('process.env.AGENT_ENABLED'))
      .map((file) => path.relative(COMPONENT_ROOT, file));

    expect(offenders).toEqual([]);
  });
});
