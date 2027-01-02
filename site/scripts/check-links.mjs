#!/usr/bin/env node
/**
 * Internal-link checker for the GENIE.AI docs site (Hugo + Docsy).
 *
 * It catches the ways a docs link breaks here:
 *
 *   1. The target does not exist at all (deleted or misspelled page) — the
 *      reader gets a hard 404.  The homepage link to
 *      `/docs/core/development-guide/` was one: no page ever carried that
 *      path, so it 404ed rather than redirecting anywhere.
 *   2. The target exists only as an alias — the click works, but the reader
 *      pays a redirect hop and the URL bar shows a path that is not the
 *      page's address.
 *   3. The target page exists but the `#anchor` does not — the reader lands
 *      on the page and finds nothing.
 *   4. A `{{< relref >}}` shortcode points at a page that does not exist.
 *      Hugo resolves those at build time and fails the build, but the
 *      `pages` job runs on `main` only: the breakage is published before
 *      anyone sees it.
 *
 * It also refuses a `slug:` on a section's `_index.md`.  Hugo's handling of a
 * section slug is version-dependent: recent versions publish the *slug* as
 * the canonical URL of the section and of all its children, older versions
 * keep the *directory* path and turn the slug into an alias.  The site is
 * built by the CI `pages` job from the floating `hugomods/hugo:exts` image,
 * so a Hugo upgrade can silently move every page of a section.  With no
 * section slug, the published URL of a page is simply its content path, and
 * the URL family cannot move.
 *
 * Finally it rejects a link to the project on the frozen legacy GitLab
 * instance: the repository moved to gitlab.com (2026-12-04), and the
 * pre-migration self-hosted copy no longer follows this tree.
 *
 * It also validates what a page CLAIMS about a line pin. A front-matter
 * `pins:` list of rows `"path:line: expected substring"` (the path written
 * from the repository root) makes a citation checkable: the cited line must
 * exist, be in range and carry the substring, so a line shift in the cited
 * file fails the checker and forces a re-pin instead of silently stranding
 * the citation. And a blob link to this project without a line pin still
 * claims the file — the file must exist in the tree; a labeled blob link
 * whose label carries a line pin has that pin checked for agreement with
 * its `#L` anchor (#3378).
 *
 * Usage:  node scripts/check-links.mjs [--fix] [--config <file>] [--repo-root <dir>] [contentDir]
 * Exit code 0 = all links resolve to a published URL, 1 = problems found.
 *
 * --fix rewrites every internal link to the canonical published URL of its
 * target.  Unresolvable targets are left untouched and reported.  A stale
 * pin claim whose expected content still appears exactly once in its target
 * file is relocated too — the row's line number is rewritten; ambiguous or
 * missing content is left untouched and reported.
 *
 * No dependencies — runs on the plain node image used by CI.
 */

import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const args = process.argv.slice(2);
const FIX = args.includes('--fix');

function optionValue(name) {
  const prefix = name + '=';
  const inline = args.find((a) => a.startsWith(prefix));
  if (inline) return inline.slice(prefix.length);
  const at = args.indexOf(name);
  if (at !== -1 && at + 1 < args.length) return args[at + 1];
  return null;
}

const VALUE_OPTIONS = new Set(['--config', '--repo-root']);
const positionals = [];
for (let i = 0; i < args.length; i++) {
  if (VALUE_OPTIONS.has(args[i])) {
    i += 1;
    continue;
  }
  if (args[i].startsWith('--')) continue;
  positionals.push(args[i]);
}

const CONTENT = resolve(process.cwd(), positionals[0] ?? join(HERE, '..', 'content', 'en'));
const CONFIG = resolve(process.cwd(), optionValue('--config') ?? join(HERE, '..', 'hugo.toml'));

// ---------------------------------------------------------------- front matter

function parseFrontMatter(text) {
  const fm = { aliases: [], pins: [] };
  if (!text.startsWith('---')) return fm;
  const end = text.indexOf('\n---', 3);
  if (end === -1) return fm;
  // The block content begins after the opening fence's own line terminator:
  // index 3 for LF (`---\n`) but index 4 for CRLF (`---\r\n`) — slice past
  // the ACTUAL terminator, or a CRLF block keeps a phantom leading empty
  // line and every reported line number lands one too high (#3332).
  // Parsing tolerates a stray trailing `\r` (the row regexes end in
  // `\s*$`); only the attribution was wrong.
  const eol = text.indexOf('\n', 3);
  const block = text.slice(eol + 1, end);
  let inAliases = false;
  let inPins = false;
  for (const [i, line] of block.split('\n').entries()) {
    const lineNo = i + 2;
    if (/^aliases:\s*$/.exec(line)) {
      inAliases = true;
      inPins = false;
      continue;
    }
    if (inAliases) {
      const m = /^\s*-\s+(\S+)\s*$/.exec(line);
      if (m) {
        fm.aliases.push(m[1]);
        continue;
      }
      if (line.trim() === '') continue;
      inAliases = false;
    }
    if (/^pins:\s*$/.exec(line)) {
      inPins = true;
      inAliases = false;
      continue;
    }
    if (inPins) {
      const m = /^\s*-\s+(.+?)\s*$/.exec(line);
      if (m) {
        fm.pins.push({ text: m[1].replace(/^["']|["']$/g, ''), line: lineNo });
        continue;
      }
      if (line.trim() === '') continue;
      inPins = false;
    }
    const m = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (!m) continue;
    const key = m[1];
    const value = m[2].trim().replace(/^["']|["']$/g, '');
    if (key === 'aliases') {
      // inline list form: aliases: ["/a", "/b"]
      const inline = /^\[(.*)\]$/.exec(value);
      if (inline)
        fm.aliases.push(
          ...inline[1]
            .split(',')
            .map((s) => s.trim().replace(/^["']|["']$/g, ''))
            .filter(Boolean)
        );
      else if (value) fm.aliases.push(value);
      continue;
    }
    fm[key] = value;
  }
  return fm;
}

// --------------------------------------------------------------- line scanner

// A fenced code block opens with a fence and an optional info string, and
// closes with a bare fence of the same character that carries the SAME
// blockquote prefix as the opening line.  A fence line that carries an info
// string never closes a block, and a fence inside a blockquote still opens a
// block — all three matter for the headings we read below.  The prefix match
// is CommonMark's: a fence opened inside a blockquote is not closed by a bare
// fence line, and a `>`-prefixed fence line does not close a top-level fence
// (it is literal fence content; goldmark verified on both, #3338).
// The indent bound is CommonMark's: a fence or ATX heading is recognized at
// 0-3 spaces of indentation at the top level, and a 4+-space indented line
// opens an INDENTED CODE BLOCK rendered as literal text — not a fence, not a
// heading (#3335).  Four flat-regex divergences from goldmark are accepted:
// a FENCE indented past 3 spaces — at a list item's content column or as a
// uniformly indented block — is missed, so its content is over-scanned as
// prose, and a HEADING at such an indent is missed too, so a link to its
// anchor would be reported broken.  The prefix match adds three more: the
// blockquote DEPTH is not tracked, so a `> > ` fence line closes a fence
// opened at one `> ` where goldmark keeps it open as content; where a
// blockquote ends at a bare fence line goldmark opens a NEW top-level fence
// there, so the checker's later `>`-prefixed close sits a fence too early and
// content after it can be over-scanned as prose; and a quoted fence that
// never receives its prefixed close leaves everything to EOF unscanned,
// where the old close recovered at the first bare fence line (goldmark too
// renders an unterminated fence as raw code).  None of those shapes lives
// in the tree, and they cost a link checker less than the fence over-match
// they replace.  check-mermaid.mjs keeps any-indent on purpose
// for the opposite reason — do not copy this bound there.
const FENCE_LINE = /^(?: {0,3})((?:>\s*)*)(`{3,}|~{3,})(.*)$/;
const ATX_HEADING = /^ {0,3}(?:>\s*)*(#{1,6})\s+(.*?)\s*$/;

/** Split a file into lines, flagging the ones that sit inside a code fence. */
function scanLines(source) {
  const lines = [];
  let fence = null;
  for (const text of source.split('\n')) {
    const f = FENCE_LINE.exec(text);
    if (f) {
      const quoted = f[1] !== '';
      if (fence === null) {
        fence = { char: f[2][0], length: f[2].length, quoted };
      } else if (
        f[3].trim() === '' &&
        f[2][0] === fence.char &&
        f[2].length >= fence.length &&
        quoted === fence.quoted
      ) {
        fence = null;
      }
    }
    // A fence line is prose only when no fence is open after it: the closing
    // fence line (the fence is null now) is syntax, and every fence line seen
    // while a fence stays open — a nested open attempt, or a close that fails
    // the prefix, the character, the character-length or the info-string
    // test — is literal
    // content goldmark never renders as a link.
    lines.push({ text, inFence: fence !== null });
  }
  return lines;
}

/**
 * The ranges an inline code span covers on a line.  A link written inside
 * backticks is a sample of markup, not a link: the accessibility page shows
 * the very `href="#main-content"` it reports as missing.
 */
function codeRanges(line) {
  const ranges = [];
  let i = 0;
  while (i < line.length) {
    if (line[i] !== '`') {
      i += 1;
      continue;
    }
    let run = 0;
    while (line[i + run] === '`') run += 1;
    const marker = '`'.repeat(run);
    const end = line.indexOf(marker, i + run);
    if (end === -1) {
      i += run;
      continue;
    }
    ranges.push([i, end + run]);
    i = end + run;
  }
  return ranges;
}

/** True when the position sits inside one of the code spans of the line. */
function inRanges(spans, index) {
  return spans.some(([from, to]) => index >= from && index < to);
}

// ------------------------------------------------------------------ page model

/** @type {Map<string, {url: string, key: string, fm: object}>} */
const pages = new Map();
const contentPaths = new Map(); // content path -> file
const baseNames = new Map(); // file base name -> [files]
const headingIds = new Map(); // file -> Set of heading ids

function walk(dir) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full);
    else if (entry.endsWith('.md')) pages.set(full, null);
  }
}
walk(CONTENT);

const files = [...pages.keys()].sort();
const rel = (f) => relative(CONTENT, f).split(sep).join('/');

const published = new Set(); // published urls
const urlToFile = new Map(); // published url -> file
const contentPath = new Map(); // content path -> published url
const aliasMap = new Map(); // legacy alias -> published url
const slugViolations = []; // sections that declare a slug

function normalise(url) {
  if (!url.endsWith('/')) url += '/';
  return url;
}

/**
 * The content path of a page: the path Hugo addresses it by inside the
 * content tree, without the file extension and without the `_index` of a
 * branch bundle.  The home page has the empty path.
 */
function contentKey(file) {
  const r = rel(file);
  if (r === 'index.md') return '';
  if (r.endsWith('/_index.md')) return r.slice(0, -'/_index.md'.length);
  return r.slice(0, -'.md'.length);
}

// ------------------------------------------------------------------ heading ids

/**
 * The anchor id Hugo gives a heading, computed the way Hugo computes it
 * (markup/goldmark/autoid.go): trim the heading text, keep letters, digits
 * and underscores in lower case, turn spaces and dashes into dashes, and drop
 * everything else.  An explicit `{#id}` on the heading wins.
 */
function headingId(text) {
  const explicit = /\{#([^}]*)\}\s*$/.exec(text);
  if (explicit) return explicit[1];
  let out = '';
  for (const ch of text.trim().toLowerCase()) {
    if (ch === '-' || ch === ' ') out += '-';
    else if (ch.match(/[\p{L}\p{N}_]/u)) out += ch;
  }
  return out;
}

/** Every anchor id of a page, in document order, duplicates numbered. */
function pageHeadingIds(source) {
  const seen = new Map();
  const ids = [];
  for (const line of scanLines(source)) {
    if (line.inFence) continue;
    const m = ATX_HEADING.exec(line.text);
    if (!m) continue;
    const base = headingId(m[2]) || 'heading';
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    ids.push(count === 0 ? base : `${base}-${count}`);
  }
  return ids;
}

// front-matter `pins:` row lines per page file; filled during the pages pass
// below, consulted by the source-path scans and the claims block.
const pinsRowLines = new Map();

for (const file of files) {
  const source = readFileSync(file, 'utf8');
  const fm = parseFrontMatter(source);
  const key = contentKey(file);
  const isSection = rel(file).endsWith('_index.md');

  if (isSection && fm.slug) {
    // A section slug makes the URL family depend on the Hugo version.
    slugViolations.push({ file: rel(file), slug: fm.slug });
  }

  // The published URL of a page is its content path.  A page-level `slug:`
  // renames the last segment and leaves the plain path behind as an alias;
  // an explicit `url:` overrides the path entirely.
  const plain = key === '' ? '/' : '/' + key + '/';
  let url = plain;
  if (fm.url) {
    url = normalise(fm.url);
  } else if (!isSection && fm.slug) {
    const parent = plain.slice(0, plain.lastIndexOf('/'));
    url = normalise(parent + '/' + fm.slug);
  }

  published.add(url);
  urlToFile.set(url, file);
  pages.set(file, { url, key, fm });
  contentPath.set(plain, url);
  contentPaths.set(key, file);
  if (key === '') contentPaths.set('index', file);

  // every path that Hugo redirects to this page
  for (const a of fm.aliases) aliasMap.set(normalise(a), url);
  if (url !== plain) aliasMap.set(plain, url);

  const base = rel(file).replace(/\.md$/, '').split('/').pop();
  if (!baseNames.has(base)) baseNames.set(base, []);
  baseNames.get(base).push(file);

  headingIds.set(file, new Set(pageHeadingIds(source)));

  // The lines a `pins:` block list occupies. The source-path scans must not
  // read a row as prose — the claims block is the row's one validator.
  if (Array.isArray(fm.pins) && fm.pins.length) pinsRowLines.set(file, new Set(fm.pins.map((p) => p.line)));
}

// ------------------------------------------------------------------ resolution

function normaliseSegments(segments) {
  const out = [];
  for (const s of segments) {
    if (s === '' || s === '.') continue;
    if (s === '..') out.pop();
    else out.push(s);
  }
  return out.join('/');
}

/**
 * The directory a relative path is resolved against.  A section resolves
 * inside itself (`./page` in `docs/observe/_index.md` is
 * `docs/observe/page`), a page resolves inside its own folder.
 */
function baseDir(file) {
  const key = contentKey(file);
  if (rel(file).endsWith('_index.md')) return key;
  const at = key.lastIndexOf('/');
  return at === -1 ? '' : key.slice(0, at);
}

/**
 * Resolve a RELATIVE link.
 *
 * Markdown links are resolved by Hugo against the content path of the
 * referring page; raw-HTML href attributes are resolved by the browser
 * against the published URL of that page.  With no section slug the two
 * spaces are the same, so one resolution serves both.
 */
function canonicalRelative(target, file) {
  const [path, anchor] = target.split('#');
  if (!path) return null;
  const suffix = anchor ? '#' + anchor : '';

  const candidate = normalise('/' + normaliseSegments([...baseDir(file).split('/'), ...path.split('/')]));
  const viaContent = contentPath.get(candidate);
  if (viaContent) return { url: viaContent + suffix, file: urlToFile.get(viaContent) };

  const resolved = normaliseSegments([...pages.get(file).url.split('/'), ...path.split('/')]);
  const url = '/' + resolved.replace(/\/$/, '') + '/';
  if (published.has(url)) return { url: url + suffix, file: urlToFile.get(url) };
  const byAlias = aliasMap.get(url);
  if (byAlias) return { url: byAlias + suffix, file: urlToFile.get(byAlias) };
  return null;
}

/**
 * Resolve a `relref` target the way Hugo resolves it (hugolib/
 * pagecollections.go): against the referring page first, then against the
 * content root, then — for a target without a slash — against every page
 * carrying that file name.
 */
function resolveRelref(target, file) {
  const raw = target.replace(/\.md$/, '').replace(/\/+$/, '');
  if (raw === '') return { file: contentPaths.get(''), ambiguous: false };

  const isAbsolute = raw.startsWith('/');
  const ref = isAbsolute ? raw.replace(/^\/+/, '') : raw;
  if (!isAbsolute) {
    const relative = normaliseSegments([...baseDir(file).split('/'), ...ref.split('/')]);
    if (contentPaths.has(relative)) return { file: contentPaths.get(relative), ambiguous: false };
  }
  if (!ref.startsWith('.')) {
    const absolute = normaliseSegments(ref.split('/'));
    if (contentPaths.has(absolute)) return { file: contentPaths.get(absolute), ambiguous: false };
  }
  if (!ref.includes('/')) {
    const hits = baseNames.get(ref) ?? [];
    if (hits.length === 1) return { file: hits[0], ambiguous: false };
    if (hits.length > 1) return { file: null, ambiguous: true };
  }
  return { file: null, ambiguous: false };
}

// -------------------------------------------------------------- config guard

/**
 * The checker models one site: one language, the content path as the
 * published URL, and Hugo's "github" anchor style.  A configuration that
 * breaks one of those assumptions silently invalidates every answer the
 * checker gives, so it is reported instead.
 */
function checkConfig(path) {
  // With no file to read the guard would pass without checking anything, so
  // an absent configuration is refused instead.
  if (!statSync(path, { throwIfNoEntry: false })?.isFile()) {
    console.error(`check-links: no site configuration file at ${path} — pass --config <file>.`);
    process.exit(1);
  }
  const violations = [];
  let section = '';
  const languages = new Set();
  for (const raw of readFileSync(path, 'utf8').split('\n')) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const sec = /^\[([^\]]+)\]$/.exec(line);
    if (sec) {
      section = sec[1].trim();
      const lang = /^languages\.([A-Za-z0-9_-]+)$/.exec(section);
      if (lang) languages.add(lang[1]);
      if (section === 'permalinks') violations.push('a [permalinks] table');
      continue;
    }
    const kv = /^([A-Za-z_][\w.-]*)\s*=\s*(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1];
    const value = kv[2].trim().replace(/^["']|["']$/g, '');
    if (section === '' && key === 'uglyURLs' && value === 'true') violations.push('uglyURLs = true');
    if (section === '' && key === 'permalinks') violations.push('a permalinks table');
    if (section === 'markup.goldmark.parser' && key === 'autoIDType' && value !== 'github') {
      violations.push(`markup.goldmark.parser.autoIDType = ${value}`);
    }
  }
  if (languages.size > 1) violations.push(`${languages.size} languages`);
  return violations;
}

const configViolations = checkConfig(CONFIG);

// ------------------------------------------------------------------- link scan

const MD_LINK = /\]\(([^)\s]+)(\s+"[^"]*")?\)/g;
const HTML_LINK = /href="([^"]*)"/g;
const REFERENCE_LINK = /^(\s*)\[([^\]]+)\]:\s*(\S+)(\s+.*)?$/;
const RELREF = /\{\{<\s*relref\s+"([^"]+)"[^>]*>\}\}/g;

const broken = [];
const brokenAnchors = [];
const brokenRelrefs = [];
const redirected = [];
const wrongHost = [];
const sourcePathProblems = [];
const anchorMismatches = [];

// ------------------------------------------------------------------ source paths

// The docs point at source files by repository path (in prose, tables and
// links).  A path that no longer exists — because the tree was refactored —
// sends the reader to a file that is not in the repository; the link scan
// below never sees it because it only resolves site-internal links.
// Directories are accepted (a page may name a directory), a line pin is
// checked against the file's line count.
//
// Two scans share that check and skip the same non-paths (a `...`
// placeholder, anything under `node_modules`):
//
//   - SOURCE_PATH follows every path under the backend and the shared
//     library, pinned or not, and the backend-relative `src/...` and
//     `shared/lib/...` shorthands — but only when the URL that carries the
//     path (if any) names this project: a fork's or a mirror's copy must not
//     be validated against this tree.  GitLab's `?ref_type=heads` query
//     string between the path and the pin is tolerated (#3229).
//   - PINNED_REPO_PATH follows a line pin on any other path written from the
//     repository root, or named by a GitLab blob link to this project (read
//     as a path of this repository).
//     The path's first segment must be an entry of the repository root, so
//     no list of roots is kept.  A pin on a bare name that is no such entry
//     (`kong_config.json:497`) is not checked, nor a bare name in prose that
//     is a directory of the root (`site:1313`), which is a port or a version:
//     a pin on a directory is never valid.
const REPO_ROOT = resolve(process.cwd(), optionValue('--repo-root') ?? join(HERE, '..', '..'));
const BACKEND_ROOT = join(REPO_ROOT, 'components', 'gov-chat-backend');
// Every path resolves against the repository root, so a root that is missing
// or not a directory is refused like a missing configuration.
if (!statSync(REPO_ROOT, { throwIfNoEntry: false })?.isDirectory()) {
  console.error(`check-links: no repository root directory at ${REPO_ROOT} — pass --repo-root <dir>.`);
  process.exit(1);
}
// `.env*` entries are left out: the family is local — the root `.gitignore`
// keeps `.env`, `.env.local`, `.env.*.local`, `.env.bak` and `.env.swp` out of
// the repository — so a checkout may or may not carry it.  The set is the
// working tree's, tracked or not: an entry only a local checkout carries is
// checked locally and never in CI, so a local run can report what CI passes.
const ROOT_ENTRIES = new Set(readdirSync(REPO_ROOT).filter((entry) => !entry.startsWith('.env')));

/**
 * True when a path's first segment is an entry of the repository root — the
 * one attribution rule the prose scans and the claims block share, in one
 * copy so they cannot drift.
 */
const namesRootEntry = (segments) => ROOT_ENTRIES.has(segments[0]);

/**
 * True when a path carries a `..` segment, leading or interior. The policy is
 * the claims block's — no legitimate path needs `..` (#3412 fix review): the
 * block fails the row and the prose scans skip the path, whether or not the
 * `..` cancels inside the tree (the first-segment gate cannot see an interior
 * one; for the `src/...` and `shared/lib/...` shorthands the join target is
 * BACKEND_ROOT / components/, not REPO_ROOT). One predicate for both, so the
 * rule cannot drift (#3416).
 *
 * The percent-encoded spellings count too (#3421): a router decodes
 * `%2e`/`%2E` before its dot-segment handling (WHATWG double-dot segments —
 * `..`, `.%2e`, `%2e.`, `%2e%2e`, case-insensitive), so GitLab serves
 * `docs/%2e%2e/x` as `docs/../x` while a literal read would resolve a
 * `%2e%2e` directory. Folding the encoded forms into this one predicate
 * keeps the block failing the row and the prose scans skipping the path,
 * exactly like the literal spelling.
 */
/**
 * True when one path segment is a WHATWG single-dot segment (literal `.` or
 * percent-encoded `%2e`, any case). Strict whole-segment match: a substring
 * rewrite across a path would merge adjacent tokens or rewrite filenames that
 * carry `%2e` literally (#3422).
 */
const isSingleDotSegment = (segment) => /^(?:\.|%2e)$/i.test(segment);

/**
 * True when one path segment is a WHATWG double-dot segment (`..`, `.%2e`,
 * `%2e.`, `%2e%2e`, case-insensitive). Each `%2e` is replaced by a single `.`,
 * so only those four forms reduce to `..`.
 */
const isDoubleDotSegment = (segment) => segment.replace(/%2e/gi, '.') === '..';

/**
 * Drop WHATWG single-dot segments (literal `.` or `%2e`, any case) from a
 * scanned path's segment list before attribution and join (#3422). A router
 * decodes `%2e`/`%2E` and collapses the resulting `.`, so GitLab serves
 * `docs/%2e/secret.txt` as `docs/secret.txt` and `%2e/guide.md` as
 * `guide.md`. Filtering whole segments gives both spellings the same resolved
 * path (the reports keep the document's spelling), leaves a leading `%2e` to
 * fail `namesRootEntry` instead of turning into `.` at the root, and never
 * rewrites non-single-dot segments (e.g. `%2e..`, `%252e%252e`, or filenames
 * containing `%2e`).
 */
const resolveSegments = (raw) => raw.split('/').filter((segment) => !isSingleDotSegment(segment));

/**
 * True when a path carries a `..` segment, leading or interior. The policy is
 * the claims block's — no legitimate path needs `..` (#3412 fix review): the
 * block fails the row and the prose scans skip the path, whether or not the
 * `..` cancels inside the tree (the first-segment gate cannot see an interior
 * one; for the `src/...` and `shared/lib/...` shorthands the join target is
 * BACKEND_ROOT / components/, not REPO_ROOT). One predicate for both, so the
 * rule cannot drift (#3416).
 *
 * The percent-encoded spellings count too (#3421): a router decodes
 * `%2e`/`%2E` before its dot-segment handling (WHATWG double-dot segments —
 * `..`, `.%2e`, `%2e.`, `%2e%2e`, case-insensitive), so GitLab serves
 * `docs/%2e%2e/x` as `docs/../x` while a literal read would resolve a
 * `%2e%2e` directory. Folding the encoded forms into this one predicate
 * keeps the block failing the row and the prose scans skipping the path,
 * exactly like the literal spelling.
 */
const escapesRepoRoot = (segments) => segments.some(isDoubleDotSegment);
// The project's path on its GitLab host: a blob link is read as a path of this
// repository only when it names the project, and a wrong-host report names the
// project as the place to link.
const PROJECT_WEB_PATH = 'international-telecommunications-union/genie-ai';
// The project moved to gitlab.com on 2026-12-04; the legacy self-hosted
// instance is frozen.  A link to the project there strands the reader on a
// stale copy of this tree, so that host is the wrong-host family the rule
// flags — and a blob link there is read as a path of this repository too
// (#3369): a stale pin on the frozen copy must be reported so the citation
// is repointed at gitlab.com.  The prefixes cannot derive from
// PROJECT_WEB_PATH: the legacy instance carried the project under a path the
// gitlab.com group path does not contain.  A gitlab.com link under the old
// `un/itu` path 404s, but it is a dead URL, not this project on a wrong host
// — the checker does not judge external URL liveness.
const LEGACY_PROJECT_HOST = 'opensource.unicc.org';
const LEGACY_PROJECT_PATH = 'un/itu/genie-ai';
const LEGACY_ORIGIN = `${LEGACY_PROJECT_HOST}/${LEGACY_PROJECT_PATH}`;
const WRONG_HOST_PREFIXES = [`http://${LEGACY_ORIGIN}`, `https://${LEGACY_ORIGIN}`];
// The origins this project lives at, as one regex fragment: the blob-link
// strip and the anchorless scan must list the same origins, so both are
// built from this one copy — the way SOURCE_PATH_FAMILY_SRC keeps its own
// two readers in step.
const BLOB_ORIGINS_SRC = `${PROJECT_WEB_PATH}|${LEGACY_ORIGIN}`;
// The path enters the pattern as written: it holds no regex metacharacter, and
// a rename that adds one must escape it here.  Both origins share the strip;
// the literal `/-/blob/` that must follow keeps the boundary —
// `…/genie-ai-wiki/-/blob/…` is another project.
const BLOB_LINK_PATH = new RegExp(`^.*(?:${BLOB_ORIGINS_SRC})/-/blob/[^/]+/`);
// A line pin as the docs write it: `:12`, `:12-34`, `:12, 34-56`, GitLab's
// `#L12-34` — a range end may carry GitLab's `L` in any branch (`:12-L34`).
// The single-line / range grammar is one fragment (PIN_RANGE_SRC): LINE_PIN and the
// #L-anchor spellings that read from it (LABELED_BLOB_ANCHOR's capture) must not
// drift — a grammar change lands once and every reader sees it.
const PIN_RANGE_SRC = String.raw`\d+(?:-L?\d+)?`;
const LINE_PIN = new RegExp(`:${PIN_RANGE_SRC}(?:,\\s*${PIN_RANGE_SRC})*|#L${PIN_RANGE_SRC}`);
// GitLab appends a query string to a blob URL when the address bar sits on a
// branch (`/-/blob/main/env?ref_type=heads#L12`), so a pin may be separated
// from its path by one.  The fragment is non-capturing and sits between the
// path and the pin in every scan that reads a pin; the character set is a
// query's own (`key=value&…`), so a `:12` pin right after the query is still
// read as a pin, not swallowed (#3229).
const QUERY = String.raw`(?:\?[\w=&.%~/-]*)?`;
// The path families the scoped scan follows, as one regex fragment: the
// SOURCE_PATH scan and the anchorless scan's skip rule must stay the same
// list, so both are built from this one copy.
const SOURCE_PATH_FAMILY_SRC = String.raw`(?:components/gov-chat-backend|components/shared/lib|shared/lib|src/(?:host|domain|adapters|ports))`;
const SOURCE_PATH = new RegExp(
  String.raw`(${SOURCE_PATH_FAMILY_SRC}/[A-Za-z0-9_./@+~%-]+)${QUERY}(?:(${LINE_PIN.source}))?`,
  'g'
);
const PINNED_REPO_PATH = new RegExp(String.raw`([A-Za-z0-9_./@+~%-]+)${QUERY}(${LINE_PIN.source})`, 'g');
// A blob link to this project on either origin: its path follows the
// single-segment ref after `/-/blob/`. Used for the anchorless shape (no
// line pin), whose only claim is that the file exists — the pinned shapes
// above carry the pin checks.  The capture is the bare path: the query
// string and any pin stay outside it, and the loop below tests the WHOLE
// match for a pin, so a pin written after a query string still leaves the
// link to the pinned scans.
const ANCHORLESS_BLOB = new RegExp(
  `(?:${BLOB_ORIGINS_SRC})/-/blob/([^/\\s)\`"']+)\\/([A-Za-z0-9_./@+~%-]+)${QUERY}(?:${LINE_PIN.source})?`,
  'g'
);
// The paths the scoped SOURCE_PATH scan follows; it checks their existence
// whether they carry a pin or not, so the anchorless scan skips them.
const SOURCE_PATH_FAMILY = new RegExp(String.raw`^${SOURCE_PATH_FAMILY_SRC}/`);
// A Markdown link whose href is a blob link to this project (either origin)
// ending in an #L anchor, captured with its label.  The label may carry
// Markdown (backticks) around the path, the ref stays single-segment, and a
// query string may sit between the path and the anchor.  The anchor must be
// the href's last element — GitLab writes nothing after it — which keeps a
// `#L434?x=1` shape out of the comparison (the range check above remains its
// only validation).
const LABELED_BLOB_ANCHOR = new RegExp(
  String.raw`\[([^\]]+)\]\([^)\s]*(?:${BLOB_ORIGINS_SRC})/-/blob/[^)\s]*#L(${PIN_RANGE_SRC})\)`,
  'g'
);
// The line pin a link LABEL carries, for the agreement check: the pin must be
// the label's TAIL, so a version (`charts:0.2.149`) — the same non-reference
// shape the prose scans leave alone — is never taken for a line: `:0` there
// is not the label's end, so no tail match survives.  A citation label is
// usually a code span, so the pin may be followed by the span's closing marks
// — those (and emphasis/space) are the only things allowed after the pin.
// (What the agreement check is FOR: the scan site in checkSourcePaths.)
const LABEL_TAIL_PIN = new RegExp(`(${LINE_PIN.source})[\`*_~\\s]*$`);

// Schemes whose run is never a document reference: the text after the scheme
// is an address or a number, not a path any scan can check (#3369).  The list
// is CLOSED — the general `scheme:` grammar is the prose pin's own (`env:11`
// is a real pin on a root file), so an open-ended scheme test would exempt
// real pins.
const NON_DOCUMENT_SCHEMES = ['mailto:', 'tel:'];

/**
 * True when the position sits inside a URL that does not name this project
 * (#3236): the path it carries is another repository's copy — a fork, a
 * mirror — and must not be validated against this tree.  When no scheme
 * governs the position but a non-document scheme (mailto:, tel:) occurs
 * before it in the run, the run is an address, not a path reference either
 * (#3369) — the scheme may carry Markdown or HTML characters before it
 * (`[x](mailto:…)`), so it is searched for, not read off the run's head.
 * The scan follows paths in prose too, so the test is whether the match
 * sits inside a URL, not whether the text is a link.  A URL names the
 * project when its text carries the project's path (the way
 * BLOB_LINK_PATH reads one) or the project's legacy-instance path: the
 * frozen copy is not this tree either, and a stale pin there must be
 * reported so the citation is repointed at gitlab.com.  Either origin must
 * end at a path boundary — the same rule isWrongHost applies,
 * `…/genie-ai-wiki` is another project.
 */
function insideForeignUrl(text, at) {
  let start = at;
  while (start > 0 && !/\s/.test(text[start - 1])) start -= 1;
  let end = at;
  while (end < text.length && !/\s/.test(text[end])) end += 1;
  const run = text.slice(start, end);
  const before = at - start;
  const scheme = SCHEME_IN_RUN.exec(run);
  if (scheme && scheme.index <= before) {
    return !runNamesOrigin(run, PROJECT_WEB_PATH) && !runNamesOrigin(run, LEGACY_ORIGIN);
  }
  const prefix = run.slice(0, before).toLowerCase();
  return NON_DOCUMENT_SCHEMES.some((s) => prefix.includes(s));
}

/** True when an origin occurs in the run and ends at a path boundary. */
function runNamesOrigin(run, origin) {
  const at = run.indexOf(origin);
  if (at === -1) return false;
  const next = run[at + origin.length];
  return next === undefined || '/?#'.includes(next);
}

const statCache = new Map();
const lineCountCache = new Map();

function sourceStat(file) {
  if (!statCache.has(file)) statCache.set(file, statSync(file, { throwIfNoEntry: false }));
  return statCache.get(file);
}

function isSourcePlaceholder(text, after) {
  const first = text[after] ?? '';
  if (first === '{' || first === '…') return true;
  if (first !== '<') return false;
  const tag = /^<([A-Za-z_][A-Za-z0-9_-]*)(?:\s[^<>]*)?\/?>/.exec(text.slice(after));
  if (!tag) return false; // `</code>`
  // `<name>-routes.js` / `<area>/foo.js` are path placeholders; an HTML tag
  // (`<span>`, `<cite>`, `<img src="...">`) is followed by prose, not a path.
  const next = text[after + tag[0].length] ?? '';
  return next === '/' || next === '-' || next === '_';
}

function parsePins(spec) {
  return spec
    .replace(/^(?:#L|:)/, '')
    .replace(/L/g, '')
    .split(',')
    .map((part) => {
      const [start, end] = part.split('-');
      return [Number(start), Number(end ?? start)];
    });
}

/**
 * The bare line text of a pin spec — its leading `:` / `#L` and interior
 * `L` range markers stripped.  Two specs name the same lines when this
 * bare text agrees.
 */
function barePins(spec) {
  return spec.replace(/^(?:#L|:)/, '').replace(/L/g, '');
}

const fileTextCache = new Map();

function fileText(file) {
  if (!fileTextCache.has(file)) fileTextCache.set(file, readFileSync(file, 'utf8'));
  return fileTextCache.get(file);
}

const fileLinesCache = new Map();

/** The file's lines, split once — a pinned file is read line-wise per claim. */
function fileLines(file) {
  if (!fileLinesCache.has(file)) fileLinesCache.set(file, fileText(file).split('\n'));
  return fileLinesCache.get(file);
}

function lineCount(file) {
  if (!lineCountCache.has(file)) {
    const text = fileText(file);
    let lines = 0;
    for (let i = 0; i < text.length; i += 1) {
      if (text.charCodeAt(i) === 10) lines += 1;
    }
    if (text.length > 0 && !text.endsWith('\n')) lines += 1;
    lineCountCache.set(file, lines);
  }
  return lineCountCache.get(file);
}

/** Report a path that is not in the tree, and a line pin its file cannot carry. */
function checkSourcePath(report, raw, full, pinSpec) {
  const stat = sourceStat(full);
  if (!stat) {
    report(raw, 'does not exist in the repository tree');
    return;
  }
  if (stat.isDirectory()) {
    if (pinSpec !== undefined) report(raw + pinSpec, `line pin ${pinSpec} is attached to a directory (${raw})`);
    return;
  }
  if (pinSpec === undefined) return;
  const max = lineCount(full);
  for (const [start, end] of parsePins(pinSpec)) {
    let reason = null;
    if (start < 1) reason = `line ${start} is before the start of ${raw}`;
    else if (end < start) reason = `line range ${start}-${end} is reversed in ${raw}`;
    else if (end > max) reason = `line ${end} is past the end of ${raw} (${max} lines)`;
    if (reason) report(raw + pinSpec, reason);
  }
}

function checkSourcePaths(file, lineNo, text, spans) {
  // A front-matter `pins:` row is the claims block's input, not prose: the
  // block below validates it in full (existence, range, content). Scanning
  // the row here too would report one stale row twice.
  if (pinsRowLines.get(file)?.has(lineNo)) return;
  const relFile = rel(file);
  const report = (path, reason) => sourcePathProblems.push({ file: relFile, line: lineNo, path, reason });
  const scoped = [...text.matchAll(SOURCE_PATH)];
  for (const m of scoped) {
    if (insideForeignUrl(text, m.index)) continue;
    const matched = m[1];
    if (matched.includes('node_modules')) continue;
    if (matched.includes('...') || matched.includes('…')) continue;
    const raw = matched.replace(/[.,;:]+$/, '');
    if (isSourcePlaceholder(text, m.index + m[0].length)) continue;
    // A `..` segment — literal or percent-encoded — is left alone; the
    // claims block fails its own rows for the same path (#3416, #3421).
    if (escapesRepoRoot(raw.split('/'))) continue;
    // `src/...` or a bare `shared/lib/...` inside another component's path
    // (e.g. gov-chat-frontend) is not a repository-relative path.
    const isBackendRelative = raw.startsWith('src/');
    const isBareShared = raw.startsWith('shared/lib/');
    const previous = text.slice(Math.max(0, m.index - 2), m.index);
    if ((isBackendRelative || isBareShared) && /[A-Za-z0-9_-]\/$/.test(previous)) continue;
    // Resolve the collapsed segment list (#3422): single-dot segments
    // (literal `.` or `%2e`/`%2E`) drop here just as a router drops them.
    const resolvedSegments = resolveSegments(raw);
    const full = isBackendRelative
      ? join(BACKEND_ROOT, ...resolvedSegments)
      : isBareShared
        ? join(REPO_ROOT, 'components', ...resolvedSegments)
        : join(REPO_ROOT, ...resolvedSegments);
    checkSourcePath(report, raw, full, m[2]);
  }
  for (const m of text.matchAll(PINNED_REPO_PATH)) {
    // A match inside a foreign URL or a non-document run is not a path of
    // this tree (#3369).
    if (insideForeignUrl(text, m.index)) continue;
    // Only a blob link to this project is read. Its path follows the
    // `/-/blob/<ref>/` segment, and the ref is a single segment, so what
    // follows a ref with slashes is taken for the path.  The pin is checked
    // against the checkout, whatever the ref names.
    const raw = m[1].replace(BLOB_LINK_PATH, '');
    // The scan above owns a path that starts under the backend or the shared library.
    if (scoped.some((s) => s.index === m.index + m[1].length - raw.length)) continue;
    if (raw.includes('...') || raw.includes('node_modules')) continue;
    // A `..` segment — literal or percent-encoded — is left alone; the
    // claims block fails its own rows for the same path (#3416, #3421).
    if (escapesRepoRoot(raw.split('/'))) continue;
    const resolvedSegments = resolveSegments(raw);
    if (!namesRootEntry(resolvedSegments)) continue;
    // A bare name in prose that is a directory of the root (`site:1313`,
    // `charts:0.2.149`) is a port or a version, never a line reference. A pin
    // on a directory is never valid, so nothing is lost by leaving it alone.
    // `raw === m[1]` keeps that to prose: the path of a blob link was stripped.
    if (raw === m[1] && !raw.includes('/') && sourceStat(join(REPO_ROOT, raw))?.isDirectory()) {
      continue;
    }
    checkSourcePath(report, raw, join(REPO_ROOT, ...resolvedSegments), m[2]);
  }
  // An anchorless blob link to this project (no line pin) still claims the
  // file: the file must exist in the tree. Every match that carries a line
  // pin is the pinned scan's above, and the scoped scan owns the backend and
  // shared-library paths, so only the rest is checked here. Attribution
  // follows the same rule as the pinned scan: a path whose first segment is
  // not an entry of the checkout (a local-only `.env*`) cannot be checked
  // against it.
  for (const m of text.matchAll(ANCHORLESS_BLOB)) {
    // A link that carries a line pin — directly, or after GitLab's query
    // string — is the pinned scans'; test the whole match, the capture is
    // only the path.
    if (LINE_PIN.test(m[0])) continue;
    // A match inside a foreign URL or a non-document run is not a path of
    // this tree (#3369).
    if (insideForeignUrl(text, m.index)) continue;
    // A bare-form path in prose carries the sentence's punctuation with it.
    const path = m[2].replace(/[.,;:]+$/, '');
    if (SOURCE_PATH_FAMILY.test(path)) continue;
    if (path.includes('...') || path.includes('node_modules')) continue;
    // A `..` segment — literal or percent-encoded — is left alone; the
    // claims block fails its own rows for the same path (#3416, #3421).
    if (escapesRepoRoot(path.split('/'))) continue;
    const resolvedSegments = resolveSegments(path);
    if (!namesRootEntry(resolvedSegments)) continue;
    // With no pin spec the shared entry reports exactly the one claim this
    // shape makes: the file exists (a directory target is silently fine).
    checkSourcePath(report, path, join(REPO_ROOT, ...resolvedSegments), undefined);
  }
  // A labeled blob link to this project whose LABEL carries a line pin
  // states that pin twice — in the label and in the #L anchor (#3378).  Prose
  // states no expected line content (the front-matter pins are the
  // content-claim mechanism), so the two spellings agreeing is the one honest
  // invariant a prose blob anchor carries; a label without a line has nothing
  // to compare, and the anchor's range check above remains its only
  // validation.  The LABELED_BLOB_ANCHOR pattern itself names this project's
  // origins, so a fork's or a mirror's copy never enters here; a link inside
  // a code span is a sample of markup, not a citation.  The pin is spelled
  // twice, never parsed here: two specs name the same lines when their bare
  // text (barePins) agrees.
  for (const m of text.matchAll(LABELED_BLOB_ANCHOR)) {
    if (inRanges(spans, m.index)) continue;
    const labelPin = LABEL_TAIL_PIN.exec(m[1]);
    if (!labelPin) continue;
    const labelBare = barePins(labelPin[1]);
    const anchorBare = barePins(`#L${m[2]}`);
    if (labelBare !== anchorBare) {
      anchorMismatches.push({
        file: relFile,
        line: lineNo,
        label: m[1],
        reason: `label cites ${labelBare} but the #L anchor targets ${anchorBare}`
      });
    }
  }
}

// The project moved to gitlab.com on 2026-12-04; the legacy self-hosted
// instance is frozen — see the origin constants at the source-path section,
// which the wrong-host rule reads.

function isWrongHost(target) {
  const lower = target.toLowerCase();
  // The prefix must end at a path boundary: `…/genie-ai-wiki` is another
  // project, not this one on the wrong host.
  return WRONG_HOST_PREFIXES.some((prefix) => {
    if (!lower.startsWith(prefix)) return false;
    const rest = lower.slice(prefix.length);
    return rest === '' || '/?#'.includes(rest[0]);
  });
}

// The characters a URI scheme may contain after its first letter.
const SCHEME_TAIL_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789+.-';
// The same grammar as one pattern: it finds a scheme ANYWHERE in a run of
// text — hasScheme reads only a target that STARTS with one, and a URL run
// may be prefixed by markdown's `](` or an `href="`.
const SCHEME_IN_RUN = new RegExp(`[A-Za-z][${SCHEME_TAIL_CHARS}]*://`);

/** True when the target starts with a URI scheme (`https:`, `mailto:`, `tel:`). */
function hasScheme(target) {
  const colon = target.indexOf(':');
  if (colon < 1) return false;
  const scheme = target.slice(0, colon).toLowerCase();
  const first = scheme[0];
  if (first < 'a' || first > 'z') return false;
  for (let i = 1; i < scheme.length; i++) {
    if (!SCHEME_TAIL_CHARS.includes(scheme[i])) return false;
  }
  return true;
}

// A link written as a placeholder in prose, not as a real target.
const PLACEHOLDER_CHARS = ['…', '{', '}', '<', '>'];

function hasPlaceholder(target) {
  return PLACEHOLDER_CHARS.some((char) => target.includes(char));
}

/** True when the path ends in a file extension — an image, a PDF, a script. */
function hasFileExtension(path) {
  const dot = path.lastIndexOf('.');
  if (dot < 0) return false;
  const ext = path.slice(dot + 1);
  if (ext.length < 2 || ext.length > 5) return false;
  for (const char of ext) {
    const lower = char.toLowerCase();
    const alnum = (lower >= 'a' && lower <= 'z') || (lower >= '0' && lower <= '9');
    if (!alnum) return false;
  }
  return true;
}

/**
 * True when a reference definition names a target, as opposed to prose: a
 * reference definition may legitimately read `[note]: see below`.
 */
function isLinkLike(target) {
  if (!target) return false;
  if (target.startsWith('#') || target.startsWith('/')) return true;
  if (target.startsWith('./') || target.startsWith('../')) return true;
  return hasScheme(target);
}

/** Report a link whose anchor does not exist on the page it points at. */
function checkAnchor(file, line, kind, target, anchor, page) {
  if (!anchor) return;
  const ids = headingIds.get(page);
  if (!ids || ids.size === 0) return;
  if (!ids.has(anchor)) {
    brokenAnchors.push({ file: rel(file), line, kind, target, anchor, page: rel(page) });
  }
}

/** Resolve an internal target to its canonical published URL. */
function canonical(target) {
  const [path, anchor] = target.split('#');
  if (!path) return null;
  const wanted = normalise(path);
  const suffix = anchor ? '#' + anchor : '';
  if (published.has(wanted)) return { url: wanted + suffix, file: urlToFile.get(wanted) };
  const byContent = contentPath.get(wanted);
  if (byContent) return { url: byContent + suffix, file: urlToFile.get(byContent) };
  const byAlias = aliasMap.get(wanted);
  if (byAlias) return { url: byAlias + suffix, file: urlToFile.get(byAlias) };
  return null;
}

for (const file of files) {
  const lines = scanLines(readFileSync(file, 'utf8'));
  let dirty = false;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].inFence) continue;
    let line = lines[i].text;
    const spans = codeRanges(line);
    checkSourcePaths(file, i + 1, line, spans);

    const inCode = (index) => inRanges(spans, index);

    const handle = (target, kind) => {
      if (!target) return target;
      if (hasScheme(target)) {
        // absolute URL, mailto:, tel:
        if (isWrongHost(target)) {
          wrongHost.push({ file: rel(file), line: i + 1, kind, target });
        }
        return target;
      }
      if (target.startsWith('#')) {
        // an anchor on the page itself
        checkAnchor(file, i + 1, kind, target, target.slice(1), file);
        return target;
      }
      if (hasPlaceholder(target)) return target; // placeholder in prose

      if (target.startsWith('/')) {
        const path = target.split('#')[0];
        if (!path) return target;
        // A link to a file (an image, a PDF) is not a page link: Hugo serves it
        // from the static tree, and there is no content page to resolve it to.
        if (hasFileExtension(path)) return target;
        const resolved = canonical(target);
        if (!resolved) {
          broken.push({ file: rel(file), line: i + 1, kind, target });
          return target;
        }
        const wanted = normalise(path);
        // A link that resolves through an alias still works, but the reader
        // lands on a redirect.  Point the link at the published URL instead.
        if (!published.has(wanted) && aliasMap.has(wanted)) {
          redirected.push({ file: rel(file), line: i + 1, kind, target, canonical: resolved.url });
        }
        checkAnchor(file, i + 1, kind, target, target.split('#')[1], resolved.file);
        return resolved.url;
      }

      // A relative link: resolve it, but leave it relative — the site has no
      // section slug, so the content path and the published URL agree.
      const path = target.split('#')[0];
      if (!path) return target;
      if (hasFileExtension(path)) return target;
      const resolved = canonicalRelative(target, file);
      if (!resolved) {
        broken.push({ file: rel(file), line: i + 1, kind, target });
        return target;
      }
      checkAnchor(file, i + 1, kind, target, target.split('#')[1], resolved.file);
      return target;
    };

    line = line.replace(MD_LINK, (match, target, title, offset) => {
      if (inCode(offset + match.indexOf(target))) return match;
      return '](' + handle(target, 'md') + (title ?? '') + ')';
    });
    line = line.replace(HTML_LINK, (match, target, offset) => {
      if (inCode(offset + match.indexOf(target))) return match;
      return 'href="' + handle(target, 'html') + '"';
    });
    // A reference-style link definition: `[label]: /docs/some/page/`.  Hugo
    // rewrites it like an inline Markdown link, so it is checked the same way.
    line = line.replace(REFERENCE_LINK, (match, indent, label, target, rest, offset) => {
      if (!isLinkLike(target)) return match;
      const at = offset + match.length - (rest ?? '').length - target.length;
      if (inCode(at)) return match;
      return indent + '[' + label + ']: ' + handle(target, 'ref') + (rest ?? '');
    });
    // A `relref` shortcode: Hugo resolves it at build time, so a target that
    // does not exist breaks the build rather than the link.
    for (const m of line.matchAll(RELREF)) {
      const target = m[1];
      const [ref, anchor] = target.split('#');
      const resolved = resolveRelref(ref, file);
      if (!resolved.file) {
        brokenRelrefs.push({
          file: rel(file),
          line: i + 1,
          target,
          ambiguous: resolved.ambiguous
        });
        continue;
      }
      checkAnchor(file, i + 1, 'relref', target, anchor, resolved.file);
    }
    if (line !== lines[i].text) dirty = true;
    lines[i].text = line;
  }
  if (FIX && dirty) {
    writeFileSync(file, lines.map((l) => l.text).join('\n'));
  }
}

// ------------------------------------------------------------ pin content claims

// A page may restate its line citations as claims: a front-matter `pins:`
// block list of rows `"path:line: expected substring"`, the path written
// from the repository root. The row is what makes a citation checkable —
// the cited line must still exist, be in range and carry the substring —
// so a line shift in the pinned file fails the checker and forces a re-pin
// instead of silently stranding the citation (#3328: every stale-pin issue
// to date is exactly that class). A row is validated ONLY here: the
// source-path scans skip the block's lines (pinsRowLines above).
const PIN_CLAIM_ROW = /^([A-Za-z0-9_./@+~%-]+):(\d+):\s*(.+)$/;
const pinClaims = [];
// Stale claims --fix may relocate, collected during the pass below and
// rewritten once the scan is done (one read/write per page).
const pinFixes = [];

for (const file of files) {
  const fm = pages.get(file).fm;
  const rows = Array.isArray(fm.pins) ? fm.pins : fm.pins ? [{ text: String(fm.pins), line: null }] : [];
  for (const { text: row, line } of rows) {
    const claim = { file: rel(file), line: line ?? null, path: row, reason: null };
    const m = PIN_CLAIM_ROW.exec(row);
    if (!m) {
      claim.reason = 'pin claims are a front-matter block list; each row must read "path:line: expected substring"';
      pinClaims.push(claim);
      continue;
    }
    const raw = m[1];
    const lineNo = Number(m[2]);
    const expected = m[3];
    claim.path = `${raw}:${lineNo}`;
    // The same attribution rule the prose scans apply — the path's first
    // segment must be an entry of the repository root — but a claim row
    // FAILS where prose is left alone: the block is the row's one validator,
    // `join(REPO_ROOT, raw)` would collapse `../` onto a file the repository
    // does not carry, and a `.env` row would read a file only a local
    // checkout has, red in CI and green on a laptop (#3412 review).
    const rawSegments = raw.split('/');
    // The first-segment gate misses a mid-path escape: join(REPO_ROOT, raw)
    // collapses `docs/../../secret.txt` onto a file outside the tree. No
    // legitimate claim row needs `..` — literal or percent-encoded — so any
    // such interior segment fails the row (#3412 fix review, #3421).
    if (escapesRepoRoot(rawSegments)) {
      claim.reason = 'the pin path escapes the repository root';
      pinClaims.push(claim);
      continue;
    }
    // Single-dot segments (`.` / `%2e`, any case) drop before attribution and
    // join (#3422), so a leading `%2e` cannot slip past `namesRootEntry` and
    // resolve against the repository root as `.`.
    const resolvedSegments = resolveSegments(raw);
    if (!namesRootEntry(resolvedSegments)) {
      claim.reason = "the pin path's first segment is not an entry of the repository root";
      pinClaims.push(claim);
      continue;
    }
    // Existence and range are the source-path scan's ladder — delegate to it
    // so the two can never disagree — and add only the content check.
    const full = join(REPO_ROOT, ...resolvedSegments);
    checkSourcePath(
      (_path, reason) => {
        claim.reason = reason;
      },
      raw,
      full,
      `:${lineNo}`
    );
    if (!claim.reason && !fileLines(full)[lineNo - 1].includes(expected))
      claim.reason = `line ${lineNo} does not contain ${JSON.stringify(expected)} — the pin needs re-checking`;
    // --fix relocation (#3412): a stale claim whose expected substring still
    // appears exactly once in the target is mechanically repairable — the
    // row's line number is rewritten after the scan.  Ambiguous or missing
    // content stays failing: the fix must never guess, and a claim whose
    // target is missing or a directory has nothing to search.  A relocated
    // claim is not consumed silently — what was rewritten is reported in its
    // own section, and a re-run of the checker verifies the row clean.
    // Exactly-once is the issue's ambiguity bar, not proof of provenance:
    // a cited line that was deleted while the substring survives once
    // elsewhere (a comment, a changelog row) relocates there.  Every
    // relocation is a working-tree edit — the row moves in the committer's
    // diff and the report names old and new line — and a stricter bar is the
    // operator's call (#3412 review).
    if (claim.reason && FIX && line !== null && sourceStat(full)?.isFile()) {
      const lines = fileLines(full);
      const hits = [];
      for (let i = 0; i < lines.length; i += 1) {
        if (lines[i].includes(expected)) hits.push(i + 1);
        // The verdict needs only "a second hit exists" — past that the claim
        // is ambiguous and no further line can change it.
        if (hits.length === 2) break;
      }
      // hits[0] === lineNo cannot fire here (the cited line failed the
      // content or the range check), so the second clause is an invariant,
      // not a case.
      if (hits.length === 1 && hits[0] !== lineNo) {
        pinFixes.push({ file, rowLine: line, to: `${raw}:${hits[0]}`, claim });
        continue;
      }
    }
    if (claim.reason) pinClaims.push(claim);
  }
}

// Apply the relocations the scan collected: one read/write per page, the row
// found by its line number (the link rewrite above never changes a page's
// line count), the `path:line:` prefix located as a plain string — a row may
// be quoted (single or double), and only the line number changes.
const pinRelocated = [];
const fixesByPage = new Map();
for (const fix of pinFixes) {
  if (!fixesByPage.has(fix.file)) fixesByPage.set(fix.file, []);
  fixesByPage.get(fix.file).push(fix);
}
for (const [file, fixes] of fixesByPage) {
  const lines = fileLines(file);
  let applied = 0;
  for (const fix of fixes) {
    const text = lines[fix.rowLine - 1];
    const needle = fix.claim.path + ':';
    const at = typeof text === 'string' ? text.indexOf(needle) : -1;
    if (at === -1) {
      // The row is not the shape the scan read (the page changed under the
      // run): the claim stays failing, it is never dropped.
      pinClaims.push(fix.claim);
      continue;
    }
    lines[fix.rowLine - 1] = text.slice(0, at) + fix.to + ':' + text.slice(at + needle.length);
    pinRelocated.push(fix);
    applied += 1;
  }
  if (applied) writeFileSync(file, lines.join('\n'));
}

// ---------------------------------------------------------------------- report

const problems =
  broken.length +
  brokenAnchors.length +
  brokenRelrefs.length +
  redirected.length +
  slugViolations.length +
  wrongHost.length +
  configViolations.length +
  sourcePathProblems.length +
  anchorMismatches.length +
  pinRelocated.length +
  pinClaims.length;

if (problems === 0) {
  console.log(`check-links: OK — ${published.size} pages, ${aliasMap.size} aliases, no broken internal links.`);
  process.exit(0);
}

if (configViolations.length) {
  console.error(`check-links: ${configViolations.length} site configuration(s) the checker cannot model:\n`);
  for (const v of configViolations) {
    console.error(`  ${v} — the checker assumes one language, the content path as URL, and github anchor ids`);
  }
  console.error('');
}

if (slugViolations.length) {
  console.error(
    `check-links: ${slugViolations.length} section(s) declare a slug — the published URL family would depend on the Hugo version:\n`
  );
  for (const s of slugViolations) {
    console.error(`  ${s.file}: slug: ${s.slug} — drop it and declare the old URL as an alias instead`);
  }
  console.error('');
}

if (wrongHost.length) {
  console.error(`check-links: ${wrongHost.length} link(s) point at the project on the wrong GitLab host:\n`);
  for (const w of wrongHost) {
    console.error(`  ${w.file}:${w.line}  [${w.kind}]  ${w.target}  ->  use https://gitlab.com/${PROJECT_WEB_PATH}`);
  }
  console.error('');
}

if (redirected.length) {
  console.error(`check-links: ${redirected.length} link(s) point at a redirect instead of the published URL:\n`);
  for (const r of redirected) {
    console.error(`  ${r.file}:${r.line}  [${r.kind}]  ${r.target}  ->  ${r.canonical}`);
  }
  console.error('');
}

if (brokenRelrefs.length) {
  console.error(`check-links: ${brokenRelrefs.length} relref shortcode(s) point at a page that does not exist:\n`);
  for (const r of brokenRelrefs) {
    const reason = r.ambiguous ? ' (ambiguous: several pages carry that name)' : '';
    console.error(`  ${r.file}:${r.line}  [relref]  ${r.target}${reason}`);
  }
  console.error('');
}

if (brokenAnchors.length) {
  console.error(`check-links: ${brokenAnchors.length} link(s) point at an anchor that does not exist:\n`);
  for (const b of brokenAnchors) {
    console.error(`  ${b.file}:${b.line}  [${b.kind}]  ${b.target}  ->  no heading #${b.anchor} in ${b.page}`);
  }
  console.error('');
}

if (broken.length) {
  console.error(`check-links: ${broken.length} broken internal link(s):\n`);
  for (const b of broken) {
    console.error(`  ${b.file}:${b.line}  [${b.kind}]  ${b.target}`);
  }
  console.error('');
}

if (sourcePathProblems.length) {
  console.error(
    `check-links: ${sourcePathProblems.length} source path(s) do not resolve against the repository tree:\n`
  );
  for (const s of sourcePathProblems) {
    console.error(`  ${s.file}:${s.line}  ${s.path} — ${s.reason}`);
  }
  console.error('');
}

if (anchorMismatches.length) {
  console.error(`check-links: ${anchorMismatches.length} prose blob anchor(s) disagree with their link label:\n`);
  for (const a of anchorMismatches) {
    console.error(`  ${a.file}:${a.line}  [${a.label}] — ${a.reason}`);
  }
  console.error('');
}

if (pinRelocated.length) {
  console.error(`check-links: ${pinRelocated.length} stale pin claim(s) relocated (--fix):\n`);
  for (const f of pinRelocated) {
    console.error(`  ${rel(f.file)}:${f.rowLine}  ${f.claim.path} -> ${f.to}`);
  }
  console.error('');
}

if (pinClaims.length) {
  console.error(`check-links: ${pinClaims.length} pin content claim(s) failed:\n`);
  for (const p of pinClaims) {
    const at = p.line === null ? p.file : `${p.file}:${p.line}`;
    console.error(`  ${at}  ${p.path} — ${p.reason}`);
  }
  console.error('');
}

process.exit(1);
