// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// ADR agentic-017 decision D18 — the parity manifest's static gates.
//
// The manifest (parity-manifest.json) is the written contract between
// the legacy query path and the agent service: one row per shared
// retrieval/rerank/generation knob, plus the written waivers. The gate
// asserts the real repository agrees, and — because a pin that never
// fails is worse than no pin — it proves the check CATCHES each drift
// it claims to catch, using the repository's own files as the starting
// point (the same discipline the route-knob pin follows).
//
// Gate (c), the chart RENDER carrying every non-waived agent-read
// name, renders the chart and therefore lives in chart CI
// (scripts/ci/agent-knob-parity.py); this static suite cannot run it.

const fs = require('fs');
const path = require('path');
const { withTree } = require('../validators/temp-tree');
const { parseComposeServiceBlock } = require('../validators/parse-compose');
const {
  validateAgentParityManifest,
  MANIFEST_FILE,
  ENV_CONFIG_FILE,
  QUERY_INSTRUCTION_FILE,
  AGENT_CALIBRATION_FILE,
  AGENT_ADAPTERS_ENV_FILE,
  COMPOSE_FILE,
  REPO_ROOT
} = require('../validators/validate-agent-parity-manifest');

/** The files the pin reads, copied verbatim from the repository. */
function repoFiles() {
  const files = {};
  for (const rel of [
    MANIFEST_FILE,
    ENV_CONFIG_FILE,
    QUERY_INSTRUCTION_FILE,
    AGENT_CALIBRATION_FILE,
    AGENT_ADAPTERS_ENV_FILE,
    COMPOSE_FILE
  ]) {
    files[rel] = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
  }
  return files;
}

/**
 * Rewrite a row in ONE compose service block, named by service.
 *
 * The legacy blocks (okf-server, retriever, chatqna) carry identical
 * rows, so a global first-occurrence replace would mutate the wrong
 * service and prove the wrong leg.
 *
 * @param {string} compose - The docker-compose.yaml content
 * @param {string} service - The compose service whose block is edited
 * @param {string} row - The exact row line (indented) to replace
 * @param {string} replacement - What replaces it ('' drops the row)
 * @returns {string} The compose content with that one row rewritten
 */
function rewriteBlockRow(compose, service, row, replacement) {
  const block = parseComposeServiceBlock(compose, service);
  if (block === null) throw new Error(`the ${service} compose block was not found`);
  if (!block.includes(row)) throw new Error(`the row "${row}" is not in the ${service} compose block`);
  // The replacer is a FUNCTION so `$`-prefixed sequences in the block
  // text (every row carries `${VAR:-default}`) are never read as
  // replacement patterns.
  return compose.replace(block, () => block.replace(row, replacement));
}

function rewriteAgentBlockRow(compose, row, replacement) {
  return rewriteBlockRow(compose, 'agent-service', row, replacement);
}

/** The service config anchor every inverted-sweep fixture appends its
 * probe read after (the RETRIEVER_ARANGO_K load line). */
const K_ANCHOR = 'k=int(source.get("RETRIEVER_ARANGO_K", 20)),';

/**
 * Append a probe read line inside ArangoConfig.load, after the anchor,
 * then run the validator on the tree — the shape every inverted-sweep
 * fixture uses. The probe line itself stays spelled verbatim at each
 * call site; only the append mechanics collapse.
 *
 * @param {object} files - The repo files (manifest edits applied first)
 * @param {string} line - The probe read line to append
 * @param {string} prefix - The temp-tree prefix
 * @param {function} run - Receives the temp-tree root
 */
function withAppendedRead(files, line, prefix, run) {
  files[ENV_CONFIG_FILE] = files[ENV_CONFIG_FILE].replace(K_ANCHOR, `${K_ANCHOR}\n            ${line}`);
  withTree(prefix, files, run);
}

describe('D18 — the parity manifest and the two deployment surfaces agree', () => {
  let result;

  beforeAll(() => {
    result = validateAgentParityManifest();
  });

  test('gates (a) and (b) are clean against the repository', () => {
    expect(result.errors).toEqual([]);
  });

  test('the manifest actually covers the family (a vacuous pass would be a lie)', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, MANIFEST_FILE), 'utf8'));
    const names = manifest.variables.filter((r) => !r.class).map((r) => r.name);
    // Every waived name the ADR lists — nothing else holds a waived row
    // in the manifest (the non-waived agent-read rows are held by gate
    // (b)'s reverse direction: deleting one leaves a code read with no
    // row, which fails the clean-repository test above).
    for (const waived of [
      'RETRIEVER_ARANGO_USE_APPROX_SEARCH',
      'RETRIEVER_ARANGO_NUM_CENTROIDS',
      'RETRIEVER_ARANGO_FETCH_K',
      'RETRIEVER_ARANGO_DISTANCE_THRESHOLD',
      'RETRIEVER_ARANGO_LAMBDA_MULT',
      'RETRIEVER_ARANGO_TRAVERSAL_ENABLED',
      'AGENT_TRANSLATION_MAX_TOKENS',
      'CHATQNA_TYPE'
    ]) {
      expect(names).toContain(waived);
    }
    // The three class-closing rows.
    expect(manifest.variables.some((r) => r.class === 'secrets')).toBe(true);
    expect(manifest.variables.some((r) => r.class === 'client-surface')).toBe(true);
    expect(manifest.variables.some((r) => r.class === 'addressing')).toBe(true);
    // And the manifest is not empty: at least one shared row exists.
    expect(names.length).toBeGreaterThan(20);
  });

  describe('the check on a fixture (each drift it claims to catch)', () => {
    test('gate(a): a knob dropped from the compose agent block is caught', () => {
      const files = repoFiles();
      files[COMPOSE_FILE] = rewriteAgentBlockRow(
        files[COMPOSE_FILE],
        '      - RERANKER_SCORE_TEMPERATURE=${RERANKER_SCORE_TEMPERATURE:-1.0}\n',
        ''
      );
      withTree('agent-parity-a1-', files, (root) => {
        const { errors } = validateAgentParityManifest(root);
        expect(errors.some((e) => e.includes('gate(a)') && e.includes('RERANKER_SCORE_TEMPERATURE'))).toBe(true);
      });
    });

    test('gate(a): a BACKEND row that drifts from the manifest is caught (the backend consumer half)', () => {
      // The manifest's backend-consumer half compares the BACKEND's own
      // compose rows with the manifest rows — the backend carries the
      // translation allowances the agent's answer leg is bounded by. A pin
      // that never fails is worse than no pin, so the half proves it bites
      // on the backend, not only on the agent block.
      const files = repoFiles();
      files[COMPOSE_FILE] = rewriteBlockRow(
        files[COMPOSE_FILE],
        'backend',
        '      - AGENT_TRANSLATION_MAX_CALLS=${AGENT_TRANSLATION_MAX_CALLS:-34}\n',
        '      - AGENT_TRANSLATION_MAX_CALLS=${AGENT_TRANSLATION_MAX_CALLS:-30}\n'
      );
      withTree('agent-parity-backend-', files, (root) => {
        const { errors } = validateAgentParityManifest(root);
        expect(errors.some((e) => e.includes('gate(a)') && e.includes('AGENT_TRANSLATION_MAX_CALLS'))).toBe(true);
      });
    });

    test('gate(a): a compose agent default that drifts from the manifest is caught', () => {
      const files = repoFiles();
      files[COMPOSE_FILE] = rewriteAgentBlockRow(
        files[COMPOSE_FILE],
        '      - RERANKER_SCORE_CALIBRATION=${RERANKER_SCORE_CALIBRATION:-none}\n',
        '      - RERANKER_SCORE_CALIBRATION=${RERANKER_SCORE_CALIBRATION:-sigmoid}\n'
      );
      withTree('agent-parity-a2-', files, (root) => {
        const { errors } = validateAgentParityManifest(root);
        expect(
          errors.some((e) => e.includes('gate(a)') && e.includes('RERANKER_SCORE_CALIBRATION') && e.includes('sigmoid'))
        ).toBe(true);
      });
    });

    test('gate(a): a QUOTED compose default is read the way compose reads it — the matching pair is stripped', () => {
      // compose's dotenv parser strips a MATCHING quote pair before
      // interpolation: `RETRIEVER_ARANGO_SEARCH_MODE:-"vector"` denotes
      // `vector`, the manifest's default. The gate reads the compose
      // default through the SHARED stripQuotes — one quote normalization
      // for both gates — so it must report no drift.
      const files = repoFiles();
      files[COMPOSE_FILE] = rewriteAgentBlockRow(
        files[COMPOSE_FILE],
        '      - RERANKER_SCORE_CALIBRATION=${RERANKER_SCORE_CALIBRATION:-none}\n',
        '      - RERANKER_SCORE_CALIBRATION=${RERANKER_SCORE_CALIBRATION:-"none"}\n'
      );
      withTree('agent-parity-a4qa-', files, (root) => {
        const { errors } = validateAgentParityManifest(root);
        // NO error may name the row at all: the drift message AND the
        // "does not forward it as" one (a compose row grammar that stopped
        // matching the quoted spelling would otherwise pass vacuously).
        expect(errors.some((e) => e.includes('RERANKER_SCORE_CALIBRATION'))).toBe(false);
      });
    });

    test.each(['"vector\'', 'vector"'])(
      'gate(a): a non-matching quote spelling %s is refused as written, not cleaned into an accepted default',
      (spelling) => {
        // compose strips only a MATCHING quote pair, and the gate cannot
        // replay its config-time parse — so both spellings must pass
        // through verbatim. An any-pair strip would read `vector` out of
        // either — the false negative the retrieval-knob gate already
        // guards (#2469); this gate reads the same shared helper, so it
        // must hold the same line.
        const files = repoFiles();
        files[COMPOSE_FILE] = rewriteAgentBlockRow(
          files[COMPOSE_FILE],
          '      - RERANKER_SCORE_CALIBRATION=${RERANKER_SCORE_CALIBRATION:-none}\n',
          '      - RERANKER_SCORE_CALIBRATION=${RERANKER_SCORE_CALIBRATION:-' + spelling + '}\n'
        );
        withTree('agent-parity-a5-', files, (root) => {
          const { errors } = validateAgentParityManifest(root);
          expect(
            errors.some(
              (e) =>
                e.includes('the compose agent default') &&
                e.includes('RERANKER_SCORE_CALIBRATION') &&
                e.includes(spelling)
            )
          ).toBe(true);
        });
      }
    );

    test('gate(a): forwarding a waived knob to the agent surface (the green-wash) is caught', () => {
      const files = repoFiles();
      const manifest = JSON.parse(files[MANIFEST_FILE]);
      const waived = manifest.variables.find((r) => r.name === 'RETRIEVER_ARANGO_USE_APPROX_SEARCH');
      // The waived row is declared agent-consumed for this fixture, then
      // forwarded through the agent-service block: the no-green-wash refusal
      // is the rule under test.
      waived.consumers = [...waived.consumers, 'agent'];
      files[MANIFEST_FILE] = JSON.stringify(manifest, null, 2) + '\n';
      files[COMPOSE_FILE] = rewriteAgentBlockRow(
        files[COMPOSE_FILE],
        '      - RERANKER_SCORE_CALIBRATION=${RERANKER_SCORE_CALIBRATION:-none}\n',
        '      - RERANKER_SCORE_CALIBRATION=${RERANKER_SCORE_CALIBRATION:-none}\n' +
          '      - RETRIEVER_ARANGO_USE_APPROX_SEARCH=${RETRIEVER_ARANGO_USE_APPROX_SEARCH:-false}\n'
      );
      withTree('agent-parity-a3-', files, (root) => {
        const { errors } = validateAgentParityManifest(root);
        // The row is un-waived by the fixture: forwarding a waived knob is
        // the green-wash the rule refuses.
        expect(errors.some((e) => e.includes('gate(a)') && e.includes('RETRIEVER_ARANGO_USE_APPROX_SEARCH'))).toBe(
          true
        );
      });
    });

    test('gate(b): an agent code default that drifts from the manifest is caught', () => {
      const files = repoFiles();
      expect(files[ENV_CONFIG_FILE]).toContain('int(source.get("RETRIEVER_ARANGO_K", 20))');
      files[ENV_CONFIG_FILE] = files[ENV_CONFIG_FILE].replace(
        'int(source.get("RETRIEVER_ARANGO_K", 20))',
        'int(source.get("RETRIEVER_ARANGO_K", 4))'
      );
      withTree('agent-parity-b1-', files, (root) => {
        const { errors } = validateAgentParityManifest(root);
        expect(errors.some((e) => e.includes('gate(b)') && e.includes('RETRIEVER_ARANGO_K'))).toBe(true);
      });
    });

    test('gate(b): a knob the code reads without a manifest row is caught', () => {
      const files = repoFiles();
      const manifest = JSON.parse(files[MANIFEST_FILE]);
      manifest.variables = manifest.variables.filter((r) => r.name !== 'MODEL_HUB_EMBED_TIMEOUT_SECONDS');
      // The row's read must LIVE in a swept file, or the deletion proves
      // nothing: the service config is where the family is read now.
      expect(files[ENV_CONFIG_FILE]).toContain('MODEL_HUB_EMBED_TIMEOUT_SECONDS');
      files[MANIFEST_FILE] = JSON.stringify(manifest, null, 2) + '\n';
      withTree('agent-parity-b2-', files, (root) => {
        const { errors } = validateAgentParityManifest(root);
        expect(
          errors.some(
            (e) => e.includes('gate(b)') && e.includes('MODEL_HUB_EMBED_TIMEOUT_SECONDS') && e.includes('no row')
          )
        ).toBe(true);
      });
    });

    test('gate(b): a manifest row the code does not read is caught', () => {
      const files = repoFiles();
      // The row says the AGENT reads it too; the agent file is where its
      // source points (score_calibration.py carries the two calibration rows).
      files[AGENT_CALIBRATION_FILE] = files[AGENT_CALIBRATION_FILE].replace(
        'source.get("RERANKER_SCORE_CALIBRATION", "none")',
        '"none"'
      );
      withTree('agent-parity-b3-', files, (root) => {
        const { errors } = validateAgentParityManifest(root);
        expect(errors.some((e) => e.includes('gate(b)') && e.includes('RERANKER_SCORE_CALIBRATION'))).toBe(true);
      });
    });

    test('gate(b): a knob read through os.environ.get joins the family (the same-name contract)', () => {
      const files = repoFiles();
      files[ENV_CONFIG_FILE] = files[ENV_CONFIG_FILE].replace(
        'k=int(source.get("RETRIEVER_ARANGO_K", 20)),',
        'k=int(os.environ.get("RETRIEVER_ARANGO_K", 20)),'
      );
      withTree('agent-parity-b4-', files, (root) => {
        // Same read, different spelling: the row must still satisfy
        // gate (b) — clean repo proves the spelling is seen, not skipped.
        const { errors } = validateAgentParityManifest(root);
        expect(errors.filter((e) => e.includes('gate(b)'))).toEqual([]);
      });
    });

    test('gate(b): a read the parser cannot resolve is refused, never skipped', () => {
      const files = repoFiles();
      files[ENV_CONFIG_FILE] = files[ENV_CONFIG_FILE].replace(
        'k=int(source.get("RETRIEVER_ARANGO_K", 20)),',
        'k=int(source.get("RETRIEVER_ARANGO_K", int(20))),'
      );
      withTree('agent-parity-b5-', files, (root) => {
        const { errors } = validateAgentParityManifest(root);
        expect(
          errors.some((e) => e.includes('gate(b)') && e.includes('RETRIEVER_ARANGO_K') && e.includes('cannot resolve'))
        ).toBe(true);
      });
    });

    test('gate(b): the os.environ subscript spelling joins the sweep too', () => {
      const files = repoFiles();
      files[ENV_CONFIG_FILE] = files[ENV_CONFIG_FILE].replace(
        'k=int(source.get("RETRIEVER_ARANGO_K", 20)),',
        'k=int(os.environ["RETRIEVER_ARANGO_K"]),'
      );
      withTree('agent-parity-b6-', files, (root) => {
        const { errors } = validateAgentParityManifest(root);
        expect(
          errors.some((e) => e.includes('gate(b)') && e.includes('RETRIEVER_ARANGO_K') && e.includes('cannot resolve'))
        ).toBe(true);
      });
    });

    test('gate(b): a second unresolvable read site is not laundered by a resolvable twin', () => {
      const files = repoFiles();
      files[ENV_CONFIG_FILE] = files[ENV_CONFIG_FILE].replace(
        'k=int(source.get("RETRIEVER_ARANGO_K", 20)),',
        'k=int(source.get("RETRIEVER_ARANGO_K", 20)),\n            k2=int(source.get("RETRIEVER_ARANGO_K", derive(4))),'
      );
      withTree('agent-parity-b7-', files, (root) => {
        const { errors } = validateAgentParityManifest(root);
        expect(
          errors.some((e) => e.includes('gate(b)') && e.includes('RETRIEVER_ARANGO_K') && e.includes('cannot resolve'))
        ).toBe(true);
      });
    });

    test('gate(a): an agent-read row that rides one surface only is caught', () => {
      const files = repoFiles();
      const manifest = JSON.parse(files[MANIFEST_FILE]);
      const row = manifest.variables.find((r) => r.name === 'RERANKER_SCORE_CALIBRATION');
      row.consumers = ['agent'];
      files[MANIFEST_FILE] = JSON.stringify(manifest, null, 2) + '\n';
      files[COMPOSE_FILE] = rewriteAgentBlockRow(
        files[COMPOSE_FILE],
        '      - RERANKER_SCORE_CALIBRATION=${RERANKER_SCORE_CALIBRATION:-none}\n',
        ''
      );
      withTree('agent-parity-a4-', files, (root) => {
        const { errors } = validateAgentParityManifest(root);
        expect(
          errors.some(
            (e) => e.includes('gate(a)') && e.includes('RERANKER_SCORE_CALIBRATION') && e.includes('does not forward')
          )
        ).toBe(true);
      });
    });

    test('a waived row without its written reason is caught', () => {
      const files = repoFiles();
      const manifest = JSON.parse(files[MANIFEST_FILE]);
      const row = manifest.variables.find((r) => r.name === 'RETRIEVER_ARANGO_USE_APPROX_SEARCH');
      delete row.waiver;
      files[MANIFEST_FILE] = JSON.stringify(manifest, null, 2) + '\n';
      withTree('agent-parity-w1-', files, (root) => {
        const { errors } = validateAgentParityManifest(root);
        expect(errors.some((e) => e.includes('manifest') && e.includes('RETRIEVER_ARANGO_USE_APPROX_SEARCH'))).toBe(
          true
        );
      });
    });
  });

  describe('the inverted sweep (#2428): every env read is judged', () => {
    test('the manifest declares the addressing/posture class row', () => {
      const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, MANIFEST_FILE), 'utf8'));
      const row = manifest.variables.find((r) => r.class === 'addressing');
      expect(row).toBeDefined();
      expect(Array.isArray(row.pattern)).toBe(true);
      // The addressing reads the agent's env surface actually spells
      // (env_config.py) — every one must be declared by name.
      for (const name of [
        'ARANGO_URL',
        'ARANGO_DB',
        'CORPUS_ARANGO_DB',
        'ARANGO_USERNAME',
        'ARANGO_PASSWORD',
        'ARANGO_GRAPH_NAME',
        'TEI_EMBEDDING_ENDPOINT',
        'TEI_RERANKING_ENDPOINT',
        'OPENAI_API_KEY',
        'VLLM_API_KEY',
        'MODEL_SSL_SKIP_VERIFY',
        'OKF_ENABLED',
        'AGENT_RETRIEVAL_SERVICE_URL'
      ]) {
        expect(row.pattern).toContain(name);
      }
    });

    test('gate(b): a knob the agent adapters file reads without a manifest row is caught (#2824)', () => {
      // capabilities/adapters/env/env_config.py is the agent's env
      // surface (the manifest's own description names it) — a knob read
      // there must be judged like any other read, not escape the sweep.
      const files = repoFiles();
      expect(files[AGENT_ADAPTERS_ENV_FILE]).toContain('AGENT_RETRIEVAL_TIMEOUT_SECONDS');
      files[AGENT_ADAPTERS_ENV_FILE] = files[AGENT_ADAPTERS_ENV_FILE].replace(
        'timeout_seconds=float(source.get("AGENT_RETRIEVAL_TIMEOUT_SECONDS", "120")),',
        'timeout_seconds=float(source.get("AGENT_RETRIEVAL_TIMEOUT_SECONDS", "120")),\n' +
          '            probe=float(source.get("AGENT_PROBE_NO_ROW", "1")),'
      );
      withTree('agent-parity-i4-', files, (root) => {
        const { errors } = validateAgentParityManifest(root);
        expect(errors.some((e) => e.includes('gate(b)') && e.includes('AGENT_PROBE_NO_ROW'))).toBe(true);
      });
    });

    test('gate(b): an adapters-file default that drifts from its manifest row is caught (#2824)', () => {
      const files = repoFiles();
      files[AGENT_ADAPTERS_ENV_FILE] = files[AGENT_ADAPTERS_ENV_FILE].replace(
        'float(source.get("AGENT_RETRIEVAL_TIMEOUT_SECONDS", "120"))',
        'float(source.get("AGENT_RETRIEVAL_TIMEOUT_SECONDS", "999"))'
      );
      withTree('agent-parity-i5-', files, (root) => {
        const { errors } = validateAgentParityManifest(root);
        expect(errors.some((e) => e.includes('gate(b)') && e.includes('AGENT_RETRIEVAL_TIMEOUT_SECONDS'))).toBe(true);
      });
    });

    test('gate(b): a read outside every declared row and class is caught', () => {
      const files = repoFiles();
      withAppendedRead(files, 'probe=str(source.get("PROBE_UNDECLARED_KNOB", "x")),', 'agent-parity-i1-', (root) => {
        const { errors } = validateAgentParityManifest(root);
        expect(errors.some((e) => e.includes('gate(b)') && e.includes('PROBE_UNDECLARED_KNOB'))).toBe(true);
      });
    });

    test('gate(b): a single-argument read outside every declared row and class is caught', () => {
      const files = repoFiles();
      withAppendedRead(files, 'probe=str(source.get("PROBE_UNDECLARED_FACT")),', 'agent-parity-i2-', (root) => {
        const { errors } = validateAgentParityManifest(root);
        expect(errors.some((e) => e.includes('gate(b)') && e.includes('PROBE_UNDECLARED_FACT'))).toBe(true);
      });
    });

    test('gate(b): a class pattern that stops covering a read is caught', () => {
      const files = repoFiles();
      const manifest = JSON.parse(files[MANIFEST_FILE]);
      // The declared class stops naming ARANGO_URL: the sweep must judge
      // the read against the DECLARED class, never against a private
      // copy of the family definition.
      const row = manifest.variables.find((r) => r.class === 'addressing');
      row.pattern = row.pattern.filter((p) => p !== 'ARANGO_URL');
      files[MANIFEST_FILE] = JSON.stringify(manifest, null, 2) + '\n';
      withTree('agent-parity-i3-', files, (root) => {
        const { errors } = validateAgentParityManifest(root);
        expect(errors.some((e) => e.includes('gate(b)') && e.includes('ARANGO_URL') && e.includes('no row'))).toBe(
          true
        );
      });
    });

    test('gate(b): a single-argument read stops being judged when its class row stops naming it', () => {
      const files = repoFiles();
      const manifest = JSON.parse(files[MANIFEST_FILE]);
      const row = manifest.variables.find((r) => r.class === 'addressing');
      // ARANGO_PASSWORD is read single-argument in the service config and
      // no other class's pattern covers it (the secrets *_PASSWORD glob
      // would; the addressing exact name is what claims it first) - with
      // the class no longer naming it the read falls to the secrets glob,
      // so the fixture also drops that glob: then it is unjudged drift.
      const secrets = manifest.variables.find((r) => r.class === 'secrets');
      secrets.pattern = secrets.pattern.filter((p) => p !== '*_PASSWORD');
      row.pattern = row.pattern.filter((p) => p !== 'ARANGO_PASSWORD');
      files[MANIFEST_FILE] = JSON.stringify(manifest, null, 2) + '\n';
      withTree('agent-parity-i4-', files, (root) => {
        const { errors } = validateAgentParityManifest(root);
        expect(errors.some((e) => e.includes('gate(b)') && e.includes('ARANGO_PASSWORD'))).toBe(true);
      });
    });

    test('gate(b): a read claimed only by a class glob is judged by it', () => {
      const files = repoFiles();
      const manifest = JSON.parse(files[MANIFEST_FILE]);
      const secrets = manifest.variables.find((r) => r.class === 'secrets');
      secrets.pattern = secrets.pattern.filter((p) => p !== '*_PASSWORD');
      files[MANIFEST_FILE] = JSON.stringify(manifest, null, 2) + '\n';
      withAppendedRead(files, 'sidecar=str(source.get("SIDECAR_PASSWORD", "")),', 'agent-parity-i5-', (root) => {
        // With the *_PASSWORD glob gone, the SIDECAR_PASSWORD read has no
        // row and no class — the sweep must say so (and the clean
        // repository run above proves the glob is what covers it today).
        const { errors } = validateAgentParityManifest(root);
        expect(errors.some((e) => e.includes('gate(b)') && e.includes('SIDECAR_PASSWORD'))).toBe(true);
      });
    });

    test('gate(b): a single-argument read of a row knob is told to read the default', () => {
      const files = repoFiles();
      files[QUERY_INSTRUCTION_FILE] = files[QUERY_INSTRUCTION_FILE].replace(
        'return os.getenv("TEI_EMBED_MODEL", DEFAULT_EMBED_MODEL)',
        'return os.getenv("TEI_EMBED_MODEL")'
      );
      withTree('agent-parity-i6-', files, (root) => {
        const { errors } = validateAgentParityManifest(root);
        expect(
          errors.some((e) => e.includes('gate(b)') && e.includes('TEI_EMBED_MODEL') && e.includes('without a default'))
        ).toBe(true);
      });
    });

    test('manifest: a class row without a declared pattern is refused', () => {
      const files = repoFiles();
      const manifest = JSON.parse(files[MANIFEST_FILE]);
      const secrets = manifest.variables.find((r) => r.class === 'secrets');
      delete secrets.pattern;
      files[MANIFEST_FILE] = JSON.stringify(manifest, null, 2) + '\n';
      withTree('agent-parity-i7-', files, (root) => {
        const { errors } = validateAgentParityManifest(root);
        expect(errors.some((e) => e.includes('manifest') && e.includes('class row'))).toBe(true);
      });
    });

    test('gate(b): a read spelled with a space before the paren is still judged', () => {
      const files = repoFiles();
      withAppendedRead(files, 'probe=str(source.get ("PROBE_SPACED_KNOB", "x")),', 'agent-parity-i8-', (root) => {
        const { errors } = validateAgentParityManifest(root);
        expect(errors.some((e) => e.includes('gate(b)') && e.includes('PROBE_SPACED_KNOB'))).toBe(true);
      });
    });

    test('gate(b): a non-literal env name is refused, never skipped', () => {
      const files = repoFiles();
      withAppendedRead(files, 'probe=str(source.get(f"PROBE_FSTRING_KNOB", "x")),', 'agent-parity-i9-', (root) => {
        const { errors } = validateAgentParityManifest(root);
        expect(errors.some((e) => e.includes('gate(b)') && e.includes('non-literal'))).toBe(true);
      });
    });

    test('gate(b): a variable first argument is refused, never skipped', () => {
      const files = repoFiles();
      withAppendedRead(files, 'probe=str(source.get(KNOB_NAME_VARIABLE, "x")),', 'agent-parity-i10-', (root) => {
        const { errors } = validateAgentParityManifest(root);
        expect(errors.some((e) => e.includes('gate(b)') && e.includes('non-literal'))).toBe(true);
      });
    });

    test('gate(b): a renamed receiver is refused, never skipped', () => {
      const files = repoFiles();
      withAppendedRead(files, 'probe=str(env_source.get("PROBE_RENAMED_KNOB", "x")),', 'agent-parity-i11-', (root) => {
        const { errors } = validateAgentParityManifest(root);
        expect(errors.some((e) => e.includes('gate(b)') && e.includes('PROBE_RENAMED_KNOB'))).toBe(true);
      });
    });

    test('gate(b): two reads of one name with different defaults are refused', () => {
      const files = repoFiles();
      withAppendedRead(files, 'k2=int(source.get("RETRIEVER_ARANGO_K", 7)),', 'agent-parity-i12-', (root) => {
        expect(() => validateAgentParityManifest(root)).toThrow(/TWO different defaults/);
      });
    });

    test('gate(b): two reads of one name with numerically equal defaults are legal', () => {
      const files = repoFiles();
      withAppendedRead(files, 'k2=int(source.get("RETRIEVER_ARANGO_K", 20.0)),', 'agent-parity-i13-', (root) => {
        // 20 and 20.0 are the same default everywhere else in the gates
        // (sameDefault) — the double-read dedup must not be stricter
        // than the comparison it feeds.
        const { errors } = validateAgentParityManifest(root);
        expect(errors.filter((e) => e.includes('gate(b)'))).toEqual([]);
      });
    });

    test('gate(b): a literal read broken across lines is judged, not refused', () => {
      const files = repoFiles();
      files[ENV_CONFIG_FILE] = files[ENV_CONFIG_FILE].replace(
        'k=int(source.get("RETRIEVER_ARANGO_K", 20)),',
        'k=int(source.get(\n                "RETRIEVER_ARANGO_K", 20)),'
      );
      withTree('agent-parity-i14-', files, (root) => {
        // Pure formatting drift: the multiline literal is a judged read
        // (the same name/default the row pins) — it must not also be
        // refused as a non-literal call.
        const { errors } = validateAgentParityManifest(root);
        expect(errors.filter((e) => e.includes('gate(b)'))).toEqual([]);
      });
    });

    test('gate(b): a multiline non-literal call is still refused', () => {
      const files = repoFiles();
      files[ENV_CONFIG_FILE] = files[ENV_CONFIG_FILE].replace(
        'k=int(source.get("RETRIEVER_ARANGO_K", 20)),',
        'k=int(source.get(\n                f"PROBE_FSTRING_LINE_KNOB", "x")),'
      );
      withTree('agent-parity-i15-', files, (root) => {
        const { errors } = validateAgentParityManifest(root);
        expect(errors.some((e) => e.includes('gate(b)') && e.includes('non-literal'))).toBe(true);
      });
    });

    test('gate(b): a non-literal subscript is refused, never skipped', () => {
      const files = repoFiles();
      withAppendedRead(files, 'probe=int(os.environ[PROBE_SUBSCRIPT_VAR]),', 'agent-parity-i16-', (root) => {
        const { errors } = validateAgentParityManifest(root);
        expect(errors.some((e) => e.includes('gate(b)') && e.includes('non-literal'))).toBe(true);
      });
    });

    test('gate(b): a renamed receiver with a non-literal name is refused too', () => {
      const files = repoFiles();
      withAppendedRead(files, 'probe=str(env_source.get(PROBE_VAR_KNOB, "x")),', 'agent-parity-i17-', (root) => {
        // The renamed receiver is a refusal on its own; a non-literal
        // NAME on top of it must not reopen the escape the two separate
        // tripwires each close.
        const { errors } = validateAgentParityManifest(root);
        expect(errors.some((e) => e.includes('gate(b)') && e.includes('renamed receiver'))).toBe(true);
      });
    });

    test('gate(b): a multiline literal subscript is unresolved, not refused as non-literal', () => {
      const files = repoFiles();
      withAppendedRead(
        files,
        'probe=int(os.environ[\n                "PROBE_LINE_SUB"    ]),',
        'agent-parity-i18-',
        (root) => {
          // Pure formatting drift on the subscript spelling: the literal
          // name must land in the cannot-resolve bucket (which names the
          // knob), never in the non-literal refusal beside it.
          const { errors } = validateAgentParityManifest(root);
          expect(errors.some((e) => e.includes('cannot resolve') && e.includes('PROBE_LINE_SUB'))).toBe(true);
          expect(errors.some((e) => e.includes('non-literal'))).toBe(false);
        }
      );
    });

    test('gate(a): a retriever-consumer row dropped from the compose retrieval-service block is caught', () => {
      const files = repoFiles();
      expect(files[COMPOSE_FILE]).toContain('      - TEI_EMBED_MODEL=${EMBEDDING_MODEL_ID:-BAAI/bge-large-en-v1.5}\n');
      // Block-scoped, like every compose fixture: a whole-file replace
      // would mutate a same-named row in another service if one existed.
      files[COMPOSE_FILE] = rewriteBlockRow(
        files[COMPOSE_FILE],
        'retrieval-service',
        '      - TEI_EMBED_MODEL=${EMBEDDING_MODEL_ID:-BAAI/bge-large-en-v1.5}\n',
        ''
      );
      withTree('agent-parity-a5-', files, (root) => {
        const { errors } = validateAgentParityManifest(root);
        expect(
          errors.some(
            (e) =>
              e.includes('gate(a)') &&
              e.includes('TEI_EMBED_MODEL') &&
              e.includes('retriever') &&
              e.includes('retrieval-service')
          )
        ).toBe(true);
      });
    });
  });
});
