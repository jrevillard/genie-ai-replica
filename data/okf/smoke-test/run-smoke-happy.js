// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// OKF HAPPY-PATH smoke: drives the FULL clean-bundle lifecycle of
// kenya-bundle-clean (5 conforming concepts, NO bad_concept) into a DEDICATED
// repo through the real HTTP API: zip import (POST /import), the lifecycle
// walk (submit -> approve -> publish v1 -> ingest), the RAG drain, then the
// version-threading re-entry (modified re-import -> retract -> publish v2 ->
// ingest), and — by default (OKF_SMOKE_CLEANUP=none) — PERSISTS the artifacts
// so the doc-repo UI shows the bundle zip + its full ingestion lifecycle log.
// Run INSIDE the okf-server container (same procedure as run-smoke.js):
//   docker cp data/okf/smoke-test/kenya-bundle-clean <container>:/app/kenya-bundle-clean
//   docker cp data/okf/smoke-test/kenya-bundle-clean.zip <container>:/app/kenya-bundle-clean.zip
//   docker cp data/okf/smoke-test/run-smoke-happy.js <container>:/app/run-smoke-happy.js
//   docker exec -e OKF_SMOKE_TOKEN_ADMIN=<...> <container> node /app/run-smoke-happy.js
//
// Cleanup modes (OKF_SMOKE_CLEANUP): 'none' (leave artifacts for UI inspection),
// 'only' (remove a prior run's artifacts and exit), 'full' (run everything, then
// clean — the default). Success criteria (smoke-test-integrity rule):
//   1. All 5 concepts parse + ZERO conformance issues (clean bundle).
//   2. HTTP zip import -> 202 (total=5, enqueued=5, rejected=0).
//   3. Only ONE files doc exists for the repo (the bundle zip — content-only).
//   4. Lifecycle walk: submit -> approve -> publish mints okf:v1 (repo
//      version=1), the manifest snapshots all 5 concepts with the STORED
//      canonical hashes; lifecycle ingest arms the drain (import does NOT
//      drain — the D1 contract) and all 5 concepts drain to indexed (chunks
//      carry concept_id — WP-C).
//   5. Modified re-import: 4 dedup-skipped + 1 enqueued carrying
//      bundle_version=1; the documented re-entry (retract -> submit ->
//      approve -> publish v2 -> ingest) re-drains the repo, and ALL the
//      modified concept's chunk docs carry bundle_version=1 (ADR-031
//      threading — the publish requeue preserves the row's stamp).
//   6. Version list [v2, v1] newest-first; manifest v1 INTACT (INSERT-only
//      ledger).
//   7. CLEANUP=full/only: graph collections physically dropped, zero leftovers.

const fs = require('fs');
const path = require('path');
// No gray-matter here: this harness runs INSIDE the okf-server container on
// imported bundles, so the front-matter reader is the wrapper the ingest
// itself uses (#2008 finding 2).
const parserService = require('./services/parser-service');
const conformanceService = require('./services/conformance-service');
const piiService = require('./services/pii-service');
const ingestService = require('./services/ingest-service');
const versionService = require('./services/version-service');
const repositoryService = require('./services/repository-service');
const dbService = require('./shared-lib/db-connection-service');

const BUNDLE_DIR = process.env.OKF_SMOKE_BUNDLE_DIR || '/app/kenya-bundle-clean';
const BUNDLE_ZIP = process.env.OKF_SMOKE_BUNDLE_ZIP || '/app/kenya-bundle-clean.zip';
const DOMAIN = 'smoke-happy';
const EXPECTED_CONCEPTS = 5;
const EXPECTED_ISSUES = 0;
const GOOD_FILES = [
  'index.md',
  'ecitizen_digital_payments.md',
  'huduma_kenya.md',
  'ministry_of_public_service.md',
  'service_directory.md'
];
const SELECTED_LABELS = [
  'Digital Government Services',
  'Public Service Administration',
  'eCitizen',
  'Huduma Kenya',
  'Ministry of Public Service',
  'Service Directory'
];
const CLEANUP = (process.env.OKF_SMOKE_CLEANUP || 'full').toLowerCase();
if (!['full', 'none', 'only'].includes(CLEANUP)) {
  console.error(`OKF_SMOKE_CLEANUP must be 'full' | 'none' | 'only' (got '${CLEANUP}')`);
  process.exit(1);
}

let failures = 0;
function fail(msg) {
  failures += 1;
  console.error('FAIL  ' + msg);
}
function pass(msg) {
  console.log('PASS  ' + msg);
}

async function call(method, url, token, body) {
  const res = await fetch(url, {
    method,
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined
  });
  let j = null;
  try {
    j = await res.json();
  } catch {
    /* non-json */
  }
  return { status: res.status, body: j };
}

async function aqlAll(query, bind) {
  const d = await dbService.getConnection('default');
  return (await d.query(query, bind)).all();
}

/** Remove every smoke-happy repo + its physical graph, then assert zero leftovers. */
async function cleanupHappyRepos(db) {
  const repos = await aqlAll(`FOR r IN okf_repositories FILTER r.domain == '${DOMAIN}' RETURN KEEP(r, ['repo_id'])`);
  // Enumerate the versioned graph names BEFORE the cascade: the remove and
  // the belt-and-braces purge below delete the meta rows this enumeration
  // reads — listing them after would always yield an empty set and the
  // leftover probe would only ever cover OKF_<repo_id>*.
  const graphNamesByRepo = {};
  for (const r of repos) {
    graphNamesByRepo[r.repo_id] = await aqlAll(
      'FOR m IN okf_concepts_meta FILTER m.repo_id == @r AND m.graph_name != null COLLECT g = m.graph_name RETURN g',
      { r: r.repo_id }
    );
  }
  for (const r of repos) {
    try {
      await repositoryService.remove(r.repo_id, { sub: 'smoke-run' });
      console.log('  repo ' + r.repo_id + ' removed (graph + meta + files + versions cascaded)');
    } catch (e) {
      console.log('  repo ' + r.repo_id + ' remove skipped: ' + e.message);
    }
  }
  // Belt-and-braces purge of any orphaned rows a crashed prior run left
  // (meta rows and versions key on repo_id, not domain).
  for (const r of repos) {
    await aqlAll('FOR m IN okf_concepts_meta FILTER m.repo_id == @r REMOVE m IN okf_concepts_meta', { r: r.repo_id });
    await aqlAll('FOR v IN okf_versions FILTER v.repo_id == @r REMOVE v IN okf_versions', { r: r.repo_id });
    await aqlAll('FOR f IN files FILTER f.repo_id == @r REMOVE f IN files', { r: r.repo_id });
  }
  // Physically-dropped proof per repo graph (a removed repo's collections are
  // gone). Versioned serving graphs are named OKF_<slug(name)>_v<N> — derived
  // from the repo NAME, never the repo_id — so the names come from the meta
  // enumeration taken before the cascade.
  const leftovers = [];
  for (const r of repos) {
    const names = [...(graphNamesByRepo[r.repo_id] || []), 'OKF_' + r.repo_id];
    for (const g of names) {
      for (const suffix of ['_SOURCE', '_ENTITY', '_HAS_SOURCE', '_LINKS_TO']) {
        try {
          await db.collection(g + suffix).get();
          leftovers.push(g + suffix);
        } catch {
          /* dropped — expected */
        }
      }
    }
  }
  leftovers.length === 0
    ? pass('cleanup: all OKF_{happy}_* collections physically dropped')
    : fail('cleanup leftovers: ' + leftovers);
}

async function main() {
  const db = await dbService.getConnection('default');
  const ADMIN = process.env.OKF_SMOKE_TOKEN_ADMIN;
  const BASE = process.env.OKF_SMOKE_BASE_URL || 'http://localhost:3002';

  if (CLEANUP === 'only') {
    console.log("CLEANUP-ONLY: removing the previous happy-run's artifacts...");
    await cleanupHappyRepos(db);
    process.exit(failures > 0 ? 1 : 0);
  }

  console.log(`OKF happy smoke: bundle=${BUNDLE_DIR} concepts=${EXPECTED_CONCEPTS} cleanupMode=${CLEANUP}`);
  if (!ADMIN) {
    fail('missing OKF_SMOKE_TOKEN_ADMIN env');
    process.exit(1);
  }

  // === Create the OKF repo via the real HTTP API ===
  // (CLEANUP=full: hard-clean any prior run first so the run is deterministic.)
  if (CLEANUP === 'full') await cleanupHappyRepos(db);
  const createRes = await call('POST', `${BASE}/api/okf/repos`, ADMIN, {
    name: 'Kenya Government Services Knowledge Base (smoke happy)',
    domain: DOMAIN,
    acl: { required_scopes: [] }
  });
  if (createRes.status !== 201 || !createRes.body || !createRes.body.repo_id) {
    fail('repo create -> ' + createRes.status + ' ' + JSON.stringify(createRes.body).substring(0, 200));
    process.exit(1);
  }
  const happyRepo = createRes.body.repo_id;
  pass('OKF repository (HAPPY) created via API: repo_id=' + happyRepo);

  // === Parse the bundle files (control-plane) ===
  const files = fs
    .readdirSync(BUNDLE_DIR)
    .filter((f) => f.endsWith('.md'))
    .sort();
  if (files.length !== EXPECTED_CONCEPTS) {
    fail('expected ' + EXPECTED_CONCEPTS + ' concept files, found ' + files.length);
    process.exit(1);
  }
  for (const file of files) {
    const raw = fs.readFileSync(path.join(BUNDLE_DIR, file), 'utf8');
    const parsed = await parserService.parseConcept(raw, { repo_id: happyRepo, path: file });
    const { issues } = conformanceService.validateConcept(parsed);
    if (issues.length !== EXPECTED_ISSUES) {
      fail(file + ': expected 0 issues, got ' + issues.length);
    } else {
      pass(file + ': parsed + 0 conformance issues');
    }
  }

  // === Import the bundle via the real HTTP API (POST /import; the retired
  // POST /ingest answers 410 ROUTE_RETIRED — import ≠ RAG, David 2026-09-04) ===
  const zipB64 = fs.readFileSync(BUNDLE_ZIP).toString('base64');
  const r1 = await call('POST', `${BASE}/api/okf/repos/${happyRepo}/import`, ADMIN, {
    zip: zipB64,
    bundle_name: 'kenya-bundle-clean.zip',
    labels: SELECTED_LABELS
  });
  if (r1.status !== 202) {
    fail('zip import -> ' + r1.status + ' ' + JSON.stringify(r1.body).substring(0, 200));
    process.exit(1);
  }
  const summary = r1.body || {};
  summary.total === EXPECTED_CONCEPTS && summary.enqueued === EXPECTED_CONCEPTS && (summary.rejected || 0) === 0
    ? pass('zip import -> 202 (total=' + summary.total + ', enqueued=' + summary.enqueued + ', rejected=0)')
    : fail('zip import summary: ' + JSON.stringify(summary));

  // === Content-only (WP-C): the bundle zip is the ONLY files doc ===
  // (checked right after the import: the doc is created at import time and
  // nothing later in the run adds one.)
  const repoFiles = await aqlAll(
    "FOR f IN files FILTER f.repo_id == @r RETURN KEEP(f, ['file_id','file_name','is_bundle'])",
    { r: happyRepo }
  );
  repoFiles.length === 1 && repoFiles[0].is_bundle === true && repoFiles[0].file_name === 'kenya-bundle-clean.zip'
    ? pass('content-only: exactly ONE files doc (the bundle zip) — no per-concept files docs')
    : fail('content-only: expected 1 bundle-zip files doc, got ' + JSON.stringify(repoFiles));

  // === Lifecycle walk v1 (import ≠ RAG, David 2026-09-04): the drain arms
  // ONLY at the lifecycle ingest transition, and ingest refuses without a
  // published bundle — a field written ONLY by the lifecycle publish
  // transition (409 NO_BUNDLE gate). The direct-mint calls the pre-split
  // harness made never wrote repo.bundle, so this walk replaces them (the
  // #1568 pattern proven on run-smoke.js). ===
  await piiService.markRepoPiiScanned(happyRepo);
  let resp = await call('POST', `${BASE}/api/okf/repos/${happyRepo}/lifecycle`, ADMIN, { action: 'submit' });
  resp.status === 200 && resp.body.lifecycle_state === 'review'
    ? pass('lifecycle v1: submit -> review')
    : fail('lifecycle v1 submit -> ' + resp.status + ' ' + JSON.stringify(resp.body).substring(0, 200));
  resp = await call('POST', `${BASE}/api/okf/repos/${happyRepo}/lifecycle`, ADMIN, { action: 'approve' });
  resp.status === 200 && resp.body.lifecycle_state === 'approve'
    ? pass('lifecycle v1: approve -> approve')
    : fail('lifecycle v1 approve -> ' + resp.status + ' ' + JSON.stringify(resp.body).substring(0, 200));
  resp = await call('POST', `${BASE}/api/okf/repos/${happyRepo}/lifecycle`, ADMIN, { action: 'publish' });
  if (resp.status !== 200 || !resp.body || resp.body.bundle_version !== 1) {
    fail('lifecycle v1 publish -> ' + resp.status + ' ' + JSON.stringify(resp.body).substring(0, 300));
    process.exit(1);
  }
  pass('lifecycle v1: publish minted okf:v1 (bundle ' + (resp.body.bundle && resp.body.bundle.file_name) + ')');
  const repoDoc1 = await db.collection('okf_repositories').document(happyRepo);
  repoDoc1.version === 1 && repoDoc1.okf_tag === 'okf:v1'
    ? pass('mint v1: repo doc version=1 + okf_tag=okf:v1 stamped')
    : fail('repo doc after mint: ' + JSON.stringify({ version: repoDoc1.version, okf_tag: repoDoc1.okf_tag }));
  const manifest1 = await versionService.getVersion(happyRepo, 1);
  const metaHashes = await aqlAll(
    "FOR m IN okf_concepts_meta FILTER m.repo_id == @r SORT m.concept_id RETURN KEEP(m, ['concept_id','content_hash'])",
    { r: happyRepo }
  );
  manifest1.concept_count === EXPECTED_CONCEPTS &&
  Array.isArray(manifest1.concepts) &&
  manifest1.concepts.every(
    (c, i) => c.concept_id === metaHashes[i].concept_id && c.content_hash === metaHashes[i].content_hash
  )
    ? pass('manifest v1: all ' + EXPECTED_CONCEPTS + ' concepts snapshotted with the STORED canonical hashes')
    : fail(
        'manifest v1 mismatch: ' +
          JSON.stringify(manifest1.concepts && manifest1.concepts.slice(0, 2)) +
          ' vs ' +
          JSON.stringify(metaHashes.slice(0, 2))
      );
  manifest1.okf_tag === 'okf:v1' && manifest1.trigger === 'publish' && typeof manifest1.minted_at === 'string'
    ? pass('manifest v1: okf:v1 + trigger + minted_at recorded')
    : fail('manifest v1 metadata: ' + JSON.stringify(manifest1));

  // === INGEST — arms the async RAG drain (the lifecycle ingest transition is
  // the ONLY writer of rag_drain_active; the worker's claim query filters on
  // it — rows of a disarmed repo are invisible to every lane) ===
  resp = await call('POST', `${BASE}/api/okf/repos/${happyRepo}/lifecycle`, ADMIN, { action: 'ingest' });
  (resp.status === 200 || resp.status === 202) &&
  (resp.body.ingesting === true || resp.body.already === true || resp.body.ok === true)
    ? pass('lifecycle v1: ingest armed the drain')
    : fail('lifecycle v1 ingest -> ' + resp.status + ' ' + JSON.stringify(resp.body).substring(0, 300));

  // === Drain v1: wait for the 5 happy concepts to transition to indexed ===
  const conceptIds = GOOD_FILES.map((f) => f.replace(/\.md$/, ''));
  const statuses = {};
  for (let i = 0; i < 200; i++) {
    // ~50 min cap
    await new Promise((res) => setTimeout(res, 15000));
    const rows = await aqlAll(
      'FOR m IN okf_concepts_meta FILTER m.repo_id == @r AND m.concept_id IN @cids ' +
        "RETURN KEEP(m, ['concept_id','index_status','chunk_count'])",
      { r: happyRepo, cids: conceptIds }
    );
    let allIndexed = true;
    let allTerminal = true;
    for (const cid of conceptIds) {
      if (statuses[cid]) continue;
      const row = rows.find((x) => x.concept_id === cid);
      if (row && row.index_status === 'indexed') {
        statuses[cid] = row.index_status + ':' + (row.chunk_count || 0);
        console.log('  ' + cid + ' -> ' + statuses[cid]);
      } else if (row && ['failed', 'rejected'].includes(row.index_status)) {
        // Terminal without success: record it — the loop must exit instead of
        // polling a settled outcome for the remaining cap.
        statuses[cid] = row.index_status;
        console.log('  ' + cid + ' -> ' + statuses[cid] + ' (terminal)');
        allIndexed = false;
      } else {
        allIndexed = false;
        allTerminal = false;
      }
    }
    if (allIndexed && Object.keys(statuses).length === conceptIds.length) break;
    if (allTerminal && Object.keys(statuses).length === conceptIds.length) break;
  }
  const indexed = conceptIds.filter((c) => statuses[c] && statuses[c].split(':')[0] === 'indexed');
  indexed.length === conceptIds.length
    ? pass('HAPPY PATH: all ' + conceptIds.length + ' concepts INDEXED')
    : fail('HAPPY PATH: ' + indexed.length + '/' + conceptIds.length + ' indexed (' + JSON.stringify(statuses) + ')');

  // === Settle-wait v1: the worker promotes the serving graph AFTER the last
  // row indexes (_settleIngest sets ingested_at + disarms the drain). The
  // re-entry below needs the settled state — retracting a mid-drain repo is
  // the wedge-recovery escape, not a deterministic step. ===
  let settled = false;
  for (let i = 0; i < 40 && !settled; i++) {
    await new Promise((res) => setTimeout(res, 15000));
    const doc = await db.collection('okf_repositories').document(happyRepo);
    settled = !!doc.ingested_at && doc.rag_drain_active !== true;
  }
  settled
    ? pass('settle v1: serving promoted (ingested_at set, drain disarmed)')
    : fail('settle v1: drain never settled in 10 min — skipping the threading re-entry (it needs the settled state)');

  // === Version threading (ADR-031): modified re-import, then the DOCUMENTED
  // re-entry drains it — never a race. After the v1 settle the drain is
  // DISARMED and nothing re-arms a bare re-import (the lifecycle ingest
  // re-call short-circuits `already: true` without arming; reingestFailed
  // queues failed concepts only). The documented path for new content is the
  // step-6 loop: retract -> submit -> approve -> publish v2 (which requeues
  // every row for the re-drain) -> ingest. The publish requeue RESETS
  // index_status but PRESERVES each row's bundle_version stamp, and the
  // worker passes the row's stamp to dataprep — so the modified concept's
  // chunks come out stamped with the version that imported them (v1). ===
  if (settled) {
    const concepts = await Promise.all(
      files.map(async (f) => {
        const { frontmatter, body } = await parserService.parseConcept(
          fs.readFileSync(path.join(BUNDLE_DIR, f), 'utf8'),
          {
            path: f
          }
        );
        return { path: f, frontmatter, body: body.trim() };
      })
    );
    const modified = concepts.map((c) =>
      c.path === 'service_directory.md'
        ? {
            ...c,
            body:
              c.body +
              '\n\n## Amended (happy version-threading probe)\n\nAdded post-v1 to prove the minted version rides new chunks.\n'
          }
        : c
    );
    const r3 = await ingestService.ingestRepoConcepts(
      happyRepo,
      { concepts: modified, labels: SELECTED_LABELS },
      { sub: 'smoke-run', source_ip: null }
    );
    r3.skipped_dedup === EXPECTED_CONCEPTS - 1 && r3.enqueued === 1
      ? pass(
          'modified re-import: ' + (EXPECTED_CONCEPTS - 1) + ' dedup-skipped, 1 enqueued (changed concept carries v1)'
        )
      : fail('modified re-import summary: ' + JSON.stringify({ skipped: r3.skipped_dedup, enqueued: r3.enqueued }));

    // Re-entry walk (the step-6 loop, Kenya ruling): a retracted repo's ONLY
    // exit is submit; the re-entry mints v2 of the SAME repository (D-V4).
    let resp = await call('POST', `${BASE}/api/okf/repos/${happyRepo}/lifecycle`, ADMIN, { action: 'retract' });
    resp.status === 200 && resp.body.lifecycle_state === 'retracted'
      ? pass('re-entry: retract -> retracted (edit window opens)')
      : fail('re-entry retract -> ' + resp.status + ' ' + JSON.stringify(resp.body).substring(0, 200));
    resp = await call('POST', `${BASE}/api/okf/repos/${happyRepo}/lifecycle`, ADMIN, { action: 'submit' });
    resp.status === 200 && resp.body.lifecycle_state === 'review'
      ? pass('re-entry: submit -> review')
      : fail('re-entry submit -> ' + resp.status + ' ' + JSON.stringify(resp.body).substring(0, 200));
    resp = await call('POST', `${BASE}/api/okf/repos/${happyRepo}/lifecycle`, ADMIN, { action: 'approve' });
    resp.status === 200 && resp.body.lifecycle_state === 'approve'
      ? pass('re-entry: approve -> approve')
      : fail('re-entry approve -> ' + resp.status + ' ' + JSON.stringify(resp.body).substring(0, 200));
    resp = await call('POST', `${BASE}/api/okf/repos/${happyRepo}/lifecycle`, ADMIN, { action: 'publish' });
    resp.status === 200 && resp.body.bundle_version === 2
      ? pass('re-entry: publish minted okf:v2 of the SAME repository (D-V4)')
      : fail('re-entry publish v2 -> ' + resp.status + ' ' + JSON.stringify(resp.body).substring(0, 300));
    resp = await call('POST', `${BASE}/api/okf/repos/${happyRepo}/lifecycle`, ADMIN, { action: 'ingest' });
    (resp.status === 200 || resp.status === 202) &&
    (resp.body.ingesting === true || resp.body.already === true || resp.body.ok === true)
      ? pass('re-entry: ingest armed the v2 drain')
      : fail('re-entry ingest -> ' + resp.status + ' ' + JSON.stringify(resp.body).substring(0, 300));

    // Settle-wait v2: the modified concept goes parsed -> indexed AND the
    // worker promotes the serving graph (ingested_at set, drain disarmed).
    // Both conditions matter: ingested_graph_name is written ONLY by the
    // promote (_settleIngest) and retract nulled it — a row-indexed read
    // that lands before the promote would find no graph name at all.
    let versionedSettled = false;
    let versionedTerminal = null;
    for (let i = 0; i < 100 && !versionedSettled && !versionedTerminal; i++) {
      await new Promise((res) => setTimeout(res, 15000));
      const row = (
        await aqlAll(
          "FOR m IN okf_concepts_meta FILTER m.repo_id == @r AND m.concept_id == 'service_directory' " +
            "RETURN KEEP(m, ['index_status','bundle_version'])",
          { r: happyRepo }
        )
      )[0];
      const doc = await db.collection('okf_repositories').document(happyRepo);
      versionedSettled = !!row && row.index_status === 'indexed' && !!doc.ingested_at && doc.rag_drain_active !== true;
      if (row && ['failed', 'rejected'].includes(row.index_status)) versionedTerminal = row.index_status;
    }
    versionedSettled
      ? pass('version threading: the v2 re-drain re-indexed the modified concept and the serving graph settled')
      : fail(
          versionedTerminal
            ? 'versioned concept reached terminal ' + versionedTerminal + ' without re-indexing'
            : 'versioned concept did not re-index (or the v2 graph never settled) in 25 min'
        );

    // Chunk-stamp check against the SERVING graph (the name is written by the
    // settle promote; graphs are versioned by repo NAME — OKF_<slug>_v<N> —
    // never OKF_<repo_id>).
    const servingDoc = await db.collection('okf_repositories').document(happyRepo);
    const servingGraph = servingDoc.ingested_graph_name;
    if (!servingGraph) {
      fail('no ingested_graph_name on the repo doc — cannot locate the v2 serving graph');
    } else {
      const versionedChunks = (
        await aqlAll(
          'FOR c IN `' +
            servingGraph +
            '_SOURCE` FILTER c.concept_id == "service_directory" COLLECT WITH COUNT INTO n RETURN n'
        )
      )[0];
      const versionedStamps = (
        await aqlAll(
          'FOR c IN `' +
            servingGraph +
            '_SOURCE` FILTER c.concept_id == "service_directory" AND c.bundle_version == 1 COLLECT WITH COUNT INTO n RETURN n'
        )
      )[0];
      versionedChunks > 0 && versionedStamps === versionedChunks
        ? pass(
            'version threading VERIFIED: all ' +
              versionedStamps +
              ' service_directory chunk docs carry bundle_version=1'
          )
        : fail('chunk version stamps: ' + versionedStamps + '/' + versionedChunks + ' carry bundle_version=1');
    }

    // === Version list + immutability (D-V4) ===
    const versionList = await versionService.listVersions(happyRepo);
    versionList.length === 2 && versionList[0].bundle_version === 2 && versionList[1].bundle_version === 1
      ? pass('version list: [v2, v1] newest-first')
      : fail('version list: ' + JSON.stringify(versionList.map((v) => v.bundle_version)));
    const repoDoc2 = await db.collection('okf_repositories').document(happyRepo);
    repoDoc2.version === 2 && repoDoc2.okf_tag === 'okf:v2'
      ? pass('re-entry mint v2: repo doc version=2 + okf_tag=okf:v2 stamped')
      : fail('repo doc after re-entry: ' + JSON.stringify({ version: repoDoc2.version, okf_tag: repoDoc2.okf_tag }));
    const manifest1Still = await versionService.getVersion(happyRepo, 1);
    manifest1Still && manifest1Still.bundle_version === 1
      ? pass('immutability: manifest v1 INTACT after minting v2 (INSERT-only ledger)')
      : fail('manifest v1 not intact: ' + JSON.stringify(manifest1Still));
  }

  // === Final state report (the UI-inspection payload) ===
  const m = await aqlAll(
    "FOR m IN okf_concepts_meta FILTER m.repo_id == @r RETURN KEEP(m, ['concept_id','index_status','chunk_count'])",
    { r: happyRepo }
  );
  const bundleFile = (
    await aqlAll(
      "FOR f IN files FILTER f.repo_id == @r AND f.is_bundle == true RETURN KEEP(f, ['file_id','file_name','dataprep'])",
      {
        r: happyRepo
      }
    )
  )[0];
  const bundleLogs = bundleFile
    ? await aqlAll(
        'FOR log IN ingestion_log FILTER log.file_id == @fid SORT log.timestamp ASC RETURN KEEP(log, ["level","stage","message"])',
        { fid: bundleFile.file_id }
      )
    : [];
  console.log('\n=== HAPPY-PATH BUNDLE STATE ===');
  console.log('  repo_id:', happyRepo);
  console.log('  bundle file_id:', bundleFile && bundleFile.file_id);
  console.log('  bundle file_name:', bundleFile && bundleFile.file_name);
  console.log('  bundle dataprep.status:', bundleFile && bundleFile.dataprep && bundleFile.dataprep.status);
  console.log('  bundle ingestion_log entries:', bundleLogs.length);
  for (const l of bundleLogs) {
    console.log(
      '   ',
      (l.level || '?') + ' | ' + String(l.stage || '-').padEnd(15) + ' | ' + String(l.message || '').substring(0, 130)
    );
  }
  console.log('  meta states:');
  m.forEach((r) => console.log('   ', r.concept_id, r.index_status, 'chunks=' + (r.chunk_count || 0)));
  console.log('=== END ===');

  if (CLEANUP === 'full') {
    await cleanupHappyRepos(db);
  } else {
    console.log(
      '  NOTE: CLEANUP=none — the happy repo (' +
        happyRepo +
        '), its bundle doc, and its versioned serving graphs PERSIST for UI inspection. ' +
        'Run OKF_SMOKE_CLEANUP=only to clean up afterward.'
    );
  }

  process.exit(failures > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('SMOKE TEST FAILED:', err.message);
  process.exit(1);
});
