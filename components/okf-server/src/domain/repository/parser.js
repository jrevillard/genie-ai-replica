// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// Carried VERBATIM from services/parser-service.js @ 67232c707
// (giant wave L20, #2711 — the hexagonal carry-over). The pure rule logic
// (ParseError + the five dep-free functions) stays MODULE-LEVEL — the shim
// re-exports the SAME objects. Everything the world owns injects at
// createOkfParser: the markdown-it instance (R1 — the package lives in
// src/adapters/markdown/), safeMatter (src/adapters/frontmatter),
// DateTime (luxon — the concept-meta precedent: injected, not imported),
// withSpan, logger, and recordOp (the MELT counter seam — the counter is
// composed ONCE per process shim-side; its try/catch no-op contract is
// the shim's to honor). parseConcept keeps its async signature — every
// consumer awaits it.
//
// OKF concept parser — a PURE, stateless transform. NO database I/O, NO
// HTTP route. The caller (Story 2.5 ingest / 2.4 conformance / 4.1 CRUD)
// persists the result to okf_concepts_meta; the physical _LINKS_TO edge
// write is also the caller's job.
//
// parseConcept(markdown, ctx) → { concept_id, frontmatter, body, links, families }
// Implements OKF v0.2 families (ADR-okf-017) + legacy fallbacks, trust_tier
// derivation, and structural link extraction (FR-6, FR-7). Broken links tolerated.
// MELT-instrumented (withSpan + shared logger + okf_parse_operations_total counter).
'use strict';

const { parseTimestamp } = require('../timestamps');
const { classifyPathValue, resolvePathField, versionAllowsRootRetry, dirnamePosix } = require('./path-resolution');

class ParseError extends Error {
  constructor(code, message, status) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

/**
 * Derive trust_tier from the `verified` list (ADR-okf-017 §3 + ADR okf-046
 * W2.1, SPEC v0.3 §5.3 — the CURRENCY rule, #3288).
 *   unverified          — no CURRENT event
 *   machine-confirmed   — current events, none `human:`
 *   human-reviewed      — some current event's `by` starts with `human:`
 * An event is CURRENT only when BOTH `by` and `at` are present and `at`
 * parses to an instant (the ONE shared parser: offset-less and unparseable
 * forms are never current) that is >= `generated.at` — same-instant counts.
 * `generated` absent (or its `at` unparseable) means every present event is
 * current — the spec's own wording, recorded deliberately: trust_tier is
 * advisory display with zero enforcement consumers and the author controls
 * both comparison sides, so strictness here adds no security, only a
 * silent demotion of legacy bundles. There is NO now-relative bound in the
 * spec (a future-dated event stays current; recorded). Compared as
 * instantMs, never as strings. Tier can only go DOWN versus v0.2 behavior
 * (stale/junk events stop counting) — D4: derive-time only, no recalc job.
 * TWO recorded adjudications (review round, #3288), both amended by W5.2:
 * - QUOTING ASYMMETRY, deliberate — RETIRED by the W5.2 engine: under the
 *   YAML 1.2 core front-matter engine (SPEC §4) NO timestamp coerces to a
 *   Date anymore; quoted and unquoted offset-less forms both stay strings
 *   and both are never current (the W2.3 rule, now uniform). The strict
 *   form the D6 invariant once forbade is what §5 itself declares: an
 *   offset-less date-time is INVALID in v0.3, and treating it as
 *   never-current is the spec's own consumer rule. Legacy rows keep their
 *   stored tiers (D4: derive-time only — no value moves until its concept
 *   is next written), and the W5.2 corpus audit names every offset-less
 *   value a re-import would demote BEFORE the operator re-imports.
 * - A DATE-ONLY at anchors at 00:00 UTC (SPEC §5), so a same-day
 *   verification loses to a later-same-day generated.at. Spec anchoring,
 *   recorded — not worth a date-component comparison on an advisory field.
 * Defensive: a bare-object `verified` is normalized to an array; Date
 * instances (the pre-W5.2 artifacts, still sitting in stored rows) parse.
 */
function deriveTrustTier(verified, generated) {
  const list = Array.isArray(verified) ? verified : verified ? [verified] : [];
  if (list.length === 0) return 'unverified';
  // parseTimestamp answers ok:false for absent/unparseable/non-string values
  // itself — no caller-side null-guards (the shared parser's own contract).
  const gp = generated ? parseTimestamp(generated.at) : { ok: false };
  const generatedInstant = gp.ok ? gp.instantMs : null;
  const current = list.filter((entry) => {
    if (!entry || typeof entry.by !== 'string' || !entry.by) return false;
    const ep = parseTimestamp(entry.at);
    return ep.ok && (generatedInstant === null || ep.instantMs >= generatedInstant);
  });
  if (current.length === 0) return 'unverified';
  const anyHuman = current.some((entry) => entry.by.startsWith('human:'));
  return anyHuman ? 'human-reviewed' : 'machine-confirmed';
}

/**
 * Normalize a concept path / link target to a concept_id: POSIX separators,
 * strip leading `/` and `./`, strip the `.md` suffix (PRD glossary).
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
 * Legacy fallback (ADR-okf-017 §2): parse a body `# Citations` list into the
 * `sources` provenance family. Each list item → { resource: <text> }.
 */
function extractCitationsFromBody(body) {
  const lines = String(body || '').split('\n');
  let inCitations = false;
  const sources = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^#\s+citations\s*$/i.test(trimmed)) {
      inCitations = true;
      continue;
    }
    if (!inCitations) continue;
    if (/^#+\s+/.test(trimmed)) break; // next heading ends the section
    const m = trimmed.match(/^[-*+]\s+(.+)$/);
    if (m) sources.push({ resource: m[1].trim() });
  }
  return sources;
}

/**
 * Wiki-style body links (David's link-resolution spec, 2026-09-05):
 * `[[entities/google_services.md|Google Inc.]]` → { to_concept_id, label }.
 * Used BOTH for body text and for frontmatter relation strings.
 * W4.1: the fragment form resolves too (`[[other.md#intro]]` → `other`) and
 * the §6 gate applies — an absolute URL in a wiki-link mints NO edge.
 */
function extractWikiLinks(text) {
  const out = [];
  const re = /\[\[([^\]|]+?\.md(?:#[^\]|]*)?)(?:\|([^\]]*))?\]\]/g;
  let m;
  while ((m = re.exec(String(text || ''))) !== null) {
    const cid = conceptIdFromReference(m[1]);
    if (cid) out.push({ to_concept_id: cid, label: (m[2] || '').trim() });
  }
  return out;
}

/**
 * W4.1 (§6): the ONE reference→concept-id gate, consumed by all THREE link
 * sources (body hyperlinks, frontmatter links[], wiki-links/relations) so
 * the §6 rules cannot drift per source. External values (absolute URLs,
 * protocol-relative) mint no edge; in-bundle targets resolve from their RAW
 * fragment-stripped form — links deliberately do NOT percent-decode: a
 * stored id is verbatim data (D6), and a legacy bundle whose file is
 * literally named `Report%201.md` must keep its resolving edge on re-parse.
 * The decode belongs to the path-FIELD candidates (resolvePathField).
 */
function conceptIdFromReference(value) {
  const c = classifyPathValue(value);
  if (c.kind !== 'in-bundle' || !c.rawTarget.toLowerCase().endsWith('.md')) return null;
  return conceptIdFromPath(c.rawTarget) || null;
}

function createOkfParser({ md, safeMatter, DateTime, withSpan, logger, recordOp }) {
  /**
   * The ONE three-source link composition (David's spec, 2026-09-05): the
   * author graph composes from body .md hyperlinks (FR-7), wiki-style
   * [[target.md|label]] links, and the frontmatter's OWN links[] + relations
   * entries — all self-filtered. parseConcept calls this with the parsed
   * frontmatter; the concept SPLIT calls it per part (#1856) so each part's
   * outgoing links derive from the part's OWN body plus the carried
   * frontmatter — the inherited-links spurious-edge bug stays impossible.
   * Broken/malformed links are tolerated (FR-7): malformed entries are
   * skipped, never fatal.
   * @param {string} body the markdown body
   * @param {object|null} frontmatter the raw frontmatter (links[] + relations)
   * @param {string} ownId this concept's own id — links to it are dropped
   * @returns {Array<{to_concept_id: string, label: string}>}
   */
  function extractConceptLinks(body, frontmatter, ownId) {
    const links = extractLinks(body, ownId);
    // frontmatter links[] — shapes tolerated: {target: './x.md', label?} |
    // {to_concept_id} | './x.md'. A target ending .md resolves via
    // conceptIdFromPath (folder prefixes are presentation).
    const fmLinks = Array.isArray(frontmatter && frontmatter.links) ? frontmatter.links : [];
    for (const fl of fmLinks) {
      if (!fl) continue;
      const target = typeof fl === 'string' ? fl : fl.target || (fl.to_concept_id ? fl.to_concept_id + '.md' : null);
      if (typeof target !== 'string') continue;
      // W4.1 (§6): the ONE gate — see conceptIdFromReference (raw ids, D6).
      const cid = conceptIdFromReference(target);
      if (cid && cid !== ownId)
        links.push({ to_concept_id: cid, label: (typeof fl === 'object' && (fl.label || fl.anchor)) || '' });
    }
    // frontmatter relations — { relation_type: ['[[x.md|label]]', ...] }.
    const rel = frontmatter && frontmatter.relations;
    if (rel && typeof rel === 'object') {
      for (const [relation, value] of Object.entries(rel)) {
        const entries = Array.isArray(value) ? value : [value];
        for (const entry of entries) {
          if (typeof entry !== 'string') continue;
          for (const wl of extractWikiLinks(entry)) {
            if (wl.to_concept_id && wl.to_concept_id !== ownId) {
              links.push({ to_concept_id: wl.to_concept_id, label: wl.label || relation });
            }
          }
        }
      }
    }
    return links;
  }

  /**
   * Extract structural concept→concept links from the markdown body (FR-7).
   * Walks markdown-it `link_open` tokens ONLY (image tokens excluded). For each
   * link whose target ends in `.md`, emits { to_concept_id, label }. Broken
   * targets are emitted as-is (no existence check — the parser has no DB).
   * SELF-REFERENCES ARE DROPPED (David's link-resolution spec, 2026-09-05:
   * 444/999 wikipedia concepts carried useless self-loops — wiki pages link to
   * themselves constantly). Wiki-style [[target.md|label]] links are parsed
   * with the same contract. Emits one edge per occurrence (no dedup —
   * conformance counts per-occurrence).
   * @param {string} body
   * @param {string} [ownId] this concept's own id — links to it are dropped
   */
  function extractLinks(body, ownId) {
    const links = [];
    const collectLabel = (toks, i) => {
      let label = '';
      for (; i < toks.length; i += 1) {
        const t = toks[i];
        if (t.type === 'link_close') return label;
        if (t.type === 'text' || t.type === 'code_inline') label += t.content;
        if (t.children && t.children.length) label += collectLabel(t.children, 0);
      }
      return label;
    };
    const getHref = (token) => {
      if (!token.attrs) return null;
      const found = token.attrs.find((a) => a[0] === 'href');
      return found ? found[1] : null;
    };
    const push = (toConceptId, label) => {
      if (toConceptId && toConceptId !== ownId) links.push({ to_concept_id: toConceptId, label });
    };
    const walk = (toks) => {
      for (let i = 0; i < toks.length; i += 1) {
        const t = toks[i];
        if (t.type === 'link_open') {
          const href = getHref(t);
          // W4.1 (§6): the ONE gate — see conceptIdFromReference. The cheap
          // `.md` prefilter runs FIRST (most real hrefs are anchors and
          // external pages; a qualifying target must contain .md before any
          // fragment), so classify never runs on a value it would discard.
          if (href && href.toLowerCase().includes('.md')) {
            const cid = conceptIdFromReference(href);
            if (cid && cid !== ownId) push(cid, collectLabel(toks, i + 1));
          }
        }
        if (t.children && t.children.length) walk(t.children);
      }
    };
    walk(md.parse(String(body || ''), {}));
    for (const wl of extractWikiLinks(body)) push(wl.to_concept_id, wl.label);
    return links;
  }

  // js-yaml coerces ISO timestamps to Date objects; normalize them back to the
  // spec'd string forms (ISO-8601 for generated/verified, YYYY-MM-DD for stale_after).
  const toIso = (v) => (v instanceof Date ? DateTime.fromJSDate(v).toUTC().toISO() : v);
  const toDateOnly = (v) => (v instanceof Date ? DateTime.fromJSDate(v).toUTC().toISODate() : v);

  // ADR okf-046 W2.3 (#3276): the ONE timestamp parser (SPEC v0.3 §5).
  // stale_after keeps the authorial string VERBATIM when it is a valid
  // form (date-only OR date-time-with-offset) and gains stale_after_instant
  // (ms, date-only = start of day UTC). The invalid forms (offset-less
  // date-time, unparseable) keep the verbatim value but carry a NULL
  // instant — downstream rules treat a null instant as never fresh.
  // Backward compat: Date instances still normalize to date-only (the
  // js-yaml 1.1 coercion artifact), strings pass through as before.
  const staleAfterOf = (v) => {
    if (v == null) return { stale_after: null, stale_after_instant: null };
    const value = v instanceof Date ? toDateOnly(v) : v;
    const p = parseTimestamp(value);
    return { stale_after: value, stale_after_instant: p.ok ? p.instantMs : null };
  };

  /**
   * Normalize frontmatter into the v0.2 families with legacy fallbacks.
   * Preserves the FULL frontmatter object (unknown keys kept — ADR-okf-017 §6/§7).
   */
  function normalizeFrontmatter(frontmatter, body) {
    const fm = frontmatter || {};

    // generated — v0.2 {by, at}; legacy fallback: frontmatter `timestamp` → generated.at
    let generated = fm.generated;
    if (generated && generated.at !== undefined) {
      generated = { ...generated, at: toIso(generated.at) };
    }
    if (!generated && fm.timestamp !== undefined) {
      generated = { at: toIso(fm.timestamp) };
    }

    // verified — normalize to array; normalize .at dates
    let verified = fm.verified;
    if (verified === null) verified = undefined; // null = explicit "no verifications" → unverified
    if (verified !== undefined && !Array.isArray(verified)) verified = [verified];
    if (Array.isArray(verified)) {
      verified = verified.map((e) => (e && e.at !== undefined ? { ...e, at: toIso(e.at) } : e));
    }

    // sources — v0.2 array; legacy fallback: body `# Citations` list
    let sources = fm.sources;
    if (sources === undefined) {
      const cited = extractCitationsFromBody(body);
      if (cited.length) sources = cited;
    }
    if (sources !== undefined && !Array.isArray(sources)) sources = [sources];

    const stale = staleAfterOf(fm.stale_after);

    return {
      generated,
      verified,
      status: fm.status,
      ...stale,
      sources,
      trust_tier: deriveTrustTier(verified, generated)
    };
  }

  /**
   * Parse one OKF concept markdown file into metadata + body + links.
   * @param {string} markdown - raw concept .md content (frontmatter + body)
   * @param {object} ctx - { repo_id, path, bundle_version }
   * @returns {Promise<object>} parsed concept: { concept_id, repo_id, path,
   *   bundle_version, frontmatter, body, generated, verified, trust_tier, status,
   *   stale_after, stale_after_instant, sources, links }
   */
  async function parseConcept(markdown, ctx = {}) {
    return withSpan('okf.parse.concept', async (span) => {
      span.setAttribute('okf.operation', 'parse');
      if (ctx.repo_id) span.setAttribute('okf.repo_id', ctx.repo_id);
      logger.info('Parsing OKF concept', { repo_id: ctx.repo_id, path: ctx.path });

      let parsed;
      try {
        parsed = safeMatter(String(markdown || ''));
      } catch (err) {
        recordOp('error');
        logger.error('OKF parse failed (malformed frontmatter)', { path: ctx.path, error: err.message });
        throw new ParseError('PARSE_ERROR', `Malformed frontmatter: ${err.message}`, 400);
      }

      const body = parsed.content;
      const families = normalizeFrontmatter(parsed.data, body);
      const concept_id = conceptIdFromPath(ctx.path);
      if (concept_id) span.setAttribute('okf.concept_id', concept_id);

      // LINK RESOLUTION (David's spec, 2026-09-05): the ONE three-source
      // composition (body .md hyperlinks + wiki links + frontmatter links[] and
      // relations), shared verbatim with the split's per-part re-derivation
      // (#1856 — one mechanism, the split cannot drift from the import).
      let links = [];
      try {
        links = extractConceptLinks(body, parsed.data, concept_id);
      } catch (err) {
        // Broken/malformed links are tolerated (FR-7); never fatal.
        logger.warn('OKF link extraction failed (non-fatal)', { path: ctx.path, error: err.message });
      }
      span.setAttribute('okf.link_count', links.length);

      recordOp('success');
      logger.info('OKF concept parsed', {
        repo_id: ctx.repo_id,
        concept_id,
        trust_tier: families.trust_tier,
        links: links.length
      });

      return {
        concept_id,
        repo_id: ctx.repo_id,
        path: ctx.path,
        bundle_version: ctx.bundle_version,
        frontmatter: parsed.data,
        body,
        generated: families.generated,
        verified: families.verified,
        trust_tier: families.trust_tier,
        status: families.status,
        stale_after: families.stale_after,
        stale_after_instant: families.stale_after_instant,
        sources: families.sources,
        links
      };
    });
  }
  return { parseConcept, extractConceptLinks, extractLinks, normalizeFrontmatter };
}

module.exports = {
  createOkfParser,
  ParseError,
  deriveTrustTier,
  conceptIdFromPath,
  extractCitationsFromBody,
  extractWikiLinks,
  // W4.1 (§6): the path-resolution helper surface rides the parser module so
  // the composition shim re-exports one authority (the domain module stays
  // the owner; these are the same objects).
  resolvePathField,
  classifyPathValue,
  versionAllowsRootRetry,
  dirnamePosix
};
