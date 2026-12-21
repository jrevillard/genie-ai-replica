'use strict';

/**
 * PiiOccurrences apply()/applyFileAction() error handling (#2794).
 *
 * The defect this pins: both handlers read only the raw axios shape
 * (`e.response.data.message`, `e.response.status`) while httpService rejects
 * with its OWN envelope `{status, data, message}` — no `.response` on it. On
 * a real 409 remediation race the stale-offset refresh never fired and the
 * panel kept stale occurrences; a server message fell back to a generic one.
 */

const { mount } = require('@vue/test-utils');

const repoOkfService = require('@/services/repoOkfService').default;

jest.mock('@/services/repoOkfService', () => ({
  __esModule: true,
  default: {
    inspectPii: jest.fn(),
    getConcept: jest.fn(),
    acceptPii: jest.fn(),
    remediatePii: jest.fn(),
    fileActionPii: jest.fn()
  }
}));

const PiiOccurrences = require('@/components/okf/editor/PiiOccurrences.vue').default;

const settle = async (w, ticks = 4) => {
  for (let i = 0; i < ticks; i++) {
    await w.vm.$nextTick();
    await Promise.resolve();
  }
};

const OCCURRENCE = { where: 'body', start: 0, end: 11, type: 'PERSON', excerpt: { hit: 'Alice Smith' } };

// The shape httpService's response interceptor actually rejects with — an
// envelope, NO `.response` on it.
const ENVELOPE_409 = {
  status: 409,
  statusText: 'Conflict',
  data: { error: 'STALE_OFFSET', message: 'content moved under you' },
  message: 'content moved under you'
};
const ENVELOPE_500 = {
  status: 500,
  statusText: 'Internal Server Error',
  data: { error: 'PII_APPLY_FAILED', message: 'the server says no' },
  message: 'the server says no'
};

function mountPanel() {
  return mount(PiiOccurrences, {
    props: { repoId: 'r1', conceptId: 'c1' }
  });
}

describe('OkfPiiOccurrences — apply() reads the httpService envelope (#2794)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    repoOkfService.inspectPii.mockResolvedValue({
      ok: true,
      state: 'hit',
      occurrences: [OCCURRENCE],
      resolutions: []
    });
    repoOkfService.getConcept.mockResolvedValue({ concept_id: 'c1', body: '# Solar' });
  });

  it('a stale-offset 409 on the envelope shape refreshes the findings', async () => {
    repoOkfService.remediatePii.mockRejectedValueOnce(ENVELOPE_409);
    const w = mountPanel();
    await settle(w);
    expect(w.vm.occurrences).toHaveLength(1);

    await w.vm.apply('redact', w.vm.occurrences[0]);
    await settle(w);

    // the 409 refresh: a second inspect — the stale list was never kept.
    // (The refresh's own load() clears `error`; the server-message read is
    // pinned by the 500 tests below.)
    expect(repoOkfService.inspectPii).toHaveBeenCalledTimes(2);
  });

  it('a server error message is read from the envelope, not the axios shape', async () => {
    repoOkfService.remediatePii.mockRejectedValueOnce(ENVELOPE_500);
    const w = mountPanel();
    await settle(w);

    await w.vm.apply('redact', w.vm.occurrences[0]);
    await settle(w);

    expect(w.vm.error).toBe('the server says no');
  });

  it('applyFileAction reads the server message from the envelope', async () => {
    repoOkfService.fileActionPii.mockRejectedValueOnce(ENVELOPE_500);
    const w = mountPanel();
    await settle(w);

    await w.vm.applyFileAction('redact');
    await settle(w);

    expect(w.vm.error).toBe('the server says no');
    expect(w.vm.busy).toBe(null);
  });
});
