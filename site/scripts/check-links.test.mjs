/**
 * Self-test for check-links.mjs — the CI guard that keeps the internal docs
 * links pointing at published URLs.
 *
 * Run:  node --test scripts/
 *
 * The guard is worthless if it cannot fail, so every assertion below mutates
 * one real breakage and demands that the checker reports it.
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'check-links.mjs');
const fixtureRoots = [];

after(() => {
  for (const root of fixtureRoots) rmSync(root, { recursive: true, force: true });
});

function write(root, rel, body) {
  const file = join(root, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, body);
}

/** A fixture that mirrors the real content tree: a section with a page, a
 *  legacy alias kept for a page that moved, and a site configuration every
 *  test invocation reads — the checker refuses to run without one. */
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'check-links-'));
  fixtureRoots.push(root);
  write(root, 'hugo.toml', 'baseURL = "https://example.org/"\n');
  write(root, 'docs/_index.md', '---\ntitle: "Docs"\n---\n\n# Docs\n');
  write(root, 'docs/operate/_index.md', '---\ntitle: "Operations"\n---\n\n# Ops\n');
  write(root, 'docs/operate/page.md', '---\ntitle: "Page"\naliases:\n  - /docs/operations/page/\n---\n\n# Page\n');
  return root;
}

function run(contentDir, options = {}) {
  const argv = [];
  if (options.fix) argv.push('--fix');
  // Always point the checker at a config inside the fixture: the default is the
  // real site/hugo.toml, and a change there must not fail these tests.
  argv.push('--config', options.config ?? join(contentDir, 'hugo.toml'));
  argv.push('--repo-root', options.repoRoot ?? contentDir);
  argv.push(contentDir);
  try {
    const out = execFileSync(process.execPath, [SCRIPT, ...argv], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    });
    return { code: 0, out };
  } catch (e) {
    return { code: e.status ?? 1, out: `${e.stdout ?? ''}${e.stderr ?? ''}` };
  }
}

test('accepts a Markdown link that points at a content path (Hugo rewrites those)', () => {
  const root = fixture();
  writeFileSync(join(root, 'docs/operate/page.md'), '---\ntitle: "Page"\n---\n\n# Page\n\n[ok](/docs/operate/page/)\n');
  const r = run(root);
  assert.equal(r.code, 0, r.out);
});

test('rejects a Markdown link whose target does not exist', () => {
  const root = fixture();
  writeFileSync(join(root, 'docs/operate/page.md'), '---\ntitle: "Page"\n---\n\n# Page\n\n[dead](/docs/nowhere/)\n');
  const r = run(root);
  assert.equal(r.code, 1);
  assert.match(r.out, /\/docs\/nowhere\//);
});

test('rejects a raw-HTML href whose target does not exist', () => {
  const root = fixture();
  writeFileSync(join(root, 'docs/_index.md'), '---\ntitle: "Docs"\n---\n\n<a href="/docs/nowhere/">Nowhere</a>\n');
  const r = run(root);
  assert.equal(r.code, 1);
  assert.match(r.out, /\[html\]/);
  assert.match(r.out, /\/docs\/nowhere\//);
});

test('rejects a link that points at an alias — the reader would land on a redirect', () => {
  const root = fixture();
  writeFileSync(
    join(root, 'docs/operate/page.md'),
    '---\ntitle: "Page"\naliases:\n  - /docs/operations/page/\n---\n\n# Page\n\n[legacy](/docs/operations/page/)\n'
  );
  const r = run(root);
  assert.equal(r.code, 1);
  assert.match(r.out, /redirect/);
  assert.match(r.out, /\/docs\/operations\/page\//);
  assert.match(r.out, /\/docs\/operate\/page\//);
});

test('rejects a section that declares a slug — its URL family depends on the Hugo version', () => {
  const root = fixture();
  writeFileSync(join(root, 'docs/operate/_index.md'), '---\ntitle: "Operations"\nslug: operations\n---\n\n# Ops\n');
  const r = run(root);
  assert.equal(r.code, 1);
  assert.match(r.out, /slug/);
});

test('--fix rewrites an alias link to the published URL and leaves dead links alone', () => {
  const root = fixture();
  writeFileSync(
    join(root, 'docs/operate/page.md'),
    '---\ntitle: "Page"\naliases:\n  - /docs/operations/page/\n---\n\n# Page\n\n[legacy](/docs/operations/page/)\n\n[dead](/docs/nowhere/)\n'
  );
  const r = run(root, { fix: true });
  assert.equal(r.code, 1, 'the dead link must still be reported');
  const body = readFileSync(join(root, 'docs/operate/page.md'), 'utf8');
  assert.match(body, /\[legacy\]\(\/docs\/operate\/page\/\)/);
  assert.doesNotMatch(body, /\[legacy\]\(\/docs\/operations\/page\/\)/);
  assert.match(body, /\[dead\]\(\/docs\/nowhere\/\)/);
});

test('ignores a link to a file — there is no content page to resolve it to', () => {
  const root = fixture();
  writeFileSync(
    join(root, 'docs/operate/page.md'),
    '---\ntitle: "Page"\n---\n\n# Page\n\n![diagram](/docs/assets/diagram.png)\n'
  );
  const r = run(root);
  assert.equal(r.code, 0, r.out);
});

test('ignores links inside fenced code blocks', () => {
  const root = fixture();
  writeFileSync(
    join(root, 'docs/operate/page.md'),
    '---\ntitle: "Page"\n---\n\n# Page\n\n```\n[dead](/docs/nowhere/)\n```\n'
  );
  const r = run(root);
  assert.equal(r.code, 0, r.out);
});

test('models a 4-space indented code block as code, not a fence (CommonMark)', () => {
  // Per CommonMark a fence (and an ATX heading) is only recognized when
  // indented 0-3 spaces at the top level; at 4+ spaces the line opens an
  // INDENTED CODE BLOCK that goldmark renders as literal text (#3335). The
  // fixture is that shape: goldmark ends the block at the dedented prose
  // line, the indented `#` line is code, the heading after is real — so
  // only the link to the phantom anchor is broken.
  const root = fixture();
  writeFileSync(
    join(root, 'docs/operate/page.md'),
    '---\ntitle: "Page"\n---\n\n# Page\n\n    ```js\n    # not a heading\n\nProse at column zero ends the indented code block.\n\n## Real heading\n\n[bad](#not-a-heading)\n[good](#real-heading)\n'
  );
  const r = run(root);
  assert.equal(r.code, 1);
  assert.match(r.out, /anchor that does not exist/);
  assert.match(r.out, /#not-a-heading/);
  assert.doesNotMatch(r.out, /#real-heading/);
});

test('models a blockquote fence that stays open across a bare fence line (CommonMark)', () => {
  // A fence opened inside a blockquote is not closed by a bare fence line:
  // per CommonMark the closing fence must carry the blockquote prefix too
  // (goldmark verified: the bare line ends the blockquote and the content
  // below it is fenced either way — `> ## Phantom` renders as raw code, not
  // a heading). The checker used to close at the bare line and register the
  // phantom heading, which made the link below resolve (#3338).  Goldmark
  // never renders `[bad](#phantom)` at all (it sits in the fence too), so
  // the broken-anchor report this test demands is fail-safe — a visible
  // false positive beats the old silent under-scan, and the accepted
  // divergence is documented in check-links.mjs.
  const root = fixture();
  writeFileSync(
    join(root, 'docs/operate/page.md'),
    '---\ntitle: "Page"\n---\n\n# Page\n\n> ```js\n> sample\n```\n> ## Phantom\n> ```\n\n[bad](#phantom)\n'
  );
  const r = run(root);
  assert.equal(r.code, 1);
  assert.match(r.out, /anchor that does not exist/);
  assert.match(r.out, /#phantom/);
});

test('keeps a top-level fence open across a blockquote-prefixed fence line (CommonMark)', () => {
  // The mirror direction: a `>`-prefixed fence line inside an open top-level
  // fence is fence content, not a close (goldmark verified), so the prose
  // below is still fenced and must not be scanned.
  const root = fixture();
  writeFileSync(
    join(root, 'docs/operate/page.md'),
    '---\ntitle: "Page"\n---\n\n# Page\n\n```\n> [dead](/docs/nowhere/)\n> ```\n[also dead](/docs/nowhere-2/)\n'
  );
  const r = run(root);
  assert.equal(r.code, 0, r.out);
});

test('does not scan a fence line that stays inside an open fence', () => {
  // A fence line seen while a fence is open (a nested open attempt, a close
  // that fails the prefix or info-string test) is literal fence content, not
  // prose — goldmark renders the info string as part of the code block, never
  // as a link. The checker used to scan such a line and report the link in
  // its info-string position (review of this MR).
  const root = fixture();
  writeFileSync(
    join(root, 'docs/operate/page.md'),
    '---\ntitle: "Page"\n---\n\n# Page\n\n```\n> ```js see [dead](/docs/nowhere/)\n> ```\n[also dead](/docs/nowhere-2/)\n'
  );
  const r = run(root);
  assert.equal(r.code, 0, r.out);
});

test('accepts a relative Markdown link to a sibling page', () => {
  const root = fixture();
  writeFileSync(join(root, 'docs/operate/other.md'), '---\ntitle: "Other"\n---\n\n# Other\n');
  writeFileSync(join(root, 'docs/operate/page.md'), '---\ntitle: "Page"\n---\n\n# Page\n\n[sibling](./other/)\n');
  const r = run(root);
  assert.equal(r.code, 0, r.out);
});

test('rejects a relative Markdown link whose target page does not exist', () => {
  const root = fixture();
  writeFileSync(join(root, 'docs/operate/page.md'), '---\ntitle: "Page"\n---\n\n# Page\n\n[missing](./nowhere/)\n');
  const r = run(root);
  assert.equal(r.code, 1);
  assert.match(r.out, /broken internal link/);
  assert.match(r.out, /\.\/nowhere\//);
});

test('accepts a relative link that climbs out of the section', () => {
  const root = fixture();
  mkdirSync(join(root, 'docs/observe'), { recursive: true });
  writeFileSync(join(root, 'docs/observe/note.md'), '---\ntitle: "Note"\n---\n\n# Note\n\n[up](../operate/page/)\n');
  const r = run(root);
  assert.equal(r.code, 0, r.out);
});

test('ignores a relative link to a file', () => {
  const root = fixture();
  writeFileSync(join(root, 'docs/operate/page.md'), '---\ntitle: "Page"\n---\n\n# Page\n\n![diagram](./diagram.png)\n');
  const r = run(root);
  assert.equal(r.code, 0, r.out);
});

test('rejects a link to the project on the frozen legacy GitLab instance', () => {
  const root = fixture();
  writeFileSync(
    join(root, 'docs/operate/page.md'),
    '---\ntitle: "Page"\n---\n\n# Page\n\n[src](https://opensource.unicc.org/un/itu/genie-ai/-/blob/main/x.js)\n'
  );
  const r = run(root);
  assert.equal(r.code, 1);
  assert.match(r.out, /wrong GitLab host/);
  assert.match(r.out, /opensource\.unicc\.org\/un\/itu\/genie-ai/);
  assert.ok(r.out.includes('use https://gitlab.com/international-telecommunications-union/genie-ai'), r.out);
});

test('accepts a link to the project on its gitlab.com host', () => {
  const root = fixture();
  write(root, 'x.js', 'x\n');
  writeFileSync(
    join(root, 'docs/operate/page.md'),
    '---\ntitle: "Page"\n---\n\n# Page\n\n[src](https://gitlab.com/international-telecommunications-union/genie-ai/-/blob/main/x.js)\n'
  );
  const r = run(root);
  assert.equal(r.code, 0, r.out);
});

test('treats a link with an uppercase scheme as an absolute URL', () => {
  const root = fixture();
  writeFileSync(
    join(root, 'docs/operate/page.md'),
    '---\ntitle: "Page"\n---\n\n# Page\n\n[ext](HTTPS://example.com/a)\n'
  );
  const r = run(root);
  assert.equal(r.code, 0, r.out);
});

test('accepts the pre-migration path on gitlab.com — the rule guards the frozen legacy instance, not the old path', () => {
  const root = fixture();
  writeFileSync(
    join(root, 'docs/operate/page.md'),
    '---\ntitle: "Page"\n---\n\n# Page\n\n[old](https://gitlab.com/un/itu/genie-ai/-/blob/main/x.js)\n'
  );
  const r = run(root);
  assert.equal(r.code, 0, r.out);
});

test('rejects the wrong GitLab host whatever the case of the host', () => {
  const root = fixture();
  writeFileSync(
    join(root, 'docs/operate/page.md'),
    '---\ntitle: "Page"\n---\n\n# Page\n\n[src](https://OpenSource.UNICC.org/un/itu/genie-ai/-/blob/main/x.js)\n'
  );
  const r = run(root);
  assert.equal(r.code, 1);
  assert.match(r.out, /wrong GitLab host/);
});

test('accepts a sibling project whose name merely begins with the legacy path', () => {
  const root = fixture();
  writeFileSync(
    join(root, 'docs/operate/page.md'),
    '---\ntitle: "Page"\n---\n\n# Page\n\n[wiki](https://opensource.unicc.org/un/itu/genie-ai-wiki/Home)\n'
  );
  const r = run(root);
  assert.equal(r.code, 0, r.out);
});

// The boundary check's flagged side: each shape must still be reported, so
// dropping the boundary clause (or a follower from it) cannot pass silently.
for (const [shape, target] of [
  ['bare', 'https://opensource.unicc.org/un/itu/genie-ai'],
  ['with a query', 'https://opensource.unicc.org/un/itu/genie-ai?ref_type=heads'],
  ['with an anchor', 'https://opensource.unicc.org/un/itu/genie-ai#readme']
]) {
  test(`rejects the legacy project link ${shape} after the path`, () => {
    const root = fixture();
    writeFileSync(join(root, 'docs/operate/page.md'), `---\ntitle: "Page"\n---\n\n# Page\n\n[src](${target})\n`);
    const r = run(root);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /wrong GitLab host/);
  });
}

test('rejects a reference-style link whose target does not exist', () => {
  const root = fixture();
  writeFileSync(
    join(root, 'docs/operate/page.md'),
    '---\ntitle: "Page"\n---\n\n# Page\n\n[missing][gone]\n\n[gone]: /docs/nowhere/\n'
  );
  const r = run(root);
  assert.equal(r.code, 1);
  assert.match(r.out, /broken internal link/);
  assert.match(r.out, /\/docs\/nowhere\//);
});

test('rejects a reference-style link that points at an alias', () => {
  const root = fixture();
  writeFileSync(
    join(root, 'docs/operate/page.md'),
    '---\ntitle: "Page"\naliases:\n  - /docs/operations/page/\n---\n\n# Page\n\n[legacy][old]\n\n[old]: /docs/operations/page/\n'
  );
  const r = run(root);
  assert.equal(r.code, 1);
  assert.match(r.out, /redirect/);
});

test('accepts a link to the home page', () => {
  const root = fixture();
  writeFileSync(join(root, 'index.md'), '---\ntitle: "Home"\n---\n\n# Home\n');
  writeFileSync(join(root, 'docs/operate/page.md'), '---\ntitle: "Page"\n---\n\n# Page\n\n[home](/)\n');
  const r = run(root);
  assert.equal(r.code, 0, r.out);
});

test('rejects a link whose anchor does not exist on the target page', () => {
  const root = fixture();
  writeFileSync(
    join(root, 'docs/operate/page.md'),
    '---\ntitle: "Page"\n---\n\n# Page\n\n## Real heading\n\n[nowhere](/docs/operate/page/#missing-heading)\n'
  );
  const r = run(root);
  assert.equal(r.code, 1);
  assert.match(r.out, /anchor that does not exist/);
  assert.match(r.out, /missing-heading/);
});

test('accepts a link whose anchor exists on the target page', () => {
  const root = fixture();
  writeFileSync(
    join(root, 'docs/operate/page.md'),
    '---\ntitle: "Page"\n---\n\n# Page\n\n## Real heading\n\n[here](/docs/operate/page/#real-heading)\n'
  );
  const r = run(root);
  assert.equal(r.code, 0, r.out);
});

test('rejects a link to an anchor that only exists on another page', () => {
  const root = fixture();
  writeFileSync(
    join(root, 'docs/operate/page.md'),
    '---\ntitle: "Page"\n---\n\n# Page\n\n## Here\n\n[other](/docs/operate/other/#here)\n'
  );
  writeFileSync(join(root, 'docs/operate/other.md'), '---\ntitle: "Other"\n---\n\n# Other\n\n## There\n');
  const r = run(root);
  assert.equal(r.code, 1);
  assert.match(r.out, /anchor that does not exist/);
  assert.match(r.out, /#here/);
});

test('ignores a link written inside inline code', () => {
  const root = fixture();
  writeFileSync(
    join(root, 'docs/operate/page.md'),
    '---\ntitle: "Page"\n---\n\n# Page\n\nThe page has no `<a href="#main-content">` element.\n'
  );
  const r = run(root);
  assert.equal(r.code, 0, r.out);
});

test('rejects a relref shortcode that points at a page that does not exist', () => {
  const root = fixture();
  writeFileSync(
    join(root, 'docs/operate/page.md'),
    '---\ntitle: "Page"\n---\n\n# Page\n\n[gone]({{< relref "nowhere" >}})\n'
  );
  const r = run(root);
  assert.equal(r.code, 1);
  assert.match(r.out, /relref/);
  assert.match(r.out, /nowhere/);
});

test('accepts a relref shortcode that points at an existing page', () => {
  const root = fixture();
  writeFileSync(join(root, 'docs/operate/other.md'), '---\ntitle: "Other"\n---\n\n# Other\n');
  writeFileSync(
    join(root, 'docs/operate/page.md'),
    '---\ntitle: "Page"\n---\n\n# Page\n\n[sibling]({{< relref "other" >}})\n\n[absolute]({{< relref "/docs/operate/other" >}})\n'
  );
  const r = run(root);
  assert.equal(r.code, 0, r.out);
});

// One hostile configuration per condition the guard reads. Each row is its own
// test: a condition whose branch is removed fails that test and no other.
for (const [condition, config, setting] of [
  ['uglyURLs', 'uglyURLs = true\n', /uglyURLs/],
  ['a [permalinks] table', '[permalinks]\npost = "/:slug/"\n', /permalinks/],
  ['a permalinks key', 'permalinks = { post = "/:slug/" }\n', /permalinks/],
  ['a non-github anchor style', '[markup.goldmark.parser]\nautoIDType = "blackfriday"\n', /autoIDType/],
  ['more than one language', '[languages.en]\ntitle = "English"\n\n[languages.fr]\ntitle = "Français"\n', /languages/]
]) {
  test(`rejects a site configuration the checker cannot model: ${condition}`, () => {
    const root = fixture();
    writeFileSync(join(root, 'hugo.toml'), config);
    const r = run(root);
    assert.equal(r.code, 1);
    assert.match(r.out, /site configuration/);
    assert.match(r.out, setting);
  });
}

test('accepts the guarded settings when they carry the value the site runs on', () => {
  const root = fixture();
  writeFileSync(join(root, 'hugo.toml'), 'uglyURLs = false\n[markup.goldmark.parser]\nautoIDType = "github"\n');
  const r = run(root);
  assert.equal(r.code, 0, r.out);
});

for (const [what, configPath] of [
  ['missing', (root) => join(root, 'nowhere', 'hugo.toml')],
  ['a directory', (root) => root]
]) {
  test(`fails loudly when the site configuration is ${what}`, () => {
    const root = fixture();
    const config = configPath(root);
    const r = run(root, { config });
    assert.equal(r.code, 1);
    assert.match(r.out, /site configuration/);
    assert.ok(r.out.includes(config), r.out);
  });
}

for (const [what, repoRootPath] of [
  ['missing', (root) => join(root, 'nowhere')],
  ['a file', (root) => join(root, 'hugo.toml')]
]) {
  test(`fails loudly when the repository root is ${what}`, () => {
    const root = fixture();
    const repoRoot = repoRootPath(root);
    const r = run(root, { repoRoot });
    assert.equal(r.code, 1);
    assert.match(r.out, /repository root/);
    assert.ok(r.out.includes(repoRoot), r.out);
  });
}

// Nothing here may create `components/gov-chat-backend/src/host/ghost`: the
// placeholder test relies on that directory NOT existing, otherwise the
// `<area>/` placeholder branch of isSourcePlaceholder is never exercised.
function sourceFixture(root) {
  const main = Array.from({ length: 440 }, (_, i) => `// line ${i + 1}`).join('\n');
  write(root, 'components/gov-chat-backend/src/host/main.js', `${main}\n`);
  write(root, 'components/gov-chat-backend/src/host/foo+bar.js', '// plus\n');
  write(root, 'components/gov-chat-backend/src/host/at@tilde~percent%.js', '// charset\n');
  write(root, 'components/shared/lib/logger.js', '// shared logger\n');
}

function sourcePage(body) {
  const root = fixture();
  sourceFixture(root);
  write(root, 'docs/operate/page.md', `---\ntitle: "Page"\n---\n\n# Page\n\n${body}`);
  return root;
}

test('accepts source paths that exist in the backend tree', () => {
  const root = sourcePage(
    'Logic lives in `components/gov-chat-backend/src/host/main.js:434`, `components/gov-chat-backend/src/host/foo+bar.js:1` and `components/gov-chat-backend/src/host/at@tilde~percent%.js:1`. A sentence ends on components/gov-chat-backend/src/host/main.js.\n'
  );
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 0, r.out);
});

test('checks source paths under components/shared/lib and the shared/lib shorthand', () => {
  const root = sourcePage(
    'Live `components/shared/lib/logger.js:1` and `shared/lib/logger.js:1`, dead `components/shared/lib/missing.js` and `shared/lib/missing2.js`.\n'
  );
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 1);
  assert.match(r.out, /components\/shared\/lib\/missing\.js/);
  assert.match(r.out, /shared\/lib\/missing2\.js/);
  assert.doesNotMatch(r.out, /shared\/lib\/logger\.js/);
});

test('rejects a source path that the tree no longer carries', () => {
  const root = sourcePage('Removed: `components/gov-chat-backend/routes/user-routes.js`.\n');
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 1);
  assert.match(r.out, /source path/);
  assert.match(r.out, /gov-chat-backend\/routes\/user-routes\.js/);
});

test('rejects a source line pin past the end of the file', () => {
  const root = sourcePage('See `components/gov-chat-backend/src/host/main.js:441`.\n');
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 1);
  assert.match(r.out, /past the end/);
  assert.equal(r.out.match(/past the end/g).length, 1, 'a path under the backend root is reported once');
});

test('rejects zero and reversed source line pins', () => {
  const root = sourcePage(
    'Zero `components/gov-chat-backend/src/host/main.js:0` and reversed `components/gov-chat-backend/src/host/main.js:400-5`.\n'
  );
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 1);
  assert.match(r.out, /line 0 is before the start/);
  assert.match(r.out, /line range 400-5 is reversed/);
});

test('validates every comma-separated source line pin', () => {
  const root = sourcePage('Pins `components/gov-chat-backend/src/host/main.js:400, 0, 441`.\n');
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 1);
  assert.match(r.out, /line 0 is before the start/);
  assert.match(r.out, /line 441 is past the end/);
});

test('rejects a line pin attached to a directory', () => {
  const root = sourcePage('Dir pin `components/gov-chat-backend/src/host/:999`.\n');
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 1);
  assert.match(r.out, /line pin :999 is attached to a directory/);
});

test('validates #L line pins on existing files', () => {
  const root = sourcePage(
    '[ok](https://gitlab.com/international-telecommunications-union/genie-ai/-/blob/main/components/gov-chat-backend/src/host/main.js#L440) and [bad](https://gitlab.com/international-telecommunications-union/genie-ai/-/blob/main/components/gov-chat-backend/src/host/main.js#L441).\n'
  );
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 1);
  assert.match(r.out, /line 441 is past the end/);
  assert.doesNotMatch(r.out, /line 440 is past the end/);
  assert.equal(r.out.match(/line 441 is past the end/g).length, 1, 'a blob link to the backend is reported once');
});

// #3378: a prose blob link whose LABEL carries a line pin writes the line
// claim twice — in the label and in the #L anchor — and the two spellings
// must agree.  Prose states no expected line content (that is the
// front-matter pins' mechanism), so label/anchor agreement is the one
// honest invariant a prose blob anchor carries.
test('rejects a blob link whose label cites a different line than its #L anchor', () => {
  const root = sourcePage(
    '[`main.js:434`](https://gitlab.com/international-telecommunications-union/genie-ai/-/blob/main/components/gov-chat-backend/src/host/main.js#L430)\n'
  );
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 1);
  assert.match(r.out, /label cites 434 but the #L anchor targets 430/);
});

test('accepts a blob link whose label agrees with its #L anchor', () => {
  // The second link's query string sits between the path and the anchor: the
  // scan reads the anchor past it (the disagree variant below proves it).
  const root = sourcePage(
    '[`main.js:434`](https://gitlab.com/international-telecommunications-union/genie-ai/-/blob/main/components/gov-chat-backend/src/host/main.js#L434) and [`main.js:434`](https://gitlab.com/international-telecommunications-union/genie-ai/-/blob/main/components/gov-chat-backend/src/host/main.js?ref_type=heads#L434)\n'
  );
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 0, r.out);
});

test('accepts a blob link whose label carries no line number', () => {
  const root = sourcePage(
    '[main.js](https://gitlab.com/international-telecommunications-union/genie-ai/-/blob/main/components/gov-chat-backend/src/host/main.js#L430)\n'
  );
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 0, r.out);
});

test('ignores a label whose digit run is a version, not a tail line pin', () => {
  // `main.js:0.2.149` ends in `.149`: the tail-anchored pin read finds no
  // `:digits` at the label's end, so the version is never taken for a line
  // and compared against the anchor (#3378 review).
  const root = sourcePage(
    '[`main.js:0.2.149`](https://gitlab.com/international-telecommunications-union/genie-ai/-/blob/main/components/gov-chat-backend/src/host/main.js#L430)\n'
  );
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 0, r.out);
  assert.doesNotMatch(r.out, /label cites/);
});

test('compares a line RANGE between label and anchor', () => {
  const root = sourcePage(
    '[`main.js:434-436`](https://gitlab.com/international-telecommunications-union/genie-ai/-/blob/main/components/gov-chat-backend/src/host/main.js#L434-L436) then [`main.js:434-436`](https://gitlab.com/international-telecommunications-union/genie-ai/-/blob/main/components/gov-chat-backend/src/host/main.js#L434-435)\n'
  );
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 1);
  assert.match(r.out, /label cites 434-436 but the #L anchor targets 434-435/);
  assert.doesNotMatch(r.out, /label cites 434-436 but the #L anchor targets 434-436/);
});

test('rejects a disagreeing label on a legacy-instance blob link', () => {
  const root = sourcePage(
    '[`main.js:434`](https://opensource.unicc.org/un/itu/genie-ai/-/blob/main/components/gov-chat-backend/src/host/main.js#L430)\n'
  );
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 1);
  assert.match(r.out, /label cites 434 but the #L anchor targets 430/);
});

test('checks the agreement after a query string in the blob link', () => {
  const root = sourcePage(
    '[`main.js:434`](https://gitlab.com/international-telecommunications-union/genie-ai/-/blob/main/components/gov-chat-backend/src/host/main.js?ref_type=heads#L430)\n'
  );
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 1);
  assert.match(r.out, /label cites 434 but the #L anchor targets 430/);
});

test('ignores a disagreeing label on a fork whose blob URL names another repository', () => {
  const root = sourcePage(
    '[`main.js:434`](https://gitlab.com/someone/other/-/blob/main/components/gov-chat-backend/src/host/main.js#L430)\n'
  );
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 0, r.out);
});

test('ignores a disagreeing label written inside a code span', () => {
  // A link inside backticks is a sample of markup, not a citation — the
  // same rule the link rewrite applies.
  const root = sourcePage(
    'Sample: `[`main.js:434`](https://gitlab.com/international-telecommunications-union/genie-ai/-/blob/main/components/gov-chat-backend/src/host/main.js#L430)`.\n'
  );
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 0, r.out);
  assert.doesNotMatch(r.out, /label cites/);
});

test('resolves backend-relative src paths against the backend root', () => {
  const root = sourcePage('Live `src/host/main.js:440` and dead `src/host/missing.js`.\n');
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 1);
  assert.match(r.out, /src\/host\/missing\.js/);
  assert.doesNotMatch(r.out, /src\/host\/main\.js/);
});

test('ignores backend-relative src paths that belong to another component', () => {
  const root = sourcePage(
    'Frontend `components/gov-chat-frontend/src/host/axios-instance.js` and `components/gov-chat-frontend/shared/lib/only-frontend.js`.\n'
  );
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 0, r.out);
});

test('rejects a dead source path inside a GitLab blob link', () => {
  const root = sourcePage(
    '[src](https://gitlab.com/international-telecommunications-union/genie-ai/-/blob/main/components/gov-chat-backend/src/host/removed.js#L3)\n'
  );
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 1);
  assert.match(r.out, /src\/host\/removed\.js/);
});

test('rejects a line pin written after a query string on a shared-library path', () => {
  const root = sourcePage('See `components/shared/lib/logger.js?ref_type=heads#L999999`.\n');
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 1);
  assert.match(r.out, /past the end/);
  assert.ok(r.out.includes('components/shared/lib/logger.js#L999999'), r.out);
});

test('rejects a line pin written after a query string on a repository-rooted path', () => {
  const root = rootedPage('Range `env?ref_type=heads#L999999`.\n');
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 1);
  assert.match(r.out, /past the end/);
  assert.ok(r.out.includes('env#L999999'), r.out);
});

test('rejects a line pin written after a query string in a GitLab blob link, once', () => {
  const root = rootedPage(
    '[env](https://gitlab.com/international-telecommunications-union/genie-ai/-/blob/main/env?ref_type=heads#L999999)\n'
  );
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 1);
  assert.match(r.out, /past the end/);
  assert.equal(r.out.match(/past the end/g).length, 1, r.out);
});

test('accepts a valid line pin written after a query string', () => {
  const root = sourcePage('Live `components/shared/lib/logger.js?ref_type=heads#L1`.\n');
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 0, r.out);
});

test('rejects a line pin written after a query string whose value carries a slash', () => {
  const root = rootedPage('Range `env?path=a/b&q=c~d#L999999`.\n');
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 1);
  assert.match(r.out, /past the end/);
});

test('ignores a backend path inside a URL that names another repository', () => {
  const root = sourcePage(
    'See https://gitlab.com/someone/other/-/blob/main/components/gov-chat-backend/src/host/main.js#L9999 in a fork.\n'
  );
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 0, r.out);
});

test('ignores a backend path in a Markdown link to another repository', () => {
  const root = sourcePage(
    '[fork](https://gitlab.com/someone/other/-/blob/main/components/gov-chat-backend/src/host/main.js#L9999)\n'
  );
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 0, r.out);
});

test('ignores a backend path inside a sibling project whose URL merely contains the project path', () => {
  const root = sourcePage(
    'See https://gitlab.com/x/international-telecommunications-union/genie-ai-wiki/-/blob/main/components/gov-chat-backend/src/host/main.js#L9999.\n'
  );
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 0, r.out);
});

test('ignores a backend-relative src path inside a foreign URL', () => {
  const root = sourcePage('At https://example.com/mirror/src/host/main.js#L9999.\n');
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 0, r.out);
});

test('still checks a backend path inside a bare legacy-instance URL — the frozen copy is not this tree either', () => {
  const root = sourcePage(
    'See https://opensource.unicc.org/un/itu/genie-ai/-/blob/main/components/gov-chat-backend/src/host/main.js#L999999 in prose.\n'
  );
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 1);
  assert.match(r.out, /past the end/);
});

// #3369 shape 1: a non-:// scheme run (`mailto:`) is not a URL, and its text
// is an address, never a repository path — the pin scans must skip the whole
// run, while a pin outside it on the same line stays checked.
test('accepts a mailto run whose text carries a rooted path and a line pin', () => {
  const root = rootedPage('Contact mailto:docs/env?ref_type=heads#L999999 today.\n');
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 0, r.out);
});

test('accepts a mailto run whose text carries a backend source path', () => {
  const root = sourcePage('Write to mailto:components/gov-chat-backend/src/host/main.js:999999 today.\n');
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 0, r.out);
});

test('accepts a mailto link whose Markdown prefix hides the scheme from the run head', () => {
  // `[x](mailto:…)` puts `[x](` before the scheme, so the exemption cannot
  // read the run's head — the scheme must be found anywhere before the path
  // in the run (#3369, review of this MR).
  const root = rootedPage('Mail [me](mailto:docs/env#L999999) today.\n');
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 0, r.out);
});

test('accepts a tel run whose text carries a rooted path and a line pin', () => {
  const root = rootedPage('Call tel:docs/env#L999999 today.\n');
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 0, r.out);
});

test('still checks a pin that precedes the scheme in the same run', () => {
  // The exemption searches only the text BEFORE the match (#3369): a pin
  // written before a mailto: in the same run is a real pin, and a refactor
  // to a whole-run search would silently exempt it.
  const root = rootedPage('Pin env:999999;mailto:x today.\n');
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 1);
  assert.match(r.out, /past the end/);
  assert.ok(r.out.includes('env:999999'), r.out);
});

test('still checks a rooted pin outside the mailto run on the same line', () => {
  const root = rootedPage('Mail mailto:x@example.org and pin `env:11`.\n');
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 1);
  assert.match(r.out, /past the end/);
  assert.ok(r.out.includes('env:11'), r.out);
});

// #3369 shape 2: a legacy-instance blob URL is this project's tree for the
// pin scans too — the strip beside the gitlab.com one — so a stale pin or a
// missing file there is reported and the citation is repointed at gitlab.com.
test('rejects a past-the-end line pin on a bare legacy-instance blob URL', () => {
  const root = rootedPage('Pin https://opensource.unicc.org/un/itu/genie-ai/-/blob/main/env#L999999 in prose.\n');
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 1);
  assert.match(r.out, /past the end/);
  assert.ok(r.out.includes('env#L999999'), r.out);
});

test('accepts a valid line pin on a bare legacy-instance blob URL', () => {
  const root = rootedPage('Pin https://opensource.unicc.org/un/itu/genie-ai/-/blob/main/env#L5 in prose.\n');
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 0, r.out);
});

test('rejects an anchorless legacy-instance blob link whose file does not exist', () => {
  const root = claimPage(
    'title: "Page"',
    'See https://opensource.unicc.org/un/itu/genie-ai/-/blob/main/docs/GONE.md in prose.\n'
  );
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 1);
  assert.match(r.out, /does not exist/);
  assert.ok(r.out.includes('docs/GONE.md'), r.out);
});

test('accepts an anchorless legacy-instance blob link whose file exists', () => {
  const root = claimPage(
    'title: "Page"',
    'See https://opensource.unicc.org/un/itu/genie-ai/-/blob/main/docs/README.md in prose.\n'
  );
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 0, r.out);
});

test('leaves a legacy-instance sibling project blob URL alone', () => {
  const root = rootedPage('Wiki https://opensource.unicc.org/un/itu/genie-ai-wiki/-/blob/main/env#L999999.\n');
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 0, r.out);
});

test('ignores source placeholders and paths inside fenced code blocks', () => {
  const root = sourcePage(
    'Create `components/gov-chat-backend/src/host/ghost/<name>-routes.js`, `components/gov-chat-backend/src/host/ghost/<area>/foo.js`, `components/gov-chat-backend/src/host/ghost/<name>_routes.js`, `components/gov-chat-backend/src/host/ghost/{area}/foo.js`, `components/gov-chat-backend/src/host/.../foo.js`, `components/gov-chat-backend/src/host/ghostdir/...` and `components/gov-chat-backend/src/host/ghost/foo.js…`.\n\n```\ncomponents/gov-chat-backend/src/host/ghost/example-only.js\n```\n'
  );
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 0, r.out);
});

test('reports dead source paths followed by Markdown emphasis, HTML or a question mark', () => {
  const root = sourcePage(
    'Bold **components/gov-chat-backend/src/host/missing1.js**. HTML <code>components/gov-chat-backend/src/host/missing2.js</code>. Question components/gov-chat-backend/src/host/missing3.js? Span components/gov-chat-backend/src/host/missing4.js<span>. Attr components/gov-chat-backend/src/host/missing5.js<span class="x">. Break components/gov-chat-backend/src/host/missing6.js<br/>. Cite components/gov-chat-backend/src/host/missing7.js<cite>.\n'
  );
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 1);
  assert.match(r.out, /src\/host\/missing1\.js/);
  assert.match(r.out, /src\/host\/missing2\.js/);
  assert.match(r.out, /src\/host\/missing3\.js/);
  assert.match(r.out, /src\/host\/missing4\.js/);
  assert.match(r.out, /src\/host\/missing5\.js/);
  assert.match(r.out, /src\/host\/missing6\.js/);
  assert.match(r.out, /src\/host\/missing7\.js/);
});

test('still reports a dead source path followed by a Markdown footnote marker', () => {
  const root = sourcePage('Removed: components/gov-chat-backend/src/host/missing.js[^1].\n');
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 1);
  assert.match(r.out, /src\/host\/missing\.js/);
});

// A line pin is checked wherever it is attached to a path written from the
// repository root, whatever the root. The files below cover four shapes: a
// root file with an extension, one without, a tracked dot-entry of the root,
// and paths nested under other roots.
const ROOTED_FILES = [
  'docker-compose.yaml',
  'env',
  '.gitlab-ci.yml',
  'genie-ai-overlay/chatqna/genieai_chatqna.py',
  'api-gateway-solution/new-config/kong_config.json',
  'configs/keycloak/genie-realm.yaml'
];

function rootedPage(body) {
  const root = sourcePage(body);
  // Both dotfiles of the root: the checker exempts the whole `.env*` family, not one name.
  for (const path of [...ROOTED_FILES, '.env', '.env.local']) write(root, path, 'line\n'.repeat(10));
  return root;
}

test('rejects a line pin past the end of any repository-rooted file', () => {
  const root = rootedPage(`See ${ROOTED_FILES.map((path) => `\`${path}:11\``).join(', ')}.\n`);
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 1);
  assert.match(r.out, /past the end/);
  for (const path of ROOTED_FILES) assert.ok(r.out.includes(`${path}:11`), r.out);
});

test('accepts every line pin that is valid or that the repository root cannot attribute', () => {
  const valid = ROOTED_FILES.map((path) => `\`${path}:1-10\``).join(', ');
  const root = rootedPage(
    `Valid ${valid}. Bare \`kong_config.json:99999\`, dotfiles \`.env:99999\` and \`.env.local:99999\`, image \`quay.io/keycloak/keycloak:26\`, host \`localhost:99999\`, relative \`../env:99999\`, placeholder \`configs/keycloak/.../x.yaml:12\`, dependency \`components/gov-chat-frontend/node_modules/pkg/index.js:1\`.\n`
  );
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 0, r.out);
});

// #3416: an interior `..` segment makes `join(REPO_ROOT, raw)` collapse a
// prose path onto a file OUTSIDE the repository tree, and the first-segment
// gate cannot see it. Prose leaves such a path alone — the family's
// silent-skip doctrine — so no existence answer and no line-range check may
// leak about a file the repository does not carry. (The claims block fails
// the same shape: its rows are validated only there.) Each test points the
// escaped path at a sibling fixture directory, so the checker's repository
// root carries no such file.
function outsideDir() {
  const dir = mkdtempSync(join(tmpdir(), 'check-links-out-'));
  fixtureRoots.push(dir);
  return dir;
}

test('leaves a prose path with an interior .. alone — even when the escaped file exists', () => {
  const outside = outsideDir();
  writeFileSync(join(outside, 'secret.txt'), 'one\n');
  const root = rootedPage(`See \`docs/../../${basename(outside)}/secret.txt:99\`.\n`);
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 0, r.out);
});

test('leaves a prose path with an interior .. alone — without reporting the escaped file missing', () => {
  const outside = outsideDir();
  const root = rootedPage(`See \`docs/../../${basename(outside)}/absent.txt:1\`.\n`);
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 0, r.out);
});

test('leaves a backend source path that climbs out of the tree alone', () => {
  const outside = outsideDir();
  writeFileSync(join(outside, 'secret.txt'), 'one\n');
  const root = sourcePage(`See \`components/gov-chat-backend/../../../${basename(outside)}/secret.txt:99\`.\n`);
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 0, r.out);
});

test('leaves an anchorless blob link whose path climbs out of the tree alone', () => {
  const outside = outsideDir();
  const root = rootedPage(
    `[probe](https://gitlab.com/international-telecommunications-union/genie-ai/-/blob/main/docs/../../${basename(outside)}/absent.txt)\n`
  );
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 0, r.out);
});

test('still reports a dead in-tree path on a page that also carries an interior .. escape', () => {
  const outside = outsideDir();
  const root = rootedPage(
    `See \`configs/../../${basename(outside)}/absent.txt:1\` and dead \`configs/keycloak/removed.yaml:1\`.\n`
  );
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /removed\.yaml/);
  assert.doesNotMatch(r.out, /absent\.txt/);
});

// #3421: a percent-encoded dot segment decodes before the router's
// dot-segment handling — GitLab serves `docs/%2e%2e/x` as `docs/../x`. The
// escape gate reads segments as written, so the encoded spelling passes
// both gates and `join()` resolves a literal `%2e%2e` directory — an
// answer about a path the repository does not carry at that spelling. The
// same doctrine as #3416 applies to the encoded spelling: prose leaves the
// path alone, the claims block fails its row.
test('leaves a prose path with a percent-encoded .. segment alone — even when the escaped file exists', () => {
  const outside = outsideDir();
  writeFileSync(join(outside, 'secret.txt'), 'one\n');
  const root = rootedPage(`See \`docs/%2e%2e/${basename(outside)}/secret.txt:99\`.\n`);
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 0, r.out);
  assert.doesNotMatch(r.out, /secret\.txt/);
});

test('leaves a prose path with a percent-encoded .. segment alone in every spelling', () => {
  const outside = outsideDir();
  const root = rootedPage(
    `See \`docs/%2E%2E/${basename(outside)}/absent.txt:1\`, \`docs/%2E%2e/${basename(outside)}/absent.txt:1\` and \`docs/.%2e/${basename(outside)}/absent.txt:1\`.\n`
  );
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 0, r.out);
  assert.doesNotMatch(r.out, /absent\.txt/);
});

test('leaves a backend source path that escapes through a percent-encoded .. segment alone', () => {
  const outside = outsideDir();
  writeFileSync(join(outside, 'secret.txt'), 'one\n');
  const root = sourcePage(`See \`components/gov-chat-backend/%2e%2e/${basename(outside)}/secret.txt:99\`.\n`);
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 0, r.out);
  assert.doesNotMatch(r.out, /secret\.txt/);
});

test('leaves an anchorless blob link whose path escapes through a percent-encoded .. segment alone', () => {
  const outside = outsideDir();
  const root = rootedPage(
    `[probe](https://gitlab.com/international-telecommunications-union/genie-ai/-/blob/main/docs/%2e%2e/${basename(outside)}/absent.txt)\n`
  );
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 0, r.out);
  assert.doesNotMatch(r.out, /absent\.txt/);
});

const BLOB_LINK =
  'international-telecommunications-union/genie-ai/-/blob/main/api-gateway-solution/new-config/kong_config.json#L11';

// One blob link to this project per row: as a Markdown link with its host, and
// as a path written without it.
for (const [form, link] of [
  ['with its host', `[kong](https://gitlab.com/${BLOB_LINK})`],
  ['without its host', `\`${BLOB_LINK}\``]
]) {
  test(`rejects an invalid line pin in a GitLab blob link to this project, ${form}`, () => {
    const root = rootedPage(`${link}\n`);
    const r = run(root, { repoRoot: root });
    assert.equal(r.code, 1);
    assert.match(r.out, /past the end/);
    assert.ok(r.out.includes('api-gateway-solution/new-config/kong_config.json#L11'), r.out);
  });
}

test('leaves a GitLab blob link to another repository alone', () => {
  const root = rootedPage(
    '[deploy](https://gitlab.com/international-telecommunications-union/genie-ai-deploy/-/blob/main/configs/keycloak/removed.yaml#L5) and [fork](https://gitlab.com/someone/genie-ai/-/blob/main/env#L99999)\n'
  );
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 0, r.out);
});

test('leaves a port or a version written after the name of a root directory alone', () => {
  const root = rootedPage('Serve `site:1313`, `deploy:8080`, `charts:0.2.149`.\n');
  for (const dir of ['site', 'deploy', 'charts']) mkdirSync(join(root, dir));
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 0, r.out);
});

test('rejects a line pin attached to a directory under a repository root', () => {
  const root = rootedPage('`configs/keycloak:11`\n');
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 1);
  assert.match(r.out, /attached to a directory/);
});

test('rejects a blob link whose path is a directory of the root', () => {
  const root = rootedPage('`international-telecommunications-union/genie-ai/-/blob/main/configs#L11`\n');
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 1);
  assert.match(r.out, /attached to a directory/);
});

test('checks a line pin on a path written under another component', () => {
  const root = rootedPage(
    'Frontend `components/gov-chat-frontend/src/host/removed.js:3` and `components/gov-chat-frontend/shared/lib/removed.js:3`.\n'
  );
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 1);
  assert.match(r.out, /does not exist/);
  assert.ok(r.out.includes('components/gov-chat-frontend/src/host/removed.js'), r.out);
  assert.ok(r.out.includes('components/gov-chat-frontend/shared/lib/removed.js'), r.out);
});

test('rejects a rooted comma multi-pin whose second element is past the end', () => {
  const root = rootedPage('Pins `docker-compose.yaml:5, 11`.\n');
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 1);
  assert.match(r.out, /past the end/);
  assert.ok(r.out.includes('docker-compose.yaml:5, 11'), r.out);
});

test('rejects a rooted prose range past the end', () => {
  const root = rootedPage('Range `env:5-11`.\n');
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 1);
  assert.match(r.out, /past the end/);
  assert.ok(r.out.includes('env:5-11'), r.out);
});

test('rejects a rooted blob link whose #L range is past the end', () => {
  const link =
    '[kong](https://gitlab.com/international-telecommunications-union/genie-ai/-/blob/main/api-gateway-solution/new-config/kong_config.json#L5-11)';
  const root = rootedPage(`${link}\n`);
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 1);
  assert.match(r.out, /past the end/);
  assert.ok(r.out.includes('api-gateway-solution/new-config/kong_config.json#L5-11'), r.out);
});

// ---------------------------------------------------------------- pin claims
//
// A page may state what a line pin's line must hold: a front-matter
// `pins:` list of rows `"path:line: expected substring"`, the path written
// from the repository root. The rows make the page's citation claims
// machine-checkable — the cited line must still exist, be in range and
// carry the substring — so a line shift in the pinned file fails the
// checker instead of silently stranding the citation (#3328: every
// stale-pin issue to date is exactly that class).

function claimPage(front, body = 'Body.\n') {
  const root = fixture();
  write(root, 'docker-compose.yaml', 'services:\n  backend:\n    image: genie-ai-backend:latest\n');
  write(root, 'docs/README.md', 'docs\n');
  write(root, 'docs/operate/page.md', `---\n${front}\n---\n\n# Page\n\n${body}`);
  return root;
}

test('accepts a pin claim whose line carries the expected content', () => {
  const root = claimPage('title: "Page"\npins:\n  - "docker-compose.yaml:3: genie-ai-backend"');
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 0, r.out);
});

test('rejects a pin claim whose line does not carry the expected content', () => {
  const root = claimPage('title: "Page"\npins:\n  - "docker-compose.yaml:3: nginx"');
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 1);
  assert.match(r.out, /pin content claim/);
  assert.ok(r.out.includes('docker-compose.yaml:3'), r.out);
  assert.match(r.out, /nginx/);
});

test('rejects a pin claim whose line is past the end of the file', () => {
  const root = claimPage('title: "Page"\npins:\n  - "docker-compose.yaml:99: services"');
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 1);
  assert.match(r.out, /past the end/);
});

test('rejects a pin claim whose file does not exist', () => {
  const root = claimPage('title: "Page"\npins:\n  - "docs/gone.yaml:1: x"');
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 1);
  assert.match(r.out, /does not exist/);
  assert.ok(r.out.includes('docs/gone.yaml'), r.out);
  // the claims block delegates to checkSourcePath and keeps its wording
  assert.match(r.out, /docs\/gone\.yaml:1 — does not exist in the repository tree/);
});

test('rejects a pin claim attached to a directory', () => {
  const root = claimPage('title: "Page"\npins:\n  - "docs:1: x"');
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 1);
  assert.match(r.out, /directory/);
  assert.match(r.out, /attached to a directory/);
});

test('rejects a pin claim row that is not "path:line: expected substring"', () => {
  const root = claimPage('title: "Page"\npins:\n  - "docker-compose.yaml"');
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 1);
  assert.match(r.out, /pin content claim/);
  assert.match(r.out, /path:line/);
});

test('attributes pin claim rows to their true line on LF and CRLF front matter', () => {
  // The report names the page line each failing row sits on. With CRLF
  // endings a fixed slice past the opening fence keeps a phantom leading
  // empty line in the front-matter block and lands the attribution one
  // line too high (#3332) — the exact number is asserted on BOTH endings
  // so the arithmetic stays pinned.
  for (const eol of ['\n', '\r\n']) {
    const root = fixture();
    write(root, 'docker-compose.yaml', 'services:\n  backend:\n    image: genie-ai-backend:latest\n');
    write(
      root,
      'docs/operate/page.md',
      `---${eol}title: "Page"${eol}pins:${eol}  - "docker-compose.yaml:99: services"${eol}---${eol}${eol}# Page${eol}`
    );
    const r = run(root, { repoRoot: root });
    assert.equal(r.code, 1, `eol=${JSON.stringify(eol)}: ${r.out}`);
    // The PIN-CLAIM report names the page line the row sits on: `---` 1,
    // title 2, `pins:` 3, row 4. The source-path scan names that line too
    // (a wrong attribution hides the row from pinsRowLines, so the scan
    // picks it up) — capture the number in the claims section only.
    const claims = /pin content claim\(?s?\)? failed:[\s\S]*$/.exec(r.out);
    assert.ok(claims, `no pin-claims section, eol=${JSON.stringify(eol)}: ${r.out}`);
    const m = /docs\/operate\/page\.md:(\d+)  docker-compose\.yaml:99/.exec(claims[0]);
    assert.ok(m, `no claim row for the page, eol=${JSON.stringify(eol)}: ${r.out}`);
    assert.equal(m[1], '4', `eol=${JSON.stringify(eol)}: ${r.out}`);
  }
});

test('rejects an anchorless blob link whose file does not exist', () => {
  const root = claimPage(
    'title: "Page"',
    '[gone](https://gitlab.com/international-telecommunications-union/genie-ai/-/blob/main/docs/GONE.md)\n'
  );
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 1);
  assert.match(r.out, /does not exist/);
  assert.ok(r.out.includes('docs/GONE.md'), r.out);
});

test('rejects an anchorless bare-form blob path whose file does not exist', () => {
  const root = claimPage(
    'title: "Page"',
    '`international-telecommunications-union/genie-ai/-/blob/main/docs/GONE.md`\n'
  );
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 1);
  assert.match(r.out, /does not exist/);
  assert.ok(r.out.includes('docs/GONE.md'), r.out);
});

test('accepts an anchorless blob link whose file exists', () => {
  const root = claimPage(
    'title: "Page"',
    '[readme](https://gitlab.com/international-telecommunications-union/genie-ai/-/blob/main/docs/README.md)\n'
  );
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 0, r.out);
});

test('accepts an anchorless blob link that carries a query string', () => {
  const root = claimPage(
    'title: "Page"',
    '[readme](https://gitlab.com/international-telecommunications-union/genie-ai/-/blob/main/docs/README.md?ref_type=heads)\n'
  );
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 0, r.out);
});

test('reports a pinned blob link with a query string once — the pin scan owns it', () => {
  const root = claimPage(
    'title: "Page"',
    '[gone](https://gitlab.com/international-telecommunications-union/genie-ai/-/blob/main/docs/GONE.md?ref_type=heads#L2)\n'
  );
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 1);
  assert.equal(r.out.match(/GONE\.md/g).length, 1, r.out);
});

test('reports a pinned blob link once — the pin scan owns it, not the anchorless scan', () => {
  const root = claimPage(
    'title: "Page"',
    '[gone](https://gitlab.com/international-telecommunications-union/genie-ai/-/blob/main/docs/GONE.md#L2)\n'
  );
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 1);
  assert.equal(r.out.match(/GONE\.md/g).length, 1, r.out);
});

test('accepts a bare anchorless blob path followed by sentence punctuation', () => {
  const root = claimPage(
    'title: "Page"',
    'See international-telecommunications-union/genie-ai/-/blob/main/docs/README.md.\n'
  );
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 0, r.out);
});

test('reports a stale pin claim row once — the claims block owns the rows', () => {
  const root = claimPage('title: "Page"\npins:\n  - "docker-compose.yaml:99: services"');
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 1);
  assert.match(r.out, /pin content claim/);
  assert.doesNotMatch(r.out, /source path\(s\)/);
  assert.equal(r.out.match(/docker-compose\.yaml:99/g).length, 1, r.out);
});

test('prints the front-matter line of a failed pin claim', () => {
  const root = claimPage('title: "Page"\npins:\n  - "docker-compose.yaml:3: nginx"');
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 1);
  assert.match(r.out, /docs\/operate\/page\.md:\d+  docker-compose\.yaml:3/);
});

test('names the block-list form when a pins value is not a list', () => {
  const root = claimPage('title: "Page"\npins: []');
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 1);
  assert.match(r.out, /block list/);
});

// --fix pin relocation (#3412): a stale claim whose expected substring still
// appears exactly once in the target is mechanically repairable — the row's
// line number is rewritten.  Ambiguous or missing content stays failing: the
// fix must never guess.  Without --fix the stale-pin failure contract is
// untouched — the row is reported and left alone.

test('--fix relocates a stale pin claim whose content appears exactly once elsewhere', () => {
  const root = claimPage('title: "Page"\npins:\n  - "docker-compose.yaml:2: genie-ai-backend"');
  const r = run(root, { fix: true });
  assert.equal(r.code, 1, 'a rewrite leaves the run red until a re-run verifies it');
  assert.match(r.out, /relocated/);
  assert.ok(r.out.includes('docker-compose.yaml:2 -> docker-compose.yaml:3'), r.out);
  const page = readFileSync(join(root, 'docs/operate/page.md'), 'utf8');
  assert.match(page, /docker-compose\.yaml:3: genie-ai-backend/);
  assert.doesNotMatch(page, /docker-compose\.yaml:2/);
  const verify = run(root);
  assert.equal(verify.code, 0, verify.out);
});

test('--fix relocates a stale pin claim whose line is past the end of the file', () => {
  const root = claimPage('title: "Page"\npins:\n  - "docker-compose.yaml:99: genie-ai-backend"');
  const r = run(root, { fix: true });
  assert.equal(r.code, 1);
  assert.match(r.out, /relocated/);
  const page = readFileSync(join(root, 'docs/operate/page.md'), 'utf8');
  assert.match(page, /docker-compose\.yaml:3: genie-ai-backend/);
  const verify = run(root);
  assert.equal(verify.code, 0, verify.out);
});

test('--fix leaves an ambiguous stale pin claim failing loudly', () => {
  // "backend" sits on two lines of the fixture (line 2 `backend:`, line 3
  // `genie-ai-backend:latest`): the fix must not guess between them.
  const root = claimPage('title: "Page"\npins:\n  - "docker-compose.yaml:1: backend"');
  const r = run(root, { fix: true });
  assert.equal(r.code, 1);
  assert.match(r.out, /pin content claim/);
  assert.doesNotMatch(r.out, /relocated/);
  const page = readFileSync(join(root, 'docs/operate/page.md'), 'utf8');
  assert.match(page, /docker-compose\.yaml:1: backend/);
});

test('--fix leaves a stale pin claim whose content is gone failing loudly', () => {
  const root = claimPage('title: "Page"\npins:\n  - "docker-compose.yaml:2: nginx"');
  const r = run(root, { fix: true });
  assert.equal(r.code, 1);
  assert.match(r.out, /pin content claim/);
  assert.doesNotMatch(r.out, /relocated/);
  const page = readFileSync(join(root, 'docs/operate/page.md'), 'utf8');
  assert.match(page, /docker-compose\.yaml:2: nginx/);
});

test('--fix relocates a single-quoted pin row without touching its quotes', () => {
  // The single-quoted shape is the one whose failure message escape-renders
  // the content (#3412): the row carries double quotes inside single quotes,
  // and the rewrite must update only the line number.
  const root = claimPage(`title: "Page"\npins:\n  - 'docker-compose.yaml:2: image:'`);
  const r = run(root, { fix: true });
  assert.equal(r.code, 1);
  assert.match(r.out, /relocated/);
  const page = readFileSync(join(root, 'docs/operate/page.md'), 'utf8');
  assert.match(page, /- 'docker-compose\.yaml:3: image:'/);
});

test('--fix leaves a stale pin claim whose file does not exist failing loudly', () => {
  const root = claimPage('title: "Page"\npins:\n  - "docs/gone.yaml:1: x"');
  const r = run(root, { fix: true });
  assert.equal(r.code, 1);
  assert.match(r.out, /does not exist/);
  assert.doesNotMatch(r.out, /relocated/);
});

test('a plain run leaves a stale pin claim row untouched', () => {
  const root = claimPage('title: "Page"\npins:\n  - "docker-compose.yaml:2: genie-ai-backend"');
  const r = run(root);
  assert.equal(r.code, 1);
  assert.doesNotMatch(r.out, /relocated/);
  const page = readFileSync(join(root, 'docs/operate/page.md'), 'utf8');
  assert.match(page, /docker-compose\.yaml:2: genie-ai-backend/);
});

test('rejects a pin claim whose path is not an entry of the repository root', () => {
  // The prose scans leave a first segment that is no root entry alone; the
  // claims block is the row's one validator, so such a row fails —
  // `join(REPO_ROOT, raw)` would otherwise collapse `../` onto a file the
  // repository does not carry, and a `.env` row would read a file only a
  // local checkout has, red in CI and green on a laptop (#3412 review).
  // The gates are mode-independent, so the run under --fix doubles as the
  // proof that nothing is searched or relocated for such a row.
  const root = claimPage('title: "Page"\npins:\n  - "../outside.yaml:1: services"\n  - ".env:1: services"');
  const r = run(root, { fix: true });
  assert.equal(r.code, 1);
  assert.match(r.out, /first segment is not an entry of the repository root/);
  assert.ok(r.out.includes('../outside.yaml:1'), r.out);
  assert.ok(r.out.includes('.env:1'), r.out);
  assert.doesNotMatch(r.out, /relocated/);
});

test('rejects a pin claim whose path escapes through an interior .. segment', () => {
  // The first-segment gate misses a mid-path escape: join(REPO_ROOT, raw)
  // collapses `docs/../../secret.txt` onto a file outside the tree, and the
  // row would read (and with --fix nearly rewrite) that file (#3412 fix
  // review). No legitimate claim row needs `..`. The gate is
  // mode-independent, so the run under --fix doubles as the proof that
  // nothing is searched or relocated for such a row.
  const root = claimPage('title: "Page"\npins:\n  - "docs/../../secret.txt:1: services"');
  const r = run(root, { fix: true });
  assert.equal(r.code, 1);
  assert.match(r.out, /escapes the repository root/);
  assert.ok(r.out.includes('docs/../../secret.txt:1'), r.out);
  assert.doesNotMatch(r.out, /relocated/);
});

test('rejects a pin claim whose path escapes through a percent-encoded .. segment', () => {
  // The encoded spelling of the interior-`..` escape (#3421): the router
  // decodes `docs/%2e%2e/secret.txt` and serves the climbed path, so the
  // row must fail like its literal twin — nothing is searched, read or
  // relocated for it (the gate is mode-independent, hence the --fix run).
  const root = claimPage('title: "Page"\npins:\n  - "docs/%2e%2e/secret.txt:1: services"');
  const r = run(root, { fix: true });
  assert.equal(r.code, 1);
  assert.match(r.out, /escapes the repository root/);
  assert.ok(r.out.includes('docs/%2e%2e/secret.txt:1'), r.out);
  assert.doesNotMatch(r.out, /relocated/);
});

// #3422: the SINGLE encoded dot segment decodes and collapses too — a router
// decodes `%2e`/`%2E` (any case) and drops the resulting `.`, so GitLab serves
// `docs/%2e/secret.txt` as `docs/secret.txt`; the literal `docs/./secret.txt`
// reaches that file because path.join collapses a literal `.`. The scans
// resolved `%2e` literally, so a path the router serves was reported as
// missing. The reports keep the spelling the document wrote (the raw path is
// displayed, the decoded one is resolved). The double-dot refusal is
// resolveRepoSegments's own double-dot check (#3421) — its tests above keep covering
// `%2e%2e` and the mixed `.%2e` spellings, so no escape is re-introduced here.
test('accepts a prose path whose interior segment is a percent-encoded single dot and still checks its line range', () => {
  const root = rootedPage('See `docs/%2e/guide.md:1` and `docs/%2e/guide.md:11`.\n');
  write(root, 'docs/guide.md', 'line\n'.repeat(10));
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 1);
  assert.doesNotMatch(r.out, /guide\.md:1\b/, r.out);
  assert.ok(r.out.includes('docs/%2e/guide.md:11'), r.out);
  assert.match(r.out, /past the end of docs\/%2e\/guide\.md \(10 lines\)/);
});

test('accepts every case spelling of the interior encoded single-dot segment', () => {
  const root = rootedPage('See `docs/%2E/guide.md:1` and `docs/%2e/%2e/guide.md:1`.\n');
  write(root, 'docs/guide.md', 'line\n'.repeat(10));
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 0, r.out);
});

test('still reports a missing target behind an interior encoded single-dot segment', () => {
  const root = rootedPage('See `docs/%2e/absent.yaml:1`.\n');
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 1);
  // The not-exist branch reports the bare path (no pin) — the wording of
  // checkSourcePath's report.
  assert.ok(r.out.includes('docs/%2e/absent.yaml'), r.out);
  assert.match(r.out, /does not exist/);
});

test('does not attribute a leading encoded single-dot segment as a root entry', () => {
  // Without dropping `%2e` before `namesRootEntry`, a checkout carrying a
  // literal `%2e/guide.md` directory would pass attribution and then check
  // `./guide.md` at the repository root instead.
  const root = rootedPage('See `%2e/guide.md:1`.\n');
  write(root, '%2e/guide.md', 'line\n');
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 0, r.out);
  assert.doesNotMatch(r.out, /guide\.md/);
});

test('accepts a backend source path whose interior segment is a percent-encoded single dot and still checks its range', () => {
  const root = sourcePage(
    'See `components/gov-chat-backend/src/%2e/host/main.js:1`, `src/host/%2e/main.js:1` and `components/gov-chat-backend/src/%2e/host/main.js:441`.\n'
  );
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 1);
  assert.doesNotMatch(r.out, /main\.js:1\b/, r.out);
  assert.ok(r.out.includes('components/gov-chat-backend/src/%2e/host/main.js:441'), r.out);
  assert.match(r.out, /past the end of components\/gov-chat-backend\/src\/%2e\/host\/main\.js \(440 lines\)/);
});

test('checks an anchorless blob link whose path carries an encoded single-dot segment', () => {
  const root = rootedPage(
    '[ok](https://gitlab.com/international-telecommunications-union/genie-ai/-/blob/main/docs/%2e/guide.md)\n' +
      '[missing](https://gitlab.com/international-telecommunications-union/genie-ai/-/blob/main/docs/%2e/absent.md)\n' +
      '[leading](https://gitlab.com/international-telecommunications-union/genie-ai/-/blob/main/%2e/guide.md)\n'
  );
  write(root, 'docs/guide.md', 'line\n'.repeat(10));
  write(root, '%2e/guide.md', 'line\n');
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 1, r.out);
  assert.ok(r.out.includes('docs/%2e/absent.md'), r.out);
  assert.equal(r.out.match(/does not exist/g)?.length, 1, r.out);
  assert.doesNotMatch(r.out, /docs\/%2e\/guide\.md/, r.out);
  assert.doesNotMatch(r.out, /%2e\/guide\.md/, r.out);
});

test('accepts a pin claim whose path carries an interior encoded single-dot segment', () => {
  const root = claimPage('title: "Page"\npins:\n  - "docs/%2e/README.md:1: docs"');
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 0, r.out);
});

test('relocates a stale pin claim whose path carries an interior encoded single-dot segment and preserves its spelling', () => {
  const root = claimPage('title: "Page"\npins:\n  - "docs/%2e/README.md:5: docs"');
  const r = run(root, { fix: true, repoRoot: root });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /relocated/);
  const page = readFileSync(join(root, 'docs/operate/page.md'), 'utf8');
  assert.match(page, /docs\/%2e\/README\.md:1: docs/);
  const r2 = run(root, { repoRoot: root });
  assert.equal(r2.code, 0, r2.out);
});

test('rejects a pin claim whose leading encoded single-dot segment is not a root entry', () => {
  const root = claimPage('title: "Page"\npins:\n  - "%2e/README.md:1: docs"');
  write(root, '%2e/README.md', 'docs\n');
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 1);
  assert.match(r.out, /first segment is not an entry of the repository root/);
  assert.ok(r.out.includes('%2e/README.md:1'), r.out);
});

test('still rejects a pin claim whose encoded single-dot target is missing', () => {
  const root = claimPage('title: "Page"\npins:\n  - "docs/%2e/absent.md:1: docs"');
  const r = run(root, { repoRoot: root });
  assert.equal(r.code, 1);
  assert.match(r.out, /does not exist/);
  assert.ok(r.out.includes('docs/%2e/absent.md:1'), r.out);
});

test('never merges non-single-dot segments containing %2e into .. during resolution', () => {
  // Whole-segment matching ensures `%2e..`, `..%2e`, `%2e.%2e` and
  // `%252e%252e` are never rewritten into `..` and never climb out of tree.
  const outside = outsideDir();
  writeFileSync(join(outside, 'secret.txt'), 'top-secret\n');
  const root = claimPage(
    `title: "Page"\npins:\n  - "docs/%2e../${basename(outside)}/secret.txt:1: top-secret"\n  - "docs/..%2e/${basename(outside)}/secret.txt:1: top-secret"\n  - "docs/%2e.%2e/${basename(outside)}/secret.txt:1: top-secret"\n  - "docs/%252e%252e/${basename(outside)}/secret.txt:1: top-secret"`
  );
  const r = run(root, { fix: true, repoRoot: root });
  assert.equal(r.code, 1);
  assert.doesNotMatch(r.out, /relocated/);
  assert.doesNotMatch(r.out, /escapes the repository root/);
  assert.match(r.out, /does not exist/);
});
