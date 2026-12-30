// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// W4.1 (#3288, ADR okf-046 D1): the ONE §6 path-resolution helper.
//
// SPEC v0.3 §6: a link target or path-field value with a URI scheme is an
// absolute URL (external — a consumer MUST NOT read it from the local file
// system); a value starting with `/` resolves from the bundle root; anything
// else resolves from the directory of the file that contains it. §6.1: the
// target is read WITHOUT its `#fragment`, and values are URI references, so
// percent-escapes decode before matching. §12.1: when the bundle declares
// okf_version 0.2-or-earlier (or none), a relative value that misses its
// containing dir MAY retry from the bundle root — the retry is a CANDIDATE
// the caller tries second, never a verdict: this helper has no bundle
// inventory, so it returns candidates in resolution order and the caller
// picks the first one that exists.
//
// Pure domain: no imports, no I/O, no clock. The basename fallback for
// already-stored content (ADR D6: every existing repository keeps resolving
// unchanged) stays the CALLER's last step — not this module's business.

const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

/**
 * Strip the `#fragment` from a URI reference (§6.1: a link refers to a
 * concept when its target, without a fragment, resolves to a concept file).
 */
function stripFragment(target) {
  const hash = target.indexOf('#');
  return hash === -1 ? target : target.slice(0, hash);
}

/**
 * Decode percent-escapes best-effort (§6 Identifiers: values are URI
 * references). A malformed escape (`100%-off.md`) survives verbatim —
 * broken references are tolerated, never fatal (§6.1).
 */
function decodeReference(target) {
  try {
    return decodeURIComponent(target);
  } catch {
    return target;
  }
}

/**
 * Classify a raw path/link value per §6 resolution rules 1-3 and produce
 * the matchable target (fragment stripped, escapes decoded).
 *
 * @param {unknown} value the raw frontmatter/link value
 * @returns {{kind: 'external', target: string} | {kind: 'in-bundle', target: string} | {kind: 'invalid', target: null}}
 *   external = absolute URL, never read from the file system;
 *   in-bundle = root-joined or containing-dir-joined (the caller knows which
 *   by the leading `/`);
 *   invalid = not a string, or empty — callers skip silently.
 */
function classifyPathValue(value) {
  if (typeof value !== 'string' || value.length === 0) return { kind: 'invalid', target: null };
  // A protocol-relative URL (`//host/x.md`) carries an inherited scheme per
  // RFC 3986 — external, never a bundle path.
  if (value.startsWith('//')) return { kind: 'external', target: value };
  // A URI scheme per RFC 3986 — but a Windows drive-ish prefix (`C:\`, `c:/`)
  // is a PATH shape, not a URL. A single-letter "scheme" is a drive letter in
  // practice (real schemes are words: https, mailto, ftp); calling it external
  // would assert "never read from the local file system" about exactly the
  // value that IS a local path.
  const scheme = value.match(SCHEME_RE);
  if (scheme && scheme[0].length > 2) return { kind: 'external', target: value };
  const stripped = stripFragment(value);
  const target = decodeReference(stripped);
  // A fragment-only reference (`#intro`) names no path at all — resolving it
  // would join the containing DIRECTORY as a candidate.
  if (target.length === 0) return { kind: 'invalid', target: null };
  return {
    kind: 'in-bundle',
    target,
    // The fragment-stripped, UNdecoded form: an inventory entry can be a
    // literal percent-named file (`Report%201.md`), so the caller matches
    // candidates against BOTH spellings (decoded first — §6 says the value
    // IS a URI reference — and the raw form second).
    rawTarget: stripped
  };
}

/**
 * The §12.1 gate: the bundle-root retry applies when the bundle declares
 * okf_version 0.2 or earlier, or declares no version. A garbage declared
 * version is UNKNOWN — best-effort consumption (§12: SHOULD NOT refuse),
 * but the fallback is version-specific, so an unknown version does not
 * earn it. Compared as a version (<major>.<minor>), never as a string:
 * '0.10' > '0.2' numerically while '0.10' < '0.2' lexically.
 *
 * @param {string|number|null|undefined} declaredVersion
 * @returns {boolean}
 */
function versionAllowsRootRetry(declaredVersion) {
  if (declaredVersion === null || declaredVersion === undefined || declaredVersion === '') return true;
  const raw = String(declaredVersion).trim();
  // An optional third segment (`0.2.1` — a patch of the v0.2 line) is still
  // "0.2-or-earlier" for §12.1; compare major.minor and ignore the patch.
  const m = raw.match(/^(\d+)\.(\d+)(?:\.\d+)?$/);
  if (!m) return false;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  return major === 0 && minor <= 2;
}

/**
 * Normalize a POSIX-ish relative path: resolve `./` and `../` segments
 * against the bundle root, never climbing above it (an escape above the
 * root is outside the bundle — the climb clamps at the root).
 */
function normalizeBundlePath(p) {
  const out = [];
  // Separator symmetry: a Windows-shaped segment ('sub\\deep') normalizes to
  // forward slashes before the split, so a raw stored path works as a dir.
  const s = String(p).replace(/\\/g, '/');
  for (const seg of s.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      out.pop(); // clamp: pop from the root is a no-op
      continue;
    }
    out.push(seg);
  }
  return out;
}

/**
 * Resolve a path-field value (§6.2: `resource`, `sources[].resource`,
 * `computation`, `executor.resource`, `attester.resource`, `superseded_by`)
 * to ORDERED candidate bundle paths. The caller picks the first candidate
 * that exists in its bundle inventory; the basename fallback for
 * already-stored content remains the caller's LAST step (ADR okf-046 D1/D6).
 *
 * @param {unknown} value the raw path-field value
 * @param {object} [ctx]
 * @param {string} [ctx.containingDir=''] the containing concept's directory
 *   ('' for bundle-root files)
 * @param {string|number|null} [ctx.declaredVersion=null] the bundle's
 *   declared okf_version (drives the §12.1 root-retry candidate)
 * @returns {{kind: 'external'|'root'|'relative'|'invalid', candidates: string[]}}
 */
function resolvePathField(value, ctx = {}) {
  const { containingDir = '', declaredVersion = null } = ctx;
  const c = classifyPathValue(value);
  if (c.kind === 'invalid') return { kind: 'invalid', candidates: [] };
  if (c.kind === 'external') return { kind: 'external', candidates: [] };
  if (c.target.startsWith('/')) {
    const root = normalizeBundlePath(c.target).join('/');
    const rawRoot = normalizeBundlePath(c.rawTarget).join('/');
    const candidates = root !== rawRoot ? [root, rawRoot] : [root];
    return { kind: 'root', candidates };
  }
  // Join RAW target segments onto the dir, then normalize ONCE: pre-normalizing
  // the target alone would clamp its `..` against the bundle root and destroy
  // the climb out of the containing dir.
  const dirSegs = normalizeBundlePath(containingDir);
  const joinFrom = (t) => normalizeBundlePath([...dirSegs, ...t.split('/')].join('/')).join('/');
  const joined = joinFrom(c.target);
  const candidates = [joined];
  if (c.rawTarget !== c.target) candidates.push(joinFrom(c.rawTarget));
  if (versionAllowsRootRetry(declaredVersion)) {
    const spellings = c.rawTarget === c.target ? [c.target] : [c.target, c.rawTarget];
    for (const t of spellings) {
      const root = normalizeBundlePath(t).join('/');
      if (!candidates.includes(root)) candidates.push(root); // §12.1 root-retry, dir-join first
    }
  }
  return { kind: 'relative', candidates };
}

/**
 * The containing directory of a stored concept path (POSIX separators,
 * `./` prefixes normalized; '' for bundle-root files). This is the per-
 * concept `dir` the meta row carries from import (W4.1) — derived from the
 * already-stored `path`, no new intake surface.
 *
 * @param {string} p the stored path, e.g. 'sub/deep/b.md'
 * @returns {string} e.g. 'sub/deep' — '' at the bundle root
 */
function dirnamePosix(p) {
  // Derived from the ONE normalizer (same front-end, no drift): the segments
  // minus the last one. A trailing-slash or '..'-carrying input clamps like
  // every other path here — unreachable at the real call sites (stored
  // concept paths are .md-suffixed).
  const segs = normalizeBundlePath(p);
  segs.pop();
  return segs.join('/');
}

/**
 * Normalize a concept path / link target to a concept_id: POSIX separators,
 * strip leading `/` and `./`, strip the `.md` suffix (PRD glossary). MOVED
 * here from the parser (W5.3) — it is the path domain's identity rule and
 * `supersededByCandidates` composes it; the parser consumes it from here
 * (the reverse edge would be a cycle).
 *
 * @param {string} p
 * @returns {string|undefined}
 */
function conceptIdFromPath(p) {
  if (!p) return undefined;
  let s = String(p).replace(/\\/g, '/'); // force POSIX
  // strip leading slashes and ./ segments (loop to handle combinations like .//foo)
  let changed = true;
  while (changed) {
    changed = false;
    if (s.startsWith('/')) {
      s = s.replace(/^\/+/, '');
      changed = true;
    }
    if (s.startsWith('./')) {
      s = s.slice(2);
      changed = true;
    }
  }
  if (s.toLowerCase().endsWith('.md')) s = s.slice(0, -3);
  // Concept ids are BASENAMES (zip intake strips folder prefixes — 2026-08-30):
  // a link target like "concepts/service-directory.md" or "kenya-okf/index.md"
  // must resolve to "service-directory" / "index", or the author link points
  // at a concept id that does not exist (live-caught: the Kenya Government
  // Services index's links carried a concepts/ prefix and its graph edges
  // dead-ended). Folder structure in a link target is presentation.
  s = s.split('/').pop() || s;
  return s || undefined;
}

/**
 * W5.3 (SPEC §5.4/§6.2 via ADR okf-046, #3288): the `superseded_by` path
 * field's CANDIDATE concept ids, in §6 resolution order. PURE — the caller
 * picks the first id that EXISTS in its bundle inventory (flattened intake
 * keeps basename identity) and treats a miss as SUPERSEDED_UNRESOLVED.
 * One path only (§5.4); a non-string or empty value is invalid. External
 * values (a URI scheme) are kind 'external' — the field points OUTSIDE the
 * bundle, never a concept.
 *
 * @param {unknown} value the raw frontmatter value
 * @param {{containingDir?: string, declaredVersion?: string}} ctx
 * @returns {{kind: 'candidates'|'external'|'invalid', ids: string[]}}
 */
function supersededByCandidates(value, { containingDir = '', declaredVersion } = {}) {
  if (typeof value !== 'string' || !value) return { kind: 'invalid', ids: [] };
  const c = classifyPathValue(value);
  if (c.kind === 'external') return { kind: 'external', ids: [] };
  if (c.kind !== 'in-bundle') return { kind: 'invalid', ids: [] };
  const { candidates } = resolvePathField(value, { containingDir, declaredVersion });
  const ids = [];
  for (const cand of candidates) {
    const id = conceptIdFromPath(cand);
    if (id && !ids.includes(id)) ids.push(id);
  }
  return { kind: 'candidates', ids };
}

module.exports = {
  classifyPathValue,
  resolvePathField,
  versionAllowsRootRetry,
  dirnamePosix,
  normalizeBundlePath,
  conceptIdFromPath,
  supersededByCandidates
};
