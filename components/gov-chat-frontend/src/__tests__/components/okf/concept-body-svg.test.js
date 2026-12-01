'use strict';

/**
 * #2229 — an embedded SVG in a concept body must RENDER, not vanish.
 *
 * The corpus renderer sanitized with DOMPurify's html-ONLY profile, and
 * that profile EXCLUDES the SVG namespace: a body carrying <svg>…</svg>
 * lost the figure with no trace — the reader saw a silently missing
 * graphic and could not tell the source had one.
 *
 * THE REAL SANITIZER IS THE CONTRACT HERE: dompurify is NOT mocked in
 * this file. A mock would prove only that the component called the
 * function — not what the sanitizer keeps, which is the whole defect.
 *
 * The security half is pinned in the same breath: enabling the SVG
 * profile must not open the SVG-borne XSS vectors (script elements,
 * event handlers) — the profile allows benign markup, it does not
 * allow code.
 */

const { mount } = require('@vue/test-utils');

const ConceptBrowserDialog = require('@/components/okf/ConceptBrowserDialog.vue').default;
const DsOkfMarkdownEditor = require('@/components/ds/OkfMarkdownEditor.vue').default;

const FIGURE = '<svg width="10" height="10" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"></circle></svg>';
const HOSTILE = '<svg onload="alert(1)"><script>alert(2)</script><circle cx="1" cy="1" r="1"></circle></svg>';

function browserState(over = {}) {
  return {
    visible: true,
    repoId: 'repo-1',
    startConceptId: 'c1',
    concepts: [{ concept_id: 'c1', title: 'C1', is_index: false, index_status: 'parsed', links: [] }],
    total: 1,
    loading: false,
    extending: false,
    treeComplete: false,
    unavailable: false,
    error: null,
    selectedConceptId: 'c1',
    selectedConcept: { concept_id: 'c1', title: 'C1', body: `Before\n\n${FIGURE}\n\nAfter` },
    selectedLoading: false,
    selectedUnavailable: false,
    history: ['c1'],
    historyIndex: 0,
    ...over
  };
}

function mountBrowser(state) {
  const store = {
    getters: { 'okf/browser': state },
    commit: jest.fn(),
    dispatch: jest.fn().mockResolvedValue({ ok: true })
  };
  return mount(ConceptBrowserDialog, {
    global: {
      mocks: { $store: store },
      stubs: {
        DsDialog: { template: '<div class="ds-dialog-stub"><slot /></div>' },
        DsSpinner: true
      }
    },
    props: { visible: true }
  });
}

function mountEditor(value) {
  return mount(DsOkfMarkdownEditor, {
    props: { value, mode: 'preview', enableFrontmatter: false }
  });
}

/**
 * The editor renders ASYNCHRONOUSLY — renderNow() awaits a macrotask per
 * chunk — so the preview's CONTENT is not on screen on the tick after the
 * mount. Wait for it, bounded: a fixed sleep would be a flake, and an
 * unbounded wait would hang the suite.
 */
async function previewHtml(w) {
  for (let i = 0; i < 100; i++) {
    const el = w.find('.ds-okf-md__preview');
    if (el.exists() && el.element.innerHTML.trim() !== '') return el.html();
    await new Promise((r) => setTimeout(r, 10));
  }
  return w.find('.ds-okf-md__preview').html();
}

describe('#2229 — an embedded SVG in a concept body renders', () => {
  it('the concept browser KEEPS the figure (the html-only profile dropped it silently)', () => {
    const w = mountBrowser(browserState());
    const html = w.find('[data-testid="okf-browser-markdown"]').html();
    expect(html).toContain('<svg');
    expect(html).toContain('<circle');
  });

  it('the editor preview KEEPS the figure too (one shared decision, one rendering)', async () => {
    const w = mountEditor(`Before\n\n${FIGURE}\n\nAfter`);
    const html = await previewHtml(w);
    expect(html).toContain('<svg');
    expect(html).toContain('<circle');
  });

  it('the SVG-borne vectors stay OUT (the script element and the event handler)', () => {
    const w = mountBrowser(
      browserState({
        selectedConcept: { concept_id: 'c1', title: 'C1', body: `Before\n\n${HOSTILE}\n\nAfter` }
      })
    );
    const html = w.find('[data-testid="okf-browser-markdown"]').html();
    expect(html).not.toContain('<script');
    expect(html).not.toContain('onload');
    // the benign part of the hostile svg still renders
    expect(html).toContain('<svg');
  });
});
