'use strict';

/**
 * REPO-WIDE PII RE-SCAN PLACEMENT (#2246, David 2026-12-01: "the user MUST
 * also be able to Re-Scan all of the concept files in the whole repository…
 * there are no controls for that").
 *
 * The control EXISTED but lived where nobody managing PII looks: the editor's
 * right meta rail (a small "Personal data" label) and the wizard's Validate
 * step. The PII panel itself — the surface a curator is looking at when they
 * care about PII — carried only the per-concept Re-scan. This file pins the
 * new placement: the repo-wide control lives IN the panel header, the editor
 * rail mount is gone (one repo-wide control per visible screen), and the
 * panel forwards the child's completion so the editor refreshes repo state.
 */

const fs = require('fs');
const path = require('path');
const { mount } = require('@vue/test-utils');

jest.mock('@/services/repoOkfService', () => ({
  __esModule: true,
  default: {
    inspectPii: jest.fn(),
    getConcept: jest.fn(),
    scanConceptPii: jest.fn()
  }
}));

const repoOkfService = require('@/services/repoOkfService').default;
const PiiOccurrences = require('@/components/okf/editor/PiiOccurrences.vue').default;
const OkfPiiRepoRescan = require('@/components/okf/editor/PiiRepoRescan.vue').default;

const settle = async (w, ticks = 4) => {
  for (let i = 0; i < ticks; i++) {
    await w.vm.$nextTick();
    await Promise.resolve();
  }
};

function mountPanel(props = {}) {
  return mount(PiiOccurrences, {
    props: { repoId: 'r1', conceptId: 'c1', ...props },
    global: {
      mocks: {
        $store: {
          state: { okf: {} },
          getters: {},
          dispatch: jest.fn(() => Promise.resolve({}))
        }
      }
    }
  });
}

describe('the PII panel carries the repo-wide re-scan (#2246)', () => {
  beforeEach(() => {
    repoOkfService.inspectPii.mockReset();
    repoOkfService.getConcept.mockReset();
    repoOkfService.scanConceptPii.mockReset();
    repoOkfService.inspectPii.mockResolvedValue({ ok: true, state: 'clean', occurrences: [], resolutions: [] });
    repoOkfService.getConcept.mockResolvedValue({ concept_id: 'c1', frontmatter: {}, body: 'x' });
    repoOkfService.scanConceptPii.mockResolvedValue({
      repo_id: 'r1',
      scanned: 1,
      results: [{ concept_id: 'c1', pii_state: 'clean' }]
    });
  });

  it('mounts the repo-wide control in the panel header', async () => {
    const w = mountPanel();
    await settle(w);
    const child = w.findComponent(OkfPiiRepoRescan);
    expect(child.exists()).toBe(true);
    expect(child.props('repoId')).toBe('r1');
  });

  it('the repo-wide control is present on a CLEAN page too — not gated on flag state', async () => {
    // The old rail's property, carried over: a curator looking at a clean
    // page in a repo whose OTHER page is blocked can still start the
    // repository-scoped re-scan from right here.
    const w = mountPanel();
    await settle(w);
    expect(w.findComponent(OkfPiiRepoRescan).exists()).toBe(true);
  });

  it('forwards the child completion as repo-rescanned', async () => {
    const w = mountPanel();
    await settle(w);
    const child = w.findComponent(OkfPiiRepoRescan);
    child.vm.$emit('rescanned');
    await settle(w);
    expect(w.emitted('repo-rescanned')).toBeTruthy();
  });
});

describe('the editor rail no longer duplicates the repo-wide control (#2246)', () => {
  const ED = path.join(__dirname, '../../../components/okf/editor');
  it('RepoEditor carries no rail mount and no import', () => {
    const src = fs.readFileSync(path.join(ED, 'RepoEditor.vue'), 'utf8');
    expect(src).not.toContain('okf-re__pii-rescan');
    expect(src).not.toContain("OkfPiiRepoRescan from './PiiRepoRescan.vue'");
  });

  it('ConceptEditor wires the panel completion to a repo refresh', () => {
    const src = fs.readFileSync(path.join(ED, 'ConceptEditor.vue'), 'utf8');
    expect(src).toContain('@repo-rescanned');
    expect(src).toContain('onRepoPiiRescanned');
    expect(src).toContain("dispatch('okf/fetchRepos')");
  });
});
