// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// head-test-service — Story 1-8 (2026-10-08): the OKF Testing Lab
// Testing Lab backend. Three surfaces:
//
//   rebuildHead(repoId)      — re-run buildVectorizedHead from the
//                              CURRENT stored frontmatter (fixes a
//                              missing/stale head; publish is warn-only
//                              on a TEI outage, so heads can be absent).
//   routingTest(repoId, {})  — the two-leg simulation:
//     LEG A (head routing, works PRE-INGEST): cosine(query, head) for
//       the repo under test + every sibling with a head — INCLUDING
//       graph-less repos (a published-not-ingested repo has a head but
//       no graph; its winning the head leg IS the selectivity signal —
//       per David 2026-10-08: "it is just signalling; the query would
//       not be executed").
//     LEG B (chunk-probe replay, ground truth, needs graphs): replicates
//       the Story 1.3 production router exactly — same probe AQL, same
//       global top-40 merge, graph qualifies iff it contributes
//       >= ROUTE_MIN_CHUNKS chunks, floor = single best graph, any
//       probe failure after retry → degraded (mirrors retriever
//       genieai_retriever_arangodb.py:1694-1788).
//
// Formula experimentation (David: "get the best formula before
// ingestion"): the stored head.per_field vectors let the lab recompute
// the head score under alternate weights WITHOUT rebuilding the head.
//   formula = 'default'                    → use the STORED head.vector
//                                            (exact production parity;
//                                            the shape MR-D reads)
//   formula = 'uniform'                    → unweighted mean of the
//                                            present positive per-field
//                                            cosines
//   formula = {topic, entity, keyword, summary, scope, forbidden} →
//     weighted mean of positive per-field cosines, minus
//     w_forbidden × cosine(q, forbidden centroid) when w_forbidden > 0
//     and the centroid exists (needs a head rebuilt after the 1-8
//     forbidden-centroid fix).
//
// Embedding fidelity: chatqna embeds production queries WITH the
// model's query-instruction prefix ("Represent this sentence for
// searching relevant passages: " for BAAI/bge-large-en-v1.5 —
// genie-ai-overlay/core/embedding_query_prefix.py:28,36). The legacy
// probe scripts skipped the prefix (known fidelity gap); this service
// applies it, with an env override for deployer-specific models.

//
// Giant wave L17 (#2711): the head-test lab leaves services/ as a pure
// domain factory. Everything the world owns injects at first touch
// (#2901): the DB connection (per-op getDb), the logger, withSpan, the
// frontmatter shim module (teiEmbed + the doc readers + the LLM chat —
// call-time property access, exactly the legacy surface), the repository
// shim module (getById — the guardSuggestions lazy require line dies, the
// injected object serves it), the head arithmetic primitives
// (averageVectors / combinePerFieldVectors — the #2333 WI-2 simulation
// measures the SAME arithmetic a real rebuild computes), the per-run knob
// loader (routeKnobs) and the shared env-int parsers (floatEnv/intEnv —
// the #2343 fail-closed policy). The env-derived constants this module
// used to read at IMPORT time (EMBED_MODEL_ID,
// EMBED_QUERY_PREFIX_OVERRIDE, SIBLING_LIMIT, the three GUARD_* bars)
// ride the closure: compose-time eval ≈ legacy module-load for the ONE
// composed instance, over a LIVE env view. The pure ladder stays
// module-level: cosine, POSITIVE_FIELDS, scoreHead, normalizeFormula,
// GUARD_REMOVABLE_FIELDS, fmOf — plus the _internals export contract.
// No clock exists in this service (the probes use setTimeout directly).
//
'use strict';

function cosine(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return null;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return null;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

const POSITIVE_FIELDS = ['topic', 'entity', 'keyword', 'summary', 'scope'];

/**
 * Head score for one repo against the query embedding, plus per-field
 * attribution. Returns {score, per_field, formula_used} — score is
 * null when no scoring basis exists (no head, or no per-field vectors
 * for a recompute formula).
 */
function scoreHead(head, queryVec, formula) {
  if (!head || !Array.isArray(head.vector)) return { score: null, per_field: null, tag_cosines: [] };
  const perFieldCos = {};
  for (const f of POSITIVE_FIELDS.concat(['forbidden'])) {
    const v = head.per_field && head.per_field[f];
    perFieldCos[f] = Array.isArray(v) ? cosine(queryVec, v) : null;
  }
  // Story 1-8b — per-tag forbidden cosines for the hard veto gate. Each
  // forbidden tag was embedded individually at head build time
  // (per_field.forbidden_vectors = [{tag, vector}]).
  const tagCosines = [];
  const forbiddenVectors = (head.per_field && head.per_field.forbidden_vectors) || [];
  if (Array.isArray(forbiddenVectors)) {
    for (const fv of forbiddenVectors) {
      if (!fv || typeof fv.tag !== 'string' || !Array.isArray(fv.vector)) continue;
      const c = cosine(queryVec, fv.vector);
      if (c !== null) tagCosines.push({ tag: fv.tag, cosine: c });
    }
  }
  if (formula === 'default' || formula === undefined || formula === null) {
    return {
      score: cosine(queryVec, head.vector),
      per_field: perFieldCos,
      tag_cosines: tagCosines,
      formula_used: 'default(stored-vector)'
    };
  }
  // Recompute formulas need per_field vectors.
  const hasAny = POSITIVE_FIELDS.some((f) => perFieldCos[f] !== null);
  if (!hasAny)
    return {
      score: null,
      per_field: perFieldCos,
      tag_cosines: tagCosines,
      formula_used: String(formula)
    };
  const weights =
    formula === 'uniform' ? { topic: 1, entity: 1, keyword: 1, summary: 1, scope: 1, forbidden: 0 } : formula; // caller-validated object
  let acc = 0;
  let totalW = 0;
  for (const f of POSITIVE_FIELDS) {
    const w = typeof weights[f] === 'number' && weights[f] >= 0 ? weights[f] : 0;
    if (perFieldCos[f] === null || w === 0) continue;
    acc += w * perFieldCos[f];
    totalW += w;
  }
  if (totalW === 0)
    return {
      score: null,
      per_field: perFieldCos,
      tag_cosines: tagCosines,
      formula_used: String(formula)
    };
  let score = acc / totalW;
  const wf = typeof weights.forbidden === 'number' ? weights.forbidden : 0;
  if (wf > 0 && perFieldCos.forbidden !== null) {
    // Penalty: subtract when the query is CLOSE to what the repo
    // declares it is NOT about (clamped at 0 so an anti-aligned query
    // never earns a bonus).
    score -= wf * Math.max(0, perFieldCos.forbidden);
  }
  return {
    score,
    per_field: perFieldCos,
    tag_cosines: tagCosines,
    formula_used: String(formula)
  };
}

// ---------- query embedding ----------

/**
 * Embed a test query EXACTLY like production chatqna does: BGE
 * query-instruction prefix + the shared TEI endpoint (same credential
 * chain and retry as frontmatter-service.teiEmbed).
 */

function normalizeFormula(raw) {
  if (raw === undefined || raw === null || raw === 'default') return 'default';
  if (raw === 'uniform') return 'uniform';
  if (raw && typeof raw === 'object') {
    const out = {};
    for (const f of POSITIVE_FIELDS.concat(['forbidden'])) {
      if (typeof raw[f] === 'number' && raw[f] >= 0) out[f] = raw[f];
    }
    return out;
  }
  const err = new Error(
    'formula must be "default", "uniform", or a {topic,entity,keyword,summary,scope,forbidden} weight object'
  );
  err.code = 'VALIDATION_ERROR';
  err.status = 400;
  throw err;
}

/**
 * POST /api/okf/repos/:id/routing-test — body:
 *   { query: string (required),
 *     formula?: 'default' | 'uniform' | {weights},
 *     include_probes?: boolean (default true),
 *     sibling_limit?: number (default 20) }
 */

// only these fields may lose a value — the forbidden list is untouchable
// by construction (a removal is not a fence change; the additions leg owns
// that field).
const GUARD_REMOVABLE_FIELDS = ['topic', 'entity'];

// the rival's stored frontmatter, tolerant of a missing doc field
function fmOf(repo) {
  return (repo && repo.frontmatter) || {};
}

function createHeadTest({
  getDb,
  logger,
  withSpan,
  frontmatterService,
  repositoryService,
  averageVectors,
  combinePerFieldVectors,
  routeKnobs,
  floatEnv,
  intEnv,
  env
}) {
  // Mirrors genie-ai-overlay/core/embedding_query_prefix.py (builtin
  // table; trailing space is part of the protocol). Unknown models get
  // NO prefix (the Python side behaves the same for unknown ids).
  const QUERY_INSTRUCTIONS = {
    'bge-large-en-v1.5': 'Represent this sentence for searching relevant passages: ',
    'bge-base-en-v1.5': 'Represent this sentence for searching relevant passages: '
  };

  const EMBED_MODEL_ID = env.EMBEDDING_MODEL_ID || '';
  // Deployer override for models outside the table: the full prefix
  // string (empty string disables the prefix entirely).
  const EMBED_QUERY_PREFIX_OVERRIDE = env.EMBED_QUERY_PREFIX_OVERRIDE || null;

  function queryInstructionFor(modelId) {
    if (EMBED_QUERY_PREFIX_OVERRIDE !== null) return EMBED_QUERY_PREFIX_OVERRIDE;
    for (const [needle, instruction] of Object.entries(QUERY_INSTRUCTIONS)) {
      if (modelId && modelId.includes(needle)) return instruction;
    }
    return '';
  }

  // ---------- route knobs ----------
  //
  // #2061 phase 1b: the knobs are read PER RUN through the ONE shared loader
  // (the barrel's routeKnobs composition over src/domain/route-knobs.js),
  // not captured at module load. The retriever's
  // config.py is the authority; the loader mirrors it and the config-validator
  // suite fails loud when the two drift apart.
  //
  // The calibration story for each knob (unchanged by the move):
  //   ROUTE_HEAD_MARGIN - Story 1-8a (David 2026-10-08: "under no circumstances
  //     should 'fun in Indonesia' be routed to the NCD Information repo"): a head
  //     only CLAIMS a query when its score clears the forbidden centroid by
  //     this margin - forbidden-dominant and noise-floor queries are
  //     structurally suppressed regardless of universe size. Calibrated on NCD
  //     (2026-10-08): suppressed set spans avg-forbidden in [-0.062, -0.008]
  //     (mental-health, nutrition, exercise, "fun in Indonesia"); selected set
  //     >= +0.024 ("genetic risk factors for cancer" - David: "probably in,
  //     given the tags"; on-topic positives +0.106..+0.122). Default 0.01 sits
  //     centered in the gap.
  //   ROUTE_HEAD_FLOOR - Story 1-8b (David 2026-10-09: "forbidden is forbidden
  //     - that is a hard contract, it should immediately score zero"): the gate
  //     hardens from one margin rule to a three-condition claim. Calibrated on
  //     NCD 2026-10-09 (19-query probe, gate-probe-inner.js):
  //       FLOOR: unrelated queries score 0.32-0.48 on ANY head ("capital of
  //              France" 0.321, "forbidden noise gate" 0.407, "weather today"
  //              0.484) and the margin rule cannot see them (France claimed at
  //              +0.012). Legit claims start at 0.614 -> 0.55 sits mid-gap.
  //       VETO: a mixed-subject query (genetics+cancer 0.617, epidemiology+lung
  //              0.619, exercise+asthma 0.638, incidence-trends 0.567) slips past
  //              the averaged forbidden centroid but not its single dominant
  //              forbidden tag. Legit claims never exceed 0.529 on any forbidden
  //              tag -> 0.55 separates.
  // #2343 — intEnv: garbage env degrades to the default (parseInt('garbage') = NaN
  // used to make the sibling bound NaN, and NaN fails every comparison)
  const SIBLING_LIMIT = intEnv(env.OKF_HEAD_TEST_SIBLING_LIMIT, 20);

  // ---------- math helpers ----------

  /**
   * Embed a test query EXACTLY like production chatqna does: BGE
   * query-instruction prefix + the shared TEI endpoint (same credential
   * chain and retry as frontmatter-service.teiEmbed).
   */
  async function embedQuery(query) {
    const prefix = queryInstructionFor(EMBED_MODEL_ID);
    const vecs = await frontmatterService.teiEmbed([prefix + query]);
    const v = vecs && vecs[0];
    if (!Array.isArray(v) || !v.length) {
      const err = new Error('TEI embed returned no vector for the test query');
      err.code = 'EMBED_EMPTY';
      err.status = 502;
      throw err;
    }
    return {
      vector: v,
      prefixed: prefix.length > 0,
      model: EMBED_MODEL_ID || 'unknown'
    };
  }

  /**
   * Batch variant of embedQuery — the SAME prefix contract, one TEI call
   * (teiEmbed chunks internally). 1-8g-b (live): the advisor's gate
   * simulation embedded BARE queries while the live gate embeds prefixed
   * ones — different vector spaces — and at margin 0.01 the simulated
   * verdicts diverged wholesale from the real runs ("Now 13/50" vs the
   * run's 29/50). Anything that simulates the gate MUST embed through
   * this contract.
   */
  async function embedQueryBatch(queries) {
    const prefix = queryInstructionFor(EMBED_MODEL_ID);
    const vecs = await frontmatterService.teiEmbed(queries.map((q) => prefix + q));
    return {
      vectors: vecs,
      prefixed: prefix.length > 0,
      model: EMBED_MODEL_ID || 'unknown'
    };
  }

  // ---------- chunk-probe replay (LEG B) ----------

  /**
   * Replay ONE production routing probe: top-k cosine scores over the
   * graph's _SOURCE collection (same AQL shape as the retriever,
   * genieai_retriever_arangodb.py:1721-1728). Per-repo retry per
   * ROUTE_RETRY; a per-probe timeout never fails the whole test — the
   * repo is marked errored and the aggregate may become 'degraded'
   * (production semantics).
   *
   * The knobs arrive per call (#2061 phase 1b): the loader resolves them at
   * the start of the run, so every probe in one run uses ONE consistent set.
   * The top-k comes from the knobs too — there is no second source for it.
   */
  async function probeGraph(db, graphName, queryVec, knobs) {
    const aql =
      'FOR doc IN `' +
      graphName +
      '_SOURCE` ' +
      'LET s = APPROX_NEAR_COSINE(doc.embedding, @emb) ' +
      'SORT s DESC LIMIT @k RETURN s';
    let lastErr = null;
    for (let attempt = 0; attempt <= knobs.ROUTE_RETRY; attempt += 1) {
      try {
        const cursor = await Promise.race([
          db.query(aql, { emb: queryVec, k: knobs.ROUTE_TOP_K }),
          new Promise((_, rej) => setTimeout(() => rej(new Error('probe timeout')), knobs.ROUTE_PROBE_TIMEOUT_MS))
        ]);
        const rows = await cursor.all();
        return {
          top_scores: rows.map((r) => (typeof r === 'number' ? r : Number(r)) || 0),
          error: null
        };
      } catch (err) {
        lastErr = err;
        logger.warn('head-test.probe.retry', {
          graph: graphName,
          attempt,
          error: err && err.message
        });
      }
    }
    return {
      top_scores: null,
      error: (lastErr && lastErr.message) || 'probe failed'
    };
  }

  /**
   * Merge per-graph probe scores into the production qualification:
   * global top-k by score; count per graph; qualified iff count >=
   * ROUTE_MIN_CHUNKS; floor = single best-count graph when nothing
   * qualifies (routing NEVER selects zero — retriever :1771-1774).
   *
   * The knobs default to the shared loader's CURRENT values (#2061 phase 1b) —
   * resolved per call, never captured at import — so a caller that forgets to
   * thread them still scores under the thresholds in force right now.
   */
  function qualifyProbes(scored /* [{graph, repo_id, top_scores}] */, knobs = routeKnobs()) {
    const rows = [];
    for (const g of scored) {
      if (!g.top_scores) continue;
      for (const s of g.top_scores) rows.push({ repo_id: g.repo_id, score: s });
    }
    rows.sort((a, b) => b.score - a.score);
    const top = rows.slice(0, knobs.ROUTE_TOP_K);
    const counts = {};
    for (const r of top) counts[r.repo_id] = (counts[r.repo_id] || 0) + 1;
    const perRepo = {};
    for (const g of scored) {
      perRepo[g.repo_id] = {
        probed: !!g.top_scores,
        error: g.error || null,
        chunks_in_top: counts[g.repo_id] || 0
      };
    }
    const qualified = Object.keys(counts).filter((rid) => counts[rid] >= knobs.ROUTE_MIN_CHUNKS);
    let floor = null;
    if (!qualified.length) {
      let best = -1;
      for (const [rid, c] of Object.entries(counts)) {
        if (c > best) {
          best = c;
          floor = rid;
        }
      }
    }
    const selected = qualified.length ? qualified : floor ? [floor] : [];
    const anyError = scored.some((g) => !g.top_scores && g.error);
    return {
      per_repo: perRepo,
      qualified,
      floor,
      selected,
      degraded: anyError
    };
  }

  // ---------- sibling loading ----------

  /**
   * Every OTHER repo with a head (the head competition), regardless of
   * graph presence — graph-less siblings are legitimate head-leg
   * competitors (they signal selectivity without being searchable).
   * graph names come from ingested_graph_name (only ingested repos
   * have one).
   *
   * #2061 phase 2 (E-2): `opts.repoIds` NARROWS the universe to a carrier —
   * the repositories an Evaluation Context resolves to. Without it the Lab
   * races every head in the deployment, which is the honest description of
   * what it does and the wrong answer to "does routing work for THIS group?".
   * A narrowed universe is a SUBSET: the carrier never widens the race.
   */
  async function loadSiblings(db, underTestId, opts = {}) {
    // A carrier that is PRESENT narrows the universe — INCLUDING when it is
    // EMPTY. An empty carrier means the principal traverses NOTHING, and
    // falling back to the whole deployment would be the exact opposite of
    // what the carrier says (and the record would then claim a zero-repo
    // universe over a deployment-wide score).
    const scoped = Array.isArray(opts.repoIds) ? opts.repoIds : null;
    const aql =
      'FOR r IN okf_repositories FILTER r._key != @me FILTER r.head != null ' +
      (scoped ? 'FILTER r._key IN @ids ' : '') +
      'SORT r.name RETURN KEEP(r, ["_key", "name", "lifecycle_state", "ingested_at", "ingested_graph_name", "version"])';
    const cursor = await db.query(aql, scoped ? { me: underTestId, ids: scoped } : { me: underTestId });
    const rows = await cursor.all();
    return rows.map((r) => ({
      repo_id: r._key,
      name: r.name,
      lifecycle_state: r.lifecycle_state,
      serving: !!r.ingested_at,
      graph_name: r.ingested_graph_name || null
    }));
  }

  // ---------- public: rebuild ----------

  async function rebuildHead(repoId, opts = {}) {
    return withSpan('okf.headtest.rebuild', async (span) => {
      span.setAttribute('okf.repo_id', repoId);
      // Authorization + existence go through the same pre-gate every
      // admin repo action uses (404 for foreign repos — anti-enumeration).
      await repositoryService.getById(repoId, {
        authz: opts.authz,
        lean: true
      });
      const fm = await frontmatterService.readFrontmatterFromRepoDoc(repoId);
      if (!fm) {
        const err = new Error('repo has no stored frontmatter — save tags before rebuilding the head');
        err.code = 'NO_FRONTMATTER';
        err.status = 409;
        throw err;
      }
      const head = await frontmatterService.buildVectorizedHead(repoId, fm, {
        actor: opts.actor,
        version: opts.version
      });
      logger.info('head-test.rebuilt', { repo_id: repoId, dim: head.dim });
      return head;
    });
  }

  // ---------- public: routing test ----------

  async function routingTest(repoId, payload = {}, opts = {}) {
    return withSpan('okf.headtest.routing_test', async (span) => {
      span.setAttribute('okf.repo_id', repoId);
      const query = typeof payload.query === 'string' ? payload.query.trim() : '';
      if (!query) {
        const err = new Error('query is required');
        err.code = 'VALIDATION_ERROR';
        err.status = 400;
        throw err;
      }
      const formula = normalizeFormula(payload.formula);
      const includeProbes = payload.include_probes !== false;
      const siblingLimit = Math.max(
        1,
        Math.min(parseInt(payload.sibling_limit || SIBLING_LIMIT, 10) || SIBLING_LIMIT, 50)
      );
      // #2061 phase 1b: the knobs are resolved ONCE PER RUN, here. Every leg
      // below (the head gate, the chunk probe, the qualification) uses THIS
      // set, and the run record carries it — so a stored run can say which
      // thresholds produced it. Reading them at module load meant a retune
      // needed a restart, and the values never reached the record at all.
      // A caller that runs MANY legs (the suite runner) passes the run's own
      // set in `opts.knobs`, so every leg of one run is scored under ONE set
      // and the recorded set is the scoring set — not merely a set that
      // happened to be in force while the run went on.
      const knobs = opts.knobs || routeKnobs();

      // 1. The repo under test (authz pre-gate like every admin action).
      // Review !622 round 9, #78665: batch callers (head-suite runSuite)
      // prefetch this static context ONCE and pass it via opts.prefetched —
      // each getById pays the doc read (plus the enrichment in full mode;
      // #2340 made the pre-flights lean) and loadSiblings re-scans
      // okf_repositories per row. A prefetcher has already run the same
      // authz-gated getById this branch would have.
      const prefetched = opts.prefetched || {};
      const underTest =
        prefetched.underTest ||
        (await repositoryService.getById(repoId, {
          authz: opts.authz,
          lean: true
        }));
      // 2. Embed with production fidelity.
      const emb = await embedQuery(query);
      span.setAttribute('okf.headtest.query_chars', query.length);

      // 3. Head leg (LEG A) — under test + every sibling with a head.
      const db = await getDb();
      // #2061 phase 2 (E-2): a carrier NARROWS the universe to the repositories
      // the evaluated principal traverses. The run's own carrier (a resolved
      // Evaluation Context) arrives here; without one the Lab races every head
      // in the deployment, which is what it has always done and what the docs
      // now say plainly.
      const carrier = opts.carrier || null;
      const siblings =
        prefetched.siblings ||
        (await loadSiblings(db, repoId, {
          repoIds: carrier && carrier.repo_ids
        }));

      const headRows = [];
      const utHead = scoreHead(underTest.head, emb.vector, formula);
      headRows.push({
        repo_id: repoId,
        name: underTest.name,
        ...utHead,
        is_under_test: true
      });
      for (const s of siblings) {
        // Score filled from the batch head lookup below.
        headRows.push({
          repo_id: s.repo_id,
          name: s.name,
          score: null,
          per_field: null,
          tag_cosines: [],
          is_under_test: false
        });
      }
      // One AQL for every sibling head (cheaper than N document reads).
      if (siblings.length) {
        const cursor = await db.query(
          'FOR r IN okf_repositories FILTER r._key IN @ids RETURN {_key: r._key, head: r.head}',
          { ids: siblings.map((s) => s.repo_id) }
        );
        const headsById = {};
        for (const row of await cursor.all()) headsById[row._key] = row.head;
        for (let i = 1; i < headRows.length; i += 1) {
          const sc = scoreHead(headsById[headRows[i].repo_id], emb.vector, formula);
          headRows[i].score = sc.score;
          headRows[i].per_field = sc.per_field;
          headRows[i].tag_cosines = sc.tag_cosines || [];
        }
      }
      // Rank the head leg (nulls sink).
      const ranked = headRows
        .filter((r) => r.score !== null && r.score !== undefined)
        .sort((a, b) => b.score - a.score);
      ranked.forEach((r, i) => {
        r.head_rank = i + 1;
      });
      // Story 1-8a/1-8b — the forbidden contract, three conditions. A repo
      // CLAIMS the head leg only when ALL of:
      //   floor  — score ≥ ROUTE_HEAD_FLOOR (off-domain noise can never win;
      //            the margin rule alone is blind to fully-unrelated queries).
      //   veto   — NO forbidden tag individually matches the query at/above
      //            ROUTE_FORBIDDEN_TAG_MAX ("forbidden is forbidden — a hard
      //            contract; it should immediately score zero").
      //   margin — the score still clears the averaged forbidden centroid.
      // Degradation: a head without forbidden data (pre-1-8b rebuild has no
      // per-tag vectors) skips the veto but still applies floor+margin —
      // the gate never silently suppresses on missing data.
      for (const r of ranked) {
        const forb = r.per_field ? r.per_field.forbidden : null;
        r.forbidden_cosine = typeof forb === 'number' ? forb : null;
        r.head_margin = r.forbidden_cosine !== null ? r.score - r.forbidden_cosine : null;
        const tags = Array.isArray(r.tag_cosines) ? r.tag_cosines : [];
        const worst = tags.reduce((a, t) => (!a || t.cosine > a.cosine ? t : a), null);
        r.max_tag_cosine = worst ? worst.cosine : null;
        // Story 1-8d — the nearest forbidden tag is named ALWAYS (not only on
        // veto) so margin-killed positives carry their attribution into run
        // rows and the improvement advice.
        r.max_tag = worst ? worst.tag : null;
        r.tag_veto = worst && worst.cosine >= knobs.ROUTE_FORBIDDEN_TAG_MAX ? worst.tag : null;
        r.floor_pass = r.score >= knobs.ROUTE_HEAD_FLOOR;
        const marginPass = r.forbidden_cosine === null || r.head_margin > knobs.ROUTE_HEAD_MARGIN;
        r.head_claimed = r.floor_pass && !r.tag_veto && marginPass;
        r.head_claim = !r.floor_pass ? 'floor' : r.tag_veto ? 'veto' : !marginPass ? 'margin' : 'claim';
      }
      const topRanked = ranked.length ? ranked[0] : null;
      const headWinner = topRanked && topRanked.head_claimed ? topRanked : null;
      const utRow = headRows[0];
      const bestOther = ranked.find((r) => !r.is_under_test) || null;
      const margin =
        utRow.score !== null && bestOther ? utRow.score - bestOther.score : utRow.score !== null ? 1 : null;

      // 4. Probe replay (LEG B) — only repos with graphs.
      let probeOutcome = null;
      let currentWinner = null;
      const probeTargets = [];
      if (underTest.ingested_graph_name)
        probeTargets.push({
          repo_id: repoId,
          graph: underTest.ingested_graph_name
        });
      if (includeProbes) {
        for (const s of siblings) {
          if (!s.graph_name) continue;
          probeTargets.push({ repo_id: s.repo_id, graph: s.graph_name });
        }
      } else if (probeTargets.length === 0) {
        // no probes requested and under test has no graph
      }
      // #2061 phase 3 (E-7) — the SUPERSEDE. The retriever SKIPS the chunk
      // probe when a head claims: the claim is decisive for the whole search
      // set, the probe never runs, and the claimed graphs ARE the selection
      // (genieai_retriever_arangodb.py:2644 — `if ROUTE_HEADS_SUPERSEDE and
      // head_pass:`). The Lab ran its probe leg anyway, so LEG B could answer
      // a question production never asks — a fidelity gap that made every
      // scoped run measure something the deployment does not do.
      //
      // So the Lab now does what the retriever does: under the knob, a claim
      // skips the probe and the claimed heads are the selection. The row says
      // so (`supersede`), because a verdict that silently skipped a leg would
      // be indistinguishable from one that never had a probe to run.
      const graphByRepo = new Map();
      if (underTest.ingested_graph_name) graphByRepo.set(repoId, underTest.ingested_graph_name);
      for (const s of siblings) {
        if (s.graph_name) graphByRepo.set(s.repo_id, s.graph_name);
      }
      const claimedGraphs = ranked
        .filter((r) => r.head_claimed && graphByRepo.has(r.repo_id))
        .map((r) => ({
          repo_id: r.repo_id,
          graph: graphByRepo.get(r.repo_id)
        }));
      const supersedeApplied = knobs.ROUTE_HEADS_SUPERSEDE === true && claimedGraphs.length > 0;
      if (supersedeApplied) {
        currentWinner = claimedGraphs[0].repo_id;
      } else if (includeProbes && probeTargets.length) {
        const probed = await Promise.all(
          probeTargets.map(async (t) => {
            const p = await probeGraph(db, t.graph, emb.vector, knobs);
            return {
              repo_id: t.repo_id,
              graph: t.graph,
              top_scores: p.top_scores,
              error: p.error
            };
          })
        );
        probeOutcome = qualifyProbes(probed, knobs);
        currentWinner =
          probeOutcome.degraded && probeOutcome.selected.length
            ? probeOutcome.selected[0]
            : probeOutcome.selected.length
              ? probeOutcome.selected[0]
              : null;
        if (probeOutcome.degraded) currentWinner = 'degraded';
      } else if (!underTest.ingested_graph_name) {
        currentWinner = 'no-graph-under-test';
      }

      // 5. Assemble siblings (top N by head score first — the spec's
      //    sibling bound; graph-less siblings still listed, probe:null).
      const sibDetail = siblings.slice(0, siblingLimit).map((s) => {
        const row = headRows.find((h) => h.repo_id === s.repo_id);
        const pr = probeOutcome ? probeOutcome.per_repo[s.repo_id] : null;
        return {
          repo_id: s.repo_id,
          name: s.name,
          lifecycle_state: s.lifecycle_state,
          serving: s.serving,
          has_graph: !!s.graph_name,
          head_score: row ? row.score : null,
          head_rank: row ? row.head_rank : null,
          // 1-8a gate telemetry per sibling.
          forbidden_cosine: row && row.forbidden_cosine !== undefined ? row.forbidden_cosine : null,
          head_margin: row && row.head_margin !== undefined ? row.head_margin : null,
          head_claimed: !!(row && row.head_claimed),
          probe: pr
            ? {
                probed: pr.probed,
                error: pr.error,
                chunks_in_top: pr.chunks_in_top,
                qualified: probeOutcome.qualified.includes(s.repo_id)
              }
            : s.graph_name && !includeProbes
              ? {
                  probed: false,
                  error: null,
                  chunks_in_top: null,
                  qualified: null
                }
              : null
        };
      });

      const result = {
        query,
        embedded_with: (emb.model || 'unknown') + (emb.prefixed ? ' + query-instruction' : ' (no prefix)'),
        formula: typeof formula === 'string' ? formula : 'custom',
        under_test: {
          repo_id: repoId,
          name: underTest.name,
          lifecycle_state: underTest.lifecycle_state,
          has_graph: !!underTest.ingested_graph_name,
          head: {
            present: !!(underTest.head && underTest.head.vector),
            stale: !!(
              underTest.frontmatter &&
              underTest.frontmatter.updated_at &&
              underTest.head &&
              underTest.head.computed_at &&
              underTest.frontmatter.updated_at > underTest.head.computed_at
            ),
            version: underTest.head ? underTest.head.version : null,
            computed_at: underTest.head ? underTest.head.computed_at : null
          },
          head_score: utRow.score,
          head_rank: utRow.head_rank || null,
          per_field: utRow.per_field,
          // Story 1-8a/1-8b gate telemetry: does this head CLAIM the query,
          // and which condition decided (floor | veto | margin | claim).
          forbidden_cosine: utRow.forbidden_cosine !== undefined ? utRow.forbidden_cosine : null,
          head_margin: utRow.head_margin !== undefined ? utRow.head_margin : null,
          tag_veto: utRow.tag_veto || null,
          max_tag_cosine: utRow.max_tag_cosine !== undefined ? utRow.max_tag_cosine : null,
          floor_pass: !!utRow.floor_pass,
          head_claim: utRow.head_claim || null,
          head_claimed: !!utRow.head_claimed,
          probe: probeOutcome ? probeOutcome.per_repo[repoId] || null : null
        },
        siblings: sibDetail,
        // #2061 phase 3 (E-7): the SUPERSEDE state of this leg. `applied`
        // means the claim was decisive and the chunk probe was SKIPPED — the
        // retriever's behaviour, reproduced. `claimed` names the graphs the
        // selection was made of.
        supersede: {
          applied: supersedeApplied,
          claimed: claimedGraphs.map((c) => c.repo_id),
          graphs: claimedGraphs.map((c) => c.graph),
          probe_skipped: supersedeApplied
        },
        // #2061 phase 2 (E-2): the CARRIER this verdict was measured over —
        // the Evaluation Context's resolved set, or null when the Lab ran
        // against the whole deployment (which is what it always did, and what
        // the docs now say plainly).
        carrier: carrier
          ? {
              context_id: carrier.context ? carrier.context.id : null,
              context_version: carrier.context ? carrier.context.version : null,
              // The CONTEXT's hash — over its FULL frozen set: it identifies
              // the version, not the measured set (which the carrier may have
              // been narrowed to for this caller).
              context_hash: carrier.context ? carrier.context.hash : null,
              // The MEASURED set's own hash — over the repositories this run
              // actually raced. Two runs are comparable when this matches.
              measured_hash: carrier.measured_hash || null,
              repo_count: carrier.repo_ids ? carrier.repo_ids.length : 0,
              graph_count: carrier.graph_names ? carrier.graph_names.length : 0
            }
          : null,
        verdict: {
          head_routing_winner: headWinner ? headWinner.repo_id : null,
          // Gated claim (1-8a): the top scorer must ALSO clear its forbidden
          // margin — a suppressed top scorer yields winner=null.
          under_test_wins_head: !!(headWinner && headWinner.is_under_test),
          head_suppressed: !!topRanked && !topRanked.head_claimed,
          current_routing_winner: currentWinner,
          under_test_wins_current: supersedeApplied
            ? claimedGraphs.some((c) => c.repo_id === repoId)
            : !!(probeOutcome && probeOutcome.selected.includes(repoId)),
          margin,
          provenance: probeOutcome
            ? probeOutcome.degraded
              ? 'degraded'
              : probeOutcome.floor
                ? 'floor'
                : 'qualified'
            : supersedeApplied
              ? // The claim decided — the retriever never ran the probe, and
                // neither did the Lab. Say WHICH leg decided.
                'heads-supersede (probe skipped)'
              : topRanked && !topRanked.head_claimed
                ? topRanked.head_claim === 'floor'
                  ? 'head-suppressed (off-domain)'
                  : topRanked.head_claim === 'veto'
                    ? `head-suppressed (forbidden: ${topRanked.tag_veto})`
                    : 'head-suppressed (forbidden/noise)'
                : 'head-only (no graph under test)'
        },
        fidelity: {
          algorithm: 'story-1.3-replay+v2',
          // The EFFECTIVE values this run was scored under (#2061 phase 1b) —
          // resolved per run, so the record says which thresholds produced it.
          knobs
        }
      };
      span.setAttribute('okf.headtest.head_winner', result.verdict.head_routing_winner || '');
      logger.info('head-test.routing_test.done', {
        repo_id: repoId,
        head_winner: result.verdict.head_routing_winner,
        head_rank_under_test: result.under_test.head_rank,
        current_winner: String(currentWinner)
      });
      return result;
    });
  }

  /**
   * Story 1-8c — explain ONE query's gate outcome and, when it wrongly
   * CLAIMS, suggest forbidden tags that would exclude it. The teaching half
   * of the Lab loop: fail -> advice -> edit tags -> rebuild -> retest.
   * Reuses routingTest for the full verdict, then adds the suggestion.
   */
  async function explainRouting(repoId, payload = {}, opts = {}) {
    const query = typeof payload.query === 'string' ? payload.query.trim() : '';
    if (!query) {
      const err = new Error('query is required');
      err.code = 'VALIDATION_ERROR';
      err.status = 400;
      throw err;
    }
    const result = await routingTest(repoId, { query, include_probes: false, formula: payload.formula }, opts);
    const ut = result.under_test || {};
    let suggestion = { tags: [], source: 'none', reason: '' };
    if (ut.head_claimed) {
      // It claims — the interesting case. LLM proposes 1-3 kebab-case
      // forbidden tags excluding this query's subject WITHOUT excluding the
      // declared scope. Deterministic empty fallback: the UI still teaches
      // ("no forbidden tag covers this subject — consider adding one").
      let fm = null;
      try {
        fm = await frontmatterService.readFrontmatterFromRepoDoc(repoId);
      } catch (e) {
        logger.warn('head-test.explain.fm_read_failed', {
          repo_id: repoId,
          error: e.message
        });
      }
      if (fm) {
        try {
          const prompt = `A retrieval repository must NOT route the query below, but its vectorized
head currently claims it (score ${ut.head_score != null ? ut.head_score.toFixed(3) : 'n/a'},
max forbidden-tag similarity ${ut.max_tag_cosine != null ? ut.max_tag_cosine.toFixed(3) : 'n/a'}).

REPOSITORY scope — topics: ${(fm.topic || []).join(', ')}; entities: ${(fm.entity || []).join(', ')};
already forbidden: ${(fm.forbidden || []).join(', ') || '(none)'}; summary: ${fm.summary || ''}

QUERY: ${query}

Propose 1-3 NEW forbidden tags (lowercase kebab-case, each 1-3 words) that
capture what this query is about and that the repository's scope genuinely
EXCLUDES. They must not overlap the already-forbidden list and must not
exclude the repository's own topics/entities. Respond with ONLY a JSON
object: {"tags": ["...", "..."]}`;
          const resp = await frontmatterService.vllmChatCompletions([{ role: 'user', content: prompt }], {
            maxTokens: 200,
            temperature: 0.2
          });
          const content = resp.data && resp.data.choices && resp.data.choices[0] && resp.data.choices[0].message;
          const parsed = (() => {
            const m = content && content.content && content.content.match(/\{[\s\S]*\}/);
            if (!m) return null;
            try {
              return JSON.parse(m[0]);
            } catch {
              return null;
            }
          })();
          const tags = (parsed && Array.isArray(parsed.tags) ? parsed.tags : [])
            .filter((t) => typeof t === 'string' && t.trim())
            .map((t) => t.trim().toLowerCase().replace(/\s+/g, '-'))
            .filter((t) => !(fm.forbidden || []).includes(t))
            .slice(0, 3);
          // Story 1-8d — mechanical guardrail before anything reaches the UI.
          // WI-6 review round: the veto's positives were only ever wired in
          // TESTS — the production route carried none, so the poisoning guard
          // could not fire on this surface. Load the latest run's positives
          // (fail-soft: an empty list degrades the veto exactly to its
          // pre-WI-6 shape); an EXPLICIT opts.positiveQueries still wins.
          // WI-6: the claimed query IS the recovery (suppressing its subject
          // is the point), so the chip reports recovers against it.
          let guardPositives = Array.isArray(opts.positiveQueries) ? opts.positiveQueries.filter(Boolean) : null;
          if (guardPositives === null) {
            try {
              const db = await getDb();
              guardPositives = await latestRunPositives(db, repoId);
            } catch (e) {
              logger.warn('head-test.explain.positives_load_failed', {
                repo_id: repoId,
                error: e.message
              });
              guardPositives = [];
            }
          }
          const guard = await guardSuggestions(repoId, tags, {
            ...opts,
            positiveQueries: guardPositives,
            recoverQueries: [query]
          });
          suggestion = guard.accepted.length
            ? {
                tags: guard.accepted,
                rejected: guard.rejected,
                ...(guard.impacts && Object.keys(guard.impacts).length ? { impacts: guard.impacts } : {}),
                source: 'llm',
                reason: "suggested forbidden tags for this query's subject (guardrail-screened)"
              }
            : {
                tags: [],
                rejected: guard.rejected,
                source: guard.rejected.length ? 'guardrail' : 'none',
                reason: guard.rejected.length
                  ? 'every proposal was screened out by the guardrail — the query matches the declared scope'
                  : 'the model proposed no non-overlapping tags — review the query against the declared scope manually'
              };
        } catch (e) {
          logger.warn('head-test.explain.llm_failed', {
            repo_id: repoId,
            error: e.message
          });
          suggestion = {
            tags: [],
            rejected: [],
            source: 'none',
            reason:
              'the suggestion model is unreachable — no forbidden tag matches this query; consider adding one for its subject'
          };
        }
      }
    }
    return { ...result, suggestion };
  }

  // Story 1-8d — the MECHANICAL suggestion guardrail. A proposed forbidden
  // tag must not match the repository's own subject: cosine vs ANY topic/
  // entity/keyword vector at/above GUARD_SELF_SUBJECT rejects it. This exists
  // because prompt-only constraints failed in production: the 3-cycle
  // poisoning (2026-10-09) applied 'lung-cancer' — the repo's OWN entity tag
  // — and positives collapsed 7/8 -> 2/8. Near-duplicates of already-forbidden
  // tags are rejected too (nothing new to learn).
  // #2343 — floatEnv: garbage env degrades to the default (parseFloat('garbage')
  // = NaN, and every NaN >= x comparison is false — the self-subject veto and
  // the duplicate rejection silently DISABLED, the exact fail-open the epsilon
  // comment below warns about)
  const GUARD_SELF_SUBJECT = floatEnv(env.OKF_GUARD_SELF_SUBJECT, 0.55);
  const GUARD_DUPLICATE_FORBIDDEN = floatEnv(env.OKF_GUARD_DUPLICATE_FORBIDDEN, 0.9);
  // #2333 WI-2 — the removal guardrail's tolerance: a removal may not move
  // any of the rival's own positive scores down by more than this.
  // garbage env must not silently disable the guard (drop > NaN is always
  // false = every removal accepted unverified) — floatEnv degrades to the
  // default instead (the shared route-knobs parser)
  const GUARD_REMOVALS_EPSILON = floatEnv(env.OKF_GUARD_REMOVALS_EPSILON, 0.03);

  /**
   * #2337 WI-6 — the latest run's positive queries for a repo: the veto's
   * input when a caller supplies none, and the SAME loader the suite
   * service's pair leg uses (one AQL, one extraction rule). Throws — the
   * caller owns the failure posture (fail-soft [] in both surfaces).
   */
  async function latestRunPositives(db, repoId) {
    const cursor = await db.query(
      'FOR d IN okf_head_test_runs FILTER d.repo_id == @rid AND d.kind == "run" ' +
        'SORT d.created_at DESC LIMIT 1 RETURN d',
      { rid: repoId }
    );
    const runs = await cursor.all();
    return (((runs[0] && runs[0].payload) || {}).results || [])
      .filter((q) => q && q.kind === 'positive' && typeof q.query === 'string' && q.query)
      .map((q) => q.query);
  }

  /**
   * Screen candidate forbidden tags against the repo's own head vectors AND,
   * when positive test queries are supplied, against the vetoes they would
   * cause. The impact simulation is the decisive guard: a candidate that
   * would suppress even ONE gold positive test is rejected regardless of how
   * sensible its embedding looks ("cardiovascular-pharmacology" vetoes half
   * a clinical corpus at the 0.55 bar). Returns
   * {accepted: [tag], rejected: [{tag, reason}]} — accepted entries are
   * still suggestions; the curator confirms via the chip flow.
   */
  async function guardSuggestions(repoId, candidates, opts = {}) {
    const list = (Array.isArray(candidates) ? candidates : []).filter((t) => typeof t === 'string' && t.trim());
    // The veto threshold is resolved per call (#2061 phase 1b) - the guard
    // must score a candidate tag under the SAME thresholds the run used.
    const knobs = opts.knobs || routeKnobs();
    if (!list.length) return { accepted: [], rejected: [] };
    const repo = await repositoryService.getById(repoId, {
      authz: opts.authz,
      lean: true
    });
    const head = repo && repo.head;
    const ownVectors = [];
    if (head && head.per_field) {
      for (const f of POSITIVE_FIELDS) {
        if (Array.isArray(head.per_field[f])) ownVectors.push(head.per_field[f]);
      }
    }
    const existingForbidden =
      head && head.per_field && Array.isArray(head.per_field.forbidden_vectors) ? head.per_field.forbidden_vectors : [];
    const positiveQueries = Array.isArray(opts.positiveQueries) ? opts.positiveQueries.filter(Boolean) : [];
    const positiveVectors = positiveQueries.length
      ? await frontmatterService.teiEmbed(positiveQueries.map((q) => q.query || q))
      : [];
    // #2337 WI-6 — the MEASURED trade-off beside the veto: recoverQueries
    // (the victim's stolen positives — suppressing them on the rival is the
    // recovery) and silenceQueries (the rival's own positives — suppressing
    // those is the cost). Measured reject-THEN-measure (the /simplify
    // round): the embed + per-tag counts run AFTER the reject loop, so an
    // all-rejected proposal pays no measurement RTT. The counts are a
    // COUNT, never a verdict: the block above stays the hard reject; the
    // numbers ride the chip and the UI decides (warn + confirm).
    const recoverQueries = Array.isArray(opts.recoverQueries) ? opts.recoverQueries.filter(Boolean) : null;
    const silenceQueries = Array.isArray(opts.silenceQueries) ? opts.silenceQueries.filter(Boolean) : null;
    const vecs = await frontmatterService.teiEmbed(list);
    // Per-tag naming data: the repo's own topic/entity/keyword VALUES (the
    // head carries only their centroids — the naming pass needs the tags).
    const ownTags = [];
    const fm = repo.frontmatter || {};
    for (const f of POSITIVE_FIELDS) {
      for (const v of Array.isArray(fm[f]) ? fm[f] : []) ownTags.push({ field: f, value: String(v) });
    }
    const ownTagVecs = ownTags.length ? await frontmatterService.teiEmbed(ownTags.map((t) => t.value)) : [];
    const accepted = [];
    const acceptedVecs = [];
    const rejected = [];
    // present (as {} at minimum) whenever a measurement list was provided;
    // undefined on the legacy shape — toEqual treats the absent key the same
    const impacts = recoverQueries || silenceQueries ? {} : undefined;
    list.forEach((tag, i) => {
      const v = vecs && vecs[i];
      if (!Array.isArray(v)) {
        rejected.push({
          tag,
          reason: 'embedding failed — cannot verify against the repository scope'
        });
        return;
      }
      let worst = null;
      for (const ov of ownVectors) {
        const c = cosine(v, ov);
        if (c !== null && (!worst || c > worst.cosine)) worst = { cosine: c };
      }
      if (worst && worst.cosine >= GUARD_SELF_SUBJECT) {
        // Name the offending OWN TAG (2026-10-09: David read "must not match
        // the repository's own subject" as being about the forbidden list —
        // the guard actually fires against the repo's OWN topic/entity/
        // keyword tags, e.g. 'lung-cancer-treatment' vs own entity
        // 'lung-cancer'). The per_field vectors are centroids, so embed the
        // repo's own tag values once and find the closest one.
        let closest = null;
        ownTags.forEach((t, ti) => {
          const c = cosine(v, ownTagVecs[ti]);
          if (c !== null && (!closest || c > closest.cosine)) closest = { ...t, cosine: c };
        });
        const detail =
          closest && closest.cosine >= GUARD_SELF_SUBJECT
            ? ` — closest own tag: ${closest.field} "${closest.value}" (${closest.cosine.toFixed(2)})`
            : '';
        rejected.push({
          tag,
          reason: `too close to the repository's own subject (similarity ${worst.cosine.toFixed(2)} >= ${GUARD_SELF_SUBJECT})${detail}`
        });
        return;
      }
      // Veto-impact simulation — the 2026-10-09 poisoning guard.
      if (positiveVectors.length) {
        const killed = [];
        positiveVectors.forEach((qv, qi) => {
          const c = cosine(v, qv);
          if (c !== null && c >= knobs.ROUTE_FORBIDDEN_TAG_MAX)
            killed.push(positiveQueries[qi].query || positiveQueries[qi]);
        });
        if (killed.length) {
          rejected.push({
            tag,
            reason: `would suppress ${killed.length} positive test${killed.length > 1 ? 's' : ''} (e.g. "${String(killed[0]).slice(0, 60)}")`
          });
          return;
        }
      }
      let dup = null;
      for (const fv of existingForbidden) {
        const c = fv && Array.isArray(fv.vector) ? cosine(v, fv.vector) : null;
        if (c !== null && (dup === null || c > dup)) dup = c;
      }
      if (dup !== null && dup >= GUARD_DUPLICATE_FORBIDDEN) {
        rejected.push({
          tag,
          reason: 'already covered by an existing forbidden tag'
        });
        return;
      }
      accepted.push(tag);
      acceptedVecs.push(v);
    });
    if (impacts && acceptedVecs.length) {
      const measureTexts = [].concat(recoverQueries || [], silenceQueries || []).map((q) => q.query || q);
      const measureVectors = measureTexts.length ? await frontmatterService.teiEmbed(measureTexts) : [];
      // a side whose vectors did not all embed is OMITTED — a partial count
      // understates the danger (or overstates the gain), so the chip renders
      // no number it cannot stand behind (the honest-gap rule)
      const sideCount = (tagVec, queries, offset) => {
        if (!queries) return null; // the side was never requested
        if (!queries.length) return 0; // nothing to recover/silence — measured trivially
        let n = 0;
        for (let i = 0; i < queries.length; i++) {
          const qv = measureVectors[offset + i];
          if (!Array.isArray(qv)) return null; // the pass was partial — the side is out
          const c = cosine(tagVec, qv);
          if (c === null) return null; // uncomparable (dimension drift) — same honest gap
          if (c >= knobs.ROUTE_FORBIDDEN_TAG_MAX) n += 1;
        }
        return n;
      };
      const recoversOffset = recoverQueries ? recoverQueries.length : 0;
      if (measureTexts.length) {
        const missing = measureVectors.filter((v) => !Array.isArray(v)).length;
        if (missing > 0) {
          logger.warn('head-test.guard_impacts.partial_embeddings', {
            requested: measureTexts.length,
            missing
          });
        }
      }
      // accepted and acceptedVecs are index-aligned by construction (one
      // push per accepted tag, in order)
      acceptedVecs.forEach((v, idx) => {
        const tag = accepted[idx];
        const impact = {};
        const rec = sideCount(v, recoverQueries, 0);
        const sil = sideCount(v, silenceQueries, recoversOffset);
        if (rec !== null) impact.recovers = rec;
        if (sil !== null) impact.silences = sil;
        if (impact.recovers !== undefined || impact.silences !== undefined) impacts[tag] = impact;
      });
    }
    return { accepted, rejected, impacts };
  }

  /**
   * #2333 WI-2 — the REMOVAL guardrail: each proposed drop (a topic/entity
   * value) is simulated as the ONLY change against the rival's head, and the
   * simulation NEVER WRITES — buildVectorizedHead persists the head it
   * builds, so the virtual heads are computed arithmetically: a field
   * centroid is the plain mean of that field's tag vectors (the field weight
   * cancels inside averageVectors), and the head vector is the
   * default-weight average over the present fields (FIELD_RANGES — ONE
   * source, exported by frontmatter-service). Both sides of every
   * current-vs-virtual delta embed in ONE fresh pass (mixing embedding
   * generations would measure model drift, not the removal's effect); the
   * fields a removal cannot touch ride their STORED centroids unchanged. The
   * rival positives embed through embedQueryBatch — anything that simulates
   * the gate must embed like the gate (1-8g-b). A positive whose head score
   * drops more than OKF_GUARD_REMOVALS_EPSILON rejects THAT removal, with
   * the degraded query named. A removal whose field/value is absent from the
   * rival's frontmatter is rejected structurally; a value that survives every
   * check with no positive measuring a degradation is accepted.
   */
  async function guardRemovals(repoId, removals, opts = {}) {
    const accepted = [];
    const rejected = [];
    const valid = [];
    // the wrong-FIELD rejections are structural — they need no repo access,
    // and an empty proposal short-circuits BEFORE any repo or TEI call (the
    // guardSuggestions sibling contract)
    const wanted = [];
    for (const item of Array.isArray(removals) ? removals : []) {
      if (!item || typeof item.field !== 'string' || typeof item.value !== 'string') continue;
      if (!GUARD_REMOVABLE_FIELDS.includes(item.field)) {
        rejected.push({
          field: item.field,
          value: item.value,
          reason: 'only topic/entity removals are proposed — the forbidden list is untouchable'
        });
        continue;
      }
      wanted.push(item);
    }
    if (!wanted.length) return { accepted, rejected };
    // the same authz pre-gate every admin repo action uses (anti-enumeration)
    const repo = await repositoryService.getById(repoId, {
      authz: opts.authz,
      lean: true
    });
    const head = repo && repo.head;
    // a rival without a usable head (never rebuilt, or a corrupt older one)
    // cannot be simulated against: an undefined dim would shrink the
    // accumulator and silently accept everything via cosine null mismatches
    if (!head || !Number.isInteger(head.dim) || head.dim < 1) {
      for (const item of wanted) {
        rejected.push({
          field: item.field,
          value: item.value,
          reason: 'repository has no usable routing head — cannot verify the removal'
        });
      }
      return { accepted, rejected };
    }
    // one read of the stored frontmatter for the whole guard (the sibling
    // guardSuggestions hoists it the same way)
    const fm = fmOf(repo);
    for (const item of wanted) {
      const values = Array.isArray(fm[item.field]) ? fm[item.field] : [];
      // EXACT match: the removal names a stored value verbatim (the prompt
      // says "EXACTLY as they appear"), and a duplicated value means ONE
      // occurrence — a case-insensitive find would alias two stored
      // spellings onto the first and simulate dropping the wrong tag
      const stored = values.map((v) => String(v)).find((v) => v === item.value.trim());
      if (!stored) {
        rejected.push({
          field: item.field,
          value: item.value,
          reason: "not one of the repository's " + item.field + ' tags'
        });
        continue;
      }
      valid.push({ field: item.field, value: stored });
    }
    if (!valid.length) return { accepted, rejected };
    // ONE fresh embedding pass over every affected field's values — and the
    // rival-positives pass rides the same Promise.all (the two are
    // independent; one round-trip of added latency instead of two)
    const affected = [...new Set(valid.map((v) => v.field))];
    const embedTexts = [];
    for (const f of affected) {
      for (const v of Array.isArray(fm[f]) ? fm[f] : []) embedTexts.push(String(v));
    }
    const positives = (Array.isArray(opts.positiveQueries) ? opts.positiveQueries : [])
      .filter(Boolean)
      .map((q) => q.query || q);
    const [fieldVecs, posBatch] = await Promise.all([
      frontmatterService.teiEmbed(embedTexts),
      positives.length ? embedQueryBatch(positives) : Promise.resolve({ vectors: [] })
    ]);
    const tagged = [];
    let ti = 0;
    for (const f of affected) {
      const fieldValues = Array.isArray(fm[f]) ? fm[f] : [];
      let nullCount = 0;
      for (const v of fieldValues) {
        const vec = fieldVecs && Array.isArray(fieldVecs[ti]) ? fieldVecs[ti] : null;
        if (!vec) nullCount += 1;
        tagged.push({ field: f, value: String(v), vector: vec });
        ti += 1;
      }
      // a PARTIALLY failed pass yields a centroid over the embeddable subset
      // while the stored head was built over ALL values — measurable, but
      // never silently: the log names the field and the dropped count
      if (nullCount > 0 && nullCount < fieldValues.length) {
        logger.warn('head-suite.guard_removals.partial_embeddings', {
          repo_id: repoId,
          field: f,
          dropped: nullCount,
          total: fieldValues.length
        });
      }
    }
    // the centroid + combine primitives ARE the production arithmetic
    // (frontmatter-service's averageVectors + buildVectorizedHead's combine
    // step): the simulation measures the routing function a real rebuild
    // computes, and the two cannot drift apart. centroidOf only pre-filters
    // partially-failed embeddings the persisted build never sees.
    const centroidOf = (rows) =>
      averageVectors(
        rows.filter((r) => Array.isArray(r.vector)),
        1
      );
    const headFrom = (centroids) => combinePerFieldVectors(centroids);
    const baseline = {};
    for (const f of POSITIVE_FIELDS) {
      baseline[f] = affected.includes(f)
        ? centroidOf(tagged.filter((t) => t.field === f))
        : head && head.per_field
          ? head.per_field[f] || null
          : null;
    }
    const baseHead = headFrom(baseline);
    // the per-positive baseline scores are loop-invariant — computed once
    // and shared by the per-item and joint scans
    const baseScores = positives.map((q, i) => {
      const qv = posBatch && posBatch.vectors && posBatch.vectors[i];
      return Array.isArray(qv) && Array.isArray(baseHead) ? cosine(baseHead, qv) : null;
    });
    // an unembeddable affected field (or head) leaves every check
    // unverified — the loop rejects instead of silently accepting
    const unverifiable = affected.some((f) => !Array.isArray(baseline[f])) || !Array.isArray(baseHead);
    // the degradation scan is ONE routine shared by the per-item and joint
    // passes (worst positive drop vs the precomputed baseline scores), so a
    // change to the drop criterion lands in both verdicts at once
    const worstDrop = (virtHead) => {
      let worst = null;
      for (let i = 0; i < positives.length; i += 1) {
        const cur = baseScores[i];
        if (cur === null) continue; // an unembeddable positive leaves its check unverified — the honest gap
        const virt = cosine(virtHead, posBatch.vectors[i]);
        if (virt === null) continue;
        const drop = cur - virt;
        if (drop > GUARD_REMOVALS_EPSILON && (!worst || drop > worst.drop)) worst = { drop, query: positives[i] };
      }
      return worst;
    };
    const degradeReason = (worst, joint) =>
      (joint ? 'the removals jointly degrade the rival’s own positive "' : 'would degrade the rival’s own positive "') +
      String(worst.query).slice(0, 60) +
      '" (score drop ' +
      worst.drop.toFixed(2) +
      ' > ' +
      GUARD_REMOVALS_EPSILON +
      (joint ? ') — apply fewer at once' : ')');
    for (const item of valid) {
      // the virtual centroid of THIS field only — the other affected field
      // stays at its baseline (a cross-field mean would measure a routing
      // function production never computes); exact match: a duplicated
      // stored value simulates removing ONE occurrence, the real edit's size
      const remaining = tagged.filter((t) => t.field === item.field && t.value !== item.value);
      const virtHead = headFrom({
        ...baseline,
        [item.field]: centroidOf(remaining)
      });
      if (unverifiable || !Array.isArray(virtHead)) {
        rejected.push({
          field: item.field,
          value: item.value,
          reason: 'embedding failed — cannot verify the removal’s impact'
        });
        continue;
      }
      const worst = worstDrop(virtHead);
      if (worst) {
        rejected.push({
          field: item.field,
          value: item.value,
          reason: degradeReason(worst, false)
        });
      } else {
        accepted.push({ field: item.field, value: item.value });
      }
    }
    // the JOINT pass: two individually-safe removals can together swing a
    // positive past epsilon — one extra headFrom over every accepted item at
    // once (no new embedding; the same fresh pass), and a joint degradation
    // refuses the WHOLE set with the reason. The applying admin approves a
    // set, so the set is what must be measured before it ships.
    if (accepted.length) {
      const jointRemaining = tagged.filter((t) => !accepted.some((a) => a.field === t.field && a.value === t.value));
      const jointCentroids = {};
      for (const f of affected) {
        jointCentroids[f] = centroidOf(jointRemaining.filter((t) => t.field === f));
      }
      const jointHead = headFrom({ ...baseline, ...jointCentroids });
      const jointWorst = Array.isArray(jointHead) ? worstDrop(jointHead) : null;
      if (jointWorst) {
        const jointReason = degradeReason(jointWorst, true);
        return {
          accepted: [],
          rejected: rejected.concat(accepted.map((a) => ({ ...a, reason: jointReason })))
        };
      }
    }
    return { accepted, rejected };
  }
  return {
    rebuildHead,
    routingTest,
    loadSiblings,
    explainRouting,
    guardSuggestions,
    guardRemovals,
    latestRunPositives,
    embedQuery,
    embedQueryBatch,
    // test surface — ONLY the helpers the specs actually drive; everything
    // else is exercised through the public rebuildHead/routingTest/explainRouting
    // boundaries.
    _internals: {
      scoreHead,
      qualifyProbes,
      queryInstructionFor
    }
  };
}

module.exports = { createHeadTest };
