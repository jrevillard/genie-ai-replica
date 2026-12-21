/**
 * services/topic-link-authoring-service.js
 *
 * WHOLE-CORPUS TOPIC LINK AUTHORING (Story 1-8g-p).
 *
 * David's directive (2026-10-11): "you must recognize that this is a generic
 * feature and not just for el-salvador farming. If I give you a bunch of files
 * with similar characteristics but for example, related to the planets in the
 * solar system and astrophysics... I still expect the code to cross-link the
 * topics etc. This processing must be the same and available across the both
 * the wizard and the editor."
 *
 * WHY THIS EXISTS: `producer-service.resolveCrossFileLinks` only RESOLVES
 * markdown links that already exist in the source text. A corpus of bulletins
 * that never cites itself imports with ZERO cross-links (live: 586/587 El
 * Salvador concepts), so the editor graph is an empty star-field and the
 * ingest graph has no author edges to traverse. This service authors the
 * missing edges.
 *
 * DOMAIN AGNOSTICISM — the whole design carries no lexicon, no seed words, no
 * language assumption and no per-domain branching:
 *   MAP     candidate pairs come from INVERTED-INDEX TOKEN OVERLAP over
 *           (title + summary + labels + tags) — pure statistics, so it behaves
 *           identically for bean varieties, asteroids or tax statutes. The LLM
 *           only VERIFIES and TYPES the candidates the index produced.
 *   REDUCE  self-loops, dangling targets, duplicates and already-present links
 *           are dropped; fan-out is capped. A fixed, domain-neutral relation
 *           vocabulary keeps the result structured.
 *   WRITE   `frontmatter.links[]` via `patchConceptFields` — the born-right
 *           channel that survives body edits and feeds BOTH the editor graph
 *           projection and the ingest graph.
 *
 * IDEMPOTENT BY CONSTRUCTION: reduce drops any pair already present in the
 * source concept's links[], so a re-run adds only genuinely new edges and the
 * second run writes nothing.
 *
 * FAIL-SOFT: every stage degrades rather than throws into the caller. The
 * wizard import must never block on the LLM (same contract as
 * llm-curation-service), and the editor run records the error on its progress
 * channel instead of 500-ing.
 *
 * Env knobs (see `env` §15 / deploy parity):
 *   OKF_TOPIC_LINK_ENABLED           1 (default) | 0 — import-time pass
 *   OKF_TOPIC_LINK_BATCH             concepts per LLM call (default 8)
 *   OKF_TOPIC_LINK_LANES             concurrent LLM calls (default 4)
 *   OKF_TOPIC_LINK_MAX_PER_CONCEPT   fan-out cap per source (default 6)
 *   OKF_TOPIC_LINK_NEIGHBORS         candidate neighbours per concept (default 12)
 *   OKF_TOPIC_LINK_SNIPPET_CHARS     body chars fed to the LLM (default 700)
 *   OKF_TOPIC_LINK_CATALOG_CAP       max candidate rows in one prompt (default 60)
 *   OKF_TOPIC_LINK_MAX_TOKENS        completion budget per call (default 2000)
 *   OKF_TOPIC_LINK_TIMEOUT_MS        per-call timeout (default 60000)
 *
 * RESUMABLE (#2196): a whole-corpus pass on a 10k-concept repository is 1,002
 * assistant calls — 1 to 3 hours. Killed at batch 900, the first draft
 * re-burned all 900 calls: the batching is deterministic, so a re-run batches
 * identically, but nothing recorded WHICH batches had already been asked.
 * The run state now carries a CURSOR — the batches that are done — and a
 * restart skips them. The cursor is content-addressed (a hash of the batch's
 * concept ids), so a corpus that changed under the run invalidates the cursor
 * instead of silently skipping the wrong batches.
 *
 * The fail-soft tally is surfaced, not silent (#2196): a failed or
 * unparseable batch is skipped, and the concepts in it end the run with no
 * links. The run state, the audit row and the UI all carry
 * {batches_failed, concepts_unlinked}.
 */

// `crypto` is a Node global — the module is required under a distinct name
// (the same spelling evaluation-context-service.js uses).
const nodeCrypto = require('crypto');
const os = require('os');
const dbService = require('../shared-lib/db-connection-service');
const { logger } = require('../shared-lib/logger');
const { parsePositiveInt } = require('../shared-lib/validation-utils');
const modelCache = require('./vllm-model-cache');
const { writeAudit } = require('./audit-service');

const { withSpan } = require('../shared-lib/tracing');
// The canonical lane pool (2026-11-14) — this file's own copy was one of the
// four legacy duplicates the pool module's header names, and migrating it here
// is what gives the batch INDEX the resume cursor needs.
const { runPool } = require('../src/domain/run-pool');
const { loadConceptMeta } = require('../src/host/http/lib/concept-meta-loader');
// The in-process reservation gate (the repo's ONE async-job gate). This
// file's own Set was a fresh copy of the check-then-set pattern the gate
// module's header names — and the gate re-checks SYNCHRONOUSLY after the
// caller's awaited pre-checks, which is exactly what a second start must not
// slip through.
const { AsyncJobGate } = require('../src/domain/import/async-job-gate');

/**
 * The relation vocabulary. Every entry is a domain-neutral predicate: it says
 * something true about ANY subject matter (an asteroid and a legal procedure
 * can both be `is_a`, `part_of` or `compared_in`). Chosen so a curator can
 * read the graph and understand the edge without opening either document.
 */
const LINK_TYPES = ['related_to', 'is_a', 'part_of', 'variant_of', 'affects', 'caused_by', 'compared_in', 'same_as'];

const DEFAULT_BATCH = parseInt(process.env.OKF_TOPIC_LINK_BATCH, 10) || 8;
const DEFAULT_LANES = parseInt(process.env.OKF_TOPIC_LINK_LANES, 10) || 4;
const DEFAULT_MAX_PER_CONCEPT = parseInt(process.env.OKF_TOPIC_LINK_MAX_PER_CONCEPT, 10) || 6;
const DEFAULT_NEIGHBORS = parseInt(process.env.OKF_TOPIC_LINK_NEIGHBORS, 10) || 12;
const DEFAULT_SNIPPET_CHARS = parseInt(process.env.OKF_TOPIC_LINK_SNIPPET_CHARS, 10) || 700;
const DEFAULT_CATALOG_CAP = parseInt(process.env.OKF_TOPIC_LINK_CATALOG_CAP, 10) || 60;
const MAX_TOKENS = parseInt(process.env.OKF_TOPIC_LINK_MAX_TOKENS, 10) || 2000;
const TIMEOUT_MS = parseInt(process.env.OKF_TOPIC_LINK_TIMEOUT_MS, 10) || 60000;

/** Progress writes are throttled — a repo-wide pass patches the same doc hundreds
 * of times; one write per interval keeps the UI live without the write storm. */
const PROGRESS_WRITE_MIN_MS = 2000;

/** Generic English stopwords. Not a domain lexicon — these carry no subject
 * meaning in ANY corpus, so removing them sharpens overlap for every domain. */
const STOPWORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'from',
  'that',
  'this',
  'these',
  'those',
  'are',
  'was',
  'were',
  'has',
  'have',
  'had',
  'been',
  'being',
  'its',
  'their',
  'there',
  'here',
  'they',
  'them',
  'then',
  'than',
  'into',
  'onto',
  'over',
  'under',
  'about',
  'also',
  'such',
  'other',
  'when',
  'where',
  'which',
  'while',
  'will',
  'can',
  'may',
  'not',
  'but',
  'you',
  'your',
  'use',
  'using',
  'used',
  'per',
  'via',
  'all',
  'any',
  'how',
  'what',
  'does',
  'must',
  'should',
  'each',
  'more',
  'most',
  'some',
  'only',
  'same',
  'very',
  'well',
  'one',
  'two'
]);

const norm = (v) =>
  String(v || '')
    .replace(/^concepts\//, '')
    .replace(/\.md$/i, '')
    .trim();

function enabled() {
  return process.env.OKF_TOPIC_LINK_ENABLED !== '0';
}

/** Concept → the token set used for overlap scoring. Tokens come from the
 * authored/curated surface only (title, summary, labels, tags) — never the
 * body, which is long and domain-noisy. */
function tokensFor(c) {
  const text = [c.title, c.summary, (c.labels || []).join(' '), (c.tags || []).join(' ')]
    .filter(Boolean)
    .join(' \n ')
    .toLowerCase();
  const raw = String(text).match(/[a-z0-9]{3,}/g) || [];
  const out = new Set();
  for (const t of raw) if (!STOPWORDS.has(t)) out.add(t);
  return out;
}

/**
 * Candidate generation — INVERTED INDEX + IDF-weighted overlap. Pure; no DB.
 *
 * A pairwise all-vs-all scan is O(N²) and would crawl on a 1000-concept repo;
 * the inverted index only scores pairs that actually SHARE a token, which is
 * the set we care about anyway. Tokens that occur in most documents (a corpus
 * with 900 maize bulletins all says "maize") get a low IDF weight so they do
 * not make every pair look related — the per-term weighting is what makes this
 * work for templated corpora AND for prose corpora alike.
 *
 * @returns {Map<string, string[]>} concept_id → top-k neighbour ids (score desc)
 */
function buildNeighborIndex(concepts, k = DEFAULT_NEIGHBORS) {
  const postings = new Map(); // token -> concept ids
  const perDoc = new Map(); // concept id -> Set<token>
  const N = concepts.length;
  for (const c of concepts) {
    const id = norm(c.concept_id);
    const toks = tokensFor(c);
    perDoc.set(id, toks);
    for (const t of toks) {
      if (!postings.has(t)) postings.set(t, []);
      postings.get(t).push(id);
    }
  }
  const idf = (t) => Math.log(1 + N / (1 + (postings.get(t) || []).length));
  const out = new Map();
  for (const [id, toks] of perDoc) {
    const scores = new Map();
    for (const t of toks) {
      const w = idf(t);
      for (const other of postings.get(t)) {
        if (other === id) continue;
        scores.set(other, (scores.get(other) || 0) + w);
      }
    }
    out.set(
      id,
      [...scores.entries()]
        .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
        .slice(0, Math.max(1, k))
        .map((e) => e[0])
    );
  }
  return out;
}

/** vLLM chat call — mirrors llm-curation-service.callVllm (endpoint/bearer
 * normalization + strict JSON) so both curation passes behave identically. */
async function callVllm(messages, { timeoutMs = TIMEOUT_MS } = {}) {
  // The opt-in gate: compose ships VLLM_ENDPOINT empty (the OKF LLM legs
  // stay off until a deployment names the endpoint).
  // No endpoint at all = the deliberate opt-out (compose ships it empty):
  // the shared gate owner raises the closed-gate error.
  const rawBase = modelCache.requireOptedInBase();
  // Model id under the !631 policy (services/vllm-model-cache.js): pin ->
  // /v1/models discovery -> loud ModelDiscoveryError (#1181). The probe
  // shares the call budget; the chat call gets what is left of it.
  const resolved = await modelCache.resolveDeploymentModel({
    baseUrl: rawBase,
    apiKey: modelCache.deploymentKey(),
    budgetMs: timeoutMs
  });
  const model = resolved.model;
  const chatTimeoutMs = resolved.remainingMs;
  const headers = {};
  const apiKey = modelCache.deploymentKey(); // the same read the probe uses
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  // DW-437 (round 21): the last named straggler — this used to POST with raw
  // axios while every other LLM leg rode adaptiveChatCompletion's param
  // negotiation (a 400 that names a param drops exactly that param) and
  // budget ladder. Same URL rule, same body — one client, not four.
  const r = await require('./adaptive-llm-call').adaptiveChatCompletion({
    // Shared URL rule (src/domain/model-config/llm-url.js) — versioned base or bare host.
    url: require('../src/domain/model-config/llm-url').openAiChatUrl(rawBase),
    headers,
    body: {
      model,
      messages,
      temperature: 0.0,
      max_tokens: MAX_TOKENS,
      response_format: { type: 'json_object' }
    },
    timeoutMs: chatTimeoutMs,
    // THIS SINGLE CALL may not hold the wire past the budget it was
    // granted (#1725); the outer retry loop re-grants per attempt, so this
    // is per-call, not per-phase.
    budgetMs: chatTimeoutMs
  });
  return (r.data?.choices?.[0]?.message?.content || '').trim();
}

/**
 * The MAP prompt. The subject domain is stated as ARBITRARY and the relation
 * vocabulary is fixed, so the same prompt authors cross-links for beans,
 * asteroids or statutes with no code change.
 */
/**
 * Build the MAP prompt.
 *
 * SHORT HANDLES, not concept ids (live probe 2026-10-11). Concept ids are long
 * slugs — `122-manejo-agroecologico-del-gusano-cogollero-del-maiz-en-me-sec1`
 * is ~20 tokens — and every link repeats BOTH ids. At 8 concepts x 6 links
 * that is ~2000 tokens of pure identifier, which blew the completion budget:
 * the first live run came back `finish_reason: length` with the JSON truncated
 * mid-string (Unterminated string at position 4119). The model then spends the
 * whole pass unparseable.
 *
 * So the prompt hands out D1..Dn / P1..Pm handles and the REDUCE stage maps
 * them back. A handle is 3 tokens; the ids never leave the process. The
 * response is still tolerant of a raw id (models sometimes echo one), so a
 * stray echo degrades to a dangling drop rather than an exception.
 */
function buildLinkMapPrompt(batch, catalog) {
  const handles = new Map(); // handle -> concept_id (documents AND catalogue)
  const docHandles = new Map(); // handle -> concept_id (the batch's OWN documents)
  const docs = batch
    .map((c, i) => {
      const h = `D${i + 1}`;
      handles.set(h, c.concept_id);
      docHandles.set(h, c.concept_id);
      const snippet = String(c.body || c.summary || '')
        .replace(/\s+/g, ' ')
        .slice(0, DEFAULT_SNIPPET_CHARS);
      return `- ${h}: ${c.title || c.concept_id}\n  excerpt: ${snippet}`;
    })
    .join('\n');
  const cands = catalog.length
    ? catalog
        .map((c, i) => {
          const h = `P${i + 1}`;
          handles.set(h, c.concept_id);
          return `- ${h}: ${c.title || c.concept_id}`;
        })
        .join('\n')
    : '(none)';
  const system =
    'You link documents in a knowledge base whose subject domain is arbitrary — ' +
    'agriculture, astronomy, law, engineering, or anything else. You never assume a domain. ' +
    'Answer with STRICT JSON only, in exactly this shape: ' +
    '{"links": [{"from": "<handle>", "to": "<handle>", "type": "<relation>", "label": "<phrase>"}]}. ' +
    `"from" MUST be a D handle (a document being linked) and "to" MUST be a D or P handle — ` +
    'never invent a handle, never use any other identifier. ' +
    `The "type" MUST be one of ${JSON.stringify(LINK_TYPES)}. ` +
    'Rules: (1) never link a document to itself; (2) link a pair ONLY when a reader of one ' +
    'would genuinely want to follow the link to the other to understand it — they share a subject, ' +
    'one qualifies or constrains the other, one is a case or instance of the other, or they are ' +
    'worth setting side by side; (3) prefer the most SPECIFIC relation type that is true over the ' +
    'generic "related_to"; (4) at most 4 links per document, and never more than 2 to the same ' +
    'target; (5) "label" is at most 4 words naming the relation. ' +
    'Return {"links": []} when nothing genuinely relates.';
  const user = `Documents:\n${docs}\n\nCandidate link targets:\n${cands}`;
  return {
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user }
    ],
    handles,
    // The SOURCE handles alone. A proposal's source MUST be one of this
    // batch's documents — the prompt says so, and the reduce stage depends on
    // it: with a catalogue concept allowed as a source, ONE concept could be
    // proposed from SEVERAL batches (the catalogues overlap), which breaks
    // the per-source fan-out cap and puts two lanes on the same concept.
    docHandles
  };
}

/**
 * Resolve a handle (or a raw concept id the model echoed back) to a real
 * concept id. Tolerant by design: an unresolvable value returns null and the
 * reduce stage drops it as a dangling target — the same fate as a hallucinated
 * id, which is the correct outcome either way.
 */
function resolveHandle(value, handles) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  if (handles.has(raw)) return handles.get(raw);
  const direct = norm(raw);
  for (const id of handles.values()) if (norm(id) === direct) return id;
  return null;
}

/**
 * Deal concepts into batches that SPAN documents.
 *
 * A segmented import produces many concepts per source file (`…-sec1`, `…-sec2`,
 * …), and sorting by id put seven siblings of one bulletin in the first batch
 * (live probe). That spends the pass on intra-document edges and starves the
 * cross-document linking the feature exists for. Round-robin dealing across
 * source documents keeps every batch representative — and it stays
 * deterministic, so a re-run batches identically.
 */
function buildBatches(concepts, size) {
  const bySource = new Map();
  for (const c of concepts) {
    // The source document is the id without its segment suffix — the producer
    // mints `<slug>-secN` per section. Fall back to the whole id.
    const key = String(c.concept_id).replace(/-sec\d+$/i, '');
    if (!bySource.has(key)) bySource.set(key, []);
    bySource.get(key).push(c);
  }
  const groups = [...bySource.values()];
  const batches = [];
  for (let i = 0; i < groups.length; i += size) {
    // Deal one from each source group per batch before starting a second round.
    const batch = [];
    for (const g of groups) {
      const idx = i + (batch.length % Math.max(1, Math.ceil(groups.length / size)));
      if (g[idx]) batch.push(g[idx]);
      if (batch.length >= size) break;
    }
    if (batch.length) batches.push(batch);
  }
  // Any group longer than what the deal above consumed (a single document with
  // more sections than the batch size) is appended in order — never dropped.
  const seen = new Set(batches.flat().map((c) => c.concept_id));
  const overflow = concepts.filter((c) => !seen.has(c.concept_id));
  for (let i = 0; i < overflow.length; i += size) {
    const chunk = overflow.slice(i, i + size);
    if (chunk.length) batches.push(chunk);
  }
  return batches;
}

/**
 * REDUCE — the safety net. Everything an LLM can get wrong is dropped HERE,
 * deterministically, before a single write: self-loops, targets that are not
 * in this repo (dangling), duplicates within the batch, pairs that already
 * exist (idempotency), and over-cap fan-out.
 *
 * Pure — no DB, no LLM. Exported for unit tests.
 *
 * @param {object} args
 * @param {Array<{concept_id:string,title:string,links?:Array}>} args.concepts
 *   every live concept of the repo (the id set is the dangling authority)
 * @param {Array<{from:string,to:string,type?:string,label?:string}>} args.proposals
 * @param {number} [args.maxPerConcept]
 * @returns {{plan: Map<string, Array<{to_concept_id:string,label:string,type:string}>>, stats: object}}
 */
/**
 * The reduce's counters — ONE shape.
 *
 * The per-batch reduce and the pass's accumulator must agree on the keys:
 * the merge loop sums the ACCUMULATOR's keys, so a counter that exists in
 * one and not the other is silently dropped from the summary.
 */
function emptyReduceStats() {
  return {
    proposed: 0,
    kept: 0,
    self_loops: 0,
    dangling: 0,
    duplicates: 0,
    already_linked: 0,
    over_cap: 0,
    unknown_from: 0
  };
}

function reduceProposals({ concepts, proposals, maxPerConcept = DEFAULT_MAX_PER_CONCEPT, index = null }) {
  const cap = Math.max(1, maxPerConcept);
  let byId;
  let existing; // id -> Set of already-linked target ids
  if (index) {
    // The caller reduces ONCE PER BATCH, and the corpus does not change
    // mid-pass — so the id and links maps are built once and reused. The
    // per-batch reduce is then as cheap as the global one.
    byId = index.byId;
    existing = index.existing;
  } else {
    // The SAME index builder the per-batch path uses. The "already linked"
    // authority must exist in ONE place: if the target-id extraction is
    // corrected in one copy, the reduce stage and the index stage disagree
    // about what counts as already-linked, and the idempotency guarantee
    // silently weakens.
    ({ byId, existing } = buildReduceIndex(concepts));
  }
  const stats = emptyReduceStats();
  // Bucket by source first so the cap is applied per source, deterministically.
  const buckets = new Map(); // from -> Map<to, {label,type,order}>
  for (const p of proposals || []) {
    stats.proposed += 1;
    const from = norm(p && p.from);
    const to = norm(p && p.to);
    if (!byId.has(from)) {
      stats.unknown_from += 1;
      continue;
    }
    if (!to || to === from) {
      stats.self_loops += 1;
      continue;
    }
    if (!byId.has(to)) {
      stats.dangling += 1;
      continue;
    }
    if (existing.get(from).has(to)) {
      stats.already_linked += 1;
      continue;
    }
    if (!buckets.has(from)) buckets.set(from, new Map());
    const b = buckets.get(from);
    if (b.has(to)) {
      stats.duplicates += 1;
      continue;
    }
    const type = LINK_TYPES.includes(p.type) ? p.type : 'related_to';
    const label =
      String(p.label || '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 60) || (byId.get(to).title || to).slice(0, 60);
    b.set(to, { to_concept_id: to, label, type });
  }
  // Cap with a deterministic order: specific relations first (the generic
  // "related_to" is the weakest signal), then by target id for stability across
  // runs — an unstable cap would make a re-run write different edges.
  const typeRank = (t) => (t === 'related_to' ? 1 : 0);
  const plan = new Map();
  for (const [from, b] of buckets) {
    const entries = [...b.values()].sort(
      (x, y) => typeRank(x.type) - typeRank(y.type) || x.to_concept_id.localeCompare(y.to_concept_id)
    );
    if (entries.length > cap) stats.over_cap += entries.length - cap;
    plan.set(from, entries.slice(0, cap));
    stats.kept += Math.min(entries.length, cap);
  }
  return { plan, stats };
}

/**
 * The id/links maps the reduce stage needs — built ONCE per pass and reused
 * by every per-batch reduce (the corpus does not change mid-pass).
 *
 * @param {Array<{concept_id:string,links?:Array}>} concepts
 * @returns {{byId: Map<string, object>, existing: Map<string, Set<string>>}}
 */
function buildReduceIndex(concepts) {
  const byId = new Map();
  const existing = new Map();
  for (const c of concepts || []) {
    const id = norm(c.concept_id);
    byId.set(id, c);
    const have = new Set();
    for (const l of Array.isArray(c.links) ? c.links : []) {
      const t = norm(l && (l.to_concept_id || l.target));
      if (t) have.add(t);
    }
    existing.set(id, have);
  }
  return { byId, existing };
}

/**
 * The BATCH KEY — the content address of a batch (#2196).
 *
 * The cursor records which batches are done. It cannot record an index alone:
 * the batching depends on the WHOLE corpus (the source-document grouping and
 * the neighbour catalog), so if a concept was added or removed between the
 * interrupted run and the restart, "batch 900" is a DIFFERENT set of concepts
 * and skipping it would silently drop a batch that was never asked.
 *
 * The key is a hash of the batch's concept ids — so it changes exactly when
 * the batch's membership changes. A corpus that moved under the run makes
 * every key mismatch, the cursor matches nothing, and the pass re-runs in
 * full: the SAFE direction (a re-run costs LLM calls; a wrong skip costs
 * links nobody ever asked for).
 *
 * @param {Array<{concept_id: string}>} batch
 * @returns {string} a short, stable key
 */
function batchKey(batch) {
  const ids = batch.map((c) => c.concept_id).join('\n');
  return nodeCrypto.createHash('sha1').update(ids).digest('hex').slice(0, 12);
}

/**
 * The RESUME CURSOR — which batches are DONE (#2196).
 *
 * Shape: `{ through, batches }`.
 *   `through` — the contiguous PREFIX of done batches (the pool dispatches in
 *     order, so the completed set is a prefix plus a narrow in-flight
 *     window). It is the counter the operator sees ("900 of 1002 were already
 *     done"), and it is DERIVED from `batches`, never trusted from the store.
 *   `batches` — EVERY done batch, as `[index, key]` pairs. The key is the
 *     batch's CONTENT address (the hash of its concept ids).
 *
 * WHY THE KEY IS PER BATCH AND NOT PER POSITION: the batching depends on the
 * WHOLE corpus (the source-document grouping), so a corpus that moved under
 * the run makes "batch 900" a DIFFERENT set of concepts. Skipping by position
 * would drop a batch nobody ever asked about — and its links would never be
 * written, while the run reported success.
 *
 * WHY IT CERTIFIES WRITTEN BATCHES, NOT ANSWERED ONES: the cursor advances
 * only AFTER a batch's links are ON DISK. A cursor that certified "the
 * assistant answered it" would lose every skipped batch's links on a resume,
 * because the write happens once, at the end of the pass.
 *
 * It rides inside the run state, so every progress write carries it.
 *
 * @param {object} [cursor] a previous cursor (from an interrupted run)
 * @returns {{through: number, batches: Array<[number, string]>}}
 */
function emptyCursor() {
  return { through: 0, batches: [] };
}

function normalizeCursor(cursor) {
  if (!cursor || typeof cursor !== 'object') return emptyCursor();
  const batches = Array.isArray(cursor.batches)
    ? cursor.batches
        .filter((e) => Array.isArray(e) && Number.isInteger(e[0]) && e[0] >= 0 && typeof e[1] === 'string')
        .map((e) => [e[0], e[1]])
    : [];
  // `through` is DERIVED, never read from the store: it is the contiguous
  // prefix of the recorded indices. A stored counter that disagreed with the
  // recorded batches would show the operator a progress number that is not
  // true — and would let the skip logic trust a position it cannot verify.
  const done = new Set(batches.map((e) => e[0]));
  let through = 0;
  while (done.has(through)) through += 1;
  return { through, batches };
}

/**
 * The batches a cursor says are done — the ones a restart must NOT ask about
 * again.
 *
 * @param {object} cursor
 * @param {Array<Array>} batches the REBUILT batches
 * @returns {{skip: Set<number>, skipped: number, stale: number}}
 */
function batchesToSkip(cursor, batches) {
  const skip = new Set();
  let stale = 0;
  let dropped = 0;
  const c = normalizeCursor(cursor);
  for (const [index, key] of c.batches) {
    if (index >= batches.length) {
      // The corpus SHRANK: that batch does not exist any more, so nothing is
      // asked again for it. It is NOT a re-ask.
      dropped += 1;
      continue;
    }
    // The KEY decides: a batch whose membership changed is NOT the batch the
    // cursor recorded, so it is asked again.
    if (batchKey(batches[index]) === key) skip.add(index);
    else stale += 1;
  }
  return { skip, skipped: skip.size, stale, dropped };
}

/**
 * Advance the cursor after a batch completed.
 *
 * @param {object} cursor
 * @param {Map<number, string>} keyByIndex every completed batch's index and
 *   its content key. The map IS the done set — its keys are the done
 *   indices — so the two cannot drift apart, and a batch cannot fall out of
 *   the cursor because one of two lockstep structures was not updated.
 */
function advanceCursor(cursor, keyByIndex) {
  const c = normalizeCursor(cursor);
  const entries = new Map();
  for (const [i, k] of c.batches) entries.set(i, k);
  for (const [i, k] of keyByIndex) {
    if (typeof k === 'string') entries.set(i, k);
  }
  const batches = [...entries.entries()].sort((a, b) => a[0] - b[0]).map(([i, k]) => [i, k]);
  return normalizeCursor({ batches });
}

/** Load the authoring surface for a repo: ids, titles, summaries, bodies and
 * the CURRENT links[] (the idempotency + dangling authority).
 *
 * Through the shared pager (#2695): the whole eligible corpus in bounded
 * passes, the event loop breathing between them, instead of one unbounded
 * query. */
async function loadConcepts(repoId) {
  return loadConceptMeta(repoId, {
    title: 'm.title',
    summary: 'm.summary',
    labels: 'm.labels',
    tags: 'm.tags',
    links: 'm.links',
    is_index: 'm.is_index',
    body: 'm.body'
  });
}

/**
 * The MAP stage: batch the concepts (spanning source documents), give each
 * batch the neighbour catalog the inverted index produced for its members,
 * ask the LLM which candidates are real, and map the short handles it answers
 * with back to real concept ids. One failing batch never fails the pass.
 *
 * #2196 — the batches a cursor says are done are NOT asked again, and the
 * fail-soft tally ({batches_failed, concepts_unlinked}) is counted here, so
 * the run can report what it skipped instead of looking like a clean success.
 */
async function mapProposals(concepts, neighbors, byId, { onProgress, progressState, cursor, onBatchAnswered } = {}) {
  if (typeof onBatchAnswered !== 'function') {
    // Fail closed: without the write hook the cursor could not certify that a
    // batch's links are on disk, and a resume would silently lose them.
    throw new Error('mapProposals requires onBatchAnswered — the cursor certifies WRITTEN batches');
  }
  const batchSize = Math.max(1, DEFAULT_BATCH);
  const lanes = Math.max(1, DEFAULT_LANES);
  const batches = buildBatches(concepts, batchSize);
  let done = 0;
  let batchesFailed = 0;
  let written = 0;
  let writeFailed = 0;
  let conceptsLinked = 0;
  // The concepts in a FAILED batch end the run with no links. The tally is the
  // union of those batches' concepts — the honest answer to "what did this
  // run leave unlinked?".
  const unlinked = new Set();
  // The DONE batches, by index — with the content key that certifies each.
  // ONE structure: the set of indices and the map of keys carried the same
  // fact, and two structures updated in lockstep is how a batch falls out of
  // the cursor silently — the resume then re-asks it and re-burns the
  // assistant call the operator already paid for.
  const keyByIndex = new Map();
  const { skip, skipped, stale, dropped } = batchesToSkip(cursor, batches);
  // A cursor's recorded batches count as done even though they were done in an
  // EARLIER pass — the progress bar must show the whole run, not this attempt.
  let cursorState = normalizeCursor(cursor);
  const keys = batches.map((b) => batchKey(b));

  /**
   * The progress payload — ONE shape. The skip branch and the batch's own
   * completion emitted the same nine fields, and a field added to one of
   * them would be missing from the other.
   */
  const emit = () => {
    if (!onProgress) return;
    onProgress({
      ...progressState,
      batches_done: done,
      batches_total: batches.length,
      batches_failed: batchesFailed,
      concepts_unlinked: unlinked.size,
      written,
      cursor: cursorState
    });
  };

  await runPool(batches, lanes, async (batch, index) => {
    if (skip.has(index)) {
      // Already asked AND written in an earlier pass — the LLM call is the
      // expensive part, so skipping it is the whole point of the cursor.
      keyByIndex.set(index, keys[index]);
      done += 1;
      cursorState = advanceCursor(cursorState, keyByIndex);
      emit();
      return;
    }
    const catalogIds = new Set();
    for (const c of batch) {
      for (const nid of neighbors.get(norm(c.concept_id)) || []) {
        if (catalogIds.size >= DEFAULT_CATALOG_CAP) break;
        catalogIds.add(nid);
      }
    }
    const catalog = [...catalogIds].map((id) => ({ concept_id: id, title: byId.get(id) && byId.get(id).title }));
    try {
      const { messages, handles, docHandles } = buildLinkMapPrompt(batch, catalog);
      const raw = await withSpan('okf.llm.topic-link-map', async (span) => {
        span.setAttribute('okf.concepts_in_batch', batch.length);
        span.setAttribute('okf.catalog_rows', catalog.length);
        return callVllm(messages);
      });
      let j;
      try {
        j = JSON.parse(raw);
      } catch {
        batchesFailed += 1;
        batch.forEach((c) => unlinked.add(c.concept_id));
        // A truncated response means the budget ran out mid-JSON — say so, the
        // number is a prompt-size signal, not a flake.
        const truncated = /\{"links":\s*\[?\s*$|Unterminated/.test(raw) || raw.length > 0;
        logger.warn('OKF topic links: unparseable batch response — skipped', {
          batch_size: batch.length,
          response_chars: raw.length,
          likely_truncated: truncated,
          ids: batch.map((c) => c.concept_id).slice(0, 5)
        });
        return;
      }
      const batchProposals = [];
      for (const l of Array.isArray(j.links) ? j.links : []) {
        if (!l) continue;
        // The SOURCE must be one of THIS batch's documents (the prompt says
        // so). The TARGET may be a document or a catalogue entry.
        const from = resolveHandle(l.from, docHandles);
        const to = resolveHandle(l.to, handles);
        // An unresolved handle is dropped HERE rather than pushed as null, so
        // the reduce stats stay honest about what the model actually proposed.
        // BOTH ends: a proposal whose SOURCE does not resolve was dropped by
        // the reduce as `unknown_from` and still counted as `proposed` — so
        // the counter drifted from what the model actually proposed (the
        // review round's finding).
        if (!from || !to) continue;
        batchProposals.push({ from, to, type: l.type, label: l.label });
      }
      // The WRITE happens HERE, per batch. The cursor may only certify a batch
      // whose links are ON DISK: a cursor that certified "the assistant
      // answered it" would lose every skipped batch's links on a resume,
      // because the plan was written once, at the end of the pass.
      const applied = await onBatchAnswered(batchProposals);
      written += applied.written || 0;
      writeFailed += applied.failed || 0;
      conceptsLinked += applied.concepts_linked || 0;
      // `certified` is the write hook's word, and it has ONE meaning: every
      // one of the batch's concepts landed. A hook that does not say so
      // certifies nothing — the cursor's contract is fail-closed, because a
      // batch wrongly certified is a batch the resume SKIPS and whose links
      // are then never written.
      const certified = applied.certified === true;
      if (certified) {
        // The batch is ON DISK — a restart must not ask it again. A batch whose
        // write failed is deliberately NOT marked done: its links are not all
        // there, so the restart asks it again (the write dedupes what landed).
        keyByIndex.set(index, keys[index]);
      } else if (applied.failed) {
        batchesFailed += 1;
        // Only the concepts whose links did NOT land are unlinked — the rest of
        // the batch is on disk and carries its links.
        const failedIds =
          Array.isArray(applied.failed_concepts) && applied.failed_concepts.length
            ? applied.failed_concepts
            : batch.map((c) => c.concept_id);
        failedIds.forEach((cid) => unlinked.add(cid));
        logger.warn('OKF topic links: batch write incomplete — the batch is asked again on a restart', {
          batch_size: batch.length,
          write_failed: applied.failed
        });
      }
    } catch (e) {
      // The lease was TAKEN OVER: another instance owns the run now. This is
      // not a failed batch to skip — it is the end of THIS pass. The fail-soft
      // catch below would carry on and ask the assistant about batches whose
      // results must not be written; the takeover ends the pool instead.
      if (e && e.code === 'LEASE_TAKEN_OVER') throw e;
      batchesFailed += 1;
      batch.forEach((c) => unlinked.add(c.concept_id));
      logger.warn('OKF topic links: batch failed — skipped (fail-soft): ' + e.message, {
        batch_size: batch.length
      });
    } finally {
      done += 1;
      cursorState = advanceCursor(cursorState, keyByIndex);
      emit();
    }
  });
  return {
    batches_total: batches.length,
    batches_failed: batchesFailed,
    concepts_unlinked: unlinked.size,
    cursor: cursorState,
    batches_skipped: skipped,
    // The batches THIS attempt asked the assistant about — the ones the
    // cursor did not spare. DERIVED, not counted: `done` counts every batch
    // the pool touched (the skipped ones included), so it reported the whole
    // corpus as "asked" and a reader could not tell a resumed pass from a
    // full one.
    batches_asked: batches.length - skipped,
    // How many recorded batches the corpus moved out from under — they are
    // asked again. Surfaced, never dropped: a silent re-ask reads as a slow
    // run, a reported one reads as a corpus that changed mid-pass.
    batches_reasked: stale,
    // How many recorded batches no longer exist (the corpus shrank).
    batches_dropped: dropped,
    written,
    write_failed: writeFailed,
    concepts_linked: conceptsLinked
  };
}

/**
 * WRITE — append the planned edges to `frontmatter.links[]` through the
 * field-scoped patch (born right; survives body edits; feeds the editor graph
 * AND the ingest graph). Existing links are preserved; each concept is
 * re-read first so a concurrent steward edit is never clobbered.
 */
async function applyLinkPlan(repoId, plan, { actor } = {}) {
  const conceptMeta = require('./concept-meta-service');
  let written = 0;
  const failedConcepts = [];
  const touched = [];
  for (const [from, links] of plan) {
    try {
      const current = await conceptMeta.getConceptMeta(repoId, from);
      if (!current) {
        failedConcepts.push(from);
        continue;
      }
      const fmLinks = Array.isArray(current.frontmatter && current.frontmatter.links) ? current.frontmatter.links : [];
      const have = new Set(fmLinks.map((l) => norm(l && (l.to_concept_id || l.target))));
      const add = links.filter((l) => !have.has(norm(l.to_concept_id)));
      if (!add.length) continue;
      const patched = await conceptMeta.patchConceptFields(repoId, from, {
        frontmatterPatch: {
          links: [...fmLinks, ...add.map((l) => ({ to_concept_id: l.to_concept_id, label: l.label }))]
        }
      });
      // patchConceptFields returns null when the concept document is GONE —
      // a silent no-op. Counting it as written would certify a batch whose
      // links are not on disk, and the resume would skip it for good.
      if (patched === null) {
        failedConcepts.push(from);
        logger.warn('OKF topic links: the concept disappeared before its links could be written', {
          repo_id: repoId,
          concept_id: from
        });
        continue;
      }
      written += add.length;
      touched.push(from);
    } catch (e) {
      failedConcepts.push(from);
      logger.warn('OKF topic links: write failed for ' + from + ': ' + e.message, {
        repo_id: repoId,
        concept_id: from,
        actor: actor || null
      });
    }
  }
  // `certified` is the WRITE HOOK's word — the cursor's contract. The batch is
  // on disk only when EVERY one of its concepts landed, and this hook is the
  // party that knows: the caller used to infer it from the failure count,
  // which made a load-bearing resume invariant rest on a duck-typed field
  // the writer never set. The failure COUNT is derived from the list, so the
  // two can never disagree.
  return {
    written,
    failed: failedConcepts.length,
    concepts_linked: touched.length,
    failed_concepts: failedConcepts,
    certified: failedConcepts.length === 0
  };
}

// ── the repo-doc progress channel (editor run state) ────────────────────────

const REPOS_COLLECTION = 'okf_repositories';

/** DOCUMENT(collection, key) — BOTH arguments are bound, and they are NOT the
 * same value: ArangoDB reads the FIRST slot as the collection name. A live
 * probe (2026-10-11) caught the first draft binding the repo id to both, so
 * the lookup silently matched nothing and returned 0 documents — no error, the
 * run state just never landed. `_key === repo_id` for this collection
 * (repository-service.document(repo_id)). Exported so the test suite can pin
 * the two-slot invariant that unit mocks can never see. */
const RUN_STATE_AQL =
  'LET doc = DOCUMENT(@collection, @repo_id) FILTER doc != null UPDATE doc WITH { topic_links: @patch } IN ' +
  REPOS_COLLECTION +
  ' RETURN doc';

async function patchRunState(repoId, patch) {
  const db = await dbService.getConnection('default');
  await db.query(RUN_STATE_AQL, { collection: REPOS_COLLECTION, repo_id: repoId, patch });
}

/**
 * The RUN STATE, read from the store.
 *
 * The run state (and its cursor) is INTERNAL — the responses strip it, so
 * the repository document the caller hands in does NOT carry the cursor. The
 * service therefore reads the state it owns from the store itself. Both
 * values are bound parameters; the query is a projection, not an
 * interpolation.
 */
const RUN_STATE_READ_AQL =
  'LET doc = DOCUMENT(@collection, @repo_id) FILTER doc != null ' +
  'RETURN { topic_links: doc.topic_links, heartbeat: doc.topic_links_heartbeat }';

/**
 * The LEASE only — the poll's read.
 *
 * The cursor grows with the run (one entry per certified batch — ~20 KB over
 * a 1,002-batch pass), and the editor polls the run state every 3 s for the
 * WHOLE hour the pass takes. The poll reads the lease (60 bytes) and never
 * the cursor, so it must not fetch it: the poll asks for the lease alone.
 */
const LEASE_READ_AQL =
  'LET doc = DOCUMENT(@collection, @repo_id) FILTER doc != null ' + 'RETURN { heartbeat: doc.topic_links_heartbeat }';

async function readRunState(repoId) {
  const db = await dbService.getConnection('default');
  // `.all()` belongs on the AWAITED CURSOR, never on the promise: `db.query()`
  // is async, so `db.query(...).all()` is a TypeError at runtime ("db.query(...).
  // all is not a function") — the live 500 of 2026-11-28, which the unit mocks
  // could not see because they returned the cursor synchronously. The shape is
  // the one `loadConcepts` above already uses.
  const rows = await (await db.query(RUN_STATE_READ_AQL, { collection: REPOS_COLLECTION, repo_id: repoId })).all();
  return rows && rows[0] ? rows[0] : { topic_links: null, heartbeat: null };
}

/** The lease, alone — the poll's read (see LEASE_READ_AQL). */
async function readLease(repoId) {
  const db = await dbService.getConnection('default');
  const rows = await (await db.query(LEASE_READ_AQL, { collection: REPOS_COLLECTION, repo_id: repoId })).all();
  return rows && rows[0] ? rows[0].heartbeat || null : null;
}

/**
 * The HEARTBEAT — the cross-process liveness signal (#2196).
 *
 * The `inflight` set is process-local: it can see a run in THIS process and
 * nothing else. With more than one okf-server replica, a second process would
 * read the document's 'running' status, judge the run dead, and RESUME it —
 * two passes over the same concepts at once, and two writers on one run
 * state. The heartbeat is a LEASE on the document that the running pass
 * refreshes; a FRESH lease held by ANOTHER instance means the run is alive,
 * wherever it runs.
 *
 * It is a SIBLING of the run state, not a field inside it: the run state is
 * rewritten wholesale on every progress write (and it carries the cursor),
 * so a heartbeat inside it would be dragged along by every one of those
 * writes. Here it is one small record.
 *
 * THE LEASE NAMES ITS HOLDER. A lease held by ANOTHER instance is live (its
 * timestamp is fresh) and the start refuses it. A lease held by THIS instance
 * is VOID: the container runs ONE okf-server process (the Dockerfile's CMD),
 * so a lease naming this instance was taken by a process that is gone — the
 * container was restarted and the run it left behind is resumable AT ONCE.
 * Without that distinction the operator is told "a run is already executing"
 * for a run that is dead, for as long as the lease's window lasts (the live
 * catch of 2026-11-28: the resume was refused with 409 right after the
 * service was killed).
 */
/**
 * The lease has THREE writes and THREE ownership rules.
 *
 * TAKE — the start path claims the lease when it is free, when it is already
 * OURS (the container restarted: the same instance, a new process — the run
 * it left is resumable at once), or when it is STALE (its holder is gone: a
 * process that died, or a host that froze). A live lease held by ANOTHER
 * instance is refused before the start gets here.
 *
 * REFRESH — the running pass refreshes ITS OWN lease and nobody else's. A
 * refresh that finds a foreign lease means the lease was TAKEN OVER while
 * this pass was stalled: the refresh reports it, and the pass is fenced
 * instead of writing over the new holder's run.
 *
 * RELEASE — the pass clears ITS OWN lease and nobody else's. A pass that
 * finishes must not erase the lease of the pass that took over from it: that
 * is exactly how the protection is lost (the review round's finding — the
 * release had no ownership predicate, so a finishing run erased a live
 * lease and a third instance could then resume a running pass).
 *
 * The staleness test uses DATE_TIMESTAMP — the same function the repository's
 * own settle lease uses (lifecycle-service). The live catch of 2026-11-29:
 * the first draft used DATE_PARSE, which ArangoDB 3.12.4 does NOT have
 * ("usage of unknown function") — every start that reached the lease threw
 * and the editor answered 500. A date function must not be introduced on the
 * assumption that a newer database has it.
 */
const LEASE_TAKE_AQL =
  'LET doc = DOCUMENT(@collection, @repo_id) FILTER doc != null ' +
  'FILTER doc.topic_links_heartbeat == null || doc.topic_links_heartbeat.instance == @instance || ' +
  'DATE_TIMESTAMP(doc.topic_links_heartbeat.at) == null || ' +
  'DATE_TIMESTAMP(doc.topic_links_heartbeat.at) < DATE_NOW() - @fresh_ms ' +
  'UPDATE doc WITH { topic_links_heartbeat: @hb } IN ' +
  REPOS_COLLECTION +
  ' RETURN doc';

const LEASE_REFRESH_AQL =
  'LET doc = DOCUMENT(@collection, @repo_id) FILTER doc != null ' +
  'FILTER doc.topic_links_heartbeat != null && doc.topic_links_heartbeat.instance == @instance ' +
  'UPDATE doc WITH { topic_links_heartbeat: @hb } IN ' +
  REPOS_COLLECTION +
  ' RETURN doc';

const LEASE_RELEASE_AQL =
  'LET doc = DOCUMENT(@collection, @repo_id) FILTER doc != null ' +
  'FILTER doc.topic_links_heartbeat != null && doc.topic_links_heartbeat.instance == @instance ' +
  'UPDATE doc WITH { topic_links_heartbeat: null } IN ' +
  REPOS_COLLECTION +
  ' RETURN doc';

const HEARTBEAT_INTERVAL_MS = parsePositiveInt(process.env.OKF_TOPIC_LINK_HEARTBEAT_MS, 10000);
// How long a lease stays "alive". Six missed beats (the process died, or the
// host froze it) and the run counts as dead.
//
// The two knobs encode ONE invariant — the lease must outlive the renewal
// interval by a margin, or it expires BETWEEN two refreshes and the
// cross-process protection silently becomes a no-op, with no error
// anywhere. The fresh window is therefore floored at two beats: the
// incoherent pair cannot be expressed, and an operator who asks for it is
// told which value is in force.
const HEARTBEAT_FRESH_CONFIGURED = parsePositiveInt(process.env.OKF_TOPIC_LINK_HEARTBEAT_FRESH_MS, 60000);
const HEARTBEAT_FRESH_MS = Math.max(HEARTBEAT_FRESH_CONFIGURED, HEARTBEAT_INTERVAL_MS * 2);
if (HEARTBEAT_FRESH_MS !== HEARTBEAT_FRESH_CONFIGURED) {
  logger.warn('OKF topic links: the lease freshness window is shorter than the renewal interval — the floor wins', {
    configured_fresh_ms: HEARTBEAT_FRESH_CONFIGURED,
    heartbeat_ms: HEARTBEAT_INTERVAL_MS,
    effective_fresh_ms: HEARTBEAT_FRESH_MS
  });
}

/** The lease holder: the instance this process runs as (the container id in
 * Docker, the pod name in Kubernetes). Two processes of the same deployment
 * never share it. */
const INSTANCE_ID = os.hostname();

/** The lease this process holds, as the document carries it. */
function leaseValue(at) {
  return { at: at || new Date().toISOString(), instance: INSTANCE_ID };
}

/**
 * The lease writes — ONE shape.
 *
 * `db.query()` is ASYNC: it resolves to a cursor, and `.all()` must be
 * called on the AWAITED cursor, never on the promise. Each lease write
 * re-typed that shape, and this file's own comment says what happens when
 * one of them gets it wrong — the live 500 of 2026-11-28 ("db.query(...).all
 * is not a function") behind a suite that was green all along. The helper
 * owns it once.
 *
 * @returns {Promise<boolean>} whether the write matched a row (the lease is
 *   ours). The release ignores the answer — it is best-effort either way.
 */
async function leaseWrite(aql, binds) {
  const db = await dbService.getConnection('default');
  const rows = await (await db.query(aql, binds)).all();
  return rows.length > 0;
}

/**
 * Claim the lease. False when it is held, live, by another instance — the
 * start refuses it (409) rather than taking it.
 */
async function takeLease(repoId, hb) {
  return leaseWrite(LEASE_TAKE_AQL, {
    collection: REPOS_COLLECTION,
    repo_id: repoId,
    instance: INSTANCE_ID,
    hb,
    fresh_ms: HEARTBEAT_FRESH_MS
  });
}

/**
 * Refresh the lease. False when the lease is no longer OURS — another
 * instance took it over while this pass was stalled, and this pass must not
 * write over its run.
 */
async function refreshLease(repoId, hb) {
  return leaseWrite(LEASE_REFRESH_AQL, {
    collection: REPOS_COLLECTION,
    repo_id: repoId,
    instance: INSTANCE_ID,
    hb
  });
}

/** Release the lease — OURS only. */
async function releaseLease(repoId) {
  await leaseWrite(LEASE_RELEASE_AQL, {
    collection: REPOS_COLLECTION,
    repo_id: repoId,
    instance: INSTANCE_ID
  });
}

/** The lease, or null when there is none / it is stale / it is unparsable. */
function liveHeartbeat(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const at = Date.parse(raw.at || '');
  if (!Number.isFinite(at)) return null;
  if (Date.now() - at > HEARTBEAT_FRESH_MS) return null;
  return { at: raw.at, instance: raw.instance || null };
}

/**
 * The refusal's shape — ONE construction site.
 *
 * It was pasted at five places, and one of them drifting turns a "run
 * already executing" refusal into a 500. The gate builds its own error for
 * the in-process slot; the sites that refuse for the LEASE need the same
 * shape, so both come from here.
 */
const RUN_IN_FLIGHT = {
  code: 'RUN_IN_FLIGHT',
  message: 'a topic-link run is already executing for this repository'
};

function runInFlightError() {
  const err = new Error(RUN_IN_FLIGHT.message);
  err.code = RUN_IN_FLIGHT.code;
  err.status = 409;
  return err;
}

/**
 * The IN-PROCESS slot. It is process-local: it sees a run in THIS process
 * and nothing else (the lease covers the rest).
 *
 * The GATE owns the map and the reservation: `reserve` re-checks
 * synchronously and claims in one step, so the claim cannot be lost between
 * the check and the set — the check-then-set race the gate module exists to
 * close (the one that let two starts run two passes over one corpus).
 */
function claimRun(repoId) {
  try {
    runGate.reserve(repoId, INSTANCE_ID, RUN_IN_FLIGHT);
    return true;
  } catch {
    return false;
  }
}

function releaseRun(repoId) {
  runGate.release(repoId);
}

/**
 * Keep the lease alive while the pass runs.
 *
 * The refresh touches OURS ONLY: a refresh that finds a foreign lease means
 * the lease was taken over while this pass was stalled, and this pass must
 * not write over the new holder's run — it is fenced instead.
 */
function startLeaseRefresh(repoId) {
  const state = { fenced: false };
  const timer = setInterval(() => {
    if (state.fenced) return;
    refreshLease(repoId, leaseValue())
      .then((ours) => {
        if (!ours) {
          state.fenced = true;
          logger.warn('OKF topic links: the lease was taken over by another instance — this pass stops', {
            repo_id: repoId
          });
        }
      })
      .catch((e) => logger.warn('OKF topic links: heartbeat write failed: ' + e.message, { repo_id: repoId }));
  }, HEARTBEAT_INTERVAL_MS);
  if (timer.unref) timer.unref(); // never hold the process open
  return {
    isFenced: () => state.fenced,
    stop: () => clearInterval(timer)
  };
}

/**
 * Run the whole pass: load → map → reduce → write.
 *
 * @param {object} repo  the repo doc (repo_id required)
 * @param {object} [opts]
 * @param {(s:object)=>void} [opts.onProgress]
 * @param {object} [opts.progressState]  merged into every progress payload
 * @param {boolean} [opts.dryRun]  map+reduce only, no writes (the editor's dry run)
 * @param {object} [opts.cursor]  the resume cursor (#2196) — the batches a
 *   previous, interrupted attempt already asked about
 * @returns {Promise<object>} {total, proposed, kept, written, concepts_linked, batches_failed, ...}
 */
async function authorRepoTopicLinks(repo, opts = {}) {
  const { onProgress, dryRun = false, actor, cursor, isFenced = null } = opts;
  const repoId = repo.repo_id;
  const t0 = Date.now();
  return withSpan('okf.topic_links.author', async (span) => {
    span.setAttribute('okf.repo_id', repoId);
    const concepts = await loadConcepts(repoId);
    const byId = new Map(concepts.map((c) => [norm(c.concept_id), c]));
    // The index root is the discovery entry, not a topic — the same rule the
    // curation pass applies. Linking it to everything adds a star that tells
    // the graph nothing.
    const subjects = concepts.filter((c) => !c.is_index && norm(c.concept_id) !== 'index');
    span.setAttribute('okf.topic_links.concepts', subjects.length);
    if (subjects.length < 2) {
      logger.info('OKF topic links: too few subjects to cross-link', {
        repo_id: repoId,
        concepts: subjects.length
      });
      const empty = {
        total: subjects.length,
        proposed: 0,
        kept: 0,
        // The reduce's counters — the SAME fields the finished pass answers,
        // so a consumer reads the same contract whichever path produced the
        // result (the two shapes had already drifted: this one answered
        // `undefined` where the other answered 0).
        self_loops: 0,
        dangling: 0,
        duplicates: 0,
        already_linked: 0,
        over_cap: 0,
        unknown_from: 0,
        written: 0,
        failed: 0,
        concepts_linked: 0,
        batches_total: 0,
        batches_done: 0,
        batches_asked: 0,
        batches_failed: 0,
        concepts_unlinked: 0,
        batches_skipped: 0,
        batches_reasked: 0,
        batches_dropped: 0,
        cursor: emptyCursor(),
        // The completion audit row reads this — a dry run must not leave a row
        // that reads like a real one.
        dry_run: !!dryRun,
        skipped: 'TOO_FEW_SUBJECTS',
        phase: 'authoring',
        elapsed_ms: Date.now() - t0
      };
      if (onProgress) onProgress({ ...opts.progressState, ...empty, final: true });
      return empty;
    }
    const neighbors = buildNeighborIndex(subjects);
    const progressState = opts.progressState || {};
    // The per-batch WRITE. The plan is reduced and applied PER BATCH, not
    // once at the end: the cursor may only certify a batch whose links are on
    // disk, and a batch's links are only on disk once ITS plan is applied.
    //
    // The reduce is per-source — the cap, the dedupe, the self-loop and the
    // dangling rules all live inside ONE source's proposal list — and every
    // source concept lives in exactly one batch. So a per-batch reduce yields
    // exactly the plan the global reduce yielded, and the stats sum up.
    const plan = new Map();
    const reduceIndex = buildReduceIndex(subjects);
    const stats = emptyReduceStats();
    const onBatchAnswered = async (batchProposals) => {
      // The FENCE: the lease was taken over by another instance while this
      // pass was stalled. This pass must not write over the new holder's run
      // — it stops here, and the batch is not certified (the review round's
      // finding: a stalled pass used to wake up and overwrite the lease of
      // the pass that had taken over from it).
      if (typeof isFenced === 'function' && isFenced()) {
        const taken = new Error('the topic-link lease was taken over by another instance — this pass stops here');
        // The code is what makes the stop a STOP: the batch loop is
        // fail-soft (a failed batch is skipped and the pass carries on), and
        // a swallowed takeover error would let the pass limp through the
        // remaining batches, burning assistant calls whose results it will
        // refuse to write. The loop rethrows this one.
        taken.code = 'LEASE_TAKEN_OVER';
        throw taken;
      }
      const reduced = reduceProposals({ concepts: subjects, proposals: batchProposals, index: reduceIndex });
      for (const k of Object.keys(stats)) stats[k] += reduced.stats[k] || 0;
      if (dryRun) {
        for (const [from, links] of reduced.plan) plan.set(from, links);
        // A DRY RUN writes nothing, so it certifies nothing: a cursor that
        // certified a dry-run batch would make the next REAL run skip it, and
        // those concepts would never get a link.
        return { written: 0, failed: 0, concepts_linked: 0, certified: false };
      }
      return applyLinkPlan(repoId, reduced.plan, { actor });
    };
    const {
      batches_total: batchesTotal,
      batches_asked: batchesAsked,
      batches_failed: batchesFailed,
      concepts_unlinked: conceptsUnlinked,
      cursor: runCursor,
      batches_skipped: batchesSkipped,
      batches_reasked: batchesReasked,
      batches_dropped: batchesDropped,
      written,
      write_failed: writeFailed,
      concepts_linked: conceptsLinked
    } = await mapProposals(subjects, neighbors, byId, {
      onProgress,
      progressState,
      cursor,
      onBatchAnswered
    });
    const summary = {
      total: subjects.length,
      proposed: stats.proposed,
      kept: stats.kept,
      self_loops: stats.self_loops,
      dangling: stats.dangling,
      duplicates: stats.duplicates,
      already_linked: stats.already_linked,
      over_cap: stats.over_cap,
      // #2196 — the proposals whose SOURCE named a concept that is not in the
      // corpus. The count existed and was discarded: a model that names a
      // catalogue entry as the source produced a batch with NO links, and
      // nothing said so (the review round's finding).
      unknown_from: stats.unknown_from,
      batches_total: batchesTotal,
      // The pass is finished by the time this object is built, so every batch
      // is done. The terminal onProgress emit spreads THIS object, and the
      // consumer defaults a missing batches_done to 0 — without this the last
      // write (which is never throttled, and therefore the one that always
      // lands) reported 0 of N batches while the links were all written
      // (live 2026-10-11: "0 of 75 batches - 448 links written").
      batches_done: batchesTotal,
      // #2196 — the batches THIS attempt asked the assistant about. The
      // difference from `batches_done` is the SKIPPED ones: a resumed run is
      // done with them, but it never paid for them again.
      batches_asked: batchesAsked,
      // #2196 — the fail-soft tally, surfaced instead of silent. A failed or
      // unparseable batch is skipped, and the concepts in it end the run with
      // no links: `batches_failed` counts the batches, `concepts_unlinked`
      // counts the concepts they carried.
      batches_failed: batchesFailed,
      concepts_unlinked: conceptsUnlinked,
      // How many batches the cursor kept from being asked again.
      batches_skipped: batchesSkipped,
      // How many recorded batches the corpus moved out from under — they were
      // asked again.
      batches_reasked: batchesReasked,
      // How many recorded batches no longer exist (the corpus shrank).
      batches_dropped: batchesDropped,
      // The links are written per batch, so these are the RUNNING totals.
      written,
      // The concept-level write failures (a concept whose links did not land).
      // NOT the same as `batches_failed` — that counts BATCHES.
      failed: writeFailed,
      concepts_linked: conceptsLinked,
      // The cursor travels with the result, so the terminal state on the job
      // record carries the batches that are done — a later restart resumes
      // from it.
      cursor: runCursor,
      // Named stage so a progress bar can SAY what is happening rather than
      // showing an anonymous counter (David, 2026-10-11: the Step-4 bars must
      // depict each stage, not just tick).
      phase: 'authoring'
    };
    if (dryRun) {
      summary.written = 0;
      summary.concepts_linked = 0;
      summary.dry_run = true;
      summary.plan = Object.fromEntries([...plan].map(([k, v]) => [k, v]));
      summary.elapsed_ms = Date.now() - t0;
      if (onProgress) onProgress({ ...progressState, ...summary, final: true });
      return summary;
    }
    const result = { ...summary, elapsed_ms: Date.now() - t0 };
    span.setAttribute('okf.topic_links.written', result.written);
    logger.info('OKF topic links complete', {
      repo_id: repoId,
      concepts: result.total,
      proposed: result.proposed,
      kept: result.kept,
      written: result.written,
      concepts_linked: result.concepts_linked,
      dropped: {
        self_loops: result.self_loops,
        dangling: result.dangling,
        duplicates: result.duplicates,
        already_linked: result.already_linked,
        over_cap: result.over_cap,
        // #2196 — the proposals whose source named a concept that is not in
        // the corpus. Counted and discarded: a model that named a catalogue
        // entry as the source produced a batch with no links, and nothing
        // said so.
        unknown_from: result.unknown_from
      },
      batches: batchesTotal,
      batches_failed: batchesFailed,
      concepts_unlinked: conceptsUnlinked,
      batches_skipped: batchesSkipped,
      elapsed_ms: result.elapsed_ms
    });
    if (onProgress) onProgress({ ...progressState, ...result, final: true });
    return result;
  });
}

// ── editor entry point: detached run + polling state ────────────────────────

const runGate = new AsyncJobGate();

/**
 * The COMPLETION audit row (#2196) — the run's evidence.
 *
 * The start row (`repo.topic_links.start`) is written before the run does any
 * work, so it cannot carry the outcome. This one carries the fail-soft
 * tally: a run that skipped batches is NOT a clean success, and the audit
 * trail must say so. Best-effort — an audit write never fails the run.
 */
async function writeCompletionAudit(repoId, result, { actor, actorName, sourceIp, startedAt } = {}) {
  try {
    await writeAudit({
      actor: actor || 'system',
      actor_name: actorName || null,
      action: 'repo.topic_links.complete',
      repo_id: repoId,
      description: result.error
        ? `A whole-corpus topic-link run FAILED${result.dry_run ? ' (dry run)' : ''} — ` +
          `${result.error}` +
          (result.batches_failed ? `, ${result.batches_failed} batch(es) failed` : '')
        : `Completed a whole-corpus topic-link run${result.dry_run ? ' (dry run)' : ''} — ` +
          `${result.written || 0} link(s) across ` +
          `${result.concepts_linked || 0} concept(s)` +
          (result.batches_failed ? `, ${result.batches_failed} batch(es) failed` : ''),
      details: {
        // The run's identity: a repository can carry SEVERAL completion rows,
        // and a reader (the live harness above all) must be able to tell which
        // one belongs to the run it is looking at.
        run_started_at: startedAt || result.started_at || null,
        batches_total: result.batches_total || 0,
        batches_done: result.batches_done || 0,
        batches_failed: result.batches_failed || 0,
        concepts_unlinked: result.concepts_unlinked || 0,
        batches_skipped: result.batches_skipped || 0,
        // The batches the corpus moved out from under — asked again.
        batches_reasked: result.batches_reasked || 0,
        // The recorded batches that no longer exist (the corpus shrank).
        batches_dropped: result.batches_dropped || 0,
        written: result.written || 0,
        concepts_linked: result.concepts_linked || 0,
        // A dry run writes nothing; the row must not read like a real one.
        dry_run: !!result.dry_run,
        // The outcome, when the run DID NOT complete. Without it the row
        // reads like a clean success — "0 link(s) across 0 concept(s)" — for
        // exactly the runs whose outcome was lost (the review round's
        // finding: the failure path wrote a row that said nothing about the
        // failure).
        error: result.error || null,
        code: result.code || null
      },
      source_ip: sourceIp || null
    });
  } catch (e) {
    logger.warn('OKF topic links: completion audit failed: ' + e.message, { repo_id: repoId });
  }
}

/**
 * POST /repos/:repo_id/topic-links — start the pass DETACHED (a 1000-concept
 * repo takes minutes; the gateway caps a request at 60s) and return 202 with
 * the run state. Mirrors the conversion job contract: a second start while one
 * is in flight is refused rather than racing.
 *
 * #2196 — a run left 'running' by a process that died is RESUMED, not
 * restarted: its cursor says which batches it already asked about, and the
 * LLM calls for those are not repeated. A run that reached a terminal state
 * starts fresh.
 */
async function startTopicLinkRun(repoDoc, { dryRun = false, actor, actorName, sourceIp } = {}) {
  const repoId = repoDoc.repo_id;
  // The claim is taken SYNCHRONOUSLY — before the first await. The old shape
  // checked the flag and added it AFTER the state write, so two starts that
  // landed together both passed the check and ran two passes over the same
  // concepts (double assistant cost, and two writers on one run state).
  if (!claimRun(repoId)) {
    throw runInFlightError();
  }
  try {
    return await runTopicLinkPass(repoDoc, { dryRun, actor, actorName, sourceIp });
  } catch (e) {
    releaseRun(repoId);
    throw e;
  }
}

/**
 * The IMPORT path's pass, under the same guards the editor's start uses
 * (#2196).
 *
 * The import runs the pass too — and it used to run it with NO guard at all:
 * no in-process slot, no lease, no completion audit row. So an editor start
 * could run a SECOND pass over the same concepts while the import's pass was
 * writing them — and the write moved from one write at the end of the pass to
 * one write PER BATCH, so the two passes could lose each other's links (the
 * review round's finding: the mechanism added to prevent a second writer did
 * not cover the path that runs the pass in production).
 */
async function authorRepoTopicLinksGuarded(repo, { actor, onProgress, actorName, sourceIp } = {}) {
  const repoId = repo.repo_id;
  // The import's pass has no run STATE of its own (it is not a started run),
  // so its completion row carried no run identity — `run_started_at: null`,
  // and a reader could not tell an import's row from a run's. The import's
  // start IS knowable: it is here.
  const startedAt = new Date().toISOString();
  if (!claimRun(repoId)) {
    throw runInFlightError();
  }
  const taken = await takeLease(repoId, leaseValue());
  if (!taken) {
    releaseRun(repoId);
    throw runInFlightError();
  }
  const leaseRefresh = startLeaseRefresh(repoId);
  try {
    const result = await authorRepoTopicLinks(repo, { onProgress, actor, isFenced: leaseRefresh.isFenced });
    // The row still carries the tally, which is what the import's own log
    // and the governance trail read.
    await writeCompletionAudit(repoId, result, { actor, actorName, sourceIp, startedAt });
    return result;
  } catch (err) {
    // The completion evidence on the failure path too — the import's pass
    // wrote no start row, so without this its outcome left no trace at all.
    // The CODE says why (the refusal's RUN_IN_FLIGHT, or the run's own
    // failure) — a row that carries the error but not its cause is half a
    // record.
    await writeCompletionAudit(
      repoId,
      { error: err.message, code: err.code || 'TOPIC_LINK_RUN_FAILED', dry_run: false },
      { actor, actorName, sourceIp, startedAt }
    );
    throw err;
  } finally {
    leaseRefresh.stop();
    await releaseLease(repoId).catch((e) =>
      logger.warn('OKF topic links: heartbeat clear failed: ' + e.message, { repo_id: repoId })
    );
    releaseRun(repoId);
  }
}

async function runTopicLinkPass(repoDoc, { dryRun = false, actor, actorName, sourceIp } = {}) {
  const repoId = repoDoc.repo_id;
  // The run state and its heartbeat are read from the STORE, not from the
  // document the caller handed in: the responses strip the cursor, so the
  // caller never carries it.
  const stored = await readRunState(repoId);
  const heartbeat = stored.heartbeat;
  // The RESUME: a run that never reached a terminal state (the process died
  // mid-pass) carries the batches it already asked AND wrote. Its status is
  // still 'running' in the document — the READ path reports it as failed to
  // the operator, but the document keeps the truth the cursor needs.
  //
  // A run that ended in an ERROR carries the cursor too. The exception is the
  // most common interruption (the assistant endpoint went away), and
  // discarding its cursor re-burns every call the operator already paid for.
  //
  // A DRY RUN is never resumed: it wrote nothing, so its cursor certifies
  // nothing — resuming from it would make the next real run skip the batches
  // whose links were never written.
  const previous = stored.topic_links || null;
  // A FRESH lease held by ANOTHER instance means that run is ALIVE — not ours
  // to resume. A lease held by THIS instance is VOID: the container runs one
  // okf-server process, so it was taken by a process that is gone (the
  // container restarted) and the run it left behind is resumable at once.
  // Refusing that lease is what the live catch of 2026-11-28 hit: the resume
  // was answered 409 — "a run is already executing" — for a run that was dead.
  const lease = liveHeartbeat(heartbeat);
  if (lease && lease.instance !== INSTANCE_ID) {
    throw runInFlightError();
  }
  if (lease) {
    logger.info('OKF topic links: the previous lease belongs to this instance — the run it left is resumable', {
      repo_id: repoId,
      lease_at: lease.at
    });
  }
  const previousCursor = normalizeCursor(previous && previous.cursor);
  const resumable =
    !dryRun &&
    !!previous &&
    (previous.status === 'running' || previous.status === 'failed') &&
    previous.dry_run !== true;
  const resuming = !!(resumable && previousCursor.batches.length > 0);
  const cursor = resuming ? previousCursor : emptyCursor();
  const startedAt = resuming ? previous.started_at || new Date().toISOString() : new Date().toISOString();
  if (resuming) {
    logger.info('OKF topic links: resuming an interrupted run', {
      repo_id: repoId,
      batches_already_done: cursor.through,
      batches_recorded: cursor.batches.length
    });
  }
  const initial = {
    status: 'running',
    stage: 'authoring',
    started_at: startedAt,
    finished_at: null,
    dry_run: !!dryRun,
    concepts_total: 0,
    batches_total: 0,
    batches_done: 0,
    written: 0,
    concepts_linked: 0,
    // #2196 — the fail-soft tally, on the job record from the start.
    batches_failed: 0,
    concepts_unlinked: 0,
    // #2196 — the resume cursor, on the job record from the start.
    cursor,
    resumed: resuming,
    // How many batches the RESUMED run inherited. The panel says it, so the
    // operator sees the counter CONTINUE instead of restarting at zero.
    batches_already_done: cursor.through,
    error: null
  };
  // The lease is TAKEN BEFORE the run state is published. The state says
  // 'running', and a second instance that reads it must find a live lease
  // beside it — the review round's finding: the state was published first,
  // and in the window between the two writes a second instance saw a
  // 'running' run with no lease, judged it dead and started a SECOND pass
  // over the same corpus.
  //
  // A dry run publishes NO state and takes NO lease: a preview changes
  // nothing (see the note above).
  if (!dryRun) {
    const taken = await takeLease(repoId, leaseValue());
    if (!taken) {
      throw runInFlightError();
    }
    await patchRunState(repoId, initial);
  }
  const state = { ...initial };
  let lastWrite = 0;
  // Progress writes are SERIALISED through one chain and the terminal state is
  // set by the write itself. The first draft fired each write detached and
  // cleared `inflight` in a finally — so a poll landing between "pass
  // finished" and "terminal state written" read status:'running' with no live
  // worker and reported a SUCCESSFUL run as 'the run was interrupted' (live,
  // 2026-10-11: 472 links written, status failed). Serialising the writes and
  // awaiting the chain before clearing `inflight` closes that window.
  let pending = Promise.resolve();
  const writeState = (patch) => {
    // A dry run publishes NO state: a preview must not overwrite the run
    // state of the interrupted REAL run it looked at (the review round's
    // finding — the preview's terminal state destroyed that run's cursor, so
    // the next real run re-asked every batch it had already paid for).
    if (dryRun) return pending;
    pending = pending
      .then(() => patchRunState(repoId, patch))
      .catch((e) => logger.warn('OKF topic links: progress write failed: ' + e.message, { repo_id: repoId }));
    return pending;
  };
  const onProgress = (p) => {
    Object.assign(state, p);
    const terminal = !!p.final;
    const now = Date.now();
    if (!terminal && now - lastWrite < PROGRESS_WRITE_MIN_MS) return;
    lastWrite = now;
    writeState({
      ...state,
      status: terminal ? 'done' : 'running',
      stage: terminal ? 'done' : state.stage,
      error: null,
      finished_at: terminal ? new Date().toISOString() : null,
      // A FINISHED run's cursor is dead weight: a terminal run is never
      // resumed (a fresh start begins from scratch — the contract the cursor
      // tests pin), so the cursor would sit in the repository document for
      // good — ~20 KB over a long pass, carried by EVERY read of that
      // document. A run that FAILED keeps its cursor: that one IS resumed.
      ...(terminal ? { cursor: null } : {})
    });
  };
  const runner = (async () => {
    // The lease: the run refreshes it while it lives, so another instance
    // can tell a LIVE run from a dead one. Without it, a second replica
    // would read 'running', judge the run dead, and resume it — two passes
    // over the same concepts at once.
    const leaseRefresh = startLeaseRefresh(repoId);
    try {
      const result = await authorRepoTopicLinks(repoDoc, {
        onProgress,
        dryRun,
        actor,
        cursor,
        isFenced: leaseRefresh.isFenced
      });
      await pending; // the terminal state is durable before the run stops
      // #2196 — the completion evidence, including the fail-soft tally and the
      // run's identity (a repository can carry several completion rows, and a
      // reader must be able to tell which one belongs to which run).
      await writeCompletionAudit(repoId, result, { actor, actorName, sourceIp, startedAt });
      return result;
    } catch (err) {
      logger.error('OKF topic links run failed: ' + err.message, { repo_id: repoId });
      await writeState({
        ...state,
        status: 'failed',
        stage: 'failed',
        error: err.message,
        code: err.code || 'TOPIC_LINK_RUN_FAILED',
        finished_at: new Date().toISOString()
      });
      // #2196 — the completion evidence on the FAILURE path too. The start row
      // is written before the run does any work, so a run that died left a
      // start with no outcome — and the tally the row exists to carry was
      // lost exactly for the runs that needed it.
      await writeCompletionAudit(
        repoId,
        {
          ...state,
          dry_run: !!dryRun,
          error: err.message,
          code: err.code || 'TOPIC_LINK_RUN_FAILED'
        },
        { actor, actorName, sourceIp, startedAt }
      );
      return null;
    } finally {
      leaseRefresh.stop();
      // The lease is released with the run — OURS ONLY. A finished run must
      // not look alive for the next minute and block the operator's next
      // start, and it must not erase the lease of a pass that took over from
      // it (the review round's finding: an unconditional release let a
      // finishing run wipe a live lease, and a third instance could then
      // resume a running pass).
      await releaseLease(repoId).catch((e) =>
        logger.warn('OKF topic links: heartbeat clear failed: ' + e.message, { repo_id: repoId })
      );
      releaseRun(repoId);
    }
  })();
  runner.catch(() => {}); // the runner never rejects; belt-and-braces
  // The cursor is INTERNAL — it certifies which batches are on disk, and it
  // grows with the run. The start response does not need it.
  const publicInitial = { ...initial };
  delete publicInitial.cursor;
  return { ...publicInitial, run_id: startedAt };
}

/** GET /repos/:repo_id/topic-links — the last run's state (poll target). */
async function getTopicLinkRunState(repoDoc) {
  const s = repoDoc.topic_links || null;
  if (!s) return null;
  // The cursor is INTERNAL — it certifies which batches are on disk. The poll
  // endpoint does not need it, and it grows with the run (one entry per done
  // batch), so it is stripped rather than shipped on every poll.
  const rest = { ...s };
  delete rest.cursor;
  // A run left 'running' with no in-flight worker died with the process (the
  // same interruption the suite runner sweeps) — report it honestly rather
  // than showing a spinner that never resolves.
  if (s.status === 'running' && !runGate.has(repoDoc.repo_id)) {
    // …but the run may be alive in ANOTHER instance, and the in-process flag
    // cannot see it. The lease says so — and the lease never leaves the
    // server (the projected document the caller handed in does not carry it),
    // so it is read from the store, where it lives. Without this the poll
    // reported a LIVE run as interrupted (the review round's finding), and
    // the operator was told to start a run that was already running.
    //
    // The LEASE alone is read — the poll runs every 3 s for the whole pass,
    // and the cursor it does not need grows to ~20 KB over a long pass.
    const lease = liveHeartbeat(await readLease(repoDoc.repo_id));
    const aliveElsewhere = !!lease && lease.instance !== INSTANCE_ID;
    if (!aliveElsewhere) {
      return { ...rest, status: 'failed', error: 'the run was interrupted before it finished' };
    }
  }
  return rest;
}

module.exports = {
  LINK_TYPES,
  RUN_STATE_AQL,
  // The LEASE statements — exported so the suite can pin the date function
  // they use (the deployed ArangoDB has only the ones the repo already uses;
  // see the live catch of 2026-11-29 in the service's own comment).
  LEASE_TAKE_AQL,
  LEASE_REFRESH_AQL,
  LEASE_RELEASE_AQL,
  REPOS_COLLECTION,
  // The lease holder — exported so the test suite can prove that a lease held
  // by THIS instance is void and that a foreign one is not.
  INSTANCE_ID,
  authorRepoTopicLinks,
  // The IMPORT path's pass, under the same guards the editor's start uses.
  authorRepoTopicLinksGuarded,
  startTopicLinkRun,
  getTopicLinkRunState,
  // pure, exported for unit tests
  buildNeighborIndex,
  buildReduceIndex,
  buildLinkMapPrompt,
  buildBatches,
  resolveHandle,
  reduceProposals,
  tokensFor,
  norm,
  enabled,
  // #2196 — the resume cursor, exported so its contract is unit-pinned
  batchKey,
  emptyCursor,
  normalizeCursor,
  batchesToSkip,
  advanceCursor
};
