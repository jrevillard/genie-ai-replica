// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
/**
 * services/validation-service.js
 *
 * Step-7 VALIDATION REPORT (David, 2026-10-02 — issues #1030 + #1036): the
 * wizard's Validate step must LIST every issue with concept, severity and the
 * remedy process — never a percentage. One service composes the unified issue
 * list from four check families:
 *
 *   conformance   — the per-concept frontmatter issues conformance-service
 *                   already persists on the meta row (MISSING_TYPE,
 *                   BAD_ACTOR_PREFIX, ...), mapped to severity + remedy.
 *   orphan        — zero links out AND zero links in on the AUTHOR graph
 *                   (okf_concepts_meta.links[] — the markdown-link projection,
 *                   the same graph the editor renders). A real-content orphan
 *                   is unreachable by graph retrieval; the remedy is link
 *                   suggestions (llm-curation.proposeLinks) or manual edits.
 *   near_duplicate— near-identical bodies (same-length window + shingle
 *                   Jaccard ≥ 0.9). Near-copies dilute retrieval; remedy is
 *                   keep-one-delete-the-rest.
 *   citation      — pages carrying frontmatter citations (sources[]) that are
 *                   not yet linked to the repo's Sources hub page. David's
 *                   rule: wherever a document is cited it must be LINKED, so
 *                   the citation rides into the OKF repo and the ArangoDB
 *                   graph at ingest. The hub does not need to exist in the
 *                   bundle — wireCitationHub generates it from the union of
 *                   the citing pages' own metadata.
 *
 * All checks are read-only; the only mutations live in wireCitationHub
 * (hub creation through the SAME import pipeline — born right) and the
 * frontmatter links[] appends (patchConceptFields — the channel that
 * survives every body save and feeds both projections).
 *
 * Leaf wave L11 (#2711): the whole ladder — the four check families, the
 * cap-guarded near-dup scan, the citation-hub wiring — leaves services/
 * as a pure domain factory. The three giant services (repository, ingest,
 * concept-meta), the DB connection, the logger and withSpan inject at
 * first touch (#2901 — the domain reads nothing of the world itself);
 * the pure helpers below stay module-level.
 */
'use strict';

const { ELIGIBLE_ROW } = require('../eligible-row');


const norm = (id) => String(id || '').replace(/^concepts\//, '');

/** Blocker codes (conformance-service vocabulary) — everything else warns. */
const BLOCKER_CODES = new Set(['MISSING_TYPE', 'BAD_ACTOR_PREFIX']);

const REMEDIES = {
  conformance: 'Run Autocorrect (Step 8) — it fixes frontmatter issues automatically — or edit the page in the editor.',
  orphan: 'Accept link suggestions for this page, or add links to related pages in the editor.',
  near_duplicate: 'Keep one copy and delete the others, or rewrite them so each carries distinct content.',
  citation:
    'Create (or link to) the Sources page so every citing page links to it — the links then reach the graph at ingest.'
};

/** Pure orphan computation over meta rows. Returns the set of orphan ids. */
function findOrphans(rows) {
  const out = new Map();
  const inc = new Map();
  for (const r of rows) {
    const id = norm(r.concept_id);
    let deg = 0;
    for (const l of Array.isArray(r.links) ? r.links : []) {
      const t = norm(l && l.to_concept_id);
      if (!t || t === id) continue;
      deg += 1;
      inc.set(t, (inc.get(t) || 0) + 1);
    }
    out.set(id, deg);
  }
  return rows.map((r) => norm(r.concept_id)).filter((id) => (out.get(id) || 0) === 0 && !inc.has(id));
}

/** Char 8-gram shingles of normalized text — cheap near-dup fingerprint. */
function shingles(text) {
  const s = String(text || '')
    .toLowerCase()
    .replace(/\s+/g, ' ');
  const set = new Set();
  for (let i = 0; i + 8 <= s.length; i += 1) set.add(s.slice(i, i + 8));
  return set;
}

function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  const [small, big] = a.size <= b.size ? [a, b] : [b, a];
  let inter = 0;
  for (const v of small) if (big.has(v)) inter += 1;
  return inter / (a.size + b.size - inter);
}

const DUP_MIN_BODY = 400; // too short to judge similarity meaningfully
const DUP_SIM = 0.85; // measured (David, 2026-10-02): the NCD template sets sit at 0.896 — 0.9 missed them
const DUP_MAX_COMPARISONS = 20000; // runaway guard for pathological repos

// #2203 - the scan breathes on a time budget: the event loop never waits
// longer than DUP_YIELD_MS plus one row's work (construction) or one
// DUP_YIELD_CHECK-sized batch of comparisons. Monotonic clock: the wall
// clock can step backwards (NTP) or stand still (a frozen host).
const DUP_YIELD_MS = 25;
const DUP_YIELD_CHECK = 50;
const breatheYield = () => new Promise((resolve) => setImmediate(resolve));

/** The length window of one candidate pair - the ONE definition the scan
 * breaks on and the pair counter counts with (they must never disagree). */
const outsideWindow = (lenI, lenJ) => lenJ - lenI > Math.max(lenI, lenJ) * 0.05;

/** How many pairs the scan WOULD compare, in O(n) (two-pointer walk over the
 * length-sorted candidates): the cap report's skipped-pair count without
 * walking the pairs the cap skipped. */
function countWindowPairs(cand) {
  let total = 0;
  let end = 0;
  for (let i = 0; i < cand.length; i += 1) {
    if (end < i + 1) end = i + 1;
    while (end < cand.length && !outsideWindow(cand[i].len, cand[end].len)) end += 1;
    total += end - i - 1;
  }
  return total;
}

function createValidation({ repositoryService, ingestService, conceptMeta, getDb, logger, withSpan }) {
  /**
   * #2232 — the SAME scan, reporting its stats: whether the comparison cap
   * was hit (a silent partial result is the failure this exists to prevent)
   * and how many comparisons ran. The legacy findNearDuplicateGroups keeps
   * its exact shape and delegates here.
   */
  async function findNearDuplicateGroupsDetailed(rows, { cap = DUP_MAX_COMPARISONS } = {}) {
    const cand = [];
    // ONE budget for the whole scan: the clock guard below yields whenever
    // DUP_YIELD_MS has passed since the LAST yield of either phase, so the
    // event loop never waits longer than the budget plus one row's work (or
    // one DUP_YIELD_CHECK-sized batch of comparisons). The budget reads a
    // MONOTONIC clock: the wall clock can step backwards (NTP) or stand
    // still (a frozen host), and either would silence the yields — the very
    // starvation this scan must not cause.
    let lastYield = process.hrtime.bigint();
    const breathe = async () => {
      const now = process.hrtime.bigint();
      if (Number(now - lastYield) / 1e6 >= DUP_YIELD_MS) {
        lastYield = now;
        await breatheYield();
      }
    };
    // The candidates, built with their shingle fingerprints — building one
    // costs milliseconds on a 24k-char body, so the construction pass is
    // CPU-bound like the comparison pass and breathes with it.
    for (const r of rows) {
      if ((r.body_len || 0) < DUP_MIN_BODY) continue;
      cand.push({ id: norm(r.concept_id), len: r.body_len, sh: shingles(r.body_head) });
      await breathe();
    }
    cand.sort((a, b) => a.len - b.len);
    const parent = new Map(cand.map((c) => [c.id, c.id]));
    const find = (x) => {
      while (parent.get(x) !== x) {
        parent.set(x, parent.get(parent.get(x)));
        x = parent.get(x);
      }
      return x;
    };
    let comparisons = 0;
    let capped = false;
    outer: for (let i = 0; i < cand.length; i += 1) {
      for (let j = i + 1; j < cand.length; j += 1) {
        if (outsideWindow(cand[i].len, cand[j].len)) break;
        if (comparisons >= cap) {
          // The cap has tripped: comparisons and groups are frozen from
          // here on — walking the remaining candidates only re-checks the
          // cap, so the scan stops.
          capped = true;
          break outer;
        }
        comparisons += 1;
        if (comparisons % DUP_YIELD_CHECK === 0) await breathe();
        if (cand[i].sh.size && jaccard(cand[i].sh, cand[j].sh) >= DUP_SIM) {
          const ra = find(cand[i].id);
          const rb = find(cand[j].id);
          if (ra !== rb) parent.set(ra, rb);
        }
      }
    }
    if (capped) {
      // The corpus, the CANDIDATES the scan considered (the rows that
      // passed the length floor — the rest were never near-duplicate
      // checked) and the pairs the cap left uncompared. The candidates are
      // not what the scan COVERED: on a capped scan the tail of the
      // candidate list never entered a comparison at all — `skipped_pairs`
      // is what measures that.
      const skipped = countWindowPairs(cand) - comparisons;
      logger.warn('validation near-dup scan hit the comparison cap — results may be partial', {
        rows: rows.length,
        candidates_eligible: cand.length,
        min_body: DUP_MIN_BODY,
        comparisons,
        cap,
        skipped_pairs: skipped
      });
    }
    const groups = new Map();
    for (const c of cand) {
      const root = find(c.id);
      if (!groups.has(root)) groups.set(root, []);
      groups.get(root).push(c.id);
    }
    return {
      groups: [...groups.values()].filter((g) => g.length > 1),
      complete: !capped,
      comparisons,
      cap
    };
  }

  /** Legacy shape — [[id, id, ...], ...], multi-member groups only. */
  async function findNearDuplicateGroups(rows) {
    return (await findNearDuplicateGroupsDetailed(rows)).groups;
  }

  /**
   * Citation state: which pages carry frontmatter sources[], and which existing
   * concept is the repo's Sources hub (id or title match — e.g. 'who-sources',
   * 'Sources', 'References'). Pure.
   */
  function citationState(rows) {
    const citing = rows
      .map((r) => norm(r.concept_id))
      .filter((id, i) => Array.isArray(rows[i].sources) && rows[i].sources.length > 0);
    // #2198 (2026-11-26, live): the title branch was a SUBSTRING match
    // (/citation|reference|sources/i) — an index titled '28-living-reference'
    // hijacked hub detection, generation never ran, and a success-shaped no-op
    // returned. Two fixes: the branch requires is_index to be EXPLICITLY false
    // (a row whose projection lacks the flag is not a title-hub candidate),
    // and the title match is EXACT ('Sources'/'Citations'/'References'), never
    // a substring. The id-regex branch is unchanged.
    const hubById = rows.find((r) => /^(sources|citations|references)([-._].*)?$/i.test(norm(r.concept_id))) || null;
    const hubByTitle =
      rows.find(
        (r) =>
          r.is_index === false &&
          ['sources', 'citations', 'references'].includes(
            String(r.title || '')
              .trim()
              .toLowerCase()
          )
      ) || null;
    const hub = hubById || hubByTitle;
    const hubId = hub ? norm(hub.concept_id) : null;
    const needingLink = hubId
      ? citing.filter(
          (id) =>
            id !== hubId &&
            !(
              Array.isArray((rows.find((r) => norm(r.concept_id) === id) || {}).links) &&
              (rows.find((r) => norm(r.concept_id) === id).links || []).some(
                (l) => norm(l && l.to_concept_id) === hubId
              )
            )
        )
      : citing;
    return {
      citing,
      hub_concept_id: hubId,
      needing_link: needingLink,
      hub_alias: !!(hubByTitle && !hubById),
      hub_title: hub && hub.title ? hub.title : null
    };
  }

  /**
   * Compose the unified issue list (pure — the DB wrapper feeds it rows).
   * Row shape: { concept_id, title, is_index, links, issues, sources,
   *              body_head, body_len }.
   */
  async function computeReport(rows) {
    const issues = [];
    const titleOf = (r) => (r && (r.title || norm(r.concept_id))) || '';

    // 1. Per-concept conformance issues (already persisted on the meta row).
    for (const r of rows) {
      for (const iss of Array.isArray(r.issues) ? r.issues : []) {
        const code = (iss && (iss.code || iss.rule)) || 'CONFORMANCE';
        issues.push({
          type: 'conformance',
          severity: BLOCKER_CODES.has(code) ? 'blocker' : 'warning',
          concept_id: norm(r.concept_id),
          title: titleOf(r),
          code,
          message: (iss && (iss.message || iss.detail)) || code,
          remedy: REMEDIES.conformance
        });
      }
    }

    // 2. Orphans (author graph — in AND out both zero).
    for (const id of findOrphans(rows)) {
      const r = rows.find((x) => norm(x.concept_id) === id) || {};
      issues.push({
        type: 'orphan',
        severity: 'warning',
        concept_id: id,
        title: titleOf(r),
        message:
          'No page links to this concept and it links to no other page — graph retrieval cannot relate it to the rest of the repository.',
        remedy: REMEDIES.orphan
      });
    }

    // 3. Near-duplicate groups (one issue per group).
    const near = await findNearDuplicateGroupsDetailed(rows);
    for (const members of near.groups) {
      issues.push({
        type: 'near_duplicate',
        severity: 'warning',
        concept_id: null,
        title: `${members.length} near-identical pages`,
        members,
        message: `${members.length} pages carry near-identical content — retrieval returns the same material for each instead of distinct answers.`,
        remedy: REMEDIES.near_duplicate
      });
    }

    // 4. Citations not yet linked to a Sources hub (one repo-level issue).
    const cit = citationState(rows);
    if (cit.citing.length > 0 && (cit.needing_link || []).length > 0) {
      issues.push({
        type: 'citation',
        severity: 'warning',
        concept_id: null,
        title: cit.hub_concept_id ? 'Citations not linked to the Sources page' : 'Citations have no Sources page',
        message:
          `${cit.needing_link.length} page(s) cite documents but do not link to the Sources page` +
          (cit.hub_concept_id ? ` (${cit.hub_concept_id})` : ' — none exists yet') +
          '. Citations only reach the graph when they are links.',
        remedy: REMEDIES.citation,
        citing_count: cit.citing.length,
        hub_concept_id: cit.hub_concept_id
      });
    }

    return {
      issues,
      citations: cit,
      // #2203 - the near-dup scan's own evidence grade: false when the
      // comparison cap cut the scan short (the groups above are partial).
      near_dup_complete: near.complete,
      summary: {
        total: issues.length,
        blockers: issues.filter((i) => i.severity === 'blocker').length,
        warnings: issues.filter((i) => i.severity === 'warning').length,
        orphans: issues.filter((i) => i.type === 'orphan').length,
        near_duplicate_groups: issues.filter((i) => i.type === 'near_duplicate').length
      }
    };
  }

  /** One meta query feeds every check. Body is bounded to a 24K head — enough
   * for the shingle fingerprint, cheap even on big bundles. */
  async function loadRows(repo_id) {
    // PAGED (#2203): a 10k-concept corpus is ~240 MB of JSON. The pages walk
    // the concept_id KEYSET - an OFFSET page shifts when the corpus moves
    // under it (a row read twice, or missed), a keyset page does not.
    const PAGE = 400;
    const db = await getDb('default');
    const out = [];
    let last = '';
    for (;;) {
      const page = await (
        await db.query(
          `FOR m IN okf_concepts_meta FILTER ${ELIGIBLE_ROW} AND m.concept_id > @last SORT m.concept_id LIMIT @page ` +
            'RETURN { concept_id: m.concept_id, title: m.title, is_index: m.is_index == true, links: m.links, ' +
            'issues: m.conformance_issues, sources: m.frontmatter.sources, body_head: SUBSTRING(m.body, 0, 24000), ' +
            'body_len: LENGTH(m.body) }',
          { r: repo_id, last, page: PAGE }
        )
      ).all();
      out.push(...page);
      if (page.length < PAGE) return out;
      last = page[page.length - 1].concept_id;
      await breatheYield(); // the event loop breathes between pages
    }
  }

  /** GET /repos/:repo_id/validation — the Step-7 issue list. */
  async function getValidationReport(repo_id) {
    return withSpan('okf.validation.report', async (span) => {
      span.setAttribute('okf.repo_id', repo_id);
      const rows = await loadRows(repo_id);
      // The repository's ids NOW, read AFTER the walk (see listEligibleIds).
      const eligibleIds = await listEligibleIds(repo_id);
      // A WARN, like the near-dup partial: under an active import the corpus
      // moves under every report, and an ERROR per report would be noise.
      const grade = gradeLoad(rows, eligibleIds);
      if (!grade.load_complete) {
        logger.warn('OKF validation load: the report did not cover every row of the repository - it is partial', {
          repo_id,
          loaded: rows.length,
          eligible: eligibleIds.length,
          missed: grade.missed,
          reason: grade.load_partial_reason
        });
      }
      span.setAttribute('okf.concepts', rows.length);
      const report = await computeReport(rows);
      logger.info('OKF validation report', {
        repo_id,
        concepts: rows.length,
        issues: report.summary.total,
        blockers: report.summary.blockers
      });
      return {
        repo_id,
        generated_at: new Date().toISOString(),
        ...report,
        // The load's own evidence grade - a DIFFERENT fact from
        // near_dup_complete (that one is the scan's comparison cap): false
        // when the report does not cover every row the repository holds.
        load_complete: grade.load_complete,
        // WHY the report is partial: 'rows_missing' (the walk did not read
        // every eligible id) or 'duplicate_ids' (every id read, yet the repo
        // holds MORE eligible rows - a pair sharing one concept_id across a
        // page boundary).
        load_partial_reason: grade.load_partial_reason,
        rows_loaded: rows.length,
        // How many eligible rows the repository holds NOW (it can be SMALLER
        // than rows_loaded: a row deleted after the walk read it).
        rows_eligible: eligibleIds.length,
        // How many ELIGIBLE ID ENTRIES the walk did not read (a duplicated
        // id counts once per entry).
        rows_missed: grade.missed
      };
    });
  }

  /**
   * POST /repos/:repo_id/citations/wire — David's citation rule (#1036): every
   * citing page must LINK to the Sources hub. Creates the hub when the bundle
   * has none (generated from the union of the citing pages' own sources —
   * through the SAME import pipeline, so it is born right and indexed), then
   * appends a frontmatter links[] entry on every citing page that lacks one
   * (patchConceptFields — the channel that survives body edits and feeds both
   * the editor projection and the ingest graph).
   * @returns {Promise<{hub_concept_id, hub_created, wired, already_linked}>}
   */
  async function wireCitationHub(repo_id, { hub_concept_id, actor } = {}) {
    return withSpan('okf.validation.citations.wire', async (span) => {
      span.setAttribute('okf.repo_id', repo_id);
      const repo = await repositoryService.getById(repo_id);
      const frozen = !!(repo.ingested_at || repo.lifecycle_state === 'publish');
      if (frozen) {
        const err = new Error('Repository is serving — retract before restructuring citations');
        err.code = 'CONTENT_FROZEN';
        err.status = 409;
        throw err;
      }

      const db = await getDb('default');
      // The wire reads every eligible row (it needs all of them to decide the
      // hub) through a bounded KEYSET walk instead of one unbounded query
      // (#2695): the read is bounded page by page and the event loop
      // breathes between them. The WRITES below stay where they are; only
      // the READ is paged.
      const rows = [];
      let last = '';
      for (;;) {
        const page = await (
          await db.query(
            `FOR m IN okf_concepts_meta FILTER ${ELIGIBLE_ROW} AND m.concept_id > @last SORT m.concept_id LIMIT @page ` +
              'RETURN { concept_id: m.concept_id, title: m.title, is_index: m.is_index, links: m.links, ' +
              'sources: m.frontmatter.sources, fm_links: m.frontmatter.links }',
            { r: repo_id, last, page: 400 }
          )
        ).all();
        rows.push(...page);
        if (page.length < 400) break;
        last = page[page.length - 1].concept_id;
        await breatheYield(); // the event loop breathes between pages
      }

      const cit = citationState(rows);
      let hubId = hub_concept_id ? norm(hub_concept_id) : cit.hub_concept_id;
      let hubCreated = false;
      // #2198 — the response must distinguish {generated} / {using existing
      // 'X'} / {wired N} / {nothing to do}: a success-shaped no-op (wired 0,
      // nothing created, no hub named) is the defect that hid this bug.
      const hubAlias = !hub_concept_id && !!(cit.hub_alias && cit.hub_concept_id);
      const hubTitle = hubAlias ? cit.hub_title : null;

      if (!hubId) {
        // Generate the hub from the union of the citing pages' sources.
        const byId = new Map();
        for (const r of rows) {
          for (const s of Array.isArray(r.sources) ? r.sources : []) {
            if (!s) continue;
            const key = s.id || s.resource || s.title;
            if (!key || byId.has(key)) continue;
            byId.set(key, s);
          }
        }
        const lines = [...byId.values()].map((s) => `- **${s.title || s.id}**${s.resource ? ` — ${s.resource}` : ''}`);
        const body =
          '# Sources\n\nCitations used across this repository.\n\n' +
          (lines.join('\n') || '_No citations recorded._') +
          '\n';
        const summary = await ingestService.ingestRepoConcepts(
          repo_id,
          {
            concepts: [
              {
                concept_id: 'sources',
                path: 'sources.md',
                title: 'Sources',
                frontmatter: { title: 'Sources', type: 'source' },
                body
              }
            ],
            skipCuration: true
          },
          actor
        );
        hubId = 'sources';
        hubCreated = true;
        span.setAttribute('okf.citations.hub_created', true);
        logger.info('OKF citation hub created', { repo_id, summary: summary && summary.summary });
      }

      // Wire: every citing page (except the hub itself) without a hub link
      // gets one — a frontmatter links[] append through the field-scoped patch.
      let wired = 0;
      let alreadyLinked = 0;
      for (const r of rows) {
        const id = norm(r.concept_id);
        if (id === hubId) continue;
        const hasSources = Array.isArray(r.sources) && r.sources.length > 0;
        if (!hasSources) continue;
        const links = Array.isArray(r.links) ? r.links : [];
        if (links.some((l) => norm(l && l.to_concept_id) === hubId)) {
          alreadyLinked += 1;
          continue;
        }
        const fmLinks = Array.isArray(r.fm_links) ? r.fm_links : [];
        await conceptMeta.patchConceptFields(repo_id, id, {
          frontmatterPatch: { links: [...fmLinks, { target: `${hubId}.md`, label: 'Sources' }] }
        });
        wired += 1;
      }
      span.setAttribute('okf.citations.wired', wired);
      const outcome = hubCreated ? 'generated' : hubAlias ? 'using_existing' : wired > 0 ? 'wired' : 'nothing_to_do';
      logger.info('OKF citations wired to hub', {
        repo_id,
        hub: hubId,
        hub_created: hubCreated,
        hub_alias: hubAlias,
        outcome,
        wired,
        already_linked: alreadyLinked
      });
      return {
        hub_concept_id: hubId,
        hub_created: hubCreated,
        hub_alias: hubAlias,
        hub_title: hubTitle,
        wired,
        already_linked: alreadyLinked,
        outcome
      };
    });
  }

  /**
   * The concept_ids the repository holds NOW - the eligible rows, by
   * IDENTITY (with a count conjunct on the verdict - see getValidationReport).
   *
   * A count cannot tell a MISSED row from a row REMOVED while the walk was
   * running (the two cancel out, and the report then calls a partial corpus
   * complete); the ids can - every eligible id the walk did not read is a row
   * the report does not cover. One column per row, an explicit batch size.
   */
  async function listEligibleIds(repo_id) {
    const db = await getDb('default');
    const rows = await (
      await db.query(
        `FOR m IN okf_concepts_meta FILTER ${ELIGIBLE_ROW} RETURN { eligible_id: m.concept_id }`,
        { r: repo_id },
        // An explicit batch size, so the transfer is deliberate rather than
        // a driver default (the default cursor batch is 1000).
        { batchSize: 5000 }
      )
    ).all();
    // A row whose concept_id is MISSING comes back as null - that is the
    // row the walk can never read, and it must stay visible here.
    return rows.map((r) => (r && r.eligible_id !== undefined ? r.eligible_id : null));
  }

  /**
   * Grade a corpus walk against the repository's eligible ids: did the read
   * cover every row? ONE implementation because TWO surfaces publish the
   * verdict (the validation report and the bulk-dedup analysis).
   *
   * - `missed` is id-based: every eligible id the walk did NOT read,
   *   including the rows whose concept_id is missing (the keyset can never
   *   read those).
   * - the COUNT conjunct catches two eligible rows sharing one concept_id
   *   across a page boundary (the keyset is strict).
   * - when BOTH causes apply, the unread id wins (the actionable one).
   */
  function gradeLoad(rows, eligibleIds) {
    const readIds = new Set(rows.map((r) => r.concept_id));
    const missed = eligibleIds.filter((id) => !readIds.has(id));
    const loadComplete = missed.length === 0 && rows.length >= eligibleIds.length;
    return {
      load_complete: loadComplete,
      load_partial_reason: loadComplete ? null : missed.length > 0 ? 'rows_missing' : 'duplicate_ids',
      missed: missed.length
    };
  }

  return {
    listEligibleIds,
    gradeLoad,
    getValidationReport,
    wireCitationHub,
    computeReport,
    findOrphans,
    findNearDuplicateGroups,
    findNearDuplicateGroupsDetailed,
    citationState
  };
}

module.exports = { createValidation };
