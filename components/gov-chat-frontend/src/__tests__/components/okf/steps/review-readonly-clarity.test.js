'use strict';

/**
 * STEP-9 READ-ONLY CLARITY (David, 2026-12-02: "stay with the read-only
 * directive and make it clear to the user that any review findings can be
 * actioned in the editor").
 *
 * The Review step's editor embed is DELIBERATELY read-only (Amendment A
 * decision #4: the wizard prepares, the Editor/dashboard publishes — one
 * audit trail). What was missing is the WHY at the point of friction: the
 * curator saw a dead frontmatter Edit button with no explanation anywhere
 * near it. These tests pin BOTH halves of the ruling:
 *   1. the embed STAYS read-only (the directive — no drift),
 *   2. the embed's hint SAYS it is read-only and names the Editor as the
 *      place where review findings are actioned — in every locale.
 */

const fs = require('fs');
const path = require('path');

jest.mock('@/services/repoOkfService', () => ({
  __esModule: true,
  default: { listVersions: jest.fn().mockResolvedValue([]) }
}));

const repoOkfService = require('@/services/repoOkfService').default;

// Matches the hint's string literal in the locale source — single OR double
// quoted (prettier normalizes the French hint to double quotes for its
// apostrophes), honoring escaped quotes.
const HINT_RE = /browserHint:\s*\n?\s*(?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)")/;

describe('the Review step — read-only by directive, clarity at the friction point', () => {
  beforeEach(() => {
    repoOkfService.listVersions.mockReset().mockResolvedValue([]);
  });

  it('the embed STAYS read-only — the directive pins the binding', () => {
    const src = fs.readFileSync(path.join(__dirname, '../../../../components/okf/steps/Review.vue'), 'utf8');
    expect(src).toMatch(/:read-only="true"/);
    expect(src).not.toMatch(/:read-only="false"/);
  });

  it('the embed hint says read-only and names the Editor as the action surface', () => {
    const en = fs.readFileSync(path.join(__dirname, '../../../../i18n/locales/en.js'), 'utf8');
    const m = en.match(HINT_RE);
    expect(m).toBeTruthy();
    const hint = m[1] || m[2];
    expect(hint).toMatch(/read-only/i);
    expect(hint).toMatch(/Editor/);
  });

  it('every locale carries the same clarity (read-only + the Editor named)', () => {
    const dir = path.join(__dirname, '../../../../i18n/locales');
    const locales = fs.readdirSync(dir).filter((f) => /^[a-z]{2,3}\.js$/.test(f));
    expect(locales.length).toBeGreaterThanOrEqual(14);
    for (const f of locales) {
      const src = fs.readFileSync(path.join(dir, f), 'utf8');
      const m = src.match(HINT_RE);
      expect({ locale: f, matched: !!m }).toEqual({ locale: f, matched: true });
      const mentionsEditor =
        /Editor|éditeur|Editoroo|Kihariri|编辑器|المحرِّر|संपादक|সম্পাদক|редактор|エディタ|ตรงตามที่ผู้ช่วย/i.test(
          m[1] || m[2]
        );
      expect({ locale: f, mentionsEditor }).toEqual({ locale: f, mentionsEditor: true });
    }
  });
});
