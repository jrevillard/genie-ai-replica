'use strict';

// The shared extraction primitives (#2886/#2893). The contract suites assert
// on the EXTRACTED SETS; the location each key carries is only visible in a
// failure message, so it needs its own guard or a regression stays silent.

const fs = require('fs');
const os = require('os');
const path = require('path');

const { extractLiteralKeys } = require('./i18nKeys');

describe('extractLiteralKeys', () => {
  let dir;
  afterEach(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    dir = null;
  });

  // The reported line is the CALL SITE's line (the match starts at
  // `translate(`), which is what a failure message needs: where to look.
  test('reports the real call-site line below a multi-line block comment', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'i18nkeys-'));
    const file = path.join(dir, 'Sample.vue');
    fs.writeFileSync(
      file,
      [
        '<template>',
        '  /*',
        '   * two',
        '   * three',
        '   */',
        '  {{ translate(',
        "    'okf.sample.key',",
        "    'fallback'",
        '  ) }}',
        '</template>'
      ].join('\n')
    );
    const out = extractLiteralKeys([file], /(?:translate|\$t)\(\s*['"`](okf[A-Za-z0-9_.]*)['"`]/, dir);
    expect(out.get('okf.sample.key')).toBe('Sample.vue:6');
  });
});
