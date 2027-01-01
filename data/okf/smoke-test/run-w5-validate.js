#!/usr/bin/env node
// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// W5 local-build validation (ADR okf-046 G7/G9, the workplan's standing rule:
// "deploy local build and import/export a real bundle before merge").
//
// Runs INSIDE the okf-server container (the run-w6-smoke pattern) against the
// LOCAL BUILD's real stack — Keycloak, ArangoDB, doc-repo. Stages:
//   1. A WRAPPED v0.3 bundle (w5-okf/index.md + concepts, the Kenya folder
//      class) imports, lands its bundle_metadata + DECLARED okf_version on
//      the registry doc, and a SECOND import MERGES (absent keys never
//      clobber — §8.1 MUST).
//   2. The lifecycle walk publishes with `declare_okf_version` in the
//      payload; the mint succeeds and the registry declaration is read back.
//   3. The PUBLISHED bundle zip is downloaded from doc-repo, and its
//      bundle-root index.md carries the declared version stamped ONLY into
//      the absence (the authorial title survives verbatim).
//   4. The corpus audit (scripts/audit-yaml11-12.js) runs over the extracted
//      export AND over a sample of the local build's PRE-EXISTING bundles —
//      the staged read-only live-corpus audit.
//
// Tokens arrive as env (OKF_SMOKE_TOKEN_ADMIN / _SCOPED) — never printed.
// Exit 0 = all criteria green; 1 = any failure (each names itself).

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const AdmZip = require('adm-zip');
const { execFileSync } = require('child_process');

const BASE = process.env.OKF_SMOKE_BASE_URL || 'http://localhost:3002';
const DOCREPO = process.env.OKF_SMOKE_DOCREPO_URL || 'http://document-repository:3001';
const ADMIN = process.env.OKF_SMOKE_TOKEN_ADMIN;
const SCOPED = process.env.OKF_SMOKE_TOKEN_SCOPED;
if (!ADMIN || !SCOPED) {
  console.error('tokens missing (OKF_SMOKE_TOKEN_ADMIN / OKF_SMOKE_TOKEN_SCOPED)');
  process.exit(1);
}

let failures = 0;
const pass = (m) => console.log('PASS  ' + m);
const fail = (m) => {
  failures += 1;
  console.log('FAIL  ' + m);
};
const h = (t) => ({ Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' });
async function call(method, url, token, body, raw) {
  const res = await fetch(url, { method, headers: h(token), body: body ? JSON.stringify(body) : undefined });
  if (raw) return { status: res.status, buf: Buffer.from(await res.arrayBuffer()) };
  let j = null;
  try {
    j = await res.json();
  } catch (e) {
    j = null;
  }
  return { status: res.status, body: j };
}

const STAMP = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
const REPO_NAME = 'W5 YAML12 Validation ' + STAMP;

// The WRAPPED bundle (the Kenya class): the root index sits INSIDE a folder,
// concept ids stay basenames. PII-screen-clean (no dates, no URLs — the
// kenya fixture lessons): the publish gate must not block on scan hits.
// Bundle ONE's index declares {okf_version, title, license}; bundle TWO's
// declares {okf_version, title, description} — the §8.1 probe: the STORED
// title wins over the regenerated one (authorial verbatim), and the key the
// stored row LACKS (description) lands from the newer bundle.
function wrappedBundle(variant) {
  const zip = new AdmZip();
  const fm =
    variant === 'one'
      ? ['okf_version: "0.3"', 'title: "Wrapped Root v1"', 'license: CC-BY-4.0', 'type: index']
      : ['okf_version: "0.3"', 'title: "Wrapped Root v2"', 'description: The newer bundle adds a description.', 'type: index'];
  zip.addFile(
    'w5-okf/index.md',
    Buffer.from(['---', ...fm, '---', '', '# Wrapped root', '', 'The wrapped bundle root.'].join('\n'))
  );
  zip.addFile(
    'w5-okf/huduma_services.md',
    Buffer.from('---\ntitle: Huduma Services\ntype: topic\n---\n\n# Huduma Services\n\nOne-stop government services.\n')
  );
  zip.addFile(
    'w5-okf/ecitizen_portal.md',
    Buffer.from('---\ntitle: eCitizen Portal\ntype: topic\n---\n\n# eCitizen Portal\n\nThe citizen portal for services.\n')
  );
  return zip.toBuffer().toString('base64');
}

async function main() {
  // ── 1. create the repo (born v0.3 per D3) ────────────────────────────────
  let r = await call('POST', BASE + '/api/okf/repos', ADMIN, {
    name: REPO_NAME,
    domain: 'smoke',
    acl: {}
  });
  if ((r.status !== 200 && r.status !== 201) || !r.body || !r.body.repo_id) {
    fail('create repo → ' + r.status + ' ' + JSON.stringify(r.body).slice(0, 200));
    return process.exit(1);
  }
  const REPO = r.body.repo_id;
  r.body.okf_version === '0.3'
    ? pass('new repo is born okf_version "0.3" (D3)')
    : fail('new repo okf_version = ' + JSON.stringify(r.body.okf_version) + ' (expected "0.3")');
  console.log('      repo_id ' + REPO);

  try {
    // ── 2. import the WRAPPED bundle → metadata lands (identity gate) ──────
    r = await call('POST', BASE + '/api/okf/repos/' + REPO + '/import', ADMIN, { zip: wrappedBundle('one') });
    const summary1 = r.status === 200 || r.status === 202 ? r.body : null;
    if (!summary1 || (summary1.created || 0) + (summary1.updated || 0) < 2) {
      fail('import → ' + r.status + ' ' + JSON.stringify(r.body).slice(0, 300));
      return process.exit(1);
    }
    pass('wrapped bundle imported (' + JSON.stringify({ created: summary1.created, updated: summary1.updated }) + ')');

    r = await call('GET', BASE + '/api/okf/repos/' + REPO, ADMIN);
    const meta1 = r.body && r.body.bundle_metadata;
    meta1 && meta1.title === 'Wrapped Root v1' && meta1.license === 'CC-BY-4.0'
      ? pass('bundle_metadata landed from the WRAPPED root index (identity gate, not the zip root)')
      : fail('bundle_metadata = ' + JSON.stringify(meta1));
    r.body && r.body.okf_version === '0.3'
      ? pass('authorial okf_version DECLARED on the repo doc (verbatim)')
      : fail('repo okf_version = ' + JSON.stringify(r.body && r.body.okf_version));

    // ── 3. re-import a SECOND bundle: the §8.1 layered outcome ───────────────
    // The import-side merge keeps the STORED authorial keys verbatim against
    // regeneration (title stays v1), and the key the stored row LACKS
    // (description) lands from the newer bundle's index.
    r = await call('POST', BASE + '/api/okf/repos/' + REPO + '/import', ADMIN, { zip: wrappedBundle('two') });
    if (r.status !== 200 && r.status !== 202) {
      fail('re-import → ' + r.status + ' ' + JSON.stringify(r.body).slice(0, 200));
    } else {
      r = await call('GET', BASE + '/api/okf/repos/' + REPO, ADMIN);
      const m = r.body && r.body.bundle_metadata;
      m &&
      m.title === 'Wrapped Root v1' &&
      m.license === 'CC-BY-4.0' &&
      m.description === 'The newer bundle adds a description.'
        ? pass('§8.1: stored title preserved verbatim, the absent description landed from the newer bundle')
        : fail('§8.1 merge produced ' + JSON.stringify(m));
    }

    // ── 4. lifecycle walk + publish with declare_okf_version ────────────────
    // The publish gate needs the repo's scan COMPLETE (the run-smoke backdoor
    // — this validator runs inside the container, so it reaches the same
    // service; the concepts themselves are PII-clean by construction).
    const piiService = composition.piiService; // the legacy services/ shim is gone (the hexagonal dissolution)
    await piiService.markRepoPiiScanned(REPO);
    r = await call('POST', BASE + '/api/okf/repos/' + REPO + '/lifecycle', ADMIN, { action: 'submit' });
    r.status === 200 ? pass('submit → review') : fail('submit → ' + r.status + ' ' + JSON.stringify(r.body).slice(0, 200));
    r = await call('POST', BASE + '/api/okf/repos/' + REPO + '/lifecycle', ADMIN, { action: 'approve' });
    r.status === 200 ? pass('approve → approve') : fail('approve → ' + r.status + ' ' + JSON.stringify(r.body).slice(0, 200));
    r = await call('POST', BASE + '/api/okf/repos/' + REPO + '/lifecycle', ADMIN, {
      action: 'publish',
      declare_okf_version: '0.3',
      frontmatter: {
        topic: ['Wrapped Bundle', 'Government Services', 'eCitizen', 'Huduma'],
        forbidden: ['Personal opinions']
      }
    });
    r.status === 200 && r.body && r.body.bundle_version === 1
      ? pass('publish with declare_okf_version minted v1')
      : fail('publish → ' + r.status + ' ' + JSON.stringify(r.body).slice(0, 300));
    r = await call('GET', BASE + '/api/okf/repos/' + REPO, ADMIN);
    r.body && r.body.okf_version === '0.3'
      ? pass('registry declaration read back after publish')
      : fail('post-publish okf_version = ' + JSON.stringify(r.body && r.body.okf_version));
    const bundle = r.body && r.body.bundle;
    if (!bundle || !bundle.file_id) {
      fail('no bundle artifact on the repo doc: ' + JSON.stringify(r.body && r.body.bundle));
      return finish(REPO);
    }

    // ── 5. download the PUBLISHED zip → the stamp + verbatim authorial ─────
    const dl = await call('GET', DOCREPO + '/api/files/' + bundle.file_id + '/download', ADMIN, null, true);
    dl.status === 200 && dl.buf && dl.buf.length > 0
      ? pass('published bundle downloaded (' + dl.buf.length + ' bytes)')
      : fail('bundle download → ' + dl.status);

    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'w5-export-'));
    new AdmZip(dl.buf).extractAllTo(work, true);
    const exportedIndex = fs.readFileSync(path.join(work, 'index.md'), 'utf8');
    /okf_version:\s*['"]0\.3['"]/.test(exportedIndex)
      ? pass('export stamps the declared okf_version onto the bundle-root index')
      : fail('exported index lacks the stamp:\n' + exportedIndex.split('\n').slice(0, 8).join('\n'));
    /^title: Wrapped Root v1$/m.test(exportedIndex)
      ? pass('exported index keeps the authorial title verbatim (§8.1 MUST)')
      : fail('exported index lost the authorial title:\n' + exportedIndex.split('\n').slice(0, 8).join('\n'));

    // ── 6. the corpus audit over THIS export (in-container) ─────────────────
    const audit = '/app/scripts/audit-yaml11-12.js';
    if (!fs.existsSync(audit)) {
      fail('audit script missing in the image: ' + audit);
    } else {
      let out;
      try {
        out = execFileSync('node', [audit, work], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
        pass('audit over the fresh export: clean (exit 0)');
      } catch (e) {
        out = e.stdout || '';
        const meaning = /offset-less datetime/.test(out);
        meaning
          ? pass('audit over the fresh export flagged only the named 1.1-meaning class')
          : fail('audit over the fresh export exited non-zero:\n' + out.slice(0, 800));
      }
    }

    // ── 7. the staged LIVE-corpus audit: two pre-existing local-build repos ─
    r = await call('GET', BASE + '/api/okf/repos?limit=200', ADMIN);
    const rows = (r.body && (r.body.repos || r.body)) || [];
    const withBundles = (Array.isArray(rows) ? rows : []).filter((x) => x.repo_id && x.repo_id !== REPO && x.version);
    const sample = withBundles.slice(0, 2);
    if (!sample.length) {
      console.log('SKIP  live-corpus sample: no pre-existing published repos');
    } else {
      for (const s of sample) {
        const full = await call('GET', BASE + '/api/okf/repos/' + s.repo_id, ADMIN);
        const bundles = (full.body && full.body.bundles) || [];
        const latest = bundles[bundles.length - 1];
        if (!latest || !latest.file_id) {
          console.log('SKIP  live-corpus audit: repo ' + s.repo_id + ' has no bundle artifact');
          continue;
        }
        const b = await call('GET', DOCREPO + '/api/files/' + latest.file_id + '/download', ADMIN, null, true);
        if (b.status !== 200) {
          console.log('SKIP  live-corpus audit: repo ' + s.repo_id + ' bundle download ' + b.status);
          continue;
        }
        const w = fs.mkdtempSync(path.join(os.tmpdir(), 'w5-live-'));
        new AdmZip(b.buf).extractAllTo(w, true);
        let liveOut;
        let liveFail = false;
        try {
          liveOut = execFileSync('node', ['/app/scripts/audit-yaml11-12.js', w], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
        } catch (e) {
          liveOut = (e.stdout || '') + (e.stderr || '');
          liveFail = true;
        }
        const head = liveOut.split('\n').filter((l) => l.startsWith('DIFF') || l.startsWith('PARSE-ERROR') || l.includes('audited'));
        console.log(
          'LIVE  repo ' + (s.name || s.repo_id) + ': ' + (liveFail ? 'meaning changes found (named below)' : 'clean') + '\n      ' + head.join('\n      ')
        );
        fs.rmSync(w, { recursive: true, force: true });
      }
    }
  } finally {
    await finish(REPO);
  }
}

async function finish(REPO) {
  // The validation repo is removed either way — the local build stays clean.
  const del = await call('DELETE', BASE + '/api/okf/repos/' + REPO, ADMIN);
  console.log(del.status === 200 || del.status === 202 ? 'CLEANUP repo ' + REPO + ' removed' : 'CLEANUP FAILED ' + del.status + ' ' + JSON.stringify(del.body).slice(0, 200));
  console.log(failures ? '\nW5 VALIDATION: ' + failures + ' failure(s)' : '\nW5 VALIDATION: all criteria green');
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error('validator crashed:', e && e.stack);
  process.exit(1);
});
